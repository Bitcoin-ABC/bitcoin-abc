// Copyright (c) 2026 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

import { ChronikClient, Tx, TxOutput as ChronikTxOutput } from 'chronik-client';
import { AgoraOffer, AgoraOneshot, AgoraPartial } from 'ecash-agora';
import {
    Bytes,
    DEFAULT_DUST_SATS,
    OP_0,
    OP_1,
    OP_16,
    OP_1NEGATE,
    OP_CHECKSIGVERIFY,
    OP_DROP,
    OP_EQUALVERIFY,
    Script,
    TxOutput,
    fromHex,
    isPushOp,
    parseEmppScript,
    readTxOutput,
    shaRmd160,
    slpSend,
    strToBytes,
    toHex,
} from 'ecash-lib';
import { Wallet } from 'ecash-wallet';

const AGORA_PLUGIN_NAME = 'agora';
const PUBKEY_GROUP_PREFIX_HEX = toHex(strToBytes('P')); // '50'
const LOKAD_ID_HEX = toHex(strToBytes('AGR0'));
const PARTIAL_VARIANT_HEX = toHex(strToBytes('PARTIAL'));
const ONESHOT_VARIANT_HEX = toHex(strToBytes('ONESHOT'));
const ALP_PARTIAL_PREFIX_HEX = toHex(
    new Uint8Array([...strToBytes('AGR0'), 7, ...strToBytes('PARTIAL')]),
);
const ALP_PARTIAL_PUSHDATA_LEN = 75;
const SLP_PARTIAL_PUSHDATA_LEN = 63;
const MAX_REDEEM_SCRIPT_BYTES = 520;
const MAX_SCRIPT_INT = (1n << 63n) - 1n;
const MIN_NUM_SCRIPTSIG_PUSHOPS = 3;

const isScriptNumberPushOp = (op: number): boolean =>
    op === OP_0 || op === OP_1NEGATE || (op >= OP_1 && op <= OP_16);

const findOfferedOutput = (
    tx: Tx,
): { offerOutput: ChronikTxOutput; offerIdx: number } | undefined => {
    if (tx.outputs.length < 2) {
        return undefined;
    }
    let offerIdx = 1;
    let offerOutput = tx.outputs[offerIdx];
    if (tx.outputs.length >= 3 && offerOutput.token === undefined) {
        offerIdx = 2;
        offerOutput = tx.outputs[offerIdx];
    }
    return { offerOutput, offerIdx };
};

