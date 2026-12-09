import { FONT_NUM, PALETTE } from '../map/palette';
import { istHover, istLabel, timeStepMs } from '../map/renderer';
import type { MapViewDetail } from '../map/renderer';

const MIN = 60_000;
const GRID_PX = 120; // the chart's own time-grid spacing target, so labels sit under its grid lines
const LABEL_W = 44; // room one "23:05" label needs, in CSS px
const LABEL_W_SEC = 62; // room one "23:05:10" label needs

/**
 * The one time axis shared by the chart and the panes: IST tick labels on the map's clock (`v`), a thin tick above
 * each, and the crosshair time as a tag when `hoverT` is set. `reserveLeft` keeps the left end clear for the legend
 * when it has moved into this row.
 */
export function drawTimeAxis(
  g: CanvasRenderingContext2D, v: MapViewDetail, w: number, h: number, hoverT: number | null, reserveLeft = 0,
): void {
  g.clearRect(0, 0, w, h);
  g.fillStyle = PALETTE.ink;
  g.fillRect(0, 0, w, h);
  g.strokeStyle = PALETTE.rule2;
  g.lineWidth = 1;
  g.beginPath();
  g.moveTo(0, .5); g.lineTo(w, .5);
  g.stroke();
  const span = v.t1 - v.t0;
  if (span <= 0 || v.plotWidth <= 0) return;
  const x = (t: number) => v.plotLeft + (t - v.t0) / span * v.plotWidth;
  const step = timeStepMs(span, v.plotWidth, GRID_PX);
  const labelW = step < MIN ? LABEL_W_SEC : LABEL_W;
  g.font = `400 11px ${FONT_NUM}`;
  g.textBaseline = 'middle';
  g.textAlign = 'center';
  // Tick times are whole IST steps: IST is UTC+5:30, so shift to local time before rounding.
  const ist = 330 * MIN;
  for (let t = Math.ceil((v.t0 + ist) / step) * step - ist; t <= v.t1; t += step) {
    const px = Math.round(x(t)) + .5;
    if (px - labelW / 2 < Math.max(v.plotLeft, reserveLeft) || px + labelW / 2 > v.plotLeft + v.plotWidth) continue;
    g.strokeStyle = PALETTE.rule2;
    g.beginPath(); g.moveTo(px, 0); g.lineTo(px, 4); g.stroke();
    g.fillStyle = PALETTE.muted;
    g.fillText(istLabel(t, step), px, h / 2 + 2);
  }
  if (hoverT !== null && hoverT >= v.t0 && hoverT <= v.t1) {
    const px = x(hoverT);
    g.fillStyle = PALETTE.text;
    const hoverText = istHover(hoverT, span);
    const half = hoverText.length > 5 ? 36 : 30;
    g.fillRect(px - half, 2, half * 2, h - 4);
    g.fillStyle = PALETTE.ink;
    g.fillText(hoverText, px, h / 2 + 1);
  }
  g.textAlign = 'left';
}
