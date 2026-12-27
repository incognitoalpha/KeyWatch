import { describe, expect, it } from 'vitest';
import type { RuleDetails } from '@keywatch/core';
import { TESTNET } from '../src/config';
import { ownerSignerIdsForCredential } from '../src/rules';

function keyDataHex(credentialIdBytes: Buffer): string {
  const publicKey = Buffer.alloc(65, 0x04);
  return Buffer.concat([publicKey, credentialIdBytes]).toString('hex');
}

describe('web owner signer matching', () => {
  it('finds the on-chain WebAuthn signer whose key data ends with the connected credential ID', () => {
    const credential = Buffer.from('keywatch-test-credential');
    const otherCredential = Buffer.from('keywatch-other-credential');
    const rules: RuleDetails[] = [
      {
        id: 0,
        name: 'multisig',
        contextType: { tag: 'Default' },
        signerIds: [0],
        policies: [],
        validUntil: null,
        signers: [
          {
            signerId: 0,
            kind: 'webauthn',
            verifierId: TESTNET.webauthnVerifierAddress,
            publicKey: keyDataHex(credential),
          },
        ],
      },
      {
        id: 1,
        name: 'rogue',
        contextType: { tag: 'CallContract', contractId: TESTNET.nativeTokenContract },
        signerIds: [1, 2],
        policies: [],
        validUntil: null,
        signers: [
          {
            signerId: 1,
            kind: 'ed25519',
            verifierId: TESTNET.ed25519VerifierAddress,
            publicKey: 'ab'.repeat(32),
          },
          {
            signerId: 2,
            kind: 'webauthn',
            verifierId: TESTNET.webauthnVerifierAddress,
            publicKey: keyDataHex(otherCredential),
          },
        ],
      },
    ];

    expect(ownerSignerIdsForCredential(rules, credential.toString('base64url'))).toEqual([0]);
    expect(ownerSignerIdsForCredential(rules, otherCredential.toString('base64url'))).toEqual([2]);
    expect(
      ownerSignerIdsForCredential(rules, Buffer.from('unknown-credential').toString('base64url')),
    ).toEqual([]);
  });
});
