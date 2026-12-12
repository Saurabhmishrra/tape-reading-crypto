import type { Scorecard } from '../types';
import { VENUES } from '../config';
import { fmtPts } from '../util/format';
import { TYPE_NAME } from './map/levels';

const GRAVEYARD: Array<[string, string]> = [
  ['Funding as a contrarian signal', 'Sep 2026'],
  ['Donchian breakouts', 'Sep 2026'],
  ['Hour-of-day return seasonality', 'Sep 2026'],
  ['"Global M2 leads BTC"', 'Sep 2026'],
  ['Fed net liquidity', 'Sep 2026'],
  ['Exchange netflows', 'Sep 2026'],
  ['VIX level', 'Sep 2026'],
  ['Stablecoin supply growth', 'Sep 2026'],
  ['Every CPR pattern (narrow, developing, virgin, overshoot): placebo levels bounced identically', 'Sep 2026'],
  ['MA-reclaim scalps: the entry itself was negatively predictive', 'Sep 2026'],
  ['RSI range shifts: no edge, and it decays after 2022', 'Sep 2026'],
  ['Fading liquidations, OI flushes and stop sweeps (tape_reader)', 'Dec 2026'],
];

const HEADLINE: Array<['BTC' | 'ETH', 'forced_flow' | 'stop_cluster' | 'wall' | 'pivot']> = [
  ['BTC', 'forced_flow'], ['BTC', 'stop_cluster'], ['BTC', 'wall'], ['BTC', 'pivot'],
  ['ETH', 'wall'], ['ETH', 'pivot'],
];

const pct = (v: number) => `${Math.round(v * 100)}%`;

