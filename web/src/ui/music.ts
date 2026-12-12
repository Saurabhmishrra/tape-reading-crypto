const FEED_URL = 'https://rss.libsyn.com/shows/28098/destinations/52647.xml';
const MEDIA_BASE = 'https://traffic.libsyn.com/secure/drumcode/';
type Episode = { title: string; src: string; art?: string };
/** Sent on the player element whenever its playing state, chosen set or status line changes. */
export const MUSIC_STATE = 'music:state';
export interface MusicState {
  playing: boolean; title: string | null; status: string;
  /** Seconds into the current set, and its length once the browser knows it. */
  elapsed: number; duration: number | null;
  /** The set the queue plays when this one ends. */
  next: string | null;
}
const SHOW = 'Drumcode Radio Live';
const SEEK_BACK_S = 10;
const SEEK_AHEAD_S = 30;
/** Unplayable sets skipped in a row before the queue stops. */
const MAX_SKIPS = 3;

/** "12:40" or "1:02:40". */
export function clockTime(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, r = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`;
}

/** The episode code ("DCR851") from a set title, or the title itself when it has none. */
export function setCode(title: string): string {
  return /^DCR\d+/i.exec(title)?.[0].toUpperCase() ?? title;
}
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
  const episodes = new Map<string, Episode>();
  for (const item of rss.querySelectorAll('channel > item')) {
    const src = item.querySelector('enclosure')?.getAttribute('url');
    const title = item.querySelector('title')?.textContent?.trim();
    // Each episode's square cover, for the lock screen (an XML document matches the prefixed tag name).
    const art = item.getElementsByTagName('itunes:image')[0]?.getAttribute('href') ?? undefined;
    if (src?.startsWith(MEDIA_BASE) && title) {
      const name = title.replace(/^(DCR\d+)\s*[-–—]\s*Drumcode Radio Live\s*[-–—]\s*/i, '$1 · ');
      episodes.set(src, art?.startsWith('https://') ? { src, title: name, art } : { src, title: name });
    }
  }
  return [...episodes.values()];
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
  // One audio element for the whole queue: Safari and iOS only let a page start sound without a tap on an element
  // that has already played, so swapping its source keeps the queue going from set to set.
  let audio: HTMLAudioElement | undefined;
  let loading: Promise<void> | undefined;
  let fetched = false;
  let attempt = 0;
  let isPlaying = false;
  let load = 0; // counts sources put on the element, so one failure is handled once
  let failedLoad = -1;
  let skips = 0;
  let shown = -1;
  const session = typeof navigator !== 'undefined' && 'mediaSession' in navigator ? navigator.mediaSession : null;

  function emit() {
    const duration = audio && Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : null;
    const detail: MusicState = { playing: isPlaying, title: selected?.title ?? null, status: status.textContent ?? '',
      elapsed: audio?.currentTime ?? 0, duration, next: upNext()?.title ?? null };
    el.dispatchEvent(new CustomEvent<MusicState>(MUSIC_STATE, { detail }));
  }

  /** Tells the browser what is playing, for Now Playing, the lock screen and the media keys. */
  function describe() {
    if (!session || !selected || typeof MediaMetadata === 'undefined') return;
    try {
      const name = selected.title.replace(/^DCR\d+\s*·\s*/i, '');
      session.metadata = new MediaMetadata({
        title: name || selected.title, artist: `${SHOW} · ${setCode(selected.title)}`, album: 'Tape reading',
        artwork: selected.art ? [{ src: selected.art, sizes: '1400x1400', type: 'image/jpeg' }] : [],
      });
    } catch { /* Media keys are a nicety; playback goes on. */ }
  }

  function position() {
    if (!session?.setPositionState || !audio || !Number.isFinite(audio.duration) || audio.duration <= 0) return;
    try {
      session.setPositionState({ duration: audio.duration, playbackRate: audio.playbackRate || 1,
        position: Math.min(audio.currentTime, audio.duration) });
    } catch { /* ignore */ }
  }

  function seek(to: number) {
    if (!audio || !Number.isFinite(to)) return;
    const end = Number.isFinite(audio.duration) ? audio.duration : Infinity;
    audio.currentTime = Math.max(0, Math.min(to, end - 1));
    position();
    emit();
  }

  function setStatus(text: string) {
    status.textContent = text;
    emit();
  }

  function syncSelection() {
    summary.textContent = selected?.title ?? 'Choose set';
    summary.title = selected?.title ?? 'Choose a techno set';
    for (const [src, button] of entries) button.setAttribute('aria-current', String(src === selected?.src));
    emit();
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
      const bySrc = new Map(sets.map(set => [set.src, set]));
      // Sets already listed (the built-in four, or the remembered one) take the feed's cover art.
      const withArt = (set: Episode): Episode => set.art || !bySrc.get(set.src)?.art ? set : { ...set, art: bySrc.get(set.src)!.art };
      if (selected) selected = withArt(selected);
      // The queue follows the feed, newest first, so a set reopened from last time is followed by the one
      // released before it. Sets the feed no longer lists go last.
      const extras = playlist.filter(set => !bySrc.has(set.src)).map(withArt);
      playlist = [...sets.map(set => set.src === selected?.src ? selected : set), ...extras];
      addSets(playlist);
      for (const set of playlist) list.append(entries.get(set.src)!);
      if (audio) describe();
    }).catch(() => {}).finally(() => { loading = undefined; });
  }

  function playing(on: boolean) {
    isPlaying = on;
    if (session) session.playbackState = on ? 'playing' : audio ? 'paused' : 'none';
    toggle.setAttribute('aria-pressed', String(on));
    action.textContent = on ? 'Pause' : 'Play';
    toggle.title = on ? 'Pause techno' : 'Play techno';
    emit();
  }

  function play(player: HTMLAudioElement) {
    const sequence = ++attempt, source = load;
    setStatus('Loading…');
    void player.play().then(() => {
      if (sequence === attempt) setStatus('');
    }).catch(reason => {
      if (sequence !== attempt || reason?.name === 'AbortError') return;
      if (reason?.name === 'NotAllowedError') {
        // The browser wants a tap before more sound. The queue already points at this set, so Play carries on.
        setStatus('Press Play to continue');
        playing(false);
      } else failed(source);
    });
  }

  /** A set that will not play: skip to the next one, unless several in a row have failed. */
  function failed(source: number) {
    if (source !== load || failedLoad === load) return;
    failedLoad = load;
    playing(false);
    if (++skips < MAX_SKIPS && playlist.length > 1) next();
    else { skips = 0; setStatus('Set unavailable'); }
  }

  function player(): HTMLAudioElement {
    if (audio) return audio;
    const element = document.createElement('audio');
    element.preload = 'metadata';
    element.addEventListener('timeupdate', () => {
      // Once a second is enough for the clock on the button and the lock-screen bar.
      if (Math.floor(element.currentTime) === shown) return;
      shown = Math.floor(element.currentTime);
      emit();
      position();
    });
    element.addEventListener('durationchange', () => { emit(); position(); });
    element.addEventListener('playing', () => { skips = 0; playing(true); });
    element.addEventListener('pause', () => playing(false));
    // Events can arrive after the source changed: act only when the element itself is ended or in error.
    element.addEventListener('ended', () => { if (element.ended) next(); });
    element.addEventListener('error', () => { if (element.error) failed(load); });
    el.append(element);
    return audio = element;
  }

  function start(set: Episode) {
    fetchSets();
    const element = player();
    if (selected?.src === set.src && element.getAttribute('src')) { play(element); return; }
    selected = playlist.find(known => known.src === set.src) ?? set;
    try { localStorage.setItem(LAST_SET, JSON.stringify(selected)); } catch { /* Playback still works. */ }
    load++;
    shown = -1;
    element.src = selected.src; // replaces the set playing now
    syncSelection();
    describe();
    playing(false);
    play(element);
  }

  /** The set after the current one: the queue runs down the whole list, newest first, then starts over. */
  function upNext(): Episode | undefined {
    if (playlist.length < 2) return undefined;
    const index = playlist.findIndex(set => set.src === selected?.src);
    return playlist[(index + 1) % playlist.length];
  }

  function next() {
    const set = upNext() ?? playlist[0];
    if (set) start(set);
  }

  function previous() {
    const index = playlist.findIndex(set => set.src === selected?.src);
    start(playlist[(Math.max(index, 0) - 1 + playlist.length) % playlist.length]!);
  }

  function pause() {
    if (!audio || audio.paused) return;
    attempt++;
    audio.pause();
    setStatus('');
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
    if (audio && !audio.paused) pause();
    else start(selected ?? playlist[0]!);
  });
  el.querySelector('.music-next')!.addEventListener('click', next);
  if (session) {
    const handlers: [MediaSessionAction, MediaSessionActionHandler][] = [
      ['play', () => start(selected ?? playlist[0]!)],
      ['pause', pause],
      ['stop', pause],
      ['nexttrack', next],
      ['previoustrack', previous],
      ['seekbackward', d => seek((audio?.currentTime ?? 0) - (d.seekOffset ?? SEEK_BACK_S))],
      ['seekforward', d => seek((audio?.currentTime ?? 0) + (d.seekOffset ?? SEEK_AHEAD_S))],
      ['seekto', d => { if (d.seekTime != null) seek(d.seekTime); }],
    ];
    for (const [name, run] of handlers) {
      try { session.setActionHandler(name, run); } catch { /* This browser lacks that action. */ }
    }
  }
  return el;
}

const NOTE_ICON = '<svg class="mq-note" width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><path d="M5 10.5V2.6l7-1.6v8" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><circle cx="3.4" cy="10.6" r="1.9" fill="currentColor"/><circle cx="10.4" cy="9.1" r="1.9" fill="currentColor"/></svg>';
const BARS_ICON = '<span class="mq-bars" aria-hidden="true"><i></i><i></i><i></i></span>';

/**
 * A one-click top-bar button for the Techno player: it presses the same Play/Pause, so the two never play at once.
 * Shows the set's code and where it is ("DCR851 · 12:40 / 58:12"), or "Music" before the first Play.
 */
export function mountMusicButton(music: HTMLElement): HTMLButtonElement {
  const toggle = music.querySelector<HTMLButtonElement>('.music-toggle')!;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'music-quick';
  btn.setAttribute('aria-pressed', 'false');
  btn.innerHTML = `${NOTE_ICON}${BARS_ICON}<span class="mq-txt">Music</span>`;
  const txt = btn.querySelector<HTMLElement>('.mq-txt')!;
  let started = false;
  const draw = ({ playing, title, status, elapsed, duration, next }: MusicState) => {
    started ||= playing || status !== '';
    btn.setAttribute('aria-pressed', String(playing));
    const clock = `${clockTime(elapsed)}${duration ? ` / ${clockTime(duration)}` : ''}`;
    // Before the first Play it just says Music; after that it names the set and where it is, paused or not.
    txt.textContent = !started || !title ? status || 'Music'
      : `${setCode(title)} · ${status || clock}`;
    const set = title ? ` · ${title}` : '';
    const then = next ? `\nNext: ${next}` : '';
    btn.title = (playing ? `Pause music${set} (${clock})` : `Play ${SHOW}${set}`) + then;
    btn.setAttribute('aria-label', playing ? 'Pause music' : 'Play music');
  };
  draw({ playing: toggle.getAttribute('aria-pressed') === 'true', title: null, status: '', elapsed: 0, duration: null, next: null });
  music.addEventListener(MUSIC_STATE, e => draw((e as CustomEvent<MusicState>).detail));
  btn.addEventListener('click', () => toggle.click());
  return btn;
}
