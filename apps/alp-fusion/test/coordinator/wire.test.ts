// Copyright (c) 2026 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

import { expect } from 'chai';
import {
    DEFAULT_DUST_SATS,
    DEFAULT_FEE_SATS_PER_KB,
    Ecc,
    parseAlp,
    parseEmppScript,
    Script,
    SEND_STR,
    sha256,
    shaRmd160,
    toHex,
    Tx,
} from 'ecash-lib';

import { finalizeBlindSigs } from 'ecash-lib';

import { runWireRound, SaltDisclosures } from '../../src/client/wire.js';
import { FusionCoordinator } from '../../src/coordinator/wire.js';
import {
    asBytes,
    componentsToContribution,
    contributionToComponents,
    encodeContribution,
    saltedComponentHash,
    type WireContribution,
    type WireFuelInput,
    type WireTokenInput,
} from '../../src/protocol/components.js';
import {
    buildPlayerCommit,
    readBlindSigScalars,
} from '../../src/protocol/commit.js';
import {
    MAX_FRAME_PAYLOAD_BYTES,
    MAX_PLAYERS,
    MAX_POOLS_PER_SESSION,
    PROTOCOL_VERSION,
} from '../../src/protocol/constants.js';
import {
    connect,
    listen,
    type FusionConnection,
} from '../../src/protocol/connection.js';
import { CovertSubmitter } from '../../src/protocol/covert.js';
import { tokenIdToBytes } from '../../src/protocol/hash.js';
import {
    decodeComponent,
    decodeMessage,
    encodeMessage,
    getTypes,
    initProto,
} from '../../src/protocol/messages.js';
import { estimateAlpSendFeeSats } from '../../src/tx/assemble.js';
import type {
    FusionChain,
    FusionChainOutput,
} from '../../src/tx/matchInputs.js';
import {
    assembleFromComponents,
    keysFromContribution,
    prevOutsFromContribution,
    signOwnedInputs,
} from '../../src/tx/sign.js';
import type { FusionTokenOutput } from '../../src/tx/types.js';
import { listenMockSocks5 } from '../protocol/helpers/mockSocks5.js';

const TOKEN_ID =
    '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

const ecc = new Ecc();
const keysByTag = new Map<number, { sk: Buffer; pk: Buffer }>();

function keypair(tag: number): { sk: Buffer; pk: Buffer } {
    const hit = keysByTag.get(tag);
    if (hit) {
        return hit;
    }
    const sk = Buffer.alloc(32);
    sk.writeUInt32BE(tag + 1, 28);
    const created = { sk, pk: Buffer.from(ecc.derivePubkey(sk)) };
    keysByTag.set(tag, created);
    return created;
}

function dummyPubkey(tag: number): Buffer {
    return keypair(tag).pk;
}

function scriptFromPub(pk: Uint8Array): Script {
    return Script.p2pkh(shaRmd160(pk));
}

function tokenIn(outIdx: number, atoms: bigint, tag: number): WireTokenInput {
    const { sk, pk: pubkey } = keypair(tag);
    return {
        prevOut: { txid: '11'.repeat(32), outIdx },
        sats: DEFAULT_DUST_SATS,
        script: scriptFromPub(pubkey),
        tokenId: TOKEN_ID,
        atoms,
        pubkey,
        sk,
    };
}

function tokenOut(atoms: bigint, tag: number): FusionTokenOutput {
    return { script: scriptFromPub(dummyPubkey(tag)), atoms };
}

function pairPlayers(
    i: number,
    j: number,
    atoms = 50n,
): { a: WireContribution; b: WireContribution } {
    const inputsA = [tokenIn(i, atoms, 0xa0 + i)];
    const outsA = [tokenOut(atoms, 0xb0 + i)];
    const inputsB = [tokenIn(j, atoms, 0xa0 + j)];
    const outsB = [tokenOut(atoms, 0xb0 + j)];
    return {
        a: {
            tokenInputs: inputsA,
            tokenOutputs: outsA,
            fuelInputs: fundFuel(
                [...inputsA, ...inputsB],
                [...outsA, ...outsB],
                0xc0 + i,
                i,
            ),
        },
        b: {
            tokenInputs: inputsB,
            tokenOutputs: outsB,
        },
    };
}

function chainFor(
    contribs: WireContribution[],
    lie?: { txid: string; outIdx: number; atoms: bigint },
): FusionChain {
    const byTx = new Map<string, FusionChainOutput[]>();
    const place = (txid: string, outIdx: number, output: FusionChainOutput) => {
        const outputs = byTx.get(txid) ?? [];
        outputs[outIdx] = output;
        byTx.set(txid, outputs);
    };
    for (const contrib of contribs) {
        for (const inp of contrib.tokenInputs) {
            const txid =
                typeof inp.prevOut.txid === 'string'
                    ? inp.prevOut.txid
                    : Buffer.from(inp.prevOut.txid).toString('hex');
            place(txid, inp.prevOut.outIdx, {
                sats: inp.sats,
                outputScript: toHex(inp.script.bytecode),
                token: {
                    tokenId: TOKEN_ID,
                    tokenType: { protocol: 'ALP' },
                    atoms: inp.atoms,
                    isMintBaton: false,
                },
            });
        }
        for (const inp of contrib.fuelInputs ?? []) {
            const txid =
                typeof inp.prevOut.txid === 'string'
                    ? inp.prevOut.txid
                    : Buffer.from(inp.prevOut.txid).toString('hex');
            place(txid, inp.prevOut.outIdx, {
                sats: inp.sats,
                outputScript: toHex(inp.script.bytecode),
            });
        }
    }
    if (lie) {
        const output = byTx.get(lie.txid)?.[lie.outIdx];
        if (output?.token) {
            output.token = { ...output.token, atoms: lie.atoms };
        }
    }
    return {
        tx: async (txid: string) => ({ outputs: byTx.get(txid) ?? [] }),
    };
}

function dustFuel(
    tag: number,
    outIdx: number,
    dust = DEFAULT_DUST_SATS,
): WireFuelInput[] {
    const { sk, pk: pubkey } = keypair(tag);
    return [
        {
            prevOut: { txid: '22'.repeat(32), outIdx },
            sats: dust,
            script: scriptFromPub(pubkey),
            atoms: 0n,
            pubkey,
            sk,
        },
    ];
}

function fundFuel(
    tokenInputs: WireTokenInput[],
    tokenOutputs: FusionTokenOutput[],
    tag = 0xcc,
    fuelOutIdx = 0,
    extraFuel: WireFuelInput[] = [],
): WireFuelInput[] {
    const { sk, pk: pubkey } = keypair(tag);
    const placeholder = {
        prevOut: { txid: '22'.repeat(32), outIdx: fuelOutIdx },
        sats: 1n,
        script: scriptFromPub(pubkey),
        atoms: 0n,
    };
    const shaped = {
        tokenId: TOKEN_ID,
        tokenInputs,
        tokenOutputs,
        fuelInputs: [placeholder, ...extraFuel],
        feePerKb: DEFAULT_FEE_SATS_PER_KB,
    };
    const { feeSats } = estimateAlpSendFeeSats(shaped);
    const outSats = BigInt(tokenOutputs.length) * DEFAULT_DUST_SATS;
    const inSats = BigInt(tokenInputs.length) * DEFAULT_DUST_SATS;
    const extraIn = extraFuel.reduce((sum, f) => sum + f.sats, 0n);
    return [
        {
            prevOut: { txid: '22'.repeat(32), outIdx: fuelOutIdx },
            sats: outSats + feeSats - inSats - extraIn,
            script: scriptFromPub(pubkey),
            atoms: 0n,
            pubkey,
            sk,
        },
    ];
}

describe('wire components', () => {
    before(async () => {
        await initProto();
    });

    it('roundtrips a contribution through Component blobs', () => {
        const tokenInputs = [tokenIn(0, 40n, 0xa1)];
        const tokenOutputs = [tokenOut(40n, 0xb1)];
        const fuelInputs = fundFuel(tokenInputs, tokenOutputs);
        const contrib: WireContribution = {
            tokenInputs,
            tokenOutputs,
            fuelInputs,
        };
        const encoded = encodeContribution(contrib);
        const blobs = encoded.map(item => item.component);
        expect(blobs).to.have.length(3);
        const back = componentsToContribution('p', TOKEN_ID, blobs);
        expect(back.tokenInputs).to.have.length(1);
        expect(back.tokenInputs[0].atoms).to.equal(40n);
        expect(back.tokenOutputs).to.have.length(1);
        expect(back.fuelInputs).to.have.length(1);
        const commitment = toHexish(
            saltedComponentHash(encoded[0].salt, blobs[0]),
        );
        expect(commitment).to.have.length(64);
        expect(commitment).to.not.equal(toHexish(sha256(blobs[0])));
    });

    it('rejects a pubkey that does not match the P2PKH script', () => {
        const inp = tokenIn(0, 10n, 0xa1);
        inp.pubkey = dummyPubkey(0xa2);
        expect(() =>
            contributionToComponents({
                tokenInputs: [inp],
                tokenOutputs: [tokenOut(10n, 0xb1)],
            }),
        ).to.throw(/P2PKH/);
    });
});

