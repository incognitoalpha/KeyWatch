import { existsSync } from 'node:fs';
import { rpc } from '@stellar/stellar-sdk';
import { loadConfig } from './config.js';
import { ConsoleNotifier, TelegramNotifier, type Notifier } from './notifiers.js';
import { WatcherStateStore } from './state.js';
import { KeyWatchWatcher } from './watcher.js';

const FRESH_START_LEDGER_LOOKBACK = 100;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main(): Promise<void> {
  if (existsSync('.env')) process.loadEnvFile('.env');
  const config = loadConfig(process.env);

  const state = new WatcherStateStore(config.stateFile);
  const server = new rpc.Server(config.rpcUrl);

  const notifiers: Notifier[] = [new ConsoleNotifier()];
  if (config.telegramBotToken !== undefined && config.telegramChatId !== undefined) {
    notifiers.push(
      new TelegramNotifier({ botToken: config.telegramBotToken, chatId: config.telegramChatId }),
    );
  } else {
    console.log('Telegram not configured; alerts go to the console only.');
  }

  let startLedger = config.startLedger;
  if (startLedger === undefined) {
    // Fails loudly on a corrupt state file (UT-10).
    const existing = await state.load();
    if (existing === null) {
      const latest = await server.getLatestLedger();
      startLedger = Math.max(1, latest.sequence - FRESH_START_LEDGER_LOOKBACK);
    }
  }

  const watcher = new KeyWatchWatcher({
    watchedAccounts: config.watchedAccounts,
    rpcUrl: config.rpcUrl,
    networkPassphrase: config.networkPassphrase,
    ...(config.spendingLimitPolicyId === undefined
      ? {}
      : { spendingLimitPolicyId: config.spendingLimitPolicyId }),
    ...(config.ed25519VerifierId === undefined
      ? {}
      : { ed25519VerifierId: config.ed25519VerifierId }),
    ...(config.webauthnVerifierId === undefined
      ? {}
      : { webauthnVerifierId: config.webauthnVerifierId }),
    webBaseUrl: config.webBaseUrl,
    state,
    notifiers,
    server,
    ...(startLedger === undefined ? {} : { defaultStartLedger: startLedger }),
    onWarning: (message) => console.warn(`WARNING: ${message}`),
  });

  let stopped = false;
  const stop = () => {
    stopped = true;
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  console.log(
    `KeyWatch watcher started: ${config.watchedAccounts.length} account(s), ` +
      `polling every ${config.pollIntervalMs} ms (state: ${config.stateFile})`,
  );
  while (!stopped) {
    try {
      await watcher.pollOnce();
    } catch (err) {
      console.error(`poll failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!stopped) await sleep(config.pollIntervalMs);
  }
  console.log('KeyWatch watcher stopped.');
}

main().catch((err) => {
  console.error(`KeyWatch watcher failed to start: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
