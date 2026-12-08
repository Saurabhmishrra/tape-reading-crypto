// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { VENUES } from '../src/config';
import { renderNotes } from '../src/ui/notes';

function notes() {
  const panel = document.createElement('div');
  renderNotes(panel, null);
  return panel;
}

describe('Notes copy', () => {
  it('lists the 12 venues and marks the USD ones', () => {
    const panel = notes();
    const items = [...panel.querySelectorAll<HTMLElement>('.notes-venues li')];
    expect(items.map(li => li.querySelector('.vn')!.textContent)).toEqual(VENUES.map(v => v.label));
    for (const [i, v] of VENUES.entries()) {
      const tag = items[i]!.querySelector('.venue-quote')?.textContent;
      expect(tag).toBe(v.quote === 'USD' ? 'USD' : undefined);
    }
    expect(panel.textContent).toContain('USD venues are drawn at their own prices, a few bps off the USDT books.');
  });

  it('states the confirmation rule as built, and describes protection against overlap', () => {
    const text = notes().textContent!;
    expect(text).toContain('discards overlapping outcomes');
    expect(text).toContain('At least five UTC days');
    expect(text).toContain('one-sided t-test');
    expect(text).toContain('Holm');
    expect(text).not.toContain('block-bootstrap mean');
  });

  it('keeps the graveyard and the reference-sample copy', () => {
    const panel = notes();
    expect(panel.textContent).toContain('The graveyard');
    expect(panel.querySelectorAll('.graveyard li').length).toBeGreaterThan(8);
    expect(panel.textContent).toContain('Reference sample');
    expect(panel.textContent).toContain('3–5 Dec crash');
  });

  it('writes no trade calls', () => {
    expect(notes().textContent!.toLowerCase()).not.toMatch(/buy here|go long|go short|stop-loss|take profit/);
  });

  it('describes the chart and its flow panes, not the removed strip', () => {
    const text = notes().textContent!;
    expect(text).not.toMatch(/the strip/i);
    expect(text).toContain('The chart reads public books and trades');
    expect(text).toContain('flow panes');
  });
});
