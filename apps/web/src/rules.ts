import type { RuleDetails, RulePolicy, RuleSigner } from '@keywatch/core';
import type { ContextRule, ContractSigner, SmartAccountKit } from 'smart-account-kit';
import { TESTNET } from './config';

export type ChainRules = {
  rules: RuleDetails[];
  currentLedger: number;
  /** Signer IDs on the account that belong to the connected passkey credential. */
  ownerSignerIds: number[];
};

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function base64UrlToBytes(value: string): Uint8Array {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

/**
 * WebAuthn signer key data is the 65-byte P-256 public key followed by the
 * credential ID bytes, so the connected passkey's on-chain signer IDs can be
 * identified from chain data plus the session credential ID.
 */
export function ownerSignerIdsForCredential(
  rules: readonly RuleDetails[],
  credentialId: string,
): number[] {
  const credentialHex = toHex(base64UrlToBytes(credentialId));
  const ids = new Set<number>();
  for (const rule of rules) {
    for (const signer of rule.signers ?? []) {
      if (
        signer.kind === 'webauthn' &&
        signer.publicKey !== undefined &&
        signer.publicKey.endsWith(credentialHex)
      ) {
        ids.add(signer.signerId);
      }
    }
  }
  return [...ids];
}

function toRuleSigner(signer: ContractSigner, signerId: number): RuleSigner {
  if (signer.tag === 'External') {
    const [verifierId, keyData] = signer.values;
    const kind =
      verifierId === TESTNET.webauthnVerifierAddress
        ? 'webauthn'
        : verifierId === TESTNET.ed25519VerifierAddress
          ? 'ed25519'
          : 'other';
    return {
      signerId,
      kind,
      verifierId,
      publicKey: toHex(keyData),
    };
  }
  return {
    signerId,
    kind: 'other',
    verifierId: signer.values[0],
  };
}

function toRuleDetails(contextRule: ContextRule, policies: RulePolicy[]): RuleDetails {
  return {
    id: contextRule.id,
    name: contextRule.name,
    contextType:
      contextRule.context_type.tag === 'Default'
        ? { tag: 'Default' }
        : contextRule.context_type.tag === 'CallContract'
          ? { tag: 'CallContract', contractId: contextRule.context_type.values[0] }
          : {
              tag: 'Other',
              originalTag: contextRule.context_type.tag,
              values: [...contextRule.context_type.values],
            },
    signerIds: [...contextRule.signer_ids],
    policies,
    validUntil: contextRule.valid_until ?? null,
    signers: contextRule.signers.map((signer, index) =>
      toRuleSigner(signer, contextRule.signer_ids[index] ?? index),
    ),
  };
}

/**
 * Read rule count and every rule directly from the smart-account contract,
 * plus the live spending-limit policy data for each attached recognised policy.
 */
export async function readChainRules(
  kit: SmartAccountKit,
  credentialId: string,
): Promise<ChainRules> {
  const contractId = kit.contractId;
  if (!contractId) throw new Error('Connect a wallet before reading rules.');

  const [count, latestLedger] = await Promise.all([
    kit.rules.count(),
    kit.rpc.getLatestLedger().then((ledger) => ledger.sequence),
  ]);

  const rules: RuleDetails[] = [];
  for (let id = 0; id < Number(count); id += 1) {
    try {
      const { result } = await kit.rules.get(id);
      const policies: RulePolicy[] = [];
      for (let index = 0; index < result.policies.length; index += 1) {
        const policyAddress = result.policies[index];
        const policyId = result.policy_ids[index];
        if (policyAddress === undefined || policyId === undefined) continue;
        const policy: RulePolicy = { policyId, policyAddress };
        if (policyAddress === TESTNET.spendingLimitPolicyAddress) {
          try {
            const data = await kit.policyClients
              .spendingLimit(policyAddress)
              .getSpendingLimitData(result.id);
            policy.spendingLimit = {
              spendingLimit: data.spending_limit,
              periodLedgers: data.period_ledgers,
            };
          } catch {
            // The recognised policy is still attached and counts as a limit;
            // the UI shows the raw limit as unread.
          }
        }
        policies.push(policy);
      }
      rules.push(toRuleDetails(result, policies));
    } catch {
      // A rule id can disappear between count and get (or RPC can fail for one
      // slot); keep enumerating the rest and show the rest of chain state.
    }
  }

  return {
    rules,
    currentLedger: latestLedger,
    ownerSignerIds: ownerSignerIdsForCredential(rules, credentialId),
  };
}
