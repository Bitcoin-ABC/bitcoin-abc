// Copyright (c) 2023 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

import config from '../config';
import opReturn, {
    APP_TX_INDIVIDUAL_DISPLAY_LIMIT,
} from '../constants/op_return';
import {
    fromHex,
    toHex,
    consume,
    consumeNextPush,
    swapEndianness,
    Script,
    OP_0,
    parseEmppScript,
} from 'ecash-lib';
import knownMinersJson, { KnownMiners, MinerInfo } from '../constants/miners';
import cachedTokenInfoMap from '../constants/tokens';
import {
    jsonReviver,
    bigNumberAmountToLocaleString,
    FetchedPrice,
    toXec,
} from '../src/utils';
import {
    encodeCashAddress,
    encodeOutputScript,
    getTypeAndHashFromOutputScript,
} from 'ecashaddrjs';
import BigNumber from 'bignumber.js';
import {
    TOKEN_SERVER_OUTPUTSCRIPT,
    BINANCE_OUTPUTSCRIPT,
    COINEX_OUTPUTSCRIPT,
} from '../constants/senders';
import {
    BLITZCHIPS_OUTPUTSCRIPT,
    EVERYDAYJACKPOT_OUTPUTSCRIPT,
} from '../constants/games';
import {
    prepareStringForTelegramHTML,
    prepareUrlForTelegramHref,
    splitOverflowTgMsg,
} from './telegram';
import { OutputscriptInfo } from './chronik';
import {
    satsToFormattedValue,
    returnAddressPreview,
    containsOnlyPrintableAscii,
    safeEncodeOutputScript,
} from './utils';
import { CoinDanceStaker } from './events';
import lokadMap from '../constants/lokad';
import { scriptOps } from 'ecash-agora';
import { parseAgoraTx, AgoraAction } from './agora';
import {
    ChronikClient,
    CoinbaseData,
    Tx,
    TxOutput,
    GenesisInfo,
    SlpTokenType_Type,
    AlpTokenType_Type,
} from 'chronik-client';
import { MemoryCache } from 'cache-manager';
import { CryptoTicker, Fiat, formatPrice, Statistics } from 'ecash-price';

const miners: KnownMiners = JSON.parse(
    JSON.stringify(knownMinersJson),
    jsonReviver,
);

// Constants for SLP 1 token types as returned by chronik-client
const SLP_1_PROTOCOL_NUMBER = 1;
const SLP_1_NFT_COLLECTION_PROTOCOL_NUMBER = 129;
const SLP_1_NFT_PROTOCOL_NUMBER = 65;

// Miner fund output script
export const IFP_OUTPUTSCRIPT =
    'a914d37c4c809fe9840e7bfa77b86bd47163f6fb6c6087';

interface HeraldStaker {
    staker: string;
    reward: bigint;
}
interface HeraldOpReturnInfo {
    app: string;
    msg: string;
    stackArray?: string[];
    tokenId?: string | false;
}
interface TokenSendInfo {
    tokenId: string;
    parsedTokenType: string;
    txType: string;
    tokenChangeOutputs?: Map<string, BigNumber>;
    tokenReceivingOutputs?: Map<string, BigNumber>;
    tokenSendingOutputScripts?: Set<string>;
}
interface HeraldAgoraInfo {
    tokenId: string;
    action: AgoraAction;
    atoms: bigint;
    price?: bigint;
}
interface HeraldParsedTx {
    txid: string;
    genesisInfo: false | { tokenId: string };
    opReturnInfo: false | HeraldOpReturnInfo;
    txFee: number;
    xecSendingOutputScripts: Set<string>;
    xecReceivingOutputs: Map<string, bigint>;
    totalSatsSent: bigint;
    tokenSendInfo: false | TokenSendInfo;
    agoraInfo: false | HeraldAgoraInfo;
    tokenBurnInfo:
        | false
        | {
              tokenId: string;
              actualBurnAtoms: bigint;
          };
}
export interface HeraldParsedBlock {
    hash: string;
    height: number;
    miner: string;
    staker: HeraldStaker | false;
    numTxs: number;
    parsedTxs: HeraldParsedTx[];
    tokenIds: Set<string>;
    outputScripts: Set<string>;
}

enum TrackedTokenAction {
    Genesis = 'genesis',
    Send = 'send',
    Mint = 'mint',
    Burn = 'burn',
    Buy = 'buy',
    List = 'list',
    AdPrep = 'adPrep',
    Cancel = 'cancel',
}
interface TokenAction {
    count: number;
}
interface AgoraBuyActionStats extends TokenAction {
    volume: bigint;
}
interface TokenActions {
    actionCount: number;
    send?: TokenAction;
    mint?: TokenAction;
    burn?: TokenAction;
    adPrep?: TokenAction;
    buy?: AgoraBuyActionStats;
    list?: TokenAction;
    cancel?: TokenAction;
    genesis?:
        | TokenAction
        | { hasBaton: boolean; atoms: bigint; count?: number };
}

export const STAKING_ACTIVATION_HEIGHT = 818670;
const STAKING_REWARDS_PERCENT = 10n;

export const getStakerFromCoinbaseTx = (
    blockHeight: number,
    coinbaseOutputs: TxOutput[],
): HeraldStaker | false => {
    if (blockHeight < STAKING_ACTIVATION_HEIGHT) {
        // Do not parse for staking rwds if they are not expected to exist
        return false;
    }

    const totalCoinbaseSats = coinbaseOutputs
        .map(output => output.sats)
        .reduce((prev, curr) => prev + curr, 0n);
    for (const output of coinbaseOutputs) {
        const thisValue = output.sats;
        const minStakerValue =
            (totalCoinbaseSats * STAKING_REWARDS_PERCENT) / 100n;
        // In practice, the staking reward will almost always be the one that is exactly 10% of totalCoinbaseSats
        // Use a STAKER_PERCENT_PADDING range to exclude miner and ifp outputs
        const STAKER_PERCENT_PADDING = 1n;
        const assumedMaxStakerValue =
            (totalCoinbaseSats *
                (STAKING_REWARDS_PERCENT + STAKER_PERCENT_PADDING)) /
            100n;
        if (thisValue >= minStakerValue && thisValue <= assumedMaxStakerValue) {
            return {
                // Return the script, there is no guarantee that we can use
                // an address to display this.
                staker: output.outputScript,
                reward: thisValue,
            };
        }
    }
    // If you don't find a staker, don't add it in msg. Can troubleshoot if see this in the app.
    // This can happen if a miner overpays rwds, underpays miner rwds
    return false;
};

export const getMinerOutputScript = (
    blockHeight: number,
    coinbaseOutputs: TxOutput[],
): string => {
    let hasStakingRwd = true;
    if (blockHeight < STAKING_ACTIVATION_HEIGHT) {
        // Do not parse for staking rwds if they are not expected to exist
        hasStakingRwd = false;
    }

    const totalCoinbaseSats = coinbaseOutputs
        .map(output => output.sats)
        .reduce((prev, curr) => prev + curr, 0n);

    let bestGuess;

    // Test each outputScript for the miner
    for (const output of coinbaseOutputs) {
        if (output.outputScript === IFP_OUTPUTSCRIPT) {
            // We know the IFP output is not the miner
            continue;
        }
        // Everything but the IFP_OUTPUTSCRIPT is a bestguess
        bestGuess = output.outputScript;

        if (hasStakingRwd) {
            // Check for staking reward output if we know there will be one
            const thisValue = output.sats;
            const minStakerValue =
                (totalCoinbaseSats * STAKING_REWARDS_PERCENT) / 100n;

            // In practice, the staking reward will almost always be the one that is exactly 10% of totalCoinbaseSats
            // Use a STAKER_PERCENT_PADDING range to exclude miner and ifp outputs
            const STAKER_PERCENT_PADDING = 1n;
            const assumedMaxStakerValue =
                (totalCoinbaseSats *
                    (STAKING_REWARDS_PERCENT + STAKER_PERCENT_PADDING)) /
                100n;
            if (
                thisValue >= minStakerValue &&
                thisValue <= assumedMaxStakerValue
            ) {
                // Very likely this is a staking reward and not a miner output
                continue;
            }
        }

        // If it is not the IFP or the staker, it is (probably) the miner
        // Note we may have more than one miner output
        // This function picks the first non-IFP non-staker as "the" miner
        return output.outputScript;
    }

    // If for some reason we fail to parse, return the last addr we check that was not the IFP
    // NB bestGuess will always be defined unless a coinbase tx only sends outputs to the IFP address
    return bestGuess!;
};

export const getMinerFromCoinbaseTx = (
    coinbaseScriptsig: string,
    coinbaseOutputs: TxOutput[],
    knownMiners: KnownMiners,
    blockHeight: number,
): string => {
    // When you find the miner, minerInfo will come from knownMiners
    let minerInfo: boolean | MinerInfo = false;

    // First, check outputScripts for a known miner
    for (let i = 0; i < coinbaseOutputs.length; i += 1) {
        const thisOutputScript = coinbaseOutputs[i].outputScript;
        const knownMinerInfo = knownMiners.get(thisOutputScript);
        if (typeof knownMinerInfo !== 'undefined') {
            minerInfo = knownMinerInfo;
            break;
        }
    }

    if (!minerInfo) {
        // If you still haven't found minerInfo, test by known pattern of coinbase script
        // Possibly a known miner is using a new address
        knownMiners.forEach(knownMinerInfo => {
            const { coinbaseHexFragment } = knownMinerInfo;
            if (
                coinbaseHexFragment !== undefined &&
                coinbaseScriptsig.includes(coinbaseHexFragment)
            ) {
                minerInfo = knownMinerInfo;
            }
        });
    }

    if (!minerInfo) {
        // We're still unable to identify the miner, so resort to
        // indentifying by the last chars of the payout address.
        try {
            const minerAddress = getMinerOutputScript(
                blockHeight,
                coinbaseOutputs,
            );
            return `unknown, ...${encodeOutputScript(minerAddress).slice(-4)}`;
        } catch (err) {
            console.error(`Error determining miner address`, err);
            // Give up
            return 'unknown';
        }
    }

    // If you have found the miner, parse coinbase hex for additional info
    switch (minerInfo.miner) {
        // This is available for ViaBTC and CK Pool
        // Use a switch statement to easily support adding future miners
        case 'ViaBTC':
        // Intentional fall-through so ViaBTC and CKPool have same parsing
        // es-lint ignore no-fallthrough
        case 'CK Pool': {
            if (minerInfo.coinbaseHexFragment === undefined) {
                return minerInfo.miner;
            }

            /* For ViaBTC, the interesting info is between '/' characters
             * i.e. /Mined by 260786/
             * In ascii, these are encoded with '2f'
             */
            const infoHexParts = coinbaseScriptsig.split('2f');

            // Because the characters before and after the info we are looking for could also
            // contain '2f', we need to find the right part

            // The right part is the one that comes immediately after coinbaseHexFragment
            let infoAscii = '';
            for (let i = 0; i < infoHexParts.length; i += 1) {
                if (infoHexParts[i].includes(minerInfo.coinbaseHexFragment)) {
                    // We want the next one, if it exists
                    if (i + 1 < infoHexParts.length) {
                        infoAscii = Buffer.from(
                            infoHexParts[i + 1],
                            'hex',
                        ).toString('ascii');
                    }
                    break;
                }
            }

            if (infoAscii === 'mined by IceBerg') {
                // CK Pool, mined by IceBerg
                // If this is IceBerg, identify uniquely
                // Iceberg is probably a solo miner using CK Pool software
                return `IceBerg`;
            }

            if (infoAscii === 'mined by iceberg') {
                // If the miner self identifies as iceberg, go with it
                return `iceberg`;
            }

            // Return your improved 'miner' info
            // ViaBTC, Mined by 260786
            if (infoAscii.length === 0) {
                // If you did not find anything interesting, just return the miner
                return minerInfo.miner;
            }
            return `${minerInfo.miner}, ${infoAscii}`;
        }
        default: {
            // Unless the miner has specific parsing rules defined above, no additional info is available
            return minerInfo.miner;
        }
    }
};

/**
 * Stub method to parse slp two empps
 * @param {string} slpTwoPush a string of hex characters in an empp tx representing an slp2 push
 * @returns {string} For now, just the section type, if token type is correct
 */
export const parseSlpTwo = (slpTwoPush: string): string => {
    // Parse an empp push hex string with the SLP protocol identifier removed per SLP v2 spec
    // https://ecashbuilders.notion.site/SLPv2-a862a4130877448387373b9e6a93dd97

    let msg = '';

    // Create a stack to use ecash-script consume function
    // Note: slp2 parsing is not standard op_return parsing, varchar bytes just use a one-byte push
    // So, you can use the 'consume' function of ecash-script, but not consumeNextPush
    const stack = { remainingHex: slpTwoPush };

    // 1.3: Read token type
    // For now, this can only be 00. If not 00, unknown
    const tokenType = consume(stack, 1);

    if (tokenType !== '00') {
        msg += 'Unknown token type|';
    }

    // 1.4: Read section type
    // These are custom varchar per slp2 spec
    // <varchar byte hex> <section type>
    const sectionBytes = parseInt(consume(stack, 1), 16);
    // Note: these are encoded with push data, so you can use ecash-script

    const sectionType = Buffer.from(
        consume(stack, sectionBytes),
        'hex',
    ).toString('utf8');
    // Attacker-controlled OP_RETURN bytes; escape before Telegram HTML.
    msg += prepareStringForTelegramHTML(sectionType);

    // Parsing differs depending on section type
    // Note that SEND and MINT have same parsing

    const TOKEN_ID_BYTES = 32;
    switch (sectionType) {
        case 'SEND':
        case 'MINT': {
            // Next up is tokenId
            const tokenId = swapEndianness(consume(stack, TOKEN_ID_BYTES));

            const cachedTokenInfo = cachedTokenInfoMap.get(tokenId);

            msg += `|<a href="${config.blockExplorer}/tx/${tokenId}">${
                typeof cachedTokenInfo === 'undefined'
                    ? `${tokenId.slice(0, 3)}...${tokenId.slice(-3)}`
                    : prepareStringForTelegramHTML(cachedTokenInfo.tokenTicker)
            }</a>`;

            const numOutputs = parseInt(consume(stack, 1), 16);
            // Iterate over number of outputs to get total amount sent
            // Note: this should be handled with an indexer, as we are not parsing for validity here
            // However, it's still useful information for the herald
            let totalAmountSent = 0;
            for (let i = 0; i < numOutputs; i += 1) {
                totalAmountSent += parseInt(swapEndianness(consume(stack, 6)));
            }
            msg +=
                typeof cachedTokenInfo === 'undefined'
                    ? ''
                    : `|${bigNumberAmountToLocaleString(
                          totalAmountSent.toString(),
                          cachedTokenInfo.decimals,
                      )}`;
            break;
        }

        case 'GENESIS': {
            // TODO
            // Have not seen one of these in the wild yet
            break;
        }

        case 'BURN': {
            // TODO
            // Have seen some in the wild but not in spec
            break;
        }
    }
    // The rest of the parsing rules get quite complicated and should be handled in a dedicated library
    // or indexer
    return msg;
};

/**
 * Parse an empp stack for a simplified slp v2 description
 * TODO expand for parsing other types of empp txs as specs or examples are known
 * @param {array} emppStackArray an array containing a hex string for every push of this memo OP_RETURN outputScript
 * @returns {object} {app, msg} used to compose a useful telegram msg describing the transaction
 */
export const parseMultipushStack = (
    emppStackArray: string[],
): HeraldOpReturnInfo => {
    // Note that an empp push may not necessarily include traditionally parsed pushes
    // i.e. consumeNextPush({remainingHex:<emppPush>}) may throw an error
    // For example, SLPv2 txs do not include a push for their prefix

    // So, parsing empp txs will require specific rules depending on the type of tx
    const msgs = [];

    // Start at i=1 because emppStackArray[0] is OP_RESERVED
    for (let i = 1; i < emppStackArray.length; i += 1) {
        const pushPrefix = emppStackArray[i].slice(0, 8);
        if (pushPrefix === opReturn.knownApps.slp2.prefix) {
            // Parse string for slp v2
            const thisMsg = parseSlpTwo(emppStackArray[i].slice(8));
            msgs.push(`${opReturn.knownApps.slp2.app}:${thisMsg}`);
        } else {
            const lokadInfo = lokadMap.get(pushPrefix);
            if (lokadInfo?.blockMsg && lokadInfo?.batchUnder === 'Blitzchips') {
                msgs.push(`${lokadInfo.batchUnder}: ${lokadInfo.blockMsg}`);
            } else {
                // Since we don't know any spec or parsing rules for other types of EMPP pushes,
                // Just add an ASCII decode of the whole thing if you see one
                msgs.push(
                    `${'Unknown App:'}${prepareStringForTelegramHTML(
                        Buffer.from(emppStackArray[i], 'hex').toString('ascii'),
                    )}`,
                );
            }
        }
        // Do not parse any other empp (haven't seen any in the wild, no existing specs to follow)
    }
    return { app: 'EMPP', msg: msgs.length > 0 ? msgs.join('|') : '' };
};

/**
 * Render memo OP_RETURN pushes as escaped text when structured parsing fails.
 * @param stackArray memo pushes including the 2-byte protocol/action prefix
 */
const memoFallbackMsg = (stackArray: string[]): string => {
    const actionCode = stackArray[0]?.slice(-2);
    let msg = '';
    if (
        typeof actionCode === 'string' &&
        Object.keys(opReturn.memo).includes(actionCode)
    ) {
        msg += `${opReturn.memo[actionCode]}|`;
    }
    const payload = stackArray
        .slice(1)
        .map(push => Buffer.from(push, 'hex').toString('utf8'))
        .join('|');
    msg += prepareStringForTelegramHTML(payload || '[invalid memo]');
    if (msg.includes('BCH')) {
        return '[check memo.cash for msg]';
    }
    return msg;
};

/**
 * Parse a stackArray according to OP_RETURN rules to convert to a useful tg msg
 * @param stackArray an array containing a hex string for every push of this memo OP_RETURN outputScript
 * @returns A useful string to describe this tx in a telegram msg
 */
