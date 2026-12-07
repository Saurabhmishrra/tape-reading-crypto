const PLAYLIST_URL = 'https://soundcloud.com/adambeyer/sets/drumcode-radio-live';
const PLAYER_URL = new URL('https://w.soundcloud.com/player/');
PLAYER_URL.search = new URLSearchParams({
  url: 'https://api.soundcloud.com/playlists/8751394',
  auto_play: 'false',
  visual: 'false',
  show_artwork: 'false',
  show_teaser: 'false',
  color: '#1fcb7a',
}).toString();

export function mountMusic() {
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'music-toggle';
  toggle.textContent = 'Techno';
  toggle.setAttribute('aria-expanded', 'false');
  toggle.setAttribute('aria-controls', 'music-player');

  const panel = document.createElement('section');
  panel.id = 'music-player';
  panel.className = 'music-player';
  panel.hidden = true;
  panel.setAttribute('aria-label', 'Techno playlist');
  const link = document.createElement('a');
  link.href = PLAYLIST_URL;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = 'Drumcode Radio Live on SoundCloud ↗';
  panel.append(link);

  const player = document.createElement('iframe');
  player.title = 'Drumcode Radio Live player';
  player.allow = 'encrypted-media';
  toggle.addEventListener('click', () => {
    const open = panel.hidden;
    panel.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    if (open) {
      player.src = PLAYER_URL.href;
      panel.append(player);
    } else {
      player.remove();
    }
  });

  return { toggle, panel };
}