const parsePartialOffer = (
    tx: Tx,
    offerOutput: ChronikTxOutput,
    offerIdx: number,
    pushdata: Uint8Array,
    tokenProtocol: 'ALP' | 'SLP',
    walletPkHex: string,
): AgoraOffer | undefined => {
    if (
        offerOutput.spentBy !== undefined ||
        offerOutput.token === undefined ||
        offerOutput.token.tokenType.protocol !== tokenProtocol ||
        offerOutput.token.atoms === 0n ||
        offerOutput.token.isMintBaton
    ) {
        return undefined;
    }

    const expectedLen =
        tokenProtocol === 'ALP'
            ? ALP_PARTIAL_PUSHDATA_LEN
            : SLP_PARTIAL_PUSHDATA_LEN;
    if (pushdata.length !== expectedLen) {
        return undefined;
    }

    const reader = new Bytes(pushdata);
    if (tokenProtocol === 'ALP') {
        const prefixHex = toHex(reader.readBytes(12));
        if (prefixHex !== ALP_PARTIAL_PREFIX_HEX) {
            return undefined;
        }
    }

    const numAtomsTruncBytes = reader.readU8();
    const numSatsTruncBytes = reader.readU8();
    const atomsScaleFactor = reader.readU64();
    const scaledTruncAtomsPerTruncSat = reader.readU64();
    const minAcceptedScaledTruncAtoms = reader.readU64();
    const enforcedLockTime = reader.readU32();
    const makerPk = reader.readBytes(33);

    if (toHex(makerPk) !== walletPkHex) {
        return undefined;
    }

    const maxAtomsTruncBytes = tokenProtocol === 'ALP' ? 5 : 7;
    if (
        numAtomsTruncBytes > maxAtomsTruncBytes ||
        numSatsTruncBytes > 7 ||
        atomsScaleFactor < 1n ||
        atomsScaleFactor > MAX_SCRIPT_INT ||
        scaledTruncAtomsPerTruncSat < 1n ||
        scaledTruncAtomsPerTruncSat > MAX_SCRIPT_INT ||
        minAcceptedScaledTruncAtoms < 1n ||
        minAcceptedScaledTruncAtoms > MAX_SCRIPT_INT
    ) {
        return undefined;
    }

    const tokenTruncFactor = 1n << BigInt(8 * numAtomsTruncBytes);
    if (offerOutput.token.atoms % tokenTruncFactor !== 0n) {
        return undefined;
    }
    const truncAtoms = offerOutput.token.atoms / tokenTruncFactor;
    if (truncAtoms * atomsScaleFactor > MAX_SCRIPT_INT) {
        return undefined;
    }

    const agoraPartial = new AgoraPartial({
        truncAtoms,
        numAtomsTruncBytes,
        atomsScaleFactor,
        scaledTruncAtomsPerTruncSat,
        numSatsTruncBytes,
        makerPk,
        minAcceptedScaledTruncAtoms,
        tokenId: offerOutput.token.tokenId,
        tokenType: offerOutput.token.tokenType.number,
        tokenProtocol,
        scriptLen: 0x7f,
        enforcedLockTime,
        dustSats: DEFAULT_DUST_SATS,
    });

    let legacyScript: Script;
    let redeemScript: Script;
    try {
        legacyScript = agoraPartial.legacyScript();
        agoraPartial.updateScriptLen();
        redeemScript = agoraPartial.script();
    } catch {
        return undefined;
    }

    if (legacyScript.bytecode.length > MAX_REDEEM_SCRIPT_BYTES) {
        return undefined;
    }

    const legacyP2shHex = toHex(
        Script.p2sh(shaRmd160(legacyScript.bytecode)).bytecode,
    );
    if (offerOutput.outputScript !== legacyP2shHex) {
        return undefined;
    }

    const outpoint = { txid: tx.txid, outIdx: offerIdx };
    return new AgoraOffer({
        variant: {
            type: 'PARTIAL',
            params: agoraPartial,
        },
        outpoint,
        txBuilderInput: {
            prevOut: outpoint,
            signData: {
                sats: offerOutput.sats,
                redeemScript,
            },
        },
        token: offerOutput.token,
        status: 'OPEN',
        legacyCancelRedeemScript: legacyScript,
    });
};

const parseLegacyEmppPartialOffer = (
    tx: Tx,
    walletPkHex: string,
): AgoraOffer | undefined => {
    let emppData: Uint8Array[] | undefined;
    try {
        emppData = parseEmppScript(
            new Script(fromHex(tx.outputs[0].outputScript)),
        );
    } catch {
        return undefined;
    }
    if (emppData === undefined || emppData.length === 0) {
        return undefined;
    }
    const agr0Data = emppData[0];
    if (
        agr0Data.length !== ALP_PARTIAL_PUSHDATA_LEN ||
        toHex(agr0Data.subarray(0, 12)) !== ALP_PARTIAL_PREFIX_HEX
    ) {
        return undefined;
    }
    const offered = findOfferedOutput(tx);
    if (offered === undefined) {
        return undefined;
    }
    return parsePartialOffer(
        tx,
        offered.offerOutput,
        offered.offerIdx,
        agr0Data,
        'ALP',
        walletPkHex,
    );
};

