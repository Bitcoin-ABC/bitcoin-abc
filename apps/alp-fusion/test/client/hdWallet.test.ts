// Copyright (c) 2026 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

import { expect } from 'chai';
import { ChronikClient } from 'chronik-client';
import { Script } from 'ecash-lib';
import { Wallet } from 'ecash-wallet';

import { freshChangeScripts } from '../../src/client/hdWallet.js';

const MNEMONIC =
    'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

describe('client/hdWallet', () => {
    it('peeks unused change scripts without advancing changeIndex', () => {
        const wallet = Wallet.fromMnemonic(MNEMONIC, {} as ChronikClient, {
            hd: true,
            changeIndex: 4,
        });
        const scripts = freshChangeScripts(wallet, 2).map(s => s.toHex());
        expect(scripts).to.deep.equal([
            Script.fromAddress(wallet.getChangeAddress(4)).toHex(),
            Script.fromAddress(wallet.getChangeAddress(5)).toHex(),
        ]);
        expect(wallet.changeIndex).to.equal(4);
    });
});
