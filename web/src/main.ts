import { countDashboardLoad } from './analytics';
import '@fontsource/space-grotesk/400.css';
import '@fontsource/space-grotesk/500.css';
import '@fontsource/space-grotesk/700.css';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/500.css';
import './ui/styles.css';
import { VENUES, matchesScope, type MarketScope } from './config';
import { createStore } from './app/state';
import { detectHits } from './app/hits';
import { DATA_POLL_MS, freshWalletSnapshot, loadRemote, visibleLevels } from './data/remote';
import { DEPTH_HISTORY_MS, HeatHistory } from './data/heatHistory';
import { missingWindows, fetchBookMinutes, fetchSharedDepth, minuteWindows, alignDepth, archiveConfigured, ArchiveUnavailable, hasArchive } from './data/sharedDepth';
import { isGraderCoin, loadMarketCatalog, MARKET_REFRESH_MS, marketFor, rememberMarket, type MarketCatalog } from './data/markets';
import { binFor } from './book/grid';
import { candleSizeLabel, fetchVenueKlines, mergeUpdate } from './engine/candles';
import { REFERENCE_ORDER } from './engine/reference';
import { gradeFor } from './grade/gradeFor';
import { hourOfWeekProfile, utcHourOfWeek } from './session/clock';
import type { Candle, Coin, GridColumn, Level, Scorecard, VenueId } from './types';
import { mountDrawer } from './ui/drawer';
import { mountFooter } from './ui/footer';
import { mountMusic, mountMusicButton } from './ui/music';
import { WhalePin } from './ui/rail/whalePin';
import { mountChartControls } from './ui/map/controls';
import { mountBehaviour } from './ui/lab/behaviour';
import { mountLab } from './ui/lab/lab';
import { MapRenderer, type MapViewDetail } from './ui/map/renderer';
import { isLiqCoin, parseLiqMapCached, syntheticLiqMap } from './ui/map/liqmap';
import { showQueues } from './ui/rail/queueDialog';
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
bottomBar.append(drawer.el, mountFooter());
const audio = document.createElement('details');
audio.className = 'audio-menu';
audio.innerHTML = '<summary>Audio</summary><div class="audio-panel"></div>';
const music = mountMusic();
audio.querySelector('.audio-panel')!.append(top.el.querySelector('.sound')!, music);
top.el.querySelector('.lamps')!.after(mountMusicButton(music));
top.el.append(audio);
document.addEventListener('pointerdown', e => { if (!audio.contains(e.target as Node)) audio.open = false; });
audio.addEventListener('keydown', e => { if (e.key === 'Escape') audio.open = false; });
const nearPanel = document.createElement('details');
nearPanel.className = 'nearest-panel';
nearPanel.innerHTML = '<summary>Nearest levels</summary>';
nearPanel.append(nearest);
app.append(top.el, mapCell, panesCell, nearPanel, rail, phone.el, bottomBar);

const canvas = mapCell.querySelector<HTMLCanvasElement>('canvas')!;
canvas.setAttribute('aria-label', demoMode ? 'Demo liquidity heatmap with simulated orders and trades'
  : 'Live liquidity heatmap with candles, large trades, graded levels, and level hits');
