import type { RuleContextType } from './events.js';

export type Severity = 'CRITICAL' | 'WARNING' | 'INFO';

export type SpendingLimit = {
  spendingLimit: bigint;
  periodLedgers: number;
};

export type RulePolicy = {
  policyId: number;
  policyAddress: string;
  spendingLimit?: SpendingLimit;
};

export type RuleSigner = {
  signerId: number;
  kind: 'ed25519' | 'webauthn' | 'other';
  verifierId?: string;
  publicKey?: string;
};

export type RuleDetails = {
  id: number;
  name: string;
  contextType: RuleContextType;
  signerIds: number[];
  policies: RulePolicy[];
  validUntil: number | null;
  signers?: RuleSigner[];
  /** Present for threshold/weighted rules; policy-free rules require all signers. */
  signerThreshold?: number | null;
  kind?: string;
};

export type ClassificationCode =
  | 'new_rule_unlimited'
  | 'new_rule_limited'
  | 'spending_limit_removed'
  | 'admin_lockout'
  | 'signer_added'
  | 'signer_removed'
  | 'rule_removed'
  | 'limit_raised'
  | 'limit_lowered'
  | 'limit_unchanged'
  | 'spending_limit_installed'
  | 'expiry_extended'
  | 'rename'
  | 'rule_meta_updated'
  | 'policy_added'
  | 'policy_removed'
  | 'unknown_event'
  | 'unknown_policy'
  | 'rule_unavailable'
  | 'signer_registered'
  | 'signer_deregistered'
  | 'policy_registered'
  | 'spending_limit_enforced';

export type Classification = {
  severity: Severity;
  code: ClassificationCode;
  reason: string;
  /** Whether the watcher should send an alert for this event. */
  notify: boolean;
};
