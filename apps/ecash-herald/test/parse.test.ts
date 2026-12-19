// Copyright (c) 2023 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

import assert from 'assert';
import opReturn from '../constants/op_return';
import unrevivedBlock from './mocks/block';
import minersJson, { KnownMiners, minerData } from '../constants/miners';
import stakerTestFixtures from './fixtures/stakers';
import invalidatedBlocksTestFixtures from './fixtures/invalidatedBlocks';
import { jsonReviver } from '../src/utils';
import memoFixtures from './mocks/memo';
import { getStackArray } from 'ecash-lib';
import { MockChronikClient } from '../../../modules/mock-chronik-client';
import { Block, ChronikClient, Tx, TxOutput } from 'chronik-client';
import { caching } from 'cache-manager';
import { StoredMock } from '../src/events';
import {
    parseBlockTxs,
    getStakerFromCoinbaseTx,
    getMinerFromCoinbaseTx,
    parseMemoOutputScript,
    getBlockTgMessage,
    parseOpReturn,
    getSwapTgMsg,
    getAirdropTgMsg,
    getEncryptedCashtabMsg,
    parseMultipushStack,
    parseSlpTwo,
    guessRejectReason,
    summarizeTxHistory,
    getMinerOutputScript,
    renderAppTxGroups,
    IFP_OUTPUTSCRIPT,
    HeraldParsedBlock,
} from '../src/parse';
import appTxSamples from './mocks/appTxSamples';
import { dailyTxs, tokenInfoMap } from './mocks/dailyTxs';
import { BLITZCHIPS_OUTPUTSCRIPT } from '../constants/games';
import { APP_TX_INDIVIDUAL_DISPLAY_LIMIT } from '../constants/op_return';
import { CryptoTicker, Fiat } from 'ecash-price';

const {
    swaps,
    airdrops,
    encryptedCashtabMsgs,
    slp2PushVectors,
    slp2TxVectors,
    cashtabMsgs,
    payButtonTxs,
    paywallTxs,
    authenticationTxs,
    powTxs,
} = appTxSamples;

const block: StoredMock = JSON.parse(
    JSON.stringify(unrevivedBlock),
    jsonReviver,
);
const miners: KnownMiners = JSON.parse(JSON.stringify(minersJson), jsonReviver);