export const parseMemoOutputScript = (
    stackArray: string[],
): HeraldOpReturnInfo => {
    const app = opReturn.memo.app;
    try {
        let msg = '';

        // Get the action code from stackArray[0]
        // For memo txs, this will be the last 2 characters of this initial push
        const actionCode = stackArray[0].slice(-2);

        if (Object.keys(opReturn.memo).includes(actionCode)) {
            // If you parse for this action code, include its description in the tg msg
            msg += opReturn.memo[actionCode];
            // Include a formatting spacer in between action code and newsworthy info
            msg += '|';
        }

        switch (actionCode) {
            case '01': // Set name <name> (1-217 bytes)
            case '02': // Post memo <message> (1-217 bytes)
            case '05': // Set profile text <text> (1-217 bytes)
            case '0d': // Topic Follow <topic_name> (1-214 bytes)
            case '0e': // Topic Unfollow <topic_name> (1-214 bytes)
                // Action codes with only 1 push after the protocol identifier
                // that is utf8 encoded

                // Include decoded utf8 msg
                // Make sure the OP_RETURN msg does not contain telegram html escape characters
                msg += prepareStringForTelegramHTML(
                    Buffer.from(stackArray[1], 'hex').toString('utf8'),
                );
                break;
            case '03':
                /**
                 * 03 - Reply to memo
                 * <tx_hash> (32 bytes)
                 * <message> (1-184 bytes)
                 */

                // The tx hash is in hex, not utf8 encoded
                // For now, we don't have much to do with this txid in a telegram bot

                // Link to the liked or reposted memo
                // Do not remove tg escape characters as you want this to parse
                msg += `<a href="${config.blockExplorer}/tx/${stackArray[1]}">memo</a>`;

                // Include a formatting spacer
                msg += '|';

                // Add the reply
                msg += prepareStringForTelegramHTML(
                    Buffer.from(stackArray[2], 'hex').toString('utf8'),
                );
                break;
            case '04':
                /**
                 * 04 - Like / tip memo <tx_hash> (32 bytes)
                 */

                // Link to the liked or reposted memo
                msg += `<a href="${config.blockExplorer}/tx/${stackArray[1]}">memo</a>`;
                break;
            case '0b': {
                // 0b - Repost memo <tx_hash> (32 bytes) <message> (0-184 bytes)

                // Link to the liked or reposted memo
                msg += `<a href="${config.blockExplorer}/tx/${stackArray[1]}">memo</a>`;

                // Include a formatting spacer
                msg += '|';

                // Add the msg
                msg += prepareStringForTelegramHTML(
                    Buffer.from(stackArray[2], 'hex').toString('utf8'),
                );

                break;
            }
            case '06':
            case '07':
            case '16':
            case '17': {
                /**
                 * Follow user - 06 <address> (20 bytes)
                 * Unfollow user - 07 <address> (20 bytes)
                 * Mute user - 16 <address> (20 bytes)
                 * Unmute user - 17 <address> (20 bytes)
                 */

                // The address is a hex-encoded hash160
                // all memo addresses are p2pkh
                const address = encodeCashAddress(
                    'ecash',
                    'p2pkh',
                    stackArray[1],
                );

                // Link to the address in the msg
                msg += `<a href="${
                    config.blockExplorer
                }/address/${address}">${returnAddressPreview(address)}</a>`;
                break;
            }
            case '0a': {
                // 01 - Set profile picture
                // <url> (1-217 bytes)

                // url is utf8 encoded stack[1]. Only link http(s) URLs;
                // anything else is escaped text so it cannot inject markup.
                const url = Buffer.from(stackArray[1], 'hex').toString('utf8');
                const href = prepareUrlForTelegramHref(url);
                msg +=
                    href === undefined
                        ? prepareStringForTelegramHTML(url)
                        : `<a href="${href}">[img]</a>`;
                break;
            }
            case '0c': {
                /**
                 * 0c - Post Topic Message
                 * <topic_name> (1-214 bytes)
                 * <message> (1-[214-len(topic_name)] bytes)
                 */

                // Add the topic
                msg += prepareStringForTelegramHTML(
                    Buffer.from(stackArray[1], 'hex').toString('utf8'),
                );

                // Add a format spacer
                msg += '|';

                // Add the topic msg
                msg += prepareStringForTelegramHTML(
                    Buffer.from(stackArray[2], 'hex').toString('utf8'),
                );
                break;
            }
            case '10': {
                /**
                 * 10 - Create Poll
                 * <poll_type> (1 byte)
                 * <option_count> (1 byte)
                 * <question> (1-209 bytes)
                 * */

                // You only need the question here
                msg += prepareStringForTelegramHTML(
                    Buffer.from(stackArray[3], 'hex').toString('utf8'),
                );

                break;
            }
            case '13': {
                /**
                 * 13 Add poll option
                 * <poll_tx_hash> (32 bytes)
                 * <option> (1-184 bytes)
                 */

                // Only parse the option for now
                msg += prepareStringForTelegramHTML(
                    Buffer.from(stackArray[2], 'hex').toString('utf8'),
                );

                break;
            }
            case '14': {
                /**
                 * 14 - Poll Vote
                 * <poll_tx_hash> (32 bytes)
                 * <comment> (0-184 bytes)
                 */

                // We just want the comment
                msg += prepareStringForTelegramHTML(
                    Buffer.from(stackArray[2], 'hex').toString('utf8'),
                );

                break;
            }
            case '20':
            case '24':
            case '26': {
                /**
                 * 20 - Link request
                 * 24 - Send money
                 * 26 - Set address alias
                 * <address_hash> (20 bytes)
                 * <message> (1-194 bytes)
                 */

                // The address is a hex-encoded hash160
                // all memo addresses are p2pkh
                const address = encodeCashAddress(
                    'ecash',
                    'p2pkh',
                    stackArray[1],
                );

                // Link to the address in the msg
                msg += `<a href="${
                    config.blockExplorer
                }/address/${address}">${returnAddressPreview(address)}</a>`;

                // Add a format spacer
                msg += '|';

                // Add the msg
                msg += prepareStringForTelegramHTML(
                    Buffer.from(stackArray[2], 'hex').toString('utf8'),
                );
                break;
            }
            case '21':
            case '22':
            case '30':
            case '31':
            case '32':
            case '35': {
                /**
                 * https://github.com/memocash/mips/blob/master/mip-0009/mip-0009.md#specification
                 *
                 * These would require additional processing to get info about the specific tokens
                 * For now, not worth it. Just print the action.
                 *
                 * 21 - Link accept
                 * 22 - Link revoke
                 * 30 - Sell tokens
                 * 31 - Token buy offer
                 * 32 - Attach token sale signature
                 * 35 - Pin token post
                 */

                // Remove formatting spacer
                msg = msg.slice(0, -1);
                break;
            }

            default:
                msg += `Unknown memo action`;
        }
        // Test for msgs that are intended for non-XEC audience
        if (msg.includes('BCH')) {
            msg = `[check memo.cash for msg]`;
        }
        return { app, msg };
    } catch {
        // Short/malformed pushes (e.g. Invalid hash size from encodeCashAddress)
        // must not abort block summarization.
        return { app, msg: memoFallbackMsg(stackArray) };
    }
};

const POW_ACTION_TYPES: Record<string, string> = {
    '51': 'post',
    '52': 'reply',
    '53': 'quote',
    '54': 'repost',
    '55': 'like',
    '56': 'publish',
    '57': 'unlock',
    '58': 'auth',
    '59': 'handle',
    '5a': 'comment',
    '5b': 'comment_reply',
};

const POW_ACTION_LABELS: Record<string, string> = {
    post: 'Post',
    reply: 'Reply',
    quote: 'Quote',
    repost: 'Repost',
    like: 'Like',
    publish: 'Article Published',
    unlock: 'Article Unlocked',
    auth: 'Login',
    handle: 'Handle Mint',
    comment: 'Comment',
    comment_reply: 'Comment Reply',
};

/**
 * Build a Telegram-friendly msg for a Proof of Writing (POWR) OP_RETURN stack.
 * Spec: doc/standards/proofofwriting.md
 * stackArray[0] = POWR, [1] = version (bare OP_0 -> "00"), [2] = action (bare OP_N),
 * [3]/[4] = payload pushes per action.
 */
export const parsePowMsg = (stackArray: string[]): string => {
    if (stackArray[1] !== '00') {
        return `Invalid ${opReturn.knownApps.pow.app}`;
    }

    const type = POW_ACTION_TYPES[stackArray[2]];
    if (typeof type === 'undefined') {
        return `Invalid ${opReturn.knownApps.pow.app}`;
    }

    const is32 = (s?: string): s is string =>
        typeof s === 'string' && s.length === 64;
    const is36 = (s?: string): s is string =>
        typeof s === 'string' && s.length === 72;
    const label = POW_ACTION_LABELS[type];
    const txLink = (txid: string): string =>
        `<a href="${config.blockExplorer}/tx/${txid}">${txid.slice(0, 8)}...</a>`;

    switch (type) {
        case 'post':
        case 'publish':
        case 'comment': {
            if (!is32(stackArray[3])) {
                return `Invalid ${opReturn.knownApps.pow.app}`;
            }
            return label;
        }
        case 'reply':
        case 'quote':
        case 'comment_reply': {
            if (!is32(stackArray[3]) || !is32(stackArray[4])) {
                return `Invalid ${opReturn.knownApps.pow.app}`;
            }
            return `${label} to ${txLink(stackArray[3])}`;
        }
        case 'repost':
        case 'like': {
            if (!is32(stackArray[3])) {
                return `Invalid ${opReturn.knownApps.pow.app}`;
            }
            return `${label} ${txLink(stackArray[3])}`;
        }
        case 'unlock': {
            return label;
        }
        case 'auth':
        case 'handle': {
            if (!is36(stackArray[3])) {
                return `Invalid ${opReturn.knownApps.pow.app}`;
            }
            return label;
        }
        default:
            return `Invalid ${opReturn.knownApps.pow.app}`;
    }
};

const isValidXecvPayment = (opReturnHex: string): boolean => {
    const xecvLokadPush = `04${opReturn.knownApps.xecv.prefix}`;
    if (!opReturnHex.startsWith(xecvLokadPush)) {
        return false;
    }
    const memoPushOp = parseInt(
        opReturnHex.slice(xecvLokadPush.length, xecvLokadPush.length + 2),
        16,
    );
    if (memoPushOp < 1 || memoPushOp > 75) {
        return false;
    }
    const memoHex = opReturnHex.slice(xecvLokadPush.length + 2);
    if (memoHex.length !== memoPushOp * 2) {
        return false;
    }
    try {
        new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
            Buffer.from(memoHex, 'hex'),
        );
    } catch {
        return false;
    }
    return true;
};

/**
 *
 * @param {string} opReturnHex an OP_RETURN outputScript with '6a' removed
 * @returns {object} {app, msg} an object with app and msg params used to generate msg
 */
export const parseOpReturn = (opReturnHex: string): HeraldOpReturnInfo => {
    // Initialize required vars
    let app;
    let msg;
    let tokenId: string | false = false;

    // Get array of pushes
    const stack = { remainingHex: opReturnHex };
    const stackArray = [];
    while (stack.remainingHex.length > 0) {
        const { data } = consumeNextPush(stack);
        if (data !== '') {
            // You may have an empty push in the middle of a complicated tx for some reason
            // Mb some libraries erroneously create these
            // e.g. https://explorer.e.cash/tx/70c2842e1b2c7eb49ee69cdecf2d6f3cd783c307c4cbeef80f176159c5891484
            // has 4c000100 for last characters. 4c00 is just nothing.
            // But you want to know 00 and have the correct array index
            stackArray.push(data);
        }
    }

    // Get the protocolIdentifier, the first push
    const protocolIdentifier = stackArray[0];

    if (protocolIdentifier === undefined) {
        return {
            app: 'unknown',
            msg: 'Invalid protocol identifier',
            stackArray,
            tokenId,
        };
    }

    // Test for memo
    // Memo prefixes are special in that they are two bytes instead of the usual four
    // Also, memo has many prefixes, in that the action is also encoded in these two bytes
    if (
        protocolIdentifier.startsWith(opReturn.memo.prefix) &&
        protocolIdentifier.length === 4
    ) {
        // If the protocol identifier is two bytes long (4 characters), parse for memo tx
        // For now, send the same info to this function that it currently parses
        // TODO parseMemoOutputScript needs to be refactored to use ecash-script
        return parseMemoOutputScript(stackArray);
    }

    // Test for other known apps with known msg processing methods
    switch (protocolIdentifier) {
        case opReturn.opReserved: {
            // Parse for empp OP_RETURN
            // Spec https://github.com/Bitcoin-ABC/bitcoin-abc/blob/master/chronik/bitcoinsuite-slp/src/empp/mod.rs
            return parseMultipushStack(stackArray);
        }
        case opReturn.knownApps.airdrop.prefix: {
            app = opReturn.knownApps.airdrop.app;

            // Initialize msg as empty string. Need tokenId info to complete.
            msg = '';

            // Airdrop tx has structure
            // <prefix> <tokenId>

            // Cashtab allows sending a cashtab msg with an airdrop
            // These look like
            // <prefix> <tokenId> <cashtabMsgPrefix> <msg>
            if (stackArray.length >= 2 && stackArray[1].length === 64) {
                tokenId = stackArray[1];
            }
            break;
        }
        case opReturn.knownApps.cashtabMsg.prefix: {
            app = opReturn.knownApps.cashtabMsg.app;
            // For a Cashtab msg, the next push on the stack is the Cashtab msg
            // Cashtab msgs use utf8 encoding

            // Valid Cashtab Msg
            // <protocol identifier> <msg in utf8>
            msg =
                stackArray.length >= 2
                    ? prepareStringForTelegramHTML(
                          Buffer.from(stackArray[1], 'hex').toString('utf8'),
                      )
                    : `Invalid ${app}`;
            break;
        }
        case opReturn.knownApps.cashtabMsgEncrypted.prefix: {
            app = opReturn.knownApps.cashtabMsgEncrypted.app;
            // For an encrypted cashtab msg, you can't parse and display the msg
            msg = '';
            // You will add info about the tx when you build the msg
            break;
        }
        case opReturn.knownApps.fusionLegacy.prefix:
        case opReturn.knownApps.fusion.prefix: {
            /**
             * Cash Fusion tx
             * <protocolIdentifier> <sessionHash>
             * https://github.com/cashshuffle/spec/blob/master/CASHFUSION.md
             */
            app = opReturn.knownApps.fusion.app;
            // The session hash is not particularly interesting to users
            // Provide tx info in telegram prep function
            msg = '';
            break;
        }
        case opReturn.knownApps.swap.prefix: {
            // Swap txs require special parsing that should be done in getSwapTgMsg
            // We may need to get info about a token ID before we can
            // create a good msg
            app = opReturn.knownApps.swap.app;
            msg = '';

            if (
                stackArray.length >= 3 &&
                stackArray[1] === '01' &&
                stackArray[2] === '01' &&
                stackArray[3].length === 64
            ) {
                // If this is a signal for buy or sell of a token, save the token id
                // Ref https://github.com/vinarmani/swap-protocol/blob/master/swap-protocol-spec.md
                // A buy or sell signal tx will have '01' at stackArray[1] and stackArray[2] and
                // token id at stackArray[3]
                tokenId = stackArray[3];
            }
            break;
        }
        case opReturn.knownApps.payButton.prefix: {
            app = opReturn.knownApps.payButton.app;
            // PayButton v0
            // https://github.com/Bitcoin-ABC/bitcoin-abc/blob/master/doc/standards/paybutton.md
            // <lokad> <OP_0> <data> <nonce>
            // The data could be interesting, ignore the rest
            if (stackArray.length >= 3) {
                // Version byte is at index 1
                const payButtonTxVersion = stackArray[1];
                if (payButtonTxVersion !== '00') {
                    msg = `Unsupported version: 0x${payButtonTxVersion}`;
                } else {
                    const dataPush = stackArray[2];
                    if (dataPush === '00') {
                        // Per spec, PayButton txs with no data push OP_0 in this position
                        msg = 'no data';
                    } else {
                        // Data is utf8 encoded
                        msg = prepareStringForTelegramHTML(
                            Buffer.from(stackArray[2], 'hex').toString('utf8'),
                        );
                    }
                }
            } else {
                msg = '[off spec]';
            }
            break;
        }
        case opReturn.knownApps.paywall.prefix: {
            app = opReturn.knownApps.paywall.app;
            // https://github.com/Bitcoin-ABC/bitcoin-abc/blob/master/doc/standards/op_return-prefix-guideline.md
            // <lokad> <txid of the article this paywall is paying for>
            if (stackArray.length === 2) {
                const articleTxid = stackArray[1];
                if (
                    typeof articleTxid === 'undefined' ||
                    articleTxid.length !== 64
                ) {
                    msg = `Invalid paywall article txid`;
                } else {
                    msg = `<a href="${config.blockExplorer}/tx/${articleTxid}">Article paywall payment</a>`;
                }
            } else {
                msg = '[off spec paywall payment]';
            }
            break;
        }
        case opReturn.knownApps.authentication.prefix: {
            app = opReturn.knownApps.authentication.app;
            // https://github.com/Bitcoin-ABC/bitcoin-abc/blob/master/doc/standards/op_return-prefix-guideline.md
            // <lokad> <authentication identifier>
            if (stackArray.length === 2) {
                const authenticationHex = stackArray[1];
                if (authenticationHex === '00') {
                    msg = `Invalid eCashChat authentication identifier`;
                } else {
                    msg = 'eCashChat authentication via dust tx';
                }
            } else {
                msg = '[off spec eCashChat authentication]';
            }
            break;
        }
        case opReturn.knownApps.pow.prefix: {
            // https://github.com/Bitcoin-ABC/bitcoin-abc/blob/master/doc/standards/proofofwriting.md
            // <POWR> <OP_0 version> <OP_N action> [payload pushes]
            app = opReturn.knownApps.pow.app;
            msg = parsePowMsg(stackArray);
            break;
        }
        case opReturn.knownApps.xecv.prefix: {
            // Spec: doc/standards/xecvibe.md
            app = opReturn.knownApps.xecv.app;
            msg = isValidXecvPayment(opReturnHex)
                ? 'payment'
                : `Invalid ${app}`;
            break;
        }
        default: {
            const lokadInfo = lokadMap.get(protocolIdentifier);
            if (lokadInfo?.blockMsg && lokadInfo?.batchUnder === 'Blitzchips') {
                app = 'Blitzchips';
                msg = lokadInfo.blockMsg;
                break;
            }
            // If you do not recognize the protocol identifier, just print the pushes in hex
            // If it is an app or follows a pattern, can be added later
            app = 'unknown';

            if (containsOnlyPrintableAscii(stackArray.join(''))) {
                msg = prepareStringForTelegramHTML(
                    Buffer.from(stackArray.join(''), 'hex').toString('ascii'),
                );
            } else {
                // If you have non-ascii characters, print each push as a hex number
                msg = '';
                for (let i = 0; i < stackArray.length; i += 1) {
                    msg += `0x${stackArray[i]} `;
                }
                // Remove the last space
                msg = msg.slice(0, -1);

                // Trim the msg for Telegram to avoid 200+ char msgs
                const unknownMaxChars = 20;
                if (msg.length > unknownMaxChars) {
                    msg = msg.slice(0, unknownMaxChars) + '...';
                }
            }

            break;
        }
    }

    return { app, msg, stackArray, tokenId };
};

/**
 * Parse an eCash tx as returned by chronik for newsworthy information
 */
