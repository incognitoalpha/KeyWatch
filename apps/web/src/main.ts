import type { RevokeTarget, RuleDetails } from '@keywatch/core';
import { simulatePhishingApproval, revokeTarget } from './admin';
import { TESTNET } from './config';
import {
  describeRuleRisk,
  formatExpiry,
  formatPolicy,
  formatRuleName,
  formatScope,
  formatSigner,
  formatSignersSummary,
  WEB_VIEW_CONFIG,
} from './rule-view';
import { readChainRules, type ChainRules } from './rules';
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
const demoPanel = byId('demo-panel');
const rulesSection = byId('rules-section');
const createButton = byId<HTMLButtonElement>('create-wallet');
const connectButton = byId<HTMLButtonElement>('connect-wallet');
const disconnectButton = byId<HTMLButtonElement>('disconnect-wallet');
const refreshRulesButton = byId<HTMLButtonElement>('refresh-rules');
const simulatePhishingButton = byId<HTMLButtonElement>('simulate-phishing');
const walletAddress = byId('wallet-address');
const creationTxRow = byId('creation-tx-row');
const creationTxLink = byId<HTMLAnchorElement>('creation-tx-link');
const contractExplorerLink = byId<HTMLAnchorElement>('contract-explorer-link');
const rulesStatus = byId('rules-status');
const rulesList = byId('rules-list');
const message = byId('message');

const urlParams = new URLSearchParams(window.location.search);
const linkedAccount = urlParams.get('account');
const linkedRuleParam = urlParams.get('rule');
const linkedRuleId =
  linkedRuleParam !== null && /^\d+$/.test(linkedRuleParam) ? Number(linkedRuleParam) : null;

let session: KeyWatchSession | null = null;
let rules: ChainRules | null = null;
let rulesError: string | null = null;
let rulesLoading = false;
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

function syncControls(): void {
  createButton.disabled = busy;
  connectButton.disabled = busy;
  disconnectButton.disabled = busy || session === null;
  simulatePhishingButton.disabled = busy || session === null;
  refreshRulesButton.disabled = busy || rulesLoading || session === null;
  for (const button of rulesList.querySelectorAll<HTMLButtonElement>(
    'button[data-revoke-kind]',
  )) {
    button.disabled = busy || rulesLoading;
  }
}

function setBusy(next: boolean, label?: string): void {
  busy = next;
  syncControls();
  if (next && label) setMessage(label, 'info');
}

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function makeRevokeButton(
  kind: 'rule' | 'signer',
  ruleId: number,
  signerId: number | undefined,
  text: string,
  ariaLabel: string,
): HTMLButtonElement {
  const button = element('button', kind === 'rule' ? 'danger' : 'danger mini', text);
  button.type = 'button';
  button.dataset.revokeKind = kind;
  button.dataset.ruleId = String(ruleId);
  if (signerId !== undefined) button.dataset.signerId = String(signerId);
  button.setAttribute('aria-label', ariaLabel);
  button.disabled = busy || rulesLoading;
  return button;
}

