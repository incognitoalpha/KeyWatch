import type { WatcherStateStore } from './state.js';

export type Notifier = {
  readonly name: string;
  send(message: string): Promise<void>;
};

export type Alert = {
  eventId: string;
  message: string;
};

export class ConsoleNotifier implements Notifier {
  readonly name = 'console';

  async send(message: string): Promise<void> {
    console.log(message);
  }
}

export type TelegramOptions = {
  botToken: string;
  chatId: string;
  fetchImpl?: typeof fetch;
  maxAttempts?: number;
  retryDelayMs?: number;
};

export class TelegramNotifier implements Notifier {
  readonly name = 'telegram';
  private readonly options: TelegramOptions;

  constructor(options: TelegramOptions) {
    this.options = options;
  }

  async send(message: string): Promise<void> {
    const maxAttempts = Math.max(1, this.options.maxAttempts ?? 3);
    const retryDelayMs = this.options.retryDelayMs ?? 1_000;
    const fetchImpl = this.options.fetchImpl ?? fetch;
    let lastError: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const response = await fetchImpl(
          `https://api.telegram.org/bot${this.options.botToken}/sendMessage`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            // NFR-3: plain text only, never parse_mode.
            body: JSON.stringify({ chat_id: this.options.chatId, text: message }),
          },
        );
        if (!response.ok) {
          throw new Error(`telegram sendMessage failed: ${response.status} ${await response.text()}`);
        }
        return;
      } catch (err) {
        lastError = err;
        if (attempt < maxAttempts) {
          await new Promise((resolve) => setTimeout(resolve, retryDelayMs * attempt));
        }
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error(`telegram sendMessage failed: ${String(lastError)}`);
  }
}

export type AlertDispatcherOptions = {
  notifiers: Notifier[];
  state?: WatcherStateStore;
};

/**
 * Sends every alert to every notifier. An event is marked delivered only after
 * all notifiers succeed, so a failed send is retried and never lost (FR-6, UT-13).
 */
export class AlertDispatcher {
  constructor(private readonly options: AlertDispatcherOptions) {}

  async dispatch(alerts: Alert[]): Promise<void> {
    for (const alert of alerts) {
      if (this.options.state) {
        const state = await this.options.state.load();
        if (state?.seenEventIds.includes(alert.eventId)) continue;
      }
      for (const notifier of this.options.notifiers) {
        await notifier.send(alert.message);
      }
      if (this.options.state) {
        await this.options.state.update((state) => {
          if (state.seenEventIds.includes(alert.eventId)) return state;
          return {
            ...state,
            seenEventIds: [...state.seenEventIds, alert.eventId],
          };
        });
      }
    }
  }
}
