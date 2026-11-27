// Copyright (c) 2026 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

import { expect } from 'chai';

import { MAX_PLAYERS } from '../../src/protocol/constants.js';
import { assertMinPlayers } from '../../src/protocol/players.js';

describe('protocol/players', () => {
    it('accepts 2 to MAX_PLAYERS', () => {
        expect(assertMinPlayers(2)).to.equal(2);
        expect(assertMinPlayers(MAX_PLAYERS)).to.equal(MAX_PLAYERS);
    });

    it('rejects round sizes out of range or not integers', () => {
        for (const bad of [1, MAX_PLAYERS + 1, 2.5, NaN]) {
            expect(() => assertMinPlayers(bad)).to.throw(
                `minPlayers must be an integer from 2 to ${MAX_PLAYERS}, got ${bad}`,
            );
        }
    });

    it('uses the caller name and error', () => {
        class ConfigError extends Error {}
        const fail = (message: string): never => {
            throw new ConfigError(message);
        };
        expect(() => assertMinPlayers(1, 'MIN_PLAYERS', fail)).to.throw(
            ConfigError,
            'MIN_PLAYERS must be an integer from 2 to',
        );
    });
});
