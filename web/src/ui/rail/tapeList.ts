import type { Store, TapeItem, TapeNote, TapePrint } from '../../app/state';
import { fmtUsd } from '../../util/format';
import { BIG_USD, CHIP_USD, fmtPx, istClock, shortVenue } from './format';
import { noteFor } from './notes';

export type TapeMode = 'trades' | 'events';
export type TapeFilter = 'all' | 'size' | 'sweeps';
const ICON_EXPAND = '<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 6V2h4M12 8v4H8M2 2l4 4M12 12L8 8"/></svg>';
const ICON_COLLAPSE = '<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 2v4H2M8 12V8h4M6 6L2 2M8 8l4 4"/></svg>';
const EMPTY_EVENTS = 'Sweeps, level hits and refills show here.';
export const TAPE_ROWS = 120;
const REFRESH_MS = 200;

const sig = (n: TapeNote) => n.kind === 'absorb' ? `${n.refills}|${n.takerUsd}` : '';
function keyOf(i: TapeItem): string {
  switch (i.kind) {
    case 'print': return `p|${i.venue}|${i.id ?? `${i.t}|${i.px}|${i.usd}|${i.side}`}`;
    case 'sweep': return `s|${i.t}|${i.side}|${i.usd}`;
    case 'hit': return `h|${i.t}|${i.levelId}`;
    case 'absorb': return `a|${i.venue}|${i.side}|${i.px}|${i.t}`;
  }
}

/** One fixed box of the tape rail: trades only, or events (sweeps, hits, refills) only. Newest on top, at most 120 rows; updates the DOM incrementally. */
export class TapeList {
  filter: TapeFilter;
  private readonly list: HTMLElement;
  private readonly chips: Record<TapeFilter, HTMLButtonElement>;
  private readonly rows = new Map<string, HTMLElement>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private dirty = false;
  private readonly offs: (() => void)[] = [];
  private readonly onVis = () => { if (!this.hidden() && this.dirty) this.flush(); };

  private readonly empty: HTMLElement;
  private expandBtn: HTMLButtonElement | undefined;
  private expanded = false;
  private readonly onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') this.setExpanded(false); };

  constructor(root: HTMLElement, private readonly store: Store, private readonly mode: TapeMode = 'trades') {
    this.filter = this.defaultFilter();
    root.innerHTML = `<div class="panel-h"><h2>${mode === 'trades' ? 'The tape' : 'Events'}</h2>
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
    this.offs.push(this.store.on('tapePrints', () => this.schedule()), this.store.on('tapeNotes', () => this.schedule()),
      this.store.on('coin', () => { this.filter = this.defaultFilter(); this.labelChips(); this.flush(); }));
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

  private filters(): TapeFilter[] { return this.mode === 'trades' ? ['all', 'size'] : ['all', 'sweeps']; }
  private defaultFilter(): TapeFilter { return this.mode === 'trades' ? 'size' : 'all'; }

  private hidden() { return typeof document !== 'undefined' && document.visibilityState === 'hidden'; }

  private labelChips() {
    const coin = this.store.get().coin;
    this.chips.all.textContent = 'All';
    if (this.mode === 'trades') this.chips.size.textContent = `${fmtUsd(CHIP_USD(coin))}+`;
    else this.chips.sweeps.textContent = 'Sweeps';
    for (const f of this.filters()) this.chips[f].setAttribute('aria-pressed', String(f === this.filter));
  }

  setFilter(f: TapeFilter) { this.filter = f; this.labelChips(); this.flush(); }

  private schedule() {
    this.dirty = true;
    if (this.hidden() || this.timer) return;
    this.timer = setTimeout(() => this.flush(), REFRESH_MS);
  }

  private visible(): TapeItem[] {
    const { tapePrints, tapeNotes, coin } = this.store.get();
    if (this.mode === 'events') {
      const notes = this.filter === 'sweeps' ? tapeNotes.filter(n => n.kind === 'sweep') : tapeNotes;
      return [...notes].sort((a, b) => b.t - a.t).slice(0, TAPE_ROWS);
    }
    const floor = CHIP_USD(coin);
    const prints = this.filter === 'all' ? tapePrints : tapePrints.filter(p => p.usd >= floor);
    return [...prints].sort((a, b) => b.t - a.t).slice(0, TAPE_ROWS);
  }

  /** Brings the DOM to the store's state: new items prepended, absorb notes updated in place, the tail trimmed. */
  flush() {
    clearTimeout(this.timer); this.timer = undefined; this.dirty = false;
    const fresh = this.rows.size > 0;
    const seen = new Set<string>();
    let cursor = this.list.firstElementChild as HTMLElement | null;
    for (const item of this.visible()) {
      let key = keyOf(item);
      for (let n = 1; seen.has(key); n++) key = `${keyOf(item)}#${n}`;
      seen.add(key);
      let row = this.rows.get(key);
      if (row) {
        if (item.kind === 'absorb' && row.dataset.sig !== sig(item)) this.fill(row, item);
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
    for (const [k, row] of this.rows) if (!seen.has(k)) this.rows.delete(k);
    if (this.mode === 'events') {
      if (this.rows.size === 0 && !this.empty.parentNode) this.list.before(this.empty);
      else if (this.rows.size > 0 && this.empty.parentNode) this.empty.remove();
    }
  }

  private build(item: TapeItem): HTMLElement {
    const row = document.createElement('div');
    if (item.kind === 'print') this.fillPrint(row, item); else this.fill(row, item);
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

  private fill(row: HTMLElement, n: TapeNote) {
    const note = noteFor(n, this.store.get().coin);
    row.className = `trow note ${note.cls}`.trim() + (row.classList.contains('fresh') ? ' fresh' : '');
    const b = document.createElement('b');
    b.textContent = note.bold;
    row.replaceChildren(b, note.rest);
    row.dataset.sig = sig(n);
  }

  destroy() {
    for (const o of this.offs) o();
    document.removeEventListener('visibilitychange', this.onVis);
    document.removeEventListener('keydown', this.onKey);
    clearTimeout(this.timer);
  }
}

export function mountTapeList(root: HTMLElement, store: Store, mode: TapeMode = 'trades'): TapeList { return new TapeList(root, store, mode); }
