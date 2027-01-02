/**
 * Browser-safe, local, deterministic redaction of user query text.
 *
 * Shared by the host query builders (`memory/query.ts`) and the
 * browser-visible recall-progress contract (`shared/recall-progress.ts`):
 * both sides need the same privacy rules, and this module must stay free of
 * Node-only APIs so the browser bundle can import it directly.
 *
 * Rules:
 * - drop private-key blocks;
 * - redact credentials embedded in URLs (userinfo and secret query params);
 * - redact command-line passwords/tokens, credential assignments, bearer
 *   tokens and cloud IAM key identifiers;
 * - strip user absolute-directory prefixes (Unix/macOS/Windows) while keeping
 *   the relative tail;
 * - leave relative paths, ordinary task wording and length caps to callers.
 *
 * @module dsh-agentarts-memory/shared/query-privacy
 */

/** Marker written where a sensitive fragment was removed. */
const QUERY_REDACTED = '[redacted]';

/** Start/end markers of a PEM/PGP private-key block. */
export const PRIVATE_KEY_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----/i;
export const PRIVATE_KEY_END = /-----END [A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----/i;

const PRIVATE_KEY_BLOCK =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----|$)/gi;

/**
 * Recognizable headerless fragments: long DER blobs can start with `MII`, and an
 * OpenSSH private key blob starts with the base64 of `openssh-key-v1`.
 */
const PRIVATE_KEY_FRAGMENTS =
  /\b(?:MII[A-Za-z0-9+/]{20,}={0,2}|b3BlbnNzaC1rZXkt[A-Za-z0-9+/=]{16,})\b/g;

/**
 * Credential-bearing URL userinfo: `scheme://user:pass@host/path`. The
 * host/path tail is preserved; the userinfo is never allowed through. The
 * authority stop characters keep `?email=a@b` from matching.
 */
