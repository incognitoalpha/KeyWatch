/**
 * T0.4 event harvest: creates a fresh testnet smart account, performs every
 * FR-3 change (rule added/updated/removed, signer added/removed, policy
 * added/removed, spending limit raised/lowered) and records the raw
 * `getEvents` output for the account and spending-limit policy contracts.
 *
 * Usage: npx tsx scripts/harvest-events.ts
 * Writes: packages/core/test/fixtures/events-t0.4.json
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  Account,
  Address,
  BASE_FEE,
  Keypair,
  Operation,
  StrKey,
  TransactionBuilder,
  contract,
  hash,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
  type Transaction,
} from '@stellar/stellar-sdk';
import { Client as SmartAccountClient, type ContextRule } from 'smart-account-kit-bindings';
import {
  Ed25519Signer,
  KNOWN_AUTH_DIGEST_SCHEMES,
  MemoryStorage,
  SmartAccountKit,
  computeEntryAuthDigest,
  createSpendingLimitParams,
  resimulateAndAssemble,
  signerToScVal,
} from 'smart-account-kit';

const RPC_URL = 'https://soroban-testnet.stellar.org';
const NETWORK_PASSPHRASE = 'Test SDF Network ; September 2015';
const ACCOUNT_WASM_HASH =
  'c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1';
const ED25519_VERIFIER_ID = 'CAAVTMCBXEIBPR64EAASKFXERVPYFZA2JYP5A3BG6PESWEFUJX5IHKN4';
const WEBAUTHN_VERIFIER_ID = 'CC7EKIHQP3TN4CARQDND6CEOY2UXLWWC2X5GHTD5NLAT7BG5GPZIOM3F';
const SPENDING_LIMIT_POLICY_ID = 'CC3CEYQAP6NPNFIYSWL5MVZRCPJZGWX4XO7WDEJOUVGO2FZX5OONYPA5';
const XLM_SAC = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
const LEDGERS_PER_DAY = 17_280;
const FIXTURE_PATH = resolve(process.cwd(), 'packages/core/test/fixtures/events-t0.4.json');

const server = new rpc.Server(RPC_URL);

async function friendbot(address: string) {
  const res = await fetch(`https://friendbot.stellar.org?addr=${encodeURIComponent(address)}`);
  if (!res.ok) throw new Error(`friendbot failed: ${res.status} ${await res.text()}`);
}

function deriveContractId(deployer: string, salt: Uint8Array): string {
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId: hash(Buffer.from(NETWORK_PASSPHRASE, 'utf8')),
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({
          address: Address.fromString(deployer).toScAddress(),
          salt,
        }),
      ),
    }),
  );
  return StrKey.encodeContract(hash(preimage.toXdr()));
}

function authPayloadScVal(signer: Ed25519Signer, signature: Buffer, ruleIds: number[]): xdr.ScVal {
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('context_rule_ids'),
      val: xdr.ScVal.scvVec(ruleIds.map((id) => xdr.ScVal.scvU32(id))),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('signers'),
      val: xdr.ScVal.scvMap([
        new xdr.ScMapEntry({ key: signerToScVal(signer.signer), val: xdr.ScVal.scvBytes(signature) }),
      ]),
    }),
  ]);
}

type ExtractedCreds = {
  variant: 'v1' | 'v2' | 'delegates';
  creds: xdr.SorobanAddressCredentials;
  delegates?: xdr.SorobanAddressCredentialsWithDelegates['delegates'];
};

function getAddressCredentials(entry: xdr.SorobanAuthorizationEntry): ExtractedCreds | null {
  const c = entry.credentials;
  switch (c.type) {
    case 'sorobanCredentialsAddress':
      return { variant: 'v1', creds: c.address };
    case 'sorobanCredentialsAddressV2':
      return { variant: 'v2', creds: c.addressV2 };
    case 'sorobanCredentialsAddressWithDelegates':
      return {
        variant: 'delegates',
        creds: c.addressWithDelegates.addressCredentials,
        delegates: c.addressWithDelegates.delegates,
      };
    default:
      return null;
  }
}

function withSignature(
  entry: xdr.SorobanAuthorizationEntry,
  expiration: number,
  signature: xdr.ScVal,
): xdr.SorobanAuthorizationEntry {
  const extracted = getAddressCredentials(entry);
  if (!extracted) throw new Error(`entry has no address credentials: ${entry.credentials.type}`);
  const next = new xdr.SorobanAddressCredentials({
    address: extracted.creds.address,
    nonce: extracted.creds.nonce,
    signatureExpirationLedger: expiration,
    signature,
  });
  let credentials: xdr.SorobanCredentials;
  if (extracted.variant === 'v1') {
    credentials = xdr.SorobanCredentials.sorobanCredentialsAddress(next);
  } else if (extracted.variant === 'v2') {
    credentials = xdr.SorobanCredentials.sorobanCredentialsAddressV2(next);
  } else {
    credentials = xdr.SorobanCredentials.sorobanCredentialsAddressWithDelegates(
      new xdr.SorobanAddressCredentialsWithDelegates({
        addressCredentials: next,
        delegates: extracted.delegates ?? [],
      }),
    );
  }
  return new xdr.SorobanAuthorizationEntry({
    credentials,
    rootInvocation: entry.rootInvocation,
  });
}

type AdminContext = { walletId: string; admin: Ed25519Signer; deployer: Keypair };

async function signSubmitAdmin(tx: { built?: Transaction }, ctx: AdminContext): Promise<string> {
  if (!tx.built) throw new Error('assembled transaction was not built');
  const op = tx.built.operations[0];
  if (!op || op.type !== 'invokeHostFunction') throw new Error('expected one invokeHostFunction op');
  const func = op.func;
  const authEntries = op.auth ?? [];
  const scheme = KNOWN_AUTH_DIGEST_SCHEMES[ACCOUNT_WASM_HASH];
  if (!scheme) throw new Error(`no known auth digest scheme for ${ACCOUNT_WASM_HASH}`);
  const latest = await server.getLatestLedger();
  const expiration = latest.sequence + 720;

  const signedEntries = authEntries.map((entry) => {
    const extracted = getAddressCredentials(entry);
    if (!extracted) return entry;
    const address = Address.fromScAddress(extracted.creds.address).toString();
    if (address !== ctx.walletId) return entry;
    const { authDigest } = computeEntryAuthDigest(
      NETWORK_PASSPHRASE,
      entry,
      expiration,
      [0],
      scheme,
    );
    const signature = ctx.admin.signAuthDigest(authDigest);
    return withSignature(entry, expiration, authPayloadScVal(ctx.admin, signature, [0]));
  });

  const source = await server.getAccount(ctx.deployer.publicKey());
  const finalTx = await resimulateAndAssemble(
    { rpc: server, networkPassphrase: NETWORK_PASSPHRASE, timeoutInSeconds: 30 },
    source,
    func,
    signedEntries,
  );
  finalTx.sign(ctx.deployer);
  const sendRes = await server.sendTransaction(finalTx);
  if (sendRes.status === 'ERROR') {
    throw new Error(`submit failed: ${sendRes.errorResult?.toXdr('base64') ?? sendRes.status}`);
  }
  const hashValue = sendRes.hash;
  const polled = await server.pollTransaction(hashValue, { attempts: 40 });
  if (polled.status !== 'SUCCESS') throw new Error(`tx ${hashValue} status ${polled.status}`);
  return hashValue;
}

function encodeContextRule(wallet: SmartAccountClient, rule: ContextRule): xdr.ScVal {
  const contextRuleType = xdr.ScSpecTypeDef.scSpecTypeUdt(
    new xdr.ScSpecTypeUdt({ name: 'ContextRule' }),
  );
  return wallet.spec.nativeToScVal(rule, contextRuleType);
}

function jsonReplacer(_k: string, v: unknown) {
  return typeof v === 'bigint' ? v.toString() : v;
}

async function main() {
  const deployer = Keypair.random();
  const admin = Ed25519Signer.fromSecret(Keypair.random().secret(), ED25519_VERIFIER_ID);
  const rogue = Ed25519Signer.fromSecret(Keypair.random().secret(), ED25519_VERIFIER_ID);
  const extra = Ed25519Signer.fromSecret(Keypair.random().secret(), ED25519_VERIFIER_ID);
  await friendbot(deployer.publicKey());

  const kit = new SmartAccountKit({
    rpcUrl: RPC_URL,
    networkPassphrase: NETWORK_PASSPHRASE,
    accountWasmHash: ACCOUNT_WASM_HASH,
    webauthnVerifierAddress: WEBAUTHN_VERIFIER_ID,
    ed25519VerifierAddress: ED25519_VERIFIER_ID,
    storage: new MemoryStorage(),
  });

  const salt = crypto.getRandomValues(new Uint8Array(32));
  const walletId = deriveContractId(deployer.publicKey(), salt);
  const ctx: AdminContext = { walletId, admin, deployer };
  console.log('wallet:', walletId);

  const steps: Array<{ step: string; hash: string; ledger: number }> = [];
  const record = async (step: string, txHash: string) => {
    const tx = await server.getTransaction(txHash);
    if (tx.status !== 'SUCCESS') throw new Error(`${step} tx not successful: ${tx.status}`);
    steps.push({ step, hash: txHash, ledger: tx.ledger });
    console.log(`[${steps.length}] ${step}: ${txHash} (ledger ${tx.ledger})`);
  };

  // 1. deploy: default rule 0 (Default scope, admin signer, no policies)
  const deployTx = await SmartAccountClient.deploy(
    { signers: [admin.signer], policies: new Map<string, xdr.ScVal>() },
    {
      publicKey: deployer.publicKey(),
      wasmHash: ACCOUNT_WASM_HASH,
      salt,
      networkPassphrase: NETWORK_PASSPHRASE,
      rpcUrl: RPC_URL,
      timeoutInSeconds: 30,
    },
  );
  await deployTx.sign(contract.basicNodeSigner(deployer, NETWORK_PASSPHRASE));
  const deploySent = await deployTx.send();
  await record('deploy: rule 0 Default admin, no policies', deploySent.sendTransactionResponse?.hash ?? '');

  const wallet = new SmartAccountClient({
    contractId: walletId,
    networkPassphrase: NETWORK_PASSPHRASE,
    rpcUrl: RPC_URL,
  });
  const readRule = async (id: number) => (await wallet.get_context_rule({ context_rule_id: id })).result;
  const countRules = async () => Number((await wallet.get_context_rules_count()).result);
  const limitInstall = (limit: bigint) =>
    kit.convertPolicyParams('spending_limit', createSpendingLimitParams(limit, LEDGERS_PER_DAY));

  // 2. rule 1: CallContract(XLM), rogue signer, 5 XLM/day spending limit
  await record(
    'rule 1 added: CallContract XLM, rogue signer, 5 XLM/day spending limit',
    await signSubmitAdmin(
      await wallet.add_context_rule({
        context_type: { tag: 'CallContract', values: [XLM_SAC] },
        name: 'agent',
        valid_until: null,
        signers: [rogue.signer],
        policies: new Map([[SPENDING_LIMIT_POLICY_ID, limitInstall(50_000_000n)]]),
      }),
      ctx,
    ),
  );

  const setLimit = async (ruleId: number, amount: bigint) => {
    const rule = await readRule(ruleId);
    return signSubmitAdmin(
      await wallet.execute({
        target: SPENDING_LIMIT_POLICY_ID,
        target_fn: 'set_spending_limit',
        target_args: [
          nativeToScVal(amount, { type: 'i128' }),
          encodeContextRule(wallet, rule),
          xdr.ScVal.scvAddress(Address.fromString(walletId).toScAddress()),
        ],
      }),
      ctx,
    );
  };

  // 3. raise limit 5 -> 20 XLM
  await record('limit raised: rule 1, 5 -> 20 XLM', await setLimit(1, 200_000_000n));
  // 4. lower limit 20 -> 10 XLM
  await record('limit lowered: rule 1, 20 -> 10 XLM', await setLimit(1, 100_000_000n));

  // 5. add extra signer to rule 1
  await record(
    'signer added to rule 1: extra Ed25519 key',
    await signSubmitAdmin(await wallet.add_signer({ context_rule_id: 1, signer: extra.signer }), ctx),
  );
  const rule1 = await readRule(1);
  const rogueId = Number((await wallet.get_signer_id({ signer: rogue.signer })).result);
  const extraId = rule1.signer_ids.find((id) => id !== rogueId);
  if (extraId === undefined) throw new Error('could not find added signer id on rule 1');
  console.log(`  rogue signer id=${rogueId}, extra signer id=${extraId}`);

  // 6. remove the extra signer from rule 1
  await record(
    `signer removed from rule 1: signer_id ${extraId}`,
    await signSubmitAdmin(
      await wallet.remove_signer({ context_rule_id: 1, signer_id: extraId }),
      ctx,
    ),
  );

  // 7. rule 2: CallContract(XLM), extra signer, no policies
  await record(
    'rule 2 added: CallContract XLM, extra signer, no policies',
    await signSubmitAdmin(
      await wallet.add_context_rule({
        context_type: { tag: 'CallContract', values: [XLM_SAC] },
        name: 'temp',
        valid_until: null,
        signers: [extra.signer],
        policies: new Map<string, xdr.ScVal>(),
      }),
      ctx,
    ),
  );
  if ((await countRules()) !== 3) throw new Error('expected 3 rules');

  // 8. add spending-limit policy to rule 2
  await record(
    'policy added to rule 2: spending limit 1 XLM/day',
    await signSubmitAdmin(
      await wallet.add_policy({
        context_rule_id: 2,
        policy: SPENDING_LIMIT_POLICY_ID,
        install_param: limitInstall(10_000_000n),
      }),
      ctx,
    ),
  );
  const rule2WithPolicy = await readRule(2);
  const policyId = rule2WithPolicy.policy_ids[0];
  if (policyId === undefined) throw new Error('rule 2 has no policy after add_policy');
  console.log('  policy id on rule 2:', policyId);

  // 9. rename rule 2
  await record(
    'rule 2 renamed: temp -> renamed',
    await signSubmitAdmin(
      await wallet.update_context_rule_name({ context_rule_id: 2, name: 'renamed' }),
      ctx,
    ),
  );

  // 10. extend expiry of rule 2
  const latest = await server.getLatestLedger();
  const validUntil = latest.sequence + 100_000;
  await record(
    `rule 2 expiry set to ledger ${validUntil}`,
    await signSubmitAdmin(
      await wallet.update_context_rule_valid_until({ context_rule_id: 2, valid_until: validUntil }),
      ctx,
    ),
  );
  // 11. clear expiry of rule 2
  await record(
    'rule 2 expiry cleared (never)',
    await signSubmitAdmin(
      await wallet.update_context_rule_valid_until({ context_rule_id: 2, valid_until: null }),
      ctx,
    ),
  );

  // 12. remove policy from rule 2
  await record(
    `policy removed from rule 2: policy_id ${policyId}`,
    await signSubmitAdmin(
      await wallet.remove_policy({ context_rule_id: 2, policy_id: policyId }),
      ctx,
    ),
  );

  // 13. remove rule 2
  await record(
    'rule 2 removed',
    await signSubmitAdmin(await wallet.remove_context_rule({ context_rule_id: 2 }), ctx),
  );

  // 14. rule 3 with spending-limit policy, then removed directly (uninstall path)
  await record(
    'rule 3 added: CallContract XLM, extra signer, 2 XLM/day spending limit',
    await signSubmitAdmin(
      await wallet.add_context_rule({
        context_type: { tag: 'CallContract', values: [XLM_SAC] },
        name: 'temp2',
        valid_until: null,
        signers: [extra.signer],
        policies: new Map([[SPENDING_LIMIT_POLICY_ID, limitInstall(20_000_000n)]]),
      }),
      ctx,
    ),
  );
  const rule3 = await readRule(3);
  console.log('  rule 3:', JSON.stringify(rule3, jsonReplacer));
  await record(
    'rule 3 removed (with spending-limit policy attached)',
    await signSubmitAdmin(await wallet.remove_context_rule({ context_rule_id: 3 }), ctx),
  );

  // Read final policy state for rule 1 to sanity check the contract reads.
  const readAccount = new Account(Keypair.random().publicKey(), '0');
  const readTx = new TransactionBuilder(readAccount, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(
      Operation.invokeHostFunction({
        func: xdr.HostFunction.hostFunctionTypeInvokeContract(
          new xdr.InvokeContractArgs({
            contractAddress: Address.fromString(SPENDING_LIMIT_POLICY_ID).toScAddress(),
            functionName: 'get_spending_limit_data',
            args: [
              xdr.ScVal.scvU32(1),
              xdr.ScVal.scvAddress(Address.fromString(walletId).toScAddress()),
            ],
          }),
        ),
        auth: [],
      }),
    )
    .setTimeout(30)
    .build();
  const readSim = await server.simulateTransaction(readTx);
  if ('error' in readSim && readSim.error) throw new Error(`limit read failed: ${readSim.error}`);
  const retval = 'result' in readSim ? readSim.result?.retval : undefined;
  if (!retval) throw new Error('limit read returned no result');
  const limitData = scValToNative(retval) as { spending_limit: bigint; period_ledgers: number };
  console.log('rule 1 limit after harvest:', limitData.spending_limit.toString(), limitData.period_ledgers);
  if (BigInt(limitData.spending_limit) !== 100_000_000n) throw new Error('unexpected rule 1 limit');

  // Fetch all events for the wallet and policy contract from deploy ledger onward.
  const startLedger = steps[0]?.ledger;
  if (startLedger === undefined) throw new Error('no recorded steps');
  const latestAfter = await server.getLatestLedger();
  const fetched: Array<{
    id: string;
    type: string;
    ledger: number;
    ledgerClosedAt: string;
    txHash: string;
    contractId: string | undefined;
    topic: string[];
    value: string;
  }> = [];
  let cursor: string | undefined;
  for (;;) {
    const filters = [{ type: 'contract' as const, contractIds: [walletId, SPENDING_LIMIT_POLICY_ID] }];
    const res = await server.getEvents(
      cursor
        ? { cursor, filters, limit: 100 }
        : { startLedger, endLedger: latestAfter.sequence, filters, limit: 100 },
    );
    for (const e of res.events) {
      const contractId = e.contractId && typeof e.contractId === 'object' ? e.contractId.contractId() : e.contractId;
      fetched.push({
        id: e.id,
        type: e.type,
        ledger: e.ledger,
        ledgerClosedAt: e.ledgerClosedAt,
        txHash: e.txHash,
        contractId,
        topic: e.topic.map((t) => t.toXdr('base64')),
        value: e.value.toXdr('base64'),
      });
    }
    if (res.events.length < 100) break;
    cursor = res.cursor;
  }
  console.log(`fetched ${fetched.length} events from ledger ${startLedger} to ${latestAfter.sequence}`);

  const fixture = {
    recordedAt: new Date().toISOString(),
    network: 'testnet',
    rpcUrl: RPC_URL,
    networkPassphrase: NETWORK_PASSPHRASE,
    accountWasmHash: ACCOUNT_WASM_HASH,
    walletId,
    spendingLimitPolicyId: SPENDING_LIMIT_POLICY_ID,
    xlmSac: XLM_SAC,
    deployer: deployer.publicKey(),
    txHashes: steps.reduce<Record<string, string>>((acc, s) => ((acc[s.step] = s.hash), acc), {}),
    steps,
    events: fetched,
  };
  mkdirSync(dirname(FIXTURE_PATH), { recursive: true });
  writeFileSync(FIXTURE_PATH, `${JSON.stringify(fixture, null, 2)}\n`);
  console.log('wrote fixture:', FIXTURE_PATH);

  // Decoded event summary for docs/events.md.
  for (const e of fetched) {
    const topic = e.topic.map((t) => {
      const v = xdr.ScVal.fromXDR(t, 'base64');
      if (v.type === 'scvSymbol') return `symbol:${v.sym.toString()}`;
      if (v.type === 'scvU32') return `u32:${v.u32}`;
      if (v.type === 'scvAddress') return `address:${Address.fromScAddress(v.address).toString()}`;
      return `${v.type}`;
    });
    const val = xdr.ScVal.fromXDR(e.value, 'base64');
    const native = scValToNative(val);
    console.log(
      `EVENT ${e.txHash.slice(0, 8)} ${e.contractId === walletId ? 'account' : 'policy'} topics=[${topic.join(', ')}] value=${JSON.stringify(native, jsonReplacer)}`,
    );
  }
  console.log('HARVEST OK');
}

main().catch((err) => {
  console.error('HARVEST FAILED:', err);
  process.exit(1);
});
