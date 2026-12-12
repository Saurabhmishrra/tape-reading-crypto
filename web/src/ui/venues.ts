import { coverageText } from '../data/behaviour';
import { freshWalletSnapshot } from '../data/remote';
import { VENUES } from '../config';
import type { VenueQuality } from '../quality/metrics';
import type { VenueId } from '../types';
import type { Store } from '../app/state';
import { fmtUsd } from '../util/format';

const metrics = ['b10', 'a10', 'b50', 'a50', 'b100', 'a100'] as const;
const headings = ['Venue', 'Quote', 'Spread', 'Bid 10', 'Ask 10', 'Bid 50', 'Ask 50', 'Bid 100', 'Ask 100',
  '$1M buy', '$1M sell', 'Volume', '50 bps depth'];

export function mountVenues(panel: HTMLElement, store?: Store) {
  panel.replaceChildren();
  const table = document.createElement('table');
  table.className = 'venue-quality';
  table.createCaption().textContent = 'Depth bands and costs in bps. Volume share uses the last hour observed in this tab. '
    + 'USD venues are drawn at their own prices, a few bps off the USDT books. '
    + 'Hyperliquid\'s public book is bucketed, so its spread and 10 bps depth are not shown.';
  const head = table.createTHead().insertRow();
  for (const heading of headings) {
    const th = document.createElement('th');
    th.scope = 'col';
    th.textContent = heading;
    head.append(th);
  }
  const body = table.createTBody();
  const scroll = document.createElement('div');
  scroll.className = 'venue-scroll';
  scroll.append(table);
  const coverage = document.createElement('p');
  coverage.className = 'venue-coverage';
  coverage.hidden = true;
  panel.append(scroll, coverage);
  /** The share of Hyperliquid open interest the map's levels cover; hidden when the grader file has none. */
  function drawCoverage() {
    if (!store) return;
    const { remote, coin } = store.get();
    const share = freshWalletSnapshot(remote?.levels, Date.now()) ? remote?.levels?.coins[coin]?.coverage?.share : null;
    coverage.hidden = typeof share !== 'number' || !Number.isFinite(share);
    coverage.textContent = coverage.hidden ? '' : `Map covers ${Math.round(share! * 100)}% of Hyperliquid ${coin} open interest`;
    const checks = remote?.orderCoverage?.[coin];
    if (checks && freshWalletSnapshot(remote?.levels, Date.now())) {
      coverage.hidden = false;
      coverage.textContent = [coverage.textContent, coverageText(checks)].filter(Boolean).join(' · ');
    }
  }
  store?.on('remote', drawCoverage);
  store?.on('coin', drawCoverage);
  store?.on('gradedLevels', drawCoverage);
  drawCoverage();
  const history = new Map<VenueId, number[]>();
  const bps = (value: number | null) => value === null ? '—' : value.toFixed(2);
  function spark(samples: number[]) {
    const canvas = document.createElement('canvas');
    canvas.className = 'depth-spark';
    canvas.width = 144;
    canvas.height = 36;
    canvas.setAttribute('aria-label', 'Combined depth within 50 basis points, recent samples');
    const ctx = canvas.getContext('2d');
    if (!ctx || samples.length < 2) return canvas;
    const max = Math.max(...samples, 1);
    ctx.lineWidth = 2;
    ctx.strokeStyle = '#E8EAED';
    ctx.beginPath();
    samples.forEach((value, i) => {
      const x = (canvas.width - 4) * i / (samples.length - 1) + 2;
      const y = canvas.height - 2 - value / max * (canvas.height - 4);
      if (i) ctx.lineTo(x, y);
      else ctx.moveTo(x, y);
    });
    ctx.stroke();
    return canvas;
  }
  const handle: { reset(): void; setRows(rows: VenueQuality[]): void } = {
    reset() { history.clear(); handle.setRows([]); },
    /** One row per venue in lane order; a venue with no sample yet shows dashes. */
    setRows(rows: VenueQuality[]) {
      body.replaceChildren();
      const byVenue = new Map(rows.map(q => [q.venue, q]));
      for (const { id, label, quote } of VENUES) {
        const q = byVenue.get(id);
        const row = body.insertRow();
        row.insertCell().textContent = label;
        const quoteCell = row.insertCell();
        quoteCell.className = quote === 'USD' ? 'quote usd' : 'quote';
        quoteCell.textContent = quote;
        if (quote === 'USD') quoteCell.title = 'Quoted in USD, drawn at its own prices';
        if (!q) {
          for (let i = 0; i < headings.length - 2; i++) row.insertCell().textContent = '—';
          continue;
        }
        // Hyperliquid's l2Book comes in price buckets: its spread and the 10 bps bands would be false numbers.
        const bucketed = id === 'hyperliquid_perp';
        row.insertCell().textContent = bucketed ? '—' : bps(q.spreadBps);
        for (const key of metrics) {
          const cell = row.insertCell();
          const hidden = bucketed && key.endsWith('10');
          cell.textContent = q.spreadBps === null || hidden ? '—' : fmtUsd(q.depth[key]);
          if (q.partial[key] && q.spreadBps !== null && !hidden) {
            cell.className = 'partial-depth';
            cell.title = `Book ends before ${key.slice(1)} bps on this side`;
          }
        }
        row.insertCell().textContent = bps(q.cost1mBuyBps);
        row.insertCell().textContent = bps(q.cost1mSellBps);
        row.insertCell().textContent = q.volShare1h ? `${(q.volShare1h * 100).toFixed(1)}%` : '—';
        const samples = history.get(id) ?? [];
        if (q.spreadBps !== null) samples.push(q.depth.a50 + q.depth.b50);
        if (samples.length > 120) samples.shift();
        history.set(id, samples);
        row.insertCell().append(spark(samples));
      }
    },
  };
  handle.setRows([]);
  return handle;
}
