/**
 * The peek-card placement geometry (pure `peek-placement`, client half,
 * DOM-free): the width clamps to the clip window with its margin honored,
 * the card aligns to the row start, below wins whenever it fits, above
 * covers the fallback and clears the list top, both candidates must fit
 * entirely inside the clip, the row itself must intersect the clip, and
 * no room on either side means no card at all.
 */

import { test } from 'vitest';
import assert from 'node:assert/strict';
import {
  PEEK_GAP,
  PEEK_MARGIN,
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
  rowTop?: number;
  rowBottom?: number;
  listTop?: number;
  clip?: ClipRect;
  height?: number;
}) =>
  peekSide({
    rowTop: 400,
    rowBottom: 430,
    listTop: 100,
    clip: fullClip(),
    height: 120,
    ...over,
  });

test('peekWidth: preferred width, row-aligned left edge, clamped in the clip', () => {
  const fit = peekWidth(fullClip(), 100)!;
  assert.equal(fit.width, PEEK_WIDTH_MAX);
  assert.equal(fit.left, 100);

  // The clip is narrower than the preference: the card shrinks to it.
  const narrow = peekWidth(fullClip({ left: 200, right: 400 }), 220)!;
  assert.equal(narrow.width, 400 - 200 - PEEK_MARGIN * 2);
  assert.equal(narrow.left, 208);

  // The row start would push past the clip's end: clamped inside the clip.
  const pinnedRight = peekWidth(fullClip(), 500)!;
  assert.equal(pinnedRight.left, 600 - PEEK_MARGIN - PEEK_WIDTH_MAX);

  // Too narrow for a readable card: no peek at all.
  assert.equal(
    peekWidth(fullClip({ left: 0, right: PEEK_WIDTH_MIN + PEEK_MARGIN * 2 - 1 }), 20),
    null,
  );
});

test('peekSide: below whenever the card fits under the row', () => {
  // Room below within the clip: below.
  assert.equal(side(), 'below');
  // The card fits exactly to the clip's bottom edge.
  assert.equal(side({ clip: fullClip({ bottom: 430 + 120 }) }), 'below');
  // One pixel short of the bottom: above takes over where it has room.
  assert.equal(side({ clip: fullClip({ top: 100, bottom: 430 + 119 }) }), 'above');
  // The clip's top leaves no room above either: no card at all.
  assert.equal(side({ clip: fullClip({ top: 400, bottom: 430 + 119 }) }), null);
});

test('peekSide: above clears the clip and the list top, never covering the row', () => {
  // No below room; above must clear the stricter ceiling.
  const noBelow = fullClip({ bottom: 500 });
  assert.equal(side({ clip: noBelow }), 'above');
  // The clip's top is stricter than the list's: the card must clear it
  // exactly (row top 400, height 120 → top 280).
  assert.equal(side({ clip: fullClip({ top: 280, bottom: 500 }) }), 'above');
  // One pixel short of clearing the ceiling: no card.
  assert.equal(side({ clip: fullClip({ top: 281, bottom: 500 }) }), null);
  // The list's own top protects the heading when it is the stricter bound.
  assert.equal(side({ listTop: 281, clip: noBelow }), null);
  assert.equal(side({ listTop: 280, clip: noBelow }), 'above');
});

test('peekSide: the chosen candidate must lie entirely inside the clip band', () => {
  // Below fits inside the band.
  assert.equal(side({ clip: fullClip({ bottom: 550 }) }), 'below');
  // Below would cross the clip's bottom, above fits inside the band.
  assert.equal(side({ clip: fullClip({ bottom: 549 }) }), 'above');
  // A tall row pushes the below candidate down (600–730): it fits.
  assert.equal(side({ rowTop: 560, rowBottom: 600, clip: fullClip({ bottom: 730 }) }), 'below');
  // …and crosses the band's bottom (730 > 719) while the band's top leaves
  // no room above either: null.
  assert.equal(
    side({ rowTop: 560, rowBottom: 600, clip: fullClip({ top: 450, bottom: 719 }) }),
    null,
  );
});

test('peekSide: the row must intersect the clip — a scrolled-out row owns no card', () => {
  // The row is entirely above the clip band (scrolled out of view).
  assert.equal(side({ clip: fullClip({ top: 430 }) }), null);
  // The row is entirely below the clip band.
  assert.equal(side({ clip: fullClip({ bottom: 399 }) }), null);
  // A sliver of the row is still inside: below carries it when it fits.
  assert.equal(side({ clip: fullClip({ top: 429 }) }), 'below');
});

test('the gap constants stay in the decided band', () => {
  // 8px gap and margins, ~380px max card: the exact decided UX.
  assert.equal(PEEK_GAP, 8);
  assert.equal(PEEK_MARGIN, 8);
  assert.ok(PEEK_WIDTH_MAX >= 360 && PEEK_WIDTH_MAX <= 420);
  assert.ok(PEEK_WIDTH_MIN >= 160 && PEEK_WIDTH_MIN <= 200);
});
