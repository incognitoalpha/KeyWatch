import { scValToNative, xdr } from '@stellar/stellar-sdk';

/** Raw event shape returned by Soroban RPC `getEvents`. */
export type RawChainEvent = {
  id: string;
  type?: string;
  ledger: number;
  ledgerClosedAt?: string;
  txHash: string;
  contractId?: string | undefined;
  topic: string[];
  value: string;
};

export type RuleContextType =
  | { tag: 'Default' }
  | { tag: 'CallContract'; contractId: string }
  | { tag: 'Other'; originalTag: string; values: unknown[] };

export type DecodedSigner =
  | { tag: 'External'; verifierId: string; publicKey: string }
  | { tag: 'Other'; originalTag: string; values?: unknown };

type Base = {
  eventId: string;
  ledger: number;
  ledgerClosedAt?: string;
  txHash: string;
  contractId: string | null;
};

export type AccountEvent = Base & (
  | { kind: 'signer_registered'; signerId: number; signer: DecodedSigner }
  | { kind: 'signer_deregistered'; signerId: number }
  | {
      kind: 'rule_added';
      ruleId: number;
      contextType: RuleContextType;
      name: string;
      policyIds: number[];
      signerIds: number[];
    }
  | { kind: 'rule_removed'; ruleId: number }
  | {
      kind: 'rule_meta_updated';
      ruleId: number;
      name?: string;
      validUntil?: number;
    }
  | { kind: 'signer_added'; ruleId: number; signerId: number }
  | { kind: 'signer_removed'; ruleId: number; signerId: number }
  | { kind: 'policy_registered'; policyId: number; policy: string }
  | { kind: 'policy_added'; ruleId: number; policyId: number }
  | { kind: 'policy_removed'; ruleId: number; policyId: number }
);

export type PolicyEvent = Base & (
  | {
      kind: 'spending_limit_installed';
      wallet: string;
      ruleId: number;
      spendingLimit: bigint;
      periodLedgers: number;
    }
  | {
      kind: 'spending_limit_changed';
      wallet: string;
      ruleId: number;
      spendingLimit: bigint;
    }
  | { kind: 'spending_limit_uninstalled'; wallet: string; ruleId: number }
  | {
      kind: 'spending_limit_enforced';
      wallet: string;
      ruleId: number;
      amount: bigint;
      totalSpentInPeriod: bigint;
    }
);

export type UnknownEvent = Base & {
  kind: 'unknown';
  reason: string;
  eventName?: string;
};

export type DecodedEvent = AccountEvent | PolicyEvent | UnknownEvent;

function baseOf(raw: RawChainEvent): Base {
  return {
    eventId: raw.id,
    ledger: raw.ledger,
    ...(raw.ledgerClosedAt === undefined ? {} : { ledgerClosedAt: raw.ledgerClosedAt }),
    txHash: raw.txHash,
    contractId: raw.contractId ?? null,
  };
}

