import {
  classifyEvent,
  hasUnknownPolicy,
  isAdminRule,
  isRuleExpired,
  shortAddress,
  type RuleContextType,
  type RuleDetails,
  type RulePolicy,
  type RuleSigner,
  type Severity,
} from '@keywatch/core';
import { TESTNET } from './config';

export type RuleRisk = {
  severity: Severity;
  label: string;
  detail: string;
  expired: boolean;
};

export type RuleViewContext = {
  walletId: string;
  currentLedger: number;
  spendingLimitPolicyAddress: string;
};

/** Reuse the event classifier so web severity matches alerts and unit tests. */
export function describeRuleRisk(rule: RuleDetails, ctx: RuleViewContext): RuleRisk {
  if (isRuleExpired(rule, ctx.currentLedger)) {
    return {
      severity: 'INFO',
      label: 'EXPIRED',
      detail: `This rule expired at ledger ${rule.validUntil}. It no longer authorizes anything.`,
      expired: true,
    };
  }

  const classification = classifyEvent(
    {
      eventId: `view-rule-${rule.id}`,
      ledger: ctx.currentLedger,
      txHash: '',
      contractId: ctx.walletId,
      kind: 'rule_added',
      ruleId: rule.id,
      contextType: rule.contextType,
      name: rule.name,
      policyIds: rule.policies.map((policy) => policy.policyId),
      signerIds: rule.signerIds,
    },
    { rule, spendingLimitPolicyId: ctx.spendingLimitPolicyAddress },
  );

  if (classification.code === 'new_rule_limited') {
    const unknown = hasUnknownPolicy(rule, {
      spendingLimitPolicyId: ctx.spendingLimitPolicyAddress,
    });
    return {
      severity: classification.severity,
      label: 'LIMITED',
      detail: unknown
        ? 'A recognised spending limit is attached. An unknown policy is also present and is not treated as a limit.'
        : 'A recognised spending limit caps what this rule can spend.',
      expired: false,
    };
  }

  const unknown = hasUnknownPolicy(rule, {
    spendingLimitPolicyId: ctx.spendingLimitPolicyAddress,
  });
  return {
    severity: classification.severity,
    label: 'UNLIMITED',
    detail: `${
      isAdminRule(rule)
        ? 'Can administer the account and move funds with no recognised spending limit.'
        : 'Can move funds or call contracts with no recognised spending limit.'
    }${unknown ? ' An unknown policy is present and does not count as a limit.' : ''}`,
    expired: false,
  };
}

export function formatScope(contextType: RuleContextType, nativeTokenContract: string): string {
  if (contextType.tag === 'Default') return 'Whole account (admin)';
  if (contextType.tag === 'CallContract') {
    if (contextType.contractId === nativeTokenContract) return 'XLM token contract (spending)';
    return `Contract ${shortAddress(contextType.contractId)}`;
  }
  return `Custom scope (${contextType.originalTag})`;
}

export function formatRuleName(name: string): string {
  const trimmed = name.trim();
  return trimmed.length === 0 ? 'Unnamed rule' : trimmed;
}

function shortenHex(value: string, lead = 8, tail = 6): string {
  if (value.length <= lead + tail + 1) return value;
  return `${value.slice(0, lead)}…${value.slice(-tail)}`;
}

export function formatSigner(signer: RuleSigner): string {
  if (signer.kind === 'webauthn') {
    return `Passkey (WebAuthn)${signer.publicKey ? ` · ${shortenHex(signer.publicKey)}` : ''}`;
  }
  if (signer.kind === 'ed25519') {
    return `Ed25519 key${signer.publicKey ? ` · ${shortenHex(signer.publicKey)}` : ''}`;
  }
  return `Other signer${signer.verifierId ? ` · ${shortAddress(signer.verifierId)}` : ''}`;
}

export function formatStroops(stroops: bigint): string {
  const negative = stroops < 0n;
  const absolute = negative ? -stroops : stroops;
  const whole = absolute / 10_000_000n;
  const fraction = (absolute % 10_000_000n).toString().padStart(7, '0').replace(/0+$/, '');
  return `${negative ? '-' : ''}${whole.toString()}${fraction ? `.${fraction}` : ''}`;
}

export function formatPeriod(periodLedgers: number): string {
  if (periodLedgers === 17_280) return 'day';
  if (periodLedgers === 720) return 'hour';
  if (periodLedgers === 120_960) return 'week';
  const days = periodLedgers / 17_280;
  if (Number.isInteger(days) && days > 0) return `${days} days`;
  const hours = periodLedgers / 720;
  if (Number.isInteger(hours) && hours > 0) return `${hours} hours`;
  return `${periodLedgers} ledgers`;
}

export function formatPolicy(policy: RulePolicy, spendingLimitPolicyAddress: string): string {
  if (policy.policyAddress === spendingLimitPolicyAddress) {
    if (!policy.spendingLimit) {
      return 'Recognised spending-limit policy attached (limit amount could not be read).';
    }
    return `Spending limit: ${formatStroops(policy.spendingLimit.spendingLimit)} XLM per ${formatPeriod(
      policy.spendingLimit.periodLedgers,
    )}.`;
  }
  return `Unknown policy ${shortAddress(policy.policyAddress)} — does not count as a spending limit.`;
}

export function formatExpiry(validUntil: number | null | undefined, currentLedger: number): string {
  if (validUntil === null || validUntil === undefined) return 'Never expires';
  if (validUntil < currentLedger) return `Expired at ledger ${validUntil}`;
  const remaining = validUntil - currentLedger;
  if (remaining === 0) return `Expires at current ledger ${validUntil}`;
  return `Valid until ledger ${validUntil} (${remaining} ledgers left)`;
}

export function formatSignersSummary(rule: RuleDetails): string {
  if (rule.policies.length === 0) return 'All listed signers must approve.';
  return 'Policies decide how many signers are required.';
}

export const WEB_VIEW_CONFIG = {
  spendingLimitPolicyAddress: TESTNET.spendingLimitPolicyAddress,
  nativeTokenContract: TESTNET.nativeTokenContract,
} as const;
