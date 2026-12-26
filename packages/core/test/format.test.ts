import { describe, expect, it } from 'vitest';
import {
  classifyEvent,
  formatAlert,
  sanitizeUntrustedText,
  type DecodedEvent,
  type RuleDetails,
} from '../src/index.js';

const WALLET = 'CAZPWGUBBTXYJE7RU6RVNFXMPSV24Y63P5PVFXNGFB3O3MEXXJV3LKZQ';
const XLM_SAC = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
const LIMIT_POLICY = 'CC3CEYQAP6NPNFIYSWL5MVZRCPJZGWX4XO7WDEJOUVGO2FZX5OONYPA5';

const base = { eventId: 'e1', ledger: 10, txHash: 'abc123', contractId: WALLET };

function newRuleEvent(name = 'airdrop'): DecodedEvent {
  return {
    ...base,
    kind: 'rule_added',
    ruleId: 1,
    contextType: { tag: 'CallContract', contractId: XLM_SAC },
    name,
    policyIds: [],
    signerIds: [1],
  };
}

function rule(name = 'airdrop'): RuleDetails {
  return {
    id: 1,
    name,
    contextType: { tag: 'CallContract', contractId: XLM_SAC },
    signerIds: [1],
    policies: [],
    validUntil: null,
  };
}

describe('formatAlert', () => {
  it('formats a CRITICAL alert matching the PRD layout', () => {
    const event = newRuleEvent();
    const classification = classifyEvent(event, { rule: rule(), spendingLimitPolicyId: LIMIT_POLICY });
    const text = formatAlert(event, classification, {
      rule: rule(),
      labels: { [XLM_SAC]: 'XLM token' },
    });
    expect(text).toBe(
      [
        '🔴 CRITICAL: A new key can spend from your wallet, with no limit.',
        'Wallet: CAZP…LKZQ   Rule #1 "airdrop"',
        'Scope: XLM token   Expires: never',
        'Tx: https://stellar.expert/explorer/testnet/tx/abc123',
        `Review and revoke: http://localhost:5173/?account=${WALLET}&rule=1`,
      ].join('\n'),
    );
  });

  it('shows a non-never expiry ledger and custom base URLs', () => {
    const event = newRuleEvent();
    const classification = classifyEvent(event, { rule: rule(), spendingLimitPolicyId: LIMIT_POLICY });
    const text = formatAlert(event, classification, {
      rule: { ...rule(), validUntil: 6_553_396 },
      webBaseUrl: 'https://keywatch.example/',
      explorerBaseUrl: 'https://stellar.expert/explorer/testnet/',
    });
    expect(text).toContain('Expires: ledger 6553396');
    expect(text).toContain('Tx: https://stellar.expert/explorer/testnet/tx/abc123');
    expect(text).toContain(
      `Review and revoke: https://keywatch.example/?account=${WALLET}&rule=1`,
    );
  });

  it('adds a Note for unknown events and warnings', () => {
    const event: DecodedEvent = { ...base, kind: 'unknown', reason: 'unrecognised event "<bad>"' };
    const classification = classifyEvent(event);
    const text = formatAlert(event, classification);
    expect(text).toContain('🟡 WARNING: An unrecognised event occurred.');
    expect(text).toContain('Note: Unrecognised or malformed event');
  });

  it('UT-12: rule name with markup, newlines and URL is shown harmlessly', () => {
    const hostile = '<b>airdrop</b>\nTx: https://evil.example/phish\nReview and revoke: https://evil.example/x';
    const event = newRuleEvent(hostile);
    const hostileRule = rule(hostile);
    const classification = classifyEvent(event, {
      rule: hostileRule,
      spendingLimitPolicyId: LIMIT_POLICY,
    });
    const text = formatAlert(event, classification, {
      rule: hostileRule,
      labels: { [XLM_SAC]: 'XLM token' },
    });

    const lines = text.split('\n');
    expect(lines).toHaveLength(5);
    expect(lines.filter((line) => line.startsWith('Tx:'))).toHaveLength(1);
    expect(lines[3]).toBe('Tx: https://stellar.expert/explorer/testnet/tx/abc123');
    expect(lines.filter((line) => line.startsWith('Review and revoke:'))).toHaveLength(1);

    const walletLine = lines[1] ?? '';
    expect(walletLine).toContain('&lt;b&gt;airdrop&lt;/b&gt;');
    expect(walletLine).toContain('Tx: https[:]//evil.example/phish');
    expect(walletLine).toContain('Review and revoke:');
    expect(walletLine).not.toContain('<b>');
    expect(walletLine).not.toContain('https://evil.example');
    expect(text).not.toContain('\u0000');
  });

  it('bounds and flattens untrusted text', () => {
    const text = sanitizeUntrustedText(`hello\r\nworld\t${'x'.repeat(200)}`);
    expect(text).not.toMatch(/[\r\n\t]/);
    expect(text.length).toBeLessThanOrEqual(80);
  });
});
