// Copyright (c) 2023 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

/**
 * Known eCash miners.
 *
 * The table lives in data/miners.json so herald and explorer.e.cash read one
 * file. This module is the typed loader. The Map shape is what jsonReviver
 * expects.
 */
import { existsSync, readFileSync } from 'fs';
import { dirname, join } from 'path';

export interface MinerInfo {
    miner: string;
    coinbaseHexFragment?: string;
    /** Split the coinbase hex on 2f and append the following text. */
    parseMinedBy?: boolean;
}

export interface MinerRecord {
    /** Absent when the pool pays each miner to their own address. */
    outputScript?: string;
    miner: string;
    coinbaseHexFragment?: string;
    parseMinedBy?: boolean;
    note?: string;
}

export interface MinerDataFile {
    version: number;
    description?: string;
    miners: MinerRecord[];
}

export interface Miners {
    dataType: 'Map';
    value: Array<[string, MinerInfo]>;
}

export type KnownMiners = Map<string, MinerInfo>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Find data/miners.json by walking up from this file. That works from
 * constants/miners.ts and from dist/constants/miners.js.
 */
const findMinerDataPath = (): string => {
    let dir = __dirname;
    for (let i = 0; i < 8; i += 1) {
        const candidate = join(dir, 'data', 'miners.json');
        if (existsSync(candidate)) {
            return candidate;
        }
        const parent = dirname(dir);
        if (parent === dir) {
            break;
        }
        dir = parent;
    }
    throw new Error('Could not find data/miners.json');
};

/**
 * Load the shared miner table.
 */
export const loadMinerData = (): MinerDataFile => {
    const path = findMinerDataPath();
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (
        !isRecord(parsed) ||
        parsed.version !== 1 ||
        !Array.isArray(parsed.miners)
    ) {
        throw new Error(`Invalid miner data in ${path}`);
    }
    return {
        version: 1,
        description:
            typeof parsed.description === 'string'
                ? parsed.description
                : undefined,
        miners: parsed.miners as MinerRecord[],
    };
};

export const minerData = loadMinerData();

const minerInfo = (entry: MinerRecord): MinerInfo => {
    const info: MinerInfo = { miner: entry.miner };
    if (typeof entry.coinbaseHexFragment === 'string') {
        info.coinbaseHexFragment = entry.coinbaseHexFragment;
    }
    if (entry.parseMinedBy === true) {
        info.parseMinedBy = true;
    }
    return info;
};

/**
 * Map key for a tag-only entry. Real output scripts are hex, so this
 * never matches a coinbase payout. Fragment matching still sees the
 * MinerInfo via Map.forEach.
 */
const tagOnlyMinerKey = (index: number): string => `tag-only:${index}`;

const miners: Miners = {
    dataType: 'Map',
    value: minerData.miners.map((entry, index) => [
        typeof entry.outputScript === 'string'
            ? entry.outputScript
            : tagOnlyMinerKey(index),
        minerInfo(entry),
    ]),
};

export default miners;
