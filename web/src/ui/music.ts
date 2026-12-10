const FEED_URL = 'https://rss.libsyn.com/shows/28098/destinations/52647.xml';
const MEDIA_BASE = 'https://traffic.libsyn.com/secure/drumcode/';
type Episode = { title: string; src: string };
const LAST_SET = 'tape:techno:last-set';
const FALLBACK = [
  { title: 'DCR853 · Adam Beyer live from Ritvales Festival', file: 'drumcodelive853_online.mp3' },
  { title: 'DCR852 · Wehbba studio mix from Lisbon', file: 'drumcodelive852_online.mp3' },
  { title: 'DCR851 · Kevin de Vries live from Club Space', file: 'drumcodelive851.mp3' },
  { title: 'DCR850 · Adam Beyer live from Awakenings ADE', file: 'dcr50.mp3' },
].map(({ title, file }) => ({ title, src: `${MEDIA_BASE}${file}?dest-id=52647` }));

async function loadPlaylist(fetchFn: typeof fetch) {
  const response = await fetchFn(FEED_URL, { signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error('Playlist unavailable');
  const rss = new DOMParser().parseFromString(await response.text(), 'application/xml');
  const episodes = new Map<string, string>();
  for (const item of rss.querySelectorAll('channel > item')) {
    const src = item.querySelector('enclosure')?.getAttribute('url');
    const title = item.querySelector('title')?.textContent?.trim();
    if (src?.startsWith(MEDIA_BASE) && title) {
      episodes.set(src, title.replace(/^(DCR\d+)\s*[-–—]\s*Drumcode Radio Live\s*[-–—]\s*/i, '$1 · '));
    }
  }
  return [...episodes].map(([src, title]) => ({ src, title }));
}

function rememberedSet(): Episode | undefined {
  try {
    const saved = JSON.parse(localStorage.getItem(LAST_SET) ?? 'null');
    if (typeof saved?.src === 'string' && saved.src.startsWith(MEDIA_BASE) && typeof saved.title === 'string') return saved;
  } catch { /* Private browsing can disable storage. */ }
}

export function mountMusic(fetchFn: typeof fetch = fetch): HTMLElement {
  const el = document.createElement('div');
  el.className = 'music';
  el.innerHTML = `
    <button type="button" class="music-toggle" aria-label="Techno" aria-pressed="false" title="Play techno">
      <span class="music-action" aria-hidden="true">Play</span><span>Techno</span>
    </button>
    <div class="music-controls">
      <details class="music-picker"><summary title="Choose a techno set">Choose set</summary>
        <div class="music-list" role="group" aria-label="Drumcode Radio Live playlist"></div>
      </details>
      <button type="button" class="music-next" aria-label="Next techno set" title="Next techno set">›</button>
      <a class="music-credit" aria-label="Drumcode Radio Live" title="Drumcode Radio Live" href="${FEED_URL}" target="_blank" rel="noopener noreferrer">↗</a>
      <span class="music-status" role="status"></span>
    </div>`;
  const toggle = el.querySelector<HTMLButtonElement>('.music-toggle')!;
  const action = el.querySelector<HTMLElement>('.music-action')!;
  const picker = el.querySelector('details')!;
  const summary = el.querySelector('summary')!;
  const list = el.querySelector<HTMLElement>('.music-list')!;
  const status = el.querySelector<HTMLElement>('.music-status')!;
  const entries = new Map<string, HTMLButtonElement>();
  let playlist: Episode[] = FALLBACK;
  let selected = rememberedSet();
  let audio: HTMLAudioElement | undefined;
  let loading: Promise<void> | undefined;
  let fetched = false;
  let attempt = 0;

  function syncSelection() {
    summary.textContent = selected?.title ?? 'Choose set';
    summary.title = selected?.title ?? 'Choose a techno set';
    for (const [src, button] of entries) button.setAttribute('aria-current', String(src === selected?.src));
  }

  function addSets(sets: Episode[]) {
    for (const set of sets) {
      let button = entries.get(set.src);
      if (!button) {
        button = document.createElement('button');
        button.type = 'button';
        button.addEventListener('click', () => {
          picker.open = false;
          summary.focus();
          start(set);
        });
        entries.set(set.src, button);
        list.append(button);
      }
      button.textContent = set.title;
    }
    syncSelection();
  }

  function fetchSets() {
    if (fetched || loading) return;
    loading = loadPlaylist(fetchFn).then(sets => {
      if (!sets.length) return;
      fetched = true;
      const sources = new Set(playlist.map(set => set.src));
      playlist = [...playlist, ...sets.filter(set => !sources.has(set.src))];
      addSets(sets);
    }).catch(() => {}).finally(() => { loading = undefined; });
  }

  function playing(on: boolean) {
    toggle.setAttribute('aria-pressed', String(on));
    action.textContent = on ? 'Pause' : 'Play';
    toggle.title = on ? 'Pause techno' : 'Play techno';
  }

  function play(player: HTMLAudioElement) {
    const sequence = ++attempt;
    status.textContent = 'Loading…';
    void player.play().then(() => {
      if (sequence === attempt) status.textContent = '';
    }).catch(reason => {
      if (sequence === attempt && reason?.name !== 'AbortError') {
        status.textContent = reason?.name === 'NotAllowedError' ? 'Press Play to start this set' : 'Set unavailable';
        playing(false);
      }
    });
  }

  function start(set: Episode) {
    fetchSets();
    if (audio && selected?.src === set.src) { play(audio); return; }
    const previous = audio;
    const player = document.createElement('audio');
    audio = player;
    if (previous) {
      previous.pause();
      previous.removeAttribute('src');
      previous.load();
      previous.remove();
    }
    selected = set;
    try { localStorage.setItem(LAST_SET, JSON.stringify(set)); } catch { /* Playback still works. */ }
    syncSelection();
    playing(false);
    player.addEventListener('playing', () => { if (audio === player) playing(true); });
    player.addEventListener('pause', () => { if (audio === player) playing(false); });
    player.addEventListener('ended', () => { if (audio === player) next(); });
    player.addEventListener('error', () => {
      if (audio === player) { playing(false); status.textContent = 'Set unavailable'; }
    });
    player.src = set.src;
    el.append(player);
    play(player);
  }

  function next() {
    const index = playlist.findIndex(set => set.src === selected?.src);
    start(playlist[(index + 1) % playlist.length]!);
  }

  if (selected && !playlist.some(set => set.src === selected?.src)) playlist = [selected, ...playlist];
  addSets(playlist);
  picker.addEventListener('toggle', () => { if (picker.open) fetchSets(); });
  picker.addEventListener('keydown', event => {
    if (event.key === 'Escape') { picker.open = false; summary.focus(); }
  });
  picker.addEventListener('focusout', event => {
    if (event.relatedTarget instanceof Node && !picker.contains(event.relatedTarget)) picker.open = false;
  });
  toggle.addEventListener('click', () => {
    if (audio && !audio.paused) {
      attempt++;
      audio.pause();
      status.textContent = '';
    } else start(selected ?? playlist[0]!);
  });
  el.querySelector('.music-next')!.addEventListener('click', next);
  return el;
}
