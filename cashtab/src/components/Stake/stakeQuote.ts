// Copyright (c) 2026 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

/**
 * Pure helpers for the Stake screen.
 *
 * Staking XEC is taking XECX minter offers on Agora; unstaking is listing
 * XECX at 1 XEC for the XECX sweeper hot wallet to take. These helpers hide
 * the Agora partial-offer encoding (min accepted amounts, truncation steps)
 * so the screen can work in plain "XEC in, XECX out" amounts.
 */

import { toHex, TokenType } from 'ecash-lib';
import { PartialOffer } from 'components/Agora/partialOffers';

/** XECX has 2 decimals, so 1 XECX atom = 1 satoshi at the 1:1 peg. */
export const XECX_DECIMALS = 2;

export const XECX_TOKEN_TYPE: TokenType = {
    protocol: 'ALP',
    type: 'ALP_TOKEN_TYPE_STANDARD',
    number: 0,
};

/**
 * Unstake listings ask exactly 1 XEC per XECX.
 * 1 XEC = 100 sats = 100e9 nanosats; 1 XECX = 100 atoms; so 1e9 nanosats/atom.
 */
export const XECX_UNSTAKE_PRICE_NANOSATS_PER_ATOM = 1_000_000_000n;

/**
 * Least a stake must leave in the wallet for the network fee. Agora takes
 * are ~1-2 kB; this covers that at well above default fee rates. Wallets
 * with many UTXOs need more; see getStakeFeeReserveSats.
 */
export const STAKE_MAX_FEE_RESERVE_SATS = 5_000n;

/** Upper bound on the size of an Agora take, excluding funding inputs */
const STAKE_TX_BASE_BYTES = 2_000n;
/** Upper bound on the size of one P2PKH funding input */
const P2PKH_INPUT_BYTES = 148n;

/**
 * Sats a stake must leave in the wallet so the tx can pay its fee. "Max"
 * holds this back, and typed amounts are checked with hasFeeHeadroom.
 *
 * Assumes the worst case, that every XEC UTXO funds the take, so that
 * fragmented wallets reserve enough. Never less than
 * STAKE_MAX_FEE_RESERVE_SATS.
 */
export const getStakeFeeReserveSats = (
    numSatsOnlyUtxos: number,
    satsPerKb: bigint,
): bigint => {
    const bytes =
        STAKE_TX_BASE_BYTES + BigInt(numSatsOnlyUtxos) * P2PKH_INPUT_BYTES;
    const fee = (bytes * satsPerKb + 999n) / 1000n;
    return fee > STAKE_MAX_FEE_RESERVE_SATS ? fee : STAKE_MAX_FEE_RESERVE_SATS;
};

/**
 * XECX a wallet should hold to be sure of a reward every day (100k XECX).
 * Smaller holdings may go some days without a payout, so we do not show
 * reward estimates for them.
 */
export const XECX_DAILY_REWARD_MIN_ATOMS = 100_000_00n;

/**
 * True if the wallet can pay askedSats and still cover the network fee.
 * Checked against the actual fill cost (which can be below the typed
 * budget), so a full-balance budget stays valid when the fill leaves room.
 */
export const hasFeeHeadroom = (
    askedSats: bigint,
    balanceSats: bigint,
    feeReserveSats: bigint,
): boolean => askedSats + feeReserveSats <= balanceSats;

export interface StakeQuote {
    offer: PartialOffer;
    /** XECX atoms the user receives */
    acceptedAtoms: bigint;
    /** XEC sats the user pays (excluding network fee) */
    askedSats: bigint;
}

/**
 * True if Agora will accept a take of `atoms` from this offer: a full fill, or
 * a partial fill that leaves a remainder that can itself still be taken
 * (at least the offer minimum and at least dust). Same rule `take` enforces.
 */
const isExecutableFill = (offer: PartialOffer, atoms: bigint): boolean => {
    try {
        offer.variant.params.preventUnacceptableRemainder(atoms);
        return true;
    } catch {
        return false;
    }
};

