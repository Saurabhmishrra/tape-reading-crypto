import { createServer } from 'node:http';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gzip as zip } from 'node:zlib';
import { VENUES } from '../config';
import { CvdSeries } from '../data/cvd';
import { DEPTH_HISTORY_MS } from '../data/heatHistory';
import { decodeSharedDepth, SHARED_DEPTH_COINS } from '../data/sharedDepth';
import type { GridColumn } from '../types';
import type { WorkerOut } from '../worker/protocol';
import { BookMinutes, restoreBookMinutesText } from './bookMinutes';
import { cvdPayload, restoreCvdText } from './cvdHistory';

type Market = typeof SHARED_DEPTH_COINS[number];
type Sample = { t: number; json: string };
const history = new Map<string, Sample[]>(SHARED_DEPTH_COINS.map(coin => [coin, []]));
const dir = process.env.DEPTH_DIR;
const gzip = promisify(zip);
const saveEveryMs = 30_000;
const configuredVenues = (process.env.DEPTH_VENUES ?? 'binance_perp,bybit_perp,okx_perp,hyperliquid_perp').split(',');
const minutes = new Map<string, BookMinutes>(SHARED_DEPTH_COINS.map(coin => [coin, new BookMinutes()]));
const cvd = new Map<string, CvdSeries>(SHARED_DEPTH_COINS.map(coin => [coin, new CvdSeries()]));
const laneKinds = VENUES.map(venue => venue.kind);
const archiveVenues = new Set(VENUES.filter(venue => configuredVenues.includes(venue.id)).map(venue => venue.id));
if (!archiveVenues.size || archiveVenues.size !== new Set(configuredVenues).size) throw new Error('Invalid depth venues');

function trim(samples: Sample[], now: number) {
  const first = samples.findIndex(row => row.t >= now - DEPTH_HISTORY_MS);
  if (first < 0) samples.length = 0;
  else if (first > 0) samples.splice(0, first);
}

function capture(samples: Sample[], col: GridColumn) {
  if (!col.archivedVenues || col.t <= (samples.at(-1)?.t ?? 0)) return;
  trim(samples, col.t);
  samples.push(snapshot(col));
}

function captureMinute(coin: string, col: GridColumn) {
  if (col.archivedVenues) minutes.get(coin)?.add(col);
}

function snapshot(col: GridColumn): Sample {
  // Heat values are USD per bin. Integer USD keeps the public payload compact.
  return { t: col.t, json: JSON.stringify([col.t, col.p0, col.archivedVenues,
    Array.from(col.bids, Math.round), Array.from(col.asks, Math.round)]) };
}

function publication(coin: string, after = -1, until = Infinity) {
  const samples = history.get(coin)!;
  trim(samples, Date.now());
  return `{"version":1,"market":"${coin}","columns":[${samples.filter(row => row.t > after && row.t <= until).map(row => row.json).join(',')}]}`;
}

async function restore(coin: Market, file = `${coin}.json`) {
  if (!dir) return;
  try {
    const saved = JSON.parse(await readFile(join(dir, file), 'utf8'));
    const samples = history.get(coin)!;
    const merged = new Map(samples.map(sample => [sample.t, sample]));
    for (const col of decodeSharedDepth(saved, coin, Date.now())) {
      if (!merged.has(col.t)) merged.set(col.t, snapshot(col));
    }
    history.set(coin, [...merged.values()].sort((a, b) => a.t - b.t));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`Unable to restore ${coin} history`, error);
  }
}

