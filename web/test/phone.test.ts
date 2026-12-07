// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { createStore } from '../src/app/state';
import type { GradedLevel } from '../src/ui/map/renderer';
import { mountDrawer } from '../src/ui/drawer';
import { nearestLevels, mountNearest } from '../src/ui/nearest';
import { mountPhone } from '../src/ui/phone';
import { TapeStrip } from '../src/ui/strip/tapeStrip';


// happy-dom has no Option constructor; the browsers do.
vi.stubGlobal('Option', function Option(text = '', value = '') {
  const o = document.createElement('option');
  o.textContent = text;
  o.value = value;
  return o;
});

const level = (id: string, price: number, grade: GradedLevel['grade'], over: Partial<GradedLevel> = {}): GradedLevel => ({
  id, coin: 'BTC', type: 'round', scope: null, side: 'support', price, lo: price, hi: price, far: null, usd: null,
  name: null, source: 'hyperliquid', grade, ...over,
});
const collecting = { state: 'collecting', d: null, n: 7, source: 'live' } as const;
const worse = { state: 'breaks', d: -0.12, n: 50, source: 'live' } as const;
const better = { state: 'holds', d: 0.08, n: 50, source: 'live' } as const;
const random = { state: 'random', d: 0, n: 50, source: 'live' } as const;

describe('nearest levels', () => {
  const levels = [
    level('a1', 101, worse), level('a2', 102, better), level('a3', 103, random), level('a4', 104, worse),
    level('b1', 99, collecting), level('b2', 98, worse), level('b3', 97, better), level('b4', 96, worse),
  ];
  it('takes up to 3 above and 3 below price, nearest first', () => {
    const { above, below } = nearestLevels(levels, 100);
    expect(above.map(l => l.id)).toEqual(['a1', 'a2', 'a3']);
    expect(below.map(l => l.id)).toEqual(['b1', 'b2', 'b3']);
    expect(nearestLevels(levels, 0)).toEqual({ above: [], below: [] });
  });
  it('lists name, price, signed percent distance and the grade in words, with no joined strings', () => {
    const store = createStore('BTC');
    store.set({ lastPx: 100, gradedLevels: levels });
    const el = mountNearest(store);
    const rows = [...el.querySelectorAll('.nearest-row')];
    expect(rows).toHaveLength(6);
    // above rows read top-down: farthest of the three first
    expect(rows[0]!.querySelector('.num.px')!.textContent).toBe('103');
    expect(rows[2]!.querySelector('.pct')!.textContent).toBe('+1.00%');
    expect(rows[2]!.querySelector('.grade')!.textContent).toBe('held 12 pts less often than random');
    expect(rows[3]!.querySelector('.pct')!.textContent).toBe('−1.00%');
    expect(rows[3]!.querySelector('.grade')!.textContent).toBe('collecting 7 of 20');
    expect(rows[0]!.querySelector('.grade')!.textContent).toBe('held about as often as random');
    expect(rows[1]!.querySelector('.grade')!.textContent).toBe('held 8 pts more often than random');
    expect(rows[2]!.querySelector('.name')!.textContent).toBe('Round');
    expect(el.querySelector('.nearest-summary')!.textContent).toContain('No level type has enough data yet.');
    expect(rows[0]!.textContent).not.toContain('·');
  });
  it('redraws when price or levels change, and says it is waiting when there is nothing', () => {
    const original = window.matchMedia;
    (window as unknown as { matchMedia: unknown }).matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
    const store = createStore('BTC');
    const el = mountNearest(store);
    expect(el.querySelectorAll('.nearest-row')).toHaveLength(0);
    expect(el.querySelector('.nearest-wait')!.textContent).toBe('Waiting for graded levels');
    store.set({ lastPx: 100, gradedLevels: levels });
    expect(el.querySelectorAll('.nearest-row')).toHaveLength(6);
    store.set({ lastPx: 98.5 });
    expect(el.querySelectorAll('.nearest-row')[3]!.querySelector('.px')!.textContent).toBe('98');
    (window as unknown as { matchMedia: unknown }).matchMedia = original;
  });
});

describe('phone panels select', () => {
  function setup() {
    const store = createStore('BTC');
    const drawer = mountDrawer(store);
    const shown: string[] = [];
    const phone = mountPhone({ drawer, onShow: id => shown.push(id) });
    document.body.append(drawer.el, phone.el);
    return { drawer, phone, shown };
  }
  it('has a Panels select: an empty default, then Lab, Flow, Study, Replay, Venues, Notes', () => {
    const { phone } = setup();
    const select = phone.el.querySelector<HTMLSelectElement>('select')!;
    expect(phone.el.querySelector(`label[for="${select.id}"]`)!.textContent).toBe('Panels');
    expect([...select.options].map(o => o.value)).toEqual(['', 'lab', 'flow', 'study', 'replay', 'venues', 'notes']);
    expect([...select.options].slice(1).map(o => o.textContent)).toEqual(['Lab', 'Flow', 'Study', 'Replay', 'Venues', 'Notes']);
    expect(select.value).toBe('');
  });
  it('shows the chosen panel inline below the select, and none by default', () => {
    const { drawer, phone, shown } = setup();
    phone.setPhone(true);
    const select = phone.el.querySelector<HTMLSelectElement>('select')!;
    const host = phone.el.querySelector<HTMLElement>('.phone-panel-host')!;
    expect(host.contains(drawer.panel('lab'))).toBe(true);
    expect([...host.children].every(c => (c as HTMLElement).hidden)).toBe(true);
    select.value = 'venues';
    select.dispatchEvent(new Event('change'));
    expect(drawer.panel('venues').hidden).toBe(false);
    expect(drawer.panel('lab').hidden).toBe(true);
    expect(shown).toEqual(['venues']);
    select.value = '';
    select.dispatchEvent(new Event('change'));
    expect([...host.children].every(c => (c as HTMLElement).hidden)).toBe(true);
  });
  it('gives the panels back to the drawer on return to desktop', () => {
    const { drawer, phone } = setup();
    phone.setPhone(true);
    phone.setPhone(false);
    expect(drawer.el.querySelector('.drawer-panels')!.contains(drawer.panel('notes'))).toBe(true);
    expect(phone.el.querySelector('.phone-panel-host')!.children).toHaveLength(0);
    drawer.select('flow');
    expect(drawer.panel('flow').hidden).toBe(false);
    expect(drawer.panel('lab').hidden).toBe(true);
  });
});

describe('strip mode on the phone', () => {
  const mem = () => {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); } } as unknown as Storage;
  };
  it('forces two lanes without touching the saved choice, and restores the last mode', () => {
    const s = mem();
    const strip = new TapeStrip(document.createElement('canvas'), createStore('BTC'), s);
    expect(strip.mode).toBe('venue');
    strip.forceMode('market');
    expect(strip.mode).toBe('market');
    expect(s.getItem('trc.strip.mode')).toBeNull();
    strip.forceMode(null);
    expect(strip.mode).toBe('venue');
    strip.setMode('market');
    strip.forceMode('market');
    strip.forceMode(null);
    expect(strip.mode).toBe('market');
  });
});
