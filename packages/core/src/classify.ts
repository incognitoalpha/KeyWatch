import type { DecodedEvent } from './events.js';
import type { Classification, ClassificationCode, RuleDetails, Severity } from './types.js';

export type ClassifyContext = {
  /**
   * Current rule state read from chain (FR-4).
   * `undefined` means the chain read failed / was not attempted;
   * `null` means the account confirmed the rule no longer exists.
   */
  rule?: RuleDetails | null;
  /** All current rules on the account; used for the admin-lockout check. */
  accountRules?: readonly RuleDetails[];
  /** policy_id -> policy contract address registry for the wallet. */
  policyRegistry?: Readonly<Record<number, string>>;
  /** Configured spending-limit policy contract id. */
  spendingLimitPolicyId?: string;
  /** Previous spending limit before a spending_limit_changed event. */
  previousSpendingLimit?: bigint | null;
  /** Previous expiry before a rule_meta_updated event. */
  previousValidUntil?: number | null;
  /** True when the rule was removed in the same transaction. */
  ruleRemoved?: boolean;
};

function result(
  severity: Severity,
  code: ClassificationCode,
  reason: string,
  notify = true,
): Classification {
  return { severity, code, reason, notify };
}

export function isAdminRule(rule: RuleDetails): boolean {
  return rule.contextType.tag === 'Default';
}

/**
 * Any smart-account context rule can call contracts (CallContract) or administer
 * the account (Default). No context type is known to be harmless, so every new
 * rule without a recognised spending limit is treated as dangerous.
 */
export function canMoveFundsOrAdminister(_rule: RuleDetails): boolean {
  return true;
}

function isRecognisedPolicyAddress(address: string | undefined, ctx: ClassifyContext): boolean {
  return address !== undefined && ctx.spendingLimitPolicyId !== undefined && address === ctx.spendingLimitPolicyId;
}

export function hasRecognisedSpendingLimit(rule: RuleDetails, ctx: ClassifyContext): boolean {
  return rule.policies.some((policy) => isRecognisedPolicyAddress(policy.policyAddress, ctx));
}

export function hasUnknownPolicy(rule: RuleDetails, ctx: ClassifyContext): boolean {
  return rule.policies.some((policy) => !isRecognisedPolicyAddress(policy.policyAddress, ctx));
}

/**
 * Classify a decoded event into CRITICAL / WARNING / INFO using PRD section 7.
 * Unknown policies never count as a spending limit.
 */
