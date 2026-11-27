// Copyright (c) 2026 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

/**
 * Coordinator process config from environment (see `env.sample`).
 */
import { BlockList, isIPv4, isIPv6 } from 'node:net';

import {
    DEFAULT_CONTROL_PORT,
    DEFAULT_COVERT_PORT,
    DEFAULT_MIN_PLAYERS,
} from '../protocol/constants.js';
import {
    parseCsv,
    parseMinPlayers,
    parseTierAtoms,
    parseUint,
} from './parse.js';

/** Printed for `--help` and missing/invalid env. */
export const COORDINATOR_ENV_USAGE = `Usage: pnpm start:coordinator

Config via .env (copy env.sample). Required:
  CHRONIK_URLS          Comma-separated Chronik HTTP(S) URLs

Optional:
  HOST                  Bind address (default 127.0.0.1)
  COVERT_DOMAIN         Advertised covert host (default: HOST).
                        Required when HOST is a wildcard (0.0.0.0 / ::).
  CONTROL_PORT          Control TCP port (default ${DEFAULT_CONTROL_PORT})
  COVERT_PORT           Covert TCP port (default ${DEFAULT_COVERT_PORT})
  MIN_PLAYERS           Players to start a round (default ${DEFAULT_MIN_PLAYERS})
  ATOM_TIERS            Comma-separated pool tiers offered (atoms per fused
                        output). Unset accepts any tier > 0.
  MAX_SESSIONS          Live control sessions before new ones are refused
                        (default 256).
  MAX_COVERT_CONNECTIONS
                        Live covert sockets before new ones are dropped
                        (default 4 x 23 components x MIN_PLAYERS).
  TLS_CERT              PEM cert path for TCP control and covert.
                        Requires TLS_KEY. Unset keeps those listeners plain.
  TLS_KEY               PEM key path. Requires TLS_CERT.
  WSS_PORT              WebSocket gateway port (unset = no WebSocket).
                        Paths /control and /covert.
  WSS_CERT              PEM cert path. Requires WSS_PORT and WSS_KEY.
  WSS_KEY               PEM key path. Requires WSS_PORT and WSS_CERT.
`;

/** Parse / start failure. `exitCode` 0 is `--help`. */
export class CoordinatorConfigError extends Error {
    readonly exitCode: number;

    constructor(message: string, exitCode = 1) {
        super(message);
        this.name = 'CoordinatorConfigError';
        this.exitCode = exitCode;
    }
}

/** Validated coordinator process config. */
export interface CoordinatorConfig {
    chronikUrls: string[];
    host: string;
    /** Host clients dial for covert (must not be a wildcard). */
    covertDomain: string;
    controlPort: number;
    covertPort: number;
    minPlayers: number;
    /** Tiers advertised in ServerHello and accepted on JoinPools. Empty: any > 0. */
    atomTiers: bigint[];
    /** Session cap; unset uses the coordinator default. */
    maxSessions?: number;
    /** Covert socket cap; unset uses the coordinator default. */
    maxCovertConnections?: number;
    /**
     * WebSocket gateway port. Unset keeps the process TCP-only.
     * `wssCert` and `wssKey` are PEM paths; both or neither.
     */
    wssPort?: number;
    wssCert?: string;
    wssKey?: string;
    /** PEM paths for TCP listener TLS. Both or neither. */
    tlsCert?: string;
    tlsKey?: string;
}

/** Unspecified bind addresses (IPv4 + IPv6 any), via Node `net.BlockList`. */
const UNSPECIFIED_BIND = new BlockList();
UNSPECIFIED_BIND.addAddress('0.0.0.0', 'ipv4');
UNSPECIFIED_BIND.addAddress('::', 'ipv6');

/**
 * True when `host` is an all-interfaces bind that clients must not dial.
 * Uses {@link isIPv4} / {@link isIPv6} + {@link BlockList}.
 *
 * @param host - Bind or advertised hostname / IP
 */
export function isWildcardBind(host: string): boolean {
    const h =
        host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
    if (isIPv4(h)) {
        return UNSPECIFIED_BIND.check(h, 'ipv4');
    }
    if (isIPv6(h)) {
        return UNSPECIFIED_BIND.check(h, 'ipv6');
    }
    return false;
}

/**
 * Parse coordinator config from `process.env` (or a test double).
 * `--help` / `-h` in `argv` throws with {@link CoordinatorConfigError}
 * `exitCode` 0.
 *
 * @param env - Environment map
 * @param argv - `process.argv.slice(2)` (only `--help` / `-h` recognized)
 */
