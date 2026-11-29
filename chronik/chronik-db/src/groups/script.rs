// Copyright (c) 2023 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

use bitcoinsuite_core::{
    hash::{Hashed, Sha256},
    script::{
        compress_script_variant, PubKeyVariant, Script, ScriptVariant,
        UncompressedPubKey,
    },
    tx::Tx,
};
use bytes::Bytes;

use crate::{
    db::{
        CF_SCRIPTHASH, CF_SCRIPT_HISTORY, CF_SCRIPT_HISTORY_NUM_TXS,
        CF_SCRIPT_UTXO,
    },
    group::{Group, GroupQuery, MemberItem, UtxoDataValue},
    io::{
        GroupHistoryConf, GroupHistoryReader, GroupHistoryWriter,
        GroupUtxoConf, GroupUtxoReader, GroupUtxoWriter,
    },
    mem::{MempoolGroupHistory, MempoolGroupUtxos},
};

/// Index the mempool tx history of scripts
pub type MempoolScriptHistory = MempoolGroupHistory<ScriptGroup>;
/// Index the mempool UTXOs of scripts
pub type MempoolScriptUtxos = MempoolGroupUtxos<ScriptGroup>;
/// Index the tx history of script in the DB
pub type ScriptHistoryWriter<'a> = GroupHistoryWriter<'a, ScriptGroup>;
/// Read the tx history of scripts in the DB
pub type ScriptHistoryReader<'a> = GroupHistoryReader<'a, ScriptGroup>;
/// Index the UTXOs of scripts in the DB
pub type ScriptUtxoWriter<'a> = GroupUtxoWriter<'a, ScriptGroup>;
/// Read the UTXOs of scripts in the DB
pub type ScriptUtxoReader<'a> = GroupUtxoReader<'a, ScriptGroup>;

/// Function to check whether an uncompressed pubkey is valid, i.e. on the
/// secp256k1 curve. Should be `CPubKey::IsFullyValid` from the node.
pub type IsFullyValidPubKeyFn = fn(&UncompressedPubKey) -> bool;

/// Group txs by input/output scripts.
#[derive(Clone, Debug)]
pub struct ScriptGroup {
    is_fully_valid_pubkey: IsFullyValidPubKeyFn,
}

impl ScriptGroup {
    /// Create a new [`ScriptGroup`], using the given function to check
    /// uncompressed pubkeys before compressing P2PK scripts.
    pub fn new(is_fully_valid_pubkey: IsFullyValidPubKeyFn) -> Self {
        ScriptGroup {
            is_fully_valid_pubkey,
        }
    }
}

/// Iterator over the scripts of a tx
#[derive(Debug)]
pub struct ScriptGroupIter<'a> {
    is_coinbase: bool,
    tx: &'a Tx,
    idx: usize,
    is_outputs: bool,
}

impl<'a> Iterator for ScriptGroupIter<'a> {
    type Item = MemberItem<&'a Script>;

    fn next(&mut self) -> Option<Self::Item> {
        if self.is_coinbase && !self.is_outputs {
            return None;
        }
        let script = if self.is_outputs {
            // Skip OP_RETURN scripts
            while self.tx.outputs.get(self.idx)?.script.is_opreturn() {
                self.idx += 1;
            }
            &self.tx.outputs[self.idx].script
        } else {
            &self.tx.inputs.get(self.idx)?.coin.as_ref()?.output.script
        };
        let idx = self.idx;
        self.idx += 1;
        Some(MemberItem {
            idx,
            member: script,
        })
    }
}

impl Group for ScriptGroup {
    type Aux = ();
    type Iter<'a> = ScriptGroupIter<'a>;
    type Member<'a> = &'a Script;
    type MemberSer = Bytes;
    type UtxoData = UtxoDataValue;

    fn input_members<'a>(
        &self,
        query: GroupQuery<'a>,
        _aux: &(),
    ) -> Self::Iter<'a> {
        ScriptGroupIter {
            is_coinbase: query.is_coinbase,
            tx: query.tx,
            idx: 0,
            is_outputs: false,
        }
    }

    fn output_members<'a>(
        &self,
        query: GroupQuery<'a>,
        _aux: &(),
    ) -> Self::Iter<'a> {
        ScriptGroupIter {
            is_coinbase: query.is_coinbase,
            tx: query.tx,
            idx: 0,
            is_outputs: true,
        }
    }

    fn ser_member(&self, member: &Self::Member<'_>) -> Self::MemberSer {
        match member.variant() {
            // Like IsToPubKey in src/compressor.cpp, only compress uncompressed
            // pubkeys if they are fully valid, otherwise store the full script.
            ScriptVariant::P2PK(PubKeyVariant::Uncompressed(pubkey))
                if !(self.is_fully_valid_pubkey)(&pubkey) =>
            {
                compress_script_variant(&ScriptVariant::Other(
                    (*member).clone(),
                ))
            }
            variant => compress_script_variant(&variant),
        }
    }

    fn is_hash_member_supported(&self) -> bool {
        true
    }

    fn ser_hash_member(&self, member: &Self::Member<'_>) -> [u8; 32] {
        Sha256::digest(member.bytecode()).to_be_bytes()
    }

    fn tx_history_conf() -> GroupHistoryConf {
        GroupHistoryConf {
            cf_page_name: CF_SCRIPT_HISTORY,
            cf_num_txs_name: CF_SCRIPT_HISTORY_NUM_TXS,
            page_size: 1000,
            cf_member_hash_name: Some(CF_SCRIPTHASH),
        }
    }

    fn utxo_conf() -> GroupUtxoConf {
        GroupUtxoConf {
            cf_name: CF_SCRIPT_UTXO,
        }
    }
}

