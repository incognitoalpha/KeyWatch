import type { RawChainEvent } from '@keywatch/core';
import { chunkContracts } from './chunk.js';
import { emptyState, WatcherStateStore, type WatcherState } from './state.js';

export type EventsRequest = {
  startLedger?: number;
  cursor?: string;
  filters: { type: 'contract'; contractIds: string[] }[];
  limit?: number;
};

export type EventsPage = {
  events: RawChainEvent[];
  cursor?: string;
  oldestLedger?: number;
  latestLedger?: number;
};

export type EventsFetcher = (request: EventsRequest) => Promise<EventsPage>;

export type PollResult = {
  /** New events that were not seen before, oldest first. */
  events: RawChainEvent[];
  next: WatcherState;
  warnings: string[];
  requests: EventsRequest[];
};

export type EventPollerOptions = {
  contracts: string[];
  fetchEvents: EventsFetcher;
  state: WatcherStateStore;
  /** Called once with all new events for one poll cycle. */
  onEvents: (events: RawChainEvent[]) => Promise<void> | void;
  defaultStartLedger?: number;
  pageSize?: number;
  onWarning?: (message: string) => void;
};

export class EventPoller {
  constructor(private readonly options: EventPollerOptions) {}

  async pollOnce(): Promise<PollResult> {
    const state = (await this.options.state.load()) ?? emptyState(this.options.defaultStartLedger);
    const groups = chunkContracts(this.options.contracts);
    const requests: EventsRequest[] = groups.map((filters, index) => {
      const savedCursor = state.cursors?.[index];
      const cursor = savedCursor === undefined || savedCursor === '' ? undefined : savedCursor;
      return {
        ...(cursor === undefined ? { startLedger: state.startLedger ?? this.options.defaultStartLedger ?? 0 } : { cursor }),
        filters: filters.map((contractIds) => ({ type: 'contract' as const, contractIds: [...contractIds] })),
        limit: this.options.pageSize ?? 200,
      };
    });

    const pages = await Promise.all(requests.map((request) => this.options.fetchEvents(request)));
    const warnings: string[] = [];
    const oldest = pages
      .map((page) => page.oldestLedger)
      .filter((ledger): ledger is number => ledger !== undefined)
      .sort((a, b) => a - b)[0];
    if (oldest !== undefined && state.lastLedger !== undefined && oldest > state.lastLedger + 1) {
      const message = `RPC retention gap: events before ledger ${oldest} are unavailable; resuming from the saved cursor.`;
      warnings.push(message);
      this.options.onWarning?.(message);
    }

    const seen = new Set(state.seenEventIds);
    const events: RawChainEvent[] = [];
    for (const page of pages) {
      for (const event of page.events) {
        if (seen.has(event.id)) continue;
        seen.add(event.id);
        events.push(event);
      }
    }
    events.sort((a, b) => a.ledger - b.ledger || a.id.localeCompare(b.id));

    if (events.length > 0) {
      await this.options.onEvents(events);
    }

    // Merge with the latest on-disk state so fields written while onEvents ran
    // (delivered event IDs, known spending limits) are never clobbered.
    const next = await this.options.state.update((latest) => {
      const mergedSeen = Array.from(new Set([...latest.seenEventIds, ...seen]));
      const startLedger = state.startLedger ?? this.options.defaultStartLedger ?? latest.startLedger;
      const observedLedger = maxLedger(latest.lastLedger, pages, events);
      const lastLedger =
        state.lastLedger !== undefined &&
        (observedLedger === undefined || state.lastLedger > observedLedger)
          ? state.lastLedger
          : observedLedger;
      const nextState: WatcherState = {
        ...latest,
        version: 1,
        cursors: pages.map((page, index) => {
          const existing = state.cursors?.[index];
          // Do not advance past a page that has no events yet: getEvents indexing
          // can lag a few seconds behind a confirmed transaction.
          if (page.events.length > 0 && page.cursor) return page.cursor;
          return existing ?? '';
        }),
        lastLedger,
        seenEventIds: mergedSeen,
      };
      if (startLedger === undefined) {
        delete nextState.startLedger;
      } else {
        nextState.startLedger = startLedger;
      }
      return nextState;
    });
    return { events, next, warnings, requests };
  }
}

function maxLedger(
  previous: number | undefined,
  pages: EventsPage[],
  events: RawChainEvent[],
): number | undefined {
  let max = previous;
  for (const page of pages) {
    if (page.latestLedger !== undefined && (max === undefined || page.latestLedger > max)) {
      max = page.latestLedger;
    }
    if (page.oldestLedger !== undefined && (max === undefined || page.oldestLedger > max)) {
      max = page.oldestLedger;
    }
  }
  for (const event of events) {
    if (max === undefined || event.ledger > max) max = event.ledger;
  }
  return max;
}
