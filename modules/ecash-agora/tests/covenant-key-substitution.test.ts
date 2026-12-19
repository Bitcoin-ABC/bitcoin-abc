// Copyright (c) 2026 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

import { expect, use } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import { ChronikClient } from 'chronik-client';
import {
    ALL_ANYONECANPAY_BIP143,
    ALL_BIP143,
    ALP_STANDARD,
    DEFAULT_DUST_SATS,
    Ecc,
    OP_1,
    P2PKHSignatory,
    SLP_NFT1_CHILD,
    SLP_NFT1_GROUP,
    Script,
    TxBuilder,
    Writer,
    WriterBytes,
    WriterLength,
    alpSend,
    emppScript,
    fromHex,
    pushBytesOp,
    pushNumberOp,
    sha256d,
    shaRmd160,
    slpGenesis,
    slpSend,
    writeTxOutput,
} from 'ecash-lib';
import { TestRunner } from 'ecash-lib/dist/test/testRunner.js';

import { Agora } from '../src/agora.js';
import { AgoraOneshot, AgoraOneshotAdSignatory } from '../src/oneshot.js';
import { toHex } from 'ecash-lib';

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

function forgeEcdsaKeySub(
    ecc: Ecc,
    z1Bytes: Uint8Array,
    z2Bytes: Uint8Array,
): { pk: Uint8Array; derSig: Uint8Array } {
    const z1 = BigInt('0x' + toHex(z1Bytes)) % SECP256K1_N;
    const z2 = BigInt('0x' + toHex(z2Bytes)) % SECP256K1_N;
    const k = 1n;
    const R = ecc.derivePubkey(bigintTo32Bytes(k));
    const r = BigInt('0x' + toHex(R.slice(1))) % SECP256K1_N;
    const d = mod(-(z1 + z2) * modInv(2n * r, SECP256K1_N), SECP256K1_N);
    let s = mod((z1 - z2) * modInv(2n * k, SECP256K1_N), SECP256K1_N);
    if (s > SECP256K1_N >> 1n) {
        s = SECP256K1_N - s;
    }
    return {
        pk: ecc.derivePubkey(bigintTo32Bytes(d)),
        derSig: derEncodeSig(r, s),
    };
}
import { makeAlpOffer } from './partial-helper-alp.js';

use(chaiAsPromised);

const NUM_COINS = 50;
const COIN_VALUE = 1000000n;

