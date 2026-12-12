import type { Store } from '../../app/state';
import { VENUES } from '../../config';
import { coverageText, rate, type BehaviourRow, type Outcome, type Reactions } from '../../data/behaviour';
import { freshWalletSnapshot, visibleLevels } from '../../data/remote';
import { captureSessions, readCapture } from '../../research/storage';
import { CaptureReplay } from '../../research/replay';
import type { Level, VenueId } from '../../types';
import { TYPE_NAME } from '../map/levels';
import { fmtPx } from '../rail/format';

const names = { front: 'Front-run', held: 'Touch and hold', broken: 'Break', none: 'Unresolved', reclaimed: 'Sweep and reclaim' };
const family = (l: Pick<Level, 'type' | 'scope'>) => (TYPE_NAME[l.type] ?? l.type) +
  (l.scope ? (l.scope === 'pnl' ? ' · +PnL' : ' · Everyone') : '');
const venueOf = (l: Level) => l.source === 'hyperliquid' ? 'hyperliquid_perp' : l.source;
const pct = (v: number) => v.toFixed(1) + '%';
const describe = (r: ReturnType<typeof rate>) => r.pct === null ? '—' : pct(r.pct) + '  (' + r.value + '/' + r.base + ')';

async function captured(coin: string, at: number, venue: VenueId) {
  for (const s of await captureSessions(coin)) {
    if (s.start > at || s.end < at) continue;
    const { events, limited } = await readCapture(s.session, at, Math.min(at + 1500, s.end));
    if (limited || !events.length || events[0]!.at > at || events.at(-1)!.at < at) continue;
    const replay = new CaptureReplay(events);
    replay.seek(at);
    if (replay.view(venue, at, 'native').live) return s.session;
  }
}

function option(text: string, value: string) {
  const o = document.createElement('option');
  o.value = value;
  o.textContent = text;
  return o;
}

function table(head: string[], rows: string[][]) {
  const grid = document.createElement('table');
  for (const [i, values] of [head, ...rows].entries()) {
    const row = grid.insertRow();
    for (const value of values) {
      const cell = document.createElement(i ? 'td' : 'th');
      cell.textContent = value;
      row.append(cell);
    }
  }
  return grid;
}

export function describeReactions(row: BehaviourRow, touchOnly: boolean, horizon: string) {
  const { real, control } = row;
  const keys: (Outcome | 'none')[] = ['held', 'broken', 'none', 'reclaimed'];
  if (!touchOnly) keys.unshift('front');
  const rates = table(['First response', 'Real', 'Controls', 'Gap'], keys.map(k => {
    const a = rate(real, k, touchOnly), b = rate(control, k, touchOnly);
    const gap = a.pct === null || b.pct === null ? '—' : (a.pct - b.pct).toFixed(1) + ' pp';
    return [names[k], describe(a), describe(b), gap];
  }));
  const moves = (r: Reactions, k: Outcome) => {
    const m = r.moves[k], [n, best, worst] = m.horizons[horizon]!;
    return (m.median_min === null ? '—' : m.median_min + 'm') + ' · ' +
      (n ? best + ' / ' + worst + '  (' + n + ')' : '—');
  };
  const path = table(['Delay · MFE / MAE', 'Real', 'Controls'], keys.flatMap(k =>
    k === 'none' ? [] : [[names[k], moves(real, k), moves(control, k)]]));
  const note = document.createElement('p');
  const bounds = (r: Reactions) => r.hold_range.map(n => pct(n * 100 / r.n)).join('–');
  note.textContent = '28 days · ' + real.n + ' matched groups · ' + real.later +
    ' early reversals touched later · ' + real.ordered + ' with ordered ticks · ' + real.ambiguous +
    ' ambiguous. All-approach hold bounds including early turns · real ' + bounds(real) + ', controls ' + bounds(control) + '.';
  return [rates, path, note];
}

