import { rpc } from '@stellar/stellar-sdk';
import {
  classifyEvent,
  decodeEvents,
  formatAlert,
  isPolicyEventForWallet,
  type ClassifyContext,
  type DecodedEvent,
  type RawChainEvent,
  type RuleDetails,
} from '@keywatch/core';
import { AlertDispatcher, type Notifier } from './notifiers.js';
import { EventPoller, type EventsFetcher, type PollResult } from './poller.js';
import { createRpcEventsFetcher } from './rpc.js';
import { RuleReader } from './rules.js';
import type { WatcherStateStore } from './state.js';

export interface RuleDetailsReader {
  readAll(): Promise<RuleDetails[]>;
  readRule(id: number): Promise<RuleDetails | null>;
}

export type WatcherOptions = {
  watchedAccounts: readonly string[];
  rpcUrl: string;
  networkPassphrase: string;
  spendingLimitPolicyId?: string;
  ed25519VerifierId?: string;
  webauthnVerifierId?: string;
  state: WatcherStateStore;
  notifiers: Notifier[];
  defaultStartLedger?: number;
  pageSize?: number;
  webBaseUrl?: string;
  explorerBaseUrl?: string;
  server?: rpc.Server;
  fetchEvents?: EventsFetcher;
  createRuleReader?: (walletId: string) => RuleDetailsReader;
  onWarning?: (message: string) => void;
};

/**
 * Full watcher pipeline: poll Soroban events, decode, filter to watched wallets,
 * read current rule state from chain (FR-4), classify (FR-5), format and dispatch
 * alerts to every configured notifier (FR-6). Unrecognised events become WARNING
 * alerts instead of being dropped (FR-7).
 */
export class KeyWatchWatcher {
  private readonly options: WatcherOptions;
  private readonly watched: Set<string>;
  private readonly policyContracts: Set<string>;
  private readonly state: WatcherStateStore;
  private readonly dispatcher: AlertDispatcher;
  private readonly poller: EventPoller;
  private readonly createRuleReader: (walletId: string) => RuleDetailsReader;

  constructor(options: WatcherOptions) {
    this.options = options;
    this.watched = new Set(options.watchedAccounts);
    this.state = options.state;
    this.dispatcher = new AlertDispatcher({ notifiers: options.notifiers, state: options.state });
    this.policyContracts = new Set(
      options.spendingLimitPolicyId === undefined ? [] : [options.spendingLimitPolicyId],
    );

    const contracts = Array.from(new Set([...options.watchedAccounts, ...this.policyContracts]));
    const fetchEvents =
      options.fetchEvents ??
      createRpcEventsFetcher(options.server ?? new rpc.Server(options.rpcUrl));
    this.createRuleReader =
      options.createRuleReader ??
      ((walletId) =>
        new RuleReader({
          walletId,
          rpcUrl: options.rpcUrl,
          networkPassphrase: options.networkPassphrase,
          ...(options.spendingLimitPolicyId === undefined
            ? {}
            : { spendingLimitPolicyId: options.spendingLimitPolicyId }),
          ...(options.ed25519VerifierId === undefined
            ? {}
            : { ed25519VerifierId: options.ed25519VerifierId }),
          ...(options.webauthnVerifierId === undefined
            ? {}
            : { webauthnVerifierId: options.webauthnVerifierId }),
        }));

    this.poller = new EventPoller({
      contracts,
      fetchEvents,
      state: options.state,
      onEvents: (events) => this.handleEvents(events),
      ...(options.defaultStartLedger === undefined
        ? {}
        : { defaultStartLedger: options.defaultStartLedger }),
      ...(options.pageSize === undefined ? {} : { pageSize: options.pageSize }),
      ...(options.onWarning === undefined ? {} : { onWarning: options.onWarning }),
    });
  }

  async pollOnce(): Promise<PollResult> {
    return this.poller.pollOnce();
  }

