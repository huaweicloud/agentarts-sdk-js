import { EventType, type RunErrorEvent, type TokenUsage } from '@ag-ui/core';
import { TokenUsageSchema } from '@ag-ui/core/schemas';
import { protocolSnapshot } from '@huaweicloud/agentarts-sdk/sdk/runtime';
import { z } from 'zod';

// The upstream schema permits extensions. Only persist standard usage fields.
const usageSchema = z.array(TokenUsageSchema.strip());
export function terminalUsage(usage?: TokenUsage[]): { usage?: TokenUsage[] } {
  if (usage === undefined) return {};
  return { usage: usageSchema.parse(protocolSnapshot(usage, 256 * 1024)) };
}

const publicFailures = new WeakMap<object, RunErrorEvent>();

/** Explicitly public, application-authored details. Never pass upstream exception text. */
export class AguiExecutionError extends Error {
  constructor(options: { code: string; message: string; usage?: TokenUsage[] }) {
    const { code, message } = options;
    if (typeof code !== 'string' || !/^[A-Za-z][A-Za-z0-9_.-]{0,127}$/.test(code) ||
        typeof message !== 'string' || !message.trim() || message.length > 1024 || /[\u0000-\u001f\u007f]/u.test(message)) {
      throw new TypeError('Invalid public AG-UI execution error');
    }
    super(message);
    this.name = 'AguiExecutionError';
    // Snapshot at construction. Later mutations, stack, cause and extra fields stay private.
    publicFailures.set(this, { type: EventType.RUN_ERROR, code, message, ...terminalUsage(options.usage) });
  }
}

export function executionFailure(error?: unknown): RunErrorEvent {
  const details = error && typeof error === 'object' ? publicFailures.get(error) : undefined;
  return details ?? { type: EventType.RUN_ERROR, message: 'Agent execution failed', code: 'EXECUTION_FAILED' };
}
