import { describe, expect, it } from 'vitest';
import { Keypair, xdr } from '@stellar/stellar-sdk';
import { Ed25519Signer } from 'smart-account-kit';
import {
  ED25519_VERIFIER_ID,
  XLM_SAC,
  deploySmartWallet,
  fundSmartWallet,
  readTokenBalance,
  signSubmitWalletTx,
  transferFromSmartAccount,
} from './support/testnet.js';

const STROOPS_PER_XLM = 10_000_000n;
const ROGUE_RULE_NAME = 'airdrop-claim';

describe('Revoke integration (testnet)', () => {
  it(
    'IT-3, IT-4, IT-5: one signer rejected, rogue spends before revoke, fails after',
    async () => {
      const owner = Ed25519Signer.fromSecret(Keypair.random().secret(), ED25519_VERIFIER_ID);
      const backup = Ed25519Signer.fromSecret(Keypair.random().secret(), ED25519_VERIFIER_ID);
      const rogue = Ed25519Signer.fromSecret(Keypair.random().secret(), ED25519_VERIFIER_ID);
      const { deployer, wallet, walletId } = await deploySmartWallet({
        adminSigners: [owner, backup],
      });
      await fundSmartWallet({ deployer, walletId, amountStroops: 10n * STROOPS_PER_XLM });

      const rogueRuleArgs = {
        context_type: { tag: 'CallContract' as const, values: [XLM_SAC] as const },
        name: ROGUE_RULE_NAME,
        valid_until: null,
        signers: [rogue.signer],
        policies: new Map<string, xdr.ScVal>(),
      };

      // IT-3: policy-free two-signer admin rule rejects one signer alone.
      const oneSignerTx = await wallet.add_context_rule(rogueRuleArgs);
      await expect(
        signSubmitWalletTx(oneSignerTx, {
          walletId,
          admins: [owner],
          deployer,
          ruleIds: [0],
        }),
      ).rejects.toThrow();

      // Both owner keys can add the rogue rule.
      const addTx = await wallet.add_context_rule(rogueRuleArgs);
      await signSubmitWalletTx(addTx, {
        walletId,
        admins: [owner, backup],
        deployer,
        ruleIds: [0],
      });
      const ruleCount = Number((await wallet.get_context_rules_count()).result);
      const rogueRuleId = ruleCount - 1;
      expect(rogueRuleId).toBeGreaterThan(0);

      // IT-4: rogue key can transfer before revoke.
      const balanceBefore = await readTokenBalance(XLM_SAC, walletId);
      await transferFromSmartAccount({
        walletId,
        ruleId: rogueRuleId,
        signers: [rogue],
        to: deployer.publicKey(),
        amountStroops: STROOPS_PER_XLM,
        feePayer: deployer,
      });
      const balanceAfter = await readTokenBalance(XLM_SAC, walletId);
      expect(balanceBefore - balanceAfter).toBe(STROOPS_PER_XLM);

      // Revoke the rogue rule with both owner keys.
      const removeTx = await wallet.remove_context_rule({ context_rule_id: rogueRuleId });
      await signSubmitWalletTx(removeTx, {
        walletId,
        admins: [owner, backup],
        deployer,
        ruleIds: [0],
      });
      const countAfterRevoke = Number((await wallet.get_context_rules_count()).result);
      expect(countAfterRevoke).toBe(ruleCount - 1);

      // IT-5: same rogue key fails after revoke.
      await expect(
        transferFromSmartAccount({
          walletId,
          ruleId: rogueRuleId,
          signers: [rogue],
          to: deployer.publicKey(),
          amountStroops: STROOPS_PER_XLM,
          feePayer: deployer,
        }),
      ).rejects.toThrow();
    },
    120_000,
  );
});
