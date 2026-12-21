// Copyright (c) 2026 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

import { ChronikClient, Tx, TxOutput as ChronikTxOutput } from 'chronik-client';
import { AgoraOneshot, AgoraPartial } from 'ecash-agora';
import {
    ALL_BIP143,
    ALP_STANDARD,
    Ecc,
    OP_1,
    P2PKHSignatory,
    SLP_NFT1_CHILD,
    SLP_FUNGIBLE,
    Script,
    TxOutput,
    alpSend,
    emppScript,
    fromHex,
    pushBytesOp,
    shaRmd160,
    slpSend,
    strToBytes,
    toHex,
    writeTxOutput,
    WriterBytes,
} from 'ecash-lib';
import { Wallet } from 'ecash-wallet';
import {
    findLegacyAgoraOffers,
    parseLegacyAgoraOfferFromTx,
} from 'components/Agora/legacyOffers';

const ecc = new Ecc();
const MAKER_SK = fromHex('11'.repeat(32));
const MAKER_PK = ecc.derivePubkey(MAKER_SK);
const OTHER_SK = fromHex('22'.repeat(32));
const OTHER_PK = ecc.derivePubkey(OTHER_SK);
const MAKER_P2PKH = Script.p2pkh(shaRmd160(MAKER_PK));
const TOKEN_ID =
    '0387947fd575db4fb19a3e322f635dec37fd192b5941625b66bc4b2c3008cbf0';

// Real-world unindexed legacy ALP partial offer tx 3316fd3ce896527050d90e185f29d3201a49c651d659999b098b991ec20f0c87
const REAL_LEGACY_ALP_TX: Tx = {
    txid: '3316fd3ce896527050d90e185f29d3201a49c651d659999b098b991ec20f0c87',
    version: 2,
    inputs: [],
    outputs: [
        {
            sats: 0n,
            outputScript:
                '6a504b41475230075041525449414c0000dd445ee1eb3901002b7eef6d250000009a241092daffff7fc0ac051e037f2237127ab4501ae6c1b15b4801e9bfd3ebe9367a14e755718f752e0bbfda3531534c5032000453454e44f0cb08302c4bbc665b6241592b19fd37ec5d632f323e9ab14fdb75d57f94870301626800000000',
        },
        {
            sats: 546n,
            outputScript: 'a9148b45c5d9ddaf090eb8f112576086380189c6d9da87',
            token: {
                tokenId: TOKEN_ID,
                tokenType: {
                    protocol: 'ALP',
                    type: 'ALP_TOKEN_TYPE_STANDARD',
                    number: ALP_STANDARD,
                },
                atoms: 26722n,
                isMintBaton: false,
                entryIdx: 0,
            },
        },
        {
            sats: 960n,
            outputScript: '76a914bb7aa28e7b4d0eafdf4ad9953d5a5517ff321a2f88ac',
        },
    ],
    lockTime: 0,
    timeFirstSeen: 1797735925,
    size: 495,
    isCoinbase: false,
    tokenEntries: [
        {
            tokenId: TOKEN_ID,
            tokenType: {
                protocol: 'ALP',
                type: 'ALP_TOKEN_TYPE_STANDARD',
                number: ALP_STANDARD,
            },
            txType: 'SEND',
            isInvalid: false,
            burnSummary: '',
            failedColorings: [],
            actualBurnAtoms: 0n,
            intentionalBurnAtoms: 0n,
            burnsMintBatons: false,
        },
    ],
    tokenFailedParsings: [],
    tokenStatus: 'TOKEN_STATUS_NORMAL',
    isFinal: true,
};
const REAL_LEGACY_ALP_MAKER_PK = fromHex(
    '037f2237127ab4501ae6c1b15b4801e9bfd3ebe9367a14e755718f752e0bbfda35',
);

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

const makeBasePartial = (tokenProtocol: 'ALP' | 'SLP'): AgoraPartial => {
    const partial = new AgoraPartial({
        truncAtoms: 1000n,
        numAtomsTruncBytes: 0,
        atomsScaleFactor: 1000n,
        scaledTruncAtomsPerTruncSat: 1000n,
        numSatsTruncBytes: 0,
        makerPk: MAKER_PK,
        minAcceptedScaledTruncAtoms: 1000n,
        tokenId: TOKEN_ID,
        tokenType: tokenProtocol === 'ALP' ? ALP_STANDARD : SLP_FUNGIBLE,
        tokenProtocol,
        scriptLen: 0x7f,
        enforcedLockTime: 123456,
        dustSats: 546n,
    });
    partial.updateScriptLen();
    return partial;
};

