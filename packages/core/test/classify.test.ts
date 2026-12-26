import { describe, expect, it } from 'vitest';
import {
  classifyEvent,
  type ClassifyContext,
  type DecodedEvent,
  type RuleDetails,
} from '../src/index.js';

const WALLET = 'CAZPWGUBBTXYJE7RU6RVNFXMPSV24Y63P5PVFXNGFB3O3MEXXJV3LKZQ';
const LIMIT_POLICY = 'CC3CEYQAP6NPNFIYSWL5MVZRCPJZGWX4XO7WDEJOUVGO2FZX5OONYPA5';
const UNKNOWN_POLICY = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
const XLM_SAC = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';

const base = { eventId: 'e1', ledger: 1, txHash: 'tx1', contractId: WALLET };

function rule(overrides: Partial<RuleDetails> = {}): RuleDetails {
  return {
    id: 1,
    name: 'airdrop',
    contextType: { tag: 'CallContract', contractId: XLM_SAC },
    signerIds: [1],
    policies: [],
    validUntil: null,
    ...overrides,
  };
}

const baseCtx: ClassifyContext = {
  spendingLimitPolicyId: LIMIT_POLICY,
  policyRegistry: { 0: LIMIT_POLICY },
};

const ruleAdded = (policyIds: number[] = []): DecodedEvent => ({
  ...base,
  kind: 'rule_added',
  ruleId: 1,
  contextType: { tag: 'CallContract', contractId: XLM_SAC },
  name: 'airdrop',
  policyIds,
  signerIds: [1],
});

const signerAdded = (ruleId = 1): DecodedEvent => ({
  ...base,
  kind: 'signer_added',
  ruleId,
  signerId: 2,
});

