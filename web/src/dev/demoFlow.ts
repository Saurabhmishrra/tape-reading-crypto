import type { Candle } from '../types';
import type { OiTable } from '../ui/panes/oiVenues';

/** All inputs and outputs are synthetic. Never pass these samples to live caches. */
export function demoFlow(candles: Candle[], coin: string) {
  const factor = coin === 'ETH' ? 0.45 : 1;
  let spot = 0, perp = 0;
  const a = [], b = [], history = [];
  for (const [i, c] of candles.entries()) {
    const move = (c.c / c.o - 1) * 1e4;
    spot += factor * (move * 53000 + 94000 * Math.sin(i * .63));
    perp += factor * (move * 104000 + 246000 * Math.cos(i * .43));
    a.push({ t: c.t, v: spot });
    b.push({ t: c.t, v: perp });
    history.push({ t: c.t, usd: factor * (8.7e9 + 64000000 * Math.sin(i / 11) + 29000000 * Math.cos(i / 4)) + perp });
  }
  const latest = history.at(-1) ?? null;
  const total = latest && latest.usd / candles.at(-1)!.c;
  const delta = total && history.length > 5 ? total - history.at(-6)!.usd / candles.at(-6)!.c : null;
  const cells = [0.51, 0.29, 0.20].map((share, i) => ({ name: 'Sim ' + (i + 1), share,
    oi: total === null ? null : total * share, delta: delta === null ? null : delta * share }));
  const table: OiTable = { coin, asOf: latest?.t ?? null, total, totalDelta: delta, cells };
  return { spot: a, perp: b, oi: { history, latest, venues: 3, missing: [] }, table };
}
export type DemoFlow = ReturnType<typeof demoFlow>;
