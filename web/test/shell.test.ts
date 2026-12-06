// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { VENUES } from '../src/config';
import { createStore } from '../src/app/state';
import { labSummary } from '../src/ui/labSummary';
import { mountDrawer } from '../src/ui/drawer';
import { mountFooter } from '../src/ui/footer';
import { mountTopbar } from '../src/ui/topbar';
import type { ScoreRow, Scorecard } from '../src/types';

const row = (type: string, o: Partial<ScoreRow> = {}): ScoreRow => ({
  coin: 'BTC', type: type as ScoreRow['type'], scope: null as ScoreRow['scope'], side: '*', bucket: '*',
  n: 60, blocks: 12, held_real: .4, held_placebo: .5, d_held: -.1, ci: [-.2, -.01], holdout_mean: -.1,
  verdict: 'worse', confirmed: true, swept_real: null, swept_placebo: null, rev15_median_bps: null,
  rev60_median_bps: null, pulled_share: null, ...o,
});
const card = (rows: ScoreRow[], source: Scorecard['source'] = 'grader'): Scorecard =>
  ({ version: 1, source, generated_ms: 0, window: { from_ms: 0, to_ms: 0, days: 30 }, rows });
const empty = card([], 'tape_reader');

describe('labSummary', () => {
  it('says so when no type has enough data', () => {
    expect(labSummary(null, empty, 'BTC')).toBe('No level type has enough data yet.');
    expect(labSummary(null, card([row('stop_cluster', { n: 5, verdict: 'too_few' })]), 'BTC'))
      .toBe('No level type has enough data yet.');
  });
  it('uses the singular for one type, and "none" for zero', () => {
    expect(labSummary(null, card([row('stop_cluster')]), 'BTC'))
      .toBe('Of 1 level type with enough data, 1 held less often than random and none held more often.');
  });
  it('counts many types from the reference when there is no live card', () => {
    const ref = card([row('stop_cluster'), row('round'), row('pivot', { verdict: 'beats', d_held: .1 }),
      row('liq_cluster', { verdict: 'unclear' }), row('wall', { n: 3, verdict: 'too_few' }),
      row('stop_cluster', { coin: 'ETH' })], 'tape_reader');
    expect(labSummary(null, ref, 'BTC'))
      .toBe('Of 4 level types with enough data, 2 held less often than random and 1 held more often.');
  });
  it('uses a live row only when confirmed, else the reference row', () => {
    const ref = card([row('stop_cluster', { verdict: 'unclear' })], 'tape_reader');
    const unconfirmed = card([row('stop_cluster', { confirmed: false })]);
    expect(labSummary(unconfirmed, ref, 'BTC'))
      .toContain('Of 1 level type with enough data, none held less often than random and none held more often.');
    expect(labSummary(card([row('stop_cluster')]), ref, 'BTC')).toContain('1 held less often than random');
  });
  it('adds early leads without counting them as random', () => {
    const live = card([row('stop_cluster', { confirmed: false }), row('round', { confirmed: false, verdict: 'beats' })]);
    expect(labSummary(live, empty, 'BTC')).toBe(
      'No level type has enough data yet. 2 more are early leads, not yet confirmed.');
    const ref = card([row('pivot')], 'tape_reader');
    expect(labSummary(card([row('stop_cluster', { confirmed: false })]), ref, 'BTC'))
      .toMatch(/ 1 more is an early lead, not yet confirmed\.$/);
  });
});

describe('labSummary early leads and the main count', () => {
  it('does not count a type twice when the reference row already speaks', () => {
    const ref = card([row('stop_cluster'), row('round', { verdict: 'unclear' })], 'tape_reader');
    const live = card([row('stop_cluster', { confirmed: false }), row('round', { confirmed: false })]);
    expect(labSummary(live, ref, 'BTC')).toBe('Of 2 level types with enough data, 1 held less often than random '
      + 'and none held more often. 1 more is an early lead, not yet confirmed.');
  });
});

describe('footer', () => {
  it('carries the disclaimer and the credit line', () => {
    const el = mountFooter();
    expect(el.textContent).toContain('Market data, not trade advice.');
    expect(el.textContent).toContain('Designed and specified by @Saurabhmishrra · built with Claude.');
  });
});