describe('Agora covenant ECDSA key-substitution regression', () => {
    let runner: TestRunner;
    let chronik: ChronikClient;
    const ecc = new Ecc();

    before(async () => {
        runner = await TestRunner.setup('setup_scripts/ecash-agora_base');
        chronik = runner.chronik;
        await runner.setupCoins(NUM_COINS, COIN_VALUE);
    });

    after(() => {
        runner.stop();
    });

    it('Rejects ECDSA key-substitution 0-XEC theft on AgoraPartial (ALP) while allowing valid Schnorr accept', async () => {
        const agora = new Agora(chronik);

        const makerSk = fromHex('31'.repeat(32));
        const makerPk = ecc.derivePubkey(makerSk);
        const makerPkh = shaRmd160(makerPk);
        const makerScript = Script.p2pkh(makerPkh);

        const attackerSk = fromHex('32'.repeat(32));
        const attackerPk = ecc.derivePubkey(attackerSk);
        const attackerPkh = shaRmd160(attackerPk);
        const attackerScript = Script.p2pkh(attackerPkh);

        // Fund maker and attacker from runner coins
        await runner.sendToScript(500000n, makerScript);
        await runner.sendToScript(500000n, attackerScript);
        const makerFuel = (
            await chronik
                .script('p2pkh', Buffer.from(makerPkh).toString('hex'))
                .utxos()
        ).utxos[0];

        const agoraPartial = await agora.selectParams({
            offeredAtoms: 1000n,
            priceNanoSatsPerAtom: 100_000_000_000n, // 100 sats/atom -> 100,000 sats total
            makerPk,
            minAcceptedAtoms: 1000n,
            tokenId: '00'.repeat(32),
            tokenProtocol: 'ALP',
            tokenType: ALP_STANDARD,
        });

        const offer = await makeAlpOffer({
            chronik,
            agoraPartial,
            makerSk,
            fuelInput: {
                input: {
                    prevOut: makerFuel.outpoint,
                    signData: {
                        sats: makerFuel.sats,
                        outputScript: makerScript,
                    },
                },
                signatory: P2PKHSignatory(makerSk, makerPk, ALL_BIP143),
            },
        });
        const tokenId = offer.token.tokenId;

        const attackerFuel = (
            await chronik
                .script('p2pkh', Buffer.from(attackerPkh).toString('hex'))
                .utxos()
        ).utxos[0];

        // Build a HONEST accept tx just to extract its valid preimage (z1, which pays maker 100,000 sats)
        const honestTxBuild = new TxBuilder({
            inputs: [
                {
                    input: offer.txBuilderInput,
                    signatory: (_ecc, input) => {
                        const preimage = input.sigHashPreimage(
                            ALL_ANYONECANPAY_BIP143,
                            0,
                        );
                        return Script.fromOps([pushBytesOp(preimage.bytes)]);
                    },
                },
                {
                    input: {
                        prevOut: attackerFuel.outpoint,
                        signData: {
                            sats: attackerFuel.sats,
                            outputScript: attackerScript,
                        },
                    },
                    signatory: P2PKHSignatory(
                        attackerSk,
                        attackerPk,
                        ALL_BIP143,
                    ),
                },
            ],
            outputs: [
                {
                    sats: 0n,
                    script: emppScript([
                        agoraPartial.adPushdata(),
                        alpSend(tokenId, ALP_STANDARD, [0n, 1000n]),
                    ]),
                },
                {
                    sats: agoraPartial.askedSats(1000n),
                    script: makerScript,
                },
                {
                    sats: DEFAULT_DUST_SATS,
                    script: attackerScript,
                },
                {
                    sats:
                        attackerFuel.sats -
                        agoraPartial.askedSats(1000n) -
                        3000n,
                    script: attackerScript,
                },
            ],
            locktime: agoraPartial.enforcedLockTime,
        });
        const honestDummy = honestTxBuild.sign();
        // Extract the fake preimage bytes (pays maker) and buyerOutputsSer
        const fakePreimageBytes = honestDummy.inputs[0].script!.ops().next();
        if (
            typeof fakePreimageBytes !== 'object' ||
            !('data' in fakePreimageBytes)
        ) {
            throw new Error('Expected push op');
        }
        const fakePreimage = fakePreimageBytes.data;
        const z1 = sha256d(fakePreimage);

        const serBuyerOutputs = (writer: Writer) => {
            for (const output of honestDummy.outputs.slice(2)) {
                writeTxOutput(output, writer);
            }
        };
        const wl = new WriterLength();
        serBuyerOutputs(wl);
        const wb = new WriterBytes(wl.length);
        serBuyerOutputs(wb);
        const fakeBuyerOutputsSer = wb.data;

        // Now build the THEFT tx: pays 0 XEC to maker, steals all 1000 tokens to attacker!
        const theftTxBuild = new TxBuilder({
            inputs: [
                {
                    input: offer.txBuilderInput,
                    signatory: (e, input) => {
                        const realPreimage = input.sigHashPreimage(
                            ALL_ANYONECANPAY_BIP143,
                            0,
                        );
                        const z2 = sha256d(realPreimage.bytes);
                        const { pk: forgedPk, derSig: forgedSig } =
                            forgeEcdsaKeySub(e, z1, z2);
                        expect(() =>
                            e.ecdsaVerify(forgedSig, z1, forgedPk),
                        ).to.not.throw();
                        expect(() =>
                            e.ecdsaVerify(forgedSig, z2, forgedPk),
                        ).to.not.throw();
                        return Script.fromOps([
                            pushBytesOp(forgedPk),
                            pushBytesOp(forgedSig),
                            pushBytesOp(fakeBuyerOutputsSer),
                            pushBytesOp(fakePreimage.slice(4 + 32 + 32)),
                            pushNumberOp(
                                agoraPartial.truncAtoms *
                                    agoraPartial.atomsScaleFactor,
                            ),
                            OP_1,
                            pushBytesOp(realPreimage.redeemScript.bytecode),
                        ]);
                    },
                },
                {
                    input: {
                        prevOut: attackerFuel.outpoint,
                        signData: {
                            sats: attackerFuel.sats,
                            outputScript: attackerScript,
                        },
                    },
                    signatory: P2PKHSignatory(
                        attackerSk,
                        attackerPk,
                        ALL_BIP143,
                    ),
                },
            ],
            outputs: [
                {
                    sats: 0n,
                    script: emppScript([
                        alpSend(tokenId, ALP_STANDARD, [1000n]),
                    ]),
                },
                {
                    // Attacker steals all 1000 tokens and pays 0 sats to maker
                    sats: attackerFuel.sats - 2000n,
                    script: attackerScript,
                },
            ],
            locktime: agoraPartial.enforcedLockTime,
        });
        const theftTx = theftTxBuild.sign();

        // bitcoind MUST reject the ECDSA key-substitution theft tx!
        let partialErr: Error | undefined;
        try {
            await chronik.broadcastTx(theftTx.ser());
        } catch (err) {
            partialErr = err as Error;
        }
        expect(partialErr).to.not.equal(undefined);
        expect(partialErr!.message).to.match(/OP_EQUALVERIFY/);

        // Verify a legitimate Schnorr accept still succeeds
        const validAcceptTx = offer.acceptTx({
            covenantSk: attackerSk,
            covenantPk: attackerPk,
            fuelInputs: [
                {
                    input: {
                        prevOut: attackerFuel.outpoint,
                        signData: {
                            sats: attackerFuel.sats,
                            outputScript: attackerScript,
                        },
                    },
                    signatory: P2PKHSignatory(
                        attackerSk,
                        attackerPk,
                        ALL_BIP143,
                    ),
                },
            ],
            recipientScript: attackerScript,
            acceptedAtoms: 1000n,
        });
        const acceptRes = await chronik.broadcastTx(validAcceptTx.ser());
        expect(acceptRes.txid).to.have.lengthOf(64);
    });

    it('Rejects ECDSA key-substitution 0-XEC theft on AgoraOneshot (SLP NFT) while allowing valid Schnorr accept', async () => {
        const agora = new Agora(chronik);

        const makerSk = fromHex('51'.repeat(32));
        const makerPk = ecc.derivePubkey(makerSk);
        const makerPkh = shaRmd160(makerPk);
        const makerScript = Script.p2pkh(makerPkh);

        const attackerSk = fromHex('52'.repeat(32));
        const attackerPk = ecc.derivePubkey(attackerSk);
        const attackerPkh = shaRmd160(attackerPk);
        const attackerScript = Script.p2pkh(attackerPkh);

        await runner.sendToScript(500000n, makerScript);
        await runner.sendToScript(500000n, attackerScript);

        const makerFuel = (
            await chronik
                .script('p2pkh', Buffer.from(makerPkh).toString('hex'))
                .utxos()
        ).utxos[0];

        // Create NFT group + child
        const groupTx = new TxBuilder({
            inputs: [
                {
                    input: {
                        prevOut: makerFuel.outpoint,
                        signData: {
                            sats: makerFuel.sats,
                            outputScript: makerScript,
                        },
                    },
                    signatory: P2PKHSignatory(makerSk, makerPk, ALL_BIP143),
                },
            ],
            outputs: [
                {
                    sats: 0n,
                    script: slpGenesis(
                        SLP_NFT1_GROUP,
                        { tokenTicker: 'GRP' },
                        1n,
                    ),
                },
                { sats: DEFAULT_DUST_SATS, script: makerScript },
                makerScript,
            ],
        }).sign({ feePerKb: 1000n, dustSats: DEFAULT_DUST_SATS });
        const groupTxid = (await chronik.broadcastTx(groupTx.ser())).txid;

        const childTx = new TxBuilder({
            inputs: [
                {
                    input: {
                        prevOut: { txid: groupTxid, outIdx: 1 },
                        signData: {
                            sats: DEFAULT_DUST_SATS,
                            outputScript: makerScript,
                        },
                    },
                    signatory: P2PKHSignatory(makerSk, makerPk, ALL_BIP143),
                },
                {
                    input: {
                        prevOut: { txid: groupTxid, outIdx: 2 },
                        signData: {
                            sats: groupTx.outputs[2].sats,
                            outputScript: makerScript,
                        },
                    },
                    signatory: P2PKHSignatory(makerSk, makerPk, ALL_BIP143),
                },
            ],
            outputs: [
                {
                    sats: 0n,
                    script: slpGenesis(
                        SLP_NFT1_CHILD,
                        { tokenTicker: 'NFT' },
                        1n,
                    ),
                },
                { sats: DEFAULT_DUST_SATS, script: makerScript },
                makerScript,
            ],
        }).sign({ feePerKb: 1000n, dustSats: DEFAULT_DUST_SATS });
        const nftTokenId = (await chronik.broadcastTx(childTx.ser())).txid;

        const agoraOneshot = new AgoraOneshot({
            enforcedOutputs: [
                {
                    sats: 0n,
                    script: slpSend(nftTokenId, SLP_NFT1_CHILD, [0n, 1n]),
                },
                {
                    sats: 50000n,
                    script: makerScript,
                },
            ],
            cancelPk: makerPk,
        });

        const adScript = agoraOneshot.adScript();
        const adP2sh = Script.p2sh(shaRmd160(adScript.bytecode));
        const offerScript = agoraOneshot.script();
        const offerP2sh = Script.p2sh(shaRmd160(offerScript.bytecode));

        // Setup ad UTXO
        const adSetupTx = new TxBuilder({
            inputs: [
                {
                    input: {
                        prevOut: { txid: nftTokenId, outIdx: 2 },
                        signData: {
                            sats: childTx.outputs[2].sats,
                            outputScript: makerScript,
                        },
                    },
                    signatory: P2PKHSignatory(makerSk, makerPk, ALL_BIP143),
                },
            ],
            outputs: [{ sats: 2000n, script: adP2sh }, makerScript],
        }).sign({ feePerKb: 1000n, dustSats: DEFAULT_DUST_SATS });
        const adSetupTxid = (await chronik.broadcastTx(adSetupTx.ser())).txid;

        // List oneshot offer
        const listTx = new TxBuilder({
            inputs: [
                {
                    input: {
                        prevOut: { txid: adSetupTxid, outIdx: 0 },
                        signData: {
                            sats: 2000n,
                            redeemScript: adScript,
                        },
                    },
                    signatory: AgoraOneshotAdSignatory(makerSk),
                },
                {
                    input: {
                        prevOut: { txid: nftTokenId, outIdx: 1 },
                        signData: {
                            sats: DEFAULT_DUST_SATS,
                            outputScript: makerScript,
                        },
                    },
                    signatory: P2PKHSignatory(makerSk, makerPk, ALL_BIP143),
                },
            ],
            outputs: [
                {
                    sats: 0n,
                    script: slpSend(nftTokenId, SLP_NFT1_CHILD, [1n]),
                },
                { sats: DEFAULT_DUST_SATS, script: offerP2sh },
            ],
        }).sign({ feePerKb: 1000n, dustSats: DEFAULT_DUST_SATS });
        await chronik.broadcastTx(listTx.ser());

        const offers = await agora.activeOffersByTokenId(nftTokenId);
        expect(offers).to.have.lengthOf(1);
        const offer = offers[0];

        const attackerFuel = (
            await chronik
                .script('p2pkh', Buffer.from(attackerPkh).toString('hex'))
                .utxos()
        ).utxos[0];

        // Extract honest preimage (z1, paying maker 50,000 sats)
        const honestDummy = new TxBuilder({
            inputs: [
                {
                    input: offer.txBuilderInput,
                    signatory: (_e, input) => {
                        const preimage = input.sigHashPreimage(
                            ALL_ANYONECANPAY_BIP143,
                            0,
                        );
                        return Script.fromOps([pushBytesOp(preimage.bytes)]);
                    },
                },
                {
                    input: {
                        prevOut: attackerFuel.outpoint,
                        signData: {
                            sats: attackerFuel.sats,
                            outputScript: attackerScript,
                        },
                    },
                    signatory: P2PKHSignatory(
                        attackerSk,
                        attackerPk,
                        ALL_BIP143,
                    ),
                },
            ],
            outputs: [
                ...agoraOneshot.enforcedOutputs,
                { sats: DEFAULT_DUST_SATS, script: attackerScript },
                {
                    sats: attackerFuel.sats - 50000n - 3000n,
                    script: attackerScript,
                },
            ],
        }).sign({ feePerKb: 1000n, dustSats: DEFAULT_DUST_SATS });
        const fakePreimageOp = honestDummy.inputs[0].script!.ops().next();
        if (typeof fakePreimageOp !== 'object' || !('data' in fakePreimageOp)) {
            throw new Error('Expected push op');
        }
        const fakePreimage = fakePreimageOp.data;
        const z1 = sha256d(fakePreimage);

        const serBuyerOutputs = (writer: Writer) => {
            for (const output of honestDummy.outputs.slice(2)) {
                writeTxOutput(output, writer);
            }
        };
        const wl = new WriterLength();
        serBuyerOutputs(wl);
        const wb = new WriterBytes(wl.length);
        serBuyerOutputs(wb);
        const fakeBuyerOutputsSer = wb.data;

        // Build 0-XEC theft tx for the NFT using ECDSA key-substitution
        const theftTx = new TxBuilder({
            inputs: [
                {
                    input: offer.txBuilderInput,
                    signatory: (e, input) => {
                        const realPreimage = input.sigHashPreimage(
                            ALL_ANYONECANPAY_BIP143,
                            0,
                        );
                        const z2 = sha256d(realPreimage.bytes);
                        const { pk: forgedPk, derSig: forgedSig } =
                            forgeEcdsaKeySub(e, z1, z2);
                        expect(() =>
                            e.ecdsaVerify(forgedSig, z1, forgedPk),
                        ).to.not.throw();
                        expect(() =>
                            e.ecdsaVerify(forgedSig, z2, forgedPk),
                        ).to.not.throw();
                        return Script.fromOps([
                            pushBytesOp(forgedPk),
                            pushBytesOp(forgedSig),
                            pushBytesOp(fakePreimage.slice(4 + 32 + 32)),
                            pushBytesOp(fakeBuyerOutputsSer),
                            OP_1,
                            pushBytesOp(realPreimage.redeemScript.bytecode),
                        ]);
                    },
                },
                {
                    input: {
                        prevOut: attackerFuel.outpoint,
                        signData: {
                            sats: attackerFuel.sats,
                            outputScript: attackerScript,
                        },
                    },
                    signatory: P2PKHSignatory(
                        attackerSk,
                        attackerPk,
                        ALL_BIP143,
                    ),
                },
            ],
            outputs: [
                {
                    sats: 0n,
                    script: slpSend(nftTokenId, SLP_NFT1_CHILD, [1n]),
                },
                {
                    sats: attackerFuel.sats - 2000n,
                    script: attackerScript,
                },
            ],
        }).sign({ feePerKb: 1000n, dustSats: DEFAULT_DUST_SATS });

        // bitcoind MUST reject the ECDSA key-substitution theft tx!
        await expect(chronik.broadcastTx(theftTx.ser())).to.be.rejectedWith(
            /OP_EQUALVERIFY/,
        );

        // Verify a legitimate Schnorr accept still succeeds
        const validAcceptTx = offer.acceptTx({
            covenantSk: attackerSk,
            covenantPk: attackerPk,
            fuelInputs: [
                {
                    input: {
                        prevOut: attackerFuel.outpoint,
                        signData: {
                            sats: attackerFuel.sats,
                            outputScript: attackerScript,
                        },
                    },
                    signatory: P2PKHSignatory(
                        attackerSk,
                        attackerPk,
                        ALL_BIP143,
                    ),
                },
            ],
            recipientScript: attackerScript,
        });
        const acceptRes = await chronik.broadcastTx(validAcceptTx.ser());
        expect(acceptRes.txid).to.have.lengthOf(64);
    });
});
