import { Keypair } from '@stellar/stellar-sdk';
import { createCallContractContext, createEd25519Signer } from 'smart-account-kit';
import { evaluateRevoke, type RevokeDecision, type RevokeTarget } from '@keywatch/core';
import { TESTNET } from './config';
import { readChainRules, type ChainRules } from './rules';
import { ensureDeployerFunded, type KeyWatchSession } from './wallet';

export const PHISHING_RULE_NAME = 'airdrop-claim';

export type PhishingSimulationResult = {
  txHash: string;
  ruleName: string;
};

/**
 * FR-11 demo attack: add a new policy-free CallContract(XLM) rule for a
 * throwaway rogue Ed25519 key, approved with the owner's passkey. The rogue
 * secret is discarded immediately; the rule exists only to demonstrate the
 * watcher alert and the revoke flow.
 */
export async function simulatePhishingApproval(
  session: KeyWatchSession,
): Promise<PhishingSimulationResult> {
  const rogue = Keypair.random();
  const rogueSigner = createEd25519Signer(
    TESTNET.ed25519VerifierAddress,
    rogue.rawPublicKey(),
  );
  const contextType = createCallContractContext(TESTNET.nativeTokenContract);

  await ensureDeployerFunded(session);
  const tx = await session.kit.rules.add(
    contextType,
    PHISHING_RULE_NAME,
    [rogueSigner],
    new Map(),
  );
  const result = await session.kit.signAndSubmitAdmin(tx, { forceMethod: 'rpc' });
  if (!result.success) {
    throw new Error(`Could not add the simulated phishing rule: ${result.error.message}`);
  }
  return { txHash: result.hash, ruleName: PHISHING_RULE_NAME };
}

export type RevokeOutcome =
  | {
      status: 'blocked';
      decision: RevokeDecision;
      chainState: ChainRules;
    }
  | {
      status: 'submitted';
      decision: RevokeDecision;
      chainState: ChainRules;
      txHash: string;
    };

function describeTarget(target: RevokeTarget): string {
  return target.kind === 'rule'
    ? `rule #${target.ruleId}`
    : `signer #${target.signerId} from rule #${target.ruleId}`;
}

/**
 * FR-9 revoke: always reads fresh chain state first (NFR-4), applies the core
 * lockout guard with the connected passkey's on-chain signer IDs, and only
 * then asks the passkey to sign the revoke transaction.
 */
export async function revokeTarget(
  session: KeyWatchSession,
  target: RevokeTarget,
): Promise<RevokeOutcome> {
  const chainState = await readChainRules(session.kit, session.credentialId);
  const decision = evaluateRevoke({
    rules: chainState.rules,
    currentLedger: chainState.currentLedger,
    target,
    ownerSignerIds: chainState.ownerSignerIds,
  });
  if (!decision.allowed) {
    return { status: 'blocked', decision, chainState };
  }

  await ensureDeployerFunded(session);
  let result;
  if (target.kind === 'rule') {
    const tx = await session.kit.rules.remove(target.ruleId);
    result = await session.kit.signAndSubmitAdmin(tx, { forceMethod: 'rpc' });
  } else {
    const wallet = session.kit.wallet;
    if (!wallet) throw new Error('Connect a wallet before revoking a signer.');
    const tx = await wallet.remove_signer({
      context_rule_id: target.ruleId,
      signer_id: target.signerId,
    });
    result = await session.kit.signAndSubmitAdmin(tx, { forceMethod: 'rpc' });
  }

  if (!result.success) {
    throw new Error(`Could not revoke ${describeTarget(target)}: ${result.error.message}`);
  }
  return { status: 'submitted', decision, chainState, txHash: result.hash };
}
