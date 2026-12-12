import { WHALE_PIN_MS, WHALE_USD } from '../../config';
import type { Store, TapePrint } from '../../app/state';
import { fmtUsd } from '../../util/format';
import { fmtPx, istClock, venueLabel } from './format';

/** Pinned rows at most; more whales inside the window show as "+N more". */
export const MAX_PINNED = 3;
/** A print older than this when it reaches the page (a reconnect backfill) is not pinned. */
const FRESH_MS = 60_000;

type Pin = { p: TapePrint; until: number };

/**
 * Whale prints pinned above the tape: any print of WHALE_USD or more stays here for WHALE_PIN_MS from when it
 * arrives, whatever the tape filter and however many prints follow it. The largest three show, newest on top.
 */
export class WhalePin {
  readonly el: HTMLElement;
  private seen = new WeakSet<TapePrint>();
  private pins: Pin[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly offs: (() => void)[] = [];

  constructor(private readonly store: Store, private readonly now: () => number = Date.now) {
    this.el = document.createElement('div');
    this.el.className = 'whale-pin';
    this.el.setAttribute('role', 'status');
    this.el.setAttribute('aria-label', 'Whale prints');
    this.el.hidden = true;
    this.prime();
    this.offs.push(store.on('tapePrints', () => this.take()), store.on('coin', () => { this.pins = []; this.prime(); this.render(); }));
  }

  /** Prints already in the store when the pin starts (or the coin changes) are history: never pinned. */
  private prime() {
    this.seen = new WeakSet();
    for (const p of this.store.get().tapePrints) this.seen.add(p);
  }

  private take() {
    const { tapePrints, coin } = this.store.get();
    const now = this.now(), floor = WHALE_USD(coin);
    let added = false;
    for (const p of tapePrints) {
      if (this.seen.has(p)) continue;
      this.seen.add(p);
      if (p.usd >= floor && now - p.t <= FRESH_MS) { this.pins.push({ p, until: now + WHALE_PIN_MS }); added = true; }
    }
    if (added) this.render();
  }

  private render() {
    clearTimeout(this.timer);
    const now = this.now();
    this.pins = this.pins.filter(pin => pin.until > now);
    const shown = [...this.pins].sort((a, b) => b.p.usd - a.p.usd).slice(0, MAX_PINNED).sort((a, b) => b.p.t - a.p.t || b.p.usd - a.p.usd);
    const coin = this.store.get().coin;
    this.el.replaceChildren(...shown.map(({ p, until }) => {
      const row = document.createElement('div');
      row.className = `whale-row ${p.side}`;
      row.style.setProperty('--life', `${Math.max(0, until - now)}ms`);
      row.title = `${p.side === 'buy' ? 'Bought' : 'Sold'} ${fmtUsd(p.usd)} on ${venueLabel(p.venue)} at ${fmtPx(coin, p.px)}, ${istClock(p.t)} IST. Pinned for ${WHALE_PIN_MS / 1000} s.`;
      const cells: [string, string][] = [['wtag', p.side === 'buy' ? 'Whale buy' : 'Whale sell'], ['tm num', istClock(p.t)],
        ['vn', venueLabel(p.venue)], ['pr num', fmtPx(coin, p.px)], ['sz num', fmtUsd(p.usd)]];
      row.append(...cells.map(([cls, text]) => { const s = document.createElement('span'); s.className = cls; s.textContent = text; return s; }));
      const life = document.createElement('i');
      life.className = 'wlife';
      row.append(life);
      return row;
    }));
    const extra = this.pins.length - shown.length;
    if (extra > 0) {
      const more = document.createElement('div');
      more.className = 'whale-more';
      more.textContent = `+${extra} more whale print${extra === 1 ? '' : 's'} in the last ${WHALE_PIN_MS / 1000} s`;
      this.el.append(more);
    }
    this.el.hidden = shown.length === 0;
    const next = Math.min(...this.pins.map(pin => pin.until));
    if (Number.isFinite(next)) this.timer = setTimeout(() => this.render(), Math.max(50, next - now));
  }

  destroy() {
    for (const off of this.offs) off();
    clearTimeout(this.timer);
  }
}
