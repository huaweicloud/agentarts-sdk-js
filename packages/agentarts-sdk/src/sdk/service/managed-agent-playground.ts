import type { ManagedAgentPlaygroundRequest } from './managed-agent-chat-types.js';

const credentialParameter =
  /^(accesskeyid|awsaccesskeyid|signature|token|security-?token|x-(?:obs|amz)-(?:signature|credential|security-token))$/i;

/** Capture credentials from the request before handing its mutable configuration to an Adapter. */
export function createPlaygroundDiagnosticRedactor(
  request: ManagedAgentPlaygroundRequest,
): ((text: string) => string) | undefined {
  const secrets = new Set<string>();
  if (!Array.isArray(request.skills)) return undefined;
  for (const skill of request.skills) {
    const url = skill?.obs?.obs_url;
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
