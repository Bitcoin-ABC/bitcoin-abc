// Copyright (c) 2025 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

use bitcoinsuite_chronik_client::ScriptType;
use bitcoinsuite_core::{
    address::{AddressType, CashAddress},
    hash::{Hashed, ShaRmd160},
    script::{
        opcode::{Opcode, OP_CHECKMULTISIG},
        Op, Script,
    },
};

use crate::chain::Chain;

pub fn to_be_hex(slice: &[u8]) -> String {
    let mut vec = slice.to_vec();
    vec.reverse();
    hex::encode(&vec)
}

#[derive(Clone, Debug)]
pub struct MultisigDestination {
    pub required: u8,
    pub total: u8,
}

#[derive(Clone, Debug)]
pub enum Destination {
    Nulldata(Vec<Op>),
    Address(CashAddress),
    P2PK(Vec<u8>),
    Multisig(MultisigDestination),
    Unknown(Vec<u8>),
}

/// Decode OP_1..=OP_16 to 1..=16.
fn decode_op_n(op: &Op) -> Option<u8> {
    match op {
        Op::Code(Opcode(n)) if (0x51..=0x60).contains(n) => Some(n - 0x50),
        _ => None,
    }
}

/// Parse a standard bare multisig scriptPubKey:
/// `OP_m <pubkey>*n OP_n OP_CHECKMULTISIG` with minimal pubkey pushes.
fn parse_bare_multisig(script: &[u8]) -> Option<MultisigDestination> {
    let ops: Vec<Op> = Script::new(script.to_vec().into())
        .iter_ops()
        .collect::<Result<_, _>>()
        .ok()?;
    // Need at least OP_m, one pubkey, OP_n, OP_CHECKMULTISIG.
    if ops.len() < 4 {
        return None;
    }
    match ops.last()? {
        Op::Code(op) if *op == OP_CHECKMULTISIG => {}
        _ => return None,
    }
    let required = decode_op_n(&ops[0])?;
    let total = decode_op_n(&ops[ops.len() - 2])?;
    if required == 0 || total == 0 || required > total {
        return None;
    }
    let pubkey_ops = &ops[1..ops.len() - 2];
    if pubkey_ops.len() != total as usize {
        return None;
    }
    for op in pubkey_ops {
        match op {
            // Require minimal pushes (OP_PUSHBYTES_33 / OP_PUSHBYTES_65).
            Op::Push(opcode, data)
                if (data.len() == 33 || data.len() == 65)
                    && opcode.number() == data.len() as u8 => {}
            _ => return None,
        }
    }
    Some(MultisigDestination { required, total })
}

pub fn destination_from_script<'a>(
    prefix: &'a str,
    script: &[u8],
) -> Destination {
    const OP_RETURN: u8 = 106;
    const OP_DUP: u8 = 118;
    const OP_EQUAL: u8 = 135;
    const OP_EQUALVERIFY: u8 = 136;
    const OP_HASH160: u8 = 169;
    const OP_CHECKSIG: u8 = 172;

    match script {
        // `20` is OP_PUSHBYTES_20; `hash @ ..` is still variable-length.
        [OP_DUP, OP_HASH160, 20, hash @ .., OP_EQUALVERIFY, OP_CHECKSIG]
            if hash.len() == ShaRmd160::SIZE =>
        {
            Destination::Address(CashAddress::from_hash(
                prefix,
                AddressType::P2PKH,
                ShaRmd160::from_le_slice(hash).unwrap(),
            ))
        }
        [OP_HASH160, 20, hash @ .., OP_EQUAL]
            if hash.len() == ShaRmd160::SIZE =>
        {
            Destination::Address(CashAddress::from_hash(
                prefix,
                AddressType::P2SH,
                ShaRmd160::from_le_slice(hash).unwrap(),
            ))
        }
        [33, pk @ .., OP_CHECKSIG] if pk.len() == 33 => {
            Destination::P2PK(pk.to_vec())
        }
        [65, pk @ .., OP_CHECKSIG] if pk.len() == 65 => {
            Destination::P2PK(pk.to_vec())
        }
        [OP_RETURN, data @ ..] => {
            let ops = Script::new(data.to_vec().into());
            let ops = ops.iter_ops().filter_map(Result::ok).collect();
            Destination::Nulldata(ops)
        }
        _ => match parse_bare_multisig(script) {
            Some(multisig) => Destination::Multisig(multisig),
            None => Destination::Unknown(script.to_vec()),
        },
    }
}

