import { describe, expect, it } from 'vitest';
import type { RuleDetails } from '@keywatch/core';
import { TESTNET } from '../src/config';
import {
  describeRuleRisk,
  formatExpiry,
  formatPolicy,
  formatScope,
  formatSigner,
  formatStroops,
} from '../src/rule-view';

const baseRule: RuleDetails = {
  id: 1,
  name: 'airdrop-claim',
  contextType: { tag: 'CallContract', contractId: TESTNET.nativeTokenContract },
  signerIds: [1],
  policies: [],
  validUntil: null,
  signers: [{ signerId: 1, kind: 'ed25519', verifierId: TESTNET.ed25519VerifierAddress, publicKey: 'ab'.repeat(32) }],
};

describe('web rule view', () => {
  it('highlights a policy-free rule as CRITICAL unlimited', () => {
    const risk = describeRuleRisk(baseRule, {
      walletId: 'CABC',
      currentLedger: 100,
      spendingLimitPolicyAddress: TESTNET.spendingLimitPolicyAddress,
    });
    expect(risk.severity).toBe('CRITICAL');
    expect(risk.label).toBe('UNLIMITED');
  });

  it('highlights a recognised spending-limit rule as WARNING limited', () => {
    const rule: RuleDetails = {
      ...baseRule,
      policies: [
        {
          policyId: 0,
          policyAddress: TESTNET.spendingLimitPolicyAddress,
          spendingLimit: { spendingLimit: 500_000_000n, periodLedgers: 17_280 },
        },
      ],
    };
    const risk = describeRuleRisk(rule, {
      walletId: 'CABC',
      currentLedger: 100,
      spendingLimitPolicyAddress: TESTNET.spendingLimitPolicyAddress,
    });
    expect(risk.severity).toBe('WARNING');
    expect(risk.label).toBe('LIMITED');
    expect(formatPolicy(rule.policies[0]!, TESTNET.spendingLimitPolicyAddress)).toBe(
      'Spending limit: 50 XLM per day.',
    );
  });

  it('never treats an unknown policy as a spending limit', () => {
    const rule: RuleDetails = {
      ...baseRule,
      policies: [{ policyId: 0, policyAddress: 'CUNKNOWNPOLICYADDRESS' }],
    };
    const risk = describeRuleRisk(rule, {
      walletId: 'CABC',
      currentLedger: 100,
      spendingLimitPolicyAddress: TESTNET.spendingLimitPolicyAddress,
    });
    expect(risk.severity).toBe('CRITICAL');
    expect(risk.detail).toContain('unknown policy');
    expect(formatPolicy(rule.policies[0]!, TESTNET.spendingLimitPolicyAddress)).toContain('Unknown policy');
  });

  it('marks an expired rule as INFO and formats plain-language details', () => {
    const expired: RuleDetails = { ...baseRule, validUntil: 90 };
    const risk = describeRuleRisk(expired, {
      walletId: 'CABC',
      currentLedger: 100,
      spendingLimitPolicyAddress: TESTNET.spendingLimitPolicyAddress,
    });
    expect(risk.severity).toBe('INFO');
    expect(risk.label).toBe('EXPIRED');
    expect(formatExpiry(expired.validUntil, 100)).toBe('Expired at ledger 90');
    expect(formatExpiry(null, 100)).toBe('Never expires');
    expect(formatScope(baseRule.contextType, TESTNET.nativeTokenContract)).toBe('XLM token contract (spending)');
    expect(formatScope({ tag: 'Default' }, TESTNET.nativeTokenContract)).toBe('Whole account (admin)');
    expect(formatStroops(123_456_789n)).toBe('12.3456789');
    expect(formatSigner(baseRule.signers![0]!)).toContain('Ed25519 key');
  });
});
