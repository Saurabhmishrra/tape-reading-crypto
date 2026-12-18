import type { OiPoint } from '../../data/positioning';
import { marketFor } from '../../data/markets';
import { VENUES } from '../../config';
import type { DerivativeContext } from '../../research/types';
import type { VenueId } from '../../types';
import { istHm } from '../map/renderer';

const DELTA_MS = 300_000; // the change is measured against a sample at least this old
const DELTA_MAX_MS = 420_000; // ... and not older than this: REST venues refresh every 60 s, so a sample in the window normally exists
const GAP_MS = 180_000; // a venue silent for longer starts its samples again
const KEEP_MS = 30 * 60_000;
const MINUS = '−';
const PERPS = VENUES.filter(v => v.kind === 'perp').map(v => ({ id: v.id, name: v.label.replace(/ perp$/, '') }));
const TIERS: Array<[number, string]> = [[1e9, 'B'], [1e6, 'M'], [1e3, 'K']];

/**
 * A coin amount to 3 significant figures with a K / M / B tier and no trailing zeros: 109K, 36.1K, 31K, 16.9, 1.2M.
 * A value that rounds up to 1000 of its tier moves to the next one (999.6K reads 1M).
 */
export function fmtCoins(v: number): string {
  const a = Math.abs(v);
  if (a === 0 || !Number.isFinite(a)) return '0';
  for (let i = 0; i <= TIERS.length; i++) {
    const [div, unit] = TIERS[i] ?? [1, ''];
    if (a < div && i < TIERS.length) continue;
    const r = Number((a / div).toPrecision(3));
    if (r >= 1000 && i > 0) return `${Number((a / TIERS[i - 1]![0]).toPrecision(3))}${TIERS[i - 1]![1]}`;
    return `${r}${unit}`;
  }
  return String(a);
}
/** Signed change in the same format; zero is a plain 0. */
export function fmtDelta(v: number): string {
  const s = fmtCoins(v);
  return s === '0' ? '0' : `${v < 0 ? MINUS : '+'}${s}`;
}

interface Sample { at: number; oi: number }
export interface VenueCell { name: string; oi: number | null; delta: number | null; share: number | null }
export interface OiTable { coin: string; asOf: number | null; cells: VenueCell[]; total: number | null; totalDelta: number | null }

/** Keeps a short per-venue history of open interest from page open and builds the table from the latest contexts. */
export class OiVenueBook {
  private coin = '';
  private samples = new Map<VenueId, Sample[]>();
  private archived: OiPoint[] = [];
  restore(coin: string, points: OiPoint[]) {
    if (coin === this.coin) this.archived = points.slice(-10);
  }
  setCoin(coin: string): void { if (coin !== this.coin) { this.coin = coin; this.samples.clear(); this.archived = []; } }
  update(coin: string, contexts: DerivativeContext[]): OiTable {
    this.setCoin(coin);
    const latest = new Map<VenueId, DerivativeContext>();
    for (const c of contexts) {
      const old = latest.get(c.venue);
      if (!old || c.at >= old.at) latest.set(c.venue, c);
    }
    for (const [id, c] of latest) {
      const list = this.samples.get(id) ?? [];
      if (list.length && c.at - list[list.length - 1]!.at > GAP_MS) list.length = 0;
      if (!list.length || c.at > list[list.length - 1]!.at) list.push({ at: c.at, oi: c.oiBase });
      while (list.length && list[0]!.at < c.at - KEEP_MS) list.shift();
      this.samples.set(id, list);
    }
    let total = 0, totalDelta = 0, anyDelta = false, asOf: number | null = null;
    const market = marketFor(coin);
    const cells: VenueCell[] = PERPS.filter(v => !market || market.feeds[v.id]).map(({ id, name }) => {
      const c = latest.get(id);
      if (!c || !Number.isFinite(c.oiBase)) return { name, oi: null, delta: null, share: null };
      total += c.oiBase;
      asOf = asOf === null ? c.at : Math.max(asOf, c.at);
      let base: Sample | null = null;
      for (const s of this.samples.get(id) ?? []) if (s.at <= c.at - DELTA_MS && s.at >= c.at - DELTA_MAX_MS) base = s;
      // Linear legs are stored in underlying units. Fixed USD face cannot supply the inverse base quantity.
      if (!base && (id !== 'deribit_perp' || market?.feeds.deribit_perp?.linear)) {
        for (const p of this.archived) {
          const leg = p.legs?.[id];
          if (leg && Number.isFinite(leg[0]) && leg[0] >= 0 && p.t <= c.at - DELTA_MS && p.t >= c.at - DELTA_MAX_MS) base = { at: p.t, oi: leg[0] };
        }
      }
      const delta = base ? c.oiBase - base.oi : null;
      if (delta !== null) { totalDelta += delta; anyDelta = true; }
      return { name, oi: c.oiBase, delta, share: null };
    });
    for (const c of cells) if (c.oi !== null) c.share = total > 0 ? c.oi / total : 0;
    const order = [...cells].sort((a, b) => (b.oi ?? -1) - (a.oi ?? -1)); // stable: missing venues keep config order at the end
    return { coin, asOf, cells: order, total: asOf === null ? null : total, totalDelta: anyDelta ? totalDelta : null };
  }
}