export const parseTx = (tx: Tx): HeraldParsedTx => {
    const { txid, inputs, outputs } = tx;

    let isTokenTx = false;
    let genesisInfo: false | { tokenId: string } = false;
    let opReturnInfo: false | HeraldOpReturnInfo = false;

    /* Token send parsing info
     *
     * Note that token send amounts received from chronik do not account for
     * token decimals. Decimalized amounts require token genesisInfo
     * decimals param to calculate
     */

    /* tokenSendInfo
     * `false` for txs that are not etoken send txs
     * an object containing info about the token send for token send txs
     */
    let tokenSendInfo: false | TokenSendInfo = false;
    let agoraInfo: false | HeraldAgoraInfo = false;
    const tokenSendingOutputScripts: Set<string> = new Set();
    const tokenReceivingOutputs = new Map();
    const tokenChangeOutputs = new Map();
    let undecimalizedTokenInputAmount = new BigNumber(0);

    // tokenBurn parsing variables
    let tokenBurnInfo:
        | false
        | {
              tokenId: string;
              actualBurnAtoms: bigint;
          } = false;

    /* Collect xecSendInfo for all txs, since all txs are XEC sends
     * You may later want to render xecSendInfo for tokenSends, appTxs, etc,
     * maybe on special conditions, e.g.a token send tx that also sends a bunch of xec
     */

    // xecSend parsing variables
    const xecSendingOutputScripts: Set<string> = new Set();
    const xecReceivingOutputs: Map<string, bigint> = new Map();
    let xecInputAmountSats = 0n;
    let xecOutputAmountSats = 0n;
    let totalSatsSent = 0n;
    let changeAmountSats = 0n;

    if (
        tx.tokenStatus !== 'TOKEN_STATUS_NON_TOKEN' &&
        tx.tokenEntries.length > 0
    ) {
        isTokenTx = true;

        // We may have more than one token action in a given tx
        // chronik will reflect this by having multiple entries in the tokenEntries array

        // For now, just parse the first action
        // TODO handle txs with multiple tokenEntries
        const parsedTokenAction = tx.tokenEntries[0];

        const { tokenId, tokenType, txType, burnSummary, actualBurnAtoms } =
            parsedTokenAction;
        const { protocol, number } = tokenType;
        const isUnintentionalBurn =
            burnSummary !== '' && actualBurnAtoms !== 0n;

        // Get token type
        // TODO present the token type in msgs
        let parsedTokenType = '';
        switch (protocol) {
            case 'ALP': {
                parsedTokenType = 'ALP';
                break;
            }
            case 'SLP': {
                if (number === SLP_1_PROTOCOL_NUMBER) {
                    parsedTokenType = 'SLP';
                } else if (number === SLP_1_NFT_COLLECTION_PROTOCOL_NUMBER) {
                    parsedTokenType = 'NFT Collection';
                } else if (number === SLP_1_NFT_PROTOCOL_NUMBER) {
                    parsedTokenType = 'NFT';
                }
                break;
            }
            default: {
                parsedTokenType = `${protocol} ${number}`;
                break;
            }
        }

        switch (txType) {
            case 'GENESIS': {
                // Note that NNG chronik provided genesisInfo in this tx
                // Now we get it from chronik.token
                // Initialize genesisInfo object with tokenId so it can be rendered into a msg later
                genesisInfo = { tokenId };
                break;
            }
            case 'SEND': {
                if (isUnintentionalBurn) {
                    tokenBurnInfo = {
                        tokenId,
                        actualBurnAtoms,
                    };
                } else {
                    tokenSendInfo = {
                        tokenId,
                        parsedTokenType,
                        txType,
                    };
                }
                break;
            }
            // TODO handle MINT
            default: {
                // For now, if we can't parse as above, this will be parsed as an eCash tx (or EMPP)
                break;
            }
        }
    }
    for (const input of inputs) {
        if (typeof input.outputScript !== 'undefined') {
            xecSendingOutputScripts.add(input.outputScript);
        }

        xecInputAmountSats += input.sats;
        // The input that sent the token utxos will have key 'slpToken'
        if (typeof input.token !== 'undefined') {
            // Add amount to undecimalizedTokenInputAmount
            // TODO make sure this is for the correct tokenID
            // Could have mistakes in parsing ALP txs otherwise
            // For now, this is outside the scope of migration
            undecimalizedTokenInputAmount = undecimalizedTokenInputAmount.plus(
                input.token.atoms.toString(),
            );
            // Collect the input outputScripts to identify change output
            if (typeof input.outputScript !== 'undefined') {
                tokenSendingOutputScripts.add(input.outputScript);
            }
        }
    }

    // Iterate over outputs to check for OP_RETURN msgs
    for (const output of outputs) {
        const { sats, outputScript } = output;
        xecOutputAmountSats += sats;
        // If this output script is the same as one of the sendingOutputScripts
        if (xecSendingOutputScripts.has(outputScript)) {
            // Then this XEC amount is change
            changeAmountSats += sats;
        } else {
            // Add an xecReceivingOutput

            // Add outputScript and value to map
            // If this outputScript is already in xecReceivingOutputs, increment its value
            xecReceivingOutputs.set(
                outputScript,
                (xecReceivingOutputs.get(outputScript) ?? 0n) + sats,
            );

            // Increment totalSatsSent
            totalSatsSent += sats;
        }
        // Don't parse OP_RETURN values of etoken txs, this info is available from chronik
        if (outputScript.startsWith(opReturn.opReturnPrefix) && !isTokenTx) {
            opReturnInfo = parseOpReturn(outputScript.slice(2));
        }
        // For etoken send txs, parse outputs for tokenSendInfo object
        if (typeof output.token !== 'undefined') {
            // TODO handle EMPP and potential token txs with multiple tokens involved
            // Check output script to confirm does not match tokenSendingOutputScript
            if (tokenSendingOutputScripts.has(outputScript)) {
                // change
                tokenChangeOutputs.set(
                    outputScript,
                    (
                        tokenChangeOutputs.get(outputScript) ?? new BigNumber(0)
                    ).plus(output.token.atoms.toString()),
                );
            } else {
                /* This is the sent token qty
                 *
                 * Add outputScript and undecimalizedTokenReceivedAmount to map
                 * If this outputScript is already in tokenReceivingOutputs, increment undecimalizedTokenReceivedAmount
                 * note that thisOutput.slpToken.amount is a string so you do not want to add it
                 * BigNumber library is required for token calculations
                 */
                tokenReceivingOutputs.set(
                    outputScript,
                    (
                        tokenReceivingOutputs.get(outputScript) ??
                        new BigNumber(0)
                    ).plus(output.token.atoms.toString()),
                );
            }
        }
    }

    // Determine tx fee
    const txFee = Number(xecInputAmountSats - xecOutputAmountSats);

    // If this is a token send tx, return token send parsing info and not 'false' for tokenSendInfo
    if (tokenSendInfo) {
        tokenSendInfo.tokenChangeOutputs = tokenChangeOutputs;
        tokenSendInfo.tokenReceivingOutputs = tokenReceivingOutputs;
        tokenSendInfo.tokenSendingOutputScripts = tokenSendingOutputScripts;

        const parsedAgora = parseAgoraTx(tx);
        if (
            typeof parsedAgora !== 'undefined' &&
            parsedAgora.tokenId === tokenSendInfo.tokenId
        ) {
            agoraInfo = parsedAgora;
            tokenSendInfo = false;
        }
    }

    // If this tx sent XEC to itself, reassign changeAmountSats to totalSatsSent
    // Need to do this to prevent self-send txs being sorted at the bottom of msgs
    if (xecReceivingOutputs.size === 0) {
        totalSatsSent = changeAmountSats;
    }

    return {
        txid,
        genesisInfo,
        opReturnInfo,
        txFee,
        xecSendingOutputScripts,
        xecReceivingOutputs,
        totalSatsSent,
        tokenSendInfo,
        agoraInfo,
        tokenBurnInfo,
    };
};

/**
 * Parse a finalized block for newsworthy information
 * @param blockHash
 * @param blockHeight
 * @param txs
 */
export const parseBlockTxs = (
    blockHash: string,
    blockHeight: number,
    txs: Tx[],
): HeraldParsedBlock => {
    // Parse coinbase string
    const coinbaseTx = txs[0];
    const miner = getMinerFromCoinbaseTx(
        coinbaseTx.inputs[0].inputScript,
        coinbaseTx.outputs,
        miners,
        blockHeight,
    );
    const staker = getStakerFromCoinbaseTx(blockHeight, coinbaseTx.outputs);
    if (staker !== false) {
        try {
            staker.staker = encodeOutputScript(staker.staker);
        } catch {
            staker.staker = 'script(' + staker.staker + ')';
        }
    }

    // Start with i=1 to skip Coinbase tx
    let parsedTxs = [];
    for (let i = 1; i < txs.length; i += 1) {
        parsedTxs.push(parseTx(txs[i]));
    }

    // Sort parsedTxs by totalSatsSent, highest to lowest
    parsedTxs = parsedTxs.sort((a, b) => {
        return Number(b.totalSatsSent - a.totalSatsSent);
    });

    // Collect token info needed to parse token send txs
    const tokenIds: Set<string> = new Set(); // we only need each tokenId once
    // Collect outputScripts seen in this block to parse for balance
    const outputScripts: Set<string> = new Set();
    for (let i = 0; i < parsedTxs.length; i += 1) {
        const thisParsedTx = parsedTxs[i];
        if (thisParsedTx.tokenSendInfo) {
            tokenIds.add(thisParsedTx.tokenSendInfo.tokenId);
        }
        if (thisParsedTx.genesisInfo) {
            tokenIds.add(thisParsedTx.genesisInfo.tokenId);
        }
        if (thisParsedTx.tokenBurnInfo) {
            tokenIds.add(thisParsedTx.tokenBurnInfo.tokenId);
        }
        if (thisParsedTx.agoraInfo) {
            tokenIds.add(thisParsedTx.agoraInfo.tokenId);
        }
        // Some OP_RETURN txs also have token IDs we need to parse
        // SWaP txs, (TODO: airdrop txs)
        if (thisParsedTx.opReturnInfo && thisParsedTx.opReturnInfo.tokenId) {
            tokenIds.add(thisParsedTx.opReturnInfo.tokenId);
        }
        const { xecSendingOutputScripts, xecReceivingOutputs } = thisParsedTx;

        // Only add the first sending and receiving output script,
        // As you will only render balance emojis for these
        outputScripts.add(xecSendingOutputScripts.values().next().value!);

        // For receiving outputScripts, add the first that is not OP_RETURN
        // So, get an array of the outputScripts first
        const xecReceivingOutputScriptsArray: string[] = Array.from(
            xecReceivingOutputs.keys(),
        );
        for (let j = 0; j < xecReceivingOutputScriptsArray.length; j += 1) {
            if (
                !xecReceivingOutputScriptsArray[j].startsWith(
                    opReturn.opReturnPrefix,
                )
            ) {
                outputScripts.add(xecReceivingOutputScriptsArray[j]);
                // Exit loop after you've added the first non-OP_RETURN outputScript
                break;
            }
        }
    }
    return {
        hash: blockHash,
        height: blockHeight,
        miner,
        staker,
        numTxs: txs.length,
        parsedTxs,
        tokenIds,
        outputScripts,
    };
};

/**
 * Build a msg about an encrypted cashtab msg tx
 * @param sendingAddress
 * @param xecReceivingOutputs
 * @param xecPrice
 * @returns msg
 */
export const getEncryptedCashtabMsg = (
    sendingAddress: string,
    xecReceivingOutputs: Map<string, bigint>,
    totalSatsSent: bigint,
    xecPrice?: number,
): string => {
    const displayedSentQtyString = satsToFormattedValue(
        totalSatsSent,
        xecPrice,
    );

    // Remove OP_RETURNs from xecReceivingOutputs
    const receivingOutputscripts = [];
    for (const outputScript of xecReceivingOutputs.keys()) {
        if (!outputScript.startsWith(opReturn.opReturnPrefix)) {
            receivingOutputscripts.push(outputScript);
        }
    }

    let msgRecipientString = `${returnAddressPreview(
        safeEncodeOutputScript(receivingOutputscripts[0]),
    )}`;
    if (receivingOutputscripts.length > 1) {
        // Subtract 1 because you have already rendered one receiving address
        msgRecipientString += ` and ${receivingOutputscripts.length - 1} other${
            receivingOutputscripts.length > 2 ? 's' : ''
        }`;
    }
    return `${returnAddressPreview(
        sendingAddress,
    )} sent an encrypted message and ${displayedSentQtyString} to ${msgRecipientString}`;
};

/**
 * Parse the stackArray of an airdrop tx to generate a useful telegram msg
 * @param stackArray
 * @param airdropSendingAddress
 * @param airdropRecipientsMap
 * @param tokenInfo token info for the swapped token. optional. Bool False if API call failed.
 * @param xecPrice
 * @returns msg ready to send through Telegram API
 */
export const getAirdropTgMsg = (
    stackArray: string[],
    airdropSendingAddress: string,
    airdropRecipientsMap: Map<string, bigint>,
    totalSatsAirdropped: bigint,
    tokenInfo: false | GenesisInfo,
    xecPrice?: number,
): string => {
    // stackArray for an airdrop tx will be
    // [airdrop_protocol_identifier, airdropped_tokenId, optional_cashtab_msg_protocol_identifier, optional_cashtab_msg]

    // Validate expected format
    if (stackArray.length < 2 || stackArray[1].length !== 64) {
        return `Invalid ${opReturn.knownApps.airdrop.app}`;
    }

    // get tokenId
    const tokenId = stackArray[1];

    // Intialize msg with preview of sending address
    let msg = `${returnAddressPreview(airdropSendingAddress)} airdropped `;

    const displayedAirdroppedQtyString = satsToFormattedValue(
        totalSatsAirdropped,
        xecPrice,
    );

    // Add to msg
    msg += `${displayedAirdroppedQtyString} to ${airdropRecipientsMap.size} holders of `;

    if (tokenInfo) {
        // If API call to get tokenInfo was successful to tokenInfo !== false
        const { tokenTicker } = tokenInfo;

        // Link to token id
        msg += `<a href="${
            config.blockExplorer
        }/tx/${tokenId}">${prepareStringForTelegramHTML(tokenTicker)}</a>`;
    } else {
        // Note: tokenInfo is false if the API call to chronik fails
        // Link to token id
        msg += `<a href="${config.blockExplorer}/tx/${tokenId}">${
            tokenId.slice(0, 3) + '...' + tokenId.slice(-3)
        }</a>`;
    }
    // Add Cashtab msg if present
    if (
        stackArray.length > 3 &&
        stackArray[2] === opReturn.knownApps.cashtabMsg.prefix
    ) {
        msg += '|';
        msg += prepareStringForTelegramHTML(
            Buffer.from(stackArray[3], 'hex').toString('utf8'),
        );
    }
    return msg;
};

/**
 * Parse the stackArray of a SWaP tx according to spec to generate a useful telegram msg
 * @param stackArray
 * @param tokenInfo token info for the swapped token. optional.
 * @returns msg ready to send through Telegram API
 */
export const getSwapTgMsg = (
    stackArray: string[],
    tokenInfo: false | GenesisInfo,
): string => {
    // Intialize msg
    let msg = '';

    // Generic validation to handle possible txs with SWaP protocol identifier but unexpected stack
    if (stackArray.length < 3) {
        // If stackArray[1] and stackArray[2] do not exist
        return 'Invalid SWaP';
    }

    // SWaP txs are complex. Parse stackArray to build msg.
    // https://github.com/vinarmani/swap-protocol/blob/master/swap-protocol-spec.md

    // First, get swp_msg_class at stackArray[1]
    // 01 - A Signal
    // 02 - A payment
    const swp_msg_class = stackArray[1];

    // Second , get swp_msg_type at stackArray[2]
    // 01 - SLP Atomic Swap
    // 02 - Multi-Party Escrow
    // 03 - Threshold Crowdfunding
    const swp_msg_type = stackArray[2];

    // Build msg by class and type

    if (swp_msg_class === '01') {
        msg += 'Signal';
        msg += '|';
        switch (swp_msg_type) {
            case '01': {
                msg += 'SLP Atomic Swap';
                msg += '|';
                /*
                    <token_id_bytes> <BUY_or_SELL_ascii> <rate_in_sats_int> 
                    <proof_of_reserve_int> <exact_utxo_vout_hash_bytes> <exact_utxo_index_int> 
                    <minimum_sats_to_exchange_int>

                    Note that <rate_in_sats_int> is in hex value in the spec example,
                    but some examples on chain appear to encode this value in ascii
                    */

                if (tokenInfo) {
                    const { tokenTicker } = tokenInfo;

                    // Link to token id
                    msg += `<a href="${config.blockExplorer}/tx/${
                        stackArray[3]
                    }">${prepareStringForTelegramHTML(tokenTicker)}</a>`;
                    msg += '|';
                } else {
                    // Note: tokenInfo is false if the API call to chronik fails
                    // Also false if tokenId is invalid for some reason
                    // Link to token id if valid
                    if (stackArray.length >= 3 && stackArray[3].length === 64) {
                        msg += `<a href="${config.blockExplorer}/tx/${stackArray[3]}">Unknown Token</a>`;
                        msg += '|';
                    } else {
                        msg += 'Invalid tokenId|';
                    }
                }

                // buy or sell? Attacker-controlled; escape before HTML.
                msg += prepareStringForTelegramHTML(
                    Buffer.from(stackArray[4] ?? '', 'hex').toString('ascii'),
                );

                // Add price info if present
                // price in XEC, must convert <rate_in_sats_int> from sats to XEC
                if (stackArray.length >= 6) {
                    // In the wild, have seen some SWaP txs use ASCII for encoding rate_in_sats_int
                    // Make a determination. Spec does not indicate either way, though spec
                    // example does use hex.
                    // If stackArray[5] is more than 4 characters long, assume ascii encoding
                    let rate_in_sats_int;
                    if (stackArray[5].length > 4) {
                        rate_in_sats_int = parseInt(
                            Buffer.from(stackArray[5], 'hex').toString('ascii'),
                        );
                    } else {
                        rate_in_sats_int = parseInt(stackArray[5], 16);
                    }

                    msg += ` for ${(rate_in_sats_int / 100).toLocaleString(
                        'en-US',
                        {
                            maximumFractionDigits: 2,
                        },
                    )} XEC`;
                }

                // Display minimum_sats_to_exchange_int
                // Note: sometimes a SWaP tx will not have this info
                if (stackArray.length >= 10) {
                    // In the wild, have seen some SWaP txs use ASCII for encoding minimum_sats_to_exchange_int
                    // Make a determination. Spec does not indicate either way, though spec
                    // example does use hex.
                    // If stackArray[9] is more than 4 characters long, assume ascii encoding
                    let minimum_sats_to_exchange_int;
                    if (stackArray[9].length > 4) {
                        minimum_sats_to_exchange_int = parseInt(
                            Buffer.from(stackArray[9], 'hex').toString('ascii'),
                        );
                    } else {
                        minimum_sats_to_exchange_int = parseInt(
                            stackArray[9],
                            16,
                        );
                    }
                    msg += '|';
                    msg += `Min trade: ${(
                        minimum_sats_to_exchange_int / 100
                    ).toLocaleString('en-US', {
                        maximumFractionDigits: 2,
                    })} XEC`;
                }
                break;
            }
            case '02': {
                msg += 'Multi-Party Escrow';
                // TODO additional parsing
                break;
            }
            case '03': {
                msg += 'Threshold Crowdfunding';
                // TODO additional parsing
                break;
            }
            default: {
                // Malformed SWaP tx
                msg += 'Invalid SWaP';
                break;
            }
        }
    } else if (swp_msg_class === '02') {
        msg += 'Payment';
        msg += '|';
        switch (swp_msg_type) {
            case '01': {
                msg += 'SLP Atomic Swap';
                // TODO additional parsing
                break;
            }
            case '02': {
                msg += 'Multi-Party Escrow';
                // TODO additional parsing
                break;
            }
            case '03': {
                msg += 'Threshold Crowdfunding';
                // TODO additional parsing
                break;
            }
            default: {
                // Malformed SWaP tx
                msg += 'Invalid SWaP';
                break;
            }
        }
    } else {
        // Malformed SWaP tx
        msg += 'Invalid SWaP';
    }
    return msg;
};

type AppTxGroup = {
    emoji: string;
    name: string;
    url?: string;
    countNoun: string;
    lines: string[];
};

/**
 * Render parsed app txs: show individual lines when a group is at or under
 * the limit, otherwise a single count line. Removes per-app always-batch
 * special casing (PayButton, Blitzchips, Cashtab Msg, POW, etc.).
 */
export const renderAppTxGroups = (
    groups: Map<string, AppTxGroup>,
    individualLimit: number,
): string[] => {
    const out: string[] = [];
    for (const group of groups.values()) {
        const count = group.lines.length;
        if (count > individualLimit) {
            const nameHtml =
                typeof group.url === 'undefined'
                    ? group.name
                    : `<a href="${group.url}">${group.name}</a>`;
            out.push(
                `${group.emoji} <b>${count.toLocaleString(
                    'en-US',
                )}</b> ${nameHtml} ${group.countNoun}${count > 1 ? 's' : ''}`,
            );
        } else {
            out.push(...group.lines);
        }
    }
    return out;
};

const addAppTxLine = (
    groups: Map<string, AppTxGroup>,
    key: string,
    meta: Omit<AppTxGroup, 'lines'>,
    line: string,
): void => {
    const existing = groups.get(key);
    if (typeof existing === 'undefined') {
        groups.set(key, { ...meta, lines: [line] });
        return;
    }
    existing.lines.push(line);
};

