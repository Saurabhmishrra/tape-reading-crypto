import type { Trade } from '../../types';
import type { View } from './renderer';
import { PALETTE } from './palette';

type Size = { w: number; h: number };
const PAN = 48; // CSS pixels of horizontal travel before rebasing
const EDGE = 16; // outer radius is at most 13.5 CSS pixels
type Edges = { first: number; last: number; left: Trade[]; right: Trade[] };

function bitmapSize(p: Size, dpr: number) {
  return { width: Math.ceil(p.w * dpr) + 2 * Math.ceil(PAN * dpr), height: Math.ceil(p.h * dpr) };
}

// The padded raster includes dots just outside the time window. Direct painting always checks time.
export function paintPrints(g: CanvasRenderingContext2D, prints: Trade[], v: View, p: Size,
  start = 0, edges?: Edges): void {
  const { t0, t1, p0, p1 } = v;
  for (let i = start; i < prints.length; i++) {
    const t = prints[i]!;
    if (!edges && (t.t < t0 || t.t > t1)) continue;
    const x = (t.t - t0) / (t1 - t0) * p.w;
    if (x < -PAN || x > p.w + PAN) continue;
    const y = (p1 - t.px) / (p1 - p0) * p.h;
    if (y < -20 || y > p.h + 20) continue;
    if (edges) {
      if (t.t < edges.first) edges.first = t.t;
      if (t.t > edges.last) edges.last = t.t;
      // A dot can touch the edge strip when its centre is up to one radius farther in.
      if (x < PAN + 2 * EDGE) edges.left.push(t);
      if (x > p.w - PAN - 2 * EDGE) edges.right.push(t);
    }
    const r = Math.min(12, 2 + Math.sqrt(t.usd) / 320);
    g.globalAlpha = 1; g.fillStyle = PALETTE.ink;
    g.beginPath(); g.arc(x, y, r + 1.5, 0, Math.PI * 2); g.fill();
    g.globalAlpha = 0.9; g.fillStyle = t.side === 'buy' ? PALETTE.buy : PALETTE.sell;
    g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill();
  }
}

/** Append in arrival order. The renderer discards the layer when it prunes or resets the trade array. */
export class PrintLayer {
  private readonly canvas = document.createElement('canvas');
  private readonly ctx = this.canvas.getContext('2d');
  private key = '';
  private origin!: View;
  private count = 0;
  private edges!: Edges;

  static fits(count: number, p: Size, dpr: number) {
    const { width, height } = bitmapSize(p, dpr);
    return count >= 512 && p.w > 2 * (PAN + 2 * EDGE) && width * height <= 4_000_000;
  }

  draw(g: CanvasRenderingContext2D, prints: Trade[], v: View, p: Size, dpr: number) {
    const ctx = this.ctx;
    if (!ctx) return paintPrints(g, prints, v, p);
    const span = v.t1 - v.t0;
    const key = [p.w, p.h, dpr, span, v.p0, v.p1].join('|');
    const pad = Math.ceil(PAN * dpr);
    let shift = this.origin ? (this.origin.t0 - v.t0) / span * p.w : 0;
    if (key !== this.key || Math.abs(shift) > PAN) {
      const { width, height } = bitmapSize(p, dpr);
      if (this.canvas.width !== width) this.canvas.width = width;
      if (this.canvas.height !== height) this.canvas.height = height;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, width, height);
      ctx.setTransform(dpr, 0, 0, dpr, pad, 0);
      this.key = key;
      this.origin = { ...v };
      this.count = 0;
      shift = 0;
      this.edges = { first: Infinity, last: -Infinity, left: [], right: [] };
    }
    if (prints.length > this.count) {
      paintPrints(ctx, prints, this.origin, p, this.count, this.edges);
      this.count = prints.length;
    }
    // Crossing a timestamp can only affect the outer radius at that edge. Clip on physical pixel
    // boundaries to keep the edge pass and the cached interior disjoint, even on fractional DPR.
    const edge = Math.ceil(EDGE * dpr);
    const right = Math.ceil(p.w * dpr);
    const lo = this.edges.first < v.t0 ? edge : 0;
    const hi = this.edges.last > v.t1 ? right - edge : right;
    g.save();
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.beginPath(); g.rect(lo, 0, hi - lo, this.canvas.height); g.clip();
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = 'low';
    g.globalAlpha = 1;
    g.drawImage(this.canvas, shift * dpr - pad, 0);
    g.restore();
    if (lo) this.drawEdge(g, this.edges.left, v, p, dpr, 0, lo);
    if (hi < right) this.drawEdge(g, this.edges.right, v, p, dpr, hi, right - hi);
  }

  private drawEdge(g: CanvasRenderingContext2D, trades: Trade[], v: View, p: Size, dpr: number, x: number, w: number) {
    g.save();
    g.beginPath(); g.rect(x / dpr, 0, w / dpr, p.h); g.clip();
    paintPrints(g, trades, v, p);
    g.restore();
  }
}
