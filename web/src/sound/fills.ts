import type { Trade } from '../types';
import type { Sweep } from '../engine/sweeps';

export type Side = 'buy' | 'sell';
export interface Voice { freq: number; dur: number; gain: number; thump?: { freq: number; dur: number; gain: number } }

/** The sound for one fill, or null below the threshold. Louder and longer with size; a low thump from 10x the threshold. */
export function fillVoice(side: Side, usd: number, thr: number): Voice | null {
  if (!(usd >= thr)) return null;
  const k = Math.min(1, Math.log10(usd / thr) / Math.log10(40));
  const v: Voice = { freq: side === 'buy' ? 1480 : 740, dur: 0.045 + 0.08 * k, gain: 0.10 + 0.32 * k };
  if (usd >= 10 * thr) v.thump = { freq: side === 'buy' ? 130 : 92, dur: 0.22, gain: 0.18 + 0.3 * k };
  return v;
}

/** Three-note run per sweep: rising for buy, falling for sell. */
export const SWEEP_NOTES = { buy: [988, 1319, 1760], sell: [880, 659, 494] } as const;
const SWEEP_NOTE_DUR = 0.08;
const SWEEP_STEP = 0.055;
const SWEEP_GAIN = 0.22;

/** One slot per cue. At most 12 cues in any rolling second; a cue of 5x the threshold or more may pass a full gate, up to a hard 20. */
export const GATE_NORMAL = 12;
export const GATE_HARD = 20;
export class RateGate {
  private recent: number[] = [];
  allow(usd: number, thr: number, nowMs: number): boolean {
    while (this.recent.length && this.recent[0]! < nowMs - 1000) this.recent.shift();
    const cap = usd >= thr * 5 ? GATE_HARD : GATE_NORMAL;
    if (this.recent.length >= cap) return false;
    this.recent.push(nowMs);
    return true;
  }
}

export interface SoundPrefs { thr: number; vol: number }
export const SOUND_KEY = 'trc.sound';
export const DEFAULT_PREFS: SoundPrefs = { thr: 50_000, vol: 0.6 };
export const THRESHOLDS = [25_000, 50_000, 100_000, 250_000] as const;

/** Threshold and volume only; sound itself always starts off. Works without storage. */
export function loadPrefs(): SoundPrefs {
  try {
    const raw = JSON.parse(localStorage.getItem(SOUND_KEY) ?? 'null') as Partial<SoundPrefs> | null;
    const thr = THRESHOLDS.includes(raw?.thr as never) ? raw!.thr! : DEFAULT_PREFS.thr;
    const vol = typeof raw?.vol === 'number' && raw.vol >= 0 && raw.vol <= 1 ? raw.vol : DEFAULT_PREFS.vol;
    return { thr, vol };
  } catch { return { ...DEFAULT_PREFS }; }
}
export function savePrefs(p: SoundPrefs): void {
  try { localStorage.setItem(SOUND_KEY, JSON.stringify(p)); } catch { /* no storage: keep going */ }
}

/** The slice of Web Audio we use, so tests can stub it. */
export interface AudioLike {
  currentTime: number; state: string; destination: unknown;
  createOscillator(): any; createGain(): any; resume(): unknown;
}
export type AudioFactory = () => AudioLike | null;
const defaultFactory: AudioFactory = () => {
  const w = window as unknown as { AudioContext?: new () => AudioLike; webkitAudioContext?: new () => AudioLike };
  const C = w.AudioContext ?? w.webkitAudioContext;
  return C ? new C() : null;
};

const STALE_MS = 2000;
/** The summed peak gain of overlapping voices never exceeds this, so the master input stays at or under 0.9. */
export const HEADROOM = 0.9;
const MIN_ROOM = 0.03;
const RETRIES = 4;
const RETRY_S = 0.06;

export class FillSound {
  private ac: AudioLike | null = null;
  private master: any = null;
  private on = false;
  private thr = DEFAULT_PREFS.thr;
  private vol = DEFAULT_PREFS.vol;
  private readonly gate = new RateGate();
  private voices: { start: number; end: number; peak: number }[] = [];

  constructor(private readonly factory: AudioFactory = defaultFactory, private readonly now: () => number = Date.now) {}

