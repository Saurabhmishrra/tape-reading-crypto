// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clockTime, mountMusic, mountMusicButton, setCode } from '../src/ui/music';

type Handler = (d: { seekTime?: number; seekOffset?: number }) => void;
const handlers = new Map<string, Handler>();
const session: { metadata: unknown; playbackState: string; setActionHandler: (n: string, h: Handler) => void; setPositionState: ReturnType<typeof vi.fn> } = {
  metadata: null, playbackState: 'none',
  setActionHandler: (n, h) => { handlers.set(n, h); },
  setPositionState: vi.fn(),
};
class Metadata { constructor(public init: { title: string; artist: string; album: string; artwork: unknown[] }) {} }
const offline = () => new Promise<Response>(() => {}); // the feed never answers: the built-in four sets
let play: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  localStorage.clear();
  handlers.clear();
  session.metadata = null;
  session.playbackState = 'none';
  vi.stubGlobal('MediaMetadata', Metadata);
  Object.defineProperty(navigator, 'mediaSession', { value: session, configurable: true });
  play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
});
afterEach(() => {
  play.mockRestore();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, 'mediaSession');
  localStorage.clear();
});

const at = (audio: HTMLAudioElement, elapsed: number, duration: number) => {
  Object.defineProperty(audio, 'currentTime', { value: elapsed, configurable: true, writable: true });
  Object.defineProperty(audio, 'duration', { value: duration, configurable: true });
  audio.dispatchEvent(new Event('timeupdate'));
};

describe('clock and set code', () => {
  it('formats minutes and hours, and pulls the DCR code', () => {
    expect(clockTime(760)).toBe('12:40');
    expect(clockTime(3492)).toBe('58:12');
    expect(clockTime(3760)).toBe('1:02:40');
    expect(clockTime(-3)).toBe('0:00');
    expect(setCode('DCR851 · Kevin de Vries live from Club Space')).toBe('DCR851');
    expect(setCode('Special mix')).toBe('Special mix');
  });
});

describe('top-bar music button', () => {
  it('plays the playlist through the Techno player, shows the set and time, and pauses', async () => {
    const music = mountMusic(offline);
    const btn = mountMusicButton(music);
    const toggle = music.querySelector<HTMLButtonElement>('.music-toggle')!;
    expect(btn.textContent).toBe('Music');
    expect(btn.getAttribute('aria-pressed')).toBe('false');

    btn.click();
    const audio = music.querySelector('audio')!;
    expect(audio.src).toContain('drumcodelive853_online.mp3'); // newest set first
    expect(btn.textContent).toBe('DCR853 · Loading…');
    await vi.waitFor(() => expect(btn.textContent).not.toContain('Loading'));
    audio.dispatchEvent(new Event('playing'));
    expect(btn.getAttribute('aria-pressed')).toBe('true');
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    at(audio, 760, 3492);
    expect(btn.textContent).toBe('DCR853 · 12:40 / 58:12');
    expect(btn.title).toContain('Adam Beyer live from Ritvales Festival');

    Object.defineProperty(audio, 'paused', { value: false, configurable: true });
    const pause = vi.spyOn(audio, 'pause').mockImplementation(() => { audio.dispatchEvent(new Event('pause')); });
    btn.click();
    expect(pause).toHaveBeenCalled();
    expect(btn.getAttribute('aria-pressed')).toBe('false');
    expect(btn.textContent).toBe('DCR853 · 12:40 / 58:12'); // still says where it stopped
    expect(music.querySelectorAll('audio')).toHaveLength(1);
  });

  it('follows a set picked in the Techno list', async () => {
    const music = mountMusic(offline);
    const btn = mountMusicButton(music);
    [...music.querySelectorAll<HTMLButtonElement>('.music-list button')].find(b => b.textContent?.includes('Kevin'))!.click();
    const audio = music.querySelector('audio')!;
    await vi.waitFor(() => expect(btn.textContent).not.toContain('Loading'));
    audio.dispatchEvent(new Event('playing'));
    at(audio, 5, 3492);
    expect(btn.textContent).toBe('DCR851 · 0:05 / 58:12');
  });
});

