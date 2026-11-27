// Copyright (c) 2026 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

/**
 * Equal-amount tiers. A pool `(tokenId, atomTier)` means every player
 * outputs one token output of exactly `atomTier` atoms (the fused output);
 * leftover atoms go to that player's token change.
 *
 * Without this rule each fused output carried exactly its input's atoms,
 * so an observer matched outputs to inputs by amount. With it, the
 * `atomTier` outputs are interchangeable. Token change stays linkable to
 * its input by amount, but not to any fused output.
 *
 * The coordinator cannot see whose components are whose, so it checks the
 * assembled tx: at least one `atomTier` output per player. Each client
 * runs the same check before signing, and also needs one from every other
 * player: its own extra tier outputs (e.g. change equal to the tier) don't
 * hide it.
 */

/**
 * Throw unless the SEND has at least `players` outputs of exactly
 * `atomTier` atoms.
 *
 * @param sendAtomsArray - ALP SEND amounts of the assembled tx
 * @param atomTier - Pool tier (atoms per fused output)
 * @param players - Players in the round
 * @param ownAtoms - The checking client's own token output amounts; when
 *   given, at least `players - 1` tier outputs must be someone else's
 */
export function assertTierAnonymitySet(
    sendAtomsArray: bigint[],
    atomTier: bigint,
    players: number,
    ownAtoms?: bigint[],
): void {
    if (atomTier <= 0n) {
        throw new Error('atomTier must be > 0');
    }
    const count = sendAtomsArray.filter(atoms => atoms === atomTier).length;
    if (count < players) {
        throw new Error(
            `tier anonymity set too small: ${count} outputs of ${atomTier} ` +
                `atoms for ${players} players`,
        );
    }
    if (ownAtoms !== undefined) {
        const own = ownAtoms.filter(atoms => atoms === atomTier).length;
        if (count - own < players - 1) {
            throw new Error(
                `tier anonymity set too small: ${count - own} other outputs ` +
                    `of ${atomTier} atoms for ${players} players`,
            );
        }
    }
}
