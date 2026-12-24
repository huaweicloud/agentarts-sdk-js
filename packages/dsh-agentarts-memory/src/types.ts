/**
 * Minimal structural types for the DSH Cordis plugin context this package
 * touches.
 *
 * The original plugins intentionally import no `@deepseek-ai/*` package beyond
 * what the session persistence layer needs, so the context is described by the
 * surface actually used: event listeners (`on`), scoped disposables
 * (`effect`), optional service lookups (`get` / `reflect.get`), the logger and
 * the tool registry. If DSH widens the real Cordis context, these interfaces
 * widen with the call sites — no deep type coupling.
 *
 * @module dsh-agentarts-memory/types
 */

/** A teardown callback returned by registrations. */
export type Dispose = () => void;

/** Host logger levels this package reports through. */
export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

/** Rendered output block of a tool result. */
export interface ToolRenderBlock {
  type: 'text';
  text: string;
}

/** One `ctx.tools.register()` definition (hand-written JSON Schema, no dsh-tools import). */
export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  output?: {
    schema: Record<string, unknown>;
    render?(args: unknown, value: unknown): ToolRenderBlock[];
  };
  execute(args: unknown, exec: unknown): Promise<unknown>;
}

/** The `tools` service (declared via `inject: ['tools']`). */
export interface ToolRegistry {
  register(definition: ToolDefinition): Dispose;
}

/** One `systemPrompt.section()` registration. */
export interface SystemPromptRegistry {
  section(options: { name: string; order: number; text: string }): Dispose;
}

/** A `/command` registration. */
export interface CommandDefinition {
  name: string;
  description: string;
  input?: { hint?: string };
  handler(invocation: unknown): Promise<{ kind: string; text: string }>;
}

/** The `commands` registry, read through `ctx.get` / `ctx.reflect.get`. */
export interface CommandRegistry {
  register(definition: CommandDefinition): Dispose;
}

/**
 * The Cordis context surface used by the memory features. The session
 * persistence sub-plugin only needs the base members; `tools` is declared as
 * an `inject` dependency of the merged plugin.
 */
export interface CordisContext {
  on(event: string, listener: (...args: any[]) => any): Dispose;
  effect(register: () => any, label?: string): void;
  get(key: string): any;
  reflect?: { get(key: string): any };
  logger?: Logger;
  plugin(plugin: unknown, options?: unknown): Promise<unknown>;
}

/** Cordis context with the injected `tools` service present. */
export interface ToolContext extends CordisContext {
  tools: ToolRegistry;
}