/**
 * Build a string formatted for Telegram's API using HTML encoding
 * @param parsedBlock
 * @param fetchedPrices if no coingecko API error
 * @param tokenInfoMap if no chronik API error
 * @param addressInfoMap if no chronik API error
 */
export const getBlockTgMessage = (
    parsedBlock: HeraldParsedBlock,
    fetchedPrices: FetchedPrice[],
    tokenInfoMap: false | Map<string, GenesisInfo>,
    outputScriptInfoMap: false | Map<string, OutputscriptInfo>,
    activeStakers?: CoinDanceStaker[],
): string[] => {
    const { hash, height, miner, staker, numTxs, parsedTxs } = parsedBlock;
    const { emojis } = config;

    const xecPrice = fetchedPrices.find(
        fetchedPrice =>
            fetchedPrice.ticker.toString() === CryptoTicker.XEC.toString(),
    )?.price;

    // Define newsworthy types of txs in parsedTxs
    // These arrays will be used to present txs in batches by type
    const genesisTxTgMsgLines = [];
    let cashtabTokenRewards = 0;
    let cashtabXecRewardTxs = 0;
    let cashtabXecRewardsTotalSats = 0n;
    const tokenSendTxTgMsgLines: string[] = [];
    const tokenBurnTxTgMsgLines = [];
    const appTxGroups = new Map<string, AppTxGroup>();
    let xecSendTxTgMsgLines = [];

    // We do not get that much newsworthy value from a long list of individual token send txs
    // So, we organize token send txs by tokenId
    const tokenSendTxMap = new Map();

    // Organize agora txs by tokenId
    const agoraTxMap = new Map<
        string,
        {
            listTxs: number;
            relistTxs: number;
            buyTxs: number;
            cancelTxs: number;
            listAtoms: BigNumber;
            buyAtoms: BigNumber;
            buyVolumeSats: bigint;
            tokenName: string;
            tokenTicker: string;
            decimals: number;
            exampleTxid: string;
        }
    >();

    // Iterate over parsedTxs to find anything newsworthy
    for (let i = 0; i < parsedTxs.length; i += 1) {
        const thisParsedTx = parsedTxs[i];
        const {
            txid,
            genesisInfo,
            opReturnInfo,
            txFee,
            xecSendingOutputScripts,
            xecReceivingOutputs,
            tokenSendInfo,
            agoraInfo,
            tokenBurnInfo,
            totalSatsSent,
        } = thisParsedTx;

        if (genesisInfo && tokenInfoMap) {
            // The txid of a genesis tx is the tokenId
            const tokenId = txid;
            const genesisInfoForThisToken = tokenInfoMap.get(tokenId);
            let { tokenTicker, tokenName } = genesisInfoForThisToken!;
            const { url } = genesisInfoForThisToken!;
            // Make sure tokenName does not contain telegram html escape characters
            tokenName = prepareStringForTelegramHTML(tokenName);
            // Make sure tokenName does not contain telegram html escape characters
            tokenTicker = prepareStringForTelegramHTML(tokenTicker);
            // Only link a plain http(s) document URL. A quote or tag in the
            // URL would inject markup or make Telegram reject the block msg.
            const docHref = prepareUrlForTelegramHref(url);
            const docLink =
                docHref === undefined ? '' : ` <a href="${docHref}">[doc]</a>`;
            genesisTxTgMsgLines.push(
                `${emojis.tokenGenesis}<a href="${config.blockExplorer}/tx/${tokenId}">${tokenName}</a> (${tokenTicker})${docLink}`,
            );
            // This parsed tx has a tg msg line. Move on to the next one.
            continue;
        }
        if (opReturnInfo) {
            let { app, msg } = opReturnInfo;
            const { stackArray, tokenId } = opReturnInfo;
            // Group key uses the base app name (before display-only mutations).
            const appGroupKey = app;
            let appEmoji = '';
            let groupUrl: string | undefined;
            const countNoun = 'tx';
            const groupName = app;

            switch (app) {
                case opReturn.memo.app: {
                    appEmoji = emojis.memo;
                    break;
                }
                case opReturn.knownApps.payButton.app: {
                    appEmoji = emojis.payButton;
                    break;
                }
                case opReturn.knownApps.paywall.app: {
                    appEmoji = emojis.paywall;
                    break;
                }
                case opReturn.knownApps.authentication.app: {
                    appEmoji = emojis.authentication;
                    break;
                }
                case opReturn.knownApps.pow.app: {
                    appEmoji = emojis.pow;
                    groupUrl = 'https://proofofwriting.com/';
                    break;
                }
                case opReturn.knownApps.xecv.app: {
                    appEmoji = emojis.xecv;
                    groupUrl = 'https://xecvibe.com/';
                    break;
                }
                case opReturn.knownApps.cashtabMsg.app: {
                    appEmoji = emojis.cashtabMsg;

                    const displayedSentAmount = satsToFormattedValue(
                        totalSatsSent,
                        xecPrice,
                    );

                    const displayedTxFee = satsToFormattedValue(
                        txFee,
                        xecPrice,
                    );

                    app += `, ${displayedSentAmount} for ${displayedTxFee}`;
                    break;
                }
                case opReturn.knownApps.cashtabMsgEncrypted.app: {
                    msg = getEncryptedCashtabMsg(
                        safeEncodeOutputScript(
                            xecSendingOutputScripts.values().next().value!,
                        ), // Assume first input is sender
                        xecReceivingOutputs,
                        totalSatsSent,
                        xecPrice,
                    );
                    appEmoji = emojis.cashtabEncrypted;
                    break;
                }
                case opReturn.knownApps.airdrop.app: {
                    msg = getAirdropTgMsg(
                        stackArray!,
                        safeEncodeOutputScript(
                            xecSendingOutputScripts.values().next().value!,
                        ), // Assume first input is sender
                        xecReceivingOutputs,
                        totalSatsSent,
                        tokenId && tokenInfoMap
                            ? tokenInfoMap.get(tokenId)!
                            : false,
                        xecPrice,
                    );
                    appEmoji = emojis.airdrop;
                    break;
                }
                case opReturn.knownApps.swap.app: {
                    msg = getSwapTgMsg(
                        stackArray!,
                        tokenId && tokenInfoMap
                            ? tokenInfoMap.get(tokenId)!
                            : false,
                    );
                    appEmoji = emojis.swap;
                    break;
                }
                case opReturn.knownApps.fusion.app: {
                    // totalSatsSent is total amount fused
                    const displayedFusedQtyString = satsToFormattedValue(
                        totalSatsSent,
                        xecPrice,
                    );

                    msg += `Fused ${displayedFusedQtyString} from ${xecSendingOutputScripts.size} inputs into ${xecReceivingOutputs.size} outputs`;
                    appEmoji = emojis.fusion;
                    break;
                }
                case 'Blitzchips': {
                    if (msg === 'DICE play') {
                        addAppTxLine(
                            appTxGroups,
                            'blitzchips-play',
                            {
                                emoji: '🎲',
                                name: 'blitzchips.com',
                                url: 'https://blitzchips.com',
                                countNoun: 'play',
                            },
                            `🎲<a href="${config.blockExplorer}/tx/${txid}">Blitzchips:</a> ${msg}`,
                        );
                    } else if (msg === 'ROLL payout') {
                        addAppTxLine(
                            appTxGroups,
                            'blitzchips-payout',
                            {
                                emoji: '💰',
                                name: 'blitzchips.com',
                                url: 'https://blitzchips.com',
                                countNoun: 'payout',
                            },
                            `💰<a href="${config.blockExplorer}/tx/${txid}">Blitzchips:</a> ${msg}`,
                        );
                    }
                    continue;
                }
                case 'EMPP': {
                    // EMPP may contain Blitzchips DICE/ROLL pushes — group those
                    const diceMatches = msg.match(/Blitzchips: DICE play/g);
                    const rollMatches = msg.match(/Blitzchips: ROLL payout/g);
                    if (diceMatches) {
                        for (let d = 0; d < diceMatches.length; d += 1) {
                            addAppTxLine(
                                appTxGroups,
                                'blitzchips-play',
                                {
                                    emoji: '🎲',
                                    name: 'blitzchips.com',
                                    url: 'https://blitzchips.com',
                                    countNoun: 'play',
                                },
                                `🎲<a href="${config.blockExplorer}/tx/${txid}">Blitzchips:</a> DICE play`,
                            );
                        }
                    }
                    if (rollMatches) {
                        for (let r = 0; r < rollMatches.length; r += 1) {
                            addAppTxLine(
                                appTxGroups,
                                'blitzchips-payout',
                                {
                                    emoji: '💰',
                                    name: 'blitzchips.com',
                                    url: 'https://blitzchips.com',
                                    countNoun: 'payout',
                                },
                                `💰<a href="${config.blockExplorer}/tx/${txid}">Blitzchips:</a> ROLL payout`,
                            );
                        }
                    }
                    if (diceMatches || rollMatches) {
                        const nonBlitzchipsParts = msg
                            .split('|')
                            .filter(
                                p =>
                                    p !== 'Blitzchips: DICE play' &&
                                    p !== 'Blitzchips: ROLL payout',
                            );
                        if (nonBlitzchipsParts.length === 0) continue;
                        msg = nonBlitzchipsParts.join('|');
                    }
                    appEmoji = emojis.unknown;
                    break;
                }
                default: {
                    appEmoji = emojis.unknown;
                    // For unknown apps, msg might contain unescaped user content
                    // Escape it to prevent HTML parsing errors
                    msg = prepareStringForTelegramHTML(msg);
                    break;
                }
            }

            const opReturnLineText = `${appEmoji}<a href="${config.blockExplorer}/tx/${txid}">${app}:</a> ${msg}`;
            addAppTxLine(
                appTxGroups,
                appGroupKey,
                {
                    emoji: appEmoji,
                    name: groupName,
                    url: groupUrl,
                    countNoun,
                },
                opReturnLineText,
            );
            // This parsed tx has a tg msg line. Move on to the next one.
            continue;
        }

        if (agoraInfo && tokenInfoMap) {
            const { tokenId, action, atoms, price } = agoraInfo;
            const thisTokenInfo = tokenInfoMap.get(tokenId);
            if (typeof thisTokenInfo === 'undefined') {
                continue;
            }

            let { tokenTicker, tokenName } = thisTokenInfo;
            const { decimals } = thisTokenInfo;
            tokenName = prepareStringForTelegramHTML(tokenName);
            tokenTicker = prepareStringForTelegramHTML(tokenTicker);

            // Offer and relist `price` is the full-take ask, not XEC paid.
            // Only filled accepts belong in the "sold for" total, and the
            // link on that line should stay on a buy if a cancel follows.
            const buyPriceSats = action === 'BUY' ? (price ?? 0n) : 0n;
            const existingAgoraInfo = agoraTxMap.get(tokenId);
            if (typeof existingAgoraInfo === 'undefined') {
                agoraTxMap.set(tokenId, {
                    listTxs: action === 'OFFER' ? 1 : 0,
                    relistTxs: action === 'RELIST' ? 1 : 0,
                    buyTxs: action === 'BUY' ? 1 : 0,
                    cancelTxs: action === 'CANCEL' ? 1 : 0,
                    listAtoms:
                        action === 'OFFER' || action === 'RELIST'
                            ? new BigNumber(atoms.toString())
                            : new BigNumber(0),
                    buyAtoms:
                        action === 'BUY'
                            ? new BigNumber(atoms.toString())
                            : new BigNumber(0),
                    buyVolumeSats: buyPriceSats,
                    tokenName,
                    tokenTicker,
                    decimals,
                    exampleTxid: txid,
                });
            } else {
                agoraTxMap.set(tokenId, {
                    ...existingAgoraInfo,
                    listTxs:
                        existingAgoraInfo.listTxs +
                        (action === 'OFFER' ? 1 : 0),
                    relistTxs:
                        existingAgoraInfo.relistTxs +
                        (action === 'RELIST' ? 1 : 0),
                    buyTxs:
                        existingAgoraInfo.buyTxs + (action === 'BUY' ? 1 : 0),
                    cancelTxs:
                        existingAgoraInfo.cancelTxs +
                        (action === 'CANCEL' ? 1 : 0),
                    listAtoms:
                        action === 'OFFER' || action === 'RELIST'
                            ? existingAgoraInfo.listAtoms.plus(atoms.toString())
                            : existingAgoraInfo.listAtoms,
                    buyAtoms:
                        action === 'BUY'
                            ? existingAgoraInfo.buyAtoms.plus(atoms.toString())
                            : existingAgoraInfo.buyAtoms,
                    buyVolumeSats:
                        existingAgoraInfo.buyVolumeSats + buyPriceSats,
                    exampleTxid:
                        action === 'BUY' ? txid : existingAgoraInfo.exampleTxid,
                });
            }
            continue;
        }

        if (tokenSendInfo && tokenInfoMap && !tokenBurnInfo) {
            // If this is a token send tx that does not burn any tokens and you have tokenInfoMap
            const { tokenId, tokenChangeOutputs, tokenReceivingOutputs } =
                tokenSendInfo;

            // Special handling for Cashtab rewards
            if (
                // CACHET token id
                tokenId ===
                    'aed861a31b96934b88c0252ede135cb9700d7649f69191235087a3030e553cb1' &&
                // outputScript of token-server
                xecSendingOutputScripts.values().next().value ===
                    TOKEN_SERVER_OUTPUTSCRIPT
            ) {
                cashtabTokenRewards += 1;
                // No further parsing for this tx
                continue;
            }

            // See if you already have info for txs from this token
            const tokenSendTxInfo = tokenSendTxMap.get(tokenId);
            if (typeof tokenSendTxInfo === 'undefined') {
                // We don't have any other txs for this token, initialize an info object
                // Get token info from tokenInfoMap
                const thisTokenInfo = tokenInfoMap.get(tokenId);

                let { tokenTicker, tokenName } = thisTokenInfo!;
                const { decimals } = thisTokenInfo!;
                // Note: tokenDocumentUrl and tokenDocumentHash are also available from thisTokenInfo

                // Make sure tokenName does not contain telegram html escape characters
                tokenName = prepareStringForTelegramHTML(tokenName);
                // Make sure tokenName does not contain telegram html escape characters
                tokenTicker = prepareStringForTelegramHTML(tokenTicker);

                // Initialize token outputs (could be receiving or change depending on tx type)
                const tokenOutputs =
                    tokenReceivingOutputs!.size === 0
                        ? tokenChangeOutputs
                        : tokenReceivingOutputs;

                let undecimalizedTokenReceivedAmount = new BigNumber(0);
                for (const tokenReceivedAmount of tokenOutputs!.values()) {
                    undecimalizedTokenReceivedAmount =
                        undecimalizedTokenReceivedAmount.plus(
                            tokenReceivedAmount,
                        );
                }

                tokenSendTxMap.set(tokenId, {
                    sendTxs: 1,
                    tokenName,
                    tokenTicker,
                    decimals,
                    undecimalizedTokenReceivedAmount,
                });
            } else {
                // We do have other txs for this token, increment the tx count and amount sent
                // Initialize token outputs (could be receiving or change depending on tx type)
                const tokenOutputs =
                    tokenReceivingOutputs!.size === 0
                        ? tokenChangeOutputs
                        : tokenReceivingOutputs;

                let undecimalizedTokenReceivedAmount = new BigNumber(0);
                for (const tokenReceivedAmount of tokenOutputs!.values()) {
                    undecimalizedTokenReceivedAmount =
                        undecimalizedTokenReceivedAmount.plus(
                            tokenReceivedAmount,
                        );
                }

                tokenSendTxMap.set(tokenId, {
                    ...tokenSendTxInfo,
                    sendTxs: tokenSendTxInfo.sendTxs + 1,
                    undecimalizedTokenReceivedAmount:
                        tokenSendTxInfo.undecimalizedTokenReceivedAmount.plus(
                            undecimalizedTokenReceivedAmount,
                        ),
                });
            }

            // This parsed tx has info needed to build a tg msg line. Move on to the next one.
            continue;
        }

        if (tokenBurnInfo && tokenInfoMap) {
            // If this is a token burn tx and you have tokenInfoMap
            const { tokenId, actualBurnAtoms } = tokenBurnInfo;

            if (typeof tokenId !== 'undefined' && tokenInfoMap.has(tokenId)) {
                // Some txs may have tokenBurnInfo, but did not get tokenSendInfo
                // e.g. 0bb7e38d7f3968d3c91bba2d7b32273f203bc8b1b486633485f76dc7416a3eca
                // This is a token burn tx but it is not indexed as such and requires more sophisticated burn parsing
                // So, for now, just parse txs like this as XEC sends

                // Get token info from tokenInfoMap
                const thisTokenInfo = tokenInfoMap.get(tokenId);
                let { tokenTicker } = thisTokenInfo!;
                const { decimals } = thisTokenInfo!;

                // Make sure tokenName does not contain telegram html escape characters
                tokenTicker = prepareStringForTelegramHTML(tokenTicker);

                // Calculate true tokenReceivedAmount using decimals
                // Use decimals to calculate the burned amount as string
                const decimalizedTokenBurnAmount =
                    bigNumberAmountToLocaleString(
                        actualBurnAtoms.toString(),
                        decimals,
                    );

                const tokenBurningAddressStr = returnAddressPreview(
                    safeEncodeOutputScript(
                        xecSendingOutputScripts.values().next().value!,
                    ),
                );

                tokenBurnTxTgMsgLines.push(
                    `${emojis.tokenBurn}${tokenBurningAddressStr} <a href="${config.blockExplorer}/tx/${txid}">burned</a> ${decimalizedTokenBurnAmount} <a href="${config.blockExplorer}/tx/${tokenId}">${tokenTicker}</a> `,
                );

                // This parsed tx has a tg msg line. Move on to the next one.
                continue;
            }
        }

        // Txs not parsed above are parsed as xec send txs

        const displayedSentAmount = satsToFormattedValue(
            totalSatsSent,
            xecPrice,
        );

        const displayedTxFee = satsToFormattedValue(txFee, xecPrice);

        // Clone xecReceivingOutputs so that you don't modify unit test mocks
        const xecReceivingAddressOutputs = new Map(xecReceivingOutputs);

        // Throw out OP_RETURN outputs for txs parsed as XEC send txs
        xecReceivingAddressOutputs.forEach((_value, key, map) => {
            if (key.startsWith(opReturn.opReturnPrefix)) {
                map.delete(key);
            }
        });

        // Get address balance emojis for rendered addresses
        // NB you are using xecReceivingAddressOutputs to avoid OP_RETURN outputScripts
        let xecSenderEmoji = '';
        let xecReceiverEmoji = '';

        if (outputScriptInfoMap) {
            // If you have information about address balances, get balance emojis
            const firstXecSendingOutputScript = xecSendingOutputScripts
                .values()
                .next().value;

            if (firstXecSendingOutputScript === TOKEN_SERVER_OUTPUTSCRIPT) {
                cashtabXecRewardTxs += 1;
                cashtabXecRewardsTotalSats += totalSatsSent;
                continue;
            }

            const firstXecReceivingOutputScript = xecReceivingAddressOutputs
                .keys()
                .next().value;
            const xecSenderInfoMap = outputScriptInfoMap.get(
                firstXecSendingOutputScript!,
            );
            xecSenderEmoji =
                typeof xecSenderInfoMap !== 'undefined'
                    ? xecSenderInfoMap.emoji
                    : '';
            const xecReceiverInfoMap = outputScriptInfoMap.get(
                firstXecReceivingOutputScript!,
            );
            xecReceiverEmoji =
                typeof xecReceiverInfoMap !== 'undefined'
                    ? xecReceiverInfoMap.emoji
                    : '';
        }

        let xecSendMsg;
        if (xecReceivingAddressOutputs.size === 0) {
            // self send tx
            // In this case, totalSatsSent has already been assigned to changeAmountSats

            xecSendMsg = `${emojis.xecSend}<a href="${
                config.blockExplorer
            }/tx/${txid}">${displayedSentAmount} for ${displayedTxFee}</a>${
                xecSenderEmoji !== ''
                    ? ` ${xecSenderEmoji} ${
                          xecSendingOutputScripts.size > 1
                              ? `${xecSendingOutputScripts.size} addresses`
                              : returnAddressPreview(
                                    safeEncodeOutputScript(
                                        xecSendingOutputScripts.values().next()
                                            .value!,
                                    ),
                                )
                      } ${config.emojis.arrowRight} ${
                          xecSendingOutputScripts.size > 1
                              ? 'themselves'
                              : 'itself'
                      }`
                    : ''
            }`;
        } else {
            xecSendMsg = `${emojis.xecSend}<a href="${
                config.blockExplorer
            }/tx/${txid}">${displayedSentAmount} for ${displayedTxFee}</a>${
                xecSenderEmoji !== '' || xecReceiverEmoji !== ''
                    ? ` ${xecSenderEmoji}${returnAddressPreview(
                          safeEncodeOutputScript(
                              xecSendingOutputScripts.values().next().value!,
                          ),
                      )} ${config.emojis.arrowRight} ${
                          xecReceivingAddressOutputs.keys().next().value ===
                          xecSendingOutputScripts.values().next().value
                              ? 'itself'
                              : `${xecReceiverEmoji}${returnAddressPreview(
                                    safeEncodeOutputScript(
                                        xecReceivingAddressOutputs.keys().next()
                                            .value!,
                                    ),
                                )}`
                      }${
                          xecReceivingAddressOutputs.size > 1
                              ? ` and ${
                                    xecReceivingAddressOutputs.size - 1
                                } other${
                                    xecReceivingAddressOutputs.size - 1 > 1
                                        ? 's'
                                        : ''
                                }`
                              : ''
                      }`
                    : ''
            }`;
        }

        xecSendTxTgMsgLines.push(xecSendMsg);
    }

    // Build up message as an array, with each line as an entry
    let tgMsg = [];

    // Header
    // <emojis.block><height> | <numTxs> | <miner>
    tgMsg.push(
        `${emojis.block}<a href="${
            config.blockExplorer
        }/block/${hash}">${height}</a> | ${numTxs.toLocaleString('en-US')} tx${
            numTxs > 1 ? `s` : ''
        } | ${prepareStringForTelegramHTML(miner)}`,
    );

    // Halving countdown
    const HALVING_HEIGHT = 840000;
    const blocksLeft = HALVING_HEIGHT - height;
    if (blocksLeft > 0) {
        // countdown
        tgMsg.push(
            `⏰ ${blocksLeft.toLocaleString('en-US')} block${
                blocksLeft !== 1 ? 's' : ''
            } until eCash halving`,
        );
    }
    if (height === HALVING_HEIGHT) {
        tgMsg.push(`🎉🎉🎉 eCash block reward reduced by 50% 🎉🎉🎉`);
    }

    // Staker
    // Staking rewards to <staker>
    if (staker) {
        // Get ParsedStaker
        const parsedStaker = parseStaker(staker, activeStakers);

        // Get fiat amount of staking rwds
        tgMsg.push(
            `${emojis.staker}${satsToFormattedValue(
                staker.reward,
                xecPrice,
            )} to <a href="${config.blockExplorer}/address/${
                staker.staker
            }">${returnAddressPreview(staker.staker)}</a>${
                typeof parsedStaker !== 'undefined'
                    ? ` ${satsToFormattedValue(
                          parsedStaker.stakedSatoshisThisWinner,
                          xecPrice,
                      )} staked (${parsedStaker.oddsThisWinner})`
                    : ''
            }`,
        );
    }

    if (fetchedPrices.length > 0) {
        // Iterate over prices and add a line for each price in the object
        for (let i = 0; i < fetchedPrices.length; i += 1) {
            const { fiat, ticker, price } = fetchedPrices[i];
            const thisFormattedPrice = formatPrice(price, fiat);
            tgMsg.push(
                `1 ${ticker.toString().toUpperCase()} = ${thisFormattedPrice}`,
            );
        }
    }

    // Genesis txs
    if (genesisTxTgMsgLines.length > 0) {
        // Line break for new section
        tgMsg.push('');

        // 1 new eToken created:
        // or
        // <n> new eTokens created:
        tgMsg.push(
            `<b>${genesisTxTgMsgLines.length} new eToken${
                genesisTxTgMsgLines.length > 1 ? `s` : ''
            } created</b>`,
        );

        tgMsg = tgMsg.concat(genesisTxTgMsgLines);
    }

    // Cashtab rewards
    if (cashtabTokenRewards > 0 || cashtabXecRewardTxs > 0) {
        tgMsg.push('');
        tgMsg.push(`<a href="https://cashtab.com/">Cashtab</a>`);
        if (cashtabTokenRewards > 0) {
            // 1 CACHET reward:
            // or
            // <n> CACHET rewards:
            tgMsg.push(
                `<b>${cashtabTokenRewards}</b> <a href="${
                    config.blockExplorer
                }/tx/aed861a31b96934b88c0252ede135cb9700d7649f69191235087a3030e553cb1">CACHET</a> reward${
                    cashtabTokenRewards > 1 ? `s` : ''
                }`,
            );
        }

        // Cashtab XEC rewards
        if (cashtabXecRewardTxs > 0) {
            // 1 new user received 42 XEC
            // or
            // <n> new users received <...>
            tgMsg.push(
                `<b>${cashtabXecRewardTxs}</b> new user${
                    cashtabXecRewardTxs > 1 ? `s` : ''
                } received <b>${satsToFormattedValue(
                    cashtabXecRewardsTotalSats,
                )}</b>`,
            );
        }
    }
    if (tokenSendTxMap.size > 0) {
        // eToken Send txs
        // Line break for new section
        tgMsg.push('');

        // We include a 1-line summary for token send txs for each token ID
        tokenSendTxMap.forEach((tokenSendInfo, tokenId) => {
            const {
                sendTxs,
                tokenName,
                tokenTicker,
                decimals,
                undecimalizedTokenReceivedAmount,
            } = tokenSendInfo;

            // Get decimalized receive amount
            const decimalizedTokenReceivedAmount =
                bigNumberAmountToLocaleString(
                    undecimalizedTokenReceivedAmount.toString(),
                    decimals,
                );

            tgMsg.push(
                `${sendTxs} tx${
                    sendTxs > 1 ? `s` : ''
                } sent ${decimalizedTokenReceivedAmount} <a href="${
                    config.blockExplorer
                }/tx/${tokenId}">${tokenName} (${tokenTicker})</a>`,
            );
        });

        tgMsg = tgMsg.concat(tokenSendTxTgMsgLines);
    }

    if (agoraTxMap.size > 0) {
        tgMsg.push('');
        tgMsg.push(`<b>${emojis.agora}${emojis.token} Agora</b>`);

        agoraTxMap.forEach((agoraInfo, tokenId) => {
            const {
                listTxs,
                relistTxs,
                buyTxs,
                cancelTxs,
                listAtoms,
                buyAtoms,
                buyVolumeSats,
                tokenName,
                tokenTicker,
                decimals,
                exampleTxid,
            } = agoraInfo;

            const tokenLink = `<a href="${config.blockExplorer}/tx/${tokenId}">${tokenName} (${tokenTicker})</a>`;
            const txLink = `<a href="${config.blockExplorer}/tx/${exampleTxid}">`;

            if (listTxs > 0) {
                const decimalizedListAmount = bigNumberAmountToLocaleString(
                    listAtoms.toString(),
                    decimals,
                );
                tgMsg.push(
                    `${emojis.agoraList}${listTxs} tx${
                        listTxs > 1 ? 's' : ''
                    } listed ${decimalizedListAmount} ${tokenLink}`,
                );
            }
            if (relistTxs > 0) {
                const decimalizedRelistAmount = bigNumberAmountToLocaleString(
                    listAtoms.toString(),
                    decimals,
                );
                tgMsg.push(
                    `${emojis.agoraList}${relistTxs} tx${
                        relistTxs > 1 ? 's' : ''
                    } relisted ${decimalizedRelistAmount} ${tokenLink}`,
                );
            }
            if (buyTxs > 0) {
                const decimalizedBuyAmount = bigNumberAmountToLocaleString(
                    buyAtoms.toString(),
                    decimals,
                );
                tgMsg.push(
                    `${emojis.agoraBuy}${buyTxs} tx${
                        buyTxs > 1 ? 's' : ''
                    } sold ${decimalizedBuyAmount} ${tokenLink} for ${txLink}${satsToFormattedValue(
                        buyVolumeSats,
                        xecPrice,
                    )}</a>`,
                );
            }
            if (cancelTxs > 0) {
                tgMsg.push(
                    `${emojis.agoraCancel}${cancelTxs} tx${
                        cancelTxs > 1 ? 's' : ''
                    } canceled ${tokenLink}`,
                );
            }
        });
    }

    // eToken burn txs
    if (tokenBurnTxTgMsgLines.length > 0) {
        // Line break for new section
        tgMsg.push('');

        // 1 eToken burn tx:
        // or
        // <n> eToken burn txs:
        tgMsg.push(
            `<b>${tokenBurnTxTgMsgLines.length} eToken burn tx${
                tokenBurnTxTgMsgLines.length > 1 ? `s` : ''
            }</b>`,
        );

        tgMsg = tgMsg.concat(tokenBurnTxTgMsgLines);
    }

    // OP_RETURN / app txs — count when above threshold, else list individually
    let totalAppTxs = 0;
    for (const group of appTxGroups.values()) {
        totalAppTxs += group.lines.length;
    }
    if (totalAppTxs > 0) {
        // Line break for new section
        tgMsg.push('');

        // App txs
        // or
        // App tx
        tgMsg.push(`<b>${totalAppTxs} app tx${totalAppTxs > 1 ? `s` : ''}</b>`);

        // <appName> : <parsedAppData>
        // Cashtab Msg: This is a Cashtab Msg
        // Or a count line when an app exceeds APP_TX_INDIVIDUAL_DISPLAY_LIMIT
        tgMsg = tgMsg.concat(
            renderAppTxGroups(appTxGroups, APP_TX_INDIVIDUAL_DISPLAY_LIMIT),
        );
    }

    // XEC txs
    const totalXecSendCount = xecSendTxTgMsgLines.length;
    if (totalXecSendCount > 0) {
        // Line break for new section
        tgMsg.push('');

        // Don't show more than config-adjustable amount of these txs
        if (totalXecSendCount > config.xecSendDisplayCount) {
            xecSendTxTgMsgLines = xecSendTxTgMsgLines.slice(
                0,
                config.xecSendDisplayCount,
            );
            xecSendTxTgMsgLines.push(
                `...and <a href="${config.blockExplorer}/block/${hash}">${
                    totalXecSendCount - config.xecSendDisplayCount
                } more</a>`,
            );
        }
        // 1 eCash tx
        // or
        // n eCash txs
        tgMsg.push(
            `<b>${totalXecSendCount} eCash tx${
                totalXecSendCount > 1 ? `s` : ''
            }</b>`,
        );

        tgMsg = tgMsg.concat(xecSendTxTgMsgLines);
    }

    return splitOverflowTgMsg(tgMsg);
};

