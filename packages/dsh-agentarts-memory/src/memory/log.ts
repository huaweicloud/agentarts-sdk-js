/**
 * A tiny logger that prefers the host's logger and stays quiet otherwise.
 *
 * `createLogger` is the setup-time logger: with no host logger a `warn` still
 * reaches the console (an operator must see a setup problem), while `info`
 * is silent. `createDiagnosticLogger` (runtime recall/tool failures) is
 * strictly no-op without a host logger: diagnostics go to the host's log or
 * nowhere, never to stdout.
 *
 * @module dsh-agentarts-memory/memory/log
 *
 * `createDiagnosticLogger` layers per-signature dedup on top: recurring cloud
 * failures during recall report once per window per signature, not per turn.
 */

import type { Logger } from '../types.js';

/** The shim returned by {@link createLogger}. */
export interface MemoryLogger {
  info(message: string): void;
  warn(message: string): void;
}

/**
 * @param ctx - Cordis plugin context
 * @param name - logger name / prefix
 * @returns a logger that forwards to the host logger when present
 */
export function createLogger(ctx: unknown, name: string): MemoryLogger {
  const host =
    ctx !== null && typeof ctx === 'object'
      ? ((ctx as { logger?: Logger }).logger as Logger | undefined)
      : undefined;
  const prefix = `[${name}]`;

  const call = (level: 'info' | 'warn', message: string): void => {
    if (host !== undefined && typeof host[level] === 'function') {
      host[level](message);
      return;
    }
    if (level !== 'info') {
      console.warn(`${prefix} ${message}`);
    }
  };

  return {
    info: (message: string) => call('info', String(message)),
    warn: (message: string) => call('warn', String(message)),
  };
}

/** Window in which the same failure signature is logged only once. */
const DIAGNOSE_REPEAT_MS = 60_000;
/** Upper bound on remembered failure signatures. */
const DIAGNOSE_MAX_KEYS = 100;

/**
 * A warn-level logger that dedupes identical failure signatures within a
 * window. The message must already be sanitized (operation, category, HTTP
 * status, format-limited backend code — never backend text, queries or
 * credentials). With no host logger it is silent — diagnostics go to the
 * host's log or nowhere, never to stdout — and a host logger that throws
 * never propagates into the caller's result.
 *
 * @param ctx - Cordis plugin context (its `logger` when present)
 * @param name - logger name / prefix
 * @returns a logger with a deduped `warn`
 */
export function createDiagnosticLogger(ctx: unknown, name: string): MemoryLogger {
  const host =
    ctx !== null && typeof ctx === 'object'
      ? ((ctx as { logger?: Logger }).logger as Logger | undefined)
      : undefined;
  const prefix = `[${name}]`;
  const sink =
    host !== undefined && typeof host.warn === 'function'
      ? (message: string): void => {
          try {
            host.warn!(message);
          } catch {
            // A broken host logger must not break recall or the tool result.
          }
        }
      : (_message: string): void => {};
  const seen = new Map<string, number>();
  const warn = (message: string): void => {
    const now = Date.now();
    const key = String(message);
    const last = seen.get(key);
    if (last !== undefined && now - last < DIAGNOSE_REPEAT_MS) return;
    seen.set(key, now);
    if (seen.size > DIAGNOSE_MAX_KEYS) {
      // Drop the oldest half; a diagnostics ledger stays bounded.
      for (const [k, at] of [...seen.entries()].sort((a, b) => a[1] - b[1])) {
        seen.delete(k);
        if (seen.size <= Math.floor(DIAGNOSE_MAX_KEYS / 2)) break;
      }
    }
    sink(`${prefix} ${key}`);
  };
  const info =
    host !== undefined && typeof host.info === 'function'
      ? (message: string): void => {
          try {
            host.info!(message);
          } catch {
            // Same rule as warn: never propagate a host-logger failure.
          }
        }
      : (_message: string): void => {};
  return { info, warn };
}
