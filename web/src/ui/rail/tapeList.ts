import type { Coin } from '../../types';
import type { Store, TapeItem, TapeNote, TapePrint } from '../../app/state';
import { fmtUsd } from '../../util/format';
import { BIG_USD, CHIP_USD, fmtPx, istClock, shortVenue } from './format';
import { noteFor } from './notes';

export type TapeMode = 'trades' | 'events';
export type TapeFilter = 'all' | 'size' | 'sweeps' | 'algos';
const ICON_EXPAND = '<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 6V2h4M12 8v4H8M2 2l4 4M12 12L8 8"/></svg>';
const ICON_COLLAPSE = '<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 2v4H2M8 12V8h4M6 6L2 2M8 8l4 4"/></svg>';
const EMPTY_EVENTS = 'Sweeps, level hits, refills and Hyperliquid algos show here.';
const EMPTY_SWEEPS = 'Sweeps show here.';
const EMPTY_ALGOS = 'Hyperliquid TWAPs, sliced orders and limit chases show here once they pass the size floor.';
export const TAPE_ROWS = 120;
const SUMMARY_TTL_MS = 10 * 60_000;

/** One row standing in for prints a burst left out; never stored, only drawn. */
interface Overflow {
  kind: 'overflow'; t: number; count: number; total: number; buy: number; sell: number;
  largest: TapePrint; top: TapePrint[]; born: number;
}
const byTime = (a: { t: number; usd: number }, b: { t: number; usd: number }) => b.t - a.t || b.usd - a.usd;

const sig = (n: TapeNote) => n.kind === 'absorb' ? `${n.refills}|${n.takerUsd}` : n.kind === 'algo' ? `${n.count}|${n.usd}|${n.live}` : '';
function keyOf(i: TapeItem): string {
  switch (i.kind) {
    case 'print': return `p|${i.venue}|${i.id ?? `${i.t}|${i.px}|${i.usd}|${i.side}`}`;
    case 'sweep': return `s|${i.t}|${i.side}|${i.usd}`;
    case 'hit': return `h|${i.t}|${i.levelId}`;
    case 'absorb': return `a|${i.venue}|${i.side}|${i.px}|${i.t}`;
    case 'algo': return `g|${i.id}`;
  }
}

/** One fixed box of the tape rail: trades only, or events (sweeps, hits, refills) only. Newest on top, at most 120 rows; updates the DOM incrementally. */
export class TapeList {
  filter: TapeFilter;
  private readonly list: HTMLElement;
  private readonly chips: Record<TapeFilter, HTMLButtonElement>;
  private readonly rows = new Map<string, HTMLElement>();
  private frame: number | undefined;
  private dirty = false;
  private readonly offs: (() => void)[] = [];
  private readonly onVis = () => { if (!this.hidden() && this.dirty) { this.baseline = true; this.flush(); } };
  private known = new WeakSet<TapePrint>();
  private folded = new WeakSet<TapePrint>();
  private summaries: Overflow[] = [];
  private baseline = false;

  private readonly empty: HTMLElement;
  private expandBtn: HTMLButtonElement | undefined;
  private expanded = false;
  private readonly onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') this.setExpanded(false); };

