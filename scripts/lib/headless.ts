/**
 * Shared testnet helpers for the headless demo and integration tests.
 * Testnet only: no mainnet support, no secrets stored or printed.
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
  rpc,
  scValToNative,
  xdr,
  type Transaction,
} from '@stellar/stellar-sdk';
import { Client as SmartAccountClient } from 'smart-account-kit-bindings';
import {
  Ed25519Signer,
  KNOWN_AUTH_DIGEST_SCHEMES,
  MemoryStorage,
  SmartAccountKit,
  buildDirectTokenTransfer,
  computeEntryAuthDigest,
  resimulateAndAssemble,
  signerToScVal,
} from 'smart-account-kit';

export const RPC_URL = 'https://soroban-testnet.stellar.org';
export const NETWORK_PASSPHRASE = 'Test SDF Network ; September 2015';
export const ACCOUNT_WASM_HASH =
  'c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1';
export const ED25519_VERIFIER_ID = 'CAAVTMCBXEIBPR64EAASKFXERVPYFZA2JYP5A3BG6PESWEFUJX5IHKN4';
export const WEBAUTHN_VERIFIER_ID = 'CC7EKIHQP3TN4CARQDND6CEOY2UXLWWC2X5GHTD5NLAT7BG5GPZIOM3F';
export const SPENDING_LIMIT_POLICY_ID = 'CC3CEYQAP6NPNFIYSWL5MVZRCPJZGWX4XO7WDEJOUVGO2FZX5OONYPA5';
export const XLM_SAC = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
export const LEDGERS_PER_DAY = 17_280;

export const server = new rpc.Server(RPC_URL);

export const explorerTx = (txHash: string) =>
  `https://stellar.expert/explorer/testnet/tx/${txHash}`;
export const explorerContract = (contractId: string) =>
  `https://stellar.expert/explorer/testnet/contract/${contractId}`;

export async function friendbot(address: string): Promise<string | null> {
  const res = await fetch(`https://friendbot.stellar.org?addr=${encodeURIComponent(address)}`);
  if (!res.ok) throw new Error(`friendbot failed: ${res.status} ${await res.text()}`);
  const text = await res.text();
  try {
    const parsed = JSON.parse(text) as { hash?: unknown };
    return typeof parsed.hash === 'string' ? parsed.hash : null;
  } catch {
    return null;
  }
}

async function waitForAccount(publicKey: string): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 15; attempt++) {
    try {
      await server.getAccount(publicKey);
      return;
    } catch (err) {
      lastError = err;
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(`account ${publicKey} not visible after friendbot: ${String(lastError)}`);
}

export function deriveContractId(deployer: string, salt: Uint8Array): string {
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

function authPayloadScVal(
  signers: Ed25519Signer[],
  signatures: Buffer[],
  ruleIds: number[],
): xdr.ScVal {
  const entries = signers
    .map((signer, index) => {
      const signature = signatures[index];
      if (signature === undefined) throw new Error('missing signer signature');
      return new xdr.ScMapEntry({
        key: signerToScVal(signer.signer),
        val: xdr.ScVal.scvBytes(signature),
      });
    })
    .sort((a, b) => Buffer.compare(a.key.toXdr(), b.key.toXdr()));
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('context_rule_ids'),
      val: xdr.ScVal.scvVec(ruleIds.map((id) => xdr.ScVal.scvU32(id))),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('signers'),
      val: xdr.ScVal.scvMap(entries),
    }),
  ]);
}

type AddressCredentials = {
  variant: 'v1' | 'v2' | 'delegates';
  creds: xdr.SorobanAddressCredentials;
  delegates?: xdr.SorobanAddressCredentialsWithDelegates['delegates'];
};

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

export async function submitAndPoll(tx: Transaction): Promise<string> {
  const sendRes = await server.sendTransaction(tx);
  if (sendRes.status === 'ERROR') {
    throw new Error(`submit failed: ${sendRes.errorResult?.toXdr('base64') ?? sendRes.status}`);
  }
  const polled = await server.pollTransaction(sendRes.hash, { attempts: 40 });
  if (polled.status !== 'SUCCESS') {
    throw new Error(`tx ${sendRes.hash} status ${polled.status}`);
  }
  return sendRes.hash;
}

/**
 * Sign every smart-account auth entry for `walletId` with the given Ed25519
 * signers under `ruleIds`, re-simulate with the deployer as fee payer, submit
 * and wait for success. Works for admin operations and direct token transfers.
 */