export function mountBehaviour(panel: HTMLElement, store: Store, demo: boolean,
    openReplay: (session: string, at: number, venue: VenueId) => void) {
  const root = document.createElement('details');
  root.className = 'behaviour';
  root.innerHTML = `<summary>Level behaviour <span>Inspect a level · Compare matched controls</span></summary>
    <div class="behaviour-controls">
      <select aria-label="Inspect level"></select>
      <select aria-label="Level family"></select>
      <select aria-label="Approach side"><option value="*">Both sides</option><option value="support">Support</option><option value="resistance">Resistance</option></select>
      <select aria-label="Rate denominator"><option value="all">All approaches</option><option value="touch">Touch first</option></select>
      <select aria-label="Excursion window"><option value="1">1m moves</option><option value="5" selected>5m moves</option><option value="15">15m moves</option></select>
    </div>
    <div class="pin"><strong></strong><span></span><button type="button" hidden>Replay observation</button></div>
    <div class="behaviour-grid"></div>
    <p>Descriptive only. Scoring starts the next minute. A 30 bp reversal before a 5 bp touch is a front-run.
    A break crosses 10 bp through the level or reaches the far edge of a sweep zone. Reclaims are a subset of breaks
    that close back across the level in the next five minutes. Touch first excludes early reversals and untouched levels.
    Moves show median favourable and adverse excursions in bp from the confirming close, in the defence direction.
    Reclaim delay starts at the break. Only observed windows count.</p>`;
  panel.prepend(root);
  const [levels, families, side, basis, horizon] = Array.from(root.querySelectorAll('select')) as
    [HTMLSelectElement, HTMLSelectElement, HTMLSelectElement, HTMLSelectElement, HTMLSelectElement];
  const title = root.querySelector('strong')!, info = root.querySelector<HTMLElement>('.pin span')!;
  const replay = root.querySelector('button')!, grid = root.querySelector<HTMLElement>('.behaviour-grid')!;
  let pinned: Level | undefined, at: number | undefined;
  const rows = () => (store.get().remote?.behaviour ?? []).filter(r => r.coin === store.get().coin);
  const choices = () => {
    const { coin, gradedLevels, remote } = store.get();
    const options: Level[] = [...gradedLevels];
    if (!demo && !freshWalletSnapshot(remote?.levels, Date.now())) {
      for (const l of remote?.levels?.coins[coin]?.levels ?? []) if (!visibleLevels([l], false).length) options.push(l);
    }
    if (pinned && !options.some(l => l.id === pinned!.id)) options.push(pinned);
    return options;
  };
  let lastOptions = '';
  function updateChoices() {
    const options = choices(), selected = families.value;
    const key = JSON.stringify([options.map(l => [l.id, l.price, l.side]), rows().map(family), pinned?.id]);
    if (lastOptions === key) return;
    lastOptions = key;
    const old = levels.value;
    levels.replaceChildren(option('Select a level', ''), ...options.map(l =>
      option((l.name || family(l)) + ' · ' + fmtPx(l.coin, l.price) + ' · ' + l.side, l.id)));
    levels.value = pinned?.id ?? (options.some(l => l.id === old) ? old : '');
    const available = new Set([...rows(), ...options].map(family));
    families.replaceChildren(...[...available].map(f => option(f, f)));
    if (available.has(selected)) families.value = selected;
    if (pinned) families.value = family(pinned);
  }
  function details() {
    const { remote, lastPx, coin, gradedLevels } = store.get();
    const l = pinned;
    title.textContent = info.textContent = '';
    if (!l) return;
    const now = Date.now(), age = at && at <= now ? ((now - at) / 60000).toFixed(1) + 'm' : 'unknown';
    const price = lastPx || remote?.levels?.coins[coin]?.price;
    const diff = price ? ((l.price / price - 1) * 10000).toFixed(1) + ' bp' : 'distance unavailable';
    const origin = VENUES.find(v => v.id === venueOf(l))?.label ?? l.source;
    title.textContent = [coin, l.name || family(l), l.side, fmtPx(coin, l.price), diff].join(' · ');
    const wallet = !visibleLevels([l], false).length;
    const stale = wallet && !demo && (!at || now < at || now - at > 900000);
    const match = gradedLevels.find(e => e.id === l.id && e.price === l.price);
    const metadata = demo ? 'Simulated level' : origin + (l.type === 'wall' ? ' · first seen ' : ' · snapshot age ') + age;
    const status = stale ? 'Grade withheld · wallet snapshot expired or missing (15m limit)'
      : !match ? 'No longer on the live map' : (demo ? 'Demo family' : 'Family grade · ' + (match.grade.source === 'ref' ? 'historical' : match.grade.source)) + ' · n ' + match.grade.n;
    const coverage = remote?.orderCoverage?.[coin];
    info.textContent = [metadata, status, wallet && coverage && !stale ? coverageText(coverage) : '',
      wallet ? 'Stops and liquidation estimates can overlap.' : ''].filter(Boolean).join(' · ');
  }
  function render() {
    const row = rows().find(r => family(r) === families.value && r.side === side.value);
    if (!row) {
      grid.textContent = demo ? 'Demo · No measured reactions. Live results require one real approach and three matched controls.'
        : 'No complete matching groups for this selection. Legacy grades are separate.';
      return;
    }
    grid.replaceChildren(...describeReactions(row, basis.value === 'touch', horizon.value));
  }
  function pin(l?: Level) {
    pinned = l;
    lastOptions = '';
    const { walls, remote } = store.get();
    at = l?.type === 'wall' ? walls.find(w => w.id === l.id)?.firstSeen : remote?.levels?.snapshot_ms;
    replay.hidden = true;
    replay.onclick = null;
    if (l) side.value = l.side;
    root.open = true;
    updateChoices();
    details();
    render();
    if (l && !demo && at) {
      const stamp = at, venue = venueOf(l);
      void captured(l.coin, stamp, venue).then(id => {
        if (!id || pinned !== l || stamp !== at) return;
        replay.hidden = false;
        replay.onclick = () => openReplay(id, stamp, venue);
      }).catch(() => { /* Local storage may be disabled. */ });
    }
    if (panel.parentElement?.classList.contains('drawer-panels')) panel.parentElement.scrollTop = 0;
  }
  levels.onchange = () => pin(choices().find(l => l.id === levels.value));
  families.onchange = () => { pinned = undefined; replay.hidden = true; levels.value = ''; details(); render(); };
  side.onchange = basis.onchange = horizon.onchange = render;
  root.ontoggle = () => { if (root.open) { updateChoices(); details(); render(); } };
  store.on('coin', () => {
    pinned = undefined;
    at = undefined;
    replay.hidden = true;
    side.value = '*';
    if (root.open) { updateChoices(); details(); render(); }
  });
  store.on('lastPx', () => { if (root.open && pinned) details(); });
  store.on('gradedLevels', () => {
    if (!root.open) return;
    if (document.activeElement !== levels && document.activeElement !== families) updateChoices();
    details();
  });
  store.on('remote', () => { if (root.open) { updateChoices(); details(); render(); } });
  return { pin };
}
