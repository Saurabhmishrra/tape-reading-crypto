import { countDashboardLoad } from './analytics';
import '@fontsource/space-grotesk/400.css';
import '@fontsource/space-grotesk/500.css';
import '@fontsource/space-grotesk/700.css';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/500.css';
import './ui/styles.css';
import { VENUES } from './config';
import { createStore } from './app/state';
import { detectHits } from './app/hits';
import { DATA_POLL_MS, loadRemote } from './data/remote';
import { HeatHistory } from './data/heatHistory';
import { depthWindows, fetchBookMinutes, fetchSharedDepth, minuteWindows, SHARED_DEPTH_COINS } from './data/sharedDepth';
import { isGraderCoin, loadMarketCatalog, MARKET_REFRESH_MS, marketFor, rememberMarket, type MarketCatalog } from './data/markets';
import { binFor } from './book/grid';
import { candleSizeLabel, fetchVenueKlines } from './engine/candles';
import { REFERENCE_ORDER } from './engine/reference';
import { gradeFor } from './grade/gradeFor';
import { hourOfWeekProfile, utcHourOfWeek } from './session/clock';
import type { Coin, GridColumn, Level, Scorecard, VenueId } from './types';
import { mountDrawer } from './ui/drawer';
import { mountFooter } from './ui/footer';
import { mountMusic } from './ui/music';
import { mountChartControls } from './ui/map/controls';
import { mountLab } from './ui/lab/lab';
import { MapRenderer } from './ui/map/renderer';
import { isLiqCoin, parseLiqMapCached } from './ui/map/liqmap';
import { mountBookLadder } from './ui/rail/bookLadder';
import { TapeList } from './ui/rail/tapeList';
import { mountResearch } from './ui/research';
import { mountNearest } from './ui/nearest';
import { demoLadder } from './dev/demoLadder';
import { renderNotes } from './ui/notes';
import { mountPhone } from './ui/phone';
import { mountPaneStack } from './ui/panes/stack';
import { mountCvdPanes } from './ui/panes/cvdPanes';
import { mountPositioningPanes } from './ui/panes/positioningPanes';
import { mountOiVenues } from './ui/panes/oiVenues';
import { mountTopbar } from './ui/topbar';
import { FillSound } from './sound/fills';
import { mountVenues } from './ui/venues';
import type { WorkerIn, WorkerOut } from './worker/protocol';

countDashboardLoad();
const app = document.getElementById('app')!;
const params = new URLSearchParams(location.search);
const demoMode = params.get('demo') === '1';
const requestedCoin = params.get('coin')?.toUpperCase();
const store = createStore(requestedCoin === 'ETH' ? 'ETH' : 'BTC');
const fills = new FillSound();
const top = mountTopbar(store, { onCoin: setCoin, demo: demoMode, sound: fills });
const drawer = mountDrawer();
const lab = mountLab(drawer.panel('lab'), setCoin);
const venues = mountVenues(drawer.panel('venues'), store);
const research = mountResearch(drawer.panel('flow'), drawer.panel('replay'), drawer.panel('study'), demoMode,
  on => worker?.postMessage({ kind: 'record', on } satisfies WorkerIn));
drawer.el.addEventListener('research:change', event => research.show((event as CustomEvent<string>).detail));
// Under 900 px the drawer gives way to the nearest-levels block and the Panels select (the pane stack shows one pane).
const nearest = mountNearest(store);
const phone = mountPhone({ drawer, onShow: id => research.show(id) });
// Layout A grid cells.
const mapCell = document.createElement('section');
mapCell.className = 'map map-live';
mapCell.setAttribute('aria-label', 'Liquidity map');
mapCell.innerHTML = `<div class="map-plot"><canvas class="map-canvas" role="img"></canvas></div>`;
const panesCell = document.createElement('section');
panesCell.className = 'panes';
panesCell.setAttribute('aria-label', 'Flow panes');
const rail = document.createElement('aside');
rail.className = 'rail';
const ladderCell = document.createElement('section');
ladderCell.className = 'ladder';
ladderCell.setAttribute('aria-label', 'Book and levels');
const tapeCell = document.createElement('section');
tapeCell.className = 'tape';
tapeCell.setAttribute('aria-label', 'Tape');
const eventsCell = document.createElement('section');
eventsCell.className = 'events';
eventsCell.setAttribute('aria-label', 'Events');
rail.append(ladderCell, tapeCell, eventsCell);
const bottomBar = document.createElement('div');
bottomBar.className = 'bottom-bar';
bottomBar.append(drawer.el, mountMusic(), mountFooter());
app.append(top.el, nearest, mapCell, panesCell, rail, phone.el, bottomBar);

