import { isLiqCoin } from './liqmap';
import { candleSizeLabel } from '../../engine/candles';
import type { Coin } from '../../types';
import { fmtUsd } from '../../util/format';
import { fullPrice } from '../../app/ladderModel';
import { PHONE_QUERY } from '../phone';
import type { ChartLayer, MapRenderer } from './renderer';

/**
 * The chart header: a 36 px bar above the plot (coin, price, source, status, ranges, overlays, heat legend and
 * Back to live). `panel` is the map's root element; the header goes first in it. When the header cannot hold the
 * legend, the legend moves to `legendHost` (the left end of the time axis row) and comes back when there is room.
 */
export function mountChartControls(panel: HTMLElement, map: MapRenderer, demo: boolean, legendHost?: HTMLElement | null) {
  const header = document.createElement('div');
  header.className = 'chart-header';
  header.innerHTML = `
    <div class="map-market">
      <span class="coin" data-market-pair>BTC</span>
      <output class="px num" data-market-price>—</output>
      <span class="src map-reference"></span>
      <div class="map-status" data-tone="idle"><i></i><span></span></div>
      <span class="liq-readout num" data-liq-readout hidden></span>
    </div>
    <div class="map-toolbar">
      <div class="seg" role="group" aria-label="Chart range">
        <span class="range-label">Range</span>
        <button type="button" data-range="1">1m</button>
        <button type="button" data-range="5">5m</button>
        <button type="button" data-range="15">15m</button>
        <button type="button" data-range="30">30m</button>
        <button type="button" data-range="60">1h</button>
        <button type="button" data-range="240">4h</button>
        <button type="button" data-range="1440">24h</button>
      </div>
      <div class="seg" role="group" aria-label="Chart overlays">
        <button type="button" data-layer="trades" aria-pressed="true">Trades</button>
        <button type="button" data-layer="liquidations" aria-pressed="true">Liquidations</button>
        <button type="button" data-layer="sweeps" aria-pressed="true">Sweeps</button>
        <button type="button" data-layer="levels" aria-pressed="true">Levels</button>
        <button type="button" data-layer="liqmap" aria-pressed="true" title="Hyperliquid liquidation map: liquidation, stop and take-profit levels of tracked wallets (BTC and ETH)">Liq map</button>
        <button type="button" data-layer="sma" aria-pressed="true" title="Simple moving average of 20 consecutive candle closes at the displayed candle interval. Updates with the live candle.">SMA 20</button>
      </div>
    </div>
    <div class="legend" title="Heat: resting bids (green) and resting asks (red), dark to bright from the lowest to the highest size in view">
      <span class="legend-label">heat</span><b class="bids"></b><b class="asks"></b>
      <span class="num"><span data-legend-lo>$50K</span>–<span data-legend-hi>$6M</span></span>
    </div>
    <div class="seg" data-back-to-live hidden><button type="button" class="chart-live" title="Return to the latest data">Back to live</button></div>`;
  panel.prepend(header);
  const autoButton = document.createElement('button');
  autoButton.type = 'button';
  autoButton.className = 'price-auto';
  autoButton.title = 'Fit price to the visible data';
  autoButton.textContent = 'Auto';
  autoButton.hidden = true;
  panel.append(autoButton);
  const backToLive = header.querySelector<HTMLElement>('[data-back-to-live]')!;
  const ranges = [...header.querySelectorAll<HTMLButtonElement>('[data-range]')];
  const pair = header.querySelector<HTMLElement>('[data-market-pair]')!;
  const price = header.querySelector<HTMLOutputElement>('[data-market-price]')!;
  const source = header.querySelector<HTMLElement>('.map-reference')!;
  const status = header.querySelector<HTMLElement>('.map-status')!;
  const liqReadout = header.querySelector<HTMLElement>('[data-liq-readout]')!;
  const lo = header.querySelector<HTMLElement>('[data-legend-lo]')!;
  const hi = header.querySelector<HTMLElement>('[data-legend-hi]')!;
  const market = header.querySelector<HTMLElement>('.map-market')!;
  const legend = header.querySelector<HTMLElement>('.legend')!;
  fitLegend(header, market, legend, backToLive, legendHost ?? null);
  const select = (active: HTMLButtonElement | undefined) => {
    for (const button of ranges) button.setAttribute('aria-pressed', String(button === active));
  };
  select(ranges.find(button => Number(button.dataset.range) === (demo ? 15 : 30)));
  if (!demo) map.setTimeWindow(30 * 60_000);
  for (const button of ranges) button.addEventListener('click', () => {
    select(button);
    map.setTimeWindow(Number(button.dataset.range) * 60_000);
  });
  for (const button of header.querySelectorAll<HTMLButtonElement>('[data-layer]')) {
    button.addEventListener('click', () => {
      const enabled = button.getAttribute('aria-pressed') === 'true';
      button.setAttribute('aria-pressed', String(!enabled));
      map.setLayer(button.dataset.layer as ChartLayer, !enabled);
    });
  }
  backToLive.querySelector('button')!.addEventListener('click', () => map.goLive());
  autoButton.addEventListener('click', () => map.setAutoPrice(true));
  const liqButton = header.querySelector<HTMLButtonElement>('[data-layer="liqmap"]')!;
  const sma = header.querySelector<HTMLButtonElement>('[data-layer="sma"]')!;
  map.setHooks({
    average(value, ms) {
      const interval = candleSizeLabel(ms);
      sma.title = value === null ? `Waiting for 20 consecutive ${interval} candles`
        : `SMA 20 · ${interval} candles · latest ${fullPrice(value)} (includes the live close)`;
    },
    legend(low, high) { lo.textContent = fmtUsd(low); hi.textContent = fmtUsd(high); },
    mode(m) { backToLive.hidden = m.live; autoButton.hidden = m.autoPrice; },
    liq({ text, stale, minutes, hasTime }) {
      liqReadout.hidden = text === null;
      liqReadout.dataset.stale = String(stale);
      liqReadout.textContent = text === null ? '' : !hasTime ? text : `${text} · ${stale ? 'stale ' : ''}${minutes} min`;
      liqReadout.title = 'Tracked Hyperliquid wallets: long and short notional, and the share of each side currently in profit';
    },
    status(text, tone) { status.dataset.tone = tone; status.querySelector('span')!.textContent = text; },
  });

  return {
    setQuote(coin: Coin, value: number | null) {
      pair.textContent = coin;
      liqButton.hidden = !isLiqCoin(coin);
      price.value = value === null ? '—' : fullPrice(value);
    },
    /** The reference venue and what the candles are, e.g. "Binance perp · 1m". */
    setSource(text: string) { source.textContent = text; },
    clearRangeSelection() { select(undefined); },
  };
}