function unknown(raw: RawChainEvent, reason: string, eventName?: string): UnknownEvent {
  return {
    ...baseOf(raw),
    kind: 'unknown',
    reason,
    ...(eventName === undefined ? {} : { eventName }),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isU32(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffff_ffff;
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isBigInt(value: unknown): value is bigint {
  return typeof value === 'bigint';
}

function asU32Array(value: unknown): number[] | null {
  if (!Array.isArray(value)) return null;
  return value.every(isU32) ? [...value] : null;
}

function parseSigner(value: unknown): DecodedSigner | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const [tag, ...rest] = value;
  if (!isString(tag)) return null;
  if (tag === 'External' && isString(rest[0]) && rest[1] instanceof Uint8Array) {
    return {
      tag,
      verifierId: rest[0],
      publicKey: Array.from(rest[1], (b) => b.toString(16).padStart(2, '0')).join(''),
    };
  }
  return { tag: 'Other', originalTag: tag, values: rest };
}

function parseContextType(value: unknown): RuleContextType | null {
  if (Array.isArray(value) && value.length > 0 && isString(value[0])) {
    const [tag, ...rest] = value;
    if (tag === 'Default') return { tag: 'Default' };
    if (tag === 'CallContract' && isString(rest[0])) {
      return { tag: 'CallContract', contractId: rest[0] };
    }
    return { tag: 'Other', originalTag: tag ?? 'Unknown', values: rest };
  }
  if (isRecord(value) && isString(value.tag)) {
    if (value.tag === 'Default') return { tag: 'Default' };
    if (value.tag === 'CallContract' && isString(value.values)) {
      return { tag: 'CallContract', contractId: value.values };
    }
    return { tag: 'Other', originalTag: value.tag, values: Array.isArray(value.values) ? value.values : [] };
  }
  return null;
}

type Topic = { kind: 'symbol'; value: string } | { kind: 'u32'; value: number } | { kind: 'address'; value: string };

function decodeTopic(rawTopic: string): Topic | null {
  const val = xdr.ScVal.fromXDR(rawTopic, 'base64');
  if (val.type === 'scvSymbol') return { kind: 'symbol', value: val.sym.toString() };
  if (val.type === 'scvU32') return { kind: 'u32', value: val.u32 };
  if (val.type === 'scvAddress') {
    return { kind: 'address', value: addressFromScVal(val) };
  }
  return null;
}

function addressFromScVal(val: xdr.ScVal): string {
  const native = scValToNative(val);
  return typeof native === 'string' ? native : String(native);
}

function decodeAccountEvent(raw: RawChainEvent, base: Base, name: string, topic2: Topic | undefined): DecodedEvent {
  const native = scValToNative(xdr.ScVal.fromXDR(raw.value, 'base64'));
  const map = isRecord(native) ? native : {};

  switch (name) {
    case 'signer_registered': {
      if (!topic2 || topic2.kind !== 'u32') return unknown(raw, 'signer_registered missing u32 signer id', name);
      const signer = parseSigner(map.signer);
      if (!signer) return unknown(raw, 'signer_registered malformed signer', name);
      return { ...base, kind: 'signer_registered', signerId: topic2.value, signer };
    }
    case 'signer_deregistered': {
      if (!topic2 || topic2.kind !== 'u32') return unknown(raw, 'signer_deregistered missing u32 signer id', name);
      return { ...base, kind: 'signer_deregistered', signerId: topic2.value };
    }
    case 'context_rule_added': {
      if (!topic2 || topic2.kind !== 'u32') return unknown(raw, 'context_rule_added missing u32 rule id', name);
      const contextType = parseContextType(map.context_type);
      const policyIds = asU32Array(map.policy_ids);
      const signerIds = asU32Array(map.signer_ids);
      if (!contextType || !isString(map.name) || !policyIds || !signerIds) {
        return unknown(raw, 'context_rule_added malformed payload', name);
      }
      return {
        ...base,
        kind: 'rule_added',
        ruleId: topic2.value,
        contextType,
        name: map.name,
        policyIds,
        signerIds,
      };
    }
    case 'context_rule_removed': {
      if (!topic2 || topic2.kind !== 'u32') return unknown(raw, 'context_rule_removed missing u32 rule id', name);
      return { ...base, kind: 'rule_removed', ruleId: topic2.value };
    }
    case 'context_rule_meta_updated': {
      if (!topic2 || topic2.kind !== 'u32') {
        return unknown(raw, 'context_rule_meta_updated missing u32 rule id', name);
      }
      const nameField = map.name;
      const validUntilField = map.valid_until;
      if (nameField !== undefined && !isString(nameField)) {
        return unknown(raw, 'context_rule_meta_updated malformed name', name);
      }
      if (validUntilField !== undefined && !isU32(validUntilField)) {
        return unknown(raw, 'context_rule_meta_updated malformed valid_until', name);
      }
      return {
        ...base,
        kind: 'rule_meta_updated',
        ruleId: topic2.value,
        ...(nameField === undefined ? {} : { name: nameField }),
        ...(validUntilField === undefined ? {} : { validUntil: validUntilField }),
      };
    }
    case 'signer_added':
    case 'signer_removed': {
      if (!topic2 || topic2.kind !== 'u32') return unknown(raw, `${name} missing u32 rule id`, name);
      const signerId = map.signer_id;
      if (!isU32(signerId)) return unknown(raw, `${name} malformed signer_id`, name);
      return name === 'signer_added'
        ? { ...base, kind: 'signer_added', ruleId: topic2.value, signerId }
        : { ...base, kind: 'signer_removed', ruleId: topic2.value, signerId };
    }
    case 'policy_registered': {
      if (!topic2 || topic2.kind !== 'u32') return unknown(raw, 'policy_registered missing u32 policy id', name);
      if (!isString(map.policy)) return unknown(raw, 'policy_registered malformed policy', name);
      return { ...base, kind: 'policy_registered', policyId: topic2.value, policy: map.policy };
    }
    case 'policy_added':
    case 'policy_removed': {
      if (!topic2 || topic2.kind !== 'u32') return unknown(raw, `${name} missing u32 rule id`, name);
      const policyId = map.policy_id;
      if (!isU32(policyId)) return unknown(raw, `${name} malformed policy_id`, name);
      return name === 'policy_added'
        ? { ...base, kind: 'policy_added', ruleId: topic2.value, policyId }
        : { ...base, kind: 'policy_removed', ruleId: topic2.value, policyId };
    }
    default:
      return unknown(raw, `unrecognised account event "${name}"`, name);
  }
}

function decodePolicyEvent(raw: RawChainEvent, base: Base, name: string, topic2: Topic | undefined): DecodedEvent {
  if (!topic2 || topic2.kind !== 'address') {
    return unknown(raw, `${name} missing wallet address in topic[1]`, name);
  }
  const native = scValToNative(xdr.ScVal.fromXDR(raw.value, 'base64'));
  const map = isRecord(native) ? native : {};
  const wallet = topic2.value;

  switch (name) {
    case 'spending_limit_installed': {
      const ruleId = map.context_rule_id;
      const limit = map.spending_limit;
      const period = map.period_ledgers;
      if (!isU32(ruleId) || !isBigInt(limit) || !isU32(period)) {
        return unknown(raw, 'spending_limit_installed malformed payload', name);
      }
      return { ...base, kind: 'spending_limit_installed', wallet, ruleId, spendingLimit: limit, periodLedgers: period };
    }
    case 'spending_limit_changed': {
      const ruleId = map.context_rule_id;
      const limit = map.spending_limit;
      if (!isU32(ruleId) || !isBigInt(limit)) {
        return unknown(raw, 'spending_limit_changed malformed payload', name);
      }
      return { ...base, kind: 'spending_limit_changed', wallet, ruleId, spendingLimit: limit };
    }
    case 'spending_limit_uninstalled': {
      const ruleId = map.context_rule_id;
      if (!isU32(ruleId)) return unknown(raw, 'spending_limit_uninstalled malformed payload', name);
      return { ...base, kind: 'spending_limit_uninstalled', wallet, ruleId };
    }
    case 'spending_limit_enforced': {
      const ruleId = map.context_rule_id;
      const amount = map.amount;
      const total = map.total_spent_in_period;
      if (!isU32(ruleId) || !isBigInt(amount) || !isBigInt(total)) {
        return unknown(raw, 'spending_limit_enforced malformed payload', name);
      }
      return {
        ...base,
        kind: 'spending_limit_enforced',
        wallet,
        ruleId,
        amount,
        totalSpentInPeriod: total,
      };
    }
    default:
      return unknown(raw, `unrecognised policy event "${name}"`, name);
  }
}

/**
 * Decode one raw contract event into a typed KeyWatch event.
 * Never throws: unrecognised or malformed events become `{ kind: 'unknown' }`
 * so the caller can raise a WARNING instead of dropping them (FR-7, UT-8).
 */
const ACCOUNT_EVENTS = new Set([
  'signer_registered',
  'signer_deregistered',
  'context_rule_added',
  'context_rule_removed',
  'context_rule_meta_updated',
  'signer_added',
  'signer_removed',
  'policy_registered',
  'policy_added',
  'policy_removed',
]);

const POLICY_EVENTS = new Set([
  'spending_limit_installed',
  'spending_limit_changed',
  'spending_limit_uninstalled',
  'spending_limit_enforced',
]);

export function decodeEvent(raw: RawChainEvent): DecodedEvent {
  const base = baseOf(raw);
  try {
    const first = raw.topic[0];
    if (!first) return unknown(raw, 'event has no topics');
    const topic1 = decodeTopic(first);
    if (!topic1 || topic1.kind !== 'symbol') {
      return unknown(raw, 'topic[0] is not a symbol');
    }
    if (typeof raw.value !== 'string') return unknown(raw, 'event value is not base64 XDR', topic1.value);
    const secondRaw = raw.topic[1];
    const topic2 = secondRaw === undefined ? undefined : (decodeTopic(secondRaw) ?? undefined);

    if (ACCOUNT_EVENTS.has(topic1.value)) {
      return decodeAccountEvent(raw, base, topic1.value, topic2);
    }
    if (POLICY_EVENTS.has(topic1.value)) {
      return decodePolicyEvent(raw, base, topic1.value, topic2);
    }
    return unknown(raw, `unrecognised event "${topic1.value}"`, topic1.value);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return unknown(raw, `malformed event: ${message}`);
  }
}

export function decodeEvents(raws: RawChainEvent[]): DecodedEvent[] {
  return raws.map(decodeEvent);
}

/** True when a policy-contract event belongs to one of the watched wallets. */
export function isPolicyEventForWallet(event: DecodedEvent, watched: ReadonlySet<string>): boolean {
  return (
    (event.kind === 'spending_limit_installed' ||
      event.kind === 'spending_limit_changed' ||
      event.kind === 'spending_limit_uninstalled' ||
      event.kind === 'spending_limit_enforced') &&
    watched.has(event.wallet)
  );
}