describe('drawer bar', () => {
  it('starts collapsed with six tabs in order, a summary and an Open the Lab button', () => {
    const store = createStore('BTC');
    const drawer = mountDrawer(store);
    expect([...drawer.el.querySelectorAll('[role=tab]')].map(t => t.textContent))
      .toEqual(['Lab', 'Flow', 'Study', 'Replay', 'Venues', 'Notes']);
    expect(drawer.el.dataset.open).toBe('false');
    expect(drawer.el.querySelector<HTMLElement>('.drawer-body')!.hidden).toBe(true);
    expect(drawer.el.querySelector('.drawer-toggle')!.textContent).toBe('Open the Lab');
    expect(drawer.el.querySelector('.drawer-summary')!.textContent).toContain('No level type has enough data yet.');
  });
  it('opens at the default fraction, shows the chosen tab, and collapses again', () => {
    const drawer = mountDrawer(createStore('BTC'));
    drawer.el.querySelector<HTMLButtonElement>('#tab-study')!.click();
    expect(drawer.el.dataset.open).toBe('true');
    expect(drawer.el.style.getPropertyValue('--drawer-h')).toBe('38vh');
    expect(drawer.panel('study').hidden).toBe(false);
    expect(drawer.panel('lab').hidden).toBe(true);
    drawer.el.querySelector<HTMLButtonElement>('.drawer-toggle')!.click();
    expect(drawer.el.dataset.open).toBe('false');
    drawer.el.querySelector<HTMLButtonElement>('.drawer-toggle')!.click();
    expect(drawer.el.dataset.open).toBe('true');
    expect(drawer.panel('study').hidden).toBe(false);
  });
  it('updates the summary when the reference card arrives', () => {
    const store = createStore('BTC');
    const drawer = mountDrawer(store);
    store.set({ reference: card([row('stop_cluster')], 'tape_reader') });
    expect(drawer.el.querySelector('.drawer-summary b')!.textContent).toBe('1 held less often than random');
    store.setCoin('ETH');
    expect(drawer.el.querySelector('.drawer-summary')!.textContent).toContain('No level type');
  });
});

