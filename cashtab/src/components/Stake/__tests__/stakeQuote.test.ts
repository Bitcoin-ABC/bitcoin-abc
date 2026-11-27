// Copyright (c) 2026 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

import { agoraOfferXecxAlphaOne } from 'components/Agora/fixtures/mocks';
import { PartialOffer } from 'components/Agora/partialOffers';
import { XECX_MINTER_PK_HEX } from 'constants/tokens';
import {
    STAKE_MAX_FEE_RESERVE_SATS,
    estimateMonthlyRewardXec,
    formatPremiumPercent,
    formatStakePrice,
    getBestStakePremiumBps,
    getBreakEvenDays,
    getMaxStakeSats,
    getMinStakeSats,
    getStakeFeeReserveSats,
    getStakePremiumBps,
    hasFeeHeadroom,
    maxAcceptedAtomsForBudget,
    quoteStake,
} from 'components/Stake/stakeQuote';

const WALLET_PK_HEX =
    '03b2e6b9f0c3d7e4a1f8c9d2e5b7a6c3f1e0d9c8b7a6f5e4d3c2b1a0f9e8d7c6b5';

const xecxOffer = {
    ...agoraOfferXecxAlphaOne,
    askedSats: agoraOfferXecxAlphaOne.askedSats.bind(agoraOfferXecxAlphaOne),
    isUnacceptable: false,
    isUnaffordable: false,
} as unknown as PartialOffer;

