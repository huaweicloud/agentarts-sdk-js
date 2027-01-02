/**
 * Pure geometry for the reference-row peek preview — DOM-free by contract
 * (the shared root typecheck imports it through the tests without a DOM
 * lib): the caller measures the hovered row, the list and the clip window,
 * applies the returned width, measures the rendered height, then asks for
 * the side.
 *
 * The preview anchors to the hovered row: the card is ~380px wide,
 * clamped inside the clip window with an 8px margin and aligned to the
 * row's start edge when it fits. Below is preferred — the body starts a
 * ~8px gap under the row — then above, which clears the stricter of the
 * list's top and the clip window's top (the list heading and the answer
 * above stay uncovered). Both candidates must fit entirely inside the clip,
 * and the row itself must intersect the clip: a row scrolled out of the
 * clipping bounds owns no preview. With room on neither side there is no
 * peek at all and the row keeps its inline expansion.
 */

/** The clip window a preview must stay inside, one bound pair per axis. */
export interface ClipRect {
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
}

/** Preferred visible card width; the card shrinks below it with the clip. */
export const PEEK_WIDTH_MAX = 380;
/** Below this width there is no peek — the inline expansion serves alone. */
export const PEEK_WIDTH_MIN = 180;
/** Horizontal breathing room between the card and the clip edges. */
export const PEEK_MARGIN = 8;
/** Vertical breathing room between the row and the card body. */
export const PEEK_GAP = 8;

/**
 * The card's width and left edge: the preference clamped to the clip
 * window minus its margins, the left edge aligned to the row's start and
 * clamped inside the clip. Null when the clip is too narrow for a readable
 * card.
 */
export function peekWidth(clip: ClipRect, rowLeft: number): { left: number; width: number } | null {
  const available = clip.right - clip.left - PEEK_MARGIN * 2;
  if (available < PEEK_WIDTH_MIN) return null;
  const width = Math.min(PEEK_WIDTH_MAX, available);
  const left = Math.min(
    Math.max(rowLeft, clip.left + PEEK_MARGIN),
    clip.right - PEEK_MARGIN - width,
  );
  return { left, width };
}

/**
 * Which side of the row the card sits on: below when the whole card fits
 * between the row's bottom edge and the clip's bottom; otherwise above
 * when it fits between the ceiling (the stricter of the clip's top and
 * the list's top — never over the answer above or the list heading) and
 * the row's top edge. Both candidates lie entirely inside the clip's
 * vertical band, and the row itself must intersect the clip — a row
 * scrolled out of view owns no floating preview. Null when neither side
 * has room — the row keeps its inline expansion.
 *
 * `height` is the outer box's rendered height at the chosen width, gap
 * padding included: the outer box spans from the implied top for exactly
 * that height.
 */
export function peekSide(input: {
  readonly rowTop: number;
  readonly rowBottom: number;
  readonly listTop: number;
  readonly clip: ClipRect;
  readonly height: number;
}): 'above' | 'below' | null {
  // The row must be on screen: a row scrolled past either clip edge
  // leaves no preview behind.
  if (input.rowBottom <= input.clip.top || input.rowTop >= input.clip.bottom) return null;
  // Below: the outer box starts at the row's bottom edge and carries the
  // gap in its top padding; the visible body never covers the row.
  if (input.rowBottom + input.height <= input.clip.bottom) return 'below';
  // Above: card bottom flush with the row's top edge; the visible body
  // ends the gap above it (the gap lives in the outer box's bottom padding).
  const aboveTop = input.rowTop - input.height;
  if (aboveTop >= Math.max(input.clip.top, input.listTop)) return 'above';
  return null;
}
