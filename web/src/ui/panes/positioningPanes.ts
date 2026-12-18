import { fmtUsd, oiFormat } from '../../util/format';
import { OI_CHANGE_MS, OI_SAMPLE_MS, OiHistory, oiSplit, type OiPoint, type PositioningData } from '../../data/positioning';
import type { MarketEntry } from '../../data/markets';
import type { DerivativeContext } from '../../research/types';
import type { Coin } from '../../types';
import { currentHover, onHover } from '../crosshair';
import type { MapViewDetail } from '../map/renderer';
import { drawPane, type PaneSpec } from './pane';
import type { PaneStack } from './stack';

const OI_TITLE = 'Open interest';
const BARS_SHARE = 0.35;
const signedUsd = (v: number) => `${v >= 0 ? '+' : ''}${fmtUsd(v)}`;

/** One-sided USD open interest across all tracked perps for the market. */
export function buildOiSpec(data: PositioningData | null): PaneSpec {
  if (!data) return { title: OI_TITLE, note: 'Loading', format: oiFormat, series: [{ points: [] }] };

  const { venues, missing, latest, history } = data;
  const count = venues - missing.length;
  const complete = latest !== null && missing.length === 0;
  const bars: NonNullable<PaneSpec['bars']> = [];
  let segmentStart = 0;
  const points: PaneSpec['series'][number]['points'] = [];
  for (const [i, p] of history.entries()) {
    const prev = history[i - 1];
    if (prev && p.t - prev.t !== OI_SAMPLE_MS) {
      segmentStart = i;
      points.push(null);
    }
    points.push({ t: p.t, v: p.usd });
    const base = i - OI_CHANGE_MS / OI_SAMPLE_MS;
    if (base >= segmentStart && p.t % OI_CHANGE_MS === 0) bars.push({ t: p.t, v: p.usd - history[base]!.usd });
  }
  const final = history.at(-1);
  if (complete) {
    if (final && latest.t - final.t >= 2 * OI_SAMPLE_MS) points.push(null);
    if (final?.t === latest.t) points.pop();
    points.push({ t: latest.t, v: latest.usd });
  } else if (points.length) {
    points.push(null); // Hide the last-value marker while any contributor is missing.
  }

  const hoverText = (t: number | null) => {
    if (t === null) {
      if (!complete) return '';
      t = latest.t;
    }
    const p = complete && t >= latest.t ? latest : history.find(p => p.t <= t && t - p.t < OI_SAMPLE_MS);
    if (!p) return '';
    const minute = Math.floor(p.t / OI_SAMPLE_MS) * OI_SAMPLE_MS;
    const current = history.findIndex(p => p.t === minute);
    const base = history[current - OI_CHANGE_MS / OI_SAMPLE_MS];
    const delta = base && base.t === minute - OI_CHANGE_MS ? p.usd - base.usd : null;
    if (delta === null || !base) return oiFormat(p.usd);
    const split = oiSplit(base, p);
    return `${oiFormat(p.usd)} · ${signedUsd(delta)} 5m` + (split
      ? ` · Size ${signedUsd(split.quantity)} · Mark ${signedUsd(split.price)}` : '');
  };

  const note = latest && !complete ? `Partial OI ${oiFormat(latest.usd)}`
    : !venues ? 'No tracked perpetual listings' : !latest ? 'Waiting for OI' : undefined;
  const since = history[0] && new Date(history[0].t + 330 * 60_000).toISOString().slice(11, 16);
  const coverage = history.length && history.length < 30 ? `history since ${since} IST` : undefined;
  const hint = 'One-sided USD open interest across the tracked perpetual contracts. The line and five-minute changes use complete venue coverage. Shared one-minute observations restore up to eight hours. Missing minutes leave gaps. Size uses prior marks. Mark uses current quantities. Fixed USD inverse contracts have no mark effect.'
    + (missing.length ? ` Missing OI from ${missing.join(', ')}.` : '');
  return {
    title: `${OI_TITLE} · ${count}/${venues} ${venues === 1 ? 'perp' : 'perps'}`, note: note ?? (coverage || undefined), hint, format: oiFormat,
    series: [{ points, markIsolated: true }], minRelativeSpan: 0.0005, bars, barStepMs: OI_CHANGE_MS, barBand: BARS_SHARE, barTone: 'grey', hoverText,
  };
}

export interface PositioningPanes {
  simulate(data: import('../../dev/demoFlow').DemoFlow): void;

  setCoin(coin: Coin, market?: MarketEntry): void;
  update(coin: Coin, contexts: DerivativeContext[]): void;
}

export function mountPositioningPanes(stack: PaneStack, opts: { demo: boolean; onHistory?: (coin: Coin, points: OiPoint[]) => void; onTotal?: (coin: Coin, point: { t: number; usd: number } | null) => void }): PositioningPanes {
  let coin: Coin | undefined;
  let history: OiHistory | null = null;
  let view: MapViewDetail | null = stack.view();
  let frame = 0;
  let refresh: ReturnType<typeof setTimeout> | undefined;
  let controller: AbortController | undefined;
  let spec: PaneSpec | null = null;

  function paint() {
    frame = 0;
    const v = view ?? stack.view();
    const oi = stack.slots[1];
    if (!v || !oi) return;
    spec ??= buildOiSpec(history?.view() ?? null);
    if (opts.demo && !spec.series[0]?.points.length) spec.note = 'No data in demo';
    const compact = oi.el.clientWidth > 0 && oi.el.clientWidth < 530;
    drawPane(oi, v, compact ? {
      ...spec, title: spec.title.replace('Open interest', 'OI').replace(/ perps?$/, ''),
      hoverText: t => (spec!.hoverText?.(t) ?? '').replace('Size ', 'Qty '),
    } : spec, currentHover()?.t ?? null);
  }
  const schedule = () => {
    if (frame) return;
    frame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(paint) : (paint(), 0);
  };

  window.addEventListener('map:view', e => { view = (e as CustomEvent<MapViewDetail>).detail; schedule(); });
  stack.root.addEventListener('panes:change', schedule);
  onHover(schedule);
  schedule();
  return {
    simulate(data) {
      if (!opts.demo || data.table.coin !== coin) return;
      spec = buildOiSpec(data.oi);
      spec.note = 'Simulated';
      spec.hint = 'Synthetic open interest for this demo only';
      schedule();
    },
    setCoin(next, market) {
      if (next === coin) return;
      coin = next;
      spec = null;
      clearTimeout(refresh);
      controller?.abort();
      if (!opts.demo) {
        const active = history = new OiHistory(next, market);
        opts.onHistory?.(next, active.view().history);
        const base = import.meta.env.VITE_OI_HISTORY_BASE;
        if (base) {
          const scope = controller = new AbortController();
          async function restore() {
            try {
              const response = await fetch(`${base}/${encodeURIComponent(next)}`,
                { signal: AbortSignal.any([scope.signal, AbortSignal.timeout(8000)]) });
              if (!response.ok) return;
              const data: unknown = await response.json();
              if (history !== active) return;
              active.mergeShared(data, next);
              opts.onHistory?.(next, active.view().history);
              spec = null;
              schedule();
            } catch { /* Live browser observations continue during a collector outage. */ }
            finally { if (!scope.signal.aborted) refresh = setTimeout(() => void restore(), OI_SAMPLE_MS); }
          }
          void restore();
        }
      }
      schedule();
    },
    update(next, contexts) {
      if (!history || next !== coin) return;
      history.observe(contexts);
      opts.onTotal?.(next, history.completeTotal());
      spec = null;
      schedule();
    },
  };
}
