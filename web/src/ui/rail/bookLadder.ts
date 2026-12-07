import { VENUES } from '../../config';
import { binFor } from '../../book/grid';
import type { Msg, Store } from '../../app/state';
import type { VenueId } from '../../types';
import { fmtUsd, fmtDay } from '../../util/format';
import { levelName, levelState } from '../map/levels';
import type { LevelState } from '../map/levels';
import type { GradedLevel } from '../map/renderer';
import { fmtPx } from './format';
import { gradeLine } from './notes';

export type LadderSnapshot = Msg<'ladder'>;
const MINUS = '−';
const HALF = 40;

/** One graded level as the rail shows it. */
export interface BandView {
  id: string; name: string; size: string | null; ref: boolean; state: LevelState; line: string; price: number;
}
export type LadderRow =
  | { kind: 'row'; price: number; mid: boolean; bid: number; ask: number; bidPct: number; askPct: number;
    buy: number; sell: number; buyPx: number; sellPx: number; bands: BandView[] }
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
    out.push({
      kind: 'row', price: s.p0 + i * s.bin, mid: i === c, bid, ask, bidPct: pct(bid), askPct: pct(ask),
      buy, sell, buyPx: Math.min(28, Math.sqrt(buy) / 30), sellPx: Math.min(28, Math.sqrt(sell) / 30),
      bands: levels.filter(l => idx(l.price) === i).sort((a, b) => b.price - a.price).map(bandOf),
    });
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
  d.append(el('span', 'n', b.name));
  if (b.size) d.append(el('span', 's num', b.size));
  if (extra.pinned) d.append(el('span', 's num', `${extra.pinned.price}, ${extra.pinned.dist}`));
  if (b.ref) { const r = el('span', 'ref', 'ref'); r.title = extra.refTitle; d.append(r); }
  const g = el('span', 'g');
  const [head, ...tail] = b.line.split(', n ');
  g.append(el('span', b.state === 'breaks' || b.state === 'holds' ? 'gv' : '', head));
  if (tail.length) g.append(`, n ${tail.join(', n ')}`);
  d.append(g);
  return d;
}

export interface LadderOpts { coin: string; refTitle: string }

/** Draws the rows into `body` (replaces its children). */
export function drawLadder(body: HTMLElement, rows: LadderRow[], o: LadderOpts): void {
  const nodes: HTMLElement[] = [];
  for (const r of rows) {
    if (r.kind === 'pinned') {
      const pct = `${r.distPct >= 0 ? '+' : MINUS}${Math.abs(r.distPct).toFixed(2)}%`;
      nodes.push(bandEl(r.band, { pinned: { price: fmtPx(o.coin, r.price), dist: pct }, refTitle: o.refTitle }));
      continue;
    }
    const row = el('div', `lrow${r.mid ? ' mid' : ''}`);
    for (const side of ['bid', 'ask'] as const) {
      const cell = el('div', `cell ${side}`);
      const usd = side === 'bid' ? r.bid : r.ask;
      if (usd > 0) {
        const bar = el('i');
        bar.style.width = `${(side === 'bid' ? r.bidPct : r.askPct).toFixed(1)}%`;
        cell.append(bar, el('em', 'num', fmtUsd(usd)));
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
  root.innerHTML = `<div class="panel-h"><h2>Book and levels</h2><span class="sub"></span>
    <select aria-label="Order book venue"></select></div>
    <div class="lhead"><span>Bids</span><span>Price</span><span>Asks</span><span>Traded</span></div>
    <div class="lbody"></div>`;
  const sub = root.querySelector<HTMLElement>('.sub')!;
  const select = root.querySelector('select')!;
  const body = root.querySelector<HTMLElement>('.lbody')!;
  for (const [value, label] of [['all', 'All venues'], ...VENUES.map(v => [v.id, v.label])] as [string, string][]) {
    const o = document.createElement('option');
    o.value = value; o.textContent = label;
    select.append(o);
  }
  select.addEventListener('change', () => store.set({ ladderVenue: select.value as VenueId | 'all' }));

  let last = 0, timer: ReturnType<typeof setTimeout> | undefined, dirty = false;
  let staleTimer: ReturnType<typeof setTimeout> | undefined, timedOut = false;
  let silentTimer: ReturnType<typeof setTimeout> | undefined;
  const hidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';

  function render() {
    clearTimeout(timer); timer = undefined; dirty = false; last = Date.now();
    const { coin, ladder, gradedLevels, lastPx, ladderVenue, reference } = store.get();
    const bin = binFor(coin);
    const who = ladderVenue === 'all' ? 'All venues' : VENUES.find(v => v.id === ladderVenue)?.label ?? ladderVenue;
    sub.textContent = `${who}, $${Number(bin.toPrecision(6))} rows`;
    for (const option of select.options) {
      option.disabled = store.get().statuses.some(status => status.id === option.value && status.state === 'unlisted');
    }
    select.value = ladderVenue;
    // A snapshot of another venue or coin (in flight during a switch) is not drawn.
    if (ladder && ladder.coin === coin && ladder.venue !== ladderVenue) {
      // Keep the last rows while the new venue's first snapshot is in flight; after STALE_MS say it is missing.
      if (timedOut) body.replaceChildren(el('p', 'rail-wait', `Waiting for ${who}'s book`));
      return;
    }
    // A ladder the worker stopped refreshing (its venue went down) is as good as none.
    const snap = ladder && ladder.coin === coin && Date.now() - ladder.t <= STALE_MS ? ladder : null;
    const rows = ladderView(snap, gradedLevels, lastPx, snap ? tradedMap(snap) : new Map());
    if (!rows.length) {
      body.replaceChildren(el('p', 'rail-wait', ladderVenue === 'all' ? 'Waiting for the book' : `Waiting for ${who}'s book`));
      return;
    }
    const w = reference?.window;
    const refTitle = w ? `Graded on the reference sample, ${fmtDay(w.from_ms)} to ${fmtDay(w.to_ms)}`
      : 'Graded on the reference sample';
    drawLadder(body, rows, { coin, refTitle });
  }
  function schedule() {
    dirty = true;
    if (hidden() || timer) return;
    timer = setTimeout(render, Math.max(0, MIN_GAP_MS - (Date.now() - last)));
  }
  const offs = [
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
