import { VENUES, matchesScope } from '../../config';
import { binFor } from '../../book/grid';
import type { Msg, Store } from '../../app/state';
import type { VenueId } from '../../types';
import { fmtUsd, fmtDay } from '../../util/format';
import { levelName, levelState } from '../map/levels';
import type { LevelState } from '../map/levels';
import type { GradedLevel } from '../map/renderer';
import { fmtPx } from './format';
import { gradeLine } from './notes';
import type { BinOrders } from '../../engine/ladder';

export type LadderSnapshot = Msg<'ladder'>;
const MINUS = '−';
/** Shown on hover over "Orders estimated". */
export const ORDERS_NOTE = "Click a bid or ask to inspect its queue. Gold marks the second largest estimated order per side. Each exchange's orders are guessed from changes in its book, then pooled. Checked for an hour against real orders on Bitfinex and Bitstamp (8 Dec 2026): it found each side's biggest order about 98% of the time; splitting rows by exact price alone found it about 94%. Binance doesn't publish its orders, so its guess can't be checked. Busy books are guessed less well. Shading shows estimated order age: faint just placed, solid at 5 minutes or more. Orders already there when the page opened, or that came into view as price moved, count from when they were first seen. Hyperliquid reports how many orders sit at each price, and their sizes are still guessed.";
/** An order narrower than this share (percent of the cell) merges into the rest sliver. */
const MIN_SLIVER_PCT = 2;
const HALF = 40;

/** One graded level as the rail shows it. */
export interface BandView {
  id: string; name: string; size: string | null; ref: boolean; state: LevelState; line: string; price: number;
}
export type LadderRow =
  | { kind: 'row'; price: number; mid: boolean; bid: number; ask: number; bidPct: number; askPct: number;
    buy: number; sell: number; buyPx: number; sellPx: number; bands: BandView[];
    /** Guessed orders in this bin, when the snapshot has them. `bidTop`/`askTop`: this is the side's biggest order. */
    bidOrders?: BinOrders; askOrders?: BinOrders; bidTop?: boolean; askTop?: boolean; bidSecond?: number; askSecond?: number }
  | { kind: 'pinned'; edge: 'top' | 'bottom'; band: BandView; price: number; distPct: number };

const bandOf = (l: GradedLevel): BandView => ({
  id: l.id, name: levelName(l), size: l.usd ? fmtUsd(l.usd) : null, ref: l.grade.source === 'ref',
  state: levelState(l.grade), line: gradeLine(l), price: l.price,
});

/** Taker USD per bin index over the last 5 minutes, [buy, sell]. */
export function tradedMap(s: LadderSnapshot): Map<number, [number, number]> {
  const m = new Map<number, [number, number]>();
  for (let i = 0; i < s.tradedBuy.length; i++) {
    const b = s.tradedBuy[i] ?? 0, a = s.tradedSell[i] ?? 0;
    if (b > 0 || a > 0) m.set(i, [b, a]);
  }
  return m;
}

/**
 * The ladder's rows: `rows` bins centred on the bin holding `mid`, top (highest price) first, each followed
 * inline by the levels that fall inside it. The nearest level above and below the window are pinned at the ends.
 */
/** Price rows in the book ladder (odd, so the mid bin sits in the middle). */
export const LADDER_ROWS = 15;

const ordersAt = (arr: (BinOrders | null)[] | undefined, lo: number | undefined, i: number): BinOrders | undefined =>
  arr && lo !== undefined ? arr[i - lo] ?? undefined : undefined;