  constructor(root: HTMLElement, private readonly store: Store, private readonly mode: TapeMode = 'trades') {
    this.filter = this.defaultFilter();
    root.innerHTML = `<div class="panel-h"><h2>${mode === 'trades' ? 'Tape' : 'Events'}</h2>
      <div class="chips" role="group" aria-label="Filter"></div></div><div class="tlist"></div>`;
    this.list = root.querySelector('.tlist')!;
    this.empty = document.createElement('div');
    this.empty.className = 'tempty';
    this.empty.textContent = EMPTY_EVENTS;
    if (mode === 'events') this.list.before(this.empty);
    const group = root.querySelector('.chips')!;
    this.chips = {} as Record<TapeFilter, HTMLButtonElement>;
    for (const f of this.filters()) {
      const b = document.createElement('button');
      b.type = 'button';
      b.addEventListener('click', () => this.setFilter(f));
      group.append(b);
      this.chips[f] = b;
    }
    if (mode === 'trades') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'tape-expand';
      btn.addEventListener('click', () => this.setExpanded(!this.expanded));
      root.querySelector('.panel-h')!.append(btn);
      this.expandBtn = btn;
      this.drawExpand();
    }
    this.labelChips();
    if (mode === 'trades') for (const p of this.store.get().tapePrints) this.known.add(p);
    this.offs.push(this.store.on(mode === 'trades' ? 'tapePrints' : 'tapeNotes', () => this.schedule()),
      this.store.on('coin', () => { this.filter = this.defaultFilter(); this.baseline = true; this.labelChips(); this.flush(); }));
    document.addEventListener('visibilitychange', this.onVis);
  }

  private drawExpand() {
    const btn = this.expandBtn!;
    const label = this.expanded ? 'Show book and events' : 'Expand the tape';
    btn.setAttribute('aria-pressed', String(this.expanded));
    btn.setAttribute('aria-label', label);
    btn.title = label;
    btn.innerHTML = this.expanded ? ICON_COLLAPSE : ICON_EXPAND;
  }

  /** Lets the tape fill the whole rail (the book and events hide), or brings the normal rail back. */
  setExpanded(on: boolean) {
    if (!this.expandBtn || on === this.expanded) return;
    this.expanded = on;
    this.expandBtn.closest('.rail')?.classList.toggle('tape-max', on);
    this.drawExpand();
    if (on) document.addEventListener('keydown', this.onKey);
    else document.removeEventListener('keydown', this.onKey);
  }

  private filters(): TapeFilter[] { return this.mode === 'trades' ? ['all', 'size'] : ['all', 'sweeps', 'algos']; }
  private defaultFilter(): TapeFilter { return this.mode === 'trades' ? 'size' : 'all'; }

  private hidden() { return typeof document !== 'undefined' && document.visibilityState === 'hidden'; }

  private labelChips() {
    const coin = this.store.get().coin;
    this.chips.all.textContent = 'All';
    if (this.mode === 'trades') this.chips.size.textContent = `${fmtUsd(CHIP_USD(coin))}+`;
    else { this.chips.sweeps.textContent = 'Sweeps'; this.chips.algos.textContent = 'Algos'; }
    for (const f of this.filters()) this.chips[f].setAttribute('aria-pressed', String(f === this.filter));
  }

  setFilter(f: TapeFilter) { this.filter = f; this.baseline = true; this.labelChips(); this.flush(); }

  private schedule() {
    this.dirty = true;
    // The worker already batches trades. Coalesce only messages arriving before the next paint.
    if (this.hidden() || this.frame !== undefined) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = undefined;
      if (!this.hidden()) this.flush();
    });
  }

  private visible(): (TapeItem | Overflow)[] {
    const { tapePrints, tapeNotes, coin } = this.store.get();
    if (this.mode === 'events') {
      const only = this.filter === 'sweeps' ? 'sweep' : this.filter === 'algos' ? 'algo' : null;
      const notes = only ? tapeNotes.filter(n => n.kind === only) : tapeNotes;
      return [...notes].sort((a, b) => b.t - a.t).slice(0, TAPE_ROWS);
    }
    return this.tradeRows(tapePrints, coin);
  }

  /** Drops the excess from the oldest end; while an overflow row is up, big prints are the last to go. */
  private trim(list: TapePrint[], limit: number, protect: boolean, coin: Coin): TapePrint[] {
    let excess = list.length - limit;
    if (excess <= 0) return list;
    if (!protect) return list.slice(0, limit);
    const drop = new Set<TapePrint>();
    for (let i = list.length - 1; i >= 0 && excess > 0; i--) {
      if (list[i]!.usd >= BIG_USD(coin)) continue;
      drop.add(list[i]!); excess--;
    }
    for (let i = list.length - 1; i >= 0 && excess > 0; i--) if (!drop.has(list[i]!)) { drop.add(list[i]!); excess--; }
    return list.filter(p => !drop.has(p));
  }

  private summarise(omitted: TapePrint[]): Overflow {
    const top = [...omitted].sort((a, b) => b.usd - a.usd);
    let total = 0, buy = 0, sell = 0, t = 0;
    for (const p of omitted) { total += p.usd; if (p.side === 'buy') buy += p.usd; else sell += p.usd; if (p.t > t) t = p.t; }
    return { kind: 'overflow', t, count: omitted.length, total, buy, sell, largest: top[0]!, top: top.slice(0, 10), born: Date.now() };
  }

  /** Trades box: the newest prints, except that a burst too big for the box keeps its largest prints and one summary row. */
  private tradeRows(tapePrints: TapePrint[], coin: Coin): (TapePrint | Overflow)[] {
    const floor = CHIP_USD(coin);
    const base = this.baseline;
    this.baseline = false;
    if (base) { this.known = new WeakSet(); this.folded = new WeakSet(); this.summaries = []; }
    const cands = (this.filter === 'all' ? tapePrints : tapePrints.filter(p => p.usd >= floor))
      .filter(p => !this.folded.has(p)).sort(byTime);
    const now = Date.now();
    this.summaries = this.summaries.filter(o => now - o.born <= SUMMARY_TTL_MS);
    const fresh = base ? [] : cands.filter(p => !this.known.has(p));
    let chosen: TapePrint[];
    const W = cands.slice(0, TAPE_ROWS), inW = new Set(W);
    if (fresh.length === 0 || fresh.every(p => inW.has(p))) chosen = cands;
    else {
      const room = TAPE_ROWS - 1;
      if (fresh.length <= room) {
        const have = new Set(fresh);
        chosen = [...fresh, ...cands.filter(p => !have.has(p)).slice(0, TAPE_ROWS - fresh.length)].sort(byTime);
      } else {
        // Older summaries sit below a burst that fills the box, so they need no row of their own here;
        // the trim below still makes room for any summary that stays in view.
        const keepN = room;
        const bySize = [...fresh].sort((a, b) => b.usd - a.usd);
        const kept = new Set(bySize.slice(0, keepN));
        const omitted = fresh.filter(p => !kept.has(p));
        for (const p of omitted) this.folded.add(p);
        this.summaries.push(this.summarise(omitted));
        chosen = cands.filter(p => kept.has(p));
      }
    }
    for (const p of cands) this.known.add(p);
    // Prints shown = rows minus summaries in view. Try s = 0, 1, 2… reserved rows and take the first s whose trimmed
    // list leaves at most s summaries in view: those at or after the oldest print shown, plus older ones only while
    // free rows remain below the prints. Stepping one at a time never leaves a reserved row empty.
    let prints = chosen, keep: Overflow[] = [];
    for (let s = 0; s <= this.summaries.length; s++) {
      prints = this.trim(chosen, TAPE_ROWS - s, this.summaries.length > 0, coin);
      const oldest = prints.length ? prints[prints.length - 1]!.t : -Infinity;
      const older = this.summaries.filter(o => o.t < oldest).sort((a, b) => b.t - a.t)
        .slice(0, Math.max(0, TAPE_ROWS - s - prints.length));
      keep = [...this.summaries.filter(o => o.t >= oldest), ...older];
      if (keep.length <= s) break;
    }
    this.summaries = keep;
    return [...prints, ...this.summaries].sort((a, b) => b.t - a.t || (a.kind === 'overflow' ? 1 : 0) - (b.kind === 'overflow' ? 1 : 0));
  }

  /** Brings the DOM to the store's state: new items prepended, absorb notes updated in place, the tail trimmed. */
  flush() {
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    this.frame = undefined;
    this.dirty = false;
    const fresh = this.rows.size > 0;
    const seen = new Set<string>();
    let cursor = this.list.firstElementChild as HTMLElement | null;
    for (const item of this.visible()) {
      let key = item.kind === 'overflow' ? `o|${item.t}|${item.count}` : keyOf(item);
      const k0 = key;
      for (let n = 1; seen.has(key); n++) key = `${k0}#${n}`;
      seen.add(key);
      let row = this.rows.get(key);
      if (row) {
        if ((item.kind === 'absorb' || item.kind === 'algo') && row.dataset.sig !== sig(item)) this.fill(row, item);
        if (row === cursor) cursor = row.nextElementSibling as HTMLElement | null;
        else this.list.insertBefore(row, cursor);
      } else {
        row = this.build(item);
        if (fresh) row.classList.add('fresh');
        this.rows.set(key, row);
        this.list.insertBefore(row, cursor);
      }
    }
    while (cursor) {
      const next = cursor.nextElementSibling as HTMLElement | null;
      cursor.remove();
      cursor = next;
    }
    for (const k of this.rows.keys()) if (!seen.has(k)) this.rows.delete(k);
    if (this.mode === 'events') {
      this.empty.textContent = this.filter === 'algos' ? EMPTY_ALGOS : this.filter === 'sweeps' ? EMPTY_SWEEPS : EMPTY_EVENTS;
      if (this.rows.size === 0 && !this.empty.parentNode) this.list.before(this.empty);
      else if (this.rows.size > 0 && this.empty.parentNode) this.empty.remove();
    }
  }

  private build(item: TapeItem | Overflow): HTMLElement {
    const row = document.createElement('div');
    if (item.kind === 'overflow') this.fillOverflow(row, item);
    else if (item.kind === 'print') this.fillPrint(row, item); else this.fill(row, item);
    return row;
  }

  private fillPrint(row: HTMLElement, p: TapePrint) {
    const coin = this.store.get().coin;
    row.className = `trow ${p.side}${p.usd >= BIG_USD(coin) ? ' big' : ''}`;
    const alpha = Math.min(0.42, Math.max(0.06, 0.08 + 0.2 * Math.log10(p.usd / 25_000)));
    row.style.setProperty('--a', alpha.toFixed(3));
    const cells: [string, string][] = [['tm num', istClock(p.t)], ['vn', shortVenue(p.venue)],
      ['pr num', fmtPx(coin, p.px)], ['sz num', fmtUsd(p.usd)]];
    row.replaceChildren(...cells.map(([cls, text]) => {
      const s = document.createElement('span');
      s.className = cls; s.textContent = text;
      return s;
    }));
  }

  private fillOverflow(row: HTMLElement, o: Overflow) {
    const coin = this.store.get().coin;
    row.className = `trow note overflow ${o.buy >= o.sell ? 'buy' : 'sell'}`;
    const b = document.createElement('b');
    b.textContent = `+${o.count} prints not shown`;
    row.replaceChildren(b, ` ${fmtUsd(o.total)} · buys ${fmtUsd(o.buy)} / sells ${fmtUsd(o.sell)} · largest ${fmtUsd(o.largest.usd)} ${shortVenue(o.largest.venue)}`);
    row.title = o.top.map(p => `${istClock(p.t)} ${shortVenue(p.venue)} ${fmtPx(coin, p.px)} ${fmtUsd(p.usd)} ${p.side}`).join('\n');
  }

  private fill(row: HTMLElement, n: TapeNote) {
    const note = noteFor(n, this.store.get().coin);
    row.className = `trow note ${note.cls}`.trim() + (row.classList.contains('fresh') ? ' fresh' : '');
    const b = document.createElement('b');
    b.textContent = note.bold;
    row.replaceChildren(b, note.rest);
    row.dataset.sig = sig(n);
    if (note.title) row.title = note.title; else row.removeAttribute('title');
  }

  destroy() {
    for (const o of this.offs) o();
    document.removeEventListener('visibilitychange', this.onVis);
    document.removeEventListener('keydown', this.onKey);
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
  }
}
