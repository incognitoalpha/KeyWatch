import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export type WatcherState = {
  version: 1;
  /** First ledger requested for contract groups that have no cursor yet. */
  startLedger?: number;
  /** RPC getEvents cursor per contract group, so restart resumes exactly. */
  cursors?: string[];
  /** Latest ledger already processed, used to detect retention gaps. */
  lastLedger?: number;
  /** Event IDs already delivered as alerts, so one event never alerts twice. */
  seenEventIds: string[];
  /**
   * Last observed spending limit per `${wallet}:${ruleId}`, stored as a decimal
   * string because bigint is not JSON-serialisable. Used to tell a raised limit
   * from a lowered one after a watcher restart.
   */
  knownLimits?: Record<string, string>;
};

export const MAX_SEEN_EVENT_IDS = 5_000;

export class WatcherStateStore {
  constructor(private readonly filePath: string) {}

  async load(): Promise<WatcherState | null> {
    let text: string;
    try {
      text = await readFile(this.filePath, 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return null;
      throw new Error(`cannot read watcher state at ${this.filePath}: ${String(err)}`, { cause: err });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      throw new Error(`corrupt watcher state at ${this.filePath}: ${String(err)}`, { cause: err });
    }

    if (!isWatcherState(parsed)) {
      throw new Error(`corrupt watcher state at ${this.filePath}: unexpected shape`);
    }
    return parsed;
  }

  async save(state: WatcherState): Promise<void> {
    const normalized: WatcherState = {
      version: 1,
      ...(state.startLedger === undefined ? {} : { startLedger: state.startLedger }),
      ...(state.cursors === undefined ? {} : { cursors: [...state.cursors] }),
      ...(state.lastLedger === undefined ? {} : { lastLedger: state.lastLedger }),
      seenEventIds: state.seenEventIds.slice(-MAX_SEEN_EVENT_IDS),
      ...(state.knownLimits === undefined ? {} : { knownLimits: { ...state.knownLimits } }),
    };
    await mkdir(dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.tmp`;
    await writeFile(tmpPath, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8');
    await rename(tmpPath, this.filePath);
  }

  /**
   * Apply a change to the latest on-disk state and save it atomically.
   * Prevents one writer (poller cursors, notifier delivery, limit cache) from
   * overwriting fields written by another.
   */
  async update(mutator: (current: WatcherState) => WatcherState): Promise<WatcherState> {
    const current = (await this.load()) ?? emptyState();
    const next = mutator(current);
    await this.save(next);
    return next;
  }
}

function isWatcherState(value: unknown): value is WatcherState {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  if (record['version'] !== 1) return false;
  if (!Array.isArray(record['seenEventIds'])) return false;
  if (!record['seenEventIds'].every((id) => typeof id === 'string')) return false;
  if (record['cursors'] !== undefined) {
    if (!Array.isArray(record['cursors'])) return false;
    if (!record['cursors'].every((cursor) => typeof cursor === 'string')) return false;
  }
  if (record['startLedger'] !== undefined) {
    if (typeof record['startLedger'] !== 'number' || !Number.isInteger(record['startLedger'])) return false;
  }
  if (record['lastLedger'] !== undefined) {
    if (typeof record['lastLedger'] !== 'number' || !Number.isInteger(record['lastLedger'])) return false;
  }
  if (record['knownLimits'] !== undefined) {
    if (typeof record['knownLimits'] !== 'object' || record['knownLimits'] === null) return false;
    if (Array.isArray(record['knownLimits'])) return false;
    const limits = record['knownLimits'] as Record<string, unknown>;
    if (!Object.values(limits).every((limit) => typeof limit === 'string')) return false;
  }
  return true;
}

export function emptyState(startLedger?: number): WatcherState {
  return {
    version: 1,
    ...(startLedger === undefined ? {} : { startLedger }),
    seenEventIds: [],
  };
}
