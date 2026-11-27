// Copyright (c) 2026 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

/**
 * Tier contribution shared by the Node daemon and (later) wallets: one ALP
 * coin and one XEC fuel coin in; one token output of exactly `atomTier`
 * atoms, token change for the rest (if any), and XEC change out.
 *
 * Each player pays a fee share sized from its own shape (see
 * {@link fairFeeShare}), so players with and without token change can be
 * in the same round.
 */
import { DEFAULT_DUST_SATS, Script } from 'ecash-lib';

import type { LoadedCoins } from './fusionClient.js';
import type {
    WireContribution,
    WireFuelInput,
    WireTokenInput,
} from '../protocol/components.js';
import { FEE_SHARE_PAD_SATS } from '../protocol/constants.js';
import { assertMinPlayers } from '../protocol/players.js';
import { estimateAlpSendFeeSats } from '../tx/assemble.js';
import type {
    FusionFuelInput,
    FusionTokenInput,
    FusionTokenOutput,
} from '../tx/types.js';

/** Inputs and outputs one player adds to the round. */
export interface ContributionShape {
    tokenInputs: number;
    fuelInputs: number;
    tokenOutputs: number;
    xecOutputs: number;
}

export interface TierContributionOptions {
    /** Atoms in the fused output; the pool tier */
    atomTier: bigint;
    /** Players in the round (ServerHello `min_players`) */
    minPlayers: number;
    /** Fresh script for the fused output */
    tokenOutputScript: Script;
    /** Fresh script for leftover atoms */
    tokenChangeScript: Script;
    /** Fresh script for XEC change */
    changeScript: Script;
    /** Idle when this player's fee share would exceed it */
    maxFeeSats?: bigint;
}

/**
 * Fee for one player of this shape: its own inputs and outputs plus an
 * even share of the tx overhead, rounded up, plus
 * {@link FEE_SHARE_PAD_SATS}.
 *
 * Fee is linear in components, so fee(1 copy) and fee(2 copies) of the
 * shape give both parts. A big round of copies could exceed the ALP output
 * limit even when the real, mixed round fits.
 *
 * @param shape - This player's inputs and outputs
 * @param minPlayers - Players in the round
 */
export function fairFeeShare(
    shape: ContributionShape,
    minPlayers: number,
): bigint {
    const players = BigInt(assertMinPlayers(minPlayers));
    const one = shapeFeeSats(shape, 1);
    const own = shapeFeeSats(shape, 2) - one;
    const overhead = one - own;
    return own + (overhead + players - 1n) / players + FEE_SHARE_PAD_SATS;
}

/** Fee for a tx holding `copies` players of this shape. */
function shapeFeeSats(shape: ContributionShape, copies: number): bigint {
    const dust = DEFAULT_DUST_SATS;
    const script = Script.p2pkh(new Uint8Array(20));
    const tokenId = '00'.repeat(32);
    const tokenInputs: FusionTokenInput[] = [];
    const fuelInputs: FusionFuelInput[] = [];
    const tokenOutputs: FusionTokenOutput[] = [];
    const xecOutputs: { script: Script; sats: bigint }[] = [];
    let n = 0;
    for (let p = 0; p < copies; p++) {
        // Atoms only need to balance; the estimate depends on counts.
        for (let i = 0; i < shape.tokenInputs; i++) {
            tokenInputs.push({
                prevOut: { txid: '11'.repeat(32), outIdx: n++ },
                sats: dust,
                script,
                tokenId,
                atoms: i === 0 ? BigInt(shape.tokenOutputs) : 0n,
            });
        }
        for (let i = 0; i < shape.tokenOutputs; i++) {
            tokenOutputs.push({ script, atoms: 1n, sats: dust });
        }
        for (let i = 0; i < shape.fuelInputs; i++) {
            fuelInputs.push({
                prevOut: { txid: '22'.repeat(32), outIdx: n++ },
                sats: dust,
                script,
                atoms: 0n,
            });
        }
        for (let i = 0; i < shape.xecOutputs; i++) {
            xecOutputs.push({ script, sats: dust });
        }
    }
    return estimateAlpSendFeeSats({
        tokenId,
        tokenInputs,
        tokenOutputs,
        fuelInputs,
        xecOutputs,
    }).feeSats;
}