export function classifyEvent(event: DecodedEvent, ctx: ClassifyContext = {}): Classification {
  switch (event.kind) {
    case 'unknown':
      return result(
        'WARNING',
        'unknown_event',
        `Unrecognised or malformed event${event.eventName ? ` "${event.eventName}"` : ''}: ${event.reason}`,
      );

    case 'rule_added': {
      if (!ctx.rule) {
        return result('WARNING', 'rule_unavailable', 'Rule details are unavailable for a new rule.');
      }
      if (hasRecognisedSpendingLimit(ctx.rule, ctx)) {
        const unknownNote = hasUnknownPolicy(ctx.rule, ctx)
          ? ' The rule also has an unrecognised policy; it does not count as a spending limit.'
          : '';
        return result(
          'WARNING',
          'new_rule_limited',
          `A new rule can spend from the wallet, limited by a recognised spending limit.${unknownNote}`,
        );
      }
      const scope = canMoveFundsOrAdminister(ctx.rule)
        ? 'can move funds or administer the account'
        : 'grants access';
      return result(
        'CRITICAL',
        'new_rule_unlimited',
        `A new rule ${scope} with no recognised spending limit.` +
          (hasUnknownPolicy(ctx.rule, ctx) ? ' An unknown policy is present and does not count as a limit.' : ''),
      );
    }

    case 'rule_removed':
      return result('INFO', 'rule_removed', 'A context rule was removed.');

    case 'rule_meta_updated': {
      if (event.validUntil !== undefined) {
        if (ctx.previousValidUntil !== undefined && ctx.previousValidUntil !== null && event.validUntil <= ctx.previousValidUntil) {
          return result('INFO', 'rule_meta_updated', 'Rule expiry was shortened.');
        }
        if (ctx.previousValidUntil === null) {
          return result('INFO', 'rule_meta_updated', 'A finite expiry was set on the rule.');
        }
        return result('WARNING', 'expiry_extended', 'Rule expiry was extended.');
      }
      return result('INFO', 'rename', 'A context rule was renamed or its expiry was cleared.');
    }

    case 'signer_added': {
      if (!ctx.rule) {
        return result('WARNING', 'rule_unavailable', 'Rule details are unavailable for a signer change.');
      }
      const rules = ctx.accountRules ?? [ctx.rule];
      const policyFreeAdminRules = rules.filter((rule) => isAdminRule(rule) && rule.policies.length === 0);
      const isThresholdRule =
        (ctx.rule.signerThreshold !== undefined && ctx.rule.signerThreshold !== null) ||
        ctx.rule.kind === 'threshold';
      if (
        isAdminRule(ctx.rule) &&
        ctx.rule.policies.length === 0 &&
        !isThresholdRule &&
        policyFreeAdminRules.length === 1
      ) {
        return result(
          'CRITICAL',
          'admin_lockout',
          'A signer was added to the only policy-free admin rule. Every signer is required now, so the owner can be locked out.',
        );
      }
      return result('WARNING', 'signer_added', 'A signer was added to a context rule.');
    }

    case 'signer_removed':
      return result('INFO', 'signer_removed', 'A signer was removed from a context rule.');

    case 'policy_added': {
      const address = ctx.policyRegistry?.[event.policyId] ??
        ctx.rule?.policies.find((policy) => policy.policyId === event.policyId)?.policyAddress;
      if (!isRecognisedPolicyAddress(address, ctx)) {
        return result('WARNING', 'unknown_policy', 'A policy was added to a rule but it is not a recognised spending limit.');
      }
      return result('INFO', 'policy_added', 'A recognised spending-limit policy was added to a rule.');
    }

    case 'policy_removed': {
      const address = ctx.policyRegistry?.[event.policyId] ??
        ctx.rule?.policies.find((policy) => policy.policyId === event.policyId)?.policyAddress;
      if (address === undefined) {
        return result('WARNING', 'unknown_policy', 'A policy was removed from a rule but its contract is unknown.');
      }
      if (!isRecognisedPolicyAddress(address, ctx)) {
        return result('WARNING', 'unknown_policy', 'An unrecognised policy was removed from a rule.');
      }
      if (ctx.ruleRemoved || ctx.rule === null) {
        return result('INFO', 'rule_removed', 'The rule carrying the spending limit was removed.', false);
      }
      return result(
        'CRITICAL',
        'spending_limit_removed',
        'A spending-limit policy was removed from a rule.',
        false,
      );
    }

    case 'signer_registered':
      return result('INFO', 'signer_registered', 'A signer was registered on the account.', false);

    case 'signer_deregistered':
      return result('INFO', 'signer_deregistered', 'A signer was deregistered from the account.', false);

    case 'policy_registered':
      return result('INFO', 'policy_registered', 'A policy was registered on the account.', false);

    case 'spending_limit_installed':
      return result('INFO', 'spending_limit_installed', 'A spending limit was installed on a rule.', false);

    case 'spending_limit_changed': {
      if (ctx.previousSpendingLimit === undefined || ctx.previousSpendingLimit === null) {
        return result(
          'WARNING',
          'rule_unavailable',
          'A spending limit changed but the previous limit is unavailable, so the direction cannot be checked.',
        );
      }
      if (event.spendingLimit > ctx.previousSpendingLimit) {
        return result('WARNING', 'limit_raised', 'A spending limit was raised.');
      }
      if (event.spendingLimit < ctx.previousSpendingLimit) {
        return result('INFO', 'limit_lowered', 'A spending limit was lowered.');
      }
      return result('INFO', 'limit_unchanged', 'A spending limit was set to the same value.', false);
    }

    case 'spending_limit_uninstalled': {
      if (ctx.ruleRemoved || ctx.rule === null) {
        return result('INFO', 'rule_removed', 'The rule carrying the spending limit was removed.', false);
      }
      if (ctx.rule === undefined) {
        return result('WARNING', 'rule_unavailable', 'A spending limit was removed but the rule state is unavailable.');
      }
      return result(
        'CRITICAL',
        'spending_limit_removed',
        'A spending-limit policy was removed from a rule.',
      );
    }

    case 'spending_limit_enforced':
      return result('INFO', 'spending_limit_enforced', 'A spending limit was used for a payment.', false);
  }
}
