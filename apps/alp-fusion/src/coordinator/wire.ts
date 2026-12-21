// Copyright (c) 2026 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

/**
 * Control-channel round driver: ClientHello → JoinPools → FusionBegin /
 * StartRound → PlayerCommit, covert {@link CovertComponent} reveal, then
 * covert {@link CovertTransactionSignature} + Chronik broadcast.
 *
 * A covert timeout asks each committed player to open `salt || component`.
 * Only a player with a valid opening in time, whose components all arrived,
 * is cleared; everyone else is dropped. A cleared player is in no pool until
 * it sends JoinPools again.
 */
import { randomBytes } from 'node:crypto';

import {
    BlindSigner,
    DEFAULT_FEE_SATS_PER_KB,
    Ecc,
    randomScalarBytes,
    sha256,
    toHex,
    UnsignedTx,
    type Tx,
} from 'ecash-lib';

import { broadcastFusionTx, type FusionIndexer } from '../client/chronik.js';
import {
    ALP_MAX_ATOMS,
    DEFAULT_MIN_PLAYERS,
    MAX_BLAME_OPENING_MS,
    MAX_BLAME_SEND_MS,
    MAX_POOLS_PER_SESSION,
    NUM_COMPONENTS,
    PROTOCOL_VERSION,
} from '../protocol/constants.js';
import {
    listen,
    type FusionConnection,
    type ListenOptions,
} from '../protocol/connection.js';
import { listenWebSocket } from '../protocol/websocket.js';
import { serveCovertPeer } from '../protocol/covert.js';
import { asBytes, saltedComponentHash } from '../protocol/components.js';
import {
    verifyCovertComponent,
    verifyPlayerCommit,
} from '../protocol/commit.js';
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
import { applyCovertSignature, assembleFromComponents } from '../tx/sign.js';
import { assertTierAnonymitySet } from '../tx/tier.js';

import { PoolMatcher } from './pool.js';
import type { PlayerId } from './types.js';

type ProtoTypes = Awaited<ReturnType<typeof getTypes>>;

export interface FusionCoordinatorOptions {
    host?: string;
    minPlayers?: number;
    atomTiers?: bigint[];
    numComponents?: number;
    componentFeerate?: bigint;
    minExcessFee?: bigint;
    maxExcessFee?: bigint;
    /** Advertised covert host (ASCII). Defaults to `host`. */
    covertDomain?: string;
    /**
     * Deterministic output shuffle. Test-only (`NODE_ENV=test`); passed to
     * {@link OneShotRound}.
     */
    shuffleSeed?: number;
    /** How long to wait for PlayerCommit + covert reveal. */
    roundTimeoutMs?: number;
    recvTimeoutMs?: number;
    /**
     * How long a player cleared by blame has to send JoinPools again with
     * fresh coins before the session is dropped. Default 60s.
     */
    rejoinTimeoutMs?: number;
    /**
     * Cap on covert blobs stored before a round starts.
     * In-round reveals use the authorized component count
     * (`numComponents * players`), not this value.
     * Default: `numComponents * minPlayers * 2`.
     */
    maxEarlyCovert?: number;
    /**
     * Live control sessions (waiting in pools or in a round), across TCP
     * and WebSocket. A new session past the cap gets an error and is
     * closed before ClientHello. Default {@link DEFAULT_MAX_SESSIONS}.
     */
    maxSessions?: number;
    /**
     * Live covert sockets, across TCP and WebSocket. A new socket past the
     * cap is closed at once. Default: `4 * numComponents * minPlayers`
     * (each player opens one per component, plus spares).
     */
    maxCovertConnections?: number;
    /**
     * Chronik (or MockChronikClient) used to check input atoms before
     * anyone signs, then to broadcast. `tx()` is required; a broadcaster
     * without it is rejected. Any broadcast error fails the round and
     * omits rawTx. When chronik is omitted, FusionResult still carries
     * the signed rawTx + local txid.
     */
    chronik?: FusionIndexer;
    /**
     * Also accept the framed control and covert channels over WebSocket.
     * Omit to stay TCP-only. `cert` and `key` together serve WSS.
     */
    wss?: {
        port: number;
        cert?: string | Buffer;
        key?: string | Buffer;
    };
    /**
     * Terminate TLS on the TCP control and covert listeners. Omit for plain
     * TCP. Both PEM paths or Buffers are required. FusionBegin.covertSsl
     * follows this so covert dials use TLS too.
     */
    tls?: {
        cert: string | Buffer;
        key: string | Buffer;
    };
}

interface Session {
    playerId: PlayerId;
    conn: FusionConnection;
    types: ProtoTypes;
    sendChain: Promise<void>;
    joined: { tokenId: string; atomTier: bigint }[];
    resolveRound: (round: ActiveRound) => void;
    roundAssigned: Promise<ActiveRound>;
    /** Per-session BlindSigners (unique R points). Set in beginRound. */
    blinds: BlindSigner[];
}

interface RoundResult {
    ok: boolean;
    rawTx?: Uint8Array;
    txid?: string;
    error?: string;
    components: Buffer[];
}

class ActiveRound {
    readonly tokenId: string;
    readonly atomTier: bigint;
    readonly playerIds: readonly PlayerId[];
    /** Commitment hashes per player. Not used to attribute covert reveals. */
    readonly expected = new Map<PlayerId, Set<string>>();
    /** Covert components keyed by sha256(component), not by the salted commitment. */
    private readonly covertBlobs = new Map<string, Buffer>();
    /** Set when a short covert set should be blamed instead of a plain failure. */
    blamePending = false;
    /** Absolute time after which a missing opening or rearm is a failure. */
    private blameDeadlineMs = 0;
    private readonly openingOk = new Map<PlayerId, boolean>();
    private openingWaiters: Array<() => void> = [];
    private openingsFinished = false;
    /** Content hashes already used to clear a commitment. */
    private readonly claimedBlobs = new Set<string>();
    private readonly rearmNotedIds = new Set<PlayerId>();
    private rearmWaiters: Array<() => void> = [];
    private rearmsFinished = false;
    /** Resolves once every player has committed. */
    readonly committed: Promise<void>;
    private resolveCommitted!: () => void;
    /** When every commitment was recorded; starts the shared reveal clock. */
    private committedAtMs = 0;
    readonly result: Promise<RoundResult>;
    readonly signed: Promise<RoundResult>;
    private resolveResult!: (r: RoundResult) => void;
    private resolveSigned!: (r: RoundResult) => void;
    private finished = false;
    private signedFinished = false;
    private readonly feePerKb: bigint;
    /**
     * Most components one player may commit. The in-round cap is this
     * times the player count, then the exact committed count once every
     * player has committed.
     */
    private readonly perPlayerComponents: number;
    private readonly chain: FusionChain | undefined;
    private assembling = false;
    tx: Tx | undefined;
    unsigned: UnsignedTx | undefined;
    pubkeys: Uint8Array[] = [];
    sigs: Array<Uint8Array | undefined> = [];
    allComponents: Buffer[] = [];
    roundSeckey: Uint8Array<ArrayBufferLike> = new Uint8Array(32);
    roundPubkey: Uint8Array<ArrayBufferLike> = new Uint8Array(33);

