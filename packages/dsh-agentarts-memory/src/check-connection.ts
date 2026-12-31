import { AgentArtsMemoryClient, resolveMemoryEndpoint } from './shared/agentarts-memory-client.js';
import { CredentialProvider } from './shared/credential-provider.js';
import {
  CHECK_FIELDS,
  CHECK_PATH,
  CHECK_TIMEOUT_MS,
  STATUS_PATH,
  type CheckError,
  type ConnectionDraft,
} from './shared/connection-check.js';
import { SessionStoreError } from './shared/session-store-error.js';
import { identityKey, type MemoryIdentity } from './shared/identity.js';
import {
  REF_NAME,
  changesBetween,
  credentialProvider,
  resolveConnection,
  type ConnectionSettings,
  type Overrides,
} from './connection-settings.js';
import { CLEANUP_TIMEOUT_MS, ProbeCleanupError, probeStorage } from './storage-probe.js';
import { RotationBusyError } from './persistence/append-queue.js';
import { SessionJournal } from './persistence/journal.js';
import { dshCodec } from './persistence/message-codec.js';
import type { DshSessionPersistence } from './persistence/session-persistence.js';
import type { ToolContext } from './types.js';

interface SettingsSource {
  current(): ConnectionDraft;
  overrides(): Overrides;
  resolveKey(reference: string): Promise<string | undefined>;
  hasProvider(): boolean;
  active: ConnectionSettings;
  client(): AgentArtsMemoryClient | undefined;
  persistence(): DshSessionPersistence | undefined;
}

const APPROVAL_MS = 30_000;

interface Approval {
  settings: ConnectionSettings;
  commit(): void;
}

function isDraft(value: unknown): value is ConnectionDraft {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.entries(value).every(
      ([key, v]) => CHECK_FIELDS.some((field) => field === key) && typeof v === 'string',
    )
  );
}

function validateDraft(
  source: SettingsSource,
  changes: ConnectionDraft,
): { next: ConnectionSettings; endpoint: URL; canRotate: boolean } | CheckError | undefined {
  if (changes.desktopSessionStorage === 'local') return;
  const current = source.current();
  const draft = { ...current, ...changes };
  const env = source.overrides();
  const saved = resolveConnection(current, env);
  const next = resolveConnection(draft, env);
  const { spaceId, authType, apiKeyEnv, identityMode } = next;
  if (!spaceId || spaceId === '.' || spaceId === '..') return 'missingSpace';
  if (!next.endpoint) return 'missingEndpoint';
  if (
    (env.spaceId && changes.spaceId !== undefined && changes.spaceId.trim() !== spaceId) ||
    (env.endpoint &&
      changes.endpoint !== undefined &&
      resolveConnection(changes, {}).endpoint !== next.endpoint)
  )
    return 'environmentConflict';
  if (
    (draft.authType !== undefined && draft.authType !== authType) ||
    (draft['identity.mode'] !== undefined && draft['identity.mode'] !== identityMode) ||
    (draft.desktopSessionStorage !== undefined &&
      !['local', 'agentarts'].includes(draft.desktopSessionStorage))
  )
    return 'checkFailed';
  let endpoint: URL;
  try {
    endpoint = resolveMemoryEndpoint(next.endpoint);
  } catch {
    return 'invalidEndpoint';
  }
  if (authType === 'IAM' && endpoint.protocol !== 'https:') return 'invalidEndpoint';
  // IAM never consults the reference. A literal key keeps it shadowed, so a
  // stale invalid name saved beside one does not block other edits — but an
  // explicitly written reference is validated right away, and the reference
  // becomes the live source (strictly checked) the moment the key is removed.
  const referenceLive = authType === 'API_KEY' && (!next.apiKey || changes.apiKeyEnv !== undefined);
  if (referenceLive && !REF_NAME.test(apiKeyEnv)) return 'invalidReference';
  if (identityMode === 'provider' && !source.hasProvider()) return 'missingProvider';

  const edit = changesBetween(saved, next);
  const diff = changesBetween(source.active, next);
  const canRotate = !!source.client() && !diff.restart && diff.credentials;
  const activate =
    changes.desktopSessionStorage === 'agentarts' && current.desktopSessionStorage !== 'agentarts';
  if (!edit.storage && !edit.credentials && !canRotate && !activate && Object.keys(changes).length)
    return;

  // Never redirect an existing credential via a draft endpoint.
  if (
    !(authType === 'API_KEY' && changes.apiKey?.trim()) &&
    !/^https:\/\/memory\.[a-z0-9-]+\.huaweicloud-agentarts\.com$/.test(endpoint.origin) &&
    saved.endpoint !== endpoint.origin
  )
    return 'newOrigin';

  return { next, endpoint, canRotate };
}