const makeAlpPartialTx = (
    partial: AgoraPartial,
    opts: {
        useLegacyP2sh: boolean;
        spent?: boolean;
        afterPartialAccept?: boolean;
        txid?: string;
    },
): Tx => {
    const covenantScript = opts.useLegacyP2sh
        ? partial.legacyScript()
        : partial.script();
    const p2shHex = toHex(
        Script.p2sh(shaRmd160(covenantScript.bytecode)).bytecode,
    );
    const opReturn = emppScript([
        partial.adPushdata(),
        alpSend(TOKEN_ID, ALP_STANDARD, [partial.offeredAtoms()]),
    ]);
    const offerOut: ChronikTxOutput = {
        sats: 546n,
        outputScript: p2shHex,
        spentBy: opts.spent ? { txid: 'aa'.repeat(32), outIdx: 0 } : undefined,
        token: {
            tokenId: TOKEN_ID,
            tokenType: {
                protocol: 'ALP',
                type: 'ALP_TOKEN_TYPE_STANDARD',
                number: ALP_STANDARD,
            },
            atoms: partial.offeredAtoms(),
            isMintBaton: false,
            entryIdx: 0,
        },
    };
    const outputs: ChronikTxOutput[] = opts.afterPartialAccept
        ? [
              { sats: 0n, outputScript: toHex(opReturn.bytecode) },
              { sats: 5000n, outputScript: toHex(MAKER_P2PKH.bytecode) },
              offerOut,
          ]
        : [{ sats: 0n, outputScript: toHex(opReturn.bytecode) }, offerOut];
    return {
        ...REAL_LEGACY_ALP_TX,
        txid: opts.txid ?? 'bb'.repeat(32),
        outputs,
    };
};

const makeSlpPartialTx = (
    partial: AgoraPartial,
    useLegacyP2sh: boolean,
): Tx => {
    const covenantScript = useLegacyP2sh
        ? partial.legacyScript()
        : partial.script();
    const p2shHex = toHex(
        Script.p2sh(shaRmd160(covenantScript.bytecode)).bytecode,
    );
    const adRedeem = partial.adScript();
    const adInputScript = Script.fromOps([
        pushBytesOp(strToBytes('AGR0')),
        pushBytesOp(strToBytes('PARTIAL')),
        pushBytesOp(adRedeem.bytecode),
    ]);
    return {
        ...REAL_LEGACY_ALP_TX,
        txid: 'cc'.repeat(32),
        inputs: [
            {
                prevOut: { txid: '01'.repeat(32), outIdx: 0 },
                inputScript: toHex(adInputScript.bytecode),
                sats: 546n,
                sequenceNo: 0xffffffff,
                outputScript: '',
            },
        ],
        outputs: [
            {
                sats: 0n,
                outputScript: toHex(
                    slpSend(TOKEN_ID, SLP_FUNGIBLE, [partial.offeredAtoms()])
                        .bytecode,
                ),
            },
            {
                sats: 546n,
                outputScript: p2shHex,
                token: {
                    tokenId: TOKEN_ID,
                    tokenType: {
                        protocol: 'SLP',
                        type: 'SLP_TOKEN_TYPE_FUNGIBLE',
                        number: SLP_FUNGIBLE,
                    },
                    atoms: partial.offeredAtoms(),
                    isMintBaton: false,
                    entryIdx: 0,
                },
            },
        ],
        tokenEntries: [
            {
                tokenId: TOKEN_ID,
                tokenType: {
                    protocol: 'SLP',
                    type: 'SLP_TOKEN_TYPE_FUNGIBLE',
                    number: SLP_FUNGIBLE,
                },
                txType: 'SEND',
                isInvalid: false,
                burnSummary: '',
                failedColorings: [],
                actualBurnAtoms: 0n,
                intentionalBurnAtoms: 0n,
                burnsMintBatons: false,
            },
        ],
    };
};

