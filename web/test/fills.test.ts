// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { FillSound, RateGate, SWEEP_NOTES, fillVoice, loadPrefs } from '../src/sound/fills';
import { createStore } from '../src/app/state';
import { mountTopbar } from '../src/ui/topbar';
import type { Trade } from '../src/types';
import type { Sweep } from '../src/engine/sweeps';

describe('fillVoice', () => {
  it('is null below the threshold', () => {
    expect(fillVoice('buy', 49_999, 50_000)).toBeNull();
    expect(fillVoice('buy', 50_000, 50_000)).not.toBeNull();
  });
  it('buy pitch is above sell pitch', () => {
    expect(fillVoice('buy', 60_000, 50_000)!.freq).toBe(1480);
    expect(fillVoice('sell', 60_000, 50_000)!.freq).toBe(740);
  });
  it('bigger fills are louder and longer, capped at 40x', () => {
    const a = fillVoice('buy', 60_000, 50_000)!, b = fillVoice('buy', 500_000, 50_000)!, c = fillVoice('buy', 5e8, 50_000)!;
    expect(b.gain).toBeGreaterThan(a.gain);
    expect(b.dur).toBeGreaterThan(a.dur);
    expect(c.gain).toBeCloseTo(0.42, 10);
    expect(c.dur).toBeCloseTo(0.125, 10);
  });
  it('thump only from 10x the threshold', () => {
    expect(fillVoice('buy', 499_999, 50_000)!.thump).toBeUndefined();
    expect(fillVoice('buy', 500_000, 50_000)!.thump).toMatchObject({ freq: 130, dur: 0.22 });
    expect(fillVoice('sell', 500_000, 50_000)!.thump!.freq).toBe(92);
  });
});

describe('RateGate', () => {
  it('stops the 13th sound inside a second but passes a 5x fill', () => {
    const g = new RateGate();
    for (let i = 0; i < 12; i++) expect(g.allow(60_000, 50_000, 1000 + i)).toBe(true);
    expect(g.allow(60_000, 50_000, 1100)).toBe(false);
    expect(g.allow(250_000, 50_000, 1100)).toBe(true);
    expect(g.allow(60_000, 50_000, 2500)).toBe(true);
  });
});

describe('SWEEP_NOTES', () => {
  it('rise for buy and fall for sell', () => {
    const up = SWEEP_NOTES.buy, down = SWEEP_NOTES.sell;
    expect(up[0] < up[1] && up[1] < up[2]).toBe(true);
    expect(down[0] > down[1] && down[1] > down[2]).toBe(true);
  });
});

function fakeAudio() {
  const osc: any[] = [];
  const ctx = {
    currentTime: 0, state: 'suspended', destination: {},
    resume: vi.fn(),
    createGain: () => ({ gain: { value: 1, setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} }),
    createOscillator: () => { const o = { type: '', frequency: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {}, start: vi.fn(), stop() {} }; osc.push(o); return o; },
  };
  const factory = vi.fn(() => ctx);
  return { ctx, osc, factory };
}
const trade = (o: Partial<Trade> = {}): Trade => ({ venue: 'binance_perp', coin: 'BTC', t: 10_000, px: 1, usd: 60_000, side: 'buy', ...o });

describe('FillSound', () => {
  it('creates no context until enabled, and only once', () => {
    const a = fakeAudio();
    const f = new FillSound(a.factory, () => 10_000);
    f.onTrades([trade()]);
    expect(a.factory).not.toHaveBeenCalled();
    expect(a.osc.length).toBe(0);
    f.setEnabled(true); f.setEnabled(false); f.setEnabled(true);
    expect(a.factory).toHaveBeenCalledTimes(1);
    expect(a.ctx.resume).toHaveBeenCalled();
  });
  it('plays fills over the threshold, skips small and stale ones', () => {
    const a = fakeAudio();
    const f = new FillSound(a.factory, () => 10_000);
    f.setEnabled(true);
    f.onTrades([trade({ usd: 10_000 }), trade({ t: 7_000 }), trade()]);
    expect(a.osc.length).toBe(1);
    f.onTrades([trade({ usd: 600_000 })]);
    expect(a.osc.length).toBe(3); // voice plus thump
  });
  it('plays three notes per sweep and nothing while hidden', () => {
    const a = fakeAudio();
    const f = new FillSound(a.factory, () => 10_000);
    f.setEnabled(true);
    const sw = { t: 10_000, side: 'sell', usd: 1e6, venues: [], pxFrom: 1, pxTo: 0, prints: 3 } as Sweep;
    f.onSweeps([sw]);
    expect(a.osc.length).toBe(3);
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    f.onTrades([trade()]); f.onSweeps([sw]);
    expect(a.osc.length).toBe(3);
    delete (document as unknown as { hidden?: boolean }).hidden;
  });
});

