import { DRAWER_DEFAULT_FRAC } from '../config';
import type { Store } from '../app/state';
import { labSummaryParts } from './labSummary';

const TABS = [
  { id: 'lab', label: 'Lab' },
  { id: 'flow', label: 'Flow' },
  { id: 'study', label: 'Study' },
  { id: 'replay', label: 'Replay' },
  { id: 'venues', label: 'Venues' },
  { id: 'notes', label: 'Notes' },
] as const;

export type DrawerTab = typeof TABS[number]['id'];

/** The drawer bar: six tabs, the one-line Lab summary and an Open the Lab button. The panel rises above the bar. */
export function mountDrawer(store: Store) {
  const el = document.createElement('section');
  el.className = 'drawer';
  el.setAttribute('aria-label', 'Research');
  el.dataset.open = 'false';
  el.style.setProperty('--drawer-h', `${Math.round(DRAWER_DEFAULT_FRAC * 100)}vh`);
  el.innerHTML = `
    <div class="drawer-body" id="research-content" hidden>
      <div class="drawer-grip" role="separator" aria-orientation="horizontal" aria-label="Resize research drawer" tabindex="0"></div>
      <div class="drawer-panels"></div>
    </div>
    <div class="drawer-bar">
      <div class="drawer-tabs" role="tablist" aria-label="Research views"></div>
      <span class="drawer-summary" aria-live="polite"></span>
      <button type="button" class="drawer-open" hidden>Open the Lab</button>
      <button type="button" class="drawer-toggle" aria-expanded="false" aria-controls="research-content">Open the Lab</button>
    </div>`;
  const tabs = el.querySelector<HTMLElement>('.drawer-tabs')!;
  const body = el.querySelector<HTMLElement>('.drawer-body')!;
  const panelsEl = el.querySelector<HTMLElement>('.drawer-panels')!;
  const toggle = el.querySelector<HTMLButtonElement>('.drawer-toggle')!;
  const grip = el.querySelector<HTMLElement>('.drawer-grip')!;
  const openLab = el.querySelector<HTMLButtonElement>('.drawer-open')!;
  const summary = el.querySelector<HTMLElement>('.drawer-summary')!;
  const buttons = new Map<DrawerTab, HTMLButtonElement>();
  const panels = new Map<DrawerTab, HTMLElement>();
  let active: DrawerTab = 'lab';
  let open = false;
  let lastSummary = '';

  function update() {
    el.dataset.open = String(open);
    body.hidden = !open;
    const name = TABS.find(t => t.id === active)!.label;
    toggle.textContent = open ? 'Close' : active === 'lab' ? 'Open the Lab' : `Reopen ${name}`;
    openLab.hidden = open || active === 'lab';
    toggle.setAttribute('aria-expanded', String(open));
    for (const [id, button] of buttons) {
      button.setAttribute('aria-selected', String(open && active === id));
      button.tabIndex = id === active ? 0 : -1;
      panels.get(id)!.hidden = active !== id;
    }
    el.dispatchEvent(new CustomEvent('research:change', { detail: open ? active : '' }));
  }

  function select(id: DrawerTab) {
    active = id;
    open = true;
    update();
  }

  function drawSummary() {
    const { remote, reference, coin } = store.get();
    const { before, strong, after } = labSummaryParts(remote?.scorecard ?? null, reference, coin);
    const key = `${before}|${strong}|${after}`;
    if (key === lastSummary) return;
    lastSummary = key;
    const bold = document.createElement('b');
    bold.textContent = strong;
    summary.replaceChildren(before, ...(strong ? [bold] : []), after);
  }

  for (const { id, label } of TABS) {
    const button = document.createElement('button');
    button.type = 'button';
    button.role = 'tab';
    button.className = 'tab';
    button.id = `tab-${id}`;
    button.textContent = label;
    button.setAttribute('aria-controls', `panel-${id}`);
    button.setAttribute('aria-selected', 'false');
    button.addEventListener('click', () => select(id));
    button.addEventListener('keydown', event => {
      const delta = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
      if (!delta) return;
      event.preventDefault();
      const index = TABS.findIndex(tab => tab.id === id);
      const target = TABS[(index + delta + TABS.length) % TABS.length]!.id;
      select(target);
      buttons.get(target)!.focus();
    });
    tabs.append(button);
    buttons.set(id, button);
    const panel = document.createElement('div');
    panel.className = 'drawer-panel';
    panel.role = 'tabpanel';
    panel.id = `panel-${id}`;
    panel.setAttribute('aria-labelledby', button.id);
    panels.set(id, panel);
    panelsEl.append(panel);
  }

  toggle.addEventListener('click', () => {
    if (open) { open = false; update(); } else select(active);
  });
  openLab.addEventListener('click', () => select('lab'));
  body.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    open = false;
    update();
    toggle.focus();
  });

  function setHeight(px: number) {
    const height = Math.min(window.innerHeight * 0.64, Math.max(160, px));
    el.style.setProperty('--drawer-h', `${height}px`);
    grip.setAttribute('aria-valuenow', String(Math.round(height)));
  }
  grip.addEventListener('pointerdown', event => {
    grip.setPointerCapture(event.pointerId);
    const initialHeight = body.getBoundingClientRect().height;
    const initialY = event.clientY;
    const move = (e: PointerEvent) => setHeight(initialHeight + initialY - e.clientY);
    const stop = () => grip.removeEventListener('pointermove', move);
    grip.addEventListener('pointermove', move);
    grip.addEventListener('lostpointercapture', stop, { once: true });
  });
  grip.addEventListener('keydown', event => {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    setHeight(body.getBoundingClientRect().height + (event.key === 'ArrowUp' ? 24 : -24));
  });

  for (const key of ['remote', 'reference', 'coin'] as const) store.on(key, drawSummary);
  update();
  drawSummary();
  return { el, panel(id: DrawerTab) { return panels.get(id)!; }, select, refresh: update };
}
