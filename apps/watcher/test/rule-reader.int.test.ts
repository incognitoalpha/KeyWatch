import { describe, expect, it } from 'vitest';
import { Address, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { createSpendingLimitParams } from 'smart-account-kit';
import { RuleReader } from '../src/rules.js';
import {
  ED25519_VERIFIER_ID,
  LEDGERS_PER_DAY,
  NETWORK_PASSPHRASE,
  RPC_URL,
  SPENDING_LIMIT_POLICY_ID,
  WEBAUTHN_VERIFIER_ID,
  XLM_SAC,
  deploySmartWallet,
  signSubmitAdmin,
} from './support/testnet.js';

describe('RuleReader integration (testnet)', () => {
  it(
    'IT-2 reads rules and spending-limit changes from chain',
    async () => {
      const { admin, deployer, kit, wallet, walletId } = await deploySmartWallet();

      const installParams = kit.convertPolicyParams(
        'spending_limit',
        createSpendingLimitParams(50_000_000n, LEDGERS_PER_DAY),
      );

      await signSubmitAdmin(
        await wallet.add_context_rule({
          context_type: { tag: 'CallContract', values: [XLM_SAC] },
          name: 'reader-test',
          valid_until: null,
          signers: [admin.signer],
          policies: new Map([[SPENDING_LIMIT_POLICY_ID, installParams]]),
        }),
        { walletId, admin, deployer, ruleIds: [0] },
      );

      const reader = new RuleReader({
        walletId,
        rpcUrl: RPC_URL,
        networkPassphrase: NETWORK_PASSPHRASE,
        spendingLimitPolicyId: SPENDING_LIMIT_POLICY_ID,
        ed25519VerifierId: ED25519_VERIFIER_ID,
        webauthnVerifierId: WEBAUTHN_VERIFIER_ID,
      });

      const rules = await reader.readAll();
      expect(rules).toHaveLength(2);
      const defaultRule = rules.find((rule) => rule.contextType.tag === 'Default');
      const newRule = rules.find((rule) => rule.id === 1);
      expect(defaultRule?.policies).toEqual([]);
      expect(newRule?.contextType).toEqual({ tag: 'CallContract', contractId: XLM_SAC });
      expect(newRule?.policies[0]?.policyAddress).toBe(SPENDING_LIMIT_POLICY_ID);
      expect(newRule?.policies[0]?.spendingLimit?.spendingLimit).toBe(50_000_000n);

      const contextRuleType = xdr.ScSpecTypeDef.scSpecTypeUdt(
        new xdr.ScSpecTypeUdt({ name: 'ContextRule' }),
      );
      const encodedRule = wallet.spec.nativeToScVal(
        (await wallet.get_context_rule({ context_rule_id: 1 })).result,
        contextRuleType,
      );
      await signSubmitAdmin(
        await wallet.execute({
          target: SPENDING_LIMIT_POLICY_ID,
          target_fn: 'set_spending_limit',
          target_args: [
            nativeToScVal(200_000_000n, { type: 'i128' }),
            encodedRule,
            xdr.ScVal.scvAddress(Address.fromString(walletId).toScAddress()),
          ],
        }),
        { walletId, admin, deployer, ruleIds: [0] },
      );

      const after = await reader.readRule(1);
      expect(after?.policies[0]?.spendingLimit?.spendingLimit).toBe(200_000_000n);
    },
    120_000,
  );
});