const isTakeable = (offer: PartialOffer, walletPkHex: string): boolean =>
    !offer.isUnacceptable &&
    toHex(offer.variant.params.makerPk) !== walletPkHex &&
    offer.variant.params.minAcceptedAtoms() <= offer.token.atoms;

/**
 * Largest valid accept amount of this offer that costs at most budgetSats
 * and that Agora will accept (see isExecutableFill).
 * Returns 0n if no such amount exists.
 */
export const maxAcceptedAtomsForBudget = (
    offer: PartialOffer,
    budgetSats: bigint,
): bigint => {
    const { params } = offer.variant;
    const minAtoms = params.minAcceptedAtoms();
    const maxAtoms = offer.token.atoms;

    const costOf = (atoms: bigint): null | bigint => {
        const prepared = params.prepareAcceptedAtoms(atoms);
        if (prepared < minAtoms || prepared > maxAtoms) {
            return null;
        }
        return offer.askedSats(prepared);
    };

    const minCost = costOf(minAtoms);
    if (minCost === null || minCost > budgetSats) {
        return 0n;
    }
    const maxCost = costOf(maxAtoms);
    if (maxCost !== null && maxCost <= budgetSats) {
        return params.prepareAcceptedAtoms(maxAtoms);
    }

    // Binary search for the largest affordable amount; cost is monotonic
    let low = minAtoms;
    let high = maxAtoms;
    while (low < high) {
        const mid = (low + high + 1n) / 2n;
        const cost = costOf(mid);
        if (cost !== null && cost <= budgetSats) {
            low = mid;
        } else {
            high = mid - 1n;
        }
    }
    const fill = params.prepareAcceptedAtoms(low);
    if (isExecutableFill(offer, fill)) {
        return fill;
    }
    // The affordable fill would leave an untakeable remainder. Executability
    // is not monotonic (the full fill is valid again), so do not search on
    // it; instead fall back to the largest partial fill, the one leaving
    // exactly the offer minimum behind. It is smaller than `fill`, so it is
    // also affordable.
    const largestPartial = params.prepareAcceptedAtoms(maxAtoms - minAtoms);
    if (largestPartial < minAtoms || !isExecutableFill(offer, largestPartial)) {
        return 0n;
    }
    return largestPartial;
};

/**
 * Best way to stake up to budgetSats: the takeable offer that returns the
 * most XECX for the budget (ties go to the cheaper fill).
 * Returns null if no offer can be taken within budgetSats.
 */
export const quoteStake = (
    offers: PartialOffer[],
    budgetSats: bigint,
    walletPkHex: string,
): null | StakeQuote => {
    let best: null | StakeQuote = null;
    for (const offer of offers) {
        if (!isTakeable(offer, walletPkHex)) {
            continue;
        }
        const acceptedAtoms = maxAcceptedAtomsForBudget(offer, budgetSats);
        if (acceptedAtoms === 0n) {
            continue;
        }
        const askedSats = offer.askedSats(acceptedAtoms);
        if (
            best === null ||
            acceptedAtoms > best.acceptedAtoms ||
            (acceptedAtoms === best.acceptedAtoms && askedSats < best.askedSats)
        ) {
            best = { offer, acceptedAtoms, askedSats };
        }
    }
    return best;
};

/**
 * Smallest stake (in sats) any takeable offer accepts, or null if none.
 */
export const getMinStakeSats = (
    offers: PartialOffer[],
    walletPkHex: string,
): null | bigint => {
    let min: null | bigint = null;
    for (const offer of offers) {
        if (!isTakeable(offer, walletPkHex)) {
            continue;
        }
        const { params } = offer.variant;
        const minFill = params.prepareAcceptedAtoms(params.minAcceptedAtoms());
        // If even the minimum fill would leave an untakeable remainder, the
        // only valid take is the whole offer
        const cost = offer.askedSats(
            isExecutableFill(offer, minFill)
                ? minFill
                : params.prepareAcceptedAtoms(offer.token.atoms),
        );
        if (min === null || cost < min) {
            min = cost;
        }
    }
    return min;
};

