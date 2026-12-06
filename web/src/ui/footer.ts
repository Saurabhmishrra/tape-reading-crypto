export function mountFooter(): HTMLElement {
  const el = document.createElement('footer');
  el.className = 'footer';
  const left = document.createElement('span');
  left.textContent = 'Market data, not trade advice.';
  const right = document.createElement('span');
  right.textContent = 'Designed and specified by @Saurabhmishrra · built with Claude.';
  el.append(left, right);
  return el;
}