const parseAdScriptSigPushdata = (
    inputScriptHex: string,
): Array<Uint8Array | number> | undefined => {
    const pushdata: Array<Uint8Array | number> = [];
    try {
        const ops = new Script(fromHex(inputScriptHex)).ops();
        let op = ops.next();
        while (op !== undefined) {
            if (isPushOp(op)) {
                pushdata.push(op.data);
            } else if (isScriptNumberPushOp(op)) {
                pushdata.push(op);
            } else {
                return undefined;
            }
            op = ops.next();
        }
    } catch {
        return undefined;
    }
    if (
        pushdata.length < MIN_NUM_SCRIPTSIG_PUSHOPS ||
        !(pushdata[0] instanceof Uint8Array) ||
        toHex(pushdata[0]) !== LOKAD_ID_HEX
    ) {
        return undefined;
    }
    return pushdata.slice(1);
};

const parseLegacyOneshotOffer = (
    tx: Tx,
    adRedeemScript: Script,
    walletPkHex: string,
): AgoraOffer | undefined => {
    const offerIdx = 1;
    const offerOutput = tx.outputs[offerIdx];
    if (
        offerOutput === undefined ||
        offerOutput.spentBy !== undefined ||
        offerOutput.token === undefined ||
        offerOutput.token.tokenType.protocol !== 'SLP'
    ) {
        return undefined;
    }

    const ops: Array<number | Uint8Array> = [];
    try {
        const iter = adRedeemScript.ops();
        let op = iter.next();
        while (op !== undefined) {
            ops.push(isPushOp(op) ? op.data : op);
            op = iter.next();
        }
    } catch {
        return undefined;
    }

    if (ops.length < 7) {
        return undefined;
    }
    const [
        extraOutputsSer,
        opDrop,
        cancelPk,
        opChecksigVerify,
        covenantVariant,
        opEqualVerify,
        lokadId,
    ] = ops;
    if (
        !(extraOutputsSer instanceof Uint8Array) ||
        opDrop !== OP_DROP ||
        !(cancelPk instanceof Uint8Array) ||
        cancelPk.length !== 33 ||
        opChecksigVerify !== OP_CHECKSIGVERIFY ||
        !(covenantVariant instanceof Uint8Array) ||
        opEqualVerify !== OP_EQUALVERIFY ||
        !(lokadId instanceof Uint8Array)
    ) {
        return undefined;
    }

    if (toHex(cancelPk) !== walletPkHex) {
        return undefined;
    }

    const enforcedOutputs: TxOutput[] = [
        {
            sats: 0n,
            script: slpSend(
                offerOutput.token.tokenId,
                offerOutput.token.tokenType.number,
                [0n, offerOutput.token.atoms],
            ),
        },
    ];
    try {
        const extraBytes = new Bytes(extraOutputsSer);
        while (extraBytes.data.length > extraBytes.idx) {
            enforcedOutputs.push(readTxOutput(extraBytes));
        }
    } catch {
        return undefined;
    }

    const agoraOneshot = new AgoraOneshot({
        enforcedOutputs,
        cancelPk,
    });
    const legacyScript = agoraOneshot.legacyScript();
    if (legacyScript.bytecode.length > MAX_REDEEM_SCRIPT_BYTES) {
        return undefined;
    }
    const legacyP2shHex = toHex(
        Script.p2sh(shaRmd160(legacyScript.bytecode)).bytecode,
    );
    if (offerOutput.outputScript !== legacyP2shHex) {
        return undefined;
    }

    const outpoint = { txid: tx.txid, outIdx: offerIdx };
    return new AgoraOffer({
        variant: {
            type: 'ONESHOT',
            params: agoraOneshot,
        },
        outpoint,
        txBuilderInput: {
            prevOut: outpoint,
            signData: {
                sats: offerOutput.sats,
                redeemScript: agoraOneshot.script(),
            },
        },
        token: offerOutput.token,
        status: 'OPEN',
        legacyCancelRedeemScript: legacyScript,
    });
};

