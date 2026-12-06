import { mergeTape } from '../../app/state';
import type { Store, TapeItem, TapeNote, TapePrint } from '../../app/state';
import { fmtUsd } from '../../util/format';
import { BIG_USD, CHIP_USD, fmtPx, istClock, shortVenue } from './format';
import type { GradedLevel } from '../map/renderer';
import { noteFor } from './notes';

export type TapeFilter = 'all' | 'size' | 'sweeps';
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

/** The tape rail: prints and notes, newest on top, at most 120 rows. Updates the DOM incrementally. */
export class TapeList {
  filter: TapeFilter = 'size';
  private readonly list: HTMLElement;
  private readonly chips: Record<TapeFilter, HTMLButtonElement>;
  private readonly rows = new Map<string, HTMLElement>();
  /** Levels seen recently, so a hit on a level that has just left the map still reads with its grade. */
  private readonly seen = new Map<string, GradedLevel>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private dirty = false;
  private readonly offs: (() => void)[] = [];
  private readonly onVis = () => { if (!this.hidden() && this.dirty) this.flush(); };

  constructor(root: HTMLElement, private readonly store: Store) {
    root.innerHTML = `<div class="panel-h"><h2>The tape</h2>
      <div class="chips" role="group" aria-label="Filter"></div></div><div class="tlist"></div>`;
    this.list = root.querySelector('.tlist')!;
    const group = root.querySelector('.chips')!;
    this.chips = {} as Record<TapeFilter, HTMLButtonElement>;
    for (const f of ['all', 'size', 'sweeps'] as const) {
      const b = document.createElement('button');
      b.type = 'button';
      b.addEventListener('click', () => this.setFilter(f));
      group.append(b);
      this.chips[f] = b;
    }
    this.labelChips();
    this.remember(this.store.get().gradedLevels);
    this.offs.push(this.store.on('gradedLevels', l => this.remember(l)));
    this.offs.push(this.store.on('tapePrints', () => this.schedule()), this.store.on('tapeNotes', () => this.schedule()),
      this.store.on('coin', () => { this.seen.clear(); this.filter = 'size'; this.labelChips(); this.flush(); }));
    document.addEventListener('visibilitychange', this.onVis);
  }

  private remember(levels: GradedLevel[]) {
    for (const l of levels) { this.seen.delete(l.id); this.seen.set(l.id, l); }
    while (this.seen.size > 300) this.seen.delete(this.seen.keys().next().value!);
  }

  private hidden() { return typeof document !== 'undefined' && document.visibilityState === 'hidden'; }

  private labelChips() {
    const coin = this.store.get().coin;
    this.chips.all.textContent = 'All';
    this.chips.size.textContent = `${fmtUsd(CHIP_USD[coin])}+`;
    this.chips.sweeps.textContent = 'Sweeps';
    for (const f of ['all', 'size', 'sweeps'] as const) this.chips[f].setAttribute('aria-pressed', String(f === this.filter));
  }

  setFilter(f: TapeFilter) { this.filter = f; this.labelChips(); this.flush(); }

  private schedule() {
    this.dirty = true;
    if (this.hidden() || this.timer) return;
    this.timer = setTimeout(() => this.flush(), REFRESH_MS);
  }

  private visible(): TapeItem[] {
    const { tapePrints, tapeNotes, coin } = this.store.get();
    const floor = CHIP_USD[coin];
    if (this.filter === 'sweeps') return mergeTape([], tapeNotes.filter(n => n.kind === 'sweep'), TAPE_ROWS);
    const prints = this.filter === 'all' ? tapePrints : tapePrints.filter(p => p.usd >= floor);
    return mergeTape(prints, tapeNotes, TAPE_ROWS);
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
  }

  private build(item: TapeItem): HTMLElement {
    const row = document.createElement('div');
    if (item.kind === 'print') this.fillPrint(row, item); else this.fill(row, item);
    return row;
  }

  private fillPrint(row: HTMLElement, p: TapePrint) {
    const coin = this.store.get().coin;
    row.className = `trow ${p.side}${p.usd >= BIG_USD[coin] ? ' big' : ''}`;
    const cells: [string, string][] = [['tm num', istClock(p.t)], ['vn', shortVenue(p.venue)],
      ['pr num', fmtPx(coin, p.px)], ['sz num', fmtUsd(p.usd)]];
    row.replaceChildren(...cells.map(([cls, text]) => {
      const s = document.createElement('span');
      s.className = cls; s.textContent = text;
      return s;
    }));
  }

  private fill(row: HTMLElement, n: TapeNote) {
    const { gradedLevels, coin } = this.store.get();
    const note = noteFor(n, n.kind === 'hit' && !gradedLevels.some(l => l.id === n.levelId) && this.seen.has(n.levelId)
      ? [this.seen.get(n.levelId)!] : gradedLevels, coin);
    row.className = `trow note ${note.cls}`.trim() + (row.classList.contains('fresh') ? ' fresh' : '');
    const b = document.createElement('b');
    b.textContent = note.bold;
    row.replaceChildren(b, note.rest);
    row.dataset.sig = sig(n);
  }

  destroy() {
    for (const o of this.offs) o();
    document.removeEventListener('visibilitychange', this.onVis);
    clearTimeout(this.timer);
  }
}

export function mountTapeList(root: HTMLElement, store: Store): TapeList { return new TapeList(root, store); }
