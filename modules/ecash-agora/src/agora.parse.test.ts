// Copyright (c) 2026 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

import { expect } from 'chai';
import { ChronikClient, PluginEntry, Token, Tx, Utxo } from 'chronik-client';
import {
    DEFAULT_DUST_SATS,
    OP_0,
    OP_1,
    Script,
    WriterBytes,
    WriterLength,
    fromHex,
    strToBytes,
    toHex,
    writeTxOutput,
} from 'ecash-lib';

import { Agora } from './agora.js';
import { AgoraOneshot } from './oneshot.js';
import { AgoraPartial } from './partial.js';
import { DUMMY_KEYPAIR } from './inputs.js';

const TOKEN_ID = '11'.repeat(32);
const TOKEN_Y = '22'.repeat(32);
const CANCEL_PK_HEX = toHex(DUMMY_KEYPAIR.pk);
const ONESHOT_HEX = toHex(strToBytes(AgoraOneshot.COVENANT_VARIANT));
const PARTIAL_HEX = toHex(strToBytes(AgoraPartial.COVENANT_VARIANT));
const PUBKEY_PREFIX = toHex(strToBytes('P'));
const MAKER_SCRIPT = Script.p2pkh(fromHex('11'.repeat(20)));
const TAKER_P2PKH = Script.p2pkh(fromHex('33'.repeat(20)));
const TAKER_P2SH = Script.p2sh(fromHex('44'.repeat(20)));
const SLP_TOKEN: Token = {
    tokenId: TOKEN_ID,
    tokenType: {
        protocol: 'SLP',
        type: 'SLP_TOKEN_TYPE_NFT1_CHILD',
        number: 65,
    },
    atoms: 1n,
    isMintBaton: false,
};

const serializeExtraOutputs = (
    outputs: Parameters<typeof writeTxOutput>[0][],
): string => {
    const writerLength = new WriterLength();
    for (const output of outputs) {
        writeTxOutput(output, writerLength);
    }
    const writer = new WriterBytes(writerLength.length);
    for (const output of outputs) {
        writeTxOutput(output, writer);
    }
    return toHex(writer.data);
};

const validExtraOutputsSer = serializeExtraOutputs([
    { sats: 80000n, script: MAKER_SCRIPT },
]);

// Truncated tail: enough leftover bytes to enter the parse loop, not enough
// for readTxOutput (readU64) to finish.
const truncatedExtraOutputsSer = validExtraOutputsSer.slice(0, 8);

const agoraPlugin = (extraOutputsSerHex: string): PluginEntry => ({
    data: [ONESHOT_HEX, extraOutputsSerHex],
    groups: [PUBKEY_PREFIX + CANCEL_PK_HEX],
});

const oneshotUtxo = (extraOutputsSerHex: string, txid: string): Utxo => ({
    outpoint: { txid, outIdx: 1 },
    blockHeight: 100,
    isCoinbase: false,
    sats: 546n,
    script: Script.p2sh(fromHex('22'.repeat(20))).toHex(),
    isFinal: true,
    plugins: { agora: agoraPlugin(extraOutputsSerHex) },
    token: SLP_TOKEN,
});

const canceledHistoricTx = (extraOutputsSerHex: string, txid: string): Tx =>
    ({
        txid,
        version: 2,
        inputs: [
            {
                prevOut: { txid: 'aa'.repeat(32), outIdx: 1 },
                // Last-but-one op is OP_0 => canceled (skips takenInfo).
                inputScript: Script.fromOps([OP_0, OP_1]).toHex(),
                outputScript: Script.p2sh(fromHex('22'.repeat(20))).toHex(),
                sats: 546n,
                sequenceNo: 0xffffffff,
                token: SLP_TOKEN,
                plugins: { agora: agoraPlugin(extraOutputsSerHex) },
            },
        ],
        outputs: [],
        lockTime: 0,
        timeFirstSeen: 0,
        size: 1,
        isCoinbase: false,
        tokenEntries: [],
        tokenFailedParsings: [],
        tokenStatus: 'TOKEN_STATUS_NORMAL',
        isFinal: true,
        block: {
            height: 100,
            hash: 'bb'.repeat(32),
            timestamp: 1,
        },
    }) as Tx;

