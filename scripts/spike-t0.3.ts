/**
 * T0.3 spike: headless testnet wallet with an Ed25519 External admin signer.
 * Steps: deploy account -> add CallContract(XLM) rule with spending limit -> raise limit.
 * Prints transaction hashes. Not wired to watcher yet; replaces nothing.
 */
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

const RPC_URL = process.env.RPC_URL ?? 'https://soroban-testnet.stellar.org';
const NETWORK_PASSPHRASE = process.env.NETWORK_PASSPHRASE ?? 'Test SDF Network ; September 2015';
const ACCOUNT_WASM_HASH =
  process.env.ACCOUNT_WASM_HASH ??
  'c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1';
const ED25519_VERIFIER_ID =
  process.env.ED25519_VERIFIER_ID ?? 'CAAVTMCBXEIBPR64EAASKFXERVPYFZA2JYP5A3BG6PESWEFUJX5IHKN4';
const WEBAUTHN_VERIFIER_ID =
  process.env.WEBAUTHN_VERIFIER_ID ?? 'CC7EKIHQP3TN4CARQDND6CEOY2UXLWWC2X5GHTD5NLAT7BG5GPZIOM3F';
const SPENDING_LIMIT_POLICY_ID =
  process.env.SPENDING_LIMIT_POLICY_ID ?? 'CC3CEYQAP6NPNFIYSWL5MVZRCPJZGWX4XO7WDEJOUVGO2FZX5OONYPA5';
const XLM_SAC = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
const LEDGERS_PER_DAY = 17_280;

const server = new rpc.Server(RPC_URL);
const explorerTx = (h: string) => `https://stellar.expert/explorer/testnet/tx/${h}`;

function log(step: string, hashValue: string) {
  console.log(`${step}: ${hashValue}\n  ${explorerTx(hashValue)}`);
}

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

/** Encode AuthPayload for one Ed25519 External signer and one context rule id. */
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

type AddressCredentials = {
  variant: 'v1' | 'v2' | 'delegates';
  creds: xdr.SorobanAddressCredentials;
  delegates?: xdr.SorobanAddressCredentialsWithDelegates['delegates'];
};

/** Extract address credentials from any credential variant that carries them. */
function getAddressCredentials(entry: xdr.SorobanAuthorizationEntry): AddressCredentials | null {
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

/**
 * Return a copy of the entry with updated signature fields, preserving the
 * credential variant (V1/V2/AddressWithDelegates) that came back from simulation.
 */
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

/**
 * Sign smart-account auth entries in an AssembledTransaction with the Ed25519 admin,
 * then re-simulate, assemble, fee-sign with the deployer and submit.
 */
async function signSubmitAdmin(
  tx: { built?: Transaction },
  opts: { walletId: string; admin: Ed25519Signer; deployer: Keypair; ruleIds: number[] },
): Promise<string> {
  if (!tx.built) throw new Error('assembled transaction was not built');
  const op = tx.built.operations[0];
  if (!op || op.type !== 'invokeHostFunction') throw new Error('expected one invokeHostFunction op');
  const func = op.func;
  const authEntries = op.auth ?? [];
  const scheme = KNOWN_AUTH_DIGEST_SCHEMES[ACCOUNT_WASM_HASH];
  if (!scheme) throw new Error(`no known auth digest scheme for ${ACCOUNT_WASM_HASH}`);

  const latest = await server.getLatestLedger();
  const expiration = latest.sequence + 720;
  console.log(`  auth entries: ${authEntries.length}, scheme=${scheme}, expiration=${expiration}`);

  const signedEntries = authEntries.map((entry) => {
    const extracted = getAddressCredentials(entry);
    if (!extracted) {
      console.log(`  keeping ${entry.credentials.type} entry unchanged`);
      return entry;
    }
    const address = Address.fromScAddress(extracted.creds.address).toString();
    if (address !== opts.walletId) {
      console.log(`  keeping auth entry for ${address} unchanged`);
      return entry;
    }
    const { authDigest } = computeEntryAuthDigest(
      NETWORK_PASSPHRASE,
      entry,
      expiration,
      opts.ruleIds,
      scheme,
    );
    const signature = opts.admin.signAuthDigest(authDigest);
    return withSignature(entry, expiration, authPayloadScVal(opts.admin, signature, opts.ruleIds));
  });

  const source = await server.getAccount(opts.deployer.publicKey());
  const finalTx = await resimulateAndAssemble(
    { rpc: server, networkPassphrase: NETWORK_PASSPHRASE, timeoutInSeconds: 30 },
    source,
    func,
    signedEntries,
  );
  finalTx.sign(opts.deployer);
  const sendRes = await server.sendTransaction(finalTx);
  if (sendRes.status === 'ERROR') {
    throw new Error(`submit failed: ${sendRes.errorResult?.toXdr('base64') ?? sendRes.status}`);
  }
  const hashValue = sendRes.hash;
  const polled = await server.pollTransaction(hashValue, { attempts: 30 });
  if (polled.status !== 'SUCCESS') throw new Error(`tx ${hashValue} status ${polled.status}`);
  return hashValue;
}

async function readSpendingLimit(walletId: string, ruleId: number) {
  const readAccount = new Account(Keypair.random().publicKey(), '0');
  const tx = new TransactionBuilder(readAccount, {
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
              xdr.ScVal.scvU32(ruleId),
              xdr.ScVal.scvAddress(Address.fromString(walletId).toScAddress()),
            ],
          }),
        ),
        auth: [],
      }),
    )
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if ('error' in sim && sim.error) throw new Error(`get_spending_limit_data failed: ${sim.error}`);
  const retval = 'result' in sim ? sim.result?.retval : undefined;
  if (!retval) throw new Error('get_spending_limit_data returned no result');
  return scValToNative(retval) as { spending_limit: bigint; period_ledgers: number };
}

