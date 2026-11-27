// Copyright (c) 2026 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

/**
 * Env parsers shared by the coordinator and participant CLIs.
 * Callers pass `fail` so each CLI throws its own config error.
 */
import { ALP_MAX_ATOMS, DEFAULT_MIN_PLAYERS } from '../protocol/constants.js';
import { assertMinPlayers } from '../protocol/players.js';

/** Split a comma-separated env value, dropping empty entries. */
export function parseCsv(value: string | undefined): string[] {
    return (value ?? '')
        .split(',')
        .map(item => item.trim())
        .filter(item => item.length > 0);
}

/**
 * Parse a non-negative integer. `fail` must throw.
 *
 * @param name - Env var name, included in the error
 * @param raw - Already trimmed value
 * @param fail - Throws the caller's config error
 */
export function parseUint(
    name: string,
    raw: string,
    fail: (message: string) => never,
): number {
    if (!/^\d+$/.test(raw)) {
        return fail(`${name} must be an integer, got ${raw}`);
    }
    const n = Number(raw);
    if (!Number.isSafeInteger(n)) {
        return fail(`${name} out of range: ${raw}`);
    }
    return n;
}

/**
 * Parse a tier: atoms per fused output, 1 to the 48-bit ALP limit.
 *
 * @param name - Env var name, included in the error
 * @param raw - Already trimmed value
 * @param fail - Throws the caller's config error
 */
export function parseTierAtoms(
    name: string,
    raw: string,
    fail: (message: string) => never,
): bigint {
    if (
        !/^\d+$/.test(raw) ||
        BigInt(raw) === 0n ||
        BigInt(raw) > ALP_MAX_ATOMS
    ) {
        return fail(
            `${name} must be an integer from 1 to ${ALP_MAX_ATOMS}, got ${raw}`,
        );
    }
    return BigInt(raw);
}

/**
 * Parse MIN_PLAYERS, the exact number of players in a round. The coordinator
 * and its participants must use the same value.
 *
 * @param raw - Env value; empty or unset means `DEFAULT_MIN_PLAYERS`
 * @param fail - Throws the caller's config error
 */
export function parseMinPlayers(
    raw: string | undefined,
    fail: (message: string) => never,
): number {
    if (raw === undefined || raw.trim() === '') {
        return DEFAULT_MIN_PLAYERS;
    }
    return assertMinPlayers(
        parseUint('MIN_PLAYERS', raw.trim(), fail),
        'MIN_PLAYERS',
        fail,
    );
}
