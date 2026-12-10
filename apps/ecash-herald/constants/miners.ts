// Copyright (c) 2023 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

/**
 * miners.js
 * Constants related to parsing for known miners of ecash blocks
 *
 * Store as a map keyed by outputScript
 */
export interface MinerInfo {
    miner: string;
    coinbaseHexFragment?: string;
    parseableCoinbase?: boolean; // Note: Added optional property since it's not present in all entries
}

export interface Miners {
    dataType: 'Map';
    value: Array<[string, MinerInfo]>;
}

export type KnownMiners = Map<string, MinerInfo>;

const miners: Miners = {
    dataType: 'Map',
    value: [
        [
            '76a914f1c075a01882ae0972f95d3a4177c86c852b7d9188ac',
            {
                miner: 'ViaBTC',
                coinbaseHexFragment: '566961425443',
                parseableCoinbase: true,
            },
        ],
        [
            '76a914a24e2b67689c3753983d3b408bc7690d31b1b74d88ac',
            {
                miner: 'Mining-Dutch',
                coinbaseHexFragment: '4d696e696e672d4475746368',
            },
        ],
        [
            '76a9141c2a7324dc6b7a2fd5d1e385f49f98bbef0e318b88ac',
            {
                miner: 'Hathor-MM',
                // Alt receiving addr for Hathor-MM
                coinbaseHexFragment: '48617468', // Hath
            },
        ],
        [
            '76a9141b1bbcb888b4440a573427f526cb221f657318cf88ac',
            {
                miner: 'Zulu Pool',
                coinbaseHexFragment: '5a554c55506f6f4c',
            },
        ],
        [
            '76a914c857e19f313157ead29b6fa0fa9c772a9ec6c06888ac',
            {
                miner: 'CK Pool',
                coinbaseHexFragment: '636b706f6f6c',
            },
        ],
        [
            '76a91497b4ae75a3bfab8bf10ef17e133efe34a4a13df788ac',
            {
                miner: 'zpool',
                coinbaseHexFragment: '7a706f6f6c2e6361',
            },
        ],
        [
            '76a914b89b7be97f768291ed94c0409e8dfdbbdeb32ed088ac',
            {
                miner: 'Molepool',
                coinbaseHexFragment: '6d6f6c65706f6f6c2e636f6d', // ascii molepool.com
            },
        ],
        [
            '76a914637e48a57a3f3d6184f3aaf68b9e2a77400f372c88ac',
            {
                miner: 'CoinMinerz.com',
                coinbaseHexFragment: '436f696e4d696e65727a2e636f6d', // ascii CoinMinerz.com
            },
        ],
        [
            '76a914b70bd84221a2c3f23b9aff76f453edb8d1c6ae0788ac',
            {
                miner: 'zergpool.com',
                coinbaseHexFragment: '7a657267706f6f6c2e636f6d', // ascii zergpool.com
            },
        ],
        [
            '76a914f4728f398bb962656803346fb4ac45d776041a2e88ac',
            {
                miner: 'solopool.org',
                coinbaseHexFragment: '736f6c6f706f6f6c2e6f7267', // ascii solopool.org
            },
        ],
        [
            '41047fa64f6874fb7213776b24c40bc915451b57ef7f17ad7b982561f99f7cdc7010d141b856a092ee169c5405323895e1962c6b0d7c101120d360164c9e4b3997bdac',
            {
                miner: 'p2p-spb',
                coinbaseHexFragment: '7370622e78797a', // ascii spb.xyz
            },
        ],
        [
            '76a91478b7743efa732c16c1b956f19fd5ec623e71981388ac',
            {
                miner: 'Cminors-Pools',
                coinbaseHexFragment: '436d696e6f72732d506f6f6c73', // ascii Cminors-Pools
            },
        ],
        [
            '76a914c5c9fb1bef0c5c6a0df37a4bf41e186b6980c43b88ac',
            {
                miner: 'AnandrajSingh Pool',
                coinbaseHexFragment: '416e616e6472616a53696e676820506f6f6c', // ascii AnandrajSingh Pool
            },
        ],
        [
            '76a91402a7c7b4fdc5047d8789da27ac6c1a659b3edce588ac',
            {
                miner: 'nodeStratum',
                coinbaseHexFragment: '6e6f64655374726174756d', // ascii nodeStratum
            },
        ],
        [
            '76a9148a60441e461b776d0ede8ec941e7d2aaa4f25a5d88ac',
            {
                miner: 'westpool',
                coinbaseHexFragment: '77657374706f6f6c', // ascii westpool
            },
        ],
        [
            '76a914e2abcdbaa56d6258a483980408a4ecad5d686de288ac',
            {
                miner: 'eastpool',
                coinbaseHexFragment: '65617374706f6f6c', // ascii eastpool
            },
        ],
        [
            // NB this seems to be the consistent output (smaller); probably pays the pool itself
            '76a9146657bcc784bfa56301962567c62feda9d1eb37ba88ac',
            {
                miner: 'solo.minemine.online',
                coinbaseHexFragment: '736f6c6f2e6d696e656d696e652e6f6e6c696e65', // ascii solo.minemine.online
            },
        ],
        [
            // NB this seems to be the consistent output (smaller); probably pays the pool itself
            '76a9147e10ebf54a4f7425b124d7faf9c4ef1916c1563b88ac',
            {
                miner: 'pool.minemine.online',
                coinbaseHexFragment: '706f6f6c2e6d696e656d696e652e6f6e6c696e65', // ascii pool.minemine.online
            },
        ],
        [
            '76a9149f9528b4e5b68220dbb1324cf65880066ad3b91488ac',
            {
                miner: 'Kryptex',
                coinbaseHexFragment: '706f6f6c2e6b7279707465782e636f6d', // ascii pool.kryptex.com
            },
        ],
        [
            '76a9147c4b31ab24ebafdb7b1770ac08b51ac77fc3839388ac',
            {
                miner: '90 01 Pte Ltd',
                coinbaseHexFragment: '393020303120507465204c7464', // "90 01 Pte Ltd" ASCII
            },
        ],
        [
            '76a9147b5e3b3c03c577cabc88275af797b15637b0fdcd88ac',
            {
                miner: 'Node Miner',
                coinbaseHexFragment: '6e6f64652f', // "node/" ASCII
            },
        ],
        [
            '76a91467e5fd9e06f01bc40627ad0bdbb5a014c743a81788ac',
            {
                miner: 'LSoftware DMCC',
                coinbaseHexFragment: '4c536f66747761726520444d434320', // "LSoftware DMCC " ASCII
            },
        ],
        [
            '76a914a1a16b0c06361696165c638b12e2f5cf714bc18f88ac',
            {
                miner: 'hash-hut.net',
                coinbaseHexFragment: '686173682d6875742e6e6574', // "hash-hut.net " ASCII
            },
        ],
        [
            '76a914b5c116444e75989be5cd2acb22e1abaad61ca8f088ac',
            {
                miner: 'OneClickMiner.com',
                coinbaseHexFragment: '4f6e65436c69636b4d696e65722e636f6d', // "OneClickMiner.com" ASCII
            },
        ],
        [
            '76a914ae579f5c9fcfeeef77adf62ba153d8e72fdccb4388ac',
            {
                miner: 'koinium.com',
                coinbaseHexFragment: '6b6f696e69756d2e636f6d', // "koinium.com" ASCII
            },
        ],
        [
            '76a9144b083dd037dd4af6ef80a9b69c7747a1baf533be88ac',
            {
                miner: 'btccore.tech',
                coinbaseHexFragment: '627463636f72652e74656368', // "btccore.tech" ASCII
            },
        ],
        [
            '76a914bb9571dc3b28f96d03bf36e438b260ae9871d85188ac',
            {
                miner: 'Jackpool',
                // Jackpool only include "pool" in ASCII which is not unique
            },
        ],
        [
            '76a914c485fb0e21b57b691877102977a7d5a56a882d6888ac',
            {
                miner: 'Himpool',
                coinbaseHexFragment: '48696d706f6f6c', // "Himpool" ASCII
            },
        ],
        [
            '76a914bec72f3da4164c9bdf964916f7e78cad5b279a2a88ac',
            {
                miner: 'hitablock.com',
                coinbaseHexFragment: '68697461626c6f636b2e636f6d', // "hitablock.com" ASCII
            },
        ],
        [
            '76a914cdf7359f087a578ad33853520af27e4c904f867288ac',
            {
                miner: 'SoloFury',
                coinbaseHexFragment: '536f6c6f46757279', // "SoloFury" ASCII
            },
        ],
        [
            '76a9145cc7b972a15ae485f84e14e0e33e4759b0d112d988ac',
            {
                miner: 'HashedMax',
                coinbaseHexFragment: '4861736865644d6178', // "HashedMax" ASCII
            },
        ],
        [
            '76a91451a25ab5d664a76b1f5c7033f8fe0dc1a7b59e6288ac',
            {
                miner: 'AlphaSoloPool.com',
                coinbaseHexFragment: '416c706861536f6c6f506f6f6c2e636f6d', // ascii AlphaSoloPool.com
            },
        ],
        [
            // NB payout script changes every block; identify via coinbase only
            '76a9145d9f5be157f66eec68b98e30a9cdc53f6b04112488ac',
            {
                miner: 'mkpool.com',
                coinbaseHexFragment: '6d6b706f6f6c2e636f6d', // ascii mkpool.com
            },
        ],
        [
            '76a914dd65146cdecf824fdc300f9bf89fb56367d0d3d088ac',
            {
                miner: 'minepoolis.com',
                coinbaseHexFragment: '6d696e65706f6f6c69732e636f6d', // ascii minepoolis.com
            },
        ],
        [
            '76a9142f6e5f71dcabaa4a0d5f00c8216b60dc2a500a1d88ac',
            {
                miner: 'BlockForge',
                coinbaseHexFragment: '426c6f636b466f726765', // ascii BlockForge
            },
        ],
        [
            '76a91425f2cb1e370c350110297c3db60df16400e37d3a88ac',
            {
                miner: 'SoloHash.co.uk',
                coinbaseHexFragment: '536f6c6f486173682e636f2e756b', // ascii SoloHash.co.uk
            },
        ],
        [
            '76a9143d8308e9b871c3f13ec337adeedb0ec0d07f2f2f88ac',
            {
                miner: 'White Walker',
                coinbaseHexFragment: '57686974652057616c6b6572', // ascii White Walker
            },
        ],
        [
            '76a91459dda57000ebec43d710b631cf8ced61693ddae088ac',
            {
                miner: 'MinersMe',
                coinbaseHexFragment: '4d696e6572734d65', // ascii MinersMe
            },
        ],
        [
            '76a914d062aedf445ec7ceacd954016fd1dd956fa1d88088ac',
            {
                miner: 'KrakenM',
                coinbaseHexFragment: '2f4b72616b656e4d2f5845432f', // ascii /KrakenM/XEC/
            },
        ],
        [
            // Solo finder address rotates. This output is the stable 1.5% fee.
            '76a914ff1e6caea9c00203d8961db5beaab4dff5849dff88ac',
            {
                miner: 'kardanpool.com',
                coinbaseHexFragment: '4d696e696e67636f7265', // ascii Miningcore
            },
        ],
        [
            // Solo finder address rotates. This 0-sat output is stable.
            '76a914e8bd8b2d799bdbc968ad50a2b94edbabe8823eba88ac',
            {
                miner: 'fenixpool.com',
                coinbaseHexFragment: '66656e6978706f6f6c2e636f6d', // ascii fenixpool.com
            },
        ],
        [
            '76a914011aab41f19aef06b7ba85f0a412d324f33027fa88ac',
            {
                miner: 'HashRoute',
                coinbaseHexFragment: '2f48617368526f7574652f', // ascii /HashRoute/
            },
        ],
        [
            // Stable miner payout (...f6hx). Staker output rotates.
            '76a914a6aca941095d67ab33a9cb87b86dd7bd2c3de1e888ac',
            {
                miner: 'SoloPool.ru',
                coinbaseHexFragment: '536f6c6f506f6f6c2e7275', // ascii SoloPool.ru
            },
        ],
        [
            // Stable miner payout (...2amm). Staker output rotates.
            '76a9147eca7de3e149bb959cffa9ed3ff0b75cd6f1a9d388ac',
            {
                miner: 'MINERS Pools',
                coinbaseHexFragment: '2f4d494e45525320506f6f6c732f', // ascii /MINERS Pools/
            },
        ],
        [
            // Miner payout on 977108 (...0tte).
            '76a9141e9c20c866898cfa204b036aea71dff3f28f59ab88ac',
            {
                miner: 'HASH IT',
                coinbaseHexFragment: '2f484153482049542f', // ascii /HASH IT/
            },
        ],
        [
            '76a91416301e1cedda1967d748fb2f15cd3fc9411b904488ac',
            {
                miner: 'DoctorMiner',
                coinbaseHexFragment: '446f63746f724d696e6572', // ascii DoctorMiner
            },
        ],
        [
            // Stable pool payout on 978899 (...pkrl).
            '76a9144f88a2554095f78f1508e492adc5fcbf60bcd40088ac',
            {
                miner: 'MergedHash.com',
                coinbaseHexFragment: '2f4d6572676564486173682e636f6d2f', // ascii /MergedHash.com/
            },
        ],
        [
            // Stable pool payout (...r7e86pr).
            '76a914e05df619c0226d2c15081a866aa2b11826f180ad88ac',
            {
                miner: 'BCMonster',
                coinbaseHexFragment: '42434d6f6e73746572', // ascii BCMonster
            },
        ],
        [
            // Stable pool fee output (...zasqw4); the miner payout is a solo miner.
            '76a914133f767effc522c1546d45890f487fc3fbf7a39888ac',
            {
                miner: 'miners.science',
                coinbaseHexFragment: '6d696e6572732e736369656e6365', // ascii miners.science
            },
        ],
        [
            // Stable pool payout (...rnzgt).
            '76a914b6db1612bbec5c424ffa3a25581a1eb09c99aa4388ac',
            {
                miner: 'Miners Haven',
                coinbaseHexFragment: '4d696e65727320486176656e', // ascii Miners Haven
            },
        ],
        [
            // Stable pool fee output (...cme5wuuluq2h5l); the miner payout is a solo miner.
            '76a914d69a511bb122d648317f0632d52fbe27fc6f347788ac',
            {
                miner: 'rodb2008.com',
                coinbaseHexFragment: '726f6462323030382e636f6d', // ascii rodb2008.com
            },
        ],
        [
            // Stable pool fee output (...pygpeq8njc); the miner payout is a solo miner.
            '76a9146359ae4a06c683c4d62c37518dc794eff7f44b0988ac',
            {
                miner: 'TheMule',
                coinbaseHexFragment: '5468654d756c65', // ascii TheMule
            },
        ],
        [
            // Payout of the solo miner using the Umbrel XEC solo app (...ypwhj); the tag identifies the software.
            '76a9140ea3bdb7e9de65264d0668c4f337bb28a1589db588ac',
            {
                miner: 'Umbrel-XEC-Solo',
                coinbaseHexFragment: '556d6272656c2d5845432d536f6c6f', // ascii Umbrel-XEC-Solo
            },
        ],
        [
            // Payout seen on 5 GoSlimStratum blocks (...z4mzqs); the tag identifies the solo-pool software.
            '76a91476bbd82986ff3a715f358457e9eb62e833a7010b88ac',
            {
                miner: 'GoSlimStratum',
                coinbaseHexFragment: '476f536c696d5374726174756d', // ascii GoSlimStratum
            },
        ],
        [
            // Stable pool fee output (...c2); the miner payout is a solo miner.
            '76a914e8af8f1dab449a562361f999b52da8d3899a762988ac',
            {
                miner: 'solopool.site',
                coinbaseHexFragment: '736f6c6f706f6f6c2e73697465', // ascii solopool.site
            },
        ],
    ],
};

export default miners;