/**
 * Guess the reason why an block was invalidated by avalanche
 * @param {ChronikClient} chronik
 * @param {number} blockHeight
 * @param {object} coinbaseData
 * @param {object} memoryCache
 * @returns {string} reason
 */
export const guessRejectReason = async (
    chronik: ChronikClient,
    blockHeight: number,
    coinbaseData: CoinbaseData,
    memoryCache: MemoryCache,
): Promise<string | undefined> => {
    // Let's guess the reject reason by looking for the common cases in order:
    //  1. Missing the miner fund output
    //  2. Missing the staking reward output
    //  3. Wrong staking reward winner
    //  4. Normal orphan (another block exists at the same height)
    //  5. RTT rejection
    if (typeof coinbaseData === 'undefined') {
        return undefined;
    }

    // 1. Missing the miner fund output
    // This output is a constant so it's easy to look for
    let hasMinerFundOuptut = false;
    for (let i = 0; i < coinbaseData.outputs.length; i += 1) {
        if (coinbaseData.outputs[i].outputScript === IFP_OUTPUTSCRIPT) {
            hasMinerFundOuptut = true;
            break;
        }
    }
    if (!hasMinerFundOuptut) {
        return 'missing miner fund output';
    }

    // 2. Missing the staking reward output
    // We checked for missing miner fund output already, so if there are
    // fewer than 3 outputs we are sure the staking reward is missing
    if (coinbaseData.outputs.length < 3) {
        return 'missing staking reward output';
    }

    // 3. Wrong staking reward winner
    const expectedWinner: undefined | { address: string; scriptHex: string } =
        await memoryCache.get(`${blockHeight}`);
    // We might have failed to fetch the expected winner for this block, in
    // which case we can't determine if staking reward is the likely cause.
    if (typeof expectedWinner !== 'undefined') {
        const { address, scriptHex } = expectedWinner;

        let stakingRewardOutputIndex = -1;
        for (let i = 0; i < coinbaseData.outputs.length; i += 1) {
            if (coinbaseData.outputs[i].outputScript === scriptHex) {
                stakingRewardOutputIndex = i;
                break;
            }
        }

        // We didn't find the expected staking reward output
        if (stakingRewardOutputIndex < 0) {
            const wrongWinner = getStakerFromCoinbaseTx(
                blockHeight,
                coinbaseData.outputs,
            );

            if (wrongWinner !== false) {
                // Try to show the eCash address and fallback to script hex
                // if it is not possible.
                if (typeof address !== 'undefined') {
                    try {
                        const wrongWinnerAddress = encodeOutputScript(
                            wrongWinner.staker,
                        );
                        return `wrong staking reward payout (${wrongWinnerAddress} instead of ${address})`;
                    } catch {
                        // Fallthrough
                    }
                }

                return `wrong staking reward payout (${wrongWinner.staker} instead of ${scriptHex})`;
            }
        }
    }

    // 4. Normal orphan (another block exists at the same height)
    // If chronik returns a block at the same height, assume it orphaned
    // the current invalidated block. It's very possible the block is not
    // finalized yet so we have no better way to check it's actually what
    // happened.
    try {
        const blockAtSameHeight = await chronik.block(blockHeight);
        return `orphaned by block ${blockAtSameHeight.blockInfo.hash}`;
    } catch {
        // Block not found, keep guessing
    }

    // 5. RTT rejection
    // FIXME There is currently no way to determine if the block was
    // rejected due to RTT violation.

    return 'unknown';
};

interface AdditionalActionParams {
    volume: bigint;
}

/**
 * Initialize action data for a token if not yet intialized
 * Update action count if initialized
 * @param tokenActionMap
 * @param existingAction result from tokenActionMap.get(tokenId)
 * @param tokenId
 * @param action
 * @param additionalActionParams other info about this particular action, if present
 */
export const initializeOrIncrementTokenData = (
    tokenActionMap: Map<string, TokenActions>,
    existingActions: undefined | TokenActions,
    tokenId: string,
    action: TrackedTokenAction,
    additionalActionParams?: AdditionalActionParams,
) => {
    if (typeof existingActions === 'undefined') {
        return tokenActionMap.set(tokenId, {
            [action]: {
                count: 1,
                ...additionalActionParams,
            },
            actionCount: 1,
        });
    }
    // Build data to set
    const incrementedTokenActions = {
        ...existingActions,
        [action]: {
            ...existingActions[action],
            count:
                typeof existingActions[action]?.count !== 'undefined'
                    ? existingActions[action]!.count! + 1
                    : 1,
        },
        actionCount: existingActions.actionCount + 1,
    };
    if (
        action === TrackedTokenAction.Buy &&
        typeof additionalActionParams !== 'undefined'
    ) {
        const existingBuyAction =
            incrementedTokenActions[TrackedTokenAction.Buy];

        const existingVolume = existingBuyAction?.volume;

        // increment volume
        existingBuyAction!.volume =
            typeof existingVolume === 'undefined'
                ? additionalActionParams.volume
                : existingVolume + additionalActionParams.volume;
    }

    tokenActionMap.set(tokenId, incrementedTokenActions);
};

/**
 * Summarize an arbitrary array of chronik txs
 * Different logic vs "per block" herald msgs, as we are looking to
 * get meaningful info from more txs
 * We are interested in what txs were like over a certain time period
 * Not details of a particular block
 *
 * TODO
 * Biggest tx
 * Highest fee
 * Token dex volume
 * Biggest token sales
 * Whale alerts
 *
 * @param now unix timestamp in seconds
 * @param txs array of CONFIRMED Txs
 * @param tokenInfoMap tokenId => genesisInfo
 * @param agoraTokensMaxRender how many agora tokens to render, useful for showing more or less info
 * @param nonAgoraTokensMaxRender same for non-agora token actions. this info is less interesting in the summary.
 * @param statistics Statistics from PriceFetcher.stats
 * @param activeStakers
 */
