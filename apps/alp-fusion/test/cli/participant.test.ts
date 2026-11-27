// Copyright (c) 2026 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

import { expect } from 'chai';
import { DEFAULT_DUST_SATS, Ecc, Script, shaRmd160, toHex } from 'ecash-lib';
import { ChronikClient } from 'chronik-client';
import { Wallet } from 'ecash-wallet';
import { MockChronikClient } from 'mock-chronik-client';

import type { FusionChronik } from '../../src/client/chronik.js';
import type { LoadedCoins } from '../../src/client/fusionClient.js';
import {
    buildParticipantContribution,
    parseParticipantEnv,
    PARTICIPANT_ENV_USAGE,
    ParticipantConfigError,
    runParticipant,
    startParticipant,
} from '../../src/cli/participant.js';
import { initProto } from '../../src/protocol/messages.js';
import {
    ALP_MAX_ATOMS,
    DEFAULT_CONTROL_PORT,
    DEFAULT_MIN_PLAYERS,
    MAX_PLAYERS,
} from '../../src/protocol/constants.js';
import type { WireTokenInput } from '../../src/protocol/components.js';
import { contributionToComponents } from '../../src/protocol/components.js';
import { assembleFromComponents } from '../../src/tx/sign.js';

const TOKEN_ID =
    '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const MNEMONIC =
    'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

const ALP = {
    protocol: 'ALP' as const,
    type: 'ALP_TOKEN_TYPE_STANDARD' as const,
    number: 0,
};

function expectConfigError(fn: () => unknown, snippet: string, exitCode = 1) {
    let threw: unknown;
    try {
        fn();
    } catch (err) {
        threw = err;
    }
    expect(threw).to.be.instanceOf(ParticipantConfigError);
    const err = threw as ParticipantConfigError;
    expect(err.message).to.include(snippet);
    expect(err.exitCode).to.equal(exitCode);
}

function baseEnv(): NodeJS.Dict<string> {
    return {
        MNEMONIC,
        CHRONIK_URLS: 'https://chronik.example',
        TOKEN_ID,
        ATOM_TIER: '25',
    };
}

function keyAt(tag: number) {
    const ecc = new Ecc();
    const sk = new Uint8Array(32);
    sk[31] = tag;
    const pubkey = ecc.derivePubkey(sk);
    const script = Script.p2pkh(shaRmd160(pubkey));
    return { sk, pubkey, script };
}

/** Fresh output scripts for player `tag`, unlike any input script */
function outputsFor(tag: number) {
    const at = (kind: number) =>
        Script.p2pkh(new Uint8Array(20).fill(kind).fill(tag, 0, 1));
    return {
        tokenOutputScript: at(0xa1),
        tokenChangeScript: at(0xa2),
        changeScript: at(0xa3),
    };
}

function coinsFor(tag: number, fuelSats: bigint): LoadedCoins {
    const { sk, pubkey, script } = keyAt(tag);
    const token: WireTokenInput = {
        prevOut: { txid: '11'.repeat(32), outIdx: tag },
        sats: DEFAULT_DUST_SATS,
        script,
        tokenId: TOKEN_ID,
        atoms: 50n,
        pubkey,
        sk,
    };
    return {
        tokenInputs: [token],
        fuelInputs: [
            {
                prevOut: { txid: '22'.repeat(32), outIdx: tag },
                sats: fuelSats,
                script,
                atoms: 0n,
                pubkey,
                sk,
            },
        ],
    };
}

