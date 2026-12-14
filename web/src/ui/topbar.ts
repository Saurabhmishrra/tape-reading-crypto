import { COINS, STALE_AFTER_MIN, VENUES } from '../config';
import { gradeUpdatedAt, offlineLabel } from '../data/remote';
import { sessionLabel } from '../session/clock';
import type { Store } from '../app/state';
import type { Coin } from '../types';
import { THRESHOLDS, loadPrefs, savePrefs } from '../sound/fills';
import { fmtUsd, oiFormat } from '../util/format';
import { isGraderCoin, marketFor, readMarketTotals, TOTAL_MAX_AGE, type MarketTotal, type MarketCatalog } from '../data/markets';

/** What the top bar needs from the fill sound player. */
export interface SoundControl { setEnabled(on: boolean): boolean | void; setThreshold(usd: number): void; setVolume(v: number): void }

export interface TopbarHandle {
  el: HTMLElement;
  setCoin(c: Coin): void;
  setMarkets(catalog: MarketCatalog): void;
  setTotals(raw: unknown): void;
  setLiveTotal(coin: Coin, point: MarketTotal | null): void;
  /** Redraws the clock, pace caption and grader age. `volRatio` is this hour's volatility against the usual. */
  tick(now: number, volRatio: number | null): void;
}

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const IST_MS = 330 * 60_000;
const two = (n: number) => String(n).padStart(2, '0');
const STATE_WORD = { up: 'live', gap: 'gap', down: 'down', unlisted: 'unlisted for this market' } as const;
const label = Object.fromEntries(VENUES.map(v => [v.id, v.label]));

/** IST start of the UTC hour that holds `now`, e.g. "Monday 19:30". The baseline buckets by UTC hour, so it starts at :30 IST. */
export function paceCaptionSlot(now: number): string {
  const d = new Date(Math.floor(now / 3_600_000) * 3_600_000 + IST_MS);
  return `${DAYS[d.getUTCDay()]} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}`;
}

export function istClock(now: number): string {
  const d = new Date(now + IST_MS);
  return `${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())} IST`;
}

