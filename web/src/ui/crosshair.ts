/** The one crosshair time shared by the chart and every pane. Whoever is under the pointer publishes it. */
export type HoverSource = 'map' | 'pane';
export interface Hover { t: number; source: HoverSource }

export const HOVER_STROKE = 'rgb(232 234 237 / 0.35)';

let current: Hover | null = null;
const listeners = new Set<(h: Hover | null) => void>();

export function setHover(h: Hover | null): void {
  if (h === null ? current === null : current?.t === h.t && current.source === h.source) return;
  current = h;
  for (const fn of [...listeners]) fn(h);
}
export function onHover(fn: (h: Hover | null) => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
export const currentHover = (): Hover | null => current;

/** The dashed vertical line at CSS px `x`, from `top` to `bottom`. */
export function drawHoverLine(g: CanvasRenderingContext2D, x: number, top: number, bottom: number): void {
  const px = Math.round(x) + .5;
  g.save();
  g.strokeStyle = HOVER_STROKE; g.lineWidth = 1; g.setLineDash([3, 4]);
  g.beginPath(); g.moveTo(px, top); g.lineTo(px, bottom); g.stroke();
  g.restore();
}
