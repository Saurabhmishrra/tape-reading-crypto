import type { Level } from '../types';
import { fmtUsd } from '../util/format';
import { levelStyle, TYPE_NAME } from './map/levels';
import type { GradedLevel } from './map/renderer';

export const fullPrice = (value: number) => value.toLocaleString('en-US', {
  minimumFractionDigits: 1, maximumFractionDigits: 2,
});

export function ladderRows<T extends Level>(levels: T[], price: number) {
  return levels.map(level => ({ ...level, distBps: (level.price - price) / price * 10_000 }))
    .sort((a, b) => Math.abs(a.distBps) - Math.abs(b.distBps));
}

export function showLevels(root: HTMLElement, levels: GradedLevel[], price: number, coverage: number | null, perSide = 5) {
  root.replaceChildren();
  if (!(price > 0) || !levels.length) {
    const label = document.createElement('p');
    label.className = 'market-placeholder';
    label.textContent = 'Waiting for graded levels';
    root.append(label);
    return;
  }
  if (coverage !== null) {
    const label = document.createElement('p');
    label.className = 'coverage';
    label.textContent = `Map covers ${Math.round(coverage * 100)}% of Hyperliquid ${levels[0]!.coin} open interest`;
    root.append(label);
  }
  const rows = ladderRows(levels, price);
  const above = rows.filter(level => level.distBps > 0).slice(0, perSide).reverse();
  const below = rows.filter(level => level.distBps <= 0).slice(0, perSide);
  function row(level: typeof rows[number]) {
    const el = document.createElement('div');
    el.className = 'level-quote';
    const style = levelStyle(level.grade);
    const name = document.createElement('strong');
    name.textContent = level.name ?? TYPE_NAME[level.type] ?? level.type;
    const tag = document.createElement('span');
    tag.textContent = style.tag;
    tag.style.color = level.grade.state === 'random' ? 'var(--muted)' : style.color;
    const px = document.createElement('span');
    px.className = 'num';
    px.textContent = fullPrice(level.price);
    const distance = document.createElement('span');
    distance.className = 'num';
    distance.textContent = `${level.distBps >= 0 ? '+' : '−'}${Math.abs(level.distBps).toFixed(1)} bps`;
    if (level.usd !== null) name.title = fmtUsd(level.usd);
    el.append(name, px, tag, distance);
    return el;
  }
  const midpoint = document.createElement('div');
  midpoint.className = 'level-midpoint num';
  midpoint.textContent = fullPrice(price);
  root.append(...above.map(row), midpoint, ...below.map(row));
}