export function parseCoordinatorEnv(
    env: NodeJS.Dict<string> = process.env,
    argv: string[] = [],
): CoordinatorConfig {
    const args = argv[0] === '--' ? argv.slice(1) : argv;
    if (args.includes('--help') || args.includes('-h')) {
        throw new CoordinatorConfigError(COORDINATOR_ENV_USAGE, 0);
    }
    if (args.length > 0) {
        throw new CoordinatorConfigError(
            `Unexpected argument(s): ${args.join(' ')}\n\n${COORDINATOR_ENV_USAGE}`,
        );
    }

    const chronikUrls = parseCsv(env.CHRONIK_URLS);
    if (chronikUrls.length === 0) {
        throw new CoordinatorConfigError(
            `CHRONIK_URLS is required\n\n${COORDINATOR_ENV_USAGE}`,
        );
    }
    for (const url of chronikUrls) {
        if (url.endsWith('/')) {
            throw new CoordinatorConfigError(
                `CHRONIK_URLS entry cannot end with '/', got: ${url}`,
            );
        }
        if (!url.startsWith('https://') && !url.startsWith('http://')) {
            throw new CoordinatorConfigError(
                `CHRONIK_URLS entry must start with 'https://' or 'http://', got: ${url}`,
            );
        }
    }

    const host = (env.HOST ?? '127.0.0.1').trim();
    if (host.length === 0) {
        throw new CoordinatorConfigError('HOST must be non-empty');
    }

    const covertDomainRaw = env.COVERT_DOMAIN?.trim();
    let covertDomain: string;
    if (covertDomainRaw === undefined || covertDomainRaw.length === 0) {
        if (env.COVERT_DOMAIN !== undefined) {
            throw new CoordinatorConfigError('COVERT_DOMAIN must be non-empty');
        }
        if (isWildcardBind(host)) {
            throw new CoordinatorConfigError(
                `HOST ${host} is not reachable by clients; ` +
                    `set COVERT_DOMAIN to a hostname or IP\n\n${COORDINATOR_ENV_USAGE}`,
            );
        }
        covertDomain = host;
    } else {
        if (isWildcardBind(covertDomainRaw)) {
            throw new CoordinatorConfigError(
                `COVERT_DOMAIN must be a reachable host, not ${covertDomainRaw}`,
            );
        }
        covertDomain = covertDomainRaw;
    }

    return {
        chronikUrls,
        host,
        covertDomain,
        controlPort: parsePort(
            'CONTROL_PORT',
            env.CONTROL_PORT,
            DEFAULT_CONTROL_PORT,
        ),
        covertPort: parsePort(
            'COVERT_PORT',
            env.COVERT_PORT,
            DEFAULT_COVERT_PORT,
        ),
        minPlayers: parseMinPlayers(env.MIN_PLAYERS, fail),
        atomTiers: parseAtomTiers(env.ATOM_TIERS),
        ...optionalCap('maxSessions', 'MAX_SESSIONS', env.MAX_SESSIONS),
        ...optionalCap(
            'maxCovertConnections',
            'MAX_COVERT_CONNECTIONS',
            env.MAX_COVERT_CONNECTIONS,
        ),
        ...parseTcpTls(env),
        ...parseWss(env),
    };
}

function parseTcpTls(
    env: NodeJS.Dict<string>,
): Pick<CoordinatorConfig, 'tlsCert' | 'tlsKey'> {
    const cert = optionalPath('TLS_CERT', env.TLS_CERT);
    const key = optionalPath('TLS_KEY', env.TLS_KEY);
    if ((cert === undefined) !== (key === undefined)) {
        throw new CoordinatorConfigError(
            'TLS_CERT and TLS_KEY must both be set',
        );
    }
    if (cert === undefined || key === undefined) {
        return {};
    }
    return { tlsCert: cert, tlsKey: key };
}

function parseWss(
    env: NodeJS.Dict<string>,
): Pick<CoordinatorConfig, 'wssPort' | 'wssCert' | 'wssKey'> {
    const cert = optionalPath('WSS_CERT', env.WSS_CERT);
    const key = optionalPath('WSS_KEY', env.WSS_KEY);
    const portRaw = env.WSS_PORT;
    const portUnset = portRaw === undefined || portRaw.trim() === '';
    if (portUnset) {
        if (cert !== undefined || key !== undefined) {
            throw new CoordinatorConfigError(
                `WSS_CERT and WSS_KEY require WSS_PORT\n\n${COORDINATOR_ENV_USAGE}`,
            );
        }
        return {};
    }
    if ((cert === undefined) !== (key === undefined)) {
        throw new CoordinatorConfigError(
            'WSS_CERT and WSS_KEY must both be set for TLS',
        );
    }
    const parsed: Pick<CoordinatorConfig, 'wssPort' | 'wssCert' | 'wssKey'> = {
        wssPort: parsePort('WSS_PORT', portRaw, 0),
    };
    if (cert !== undefined && key !== undefined) {
        parsed.wssCert = cert;
        parsed.wssKey = key;
    }
    return parsed;
}

function optionalPath(
    name: string,
    raw: string | undefined,
): string | undefined {
    if (raw === undefined) {
        return undefined;
    }
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
        throw new CoordinatorConfigError(`${name} must be non-empty`);
    }
    return trimmed;
}

function fail(message: string): never {
    throw new CoordinatorConfigError(message);
}

function parsePort(
    name: string,
    raw: string | undefined,
    defaultPort: number,
): number {
    if (raw === undefined || raw.trim() === '') {
        return defaultPort;
    }
    const n = parseUint(name, raw.trim(), fail);
    if (n > 65535) {
        throw new CoordinatorConfigError(`${name} must be 0-65535, got ${raw}`);
    }
    return n;
}

function optionalCap<K extends 'maxSessions' | 'maxCovertConnections'>(
    key: K,
    name: string,
    raw: string | undefined,
): Partial<Record<K, number>> {
    if (raw === undefined || raw.trim() === '') {
        return {};
    }
    const n = parseUint(name, raw.trim(), fail);
    if (n < 1) {
        throw new CoordinatorConfigError(
            `${name} must be a positive integer, got ${raw}`,
        );
    }
    return { [key]: n } as Partial<Record<K, number>>;
}

function parseAtomTiers(raw: string | undefined): bigint[] {
    const tiers: bigint[] = [];
    for (const part of parseCsv(raw)) {
        const tier = parseTierAtoms('ATOM_TIERS entry', part, fail);
        if (!tiers.includes(tier)) {
            tiers.push(tier);
        }
    }
    return tiers.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}
