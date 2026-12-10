// Copyright (c) 2025 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

use std::collections::HashMap;

use bitcoinsuite_chronik_client::proto::{
    GenesisInfo, OutPoint, Token, TokenInfo,
};
use bitcoinsuite_core::script::Script;
use chrono::DateTime;
use chrono_humanize::HumanTime;
use humansize::{file_size_opts as options, FileSize};
use maud::{html, PreEscaped};
use num_format::{Locale, ToFormattedString};
use regex::bytes::Regex;

use crate::{blockchain, templating::TokenEntryTemplate};

fn render_integer_with_small_flag(
    int: i128,
    smallify: bool,
) -> askama::Result<String> {
    let string = int.to_formatted_string(&Locale::en);
    let parts = string.split(',').collect::<Vec<_>>();
    let output = html! {
        @for (idx, part) in parts.iter().enumerate() {
            @if idx >= 2 && smallify {
                small.digit-sep[idx < parts.len() - 1] { (part) }
            } @else {
                span.digit-sep[idx < parts.len() - 1] { (part) }
            }
        }
    };

    Ok(output.into_string())
}

pub fn max(value: &i64, maximum: &i64) -> askama::Result<i64> {
    Ok(*value.max(maximum))
}

pub fn unwrap<T>(value: &Option<T>) -> askama::Result<&T> {
    Ok(value.as_ref().unwrap())
}

pub fn check_is_coinbase(outpoint: &OutPoint) -> askama::Result<bool> {
    Ok(outpoint.txid == [0; 32] && outpoint.out_idx == 0xffff_ffff)
}

pub fn cashaddr_from_script<'a>(
    script: &'a [u8],
    prefix: &'a str,
) -> askama::Result<blockchain::Destination> {
    Ok(blockchain::destination_from_script(prefix, script))
}

pub fn get_script(signature_script: &[u8]) -> askama::Result<String> {
    let script = Script::new(signature_script.to_vec().into());
    Ok(script.to_string())
}

pub fn find_token_entry<'a>(
    token: &Option<Token>,
    entries: &'a [TokenEntryTemplate<'a>],
) -> askama::Result<Option<&'a TokenEntryTemplate<'a>>> {
    let Some(token) = token else { return Ok(None) };
    Ok(entries
        .iter()
        .find(|entry| entry.entry.token_id == token.token_id))
}

pub fn token_entry_genesis_info<'a>(
    entry: &Option<&'a TokenEntryTemplate<'a>>,
) -> askama::Result<Option<&'a GenesisInfo>> {
    Ok(entry.and_then(|entry| entry.genesis_info.as_ref()))
}

pub fn human_time(
    timestamp: &DateTime<chrono::Utc>,
) -> askama::Result<HumanTime> {
    Ok(HumanTime::from(*timestamp))
}

pub fn render_integer(int: &i128) -> askama::Result<String> {
    render_integer_with_small_flag(*int, false)
}

pub fn render_integer_smallify(int: &i128) -> askama::Result<String> {
    render_integer_with_small_flag(*int, true)
}

pub fn render_human_size(value: &u64) -> askama::Result<String> {
    Ok(value.file_size(options::CONVENTIONAL).unwrap())
}

pub fn render_difficulty(difficulty: &f64) -> askama::Result<String> {
    let est_hashrate = difficulty * (0xffffffffu64 as f64) / 600.0;
    let hashrate = if est_hashrate < 1e12 {
        html! { (format!("{:.2} GH/s", est_hashrate / 1e9)) }
    } else if est_hashrate < 1e15 {
        html! { (format!("{:.2} TH/s", est_hashrate / 1e12)) }
    } else if est_hashrate < 1e18 {
        html! { (format!("{:.2} PH/s", est_hashrate / 1e15)) }
    } else {
        html! { (format!("{:.2} EH/s", est_hashrate / 1e18)) }
    };
    let num_digits = difficulty.log10().floor();
    let exponent = (num_digits / 3.0) as u32;
    let difficulty = match exponent {
        0 => html! { (format!("{:.0}", difficulty)) },
        1 => html! { (format!("{:.2}", difficulty / 1e3)) " ×10" sup { "3" } },
        2 => html! { (format!("{:.2}", difficulty / 1e6)) " ×10" sup { "6" } },
        3 => html! { (format!("{:.2}", difficulty / 1e9)) " ×10" sup { "9" } },
        4 => {
            html! { (format!("{:.2}", difficulty / 1e12)) " ×10" sup { "12" } }
        }
        _ => {
            html! { (format!("{:.2}", difficulty / 1e15)) " ×10" sup { "15" } }
        }
    };

    let output = html! {
        (difficulty)
        small {
            " (10 min. blocks = "
            (hashrate)
            ")"
        }
    };
    Ok(output.into_string())
}

