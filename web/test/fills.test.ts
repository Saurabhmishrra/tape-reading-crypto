// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { FillSound, RateGate, SWEEP_NOTES, fillVoice } from '../src/sound/fills';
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
    const spy = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    f.onTrades([trade()]); f.onSweeps([sw]);
    expect(a.osc.length).toBe(3);
    spy.mockRestore();
  });
});

describe('top bar sound controls', () => {
  it('toggles the button and forwards the threshold', () => {
    localStorage.clear();
    const sound = { setEnabled: vi.fn(), setThreshold: vi.fn(), setVolume: vi.fn() };
    const top = mountTopbar(createStore('BTC'), { sound });
    const btn = top.el.querySelector<HTMLButtonElement>('.sound-btn')!;
    expect(btn.getAttribute('aria-pressed')).toBe('false');
    expect(btn.getAttribute('aria-label')).toBe('Sound off');
    btn.click();
    expect(btn.getAttribute('aria-pressed')).toBe('true');
    expect(btn.getAttribute('aria-label')).toBe('Sound on');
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
    expect(top.el.querySelector<HTMLSelectElement>('select')!.value).toBe('250000');
    expect(top.el.querySelector<HTMLButtonElement>('.sound-btn')!.getAttribute('aria-pressed')).toBe('false');
    expect(sound.setEnabled).not.toHaveBeenCalled();
    localStorage.clear();
  });
});