describe('FusionCoordinator wire round', function () {
    this.timeout(15_000);

    before(async () => {
        await initProto();
    });

    it('hello → join → covert reveal → signed ALP SEND', async () => {
        const broadcasts: string[] = [];
        const inputsA = [tokenIn(0, 40n, 0xa1)];
        const outsA = [tokenOut(40n, 0xb1)];
        const inputsB = [tokenIn(1, 60n, 0xa2)];
        const outsB = [tokenOut(40n, 0xb2), tokenOut(20n, 0xb3)];
        const fuelB = dustFuel(0xcd, 9);
        const fuel = fundFuel(
            [...inputsA, ...inputsB],
            [...outsA, ...outsB],
            0xcc,
            0,
            fuelB,
        );
        const contribA: WireContribution = {
            tokenInputs: inputsA,
            tokenOutputs: outsA,
            fuelInputs: fuel,
        };
        const contribB: WireContribution = {
            tokenInputs: inputsB,
            tokenOutputs: outsB,
            fuelInputs: fuelB,
        };
        const coord = new FusionCoordinator({
            minPlayers: 2,
            atomTiers: [40n],
            shuffleSeed: 42,
            recvTimeoutMs: 5_000,
            roundTimeoutMs: 8_000,
            chronik: {
                ...chainFor([contribA, contribB]),
                broadcastTx: async raw => {
                    const hex =
                        typeof raw === 'string'
                            ? raw
                            : Buffer.from(raw).toString('hex');
                    broadcasts.push(hex);
                    return { txid: Tx.deser(Buffer.from(hex, 'hex')).txid() };
                },
            },
        });
        await coord.start('127.0.0.1');
        try {
            const [a, b] = await Promise.all([
                runWireRound({
                    host: '127.0.0.1',
                    port: coord.controlPort,
                    tokenId: TOKEN_ID,
                    atomTier: 40n,
                    minPlayers: 2,
                    contribution: contribA,
                    recvTimeoutMs: 5_000,
                    covertTimeoutMs: 5_000,
                }),
                runWireRound({
                    host: '127.0.0.1',
                    port: coord.controlPort,
                    tokenId: TOKEN_ID,
                    atomTier: 40n,
                    minPlayers: 2,
                    contribution: contribB,
                    recvTimeoutMs: 5_000,
                    covertTimeoutMs: 5_000,
                }),
            ]);

            expect(a.txid).to.equal(b.txid);
            expect(broadcasts).to.have.length(1);
            expect(a.txid).to.equal(
                Tx.deser(Buffer.from(broadcasts[0], 'hex')).txid(),
            );
            const tx = Tx.deser(a.rawTx);
            expect(
                tx.inputs.every(inp => (inp.script?.bytecode.length ?? 0) > 0),
            ).to.equal(true);
            expect(tx.outputs.length).to.equal(4);
            const pushes = parseEmppScript(tx.outputs[0].script);
            const alp = parseAlp(pushes![0]);
            expect(alp?.txType).to.equal(SEND_STR);
            if (alp?.txType !== SEND_STR) {
                throw new Error('expected SEND');
            }
            expect(alp.sendAtomsArray.reduce((n, x) => n + x, 0n)).to.equal(
                100n,
            );
            expect(
                [...alp.sendAtomsArray].sort((x, y) => Number(x - y)),
            ).to.deep.equal([20n, 40n, 40n]);
        } finally {
            await coord.close();
        }
    });

    it('assembles when maxEarlyCovert is below the component count', async () => {
        const coord = new FusionCoordinator({
            minPlayers: 2,
            atomTiers: [50n],
            maxEarlyCovert: 1,
            recvTimeoutMs: 5_000,
            roundTimeoutMs: 8_000,
        });
        await coord.start('127.0.0.1');
        const pair = pairPlayers(60, 61);
        try {
            const [a, b] = await Promise.all([
                joinRound(coord, pair.a),
                joinRound(coord, pair.b),
            ]);
            expect(a.txid).to.equal(b.txid);
            expect(a.rawTx.length).to.be.greaterThan(0);
        } finally {
            await coord.close();
        }
    });

    it('drops a player who withholds covert components and retries', async () => {
        const coord = new FusionCoordinator({
            minPlayers: 2,
            atomTiers: [50n],
            recvTimeoutMs: 1_500,
            roundTimeoutMs: 400,
        });
        await coord.start('127.0.0.1');
        const first = pairPlayers(80, 81);
        const retry = pairPlayers(84, 85);
        const blamed = commitWithoutCovert(coord, first.b);
        const honest = runWireRound({
            host: '127.0.0.1',
            port: coord.controlPort,
            tokenId: TOKEN_ID,
            atomTier: 50n,
            minPlayers: 2,
            contribution: first.a,
            openSaltsOnRestart: true,
            disclosures: new SaltDisclosures(),
            onRestart: () => retry.a,
            recvTimeoutMs: 10_000,
            covertTimeoutMs: 3_000,
        });
        const partnerRound = (async () => {
            await blamed;
            await new Promise(resolve => setTimeout(resolve, 2_500));
            return runWireRound({
                host: '127.0.0.1',
                port: coord.controlPort,
                tokenId: TOKEN_ID,
                atomTier: 50n,
                minPlayers: 2,
                contribution: retry.b,
                recvTimeoutMs: 8_000,
                covertTimeoutMs: 3_000,
            });
        })();
        try {
            const [fused, partner] = await Promise.all([honest, partnerRound]);
            expect(fused.txid).to.equal(partner.txid);
            expect(fused.rawTx.length).to.be.greaterThan(0);
        } finally {
            await coord.close();
        }
    });

    it('refuses to open salts unless openSaltsOnRestart is set', async () => {
        const coord = new FusionCoordinator({
            minPlayers: 2,
            atomTiers: [50n],
            recvTimeoutMs: 1_500,
            roundTimeoutMs: 400,
        });
        await coord.start('127.0.0.1');
        const first = pairPlayers(86, 87);
        const blamed = commitWithoutCovert(coord, first.b);
        let err: Error | undefined;
        try {
            await runWireRound({
                host: '127.0.0.1',
                port: coord.controlPort,
                tokenId: TOKEN_ID,
                atomTier: 50n,
                minPlayers: 2,
                contribution: first.a,
                onRestart: () => {
                    throw new Error('must not be called');
                },
                recvTimeoutMs: 10_000,
                covertTimeoutMs: 3_000,
            });
        } catch (e) {
            err = e as Error;
        } finally {
            await blamed.catch(() => undefined);
            await coord.close();
        }
        expect(err?.message).to.equal(
            'coordinator requested salt openings; refused ' +
                '(openSaltsOnRestart is off)',
        );
    });

    it('rejects a retry that reuses an opened outpoint', async () => {
        const coord = new FusionCoordinator({
            minPlayers: 2,
            atomTiers: [50n],
            recvTimeoutMs: 1_500,
            roundTimeoutMs: 400,
        });
        await coord.start('127.0.0.1');
        const first = pairPlayers(88, 89);
        const blamed = commitWithoutCovert(coord, first.b);
        let err: Error | undefined;
        try {
            await runWireRound({
                host: '127.0.0.1',
                port: coord.controlPort,
                tokenId: TOKEN_ID,
                atomTier: 50n,
                minPlayers: 2,
                contribution: first.a,
                openSaltsOnRestart: true,
                disclosures: new SaltDisclosures(),
                // Same coins again: the coordinator already saw them opened
                onRestart: () => first.a,
                recvTimeoutMs: 10_000,
                covertTimeoutMs: 3_000,
            });
        } catch (e) {
            err = e as Error;
        } finally {
            await blamed.catch(() => undefined);
            await coord.close();
        }
        expect(err?.message).to.equal(
            'retry contribution reuses an opened outpoint or output script',
        );
    });

    it('refuses opened coins in a later round that shares disclosures', async () => {
        const coord = new FusionCoordinator({
            minPlayers: 2,
            atomTiers: [50n],
            recvTimeoutMs: 1_500,
            roundTimeoutMs: 400,
        });
        await coord.start('127.0.0.1');
        const first = pairPlayers(94, 95);
        const disclosures = new SaltDisclosures();
        const blamed = commitWithoutCovert(coord, first.b);
        let firstErr: Error | undefined;
        let secondErr: Error | undefined;
        try {
            // Cleared, but no fresh coins: the round ends after the opening
            await runWireRound({
                host: '127.0.0.1',
                port: coord.controlPort,
                tokenId: TOKEN_ID,
                atomTier: 50n,
                minPlayers: 2,
                contribution: first.a,
                openSaltsOnRestart: true,
                disclosures,
                recvTimeoutMs: 10_000,
                covertTimeoutMs: 3_000,
            }).catch(e => {
                firstErr = e as Error;
            });
            // The caller's next round picks the same unspent coins
            await runWireRound({
                host: '127.0.0.1',
                port: coord.controlPort,
                tokenId: TOKEN_ID,
                atomTier: 50n,
                minPlayers: 2,
                contribution: first.a,
                openSaltsOnRestart: true,
                disclosures,
            }).catch(e => {
                secondErr = e as Error;
            });
        } finally {
            await blamed.catch(() => undefined);
            await coord.close();
        }
        expect(firstErr?.message).to.equal(
            'covert restart requires a fresh contribution',
        );
        expect(secondErr?.message).to.equal(
            'contribution reuses an opened outpoint or output script',
        );
    });

    it('SaltDisclosures claims keys for one running round at a time', () => {
        const first = pairPlayers(100, 101);
        const a = encodeContribution(first.a).map(item => item.component);
        const b = encodeContribution(first.b).map(item => item.component);
        const disclosures = new SaltDisclosures();
        const release = disclosures.reserve(a);
        expect(() => disclosures.reserve(a)).to.throw(
            'contribution overlaps another round using these disclosures',
        );
        // A disjoint contribution can run alongside
        disclosures.reserve(b)();
        release();
        // Released and never opened: free again
        disclosures.reserve(a)();
        disclosures.record(a);
        expect(() => disclosures.reserve(a)).to.throw(
            'contribution reuses an opened outpoint or output script',
        );
    });

    it('refuses a concurrent round that shares a contribution', async () => {
        const coord = new FusionCoordinator({
            minPlayers: 2,
            atomTiers: [100n],
        });
        await coord.start('127.0.0.1');
        const first = pairPlayers(102, 103);
        const disclosures = new SaltDisclosures();
        const args = {
            host: '127.0.0.1',
            port: coord.controlPort,
            tokenId: TOKEN_ID,
            atomTier: 100n,
            minPlayers: 2,
            contribution: first.a,
            openSaltsOnRestart: true,
            disclosures,
            recvTimeoutMs: 5_000,
        };
        // Waits in the pool for a second player
        const waiting = runWireRound(args).catch(() => undefined);
        let err: Error | undefined;
        try {
            await runWireRound(args).catch(e => {
                err = e as Error;
            });
        } finally {
            await coord.close();
            await waiting;
        }
        expect(err?.message).to.equal(
            'contribution overlaps another round using these disclosures',
        );
    });

    it('opens salts without waiting for covert sockets to close', async () => {
        // Covert submits and closes are spread over up to 2s. The
        // coordinator allows 1s for openings after RestartRound.
        const coord = new FusionCoordinator({
            minPlayers: 2,
            atomTiers: [50n],
            recvTimeoutMs: 1_000,
            roundTimeoutMs: 3_000,
        });
        await coord.start('127.0.0.1');
        const first = pairPlayers(104, 105);
        const blamed = commitWithoutCovert(coord, first.b);
        let err: Error | undefined;
        try {
            await runWireRound({
                host: '127.0.0.1',
                port: coord.controlPort,
                tokenId: TOKEN_ID,
                atomTier: 50n,
                minPlayers: 2,
                contribution: first.a,
                openSaltsOnRestart: true,
                disclosures: new SaltDisclosures(),
                onRestart: () => {
                    throw new Error('cleared');
                },
                recvTimeoutMs: 10_000,
                covertRandSpanMs: 2_000,
                covertTimeoutMs: 5_000,
            });
        } catch (e) {
            err = e as Error;
        } finally {
            await blamed.catch(() => undefined);
            await coord.close();
        }
        expect(err?.message).to.equal('cleared');
    });

    it('stops a failed retry while earlier covert sockets are closing', async () => {
        const coord = new FusionCoordinator({
            minPlayers: 2,
            atomTiers: [50n],
            recvTimeoutMs: 1_500,
            roundTimeoutMs: 1_000,
        });
        await coord.start('127.0.0.1');
        const first = pairPlayers(110, 111);
        const retry = pairPlayers(112, 113);
        const retryComponents = encodeContribution(retry.a).map(
            item => item.component,
        );
        const disclosures = new SaltDisclosures();
        const peers = [commitWithoutCovert(coord, first.b)];
        const control = await connect('127.0.0.1', coord.controlPort);
        // Sockets of the first attempt cannot finish until this opens
        let openGate = () => {};
        const gate = new Promise<void>(resolve => {
            openGate = resolve;
        });
        let retrying = false;
        let acked = 0;
        let closed = 0;
        const dialCovert = async () => {
            const conn = await connect('127.0.0.1', coord.covertPort);
            const isRetry = retrying;
            const recv = conn.recvMessage.bind(conn);
            const close = conn.close.bind(conn);
            conn.recvMessage = async timeoutMs => {
                const raw = await recv(timeoutMs);
                if (isRetry) {
                    acked += 1;
                } else {
                    await gate;
                }
                return raw;
            };
            conn.close = () => {
                if (isRetry) {
                    closed += 1;
                }
                close();
            };
            return conn;
        };
        const until = async (done: () => boolean, timeoutMs: number) => {
            const deadline = Date.now() + timeoutMs;
            while (!done() && Date.now() < deadline) {
                await new Promise(resolve => setTimeout(resolve, 10));
            }
        };
        let err: Error | undefined;
        const round = runWireRound({
            host: '127.0.0.1',
            port: coord.controlPort,
            tokenId: TOKEN_ID,
            atomTier: 50n,
            minPlayers: 2,
            contribution: first.a,
            openSaltsOnRestart: true,
            disclosures,
            onRestart: () => {
                retrying = true;
                peers.push(commitWithoutCovert(coord, retry.b));
                return retry.a;
            },
            dialControl: async () => control,
            dialCovert,
            recvTimeoutMs: 10_000,
        }).catch(e => {
            err = e as Error;
        });
        try {
            await until(() => acked === retryComponents.length, 10_000);
            expect(acked).to.equal(retryComponents.length);
            // Fail the retry
            control.close();
            await until(() => closed === retryComponents.length, 1_000);
            expect(closed).to.equal(retryComponents.length);
            // Still cleaning up, so the coins stay claimed
            expect(() => disclosures.reserve(retryComponents)).to.throw(
                'contribution overlaps another round using these disclosures',
            );
        } finally {
            openGate();
            await round;
            await Promise.all(peers.map(peer => peer.catch(() => undefined)));
            await coord.close();
        }
        expect(err?.message).to.equal('Connection closed');
        disclosures.reserve(retryComponents)();
    });

    it('requires disclosures to open salts', async () => {
        const first = pairPlayers(96, 97);
        let err: Error | undefined;
        await runWireRound({
            host: '127.0.0.1',
            port: 1,
            tokenId: TOKEN_ID,
            atomTier: 100n,
            minPlayers: 2,
            contribution: first.a,
            openSaltsOnRestart: true,
        }).catch(e => {
            err = e as Error;
        });
        expect(err?.message).to.equal(
            'openSaltsOnRestart requires disclosures shared across rounds',
        );
    });

    it('waits for the verdict on the coordinator budget, not its own', async () => {
        // The withholding peer holds its socket for 4s, so the verdict
        // comes about 4s after the restart. The client's own receive
        // budget (3 x 1s) is shorter than that.
        const coord = new FusionCoordinator({
            minPlayers: 2,
            atomTiers: [50n],
            recvTimeoutMs: 6_000,
            roundTimeoutMs: 400,
        });
        await coord.start('127.0.0.1');
        const first = pairPlayers(98, 99);
        const blamed = commitWithoutCovert(coord, first.b);
        let err: Error | undefined;
        try {
            await runWireRound({
                host: '127.0.0.1',
                port: coord.controlPort,
                tokenId: TOKEN_ID,
                atomTier: 50n,
                minPlayers: 2,
                contribution: first.a,
                openSaltsOnRestart: true,
                disclosures: new SaltDisclosures(),
                onRestart: () => {
                    throw new Error('cleared');
                },
                recvTimeoutMs: 1_000,
                covertTimeoutMs: 3_000,
            });
        } catch (e) {
            err = e as Error;
        } finally {
            await blamed.catch(() => undefined);
            await coord.close();
        }
        expect(err?.message).to.equal('cleared');
    });

    it('pool status updates renew the wait for FusionBegin', async () => {
        const coord = new FusionCoordinator({
            minPlayers: 3,
            atomTiers: [50n],
        });
        await coord.start('127.0.0.1');
        const types = await getTypes();
        const peers: FusionConnection[] = [];
        const joinPeer = async () => {
            const conn = await connect('127.0.0.1', coord.controlPort);
            peers.push(conn);
            await conn.sendMessage(
                encodeMessage(types.ClientMessage, 'clienthello', {
                    version: PROTOCOL_VERSION,
                }),
            );
            await recvSkipStatus(conn, types, 3_000);
            await conn.sendMessage(
                encodeMessage(types.ClientMessage, 'joinpools', {
                    pools: [
                        {
                            tokenId: Buffer.from(tokenIdToBytes(TOKEN_ID)),
                            atomTier: 50n,
                        },
                    ],
                    tags: [],
                }),
            );
        };
        let err: Error | undefined;
        const first = runWireRound({
            host: '127.0.0.1',
            port: coord.controlPort,
            tokenId: TOKEN_ID,
            atomTier: 50n,
            minPlayers: 3,
            contribution: pairPlayers(108, 109).a,
            recvTimeoutMs: 1_000,
        }).catch(e => {
            err = e as Error;
        });
        try {
            // The pool fills 1.4s after the first join, past its 1s timeout
            await new Promise(resolve => setTimeout(resolve, 700));
            await joinPeer();
            await new Promise(resolve => setTimeout(resolve, 700));
            await joinPeer();
            const begin = await recvSkipStatus(peers[1], types, 3_000);
            expect(begin.field).to.equal('fusionbegin');
            expect(err).to.equal(undefined);
        } finally {
            for (const conn of peers) {
                conn.close();
            }
            await coord.close();
            await first;
        }
    });

    it('gives a late committer the full reveal window', async () => {
        const coord = new FusionCoordinator({
            minPlayers: 2,
            atomTiers: [50n],
            roundTimeoutMs: 1_500,
        });
        await coord.start('127.0.0.1');
        const players = pairPlayers(106, 107);
        // Commits at once, so its own 1.5s clock ends before the peer reveals
        const early = runWireRound({
            host: '127.0.0.1',
            port: coord.controlPort,
            tokenId: TOKEN_ID,
            atomTier: 50n,
            minPlayers: 2,
            contribution: players.a,
        }).catch(() => undefined);
        try {
            const late = await throughShare(coord, players.b, {
                commitMs: 1_000,
                revealMs: 900,
            });
            expect(late.shared.length).to.be.greaterThan(
                late.components.length,
            );
            late.covert.stop();
            late.conn.close();
        } finally {
            await coord.close();
            await early;
        }
    });

    it('waits for a slow retry before matching the cleared player', async () => {
        const coord = new FusionCoordinator({
            minPlayers: 2,
            atomTiers: [50n],
            recvTimeoutMs: 1_500,
            roundTimeoutMs: 400,
        });
        await coord.start('127.0.0.1');
        const first = pairPlayers(90, 91);
        const retry = pairPlayers(92, 93);
        const blamed = commitWithoutCovert(coord, first.b);
        const honest = runWireRound({
            host: '127.0.0.1',
            port: coord.controlPort,
            tokenId: TOKEN_ID,
            atomTier: 50n,
            minPlayers: 2,
            contribution: first.a,
            openSaltsOnRestart: true,
            disclosures: new SaltDisclosures(),
            // Longer than the coordinator's 1.5s PlayerCommit receive
            onRestart: async () => {
                await new Promise(resolve => setTimeout(resolve, 3_000));
                return retry.a;
            },
            recvTimeoutMs: 10_000,
            covertTimeoutMs: 3_000,
        });
        // The partner is already waiting when the honest player is cleared
        const partnerRound = (async () => {
            await blamed;
            return runWireRound({
                host: '127.0.0.1',
                port: coord.controlPort,
                tokenId: TOKEN_ID,
                atomTier: 50n,
                minPlayers: 2,
                contribution: retry.b,
                recvTimeoutMs: 10_000,
                covertTimeoutMs: 3_000,
            });
        })();
        try {
            const [fused, partner] = await Promise.all([honest, partnerRound]);
            expect(fused.txid).to.equal(partner.txid);
        } finally {
            await coord.close();
        }
    });

    it('fails a round with fewer tier outputs than players', async () => {
        const coord = new FusionCoordinator({
            minPlayers: 2,
            atomTiers: [50n],
            recvTimeoutMs: 5_000,
            roundTimeoutMs: 8_000,
        });
        await coord.start('127.0.0.1');
        // B splits its 50 atoms 30 + 20, so only A has a 50-atom output and
        // A's output would be identifiable. Fees and atoms still balance.
        const inputsA = [tokenIn(70, 50n, 0xa0 + 70)];
        const outsA = [tokenOut(50n, 0xb0 + 70)];
        const inputsB = [tokenIn(71, 50n, 0xa0 + 71)];
        const outsB = [tokenOut(30n, 0xb0 + 71), tokenOut(20n, 0xb0 + 72)];
        // B carries the fuel: its extra dust output needs it
        const a: WireContribution = {
            tokenInputs: inputsA,
            tokenOutputs: outsA,
        };
        const b: WireContribution = {
            tokenInputs: inputsB,
            tokenOutputs: outsB,
            fuelInputs: fundFuel(
                [...inputsA, ...inputsB],
                [...outsA, ...outsB],
                0xc0 + 71,
                71,
            ),
        };
        try {
            const [honest, cheat] = await Promise.allSettled([
                joinRound(coord, a),
                throughShare(coord, b),
            ]);
            expect(honest.status).to.equal('rejected');
            expect(
                ((honest as PromiseRejectedResult).reason as Error).message,
            ).to.match(/tier anonymity set too small: 1 outputs of 50 atoms/);
            if (cheat.status !== 'rejected') {
                cheat.value.covert.stop();
                cheat.value.conn.close();
            }
        } finally {
            await coord.close();
        }
    });

    it('rejects JoinPools for tier 0 or a tier not offered', async () => {
        const coord = new FusionCoordinator({
            minPlayers: 2,
            atomTiers: [50n],
            recvTimeoutMs: 3_000,
        });
        await coord.start('127.0.0.1');
        const types = await getTypes();
        try {
            for (const [tier, want] of [
                [0n, 'pool.atomTier must be > 0'],
                [2n ** 48n, 'pool.atomTier must be <= 281474976710655'],
                [7n, 'pool.atomTier 7 is not offered'],
            ] as const) {
                const conn = await connect('127.0.0.1', coord.controlPort);
                try {
                    await conn.sendMessage(
                        encodeMessage(types.ClientMessage, 'clienthello', {
                            version: PROTOCOL_VERSION,
                        }),
                    );
                    await recvSkipStatus(conn, types, 3_000);
                    await conn.sendMessage(
                        encodeMessage(types.ClientMessage, 'joinpools', {
                            pools: [
                                {
                                    tokenId: Buffer.from(
                                        tokenIdToBytes(TOKEN_ID),
                                    ),
                                    atomTier: tier,
                                },
                            ],
                            tags: [],
                        }),
                    );
                    const reply = await recvSkipStatus(conn, types, 3_000);
                    expect(reply.field).to.equal('error');
                    expect(reply.payload.message).to.equal(want);
                } finally {
                    conn.close();
                }
            }
        } finally {
            await coord.close();
        }
    });

    it('refuses to commit a contribution without a tier output', async () => {
        const coord = new FusionCoordinator({
            minPlayers: 2,
            atomTiers: [50n],
            recvTimeoutMs: 3_000,
        });
        await coord.start('127.0.0.1');
        const pair = pairPlayers(73, 74, 40n);
        try {
            const results = await Promise.allSettled([
                joinRound(coord, pair.a),
                joinRound(coord, pair.b),
            ]);
            for (const r of results) {
                expect(r.status).to.equal('rejected');
                expect(
                    ((r as PromiseRejectedResult).reason as Error).message,
                ).to.equal('contribution has no output of exactly 50 atoms');
            }
        } finally {
            await coord.close();
        }
    });

    it('refuses control sessions past maxSessions until one closes', async () => {
        const coord = new FusionCoordinator({
            minPlayers: 2,
            atomTiers: [50n],
            recvTimeoutMs: 3_000,
            maxSessions: 2,
        });
        await coord.start('127.0.0.1');
        const types = await getTypes();
        const hello = async (conn: FusionConnection) => {
            await conn.sendMessage(
                encodeMessage(types.ClientMessage, 'clienthello', {
                    version: PROTOCOL_VERSION,
                }),
            );
            return recvSkipStatus(conn, types, 3_000);
        };
        const a = await connect('127.0.0.1', coord.controlPort);
        const b = await connect('127.0.0.1', coord.controlPort);
        try {
            expect((await hello(a)).field).to.equal('serverhello');
            expect((await hello(b)).field).to.equal('serverhello');
            expect(coord.sessionCount).to.equal(2);

            const c = await connect('127.0.0.1', coord.controlPort);
            const full = decodeMessage(
                types.ServerMessage,
                await c.recvMessage(3_000),
            );
            expect(full.field).to.equal('error');
            expect(full.payload.message).to.equal(
                'coordinator is full, try again later',
            );
            await c.whenClosed();

            a.close();
            for (let i = 0; i < 50 && coord.sessionCount > 1; i++) {
                await new Promise(resolve => setTimeout(resolve, 20));
            }
            const d = await connect('127.0.0.1', coord.controlPort);
            try {
                expect((await hello(d)).field).to.equal('serverhello');
            } finally {
                d.close();
            }
        } finally {
            a.close();
            b.close();
            await coord.close();
        }
    });

    it('drops covert sockets past maxCovertConnections', async () => {
        const coord = new FusionCoordinator({
            minPlayers: 2,
            atomTiers: [50n],
            recvTimeoutMs: 3_000,
            maxCovertConnections: 1,
        });
        await coord.start('127.0.0.1');
        const first = await connect('127.0.0.1', coord.covertPort);
        try {
            for (let i = 0; i < 50 && coord.covertConnectionCount < 1; i++) {
                await new Promise(resolve => setTimeout(resolve, 20));
            }
            expect(coord.covertConnectionCount).to.equal(1);
            const second = await connect('127.0.0.1', coord.covertPort);
            await second.whenClosed();
            expect(coord.covertConnectionCount).to.equal(1);
        } finally {
            first.close();
            await coord.close();
        }
    });

    it('rejects a mismatched ClientHello version', async () => {
        const coord = new FusionCoordinator({
            minPlayers: 2,
            recvTimeoutMs: 3_000,
        });
        await coord.start('127.0.0.1');
        const types = await getTypes();
        const client = await connect('127.0.0.1', coord.controlPort);
        try {
            await client.sendMessage(
                encodeMessage(types.ClientMessage, 'clienthello', {
                    version: Buffer.from('nope!!'),
                }),
            );
            const reply = decodeMessage(
                types.ServerMessage,
                await client.recvMessage(3_000),
            );
            expect(reply.field).to.equal('error');
            expect(String(reply.payload.message)).to.match(/version/i);
        } finally {
            client.close();
            await coord.close();
        }
    });

    it('advertises its round timeout in ServerHello', async () => {
        const coord = new FusionCoordinator({
            minPlayers: 2,
            roundTimeoutMs: 30_000,
        });
        await coord.start('127.0.0.1');
        const types = await getTypes();
        const client = await connect('127.0.0.1', coord.controlPort);
        try {
            await client.sendMessage(
                encodeMessage(types.ClientMessage, 'clienthello', {
                    version: PROTOCOL_VERSION,
                }),
            );
            const reply = decodeMessage(
                types.ServerMessage,
                await client.recvMessage(3_000),
            );
            expect(reply.field).to.equal('serverhello');
            // A client keeps its post-reveal read open at least this long
            expect(reply.payload.roundTimeoutMs).to.equal(60_000);
        } finally {
            client.close();
            await coord.close();
        }
    });

    it('rejects a burned contribution before PlayerCommit', async () => {
        const coord = new FusionCoordinator({
            minPlayers: 2,
            atomTiers: [40n],
            recvTimeoutMs: 5_000,
            roundTimeoutMs: 8_000,
        });
        await coord.start('127.0.0.1');
        try {
            const fuelPubkey = dummyPubkey(0xcc);
            const placeholderFuel: WireFuelInput[] = [
                {
                    prevOut: { txid: '22'.repeat(32), outIdx: 0 },
                    sats: 10_000n,
                    script: scriptFromPub(fuelPubkey),
                    atoms: 0n,
                    pubkey: fuelPubkey,
                },
            ];
            const run = (outIdx: number, tag: number) =>
                runWireRound({
                    host: '127.0.0.1',
                    port: coord.controlPort,
                    tokenId: TOKEN_ID,
                    atomTier: 40n,
                    minPlayers: 2,
                    contribution: {
                        tokenInputs: [tokenIn(outIdx, 50n, tag)],
                        tokenOutputs: [tokenOut(40n, tag + 0x10)],
                        fuelInputs: outIdx === 0 ? placeholderFuel : undefined,
                    },
                    recvTimeoutMs: 5_000,
                    covertTimeoutMs: 5_000,
                });
            const results = await Promise.allSettled([
                run(0, 0xa1),
                run(1, 0xa2),
            ]);
            expect(results.every(r => r.status === 'rejected')).to.equal(true);
            const msg = (results[0] as PromiseRejectedResult).reason as Error;
            expect(msg.message).to.match(/not conserved|atom burn|Pedersen/i);
        } finally {
            await coord.close();
        }
    });

    it('sends covert connections through the same SOCKS5 proxy as control', async () => {
        const pair = pairPlayers(44, 45);
        const coord = new FusionCoordinator({
            minPlayers: 2,
            atomTiers: [50n],
            recvTimeoutMs: 5_000,
            roundTimeoutMs: 8_000,
        });
        await coord.start('127.0.0.1');
        const proxy = await listenMockSocks5({ requireAuth: true });
        try {
            await Promise.all([
                runWireRound({
                    host: '127.0.0.1',
                    port: coord.controlPort,
                    connect: {
                        socks5: {
                            host: '127.0.0.1',
                            port: proxy.port,
                            username: 'control',
                            password: 'control',
                        },
                    },
                    tokenId: TOKEN_ID,
                    atomTier: 50n,
                    minPlayers: 2,
                    contribution: pair.a,
                    recvTimeoutMs: 5_000,
                    covertTimeoutMs: 5_000,
                }),
                joinRound(coord, pair.b),
            ]);
            const covertLogins = proxy.logins.filter(
                login => login !== 'control:control',
            );
            expect(proxy.logins).to.include('control:control');
            // One covert connection per component, each with its own login
            const components = contributionToComponents(pair.a).length;
            expect(covertLogins).to.have.length(components);
            expect(new Set(covertLogins).size).to.equal(components);
        } finally {
            await coord.close();
            await proxy.close();
        }
    });

    it('refuses plaintext covert connections when the client requires TLS', async () => {
        const pair = pairPlayers(46, 47);
        const coord = new FusionCoordinator({
            minPlayers: 2,
            atomTiers: [50n],
            recvTimeoutMs: 2_000,
            roundTimeoutMs: 2_000,
        });
        await coord.start('127.0.0.1');
        try {
            const [wantsTls] = await Promise.allSettled([
                runWireRound({
                    host: '127.0.0.1',
                    port: coord.controlPort,
                    connect: { ssl: true },
                    // No certificate needed: only the covert leg is tested
                    dialControl: () => connect('127.0.0.1', coord.controlPort),
                    tokenId: TOKEN_ID,
                    atomTier: 50n,
                    minPlayers: 2,
                    contribution: pair.a,
                    recvTimeoutMs: 2_000,
                }),
                joinRound(coord, pair.b, { recvTimeoutMs: 2_000 }),
            ]);
            expect(wantsTls.status).to.equal('rejected');
            if (wantsTls.status === 'rejected') {
                expect(String(wantsTls.reason)).to.match(/requires TLS/);
            }
        } finally {
            await coord.close();
        }
    });

    it('sends PoolStatusUpdate before FusionBegin', async () => {
        const coord = new FusionCoordinator({
            minPlayers: 2,
            atomTiers: [50n],
            recvTimeoutMs: 5_000,
        });
        await coord.start('127.0.0.1');
        const types = await getTypes();
        const client = await connect('127.0.0.1', coord.controlPort);
        try {
            await client.sendMessage(
                encodeMessage(types.ClientMessage, 'clienthello', {
                    version: PROTOCOL_VERSION,
                }),
            );
            const hello = decodeMessage(
                types.ServerMessage,
                await client.recvMessage(3_000),
            );
            expect(hello.field).to.equal('serverhello');
            expect(hello.payload.minPlayers).to.equal(2);

            await client.sendMessage(
                encodeMessage(types.ClientMessage, 'joinpools', {
                    pools: [
                        {
                            tokenId: Buffer.from(tokenIdToBytes(TOKEN_ID)),
                            atomTier: 50n,
                        },
                    ],
                    tags: [],
                }),
            );
            const status = decodeMessage(
                types.ServerMessage,
                await client.recvMessage(3_000),
            );
            expect(status.field).to.equal('poolstatusupdate');
            const statuses = status.payload.statuses as Record<
                string,
                unknown
            >[];
            expect(statuses).to.have.length(1);
            const entry = statuses[0] as {
                status: { players: number; minPlayers: number };
            };
            expect(entry.status.players).to.equal(1);
            expect(entry.status.minPlayers).to.equal(2);
        } finally {
            client.close();
            await coord.close();
        }
    });

    it('refuses a session that joins too many pools', async () => {
        const coord = new FusionCoordinator({ minPlayers: 2 });
        await coord.start('127.0.0.1');
        try {
            const atLimit = await joinPools(
                coord,
                manyPools('a', MAX_POOLS_PER_SESSION),
            );
            expect(atLimit.reply.field).to.equal('poolstatusupdate');
            const tooMany = await joinPools(
                coord,
                manyPools('b', MAX_POOLS_PER_SESSION + 1),
            );
            expect(tooMany.reply.field).to.equal('error');
            expect(tooMany.reply.payload.message).to.equal(
                `too many pools, the limit is ${MAX_POOLS_PER_SESSION}`,
            );
        } finally {
            await coord.close();
        }
    });

    it('sends a session only the status of pools it joined', async () => {
        const coord = new FusionCoordinator({ minPlayers: 2 });
        await coord.start('127.0.0.1');
        try {
            await joinPools(coord, manyPools('a', 5));
            const { reply } = await joinPools(coord, manyPools('b', 1));
            expect(reply.field).to.equal('poolstatusupdate');
            const statuses = reply.payload.statuses as {
                key: { tokenId: Uint8Array };
            }[];
            expect(statuses).to.have.length(1);
            expect(toHexish(statuses[0].key.tokenId)).to.equal(
                toHexish(manyPools('b', 1)[0].tokenId),
            );
        } finally {
            await coord.close();
        }
    });

    it('still reaches a session after one message failed to send', async () => {
        const coord = new FusionCoordinator({ minPlayers: 2 });
        await coord.start('127.0.0.1');
        try {
            const types = await getTypes();
            const { conn } = await joinPools(coord, manyPools('a', 1));
            const session = [...coord['sessions'].values()][0];
            let threw: Error | undefined;
            try {
                await coord['send'](session, 'error', {
                    message: 'x'.repeat(MAX_FRAME_PAYLOAD_BYTES),
                });
            } catch (err) {
                threw = err as Error;
            }
            expect(threw?.message).to.equal('Message too large');
            await coord['send'](session, 'error', { message: 'still here' });
            const next = await recvSkipStatus(conn, types, 2_000);
            expect(next.payload.message).to.equal('still here');
        } finally {
            await coord.close();
        }
    });

    it('unregisters a disconnected waiter so a later join is not a ghost ready pool', async () => {
        const coord = new FusionCoordinator({
            minPlayers: 2,
            atomTiers: [50n],
            recvTimeoutMs: 3_000,
        });
        await coord.start('127.0.0.1');
        const types = await getTypes();
        const ghost = await connect('127.0.0.1', coord.controlPort);
        try {
            await ghost.sendMessage(
                encodeMessage(types.ClientMessage, 'clienthello', {
                    version: PROTOCOL_VERSION,
                }),
            );
            expect(
                decodeMessage(
                    types.ServerMessage,
                    await ghost.recvMessage(3_000),
                ).field,
            ).to.equal('serverhello');
            await ghost.sendMessage(
                encodeMessage(types.ClientMessage, 'joinpools', {
                    pools: [
                        {
                            tokenId: Buffer.from(tokenIdToBytes(TOKEN_ID)),
                            atomTier: 50n,
                        },
                    ],
                    tags: [],
                }),
            );
            expect(
                decodeMessage(
                    types.ServerMessage,
                    await ghost.recvMessage(3_000),
                ).field,
            ).to.equal('poolstatusupdate');
            expect(coord.matcher.size(TOKEN_ID, 50n)).to.equal(1);

            ghost.close();
            await ghost.whenClosed();
            const deadline = Date.now() + 2_000;
            while (
                coord.matcher.size(TOKEN_ID, 50n) > 0 &&
                Date.now() < deadline
            ) {
                await new Promise(r => setTimeout(r, 20));
            }
            expect(coord.matcher.size(TOKEN_ID, 50n)).to.equal(0);
            expect(coord.matcher.isReady(TOKEN_ID, 50n)).to.equal(false);

            const live = await connect('127.0.0.1', coord.controlPort);
            try {
                await live.sendMessage(
                    encodeMessage(types.ClientMessage, 'clienthello', {
                        version: PROTOCOL_VERSION,
                    }),
                );
                expect(
                    decodeMessage(
                        types.ServerMessage,
                        await live.recvMessage(3_000),
                    ).field,
                ).to.equal('serverhello');
                await live.sendMessage(
                    encodeMessage(types.ClientMessage, 'joinpools', {
                        pools: [
                            {
                                tokenId: Buffer.from(tokenIdToBytes(TOKEN_ID)),
                                atomTier: 50n,
                            },
                        ],
                        tags: [],
                    }),
                );
                const status = decodeMessage(
                    types.ServerMessage,
                    await live.recvMessage(3_000),
                );
                expect(status.field).to.equal('poolstatusupdate');
                const statuses = status.payload.statuses as {
                    status: { players: number };
                }[];
                expect(statuses[0].status.players).to.equal(1);
                expect(coord.matcher.isReady(TOKEN_ID, 50n)).to.equal(false);
            } finally {
                live.close();
            }
        } finally {
            ghost.close();
            await coord.close();
        }
    });

    it('rejects covert components before a round starts', async () => {
        const coord = new FusionCoordinator({
            minPlayers: 2,
            maxEarlyCovert: 2,
            recvTimeoutMs: 3_000,
        });
        await coord.start('127.0.0.1');
        const types = await getTypes();
        const replies: string[] = [];
        try {
            for (let i = 1; i <= 3; i++) {
                const covert = await connect('127.0.0.1', coord.covertPort);
                try {
                    await covert.sendMessage(
                        encodeMessage(types.CovertMessage, 'component', {
                            signature: Buffer.alloc(64, i),
                            component: Buffer.alloc(32, i),
                        }),
                    );
                    replies.push(
                        decodeMessage(
                            types.CovertResponse,
                            await covert.recvMessage(2_000),
                        ).field,
                    );
                } finally {
                    covert.close();
                }
            }
            expect(replies).to.deep.equal(['error', 'error', 'error']);
        } finally {
            await coord.close();
        }
    });

    it('a late joiner does not abort an in-flight two-player round', async () => {
        const coord = new FusionCoordinator({
            minPlayers: 2,
            atomTiers: [40n],
            shuffleSeed: 42,
            recvTimeoutMs: 5_000,
            roundTimeoutMs: 8_000,
        });
        await coord.start('127.0.0.1');
        try {
            const inputsA = [tokenIn(0, 40n, 0xa1)];
            const outsA = [tokenOut(40n, 0xb1)];
            const inputsB = [tokenIn(1, 60n, 0xa2)];
            const outsB = [tokenOut(40n, 0xb2), tokenOut(20n, 0xb3)];
            const fuelB = dustFuel(0xcd, 9);
            const fuel = fundFuel(
                [...inputsA, ...inputsB],
                [...outsA, ...outsB],
                0xcc,
                0,
                fuelB,
            );
            const runA = runWireRound({
                host: '127.0.0.1',
                port: coord.controlPort,
                tokenId: TOKEN_ID,
                atomTier: 40n,
                minPlayers: 2,
                contribution: {
                    tokenInputs: inputsA,
                    tokenOutputs: outsA,
                    fuelInputs: fuel,
                },
                recvTimeoutMs: 5_000,
                covertTimeoutMs: 5_000,
            });
            const waitUntil = async (
                pred: () => boolean,
                label: string,
            ): Promise<void> => {
                const deadline = Date.now() + 5_000;
                while (!pred() && Date.now() < deadline) {
                    await new Promise(r => setTimeout(r, 10));
                }
                expect(pred(), label).to.equal(true);
            };
            await waitUntil(
                () => coord.matcher.size(TOKEN_ID, 40n) === 1,
                'first player should be waiting',
            );
            const runB = runWireRound({
                host: '127.0.0.1',
                port: coord.controlPort,
                tokenId: TOKEN_ID,
                atomTier: 40n,
                minPlayers: 2,
                contribution: {
                    tokenInputs: inputsB,
                    tokenOutputs: outsB,
                    fuelInputs: fuelB,
                },
                recvTimeoutMs: 5_000,
                covertTimeoutMs: 5_000,
            });
            await waitUntil(
                () => coord.matcher.size(TOKEN_ID, 40n) === 0,
                'pool should be taken into the round',
            );

            const types = await getTypes();
            const late = await connect('127.0.0.1', coord.controlPort);
            try {
                await late.sendMessage(
                    encodeMessage(types.ClientMessage, 'clienthello', {
                        version: PROTOCOL_VERSION,
                    }),
                );
                expect(
                    decodeMessage(
                        types.ServerMessage,
                        await late.recvMessage(3_000),
                    ).field,
                ).to.equal('serverhello');
                await late.sendMessage(
                    encodeMessage(types.ClientMessage, 'joinpools', {
                        pools: [
                            {
                                tokenId: Buffer.from(tokenIdToBytes(TOKEN_ID)),
                                atomTier: 40n,
                            },
                        ],
                        tags: [],
                    }),
                );
                expect(
                    decodeMessage(
                        types.ServerMessage,
                        await late.recvMessage(3_000),
                    ).field,
                ).to.equal('poolstatusupdate');
                const [a, b] = await Promise.all([runA, runB]);
                expect(a.txid).to.equal(b.txid);
            } finally {
                late.close();
            }
        } finally {
            await coord.close();
        }
    });

    it('starts a second round from leftover waiters after the first settles', async () => {
        const coord = new FusionCoordinator({
            minPlayers: 2,
            atomTiers: [50n],
            recvTimeoutMs: 5_000,
            roundTimeoutMs: 8_000,
        });
        await coord.start('127.0.0.1');
        const waitSize = async (n: number, label: string): Promise<void> => {
            const deadline = Date.now() + 5_000;
            while (
                coord.matcher.size(TOKEN_ID, 50n) !== n &&
                Date.now() < deadline
            ) {
                await new Promise(r => setTimeout(r, 10));
            }
            expect(coord.matcher.size(TOKEN_ID, 50n), label).to.equal(n);
        };
        try {
            const first = pairPlayers(0, 1);
            const second = pairPlayers(2, 3);
            const runA = joinRound(coord, first.a);
            await waitSize(1, 'first waiter');
            const runB = joinRound(coord, first.b);
            await waitSize(0, 'first pair taken');
            const runC = joinRound(coord, second.a);
            const runD = joinRound(coord, second.b);
            const results = await Promise.all([runA, runB, runC, runD]);
            expect(results.every(r => r.rawTx.length > 0)).to.equal(true);
            expect(new Set(results.map(r => r.txid)).size).to.equal(2);
        } finally {
            await coord.close();
        }
    });

    it('drops a taken player from their other JoinPools keys', async () => {
        const coord = new FusionCoordinator({
            minPlayers: 2,
            atomTiers: [50n, 200n],
            recvTimeoutMs: 5_000,
            roundTimeoutMs: 8_000,
        });
        await coord.start('127.0.0.1');
        const waitSize = async (
            tier: bigint,
            n: number,
            label: string,
        ): Promise<void> => {
            const deadline = Date.now() + 5_000;
            while (
                coord.matcher.size(TOKEN_ID, tier) !== n &&
                Date.now() < deadline
            ) {
                await new Promise(r => setTimeout(r, 10));
            }
            expect(coord.matcher.size(TOKEN_ID, tier), label).to.equal(n);
        };
        try {
            const first = pairPlayers(0, 1);
            const second = pairPlayers(2, 3, 200n);
            const runA = runWireRound({
                host: '127.0.0.1',
                port: coord.controlPort,
                tokenId: TOKEN_ID,
                atomTier: 50n,
                minPlayers: 2,
                contribution: first.a,
                pools: [
                    { tokenId: TOKEN_ID, atomTier: 50n },
                    { tokenId: TOKEN_ID, atomTier: 200n },
                ],
                recvTimeoutMs: 5_000,
                covertTimeoutMs: 5_000,
            });
            await waitSize(50n, 1, 'A waiting on 50');
            expect(coord.matcher.size(TOKEN_ID, 200n)).to.equal(1);
            const runB = joinRound(coord, first.b);
            await waitSize(50n, 0, '50 taken');
            await waitSize(200n, 0, 'A dropped from 200');
            const runC = runWireRound({
                host: '127.0.0.1',
                port: coord.controlPort,
                tokenId: TOKEN_ID,
                atomTier: 200n,
                minPlayers: 2,
                contribution: second.a,
                recvTimeoutMs: 5_000,
                covertTimeoutMs: 5_000,
            });
            const runD = runWireRound({
                host: '127.0.0.1',
                port: coord.controlPort,
                tokenId: TOKEN_ID,
                atomTier: 200n,
                minPlayers: 2,
                contribution: second.b,
                recvTimeoutMs: 5_000,
                covertTimeoutMs: 5_000,
            });
            const results = await Promise.all([runA, runB, runC, runD]);
            expect(new Set(results.map(r => r.txid)).size).to.equal(2);
        } finally {
            await coord.close();
        }
    });

    it('a bad covert peer does not reject the covert listener', async () => {
        const coord = new FusionCoordinator({
            minPlayers: 2,
            atomTiers: [50n],
            recvTimeoutMs: 5_000,
            roundTimeoutMs: 8_000,
        });
        await coord.start('127.0.0.1');
        const rejections: unknown[] = [];
        const onRej = (reason: unknown) => {
            rejections.push(reason);
        };
        process.on('unhandledRejection', onRej);
        try {
            const junk = await connect('127.0.0.1', coord.covertPort);
            try {
                await junk.sendMessage(Buffer.from('not-a-covert-message'));
                await junk.whenClosed();
            } finally {
                junk.close();
            }
            const pair = pairPlayers(12, 13);
            const [a, b] = await Promise.all([
                joinRound(coord, pair.a),
                joinRound(coord, pair.b),
            ]);
            expect(a.txid).to.equal(b.txid);
            expect(rejections).to.deep.equal([]);
        } finally {
            process.off('unhandledRejection', onRej);
            await coord.close();
        }
    });

    it('a mute waiter cannot stall tryStartReady for another pool', async () => {
        const coord = new FusionCoordinator({
            minPlayers: 2,
            atomTiers: [50n, 200n],
            recvTimeoutMs: 5_000,
            roundTimeoutMs: 8_000,
        });
        await coord.start('127.0.0.1');
        const types = await getTypes();
        const mute = await connect('127.0.0.1', coord.controlPort);
        try {
            await mute.sendMessage(
                encodeMessage(types.ClientMessage, 'clienthello', {
                    version: PROTOCOL_VERSION,
                }),
            );
            expect(
                decodeMessage(
                    types.ServerMessage,
                    await mute.recvMessage(2_000),
                ).field,
            ).to.equal('serverhello');
            await mute.sendMessage(
                encodeMessage(types.ClientMessage, 'joinpools', {
                    pools: [
                        {
                            tokenId: Buffer.from(tokenIdToBytes(TOKEN_ID)),
                            atomTier: 50n,
                        },
                    ],
                    tags: [],
                }),
            );
            expect(
                decodeMessage(
                    types.ServerMessage,
                    await mute.recvMessage(2_000),
                ).field,
            ).to.equal('poolstatusupdate');
            mute.socket.pause();

            const live = pairPlayers(14, 15, 200n);
            const [a, b] = await Promise.all([
                runWireRound({
                    host: '127.0.0.1',
                    port: coord.controlPort,
                    tokenId: TOKEN_ID,
                    atomTier: 200n,
                    minPlayers: 2,
                    contribution: live.a,
                    recvTimeoutMs: 5_000,
                    covertTimeoutMs: 5_000,
                }),
                runWireRound({
                    host: '127.0.0.1',
                    port: coord.controlPort,
                    tokenId: TOKEN_ID,
                    atomTier: 200n,
                    minPlayers: 2,
                    contribution: live.b,
                    recvTimeoutMs: 5_000,
                    covertTimeoutMs: 5_000,
                }),
            ]);
            expect(a.txid).to.equal(b.txid);
        } finally {
            mute.close();
            await coord.close();
        }
    });

    it('a mute peer cannot stall FusionBegin for later rounds', async () => {
        const coord = new FusionCoordinator({
            minPlayers: 2,
            atomTiers: [50n],
            recvTimeoutMs: 2_000,
            roundTimeoutMs: 400,
        });
        await coord.start('127.0.0.1');
        const types = await getTypes();
        const mute = await connect('127.0.0.1', coord.controlPort);
        try {
            await mute.sendMessage(
                encodeMessage(types.ClientMessage, 'clienthello', {
                    version: PROTOCOL_VERSION,
                }),
            );
            expect(
                decodeMessage(
                    types.ServerMessage,
                    await mute.recvMessage(2_000),
                ).field,
            ).to.equal('serverhello');
            await mute.sendMessage(
                encodeMessage(types.ClientMessage, 'joinpools', {
                    pools: [
                        {
                            tokenId: Buffer.from(tokenIdToBytes(TOKEN_ID)),
                            atomTier: 50n,
                        },
                    ],
                    tags: [],
                }),
            );
            expect(
                decodeMessage(
                    types.ServerMessage,
                    await mute.recvMessage(2_000),
                ).field,
            ).to.equal('poolstatusupdate');

            const live = pairPlayers(8, 9);
            const stalledErr = await joinRound(coord, live.a, {
                recvTimeoutMs: 2_000,
                covertTimeoutMs: 2_000,
            }).then(
                () => undefined,
                (err: Error) => err,
            );
            expect(stalledErr).to.be.instanceOf(Error);

            const next = pairPlayers(10, 11);
            const [a, b] = await Promise.all([
                joinRound(coord, next.a),
                joinRound(coord, next.b),
            ]);
            expect(a.txid).to.equal(b.txid);
        } finally {
            mute.close();
            await coord.close();
        }
    });

    it('rejects FusionBegin for a pool the client did not join', async () => {
        const types = await getTypes();
        const { port, close } = await listen('127.0.0.1', 0, conn => {
            void (async () => {
                await conn.recvMessage(3_000);
                await conn.sendMessage(
                    encodeMessage(types.ServerMessage, 'serverhello', {
                        numComponents: 3,
                        componentFeerate: DEFAULT_FEE_SATS_PER_KB,
                        minExcessFee: 0n,
                        maxExcessFee: 300_000n,
                        atomTiers: [50n],
                        minPlayers: 2,
                    }),
                );
                await conn.recvMessage(3_000);
                await conn.sendMessage(
                    encodeMessage(types.ServerMessage, 'fusionbegin', {
                        tokenId: Buffer.from(tokenIdToBytes(TOKEN_ID)),
                        atomTier: 999n,
                        covertDomain: Buffer.from('127.0.0.1'),
                        covertPort: 1,
                        covertSsl: false,
                        serverTime: 0n,
                    }),
                );
            })().catch(() => {
                conn.close();
            });
        });
        try {
            await runWireRound({
                host: '127.0.0.1',
                port,
                tokenId: TOKEN_ID,
                atomTier: 50n,
                minPlayers: 2,
                contribution: pairPlayers(30, 31).a,
                recvTimeoutMs: 3_000,
            });
            expect.fail('expected FusionBegin pool mismatch');
        } catch (err) {
            expect((err as Error).message).to.match(
                /FusionBegin pool mismatch/,
            );
        } finally {
            await close();
        }
    });

    for (const [advertised, expected, message] of [
        [2, 3, 'coordinator min_players is 2, expected 3'],
        [1, 2, 'coordinator min_players is 1, expected 2'],
        [2, 1, `minPlayers must be an integer from 2 to ${MAX_PLAYERS}, got 1`],
        [
            MAX_PLAYERS + 1,
            MAX_PLAYERS + 1,
            `minPlayers must be an integer from 2 to ${MAX_PLAYERS}, got ${MAX_PLAYERS + 1}`,
        ],
    ] as const) {
        it(`refuses min_players ${advertised} when it expects ${expected}`, async () => {
            const types = await getTypes();
            let joined = false;
            const { port, close } = await listen('127.0.0.1', 0, conn => {
                void (async () => {
                    await conn.recvMessage(3_000);
                    await conn.sendMessage(
                        encodeMessage(types.ServerMessage, 'serverhello', {
                            numComponents: 3,
                            componentFeerate: DEFAULT_FEE_SATS_PER_KB,
                            minExcessFee: 0n,
                            maxExcessFee: 300_000n,
                            atomTiers: [50n],
                            minPlayers: advertised,
                        }),
                    );
                    await conn.recvMessage(3_000);
                    joined = true;
                })().catch(() => {
                    conn.close();
                });
            });
            try {
                await runWireRound({
                    host: '127.0.0.1',
                    port,
                    tokenId: TOKEN_ID,
                    atomTier: 50n,
                    minPlayers: expected,
                    contribution: pairPlayers(32, 33).a,
                    recvTimeoutMs: 3_000,
                });
                expect.fail('expected minPlayers rejection');
            } catch (err) {
                expect((err as Error).message).to.equal(message);
                expect(joined).to.equal(false);
            } finally {
                await close();
            }
        });
    }

    it('a mute peer after commit cannot pin the result send', async () => {
        const coord = new FusionCoordinator({
            minPlayers: 2,
            atomTiers: [50n],
            recvTimeoutMs: 2_000,
            roundTimeoutMs: 400,
        });
        await coord.start('127.0.0.1');
        const pair = pairPlayers(20, 21);
        let mute: FusionConnection | undefined;
        try {
            const muteP = commitThenPause(coord, pair.a);
            const liveP = joinRound(coord, pair.b, {
                recvTimeoutMs: 3_000,
                covertTimeoutMs: 2_000,
            });
            mute = await muteP;
            const live = await liveP;
            expect(live.rawTx.length).to.be.greaterThan(0);
            const deadline = Date.now() + 2_000;
            while (coord.sessionCount > 0 && Date.now() < deadline) {
                await new Promise(r => setTimeout(r, 20));
            }
            expect(coord.sessionCount).to.equal(0);

            const next = pairPlayers(22, 23);
            const [a, b] = await Promise.all([
                joinRound(coord, next.a),
                joinRound(coord, next.b),
            ]);
            expect(a.txid).to.equal(b.txid);
        } finally {
            mute?.close();
            await coord.close();
        }
    });

    it('a disconnect after assemble fails signing so the next round can start', async () => {
        const coord = new FusionCoordinator({
            minPlayers: 2,
            atomTiers: [50n],
            recvTimeoutMs: 3_000,
            // Long enough that a missing failSign would stall this test.
            roundTimeoutMs: 8_000,
        });
        await coord.start('127.0.0.1');
        const pair = pairPlayers(24, 25);
        try {
            const dropP = shareThenClose(coord, pair.a);
            const liveP = joinRound(coord, pair.b, {
                recvTimeoutMs: 3_000,
                covertTimeoutMs: 2_000,
            });
            await dropP;
            let threw: Error | undefined;
            try {
                await liveP;
            } catch (err) {
                threw = err as Error;
            }
            expect(threw).to.not.equal(undefined);

            const next = pairPlayers(26, 27);
            const [a, b] = await Promise.all([
                joinRound(coord, next.a),
                joinRound(coord, next.b),
            ]);
            expect(a.txid).to.equal(b.txid);
        } finally {
            await coord.close();
        }
    });

    it('rejects an over-claimed input before anyone signs', async () => {
        const broadcasts: string[] = [];
        const pair = pairPlayers(40, 41);
        const lied = chainFor([pair.a, pair.b], {
            txid: '11'.repeat(32),
            outIdx: 41,
            atoms: 1n,
        });
        const coord = new FusionCoordinator({
            minPlayers: 2,
            atomTiers: [50n],
            recvTimeoutMs: 3_000,
            roundTimeoutMs: 4_000,
            chronik: {
                ...lied,
                broadcastTx: async raw => {
                    broadcasts.push(
                        typeof raw === 'string'
                            ? raw
                            : Buffer.from(raw).toString('hex'),
                    );
                    return { txid: 'ab'.repeat(32) };
                },
            },
        });
        await coord.start('127.0.0.1');
        try {
            const [a, b] = await Promise.allSettled([
                joinRound(coord, pair.a, {
                    recvTimeoutMs: 3_000,
                    covertTimeoutMs: 2_000,
                }),
                joinRound(coord, pair.b, {
                    recvTimeoutMs: 3_000,
                    covertTimeoutMs: 2_000,
                }),
            ]);
            expect(a.status).to.equal('rejected');
            expect(b.status).to.equal('rejected');
            const reason = (settled: PromiseSettledResult<unknown>) =>
                settled.status === 'rejected' ? String(settled.reason) : '';
            expect(`${reason(a)} ${reason(b)}`).to.match(
                /claimed 50 atoms, chain has ALP .* 1 atoms/,
            );
            expect(broadcasts).to.have.length(0);
        } finally {
            await coord.close();
        }
    });

    it('does not return a signed tx when Chronik rejects a token burn', async () => {
        const pair = pairPlayers(42, 43);
        const coord = new FusionCoordinator({
            minPlayers: 2,
            atomTiers: [50n],
            recvTimeoutMs: 3_000,
            roundTimeoutMs: 4_000,
            chronik: {
                ...chainFor([pair.a, pair.b]),
                broadcastTx: async () => {
                    throw new Error(
                        'Failed getting /broadcast-tx: 400: Tx ab failed token checks: Burns 50 atoms',
                    );
                },
            },
        });
        await coord.start('127.0.0.1');
        try {
            const [a, b] = await Promise.allSettled([
                joinRound(coord, pair.a),
                joinRound(coord, pair.b),
            ]);
            expect(a.status).to.equal('rejected');
            expect(b.status).to.equal('rejected');
            const reason = (settled: PromiseSettledResult<unknown>) =>
                settled.status === 'rejected' ? String(settled.reason) : '';
            expect(reason(a)).to.match(/failed token checks/);
            expect(reason(b)).to.match(/failed token checks/);
            expect(reason(a)).to.not.match(/rawTx/);
        } finally {
            await coord.close();
        }
    });

    it('does not return a signed tx when broadcast fails for any reason', async () => {
        const pair = pairPlayers(44, 45);
        const coord = new FusionCoordinator({
            minPlayers: 2,
            atomTiers: [50n],
            recvTimeoutMs: 3_000,
            roundTimeoutMs: 4_000,
            chronik: {
                ...chainFor([pair.a, pair.b]),
                broadcastTx: async () => {
                    throw new Error('txn-already-in-mempool');
                },
            },
        });
        await coord.start('127.0.0.1');
        try {
            const [a, b] = await Promise.allSettled([
                joinRound(coord, pair.a),
                joinRound(coord, pair.b),
            ]);
            expect(a.status).to.equal('rejected');
            expect(b.status).to.equal('rejected');
            const reason = (settled: PromiseSettledResult<unknown>) =>
                settled.status === 'rejected' ? String(settled.reason) : '';
            expect(reason(a)).to.match(/txn-already-in-mempool/);
            expect(reason(b)).to.match(/txn-already-in-mempool/);
        } finally {
            await coord.close();
        }
    });

    it('rejects chronik that cannot look up inputs', () => {
        expect(
            () =>
                new FusionCoordinator({
                    chronik: {
                        broadcastTx: async () => ({ txid: 'ab'.repeat(32) }),
                    } as never,
                }),
        ).to.throw(/chronik\.tx\(\) is required/);
    });

    it('a client with Chronik refuses to sign a mismatched input', async () => {
        const broadcasts: string[] = [];
        const pair = pairPlayers(46, 47);
        const coord = new FusionCoordinator({
            minPlayers: 2,
            atomTiers: [50n],
            recvTimeoutMs: 2_000,
            roundTimeoutMs: 2_000,
            chronik: {
                ...chainFor([pair.a, pair.b]),
                broadcastTx: async raw => {
                    broadcasts.push(
                        typeof raw === 'string'
                            ? raw
                            : Buffer.from(raw).toString('hex'),
                    );
                    return { txid: 'ab'.repeat(32) };
                },
            },
        });
        await coord.start('127.0.0.1');
        const lied = chainFor([pair.a, pair.b], {
            txid: '11'.repeat(32),
            outIdx: 47,
            atoms: 0n,
        });
        try {
            const [victim, attacker] = await Promise.allSettled([
                runWireRound({
                    host: '127.0.0.1',
                    port: coord.controlPort,
                    tokenId: TOKEN_ID,
                    atomTier: 50n,
                    minPlayers: 2,
                    contribution: pair.a,
                    chronik: lied,
                    recvTimeoutMs: 3_000,
                    covertTimeoutMs: 2_000,
                }),
                joinRound(coord, pair.b, {
                    recvTimeoutMs: 3_000,
                    covertTimeoutMs: 2_000,
                }),
            ]);
            expect(victim.status).to.equal('rejected');
            if (victim.status === 'rejected') {
                expect(String(victim.reason)).to.match(
                    /claimed 50 atoms, chain has ALP .* 0 atoms/,
                );
            }
            expect(broadcasts).to.have.length(0);
            expect(attacker.status).to.equal('rejected');
        } finally {
            await coord.close();
        }
    });
});