    constructor(
        tokenId: string,
        atomTier: bigint,
        playerIds: PlayerId[],
        feePerKb: bigint,
        perPlayerComponents: number,
        chain?: FusionChain,
    ) {
        this.tokenId = tokenId;
        this.atomTier = atomTier;
        this.playerIds = playerIds;
        this.feePerKb = feePerKb;
        this.perPlayerComponents = perPlayerComponents;
        this.chain = chain;
        this.committed = new Promise(resolve => {
            this.resolveCommitted = resolve;
        });
        this.result = new Promise(resolve => {
            this.resolveResult = resolve;
        });
        this.signed = new Promise(resolve => {
            this.resolveSigned = resolve;
        });
    }

    /**
     * Store a covert component without linking it to a player commitment.
     * A duplicate of a stored component is acknowledged again. After the
     * round finished (assembled, failed, or held for blame), a new
     * component is refused: it would never count toward an opening.
     */
    addCovert(component: Buffer): 'ok' | 'full' | 'closed' {
        const id = toHex(sha256(component));
        if (this.covertBlobs.has(id)) {
            return 'ok';
        }
        if (this.finished) {
            return 'closed';
        }
        if (this.covertBlobs.size >= this.covertLimit()) {
            return 'full';
        }
        this.covertBlobs.set(id, component);
        return 'ok';
    }

    /**
     * Before every player has committed, allow up to one full set per player.
     * After that, allow only the committed count. This is not maxEarlyCovert.
     */
    private covertLimit(): number {
        if (this.expected.size === this.playerIds.length) {
            let authorized = 0;
            for (const hashes of this.expected.values()) {
                authorized += hashes.size;
            }
            return authorized;
        }
        return this.playerIds.length * this.perPlayerComponents;
    }

    addCommit(playerId: PlayerId, hashHexes: string[]): void {
        if (this.finished) {
            return;
        }
        if (this.expected.has(playerId)) {
            throw new Error(`player ${playerId} already committed`);
        }
        const set = new Set(hashHexes);
        if (set.size !== hashHexes.length) {
            throw new Error(`player ${playerId}: duplicate commitments`);
        }
        if (set.size === 0) {
            throw new Error(`player ${playerId}: no commitments`);
        }
        this.expected.set(playerId, set);
        if (this.allCommitted()) {
            this.committedAtMs = Date.now();
            this.resolveCommitted();
        }
    }

    /**
     * Time left to reveal, counted from the last commitment so a late
     * committer gets the full window. 0 while a commitment is missing.
     */
    revealWaitMs(budgetMs: number): number {
        if (!this.allCommitted()) {
            return 0;
        }
        return Math.max(0, this.committedAtMs + budgetMs - Date.now());
    }

    allCommitted(): boolean {
        return this.expected.size === this.playerIds.length;
    }

    /**
     * One shared deadline for every player's send and receive budget.
     * The first player to finish must not start a shorter clock.
     */
    armBlameDeadline(budgetMs: number): void {
        if (this.blameDeadlineMs !== 0) {
            return;
        }
        this.blameDeadlineMs = Date.now() + budgetMs;
    }

    /** Time left before the shared openings deadline. */
    blameWaitMs(): number {
        if (this.blameDeadlineMs === 0) {
            return 0;
        }
        return Math.max(0, this.blameDeadlineMs - Date.now());
    }

    /**
     * Longest a player may wait, from now, for its verdict: the rest of
     * the shared openings deadline plus one bounded verdict send.
     */
    verdictWaitMs(sendMs: number): number {
        return this.blameWaitMs() + sendMs;
    }

    /**
     * True until the shared openings deadline passes. Checked on the
     * clock, not by whether the deadline timer has fired yet.
     */
    openingWindowOpen(): boolean {
        return (
            !this.openingsFinished &&
            (this.blameDeadlineMs === 0 || Date.now() <= this.blameDeadlineMs)
        );
    }

    /** True when every player committed and at least one component is missing. */
    shouldBlame(): boolean {
        if (!this.allCommitted()) {
            return false;
        }
        let want = 0;
        for (const hashes of this.expected.values()) {
            want += hashes.size;
        }
        return this.covertBlobs.size < want;
    }

    /**
     * Record whether this player's salt openings match their commitments
     * and the components that actually arrived. The first result sticks.
     */
    noteOpening(playerId: PlayerId, ok: boolean): void {
        if (this.openingOk.has(playerId) || this.openingsFinished) {
            return;
        }
        this.openingOk.set(playerId, ok && this.openingWindowOpen());
        if (this.openingOk.size === this.playerIds.length) {
            this.finishOpenings();
        }
    }

    waitOpenings(): Promise<void> {
        if (
            this.openingsFinished ||
            this.openingOk.size === this.playerIds.length
        ) {
            this.finishOpenings();
            return Promise.resolve();
        }
        return new Promise(resolve => {
            const timer = setTimeout(() => {
                this.finishOpenings();
                resolve();
            }, this.blameWaitMs());
            this.openingWaiters.push(() => {
                clearTimeout(timer);
                resolve();
            });
        });
    }

    isBlamed(playerId: PlayerId): boolean {
        return this.openingOk.get(playerId) !== true;
    }

