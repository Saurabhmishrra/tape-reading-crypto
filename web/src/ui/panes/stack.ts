import type { MapViewDetail } from '../map/renderer';
import { currentHover, onHover, setHover } from '../crosshair';
import { PHONE_QUERY } from '../phone';
import { drawTimeAxis } from './timeAxis';

export interface PaneSlot { el: HTMLElement; canvas: HTMLCanvasElement; title: HTMLElement }
export interface PaneStack {
  root: HTMLElement; slots: PaneSlot[]; axis: HTMLCanvasElement;
  /** Below the time axis: a snapshot block off the time clock; hidden on the phone. */
  tableHost: HTMLElement;
  view(): MapViewDetail | null;
}

export const AXIS_HEIGHT = 22;
const PHONE_PANES = 1;

/**
 * Builds the stack in `cell` with `count` equal panes and a 22 px time axis; tracks `map:view`. Each slot gets the
 * map's plot edges as CSS variables (`--plot-left`, `--plot-width`, `--gutter`, in px) so every pane's plot lines up
 * with the chart's. On the phone only the first slot (the combined CVD) exists; they change in place (and `root` fires
 * `panes:change`) when the layout crosses the breakpoint.
 */
export function mountPaneStack(cell: HTMLElement, count: number): PaneStack {
  const root = document.createElement('div');
  root.className = 'panes-stack';
  const axisRow = document.createElement('div');
  axisRow.className = 'panes-axis';
  const legendHost = document.createElement('div');
  legendHost.className = 'axis-legend-host';
  const axis = document.createElement('canvas');
  axis.className = 'panes-axis-canvas';
  axis.setAttribute('aria-hidden', 'true');
  axisRow.append(axis, legendHost);
  const tableHost = document.createElement('div');
  tableHost.className = 'panes-table';
  root.append(axisRow, tableHost);
  cell.append(root);

  const slots: PaneSlot[] = [];
  let latest: MapViewDetail | null = null;
  let frame = 0;

  const phoneQuery = typeof matchMedia === 'function' ? matchMedia(PHONE_QUERY) : null;
  const wanted = () => phoneQuery?.matches ? Math.min(count, PHONE_PANES) : count;
  const cellWidth = () => cell.getBoundingClientRect().width || cell.clientWidth;

  function place() {
    const v = latest;
    if (!v) return;
    const gutter = Math.max(0, cellWidth() - v.plotLeft - v.plotWidth);
    for (const slot of slots) {
      slot.el.style.setProperty('--plot-left', `${v.plotLeft}px`);
      slot.el.style.setProperty('--plot-width', `${v.plotWidth}px`);
      slot.el.style.setProperty('--gutter', `${gutter}px`);
    }
  }

  /** Pointer over a pane or the axis publishes the shared crosshair time; none on the phone. */
  function bindHover(el: HTMLCanvasElement) {
    el.addEventListener('pointermove', e => {
      const v = latest;
      if (!v || phoneQuery?.matches) return;
      const x = e.clientX - el.getBoundingClientRect().left;
      if (x < v.plotLeft || x > v.plotLeft + v.plotWidth) { setHover(null); return; }
      setHover({ t: v.t0 + (x - v.plotLeft) / v.plotWidth * (v.t1 - v.t0), source: 'pane' });
    });
    el.addEventListener('pointerleave', () => setHover(null));
  }

  function sync() {
    const n = wanted();
    let changed = false;
    while (slots.length < n) {
      const el = document.createElement('section');
      el.className = 'pane';
      const title = document.createElement('div');
      title.className = 'pane-title';
      const canvas = document.createElement('canvas');
      canvas.className = 'pane-canvas';
      el.append(canvas, title);
      bindHover(canvas);
      root.insertBefore(el, axisRow);
      slots.push({ el, canvas, title });
      changed = true;
    }
    while (slots.length > n) { slots.pop()!.el.remove(); changed = true; }
    root.style.setProperty('--pane-count', String(slots.length));
    root.dataset.panes = String(slots.length);
    tableHost.hidden = !!phoneQuery?.matches;
    if (changed) { place(); root.dispatchEvent(new CustomEvent('panes:change')); }
  }

  function paint() {
    frame = 0;
    const w = Math.max(1, Math.round(cellWidth())), h = AXIS_HEIGHT;
    const dpr = window.devicePixelRatio || 1;
    if (axis.width !== Math.round(w * dpr) || axis.height !== Math.round(h * dpr)) {
      axis.width = Math.round(w * dpr);
      axis.height = Math.round(h * dpr);
    }
    const g = axis.getContext('2d');
    if (!g || !latest) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    const reserve = legendHost.childElementCount ? legendHost.offsetWidth + 14 : 0;
    drawTimeAxis(g, latest, w, h, phoneQuery?.matches ? null : currentHover()?.t ?? null, reserve);
  }
  const schedule = () => {
    if (frame) return;
    frame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(paint) : (paint(), 0);
  };

  const onView = (e: Event) => { latest = (e as CustomEvent<MapViewDetail>).detail; place(); schedule(); };
  window.addEventListener('map:view', onView);
  phoneQuery?.addEventListener('change', sync);
  if (typeof ResizeObserver !== 'undefined') {
    const observer = new ResizeObserver(() => {
      place(); schedule();
      // A height-only resize while the view is paused sends no map:view; tell the panes to repaint.
      root.dispatchEvent(new CustomEvent('panes:change'));
    });
    observer.observe(cell);
    observer.observe(legendHost);
  }
  onHover(schedule);
  bindHover(axis);

  sync();
  return { root, slots, axis, tableHost, view: () => latest };
}