const HEADER_PAD = 24, HEADER_GAP = 12, REFIT_SLACK = 8;

/**
 * Measures the header and puts the legend where it fits: in the header while the other controls leave room for it,
 * else in `host` (the left end of the time axis row). Runs when the header or its parts change size. On the phone the
 * header wraps instead, so the legend stays put.
 */
function fitLegend(header: HTMLElement, market: HTMLElement, legend: HTMLElement, back: HTMLElement, host: HTMLElement | null) {
  if (!host || typeof ResizeObserver === 'undefined') return;
  const toolbar = header.querySelector<HTMLElement>('.map-toolbar')!;
  let legendWidth = 0;
  const fit = () => {
    const phone = typeof matchMedia === 'function' && matchMedia(PHONE_QUERY).matches;
    const inHeader = legend.parentElement === header;
    if (inHeader) legendWidth = legend.offsetWidth || legendWidth;
    // The market block stretches to fill the bar, so add its parts up (the source may be cut short, its text is not).
    const natural = [...market.children].reduce((sum, el) => sum + el.scrollWidth, 0) + 10 * (market.children.length - 1);
    const parts = back.hidden ? [natural, toolbar.offsetWidth] : [natural, toolbar.offsetWidth, back.offsetWidth];
    const used = parts.reduce((sum, w) => sum + w, 0) + HEADER_GAP * parts.length;
    const room = header.clientWidth - HEADER_PAD;
    if (phone || !room) {
      if (!inHeader) header.insertBefore(legend, back);
      return;
    }
    if (inHeader && used + legendWidth > room) host.append(legend);
    else if (!inHeader && used + legendWidth + REFIT_SLACK <= room) header.insertBefore(legend, back);
  };
  const observer = new ResizeObserver(fit);
  for (const el of [header, market, toolbar, back]) observer.observe(el);
  // The market block fills the bar, so its box does not change when its text does: watch the text too.
  if (typeof MutationObserver !== 'undefined') {
    new MutationObserver(fit).observe(header, { childList: true, characterData: true, subtree: true });
  }
}