async function restoreCvd(coin: Market) {
  if (!dir) return;
  let text: string;
  try { text = await readFile(join(dir, `${coin}.cvd.json`), 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') console.log(`No saved ${coin} CVD file, starting empty`);
    else console.error(`Unable to read ${coin} CVD file`, error);
    return;
  }
  let reason = '';
  const series = restoreCvdText(text, coin, Date.now(), why => { reason = why; });
  if (series) { series.breakNext(); cvd.set(coin, series); }
  else console.error(`Ignoring saved ${coin} CVD file: ${reason}`);
}

async function restoreMinutes(coin: Market) {
  if (!dir) return;
  let text: string;
  try { text = await readFile(join(dir, `${coin}.1m.json`), 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') console.log(`No saved ${coin} minute file, starting empty`);
    else console.error(`Unable to read ${coin} minute file`, error);
    return;
  }
  let reason = '';
  const saved = restoreBookMinutesText(text, coin, Date.now(), why => { reason = why; });
  if (saved) { minutes.get(coin)!.restore(saved); console.log(`Restored ${saved.length} ${coin} minutes`); }
  else console.error(`Ignoring saved ${coin} minute file: ${reason}`);
}

let writing: Promise<unknown> | undefined;
function checkpoint() {
  if (!dir || writing) return writing;
  writing = Promise.all(SHARED_DEPTH_COINS.map(async coin => {
    const path = join(dir, `${coin}.json`);
    await writeFile(`${path}.tmp`, publication(coin));
    await rename(`${path}.tmp`, path);
    const cvdFile = join(dir, `${coin}.cvd.json`);
    await writeFile(`${cvdFile}.tmp`, cvdPayload(coin, cvd.get(coin)!));
    await rename(`${cvdFile}.tmp`, cvdFile);
    const minuteFile = join(dir, `${coin}.1m.json`);
    await writeFile(`${minuteFile}.tmp`, minutes.get(coin)!.payload(coin));
    await rename(`${minuteFile}.tmp`, minuteFile);
  })).catch(error => console.error('Unable to save depth history', error)).finally(() => { writing = undefined; });
  return writing;
}

if (dir) {
  await mkdir(dir, { recursive: true });
  await Promise.all(SHARED_DEPTH_COINS.map(coin => restore(coin)));
  await Promise.all(SHARED_DEPTH_COINS.map(coin => restoreCvd(coin)));
  await Promise.all(SHARED_DEPTH_COINS.map(coin => restoreMinutes(coin)));
}

// Host the same market engine that builds the browser heatmap. Only aggregated book columns are retained.
Object.assign(globalThis, { self: {
  postMessage(message: WorkerOut) {
    if (message.kind === 'column') {
      const samples = history.get(message.coin);
      if (samples) { capture(samples, message.col); captureMinute(message.coin, message.col); }
    } else if (message.kind === 'lanes') {
      cvd.get(message.coin)?.addLanes(message, laneKinds);
    }
  },
} });
const { Market: LiveMarket } = await import('../worker/engine.worker');
const markets = SHARED_DEPTH_COINS.map(coin => new LiveMarket(coin, Date.now, undefined, archiveVenues));
const tradeMarkets = SHARED_DEPTH_COINS.map(coin => new LiveMarket(coin, Date.now, undefined, undefined, 'trades'));
for (const market of [...markets, ...tradeMarkets]) market.start();

const server = createServer(async (req, res) => {
  const [path, query] = (req.url ?? '/').split('?', 2);
  const coin = path!.slice(1);
  const samples = history.get(coin);
  if (req.method !== 'GET' || !samples) { res.writeHead(404).end(); return; }
  const params = new URLSearchParams(query);
  const series = params.get('series');
  if (series !== null && series !== 'cvd' && series !== 'book1m') { res.writeHead(400).end(); return; }
  const requestedAfter = params.get('after');
  const after = requestedAfter === null ? -1 : Number(requestedAfter);
  const until = params.has('until') ? Number(params.get('until')) : Number.MAX_SAFE_INTEGER;
  if (!Number.isSafeInteger(after) || !Number.isSafeInteger(until) || until < after) { res.writeHead(400).end(); return; }
  const body = series === 'cvd' ? cvdPayload(coin, cvd.get(coin)!)
    : series === 'book1m' ? minutes.get(coin)!.payload(coin, after, until) : publication(coin, after, until);
  const headers: Record<string, string> = {
    'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3',
    'Vary': 'Accept-Encoding', 'X-Content-Type-Options': 'nosniff',
  };
  try {
    if (req.headers['accept-encoding']?.split(',').some(item => item.trim() === 'gzip')) {
      const bytes = await gzip(body, { level: 1 });
      res.writeHead(200, { ...headers, 'Content-Encoding': 'gzip' }).end(bytes);
    } else res.writeHead(200, headers).end(body);
  } catch (error) {
    console.error('Unable to encode depth history', error);
    res.writeHead(500).end();
  }
});
const port = Number(process.env.PORT || '8093');
server.listen(port, process.env.HOST || '127.0.0.1', () => console.log(`Depth history listening on port ${port} for ${[...archiveVenues].join(', ')}`));
const save = dir ? setInterval(checkpoint, saveEveryMs) : null;
process.on('SIGHUP', () => {
  void Promise.all(SHARED_DEPTH_COINS.map(coin => restore(coin, `${coin}.seed.json`))).then(checkpoint);
});

async function stop() {
  if (save) clearInterval(save);
  for (const market of [...markets, ...tradeMarkets]) market.close();
  server.close();
  await writing;
  await checkpoint();
  // Sockets and timers would keep the process alive, so docker would wait out its 10 s and kill it.
  process.exit(0);
}
process.once('SIGINT', () => void stop());
process.once('SIGTERM', () => void stop());
