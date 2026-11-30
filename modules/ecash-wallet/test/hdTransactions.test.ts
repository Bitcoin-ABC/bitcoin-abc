// Copyright (c) 2026 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

/**
 * hdTransactions.test.ts
 *
 * Build and broadcast eCash txs using HD wallets with the ecash-wallet lib and regtest
 * Confirm validity of txs using chronik and chronik-client
 * Tests verify that change addresses are correctly generated and used for HD wallets
 */

import { expect, use } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import { ChronikClient } from 'chronik-client';
import {
    Address,
    DEFAULT_DUST_SATS,
    Script,
    toHex,
    fromHex,
    strToBytes,
    bytesToStr,
    TxOutput,
    SLP_MAX_SEND_OUTPUTS,
    ALP_POLICY_MAX_OUTPUTS,
    payment,
    decodeInputData,
    pushBytesOp,
    shaRmd160,
    SLP_TOKEN_TYPE_FUNGIBLE,
    ALP_TOKEN_TYPE_STANDARD,
    SLP_TOKEN_TYPE_MINT_VAULT,
    SLP_TOKEN_TYPE_NFT1_GROUP,
    SLP_TOKEN_TYPE_NFT1_CHILD,
    ALL_BIP143,
    MAX_TX_SERSIZE,
    OP_CHECKSIGVERIFY,
    OP_DUP,
    OP_EQUAL,
    OP_EQUALVERIFY,
    OP_HASH160,
    OP_RETURN,
    entropyToMnemonic,
} from 'ecash-lib';
import * as wordlist from 'ecash-lib/wordlists/english.json';
import { TestRunner } from 'ecash-lib/dist/test/testRunner.js';
import {
    Wallet,
    CONSOLIDATE_UTXOS_BATCHSIZE,
    MAX_ALP_UNCHAINED_MULTI_TOKEN_IDS_EXACT,
    SatsSelectionStrategy,
    ChainedTxType,
} from '../src/wallet';
import { GENESIS_TOKEN_ID_PLACEHOLDER } from 'ecash-lib/dist/payment';
import {
    setupPostageWallets,
    genesisAlpToken,
    buildMultiTokenSendAction,
    prepareAndBroadcastPostageChains,
} from './postageChainHelpers';

use(chaiAsPromised);

// Configure available satoshis
const NUM_COINS = 500;
const COIN_VALUE = 1100000000n;

const MOCK_DESTINATION_ADDRESS = Address.p2pkh('deadbeef'.repeat(5)).toString();
const MOCK_DESTINATION_SCRIPT = Script.fromAddress(MOCK_DESTINATION_ADDRESS);

// Discovered through empirical testing
const MAX_P2PKH_OUTPUTS_FOR_SINGLE_TX_SIZE_BROADCAST_LIMIT_AND_ONE_INPUT = 2935;

// Helper function
const getDustOutputs = (count: number) => {
    const outputs: TxOutput[] = [];
    for (let i = 0; i < count; i++) {
        // Convert integer to hex string (without '0x' prefix)
        let hex = i.toString(16);

        // Pad with leading zeros to 40 characters (20 bytes)
        // NB we assume the number is less than 40 bytes, i.e. < 0xffffffffffffffffffffffffffffffffffffffff
        hex = hex.padStart(40, '0');

        const script = Script.p2pkh(fromHex(hex));
        outputs.push({ script, sats: DEFAULT_DUST_SATS });
    }
    return outputs;
};

// Helper function to create HD wallet with unique mnemonic
// Each test gets a unique mnemonic based on a seed number
// Generates valid BIP39 mnemonics deterministically from entropy
// This is deterministic: same seed always produces same mnemonic
const createHDWallet = (seed: number, chronik: ChronikClient) => {
    // Generate 16 bytes of entropy deterministically from seed
    // For 12-word BIP39 mnemonics, we need exactly 16 bytes (128 bits) of entropy
    const entropy = new Uint8Array(16);
    // Fill entropy deterministically: encode seed as big-endian 32-bit value,
    // then repeat and vary to fill 16 bytes
    // This ensures each seed produces unique entropy
    const seedBytes = new Uint8Array(4);
    seedBytes[0] = (seed >> 24) & 0xff;
    seedBytes[1] = (seed >> 16) & 0xff;
    seedBytes[2] = (seed >> 8) & 0xff;
    seedBytes[3] = seed & 0xff;

    // Fill 16 bytes by repeating seed bytes with position-based variation
    for (let i = 0; i < 16; i++) {
        entropy[i] = (seedBytes[i % 4] + i * 7) % 256;
    }

    // Generate valid BIP39 mnemonic from entropy
    // This ensures the mnemonic has a valid checksum and is deterministic
    const mnemonic = entropyToMnemonic(entropy, wordlist);

    return Wallet.fromMnemonic(mnemonic, chronik, { hd: true });
};

