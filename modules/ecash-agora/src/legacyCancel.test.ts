// Copyright (c) 2026 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

import { expect } from 'chai';
import { ChronikClient, Token, Utxo } from 'chronik-client';
import {
    ALL_BIP143,
    ALP_STANDARD,
    DEFAULT_DUST_SATS,
    Ecc,
    P2PKHSignatory,
    SLP_NFT1_CHILD,
    Script,
    slpSend,
    WriterBytes,
    WriterLength,
    fromHex,
    shaRmd160,
    strToBytes,
    toHex,
    writeTxOutput,
} from 'ecash-lib';

import { Agora } from './agora.js';
import { AgoraOneshot } from './oneshot.js';
import { AgoraPartial } from './partial.js';

const ecc = new Ecc();
const MAKER_SK = fromHex('11'.repeat(32));
const MAKER_PK = ecc.derivePubkey(MAKER_SK);
const MAKER_PKH = shaRmd160(MAKER_PK);
const MAKER_P2PKH = Script.p2pkh(MAKER_PKH);
const FUEL_SK = fromHex('22'.repeat(32));
const FUEL_PK = ecc.derivePubkey(FUEL_SK);
const FUEL_P2PKH = Script.p2pkh(shaRmd160(FUEL_PK));
const TAKER_SK = fromHex('33'.repeat(32));
const TAKER_PK = ecc.derivePubkey(TAKER_SK);
const TAKER_P2PKH = Script.p2pkh(shaRmd160(TAKER_PK));

const TOKEN_ID = 'aa'.repeat(32);
const ONESHOT_HEX = toHex(strToBytes(AgoraOneshot.COVENANT_VARIANT));
const PARTIAL_HEX = toHex(strToBytes(AgoraPartial.COVENANT_VARIANT));
const PUBKEY_PREFIX = toHex(strToBytes('P'));

const ALP_TOKEN: Token = {
    tokenId: TOKEN_ID,
    tokenType: {
        protocol: 'ALP',
        type: 'ALP_TOKEN_TYPE_STANDARD',
        number: ALP_STANDARD,
    },
    atoms: 1000n,
    isMintBaton: false,
};

const SLP_NFT_TOKEN: Token = {
    tokenId: TOKEN_ID,
    tokenType: {
        protocol: 'SLP',
        type: 'SLP_TOKEN_TYPE_NFT1_CHILD',
        number: 65,
    },
    atoms: 1n,
    isMintBaton: false,
};

const makeChronikForUtxos = (utxos: Utxo[]): ChronikClient =>
    ({
        plugin: () => ({
            utxos: async () => ({
                pluginName: 'agora',
                group: '',
                utxos,
            }),
        }),
    }) as unknown as ChronikClient;

const makeFuelInput = () => ({
    input: {
        prevOut: { txid: 'ff'.repeat(32), outIdx: 0 },
        signData: {
            sats: 100000n,
            outputScript: FUEL_P2PKH,
        },
    },
    signatory: P2PKHSignatory(FUEL_SK, FUEL_PK, ALL_BIP143),
});

const u64LeHex = (value: bigint): string => {
    const w = new WriterBytes(8);
    w.putU64(value);
    return toHex(w.data);
};

const u32LeHex = (value: number): string => {
    const w = new WriterBytes(4);
    w.putU32(value);
    return toHex(w.data);
};

/** Extract the pushed redeemScript bytes from the end of a P2SH inputScript. */
const extractP2shRedeemScript = (inputScript: Script): Uint8Array => {
    const ops = inputScript.ops();
    let lastPush: Uint8Array | undefined;
    let op = ops.next();
    while (op !== undefined) {
        if (typeof op !== 'number') {
            lastPush = op.data;
        }
        op = ops.next();
    }
    if (lastPush === undefined) {
        throw new Error('No push op found in inputScript');
    }
    return lastPush;
};

