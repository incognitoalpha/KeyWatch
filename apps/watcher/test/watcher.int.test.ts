import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Keypair, xdr } from '@stellar/stellar-sdk';
import { Ed25519Signer } from 'smart-account-kit';
import type { Notifier } from '../src/notifiers.js';
import { WatcherStateStore } from '../src/state.js';
import { KeyWatchWatcher } from '../src/watcher.js';
import {
  ED25519_VERIFIER_ID,
  NETWORK_PASSPHRASE,
  RPC_URL,
  SPENDING_LIMIT_POLICY_ID,
  WEBAUTHN_VERIFIER_ID,
  XLM_SAC,
  deploySmartWallet,
  server,
  signSubmitAdmin,
  type DeployedWallet,
} from './support/testnet.js';

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempStateStore(): Promise<WatcherStateStore> {
  const dir = await mkdtemp(join(tmpdir(), 'keywatch-int-'));
  dirs.push(dir);
  return new WatcherStateStore(join(dir, 'watcher-state.json'));
}

class MemoryNotifier implements Notifier {
  readonly name = 'memory';
  readonly messages: string[] = [];

  async send(message: string): Promise<void> {
    this.messages.push(message);
  }
}

function createWatcher(
  walletId: string,
  state: WatcherStateStore,
  notifier: MemoryNotifier,
  startLedger: number,
): KeyWatchWatcher {
  return new KeyWatchWatcher({
    watchedAccounts: [walletId],
    rpcUrl: RPC_URL,
    networkPassphrase: NETWORK_PASSPHRASE,
    spendingLimitPolicyId: SPENDING_LIMIT_POLICY_ID,
    ed25519VerifierId: ED25519_VERIFIER_ID,
    webauthnVerifierId: WEBAUTHN_VERIFIER_ID,
    state,
    notifiers: [notifier],
    server,
    defaultStartLedger: startLedger,
  });
}

async function pollUntilAlert(
  watcher: KeyWatchWatcher,
  notifier: MemoryNotifier,
  match: string,
  timeoutMs: number,
): Promise<{ message: string; elapsedMs: number }> {
  const started = Date.now();
  for (;;) {
    await watcher.pollOnce();
    const message = notifier.messages.find((candidate) => candidate.includes(match));
    if (message !== undefined) return { message, elapsedMs: Date.now() - started };
    const elapsed = Date.now() - started;
    if (elapsed >= timeoutMs) {
      throw new Error(`no alert containing "${match}" within ${timeoutMs} ms (polled for ${elapsed} ms)`);
    }
    await new Promise((resolve) => setTimeout(resolve, 1_500));
  }
}

async function addRogueRule(wallet: DeployedWallet, name: string): Promise<string> {
  const rogue = Ed25519Signer.fromSecret(Keypair.random().secret(), ED25519_VERIFIER_ID);
  return signSubmitAdmin(
    await wallet.wallet.add_context_rule({
      context_type: { tag: 'CallContract', values: [XLM_SAC] },
      name,
      valid_until: null,
      signers: [rogue.signer],
      policies: new Map<string, xdr.ScVal>(),
    }),
    { walletId: wallet.walletId, admin: wallet.admin, deployer: wallet.deployer, ruleIds: [0] },
  );
}

describe('KeyWatchWatcher integration (testnet)', () => {
  it(
    'IT-1: adding a rogue rule produces a decoded CRITICAL alert within 30 s',
    async () => {
      const deployed = await deploySmartWallet();
      const latest = await server.getLatestLedger();
      const state = await tempStateStore();
      const notifier = new MemoryNotifier();
      const watcher = createWatcher(deployed.walletId, state, notifier, latest.sequence);

      await addRogueRule(deployed, 'phishing-rule');

      const { message, elapsedMs } = await pollUntilAlert(
        watcher,
        notifier,
        'phishing-rule',
        30_000,
      );
      expect(elapsedMs).toBeLessThanOrEqual(30_000);
      expect(message).toMatch(/CRITICAL: A new key can spend from your wallet, with no limit\./);
      expect(message).toContain('phishing-rule');
      expect(message).toContain(deployed.walletId.slice(0, 4));
      expect(message).toContain('https://stellar.expert/explorer/testnet/tx/');

      // The same events polled again must not alert twice.
      const alertCount = notifier.messages.length;
      await watcher.pollOnce();
      expect(notifier.messages).toHaveLength(alertCount);
    },
    120_000,
  );

  it(
    'IT-6: watcher stopped during a change still alerts after restart',
    async () => {
      const deployed = await deploySmartWallet();
      const latest = await server.getLatestLedger();
      const state = await tempStateStore();
      const notifier = new MemoryNotifier();

      // First watcher run: catches rule A and persists cursor + seen event IDs.
      const first = createWatcher(deployed.walletId, state, notifier, latest.sequence);
      await addRogueRule(deployed, 'rule-a');
      const firstAlert = await pollUntilAlert(first, notifier, 'rule-a', 30_000);
      expect(firstAlert.message).toMatch(/CRITICAL/);
      expect(firstAlert.message).toContain('rule-a');
      const saved = await state.load();
      expect(saved?.cursors?.[0]).toBeTruthy();
      expect(saved?.seenEventIds.length).toBeGreaterThan(0);

      // Watcher is stopped here: no polling while rule B is added.
      notifier.messages.length = 0;
      await addRogueRule(deployed, 'rule-b');

      // Restart with a fresh watcher instance and the same state file.
      const restarted = createWatcher(deployed.walletId, state, notifier, latest.sequence);
      const { message, elapsedMs } = await pollUntilAlert(
        restarted,
        notifier,
        'rule-b',
        30_000,
      );
      expect(elapsedMs).toBeLessThanOrEqual(30_000);
      expect(message).toMatch(/CRITICAL: A new key can spend from your wallet, with no limit\./);
      expect(message).toContain('rule-b');
      // The alert for rule-a (already delivered before the restart) must not repeat.
      expect(notifier.messages.some((candidate) => candidate.includes('rule-a'))).toBe(false);
      expect(notifier.messages.filter((candidate) => candidate.includes('rule-b'))).toHaveLength(1);
    },
    120_000,
  );
});