async function main() {
  const deployer = Keypair.random();
  const admin = Ed25519Signer.fromSecret(Keypair.random().secret(), ED25519_VERIFIER_ID);
  const rogue = Ed25519Signer.fromSecret(Keypair.random().secret(), ED25519_VERIFIER_ID);
  console.log('deployer:', deployer.publicKey());
  console.log('admin signer G-address (External ed25519 key):', admin.address);
  console.log('rogue signer G-address (External ed25519 key):', rogue.address);

  await friendbot(deployer.publicKey());
  console.log('friendbot funded deployer');

  // Pure helper for policy install params (no network used by this method).
  const kit = new SmartAccountKit({
    rpcUrl: RPC_URL,
    networkPassphrase: NETWORK_PASSPHRASE,
    accountWasmHash: ACCOUNT_WASM_HASH,
    webauthnVerifierAddress: WEBAUTHN_VERIFIER_ID,
    ed25519VerifierAddress: ED25519_VERIFIER_ID,
    storage: new MemoryStorage(),
  });

  // 1. Deploy smart account with Ed25519 admin as the only signer on the default rule.
  const salt = crypto.getRandomValues(new Uint8Array(32));
  const walletId = deriveContractId(deployer.publicKey(), salt);
  console.log('predicted wallet id:', walletId);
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
  const deployHash = deploySent.sendTransactionResponse?.hash ?? '';
  const deployPoll = await server.pollTransaction(deployHash, { attempts: 30 });
  if (deployPoll.status !== 'SUCCESS') throw new Error(`deploy failed: ${deployPoll.status}`);
  log(`1. deploy wallet ${walletId}`, deployHash);

  const wallet = new SmartAccountClient({
    contractId: walletId,
    networkPassphrase: NETWORK_PASSPHRASE,
    rpcUrl: RPC_URL,
  });

  // 2. Add a rule: CallContract(XLM) for the rogue key with a 5 XLM/day spending limit.
  const installParams = kit.convertPolicyParams(
    'spending_limit',
    createSpendingLimitParams(50_000_000n, LEDGERS_PER_DAY),
  );
  const addRuleTx = await wallet.add_context_rule({
    context_type: { tag: 'CallContract', values: [XLM_SAC] },
    name: 'spike',
    valid_until: null,
    signers: [rogue.signer],
    policies: new Map([[SPENDING_LIMIT_POLICY_ID, installParams]]),
  });
  const addHash = await signSubmitAdmin(addRuleTx, {
    walletId,
    admin,
    deployer,
    ruleIds: [0],
  });
  log('2. add_context_rule (CallContract XLM, rogue signer, 5 XLM/day)', addHash);

  const rulesCount = await wallet.get_context_rules_count();
  const count = Number(rulesCount.result);
  console.log('context rules count:', count);
  const ruleId = count - 1;
  const ruleTx = await wallet.get_context_rule({ context_rule_id: ruleId });
  const rule = ruleTx.result;
  console.log(
    'new rule:',
    JSON.stringify(rule, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)),
  );
  const before = await readSpendingLimit(walletId, ruleId);
  console.log(
    `rule #${ruleId} spending limit before:`,
    before.spending_limit.toString(),
    'period',
    before.period_ledgers,
  );

  // 3. Change the limit from 5 XLM to 20 XLM via the policy contract, routed through wallet.execute.
  const contextRuleType = xdr.ScSpecTypeDef.scSpecTypeUdt(
    new xdr.ScSpecTypeUdt({ name: 'ContextRule' }),
  );
  const encodedRule = wallet.spec.nativeToScVal(rule as ContextRule, contextRuleType);
  const setLimitTx = await wallet.execute({
    target: SPENDING_LIMIT_POLICY_ID,
    target_fn: 'set_spending_limit',
    target_args: [
      nativeToScVal(200_000_000n, { type: 'i128' }),
      encodedRule,
      xdr.ScVal.scvAddress(Address.fromString(walletId).toScAddress()),
    ],
  });
  const setHash = await signSubmitAdmin(setLimitTx, { walletId, admin, deployer, ruleIds: [0] });
  log('3. set_spending_limit 5 XLM -> 20 XLM', setHash);

  const after = await readSpendingLimit(walletId, ruleId);
  console.log(
    `rule #${ruleId} spending limit after:`,
    after.spending_limit.toString(),
    'period',
    after.period_ledgers,
  );
  if (BigInt(after.spending_limit) !== 200_000_000n) throw new Error('spending limit did not change');
  console.log('SPIKE OK');
}

main().catch((err) => {
  console.error('SPIKE FAILED:', err);
  process.exit(1);
});