pub fn render_miner(coinbase_data: &[u8]) -> askama::Result<String> {
    // Miners identified exactly by utf8 string in coinbase data
    let self_identified_miners = [
        "Mining-Dutch",
        "ZULUPooL",
        "zpool.ca",
        "molepool.com",
        "CoinMinerz.com",
        "zergpool.com",
        "solopool.org",
        "p2p-spb.xyz",
        "Cminors-Pools",
        "with Om Power",
        "nodeStratum",
        "90 01 Pte Ltd",
        "LSoftware DMCC",
        "hash-hut.net",
        "OneClickMiner.com",
        "koinium.com",
        "btccore.tech",
        "Himpool",
        "hitablock.com",
        "SoloFury",
        "HashedMax",
        "AlphaSoloPool.com",
        "mkpool.com",
        "minepoolis.com",
        "BlockForge",
        "SoloHash.co.uk",
        "White Walker",
        "MinersMe",
        "KrakenM",
        "fenixpool.com",
        "HashRoute",
        "SoloPool.ru",
        "MINERS Pools",
        "HASH IT",
        "DoctorMiner",
        "MergedHash.com",
        "BCMonster",
        "miners.science",
        "Miners Haven",
        "rodb2008.com",
        "TheMule",
        "Umbrel-XEC-Solo",
        "GoSlimStratum",
        "solopool.site",
        // Jackpool is not identifiable by a substring in the coinbase data.
    ];

    for &str_to_match in &self_identified_miners {
        if contains_subslice(coinbase_data, str_to_match.as_bytes()) {
            return Ok(str_to_match.to_string());
        }
    }

    // Miners with identifying coinbase data substring that must be clarified
    // for the user
    let partial_string_miners = [
        ("Hath", "Hathor-MM"),
        // kardanpool.com stamps the Miningcore software default.
        ("Miningcore", "kardanpool.com"),
    ];

    for &(str_to_match, str_to_show) in &partial_string_miners {
        if contains_subslice(coinbase_data, str_to_match.as_bytes()) {
            return Ok(str_to_show.to_string());
        }
    }

    // Pools with identifiable miners

    // ViaBTC
    let reg_viabtc =
        Regex::new(r"ViaBTC(.*/Mined by (?P<mined_by>\w+)/)?").unwrap();
    if let Some(captures) = reg_viabtc.captures(coinbase_data) {
        if let Some(mined_by) = captures.name("mined_by") {
            return Ok(format!(
                "ViaBTC | Mined by {}",
                String::from_utf8_lossy(mined_by.as_bytes())
            ));
        };
        return Ok("ViaBTC".to_string());
    };

    // CK Pool
    // Note: CK Pool software is used by solo miners
    // Parse as solo miners unless CK Pool is the only identifier
    let reg_ckpool =
        Regex::new(r"ckpool(.*/mined by (?P<mined_by>\w+)/)?").unwrap();
    if let Some(captures) = reg_ckpool.captures(coinbase_data) {
        if let Some(mined_by) = captures.name("mined_by") {
            return Ok(format!(
                "{}",
                String::from_utf8_lossy(mined_by.as_bytes())
            ));
        };
        return Ok("CK Pool".to_string());
    };

    // Miner not recognized, return "Unknown"
    return Ok("Unknown".to_string());
}

pub fn contains_subslice(haystack: &[u8], needle: &[u8]) -> bool {
    haystack
        .windows(needle.len())
        .any(|window| window == needle)
}

pub fn render_integer_with_commas(int: &u64) -> askama::Result<String> {
    let string = int.to_formatted_string(&Locale::en);
    let parts = string.split(',').collect::<Vec<_>>();

    let output = html! {
        @for (idx, part) in parts.iter().enumerate() {
            @if idx != 0 {
                span.non-selectable { "," }
            }
            span { (part) }
        }
    };

    Ok(output.into_string())
}

pub fn render_sats(sats: &i64) -> askama::Result<String> {
    let coins = *sats as f64 / 100.0;
    let fmt = format!("{:.2}", coins);
    let mut parts = fmt.split('.');
    let integer_part: u64 = parts.next().unwrap().parse().unwrap();
    let fract_part = parts.next().unwrap();

    let output = {
        let output = html! {
            (PreEscaped(render_integer_with_commas(&integer_part)?))
            "."
            small {
                (fract_part)
            }
        };
        output.into_string()
    };

    Ok(output)
}

pub fn hexify_u8_vector(value: &[u8]) -> askama::Result<String> {
    Ok(hex::encode(value))
}

pub fn string_from_lossy_utf8(value: &[u8]) -> askama::Result<String> {
    Ok(String::from_utf8_lossy(value).to_string())
}

pub fn to_le_hex(slice: &[u8]) -> askama::Result<String> {
    Ok(blockchain::to_be_hex(slice))
}