function joinRound(
    coord: FusionCoordinator,
    contribution: WireContribution,
    timeouts: { recvTimeoutMs?: number; covertTimeoutMs?: number } = {},
) {
    return runWireRound({
        host: '127.0.0.1',
        port: coord.controlPort,
        tokenId: TOKEN_ID,
        atomTier: 50n,
        minPlayers: 2,
        contribution,
        recvTimeoutMs: timeouts.recvTimeoutMs ?? 5_000,
        covertTimeoutMs: timeouts.covertTimeoutMs ?? 5_000,
    });
}

function manyPools(
    tag: string,
    count: number,
): { tokenId: Buffer; atomTier: bigint }[] {
    return Array.from({ length: count }, (_, i) => ({
        tokenId: Buffer.from(sha256(Buffer.from(`${tag}${i}`))),
        atomTier: 50n,
    }));
}

/** Hello and JoinPools, then the coordinator's first answer. */
async function joinPools(
    coord: FusionCoordinator,
    pools: { tokenId: Buffer; atomTier: bigint }[],
): Promise<{
    conn: FusionConnection;
    reply: { field: string; payload: Record<string, unknown> };
}> {
    const types = await getTypes();
    const conn = await connect('127.0.0.1', coord.controlPort);
    await conn.sendMessage(
        encodeMessage(types.ClientMessage, 'clienthello', {
            version: PROTOCOL_VERSION,
        }),
    );
    await conn.recvMessage(3_000);
    await conn.sendMessage(
        encodeMessage(types.ClientMessage, 'joinpools', { pools, tags: [] }),
    );
    const reply = decodeMessage(
        types.ServerMessage,
        await conn.recvMessage(3_000),
    );
    return { conn, reply };
}