describe('top bar sound controls', () => {
  it('toggles the button and forwards the threshold', () => {
    localStorage.clear();
    const sound = { setEnabled: vi.fn((on: boolean) => on), setThreshold: vi.fn(), setVolume: vi.fn() };
    const top = mountTopbar(createStore('BTC'), { sound });
    const btn = top.el.querySelector<HTMLButtonElement>('.sound-btn')!;
    expect(btn.getAttribute('aria-pressed')).toBe('false');
    expect(btn.getAttribute('aria-label')).toBe('Sound');
    expect(btn.textContent).toBe('Sound off');
    btn.click();
    expect(btn.getAttribute('aria-pressed')).toBe('true');
    expect(btn.getAttribute('aria-label')).toBe('Sound');
    expect(btn.textContent).toBe('Sound on');
    expect(btn.title).toBe('Sound on');
    expect(sound.setEnabled).toHaveBeenLastCalledWith(true);
    const sel = top.el.querySelector<HTMLSelectElement>('select[aria-label="Fills over"]')!;
    expect(sel.value).toBe('50000');
    sel.value = '100000';
    sel.dispatchEvent(new Event('change'));
    expect(sound.setThreshold).toHaveBeenLastCalledWith(100_000);
    expect(JSON.parse(localStorage.getItem('trc.sound')!)).toEqual({ thr: 100_000, vol: 0.6 });
    const vol = top.el.querySelector<HTMLInputElement>('.sound-vol')!;
    vol.value = '0.3'; vol.dispatchEvent(new Event('input'));
    expect(sound.setVolume).toHaveBeenLastCalledWith(0.3);
  });
  it('restores threshold and volume but starts with sound off', () => {
    localStorage.setItem('trc.sound', JSON.stringify({ thr: 250_000, vol: 0.2 }));
    const sound = { setEnabled: vi.fn(), setThreshold: vi.fn(), setVolume: vi.fn() };
    const top = mountTopbar(createStore('BTC'), { sound });
    expect(top.el.querySelector<HTMLSelectElement>('.sound select')!.value).toBe('250000');
    expect(top.el.querySelector<HTMLButtonElement>('.sound-btn')!.getAttribute('aria-pressed')).toBe('false');
    expect(sound.setEnabled).not.toHaveBeenCalled();
    localStorage.clear();
  });
});

describe('top bar when the audio fails', () => {
  it('stays at Sound off when setEnabled returns false', () => {
    const sound = { setEnabled: vi.fn(() => false), setThreshold: vi.fn(), setVolume: vi.fn() };
    const top = mountTopbar(createStore('BTC'), { sound });
    const btn = top.el.querySelector<HTMLButtonElement>('.sound-btn')!;
    btn.click();
    expect(btn.getAttribute('aria-pressed')).toBe('false');
    expect(btn.textContent).toBe('Sound off');
  });
});

describe('RateGate window', () => {
  it('blocks the 13th inside 1000 ms and allows again after more than 1000 ms', () => {
    const g = new RateGate();
    for (let i = 0; i < 12; i++) g.allow(60_000, 50_000, 0);
    expect(g.allow(60_000, 50_000, 1000)).toBe(false);
    expect(g.allow(60_000, 50_000, 1001)).toBe(true);
  });
});

