/**
 * Presentational memory-recall components for the DSH conversation view.
 * Pure presentation: the parent owns recall wiring and passes plain data.
 * React stays a host external of the client build (classic JSX emits only
 * `react`); rows mount lazily on first open so a turn costs one compact
 * trigger until the user opens the list.
 *
 * Reference rows render newest first: update time (falling back to creation
 * time) descends, rows without either timestamp sit last, and ties keep
 * their list order. Collapsed rows are a true single line clipped to the
 * container width; the peek toggle appears where the text overflows or the
 * projection kept a body beyond the snippet, and expanding preserves line
 * breaks and wraps long words. The peek card — one per list, anchored to
 * the hovered row — appears after a ~250ms dwell over any part of that
 * row, preferring the space below it and falling back above (clearing the
 * answer and the list heading, never covering the row itself); with room
 * on neither side there is no card and the row keeps its inline expansion.
 * The card is a wide, readable excerpt aligned to the row's start and may
 * partially overlap adjacent rows — close and light, contextual to the row
 * that asked for it. Keyboard focus on the disclosure button shows the
 * same card. The card stays while the pointer moves into it (the outer box
 * bridges the ~8px gap),
 * leaves on Escape (only while visible, only consuming then), row click,
 * disclosure close, or a pointer switch to another row; leaving
 * without moving into the card hides it after a short grace. Only a real
 * mouse/pen pointer drives the hover path (pointerType), so touch keeps
 * its plain tap-to-expand behavior; the card never steals focus. The list
 * keeps the natural transcript scroll — no nested scrollbar. The text
 * projection is the pure `memoryContentView` in the client half
 * (unrecognized shapes keep their literal text) and renders as compact
 * Markdown, so bold labels and lists read as formatting rather than markup.
 */
