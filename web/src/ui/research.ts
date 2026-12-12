import { VENUES } from '../config';
import type { Coin, VenueId } from '../types';
import { captureSessions, readCapture, readStudy } from '../research/storage';
import { CaptureReplay } from '../research/replay';
import { evaluateReplenishment } from '../research/study';
import { fmtDay } from '../util/format';
import type { WorkerOut } from '../worker/protocol';

type FlowMessage = Extract<WorkerOut, { kind: 'flow' }>;
type Session = Awaited<ReturnType<typeof captureSessions>>[number];

const usd = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 2 });
const number = new Intl.NumberFormat('en', { maximumFractionDigits: 8 });
const money = (val: number) => usd.format(val);
const clock = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hourCycle: 'h23',
  hour: '2-digit', minute: '2-digit', second: '2-digit' });
const time = (t: number) => clock.format(t);
const date = (t: number) => fmtDay(t) + ' ' + time(t) + ' IST';
const bps = (x: number | null) => x === null ? '—' : x.toFixed(2);
const age = (ms: number | null | undefined) => ms == null ? '—' : (ms / 1000).toFixed(1) + 's';

function table(headers: string[], rows: Array<Array<string | number>>) {
  const wrap = document.createElement('div');
  wrap.className = 'research-table-wrap';
  const el = document.createElement('table');
  el.className = 'research-table';
  const labels = el.createTHead().insertRow();
  for (const header of headers) {
    const th = document.createElement('th');
    th.scope = 'col';
    th.textContent = header;
    labels.append(th);
  }
  const body = el.createTBody();
  for (const row of rows) {
    const tr = body.insertRow();
    for (const value of row) tr.insertCell().textContent = String(value);
  }
  wrap.append(el);
  return wrap;
}

function refreshTable(target: HTMLElement, markup: HTMLElement) {
  const previous = target.querySelector<HTMLElement>('.research-table-wrap');
  const left = previous?.scrollLeft ?? 0, top = previous?.scrollTop ?? 0;
  target.replaceChildren(markup);
  markup.scrollTo(left, top);
}

function wireVenue(select: HTMLSelectElement) {
  for (const { id, label } of VENUES) select.add(new Option(label, id));
}

function download(content: string, name: string, type: string) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

type CaptureState = 'ready' | 'unavailable' | 'overflow' | 'storage error';

/** Why recording cannot go on, in a sentence; null while capture is healthy. */
function stoppedCopy(state: CaptureState): string | null {
  if (state === 'overflow') return 'Recording stopped: this device\'s storage limit for recordings was reached.';
  if (state === 'storage error') return 'This device could not save the capture, so recording is off.';
  if (state === 'unavailable') return 'Recording is not available in this browser.';
  return null;
}

export function retentionCopy(recording: boolean, retainedMs: number, state: CaptureState = 'ready') {
  const stopped = stoppedCopy(state);
  if (stopped) return stopped;
  const minutes = Math.floor(retainedMs / 60_000);
  const unit = minutes === 1 ? 'minute' : 'minutes';
  if (recording) return minutes < 1 ? 'Recording. Less than a minute kept so far.'
    : `Recording keeps the last ${minutes} ${unit} on this device.`;
  return retainedMs > 0 ? (minutes < 1 ? 'Recording is stopped. This device holds less than a minute.'
      : `Recording is stopped. This device holds the last ${minutes} ${unit}.`)
    : 'Nothing is recorded until you press Record.';
}

