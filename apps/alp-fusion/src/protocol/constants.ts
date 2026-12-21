// Copyright (c) 2026 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

import { fromHex, strToBytes } from 'ecash-lib';

export { CURVE_ORDER } from 'ecash-lib';

/**
 * Protocol constants for alp-fusion.
 *
 * Values marked **Electrum** match Electrum ABC CashFusion
 * (`electrumabc_plugins/fusion/`). Values marked **ALP-only** are unique to
 * this token fusion implementation.
 *
 * Crypto primitives (Pedersen, blind Schnorr, secp256k1 scalars, byte helpers)
 * live in `ecash-lib`.
 */

/** ALP-only: wire / session-hash version tag. Electrum uses `b"alpha13"`. */
export const PROTOCOL_VERSION = strToBytes('alp01');

/**
 * Electrum: Pedersen H for XEC (sats) amounts — exact match of
 * `Protocol.PEDERSEN = PedersenSetup(b"\x02CashFusion gives us fungibility.")`.
 * Leading 0x02 makes this a valid compressed secp256k1 pubkey (nothing-up-my-sleeve).
 */
export const PEDERSEN_H_SATS = strToBytes(
    '\x02CashFusion gives us fungibility.',
);

/**
 * ALP-only: second Pedersen H for token atom amounts. Electrum has no token
 * commitments; domain-separated from `PEDERSEN_H_SATS` so sats and atoms cannot
 * be mixed in a sum check.
 */
export const PEDERSEN_H_TOKEN = strToBytes(
    '\x02ALP Fusion gives us fungibility.',
);

/**
 * Electrum: soft floor for components per player (`fusion.py`
 * `MIN_TX_COMPONENTS = 11`). Servers with `num_components < MIN_TX_COMPONENTS * 1.5`
 * are rejected by the Electrum client.
 */
export const MIN_TX_COMPONENTS = 11;

/** Electrum: hard cap on components per player (`fusion.py` `MAX_COMPONENTS = 40`). */
export const MAX_COMPONENTS = 40;

/**
 * Electrum: default components per player — inputs + outputs + blanks
 * (`server.Params.num_components = 23`).
 */
export const NUM_COMPONENTS = 23;

/**
 * ALP-only: max token outputs per ALP `SEND` (`ecash-lib`
 * `ALP_POLICY_MAX_OUTPUTS`). Irrelevant to XEC CashFusion (no ALP coloring).
 */
export const ALP_MAX_OUTPUTS = 29;

/** ALP amounts are 48-bit, so no output or tier can exceed this. */
export const ALP_MAX_ATOMS = 2n ** 48n - 1n;

/**
 * Default players per round (Electrum CashFusion `Params.min_clients = 8`).
 * Two-player rounds leak the counterparty’s inputs/outputs to each participant;
 * keep `2` only as an explicit test / debug override on `PoolMatcher`.
 */
export const DEFAULT_MIN_PLAYERS = 8;

/**
 * Most players a round can hold. Each adds up to two token outputs (tier
 * output and token change), and an ALP SEND has at most `ALP_MAX_OUTPUTS`.
 */
export const MAX_PLAYERS = Math.floor(ALP_MAX_OUTPUTS / 2);

/**
 * Sats each player adds on top of its fee share. Shares are computed per
 * player from that player's own shape, so the merged tx can differ from the
 * sum by a byte or two (varint and push-size boundaries); the pad covers it.
 */
export const FEE_SHARE_PAD_SATS = 2n;

/**
 * Delays for the continuous fuse loop (Electrum-ABC-style daemon client).
 * Used by `runFuseLoop` / `ContinuousClient`.
 */
export const FUSE_LOOP = {
    /** Pause after a successful round before rejoining. */
    successDelayMs: 5_000,
    /** Pause after a failed round / connection error. */
    failureDelayMs: 15_000,
    /** Pause when there is nothing fuseable (no tokens / no tiers). */
    idleDelayMs: 30_000,
};

