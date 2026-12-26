import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { Address, xdr } from '@stellar/stellar-sdk';

type RawEvent = {
  id: string;
  txHash?: string;
  contractId?: string;
  topic: string[];
  value: string;
};

type Fixture = {
  walletId: string;
  spendingLimitPolicyId: string;
  steps: Array<{ step: string; hash: string }>;
  events: RawEvent[];
};

const fixture = JSON.parse(
  readFileSync(
    fileURLToPath(new URL('./fixtures/events-t0.4.json', import.meta.url)),
    'utf8',
  ),
) as Fixture;

function eventName(event: RawEvent): string {
  const first = event.topic[0];
  if (!first) throw new Error(`event ${event.id} has no topic`);
  const val = xdr.ScVal.fromXDR(first, 'base64');
  if (val.type !== 'scvSymbol') throw new Error(`event ${event.id} topic[0] is ${val.type}`);
  return val.sym.toString();
}

describe('T0.4 event fixture', () => {
  it('contains events for every FR-3 change', () => {
    const names = new Set(fixture.events.map(eventName));
    for (const required of [
      'signer_registered',
      'signer_deregistered',
      'context_rule_added',
      'context_rule_removed',
      'context_rule_meta_updated',
      'signer_added',
      'signer_removed',
      'policy_registered',
      'policy_added',
      'policy_removed',
      'spending_limit_installed',
      'spending_limit_changed',
      'spending_limit_uninstalled',
    ]) {
      expect(names.has(required), `missing ${required}`).toBe(true);
    }
  });

  it('includes policy events for other wallets so filtering can be tested', () => {
    const walletScVal = xdr.ScVal.scvAddress(Address.fromString(fixture.walletId).toScAddress());
    const foreign = fixture.events.filter((event) => {
      if (event.contractId !== fixture.spendingLimitPolicyId) return false;
      const second = event.topic[1];
      if (!second) return true;
      return xdr.ScVal.fromXDR(second, 'base64').toXdr('base64') !== walletScVal.toXdr('base64');
    });
    expect(foreign.length).toBeGreaterThan(0);
  });

  it('records events for the harvested transactions', () => {
    const stepHashes = new Set(fixture.steps.map((step) => step.hash));
    const matched = fixture.events.filter((event) => stepHashes.has(event.txHash ?? ''));
    expect(matched.length).toBeGreaterThan(0);
  });
});
