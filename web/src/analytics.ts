// Each Pages project shares an origin. Scope the storage keys and the page-load trigger to Tape.
const ID = 'tape:audience:visitor';
const EXCLUDED = 'tape:audience:excluded';
const base: string | undefined = import.meta.env.VITE_ANALYTICS_BASE;
export const isExcluded = () => localStorage.getItem(EXCLUDED) === '1';
export const privacySignal = () => navigator.doNotTrack === '1' ||
  (navigator as Navigator & { globalPrivacyControl?: boolean }).globalPrivacyControl === true;

async function send(action: 'visit' | 'exclude', id: string) {
  if (!base) throw new Error('Analytics service unavailable');
  const response = await fetch(`${base}/${action}`, {
    method: 'POST', body: id, credentials: 'omit', referrerPolicy: 'no-referrer',
    keepalive: true, signal: AbortSignal.timeout(6000),
  });
  if (!response.ok) throw new Error('Analytics service unavailable');
}

async function forgetHistory() {
  const id = localStorage.getItem(ID);
  if (id) {
    await send('exclude', id);
    if (localStorage.getItem(ID) === id) localStorage.removeItem(ID);
  }
}

export async function excludeBrowser() {
  localStorage.setItem(EXCLUDED, '1');
  await forgetHistory();
}

export async function includeBrowser() {
  await forgetHistory();
  localStorage.removeItem(EXCLUDED);
}

export function countDashboardLoad() {
  if (!base || location.hostname !== 'saurabhmishrra.github.io' ||
      !/^\/tape-reading-crypto\/(?:index\.html)?$/.test(location.pathname) ||
      new URLSearchParams(location.search).get('demo') === '1' || navigator.webdriver) return;
  async function count() {
    if (isExcluded()) { await forgetHistory(); return; }
    if (privacySignal()) return;
    let id = localStorage.getItem(ID);
    if (!id) {
      id = crypto.randomUUID();
      localStorage.setItem(ID, id);
    }
    await send('visit', id);
  }
  function onceVisible() {
    if (document.visibilityState !== 'visible') return;
    document.removeEventListener('visibilitychange', onceVisible);
    // Serialise first visits from simultaneously opened tabs.
    void (navigator.locks ? navigator.locks.request(ID, count) : count()).catch(() => {});
  }
  document.addEventListener('visibilitychange', onceVisible);
  onceVisible();
}
