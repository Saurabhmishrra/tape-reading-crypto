// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { mountResearch, retentionCopy } from '../src/ui/research';
import type { WorkerOut } from '../src/worker/protocol';


// happy-dom has no Option constructor; the browsers do.
vi.stubGlobal('Option', function Option(text = '', value = '') {
  const o = document.createElement('option');
  o.textContent = text;
  o.value = value;
  return o;
});

type Flow = Extract<WorkerOut, { kind: 'flow' }>;
const flow = (capture: Partial<Flow['capture']>): Flow => ({
  kind: 'flow', coin: 'BTC', rows: [], basisVenue: null, context: [], venues: [],
  capture: { state: 'ready', recording: false, retainedMs: 0, events: 0, rejected: 0, duplicates: 0, late: 0,
    unlinked: 0, gaps: 0, ...capture },
} as unknown as Flow);

function setup() {
  const [f, r, s] = [1, 2, 3].map(() => document.createElement('div'));
  const calls: boolean[] = [];
  const ui = mountResearch(f!, r!, s!, false, on => calls.push(on));
  return { ui, replay: r!, study: s!, calls };
}
const button = (p: HTMLElement) => p.querySelector<HTMLButtonElement>('[data-record]')!;
const note = (p: HTMLElement) => p.querySelector<HTMLElement>('[data-retention]')!;

describe('Record button', () => {
  it('asks for the opposite of the capture state, not of its own label', () => {
    const { ui, replay, calls } = setup();
    ui.update(flow({ recording: false }));
    button(replay).textContent = 'Stop'; // a stale label must not decide
    button(replay).click();
    ui.update(flow({ recording: true }));
    button(replay).textContent = 'Record';
    button(replay).click();
    expect(calls).toEqual([true, false]);
  });
  it('is disabled with a reason on overflow, and the keeps-copy is replaced', () => {
    const { ui, replay, study } = setup();
    ui.update(flow({ state: 'overflow', recording: true, retainedMs: 5 * 60_000 }));
    for (const p of [replay, study]) {
      expect(button(p).disabled).toBe(true);
      expect(note(p).textContent).toContain('storage limit');
      expect(note(p).textContent).not.toContain('Recording keeps');
    }
  });
  it('is disabled with a reason on a storage error', () => {
    const { ui, replay } = setup();
    ui.update(flow({ state: 'storage error' }));
    expect(button(replay).disabled).toBe(true);
    expect(note(replay).textContent).toContain('could not save');
  });
  it('retentionCopy names the state', () => {
    expect(retentionCopy(true, 600_000, 'overflow')).toContain('storage limit');
    expect(retentionCopy(false, 0, 'storage error')).toContain('could not save');
    expect(retentionCopy(true, 600_000)).toBe('Recording keeps the last 10 minutes on this device.');
  });
});
