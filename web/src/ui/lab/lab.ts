import type { Coin, EpisodeRow, Scorecard } from '../../types';
import { loadEpisodes } from '../../data/remote';
import { fmtDay, fmtIst, fmtPts } from '../../util/format';
import { fullPrice } from '../../app/ladderModel';
import { canShare, forestRows, renderForest, verdictStatus, verdictWords, type ForestFilters, type ForestRow } from './forest';
import { shareCard } from './share';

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
    b.dataset.value = o.v;
    b.setAttribute('aria-pressed', String(o.v === cur));
    b.addEventListener('click', () => {
      box.querySelectorAll('button').forEach(x => x.setAttribute('aria-pressed', String(x === b)));
      on(o.v);
    });
    box.append(b);
  }
  return wrap;
}

function textSpan(cls: string, text: string, tag: 'span' | 'small' = 'span'): HTMLElement {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  e.textContent = text;
  return e;
}

const emptyRef: Scorecard = { version: 1, source: 'tape_reader', generated_ms: 0,
  window: { from_ms: 0, to_ms: 0, days: 0 }, rows: [] };
const DAY = 24 * 60 * 60_000;

export function mountLab(panel: HTMLElement, onCoin: (coin: Coin) => void = () => {}) {
  let ref: Scorecard | null = null;
  let refPending = true;
  let live: Scorecard | null = null;
  let episodeBase: string | undefined;
  let device: Scorecard | null = null;
  let selected = 0;
  const filters: ForestFilters = { coin: 'BTC', scope: 'everyone', split: 'none', view: 'held' };
  panel.replaceChildren();
  panel.classList.add('lab');

  const bar = document.createElement('div');
  bar.className = 'lab-bar';
  const update = () => { selected++; details.hidden = true; render(); };
  const coins = seg<Coin>('Coin', [{ v: 'BTC', t: 'BTC' }, { v: 'ETH', t: 'ETH' }], filters.coin, coin => {
    filters.coin = coin; update(); onCoin(coin);
  });
  bar.append(
    seg('View', [{ v: 'held', t: 'Held' }, { v: 'swept', t: 'Swept' }], filters.view, value => { filters.view = value; update(); }),
    coins,
    seg('Scope', [{ v: 'everyone', t: 'Everyone' }, { v: 'pnl', t: '+PnL' }], filters.scope, value => { filters.scope = value; update(); }),
    seg('Split', [{ v: 'none', t: 'None' }, { v: 'side', t: 'Side' }, { v: 'bucket', t: 'Size' }], filters.split, value => { filters.split = value; update(); }),
  );
  const share = document.createElement('button');
  share.type = 'button';
  share.className = 'share-btn';
  share.textContent = 'Share card (PNG)';
  bar.append(share);

  const intro = document.createElement('p');
  intro.className = 'lab-intro lab-intro-desktop';
  const phoneIntro = document.createElement('p');
  phoneIntro.className = 'lab-intro lab-intro-phone';
  const plot = document.createElement('div');
  plot.className = 'lab-plot';
  const compact = document.createElement('div');
  compact.className = 'lab-compact';
  const note = document.createElement('p');
  note.className = 'lab-note';
  const deviceNote = document.createElement('p');
  deviceNote.className = 'lab-device';
  const details = document.createElement('section');
  details.className = 'lab-episodes';
  details.hidden = true;
  details.setAttribute('aria-live', 'polite');
  panel.append(bar, intro, phoneIntro, plot, compact, note, deviceNote, details);

  let rows: ForestRow[] = [];
  function render() {
    updateDevice();
    if (!ref && !live) {
      plot.textContent = refPending ? 'Loading the reference sample…' : 'The reference sample is unavailable.';
      compact.textContent = plot.textContent;
      share.disabled = true;
      return;
    }
    rows = forestRows(live, ref ?? emptyRef, filters);
    intro.textContent = filters.view === 'held'
      ? 'Holds include reversals before a touch. Dots show percentage-point differences with 95% intervals.'
      : 'Swept compares how often clusters reached the far edge. The move back is descriptive. Walls show how often they were pulled first.';
    phoneIntro.textContent = filters.view === 'held'
      ? 'Holds include reversals before a touch. Differences from matched random levels are in percentage points.'
      : 'Swept and pulled rates for levels with observed episodes.';
    plot.replaceChildren();
    const svg = renderForest(rows, { width: plot.clientWidth || panel.clientWidth || 960, view: filters.view });
    const groups = [...svg.querySelectorAll<SVGGElement>('g.row')];
    for (const [i, group] of groups.entries()) {
      const row = rows[i]!;
      if (row.source !== 'live' || row.collecting) continue;
      group.setAttribute('tabindex', '0');
      group.setAttribute('role', 'button');
      group.setAttribute('aria-label', `Recent episodes for ${row.label}`);
      group.addEventListener('click', () => void openEpisodes(row));
      group.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); void openEpisodes(row); }
      });
    }
    plot.append(svg);
    compact.replaceChildren(...rows.map(row => {
      const item = document.createElement('div');
      item.className = 'compact-row';
      item.dataset.source = row.source;
      const click = row.source === 'live' && !row.collecting;
      const label = document.createElement(click ? 'button' : 'span');
      if (label instanceof HTMLButtonElement) {
        label.type = 'button';
        label.addEventListener('click', () => void openEpisodes(row));
      }
      label.className = 'compact-label';
      label.textContent = row.label;
      const head = document.createElement('div');
      head.className = 'compact-head';
      head.append(label, ...(row.part ? [textSpan('compact-part', row.part)] : []),
        ...(row.source === 'ref' ? [textSpan('compact-ref', 'ref')] : []));
      const effect = document.createElement('span');
      effect.className = 'compact-effect num';
      effect.textContent = row.collecting ? `collecting ${row.n}/20` : row.d === null ? '—' : fmtPts(row.d);
      const verdict = document.createElement('div');
      verdict.className = 'compact-verdict';
      const status = verdictStatus(row);
      verdict.append(textSpan('compact-words', verdictWords(row), 'small'), ...(status ? [textSpan('compact-status', status, 'small')] : []));
      const rates = document.createElement('div');
      rates.className = 'compact-rates';
      rates.append(...(row.real === null || row.placebo === null ? []
        : [textSpan('compact-effect num', `${Math.round(row.real * 100)}% vs ${Math.round(row.placebo * 100)}%`, 'small')]),
      textSpan('compact-effect num', `n=${row.n}`, 'small'));
      item.append(head, effect, verdict, rates);
      return item;
    }));
    const hasRef = rows.some(r => r.source === 'ref');
    note.textContent = (hasRef ? 'Rows marked ref use the tape_reader sample from 24 Nov to 6 Dec 2026. ' : '')
      + 'Live grades use only episodes collected under the current scoring rule.';
    share.disabled = !canShare(rows);
    share.title = share.disabled ? 'Needs at least one confirmed live row' : '';
  }

  function updateDevice() {
    deviceNote.hidden = !device;
    if (!device) return;
    const row = forestRows(device, emptyRef, { ...filters, split: 'none', view: 'held' })
      .find(r => r.source === 'live' && r.type === 'wall');
    const n = row?.n ?? 0;
    deviceNote.replaceChildren(textSpan('', 'Walls graded on this device'), textSpan('', `n = ${n}`),
      textSpan('', row && !row.collecting ? verdictWords(row) : 'collecting data'));
  }

  async function openEpisodes(row: ForestRow) {
    const request = ++selected;
    const f = { ...filters };
    const title = document.createElement('h3');
    title.append(textSpan('', row.label), ...(row.part ? [textSpan('', row.part)] : []), textSpan('', 'recent episodes'));
    const status = document.createElement('p');
    status.textContent = 'Loading episodes…';
    details.replaceChildren(title, status);
    details.hidden = false;
    try {
      const latest = live?.window.to_ms ?? Date.now();
      const days = Array.from({ length: 4 }, (_, i) => new Date(latest - i * DAY).toISOString().slice(0, 10));
      const history = (await Promise.all(days.map(day => loadEpisodes(day, fetch, episodeBase)))).flat();
      if (request !== selected) return;
      const scopeMatches = (r: EpisodeRow) => r.scope === null || r.scope === f.scope;
      const splitMatches = (r: EpisodeRow) => f.split === 'none' || row.part === null
        || row.part === (f.split === 'side' ? r.side : r.bucket);
      const recent = history.filter(r => r.id.startsWith('v2:') && !r.placebo && r.status === 'closed' && r.coin === f.coin
        && r.type === row.type && scopeMatches(r) && splitMatches(r)).sort((a, b) => b.close_ms - a.close_ms).slice(0, 12);
      status.textContent = recent.length ? '' : 'No matching episodes in the latest four UTC days.';
      const list = document.createElement('ul');
      for (const r of recent) {
        const item = document.createElement('li');
        item.append(textSpan('', fmtDay(r.close_ms)), textSpan('', fmtIst(r.close_ms)), textSpan('num', fullPrice(r.level)),
          textSpan('', r.label.replaceAll('_', ' ')));
        list.append(item);
      }
      if (recent.length) details.append(list);
    } catch {
      if (request === selected) status.textContent = 'Episodes are temporarily unavailable.';
    }
  }

  share.addEventListener('click', async () => {
    if (!live || !canShare(rows)) return;
    try {
      const blob = await shareCard(rows, { window: live.window, generated_ms: live.generated_ms });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'tape-reading-crypto-scorecard.png';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    } catch {
      note.textContent = 'Could not export the share card.';
    }
  });
  render();
  if (typeof ResizeObserver !== 'undefined') {
    let width = 0;
    new ResizeObserver(() => {
      const next = plot.clientWidth;
      if (next && next !== width) { width = next; if (ref || live) render(); }
    }).observe(plot);
  }
  return {
    setRef(value: Scorecard | null) { ref = value; refPending = false; render(); },
    setLive(value: Scorecard | null, base?: string) {
      if (base !== episodeBase) { selected++; details.hidden = true; }
      episodeBase = base;
      if (live !== value) { live = value; render(); }
    },
    setDevice(value: Scorecard | null) { device = value; updateDevice(); },
    setCoin(coin: Coin) {
      if (coin === filters.coin) return;
      filters.coin = coin;
      coins.querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.value === coin)));
      update();
    },
  };
}