#[cfg(test)]
mod tests {
    use bitcoinsuite_core::{
        script::{compress_script_variant, Script, UncompressedPubKey},
        tx::{Coin, Tx, TxId, TxInput, TxMut, TxOutput},
    };

    use crate::{
        group::{tx_members_for_group, Group, GroupQuery, MemberItem},
        groups::ScriptGroup,
    };

    #[test]
    fn test_script_group() {
        let script_group = ScriptGroup::new(|_| true);
        let tx = Tx::with_txid(
            TxId::from([0; 32]),
            TxMut {
                inputs: [[0x51].as_ref(), &[0x52]]
                    .into_iter()
                    .map(|script| TxInput {
                        coin: Some(Coin {
                            output: TxOutput {
                                script: Script::new(script.into()),
                                ..Default::default()
                            },
                            ..Default::default()
                        }),
                        ..Default::default()
                    })
                    .collect(),
                outputs: [[0x53].as_ref(), &[0x6a], &[0x6a], &[0x51], &[0x6a]]
                    .into_iter()
                    .map(|script| TxOutput {
                        script: Script::new(script.into()),
                        ..Default::default()
                    })
                    .collect(),
                ..Default::default()
            },
        );
        let make_script = |script: Vec<u8>| Script::new(script.into());
        fn make_member_item(
            idx: usize,
            script: &Script,
        ) -> MemberItem<&Script> {
            MemberItem {
                idx,
                member: script,
            }
        }
        let query = GroupQuery {
            is_coinbase: false,
            tx: &tx,
        };
        assert_eq!(
            tx_members_for_group(&script_group, query, &()).collect::<Vec<_>>(),
            vec![
                &make_script(vec![0x51]),
                &make_script(vec![0x52]),
                &make_script(vec![0x53]),
                &make_script(vec![0x51]),
            ],
        );
        assert_eq!(
            script_group.input_members(query, &()).collect::<Vec<_>>(),
            vec![
                make_member_item(0, &make_script(vec![0x51])),
                make_member_item(1, &make_script(vec![0x52])),
            ],
        );
        assert_eq!(
            script_group.output_members(query, &()).collect::<Vec<_>>(),
            vec![
                make_member_item(0, &make_script(vec![0x53])),
                make_member_item(3, &make_script(vec![0x51])),
            ],
        );

        let query = GroupQuery {
            is_coinbase: true,
            tx: &tx,
        };
        assert_eq!(
            tx_members_for_group(&script_group, query, &()).collect::<Vec<_>>(),
            vec![
                &Script::new(vec![0x53].into()),
                &Script::new(vec![0x51].into()),
            ],
        );
        assert_eq!(
            script_group.input_members(query, &()).collect::<Vec<_>>(),
            vec![],
        );
        assert_eq!(
            script_group.output_members(query, &()).collect::<Vec<_>>(),
            vec![
                make_member_item(0, &make_script(vec![0x53])),
                make_member_item(3, &make_script(vec![0x51])),
            ],
        );

        assert_eq!(
            script_group.ser_member(&&make_script(vec![0x53])),
            [[0x07].as_ref(), &[0x53]].concat(),
        );
    }

    #[test]
    fn test_script_group_ser_member_uncompressed_p2pk() {
        // Only the pubkey with 0x01 bytes is considered valid
        let script_group =
            ScriptGroup::new(|pubkey| pubkey.0[1..] == [0x01; 64]);
        let p2pk = |byte: u8| {
            let mut pubkey = [byte; 65];
            pubkey[0] = 0x04;
            Script::p2pk_uncompressed(&UncompressedPubKey(pubkey))
        };

        // Valid pubkey: compressed to 0x04/0x05 || x, like in C++
        let valid = p2pk(0x01);
        assert_eq!(
            script_group.ser_member(&&valid),
            [[0x05].as_ref(), &[0x01; 32]].concat(),
        );

        // Invalid pubkey: stored as the raw script, like in C++
        let mut invalid = valid.bytecode().to_vec();
        invalid[65] ^= 0x02;
        let invalid = Script::new(invalid.into());
        assert_eq!(
            script_group.ser_member(&&invalid),
            [[67 + 6].as_ref(), invalid.bytecode().as_ref()].concat(),
        );
        assert_ne!(
            script_group.ser_member(&&invalid),
            script_group.ser_member(&&valid),
        );
        // ... which is different from what compress_script_variant does with
        // the prefix-only variant
        assert_eq!(
            compress_script_variant(&invalid.variant()),
            script_group.ser_member(&&valid),
        );
    }
}
