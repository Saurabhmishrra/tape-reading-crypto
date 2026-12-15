// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { createStore } from '../src/app/state';
import { TapeList, TAPE_ROWS } from '../src/ui/rail/tapeList';
import type { Trade } from '../src/types';

let seq = 0;
const tr = (usd: number, t: number, side: 'buy' | 'sell' = 'buy'): Trade =>
  ({ venue: 'binance_perp', coin: 'BTC', id: String(seq++), t, px: 90_000, usd, side });
function mount() {
  const store = createStore('BTC');
  const root = document.createElement('div');
  document.body.append(root);
  const list = new TapeList(root, store, 'trades');
  return { store, root, list };
}
const rows = (root: HTMLElement) => [...root.querySelectorAll<HTMLElement>('.tlist .trow')];
const sizes = (root: HTMLElement) => rows(root).filter(r => !r.classList.contains('note')).map(r => r.querySelector('.sz')!.textContent);
const T0 = 1_700_000_000_000;

describe('tape bursts', () => {
  it('coalesces incoming batches into the next frame and leaves the other panel alone', () => {
    const frames = new Map<number, FrameRequestCallback>();
    let id = 0;
    vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => { frames.set(++id, fn); return id; });
    vi.stubGlobal('cancelAnimationFrame', (i: number) => frames.delete(i));
    const { store, root, list } = mount();
    const events = new TapeList(document.createElement('div'), store, 'events');
    try {
      store.pushTape([tr(2_000_000, T0)]);
      store.pushTape([tr(100_000_000, T0 + 1)]);
      expect(frames.size).toBe(1);
      expect(rows(root)).toHaveLength(0);
      frames.get(1)!(16);
      frames.clear();
      expect(sizes(root)).toEqual(['$100.0M', '$2.0M']);
      store.pushTape([tr(3_000_000, T0 + 2)]);
      list.flush();
      expect(frames.size).toBe(0);
      expect(sizes(root)[0]).toBe('$3.0M');
      store.pushTape([tr(4_000_000, T0 + 3)]);
      list.destroy();
      expect(frames.size).toBe(0);
    } finally {
      events.destroy();
      root.remove();
      vi.unstubAllGlobals();
    }
  });

  it('keeps the largest of 180 same-time prints and summarises the rest', () => {
    const { store, root, list } = mount();
    list.flush();
    const items = Array.from({ length: 180 }, (_, i) => tr(250_000 + i * 1000, T0));
    store.pushTape(items);
    list.flush();
    const all = rows(root);
    const notes = all.filter(r => r.classList.contains('overflow'));
    expect(all.length - notes.length).toBe(TAPE_ROWS - 1);
    expect(notes.length).toBe(1);
    expect(notes[0]!.textContent).toContain('+61 prints not shown');
    expect(sizes(root)).toContain('$429K');
    expect(notes[0]!.title.split('\n').length).toBe(10);
    expect(notes[0]!.querySelector('b')).not.toBeNull();
  });

  it('keeps a $900K print ahead of a 179-print flood, and keeps it after later prints', () => {
    const { store, root, list } = mount();
    list.flush();
    const items = [tr(900_000, T0), ...Array.from({ length: 179 }, (_, i) => tr(26_000 + i * 1000, T0 + 1 + i))];
    store.pushTape(items);
    list.flush();
    expect(sizes(root)).toContain('$900K');
    const note = rows(root).find(r => r.classList.contains('overflow'))!;
    expect(note).toBeTruthy();
    const shownMin = Math.min(...sizes(root).map(x => Number(x!.replace(/[$K]/g, '')) * 1000));
    const m = /largest \$(\d+)K/.exec(note.textContent!)!;
    expect(Number(m[1]) * 1000).toBeLessThanOrEqual(shownMin);
    const times = rows(root).map(r => r.querySelector('.tm')?.textContent ?? null);
    expect(times.length).toBeGreaterThan(100);
    const keyed = sizes(root).length;
    // later flow: folded prints must not come back and the big print stays
    store.pushTape([tr(30_000, T0 + 500), tr(31_000, T0 + 501)]);
    list.flush();
    expect(sizes(root)).toContain('$900K');
    expect(sizes(root).length).toBeLessThanOrEqual(TAPE_ROWS);
    expect(sizes(root).length).toBeGreaterThanOrEqual(keyed - 2);
    const small = sizes(root).filter(x => Number(x!.replace(/[$K]/g, '')) < 80);
    expect(small.length).toBeLessThanOrEqual(3);
  });

  it('puts the rows in time order', () => {
    const { store, root, list } = mount();
    list.flush();
    store.pushTape(Array.from({ length: 150 }, (_, i) => tr(300_000 + i * 100, T0 + (i % 7))));
    list.flush();
    const all = rows(root);
    expect(all.length).toBe(TAPE_ROWS);
    const ts = all.filter(r => !r.classList.contains('note')).map(r => r.querySelector('.tm')!.textContent!);
    expect([...ts].sort().reverse()).toEqual(ts);
  });

  it('never summarises normal flow with the $25K+ filter', () => {
    const { store, root, list } = mount();
    list.flush();
    for (let b = 0; b < 25; b++) {
      const t = T0 + b * 200;
      const items = [...Array.from({ length: 2000 }, () => tr(100, t)), tr(60_000 + b, t), tr(80_000 + b, t)];
      store.pushTape(items);
      list.flush();
      expect(root.querySelector('.overflow')).toBeNull();
    }
    expect(sizes(root).length).toBe(50);
  });

  it('a few prints per flush and a filter switch make no summary', () => {
    const { store, root, list } = mount();
    list.flush();
    for (let b = 0; b < 40; b++) { store.pushTape([tr(30_000, T0 + b), tr(40_000, T0 + b)]); list.flush(); }
    list.setFilter('all'); list.setFilter('size');
    expect(root.querySelector('.overflow')).toBeNull();
    store.pushTape(Array.from({ length: 300 }, (_, i) => tr(50_000 + i, T0 + 1000 + i)));
    list.setFilter('all');
    expect(root.querySelector('.overflow')).toBeNull();
  });
});

describe('pushTape cascade', () => {
  it('keeps a $900K print among 700 qualifying prints', () => {
    const store = createStore('BTC');
    const items = [tr(900_000, T0), ...Array.from({ length: 699 }, (_, i) => tr(30_000 + i, T0 + 1 + i))];
    store.pushTape(items);
    expect(store.get().tapePrints.some(p => p.usd === 900_000)).toBe(true);
  });
});
