// Copyright (c) 2026 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

/**
 * One-shot networked client: control-channel hello / join / commit, covert
 * component reveal, covert Schnorr input sigs, then signed {@link FusionResult}.
 *
 * Inject coins via {@link WireContribution} (optional Chronik load). On
 * `RestartRound`, the client opens its salts only when
 * {@link RunWireRoundOptions.openSaltsOnRestart} is set: an opening links
 * this control session to its components, and the client cannot verify
 * that the coordinator really missed a component. Otherwise the attempt
 * fails. A retry uses {@link RunWireRoundOptions.onRestart} with coins and
 * output scripts that were never opened, in this round or any earlier one
 * that shared the same {@link SaltDisclosures}.
 */
import { DEFAULT_FEE_SATS_PER_KB, finalizeBlindSigs } from 'ecash-lib';

import {
    asBytes,
    encodeContribution,
    type WireContribution,
} from '../protocol/components.js';
import { buildPlayerCommit, readBlindSigScalars } from '../protocol/commit.js';
import {
    MAX_BLAME_VERDICT_MS,
    MAX_COVERT_PHASE_MS,
    PROTOCOL_VERSION,
} from '../protocol/constants.js';
import { assertMinPlayers } from '../protocol/players.js';
import {
    connect,
    type ConnectOptions,
    type FusionConnection,
} from '../protocol/connection.js';
import { CovertSubmitter } from '../protocol/covert.js';
import { tokenIdFromBytes, tokenIdToBytes } from '../protocol/hash.js';
import {
    decodeComponent,
    decodeMessage,
    encodeMessage,
    getTypes,
    initProto,
} from '../protocol/messages.js';
import {
    assertFusionInputsMatchChain,
    type FusionChain,
} from '../tx/matchInputs.js';
import {
    assembleFromComponents,
    assertOwnOutputsPresent,
    keysFromContribution,
    prevOutsFromContribution,
    signOwnedInputs,
} from '../tx/sign.js';
import { assertTierAnonymitySet } from '../tx/tier.js';

type ProtoTypes = Awaited<ReturnType<typeof getTypes>>;

/**
 * Input outpoints and output scripts this wallet has opened to a
 * coordinator. Keep one for the wallet's lifetime and pass it to every
 * {@link runWireRound}: a later contribution that reuses an entry lets the
 * coordinator link that contribution to the earlier opening.
 */
export class SaltDisclosures {
    readonly #opened = new Set<string>();
    /** Keys of contributions in rounds that are still running. */
    readonly #reserved = new Set<string>();

    /** Record every input outpoint and output script in these components. */
    record(components: readonly Uint8Array[]): void {
        for (const key of disclosureKeys(components)) {
            this.#opened.add(key);
        }
    }