    /**
     * Every commitment hash is opened, and each opened component arrived.
     */
    openingMatches(
        playerId: PlayerId,
        payload: Record<string, unknown>,
    ): boolean {
        const hashes = this.expected.get(playerId);
        if (!hashes) {
            return false;
        }
        const list = payload.openings;
        if (!Array.isArray(list)) {
            return false;
        }
        const seen = new Set<string>();
        const blobs: string[] = [];
        for (const item of list) {
            if (item === null || typeof item !== 'object') {
                return false;
            }
            const row = item as Record<string, unknown>;
            let hash = '';
            let arrived = '';
            try {
                const salt = asBytes(row.salt, 'salt');
                const component = asBytes(row.component, 'component');
                const decoded = decodeComponent(Buffer.from(component));
                const saltCommitment = asBytes(
                    decoded.saltCommitment,
                    'saltCommitment',
                );
                if (!saltCommitment.equals(Buffer.from(sha256(salt)))) {
                    return false;
                }
                hash = toHex(saltedComponentHash(salt, component));
                arrived = toHex(sha256(component));
                if (!this.covertBlobs.has(arrived)) {
                    return false;
                }
            } catch {
                return false;
            }
            if (!hashes.has(hash) || seen.has(hash)) {
                return false;
            }
            if (this.claimedBlobs.has(arrived) || blobs.includes(arrived)) {
                return false;
            }
            seen.add(hash);
            blobs.push(arrived);
        }
        if (seen.size !== hashes.size) {
            return false;
        }
        for (const id of blobs) {
            this.claimedBlobs.add(id);
        }
        return true;
    }

    private finishOpenings(): void {
        if (this.openingsFinished) {
            return;
        }
        this.openingsFinished = true;
        for (const id of this.playerIds) {
            if (!this.openingOk.has(id)) {
                this.openingOk.set(id, false);
            }
        }
        const waiters = this.openingWaiters;
        this.openingWaiters = [];
        for (const wake of waiters) {
            wake();
        }
    }

    /** Count a player who has either rejoined the pool or been dropped. */
    noteRearm(playerId: PlayerId): void {
        if (this.rearmsFinished || this.rearmNotedIds.has(playerId)) {
            return;
        }
        this.rearmNotedIds.add(playerId);
        if (this.rearmNotedIds.size === this.playerIds.length) {
            this.finishRearms();
        }
    }

    /**
     * Resolve once every player has passed the rearm point, or on timeout.
     * The timeout includes one verdict write: openings may have used up the
     * whole shared deadline.
     */
    waitRearms(sendMs: number): Promise<void> {
        if (
            this.rearmsFinished ||
            this.rearmNotedIds.size === this.playerIds.length
        ) {
            this.finishRearms();
            return Promise.resolve();
        }
        return new Promise(resolve => {
            const timer = setTimeout(() => {
                this.finishRearms();
                resolve();
            }, this.verdictWaitMs(sendMs));
            this.rearmWaiters.push(() => {
                clearTimeout(timer);
                resolve();
            });
        });
    }

    private finishRearms(): void {
        if (this.rearmsFinished) {
            return;
        }
        this.rearmsFinished = true;
        const waiters = this.rearmWaiters;
        this.rearmWaiters = [];
        for (const wake of waiters) {
            wake();
        }
    }

    fail(error: string): void {
        // tryAssemble sets finished once the unsigned tx exists, so a later
        // disconnect / close must still resolve `signed` (else the next
        // round cannot start until the sign timeout).
        this.failSign(error);
        if (this.finished) {
            return;
        }
        this.finished = true;
        this.resolveResult({ ok: false, error, components: [] });
    }

    failSign(error: string): void {
        if (this.signedFinished) {
            return;
        }
        this.signedFinished = true;
        this.resolveSigned({
            ok: false,
            error,
            components: this.allComponents,
        });
    }

    addSignature(whichInput: number, signature: Uint8Array): void {
        if (this.signedFinished || !this.tx || !this.unsigned) {
            throw new Error('no assembled tx');
        }
        const pubkey = this.pubkeys[whichInput];
        if (!pubkey) {
            throw new Error('whichInput out of range');
        }
        if (this.sigs[whichInput] !== undefined) {
            throw new Error('input already signed');
        }
        applyCovertSignature(
            this.tx,
            this.unsigned,
            whichInput,
            signature,
            pubkey,
        );
        this.sigs[whichInput] = signature;
        if (this.sigs.every(s => s !== undefined)) {
            this.signedFinished = true;
            this.resolveSigned({
                ok: true,
                rawTx: this.tx.ser(),
                txid: this.tx.txid(),
                components: this.allComponents,
            });
        }
    }

    tryAssemble(): void {
        if (this.finished || this.assembling) {
            return;
        }
        if (this.expected.size !== this.playerIds.length) {
            return;
        }
        let want = 0;
        for (const id of this.playerIds) {
            const committed = this.expected.get(id);
            if (!committed) {
                return;
            }
            want += committed.size;
        }
        if (this.covertBlobs.size !== want) {
            return;
        }
        const allComponents = [...this.covertBlobs.entries()]
            .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
            .map(([, blob]) => blob);
        let assembled: ReturnType<typeof assembleFromComponents>['assembled'];
        let pubkeys: Uint8Array[];
        try {
            ({ assembled, pubkeys } = assembleFromComponents(
                this.tokenId,
                allComponents,
                this.feePerKb,
            ));
            assertTierAnonymitySet(
                assembled.sendAtomsArray,
                this.atomTier,
                this.playerIds.length,
            );
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            this.finished = true;
            this.resolveResult({
                ok: false,
                error: message,
                components: allComponents,
            });
            this.failSign(message);
            return;
        }
        this.assembling = true;
        void this.confirmChain(assembled, pubkeys, allComponents);
    }

