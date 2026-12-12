import { fmtDay, fmtPts } from '../../util/format';
import { FONT_NUM, FONT_UI, PALETTE } from '../map/palette';
import { MIN_N } from '../../grade/gradeFor';
import { verdictWords as words, xRange, type ForestRow } from './forest';

export const CARD_W = 1200;
export const CARD_H = 627;
/** Card geometry as a pure function so the layout can be tested: rows never reach the explainer line. */
export function shareLayout(n: number) {
  const rows = Math.min(n, 6);
  const top = 190;
  const explainerY = CARD_H - 74;
  const rh = Math.min(48, (explainerY - 30 - top) / Math.max(1, rows));
  const colD = 700, colV = 770, vFont = 15;
  const longest = 'n=1000  held 100 pts less often than random'.length;
  return { rows, top, rh, explainerY, lastBottom: top + rows * rh, colD, colV, rightEdge: colV + longest * vFont * 0.6 };
}
export const CREDIT = 'Designed and specified by @Saurabhmishrra · built with Claude.';

/** 1200x627 PNG of the live, confirmed rows. Drawn straight onto a 2D canvas (webfonts in SVG-as-image are unreliable). */
type CardMeta = { window: { from_ms: number; to_ms: number }; generated_ms: number };

export function shareCard(rows: ForestRow[], meta: CardMeta): Promise<Blob> {
  return exportCard(rows, meta, 'live');
}

export function shareReferenceCard(rows: ForestRow[], meta: CardMeta): Promise<Blob> {
  return exportCard(rows, meta, 'ref');
}

async function exportCard(rows: ForestRow[], meta: CardMeta, source: ForestRow['source']): Promise<Blob> {
  const live = rows.filter(r => r.source === source && r.confirmed && !r.collecting && r.d != null).slice(0, 6);
  if (document.fonts) await Promise.all([
    document.fonts.load(`700 34px ${FONT_UI}`), document.fonts.load(`500 20px ${FONT_UI}`),
    document.fonts.load(`400 16px ${FONT_NUM}`), document.fonts.load(`500 18px ${FONT_NUM}`),
  ]);
  const cv = document.createElement('canvas');
  cv.width = CARD_W;
  cv.height = CARD_H;
  const g = cv.getContext('2d')!;
  g.fillStyle = PALETTE.ink; g.fillRect(0, 0, CARD_W, CARD_H);
  const ramp = g.createLinearGradient(0, 0, CARD_W, 0);
  ramp.addColorStop(0, PALETTE.rule2); ramp.addColorStop(1, PALETTE.text);
  g.fillStyle = ramp; g.fillRect(0, 0, CARD_W, 6);
  g.textBaseline = 'alphabetic';
  g.fillStyle = PALETTE.text; g.font = `700 34px ${FONT_UI}`; g.fillText('Tape reading', 48, 72);
  g.fillStyle = PALETTE.muted; g.font = `400 20px ${FONT_UI}`;
  const range = `${fmtDay(meta.window.from_ms)} to ${fmtDay(meta.window.to_ms)}`;
  const subtitle = source === 'ref' ? `Historical reference sample · ${range}` : `Held vs random · ${range}`;
  g.fillText(subtitle, 48, 104);

  const L = shareLayout(live.length);
  const x0 = 360, x1 = 680, labelX = 48, top = L.top, rh = L.rh;
  const R = xRange(live);
  const sx = (pts: number) => x0 + ((pts + R) / (2 * R)) * (x1 - x0);
  g.strokeStyle = PALETTE.text; g.lineWidth = 1.5;
  g.beginPath(); g.moveTo(sx(0), top - 28); g.lineTo(sx(0), top + live.length * rh); g.stroke();
  g.fillStyle = PALETTE.text; g.textAlign = 'center'; g.font = `500 16px ${FONT_UI}`;
  g.fillText('no better than random', sx(0), top - 40);
  g.textAlign = 'left';
  if (!live.length) {
    g.fillStyle = PALETTE.muted; g.font = `400 20px ${FONT_UI}`; g.fillText('No confirmed rows in this sample.', 48, top + 20);
  }
  live.forEach((r, i) => {
    const cy = top + i * rh + rh / 2;
    const col = source === 'ref' ? PALETTE.muted : r.verdict === 'beats' ? PALETTE.holds : r.verdict === 'worse' ? PALETTE.breaks : PALETTE.muted;
    g.fillStyle = PALETTE.text; g.font = `500 20px ${FONT_UI}`;
    const room = x0 - labelX - 16;
    g.fillText(r.label, labelX, cy + 7, room);
    if (r.part) {
      const used = Math.min(room, g.measureText(r.label).width) + 10;
      g.fillStyle = PALETTE.muted; g.font = `400 18px ${FONT_UI}`;
      g.fillText(r.part, labelX + used, cy + 7, Math.max(10, room - used));
      g.fillStyle = PALETTE.text; g.font = `500 20px ${FONT_UI}`;
    }
    if (r.ci) {
      g.strokeStyle = col; g.lineWidth = 3;
      g.beginPath(); g.moveTo(sx(r.ci[0] * 100), cy); g.lineTo(sx(r.ci[1] * 100), cy); g.stroke();
    }
    g.fillStyle = col; g.beginPath(); g.arc(sx(r.d! * 100), cy, 8, 0, Math.PI * 2); g.fill();
    g.fillStyle = PALETTE.text; g.font = `500 18px ${FONT_NUM}`;
    g.fillText(`${fmtPts(r.d!)}`, L.colD, cy + 6);
    g.fillStyle = PALETTE.muted; g.font = `400 15px ${FONT_NUM}`;
    g.fillText(`n=${r.n}`, L.colV, cy + 6);
    g.fillText(words(r), L.colV + g.measureText(`n=${r.n}`).width + 14, cy + 6);
  });
  g.fillStyle = PALETTE.muted; g.font = `400 16px ${FONT_UI}`;
  g.fillText(`Each row: real levels vs 3 random placebo levels at the same distance. Rows need n ≥ ${MIN_N}. A lead, not proof.`, 48, CARD_H - 74);
  g.fillText('Market data, not trade advice.', 48, CARD_H - 46);
  g.fillText(CREDIT, 48, CARD_H - 22);
  return new Promise((res, rej) => cv.toBlob((b) => (b ? res(b) : rej(new Error('canvas export failed'))), 'image/png'));
}