export function mountResearch(flowPanel: HTMLElement, replayPanel: HTMLElement, studyPanel: HTMLElement, demo: boolean,
    setRecording: (on: boolean) => void) {
  flowPanel.innerHTML = `
    <div class="research-content">
      <div class="research-controls"><h3>Venue flow</h3><span class="research-caption" data-health></span></div>
      <p class="research-caption">Trade and resting-size totals cover about 60s. CVD starts when the feed opens. Dollar totals use venue quote units. Resting-size changes use shared book coverage and can include trades.</p>
      <div data-flow></div>
      <div class="research-columns">
        <section>
          <div class="research-controls"><h3>Trade footprint</h3><label>Venue <select data-footprint-venue></select></label></div>
          <p class="research-caption">Current minute by venue price. Up to 120 price levels. Counts refer to public feed prints.</p>
          <div data-footprint></div>
        </section>
        <section>
          <h3>Open interest and funding</h3>
          <p class="research-caption">Public perpetual feeds. OI value uses the venue mark. Funding is a per-period rate.</p>
          <div data-context></div>
        </section>
      </div>
    </div>`;
  replayPanel.innerHTML = `
    <div class="research-content">
      <div class="research-controls">
        <label>Capture <select data-session></select></label>
        <label>Venue <select data-replay-venue></select></label>
        <label data-replay-precision hidden>Hyperliquid book <select data-precision><option value="native">Research depth</option><option value="rounded">Rounded chart depth</option></select></label>
        <label>Window <select data-window><option value="30000">30s</option><option value="60000">1 min</option><option value="120000">2 min</option></select></label>
        <button type="button" data-refresh>Refresh captures</button>
        <button type="button" data-load>Load window</button>
        <button type="button" data-record>Record</button>
      </div>
      <p class="research-caption" data-retention></p>
      <label class="research-slider">Window end <input type="range" step="1" data-offset disabled><output data-end></output></label>
      <div class="research-controls">
        <button type="button" data-play disabled>Play</button>
        <button type="button" data-step disabled>Next update</button>
        <label class="research-slider">Replay time <input type="range" step="1" data-cursor disabled><output data-now></output></label>
        <button type="button" data-export disabled>Export window</button>
        <button type="button" data-export-book disabled>Export book</button>
      </div>
      <p class="research-caption" data-replay-note role="status"></p>
      <div class="research-replay-output" data-replay></div>
    </div>`;
  studyPanel.innerHTML = `
    <div class="research-content">
      <div class="research-controls">
        <h3>Replenishment experiment</h3>
        <button type="button" data-evaluate>Evaluate captures</button>
        <button type="button" data-record>Record</button>
        <button type="button" data-study-export disabled>Export observations</button>
      </div>
      <p class="research-caption" data-retention></p>
      <p class="research-caption" data-study-note role="status"></p>
      <div data-evidence></div>
      <p class="research-caption">Tests the markout after at least two observed refills at the same best price within 3s. Controls are earlier hits at the same venue and side with similar spread, distance, volatility, depth and print size. The baseline follows best-quote size imbalance.</p>
      <p class="research-caption">Markout is the move in the mid price, in bps, after 1, 5 and 30 seconds, counted as positive when the price moves against the side that hit the book. Only quotes and outcomes observed live count. Confirmation uses purged six-hour blocks and Holm correction across all nine tests.</p>
    </div>`;

  const flow = flowPanel.querySelector<HTMLElement>('[data-flow]')!;
  const health = flowPanel.querySelector<HTMLElement>('[data-health]')!;
  const footprint = flowPanel.querySelector<HTMLElement>('[data-footprint]')!;
  const derivatives = flowPanel.querySelector<HTMLElement>('[data-context]')!;
  const footprintVenue = flowPanel.querySelector<HTMLSelectElement>('[data-footprint-venue]')!;
  wireVenue(footprintVenue);
  let latest: FlowMessage | null = null;

  const replayVenue = replayPanel.querySelector<HTMLSelectElement>('[data-replay-venue]')!;
  const precisionLabel = replayPanel.querySelector<HTMLElement>('[data-replay-precision]')!;
  const precision = replayPanel.querySelector<HTMLSelectElement>('[data-precision]')!;
  const bookPrecision = () => precision.value === 'rounded' ? 'rounded' as const : 'native' as const;
  const windows = replayPanel.querySelector<HTMLSelectElement>('[data-window]')!;
  const sessionsEl = replayPanel.querySelector<HTMLSelectElement>('[data-session]')!;
  const refresh = replayPanel.querySelector<HTMLButtonElement>('[data-refresh]')!;
  const load = replayPanel.querySelector<HTMLButtonElement>('[data-load]')!;
  const offset = replayPanel.querySelector<HTMLInputElement>('[data-offset]')!;
  const endLabel = replayPanel.querySelector<HTMLOutputElement>('[data-end]')!;
  const cursor = replayPanel.querySelector<HTMLInputElement>('[data-cursor]')!;
  const nowLabel = replayPanel.querySelector<HTMLOutputElement>('[data-now]')!;
  const play = replayPanel.querySelector<HTMLButtonElement>('[data-play]')!;
  const step = replayPanel.querySelector<HTMLButtonElement>('[data-step]')!;
  const exportEvents = replayPanel.querySelector<HTMLButtonElement>('[data-export]')!;
  const exportBook = replayPanel.querySelector<HTMLButtonElement>('[data-export-book]')!;
  const replayNote = replayPanel.querySelector<HTMLElement>('[data-replay-note]')!;
  const replayOutput = replayPanel.querySelector<HTMLElement>('[data-replay]')!;
  const evaluate = studyPanel.querySelector<HTMLButtonElement>('[data-evaluate]')!;
  const recordButtons = [replayPanel, studyPanel].map(p => p.querySelector<HTMLButtonElement>('[data-record]')!);
  const retention = [replayPanel, studyPanel].map(p => p.querySelector<HTMLElement>('[data-retention]')!);
  const exportStudy = studyPanel.querySelector<HTMLButtonElement>('[data-study-export]')!;
  const studyNote = studyPanel.querySelector<HTMLElement>('[data-study-note]')!;
  const evidence = studyPanel.querySelector<HTMLElement>('[data-evidence]')!;
  wireVenue(replayVenue);

  let coin: Coin = 'BTC', generation = 0, replayRequest = 0;
  let sessions: Session[] = [];
  let replay: CaptureReplay | null = null;
  let samples: Awaited<ReturnType<typeof readStudy>> = [];
  let timer: ReturnType<typeof setInterval> | undefined;
  const inactive = demo ? 'Local capture is disabled in demo mode.' : 'Waiting for the first local capture.';

  function drawRecording() {
    const h = latest?.capture;
    const text = retentionCopy(h?.recording ?? false, h?.retainedMs ?? 0, h?.state);
    for (const el of retention) el.textContent = text;
    for (const button of recordButtons) {
      button.textContent = h?.recording ? 'Stop' : 'Record';
      button.disabled = demo || !h || h.state !== 'ready';
    }
  }

  function drawFlow() {
    if (!latest) { health.textContent = inactive; return; }
    const h = latest.capture;
    health.textContent = `${h.recording ? 'recording' : h.state === 'ready' ? 'not recording' : h.state} · ${number.format(h.events)} saved · ${h.gaps} feed boundaries · ${h.late} late · ${h.duplicates} repeated`;
    const names = new Map(VENUES.map(v => [v.id, v.label]));
    const fmtDepth = (added: number, removed: number) => '+' + money(added) + ' / −' + money(removed);
    refreshTable(flow, table(['Venue', 'Taker buy', 'Taker sell', 'Delta', 'Session CVD', 'Bid size + / −',
      'Ask size + / −', latest.basisVenue ? 'Basis vs ' + names.get(latest.basisVenue) + ' (bps)' : 'Basis (bps)', 'Book', 'Exchange age', 'Receive age'], latest.rows.map(r => {
      const v = latest?.venues.find(item => item.id === r.venue);
      return [names.get(r.venue) ?? r.venue, money(r.buy), money(r.sell), money(r.buy - r.sell), money(r.cumulative),
        fmtDepth(r.bidAdded, r.bidRemoved), fmtDepth(r.askAdded, r.askRemoved), v?.state === 'up' ? bps(r.basis) : '—',
        v?.state === 'up' && v.exchangeMs === null ? 'Receive-timed' : v?.state ?? '—', age(v?.exchangeMs), age(v?.receivedMs)];
    })));
    const f = latest.rows.find(r => r.venue === footprintVenue.value);
    if (f?.footprint.length) {
      refreshTable(footprint, table(['Price', 'Vs venue mid (bps)', 'Taker sell', 'Taker buy', 'Delta', 'Prints'],
        f.footprint.map(c => [number.format(c.price), bps(f.mid ? 10_000 * (c.price / f.mid - 1) : null),
          money(c.sell), money(c.buy), money(c.buy - c.sell), c.prints])));
    } else footprint.textContent = 'Waiting for trades with a live venue book.';
    refreshTable(derivatives, table(['Venue', 'OI (base)', 'OI value', 'Funding', 'Period', 'Received'], VENUES.filter(v => v.id.endsWith('_perp')).map(v => {
      const ctx = latest?.context.find(c => c.venue === v.id);
      return ctx ? [v.label, money(ctx.oiBase), money(ctx.oiBase * ctx.mark), (ctx.funding * 100).toFixed(4) + '%',
        ctx.intervalHours ? ctx.intervalHours + 'h' : '—', time(ctx.at)] : [v.label, '—', '—', '—', '—', '—'];
    })));
  }

  function controls() {
    const session = sessions.find(s => s.session === sessionsEl.value);
    offset.disabled = load.disabled = !session || demo;
    if (!session) { endLabel.textContent = ''; return; }
    offset.min = String(session.start);
    offset.max = String(session.end);
    offset.value = String(session.end);
    endLabel.textContent = date(Number(offset.value));
  }

  function stop() {
    clearInterval(timer);
    timer = undefined;
    play.textContent = 'Play';
  }

  function clearReplay() {
    stop();
    replay = null;
    replayOutput.replaceChildren();
    nowLabel.textContent = '';
    cursor.disabled = play.disabled = step.disabled = exportEvents.disabled = exportBook.disabled = true;
  }

  async function listCaptures() {
    const request = generation;
    refresh.disabled = true;
    try {
      const all = await captureSessions(coin);
      if (request !== generation) return;
      const selected = sessionsEl.value;
      sessions = all;
      sessionsEl.replaceChildren(...all.map(s => new Option(date(s.start) + ' – ' + time(s.end), s.session)));
      if (all.some(s => s.session === selected)) sessionsEl.value = selected;
      controls();
      if (!replay) replayNote.textContent = all.length ? 'Choose a capture and load a window.' : inactive;
    } catch {
      if (request === generation) replayNote.textContent = 'Local capture storage is unavailable.';
    } finally {
      if (request === generation) refresh.disabled = demo;
    }
  }

  async function loadWindow() {
    const session = sessions.find(s => s.session === sessionsEl.value);
    if (!session) return;
    const request = ++replayRequest;
    clearReplay();
    replayNote.textContent = 'Loading recorded updates…';
    const end = Number(offset.value), start = Math.max(session.start, end - Number(windows.value));
    try {
      const { events, limited } = await readCapture(session.session, start, end);
      if (request !== replayRequest) return;
      if (!events.length) {
        replayNote.textContent = 'This window has no retained book checkpoint. Try a later window.';
        return;
      }
      replay = new CaptureReplay(events);
      cursor.max = String(events.at(-1)!.at);
      cursor.min = String(Math.min(Math.max(start, events[0]!.at), Number(cursor.max)));
      cursor.value = cursor.min;
      replayNote.textContent = `${number.format(events.length)} recorded updates${limited ? ' · window limited to 16 MiB' : ''}.`;
      cursor.disabled = play.disabled = step.disabled = exportEvents.disabled = false;
      drawReplay();
    } catch {
      if (request === replayRequest) replayNote.textContent = 'Could not load this capture window.';
    }
  }

  function drawReplay() {
    if (!replay) return;
    const at = Number(cursor.value), venue = replayVenue.value as VenueId;
    replay.seek(at);
    nowLabel.textContent = time(at) + '.' + String(at % 1_000).padStart(3, '0') + ' IST';
    const { live, book, prints, clock, continuity } = replay.view(venue, at, bookPrecision());
    const status = document.createElement('p');
    status.className = 'research-caption';
    const fresh = clock ? ` · exchange ${age(clock.exchange === null ? null : Math.max(0, at - clock.exchange))} · receive ${age(at - clock.received)}` : '';
    const provenance = live && venue === 'hyperliquid_perp' ? ' · ' + (book.precision ?? 'unlabelled legacy book') : '';
    status.textContent = (live ? 'Book available' : 'Book unavailable') + provenance + fresh + (continuity ? ' · last boundary ' + continuity : '');
    const depth = (side: 'bid' | 'ask') => book.levels(side).slice(0, 20).map(([px, size]) => [number.format(px), number.format(size)]);
    exportBook.disabled = !live;
    replayOutput.replaceChildren(status, ...(live ? [
      table(['Bid price', 'Size (base)'], depth('bid')), table(['Ask price', 'Size (base)'], depth('ask')),
    ] : []), table(['Recent prints', 'Side', 'Price', 'Size (USD)'], prints.slice().reverse()
      .map(p => [time(p.t), p.side, number.format(p.px), money(p.usd)])));
  }

  async function assess() {
    evaluate.disabled = true;
    exportStudy.disabled = true;
    const request = generation;
    studyNote.textContent = 'Reading completed observations…';
    try {
      const observations = await readStudy(coin);
      if (request !== generation) return;
      samples = observations;
      const result = evaluateReplenishment(samples);
      studyNote.textContent = `${result.hits} completed hits · ${result.replenished} replenishing · ${result.discovery} discovery pairs · ${result.holdout} held-out pairs across ${result.holdoutBlocks} blocks`;
      evidence.replaceChildren(table(['Horizon', 'Markout (bps)', 'Matched control (bps)',
        'Imbalance baseline (bps)', 'Status'], result.results.map(r => [r.seconds + 's', bps(r.markoutBps), bps(r.control), bps(r.baseline), r.status])));
      exportStudy.disabled = !samples.length;
    } catch {
      if (request === generation) studyNote.textContent = 'Local observations are unavailable.';
    } finally {
      if (request === generation) evaluate.disabled = demo;
    }
  }

  footprintVenue.addEventListener('change', drawFlow);
  replayVenue.addEventListener('change', () => {
    precisionLabel.hidden = replayVenue.value !== 'hyperliquid_perp';
    drawReplay();
  });
  precision.addEventListener('change', drawReplay);
  sessionsEl.addEventListener('change', () => { controls(); ++replayRequest; clearReplay(); });
  offset.addEventListener('input', () => { endLabel.textContent = date(Number(offset.value)); });
  refresh.addEventListener('click', () => void listCaptures());
  load.addEventListener('click', () => void loadWindow());
  cursor.addEventListener('input', drawReplay);
  step.addEventListener('click', () => {
    if (!replay) return;
    stop();
    const at = Number(cursor.value);
    const next = replay.events.find(event => event.at > at);
    if (next) { cursor.value = String(next.at); drawReplay(); }
  });
  play.addEventListener('click', () => {
    if (timer) { stop(); return; }
    if (!replay) return;
    if (cursor.value === cursor.max) cursor.value = cursor.min;
    const origin = Number(cursor.value), started = performance.now();
    play.textContent = 'Pause';
    timer = setInterval(() => {
      cursor.value = String(Math.floor(origin + performance.now() - started));
      drawReplay();
      if (cursor.value === cursor.max) stop();
    }, 100);
  });
  exportEvents.addEventListener('click', () => {
    if (replay) download(replay.events.map(event => JSON.stringify(event)).join('\n') + '\n', `capture-${coin}-${cursor.min}.jsonl`, 'application/x-ndjson');
  });
  exportBook.addEventListener('click', () => {
    const at = Number(cursor.value), venue = replayVenue.value as VenueId;
    const state = replay?.view(venue, at, bookPrecision());
    if (state?.live) download(JSON.stringify({ at, coin, venue, clock: state.clock, book: state.book.snapshot() }),
      `book-${coin}-${venue}-${at}.json`, 'application/json');
  });
  for (const button of recordButtons) {
    button.addEventListener('click', () => setRecording(!latest?.capture.recording));
  }
  evaluate.addEventListener('click', () => void assess());
  exportStudy.addEventListener('click', () => {
    if (samples.length) download(JSON.stringify({ coin, samples }), `replenishment-${coin}.json`, 'application/json');
  });

  drawRecording();

  return {
    async replayAt(id: string, at: number, venue: VenueId) {
      if (demo) return;
      const request = generation;
      await listCaptures();
      const session = sessions.find(s => s.session === id);
      if (request !== generation || !session || session.start > at || session.end < at) return;
      sessionsEl.value = id;
      controls();
      windows.value = '30000';
      replayVenue.value = venue;
      precisionLabel.hidden = venue !== 'hyperliquid_perp';
      precision.value = 'native';
      offset.value = String(Math.min(at + 15000, session.end));
      endLabel.textContent = date(Number(offset.value));
      await loadWindow();
      if (request !== generation || !replay) return;
      if (at < Number(cursor.min) || at > Number(cursor.max)) {
        clearReplay();
        replayNote.textContent = 'The retained window no longer covers this observation.';
        return;
      }
      cursor.value = String(at);
      drawReplay();
    },
    setCoin(next: Coin) {
      coin = next;
      generation++;
      replayRequest++;
      latest = null;
      sessions = [];
      samples = [];
      sessionsEl.replaceChildren();
      controls();
      clearReplay();
      for (const element of [flow, derivatives, footprint, evidence]) element.replaceChildren();
      health.textContent = replayNote.textContent = studyNote.textContent = inactive;
      drawRecording();
      exportStudy.disabled = true;
      refresh.disabled = evaluate.disabled = demo;
      if (!demo && replayPanel.getClientRects().length) void listCaptures();
      if (!demo && studyPanel.getClientRects().length) void assess();
    },
    show(active: string) {
      if (active !== 'replay') stop();
      if (active === 'flow') drawFlow();
      if (active === 'replay' && !demo) void listCaptures();
      if (active === 'study' && !demo && !evidence.firstChild) void assess();
    },
    update(value: FlowMessage) {
      latest = value;
      drawRecording();
      if (flowPanel.getClientRects().length) drawFlow();
    },
  };
}
