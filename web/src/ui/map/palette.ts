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
  /** Resting bids: dim green at the window floor, mid green, clear green, bright green, near white. Empty price is not drawn (black). */
  bidRamp: ['#0A2A1C', '#0F5E3C', '#19A564', '#5CEBA4', '#E8FFF2'],
  /** Resting asks: dim red at the window floor, mid red, clear red, bright red, near white. */
  askRamp: ['#2E101A', '#7E1A2B', '#D6364C', '#FF8A98', '#FFEAED'],
  /** Where each ramp colour sits on the 0..1 log scale of resting size. Ordinary liquidity (20th-60th pct) lands in the mid colours. */
  rampStops: [0, 0.3, 0.65, 0.9, 1],
} as const;
export const FONT_NUM = "'JetBrains Mono', ui-monospace, monospace";
export const FONT_UI = "'Space Grotesk', system-ui, sans-serif";
