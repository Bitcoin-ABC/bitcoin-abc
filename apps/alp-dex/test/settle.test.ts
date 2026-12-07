// Copyright (c) 2026 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

import * as assert from 'assert';
import type {
    ChronikClient,
    Tx as ChronikTx,
    ScriptUtxo,
} from 'chronik-client';
import { ChronikError } from 'chronik-client';
import {
    ALP_TOKEN_TYPE_STANDARD,
    DEFAULT_DUST_SATS,
    Script,
    Tx,
    fromHex,
    payment,
    toHex,
    type TxInput,
} from 'ecash-lib';
import { MockChronikClient } from 'mock-chronik-client';
import { SatsSelectionStrategy, Wallet } from 'ecash-wallet';
import request from 'supertest';
import { createApp } from '../src/app';
import type { ParsedTradedConfig } from '../src/config/tradedConfig';
import { POSTAGE_SATS, SETTLE_MAX_QUEUE_AGE_MS } from '../src/constants';
import { outpointTxidHex } from '../src/inventory/localBook';
import type { TradedTokens } from '../src/tokens/tradedTokens';
import { createLpWallets } from '../src/wallet/accounts';

const MNEMONIC =
    'shift satisfy hammer fit plunge swear athlete gentle tragic sorry blush cheap';
const FEE = 'ecash:qrwzys2q6xq98vwz0kjn6ulu5m6yljr5fyc909kalg';
const TOKEN_A = 'aa'.repeat(32);
const TOKEN_B = 'bb'.repeat(32);

/** 20 human units at 4 decimals. */
const UTXO_ATOMS = 200_000n;

const BUYER_SK =
    'd5bb0794bb968dfea12a848c882a57de8bea4090e29c32e84ad49f1f0138304f';

type AuditPayload = {
    outcome: string;
    clientIp: string;
    fromTokenId: string;
    toTokenId: string;
    taker: string;
    valid: boolean;
    broadcasted: boolean;
    txid: string | null;
    qtyFrom: number;
    qtyTo: number;
    qtyFee: number;
    postageSats: number;
    rate: number;
    serializedTxHexLength: number;
    error?: string;
};

const isAuditPayload = (value: unknown): value is AuditPayload =>
    value !== null &&
    typeof value === 'object' &&
    'outcome' in value &&
    'clientIp' in value &&
    'serializedTxHexLength' in value;

const installAuditSpies = (): {
    logs: AuditPayload[];
    restore: () => void;
} => {
    const logs: AuditPayload[] = [];
    const origInfo = console.info;
    const origError = console.error;
    const wrap = (...args: unknown[]) => {
        for (const arg of args) {
            if (isAuditPayload(arg)) {
                logs.push(arg);
            }
        }
    };
    console.info = wrap as typeof console.info;
    console.error = wrap as typeof console.error;
    return {
        logs,
        restore: () => {
            console.info = origInfo;
            console.error = origError;
        },
    };
};

const tradedConfig = (): ParsedTradedConfig => ({
    port: 3003,
    mnemonic: MNEMONIC,
    feeAddress: FEE,
    chronikUrls: ['https://chronik.test'],
    utxoQtyByToken: new Map([
        [TOKEN_A, 20],
        [TOKEN_B, 20],
    ]),
    pairs: [{ tokenIdA: TOKEN_A, tokenIdB: TOKEN_B, feePct: 0.02 }],
});

const tradedTokens = (): TradedTokens =>
    new Map([
        [
            TOKEN_A,
            {
                tokenId: TOKEN_A,
                decimals: 4,
                utxoQty: 20,
                utxoAtoms: UTXO_ATOMS,
                tokenTicker: 'A',
                tokenName: 'Token A',
                tokenType: ALP_TOKEN_TYPE_STANDARD,
            },
        ],
        [
            TOKEN_B,
            {
                tokenId: TOKEN_B,
                decimals: 4,
                utxoQty: 20,
                utxoAtoms: UTXO_ATOMS,
                tokenTicker: 'B',
                tokenName: 'Token B',
                tokenType: ALP_TOKEN_TYPE_STANDARD,
            },
        ],
    ]);

const tokenUtxo = (
    tokenId: string,
    atoms: bigint,
    outIdx: number,
    txPrefix: string,
    sats: bigint = DEFAULT_DUST_SATS,
): ScriptUtxo => ({
    outpoint: {
        txid: `${txPrefix}${outIdx.toString(16).padStart(62, '0')}`,
        outIdx: 0,
    },
    blockHeight: 800_000,
    isCoinbase: false,
    sats,
    isFinal: true,
    token: {
        tokenId,
        tokenType: ALP_TOKEN_TYPE_STANDARD,
        atoms,
        isMintBaton: false,
    },
});

/** Accept any broadcast hex (settled hex is not known ahead of POST). */
const stubAcceptAnyBroadcast = (
    mock: MockChronikClient,
    txid = 'ab'.repeat(32),
): void => {
    const ensure = (txHex: string): void => {
        if (!(txHex in mock.mockedResponses.broadcastTx)) {
            mock.setBroadcastTx(txHex, txid);
        }
    };
    const originalTx = mock.broadcastTx.bind(mock);
    mock.broadcastTx = async (txHex: string, skipTokenChecks?: boolean) => {
        ensure(txHex);
        return originalTx(txHex, skipTokenChecks);
    };
    const originalTxs = mock.broadcastTxs.bind(mock);
    mock.broadcastTxs = async (txsHex: string[], skipTokenChecks?: boolean) => {
        for (const txHex of txsHex) {
            ensure(txHex);
        }
        return originalTxs(txsHex, skipTokenChecks);
    };
    const originalFinalize = mock.broadcastAndFinalizeTxs.bind(mock);
    mock.broadcastAndFinalizeTxs = async (
        txsHex: string[],
        finalizationTimeoutSecs?: number,
        skipTokenChecks?: boolean,
    ) => {
        for (const txHex of txsHex) {
            ensure(txHex);
        }
        return originalFinalize(
            txsHex,
            finalizationTimeoutSecs,
            skipTokenChecks,
        );
    };
};

const BUYER_UTXO_TXID = '11'.repeat(32);

type StubTakerInput = {
    outputScript: string;
    sats: bigint;
    token?: {
        tokenId: string;
        atoms: bigint;
        isMintBaton: boolean;
    };
};

/**
 * Chronik `validateRawTx` that resolves the buyer's `11…11:i` outpoints
 * (see {@link buildBuyerSettlePayload}) and rejects anything else the way
 * Chronik does for an unknown outpoint. `input` overrides what each buyer
 * outpoint resolves to.
 */