export interface OiVenues {
  simulate(data: import('../../dev/demoFlow').DemoFlow): void;
 restore(coin: string, points: OiPoint[]): void; setCoin(coin: string): void; update(coin: string, contexts: DerivativeContext[]): void }

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, cls?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (text !== undefined) e.textContent = text;
  if (cls) e.className = cls;
  return e;
}
const tone = (d: number | null) => (d === null || d === 0 ? 'oi-flat' : d > 0 ? 'oi-up' : 'oi-down');

export function renderOiTable(host: HTMLElement, t: OiTable | null, coin: string): void {
  const key = JSON.stringify([t, coin]);
  if (host.dataset.key === key) return;
  host.dataset.key = key;
  host.replaceChildren();
  const head = el('div', undefined, 'oi-head');
  head.append(el('span', `Open interest by venue · ${coin}`, 'oi-title'));
  if (!t || t.asOf === null) {
    head.append(el('span', t ? 'Waiting for data' : 'No data in demo', 'oi-asof'));
    host.append(head);
    return;
  }
  head.append(el('span', `as of ${istHm(t.asOf)}`, 'oi-asof'));
  const table = el('table', undefined, 'oi-table');
  const hr = el('tr');
  const corner = el('th'); corner.scope = 'col';
  corner.append(el('span', 'Metric', 'oi-sr'));
  hr.append(corner);
  for (const c of t.cells) { const th = el('th', c.name); th.scope = 'col'; hr.append(th); }
  const tot = el('th', 'Total'); tot.scope = 'col'; hr.append(tot);
  const thead = el('thead');
  thead.append(hr);
  table.append(thead);
  const body = el('tbody');
  const row = (label: string, cell: (c: VenueCell) => HTMLElement, total: HTMLElement) => {
    const tr = el('tr');
    const th = el('th', label); th.scope = 'row'; tr.append(th);
    for (const c of t.cells) tr.append(cell(c));
    tr.append(total);
    body.append(tr);
  };
  const td = (text: string, cls = '') => el('td', text, cls);
  row('OI', c => td(c.oi === null ? '—' : fmtCoins(c.oi), c.oi === null ? 'oi-flat' : ''), td(t.total === null ? '—' : fmtCoins(t.total)));
  const contributors = t.cells.filter(c => c.delta !== null).length;
  const deltaText = t.totalDelta === null ? '—' : fmtDelta(t.totalDelta);
  const deltaTotal = td(deltaText, tone(t.totalDelta));
  deltaTotal.append(el('small', ` · ${contributors}/${t.cells.length}`));
  deltaTotal.title = `${contributors} of ${t.cells.length} venues have a five-minute comparison`;
  row('Δ 5m', c => td(c.delta === null ? '—' : fmtDelta(c.delta), tone(c.delta)),
    deltaTotal);
  row('Share', c => td(c.share === null ? '—' : `${Math.round(c.share * 100)}%`, c.share === null ? 'oi-flat' : ''), td(''));
  table.append(body);
  host.append(head, table);
}

/** The table below the time axis: one column per venue, filled from the worker's derivative contexts. */
export function mountOiVenues(host: HTMLElement, opts: { demo: boolean }): OiVenues {
  host.classList.add('oi-venues');
  const book = new OiVenueBook();
  let coin = '';
  let table: OiTable | null = null;
  const draw = () => renderOiTable(host, opts.demo ? null : table ?? emptyTable(coin), coin);
  const emptyTable = (c: string): OiTable => ({ coin: c, asOf: null, cells: [], total: null, totalDelta: null });
  draw();
  return {
    simulate(data) {
      if (opts.demo && data.table.coin === coin) {
        renderOiTable(host, data.table, coin);
        const title = host.querySelector('.oi-title');
        if (title) title.textContent = 'Simulated open interest · ' + coin;
      }
    },
    restore: (next, points) => book.restore(next, points),
    setCoin(next) { if (next === coin) return; coin = next; book.setCoin(next); table = null; draw(); },
    update(next, contexts) {
      if (opts.demo) return;
      if (coin && next !== coin) return; // a late message for the coin we left
      coin = next;
      table = book.update(next, contexts);
      draw();
    },
  };
}
