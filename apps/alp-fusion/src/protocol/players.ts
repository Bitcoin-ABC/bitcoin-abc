// Copyright (c) 2026 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

import { MAX_PLAYERS } from './constants.js';

/**
 * Check a round size. A round takes exactly `minPlayers` players: fewer
 * than 2 turns off the tier check, and more than `MAX_PLAYERS` can exceed
 * the ALP output limit.
 *
 * @param minPlayers - Players in a round
 * @param name - Name in the error, e.g. `MIN_PLAYERS` for the env var
 * @param fail - Throws the caller's error; defaults to `Error`
 * @returns `minPlayers`
 */
export function assertMinPlayers(
    minPlayers: number,
    name = 'minPlayers',
    fail: (message: string) => never = message => {
        throw new Error(message);
    },
): number {
    if (
        !Number.isSafeInteger(minPlayers) ||
        minPlayers < 2 ||
        minPlayers > MAX_PLAYERS
    ) {
        return fail(
            `${name} must be an integer from 2 to ${MAX_PLAYERS}, got ${minPlayers}`,
        );
    }
    return minPlayers;
}