async function recvSkipStatus(
    conn: FusionConnection,
    types: Awaited<ReturnType<typeof getTypes>>,
    timeoutMs: number,
): Promise<{ field: string; payload: Record<string, unknown> }> {
    let msg = decodeMessage(
        types.ServerMessage,
        await conn.recvMessage(timeoutMs),
    );
    while (msg.field === 'poolstatusupdate') {
        msg = decodeMessage(
            types.ServerMessage,
            await conn.recvMessage(timeoutMs),
        );
    }
    return msg;
}

/**
 * Hello / join / commit / covert component reveal through ShareCovertComponents.
 */
async function throughShare(
    coord: FusionCoordinator,
    contribution: WireContribution,
    delays: { commitMs?: number; revealMs?: number } = {},
): Promise<{
    conn: FusionConnection;
    covert: CovertSubmitter;
    components: Buffer[];
    feerate: bigint;
    shared: Uint8Array[];
    roundPubkey: Buffer;
}> {
    const types = await getTypes();
    const conn = await connect('127.0.0.1', coord.controlPort);
    await conn.sendMessage(
        encodeMessage(types.ClientMessage, 'clienthello', {
            version: PROTOCOL_VERSION,
        }),
    );
    const hello = await recvSkipStatus(conn, types, 3_000);
    if (hello.field !== 'serverhello') {
        throw new Error(`expected serverhello, got ${hello.field}`);
    }
    await conn.sendMessage(
        encodeMessage(types.ClientMessage, 'joinpools', {
            pools: [
                {
                    tokenId: Buffer.from(tokenIdToBytes(TOKEN_ID)),
                    atomTier: 50n,
                },
            ],
            tags: [],
        }),
    );
    const begin = await recvSkipStatus(conn, types, 3_000);
    if (begin.field !== 'fusionbegin') {
        throw new Error(`expected fusionbegin, got ${begin.field}`);
    }
    const start = await recvSkipStatus(conn, types, 3_000);
    if (start.field !== 'startround') {
        throw new Error(`expected startround, got ${start.field}`);
    }
    const roundPubkey = Buffer.from(start.payload.roundPubkey as Uint8Array);
    const nonceRaw = start.payload.blindNoncePoints;
    const noncePoints = Array.isArray(nonceRaw)
        ? nonceRaw.map(p => Buffer.from(p as Uint8Array))
        : [];
    const encoded = encodeContribution(contribution);
    const components = encoded.map(item => item.component);
    const feerate =
        typeof hello.payload.componentFeerate === 'bigint'
            ? hello.payload.componentFeerate
            : DEFAULT_FEE_SATS_PER_KB;
    const built = buildPlayerCommit(
        components,
        roundPubkey,
        noncePoints,
        feerate,
        encoded.map(item => item.salt),
    );
    await new Promise(resolve => setTimeout(resolve, delays.commitMs ?? 0));
    await conn.sendMessage(
        encodeMessage(types.ClientMessage, 'playercommit', {
            initialCommitments: built.initialCommitments,
            excessFee: built.excessFee,
            satsPedersenTotalNonce: Buffer.from(built.satsPedersenTotalNonce),
            tokenPedersenTotalNonce: Buffer.from(built.tokenPedersenTotalNonce),
            randomNumberCommitment: Buffer.from(built.randomNumberCommitment),
            blindSigRequests: built.blindSigRequests.map(e => Buffer.from(e)),
        }),
    );
    const blinds = await recvSkipStatus(conn, types, 3_000);
    if (blinds.field !== 'blindsigresponses') {
        throw new Error(`expected blindsigresponses, got ${blinds.field}`);
    }
    const sigs = finalizeBlindSigs(
        built.requests,
        readBlindSigScalars(blinds.payload.scalars, built.requests.length),
    );
    const covertPort = begin.payload.covertPort;
    if (typeof covertPort !== 'number') {
        throw new Error('FusionBegin.covertPort: expected number');
    }
    const covert = new CovertSubmitter({
        destHost: '127.0.0.1',
        destPort: covertPort,
        ssl: false,
        numSlots: components.length,
        randSpanMs: 0,
        submitTimeoutMs: 2_000,
        connectTimeoutMs: 2_000,
    });
    covert.scheduleConnections(Date.now(), 0, 0);
    await covert.waitUntilConnected(2_000);
    await new Promise(resolve => setTimeout(resolve, delays.revealMs ?? 0));
    covert.scheduleSubmissions(
        Date.now(),
        components.map((component, i) => ({
            field: 'component' as const,
            payload: {
                roundPubkey,
                signature: Buffer.from(sigs[i]),
                component,
            },
        })),
    );
    await covert.waitUntilDone(2_000);
    const share = await recvSkipStatus(conn, types, 3_000);
    if (share.field !== 'sharecovertcomponents') {
        throw new Error(`expected sharecovertcomponents, got ${share.field}`);
    }
    const shared = Array.isArray(share.payload.components)
        ? share.payload.components.map(c => Buffer.from(c as Uint8Array))
        : [];
    return { conn, covert, components, feerate, shared, roundPubkey };
}

