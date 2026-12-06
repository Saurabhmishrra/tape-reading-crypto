import '@fontsource/space-grotesk/400.css';
import '@fontsource/space-grotesk/500.css';
import '@fontsource/space-grotesk/700.css';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/500.css';
import './ui/styles.css';
import { STALE_AFTER_MIN, VENUES } from './config';
import { createStore } from './app/state';
import { detectHits } from './app/hits';
import { REFERENCE_ORDER } from './engine/reference';
import { DATA_POLL_MS, gradeUpdatedAt, loadRemote, offlineLabel } from './data/remote';
import { fetchKlines } from './engine/candles';
import { gradeFor } from './grade/gradeFor';
import { hourOfWeekProfile, sessionLabel, utcHourOfWeek } from './session/clock';
import type { Coin, GridColumn, Level, Scorecard } from './types';
import { mountDrawer } from './ui/drawer';
import { mountFooter } from './ui/footer';
import { showLevels } from './ui/ladder';
import { mountChartControls } from './ui/map/controls';
import { mountLab } from './ui/lab/lab';
import { MapRenderer } from './ui/map/renderer';
import { mountMarket } from './ui/market';
import { mountResearch } from './ui/research';
import { renderNotes } from './ui/notes';
import { mountTopbar } from './ui/topbar';
import { mountVenues } from './ui/venues';
import { fmtIst } from './util/format';
import type { DepthQuote, WorkerIn, WorkerOut } from './worker/protocol';

const app = document.getElementById('app')!;
const params = new URLSearchParams(location.search);
const demoMode = params.get('demo') === '1';
const store = createStore(params.get('coin') === 'ETH' ? 'ETH' : 'BTC');
const top = mountTopbar(setCoin);
const drawer = mountDrawer();
const market = mountMarket();
const lab = mountLab(drawer.panel('lab'), setCoin);
const venues = mountVenues(drawer.panel('venues'));
const research = mountResearch(drawer.panel('flow'), drawer.panel('replay'), drawer.panel('study'), demoMode,
  on => worker?.postMessage({ kind: 'record', on } satisfies WorkerIn));
drawer.el.addEventListener('research:change', event => research.show((event as CustomEvent<string>).detail));
const stage = document.createElement('main');
stage.className = 'stage';
stage.innerHTML = `
  <section class="map map-live" aria-label="Liquidity map">
    <div class="map-controls"></div>
    <div class="map-surface"><canvas class="map-canvas" role="img"></canvas></div>
  </section>`;
stage.append(market.el);
app.append(top.el, stage, drawer.el, mountFooter());
top.el.querySelector('.research-link')!.addEventListener('click', () => {
  drawer.select('lab');
  drawer.el.querySelector<HTMLButtonElement>('#tab-lab')!.focus({ preventScroll: true });
  drawer.el.scrollIntoView({ block: 'start' });
});

const canvas = stage.querySelector<HTMLCanvasElement>('canvas')!;
canvas.setAttribute('aria-label', demoMode ? 'Demo liquidity heatmap with simulated orders and trades'
  : 'Live liquidity heatmap with candles, large trades, graded levels, and aggregate depth by price');
const map = new MapRenderer(canvas, demoMode ? 'demo' : 'live');
const chart = mountChartControls(stage, map, demoMode);
canvas.addEventListener('map:zoom', chart.clearRangeSelection);
document.addEventListener('visibilitychange', () => {
  map.setPaused(document.visibilityState === 'hidden');
  worker?.postMessage({ kind: 'visibility', hidden: document.visibilityState === 'hidden' } satisfies WorkerIn);
});

let demoLevels: Level[] = [];
let demoLive: Scorecard | null = null;
let demoTimer: ReturnType<typeof setInterval> | undefined;
let profile: number[] | null = null;
let worker: Worker | null = null;

function tick() {
  const { remote } = store.get(), now = Date.now(), ratio = profile?.[utcHourOfWeek(now)];
  top.setClock(ratio != null ? `${fmtIst(now)} · ${sessionLabel(ratio)} · ${ratio.toFixed(2)}×` : fmtIst(now));
  if (demoMode) top.setAge('demo data', 'offline');
  else if (!remote || remote.state === 'offline') top.setAge(offlineLabel(remote ? gradeUpdatedAt(remote) : null, now), 'offline');
  else {
    const updatedAt = gradeUpdatedAt(remote);
    if (updatedAt === null) return;
    const age = Math.max(0, Math.floor((now - updatedAt) / 60_000));
    const label = age === 0 ? 'Grades just updated' : `Grades · ${age} min old`;
    top.setAge(label, now - updatedAt > STALE_AFTER_MIN * 60_000 || remote.state === 'stale' ? 'stale' : 'live');
  }
}