pub fn u32_to_u64(value: &u32) -> askama::Result<u64> {
    Ok(*value as u64)
}

pub fn to_i128<T: Into<i128> + Copy>(value: &T) -> askama::Result<i128> {
    Ok((*value).into())
}

pub fn string_to_i128(value: &String) -> askama::Result<i128> {
    Ok(value.parse::<i128>().unwrap())
}

pub fn render_token_amount(
    base_amount: &i128,
    decimals: &u32,
) -> askama::Result<String> {
    let decimals = *decimals as usize;
    if decimals == 0 {
        return render_integer(base_amount);
    }
    let base_amount_str =
        format!("{:0digits$}", base_amount, digits = decimals + 1);
    let decimal_idx = base_amount_str.len() - decimals;
    let integer_part: i128 = base_amount_str[..decimal_idx].parse().unwrap();
    let fract_part = &base_amount_str[decimal_idx..];
    let num_fract_sections = (decimals as usize + 2) / 3;
    let mut all_zeros = true;
    let mut rendered = html! {};
    for section_idx in (0..num_fract_sections).rev() {
        let offset = section_idx * 3;
        let section = &fract_part[offset..fract_part.len().min(offset + 3)];
        if !section.chars().all(|c| c == '0') {
            all_zeros = false;
        }
        rendered = html! {
            small.zeros[all_zeros].digit-sep[
                section_idx != num_fract_sections - 1] {
                (section)
            }
            (rendered)
        };
    }
    let output =
        html! { (PreEscaped(render_integer(&integer_part)?)) "." (rendered) };
    Ok(output.into_string())
}

pub fn get_token<'a>(
    tokens: &'a HashMap<String, TokenInfo>,
    token_id: &str,
) -> askama::Result<Option<&'a TokenInfo>> {
    Ok(tokens.get(token_id))
}

#[cfg(test)]
mod tests {
    use crate::templating::filters::{contains_subslice, render_miner};