    /**
     * Accept the unsigned tx only after claimed inputs match Chronik.
     * A disconnect during the lookup must not also resolve `result`.
     */
    private async confirmChain(
        assembled: ReturnType<typeof assembleFromComponents>['assembled'],
        pubkeys: Uint8Array[],
        allComponents: Buffer[],
    ): Promise<void> {
        if (this.chain) {
            try {
                await assertFusionInputsMatchChain(
                    this.chain,
                    this.tokenId,
                    allComponents,
                );
            } catch (err) {
                if (this.finished) {
                    return;
                }
                const message =
                    err instanceof Error ? err.message : String(err);
                this.finished = true;
                this.resolveResult({
                    ok: false,
                    error: message,
                    components: allComponents,
                });
                this.failSign(message);
                return;
            }
        }
        if (this.finished) {
            return;
        }
        this.finished = true;
        this.tx = assembled.tx;
        this.unsigned = UnsignedTx.fromTx(assembled.tx);
        this.pubkeys = pubkeys;
        this.sigs = pubkeys.map(() => undefined);
        this.allComponents = allComponents;
        this.resolveResult({
            ok: true,
            rawTx: assembled.tx.ser(),
            txid: assembled.tx.txid(),
            components: allComponents,
        });
    }
}

/**
 * Listen for control + covert peers and run in-process pool match → assemble
 * over the protobuf RPCs.
 */
export class FusionCoordinator {
    readonly matcher: PoolMatcher;
    private readonly opts: FusionCoordinatorOptions;
    private readonly maxEarlyCovert: number;
    private types: ProtoTypes | null = null;
    private sessions = new Map<PlayerId, Session>();
    private readonly maxSessions: number;
    private readonly maxCovertConnections: number;
    private covertConnections = 0;
    private activeRound: ActiveRound | null = null;
    private earlyCovert = new Map<string, Buffer>();
    private signedBroadcast = new WeakMap<ActiveRound, Promise<RoundResult>>();
    private control: { port: number; close: () => Promise<void> } | undefined;
    private covert: { port: number; close: () => Promise<void> } | undefined;
    private wss: { port: number; close: () => Promise<void> } | undefined;
    private closed = false;
    /** True after {@link start} bound the TCP listeners with TLS. */
    private tcpSsl = false;

    constructor(opts: FusionCoordinatorOptions = {}) {
        if (
            opts.chronik !== undefined &&
            fusionChain(opts.chronik) === undefined
        ) {
            throw new Error(
                'FusionCoordinator: chronik.tx() is required to check input atoms',
            );
        }
        this.opts = opts;
        this.matcher = new PoolMatcher(opts.minPlayers);
        const earlyCap =
            opts.maxEarlyCovert ??
            (opts.numComponents ?? NUM_COMPONENTS) *
                (opts.minPlayers ?? DEFAULT_MIN_PLAYERS) *
                2;
        if (!Number.isInteger(earlyCap) || earlyCap < 1) {
            throw new Error('maxEarlyCovert must be a positive integer');
        }
        this.maxEarlyCovert = earlyCap;
        this.maxSessions = positiveCap(
            'maxSessions',
            opts.maxSessions ?? DEFAULT_MAX_SESSIONS,
        );
        this.maxCovertConnections = positiveCap(
            'maxCovertConnections',
            opts.maxCovertConnections ??
                4 *
                    (opts.numComponents ?? NUM_COMPONENTS) *
                    (opts.minPlayers ?? DEFAULT_MIN_PLAYERS),
        );
    }

    get controlPort(): number {
        if (!this.control) {
            throw new Error('FusionCoordinator is not listening');
        }
        return this.control.port;
    }

    get covertPort(): number {
        if (!this.covert) {
            throw new Error('FusionCoordinator is not listening');
        }
        return this.covert.port;
    }

    /** Bound WebSocket port, or unset when the gateway is off. */
    get wssPort(): number | undefined {
        return this.wss?.port;
    }

    /** Live control sessions (waiting or in-round). */
    get sessionCount(): number {
        return this.sessions.size;
    }

    /**
     * Bind control + covert TCP sockets. When `wss` is set, also bind the
     * WebSocket gateway. Port `0` picks an ephemeral port.
     */
    async start(
        host = this.opts.host ?? '127.0.0.1',
        controlPort = 0,
        covertPort = 0,
    ): Promise<{
        controlPort: number;
        covertPort: number;
        wssPort?: number;
    }> {
        await initProto();
        this.types = await getTypes();
        this.closed = false;
        const tcpListen = tcpListenOptions(this.opts.tls);
        this.tcpSsl = tcpListen.ssl === true;
        try {
            this.control = await listen(
                host,
                controlPort,
                conn => {
                    void this.handleSession(conn).catch(() => {
                        conn.close();
                    });
                },
                tcpListen,
            );
            this.covert = await listen(
                host,
                covertPort,
                conn => this.acceptCovert(conn),
                tcpListen,
            );
        } catch (err) {
            await this.close().catch(() => undefined);
            throw err;
        }
        const wss = this.opts.wss;
        if (wss) {
            try {
                if ((wss.cert === undefined) !== (wss.key === undefined)) {
                    throw new Error('WebSocket TLS requires both cert and key');
                }
                const tls =
                    wss.cert !== undefined && wss.key !== undefined
                        ? { ssl: true as const, cert: wss.cert, key: wss.key }
                        : {};
                this.wss = await listenWebSocket(
                    host,
                    wss.port,
                    {
                        control: conn => {
                            void this.handleSession(conn).catch(() => {
                                conn.close();
                            });
                        },
                        covert: conn => this.acceptCovert(conn),
                    },
                    tls,
                );
            } catch (err) {
                await this.close().catch(() => undefined);
                throw err;
            }
        }
        return {
            controlPort: this.control.port,
            covertPort: this.covert.port,
            ...(this.wss ? { wssPort: this.wss.port } : {}),
        };
    }

    async close(): Promise<void> {
        this.closed = true;
        if (this.activeRound) {
            this.activeRound.fail('coordinator closed');
            this.activeRound = null;
        }
        for (const session of this.sessions.values()) {
            session.conn.close();
        }
        this.sessions.clear();
        const control = this.control;
        const covert = this.covert;
        const wss = this.wss;
        this.control = undefined;
        this.covert = undefined;
        this.wss = undefined;
        await Promise.all([control?.close(), covert?.close(), wss?.close()]);
    }

    private requireTypes(): ProtoTypes {
        if (!this.types) {
            throw new Error('Call start() first');
        }
        return this.types;
    }

