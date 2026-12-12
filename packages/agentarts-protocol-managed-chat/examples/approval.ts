import { randomUUID } from 'node:crypto';
import { AgentArtsRuntimeApp, ProtocolHttpError } from '@huaweicloud/agentarts-sdk/sdk/runtime';
import type { ManagedAgentHistoryMessage } from '@huaweicloud/agentarts-sdk/sdk/service';
import {
  mountManagedChatHttp,
  type ManagedChatCallbackEvent,
  type ManagedChatContext,
} from '@huaweicloud/agentarts-protocol-managed-chat';

// Local, single-user Adapter. Replace these maps with DSH execution and history storage.
const token = process.env.AGENTARTS_DEMO_TOKEN;
if (!token) throw new Error('Set AGENTARTS_DEMO_TOKEN');
const pending = new Map<string, { turnId: string; pauseId: string; finish(): void }>();
const history = new Map<string, ManagedAgentHistoryMessage[]>();
const owner = (ctx: ManagedChatContext) =>
  JSON.stringify([ctx.principal.tenantId, ctx.principal.subject, ctx.sessionId]);
async function* emit(event: ManagedChatCallbackEvent) {
  yield event;
}

const app = new AgentArtsRuntimeApp({ maxConcurrency: 1 });
mountManagedChatHttp(app, {
  trustedGateway: false,
  authenticate: ({ headers }) =>
    headers.authorization === `Bearer ${token}` ? { tenantId: 'local', subject: 'demo' } : null,

  startChat({ query }, ctx) {
    const key = owner(ctx);
    if (pending.has(key)) throw new ProtocolHttpError(409, 'BUSY', 'A turn is waiting');
    const pauseId = randomUUID();
    // A real Adapter supplies the original DSH turn's completion promise here.
    const executionDone = new Promise<void>((resolve) => {
      const finish = () => {
        ctx.signal.removeEventListener('abort', abort);
        resolve();
      };
      const abort = () => {
        pending.delete(key);
        finish();
      };
      pending.set(key, { turnId: ctx.requestId, pauseId, finish });
      ctx.signal.addEventListener('abort', abort, { once: true });
      if (ctx.signal.aborted) abort();
    });
    const records = history.get(key) ?? [];
    records.unshift({ role: 'user', content: query, request_id: ctx.requestId });
    history.set(key, records);
    return {
      executionDone,
      events: emit({
        id: ctx.requestId,
        event: 'chat.ask_user_question',
        data: {
          request_id: pauseId,
          session_id: ctx.sessionId,
          source: 'permission_interrupt',
          questions: [
            { question: 'Allow this operation?', options: [{ label: 'Allow' }, { label: 'Deny' }] },
          ],
        },
      }),
    };
  },

  answerQuestion(body, ctx) {
    const key = owner(ctx);
    const turn = pending.get(key);
    if (!turn || turn.pauseId !== body.request_id || body.source !== 'permission_interrupt') {
      throw new ProtocolHttpError(404, 'QUESTION_NOT_FOUND', 'Question not found');
    }
    if (body.status === 'answered') {
      const options = body.answers[0].selected_options;
      if (
        body.answers.length !== 1 ||
        options.length !== 1 ||
        !['Allow', 'Deny'].includes(options[0])
      ) {
        throw new ProtocolHttpError(400, 'INVALID_ANSWER', 'Select one of the offered options');
      }
    }
    pending.delete(key); // Consume the answer exactly once, before resuming the turn.
    const allowed =
      body.status === 'answered' && body.answers[0].selected_options.includes('Allow');
    const content = allowed ? 'Approved. Continued the original turn.' : 'Approval declined.';
    history.get(key)!.unshift({
      role: 'assistant',
      event_type: 'chat.final',
      content,
      request_id: turn.turnId,
    });
    turn.finish();
    return {
      turnId: turn.turnId,
      events: emit({
        id: turn.turnId,
        event: 'chat.final',
        data: { request_id: turn.turnId, session_id: ctx.sessionId, content },
      }),
    };
  },

  interrupt({ intent }, ctx) {
    const key = owner(ctx);
    const turn = pending.get(key);
    if (!turn) throw new ProtocolHttpError(404, 'TURN_NOT_FOUND', 'Turn not found');
    // The demo only has a waiting approval. A running DSH turn also implements pause/resume.
    const stopped = intent === 'cancel' || intent === 'supplement';
    if (stopped) {
      pending.delete(key);
      turn.finish();
    }
    return {
      request_id: turn.turnId,
      ok: stopped,
      data: {
        result: {
          event_type: 'chat.interrupt_result',
          intent,
          success: stopped,
          message: stopped ? 'Stopped the pending turn' : 'This turn is waiting for an approval',
        },
      },
    };
  },

  readHistory({ pageIdx, pageSize }, ctx) {
    const rows = history.get(owner(ctx)) ?? [];
    const start = (pageIdx - 1) * pageSize;
    return {
      messages: rows.slice(start, start + pageSize),
      totalPages: Math.max(1, Math.ceil(rows.length / pageSize)),
    };
  },
});
app.run('127.0.0.1', Number(process.env.PORT ?? 8080));
