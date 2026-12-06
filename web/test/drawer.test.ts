// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { mountDrawer } from '../src/ui/drawer';

describe('research drawer', () => {
  it('gives the market the initial view and keeps research one click away', () => {
    const drawer = mountDrawer();
    const body = drawer.el.querySelector<HTMLElement>('.drawer-body')!;
    const toggle = drawer.el.querySelector<HTMLButtonElement>('.drawer-toggle')!;
    expect(body.hidden).toBe(true);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');

    drawer.el.querySelector<HTMLButtonElement>('#tab-lab')!.click();
    expect(body.hidden).toBe(false);
    expect(drawer.panel('lab').hidden).toBe(false);
    expect(drawer.panel('notes').hidden).toBe(true);

    drawer.select('notes');
    expect(drawer.panel('notes').hidden).toBe(false);
    toggle.click();
    expect(body.hidden).toBe(true);
    toggle.click();
    expect(drawer.panel('notes').hidden).toBe(false);
  });
});