export function ladderView(s: LadderSnapshot | null, levels: readonly GradedLevel[], mid: number,
  traded: Map<number, [number, number]>, rows = LADDER_ROWS): LadderRow[] {
  // An empty ladder is the worker saying the chosen venue has no live book.
  if (!s || !s.bids.length || !(mid > 0) || !(s.bin > 0)) return [];
  const c = Math.floor((mid - s.p0) / s.bin);
  const top = c + Math.floor(rows / 2), bottom = top - rows + 1;
  const at = (arr: number[], i: number) => (i >= 0 && i < HALF * 2 + 1 ? arr[i] ?? 0 : 0);
  const sizes: [number, number][] = [];
  let max = 0;
  for (let i = top; i >= bottom; i--) {
    const bid = i <= c ? at(s.bids, i) : 0, ask = i >= c ? at(s.asks, i) : 0;
    sizes.push([bid, ask]);
    max = Math.max(max, bid, ask);
  }
  const pct = (v: number) => (max > 0 && v > 0 ? 100 * Math.sqrt(v / max) : 0);
  const idx = (p: number) => Math.floor((p - s.p0) / s.bin);
  const out: LadderRow[] = [];
  const above = levels.filter(l => idx(l.price) > top).sort((a, b) => a.price - b.price)[0];
  const below = levels.filter(l => idx(l.price) < bottom).sort((a, b) => b.price - a.price)[0];
  const pin = (l: GradedLevel, edge: 'top' | 'bottom'): LadderRow =>
    ({ kind: 'pinned', edge, band: bandOf(l), price: l.price, distPct: (l.price / mid - 1) * 100 });
  if (above) out.push(pin(above, 'top'));
  for (let i = top, k = 0; i >= bottom; i--, k++) {
    const [bid, ask] = sizes[k]!, [buy, sell] = traded.get(i) ?? [0, 0];
    const bidOrders = bid > 0 ? ordersAt(s.orders?.bids, s.orders?.lo, i) : undefined;
    const askOrders = ask > 0 ? ordersAt(s.orders?.asks, s.orders?.lo, i) : undefined;
    out.push({
      kind: 'row', price: s.p0 + i * s.bin, mid: i === c, bid, ask, bidPct: pct(bid), askPct: pct(ask),
      buy, sell, buyPx: Math.min(28, Math.sqrt(buy) / 30), sellPx: Math.min(28, Math.sqrt(sell) / 30),
      bands: levels.filter(l => idx(l.price) === i).sort((a, b) => b.price - a.price).map(bandOf),
      ...(bidOrders && { bidOrders }), ...(askOrders && { askOrders }),
    });
  }
  // Stable ties follow the drawing order. Both winners can be in the same row.
  for (const side of ['bid', 'ask'] as const) {
    const ranked = [];
    for (const r of out) {
      if (r.kind !== 'row') continue;
      const orders = (side === 'bid' ? r.bidOrders : r.askOrders)?.top;
      if (!orders) continue;
      for (let i = 0; i < Math.min(2, orders.length); i++) ranked.push({ r, i, usd: orders[i]![0] });
    }
    ranked.sort((a, b) => b.usd - a.usd);
    if (ranked[0]) ranked[0].r[side === 'bid' ? 'bidTop' : 'askTop'] = true;
    if (ranked[1]) ranked[1].r[side === 'bid' ? 'bidSecond' : 'askSecond'] = ranked[1].i;
  }
  if (below) out.push(pin(below, 'bottom'));
  return out;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = ''): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

function bandEl(b: BandView, extra: { pinned?: { price: string; dist: string }; refTitle: string }): HTMLElement {
  const d = el('div', `band ${b.state}${extra.pinned ? ' pinned' : ''}`);
  d.dataset.levelId = b.id;
  d.tabIndex = 0;
  d.setAttribute('role', 'button');
  d.append(el('span', 'n', b.name));
  if (b.size) d.append(el('span', 's num', b.size));
  if (extra.pinned) d.append(el('span', 's num', `${extra.pinned.price}, ${extra.pinned.dist}`));
  if (b.ref) { const r = el('span', 'ref', 'ref'); r.title = extra.refTitle; d.append(r); }
  // A level that behaves like a random price gets no grade line: only real holds, breaks and progress show.
  if (b.state === 'random') return d;
  const g = el('span', 'g');
  const [head, ...tail] = b.line.split(', n ');
  g.append(el('span', b.state === 'breaks' || b.state === 'holds' ? 'gv' : '', head));
  if (tail.length) g.append(`, n ${tail.join(', n ')}`);
  d.append(g);
  return d;
}