describe('drawer behaviour', () => {
  const key = (el: HTMLElement, k: string) => el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }));

  it('keeps aria-expanded in step with the panel', () => {
    const drawer = mountDrawer(createStore('BTC'));
    const toggle = drawer.el.querySelector<HTMLButtonElement>('.drawer-toggle')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    toggle.click();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    toggle.click();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
  });

  it('closes on Escape and returns focus to the toggle', () => {
    const drawer = mountDrawer(createStore('BTC'));
    document.body.append(drawer.el);
    drawer.select('flow');
    key(drawer.el.querySelector<HTMLElement>('.drawer-body')!, 'Escape');
    expect(drawer.el.dataset.open).toBe('false');
    expect(document.activeElement).toBe(drawer.el.querySelector('.drawer-toggle'));
    drawer.el.remove();
  });

  it('roves between tabs with the arrow keys, in order and wrapping', () => {
    const drawer = mountDrawer(createStore('BTC'));
    document.body.append(drawer.el);
    const tab = (id: string) => drawer.el.querySelector<HTMLButtonElement>(`#tab-${id}`)!;
    key(tab('lab'), 'ArrowRight');
    expect(document.activeElement).toBe(tab('flow'));
    expect(drawer.panel('flow').hidden).toBe(false);
    key(tab('flow'), 'ArrowRight');
    expect(document.activeElement).toBe(tab('study'));
    key(tab('study'), 'ArrowLeft');
    key(tab('flow'), 'ArrowLeft');
    key(tab('lab'), 'ArrowLeft');
    expect(document.activeElement).toBe(tab('notes'));
    drawer.el.remove();
  });

  it('resizes with the keyboard on the grip', () => {
    const drawer = mountDrawer(createStore('BTC'));
    const grip = drawer.el.querySelector<HTMLElement>('.drawer-grip')!;
    const body = drawer.el.querySelector<HTMLElement>('.drawer-body')!;
    body.getBoundingClientRect = () => ({ height: 300 } as DOMRect);
    drawer.select('lab');
    key(grip, 'ArrowUp');
    expect(drawer.el.style.getPropertyValue('--drawer-h')).toBe('324px');
    key(grip, 'ArrowDown');
    expect(drawer.el.style.getPropertyValue('--drawer-h')).toBe('276px');
    expect(grip.getAttribute('aria-valuenow')).toBe('276');
  });

  it('fires research:change with the tab id, and with an empty id on close', () => {
    const drawer = mountDrawer(createStore('BTC'));
    const seen: string[] = [];
    drawer.el.addEventListener('research:change', e => seen.push((e as CustomEvent<string>).detail));
    drawer.select('replay');
    drawer.select('notes');
    drawer.el.querySelector<HTMLButtonElement>('.drawer-toggle')!.click();
    expect(seen).toEqual(['replay', 'notes', '']);
  });

  it('reopens the last tab from the toggle, and Open the Lab always opens Lab', () => {
    const drawer = mountDrawer(createStore('BTC'));
    const toggle = drawer.el.querySelector<HTMLButtonElement>('.drawer-toggle')!;
    const openLab = drawer.el.querySelector<HTMLButtonElement>('.drawer-open')!;
    expect(openLab.hidden).toBe(true);
    drawer.select('notes');
    toggle.click();
    expect(drawer.el.dataset.open).toBe('false');
    expect(toggle.textContent).toBe('Reopen Notes');
    expect(openLab.hidden).toBe(false);
    toggle.click();
    expect(drawer.panel('notes').hidden).toBe(false);
    toggle.click();
    openLab.click();
    expect(drawer.el.dataset.open).toBe('true');
    expect(drawer.panel('lab').hidden).toBe(false);
    expect(drawer.panel('notes').hidden).toBe(true);
  });

  it('redraws the summary only when its text changes', () => {
    const store = createStore('BTC');
    const drawer = mountDrawer(store);
    const summary = drawer.el.querySelector<HTMLElement>('.drawer-summary')!;
    let writes = 0;
    const original = summary.replaceChildren.bind(summary);
    summary.replaceChildren = (...nodes: (Node | string)[]) => { writes++; original(...nodes); };
    const remote = (g: number) => ({ levels: null, scorecard: card([row('stop_cluster')]), meta: null, state: 'ok' as const, g });
    store.set({ remote: remote(1) });
    store.set({ remote: remote(2) });
    expect(writes).toBe(1);
    store.set({ remote: { ...remote(3), scorecard: card([]) } });
    expect(writes).toBe(2);
  });
});

