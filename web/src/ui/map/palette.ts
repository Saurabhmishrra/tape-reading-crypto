// Canvas colours. Mirrors the CSS variables in ui/styles.css (canvas cannot read var() at draw time
// without a style lookup per frame); change both together.
export const PALETTE = {
  ink: '#0A0B0D',
  deck: '#111317',
  rule: '#1E2228',
  rule2: '#2A2F36',
  text: '#E8EAED',
  muted: '#8B929A',
  /** Spot CVD line. */
  spot: '#FFA94D',
  sma: '#A9A3FF',
  faint: '#555C64',
  buy: '#1FCB7A',
  sell: '#F2475B',
  buyText: '#3EE08F',
  sellText: '#FF6B7B',
  holds: '#F2EDE4',
  breaks: '#F5B83D',
  random: '#8B929A',
  collecting: '#555C64',
  /** Resting bids: ink, deep green, green, bright green, near white. */
  bidRamp: ['#0A0B0D', '#07261A', '#0B5E3B', '#1FCB7A', '#D9FFEA'],
  /** Resting asks: ink, deep red, red, bright red, near white. */
  askRamp: ['#0A0B0D', '#2B0B11', '#7A1626', '#F2475B', '#FFE3E7'],
  /** Where each ramp colour sits on the 0..1 log scale of resting size. */
  rampStops: [0, 0.45, 0.75, 0.93, 1],
} as const;
export const FONT_NUM = "'JetBrains Mono', ui-monospace, monospace";
export const FONT_UI = "'Space Grotesk', system-ui, sans-serif";