export async function signSubmitWalletTx(
  tx: { built?: Transaction },
  opts: { walletId: string; admins: Ed25519Signer[]; deployer: Keypair; ruleIds: number[] },
): Promise<string> {
  if (!tx.built) throw new Error('assembled transaction was not built');
  if (opts.admins.length === 0) throw new Error('at least one signer is required');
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
    if (address !== opts.walletId) return entry;
    const { authDigest } = computeEntryAuthDigest(
      NETWORK_PASSPHRASE,
      entry,
      expiration,
      opts.ruleIds,
      scheme,
    );
    const signatures = opts.admins.map((signer) => signer.signAuthDigest(authDigest));
    return withSignature(
      entry,
      expiration,
      authPayloadScVal(opts.admins, signatures, opts.ruleIds),
    );
  });

  const source = await server.getAccount(opts.deployer.publicKey());
  const finalTx = await resimulateAndAssemble(
    { rpc: server, networkPassphrase: NETWORK_PASSPHRASE, timeoutInSeconds: 30 },
    source,
    func,
    signedEntries,
  );
  finalTx.sign(opts.deployer);
  return submitAndPoll(finalTx);
}

/** Backwards-compatible single-admin wrapper used by existing helpers/tests. */
export async function signSubmitAdmin(
  tx: { built?: Transaction },
  opts: { walletId: string; admin: Ed25519Signer; deployer: Keypair; ruleIds: number[] },
): Promise<string> {
  return signSubmitWalletTx(tx, {
    walletId: opts.walletId,
    admins: [opts.admin],
    deployer: opts.deployer,
    ruleIds: opts.ruleIds,
  });
}

export type DeployedWallet = {
  deployer: Keypair;
  admin: Ed25519Signer;
  admins: Ed25519Signer[];
  walletId: string;
  wallet: SmartAccountClient;
  kit: SmartAccountKit;
  deployHash: string;
};

