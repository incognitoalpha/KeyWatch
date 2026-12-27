import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { RawChainEvent } from '@keywatch/core';
import { chunkContracts } from '../src/chunk.js';
import { EventPoller, type EventsPage, type EventsRequest } from '../src/poller.js';
import { WatcherStateStore } from '../src/state.js';

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempStateStore(): Promise<WatcherStateStore> {
  const dir = await mkdtemp(join(tmpdir(), 'keywatch-state-'));
  dirs.push(dir);
  return new WatcherStateStore(join(dir, 'watcher-state.json'));
}

function event(id: string, ledger: number): RawChainEvent {
  return {
    id,
    type: 'contract',
    ledger,
    ledgerClosedAt: new Date(ledger * 5000).toISOString(),
    txHash: `tx-${id}`,
    contractId: 'CAZPWGUBBTXYJE7RU6RVNFXMPSV24Y63P5PVFXNGFB3O3MEXXJV3LKZQ',
    topic: ['AAAADwAAABRjb250ZXh0X3J1bGVfYWRkZWQAAA=='],
    value: 'AAAAEQAAAAEAAAABAAAADwAAAARuYW1lAAAADgAAAAhtdWx0aXNpZw==',
  };
}

function page(events: RawChainEvent[], cursor?: string, oldestLedger?: number, latestLedger?: number): EventsPage {
  return { events, ...(cursor === undefined ? {} : { cursor }), ...(oldestLedger === undefined ? {} : { oldestLedger }), ...(latestLedger === undefined ? {} : { latestLedger }) };
}

describe('EventPoller', () => {
  it('UT-9: never alerts twice for the same event ID', async () => {
    const store = await tempStateStore();
    const batches: RawChainEvent[][] = [
      [event('e1', 10), event('e1', 10), event('e2', 11)],
      [event('e1', 10), event('e2', 11), event('e3', 12)],
    ];
    let batch = 0;
    const poller = new EventPoller({
      contracts: ['CAZPWGUBBTXYJE7RU6RVNFXMPSV24Y63P5PVFXNGFB3O3MEXXJV3LKZQ'],
      state: store,
      defaultStartLedger: 1,
      fetchEvents: async (): Promise<EventsPage> => {
        const events = batches[batch++ % batches.length] ?? [];
        return page(events, `cursor-${batch}`, 1, 12);
      },
      onEvents: (events) => {
        received.push(...events.map((e) => e.id));
      },
    });
    const received: string[] = [];

    const first = await poller.pollOnce();
    expect(first.events.map((e) => e.id)).toEqual(['e1', 'e2']);
    const second = await poller.pollOnce();
    expect(second.events.map((e) => e.id)).toEqual(['e3']);
    expect(received).toEqual(['e1', 'e2', 'e3']);

    const state = await store.load();
    expect(state?.seenEventIds).toEqual(['e1', 'e2', 'e3']);
  });

  it('UT-10: restart resumes from the saved cursor', async () => {
    const store = await tempStateStore();
    const requests: EventsRequest[] = [];
    const first = new EventPoller({
      contracts: ['C1', 'C2'],
      state: store,
      defaultStartLedger: 100,
      fetchEvents: async (request) => {
        requests.push(request);
        return page([event('e1', 101)], 'cursor-101', 101, 101);
      },
      onEvents: () => {},
    });
    await first.pollOnce();
    expect(requests[0]?.startLedger).toBe(100);
    expect(requests[0]?.filters[0]?.contractIds).toEqual(['C1', 'C2']);

    const second = new EventPoller({
      contracts: ['C1', 'C2'],
      state: store,
      defaultStartLedger: 100,
      fetchEvents: async (request) => {
        requests.push(request);
        return page([event('e2', 102)], 'cursor-102', 102, 102);
      },
      onEvents: () => {},
    });
    await second.pollOnce();
    expect(requests[1]?.cursor).toBe('cursor-101');
    expect(requests[1]?.startLedger).toBeUndefined();
  });

  it('UT-10: a corrupt state file fails loudly', async () => {
    const store = await tempStateStore();
    await writeFile((store as unknown as { filePath: string }).filePath, '{ not json', 'utf8');
    await expect(store.load()).rejects.toThrow(/corrupt watcher state/);
  });

  it('UT-11: a cursor older than RPC retention warns about the gap, then resumes', async () => {
    const store = await tempStateStore();
    const warnings: string[] = [];
    const poller = new EventPoller({
      contracts: ['C1'],
      state: store,
      defaultStartLedger: 100,
      fetchEvents: async () => page([event('e1', 101)], 'cursor-101', 101, 101),
      onEvents: () => {},
      onWarning: (message) => warnings.push(message),
    });
    await poller.pollOnce();
    expect(warnings).toEqual([]);

    const gapPoller = new EventPoller({
      contracts: ['C1'],
      state: store,
      defaultStartLedger: 100,
      fetchEvents: async () => page([event('e2', 160)], 'cursor-160', 150, 160),
      onEvents: () => {},
      onWarning: (message) => warnings.push(message),
    });
    const result = await gapPoller.pollOnce();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/retention gap/i);
    expect(result.events.map((e) => e.id)).toEqual(['e2']);
    expect(result.next.lastLedger).toBe(160);
  });

  it('UT-15: more than 25 watched contracts are split across requests', async () => {
    const contracts = Array.from({ length: 30 }, (_, i) => `C${i}`);
    const requests: EventsRequest[] = [];
    const store = await tempStateStore();
    const poller = new EventPoller({
      contracts,
      state: store,
      defaultStartLedger: 1,
      fetchEvents: async (request) => {
        requests.push(request);
        return page([], 'cursor', 1, 1);
      },
      onEvents: () => {},
    });
    await poller.pollOnce();

    expect(requests).toHaveLength(2);
    expect(requests[0]?.filters).toHaveLength(5);
    expect(requests[1]?.filters).toHaveLength(1);
    const contractIds = requests.flatMap((request) => request.filters.flatMap((filter) => filter.contractIds));
    expect(contractIds).toHaveLength(30);
    expect(new Set(contractIds).size).toBe(30);
    expect(contractIds.slice(0, 25)).toEqual(contracts.slice(0, 25));
    expect(contractIds.slice(25)).toEqual(contracts.slice(25));
  });

  it('chunkContracts respects the 5-contract-ID filter limit', () => {
    const contracts = Array.from({ length: 12 }, (_, i) => `C${i}`);
    const groups = chunkContracts(contracts);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.map((filter) => filter.length)).toEqual([5, 5, 2]);
  });

  it('does not save a cursor from an empty page so late-indexed events are not skipped', async () => {
    const store = await tempStateStore();
    const requests: EventsRequest[] = [];
    const pages = [page([], 'empty-page-cursor', 1, 50), page([event('e1', 51)], 'cursor-51', 51, 51)];
    let call = 0;
    const poller = new EventPoller({
      contracts: ['C1'],
      state: store,
      defaultStartLedger: 100,
      fetchEvents: async (request) => {
        requests.push(request);
        return pages[call++] ?? page([], 'cursor-end', 51, 51);
      },
      onEvents: () => {},
    });

    const first = await poller.pollOnce();
    expect(first.events).toEqual([]);
    expect((await store.load())?.cursors).toEqual(['']);

    const second = await poller.pollOnce();
    expect(requests[1]?.startLedger).toBe(100);
    expect(requests[1]?.cursor).toBeUndefined();
    expect(second.events.map((e) => e.id)).toEqual(['e1']);
    expect((await store.load())?.cursors).toEqual(['cursor-51']);
  });
});
