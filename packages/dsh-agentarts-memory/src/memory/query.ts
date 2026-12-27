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

/**
 * Credential-assignment shapes: a secret keyword actually being *assigned*
 * (`password=…`, `API_KEY: …`), the Huawei Cloud IAM credential variables this
 * repo's SDK reads (`HUAWEICLOUD_SDK_AK/SK=…`), an Authorization header, a
 * bearer blob, or a private-key block. The bare keyword alone never matches —
 * "优化 token 消耗" and "请检查 auth 模块报错" are ordinary task text and must
 * survive.
 */
const SENSITIVE_LINE =
  /(?:(?:\b|_)(?:password|passwd|passphrase|secret|token|api[-_]?key|access[-_]?key|credentials?|aws_access_key_id|authorization|huaweicloud_sdk_ak|huaweicloud_sdk_sk)\b|密码|口令|密钥|凭证)["']?\s*[:=：]|\bbearer\s+\S+|AKID[\w-]{10,}/i;
const PRIVATE_KEY_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i;
const PRIVATE_KEY_END = /-----END [A-Z0-9 ]*PRIVATE KEY-----/i;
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

/** A follow-up cue is a short prompt; longer text is a task of its own. */
const FOLLOWUP_MAX_CHARS = 24;

/** Chinese follow-up cues: bare continuations or "still broken" complaints. */
const FOLLOWUP_ZH =
  /^(?:(?:请|麻烦)?(?:再)?(?:继续|接着(?:说|做|试|来|跑)?|再来(?:一次|一遍)?|接着来|往下(?:说|做|继续)?)(?:吧|啊|呢|了)?|(?:请|麻烦)?再(?:试|跑|来|做|说|看|检查)(?:试|看|一次|一遍)?(?:吧|啊|呢|了)?|(?:还是|都|怎么|怎么还|仍旧|依旧)?(?:不|没)(?:行|对|好|可以|用|效果|成功|搞定|弄好)(?:啊|呀|呢|了|哈)?|(?:还是|仍旧|依旧)(?:会|在)?(?:报错|失败|崩溃|出错|挂了)|不对(?:啊|呀)?|没(?:用|效果)(?:啊|呀)?)$/;

/** English follow-up cues, case-insensitive, punctuation stripped before matching. */
const FOLLOWUP_EN =
  /^(?:continue|go on|keep going|next|again|try again|once more|still (?:not )?(?:working|broken|failing|fails|wrong|no luck)|not working|no luck|it (?:still )?(?:fails|failed|errors|crashes))$/;

/**
 * Whether a short admitted input is an explicit follow-up on the current task
 * (RFC 0003): only such cues inherit the session's last task as the search
 * query. A short *new* task ("改个标题") must not — it describes its own
 * object, so inheriting an unrelated query would search the wrong thing. The
 * rule is deliberately conservative: anything the patterns do not fully match
 * counts as a new task.
 *
 * @param text - the composed (cleaned) query of the admitted input
 */
export function isExplicitFollowUp(text: string): boolean {
  const compact = text.replace(/[。.!！?？,，、;；~\s]+/g, '').toLowerCase();
  if (compact === '' || [...compact].length > FOLLOWUP_MAX_CHARS) return false;
  if (FOLLOWUP_ZH.test(compact)) return true;
  const spaced = text
    .replace(/[。.!！?？,，、;；]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  return FOLLOWUP_EN.test(spaced);
}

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
  let inKey = false;
  for (const line of raw.split(/\r\n?|\n/)) {
    // A PEM block can end in a short line that does not look like a blob.
    // Drop through the footer (or the end of an incomplete input).
    if (PRIVATE_KEY_BEGIN.test(line)) inKey = true;
    if (inKey || PRIVATE_KEY_END.test(line)) {
      if (PRIVATE_KEY_END.test(line)) inKey = false;
      continue;
    }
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
  const reduced = reduce(lines).join('\n');
  if (reduced.length <= MAX_QUERY_CHARS) return reduced;
  // Even signal lines can fill the budget. Keep the user's closing constraints.
  const separator = '\n…\n';
  let tail = reduced.length - Math.floor(MAX_QUERY_CHARS / 4);
  if (/[\uDC00-\uDFFF]/.test(reduced[tail]!)) tail++;
  const suffix = separator + reduced.slice(tail);
  return truncateByCodePoints(reduced, MAX_QUERY_CHARS - suffix.length) + suffix;
}