const mockChronik = (plugin: {
    utxos?: (groupHex: string) => Promise<{ utxos: Utxo[] }>;
    confirmedTxs?: (
        groupHex: string,
        page?: number,
        pageSize?: number,
    ) => Promise<{ txs: Tx[]; numPages: number; numTxs: number }>;
}): ChronikClient =>
    ({
        plugin: () => plugin,
    }) as unknown as ChronikClient;

describe('Agora offer-group parse robustness', () => {
    it('Keeps readable ONESHOT offers when another utxo extra_outputs_ser does not parse', async () => {
        const good = oneshotUtxo(validExtraOutputsSer, '01'.repeat(32));
        const unreadable = oneshotUtxo(
            truncatedExtraOutputsSer,
            '02'.repeat(32),
        );
        const agora = new Agora(
            mockChronik({
                utxos: async () => ({ utxos: [good, unreadable] }),
            }),
        );

        const offers = await agora.activeOffersByTokenId(TOKEN_ID);
        expect(offers).to.have.length(1);
        expect(offers[0].outpoint.txid).to.equal(good.outpoint.txid);
        expect(offers[0].status).to.equal('OPEN');
        expect(offers[0].variant.type).to.equal('ONESHOT');
    });

    it('Keeps readable historic offers when a canceled covenant extra_outputs_ser does not parse', async () => {
        const goodTx = canceledHistoricTx(
            validExtraOutputsSer,
            '03'.repeat(32),
        );
        const unreadableTx = canceledHistoricTx(
            truncatedExtraOutputsSer,
            '04'.repeat(32),
        );
        const agora = new Agora(
            mockChronik({
                confirmedTxs: async () => ({
                    txs: [goodTx, unreadableTx],
                    numPages: 1,
                    numTxs: 2,
                }),
            }),
        );

        const result = await agora.historicOffers({
            type: 'TOKEN_ID',
            tokenId: TOKEN_ID,
            table: 'CONFIRMED',
        });
        expect(result.offers).to.have.length(1);
        expect(result.offers[0].status).to.equal('CANCELED');
        expect(result.offers[0].outpoint.txid).to.equal(
            goodTx.inputs[0].prevOut.txid,
        );
        expect(result.numTxs).to.equal(2);
    });

    it('Keeps readable historic offers when a TAKEN tx has only two outputs', async () => {
        const goodTx = canceledHistoricTx(
            validExtraOutputsSer,
            '07'.repeat(32),
        );
        // Consensus-valid ONESHOT accept: OP_RETURN + maker payment, no outputs[2].
        // Last-but-one op is OP_1 => TAKEN (not canceled).
        const shortTakenTx = canceledHistoricTx(
            validExtraOutputsSer,
            '08'.repeat(32),
        );
        shortTakenTx.inputs[0].inputScript = Script.fromOps([
            OP_1,
            OP_1,
        ]).toHex();
        shortTakenTx.outputs = [
            { sats: 0n, outputScript: '6a' },
            { sats: 80000n, outputScript: MAKER_SCRIPT.toHex() },
        ];
        const agora = new Agora(
            mockChronik({
                confirmedTxs: async () => ({
                    txs: [shortTakenTx, goodTx],
                    numPages: 1,
                    numTxs: 2,
                }),
            }),
        );

        const result = await agora.historicOffers({
            type: 'TOKEN_ID',
            tokenId: TOKEN_ID,
            table: 'CONFIRMED',
        });
        const canceled = result.offers.find(
            offer => offer.status === 'CANCELED',
        );
        expect(canceled).to.not.equal(undefined);
        expect(canceled!.outpoint.txid).to.equal(goodTx.inputs[0].prevOut.txid);
        const taken = result.offers.find(offer => offer.status === 'TAKEN');
        expect(taken).to.not.equal(undefined);
        expect(taken!.takenInfo).to.equal(undefined);
        expect(result.numTxs).to.equal(2);
    });

    it('Sets takenInfo from output 2 when a full accept pays a P2SH recipient', async () => {
        const fullAcceptP2sh = canceledHistoricTx(
            validExtraOutputsSer,
            '09'.repeat(32),
        );
        fullAcceptP2sh.inputs[0].inputScript = Script.fromOps([
            OP_1,
            OP_1,
        ]).toHex();
        fullAcceptP2sh.outputs = [
            { sats: 0n, outputScript: '6a' },
            { sats: 80000n, outputScript: MAKER_SCRIPT.toHex() },
            {
                sats: 546n,
                outputScript: TAKER_P2SH.toHex(),
                token: SLP_TOKEN,
            },
        ];
        const agora = new Agora(
            mockChronik({
                confirmedTxs: async () => ({
                    txs: [fullAcceptP2sh],
                    numPages: 1,
                    numTxs: 1,
                }),
            }),
        );

        const result = await agora.historicOffers({
            type: 'TOKEN_ID',
            tokenId: TOKEN_ID,
            table: 'CONFIRMED',
        });
        expect(result.offers).to.have.length(1);
        expect(result.offers[0].status).to.equal('TAKEN');
        expect(result.offers[0].takenInfo).to.deep.equal({
            sats: 80000n,
            atoms: 1n,
            takerScriptHex: TAKER_P2SH.toHex(),
        });
    });

    it('Sets takenInfo from output 3 when output 2 is a leftover agora offer', async () => {
        const partialAccept = canceledHistoricTx(
            validExtraOutputsSer,
            '0a'.repeat(32),
        );
        partialAccept.inputs[0].inputScript = Script.fromOps([
            OP_1,
            OP_1,
        ]).toHex();
        partialAccept.outputs = [
            { sats: 0n, outputScript: '6a' },
            { sats: 40000n, outputScript: MAKER_SCRIPT.toHex() },
            {
                sats: 546n,
                outputScript: Script.p2sh(fromHex('55'.repeat(20))).toHex(),
                plugins: { agora: agoraPlugin(validExtraOutputsSer) },
                token: SLP_TOKEN,
            },
            {
                sats: 546n,
                outputScript: TAKER_P2PKH.toHex(),
                token: { ...SLP_TOKEN, atoms: 1n },
            },
        ];
        const agora = new Agora(
            mockChronik({
                confirmedTxs: async () => ({
                    txs: [partialAccept],
                    numPages: 1,
                    numTxs: 1,
                }),
            }),
        );

        const result = await agora.historicOffers({
            type: 'TOKEN_ID',
            tokenId: TOKEN_ID,
            table: 'CONFIRMED',
        });
        expect(result.offers).to.have.length(1);
        expect(result.offers[0].status).to.equal('TAKEN');
        expect(result.offers[0].takenInfo).to.deep.equal({
            sats: 40000n,
            atoms: 1n,
            takerScriptHex: TAKER_P2PKH.toHex(),
        });
    });

    it('Drops a version-skewed PARTIAL plugin data() shape instead of rejecting the group', async () => {
        const good = oneshotUtxo(validExtraOutputsSer, '05'.repeat(32));
        const outdatedPartial: Utxo = {
            ...oneshotUtxo(validExtraOutputsSer, '06'.repeat(32)),
            plugins: {
                agora: {
                    // Missing enforcedLockTime => out of domain, skipped
                    data: [PARTIAL_HEX],
                    groups: [PUBKEY_PREFIX + CANCEL_PK_HEX],
                },
            },
        };
        const agora = new Agora(
            mockChronik({
                utxos: async () => ({ utxos: [good, outdatedPartial] }),
            }),
        );

        const offers = await agora.activeOffersByTokenId(TOKEN_ID);
        expect(offers).to.have.length(1);
        expect(offers[0].outpoint.txid).to.equal(good.outpoint.txid);
    });

    it('Drops an active offer whose token id does not match the token-id group', async () => {
        const good = oneshotUtxo(validExtraOutputsSer, '0b'.repeat(32));
        const otherToken = {
            ...oneshotUtxo(validExtraOutputsSer, '0c'.repeat(32)),
            token: { ...SLP_TOKEN, tokenId: TOKEN_Y },
        };
        const agora = new Agora(
            mockChronik({
                utxos: async () => ({ utxos: [otherToken, good] }),
            }),
        );

        const offers = await agora.activeOffersByTokenId(TOKEN_ID);
        expect(offers).to.have.length(1);
        expect(offers[0].outpoint.txid).to.equal(good.outpoint.txid);
        expect(offers[0].token.tokenId).to.equal(TOKEN_ID);
    });

    it('Drops a historic offer whose token id does not match the token-id group', async () => {
        const goodTx = canceledHistoricTx(
            validExtraOutputsSer,
            '0d'.repeat(32),
        );
        const otherTokenTx = canceledHistoricTx(
            validExtraOutputsSer,
            '0e'.repeat(32),
        );
        otherTokenTx.inputs[0].token = { ...SLP_TOKEN, tokenId: TOKEN_Y };
        const agora = new Agora(
            mockChronik({
                confirmedTxs: async () => ({
                    txs: [otherTokenTx, goodTx],
                    numPages: 1,
                    numTxs: 2,
                }),
            }),
        );

        const result = await agora.historicOffers({
            type: 'TOKEN_ID',
            tokenId: TOKEN_ID,
            table: 'CONFIRMED',
        });
        expect(result.offers).to.have.length(1);
        expect(result.offers[0].token.tokenId).to.equal(TOKEN_ID);
        expect(result.offers[0].outpoint.txid).to.equal(
            goodTx.inputs[0].prevOut.txid,
        );
        expect(result.numTxs).to.equal(2);
    });

    it('Keeps a different token id for pubkey and NFT group queries', async () => {
        const otherToken = {
            ...oneshotUtxo(validExtraOutputsSer, '0f'.repeat(32)),
            token: { ...SLP_TOKEN, tokenId: TOKEN_Y },
        };
        const historicTx = canceledHistoricTx(
            validExtraOutputsSer,
            '10'.repeat(32),
        );
        historicTx.inputs[0].token = { ...SLP_TOKEN, tokenId: TOKEN_Y };
        const agora = new Agora(
            mockChronik({
                utxos: async () => ({ utxos: [otherToken] }),
                confirmedTxs: async () => ({
                    txs: [historicTx],
                    numPages: 1,
                    numTxs: 1,
                }),
            }),
        );

        const byPubkey = await agora.activeOffersByPubKey(CANCEL_PK_HEX);
        expect(byPubkey).to.have.length(1);
        expect(byPubkey[0].token.tokenId).to.equal(TOKEN_Y);

        const byGroup = await agora.activeOffersByGroupTokenId('99'.repeat(32));
        expect(byGroup).to.have.length(1);
        expect(byGroup[0].token.tokenId).to.equal(TOKEN_Y);

        const historic = await agora.historicOffers({
            type: 'PUBKEY',
            pubkeyHex: CANCEL_PK_HEX,
            table: 'CONFIRMED',
        });
        expect(historic.offers).to.have.length(1);
        expect(historic.offers[0].token.tokenId).to.equal(TOKEN_Y);
    });
});