/**
 * Largest single stake (in sats) currently available, or null if none.
 * Each stake takes one offer, so this is the most expensive full offer.
 */
export const getMaxStakeSats = (
    offers: PartialOffer[],
    walletPkHex: string,
): null | bigint => {
    let max: null | bigint = null;
    for (const offer of offers) {
        if (!isTakeable(offer, walletPkHex)) {
            continue;
        }
        const cost = offer.askedSats(
            offer.variant.params.prepareAcceptedAtoms(offer.token.atoms),
        );
        if (max === null || cost > max) {
            max = cost;
        }
    }
    return max;
};

/**
 * Estimated XEC earned per month for a stake of `xec` at `apyPercent`.
 * Simple (non-compounding) estimate; rewards are paid daily in XEC.
 */
export const estimateMonthlyRewardXec = (
    xec: number,
    apyPercent: number,
): number => {
    if (
        !Number.isFinite(xec) ||
        !Number.isFinite(apyPercent) ||
        xec <= 0 ||
        apyPercent <= 0
    ) {
        return 0;
    }
    return (xec * apyPercent) / 100 / 12;
};

/**
 * How far a stake is priced from 1:1, in basis points of the XECX received.
 * Positive: paying more XEC than the XECX received. Truncated toward zero,
 * so rounding noise under 0.01% reads as 1:1 (0n).
 */
export const getStakePremiumBps = (
    askedSats: bigint,
    acceptedAtoms: bigint,
): bigint =>
    acceptedAtoms > 0n
        ? ((askedSats - acceptedAtoms) * 10_000n) / acceptedAtoms
        : 0n;

/**
 * Premium (see getStakePremiumBps) of the best-priced takeable offer, taken
 * in full, or null if there is none. Used to show the going price before
 * the user enters an amount.
 */
export const getBestStakePremiumBps = (
    offers: PartialOffer[],
    walletPkHex: string,
): null | bigint => {
    let best: null | bigint = null;
    for (const offer of offers) {
        if (!isTakeable(offer, walletPkHex)) {
            continue;
        }
        const atoms = offer.variant.params.prepareAcceptedAtoms(
            offer.token.atoms,
        );
        const premium = getStakePremiumBps(offer.askedSats(atoms), atoms);
        if (best === null || premium < best) {
            best = premium;
        }
    }
    return best;
};

/**
 * Price of 1 XECX in XEC for a premium, e.g. 200n -> "1.02".
 */
export const formatStakePrice = (
    premiumBps: bigint,
    userLocale: string,
): string =>
    (1 + Number(premiumBps) / 10_000).toLocaleString(userLocale, {
        minimumFractionDigits: 2,
        maximumFractionDigits: 4,
    });

/**
 * Absolute premium as a percent, e.g. -150n -> "1.50%".
 */
export const formatPremiumPercent = (
    premiumBps: bigint,
    userLocale: string,
): string =>
    `${(Math.abs(Number(premiumBps)) / 100).toLocaleString(userLocale, {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
    })}%`;

/**
 * Days of rewards it takes to make up a premium paid over 1:1 (unstaking
 * always returns 1 XEC per XECX), or null if there is nothing to make up
 * or the APY is unknown.
 */
export const getBreakEvenDays = (
    premiumBps: bigint,
    apyPercent: null | number,
): null | number => {
    if (
        premiumBps <= 0n ||
        typeof apyPercent !== 'number' ||
        !Number.isFinite(apyPercent) ||
        apyPercent <= 0
    ) {
        return null;
    }
    const premiumPercent = Number(premiumBps) / 100;
    return Math.ceil(premiumPercent / (apyPercent / 365));
};
