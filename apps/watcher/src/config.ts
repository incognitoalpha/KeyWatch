import { StrKey } from '@stellar/stellar-sdk';

export type WatcherConfig = {
  rpcUrl: string;
  networkPassphrase: string;
  watchedAccounts: string[];
  spendingLimitPolicyId?: string;
  ed25519VerifierId?: string;
  webauthnVerifierId?: string;
  telegramBotToken?: string;
  telegramChatId?: string;
  webBaseUrl: string;
  pollIntervalMs: number;
  stateFile: string;
  startLedger?: number;
};

const DEFAULT_RPC_URL = 'https://soroban-testnet.stellar.org';
const DEFAULT_NETWORK_PASSPHRASE = 'Test SDF Network ; September 2015';
const DEFAULT_WEB_BASE_URL = 'http://localhost:5173';
const DEFAULT_POLL_INTERVAL_MS = 5_000;
const DEFAULT_STATE_FILE = 'data/watcher-state.json';

function optional(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]?.trim();
  return value === undefined || value === '' ? undefined : value;
}

function parsePositiveInt(name: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer, got "${raw}"`);
  }
  return value;
}

export function loadConfig(env: NodeJS.ProcessEnv): WatcherConfig {
  const rawAccounts = env['WATCHED_ACCOUNTS'] ?? '';
  const watchedAccounts = Array.from(
    new Set(
      rawAccounts
        .split(/[\s,]+/)
        .map((account) => account.trim())
        .filter((account) => account.length > 0),
    ),
  );
  if (watchedAccounts.length === 0) {
    throw new Error('WATCHED_ACCOUNTS is empty: add one or more smart account contract IDs');
  }
  for (const account of watchedAccounts) {
    if (!StrKey.isValidContract(account)) {
      throw new Error(`WATCHED_ACCOUNTS contains an invalid contract ID: ${account}`);
    }
  }

  const telegramBotToken = optional(env, 'TELEGRAM_BOT_TOKEN');
  const telegramChatId = optional(env, 'TELEGRAM_CHAT_ID');
  if ((telegramBotToken === undefined) !== (telegramChatId === undefined)) {
    throw new Error('TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID must be set together');
  }

  const startLedgerRaw = optional(env, 'START_LEDGER');
  const startLedger =
    startLedgerRaw === undefined ? undefined : parsePositiveInt('START_LEDGER', startLedgerRaw, 1);

  const spendingLimitPolicyId = optional(env, 'SPENDING_LIMIT_POLICY_ID');
  const ed25519VerifierId = optional(env, 'ED25519_VERIFIER_ID');
  const webauthnVerifierId = optional(env, 'WEBAUTHN_VERIFIER_ID');

  return {
    rpcUrl: optional(env, 'RPC_URL') ?? DEFAULT_RPC_URL,
    networkPassphrase: env['NETWORK_PASSPHRASE']?.trim() || DEFAULT_NETWORK_PASSPHRASE,
    watchedAccounts,
    ...(spendingLimitPolicyId === undefined ? {} : { spendingLimitPolicyId }),
    ...(ed25519VerifierId === undefined ? {} : { ed25519VerifierId }),
    ...(webauthnVerifierId === undefined ? {} : { webauthnVerifierId }),
    ...(telegramBotToken === undefined ? {} : { telegramBotToken }),
    ...(telegramChatId === undefined ? {} : { telegramChatId }),
    webBaseUrl: optional(env, 'WEB_BASE_URL') ?? DEFAULT_WEB_BASE_URL,
    pollIntervalMs: parsePositiveInt(
      'POLL_INTERVAL_MS',
      optional(env, 'POLL_INTERVAL_MS'),
      DEFAULT_POLL_INTERVAL_MS,
    ),
    stateFile: optional(env, 'STATE_FILE') ?? DEFAULT_STATE_FILE,
    ...(startLedger === undefined ? {} : { startLedger }),
  };
}
