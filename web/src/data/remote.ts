import { readBehaviour, readCoverage, type BehaviourRow, type OrderCoverage } from './behaviour';
import { DATA_BASE, LEVEL_TYPES, STALE_AFTER_MIN } from '../config';
import type { EpisodeRow, Level, LevelsFile, Meta, Scorecard } from '../types';

export type RemoteData = {
  levels: LevelsFile | null;
  scorecard: Scorecard | null;
  meta: Meta | null;
  state: 'ok' | 'stale' | 'offline';
  bundled?: boolean;
  behaviour?: BehaviourRow[];
  orderCoverage?: Record<string, OrderCoverage>;
  sourceBase?: string;
};

const baseUrl = import.meta.env.VITE_DATA_BASE || DATA_BASE;
const liveBaseUrl = import.meta.env.VITE_LIVE_GRADER_BASE as string | undefined;
const requestedPollMs = Number(import.meta.env.VITE_DATA_POLL_MS);
export const DATA_POLL_MS = Number.isFinite(requestedPollMs) && requestedPollMs > 0 ? requestedPollMs : (liveBaseUrl ? 15_000 : 60_000);

export function gradeUpdatedAt({ levels, scorecard, meta }: Pick<RemoteData, 'levels' | 'scorecard' | 'meta'>) {
  if (!levels || !scorecard || !meta) return null;
  const oldest = Math.min(levels.generated_ms, scorecard.generated_ms);
  return oldest >= meta.run_started_ms ? meta.run_ended_ms : oldest;
}

/** Wall and chart levels have separate lifetimes from the wallet snapshot. */
export function freshWalletSnapshot(levels: LevelsFile | null | undefined, now: number): boolean {
  if (!levels || !Number.isFinite(levels.snapshot_ms)) return false;
  const age = now - levels.snapshot_ms;
  return age >= 0 && age <= STALE_AFTER_MIN * 60_000;
}

const walletTypes = new Set<Level['type']>(['liq_cluster', 'stop_cluster', 'forced_flow', 'tp_cluster']);
export function visibleLevels(levels: Level[], fresh: boolean): Level[] {
  return fresh ? levels : levels.filter(l => !walletTypes.has(l.type));
}

/** Keeps only well-formed levels: finite price, lo <= price <= hi, and a known type. */
export function validateLevels(rows: unknown): Level[] {
  if (!Array.isArray(rows)) return [];
  return rows.filter((r): r is Level => {
    if (!r || typeof r !== 'object') return false;
    const { price, lo, hi, type, side, coin } = r as Record<string, unknown>;
    if (typeof price !== 'number' || typeof lo !== 'number' || typeof hi !== 'number') return false;
    if (![price, lo, hi].every(Number.isFinite) || lo > hi || price < lo || price > hi) return false;
    return LEVEL_TYPES.includes(type as Level['type']) && (side === 'support' || side === 'resistance')
      && (coin === 'BTC' || coin === 'ETH');
  });
}

/** Offline label that still says how old the data it kept is. */
export function offlineLabel(updatedAt: number | null, now: number) {
  if (updatedAt === null) return 'Grader offline';
  return `Grader offline, data ${Math.max(0, Math.floor((now - updatedAt) / 60_000))} min old`;
}

export async function loadRemote(fetchFn = fetch, now = Date.now(), previous?: RemoteData, base = baseUrl,
  liveBase = liveBaseUrl): Promise<RemoteData> {
  if (!liveBase || liveBase === base) return readRemote(fetchFn, now, previous, base, true);
  const live = await readRemote(fetchFn, now, previous, liveBase, false);
  if (live.state === 'ok' && now - (live.meta!.watermark_ms + 60_000) <= 2 * 60_000) return live;
  const backup = await readRemote(fetchFn, now, live.state === 'offline' ? previous : live, base, true);
  return backup.state === 'offline' && live.state !== 'offline' ? live : backup;
}