/**
 * Try token coins holding at least `atomTier` atoms and return the first
 * one a fuel coin can fund (dust outputs + fee share),
 * with the smallest such fuel coin. Returns no token inputs (idle) when the
 * wallet cannot fund any of them.
 *
 * @param coins - UTXOs from `loadWireInputsFromChronik`
 * @param opts - Tier, round size, fresh output scripts, fee cap
 */
export function buildTierContribution(
    coins: LoadedCoins,
    opts: TierContributionOptions,
): WireContribution {
    if (opts.atomTier <= 0n) {
        throw new Error('atomTier must be > 0');
    }
    const tokens = orderTokenCoins(
        coins.tokenInputs.filter(
            inp => inp.atoms >= opts.atomTier && inp.sats > 0n,
        ),
        opts.atomTier,
    );
    const fuels = (coins.fuelInputs ?? [])
        .filter(fuel => fuel.atoms === 0n && fuel.sats > 0n)
        .sort((a, b) => (a.sats < b.sats ? -1 : a.sats > b.sats ? 1 : 0));
    for (const token of tokens) {
        const contribution = fundTierContribution(token, fuels, opts);
        if (contribution) {
            return contribution;
        }
    }
    return { tokenInputs: [], tokenOutputs: [] };
}

/**
 * Coins larger than the tier first, smallest first, so each round splits
 * off another tier output and the rest of the balance gets fused. Coins of
 * exactly the tier (usually earlier fused outputs) come last: picked first,
 * the same coin would be fused again every round and the rest never would.
 */
function orderTokenCoins(
    tokens: WireTokenInput[],
    atomTier: bigint,
): WireTokenInput[] {
    const byAtoms = (a: WireTokenInput, b: WireTokenInput) =>
        a.atoms < b.atoms ? -1 : a.atoms > b.atoms ? 1 : 0;
    return [
        ...tokens.filter(t => t.atoms > atomTier).sort(byAtoms),
        ...tokens.filter(t => t.atoms === atomTier),
    ];
}

/** Contribution spending this token coin, or undefined if it can't pay. */
function fundTierContribution(
    token: WireTokenInput,
    fuels: WireFuelInput[],
    opts: TierContributionOptions,
): WireContribution | undefined {
    const { atomTier, minPlayers } = opts;
    const leftover = token.atoms - atomTier;
    const shape: ContributionShape = {
        tokenInputs: 1,
        fuelInputs: 1,
        tokenOutputs: leftover > 0n ? 2 : 1,
        xecOutputs: 1,
    };
    const feeShare = fairFeeShare(shape, minPlayers);
    if (opts.maxFeeSats !== undefined && feeShare > opts.maxFeeSats) {
        return undefined;
    }
    const dust = DEFAULT_DUST_SATS;
    const tokenOutputs: FusionTokenOutput[] = [
        {
            script: opts.tokenOutputScript,
            atoms: atomTier,
            sats: dust,
        },
    ];
    if (leftover > 0n) {
        tokenOutputs.push({
            script: opts.tokenChangeScript,
            atoms: leftover,
            sats: dust,
        });
    }
    const outputDust = dust * BigInt(tokenOutputs.length);
    for (const fuel of fuels) {
        const change = token.sats + fuel.sats - outputDust - feeShare;
        if (change < dust) {
            continue;
        }
        return {
            tokenInputs: [token],
            fuelInputs: [fuel],
            tokenOutputs,
            xecOutputs: [{ script: opts.changeScript, sats: change }],
        };
    }
    return undefined;
}
