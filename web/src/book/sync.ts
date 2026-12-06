import type { VenueId } from '../types';
import type { BookMsg } from '../feeds/types';

export function continuity(venue: VenueId, msg: BookMsg, last: number | undefined, linked: boolean) {
  const { seq, firstSeq, prevSeq } = msg;
  if (venue === 'coinbase_spot') return 'ok';
  if (!Number.isSafeInteger(seq) || last == null || seq == null) return 'gap';
  if (venue === 'binance_perp' || venue === 'binance_spot') {
    if (firstSeq == null || !Number.isSafeInteger(firstSeq) || firstSeq > seq) return 'gap';
    const futures = venue === 'binance_perp';
    if (seq < last || (seq === last && (linked || !futures))) return 'ignored';
    if (linked && futures) return prevSeq === last ? 'ok' : 'gap';
    const target = futures ? last : last + 1;
    return firstSeq <= target && seq >= target ? 'ok' : 'gap';
  }
  if (venue === 'okx_perp' || venue === 'okx_spot') {
    // Equal seq IDs can be keepalives. A prevSeq match also permits OKX's sequence resets.
    return prevSeq === last ? 'ok' : 'gap';
  }
  if (venue === 'bybit_perp') return seq > last ? 'ok' : 'ignored';
  // Bybit spot orderbook.200 deltas carry u in steps of one, so a skipped u is a gap.
  if (venue === 'bybit_spot') return seq <= last ? 'ignored' : seq === last + 1 ? 'ok' : 'gap';
  // Bitget seq only rises, not by one: a repeat or a step back means the stream is not trustworthy.
  if (venue === 'bitget_perp') return seq > last ? 'ok' : 'gap';
  return 'gap';
}