/**
 * Hello / join / commit / covert reveal, then pause so FusionResult cannot
 * be read. Used to prove the coordinator bounds the terminal send.
 */
/** Commit, then pause before any covert component is sent. */
async function commitWithoutCovert(
    coord: FusionCoordinator,
    contribution: WireContribution,
): Promise<void> {
    const types = await getTypes();
    const conn = await connect('127.0.0.1', coord.controlPort);
    try {
        await conn.sendMessage(
            encodeMessage(types.ClientMessage, 'clienthello', {
                version: PROTOCOL_VERSION,
            }),
        );
        const hello = await recvSkipStatus(conn, types, 3_000);
        if (hello.field !== 'serverhello') {
            throw new Error(`expected serverhello, got ${hello.field}`);
        }
        await conn.sendMessage(
            encodeMessage(types.ClientMessage, 'joinpools', {
                pools: [
                    {
                        tokenId: Buffer.from(tokenIdToBytes(TOKEN_ID)),
                        atomTier: 50n,
                    },
                ],
                tags: [],
            }),
        );
        const begin = await recvSkipStatus(conn, types, 3_000);
        if (begin.field !== 'fusionbegin') {
            throw new Error(`expected fusionbegin, got ${begin.field}`);
        }
        const start = await recvSkipStatus(conn, types, 3_000);
        if (start.field !== 'startround') {
            throw new Error(`expected startround, got ${start.field}`);
        }
        const roundPubkey = Buffer.from(
            start.payload.roundPubkey as Uint8Array,
        );
        const nonceRaw = start.payload.blindNoncePoints;
        const noncePoints = Array.isArray(nonceRaw)
            ? nonceRaw.map(point => Buffer.from(point as Uint8Array))
            : [];
        const encoded = encodeContribution(contribution);
        const feerate =
            typeof hello.payload.componentFeerate === 'bigint'
                ? hello.payload.componentFeerate
                : DEFAULT_FEE_SATS_PER_KB;
        const built = buildPlayerCommit(
            encoded.map(item => item.component),
            roundPubkey,
            noncePoints,
            feerate,
            encoded.map(item => item.salt),
        );
        await conn.sendMessage(
            encodeMessage(types.ClientMessage, 'playercommit', {
                initialCommitments: built.initialCommitments,
                excessFee: built.excessFee,
                satsPedersenTotalNonce: Buffer.from(
                    built.satsPedersenTotalNonce,
                ),
                tokenPedersenTotalNonce: Buffer.from(
                    built.tokenPedersenTotalNonce,
                ),
                randomNumberCommitment: Buffer.from(
                    built.randomNumberCommitment,
                ),
                blindSigRequests: built.blindSigRequests.map(scalar =>
                    Buffer.from(scalar),
                ),
            }),
        );
        const blinds = await recvSkipStatus(conn, types, 3_000);
        if (blinds.field !== 'blindsigresponses') {
            throw new Error(`expected blindsigresponses, got ${blinds.field}`);
        }
        conn.socket.pause();
        await new Promise(resolve => setTimeout(resolve, 4_000));
    } finally {
        conn.close();
    }
}

