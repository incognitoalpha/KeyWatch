import type { rpc } from '@stellar/stellar-sdk';
import type { RawChainEvent } from '@keywatch/core';
import type { EventsFetcher, EventsRequest } from './poller.js';

/** Adapt Soroban RPC `getEvents` to the poller's EventsFetcher interface. */
export function createRpcEventsFetcher(server: rpc.Server): EventsFetcher {
  return async (request: EventsRequest) => {
    const limit = request.limit ?? 200;
    const params: rpc.Api.GetEventsRequest =
      request.cursor !== undefined
        ? { cursor: request.cursor, filters: request.filters, limit }
        : { startLedger: request.startLedger ?? 0, filters: request.filters, limit };
    const response = await server.getEvents(params);
    const events: RawChainEvent[] = response.events.map((event) => {
      const contractId =
        event.contractId && typeof event.contractId === 'object'
          ? event.contractId.contractId()
          : event.contractId;
      return {
        id: event.id,
        type: event.type,
        ledger: event.ledger,
        ledgerClosedAt: event.ledgerClosedAt,
        txHash: event.txHash,
        ...(contractId === undefined ? {} : { contractId }),
        topic: event.topic.map((topic) => topic.toXdr('base64')),
        value: event.value.toXdr('base64'),
      };
    });
    return {
      events,
      cursor: response.cursor,
      oldestLedger: response.oldestLedger,
      latestLedger: response.latestLedger,
    };
  };
}