const panes = mountPaneStack(panesCell, 2);
const cvd = mountCvdPanes(panes, { demo: demoMode });
const oiVenues = mountOiVenues(panes.tableHost, { demo: demoMode });
const positioning = mountPositioningPanes(panes, { demo: demoMode, onTotal: top.setLiveTotal, onHistory: oiVenues.restore });
phone.init();
const inspector = mountBehaviour(drawer.panel('lab'), store, demoMode, (id, at, venue) => {
  phone.open('replay');
  void research.replayAt(id, at, venue);
});
function inspectLevel(id?: string) {
  const level = store.get().gradedLevels.find(l => l.id === id);
  if (!level) return;
  phone.open('lab');
  inspector.pin(level);
}
app.addEventListener('level:inspect', e => inspectLevel((e as CustomEvent<string>).detail));
app.addEventListener('click', e => inspectLevel((e.target as Element).closest<HTMLElement>('[data-level-id]')?.dataset.levelId));
app.addEventListener('keydown', e => {
  const id = (e.target as HTMLElement).dataset.levelId;
  if (id && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); inspectLevel(id); }
});
mountBookLadder(ladderCell, store);
new TapeList(tapeCell, store, 'trades');
tapeCell.querySelector('.tlist')!.before(new WhalePin(store).el);
new TapeList(eventsCell, store, 'events');
const map = new MapRenderer(canvas, demoMode ? 'demo' : 'live');
const chart = mountChartControls(mapCell, map, demoMode, panes.root.querySelector<HTMLElement>('.axis-legend-host'));
canvas.addEventListener('map:zoom', chart.clearRangeSelection);
let scope: MarketScope = 'all';
const scopeBar = document.createElement('div');
scopeBar.className = 'scope-tools';
scopeBar.innerHTML = `<label>Live <select aria-label="Live heat, tape and ladder">
  <option value="all">Both</option><option value="spot">Spot</option><option value="perp">Perp</option>
  </select></label><span></span>`;
const scopeChoice = scopeBar.querySelector('select')!;
const contributors = scopeBar.querySelector('span')!;
if (!demoMode) mapCell.insertBefore(scopeBar, mapCell.querySelector('.map-plot'));
let archiveNote = '';
function showScope() {
  const archived = !map.followsLive();
  const names = VENUES.filter(v => matchesScope(v.id, scope)
    && store.get().statuses.some(s => s.id === v.id && s.state === 'up')).map(v => v.label);
  const note = scope !== 'all' ? 'Live only' : archiveNote || (archiveConfigured ? 'Loading depth history' : 'Local history');
  const market = marketFor(store.get().coin);
  for (const option of scopeChoice.options) {
    option.disabled = option.value !== 'all' && (archived ||
      (!!market && !VENUES.some(v => market.feeds[v.id] && v.kind === option.value)));
  }
  const label = note + ' · ' + (names.length ? names.length + (names.length === 1 ? ' live book' : ' live books') : 'Waiting for depth');
  if (label !== contributors.textContent) {
    contributors.textContent = label;
  }
  contributors.title = [archived ? 'Archive available in Both only' : note, ...names].join(' · ');
}
function reportArchive(loaded: boolean) {
  if (loaded) archiveNote = 'Shared depth';
  else if (!archiveNote) archiveNote = 'Local history';
  showScope();
}
scopeChoice.addEventListener('change', () => {
  resetArchive();
  scope = scopeChoice.value as MarketScope;
  worker?.postMessage({ kind: 'scope', scope } satisfies WorkerIn);
  store.set({ marketScope: scope, ladderVenue: 'all', ladder: null, tapePrints: [], tapeNotes: [], hits: [], sweeps: [], absorbs: [], walls: [] });
  map.resetDepth();
  map.setFeedAvailable(false);
  lastObservedDepth = null;
  gradeLevels();
  showScope();
  if (scope === 'all') loadDepth(store.get().coin, store.get().epoch);
});
scopeChoice.title = 'Filters heat, tape and ladder. Candle source, CVD, wallet overlays and recording stay independent.';
store.on('statuses', showScope);
let following = map.followsLive();
window.addEventListener('map:view', () => {
  if (following !== map.followsLive()) { following = map.followsLive(); showScope(); }
});
showScope();

