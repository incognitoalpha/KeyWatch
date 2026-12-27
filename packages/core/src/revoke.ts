import { isAdminRule } from './classify.js';
import type { RuleDetails } from './types.js';

export type RevokeTarget =
  | { kind: 'rule'; ruleId: number }
  | { kind: 'signer'; ruleId: number; signerId: number };

export type RevokeGuardInput = {
  /** Current rules read from chain (FR-4). */
  rules: readonly RuleDetails[];
  /** Latest ledger sequence on the network. */
  currentLedger: number;
  /** Rule or signer to revoke. */
  target: RevokeTarget;
  /**
   * On-chain signer IDs the connected owner controls (for example the passkey
   * signer). When provided, a remaining admin rule must be one the owner can
   * satisfy alone; otherwise the guard only checks that a non-expired admin
   * rule remains.
   */
  ownerSignerIds?: readonly number[];
};

export type RevokeBlockCode =
  | 'rule_not_found'
  | 'signer_not_found'
  | 'empty_rule'
  | 'last_admin_rule'
  | 'owner_cannot_satisfy';

export type RevokeDecision = {
  allowed: boolean;
  code?: RevokeBlockCode;
  message: string;
  /** IDs of the remaining admin rules that would keep the account usable. */
  remainingAdminRuleIds: number[];
};

/**
 * A rule is expired once the current ledger is past its `valid_until` ledger.
 * The smart account contract and kit treat `valid_until === currentLedger` as
 * still valid (`valid_until >= latestLedger`), so mirror that boundary.
 */
export function isRuleExpired(rule: RuleDetails, currentLedger: number): boolean {
  return (
    rule.validUntil !== null &&
    rule.validUntil !== undefined &&
    rule.validUntil < currentLedger
  );
}

function hasSignerOrPolicy(rule: RuleDetails): boolean {
  return rule.signerIds.length > 0 || rule.policies.length > 0;
}

/**
 * Whether the owner can satisfy an admin rule on their own.
 * - Policy-free rules require every signer, so the owner must control all of them.
 * - Rules with a known simple threshold policy need at least that many owner signers.
 * - Any other policy combination cannot be proven safe client-side, so it does not count.
 */
export function ownerCanSatisfyRule(
  rule: RuleDetails,
  currentLedger: number,
  ownerSignerIds: readonly number[],
): boolean {
  if (!isAdminRule(rule) || isRuleExpired(rule, currentLedger) || !hasSignerOrPolicy(rule)) {
    return false;
  }
  const owner = new Set(ownerSignerIds);
  const ownerSigners = rule.signerIds.filter((id) => owner.has(id));
  if (ownerSigners.length === 0) return false;
  if (rule.policies.length === 0) {
    return ownerSigners.length === rule.signerIds.length;
  }
  if (rule.signerThreshold !== undefined && rule.signerThreshold !== null) {
    return ownerSigners.length >= rule.signerThreshold;
  }
  return false;
}

/**
 * Pure lockout guard for FR-9. Simulates removing a rule or signer and refuses
 * any revoke that would leave no valid admin rule the owner can satisfy.
 * Expired admin rules never count (UT-14).
 */
export function evaluateRevoke(input: RevokeGuardInput): RevokeDecision {
  const { rules, currentLedger, target, ownerSignerIds } = input;
  let remaining: RuleDetails[];

  if (target.kind === 'rule') {
    if (!rules.some((rule) => rule.id === target.ruleId)) {
      return {
        allowed: false,
        code: 'rule_not_found',
        message: `Refused: rule #${target.ruleId} does not exist on this account.`,
        remainingAdminRuleIds: [],
      };
    }
    remaining = rules.filter((rule) => rule.id !== target.ruleId);
  } else {
    const rule = rules.find((candidate) => candidate.id === target.ruleId);
    if (rule === undefined) {
      return {
        allowed: false,
        code: 'rule_not_found',
        message: `Refused: rule #${target.ruleId} does not exist on this account.`,
        remainingAdminRuleIds: [],
      };
    }
    if (!rule.signerIds.includes(target.signerId)) {
      return {
        allowed: false,
        code: 'signer_not_found',
        message: `Refused: signer #${target.signerId} is not on rule #${rule.id}.`,
        remainingAdminRuleIds: [],
      };
    }
    const nextRule: RuleDetails = {
      ...rule,
      signerIds: rule.signerIds.filter((id) => id !== target.signerId),
      ...(rule.signers === undefined
        ? {}
        : { signers: rule.signers.filter((signer) => signer.signerId !== target.signerId) }),
    };
    if (!hasSignerOrPolicy(nextRule)) {
      return {
        allowed: false,
        code: 'empty_rule',
        message:
          `Refused: removing signer #${target.signerId} from rule #${rule.id} would leave ` +
          'the rule with no signers or policies, which the smart account rejects.',
        remainingAdminRuleIds: [],
      };
    }
    remaining = rules.map((candidate) => (candidate.id === rule.id ? nextRule : candidate));
  }

  const activeAdminRules = remaining.filter(
    (rule) => isAdminRule(rule) && !isRuleExpired(rule, currentLedger) && hasSignerOrPolicy(rule),
  );
  const expiredAdminRules = remaining.filter(
    (rule) => isAdminRule(rule) && isRuleExpired(rule, currentLedger),
  );
  const expiredNote =
    expiredAdminRules.length === 0
      ? ''
      : ` Expired admin rules (${expiredAdminRules.map((rule) => `#${rule.id}`).join(', ')}) do not count as valid admin rules.`;

  if (activeAdminRules.length === 0) {
    return {
      allowed: false,
      code: 'last_admin_rule',
      message:
        'Refused: this revoke would leave no valid admin rule. ' +
        `Removing or expiring the last admin rule locks the account permanently.${expiredNote}`,
      remainingAdminRuleIds: [],
    };
  }

  if (ownerSignerIds !== undefined) {
    const satisfiable = activeAdminRules.filter((rule) =>
      ownerCanSatisfyRule(rule, currentLedger, ownerSignerIds),
    );
    if (satisfiable.length === 0) {
      return {
        allowed: false,
        code: 'owner_cannot_satisfy',
        message:
          "Refused: the owner cannot satisfy any remaining admin rule alone. " +
          `This revoke would lock the owner out of the account.${expiredNote}`,
        remainingAdminRuleIds: activeAdminRules.map((rule) => rule.id),
      };
    }
    return {
      allowed: true,
      message: `Allowed: valid admin rule ${satisfiable.map((rule) => `#${rule.id}`).join(', ')} remains for the owner.`,
      remainingAdminRuleIds: satisfiable.map((rule) => rule.id),
    };
  }

  return {
    allowed: true,
    message: `Allowed: valid admin rule ${activeAdminRules.map((rule) => `#${rule.id}`).join(', ')} remains.`,
    remainingAdminRuleIds: activeAdminRules.map((rule) => rule.id),
  };
}