pub fn to_legacy_address(cash_address: &CashAddress, chain: &Chain) -> String {
    use bitcoin::{
        hashes::{hash160, Hash},
        PubkeyHash, ScriptHash,
    };
    let hash = hash160::Hash::from_slice(&cash_address.hash().to_le_bytes())
        .expect("Impossible");
    let script = match cash_address.addr_type() {
        AddressType::P2PKH => {
            bitcoin::Script::new_p2pkh(&PubkeyHash::from_hash(hash))
        }
        AddressType::P2SH => {
            bitcoin::Script::new_p2sh(&ScriptHash::from_hash(hash))
        }
    };
    let legacy_chain = match chain {
        Chain::Mainnet => bitcoin::Network::Bitcoin,
        Chain::Testnet => bitcoin::Network::Testnet,
        Chain::Regtest => bitcoin::Network::Regtest,
    };
    let address = bitcoin::Address::from_script(&script, legacy_chain)
        .expect("Invalid address");
    address.to_string()
}

pub fn calculate_block_difficulty(n_bits: u32) -> f64 {
    let max_target = 0x00ffff as f64 * 2f64.powi(8 * (0x1d - 3));
    let n_size = n_bits >> 24;
    let n_word = (n_bits & 0xffffff) as f64;

    max_target / (n_word * 2f64.powi(8 * (n_size as i32 - 3)))
}

pub fn cash_addr_to_script_type_payload(
    addr: &CashAddress,
) -> (ScriptType, [u8; 20]) {
    let script_type = match addr.addr_type() {
        AddressType::P2PKH => ScriptType::P2pkh,
        AddressType::P2SH => ScriptType::P2sh,
    };
    let script_payload: &[u8; 20] = &addr.hash().clone().into();

    (script_type, *script_payload)
}

#[cfg(test)]
mod tests {
    use super::{destination_from_script, Destination};

    #[test]
    fn test_destination_bare_multisig() {
        // OP_1 <33-byte pubkey> OP_1 OP_CHECKMULTISIG
        let script = hex::decode(concat!(
            "51", // OP_1
            "21", // push 33
            "03", // compressed prefix
            "0000000000000000000000000000000000000000000000000000000000000000",
            "51", // OP_1
            "ae", // OP_CHECKMULTISIG
        ))
        .unwrap();
        match destination_from_script("ecash", &script) {
            Destination::Multisig(msig) => {
                assert_eq!(msig.required, 1);
                assert_eq!(msig.total, 1);
            }
            other => panic!("expected Multisig, got {:?}", other),
        }

        // OP_2 <pk> <pk> <pk> OP_3 OP_CHECKMULTISIG
        let pk = hex::decode(concat!(
            "21",
            "02",
            "0000000000000000000000000000000000000000000000000000000000000000",
        ))
        .unwrap();
        assert_eq!(pk.len(), 34);
        let mut script = vec![0x52]; // OP_2
        script.extend_from_slice(&pk);
        script.extend_from_slice(&pk);
        script.extend_from_slice(&pk);
        script.push(0x53); // OP_3
        script.push(0xae); // OP_CHECKMULTISIG
        match destination_from_script("ecash", &script) {
            Destination::Multisig(msig) => {
                assert_eq!(msig.required, 2);
                assert_eq!(msig.total, 3);
            }
            other => panic!("expected Multisig, got {:?}", other),
        }
    }

    #[test]
    fn test_destination_bare_multisig_nonminimal_unknown() {
        // OP_1 OP_PUSHDATA1 0x21 <pubkey> OP_1 OP_CHECKMULTISIG
        let script = hex::decode(concat!(
            "51",   // OP_1
            "4c21", // OP_PUSHDATA1 33
            "03",
            "0000000000000000000000000000000000000000000000000000000000000000",
            "51", // OP_1
            "ae", // OP_CHECKMULTISIG
        ))
        .unwrap();
        assert!(matches!(
            destination_from_script("ecash", &script),
            Destination::Unknown(_)
        ));
    }

    #[test]
    fn test_destination_p2pk_length() {
        let compressed = hex::decode(concat!(
            "21",
            "02",
            "0000000000000000000000000000000000000000000000000000000000000000",
            "ac",
        ))
        .unwrap();
        assert!(matches!(
            destination_from_script("ecash", &compressed),
            Destination::P2PK(pk) if pk.len() == 33
        ));

        // Push length claims 33 but payload is short — stay Unknown.
        let short = hex::decode("2102030405ac").unwrap();
        assert!(matches!(
            destination_from_script("ecash", &short),
            Destination::Unknown(_)
        ));
    }
}