function gradeLevels() {
  const { coin, remote, lastPx, walls, reference, device } = store.get();
  const snapshot = remote?.levels?.coins[coin];
  const px = lastPx || snapshot?.price || 0;
  const levels = demoMode ? demoLevels : snapshot?.levels ?? [];
  const mapWalls: Level[] = [];
  for (const wall of walls) {
    const side = wall.side === 'bid' ? 'support' : 'resistance';
    const price = wall.side === 'bid' ? wall.hi : wall.lo;
    if (Date.now() - wall.firstSeen < 300_000 || !px || Math.abs(price - px) < px * .0015) continue;
    mapWalls.push({ id: wall.id, coin, type: 'wall', scope: null, side, price, lo: wall.lo, hi: wall.hi,
      far: null, usd: wall.usd, name: VENUES.find(v => v.id === wall.venue)?.label ?? null, source: wall.venue });
  }
  const graded = [...levels, ...mapWalls].map(level => ({
    ...level, grade: gradeFor(level, demoMode ? demoLive : remote?.scorecard ?? null, reference, device),
  }));
  store.set({ gradedLevels: graded });
}

store.on('gradedLevels', graded => {
  const { coin, remote, lastPx } = store.get();
  const snapshot = remote?.levels?.coins[coin];
  map.setLevels(graded);
  showLevels(market.levels, graded, lastPx || snapshot?.price || 0, demoMode ? null : snapshot?.coverage.share ?? null);
});
store.on('ladderVenue', venue => worker?.postMessage({ kind: 'ladderVenue', venue } satisfies WorkerIn));

function setCoin(next: Coin) {
  if (next === store.get().coin && store.get().epoch) return;
  store.setCoin(next);
  const coin = next, request = store.get().epoch;
  top.setCoin(coin);
  lab.setCoin(coin);
  lab.setDevice(null);
  demoLive = null;
  demoLevels = [];
  profile = null;
  map.reset();
  market.reset();
  venues.reset();
  research.setCoin(coin);
  chart.setQuote(coin, null, demoMode ? 'Demo' : 'Connecting');
  top.setBookCount(0, demoMode);
  VENUES.forEach(v => top.setLamp(v.id, 'off'));
  gradeLevels();
  tick();
  if (demoMode) {
    void startDemo(next, request);
    return;
  }
  worker?.postMessage({ kind: 'setCoin', coin } satisfies WorkerIn);
  // The worker builds a new market with the ladder on 'all'; put the user's choice back.
  worker?.postMessage({ kind: 'ladderVenue', venue: store.get().ladderVenue } satisfies WorkerIn);
  void fetchKlines(next, '1h', 720).then(bars => {
    if (request !== store.get().epoch) return;
    profile = hourOfWeekProfile(bars.filter(k => k.t + 3_600_000 <= Date.now()));
    tick();
  }).catch(() => {});
}

async function startDemo(active: Coin, request: number) {
  clearInterval(demoTimer);
  const { synthetic, SYNTH_LIVE_START, demoLiveScorecard } = await import('./dev/synthetic');
  if (request !== store.get().epoch) return;
  const data = synthetic(1);
  const scale = active === 'ETH' ? .035 : 1;
  const candles = data.candles.map(c => ({ ...c, o: c.o * scale, h: c.h * scale, l: c.l * scale, c: c.c * scale }));
  const prints = data.prints.map(t => ({ ...t, coin: active, px: t.px * scale }));
  const liqs = data.liqs.map(l => ({ ...l, coin: active, px: l.px * scale }));
  demoLevels = data.levels.map(l => ({ ...l, coin: active, price: l.price * scale,
    lo: l.lo * scale, hi: l.hi * scale, far: l.far === null ? null : l.far * scale }));
  const card = demoLiveScorecard();
  demoLive = { ...card, rows: card.rows.map(r => ({ ...r, coin: active })) };
  const column = (i: number): GridColumn => {
    const c = data.columns[i]!;
    return { ...c, p0: c.p0 * scale, bin: c.bin * scale };
  };
  const run = (index: number, history = false) => {
    const current = column(index);
    const available = candles.filter(c => c.t <= current.t);
    const lastPx = available.at(-1)?.c ?? 0;
    store.set({ lastPx });
    chart.setQuote(active, lastPx || null, 'Demo · 1m candles');
    map.setPrice(lastPx);
    map.setCandles(available);
    const since = history ? 0 : column(index - 1).t;
    const inRange = (event: { t: number }) => event.t > since && event.t <= current.t;
    const printsNow = prints.filter(inRange);
    market.addTrades(printsNow);
    market.addLargeTrades(printsNow);
    map.addPrints(printsNow);
    map.addLiqs(liqs.filter(inRange));
    const price = lastPx;
    const depth: DepthQuote = { venue: 'binance_perp', t: current.t, bids: [], asks: [] };
    for (const side of ['bids', 'asks'] as const) {
      const cells = current[side];
      const indices = [...cells.keys()].filter(i => cells[i]! > 0)
        .sort((a, b) => side === 'bids' ? b - a : a - b).slice(0, 9);
      depth[side] = indices.map(i => {
        const px = current.p0 + i * current.bin;
        return [px, cells[i]! / px];
      }).filter(([px]) => side === 'bids' ? px! < price : px! > price) as DepthQuote['bids'];
    }
    market.setDepth([depth]);
    if (history) for (let i = 0; i < index; i++) map.pushColumn(column(i));
    map.pushColumn(current);
    gradeLevels();
  };
  let i = SYNTH_LIVE_START - 1;
  run(i, true);
  demoTimer = setInterval(() => {
    if (i + 1 < data.columns.length) run(++i);
  }, 1000);
}

