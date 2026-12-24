/**
 * A tiny logger that prefers the host's logger and stays quiet otherwise.
 *
 * Best-effort features (recall, capture) must not print to stdout when the
 * hosting profile has no logger; the gateway errors they swallow are reported
 * once through this shim instead.
 *
 * @module dsh-agentarts-memory/memory/log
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