function renderRuleCard(
  rule: RuleDetails,
  walletId: string,
  currentLedger: number,
  isLinkedTarget: boolean,
): HTMLElement {
  const risk = describeRuleRisk(rule, {
    walletId,
    currentLedger,
    spendingLimitPolicyAddress: WEB_VIEW_CONFIG.spendingLimitPolicyAddress,
  });

  const card = element(
    'article',
    `rule-card severity-${risk.severity.toLowerCase()}${isLinkedTarget ? ' target-rule' : ''}`,
  );
  const top = element('div', 'rule-top');
  top.append(element('span', 'severity-badge', `${risk.severity} · ${risk.label}`));
  top.append(element('h3', 'rule-title', `Rule #${rule.id} · ${formatRuleName(rule.name)}`));
  if (isLinkedTarget) {
    top.append(element('span', 'linked-badge', 'LINKED FROM ALERT'));
  }
  card.append(top);
  card.append(element('p', 'rule-risk-detail', risk.detail));

  const facts = element('dl', 'rule-facts');
  const addFact = (label: string, value: string): void => {
    const row = element('div');
    row.append(element('dt', undefined, label));
    row.append(element('dd', undefined, value));
    facts.append(row);
  };
  addFact('Scope', formatScope(rule.contextType, WEB_VIEW_CONFIG.nativeTokenContract));
  addFact('Expires', formatExpiry(rule.validUntil, currentLedger));
  card.append(facts);

  const signerBlock = element('div', 'rule-block');
  const signerCount = rule.signers?.length ?? rule.signerIds.length;
  signerBlock.append(element('h4', undefined, `Signers (${signerCount})`));
  signerBlock.append(element('p', 'rule-note', formatSignersSummary(rule)));
  const signerList = element('ul', 'rule-list');
  if (rule.signers && rule.signers.length > 0) {
    for (const signer of rule.signers) {
      const item = element('li');
      item.append(element('span', undefined, `#${signer.signerId} · ${formatSigner(signer)}`));
      item.append(
        makeRevokeButton(
          'signer',
          rule.id,
          signer.signerId,
          'Revoke signer',
          `Revoke signer #${signer.signerId} from rule #${rule.id}`,
        ),
      );
      signerList.append(item);
    }
  } else {
    for (const signerId of rule.signerIds) {
      const item = element('li');
      item.append(element('span', undefined, `#${signerId} · signer details unavailable`));
      item.append(
        makeRevokeButton(
          'signer',
          rule.id,
          signerId,
          'Revoke signer',
          `Revoke signer #${signerId} from rule #${rule.id}`,
        ),
      );
      signerList.append(item);
    }
  }
  if (signerList.childElementCount === 0) {
    signerList.append(element('li', undefined, 'No signers listed'));
  }
  signerBlock.append(signerList);
  card.append(signerBlock);

  const policyBlock = element('div', 'rule-block');
  policyBlock.append(element('h4', undefined, `Policies (${rule.policies.length})`));
  const policyList = element('ul', 'rule-list');
  if (rule.policies.length === 0) {
    policyList.append(element('li', undefined, 'No policies — every signer above must approve.'));
  } else {
    for (const policy of rule.policies) {
      policyList.append(
        element('li', undefined, formatPolicy(policy, WEB_VIEW_CONFIG.spendingLimitPolicyAddress)),
      );
    }
  }
  policyBlock.append(policyList);
  card.append(policyBlock);

  const actions = element('div', 'rule-actions');
  actions.append(
    makeRevokeButton(
      'rule',
      rule.id,
      undefined,
      `Revoke rule #${rule.id}`,
      `Revoke rule #${rule.id}`,
    ),
  );
  card.append(actions);

  return card;
}

function renderRules(): void {
  rulesSection.hidden = session === null;
  if (!session) {
    rulesList.replaceChildren();
    syncControls();
    return;
  }

  if (rulesLoading) {
    rulesStatus.textContent = 'Reading every rule from the smart-account contract…';
    rulesList.replaceChildren(element('p', 'muted', 'Loading rules from chain…'));
    syncControls();
    return;
  }
  if (rulesError) {
    rulesStatus.textContent = 'Could not read the current chain state.';
    const errorBox = element('div', 'message error', rulesError);
    rulesList.replaceChildren(errorBox);
    syncControls();
    return;
  }
  if (!rules) {
    rulesStatus.textContent = '';
    rulesList.replaceChildren();
    syncControls();
    return;
  }

  const ruleWord = rules.rules.length === 1 ? 'rule' : 'rules';
  rulesStatus.textContent = `${rules.rules.length} ${ruleWord} · chain state at ledger ${rules.currentLedger}`;
  if (rules.rules.length === 0) {
    rulesList.replaceChildren(element('p', 'muted', 'No context rules were found on this wallet.'));
    syncControls();
    return;
  }
  const active = session;
  const linkedMatchesWallet = linkedAccount === null || linkedAccount === active.contractId;
  rulesList.replaceChildren(
    ...rules.rules.map((rule) =>
      renderRuleCard(
        rule,
        active.contractId,
        rules!.currentLedger,
        linkedMatchesWallet && linkedRuleId === rule.id,
      ),
    ),
  );
  syncControls();
}

async function loadRules(): Promise<void> {
  const active = session;
  if (!active || rulesLoading) return;
  rulesLoading = true;
  rulesError = null;
  renderRules();
  try {
    const result = await readChainRules(active.kit, active.credentialId);
    if (session !== active) return;
    rules = result;
  } catch (error) {
    if (session !== active) return;
    rules = null;
    rulesError = error instanceof Error ? error.message : String(error);
  } finally {
    if (session === active) {
      rulesLoading = false;
      renderRules();
    }
  }
}

