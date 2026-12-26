/** Probe getEvents for the T0.3 wallet and spending-limit policy. */
import { rpc, xdr } from '@stellar/stellar-sdk';

const server = new rpc.Server('https://soroban-testnet.stellar.org');
const WALLET = 'CCX2W52O6OUWYKBH2HITQBWUR5FGDEY4NHLSU7I5I5WDMPZR6LGQNJGU';
const POLICY = 'CC3CEYQAP6NPNFIYSWL5MVZRCPJZGWX4XO7WDEJOUVGO2FZX5OONYPA5';
const DEPLOY_TX = 'bc283b00febea8b69b121c172c75dad131af841c2213c5d8e9ed89c994871dd5';

async function main() {
  const tx = await server.getTransaction(DEPLOY_TX);
  if (!('ledger' in tx)) throw new Error(`deploy tx not found: ${tx.status}`);
  console.log('deploy tx status:', tx.status, 'ledger:', tx.ledger);
  const latest = await server.getLatestLedger();
  console.log('latest ledger:', latest.sequence);
  const res = await server.getEvents({
    startLedger: tx.ledger,
    endLedger: latest.sequence,
    filters: [{ type: 'contract', contractIds: [WALLET, POLICY] }],
    limit: 100,
  });
  console.log('events:', res.events.length, 'cursor:', res.cursor);
  for (const e of res.events) {
    console.log('---');
    console.log('id:', e.id, 'type:', e.type, 'ledger:', e.ledger, 'txHash:', e.txHash, 'closedAt:', e.ledgerClosedAt);
    console.log('contractId:', e.contractId);
    console.log('topic count:', e.topic.length);
    console.log('topic xdr:', e.topic.map((t: xdr.ScVal) => t.toXdr('base64')));
    console.log('value xdr:', e.value.toXdr('base64'));
    console.log('inSuccessfulContractCall:', e.inSuccessfulContractCall);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
