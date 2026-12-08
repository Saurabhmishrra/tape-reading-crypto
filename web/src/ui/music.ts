const FEED_URL = 'https://rss.libsyn.com/shows/28098/destinations/52647.xml';
const MEDIA_BASE = 'https://traffic.libsyn.com/secure/drumcode/';
const FALLBACK = [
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

export function mountMusic(fetchFn: typeof fetch = fetch): HTMLElement {
  const el = document.createElement('div');
  el.className = 'music';
  el.innerHTML = `
    <button type="button" class="music-toggle" aria-label="Techno" aria-pressed="false" title="Play techno">
      <span class="music-action" aria-hidden="true">Play</span><span>Techno</span>
    </button>
    <div class="music-controls" hidden>
      <select aria-label="Drumcode Radio Live playlist"></select>
      <button type="button" class="music-next" aria-label="Next techno set" title="Next techno set">›</button>
      <a class="music-credit" aria-label="Drumcode Radio Live" title="Drumcode Radio Live" href="${FEED_URL}" target="_blank" rel="noopener noreferrer">↗</a>
      <span class="music-status" role="status"></span>
    </div>
    <audio preload="none"></audio>`;

  const toggle = el.querySelector<HTMLButtonElement>('.music-toggle')!;
  const action = toggle.querySelector<HTMLElement>('.music-action')!;
  const controls = el.querySelector<HTMLElement>('.music-controls')!;
  const selector = el.querySelector<HTMLSelectElement>('select')!;
  const audio = el.querySelector<HTMLAudioElement>('audio')!;
  const status = el.querySelector<HTMLElement>('.music-status')!;
  let episodes = FALLBACK;
  let activeSrc = '';
  let playAttempt = 0;

  function showEpisodes() {
    selector.replaceChildren(...episodes.map(({ title, src }) => {
      const option = document.createElement('option');
      option.value = src;
      option.textContent = title;
      return option;
    }));
    selector.value = activeSrc;
  }

  function showStatus(text: string, failed = false) {
    status.textContent = text;
    status.classList.toggle('music-error', failed);
  }

  function play() {
    const attempt = ++playAttempt;
    showStatus('Loading…');
    void audio.play().then(() => {
      if (attempt === playAttempt) showStatus('');
    }).catch(reason => {
      if (attempt !== playAttempt || reason?.name === 'AbortError') return;
      showStatus(reason?.name === 'NotAllowedError' ? 'Press Play to start this set' : 'Set unavailable', true);
    });
  }

  function start(src: string) {
    if (!src || src === activeSrc) return;
    activeSrc = src;
    selector.value = src;
    audio.src = src;
    audio.load();
    play();
  }

  function next() {
    const current = episodes.findIndex(episode => episode.src === activeSrc);
    const nextSrc = episodes[(current + 1) % episodes.length]!.src;
    if (nextSrc === activeSrc) play();
    else start(nextSrc);
  }

  toggle.addEventListener('click', () => {
    if (!audio.paused) {
      playAttempt++;
      audio.pause();
      showStatus('');
    } else if (controls.hidden) {
      controls.hidden = false;
      showEpisodes();
      start(episodes[0]!.src);
      void loadPlaylist(fetchFn).then(loaded => {
        if (!loaded.length) return;
        const current = episodes.find(episode => episode.src === activeSrc);
        episodes = current && !loaded.some(episode => episode.src === current.src) ? [current, ...loaded] : loaded;
        showEpisodes();
      }).catch(() => {});
    } else play();
  });
  audio.addEventListener('play', () => {
    toggle.setAttribute('aria-pressed', 'true');
    toggle.title = 'Pause techno';
    action.textContent = 'Pause';
  });
  audio.addEventListener('pause', () => {
    toggle.setAttribute('aria-pressed', 'false');
    toggle.title = 'Play techno';
    action.textContent = 'Play';
  });
  audio.addEventListener('ended', next);
  audio.addEventListener('error', () => { if (audio.error) showStatus('Set unavailable', true); });
  const selectEpisode = () => start(selector.value);
  selector.addEventListener('input', selectEpisode);
  selector.addEventListener('change', selectEpisode);
  el.querySelector('.music-next')!.addEventListener('click', next);
  return el;
}