describe('media session', () => {
  it('names the real set, keeps the position, and answers the media keys', () => {
    const music = mountMusic(offline);
    music.querySelector<HTMLButtonElement>('.music-toggle')!.click();
    const first = music.querySelector('audio')!;
    expect((session.metadata as Metadata).init).toMatchObject({
      title: 'Adam Beyer live from Ritvales Festival', artist: 'Drumcode Radio Live · DCR853',
    });
    first.dispatchEvent(new Event('playing'));
    expect(session.playbackState).toBe('playing');
    at(first, 100, 7000);
    expect(session.setPositionState).toHaveBeenLastCalledWith({ duration: 7000, playbackRate: 1, position: 100 });

    handlers.get('seekto')!({ seekTime: 1200 });
    expect(first.currentTime).toBe(1200);
    handlers.get('seekforward')!({});
    expect(first.currentTime).toBe(1230);
    handlers.get('seekbackward')!({});
    expect(first.currentTime).toBe(1220);

    handlers.get('nexttrack')!({});
    expect(music.querySelector('audio')!.src).toContain('drumcodelive852_online.mp3');
    expect((session.metadata as Metadata).init.artist).toBe('Drumcode Radio Live · DCR852');
    handlers.get('previoustrack')!({});
    expect(music.querySelector('audio')!.src).toContain('drumcodelive853_online.mp3');
    handlers.get('previoustrack')!({});
    expect(music.querySelector('audio')!.src).toContain('dcr50.mp3'); // wraps to the oldest
    expect([...handlers.keys()]).toEqual(expect.arrayContaining(['play', 'pause', 'nexttrack', 'previoustrack', 'seekto']));
  });

  it('adds the feed cover art to the set already playing', async () => {
    const src = 'https://traffic.libsyn.com/secure/drumcode/drumcodelive853_online.mp3?dest-id=52647';
    const art = 'https://static.libsyn.com/p/assets/x/DCR853_SQUARE.jpg';
    const feed = vi.fn(async () => new Response(`<rss xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel><item>
      <title>DCR853 – Drumcode Radio Live - Adam Beyer live from Ritvales Festival</title>
      <itunes:image href="${art}" /><enclosure url="${src}" /></item></channel></rss>`));
    const music = mountMusic(feed);
    music.querySelector<HTMLButtonElement>('.music-toggle')!.click();
    await vi.waitFor(() => expect((session.metadata as Metadata).init.artwork).toEqual([{ src: art, sizes: '1400x1400', type: 'image/jpeg' }]));
  });
});

