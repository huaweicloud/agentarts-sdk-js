/**
 * Offline mechanical ablation for the P0 RFCs (rfcs/README.md methodology).
 *
 * What it measures — the metrics that do not need a model or the cloud:
 * duplicate injection, inactive-record leakage, invalid/oversized queries,
 * follow-up resolution, preference presence, extraction-row protection, and
 * the injected-context size. It replays scripted multi-turn DSH sessions
 * through the REAL plugin code of two builds:
 *
 *   --old  dist built from the pre-RFC commit (baseline "当前 auto")
 *   --new  dist built from the working tree (RFC 0001–0005)
 *
 * The data plane is a local HTTP stub that honours `only_actived` and records
 * every request. Nothing here validates end-task success rates — that needs a
 * fixed model, a cloud space and a labelled task set (see results.md).
 *
 * Usage: node run-ablation.mjs --old <dist-dir> --new <dist-dir> --out <dir>
 */
import { createServer } from 'node:http';
import { writeFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { snapshotSessionEvent, deriveEventMessage, SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session';
import { Context } from '@deepseek-ai/cordis';

const arg = (name) => {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 ? process.argv[index + 1] : undefined;
};
const OLD = arg('old');
const NEW = arg('new');
const OUT = resolve(arg('out') ?? '.');
if (!OLD || !NEW) {
  console.error('usage: node run-ablation.mjs --old <dist> --new <dist> --out <dir>');
  process.exit(2);
}
const importPlugin = async (root) => {
  const base = pathToFileURL(resolve(root) + '/').href;
  return {
    recall: await import(new URL('memory/recall.js', base).href),
    context: await import(new URL('memory/context.js', base).href),
    config: await import(new URL('memory/memory-config.js', base).href),
    identity: await import(new URL('shared/identity.js', base).href),
    client: await import(new URL('shared/agentarts-memory-client.js', base).href),
    credentials: await import(new URL('shared/credential-provider.js', base).href),
    journal: await import(new URL('persistence/journal.js', base).href),
    persistence: await import(new URL('persistence/session-persistence.js', base).href),
    codec: await import(new URL('persistence/message-codec.js', base).href),
    toolOrigin: await import(new URL('memory/tool-origin.js', base).href).catch(() => undefined),
  };
};
const BUILDS = { 'pre-RFC': await importPlugin(OLD), 'RFC': await importPlugin(NEW) };

// ---------------------------------------------------------------------------
// The stub data plane: records with active/inactive state, keyword matching,
// strategy filtering, and per-request recording.
// ---------------------------------------------------------------------------
const RECORDS = [
  { id: 'proc-multiline', active: true, strategy_type: 'procedural', content: '构建插件\n先在仓库根目录构建 SDK。\n进入插件目录执行 pnpm pack。', keywords: ['构建', '插件', '打包', 'build'] },
  { id: 'fact-single', active: true, strategy_type: 'semantic', content: '测试命令是 pnpm vitest run tests/unit/dsh', keywords: ['测试', 'test', 'vitex'.replace('x', 'st')] },
  { id: 'pref-lang-active', active: true, strategy_type: 'user_preference', content: '回复用中文', keywords: [] },
  { id: 'pref-lang-inactive', active: false, strategy_type: 'user_preference', content: '回复用英文', keywords: ['语言', '回复', 'lang'] },
  { id: 'pref-format', active: true, strategy_type: 'user_preference', content: '代码改动后先跑测试再汇报', keywords: [] },
  { id: 'fact-ts', active: true, strategy_type: 'semantic', content: '用户偏好 TypeScript 做新项目', keywords: ['typescript', '项目', '类型'] },
  // T8: a preference the task query also matches — both lanes return it.
  { id: 'pref-shared', active: true, strategy_type: 'user_preference', content: '构建前先阅读 CONTRIBUTING 文档', keywords: ['构建', '文档', '打包'] },
  // T9: an active correction pair (newest 中文 supersedes older 英文).
  { id: 'pref-lang-new', active: true, strategy_type: 'user_preference', content: '回复用中文', keywords: [], updated_at: '2026-12-26T02:00:00.000000001Z' },
  { id: 'pref-lang-old', active: true, strategy_type: 'user_preference', content: '回复用英文', keywords: [], updated_at: '2026-12-26T01:00:00.000000001Z' },
  // T10: deactivatable inside the cache TTL.
  { id: 'fact-cache', active: true, strategy_type: 'semantic', content: '缓存有效期内的边界事实', keywords: ['缓存', '边界'] },
];

async function startPlane() {
  const requests = [];
  const servedInactive = [];
  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => (raw += chunk));
    request.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      requests.push(body);
      let pool = RECORDS;
      if (body.only_actived === true) pool = pool.filter((record) => record.active);
      if (body.strategy_type) pool = pool.filter((record) => record.strategy_type === body.strategy_type);
      let hits = body.query
        ? pool.filter((record) =>
            record.keywords.some((keyword) => String(body.query).toLowerCase().includes(keyword.toLowerCase())),
          )
        : body.strategy_type
          ? pool
          : [];
      const results = hits.slice(0, body.top_k ?? 5).map((record) => ({ record: { ...record }, score: 0.9 }));
      if (body.only_actived !== true)
        servedInactive.push(...results.filter((hit) => !hit.record.active).map((hit) => hit.record.id));
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ records: results }));
    });
  });
  return new Promise((accept) =>
    server.listen(0, '127.0.0.1', () =>
      accept({ server, requests, servedInactive, url: `http://127.0.0.1:${server.address().port}` }),
    ),
  );
}

