/**
 * The peek-card placement geometry (pure `peek-placement`, client half,
 * DOM-free): the width clamps to the clip window with the inset honored,
 * above wins whenever the card fits under the ceiling, below never covers
 * the current row, both candidates must fit entirely inside the clip, the
 * anchor itself must intersect the clip, and no room on either side means
 * no card at all.
 */

import { test } from 'vitest';
import assert from 'node:assert/strict';
import {
  PEEK_GAP,
  PEEK_INSET,
  PEEK_WIDTH_MAX,
  PEEK_WIDTH_MIN,
  peekSide,
  peekWidth,
  type ClipRect,
} from '../../../../packages/dsh-agentarts-memory/src/client/peek-placement.js';

const fullClip = (over?: Partial<ClipRect>): ClipRect => ({
  top: 0,
  bottom: 800,
  left: 0,
  right: 600,
  ...over,
});

const side = (over?: {
  anchorTop?: number;
  anchorBottom?: number;
  rowBottom?: number;
  listTop?: number;
  clip?: ClipRect;
  height?: number;
}) =>
  peekSide({
    anchorTop: 400,
    anchorBottom: 426,
    rowBottom: 430,
    listTop: 100,
    clip: fullClip(),
    height: 120,
    ...over,
  });

test('peekWidth: preferred width, inset left of the anchor center, clamped in the clip', () => {
  const fit = peekWidth(fullClip(), 300)!;
  assert.equal(fit.width, PEEK_WIDTH_MAX);
  assert.equal(fit.left, 300 - PEEK_INSET);

  // The clip is narrower than the preference: the card shrinks to it.
  const narrow = peekWidth(fullClip({ left: 200, right: 400 }), 300)!;
  assert.equal(narrow.width, 200);

  // The inset would push past the clip's left: clamped to the edge.
  const pinnedLeft = peekWidth(fullClip({ left: 280 }), 300)!;
  assert.equal(pinnedLeft.left, 280);

  // Too narrow for a readable card: no peek at all.
  assert.equal(peekWidth(fullClip({ left: 0, right: PEEK_WIDTH_MIN - 1 }), 300), null);
});

test('peekSide: above whenever the card fits under the list-top ceiling', () => {
  // Room above within the clip and the list top: above.
  assert.equal(side(), 'above');

  // The clip's top is stricter than the list's: the card must clear it
  // exactly (anchor top 400, height 120 → top 280).
  assert.equal(side({ clip: fullClip({ top: 280 }) }), 'above');
  // One pixel short of clearing the ceiling: not above — below takes over
  // where it has room (the both-bounds case lives two assertions down).
  assert.equal(side({ clip: fullClip({ top: 281 }) }), 'below');
  // The list's own top protects the heading when it is the stricter bound.
  assert.equal(side({ listTop: 281 }), 'below');

  // The clip's top leaves no room above, and the clip's bottom leaves none
  // below: no card at all — the row keeps its inline expansion.
  assert.equal(side({ clip: fullClip({ top: 400, bottom: 500 }) }), null);
});

test('peekSide: below when above lacks room, never covering the current row', () => {
  // No room above; below the button with room to the clip's bottom.
  assert.equal(side({ clip: fullClip({ top: 400 }) }), 'below');

  // No room above (list top 340), and the row is short: the body starts
  // a gap under the button, still past the row's bottom — the current row
  // is never covered.
  assert.equal(side({ listTop: 340 }), 'below');

  // A tall row pushes the body past the row's bottom edge, not the button's.
  assert.equal(side({ listTop: 340, rowBottom: 500 }), 'below');

  // No room on either side: no card — the row keeps inline expansion.
  assert.equal(side({ listTop: 340, clip: fullClip({ bottom: 500 }) }), null);
});

test('peekSide: the chosen candidate must lie entirely inside the clip band', () => {
  // Default: above fits (280 ≥ clip top and list top) → above.
  assert.equal(side({ clip: fullClip({ bottom: 600 }) }), 'above');

  // A below candidate that would cross the clip's bottom edge is not
  // reachable while above fits: above wins regardless. (anchor 400/426,
  // row 430, height 120: below occupies 426–546.)
  assert.equal(side({ clip: fullClip({ bottom: 560 }) }), 'above');

  // No above room (list top 340), and the below candidate's bottom edge
  // (546) crosses the clip's bottom (540): no card at all.
  assert.equal(side({ listTop: 340, clip: fullClip({ bottom: 540 }) }), null);

  // A tall row pushes the below candidate down (594–714): it fits.
  assert.equal(side({ listTop: 340, rowBottom: 600 }), 'below');
  // …and clips at the band's bottom (714 > 700): no card.
  assert.equal(side({ listTop: 340, rowBottom: 600, clip: fullClip({ bottom: 700 }) }), null);
});

test('peekSide: the anchor must intersect the clip — a scrolled-out button owns no card', () => {
  // The button is entirely above the clip band (scrolled out of view).
  assert.equal(side({ clip: fullClip({ top: 430 }) }), null);
  // The button is entirely below the clip band.
  assert.equal(side({ clip: fullClip({ bottom: 399 }) }), null);
  // The button only touches an edge without intersecting the open band:
  // bottom edge == clip top (anchorBottom 426 vs top 426).
  assert.equal(side({ clip: fullClip({ top: 426 }) }), null);
  // A sliver of the button is still inside: the card survives — above
  // lacks room (280 < 425), so below carries it (426 ≥ 425, 546 ≤ 800).
  assert.equal(side({ clip: fullClip({ top: 425 }) }), 'below');
});

test('the gap constants stay in the decided band', () => {
  // ~6px gap, ~32–40px inset, ~264px max card: the exact decided UX.
  assert.equal(PEEK_GAP, 6);
  assert.ok(PEEK_INSET >= 32 && PEEK_INSET <= 40);
  assert.ok(PEEK_WIDTH_MAX <= 264 && PEEK_WIDTH_MAX >= 250);
  assert.ok(PEEK_WIDTH_MIN >= 140 && PEEK_WIDTH_MIN <= 180);
});