const parseLegacyAdInputOffer = (
    tx: Tx,
    walletPkHex: string,
): AgoraOffer | undefined => {
    if (tx.inputs.length === 0) {
        return undefined;
    }
    const pushdata = parseAdScriptSigPushdata(tx.inputs[0].inputScript);
    if (pushdata === undefined || pushdata.length < 2) {
        return undefined;
    }
    const variantPush = pushdata[0];
    const adRedeemPush = pushdata[pushdata.length - 1];
    if (
        !(variantPush instanceof Uint8Array) ||
        !(adRedeemPush instanceof Uint8Array)
    ) {
        return undefined;
    }
    const variantHex = toHex(variantPush);
    const adRedeemScript = new Script(adRedeemPush);

    if (variantHex === ONESHOT_VARIANT_HEX) {
        return parseLegacyOneshotOffer(tx, adRedeemScript, walletPkHex);
    }

    if (variantHex === PARTIAL_VARIANT_HEX) {
        const offered = findOfferedOutput(tx);
        if (
            offered === undefined ||
            offered.offerOutput.token === undefined ||
            offered.offerOutput.token.tokenType.protocol !== 'SLP'
        ) {
            return undefined;
        }
        let firstOp: ReturnType<ReturnType<Script['ops']>['next']>;
        try {
            firstOp = adRedeemScript.ops().next();
        } catch {
            return undefined;
        }
        if (firstOp === undefined || !isPushOp(firstOp)) {
            return undefined;
        }
        const lenSlpIntro = slpSend(
            offered.offerOutput.token.tokenId,
            offered.offerOutput.token.tokenType.number,
            [0n],
        ).bytecode.length;
        const adPushdata = firstOp.data.subarray(lenSlpIntro);
        return parsePartialOffer(
            tx,
            offered.offerOutput,
            offered.offerIdx,
            adPushdata,
            'SLP',
            walletPkHex,
        );
    }

    return undefined;
};

/**
 * Inspect a Chronik Tx and return a cancel-only AgoraOffer if it contains an
 * unspent legacy (pre-ecash-agora@5.0.0) Agora covenant UTXO owned by walletPk.
 *
 * Patched 5.0 offers, spent offers, unrelated P2SH outputs, and offers owned by
 * other keys return undefined.
 */
export const parseLegacyAgoraOfferFromTx = (
    tx: Tx,
    walletPk: Uint8Array,
): AgoraOffer | undefined => {
    if (tx.outputs.length < 2 || tx.tokenEntries.length === 0) {
        return undefined;
    }
    const walletPkHex = toHex(walletPk);
    return (
        parseLegacyAdInputOffer(tx, walletPkHex) ??
        parseLegacyEmppPartialOffer(tx, walletPkHex)
    );
};

/**
 * Query Chronik's agora plugin by maker pubkey group ('50' + pubkeyHex) and
 * return any unspent legacy (pre-5.0) Agora offers for the active wallet.
 */
export const findLegacyAgoraOffers = async (
    chronik: ChronikClient,
    wallet: Wallet,
): Promise<AgoraOffer[]> => {
    const pubkeyGroupHex = PUBKEY_GROUP_PREFIX_HEX + toHex(wallet.pk);
    const pluginUtxos = await chronik
        .plugin(AGORA_PLUGIN_NAME)
        .utxos(pubkeyGroupHex);

    if (pluginUtxos.utxos.length === 0) {
        return [];
    }

    const uniqueTxids = [
        ...new Set(pluginUtxos.utxos.map(utxo => utxo.outpoint.txid)),
    ];
    const txs = await Promise.all(uniqueTxids.map(txid => chronik.tx(txid)));

    const found = new Map<string, AgoraOffer>();
    for (const tx of txs) {
        const offer = parseLegacyAgoraOfferFromTx(tx, wallet.pk);
        if (offer !== undefined) {
            const key = `${offer.outpoint.txid}:${offer.outpoint.outIdx}`;
            found.set(key, offer);
        }
    }

    return [...found.values()];
};