describe('classifyEvent severity rules', () => {
  it('UT-1: new unlimited rule on a token is CRITICAL', () => {
    const result = classifyEvent(ruleAdded(), { ...baseCtx, rule: rule() });
    expect(result.severity).toBe('CRITICAL');
    expect(result.code).toBe('new_rule_unlimited');
    expect(result.notify).toBe(true);
  });

  it('UT-2: new rule with recognised spending limit is WARNING', () => {
    const limited = rule({
      policies: [
        {
          policyId: 0,
          policyAddress: LIMIT_POLICY,
          spendingLimit: { spendingLimit: 50_000_000n, periodLedgers: 17_280 },
        },
      ],
    });
    const result = classifyEvent(ruleAdded([0]), { ...baseCtx, rule: limited });
    expect(result.severity).toBe('WARNING');
    expect(result.code).toBe('new_rule_limited');
  });

  it('UT-3: new rule with unknown policy only is not treated as limited', () => {
    const unknownOnly = rule({
      policies: [{ policyId: 0, policyAddress: UNKNOWN_POLICY }],
    });
    const result = classifyEvent(ruleAdded([0]), { ...baseCtx, rule: unknownOnly });
    expect(result.severity).toBe('CRITICAL');
    expect(result.code).toBe('new_rule_unlimited');
    expect(result.reason).toMatch(/unknown policy/i);
  });

  it('UT-4: spending limit removed is CRITICAL', () => {
    const event: DecodedEvent = {
      ...base,
      kind: 'spending_limit_uninstalled',
      wallet: WALLET,
      ruleId: 1,
    };
    const result = classifyEvent(event, { ...baseCtx, rule: rule() });
    expect(result.severity).toBe('CRITICAL');
    expect(result.code).toBe('spending_limit_removed');
    expect(result.notify).toBe(true);

    const policyRemoved: DecodedEvent = {
      ...base,
      kind: 'policy_removed',
      ruleId: 1,
      policyId: 0,
    };
    const fromPolicyEvent = classifyEvent(policyRemoved, { ...baseCtx, rule: rule() });
    expect(fromPolicyEvent.severity).toBe('CRITICAL');
    expect(fromPolicyEvent.code).toBe('spending_limit_removed');
  });

  it('UT-5: limit raised is WARNING; lowered is INFO', () => {
    const changed: DecodedEvent = {
      ...base,
      kind: 'spending_limit_changed',
      wallet: WALLET,
      ruleId: 1,
      spendingLimit: 200_000_000n,
    };
    const raised = classifyEvent(changed, { ...baseCtx, rule: rule(), previousSpendingLimit: 100_000_000n });
    expect(raised.severity).toBe('WARNING');
    expect(raised.code).toBe('limit_raised');

    const lowered = classifyEvent(
      { ...changed, spendingLimit: 50_000_000n },
      { ...baseCtx, rule: rule(), previousSpendingLimit: 100_000_000n },
    );
    expect(lowered.severity).toBe('INFO');
    expect(lowered.code).toBe('limit_lowered');
  });

  it('UT-6: signer added to sole policy-free admin rule is CRITICAL with lockout wording', () => {
    const admin = rule({ id: 0, name: 'multisig', contextType: { tag: 'Default' }, signerIds: [0] });
    const other = rule({ id: 1 });
    const result = classifyEvent(signerAdded(0), {
      ...baseCtx,
      rule: admin,
      accountRules: [admin, other],
    });
    expect(result.severity).toBe('CRITICAL');
    expect(result.code).toBe('admin_lockout');
    expect(result.reason).toMatch(/locked out/i);
  });

  it('UT-7: signer added to a threshold rule is WARNING', () => {
    const thresholdRule = rule({ signerIds: [1, 2], signerThreshold: 2, kind: 'threshold' });
    const result = classifyEvent(signerAdded(1), {
      ...baseCtx,
      rule: thresholdRule,
      accountRules: [thresholdRule],
    });
    expect(result.severity).toBe('WARNING');
    expect(result.code).toBe('signer_added');
  });

  it('UT-8: unknown or malformed event is WARNING, no crash', () => {
    const unknown: DecodedEvent = {
      ...base,
      kind: 'unknown',
      reason: 'malformed event: bad xdr',
    };
    const result = classifyEvent(unknown);
    expect(result.severity).toBe('WARNING');
    expect(result.code).toBe('unknown_event');
    expect(result.notify).toBe(true);
  });

  it('warns when policy is unknown or rule details are unavailable', () => {
    const policyAdded: DecodedEvent = {
      ...base,
      kind: 'policy_added',
      ruleId: 1,
      policyId: 9,
    };
    expect(classifyEvent(policyAdded, { ...baseCtx, rule: rule() }).code).toBe('unknown_policy');
    expect(classifyEvent(policyAdded, { ...baseCtx, rule: rule(), policyRegistry: { 9: UNKNOWN_POLICY } }).code).toBe(
      'unknown_policy',
    );
    expect(classifyEvent(policyAdded, { ...baseCtx, rule: rule(), policyRegistry: { 9: LIMIT_POLICY } }).code).toBe(
      'policy_added',
    );

    const unavailable = classifyEvent(ruleAdded(), { ...baseCtx });
    expect(unavailable.severity).toBe('WARNING');
    expect(unavailable.code).toBe('rule_unavailable');

    const signerUnavailable = classifyEvent(signerAdded(), { ...baseCtx });
    expect(signerUnavailable.severity).toBe('WARNING');
    expect(signerUnavailable.code).toBe('rule_unavailable');

    const changedUnavailable = classifyEvent(
      { ...base, kind: 'spending_limit_changed', wallet: WALLET, ruleId: 1, spendingLimit: 5n },
      { ...baseCtx, rule: rule() },
    );
    expect(changedUnavailable.severity).toBe('WARNING');
    expect(changedUnavailable.code).toBe('rule_unavailable');
  });

  it('classifies expiry extensions, renames and removals', () => {
    const meta: DecodedEvent = {
      ...base,
      kind: 'rule_meta_updated',
      ruleId: 2,
      name: 'renamed',
      validUntil: 200,
    };
    expect(classifyEvent(meta, { previousValidUntil: 100 }).severity).toBe('WARNING');
    expect(classifyEvent(meta, { previousValidUntil: 100 }).code).toBe('expiry_extended');
    expect(classifyEvent({ ...meta, validUntil: 50 }, { previousValidUntil: 100 }).severity).toBe('INFO');
    expect(classifyEvent({ ...meta, validUntil: 50 }, { previousValidUntil: 100 }).code).toBe('rule_meta_updated');
    expect(classifyEvent({ ...meta, validUntil: 50 }, { previousValidUntil: null }).severity).toBe('INFO');

    const rename: DecodedEvent = { ...base, kind: 'rule_meta_updated', ruleId: 2, name: 'renamed' };
    const renamed = classifyEvent(rename);
    expect(renamed.severity).toBe('INFO');
    expect(renamed.code).toBe('rename');

    expect(classifyEvent({ ...base, kind: 'rule_removed', ruleId: 1 }).severity).toBe('INFO');
    expect(classifyEvent({ ...base, kind: 'signer_removed', ruleId: 1, signerId: 2 }).severity).toBe('INFO');
  });

  it('treats spending-limit uninstall from a removed rule as INFO, not CRITICAL', () => {
    const uninstalled: DecodedEvent = {
      ...base,
      kind: 'spending_limit_uninstalled',
      wallet: WALLET,
      ruleId: 3,
    };
    const result = classifyEvent(uninstalled, { ...baseCtx, rule: null, ruleRemoved: true });
    expect(result.severity).toBe('INFO');
    expect(result.code).toBe('rule_removed');
    expect(result.notify).toBe(false);
  });

  it('does not raise lockout for an admin rule that has a policy or is not the only admin rule', () => {
    const adminWithPolicy = rule({
      id: 0,
      contextType: { tag: 'Default' },
      policies: [{ policyId: 0, policyAddress: LIMIT_POLICY }],
    });
    expect(
      classifyEvent(signerAdded(0), { ...baseCtx, rule: adminWithPolicy, accountRules: [adminWithPolicy] }).severity,
    ).toBe('WARNING');

    const admin = rule({ id: 0, contextType: { tag: 'Default' } });
    const secondAdmin = rule({ id: 2, contextType: { tag: 'Default' } });
    expect(
      classifyEvent(signerAdded(0), { ...baseCtx, rule: admin, accountRules: [admin, secondAdmin] }).severity,
    ).toBe('WARNING');
  });

  it('keeps supporting registry and enforcement events silent', () => {
    const supporting: DecodedEvent[] = [
      {
        ...base,
        kind: 'signer_registered',
        signerId: 0,
        signer: { tag: 'External', verifierId: 'CAAV', publicKey: '00' },
      },
      { ...base, kind: 'signer_deregistered', signerId: 3 },
      { ...base, kind: 'policy_registered', policyId: 0, policy: LIMIT_POLICY },
      {
        ...base,
        kind: 'spending_limit_installed',
        wallet: WALLET,
        ruleId: 1,
        spendingLimit: 10n,
        periodLedgers: 17_280,
      },
      {
        ...base,
        kind: 'spending_limit_enforced',
        wallet: WALLET,
        ruleId: 1,
        amount: 10n,
        totalSpentInPeriod: 10n,
      },
    ];
    for (const event of supporting) {
      expect(classifyEvent(event, baseCtx).notify).toBe(false);
    }
  });
});
