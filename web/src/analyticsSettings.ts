import { excludeBrowser, includeBrowser, isExcluded, privacySignal } from './analytics';

const status = document.getElementById('status')!;
const choice = document.querySelector<HTMLButtonElement>('#choice')!;

async function update(change?: 'exclude' | 'include') {
  choice.disabled = true;
  try {
    if (change === 'exclude' || (!change && isExcluded())) await excludeBrowser();
    if (change === 'include') await includeBrowser();
    const excluded = isExcluded();
    status.textContent = excluded ? 'This browser is excluded.' : privacySignal()
      ? 'Your browser’s privacy signal excludes visits.' : 'This browser is eligible to be counted.';
    choice.hidden = privacySignal() && !excluded;
    choice.textContent = excluded ? 'Allow future visits to count' : 'Exclude this browser';
    choice.onclick = () => { void update(isExcluded() ? 'include' : 'exclude'); };
  } catch {
    let excluded = false;
    try { excluded = isExcluded(); } catch { /* Storage is disabled. */ }
    status.textContent = excluded ? 'Future visits are excluded. Retry to clear earlier visits.'
      : 'Browser settings could not be saved. Check site storage and try again.';
    choice.hidden = false;
    choice.textContent = 'Retry';
    choice.onclick = () => { void update(change); };
  } finally {
    choice.disabled = false;
  }
}

const optOut = location.hash === '#exclude';
if (optOut) history.replaceState(null, '', location.pathname + location.search);
void update(optOut ? 'exclude' : undefined);