const leHex = (size: number, value: bigint | number): string => {
    const writer = new WriterBytes(size);
    if (size === 8) {
        writer.putU64(value);
    } else {
        writer.putU32(Number(value));
    }
    return toHex(writer.data);
};

const partialPlugin = (
    fields: {
        numAtomsTruncBytes?: number;
        numSatsTruncBytes?: number;
        atomsScaleFactor?: bigint;
        scaledTruncAtomsPerTruncSat?: bigint;
        minAcceptedScaledTruncAtoms?: bigint;
        enforcedLockTime?: number;
        makerPkHex?: string;
    } = {},
): PluginEntry => {
    const numAtomsTruncBytes = fields.numAtomsTruncBytes ?? 0;
    const numSatsTruncBytes = fields.numSatsTruncBytes ?? 0;
    const atomsScaleFactor = fields.atomsScaleFactor ?? 1000000n;
    const scaledTruncAtomsPerTruncSat =
        fields.scaledTruncAtomsPerTruncSat ?? 1000000n;
    const minAcceptedScaledTruncAtoms =
        fields.minAcceptedScaledTruncAtoms ?? 1000000n;
    const enforcedLockTime = fields.enforcedLockTime ?? 500000001;
    const makerPkHex = fields.makerPkHex ?? CANCEL_PK_HEX;
    return {
        data: [
            PARTIAL_HEX,
            toHex(Uint8Array.of(numAtomsTruncBytes)),
            toHex(Uint8Array.of(numSatsTruncBytes)),
            leHex(8, atomsScaleFactor),
            leHex(8, scaledTruncAtomsPerTruncSat),
            leHex(8, minAcceptedScaledTruncAtoms),
            leHex(4, enforcedLockTime),
        ],
        groups: [PUBKEY_PREFIX + makerPkHex],
    };
};

