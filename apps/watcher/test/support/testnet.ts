import {
  Address,
  Keypair,
  StrKey,
  contract,
  hash,
  rpc,
  xdr,
  type Transaction,
} from '@stellar/stellar-sdk';
import { Client as SmartAccountClient } from 'smart-account-kit-bindings';
import {
  Ed25519Signer,
  KNOWN_AUTH_DIGEST_SCHEMES,
  MemoryStorage,
  SmartAccountKit,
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

export async function friendbot(address: string): Promise<void> {
  const res = await fetch(`https://friendbot.stellar.org?addr=${encodeURIComponent(address)}`);
  if (!res.ok) throw new Error(`friendbot failed: ${res.status} ${await res.text()}`);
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

export async function signSubmitAdmin(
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
  const polled = await server.pollTransaction(sendRes.hash, { attempts: 40 });
  if (polled.status !== 'SUCCESS') throw new Error(`tx ${sendRes.hash} status ${polled.status}`);
  return sendRes.hash;
}

export type DeployedWallet = {
  deployer: Keypair;
  admin: Ed25519Signer;
  walletId: string;
  wallet: SmartAccountClient;
  kit: SmartAccountKit;
  deployHash: string;
};

export async function deploySmartWallet(): Promise<DeployedWallet> {
  const deployer = Keypair.random();
  const admin = Ed25519Signer.fromSecret(Keypair.random().secret(), ED25519_VERIFIER_ID);
  await friendbot(deployer.publicKey());

  const salt = crypto.getRandomValues(new Uint8Array(32));
  const walletId = deriveContractId(deployer.publicKey(), salt);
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
  return { deployer, admin, walletId, wallet, kit, deployHash };
}