describe('top bar', () => {
  const MON_1410_UTC = Date.UTC(2026, 11, 7, 14, 10, 5);
  const pace = (ratio: number | null, usualPerMin: number | null) =>
    ({ kind: 'pace' as const, coin: 'BTC' as const, ratio, usualPerMin, livePerMin: 100 });

  it('counts live venues and names the quote in each lamp tooltip', () => {
    const store = createStore('BTC');
    const top = mountTopbar(store);
    expect(top.el.querySelector('.lamp-count')!.textContent).toBe(`0 of ${VENUES.length} venues live`);
    store.set({ statuses: [
      { id: 'kraken_spot', state: 'up', lagMs: 0, receivedMs: 0, exchangeMs: 0 },
      { id: 'binance_perp', state: 'up', lagMs: 0, receivedMs: 0, exchangeMs: 0 },
      { id: 'okx_perp', state: 'gap', lagMs: 0, receivedMs: 0, exchangeMs: 0 },
    ] });
    expect(top.el.querySelector('.lamp-count')!.textContent).toBe(`2 of ${VENUES.length} venues live`);
    const dots = top.el.querySelectorAll<HTMLElement>('.lamps i');
    expect(dots.length).toBe(VENUES.length);
    expect(top.el.querySelector<HTMLElement>('[data-venue=kraken_spot]')!.title).toBe('Kraken: live, USD prices');
    expect(top.el.querySelector<HTMLElement>('[data-venue=binance_perp]')!.title).toBe('Binance perp: live, USDT prices');
    expect(top.el.querySelector<HTMLElement>('[data-venue=okx_perp]')!.dataset.state).toBe('gap');
  });

  it('names the IST start of the current UTC hour in the pace caption', () => {
    const store = createStore('BTC');
    const top = mountTopbar(store);
    store.set({ pace: pace(1.4, 200) });
    top.tick(MON_1410_UTC, null);
    expect(top.el.querySelector('.pace-val')!.textContent).toBe('1.4×');
    expect(top.el.querySelector('.pace-cap')!.textContent).toBe('vs usual for Monday 19:30');
    expect(top.el.querySelector<HTMLElement>('.meter b')!.style.width).toBe(`${50 + 50 * Math.log2(1.4) / 2}%`);
    top.tick(Date.UTC(2026, 11, 7, 18, 45), null); // 00:15 IST Tuesday is still the 18:00 UTC bucket
    expect(top.el.querySelector('.pace-cap')!.textContent).toBe('vs usual for Monday 23:30');
    top.tick(Date.UTC(2026, 11, 7, 19, 5), null);
    expect(top.el.querySelector('.pace-cap')!.textContent).toBe('vs usual for Tuesday 00:30');
  });

  it('clamps the meter and handles the null pace states', () => {
    const store = createStore('BTC');
    const top = mountTopbar(store);
    const bar = top.el.querySelector<HTMLElement>('.meter b')!;
    store.set({ pace: pace(100, 200) });
    expect(bar.style.width).toBe('100%');
    store.set({ pace: pace(.001, 200) });
    expect(bar.style.width).toBe('4%');
    store.set({ pace: pace(null, null) });
    top.tick(MON_1410_UTC, null);
    expect(top.el.querySelector('.pace-val')!.textContent).toBe('–');
    expect(top.el.querySelector('.pace-cap')!.textContent).toBe('No baseline for this hour yet');
    store.set({ pace: pace(null, 200) });
    top.tick(MON_1410_UTC, null);
    expect(top.el.querySelector('.pace-cap')!.textContent).toBe('Warming up');
  });

  it('explains the pace measure in the tooltip, naming the reference venue', () => {
    const store = createStore('BTC');
    const top = mountTopbar(store);
    store.set({ referenceVenue: 'okx_perp' });
    expect(top.el.querySelector<HTMLElement>('.pace')!.title).toBe('Taker notional per minute on OKX perp over '
      + 'the last 5 minutes, against the usual rate for this hour of the week.');
  });

  it('shows the IST clock with session volatility, and the grader age', () => {
    const store = createStore('BTC');
    const top = mountTopbar(store);
    top.tick(MON_1410_UTC, .7);
    expect(top.el.querySelector('.clock-t')!.textContent).toBe('19:40:05 IST');
    expect(top.el.querySelector('.clock-v')!.textContent).toBe('Quiet hour, 0.7× usual volatility');
    expect(top.el.querySelector('.grader-text')!.textContent).toBe('Grader loading');
    const t0 = MON_1410_UTC - 4 * 60_000;
    const meta = { run_started_ms: 0, run_ended_ms: t0 } as never;
    const levels = { generated_ms: t0 } as never, scorecard = { generated_ms: t0 } as never;
    store.set({ remote: { levels, scorecard, meta, state: 'ok' } });
    top.tick(MON_1410_UTC, null);
    expect(top.el.querySelector('.grader-text')!.textContent).toBe('Grader updated 4 min ago');
    store.set({ remote: { levels, scorecard, meta, state: 'offline' } });
    top.tick(MON_1410_UTC, null);
    expect(top.el.querySelector('.grader-text')!.textContent).toBe('Grader offline, data 4 min old');
  });

  it('switches coin through the toggle', () => {
    const picked: string[] = [];
    const top = mountTopbar(createStore('BTC'), { onCoin: c => picked.push(c) });
    top.el.querySelector<HTMLButtonElement>('[data-coin=ETH]')!.click();
    expect(picked).toEqual(['ETH']);
    expect(top.el.querySelector('[data-coin=ETH]')!.getAttribute('aria-pressed')).toBe('true');
  });
});