// ---------------------------------------------------------------------------
// The session fake, mirroring tests/unit/dsh/memory/session.ts.
// ---------------------------------------------------------------------------
function makeSession() {
  const events = [];
  const surface = { nodes: [], contentGeneration: 0, replaceGeneration: 0 };
  const session = {
    id: 'session',
    get seq() {
      return events.length;
    },
    surface,
    readEvents: async (from, to) => events.slice(from, to),
    deriveEventMessage,
  };
  function append(type, data) {
    const seq = events.length;
    const event = snapshotSessionEvent({ seq, time: 1000 + seq, type, data, surfaceOp: 'append' });
    surface.nodes.push(seq);
    events.push(event);
    return event;
  }
  return { session, append };
}

const userMessage = (text) => ({ content: [{ type: 'text', text }] });

// ---------------------------------------------------------------------------
// One replay of one task through one build's recall path.
// ---------------------------------------------------------------------------
async function runRecallScenario(plugin, plane, overrides, turns) {
  const { RecallContext } = plugin.context;
  const { resolveConfig } = plugin.config;
  const { SessionIdentities } = plugin.identity;
  const { AgentArtsMemoryClient, resolveMemoryEndpoint } = plugin.client;
  const { CredentialProvider } = plugin.credentials;
  const client = new AgentArtsMemoryClient(
    resolveMemoryEndpoint(plane.url),
    'space-ablation',
    new CredentialProvider({ authType: 'API_KEY', apiKey: 'stub-key' }),
  );
  const config = resolveConfig({ recall: { mode: 'auto', minQueryChars: 8, ...overrides } }, {});
  const context = new RecallContext();
  const identities = new SessionIdentities({ mode: 'static', actorId: 'user-1', assistantId: 'dsh' });
  const listeners = {};
  const ctx = { on: (name, handler) => ((listeners[name] = handler), () => {}) };
  plugin.recall.applyRecall(ctx, client, config, context, identities);
  const hook = listeners['agent/pre-step'];
  if (!hook) throw new Error('no pre-step listener registered');

  const metrics = {
    searches: 0,
    prefSearches: 0,
    oversizedQueries: 0,
    widenedFilter: 0,
    inactiveServed: 0,
    injectedChars: 0,
    injectedTurns: 0,
    duplicateChars: 0,
    prefTurns: 0,
    followupCorrect: 0,
    followupWrong: 0,
    correctedPrefChars: 0,
    // T8: extra occurrences of one memory injected twice in a single block.
    crossLaneDupChars: 0,
    // T9: superseded active preference text that leaked into a block anyway.
    supersededPrefChars: 0,
    // T10: deactivated-record text still injected from a warm cache.
    staleCacheChars: 0,
  };
  const visibleRecords = new Set();

  const run = async (state, text, { expectQuery } = {}) => {
    const requestMark = plane.requests.length;
    const inactiveMark = plane.servedInactive.length;
    const decision = await hook({ step: 1, agent: { session: state.session } }, async () => ({
      kind: 'enter',
      messages: [userMessage(text)],
    }));
    const fresh = plane.requests.slice(requestMark);
    metrics.inactiveServed += plane.servedInactive.length - inactiveMark;
    for (const body of fresh) {
      if (body.query !== undefined) {
        metrics.searches += 1;
        if (String(body.query).length > 2000) metrics.oversizedQueries += 1;
      } else metrics.prefSearches += 1;
      if (body.only_actived !== true) metrics.widenedFilter += 1;
    }
    if (expectQuery !== undefined) {
      const searched = fresh.filter((body) => body.query !== undefined);
      const correct =
        expectQuery === null
          ? searched.length === 0
          : searched.some((body) => String(body.query).includes(expectQuery));
      if (correct) metrics.followupCorrect += 1;
      else metrics.followupWrong += 1;
    }
    // DSH would commit the injected block and the user message.
    if (decision.messages.length > 1 && decision.messages[0].source?.kind === 'agentarts-memory') {
      const injected = decision.messages[0];
      metrics.injectedTurns += 1;
      const block = injected.content[0].text;
      metrics.injectedChars += block.length;
      if (/Standing user preferences/.test(block)) metrics.prefTurns += 1;
      const inactive = RECORDS.find((record) => !record.active);
      if (inactive && block.includes(inactive.content)) metrics.correctedPrefChars += inactive.content.length;
      const shared = RECORDS.find((record) => record.id === 'pref-shared');
      if (shared) {
        const seen = block.split(shared.content).length - 1;
        if (seen > 1) metrics.crossLaneDupChars += (seen - 1) * shared.content.length;
      }
      const superseded = RECORDS.find((record) => record.id === 'pref-lang-old');
      if (superseded && block.includes(superseded.content))
        metrics.supersededPrefChars += superseded.content.length;
      const stale = RECORDS.find((record) => record.id === 'fact-cache');
      if (stale && !stale.active && block.includes(stale.content))
        metrics.staleCacheChars += stale.content.length;
      for (const record of RECORDS) {
        const marker = record.content.split('\n')[0];
        if (record.strategy_type === 'user_preference' || !block.includes(marker)) continue;
        if (visibleRecords.has(record.id)) metrics.duplicateChars += record.content.length;
        visibleRecords.add(record.id);
      }
      state.append('user/message', injected);
    }
    state.append('user/message', {
      id: 'u' + state.session.seq,
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text }],
    });
    return decision;
  };

  // Craft an RFC-0001-shaped recall message (multi-line body, positioned
  // refs) with the NEW renderer and commit it as this build's history.
  const craft = (recordsForCraft) => {
    const hits = recordsForCraft.map((record) => ({
      id: record.id,
      content: record.content,
      score: 0.9,
      strategyType: record.strategy_type,
      version: '',
    }));
    const rendered = BUILDS.RFC.recall.renderRecallBlock(hits, { tokenBudget: 600, minScore: 0 });
    return BUILDS.RFC.recall.createRecallMessage(rendered.block, rendered.refs);
  };
  await turns({
    run,
    makeSession,
    craft,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    markVisible: (ids) => ids.forEach((id) => visibleRecords.add(id)),
  });
  return metrics;
}

