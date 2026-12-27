import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AlertDispatcher,
  ConsoleNotifier,
  TelegramNotifier,
  type Notifier,
} from '../src/notifiers.js';
import { WatcherStateStore } from '../src/state.js';

const dirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempStateStore(): Promise<WatcherStateStore> {
  const dir = await mkdtemp(join(tmpdir(), 'keywatch-notifiers-'));
  dirs.push(dir);
  return new WatcherStateStore(join(dir, 'watcher-state.json'));
}

class MemoryNotifier implements Notifier {
  readonly messages: string[] = [];
  fail = false;
  attempts = 0;
  constructor(readonly name: string) {}

  async send(message: string): Promise<void> {
    this.attempts += 1;
    if (this.fail) throw new Error(`${this.name} unavailable`);
    this.messages.push(message);
  }
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('ConsoleNotifier', () => {
  it('prints the alert message to the console', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await new ConsoleNotifier().send('hello alert');
    expect(log).toHaveBeenCalledWith('hello alert');
  });
});

describe('TelegramNotifier', () => {
  it('sends plain text without parse_mode and retries transient failures', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), ...(init === undefined ? {} : { init }) });
      if (calls.length === 1) return jsonResponse(502, { ok: false, description: 'bad gateway' });
      return jsonResponse(200, { ok: true, result: {} });
    }) as typeof fetch;
    const notifier = new TelegramNotifier({
      botToken: 'TEST_TOKEN',
      chatId: '12345',
      fetchImpl,
      maxAttempts: 3,
      retryDelayMs: 1,
    });

    await notifier.send('🟡 WARNING: a rule <b>changed</b>');

    expect(calls).toHaveLength(2);
    expect(calls[0]?.url).toBe('https://api.telegram.org/botTEST_TOKEN/sendMessage');
    expect(calls[0]?.init?.method).toBe('POST');
    const body = JSON.parse(String(calls[0]?.init?.body)) as Record<string, unknown>;
    expect(body['chat_id']).toBe('12345');
    expect(body['text']).toBe('🟡 WARNING: a rule <b>changed</b>');
    expect(body['parse_mode']).toBeUndefined();
  });

  it('gives up after maxAttempts and throws', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return jsonResponse(500, { ok: false });
    }) as typeof fetch;
    const notifier = new TelegramNotifier({
      botToken: 'TEST_TOKEN',
      chatId: '12345',
      fetchImpl,
      maxAttempts: 2,
      retryDelayMs: 1,
    });
    await expect(notifier.send('alert')).rejects.toThrow(/telegram sendMessage failed: 500/);
    expect(calls).toBe(2);
  });
});

describe('AlertDispatcher', () => {
  it('UT-13: Telegram failure is retried and the event is not marked delivered', async () => {
    const store = await tempStateStore();
    const consoleNotifier = new MemoryNotifier('console');
    let telegramFail = true;
    let telegramCalls = 0;
    const fetchImpl = (async () => {
      telegramCalls += 1;
      if (telegramFail) return jsonResponse(500, { ok: false, description: 'down' });
      return jsonResponse(200, { ok: true, result: {} });
    }) as typeof fetch;
    const telegramNotifier = new TelegramNotifier({
      botToken: 'TEST_TOKEN',
      chatId: '12345',
      fetchImpl,
      maxAttempts: 2,
      retryDelayMs: 1,
    });
    const dispatcher = new AlertDispatcher({
      notifiers: [consoleNotifier, telegramNotifier],
      state: store,
    });
    const alert = { eventId: 'event-1', message: '🔴 CRITICAL: A new key can spend' };

    await expect(dispatcher.dispatch([alert])).rejects.toThrow(/telegram sendMessage failed/);

    // The console still got the alert; Telegram was retried (2 attempts) and failed.
    expect(consoleNotifier.messages).toEqual([alert.message]);
    expect(telegramCalls).toBe(2);
    const afterFailure = await store.load();
    expect(afterFailure?.seenEventIds ?? []).toEqual([]);

    // Next cycle: Telegram succeeds, the event is marked delivered once.
    telegramFail = false;
    await dispatcher.dispatch([alert]);
    const afterSuccess = await store.load();
    expect(afterSuccess?.seenEventIds).toEqual(['event-1']);
    expect(telegramCalls).toBe(3);
    expect(consoleNotifier.messages).toHaveLength(2);

    // A duplicate dispatch for a delivered event is skipped.
    await dispatcher.dispatch([alert]);
    expect(telegramCalls).toBe(3);
    expect(consoleNotifier.messages).toHaveLength(2);
  });

  it('sends every alert to every notifier in order', async () => {
    const first = new MemoryNotifier('first');
    const second = new MemoryNotifier('second');
    const dispatcher = new AlertDispatcher({ notifiers: [first, second] });
    await dispatcher.dispatch([
      { eventId: 'a', message: 'alert a' },
      { eventId: 'b', message: 'alert b' },
    ]);
    expect(first.messages).toEqual(['alert a', 'alert b']);
    expect(second.messages).toEqual(['alert a', 'alert b']);
  });
});