const stubValidateBuyerInputs = (
    mock: MockChronikClient,
    input: Partial<StubTakerInput> = {},
): void => {
    const buyerScriptHex = Wallet.fromSk(
        fromHex(BUYER_SK),
        new MockChronikClient() as unknown as ChronikClient,
    ).script.toHex();
    const resolved: StubTakerInput = {
        outputScript: buyerScriptHex,
        sats: DEFAULT_DUST_SATS,
        token: { tokenId: TOKEN_A, atoms: 10_000n, isMintBaton: false },
        ...input,
    };
    (mock as unknown as Pick<ChronikClient, 'validateRawTx'>).validateRawTx =
        async (rawTx: Uint8Array | string) => {
            const tx = Tx.deser(
                typeof rawTx === 'string' ? fromHex(rawTx) : rawTx,
            );
            const inputs = tx.inputs.map(txInput => {
                const txid = outpointTxidHex(txInput.prevOut.txid);
                if (txid !== BUYER_UTXO_TXID) {
                    throw new ChronikError(
                        `Failed getting /validate-tx: 400: Tx is spending ${txid} which is found neither in the mempool nor DB`,
                        400,
                    );
                }
                return { prevOut: txInput.prevOut, ...resolved };
            });
            return { inputs } as unknown as ChronikTx;
        };
};

type SettlePayload = {
    serializedTxHex: string;
    prePostageInputSats: string;
    tokenId: string;
    atoms: string;
};

/**
 * Buyer postage-ready settle body for TOKEN_A → TOKEN_B at the 1.02 / 2%
 * template. Shared by happy-path and queue-age E2E cases.
 */
const buildBuyerSettlePayload = async (
    quoteApp: ReturnType<typeof createApp>,
): Promise<SettlePayload> => {
    const template = await request(quoteApp)
        .get(`/api/v1/swap/${TOKEN_A}/${TOKEN_B}?from=1.02&feePct=0.02`)
        .expect(200);

    const receivingTokenAtoms = BigInt(
        template.body.outputs.find(
            (o: { tokenId: string }) => o.tokenId === TOKEN_B,
        )!.atoms,
    );
    const totalFromAtoms = template.body.outputs
        .filter((o: { tokenId: string }) => o.tokenId === TOKEN_A)
        .reduce(
            (sum: bigint, o: { atoms: string }) => sum + BigInt(o.atoms),
            0n,
        );

    const buyerMock = new MockChronikClient();
    buyerMock.setBlockchainInfo({
        tipHash: '00'.repeat(32),
        tipHeight: 800_000,
    });
    const buyer = Wallet.fromSk(
        fromHex(BUYER_SK),
        buyerMock as unknown as ChronikClient,
    );

    const numBuyerUtxos =
        Math.ceil(Number(totalFromAtoms) / Number(10_000n)) + 2;
    const buyerUtxos: ScriptUtxo[] = Array.from(
        { length: numBuyerUtxos },
        (_, i) => ({
            outpoint: {
                txid: '11'.repeat(32),
                outIdx: i,
            },
            blockHeight: 800_000,
            isCoinbase: false,
            sats: DEFAULT_DUST_SATS,
            isFinal: true,
            token: {
                tokenId: TOKEN_A,
                tokenType: ALP_TOKEN_TYPE_STANDARD,
                atoms: 10_000n,
                isMintBaton: false,
            },
        }),
    );
    buyerMock.setUtxosByAddress(buyer.address, buyerUtxos);
    await buyer.sync();

    const paymentOutputs: payment.PaymentOutput[] = [{ sats: 0n }];
    for (const output of template.body.outputs) {
        const paymentOutput: payment.PaymentOutput = {
            sats: DEFAULT_DUST_SATS,
            tokenId: output.tokenId,
            atoms: BigInt(output.atoms),
            isMintBaton: false,
        };
        if (output.script) {
            paymentOutput.script = new Script(fromHex(output.script));
        } else {
            paymentOutput.script = buyer.script;
        }
        paymentOutputs.push(paymentOutput);
    }

    const numUtxosNeeded =
        receivingTokenAtoms === 0n
            ? 0
            : Number((receivingTokenAtoms + UTXO_ATOMS - 1n) / UTXO_ATOMS);
    const totalInputAtoms = UTXO_ATOMS * BigInt(numUtxosNeeded);
    const changeAtoms = totalInputAtoms - receivingTokenAtoms;
    if (changeAtoms > 0n && template.body.slushScript) {
        paymentOutputs.push({
            sats: DEFAULT_DUST_SATS,
            script: new Script(fromHex(template.body.slushScript)),
            tokenId: TOKEN_B,
            atoms: changeAtoms,
            isMintBaton: false,
        });
    }

    const postageTx = buyer
        .action(
            {
                outputs: paymentOutputs,
                tokenActions: [
                    {
                        type: 'SEND',
                        tokenId: TOKEN_A,
                        tokenType: ALP_TOKEN_TYPE_STANDARD,
                    },
                    {
                        type: 'SEND',
                        tokenId: TOKEN_B,
                        tokenType: ALP_TOKEN_TYPE_STANDARD,
                    },
                ],
            },
            {
                satsStrategy: SatsSelectionStrategy.NO_SATS,
                ignoredTokenIds: [TOKEN_B],
            },
        )
        .buildPostage()[0]
        .buildStepPostage(0);

    const prePostageInputSats = postageTx.partiallySignedTx.inputs
        .map((input: TxInput) => input.signData!.sats ?? 0n)
        .reduce((a: bigint, b: bigint) => a + b, 0n);

    return {
        serializedTxHex: toHex(postageTx.partiallySignedTx.ser()),
        prePostageInputSats: prePostageInputSats.toString(),
        tokenId: TOKEN_B,
        atoms: receivingTokenAtoms.toString(),
    };
};