    private onCovert(
        field: string,
        payload: Record<string, unknown>,
    ): { ok: true } | { ok: false; message: string } {
        if (field === 'ping') {
            return { ok: true };
        }
        if (field === 'signature') {
            try {
                if (!this.activeRound?.tx) {
                    return { ok: false, message: 'no assembled tx' };
                }
                const rp = payload.roundPubkey;
                if (
                    rp !== undefined &&
                    !asBytes(rp, 'signature.roundPubkey').equals(
                        Buffer.from(this.activeRound.roundPubkey),
                    )
                ) {
                    return { ok: false, message: 'round pubkey mismatch' };
                }
                const whichInput = payload.whichInput;
                if (
                    typeof whichInput !== 'number' ||
                    !Number.isInteger(whichInput)
                ) {
                    return {
                        ok: false,
                        message: 'whichInput: expected integer',
                    };
                }
                this.activeRound.addSignature(
                    whichInput,
                    asBytes(payload.txsignature, 'signature.txsignature'),
                );
                return { ok: true };
            } catch (err) {
                return {
                    ok: false,
                    message: err instanceof Error ? err.message : String(err),
                };
            }
        }
        if (field !== 'component') {
            return { ok: false, message: `unexpected covert ${field}` };
        }
        try {
            if (!this.activeRound) {
                return { ok: false, message: 'no active round' };
            }
            const component = verifyCovertComponent(
                payload,
                this.activeRound.roundPubkey,
            );
            const added = this.activeRound.addCovert(component);
            if (added === 'full') {
                return {
                    ok: false,
                    message: 'too many covert components',
                };
            }
            if (added === 'closed') {
                return { ok: false, message: 'round is closed' };
            }
            this.activeRound.tryAssemble();
            return { ok: true };
        } catch (err) {
            return {
                ok: false,
                message: err instanceof Error ? err.message : String(err),
            };
        }
    }

    private send(
        session: Session,
        field: string,
        payload: Record<string, unknown>,
    ): Promise<void> {
        const sent = session.sendChain.then(async () => {
            if (session.conn.destroyed) {
                throw new Error('Connection closed');
            }
            await session.conn.sendMessage(
                encodeMessage(session.types.ServerMessage, field, payload),
            );
        });
        // The caller sees a failure; later messages must still go out
        session.sendChain = sent.catch(() => undefined);
        return sent;
    }

    /** Live covert sockets, for tests and monitoring. */
    get covertConnectionCount(): number {
        return this.covertConnections;
    }

    /** Serve one covert socket, or drop it when the cap is reached. */
    private acceptCovert(conn: FusionConnection): void {
        if (this.covertConnections >= this.maxCovertConnections) {
            conn.close();
            return;
        }
        this.covertConnections += 1;
        void serveCovertPeer(conn, (field, payload) =>
            this.onCovert(field, payload),
        )
            .catch(() => {
                conn.close();
            })
            .finally(() => {
                this.covertConnections -= 1;
            });
    }