const AGE_FULL_S = 300, AGE_SCALE_S = 5;
const AGE_DENOM = Math.log(1 + AGE_FULL_S / AGE_SCALE_S);

/** Sliver alpha for an order resting `ageMs`: faint when just placed, solid from 5 minutes (log ramp). */
export function ageAlpha(ageMs: number, biggest: boolean): number {
  const f = Math.min(1, Math.max(0, Math.log(1 + Math.max(0, ageMs) / 1000 / AGE_SCALE_S) / AGE_DENOM));
  return biggest ? 0.55 + 0.45 * f : 0.25 + 0.45 * f;
}

/** "42s", "6m 40s", "1h 12m". */
export function fmtAge(ageMs: number): string {
  const s = Math.max(0, Math.floor(ageMs / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

/** Tooltip for a cell's biggest order. A split inferred only from a count has unknown age. */
export function orderTip(big: BinOrders['top'][number], now: number): string {
  const venue = VENUES[big[1]]?.label;
  const base = `Biggest order ${fmtUsd(big[0])}${venue ? ` on ${venue}` : ''}`;
  const since = big[2];
  if (since === null || since === undefined) return base + ' · estimated age unknown';
  return `${base} · estimated age ${big[3] ? 'at least ' : ''}${fmtAge(now - since)}`;
}

/** One sliver per order (biggest first), then the rest; orders under MIN_SLIVER_PCT of the cell merge into it. */
export function slivers(o: BinOrders | undefined, barPct: number, top: boolean | undefined, side: 'bid' | 'ask', now: number, second?: number): HTMLElement[] {
  const total = o ? o.top.reduce((a, [u]) => a + u, 0) + o.rest : 0;
  if (!o || !(total > 0)) { const i = el('i'); i.style.width = '100%'; return [i]; }
  const out: HTMLElement[] = [];
  let rest = o.rest;
  o.top.forEach(([usd, , since], k) => {
    if (k !== second && !(k === 0 && top) && barPct * usd / total < MIN_SLIVER_PCT) { rest += usd; return; }
    const i = el('i', k === 0 && top ? 'top' : k === second ? 'runner' : '');
    i.style.width = `${(100 * usd / total).toFixed(2)}%`;
    if (since !== null && since !== undefined) {
      const big = k === 0 && !!top, a = ageAlpha(now - since, big).toFixed(3);
      i.style.background = side === 'bid' ? `rgba(31,203,122,${a})` : `rgba(242,71,91,${a})`;
    }
    out.push(i);
  });
  if (rest > 0) { const i = el('i', 'rest'); i.style.width = `${(100 * rest / total).toFixed(2)}%`; out.push(i); }
  return out;
}

export interface LadderOpts { coin: string; refTitle: string }

/** Draws the rows into `body` (replaces its children). */
export function drawLadder(body: HTMLElement, rows: LadderRow[], o: LadderOpts): void {
  const nodes: HTMLElement[] = [];
  const now = Date.now();
  for (const r of rows) {
    if (r.kind === 'pinned') {
      const pct = `${r.distPct >= 0 ? '+' : MINUS}${Math.abs(r.distPct).toFixed(2)}%`;
      nodes.push(bandEl(r.band, { pinned: { price: fmtPx(o.coin, r.price), dist: pct }, refTitle: o.refTitle }));
      continue;
    }
    const row = el('div', `lrow${r.mid ? ' mid' : ''}`);
    row.dataset.px = String(r.price);
    for (const side of ['bid', 'ask'] as const) {
      const usd = side === 'bid' ? r.bid : r.ask;
      const cell = el(usd > 0 ? 'button' : 'div', `cell ${side}`);
      if (usd > 0) cell.setAttribute('aria-label', 'Inspect estimated ' + side + ' queue at ' + fmtPx(o.coin, r.price));
      if (usd > 0) {
        const pct = side === 'bid' ? r.bidPct : r.askPct;
        const orders = side === 'bid' ? r.bidOrders : r.askOrders;
        const bar = el('div', 'bar');
        bar.style.width = `${pct.toFixed(1)}%`;
        bar.append(...slivers(orders, pct, side === 'bid' ? r.bidTop : r.askTop, side, now, side === 'bid' ? r.bidSecond : r.askSecond));
        cell.append(bar, el('em', 'num', fmtUsd(usd)));
        const big = orders?.top[0];
        if (big) {
          cell.dataset.tip = orderTip(big, now);
        }
      }
      if (side === 'bid') row.append(cell, el('div', 'p num', fmtPx(o.coin, r.price)));
      else row.append(cell);
    }
    const t = el('div', 'traded');
    const b = el('i'); b.style.width = `${r.buyPx.toFixed(1)}px`; b.style.background = 'rgba(31,203,122,.7)';
    const s = el('i'); s.style.width = `${r.sellPx.toFixed(1)}px`; s.style.background = 'rgba(242,71,91,.7)';
    t.append(b, s);
    row.append(t);
    nodes.push(row);
    for (const band of r.bands) nodes.push(bandEl(band, { refTitle: o.refTitle }));
  }
  body.replaceChildren(...nodes);
}

const MIN_GAP_MS = 400;
/** How long the old venue's rows stay up after a venue change. */
export const STALE_MS = 3000;

/** Mounts "Book and levels" into `root`. Re-renders at the snapshot rate and not while the tab is hidden. */
export function mountBookLadder(root: HTMLElement, store: Store) {
  root.innerHTML = `<div class="panel-h"><h2>Book and levels</h2><span class="est">Orders estimated</span><span class="sub"></span>
    <select aria-label="Order book venue"></select></div>
    <div class="lhead"><span>Bids</span><span>Price</span><span>Asks</span><span>Traded</span></div>
    <div class="lbody"></div><div class="ltip" hidden></div>`;
  const sub = root.querySelector<HTMLElement>('.sub')!;
  root.querySelector<HTMLElement>('.est')!.title = ORDERS_NOTE;
  const select = root.querySelector('select')!;
  const body = root.querySelector<HTMLElement>('.lbody')!;
  const tip = root.querySelector<HTMLElement>('.ltip')!;
  for (const [value, label] of [['all', 'All venues'], ...VENUES.map(v => [v.id, v.label])] as [string, string][]) {
    const o = document.createElement('option');
    o.value = value; o.textContent = label;
    select.append(o);
  }
  select.addEventListener('change', () => store.set({ ladderVenue: select.value as VenueId | 'all' }));

  // Each redraw replaces every cell, so a native title could be torn down before it shows: one tooltip, kept by
  // (row price, side) and re-pointed at the new cell after every render.
  let hover: { px: string; side: 'bid' | 'ask' } | null = null;
  const hideTip = () => { hover = null; tip.hidden = true; };
  function showTip() {
    const cell = hover && body.querySelector<HTMLElement>(`.lrow[data-px="${hover.px}"] .cell.${hover.side}[data-tip]`);
    if (!cell) { tip.hidden = true; return; }
    tip.textContent = (cell.dataset.tip ?? '') + ' · Click for queue';
    const r = cell.getBoundingClientRect();
    tip.style.left = `${Math.round(r.left)}px`;
    tip.style.top = `${Math.round(r.bottom + 2)}px`;
    tip.hidden = false;
  }
  body.addEventListener('mouseover', (e) => {
    const cell = (e.target as Element | null)?.closest?.<HTMLElement>('.cell[data-tip]');
    const row = cell?.closest<HTMLElement>('.lrow');
    if (!cell || !row) { hideTip(); return; }
    hover = { px: row.dataset.px ?? '', side: cell.classList.contains('ask') ? 'ask' : 'bid' };
    showTip();
  });
  body.addEventListener('mouseleave', hideTip);

  let last = 0, timer: ReturnType<typeof setTimeout> | undefined, dirty = false;
  let staleTimer: ReturnType<typeof setTimeout> | undefined, timedOut = false;
  let silentTimer: ReturnType<typeof setTimeout> | undefined;
  const hidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';

  function render() {
    clearTimeout(timer); timer = undefined; dirty = false; last = Date.now();
    const { coin, ladder, gradedLevels, lastPx, ladderVenue, marketScope, reference } = store.get();
    const bin = binFor(coin);
    const who = ladderVenue === 'all' ? 'All venues' : VENUES.find(v => v.id === ladderVenue)?.label ?? ladderVenue;
    sub.textContent = `$${Number(bin.toPrecision(6))} rows`;
    const groupLabel = marketScope === 'all' ? 'All venues' : 'All ' + marketScope;
    if (select.options[0]!.textContent !== groupLabel) select.options[0]!.textContent = groupLabel;
    for (const option of select.options) {
      option.disabled = option.value !== 'all' && (!matchesScope(option.value as VenueId, marketScope)
        || store.get().statuses.some(status => status.id === option.value && status.state === 'unlisted'));
    }
    select.value = ladderVenue;
    // A snapshot of another venue or coin (in flight during a switch) is not drawn.
    if (ladder && ladder.coin === coin && ladder.venue !== ladderVenue) {
      // Keep the last rows while the new venue's first snapshot is in flight; after STALE_MS say it is missing.
      if (timedOut) { body.replaceChildren(el('p', 'rail-wait', `Waiting for ${who}'s book`)); showTip(); }
      return;
    }
    // A ladder the worker stopped refreshing (its venue went down) is as good as none.
    const snap = ladder && ladder.coin === coin && Date.now() - ladder.t <= STALE_MS ? ladder : null;
    const rows = ladderView(snap, gradedLevels, lastPx, snap ? tradedMap(snap) : new Map());
    if (!rows.length) {
      body.replaceChildren(el('p', 'rail-wait', ladderVenue === 'all' ? 'Waiting for the book' : `Waiting for ${who}'s book`));
      showTip();
      return;
    }
    const w = reference?.window;
    const refTitle = w ? `Graded on the reference sample, ${fmtDay(w.from_ms)} to ${fmtDay(w.to_ms)}`
      : 'Graded on the reference sample';
    drawLadder(body, rows, { coin, refTitle });
    showTip();
  }
  function schedule() {
    dirty = true;
    if (hidden() || timer) return;
    timer = setTimeout(render, Math.max(0, MIN_GAP_MS - (Date.now() - last)));
  }
  const offs = [
    store.on('marketScope', render),
    store.on('ladder', () => {
      clearTimeout(silentTimer);
      silentTimer = setTimeout(() => { if (hidden()) dirty = true; else render(); }, STALE_MS + 50);
      schedule();
    }),
    store.on('gradedLevels', schedule),
    store.on('ladderVenue', () => {
      timedOut = false; clearTimeout(staleTimer);
      staleTimer = setTimeout(() => { timedOut = true; if (hidden()) dirty = true; else render(); }, STALE_MS);
      schedule();
    }),
    // A coin switch clears at once: the old coin's rows and bin size never show.
    store.on('epoch', () => { timedOut = false; clearTimeout(staleTimer); clearTimeout(silentTimer); render(); }),
  ];
  const onVis = () => { if (!hidden() && dirty) schedule(); };
  document.addEventListener('visibilitychange', onVis);
  render();
  return { render, destroy() { for (const o of offs) o(); document.removeEventListener('visibilitychange', onVis); clearTimeout(timer); clearTimeout(staleTimer); clearTimeout(silentTimer); } };
}
