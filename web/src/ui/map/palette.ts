// Canvas colours. Mirrors the CSS variables in ui/styles.css (canvas cannot read var() at draw time
// without a style lookup per frame); change both together.
export const PALETTE = {
  ink: '#091113',
  deck: '#0C171A',
  rule: '#17252A',
  rule2: '#22353B',
  text: '#D5E3E0',
  muted: '#7D9591',
  faint: '#4B605D',
  buy: '#5CC8E6',
  sell: '#EF8A74',
  holds: '#8FE3C8',
  breaks: '#E8B04A',
  random: '#6E8388',
  collecting: '#4B605D',
  /** Heat ramp: ink, indigo, teal, mint, white. */
  ramp: ['#091113', '#160F38', '#1F5C6B', '#8FE3C8', '#F4FFFB'],
  /** Where each ramp colour sits on the 0..1 log scale of resting size (the mockup's stops). */
  rampStops: [0, 0.12, 0.42, 0.74, 1],
} as const;
export const FONT_NUM = "'JetBrains Mono', ui-monospace, monospace";
export const FONT_UI = "'Space Grotesk', system-ui, sans-serif";
