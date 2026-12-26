import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { decodeEvent, decodeEvents, isPolicyEventForWallet, type RawChainEvent } from '../src/index.js';

type Fixture = {
  walletId: string;
  spendingLimitPolicyId: string;
  xlmSac: string;
  events: RawChainEvent[];
};

const fixture = JSON.parse(
  readFileSync(
    fileURLToPath(new URL('./fixtures/events-t0.4.json', import.meta.url)),
    'utf8',
  ),
) as Fixture;

const decoded = decodeEvents(fixture.events);
const byKind = <K extends string>(kind: K) => decoded.filter((e) => e.kind === kind);

describe('decodeEvent with T0.4 fixture', () => {
  it('decodes every fixture event without unknowns', () => {
    expect(decoded).toHaveLength(fixture.events.length);
    expect(byKind('unknown')).toEqual([]);
  });

  it('decodes default rule deploy events', () => {
    const [signer, rule] = fixture.events
      .filter((e) => e.txHash.startsWith('eef53116'))
      .map(decodeEvent);
    expect(signer).toMatchObject({
      kind: 'signer_registered',
      signerId: 0,
      signer: {
        tag: 'External',
        verifierId: 'CAAVTMCBXEIBPR64EAASKFXERVPYFZA2JYP5A3BG6PESWEFUJX5IHKN4',
      },
    });
    expect(
      signer?.kind === 'signer_registered' && signer.signer.tag === 'External'
        ? signer.signer.publicKey
        : '',
    ).toMatch(/^[0-9a-f]{64}$/);
    expect(rule).toMatchObject({
      kind: 'rule_added',
      ruleId: 0,
      contextType: { tag: 'Default' },
      name: 'multisig',
      policyIds: [],
      signerIds: [0],
    });
  });

  it('decodes rule 1 creation with spending limit, signer and policy', () => {
    const events = fixture.events.filter((e) => e.txHash.startsWith('914af7d3')).map(decodeEvent);
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: 'rule_added',
        ruleId: 1,
        name: 'agent',
        contextType: { tag: 'CallContract', contractId: fixture.xlmSac },
        policyIds: [0],
        signerIds: [1],
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: 'policy_registered',
        policyId: 0,
        policy: fixture.spendingLimitPolicyId,
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: 'spending_limit_installed',
        wallet: fixture.walletId,
        ruleId: 1,
        spendingLimit: 50_000_000n,
        periodLedgers: 17_280,
      }),
    );
  });

  it('decodes spending limit raised and lowered from the policy contract', () => {
    const raised = fixture.events.filter((e) => e.txHash.startsWith('028bcc5c')).map(decodeEvent);
    const lowered = fixture.events.filter((e) => e.txHash.startsWith('d291b946')).map(decodeEvent);
    expect(raised).toEqual([
      expect.objectContaining({
        kind: 'spending_limit_changed',
        wallet: fixture.walletId,
        ruleId: 1,
        spendingLimit: 200_000_000n,
      }),
    ]);
    expect(lowered).toEqual([
      expect.objectContaining({
        kind: 'spending_limit_changed',
        wallet: fixture.walletId,
        ruleId: 1,
        spendingLimit: 100_000_000n,
      }),
    ]);
  });

  it('decodes signer added and removed', () => {
    const added = fixture.events.filter((e) => e.txHash.startsWith('3be118e2')).map(decodeEvent);
    expect(added).toContainEqual(
      expect.objectContaining({ kind: 'signer_added', ruleId: 1, signerId: 2 }),
    );
    const removed = fixture.events.filter((e) => e.txHash.startsWith('c6642253')).map(decodeEvent);
    expect(removed).toContainEqual(
      expect.objectContaining({ kind: 'signer_removed', ruleId: 1, signerId: 2 }),
    );
    expect(removed).toContainEqual(
      expect.objectContaining({ kind: 'signer_deregistered', signerId: 2 }),
    );
  });

  it('decodes rule meta updates for rename, expiry set and expiry cleared', () => {
    const rename = fixture.events.filter((e) => e.txHash.startsWith('1f775976')).map(decodeEvent);
    expect(rename).toEqual([
      expect.objectContaining({ kind: 'rule_meta_updated', ruleId: 2, name: 'renamed' }),
    ]);
    expect(rename[0]?.kind === 'rule_meta_updated' && rename[0].validUntil).toBeUndefined();

    const expirySet = fixture.events.filter((e) => e.txHash.startsWith('0d348595')).map(decodeEvent);
    expect(expirySet).toEqual([
      expect.objectContaining({
        kind: 'rule_meta_updated',
        ruleId: 2,
        name: 'renamed',
        validUntil: 6_553_396,
      }),
    ]);

    const expiryCleared = fixture.events.filter((e) => e.txHash.startsWith('9beebc9e')).map(decodeEvent);
    expect(expiryCleared).toEqual([
      expect.objectContaining({ kind: 'rule_meta_updated', ruleId: 2, name: 'renamed' }),
    ]);
    expect(expiryCleared[0]?.kind === 'rule_meta_updated' && expiryCleared[0].validUntil).toBeUndefined();
  });

  it('decodes policy added, removed and spending-limit uninstalled', () => {
    const added = fixture.events.filter((e) => e.txHash.startsWith('0e762af0')).map(decodeEvent);
    expect(added).toContainEqual(
      expect.objectContaining({ kind: 'policy_added', ruleId: 2, policyId: 0 }),
    );
    expect(added).toContainEqual(
      expect.objectContaining({
        kind: 'spending_limit_installed',
        ruleId: 2,
        spendingLimit: 10_000_000n,
      }),
    );
    const removed = fixture.events.filter((e) => e.txHash.startsWith('4e472bf9')).map(decodeEvent);
    expect(removed).toContainEqual(
      expect.objectContaining({ kind: 'policy_removed', ruleId: 2, policyId: 0 }),
    );
    expect(removed).toContainEqual(
      expect.objectContaining({
        kind: 'spending_limit_uninstalled',
        wallet: fixture.walletId,
        ruleId: 2,
      }),
    );
  });

  it('decodes rule removal and implicit policy uninstall', () => {
    const rule2 = fixture.events.filter((e) => e.txHash.startsWith('c12599a3')).map(decodeEvent);
    expect(rule2).toContainEqual(expect.objectContaining({ kind: 'rule_removed', ruleId: 2 }));
    expect(rule2).toContainEqual(expect.objectContaining({ kind: 'signer_deregistered', signerId: 3 }));

    const rule3 = fixture.events.filter((e) => e.txHash.startsWith('f7423602')).map(decodeEvent);
    expect(rule3).toContainEqual(expect.objectContaining({ kind: 'rule_removed', ruleId: 3 }));
    expect(rule3).toContainEqual(
      expect.objectContaining({ kind: 'spending_limit_uninstalled', ruleId: 3 }),
    );
  });

  it('filters policy-contract events to watched wallets', () => {
    const watched = new Set([fixture.walletId]);
    const policyEvents = decoded.filter((e) => isPolicyEventForWallet(e, watched));
    expect(policyEvents.length).toBeGreaterThan(0);
    for (const event of policyEvents) {
      expect('wallet' in event && event.wallet).toBe(fixture.walletId);
    }
    const foreign = decoded.filter(
      (e) =>
        e.kind === 'spending_limit_enforced' &&
        !isPolicyEventForWallet(e, watched),
    );
    expect(foreign.length).toBeGreaterThan(0);
  });

  it('UT-8: unknown or malformed events become unknown without crashing', () => {
    const base = {
      id: '1-0',
      ledger: 1,
      txHash: 'abc',
      contractId: fixture.walletId,
      value: 'AAAAEQAAAAEAAAAA',
    };
    const unknownName = decodeEvent({
      ...base,
      topic: [Buffer.from('unknown_topic_symbol').toString('base64')],
    });
    expect(unknownName.kind).toBe('unknown');

    const badXdr = decodeEvent({ ...base, topic: ['not-base64!!!'] });
    expect(badXdr.kind).toBe('unknown');

    const noTopics = decodeEvent({ ...base, topic: [] });
    expect(noTopics.kind).toBe('unknown');

    const malformedPayload = decodeEvent({
      ...base,
      topic: [
        'AAAADwAAABJjb250ZXh0X3J1bGVfYWRkZWQAAA==',
        'AAAAAwAAAAE=',
      ],
      value: 'AAAAEQAAAAEAAAAA',
    });
    expect(malformedPayload.kind).toBe('unknown');

    const foreignSymbol = decodeEvent({
      ...base,
      topic: ['AAAADwAAAA10cmFuc2Zlcl9ldmVudA=='],
    });
    expect(foreignSymbol.kind).toBe('unknown');
  });
});
