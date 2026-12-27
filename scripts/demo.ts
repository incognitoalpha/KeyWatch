/**
 * Headless end-to-end demo on Stellar testnet (T3.2).
 *
 * Story: deploy a smart wallet with a two-key policy-free admin rule, fund it,
 * prove one admin key alone is rejected (IT-3), add a rogue unlimited rule for
 * a phishing key, alert via the watcher pipeline, let the rogue key spend
 * (IT-4), revoke the rogue rule with both owner keys, then prove the same rogue
 * key can no longer spend (IT-5).
 *
 * No Telegram, no browser, no secrets needed or printed.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keypair, xdr } from '@stellar/stellar-sdk';
import { Ed25519Signer } from 'smart-account-kit';
import { evaluateRevoke } from '../packages/core/src/index.js';
import { ConsoleNotifier, type Notifier } from '../apps/watcher/src/notifiers.js';
import { RuleReader } from '../apps/watcher/src/rules.js';
import { WatcherStateStore } from '../apps/watcher/src/state.js';
import { KeyWatchWatcher } from '../apps/watcher/src/watcher.js';
import {
  ED25519_VERIFIER_ID,
  NETWORK_PASSPHRASE,
  RPC_URL,
  SPENDING_LIMIT_POLICY_ID,
  WEBAUTHN_VERIFIER_ID,
  XLM_SAC,
  deploySmartWallet,
  explorerContract,
  explorerTx,
  fundSmartWallet,
  readTokenBalance,
  server,
  signSubmitWalletTx,
  transferFromSmartAccount,
} from './lib/headless.js';

const ROGUE_RULE_NAME = 'airdrop-claim';
const FUND_XLM = 10n;
const SPEND_XLM = 1n;
const STROOPS_PER_XLM = 10_000_000n;

class CaptureNotifier implements Notifier {
  readonly name = 'capture';
  readonly messages: string[] = [];

  async send(message: string): Promise<void> {
    this.messages.push(message);
  }
}

function printTx(label: string, txHash: string): void {
  console.log(`\n${label}`);
  console.log(`  tx:       ${txHash}`);
  console.log(`  explorer: ${explorerTx(txHash)}`);
}

function errorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const firstLine = raw.split('\n')[0] ?? raw;
  return firstLine.length > 240 ? `${firstLine.slice(0, 237)}...` : firstLine;
}

async function expectRejected(label: string, action: () => Promise<unknown>): Promise<string> {
  try {
    await action();
  } catch (err) {
    const message = errorMessage(err);
    console.log(`\n${label}: REJECTED as expected`);
    console.log(`  reason: ${message}`);
    return message;
  }
  throw new Error(`${label}: operation was expected to be rejected but it succeeded`);
}

async function waitForAlert(
  watcher: KeyWatchWatcher,
  capture: CaptureNotifier,
  needle: string,
  timeoutMs: number,
): Promise<{ message: string; elapsedMs: number }> {
  const started = Date.now();
  for (;;) {
    await watcher.pollOnce();
    const message = capture.messages.find((candidate) => candidate.includes(needle));
    if (message !== undefined) return { message, elapsedMs: Date.now() - started };
    const elapsed = Date.now() - started;
    if (elapsed >= timeoutMs) {
      throw new Error(`no alert containing "${needle}" within ${timeoutMs} ms (waited ${elapsed} ms)`);
    }
    await new Promise((resolve) => setTimeout(resolve, 1_500));
  }
}

async function main(): Promise<void> {
  console.log('KeyWatch headless demo (Stellar testnet)');

  const owner = Ed25519Signer.fromSecret(Keypair.random().secret(), ED25519_VERIFIER_ID);
  const backup = Ed25519Signer.fromSecret(Keypair.random().secret(), ED25519_VERIFIER_ID);
  const rogue = Ed25519Signer.fromSecret(Keypair.random().secret(), ED25519_VERIFIER_ID);

  // 1. Deploy a wallet whose only admin rule (Default) needs BOTH owner keys.
  const deployed = await deploySmartWallet({ adminSigners: [owner, backup] });
  const { deployer, wallet, walletId } = deployed;
  printTx(`1. Deployed smart wallet ${walletId}`, deployed.deployHash);
  console.log(`  contract: ${explorerContract(walletId)}`);
  console.log(`  default rule #0 is policy-free with 2 owner signers`);

  // 2. Fund the smart wallet with XLM so a rogue key has something to steal.
  const fundHash = await fundSmartWallet({
    deployer,
    walletId,
    amountStroops: FUND_XLM * STROOPS_PER_XLM,
  });
  printTx(`2. Funded wallet with ${FUND_XLM} XLM`, fundHash);

  // 3. IT-3: on the policy-free two-signer admin rule, one signer alone is rejected.
  const rogueRuleArgs = {
    context_type: { tag: 'CallContract' as const, values: [XLM_SAC] as const },
    name: ROGUE_RULE_NAME,
    valid_until: null,
    signers: [rogue.signer],
    policies: new Map<string, xdr.ScVal>(),
  };
  await expectRejected('3. IT-3 one owner key alone adding a rule', async () => {
    const tx = await wallet.add_context_rule(rogueRuleArgs);
    return signSubmitWalletTx(tx, {
      walletId,
      admins: [owner],
      deployer,
      ruleIds: [0],
    });
  });

  // Watcher starts before the attack so it catches the new rule event.
  const latest = await server.getLatestLedger();
  const stateDir = await mkdtemp(join(tmpdir(), 'keywatch-demo-'));
  try {
    const state = new WatcherStateStore(join(stateDir, 'watcher-state.json'));
    const capture = new CaptureNotifier();
    const watcher = new KeyWatchWatcher({
      watchedAccounts: [walletId],
      rpcUrl: RPC_URL,
      networkPassphrase: NETWORK_PASSPHRASE,
      spendingLimitPolicyId: SPENDING_LIMIT_POLICY_ID,
      ed25519VerifierId: ED25519_VERIFIER_ID,
      webauthnVerifierId: WEBAUTHN_VERIFIER_ID,
      webBaseUrl: 'http://localhost:5173',
      state,
      notifiers: [new ConsoleNotifier(), capture],
      server,
      defaultStartLedger: latest.sequence,
      onWarning: (message) => console.warn(`watcher warning: ${message}`),
    });

    // 4. Attack: both owner keys (or a phished approval) add an unlimited rule
    //    for the rogue key. The watcher should alert within 30 seconds.
    const attackTx = await wallet.add_context_rule(rogueRuleArgs);
    const attackHash = await signSubmitWalletTx(attackTx, {
      walletId,
      admins: [owner, backup],
      deployer,
      ruleIds: [0],
    });
    printTx(`4. Attack: added unlimited CallContract(XLM) rule "${ROGUE_RULE_NAME}" for rogue key`, attackHash);

    const { message: alert, elapsedMs } = await waitForAlert(watcher, capture, ROGUE_RULE_NAME, 30_000);
    if (!/CRITICAL: A new key can spend from your wallet, with no limit\./.test(alert)) {
      throw new Error(`unexpected alert text:\n${alert}`);
    }
    if (elapsedMs > 30_000) throw new Error(`alert took ${elapsedMs} ms (> 30 s)`);
    console.log(`\n5. Watcher alert delivered in ${elapsedMs} ms (IT-1/NFR-1)`);

    const reader = new RuleReader({
      walletId,
      rpcUrl: RPC_URL,
      networkPassphrase: NETWORK_PASSPHRASE,
      spendingLimitPolicyId: SPENDING_LIMIT_POLICY_ID,
      ed25519VerifierId: ED25519_VERIFIER_ID,
      webauthnVerifierId: WEBAUTHN_VERIFIER_ID,
    });
    const rules = await reader.readAll();
    const rogueRule = rules.find((rule) => rule.name === ROGUE_RULE_NAME);
    if (!rogueRule) throw new Error(`new rule "${ROGUE_RULE_NAME}" not found on chain`);
    const adminRule = rules.find((rule) => rule.id === 0);
    if (!adminRule) throw new Error('default admin rule #0 not found on chain');

    // Use the T3.1 lockout guard before revoking.
    const currentLedger = (await server.getLatestLedger()).sequence;
    const guard = evaluateRevoke({
      rules,
      currentLedger,
      target: { kind: 'rule', ruleId: rogueRule.id },
      ownerSignerIds: adminRule.signerIds,
    });
    if (!guard.allowed) throw new Error(`revoke guard unexpectedly refused: ${guard.message}`);
    console.log(`\n6. Lockout guard: ${guard.message}`);

    // 6/IT-4: the rogue key can transfer XLM before the revoke.
    const balanceBeforeSpend = await readTokenBalance(XLM_SAC, walletId);
    const spendHash = await transferFromSmartAccount({
      walletId,
      ruleId: rogueRule.id,
      signers: [rogue],
      to: deployer.publicKey(),
      amountStroops: SPEND_XLM * STROOPS_PER_XLM,
      feePayer: deployer,
    });
    const balanceAfterSpend = await readTokenBalance(XLM_SAC, walletId);
    if (balanceBeforeSpend - balanceAfterSpend !== SPEND_XLM * STROOPS_PER_XLM) {
      throw new Error(
        `wallet balance changed by ${balanceBeforeSpend - balanceAfterSpend} stroops, ` +
          `expected ${SPEND_XLM * STROOPS_PER_XLM}`,
      );
    }
    printTx(`7. IT-4 rogue key transferred ${SPEND_XLM} XLM out of the wallet`, spendHash);

    // 7. Revoke the rogue rule with both owner keys.
    const removeTx = await wallet.remove_context_rule({ context_rule_id: rogueRule.id });
    const revokeHash = await signSubmitWalletTx(removeTx, {
      walletId,
      admins: [owner, backup],
      deployer,
      ruleIds: [0],
    });
    printTx(`8. Revoked rogue rule #${rogueRule.id}`, revokeHash);
    const afterRevoke = await reader.readRule(rogueRule.id);
    if (afterRevoke !== null) throw new Error(`rule #${rogueRule.id} still exists after revoke`);

    // 8/IT-5: the same rogue key must now fail.
    await expectRejected('9. IT-5 same rogue key transferring after revoke', () =>
      transferFromSmartAccount({
        walletId,
        ruleId: rogueRule.id,
        signers: [rogue],
        to: deployer.publicKey(),
        amountStroops: SPEND_XLM * STROOPS_PER_XLM,
        feePayer: deployer,
      }),
    );

    console.log('\nDEMO OK');
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('\nDEMO FAILED:', err);
  process.exitCode = 1;
});
