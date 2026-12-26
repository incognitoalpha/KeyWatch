import {
  Account,
  Address,
  BASE_FEE,
  Keypair,
  Operation,
  TransactionBuilder,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import { Client as SmartAccountClient, type ContextRule, type Signer } from 'smart-account-kit-bindings';
import type { DecodedSigner, RuleContextType, RuleDetails, RulePolicy, RuleSigner } from '@keywatch/core';

export type RuleReaderOptions = {
  walletId: string;
  rpcUrl?: string;
  networkPassphrase?: string;
  spendingLimitPolicyId?: string;
  ed25519VerifierId?: string;
  webauthnVerifierId?: string;
  server?: rpc.Server;
};

type SpendingLimitData = {
  spending_limit: bigint;
  period_ledgers: number;
};

export class RuleReader {
  private readonly walletId: string;
  private readonly client: SmartAccountClient;
  private readonly server: rpc.Server;
  private readonly networkPassphrase: string;
  private readonly spendingLimitPolicyId?: string;
  private readonly ed25519VerifierId?: string;
  private readonly webauthnVerifierId?: string;

  constructor(options: RuleReaderOptions) {
    this.walletId = options.walletId;
    this.networkPassphrase = options.networkPassphrase ?? 'Test SDF Network ; September 2015';
    this.server = options.server ?? new rpc.Server(options.rpcUrl ?? 'https://soroban-testnet.stellar.org');
    this.spendingLimitPolicyId = options.spendingLimitPolicyId;
    this.ed25519VerifierId = options.ed25519VerifierId;
    this.webauthnVerifierId = options.webauthnVerifierId;
    this.client = new SmartAccountClient({
      contractId: this.walletId,
      networkPassphrase: this.networkPassphrase,
      rpcUrl: options.rpcUrl ?? 'https://soroban-testnet.stellar.org',
    });
  }

  async readAll(): Promise<RuleDetails[]> {
    const count = Number((await this.client.get_context_rules_count()).result);
    const rules: RuleDetails[] = [];
    for (let id = 0; id < count; id++) {
      const rule = await this.readRule(id);
      if (rule) rules.push(rule);
    }
    return rules;
  }

  async readRule(id: number): Promise<RuleDetails | null> {
    try {
      const contextRule = (await this.client.get_context_rule({ context_rule_id: id })).result;
      return await this.toRuleDetails(contextRule);
    } catch {
      return null;
    }
  }

  private async toRuleDetails(contextRule: ContextRule): Promise<RuleDetails> {
    const policies: RulePolicy[] = [];
    for (let index = 0; index < contextRule.policies.length; index++) {
      const policyAddress = contextRule.policies[index];
      const policyId = contextRule.policy_ids[index];
      if (policyAddress === undefined || policyId === undefined) continue;
      const policy: RulePolicy = { policyId, policyAddress };
      if (
        this.spendingLimitPolicyId !== undefined &&
        policyAddress === this.spendingLimitPolicyId
      ) {
        const data = await this.readSpendingLimit(contextRule.id);
        if (data) {
          policy.spendingLimit = {
            spendingLimit: data.spending_limit,
            periodLedgers: data.period_ledgers,
          };
        }
      }
      policies.push(policy);
    }

    return {
      id: contextRule.id,
      name: contextRule.name,
      contextType: toRuleContextType(contextRule.context_type),
      signerIds: [...contextRule.signer_ids],
      policies,
      validUntil: contextRule.valid_until,
      signers: contextRule.signers.map((signer, index) =>
        this.toRuleSigner(signer, contextRule.signer_ids[index] ?? index),
      ),
    };
  }

  private toRuleSigner(signer: Signer, signerId: number): RuleSigner {
    if (signer.tag === 'External') {
      const [verifierId, publicKey] = signer.values;
      const kind =
        verifierId === this.ed25519VerifierId
          ? 'ed25519'
          : verifierId === this.webauthnVerifierId
            ? 'webauthn'
            : 'other';
      return {
        signerId,
        kind,
        verifierId,
        publicKey: Array.from(publicKey, (byte) => byte.toString(16).padStart(2, '0')).join(''),
      };
    }
    return {
      signerId,
      kind: 'other',
      verifierId: signer.values[0],
    };
  }

  private async readSpendingLimit(ruleId: number): Promise<SpendingLimitData | null> {
    if (this.spendingLimitPolicyId === undefined) return null;
    const readAccount = new Account(Keypair.random().publicKey(), '0');
    const tx = new TransactionBuilder(readAccount, {
      fee: BASE_FEE,
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(
        Operation.invokeHostFunction({
          func: xdr.HostFunction.hostFunctionTypeInvokeContract(
            new xdr.InvokeContractArgs({
              contractAddress: Address.fromString(this.spendingLimitPolicyId).toScAddress(),
              functionName: 'get_spending_limit_data',
              args: [
                xdr.ScVal.scvU32(ruleId),
                xdr.ScVal.scvAddress(Address.fromString(this.walletId).toScAddress()),
              ],
            }),
          ),
          auth: [],
        }),
      )
      .setTimeout(30)
      .build();
    const sim = await this.server.simulateTransaction(tx);
    if ('error' in sim && sim.error) return null;
    const retval = 'result' in sim ? sim.result?.retval : undefined;
    if (!retval) return null;
    const native = scValToNative(retval);
    if (
      typeof native !== 'object' ||
      native === null ||
      !('spending_limit' in native) ||
      !('period_ledgers' in native)
    ) {
      return null;
    }
    return native as SpendingLimitData;
  }
}

function toRuleContextType(type: ContextRule['context_type']): RuleContextType {
  switch (type.tag) {
    case 'Default':
      return { tag: 'Default' };
    case 'CallContract':
      return { tag: 'CallContract', contractId: type.values[0] };
    default:
      return { tag: 'Other', originalTag: type.tag, values: [...type.values] };
  }
}

export function toDecodedSigner(signer: Signer): DecodedSigner {
  if (signer.tag === 'External') {
    const [verifierId, publicKey] = signer.values;
    return {
      tag: 'External',
      verifierId,
      publicKey: Array.from(publicKey, (byte) => byte.toString(16).padStart(2, '0')).join(''),
    };
  }
  return { tag: 'Other', originalTag: signer.tag, values: [...signer.values] };
}
