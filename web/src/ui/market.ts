import { VENUES } from '../config';
import type { Trade, VenueId } from '../types';
import type { DepthQuote } from '../worker/protocol';
import { fmtUsd } from '../util/format';
import { fullPrice } from '../app/ladderModel';

const labelFor = Object.fromEntries(VENUES.map(v => [v.id, v.label])) as Partial<Record<VenueId, string>>;
const short: Partial<Record<VenueId, string>> = { binance_perp: 'BN perp', binance_spot: 'BN spot',
  bybit_perp: 'Bybit', okx_perp: 'OKX', coinbase_spot: 'CB', hyperliquid_perp: 'HL',
  bybit_spot: 'Bybit spot', okx_spot: 'OKX spot', bitget_perp: 'Bitget',
  deribit_perp: 'Deribit', kraken_spot: 'Kraken', bitfinex_spot: 'Bitfinex' };
const tapeTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
const TAPE_LIMIT = 40;

export function mountMarket() {
  const el = document.createElement('aside');
  el.className = 'market';
  el.setAttribute('aria-label', 'Market data');
  el.innerHTML = `
    <div class="market-tabs" role="group" aria-label="Market panel">
      <button type="button" aria-pressed="true" data-pane="book">Book &amp; Tape</button>
      <button type="button" aria-pressed="false" data-pane="levels">Levels</button>
    </div>
    <div class="market-book-tape">
      <section class="market-section market-book">
        <div class="market-heading"><h2>Order book</h2><select aria-label="Order book venue"></select></div>
        <div class="book-heading num"><span>Price</span><span>Resting size</span></div>
        <div class="book-body"></div>
      </section>
      <section class="market-section market-tape">
        <div class="market-heading">
          <h2>Time &amp; Sales</h2>
          <div class="tape-tools">
            <span class="tape-zone">IST</span>
            <select aria-label="Tape trade size"><option value="all">All prints</option><option value="large">Large prints</option></select>
          </div>
        </div>
        <div class="tape-heading num"><span>Time</span><span>Venue</span><span>Price</span><span>Size</span></div>
        <div class="tape-body"></div>
      </section>
    </div>
    <div class="market-levels" hidden></div>`;
  const panels = el.querySelector<HTMLElement>('.market-book-tape')!;
  const levels = el.querySelector<HTMLElement>('.market-levels')!;
  const select = el.querySelector<HTMLSelectElement>('.market-book select')!;
  const tapeFilter = el.querySelector<HTMLSelectElement>('.market-tape select')!;
  const body = el.querySelector<HTMLElement>('.book-body')!;
  const tape = el.querySelector<HTMLElement>('.tape-body')!;
  const tabs = el.querySelectorAll<HTMLButtonElement>('.market-tabs button');

  for (const tab of tabs) tab.addEventListener('click', () => {
    tabs.forEach(b => b.setAttribute('aria-pressed', String(b === tab)));
    levels.hidden = tab.dataset.pane !== 'levels';
    panels.hidden = !levels.hidden;
  });
  const option = new Option('Auto venue', '');
  select.append(option, ...VENUES.map(v => new Option(v.label, v.id)));

  let depth: DepthQuote[] = [];
  let trades: Trade[] = [];
  let largeTrades: Trade[] = [];
  const askTitle = 'Asks';
  const bidTitle = 'Bids';

  function empty(root: HTMLElement, message: string) {
    const placeholder = document.createElement('p');
    placeholder.className = 'market-placeholder';
    placeholder.textContent = message;
    root.replaceChildren(placeholder);
  }

  function renderBook() {
    const book = select.value ? depth.find(b => b.venue === select.value) : depth[0];
    if (!book || !book.asks.length || !book.bids.length) {
      empty(body, select.value ? 'Waiting for this venue’s book' : 'Waiting for order book data');
      return;
    }
    const bids = book.bids.slice(0, 7);
    const asks = book.asks.slice(0, 7);
    const max = Math.max(...[...bids, ...asks].map(([price, size]) => price * size));
    function side(orders: DepthQuote['asks'], style: 'ask' | 'bid', title: string) {
      const list = document.createElement('div');
      list.className = `book-side ${style}`;
      list.setAttribute('aria-label', title);
      list.append(...orders.map(([price, size]) => {
        const row = document.createElement('div');
        row.className = 'book-quote num';
        row.style.setProperty('--size', `${price * size / max * 100}%`);
        const px = document.createElement('span');
        px.textContent = fullPrice(price);
        const usd = document.createElement('span');
        usd.textContent = fmtUsd(price * size);
        row.append(px, usd);
        return row;
      }));
      return list;
    }
    const center = document.createElement('div');
    center.className = 'book-spread num';
    const spread = (asks[0]![0] - bids[0]![0]) / ((asks[0]![0] + bids[0]![0]) / 2) * 10_000;
    center.textContent = `${labelFor[book.venue]} · ${spread.toFixed(2)} bps spread`;
    body.replaceChildren(side(asks.reverse(), 'ask', askTitle), center, side(bids, 'bid', bidTitle));
  }

  function renderTape() {
    const large = tapeFilter.value === 'large';
    const shown = large ? largeTrades : trades;
    if (!shown.length) {
      empty(tape, large ? 'Waiting for large prints' : 'Waiting for trades');
      return;
    }
    const scrollTop = tape.scrollTop;
    tape.replaceChildren(...shown.map(trade => {
      const row = document.createElement('div');
      row.className = `tape-print num taker-${trade.side}`;
      row.setAttribute('aria-label', `${trade.side === 'buy' ? 'Buy' : 'Sell'} trade on ${labelFor[trade.venue]}`);
      for (const value of [tapeTime.format(trade.t), short[trade.venue] ?? trade.venue, fullPrice(trade.px), fmtUsd(trade.usd)]) {
        const cell = document.createElement('span');
        cell.textContent = value;
        row.append(cell);
      }
      return row;
    }));
    if (scrollTop > 16) tape.scrollTop = scrollTop;
  }

  select.addEventListener('change', renderBook);
  tapeFilter.addEventListener('change', renderTape);
  renderBook();
  renderTape();
  function newest(previous: Trade[], items: Trade[]) {
    return [...items, ...previous].sort((a, b) => b.t - a.t).slice(0, TAPE_LIMIT);
  }

  return { el, levels,
    setDepth(rows: DepthQuote[]) { depth = rows; renderBook(); },
    addTrades(items: Trade[]) {
      if (!items.length) return;
      trades = newest(trades, items);
      if (tapeFilter.value !== 'large') renderTape();
    },
    addLargeTrades(items: Trade[]) {
      if (!items.length) return;
      largeTrades = newest(largeTrades, items);
      if (tapeFilter.value === 'large') renderTape();
    },
    reset() { depth = []; trades = []; largeTrades = []; renderBook(); renderTape(); },
  };
}
