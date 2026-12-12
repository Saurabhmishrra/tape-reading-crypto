// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { createStore, type TapeNote } from '../src/app/state';
import type { Algo } from '../src/engine/algos';
import { noteFor } from '../src/ui/rail/notes';
import { TapeList } from '../src/ui/rail/tapeList';

const W = '0xbe3f1111111111111111111111111111111a7a21';
const algo = (o: Partial<Algo> = {}): Algo => ({
  id: 'twap|W|buy|1000', kind: 'twap', wallet: W, side: 'buy', start: 1_000_000, last: 1_000_000 + 7 * 60_000, t: 1_000_000 + 7 * 60_000,
  count: 15, usd: 4_200, avgPx: 47_620, firstPx: 47_600, lastPx: 47_640, everyMs: 30_000, live: true, ...o,
});
const note = (a: Algo): TapeNote => { const { kind, ...rest } = a; return { ...rest, kind: 'algo', type: kind }; };

describe('algo note copy', () => {
  it('TWAP live and ended', () => {
    const n = noteFor(note(algo()), 'BTC');
    expect(n.bold).toBe('HL TWAP buying');
    expect(n.rest).toBe(' · 0xbe3f…7a21 · 15 slices · $4K · avg 47,620 · every 30 s · 7 min');
    expect(n.cls).toBe('algo-b');
    expect(n.title).toContain(W);
    expect(n.title).toContain("Hyperliquid's own TWAP");
    const e = noteFor(note(algo({ live: false, side: 'sell' })), 'BTC');
    expect(e.bold).toBe('HL TWAP sell ended');
    expect(e.cls).toBe('algo-s ended');
    expect(noteFor(note(algo({ side: 'sell' })), 'BTC').bold).toBe('HL TWAP selling');
  });
  it('slicing live and ended', () => {
    const a = algo({ kind: 'slicing', count: 36, usd: 99_000 });
    const n = noteFor(note(a), 'BTC');
    expect(n.bold).toBe('HL wallet slicing buys');
    expect(n.rest).toBe(' · 0xbe3f…7a21 · 36 orders · $99K · avg 47,620 · 7 min');
    expect(noteFor(note({ ...a, live: false, side: 'sell' }), 'BTC').bold).toBe('HL wallet slicing sells ended');
  });
  it('chase live and ended', () => {
    const a = algo({ kind: 'chase', count: 7, usd: 52_000, firstPx: 3101.2, lastPx: 3105.4, last: 1_000_000 + 3 * 60_000 });
    const n = noteFor(note(a), 'ETH');
    expect(n.bold).toBe('HL bid chasing up');
    expect(n.rest).toBe(' · 0xbe3f…7a21 · 7 fills · $52K · 3,101.20 → 3,105.40 (+14 bps) · 3 min');
    expect(n.title).toContain('not certain');
    const s = noteFor(note({ ...a, side: 'sell', live: false, firstPx: 3105.4, lastPx: 3101.2 }), 'ETH');
    expect(s.bold).toBe('HL ask chasing down ended');
    expect(s.rest).toContain('(−14 bps)');
    expect(s.cls).toBe('algo-s ended');
  });
  it('at least 1 minute', () => {
    expect(noteFor(note(algo({ last: 1_000_000 + 5_000 })), 'BTC').rest).toContain('· 1 min');
  });
});

describe('pushAlgos', () => {
  it('upserts in place by id', () => {
    const store = createStore('BTC');
    store.pushAlgos([algo()]);
    store.pushAlgos([algo({ count: 16, usd: 4_500 }), algo({ id: 'twap|X|sell|5', wallet: 'X', side: 'sell' })]);
    const notes = store.get().tapeNotes.filter(x => x.kind === 'algo');
    expect(notes).toHaveLength(2);
    const w = notes.find(x => x.kind === 'algo' && x.id === 'twap|W|buy|1000')!;
    expect(w.kind === 'algo' && w.count).toBe(16);
  });
  it('is cleared by a coin switch', () => {
    const store = createStore('BTC');
    store.pushAlgos([algo()]);
    store.setCoin('ETH');
    expect(store.get().tapeNotes).toEqual([]);
  });
});

describe('events box', () => {
  const mount = () => {
    const root = document.createElement('div');
    const store = createStore('BTC');
    const list = new TapeList(root, store, 'events');
    return { root, store, list };
  };
  it('shows an algo row and updates it in place', () => {
    const { root, store, list } = mount();
    store.pushAlgos([algo()]);
    list.flush();
    expect(root.querySelectorAll('.trow')).toHaveLength(1);
    const row = root.querySelector<HTMLElement>('.trow')!;
    expect(row.textContent).toContain('HL TWAP buying');
    expect(row.textContent).toContain('15 slices');
    expect(row.title).toContain(W);
    store.pushAlgos([algo({ count: 16 })]);
    list.flush();
    expect(root.querySelectorAll('.trow')).toHaveLength(1);
    expect(root.querySelector('.trow')).toBe(row);
    expect(row.textContent).toContain('16 slices');
    store.pushAlgos([algo({ count: 16, live: false })]);
    list.flush();
    expect(row.textContent).toContain('HL TWAP buy ended');
    expect(row.classList.contains('ended')).toBe(true);
  });
  it('the Algos chip shows algo rows only', () => {
    const { root, store, list } = mount();
    store.pushAlgos([algo()]);
    store.pushSweeps([{ t: Date.now(), side: 'buy', usd: 300_000, venues: ['binance_perp'], prints: 3, pxFrom: 100, pxTo: 101 } as never]);
    list.flush();
    const chip = [...root.querySelectorAll('.chips button')].find(b => b.textContent === 'Algos') as HTMLButtonElement;
    expect(chip).toBeTruthy();
    expect([...root.querySelectorAll('.chips button')].map(b => b.textContent)).toEqual(['All', 'Sweeps', 'Algos']);
    chip.click();
    const rows = [...root.querySelectorAll('.trow')];
    expect(rows).toHaveLength(1);
    expect(rows[0]!.classList.contains('algo-b')).toBe(true);
  });
});
