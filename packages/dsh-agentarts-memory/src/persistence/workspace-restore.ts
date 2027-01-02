/** Workspace registry/entity surface needed to restore a resumed session's group. */
interface WorkspaceLike {
  id?: string;
  attachSession(sessionId: string): Promise<void>;
}

interface WorkspaceRegistryLike {
  resolveBySession?(sessionId: string): unknown;
  findByMainDirectory?(path: string): Promise<readonly WorkspaceLike[]>;
}

/** Payload of the host's `agent/created` event. */
export interface AgentCreatedPayload {
  agent?: {
    id?: string;
    session?: {
      id?: string;
      header?: { id?: string; cwd?: string };
    };
  };
  source?: string;
}

/**
 * Put a resumed session back under the workspace whose main directory matches
 * its header cwd.
 *
 * Workspace membership is local DSH state and is not part of the session
 * record stored in AgentArts. A session restored from the cloud therefore
 * appears in "Ungrouped" even when its original workspace still exists. On
 * resume (opening or replying to the session), attach it when exactly one
 * registered workspace starts in the session's directory. Failure is logged
 * and never blocks the resume.
 */
export async function reattachResumedSession(
  ctx: {
    get?(name: string): unknown;
    reflect?: { get?(name: string): unknown };
    logger?: { warn?(message: string): void };
  },
  agent: AgentCreatedPayload['agent'],
): Promise<void> {
  const session = agent?.session;
  const sessionId =
    typeof session?.id === 'string'
      ? session.id
      : typeof session?.header?.id === 'string'
        ? session.header.id
        : '';
  const cwd = session?.header?.cwd;
  if (!sessionId || typeof cwd !== 'string' || !cwd) return;
  try {
    const registry = (ctx.get?.('workspaceRegistry') ??
      ctx.reflect?.get?.('workspaceRegistry')) as WorkspaceRegistryLike | undefined;
    if (!registry || typeof registry.findByMainDirectory !== 'function') return;
    if (registry.resolveBySession?.(sessionId) !== undefined) return;
    const matches = await registry.findByMainDirectory(cwd);
    if (matches.length !== 1) {
      if (matches.length > 1) {
        ctx.logger?.warn?.(
          'Multiple workspaces match the resumed session. Leaving it ungrouped.',
        );
      }
      return;
    }
    await matches[0]!.attachSession(sessionId);
  } catch {
    ctx.logger?.warn?.('Could not restore workspace grouping for a resumed session.');
  }
}