describe('POST /api/v1/swap settle body validation', () => {
    let app: ReturnType<typeof createApp>;
    let audit: ReturnType<typeof installAuditSpies>;
    let opsMessages: string[];

    beforeEach(async () => {
        audit = installAuditSpies();
        opsMessages = [];
        const mock = new MockChronikClient();
        mock.setBlockchainInfo({
            tipHash: '00'.repeat(32),
            tipHeight: 800_000,
        });
        const chronik = mock as unknown as ChronikClient;
        const { seller, slush, addresses } = createLpWallets(
            MNEMONIC,
            chronik,
            FEE,
        );
        mock.setUtxosByAddress(seller.address, []);
        mock.setUtxosByAddress(slush.address, []);
        await Promise.all([seller.sync(), slush.sync()]);

        app = createApp({
            seller,
            slush,
            feeAddress: addresses.feeAddress,
            tradedConfig: tradedConfig(),
            tradedTokens: tradedTokens(),
            sendOps: async message => {
                opsMessages.push(message);
            },
        });
    });

    afterEach(() => {
        audit.restore();
    });

    it('rejects missing serializedTxHex', async () => {
        const res = await request(app)
            .post(`/api/v1/swap/${TOKEN_A}/${TOKEN_B}`)
            .set('X-Forwarded-For', '203.0.113.9, 10.0.0.1')
            .send({
                prePostageInputSats: '1000',
                tokenId: TOKEN_B,
                atoms: '10000',
            })
            .expect(400);
        assert.match(res.body.error, /serializedTxHex/);
        assert.strictEqual(audit.logs.length, 1);
        assert.strictEqual(audit.logs[0]!.outcome, 'invalid');
        assert.strictEqual(audit.logs[0]!.valid, false);
        assert.strictEqual(audit.logs[0]!.broadcasted, false);
        assert.strictEqual(audit.logs[0]!.serializedTxHexLength, 0);
        // trust proxy = 1: Express takes the hop before the connecting peer.
        assert.strictEqual(audit.logs[0]!.clientIp, '10.0.0.1');
        assert.strictEqual(audit.logs[0]!.taker, 'Unknown');
        assert.ok(!('serializedTxHex' in audit.logs[0]!));
        assert.strictEqual(opsMessages.length, 1);
        assert.match(opsMessages[0]!, /Rejected settle request/);
        assert.match(opsMessages[0]!, /10\.0\.0\.1/);
        assert.match(opsMessages[0]!, /\(missing\)/);
        assert.ok(!opsMessages[0]!.includes('Swap Failed'));
        assert.ok(!opsMessages[0]!.includes('nk.own'));
    });

    it('rejects missing prePostageInputSats', async () => {
        const res = await request(app)
            .post(`/api/v1/swap/${TOKEN_A}/${TOKEN_B}`)
            .send({
                serializedTxHex: '0200000000',
                tokenId: TOKEN_B,
                atoms: '10000',
            })
            .expect(400);
        assert.match(res.body.error, /prePostageInputSats/);
    });

    it('rejects missing tokenId', async () => {
        const res = await request(app)
            .post(`/api/v1/swap/${TOKEN_A}/${TOKEN_B}`)
            .send({
                serializedTxHex: '0200000000',
                prePostageInputSats: '1000',
                atoms: '10000',
            })
            .expect(400);
        assert.match(res.body.error, /tokenId/);
    });

    it('rejects missing atoms', async () => {
        const res = await request(app)
            .post(`/api/v1/swap/${TOKEN_A}/${TOKEN_B}`)
            .send({
                serializedTxHex: '0200000000',
                prePostageInputSats: '1000',
                tokenId: TOKEN_B,
            })
            .expect(400);
        assert.match(res.body.error, /atoms/);
    });

    it('rejects empty or non-numeric prePostageInputSats', async () => {
        const empty = await request(app)
            .post(`/api/v1/swap/${TOKEN_A}/${TOKEN_B}`)
            .send({
                serializedTxHex: '0200000000',
                prePostageInputSats: '',
                tokenId: TOKEN_B,
                atoms: '10000',
            })
            .expect(400);
        assert.match(empty.body.error, /prePostageInputSats/);
        const boolish = await request(app)
            .post(`/api/v1/swap/${TOKEN_A}/${TOKEN_B}`)
            .send({
                serializedTxHex: '0200000000',
                prePostageInputSats: true,
                tokenId: TOKEN_B,
                atoms: '10000',
            })
            .expect(400);
        assert.match(boolish.body.error, /prePostageInputSats/);
        const negative = await request(app)
            .post(`/api/v1/swap/${TOKEN_A}/${TOKEN_B}`)
            .send({
                serializedTxHex: '0200000000',
                prePostageInputSats: '-1',
                tokenId: TOKEN_B,
                atoms: '10000',
            })
            .expect(400);
        assert.match(negative.body.error, /not be negative/);
    });

    it('rejects invalid transaction hex', async () => {
        const posted = 'invalid_hex_string';
        const res = await request(app)
            .post(`/api/v1/swap/${TOKEN_A}/${TOKEN_B}`)
            .set('X-Forwarded-For', '64.34.92.103')
            .send({
                serializedTxHex: posted,
                prePostageInputSats: '1000',
                tokenId: TOKEN_B,
                atoms: '10000',
            })
            .expect(400);
        assert.match(res.body.error, /deserialize/);
        assert.strictEqual(opsMessages.length, 1);
        assert.match(opsMessages[0]!, /Rejected settle request/);
        assert.ok(opsMessages[0]!.includes(`<code>64.34.92.103</code>`));
        assert.ok(opsMessages[0]!.includes(`<code>${posted}</code>`));
        assert.ok(!opsMessages[0]!.includes('Swap Failed'));
    });

    it('reports the posted string when the pair is rejected', async () => {
        const posted = '02000000';
        const other = 'cc'.repeat(32);
        const res = await request(app)
            .post(`/api/v1/swap/${TOKEN_A}/${other}`)
            .set('X-Forwarded-For', '64.34.92.103')
            .send({ serializedTxHex: posted })
            .expect(400);
        assert.match(res.body.error, /not a traded token/);
        assert.strictEqual(opsMessages.length, 1);
        assert.ok(opsMessages[0]!.includes('<code>64.34.92.103</code>'));
        assert.ok(opsMessages[0]!.includes(`<code>${posted}</code>`));
        assert.ok(!opsMessages[0]!.includes('Swap Failed'));
    });

    it('rejects tokenId that is not the receiving token', async () => {
        const res = await request(app)
            .post(`/api/v1/swap/${TOKEN_A}/${TOKEN_B}`)
            .send({
                serializedTxHex: '0200000000',
                prePostageInputSats: '1000',
                tokenId: TOKEN_A,
                atoms: '10000',
            })
            .expect(400);
        assert.match(res.body.error, /expected/);
    });
});