    #[test]
    fn test_contains_subslice() {
        // Returns true if substring is present
        assert_eq!(contains_subslice(b"abcdefViaBTCghijk", b"ViaBTC"), true);
        // Returns false if substring is not present
        assert_eq!(
            contains_subslice(b"abcdefViaBTCghijk", b"Mining-Dutch"),
            false
        );
        // Returns true if substring matches whole string
        assert_eq!(
            contains_subslice(b"abcdefViaBTCghijk", b"abcdefViaBTCghijk"),
            true
        );
        // Returns true if substring occurs more than once
        assert_eq!(contains_subslice(b"abcabcabc", b"abc"), true);
    }
    #[test]
    fn test_render_miner() {
        // ViaBTC 791160 (mined by 260786)

        // Note: To build mocks using coinbase hex as bytes:
        // 1 - In python, run bytes.fromhex("<coinbase_hex_of_block>")
        // 2 - Use double quotes to wrap output, not single quotes ("" not '')
        // 3 - Manually format across multiple lines by adding '\' before
        //     line breaks
        // 4 - Any double quotes inside the bytes string must be escaped with
        // '\'

        let via_coinbase_hex = b"\x03x\x12\x0c\x18/ViaBTC/Mined by \
        260786/\x10;o\xa2\x0f\xf3d\x8ai\xac\xc3\x1e\xd9\xb4\x94l\x00";
        assert_eq!(
            render_miner(via_coinbase_hex).unwrap(),
            "ViaBTC | Mined by 260786"
        );

        // ViaBTC 852373 (mined by zuberjawan)
        let via_zuberjawan_coinbase_hex = b"\x03\x95\x01\r\x1c/ViaBTC\
        /Mined by zuberjawan/\x10\xbf\xde\xb8\x0bV\xe4=\xed\xd0\x03PN\
        \xa2\xaa\x0f\x00";
        assert_eq!(
            render_miner(via_zuberjawan_coinbase_hex).unwrap(),
            "ViaBTC | Mined by zuberjawan"
        );

        // Mining-Dutch 854964
        let md_coinbase_hex = b"\x03\xb4\x0b\r\x04\xca\xa4\xa3f\x08\xfa\
        \xbemmU\xa9\x8co\xaa\xf7\xa7ta\xd5\xe7/\x05d'\x8akl\x94\xe8x\
        \x8bJy\x1a\x01\x90\xc3\xbc\x8e\x04\x8c\x00\x01\x00\x00\x00\x00\
        \x00\x00\x04\xe2H\xcb]A\x00\x00Z\x00\x12/Mining-Dutch/-114";
        assert_eq!(render_miner(md_coinbase_hex).unwrap(), "Mining-Dutch");

        // Hathor-MM 823276
        let hathor_coinbase_hex = b"\x03\xec\x8f\x0cHath=\xec\";v5D\xf2\
        \x88\x19\xdf\x8b\xa9W\x94K\xba\xc2\xe3\\\xb8\xde\x15\x1b\x03\
        \x0e\xde\xe8\x8a\x90\x13Ps\xe0/\x19\x1d\x00\x00\x00";
        assert_eq!(render_miner(hathor_coinbase_hex).unwrap(), "Hathor-MM");

        // Zulu Pool 785677
        // A block with both Hathor and Zulu hex strings is returned as Zulu
        let zulu_coinbase_hex = b"\x03\r\xfd\x0bHath\xa8\x81\xa5K_\xbc(\
        \xb2~\xb3\xedY\xfcI$\xa3\xb9\x91\x03?\xeezx\xb9\x19\x17\n\x92\xd9\
        \xb7\xbe\xafZULUPooL-XEC\x00\x00\x11\xd8\xe9\xbb\x1b\x00";
        assert_eq!(render_miner(zulu_coinbase_hex).unwrap(), "ZULUPooL");

        // CK Pool specified miner TinyChipHub
        // 854770
        let ck_tinychiphub_coinbase_hex = b"\x03\xf2\n\r\x00\x04\xfa\xe1\
        \xa1f\x04Z\x8c\xe5\x02\x0c,^\x9ffX\xe1o>\x86\xee^\x00\nckpool\
        \x16/mined by TinyChipHub/";
        assert_eq!(
            render_miner(ck_tinychiphub_coinbase_hex).unwrap(),
            "TinyChipHub"
        );

        // CK Pool unspecified miner
        // 788631
        let ck_unspecified_coinbase_hex = b"\x03\x97\x08\x0c\x04\x18\
        \x16x\xa1\x04d\x98Ad\x04\xbbg\xca\r\x0c6\x92Adwc\x01\x00\x00\
        \x00\x00\x00\nckpool";
        assert_eq!(
            render_miner(ck_unspecified_coinbase_hex).unwrap(),
            "CK Pool"
        );

        // zpool 790863
        let zpool_coinbase_hex = b"\x03O\x11\x0c\x04`*Wd\x08B\x00\x07\
        \x90wB+\x01zpool.ca\x00\xfa\xbemm\xa8!)D&e.\xbd\x8c\xff\x8d\xf5\
        \xe0/\xfc\xbb\xdc\x1b\x1d\x9e\x90\"\x83*\xcfM\x07\x1e\x9b\xfa-\
        \x95 \x00\x00\x00\x00\x00\x00\x00";
        assert_eq!(render_miner(zpool_coinbase_hex).unwrap(), "zpool.ca");

        // molepool.com 796646
        let molepool_coinbase_hex = b"\x03\xe6'\x0c\x04}%\x8cd\x00\x18\
        \x96 \xe6\xfe\xe4\xe2\x17\x0e/molepool.com/";
        assert_eq!(
            render_miner(molepool_coinbase_hex).unwrap(),
            "molepool.com"
        );

        // CoinMinerz.com 787515
        let coinminerz_coinbase_hex = b"\x03;\x04\x0c\x04\x92\x9a7d\
        \x08b\xc9\xc3\x13\x19\x1b\x1e\x00\x10/CoinMinerz.com/";
        assert_eq!(
            render_miner(coinminerz_coinbase_hex).unwrap(),
            "CoinMinerz.com"
        );

        // zergpool.com 806676
        let zergpool_coinbase_hex = b"\x03\x14O\x0c\x04\xb0\x1e\xe7d\
        \x08\x81\x06\t\x08-\xc3\x06\x00zergpool.com\x00\xfa\xbemm'@\
        \x1f=\xb7\xd7\xaf\x86Z\xfe\xba\xb8\r|\xb55~}\xf5\xaa\xe8b\
        \x1eF\xc2\xaa|\x90\xbb\xfc\xdb\xca\x02\x00\x00\x00\x00\x00\
        \x00\x00";
        assert_eq!(
            render_miner(zergpool_coinbase_hex).unwrap(),
            "zergpool.com"
        );

        // solopool.org 806713
        let solopool_coinbase_hex = b"\x039O\x0c\x04R\x9e\xe7d\x08\
        \xf5\x1e\xec\xb6Q\xd0I\x04\x0csolopool.org";
        assert_eq!(
            render_miner(solopool_coinbase_hex).unwrap(),
            "solopool.org"
        );

        // p2p-spb 821556
        let p2pspb_coinbase_hex = b"\x034\x89\x0c,\xfa\xbemm*5\x7f\
        \xe8\xc5f\x8c\x1e\xddX\xa4.\xaa\xa1\x81\xf4\x9a\xfc\xf3\x97\
        \xcdj\xe2GS\x93\xec\x06\xcf\xcab\xf0\x10\x00\x00\x00\x00\
        \x00\x00\x00p2p-spb.xyz";
        assert_eq!(render_miner(p2pspb_coinbase_hex).unwrap(), "p2p-spb.xyz");

        // Cminors-Pools 827550
        let cminors_coinbase_hex = b"\x03\x9e\xa0\x0c\x04)\xc1\xa7e\
        \x08\x81\x00\x00\x1f\xa1Zh\x00Cminors-Pools\x00\xfa\xbemm\
        \xf3o<\xed\x97\xaa\xc3c\xe4\xf5 .K9\xd59EM\x9d!\xc4\x08\xdf\
        \x8a\xc4\xbe\x8e\xb96`B\x0b\x01\x00\x00\x00\x00\x00\x00\x00";
        assert_eq!(
            render_miner(cminors_coinbase_hex).unwrap(),
            "Cminors-Pools"
        );

        // AnandrajSingh Pool 840619
        let anandra_coinbase_hex = b"\x03\xab\xd3\x0c\x00\x04j6!f\x04\
        i\x94\xe2\x10\x0c`\x1f!f\x88hD\x00\x00\x00\x00\
        \x00 Mined by with Om Power /AnandrajSingh Pool/\r \xf0\x9f\
        \x8f\x86\xf0\x9f\x8f\x86\xf0\x9f\x8f\x86";
        assert_eq!(
            render_miner(anandra_coinbase_hex).unwrap(),
            "with Om Power"
        );

        // nodeStratum 856227
        let nodestratum_coinbase_hex = b"\x03\xa3\x10\r\x04\xabF\xaef\x08\
        \xfa\xbemm\x1dYZ\xdbWv\x91,y\xed)d\xf6<\x8a\xdd\x8b7\xdb\x9e=\
        pR\xaf>+PIpW\xfe\xb5\x04\x00\x00\x00\x00\x00\x00\x00\xb1V\xdbd`\
        \x14\x00\x00\r/nodeStratum/";
        assert_eq!(
            render_miner(nodestratum_coinbase_hex).unwrap(),
            "nodeStratum"
        );

        // 90 01 Pte Ltd 899450
        let pteltd_coinbase_hex = b"\x03z\xb9\r\x04\xe2\xd5<h\x0c\xfa\xbemm\
        x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\
        x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x01\x00\
        x00\x00\x00\x00\x00\x00h\x00\x00\x06a\xc4\xde\xe1\xef\n\x00\x00\
        x1690 01 Pte Ltd 6d203925";
        assert_eq!(render_miner(pteltd_coinbase_hex).unwrap(), "90 01 Pte Ltd");

        // LSoftware DMCC 917134
        let lsoftware_dmcc_coinbase_hex =
            b"\x03\x8e\xfe\r\x04KB\xdfh\x0c\xfa\xbemm\
        x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\
        x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x01\x00\
        x00\x00\x00\x00\x00\x00\x00\x00\x00\x8d\xaf\x87\x1e\xd1\xe6-\x00\x00\
        x17LSoftware DMCC bfc59867";
        assert_eq!(
            render_miner(lsoftware_dmcc_coinbase_hex).unwrap(),
            "LSoftware DMCC"
        );

        // hash-hut.net 927610
        let hashhut_coinbase_hex =
            b"\x03z'\x0e\x04\xab\xfc?i\x08\xb6\xf3\x88\xe9)\x00\x00\x00N/hash-h\
            ut.net/18bcfhwGj7nr472b\xfa\xbemm\xce\xeb]\xbbP\x1d<Y\xf0\xb0\x01x\
            x07\x88\x03\xb2c\x12W5n\xf2\xbf\xfe3\xd8\x88\xbd\x14\xbe\xfbw \x00\
            x00\x00\x8e\x00\x00\x00\x00\x00\x00\x00";
        assert_eq!(render_miner(hashhut_coinbase_hex).unwrap(), "hash-hut.net");

        // OneClickMiner.com 936966
        let oneclickminer_coinbase_hex =
            b"\x03\x06L\x0e\x04\xebn\x96i\x00{@=~\x7f\x92\x00\x00\x11OneClickMi\
            ner.com";
        assert_eq!(
            render_miner(oneclickminer_coinbase_hex).unwrap(),
            "OneClickMiner.com"
        );

        // koinium.com 935791
        let koinium_coinbase_hex =
            b"\x03oG\x0e\x04\x1b\xe1\x8bi\x0c\x81\x00x\x11f\x00-\x00\x00\x00\
            x00\x00koinium.com\xfa\xbemm\xffl\xc9\xdd\xca\x8er\x19\xe7\x0a\x9a\
            xb9d\x87@\xdb5\xd9e5\x81\xce\x86^\x03\xde\xd7\xaa\xd9n\xda\x1f@\x00\
            x00\x00\x00\x00\x00\x00";
        assert_eq!(render_miner(koinium_coinbase_hex).unwrap(), "koinium.com");

        // btccore.tech 935760
        let btccore_coinbase_hex =
            b"\x03PG\x0e\x04D\x98\x8bi\x00\xa0\x00\x03\xcc\x91\x00\x00\x00\x0cb\
            tccore.tech";
        assert_eq!(render_miner(btccore_coinbase_hex).unwrap(), "btccore.tech");

        // Himpool 942203
        let himpool_coinbase_hex =
            b"\x03\x7b\x60\x0e\x04\x07\xcf\xc6\x69\x00\x20\x00\x0b\x41\x58\
            \x45\x00\x00\x00\x00\x00\x00\x07Himpool";
        assert_eq!(render_miner(himpool_coinbase_hex).unwrap(), "Himpool");

        // hitablock.com 946674
        let hitablock_coinbase_hex =
            b"\x03\xf2\x71\x0e\x04\xb3\xef\xef\x69\x08\x81\x00\x00\x18\x23\x00\
            x00\x00\x0ehitablock.com\x00";
        assert_eq!(
            render_miner(hitablock_coinbase_hex).unwrap(),
            "hitablock.com"
        );

        // SoloFury 953772
        let solofury_coinbase_hex =
            b"\x03\xac\x8d\x0e\x00\x04\xe1{1j\x04\x08\xdc?)\x0c\xaeK+j\n\x00\
            x00\x00\x00\x00\x00\x00\nckpool\x08SoloFury";
        assert_eq!(render_miner(solofury_coinbase_hex).unwrap(), "SoloFury");

        // HashedMax 955275
        let hashedmax_coinbase_hex =
            b"\x03\x8b\x93\x0eHashedMax-XEC-Pool\x18\xe8\xc5\xd8a'\x05\x00";
        assert_eq!(render_miner(hashedmax_coinbase_hex).unwrap(), "HashedMax");

        // AlphaSoloPool.com 957716
        let alphasolopool_coinbase_hex = b"\x03\x14\x9d\x0e\x00\x04{FUj\x04\
        \xb2I\x17.\x0c\"4Uj\x62\xb8<\xdc~\xcc\x8b\x01\nckpool\x13/AlphaSolo\
        Pool.com/";
        assert_eq!(
            render_miner(alphasolopool_coinbase_hex).unwrap(),
            "AlphaSoloPool.com"
        );

        // mkpool.com 958611
        let mkpool_coinbase_hex =
            b"\x03\x93\xa0\x0e\x0c/mkpool.com/\xd8\x10<\xa8a\xff\x00\x00\x00\
            x00\x00\x00";
        assert_eq!(render_miner(mkpool_coinbase_hex).unwrap(), "mkpool.com");

        // minepoolis.com 960537
        let minepoolis_coinbase_hex =
            b"\x03\x19\xa8\x0e\x04\xc1\xacnj\x08\x00\x00\x00P\x00\x03S\xd1\x0f\
            minepoolis.com\x00";
        assert_eq!(
            render_miner(minepoolis_coinbase_hex).unwrap(),
            "minepoolis.com"
        );

        // BlockForge 965354
        let blockforge_coinbase_hex =
            b"\x03\xea\xba\x0e\x0c/BlockForge/\x10\xa1\x93\x9dY\x16\x00\x00\x00\
            \x00\x00\x00";
        assert_eq!(
            render_miner(blockforge_coinbase_hex).unwrap(),
            "BlockForge"
        );

        // SoloHash.co.uk 969203
        let solohash_coinbase_hex = b"\x03\xf3\xc9\x0e\x04\xa87\xbej\x00\x00\
            \x0b\xf7\xfbgh3\x9f\x00\x00\x09\x17Mined by SoloHash.co.uk";
        assert_eq!(
            render_miner(solohash_coinbase_hex).unwrap(),
            "SoloHash.co.uk"
        );

        // White Walker 969199
        let white_walker_coinbase_hex = b"\x03\xef\xc9\x0e\x00\x04\xd8\x1b\
            \xbej\x04\xe0s\xdd$\x0c\xc8\x0e\xbejG\xc1@\xda\xd1\xd3G\x00\x0e\
            /White Walker/";
        assert_eq!(
            render_miner(white_walker_coinbase_hex).unwrap(),
            "White Walker"
        );

        // MinersMe 969194
        let minersme_coinbase_hex =
            b"\x03\xea\xc9\x0e/MinersMe/\x00\x00\x03Y)oO\xcbf\x18W+";
        assert_eq!(render_miner(minersme_coinbase_hex).unwrap(), "MinersMe");

        // KrakenM 974846
        let krakenm_coinbase_hex =
            b"\x03\xfe\xdf\x0e\x0d/KrakenM/XEC/\x7e\xb6#\n4\x00\x00\x00";
        assert_eq!(render_miner(krakenm_coinbase_hex).unwrap(), "KrakenM");

        // kardanpool.com 974862
        let miningcore_coinbase_hex = b"\x03\x0e\xe0\x0e\x18\x13I\x05\x99\
            \x84j\xecSV+zL1\xfc6\t\x86y\x00\x00\x00\x00\x00\x00\x10\x00\x00\
            \x01\x1b\x00\x00\x00\x00\x00\x00\x00\nMiningcore";
        assert_eq!(
            render_miner(miningcore_coinbase_hex).unwrap(),
            "kardanpool.com"
        );

        // fenixpool.com 974928
        let fenixpool_coinbase_hex = b"\x03\x50\xe0\x0e\x0c\x0e\xc9\x6f\x87\
            \x00\x00\x00\x00\x00\x00\x00\x1f\x00\x66\x65\x6e\x69\x78\x70\x6f\
            \x6f\x6c\x2e\x63\x6f\x6d";
        assert_eq!(
            render_miner(fenixpool_coinbase_hex).unwrap(),
            "fenixpool.com"
        );

        // HashRoute 974948
        let hashroute_coinbase_hex = b"\x03\x64\xe0\x0e\x0b\x2f\x48\x61\x73\
            \x68\x52\x6f\x75\x74\x65\x2f\x00\x2c\xfa\xbe\x6d\x6d\xd7\x5e\x03\
            \xb3\x6f\xfa\x23\x90\x7c\x0d\x8e\x19\x61\x94\xb1\xc1\xca\xb3\x65\
            \x9d\xf1\xa5\x51\xdd\xe7\xa4\x14\x8c\x17\x73\xac\x67\x40\x00\x00\
            \x00\x00\x00\x00\x00\x08\x10\xc8\x95\xb8\x3a\x18\x06\x00";
        assert_eq!(render_miner(hashroute_coinbase_hex).unwrap(), "HashRoute");

        // SoloPool.ru 976351
        let solopool_coinbase_hex = b"\x03\xdf\xe5\x0e\x04\x26\x27\x00\x6b\
            \x00\xf0\x00\x00\x16\xff\xac\x0f\x00\x0b\x53\x6f\x6c\x6f\x50\x6f\
            \x6f\x6c\x2e\x72\x75";
        assert_eq!(render_miner(solopool_coinbase_hex).unwrap(), "SoloPool.ru");

        // MINERS Pools 977102
        let miners_pools_coinbase_hex = b"\x03\xce\xe8\x0e\x04\x58\xcf\x06\
            \x6b\x00\xf0\x00\x6f\x8b\x02\x00\x01\x00\x00\x00\x00\x00\x0e\
            /MINERS Pools/";
        assert_eq!(
            render_miner(miners_pools_coinbase_hex).unwrap(),
            "MINERS Pools"
        );

        // HASH IT 977108
        let hash_it_coinbase_hex = b"\x03\xd4\xe8\x0e\x0c\x78\x31\x01\x05\
            \xa9\x00\x00\x00\x00\x00\x00\x00\x09/HASH IT/";
        assert_eq!(render_miner(hash_it_coinbase_hex).unwrap(), "HASH IT");

        // DoctorMiner 976901
        let doctorminer_coinbase_hex = b"\x03\x05\xe8\x0e\x00\x04(\x10\x05k\
            \x04\xe2\x10x\x17\x0c\xac%\x01k\x00\xa6\xef\xe6\xd6\x02\x00\x00\
            \x10/DoctorMiner BR/";
        assert_eq!(
            render_miner(doctorminer_coinbase_hex).unwrap(),
            "DoctorMiner"
        );

        // MergedHash.com 978899
        let mergedhash_coinbase_hex = b"\x03\xd3\xef\x0e\xfa\xbemm\x14\x08l\
            \xa7\x95\xd8\xf6\xfc\xc3\x30\xa5\x0a\xb5\x93\xa1\x15\x88\x26\xfa\
            \x46\xd3\x00\xcf\x41\x2c\x80\xff\xb7\xb4\xef\x2a\x62\x80\x00\x00\
            \x00\x00\x00\x00\x00/MergedHash.com/\x98\x8f\x7f\x5b\x02\x00\x00\
            \x00\x00\x00\x00\x00";
        assert_eq!(
            render_miner(mergedhash_coinbase_hex).unwrap(),
            "MergedHash.com"
        );

        // BCMonster 977346
        let bcmonster_coinbase_hex =
            b"\x03\xc2\xe9\x0e\x04\x45\x28\x09\x6b\x0a\
            \x12\x32\x00\x6b\x00\x00\x40\x00\x00\x00\x0b\x2f\x42\x43\x4d\x6f\
            \x6e\x73\x74\x65\x72\x2f";
        assert_eq!(render_miner(bcmonster_coinbase_hex).unwrap(), "BCMonster");

        // miners.science 978069
        let miners_science_coinbase_hex = b"\x03\x95\xec\x0e\x2c\xfa\xbe\x6d\
            \x6d\xa3\x3d\xe1\xf9\x2a\xa5\xef\x5f\x1e\x21\x9a\x78\xc2\x53\xf8\
            \x0d\xf5\x50\x2e\xe1\x8e\x3f\xd7\x4d\x4d\x8f\x1b\x7b\xb1\xe0\xef\
            \x84\x10\x00\x00\x00\x00\x00\x00\x00\x10\x2f\x6d\x69\x6e\x65\x72\
            \x73\x2e\x73\x63\x69\x65\x6e\x63\x65\x2f\x0c\x06\x00\x50\xf2\x19\
            \x09\x01\x00\x00\x00\x00\x00";
        assert_eq!(
            render_miner(miners_science_coinbase_hex).unwrap(),
            "miners.science"
        );

        // Miners Haven 978113
        let miners_haven_coinbase_hex = b"\x03\xc1\xec\x0e\x04\x90\xd1\x0f\x6b\
            \x00\x60\x00\x00\x08\xe9\x71\x83\x05\x0c\x4d\x69\x6e\x65\x72\x73\
            \x20\x48\x61\x76\x65\x6e";
        assert_eq!(
            render_miner(miners_haven_coinbase_hex).unwrap(),
            "Miners Haven"
        );

        // rodb2008.com 977140
        let rodb2008_coinbase_hex = b"\x03\xf4\xe8\x0e\x0e\x2f\x72\x6f\x64\x62\
            \x32\x30\x30\x38\x2e\x63\x6f\x6d\x2f\xfa\xbe\x6d\x6d\x46\x98\xad\
            \x34\xfa\xe8\x36\xc6\xa9\xb1\x80\x1f\x1f\x53\xee\x92\x7f\xc7\x20\
            \xb6\xaf\x3b\xac\x59\xd2\x35\x40\x88\xa7\xf7\x89\x22\x20\x00\x00\
            \x00\x00\x00\x00\x00\x37\xab\xda\x4d\x0b\x00\x00\x00\x00\x00\x00\
            \x00";
        assert_eq!(
            render_miner(rodb2008_coinbase_hex).unwrap(),
            "rodb2008.com"
        );

        // TheMule 977623
        let themule_coinbase_hex = b"\x03\xd7\xea\x0e\x00\x04\xb8\x67\x0b\x6b\
            \x04\xf1\xcd\xa9\x0a\x0c\x59\xfb\x06\x6b\xb7\x5a\x01\x00\x00\x00\
            \x00\x00\x07\x54\x68\x65\x4d\x75\x6c\x65";
        assert_eq!(render_miner(themule_coinbase_hex).unwrap(), "TheMule");

        // Umbrel-XEC-Solo 977081
        let umbrel_xec_solo_coinbase_hex = b"\x03\xb9\xe8\x0e\x55\x6d\x62\x72\
            \x65\x6c\x2d\x58\x45\x43\x2d\x53\x6f\x6c\x6f\x32\x42\x71\x69\xdd\
            \xb9\x65\x97\x39\xa0\xbd\x7d";
        assert_eq!(
            render_miner(umbrel_xec_solo_coinbase_hex).unwrap(),
            "Umbrel-XEC-Solo"
        );

        // GoSlimStratum 929981
        let goslim_stratum_coinbase_hex = b"\x03\xbd\x30\x0e\x47\x6f\x53\x6c\
            \x69\x6d\x53\x74\x72\x61\x74\x75\x6d\x00\x0b\x5d\x62\xd8\x38\x00\
            \x00\x00\x00\x00\x00";
        assert_eq!(
            render_miner(goslim_stratum_coinbase_hex).unwrap(),
            "GoSlimStratum"
        );

        // solopool.site 979292
        let solopool_site_coinbase_hex =
            b"\x03\x5c\xf1\x0e\x04\xb4\x47\x1a\x6b\
            \x08\x78\x00\x00\xf5\xf0\xa1\x00\x00\x0f\x2f\x73\x6f\x6c\x6f\x70\
            \x6f\x6f\x6c\x2e\x73\x69\x74\x65\x2f";
        assert_eq!(
            render_miner(solopool_site_coinbase_hex).unwrap(),
            "solopool.site"
        );

        // Unknown miner
        // genesis block 0
        let unknown_coinbase_hex = b"\x04\xff\xff\x00\x1d\x01\x04\
        EThe Times 03/Jan/2009 Chancellor on brink of second \
        bailout for banks";
        assert_eq!(render_miner(unknown_coinbase_hex).unwrap(), "Unknown");
    }
}
