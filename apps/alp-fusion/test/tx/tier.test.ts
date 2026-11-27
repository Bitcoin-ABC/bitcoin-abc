// Copyright (c) 2026 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

import { expect } from 'chai';

import { assertTierAnonymitySet } from '../../src/tx/tier.js';

describe('tx/tier', () => {
    it('accepts one tier output per player, with change alongside', () => {
        expect(() =>
            assertTierAnonymitySet([25n, 25n, 13n, 25n], 25n, 3),
        ).not.to.throw();
    });

    it('rejects fewer tier outputs than players', () => {
        expect(() => assertTierAnonymitySet([25n, 30n, 20n], 25n, 2)).to.throw(
            'tier anonymity set too small: 1 outputs of 25 atoms for 2 players',
        );
    });

    it("needs a tier output from each other player, not the client's own", () => {
        // Client holds both 25s (fused + change equal to the tier); peer has 40
        expect(() =>
            assertTierAnonymitySet([25n, 25n, 40n], 25n, 2, [25n, 25n]),
        ).to.throw(
            'tier anonymity set too small: 0 other outputs of 25 atoms for 2 players',
        );
        expect(() =>
            assertTierAnonymitySet([25n, 25n, 25n], 25n, 2, [25n, 25n]),
        ).not.to.throw();
    });

    it('rejects tier 0', () => {
        expect(() => assertTierAnonymitySet([0n, 0n], 0n, 2)).to.throw(
            'atomTier must be > 0',
        );
    });
});