    /** True when any input outpoint or output script was opened before. */
    overlaps(components: readonly Uint8Array[]): boolean {
        return disclosureKeys(components).some(key => this.#opened.has(key));
    }

    /**
     * Claim these components for one running round, so a concurrent round
     * cannot commit the same outpoint or script and have it opened by the
     * other. Throws when any key is opened or claimed already.
     * @returns releases the claim; opened keys stay recorded
     */
    reserve(components: readonly Uint8Array[]): () => void {
        const keys = [...new Set(disclosureKeys(components))];
        if (keys.some(key => this.#opened.has(key))) {
            throw new Error(
                'contribution reuses an opened outpoint or output script',
            );
        }
        if (keys.some(key => this.#reserved.has(key))) {
            throw new Error(
                'contribution overlaps another round using these disclosures',
            );
        }
        for (const key of keys) {
            this.#reserved.add(key);
        }
        let released = false;
        return () => {
            if (released) {
                return;
            }
            released = true;
            for (const key of keys) {
                this.#reserved.delete(key);
            }
        };
    }
}

export interface RunWireRoundOptions {
    host: string;
    port: number;
    tokenId: string;
    atomTier: bigint;
    contribution: WireContribution;
    /**
     * Players this client expects in a round, from its own config. A
     * ServerHello with a different `min_players` is refused: the anonymity
     * check and the fee share both depend on it.
     */
    minPlayers: number;
    connect?: ConnectOptions;
    recvTimeoutMs?: number;
    /**
     * Extra `(tokenId, atomTier)` keys to advertise on JoinPools. The
     * coordinator still runs one round; unused keys are dropped when the
     * session is taken. Defaults to `[{ tokenId, atomTier }]`.
     */
    pools?: { tokenId: string; atomTier: bigint }[];
    covertRandSpanMs?: number;
    covertTimeoutMs?: number;
    /**
     * When set, refuse to sign unless every shared input's sats and token
     * atoms match this Chronik. Production callers must set it; a missing
     * check lets a peer over-claim atoms and burn the round.
     */
    chronik?: FusionChain;
    /**
     * Dial the control channel. Default is TCP `connect(host, port)`.
     * WebSocket clients pass a `/control` socket and do not use `host` /
     * `port`.
     */
    dialControl?: () => Promise<FusionConnection>;
    /**
     * Dial one covert slot. Default is TCP to the host and port in
     * FusionBegin. WebSocket clients dial `/covert` on the gateway instead.
     */
    dialCovert?: () => Promise<FusionConnection>;
    /**
     * Answer `RestartRound` by opening `salt || component` for every
     * component on the control connection. This trusts the coordinator: it
     * learns which inputs and outputs are this player's, and a dishonest
     * coordinator can ask for openings when nothing went missing. Default
     * false: a restart fails the attempt and nothing is opened.
     */
    openSaltsOnRestart?: boolean;
    /**
     * Everything this wallet has opened so far. Required with
     * {@link openSaltsOnRestart}, and must be the same object on every call:
     * a contribution that reuses an opened outpoint or output script is
     * refused before it is sent.
     */
    disclosures?: SaltDisclosures;
    /**
     * Fresh coins after a covert restart (only with
     * {@link openSaltsOnRestart}). Must not reuse any outpoint or output
     * script in {@link disclosures}. Omit this and the attempt fails after
     * the opening.
     */
    onRestart?: () => WireContribution | Promise<WireContribution>;
}

export interface WireRoundResult {
    rawTx: Uint8Array;
    txid?: string;
    components: Uint8Array[];
}

/**
 * Join one `(tokenId, atomTier)` pool, run a single wire round, return the
 * signed fused tx. Throws on protocol error or `FusionResult.ok === false`.
 */
export async function runWireRound(
    opts: RunWireRoundOptions,
): Promise<WireRoundResult> {
    await initProto();
    const types = await getTypes();
    const recvMs = opts.recvTimeoutMs ?? 15_000;
    const disclosures =
        opts.openSaltsOnRestart === true ? opts.disclosures : undefined;
    if (opts.openSaltsOnRestart === true && !disclosures) {
        throw new Error(
            'openSaltsOnRestart requires disclosures shared across rounds',
        );
    }
    let contribution = opts.contribution;
    // Encode once per attempt. Openings and the reuse check read these
    // bytes, not the caller's object, which it could change meanwhile.
    let encoded = encodeContribution(contribution);
    // Claimed before any network wait, released on exit
    let release =
        opts.disclosures?.reserve(encoded.map(item => item.component)) ??
        (() => undefined);
    const covertSlots: CovertSubmitter[] = [];
    let conn: FusionConnection | undefined;
    try {
        conn = opts.dialControl
            ? await opts.dialControl()
            : await connect(opts.host, opts.port, opts.connect);
        await sendClient(conn, types, 'clienthello', {
            version: PROTOCOL_VERSION,
        });
        const hello = await recvServerSkipStatus(conn, types, recvMs);
        if (hello.field === 'error') {
            throw new Error(errorMessage(hello.payload));
        }
        if (hello.field !== 'serverhello') {
            throw new Error(`expected serverhello, got ${hello.field}`);
        }
        const feerate =
            typeof hello.payload.componentFeerate === 'bigint'
                ? hello.payload.componentFeerate
                : DEFAULT_FEE_SATS_PER_KB;
        // A round takes exactly min_players; each needs a tier output
        const roundPlayers = assertMinPlayers(opts.minPlayers);
        // Don't let the coordinator pick a smaller anonymity set
        if (hello.payload.minPlayers !== roundPlayers) {
            throw new Error(
                `coordinator min_players is ${String(hello.payload.minPlayers)}, ` +
                    `expected ${roundPlayers}`,
            );
        }

        const joinKeys = opts.pools ?? [
            { tokenId: opts.tokenId, atomTier: opts.atomTier },
        ];
        await sendClient(conn, types, 'joinpools', {
            pools: joinKeys.map(pool => ({
                tokenId: Buffer.from(tokenIdToBytes(pool.tokenId)),
                atomTier: pool.atomTier,
            })),
            tags: [],
        });

        let begin = await recvFusionBegin(conn, types, recvMs);
        for (;;) {
            if (begin.field === 'error') {
                throw new Error(errorMessage(begin.payload));
            }
            if (begin.field !== 'fusionbegin') {
                throw new Error(`expected fusionbegin, got ${begin.field}`);
            }
            const beginToken = tokenIdFromBytes(
                Buffer.from(begin.payload.tokenId as Uint8Array),
            );
            if (typeof begin.payload.atomTier !== 'bigint') {
                throw new Error('FusionBegin.atomTier: expected bigint');
            }
            const joinedPool = joinKeys.some(
                pool =>
                    pool.tokenId.toLowerCase() === beginToken &&
                    pool.atomTier === begin.payload.atomTier,
            );
            if (!joinedPool) {
                throw new Error('FusionBegin pool mismatch');
            }
            const atomTier = begin.payload.atomTier;
            if (
                !contribution.tokenOutputs.some(out => out.atoms === atomTier)
            ) {
                throw new Error(
                    `contribution has no output of exactly ${atomTier} atoms`,
                );
            }
            const covertDomain = Buffer.from(
                begin.payload.covertDomain as Uint8Array,
            ).toString('ascii');
            const covertPort = begin.payload.covertPort;
            if (typeof covertPort !== 'number') {
                throw new Error('FusionBegin.covertPort: expected number');
            }
            const covertSsl = Boolean(begin.payload.covertSsl);
            // Don't let the coordinator turn off TLS this client asked for
            if (opts.connect?.ssl && !covertSsl && !opts.dialCovert) {
                throw new Error(
                    'coordinator offers plaintext covert connections, ' +
                        'but this client requires TLS',
                );
            }

            const start = await recvServerSkipStatus(conn, types, recvMs);
            if (start.field === 'error') {
                throw new Error(errorMessage(start.payload));
            }
            if (start.field !== 'startround') {
                throw new Error(`expected startround, got ${start.field}`);
            }
            const roundPubkey = Buffer.from(
                (start.payload.roundPubkey as Uint8Array) ?? Buffer.alloc(0),
            );
            const nonceRaw = start.payload.blindNoncePoints;
            const noncePoints = Array.isArray(nonceRaw)
                ? nonceRaw.map(p => Buffer.from(p as Uint8Array))
                : [];

            const components = encoded.map(item => item.component);
            const built = buildPlayerCommit(
                components,
                roundPubkey,
                noncePoints,
                feerate,
                encoded.map(item => item.salt),
            );
            await sendClient(conn, types, 'playercommit', {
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
                blindSigRequests: built.blindSigRequests.map(e =>
                    Buffer.from(e),
                ),
            });

            const blinds = await recvServerSkipStatus(conn, types, recvMs);
            if (blinds.field === 'error') {
                throw new Error(errorMessage(blinds.payload));
            }
            if (blinds.field !== 'blindsigresponses') {
                throw new Error(
                    `expected blindsigresponses, got ${blinds.field}`,
                );
            }
            const sigs = finalizeBlindSigs(
                built.requests,
                readBlindSigScalars(
                    blinds.payload.scalars,
                    built.requests.length,
                ),
            );

            const covert = new CovertSubmitter({
                destHost: covertDomain,
                destPort: covertPort,
                ssl: covertSsl,
                // Same proxy as control, or covert sockets show the real IP
                socks5: opts.connect?.socks5,
                numSlots: components.length,
                randSpanMs: opts.covertRandSpanMs ?? 0,
                submitTimeoutMs: opts.covertTimeoutMs ?? 5_000,
                connectTimeoutMs: opts.covertTimeoutMs ?? 5_000,
                rejectUnauthorized: opts.connect?.rejectUnauthorized,
                servername: opts.connect?.servername,
                ca: opts.connect?.ca,
                dial: opts.dialCovert,
            });
            covertSlots.push(covert);
            covert.scheduleConnections(Date.now(), 0, 0);
            await covert.waitUntilConnected(opts.covertTimeoutMs ?? 5_000);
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
            // Read the control channel while ACKs are still arriving: the
            // coordinator may have every component and already be waiting
            // for this player's openings.
            let submitError: Error | undefined;
            void covert
                .waitUntilDone(opts.covertTimeoutMs ?? 5_000)
                .catch(err => {
                    submitError =
                        err instanceof Error ? err : new Error(String(err));
                });
            let msg = await recvServerSkipStatus(
                conn,
                types,
                covertPhaseReadMs(
                    hello.payload,
                    opts.covertTimeoutMs ?? 5_000,
                    recvMs,
                ),
            );
            if (
                submitError &&
                msg.field !== 'restartround' &&
                msg.field !== 'sharecovertcomponents' &&
                msg.field !== 'fusionresult' &&
                msg.field !== 'error'
            ) {
                throw submitError;
            }
            if (msg.field === 'restartround') {
                // No more covert work. The sockets close on their own
                // stagger; the finally block waits for them, not the
                // opening deadline.
                covert.setStopTime(Date.now());
                covert.stop();
                // Forget the submitter once its sockets close, so repeated
                // restarts do not keep every old one
                void covert
                    .waitUntilStopped()
                    .catch(() => undefined)
                    .finally(() => {
                        const idx = covertSlots.indexOf(covert);
                        if (idx !== -1) {
                            covertSlots.splice(idx, 1);
                        }
                    });
                if (!disclosures) {
                    throw new Error(
                        'coordinator requested salt openings; refused ' +
                            '(openSaltsOnRestart is off)',
                    );
                }
                // Record before sending, so a partial send still counts
                disclosures.record(components);
                await sendClient(conn, types, 'saltopenings', {
                    openings: encoded.map(item => ({
                        salt: item.salt,
                        component: item.component,
                    })),
                });
                const verdict = await recvServerSkipStatus(
                    conn,
                    types,
                    verdictTimeoutMs(msg.payload, recvMs),
                );
                if (verdict.field === 'error') {
                    throw new Error(errorMessage(verdict.payload));
                }
                if (verdict.field !== 'blamecleared') {
                    throw new Error(
                        `expected blamecleared, got ${verdict.field}`,
                    );
                }
                if (!opts.onRestart) {
                    throw new Error(
                        'covert restart requires a fresh contribution',
                    );
                }
                const next = await opts.onRestart();
                const nextEncoded = encodeContribution(next);
                const nextComponents = nextEncoded.map(item => item.component);
                if (disclosures.overlaps(nextComponents)) {
                    throw new Error(
                        'retry contribution reuses an opened outpoint or ' +
                            'output script',
                    );
                }
                // The opened keys are recorded; swap the claim to the retry
                release();
                release = disclosures.reserve(nextComponents);
                contribution = next;
                encoded = nextEncoded;
                // Back in the pool only now that fresh coins are ready
                await sendClient(conn, types, 'joinpools', {
                    pools: joinKeys.map(pool => ({
                        tokenId: Buffer.from(tokenIdToBytes(pool.tokenId)),
                        atomTier: pool.atomTier,
                    })),
                    tags: [],
                });
                begin = await recvFusionBegin(conn, types, recvMs);
                continue;
            }
            let shared: Uint8Array[] = [];
            let signaturesSent = false;
            while (
                msg.field === 'sharecovertcomponents' ||
                msg.field === 'poolstatusupdate'
            ) {
                if (msg.field === 'sharecovertcomponents') {
                    const raw = msg.payload.components;
                    if (Array.isArray(raw)) {
                        shared = raw.map(c => Buffer.from(c as Uint8Array));
                    }
                    if (
                        !signaturesSent &&
                        msg.payload.skipSignatures !== true &&
                        shared.length > 0
                    ) {
                        const { assembled } = assembleFromComponents(
                            beginToken,
                            shared,
                            feerate,
                        );
                        assertOwnOutputsPresent(assembled, contribution);
                        // Do not sign a round whose fused outputs could be
                        // told apart: one tier output from each other player
                        assertTierAnonymitySet(
                            assembled.sendAtomsArray,
                            atomTier,
                            roundPlayers,
                            contribution.tokenOutputs.map(out => out.atoms),
                        );
                        if (opts.chronik) {
                            await assertFusionInputsMatchChain(
                                opts.chronik,
                                beginToken,
                                shared,
                            );
                        }
                        const owned = signOwnedInputs(
                            assembled.tx,
                            keysFromContribution(contribution),
                            prevOutsFromContribution(contribution),
                        );
                        const byInput = new Map(
                            owned.map(s => [s.whichInput, s.signature]),
                        );
                        // A component ACK may still be in flight (see
                        // submitError). Let every slot finish before it
                        // carries a signature, or that late ACK would
                        // clear the queued signature.
                        await covert.waitUntilDone(
                            opts.covertTimeoutMs ?? 5_000,
                        );
                        covert.scheduleSubmissions(
                            Date.now(),
                            components.map(component => {
                                const dec = decodeComponent(component);
                                if (!dec.input) {
                                    return null;
                                }
                                const input = dec.input as Record<
                                    string,
                                    unknown
                                >;
                                const prevTxid = asBytes(
                                    input.prevTxid,
                                    'input.prevTxid',
                                ).toString('hex');
                                const prevIndex = input.prevIndex;
                                if (typeof prevIndex !== 'number') {
                                    return null;
                                }
                                const which = assembled.tx.inputs.findIndex(
                                    inp => {
                                        const txid =
                                            typeof inp.prevOut.txid === 'string'
                                                ? inp.prevOut.txid.toLowerCase()
                                                : Buffer.from(
                                                      inp.prevOut.txid,
                                                  ).toString('hex');
                                        return (
                                            txid === prevTxid &&
                                            inp.prevOut.outIdx === prevIndex
                                        );
                                    },
                                );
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
                        await covert.waitUntilDone(
                            opts.covertTimeoutMs ?? 5_000,
                        );
                        signaturesSent = true;
                    }
                }
                msg = await recvServerSkipStatus(conn, types, recvMs);
            }
            if (msg.field === 'error') {
                throw new Error(errorMessage(msg.payload));
            }
            if (msg.field !== 'fusionresult') {
                throw new Error(`expected fusionresult, got ${msg.field}`);
            }
            if (msg.payload.ok !== true) {
                throw new Error(
                    typeof msg.payload.error === 'string'
                        ? msg.payload.error
                        : 'FusionResult not ok',
                );
            }
            const rawTx = Buffer.from(msg.payload.rawTx as Uint8Array);
            if (rawTx.length === 0) {
                throw new Error('FusionResult missing rawTx');
            }
            return {
                rawTx,
                txid:
                    typeof msg.payload.txid === 'string' &&
                    msg.payload.txid !== ''
                        ? msg.payload.txid
                        : undefined,
                components: shared,
            };
        }
    } finally {
        try {
            // Stop all before waiting: an earlier attempt's sockets may
            // still be closing, and must not keep this attempt's open
            for (const covert of covertSlots) {
                covert.setStopTime(Date.now());
                covert.stop();
            }
            await Promise.all(
                covertSlots.map(covert =>
                    covert.waitUntilStopped().catch(() => undefined),
                ),
            );
            conn?.close();
        } finally {
            release();
        }
    }
}

async function sendClient(
    conn: FusionConnection,
    types: ProtoTypes,
    field: string,
    payload: Record<string, unknown>,
): Promise<void> {
    await conn.sendMessage(encodeMessage(types.ClientMessage, field, payload));
}

async function recvServer(
    conn: FusionConnection,
    types: ProtoTypes,
    timeoutMs: number,
): Promise<{ field: string; payload: Record<string, unknown> }> {
    return decodeMessage(
        types.ServerMessage,
        await conn.recvMessage(timeoutMs),
    );
}

/**
 * `in:txid:outIdx` for each input and `out:scriptHex` for each output,
 * read from the encoded components.
 */
function disclosureKeys(components: readonly Uint8Array[]): string[] {
    const keys: string[] = [];
    for (const raw of components) {
        const dec = decodeComponent(Buffer.from(raw));
        if (dec.input) {
            const input = dec.input as Record<string, unknown>;
            const txid = asBytes(input.prevTxid, 'input.prevTxid');
            keys.push(`in:${txid.toString('hex')}:${String(input.prevIndex)}`);
        } else if (dec.output) {
            const output = dec.output as Record<string, unknown>;
            const script = asBytes(output.scriptpubkey, 'output.scriptpubkey');
            keys.push(`out:${script.toString('hex')}`);
        }
    }
    return keys;
}

/**
 * How long to read the control channel after the covert reveals: this
 * client's own budget, or the coordinator's advertised round timeout plus
 * a receive budget when that is longer, capped so a coordinator cannot
 * hold the client forever.
 */
function covertPhaseReadMs(
    hello: Record<string, unknown>,
    covertMs: number,
    recvMs: number,
): number {
    const own = covertMs + recvMs;
    const advertised = hello.roundTimeoutMs;
    if (typeof advertised === 'number' && advertised > 0) {
        return Math.max(
            own,
            Math.min(advertised + recvMs, MAX_COVERT_PHASE_MS),
        );
    }
    return own;
}

/**
 * How long to wait for the blame verdict. The coordinator advertises its
 * remaining budget in RestartRound; add this client's receive budget for
 * the network, and cap it so a coordinator cannot hold the client forever.
 */
function verdictTimeoutMs(
    restart: Record<string, unknown>,
    recvMs: number,
): number {
    const advertised = restart.verdictTimeoutMs;
    if (typeof advertised === 'number' && advertised > 0) {
        return Math.min(advertised + recvMs, MAX_BLAME_VERDICT_MS);
    }
    return Math.min(recvMs * 3, MAX_BLAME_VERDICT_MS);
}

/**
 * A later join can broadcast `poolstatusupdate` onto an in-round sendChain
 * between FusionBegin / StartRound / FusionResult. Skip those. One
 * deadline covers the skipped updates and the message itself.
 */
async function recvServerSkipStatus(
    conn: FusionConnection,
    types: ProtoTypes,
    timeoutMs: number,
): Promise<{ field: string; payload: Record<string, unknown> }> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
            throw new Error('Socket read timeout');
        }
        const msg = await recvServer(conn, types, remaining);
        if (msg.field !== 'poolstatusupdate') {
            return msg;
        }
    }
}

/**
 * Wait for a pool to fill. Each `poolstatusupdate` shows the coordinator is
 * alive, so it renews the timeout; `idleMs` bounds silence, not the wait.
 */
async function recvFusionBegin(
    conn: FusionConnection,
    types: ProtoTypes,
    idleMs: number,
): Promise<{ field: string; payload: Record<string, unknown> }> {
    for (;;) {
        const msg = await recvServer(conn, types, idleMs);
        if (msg.field !== 'poolstatusupdate') {
            return msg;
        }
    }
}

function errorMessage(payload: Record<string, unknown>): string {
    return typeof payload.message === 'string'
        ? payload.message
        : 'server error';
}
