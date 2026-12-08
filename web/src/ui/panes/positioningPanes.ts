import { fmtUsd } from '../../util/format';
import { PositioningPoller, sumOi, type PositioningData, type Series } from '../../data/positioning';
import { currentHover, onHover } from '../crosshair';
import type { MapViewDetail } from '../map/renderer';
import { drawPane, type PaneSpec } from './pane';
import type { PaneStack } from './stack';

const OI_TITLE = 'Open interest · Binance + Bybit';
const LS_TITLE = 'Long vs short accounts';
const NOT_LISTED = 'Not listed on Binance or Bybit';
const BARS_SHARE = 0.35; // bottom 35% bars, top 65% line

const oiFormat = (v: number) => (Math.abs(v) >= 1e9 ? `$${(v / 1e9).toFixed(2)}B` : fmtUsd(v));
const pct = (v: number) => `${Math.round(v * 100)}%`;
const signedUsd = (v: number) => `${v >= 0 ? '+' : ''}${fmtUsd(v)}`;

/** Says why a venue is missing; undefined when both answered. */
function failureNote(binance: Series<unknown> | null, bybit: Series<unknown> | null): string | undefined {
  const bad = (s: Series<unknown> | null) => (s === 'unreachable' || s === 'unlisted' ? s : null);
  const a = bad(binance), b = bad(bybit);
  if (a === 'unlisted' && b === 'unlisted') return NOT_LISTED;
  const parts = ([['Binance', a], ['Bybit', b]] as const)
    .filter(([, s]) => s)
    .map(([name, s]) => (s === 'unreachable' ? `${name} unreachable` : `not listed on ${name}`));
  if (!parts.length) return undefined;
  const text = parts.join(', ');
  return text[0]!.toUpperCase() + text.slice(1);
}

/** The open interest pane: summed USD line on top, 5-minute change bars below. `null` = still loading. */
export function buildOiSpec(data: PositioningData | null): PaneSpec {
  if (!data) return { title: OI_TITLE, note: 'Loading', format: oiFormat, series: [{ points: [] }] };
  const sum = sumOi(data.oi);
  const bars = sum.slice(1).map((p, i) => ({ t: p.t, v: p.usd - sum[i]!.usd }));
  /** The total at the last sample at or before t (the latest for null), and that sample's 5-minute change. */
  const hoverText = (t: number | null) => {
    let at = sum.length - 1;
    if (t !== null) while (at >= 0 && sum[at]!.t > t) at--;
    if (at < 0) return '';
    const bar = at > 0 ? bars[at - 1] : undefined;
    return bar ? `${oiFormat(sum[at]!.usd)} · ${signedUsd(bar.v)} 5m` : oiFormat(sum[at]!.usd);
  };
  return {
    title: OI_TITLE,
    note: failureNote(data.oi.binance, data.oi.bybit),
    format: oiFormat,
    series: [{ snapshot: true, points: sum.map(p => ({ t: p.t, v: p.usd })) }],
    bars, barBand: BARS_SHARE, barTone: 'grey', hoverText,
  };
}

/** The long vs short pane: share of accounts long on three sources, solid / dashed / dotted. */
export function buildLsSpec(data: PositioningData | null): PaneSpec {
  if (!data) return { title: LS_TITLE, note: 'Loading', format: pct, series: [{ points: [] }] };
  const { binanceAccounts, binanceTop, bybitAccounts } = data.ls;
  const line = (name: string, s: Series<{ t: number; long: number }>, dash: number[]) => {
    const points = Array.isArray(s) ? s.map(p => ({ t: p.t, v: p.long })) : [];
    const missing = s === 'unreachable' ? 'unreachable' : s === 'unlisted' ? 'not listed' : undefined;
    return { label: name, dash, points, snapshot: true, missing };
  };
  const binance = !Array.isArray(binanceAccounts) ? binanceAccounts : !Array.isArray(binanceTop) ? binanceTop : null;
  const note = failureNote(binance, Array.isArray(bybitAccounts) ? null : bybitAccounts);
  // Each legend entry names a missing venue itself; the title note stays only when no venue lists the coin.
  return {
    title: LS_TITLE,
    note: note === NOT_LISTED ? note : undefined,
    legend: note !== NOT_LISTED,
    format: pct, ref: 0.5,
    series: [
      line('Binance accounts', binanceAccounts, []),
      line('Binance top traders', binanceTop, [4, 3]),
      line('Bybit accounts', bybitAccounts, [1, 3]),
    ],
  };
}

export interface PositioningPanes { setCoin(coin: string): void }

/**
 * Fills slots 3 and 4 of the stack (open interest, long vs short). The poller runs only while those slots exist
 * (not on the phone) and never in demo, where both titles say there is no data.
 */
export function mountPositioningPanes(
  stack: PaneStack,
  opts: { demo: boolean; fetchFn?: typeof fetch; fallbackPrice?: (t: number) => number | null },
): PositioningPanes {
  let coin = '';
  let data: PositioningData | null = null;
  let poller: PositioningPoller | null = null;
  let running = '';
  let view: MapViewDetail | null = stack.view();
  let frame = 0;

  const hoverT = () => (stack.slots.length >= 4 ? currentHover()?.t ?? null : null);

  function paint() {
    frame = 0;
    const v = view ?? stack.view();
    const [oi, ls] = [stack.slots[2], stack.slots[3]];
    if (!v || !oi || !ls) return;
    const t = hoverT();
    if (opts.demo) {
      const empty = (s: PaneSpec): PaneSpec => ({ ...s, note: 'No data in demo', series: [{ points: [] }], bars: undefined });
      drawPane(oi, v, empty(buildOiSpec(null)), t);
      drawPane(ls, v, empty(buildLsSpec(null)), t);
      return;
    }
    drawPane(oi, v, buildOiSpec(data), t);
    drawPane(ls, v, buildLsSpec(data), t);
  }
  const schedule = () => {
    if (frame) return;
    frame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(paint) : (paint(), 0);
  };

  /** Start or stop the poller to match the coin and whether the slots exist. */
  function sync() {
    const want = !opts.demo && coin && stack.slots.length >= 4 ? coin : '';
    if (want === running) return;
    poller?.stop();
    poller = null;
    running = want;
    if (!want) return;
    poller = new PositioningPoller(want, d => { if (running === want) { data = d; schedule(); } }, opts.fetchFn, opts.fallbackPrice);
    poller.start();
  }

  window.addEventListener('map:view', e => { view = (e as CustomEvent<MapViewDetail>).detail; schedule(); });
  stack.root.addEventListener('panes:change', () => { sync(); schedule(); });
  onHover(schedule);
  schedule();
  return {
    setCoin(next) {
      if (next === coin) return;
      coin = next;
      data = null;
      sync();
      schedule();
    },
  };
}
