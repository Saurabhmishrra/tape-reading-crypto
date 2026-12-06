import { DRAWER_DEFAULT_FRAC } from '../config';

const TABS = [
  { id: 'lab', label: 'Lab', body: 'The scorecard appears here: for each level type, how often real levels held against random ones.' },
  { id: 'venues', label: 'Venues', body: 'Per-venue book depth and feed health appear here once the page is connected.' },
  { id: 'notes', label: 'Notes', body: 'How levels are built, how the grading works, and what the numbers do not say.' },
] as const;

export interface DrawerHandle { el: HTMLElement; panel(id: string): HTMLElement; select(id: string): void }

export function mountDrawer(): DrawerHandle {
  const el = document.createElement('section');
  el.className = 'drawer';
  el.setAttribute('aria-label', 'Lab, Venues and Notes');
  el.style.setProperty('--drawer-h', `${Math.round(DRAWER_DEFAULT_FRAC * 100)}vh`);
  el.innerHTML = `
    <div class="drawer-grip" role="separator" aria-orientation="horizontal" aria-label="Resize drawer" tabindex="0"></div>
    <div class="drawer-tabs" role="tablist"></div>
    <div class="drawer-body"></div>`;
  const tabs = el.querySelector<HTMLElement>('.drawer-tabs')!;
  const body = el.querySelector<HTMLElement>('.drawer-body')!;
  for (const t of TABS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.role = 'tab';
    b.id = `tab-${t.id}`;
    b.textContent = t.label;
    b.dataset.tab = t.id;
    b.addEventListener('click', () => select(t.id));
    tabs.append(b);
    const p = document.createElement('div');
    p.className = 'drawer-panel';
    p.role = 'tabpanel';
    p.id = `panel-${t.id}`;
    p.setAttribute('aria-labelledby', b.id);
    if (t.id === 'venues') p.innerHTML = `<p class="placeholder">${t.body}</p>`;
    body.append(p);
  }
  function select(id: string) {
    tabs.querySelectorAll<HTMLElement>('button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === id)));
    body.querySelectorAll<HTMLElement>('.drawer-panel').forEach((p) => { p.hidden = p.id !== `panel-${id}`; });
  }
  select('lab');

  // Resize: drag the grip, or use arrow keys when it has focus.
  const grip = el.querySelector<HTMLElement>('.drawer-grip')!;
  const setH = (px: number) => {
    const max = window.innerHeight * 0.75;
    el.style.setProperty('--drawer-h', `${Math.min(max, Math.max(120, px))}px`);
  };
  grip.addEventListener('pointerdown', (e) => {
    grip.setPointerCapture(e.pointerId);
    const move = (m: PointerEvent) => setH(window.innerHeight - m.clientY - footerH());
    const up = () => { grip.removeEventListener('pointermove', move); grip.removeEventListener('pointerup', up); };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', up);
  });
  grip.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    setH(el.getBoundingClientRect().height + (e.key === 'ArrowUp' ? 24 : -24));
  });
  const footerH = () => document.querySelector('.footer')?.getBoundingClientRect().height ?? 0;

  return { el, panel: (id) => body.querySelector<HTMLElement>(`#panel-${id}`)!, select };
}