describe('parseParticipantEnv', () => {
    it('requires MNEMONIC, CHRONIK_URLS, and TOKEN_ID', () => {
        expectConfigError(
            () => parseParticipantEnv({}),
            'MNEMONIC is required',
        );
        expectConfigError(
            () => parseParticipantEnv({ MNEMONIC }),
            'CHRONIK_URLS is required',
        );
        expectConfigError(
            () =>
                parseParticipantEnv({
                    MNEMONIC,
                    CHRONIK_URLS: 'https://chronik.example',
                }),
            'TOKEN_ID must be 64 hex characters',
        );
        const { ATOM_TIER: _omit, ...noTier } = baseEnv();
        expectConfigError(
            () => parseParticipantEnv(noTier),
            'ATOM_TIER is required',
        );
        for (const bad of ['0', 'abc', (ALP_MAX_ATOMS + 1n).toString()]) {
            expectConfigError(
                () => parseParticipantEnv({ ...baseEnv(), ATOM_TIER: bad }),
                `ATOM_TIER must be an integer from 1 to ${ALP_MAX_ATOMS}`,
            );
        }
        expect(
            parseParticipantEnv({
                ...baseEnv(),
                ATOM_TIER: ALP_MAX_ATOMS.toString(),
            }).atomTier,
        ).to.equal(ALP_MAX_ATOMS);
    });

    it('fills host, port, tier, and minPlayers', () => {
        expect(parseParticipantEnv(baseEnv())).to.deep.equal({
            mnemonic: MNEMONIC,
            chronikUrls: ['https://chronik.example'],
            tokenId: TOKEN_ID,
            atomTier: 25n,
            coordinatorHost: '127.0.0.1',
            controlPort: DEFAULT_CONTROL_PORT,
            minPlayers: DEFAULT_MIN_PLAYERS,
            once: false,
        });
    });

    it('accepts lab overrides and --once', () => {
        const parsed = parseParticipantEnv(
            {
                ...baseEnv(),
                ATOM_TIER: '100',
                COORDINATOR_HOST: 'fusion.example',
                CONTROL_PORT: '9000',
                MIN_PLAYERS: '2',
                TOKEN_ID: TOKEN_ID.toUpperCase(),
            },
            ['--once'],
        );
        expect(parsed.atomTier).to.equal(100n);
        expect(parsed.coordinatorHost).to.equal('fusion.example');
        expect(parsed.controlPort).to.equal(9000);
        expect(parsed.minPlayers).to.equal(2);
        expect(parsed.once).to.equal(true);
        expect(parsed.tokenId).to.equal(TOKEN_ID);
    });

    it('rejects a phrase that is not 12 or 24 lowercase words', () => {
        expectConfigError(
            () => parseParticipantEnv({ ...baseEnv(), MNEMONIC: 'too short' }),
            '12 or 24 lowercase words separated by single spaces',
        );
        expectConfigError(
            () =>
                parseParticipantEnv({
                    ...baseEnv(),
                    MNEMONIC: MNEMONIC.toUpperCase(),
                }),
            'lowercase words separated by single spaces',
        );
        expectConfigError(
            () =>
                parseParticipantEnv({
                    ...baseEnv(),
                    MNEMONIC: MNEMONIC.replace(' ', '  '),
                }),
            'single spaces',
        );
        for (const bad of ['1', String(MAX_PLAYERS + 1)]) {
            expectConfigError(
                () => parseParticipantEnv({ ...baseEnv(), MIN_PLAYERS: bad }),
                `MIN_PLAYERS must be an integer from 2 to ${MAX_PLAYERS}`,
            );
        }
        expect(
            parseParticipantEnv({
                ...baseEnv(),
                MIN_PLAYERS: String(MAX_PLAYERS),
            }).minPlayers,
        ).to.equal(MAX_PLAYERS);
    });

    it('strips a leading -- so pnpm can forward --once', () => {
        const parsed = parseParticipantEnv(baseEnv(), ['--', '--once']);
        expect(parsed.once).to.equal(true);
    });

    it('prints usage on --help with exitCode 0', () => {
        expectConfigError(
            () => parseParticipantEnv(baseEnv(), ['--help']),
            PARTICIPANT_ENV_USAGE.trim(),
            0,
        );
    });
});

describe('buildParticipantContribution', () => {
    before(async () => {
        await initProto();
    });

    it('returns idle when fuel cannot cover dust change plus the fee share', () => {
        const built = buildParticipantContribution(
            coinsFor(1, 1n),
            25n,
            2,
            outputsFor(1),
        );
        expect(built.tokenInputs).to.have.length(0);
    });

    it('returns idle when no coin holds the tier', () => {
        const built = buildParticipantContribution(
            coinsFor(1, 80_000n),
            51n,
            2,
            outputsFor(1),
        );
        expect(built.tokenInputs).to.have.length(0);
    });

    it('assembles tier rounds of 2 and 8 with mixed token change', () => {
        for (const players of [2, 8]) {
            const contribs = [];
            for (let tag = 1; tag <= players; tag++) {
                // Odd players hold exactly the tier (no token change);
                // even players hold 50 atoms and keep 25 as change.
                const tier = 25n;
                const coins = coinsFor(tag, 80_000n + BigInt(tag));
                if (tag % 2 === 1) {
                    coins.tokenInputs[0] = {
                        ...coins.tokenInputs[0],
                        atoms: tier,
                    };
                }
                const built = buildParticipantContribution(
                    coins,
                    tier,
                    players,
                    outputsFor(tag),
                );
                expect(built.tokenInputs).to.have.length(1);
                expect(built.tokenOutputs[0].atoms).to.equal(tier);
                expect(built.tokenOutputs).to.have.length(
                    tag % 2 === 1 ? 1 : 2,
                );
                contribs.push(built);
            }
            const blobs = contribs.flatMap(contrib =>
                contributionToComponents(contrib),
            );
            // assembleFromComponents enforces the fee (no underpay, surplus
            // below pad + 1 per player)
            const { assembled } = assembleFromComponents(TOKEN_ID, blobs);
            expect(
                assembled.sendAtomsArray.filter(a => a === 25n).length,
            ).to.equal(players + Math.floor(players / 2));
        }
    });
});