import React, {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { MarkdownText, type MarkdownLabels } from '@deepseek-ai/dsh-client-ui-primitives/client';
import { memoryContentView } from './memory-content.js';
import { RECALL_QUERY_CYCLE_MS } from './recall-display.js';
import {
  PEEK_GAP,
  peekSide,
  peekWidth,
  type ClipRect,
} from './peek-placement.js';
import type { PresentedMemory } from '../shared/memory-presentation.js';
import css from './MemoryPresentation.module.css';

export type { PresentedMemory };

export interface MemoryReferencesProps {
  readonly memories: readonly PresentedMemory[];
  readonly locale?: string;
  /**
   * `disclosure` is the inline turn-tail fallback; `action` is the compact
   * assistant-actions trigger whose list opens in a portaled popover.
   */
  readonly variant?: 'disclosure' | 'action';
}

export interface RecallStatusProps {
  readonly queries: readonly string[];
  readonly locale?: string;
}

interface MemoryCopy {
  readonly references: (count: number) => string;
  readonly referenceCount: (count: number) => string;
  readonly expand: string;
  readonly collapse: string;
  readonly recalling: string;
  readonly recallingStatus: string;
  readonly copyCode: string;
  readonly copiedCode: string;
  readonly footnotes: string;
  readonly updated: string;
  readonly saved: string;
  readonly fallbackType: string;
  readonly types: Readonly<Record<string, string>>;
}

const COPY: Readonly<Record<'en' | 'zh', MemoryCopy>> = {
  en: {
    references: (count) => `Referenced ${count} ${count === 1 ? 'memory' : 'memories'}`,
    referenceCount: (count) => `${count} ${count === 1 ? 'memory' : 'memories'}`,
    expand: 'Show full text',
    collapse: 'Collapse',
    recalling: 'Recalling',
    recallingStatus: 'Recalling relevant memories',
    copyCode: 'Copy',
    copiedCode: 'Copied',
    footnotes: 'Footnotes',
    updated: 'Updated',
    saved: 'Saved',
    fallbackType: 'Memory',
    types: {
      semantic: 'Semantic',
      episodic: 'Episodic',
      user_preference: 'Preference',
      summary: 'Summary',
      procedural: 'Procedural',
    },
  },
  zh: {
    references: (count) => `本轮引用 ${count} 条记忆`,
    referenceCount: (count) => `${count} 条记忆`,
    expand: '查看全文',
    collapse: '收起全文',
    recalling: '正在回忆',
    recallingStatus: '正在回忆相关记忆',
    copyCode: '复制',
    copiedCode: '已复制',
    footnotes: '脚注',
    updated: '更新',
    saved: '记下',
    fallbackType: '记忆',
    types: {
      semantic: '语义',
      episodic: '情景',
      user_preference: '偏好',
      summary: '摘要',
      procedural: '过程',
    },
  },
};

function copyFor(locale: string | undefined): { copy: MemoryCopy; tag: string; zh: boolean } {
  const zh = locale !== undefined && locale.toLowerCase().startsWith('zh');
  return zh ? { copy: COPY.zh, tag: 'zh-CN', zh: true } : { copy: COPY.en, tag: 'en-US', zh };
}

const MARKDOWN_LABELS_EN: MarkdownLabels = {
  code: { copyLabel: COPY.en.copyCode, copiedLabel: COPY.en.copiedCode },
  footnotes: COPY.en.footnotes,
};
const MARKDOWN_LABELS_ZH: MarkdownLabels = {
  code: { copyLabel: COPY.zh.copyCode, copiedLabel: COPY.zh.copiedCode },
  footnotes: COPY.zh.footnotes,
};

const DAY_MS = 86_400_000;
const formatterCache = new Map<string, Intl.DateTimeFormat>();

/** One formatter per (locale tag, options) — built once, reused per row. */
function formatter(
  tag: string,
  key: string,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  const id = `${tag}:${key}`;
  let fmt = formatterCache.get(id);
  if (fmt === undefined) {
    fmt = new Intl.DateTimeFormat(tag, options);
    formatterCache.set(id, fmt);
  }
  return fmt;
}

const relativeCache = new Map<string, Intl.RelativeTimeFormat>();

function relativeFormatter(tag: string): Intl.RelativeTimeFormat {
  let fmt = relativeCache.get(tag);
  if (fmt === undefined) {
    fmt = new Intl.RelativeTimeFormat(tag, { numeric: 'auto' });
    relativeCache.set(tag, fmt);
  }
  return fmt;
}

/** Calendar-day distance, so a few hours across midnight still count as one day. */
function dayNumber(date: Date): number {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY_MS;
}

interface MemoryTimeView {
  readonly label: string;
  readonly title: string;
  readonly dateTime: string;
}

/**
 * The tiny subordinate time: a relative day within the past week, a bare
 * date further back, and the updated marker only when the update timestamp
 * is distinct from creation. `title` always carries the exact moments.
 * A timestamp-only memory (no creation) still reads correctly.
 */
function memoryTimeView(
  createdAt: number | undefined,
  updatedAt: number | undefined,
  copy: MemoryCopy,
  tag: string,
  zh: boolean,
  now: Date,
): MemoryTimeView | undefined {
  // Range-check through Date itself: a finite but out-of-range epoch (NaN
  // date) must degrade here, not throw inside Intl later — including the
  // not-displayed creation time, which the title still formats.
  const creationMs = typeof createdAt === 'number' ? new Date(createdAt).getTime() : Number.NaN;
  const updateMs = typeof updatedAt === 'number' ? new Date(updatedAt).getTime() : Number.NaN;
  const hasCreation = Number.isFinite(creationMs);
  const hasUpdate = Number.isFinite(updateMs);
  const isUpdate = hasUpdate && (!hasCreation || updatedAt !== createdAt);
  if (!hasCreation && !isUpdate) return undefined;
  const at = new Date(isUpdate ? updateMs : creationMs);
  const days = dayNumber(at) - dayNumber(now);
  const when =
    days <= 0 && days >= -6
      ? relativeFormatter(tag).format(days, 'day')
      : formatter(
          tag,
          at.getFullYear() === now.getFullYear() ? 'short' : 'full',
          at.getFullYear() === now.getFullYear()
            ? { month: zh ? 'long' : 'short', day: 'numeric' }
            : { dateStyle: 'medium' },
        ).format(at);
  const full = formatter(tag, 'exact', { dateStyle: 'medium', timeStyle: 'short' });
  const action = isUpdate ? copy.updated : copy.saved;
  const exact = full.format(at);
  const label = zh ? `${when}${action}` : `${action} ${when}`;
  const title =
    isUpdate && hasCreation
      ? zh
        ? `${exact}${copy.updated} · ${full.format(new Date(creationMs))}${copy.saved}`
        : `${copy.updated} ${exact} · ${copy.saved} ${full.format(new Date(creationMs))}`
      : zh
        ? `${exact}${action}`
        : `${action} ${exact}`;
  return { label, title, dateTime: at.toISOString() };
}

/**
 * The newest-first ordering stamp: a valid update time, else a valid
 * creation time, else absent (those rows sort last). Out-of-range epochs
 * degrade to absent here — they must not throw in the comparator.
 */
function sortStamp(memory: PresentedMemory): number {
  const asMs = (value: number | undefined) =>
    typeof value === 'number' && Number.isFinite(new Date(value).getTime())
      ? new Date(value).getTime()
      : Number.NaN;
  const updated = asMs(memory.updatedAt);
  if (Number.isFinite(updated)) return updated;
  return asMs(memory.createdAt);
}

/**
 * The row order for one list: newest first (update time, falling back to
 * creation time), rows without either timestamp last, ties stable in list
 * order through the platform's stable native sort.
 */
function byNewest(left: RowModel, right: RowModel): number {
  const a = left.stamp;
  const b = right.stamp;
  if (Number.isFinite(a) !== Number.isFinite(b)) return Number.isFinite(a) ? -1 : 1;
  return Number.isFinite(a) ? b - a : 0;
}

interface RowModel {
  readonly memory: PresentedMemory;
  readonly preview: string;
  readonly detail: string;
  /**
   * The full text carries meaning the collapsed row does not: the detail
   * differs from the preview beyond whitespace shape. Together with the
   * measured ellipsis overflow this gates the hover card and the expansion —
   * a truncated row and a procedural memory whose fitted title still
   * carries its body read alike.
   */
  readonly fullBodied: boolean;
  /** Ordering stamp, validated once here — the comparator never touches Date. */
  readonly stamp: number;
}

/**
 * One row's pure model: the memory plus its snippet/detail projection from
 * `memoryContentView` (unrecognized shapes keep their literal text). The
 * collapsed row shows the snippet; the expanded row, the hover card, and
 * the tooltip all show the detail.
 */
function rowModel(memory: PresentedMemory): RowModel {
  const view = memoryContentView(memory.content, memory.strategyType);
  const detail = view.detail;
  const fullBodied =
    detail.trim() !== '' && detail.replace(/\s+/g, ' ').trim() !== view.preview.trim();
  return { memory, preview: view.preview, detail, fullBodied, stamp: sortStamp(memory) };
}

/** Which row's card is showing, and how it arrived. */
interface HoverState {
  readonly key: string;
  readonly via: 'pointer' | 'focus';
}

/** The computed overflow values that clip a descendant box, per axis. */
const CLIPPING_OVERFLOW = new Set(['clip', 'hidden', 'auto', 'scroll']);

/**
 * The clip window the preview must fit inside: the viewport intersected, per
 * axis, with every ancestor whose computed `overflow-y`/`overflow-x` is
 * `clip`, `hidden`, `auto`, or `scroll` — a transcript with `clip`
 * ancestors hides as surely as a scroller does. Stops at body; ancestors
 * past it cannot clip a descendant.
 */
function clipRectOf(element: Element): ClipRect {
  let top = 0;
  let bottom = window.innerHeight;
  let left = 0;
  let right = window.innerWidth;
  for (
    let ancestor = element.parentElement;
    ancestor !== null && ancestor !== document.body;
    ancestor = ancestor.parentElement
  ) {
    const style = window.getComputedStyle(ancestor);
    const clipsY = CLIPPING_OVERFLOW.has(style.overflowY);
    const clipsX = CLIPPING_OVERFLOW.has(style.overflowX);
    if (!clipsY && !clipsX) continue;
    const rect = ancestor.getBoundingClientRect();
    if (clipsY) {
      top = Math.max(top, rect.top);
      bottom = Math.min(bottom, rect.bottom);
    }
    if (clipsX) {
      left = Math.max(left, rect.left);
      right = Math.min(right, rect.right);
    }
  }
  return { top, bottom, left, right };
}

/** Pointer must rest on the button this long before the card appears. */
const DWELL_MS = 250;
/** Pointer may stray off button/card this long before the card hides. */
const LEAVE_GRACE_MS = 120;

/** Quiet brain glyph for the memory trigger and its inline fallback. */
function MemoryIcon(): React.ReactElement {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      focusable="false"
      aria-hidden="true"
    >
      <path d="M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z" />
      <path d="M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z" />
      <path d="M15 13a4.5 4.5 0 0 1-3-4 4.5 4.5 0 0 1-3 4" />
      <path d="M17.599 6.5a3 3 0 0 0 .399-1.375" />
      <path d="M6.003 5.125A3 3 0 0 0 6.401 6.5" />
      <path d="M3.477 10.896a4 4 0 0 1 .585-.396" />
      <path d="M19.938 10.5a4 4 0 0 1 .585.396" />
      <path d="M6 18a4 4 0 0 1-1.967-.516" />
      <path d="M19.967 17.484A4 4 0 0 1 18 18" />
    </svg>
  );
}