// The candle size follows the view (range buttons, wheel zoom, the first short candles arriving).
window.addEventListener('map:view', () => {
  const size = candleSizeLabel(map.candleMs());
  if (size === candleSize) return;
  candleSize = size;
  if (demoMode) chart.setSource(`Demo · ${size} candles`);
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
ladderCell.addEventListener('click', event => {
  const cell = (event.target as Element).closest('button.cell');
  if (!cell) return;
  const price = Number(cell.closest<HTMLElement>('.lrow')?.dataset.px);
  const side = cell.classList.contains('ask') ? 'ask' : 'bid';
  const { coin, ladder, ladderVenue } = store.get();
  if (!Number.isFinite(price) || !ladder || ladder.venue !== ladderVenue) return;
  if (!demoMode) {
    worker?.postMessage({ kind: 'inspectQueue', coin, side, price } satisfies WorkerIn);
    return;
  }
  const index = Math.round((price - ladder.p0) / ladder.bin);
  const usd = ladder.orders?.[side === 'bid' ? 'bids' : 'asks'][index]?.top.map(([value]) => value);
  showQueues(coin, side, ladder.t, usd ? [{ venue: 'demo', price, usd }] : [], true);
});
let heatHistory = !demoMode && typeof indexedDB !== 'undefined' ? new HeatHistory() : null;
let lastObservedDepth: number | null = null;
let openedMarketAt = Date.now();
let catalog: MarketCatalog | null = null;

let walletLevelsFresh = false;
function tick() {
  const now = Date.now();
  // Retire expired clusters and the ladder even while fetches fail or keep returning the same bundle.
  if (!demoMode && walletLevelsFresh !== freshWalletSnapshot(store.get().remote?.levels, now)) gradeLevels();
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
  chart.setSource(candleVenue ? `${label} · ${candleSize} candles` : label);
}

function gradeLevels() {
  const { coin, remote, lastPx, walls, reference, device } = store.get();
  const snapshot = remote?.levels?.coins[coin];
  const px = lastPx || snapshot?.price || 0;
  walletLevelsFresh = freshWalletSnapshot(remote?.levels, Date.now());
  const levels = demoMode ? demoLevels : visibleLevels(snapshot?.levels ?? [], walletLevelsFresh);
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
    const levels = walletLevelsFresh ? remote?.levels : null;
    map.setLiqSupported(isLiqCoin(coin));
    map.setLiqMap(isLiqCoin(coin) ? parseLiqMapCached(levels?.coins[coin]?.map) : null,
      levels?.coins[coin]?.coverage?.share ?? null, levels?.snapshot_ms ?? null);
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

// Cancel obsolete backfills when the market or scope changes, even on a quick Both → Spot → Both.
let generation = 0;
let secondsReady = false, minutesStarted = false, loadingMinutes = false;
let viewStart: number | undefined;
let gapTimer: ReturnType<typeof setTimeout> | undefined;
function resetArchive() {
  clearTimeout(gapTimer);
  gapTimer = undefined;
  generation++;
  archiveNote = '';
  secondsReady = minutesStarted = loadingMinutes = false;
  viewStart = undefined;
}

async function restoreSharedDepth(after: number | null = null, cached: GridColumn[] = []) {
  const token = generation;
  const { coin, epoch } = store.get();
  if (!archiveConfigured || !hasArchive(coin)) return;
  const pages = missingWindows(Date.now(), after, cached);
  let pending: GridColumn[] = [];
  let painted = -Infinity;
  for (const range of pages) {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (token !== generation || scope !== 'all' || store.get().epoch !== epoch) return;
      try {
        const columns = await fetchSharedDepth(coin, range.after, range.until);
        if (token !== generation || scope !== 'all' || store.get().epoch !== epoch) return;
        if (columns.length) reportArchive(true);
        pending = columns.concat(pending);
        // Show the newest page immediately. Batch older pages that arrive close together.
        if (pending.length && (performance.now() - painted > 600 || range === pages.at(-1))) {
          map.restoreColumns(pending);
          pending = [];
          painted = performance.now();
        }
        break;
      } catch (error) {
        if (error instanceof ArchiveUnavailable) {
          if (token === generation && pending.length) map.restoreColumns(pending);
          return;
        }
        if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 4000));
      }
    }
  }
  if (pending.length && token === generation) map.restoreColumns(pending);
}

