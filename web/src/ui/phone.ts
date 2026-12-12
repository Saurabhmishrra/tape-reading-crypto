import type { DrawerTab, mountDrawer } from './drawer';

export const PHONE_QUERY = '(max-width: 899px)';
const PANELS: Array<[DrawerTab, string]> = [
  ['lab', 'Lab'], ['flow', 'Flow'], ['study', 'Study'], ['replay', 'Replay'], ['venues', 'Venues'], ['notes', 'Notes'],
];

export interface PhoneOpts {
  drawer: ReturnType<typeof mountDrawer>;
  /** A panel was chosen (or '' when cleared), so the research code can start its own work. */
  onShow?: (id: string) => void;
  /** The layout crossed the breakpoint. */
  onPhone?: (phone: boolean) => void;
}

/**
 * Under 900 px the drawer is gone. A native select named "Panels" shows one panel inline instead; the panels are the
 * same elements the drawer holds, moved here and given back on return to desktop.
 */
export function mountPhone({ drawer, onShow, onPhone }: PhoneOpts) {
  const el = document.createElement('section');
  el.className = 'phone-panels';
  const label = document.createElement('label');
  label.htmlFor = 'phone-panel-select';
  label.textContent = 'Panels';
  const select = document.createElement('select');
  select.id = 'phone-panel-select';
  select.add(new Option('Choose a panel', ''));
  for (const [id, text] of PANELS) select.add(new Option(text, id));
  select.selectedIndex = 0;
  const host = document.createElement('div');
  host.className = 'phone-panel-host';
  const bar = document.createElement('div');
  bar.className = 'phone-panels-bar';
  bar.append(label, select);
  el.append(bar, host);

  let phone = false;
  const home = new Map<DrawerTab, HTMLElement>(PANELS.map(([id]) => [id, drawer.panel(id).parentElement!]));

  function show() {
    for (const [id] of PANELS) drawer.panel(id).hidden = select.value !== id;
    onShow?.(select.value);
  }

  function setPhone(next: boolean) {
    if (next === phone) return;
    phone = next;
    if (phone) {
      host.append(...PANELS.map(([id]) => drawer.panel(id)));
      select.value = '';
      for (const [id] of PANELS) drawer.panel(id).hidden = true;
    } else {
      for (const [id] of PANELS) home.get(id)!.append(drawer.panel(id));
      drawer.refresh();
    }
    onPhone?.(phone);
  }

  select.addEventListener('change', show);
  const query = typeof matchMedia === 'function' ? matchMedia(PHONE_QUERY) : null;
  query?.addEventListener('change', event => setPhone(event.matches));
  return { el, setPhone, open(id: DrawerTab) {
    if (!phone) { drawer.select(id); return; }
    select.value = id;
    show();
    el.scrollIntoView({ block: 'start' });
  }, init() { if (query) setPhone(query.matches); } };
}