/**
 * The turn's referenced memories: the default `disclosure` variant is the
 * inline turn-tail fallback (a collapsed disclosure line); the `action`
 * variant is the compact text trigger in the assistant action row, opening
 * the same list in a portaled popover. Renders `null` for an empty list; the
 * list itself mounts only once opened, so per-row time and text work stays
 * off the turn-end render.
 * Collapsed rows are a true single line clipped to the container width; the
 * peek toggle appears where the text overflows or the projection kept a
 * body beyond the snippet, and expanding preserves line breaks and wraps
 * long words. Hovering anywhere on the row for ~250ms shows the peek card,
 * aligned to the row's start edge; it prefers the space below, falls back
 * above, and disappears entirely when neither side fits. Escape dismisses the card
 * only while it is visible (consuming the event only then); a row click,
 * disclosure close, or pointer switch to another button also ends it.
 */
export function MemoryReferences(props: MemoryReferencesProps): React.ReactElement | null {
  const { memories, locale, variant = 'disclosure' } = props;
  const { copy, tag, zh } = copyFor(locale);
  const markdownLabels = zh ? MARKDOWN_LABELS_ZH : MARKDOWN_LABELS_EN;
  const scope = useId();
  const panelId = `${scope}-panel`;
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [overflow, setOverflow] = useState<Readonly<Record<string, boolean>>>({});
  // Focus and pointer are independent tracks: a focus card for the row a
  // keyboard user is reading stays up while the pointer wanders (the two
  // modalities may even point at different rows — focus wins the card, the
  // pointer's dwell swaps it while it dwells and focus reclaims it when the
  // pointer leaves). `via` only records which track is showing the card.
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const [pointerKey, setPointerKey] = useState<string | null>(null);
  const hover: HoverState | null =
    focusKey !== null
      ? { key: focusKey, via: 'focus' }
      : pointerKey !== null
        ? { key: pointerKey, via: 'pointer' }
        : null;
  /** Whether the hovered row's preview found a side that fits it. */
  const [cardFits, setCardFits] = useState(false);
  const listRef = useRef<HTMLUListElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  /** The mounted preview element, for repositioning while active. */
  const cardRef = useRef<HTMLDivElement | null>(null);
  const summaryRef = useRef<HTMLElement | null>(null);
  const restoreFocus = useRef(false);
  /** The pending dwell timer, and the grace timer hiding a left card. */
  const dwellTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const graceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimers = useCallback((): void => {
    if (dwellTimer.current !== null) {
      clearTimeout(dwellTimer.current);
      dwellTimer.current = null;
    }
    if (graceTimer.current !== null) {
      clearTimeout(graceTimer.current);
      graceTimer.current = null;
    }
  }, []);

  const closeDisclosure = useCallback((): void => {
    // Closing unmounts the list and its card together; no hover state or
    // timer may outlive the DOM it pointed into.
    clearTimers();
    setFocusKey(null);
    setPointerKey(null);
    setOpen(false);
  }, [clearTimers]);

  // Rows render newest first; the projection is memoized while open (the
  // list mounts only then), never recomputed per re-render of the footer.
  const rows = useMemo(() => {
    if (!open) return undefined;
    return memories.map(rowModel).sort(byNewest);
  }, [open, memories]);
  const rowByKey = useMemo(() => {
    const map = new Map<string, RowModel>();
    for (const row of rows ?? []) map.set(row.memory.key, row);
    return map;
  }, [rows]);

  /** Compare each collapsed snippet against the width it itself gets. */
  const measure = useCallback((): void => {
    const list = listRef.current;
    if (list === null) return;
    // Read the DOM once, outside the state updater: React may double-invoke
    // the updater (StrictMode), and the updater must stay pure.
    const readings: Array<[string, boolean]> = [];
    for (const snippet of Array.from(list.querySelectorAll<HTMLElement>('[data-snippet]'))) {
      const entry = snippet.parentElement;
      if (entry === null) continue;
      const key = entry.dataset.key ?? '';
      // An expanded snippet wraps, so its scrollWidth says nothing about
      // the collapsed overflow — keep the last collapsed reading instead.
      if (expanded.has(key) || snippet.clientWidth === 0) continue;
      // The snippet's own widths: the toggle already subtracts its 24px from
      // the entry, so comparing the snippet against itself measures only
      // the text — a row whose toggle exists for a supplemental body alone
      // is not thereby "overflowing".
      readings.push([key, snippet.scrollWidth > snippet.clientWidth]);
    }
    setOverflow((previous) => {
      let next: Record<string, boolean> | undefined;
      for (const [key, overflowing] of readings) {
        if ((previous[key] ?? false) === overflowing) continue;
        next ??= { ...previous };
        next[key] = overflowing;
      }
      return next ?? previous;
    });
  }, [expanded]);

  // Prepaint: rows were just mounted (open) or re-laid-out (resize, toggle).
  useLayoutEffect(measure, [measure, open, memories]);
  useLayoutEffect(() => {
    const list = listRef.current;
    if (list === null || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => measure());
    observer.observe(list);
    return () => observer.disconnect();
  }, [measure, open]);

  // Escape dismisses the visible card in one press — pointer card from
  // anywhere in the document, focus card from the focused row — without
  // touching anything the host might have bound to Escape. A card that
  // found no side (display-noned, or never shown) is not ours to answer
  // for: no listener is bound at all, and the host's Escape keeps working.
  // Escape consumes the event only while the preview is actually visible,
  // so the host's other Escape handlers stay intact otherwise. Both tracks
  // clear together — the focus card plus a hidden pointer claim (the arrow
  // hovered while keyboard-focused, or a pending candidate on another row)
  // would otherwise resurface the pointer card the instant the focus card
  // dropped. The DOM focus itself is untouched: the button stays focused,
  // only the card leaves. A pending dwell timer is cancelled the same way.
  useEffect(() => {
    if (hover === null || !cardFits) return;
    const dismiss = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      clearTimers();
      setFocusKey(null);
      setPointerKey(null);
    };
    document.addEventListener('keydown', dismiss, true);
    return () => document.removeEventListener('keydown', dismiss, true);
  }, [hover, cardFits, clearTimers]);

  // Unmount (list closed, row removed) must never leave a live timer.
  useEffect(() => clearTimers, [clearTimers]);

  // The card must never outlive the state it points into: closing the
  // disclosure unmounts the list and its card together.
  useEffect(() => {
    if (!open && (focusKey !== null || pointerKey !== null)) {
      setFocusKey(null);
      setPointerKey(null);
    }
  }, [open, focusKey, pointerKey]);

  // Collapsing a row that no longer overflows unmounts its toggle, so the
  // focus it held returns to the disclosure line instead of dropping to body.
  useLayoutEffect(() => {
    if (!restoreFocus.current) return;
    restoreFocus.current = false;
    (summaryRef.current ?? triggerRef.current)?.focus();
  });

  // While the preview is mounted, geometry is live: a window resize, a list
  // re-layout, or a resize of any clipping ancestor (either axis) can shrink
  // or grow the room a side has, so the placement runs again — hiding the
  // preview when neither side fits (and letting it reappear on the same
  // focus/hover when the window widens back). Transcript scroll moves the
  // clip band too, so it repositions — but scrolling inside the preview's
  // own body never does (that would remeasure and reset its own scroll).
  // Zero watchers while no preview exists.
  const reposition = useRef<(() => void) | null>(null);
  useEffect(() => {
    const card = cardRef.current;
    if (hover === null || card === null) return;
    const list = listRef.current;
    const host = list === null ? card : list;
    let frame = 0;
    const schedule = (): void => {
      if (frame !== 0) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        reposition.current?.();
      });
    };
    // Only actual transcript/page scrolling repositions: a scroll event
    // whose target is the card or inside it is the preview's own body
    // scrollbar, which must not trigger a remeasure.
    const onScroll = (event: Event): void => {
      const target = event.target;
      if (target instanceof Node && card.contains(target)) return;
      schedule();
    };
    window.addEventListener('resize', schedule);
    document.addEventListener('scroll', onScroll, true);
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(schedule);
      observer.observe(host);
      // The clipping ancestors themselves, on either axis: a host pane
      // resize changes the side room, the vertical band, or both.
      for (
        let ancestor = host.parentElement;
        ancestor !== null && ancestor !== document.body;
        ancestor = ancestor.parentElement
      ) {
        if (ancestor === card) continue;
        const style = window.getComputedStyle(ancestor);
        if (
          !CLIPPING_OVERFLOW.has(style.overflowY) &&
          !CLIPPING_OVERFLOW.has(style.overflowX)
        ) {
          continue;
        }
        observer.observe(ancestor);
      }
      return () => {
        window.removeEventListener('resize', schedule);
        document.removeEventListener('scroll', onScroll, true);
        if (frame !== 0) cancelAnimationFrame(frame);
        observer.disconnect();
      };
    }
    return () => {
      window.removeEventListener('resize', schedule);
      document.removeEventListener('scroll', onScroll, true);
      if (frame !== 0) cancelAnimationFrame(frame);
    };
  }, [hover]);

  // Action variant: the list is portaled to the body, anchored below the
  // trigger when it fits and above otherwise, clamped inside the viewport.
  // The panel keeps its own scroll when the viewport cannot hold the list.
  useLayoutEffect(() => {
    if (variant !== 'action' || !open) return;
    const trigger = triggerRef.current;
    const panel = panelRef.current;
    if (trigger === null || panel === null) return;
    const place = (): void => {
      const margin = 8;
      const gap = 6;
      const width = Math.max(0, Math.min(550, window.innerWidth - margin * 2));
      panel.style.width = `${width}px`;
      panel.style.maxHeight = 'none';
      const natural = panel.getBoundingClientRect().height;
      const rect = trigger.getBoundingClientRect();
      const below = window.innerHeight - rect.bottom - gap - margin;
      const above = rect.top - gap - margin;
      const side = below >= natural || below >= above ? 'below' : 'above';
      const room = side === 'below' ? below : above;
      const height = Math.max(80, Math.min(natural, room, 420));
      panel.dataset.side = side;
      panel.style.maxHeight = `${height}px`;
      panel.style.overflowY = natural > height ? 'auto' : 'visible';
      const top = side === 'below' ? rect.bottom + gap : rect.top - gap - height;
      const left = Math.max(margin, Math.min(rect.left, window.innerWidth - width - margin));
      panel.style.left = `${left}px`;
      panel.style.top = `${Math.max(margin, top)}px`;
    };
    place();
    const onResize = (): void => place();
    const onScroll = (event: Event): void => {
      const target = event.target;
      if (target instanceof Node && panel.contains(target)) return;
      place();
    };
    window.addEventListener('resize', onResize);
    document.addEventListener('scroll', onScroll, true);
    const observer =
      typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(onResize);
    observer?.observe(panel);
    return () => {
      window.removeEventListener('resize', onResize);
      document.removeEventListener('scroll', onScroll, true);
      observer?.disconnect();
    };
  }, [variant, open, memories]);

  // Opening moves focus into the dialog so keyboard users reach the list;
  // Escape returns it to the trigger below.
  useEffect(() => {
    if (variant !== 'action' || !open) return;
    panelRef.current?.focus({ preventScroll: true });
  }, [variant, open]);

  // Action variant dismissal: an outside pointer closes the popover; Escape
  // closes it and returns focus to the trigger, unless the list's peek card
  // already consumed Escape in the capture phase.
  useEffect(() => {
    if (variant !== 'action' || !open) return;
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (panelRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      closeDisclosure();
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      closeDisclosure();
      triggerRef.current?.focus();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [variant, open, closeDisclosure]);

  if (memories.length === 0) return null;

  const now = new Date();

  const toggleRow = (key: string, overflowing: boolean) => (): void => {
    const collapsing = expanded.has(key);
    // The ref write happens outside the updater so it stays pure (React may
    // double-invoke it in StrictMode).
    if (collapsing && !overflowing) restoreFocus.current = true;
    setExpanded((current) => {
      const next = new Set(current);
      if (collapsing) next.delete(key);
      else next.add(key);
      return next;
    });
    // The row now shows this text in flow (or just collapsed away from it);
    // either way the gesture, not a lingering card, ends the hover — both
    // tracks, whoever was showing it.
    clearTimers();
    setFocusKey(null);
    setPointerKey(null);
  };

  /**
   * Pointer arms the card after a ~250ms dwell anywhere over the row — the
   * whole row is the hover target, not just its disclosure button — so the
   * preview reads as a deliberate request rather than a reflex. While a
   * card is already showing for another row (focus or pointer), a dwell
   * switch replaces it immediately — the pointer already asked for one.
   * Leaving the row cancels the pending dwell and, when the pointer track
   * owns the card, hides it after a short grace so a slip toward the card
   * survives; the focus track's card survives a pointer leave untouched.
   * Only a real mouse/pen pointer takes this path; touch keeps its plain
   * tap-to-expand, and the card never steals focus.
   */
  const rowCard = (key: string) => (event: React.PointerEvent): void => {
    if (event.pointerType !== 'mouse' && event.pointerType !== 'pen') return;
    if (event.type === 'pointerenter') {
      const cardUp = focusKey ?? pointerKey;
      const switching = cardUp !== null && cardUp !== key;
      if (graceTimer.current !== null) {
        clearTimeout(graceTimer.current);
        graceTimer.current = null;
      }
      if (dwellTimer.current !== null) clearTimeout(dwellTimer.current);
      dwellTimer.current = switching ? null : setTimeout(() => {
        dwellTimer.current = null;
        setPointerKey(key);
      }, DWELL_MS);
      if (switching) setPointerKey(key);
      return;
    }
    // pointerleave: a pending dwell dies at once; a pointer-owned card
    // survives a short grace so the pointer can cross the gap into it —
    // and then hides, leaving a still-focused row to reclaim its card.
    if (dwellTimer.current !== null) {
      clearTimeout(dwellTimer.current);
      dwellTimer.current = null;
    }
    if (pointerKey === key && focusKey === null) {
      if (graceTimer.current !== null) clearTimeout(graceTimer.current);
      graceTimer.current = setTimeout(() => {
        graceTimer.current = null;
        setPointerKey((current) => (current === key ? null : current));
      }, LEAVE_GRACE_MS);
    } else if (pointerKey === key) {
      // Focus owns this row's card; the pointer only clears its claim so
      // focus keeps showing the card (the derived hover stays 'focus').
      setPointerKey(null);
    }
  };

  /** Pointer into the card itself: the read continues; the grace dies. */
  const cardHover = (event: React.PointerEvent): void => {
    if (event.pointerType !== 'mouse' && event.pointerType !== 'pen') return;
    if (event.type !== 'pointerenter') return;
    if (graceTimer.current !== null) {
      clearTimeout(graceTimer.current);
      graceTimer.current = null;
    }
    if (dwellTimer.current !== null) {
      clearTimeout(dwellTimer.current);
      dwellTimer.current = null;
    }
  };

  const hoveredRow = hover !== null ? rowByKey.get(hover.key) : undefined;

  /**
   * Place the peek card — a child of the hovered row, absolutely
   * positioned, so it neither contributes to the row's grid nor shifts
   * flow. The anchor is the row itself: the card aligns to the row's start
   * edge and the visible body keeps an ~8px gap from the row on the side
   * chosen. The placement math lives in the pure `peek-placement` (client
   * half); this callback measures, asks, and applies viewport coordinates.
   * The outer box's gap-side padding keeps the pointer bridge: crossing
   * from the row into the card never leaves the hovered row's hover chain.
   * The visible card is at most ~380px wide, shrinking with the clip window
   * and hiding below a readable floor — the row keeps its click-to-expand.
   */
  const placeCard = (element: HTMLDivElement | null): void => {
    // Unmounting the card (hover left, row expanded, list closed) must not
    // leave a stale element for the resize watchers to reposition.
    if (element === null) {
      cardRef.current = null;
      reposition.current = null;
      return;
    }
    if (hoveredRow === undefined) return;
    const list = listRef.current;
    if (list === null) return;
    cardRef.current = element;
    // The reposition path reruns exactly this routine; the rAF-scheduled
    // effect reads it through the ref.
    reposition.current = () => placeCard(element);
    element.style.visibility = 'hidden';
    element.style.display = '';
    element.style.left = '';
    element.style.top = '';
    element.style.width = '';
    // Side-neutral start: neither gap-padding rule applies, so the measured
    // height is the body's alone; the chosen side's 6px padding is added to
    // every placement number explicitly (the outer box spans it).
    element.dataset.side = '';
    const rowElement = element.parentElement;
    if (rowElement === null) return;
    const row: DOMRect = rowElement.getBoundingClientRect();
    // Measure the card's body height at its final width (unclamped by any
    // prior placement — the CSS keeps the body to a readable excerpt, so
    // this is the height the user will see), then pick the side. The
    // placement math itself is the pure peekWidth/peekSide pair in the
    // client half.
    const clip = clipRectOf(element);
    const fit = peekWidth(clip, row.left);
    let side: 'above' | 'below' | null = null;
    let height = 0;
    if (fit !== null) {
      element.style.width = `${fit.width}px`;
      height = element.getBoundingClientRect().height + PEEK_GAP;
      side = peekSide({
        rowTop: row.top,
        rowBottom: row.bottom,
        listTop: list.getBoundingClientRect().top,
        clip,
        height,
      });
    }
    // The state write happens after the DOM read, not inside it: React may
    // re-enter this callback, and the DOM writes above are idempotent.
    setCardFits(fit !== null && side !== null);
    if (fit === null || side === null) {
      element.style.display = 'none';
      return;
    }
    element.dataset.side = side;
    const top = side === 'above' ? row.top - height : row.bottom;
    element.style.left = `${fit.left - row.left}px`;
    element.style.top = `${top - row.top}px`;
    element.style.visibility = '';
  };

  const items =
    rows &&
    rows.map((row, index) => {
      const memory = row.memory;
      const key = memory.key;
      const snippetId = `${scope}-${index}`;
      const isOpen = expanded.has(key);
      const overflowing = overflow[key] === true;
      const time = memoryTimeView(memory.createdAt, memory.updatedAt, copy, tag, zh, now);
      const typeRaw = memory.strategyType?.trim() ?? '';
      // hasOwn, not a plain lookup: a strategy named toString/__proto__ must
      // hit the fallback pill, never a prototype value.
      const known = typeRaw !== '' && Object.hasOwn(copy.types, typeRaw);
      // The card serves the row while it is collapsed and carries more than
      // its line shows: measured truncation, or a body the projection kept
      // beyond the snippet, fitted or not. Its ID is the stable React scope
      // plus the sorted numeric row index — a DOM-safe identity — while the
      // hover state itself keeps the row key.
      const cardWorthy = (overflowing || row.fullBodied) && !isOpen;
      const cardId = `${snippetId}-card`;
      const isHovered = hoveredRow !== undefined && hoveredRow.memory.key === key;
      return (
        <li
          key={key}
          className={css.item}
          data-expanded={isOpen}
          data-key={key}
          {...(cardWorthy && {
            onPointerEnter: rowCard(key),
            onPointerLeave: rowCard(key),
          })}
        >
          <div className={css.entry} data-entry data-key={key}>
            <div className={css.snippet} id={snippetId} data-snippet>
              <MarkdownText
                text={isOpen ? row.detail : row.preview}
                labels={markdownLabels}
                variant="compact"
              />
            </div>
            {(overflowing || row.fullBodied || isOpen) && (
              <button
                type="button"
                className={css.toggle}
                data-toggle
                aria-controls={snippetId}
                aria-expanded={isOpen}
                aria-label={isOpen ? copy.collapse : copy.expand}
                // Keyboard focus shows the card; pointer-modality focus (a
                // click on this very button) does not — it expands instead.
                // Escape on the focused button cancels a pending dwell
                // without consuming the event; the visible card's own
                // document listener consumes.
                {...(cardWorthy && {
                  onFocus: (event: React.FocusEvent<HTMLButtonElement>) => {
                    if (event.currentTarget.matches(':focus-visible')) setFocusKey(key);
                  },
                  onBlur: () => setFocusKey((current) => (current === key ? null : current)),
                  onKeyDown: (event: React.KeyboardEvent<HTMLButtonElement>) => {
                    if (event.key === 'Escape') clearTimers();
                  },
                })}
                // Described only by the preview that actually exists and
                // found a side. No collapsed row carries a pointer into an
                // absent tooltip.
                {...(cardWorthy && isHovered && cardFits && { 'aria-describedby': cardId })}
                // Passes overflow OR body: re-collapsing a title/body row
                // whose toggle survives must return focus to it, exactly
                // like an overflowing row does.
                onClick={toggleRow(key, overflowing || row.fullBodied)}
              >
                <span className={css.chevron} aria-hidden="true" />
              </button>
            )}
          </div>
          {(time !== undefined || typeRaw !== '') && (
            <div className={css.meta}>
              {time !== undefined && (
                <time className={css.time} dateTime={time.dateTime} title={time.title}>
                  {time.label}
                </time>
              )}
              {typeRaw !== '' && (
                <span
                  className={css.type}
                  data-known={known ? 'true' : 'false'}
                  data-type={known ? typeRaw : undefined}
                  title={known ? undefined : memory.strategyType}
                >
                  {known ? copy.types[typeRaw] : copy.fallbackType}
                </span>
              )}
            </div>
          )}
          {isHovered && hoveredRow !== undefined && cardWorthy && (
            <div
              ref={placeCard}
              className={css.card}
              id={cardId}
              // One peek per list, owned by the hovered row: the transparent
              // outer box is the pointer bridge over the ~6px gap; the styled
              // inner body is the visible card. role=tooltip stays the aria
              // target; when neither side fits, placement display-nones this
              // box and cardFits clears the row's aria-describedby.
              role="tooltip"
              aria-hidden={!cardFits || undefined}
              data-via={hover?.via}
              onPointerEnter={cardHover}
              onPointerLeave={rowCard(key)}
            >
              <div className={css.cardBody}>
                <div className={css.cardText}>
                  <MarkdownText
                    text={hoveredRow.detail}
                    labels={markdownLabels}
                    variant="compact"
                  />
                </div>
              </div>
            </div>
          )}
        </li>
      );
    });

  const list = (
    <ul ref={listRef} className={css.list}>
      {items}
    </ul>
  );

  if (variant === 'action') {
    const label = copy.references(memories.length);
    const compactLabel = copy.referenceCount(memories.length);
    return (
      <>
        <button
          ref={triggerRef}
          type="button"
          className={css.actionTrigger}
          aria-label={label}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          title={label}
          data-action-ongoing={open || undefined}
          onClick={() => {
            if (open) closeDisclosure();
            else setOpen(true);
          }}
        >
          <span className={css.actionIcon} aria-hidden="true">
            <MemoryIcon />
          </span>
          <span className={css.title}>{compactLabel}</span>
          <span className={css.chevron} aria-hidden="true" />
        </button>
        {open &&
          typeof document !== 'undefined' &&
          createPortal(
            <div
              ref={panelRef}
              id={panelId}
              className={css.panel}
              role="dialog"
              aria-label={label}
              tabIndex={-1}
            >
              {list}
            </div>,
            document.body,
          )}
      </>
    );
  }

  return (
    <details
      className={css.root}
      open={open}
      data-lang={zh ? 'zh' : 'en'}
      onToggle={(event) => {
        const next = (event.currentTarget as HTMLDetailsElement).open;
        if (next) setOpen(true);
        else closeDisclosure();
      }}
    >
      <summary ref={summaryRef} className={css.summary} title={copy.references(memories.length)}>
        <span className={css.icon} aria-hidden="true">
          <MemoryIcon />
        </span>
        <span className={css.title}>{copy.referenceCount(memories.length)}</span>
        <span className={css.chevron} aria-hidden="true" />
      </summary>
      {open && list}
    </details>
  );
}

/**
 * The inline "recalling" line: three soft stars (the leading one steady as
 * the anchor) and the current query. It cycles exactly the queries actually
 * provided — bounded by the list itself — and adds no waiting of its own.
 */
export function RecallStatus(props: RecallStatusProps): React.ReactElement {
  const { queries, locale } = props;
  const copy = copyFor(locale).copy;
  const [index, setIndex] = useState(0);

  useEffect(() => {
    // Keep the current slot while the list grows: jumping to each new arrival
    // would flash every query in milliseconds, breaking the 900ms rotation.
    setIndex((current) => Math.min(current, Math.max(queries.length - 1, 0)));
  }, [queries.length]);

  useEffect(() => {
    if (queries.length < 2) return;
    const timer = setInterval(
      () => setIndex((current) => (current + 1) % queries.length),
      RECALL_QUERY_CYCLE_MS,
    );
    return () => clearInterval(timer);
  }, [queries.length]);

  const bounded = Math.min(index, Math.max(queries.length - 1, 0));
  const current = queries[bounded] ?? '';
  const showsQuery = current !== '';

  // The cycling term stays out of the live region: only the stable label is
  // announced, so screen readers are not spammed every cadence tick.
  return (
    <div className={css.recall}>
      <span className={css.srOnly} role="status">
        {copy.recallingStatus}
      </span>
      <span className={css.sparkles} aria-hidden="true">
        <span />
        <span />
        <span />
      </span>
      <span className={css.label}>{copy.recalling}</span>
      {showsQuery && (
        <span className={css.separator} aria-hidden="true">
          ·
        </span>
      )}
      {showsQuery && (
        <span className={css.query} title={current}>
          <span key={current} className={css.term}>
            {current}
          </span>
        </span>
      )}
    </div>
  );
}
