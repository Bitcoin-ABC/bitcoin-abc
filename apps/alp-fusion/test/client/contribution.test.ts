// Copyright (c) 2026 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

import { expect } from 'chai';
import { DEFAULT_DUST_SATS, Script } from 'ecash-lib';

import {
    buildTierContribution,
    fairFeeShare,
} from '../../src/client/contribution.js';
import type { LoadedCoins } from '../../src/client/fusionClient.js';
import { MAX_PLAYERS } from '../../src/protocol/constants.js';

const TOKEN_ID = 'ab'.repeat(32);
const inputScript = Script.p2pkh(new Uint8Array(20).fill(1));
const fused = Script.p2pkh(new Uint8Array(20).fill(2));
const tokenChange = Script.p2pkh(new Uint8Array(20).fill(3));
const xecChange = Script.p2pkh(new Uint8Array(20).fill(4));

const ONE_OUT = {
    tokenInputs: 1,
    fuelInputs: 1,
    tokenOutputs: 1,
    xecOutputs: 1,
};
const TWO_OUT = { ...ONE_OUT, tokenOutputs: 2 };

function coins(
    atoms: bigint[],
    fuel: bigint[],
    tokenSats: bigint[] = [],
): LoadedCoins {
    return {
        tokenInputs: atoms.map((a, i) => ({
            prevOut: { txid: '11'.repeat(32), outIdx: i },
            sats: tokenSats[i] ?? DEFAULT_DUST_SATS,
            script: inputScript,
            tokenId: TOKEN_ID,
            atoms: a,
        })),
        fuelInputs: fuel.map((sats, i) => ({
            prevOut: { txid: '22'.repeat(32), outIdx: i },
            sats,
            script: inputScript,
            atoms: 0n,
        })),
    };
}

const scripts = {
    tokenOutputScript: fused,
    tokenChangeScript: tokenChange,
    changeScript: xecChange,
};

describe('client/contribution', () => {
    it('uses the smallest coin above the tier and keeps the rest', () => {
        const built = buildTierContribution(
            coins([10n, 300n, 120n], [5_000n]),
            {
                atomTier: 100n,
                minPlayers: 2,
                ...scripts,
            },
        );
        expect(built.tokenInputs.map(t => t.atoms)).to.deep.equal([120n]);
        expect(built.tokenOutputs).to.deep.equal([
            { script: fused, atoms: 100n, sats: DEFAULT_DUST_SATS },
            { script: tokenChange, atoms: 20n, sats: DEFAULT_DUST_SATS },
        ]);
        // token dust + fuel - two dust outputs - fee share
        expect(built.xecOutputs).to.deep.equal([
            {
                script: xecChange,
                sats:
                    DEFAULT_DUST_SATS +
                    5_000n -
                    2n * DEFAULT_DUST_SATS -
                    fairFeeShare(TWO_OUT, 2),
            },
        ]);
    });

    it('has no token change when the coin holds exactly the tier', () => {
        const built = buildTierContribution(coins([100n], [5_000n]), {
            atomTier: 100n,
            minPlayers: 2,
            ...scripts,
        });
        expect(built.tokenOutputs.map(o => o.atoms)).to.deep.equal([100n]);
        expect(built.xecOutputs![0].sats).to.equal(
            5_000n - fairFeeShare(ONE_OUT, 2),
        );
    });

    it('is idle below the tier, over the fee cap, or short of fuel', () => {
        const opts = { atomTier: 100n, minPlayers: 2, ...scripts };
        expect(
            buildTierContribution(coins([99n], [5_000n]), opts).tokenInputs,
        ).to.deep.equal([]);
        expect(
            buildTierContribution(coins([100n], [5_000n]), {
                ...opts,
                maxFeeSats: fairFeeShare(ONE_OUT, 2) - 1n,
            }).tokenInputs,
        ).to.deep.equal([]);
        expect(
            buildTierContribution(coins([100n], [10n]), opts).tokenInputs,
        ).to.deep.equal([]);
        expect(() =>
            buildTierContribution(coins([100n], [5_000n]), {
                ...opts,
                atomTier: 0n,
            }),
        ).to.throw('atomTier must be > 0');
    });

    it('tries a bigger token coin when the smallest cannot pay', () => {
        // The fuel coin alone is too small; only the 102-atom coin has the XEC
        const c = coins(
            [101n, 102n],
            [DEFAULT_DUST_SATS],
            [DEFAULT_DUST_SATS, 10_000n],
        );
        const got = buildTierContribution(c, {
            atomTier: 100n,
            minPlayers: 2,
            ...scripts,
        });
        expect(got.tokenInputs.map(inp => inp.atoms)).to.deep.equal([102n]);
    });

    it('fuses the rest of a balance before re-fusing a tier coin', () => {
        const opts = { atomTier: 100n, minPlayers: 2, ...scripts };
        // After a first round of a 1000-atom coin: a fused 100 and 900 change
        const next = buildTierContribution(coins([100n, 900n], [5_000n]), opts);
        expect(next.tokenInputs.map(t => t.atoms)).to.deep.equal([900n]);
        expect(next.tokenOutputs.map(o => o.atoms)).to.deep.equal([100n, 800n]);
        // Only tier coins left: re-fuse one
        const refuse = buildTierContribution(
            coins([100n, 100n], [5_000n]),
            opts,
        );
        expect(refuse.tokenInputs.map(t => t.atoms)).to.deep.equal([100n]);
    });

    it('falls back to a tier coin when no larger coin can pay', () => {
        // The 900-atom coin has no XEC of its own and the fuel coin is dust
        const c = coins(
            [900n, 100n],
            [DEFAULT_DUST_SATS],
            [DEFAULT_DUST_SATS, 10_000n],
        );
        const got = buildTierContribution(c, {
            atomTier: 100n,
            minPlayers: 2,
            ...scripts,
        });
        expect(got.tokenInputs.map(t => t.atoms)).to.deep.equal([100n]);
    });

    it('prices a full round and refuses a round size out of range', () => {
        const share = fairFeeShare(TWO_OUT, MAX_PLAYERS);
        expect(share > 0n).to.equal(true);
        expect(share < fairFeeShare(TWO_OUT, 2)).to.equal(true);
        for (const bad of [1, MAX_PLAYERS + 1]) {
            expect(() => fairFeeShare(TWO_OUT, bad)).to.throw(
                `minPlayers must be an integer from 2 to ${MAX_PLAYERS}, got ${bad}`,
            );
        }
    });

    it('charges token change its own output and SEND bytes', () => {
        // 34-byte P2PKH output + 6-byte SEND amount at 1 sat/byte
        expect(fairFeeShare(TWO_OUT, 2) - fairFeeShare(ONE_OUT, 2)).to.equal(
            40n,
        );
        expect(fairFeeShare(ONE_OUT, 8) < fairFeeShare(ONE_OUT, 2)).to.equal(
            true,
        );
    });
});