    private async handleSession(conn: FusionConnection): Promise<void> {
        const types = this.requireTypes();
        if (this.sessions.size >= this.maxSessions) {
            // Bounded: a peer that never reads cannot hold this open
            const budget = delay(1_000);
            try {
                await Promise.race([
                    conn.sendMessage(
                        encodeMessage(types.ServerMessage, 'error', {
                            message: 'coordinator is full, try again later',
                        }),
                    ),
                    budget.promise,
                ]);
            } catch {
                // Closing anyway
            } finally {
                budget.clear();
                conn.close();
            }
            return;
        }
        const playerId = randomBytes(8).toString('hex');
        let resolveRound: (round: ActiveRound) => void = () => undefined;
        const roundAssigned = new Promise<ActiveRound>(resolve => {
            resolveRound = resolve;
        });
        const session: Session = {
            playerId,
            conn,
            types,
            sendChain: Promise.resolve(),
            joined: [],
            resolveRound,
            roundAssigned,
            blinds: [],
        };
        this.sessions.set(playerId, session);
        const recvMs = this.opts.recvTimeoutMs ?? 15_000;
        try {
            const hello = decodeMessage(
                types.ClientMessage,
                await conn.recvMessage(recvMs),
            );
            if (hello.field !== 'clienthello') {
                await this.send(session, 'error', {
                    message: 'expected clienthello',
                });
                return;
            }
            const version = asBytes(
                hello.payload.version,
                'clienthello.version',
            );
            if (!version.equals(Buffer.from(PROTOCOL_VERSION))) {
                await this.send(session, 'error', {
                    message: 'Mismatched protocol version, please upgrade',
                });
                return;
            }
            await this.send(session, 'serverhello', {
                numComponents: this.opts.numComponents ?? NUM_COMPONENTS,
                componentFeerate:
                    this.opts.componentFeerate ?? DEFAULT_FEE_SATS_PER_KB,
                minExcessFee: this.opts.minExcessFee ?? 0n,
                maxExcessFee: this.opts.maxExcessFee ?? 300_000n,
                atomTiers: this.opts.atomTiers ?? [],
                minPlayers: this.opts.minPlayers ?? DEFAULT_MIN_PLAYERS,
                // One window for commitments, then one for reveals
                roundTimeoutMs: (this.opts.roundTimeoutMs ?? 10_000) * 2,
            });

            const join = decodeMessage(
                types.ClientMessage,
                await conn.recvMessage(recvMs),
            );
            if (join.field !== 'joinpools') {
                await this.send(session, 'error', {
                    message: 'expected joinpools',
                });
                return;
            }
            const joinErr = this.registerPools(session, playerId, join.payload);
            if (joinErr !== null) {
                await this.send(session, 'error', { message: joinErr });
                return;
            }
            // Do not await: a peer that stops reading can pin send() forever
            // and would then block tryStartReady for every pool.
            void this.broadcastPoolStatus();
            this.tryStartReady();

            for (;;) {
                let stopClose: () => void = () => undefined;
                const closed = new Promise<never>((_resolve, reject) => {
                    stopClose = conn.subscribeClose(() => {
                        reject(new Error('Connection closed'));
                    });
                });
                let round: ActiveRound;
                try {
                    round = await Promise.race([session.roundAssigned, closed]);
                } finally {
                    stopClose();
                }
                const commit = decodeMessage(
                    types.ClientMessage,
                    await conn.recvMessage(recvMs),
                );
                if (commit.field !== 'playercommit') {
                    await this.send(session, 'error', {
                        message: 'expected playercommit',
                    });
                    round.fail('expected playercommit');
                    return;
                }
                let verified;
                try {
                    verified = verifyPlayerCommit(commit.payload, {
                        minExcessFee: this.opts.minExcessFee ?? 0n,
                        maxExcessFee: this.opts.maxExcessFee ?? 300_000n,
                        maxComponents:
                            this.opts.numComponents ?? NUM_COMPONENTS,
                    });
                } catch (err) {
                    const message =
                        err instanceof Error ? err.message : String(err);
                    await this.send(session, 'error', { message });
                    round.fail(message);
                    return;
                }
                if (session.blinds.length < verified.eValues.length) {
                    await this.send(session, 'error', {
                        message: 'blind nonce miscount',
                    });
                    round.fail('blind nonce miscount');
                    return;
                }
                const scalars = verified.eValues.map((e, i) =>
                    session.blinds[i].sign(round.roundSeckey, e),
                );
                await this.send(session, 'blindsigresponses', {
                    scalars: scalars.map(s => Buffer.from(s)),
                });
                round.addCommit(playerId, verified.hashes);
                round.tryAssemble();

                // Bound missing commitments first, then give every player
                // the same reveal window, so a late committer is not blamed
                // on an earlier player's clock.
                const roundMs = this.opts.roundTimeoutMs ?? 10_000;
                const commitWait = delay(roundMs);
                try {
                    await Promise.race([
                        round.result,
                        round.committed,
                        commitWait.promise,
                    ]);
                } finally {
                    commitWait.clear();
                }
                if (!round.allCommitted()) {
                    // Fail now, not on a zero-delay timer: a commitment that
                    // landed before the timer ran would start blame with no
                    // reveal window. No-op when the round already settled.
                    round.fail('round timed out waiting for commitments');
                }
                const wait = delay(round.revealWaitMs(roundMs));
                let result: RoundResult;
                try {
                    result = await Promise.race([
                        round.result,
                        wait.promise.then(() => {
                            if (round.shouldBlame()) {
                                round.blamePending = true;
                                // Send budget plus receive budget, from this
                                // instant, shared by every session. Capped
                                // so the verdict fits the client's wait.
                                round.armBlameDeadline(
                                    Math.min(recvMs * 2, MAX_BLAME_OPENING_MS),
                                );
                            }
                            round.fail(
                                'round timed out waiting for covert components',
                            );
                            return round.result;
                        }),
                    ]);
                } finally {
                    wait.clear();
                }
                if (round.blamePending) {
                    const stay = await this.finishBlame(
                        session,
                        round,
                        playerId,
                        recvMs,
                    );
                    if (stay) {
                        continue;
                    }
                    return;
                }
                const sendShare = delay(this.opts.roundTimeoutMs ?? 10_000);
                try {
                    await Promise.race([
                        (async () => {
                            if (result.components.length > 0) {
                                await this.send(
                                    session,
                                    'sharecovertcomponents',
                                    {
                                        components: result.components,
                                        skipSignatures: !result.ok,
                                        sessionHash: Buffer.from(
                                            sha256(Buffer.from(round.tokenId)),
                                        ),
                                    },
                                );
                            }
                        })(),
                        sendShare.promise.then(() => {
                            throw new Error('share send timed out');
                        }),
                    ]);
                } finally {
                    sendShare.clear();
                }

                let finalized: RoundResult = result;
                if (result.ok) {
                    const signWait = delay(this.opts.roundTimeoutMs ?? 10_000);
                    try {
                        finalized = await Promise.race([
                            this.finalizeSigned(round),
                            signWait.promise.then(() => {
                                round.failSign(
                                    'round timed out waiting for signatures',
                                );
                                return this.finalizeSigned(round);
                            }),
                            conn.whenClosed().then(() => {
                                round.fail(`player ${playerId} disconnected`);
                                return this.finalizeSigned(round);
                            }),
                        ]);
                    } finally {
                        signWait.clear();
                    }
                }

                const sendBudget = delay(this.opts.roundTimeoutMs ?? 10_000);
                try {
                    await Promise.race([
                        (async () => {
                            if (finalized.ok && finalized.rawTx) {
                                await this.send(session, 'fusionresult', {
                                    ok: true,
                                    rawTx: Buffer.from(finalized.rawTx),
                                    txid: finalized.txid ?? '',
                                });
                            } else {
                                await this.send(session, 'fusionresult', {
                                    ok: false,
                                    error: finalized.error ?? 'round failed',
                                });
                            }
                        })(),
                        sendBudget.promise.then(() => {
                            throw new Error('result send timed out');
                        }),
                    ]);
                } finally {
                    sendBudget.clear();
                }
                break;
            }
        } finally {
            let droppedWaiter = false;
            for (const j of session.joined) {
                if (this.matcher.unregister(playerId, j.tokenId, j.atomTier)) {
                    droppedWaiter = true;
                }
            }
            this.sessions.delete(playerId);
            if (
                this.activeRound?.blamePending &&
                this.activeRound.playerIds.includes(playerId)
            ) {
                this.activeRound.noteOpening(playerId, false);
                this.activeRound.noteRearm(playerId);
            }
            if (this.activeRound?.playerIds.includes(playerId)) {
                this.activeRound.fail(`player ${playerId} disconnected`);
            }
            conn.close();
            if (droppedWaiter && !this.closed) {
                void this.broadcastPoolStatus();
            }
        }
    }