export async function deploySmartWallet(opts?: {
  adminSigners?: Ed25519Signer[];
}): Promise<DeployedWallet> {
  const deployer = Keypair.random();
  const admins =
    opts?.adminSigners ?? [Ed25519Signer.fromSecret(Keypair.random().secret(), ED25519_VERIFIER_ID)];
  const admin = admins[0];
  if (!admin) throw new Error('at least one admin signer is required');
  await friendbot(deployer.publicKey());
  await waitForAccount(deployer.publicKey());

  const salt = crypto.getRandomValues(new Uint8Array(32));
  const walletId = deriveContractId(deployer.publicKey(), salt);
  const deployTx = await SmartAccountClient.deploy(
    { signers: admins.map((signer) => signer.signer), policies: new Map<string, xdr.ScVal>() },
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
  if (!/^[0-9a-f]{64}$/.test(deployHash)) throw new Error(`deploy failed: ${deployHash}`);
  const polled = await server.pollTransaction(deployHash, { attempts: 40 });
  if (polled.status !== 'SUCCESS') throw new Error(`deploy tx ${deployHash} status ${polled.status}`);

  const wallet = new SmartAccountClient({
    contractId: walletId,
    networkPassphrase: NETWORK_PASSPHRASE,
    rpcUrl: RPC_URL,
  });
  const kit = new SmartAccountKit({
    rpcUrl: RPC_URL,
    networkPassphrase: NETWORK_PASSPHRASE,
    accountWasmHash: ACCOUNT_WASM_HASH,
    webauthnVerifierAddress: WEBAUTHN_VERIFIER_ID,
    ed25519VerifierAddress: ED25519_VERIFIER_ID,
    storage: new MemoryStorage(),
  });
  return { deployer, admin, admins, walletId, wallet, kit, deployHash };
}

function tokenTransferHostFunction(
  tokenContract: string,
  from: string,
  to: string,
  amountStroops: bigint,
): xdr.HostFunction {
  return xdr.HostFunction.hostFunctionTypeInvokeContract(
    new xdr.InvokeContractArgs({
      contractAddress: Address.fromString(tokenContract).toScAddress(),
      functionName: 'transfer',
      args: [
        xdr.ScVal.scvAddress(Address.fromString(from).toScAddress()),
        xdr.ScVal.scvAddress(Address.fromString(to).toScAddress()),
        xdr.ScVal.scvI128(
          new xdr.Int128Parts({
            hi: xdr.Int64.fromString((amountStroops >> 64n).toString()),
            lo: xdr.Uint64.fromString((amountStroops & 0xffffffffffffffffn).toString()),
          }),
        ),
      ],
    }),
  );
}

/** Transfer native XLM from a classic G account (the fee payer) to a contract wallet. */
export async function fundSmartWallet(opts: {
  deployer: Keypair;
  walletId: string;
  amountStroops: bigint;
}): Promise<string> {
  const source = await server.getAccount(opts.deployer.publicKey());
  const tx = new TransactionBuilder(source, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(
      Operation.invokeHostFunction({
        func: tokenTransferHostFunction(
          XLM_SAC,
          opts.deployer.publicKey(),
          opts.walletId,
          opts.amountStroops,
        ),
        auth: [],
      }),
    )
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(`fund simulation failed: ${sim.error}`);
  }
  const assembled = rpc.assembleTransaction(tx, sim).build();
  assembled.sign(opts.deployer);
  return submitAndPoll(assembled);
}

/** Build + sign + submit a direct token transfer authorized by a smart-account rule. */
export async function transferFromSmartAccount(opts: {
  walletId: string;
  ruleId: number;
  signers: Ed25519Signer[];
  tokenContract?: string;
  to: string;
  amountStroops: bigint;
  feePayer: Keypair;
}): Promise<string> {
  const tx = await buildDirectTokenTransfer(
    { rpc: server, networkPassphrase: NETWORK_PASSPHRASE, timeoutInSeconds: 30 },
    opts.tokenContract ?? XLM_SAC,
    opts.walletId,
    opts.to,
    opts.amountStroops,
  );
  return signSubmitWalletTx(tx, {
    walletId: opts.walletId,
    admins: opts.signers,
    deployer: opts.feePayer,
    ruleIds: [opts.ruleId],
  });
}

/** Read a SAC token balance for an account/contract via read-only simulation. */
export async function readTokenBalance(
  tokenContract: string,
  address: string,
): Promise<bigint> {
  const readAccount = new Account(Keypair.random().publicKey(), '0');
  const tx = new TransactionBuilder(readAccount, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(
      Operation.invokeHostFunction({
        func: xdr.HostFunction.hostFunctionTypeInvokeContract(
          new xdr.InvokeContractArgs({
            contractAddress: Address.fromString(tokenContract).toScAddress(),
            functionName: 'balance',
            args: [xdr.ScVal.scvAddress(Address.fromString(address).toScAddress())],
          }),
        ),
        auth: [],
      }),
    )
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(`balance simulation failed: ${sim.error}`);
  }
  const retval = 'result' in sim ? sim.result?.retval : undefined;
  if (!retval) throw new Error('balance returned no result');
  const native = scValToNative(retval);
  if (typeof native !== 'bigint') throw new Error(`unexpected balance value: ${String(native)}`);
  return native;
}
