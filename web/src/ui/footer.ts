export function mountFooter(): HTMLElement {
  const el = document.createElement('footer');
  el.className = 'footer';
  el.textContent = 'Market data, not trade advice.';
  return el;
}
