import { TESTNET } from './config';
import {
  connectExistingSession,
  createWalletSession,
  disconnectSession,
  friendlyPasskeyError,
  restoreSession,
  type KeyWatchSession,
} from './wallet';

function byId<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing element #${id}`);
  return element as T;
}

const loadingPanel = byId('loading-panel');
const disconnectedPanel = byId('disconnected-panel');
const connectedPanel = byId('connected-panel');
const createButton = byId<HTMLButtonElement>('create-wallet');
const connectButton = byId<HTMLButtonElement>('connect-wallet');
const disconnectButton = byId<HTMLButtonElement>('disconnect-wallet');
const walletAddress = byId('wallet-address');
const creationTxRow = byId('creation-tx-row');
const creationTxLink = byId<HTMLAnchorElement>('creation-tx-link');
const contractExplorerLink = byId<HTMLAnchorElement>('contract-explorer-link');
const message = byId('message');

let session: KeyWatchSession | null = null;
let busy = false;

function setMessage(text: string, tone: 'error' | 'success' | 'info' = 'info'): void {
  if (!text) {
    message.hidden = true;
    message.textContent = '';
    message.className = 'message';
    return;
  }
  message.hidden = false;
  message.textContent = text;
  message.className = `message ${tone}`;
}

function setBusy(next: boolean, label?: string): void {
  busy = next;
  createButton.disabled = next;
  connectButton.disabled = next;
  disconnectButton.disabled = next;
  if (next && label) setMessage(label, 'info');
}

function render(): void {
  loadingPanel.hidden = true;
  disconnectedPanel.hidden = session !== null;
  connectedPanel.hidden = session === null;
  if (!session) return;
  walletAddress.textContent = session.contractId;
  contractExplorerLink.href = `${TESTNET.explorerBase}/contract/${session.contractId}`;
  if (session.creationTxHash) {
    creationTxRow.hidden = false;
    creationTxLink.textContent = session.creationTxHash;
    creationTxLink.href = `${TESTNET.explorerBase}/tx/${session.creationTxHash}`;
  } else {
    creationTxRow.hidden = true;
  }
}

createButton.addEventListener('click', async () => {
  if (busy) return;
  setBusy(true, 'Creating your passkey and deploying the testnet wallet…');
  try {
    session = await createWalletSession();
    setMessage('Wallet created. Your passkey session is saved in this browser.', 'success');
    render();
  } catch (error) {
    setMessage(friendlyPasskeyError(error), 'error');
  } finally {
    setBusy(false);
    if (!session) render();
  }
});

connectButton.addEventListener('click', async () => {
  if (busy) return;
  setBusy(true, 'Waiting for your passkey…');
  try {
    const connected = await connectExistingSession();
    if (!connected) {
      setMessage('No wallet was connected. Use "Create passkey wallet" to start fresh.', 'info');
      return;
    }
    session = connected;
    setMessage('Connected with your passkey.', 'success');
    render();
  } catch (error) {
    setMessage(friendlyPasskeyError(error), 'error');
  } finally {
    setBusy(false);
    if (!session) render();
  }
});

disconnectButton.addEventListener('click', async () => {
  if (!session || busy) return;
  setBusy(true);
  try {
    await disconnectSession(session);
    session = null;
    setMessage('Disconnected. Your passkey stays saved on this device.', 'info');
    render();
  } catch (error) {
    setMessage(friendlyPasskeyError(error), 'error');
  } finally {
    setBusy(false);
  }
});

async function boot(): Promise<void> {
  try {
    session = await restoreSession();
    if (session) {
      setMessage('Reconnected from your saved passkey session.', 'success');
    }
    render();
  } catch (error) {
    setMessage(`Could not restore the saved session: ${friendlyPasskeyError(error)}`, 'error');
    session = null;
    render();
  }
}

void boot();
