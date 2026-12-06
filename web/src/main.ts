import '@fontsource/space-grotesk/400.css';
import '@fontsource/space-grotesk/500.css';
import '@fontsource/space-grotesk/700.css';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/500.css';
import './ui/styles.css';
import { mountDrawer } from './ui/drawer';
import { mountFooter } from './ui/footer';
import { mountTopbar } from './ui/topbar';
import { fmtIst } from './util/format';
import { demoLiveScorecard, synthetic, SYNTH_LIVE_START } from './dev/synthetic';
import { gradeFor } from './grade/gradeFor';
import { MapRenderer } from './ui/map/renderer';
import { mountLab } from './ui/lab/lab';
import { renderNotes } from './ui/notes';
import type { Scorecard } from './types';

const app = document.getElementById('app')!;
const top = mountTopbar(() => { /* coin wiring arrives with the data tasks */ });
const drawer = mountDrawer();

const main = document.createElement('main');
main.className = 'stage';
main.innerHTML = `
  <section class="map map-live" aria-label="Liquidity map">
    <canvas class="map-canvas" role="img" aria-label="Demo liquidity heatmap with simulated orders, candles, large trades and levels"></canvas>
  </section>
  <aside class="ladder" aria-label="Level ladder">
    <h2 class="ladder-title">Levels</h2>
    <p class="placeholder">Nearest levels above and below price, with their grade, list here.</p>
  </aside>`;

app.append(top.el, main, drawer.el, mountFooter());

const tick = () => top.setClock(fmtIst(Date.now()));
tick();
setInterval(tick, 15_000);

// Demo data until live feeds are wired (Task 15): history up front, then one new column a second.
const demo = new MapRenderer(main.querySelector<HTMLCanvasElement>('.map-canvas')!, 'demo');
const data = synthetic(1);
const stream = (n: number) => {
  const tEnd = data.columns[n - 1]!.t;
  demo.setCandles(data.candles.filter((c) => c.t <= tEnd));
};
demo.setCandles(data.candles.filter((c) => c.t <= data.columns[SYNTH_LIVE_START - 1]!.t));
for (const c of data.columns.slice(0, SYNTH_LIVE_START)) demo.pushColumn(c);
const tHist = data.columns[SYNTH_LIVE_START - 1]!.t;
demo.addPrints(data.prints.filter((p) => p.t <= tHist));
demo.addLiqs(data.liqs.filter((l) => l.t <= tHist));
const lab = mountLab(drawer.panel('lab'));
renderNotes(drawer.panel('notes'), null);
let ref: Scorecard | null = null;
const grade = () => demo.setLevels(data.levels.map((l) => ({ ...l, grade: gradeFor(l, demoLiveScorecard(), ref) })));
grade();
fetch(`${import.meta.env.BASE_URL}reference.json`).then((r) => r.json()).then((j: Scorecard) => { ref = j; grade(); lab.setRef(j); renderNotes(drawer.panel('notes'), j); }).catch(() => { /* offline: levels stay collecting */ });
let next = SYNTH_LIVE_START;
setInterval(() => {
  if (next >= data.columns.length) return;
  const c = data.columns[next++]!;
  demo.addPrints(data.prints.filter((p) => p.t >= c.t - 5000 && p.t < c.t));
  demo.addLiqs(data.liqs.filter((l) => l.t >= c.t - 5000 && l.t < c.t));
  stream(next);
  demo.pushColumn(c);
}, 1000);
