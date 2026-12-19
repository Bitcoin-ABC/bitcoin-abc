// Copyright (c) 2026 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

//! Block miner names from the shared `data/miners.json` file.
//!
//! Herald loads the same file. Match order is: first coinbase output
//! script (entries that list one), then the last `coinbaseHexFragment`
//! in file order, then the `parseMinedBy` text (ViaBTC, CK Pool, and
//! Lotus pool). Otherwise `unknown`, or `unknown, ...` plus the last
//! four characters of the highest-amount output that is not the IFP
//! script.

use std::sync::OnceLock;

use serde::Deserialize;

use crate::blockchain::{destination_from_script, Destination};

/// One coinbase output. `script` is the raw scriptPubKey.
pub struct CoinbaseOutput<'a> {
    pub script: &'a [u8],
    pub sats: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MinerDataFile {
    version: u32,
    miners: Vec<MinerRecord>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MinerRecord {
    output_script: Option<String>,
    miner: String,
    coinbase_hex_fragment: Option<String>,
    #[serde(default)]
    parse_mined_by: bool,
}

const MINERS_JSON: &str = include_str!("../../../../data/miners.json");

/// Miner-fund output. Matches herald's `IFP_OUTPUTSCRIPT`.
const IFP_OUTPUT_SCRIPT: &str =
    "a914d37c4c809fe9840e7bfa77b86bd47163f6fb6c6087";

fn miner_data() -> &'static MinerDataFile {
    static DATA: OnceLock<MinerDataFile> = OnceLock::new();
    DATA.get_or_init(|| {
        let data: MinerDataFile =
            serde_json::from_str(MINERS_JSON).expect("parse data/miners.json");
        assert_eq!(
            data.version, 1,
            "data/miners.json version must be 1, found {}",
            data.version
        );
        data
    })
}

/// Herald's `getMinerFromCoinbaseTx`, including the unknown-address fallback.
pub fn identify_miner(
    coinbase: &[u8],
    outputs: &[CoinbaseOutput<'_>],
) -> String {
    let miners = &miner_data().miners;
    if let Some(miner) = miner_from_outputs(miners, outputs) {
        return refine_mined_by(miner, coinbase);
    }
    let coinbase_hex = hex::encode(coinbase);
    let mut matched: Option<&MinerRecord> = None;
    for miner in miners {
        if let Some(fragment) = &miner.coinbase_hex_fragment {
            if coinbase_hex.contains(fragment) {
                matched = Some(miner);
            }
        }
    }
    if let Some(miner) = matched {
        return refine_mined_by(miner, coinbase);
    }
    unknown_miner(outputs)
}

fn miner_from_outputs<'a>(
    miners: &'a [MinerRecord],
    outputs: &[CoinbaseOutput<'_>],
) -> Option<&'a MinerRecord> {
    for output in outputs {
        let script_hex = hex::encode(output.script);
        if let Some(miner) = miners.iter().find(|miner| {
            miner.output_script.as_deref() == Some(script_hex.as_str())
        }) {
            return Some(miner);
        }
    }
    None
}

/// ViaBTC, CK Pool, and Lotus pool append the text that follows their tag.
/// IceBerg and iceberg are returned on their own, as herald does.
fn refine_mined_by(miner: &MinerRecord, coinbase: &[u8]) -> String {
    if !miner.parse_mined_by {
        return miner.miner.clone();
    }
    let Some(fragment) = &miner.coinbase_hex_fragment else {
        return miner.miner.clone();
    };
    let info = mined_by_ascii(&hex::encode(coinbase), fragment);
    if info == "mined by IceBerg" {
        return "IceBerg".to_string();
    }
    if info == "mined by iceberg" {
        return "iceberg".to_string();
    }
    if info.is_empty() {
        return miner.miner.clone();
    }
    format!("{}, {}", miner.miner, info)
}

