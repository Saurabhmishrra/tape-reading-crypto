import { fmtUsd } from '../../util/format';
import { PositioningPoller, sumOi, type PositioningData, type Series } from '../../data/positioning';
import { currentHover, onHover } from '../crosshair';
import type { MapViewDetail } from '../map/renderer';
import { drawPane, type PaneSpec } from './pane';
import type { PaneStack } from './stack';

const OI_TITLE = 'Open interest · Binance + Bybit';
const NOT_LISTED = 'Not listed on Binance or Bybit';
const BARS_SHARE = 0.35; // bottom 35% bars, top 65% line

const oiFormat = (v: number) => (Math.abs(v) >= 1e9 ? `$${(v / 1e9).toFixed(2)}B` : fmtUsd(v));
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
  const venues = [data.oi.binance, data.oi.bybit].flatMap(rows => Array.isArray(rows) ? [new Set(rows.map(p => p.t))] : []);
  const bars = sum.flatMap((p, i) => {
    const prev = sum[i - 1];
    if (!prev || p.t - prev.t !== 300_000 || !venues.every(times => times.has(prev.t) && times.has(p.t))) return [];
    return [{ t: p.t, v: p.usd - prev.usd }];
  });
  const deltaAt = new Map(bars.map(bar => [bar.t, bar.v]));
  /** The total at the last sample at or before t (the latest for null), and that sample's 5-minute change. */
  const hoverText = (t: number | null) => {
    let at = sum.length - 1;
    if (t !== null) while (at >= 0 && sum[at]!.t > t) at--;
    if (at < 0) return '';
    const delta = deltaAt.get(sum[at]!.t);
    return delta !== undefined ? `${oiFormat(sum[at]!.usd)} · ${signedUsd(delta)} 5m` : oiFormat(sum[at]!.usd);
  };
  return {
    title: OI_TITLE,
    note: failureNote(data.oi.binance, data.oi.bybit),
    format: oiFormat,
    series: [{ snapshot: true, points: sum.map(p => ({ t: p.t, v: p.usd })) }],
    bars, barStepMs: 300_000, barBand: BARS_SHARE, barTone: 'grey', hoverText,
  };
}

export interface PositioningPanes { setCoin(coin: string): void }

/**
 * Fills the second slot of the stack (open interest). The poller runs only while that slot exists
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

  const hoverT = () => (stack.slots.length >= 2 ? currentHover()?.t ?? null : null);

  function paint() {
    frame = 0;
    const v = view ?? stack.view();
    const oi = stack.slots[1];
    if (!v || !oi) return;
    const t = hoverT();
    if (opts.demo) {
      const empty = (s: PaneSpec): PaneSpec => ({ ...s, note: 'No data in demo', series: [{ points: [] }], bars: undefined });
      drawPane(oi, v, empty(buildOiSpec(null)), t);
      return;
    }
    drawPane(oi, v, buildOiSpec(data), t);
  }
  const schedule = () => {
    if (frame) return;
    frame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(paint) : (paint(), 0);
  };

  /** Start or stop the poller to match the coin and whether the slot exists. */
  function sync() {
    const want = !opts.demo && coin && stack.slots.length >= 2 ? coin : '';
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