  /** Call only from a click: it is the one place an AudioContext is created or resumed. */
  setEnabled(on: boolean): boolean {
    this.on = on;
    if (!on) return false;
    try {
      if (this.ac && this.ac.state === 'closed') { this.ac = null; this.master = null; this.voices = []; }
      if (!this.ac) {
        this.ac = this.factory();
        if (!this.ac) { this.on = false; return false; }
        this.master = this.ac.createGain();
        this.master.gain.value = this.vol;
        this.master.connect(this.ac.destination);
      }
      if (this.ac.state !== 'running') void this.ac.resume();
    } catch { this.on = false; this.ac = null; this.master = null; }
    return this.on;
  }
  setThreshold(usd: number): void { this.thr = usd; }
  setVolume(v: number): void {
    this.vol = Math.min(1, Math.max(0, v));
    if (this.master) this.master.gain.value = this.vol;
  }

  private ready(): boolean { return this.on && !!this.ac && !(typeof document !== 'undefined' && document.hidden); }

  /**
   * Schedules one oscillator inside the mix budget: the summed peak gain of voices overlapping it stays at most HEADROOM.
   * With under MIN_ROOM free it retries up to 4 times, 60 ms later each; with some room it scales down to fit. Returns whether it sounded.
   */
  private blip(freq: number, dur: number, gain: number, type: 'triangle' | 'sine', when = 0, glide = 0.75): boolean {
    const ac = this.ac!;
    const base = ac.currentTime;
    this.voices = this.voices.filter(v => v.end > base);
    for (let k = 0; k <= RETRIES; k++) {
      const t = base + when + k * RETRY_S;
      const end = t + dur + 0.03;
      let sum = 0;
      for (const v of this.voices) if (v.start < end && v.end > t) sum += v.peak;
      const room = HEADROOM - sum;
      if (room < MIN_ROOM) continue;
      const peak = Math.min(gain, room);
      this.voices.push({ start: t, end, peak });
      const o = ac.createOscillator(), g = ac.createGain();
      o.type = type;
      o.frequency.setValueAtTime(freq, t);
      o.frequency.exponentialRampToValueAtTime(freq * glide, t + dur);
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(peak, t + 0.004);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      o.connect(g); g.connect(this.master);
      o.onended = () => g.disconnect();
      o.start(t); o.stop(end);
      return true;
    }
    return false;
  }

  /** One cue per side per batch: the group's total sets the loudness; 3 or more fills add a quick second tap. */
  onTrades(items: Trade[]): void {
    if (!this.ready()) return;
    const now = this.now();
    const groups: Record<Side, { usd: number; n: number }> = { buy: { usd: 0, n: 0 }, sell: { usd: 0, n: 0 } };
    for (const tr of items) {
      if (now - tr.t > STALE_MS || !(tr.usd >= this.thr)) continue;
      groups[tr.side].usd += tr.usd; groups[tr.side].n++;
    }
    const sides = (['buy', 'sell'] as Side[]).filter(sd => groups[sd].n > 0).sort((a, b) => groups[b].usd - groups[a].usd);
    for (const side of sides) {
      const { usd, n } = groups[side];
      const v = fillVoice(side, usd, this.thr);
      if (!v || !this.gate.allow(usd, this.thr, now)) continue;
      try {
        this.blip(v.freq, v.dur, v.gain, 'triangle');
        if (n >= 3) this.blip(v.freq, v.dur, v.gain * 0.6, 'triangle', 0.05);
        if (v.thump) this.blip(v.thump.freq, v.thump.dur, v.thump.gain, 'sine', 0, 0.6);
      } catch { /* audio failure must never break the feed */ }
    }
  }

  /** At most one three-note run per side per batch (the larger), each through one gate slot. */
  onSweeps(items: Sweep[]): void {
    if (!this.ready()) return;
    const now = this.now();
    const best: Partial<Record<Side, Sweep>> = {};
    for (const s of items) {
      if (now - s.t > STALE_MS) continue;
      if (!best[s.side] || s.usd > best[s.side]!.usd) best[s.side] = s;
    }
    const runs = Object.values(best).sort((a, b) => b.usd - a.usd);
    for (const s of runs) {
      if (!this.gate.allow(s.usd, this.thr, now)) continue;
      try {
        SWEEP_NOTES[s.side].forEach((f, i) => this.blip(f, SWEEP_NOTE_DUR, SWEEP_GAIN, 'triangle', i * SWEEP_STEP, 0.98));
      } catch { /* ignore */ }
    }
  }
}