/** The 24 h 1-minute book layer: newest 6 h first, then older. A failed fetch only means no coarse layer. */
async function restoreBookMinutes(coin: Coin, epoch: number, after: number | null = null) {
  if (demoMode || !hasArchive(coin)) return;
  const token = generation;
  for (const range of minuteWindows(Date.now(), after)) {
    if (token !== generation || scope !== 'all' || store.get().epoch !== epoch) return;
    try {
      const columns = await fetchBookMinutes(coin, range.after, range.until);
      if (token !== generation || scope !== 'all' || store.get().epoch !== epoch) return;
      if (columns.length) reportArchive(true);
      map.restoreMinutes(columns);
    } catch { /* no coarse layer this round */ }
  }
}
// The minute layer is drawn only to the left of the first real second. Fetch it on the first
// pan/zoom that needs it, or immediately when the second archive is incomplete.
function ensureMinutes(refresh = false) {
  if (demoMode || !archiveConfigured || scope !== 'all' || loadingMinutes) return;
  if (!secondsReady && (viewStart === undefined || viewStart >= Date.now() - DEPTH_HISTORY_MS)) return;
  if (minutesStarted && !refresh) return;
  const first = map.firstSecond();
  if (!minutesStarted && first !== null && (viewStart === undefined || viewStart >= first)) return;
  const { coin, epoch } = store.get();
  const token = generation;
  minutesStarted = loadingMinutes = true;
  void restoreBookMinutes(coin, epoch, map.lastMinute()).finally(() => {
    if (generation === token) loadingMinutes = false;
  });
}
window.addEventListener('map:view', event => {
  const start = (event as CustomEvent<MapViewDetail>).detail.t0;
  if (start > 0) { viewStart = start; ensureMinutes(); }
});
setInterval(() => {
  if (document.visibilityState === 'hidden' || demoMode || scope !== 'all' || !archiveConfigured) return;
  // A newly listed market can appear in the browser one catalog refresh ahead of the collector.
  if (secondsReady && archiveNote === 'Local history') void restoreSharedDepth();
  ensureMinutes(true);
}, 300_000);

async function loadDepth(coin: Coin, request: number) {
  if (scope !== 'all') return;
  const token = generation;
  const current = () => token === generation && request === store.get().epoch;
  const local = Promise.resolve(heatHistory?.read(coin)).then(columns => {
    if (!current()) return [];
    const bin = binFor(coin);
    const cached = columns?.map(column => alignDepth(column, bin)).filter((c): c is GridColumn => !!c) ?? [];
    map.restoreColumns(cached);
    return cached;
  }).catch(() => { heatHistory = null; return []; });
  // A blocked IndexedDB open must never block the chart.
  const cached = await Promise.race([local, new Promise<GridColumn[]>(resolve => setTimeout(() => resolve([]), 100))]);
  if (!current()) return;
  await restoreSharedDepth(null, cached);
  if (!current()) return;
  reportArchive(false);
  secondsReady = true;
  ensureMinutes();
}

let minuteBars: Candle[] = [], shortBars: Candle[] = [];

function setCoin(next: Coin, replayDemo = false) {
  if (!replayDemo && next === store.get().coin && store.get().epoch) return;
  const market = catalog?.markets.find(item => item.coin === next);
  if (!isGraderCoin(next) && (!market || demoMode)) return;
  if (market) {
    rememberMarket(market);
    if (scope !== 'all' && !VENUES.some(v => market.feeds[v.id] && matchesScope(v.id, scope))) {
      scopeChoice.value = scope = 'all';
      store.set({ marketScope: scope });
    }
  }
  resetArchive();
  store.setCoin(next);
  showScope();
  cvd.setCoin(next);
  oiVenues.setCoin(next);
  positioning.setCoin(next, market);
  minuteBars = [];
  shortBars = [];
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
  chart.setSource(demoMode ? `Demo · ${candleSize} candles` : 'Connecting');
  gradeLevels();
  tick();
  if (demoMode) {
    void startDemo(next, request);
    return;
  }
  worker?.postMessage({ kind: 'setCoin', coin, ...(market ? { market } : {}) } satisfies WorkerIn);
  worker?.postMessage({ kind: 'scope', scope } satisfies WorkerIn);
  // The worker builds a new market with the ladder on 'all'; put the user's choice back.
  worker?.postMessage({ kind: 'ladderVenue', venue: store.get().ladderVenue } satisfies WorkerIn);
  loadDepth(coin, request);
  const candleFeed = REFERENCE_ORDER.find(v => !market || market.feeds[v]);
  if (!candleFeed) return;
  const wire = market?.feeds[candleFeed]?.wire ?? coin;
  void fetchVenueKlines(candleFeed, wire, '1h', 720).then(bars => {
    if (request !== store.get().epoch) return;
    profile = hourOfWeekProfile(bars.filter(k => k.t + 3_600_000 <= Date.now()));
    tick();
  }).catch(() => {});
}