  private async handleEvents(rawEvents: RawChainEvent[]): Promise<void> {
    const relevant = decodeEvents(rawEvents).filter((event) => this.isRelevant(event));
    if (relevant.length === 0) return;

    const readers = new Map<string, RuleDetailsReader>();
    const rulesCache = new Map<string, RuleDetails[] | undefined>();
    const removedInTx = new Set<string>();
    for (const event of relevant) {
      if (event.kind === 'rule_removed' && event.contractId !== null) {
        removedInTx.add(`${event.txHash}:${event.contractId}:${event.ruleId}`);
      }
    }

    const stored = await this.state.load();
    const knownLimits = new Map<string, string>(Object.entries(stored?.knownLimits ?? {}));

    for (const event of relevant) {
      const wallet = walletOf(event);
      const ruleId = ruleIdOf(event);
      const watchedWallet = wallet !== null && this.watched.has(wallet) ? wallet : null;

      let rules: RuleDetails[] | undefined;
      if (watchedWallet !== null && ruleId !== null) {
        rules = await this.readAccountRules(watchedWallet, readers, rulesCache);
      }
      let rule: RuleDetails | null | undefined;
      if (rules !== undefined && ruleId !== null) {
        rule = rules.find((candidate) => candidate.id === ruleId) ?? null;
      }

      const limitKey =
        watchedWallet !== null && ruleId !== null ? `${watchedWallet}:${ruleId}` : null;
      let previousSpendingLimit: bigint | undefined;
      if (event.kind === 'spending_limit_changed' && limitKey !== null) {
        const previous = knownLimits.get(limitKey);
        if (previous !== undefined) previousSpendingLimit = BigInt(previous);
      }

      const ctx: ClassifyContext = {
        ...(rule === undefined ? {} : { rule }),
        ...(rules === undefined ? {} : { accountRules: rules }),
        ...(this.options.spendingLimitPolicyId === undefined
          ? {}
          : { spendingLimitPolicyId: this.options.spendingLimitPolicyId }),
        ...(previousSpendingLimit === undefined ? {} : { previousSpendingLimit }),
        ...(watchedWallet !== null &&
        ruleId !== null &&
        removedInTx.has(`${event.txHash}:${watchedWallet}:${ruleId}`)
          ? { ruleRemoved: true }
          : {}),
      };

      const classification = classifyEvent(event, ctx);

      let limitUpdate: { key: string; value: string | null } | undefined;
      if (limitKey !== null) {
        if (event.kind === 'spending_limit_installed' || event.kind === 'spending_limit_changed') {
          const value = event.spendingLimit.toString();
          knownLimits.set(limitKey, value);
          limitUpdate = { key: limitKey, value };
        } else if (event.kind === 'spending_limit_uninstalled' || event.kind === 'rule_removed') {
          knownLimits.delete(limitKey);
          limitUpdate = { key: limitKey, value: null };
        }
      }

      if (classification.notify) {
        const message = formatAlert(event, classification, {
          ...(rule === undefined ? {} : { rule }),
          ...(this.options.webBaseUrl === undefined ? {} : { webBaseUrl: this.options.webBaseUrl }),
          ...(this.options.explorerBaseUrl === undefined
            ? {}
            : { explorerBaseUrl: this.options.explorerBaseUrl }),
        });
        await this.dispatcher.dispatch([{ eventId: event.eventId, message }]);
      }

      if (limitUpdate !== undefined) {
        await this.state.update((current) => {
          const nextLimits = { ...(current.knownLimits ?? {}) };
          if (limitUpdate.value === null) delete nextLimits[limitUpdate.key];
          else nextLimits[limitUpdate.key] = limitUpdate.value;
          const next = { ...current };
          if (Object.keys(nextLimits).length === 0) delete next.knownLimits;
          else next.knownLimits = nextLimits;
          return next;
        });
      }
    }
  }

  private isRelevant(event: DecodedEvent): boolean {
    if (isPolicyKind(event)) {
      return isPolicyEventForWallet(event, this.watched);
    }
    if (event.contractId !== null && this.watched.has(event.contractId)) return true;
    if (event.contractId !== null && this.policyContracts.has(event.contractId)) {
      return event.kind === 'unknown';
    }
    // Unattributable or unknown events are never dropped silently (FR-7).
    return event.kind === 'unknown';
  }

  private async readAccountRules(
    wallet: string,
    readers: Map<string, RuleDetailsReader>,
    cache: Map<string, RuleDetails[] | undefined>,
  ): Promise<RuleDetails[] | undefined> {
    if (cache.has(wallet)) return cache.get(wallet);
    try {
      let reader = readers.get(wallet);
      if (reader === undefined) {
        reader = this.createRuleReader(wallet);
        readers.set(wallet, reader);
      }
      const rules = await reader.readAll();
      cache.set(wallet, rules);
      return rules;
    } catch (err) {
      cache.set(wallet, undefined);
      const message = err instanceof Error ? err.message : String(err);
      this.options.onWarning?.(`Failed to read rules for ${wallet}: ${message}`);
      return undefined;
    }
  }
}

function isPolicyKind(event: DecodedEvent): boolean {
  return (
    event.kind === 'spending_limit_installed' ||
    event.kind === 'spending_limit_changed' ||
    event.kind === 'spending_limit_uninstalled' ||
    event.kind === 'spending_limit_enforced'
  );
}

function walletOf(event: DecodedEvent): string | null {
  if (isPolicyKind(event) && 'wallet' in event) return event.wallet;
  return event.contractId;
}

function ruleIdOf(event: DecodedEvent): number | null {
  switch (event.kind) {
    case 'rule_added':
    case 'rule_removed':
    case 'rule_meta_updated':
    case 'signer_added':
    case 'signer_removed':
    case 'policy_added':
    case 'policy_removed':
    case 'spending_limit_installed':
    case 'spending_limit_changed':
    case 'spending_limit_uninstalled':
    case 'spending_limit_enforced':
      return event.ruleId;
    default:
      return null;
  }
}
