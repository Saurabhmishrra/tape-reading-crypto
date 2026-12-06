// Adapted from tape_reader/episodes.py
import type { Coin, EpisodeRow } from '../types';
import type { Wall, WallEvent } from '../walls/wallRegistry';

const WINDOW = 60 * 60_000;
const QUARTER = 15 * 60_000;
const MAX_GAP = 60_000;
const APPROACH = .003;

interface Episode {
  row: EpisodeRow;
  key: string;
  direction: 1 | -1;
  closest: number;
  terminal: boolean;
}

export function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    let t = a += 0x6d2b79f5;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hash(value: string) {
  let seed = 2166136261;
  for (const char of value) seed = Math.imul(seed ^ char.charCodeAt(0), 16777619);
  return seed;
}

function bucket(coin: Coin, usd: number) {
  const [a, b] = coin === 'BTC' ? [25, 50] : [10, 25];
  return usd < a * 1e6 ? `<${a}M` : usd < b * 1e6 ? `${a}-${b}M` : `${b}M+`;
}

export class PrintEpisodes {
  private active: Episode[] = [];
  private disarmed = new Map<string, number>();
  private nextId = 0;
  private lastTime: number | null = null;
  private opened: EpisodeRow[] = [];

  constructor(private coin: Coin) {}

  private stale(at: number) {
    const rows = this.active.map(e => ({ ...e.row, status: 'stale' as const, close_ms: at }));
    this.active = [];
    return rows;
  }

  tick(now: number): EpisodeRow[] {
    if (this.lastTime !== null && now - this.lastTime > MAX_GAP && this.active.length) return this.stale(this.lastTime);
    return [];
  }

  onPrice(price: number, time: number, walls: Wall[]): EpisodeRow[] {
    if (this.lastTime !== null && time < this.lastTime) return [];
    const closed = this.tick(time);
    this.lastTime = time;
    this.active = this.active.filter(ep => {
      const { row, direction } = ep;
      if (time > row.open_ms) {
        const delta = direction * (price - row.ref_px) / row.ref_px * 10_000;
        if (time <= row.open_ms + WINDOW) {
          row.mfe60_bps = Math.max(row.mfe60_bps, delta);
          row.mae60_bps = Math.max(row.mae60_bps, -delta);
          if (time <= row.open_ms + QUARTER) {
            row.mfe15_bps = row.mfe60_bps;
            row.mae15_bps = row.mae60_bps;
          }
          if (direction * (price - ep.closest) < 0) ep.closest = price;
          const away = direction * (price - row.level) / row.level;
          row.touched ||= away <= .0005;
          if (!ep.terminal && away <= -.001) {
            row.label = 'broken';
            ep.terminal = true;
          } else if (!ep.terminal && direction * (price - ep.closest) / ep.closest >= .003) {
            row.label = row.touched ? 'held' : 'front_run_hold';
            ep.terminal = true;
          }
        }
      }
      if (time < row.open_ms + WINDOW) return true;
      closed.push({ ...row, status: 'closed' });
      return false;
    });

    const busy = new Set(this.active.filter(e => !e.row.placebo).map(e => e.key));
    for (const [key, level] of this.disarmed) {
      if (Math.abs(price - level) >= level * .01) this.disarmed.delete(key);
    }
    for (const wall of walls) {
      const direction = wall.side === 'bid' ? 1 : -1;
      const level = direction === 1 ? wall.hi : wall.lo;
      const away = direction * (price - level) / level;
      if (this.disarmed.has(wall.id) || busy.has(wall.id) || away < 0 || away > APPROACH) continue;
      this.disarmed.set(wall.id, level);
      busy.add(wall.id);
      const id = `device:${wall.id}:${time}:${this.nextId++}`;
      const row: EpisodeRow = { id, parent_id: null, placebo: false, coin: this.coin, type: 'wall', scope: null,
        side: direction === 1 ? 'support' : 'resistance', bucket: bucket(this.coin, wall.usd), level, far: null,
        ref_px: price, open_ms: time, close_ms: time + WINDOW, label: 'none', touched: false, swept_ms: null,
        rev15_bps: null, rev60_bps: null, mfe15_bps: 0, mae15_bps: 0, mfe60_bps: 0, mae60_bps: 0,
        snapshot_age_s: null, status: 'stale' };
      this.track(row, wall.id, direction, price);
      const rng = mulberry32(hash(id));
      const distance = Math.max(Math.abs(price - level), price * .0005);
      for (let i = 1; i <= 3; i++) {
        this.track({ ...row, id: `${id}:p${i}`, parent_id: id, placebo: true,
          level: price - direction * distance * (.8 + .4 * rng()) }, wall.id, direction, price);
      }
    }
    return closed;
  }

  private track(row: EpisodeRow, key: string, direction: 1 | -1, closest: number) {
    this.active.push({ row, key, direction, closest, terminal: false });
    this.opened.push({ ...row, close_ms: row.open_ms });
  }

  takeOpened() { return this.opened.splice(0); }

  onWall(event: WallEvent) {
    if (event.kind !== 'pulled') return;
    for (const ep of this.active) {
      if (ep.key === event.wallId && !ep.row.placebo && !ep.terminal && !ep.row.touched && event.t >= ep.row.open_ms) {
        ep.row.label = 'pulled';
        ep.terminal = true;
      }
    }
  }
}