describe('POST /api/v1/swap settle E2E (MockChronik)', () => {
    let mock: MockChronikClient;
    let seller: Wallet;
    let slush: Wallet;
    let feeAddress: string;
    let app: ReturnType<typeof createApp>;
    let maintainCalls = 0;
    let broadcastCalls = 0;
    let audit: ReturnType<typeof installAuditSpies>;

    beforeEach(async () => {
        maintainCalls = 0;
        broadcastCalls = 0;
        audit = installAuditSpies();
        mock = new MockChronikClient();
        mock.setBlockchainInfo({
            tipHash: '00'.repeat(32),
            tipHeight: 800_000,
        });
        stubAcceptAnyBroadcast(mock);
        stubValidateBuyerInputs(mock);
        mock.setTx(BUYER_UTXO_TXID, {
            isFinal: true,
        } as unknown as ChronikTx);
        const origBroadcastTx = mock.broadcastTx.bind(mock);
        mock.broadcastTx = async (txHex: string, skipTokenChecks?: boolean) => {
            broadcastCalls += 1;
            return origBroadcastTx(txHex, skipTokenChecks);
        };
        const origBroadcastTxs = mock.broadcastTxs.bind(mock);
        mock.broadcastTxs = async (
            txsHex: string[],
            skipTokenChecks?: boolean,
        ) => {
            broadcastCalls += 1;
            return origBroadcastTxs(txsHex, skipTokenChecks);
        };
        const origFinalize = mock.broadcastAndFinalizeTxs.bind(mock);
        mock.broadcastAndFinalizeTxs = async (
            txsHex: string[],
            finalizationTimeoutSecs?: number,
            skipTokenChecks?: boolean,
        ) => {
            broadcastCalls += 1;
            return origFinalize(
                txsHex,
                finalizationTimeoutSecs,
                skipTokenChecks,
            );
        };
        const chronik = mock as unknown as ChronikClient;
        const wallets = createLpWallets(MNEMONIC, chronik, FEE);
        seller = wallets.seller;
        slush = wallets.slush;
        feeAddress = wallets.addresses.feeAddress;

        const aUtxos = Array.from({ length: 100 }, (_, i) =>
            tokenUtxo(TOKEN_A, UTXO_ATOMS, i, '11'),
        );
        const bUtxos = Array.from({ length: 50 }, (_, i) =>
            tokenUtxo(TOKEN_B, UTXO_ATOMS, i, '22'),
        );
        const postageUtxos: ScriptUtxo[] = Array.from(
            { length: 20 },
            (_, i) => ({
                outpoint: {
                    txid: `33${i.toString(16).padStart(62, '0')}`,
                    outIdx: 0,
                },
                blockHeight: 800_000,
                isCoinbase: false,
                sats: POSTAGE_SATS,
                isFinal: true,
            }),
        );
        mock.setUtxosByAddress(seller.address, [
            ...aUtxos,
            ...bUtxos,
            ...postageUtxos,
        ]);
        mock.setUtxosByAddress(slush.address, []);
        await Promise.all([seller.sync(), slush.sync()]);

        app = createApp({
            seller,
            slush,
            feeAddress,
            tradedConfig: tradedConfig(),
            tradedTokens: tradedTokens(),
            maintainInventory: async () => {
                maintainCalls += 1;
            },
        });
    });

    afterEach(() => {
        audit.restore();
    });

    it('settles a template → buyer buildPostage → fuel → broadcast', async () => {
        const template = await request(app)
            .get(`/api/v1/swap/${TOKEN_A}/${TOKEN_B}?from=1.02&feePct=0.02`)
            .expect(200);

        assert.ok(Array.isArray(template.body.outputs));
        assert.ok(template.body.outputs.length >= 3);

        const receivingTokenAtoms = BigInt(
            template.body.outputs.find(
                (o: { tokenId: string }) => o.tokenId === TOKEN_B,
            )!.atoms,
        );

        const totalFromAtoms = template.body.outputs
            .filter((o: { tokenId: string }) => o.tokenId === TOKEN_A)
            .reduce(
                (sum: bigint, o: { atoms: string }) => sum + BigInt(o.atoms),
                0n,
            );

        const buyerMock = new MockChronikClient();
        buyerMock.setBlockchainInfo({
            tipHash: '00'.repeat(32),
            tipHeight: 800_000,
        });
        const buyer = Wallet.fromSk(
            fromHex(BUYER_SK),
            buyerMock as unknown as ChronikClient,
        );

        const numBuyerUtxos =
            Math.ceil(Number(totalFromAtoms) / Number(10_000n)) + 2;
        const buyerUtxos: ScriptUtxo[] = Array.from(
            { length: numBuyerUtxos },
            (_, i) => ({
                outpoint: {
                    txid: '11'.repeat(32),
                    outIdx: i,
                },
                blockHeight: 800_000,
                isCoinbase: false,
                sats: DEFAULT_DUST_SATS,
                isFinal: true,
                token: {
                    tokenId: TOKEN_A,
                    tokenType: ALP_TOKEN_TYPE_STANDARD,
                    atoms: 10_000n,
                    isMintBaton: false,
                },
            }),
        );
        buyerMock.setUtxosByAddress(buyer.address, buyerUtxos);
        await buyer.sync();

        const paymentOutputs: payment.PaymentOutput[] = [{ sats: 0n }];
        for (const output of template.body.outputs) {
            const paymentOutput: payment.PaymentOutput = {
                sats: DEFAULT_DUST_SATS,
                tokenId: output.tokenId,
                atoms: BigInt(output.atoms),
                isMintBaton: false,
            };
            if (output.script) {
                paymentOutput.script = new Script(fromHex(output.script));
            } else {
                paymentOutput.script = buyer.script;
            }
            paymentOutputs.push(paymentOutput);
        }

        // Exact inventory UTXOs: ceil via bigint, then optional change to slush.
        const numUtxosNeeded =
            receivingTokenAtoms === 0n
                ? 0
                : Number((receivingTokenAtoms + UTXO_ATOMS - 1n) / UTXO_ATOMS);
        const totalInputAtoms = UTXO_ATOMS * BigInt(numUtxosNeeded);
        const changeAtoms = totalInputAtoms - receivingTokenAtoms;
        if (changeAtoms > 0n && template.body.slushScript) {
            paymentOutputs.push({
                sats: DEFAULT_DUST_SATS,
                script: new Script(fromHex(template.body.slushScript)),
                tokenId: TOKEN_B,
                atoms: changeAtoms,
                isMintBaton: false,
            });
        }

        const swapAction: payment.Action = {
            outputs: paymentOutputs,
            tokenActions: [
                {
                    type: 'SEND',
                    tokenId: TOKEN_A,
                    tokenType: ALP_TOKEN_TYPE_STANDARD,
                },
                {
                    type: 'SEND',
                    tokenId: TOKEN_B,
                    tokenType: ALP_TOKEN_TYPE_STANDARD,
                },
            ],
        };

        const postageTx = buyer
            .action(swapAction, {
                satsStrategy: SatsSelectionStrategy.NO_SATS,
                ignoredTokenIds: [TOKEN_B],
            })
            .buildPostage()[0]
            .buildStepPostage(0);

        const serializedTxHex = toHex(postageTx.partiallySignedTx.ser());
        const prePostageInputSats = postageTx.partiallySignedTx.inputs
            .map((input: TxInput) => input.signData!.sats ?? 0n)
            .reduce((a: bigint, b: bigint) => a + b, 0n);

        const settle = await request(app)
            .post(`/api/v1/swap/${TOKEN_A}/${TOKEN_B}`)
            .set('X-Forwarded-For', '198.51.100.10')
            .send({
                serializedTxHex,
                prePostageInputSats: prePostageInputSats.toString(),
                tokenId: TOKEN_B,
                atoms: receivingTokenAtoms.toString(),
            });

        if (settle.status !== 200) {
            console.error('Settle failed:', settle.body);
        }
        assert.strictEqual(settle.status, 200);
        assert.strictEqual(settle.body.success, true);
        assert.strictEqual(typeof settle.body.txid, 'string');
        assert.strictEqual(typeof settle.body.postagePaidSats, 'string');
        // Node-added fuel only (taker + inventory outs excluded by outpoint).
        assert.strictEqual(
            BigInt(settle.body.postagePaidSats) % POSTAGE_SATS,
            0n,
        );
        assert.ok(BigInt(settle.body.postagePaidSats) > 0n);

        // Fire-and-forget maintain may still be scheduling; give it a tick.
        await new Promise(resolve => setImmediate(resolve));
        assert.strictEqual(maintainCalls, 1);
        assert.strictEqual(audit.logs.length, 1);
        assert.strictEqual(audit.logs[0]!.outcome, 'success');
        assert.strictEqual(audit.logs[0]!.valid, true);
        assert.strictEqual(audit.logs[0]!.broadcasted, true);
        assert.strictEqual(audit.logs[0]!.txid, settle.body.txid);
        assert.strictEqual(audit.logs[0]!.clientIp, '198.51.100.10');
        assert.ok(audit.logs[0]!.qtyFrom > 0);
        assert.ok(audit.logs[0]!.qtyTo > 0);
        assert.ok(audit.logs[0]!.taker.startsWith('ecash:'));
        assert.ok(audit.logs[0]!.serializedTxHexLength > 0);
        assert.ok(!('serializedTxHex' in audit.logs[0]!));
        assert.ok(broadcastCalls > 0);
    });

    it('quotes the next fill from updated seller+slush atoms', async () => {
        const first = await buildBuyerSettlePayload(app);
        await request(app)
            .post(`/api/v1/swap/${TOKEN_A}/${TOKEN_B}`)
            .send(first)
            .expect(200);

        const nextTemplate = await request(app)
            .get(`/api/v1/swap/${TOKEN_A}/${TOKEN_B}?from=1.02&feePct=0.02`)
            .expect(200);
        const nextOut = nextTemplate.body.outputs.find(
            (o: { tokenId: string }) => o.tokenId === TOKEN_B,
        )!.atoms;
        assert.notStrictEqual(nextOut, first.atoms);

        const second = await buildBuyerSettlePayload(app);
        const secondSettle = await request(app)
            .post(`/api/v1/swap/${TOKEN_A}/${TOKEN_B}`)
            .send(second)
            .expect(200);
        assert.strictEqual(typeof secondSettle.body.txid, 'string');
    });

    it('returns 408 and does not broadcast a settle that sat in queue too long', async () => {
        const payload = await buildBuyerSettlePayload(app);
        const staleApp = createApp({
            seller,
            slush,
            feeAddress,
            tradedConfig: tradedConfig(),
            tradedTokens: tradedTokens(),
            createdAtMs: Date.now() - SETTLE_MAX_QUEUE_AGE_MS,
        });

        broadcastCalls = 0;
        const settle = await request(staleApp)
            .post(`/api/v1/swap/${TOKEN_A}/${TOKEN_B}`)
            .send(payload)
            .expect(408);

        assert.match(settle.body.error, /expired after 20000ms/);
        assert.strictEqual(broadcastCalls, 0);
        assert.strictEqual(audit.logs.length, 1);
        assert.strictEqual(audit.logs[0]!.outcome, 'failed');
        assert.strictEqual(audit.logs[0]!.broadcasted, false);
        assert.strictEqual(audit.logs[0]!.txid, null);
    });

    it('rejects body atoms that do not match the buyer toToken out', async () => {
        const template = await request(app)
            .get(`/api/v1/swap/${TOKEN_A}/${TOKEN_B}?from=1.02&feePct=0.02`)
            .expect(200);

        const receivingTokenAtoms = BigInt(
            template.body.outputs.find(
                (o: { tokenId: string }) => o.tokenId === TOKEN_B,
            )!.atoms,
        );
        const totalFromAtoms = template.body.outputs
            .filter((o: { tokenId: string }) => o.tokenId === TOKEN_A)
            .reduce(
                (sum: bigint, o: { atoms: string }) => sum + BigInt(o.atoms),
                0n,
            );

        const buyerMock = new MockChronikClient();
        buyerMock.setBlockchainInfo({
            tipHash: '00'.repeat(32),
            tipHeight: 800_000,
        });
        const buyer = Wallet.fromSk(
            fromHex(BUYER_SK),
            buyerMock as unknown as ChronikClient,
        );
        const numBuyerUtxos =
            Math.ceil(Number(totalFromAtoms) / Number(10_000n)) + 2;
        buyerMock.setUtxosByAddress(
            buyer.address,
            Array.from({ length: numBuyerUtxos }, (_, i) => ({
                outpoint: { txid: '11'.repeat(32), outIdx: i },
                blockHeight: 800_000,
                isCoinbase: false,
                sats: DEFAULT_DUST_SATS,
                isFinal: true,
                token: {
                    tokenId: TOKEN_A,
                    tokenType: ALP_TOKEN_TYPE_STANDARD,
                    atoms: 10_000n,
                    isMintBaton: false,
                },
            })),
        );
        await buyer.sync();

        const paymentOutputs: payment.PaymentOutput[] = [{ sats: 0n }];
        for (const output of template.body.outputs) {
            const paymentOutput: payment.PaymentOutput = {
                sats: DEFAULT_DUST_SATS,
                tokenId: output.tokenId,
                atoms: BigInt(output.atoms),
                isMintBaton: false,
            };
            if (output.script) {
                paymentOutput.script = new Script(fromHex(output.script));
            } else {
                paymentOutput.script = buyer.script;
            }
            paymentOutputs.push(paymentOutput);
        }
        const numUtxosNeeded =
            receivingTokenAtoms === 0n
                ? 0
                : Number((receivingTokenAtoms + UTXO_ATOMS - 1n) / UTXO_ATOMS);
        const changeAtoms =
            UTXO_ATOMS * BigInt(numUtxosNeeded) - receivingTokenAtoms;
        if (changeAtoms > 0n && template.body.slushScript) {
            paymentOutputs.push({
                sats: DEFAULT_DUST_SATS,
                script: new Script(fromHex(template.body.slushScript)),
                tokenId: TOKEN_B,
                atoms: changeAtoms,
                isMintBaton: false,
            });
        }

        const postageTx = buyer
            .action(
                {
                    outputs: paymentOutputs,
                    tokenActions: [
                        {
                            type: 'SEND',
                            tokenId: TOKEN_A,
                            tokenType: ALP_TOKEN_TYPE_STANDARD,
                        },
                        {
                            type: 'SEND',
                            tokenId: TOKEN_B,
                            tokenType: ALP_TOKEN_TYPE_STANDARD,
                        },
                    ],
                },
                {
                    satsStrategy: SatsSelectionStrategy.NO_SATS,
                    ignoredTokenIds: [TOKEN_B],
                },
            )
            .buildPostage()[0]
            .buildStepPostage(0);

        const serializedTxHex = toHex(postageTx.partiallySignedTx.ser());
        const prePostageInputSats = postageTx.partiallySignedTx.inputs
            .map((input: TxInput) => input.signData!.sats ?? 0n)
            .reduce((a: bigint, b: bigint) => a + b, 0n);

        const settle = await request(app)
            .post(`/api/v1/swap/${TOKEN_A}/${TOKEN_B}`)
            .send({
                serializedTxHex,
                prePostageInputSats: prePostageInputSats.toString(),
                tokenId: TOKEN_B,
                // Inflated vs buyer out — must not drive extra inventory.
                atoms: (receivingTokenAtoms + 1n).toString(),
            })
            .expect(400);
        assert.match(settle.body.error, /atoms mismatch/);
    });

    it('rejects a toToken change that is not the inventory remainder', async () => {
        const template = await request(app)
            .get(`/api/v1/swap/${TOKEN_A}/${TOKEN_B}?from=1.02&feePct=0.02`)
            .expect(200);

        const receivingTokenAtoms = BigInt(
            template.body.outputs.find(
                (o: { tokenId: string }) => o.tokenId === TOKEN_B,
            )!.atoms,
        );
        // 4997 is not a multiple of UTXO_ATOMS — omit change on purpose.
        assert.notStrictEqual(receivingTokenAtoms % UTXO_ATOMS, 0n);

        const totalFromAtoms = template.body.outputs
            .filter((o: { tokenId: string }) => o.tokenId === TOKEN_A)
            .reduce(
                (sum: bigint, o: { atoms: string }) => sum + BigInt(o.atoms),
                0n,
            );

        const buyerMock = new MockChronikClient();
        buyerMock.setBlockchainInfo({
            tipHash: '00'.repeat(32),
            tipHeight: 800_000,
        });
        const buyer = Wallet.fromSk(
            fromHex(BUYER_SK),
            buyerMock as unknown as ChronikClient,
        );
        const numBuyerUtxos =
            Number((totalFromAtoms + 10_000n - 1n) / 10_000n) + 2;
        buyerMock.setUtxosByAddress(
            buyer.address,
            Array.from({ length: numBuyerUtxos }, (_, i) => ({
                outpoint: { txid: '11'.repeat(32), outIdx: i },
                blockHeight: 800_000,
                isCoinbase: false,
                sats: DEFAULT_DUST_SATS,
                isFinal: true,
                token: {
                    tokenId: TOKEN_A,
                    tokenType: ALP_TOKEN_TYPE_STANDARD,
                    atoms: 10_000n,
                    isMintBaton: false,
                },
            })),
        );
        await buyer.sync();

        const paymentOutputs: payment.PaymentOutput[] = [{ sats: 0n }];
        for (const output of template.body.outputs) {
            const paymentOutput: payment.PaymentOutput = {
                sats: DEFAULT_DUST_SATS,
                tokenId: output.tokenId,
                atoms: BigInt(output.atoms),
                isMintBaton: false,
            };
            if (output.script) {
                paymentOutput.script = new Script(fromHex(output.script));
            } else {
                paymentOutput.script = buyer.script;
            }
            paymentOutputs.push(paymentOutput);
        }

        const postageTx = buyer
            .action(
                {
                    outputs: paymentOutputs,
                    tokenActions: [
                        {
                            type: 'SEND',
                            tokenId: TOKEN_A,
                            tokenType: ALP_TOKEN_TYPE_STANDARD,
                        },
                        {
                            type: 'SEND',
                            tokenId: TOKEN_B,
                            tokenType: ALP_TOKEN_TYPE_STANDARD,
                        },
                    ],
                },
                {
                    satsStrategy: SatsSelectionStrategy.NO_SATS,
                    ignoredTokenIds: [TOKEN_B],
                },
            )
            .buildPostage()[0]
            .buildStepPostage(0);

        const serializedTxHex = toHex(postageTx.partiallySignedTx.ser());
        const prePostageInputSats = postageTx.partiallySignedTx.inputs
            .map((input: TxInput) => input.signData!.sats ?? 0n)
            .reduce((a: bigint, b: bigint) => a + b, 0n);

        const settle = await request(app)
            .post(`/api/v1/swap/${TOKEN_A}/${TOKEN_B}`)
            .send({
                serializedTxHex,
                prePostageInputSats: prePostageInputSats.toString(),
                tokenId: TOKEN_B,
                atoms: receivingTokenAtoms.toString(),
            })
            .expect(400);
        assert.match(settle.body.error, /toToken change must be/);
    });

    it('logs settle audit on 500 after validation (sync failure)', async () => {
        const template = await request(app)
            .get(`/api/v1/swap/${TOKEN_A}/${TOKEN_B}?from=1.02&feePct=0.02`)
            .expect(200);

        const receivingTokenAtoms = BigInt(
            template.body.outputs.find(
                (o: { tokenId: string }) => o.tokenId === TOKEN_B,
            )!.atoms,
        );
        const totalFromAtoms = template.body.outputs
            .filter((o: { tokenId: string }) => o.tokenId === TOKEN_A)
            .reduce(
                (sum: bigint, o: { atoms: string }) => sum + BigInt(o.atoms),
                0n,
            );

        const buyerMock = new MockChronikClient();
        buyerMock.setBlockchainInfo({
            tipHash: '00'.repeat(32),
            tipHeight: 800_000,
        });
        const buyer = Wallet.fromSk(
            fromHex(BUYER_SK),
            buyerMock as unknown as ChronikClient,
        );
        const numBuyerUtxos =
            Number((totalFromAtoms + 10_000n - 1n) / 10_000n) + 2;
        buyerMock.setUtxosByAddress(
            buyer.address,
            Array.from({ length: numBuyerUtxos }, (_, i) => ({
                outpoint: { txid: '11'.repeat(32), outIdx: i },
                blockHeight: 800_000,
                isCoinbase: false,
                sats: DEFAULT_DUST_SATS,
                isFinal: true,
                token: {
                    tokenId: TOKEN_A,
                    tokenType: ALP_TOKEN_TYPE_STANDARD,
                    atoms: 10_000n,
                    isMintBaton: false,
                },
            })),
        );
        await buyer.sync();

        const paymentOutputs: payment.PaymentOutput[] = [{ sats: 0n }];
        for (const output of template.body.outputs) {
            const paymentOutput: payment.PaymentOutput = {
                sats: DEFAULT_DUST_SATS,
                tokenId: output.tokenId,
                atoms: BigInt(output.atoms),
                isMintBaton: false,
            };
            if (output.script) {
                paymentOutput.script = new Script(fromHex(output.script));
            } else {
                paymentOutput.script = buyer.script;
            }
            paymentOutputs.push(paymentOutput);
        }
        const numUtxosNeeded =
            receivingTokenAtoms === 0n
                ? 0
                : Number((receivingTokenAtoms + UTXO_ATOMS - 1n) / UTXO_ATOMS);
        const changeAtoms =
            UTXO_ATOMS * BigInt(numUtxosNeeded) - receivingTokenAtoms;
        if (changeAtoms > 0n && template.body.slushScript) {
            paymentOutputs.push({
                sats: DEFAULT_DUST_SATS,
                script: new Script(fromHex(template.body.slushScript)),
                tokenId: TOKEN_B,
                atoms: changeAtoms,
                isMintBaton: false,
            });
        }

        const postageTx = buyer
            .action(
                {
                    outputs: paymentOutputs,
                    tokenActions: [
                        {
                            type: 'SEND',
                            tokenId: TOKEN_A,
                            tokenType: ALP_TOKEN_TYPE_STANDARD,
                        },
                        {
                            type: 'SEND',
                            tokenId: TOKEN_B,
                            tokenType: ALP_TOKEN_TYPE_STANDARD,
                        },
                    ],
                },
                {
                    satsStrategy: SatsSelectionStrategy.NO_SATS,
                    ignoredTokenIds: [TOKEN_B],
                },
            )
            .buildPostage()[0]
            .buildStepPostage(0);

        seller.sync = async () => {
            throw new Error('chronik sync failed');
        };

        const settle = await request(app)
            .post(`/api/v1/swap/${TOKEN_A}/${TOKEN_B}`)
            .set('X-Forwarded-For', '198.51.100.20')
            .send({
                serializedTxHex: toHex(postageTx.partiallySignedTx.ser()),
                prePostageInputSats: postageTx.partiallySignedTx.inputs
                    .map((input: TxInput) => input.signData!.sats ?? 0n)
                    .reduce((a: bigint, b: bigint) => a + b, 0n)
                    .toString(),
                tokenId: TOKEN_B,
                atoms: receivingTokenAtoms.toString(),
            })
            .expect(500);
        assert.strictEqual(
            settle.body.error,
            'Failed to complete swap transaction',
        );
        assert.strictEqual(audit.logs.length, 1);
        assert.strictEqual(audit.logs[0]!.outcome, 'failed');
        assert.strictEqual(audit.logs[0]!.valid, false);
        assert.strictEqual(audit.logs[0]!.broadcasted, false);
        assert.strictEqual(audit.logs[0]!.txid, null);
        assert.strictEqual(audit.logs[0]!.clientIp, '198.51.100.20');
        assert.ok(audit.logs[0]!.serializedTxHexLength > 0);
        assert.ok(audit.logs[0]!.taker.startsWith('ecash:'));
        assert.ok(!('serializedTxHex' in audit.logs[0]!));
    });

    describe('taker input pre-check', () => {
        /** Settle and assert nothing was signed into a broadcast. */
        const expectRejectedBeforeSigning = async (
            payload: SettlePayload,
            status: number,
        ) => {
            broadcastCalls = 0;
            const settle = await request(app)
                .post(`/api/v1/swap/${TOKEN_A}/${TOKEN_B}`)
                .send(payload)
                .expect(status);
            assert.strictEqual(broadcastCalls, 0);
            assert.strictEqual(audit.logs.length, 1);
            assert.strictEqual(audit.logs[0]!.broadcasted, false);
            return settle;
        };

        it('does not attach unfinalized postage', async () => {
            const payload = await buildBuyerSettlePayload(app);
            const scriptUtxos = seller.utxos.map(utxo =>
                utxo.token === undefined ? { ...utxo, isFinal: false } : utxo,
            );
            mock.setUtxosByAddress(seller.address, scriptUtxos);
            const settle = await expectRejectedBeforeSigning(payload, 500);
            assert.strictEqual(
                settle.body.error,
                'Failed to complete swap transaction',
            );
            assert.match(audit.logs[0]!.error ?? '', /Insufficient fuel/);
        });

        it('rejects taker inputs whose parent tx is not final', async () => {
            mock.setTx(BUYER_UTXO_TXID, {
                isFinal: false,
            } as unknown as ChronikTx);
            const payload = await buildBuyerSettlePayload(app);
            const settle = await expectRejectedBeforeSigning(payload, 400);
            assert.match(settle.body.error, /must be finalized/);
        });

        it('does not spend unfinalized seller inventory', async () => {
            const payload = await buildBuyerSettlePayload(app);
            const scriptUtxos = seller.utxos.map(utxo =>
                utxo.token?.tokenId === TOKEN_B
                    ? { ...utxo, isFinal: false }
                    : utxo,
            );
            mock.setUtxosByAddress(seller.address, scriptUtxos);
            const settle = await expectRejectedBeforeSigning(payload, 503);
            assert.match(settle.body.error, /not finalized/);
            assert.strictEqual(audit.logs[0]!.outcome, 'failed');
        });

        it('holds a fill that was broadcast but did not finalize', async () => {
            const before = await request(app)
                .get(`/api/v1/swap/${TOKEN_A}/${TOKEN_B}?from=1.02&feePct=0.02`)
                .expect(200);
            mock.broadcastAndFinalizeTxs = async () => {
                broadcastCalls += 1;
                throw new Error(
                    'Transaction(s) failed to finalize within 15 seconds',
                );
            };
            const payload = await buildBuyerSettlePayload(app);
            const settle = await request(app)
                .post(`/api/v1/swap/${TOKEN_A}/${TOKEN_B}`)
                .send(payload)
                .expect(202);
            assert.strictEqual(settle.body.success, false);
            assert.strictEqual(settle.body.pending, true);
            assert.strictEqual(typeof settle.body.txid, 'string');
            assert.strictEqual(audit.logs[0]!.outcome, 'pending');
            assert.strictEqual(audit.logs[0]!.broadcasted, true);
            assert.strictEqual(audit.logs[0]!.txid, settle.body.txid);
            assert.match(audit.logs[0]!.error ?? '', /failed to finalize/);
            const pausedQuote = await request(app)
                .get(`/api/v1/swap/${TOKEN_A}/${TOKEN_B}?from=1.02&feePct=0.02`)
                .expect(400);
            assert.match(pausedQuote.body.error, /pending finality/);
            const pausedSettle = await request(app)
                .post(`/api/v1/swap/${TOKEN_A}/${TOKEN_B}`)
                .send(payload)
                .expect(400);
            assert.match(pausedSettle.body.error, /pending finality/);
            assert.strictEqual(audit.logs[1]!.outcome, 'invalid');
            assert.strictEqual(broadcastCalls, 1);

            mock.setTx(settle.body.txid, {
                isFinal: true,
            } as unknown as ChronikTx);
            const retry = await request(app)
                .post(`/api/v1/swap/${TOKEN_A}/${TOKEN_B}`)
                .send(payload)
                .expect(400);
            assert.match(retry.body.error, /does not match expected/);
            assert.strictEqual(audit.logs[2]!.outcome, 'invalid');
            const booked = await request(app)
                .get(`/api/v1/swap/${TOKEN_A}/${TOKEN_B}?from=1.02&feePct=0.02`)
                .expect(200);
            assert.notDeepStrictEqual(booked.body.outputs, before.body.outputs);
        });

        it('does not book a broadcast Chronik rejects', async () => {
            const before = await request(app)
                .get(`/api/v1/swap/${TOKEN_A}/${TOKEN_B}?from=1.02&feePct=0.02`)
                .expect(200);
            mock.broadcastAndFinalizeTxs = async () => {
                broadcastCalls += 1;
                throw new Error('txn-mempool-conflict');
            };
            const payload = await buildBuyerSettlePayload(app);
            const settle = await request(app)
                .post(`/api/v1/swap/${TOKEN_A}/${TOKEN_B}`)
                .send(payload)
                .expect(500);
            assert.strictEqual(
                settle.body.error,
                'Failed to complete swap transaction',
            );
            assert.match(audit.logs[0]!.error ?? '', /txn-mempool-conflict/);
            assert.strictEqual(audit.logs[0]!.outcome, 'broadcast-failed');
            const after = await request(app)
                .get(`/api/v1/swap/${TOKEN_A}/${TOKEN_B}?from=1.02&feePct=0.02`)
                .expect(200);
            assert.deepStrictEqual(after.body.outputs, before.body.outputs);
        });

        it('rejects a taker tx spending an outpoint Chronik does not know', async () => {
            const payload = await buildBuyerSettlePayload(app);
            const tx = Tx.deser(fromHex(payload.serializedTxHex));
            tx.inputs[0]!.prevOut = {
                txid: '22'.repeat(32),
                outIdx: tx.inputs[0]!.prevOut.outIdx,
            };
            const settle = await expectRejectedBeforeSigning(
                { ...payload, serializedTxHex: toHex(tx.ser()) },
                400,
            );
            assert.match(
                settle.body.error,
                /Taker inputs failed Chronik validation: .*found neither/,
            );
            assert.strictEqual(audit.logs[0]!.outcome, 'invalid');
        });

        it('rejects taker inputs that carry no fromToken', async () => {
            stubValidateBuyerInputs(mock, { token: undefined });
            const payload = await buildBuyerSettlePayload(app);
            const settle = await expectRejectedBeforeSigning(payload, 400);
            assert.match(
                settle.body.error,
                /fromToken inputs \(0 atoms\) must equal fromToken outputs/,
            );
        });

        it('rejects taker inputs carrying a token other than fromToken', async () => {
            stubValidateBuyerInputs(mock, {
                token: { tokenId: TOKEN_B, atoms: 10_000n, isMintBaton: false },
            });
            const payload = await buildBuyerSettlePayload(app);
            const settle = await expectRejectedBeforeSigning(payload, 400);
            assert.match(settle.body.error, /token other than fromToken/);
        });

        it('rejects taker inputs that spend an LP wallet UTXO', async () => {
            stubValidateBuyerInputs(mock, {
                outputScript: slush.script.toHex(),
            });
            const payload = await buildBuyerSettlePayload(app);
            const settle = await expectRejectedBeforeSigning(payload, 400);
            assert.match(settle.body.error, /spends an LP wallet UTXO/);
        });

        it('rejects prePostageInputSats that do not match the taker inputs', async () => {
            const payload = await buildBuyerSettlePayload(app);
            const settle = await expectRejectedBeforeSigning(
                {
                    ...payload,
                    prePostageInputSats: (
                        BigInt(payload.prePostageInputSats) + 1n
                    ).toString(),
                },
                400,
            );
            assert.match(settle.body.error, /prePostageInputSats mismatch/);
        });

        it('returns 500 (not 400) when Chronik is unavailable', async () => {
            (
                mock as unknown as Pick<ChronikClient, 'validateRawTx'>
            ).validateRawTx = async () => {
                throw new Error(
                    'Unable to decode error msg, chronik server is indexing or in error state',
                );
            };
            const payload = await buildBuyerSettlePayload(app);
            const settle = await expectRejectedBeforeSigning(payload, 500);
            assert.strictEqual(
                settle.body.error,
                'Failed to complete swap transaction',
            );
            assert.strictEqual(audit.logs[0]!.outcome, 'failed');
        });

        it('returns 500 (not 400) when Chronik answers with a 5xx', async () => {
            (
                mock as unknown as Pick<ChronikClient, 'validateRawTx'>
            ).validateRawTx = async () => {
                throw new ChronikError(
                    'Failed getting /validate-tx: 500: Unknown error, contact admins',
                    500,
                );
            };
            const payload = await buildBuyerSettlePayload(app);
            const settle = await expectRejectedBeforeSigning(payload, 500);
            assert.strictEqual(
                settle.body.error,
                'Failed to complete swap transaction',
            );
            assert.strictEqual(audit.logs[0]!.outcome, 'failed');
        });
    });
});