const canvas = mapCell.querySelector<HTMLCanvasElement>('canvas')!;
canvas.setAttribute('aria-label', demoMode ? 'Demo liquidity heatmap with simulated orders and trades'
  : 'Live liquidity heatmap with candles, large trades, graded levels, and level hits');
const panes = mountPaneStack(panesCell, 2);
const cvd = mountCvdPanes(panes, { demo: demoMode });
const oiVenues = mountOiVenues(panes.tableHost, { demo: demoMode });
const positioning = mountPositioningPanes(panes, { demo: demoMode });
phone.init();
mountBookLadder(ladderCell, store);
new TapeList(tapeCell, store, 'trades');
new TapeList(eventsCell, store, 'events');
const map = new MapRenderer(canvas, demoMode ? 'demo' : 'live');
const chart = mountChartControls(mapCell, map, demoMode, panes.root.querySelector<HTMLElement>('.axis-legend-host'));
canvas.addEventListener('map:zoom', chart.clearRangeSelection);
// The candle size follows the view (range buttons, wheel zoom, the first short candles arriving).
window.addEventListener('map:view', () => {
  const size = candleSizeLabel(map.candleMs());
  if (size === candleSize) return;
  candleSize = size;
  if (demoMode) chart.setSource(`Demo · ${size}`);
  else showSource(null);
});
store.on('hits', hits => map.setHits(hits));
store.on('sweeps', sweeps => map.setSweeps(sweeps, store.get().coin));
document.addEventListener('visibilitychange', () => {
  const hidden = document.visibilityState === 'hidden';
  map.setPaused(hidden);
  worker?.postMessage({ kind: 'visibility', hidden } satisfies WorkerIn);
  if (!hidden && !demoMode) { restoreSharedDepth(lastObservedDepth); void cvd.refresh(); }
});

let demoLevels: Level[] = [];
let demoLive: Scorecard | null = null;
let demoTimer: ReturnType<typeof setInterval> | undefined;
let profile: number[] | null = null;
let worker: Worker | null = null;
let heatHistory = !demoMode && typeof indexedDB !== 'undefined' ? new HeatHistory() : null;
let lastObservedDepth: number | null = null;
let openedMarketAt = Date.now();
let catalog: MarketCatalog | null = null;

function tick() {
  const now = Date.now();
  top.tick(now, profile?.[utcHourOfWeek(now)] ?? null);
}

/** The map's source label: the store's reference venue (else the venue that last quoted), plus what the candles are. */
let quotedBy: VenueId | null = null;
let candleVenue: VenueId | null = null;
let candleSize = candleSizeLabel(60_000); // what the chart draws now: 5s, 15s or 1m by the view's span
function showSource(quoted: VenueId | null) {
  if (quoted) quotedBy = quoted;
  const id = candleVenue ?? store.get().referenceVenue ?? quotedBy;
  if (!id) return;
  const label = VENUES.find(v => v.id === id)?.label ?? id;
  chart.setSource(candleVenue ? `${label} · ${candleSize}` : label);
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
  const graderPrice = remote?.levels?.coins[coin]?.price;
  const price = graderPrice || marketFor(coin)?.price || 0;
  map.setLevels(graded, price);
  if (!demoMode) {
    const levels = remote?.levels;
    map.setLiqSupported(isLiqCoin(coin));
    map.setLiqMap(isLiqCoin(coin) ? parseLiqMapCached(levels?.coins[coin]?.map) : null,
      levels?.coins[coin]?.coverage?.share ?? null, levels?.generated_ms ?? null);
  }
  if (!demoMode && price > 0 && !lastPx && !candleVenue) {
    chart.setQuote(coin, price);
    chart.setSource(graderPrice ? 'Grader snapshot' : 'Market snapshot');
  }
});
store.on('ladderVenue', venue => {
  worker?.postMessage({ kind: 'ladderVenue', venue } satisfies WorkerIn);
  // The demo's book is synthetic and the same for every venue: answer for the selected one.
  const { ladder } = store.get();
  if (demoMode && ladder) store.set({ ladder: { ...ladder, venue } });
});