    /**
     * Ask this player to open their salts. A player with a valid opening in
     * time, whose components all arrived, is cleared; anyone else is
     * dropped. Clearance is not pool membership: a cleared player rejoins
     * by sending JoinPools.
     * @returns true when this player should wait for another round
     */
    private async finishBlame(
        session: Session,
        round: ActiveRound,
        playerId: PlayerId,
        recvMs: number,
    ): Promise<boolean> {
        const sendMs = Math.min(recvMs, MAX_BLAME_SEND_MS);
        let ok = false;
        try {
            await this.sendBounded(
                session,
                'restartround',
                { verdictTimeoutMs: round.verdictWaitMs(sendMs) },
                sendMs,
            );
            // Read until the shared deadline, not one receive budget
            const msg = decodeMessage(
                session.types.ClientMessage,
                await session.conn.recvMessage(
                    Math.max(1, round.blameWaitMs()),
                ),
            );
            // A late opening is not checked, so it claims no components
            ok =
                msg.field === 'saltopenings' &&
                round.openingWindowOpen() &&
                round.openingMatches(playerId, msg.payload);
        } catch {
            ok = false;
        }
        round.noteOpening(playerId, ok);
        await round.waitOpenings();
        const live =
            !round.isBlamed(playerId) &&
            !this.closed &&
            !session.conn.destroyed;
        // Tell every player the outcome before releasing the round, so a
        // client can wait for it on its own budget instead of guessing.
        try {
            if (live) {
                await this.sendBounded(session, 'blamecleared', {}, sendMs);
            } else {
                await this.sendBounded(
                    session,
                    'error',
                    { message: 'blamed for missing covert component' },
                    sendMs,
                );
            }
        } catch {
            // Closed by sendBounded; the session exits below.
        }
        // takeReady already left the matcher; drop the stale key too, so
        // pool status and tryStartReady ignore this player until it sends
        // JoinPools again.
        session.joined = [];
        round.noteRearm(playerId);
        await round.waitRearms(sendMs);
        this.releaseBlameRound(round);
        if (!live || session.conn.destroyed) {
            return false;
        }
        // Not in any pool until the client says it has fresh coins, so a
        // slow onRestart cannot stall the next round's PlayerCommit.
        let rejoin;
        try {
            rejoin = decodeMessage(
                session.types.ClientMessage,
                await session.conn.recvMessage(
                    this.opts.rejoinTimeoutMs ?? 60_000,
                ),
            );
        } catch {
            return false;
        }
        if (rejoin.field !== 'joinpools') {
            await this.sendBounded(
                session,
                'error',
                { message: 'expected joinpools after blame' },
                sendMs,
            ).catch(() => undefined);
            return false;
        }
        rearmSession(session);
        const err = this.registerPools(session, playerId, rejoin.payload);
        if (err !== null) {
            await this.sendBounded(
                session,
                'error',
                { message: err },
                sendMs,
            ).catch(() => undefined);
            return false;
        }
        void this.broadcastPoolStatus();
        if (!this.activeRound && !this.closed) {
            this.tryStartReady();
        }
        return true;
    }

    /**
     * Register a session for each pool in a JoinPools payload.
     * @returns an error message, or null when every pool was registered
     */
    private registerPools(
        session: Session,
        playerId: PlayerId,
        payload: Record<string, unknown>,
    ): string | null {
        const pools = payload.pools;
        if (!Array.isArray(pools) || pools.length === 0) {
            return 'No pools';
        }
        if (pools.length > MAX_POOLS_PER_SESSION) {
            return `too many pools, the limit is ${MAX_POOLS_PER_SESSION}`;
        }
        const parsed: { tokenId: string; atomTier: bigint }[] = [];
        for (const raw of pools) {
            if (raw === null || typeof raw !== 'object') {
                return 'invalid pool';
            }
            const pool = raw as Record<string, unknown>;
            const tokenId = tokenIdFromBytes(
                asBytes(pool.tokenId, 'pool.tokenId'),
            );
            if (typeof pool.atomTier !== 'bigint') {
                return 'pool.atomTier: expected bigint';
            }
            if (pool.atomTier <= 0n) {
                return 'pool.atomTier must be > 0';
            }
            if (pool.atomTier > ALP_MAX_ATOMS) {
                return `pool.atomTier must be <= ${ALP_MAX_ATOMS}`;
            }
            const tiers = this.opts.atomTiers ?? [];
            if (tiers.length > 0 && !tiers.includes(pool.atomTier)) {
                return `pool.atomTier ${pool.atomTier} is not offered`;
            }
            parsed.push({ tokenId, atomTier: pool.atomTier });
        }
        session.joined = [];
        for (const { tokenId, atomTier } of parsed) {
            this.matcher.register({ playerId, tokenId, atomTier });
            session.joined.push({ tokenId, atomTier });
        }
        return null;
    }

    /** Drop the blame hold on the active round, then scan ready pools. */
    private releaseBlameRound(round: ActiveRound): void {
        if (this.activeRound === round) {
            this.activeRound = null;
        }
        if (!this.activeRound && !this.closed) {
            this.tryStartReady();
        }
    }

    /** Bound a blame-phase write. A stalled socket is closed. */
    private async sendBounded(
        session: Session,
        field: string,
        payload: Record<string, unknown>,
        timeoutMs: number,
    ): Promise<void> {
        const budget = delay(timeoutMs);
        try {
            await Promise.race([
                this.send(session, field, payload),
                budget.promise.then(() => {
                    session.conn.close();
                    throw new Error('blame send timed out');
                }),
            ]);
        } finally {
            budget.clear();
        }
    }

    /**
     * Send every waiting session the size of the pools it joined. Other
     * pools are left out, so peers cannot grow each other's message.
     */
    private async broadcastPoolStatus(): Promise<void> {
        const inRound = new Set(this.activeRound?.playerIds ?? []);
        await Promise.all(
            [...this.sessions.values()]
                .filter(
                    session =>
                        session.joined.length > 0 &&
                        !inRound.has(session.playerId),
                )
                .map(session =>
                    this.send(session, 'poolstatusupdate', {
                        statuses: session.joined.map(j => ({
                            key: {
                                tokenId: Buffer.from(tokenIdToBytes(j.tokenId)),
                                atomTier: j.atomTier,
                            },
                            status: {
                                players: this.matcher.size(
                                    j.tokenId,
                                    j.atomTier,
                                ),
                                minPlayers:
                                    this.opts.minPlayers ?? DEFAULT_MIN_PLAYERS,
                            },
                        })),
                    }).catch(() => undefined),
                ),
        );
    }

    /**
     * Apply covert sigs once, then broadcast once (shared across sessions).
     */
    private finalizeSigned(round: ActiveRound): Promise<RoundResult> {
        let pending = this.signedBroadcast.get(round);
        if (!pending) {
            pending = round.signed.then(async finalized => {
                if (!finalized.ok || !finalized.rawTx || !this.opts.chronik) {
                    return finalized;
                }
                try {
                    const broadcast = await broadcastFusionTx(
                        this.opts.chronik,
                        finalized.rawTx,
                    );
                    return { ...finalized, txid: broadcast.txid };
                } catch (err) {
                    // Any broadcast failure withholds the signed tx.
                    // Participants must not be given bytes Chronik refused.
                    const message =
                        err instanceof Error ? err.message : String(err);
                    return {
                        ok: false,
                        error: message,
                        components: finalized.components,
                    };
                }
            });
            this.signedBroadcast.set(round, pending);
        }
        return pending;
    }

