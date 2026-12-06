// Canvas colours. Mirrors the CSS variables in ui/styles.css (canvas cannot read var() at draw time
// without a style lookup per frame); change both together.
export const PALETTE = {
  ink: '#0B111C',
  panel: '#101A29',
  rule: '#25344A',
  text: '#EDF4FF',
  muted: '#A3B4CB',
  bid: '#39C6E3',
  ask: '#FF7A6B',
  holds: '#9FF2C8',
  breaks: '#FFB547',
  random: '#697C96',
  ramp: ['#1B1446', '#0F7C86', '#9FF2C8', '#FFFFFF'],
} as const;
export const FONT_NUM = "'JetBrains Mono', ui-monospace, monospace";
export const FONT_UI = "'Space Grotesk', system-ui, sans-serif";
