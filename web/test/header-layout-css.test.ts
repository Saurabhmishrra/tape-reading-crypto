import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('../src/ui/styles.css', import.meta.url), 'utf8');

const phoneAt = css.indexOf('@media (max-width: 899px)');
const desktop = css.slice(0, phoneAt);

/** The declarations of the last rule with exactly this selector, inside `scope` (default: the desktop part of the file). */
function rule(selector: string, scope = desktop): string {
  const esc = selector.replace(/[.[\]()*+?^$|\\]/g, '\\$&');
  const all = [...scope.matchAll(new RegExp(`(?:^|[\\s}])${esc}\\s*\\{([^}]*)\\}`, 'g'))];
  return all.at(-1)?.[1] ?? '';
}
const phoneBlock = css.slice(phoneAt);

describe('chart header fit (css source)', () => {
  it('wraps to a second row instead of squeezing the market block', () => {
    const header = rule('.chart-header');
    expect(header).toMatch(/flex-wrap:\s*wrap/);
    expect(header).not.toMatch(/(^|[;\s])height:\s*36px/);
    expect(header).toMatch(/min-height:\s*36px/);
    expect(rule('.map-market .coin')).toMatch(/flex:\s*none/);
    expect(rule('.map-market .px')).toMatch(/flex:\s*none/);
    expect(rule('.map-status')).toMatch(/flex:\s*none/);
  });

  it('the toolbar can never be wider than the header', () => {
    const bar = rule('.map-toolbar');
    expect(bar).toMatch(/max-width:\s*100%/);
    expect(bar).toMatch(/flex-wrap:\s*wrap/);
  });

  it('the phone rule beats the desktop flex: none, with ranges and overlays on their own rows', () => {
    const bar = rule('.map-toolbar', phoneBlock);
    expect(bar).toMatch(/flex:\s*1 1 100%/);
    expect(bar).toMatch(/flex-direction:\s*column/);
    expect(bar).toMatch(/min-width:\s*0/);
  });
});
