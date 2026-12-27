import { Keypair, rpc } from '@stellar/stellar-sdk';
import { IndexedDBStorage, SmartAccountKit } from 'smart-account-kit';
import { TESTNET } from './config';

const storage = new IndexedDBStorage('keywatch-web');
const rpcServer = new rpc.Server(TESTNET.rpcUrl);

export interface KeyWatchSession {
  kit: SmartAccountKit;
  contractId: string;
  credentialId: string;
  /** Ephemeral testnet fee payer for this page session. */
  deployer: Keypair;
  deployerFunded: boolean;
  creationTxHash?: string;
}

function createKit(deployer: Keypair): SmartAccountKit {
  return new SmartAccountKit({
    rpcUrl: TESTNET.rpcUrl,
    networkPassphrase: TESTNET.networkPassphrase,
    accountWasmHash: TESTNET.accountWasmHash,
    webauthnVerifierAddress: TESTNET.webauthnVerifierAddress,
    storage,
    rpName: 'KeyWatch',
    deployerSecret: deployer.secret(),
  });
}

async function waitForAccount(publicKey: string): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    try {
      await rpcServer.getAccount(publicKey);
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error('The testnet fee payer was funded but is not visible from RPC yet.');
}

export async function ensureDeployerFunded(session: KeyWatchSession): Promise<void> {
  if (session.deployerFunded) return;
  const address = session.deployer.publicKey();
  let exists = true;
  try {
    await rpcServer.getAccount(address);
  } catch {
    exists = false;
  }
  if (!exists) {
    const response = await fetch(`https://friendbot.stellar.org?addr=${encodeURIComponent(address)}`);
    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(`Testnet Friendbot funding failed (${response.status}). ${body}`.trim());
    }
    await waitForAccount(address);
  }
  session.deployerFunded = true;
}

/** Restore a previously created wallet session from IndexedDB. No prompt. */
export async function restoreSession(): Promise<KeyWatchSession | null> {
  const deployer = Keypair.random();
  const kit = createKit(deployer);
  const restored = await kit.connectWallet();
  if (!restored) return null;
  const credential = await storage.get(restored.credentialId);
  return {
    kit,
    deployer,
    deployerFunded: false,
    contractId: restored.contractId,
    credentialId: restored.credentialId,
    creationTxHash: credential?.creationTransactionHash,
  };
}

/** Create a new passkey smart wallet on testnet and connect to it. */
export async function createWalletSession(): Promise<KeyWatchSession> {
  const deployer = Keypair.random();
  const session: KeyWatchSession = {
    kit: createKit(deployer),
    contractId: '',
    credentialId: '',
    deployer,
    deployerFunded: false,
  };
  await ensureDeployerFunded(session);
  const result = await session.kit.createWallet('KeyWatch', `keywatch-${Date.now()}`, {
    nickname: 'KeyWatch passkey',
    autoSubmit: true,
    forceMethod: 'rpc',
  });
  if (!result.submitResult?.success) {
    throw new Error(result.submitResult?.error.message ?? 'Wallet deployment did not complete.');
  }
  session.contractId = result.contractId;
  session.credentialId = result.credentialId;
  session.creationTxHash = result.submitResult.hash;
  return session;
}

/** Connect to an existing passkey wallet by prompting for a passkey. */
export async function connectExistingSession(): Promise<KeyWatchSession | null> {
  const deployer = Keypair.random();
  const kit = createKit(deployer);
  const result = await kit.connectWallet({ prompt: true });
  if (!result) return null;
  const credential = await storage.get(result.credentialId);
  return {
    kit,
    deployer,
    deployerFunded: false,
    contractId: result.contractId,
    credentialId: result.credentialId,
    creationTxHash: credential?.creationTransactionHash,
  };
}

export async function disconnectSession(session: KeyWatchSession): Promise<void> {
  await session.kit.disconnect();
}

/**
 * Turn passkey/WebAuthn cancellations into a clear, non-technical message.
 * Returns null for errors that should be shown as-is.
 */
export function friendlyPasskeyError(error: unknown): string {
  if (error instanceof DOMException) {
    if (error.name === 'NotAllowedError' || error.name === 'AbortError') {
      return 'Passkey prompt was cancelled or timed out. Nothing was changed.';
    }
  }
  if (error instanceof Error) {
    if (/not allowed|abort|cancel/i.test(`${error.name} ${error.message}`)) {
      return 'Passkey prompt was cancelled or timed out. Nothing was changed.';
    }
    return error.message;
  }
  return String(error);
}