/**
 * Electrum CashFusion TCP frame magic (`fusion.py` / protocol framing).
 * Wire: 8 magic bytes + uint32 BE length + payload.
 */
export const FRAME_MAGIC = fromHex('765be8b4e4396dcf');

/**
 * Pools one session may wait in. Keeps its PoolStatusUpdate far below
 * {@link MAX_FRAME_PAYLOAD_BYTES}.
 */
export const MAX_POOLS_PER_SESSION = 32;

/** Reject framed payloads larger than this (DoS guard). */
export const MAX_FRAME_PAYLOAD_BYTES = 200 * 1024;

/**
 * Cap on buffered unread bytes per connection (header + two max frames).
 * Exceeding this closes the socket — simpler than pause/resume backpressure.
 */
export const MAX_RECV_BUFFER_BYTES = 12 + 2 * MAX_FRAME_PAYLOAD_BYTES;

/**
 * TLS handshake deadline for `listen({ ssl: true })` (`tls.Server`
 * `handshakeTimeout`). Plain TCP ignores this — framing starts on accept.
 */
export const HANDSHAKE_TIMEOUT_MS = 30_000;

/**
 * Default control-channel listen port (Electrum CashFusion `8788`).
 */
export const DEFAULT_CONTROL_PORT = 8788;

/**
 * Default covert listener port (Electrum CashFusion uses a second socket;
 * control stays on {@link DEFAULT_CONTROL_PORT}).
 */
export const DEFAULT_COVERT_PORT = 8789;

/** WebSocket path for the framed control channel. */
export const WSS_CONTROL_PATH = '/control';

/** WebSocket path for the framed covert channel. */
export const WSS_COVERT_PATH = '/covert';

/**
 * Electrum `Protocol` covert timescales (`electrumabc_plugins/fusion/protocol.py`)
 * and `TIMEOUT_INACTIVE_CONNECTION` / `TOR_COOLDOWN_TIME` from `covert.py`.
 *
 * Tests override with short windows. Live Tor is not required — SOCKS5 is
 * the isolation hook.
 */
export const COVERT = {
    /** `Protocol.COVERT_CONNECT_TIMEOUT`. */
    connectTimeoutMs: 15_000,
    /** `Protocol.COVERT_CONNECT_WINDOW`. */
    connectWindowMs: 15_000,
    /** `Protocol.COVERT_SUBMIT_TIMEOUT`. */
    submitTimeoutMs: 3_000,
    /** `Protocol.COVERT_SUBMIT_WINDOW`. */
    submitWindowMs: 5_000,
    /** `Protocol.COVERT_CONNECT_SPARES`. */
    connectSpares: 6,
    /** `TIMEOUT_INACTIVE_CONNECTION` — sanity close if a slot idles. */
    timeoutInactiveMs: 120_000,
    /** `TOR_COOLDOWN_TIME` — remember recent SOCKS/Tor connect attempts. */
    torCooldownMs: 660_000,
};

/**
 * ALP-only: longest a client waits for the blame verdict after it opens
 * its salts, whatever `RestartRound.verdict_timeout_ms` the coordinator
 * advertises.
 */
export const MAX_BLAME_VERDICT_MS = 120_000;

/**
 * ALP-only: most a coordinator waits for salt openings after a covert
 * timeout. With {@link MAX_BLAME_SEND_MS} this keeps the advertised verdict
 * time at half of {@link MAX_BLAME_VERDICT_MS}, leaving the rest for the
 * client's network.
 */
export const MAX_BLAME_OPENING_MS = 40_000;

/** ALP-only: most a coordinator spends on one blame-phase write. */
export const MAX_BLAME_SEND_MS = 20_000;

/**
 * ALP-only: longest `ServerHello.round_timeout_ms` can stretch a client's
 * wait after its covert reveals. A caller may set longer timeouts itself.
 */
export const MAX_COVERT_PHASE_MS = 120_000;