async function restoreSharedDepth(after: number | null = null) {
  const { coin, epoch } = store.get();
  if (!SHARED_DEPTH_COINS.some(market => market === coin)) return;
  for (const range of depthWindows(Date.now(), after)) {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (store.get().epoch !== epoch) return;
      try {
        const columns = await fetchSharedDepth(coin, range.after, range.until);
        if (store.get().epoch !== epoch) return;
        map.restoreColumns(columns);
        break;
      } catch {
        if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 4000));
      }
    }
  }
}

/** The 24 h 1-minute book layer: newest 6 h first, then older. A failed fetch only means no coarse layer. */
async function restoreBookMinutes(coin: Coin, epoch: number, after: number | null = null) {
  if (demoMode || !SHARED_DEPTH_COINS.some(market => market === coin)) return;
  for (const range of minuteWindows(Date.now(), after)) {
    if (store.get().epoch !== epoch) return;
    try {
      const columns = await fetchBookMinutes(coin, range.after, range.until);
      if (store.get().epoch !== epoch) return;
      map.restoreMinutes(columns);
    } catch { /* no coarse layer this round */ }
  }
}
setInterval(() => {
  if (demoMode || document.visibilityState === 'hidden') return;
  const { coin, epoch } = store.get();
  void restoreBookMinutes(coin, epoch, map.lastMinute());
}, 300_000);

function setCoin(next: Coin) {
  if (next === store.get().coin && store.get().epoch) return;
  const market = catalog?.markets.find(item => item.coin === next);
  if (!isGraderCoin(next) && (!market || demoMode)) return;
  if (market) rememberMarket(market);
  store.setCoin(next);
  cvd.setCoin(next);
  positioning.setCoin(next, market);
  oiVenues.setCoin(next);
  if (market && store.get().ladderVenue !== 'all' && !market.feeds[store.get().ladderVenue as VenueId]) {
    store.set({ ladderVenue: 'all' });
  }
  quotedBy = null;
  candleVenue = null;
  const coin = next, request = store.get().epoch;
  top.setCoin(coin);
  lab.setCoin(coin);
  lab.setDevice(null);
  demoLive = null;
  demoLevels = [];
  profile = null;
  map.reset(binFor(coin));
  lastObservedDepth = null;
  openedMarketAt = Date.now();
  venues.reset();
  research.setCoin(coin);
  chart.setQuote(coin, null);
  chart.setSource(demoMode ? `Demo · ${candleSize}` : 'Connecting');
  gradeLevels();
  tick();
  if (demoMode) {
    void startDemo(next, request);
    return;
  }
  worker?.postMessage({ kind: 'setCoin', coin, ...(market ? { market } : {}) } satisfies WorkerIn);
  // The worker builds a new market with the ladder on 'all'; put the user's choice back.
  worker?.postMessage({ kind: 'ladderVenue', venue: store.get().ladderVenue } satisfies WorkerIn);
  void restoreSharedDepth().then(() => restoreBookMinutes(coin, request));
  void Promise.resolve(heatHistory?.read(coin)).then(columns => {
    if (request !== store.get().epoch) return;
    map.restoreColumns(columns?.filter(column => column.bin === binFor(coin)) ?? []);
  }).catch(() => { heatHistory = null; });
  const candleFeed = REFERENCE_ORDER.find(v => !market || market.feeds[v]);
  if (!candleFeed) return;
  const wire = market?.feeds[candleFeed]?.wire ?? coin;
  void fetchVenueKlines(candleFeed, wire, '1h', 720).then(bars => {
    if (request !== store.get().epoch) return;
    profile = hourOfWeekProfile(bars.filter(k => k.t + 3_600_000 <= Date.now()));
    tick();
  }).catch(() => {});
}

async function refreshMarkets() {
  try {
    const next = await loadMarketCatalog();
    if (!catalog || next.generated_ms >= catalog.generated_ms) {
      catalog = next;
      top.setMarkets(next);
      if (requestedCoin && !isGraderCoin(requestedCoin) && store.get().epoch === 1) setCoin(requestedCoin);
    }
  } catch {
    // Keep the last published universe during a temporary outage. BTC and ETH are available at startup.
  }
  setTimeout(() => void refreshMarkets(), MARKET_REFRESH_MS);
}

