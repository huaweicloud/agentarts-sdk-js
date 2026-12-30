/**
 * Pure geometry for the reference-row peek preview — DOM-free by contract
 * (the shared root typecheck imports it through the tests without a DOM
 * lib): the caller measures the disclosure button (the anchor), the row,
 * the list and the clip window, applies the returned width, measures the
 * rendered height, then asks for the side.
 *
 * The preview anchors to the disclosure button: the card's left edge sits
 * a small inset (~36px) left of the button's center, and the visible body
 * keeps a ~6px gap from the button on the side chosen. Above is preferred
 * — the whole card must fit below the stricter of the list's top and the
 * clip window's top, which protects the answer above and the list heading
 * — then below, where it never covers the current row. Both candidates
 * must fit entirely inside the clip, and the anchor itself must intersect
 * the clip: a button scrolled out of the clipping bounds owns no preview.
 * With room on neither side there is no peek at all and the row keeps its
 * inline expansion. The card is at most ~264px wide, shrinking with the
 * clip window rather than overflowing, and hides below a ~160px floor
 * instead of rendering an unreadable sliver.
 */

/** The clip window a preview must stay inside, one bound pair per axis. */
export interface ClipRect {
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
}

/** Preferred visible card width; the card shrinks below it with the clip. */
export const PEEK_WIDTH_MAX = 264;
/** Below this width there is no peek — the inline expansion serves alone. */
export const PEEK_WIDTH_MIN = 160;
/** The card's left edge sits this far left of the button's center. */
export const PEEK_INSET = 36;
/** Vertical breathing room between the button and the card body. */
export const PEEK_GAP = 6;

/**
 * The card's width and left edge: the preference clamped to the clip
 * window's width, the left edge held a small inset left of the anchor's
 * center and clamped inside the clip. Null when the clip is too narrow
 * for a readable card.
 */
export function peekWidth(clip: ClipRect, centerX: number): { left: number; width: number } | null {
  const width = Math.min(PEEK_WIDTH_MAX, clip.right - clip.left);
  if (width < PEEK_WIDTH_MIN) return null;
  const left = Math.min(Math.max(centerX - PEEK_INSET, clip.left), clip.right - width);
  return { left, width };
}

/**
 * Which side of the anchor the card sits on: above when the whole card
 * fits between the ceiling (the stricter of the clip's top and the list's
 * top — never over the answer above or the list heading) and the button,
 * its bottom flush with the button's top edge; below when it does not, the
 * body starting past the row's bottom (never over the current row) and at
 * least a gap under the button. Both candidates must lie entirely inside
 * the clip's vertical band, and the anchor itself must intersect the clip
 * — a button scrolled out of view owns no floating preview. Null when
 * neither side has room — the row keeps its inline expansion.
 *
 * `height` is the outer box's rendered height at the chosen width, gap
 * padding included: the outer box spans from the implied top for exactly
 * that height.
 */
export function peekSide(input: {
  readonly anchorTop: number;
  readonly anchorBottom: number;
  readonly rowBottom: number;
  readonly listTop: number;
  readonly clip: ClipRect;
  readonly height: number;
}): 'above' | 'below' | null {
  // The anchor must be on screen: a button scrolled past either clip edge
  // leaves no preview behind.
  if (input.anchorBottom <= input.clip.top || input.anchorTop >= input.clip.bottom) return null;
  // Above: card bottom flush with the button's top edge; the visible body
  // ends the gap above it (the gap lives in the outer box's bottom padding).
  const aboveTop = input.anchorTop - input.height;
  if (aboveTop >= Math.max(input.clip.top, input.listTop)) return 'above';
  // Below: the body starts past the row's bottom and at least a gap under
  // the button; the outer box reaches back over the gap (top padding).
  // Entirely inside the clip: the whole box, both edges.
  const bodyTop = Math.max(input.anchorBottom + PEEK_GAP, input.rowBottom);
  const belowTop = bodyTop - PEEK_GAP;
  if (belowTop >= input.clip.top && belowTop + input.height <= input.clip.bottom) return 'below';
  return null;
}
