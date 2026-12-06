import { VENUES } from '../config';
import type { VenueQuality } from '../quality/metrics';
import type { VenueId } from '../types';
import { fmtUsd } from '../util/format';

const names = new Map(VENUES.map(({ id, label }) => [id, label]));
const quotes = new Map(VENUES.map(({ id, quote }) => [id, quote]));
const metrics = ['b10', 'a10', 'b50', 'a50', 'b100', 'a100'] as const;
const headings = ['Venue', 'Spread', 'Bid 10', 'Ask 10', 'Bid 50', 'Ask 50', 'Bid 100', 'Ask 100',
  '$1M buy', '$1M sell', 'Volume', '50 bps depth'];

export function mountVenues(panel: HTMLElement) {
  panel.replaceChildren();
  const table = document.createElement('table');
  table.className = 'venue-quality';
  table.createCaption().textContent = 'Depth bands and costs in bps. Volume share uses the last hour observed in this tab.';
  const head = table.createTHead().insertRow();
  for (const heading of headings) {
    const th = document.createElement('th');
    th.scope = 'col';
    th.textContent = heading;
    head.append(th);
  }
  const body = table.createTBody();
  panel.append(table);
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
    ctx.strokeStyle = '#9FF2C8';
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
  return {
    reset() { history.clear(); body.replaceChildren(); },
    setRows(rows: VenueQuality[]) {
      body.replaceChildren();
      for (const q of rows) {
        const row = body.insertRow();
        const name = row.insertCell();
        const quote = quotes.get(q.venue);
        name.append(names.get(q.venue) ?? q.venue);
        if (quote) {
          const tag = document.createElement('span');
          tag.className = 'venue-quote';
          tag.textContent = quote;
          tag.title = `Quoted in ${quote}, drawn at its own prices`;
          name.append(' ', tag);
        }
        row.insertCell().textContent = bps(q.spreadBps);
        for (const key of metrics) {
          const cell = row.insertCell();
          cell.textContent = q.spreadBps === null ? '—' : fmtUsd(q.depth[key]);
          if (q.partial[key] && q.spreadBps !== null) {
            cell.className = 'partial-depth';
            cell.title = `Book ends before ${key.slice(1)} bps on this side`;
          }
        }
        row.insertCell().textContent = bps(q.cost1mBuyBps);
        row.insertCell().textContent = bps(q.cost1mSellBps);
        row.insertCell().textContent = q.volShare1h ? `${(q.volShare1h * 100).toFixed(1)}%` : '—';
        const samples = history.get(q.venue) ?? [];
        if (q.spreadBps !== null) samples.push(q.depth.a50 + q.depth.b50);
        if (samples.length > 120) samples.shift();
        history.set(q.venue, samples);
        row.insertCell().append(spark(samples));
      }
    },
  };
}
