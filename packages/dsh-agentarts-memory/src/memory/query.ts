/**
 * Search-query construction for automatic recall (RFC 0003): turn the admitted
 * user text into a bounded, safe query. Everything here is local and
 * deterministic — no model calls, no network.
 *
 * Rules implemented:
 * - merge intra-line whitespace, drop blank and duplicate lines;
 * - drop credential-like and noisy lines (progress bars, install logs);
 * - prefer the user's goal, trailing constraints, paths, modules and error
 *   codes when the input is too long; drop repeated stack frames;
 * - cap the final text at 2,000 UTF-16 units without splitting surrogate
 *   pairs (the AgentArts SearchCoreSpaceMemories query limit).
 *
 * @module dsh-agentarts-memory/memory/query
 */

/** The AgentArts search-query length limit, in UTF-16 units. */
export const MAX_QUERY_CHARS = 2000;

/** Lines that look like credentials or keys never become a search query. */
const SENSITIVE_LINE =
  /(?:password|passwd|passphrase|secret|token|api[-_]?key|access[-_]?key|authorization|auth|bearer\s|credential|private key|BEGIN [A-Z ]*PRIVATE KEY|AKID[\w-]{10,}|aws_access_key_id)/i;
/** Opaque blobs: long base64/hex runs are never signal. */
const BLOB_LINE = /^[A-Za-z0-9+/=_-]{40,}$/;
/** Install progress, timings and spinners. */
const NOISY_LINE =
  /^(?:npm (?:warn|notice|info)\b|\d+ packages? (?:in|updated|added|removed)|added \d+ packages|removed \d+ packages|found \d+ vulnerabilities|[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]|[✓✔✗×]\s|\d+% *\|*[█▉▊▍▌▋▏▎ ]*\|? *\d*\/\d+|\s*at\s+[\w$.<>\/]+.*:\d+:\d+|\d+[mh]?\d*\.\d+s\b.*(?:compiling|building|done))/;
/** Lines worth keeping in a reduced long input. */
const SIGNAL_LINE =
  /\b(?:error|errno|exception|failed|failure|cannot|can't|not found|enoent|eacces|报错|错误|失败|无法)\b|\/[\w.@/-]+|\b[A-Za-z]*Error\b|\b[A-Z]{2,}[0-9]{2,}\b|:[0-9]+(?::[0-9]+)?$/i;

/** Window and look-back bounds for the short-follow-up task search. */
export const LOOKBACK_WINDOW = 128;
export const LOOKBACK_LIMIT = 2048;

/**
 * Cap a string at `max` UTF-16 units, cutting only at code-point boundaries so
 * a surrogate pair is never split.
 *
 * @param text - the final query text
 * @param max - the UTF-16 unit limit
 */
export function truncateByCodePoints(text: string, max: number = MAX_QUERY_CHARS): string {
  if (text.length <= max) return text;
  let units = 0;
  for (const point of text) {
    const size = point.length;
    if (units + size > max) break;
    units += size;
  }
  return text.slice(0, units);
}

function safe(line: string): boolean {
  return !SENSITIVE_LINE.test(line) && !BLOB_LINE.test(line) && !NOISY_LINE.test(line);
}

/** Split into trimmed, de-duplicated, safe lines in original order. */
function cleanLines(raw: string): string[] {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.replace(/\s+/g, ' ').trim();
    if (trimmed === '' || seen.has(trimmed) || !safe(trimmed)) continue;
    seen.add(trimmed);
    lines.push(trimmed);
  }
  return lines;
}

/** Keep the strongest lines when the cleaned input still exceeds the cap. */
function reduce(lines: string[]): string[] {
  const keep = new Set<number>();
  const head = Math.min(3, lines.length);
  for (let i = 0; i < head; i++) keep.add(i);
  for (let i = Math.max(head, lines.length - 3); i < lines.length; i++) keep.add(i);
  lines.forEach((line, index) => {
    if (SIGNAL_LINE.test(line)) keep.add(index);
  });
  return lines.filter((_, index) => keep.has(index));
}

/**
 * Compose the search query from the raw admitted user text. Returns the final
 * query — capped, de-duplicated and stripped of unsafe lines; empty when
 * nothing safe remains (the caller must then skip the search, never fall back
 * to an unfiltered one).
 *
 * @param raw - the concatenated user text admitted this turn
 */
export function composeQuery(raw: string): string {
  const lines = cleanLines(raw);
  if (!lines.length) return '';
  const joined = lines.join('\n');
  if (joined.length <= MAX_QUERY_CHARS) return joined;
  return truncateByCodePoints(reduce(lines).join('\n'));
}