/// The ASCII between the `/` that follows the pool tag and the next `/`.
fn mined_by_ascii(coinbase_hex: &str, fragment_hex: &str) -> String {
    let parts: Vec<&str> = coinbase_hex.split("2f").collect();
    for (index, part) in parts.iter().enumerate() {
        if !part.contains(fragment_hex) {
            continue;
        }
        let Some(info_hex) = parts.get(index + 1) else {
            break;
        };
        return hex_to_ascii(info_hex);
    }
    String::new()
}

fn hex_to_ascii(info_hex: &str) -> String {
    let mut hex_digits: String = info_hex
        .chars()
        .filter(|ch| ch.is_ascii_hexdigit())
        .collect();
    if hex_digits.len() % 2 == 1 {
        hex_digits.pop();
    }
    let Ok(bytes) = hex::decode(&hex_digits) else {
        return String::new();
    };
    // Node's Buffer.toString('ascii') keeps the low 7 bits.
    bytes.iter().map(|byte| char::from(byte & 0x7f)).collect()
}

fn unknown_miner(outputs: &[CoinbaseOutput<'_>]) -> String {
    let Some(script) = miner_output_script(outputs) else {
        return "unknown".to_string();
    };
    let Destination::Address(address) =
        destination_from_script("ecash", script)
    else {
        return "unknown".to_string();
    };
    let cash_addr = address.as_str();
    if cash_addr.len() < 4 {
        return "unknown".to_string();
    }
    format!("unknown, ...{}", &cash_addr[cash_addr.len() - 4..])
}

/// Herald's `getMinerOutputScript`: skip the IFP output and take the
/// highest-amount script that remains. Equal amounts keep the first.
fn miner_output_script<'a>(
    outputs: &'a [CoinbaseOutput<'a>],
) -> Option<&'a [u8]> {
    let mut best: Option<&CoinbaseOutput<'a>> = None;
    for output in outputs {
        if hex::encode(output.script) == IFP_OUTPUT_SCRIPT {
            continue;
        }
        if let Some(current) = best {
            if output.sats <= current.sats {
                continue;
            }
        }
        best = Some(output);
    }
    best.map(|output| output.script)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn one_output(script: &[u8], sats: i64) -> CoinbaseOutput<'_> {
        CoinbaseOutput { script, sats }
    }

    #[test]
    fn each_output_script_matches_its_miner() {
        let data = miner_data();
        assert!(data.miners.len() > 40);
        for miner in &data.miners {
            let Some(output_script) = &miner.output_script else {
                continue;
            };
            let script = hex::decode(output_script).unwrap();
            let outputs = [one_output(&script, 1)];
            assert_eq!(
                identify_miner(&[0x00], &outputs),
                miner.miner,
                "{}",
                miner.miner
            );
        }
    }

    #[test]
    fn each_fragment_matches_with_garbage_around_it() {
        let data = miner_data();
        let unknown =
            hex::decode("76a914000000000000000000000000000000000000000088ac")
                .unwrap();
        let outputs = [one_output(&unknown, 1)];
        for miner in &data.miners {
            let Some(fragment_hex) = &miner.coinbase_hex_fragment else {
                continue;
            };
            let fragment = hex::decode(fragment_hex).unwrap();
            let mut coinbase = b"garbage-prefix".to_vec();
            coinbase.extend_from_slice(&fragment);
            coinbase.extend_from_slice(b"garbage-suffix");
            assert_eq!(
                identify_miner(&coinbase, &outputs),
                miner.miner,
                "{}",
                miner.miner
            );
        }
    }

    #[test]
    fn unknown_miner_skips_ifp_and_takes_the_highest_output() {
        let ifp = hex::decode(IFP_OUTPUT_SCRIPT).unwrap();
        let small =
            hex::decode("76a914000000000000000000000000000000000000000088ac")
                .unwrap();
        let large =
            hex::decode("76a914ce8c8cf69a922a607e8e03e27ec014fbc24882e088ac")
                .unwrap();
        let outputs = [
            one_output(&ifp, 5_000),
            one_output(&small, 100),
            one_output(&large, 400),
        ];
        assert_eq!(
            identify_miner(b"no-pool-tag", &outputs),
            "unknown, ...863u"
        );
    }

    #[test]
    fn a_non_address_output_is_unknown() {
        // OP_RETURN is not a payout address.
        let script = hex::decode("6a").unwrap();
        let outputs = [one_output(&script, 1)];
        assert_eq!(identify_miner(b"", &outputs), "unknown");
    }

    #[test]
    fn viabtc_script_beats_a_doctor_miner_tag() {
        let script =
            hex::decode("76a914f1c075a01882ae0972f95d3a4177c86c852b7d9188ac")
                .unwrap();
        let outputs = [CoinbaseOutput {
            script: &script,
            sats: 100_000_000,
        }];
        assert_eq!(identify_miner(b"DoctorMiner", &outputs), "ViaBTC");
    }

    #[test]
    fn ck_pool_mined_by_keeps_the_pool_name() {
        let coinbase = b"\x03\xf2\n\r\x00\x04\xfa\xe1\
            \xa1f\x04Z\x8c\xe5\x02\x0c,^\x9ffX\xe1o>\x86\xee^\x00\nckpool\
            \x16/mined by TinyChipHub/";
        assert_eq!(
            identify_miner(coinbase, &[]),
            "CK Pool, mined by TinyChipHub"
        );
    }

    #[test]
    fn ck_pool_iceberg_names_stand_alone() {
        assert_eq!(identify_miner(b"ckpool/mined by IceBerg/", &[]), "IceBerg");
        assert_eq!(identify_miner(b"ckpool/mined by iceberg/", &[]), "iceberg");
    }

    #[test]
    fn ascii_decode_masks_the_high_bit() {
        // 0xe1 is 'a' once the high bit is cleared, matching herald.
        assert_eq!(hex_to_ascii("e1"), "a");
    }

    #[test]
    fn viabtc_mined_by_uses_a_comma() {
        let coinbase = b"\x03\x95\x01\r\x1c/ViaBTC\
            /Mined by zuberjawan/\x10\xbf\xde\xb8\x0bV\xe4=\xed\xd0\x03PN\
            \xa2\xaa\x0f\x00";
        assert_eq!(
            identify_miner(coinbase, &[]),
            "ViaBTC, Mined by zuberjawan"
        );
    }

    #[test]
    fn lotus_pool_matches_by_coinbase_tag_only() {
        let unknown =
            hex::decode("76a914000000000000000000000000000000000000000088ac")
                .unwrap();
        let outputs = [one_output(&unknown, 1)];
        assert_eq!(identify_miner(b"/Lotus pool/", &outputs), "Lotus pool");
    }

    #[test]
    fn lotus_pool_parse_mined_by_from_block_980456() {
        // Coinbase from block 980456: /Lotus pool/mined by nh3/
        let coinbase = hex::decode(concat!(
            "03e8f50efabe6d6d026d131abb025a50078560c342d3145f561d",
            "5185f72bed88883ba7005ca40287010000000000000000000009",
            "c3002612192f4c6f74757320706f6f6c2f6d696e656420627920",
            "6e68332f",
        ))
        .unwrap();
        let payout =
            hex::decode("76a914d91486c7309fb2a3b6f53187545784e59507265088ac")
                .unwrap();
        let outputs = [one_output(&payout, 1)];
        assert_eq!(
            identify_miner(&coinbase, &outputs),
            "Lotus pool, mined by nh3"
        );
    }

    #[test]
    fn lotus_payout_without_the_tag_stays_unknown() {
        let payout =
            hex::decode("76a914d91486c7309fb2a3b6f53187545784e59507265088ac")
                .unwrap();
        let outputs = [one_output(&payout, 1)];
        assert_eq!(
            identify_miner(b"no-pool-tag", &outputs),
            "unknown, ...ma9l"
        );
    }
}