function render(): void {
  loadingPanel.hidden = true;
  disconnectedPanel.hidden = session !== null;
  connectedPanel.hidden = session === null;
  demoPanel.hidden = session === null;
  if (session) {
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
  renderRules();
}

function showSession(next: KeyWatchSession | null): void {
  session = next;
  rules = null;
  rulesError = null;
  rulesLoading = false;
  render();
  if (next) void loadRules();
}

async function handleRevoke(
  active: KeyWatchSession,
  target: RevokeTarget,
  label: string,
): Promise<void> {
  if (busy) return;
  setBusy(true, `Checking chain state before revoking ${label}…`);
  try {
    const outcome = await revokeTarget(active, target);
    if (session !== active) return;
    if (outcome.status === 'blocked') {
      setMessage(outcome.decision.message, 'error');
      await loadRules();
      return;
    }
    setMessage(`Revoked ${label}. Transaction: ${outcome.txHash}`, 'success');
    await loadRules();
  } catch (error) {
    if (session === active) {
      setMessage(friendlyPasskeyError(error), 'error');
      await loadRules();
    }
  } finally {
    setBusy(false);
  }
}

rulesList.addEventListener('click', (event) => {
  const targetElement = event.target;
  if (!(targetElement instanceof HTMLElement)) return;
  const button = targetElement.closest<HTMLButtonElement>('button[data-revoke-kind]');
  if (!button || button.disabled || busy) return;
  const active = session;
  if (!active) return;
  const kind = button.dataset.revokeKind;
  const ruleId = Number(button.dataset.ruleId);
  if (!Number.isInteger(ruleId)) return;
  let target: RevokeTarget;
  let label: string;
  if (kind === 'signer') {
    const signerId = Number(button.dataset.signerId);
    if (!Number.isInteger(signerId)) return;
    target = { kind: 'signer', ruleId, signerId };
    label = `signer #${signerId} from rule #${ruleId}`;
  } else if (kind === 'rule') {
    target = { kind: 'rule', ruleId };
    label = `rule #${ruleId}`;
  } else {
    return;
  }
  void handleRevoke(active, target, label);
});

simulatePhishingButton.addEventListener('click', async () => {
  const active = session;
  if (!active || busy) return;
  setBusy(true, 'Waiting for your passkey to approve the simulated phishing rule…');
  try {
    const result = await simulatePhishingApproval(active);
    if (session !== active) return;
    setMessage(
      `Phishing approval simulated: added a rogue rule "${result.ruleName}" with no spending limit. ` +
        `Transaction: ${result.txHash}`,
      'success',
    );
    await loadRules();
  } catch (error) {
    if (session === active) {
      setMessage(friendlyPasskeyError(error), 'error');
      await loadRules();
    }
  } finally {
    setBusy(false);
  }
});

createButton.addEventListener('click', async () => {
  if (busy) return;
  setBusy(true, 'Creating your passkey and deploying the testnet wallet…');
  try {
    const created = await createWalletSession();
    setMessage('Wallet created. Your passkey session is saved in this browser.', 'success');
    showSession(created);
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
    setMessage('Connected with your passkey.', 'success');
    showSession(connected);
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
    showSession(null);
    setMessage('Disconnected. Your passkey stays saved on this device.', 'info');
  } catch (error) {
    setMessage(friendlyPasskeyError(error), 'error');
  } finally {
    setBusy(false);
  }
});

refreshRulesButton.addEventListener('click', () => {
  void loadRules();
});

async function boot(): Promise<void> {
  try {
    const restored = await restoreSession();
    if (restored) {
      if (linkedAccount !== null && linkedAccount !== restored.contractId) {
        setMessage(
          `This alert link is for wallet ${linkedAccount}. It is not the wallet connected in this browser.`,
          'info',
        );
      } else {
        setMessage('Reconnected from your saved passkey session.', 'success');
      }
    } else if (linkedAccount !== null) {
      setMessage(
        `This alert link is for wallet ${linkedAccount}. Connect that wallet's passkey on this device to review and revoke it.`,
        'info',
      );
    }
    showSession(restored);
  } catch (error) {
    setMessage(`Could not restore the saved session: ${friendlyPasskeyError(error)}`, 'error');
    showSession(null);
  }
}

void boot();