async function check(
  source: SettingsSource,
  changes: ConnectionDraft,
  signal: AbortSignal,
): Promise<CheckError | Approval | undefined> {
  const draft = validateDraft(source, changes);
  if (!draft || typeof draft === 'string') return draft;
  const { next, endpoint, canRotate } = draft;
  const { spaceId, authType, apiKeyEnv } = next;
  let apiKey = next.apiKey;
  if (authType === 'API_KEY' && !apiKey) {
    apiKey = (await source.resolveKey(apiKeyEnv).catch(() => undefined)) ?? '';
    if (!apiKey) return 'missingKey';
  }
  signal.throwIfAborted();
  const credentials = new CredentialProvider({ authType, apiKey });
  if (authType === 'IAM') {
    try {
      await credentials.getCredentials(signal);
    } catch {
      return 'iamFailed';
    }
  }
  const candidate = new AgentArtsMemoryClient(endpoint, spaceId, credentials);
  try {
    const page = await candidate.listSessions({ limit: 1, offset: 0, signal, singleAttempt: true });
    if (!Array.isArray(page?.items)) return 'checkFailed';
  } catch (error) {
    if (error instanceof SessionStoreError) {
      if (error.status === 401 || error.status === 403) return 'accessDenied';
      if (error.status === 404) return 'spaceNotFound';
    }
    return 'checkFailed';
  }

  const client = source.client();
  const persistence = canRotate ? source.persistence() : undefined;
  // A rotation decision needs the live handles verified. When the running
  // persistence service can no longer be identified (its journal is not the
  // one this scope owns), the handles cannot be confirmed either: fail
  // closed. This is not the fresh-install path — there a client does not
  // exist yet and the draft is probed without rotation.
  if (canRotate && !persistence) return 'busy';
  let access: Awaited<ReturnType<DshSessionPersistence['prepareAccess']>> | undefined;
  if (persistence) {
    const journal = new SessionJournal(candidate, dshCodec, {
      identity: persistence.journal.identities,
    });
    try {
      access = await persistence.prepareAccess(journal, signal);
    } catch (error) {
      return error instanceof RotationBusyError ? 'busy' : 'activeDenied';
    }
  }
  const owners = access?.identities ?? new Map<string, MemoryIdentity>();
  if (next.identityMode === 'static') {
    const owner = { actorId: next.actorId, assistantId: next.assistantId };
    owners.set(identityKey(owner), owner);
  }
  for (const owner of owners.values()) {
    signal.throwIfAborted();
    try {
      await probeStorage(candidate, owner, signal);
    } catch (error) {
      if (error instanceof ProbeCleanupError) throw error;
      return 'storageFailed';
    }
  }
  // A provider without a loaded identity can save for restart only.
  if (!client || !access || !owners.size) return;
  try {
    await access.confirm();
  } catch {
    return 'activeDenied';
  }
  if (!access.stable()) return 'busy';
  // The host credential store may ignore abort and settle this check after
  // the route deadline already answered. The last lookups are the only
  // unbounded awaits left, so gate the approval on the signal here.
  signal.throwIfAborted();
  if (authType === 'API_KEY' && !next.apiKey && (await source.resolveKey(apiKeyEnv)) !== apiKey)
    return 'busy';
  signal.throwIfAborted();
  const generation = client.authenticationGeneration;
  const expires = Date.now() + APPROVAL_MS;
  return {
    settings: next,
    commit() {
      if (
        Date.now() >= expires ||
        source.client() !== client ||
        source.persistence()?.journal !== persistence?.journal ||
        generation !== client.authenticationGeneration ||
        !access.stable()
      )
        return;
      client.replaceCredentials(
        authType === 'IAM' ? credentials : credentialProvider(next, source.resolveKey),
      );
      Object.assign(source.active, next);
      access.resume();
    },
  };
}