describe('HD Wallet can build and broadcast on regtest', () => {
    let runner: TestRunner;
    let chronik: ChronikClient;

    before(async () => {
        // Setup using ecash-agora_base so we have agora plugin available
        // ecash-wallet will support agora txs
        runner = await TestRunner.setup('setup_scripts/ecash-agora_base');
        chronik = runner.chronik;
        await runner.setupCoins(NUM_COINS, COIN_VALUE);
    });

    after(() => {
        runner.stop();
    });

    it('We can send an eCash tx to a single recipient or multiple recipients', async () => {
        // Init the HD wallet
        const testWallet = Wallet.fromMnemonic(
            'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
            chronik,
            { hd: true },
        );

        // Send 1M XEC to the first receive address
        const inputSats = 1_000_000_00n;
        const receiveAddress = testWallet.getReceiveAddress(0);
        const receiveScript = Script.fromAddress(receiveAddress);
        await runner.sendToScript(inputSats, receiveScript);

        // Sync the wallet
        await testWallet.sync();

        // We can send a tx to a single recipient
        const sendSats = 546n;
        const resp = await testWallet
            .action({
                outputs: [
                    {
                        script: MOCK_DESTINATION_SCRIPT,
                        sats: sendSats,
                    },
                ],
            })
            .build()
            .broadcast();

        const firstTxid = resp.broadcasted[0];

        expect(firstTxid).to.equal(
            'a2b395277fdee11c2d8e8dbc92a6248e647df3fa616c5eea2eb3f5a172c6e7c6',
        );

        // We can check chronik and see that the tx had change added automatically
        const firstTx = await chronik.tx(firstTxid);
        expect(firstTx.size).to.equal(219);

        // The tx was sent with default params so fee expected to be 1000 sats per kb
        // inputSats = outputSats + fee
        // inputSats = (sendSats + changeSats) + fee
        // changeSats = inputSats - sendSats - fee
        const expectedChange = inputSats - sendSats - BigInt(firstTx.size);
        expect(firstTx.outputs[1].sats).to.equal(expectedChange);

        // Verify change address is the expected HD wallet change address
        // For XEC-only transactions (no token actions), getChangeScript() is only called once
        // (in _getBuiltAction for XEC change). It's NOT called in finalizeOutputs() since
        // there are no token actions that might need token change.
        // The change address used should be at index 0 (first change address)
        const changeOutputScript = firstTx.outputs[1].outputScript;
        const changeAddress =
            Address.fromScriptHex(changeOutputScript).toString();

        // The change address used should be at index 0 (first change address)
        const expectedChangeAddress = testWallet.getChangeAddress(0);
        expect(changeAddress).to.equal(expectedChangeAddress);

        // After transaction, changeIndex should be 1 (incremented once: 0->1)
        expect(testWallet.changeIndex).to.equal(1);

        // We can send to multiple recipients
        const OUTPUTS_TO_TEST = 12;
        const dozenOutputs = getDustOutputs(OUTPUTS_TO_TEST);

        const respTwo = await testWallet
            .action({
                outputs: dozenOutputs,
            })
            .build()
            .broadcast();

        const secondTxid = respTwo.broadcasted[0];

        expect(secondTxid).to.equal(
            'cc7338846520c97fdaea38b29dcc4381c805069bc94952fda0d4b88b649ba9df',
        );

        // We can go on to broadcast XEC in a chained tx to so many outputs that it would exceed the
        // broadcast size limit of a single tx

        // Send more sats to the wallet so we can afford this
        // Use the first receive address
        await runner.sendToScript(10_000_000_00n, receiveScript);

        // We got 2,936 by iteratively testing what number of outputs will be "just over" the max size in this case
        const willNeedChainedTxOutputCount = getDustOutputs(
            MAX_P2PKH_OUTPUTS_FOR_SINGLE_TX_SIZE_BROADCAST_LIMIT_AND_ONE_INPUT +
                1,
        );

        // We DO NOT get a size error if we build and do not broadcast
        await testWallet.sync();
        const builtOversized = testWallet
            .action({
                outputs: willNeedChainedTxOutputCount,
            })
            .build();

        // We get 2 txs in this chain
        expect(builtOversized.builtTxs).to.have.length(2);

        // Both are under the max size
        expect(builtOversized.builtTxs[0].size()).to.equal(99977);
        expect(builtOversized.builtTxs[1].size()).to.equal(219);

        // We can broadcast the txs
        const chainedTxBroadcastResult = await builtOversized.broadcast();
        expect(chainedTxBroadcastResult.success).to.equal(true);
        expect(chainedTxBroadcastResult.broadcasted).to.have.length(2);
    });
    it('We can send a chained eCash tx to cover outputs that would create create a tx exceeding the broadcast limit', async () => {
        // Init the HD wallet
        const testWallet = createHDWallet(19, chronik);

        // Send 8M sats to the first receive address
        const receiveAddress = testWallet.getReceiveAddress(0);
        const receiveScript = Script.fromAddress(receiveAddress);
        await runner.sendToScript(8_000_000n, receiveScript);

        const willNeedChainedTxOutputCount = getDustOutputs(
            MAX_P2PKH_OUTPUTS_FOR_SINGLE_TX_SIZE_BROADCAST_LIMIT_AND_ONE_INPUT +
                1,
        );

        // If we do not have the utxos to even cover one tx, we throw the usual msg
        // Build without syncing to check
        expect(() =>
            testWallet
                .action({
                    outputs: willNeedChainedTxOutputCount,
                })
                .build(),
        ).to.throw(
            Error,
            `Insufficient sats to complete tx. Need 1603056 additional satoshis to complete this Action.`,
        );

        // Sync this time
        await testWallet.sync();
        const builtOversized = testWallet
            .action({
                outputs: willNeedChainedTxOutputCount,
            })
            .build();

        // We get 2 txs in this chain
        expect(builtOversized.builtTxs).to.have.length(2);

        // Both are under the max size
        expect(builtOversized.builtTxs[0].size()).to.equal(99977);
        expect(builtOversized.builtTxs[1].size()).to.equal(219);

        // We can broadcast the txs
        const chainedTxBroadcastResult = await builtOversized.broadcast();
        expect(chainedTxBroadcastResult.success).to.equal(true);
        expect(chainedTxBroadcastResult.broadcasted).to.have.length(2);

        // The chained tx covers all outputs from the initial action, though they are not at the same outIdx after the chained outputs
        const chainTxAlpha = await chronik.tx(
            chainedTxBroadcastResult.broadcasted[0],
        );
        const chainTxBeta = await chronik.tx(
            chainedTxBroadcastResult.broadcasted[1],
        );
        const allOutputsInChain = [
            ...chainTxAlpha.outputs,
            ...chainTxBeta.outputs,
        ];

        // All of the action-requested outputs are in the chained txs that executed the action
        for (const requestedOutput of willNeedChainedTxOutputCount) {
            const outputInChain = allOutputsInChain.find(
                o => o.outputScript === requestedOutput.script.toHex(),
            );
            expect(outputInChain).to.not.equal(undefined);
            expect(outputInChain!.sats).to.equal(requestedOutput.sats);
        }

        // The chained tx had all requested outputs, plus
        // +1 for user change (in chainTxAlpha if needed)
        // +1 for the input of the 2nd required tx (in chainTxAlpha)

        // Verify wallet-owned outputs belong to the HD wallet
        // For chained txs, chainTxAlpha has:
        // - A "next tx input" output (last output) that should belong to wallet - always present
        // - Possibly a change output (second-to-last) if change was needed
        // Collect all wallet-owned outputs and verify they belong to the wallet
        const walletOwnedOutputs: Array<{ address: string; sats: bigint }> = [];
        for (const output of chainTxAlpha.outputs) {
            const script = new Script(fromHex(output.outputScript));
            if (testWallet.isWalletScript(script)) {
                const address = Address.fromScriptHex(
                    output.outputScript,
                ).toString();
                // Verify the address is in the wallet's address set
                const allWalletAddresses = testWallet.getAllAddresses();
                expect(allWalletAddresses).to.include(address);
                walletOwnedOutputs.push({
                    address,
                    sats: BigInt(output.sats),
                });
            }
        }
        // The last output should always be wallet-owned (the "next tx input")
        const lastOutput =
            chainTxAlpha.outputs[chainTxAlpha.outputs.length - 1];
        const lastOutputScript = new Script(fromHex(lastOutput.outputScript));
        expect(testWallet.isWalletScript(lastOutputScript)).to.equal(true);
        // Verify we have the expected number of wallet-owned outputs
        // Always at least 1 (the "next tx input"), possibly 2 if there was change
        // In this case, there is change, it's two
        expect(walletOwnedOutputs.length).to.equal(2);
        // +1 for the input of the 2nd required tx
        expect(allOutputsInChain).to.have.length(
            willNeedChainedTxOutputCount.length + 2,
        );
    });
    it('We throw expected error if we can cover the outputs of an action that must be sent with chainedTxs but not the fee of such a tx', async () => {
        // Init the wallet
        const testWallet = createHDWallet(0, chronik);

        // We choose the exact amount where we could cover a theoretical tx with too many outputs in one tx,
        // but are unable to afford the marginal cost of chaining the action, i.e. the additional tx fees required
        // for multiple txs
        // Got this number through iteratively testing
        const receiveAddress = testWallet.getReceiveAddress(0);
        const receiveScript = Script.fromAddress(receiveAddress);
        await runner.sendToScript(8701019n, receiveScript);

        // Use many inputs so that the marginal fee of the chained tx is greater than dust, in this case it is 833 sats
        const willNeedChainedTxOutputCount = getDustOutputs(15000);

        // If we do not have the utxos to even cover one tx, we throw the usual msg
        // Build without syncing to scheck
        expect(() =>
            testWallet
                .action({
                    outputs: willNeedChainedTxOutputCount,
                })
                .build(),
        ).to.throw(
            Error,
            `Insufficient sats to complete tx. Need 8190000 additional satoshis to complete this Action.`,
        );

        // If we have enough utxos to cover the standard tx but not the chained tx, we throw
        await testWallet.sync();
        expect(() =>
            testWallet
                .action({
                    outputs: willNeedChainedTxOutputCount,
                })
                .build(),
        ).to.throw(
            Error,
            `Insufficient input sats (8701019) to complete required chained tx output sats`,
        );
    });
    it('We can send a large chained tx with more than 3 txs', async () => {
        // Init the wallet
        const testWallet = createHDWallet(0, chronik);

        // 1M XEC - send to first receive address
        const receiveAddress = testWallet.getReceiveAddress(0);
        const receiveScript = Script.fromAddress(receiveAddress);
        await runner.sendToScript(100000000n, receiveScript);

        // Enough inputs so we need > 3 txs
        const willNeedChainedTxOutputCount = getDustOutputs(15000);

        // Send it
        await testWallet.sync();
        const result = await testWallet
            .action({
                outputs: willNeedChainedTxOutputCount,
            })
            .build()
            .broadcast();
        expect(result.success).to.equal(true);
    });
    it('We can broadcast a tx that is exactly MAX_TX_SERSIZE', async () => {
        // Init the wallet
        const testWallet = createHDWallet(1, chronik);

        // Send 10M XEC to the wallet (in fact, this is not enough to cover our tx)
        const receiveAddress = testWallet.getReceiveAddress(0);
        const receiveScript = Script.fromAddress(receiveAddress);
        await runner.sendToScript(10_800_000_00n, receiveScript);

        // Create the max outputs for a p2pkh one-input tx, XEC only, under broadcast size limit
        const maxOutputsOnSingleTxUnderBroadcastSizeLimit = getDustOutputs(
            MAX_P2PKH_OUTPUTS_FOR_SINGLE_TX_SIZE_BROADCAST_LIMIT_AND_ONE_INPUT,
        );

        // Confirm this tx will be broadcast with a single tx
        await testWallet.sync();
        const builtSingleTx = testWallet
            .action({
                outputs: maxOutputsOnSingleTxUnderBroadcastSizeLimit,
            })
            .build();
        expect(builtSingleTx.builtTxs).to.have.length(1);
        expect(builtSingleTx.builtTxs[0].size()).to.equal(99977);

        // Well let's add an OP_RETURN that will make this tx the EXACT size of the broadcast limit
        const EXTRA_MARGINAL_BYTES_FOR_OP_RETURN_AND_OUTPUT = 10; // guess and check
        const opReturnOutput = {
            sats: 0n,
            script: new Script(
                new Uint8Array([
                    OP_RETURN,
                    ...Array(
                        MAX_TX_SERSIZE -
                            99977 -
                            EXTRA_MARGINAL_BYTES_FOR_OP_RETURN_AND_OUTPUT,
                    ).fill(0),
                ]),
            ),
        };

        // OP_RETURN is 14 bytes, its impact on the tx is +23 bytes
        expect(opReturnOutput.script.toHex()).to.equal(
            '6a00000000000000000000000000',
        );
        await testWallet.sync();
        const exactLimitBroadcasted = await testWallet
            .action({
                outputs: [
                    opReturnOutput,
                    ...maxOutputsOnSingleTxUnderBroadcastSizeLimit,
                ],
            })
            .build()
            .broadcast();

        // We have a single tx here that is exactly MAX_TX_SERSIZE
        expect(exactLimitBroadcasted.broadcasted).to.have.length(1);

        // We have the OP_RETURN
        const tx = await chronik.tx(exactLimitBroadcasted.broadcasted[0]);
        expect(tx.outputs[0].outputScript).to.equal(
            opReturnOutput.script.toHex(),
        );
    });
    it('If an OP_RETURN field pushes a tx over MAX_TX_SERSIZE, we can handle with a chained tx', async () => {
        // Init the wallet
        const testWallet = createHDWallet(2, chronik);

        // Send 10M XEC to the wallet (in fact, this is not enough to cover our tx)
        const receiveAddress = testWallet.getReceiveAddress(0);
        const receiveScript = Script.fromAddress(receiveAddress);
        await runner.sendToScript(10_800_000_00n, receiveScript);

        // Create the max outputs for a p2pkh one-input tx, XEC only, under broadcast size limit
        const maxOutputsOnSingleTxUnderBroadcastSizeLimit = getDustOutputs(
            MAX_P2PKH_OUTPUTS_FOR_SINGLE_TX_SIZE_BROADCAST_LIMIT_AND_ONE_INPUT,
        );

        // Confirm this tx will be broadcast with a single tx
        await testWallet.sync();
        const builtSingleTx = testWallet
            .action({
                outputs: maxOutputsOnSingleTxUnderBroadcastSizeLimit,
            })
            .build();
        expect(builtSingleTx.builtTxs).to.have.length(1);
        expect(builtSingleTx.builtTxs[0].size()).to.equal(99977);

        // Well let's add an OP_RETURN that will make this tx the EXACT size of the broadcast limit
        const EXTRA_MARGINAL_BYTES_FOR_OP_RETURN_AND_OUTPUT = 10; // guess and check
        const opReturnOutput = {
            sats: 0n,
            script: new Script(
                new Uint8Array([
                    OP_RETURN,
                    ...Array(
                        MAX_TX_SERSIZE -
                            99977 -
                            EXTRA_MARGINAL_BYTES_FOR_OP_RETURN_AND_OUTPUT,
                    ).fill(0),
                ]),
            ),
        };

        // OP_RETURN is 14 bytes, its impact on the tx is +23 bytes
        expect(opReturnOutput.script.toHex()).to.equal(
            '6a00000000000000000000000000',
        );
        await testWallet.sync();
        const exactLimitBuiltTx = testWallet
            .action({
                outputs: [
                    opReturnOutput,
                    ...maxOutputsOnSingleTxUnderBroadcastSizeLimit,
                ],
            })
            .build();

        // We have a single tx here that is exactly MAX_TX_SERSIZE
        expect(exactLimitBuiltTx.builtTxs).to.have.length(1);
        expect(exactLimitBuiltTx.builtTxs[0].size()).to.equal(MAX_TX_SERSIZE);

        // OK well let's make the OP_RETURN a single byte longer
        const opReturnOutputTooLong = {
            sats: 0n,
            script: new Script(
                new Uint8Array([
                    OP_RETURN,
                    ...Array(
                        MAX_TX_SERSIZE -
                            99977 -
                            EXTRA_MARGINAL_BYTES_FOR_OP_RETURN_AND_OUTPUT +
                            1,
                    ).fill(0),
                ]),
            ),
        };
        expect(opReturnOutputTooLong.script.toHex()).to.equal(
            '6a0000000000000000000000000000',
        );
        await testWallet.sync();

        const oneByteTooLargeBroadcasted = await testWallet
            .action({
                outputs: [
                    opReturnOutputTooLong,
                    ...maxOutputsOnSingleTxUnderBroadcastSizeLimit,
                ],
            })
            .build()
            .broadcast();
        expect(oneByteTooLargeBroadcasted.broadcasted).to.have.length(2);

        // We have the OP_RETURN in the first tx
        const opReturnTx = await chronik.tx(
            oneByteTooLargeBroadcasted.broadcasted[0],
        );
        expect(opReturnTx.outputs[0].outputScript).to.equal(
            opReturnOutputTooLong.script.toHex(),
        );

        // But not the second
        const chainTxOmegaTx = await chronik.tx(
            oneByteTooLargeBroadcasted.broadcasted[1],
        );
        expect(chainTxOmegaTx.outputs[0].outputScript).to.equal(
            '76a9140000000000000000000000000000000000000b7588ac',
        );
    });
    it('We can handle a chained tx with exactly enough outputs that a 3rd tx is required', async () => {
        // Init the wallet
        const testWallet = createHDWallet(3, chronik);

        // Send 10M XEC
        const receiveAddress = testWallet.getReceiveAddress(0);
        const receiveScript = Script.fromAddress(receiveAddress);
        await runner.sendToScript(10_000_000_00n, receiveScript);

        // Iteratively discovered, this is true for 2 txs that each have 1 p2pkh input, all outputs p2pkh, no OP_RETURN
        const exactlyEnoughOutputsForThreeMaxSizeTxs = 5870;

        const exactlyEnoughOutputsForTwoMaxSizeTxs = getDustOutputs(
            exactlyEnoughOutputsForThreeMaxSizeTxs,
        );

        // Sync this time
        await testWallet.sync();
        const twoFullTxsBuilt = testWallet
            .clone()
            .action({
                outputs: exactlyEnoughOutputsForTwoMaxSizeTxs,
            })
            .build();

        // We get 2 txs in this chain
        expect(twoFullTxsBuilt.builtTxs).to.have.length(2);

        // Both are JUST under the max size
        expect(twoFullTxsBuilt.builtTxs[0].size()).to.equal(99977);
        expect(twoFullTxsBuilt.builtTxs[1].size()).to.equal(99977);

        const exactlyEnoughOutputsForAThirdTx = getDustOutputs(
            exactlyEnoughOutputsForThreeMaxSizeTxs + 1,
        );

        // Let's add just one more output
        await testWallet.sync();
        const threeTxsBuilt = testWallet
            .action({
                outputs: exactlyEnoughOutputsForAThirdTx,
            })
            .build();
        // We get 2 txs in this chain
        expect(threeTxsBuilt.builtTxs).to.have.length(3);

        // Both are JUST under the max size
        expect(threeTxsBuilt.builtTxs[0].size()).to.equal(99977);
        expect(threeTxsBuilt.builtTxs[1].size()).to.equal(99977);
        expect(threeTxsBuilt.builtTxs[2].size()).to.equal(219);

        // We can broadcast the txs
        const chainedTxBroadcastResult = await threeTxsBuilt.broadcast();
        expect(chainedTxBroadcastResult.success).to.equal(true);
        expect(chainedTxBroadcastResult.broadcasted).to.have.length(3);

        // The last tx has 2 outputs, because when we added one more output to total actions, we needed another chain tx, and we had
        // to make room for that by using a change output in the second tx which was no longer chainTxOmega
        const chainTxOmega = await chronik.tx(
            chainedTxBroadcastResult.broadcasted[2],
        );
        expect(chainTxOmega.inputs.length).to.equal(1);
        expect(chainTxOmega.outputs.length).to.equal(2);
    });
    it('We can handle SLP SLP_TOKEN_TYPE_FUNGIBLE token actions', async () => {
        // Init the wallet
        const slpWallet = createHDWallet(3, chronik);

        // Send 1M XEC to the wallet
        const inputSats = 1_000_000_00n;
        await runner.sendToScript(inputSats, slpWallet.script);

        // Sync the wallet
        await slpWallet.sync();

        // We can mint a fungible token with a mint baton
        const slpGenesisInfo = {
            tokenTicker: 'SLP',
            tokenName: 'SLP Test Token',
            url: 'cashtab.com',
            decimals: 0,
        };

        const genesisMintQty = 1_000n;

        // Construct the Action for this tx
        const slpGenesisAction: payment.Action = {
            outputs: [
                /** Blank OP_RETURN at outIdx 0 */
                { sats: 0n },
                /** Mint qty at outIdx 1, per SLP spec */
                {
                    sats: 546n,
                    tokenId: payment.GENESIS_TOKEN_ID_PLACEHOLDER,
                    script: slpWallet.script,
                    atoms: genesisMintQty,
                },
                /** Mint baton at outIdx 2, in valid spec range of range 2-255 */
                {
                    sats: 546n,
                    script: slpWallet.script,
                    tokenId: payment.GENESIS_TOKEN_ID_PLACEHOLDER,
                    isMintBaton: true,
                    atoms: 0n,
                },
            ],
            tokenActions: [
                /** SLP genesis action */
                {
                    type: 'GENESIS',
                    tokenType: {
                        protocol: 'SLP',
                        type: 'SLP_TOKEN_TYPE_FUNGIBLE',
                        number: 1,
                    },
                    genesisInfo: slpGenesisInfo,
                },
            ],
        };

        // Build and broadcast
        const resp = await slpWallet
            .action(slpGenesisAction)
            .build()
            .broadcast();

        const slpGenesisTokenId = resp.broadcasted[0];

        // It's a valid SLP genesis tx
        const tokenInfo = await chronik.token(slpGenesisTokenId);
        expect(tokenInfo.tokenType.type).to.equal('SLP_TOKEN_TYPE_FUNGIBLE');

        // We can get token supply from checking utxos
        const supply = (await chronik.tokenId(slpGenesisTokenId).utxos()).utxos
            .map(utxo => utxo.token!.atoms)
            .reduce((prev, curr) => prev + curr, 0n);
        expect(supply).to.equal(genesisMintQty);

        // Verify GENESIS transaction change address
        // GENESIS transaction structure: outIdx 0=OP_RETURN, 1=genesis qty, 2=mint baton, 3=XEC change
        // GENESIS doesn't need token change, so getChangeScript() is not called for changeScriptForTokens.
        // Only XEC change calls getChangeScript(), which uses changeIndex 0.
        const genesisTx = await chronik.tx(slpGenesisTokenId);
        const genesisXecChangeOutput = genesisTx.outputs[3];
        expect(genesisXecChangeOutput.token).to.equal(undefined);

        // XEC change should be at changeIndex 0 (first change output)
        const expectedGenesisChangeIndex = 0;
        const genesisChangeAddress = Address.fromScriptHex(
            genesisXecChangeOutput.outputScript,
        ).toString();
        const expectedGenesisChangeAddress = slpWallet.getChangeAddress(
            expectedGenesisChangeIndex,
        );
        expect(genesisChangeAddress).to.equal(expectedGenesisChangeAddress);

        // We can mint more of our test token
        const extendedMintQuantity = 333n;

        // Construct the Action for this tx
        const slpMintAction: payment.Action = {
            outputs: [
                /** Blank OP_RETURN at outIdx 0 */
                { sats: 0n },
                /** Mint qty at outIdx 1 (same as GENESIS) per SLP spec */
                {
                    sats: 546n,
                    script: slpWallet.script,
                    tokenId: slpGenesisTokenId,
                    atoms: extendedMintQuantity,
                },
                /** Some normal outputs to show we can have a mint baton at an outIdx > 2 */
                { sats: 1000n, script: MOCK_DESTINATION_SCRIPT },
                { sats: 1001n, script: MOCK_DESTINATION_SCRIPT },
                { sats: 1002n, script: MOCK_DESTINATION_SCRIPT },
                /** Mint baton at outIdx 5, in valid spec range of range 2-255 */
                {
                    sats: 546n,
                    script: slpWallet.script,
                    tokenId: slpGenesisTokenId,
                    isMintBaton: true,
                    atoms: 0n,
                },
            ],
            tokenActions: [
                /** SLP mint action */
                {
                    type: 'MINT',
                    tokenId: slpGenesisTokenId,
                    tokenType: SLP_TOKEN_TYPE_FUNGIBLE,
                },
            ],
        };

        // Build and broadcast the MINT tx
        const mintResponse = await slpWallet
            .action(slpMintAction)
            .build()
            .broadcast();
        const mintTxid = mintResponse.broadcasted[0];

        // Token supply has increased by the mint amount
        const updatedSupply = (
            await chronik.tokenId(slpGenesisTokenId).utxos()
        ).utxos
            .map(utxo => utxo.token!.atoms)
            .reduce((prev, curr) => prev + curr, 0n);

        expect(updatedSupply).to.equal(genesisMintQty + extendedMintQuantity);

        // Verify MINT transaction change address
        // MINT transaction structure: outIdx 0=OP_RETURN, 1=mint qty, 2-4=regular outputs, 5=mint baton, 6=XEC change
        // MINT doesn't need token change, so getChangeScript() is not called for changeScriptForTokens.
        // Only XEC change calls getChangeScript(), which uses changeIndex 1 (after GENESIS used 0).
        const mintTx = await chronik.tx(mintTxid);
        const mintXecChangeOutput = mintTx.outputs[6];
        expect(mintXecChangeOutput.token).to.equal(undefined);

        // XEC change should be at changeIndex 1 (second change output, after GENESIS)
        const expectedMintChangeIndex = 1;
        const mintChangeAddress = Address.fromScriptHex(
            mintXecChangeOutput.outputScript,
        ).toString();
        const expectedMintChangeAddress = slpWallet.getChangeAddress(
            expectedMintChangeIndex,
        );
        expect(mintChangeAddress).to.equal(expectedMintChangeAddress);

        // Include SLP_MAX_SEND_OUTPUTS-1 outputs so we can (just) fit token change AND a leftover output
        const tokenSendOutputs: payment.PaymentOutput[] = [];
        for (let i = 1; i <= SLP_MAX_SEND_OUTPUTS - 1; i++) {
            tokenSendOutputs.push({
                sats: 546n,
                script: slpWallet.script,
                tokenId: slpGenesisTokenId,
                atoms: BigInt(i),
            });
        }

        // We can SEND our test token
        const slpSendAction: payment.Action = {
            outputs: [
                /** Blank OP_RETURN at outIdx 0 */
                { sats: 0n },
                /**
                 * SEND qtys at outIdx 1-18
                 * In this way, we expect token change
                 * at outIdx 19, the higest available outIdx
                 * for SLP token outputs
                 */
                ...tokenSendOutputs,
            ],
            tokenActions: [
                /** SLP send action */
                {
                    type: 'SEND',
                    tokenId: slpGenesisTokenId,
                    tokenType: SLP_TOKEN_TYPE_FUNGIBLE,
                },
            ],
        };

        const slpSendActionTooManyOutputs: payment.Action = {
            outputs: [
                /** Blank OP_RETURN at outIdx 0 */
                { sats: 0n },
                /**
                 * SEND qtys at outIdx 1-17
                 * In this way, we expect token change
                 * at outIdx 19, the higest available outIdx
                 * for SLP token outputs
                 */
                ...tokenSendOutputs,
                // Add a single additional token output
                // We will try to add a token change output and this will be an output too far for spec
                {
                    sats: 546n,
                    script: slpWallet.script,
                    tokenId: slpGenesisTokenId,
                    atoms: BigInt(1n),
                },
            ],
            tokenActions: [
                /** SLP send action */
                {
                    type: 'SEND',
                    tokenId: slpGenesisTokenId,
                    tokenType: SLP_TOKEN_TYPE_FUNGIBLE,
                },
            ],
        };

        // Build and broadcast
        const sendResponse = await slpWallet
            .action(slpSendAction)
            .build()
            .broadcast();

        const slpSendTxid = sendResponse.broadcasted[0];

        const sendTx = await chronik.tx(slpSendTxid);
        expect(sendTx.tokenEntries).to.have.length(1);
        expect(sendTx.tokenEntries[0].txType).to.equal('SEND');
        expect(sendTx.tokenEntries[0].actualBurnAtoms).to.equal(0n);
        expect(sendTx.tokenStatus).to.equal('TOKEN_STATUS_NORMAL');

        // Verify change addresses for HD wallet
        // This transaction has both token change (at outIdx 19) and XEC change (at outIdx 20)
        // Each change output uses a new HD change address, incrementing from the previous changeIndex
        // Previous transactions: GENESIS used changeIndex 0, MINT used changeIndex 1
        // SEND: getChangeScript() for token change uses changeIndex 2, XEC change uses changeIndex 3

        // Token change is at output index 19 (outIdx 19)
        const tokenChangeOutput = sendTx.outputs[19];
        expect(tokenChangeOutput.token?.tokenId).to.equal(slpGenesisTokenId);

        // Token change should be at changeIndex 2
        const expectedTokenChangeIndex = 2;
        const tokenChangeAddress = Address.fromScriptHex(
            tokenChangeOutput.outputScript,
        ).toString();
        const expectedTokenChangeAddress = slpWallet.getChangeAddress(
            expectedTokenChangeIndex,
        );
        expect(tokenChangeAddress).to.equal(expectedTokenChangeAddress);

        // XEC change is at output index 20 (outIdx 20)
        const xecChangeOutput = sendTx.outputs[20];
        expect(xecChangeOutput.token).to.equal(undefined);

        // XEC change should be at changeIndex 3
        const expectedXecChangeIndex = 3;
        const xecChangeAddress = Address.fromScriptHex(
            xecChangeOutput.outputScript,
        ).toString();
        const expectedXecChangeAddress = slpWallet.getChangeAddress(
            expectedXecChangeIndex,
        );
        expect(xecChangeAddress).to.equal(expectedXecChangeAddress);

        // Verify token change and XEC change are different addresses
        // This confirms that each change output uses a different HD change address
        expect(tokenChangeAddress).to.not.equal(xecChangeAddress);

        // After transaction, changeIndex should be 4 (incremented from 2 to 4: token change 2->3, XEC change 3->4)
        expect(slpWallet.changeIndex).to.equal(4);

        // We cannot burn an SLP amount that we do not have exact utxos for
        const burnAtomsThatDoNotMatchUtxos = 300n;
        const slpCannotBurnAction: payment.Action = {
            outputs: [
                /** Blank OP_RETURN at outIdx 0 */
                { sats: 0n },
                /**
                 * We do not specify any token outputs
                 * for an SLP burn action
                 */
            ],
            tokenActions: [
                /** SLP burn action */
                {
                    type: 'BURN',
                    tokenId: slpGenesisTokenId,
                    burnAtoms: burnAtomsThatDoNotMatchUtxos,
                    tokenType: SLP_TOKEN_TYPE_FUNGIBLE,
                },
            ],
        };

        const burnAtoms = 333n;
        const slpBurnAction: payment.Action = {
            outputs: [
                /** Blank OP_RETURN at outIdx 0 */
                { sats: 0n },
                /**
                 * We do not specify any token outputs
                 * for an SLP burn action
                 */
            ],
            tokenActions: [
                /** SLP burn action */
                {
                    type: 'BURN',
                    tokenId: slpGenesisTokenId,
                    burnAtoms,
                    tokenType: SLP_TOKEN_TYPE_FUNGIBLE,
                },
            ],
        };

        // Build and broadcast
        const burnResponse = await slpWallet
            .action(slpBurnAction)
            .build()
            .broadcast();

        const burnTx = await chronik.tx(burnResponse.broadcasted[0]);
        // We have no change or other outputs in this tx
        expect(burnTx.outputs).to.have.length(1);
        expect(burnTx.tokenEntries).to.have.length(1);
        expect(burnTx.tokenEntries[0].txType).to.equal('BURN');
        expect(burnTx.tokenEntries[0].actualBurnAtoms).to.equal(burnAtoms);
        expect(burnTx.tokenEntries[0].intentionalBurnAtoms).to.equal(burnAtoms);
        expect(burnTx.tokenEntries[0].burnSummary).to.equal(``);
        expect(burnTx.tokenStatus).to.equal('TOKEN_STATUS_NORMAL');

        // Because we have no change outputs in this tx, the change index DOES NOT increment
        expect(slpWallet.changeIndex).to.equal(4);

        // We can burn exact atoms that do not match an existing utxo with a chained tx
        const chainedBurn = await slpWallet
            .action(slpCannotBurnAction)
            .build()
            .broadcast();
        expect(chainedBurn.success).to.equal(true);
        expect(chainedBurn.broadcasted).to.have.length(2);

        const burnUtxoPrepTxid = chainedBurn.broadcasted[0];
        const chainedBurnTxid = chainedBurn.broadcasted[1];

        const burnUtxoPrepTx = await chronik.tx(burnUtxoPrepTxid);
        const chainedBurnTx = await chronik.tx(chainedBurnTxid);

        expect(burnUtxoPrepTx.tokenEntries).to.have.length(1);
        expect(burnUtxoPrepTx.tokenEntries[0].txType).to.equal('SEND');
        expect(burnUtxoPrepTx.tokenEntries[0].actualBurnAtoms).to.equal(0n);
        expect(burnUtxoPrepTx.tokenStatus).to.equal('TOKEN_STATUS_NORMAL');

        expect(chainedBurnTx.tokenEntries).to.have.length(1);
        expect(chainedBurnTx.tokenEntries[0].txType).to.equal('BURN');
        expect(chainedBurnTx.tokenEntries[0].actualBurnAtoms).to.equal(
            burnAtomsThatDoNotMatchUtxos,
        );
        expect(chainedBurnTx.tokenEntries[0].intentionalBurnAtoms).to.equal(
            burnAtomsThatDoNotMatchUtxos,
        );
        expect(chainedBurnTx.tokenEntries[0].burnSummary).to.equal(``);
        expect(chainedBurnTx.tokenStatus).to.equal('TOKEN_STATUS_NORMAL');

        // If we build a TX that requires max spec outputs of SLP +1 due to requiring change, it will automatically be chained
        const chainedSendResponse = await slpWallet
            .action(slpSendActionTooManyOutputs)
            .build()
            .broadcast();
        expect(chainedSendResponse.success).to.equal(true);
        expect(chainedSendResponse.broadcasted).to.have.length(2);

        // Verify chained transactions and HD wallet change addresses
        const chainedTxAlpha = await chronik.tx(
            chainedSendResponse.broadcasted[0],
        );
        const chainedTxOmega = await chronik.tx(
            chainedSendResponse.broadcasted[1],
        );

        // Verify chainedTxAlpha has the expected structure
        expect(chainedTxAlpha.tokenEntries).to.have.length(1);
        expect(chainedTxAlpha.tokenEntries[0].txType).to.equal('SEND');
        expect(chainedTxAlpha.tokenStatus).to.equal('TOKEN_STATUS_NORMAL');

        // Verify chainedTxOmega has exactly 1 input from chainedTxAlpha
        expect(chainedTxOmega.inputs.length).to.equal(1);
        const chainedInput = chainedTxOmega.inputs[0];
        expect(chainedInput.prevOut.txid).to.equal(chainedTxAlpha.txid);

        // Verify HD wallet change addresses in chained transactions
        // The chained output (token change) in chainedTxAlpha should use a new change address
        const chainedOutputAlpha =
            chainedTxAlpha.outputs[chainedTxAlpha.outputs.length - 2];
        // Verify the input references the correct output index (2nd-to-last output)
        expect(chainedInput.prevOut.outIdx).to.equal(
            chainedTxAlpha.outputs.length - 2,
        );
        expect(chainedOutputAlpha.token?.tokenId).to.equal(slpGenesisTokenId);
        const chainedOutputAddress = Address.fromScriptHex(
            chainedOutputAlpha.outputScript,
        ).toString();
        // This should be a wallet change address
        const allWalletAddresses = slpWallet.getAllAddresses();
        expect(allWalletAddresses).to.include(chainedOutputAddress);
    });
    it('We can SEND SLP tokens with p2shInputData (chained tx, data in input)', async () => {
        const slpWallet = createHDWallet(130, chronik);
        await runner.sendToScript(1_000_000_00n, slpWallet.script);
        await slpWallet.sync();

        const slpGenesisInfo = {
            tokenTicker: 'SLP',
            tokenName: 'SLP Test Token',
            url: 'cashtab.com',
            decimals: 0,
        };
        const genesisMintQty = 1_000n;
        const slpGenesisAction: payment.Action = {
            outputs: [
                { sats: 0n },
                {
                    sats: 546n,
                    tokenId: payment.GENESIS_TOKEN_ID_PLACEHOLDER,
                    script: slpWallet.script,
                    atoms: genesisMintQty,
                },
                {
                    sats: 546n,
                    script: slpWallet.script,
                    tokenId: payment.GENESIS_TOKEN_ID_PLACEHOLDER,
                    isMintBaton: true,
                    atoms: 0n,
                },
            ],
            tokenActions: [
                {
                    type: 'GENESIS',
                    tokenType: {
                        protocol: 'SLP',
                        type: 'SLP_TOKEN_TYPE_FUNGIBLE',
                        number: 1,
                    },
                    genesisInfo: slpGenesisInfo,
                },
            ],
        };
        const genesisResp = await slpWallet
            .action(slpGenesisAction)
            .build()
            .broadcast();
        const slpGenesisTokenId = genesisResp.broadcasted[0];

        const lokad = strToBytes('INP4');
        const data = strToBytes('thisisatest');
        const p2shInputData = { lokad, data };
        const slpP2shInputDataAction: payment.Action = {
            outputs: [
                { sats: 0n },
                {
                    sats: 546n,
                    script: MOCK_DESTINATION_SCRIPT,
                    tokenId: slpGenesisTokenId,
                    atoms: 50n,
                    isMintBaton: false,
                },
            ],
            tokenActions: [
                {
                    type: 'SEND',
                    tokenId: slpGenesisTokenId,
                    tokenType: SLP_TOKEN_TYPE_FUNGIBLE,
                },
            ],
            p2shInputData,
        };

        const p2shResp = await slpWallet
            .action(slpP2shInputDataAction)
            .build()
            .broadcast();

        expect(p2shResp.success).to.equal(true);
        expect(p2shResp.broadcasted).to.have.length(2);

        const [dataPrepTxid, mainTxid] = p2shResp.broadcasted;
        const dataPrepTx = await chronik.tx(dataPrepTxid);
        const mainTx = await chronik.tx(mainTxid);

        const dataPrepScript = Script.fromOps([
            OP_DUP,
            OP_HASH160,
            pushBytesOp(slpWallet.pkh),
            OP_EQUALVERIFY,
            OP_CHECKSIGVERIFY,
            pushBytesOp(data),
            OP_EQUALVERIFY,
            pushBytesOp(lokad),
            OP_EQUAL,
        ]);
        const expectedP2shScript = Script.p2sh(
            shaRmd160(dataPrepScript.bytecode),
        );
        expect(dataPrepTx.outputs[1].outputScript).to.equal(
            expectedP2shScript.toHex(),
        );
        expect(dataPrepTx.outputs[1].sats).to.equal(857n);
        expect(dataPrepTx.tokenEntries).to.have.length(1);
        expect(dataPrepTx.tokenEntries[0].txType).to.equal('SEND');
        expect(mainTx.tokenEntries).to.have.length(1);
        expect(mainTx.tokenEntries[0].txType).to.equal('SEND');
        expect(mainTx.tokenEntries[0].actualBurnAtoms).to.equal(0n);

        const destUtxos = await chronik
            .address(MOCK_DESTINATION_ADDRESS)
            .utxos();
        const tokenUtxo = destUtxos.utxos.find(
            u => u.token?.tokenId === slpGenesisTokenId,
        );
        expect(tokenUtxo?.token?.atoms).to.equal(50n);

        const scriptSig = fromHex(mainTx.inputs[0].inputScript);
        const decoded = decodeInputData(scriptSig);
        expect(decoded).to.not.equal(undefined);
        expect(decoded!.address).to.equal(slpWallet.address);
        expect(decoded!.lokadId).to.deep.equal(lokad);
        expect(decoded!.data).to.deep.equal(data);
        expect(bytesToStr(decoded!.data)).to.equal('thisisatest');

        const inputHistory = await chronik.lokadId(toHex(lokad)).history();
        expect(inputHistory.txs).to.have.length(1);
        expect(inputHistory.txs[0].txid).to.equal(mainTxid);
    });
    it('We can send XEC with p2shInputData and OP_RETURN (extends data in tx)', async () => {
        const xecWallet = createHDWallet(150, chronik);
        await runner.sendToScript(1_000_000_00n, xecWallet.script);
        await xecWallet.sync();

        const lokadInput = strToBytes('INP5');
        const lokadOutput = strToBytes('OUT3');
        const p2shInputData = {
            lokad: lokadInput,
            data: strToBytes('thisisatest'),
        };
        const opReturnScript = new Script(
            fromHex(`6a04${toHex(lokadOutput)}04${toHex(strToBytes('test'))}`),
        );

        const xecP2shAction: payment.Action = {
            outputs: [
                { sats: 0n, script: opReturnScript },
                {
                    sats: 546n,
                    script: MOCK_DESTINATION_SCRIPT,
                },
            ],
            p2shInputData,
        };

        const resp = await xecWallet.action(xecP2shAction).build().broadcast();

        expect(resp.success).to.equal(true);
        expect(resp.broadcasted).to.have.length(2);

        const [dataPrepTxid, mainTxid] = resp.broadcasted;
        const dataPrepTx = await chronik.tx(dataPrepTxid);
        const mainTx = await chronik.tx(mainTxid);

        const dataPrepScript = Script.fromOps([
            OP_DUP,
            OP_HASH160,
            pushBytesOp(xecWallet.pkh),
            OP_EQUALVERIFY,
            OP_CHECKSIGVERIFY,
            pushBytesOp(p2shInputData.data),
            OP_EQUALVERIFY,
            pushBytesOp(lokadInput),
            OP_EQUAL,
        ]);
        const expectedP2shScript = Script.p2sh(
            shaRmd160(dataPrepScript.bytecode),
        );
        expect(dataPrepTx.outputs[0].outputScript).to.equal(
            expectedP2shScript.toHex(),
        );
        expect(dataPrepTx.outputs[0].sats).to.equal(813n);

        expect(mainTx.outputs[0].sats).to.equal(0n);
        expect(mainTx.outputs[0].outputScript).to.equal(opReturnScript.toHex());
        expect(mainTx.outputs[1].sats).to.equal(546n);

        const scriptSig = fromHex(mainTx.inputs[0].inputScript);
        const decoded = decodeInputData(scriptSig);
        expect(decoded).to.not.equal(undefined);
        expect(decoded!.address).to.equal(xecWallet.address);
        expect(bytesToStr(decoded!.data)).to.equal('thisisatest');

        const inputHistory = await chronik.lokadId(toHex(lokadInput)).history();
        expect(inputHistory.txs).to.have.length(1);
        expect(inputHistory.txs[0].txid).to.equal(mainTxid);

        const outputHistory = await chronik
            .lokadId(toHex(lokadOutput))
            .history();
        expect(outputHistory.txs).to.have.length(1);
        expect(outputHistory.txs[0].txid).to.equal(mainTxid);
    });
    it('We can SEND ALP tokens with p2shInputData and DATA action (extends data in tx)', async () => {
        const alpWallet = createHDWallet(160, chronik);
        await runner.sendToScript(1_000_000_00n, alpWallet.script);
        await alpWallet.sync();

        const alpGenesisInfo = {
            tokenTicker: 'ALP',
            tokenName: 'ALP Test',
            url: 'cashtab.com',
            decimals: 0,
            authPubkey: toHex(alpWallet.pk),
        };
        const genesisResp = await alpWallet
            .action({
                outputs: [
                    { sats: 0n },
                    {
                        sats: 546n,
                        script: alpWallet.script,
                        tokenId: payment.GENESIS_TOKEN_ID_PLACEHOLDER,
                        atoms: 1000n,
                    },
                ],
                tokenActions: [
                    {
                        type: 'GENESIS',
                        tokenType: ALP_TOKEN_TYPE_STANDARD,
                        genesisInfo: alpGenesisInfo,
                    },
                ],
            })
            .build()
            .broadcast();
        const alpTokenId = genesisResp.broadcasted[0];

        const lokadInput = strToBytes('INP6');
        const lokadOutput = strToBytes('OUT4');
        const p2shInputData = {
            lokad: lokadInput,
            data: strToBytes('thisisatest'),
        };
        const dataActionData = new Uint8Array([
            ...lokadOutput,
            ...strToBytes('thisisalsoatest'),
        ]);

        const alpP2shAction: payment.Action = {
            outputs: [
                { sats: 0n },
                {
                    sats: 546n,
                    script: MOCK_DESTINATION_SCRIPT,
                    tokenId: alpTokenId,
                    atoms: 50n,
                    isMintBaton: false,
                },
            ],
            tokenActions: [
                {
                    type: 'SEND',
                    tokenId: alpTokenId,
                    tokenType: ALP_TOKEN_TYPE_STANDARD,
                },
                { type: 'DATA', data: dataActionData },
            ],
            p2shInputData,
        };

        const resp = await alpWallet.action(alpP2shAction).build().broadcast();

        expect(resp.success).to.equal(true);
        expect(resp.broadcasted).to.have.length(2);

        const [dataPrepTxid, mainTxid] = resp.broadcasted;
        const dataPrepTx = await chronik.tx(dataPrepTxid);
        const mainTx = await chronik.tx(mainTxid);

        const dataPrepScript = Script.fromOps([
            OP_DUP,
            OP_HASH160,
            pushBytesOp(alpWallet.pkh),
            OP_EQUALVERIFY,
            OP_CHECKSIGVERIFY,
            pushBytesOp(p2shInputData.data),
            OP_EQUALVERIFY,
            pushBytesOp(lokadInput),
            OP_EQUAL,
        ]);
        const expectedP2shScript = Script.p2sh(
            shaRmd160(dataPrepScript.bytecode),
        );
        expect(dataPrepTx.outputs[1].outputScript).to.equal(
            expectedP2shScript.toHex(),
        );
        expect(dataPrepTx.outputs[1].sats).to.equal(874n);

        expect(mainTx.tokenEntries).to.have.length(1);
        expect(mainTx.tokenEntries[0].txType).to.equal('SEND');

        expect(mainTx.outputs[0].outputScript).to.include(
            toHex(dataActionData),
        );

        const scriptSig = fromHex(mainTx.inputs[0].inputScript);
        const decoded = decodeInputData(scriptSig);
        expect(decoded).to.not.equal(undefined);
        expect(decoded!.address).to.equal(alpWallet.address);
        expect(bytesToStr(decoded!.data)).to.equal('thisisatest');

        const inputHistory = await chronik.lokadId(toHex(lokadInput)).history();
        expect(inputHistory.txs).to.have.length(1);
        expect(inputHistory.txs[0].txid).to.equal(mainTxid);

        const outputHistory = await chronik
            .lokadId(toHex(lokadOutput))
            .history();
        expect(outputHistory.txs).to.have.length(1);
        expect(outputHistory.txs[0].txid).to.equal(mainTxid);
    });
    it('We can handle ALP ALP_TOKEN_TYPE_STANDARD token actions', async () => {
        // Init the wallet
        const alpWallet = createHDWallet(4, chronik);

        // Send 1M XEC to the wallet
        const inputSats = 1_000_000_00n;
        const receiveAddress = alpWallet.getReceiveAddress(0);
        const receiveScript = Script.fromAddress(receiveAddress);
        await runner.sendToScript(inputSats, receiveScript);

        // Sync the wallet
        await alpWallet.sync();

        // We can GENESIS a fungible token with multiple mint quantities and multiple mint batons
        const alpGenesisInfo = {
            tokenTicker: 'ALP',
            tokenName: 'ALP Test Token',
            url: 'cashtab.com',
            decimals: 0,
            /** ALP allows arbitrary data in genesis */
            data: 'deadbeef',
            authPubkey: toHex(alpWallet.pk),
        };

        const genesisMintQtyAlpha = 1_000n;
        const genesisMintQtyBeta = 2_000n;

        // Construct the Action for this tx
        const alpGenesisAction: payment.Action = {
            outputs: [
                /** Blank OP_RETURN at outIdx 0 */
                { sats: 0n },
                /** Misc XEC output at outIdx 1, there is no spec req in ALP for genesis qty at outIdx 1 */
                { sats: 5_555n, script: alpWallet.script },
                /** Mint qty at outIdx 2 for a token we do not have */
                {
                    sats: 546n,
                    script: alpWallet.script,
                    tokenId: payment.GENESIS_TOKEN_ID_PLACEHOLDER,
                    atoms: genesisMintQtyAlpha,
                },
                /** Another misc XEC output at outIdx 2, to show we support non-consecutive mint quantities */
                { sats: 3_333n, script: alpWallet.script },
                /** Mint qty at outIdx 3 */
                {
                    sats: 546n,
                    script: alpWallet.script,
                    tokenId: payment.GENESIS_TOKEN_ID_PLACEHOLDER,
                    atoms: genesisMintQtyBeta,
                },
                /**
                 * Another misc XEC output at outIdx 4, to show
                 * that mintBaton outIdx does not necessarily
                 * immediately follow mint qty */
                { sats: 5_555n, script: alpWallet.script },
                /** Mint baton at outIdx 5 */
                {
                    sats: 546n,
                    script: alpWallet.script,
                    tokenId: payment.GENESIS_TOKEN_ID_PLACEHOLDER,
                    isMintBaton: true,
                    atoms: 0n,
                },
                /** Another mint baton at outIdx 6 */
                {
                    sats: 546n,
                    script: alpWallet.script,
                    tokenId: payment.GENESIS_TOKEN_ID_PLACEHOLDER,
                    isMintBaton: true,
                    atoms: 0n,
                },
            ],
            tokenActions: [
                {
                    type: 'GENESIS',
                    tokenType: {
                        protocol: 'ALP',
                        type: 'ALP_TOKEN_TYPE_STANDARD',
                        number: 0,
                    },
                    genesisInfo: alpGenesisInfo,
                },
            ],
        };

        // Build and broadcast
        const resp = await alpWallet
            .action(alpGenesisAction)
            .build()
            .broadcast();

        const alpGenesisTokenId = resp.broadcasted[0];

        // It's a valid ALP genesis tx
        const tokenInfo = await chronik.token(alpGenesisTokenId);
        expect(tokenInfo.tokenType.type).to.equal('ALP_TOKEN_TYPE_STANDARD');

        // We can get token supply from checking utxos
        const supply = (await chronik.tokenId(alpGenesisTokenId).utxos()).utxos
            .map(utxo => utxo.token!.atoms)
            .reduce((prev, curr) => prev + curr, 0n);
        expect(supply).to.equal(genesisMintQtyAlpha + genesisMintQtyBeta);

        // We get the expected number of mint batons
        const alpTokenUtxos = await chronik.tokenId(alpGenesisTokenId).utxos();
        let numBatons = 0;
        alpTokenUtxos.utxos.forEach(tokenUtxo => {
            if (tokenUtxo.token?.isMintBaton) {
                numBatons += 1;
            }
        });
        expect(numBatons).to.equal(2);

        // Verify GENESIS transaction change address
        // GENESIS transaction structure: outIdx 0=OP_RETURN, 1-7=user outputs, 8=XEC change
        // GENESIS doesn't need token change, so getChangeScript() is not called for changeScriptForTokens.
        // Only XEC change calls getChangeScript(), which uses changeIndex 0.
        const genesisTx = await chronik.tx(alpGenesisTokenId);
        const genesisXecChangeOutput = genesisTx.outputs[8];
        expect(genesisXecChangeOutput.token).to.equal(undefined);

        // XEC change should be at changeIndex 0 (first change output)
        const expectedGenesisChangeIndex = 0;
        const genesisChangeAddress = Address.fromScriptHex(
            genesisXecChangeOutput.outputScript,
        ).toString();
        const expectedGenesisChangeAddress = alpWallet.getChangeAddress(
            expectedGenesisChangeIndex,
        );
        expect(genesisChangeAddress).to.equal(expectedGenesisChangeAddress);

        // We can mint more of our ALP test token
        // NB we cannot combine MINT with SEND for ALP txs
        // NB it would be on-spec to combine MINT with BURN for ALP,
        // but this is NOT supported by ecash-wallet as we would have to
        // provide exact-quantity utxos

        const extendedMintQuantityAlpha = 3_000n;
        const extendedMintQuantityBeta = 5_000n;

        // Construct the Action for this tx
        const alpMintAction: payment.Action = {
            outputs: [
                /** Blank OP_RETURN at outIdx 0 */
                { sats: 0n },
                /** Mint qty at outIdx 1 */
                {
                    sats: 546n,
                    script: alpWallet.script,
                    tokenId: alpGenesisTokenId,
                    atoms: extendedMintQuantityAlpha,
                },
                /** A non-token output at outIdx 2 */
                { sats: 1000n, script: MOCK_DESTINATION_SCRIPT },
                /** Another mint qty at outIdx 3 as ALP supports multiple non-consecutive mint quantities */
                {
                    sats: 546n,
                    script: alpWallet.script,
                    tokenId: alpGenesisTokenId,
                    atoms: extendedMintQuantityBeta,
                },
                /** Some normal outputs to show we can have a mint baton anywhere later */
                { sats: 1001n, script: MOCK_DESTINATION_SCRIPT },
                { sats: 1002n, script: MOCK_DESTINATION_SCRIPT },
                /** Mint baton at outIdx 6 */
                {
                    sats: 546n,
                    script: alpWallet.script,
                    tokenId: alpGenesisTokenId,
                    isMintBaton: true,
                    atoms: 0n,
                },
                /** Another mint baton at outIdx 7 because ALP lets you mint multiple mint batons */
                {
                    sats: 546n,
                    script: alpWallet.script,
                    tokenId: alpGenesisTokenId,
                    isMintBaton: true,
                    atoms: 0n,
                },
            ],
            tokenActions: [
                /** ALP mint action */ {
                    type: 'MINT',
                    tokenId: alpGenesisTokenId,
                    tokenType: ALP_TOKEN_TYPE_STANDARD,
                },
            ],
        };

        // Build and broadcast the MINT tx
        const mintResponse = await alpWallet
            .action(alpMintAction)
            .build()
            .broadcast();
        const mintTxid = mintResponse.broadcasted[0];

        // Token supply has increased by the mint amount
        const updatedSupply = (
            await chronik.tokenId(alpGenesisTokenId).utxos()
        ).utxos
            .map(utxo => utxo.token!.atoms)
            .reduce((prev, curr) => prev + curr, 0n);
        expect(updatedSupply).to.equal(
            genesisMintQtyAlpha +
                genesisMintQtyBeta +
                extendedMintQuantityAlpha +
                extendedMintQuantityBeta,
        );

        // Verify MINT transaction change address
        // MINT transaction structure: outIdx 0=OP_RETURN, 1-7=user outputs, 8=XEC change
        // MINT doesn't need token change, so getChangeScript() is not called for changeScriptForTokens.
        // Only XEC change calls getChangeScript(), which uses changeIndex 1 (after GENESIS used 0).
        const mintTx = await chronik.tx(mintTxid);
        const mintXecChangeOutput = mintTx.outputs[8];
        expect(mintXecChangeOutput.token).to.equal(undefined);

        // XEC change should be at changeIndex 1 (second change output, after GENESIS)
        const expectedMintChangeIndex = 1;
        const mintChangeAddress = Address.fromScriptHex(
            mintXecChangeOutput.outputScript,
        ).toString();
        const expectedMintChangeAddress = alpWallet.getChangeAddress(
            expectedMintChangeIndex,
        );
        expect(mintChangeAddress).to.equal(expectedMintChangeAddress);

        // Now we expect an additional mint baton
        const alpTokenUtxosAfterMint = await chronik
            .tokenId(alpGenesisTokenId)
            .utxos();
        let numBatonsNow = 0;
        alpTokenUtxosAfterMint.utxos.forEach(tokenUtxo => {
            if (tokenUtxo.token?.isMintBaton) {
                numBatonsNow += 1;
            }
        });
        expect(numBatonsNow).to.equal(numBatons + 1);

        // We can MINT and BURN the same tokenId ... if we want to for some reason
        const extendedMintQuantityDelta = 1n;

        // NB the burn qty must be exactly summable by inputs for a MINT + BURN, as we can not also have SEND for the same tokenId
        const burnAtomsWithMint = 1000n;

        // Construct the Action for this tx
        const alpMintandBurnAction: payment.Action = {
            outputs: [
                /** Blank OP_RETURN at outIdx 0 */
                { sats: 0n },
                /** Mint qty at outIdx 1 */
                {
                    sats: 546n,
                    script: alpWallet.script,
                    tokenId: alpGenesisTokenId,
                    atoms: extendedMintQuantityDelta,
                },
                /** Mint baton at outIdx 2 */
                {
                    sats: 546n,
                    script: alpWallet.script,
                    tokenId: alpGenesisTokenId,
                    atoms: 0n,
                    isMintBaton: true,
                },
            ],
            tokenActions: [
                {
                    type: 'MINT',
                    tokenId: alpGenesisTokenId,
                    tokenType: ALP_TOKEN_TYPE_STANDARD,
                },
                {
                    type: 'BURN',
                    tokenId: alpGenesisTokenId,
                    burnAtoms: burnAtomsWithMint,
                    tokenType: ALP_TOKEN_TYPE_STANDARD,
                },
            ],
        };

        // Build and broadcast the MINT tx
        const mintBurn = await alpWallet
            .action(alpMintandBurnAction)
            .build()
            .broadcast();

        const mintAndBurnTx = await chronik.tx(mintBurn.broadcasted[0]);

        // This is a valid MINT and BURN tx
        expect(mintAndBurnTx.tokenEntries).to.have.length(1);
        expect(mintAndBurnTx.tokenEntries[0].txType).to.equal('MINT');
        expect(mintAndBurnTx.tokenEntries[0].actualBurnAtoms).to.equal(
            burnAtomsWithMint,
        );
        expect(mintAndBurnTx.tokenEntries[0].intentionalBurnAtoms).to.equal(
            burnAtomsWithMint,
        );
        expect(mintAndBurnTx.tokenEntries[0].burnsMintBatons).to.equal(false);
        // I dunno if I would call this normal but I don't have a better idea
        expect(mintAndBurnTx.tokenStatus).to.equal('TOKEN_STATUS_NORMAL');

        // Verify MINT+BURN transaction change address
        // MINT+BURN transaction structure: outIdx 0=OP_RETURN, 1=mint qty, 2=mint baton, 3=XEC change
        // MINT+BURN doesn't need token change, so getChangeScript() is not called for changeScriptForTokens.
        // Only XEC change calls getChangeScript(), which uses changeIndex 2 (after GENESIS used 0, MINT used 1).
        const mintAndBurnXecChangeOutput = mintAndBurnTx.outputs[3];
        expect(mintAndBurnXecChangeOutput.token).to.equal(undefined);

        // XEC change should be at changeIndex 2 (third change output, after GENESIS and MINT)
        const expectedMintAndBurnChangeIndex = 2;
        const mintAndBurnChangeAddress = Address.fromScriptHex(
            mintAndBurnXecChangeOutput.outputScript,
        ).toString();
        const expectedMintAndBurnChangeAddress = alpWallet.getChangeAddress(
            expectedMintAndBurnChangeIndex,
        );
        expect(mintAndBurnChangeAddress).to.equal(
            expectedMintAndBurnChangeAddress,
        );

        // Token supply has increased by the mint amount AND decreased by the burn amount 🤯
        const latestSupply = (
            await chronik.tokenId(alpGenesisTokenId).utxos()
        ).utxos
            .map(utxo => utxo.token!.atoms)
            .reduce((prev, curr) => prev + curr, 0n);
        expect(latestSupply).to.equal(
            updatedSupply + extendedMintQuantityDelta - burnAtomsWithMint,
        );

        // We can mint more, and also include a second genesis tx
        /**
         * TODO
         * [] Perhaps we should make minting 1 mint baton the DEFAULT
         *    condition. Could see it being pretty easy to accidentally
         *    NOT mint another baton, thereby burning (mb the only) baton
         */

        const extendedMintQuantityGamma = 5n;
        const alpGenesisBetaMintQty = 1000n;

        const alpGenesisInfoBeta = {
            tokenTicker: 'BETA',
            tokenName: 'ALP Test Token Beta',
            url: 'cashtab.com',
            decimals: 9,
            /** ALP allows arbitrary data in genesis */
            data: 'abadcafe',
            authPubkey: toHex(alpWallet.pk),
        };

        // Construct the Action for this tx
        const alpGenesisAndMintAction: payment.Action = {
            outputs: [
                /** Blank OP_RETURN at outIdx 0 */
                { sats: 0n },
                /** Genesis mint qty at outIdx 1*/
                {
                    sats: 546n,
                    script: alpWallet.script,
                    tokenId: payment.GENESIS_TOKEN_ID_PLACEHOLDER,
                    atoms: alpGenesisBetaMintQty,
                },
                /** NB no mint baton for this genesis */
                /** Mint qty for slpGenesisAlpha at outIdx 1*/
                {
                    sats: 546n,
                    script: alpWallet.script,
                    tokenId: alpGenesisTokenId,
                    atoms: extendedMintQuantityGamma,
                },
                /** NB no mint baton for alpGenesisTokenId, so impact is we burn a mint baton */
            ],
            tokenActions: [
                {
                    type: 'GENESIS',
                    tokenType: {
                        protocol: 'ALP',
                        type: 'ALP_TOKEN_TYPE_STANDARD',
                        number: 0,
                    },
                    genesisInfo: alpGenesisInfoBeta,
                },
                {
                    type: 'MINT',
                    tokenId: alpGenesisTokenId,
                    tokenType: ALP_TOKEN_TYPE_STANDARD,
                },
            ],
        };

        // Build and broadcast
        const genesisAndMintResp = await alpWallet
            .action(alpGenesisAndMintAction)
            .build()
            .broadcast();

        const alpGenesisTokenIdBeta = genesisAndMintResp.broadcasted[0];

        // It's a valid ALP genesis tx
        const tokenInfoBeta = await chronik.token(alpGenesisTokenIdBeta);
        expect(tokenInfoBeta.tokenType.type).to.equal(
            'ALP_TOKEN_TYPE_STANDARD',
        );

        // Verify GENESIS+MINT transaction change address
        // GENESIS+MINT transaction structure: outIdx 0=OP_RETURN, 1=genesis qty, 2=mint qty, 3=XEC change
        // GENESIS+MINT doesn't need token change, so getChangeScript() is not called for changeScriptForTokens.
        // Only XEC change calls getChangeScript(), which uses changeIndex 3 (after GENESIS=0, MINT=1, MINT+BURN=2).
        const genesisAndMintTx = await chronik.tx(alpGenesisTokenIdBeta);
        const genesisAndMintXecChangeOutput = genesisAndMintTx.outputs[3];
        expect(genesisAndMintXecChangeOutput.token).to.equal(undefined);

        // XEC change should be at changeIndex 3 (fourth change output, after GENESIS, MINT, and MINT+BURN)
        const expectedGenesisAndMintChangeIndex = 3;
        const genesisAndMintChangeAddress = Address.fromScriptHex(
            genesisAndMintXecChangeOutput.outputScript,
        ).toString();
        const expectedGenesisAndMintChangeAddress = alpWallet.getChangeAddress(
            expectedGenesisAndMintChangeIndex,
        );
        expect(genesisAndMintChangeAddress).to.equal(
            expectedGenesisAndMintChangeAddress,
        );

        // We can get token supply from checking utxos
        const tokenBetaSupply = (
            await chronik.tokenId(alpGenesisTokenIdBeta).utxos()
        ).utxos
            .map(utxo => utxo.token!.atoms)
            .reduce((prev, curr) => prev + curr, 0n);
        expect(tokenBetaSupply).to.equal(alpGenesisBetaMintQty);

        // We get the expected number of mint batons for the new token, 0
        // NB we burned a mint baton with this tx without specifying any burn instructions
        // [] TODO, we should throw an error for this condition
        const alpTokenUtxosBeta = await chronik
            .tokenId(alpGenesisTokenIdBeta)
            .utxos();
        let numBatonsBeta = 0;
        alpTokenUtxosBeta.utxos.forEach(tokenUtxo => {
            if (tokenUtxo.token?.isMintBaton) {
                numBatonsBeta += 1;
            }
        });
        expect(numBatonsBeta).to.equal(0);

        // We burned a mint baton for the first token
        const alpTokenUtxosAfterSecondMint = await chronik
            .tokenId(alpGenesisTokenId)
            .utxos();
        let numBatonsAfterBurn = 0;
        alpTokenUtxosAfterSecondMint.utxos.forEach(tokenUtxo => {
            if (tokenUtxo.token?.isMintBaton) {
                numBatonsAfterBurn += 1;
            }
        });
        expect(numBatonsAfterBurn).to.equal(numBatonsNow - 1);

        // We can send multiple tokens in the same tx

        // Note that we expect a change output for BOTH tokens
        // So lets only include TWO fewer outputs than ALP_POLICY_MAX_OUTPUTS
        const alpSendOutputs: payment.PaymentOutput[] = [];
        const EXPECTED_CHANGE_OUTPUTS = 2;
        for (
            let i = 1;
            i <= ALP_POLICY_MAX_OUTPUTS - EXPECTED_CHANGE_OUTPUTS;
            i++
        ) {
            alpSendOutputs.push({
                sats: 546n,
                script: MOCK_DESTINATION_SCRIPT,
                // mix of outputs for each token
                tokenId:
                    i % 2 === 0 ? alpGenesisTokenId : alpGenesisTokenIdBeta,
                atoms: BigInt(i),
            });
        }

        // We can SEND our test token
        const alpSendAction: payment.Action = {
            outputs: [
                /** Blank OP_RETURN at outIdx 0 */
                { sats: 0n },
                /**
                 * SEND qtys at outIdx 1-27
                 * In this way, we expect token change
                 * at outIdx 29, the higest available outIdx
                 * for ALP token outputs
                 */
                ...alpSendOutputs,
            ],
            tokenActions: [
                /** ALP send action for first token */
                {
                    type: 'SEND',
                    tokenId: alpGenesisTokenId,
                    tokenType: ALP_TOKEN_TYPE_STANDARD,
                },
                /** ALP send action for 2nd token */
                {
                    type: 'SEND',
                    tokenId: alpGenesisTokenIdBeta,
                    tokenType: ALP_TOKEN_TYPE_STANDARD,
                },
            ],
        };

        // This action SENDs two tokenIds to 27 outputs. It cannot fit in a
        // single tx because the combined OP_RETURN would exceed 223 bytes, so
        // ecash-wallet auto-chains one send per tokenId (2 txs).
        // NB we build on a clone and do not broadcast, so we do not disturb the
        // wallet state the rest of this test depends on. The full broadcast
        // flow is covered by the dedicated multi-tokenId chaining tests.
        const multiTokenChained = alpWallet
            .clone()
            .action(alpSendAction)
            .build(ALL_BIP143);
        expect(multiTokenChained.txs.length).to.equal(2);

        // Ok let's cull some outputs
        // Take the first 9 outputs. NB this will give us an OP_RETURN of 218 bytes
        const alpSendOutputsThatFit = alpSendOutputs.slice(0, 9);

        const alpSendActionThatWorks: payment.Action = {
            outputs: [
                /** Blank OP_RETURN at outIdx 0 */
                { sats: 0n },
                /**
                 * SEND qtys at outIdx 1-9
                 * In this way, we expect token change
                 * at outIdx 10 and outIdx 11
                 *
                 * Not the highest available outIdx for ALP,
                 * but the highest available given a 223-byte
                 * OP_RETURN constraint
                 */
                ...alpSendOutputsThatFit,
            ],
            tokenActions: [
                /** ALP send action for first token */
                {
                    type: 'SEND',
                    tokenId: alpGenesisTokenId,
                    tokenType: ALP_TOKEN_TYPE_STANDARD,
                },
                /** ALP send action for 2nd token */
                {
                    type: 'SEND',
                    tokenId: alpGenesisTokenIdBeta,
                    tokenType: ALP_TOKEN_TYPE_STANDARD,
                },
            ],
        };

        const alpSendResponse = await alpWallet
            .action(alpSendActionThatWorks)
            .build()
            .broadcast();

        const alpSendTxid = alpSendResponse.broadcasted[0];

        const sendTx = await chronik.tx(alpSendTxid);
        // We sent two tokens
        expect(sendTx.tokenEntries).to.have.length(2);
        expect(sendTx.tokenEntries[0].txType).to.equal('SEND');
        expect(sendTx.tokenEntries[0].actualBurnAtoms).to.equal(0n);
        expect(sendTx.tokenStatus).to.equal('TOKEN_STATUS_NORMAL');

        // Verify change addresses for HD wallet
        // This transaction has two token change outputs (one for each token) and XEC change
        // Previous transactions: GENESIS used changeIndex 0, MINT used changeIndex 1, MINT+BURN used changeIndex 2, GENESIS+MINT used changeIndex 3
        // SEND: getChangeScript() for first token change uses changeIndex 4, second token change uses changeIndex 5, XEC change uses changeIndex 6

        // First token change is at output index 10 (outIdx 10)
        const firstTokenChangeOutput = sendTx.outputs[10];
        expect(firstTokenChangeOutput.token?.tokenId).to.equal(
            alpGenesisTokenId,
        );

        // First token change should be at changeIndex 4
        const expectedFirstTokenChangeIndex = 4;
        const firstTokenChangeAddress = Address.fromScriptHex(
            firstTokenChangeOutput.outputScript,
        ).toString();
        const expectedFirstTokenChangeAddress = alpWallet.getChangeAddress(
            expectedFirstTokenChangeIndex,
        );
        expect(firstTokenChangeAddress).to.equal(
            expectedFirstTokenChangeAddress,
        );

        // Second token change is at output index 11 (outIdx 11)
        const secondTokenChangeOutput = sendTx.outputs[11];
        expect(secondTokenChangeOutput.token?.tokenId).to.equal(
            alpGenesisTokenIdBeta,
        );

        // Second token change should be at changeIndex 5
        const expectedSecondTokenChangeIndex = 5;
        const secondTokenChangeAddress = Address.fromScriptHex(
            secondTokenChangeOutput.outputScript,
        ).toString();
        const expectedSecondTokenChangeAddress = alpWallet.getChangeAddress(
            expectedSecondTokenChangeIndex,
        );
        expect(secondTokenChangeAddress).to.equal(
            expectedSecondTokenChangeAddress,
        );

        // XEC change is at output index 12 (outIdx 12)
        const xecChangeOutput = sendTx.outputs[12];
        expect(xecChangeOutput.token).to.equal(undefined);

        // XEC change should be at changeIndex 6
        const expectedXecChangeIndex = 6;
        const xecChangeAddress = Address.fromScriptHex(
            xecChangeOutput.outputScript,
        ).toString();
        const expectedXecChangeAddress = alpWallet.getChangeAddress(
            expectedXecChangeIndex,
        );
        expect(xecChangeAddress).to.equal(expectedXecChangeAddress);

        // Verify token change and XEC change are different addresses
        // This confirms that each change output uses a different HD change address
        expect(firstTokenChangeAddress).to.not.equal(secondTokenChangeAddress);
        expect(firstTokenChangeAddress).to.not.equal(xecChangeAddress);
        expect(secondTokenChangeAddress).to.not.equal(xecChangeAddress);

        // After transaction, changeIndex should be 7 (incremented from 4 to 7: first token change 4->5, second token change 5->6, XEC change 6->7)
        expect(alpWallet.changeIndex).to.equal(7);

        // Burn all of token 2 and some of token 1
        // We can build and broadcast an ALP BURN
        const alpGenesisTokenIdBurnAtoms = 10n;
        const alpGenesisTokenIdBetaBurnAtomsCannotBurnAll = 100n;

        // ecash-wallet infers a SEND action for ALP token change when exact atoms aren't available
        const alpDoubleBurn: payment.Action = {
            outputs: [
                /** Blank OP_RETURN at outIdx 0 */
                { sats: 0n },
                /** Specify a send for alpGenesisTokenId */
                {
                    sats: 546n,
                    script: MOCK_DESTINATION_SCRIPT,
                    tokenId: alpGenesisTokenId,
                    atoms: 111n,
                },
                /**
                 * We don't specify any token SEND outputs
                 * for alpGenesisTokenIdBeta, since we
                 * want to just burn it
                 */
            ],
            tokenActions: [
                /** ALP send action for first token */
                {
                    type: 'SEND',
                    tokenId: alpGenesisTokenId,
                    tokenType: ALP_TOKEN_TYPE_STANDARD,
                },
                /** ALP burn action for 2nd token */
                {
                    type: 'BURN',
                    tokenId: alpGenesisTokenIdBeta,
                    burnAtoms: alpGenesisTokenIdBetaBurnAtomsCannotBurnAll,
                    tokenType: ALP_TOKEN_TYPE_STANDARD,
                },
                {
                    type: 'BURN',
                    tokenId: alpGenesisTokenId,
                    burnAtoms: alpGenesisTokenIdBurnAtoms,
                    tokenType: ALP_TOKEN_TYPE_STANDARD,
                },
            ],
        };

        // Build and broadcast
        const burnResponse = await alpWallet
            .action(alpDoubleBurn)
            .build()
            .broadcast();

        const burnTx = await chronik.tx(burnResponse.broadcasted[0]);
        expect(burnTx.tokenEntries).to.have.length(2);
        expect(burnTx.tokenEntries[0].txType).to.equal('SEND');
        expect(burnTx.tokenEntries[0].actualBurnAtoms).to.equal(
            alpGenesisTokenIdBurnAtoms,
        );
        expect(burnTx.tokenEntries[0].intentionalBurnAtoms).to.equal(
            alpGenesisTokenIdBurnAtoms,
        );
        expect(burnTx.tokenEntries[1].actualBurnAtoms).to.equal(
            alpGenesisTokenIdBetaBurnAtomsCannotBurnAll,
        );
        expect(burnTx.tokenEntries[1].intentionalBurnAtoms).to.equal(
            alpGenesisTokenIdBetaBurnAtomsCannotBurnAll,
        );
        expect(burnTx.tokenStatus).to.equal('TOKEN_STATUS_NORMAL');

        // Verify change addresses for BURN transaction with SEND actions
        // This transaction has token change for alpGenesisTokenId (from SEND action), token change for alpGenesisTokenIdBeta (from SEND action), and XEC change
        // Previous transactions: GENESIS=0, MINT=1, MINT+BURN=2, GENESIS+MINT=3, SEND (first token=4, second token=5, XEC=6)
        // BURN: getChangeScript() for alpGenesisTokenId token change uses changeIndex 7, alpGenesisTokenIdBeta token change uses changeIndex 8, XEC change uses changeIndex 9

        // Token change for alpGenesisTokenId is at output index 2 (outIdx 2)
        const burnTokenChangeOutputAlpha = burnTx.outputs[2];
        expect(burnTokenChangeOutputAlpha.token?.tokenId).to.equal(
            alpGenesisTokenId,
        );

        // Token change for alpGenesisTokenId should be at changeIndex 7
        const expectedBurnTokenChangeIndexAlpha = 7;
        const burnTokenChangeAddressAlpha = Address.fromScriptHex(
            burnTokenChangeOutputAlpha.outputScript,
        ).toString();
        const expectedBurnTokenChangeAddressAlpha = alpWallet.getChangeAddress(
            expectedBurnTokenChangeIndexAlpha,
        );
        expect(burnTokenChangeAddressAlpha).to.equal(
            expectedBurnTokenChangeAddressAlpha,
        );

        // Token change for alpGenesisTokenIdBeta is at output index 3 (outIdx 3)
        const burnTokenChangeOutputBeta = burnTx.outputs[3];
        expect(burnTokenChangeOutputBeta.token?.tokenId).to.equal(
            alpGenesisTokenIdBeta,
        );

        // Token change for alpGenesisTokenIdBeta should be at changeIndex 8
        const expectedBurnTokenChangeIndexBeta = 8;
        const burnTokenChangeAddressBeta = Address.fromScriptHex(
            burnTokenChangeOutputBeta.outputScript,
        ).toString();
        const expectedBurnTokenChangeAddressBeta = alpWallet.getChangeAddress(
            expectedBurnTokenChangeIndexBeta,
        );
        expect(burnTokenChangeAddressBeta).to.equal(
            expectedBurnTokenChangeAddressBeta,
        );

        // XEC change is at the last output
        const burnXecChangeOutput = burnTx.outputs[burnTx.outputs.length - 1];
        expect(burnXecChangeOutput.token).to.equal(undefined);

        // XEC change should be at changeIndex 9
        const expectedBurnXecChangeIndex = 9;
        const burnXecChangeAddress = Address.fromScriptHex(
            burnXecChangeOutput.outputScript,
        ).toString();
        const expectedBurnXecChangeAddress = alpWallet.getChangeAddress(
            expectedBurnXecChangeIndex,
        );
        expect(burnXecChangeAddress).to.equal(expectedBurnXecChangeAddress);

        // Verify all change addresses are different
        expect(burnTokenChangeAddressAlpha).to.not.equal(
            burnTokenChangeAddressBeta,
        );
        expect(burnTokenChangeAddressAlpha).to.not.equal(burnXecChangeAddress);
        expect(burnTokenChangeAddressBeta).to.not.equal(burnXecChangeAddress);

        // After transaction, changeIndex should be 10 (incremented from 7 to 10: alpGenesisTokenId token change 7->8, alpGenesisTokenIdBeta token change 8->9, XEC change 9->10)
        expect(alpWallet.changeIndex).to.equal(10);

        // After transaction, changeIndex should be 10 (incremented from 7 to 10: alpGenesisTokenId token change 7->8, alpGenesisTokenIdBeta token change 8->9, XEC change 9->10)
        expect(alpWallet.changeIndex).to.equal(10);

        // We can get an error msg explaining token utxos we are missing, including mint batons
        const tokenWeDoNotHave = '11'.repeat(32);
        const outOfReachAlpAction: payment.Action = {
            outputs: [
                /** Blank OP_RETURN at outIdx 0 */
                { sats: 0n },
                /** Specify a send for alpGenesisTokenId, but more than we have */
                {
                    sats: 546n,
                    script: MOCK_DESTINATION_SCRIPT,
                    tokenId: alpGenesisTokenId,
                    atoms: 1_000_000_000_000n,
                },
                /** Mint qty at outIdx 1, but no mint baton*/
                {
                    sats: 546n,
                    script: alpWallet.script,
                    tokenId: tokenWeDoNotHave,
                    atoms: 1n,
                },
            ],
            tokenActions: [
                {
                    type: 'SEND',
                    tokenId: alpGenesisTokenId,
                    tokenType: ALP_TOKEN_TYPE_STANDARD,
                },
                {
                    type: 'MINT',
                    tokenId: tokenWeDoNotHave,
                    tokenType: ALP_TOKEN_TYPE_STANDARD,
                },
            ],
        };

        expect(() =>
            alpWallet.clone().action(outOfReachAlpAction).build(ALL_BIP143),
        ).to.throw(
            Error,
            `Missing required token utxos: ${tokenWeDoNotHave} => Missing mint baton, ${alpGenesisTokenId} => Missing 999999990135 atoms`,
        );

        /**
         * Punchlist for regtest cases
         *
         * [] ALP burn mint baton - do we need to change the UX here?
         *    i.e. should we require the user to specify a burned mint baton?
         * [] SLP burn  mint baton
         */
    });
    it('We can handle SLP SLP_TOKEN_TYPE_MINT_VAULT token actions (GENESIS, SEND, and BURN, but not MINT)', async () => {
        // Ref https://github.com/badger-cash/slp-specifications/blob/master/slp-token-type-2.md

        // Init the wallet
        const slpMintVaultWallet = createHDWallet(15, chronik);

        // Send 1M XEC to the wallet
        const inputSats = 1_000_000_00n;
        await runner.sendToScript(inputSats, slpMintVaultWallet.script);

        // Sync the wallet
        await slpMintVaultWallet.sync();

        // We can mint an SLP_TOKEN_TYPE_MINT_VAULT token
        // Note that this GenesisInfo is distinct from SLP_TOKEN_TYPE_FUNGIBLE
        // Note that this token does not have mint batons
        const slpMintVaultGenesisInfo = {
            tokenTicker: 'SLP',
            tokenName: 'SLP_TOKEN_TYPE_MINT_VAULT Test Token',
            url: 'cashtab.com',
            decimals: 0,
            /** To mint this token, a tx must include utxos with this outputScript */
            mintVaultScripthash: toHex(slpMintVaultWallet.pkh),
        };

        const genesisMintQty = 1_000n;

        // Construct the Action for this tx
        const slpGenesisAction: payment.Action = {
            outputs: [
                /** Blank OP_RETURN at outIdx 0 */
                { sats: 0n },
                /** Mint qty at outIdx 1, per SLP spec */
                {
                    sats: 546n,
                    tokenId: payment.GENESIS_TOKEN_ID_PLACEHOLDER,
                    script: slpMintVaultWallet.script,
                    atoms: genesisMintQty,
                },
            ],
            tokenActions: [
                /** SLP genesis action */
                {
                    type: 'GENESIS',
                    tokenType: SLP_TOKEN_TYPE_MINT_VAULT,
                    genesisInfo: slpMintVaultGenesisInfo,
                },
            ],
        };

        // Build and broadcast
        const resp = await slpMintVaultWallet
            .action(slpGenesisAction)
            .build()
            .broadcast();

        const slpGenesisTokenId = resp.broadcasted[0];

        // It's a valid SLP genesis tx
        const tokenInfo = await chronik.token(slpGenesisTokenId);
        expect(tokenInfo.tokenType.type).to.equal('SLP_TOKEN_TYPE_MINT_VAULT');

        // We can get token supply from checking utxos
        const supply = (await chronik.tokenId(slpGenesisTokenId).utxos()).utxos
            .map(utxo => utxo.token!.atoms)
            .reduce((prev, curr) => prev + curr, 0n);
        expect(supply).to.equal(genesisMintQty);

        // Include SLP_MAX_SEND_OUTPUTS-1 outputs so we can (just) fit token change AND a leftover output
        const tokenSendOutputs: payment.PaymentOutput[] = [];
        for (let i = 1; i <= SLP_MAX_SEND_OUTPUTS - 1; i++) {
            tokenSendOutputs.push({
                sats: 546n,
                script: slpMintVaultWallet.script,
                tokenId: slpGenesisTokenId,
                atoms: BigInt(i),
            });
        }

        // We can SEND our test token
        const slpSendAction: payment.Action = {
            outputs: [
                /** Blank OP_RETURN at outIdx 0 */
                { sats: 0n },
                /**
                 * SEND qtys at outIdx 1-18
                 * In this way, we expect token change
                 * at outIdx 19, the higest available outIdx
                 * for SLP token outputs
                 */
                ...tokenSendOutputs,
            ],
            tokenActions: [
                /** SLP send action */
                {
                    type: 'SEND',
                    tokenId: slpGenesisTokenId,
                    tokenType: SLP_TOKEN_TYPE_MINT_VAULT,
                },
            ],
        };

        const slpSendActionTooManyOutputs: payment.Action = {
            outputs: [
                /** Blank OP_RETURN at outIdx 0 */
                { sats: 0n },
                /**
                 * SEND qtys at outIdx 1-17
                 * In this way, we expect token change
                 * at outIdx 19, the higest available outIdx
                 * for SLP token outputs
                 */
                ...tokenSendOutputs,
                // Add a single additional token output
                // We will try to add a token change output and this will be an output too far for spec
                {
                    sats: 546n,
                    script: slpMintVaultWallet.script,
                    tokenId: slpGenesisTokenId,
                    atoms: BigInt(1n),
                },
            ],
            tokenActions: [
                /** SLP send action */
                {
                    type: 'SEND',
                    tokenId: slpGenesisTokenId,
                    tokenType: SLP_TOKEN_TYPE_MINT_VAULT,
                },
            ],
        };

        // Build and broadcast
        const sendResponse = await slpMintVaultWallet
            .action(slpSendAction)
            .build()
            .broadcast();

        const slpSendTxid = sendResponse.broadcasted[0];

        const sendTx = await chronik.tx(slpSendTxid);
        expect(sendTx.tokenEntries).to.have.length(1);
        expect(sendTx.tokenEntries[0].txType).to.equal('SEND');
        expect(sendTx.tokenEntries[0].actualBurnAtoms).to.equal(0n);
        expect(sendTx.tokenStatus).to.equal('TOKEN_STATUS_NORMAL');

        // We cannot burn an SLP amount that we do not have exact utxos for
        const burnAtomsThatDoNotMatchUtxos = 300n;
        const slpCannotBurnAction: payment.Action = {
            outputs: [
                /** Blank OP_RETURN at outIdx 0 */
                { sats: 0n },
                /**
                 * We do not specify any token outputs
                 * for an SLP burn action
                 */
            ],
            tokenActions: [
                /** SLP burn action */
                {
                    type: 'BURN',
                    tokenId: slpGenesisTokenId,
                    burnAtoms: burnAtomsThatDoNotMatchUtxos,
                    tokenType: SLP_TOKEN_TYPE_MINT_VAULT,
                },
            ],
        };

        // We can burn an SLP amount that we do not have exact utxos for with a chained tx
        const chainedBurn = await slpMintVaultWallet
            .action(slpCannotBurnAction)
            .build()
            .broadcast();
        expect(chainedBurn.success).to.equal(true);
        expect(chainedBurn.broadcasted).to.have.length(2);

        const burnUtxoPrepTxid = chainedBurn.broadcasted[0];
        const chainedBurnTxid = chainedBurn.broadcasted[1];

        const burnUtxoPrepTx = await chronik.tx(burnUtxoPrepTxid);
        const chainedBurnTx = await chronik.tx(chainedBurnTxid);

        expect(burnUtxoPrepTx.tokenEntries).to.have.length(1);
        expect(burnUtxoPrepTx.tokenEntries[0].txType).to.equal('SEND');
        expect(burnUtxoPrepTx.tokenEntries[0].actualBurnAtoms).to.equal(0n);
        expect(burnUtxoPrepTx.tokenStatus).to.equal('TOKEN_STATUS_NORMAL');

        expect(chainedBurnTx.tokenEntries).to.have.length(1);
        expect(chainedBurnTx.tokenEntries[0].txType).to.equal('BURN');
        expect(chainedBurnTx.tokenEntries[0].actualBurnAtoms).to.equal(
            burnAtomsThatDoNotMatchUtxos,
        );
        expect(chainedBurnTx.tokenEntries[0].intentionalBurnAtoms).to.equal(
            burnAtomsThatDoNotMatchUtxos,
        );
        expect(chainedBurnTx.tokenEntries[0].burnSummary).to.equal(``);
        expect(chainedBurnTx.tokenStatus).to.equal('TOKEN_STATUS_NORMAL');

        // If we build a TX that requires max spec outputs of SLP +1 due to requiring change, it will automatically be chained
        const chainedSendResponse = await slpMintVaultWallet
            .action(slpSendActionTooManyOutputs)
            .build()
            .broadcast();
        expect(chainedSendResponse.success).to.equal(true);
        expect(chainedSendResponse.broadcasted).to.have.length(2);

        // Verify chained transactions and HD wallet change addresses
        const chainedTxAlpha = await chronik.tx(
            chainedSendResponse.broadcasted[0],
        );
        const chainedTxOmega = await chronik.tx(
            chainedSendResponse.broadcasted[1],
        );

        // Verify chainedTxAlpha has the expected structure
        expect(chainedTxAlpha.tokenEntries).to.have.length(1);
        expect(chainedTxAlpha.tokenEntries[0].txType).to.equal('SEND');
        expect(chainedTxAlpha.tokenStatus).to.equal('TOKEN_STATUS_NORMAL');

        // Verify chainedTxOmega has exactly 1 input from chainedTxAlpha
        expect(chainedTxOmega.inputs.length).to.equal(1);
        const chainedInput = chainedTxOmega.inputs[0];
        expect(chainedInput.prevOut.txid).to.equal(chainedTxAlpha.txid);

        // Verify HD wallet change addresses in chained transactions
        // The chained output (token change) in chainedTxAlpha should use a new change address
        const chainedOutputAlpha =
            chainedTxAlpha.outputs[chainedTxAlpha.outputs.length - 2];
        // Verify the input references the correct output index (2nd-to-last output)
        expect(chainedInput.prevOut.outIdx).to.equal(
            chainedTxAlpha.outputs.length - 2,
        );
        expect(chainedOutputAlpha.token?.tokenId).to.equal(slpGenesisTokenId);
        const chainedOutputAddress = Address.fromScriptHex(
            chainedOutputAlpha.outputScript,
        ).toString();
        // This should be a wallet change address
        const allWalletAddresses = slpMintVaultWallet.getAllAddresses();
        expect(allWalletAddresses).to.include(chainedOutputAddress);

        const burnAtoms = 700n;
        const slpBurnAction: payment.Action = {
            outputs: [
                /** Blank OP_RETURN at outIdx 0 */
                { sats: 0n },
                /**
                 * We do not specify any token outputs
                 * for an SLP burn action
                 */
            ],
            tokenActions: [
                /** SLP burn action */
                {
                    type: 'BURN',
                    tokenId: slpGenesisTokenId,
                    burnAtoms,
                    tokenType: SLP_TOKEN_TYPE_MINT_VAULT,
                },
            ],
        };

        // Build and broadcast
        const burnResponse = await slpMintVaultWallet
            .action(slpBurnAction)
            .build()
            .broadcast();

        const burnTx = await chronik.tx(burnResponse.broadcasted[0]);
        expect(burnTx.tokenEntries).to.have.length(1);
        expect(burnTx.tokenEntries[0].txType).to.equal('BURN');
        expect(burnTx.tokenEntries[0].actualBurnAtoms).to.equal(burnAtoms);
        expect(burnTx.tokenEntries[0].intentionalBurnAtoms).to.equal(burnAtoms);
        expect(burnTx.tokenEntries[0].burnSummary).to.equal(``);
        expect(burnTx.tokenStatus).to.equal('TOKEN_STATUS_NORMAL');
    });
    it('We can handle SLP SLP_TOKEN_TYPE_NFT1_GROUP token actions', async () => {
        // NB these tests are functionally identical to the SLP_TOKEN_TYPE_FUNGIBLE tests, except for token type
        // This is in line with spec matches

        // However, when we add support for minting SLP_TOKEN_TYPE_NFT1_CHILD tokens, we will add tests for that
        // unique feature, and will probably also need to test "input prep" txs for SLP_TOKEN_TYPE_NFT1_CHILD tokens,
        // though in a wallet lib it could make sense to do that automatically in a chained tx when minting

        // Init the wallet
        const slpWallet = createHDWallet(6, chronik);

        // Send 1M XEC to the wallet
        const inputSats = 1_000_000_00n;
        await runner.sendToScript(inputSats, slpWallet.script);

        // Sync the wallet
        await slpWallet.sync();

        // We can mint a fungible token with a mint baton
        const slpGenesisInfo = {
            tokenTicker: 'SLP',
            tokenName: 'SLP Test Token',
            url: 'cashtab.com',
            decimals: 0,
        };

        const genesisMintQty = 1_000n;

        // Construct the Action for this tx
        const slpGenesisAction: payment.Action = {
            outputs: [
                /** Blank OP_RETURN at outIdx 0 */
                { sats: 0n },
                /** Mint qty at outIdx 1, per SLP spec */
                {
                    sats: 546n,
                    tokenId: payment.GENESIS_TOKEN_ID_PLACEHOLDER,
                    script: slpWallet.script,
                    atoms: genesisMintQty,
                },
                /** Mint baton at outIdx 2, in valid spec range of range 2-255 */
                {
                    sats: 546n,
                    script: slpWallet.script,
                    tokenId: payment.GENESIS_TOKEN_ID_PLACEHOLDER,
                    isMintBaton: true,
                    atoms: 0n,
                },
            ],
            tokenActions: [
                /** SLP genesis action */
                {
                    type: 'GENESIS',
                    tokenType: SLP_TOKEN_TYPE_NFT1_GROUP,
                    genesisInfo: slpGenesisInfo,
                },
            ],
        };

        // Build and broadcast
        const resp = await slpWallet
            .action(slpGenesisAction)
            .build()
            .broadcast();

        const slpGenesisTokenId = resp.broadcasted[0];

        // It's a valid SLP genesis tx
        const tokenInfo = await chronik.token(slpGenesisTokenId);
        expect(tokenInfo.tokenType.type).to.equal('SLP_TOKEN_TYPE_NFT1_GROUP');

        // We can get token supply from checking utxos
        const supply = (await chronik.tokenId(slpGenesisTokenId).utxos()).utxos
            .map(utxo => utxo.token!.atoms)
            .reduce((prev, curr) => prev + curr, 0n);
        expect(supply).to.equal(genesisMintQty);

        // We can mint more of our test token
        const extendedMintQuantity = 333n;

        // Construct the Action for this tx
        const slpMintAction: payment.Action = {
            outputs: [
                /** Blank OP_RETURN at outIdx 0 */
                { sats: 0n },
                /** Mint qty at outIdx 1 (same as GENESIS) per SLP spec */
                {
                    sats: 546n,
                    script: slpWallet.script,
                    tokenId: slpGenesisTokenId,
                    atoms: extendedMintQuantity,
                },
                /** Some normal outputs to show we can have a mint baton at an outIdx > 2 */
                { sats: 1000n, script: MOCK_DESTINATION_SCRIPT },
                { sats: 1001n, script: MOCK_DESTINATION_SCRIPT },
                { sats: 1002n, script: MOCK_DESTINATION_SCRIPT },
                /** Mint baton at outIdx 5, in valid spec range of range 2-255 */
                {
                    sats: 546n,
                    script: slpWallet.script,
                    tokenId: slpGenesisTokenId,
                    isMintBaton: true,
                    atoms: 0n,
                },
            ],
            tokenActions: [
                /** SLP mint action */
                {
                    type: 'MINT',
                    tokenId: slpGenesisTokenId,
                    tokenType: SLP_TOKEN_TYPE_NFT1_GROUP,
                },
            ],
        };

        // Build and broadcast the MINT tx
        await slpWallet.action(slpMintAction).build().broadcast();

        // Token supply has increased by the mint amount
        const updatedSupply = (
            await chronik.tokenId(slpGenesisTokenId).utxos()
        ).utxos
            .map(utxo => utxo.token!.atoms)
            .reduce((prev, curr) => prev + curr, 0n);

        expect(updatedSupply).to.equal(genesisMintQty + extendedMintQuantity);

        // Include SLP_MAX_SEND_OUTPUTS-1 outputs so we can (just) fit token change AND a leftover output
        const tokenSendOutputs: payment.PaymentOutput[] = [];
        for (let i = 1; i <= SLP_MAX_SEND_OUTPUTS - 1; i++) {
            tokenSendOutputs.push({
                sats: 546n,
                script: slpWallet.script,
                tokenId: slpGenesisTokenId,
                atoms: BigInt(i),
            });
        }

        // We can SEND our test token
        const slpSendAction: payment.Action = {
            outputs: [
                /** Blank OP_RETURN at outIdx 0 */
                { sats: 0n },
                /**
                 * SEND qtys at outIdx 1-18
                 * In this way, we expect token change
                 * at outIdx 19, the higest available outIdx
                 * for SLP token outputs
                 */
                ...tokenSendOutputs,
            ],
            tokenActions: [
                /** SLP send action */
                {
                    type: 'SEND',
                    tokenId: slpGenesisTokenId,
                    tokenType: SLP_TOKEN_TYPE_NFT1_GROUP,
                },
            ],
        };

        const slpSendActionTooManyOutputs: payment.Action = {
            outputs: [
                /** Blank OP_RETURN at outIdx 0 */
                { sats: 0n },
                /**
                 * SEND qtys at outIdx 1-17
                 * In this way, we expect token change
                 * at outIdx 19, the higest available outIdx
                 * for SLP token outputs
                 */
                ...tokenSendOutputs,
                // Add a single additional token output
                // We will try to add a token change output and this will be an output too far for spec
                {
                    sats: 546n,
                    script: slpWallet.script,
                    tokenId: slpGenesisTokenId,
                    atoms: BigInt(1n),
                },
            ],
            tokenActions: [
                /** SLP send action */
                {
                    type: 'SEND',
                    tokenId: slpGenesisTokenId,
                    tokenType: SLP_TOKEN_TYPE_NFT1_GROUP,
                },
            ],
        };

        // Build and broadcast
        const sendResponse = await slpWallet
            .action(slpSendAction)
            .build()
            .broadcast();

        const slpSendTxid = sendResponse.broadcasted[0];

        const sendTx = await chronik.tx(slpSendTxid);
        expect(sendTx.tokenEntries).to.have.length(1);
        expect(sendTx.tokenEntries[0].txType).to.equal('SEND');
        expect(sendTx.tokenEntries[0].actualBurnAtoms).to.equal(0n);
        expect(sendTx.tokenStatus).to.equal('TOKEN_STATUS_NORMAL');

        const burnAtoms = 333n;
        const slpBurnAction: payment.Action = {
            outputs: [
                /** Blank OP_RETURN at outIdx 0 */
                { sats: 0n },
                /**
                 * We do not specify any token outputs
                 * for an SLP burn action
                 */
            ],
            tokenActions: [
                /** SLP burn action */
                {
                    type: 'BURN',
                    tokenId: slpGenesisTokenId,
                    burnAtoms,
                    tokenType: SLP_TOKEN_TYPE_NFT1_GROUP,
                },
            ],
        };

        // Build and broadcast
        const burnResponse = await slpWallet
            .action(slpBurnAction)
            .build()
            .broadcast();

        const burnTx = await chronik.tx(burnResponse.broadcasted[0]);
        expect(burnTx.tokenEntries).to.have.length(1);
        expect(burnTx.tokenEntries[0].txType).to.equal('BURN');
        expect(burnTx.tokenEntries[0].actualBurnAtoms).to.equal(burnAtoms);
        expect(burnTx.tokenEntries[0].intentionalBurnAtoms).to.equal(burnAtoms);
        expect(burnTx.tokenEntries[0].burnSummary).to.equal(``);
        expect(burnTx.tokenStatus).to.equal('TOKEN_STATUS_NORMAL');

        // We can burn an SLP amount that we do not have exact utxos for
        const burnAtomsThatDoNotMatchUtxos = 300n;
        const slpCannotBurnAction: payment.Action = {
            outputs: [
                /** Blank OP_RETURN at outIdx 0 */
                { sats: 0n },
                /**
                 * We do not specify any token outputs
                 * for an SLP burn action
                 */
            ],
            tokenActions: [
                /** SLP burn action */
                {
                    type: 'BURN',
                    tokenId: slpGenesisTokenId,
                    burnAtoms: burnAtomsThatDoNotMatchUtxos,
                    tokenType: SLP_TOKEN_TYPE_NFT1_GROUP,
                },
            ],
        };

        // We can intentionally burn an SLP amount that we do not have exact utxos for
        const chainedBurn = await slpWallet
            .action(slpCannotBurnAction)
            .build()
            .broadcast();
        expect(chainedBurn.success).to.equal(true);
        expect(chainedBurn.broadcasted).to.have.length(2);

        const burnUtxoPrepTxid = chainedBurn.broadcasted[0];
        const chainedBurnTxid = chainedBurn.broadcasted[1];

        const burnUtxoPrepTx = await chronik.tx(burnUtxoPrepTxid);
        const chainedBurnTx = await chronik.tx(chainedBurnTxid);

        expect(burnUtxoPrepTx.tokenEntries).to.have.length(1);
        expect(burnUtxoPrepTx.tokenEntries[0].txType).to.equal('SEND');
        expect(burnUtxoPrepTx.tokenEntries[0].actualBurnAtoms).to.equal(0n);
        expect(burnUtxoPrepTx.tokenStatus).to.equal('TOKEN_STATUS_NORMAL');

        expect(chainedBurnTx.tokenEntries).to.have.length(1);
        expect(chainedBurnTx.tokenEntries[0].txType).to.equal('BURN');
        expect(chainedBurnTx.tokenEntries[0].actualBurnAtoms).to.equal(
            burnAtomsThatDoNotMatchUtxos,
        );
        expect(chainedBurnTx.tokenEntries[0].intentionalBurnAtoms).to.equal(
            burnAtomsThatDoNotMatchUtxos,
        );
        expect(chainedBurnTx.tokenEntries[0].burnSummary).to.equal(``);
        expect(chainedBurnTx.tokenStatus).to.equal('TOKEN_STATUS_NORMAL');

        // If we build a TX that requires max spec outputs of SLP +1 due to requiring change, it will automatically be chained
        const chainedSendResponse = await slpWallet
            .action(slpSendActionTooManyOutputs)
            .build()
            .broadcast();
        expect(chainedSendResponse.success).to.equal(true);
        expect(chainedSendResponse.broadcasted).to.have.length(2);

        // Verify chained transactions and HD wallet change addresses
        const chainedTxAlpha = await chronik.tx(
            chainedSendResponse.broadcasted[0],
        );
        const chainedTxOmega = await chronik.tx(
            chainedSendResponse.broadcasted[1],
        );

        // Verify chainedTxAlpha has the expected structure
        expect(chainedTxAlpha.tokenEntries).to.have.length(1);
        expect(chainedTxAlpha.tokenEntries[0].txType).to.equal('SEND');
        expect(chainedTxAlpha.tokenStatus).to.equal('TOKEN_STATUS_NORMAL');

        // Verify chainedTxOmega has exactly 1 input from chainedTxAlpha
        expect(chainedTxOmega.inputs.length).to.equal(1);
        const chainedInput = chainedTxOmega.inputs[0];
        expect(chainedInput.prevOut.txid).to.equal(chainedTxAlpha.txid);

        // Verify HD wallet change addresses in chained transactions
        // The chained output (token change) in chainedTxAlpha should use a new change address
        const chainedOutputAlpha =
            chainedTxAlpha.outputs[chainedTxAlpha.outputs.length - 2];
        // Verify the input references the correct output index (2nd-to-last output)
        expect(chainedInput.prevOut.outIdx).to.equal(
            chainedTxAlpha.outputs.length - 2,
        );
        expect(chainedOutputAlpha.token?.tokenId).to.equal(slpGenesisTokenId);
        const chainedOutputAddress = Address.fromScriptHex(
            chainedOutputAlpha.outputScript,
        ).toString();
        // This should be a wallet change address
        const allWalletAddresses = slpWallet.getAllAddresses();
        expect(allWalletAddresses).to.include(chainedOutputAddress);
    });
    it('We can handle SLP SLP_TOKEN_TYPE_NFT1_CHILD token actions', async () => {
        // Init the wallet
        const slpNftWallet = createHDWallet(7, chronik);

        // Send 1M XEC to the wallet
        const inputSats = 1_000_000_00n;
        await runner.sendToScript(inputSats, slpNftWallet.script);

        // Sync the wallet
        await slpNftWallet.sync();

        // Genesis SLP_TOKEN_TYPE_NFT1_GROUP tokens to support minting NFTs
        const slpGenesisInfo = {
            tokenTicker: 'SLP GROUP',
            tokenName: 'SLP Test GROUP',
            url: 'cashtab.com',
            decimals: 0,
        };

        const genesisMintQty = 1_000n;

        // Construct the Action for this tx
        const slpGenesisAction: payment.Action = {
            outputs: [
                /** Blank OP_RETURN at outIdx 0 */
                { sats: 0n },
                /** Mint qty at outIdx 1, per SLP spec */
                {
                    sats: 546n,
                    tokenId: payment.GENESIS_TOKEN_ID_PLACEHOLDER,
                    script: slpNftWallet.script,
                    atoms: genesisMintQty,
                },
                /** Mint baton at outIdx 2, in valid spec range of range 2-255 */
                {
                    sats: 546n,
                    script: slpNftWallet.script,
                    tokenId: payment.GENESIS_TOKEN_ID_PLACEHOLDER,
                    isMintBaton: true,
                    atoms: 0n,
                },
            ],
            tokenActions: [
                /** SLP genesis action */
                {
                    type: 'GENESIS',
                    tokenType: SLP_TOKEN_TYPE_NFT1_GROUP,
                    genesisInfo: slpGenesisInfo,
                },
            ],
        };

        // Build and broadcast
        const resp = await slpNftWallet
            .action(slpGenesisAction)
            .build()
            .broadcast();

        const slpGenesisTokenId = resp.broadcasted[0];

        // It's a valid SLP genesis tx
        const tokenInfo = await chronik.token(slpGenesisTokenId);
        expect(tokenInfo.tokenType.type).to.equal('SLP_TOKEN_TYPE_NFT1_GROUP');

        // We can get token supply from checking utxos
        const supply = (await chronik.tokenId(slpGenesisTokenId).utxos()).utxos
            .map(utxo => utxo.token!.atoms)
            .reduce((prev, curr) => prev + curr, 0n);
        expect(supply).to.equal(genesisMintQty);

        // We get expected error if we try to mint an NFT without fanning out the inputs
        const nftAlphaGenesisInfo = {
            tokenTicker: 'A',
            tokenName: 'ALPHA',
            url: 'cashtab.com',
            decimals: 0,
            hash: '',
        };
        const nftMintAlpha: payment.Action = {
            outputs: [
                /** Blank OP_RETURN at outIdx 0 */
                { sats: 0n },
                /** The NFT */
                {
                    sats: 546n,
                    script: slpNftWallet.script,
                    tokenId: GENESIS_TOKEN_ID_PLACEHOLDER,
                    atoms: 1n,
                },
            ],
            tokenActions: [
                /** SLP mint action */
                {
                    type: 'GENESIS',
                    groupTokenId: slpGenesisTokenId,
                    tokenType: SLP_TOKEN_TYPE_NFT1_CHILD,
                    genesisInfo: nftAlphaGenesisInfo,
                },
            ],
        };

        // We can immediately mint an NFT without a fan-out tx by using a chained tx
        const alphaNftResp = await slpNftWallet
            .action(nftMintAlpha)
            .build()
            .broadcast();

        // NB the genesis tx here is the SECOND of the broadcasted txs, at index 1
        const nftMintAlphaTxid = alphaNftResp.broadcasted[1];

        // It's a valid SLP genesis tx
        const alphaTokenInfo = await chronik.token(nftMintAlphaTxid);
        expect(alphaTokenInfo.genesisInfo).to.deep.equal(nftAlphaGenesisInfo);

        // We conduct a fan-out tx to mint a SLP_TOKEN_TYPE_NFT1_CHILD token
        const slpFanoutAction: payment.Action = {
            outputs: [
                /** Blank OP_RETURN at outIdx 0 */
                { sats: 0n },
                /** Send qty at outIdxs 1, 2, and 3 */
                {
                    sats: 546n,
                    script: slpNftWallet.script,
                    tokenId: slpGenesisTokenId,
                    atoms: 1n,
                },
                {
                    sats: 546n,
                    script: slpNftWallet.script,
                    tokenId: slpGenesisTokenId,
                    atoms: 1n,
                },
                {
                    sats: 546n,
                    script: slpNftWallet.script,
                    tokenId: slpGenesisTokenId,
                    atoms: 1n,
                },
                /** ecash-wallet will automatically send itself the token change */
            ],
            tokenActions: [
                /** SLP fanout action */
                {
                    type: 'SEND',
                    tokenId: slpGenesisTokenId,
                    tokenType: SLP_TOKEN_TYPE_NFT1_GROUP,
                },
            ],
        };

        // Broadcast the fanout tx
        await slpNftWallet.action(slpFanoutAction).build().broadcast();

        const nftBetaGenesisInfo = {
            tokenTicker: 'B',
            tokenName: 'BETA',
            url: 'cashtab.com',
            decimals: 0,
            hash: '',
        };
        const nftMintBeta: payment.Action = {
            outputs: [
                /** Blank OP_RETURN at outIdx 0 */
                { sats: 0n },
                /** The NFT */
                {
                    sats: 546n,
                    script: slpNftWallet.script,
                    tokenId: GENESIS_TOKEN_ID_PLACEHOLDER,
                    atoms: 1n,
                },
            ],
            tokenActions: [
                /** SLP mint action */
                {
                    type: 'GENESIS',
                    groupTokenId: slpGenesisTokenId,
                    tokenType: SLP_TOKEN_TYPE_NFT1_CHILD,
                    genesisInfo: nftBetaGenesisInfo,
                },
            ],
        };

        // Now we can mint the NFT
        const betaNftResp = await slpNftWallet
            .action(nftMintBeta)
            .build()
            .broadcast();
        const nftMintBetaTxid = betaNftResp.broadcasted[0];

        // It's a valid SLP genesis tx
        const betaTokenInfo = await chronik.token(nftMintBetaTxid);
        expect(betaTokenInfo.genesisInfo).to.deep.equal(nftBetaGenesisInfo);

        // We can send an NFT
        const nftSendAction: payment.Action = {
            outputs: [
                /** Blank OP_RETURN at outIdx 0 */
                { sats: 0n },
                /** Send qty at outIdx 1 */
                {
                    sats: 546n,
                    script: MOCK_DESTINATION_SCRIPT,
                    tokenId: nftMintAlphaTxid,
                    atoms: 1n,
                },
            ],
            tokenActions: [
                /** SLP send action */
                {
                    type: 'SEND',
                    tokenId: nftMintAlphaTxid,
                    tokenType: SLP_TOKEN_TYPE_NFT1_CHILD,
                },
            ],
        };

        await slpNftWallet.action(nftSendAction).build().broadcast();

        // This NFT now belongs to MOCK_DESTINATION_ADDRESS
        const utxosAtMockDestination = await chronik
            .address(MOCK_DESTINATION_ADDRESS)
            .utxos();
        const utxoAtMockDestination = utxosAtMockDestination.utxos.find(
            utxo => utxo.token?.tokenId === nftMintAlphaTxid,
        );
        expect(utxoAtMockDestination?.token?.atoms).to.equal(1n);

        // We can mint another NFT
        const nftGammaGenesisInfo = {
            tokenTicker: 'G',
            tokenName: 'GAMMA',
            url: 'cashtab.com',
            decimals: 0,
            hash: '',
        };
        const nftMintGamma: payment.Action = {
            outputs: [
                /** Blank OP_RETURN at outIdx 0 */
                { sats: 0n },
                /** The NFT */
                {
                    sats: 546n,
                    script: slpNftWallet.script,
                    tokenId: GENESIS_TOKEN_ID_PLACEHOLDER,
                    atoms: 1n,
                },
            ],
            tokenActions: [
                /** SLP mint action */
                {
                    type: 'GENESIS',
                    groupTokenId: slpGenesisTokenId,
                    tokenType: SLP_TOKEN_TYPE_NFT1_CHILD,
                    genesisInfo: nftGammaGenesisInfo,
                },
            ],
        };

        const gammaNftResp = await slpNftWallet
            .action(nftMintGamma)
            .build()
            .broadcast();
        const nftMintGammaTxid = gammaNftResp.broadcasted[0];

        // It's a valid SLP genesis tx
        const gammaTokenInfo = await chronik.token(nftMintGammaTxid);
        expect(gammaTokenInfo.genesisInfo).to.deep.equal(nftGammaGenesisInfo);

        // We can burn an NFT
        const nftBurnAction: payment.Action = {
            outputs: [
                /** Blank OP_RETURN at outIdx 0 */
                { sats: 0n },
            ],
            tokenActions: [
                /** SLP burn action */
                {
                    type: 'BURN',
                    tokenId: nftMintBetaTxid,
                    burnAtoms: 1n,
                    tokenType: SLP_TOKEN_TYPE_NFT1_CHILD,
                },
            ],
        };

        const burnResp = await slpNftWallet
            .action(nftBurnAction)
            .build()
            .broadcast();
        const nftBurnTxid = burnResp.broadcasted[0];

        // It's a valid SLP burn tx
        const burnTx = await chronik.tx(nftBurnTxid);
        expect(burnTx.tokenEntries).to.have.length(1);
        expect(burnTx.tokenEntries[0].txType).to.equal('BURN');
        expect(burnTx.tokenEntries[0].actualBurnAtoms).to.equal(1n);
        expect(burnTx.tokenEntries[0].intentionalBurnAtoms).to.equal(1n);
        expect(burnTx.tokenEntries[0].burnSummary).to.equal(``);
        expect(burnTx.tokenStatus).to.equal('TOKEN_STATUS_NORMAL');

        // No more supply of this NFT
        const utxosThisNft = await chronik.tokenId(nftMintBetaTxid).utxos();
        expect(utxosThisNft.utxos.length).to.equal(0);

        // We cannot mint an NFT with atoms of > 1n
        const nftDeltaGenesisInfo = {
            tokenTicker: 'D',
            tokenName: 'DELTA',
            url: 'cashtab.com',
            decimals: 0,
            hash: '',
        };
        const nftDeltaBeta: payment.Action = {
            outputs: [
                /** Blank OP_RETURN at outIdx 0 */
                { sats: 0n },
                /** The NFT, but we attempt to mint with 2n atoms */
                {
                    sats: 546n,
                    script: slpNftWallet.script,
                    tokenId: GENESIS_TOKEN_ID_PLACEHOLDER,
                    atoms: 2n,
                },
            ],
            tokenActions: [
                /** SLP mint action */
                {
                    type: 'GENESIS',
                    groupTokenId: slpGenesisTokenId,
                    tokenType: SLP_TOKEN_TYPE_NFT1_CHILD,
                    genesisInfo: nftDeltaGenesisInfo,
                },
            ],
        };

        expect(() =>
            slpNftWallet.clone().action(nftDeltaBeta).build(ALL_BIP143),
        ).to.throw(
            Error,
            `An SLP_TOKEN_TYPE_NFT1_CHILD GENESIS tx must have 1 atom at outIdx 1. Found 2 atoms.`,
        );

        /**
         * NB if we do attempt to broadcast this tx, chronik will catch and throw this:
         *  Error: Failed getting /broadcast-tx: 400: Tx <txid> failed token checks:
         *  Parsing failed: SLP error: Invalid NFT1 Child GENESIS initial quantity,
         *  expected 1 but got 2. Unexpected burn: Burns 1 atoms.
         */
    });
    it('We can send an ALP tx with DataAction(s)', async () => {
        // Init the wallet
        const alpDataWallet = createHDWallet(8, chronik);

        // Send 1M XEC to the wallet
        const inputSats = 1_000_000_00n;
        await runner.sendToScript(inputSats, alpDataWallet.script);

        // Sync the wallet
        await alpDataWallet.sync();

        // First, create an ALP token
        const alpGenesisInfo = {
            tokenTicker: 'DATA',
            tokenName: 'ALP Data Test Token',
            url: 'cashtab.com',
            decimals: 0,
            data: 'deadbeef',
            authPubkey: toHex(alpDataWallet.pk),
        };

        const genesisMintQty = 1_000n;

        // Construct the Action for genesis
        const alpGenesisAction: payment.Action = {
            outputs: [
                /** Blank OP_RETURN at outIdx 0 */
                { sats: 0n },
                /** Mint qty at outIdx 1 */
                {
                    sats: 546n,
                    script: alpDataWallet.script,
                    tokenId: payment.GENESIS_TOKEN_ID_PLACEHOLDER,
                    atoms: genesisMintQty,
                },
                /** Mint baton at outIdx 2 */
                {
                    sats: 546n,
                    script: alpDataWallet.script,
                    tokenId: payment.GENESIS_TOKEN_ID_PLACEHOLDER,
                    isMintBaton: true,
                    atoms: 0n,
                },
            ],
            tokenActions: [
                {
                    type: 'GENESIS',
                    tokenType: {
                        protocol: 'ALP',
                        type: 'ALP_TOKEN_TYPE_STANDARD',
                        number: 0,
                    },
                    genesisInfo: alpGenesisInfo,
                },
            ],
        };

        // Build and broadcast genesis
        const genesisResp = await alpDataWallet
            .action(alpGenesisAction)
            .build()
            .broadcast();

        const alpTokenId = genesisResp.broadcasted[0];

        // Verify it's a valid ALP genesis tx
        const tokenInfo = await chronik.token(alpTokenId);
        expect(tokenInfo.tokenType.type).to.equal('ALP_TOKEN_TYPE_STANDARD');

        // Now send the token with DataAction containing "test" (ASCII encoded)
        const testData = new TextEncoder().encode('test');

        const alpSendWithDataAction: payment.Action = {
            outputs: [
                /** Blank OP_RETURN at outIdx 0 */
                { sats: 0n },
                /** Send some tokens */
                {
                    sats: 546n,
                    script: MOCK_DESTINATION_SCRIPT,
                    tokenId: alpTokenId,
                    atoms: 100n,
                },
            ],
            tokenActions: [
                /** ALP send action */
                {
                    type: 'SEND',
                    tokenId: alpTokenId,
                    tokenType: ALP_TOKEN_TYPE_STANDARD,
                },
                /** DataAction with "test" ASCII encoded */
                {
                    type: 'DATA',
                    data: testData,
                },
            ],
        };

        // Build and broadcast the transaction with DataAction
        const sendWithDataResp = await alpDataWallet
            .action(alpSendWithDataAction)
            .build()
            .broadcast();

        const sendWithDataTxid = sendWithDataResp.broadcasted[0];

        // Verify the transaction was successful
        const sendWithDataTx = await chronik.tx(sendWithDataTxid);
        expect(sendWithDataTx.tokenEntries).to.have.length(1);
        expect(sendWithDataTx.tokenEntries[0].txType).to.equal('SEND');
        expect(sendWithDataTx.tokenEntries[0].actualBurnAtoms).to.equal(0n);
        expect(sendWithDataTx.tokenStatus).to.equal('TOKEN_STATUS_NORMAL');

        // Verify the data was included in the OP_RETURN
        // The OP_RETURN should contain the ALP SEND pushdata followed by the "test" data

        // The "test" data (74657374 in hex) should be present in the OP_RETURN
        // We can verify this by checking that the transaction was successful and
        // the token was sent correctly, which confirms the DataAction was processed

        // Verify the token was sent correctly (so, the ALP tx was valid)
        const utxosAtDestination = await chronik
            .address(MOCK_DESTINATION_ADDRESS)
            .utxos();
        const tokenUtxoAtDestination = utxosAtDestination.utxos.find(
            utxo => utxo.token?.tokenId === alpTokenId,
        );
        expect(tokenUtxoAtDestination?.token?.atoms).to.equal(100n);

        // Verify we find the data in the OP_RETURN (so, the DataAction was processed)
        const opReturn = sendWithDataTx.outputs[0].outputScript;
        const testDataHex = toHex(testData);

        expect(opReturn).to.include(testDataHex); // "test" in hex: 74657374

        // Test that we get an error when trying to send max ALP outputs with DataAction
        // This should exceed the OP_RETURN size limit
        const maxAlpOutputs: payment.PaymentOutput[] = [];
        for (let i = 1; i <= ALP_POLICY_MAX_OUTPUTS - 1; i++) {
            maxAlpOutputs.push({
                sats: 546n,
                script: MOCK_DESTINATION_SCRIPT,
                tokenId: alpTokenId,
                atoms: BigInt(i),
            });
        }

        const alpMaxOutputsWithDataAction: payment.Action = {
            outputs: [
                /** Blank OP_RETURN at outIdx 0 */
                { sats: 0n },
                /**
                 * SEND qtys at outIdx 1-28
                 * This will be the maximum number of outputs before hitting ALP_POLICY_MAX_OUTPUTS
                 * Adding DataAction should push us over the OP_RETURN size limit
                 */
                ...maxAlpOutputs,
            ],
            tokenActions: [
                /** ALP send action */
                {
                    type: 'SEND',
                    tokenId: alpTokenId,
                    tokenType: ALP_TOKEN_TYPE_STANDARD,
                },
                /** DataAction with "test" ASCII encoded - this should cause OP_RETURN to exceed size limit */
                {
                    type: 'DATA',
                    data: testData,
                },
            ],
        };

        // This should throw an error because the OP_RETURN would exceed the size limit
        expect(() =>
            alpDataWallet
                .clone()
                .action(alpMaxOutputsWithDataAction)
                .build(ALL_BIP143),
        ).to.throw(
            Error,
            `Specified action results in OP_RETURN of 226 bytes, vs max allowed of 223.`,
        );

        // Test sending ALP transaction with two DataActions: "alpha" and "beta"
        const alphaData = new TextEncoder().encode('alpha');
        const betaData = new TextEncoder().encode('beta');

        const alpSendWithTwoDataActions: payment.Action = {
            outputs: [
                /** Blank OP_RETURN at outIdx 0 */
                { sats: 0n },
                /** Send some tokens */
                {
                    sats: 546n,
                    script: MOCK_DESTINATION_SCRIPT,
                    tokenId: alpTokenId,
                    atoms: 50n,
                },
            ],
            tokenActions: [
                /** ALP send action */
                {
                    type: 'SEND',
                    tokenId: alpTokenId,
                    tokenType: ALP_TOKEN_TYPE_STANDARD,
                },
                /** First DataAction with "alpha" */
                {
                    type: 'DATA',
                    data: alphaData,
                },
                /** Second DataAction with "beta" */
                {
                    type: 'DATA',
                    data: betaData,
                },
            ],
        };

        // Build and broadcast the transaction with two DataActions
        const sendWithTwoDataResp = await alpDataWallet
            .action(alpSendWithTwoDataActions)
            .build()
            .broadcast();

        const sendWithTwoDataTxid = sendWithTwoDataResp.broadcasted[0];

        // Verify the transaction was successful
        const sendWithTwoDataTx = await chronik.tx(sendWithTwoDataTxid);
        expect(sendWithTwoDataTx.tokenEntries).to.have.length(1);
        expect(sendWithTwoDataTx.tokenEntries[0].txType).to.equal('SEND');
        expect(sendWithTwoDataTx.tokenEntries[0].actualBurnAtoms).to.equal(0n);
        expect(sendWithTwoDataTx.tokenStatus).to.equal('TOKEN_STATUS_NORMAL');

        // Verify both data actions are included in the OP_RETURN
        const opReturnWithTwoData = sendWithTwoDataTx.outputs[0].outputScript;
        const alphaDataHex = toHex(alphaData);
        const betaDataHex = toHex(betaData);

        expect(opReturnWithTwoData).to.include(alphaDataHex); // "alpha" in hex: 616c706861
        expect(opReturnWithTwoData).to.include(betaDataHex); // "beta" in hex: 62657461

        // Verify the token was sent correctly
        const utxosAtDestinationAfterTwoData = await chronik
            .address(MOCK_DESTINATION_ADDRESS)
            .utxos();
        const tokenUtxosAtDestinationAfterTwoData =
            utxosAtDestinationAfterTwoData.utxos.filter(
                utxo => utxo.token?.tokenId === alpTokenId,
            );

        // We should have 2 UTXOs: one from the first transaction (100 atoms) and one from the second (50 atoms)
        expect(tokenUtxosAtDestinationAfterTwoData).to.have.length(2);

        // Calculate total atoms across all UTXOs
        const totalAtoms = tokenUtxosAtDestinationAfterTwoData.reduce(
            (sum, utxo) => sum + (utxo.token?.atoms || 0n),
            0n,
        );
        expect(totalAtoms).to.equal(150n); // 100 + 50
    });
    it('We can send a chained token tx to 42 recipients for an ALP ALP_TOKEN_TYPE_STANDARD token', async () => {
        // Init the HD wallet
        const chainedTokenWallet = createHDWallet(8, chronik);

        // Send 1M XEC to the wallet
        const inputSats = 1_000_000_00n;
        const receiveAddress = chainedTokenWallet.getReceiveAddress(0);
        const receiveScript = Script.fromAddress(receiveAddress);
        await runner.sendToScript(inputSats, receiveScript);

        // Sync the wallet
        await chainedTokenWallet.sync();

        // First, create an ALP token
        const alpGenesisInfo = {
            tokenTicker: 'CHAIN',
            tokenName: 'Chained Token Test',
            url: 'cashtab.com',
            decimals: 0,
            authPubkey: toHex(chainedTokenWallet.pk),
        };

        const genesisMintQty = 100_000n; // Enough tokens for 42 recipients

        // Construct the Action for genesis
        const alpGenesisAction: payment.Action = {
            outputs: [
                /** Blank OP_RETURN at outIdx 0 */
                { sats: 0n },
                /** Mint qty at outIdx 1 */
                {
                    sats: 546n,
                    script: chainedTokenWallet.getChangeScript(),
                    tokenId: payment.GENESIS_TOKEN_ID_PLACEHOLDER,
                    atoms: genesisMintQty,
                },
                /** Mint baton at outIdx 2 */
                {
                    sats: 546n,
                    script: chainedTokenWallet.getChangeScript(),
                    tokenId: payment.GENESIS_TOKEN_ID_PLACEHOLDER,
                    isMintBaton: true,
                    atoms: 0n,
                },
            ],
            tokenActions: [
                {
                    type: 'GENESIS',
                    tokenType: {
                        protocol: 'ALP',
                        type: 'ALP_TOKEN_TYPE_STANDARD',
                        number: 0,
                    },
                    genesisInfo: alpGenesisInfo,
                },
            ],
        };

        // Build and broadcast genesis
        const genesisResp = await chainedTokenWallet
            .action(alpGenesisAction)
            .build()
            .broadcast();

        const alpTokenId = genesisResp.broadcasted[0];

        // Verify it's a valid ALP genesis tx
        const tokenInfo = await chronik.token(alpTokenId);
        expect(tokenInfo.tokenType.type).to.equal('ALP_TOKEN_TYPE_STANDARD');

        // Now create a send action with 42 recipients
        // This exceeds ALP_POLICY_MAX_OUTPUTS (29), so it will require chained txs
        const numRecipients = 42;
        const atomsPerRecipient = 1000n;

        // Create 42 unique recipient addresses
        const recipientOutputs: payment.PaymentTokenOutput[] = [];
        for (let i = 0; i < numRecipients; i++) {
            // Create unique addresses for each recipient
            const hex = i.toString(16).padStart(40, '0');
            const script = Script.p2pkh(fromHex(hex));
            recipientOutputs.push({
                sats: DEFAULT_DUST_SATS,
                script,
                tokenId: alpTokenId,
                atoms: atomsPerRecipient,
                isMintBaton: false,
            });
        }

        const alpChainedSendAction: payment.Action = {
            outputs: [
                /** Blank OP_RETURN at outIdx 0 */
                { sats: 0n },
                /** 42 recipient outputs */
                ...recipientOutputs,
            ],
            tokenActions: [
                {
                    type: 'SEND',
                    tokenId: alpTokenId,
                    tokenType: ALP_TOKEN_TYPE_STANDARD,
                },
            ],
        };

        // Build the chained transaction
        const chainedSendResp = await chainedTokenWallet
            .action(alpChainedSendAction)
            .build()
            .broadcast();

        // Verify we got multiple transactions (chained)
        expect(chainedSendResp.broadcasted.length).to.be.greaterThan(1);

        // Verify all transactions were broadcast successfully
        for (const txid of chainedSendResp.broadcasted) {
            const tx = await chronik.tx(txid);
            expect(tx.tokenEntries).to.have.length(1);
            expect(tx.tokenEntries[0].txType).to.equal('SEND');
            expect(tx.tokenStatus).to.equal('TOKEN_STATUS_NORMAL');
        }

        // ALP can do this in 2 txs
        expect(chainedSendResp.broadcasted.length).to.equal(2);

        // chainedTxAlpha fits as many outputs as possible
        const chainedTxAlpha = await chronik.tx(chainedSendResp.broadcasted[0]);

        // We have 31 total outputs; 1xOP_RETURN + 29x token outputs + 1x XEC change
        expect(chainedTxAlpha.outputs.length).to.equal(31);

        // The last output is XEC change only
        expect(
            chainedTxAlpha.outputs[chainedTxAlpha.outputs.length - 1].token,
        ).to.equal(undefined);

        // The 2nd-to-last output is the input for the next tx
        const chainedOutputAlpha =
            chainedTxAlpha.outputs[chainedTxAlpha.outputs.length - 2];
        expect(chainedOutputAlpha.token?.tokenId).to.equal(alpTokenId);

        // Verify HD wallet change addresses
        // The chained output (token change) should use a wallet change address
        const chainedOutputAddress = Address.fromScriptHex(
            chainedOutputAlpha.outputScript,
        ).toString();
        const allWalletAddresses = chainedTokenWallet.getAllAddresses();
        expect(allWalletAddresses).to.include(chainedOutputAddress);

        // XEC change should also use a wallet change address
        const xecChangeOutput =
            chainedTxAlpha.outputs[chainedTxAlpha.outputs.length - 1];
        const xecChangeAddress = Address.fromScriptHex(
            xecChangeOutput.outputScript,
        ).toString();
        expect(allWalletAddresses).to.include(xecChangeAddress);

        // Verify chained output and XEC change use different addresses
        expect(chainedOutputAddress).to.not.equal(xecChangeAddress);

        const chainedTxOmega = await chronik.tx(chainedSendResp.broadcasted[1]);

        // chainedTxOmega should have exactly 1 input, which is the 2nd-to-last output from chainedTxAlpha
        expect(chainedTxOmega.inputs.length).to.equal(1);
        const chainedInput = chainedTxOmega.inputs[0];
        expect(chainedInput.prevOut.txid).to.equal(chainedTxAlpha.txid);
        expect(chainedInput.prevOut.outIdx).to.equal(29); // 2nd-to-last output index

        // We have only OP_RETURN and token outputs for chainedTxOmega
        expect(chainedTxOmega.outputs.length).to.equal(16);

        // Start at 1 as we do not expect the OP_RETURN output to be a token utxo
        for (let i = 1; i < chainedTxOmega.outputs.length; i++) {
            expect(chainedTxOmega.outputs[i].token?.tokenId).to.equal(
                alpTokenId,
            );
        }

        // The last output has exactly dust sats
        expect(
            chainedTxOmega.outputs[chainedTxOmega.outputs.length - 1].sats,
        ).to.equal(DEFAULT_DUST_SATS);
    });
    it('We can auto-chain a multi-tokenId ALP send with per-tokenId chains (HD wallet)', async () => {
        /**
         * HD wallet variant: multi-tokenId ALP sends that cannot fit in a single tx
         * are split into independent chains, one per tokenId.
         */
        const multiChainWallet = createHDWallet(10, chronik);

        const inputSats = 1_000_000_00n;
        const receiveAddress = multiChainWallet.getReceiveAddress(0);
        await runner.sendToScript(
            inputSats,
            Script.fromAddress(receiveAddress),
        );
        await multiChainWallet.sync();

        const genesisMintQty = 100_000n;

        const genesisAAction: payment.Action = {
            outputs: [
                { sats: 0n },
                {
                    sats: 546n,
                    script: multiChainWallet.getChangeScript(),
                    tokenId: payment.GENESIS_TOKEN_ID_PLACEHOLDER,
                    atoms: genesisMintQty,
                },
                {
                    sats: 546n,
                    script: multiChainWallet.getChangeScript(),
                    tokenId: payment.GENESIS_TOKEN_ID_PLACEHOLDER,
                    isMintBaton: true,
                    atoms: 0n,
                },
            ],
            tokenActions: [
                {
                    type: 'GENESIS',
                    tokenType: {
                        protocol: 'ALP',
                        type: 'ALP_TOKEN_TYPE_STANDARD',
                        number: 0,
                    },
                    genesisInfo: {
                        tokenTicker: 'HDMA',
                        tokenName: 'HD Multi Chain A',
                        url: 'cashtab.com',
                        decimals: 0,
                        authPubkey: toHex(multiChainWallet.pk),
                    },
                },
            ],
        };

        const tokenIdA = (
            await multiChainWallet.action(genesisAAction).build().broadcast()
        ).broadcasted[0];

        const genesisBAction: payment.Action = {
            outputs: [
                { sats: 0n },
                {
                    sats: 546n,
                    script: multiChainWallet.getChangeScript(),
                    tokenId: payment.GENESIS_TOKEN_ID_PLACEHOLDER,
                    atoms: genesisMintQty,
                },
                {
                    sats: 546n,
                    script: multiChainWallet.getChangeScript(),
                    tokenId: payment.GENESIS_TOKEN_ID_PLACEHOLDER,
                    isMintBaton: true,
                    atoms: 0n,
                },
            ],
            tokenActions: [
                {
                    type: 'GENESIS',
                    tokenType: {
                        protocol: 'ALP',
                        type: 'ALP_TOKEN_TYPE_STANDARD',
                        number: 0,
                    },
                    genesisInfo: {
                        tokenTicker: 'HDMB',
                        tokenName: 'HD Multi Chain B',
                        url: 'cashtab.com',
                        decimals: 0,
                        authPubkey: toHex(multiChainWallet.pk),
                    },
                },
            ],
        };

        const tokenIdB = (
            await multiChainWallet.action(genesisBAction).build().broadcast()
        ).broadcasted[0];

        const recipientOutputs: payment.PaymentTokenOutput[] = [];

        for (let i = 0; i < 42; i++) {
            recipientOutputs.push({
                sats: DEFAULT_DUST_SATS,
                script: Script.p2pkh(fromHex(i.toString(16).padStart(40, '0'))),
                tokenId: tokenIdA,
                atoms: 100n,
                isMintBaton: false,
            });
        }

        for (let i = 0; i < 3; i++) {
            recipientOutputs.push({
                sats: DEFAULT_DUST_SATS,
                script: Script.p2pkh(
                    fromHex((i + 1000).toString(16).padStart(40, '0')),
                ),
                tokenId: tokenIdB,
                atoms: 100n,
                isMintBaton: false,
            });
        }

        const multiSendResp = await multiChainWallet
            .action({
                outputs: [{ sats: 0n }, ...recipientOutputs],
                tokenActions: [
                    {
                        type: 'SEND',
                        tokenId: tokenIdA,
                        tokenType: ALP_TOKEN_TYPE_STANDARD,
                    },
                    {
                        type: 'SEND',
                        tokenId: tokenIdB,
                        tokenType: ALP_TOKEN_TYPE_STANDARD,
                    },
                ],
            })
            .build()
            .broadcast();

        expect(multiSendResp.broadcasted.length).to.equal(3);

        const txsByTokenId = new Map<string, number>();
        for (const txid of multiSendResp.broadcasted) {
            const tx = await chronik.tx(txid);
            expect(tx.tokenEntries).to.have.length(1);
            expect(tx.tokenEntries[0].txType).to.equal('SEND');
            const tid = tx.tokenEntries[0].tokenId;
            txsByTokenId.set(tid, (txsByTokenId.get(tid) ?? 0) + 1);
        }

        expect(txsByTokenId.get(tokenIdA)).to.equal(2);
        expect(txsByTokenId.get(tokenIdB)).to.equal(1);
    });
    it('ALP multi-tokenId unchained tx fits exactly 3 tokenIds (OP_RETURN max); 4 chains (HD wallet)', async () => {
        const maxTokenIds = MAX_ALP_UNCHAINED_MULTI_TOKEN_IDS_EXACT;
        const wallet = createHDWallet(11, chronik);

        const receiveScript = Script.fromAddress(wallet.getReceiveAddress(0));
        await runner.sendToScript(1_000_000_00n, receiveScript);
        await wallet.sync();

        const mintQty = 50_000n;
        const tokenIds: string[] = [];

        for (let i = 0; i < maxTokenIds + 1; i += 1) {
            const genesisResp = await wallet
                .action({
                    outputs: [
                        { sats: 0n },
                        {
                            sats: 546n,
                            script: wallet.getChangeScript(),
                            tokenId: payment.GENESIS_TOKEN_ID_PLACEHOLDER,
                            atoms: mintQty,
                        },
                        {
                            sats: 546n,
                            script: wallet.getChangeScript(),
                            tokenId: payment.GENESIS_TOKEN_ID_PLACEHOLDER,
                            isMintBaton: true,
                            atoms: 0n,
                        },
                    ],
                    tokenActions: [
                        {
                            type: 'GENESIS',
                            tokenType: {
                                protocol: 'ALP',
                                type: 'ALP_TOKEN_TYPE_STANDARD',
                                number: 0,
                            },
                            genesisInfo: {
                                tokenTicker: `H${i}`,
                                tokenName: `HD Multi ${i}`,
                                url: 'cashtab.com',
                                decimals: 0,
                                authPubkey: toHex(wallet.pk),
                            },
                        },
                    ],
                })
                .build()
                .broadcast();
            tokenIds.push(genesisResp.broadcasted[0]);
        }

        const makeExactMultiSend = (ids: string[]): payment.Action => ({
            outputs: [
                { sats: 0n },
                ...ids.map((tokenId, idx) => ({
                    sats: DEFAULT_DUST_SATS,
                    script: Script.p2pkh(
                        fromHex((idx + 300).toString(16).padStart(40, '0')),
                    ),
                    tokenId,
                    atoms: mintQty,
                    isMintBaton: false,
                })),
            ],
            tokenActions: ids.map(tokenId => ({
                type: 'SEND' as const,
                tokenId,
                tokenType: ALP_TOKEN_TYPE_STANDARD,
            })),
        });

        const maxIds = tokenIds.slice(0, maxTokenIds);
        expect(
            wallet.clone().action(makeExactMultiSend(maxIds)).build().txs
                .length,
        ).to.equal(1);
        expect(
            wallet.clone().action(makeExactMultiSend(tokenIds)).build().txs
                .length,
        ).to.equal(maxTokenIds + 1);

        const overSendResp = await wallet
            .clone()
            .action(makeExactMultiSend(tokenIds))
            .build()
            .broadcast();
        expect(overSendResp.broadcasted.length).to.equal(maxTokenIds + 1);
    });
    it('We can send a chained token tx to 42 recipients for an SLP SLP_TOKEN_TYPE_FUNGIBLE token', async () => {
        // Init the HD wallet
        const chainedSlpWallet = createHDWallet(9, chronik);

        // Send 1M XEC to the wallet
        const inputSats = 1_000_000_00n;
        const receiveAddress = chainedSlpWallet.getReceiveAddress(0);
        const receiveScript = Script.fromAddress(receiveAddress);
        await runner.sendToScript(inputSats, receiveScript);

        // Sync the wallet
        await chainedSlpWallet.sync();

        // First, create an SLP token
        const slpGenesisInfo = {
            tokenTicker: 'CHAIN',
            tokenName: 'Chained SLP Token Test',
            url: 'cashtab.com',
            decimals: 0,
        };

        const genesisMintQty = 100_000n; // Enough tokens for 42 recipients

        // Construct the Action for genesis
        const slpGenesisAction: payment.Action = {
            outputs: [
                /** Blank OP_RETURN at outIdx 0 */
                { sats: 0n },
                /** Mint qty at outIdx 1 */
                {
                    sats: 546n,
                    script: chainedSlpWallet.getChangeScript(),
                    tokenId: payment.GENESIS_TOKEN_ID_PLACEHOLDER,
                    atoms: genesisMintQty,
                },
                /** Mint baton at outIdx 2 */
                {
                    sats: 546n,
                    script: chainedSlpWallet.getChangeScript(),
                    tokenId: payment.GENESIS_TOKEN_ID_PLACEHOLDER,
                    isMintBaton: true,
                    atoms: 0n,
                },
            ],
            tokenActions: [
                {
                    type: 'GENESIS',
                    tokenType: SLP_TOKEN_TYPE_FUNGIBLE,
                    genesisInfo: slpGenesisInfo,
                },
            ],
        };

        // Build and broadcast genesis
        const genesisResp = await chainedSlpWallet
            .action(slpGenesisAction)
            .build()
            .broadcast();

        const slpTokenId = genesisResp.broadcasted[0];

        // Verify it's a valid SLP genesis tx
        const tokenInfo = await chronik.token(slpTokenId);
        expect(tokenInfo.tokenType.type).to.equal('SLP_TOKEN_TYPE_FUNGIBLE');

        // Now create a send action with 42 recipients
        // This exceeds SLP_MAX_SEND_OUTPUTS (19), so it will require chained txs
        const numRecipients = 42;
        const atomsPerRecipient = 1000n;

        // Create 42 unique recipient addresses
        const recipientOutputs: payment.PaymentTokenOutput[] = [];
        for (let i = 0; i < numRecipients; i++) {
            // Create unique addresses for each recipient
            const hex = i.toString(16).padStart(40, '0');
            const script = Script.p2pkh(fromHex(hex));
            recipientOutputs.push({
                sats: DEFAULT_DUST_SATS,
                script,
                tokenId: slpTokenId,
                atoms: atomsPerRecipient,
                isMintBaton: false,
            });
        }

        const slpChainedSendAction: payment.Action = {
            outputs: [
                /** Blank OP_RETURN at outIdx 0 */
                { sats: 0n },
                /** 42 recipient outputs */
                ...recipientOutputs,
            ],
            tokenActions: [
                {
                    type: 'SEND',
                    tokenId: slpTokenId,
                    tokenType: SLP_TOKEN_TYPE_FUNGIBLE,
                },
            ],
        };

        // Build the chained transaction
        const chainedSendResp = await chainedSlpWallet
            .action(slpChainedSendAction)
            .build()
            .broadcast();

        // Verify we got multiple transactions (chained)
        expect(chainedSendResp.broadcasted.length).to.be.greaterThan(1);

        // Verify all transactions were broadcast successfully
        for (const txid of chainedSendResp.broadcasted) {
            const tx = await chronik.tx(txid);
            expect(tx.tokenEntries).to.have.length(1);
            expect(tx.tokenEntries[0].txType).to.equal('SEND');
            expect(tx.tokenStatus).to.equal('TOKEN_STATUS_NORMAL');
        }

        // SLP can do this in 3 txs (SLP_MAX_SEND_OUTPUTS = 19)
        // First tx: 18 recipients + 1 chained output, second tx: 18 recipients + 1 chained output, third tx: 6 recipients + 1 token change
        expect(chainedSendResp.broadcasted.length).to.equal(3);

        // chainedTxAlpha fits as many outputs as possible
        const chainedTxAlpha = await chronik.tx(chainedSendResp.broadcasted[0]);

        // We have 21 total outputs; 1xOP_RETURN + 18x recipient token outputs + 1x token chained output + 1x XEC change
        expect(chainedTxAlpha.outputs.length).to.equal(21);

        // The last output is XEC change only
        expect(
            chainedTxAlpha.outputs[chainedTxAlpha.outputs.length - 1].token,
        ).to.equal(undefined);

        // The 2nd-to-last output is the chained output (input for next tx)
        const chainedOutputAlpha =
            chainedTxAlpha.outputs[chainedTxAlpha.outputs.length - 2];
        expect(chainedOutputAlpha.token?.tokenId).to.equal(slpTokenId);

        // Verify HD wallet change addresses
        // The chained output (token change) should use a wallet change address
        const chainedOutputAddress = Address.fromScriptHex(
            chainedOutputAlpha.outputScript,
        ).toString();
        const allWalletAddresses = chainedSlpWallet.getAllAddresses();
        expect(allWalletAddresses).to.include(chainedOutputAddress);

        // XEC change should also use a wallet change address
        const xecChangeOutput =
            chainedTxAlpha.outputs[chainedTxAlpha.outputs.length - 1];
        const xecChangeAddress = Address.fromScriptHex(
            xecChangeOutput.outputScript,
        ).toString();
        expect(allWalletAddresses).to.include(xecChangeAddress);

        // Verify chained output and XEC change use different addresses
        expect(chainedOutputAddress).to.not.equal(xecChangeAddress);

        // chainedTxBeta (second tx)
        const chainedTxBeta = await chronik.tx(chainedSendResp.broadcasted[1]);

        // chainedTxBeta should have exactly 1 input, which is the 2nd-to-last output from chainedTxAlpha
        expect(chainedTxBeta.inputs.length).to.equal(1);
        const chainedInputBeta = chainedTxBeta.inputs[0];
        expect(chainedInputBeta.prevOut.txid).to.equal(chainedTxAlpha.txid);
        expect(chainedInputBeta.prevOut.outIdx).to.equal(19); // 2nd-to-last output index

        // We have 20 total outputs; 1xOP_RETURN + 18x recipient token outputs + 1x token chained output
        expect(chainedTxBeta.outputs.length).to.equal(20);

        // The last output is the chained output (input for next tx)
        const chainedOutputBeta =
            chainedTxBeta.outputs[chainedTxBeta.outputs.length - 1];
        expect(chainedOutputBeta.token?.tokenId).to.equal(slpTokenId);

        // Verify HD wallet change address for chained output in beta
        const chainedOutputBetaAddress = Address.fromScriptHex(
            chainedOutputBeta.outputScript,
        ).toString();
        expect(allWalletAddresses).to.include(chainedOutputBetaAddress);

        // chainedTxOmega (third tx)
        const chainedTxOmega = await chronik.tx(chainedSendResp.broadcasted[2]);

        // chainedTxOmega should have exactly 1 input, which is the last output from chainedTxBeta
        expect(chainedTxOmega.inputs.length).to.equal(1);
        const chainedInputOmega = chainedTxOmega.inputs[0];
        expect(chainedInputOmega.prevOut.txid).to.equal(chainedTxBeta.txid);
        expect(chainedInputOmega.prevOut.outIdx).to.equal(19); // Last output index

        // chainedTxOmega has no XEC change (per chained.md spec: "No change")
        // We have 8 total outputs; 1xOP_RETURN + 6x recipient token outputs + 1x token change
        expect(chainedTxOmega.outputs.length).to.equal(8);

        // Verify HD wallet change addresses in chainedTxOmega
        // Token change should use a wallet change address (at the last output since there's no XEC change)
        const tokenChangeOutputOmega =
            chainedTxOmega.outputs[chainedTxOmega.outputs.length - 1];
        expect(tokenChangeOutputOmega.token?.tokenId).to.equal(slpTokenId);
        const tokenChangeAddressOmega = Address.fromScriptHex(
            tokenChangeOutputOmega.outputScript,
        ).toString();
        expect(allWalletAddresses).to.include(tokenChangeAddressOmega);
    });

    it('consolidateUtxos reduces 2,000 XEC and 2,000 ALP token UTXOs to 1 each (HD wallet)', async function () {
        const xecWallet = createHDWallet(200, chronik);
        const tokenWallet = createHDWallet(201, chronik);

        // Create 2,000 XEC UTXOs: one tx with 2,000 outputs to xecWallet first address
        const receiveAddressXec = xecWallet.getReceiveAddress(0);
        const xecScript = Script.fromAddress(receiveAddressXec);
        const xecOutputs = Array(2000).fill(DEFAULT_DUST_SATS);
        await runner.sendToScript(xecOutputs, xecScript);
        await xecWallet.sync();
        expect(xecWallet.spendableSatsOnlyUtxos()).to.have.length(2000);

        // Create 2,000 token UTXOs: genesis + SEND fanouts
        const receiveAddressToken = tokenWallet.getReceiveAddress(0);
        await runner.sendToScript(
            1_000_000_00n,
            Script.fromAddress(receiveAddressToken),
        );
        await tokenWallet.sync();

        const TARGET_TOKEN_UTXOS = 2000;
        const genesisMintQty = BigInt(TARGET_TOKEN_UTXOS);

        const alpGenesisInfo = {
            tokenTicker: 'CON',
            tokenName: 'Consolidate HD Test',
            url: 'cashtab.com',
            decimals: 0,
        };
        const genesisResp = await tokenWallet
            .action({
                outputs: [
                    { sats: 0n },
                    {
                        sats: 546n,
                        script: tokenWallet.script,
                        tokenId: payment.GENESIS_TOKEN_ID_PLACEHOLDER,
                        atoms: genesisMintQty,
                    },
                    {
                        sats: 546n,
                        script: tokenWallet.script,
                        tokenId: payment.GENESIS_TOKEN_ID_PLACEHOLDER,
                        isMintBaton: true,
                        atoms: 0n,
                    },
                ],
                tokenActions: [
                    {
                        type: 'GENESIS',
                        tokenType: ALP_TOKEN_TYPE_STANDARD,
                        genesisInfo: alpGenesisInfo,
                    },
                ],
            })
            .build()
            .broadcast();
        const alpTokenId = genesisResp.broadcasted[0];
        await tokenWallet.sync();

        await tokenWallet
            .action({
                outputs: [
                    { sats: 0n },
                    ...Array(2000).fill({
                        sats: 546n,
                        script: tokenWallet.script,
                        tokenId: alpTokenId,
                        atoms: 1n,
                        isMintBaton: false,
                    }),
                ],
                tokenActions: [
                    {
                        type: 'SEND',
                        tokenId: alpTokenId,
                        tokenType: ALP_TOKEN_TYPE_STANDARD,
                    },
                ],
            })
            .build()
            .broadcast();

        const spendableTokenUtxos = tokenWallet
            .spendableUtxos()
            .filter(
                u => u.token?.tokenId === alpTokenId && !u.token?.isMintBaton,
            );
        expect(spendableTokenUtxos.length).to.equal(2000);

        // Consolidate XEC
        const xecResult = await xecWallet
            .consolidateUtxos()
            .build()
            .broadcast();
        expect(xecResult.broadcasted.length).to.equal(3);
        for (const txid of xecResult.broadcasted) {
            const tx = await chronik.tx(txid);
            expect(tx.outputs).to.have.length(1);
        }
        expect(xecWallet.spendableSatsOnlyUtxos()).to.have.length(1);

        // Consolidate token
        const tokenResult = await tokenWallet
            .consolidateUtxos({ tokenId: alpTokenId })
            .build()
            .broadcast();
        expect(tokenResult.broadcasted.length).to.equal(3);
        await tokenWallet.sync();
        const tokenUtxosAfter = tokenWallet
            .spendableUtxos()
            .filter(
                u => u.token?.tokenId === alpTokenId && !u.token?.isMintBaton,
            );
        expect(tokenUtxosAfter).to.have.length(1);
    });

    it('auto-consolidates then broadcasts XEC-only send when HD wallet has 1000 XEC UTXOs', async function () {
        const testWallet = createHDWallet(310, chronik);
        const receiveAddr = testWallet.getReceiveAddress(0);
        const receiveScript = Script.fromAddress(receiveAddr);

        const NUM_UTXOS = 1000;
        const satsPerUtxo = 10000n;
        const xecOutputs = Array(NUM_UTXOS).fill(satsPerUtxo);
        await runner.sendToScript(xecOutputs, receiveScript);
        await testWallet.sync();
        expect(testWallet.spendableSatsOnlyUtxos()).to.have.length(NUM_UTXOS);

        const sendSats = satsPerUtxo * BigInt(NUM_UTXOS) - 800000n;
        const resp = await testWallet
            .action({
                outputs: [{ sats: sendSats, script: MOCK_DESTINATION_SCRIPT }],
            })
            .build()
            .broadcast();

        expect(resp.success).to.equal(true);

        // User spend is completed in 3 txs (2 consolidation + 1 send)
        expect(resp.broadcasted).to.have.length(3);

        // The first tx begins consolidating utxos
        const firstTx = await chronik.tx(resp.broadcasted[0]);
        expect(firstTx.inputs).to.have.length(CONSOLIDATE_UTXOS_BATCHSIZE);

        // The second tx continues consolidating utxos
        const secondTx = await chronik.tx(resp.broadcasted[1]);
        expect(secondTx.inputs).to.have.length(293);

        // The third tx fulfills the action with a single input
        const thirdTx = await chronik.tx(resp.broadcasted[2]);
        expect(thirdTx.inputs).to.have.length(1);
        expect(thirdTx.outputs).to.have.length(2);
        expect(thirdTx.outputs[0].sats).to.equal(sendSats);
        expect(thirdTx.outputs[0].outputScript).to.include(
            MOCK_DESTINATION_SCRIPT.toHex(),
        );
    });

    it('auto-consolidates then broadcasts ALP SEND when HD wallet has 1000 token UTXOs (one tokenId)', async function () {
        const testWallet = createHDWallet(311, chronik);
        const receiveAddr = testWallet.getReceiveAddress(0);
        await runner.sendToScript(
            1_000_000_00n,
            Script.fromAddress(receiveAddr),
        );
        await testWallet.sync();

        const TARGET_TOKEN_UTXOS = 1000;
        const genesisMintQty = BigInt(TARGET_TOKEN_UTXOS);
        const alpGenesisInfo = {
            tokenTicker: 'H1K',
            tokenName: 'HD auto consolidate 1k',
            url: 'cashtab.com',
            decimals: 0,
        };
        const genesisResp = await testWallet
            .action({
                outputs: [
                    { sats: 0n },
                    {
                        sats: 546n,
                        script: testWallet.script,
                        tokenId: payment.GENESIS_TOKEN_ID_PLACEHOLDER,
                        atoms: genesisMintQty,
                    },
                    {
                        sats: 546n,
                        script: testWallet.script,
                        tokenId: payment.GENESIS_TOKEN_ID_PLACEHOLDER,
                        isMintBaton: true,
                        atoms: 0n,
                    },
                ],
                tokenActions: [
                    {
                        type: 'GENESIS',
                        tokenType: ALP_TOKEN_TYPE_STANDARD,
                        genesisInfo: alpGenesisInfo,
                    },
                ],
            })
            .build()
            .broadcast();
        const alpTokenId = genesisResp.broadcasted[0];
        await testWallet.sync();

        const fanoutResp = await testWallet
            .action({
                outputs: [
                    { sats: 0n },
                    ...Array(TARGET_TOKEN_UTXOS).fill({
                        sats: 546n,
                        script: testWallet.script,
                        tokenId: alpTokenId,
                        atoms: 1n,
                        isMintBaton: false,
                    }),
                ],
                tokenActions: [
                    {
                        type: 'SEND',
                        tokenId: alpTokenId,
                        tokenType: ALP_TOKEN_TYPE_STANDARD,
                    },
                ],
            })
            .build()
            .broadcast();
        expect(fanoutResp.success).to.equal(true);
        await testWallet.sync();

        const tokenUtxosBefore = testWallet
            .spendableUtxos()
            .filter(
                u => u.token?.tokenId === alpTokenId && !u.token?.isMintBaton,
            );
        expect(tokenUtxosBefore).to.have.length(TARGET_TOKEN_UTXOS);

        const sendResp = await testWallet
            .action({
                outputs: [
                    { sats: 0n },
                    {
                        sats: 546n,
                        script: MOCK_DESTINATION_SCRIPT,
                        tokenId: alpTokenId,
                        atoms: BigInt(TARGET_TOKEN_UTXOS),
                        isMintBaton: false,
                    },
                ],
                tokenActions: [
                    {
                        type: 'SEND',
                        tokenId: alpTokenId,
                        tokenType: ALP_TOKEN_TYPE_STANDARD,
                    },
                ],
            })
            .build()
            .broadcast();

        expect(sendResp.success).to.equal(true);
        expect(sendResp.broadcasted).to.have.length(4);

        // The first tx begins consolidating utxos
        const firstTx = await chronik.tx(sendResp.broadcasted[0]);
        expect(firstTx.inputs).to.have.length(CONSOLIDATE_UTXOS_BATCHSIZE);

        // The second tx continues consolidating utxos
        const secondTx = await chronik.tx(sendResp.broadcasted[1]);
        expect(secondTx.inputs).to.have.length(293);

        // The third tx finishes consolidating utxos
        const thirdTx = await chronik.tx(sendResp.broadcasted[2]);
        expect(thirdTx.inputs).to.have.length(3);

        // The fourth tx fulfills the action with a single input
        const fourthTx = await chronik.tx(sendResp.broadcasted[3]);
        // XEC and token inputs
        expect(fourthTx.inputs).to.have.length(2);

        // Token OP_RETURN, token output, token change
        expect(fourthTx.outputs).to.have.length(3);
        expect(fourthTx.outputs[0].sats).to.equal(0n); // OP_RETURN
        expect(fourthTx.outputs[1].sats).to.equal(546n); // token output
        expect(fourthTx.outputs[1].token!.tokenId).to.equal(alpTokenId);
        expect(fourthTx.outputs[1].token!.atoms).to.equal(
            BigInt(TARGET_TOKEN_UTXOS),
        );
        expect(fourthTx.outputs[2].sats).to.equal(99807242n); // XEC change
        expect(typeof fourthTx.outputs[2].token).to.equal('undefined');

        await testWallet.sync();
        const tokenUtxosAfter = testWallet
            .spendableUtxos()
            .filter(
                u => u.token?.tokenId === alpTokenId && !u.token?.isMintBaton,
            );
        expect(tokenUtxosAfter).to.have.length(0);
    });

    it('We get expected msg if we try to broadcast and finalize a single XEC tx but it does not finalize in our timeframe', async () => {
        // We haven't set up our test runner to finalize txs so we do not expect finality
        // The broadcastAndFinalizeTxs method is regtested in chronik-client
        // Here we confirm expected behavior for a tx that does not finalize
        const testWallet = createHDWallet(201, chronik);
        await runner.sendToScript(1_000_000_00n, testWallet.script);
        await testWallet.sync();

        const built = testWallet
            .action({
                outputs: [
                    {
                        script: MOCK_DESTINATION_SCRIPT,
                        sats: 546n,
                    },
                ],
            })
            .build();
        expect(built.txs).to.have.length(1);

        const resp = await built.broadcast({ finalizationTimeoutSecs: 1 });
        expect(resp.success).to.equal(false);
        expect(resp.broadcasted).to.deep.equal([built.builtTxs[0].txid]);
        expect(resp.unbroadcasted).to.deep.equal([]);
        expect(resp.errors).to.deep.equal([
            'Error: Failed getting /broadcast-txs: 504: Transaction(s) failed to finalize within 1s',
        ]);

        const tx = await chronik.tx(built.txs[0].txid());
        expect(tx.isFinal).to.equal(false);
    });

    it('We can broadcast and finalize a chained XEC tx', async () => {
        // We haven't set up our test runner to finalize txs so we do not expect finality
        // The broadcastAndFinalizeTxs method is regtested in chronik-client
        // Here we confirm expected behavior for a tx that does not finalize
        const testWallet = createHDWallet(202, chronik);
        await runner.sendToScript(10_000_000_00n, testWallet.script);
        await testWallet.sync();

        const willNeedChainedTxOutputCount = getDustOutputs(
            MAX_P2PKH_OUTPUTS_FOR_SINGLE_TX_SIZE_BROADCAST_LIMIT_AND_ONE_INPUT +
                1,
        );

        const built = testWallet
            .action({
                outputs: willNeedChainedTxOutputCount,
            })
            .build();
        expect(built.txs.length).to.be.greaterThan(1);

        const resp = await built.broadcast({ finalizationTimeoutSecs: 1 });

        // Success is false because the tx failed to finalize in our timeframe
        expect(resp.success).to.equal(false);
        // But the txs were broadcasted
        expect(resp.broadcasted.length).to.equal(built.txs.length);

        for (const txid of resp.broadcasted) {
            // We can query the txs from the mempool
            const tx = await chronik.tx(txid);
            // They are broadcasted but not finalized
            expect(tx.isFinal).to.equal(false);
        }
    });

    it('HD: buildPostage wraps an unchained 2-tokenId ALP multisend as a 1-step chain', async () => {
        const tokenWallet = createHDWallet(301, chronik);
        const fuelWallet = Wallet.fromSk(fromHex('b1'.repeat(32)), chronik);
        const receiveScript = Script.fromAddress(
            tokenWallet.getReceiveAddress(0),
        );
        await setupPostageWallets(runner, tokenWallet, fuelWallet, {
            tokenWalletSats: 2_000_000_00n,
            fuelWalletSats: 200_000n,
            tokenFundScript: receiveScript,
        });

        const tokenIdA = await genesisAlpToken(tokenWallet, 'HD2A', 100n);
        const tokenIdB = await genesisAlpToken(tokenWallet, 'HD2B', 100n);
        const postageAction = buildMultiTokenSendAction(
            [tokenIdA, tokenIdB],
            1,
        );

        const walletAction = tokenWallet.action(postageAction, {
            satsStrategy: SatsSelectionStrategy.NO_SATS,
        });
        expect(walletAction.selectUtxosResult.chainedTxType).to.equal(
            ChainedTxType.NONE,
        );

        const chains = walletAction.buildPostage();
        expect(chains.length).to.equal(1);
        const chain = chains[0];
        expect(chain.stepCount).to.equal(1);
        expect(chain.chainedTxType).to.equal(ChainedTxType.NONE);

        const txids = await prepareAndBroadcastPostageChains(
            chains,
            fuelWallet,
            chronik,
        );
        expect(txids.length).to.equal(1);
        const tx = await chronik.tx(txids[0]);
        expect(tx.tokenEntries.length).to.equal(2);
    });

    it('HD: buildPostage prepares 42 outputs each of 3 ALP tokenIds', async () => {
        const tokenWallet = createHDWallet(302, chronik);
        const fuelWallet = Wallet.fromSk(fromHex('b2'.repeat(32)), chronik);
        const receiveScript = Script.fromAddress(
            tokenWallet.getReceiveAddress(0),
        );
        await setupPostageWallets(runner, tokenWallet, fuelWallet, {
            tokenWalletSats: 5_000_000_00n,
            fuelWalletSats: 2_000_000n,
            tokenFundScript: receiveScript,
        });

        const tokenIdA = await genesisAlpToken(tokenWallet, 'HD3A', 100n);
        const tokenIdB = await genesisAlpToken(tokenWallet, 'HD3B', 100n);
        const tokenIdC = await genesisAlpToken(tokenWallet, 'HD3C', 100n);
        const postageAction = buildMultiTokenSendAction(
            [tokenIdA, tokenIdB, tokenIdC],
            42,
        );

        const chains = tokenWallet
            .action(postageAction, {
                satsStrategy: SatsSelectionStrategy.NO_SATS,
            })
            .buildPostage();

        expect(chains.length).to.equal(3);
        expect(chains.map(c => c.tokenId)).to.deep.equal([
            tokenIdA,
            tokenIdB,
            tokenIdC,
        ]);
        for (const chain of chains) {
            expect(chain.stepCount).to.be.greaterThan(1);
            expect(chain.chainedTxType).to.equal(
                ChainedTxType.TOKEN_SEND_EXCEEDS_MAX_OUTPUTS,
            );
        }

        const txids = await prepareAndBroadcastPostageChains(
            chains,
            fuelWallet,
            chronik,
        );
        expect(txids.length).to.equal(
            chains.reduce((sum, c) => sum + c.stepCount, 0),
        );
        expect(txids.length).to.be.greaterThan(3);
    });
});
