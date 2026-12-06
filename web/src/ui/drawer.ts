import { DRAWER_DEFAULT_FRAC } from '../config';

const TABS = [
  { id: 'lab', label: 'Lab' },
  { id: 'flow', label: 'Flow' },
  { id: 'replay', label: 'Replay' },
  { id: 'study', label: 'Study' },
  { id: 'venues', label: 'Venues' },
  { id: 'notes', label: 'Notes' },
] as const;

type DrawerTab = typeof TABS[number]['id'];

export function mountDrawer() {
  const el = document.createElement('section');
  el.className = 'drawer';
  el.setAttribute('aria-label', 'Market research');
  el.dataset.open = 'false';
  el.style.setProperty('--drawer-h', `${Math.round(DRAWER_DEFAULT_FRAC * 100)}vh`);
  el.innerHTML = `
    <div class="drawer-grip" role="separator" aria-orientation="horizontal" aria-label="Resize research drawer" tabindex="0" hidden></div>
    <div class="drawer-rail">
      <div class="drawer-tabs" role="tablist" aria-label="Research views"></div>
      <button type="button" class="drawer-toggle" aria-expanded="false" aria-controls="research-content">Show research</button>
    </div>
    <div class="drawer-body" id="research-content" hidden></div>`;
  const tabs = el.querySelector<HTMLElement>('.drawer-tabs')!;
  const body = el.querySelector<HTMLElement>('.drawer-body')!;
  const toggle = el.querySelector<HTMLButtonElement>('.drawer-toggle')!;
  const grip = el.querySelector<HTMLElement>('.drawer-grip')!;
  const buttons = new Map<DrawerTab, HTMLButtonElement>();
  const panels = new Map<DrawerTab, HTMLElement>();
  let active: DrawerTab = 'lab';
  let open = false;

  function update() {
    el.dataset.open = String(open);
    body.hidden = !open;
    grip.hidden = !open;
    toggle.textContent = open ? 'Hide research' : 'Show research';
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

  for (const { id, label } of TABS) {
    const button = document.createElement('button');
    button.type = 'button';
    button.role = 'tab';
    button.id = `tab-${id}`;
    button.textContent = label;
    button.setAttribute('aria-controls', `panel-${id}`);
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
    body.append(panel);
  }

  toggle.addEventListener('click', () => {
    open = !open;
    update();
  });
  body.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    open = false;
    update();
    toggle.focus();
  });
  update();

  function setHeight(px: number) {
    const max = window.innerHeight * 0.64;
    const height = Math.min(max, Math.max(160, px));
    el.style.setProperty('--drawer-h', `${height}px`);
    grip.setAttribute('aria-valuenow', String(Math.round(height)));
  }
  grip.addEventListener('pointerdown', event => {
    grip.setPointerCapture(event.pointerId);
    const initialHeight = el.getBoundingClientRect().height;
    const initialY = event.clientY;
    const move = (e: PointerEvent) => setHeight(initialHeight + initialY - e.clientY);
    const stop = () => grip.removeEventListener('pointermove', move);
    grip.addEventListener('pointermove', move);
    grip.addEventListener('lostpointercapture', stop, { once: true });
  });
  grip.addEventListener('keydown', event => {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    setHeight(el.getBoundingClientRect().height + (event.key === 'ArrowUp' ? 24 : -24));
  });

  return { el, panel(id: DrawerTab) { return panels.get(id)!; }, select };
}