function wireWorker() {
  worker = new Worker(new URL('./worker/engine.worker.ts', import.meta.url), { type: 'module' });
  if (document.visibilityState === 'hidden') worker.postMessage({ kind: 'visibility', hidden: true } satisfies WorkerIn);
  worker.onmessage = ({ data }: MessageEvent<WorkerOut>) => {
    const coin = store.get().coin;
    if (data.coin !== coin) return;
    switch (data.kind) {
      case 'column': map.pushColumn(data.col); break;
      case 'gap': break; // The strip's fixed cadence leaves the missing interval blank.
      case 'tick':
        store.set({ lastPx: data.px });
        const label = VENUES.find(v => v.id === data.venue)?.label ?? data.venue;
        chart.setQuote(coin, data.px, REFERENCE_ORDER.includes(data.venue) ? `${label} · 1m` : label);
        map.setPrice(data.px);
        gradeLevels();
        break;
      case 'candles': map.setCandles(data.candles); break;
      case 'prints': {
        map.addPrints(data.items); market.addLargeTrades(data.items);
        const { gradedLevels, hits } = store.get();
        store.pushHits(detectHits(data.items, gradedLevels, coin, hits));
        break;
      }
      case 'tape': market.addTrades(data.items); store.pushTape(data.items); break;
      case 'sweeps': {
        store.pushSweeps(data.items);
        const { gradedLevels, hits } = store.get();
        store.pushHits(detectHits(data.items, gradedLevels, coin, hits));
        break;
      }
      case 'lanes': store.set({ lanes: data }); break;
      case 'pace': store.set({ pace: data }); break;
      case 'ladder': store.set({ ladder: data }); break;
      case 'liqs': map.addLiqs(data.items); break;
      case 'absorb': store.pushAbsorbs(data.items); break;
      case 'depth': market.setDepth(data.quotes); break;
      case 'status': {
        store.set({ statuses: data.venues, referenceVenue: data.reference });
        const ready = data.venues.filter(v => v.state === 'up').length;
        map.setFeedAvailable(ready > 0);
        top.setBookCount(ready);
        for (const item of data.venues) top.setLamp(item.id, item.state === 'up' ? 'ok' : item.state === 'gap' ? 'warn' : 'off');
        break;
      }
      case 'flow': research.update(data); break;
      case 'quality': venues.setRows(data.rows); break;
      case 'walls': store.set({ walls: data.walls }); gradeLevels(); break;
      case 'device': store.set({ device: data.scorecard }); lab.setDevice(data.scorecard); gradeLevels(); break;
    }
  };
}

async function refreshRemote() {
  const previous = store.get().remote;
  const remote = await loadRemote(fetch, Date.now(), previous);
  store.set({ remote });
  const gradesChanged = remote.scorecard?.generated_ms !== previous?.scorecard?.generated_ms;
  const levelsChanged = remote.levels?.generated_ms !== previous?.levels?.generated_ms;
  if (gradesChanged) lab.setLive(remote.scorecard);
  if (levelsChanged) {
    worker?.postMessage({ kind: 'levels', levels: remote.levels?.coins[store.get().coin].levels ?? [] } satisfies WorkerIn);
  }
  if (gradesChanged || levelsChanged) gradeLevels();
  tick();
  setTimeout(() => void refreshRemote(), DATA_POLL_MS);
}

if (!demoMode) {
  wireWorker();
  void refreshRemote();
}
setCoin(store.get().coin);
setInterval(tick, 15_000);
renderNotes(drawer.panel('notes'), null);
void fetch(`${import.meta.env.BASE_URL}reference.json`, { signal: AbortSignal.timeout(8000) })
  .then(response => {
    if (!response.ok) throw new Error('Reference unavailable');
    return response.json() as Promise<Scorecard>;
  }).then(card => {
    store.set({ reference: card });
    lab.setRef(card);
    renderNotes(drawer.panel('notes'), card);
    gradeLevels();
  }).catch(() => {
    lab.setRef(null);
    renderNotes(drawer.panel('notes'), null, true);
  });