const makeSlpOneshotTx = (useLegacyP2sh: boolean): Tx => {
    const enforcedOutputs: TxOutput[] = [
        {
            sats: 0n,
            script: slpSend(TOKEN_ID, SLP_NFT1_CHILD, [0n, 1n]),
        },
        {
            sats: 10000n,
            script: MAKER_P2PKH,
        },
    ];
    const oneshot = new AgoraOneshot({
        enforcedOutputs,
        cancelPk: MAKER_PK,
    });
    const covenantScript = useLegacyP2sh
        ? oneshot.legacyScript()
        : oneshot.script();
    const p2shHex = toHex(
        Script.p2sh(shaRmd160(covenantScript.bytecode)).bytecode,
    );
    const writer = new WriterBytes(8 + 1 + MAKER_P2PKH.bytecode.length);
    writeTxOutput(enforcedOutputs[1], writer);
    const adRedeem = oneshot.adScript();
    const adInputScript = Script.fromOps([
        pushBytesOp(strToBytes('AGR0')),
        pushBytesOp(strToBytes('ONESHOT')),
        pushBytesOp(adRedeem.bytecode),
    ]);
    return {
        ...REAL_LEGACY_ALP_TX,
        txid: 'dd'.repeat(32),
        inputs: [
            {
                prevOut: { txid: '02'.repeat(32), outIdx: 0 },
                inputScript: toHex(adInputScript.bytecode),
                sats: 546n,
                sequenceNo: 0xffffffff,
                outputScript: '',
            },
        ],
        outputs: [
            {
                sats: 0n,
                outputScript: toHex(
                    slpSend(TOKEN_ID, SLP_NFT1_CHILD, [1n]).bytecode,
                ),
            },
            {
                sats: 546n,
                outputScript: p2shHex,
                token: {
                    tokenId: TOKEN_ID,
                    tokenType: {
                        protocol: 'SLP',
                        type: 'SLP_TOKEN_TYPE_NFT1_CHILD',
                        number: SLP_NFT1_CHILD,
                    },
                    atoms: 1n,
                    isMintBaton: false,
                    entryIdx: 0,
                },
            },
        ],
        tokenEntries: [
            {
                tokenId: TOKEN_ID,
                tokenType: {
                    protocol: 'SLP',
                    type: 'SLP_TOKEN_TYPE_NFT1_CHILD',
                    number: SLP_NFT1_CHILD,
                },
                txType: 'SEND',
                isInvalid: false,
                burnSummary: '',
                failedColorings: [],
                actualBurnAtoms: 0n,
                intentionalBurnAtoms: 0n,
                burnsMintBatons: false,
            },
        ],
    };
};