describe('FillSound limits and robustness', () => {
  const sweep = (o: Partial<Sweep> = {}) => ({ t: 10_000, side: 'buy', usd: 60_000, venues: [], pxFrom: 1, pxTo: 2, prints: 3, ...o }) as Sweep;
  it('13 cues in a second make 12, and a 5x cue still plays', () => {
    const a = fakeAudio();
    const f = new FillSound(a.factory, () => 10_000);
    f.setEnabled(true);
    for (let i = 0; i < 13; i++) f.onTrades([trade()]);
    expect(a.osc.length).toBe(12);
    f.onTrades([trade({ usd: 250_000 })]);
    expect(a.osc.length).toBe(13);
  });
  it('one batch of same-side fills is one cue', () => {
    const a = fakeAudio();
    const f = new FillSound(a.factory, () => 10_000);
    f.setEnabled(true);
    f.onTrades(Array.from({ length: 13 }, () => trade()));
    expect(a.osc.length).toBe(3); // tone, second tap, thump
  });
  it('sweeps share the gate', () => {
    const a = fakeAudio();
    const f = new FillSound(a.factory, () => 10_000);
    f.setEnabled(true);
    for (let i = 0; i < 12; i++) f.onTrades([trade()]);
    const before = a.osc.length;
    f.onSweeps([sweep()]);
    expect(a.osc.length).toBe(before);
    f.onSweeps([sweep({ usd: 300_000 })]);
    expect(a.osc.length).toBe(before + 3);
  });
  it('setVolume clamps to 0..1 and reaches the master gain', () => {
    const a = fakeAudio();
    const gains: any[] = [];
    const orig = a.ctx.createGain;
    a.ctx.createGain = () => { const g = orig(); gains.push(g); return g; };
    const f = new FillSound(a.factory, () => 10_000);
    f.setEnabled(true);
    f.setVolume(2); expect(gains[0].gain.value).toBe(1);
    f.setVolume(-1); expect(gains[0].gain.value).toBe(0);
    f.setVolume(0.35); expect(gains[0].gain.value).toBe(0.35);
  });
  it('setEnabled(true) returns false and stays off when the factory gives null or throws', () => {
    for (const factory of [() => null, () => { throw new Error('no audio'); }]) {
      const f = new FillSound(factory as never, () => 10_000);
      expect(f.setEnabled(true)).toBe(false);
      f.onTrades([trade()]); // must not throw or play
    }
  });
  it('enabling twice makes one context; a closed context is replaced; non-running resumes', () => {
    const a = fakeAudio();
    const f = new FillSound(a.factory, () => 10_000);
    expect(f.setEnabled(true)).toBe(true);
    a.ctx.state = 'running';
    f.setEnabled(true);
    expect(a.factory).toHaveBeenCalledTimes(1);
    a.ctx.state = 'interrupted';
    f.setEnabled(true);
    expect(a.ctx.resume).toHaveBeenCalledTimes(2);
    a.ctx.state = 'closed';
    f.setEnabled(true);
    expect(a.factory).toHaveBeenCalledTimes(2);
  });
  it('disconnects each voice gain node when the oscillator ends', () => {
    const a = fakeAudio();
    const disconnects: any[] = [];
    a.ctx.createGain = () => { const d = vi.fn(); disconnects.push(d); return { gain: { value: 1, setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {}, disconnect: d }; };
    const f = new FillSound(a.factory, () => 10_000);
    f.setEnabled(true);
    f.onTrades([trade()]);
    a.osc[0].onended();
    expect(disconnects[1]).toHaveBeenCalled();
  });
});

describe('loadPrefs fallbacks', () => {
  const defaults = { thr: 50_000, vol: 0.6 };
  it('uses the defaults for bad JSON, wrong types, an unlisted threshold, or throwing storage', () => {
    localStorage.setItem('trc.sound', '{nope');
    expect(loadPrefs()).toEqual(defaults);
    localStorage.setItem('trc.sound', JSON.stringify({ thr: '100000', vol: 'loud' }));
    expect(loadPrefs()).toEqual(defaults);
    localStorage.setItem('trc.sound', JSON.stringify({ thr: 12_345, vol: 0.2 }));
    expect(loadPrefs()).toEqual({ thr: 50_000, vol: 0.2 });
    vi.stubGlobal('localStorage', { getItem() { throw new Error('denied'); } });
    expect(loadPrefs()).toEqual(defaults);
    vi.unstubAllGlobals();
    localStorage.clear();
  });
});

describe('FillSound mix budget', () => {
  /** Audio stub that records each oscillator's start/stop and its gain envelope peak. */
  function recAudio() {
    const voices: { start: number; stop: number; peak: number; freq: number }[] = [];
    const ctx: any = {
      currentTime: 0, state: 'running', destination: {}, resume() {},
      createGain: () => {
        const g: any = { peak: 0, gain: { value: 1, setValueAtTime() {}, exponentialRampToValueAtTime(v: number) { g.peak = Math.max(g.peak, v); } }, connect() {}, disconnect() {} };
        return g;
      },
      createOscillator: () => {
        const v = { start: 0, stop: 0, peak: 0, freq: 0 };
        const o: any = { type: '', frequency: { setValueAtTime(f: number) { v.freq = f; }, exponentialRampToValueAtTime() {} },
          connect(g: any) { o.g = g; }, start(t: number) { v.start = t; voices.push(v); }, stop(t: number) { v.stop = t; v.peak = o.g.peak; } };
        return o;
      },
    };
    return { ctx, voices, factory: () => ctx };
  }
  /** Highest summed peak at any instant (the sum only rises at a start). */
  const maxOverlap = (vs: { start: number; stop: number; peak: number }[]) =>
    Math.max(0, ...vs.map(a => vs.filter(b => b.start <= a.start && b.stop > a.start).reduce((n, b) => n + b.peak, 0)));
  const mk = () => { const a = recAudio(); const f = new FillSound(a.factory, () => 10_000); f.setEnabled(true); return { a, f }; };

  it('180 simultaneous buy fills make one bounded cue', () => {
    const { a, f } = mk();
    f.onTrades(Array.from({ length: 180 }, (_, i) => trade({ usd: 250_000 + i * 1000 })));
    expect(a.voices.length).toBeLessThanOrEqual(4);
    expect(a.voices.length).toBeGreaterThan(0);
    expect(maxOverlap(a.voices)).toBeLessThanOrEqual(0.9 + 1e-9);
  });
  it('40 simultaneous $431K-$470K fills stay under budget', () => {
    const { a, f } = mk();
    f.onTrades(Array.from({ length: 40 }, (_, i) => trade({ usd: 431_000 + i * 1000 })));
    expect(a.voices.length).toBeLessThanOrEqual(4);
    expect(maxOverlap(a.voices)).toBeLessThanOrEqual(0.9 + 1e-9);
  });
  it('a buy group and a sell group both sound within budget', () => {
    const { a, f } = mk();
    f.onTrades([...Array.from({ length: 5 }, () => trade({ usd: 400_000 })), ...Array.from({ length: 5 }, () => trade({ usd: 300_000, side: 'sell' }))]);
    expect(a.voices.some(v => v.freq === 1480)).toBe(true);
    expect(a.voices.some(v => v.freq === 740)).toBe(true);
    expect(maxOverlap(a.voices)).toBeLessThanOrEqual(0.9 + 1e-9);
  });
  it('at most 20 priority cues play in a second', () => {
    const { a, f } = mk();
    for (let i = 0; i < 30; i++) f.onTrades([trade({ usd: 400_000 })]);
    // each cue is a tone and a thump; the budget may skip some voices, but never more than 20 cues
    expect(a.voices.filter(v => v.freq === 1480).length).toBeLessThanOrEqual(20);
    expect(a.voices.length).toBeLessThanOrEqual(40);
    expect(maxOverlap(a.voices)).toBeLessThanOrEqual(0.9 + 1e-9);
  });
  it('stale, small and hidden fills are silent', () => {
    const { a, f } = mk();
    f.onTrades([trade({ t: 1 }), trade({ usd: 5_000 })]);
    expect(a.voices.length).toBe(0);
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    f.onTrades([trade({ usd: 900_000 })]);
    delete (document as unknown as { hidden?: boolean }).hidden;
    expect(a.voices.length).toBe(0);
  });
  it('sweeps keep their direction and one run per side per batch', () => {
    const sw = (side: 'buy' | 'sell', usd = 1e6) => ({ t: 10_000, side, usd, venues: [], pxFrom: 1, pxTo: 2, prints: 3 }) as Sweep;
    const up = mk();
    up.f.onSweeps([sw('buy'), sw('buy', 2e6)]);
    const fs = up.a.voices.map(v => v.freq);
    expect(fs.length).toBe(3);
    expect(fs[0]! < fs[1]! && fs[1]! < fs[2]!).toBe(true);
    const down = mk();
    down.f.onSweeps([sw('sell')]);
    const gs = down.a.voices.map(v => v.freq);
    expect(gs[0]! > gs[1]! && gs[1]! > gs[2]!).toBe(true);
    expect(maxOverlap(up.a.voices)).toBeLessThanOrEqual(0.9 + 1e-9);
  });
});
