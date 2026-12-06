// Canvas colours. Mirrors the CSS variables in ui/styles.css (canvas cannot read var() at draw time
// without a style lookup per frame); change both together.
export const PALETTE = {
  ink: '#070B0D',
  panel: '#0C1317',
  rule: '#15202A',
  text: '#E8F1EE',
  muted: '#8FA3A8',
  bid: '#39C6E3',
  ask: '#FF7A6B',
  holds: '#9FF2C8',
  breaks: '#FFB547',
  random: '#5E6E75',
  ramp: ['#1B1446', '#0F7C86', '#9FF2C8', '#FFFFFF'],
} as const;
export const FONT_NUM = "'JetBrains Mono', ui-monospace, monospace";
export const FONT_UI = "'Space Grotesk', system-ui, sans-serif";
