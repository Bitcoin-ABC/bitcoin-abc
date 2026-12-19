// Copyright (c) 2026 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

import { expect } from 'chai';
import {
    ALP_STANDARD,
    DEFAULT_DUST_SATS,
    Ecc,
    OP_CHECKDATASIGVERIFY,
    OP_DROP,
    OP_EQUALVERIFY,
    OP_SIZE,
    SLP_NFT1_CHILD,
    Script,
    fromHex,
    pushNumberOp,
    sha256d,
    slpSend,
    toHex,
} from 'ecash-lib';

import { AgoraOneshot } from './oneshot.js';
import { AgoraPartial } from './partial.js';

const SECP256K1_N =
    0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

function mod(a: bigint, m: bigint): bigint {
    return ((a % m) + m) % m;
}

function modInv(a: bigint, m: bigint): bigint {
    let t = 0n;
    let newT = 1n;
    let r = m;
    let newR = mod(a, m);
    while (newR !== 0n) {
        const q = r / newR;
        [t, newT] = [newT, t - q * newT];
        [r, newR] = [newR, r - q * newR];
    }
    if (r !== 1n) {
        throw new Error('Not invertible');
    }
    return mod(t, m);
}

function bigintTo32Bytes(n: bigint): Uint8Array {
    return fromHex(n.toString(16).padStart(64, '0'));
}

function derEncodeInt(n: bigint): Uint8Array {
    let hex = n.toString(16);
    if (hex.length % 2 !== 0) {
        hex = '0' + hex;
    }
    const bytes = fromHex(hex);
    if (bytes[0] & 0x80) {
        return new Uint8Array([0x00, ...bytes]);
    }
    return bytes;
}

function derEncodeSig(r: bigint, s: bigint): Uint8Array {
    const rBytes = derEncodeInt(r);
    const sBytes = derEncodeInt(s);
    const totalLen = 2 + rBytes.length + 2 + sBytes.length;
    return new Uint8Array([
        0x30,
        totalLen,
        0x02,
        rBytes.length,
        ...rBytes,
        0x02,
        sBytes.length,
        ...sBytes,
    ]);
}

/**
 * Construct an ECDSA key-substitution forgery (Q, DER(r, s)) that validates
 * two distinct 32-byte message hashes z1 != z2 simultaneously.
 */
export function forgeEcdsaKeySub(
    ecc: Ecc,
    z1Bytes: Uint8Array,
    z2Bytes: Uint8Array,
): { pk: Uint8Array; derSig: Uint8Array } {
    const z1 = BigInt('0x' + toHex(z1Bytes)) % SECP256K1_N;
    const z2 = BigInt('0x' + toHex(z2Bytes)) % SECP256K1_N;
    if (z1 === z2) {
        throw new Error('z1 and z2 must be distinct');
    }
    const k = 1n;
    const R = ecc.derivePubkey(bigintTo32Bytes(k));
    const r = BigInt('0x' + toHex(R.slice(1))) % SECP256K1_N;

    const d = mod(-(z1 + z2) * modInv(2n * r, SECP256K1_N), SECP256K1_N);
    let s = mod((z1 - z2) * modInv(2n * k, SECP256K1_N), SECP256K1_N);
    if (s > SECP256K1_N >> 1n) {
        s = SECP256K1_N - s;
    }

    const pk = ecc.derivePubkey(bigintTo32Bytes(d));
    const derSig = derEncodeSig(r, s);
    return { pk, derSig };
}

describe('Agora covenant Schnorr enforcement against ECDSA key-substitution', () => {
    const ecc = new Ecc();
    const makerPk = ecc.derivePubkey(fromHex('11'.repeat(32)));
    const tokenId = '22'.repeat(32);

    it('ECDSA key-substitution forges a single (Q, sig) for two distinct hashes, rejected as non-64-byte Schnorr', () => {
        const z1 = sha256d(new Uint8Array([1, 2, 3, 4]));
        const z2 = sha256d(new Uint8Array([5, 6, 7, 8]));
        const { pk, derSig } = forgeEcdsaKeySub(ecc, z1, z2);

        // The forged DER ECDSA signature validates BOTH distinct hashes
        expect(() => ecc.ecdsaVerify(derSig, z1, pk)).to.not.throw();
        expect(() => ecc.ecdsaVerify(derSig, z2, pk)).to.not.throw();
        // DER ECDSA signatures are not 64 bytes, so OP_SIZE 64 OP_EQUALVERIFY rejects them
        expect(derSig.length).to.not.equal(64);
    });

    it('AgoraPartial.script() enforces 64-byte Schnorr after OP_CHECKDATASIGVERIFY for ALP and SLP', () => {
        const guardHex = toHex(
            Script.fromOps([
                OP_CHECKDATASIGVERIFY,
                OP_DROP,
                OP_SIZE,
                pushNumberOp(64),
                OP_EQUALVERIFY,
            ]).bytecode,
        );

        for (const tokenProtocol of ['ALP', 'SLP'] as const) {
            const partial = new AgoraPartial({
                truncAtoms: 1000n,
                numAtomsTruncBytes: 0,
                atomsScaleFactor: 1000000n,
                scaledTruncAtomsPerTruncSat: 1000000n,
                numSatsTruncBytes: 0,
                minAcceptedScaledTruncAtoms: 1000000n,
                makerPk,
                tokenId,
                tokenProtocol,
                tokenType: tokenProtocol === 'ALP' ? ALP_STANDARD : 1,
                scriptLen: 0x7f,
                enforcedLockTime: 500000001,
                dustSats: DEFAULT_DUST_SATS,
            });
            partial.updateScriptLen();
            expect(toHex(partial.script().bytecode)).to.include(guardHex);
        }
    });

    it('AgoraOneshot.script() enforces 64-byte Schnorr after OP_CHECKDATASIGVERIFY', () => {
        const guardHex = toHex(
            Script.fromOps([
                OP_CHECKDATASIGVERIFY,
                OP_DROP,
                OP_SIZE,
                pushNumberOp(64),
                OP_EQUALVERIFY,
            ]).bytecode,
        );

        const oneshot = new AgoraOneshot({
            enforcedOutputs: [
                {
                    sats: 0n,
                    script: slpSend(tokenId, SLP_NFT1_CHILD, [0n, 1n]),
                },
                {
                    sats: 10000n,
                    script: Script.p2pkh(new Uint8Array(20).fill(0x33)),
                },
            ],
            cancelPk: makerPk,
        });
        expect(toHex(oneshot.script().bytecode)).to.include(guardHex);
    });
});