const URL_USERINFO = /\b([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^\s/?#@]+)@([^\s/?#]+)/g;

/** Secret query parameters on otherwise ordinary URLs. */
const URL_SECRET_PARAM =
  /([?&](?:access[-_]?token|auth[-_]?token|refresh[-_]?token|session[-_]?token|token|password|passwd|pwd|api[-_]?key|apikey|secret|key|sig|signature|auth|authorization|credentials?|x-amz-(?:signature|credential|security-token))=)[^&#\s"'<>)]*/gi;

const BEARER = /\b(bearer\s+)[^\s"',;]+/gi;
const AUTH_HEADER =
  /\b(authorization["']?\s*[:=：]\s*)(?:"[^"\r\n]*"?|'[^'\r\n]*'?|(?:(?:basic|bearer|token|digest|negotiate|apikey|api-key)\s+)?[^\s"',;]+)/gi;

/** Standalone token shapes that must never leave the machine. */
const TOKEN_SHAPES =
  /\b(?:AKIA[0-9A-Z]{16}|AKID[\w-]{10,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|xox[abprs]-[A-Za-z0-9-]{10,})\b/g;
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;

/** Credential keywords shared by assignments and command-line flags. */
const CREDENTIAL_KEYWORD =
  '(?:password|passwd|passphrase|secret|token|api[-_]?key|apikey|access[-_]?key(?:[-_]?id)?|secret[-_]?key|secret[-_]?access[-_]?key|aws[-_]?access[-_]?key[-_]?id|aws[-_]?secret[-_]?access[-_]?key|session[-_]?token|auth[-_]?token|refresh[-_]?token|access[-_]?token|client[-_]?secret|credentials?|authorization|huaweicloud_sdk_(?:ak|sk))';

/** Line-level detector kept compatible with the original SENSITIVE_LINE rule. */
const CREDENTIAL_LINE = new RegExp(
  `(?:(?:\\b|_)(?:${CREDENTIAL_KEYWORD})\\b|密码|口令|密钥|凭证)["']?\\s*[:=：]|\\bbearer\\s+\\S+|AKID[\\w-]{10,}`,
  'i',
);

/**
 * Long command-line secret flags: `--password=secret`, `--token secret`,
 * `--api-key=...`, `--proxy-password secret`, `--pass value`. The flag
 * name stays, the value does not.
 */
const CLI_LONG_FLAG = new RegExp(
  `(--?[A-Za-z0-9_-]{0,100}(?:${CREDENTIAL_KEYWORD}|pass))(=|\\s+)(?:"[^"\r\n]*"?|'[^'\r\n]*'?|[^\\s"']+)`,
  'gi',
);

/** `curl -u user:pass`, `--user user:pass`, `--user=user:pass`, `-uuser:pass`. */
const CLI_USER_FLAG = /(^|\s)(--?user|-u)(=|\s+)(?:"[^"\r\n]*"?|'[^'\r\n]*'?|[^\s"']+)/gi;
const CLI_USER_ATTACHED = /(^|\s)(-u)([^\s"']*:[^\s"']*)/gi;

/**
 * Inline password flags of commands whose short option is a credential:
 * `mysql -pSecret`, `sshpass -p secret`, `redis-cli -a secret`.
 */
const CLI_SHORT_SECRET =
  /\b((?:mysql|mysqldump|mariadb|mariadb-dump|sshpass|redis-cli|docker\s+login|podman\s+login|helm\s+registry\s+login)\b[^\r\n]*?\s-(?:p|a))(?:(?:=|\s+))?(?:"[^"\r\n]*"?|'[^'\r\n]*'?|[^\s"']+)/gi;

/** `password=...`, `"api_key": "..."`, Chinese 密码：... and similar. */
const CREDENTIAL_ASSIGNMENT = new RegExp(
  `((?:(?:\\b|_)(?:${CREDENTIAL_KEYWORD})\\b|密码|口令|密钥|凭证)["']?\\s*[:=：]\\s*)(?:"[^"\r\n]*"?|'[^'\r\n]*'?|\\[redacted\\]|[^\\s,;&)\\]}"'，。；、]+)`,
  'gi',
);

/** Strip personal home prefixes, retaining the relative path for relevance. */
const POSIX_HOME =
  /(^|[^A-Za-z0-9._~/-])(?:file:\/\/)?\/(?:home|Users)\/([^/\s"'`<>]+)((?:\/[^\s"'`<>]*)?)/g;
const WSL_HOME =
  /(^|[^A-Za-z0-9._~/-])(?:file:\/\/)?\/mnt\/[A-Za-z]\/Users\/([^/\s"'`<>]+)((?:\/[^\s"'`<>]*)?)/gi;
const WINDOWS_HOME =
  /(^|[^A-Za-z0-9._~-])([A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"'`<>]+)((?:[\\/][^\s"'`<>]*)?)/gi;
const ROOT_HOME =
  /(^|[^A-Za-z0-9._~/-])(?:file:\/\/)?\/root((?:\/[^\s"'`<>]*)?)(?![A-Za-z0-9._-])/g;

const REDACTED_RE = /\[redacted\]/gi;
const REDACTED_AUTH_URL = /\b[A-Za-z][A-Za-z0-9+.-]*:\/\/\[redacted\]@[^\s"'`<>]+/gi;
const REDACTED_BEARER = /\bbearer\s+\[redacted\]/gi;
const REDACTED_LONG_FLAG = new RegExp(
  `(?:^|\\s)--?[A-Za-z0-9_-]{0,100}(?:${CREDENTIAL_KEYWORD}|pass)(?:=|\\s+)\\[redacted\\]`,
  'gi',
);
const REDACTED_SHORT_FLAG = /(?:^|\s)(?:-(?:p|a|u)|--?user)(?:=|\s+)?\[redacted\]/gi;
const REDACTED_ASSIGNMENT = new RegExp(
  `(?:[A-Za-z0-9_.-]{0,100}_)?(?:${CREDENTIAL_KEYWORD}|pass)["']?\\s*[:=：]\\s*\\[redacted\\]`,
  'gi',
);

/** Whether a single line looks like a credential assignment/header. */
export function hasCredentialLikeContent(line: string): boolean {
  // A URL query parameter can be masked without losing the surrounding task.
  return CREDENTIAL_LINE.test(line.replace(URL_SECRET_PARAM, ''));
}

/**
 * Redact sensitive fragments from arbitrary query text while preserving line
 * breaks, task wording, relative paths and punctuation. The host and browser apply the same rules.
 */
export function redactSensitiveQuery(input: string): string {
  // Capture groups keep the flag, scheme or separator around the masked value.
  return input
    .replace(PRIVATE_KEY_BLOCK, QUERY_REDACTED)
    .replace(PRIVATE_KEY_FRAGMENTS, QUERY_REDACTED)
    .replace(URL_USERINFO, `$1${QUERY_REDACTED}@$3`)
    .replace(URL_SECRET_PARAM, `$1${QUERY_REDACTED}`)
    .replace(BEARER, `$1${QUERY_REDACTED}`)
    .replace(AUTH_HEADER, `$1${QUERY_REDACTED}`)
    .replace(TOKEN_SHAPES, QUERY_REDACTED)
    .replace(JWT, QUERY_REDACTED)
    .replace(CLI_LONG_FLAG, `$1$2${QUERY_REDACTED}`)
    .replace(CLI_USER_FLAG, `$1$2$3${QUERY_REDACTED}`)
    .replace(CLI_USER_ATTACHED, `$1$2${QUERY_REDACTED}`)
    .replace(CLI_SHORT_SECRET, `$1${QUERY_REDACTED}`)
    .replace(CREDENTIAL_ASSIGNMENT, `$1${QUERY_REDACTED}`)
    .replace(WSL_HOME, '$1~$3')
    .replace(POSIX_HOME, '$1~$3')
    .replace(WINDOWS_HOME, '$1~$3')
    .replace(ROOT_HOME, '$1~$2');
}

/**
 * Whether text still carries queryable content after sensitive fragments
 * were replaced. Used to drop a line/query that consisted only of a secret,
 * credential header or private-key block instead of searching for a marker.
 */
export function hasQuerySignal(text: string): boolean {
  if (text === '') return false;
  const remaining = text
    .replace(REDACTED_AUTH_URL, ' ')
    .replace(REDACTED_BEARER, ' ')
    .replace(REDACTED_LONG_FLAG, ' ')
    .replace(REDACTED_SHORT_FLAG, ' ')
    .replace(REDACTED_ASSIGNMENT, ' ')
    .replace(REDACTED_RE, ' ');
  return remaining.replace(/[\s"'`~=:：,;，。；、()[\]{}<>|\\/._-]+/g, '') !== '';
}