describe('stakeQuote', () => {
    const { params } = xecxOffer.variant;
    const minAtoms = params.minAcceptedAtoms();
    const minCost = xecxOffer.askedSats(params.prepareAcceptedAtoms(minAtoms));
    const fullCost = xecxOffer.askedSats(
        params.prepareAcceptedAtoms(xecxOffer.token.atoms),
    );

    it('maxAcceptedAtomsForBudget returns 0n below the offer minimum', () => {
        expect(maxAcceptedAtomsForBudget(xecxOffer, minCost - 1n)).toBe(0n);
    });

    it('maxAcceptedAtomsForBudget returns the full offer when affordable', () => {
        expect(maxAcceptedAtomsForBudget(xecxOffer, fullCost)).toBe(
            params.prepareAcceptedAtoms(xecxOffer.token.atoms),
        );
    });

    it('maxAcceptedAtomsForBudget finds a valid, affordable amount in between', () => {
        const budget = (minCost + fullCost) / 2n;
        const atoms = maxAcceptedAtomsForBudget(xecxOffer, budget);
        // Valid for the offer encoding
        expect(params.prepareAcceptedAtoms(atoms)).toBe(atoms);
        expect(atoms).toBeGreaterThanOrEqual(minAtoms);
        // Affordable
        expect(xecxOffer.askedSats(atoms)).toBeLessThanOrEqual(budget);
        // And the next valid step up is not
        const step = xecxOffer.token.atoms / params.truncAtoms;
        const next = params.prepareAcceptedAtoms(atoms + step * 2n);
        if (next > atoms && next <= xecxOffer.token.atoms) {
            expect(xecxOffer.askedSats(next)).toBeGreaterThan(budget);
        }
    });

    it('maxAcceptedAtomsForBudget never leaves an untakeable remainder', () => {
        const expectExecutable = (atoms: bigint) =>
            expect(() =>
                params.preventUnacceptableRemainder(atoms),
            ).not.toThrow();

        // Just short of the full offer: the affordable fill would leave less
        // than the offer minimum, so we fall back to leaving exactly the
        // minimum behind (CodeRabbit example: 44_873_988_096n leaves 256n)
        const nearFull = maxAcceptedAtomsForBudget(xecxOffer, fullCost - 1n);
        expect(nearFull).toBeGreaterThan(0n);
        expect(nearFull).toBeLessThanOrEqual(xecxOffer.token.atoms - minAtoms);
        expectExecutable(nearFull);
        expect(xecxOffer.askedSats(nearFull)).toBeLessThanOrEqual(
            fullCost - 1n,
        );

        // Mid-range and full fills are executable too
        expectExecutable(
            maxAcceptedAtomsForBudget(xecxOffer, (minCost + fullCost) / 2n),
        );
        expectExecutable(maxAcceptedAtomsForBudget(xecxOffer, fullCost));
    });

    it('quoteStake picks a fill within budget', () => {
        const budget = minCost * 3n;
        const quote = quoteStake([xecxOffer], budget, WALLET_PK_HEX);
        expect(quote).not.toBeNull();
        expect(quote!.askedSats).toBeLessThanOrEqual(budget);
        expect(quote!.acceptedAtoms).toBeGreaterThanOrEqual(minAtoms);
    });

    it('quoteStake returns null below the minimum stake', () => {
        expect(quoteStake([xecxOffer], minCost - 1n, WALLET_PK_HEX)).toBe(null);
    });

    it('quoteStake ignores the wallet’s own offers', () => {
        expect(quoteStake([xecxOffer], fullCost, XECX_MINTER_PK_HEX)).toBe(
            null,
        );
    });

    it('getMinStakeSats and getMaxStakeSats bound what one stake can do', () => {
        expect(getMinStakeSats([xecxOffer], WALLET_PK_HEX)).toBe(minCost);
        expect(getMaxStakeSats([xecxOffer], WALLET_PK_HEX)).toBe(fullCost);
        expect(getMinStakeSats([], WALLET_PK_HEX)).toBe(null);
        expect(getMaxStakeSats([], WALLET_PK_HEX)).toBe(null);
    });

    it('hasFeeHeadroom requires the fee reserve on top of the fill cost', () => {
        const balance = 1_000_000n;
        const reserve = STAKE_MAX_FEE_RESERVE_SATS;
        // A fill costing the whole balance leaves nothing for the fee
        expect(hasFeeHeadroom(balance, balance, reserve)).toBe(false);
        // A full-balance budget is fine when the fill leaves room
        expect(hasFeeHeadroom(balance - reserve, balance, reserve)).toBe(true);
        expect(hasFeeHeadroom(balance - reserve + 1n, balance, reserve)).toBe(
            false,
        );
    });

    it('getStakeFeeReserveSats grows with the UTXOs that may fund the take', () => {
        // Few UTXOs: the floor applies
        expect(getStakeFeeReserveSats(1, 1000n)).toBe(
            STAKE_MAX_FEE_RESERVE_SATS,
        );
        // 200 UTXOs at 1 sat/byte: 2,000 + 200 * 148 bytes
        expect(getStakeFeeReserveSats(200, 1000n)).toBe(31_600n);
        // Scales with the fee rate, rounding up
        expect(getStakeFeeReserveSats(200, 2001n)).toBe(63_232n);
    });

    it('estimateMonthlyRewardXec', () => {
        expect(estimateMonthlyRewardXec(1_200_000, 4)).toBe(4000);
        expect(estimateMonthlyRewardXec(0, 4)).toBe(0);
        expect(estimateMonthlyRewardXec(1000, NaN)).toBe(0);
    });

    it('getStakePremiumBps measures the price against 1:1', () => {
        expect(getStakePremiumBps(100_00n, 100_00n)).toBe(0n);
        // Paying 102 XEC for 100 XECX is 2% over 1:1
        expect(getStakePremiumBps(102_00n, 100_00n)).toBe(200n);
        // Paying 98 XEC for 100 XECX is 2% under
        expect(getStakePremiumBps(98_00n, 100_00n)).toBe(-200n);
        // Rounding noise under 0.01% reads as 1:1
        expect(getStakePremiumBps(1_000_000_05n, 1_000_000_00n)).toBe(0n);
        expect(getStakePremiumBps(5n, 0n)).toBe(0n);
    });

    it('getBestStakePremiumBps is the premium of the best full offer', () => {
        const atoms = params.prepareAcceptedAtoms(xecxOffer.token.atoms);
        expect(getBestStakePremiumBps([xecxOffer], WALLET_PK_HEX)).toBe(
            getStakePremiumBps(fullCost, atoms),
        );
        expect(getBestStakePremiumBps([], WALLET_PK_HEX)).toBe(null);
        // The wallet's own offers are not counted
        expect(getBestStakePremiumBps([xecxOffer], XECX_MINTER_PK_HEX)).toBe(
            null,
        );
    });

    it('formats the stake price and premium', () => {
        expect(formatStakePrice(200n, 'en-US')).toBe('1.02');
        expect(formatStakePrice(-150n, 'en-US')).toBe('0.985');
        expect(formatStakePrice(1n, 'en-US')).toBe('1.0001');
        expect(formatPremiumPercent(-150n, 'en-US')).toBe('1.50%');
        expect(formatPremiumPercent(200n, 'en-US')).toBe('2.00%');
    });

    it('getBreakEvenDays is the days of rewards that cover a premium', () => {
        // 2% at 4% APY takes half a year
        expect(getBreakEvenDays(200n, 4)).toBe(183);
        expect(getBreakEvenDays(0n, 4)).toBe(null);
        expect(getBreakEvenDays(-200n, 4)).toBe(null);
        expect(getBreakEvenDays(200n, null)).toBe(null);
        expect(getBreakEvenDays(200n, 0)).toBe(null);
    });
});