/** Connection authenticates exact routes and admits only the owner. Register
 * independently of persistence so even an incomplete installation can check a draft. */
export function registerConnectionCheck(
  ctx: ToolContext,
  source: SettingsSource,
): (saved?: ConnectionSettings) => void {
  let approval: Approval | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  function invalidate() {
    clearTimeout(expiry);
    approval = undefined;
  }
  let checking = false;
  let revision = 0;
  ctx.inject?.(['connection'], (scope) => {
    const lifetime = new AbortController();
    scope.effect(() => () => {
      invalidate();
      lifetime.abort();
    });
    // The readiness probe the client polls while the host completes this
    // plugin's persistence handoff: one boolean, no session data, no config.
    // While the live persistence service owns this scope's journal, the route
    // also serves its sanitized storage-health codes — fixed values only,
    // omitted entirely when no fault is latched, so the shape older clients
    // and compatibility tests expect (`{ ok, ready }`) is preserved.
    scope.get('connection').fetch.register({
      path: STATUS_PATH,
      methods: ['GET'],
      requestBody: 'buffered',
      async fetch(): Promise<Response> {
        const client = source.client();
        const service = source.persistence();
        const report =
          service && client ? service.health.report(client.authenticationGeneration) : {};
        return Response.json({ ok: true, ready: !!client, ...report });
      },
    });
    scope.get('connection').fetch.register({
      path: CHECK_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      async fetch(request: Request): Promise<Response> {
        if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json')
          return new Response(null, { status: 415 });
        const changes: unknown = await request.json().catch(() => null);
        if (!isDraft(changes)) return new Response(null, { status: 400 });
        const signal = AbortSignal.any([
          request.signal,
          lifetime.signal,
          AbortSignal.timeout(CHECK_TIMEOUT_MS),
        ]);
        // The deadline only reacts to abort, so a request that arrived already
        // aborted must be caught here: `check`'s first host lookup may ignore
        // the signal and park forever.
        if (signal.aborted) return Response.json({ error: 'checkTimeout' });
        if (checking) return Response.json({ error: 'busy' });
        checking = true;
        invalidate();
        const version = revision;
        // Every cloud step and every host lookup inside `check` either honors
        // this signal or is raced by it, so the verdict below is bounded. The
        // deadline resolves only after abort, then on the cleanup window: a
        // settled `check` still re-checks the signal before any approval, and
        // a rejection is classified in the catch below.
        const deadline = new Promise<'checkTimeout'>((resolve) => {
          signal.addEventListener(
            'abort',
            () => {
              // The probe's own cleanup runs on a separate deadline inside
              // `check`; this route waits for that window so a fatal cleanup
              // failure is reported with the generated session id instead of
              // a bare timeout that hides it.
              setTimeout(() => resolve('checkTimeout'), CLEANUP_TIMEOUT_MS + 500).unref?.();
            },
            { once: true },
          );
        });
        try {
          const result = await Promise.race([check(source, changes, signal), deadline]);
          if (signal.aborted) return Response.json({ error: 'checkTimeout' });
          if (typeof result === 'string') return Response.json({ error: result });
          if (version !== revision) return Response.json({ error: 'busy' });
          approval = result;
          if (approval) expiry = setTimeout(invalidate, APPROVAL_MS).unref();
          return Response.json({ ok: true });
        } catch (error) {
          if (error instanceof ProbeCleanupError)
            return Response.json({ error: 'cleanupFailed', sessionId: error.sessionId });
          return Response.json({ error: signal.aborted ? 'checkTimeout' : 'checkFailed' });
        } finally {
          checking = false;
        }
      },
    });
  });
  // Checking a draft changes nothing. Only the host's matching saved values
  // can consume this single-use approval, synchronously with the loader commit.
  return (saved) => {
    revision++;
    const pending = approval;
    invalidate();
    if (!pending || !saved) return;
    const diff = changesBetween(pending.settings, saved);
    if (!diff.restart && !diff.credentials) pending.commit();
  };
}
