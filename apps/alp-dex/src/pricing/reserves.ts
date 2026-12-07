// Copyright (c) 2026 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

import { HttpError, ValidationError } from '../methods/errors';

/** Minimal UTXO shape needed to sum fungible token atoms. */
export type TokenUtxoLike = {
    /**
     * When `false`, the out is not avalanche-final and is left out of
     * quoted reserves. Omitted means the caller did not track finality
     * (unit fixtures) and the atoms still count.
     */
    isFinal?: boolean;
    token?: {
        tokenId: string;
        atoms: bigint;
        isMintBaton: boolean;
    };
};

/** Quoted reserves follow coins settle is allowed to spend. */
const countsInFinalReserves = (utxo: TokenUtxoLike): boolean =>
    utxo.isFinal !== false;

/**
 * Sum fungible atoms for `tokenId` across UTXOs (mint batons excluded).
 */
export const sumFungibleAtoms = (
    utxos: Iterable<TokenUtxoLike>,
    tokenId: string,
): bigint => {
    const id = tokenId.toLowerCase();
    let sum = 0n;
    for (const utxo of utxos) {
        const token = utxo.token;
        if (token === undefined || token.isMintBaton) {
            continue;
        }
        if (token.tokenId.toLowerCase() !== id) {
            continue;
        }
        sum += token.atoms;
    }
    return sum;
};

/**
 * Pricing reserves = seller + slush fungible atom sums for one token.
 */
export const pricingReserveAtoms = (
    sellerUtxos: Iterable<TokenUtxoLike>,
    slushUtxos: Iterable<TokenUtxoLike>,
    tokenId: string,
): bigint => {
    return (
        sumFungibleAtoms(
            [...sellerUtxos].filter(countsInFinalReserves),
            tokenId,
        ) +
        sumFungibleAtoms([...slushUtxos].filter(countsInFinalReserves), tokenId)
    );
};

export type PairReserves = {
    fromTokenId: string;
    toTokenId: string;
    reserveIn: bigint;
    reserveOut: bigint;
};

/**
 * Directed pair reserves for a from→to swap (seller + slush).
 *
 * Walks each UTXO iterable once so one-shot iterables (generators) still
 * contribute to both sides of the pair.
 */
export const pairPricingReserves = (
    sellerUtxos: Iterable<TokenUtxoLike>,
    slushUtxos: Iterable<TokenUtxoLike>,
    fromTokenId: string,
    toTokenId: string,
): PairReserves => {
    const normalizedFromTokenId = fromTokenId.toLowerCase();
    const normalizedToTokenId = toTokenId.toLowerCase();
    if (normalizedFromTokenId === normalizedToTokenId) {
        throw new ValidationError('Pair token ids must differ');
    }
    let reserveIn = 0n;
    let reserveOut = 0n;

    for (const utxos of [sellerUtxos, slushUtxos]) {
        for (const utxo of utxos) {
            if (!countsInFinalReserves(utxo)) {
                continue;
            }
            const token = utxo.token;
            if (token === undefined || token.isMintBaton) {
                continue;
            }
            const id = token.tokenId.toLowerCase();
            if (id === normalizedFromTokenId) {
                reserveIn += token.atoms;
            }
            if (id === normalizedToTokenId) {
                reserveOut += token.atoms;
            }
        }
    }

    return {
        fromTokenId: normalizedFromTokenId,
        toTokenId: normalizedToTokenId,
        reserveIn,
        reserveOut,
    };
};

/**
 * Refuse a quote or settle while either token still has a fungible coin
 * that Avalanche has not finalized. Pricing must not drop those atoms
 * and trade against the coins that remain.
 */
export const assertFungibleReservesFinal = (
    sellerUtxos: Iterable<TokenUtxoLike>,
    slushUtxos: Iterable<TokenUtxoLike>,
    fromTokenId: string,
    toTokenId: string,
): void => {
    const ids = new Set([fromTokenId.toLowerCase(), toTokenId.toLowerCase()]);
    for (const utxos of [sellerUtxos, slushUtxos]) {
        for (const utxo of utxos) {
            if (utxo.isFinal !== false) {
                continue;
            }
            const token = utxo.token;
            if (token === undefined || token.isMintBaton) {
                continue;
            }
            if (ids.has(token.tokenId.toLowerCase())) {
                throw new HttpError(
                    503,
                    'A reserve coin on this pair is not finalized',
                );
            }
        }
    }
};
