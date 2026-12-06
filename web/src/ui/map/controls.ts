import type { Coin } from '../../types';
import { fullPrice } from '../../app/ladderModel';
import type { ChartLayer, MapRenderer } from './renderer';

export function mountChartControls(panel: HTMLElement, map: MapRenderer, demo: boolean) {
  const head = panel.querySelector<HTMLElement>('.map-controls')!;
  head.innerHTML = `
    <div class="instrument">
      <strong data-market-pair>BTC</strong>
      <output data-market-price class="num">—</output>
      <span class="map-reference"></span>
    </div>
    <div class="chart-tools">
      <div class="chart-control" role="group" aria-label="Chart range">
        <button type="button" data-range="5">5m</button>
        <button type="button" data-range="15">15m</button>
        <button type="button" data-range="30">30m</button>
      </div>
      <div class="chart-control map-mode" role="group" aria-label="Depth colors">
        <button type="button" data-mode="size">Size</button>
        <button type="button" data-mode="sides">Bid / ask</button>
      </div>
      <div class="chart-control chart-layers" role="group" aria-label="Chart overlays">
        <button type="button" data-layer="trades" aria-pressed="true">Trades</button>
        <button type="button" data-layer="liquidations" aria-pressed="true">Liquidations</button>
        <button type="button" data-layer="levels" aria-pressed="true">Levels</button>
      </div>
      <button type="button" class="chart-fit" title="Follow the latest prices and fit the chart">Recenter</button>
    </div>`;
  const ranges = [...head.querySelectorAll<HTMLButtonElement>('[data-range]')];
  const modes = [...head.querySelectorAll<HTMLButtonElement>('[data-mode]')];
  const pair = head.querySelector<HTMLElement>('[data-market-pair]')!;
  const price = head.querySelector<HTMLOutputElement>('[data-market-price]')!;
  const reference = head.querySelector<HTMLElement>('.map-reference')!;
  const select = (buttons: HTMLButtonElement[], active: HTMLButtonElement | undefined) => {
    for (const button of buttons) button.setAttribute('aria-pressed', String(button === active));
  };
  select(ranges, ranges.find(button => Number(button.dataset.range) === (demo ? 15 : 5)));
  select(modes, modes[0]);
  for (const button of ranges) button.addEventListener('click', () => {
    select(ranges, button);
    map.setTimeWindow(Number(button.dataset.range) * 60_000);
  });
  for (const button of modes) button.addEventListener('click', () => {
    select(modes, button);
    map.setMode(button.dataset.mode === 'sides' ? 'sides' : 'size');
  });
  for (const button of head.querySelectorAll<HTMLButtonElement>('[data-layer]')) {
    button.addEventListener('click', () => {
      const enabled = button.getAttribute('aria-pressed') === 'true';
      button.setAttribute('aria-pressed', String(!enabled));
      map.setLayer(button.dataset.layer as ChartLayer, !enabled);
    });
  }
  head.querySelector('.chart-fit')!.addEventListener('click', () => map.goLive(true));

  return {
    setQuote(coin: Coin, value: number | null, venue: string) {
      pair.textContent = coin;
      price.value = value === null ? '—' : `$${fullPrice(value)}`;
      reference.textContent = venue;
    },
    clearRangeSelection() { select(ranges, undefined); },
  };
}