async function readRemote(fetchFn: typeof fetch, now: number, previous: RemoteData | undefined,
  base: string, allowLegacy: boolean): Promise<RemoteData> {
  try {
    const url = base.replace(/\/$/, '');
    const request = (name: string) => fetchFn(`${url}/${name}.json`, { cache: 'no-cache', signal: AbortSignal.timeout(8000) });
    const read = async (name: string) => {
      const response = await request(name);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.json();
    };
    const response = await request('bundle');
    let levels, scorecard, meta;
    let behaviour: BehaviourRow[] | undefined, orderCoverage: Record<string, OrderCoverage> | undefined;
    const bundled = response.ok;
    if (bundled) {
      const bundle = await response.json();
      if (bundle?.version !== 1 || !Number.isFinite(bundle.run_ms) || bundle.run_ms !== bundle.meta?.run_started_ms) {
        throw new Error('Invalid grader publication');
      }
      ({ levels, scorecard, meta } = bundle);
      behaviour = readBehaviour(bundle.behaviour);
      orderCoverage = readCoverage(bundle.order_coverage);
    } else {
      if (!allowLegacy || response.status !== 404 || previous?.bundled) throw new Error(`Grader HTTP ${response.status}`);
      [levels, scorecard, meta] = await Promise.all([read('levels_latest'), read('scorecard'), read('meta')]);
    }
    if (levels?.version !== 1 || !levels.coins || !Number.isFinite(levels.generated_ms) || !['BTC', 'ETH'].every(coin =>
      Array.isArray(levels.coins[coin]?.levels) && Number.isFinite(levels.coins[coin]?.price) && levels.coins[coin]?.coverage)
      || scorecard?.version !== 1 || scorecard.source !== 'grader' || !Array.isArray(scorecard.rows)
      || !scorecard.window || !Number.isFinite(scorecard.generated_ms)
      || !Number.isFinite(meta?.run_started_ms) || !Number.isFinite(meta?.run_ended_ms) || meta?.version !== 1
      || scorecard.generated_ms !== meta.run_started_ms || levels.generated_ms < meta.run_started_ms
      || levels.generated_ms > meta.run_ended_ms || meta.run_ended_ms > now + 60_000
      || !Number.isFinite(meta.watermark_ms) || meta.watermark_ms + 60_000 > meta.run_ended_ms
      || previous?.meta && (meta.run_ended_ms < previous.meta.run_ended_ms || meta.watermark_ms < previous.meta.watermark_ms)) {
      throw new Error('Invalid grader bundle');
    }
    scorecard.rows = scorecard.rows.filter((r: unknown) => r !== null && typeof r === 'object' && !Array.isArray(r));
    // Older publications predate purging. Keep their estimates visible while the first complete bundle is deployed.
    if (!bundled) scorecard.rows = scorecard.rows.map((row: Scorecard['rows'][number]) =>
      row.confirmed ? { ...row, exploratory: true, confirmed: false } : row);
    for (const coin of ['BTC', 'ETH'] as const) levels.coins[coin].levels = validateLevels(levels.coins[coin].levels);
    const updatedAt = gradeUpdatedAt({ levels, scorecard, meta })!;
    const latestClosed = (meta.watermark_ms || 0) + 60_000;
    const state = now - Math.min(updatedAt, latestClosed) > STALE_AFTER_MIN * 60_000 ? 'stale' : 'ok';
    return { levels, scorecard, meta, state, bundled, sourceBase: base, behaviour, orderCoverage };
  } catch {
    return { behaviour: previous?.behaviour, orderCoverage: previous?.orderCoverage, levels: previous?.levels ?? null, scorecard: previous?.scorecard ?? null,
      meta: previous?.meta ?? null, state: 'offline', bundled: previous?.bundled, sourceBase: previous?.sourceBase };
  }
}

export async function loadEpisodes(day: string, fetchFn = fetch, base = baseUrl): Promise<EpisodeRow[]> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('Invalid episode day');
  const response = await fetchFn(`${base.replace(/\/$/, '')}/episodes/${day}.jsonl.gz`, {
    signal: AbortSignal.timeout(8000),
  });
  if (response.status === 404) return [];
  if (!response.ok) throw new Error(`Episodes HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const text = bytes[0] === 31 && bytes[1] === 139
    ? await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).text()
    : new TextDecoder().decode(bytes);
  return text.split('\n').filter(Boolean).map(line => JSON.parse(line) as EpisodeRow);
}