describe('parse.js functions', function () {
    it('Parses the master test block', function () {
        const thisBlock = block;
        const {
            blockTxs,
            parsedBlock,
            fetchedPrices,
            activeStakers,
            tokenInfoMap,
            outputScriptInfoMap,
            blockSummaryTgMsgs,
        } = thisBlock;
        const actualParsedBlock = parseBlockTxs(
            parsedBlock.hash,
            parsedBlock.height,
            blockTxs,
        );
        for (let i = 0; i < parsedBlock.parsedTxs.length; i += 1) {
            if (!('agoraInfo' in parsedBlock.parsedTxs[i])) {
                parsedBlock.parsedTxs[i].agoraInfo = false;
            }
        }
        assert.deepEqual(actualParsedBlock, parsedBlock);
        assert.deepEqual(
            getBlockTgMessage(
                parsedBlock,
                fetchedPrices,
                tokenInfoMap,
                outputScriptInfoMap,
                activeStakers,
            ),
            blockSummaryTgMsgs,
        );
    });
    it('renderAppTxGroups lists individually at or under the limit', function () {
        const groups = new Map([
            [
                'Proof of Writing',
                {
                    emoji: '✍️',
                    name: 'Proof of Writing',
                    url: 'https://proofofwriting.com/',
                    countNoun: 'tx',
                    lines: [
                        '✍️<a href="https://explorer.e.cash/tx/aa">Proof of Writing:</a> Post',
                        '✍️<a href="https://explorer.e.cash/tx/bb">Proof of Writing:</a> Like',
                        '✍️<a href="https://explorer.e.cash/tx/cc">Proof of Writing:</a> Reply',
                    ],
                },
            ],
        ]);
        assert.deepEqual(
            renderAppTxGroups(groups, APP_TX_INDIVIDUAL_DISPLAY_LIMIT),
            [
                '✍️<a href="https://explorer.e.cash/tx/aa">Proof of Writing:</a> Post',
                '✍️<a href="https://explorer.e.cash/tx/bb">Proof of Writing:</a> Like',
                '✍️<a href="https://explorer.e.cash/tx/cc">Proof of Writing:</a> Reply',
            ],
        );
    });
    it('renderAppTxGroups counts when above the individual display limit', function () {
        const lines = [
            '✍️<a href="https://explorer.e.cash/tx/aa">Proof of Writing:</a> Post',
            '✍️<a href="https://explorer.e.cash/tx/bb">Proof of Writing:</a> Like',
            '✍️<a href="https://explorer.e.cash/tx/cc">Proof of Writing:</a> Reply',
            '✍️<a href="https://explorer.e.cash/tx/dd">Proof of Writing:</a> Quote',
        ];
        const groups = new Map([
            [
                'Proof of Writing',
                {
                    emoji: '✍️',
                    name: 'Proof of Writing',
                    url: 'https://proofofwriting.com/',
                    countNoun: 'tx',
                    lines,
                },
            ],
        ]);
        assert.deepEqual(
            renderAppTxGroups(groups, APP_TX_INDIVIDUAL_DISPLAY_LIMIT),
            [
                '✍️ <b>4</b> <a href="https://proofofwriting.com/">Proof of Writing</a> txs',
            ],
        );
    });
    it('getBlockTgMessage counts Proof of Writing txs above the display limit', function () {
        const makePowTx = (txid: string, msg: string) => ({
            txid,
            genesisInfo: false as const,
            opReturnInfo: {
                app: opReturn.knownApps.pow.app,
                msg,
                stackArray: ['504f5752'],
                tokenId: false as const,
            },
            txFee: 200,
            xecSendingOutputScripts: new Set(['76a91400']),
            xecReceivingOutputs: new Map<string, bigint>([['76a91401', 546n]]),
            totalSatsSent: 546n,
            tokenSendInfo: false as const,
            agoraInfo: false as const,
            tokenBurnInfo: false as const,
        });
        const parsedBlock: HeraldParsedBlock = {
            hash: '00'.repeat(32),
            height: 900000,
            miner: 'test',
            staker: false,
            numTxs: 5,
            parsedTxs: [
                makePowTx('aa'.repeat(32), 'Post'),
                makePowTx('bb'.repeat(32), 'Like'),
                makePowTx('cc'.repeat(32), 'Reply'),
                makePowTx('dd'.repeat(32), 'Quote'),
            ],
            tokenIds: new Set(),
            outputScripts: new Set(),
        };
        const msg = getBlockTgMessage(parsedBlock, [], false, false).join('\n');
        assert.match(
            msg,
            /✍️ <b>4<\/b> <a href="https:\/\/proofofwriting\.com\/">Proof of Writing<\/a> txs/,
        );
        assert.doesNotMatch(msg, /Proof of Writing:<\/a> Post/);
    });
    it('getBlockTgMessage lists Proof of Writing txs at or under the display limit', function () {
        const makePowTx = (txid: string, msg: string) => ({
            txid,
            genesisInfo: false as const,
            opReturnInfo: {
                app: opReturn.knownApps.pow.app,
                msg,
                stackArray: ['504f5752'],
                tokenId: false as const,
            },
            txFee: 200,
            xecSendingOutputScripts: new Set(['76a91400']),
            xecReceivingOutputs: new Map<string, bigint>([['76a91401', 546n]]),
            totalSatsSent: 546n,
            tokenSendInfo: false as const,
            agoraInfo: false as const,
            tokenBurnInfo: false as const,
        });
        const parsedBlock: HeraldParsedBlock = {
            hash: '00'.repeat(32),
            height: 900000,
            miner: 'test',
            staker: false,
            numTxs: 3,
            parsedTxs: [
                makePowTx('aa'.repeat(32), 'Post'),
                makePowTx('bb'.repeat(32), 'Like'),
            ],
            tokenIds: new Set(),
            outputScripts: new Set(),
        };
        const msg = getBlockTgMessage(parsedBlock, [], false, false).join('\n');
        assert.match(msg, /Proof of Writing:<\/a> Post/);
        assert.match(msg, /Proof of Writing:<\/a> Like/);
        assert.doesNotMatch(msg, /✍️ <b>2<\/b>/);
    });
    it('parseOpReturn handles all types of SWaP txs', function () {
        for (let i = 0; i < swaps.length; i += 1) {
            const { hex, stackArray, tokenId } = swaps[i];
            assert.deepEqual(parseOpReturn(hex), {
                app: opReturn.knownApps.swap.app,
                msg: '',
                stackArray,
                tokenId,
            });
        }
    });
    it('getSwapTgMsg handles all types of SWaP txs', function () {
        for (let i = 0; i < swaps.length; i += 1) {
            const { stackArray, msg, tokenInfo } = swaps[i];
            const result = getSwapTgMsg(stackArray, tokenInfo);
            assert.strictEqual(result, msg);
        }
    });
    it('getSwapTgMsg escapes HTML in the buy or sell field', function () {
        const msg = getSwapTgMsg(
            [
                '53574150',
                '01',
                '01',
                '11'.repeat(32),
                Buffer.from('<b>BUY</b>', 'ascii').toString('hex'),
            ],
            false,
        );
        assert.ok(msg.includes('&lt;b&gt;BUY&lt;/b&gt;'));
        assert.ok(!msg.includes('<b>BUY</b>'));
    });
    it('parseMemoOutputScript does not put a hostile image URL in an href', function () {
        const hostile = 'https://evil.example/"></a><b>x';
        const parsed = parseMemoOutputScript([
            '6d0a',
            Buffer.from(hostile, 'utf8').toString('hex'),
        ]);
        assert.ok(!parsed.msg.includes('<b>x'));
        assert.ok(parsed.msg.includes('&lt;/a&gt;&lt;b&gt;x'));
    });
    it('parseMemoOutputScript falls back to text for a short address push', function () {
        // Follow user (06) with a 4-byte push instead of a 20-byte hash160.
        // encodeCashAddress would otherwise throw ValidationError (Invalid hash size).
        const expected = {
            app: opReturn.memo.app,
            msg: `${opReturn.memo['06']}|${Buffer.from(
                'deadbeef',
                'hex',
            ).toString('utf8')}`,
        };
        assert.deepEqual(parseMemoOutputScript(['6d06', 'deadbeef']), expected);
        assert.deepEqual(parseOpReturn('026d0604deadbeef'), expected);
    });
    it('parseMemoOutputScript falls back when an address push is missing', function () {
        assert.deepEqual(parseMemoOutputScript(['6d06']), {
            app: opReturn.memo.app,
            msg: `${opReturn.memo['06']}|[invalid memo]`,
        });
    });
    it('getBlockTgMessage escapes a coinbase miner string and drops a hostile token doc URL', function () {
        const tokenId = 'ab'.repeat(32);
        const parsedBlock: HeraldParsedBlock = {
            hash: '00'.repeat(32),
            height: 800000,
            miner: 'ViaBTC, <b>pwn</b>',
            staker: false,
            numTxs: 1,
            parsedTxs: [
                {
                    txid: tokenId,
                    genesisInfo: { tokenId },
                    opReturnInfo: false,
                    txFee: 200,
                    xecSendingOutputScripts: new Set(['76a91400']),
                    xecReceivingOutputs: new Map<string, bigint>([
                        ['76a91401', 546n],
                    ]),
                    totalSatsSent: 546n,
                    tokenSendInfo: false,
                    agoraInfo: false,
                    tokenBurnInfo: false,
                },
            ],
            tokenIds: new Set([tokenId]),
            outputScripts: new Set(),
        };
        const msg = getBlockTgMessage(
            parsedBlock,
            [],
            new Map([
                [
                    tokenId,
                    {
                        tokenTicker: 'TCK',
                        tokenName: 'Name',
                        url: 'https://evil.example/"></a><b>doc',
                        decimals: 0,
                    },
                ],
            ]),
            false,
        ).join('\n');
        assert.ok(msg.includes('ViaBTC, &lt;b&gt;pwn&lt;/b&gt;'));
        assert.ok(!msg.includes('<b>pwn</b>'));
        assert.ok(!msg.includes('<b>doc'));
        assert.ok(!msg.includes('[doc]'));
        assert.ok(msg.includes('Name'));
    });
    it('parseOpReturn handles Cashtab Msgs', function () {
        for (let i = 0; i < cashtabMsgs.length; i += 1) {
            const { hex, stackArray, msg } = cashtabMsgs[i];
            assert.deepEqual(parseOpReturn(hex), {
                app: opReturn.knownApps.cashtabMsg.app,
                msg,
                stackArray,
                tokenId: false,
            });
        }
    });
    it('parseOpReturn handles PayButton txs', function () {
        for (let i = 0; i < payButtonTxs.length; i += 1) {
            const { hex, stackArray, msg } = payButtonTxs[i];
            assert.deepEqual(parseOpReturn(hex), {
                app: opReturn.knownApps.payButton.app,
                msg,
                stackArray,
                tokenId: false,
            });
        }
    });
    it('parseOpReturn handles XecVibe txs', function () {
        assert.deepEqual(parseOpReturn('04584543560568656c6c6f'), {
            app: opReturn.knownApps.xecv.app,
            msg: 'payment',
            stackArray: ['58454356', '68656c6c6f'],
            tokenId: false,
        });
        // A direct one-byte push containing 00 is valid.
        assert.strictEqual(parseOpReturn('04584543560100').msg, 'payment');
        for (const opReturnHex of [
            '0458454356',
            '045845435600', // Bare OP_0
            '045845435651', // Bare OP_1
            '045845435602c328', // Invalid UTF-8
            `04584543564c4c${'00'.repeat(76)}`, // PUSHDATA1 push
            '045845435601680169', // Extra push
        ]) {
            assert.strictEqual(
                parseOpReturn(opReturnHex).msg,
                'Invalid XecVibe',
            );
        }
    });
    it('parseOpReturn handles airdrop txs with and without a cashtab msg', function () {
        for (let i = 0; i < airdrops.length; i += 1) {
            const { hex, stackArray, tokenId } = airdrops[i];
            assert.deepEqual(parseOpReturn(hex), {
                app: opReturn.knownApps.airdrop.app,
                msg: '',
                stackArray,
                tokenId,
            });
        }
    });
    it('getAirdropMsg handles airdrop txs with and without a cashtab msg', function () {
        for (let i = 0; i < airdrops.length; i += 1) {
            const {
                stackArray,
                airdropSendingAddress,
                airdropRecipientsKeyValueArray,
                msg,
                msgApiFailure,
                tokenInfo,
                coingeckoPrices,
            } = airdrops[i];
            const xecReceivingOutputs = new Map(airdropRecipientsKeyValueArray);
            let totalSatsSent = 0n;
            for (const satoshis of xecReceivingOutputs.values()) {
                totalSatsSent += satoshis;
            }
            const result = getAirdropTgMsg(
                stackArray,
                airdropSendingAddress,
                xecReceivingOutputs,
                totalSatsSent,
                tokenInfo,
                coingeckoPrices[0].price,
            );
            const resultApiFailure = getAirdropTgMsg(
                stackArray,
                airdropSendingAddress,
                xecReceivingOutputs,
                totalSatsSent,
                false,
            );
            assert.strictEqual(result, msg);
            assert.strictEqual(resultApiFailure, msgApiFailure);
        }
    });
    it('parseOpReturn handles encrypted cashtab msg txs', function () {
        for (let i = 0; i < encryptedCashtabMsgs.length; i += 1) {
            const { hex, stackArray } = encryptedCashtabMsgs[i];
            assert.deepEqual(parseOpReturn(hex), {
                app: opReturn.knownApps.cashtabMsgEncrypted.app,
                msg: '',
                stackArray,
                tokenId: false,
            });
        }
    });
    it('parseOpReturn handles paywall payment txs', function () {
        for (let i = 0; i < paywallTxs.length; i += 1) {
            const { hex, stackArray, msg } = paywallTxs[i];
            assert.deepEqual(parseOpReturn(hex), {
                app: opReturn.knownApps.paywall.app,
                msg: msg,
                stackArray,
                tokenId: false,
            });
        }
    });
    it('getEncryptedCashtabMsg handles encrypted cashtab msg txs with and without price info', function () {
        for (let i = 0; i < encryptedCashtabMsgs.length; i += 1) {
            const {
                sendingAddress,
                xecReceivingOutputsKeyValueArray,
                msg,
                msgApiFailure,
                coingeckoPrices,
            } = encryptedCashtabMsgs[i];

            const xecReceivingOutputs = new Map(
                xecReceivingOutputsKeyValueArray,
            );
            let totalSatsSent = 0n;
            for (const satoshis of xecReceivingOutputs.values()) {
                totalSatsSent += satoshis;
            }
            const result = getEncryptedCashtabMsg(
                sendingAddress,
                xecReceivingOutputs,
                totalSatsSent,
                coingeckoPrices[0].price,
            );
            const resultApiFailure = getEncryptedCashtabMsg(
                sendingAddress,
                xecReceivingOutputs,
                totalSatsSent,
            );
            assert.strictEqual(result, msg);
            assert.strictEqual(resultApiFailure, msgApiFailure);
        }
    });
    it('parseOpReturn handles slp2 txs', function () {
        for (let i = 0; i < slp2TxVectors.length; i += 1) {
            const { hex, msg } = slp2TxVectors[i];
            assert.deepEqual(parseOpReturn(hex), {
                app: 'EMPP',
                msg,
            });
        }
    });
    it('parseOpReturn handles authentication txs', function () {
        for (let i = 0; i < authenticationTxs.length; i += 1) {
            const { hex, stackArray, msg } = authenticationTxs[i];
            assert.deepEqual(parseOpReturn(hex), {
                app: opReturn.knownApps.authentication.app,
                msg: msg,
                stackArray,
                tokenId: false,
            });
        }
    });
    it('parseOpReturn handles Proof of Writing (POWR) txs', function () {
        for (let i = 0; i < powTxs.length; i += 1) {
            const { hex, stackArray, msg } = powTxs[i];
            assert.deepEqual(parseOpReturn(hex), {
                app: opReturn.knownApps.pow.app,
                msg,
                stackArray,
                tokenId: false,
            });
        }
    });
    it('parseMultipushStack handles a range of observed slp2 empp pushes', function () {
        for (let i = 0; i < slp2TxVectors.length; i += 1) {
            const { emppStackArray, msg } = slp2TxVectors[i];
            assert.deepEqual(parseMultipushStack(emppStackArray), {
                app: 'EMPP',
                msg,
            });
        }
    });
    it('parseSlpTwo handles a range of observed slp2 empp pushes', function () {
        for (let i = 0; i < slp2PushVectors.length; i += 1) {
            const { push, msg } = slp2PushVectors[i];

            assert.strictEqual(parseSlpTwo(push.slice(8)), msg);
        }
    });
    it('parseSlpTwo escapes HTML in the section type', function () {
        const section = '<a href="https://evil.example">';
        const sectionHex = Buffer.from(section, 'utf8').toString('hex');
        const lenHex = section.length.toString(16).padStart(2, '0');
        // token type 00 + varchar length + hostile section type
        const msg = parseSlpTwo(`00${lenHex}${sectionHex}`);
        assert.strictEqual(msg, '&lt;a href="https://evil.example"&gt;');
        assert.ok(!msg.includes('<a href='));
    });
    it('parseOpReturn recognizes legacy Cash Fusion prefix', function () {
        assert.deepEqual(
            parseOpReturn(
                '0446555a0020771c2fa0d402fe15ba0aa2e98660facf4a8ab6801b5baf3c0b08ced685dd85ed',
            ),
            {
                app: opReturn.knownApps.fusionLegacy.app,
                msg: '',
                tokenId: false,
                stackArray: [
                    '46555a00',
                    '771c2fa0d402fe15ba0aa2e98660facf4a8ab6801b5baf3c0b08ced685dd85ed',
                ],
            },
        );
    });
    it('parseOpReturn handles DICE and ROLL lokads (Blitzchips)', function () {
        // DICE play: non-EMPP OP_RETURN, lokad + version + minValue + maxValue
        assert.deepEqual(parseOpReturn('0444494345010004010000000464000000'), {
            app: 'Blitzchips',
            msg: 'DICE play',
            stackArray: ['44494345', '00', '01000000', '64000000'],
            tokenId: false,
        });
        // ROLL payout: non-EMPP OP_RETURN (lokad + version + betTxid + roll + seedHash + result)
        const rollHex =
            '04524f4c4c0100200000000000000000000000000000000000000000000000000000000000000001040100000020000000000000000000000000000000000000000000000000000000000000020157';
        const rollResult = parseOpReturn(rollHex);
        assert.strictEqual(rollResult.app, 'Blitzchips');
        assert.strictEqual(rollResult.msg, 'ROLL payout');
        assert.ok(rollResult.stackArray, 'stackArray should be defined');
        const stackArray = rollResult.stackArray!;
        assert.strictEqual(stackArray[0], '524f4c4c');
        assert.strictEqual(stackArray[1], '00');
        assert.strictEqual(rollResult.tokenId, false);
    });
    it('parseOpReturn returns invalid protocol identifier on bare OP_RETURN', function () {
        assert.deepEqual(parseOpReturn(''), {
            app: 'unknown',
            msg: 'Invalid protocol identifier',
            stackArray: [],
            tokenId: false,
        });
    });
    it('parseMultipushStack handles DICE and ROLL EMPP pushes', function () {
        // EMPP: OP_RESERVED + DICE push
        assert.deepEqual(
            parseMultipushStack(['50', '4449434500010000000100000064000000']),
            { app: 'EMPP', msg: 'Blitzchips: DICE play' },
        );
        // EMPP: OP_RESERVED + ROLL push
        const rollPush =
            '524f4c4c00' +
            '0000000000000000000000000000000000000000000000000000000000000001' +
            '01000000' +
            '0000000000000000000000000000000000000000000000000000000000000002' +
            '57';
        assert.deepEqual(parseMultipushStack(['50', rollPush]), {
            app: 'EMPP',
            msg: 'Blitzchips: ROLL payout',
        });
    });
    it(`parseMemoOutputScript correctly parses all tested memo actions in memo.js`, function () {
        memoFixtures.map(memoTestObj => {
            const { outputScript, msg } = memoTestObj;
            // Get array of pushes using ecash-lib
            const stackArray = getStackArray(outputScript);
            assert.deepEqual(parseMemoOutputScript(stackArray), {
                app: opReturn.memo.app,
                msg,
            });
        });
    });
    it('getStakerFromCoinbaseTx parses miner for all test vectors', function () {
        for (let i = 0; i < stakerTestFixtures.length; i += 1) {
            const { coinbaseTx, staker } = stakerTestFixtures[i];

            assert.deepEqual(
                getStakerFromCoinbaseTx(
                    coinbaseTx.block.height,
                    coinbaseTx.outputs as TxOutput[],
                ),
                staker,
            );
        }
    });
    it('We can get the miner address from coinbase outputs', function () {
        const minerAddrVectors = [
            {
                desc: 'The only non-IFP output is the miner',
                outputs: [
                    { outputScript: IFP_OUTPUTSCRIPT, sats: 2_800_000_00n },
                    { outputScript: 'staker', sats: 312_500_00n },
                ],
                result: 'staker',
            },
            {
                desc: 'The highest non-IFP output is the miner',
                outputs: [
                    { outputScript: IFP_OUTPUTSCRIPT, sats: 1_000_000_00n },
                    { outputScript: 'b', sats: 1_800_000_00n },
                    { outputScript: 'staker', sats: 312_500_00n },
                ],
                result: 'b',
            },
            {
                desc: 'A larger later output wins over an earlier one',
                outputs: [
                    { outputScript: IFP_OUTPUTSCRIPT, sats: 1_000_000_00n },
                    { outputScript: 'staker', sats: 312_500_00n },
                    { outputScript: 'b', sats: 1_800_000_00n },
                ],
                result: 'b',
            },
            {
                desc: 'Equal amounts keep the first non-IFP output',
                outputs: [
                    { outputScript: 'a', sats: 5n },
                    { outputScript: 'b', sats: 5n },
                ],
                result: 'a',
            },
            {
                desc: 'Among several non-IFP outputs, the highest amount wins',
                outputs: [
                    { outputScript: IFP_OUTPUTSCRIPT, sats: 1_000_018_60n },
                    {
                        outputScript:
                            '76a9143dea23dc27b199d34e2cbfced23341c2424b922588ac',
                        sats: 312_505_81n,
                    },
                    {
                        outputScript:
                            '76a9146657bcc784bfa56301962567c62feda9d1eb37ba88ac',
                        sats: 9_062_67n,
                    },
                    {
                        outputScript:
                            '76a914f4347696e02f6a0200760a01c116a3f07ebdab5088ac',
                        sats: 1_803_471_05n,
                    },
                ],
                result: '76a914f4347696e02f6a0200760a01c116a3f07ebdab5088ac',
            },
        ];
        for (let i = 0; i < minerAddrVectors.length; i += 1) {
            const { outputs, result } = minerAddrVectors[i];

            assert.equal(
                getMinerOutputScript(outputs as unknown as TxOutput[]),
                result,
            );
        }
    });
    it('getMinerFromCoinbaseTx matches each listed output script', function () {
        for (const entry of minerData.miners) {
            if (typeof entry.outputScript !== 'string') {
                continue;
            }
            const outputs = [
                { outputScript: entry.outputScript, sats: 1n },
            ] as TxOutput[];
            assert.strictEqual(
                getMinerFromCoinbaseTx('00', outputs, miners),
                entry.miner,
                entry.miner,
            );
        }
    });
    it('getMinerFromCoinbaseTx matches each coinbase fragment surrounded by garbage', function () {
        const prefix = Buffer.from('garbage-prefix');
        const suffix = Buffer.from('garbage-suffix');
        const outputs = [
            {
                outputScript:
                    '76a914000000000000000000000000000000000000000088ac',
                sats: 1n,
            },
        ] as TxOutput[];
        for (const entry of minerData.miners) {
            if (typeof entry.coinbaseHexFragment !== 'string') {
                continue;
            }
            const coinbaseHex = Buffer.concat([
                prefix,
                Buffer.from(entry.coinbaseHexFragment, 'hex'),
                suffix,
            ]).toString('hex');
            assert.strictEqual(
                getMinerFromCoinbaseTx(coinbaseHex, outputs, miners),
                entry.miner,
                entry.miner,
            );
        }
    });
    it('getMinerFromCoinbaseTx handles unknown, ViaBTC, and CK Pool names', function () {
        const unknownAddress = [
            {
                outputScript:
                    '76a914ce8c8cf69a922a607e8e03e27ec014fbc24882e088ac',
                sats: 50n,
            },
            { outputScript: IFP_OUTPUTSCRIPT, sats: 1000n },
        ] as TxOutput[];
        assert.strictEqual(
            getMinerFromCoinbaseTx('00', unknownAddress, miners),
            'unknown, ...863u',
        );

        const notAnAddress = [{ outputScript: '6a', sats: 1n }] as TxOutput[];
        assert.strictEqual(
            getMinerFromCoinbaseTx('00', notAnAddress, miners),
            'unknown',
        );

        const otherOutput = [
            {
                outputScript:
                    '76a914000000000000000000000000000000000000000088ac',
                sats: 1n,
            },
        ] as TxOutput[];
        const viaBtcHex = Buffer.from(
            '/ViaBTC/Mined by zuberjawan/',
            'ascii',
        ).toString('hex');
        assert.strictEqual(
            getMinerFromCoinbaseTx(viaBtcHex, otherOutput, miners),
            'ViaBTC, Mined by zuberjawan',
        );

        const viaBtcScript = [
            {
                outputScript:
                    '76a914f1c075a01882ae0972f95d3a4177c86c852b7d9188ac',
                sats: 1n,
            },
        ] as TxOutput[];
        assert.strictEqual(
            getMinerFromCoinbaseTx(
                Buffer.from('DoctorMiner', 'ascii').toString('hex'),
                viaBtcScript,
                miners,
            ),
            'ViaBTC',
        );

        const ckPool = (text: string) =>
            Buffer.from(`ckpool/${text}/`, 'ascii').toString('hex');
        assert.strictEqual(
            getMinerFromCoinbaseTx(
                ckPool('mined by TinyChipHub'),
                otherOutput,
                miners,
            ),
            'CK Pool, mined by TinyChipHub',
        );
        assert.strictEqual(
            getMinerFromCoinbaseTx(
                ckPool('mined by IceBerg'),
                otherOutput,
                miners,
            ),
            'IceBerg',
        );
        assert.strictEqual(
            getMinerFromCoinbaseTx(
                ckPool('mined by iceberg'),
                otherOutput,
                miners,
            ),
            'iceberg',
        );
    });
    it('getMinerFromCoinbaseTx names Lotus pool from the coinbase tag', function () {
        const lotusPayout = [
            {
                outputScript:
                    '76a914d91486c7309fb2a3b6f53187545784e59507265088ac',
                sats: 1n,
            },
        ] as TxOutput[];
        const unknownPayout = [
            {
                outputScript:
                    '76a914000000000000000000000000000000000000000088ac',
                sats: 1n,
            },
        ] as TxOutput[];

        // Tag-only matching: Lotus pool has no outputScript.
        assert.strictEqual(
            getMinerFromCoinbaseTx(
                Buffer.from('/Lotus pool/', 'ascii').toString('hex'),
                unknownPayout,
                miners,
            ),
            'Lotus pool',
        );

        // Real coinbase from block 980456, with parseMinedBy.
        const lotusCoinbase =
            '03e8f50efabe6d6d026d131abb025a50078560c342d3145f561d' +
            '5185f72bed88883ba7005ca40287010000000000000000000009' +
            'c3002612192f4c6f74757320706f6f6c2f6d696e656420627920' +
            '6e68332f';
        assert.strictEqual(
            getMinerFromCoinbaseTx(lotusCoinbase, lotusPayout, miners),
            'Lotus pool, mined by nh3',
        );

        // Paying ...ma9l without the Lotus pool tag stays unknown.
        assert.strictEqual(
            getMinerFromCoinbaseTx('00', lotusPayout, miners),
            'unknown, ...ma9l',
        );
    });
    it('guessRejectReason returns the expected guess for all test vectors', async function () {
        for (let i = 0; i < invalidatedBlocksTestFixtures.length; i += 1) {
            const {
                height,
                coinbaseData,
                expectedRejectReason,
                expectedCacheData,
                mockedBlock,
            } = invalidatedBlocksTestFixtures[i];

            const mockedChronik = new MockChronikClient();
            if (typeof mockedBlock.height !== 'undefined') {
                mockedChronik.setBlock(
                    mockedBlock.height,
                    mockedBlock.block as Block,
                );
            }

            const testMemoryCache = await caching('memory', {
                max: 100,
                ttl: 60,
            });
            testMemoryCache.set(`${height}`, expectedCacheData);

            assert.strictEqual(
                await guessRejectReason(
                    mockedChronik as unknown as ChronikClient,
                    height,
                    coinbaseData,
                    testMemoryCache,
                ),
                expectedRejectReason,
            );
        }
    });
    it('summarizeTxHistory summarizes a collection of txs across multiple blocks including fiat prices', function () {
        const mockUtcNewDayTimestampSeconds = 1728950400;
        assert.deepEqual(
            summarizeTxHistory(
                mockUtcNewDayTimestampSeconds,
                dailyTxs,
                tokenInfoMap,
                10, // show all tested agora tokens
                10, // show all tested non-agora tokens
                {
                    source: CryptoTicker.XEC,
                    quote: Fiat.USD,
                    currentPrice: 0.00003487,
                    marketCap: 689047177.8128564,
                    volume: 5957332.9687223025,
                    priceChangePercent: -0.003973642442197056,
                    priceChangeValue: -0.000000013856,
                },
                block.activeStakers,
            ),
            [
                '<b>14 Oct 2024</b>\n' +
                    '📦90,011 blocks\n' +
                    '➡️38 txs\n' +
                    `💧<i>0.00% capacity</i>\n` +
                    '\n' +
                    '📉<b>1 XEC = $0.00003487</b> <i>(-0.40%)</i>\n' +
                    'Trading volume: $5,957,333\n' +
                    'Market cap: $689,047,178\n' +
                    '\n' +
                    '<b><i>⛏️3 miners found blocks</i></b>\n' +
                    '<u>Top 3</u>\n' +
                    '1. Mining-Dutch, 1 <i>(0%)</i>\n' +
                    '2. solopool.org, 1 <i>(0%)</i>\n' +
                    '3. ViaBTC, 1 <i>(0%)</i>\n' +
                    '\n' +
                    '<b><i>💰3 stakers earned $33</i></b>\n' +
                    '<b><i>🧮 71 nodes staking <code>251,280,511,703.14</code> XEC ($8.76M)</i></b>\n' +
                    '<u>Top 3</u>\n' +
                    '1. <a href="https://explorer.e.cash/address/ecash:qzs8hq2pj4hu5j09fdr5uhha3986h2mthvfp7362nu">qzs...2nu</a>, 1 <i>(0% won, 1% expected)</i>\n' +
                    '2. <a href="https://explorer.e.cash/address/ecash:qr42c8c04tqndscfrdnl0rzterg0qdaegyjzt8egyg">qr4...gyg</a>, 1 <i>(0% won, 9% expected)</i>\n' +
                    '3. <a href="https://explorer.e.cash/address/ecash:qqvhatumna957qu0je78dnc9pc7c7hu89crkq6k0cd">qqv...0cd</a>, 1 <i>(0%)</i>\n' +
                    '\n' +
                    '<a href="https://cashtab.com/">Cashtab</a>\n' +
                    '🎁 <b>1</b> new user received <b>42 XEC</b>\n' +
                    '🎟 <b>1</b> <a href="https://cashtab.com/#/token/aed861a31b96934b88c0252ede135cb9700d7649f69191235087a3030e553cb1">CACHET</a> reward\n' +
                    '\n' +
                    '🏛🪙 <b><i>7 Agora token txs from 4 tokens</i></b>\n' +
                    '🔊 <b><i>$0.004</i></b>\n' +
                    '💰Buy, 🏷List, ❌Cancel\n' +
                    '🗻<a href="https://cashtab.com/#/token/116e5bd33747cd23377fa220e7dc4812b6996d0cfe4776fc9c0cf8bf4cce933f">Tiberium</a> (TB): 💰x2 ($0.004)🏷❌\n' +
                    '<a href="https://cashtab.com/#/token/aed861a31b96934b88c0252ede135cb9700d7649f69191235087a3030e553cb1">Cachet</a> (CACHET): 💰 ($0.0003)\n' +
                    '<a href="https://cashtab.com/#/token/20a0b9337a78603c6681ed2bc541593375535dcd9979196620ce71f233f2f6f8">Vespene Gas</a> (VSP): ❌\n' +
                    '<a href="https://cashtab.com/#/token/01d63c4f4cb496829a6743f7b1805d086ea3877a1dd34b3f92ffba2c9c99f896">Bull</a> (BULL): 🏷\n' +
                    '\n🏛🖼 <b><i>3 Agora NFT txs from 2 NFTs in 2 collections</i></b>\n' +
                    '🔊 <b><i>$0.465</i></b>\n' +
                    '<a href="https://cashtab.com/#/token/78efa5177e99bf05b48948ac7e23e6cc2255764e52ccf7092afb979a766dee2c">xolosArmyPOP</a> (RMZPOP): 💰 ($0.465)\n' +
                    '<a href="https://cashtab.com/#/token/0fb781a98fffb980b1c9c609f62b29783c348e74aa7ea3908dcf7f46388ab316">Flags</a> (FLAGS): 🏷❌\n' +
                    '\n' +
                    '🪙 <b><i>16 token txs from 4 tokens</i></b>\n' +
                    '<a href="https://cashtab.com/#/token/04009a8be347f21a1122964c3226b99c36a9bd755c5a450a53848471a2466103">Perpetua</a> (PRP): 🧪➡️🔥🔨\n' +
                    '🗻<a href="https://cashtab.com/#/token/116e5bd33747cd23377fa220e7dc4812b6996d0cfe4776fc9c0cf8bf4cce933f">Tiberium</a> (TB): 🧪🔥🔨\n' +
                    '🗻<a href="https://cashtab.com/#/token/cdcdcdcdcdc9dda4c92bb1145aa84945c024346ea66fd4b699e344e45df2e145">Credo In Unum Deo</a> (CRD): ➡️\n' +
                    '<a href="https://cashtab.com/#/token/20a0b9337a78603c6681ed2bc541593375535dcd9979196620ce71f233f2f6f8">Vespene Gas</a> (VSP): ➡️\n' +
                    '\n' +
                    '🖼 <b><i>2 NFT txs from 2 NFTs in 2 collections</i></b>\n' +
                    '<a href="https://cashtab.com/#/token/8fd3f14abd2b176a1d4bd5136542cd2a7ba3df0e11947dd19326c9d1cd81ae09">Xoloitzcuintli NFT Cigar Collection.</a> (RMZsmoke): 🧪\n' +
                    '<a href="https://cashtab.com/#/token/78efa5177e99bf05b48948ac7e23e6cc2255764e52ccf7092afb979a766dee2c">xolosArmyPOP</a> (RMZPOP): ➡️\n' +
                    '\n' +
                    '🖼 <b><i>1 NFT mint</i></b>\n' +
                    '🔨 <b><i>2 new variable-supply tokens</i></b>\n' +
                    '🧩 <b><i>1 Mint Vault tx</i></b>\n' +
                    '\n' +
                    '📱 <b><i>8 app txs</i></b>\n' +
                    '🖋 <b>1</b> <a href="https://www.ecashchat.com/">Article/Reply tx</a>\n' +
                    '⚛️ <b>1</b> CashFusion\n' +
                    '🛒 <b>1</b> PayButton tx\n' +
                    '🪂 <b>1</b> Airdrop\n' +
                    '✏️ <b>1</b> Cashtab Msg\n' +
                    '💬 <b>1</b> <a href="https://www.ecashchat.com/">eCashChat tx</a>\n' +
                    '🔓 <b>1</b> eCashChat Auth\n' +
                    '💸 <b>1</b> Paywall tx\n' +
                    '\n' +
                    '🏦 <b><i>Binance</i></b>\n' +
                    '<b>1</b> withdrawal, $0.688\n' +
                    '🏦 <b><i>CoinEx</i></b>\n' +
                    '<b>1</b> withdrawal, $15.91k',
            ],
        );
    });
    it('summarizeTxHistory summarizes a collection of txs across multiple blocks including fiat prices with no token cache info', function () {
        const mockUtcNewDayTimestampSeconds = 1728950400;
        assert.deepEqual(
            summarizeTxHistory(
                mockUtcNewDayTimestampSeconds,
                dailyTxs,
                // we can't get any token cache info
                new Map(),
                10, // show all tested agora tokens
                10, // show all tested non-agora tokens
                {
                    source: CryptoTicker.XEC,
                    quote: Fiat.USD,
                    currentPrice: 0.00003487,
                    marketCap: 689047177.8128564,
                    volume: 5957332.9687223025,
                    priceChangePercent: -0.003973642442197056,
                    priceChangeValue: -0.000000013856,
                },
                block.activeStakers,
            ),
            [
                '<b>14 Oct 2024</b>\n' +
                    '📦90,011 blocks\n' +
                    '➡️38 txs\n' +
                    `💧<i>0.00% capacity</i>\n` +
                    '\n' +
                    '📉<b>1 XEC = $0.00003487</b> <i>(-0.40%)</i>\n' +
                    'Trading volume: $5,957,333\n' +
                    'Market cap: $689,047,178\n' +
                    '\n' +
                    '<b><i>⛏️3 miners found blocks</i></b>\n' +
                    '<u>Top 3</u>\n' +
                    '1. Mining-Dutch, 1 <i>(0%)</i>\n' +
                    '2. solopool.org, 1 <i>(0%)</i>\n' +
                    '3. ViaBTC, 1 <i>(0%)</i>\n' +
                    '\n' +
                    '<b><i>💰3 stakers earned $33</i></b>\n' +
                    '<b><i>🧮 71 nodes staking <code>251,280,511,703.14</code> XEC ($8.76M)</i></b>\n' +
                    '<u>Top 3</u>\n' +
                    '1. <a href="https://explorer.e.cash/address/ecash:qzs8hq2pj4hu5j09fdr5uhha3986h2mthvfp7362nu">qzs...2nu</a>, 1 <i>(0% won, 1% expected)</i>\n' +
                    '2. <a href="https://explorer.e.cash/address/ecash:qr42c8c04tqndscfrdnl0rzterg0qdaegyjzt8egyg">qr4...gyg</a>, 1 <i>(0% won, 9% expected)</i>\n' +
                    '3. <a href="https://explorer.e.cash/address/ecash:qqvhatumna957qu0je78dnc9pc7c7hu89crkq6k0cd">qqv...0cd</a>, 1 <i>(0%)</i>\n' +
                    '\n' +
                    '<a href="https://cashtab.com/">Cashtab</a>\n' +
                    '🎁 <b>1</b> new user received <b>42 XEC</b>\n' +
                    '🎟 <b>1</b> <a href="https://cashtab.com/#/token/aed861a31b96934b88c0252ede135cb9700d7649f69191235087a3030e553cb1">CACHET</a> reward\n' +
                    '\n' +
                    '🏛🪙 <b><i>7 Agora token txs from 4 tokens</i></b>\n' +
                    '🔊 <b><i>$0.004</i></b>\n' +
                    '💰Buy, 🏷List, ❌Cancel\n' +
                    '🗻<a href="https://cashtab.com/#/token/116e5bd33747cd23377fa220e7dc4812b6996d0cfe4776fc9c0cf8bf4cce933f">116...33f</a>: 💰x2 ($0.004)🏷❌\n' +
                    '<a href="https://cashtab.com/#/token/aed861a31b96934b88c0252ede135cb9700d7649f69191235087a3030e553cb1">aed...cb1</a>: 💰 ($0.0003)\n' +
                    '<a href="https://cashtab.com/#/token/20a0b9337a78603c6681ed2bc541593375535dcd9979196620ce71f233f2f6f8">20a...6f8</a>: ❌\n' +
                    '<a href="https://cashtab.com/#/token/01d63c4f4cb496829a6743f7b1805d086ea3877a1dd34b3f92ffba2c9c99f896">01d...896</a>: 🏷\n' +
                    '\n🏛🖼 <b><i>3 Agora NFT txs from 2 NFTs in 2 collections</i></b>\n' +
                    '🔊 <b><i>$0.465</i></b>\n' +
                    '<a href="https://cashtab.com/#/token/78efa5177e99bf05b48948ac7e23e6cc2255764e52ccf7092afb979a766dee2c">78e...e2c</a>: 💰 ($0.465)\n' +
                    '<a href="https://cashtab.com/#/token/0fb781a98fffb980b1c9c609f62b29783c348e74aa7ea3908dcf7f46388ab316">0fb...316</a>: 🏷❌\n' +
                    '\n' +
                    '🪙 <b><i>16 token txs from 4 tokens</i></b>\n' +
                    '<a href="https://cashtab.com/#/token/04009a8be347f21a1122964c3226b99c36a9bd755c5a450a53848471a2466103">040...103</a>: 🧪➡️🔥🔨\n' +
                    '🗻<a href="https://cashtab.com/#/token/116e5bd33747cd23377fa220e7dc4812b6996d0cfe4776fc9c0cf8bf4cce933f">116...33f</a>: 🧪🔥🔨\n' +
                    '🗻<a href="https://cashtab.com/#/token/cdcdcdcdcdc9dda4c92bb1145aa84945c024346ea66fd4b699e344e45df2e145">cdc...145</a>: ➡️\n' +
                    '<a href="https://cashtab.com/#/token/20a0b9337a78603c6681ed2bc541593375535dcd9979196620ce71f233f2f6f8">20a...6f8</a>: ➡️\n' +
                    '\n' +
                    '🖼 <b><i>2 NFT txs from 2 NFTs in 2 collections</i></b>\n' +
                    '<a href="https://cashtab.com/#/token/8fd3f14abd2b176a1d4bd5136542cd2a7ba3df0e11947dd19326c9d1cd81ae09">8fd...e09</a>: 🧪\n' +
                    '<a href="https://cashtab.com/#/token/78efa5177e99bf05b48948ac7e23e6cc2255764e52ccf7092afb979a766dee2c">78e...e2c</a>: ➡️\n' +
                    '\n' +
                    '🖼 <b><i>1 NFT mint</i></b>\n' +
                    '🔨 <b><i>2 new variable-supply tokens</i></b>\n' +
                    '🧩 <b><i>1 Mint Vault tx</i></b>\n' +
                    '\n' +
                    '📱 <b><i>8 app txs</i></b>\n' +
                    '🖋 <b>1</b> <a href="https://www.ecashchat.com/">Article/Reply tx</a>\n' +
                    '⚛️ <b>1</b> CashFusion\n' +
                    '🛒 <b>1</b> PayButton tx\n' +
                    '🪂 <b>1</b> Airdrop\n' +
                    '✏️ <b>1</b> Cashtab Msg\n' +
                    '💬 <b>1</b> <a href="https://www.ecashchat.com/">eCashChat tx</a>\n' +
                    '🔓 <b>1</b> eCashChat Auth\n' +
                    '💸 <b>1</b> Paywall tx\n' +
                    '\n' +
                    '🏦 <b><i>Binance</i></b>\n' +
                    '<b>1</b> withdrawal, $0.688\n' +
                    '🏦 <b><i>CoinEx</i></b>\n' +
                    '<b>1</b> withdrawal, $15.91k',
            ],
        );
    });
    it('summarizeTxHistory summarizes a collection of txs across multiple blocks without fiat price or staker info', function () {
        const mockUtcNewDayTimestampSeconds = 1728950400;
        assert.deepEqual(
            summarizeTxHistory(
                mockUtcNewDayTimestampSeconds,
                dailyTxs,
                tokenInfoMap,
                10, // show all tested agora tokens
                10, // show all tested non-agora tokens
                null,
            ),
            [
                '<b>14 Oct 2024</b>\n' +
                    '📦90,011 blocks\n' +
                    '➡️38 txs\n' +
                    `💧<i>0.00% capacity</i>\n` +
                    '\n' +
                    '<b><i>⛏️3 miners found blocks</i></b>\n' +
                    '<u>Top 3</u>\n' +
                    '1. Mining-Dutch, 1 <i>(0%)</i>\n' +
                    '2. solopool.org, 1 <i>(0%)</i>\n' +
                    '3. ViaBTC, 1 <i>(0%)</i>\n' +
                    '\n' +
                    '<b><i>💰3 stakers earned 938k XEC</i></b>\n' +
                    '<u>Top 3</u>\n' +
                    '1. <a href="https://explorer.e.cash/address/ecash:qzs8hq2pj4hu5j09fdr5uhha3986h2mthvfp7362nu">qzs...2nu</a>, 1 <i>(0%)</i>\n' +
                    '2. <a href="https://explorer.e.cash/address/ecash:qr42c8c04tqndscfrdnl0rzterg0qdaegyjzt8egyg">qr4...gyg</a>, 1 <i>(0%)</i>\n' +
                    '3. <a href="https://explorer.e.cash/address/ecash:qqvhatumna957qu0je78dnc9pc7c7hu89crkq6k0cd">qqv...0cd</a>, 1 <i>(0%)</i>\n' +
                    '\n' +
                    '<a href="https://cashtab.com/">Cashtab</a>\n' +
                    '🎁 <b>1</b> new user received <b>42 XEC</b>\n' +
                    '🎟 <b>1</b> <a href="https://cashtab.com/#/token/aed861a31b96934b88c0252ede135cb9700d7649f69191235087a3030e553cb1">CACHET</a> reward\n' +
                    '\n' +
                    '🏛🪙 <b><i>7 Agora token txs from 4 tokens</i></b>\n' +
                    '🔊 <b><i>120 XEC</i></b>\n' +
                    '💰Buy, 🏷List, ❌Cancel\n' +
                    '🗻<a href="https://cashtab.com/#/token/116e5bd33747cd23377fa220e7dc4812b6996d0cfe4776fc9c0cf8bf4cce933f">Tiberium</a> (TB): 💰x2 (110 XEC)🏷❌\n' +
                    '<a href="https://cashtab.com/#/token/aed861a31b96934b88c0252ede135cb9700d7649f69191235087a3030e553cb1">Cachet</a> (CACHET): 💰 (10 XEC)\n' +
                    '<a href="https://cashtab.com/#/token/20a0b9337a78603c6681ed2bc541593375535dcd9979196620ce71f233f2f6f8">Vespene Gas</a> (VSP): ❌\n' +
                    '<a href="https://cashtab.com/#/token/01d63c4f4cb496829a6743f7b1805d086ea3877a1dd34b3f92ffba2c9c99f896">Bull</a> (BULL): 🏷\n' +
                    '\n🏛🖼 <b><i>3 Agora NFT txs from 2 NFTs in 2 collections</i></b>\n' +
                    '🔊 <b><i>13k XEC</i></b>\n' +
                    '<a href="https://cashtab.com/#/token/78efa5177e99bf05b48948ac7e23e6cc2255764e52ccf7092afb979a766dee2c">xolosArmyPOP</a> (RMZPOP): 💰 (13k XEC)\n' +
                    '<a href="https://cashtab.com/#/token/0fb781a98fffb980b1c9c609f62b29783c348e74aa7ea3908dcf7f46388ab316">Flags</a> (FLAGS): 🏷❌\n' +
                    '\n' +
                    '🪙 <b><i>16 token txs from 4 tokens</i></b>\n' +
                    '<a href="https://cashtab.com/#/token/04009a8be347f21a1122964c3226b99c36a9bd755c5a450a53848471a2466103">Perpetua</a> (PRP): 🧪➡️🔥🔨\n' +
                    '🗻<a href="https://cashtab.com/#/token/116e5bd33747cd23377fa220e7dc4812b6996d0cfe4776fc9c0cf8bf4cce933f">Tiberium</a> (TB): 🧪🔥🔨\n' +
                    '🗻<a href="https://cashtab.com/#/token/cdcdcdcdcdc9dda4c92bb1145aa84945c024346ea66fd4b699e344e45df2e145">Credo In Unum Deo</a> (CRD): ➡️\n' +
                    '<a href="https://cashtab.com/#/token/20a0b9337a78603c6681ed2bc541593375535dcd9979196620ce71f233f2f6f8">Vespene Gas</a> (VSP): ➡️\n' +
                    '\n' +
                    '🖼 <b><i>2 NFT txs from 2 NFTs in 2 collections</i></b>\n' +
                    '<a href="https://cashtab.com/#/token/8fd3f14abd2b176a1d4bd5136542cd2a7ba3df0e11947dd19326c9d1cd81ae09">Xoloitzcuintli NFT Cigar Collection.</a> (RMZsmoke): 🧪\n' +
                    '<a href="https://cashtab.com/#/token/78efa5177e99bf05b48948ac7e23e6cc2255764e52ccf7092afb979a766dee2c">xolosArmyPOP</a> (RMZPOP): ➡️\n' +
                    '\n' +
                    '🖼 <b><i>1 NFT mint</i></b>\n' +
                    '🔨 <b><i>2 new variable-supply tokens</i></b>\n' +
                    '🧩 <b><i>1 Mint Vault tx</i></b>\n' +
                    '\n' +
                    '📱 <b><i>8 app txs</i></b>\n' +
                    '🖋 <b>1</b> <a href="https://www.ecashchat.com/">Article/Reply tx</a>\n' +
                    '⚛️ <b>1</b> CashFusion\n' +
                    '🛒 <b>1</b> PayButton tx\n' +
                    '🪂 <b>1</b> Airdrop\n' +
                    '✏️ <b>1</b> Cashtab Msg\n' +
                    '💬 <b>1</b> <a href="https://www.ecashchat.com/">eCashChat tx</a>\n' +
                    '🔓 <b>1</b> eCashChat Auth\n' +
                    '💸 <b>1</b> Paywall tx\n' +
                    '\n' +
                    '🏦 <b><i>Binance</i></b>\n' +
                    '<b>1</b> withdrawal, 20k XEC\n' +
                    '🏦 <b><i>CoinEx</i></b>\n' +
                    '<b>1</b> withdrawal, 456M XEC',
            ],
        );
    });
    it('summarizeTxHistory escapes HTML in token names and tickers', function () {
        const mockUtcNewDayTimestampSeconds = 1728950400;
        const tiberiumId =
            '116e5bd33747cd23377fa220e7dc4812b6996d0cfe4776fc9c0cf8bf4cce933f';
        const hostileTokenInfoMap = new Map(tokenInfoMap);
        const existing = hostileTokenInfoMap.get(tiberiumId)!;
        hostileTokenInfoMap.set(tiberiumId, {
            ...existing,
            tokenName: '</a><a href="https://evil.example">phish',
            tokenTicker: '<b>TB</b>',
        });
        const text = summarizeTxHistory(
            mockUtcNewDayTimestampSeconds,
            dailyTxs,
            hostileTokenInfoMap,
            10,
            10,
            {
                source: CryptoTicker.XEC,
                quote: Fiat.USD,
                currentPrice: 0.00003487,
                marketCap: 689047177.8128564,
                volume: 5957332.9687223025,
                priceChangePercent: -0.003973642442197056,
                priceChangeValue: -0.000000013856,
            },
            block.activeStakers,
        ).join('\n');
        assert.ok(
            text.includes(
                '&lt;/a&gt;&lt;a href="https://evil.example"&gt;phish',
            ),
        );
        assert.ok(text.includes('(&lt;b&gt;TB&lt;/b&gt;)'));
        assert.ok(!text.includes('<b>TB</b>'));
        assert.ok(!text.includes('</a><a href="https://evil.example">'));
    });
    it('summarizeTxHistory ignores unconfirmed txs', function () {
        const mockUtcNewDayTimestampSeconds = 1728950400;
        const unconfirmedTx = {
            ...dailyTxs[0],
            txid: 'unconfirmed'.padEnd(64, '0'),
            block: undefined,
        };
        const withUnconfirmed = [unconfirmedTx, ...dailyTxs];
        assert.deepEqual(
            summarizeTxHistory(
                mockUtcNewDayTimestampSeconds,
                withUnconfirmed,
                tokenInfoMap,
                10,
                10,
                null,
            ),
            summarizeTxHistory(
                mockUtcNewDayTimestampSeconds,
                dailyTxs,
                tokenInfoMap,
                10,
                10,
                null,
            ),
        );
    });
    it('summarizeTxHistory sorts app txs most to least including Blitzchips', function () {
        const mockUtcNewDayTimestampSeconds = 1728950400;
        const senderScript = '76a914' + '11'.repeat(20) + '88ac';
        const recipientScript = '76a914' + '22'.repeat(20) + '88ac';
        const makeLokadTx = (
            txidSuffix: string,
            lokadOpReturn: string,
            height: number,
        ): Tx => ({
            txid: txidSuffix.padStart(64, '0'),
            version: 2,
            inputs: [
                {
                    prevOut: {
                        txid: '00'.repeat(32),
                        outIdx: 0,
                    },
                    inputScript: '00',
                    sats: 10000n,
                    sequenceNo: 4294967295,
                    outputScript: senderScript,
                },
            ],
            outputs: [
                {
                    sats: 0n,
                    outputScript: lokadOpReturn,
                },
                {
                    sats: 546n,
                    outputScript: recipientScript,
                },
            ],
            lockTime: 0,
            timeFirstSeen: 0,
            size: 200,
            isCoinbase: false,
            isFinal: true,
            tokenEntries: [],
            tokenFailedParsings: [],
            tokenStatus: 'TOKEN_STATUS_NON_TOKEN',
            block: {
                height,
                hash: '00'.repeat(32),
                timestamp: 1728950400,
            },
        });
        const makeBlitzchipsTx = (txidSuffix: string, height: number): Tx => ({
            txid: txidSuffix.padStart(64, '0'),
            version: 2,
            inputs: [
                {
                    prevOut: {
                        txid: '00'.repeat(32),
                        outIdx: 0,
                    },
                    inputScript: '00',
                    sats: 10000n,
                    sequenceNo: 4294967295,
                    outputScript: senderScript,
                },
            ],
            outputs: [
                {
                    sats: 546n,
                    outputScript: BLITZCHIPS_OUTPUTSCRIPT,
                },
            ],
            lockTime: 0,
            timeFirstSeen: 0,
            size: 200,
            isCoinbase: false,
            isFinal: true,
            tokenEntries: [],
            tokenFailedParsings: [],
            tokenStatus: 'TOKEN_STATUS_NON_TOKEN',
            block: {
                height,
                hash: '00'.repeat(32),
                timestamp: 1728950400,
            },
        });
        // 3 PayButton, 2 Blitzchips, 1 CashFusion — order must be most → least
        const txs: Tx[] = [
            dailyTxs[0], // coinbase for miner/staker section
            makeLokadTx('a1', '6a045041590000000863a9892c7792fbfd', 867294),
            makeLokadTx('a2', '6a045041590000000863a9892c7792fbfd', 867295),
            makeLokadTx('a3', '6a045041590000000863a9892c7792fbfd', 867296),
            makeBlitzchipsTx('b1', 867297),
            makeBlitzchipsTx('b2', 867298),
            makeLokadTx(
                'c1',
                '6a0446555a0020194246d7e7a3e1c8b88559ee210b390ceb8b9ab82f860d9c9d6f9daa01f6c82f',
                867299,
            ),
        ];
        const msgs = summarizeTxHistory(
            mockUtcNewDayTimestampSeconds,
            txs,
            new Map(),
            10,
            10,
            null,
        );
        const text = msgs.join('\n');
        const payButtonIdx = text.indexOf('🛒 <b>3</b> PayButton txs');
        const blitzIdx = text.indexOf(
            '🎲 <b>2</b> <a href="https://blitzchips.com">Blitzchips</a> txs',
        );
        const fusionIdx = text.indexOf('⚛️ <b>1</b> CashFusion');
        assert.notStrictEqual(payButtonIdx, -1);
        assert.notStrictEqual(blitzIdx, -1);
        assert.notStrictEqual(fusionIdx, -1);
        assert.ok(payButtonIdx < blitzIdx);
        assert.ok(blitzIdx < fusionIdx);
    });
    it('summarizeTxHistory counts XecVibe txs (not Unknown)', function () {
        const mockUtcNewDayTimestampSeconds = 1728950400;
        const senderScript = '76a914' + '11'.repeat(20) + '88ac';
        const recipientScript = '76a914' + '22'.repeat(20) + '88ac';
        // OP_RETURN XECV + memo "hello" (05 68656c6c6f)
        const xecvOpReturn = '6a04584543560568656c6c6f';
        const makeXecvTx = (txidSuffix: string, height: number): Tx => ({
            txid: txidSuffix.padStart(64, '0'),
            version: 2,
            inputs: [
                {
                    prevOut: {
                        txid: '00'.repeat(32),
                        outIdx: 0,
                    },
                    inputScript: '00',
                    sats: 10000n,
                    sequenceNo: 4294967295,
                    outputScript: senderScript,
                },
            ],
            outputs: [
                {
                    sats: 0n,
                    outputScript: xecvOpReturn,
                },
                {
                    sats: 546n,
                    outputScript: recipientScript,
                },
            ],
            lockTime: 0,
            timeFirstSeen: 0,
            size: 200,
            isCoinbase: false,
            isFinal: true,
            tokenEntries: [],
            tokenFailedParsings: [],
            tokenStatus: 'TOKEN_STATUS_NON_TOKEN',
            block: {
                height,
                hash: '00'.repeat(32),
                timestamp: 1728950400,
            },
        });
        const txs: Tx[] = [
            dailyTxs[0],
            makeXecvTx('xv1', 867294),
            makeXecvTx('xv2', 867295),
            makeXecvTx('xv3', 867296),
        ];
        const msgs = summarizeTxHistory(
            mockUtcNewDayTimestampSeconds,
            txs,
            new Map(),
            10,
            10,
            null,
        );
        const text = msgs.join('\n');
        assert.match(
            text,
            /✨ <b>3<\/b> <a href="https:\/\/xecvibe\.com\/">XecVibe txs<\/a>/,
        );
        assert.doesNotMatch(text, /Unknown app/);
        assert.doesNotMatch(text, /hello/);
    });
});
