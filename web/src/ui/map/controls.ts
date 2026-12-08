import type { Coin } from '../../types';
import { fmtUsd } from '../../util/format';
import { fullPrice } from '../../app/ladderModel';
import type { ChartLayer, MapRenderer } from './renderer';

/**
 * The map's overlays, all DOM on top of the canvas: the HUD (coin, price, source), the legend, the status line
 * and the quiet toolbar at the top right. `panel` is the map's root element.
 */
export function mountChartControls(panel: HTMLElement, map: MapRenderer, demo: boolean) {
  const overlay = document.createElement('div');
  overlay.className = 'map-overlay';
  overlay.innerHTML = `
    <div class="map-head">
      <div class="map-market">
        <div class="hud">
          <span class="coin" data-market-pair>BTC</span>
          <output class="px num" data-market-price>—</output>
          <span class="src map-reference"></span>
        </div>
        <div class="map-status" data-tone="idle"><i></i><span></span></div>
      </div>
      <div class="map-toolbar">
        <div class="seg" role="group" aria-label="Chart range">
          <button type="button" data-range="15">15m</button>
          <button type="button" data-range="30">30m</button>
          <button type="button" data-range="60">1h</button>
          <button type="button" data-range="240">4h</button>
        </div>
        <div class="seg" role="group" aria-label="Chart overlays">
          <button type="button" data-layer="trades" aria-pressed="true">Trades</button>
          <button type="button" data-layer="liquidations" aria-pressed="true">Liquidations</button>
          <button type="button" data-layer="levels" aria-pressed="true">Levels</button>
        </div>
        <div class="seg" data-back-to-live hidden><button type="button" class="chart-live" title="Return to the latest data">Back to live</button></div>
      </div>
    </div>
    <div class="legend">
      <span class="legend-group">Resting bids <b class="bids"></b></span>
      <span class="legend-group">Resting asks <b class="asks"></b></span>
      <span class="legend-group"><span class="num" data-legend-lo>$50K</span> to <span class="num" data-legend-hi>$6M</span></span>
    </div>`;
  panel.append(overlay);
  const autoButton = document.createElement('button');
  autoButton.type = 'button';
  autoButton.className = 'price-auto';
  autoButton.title = 'Fit price to the visible data';
  autoButton.textContent = 'Auto';
  autoButton.hidden = true;
  panel.append(autoButton);
  const backToLive = overlay.querySelector<HTMLElement>('[data-back-to-live]')!;
  const ranges = [...overlay.querySelectorAll<HTMLButtonElement>('[data-range]')];
  const pair = overlay.querySelector<HTMLElement>('[data-market-pair]')!;
  const price = overlay.querySelector<HTMLOutputElement>('[data-market-price]')!;
  const source = overlay.querySelector<HTMLElement>('.map-reference')!;
  const status = overlay.querySelector<HTMLElement>('.map-status')!;
  const lo = overlay.querySelector<HTMLElement>('[data-legend-lo]')!;
  const hi = overlay.querySelector<HTMLElement>('[data-legend-hi]')!;
  const head = overlay.querySelector<HTMLElement>('.map-head')!;
  const toolbar = head.querySelector<HTMLElement>('.map-toolbar')!;
  const toolbarLayout = new ResizeObserver(() => {
    map.setLevelLabelTop(toolbar.getBoundingClientRect().bottom - panel.getBoundingClientRect().top);
  });
  toolbarLayout.observe(head);
  toolbarLayout.observe(toolbar);
  const select = (active: HTMLButtonElement | undefined) => {
    for (const button of ranges) button.setAttribute('aria-pressed', String(button === active));
  };
  select(ranges.find(button => Number(button.dataset.range) === (demo ? 15 : 30)));
  if (!demo) map.setTimeWindow(30 * 60_000);
  for (const button of ranges) button.addEventListener('click', () => {
    select(button);
    map.setTimeWindow(Number(button.dataset.range) * 60_000);
  });
  for (const button of overlay.querySelectorAll<HTMLButtonElement>('[data-layer]')) {
    button.addEventListener('click', () => {
      const enabled = button.getAttribute('aria-pressed') === 'true';
      button.setAttribute('aria-pressed', String(!enabled));
      map.setLayer(button.dataset.layer as ChartLayer, !enabled);
    });
  }
  backToLive.querySelector('button')!.addEventListener('click', () => map.goLive());
  autoButton.addEventListener('click', () => map.setAutoPrice(true));
  map.setHooks({
    legend(low, high) { lo.textContent = fmtUsd(low); hi.textContent = fmtUsd(high); },
    mode(m) { backToLive.hidden = m.live; autoButton.hidden = m.autoPrice; },
    status(text, tone) { status.dataset.tone = tone; status.querySelector('span')!.textContent = text; },
  });

  return {
    setQuote(coin: Coin, value: number | null) {
      pair.textContent = coin;
      price.value = value === null ? '—' : fullPrice(value);
    },
    /** The reference venue and what the candles are, e.g. "Binance perp, 1-minute candles". */
    setSource(text: string) { source.textContent = text; },
    clearRangeSelection() { select(undefined); },
  };
}
