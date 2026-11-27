// Copyright (c) 2026 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

/**
 * HD wallet helpers for fusion clients (Node daemons now, wallets later).
 *
 * Inputs come from every address that holds a coin the round can spend.
 * Outputs go to unused change addresses, so a fused output never shares an
 * address with the coins it came from. An output paid back to its input's
 * address tells an observer which output is whose, which removes that
 * player from everyone else's anonymity set.
 */
import { Script } from 'ecash-lib';
import type { Wallet } from 'ecash-wallet';

import type { FusionInputKey } from '../tx/sign.js';

/**
 * Keys for every address holding a spendable ALP coin of `tokenId` or a
 * pure XEC coin (fee fuel). Mint batons and other tokens are skipped.
 *
 * @param wallet - Synced HD (or single-address) ecash-wallet Wallet
 * @param tokenId - ALP token to fuse
 */
export function hdFusionKeys(
    wallet: Wallet,
    tokenId: string,
): FusionInputKey[] {
    const want = tokenId.toLowerCase();
    const addresses = new Set<string>();
    for (const utxo of wallet.spendableUtxos()) {
        const token = utxo.token;
        if (token === undefined) {
            addresses.add(utxo.address);
            continue;
        }
        if (
            token.tokenId.toLowerCase() === want &&
            token.tokenType.protocol === 'ALP' &&
            !token.isMintBaton
        ) {
            addresses.add(utxo.address);
        }
    }
    const keys: FusionInputKey[] = [];
    for (const address of addresses) {
        const keypair = wallet.getKeypairForAddress(address);
        if (keypair?.sk === undefined) {
            continue;
        }
        keys.push({ sk: keypair.sk, pubkey: keypair.pk });
    }
    return keys;
}

/**
 * The next `count` unused change scripts, without advancing `changeIndex`.
 *
 * Peek only: a failed round reuses the same addresses next time, so
 * retries do not burn through the gap limit. Indices move forward when a
 * later sync sees the addresses used.
 *
 * @param wallet - HD ecash-wallet Wallet
 * @param count - How many scripts
 */
export function freshChangeScripts(wallet: Wallet, count: number): Script[] {
    const scripts: Script[] = [];
    for (let i = 0; i < count; i++) {
        scripts.push(
            Script.fromAddress(wallet.getChangeAddress(wallet.changeIndex + i)),
        );
    }
    return scripts;
}
