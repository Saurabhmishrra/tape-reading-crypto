import { COINS, VENUES } from '../config';
import type { Coin } from '../types';

export interface TopbarHandle {
  el: HTMLElement;
  setCoin(c: Coin): void;
  setClock(text: string): void;
  setAge(text: string, state: 'live' | 'stale' | 'offline'): void;
  setBookCount(count: number, demo?: boolean): void;
  setLamp(id: string, state: 'ok' | 'warn' | 'off'): void;
}

export function mountTopbar(onCoin: (c: Coin) => void): TopbarHandle {
  const el = document.createElement('header');
  el.className = 'topbar';
  el.innerHTML = `
    <div class="wordmark" aria-label="Tape reading-Crypto"><span class="wm-mark" aria-hidden="true"></span>Tape reading<span class="wm-dash">-</span>Crypto</div>
    <div class="coin-switch" role="group" aria-label="Coin"></div>
    <div class="books-status"><ul class="lamps" aria-label="Venue status"></ul><span class="book-count num"></span></div>
    <div class="spacer"></div>
    <button type="button" class="research-link">Lab</button>
    <div class="clock num" data-slot="clock" title="Session clock">--:-- IST</div>
    <div class="age" data-state="offline" data-slot="age"><span class="age-dot"></span><span class="num age-text">no data yet</span></div>`;

  const sw = el.querySelector<HTMLElement>('.coin-switch')!;
  for (const c of COINS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = c;
    b.dataset.coin = c;
    b.setAttribute('aria-pressed', String(c === 'BTC'));
    b.addEventListener('click', () => { handle.setCoin(c); onCoin(c); });
    sw.append(b);
  }
  const lamps = el.querySelector<HTMLElement>('.lamps')!;
  for (const v of VENUES) {
    const li = document.createElement('li');
    li.dataset.venue = v.id;
    li.dataset.state = 'off';
    li.title = v.label;
    li.innerHTML = `<span class="lamp"></span><span class="lamp-name">${v.label}</span>`;
    lamps.append(li);
  }
  const handle: TopbarHandle = {
    el,
    setCoin(c) {
      sw.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.coin === c)));
    },
    setClock(t) { el.querySelector('[data-slot=clock]')!.textContent = t; },
    setAge(t, state) {
      const a = el.querySelector<HTMLElement>('[data-slot=age]')!;
      a.dataset.state = state;
      a.querySelector('.age-text')!.textContent = t;
    },
    setBookCount(count, demo = false) {
      const status = el.querySelector('.book-count')!;
      status.textContent = demo ? '' : `${count}/${VENUES.length} books`;
    },
    setLamp(id, state) {
      const li = lamps.querySelector<HTMLElement>(`[data-venue="${id}"]`);
      if (li) li.dataset.state = state;
    },
  };
  return handle;
}