export const summarizeTxHistory = (
    now: number,
    txs: Tx[],
    tokenInfoMap: false | Map<string, GenesisInfo>,
    agoraTokensMaxRender: number,
    nonAgoraTokensMaxRender: number,
    statistics: Statistics | null,
    activeStakers?: CoinDanceStaker[],
): string[] => {
    const xecPriceUsd =
        statistics !== null ? statistics.currentPrice : undefined;

    // Throw out any unconfirmed txs
    txs = txs.filter(tx => typeof tx.block !== 'undefined');

    // Sort by blockheight
    txs.sort((a, b) => a.block!.height - b.block!.height);
    const txCount = txs.length;
    // Get covered blocks
    // Note we add 1 as we include the block at index 0
    const blockCount =
        txs[txCount - 1].block!.height - txs[0].block!.height + 1;

    // Get theoretical max capacity of the network for this block count
    const BLOCK_SIZE_SOFT_LIMIT_MB = 32;
    const BYTES_PER_KB = 1024;
    const KB_PER_MB = 1024;
    const MAX_BLOCK_SIZE_BYTES =
        BLOCK_SIZE_SOFT_LIMIT_MB * KB_PER_MB * BYTES_PER_KB;

    const availableCapacityBytes = blockCount * MAX_BLOCK_SIZE_BYTES;

    // Initialize objects useful for summarizing data

    // miner => blocks found
    const minerMap = new Map();

    // miner pools where we can parse individual miners
    let viaBtcBlocks = 0;
    const viabtcMinerMap = new Map();

    // stakerOutputScript => {count, reward}
    const stakerMap: Map<string, { count: number; reward: bigint }> = new Map();

    // TODO more info about send txs
    // inputs[0].outputScript => {count, satoshisSent}
    // senderMap

    // lokad name => count
    const appTxMap = new Map();

    let totalStakingRewardSats = 0n;
    let cashtabXecRewardCount = 0;
    let cashtabXecRewardSats = 0n;
    let cashtabCachetRewardCount = 0;
    let binanceWithdrawalCount = 0;
    let binanceWithdrawalSats = 0n;
    let coinexWithdrawalCount = 0;
    let coinexWithdrawalSats = 0n;

    let blitzchipsTxCount = 0;
    let everydayjackpotTxCount = 0;

    let fungibleTokenTxs = 0;
    let appTxs = 0;
    let unknownLokadTxs = 0;

    // tokenId => {info, list, cancel, buy, adPrep, send, burn, mint, genesis: {genesisQty: <>, hasBaton: <>}}
    const tokenActions = new Map();
    let invalidTokenEntries = 0;
    let nftNonAgoraTokenEntries = 0;
    let mintVaultTokenEntries = 0;

    let newSlpTokensFixedSupply = 0;
    let newSlpTokensVariableSupply = 0;

    // Nft vars
    const nftActions = new Map();
    const nftAgoraActions = new Map();
    const uniqueAgoraNfts = new Set();
    const uniqueNonAgoraNfts = new Set();
    let agoraOneshotTxs = 0;
    let nftMints = 0;

    // Agora vars
    let agoraTxs = 0;
    const agoraActions: Map<string, TokenActions> = new Map();
    let oneshotVolumeSatoshis = 0n;
    let partialVolumeSatoshis = 0n;

    // Token reference
    // We have this in tokenInfoMap, but it's easier to set and access here
    const tokenTypeMap: Map<string, SlpTokenType_Type | AlpTokenType_Type> =
        new Map();

    let utilizedCapacityBytes = 0;
    for (const tx of txs) {
        const { inputs, outputs, block, tokenEntries, isCoinbase, size } = tx;
        utilizedCapacityBytes += size;

        if (isCoinbase) {
            // Coinbase tx - get miner and staker info
            const miner = getMinerFromCoinbaseTx(
                tx.inputs[0].inputScript,
                outputs,
                miners,
                block!.height!,
            );
            if (miner.includes('ViaBTC')) {
                viaBtcBlocks += 1;
                // ViaBTC pool miner
                const blocksFoundThisViaMiner = viabtcMinerMap.get(miner);
                if (typeof blocksFoundThisViaMiner === 'undefined') {
                    viabtcMinerMap.set(miner, 1);
                } else {
                    viabtcMinerMap.set(miner, blocksFoundThisViaMiner + 1);
                }
            } else {
                // Other miner
                const blocksFoundThisMiner = minerMap.get(miner);
                if (typeof blocksFoundThisMiner === 'undefined') {
                    minerMap.set(miner, 1);
                } else {
                    minerMap.set(miner, blocksFoundThisMiner + 1);
                }
            }

            const stakerInfo = getStakerFromCoinbaseTx(block!.height, outputs);
            if (stakerInfo) {
                // The coinbase tx may have no staker
                // In thise case, we do not have any staking info to update

                const { staker, reward } = stakerInfo;

                totalStakingRewardSats += reward;

                const stakingRewardsThisStaker = stakerMap.get(staker);
                if (typeof stakingRewardsThisStaker === 'undefined') {
                    stakerMap.set(staker, { count: 1, reward });
                } else {
                    stakingRewardsThisStaker.reward += reward;
                    stakingRewardsThisStaker.count += 1;
                }
            }
            // No further analysis for this tx
            continue;
        }

        const senderOutputScript = inputs[0].outputScript;
        // Count txs to/from game addresses (by address, not EMPP)
        // Txs from these addresses have senderOutputScript; txs to them have it in outputs

        if (
            senderOutputScript === BLITZCHIPS_OUTPUTSCRIPT ||
            outputs.some(o => o.outputScript === BLITZCHIPS_OUTPUTSCRIPT)
        ) {
            blitzchipsTxCount += 1;
        }
        if (
            senderOutputScript === EVERYDAYJACKPOT_OUTPUTSCRIPT ||
            outputs.some(o => o.outputScript === EVERYDAYJACKPOT_OUTPUTSCRIPT)
        ) {
            everydayjackpotTxCount += 1;
        }

        // App tx parsing
        const firstOutputScript = outputs[0].outputScript;
        if (firstOutputScript.startsWith(opReturn.opReturnPrefix)) {
            const script = new Script(fromHex(firstOutputScript));
            const emppPushes = parseEmppScript(script);
            if (emppPushes !== undefined && tokenEntries.length > 0) {
                // Token txs with EMPP: look for known app lokads (e.g. Overmind XOVM)
                for (const push of emppPushes) {
                    if (push.length >= 4) {
                        // If the push is long enough to include a lokad (4-bytes)
                        const lokadId = toHex(push.slice(0, 4));
                        if (lokadMap.has(lokadId)) {
                            appTxs += 1;
                            const countThisLokad = appTxMap.get(lokadId);
                            appTxMap.set(
                                lokadId,
                                typeof countThisLokad === 'undefined'
                                    ? 1
                                    : countThisLokad + 1,
                            );
                        }
                    }
                }
            } else if (
                tokenEntries.length === 0 &&
                firstOutputScript.startsWith('6a04') &&
                firstOutputScript.length >= 12
            ) {
                // Extract lokad id from a non-EMPP OP_RETURN, i.e. first 4-bytes (8 chars) after 6a04 outputScript
                appTxs += 1;
                const lokadId = firstOutputScript.slice(4, 12);
                const countThisLokad = appTxMap.get(lokadId);
                appTxMap.set(
                    lokadId,
                    typeof countThisLokad === 'undefined'
                        ? 1
                        : countThisLokad + 1,
                );
            }
        }

        if (senderOutputScript === TOKEN_SERVER_OUTPUTSCRIPT) {
            // If this tx was sent by token-server
            if (tokenEntries.length > 0) {
                // We assume all token txs sent by token-server are CACHET rewards
                // CACHET reward
                cashtabCachetRewardCount += 1;
            } else {
                // XEC rwd
                cashtabXecRewardCount += 1;
                for (const output of outputs) {
                    const { sats, outputScript } = output;
                    if (outputScript !== TOKEN_SERVER_OUTPUTSCRIPT) {
                        cashtabXecRewardSats += sats;
                    }
                }
            }
            // No further analysis for this tx
            continue;
        }
        if (senderOutputScript === BINANCE_OUTPUTSCRIPT) {
            // Tx sent by Binance
            // Make sure it's not just a utxo consolidation
            for (const output of outputs) {
                const { sats, outputScript } = output;
                if (outputScript !== BINANCE_OUTPUTSCRIPT) {
                    // If we have an output that is not sending to the binance hot wallet
                    // Increment total value amount withdrawn
                    binanceWithdrawalSats += sats;
                    // We also call this a withdrawal
                    // Note that 1 tx from the hot wallet may include more than 1 withdrawal
                    binanceWithdrawalCount += 1;
                }
            }
        }
        if (senderOutputScript === COINEX_OUTPUTSCRIPT) {
            // Tx sent by CoinEx
            // Make sure it's not just a utxo consolidation
            for (const output of outputs) {
                const { sats, outputScript } = output;
                if (outputScript !== COINEX_OUTPUTSCRIPT) {
                    // If we have an output that is not sending to the coinex hot wallet
                    // Increment total value amount withdrawn
                    coinexWithdrawalSats += sats;
                    // We also call this a withdrawal
                    // Note that 1 tx from the hot wallet may include more than 1 withdrawal
                    coinexWithdrawalCount += 1;
                }
            }
        }

        // Other token actions
        if (tokenEntries.length > 0) {
            for (const tokenEntry of tokenEntries) {
                // Get the tokenId
                // Note that groupTokenId is only defined for NFT child
                const {
                    tokenId,
                    tokenType,
                    txType,
                    groupTokenId,
                    isInvalid,
                    actualBurnAtoms,
                } = tokenEntry;
                const { type } = tokenType;
                if (type == 'UNKNOWN') {
                    // TODO handle unknown protocol types
                    invalidTokenEntries += 1;
                    // Log to console so if we see this tx, we can analyze it for parsing
                    console.info(
                        `Unparsed unknown protocol tokenEntry in tx: ${tx.txid}`,
                    );
                    // No other parsing for this tokenEntry
                    continue;
                }

                tokenTypeMap.set(tokenId, type);

                if (isInvalid) {
                    // TODO find this for test tx
                    invalidTokenEntries += 1;
                    // Log to console so if we see this tx, we can analyze it for parsing
                    console.info(
                        `Unparsed isInvalid tokenEntry in tx: ${tx.txid}`,
                    );
                    // No other parsing for this tokenEntry
                    continue;
                }

                if (type === 'SLP_TOKEN_TYPE_MINT_VAULT') {
                    // TODO mint valt parsing
                    mintVaultTokenEntries += 1;
                    // Log to console so if we see this tx, we can analyze it for parsing
                    console.info(
                        `Unparsed SLP_TOKEN_TYPE_MINT_VAULT tokenEntry in tx: ${tx.txid}`,
                    );
                    // No other parsing for this tokenEntry
                    continue;
                }

                if (type === 'SLP_TOKEN_TYPE_NFT1_CHILD') {
                    if (typeof groupTokenId === 'undefined') {
                        // Should never happen
                        invalidTokenEntries += 1;
                        // Log to console so if we see this tx, we can analyze it for parsing
                        console.info(
                            `Unparsed SLP_TOKEN_TYPE_NFT1_CHILD with undefined groupTokenId: ${tx.txid}`,
                        );
                        // No other parsing for this tokenEntry
                        continue;
                    }
                    // Note that we organize all NFT1 children by their collection for herald purposes
                    // Parse NFT child tx

                    switch (txType) {
                        case 'NONE': {
                            invalidTokenEntries += 1;
                            // Log to console so if we see this tx, we can analyze it for parsing
                            console.info(
                                `Unparsed SLP_TOKEN_TYPE_NFT1_CHILD txType NONE tokenEntry in tx: ${tx.txid}`,
                            );
                            // No other parsing for this tokenEntry
                            continue;
                        }
                        case 'UNKNOWN': {
                            invalidTokenEntries += 1;
                            // Log to console so if we see this tx, we can analyze it for parsing
                            console.info(
                                `Unparsed SLP_TOKEN_TYPE_NFT1_CHILD txType UNKNOWN tokenEntry in tx: ${tx.txid}`,
                            );
                            // No other parsing for this tokenEntry
                            continue;
                        }
                        case 'GENESIS': {
                            // NFT1 NFTs have special genesis, in that they burn 1 of the group
                            // their txType is still genesis
                            // For the herald, these are better represented as "NFT mints" than
                            // "NFT1 Child Genesis"
                            // But coding side, we organize them this way
                            nftMints += 1;
                            nftNonAgoraTokenEntries += 1;

                            // See if we already have tokenActions at this tokenId
                            const existingNftActions =
                                nftActions.get(groupTokenId);
                            initializeOrIncrementTokenData(
                                nftActions,
                                existingNftActions,
                                groupTokenId,
                                TrackedTokenAction.Genesis,
                            );
                            uniqueNonAgoraNfts.add(tokenId);
                            // No further parsing for this token entry
                            continue;
                        }
                        case 'SEND': {
                            // SEND may be Agora ONESHOT or Burn
                            const existingNftActions =
                                nftActions.get(groupTokenId);
                            const existingNftAgoraActions =
                                nftAgoraActions.get(groupTokenId);

                            // For now, we assume that any p2sh token input is agora buy/cancel
                            // and any p2sh token output is an ad setup tx
                            // No other known cases of p2sh for token txs on ecash today
                            // tho multisig is possible, no supporting wallets

                            let isAgoraBuySellList = false;
                            for (const input of inputs) {
                                if (typeof input.token !== 'undefined') {
                                    const { outputScript, inputScript } = input;
                                    // A token input that is p2sh may be
                                    // a listing, an ad setup, a buy, or a cancel
                                    try {
                                        const { type } =
                                            getTypeAndHashFromOutputScript(
                                                outputScript!,
                                            );
                                        if (type === 'p2sh') {
                                            // Note that a ONESHOT agora tx does not necessarily
                                            // have 0441475230 in the inputscript
                                            // But we do not have any other p2sh token input txs, so parse

                                            // Agora tx
                                            // For now, we know all listing txs only have a single p2sh input

                                            if (inputs.length === 1) {
                                                // Agora ONESHOT listing in collection groupTokenId
                                                initializeOrIncrementTokenData(
                                                    nftAgoraActions,
                                                    existingNftAgoraActions,
                                                    groupTokenId,
                                                    TrackedTokenAction.List,
                                                );
                                                isAgoraBuySellList = true;
                                                // Stop processing inputs for this tx
                                                break;
                                            }
                                            // Check if this is a cancellation
                                            // See agora.ts from ecash-agora lib
                                            // For now, I don't think it makes sense to have an 'isCanceled' method from ecash-agora
                                            // This is a pretty specific application
                                            const ops = scriptOps(
                                                new Script(
                                                    fromHex(inputScript),
                                                ),
                                            );
                                            // isCanceled is always the last pushop (before redeemScript)
                                            const opIsCanceled =
                                                ops[ops.length - 2];

                                            const isCanceled =
                                                opIsCanceled === OP_0;

                                            if (isCanceled) {
                                                // Agora ONESHOT cancel in collection groupTokenId
                                                initializeOrIncrementTokenData(
                                                    nftAgoraActions,
                                                    existingNftAgoraActions,
                                                    groupTokenId,
                                                    TrackedTokenAction.Cancel,
                                                );
                                                isAgoraBuySellList = true;
                                                // Stop processing inputs for this tx
                                                break;
                                            } else {
                                                // Agora ONESHOT purchase

                                                // ONESHOT purchases include the purchase price at the
                                                // 1-indexed output
                                                let volumeSatoshisThisBuy = 0n;
                                                if (tx.outputs.length >= 2) {
                                                    volumeSatoshisThisBuy =
                                                        tx.outputs[1].sats;
                                                    oneshotVolumeSatoshis +=
                                                        volumeSatoshisThisBuy;
                                                } else {
                                                    // Should never happen. Log to review if we see this.
                                                    console.error(
                                                        `ONESHOT buy of unexpected type. txid: ${tx.txid}`,
                                                    );
                                                }

                                                initializeOrIncrementTokenData(
                                                    nftAgoraActions,
                                                    existingNftAgoraActions,
                                                    groupTokenId,
                                                    TrackedTokenAction.Buy,
                                                    {
                                                        volume: volumeSatoshisThisBuy,
                                                    },
                                                );
                                                isAgoraBuySellList = true;
                                                // Stop processing inputs for this tx
                                                break;
                                            }
                                        }
                                    } catch {
                                        console.error(
                                            `Error in getTypeAndHashFromOutputScript(${outputScript}) from txid ${tx.txid}`,
                                        );
                                        // Do not parse it as an agora tx
                                    }
                                    // We don't need to find any other inputs for this case
                                    break;
                                }
                            }
                            if (isAgoraBuySellList) {
                                agoraOneshotTxs += 1;
                                uniqueAgoraNfts.add(tokenId);
                                // We have already processed this token tx
                                continue;
                            }

                            // Check for ad prep tx
                            let isAdPrep = false;
                            for (const output of outputs) {
                                if (typeof output.token !== 'undefined') {
                                    const { outputScript } = output;
                                    // We assume a p2sh token output is an ad setup tx
                                    // No other known use cases at the moment
                                    try {
                                        const { type } =
                                            getTypeAndHashFromOutputScript(
                                                outputScript,
                                            );

                                        if (type === 'p2sh') {
                                            // Agora ONESHOT ad setup tx for collection groupTokenId
                                            initializeOrIncrementTokenData(
                                                nftAgoraActions,
                                                existingNftAgoraActions,
                                                groupTokenId,
                                                TrackedTokenAction.AdPrep,
                                            );
                                            isAdPrep = true;
                                            break;
                                            // Stop iterating over outputs
                                        }
                                    } catch {
                                        console.error(
                                            `Error in getTypeAndHashFromOutputScript(${outputScript}) for output from txid ${tx.txid}`,
                                        );
                                        // Do not parse it as an agora tx
                                    }
                                }
                            }
                            if (isAdPrep) {
                                agoraOneshotTxs += 1;
                                uniqueAgoraNfts.add(tokenId);
                                // We have processed this tx as an Agora Ad setup tx
                                // No further processing
                                continue;
                            }

                            if (actualBurnAtoms !== 0n) {
                                nftNonAgoraTokenEntries += 1;
                                // Parse as burn
                                // Note this is not currently supported in Cashtab
                                initializeOrIncrementTokenData(
                                    nftActions,
                                    existingNftActions,
                                    groupTokenId,
                                    TrackedTokenAction.Burn,
                                );
                                uniqueNonAgoraNfts.add(tokenId);
                                // No further parsing
                                continue;
                            }

                            // Parse as send
                            initializeOrIncrementTokenData(
                                nftActions,
                                existingNftActions,
                                groupTokenId,
                                TrackedTokenAction.Send,
                            );
                            nftNonAgoraTokenEntries += 1;
                            uniqueNonAgoraNfts.add(tokenId);
                            // No further parsing for this tokenEntry
                            continue;
                        }
                        case 'MINT': {
                            // We do not expect to see any MINT txs for NFT1 children
                            // Some confusion as what crypto colloquially calls an "NFT Mint"
                            // is NOT this type of mint, but a genesis tx
                            // Run the map anyway in case we get it
                            invalidTokenEntries += 1;
                            // Log to console so if we see this tx, we can analyze it for parsing
                            console.info(
                                `Unparsed SLP_TOKEN_TYPE_NFT1_CHILD txType MINT tokenEntry in tx: ${tx.txid}`,
                            );
                            const existingNftActions =
                                nftActions.get(groupTokenId);
                            initializeOrIncrementTokenData(
                                nftActions,
                                existingNftActions,
                                tokenId,
                                TrackedTokenAction.Mint,
                            );
                            uniqueNonAgoraNfts.add(tokenId);
                            // No further parsing for this tokenEntry
                            continue;
                        }
                        case 'BURN': {
                            const existingNftActions = nftActions.get(tokenId);
                            initializeOrIncrementTokenData(
                                nftActions,
                                existingNftActions,
                                tokenId,
                                TrackedTokenAction.Burn,
                            );
                            nftNonAgoraTokenEntries += 1;
                            uniqueNonAgoraNfts.add(tokenId);
                            // No further parsing for this tokenEntry
                            continue;
                        }
                        default:
                            // Can we get here?
                            // Log for analysis if it happens
                            invalidTokenEntries += 1;
                            console.info(
                                `Switch default token action for SLP_TOKEN_TYPE_NFT1_CHILD in tx: ${tx.txid}`,
                            );
                            // No further analysis this tokenEntry
                            continue;
                    }
                }
                if (
                    type === 'SLP_TOKEN_TYPE_FUNGIBLE' ||
                    type === 'ALP_TOKEN_TYPE_STANDARD'
                ) {
                    fungibleTokenTxs += 1;
                    switch (txType) {
                        case 'NONE': {
                            invalidTokenEntries += 1;
                            // Log to console so if we see this tx, we can analyze it for parsing
                            console.info(
                                `Unparsed SLP_TOKEN_TYPE_FUNGIBLE txType NONE tokenEntry in tx: ${tx.txid}`,
                            );
                            // No other parsing for this tokenEntry
                            continue;
                        }
                        case 'UNKNOWN': {
                            invalidTokenEntries += 1;
                            // Log to console so if we see this tx, we can analyze it for parsing
                            console.info(
                                `Unparsed SLP_TOKEN_TYPE_FUNGIBLE txType UNKNOWN tokenEntry in tx: ${tx.txid}`,
                            );
                            // No other parsing for this tokenEntry
                            continue;
                        }
                        case 'GENESIS': {
                            const genesis = {
                                atoms: 0n,
                                hasBaton: false,
                            };
                            // See if we already have tokenActions at this tokenId
                            const existingActions = tokenActions.get(tokenId);
                            for (const output of outputs) {
                                if (typeof output.token !== 'undefined') {
                                    if (output.token.tokenId === tokenId) {
                                        // Per spec, SLP 1 genesis qty is always at output index 1
                                        // But we iterate over all outputs to check for mint batons
                                        // ALP spec includes mint batons first and qty after, so makes sense
                                        // to check them all
                                        const { atoms, isMintBaton } =
                                            output.token;
                                        if (isMintBaton) {
                                            genesis.hasBaton = true;
                                        } else {
                                            genesis.atoms = atoms;
                                        }
                                    }
                                    // We do not use initializeOrIncrementTokenData here
                                    // genesis does not follow the same structure
                                    // Count is not important but we have more info for genesis
                                    tokenActions.set(
                                        tokenId,
                                        typeof existingActions === 'undefined'
                                            ? { genesis, actionCount: 1 }
                                            : {
                                                  ...existingActions,
                                                  genesis,
                                                  actionCount:
                                                      existingActions.actionCount +
                                                      1,
                                              },
                                    );
                                    // No further parsing for this tokenEntry
                                    continue;
                                }
                            }
                            if (genesis.hasBaton === true) {
                                newSlpTokensVariableSupply += 1;
                            } else {
                                newSlpTokensFixedSupply += 1;
                            }
                            break;
                        }
                        case 'SEND': {
                            // SEND may be Agora or Burn
                            const existingTokenActions =
                                tokenActions.get(tokenId);
                            const existingAgoraActions =
                                agoraActions.get(tokenId);

                            const parsedAgoraTx = parseAgoraTx(tx);
                            if (
                                typeof parsedAgoraTx !== 'undefined' &&
                                parsedAgoraTx.tokenId === tokenId
                            ) {
                                switch (parsedAgoraTx.action) {
                                    case 'OFFER':
                                    case 'RELIST':
                                        initializeOrIncrementTokenData(
                                            agoraActions,
                                            existingAgoraActions,
                                            tokenId,
                                            TrackedTokenAction.List,
                                        );
                                        break;
                                    case 'BUY': {
                                        const volumeSatoshisThisBuy =
                                            parsedAgoraTx.price ?? 0n;
                                        if (volumeSatoshisThisBuy > 0n) {
                                            partialVolumeSatoshis +=
                                                volumeSatoshisThisBuy;
                                        }
                                        initializeOrIncrementTokenData(
                                            agoraActions,
                                            existingAgoraActions,
                                            tokenId,
                                            TrackedTokenAction.Buy,
                                            {
                                                volume: volumeSatoshisThisBuy,
                                            },
                                        );
                                        break;
                                    }
                                    case 'CANCEL':
                                        initializeOrIncrementTokenData(
                                            agoraActions,
                                            existingAgoraActions,
                                            tokenId,
                                            TrackedTokenAction.Cancel,
                                        );
                                        break;
                                }
                                agoraTxs += 1;
                                continue;
                            }

                            // For now, we assume that any p2sh token input is agora buy/cancel
                            // and any p2sh token output is an ad setup tx
                            // No other known cases of p2sh for token txs on ecash today
                            // tho multisig is possible, no supporting wallets

                            // mb parse for ad setup first, which is p2sh output?

                            let isAgoraBuySellList = false;
                            for (const input of inputs) {
                                if (typeof input.token !== 'undefined') {
                                    const { outputScript, inputScript } = input;
                                    // A token input that is p2sh may be
                                    // an SLP listing, a buy, or a cancel
                                    try {
                                        const addrType =
                                            getTypeAndHashFromOutputScript(
                                                outputScript!,
                                            ).type;
                                        if (addrType === 'p2sh') {
                                            // We are only parsing SLP agora txs here
                                            // An SLP Agora listing will have AGR0 lokad in input script
                                            const AGORA_LOKAD = '41475230';

                                            if (
                                                inputScript.includes(
                                                    AGORA_LOKAD,
                                                )
                                            ) {
                                                if (
                                                    inputs.length === 1 &&
                                                    type ===
                                                        'SLP_TOKEN_TYPE_FUNGIBLE'
                                                ) {
                                                    // Agora tx
                                                    // For now, we know all SLP_TOKEN_TYPE_FUNGIBLE listing txs only have a single p2sh input
                                                    // Agora listing
                                                    initializeOrIncrementTokenData(
                                                        agoraActions,
                                                        existingAgoraActions,
                                                        tokenId,
                                                        TrackedTokenAction.List,
                                                    );
                                                    isAgoraBuySellList = true;
                                                    // Stop processing inputs for this tx
                                                    break;
                                                }
                                                // Check if this is a cancellation
                                                // See agora.ts from ecash-agora lib
                                                // For now, I don't think it makes sense to have an 'isCanceled' method from ecash-agora
                                                // This is a pretty specific application
                                                const ops = scriptOps(
                                                    new Script(
                                                        fromHex(inputScript),
                                                    ),
                                                );
                                                // isCanceled is always the last pushop (before redeemScript)
                                                const opIsCanceled =
                                                    ops[ops.length - 2];

                                                const isCanceled =
                                                    opIsCanceled === OP_0;

                                                if (isCanceled) {
                                                    // Agora cancel
                                                    initializeOrIncrementTokenData(
                                                        agoraActions,
                                                        existingAgoraActions,
                                                        tokenId,
                                                        TrackedTokenAction.Cancel,
                                                    );
                                                    isAgoraBuySellList = true;
                                                    // Stop processing inputs for this tx
                                                    break;
                                                } else {
                                                    // Agora partial purchase

                                                    // Partial purchases include the purchase price at the
                                                    // 1-indexed output
                                                    let volumeSatoshisThisBuy =
                                                        0n;
                                                    if (
                                                        tx.outputs.length >= 2
                                                    ) {
                                                        volumeSatoshisThisBuy =
                                                            tx.outputs[1].sats;
                                                        partialVolumeSatoshis +=
                                                            volumeSatoshisThisBuy;
                                                    } else {
                                                        // Should never happen. Log to review if we see this.
                                                        console.error(
                                                            `PARTIAL buy of unexpected type. txid: ${tx.txid}`,
                                                        );
                                                    }

                                                    initializeOrIncrementTokenData(
                                                        agoraActions,
                                                        existingAgoraActions,
                                                        tokenId,
                                                        TrackedTokenAction.Buy,
                                                        {
                                                            volume: volumeSatoshisThisBuy,
                                                        },
                                                    );
                                                    isAgoraBuySellList = true;
                                                    // Stop processing inputs for this tx
                                                    break;
                                                }
                                            }
                                        }
                                    } catch {
                                        console.error(
                                            `Error in getTypeAndHashFromOutputScript(${outputScript}) from txid ${tx.txid}`,
                                        );
                                        // Do not parse it as an agora tx
                                    }
                                    // We don't need to find any other inputs for this case
                                    break;
                                }
                            }
                            if (isAgoraBuySellList) {
                                agoraTxs += 1;
                                // We have already processed this token tx
                                continue;
                            }

                            // Check for ad prep tx
                            let isAdPrep = false;
                            // Only SLP1 has ad prep txs
                            if (type === 'SLP_TOKEN_TYPE_FUNGIBLE') {
                                for (const output of outputs) {
                                    if (typeof output.token !== 'undefined') {
                                        const { outputScript } = output;
                                        // We assume a p2sh token output for SLP 1 fungible is an ad setup tx
                                        // No other known use cases at the moment
                                        try {
                                            const addrType =
                                                getTypeAndHashFromOutputScript(
                                                    outputScript,
                                                ).type;
                                            if (addrType === 'p2sh') {
                                                // Agora ad setup tx for SLP1
                                                initializeOrIncrementTokenData(
                                                    agoraActions,
                                                    existingAgoraActions,
                                                    tokenId,
                                                    TrackedTokenAction.AdPrep,
                                                );
                                                isAdPrep = true;
                                                break;
                                                // Stop iterating over outputs
                                            }
                                        } catch {
                                            console.error(
                                                `Error in getTypeAndHashFromOutputScript(${outputScript}) for output from txid ${tx.txid}`,
                                            );
                                            // Do not parse it as an agora tx
                                        }
                                    }
                                }
                            }

                            if (isAdPrep) {
                                agoraTxs += 1;
                                // We have processed this tx as an Agora Ad setup tx
                                // No further processing
                                continue;
                            }

                            // Parse as burn
                            if (actualBurnAtoms !== 0n) {
                                initializeOrIncrementTokenData(
                                    tokenActions,
                                    existingTokenActions,
                                    tokenId,
                                    TrackedTokenAction.Burn,
                                );
                                // No further parsing
                                continue;
                            }

                            // Parse as send
                            initializeOrIncrementTokenData(
                                tokenActions,
                                existingTokenActions,
                                tokenId,
                                TrackedTokenAction.Send,
                            );
                            // No further parsing for this tokenEntry
                            continue;
                        }
                        case 'MINT': {
                            const existingTokenActions =
                                tokenActions.get(tokenId);
                            initializeOrIncrementTokenData(
                                tokenActions,
                                existingTokenActions,
                                tokenId,
                                TrackedTokenAction.Mint,
                            );
                            // No further parsing for this tokenEntry
                            continue;
                        }
                        case 'BURN': {
                            const existingTokenActions =
                                tokenActions.get(tokenId);
                            initializeOrIncrementTokenData(
                                tokenActions,
                                existingTokenActions,
                                tokenId,
                                TrackedTokenAction.Burn,
                            );
                            // No further parsing for this tokenEntry
                            continue;
                        }
                        default:
                            // Can we get here?
                            // Log for analysis if it happens
                            invalidTokenEntries += 1;
                            console.info(
                                `Switch default token action in tx: ${tx.txid}`,
                            );
                            // No further analysis this tokenEntry
                            continue;
                    }
                }
            }

            // No further action this tx
            continue;
        }
    }

    const avgTxSize = utilizedCapacityBytes / txCount;
    const theoreticalMaxTxs = availableCapacityBytes / avgTxSize;

    // Print this to console so dev can check logs
    // For now, too technical to keep this in the msg
    console.info(
        `Avg tx size bytes: ${avgTxSize.toLocaleString('en-US', {
            minimumFractionDigits: 0,
            maximumFractionDigits: 0,
        })}`,
    );
    console.info(
        `Max tx count: ${theoreticalMaxTxs.toLocaleString('en-US', {
            minimumFractionDigits: 0,
            maximumFractionDigits: 0,
        })}`,
    );

    // Determine % capacity for ecash ops over this interval
    const operatingCapacity =
        (100 * utilizedCapacityBytes) / availableCapacityBytes;

    // Choose between 3 available capacity emojis
    const capacityEmoji =
        operatingCapacity < 10
            ? config.emojis.capacityLow
            : operatingCapacity < 50
              ? config.emojis.capacityMed
              : config.emojis.capacityHigh;

    // Add ViaBTC as a single entity to minerMap
    minerMap.set(`ViaBTC`, viaBtcBlocks);
    // Sort miner map by blocks found
    const sortedMinerMap = new Map(
        [...minerMap.entries()].sort(
            (keyValueArrayA, keyValueArrayB) =>
                keyValueArrayB[1] - keyValueArrayA[1],
        ),
    );
    const sortedStakerMap = new Map(
        [...stakerMap.entries()].sort(
            (keyValueArrayA, keyValueArrayB) =>
                keyValueArrayB[1].count - keyValueArrayA[1].count,
        ),
    );

    // Build your msg
    const tgMsg = [];

    const SECONDS_PER_DAY = 86400;
    tgMsg.push(
        `<b>${new Date((now - SECONDS_PER_DAY) * 1000).toLocaleDateString(
            'en-GB',
            {
                year: 'numeric',
                month: 'short',
                day: 'numeric',
                timeZone: 'UTC',
            },
        )}</b>`,
    );
    tgMsg.push(
        `${config.emojis.block}${blockCount.toLocaleString('en-US')} blocks`,
    );
    tgMsg.push(
        `${config.emojis.arrowRight}${txs.length.toLocaleString('en-US')} txs`,
    );
    tgMsg.push(
        `${capacityEmoji}<i>${operatingCapacity.toFixed(2)}% capacity</i>`,
    );
    tgMsg.push('');

    // Market summary
    if (statistics !== null) {
        tgMsg.push(
            `${
                statistics.priceChangePercent > 0
                    ? config.emojis.priceUp
                    : config.emojis.priceDown
            }<b>1 XEC = ${formatPrice(
                xecPriceUsd!,
                Fiat.USD,
            )}</b> <i>(${(statistics.priceChangePercent * 100).toFixed(2)}%)</i>`,
        );
        tgMsg.push(
            `Trading volume: $${statistics.volume.toLocaleString('en-US', {
                maximumFractionDigits: 0,
            })}`,
        );
        tgMsg.push(
            `Market cap: $${statistics.marketCap.toLocaleString('en-US', {
                maximumFractionDigits: 0,
            })}`,
        );
        tgMsg.push('');
    }

    // Top miners
    const MINERS_TO_SHOW = 3;
    tgMsg.push(
        `<b><i>${config.emojis.miner}${sortedMinerMap.size} miners found blocks</i></b>`,
    );
    tgMsg.push(`<u>Top ${MINERS_TO_SHOW}</u>`);

    const topMiners = [...sortedMinerMap.entries()].slice(0, MINERS_TO_SHOW);
    for (let i = 0; i < topMiners.length; i += 1) {
        const count = topMiners[i][1];
        const pct = (100 * (count / blockCount)).toFixed(0);
        tgMsg.push(
            `${i + 1}. ${prepareStringForTelegramHTML(topMiners[i][0])}, ${count} <i>(${pct}%)</i>`,
        );
    }
    tgMsg.push('');

    const renderedTotalStakingRewards = satsToFormattedValue(
        totalStakingRewardSats,
        xecPriceUsd,
    );
    // Oneshot volume
    const renderedOneshotVolume = satsToFormattedValue(
        oneshotVolumeSatoshis,
        xecPriceUsd,
    );

    // Partial volume
    const renderedPartialVolume = satsToFormattedValue(
        partialVolumeSatoshis,
        xecPriceUsd,
    );

    // Top stakers
    const STAKERS_TO_SHOW = 3;
    tgMsg.push(
        `<b><i>${config.emojis.staker}${sortedStakerMap.size} stakers earned ${renderedTotalStakingRewards}</i></b>`,
    );
    // Line for total staked amount of XEC
    let totalSatsStaked;
    if (typeof activeStakers !== 'undefined') {
        totalSatsStaked = activeStakers.reduce((acc, current) => {
            // Parse the stake string to float for addition.
            // Note: Assuming stake is always a string with 2 decimal places
            // Cursory review shows values like "stake": "22000000000.00",
            // so seems to be how it's typed
            return acc + BigInt(current.stake.replace('.', ''));
        }, 0n);
        tgMsg.push(
            `<b><i>${config.emojis.stakingNode} ${
                activeStakers.length
            } nodes staking <code>${toXec(totalSatsStaked).toLocaleString(
                'en-US',
                {
                    minimumFractionDigits: 2,
                    maximumFractionDigits: 2,
                },
            )}</code> XEC (${satsToFormattedValue(
                totalSatsStaked,
                xecPriceUsd,
            )})</i></b>`,
        );
    }
    tgMsg.push(`<u>Top ${STAKERS_TO_SHOW}</u>`);
    const topStakers = [...sortedStakerMap.entries()].slice(0, STAKERS_TO_SHOW);

    for (let i = 0; i < topStakers.length; i += 1) {
        const staker = topStakers[i];
        const { count } = staker[1];
        const pct = (100 * (count / blockCount)).toFixed(0);
        const addr = safeEncodeOutputScript(staker[0]);
        let thisStakerPercentStake;
        if (
            typeof activeStakers !== 'undefined' &&
            typeof totalSatsStaked !== 'undefined'
        ) {
            const thisStaker = activeStakers.find(
                activeStaker => activeStaker.payoutAddress === addr,
            );
            if (typeof thisStaker !== 'undefined') {
                thisStakerPercentStake =
                    (
                        (100 * parseFloat(thisStaker.stake)) /
                        (Number(totalSatsStaked) / 100)
                    ).toFixed(0) + '%';
            }
        }

        // Scripts not convertible to cashaddr have no explorer address page
        const addrPreview = returnAddressPreview(addr);
        const addrHtml = addr.startsWith('other:')
            ? addrPreview
            : `<a href="${config.blockExplorer}/address/${addr}">${addrPreview}</a>`;
        tgMsg.push(
            `${i + 1}. ${addrHtml}, ${staker[1].count} <i>(${pct}%${
                typeof thisStakerPercentStake !== 'undefined'
                    ? ` won, ${thisStakerPercentStake} expected`
                    : ''
            })</i>`,
        );
    }

    // Tx breakdown

    // Cashtab rewards
    if (cashtabXecRewardCount > 0 || cashtabCachetRewardCount > 0) {
        tgMsg.push('');
        tgMsg.push(`<a href="https://cashtab.com/">Cashtab</a>`);
        // Cashtab XEC rewards
        if (cashtabXecRewardCount > 0) {
            // 1 new user received 42 XEC
            // or
            // <n> new users received <...>
            tgMsg.push(
                `${
                    config.emojis.gift
                } <b>${cashtabXecRewardCount}</b> new user${
                    cashtabXecRewardCount > 1 ? `s` : ''
                } received <b>${satsToFormattedValue(
                    cashtabXecRewardSats,
                )}</b>`,
            );
        }
        if (cashtabCachetRewardCount > 0) {
            // 1 CACHET reward:
            // or
            // <n> CACHET rewards:
            tgMsg.push(
                `${
                    config.emojis.tokenSend
                } <b>${cashtabCachetRewardCount}</b> <a href="${
                    config.tokenLandingBase
                }/aed861a31b96934b88c0252ede135cb9700d7649f69191235087a3030e553cb1">CACHET</a> reward${
                    cashtabCachetRewardCount > 1 ? `s` : ''
                }`,
            );
        }
        tgMsg.push('');
    }

    // Agora partials
    if (agoraTxs > 0) {
        // Sort agoraActions by volume
        const sortedAgoraActions = new Map(
            [...agoraActions.entries()].sort(
                (keyValueArrayA, keyValueArrayB) => {
                    const volA = Number(keyValueArrayA[1].buy?.volume ?? 0n);
                    const volB = Number(keyValueArrayB[1].buy?.volume ?? 0n);
                    return volB - volA;
                },
            ),
        );

        const agoraTokens = Array.from(sortedAgoraActions.keys());
        const agoraTokenCount = agoraTokens.length;

        tgMsg.push(
            `${config.emojis.agora}${
                config.emojis.token
            } <b><i>${agoraTxs.toLocaleString('en-US')} Agora token tx${
                agoraTxs > 1 ? 's' : ''
            } from ${agoraTokenCount} token${
                agoraTokenCount > 1 ? 's' : ''
            }</i></b>`,
        );
        if (partialVolumeSatoshis > 0) {
            tgMsg.push(
                `${config.emojis.volume} <b><i>${renderedPartialVolume}</i></b>`,
            );
        }

        // Handle case where we do not see as many agora tokens as our max
        const agoraTokensToShow =
            agoraTokenCount < agoraTokensMaxRender
                ? agoraTokenCount
                : agoraTokensMaxRender;
        const newsworthyAgoraTokens = agoraTokens.slice(0, agoraTokensToShow);

        if (
            agoraTokenCount > agoraTokensMaxRender &&
            agoraTokensMaxRender !== 0
        ) {
            tgMsg.push(`<u>Top ${agoraTokensMaxRender}</u>`);
        }

        // Emoji key
        tgMsg.push(
            `${config.emojis.agoraBuy}Buy, ${config.emojis.agoraList}List, ${config.emojis.agoraCancel}Cancel`,
        );

        for (let i = 0; i < newsworthyAgoraTokens.length; i += 1) {
            const tokenId = newsworthyAgoraTokens[i];
            const tokenActionInfo = sortedAgoraActions.get(
                tokenId,
            ) as TokenActions;
            const genesisInfo =
                tokenInfoMap === false ? undefined : tokenInfoMap.get(tokenId);

            const { buy, list, cancel } = tokenActionInfo;

            const isAlp =
                tokenTypeMap.get(tokenId) === 'ALP_TOKEN_TYPE_STANDARD';
            tgMsg.push(
                `${isAlp ? config.emojis.alp : ''}<a href="${
                    config.tokenLandingBase
                }/${tokenId}">${
                    typeof genesisInfo === 'undefined'
                        ? `${tokenId.slice(0, 3)}...${tokenId.slice(-3)}`
                        : prepareStringForTelegramHTML(genesisInfo.tokenName)
                }</a>${
                    typeof genesisInfo === 'undefined'
                        ? ''
                        : genesisInfo.tokenTicker !== ''
                          ? ` (${prepareStringForTelegramHTML(
                                genesisInfo.tokenTicker,
                            )})`
                          : ''
                }: ${
                    typeof buy !== 'undefined'
                        ? `${config.emojis.agoraBuy}${
                              buy.count > 1 ? `x${buy.count}` : ''
                          }${
                              typeof buy!.volume !== 'undefined'
                                  ? ` (${satsToFormattedValue(
                                        buy.volume,
                                        xecPriceUsd,
                                    )})`
                                  : ''
                          }`
                        : ''
                }${
                    typeof list !== 'undefined'
                        ? `${config.emojis.agoraList}${
                              list.count > 1 ? `x${list.count}` : ''
                          }`
                        : ''
                }${
                    typeof cancel !== 'undefined'
                        ? `${config.emojis.agoraCancel}${
                              cancel.count > 1 ? `x${cancel.count}` : ''
                          }`
                        : ''
                }`,
            );
        }
        // Newline after agora section
        tgMsg.push('');
    }
    // Agora ONESHOT (NFTs)
    if (agoraOneshotTxs > 0) {
        // Sort agoraActions by buys
        const sortedNftAgoraActions = new Map(
            [...nftAgoraActions.entries()].sort(
                (keyValueArrayA, keyValueArrayB) => {
                    const buyCountA = keyValueArrayA[1].buy?.count ?? 0;
                    const buyCountB = keyValueArrayB[1].buy?.count ?? 0;
                    return buyCountB - buyCountA;
                },
            ),
        );

        const agoraNftCollections = Array.from(sortedNftAgoraActions.keys());

        const agoraCollectionCount = agoraNftCollections.length;
        const agoraNftCount = uniqueAgoraNfts.size;

        tgMsg.push(
            `${config.emojis.agora}${
                config.emojis.nft
            } <b><i>${agoraOneshotTxs.toLocaleString('en-US')} Agora NFT tx${
                agoraTxs > 1 ? 's' : ''
            } from ${agoraNftCount} NFT${
                agoraNftCount > 1 ? 's' : ''
            } in ${agoraCollectionCount} collection${
                agoraCollectionCount > 1 ? 's' : ''
            }</i></b>`,
        );
        if (oneshotVolumeSatoshis > 0) {
            tgMsg.push(
                `${config.emojis.volume} <b><i>${renderedOneshotVolume}</i></b>`,
            );
        }

        const AGORA_COLLECTIONS_TO_SHOW = 3;

        // Handle case where we do not see as many agora tokens as our max
        const agoraCollectionsToShow =
            agoraCollectionCount < AGORA_COLLECTIONS_TO_SHOW
                ? agoraCollectionCount
                : AGORA_COLLECTIONS_TO_SHOW;
        const newsworthyAgoraCollections = agoraNftCollections.slice(
            0,
            agoraCollectionsToShow,
        );

        if (agoraCollectionCount > AGORA_COLLECTIONS_TO_SHOW) {
            tgMsg.push(`<u>Top ${AGORA_COLLECTIONS_TO_SHOW}</u>`);
        }

        for (let i = 0; i < newsworthyAgoraCollections.length; i += 1) {
            const tokenId = newsworthyAgoraCollections[i];
            const tokenActionInfo = sortedNftAgoraActions.get(tokenId);
            const genesisInfo =
                tokenInfoMap === false ? undefined : tokenInfoMap.get(tokenId);

            const { buy, list, cancel } = tokenActionInfo;

            tgMsg.push(
                `<a href="${config.tokenLandingBase}/${tokenId}">${
                    typeof genesisInfo === 'undefined'
                        ? `${tokenId.slice(0, 3)}...${tokenId.slice(-3)}`
                        : prepareStringForTelegramHTML(genesisInfo.tokenName)
                }</a>${
                    typeof genesisInfo === 'undefined'
                        ? ''
                        : genesisInfo.tokenTicker !== ''
                          ? ` (${prepareStringForTelegramHTML(
                                genesisInfo.tokenTicker,
                            )})`
                          : ''
                }: ${
                    typeof buy !== 'undefined'
                        ? `${config.emojis.agoraBuy}${
                              buy.count > 1 ? `x${buy.count}` : ''
                          }${
                              typeof buy.volume !== 'undefined'
                                  ? ` (${satsToFormattedValue(
                                        buy.volume,
                                        xecPriceUsd,
                                    )})`
                                  : ''
                          }`
                        : ''
                }${
                    typeof list !== 'undefined'
                        ? `${config.emojis.agoraList}${
                              list.count > 1 ? `x${list.count}` : ''
                          }`
                        : ''
                }${
                    typeof cancel !== 'undefined'
                        ? `${config.emojis.agoraCancel}${
                              cancel.count > 1 ? `x${cancel.count}` : ''
                          }`
                        : ''
                }`,
            );
        }
        // Newline after agora section
        tgMsg.push('');
    }

    // Fungible summary (ALP and SLP1 Fungible)
    if (fungibleTokenTxs > 0) {
        // Sort tokenActions map by number of token actions
        const sortedTokenActions = new Map(
            [...tokenActions.entries()].sort(
                (keyValueArrayA, keyValueArrayB) =>
                    keyValueArrayB[1].actionCount -
                    keyValueArrayA[1].actionCount,
            ),
        );

        // nonAgoraTokens will probably include tokens with agora actions
        // It's just that we want to present how many tokens had non-agora actions
        const nonAgoraTokens = Array.from(sortedTokenActions.keys());

        const nonAgoraTokenCount = nonAgoraTokens.length;
        tgMsg.push(
            `${config.emojis.token} <b><i>${fungibleTokenTxs.toLocaleString(
                'en-US',
            )} token tx${
                fungibleTokenTxs > 1 ? 's' : ''
            } from ${nonAgoraTokenCount} token${
                nonAgoraTokenCount > 1 ? 's' : ''
            }</i></b>`,
        );

        const nonAgoraTokensToShow =
            nonAgoraTokenCount < nonAgoraTokensMaxRender
                ? nonAgoraTokenCount
                : nonAgoraTokensMaxRender;
        const newsworthyTokens = nonAgoraTokens.slice(0, nonAgoraTokensToShow);

        if (
            nonAgoraTokenCount > nonAgoraTokensMaxRender &&
            nonAgoraTokensMaxRender !== 0
        ) {
            tgMsg.push(`<u>Top ${nonAgoraTokensMaxRender}</u>`);
        }

        for (let i = 0; i < newsworthyTokens.length; i += 1) {
            const tokenId = newsworthyTokens[i];
            const tokenActionInfo = sortedTokenActions.get(tokenId);
            const genesisInfo =
                tokenInfoMap === false ? undefined : tokenInfoMap.get(tokenId);

            const { send, genesis, burn, mint } = tokenActionInfo;

            const isAlp =
                tokenTypeMap.get(tokenId) === 'ALP_TOKEN_TYPE_STANDARD';
            tgMsg.push(
                `${isAlp ? config.emojis.alp : ''}<a href="${
                    config.tokenLandingBase
                }/${tokenId}">${
                    typeof genesisInfo === 'undefined'
                        ? `${tokenId.slice(0, 3)}...${tokenId.slice(-3)}`
                        : prepareStringForTelegramHTML(genesisInfo.tokenName)
                }</a>${
                    typeof genesisInfo === 'undefined'
                        ? ''
                        : genesisInfo.tokenTicker !== ''
                          ? ` (${prepareStringForTelegramHTML(
                                genesisInfo.tokenTicker,
                            )})`
                          : ''
                }: ${
                    typeof genesis !== 'undefined'
                        ? config.emojis.tokenGenesis
                        : ''
                }${
                    typeof send !== 'undefined'
                        ? `${config.emojis.arrowRight}${
                              send.count > 1 ? `x${send.count}` : ''
                          }`
                        : ''
                }${
                    typeof burn !== 'undefined'
                        ? `${config.emojis.tokenBurn}${
                              burn.count > 1 ? `x${burn.count}` : ''
                          }`
                        : ''
                }${
                    typeof mint !== 'undefined'
                        ? `${config.emojis.tokenMint}${
                              mint.count > 1 ? `x${mint.count}` : ''
                          }`
                        : ''
                }`,
            );
        }

        if (nonAgoraTokensMaxRender > 0) {
            // Line break for new section if not rendered as a one-liner
            tgMsg.push('');
        }
    }

    // NFT summary
    if (nftNonAgoraTokenEntries > 0) {
        // Sort tokenActions map by number of token actions
        const sortedNftActions = new Map(
            [...nftActions.entries()].sort(
                (keyValueArrayA, keyValueArrayB) =>
                    keyValueArrayB[1].actionCount -
                    keyValueArrayA[1].actionCount,
            ),
        );
        const collectionsWithNonAgoraActions = Array.from(
            sortedNftActions.keys(),
        );
        const collectionsWithNonAgoraActionsCount =
            collectionsWithNonAgoraActions.length;

        // Note that uniqueNonAgoraNfts and uniqueAgoraNfts can have some of the same members
        // Some NFTs will have both agora actions and non-agora actions

        tgMsg.push(
            `${
                config.emojis.nft
            } <b><i>${nftNonAgoraTokenEntries.toLocaleString('en-US')} NFT tx${
                nftNonAgoraTokenEntries > 1 ? 's' : ''
            } from ${uniqueNonAgoraNfts.size} NFT${
                uniqueNonAgoraNfts.size > 1 ? 's' : ''
            } in ${collectionsWithNonAgoraActionsCount} collection${
                collectionsWithNonAgoraActionsCount > 1 ? 's' : ''
            }</i></b>`,
        );

        const nonAgoraCollectionsToShow =
            collectionsWithNonAgoraActionsCount < nonAgoraTokensMaxRender
                ? collectionsWithNonAgoraActionsCount
                : nonAgoraTokensMaxRender;
        const newsworthyCollections = collectionsWithNonAgoraActions.slice(
            0,
            nonAgoraCollectionsToShow,
        );

        if (
            collectionsWithNonAgoraActionsCount > nonAgoraTokensMaxRender &&
            nonAgoraTokensMaxRender !== 0
        ) {
            tgMsg.push(`<u>Top ${nonAgoraTokensMaxRender}</u>`);
        }

        for (let i = 0; i < newsworthyCollections.length; i += 1) {
            const tokenId = newsworthyCollections[i];
            const tokenActionInfo = sortedNftActions.get(tokenId);
            const genesisInfo =
                tokenInfoMap === false ? undefined : tokenInfoMap.get(tokenId);

            const { send, genesis, burn, mint } = tokenActionInfo;

            tgMsg.push(
                `<a href="${config.tokenLandingBase}/${tokenId}">${
                    typeof genesisInfo === 'undefined'
                        ? `${tokenId.slice(0, 3)}...${tokenId.slice(-3)}`
                        : prepareStringForTelegramHTML(genesisInfo.tokenName)
                }</a>${
                    typeof genesisInfo === 'undefined'
                        ? ''
                        : genesisInfo.tokenTicker !== ''
                          ? ` (${prepareStringForTelegramHTML(
                                genesisInfo.tokenTicker,
                            )})`
                          : ''
                }: ${
                    typeof genesis !== 'undefined'
                        ? `${config.emojis.tokenGenesis}${
                              genesis.count > 1 ? `x${genesis.count}` : ''
                          }`
                        : ''
                }${
                    typeof send !== 'undefined'
                        ? `${config.emojis.arrowRight}${
                              send.count > 1 ? `x${send.count}` : ''
                          }`
                        : ''
                }${
                    typeof burn !== 'undefined'
                        ? `${config.emojis.tokenBurn}${
                              burn.count > 1 ? `x${burn.count}` : ''
                          }`
                        : ''
                }${
                    typeof mint !== 'undefined'
                        ? `${config.emojis.tokenMint}${
                              mint.count > 1 ? `x${mint.count}` : ''
                          }`
                        : ''
                }`,
            );
        }
        if (nonAgoraTokensMaxRender > 0) {
            // Line break for new section if not rendered as a one-liner
            tgMsg.push('');
        }
    }

    // Genesis and mints token summary
    const unparsedTokenEntries =
        mintVaultTokenEntries > 0 || invalidTokenEntries > 0;
    const hasTokenSummaryLines =
        nftMints > 0 ||
        newSlpTokensFixedSupply > 0 ||
        newSlpTokensVariableSupply > 0 ||
        unparsedTokenEntries;
    if (nftMints > 0) {
        tgMsg.push(
            `${config.emojis.nft} <b><i>${nftMints} NFT mint${
                nftMints > 1 ? 's' : ''
            }</i></b>`,
        );
    }
    if (newSlpTokensFixedSupply > 0) {
        tgMsg.push(
            `${
                config.emojis.tokenFixed
            } <b><i>${newSlpTokensFixedSupply} new fixed-supply token${
                newSlpTokensFixedSupply > 1 ? 's' : ''
            }</i></b>`,
        );
    }
    if (newSlpTokensVariableSupply > 0) {
        tgMsg.push(
            `${
                config.emojis.tokenMint
            } <b><i>${newSlpTokensVariableSupply} new variable-supply token${
                newSlpTokensVariableSupply > 1 ? 's' : ''
            }</i></b>`,
        );
    }

    // Unparsed token summary
    if (mintVaultTokenEntries > 0) {
        tgMsg.push(
            `${
                config.emojis.mintvault
            } <b><i>${mintVaultTokenEntries.toLocaleString(
                'en-US',
            )} Mint Vault tx${mintVaultTokenEntries > 1 ? 's' : ''}</i></b>`,
        );
    }
    if (invalidTokenEntries > 0) {
        // Interesting but not newsworthy enough for daily msg
        console.info(`${invalidTokenEntries} invalid token entries`);
    }
    if (hasTokenSummaryLines) {
        tgMsg.push('');
    }
    // Blitzchips: use address-based tx count only (txs to/from game address).
    // Do NOT add DICE/ROLL from appTxMap - that counts EMPP pushes (1 tx can have
    // multiple) and would double-count with the address check.
    let diceRollFromAppTxMap = 0;
    for (const [lokadId, count] of appTxMap) {
        const info = lokadMap.get(lokadId);
        if (info?.batchUnder === 'Blitzchips') {
            diceRollFromAppTxMap += count;
        }
    }
    const totalAppTxs =
        appTxs -
        diceRollFromAppTxMap +
        blitzchipsTxCount +
        everydayjackpotTxCount;
    if (totalAppTxs > 0) {
        // Collect known app lines (incl. address-based games), then sort most → least
        const appTxLines: { count: number; line: string }[] = [];
        appTxMap.forEach((count, lokadId) => {
            const supportedLokadApp = lokadMap.get(lokadId);
            if (typeof supportedLokadApp === 'undefined') {
                unknownLokadTxs += count;
                return;
            }
            // DICE/ROLL batch under Blitzchips, don't show as separate line
            if (supportedLokadApp.batchUnder === 'Blitzchips') {
                return;
            }
            const { name, emoji, url } = supportedLokadApp;
            const countStr = count.toLocaleString('en-US');
            const nameStr = `${name}${count > 1 ? 's' : ''}`;
            appTxLines.push({
                count,
                line:
                    typeof url === 'undefined'
                        ? `${emoji} <b>${countStr}</b> ${nameStr}`
                        : `${emoji} <b>${countStr}</b> <a href="${url}">${nameStr}</a>`,
            });
        });
        if (blitzchipsTxCount > 0) {
            appTxLines.push({
                count: blitzchipsTxCount,
                line: `🎲 <b>${blitzchipsTxCount.toLocaleString(
                    'en-US',
                )}</b> <a href="https://blitzchips.com">Blitzchips</a> tx${
                    blitzchipsTxCount > 1 ? 's' : ''
                }`,
            });
        }
        if (everydayjackpotTxCount > 0) {
            appTxLines.push({
                count: everydayjackpotTxCount,
                line: `💰 <b>${everydayjackpotTxCount.toLocaleString(
                    'en-US',
                )}</b> <a href="https://everydayjackpot.com">everydayjackpot.com</a> tx${
                    everydayjackpotTxCount > 1 ? 's' : ''
                }`,
            });
        }
        appTxLines.sort((a, b) => b.count - a.count);

        tgMsg.push(
            `${config.emojis.app} <b><i>${totalAppTxs.toLocaleString(
                'en-US',
            )} app tx${totalAppTxs > 1 ? 's' : ''}</i></b>`,
        );
        for (const { line } of appTxLines) {
            tgMsg.push(line);
        }
        // Unknown lokads always last
        if (unknownLokadTxs > 0) {
            tgMsg.push(
                `${config.emojis.unknown} <b>${unknownLokadTxs.toLocaleString(
                    'en-US',
                )}</b> Unknown app tx${unknownLokadTxs > 1 ? 's' : ''}`,
            );
        }
        tgMsg.push('');
    }

    if (binanceWithdrawalCount > 0) {
        // Binance hot wallet
        const renderedBinanceWithdrawalQty = satsToFormattedValue(
            binanceWithdrawalSats,
            xecPriceUsd,
        );
        tgMsg.push(`${config.emojis.bank} <b><i>Binance</i></b>`);
        tgMsg.push(
            `<b>${binanceWithdrawalCount}</b> withdrawal${
                binanceWithdrawalCount > 1 ? 's' : ''
            }, ${renderedBinanceWithdrawalQty}`,
        );
    }

    if (coinexWithdrawalCount > 0) {
        // CoinEx hot wallet
        const renderedCoinexWithdrawalQty = satsToFormattedValue(
            coinexWithdrawalSats,
            xecPriceUsd,
        );
        tgMsg.push(`${config.emojis.bank} <b><i>CoinEx</i></b>`);
        tgMsg.push(
            `<b>${coinexWithdrawalCount}</b> withdrawal${
                coinexWithdrawalCount > 1 ? 's' : ''
            }, ${renderedCoinexWithdrawalQty}`,
        );
    }

    return splitOverflowTgMsg(tgMsg);
};

