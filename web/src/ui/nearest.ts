import type { Store } from '../app/state';
import { fmtPx } from './rail/format';
import { labSummaryParts } from './labSummary';
import { gradeWords, levelName, levelState } from './map/levels';
import type { GradedLevel } from './map/renderer';
import { PHONE_QUERY } from './phone';

const MINUS = '−';

/** Up to `perSide` graded levels above and below `price`, each side nearest first. */
export function nearestLevels(levels: readonly GradedLevel[], price: number, perSide = 3) {
  if (!(price > 0)) return { above: [] as GradedLevel[], below: [] as GradedLevel[] };
  const byDistance = (a: GradedLevel, b: GradedLevel) => Math.abs(a.price - price) - Math.abs(b.price - price);
  return {
    above: levels.filter(l => l.price > price).sort(byDistance).slice(0, perSide),
    below: levels.filter(l => l.price <= price).sort(byDistance).slice(0, perSide),
  };
}

function span(cls: string, text: string): HTMLSpanElement {
  const s = document.createElement('span');
  s.className = cls;
  s.textContent = text;
  return s;
}

/**
 * The phone's top block: the Lab sentence, then the nearest levels (3 above, price, 3 below). The rows read top-down
 * by price, so the nearest above sits just over the price line. Each row is separate spans, never a joined string.
 */
export function mountNearest(store: Store): HTMLElement {
  const el = document.createElement('section');
  el.className = 'nearest';
  el.setAttribute('aria-label', 'Lab summary and nearest levels');
  const summary = document.createElement('p');
  summary.className = 'nearest-summary';
  const list = document.createElement('div');
  list.className = 'nearest-list';
  el.append(summary, list);

  function row(level: GradedLevel, price: number): HTMLElement {
    const r = document.createElement('div');
    r.className = `nearest-row ${levelState(level.grade)}`;
    const dist = (level.price / price - 1) * 100;
    r.append(
      span('name', levelName(level)),
      span('px num', fmtPx(level.coin, level.price)),
      span('pct num', `${dist >= 0 ? '+' : MINUS}${Math.abs(dist).toFixed(2)}%`),
      span('grade', gradeWords(level.grade)),
    );
    return r;
  }

  function draw() {
    const { remote, reference, coin, lastPx, gradedLevels } = store.get();
    const { before, strong, after } = labSummaryParts(remote?.scorecard ?? null, reference, coin);
    const bold = document.createElement('b');
    bold.textContent = strong;
    summary.replaceChildren(before, ...(strong ? [bold] : []), after);
    const { above, below } = nearestLevels(gradedLevels, lastPx);
    if (!above.length && !below.length) {
      list.replaceChildren(span('nearest-wait', 'Waiting for graded levels'));
      return;
    }
    const mid = document.createElement('div');
    mid.className = 'nearest-mid';
    mid.append(span('lbl', 'Price'), span('px num', fmtPx(coin, lastPx)));
    list.replaceChildren(...above.slice().reverse().map(l => row(l, lastPx)), mid, ...below.map(l => row(l, lastPx)));
  }

  // The block shows only on the phone layout; redrawing it every second while hidden or on desktop is wasted work.
  const query = typeof matchMedia === 'function' ? matchMedia(PHONE_QUERY) : null;
  const visible = () => !document.hidden && (query ? query.matches : true);
  let stale = false;
  const update = () => { if (visible()) { stale = false; draw(); } else stale = true; };
  for (const key of ['remote', 'reference', 'coin', 'lastPx', 'gradedLevels'] as const) store.on(key, update);
  query?.addEventListener('change', () => { if (stale || visible()) update(); });
  document.addEventListener('visibilitychange', () => { if (stale) update(); });
  draw();
  return el;
}