describe('queue', () => {
  const MEDIA = 'https://traffic.libsyn.com/secure/drumcode/';
  const item = (n: number, file: string) =>
    `<item><title>DCR${n} – Drumcode Radio Live - Set ${n}</title><enclosure url="${MEDIA}${file}?dest-id=52647" /></item>`;
  const FEED = `<rss><channel>${item(853, 'drumcodelive853_online.mp3')}${item(852, 'drumcodelive852_online.mp3')}`
    + `${item(851, 'drumcodelive851.mp3')}${item(850, 'dcr50.mp3')}${item(849, 'drumcodeive849_60minv2.mp3')}`
    + `${item(848, 'drumcodelive848_online.mp3')}</channel></rss>`;
  const feed = () => Promise.resolve(new Response(FEED));
  const end = (audio: HTMLAudioElement) => {
    Object.defineProperty(audio, 'ended', { value: true, configurable: true });
    audio.dispatchEvent(new Event('ended'));
    Reflect.deleteProperty(audio, 'ended');
  };
  const fail = (audio: HTMLAudioElement) => {
    Object.defineProperty(audio, 'error', { value: { code: 4 }, configurable: true });
    audio.dispatchEvent(new Event('error'));
    Reflect.deleteProperty(audio, 'error');
  };
  const file = (audio: HTMLAudioElement) => audio.src.split('/').pop()!.split('?')[0];

  it('plays the whole list in order, newest first, on one element, after a single press', async () => {
    const music = mountMusic(feed);
    const btn = mountMusicButton(music);
    btn.click();
    const audio = music.querySelector('audio')!;
    await vi.waitFor(() => expect(music.querySelectorAll('.music-list button')).toHaveLength(6));
    const heard = [file(audio)];
    for (let i = 0; i < 6; i++) { end(audio); heard.push(file(audio)); }
    expect(heard).toEqual(['drumcodelive853_online.mp3', 'drumcodelive852_online.mp3', 'drumcodelive851.mp3', 'dcr50.mp3',
      'drumcodeive849_60minv2.mp3', 'drumcodelive848_online.mp3', 'drumcodelive853_online.mp3']); // then starts over
    expect(music.querySelectorAll('audio')).toHaveLength(1);
    expect(play).toHaveBeenCalledTimes(7);
  });

  it('carries on from a set reopened from last time to the one before it, not back to the newest', async () => {
    localStorage.setItem('tape:techno:last-set', JSON.stringify({ title: 'DCR849 · Set 849', src: `${MEDIA}drumcodeive849_60minv2.mp3?dest-id=52647` }));
    const music = mountMusic(feed);
    const btn = mountMusicButton(music);
    btn.click();
    const audio = music.querySelector('audio')!;
    expect(file(audio)).toBe('drumcodeive849_60minv2.mp3');
    await vi.waitFor(() => expect(btn.title).toContain('Next: DCR848'));
    end(audio);
    expect(file(audio)).toBe('drumcodelive848_online.mp3');
    expect([...music.querySelectorAll('.music-list button')].map(b => b.textContent!.slice(0, 6)))
      .toEqual(['DCR853', 'DCR852', 'DCR851', 'DCR850', 'DCR849', 'DCR848']);
  });

  it('skips a set that will not load, and stops after three in a row', async () => {
    const music = mountMusic(feed);
    music.querySelector<HTMLButtonElement>('.music-toggle')!.click();
    const audio = music.querySelector('audio')!;
    await vi.waitFor(() => expect(music.querySelectorAll('.music-list button')).toHaveLength(6));
    fail(audio);
    expect(file(audio)).toBe('drumcodelive852_online.mp3');
    audio.dispatchEvent(new Event('playing')); // this one plays: the skip count resets
    fail(audio);
    expect(file(audio)).toBe('drumcodelive851.mp3');
    fail(audio);
    expect(file(audio)).toBe('dcr50.mp3');
    fail(audio);
    expect(file(audio)).toBe('dcr50.mp3'); // third in a row: the queue stops here
    expect(music.querySelector('.music-status')!.textContent).toBe('Set unavailable');
  });

  it('skips once when the browser both rejects the play and reports the error for the same set', async () => {
    const music = mountMusic(feed);
    play.mockRejectedValueOnce(Object.assign(new Error('bad file'), { name: 'NotSupportedError' }));
    music.querySelector<HTMLButtonElement>('.music-toggle')!.click();
    const audio = music.querySelector('audio')!;
    await vi.waitFor(() => expect(file(audio)).toBe('drumcodelive852_online.mp3'));
    await Promise.resolve();
    expect(file(audio)).toBe('drumcodelive852_online.mp3');
  });

  it('asks for a tap when the browser blocks the next set, and Play carries on from there', async () => {
    const music = mountMusic(feed);
    const btn = mountMusicButton(music);
    btn.click();
    const audio = music.querySelector('audio')!;
    await vi.waitFor(() => expect(btn.textContent).not.toContain('Loading'));
    play.mockRejectedValueOnce(Object.assign(new Error('blocked'), { name: 'NotAllowedError' }));
    end(audio);
    await vi.waitFor(() => expect(btn.textContent).toBe('DCR852 · Press Play to continue'));
    btn.click();
    expect(file(audio)).toBe('drumcodelive852_online.mp3');
    expect(play).toHaveBeenCalledTimes(3);
  });
});