export function mountTopbar(store: Store, opts: { onCoin?: (c: Coin) => void; demo?: boolean; sound?: SoundControl } = {}): TopbarHandle {
  const el = document.createElement('header');
  el.className = 'topbar';
  el.innerHTML = `
    <div class="mark" aria-label="Tape reading">
      <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><rect x="1" y="6" width="2" height="6" fill="#1FCB7A"/><rect x="5" y="2" width="2" height="9" fill="#1FCB7A"/><rect x="9" y="9" width="2" height="8" fill="#F2475B"/><rect x="13" y="5" width="2" height="5" fill="#1FCB7A"/></svg>
      <span>Tape reading</span>
    </div>
    <select class="coin-switch" aria-label="Market"></select>
    <div class="lamps"><span class="lamp-dots" role="list" aria-label="Venue status"></span><span class="lamp-count"></span></div>
    <div class="pace">
      <span class="lbl">Tape pace</span>
      <span class="pace-val num">–</span>
      <span class="meter" aria-hidden="true"><b></b><s></s></span>
      <span class="pace-cap"></span>
    </div>
    <div class="clock"><span class="clock-t num">--:--:-- IST</span><span class="clock-v"></span></div>
    <div class="grader" data-state="offline"><i></i><span class="grader-text"></span></div>`;

  if (opts.sound) {
    const sound = opts.sound;
    const prefs = loadPrefs();
    const box = document.createElement('div');
    box.className = 'sound';
    box.innerHTML = `
      <button type="button" class="sound-btn" aria-pressed="false" aria-label="Sound" title="Sound off"><svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 6h3l4-3v10l-4-3H2z" fill="currentColor"/><path class="waves" d="M11 5.5a3.5 3.5 0 0 1 0 5M12.8 3.8a6 6 0 0 1 0 8.4" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg><span class="sound-txt">Sound off</span></button>
      <label class="sound-thr"><span>Fills over</span><select aria-label="Fills over"></select></label>
      <input class="sound-vol" type="range" min="0" max="1" step="0.05" aria-label="Volume">`;
    const btn = box.querySelector<HTMLButtonElement>('.sound-btn')!;
    const sel = box.querySelector<HTMLSelectElement>('select')!;
    const vol = box.querySelector<HTMLInputElement>('.sound-vol')!;
    for (const t of THRESHOLDS) {
      const o = document.createElement('option');
      o.value = String(t); o.textContent = fmtUsd(t);
      sel.append(o);
    }
    sel.value = String(prefs.thr);
    vol.value = String(prefs.vol);
    sound.setThreshold(prefs.thr);
    sound.setVolume(prefs.vol);
    let on = false;
    btn.addEventListener('click', () => {
      const result = sound.setEnabled(!on);
      on = result === undefined ? !on : result;
      btn.setAttribute('aria-pressed', String(on));
      const text = on ? 'Sound on' : 'Sound off';
      btn.title = text;
      btn.querySelector('.sound-txt')!.textContent = text;
    });
    sel.addEventListener('change', () => {
      sound.setThreshold(Number(sel.value));
      savePrefs({ thr: Number(sel.value), vol: Number(vol.value) });
    });
    vol.addEventListener('input', () => {
      sound.setVolume(Number(vol.value));
      savePrefs({ thr: Number(sel.value), vol: Number(vol.value) });
    });
    el.append(box);
  }

  const sw = el.querySelector<HTMLSelectElement>('.coin-switch')!;
  let catalog: MarketCatalog | null = null;
  let latest: unknown;
  let shared = new Map<Coin, MarketTotal>();
  let live: MarketTotal | null = null;
  let nextExpiry = Infinity;
  const fallback = new Map<Coin, MarketTotal>();
  const options = new Map<Coin, HTMLOptionElement>();

  function labelMarket(coin: Coin, now: number) {
    const option = options.get(coin);
    if (!option) return;
    const selected = sw.value === coin;
    const sample = shared.get(coin);
    const snapshot = fallback.get(coin);
    const chart = selected && live && now - live.t <= TOTAL_MAX_AGE ? live : null;
    const stored = sample && sample.t >= (snapshot?.t ?? 0) ? sample : snapshot;
    const total = chart ?? stored;
    const stale = total && now - total.t > TOTAL_MAX_AGE;
    if (total && !stale) nextExpiry = Math.min(nextExpiry, total.t + TOTAL_MAX_AGE);
    const text = total && !stale ? `${coin} · ${oiFormat(total.usd)} OI`
      : stale ? `${coin} · OI stale` : coin;
    if (option.textContent !== text) option.textContent = text;
    if (selected) {
      const source = chart ? 'Live chart' : stored === sample ? 'Minute history' : 'Market catalog';
      const title = total
        ? `${source} · ${coin} perpetual open interest as of ${istClock(total.t)}${stale ? ' · stale' : ''}`
        : 'Waiting for complete perpetual open interest';
      if (sw.title !== title) sw.title = title;
    }
  }
  function updateTotals(now: number) {
    nextExpiry = Infinity;
    for (const coin of options.keys()) labelMarket(coin, now);
  }
  function drawMarkets(coin: Coin) {
    sw.replaceChildren();
    options.clear();
    fallback.clear();
    if (catalog) for (const market of catalog.markets) {
      fallback.set(market.coin, { t: catalog.generated_ms, usd: market.oi_usd });
    }
    for (const id of new Set([...fallback.keys(), ...COINS, coin])) {
      const option = document.createElement('option');
      option.value = id;
      options.set(id, option);
      sw.append(option);
    }
    sw.value = coin;
    updateTotals(Date.now());
  }
  sw.addEventListener('change', () => opts.onCoin?.(sw.value));
  const dots = el.querySelector<HTMLElement>('.lamp-dots')!;
  for (const v of VENUES) {
    const dot = document.createElement('i');
    dot.setAttribute('role', 'listitem');
    dot.dataset.venue = v.id;
    dots.append(dot);
  }
  const count = el.querySelector<HTMLElement>('.lamp-count')!;
  const pace = el.querySelector<HTMLElement>('.pace')!;
  const paceVal = el.querySelector<HTMLElement>('.pace-val')!;
  const paceBar = el.querySelector<HTMLElement>('.meter b')!;
  const paceCap = el.querySelector<HTMLElement>('.pace-cap')!;
  const clockT = el.querySelector<HTMLElement>('.clock-t')!;
  const clockV = el.querySelector<HTMLElement>('.clock-v')!;
  const grader = el.querySelector<HTMLElement>('.grader')!;
  const graderText = el.querySelector<HTMLElement>('.grader-text')!;
  let lastNow = Date.now();

  function drawLamps() {
    const states = new Map(store.get().statuses.map(s => [s.id, s.state]));
    const market = marketFor(store.get().coin);
    let live = 0, listed = 0;
    for (const v of VENUES) {
      const state = states.get(v.id) ?? (market && !market.feeds[v.id] ? 'unlisted' : 'down');
      if (state === 'up') live++;
      if (state !== 'unlisted') listed++;
      const dot = dots.querySelector<HTMLElement>(`[data-venue="${v.id}"]`)!;
      dot.dataset.state = state;
      dot.hidden = state === 'unlisted';
      const title = `${v.label}: ${STATE_WORD[state]}, ${v.quote} prices`;
      if (dot.title !== title) { dot.title = title; dot.setAttribute('aria-label', title); }
    }
    count.textContent = opts.demo ? 'Simulated market' : `${live} of ${listed} venues live`;
    dots.hidden = !!opts.demo;
  }

  function drawPace() {
    const { pace: p, referenceVenue } = store.get();
    const ratio = p?.ratio ?? null;
    const tip = `Taker notional per minute on ${referenceVenue ? label[referenceVenue] : 'the reference venue'} over the last 5 minutes, `
      + 'against the usual rate for this hour of the week.';
    if (pace.title !== tip) pace.title = tip;
    if (ratio === null || !(ratio > 0)) {
      paceVal.textContent = '–';
      paceBar.style.width = '0%';
      // No pace message yet (start, or just after a coin switch) is warming up, not a missing baseline.
      paceCap.textContent = p !== null && p.usualPerMin == null ? 'No baseline for this hour yet' : 'Warming up';
      return;
    }
    paceVal.textContent = `${ratio.toFixed(1)}×`;
    paceBar.style.width = `${Math.max(4, Math.min(100, 50 + 50 * Math.log2(ratio) / 2))}%`;
    paceCap.textContent = `vs usual for ${paceCaptionSlot(lastNow)}`;
  }

  function drawAge(now: number) {
    const { remote, coin, device } = store.get();
    let text: string, state: 'live' | 'stale' | 'offline';
    if (opts.demo) { text = 'Demo data'; state = 'offline'; }
    else if (!isGraderCoin(coin)) {
      text = device?.rows.length ? 'On-device grades' : 'Local grades collecting';
      state = device?.rows.length ? 'live' : 'offline';
    }
    else if (!remote) { text = 'Grader loading'; state = 'offline'; }
    else {
      const updatedAt = gradeUpdatedAt(remote);
      if (remote.state === 'offline' || updatedAt === null) { text = offlineLabel(updatedAt, now); state = 'offline'; }
      else {
        const minutes = Math.max(0, Math.floor((now - updatedAt) / 60_000));
        text = minutes === 0 ? 'Grader updated just now' : `Grader updated ${minutes} min ago`;
        state = remote.state === 'stale' || now - updatedAt > STALE_AFTER_MIN * 60_000 ? 'stale' : 'live';
        if (state === 'stale') {
          const dataAt = (remote.meta?.watermark_ms ?? 0) + 60_000;
          const age = Math.max(minutes, Math.floor((now - dataAt) / 60_000));
          text = dataAt <= 60_000 ? 'Grader stale · candle watermark missing' : `Grader stale · data ${age} min old`;
        }
      }
    }
    graderText.textContent = text;
    grader.dataset.state = state;
  }

  const handle: TopbarHandle = {
    el,
    setCoin(c) {
      live = null;
      if (!options.has(c)) drawMarkets(c);
      sw.value = c;
      updateTotals(Date.now());
    },
    setMarkets(value) {
      if (catalog && catalog.generated_ms > value.generated_ms) return;
      catalog = value;
      shared = readMarketTotals(latest, catalog, Date.now());
      drawMarkets(store.get().coin);
    },
    setTotals(raw) {
      latest = raw;
      if (!catalog) return;
      const now = Date.now();
      shared = readMarketTotals(raw, catalog, now);
      updateTotals(now);
    },
    setLiveTotal(coin, point) {
      if (coin !== sw.value) return;
      live = point;
      labelMarket(coin, Date.now());
    },
    tick(now, volRatio) {
      lastNow = now;
      clockT.textContent = istClock(now);
      clockV.textContent = volRatio == null ? 'Volatility baseline loading'
        : `${sessionLabel(volRatio)[0]!.toUpperCase()}${sessionLabel(volRatio).slice(1)} hour, ${volRatio.toFixed(1)}× usual volatility`;
      drawPace();
      drawAge(now);
      if (now > nextExpiry) updateTotals(now);
    },
  };
  handle.setCoin(store.get().coin);
  drawLamps();
  drawPace();
  drawAge(lastNow);
  store.on('coin', c => handle.setCoin(c));
  store.on('statuses', drawLamps);
  store.on('pace', drawPace);
  store.on('referenceVenue', drawPace);
  store.on('remote', () => drawAge(Date.now()));
  return handle;
}