/** Hash160 hex of the participant's HD address (receive or change). */
function hdPkh(forChange: boolean, index: number): string {
    const wallet = Wallet.fromMnemonic(MNEMONIC, {} as ChronikClient, {
        hd: true,
    });
    const address = forChange
        ? wallet.getChangeAddress(index)
        : wallet.getReceiveAddress(index);
    return toHex(wallet.getKeypairForAddress(address)!.pkh);
}

describe('startParticipant once', () => {
    it('spends from HD addresses and pays fresh change addresses', async () => {
        const chronik = new MockChronikClient();
        chronik.setBlockchainInfo({
            tipHash: '00'.repeat(32),
            tipHeight: 800_000,
        });
        // Token on the funding address; fuel left on change/0 by an
        // earlier round. Both must be found by discovery.
        chronik.setUtxosByScript('p2pkh', hdPkh(false, 0), [
            {
                outpoint: { txid: 'aa'.repeat(32), outIdx: 0 },
                blockHeight: 100,
                isCoinbase: false,
                sats: DEFAULT_DUST_SATS,
                isFinal: true,
                token: {
                    tokenId: TOKEN_ID,
                    tokenType: ALP,
                    atoms: 40n,
                    isMintBaton: false,
                },
            },
        ]);
        chronik.setUtxosByScript('p2pkh', hdPkh(true, 0), [
            {
                outpoint: { txid: 'bb'.repeat(32), outIdx: 1 },
                blockHeight: 100,
                isCoinbase: false,
                sats: 50_000n,
                isFinal: true,
            },
        ]);
        const inputScripts = new Set([hdPkh(false, 0), hdPkh(true, 0)]);
        const started = await startParticipant(
            parseParticipantEnv({ ...baseEnv(), MIN_PLAYERS: '2', ONCE: '1' }),
            {
                createChronik: () => chronik as unknown as FusionChronik,
                runRound: async args => {
                    const { contribution } = args;
                    expect(contribution.tokenInputs).to.have.length(1);
                    expect(contribution.fuelInputs).to.have.length(1);
                    const outScripts = [
                        ...contribution.tokenOutputs,
                        ...(contribution.xecOutputs ?? []),
                    ].map(o => o.script.toHex());
                    // change/0 is used, so the fused output (25 of 40 atoms), the
                    // token change (15) and XEC change go to change/1..3
                    expect(
                        contribution.tokenOutputs.map(o => o.atoms),
                    ).to.deep.equal([25n, 15n]);
                    expect(outScripts).to.deep.equal(
                        [1, 2, 3].map(i =>
                            Script.p2pkh(
                                Buffer.from(hdPkh(true, i), 'hex'),
                            ).toHex(),
                        ),
                    );
                    for (const pkh of inputScripts) {
                        expect(
                            outScripts.includes(
                                Script.p2pkh(Buffer.from(pkh, 'hex')).toHex(),
                            ),
                        ).to.equal(false);
                    }
                    return {
                        rawTx: new Uint8Array([1]),
                        txid: 'dd'.repeat(32),
                    };
                },
            },
        );
        await runParticipant(started);
        expect(started.wallet.changeIndex).to.equal(1);
    });

    it('loads Chronik UTXOs and runs one round', async () => {
        const pkh = hdPkh(false, 0);
        const chronik = new MockChronikClient();
        chronik.setBlockchainInfo({
            tipHash: '00'.repeat(32),
            tipHeight: 800_000,
        });
        chronik.setUtxosByScript('p2pkh', pkh, [
            {
                outpoint: { txid: 'aa'.repeat(32), outIdx: 0 },
                blockHeight: 100,
                isCoinbase: false,
                sats: DEFAULT_DUST_SATS,
                isFinal: true,
                token: {
                    tokenId: TOKEN_ID,
                    tokenType: ALP,
                    atoms: 40n,
                    isMintBaton: false,
                },
            },
            {
                outpoint: { txid: 'bb'.repeat(32), outIdx: 1 },
                blockHeight: 100,
                isCoinbase: false,
                sats: 50_000n,
                isFinal: true,
            },
        ]);
        const logs: string[] = [];
        const started = await startParticipant(
            parseParticipantEnv({ ...baseEnv(), MIN_PLAYERS: '2', ONCE: '1' }),
            {
                createChronik: () => chronik as unknown as FusionChronik,
                runRound: async args => {
                    expect(args.contribution.tokenInputs).to.have.length(1);
                    expect(args.contribution.tokenInputs[0].atoms).to.equal(
                        40n,
                    );
                    expect(args.atomTier).to.equal(25n);
                    return {
                        rawTx: new Uint8Array([1]),
                        txid: 'cc'.repeat(32),
                    };
                },
                log: line => {
                    logs.push(line);
                },
            },
        );
        await runParticipant(started);
        expect(logs.some(line => line.includes('ecash:'))).to.equal(true);
        expect(logs.some(line => line.includes('cc'.repeat(32)))).to.equal(
            true,
        );
    });
});
