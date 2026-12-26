import type { ManagedAgentPlaygroundRequest } from './managed-agent-chat-types.js';

const credentialParameter =
  /^(accesskeyid|awsaccesskeyid|signature|token|security-?token|x-(?:obs|amz)-(?:signature|credential|security-token))$/i;

const signingParameter =
  /^(?:access[-_]?key(?:[-_]?id)?|secret[-_]?key|ak|sk|authorization|credential|password|api[-_]?key|(?:access|security|auth|session)[-_]?token|expires|x-(?:obs|amz)-(?:algorithm|date|expires|signedheaders))$/i;

/** Plugin archives use unsigned direct links. Skills retain their existing signed URL support. */
export function isPlaygroundPluginUrl(value: unknown): boolean {
  if (typeof value !== 'string' || value.length > 16383 || !/^https:\/\/.+/u.test(value))
    return false;
  try {
    const url = new URL(value);
    if (url.username || url.password || url.href.includes('#')) return false;
    for (const name of url.searchParams.keys()) {
      if (credentialParameter.test(name) || signingParameter.test(name)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Capture credentials from the request before handing its mutable configuration to an Adapter. */
export function createPlaygroundDiagnosticRedactor(
  request: ManagedAgentPlaygroundRequest,
): ((text: string) => string) | undefined {
  const secrets = new Set<string>();
  const urls = [
    ...(Array.isArray(request.skills) ? request.skills.map((skill) => skill?.obs?.obs_url) : []),
    ...(Array.isArray(request.plugins) ? request.plugins.map((plugin) => plugin?.obs_url) : []),
  ];
  for (const url of urls) {
    if (typeof url !== 'string' || !url) continue;
    secrets.add(url);
    const query = url.indexOf('?');
    if (query < 0) continue;
    const queryString = url.slice(query + 1).split('#', 1)[0]!;
    for (const parameter of queryString.split('&')) {
      const separator = parameter.indexOf('=');
      if (separator < 0) continue;
      // Keep the raw and URL-decoded values: diagnostics may print either representation.
      const raw = parameter.slice(separator + 1);
      const [entry] = new URLSearchParams(parameter);
      if (!entry || !credentialParameter.test(entry[0])) continue;
      if (raw) secrets.add(raw);
      if (entry[1]) secrets.add(entry[1]);
    }
  }
  if (!secrets.size) return undefined;
  // Replace full URLs before their individual parameters.
  const longestFirst = [...secrets].sort((a, b) => b.length - a.length);
  return (text) => {
    // Boundaries mark redactions. Insert placeholders only after all values are processed.
    let fragments = [text];
    for (const secret of longestFirst) {
      if (text.includes(secret))
        fragments = fragments.flatMap((fragment) => fragment.split(secret));
    }
    return fragments.join('[REDACTED]');
  };
}

/** Apply request-scoped redaction to a JSON error payload, including gateway extension fields. */
function redactJson(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map((item) => redactJson(item, redact));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => [redact(name), redactJson(item, redact)]),
    );
  }
  return value;
}

/** Redact chat.error diagnostics while preserving its envelope and turn correlation. */
export function redactPlaygroundDiagnostic(
  value: unknown,
  redact: (text: string) => string,
): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return redactJson(value, redact);
  return Object.fromEntries(
    Object.entries(value).map(([name, item]) => {
      if (
        (name === 'session_id' || name === 'request_id' || name === 'event_type') &&
        typeof item === 'string'
      ) {
        return [name, item];
      }
      return [name === 'error' ? name : redact(name), redactJson(item, redact)];
    }),
  );
}
