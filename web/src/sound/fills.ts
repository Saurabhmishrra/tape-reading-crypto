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

/** At most 12 sounds in any rolling second; a fill of 5x the threshold or more always passes (and counts). */
export class RateGate {
  private recent: number[] = [];
  allow(usd: number, thr: number, nowMs: number): boolean {
    while (this.recent.length && this.recent[0]! < nowMs - 1000) this.recent.shift();
    if (this.recent.length >= 12 && usd < thr * 5) return false;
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

export class FillSound {
  private ac: AudioLike | null = null;
  private master: any = null;
  private on = false;
  private thr = DEFAULT_PREFS.thr;
  private vol = DEFAULT_PREFS.vol;
  private readonly gate = new RateGate();

  constructor(private readonly factory: AudioFactory = defaultFactory, private readonly now: () => number = Date.now) {}

  /** Call only from a click: it is the one place an AudioContext is created or resumed. */
  setEnabled(on: boolean): boolean {
    this.on = on;
    if (!on) return false;
    try {
      if (this.ac && this.ac.state === 'closed') { this.ac = null; this.master = null; }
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

  private blip(freq: number, dur: number, gain: number, type: 'triangle' | 'sine', when = 0, glide = 0.75): void {
    const ac = this.ac!;
    const t = ac.currentTime + when;
    const o = ac.createOscillator(), g = ac.createGain();
    o.type = type;
    o.frequency.setValueAtTime(freq, t);
    o.frequency.exponentialRampToValueAtTime(freq * glide, t + dur);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(gain, t + 0.004);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g); g.connect(this.master);
    o.onended = () => g.disconnect();
    o.start(t); o.stop(t + dur + 0.03);
  }

  onTrades(items: Trade[]): void {
    if (!this.ready()) return;
    const now = this.now();
    for (const tr of items) {
      if (now - tr.t > STALE_MS) continue;
      const v = fillVoice(tr.side, tr.usd, this.thr);
      if (!v || !this.gate.allow(tr.usd, this.thr, now)) continue;
      try {
        this.blip(v.freq, v.dur, v.gain, 'triangle');
        if (v.thump) this.blip(v.thump.freq, v.thump.dur, v.thump.gain, 'sine', 0, 0.6);
      } catch { /* audio failure must never break the feed */ }
    }
  }

  onSweeps(items: Sweep[]): void {
    if (!this.ready()) return;
    const now = this.now();
    for (const s of items) {
      if (now - s.t > STALE_MS || !this.gate.allow(s.usd, this.thr, now)) continue;
      try {
        SWEEP_NOTES[s.side].forEach((f, i) => this.blip(f, SWEEP_NOTE_DUR, SWEEP_GAIN, 'triangle', i * SWEEP_STEP, 0.98));
      } catch { /* ignore */ }
    }
  }
}
