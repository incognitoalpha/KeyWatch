/** Print decoded event summary from the T0.4 fixture for docs/events.md. */
import { readFileSync } from 'node:fs';
import { Address, xdr, scValToNative } from '@stellar/stellar-sdk';

type RawEvent = {
  id: string;
  ledger: number;
  txHash: string;
  contractId?: string;
  topic: string[];
  value: string;
};
type Fixture = {
  walletId: string;
  steps: Array<{ step: string; hash: string; ledger: number }>;
  events: RawEvent[];
};

const fixture = JSON.parse(
  readFileSync('packages/core/test/fixtures/events-t0.4.json', 'utf8'),
) as Fixture;
const replacer = (_k: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v);

for (const step of fixture.steps) {
  const events = fixture.events.filter((e) => e.txHash === step.hash);
  console.log(`\n### ${step.step}`);
  console.log(`tx: ${step.hash} (ledger ${step.ledger}) — ${events.length} event(s)`);
  for (const e of events) {
    const topic = e.topic.map((t) => {
      const v = xdr.ScVal.fromXDR(t, 'base64');
      if (v.type === 'scvSymbol') return `symbol:${v.sym.toString()}`;
      if (v.type === 'scvU32') return `u32:${v.u32}`;
      if (v.type === 'scvAddress') return `address:${Address.fromScAddress(v.address).toString()}`;
      return v.type;
    });
    const val = xdr.ScVal.fromXDR(e.value, 'base64');
    const native = scValToNative(val);
    console.log(
      `- from=${e.contractId === fixture.walletId ? 'account' : 'policy'} id=${e.id} topics=[${topic.join(', ')}] value=${JSON.stringify(native, replacer)}`,
    );
  }
}

console.log('\n### events by name');
const counts = new Map<string, number>();
for (const e of fixture.events) {
  const first = e.topic[0];
  if (!first) continue;
  const sym = xdr.ScVal.fromXDR(first, 'base64');
  const name = sym.type === 'scvSymbol' ? sym.sym.toString() : sym.type;
  const who = e.contractId === fixture.walletId ? 'account' : 'policy';
  const key = `${who}:${name}`;
  counts.set(key, (counts.get(key) ?? 0) + 1);
}
for (const [k, n] of counts) console.log(`${k} x${n}`);