async function refreshTotals() {
  const base = import.meta.env.VITE_OI_HISTORY_BASE;
  if (!base) return;
  try {
    const response = await fetch(`${base}/latest`, { signal: AbortSignal.timeout(8000) });
    if (response.ok) top.setTotals(await response.json());
  } catch {
    // Live chart totals continue independently. Old readings expire in the selector.
  } finally {
    setTimeout(() => void refreshTotals(), 60_000);
  }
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
  if (request !== store.get().epoch) return;
  const { demoFlow } = await import('./dev/demoFlow');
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
    if (history || current.t % 60_000 === 0) {
      const flow = demoFlow(available, active);
      cvd.simulate(flow);
      positioning.simulate(flow);
      oiVenues.simulate(flow);
    }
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
    if (request !== store.get().epoch) return;
    if (i + 1 < data.columns.length) run(++i);
    else setCoin(active, true);
  }, 1000);
}

function wireWorker() {
  worker = new Worker(new URL('./worker/engine.worker.ts', import.meta.url), { type: 'module' });
  if (document.visibilityState === 'hidden') worker.postMessage({ kind: 'visibility', hidden: true } satisfies WorkerIn);
  worker.onmessage = ({ data }: MessageEvent<WorkerOut>) => {
    const coin = store.get().coin;
    if (data.coin !== coin) return;
    // Reference candles, paired CVD lanes, recording and research run independently of the display filter.
    if (data.kind !== 'lanes' && data.kind !== 'candles' && data.kind !== 'algos' && (data.scope ?? 'all') !== scope) return;
    switch (data.kind) {
      case 'queue':
        if (data.venue === store.get().ladderVenue) showQueues(coin, data.side, data.t, data.rows);
        break;
      case 'column': {
        const previous = lastObservedDepth;
        lastObservedDepth = Math.max(previous ?? 0, data.col.t);
        map.pushColumn(data.col);
        if (scope !== 'all') break;
        void heatHistory?.save(coin, data.col).catch(() => { heatHistory = null; });
        // Bridge both dropped live columns and the seconds spent connecting after an initial archive load.
        if (previous === null) void restoreSharedDepth(openedMarketAt - 2000);
        else if (data.col.t - previous > 1000 && gapTimer === undefined && archiveConfigured) {
          // Include one missing second. Coalesce nearby gaps and let the server finish its capture.
          gapTimer = setTimeout(() => {
            gapTimer = undefined;
            if (scope === 'all') void restoreSharedDepth(previous);
          }, 3000);
        }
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
      case 'algos': store.pushAlgos(data.items); break;
      case 'candles': {
        candleVenue = data.venue;
        minuteBars = mergeUpdate(minuteBars, data.keep?.[0], data.candles);
        shortBars = mergeUpdate(shortBars, data.keep?.[1], data.short);
        map.setCandles(minuteBars, shortBars);
        if (!store.get().lastPx) chart.setQuote(coin, minuteBars.at(-1)?.c ?? null);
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
        map.setFeedAvailable(data.venues.some(v => v.state === 'up' && matchesScope(v.id, scope)));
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
  if (gradesChanged || levelsChanged || remote.sourceBase !== previous?.sourceBase) gradeLevels();
  tick();
  setTimeout(() => void refreshRemote(), DATA_POLL_MS);
}

if (!demoMode) {
  wireWorker();
  void refreshRemote();
  void refreshMarkets();
  void refreshTotals();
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