async function commitThenPause(
    coord: FusionCoordinator,
    contribution: WireContribution,
): Promise<FusionConnection> {
    const { conn, covert, components, feerate, shared, roundPubkey } =
        await throughShare(coord, contribution);
    try {
        const { assembled } = assembleFromComponents(TOKEN_ID, shared, feerate);
        const owned = signOwnedInputs(
            assembled.tx,
            keysFromContribution(contribution),
            prevOutsFromContribution(contribution),
        );
        const byInput = new Map(owned.map(s => [s.whichInput, s.signature]));
        covert.scheduleSubmissions(
            Date.now(),
            components.map(component => {
                const dec = decodeComponent(component);
                if (!dec.input) {
                    return null;
                }
                const input = dec.input as Record<string, unknown>;
                const prevTxid = asBytes(
                    input.prevTxid,
                    'input.prevTxid',
                ).toString('hex');
                const prevIndex = input.prevIndex;
                if (typeof prevIndex !== 'number') {
                    return null;
                }
                const which = assembled.tx.inputs.findIndex(inp => {
                    const txid =
                        typeof inp.prevOut.txid === 'string'
                            ? inp.prevOut.txid.toLowerCase()
                            : Buffer.from(inp.prevOut.txid).toString('hex');
                    return (
                        txid === prevTxid && inp.prevOut.outIdx === prevIndex
                    );
                });
                const signature = byInput.get(which);
                if (which < 0 || signature === undefined) {
                    return null;
                }
                return {
                    field: 'signature' as const,
                    payload: {
                        roundPubkey,
                        whichInput: which,
                        txsignature: Buffer.from(signature),
                    },
                };
            }),
        );
        await covert.waitUntilDone(2_000);
    } finally {
        covert.setStopTime(Date.now());
        covert.stop();
        await covert.waitUntilStopped().catch(() => undefined);
    }
    conn.socket.pause();
    return conn;
}

/**
 * Reveal components, then drop the control socket so the coordinator
 * must failSign after assemble (not wait out the sign timeout).
 */
async function shareThenClose(
    coord: FusionCoordinator,
    contribution: WireContribution,
): Promise<void> {
    const { conn, covert } = await throughShare(coord, contribution);
    covert.setStopTime(Date.now());
    covert.stop();
    await covert.waitUntilStopped().catch(() => undefined);
    conn.close();
}

function toHexish(bytes: Uint8Array): string {
    return Buffer.from(bytes).toString('hex');
}