describe('Cancel-only legacy pre-5.0 script fallback', () => {
    const agoraPartial = new AgoraPartial({
        truncAtoms: 1000n,
        numAtomsTruncBytes: 0,
        atomsScaleFactor: 1000000n,
        scaledTruncAtomsPerTruncSat: 1000000n,
        numSatsTruncBytes: 0,
        minAcceptedScaledTruncAtoms: 1000000n,
        makerPk: MAKER_PK,
        tokenId: TOKEN_ID,
        tokenProtocol: 'ALP',
        tokenType: ALP_STANDARD,
        scriptLen: 0x7f,
        enforcedLockTime: 500000001,
        dustSats: DEFAULT_DUST_SATS,
    });
    agoraPartial.updateScriptLen();

    const agoraOneshot = new AgoraOneshot({
        enforcedOutputs: [
            { sats: 0n, script: slpSend(TOKEN_ID, SLP_NFT1_CHILD, [0n, 1n]) },
            { sats: 50000n, script: MAKER_P2PKH },
        ],
        cancelPk: MAKER_PK,
    });

    const partialPluginData = (): string[] => [
        PARTIAL_HEX,
        '00', // numAtomsTruncBytes
        '00', // numSatsTruncBytes
        u64LeHex(agoraPartial.atomsScaleFactor),
        u64LeHex(agoraPartial.scaledTruncAtomsPerTruncSat),
        u64LeHex(agoraPartial.minAcceptedScaledTruncAtoms),
        u32LeHex(agoraPartial.enforcedLockTime),
    ];

    const oneshotPluginData = (): string[] => {
        const extraOutputs = agoraOneshot.enforcedOutputs.slice(1);
        const wl = new WriterLength();
        for (const out of extraOutputs) {
            writeTxOutput(out, wl);
        }
        const wb = new WriterBytes(wl.length);
        for (const out of extraOutputs) {
            writeTxOutput(out, wb);
        }
        return [ONESHOT_HEX, toHex(wb.data)];
    };

    it('script() always emits the patched 64-byte Schnorr-enforced script (+4 bytes over legacyScript())', () => {
        const patchedPartial = agoraPartial.script();
        const legacyPartial = agoraPartial.legacyScript();
        expect(patchedPartial.bytecode.length).to.equal(
            legacyPartial.bytecode.length + 4,
        );

        const patchedOneshot = agoraOneshot.script();
        const legacyOneshot = agoraOneshot.legacyScript();
        expect(patchedOneshot.bytecode.length).to.equal(
            legacyOneshot.bytecode.length + 4,
        );
    });

    it('cancels a legacy pre-5.0 AgoraPartial offer and refuses to accept it', async () => {
        const legacyScript = agoraPartial.legacyScript();
        const legacyP2sh = Script.p2sh(shaRmd160(legacyScript.bytecode));
        const utxo: Utxo = {
            outpoint: { txid: '11'.repeat(32), outIdx: 1 },
            blockHeight: 100,
            isCoinbase: false,
            sats: DEFAULT_DUST_SATS,
            script: legacyP2sh.toHex(),
            isFinal: true,
            plugins: {
                agora: {
                    data: partialPluginData(),
                    groups: [PUBKEY_PREFIX + toHex(MAKER_PK)],
                },
            },
            token: ALP_TOKEN,
        };

        const agora = new Agora(makeChronikForUtxos([utxo]));
        const offers = await agora.activeOffersByTokenId(TOKEN_ID);
        expect(offers).to.have.length(1);
        const offer = offers[0];

        // Legacy cancel script is populated, while txBuilderInput stays on the patched script.
        expect(offer.legacyCancelRedeemScript).to.deep.equal(legacyScript);
        expect(offer.txBuilderInput.signData?.redeemScript).to.deep.equal(
            agoraPartial.script(),
        );

        // Cancel tx uses the legacy redeemScript matching the legacy UTXO P2SH.
        const cancelTx = offer.cancelTx({
            cancelSk: MAKER_SK,
            fuelInputs: [makeFuelInput()],
            recipientScript: MAKER_P2PKH,
        });
        const cancelInput = cancelTx.inputs[1];
        const pushedRedeemScript = extractP2shRedeemScript(cancelInput.script!);
        expect(toHex(pushedRedeemScript)).to.equal(legacyScript.toHex());
        expect(Script.p2sh(shaRmd160(pushedRedeemScript)).toHex()).to.equal(
            utxo.script,
        );

        // Accepting a legacy offer is refused.
        expect(() =>
            offer.acceptTx({
                covenantSk: TAKER_SK,
                covenantPk: TAKER_PK,
                fuelInputs: [makeFuelInput()],
                recipientScript: TAKER_P2PKH,
                acceptedAtoms: 500n,
            }),
        ).to.throw('Cannot accept legacy pre-5.0 Agora offer');
    });

    it('cancels a legacy pre-5.0 AgoraOneshot offer and refuses to accept it', async () => {
        const legacyScript = agoraOneshot.legacyScript();
        const legacyP2sh = Script.p2sh(shaRmd160(legacyScript.bytecode));
        const utxo: Utxo = {
            outpoint: { txid: '22'.repeat(32), outIdx: 1 },
            blockHeight: 100,
            isCoinbase: false,
            sats: DEFAULT_DUST_SATS,
            script: legacyP2sh.toHex(),
            isFinal: true,
            plugins: {
                agora: {
                    data: oneshotPluginData(),
                    groups: [PUBKEY_PREFIX + toHex(MAKER_PK)],
                },
            },
            token: SLP_NFT_TOKEN,
        };

        const agora = new Agora(makeChronikForUtxos([utxo]));
        const offers = await agora.activeOffersByTokenId(TOKEN_ID);
        expect(offers).to.have.length(1);
        const offer = offers[0];

        expect(offer.legacyCancelRedeemScript).to.deep.equal(legacyScript);
        expect(offer.txBuilderInput.signData?.redeemScript).to.deep.equal(
            agoraOneshot.script(),
        );

        const cancelTx = offer.cancelTx({
            cancelSk: MAKER_SK,
            fuelInputs: [makeFuelInput()],
            recipientScript: MAKER_P2PKH,
        });
        const cancelInput = cancelTx.inputs[1];
        const pushedRedeemScript = extractP2shRedeemScript(cancelInput.script!);
        expect(toHex(pushedRedeemScript)).to.equal(legacyScript.toHex());
        expect(Script.p2sh(shaRmd160(pushedRedeemScript)).toHex()).to.equal(
            utxo.script,
        );

        expect(() =>
            offer.acceptTx({
                covenantSk: TAKER_SK,
                covenantPk: TAKER_PK,
                fuelInputs: [makeFuelInput()],
                recipientScript: TAKER_P2PKH,
            }),
        ).to.throw('Cannot accept legacy pre-5.0 Agora offer');
    });

    it('cancels new patched AgoraPartial and AgoraOneshot offers with the patched redeemScript', async () => {
        const patchedPartial = agoraPartial.script();
        const partialUtxo: Utxo = {
            outpoint: { txid: '33'.repeat(32), outIdx: 1 },
            blockHeight: 100,
            isCoinbase: false,
            sats: DEFAULT_DUST_SATS,
            script: Script.p2sh(shaRmd160(patchedPartial.bytecode)).toHex(),
            isFinal: true,
            plugins: {
                agora: {
                    data: partialPluginData(),
                    groups: [PUBKEY_PREFIX + toHex(MAKER_PK)],
                },
            },
            token: ALP_TOKEN,
        };

        const patchedOneshot = agoraOneshot.script();
        const oneshotUtxo: Utxo = {
            outpoint: { txid: '44'.repeat(32), outIdx: 1 },
            blockHeight: 100,
            isCoinbase: false,
            sats: DEFAULT_DUST_SATS,
            script: Script.p2sh(shaRmd160(patchedOneshot.bytecode)).toHex(),
            isFinal: true,
            plugins: {
                agora: {
                    data: oneshotPluginData(),
                    groups: [PUBKEY_PREFIX + toHex(MAKER_PK)],
                },
            },
            token: SLP_NFT_TOKEN,
        };

        const agora = new Agora(
            makeChronikForUtxos([partialUtxo, oneshotUtxo]),
        );
        const offers = await agora.activeOffersByTokenId(TOKEN_ID);
        expect(offers).to.have.length(2);

        for (const [idx, expectedScript] of [
            [0, patchedPartial] as const,
            [1, patchedOneshot] as const,
        ]) {
            const offer = offers[idx];
            expect(offer.legacyCancelRedeemScript).to.equal(undefined);
            const cancelTx = offer.cancelTx({
                cancelSk: MAKER_SK,
                fuelInputs: [makeFuelInput()],
                recipientScript: MAKER_P2PKH,
            });
            const pushedRedeemScript = extractP2shRedeemScript(
                cancelTx.inputs[1].script!,
            );
            expect(toHex(pushedRedeemScript)).to.equal(expectedScript.toHex());
        }
    });
});