describe('legacyOffers', () => {
    it('detects the real-world unindexed legacy ALP partial offer tx', () => {
        const offer = parseLegacyAgoraOfferFromTx(
            REAL_LEGACY_ALP_TX,
            REAL_LEGACY_ALP_MAKER_PK,
        );
        expect(offer).toBeDefined();
        expect(offer?.variant.type).toBe('PARTIAL');
        expect(offer?.outpoint).toEqual({
            txid: REAL_LEGACY_ALP_TX.txid,
            outIdx: 1,
        });
        expect(offer?.token.atoms).toBe(26722n);
        expect(offer?.legacyCancelRedeemScript).toBeDefined();
    });

    it('detects unspent legacy ALP partial offers at output 1 and output 2 (after partial accept)', () => {
        const partial = makeBasePartial('ALP');
        const initialTx = makeAlpPartialTx(partial, { useLegacyP2sh: true });
        const initialOffer = parseLegacyAgoraOfferFromTx(initialTx, MAKER_PK);
        expect(initialOffer).toBeDefined();
        expect(initialOffer?.outpoint.outIdx).toBe(1);
        expect(initialOffer?.legacyCancelRedeemScript).toBeDefined();

        const afterPartialTx = makeAlpPartialTx(partial, {
            useLegacyP2sh: true,
            afterPartialAccept: true,
        });
        const afterPartialOffer = parseLegacyAgoraOfferFromTx(
            afterPartialTx,
            MAKER_PK,
        );
        expect(afterPartialOffer).toBeDefined();
        expect(afterPartialOffer?.outpoint.outIdx).toBe(2);
    });

    it('detects unspent legacy SLP partial and SLP oneshot offers', () => {
        const slpPartial = makeBasePartial('SLP');
        const slpTx = makeSlpPartialTx(slpPartial, true);
        const slpOffer = parseLegacyAgoraOfferFromTx(slpTx, MAKER_PK);
        expect(slpOffer).toBeDefined();
        expect(slpOffer?.variant.type).toBe('PARTIAL');
        expect(slpOffer?.legacyCancelRedeemScript).toBeDefined();

        const oneshotTx = makeSlpOneshotTx(true);
        const oneshotOffer = parseLegacyAgoraOfferFromTx(oneshotTx, MAKER_PK);
        expect(oneshotOffer).toBeDefined();
        expect(oneshotOffer?.variant.type).toBe('ONESHOT');
        expect(oneshotOffer?.legacyCancelRedeemScript).toBeDefined();
    });

    it('ignores patched 5.0 offers, spent legacy offers, and offers owned by other keys', () => {
        const alpPartial = makeBasePartial('ALP');
        const slpPartial = makeBasePartial('SLP');

        // Patched 5.0 offers must NOT match
        expect(
            parseLegacyAgoraOfferFromTx(
                makeAlpPartialTx(alpPartial, { useLegacyP2sh: false }),
                MAKER_PK,
            ),
        ).toBeUndefined();
        expect(
            parseLegacyAgoraOfferFromTx(
                makeSlpPartialTx(slpPartial, false),
                MAKER_PK,
            ),
        ).toBeUndefined();
        expect(
            parseLegacyAgoraOfferFromTx(makeSlpOneshotTx(false), MAKER_PK),
        ).toBeUndefined();

        // Spent legacy offer must NOT match
        expect(
            parseLegacyAgoraOfferFromTx(
                makeAlpPartialTx(alpPartial, {
                    useLegacyP2sh: true,
                    spent: true,
                }),
                MAKER_PK,
            ),
        ).toBeUndefined();

        // Different wallet pubkey must NOT match
        expect(
            parseLegacyAgoraOfferFromTx(
                makeAlpPartialTx(alpPartial, { useLegacyP2sh: true }),
                OTHER_PK,
            ),
        ).toBeUndefined();
    });

    it('builds a valid maker-signed cancel tx using legacyCancelRedeemScript and blocks acceptTx', () => {
        const partial = makeBasePartial('ALP');
        const tx = makeAlpPartialTx(partial, { useLegacyP2sh: true });
        const offer = parseLegacyAgoraOfferFromTx(tx, MAKER_PK)!;
        expect(offer).toBeDefined();

        const cancelTx = offer.cancelTx({
            cancelSk: MAKER_SK,
            fuelInputs: [
                {
                    input: {
                        prevOut: { txid: 'ff'.repeat(32), outIdx: 0 },
                        signData: {
                            sats: 10000n,
                            outputScript: MAKER_P2PKH,
                        },
                    },
                    signatory: P2PKHSignatory(MAKER_SK, MAKER_PK, ALL_BIP143),
                },
            ],
            recipientScript: MAKER_P2PKH,
        });

        const redeemScript = extractP2shRedeemScript(
            cancelTx.inputs[1].script!,
        );
        expect(toHex(redeemScript)).toBe(
            toHex(partial.legacyScript().bytecode),
        );

        expect(() =>
            offer.acceptTx({
                covenantSk: OTHER_SK,
                covenantPk: OTHER_PK,
                fuelInputs: [],
                recipientScript: MAKER_P2PKH,
                acceptedAtoms: 1000n,
            }),
        ).toThrow('Cannot accept legacy pre-5.0 Agora offer');
    });

    it('detects legacy SLP partial remainder after partial purchase (OP_1 in inputScript, output 2)', () => {
        const slpPartial = makeBasePartial('SLP');
        const legacyScript = slpPartial.legacyScript();
        const legacyP2shHex = toHex(
            Script.p2sh(shaRmd160(legacyScript.bytecode)).bytecode,
        );
        // Simulate pre-5.0 SLP partial purchase inputScript containing OP_1
        // (is_purchase = true) plus the previous covenant redeemScript
        const purchaseInputScript = Script.fromOps([
            pushBytesOp(strToBytes('AGR0')),
            pushBytesOp(strToBytes('PARTIAL')),
            OP_1,
            pushBytesOp(legacyScript.bytecode),
        ]);
        const partialPurchaseTx: Tx = {
            ...REAL_LEGACY_ALP_TX,
            txid: 'ee'.repeat(32),
            inputs: [
                {
                    prevOut: { txid: '03'.repeat(32), outIdx: 1 },
                    inputScript: toHex(purchaseInputScript.bytecode),
                    sats: 546n,
                    sequenceNo: 0xffffffff,
                    outputScript: legacyP2shHex,
                },
            ],
            outputs: [
                {
                    sats: 0n,
                    outputScript: toHex(
                        slpSend(TOKEN_ID, SLP_FUNGIBLE, [
                            0n,
                            slpPartial.offeredAtoms(),
                            500n,
                        ]).bytecode,
                    ),
                },
                {
                    sats: 10000n,
                    outputScript: toHex(MAKER_P2PKH.bytecode),
                },
                {
                    sats: 546n,
                    outputScript: legacyP2shHex,
                    token: {
                        tokenId: TOKEN_ID,
                        tokenType: {
                            protocol: 'SLP',
                            type: 'SLP_TOKEN_TYPE_FUNGIBLE',
                            number: SLP_FUNGIBLE,
                        },
                        atoms: slpPartial.offeredAtoms(),
                        isMintBaton: false,
                        entryIdx: 0,
                    },
                },
            ],
            tokenEntries: [
                {
                    tokenId: TOKEN_ID,
                    tokenType: {
                        protocol: 'SLP',
                        type: 'SLP_TOKEN_TYPE_FUNGIBLE',
                        number: SLP_FUNGIBLE,
                    },
                    txType: 'SEND',
                    isInvalid: false,
                    burnSummary: '',
                    failedColorings: [],
                    actualBurnAtoms: 0n,
                    intentionalBurnAtoms: 0n,
                    burnsMintBatons: false,
                },
            ],
        };

        const offer = parseLegacyAgoraOfferFromTx(partialPurchaseTx, MAKER_PK);
        expect(offer).toBeDefined();
        expect(offer?.variant.type).toBe('PARTIAL');
        expect(offer?.outpoint).toEqual({
            txid: partialPurchaseTx.txid,
            outIdx: 2,
        });
        expect(offer?.legacyCancelRedeemScript).toBeDefined();
    });

    it('returns empty array with zero chronik.tx calls when agora plugin has no utxos for pubkey', async () => {
        const utxosMock = jest.fn().mockResolvedValue({ utxos: [] });
        const pluginMock = jest.fn(() => ({ utxos: utxosMock }));
        const txMock = jest.fn();
        const mockChronik = {
            plugin: pluginMock,
            tx: txMock,
        } as unknown as ChronikClient;

        const wallet = Wallet.fromSk(MAKER_SK, mockChronik);
        const offers = await findLegacyAgoraOffers(mockChronik, wallet);

        expect(pluginMock).toHaveBeenCalledWith('agora');
        expect(utxosMock).toHaveBeenCalledWith('50' + toHex(MAKER_PK));
        expect(txMock).not.toHaveBeenCalled();
        expect(offers).toEqual([]);
    });

    it('filters patched 5.0 offers and deduplicates txids via agora plugin lookup', async () => {
        const partial = makeBasePartial('ALP');
        const legacyAlpTx = makeAlpPartialTx(partial, {
            useLegacyP2sh: true,
            txid: '11'.repeat(32),
        });
        const patchedAlpTx = makeAlpPartialTx(partial, {
            useLegacyP2sh: false,
            txid: '22'.repeat(32),
        });
        const legacyOneshotTx = makeSlpOneshotTx(true);

        const utxosMock = jest.fn().mockResolvedValue({
            utxos: [
                { outpoint: { txid: legacyAlpTx.txid, outIdx: 1 } },
                { outpoint: { txid: patchedAlpTx.txid, outIdx: 1 } },
                // Duplicate txid should only fetch chronik.tx once
                { outpoint: { txid: legacyAlpTx.txid, outIdx: 1 } },
                { outpoint: { txid: legacyOneshotTx.txid, outIdx: 1 } },
            ],
        });
        const txMap = new Map<string, Tx>([
            [legacyAlpTx.txid, legacyAlpTx],
            [patchedAlpTx.txid, patchedAlpTx],
            [legacyOneshotTx.txid, legacyOneshotTx],
        ]);
        const txMock = jest.fn(async (txid: string) => txMap.get(txid)!);
        const mockChronik = {
            plugin: jest.fn(() => ({ utxos: utxosMock })),
            tx: txMock,
        } as unknown as ChronikClient;

        const wallet = Wallet.fromSk(MAKER_SK, mockChronik);
        const offers = await findLegacyAgoraOffers(mockChronik, wallet);

        expect(utxosMock).toHaveBeenCalledWith('50' + toHex(MAKER_PK));
        expect(txMock).toHaveBeenCalledTimes(3);
        expect(offers).toHaveLength(2);
        expect(offers.map(o => o.outpoint.txid)).toEqual([
            legacyAlpTx.txid,
            legacyOneshotTx.txid,
        ]);
    });
});