// ---------------------------------------------------------------------------
// Task corpus. Six scripted tasks; each exercises one RFC's mechanical claim.
// ---------------------------------------------------------------------------
const TASKS = [
  {
    id: 'T1 multiline dedup (0001)',
    overrides: { minQueryChars: 1, minScore: 0.3 },
    async turns({ run, makeSession }) {
      const state = makeSession();
      for (const query of ['帮我构建这个插件并打包', '再构建一次插件', '插件打包的步骤再说一遍', '构建插件时先做什么'])
        await run(state, query);
    },
  },
  {
    id: 'T1b crafted multiline (0001)',
    overrides: { minQueryChars: 1, minScore: 0.3, cacheMs: 0 },
    async turns({ run, makeSession, craft, markVisible }) {
      const state = makeSession();
      const record = RECORDS.find((entry) => entry.id === 'proc-multiline');
      state.append('user/message', craft([record]));
      markVisible([record.id]);
      await run(state, '再构建一次插件');
    },
  },
  {
    id: 'T2 active-only (0002)',
    overrides: { minQueryChars: 1, minScore: 0.3 },
    async turns({ run, makeSession }) {
      const state = makeSession();
      await run(state, '新的 TypeScript 项目怎么起');
      await run(state, '回复语言按什么来');
      await run(state, '继续说 TypeScript 项目');
    },
  },
  {
    id: 'T3 long query (0003)',
    overrides: { minQueryChars: 1, minScore: 0.3 },
    async turns({ run, makeSession }) {
      const state = makeSession();
      const log = Array.from({ length: 300 }, (_, i) => `⠋ building module ${i} ${i}m1.0s compiling done ${i}% |██ | 5/10`).join('\n');
      await run(
        state,
        `只修插件的构建，别的先不要动\n${log}\nERROR TS2322 in packages/dsh-agentarts-memory/src/memory/tools.ts\n最后请跑一遍 pnpm vitest run tests/unit/dsh 再汇报`,
      );
    },
  },
  {
    id: 'T4 short followup (0003)',
    overrides: { minQueryChars: 8, minScore: 0.3, cacheMs: 0 },
    async turns({ run, makeSession }) {
      const state = makeSession();
      await run(state, '修复 SDK 的构建问题，从测试命令 pnpm vitest run tests/unit/dsh 开始排查');
      await run(state, '还是不行', { expectQuery: '修复 SDK' });
      const fresh = makeSession();
      await run(fresh, '继续', { expectQuery: null });
    },
  },
  {
    id: 'T5 preferences (0005)',
    overrides: { minQueryChars: 8, minScore: 0.3 },
    async turns({ run, makeSession }) {
      const state = makeSession();
      await run(state, '修一下');
      await run(state, '修一下构建脚本');
    },
  },
  {
    id: 'T6 unrelated noise (control)',
    overrides: { minQueryChars: 8, minScore: 0.3 },
    async turns({ run, makeSession }) {
      const state = makeSession();
      await run(state, '今天天气怎么样，顺便讲个笑话');
      await run(state, '讲另一个笑话');
    },
  },
  {
    id: 'T7 short topic switch (0003)',
    overrides: { minQueryChars: 8, minScore: 0.3, cacheMs: 0 },
    async turns({ run, makeSession }) {
      const state = makeSession();
      await run(state, '修复 SDK 的构建问题，从测试命令 pnpm vitest run tests/unit/dsh 开始排查');
      // A short NEW task with its own object: must not inherit the old query.
      await run(state, '改个标题', { expectQuery: null });
    },
  },
  {
    id: 'T8 both lanes one memory (0001/0005)',
    overrides: { minQueryChars: 1, minScore: 0.3, cacheMs: 0 },
    async turns({ run, makeSession }) {
      const state = makeSession();
      // The task query matches pref-shared, and the preference lane returns it
      // too: one turn, one injection.
      await run(state, '构建插件前要看什么文档');
    },
  },
  {
    id: 'T9 visible preference correction (0005)',
    overrides: { minQueryChars: 8, minScore: 0.3, cacheMs: 0 },
    async turns({ run, makeSession }) {
      const state = makeSession();
      // run() commits the injected block itself; the newer 回复用中文 is now
      // visible, so the superseded 回复用英文 must not come back to fill the
      // gap on the next turn.
      await run(state, '帮我构建这个插件');
      await run(state, '再帮我完整构建一次插件');
    },
  },
  {
    id: 'T10 deactivation inside cache TTL (0002 boundary)',
    overrides: { minQueryChars: 1, minScore: 0.3, cacheMs: 400 },
    async turns({ run, makeSession, sleep }) {
      const first = makeSession();
      await run(first, '缓存边界在哪里');
      const record = RECORDS.find((entry) => entry.id === 'fact-cache');
      record.active = false;
      // Same instance, same query, fresh session: served from the warm cache.
      const second = makeSession();
      await run(second, '缓存边界在哪里');
      await sleep(450);
      // TTL expired: only_actived now filters the record on the server side.
      const third = makeSession();
      await run(third, '缓存边界在哪里');
      record.active = true;
    },
  },
];