function headlineTable(ref: Scorecard | null, offline: boolean): string {
  if (!ref) return offline ? '<p class="placeholder">The reference sample is unavailable.</p>'
    : '<p class="placeholder">Reference numbers are loading.</p>';
  const rows = HEADLINE.map(([coin, type]) => {
    const r = ref.rows.find((x) => x.coin === coin && x.type === type && (x.scope === 'everyone' || x.scope === null) && x.side === '*' && x.bucket === '*');
    if (!r) return '';
    return `<tr><td>${coin} ${TYPE_NAME[type]}</td><td class="num">${pct(r.held_real)} vs ${pct(r.held_placebo)}</td><td class="num">${fmtPts(r.d_held)}</td><td class="num">${r.n}</td></tr>`;
  }).join('');
  return `<table class="notes-table"><thead><tr><th>Level</th><th>Held, real vs random</th><th>Difference</th><th>n</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function venueList(): string {
  const item = (v: typeof VENUES[number]) => `<li><span class="vn"></span>${v.quote === 'USD' ? ' <span class="venue-quote">USD</span>' : ''}</li>`;
  return `<ul class="notes-venues">${VENUES.map(item).join('')}</ul>`;
}

/** Static copy; the reference table is filled from reference.json. */
export function renderNotes(panel: HTMLElement, ref: Scorecard | null, offline = false): void {
  panel.classList.add('notes');
  panel.innerHTML = `
    <section>
      <h3>The 12 venues</h3>
      <p>The chart reads public books and trades from six perpetual venues and six spot venues, in this order. The flow panes under it (cumulative volume delta, open interest line) use the same venues for volume delta and Binance and Bybit for the open interest line.</p>
      ${venueList()}
      <p>USD venues are drawn at their own prices, a few bps off the USDT books. They are marked USD here and in the Venues panel.</p>
    </section>
    <section>
      <h3>The CVD pane</h3>
      <p>The first pane draws spot and perp cumulative volume delta on one chart: perp in white, spot in orange. Both lines start at zero at the left edge of the view. Perp is usually about ten times spot, so each line is scaled to its own range in view; the shapes and timing compare, while the tags beside the lines and the numbers in the title row are real dollars. When one line turns first and the other follows, the first one is leading.</p>
    </section>
    <section>
      <h3>Open interest by venue</h3>
      <p>The table under the time axis is a snapshot, not part of the time scale. It lists the open interest of each perpetual venue in coins, largest first, with each venue's share of the total. The 5-minute change compares the latest figure with one at least five minutes older, taken since this page opened, so it reads a dash for the first five minutes. A venue that has not reported lately shows dashes and is left out of the share and the total. Open interest is the amount of contracts still open, not a count of buyers or sellers.</p>
    </section>
    <section>
      <h3>Reference sample</h3>
      <p>Before this page had any data of its own, the same grading was run on tape_reader's episodes from 24 Nov to 6 Dec 2026. It is one regime: the 3–5 Dec crash. Read the numbers below as what happened in that window, not as a law.</p>
      <p>Corrected on 11 Dec 2026. tape_reader counted a liquidation or stop cluster that price was already inside as swept on its first trade, which made those clusters look far weaker than random. Those episodes and their random levels are now left out, and the clusters grade about the same as random. A wall pulled before price arrived is left out of the hold comparison, because a random level cannot be pulled, and the pulled share is shown on its own.</p>
      ${headlineTable(ref, offline)}
    </section>
    <section>
      <h3>The graveyard</h3>
      <p>Ideas tested out of sample that did not survive. The page grades its own ideas the same way.</p>
      <ul class="graveyard">${GRAVEYARD.map(([t, d]) => `<li><span>${t}</span><span class="num">${d}</span></li>`).join('')}</ul>
    </section>
    <section>
      <h3>How grading works</h3>
      <ul>
        <li>A level counts as approached when price comes within 0.3% of it.</li>
        <li>Each real level gets 3 placebo levels at ±20% of the same distance from price, tracked the same way.</li>
        <li>A hold includes a 0.3% reversal before price reaches the level. The live grader checks the 60 minutes after the approach candle. Even a recorded touch within 0.05% does not establish a fill.</li>
        <li>A reversal needs prices in a known order. The high and low of one minute alone cannot confirm it. The live sample starts with this rule.</li>
        <li>Click a level for its source, distance, observation age and family sample. Level behaviour compares first reactions in complete groups. The touch-only view changes the denominator and can select different approaches in the two samples.</li>
        <li>A sweep and reclaim in the Lab is a price recovery after a break. Tape sweeps describe rapid trading across prices. The two can occur independently.</li>
        <li>Wallet levels expire after 15 minutes. Stop and take-profit estimates require an exit order and a matching position. Coverage can fall between wallet polls. The Venues panel reports recent order checks separately from the share of open interest. Stops and liquidations can refer to the same position.</li>
        <li>A sweep requires same-side trades moving through prices on a single venue within 100 ms. A large trade at one price remains a print.</li>
        <li>The difference in held rate (real minus placebo) gets a 95% interval from a 6-hour block bootstrap, which resamples whole 6-hour windows so neighbouring episodes are not counted as independent.</li>
        <li>The oldest 70% of six-hour blocks are the discovery set and the newest 30% are held out. A result is exploratory when the discovery interval excludes 0.</li>
        <li>A grade needs n ≥ 20 pairs. With fewer, the page says "collecting n of 20" and shows no number.</li>
        <li>Confirmation discards overlapping outcomes and leaves a six-hour gap between discovery and holdout. At least five UTC days of held-out outcomes must pass a one-sided t-test in the discovery direction, with variance inflation for serial dependence and Holm correction across exploratory rows. Historical results stay neutral on the map. The Lab shows their direction and sample size.</li>
      </ul>
    </section>
    <section><h3>Visitor settings</h3><p>Tape uses a random browser ID to count unique viewers. <a href="./analytics.html">Manage analytics for this browser</a></p></section>`;
  const labels = panel.querySelectorAll<HTMLElement>('.notes-venues .vn');
  VENUES.forEach((v, i) => { labels[i]!.textContent = v.label; });
}
