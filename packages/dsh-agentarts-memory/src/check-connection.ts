import { AgentArtsMemoryClient, resolveMemoryEndpoint } from './shared/agentarts-memory-client.js';
import { CredentialProvider, MEMORY_API_KEY_ENV } from './shared/credential-provider.js';
import {
  CHECK_FIELDS,
  CHECK_PATH,
  CHECK_TIMEOUT_MS,
  STATUS_PATH,
  type CheckError,
  type ConnectionDraft,
} from './shared/connection-check.js';
import { SessionStoreError } from './shared/session-store-error.js';
import type { ToolContext } from './types.js';

export const REF_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

interface SettingsSource {
  current(): ConnectionDraft;
  overrides(): { spaceId?: string; endpoint?: string };
  resolveKey(reference: string): Promise<string | undefined>;
  hasProvider(): boolean;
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

async function check(
  source: SettingsSource,
  changes: ConnectionDraft,
  signal: AbortSignal,
): Promise<CheckError | undefined> {
  const current = source.current();
  const next = { ...current, ...changes };
  const env = source.overrides();
  const space = env.spaceId || next.spaceId?.trim();
  const address = env.endpoint || next.endpoint?.trim();
  if (!space || space === '.' || space === '..') return 'missingSpace';
  if (!address) return 'missingEndpoint';
  if (
    (env.spaceId && changes.spaceId !== undefined && changes.spaceId.trim() !== space) ||
    (env.endpoint && changes.endpoint !== undefined && changes.endpoint.trim() !== address)
  )
    return 'environmentConflict';

  const authType = next.authType ?? 'API_KEY';
  if (authType !== 'API_KEY' && authType !== 'IAM') return 'checkFailed';
  let endpoint: URL;
  try {
    endpoint = resolveMemoryEndpoint(address);
  } catch {
    return 'invalidEndpoint';
  }
  if (authType === 'IAM' && endpoint.protocol !== 'https:') return 'invalidEndpoint';
  const reference = next.apiKeyEnv?.trim() || MEMORY_API_KEY_ENV;
  if (!REF_NAME.test(reference)) return 'invalidReference';
  if (next['identity.mode'] === 'provider' && !source.hasProvider()) return 'missingProvider';

  let apiKey: string | undefined;
  if (authType === 'API_KEY') {
    apiKey = next.apiKey?.trim() || (await source.resolveKey(reference).catch(() => undefined));
    if (!apiKey) return 'missingKey';
  }

  // A draft must not redirect an existing secret to an arbitrary new server.
  // Allow the regional data plane, the already configured origin, or a fresh key.
  if (
    !(authType === 'API_KEY' && changes.apiKey?.trim()) &&
    !/^https:\/\/memory\.[a-z0-9-]+\.huaweicloud-agentarts\.com$/.test(endpoint.origin)
  ) {
    try {
      if (
        resolveMemoryEndpoint(env.endpoint || current.endpoint?.trim()).origin !== endpoint.origin
      )
        return 'newOrigin';
    } catch {
      return 'newOrigin';
    }
  }
  const credentials = new CredentialProvider({ authType, apiKey });
  if (authType === 'IAM') {
    try {
      await credentials.getCredentials(signal);
    } catch {
      return 'iamFailed';
    }
  }
  const client = new AgentArtsMemoryClient(endpoint, space, credentials);
  try {
    const page = await client.listSessions({ limit: 1, offset: 0, signal, singleAttempt: true });
    return Array.isArray(page?.items) ? undefined : 'checkFailed';
  } catch (error) {
    if (error instanceof SessionStoreError) {
      if (error.status === 401 || error.status === 403) return 'accessDenied';
      if (error.status === 404) return 'spaceNotFound';
    }
    return 'checkFailed';
  }
}

/** Connection authenticates exact routes and admits only the owner. Register
 * independently of persistence so even an incomplete installation can check a draft. */
export function registerConnectionCheck(
  ctx: ToolContext,
  source: SettingsSource,
  options: { isReady?: () => boolean } = {},
): void {
  ctx.inject?.(['connection'], (scope) => {
    const lifetime = new AbortController();
    scope.effect(() => () => lifetime.abort());
    // The readiness probe the client polls while the host completes this
    // plugin's persistence handoff: one boolean, no session data, no config.
    scope.get('connection').fetch.register({
      path: STATUS_PATH,
      methods: ['GET'],
      requestBody: 'buffered',
      async fetch(): Promise<Response> {
        return Response.json({ ok: true, ready: options.isReady?.() === true });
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
        // Credential stores may not implement cancellation. Bound the wait even
        // when resolution stalls. A late result cannot dispatch with this signal.
        const timeout = new Promise<'checkTimeout'>((resolve) => {
          signal.addEventListener('abort', () => resolve('checkTimeout'), { once: true });
        });
        const error = await Promise.race([check(source, changes, signal), timeout]).catch(
          () => 'checkFailed',
        );
        return Response.json(
          signal.aborted ? { error: 'checkTimeout' } : error ? { error } : { ok: true },
        );
      },
    });
  });
}
