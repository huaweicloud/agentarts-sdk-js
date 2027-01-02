import { AgentArtsMemoryClient, type MemoryTarget } from '../shared/agentarts-memory-client.js';
import type { MemoryIdentity } from '../shared/identity.js';
import type { CordisContext } from '../types.js';
import { within } from './abort.js';
import { classifyFailure, MemoryError } from './failure.js';
import { createDiagnosticLogger } from './log.js';
import { buildSearchBody, normalizeSearchResponse, type SearchBodyOptions } from './search-shape.js';
import type { SearchCooldown, SearchOutcome } from './search-throttle.js';

export interface SearchBackend {
  target: MemoryTarget;
  namespace: string;
}

// Generation zero is the first credential. The namespace also partitions cache,
// preference checks and cooldowns before the first rotation.
export function backendOf(client: AgentArtsMemoryClient): SearchBackend {
  const target = client.currentTarget();
  const namespace = JSON.stringify([AgentArtsMemoryClient.namespaceOf(target), client.authenticationGeneration]);
  return { target, namespace };
}

export function assertCurrent(client: AgentArtsMemoryClient, backend: SearchBackend): void {
  if (backend.namespace !== backendOf(client).namespace) {
    throw new MemoryError('conflict', 'The memory connection changed during the search');
  }
}

/**
 * Optional per-call activity hook for the recall progress view. `started`
 * fires only after cooldown admission and request-body preparation
 * succeeded — a skipped or unparsable search reports nothing; `settled` fires
 * exactly once per attempt, in the `finally`, whatever the outcome. The
 * query is the actual `options.query` of the dispatched attempt, when one is
 * present (the preference lane is condition-only).
 */
export interface SearchActivityHook {
  started(query: string | undefined): void;
  settled(query: string | undefined): void;
}

export function createSearch(
  ctx: CordisContext,
  client: AgentArtsMemoryClient,
  cooldown: SearchCooldown,
  label: 'memory search' | 'recall search',
) {
  const diagnostics = createDiagnosticLogger(ctx, 'dsh-agentarts-memory');
  return async (
    identity: MemoryIdentity,
    options: SearchBodyOptions,
    signal: AbortSignal,
    backend: SearchBackend,
    hook?: SearchActivityHook,
  ) => {
    signal.throwIfAborted();
    assertCurrent(client, backend);
    const admission = cooldown.acquire(backend.namespace, identity);
    if (!admission.ok) {
      // A skipped request must never populate the successful-result cache.
      throw new MemoryError(admission.code, 'memory search is paused briefly after a recent failure; continue with current context and retry later');
    }
    let reported = false;
    let outcome: SearchOutcome = { kind: 'cancelled' };
    try {
      const body = buildSearchBody({ ...options, actorId: identity.actorId, assistantId: identity.assistantId });
      // Only a genuinely dispatched search is activity: admission passed and
      // the wire body is built. Cache hits (skipped before here by the
      // caller) and cooldown skips never reach this line.
      if (hook) {
        reported = true;
        hook.started(options.query);
      }
      // Credential resolution can outlive the caller's deadline.
      const payload = await within(client.searchMemories(body, signal, backend.target), signal);
      signal.throwIfAborted();
      assertCurrent(client, backend);
      const hits = normalizeSearchResponse(payload, identity);
      outcome = { kind: 'success' };
      return hits;
    } catch (error) {
      signal.throwIfAborted();
      const failure = classifyFailure(error, label);
      if (failure.code === 'conflict') throw failure;
      outcome = { kind: 'failure', code: failure.code, retryAt: failure.retryAt };
      diagnostics.warn(
        `${label} failed: category=${failure.code}` +
          (failure.status !== undefined ? ` status=${failure.status}` : '') +
          (failure.backendCode !== undefined ? ` code=${failure.backendCode}` : ''),
      );
      throw failure;
    } finally {
      if (reported) hook?.settled(options.query);
      admission.report(outcome);
    }
  };
}