    private tryStartReady(): void {
        if (this.activeRound || this.closed) {
            return;
        }
        const seen = new Set<string>();
        for (const session of this.sessions.values()) {
            for (const j of session.joined) {
                const key = `${j.tokenId}:${j.atomTier}`;
                if (seen.has(key)) {
                    continue;
                }
                seen.add(key);
                if (!this.matcher.isReady(j.tokenId, j.atomTier)) {
                    continue;
                }
                const ready = this.matcher.takeReady(j.tokenId, j.atomTier);
                // One session, one round: drop leftover JoinPools keys so
                // tryStartReady cannot pick a player who already committed.
                for (const takenId of ready.playerIds) {
                    const taken = this.sessions.get(takenId);
                    if (!taken) {
                        continue;
                    }
                    taken.joined = taken.joined.filter(other => {
                        if (
                            other.tokenId === ready.tokenId &&
                            other.atomTier === ready.atomTier
                        ) {
                            return true;
                        }
                        this.matcher.unregister(
                            takenId,
                            other.tokenId,
                            other.atomTier,
                        );
                        return false;
                    });
                }
                const round = new ActiveRound(
                    ready.tokenId,
                    ready.atomTier,
                    ready.playerIds,
                    this.opts.componentFeerate ?? DEFAULT_FEE_SATS_PER_KB,
                    this.opts.numComponents ?? NUM_COMPONENTS,
                    fusionChain(this.opts.chronik),
                );
                this.activeRound = round;
                let moved = 0;
                for (const component of this.earlyCovert.values()) {
                    if (moved >= this.maxEarlyCovert) {
                        break;
                    }
                    if (round.addCovert(component) === 'ok') {
                        moved += 1;
                    }
                }
                this.earlyCovert.clear();
                void this.beginRound(round).catch(err => {
                    round.fail(
                        err instanceof Error ? err.message : String(err),
                    );
                });
                void round.signed.finally(() => {
                    // Blame keeps this round active until openings are in,
                    // so a new JoinPools cannot take the pool early.
                    if (round.blamePending) {
                        return;
                    }
                    if (this.activeRound === round) {
                        this.activeRound = null;
                    }
                    // Leftover waiters from takeReady can already be ready;
                    // defer so finished sessions can unregister first.
                    if (!this.closed) {
                        setImmediate(() => this.tryStartReady());
                    }
                });
                return;
            }
        }
    }

    private async beginRound(round: ActiveRound): Promise<void> {
        const covertDomain = Buffer.from(
            this.opts.covertDomain ?? this.opts.host ?? '127.0.0.1',
        );
        const serverTime = BigInt(Math.floor(Date.now() / 1000));
        const numComponents = this.opts.numComponents ?? NUM_COMPONENTS;
        round.roundSeckey = randomScalarBytes();
        round.roundPubkey = new Ecc().derivePubkey(round.roundSeckey);
        const sessions = round.playerIds.map(playerId => {
            const session = this.sessions.get(playerId);
            if (!session) {
                throw new Error(`missing session ${playerId}`);
            }
            return session;
        });
        for (const session of sessions) {
            session.resolveRound(round);
        }
        const begin = {
            tokenId: Buffer.from(tokenIdToBytes(round.tokenId)),
            atomTier: round.atomTier,
            covertDomain,
            covertPort: this.covertPort,
            covertSsl: this.tcpSsl,
            serverTime,
        };
        const budget = delay(this.opts.roundTimeoutMs ?? 10_000);
        try {
            await Promise.race([
                Promise.all(
                    sessions.map(async session => {
                        session.blinds = Array.from(
                            { length: numComponents },
                            () => new BlindSigner(),
                        );
                        const start = {
                            roundPubkey: Buffer.from(round.roundPubkey),
                            blindNoncePoints: session.blinds.map(b =>
                                Buffer.from(b.getR()),
                            ),
                            serverTime,
                        };
                        await this.send(session, 'fusionbegin', begin);
                        await this.send(session, 'startround', start);
                    }),
                ),
                budget.promise.then(() => {
                    throw new Error('round start send timed out');
                }),
            ]);
        } catch (err) {
            for (const session of sessions) {
                session.conn.close();
            }
            throw err;
        } finally {
            budget.clear();
        }
    }
}

function tcpListenOptions(
    tls: { cert?: string | Buffer; key?: string | Buffer } | undefined,
): ListenOptions {
    if (tls === undefined) {
        return {};
    }
    if (
        tls.cert === undefined ||
        tls.key === undefined ||
        tls.cert === '' ||
        tls.key === ''
    ) {
        throw new Error('TCP TLS requires both cert and key');
    }
    return { ssl: true, cert: tls.cert, key: tls.key };
}

function fusionChain(
    chronik: FusionIndexer | undefined,
): FusionChain | undefined {
    if (
        chronik !== undefined &&
        'tx' in chronik &&
        typeof (chronik as FusionChain).tx === 'function'
    ) {
        return chronik as FusionChain;
    }
    return undefined;
}

/** Default {@link FusionCoordinatorOptions.maxSessions}. */
export const DEFAULT_MAX_SESSIONS = 256;

function positiveCap(name: string, value: number): number {
    if (!Number.isSafeInteger(value) || value < 1) {
        throw new Error(`${name} must be a positive integer`);
    }
    return value;
}

function rearmSession(session: Session): void {
    let resolveRound: (round: ActiveRound) => void = () => undefined;
    session.roundAssigned = new Promise(resolve => {
        resolveRound = resolve;
    });
    session.resolveRound = resolveRound;
    session.blinds = [];
}

function delay(ms: number): { promise: Promise<void>; clear: () => void } {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const promise = new Promise<void>(resolve => {
        timer = setTimeout(resolve, ms);
    });
    return {
        promise,
        clear: () => {
            if (timer === undefined) {
                return;
            }
            clearTimeout(timer);
            timer = undefined;
        },
    };
}