/** The demo's book as a ladder snapshot: the synthetic column's cells (USD) binned onto the $10 / $0.5 ladder grid. */
async function startDemo(active: Coin, request: number) {
  clearInterval(demoTimer);
  const { synthetic, SYNTH_LIVE_START, demoLiveScorecard } = await import('./dev/synthetic');
  const { syntheticLiqMap } = await import('./ui/map/liqmap');
  if (request !== store.get().epoch) return;
  const data = synthetic(1);
  const scale = active === 'ETH' ? .035 : 1;
  const candles = data.candles.map(c => ({ ...c, o: c.o * scale, h: c.h * scale, l: c.l * scale, c: c.c * scale }));
  const prints = data.prints.map(t => ({ ...t, coin: active, px: t.px * scale }));
  const liqs = data.liqs.map(l => ({ ...l, coin: active, px: l.px * scale }));
  demoLevels = data.levels.map(l => ({ ...l, coin: active, price: l.price * scale,
    lo: l.lo * scale, hi: l.hi * scale, far: l.far === null ? null : l.far * scale }));
  map.setLiqSupported(true);
  map.setLiqMap(syntheticLiqMap(candles[Math.floor(SYNTH_LIVE_START / 12)]?.c ?? candles.at(-1)?.c ?? 97_000, active === 'ETH' ? 2 : 25), 0.23, null);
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
    chart.setQuote(active, lastPx || null);
    map.setPrice(lastPx);
    map.setCandles(available);
    const since = history ? 0 : column(index - 1).t;
    const inRange = (event: { t: number }) => event.t > since && event.t <= current.t;
    const printsNow = prints.filter(inRange);
    store.pushTape(printsNow);
    map.addPrints(printsNow);
    map.addLiqs(liqs.filter(inRange));
    store.set({ ladder: demoLadder(current, lastPx, active, store.get().ladderVenue) });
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
      case 'column': {
        const previous = lastObservedDepth;
        lastObservedDepth = Math.max(previous ?? 0, data.col.t);
        map.pushColumn(data.col);
        void heatHistory?.save(coin, data.col).catch(() => { heatHistory = null; });
        // Bridge both dropped live columns and the seconds spent connecting after an initial archive load.
        if (previous === null || data.col.t - previous > 5000) restoreSharedDepth(previous ?? openedMarketAt - 2000);
        break;
      }
      case 'gap': break; // A new depth observation can identify and backfill the missing interval.
      case 'tick':
        store.set({ lastPx: data.px });
        chart.setQuote(coin, data.px);
        showSource(data.venue);
        map.setPrice(data.px);
        gradeLevels();
        break;
      case 'candles': {
        candleVenue = data.venue;
        map.setCandles(data.candles, data.short);
        if (!store.get().lastPx) chart.setQuote(coin, data.candles.at(-1)?.c ?? null);
        showSource(null);
        break;
      }
      case 'prints': {
        map.addPrints(data.items);
        const { gradedLevels, hits } = store.get();
        store.pushHits(detectHits(data.items, gradedLevels, coin, hits));
        break;
      }
      case 'tape': store.pushTape(data.items); fills.onTrades(data.items); break;
      case 'sweeps': {
        store.pushSweeps(data.items);
        fills.onSweeps(data.items);
        const { gradedLevels, hits } = store.get();
        store.pushHits(detectHits(data.items, gradedLevels, coin, hits));
        break;
      }
      case 'lanes': cvd.ingest(data.coin, data); break;
      case 'pace': store.set({ pace: data }); break;
      case 'ladder': store.set({ ladder: data }); break;
      case 'liqs': map.addLiqs(data.items); break;
      case 'absorb': store.pushAbsorbs(data.items); break;
      case 'status': {
        store.set({ statuses: data.venues, referenceVenue: data.reference });
        showSource(data.reference);
        map.setFeedAvailable(data.venues.some(v => v.state === 'up'));
        break;
      }
      case 'flow':
        research.update(data);
        oiVenues.update(data.coin, data.context);
        positioning.update(data.coin, data.context);
        break;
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
  if (gradesChanged || remote.sourceBase !== previous?.sourceBase) lab.setLive(remote.scorecard, remote.sourceBase);
  if (levelsChanged) {
    worker?.postMessage({ kind: 'levels', levels: remote.levels?.coins[store.get().coin]?.levels ?? [] } satisfies WorkerIn);
  }
  if (gradesChanged || levelsChanged) gradeLevels();
  tick();
  setTimeout(() => void refreshRemote(), DATA_POLL_MS);
}

if (!demoMode) {
  wireWorker();
  void refreshRemote();
  void refreshMarkets();
}
setCoin(store.get().coin);
setInterval(tick, 1000);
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
