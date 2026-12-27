import { describe, expect, it } from 'vitest';
import {
  evaluateRevoke,
  isRuleExpired,
  ownerCanSatisfyRule,
  type RuleDetails,
} from '../src/index.js';

const XLM_SAC = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
const LIMIT_POLICY = 'CC3CEYQAP6NPNFIYSWL5MVZRCPJZGWX4XO7WDEJOUVGO2FZX5OONYPA5';

function rule(overrides: Partial<RuleDetails> = {}): RuleDetails {
  return {
    id: 0,
    name: 'admin',
    contextType: { tag: 'Default' },
    signerIds: [0],
    policies: [],
    validUntil: null,
    ...overrides,
  };
}

function rogueRule(id = 1): RuleDetails {
  return rule({
    id,
    name: 'rogue',
    contextType: { tag: 'CallContract', contractId: XLM_SAC },
    signerIds: [1],
  });
}

describe('revoke lockout guard', () => {
  it('UT-14: refuses to remove the last valid admin rule', () => {
    const decision = evaluateRevoke({
      rules: [rule()],
      currentLedger: 100,
      target: { kind: 'rule', ruleId: 0 },
    });
    expect(decision.allowed).toBe(false);
    expect(decision.code).toBe('last_admin_rule');
    expect(decision.message).toMatch(/no valid admin rule/i);
    expect(decision.message).toMatch(/locks the account permanently/i);
    expect(decision.remainingAdminRuleIds).toEqual([]);
  });

  it('UT-14: expired admin rules do not count as valid admin rules', () => {
    const expiredAdmin = rule({ id: 0, validUntil: 99 });
    const validAdmin = rule({ id: 1 });
    const decision = evaluateRevoke({
      rules: [expiredAdmin, validAdmin],
      currentLedger: 100,
      target: { kind: 'rule', ruleId: 1 },
    });
    expect(decision.allowed).toBe(false);
    expect(decision.code).toBe('last_admin_rule');
    expect(decision.message).toMatch(/Expired admin rules \(#0\) do not count/);
  });

  it('UT-14: removing the only admin rule when it is already expired is still refused', () => {
    const decision = evaluateRevoke({
      rules: [rogueRule(), rule({ id: 0, validUntil: 50 })],
      currentLedger: 100,
      target: { kind: 'rule', ruleId: 0 },
    });
    expect(decision.allowed).toBe(false);
    expect(decision.code).toBe('last_admin_rule');
  });

  it('treats valid_until equal to the current ledger as still valid', () => {
    expect(isRuleExpired(rule({ validUntil: 100 }), 100)).toBe(false);
    expect(isRuleExpired(rule({ validUntil: 99 }), 100)).toBe(true);
    expect(isRuleExpired(rule({ validUntil: null }), 1_000_000)).toBe(false);
  });

  it('allows removing an expired admin rule when a valid admin rule remains', () => {
    const decision = evaluateRevoke({
      rules: [rule({ id: 0, validUntil: 50 }), rule({ id: 1 })],
      currentLedger: 100,
      target: { kind: 'rule', ruleId: 0 },
    });
    expect(decision.allowed).toBe(true);
    expect(decision.remainingAdminRuleIds).toEqual([1]);
    expect(decision.message).toMatch(/valid admin rule #1 remains/);
  });

  it('allows revoking a rogue rule when a valid admin rule remains', () => {
    const decision = evaluateRevoke({
      rules: [rule(), rogueRule()],
      currentLedger: 100,
      target: { kind: 'rule', ruleId: 1 },
    });
    expect(decision.allowed).toBe(true);
    expect(decision.remainingAdminRuleIds).toEqual([0]);
    expect(decision.message).toMatch(/Allowed/);
  });

  it('refuses to remove a signer that would leave a rule with no signers or policies', () => {
    const decision = evaluateRevoke({
      rules: [rule()],
      currentLedger: 100,
      target: { kind: 'signer', ruleId: 0, signerId: 0 },
    });
    expect(decision.allowed).toBe(false);
    expect(decision.code).toBe('empty_rule');
  });

  it('allows removing a rogue signer from an admin rule when the owner signer remains', () => {
    const decision = evaluateRevoke({
      rules: [rule({ signerIds: [0, 1] }), rogueRule()],
      currentLedger: 100,
      target: { kind: 'signer', ruleId: 0, signerId: 1 },
      ownerSignerIds: [0],
    });
    expect(decision.allowed).toBe(true);
    expect(decision.remainingAdminRuleIds).toEqual([0]);
  });

  it('refuses to remove the owner signer if only an unsatisfiable admin rule remains', () => {
    const decision = evaluateRevoke({
      rules: [rule({ signerIds: [0, 1] })],
      currentLedger: 100,
      target: { kind: 'signer', ruleId: 0, signerId: 0 },
      ownerSignerIds: [0],
    });
    expect(decision.allowed).toBe(false);
    expect(decision.code).toBe('owner_cannot_satisfy');
    expect(decision.message).toMatch(/owner cannot satisfy/i);
  });

  it('does not count a policy-free multi-signer admin rule the owner cannot satisfy alone', () => {
    const sharedAdmin = rule({ signerIds: [0, 2] });
    expect(ownerCanSatisfyRule(sharedAdmin, 100, [0])).toBe(false);
    expect(ownerCanSatisfyRule(sharedAdmin, 100, [0, 2])).toBe(true);
    expect(ownerCanSatisfyRule(rule(), 100, [0])).toBe(true);
  });

  it('counts a simple threshold admin rule only when owner signers meet the threshold', () => {
    const thresholdAdmin = rule({
      signerIds: [0, 1, 2],
      policies: [{ policyId: 0, policyAddress: LIMIT_POLICY }],
      signerThreshold: 2,
    });
    expect(ownerCanSatisfyRule(thresholdAdmin, 100, [0])).toBe(false);
    expect(ownerCanSatisfyRule(thresholdAdmin, 100, [0, 1])).toBe(true);
  });

  it('refuses unknown rules or signers clearly', () => {
    const missingRule = evaluateRevoke({
      rules: [rule()],
      currentLedger: 100,
      target: { kind: 'rule', ruleId: 7 },
    });
    expect(missingRule.allowed).toBe(false);
    expect(missingRule.code).toBe('rule_not_found');

    const missingSigner = evaluateRevoke({
      rules: [rule({ signerIds: [0, 1] })],
      currentLedger: 100,
      target: { kind: 'signer', ruleId: 0, signerId: 9 },
    });
    expect(missingSigner.allowed).toBe(false);
    expect(missingSigner.code).toBe('signer_not_found');
  });
});
