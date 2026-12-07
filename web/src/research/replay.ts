import { VenueBook } from '../book/venueBook';
import { bookIsLive, type BookClock } from '../engine/freshness';
import type { Trade, VenueId } from '../types';
import type { CaptureEvent } from './types';

export class CaptureReplay {
  private books = new Map<VenueId, VenueBook>();
  private rounded = new VenueBook('hyperliquid_perp', { guess: false });
  private roundedClock: BookClock | undefined;
  private clocks = new Map<VenueId, BookClock>();
  private prints = new Map<VenueId, Trade[]>();
  private continuity = new Map<VenueId, string>();
  private index = 0;

  constructor(readonly events: CaptureEvent[]) {}

  seek(at: number) {
    if (this.index && this.events[this.index - 1]!.at > at) {
      this.books.clear();
      this.rounded.clear();
      this.roundedClock = undefined;
      this.clocks.clear();
      this.prints.clear();
      this.continuity.clear();
      this.index = 0;
    }
    while (this.index < this.events.length && this.events[this.index]!.at <= at) this.apply(this.events[this.index++]!);
  }

  private book(venue: VenueId) {
    let book = this.books.get(venue);
    if (!book) { book = new VenueBook(venue); this.books.set(venue, book); }
    return book;
  }

  private apply(event: CaptureEvent) {
    if (event.kind === 'checkpoint') {
      if (event.rounded) {
        this.rounded.restore(event.rounded.state);
        this.roundedClock = event.rounded.clock ?? undefined;
      }
      for (const { state, clock } of event.books) {
        this.book(state.venue).restore(state);
        if (clock) this.clocks.set(state.venue, clock);
        else this.clocks.delete(state.venue);
      }
    }
    if (event.kind === 'book') {
      if (event.book.precision === 'rounded') {
        if (this.rounded.apply(event.book) === 'ok' && this.rounded.ready) this.roundedClock = event.clock;
        return;
      }
      const book = this.book(event.book.venue);
      if (book.apply(event.book) === 'ok' && book.ready) this.clocks.set(book.venue, event.clock);
    }
    if (event.kind === 'supplement') this.book('okx_perp').extend(event.book);
    if (event.kind === 'boundary') {
      if (event.precision === 'rounded') {
        this.rounded.clear();
        this.roundedClock = undefined;
        return;
      }
      this.continuity.set(event.venue, event.channel + ' ' + event.reason + (event.missing ? ' ' + event.missing.join('–') : ''));
      if (event.channel === 'book' && event.reason !== 'stale') {
        this.book(event.venue).clear();
        this.clocks.delete(event.venue);
      }
    }
    if (event.kind === 'trade') {
      const trades = this.prints.get(event.trade.venue) ?? [];
      trades.push(event.trade);
      if (trades.length > 20) trades.shift();
      this.prints.set(event.trade.venue, trades);
    }
  }

  view(venue: VenueId, now: number, precision: 'native' | 'rounded' = 'native') {
    const useRounded = venue === 'hyperliquid_perp' && precision === 'rounded';
    const book = useRounded ? this.rounded : this.book(venue);
    const clock = useRounded ? this.roundedClock : this.clocks.get(venue);
    return { book, clock, live: book.ready && bookIsLive(clock, now), prints: this.prints.get(venue) ?? [],
      continuity: this.continuity.get(venue) ?? null };
  }
}
