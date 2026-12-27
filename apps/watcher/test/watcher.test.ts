import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { xdr } from '@stellar/stellar-sdk';
import {
  decodeEvent,
  type DecodedEvent,
  type RawChainEvent,
  type RuleDetails,
} from '@keywatch/core';
import type { Notifier } from '../src/notifiers.js';
import type { EventsFetcher, EventsPage } from '../src/poller.js';
import { WatcherStateStore } from '../src/state.js';
import { KeyWatchWatcher, type RuleDetailsReader } from '../src/watcher.js';

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempStateStore(): Promise<WatcherStateStore> {
  const dir = await mkdtemp(join(tmpdir(), 'keywatch-watcher-'));
  dirs.push(dir);
  return new WatcherStateStore(join(dir, 'watcher-state.json'));
}

class MemoryNotifier implements Notifier {
  readonly name = 'memory';
  readonly messages: string[] = [];
  async send(message: string): Promise<void> {
    this.messages.push(message);
  }
}

type Fixture = {
  walletId: string;
  spendingLimitPolicyId: string;
  xlmSac: string;
  events: RawChainEvent[];
};

const fixture = JSON.parse(
  readFileSync(
    new URL('../../../packages/core/test/fixtures/events-t0.4.json', import.meta.url),
    'utf8',
  ),
) as Fixture;

function fixtureEvents(start: number, end: number): RawChainEvent[] {
  return fixture.events.slice(start, end);
}

function fakeReader(rules: RuleDetails[]): (walletId: string) => RuleDetailsReader {
  return () => ({
    readAll: async () => rules,
    readRule: async (id: number) => rules.find((rule) => rule.id === id) ?? null,
  });
}

function page(events: RawChainEvent[], cursor: string): EventsPage {
  return { events, cursor, oldestLedger: 1, latestLedger: 100 };
}

function baseOptions(state: WatcherStateStore, notifier: MemoryNotifier, fetchEvents: EventsFetcher) {
  return {
    watchedAccounts: [fixture.walletId],
    rpcUrl: 'https://soroban-testnet.stellar.org',
    networkPassphrase: 'Test SDF Network ; September 2015',
    spendingLimitPolicyId: fixture.spendingLimitPolicyId,
    state,
    notifiers: [notifier],
    defaultStartLedger: 1,
    fetchEvents,
  };
}

function scriptedFetch(pages: EventsPage[]): EventsFetcher {
  let index = 0;
  return async () => pages[Math.min(index++, pages.length - 1)] ?? page([], 'cursor-end');
}

describe('KeyWatchWatcher pipeline', () => {
  it('turns an unrecognised event into a WARNING alert instead of dropping it (FR-7)', async () => {
    const state = await tempStateStore();
    const notifier = new MemoryNotifier();
    const unknownEvent: RawChainEvent = {
      id: 'unknown-1',
      type: 'contract',
      ledger: 50,
      ledgerClosedAt: new Date().toISOString(),
      txHash: 'a'.repeat(64),
      contractId: fixture.walletId,
      topic: [xdr.ScVal.scvSymbol('mystery_event').toXdr('base64')],
      value: xdr.ScVal.scvVoid().toXdr('base64'),
    };
    const watcher = new KeyWatchWatcher(
      baseOptions(state, notifier, scriptedFetch([page([unknownEvent], 'cursor-1')])),
    );

    await watcher.pollOnce();

    expect(notifier.messages).toHaveLength(1);
    expect(notifier.messages[0]).toMatch(/WARNING: An unrecognised event occurred\./);
    expect(notifier.messages[0]).toContain(
      'Note: Unrecognised or malformed event &quot;mystery_event&quot;',
    );
    const stored = await state.load();
    expect(stored?.seenEventIds).toEqual(['unknown-1']);
  });

  it('ignores policy-contract events belonging to other wallets', async () => {
    const state = await tempStateStore();
    const notifier = new MemoryNotifier();
    const decoded = fixtureEvents(26, 33).map(decodeEvent);
    const otherWalletIndexes = decoded
      .map((event: DecodedEvent, index: number) => ({ event, index }))
      .filter(({ event }) => 'wallet' in event && event.wallet !== fixture.walletId)
      .map(({ index }) => index);
    expect(otherWalletIndexes.length).toBeGreaterThan(0);
    const foreignEvents = otherWalletIndexes.map((index) => fixtureEvents(26, 33)[index]!);
    const watcher = new KeyWatchWatcher(
      baseOptions(state, notifier, scriptedFetch([page(foreignEvents, 'cursor-1')])),
    );

    await watcher.pollOnce();

    expect(notifier.messages).toEqual([]);
  });

  it('classifies limit changes using the persisted baseline across a restart', async () => {
    const state = await tempStateStore();
    const notifier = new MemoryNotifier();
    const rule1: RuleDetails = {
      id: 1,
      name: 'agent',
      contextType: { tag: 'CallContract', contractId: fixture.xlmSac },
      signerIds: [0],
      policies: [
        {
          policyId: 0,
          policyAddress: fixture.spendingLimitPolicyId,
          spendingLimit: { spendingLimit: 100_000_000n, periodLedgers: 17_280 },
        },
      ],
      validUntil: null,
    };
    const reader = fakeReader([rule1]);

    const first = new KeyWatchWatcher({
      ...baseOptions(state, notifier, scriptedFetch([page(fixtureEvents(4, 6), 'cursor-a')])),
      createRuleReader: reader,
    });
    await first.pollOnce();
    // spending_limit_installed is quiet; rule_added with recognised limit is WARNING.
    expect(notifier.messages).toHaveLength(1);
    expect(notifier.messages[0]).toMatch(/WARNING: A new key can spend.*limited/);
    const afterFirst = await state.load();
    expect(afterFirst?.knownLimits?.[`${fixture.walletId}:1`]).toBe('50000000');

    // Restart with a fresh watcher and the same state file: 5 -> 20 XLM is a raise,
    // 20 -> 10 XLM is a lowering.
    const second = new KeyWatchWatcher({
      ...baseOptions(state, notifier, scriptedFetch([page(fixtureEvents(6, 8), 'cursor-b')])),
      createRuleReader: reader,
    });
    await second.pollOnce();

    expect(notifier.messages).toHaveLength(3);
    expect(notifier.messages[1]).toMatch(/WARNING: A spending limit was raised\./);
    expect(notifier.messages[2]).toMatch(/INFO: A spending limit was lowered\./);
    const afterSecond = await state.load();
    expect(afterSecond?.knownLimits?.[`${fixture.walletId}:1`]).toBe('100000000');
  });
});
