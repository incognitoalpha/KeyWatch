import { shortAddress } from './address.js';
import type { Classification, RuleDetails, Severity } from './types.js';
import type { DecodedEvent, RuleContextType } from './events.js';

export type AlertFormatContext = {
  /** Current rule state read from chain, if available. */
  rule?: RuleDetails | null;
  /** Base URL of the web app, e.g. http://localhost:5173. */
  webBaseUrl?: string;
  /** Stellar Expert base URL, e.g. https://stellar.expert/explorer/testnet. */
  explorerBaseUrl?: string;
  /** Optional friendly labels for contract addresses, e.g. XLM SAC -> "XLM token". */
  labels?: Readonly<Record<string, string>>;
};

const SEVERITY_ICON: Record<Severity, string> = {
  CRITICAL: '🔴',
  WARNING: '🟡',
  INFO: '🔵',
};

const DEFAULT_WEB_BASE_URL = 'http://localhost:5173';
const DEFAULT_EXPLORER_BASE_URL = 'https://stellar.expert/explorer/testnet';

const HEADLINES: Record<string, string> = {
  new_rule_unlimited: 'A new key can spend from your wallet, with no limit.',
  new_rule_limited: 'A new key can spend from your wallet, limited by a spending cap.',
  spending_limit_removed: 'A spending limit was removed from your wallet.',
  admin_lockout: 'A new signer was added to your only admin rule; you may be locked out.',
  signer_added: 'A new signer was added to a rule.',
  signer_removed: 'A signer was removed from a rule.',
  rule_removed: 'A rule was removed from your wallet.',
  limit_raised: 'A spending limit was raised.',
  limit_lowered: 'A spending limit was lowered.',
  limit_unchanged: 'A spending limit was set to the same value.',
  spending_limit_installed: 'A spending limit was installed on a rule.',
  expiry_extended: 'A rule expiry was extended.',
  rename: 'A rule was renamed or its expiry was cleared.',
  rule_meta_updated: "A rule's metadata was updated.",
  policy_added: 'A policy was added to a rule.',
  policy_removed: 'A policy was removed from a rule.',
  unknown_event: 'An unrecognised event occurred.',
  unknown_policy: 'An unrecognised policy is attached to a rule.',
  rule_unavailable: 'Rule details could not be read from chain.',
  signer_registered: 'A signer was registered on the account.',
  signer_deregistered: 'A signer was deregistered from the account.',
  policy_registered: 'A policy was registered on the account.',
  spending_limit_enforced: 'A spending limit was used for a payment.',
};

/**
 * Sanitize untrusted on-chain text (rule names, error details) for plain-text alerts.
 * Removes newlines/control characters, defangs URLs, HTML-escapes markup and bounds length.
 */
export function sanitizeUntrustedText(input: string, maxLength = 80): string {
  const flattened = input
    // eslint-disable-next-line no-control-regex -- flattening control characters is intentional.
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/:\/\//g, '[:]//')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
  if (flattened.length <= maxLength) return flattened;
  return `${flattened.slice(0, Math.max(0, maxLength - 1))}…`;
}

function quoteName(name: string): string {
  return `"${sanitizeUntrustedText(name)}"`;
}

function describeScope(contextType: RuleContextType | undefined, labels: AlertFormatContext['labels']): string | null {
  if (!contextType) return null;
  if (contextType.tag === 'Default') return 'Account administration (all calls)';
  if (contextType.tag === 'CallContract') {
    return labels?.[contextType.contractId] ?? `Contract ${shortAddress(contextType.contractId)}`;
  }
  return sanitizeUntrustedText(contextType.originalTag);
}

function walletOf(event: DecodedEvent): string | null {
  if (
    event.kind === 'spending_limit_installed' ||
    event.kind === 'spending_limit_changed' ||
    event.kind === 'spending_limit_uninstalled' ||
    event.kind === 'spending_limit_enforced'
  ) {
    return event.wallet;
  }
  return event.contractId;
}

function ruleIdOf(event: DecodedEvent): number | null {
  switch (event.kind) {
    case 'rule_added':
    case 'rule_removed':
    case 'rule_meta_updated':
    case 'signer_added':
    case 'signer_removed':
    case 'policy_added':
    case 'policy_removed':
    case 'spending_limit_installed':
    case 'spending_limit_changed':
    case 'spending_limit_uninstalled':
    case 'spending_limit_enforced':
      return event.ruleId;
    default:
      return null;
  }
}

function ruleNameOf(event: DecodedEvent, rule: RuleDetails | null | undefined): string | null {
  if (rule) return rule.name;
  if (event.kind === 'rule_added') return event.name;
  if (event.kind === 'rule_meta_updated' && event.name !== undefined) return event.name;
  return null;
}

function contextTypeOf(event: DecodedEvent, rule: RuleDetails | null | undefined): RuleContextType | undefined {
  if (rule) return rule.contextType;
  if (event.kind === 'rule_added') return event.contextType;
  return undefined;
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

const NOTE_CODES = new Set(['unknown_event', 'unknown_policy', 'rule_unavailable', 'admin_lockout']);

/**
 * Format a plain-text alert (console + Telegram) following the PRD section 7 layout.
 * Untrusted rule names and reasons are flattened/escaped so they cannot inject lines or markup.
 */
export function formatAlert(
  event: DecodedEvent,
  classification: Classification,
  ctx: AlertFormatContext = {},
): string {
  const rule = ctx.rule ?? null;
  const headline = HEADLINES[classification.code] ?? sanitizeUntrustedText(classification.reason);
  const lines: string[] = [
    `${SEVERITY_ICON[classification.severity]} ${classification.severity}: ${headline}`,
  ];

  const wallet = walletOf(event);
  const ruleId = ruleIdOf(event) ?? rule?.id ?? null;
  const ruleName = ruleNameOf(event, rule);
  const walletPart = wallet ? shortAddress(wallet) : 'unknown wallet';
  const rulePart =
    ruleId === null
      ? ''
      : `Rule #${ruleId}${ruleName !== null ? ` ${quoteName(ruleName)}` : ''}`;
  lines.push(rulePart ? `Wallet: ${walletPart}   ${rulePart}` : `Wallet: ${walletPart}`);

  const scope = describeScope(contextTypeOf(event, rule), ctx.labels);
  if (scope !== null) {
    const expires = rule
      ? rule.validUntil === null
        ? 'never'
        : `ledger ${rule.validUntil}`
      : 'unknown';
    lines.push(`Scope: ${scope}   Expires: ${expires}`);
  }

  if (event.txHash) {
    const explorer = stripTrailingSlash(ctx.explorerBaseUrl ?? DEFAULT_EXPLORER_BASE_URL);
    lines.push(`Tx: ${explorer}/tx/${encodeURIComponent(event.txHash)}`);
  }

  if (wallet) {
    const web = stripTrailingSlash(ctx.webBaseUrl ?? DEFAULT_WEB_BASE_URL);
    const params = new URLSearchParams({ account: wallet });
    if (ruleId !== null) params.set('rule', String(ruleId));
    lines.push(`Review and revoke: ${web}/?${params.toString()}`);
  }

  if (NOTE_CODES.has(classification.code)) {
    lines.push(`Note: ${sanitizeUntrustedText(classification.reason, 200)}`);
  }

  return lines.join('\n');
}
