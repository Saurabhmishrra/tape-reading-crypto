import type { Coin, Scorecard } from '../../types';
import { canShare, forestRows, renderForest, type ForestFilters, type ForestRow } from './forest';
import { shareCard } from './share';

export interface LabHandle { setRef(ref: Scorecard | null): void; setLive(live: Scorecard | null): void }

interface Opt<T extends string> { v: T; t: string }
function seg<T extends string>(label: string, opts: Opt<T>[], cur: T, on: (v: T) => void): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'lab-filter';
  wrap.innerHTML = `<span class="lab-filter-label">${label}</span><div class="seg" role="group" aria-label="${label}"></div>`;
  const box = wrap.querySelector('.seg')!;
  for (const o of opts) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = o.t;
    b.setAttribute('aria-pressed', String(o.v === cur));
    b.addEventListener('click', () => {
      box.querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      on(o.v);
    });
    box.append(b);
  }
  return wrap;
}

/** Task 16 wires this to the lazily loaded episodes/*.jsonl.gz; nothing user-visible yet. */
export function onRowClick(_row: ForestRow): void { /* Task 16 */ }

/** The live scorecard stays null until Task 16: the Lab never shows synthetic numbers. The coin filter is local until Task 15. */
export function mountLab(panel: HTMLElement): LabHandle {
  let ref: Scorecard | null = null;
  let live: Scorecard | null = null;
  const f: ForestFilters = { coin: 'BTC', scope: 'everyone', split: 'none', view: 'held' };
  panel.textContent = '';
  panel.classList.add('lab');

  const bar = document.createElement('div');
  bar.className = 'lab-bar';
  const redraw = () => render();
  bar.append(
    seg<'held' | 'swept'>('View', [{ v: 'held', t: 'Held' }, { v: 'swept', t: 'Swept' }], f.view, (v) => { f.view = v; redraw(); }),
    seg<Coin>('Coin', [{ v: 'BTC', t: 'BTC' }, { v: 'ETH', t: 'ETH' }], f.coin, (v) => { f.coin = v; redraw(); }),
    seg<'everyone' | 'pnl'>('Scope', [{ v: 'everyone', t: 'Everyone' }, { v: 'pnl', t: '+PnL' }], f.scope, (v) => { f.scope = v; redraw(); }),
    seg<'none' | 'side' | 'bucket'>('Split', [{ v: 'none', t: 'None' }, { v: 'side', t: 'Side' }, { v: 'bucket', t: 'Size' }], f.split, (v) => { f.split = v; redraw(); }),
  );
  const share = document.createElement('button');
  share.type = 'button';
  share.className = 'share-btn';
  share.textContent = 'Share card (PNG)';
  bar.append(share);

  const intro = document.createElement('p');
  intro.className = 'lab-intro';
  const plot = document.createElement('div');
  plot.className = 'lab-plot';
  const note = document.createElement('p');
  note.className = 'lab-note';
  panel.append(bar, intro, plot, note);

  let rows: ForestRow[] = [];
  function render() {
    if (!ref) { plot.innerHTML = '<p class="placeholder">Loading the reference sample…</p>'; share.disabled = true; return; }
    rows = forestRows(live, ref, f);
    intro.textContent = f.view === 'held'
      ? 'Held vs random: how much more (or less) often real levels held than random levels at the same distance, in percentage points. The whisker is a 95% interval.'
      : 'Swept: how often the far edge of a cluster was reached, real vs random, with the median move back afterwards. Descriptive only. Walls show how often they were pulled first.';
    plot.textContent = '';
    const svg = renderForest(rows, { width: Math.max(760, plot.clientWidth || panel.clientWidth - 32 || 960), view: f.view });
    svg.addEventListener('click', (e) => {
      const g = (e.target as Element).closest('g.row');
      if (!g) return;
      const i = [...svg.querySelectorAll('g.row')].indexOf(g);
      if (rows[i]) onRowClick(rows[i]!);
    });
    plot.append(svg);
    const hasRef = rows.some((r) => r.source === 'ref');
    note.textContent = (hasRef ? 'Faded rows marked ref come from the reference sample (tape_reader, 24 Nov–6 Dec 2026, one regime) until live data has at least 20 pairs. ' : '')
      + 'A lead, not proof.';
    share.disabled = !canShare(rows);
    share.title = share.disabled ? 'Needs at least one confirmed live row' : '';
  }
  share.addEventListener('click', async () => {
    if (!live || !canShare(rows)) return;
    const blob = await shareCard(rows, { window: live.window, generated_ms: live.generated_ms });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'tape-reading-crypto-scorecard.png';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  });
  render();
  if (typeof ResizeObserver !== 'undefined') {
    let w = 0;
    new ResizeObserver(() => { const n = Math.round(plot.clientWidth); if (n && Math.abs(n - w) > 40) { w = n; if (ref) render(); } }).observe(plot);
  }
  return { setRef(r) { ref = r; render(); }, setLive(l) { live = l; render(); } };
}