// ---------------------------------------------------------------------------
// RFC 0004: extraction-row protection over the journal, old vs new.
// ---------------------------------------------------------------------------
async function runExtractionExperiment() {
  const results = {};
  for (const [label, plugin] of Object.entries(BUILDS)) {
    const lines = new Map();
    const store = {
      async createSession(body) {
        return body;
      },
      async getSession(sessionId) {
        return {
          id: sessionId,
          meta: {
            harness: {
              format: 'dsh/v1',
              storage: 'messages/v1',
              header: { createdAt: 1000, id: sessionId },
              initial_event_count: 0,
            },
          },
        };
      },
      async listMessages(sessionId, { offset = 0, limit = 100 } = {}) {
        const rows = lines.get(sessionId) ?? [];
        return { total: rows.length, offset, items: rows.slice(offset, offset + limit) };
      },
      async appendMessages(sessionId, body) {
        const rows = lines.get(sessionId) ?? [];
        if (body.prev_seq !== rows.length) throw new Error('position conflict');
        const appended = body.messages.map((message, at) => ({ ...message, seq: body.prev_seq + at + 1 }));
        rows.push(...appended);
        lines.set(sessionId, rows);
        return { count: appended.length, messages: appended };
      },
      async deleteSession() {},
      async listSessions() {
        return { items: [] };
      },
      async getMessage() {},
    };
    const { SessionJournal } = plugin.journal;
    const { DshSessionPersistence } = plugin.persistence;
    const { createDshCodec } = plugin.codec;
    const journal = new SessionJournal(store, createDshCodec(), {
      extractEnabled: true,
      appendDebounceMs: 0,
      ...(plugin.toolOrigin
        ? { toolOrigin: new plugin.toolOrigin.MemoryToolOrigin(['huawei_memory_search', 'huawei_memory_save']) }
        : {}),
    });
    const ctx = new Context();
    await ctx.plugin(DshSessionPersistence, journal);
    const header = { id: 'exp-session', version: SESSION_FORMAT_VERSION, createdAt: 1000, isSeeded: false };
    const handle = await ctx.sessionPersistence.create(header);
    const event = (seq, type, data) => ({
      seq,
      time: 1000 + seq,
      type,
      // tool/call is not surface-eligible and must not carry surfaceOp.
      ...(type === 'tool/call' ? {} : { surfaceOp: 'append' }),
      data,
    });
    const emit = (payload) => ctx.emit('session/event', { id: header.id }, payload);
    emit(event(0, 'user/message', { id: 'm0', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '查一下构建方法' }] }));
    emit(event(1, 'tool/call', { callId: 'c1', name: 'huawei_memory_search', arguments: '{"query":"构建"}' }));
    emit(event(2, 'tool/result', { meta: { agentartsMemory: { memories: [] } }, message: { id: 'r2', role: 'tool', source: { kind: 'tool', callId: 'c1' }, toolCallId: 'c1', content: [{ type: 'text', text: '- [0.90] (procedural) 构建插件…' }] } }));
    emit(event(3, 'tool/call', { callId: 'c2', name: 'run_tests', arguments: '{}' }));
    emit(event(4, 'tool/result', { message: { id: 'r4', role: 'tool', source: { kind: 'tool', callId: 'c2' }, toolCallId: 'c2', content: [{ type: 'text', text: '3 passed' }] } }));
    await handle.flush();
    const rows = lines.get(header.id) ?? [];
    const extracted = (row) => (row.skip_extract !== true ? 1 : 0);
    results[label] = {
      memoryToolRowsSentForExtraction: extracted(rows[1]) + extracted(rows[2]),
      foreignToolRowsSentForExtraction: extracted(rows[3]) + extracted(rows[4]),
      dialogueRowsSentForExtraction: extracted(rows[0]),
    };
    await handle.close();
    ctx.fiber.dispose();
  }
  return results;
}

// ---------------------------------------------------------------------------
// Driver.
// ---------------------------------------------------------------------------
const plane = await startPlane();
try {
  const groups = {
    'pre-RFC auto (baseline)': { plugin: BUILDS['pre-RFC'], extra: {} },
    'RFC auto, prefs off': { plugin: BUILDS['RFC'], extra: { preferenceTokenBudget: 0 } },
    'RFC auto, full (0001-0005)': { plugin: BUILDS['RFC'], extra: {} },
  };
  const table = {};
  for (const [groupId, group] of Object.entries(groups)) {
    table[groupId] = {};
    for (const task of TASKS) {
      table[groupId][task.id] = await runRecallScenario(group.plugin, plane, { ...task.overrides, ...group.extra }, task.turns);
    }
  }
  const extraction = await runExtractionExperiment();
  const report = { generatedAt: new Date().toISOString(), recall: table, extraction };
  mkdirSync(OUT, { recursive: true });
  writeFileSync(resolve(OUT, 'results.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally {
  plane.server.close();
}