const FUNGIBLE_ATOMS = 1000n;

const partialUtxo = (
    txid: string,
    plugin: PluginEntry,
    token: Token = { ...SLP_TOKEN, atoms: FUNGIBLE_ATOMS },
): Utxo => ({
    ...oneshotUtxo(validExtraOutputsSer, txid),
    plugins: { agora: plugin },
    token,
});

describe('Agora partial offer domain', () => {
    it('Keeps an in-domain PARTIAL offer', async () => {
        const partial = partialUtxo('0b'.repeat(32), partialPlugin());
        const agora = new Agora(
            mockChronik({
                utxos: async () => ({ utxos: [partial] }),
            }),
        );

        const offers = await agora.activeOffersByTokenId(TOKEN_ID);
        expect(offers).to.have.length(1);
        expect(offers[0].variant.type).to.equal('PARTIAL');
        expect(offers[0].outpoint.txid).to.equal(partial.outpoint.txid);
    });

    it('Skips a PARTIAL whose minimum is 0 and keeps the sibling ONESHOT', async () => {
        const good = oneshotUtxo(validExtraOutputsSer, '1a'.repeat(32));
        const zeroMin = partialUtxo(
            '1b'.repeat(32),
            partialPlugin({ minAcceptedScaledTruncAtoms: 0n }),
        );
        const agora = new Agora(
            mockChronik({
                utxos: async () => ({ utxos: [good, zeroMin] }),
            }),
        );

        const offers = await agora.activeOffersByTokenId(TOKEN_ID);
        expect(offers).to.have.length(1);
        expect(offers[0].outpoint.txid).to.equal(good.outpoint.txid);
        expect(offers[0].variant.type).to.equal('ONESHOT');
    });

    it('Keeps a readable ONESHOT when a PARTIAL has atomsScaleFactor 0', async () => {
        const good = oneshotUtxo(validExtraOutputsSer, '0c'.repeat(32));
        const zeroScale = partialUtxo(
            '0d'.repeat(32),
            partialPlugin({ atomsScaleFactor: 0n }),
        );
        const agora = new Agora(
            mockChronik({
                utxos: async () => ({ utxos: [good, zeroScale] }),
            }),
        );

        const offers = await agora.activeOffersByTokenId(TOKEN_ID);
        expect(offers).to.have.length(1);
        expect(offers[0].outpoint.txid).to.equal(good.outpoint.txid);
        expect(offers[0].variant.type).to.equal('ONESHOT');
    });

    it('Skips a mint-baton PARTIAL and keeps the sibling ONESHOT', async () => {
        const good = oneshotUtxo(validExtraOutputsSer, '0e'.repeat(32));
        const baton = partialUtxo('0f'.repeat(32), partialPlugin(), {
            ...SLP_TOKEN,
            atoms: 1n,
            isMintBaton: true,
        });
        const agora = new Agora(
            mockChronik({
                utxos: async () => ({ utxos: [good, baton] }),
            }),
        );

        const offers = await agora.activeOffersByTokenId(TOKEN_ID);
        expect(offers).to.have.length(1);
        expect(offers[0].outpoint.txid).to.equal(good.outpoint.txid);
    });

    it('Skips a PARTIAL whose redeem script is longer than 520 bytes', async () => {
        // A long maker pubkey inflates the consts push past the script
        // element limit. script() still builds; the length check drops it.
        const fatPkHex = '11'.repeat(400);
        const fatPartial = new AgoraPartial({
            truncAtoms: FUNGIBLE_ATOMS,
            numAtomsTruncBytes: 0,
            atomsScaleFactor: 1000000n,
            scaledTruncAtomsPerTruncSat: 1000000n,
            numSatsTruncBytes: 0,
            makerPk: fromHex(fatPkHex),
            minAcceptedScaledTruncAtoms: 1000000n,
            tokenId: TOKEN_ID,
            tokenType: SLP_TOKEN.tokenType.number,
            tokenProtocol: 'SLP',
            scriptLen: 0x7f,
            enforcedLockTime: 500000001,
            dustSats: DEFAULT_DUST_SATS,
        });
        fatPartial.updateScriptLen();
        expect(fatPartial.script().bytecode.length).to.be.greaterThan(520);

        const good = oneshotUtxo(validExtraOutputsSer, '10'.repeat(32));
        const oversized = partialUtxo(
            '12'.repeat(32),
            partialPlugin({ makerPkHex: fatPkHex }),
        );
        const agora = new Agora(
            mockChronik({
                utxos: async () => ({ utxos: [good, oversized] }),
            }),
        );

        const offers = await agora.activeOffersByTokenId(TOKEN_ID);
        expect(offers).to.have.length(1);
        expect(offers[0].outpoint.txid).to.equal(good.outpoint.txid);
    });
});