interface ParsedStaker {
    /**
     * Odds of this staker winning a given block
     * Formatted as a string for pressentation
     * e.g. 17%
     */
    oddsThisWinner: string;
    /**
     * The total satoshis this staking reward winner has staked
     */
    stakedSatoshisThisWinner: bigint;
    /**
     * Total satoshis staked in the XEC ecosystem at time of API call
     */
    stakedSatoshisTotal: bigint;
}
export const parseStaker = (
    staker: HeraldStaker,
    activeStakers?: CoinDanceStaker[],
): ParsedStaker | undefined => {
    if (typeof activeStakers === 'undefined') {
        // Nothing to do
        return;
    }
    // Find all the matching stakers in activeStakers
    const matchingStakers = activeStakers.filter(
        activeStaker => activeStaker.payoutAddress === staker.staker,
    );

    // If we can't find any matching staker, do not return a parsedStaker.
    // Should never happen. Could happen in edge cases of API errors, race
    // conditions, ...
    // So, if we hit such a condition, we do not report on stakers.
    if (typeof matchingStakers === 'undefined' || matchingStakers.length == 0) {
        return;
    }

    // Compute the stakers total from all matching payouts
    const stakerTotal = matchingStakers.reduce((acc, current) => {
        // Parse the stake string to float for addition.
        // Note: Assuming stake is always a string with 2 decimal places
        // Cursory review shows values like "stake": "22000000000.00",
        // so seems to be how it's typed
        return acc + BigInt(current.stake.replace('.', ''));
    }, 0n);

    // Compute the network staked total
    const totalSatsStaked = activeStakers.reduce((acc, current) => {
        return acc + BigInt(current.stake.replace('.', ''));
    }, 0n);

    // This staker's percent of all staked
    // Also the staker's odds of winning any given block staking reward
    const thisTakerPercentStake =
        ((100 * Number(stakerTotal)) / Number(totalSatsStaked)).toFixed(2) +
        '%';

    return {
        oddsThisWinner: thisTakerPercentStake,
        stakedSatoshisThisWinner: stakerTotal,
        stakedSatoshisTotal: totalSatsStaked,
    };
};
