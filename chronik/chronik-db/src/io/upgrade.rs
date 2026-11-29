// Copyright (c) 2026 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

//! Module for upgrading the DB to a newer schema version.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use abc_rust_error::Result;
use bitcoinsuite_core::{
    hash::{Hashed, Sha256},
    script::{opcode::OP_CHECKSIG, Script, UncompressedPubKey},
    tx::Tx,
};
use chronik_util::log;
use rocksdb::WriteBatch;
use thiserror::Error;

use crate::{
    data::DbOutpoint,
    db::{
        Db, CF, CF_SCRIPTHASH, CF_SCRIPT_HISTORY, CF_SCRIPT_HISTORY_NUM_TXS,
        CF_SCRIPT_UTXO,
    },
    group::Group,
    groups::{ScriptGroup, ScriptUtxoReader},
    io::{key_for_member_page, BlockReader, DbGroupUtxo, TxNum, TxReader},
    ser::{db_deserialize_vec, db_serialize_vec},
};

/// Perform upgrades in the DB.
pub struct UpgradeWriter<'a> {
    db: &'a Db,
    cf_script_utxo: &'a CF,
    cf_script_history: &'a CF,
    cf_script_history_num_txs: &'a CF,
    cf_scripthash: &'a CF,
}

/// Error indicating something went wrong with upgrading the DB.
#[derive(Debug, Error, PartialEq, Eq)]
pub enum UpgradeError {
    /// Block referenced by a tx not found
    #[error("Upgrade failed: block at height {0} not found")]
    BlockNotFound(i32),
}

use self::UpgradeError::*;

/// Result of [`UpgradeWriter::recompress_invalid_p2pk_scripts`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpgradeOutcome {
    /// All the writes have been added to the batch
    Done,
    /// Shutdown has been requested, nothing has been added to the batch
    Cancelled,
}

/// The DB key used before schema version 14 for a 0x04-prefixed uncompressed
/// P2PK script, regardless of whether the pubkey is on the curve.
fn legacy_uncompressed_p2pk_key(script: &[u8]) -> Option<[u8; 33]> {
    const UNCOMP_PK_SIZE: u8 = UncompressedPubKey::SIZE as u8;
    match script {
        [UNCOMP_PK_SIZE, pubkey @ .., OP_CHECKSIG::N]
            if pubkey.len() == UncompressedPubKey::SIZE
                && pubkey[0] == 0x04 =>
        {
            let mut key = [0; 33];
            key[0] = (pubkey[64] & 0x01) | 0x04;
            key[1..].copy_from_slice(&pubkey[1..33]);
            Some(key)
        }
        _ => None,
    }
}

/// Key and tx_nums of a history page
type HistoryPage = (Box<[u8]>, Vec<TxNum>);

/// History and UTXOs of a script with an invalid pubkey, found under a legacy
/// key.
struct InvalidScript {
    script: Script,
    /// In tx_num order, like the pages
    tx_nums: Vec<TxNum>,
    utxos: Vec<DbGroupUtxo<ScriptGroup>>,
}

/// Which script of a legacy key an output belongs to
#[derive(Clone, Copy)]
enum Owner {
    /// The valid P2PK script, which keeps the legacy key
    Valid,
    /// Index in [`EntryUpgrade::invalid_scripts`]
    Invalid(usize),
}

/// A legacy key that has at least one script with an invalid pubkey, or
/// inconsistent entries left by the legacy writer.
struct EntryUpgrade {
    old_key: Box<[u8]>,
    /// All the history pages stored for the old key
    old_page_keys: Vec<Box<[u8]>>,
    /// The valid P2PK script using the old key, if any
    valid_script: Option<Script>,
    /// Moved to their new key
    invalid_scripts: Vec<InvalidScript>,
    /// What stays under the old key: the history of the valid script, if any,
    /// sorted and deduplicated.
    kept_tx_nums: Vec<TxNum>,
    /// The UTXOs of the valid script
    kept_utxos: Vec<DbGroupUtxo<ScriptGroup>>,
}

impl<'a> UpgradeWriter<'a> {
    /// Create a new UpgradeWriter pointing to the Db
    pub fn new(db: &'a Db) -> Result<Self> {
        Ok(UpgradeWriter {
            db,
            cf_script_utxo: db.cf(CF_SCRIPT_UTXO)?,
            cf_script_history: db.cf(CF_SCRIPT_HISTORY)?,
            cf_script_history_num_txs: db.cf(CF_SCRIPT_HISTORY_NUM_TXS)?,
            cf_scripthash: db.cf(CF_SCRIPTHASH)?,
        })
    }

    /// Before schema version 14, uncompressed P2PK scripts whose pubkey is
    /// not on the secp256k1 curve were compressed to 0x04/0x05 || x, like
    /// valid ones, so several scripts could share the same DB key. They are
    /// now compressed like any other script.
    ///
    /// For each such key, this splits the history and UTXOs between the
    /// scripts that use it, using the outputs and spent coins of each tx,
    /// and moves the invalid scripts to their new key. The valid script, if
    /// any, keeps the old key. If a script already has entries under its new
    /// key (e.g. from a node with the new compression but without this
    /// upgrade), they are merged.
    ///
    /// The legacy writer could leave inconsistent entries for keys shared by
    /// several scripts, especially when disconnecting blocks. History
    /// entries whose tx doesn't exist anymore or doesn't use the key are
    /// dropped, UTXOs are attributed from the tx that created them (and
    /// dropped if it doesn't exist or doesn't pay to the key), and a warning
    /// is logged since history entries may have been lost.
    ///
    /// The writes are added to `batch`, so they can be committed atomically
    /// with the schema version.
    pub fn recompress_invalid_p2pk_scripts(
        &self,
        batch: &mut WriteBatch,
        script_group: &ScriptGroup,
        load_tx: impl Fn(u32, u32, u32) -> Result<Tx>,
        decompress_script: impl Fn(&[u8]) -> Result<Vec<u8>>,
        is_scripthash_index_enabled: bool,
        shutdown_requested: impl Fn() -> bool,
    ) -> Result<UpgradeOutcome> {
        let script_utxo_reader = ScriptUtxoReader::new(self.db)?;
        let block_reader = BlockReader::new(self.db)?;
        let tx_reader = TxReader::new(self.db)?;

        log!(
            "Upgrading the uncompressed P2PK script index. This may take a \
             few minutes on slow hardware\n"
        );
        let mut upgrades = Vec::new();
        let mut num_scanned = 0u64;
        let mut num_loaded_txs = 0u64;
        for key in self.legacy_keys()? {
            num_scanned += 1;
            if shutdown_requested() {
                log!("Cancelled upgrade\n");
                return Ok(UpgradeOutcome::Cancelled);
            }
            if num_scanned % 10000 == 0 {
                log!(
                    "Scanned {num_scanned} uncompressed P2PK scripts, found \
                     {} to upgrade\n",
                    upgrades.len(),
                );
            }

            let matches_key = |script: &Script| {
                legacy_uncompressed_p2pk_key(script.bytecode())
                    .is_some_and(|legacy_key| legacy_key.as_ref() == &*key)
            };
            let mut invalid_scripts = Vec::<InvalidScript>::new();
            // Index of each script in invalid_scripts: there's no limit to how
            // many invalid scripts can share a key.
            let mut invalid_script_idxs = HashMap::<Script, usize>::new();
            let mut valid_script = None;
            let load_tx_num = |tx_num: TxNum| -> Result<Option<Tx>> {
                let Some(block_tx) = tx_reader.tx_by_tx_num(tx_num)? else {
                    return Ok(None);
                };
                let block = block_reader
                    .by_height(block_tx.block_height)?
                    .ok_or(BlockNotFound(block_tx.block_height))?;
                Ok(Some(load_tx(
                    block.file_num,
                    block_tx.entry.data_pos,
                    block_tx.entry.undo_pos,
                )?))
            };

            let mut kept_tx_nums = Vec::new();
            let mut invalid_tx_nums = Vec::<(usize, TxNum)>::new();
            // Owner of each output with this key in the history
            let mut output_owners = BTreeMap::<DbOutpoint, Owner>::new();
            // Entries that the legacy writer left behind, e.g. when
            // disconnecting a block with several scripts sharing the key
            let mut num_inconsistencies = 0;
            let pages = self.member_pages(&key)?;
            for (_, tx_nums) in &pages {
                for &tx_num in tx_nums {
                    num_loaded_txs += 1;
                    if num_loaded_txs % 1000 == 0 && shutdown_requested() {
                        log!("Cancelled upgrade\n");
                        return Ok(UpgradeOutcome::Cancelled);
                    }
                    let Some(tx) = load_tx_num(tx_num)? else {
                        // The tx has been disconnected, drop the entry
                        num_inconsistencies += 1;
                        continue;
                    };
                    let outputs = tx
                        .outputs
                        .iter()
                        .enumerate()
                        .map(|(out_idx, output)| (Some(out_idx), output));
                    let spent_outputs = tx
                        .inputs
                        .iter()
                        .filter_map(|input| input.coin.as_ref())
                        .map(|coin| (None, &coin.output));
                    let mut is_in_tx = false;
                    for (out_idx, output) in outputs.chain(spent_outputs) {
                        if !matches_key(&output.script) {
                            continue;
                        }
                        is_in_tx = true;
                        let owner = owner_of(
                            script_group,
                            &mut invalid_scripts,
                            &mut invalid_script_idxs,
                            &mut valid_script,
                            &output.script,
                        );
                        match owner {
                            Owner::Valid => kept_tx_nums.push(tx_num),
                            Owner::Invalid(script_idx) => {
                                invalid_tx_nums.push((script_idx, tx_num))
                            }
                        }
                        if let Some(out_idx) = out_idx {
                            let outpoint = DbOutpoint {
                                tx_num,
                                out_idx: out_idx as u32,
                            };
                            output_owners.insert(outpoint, owner);
                        }
                    }
                    if !is_in_tx {
                        // The tx_num has been reused by a tx that doesn't use
                        // this key after a disconnect, drop the entry
                        num_inconsistencies += 1;
                    }
                }
            }

            let mut kept_utxos = Vec::new();
            for utxo in script_utxo_reader.utxos(&key)?.unwrap_or_default() {
                let owner = match output_owners.get(&utxo.outpoint) {
                    Some(&owner) => Some(owner),
                    None => {
                        // The history is missing the tx creating the UTXO,
                        // find its script from the tx itself.
                        num_inconsistencies += 1;
                        let owner = load_tx_num(utxo.outpoint.tx_num)?
                            .and_then(|tx| {
                                tx.outputs
                                    .get(utxo.outpoint.out_idx as usize)
                                    .cloned()
                            })
                            .filter(|output| matches_key(&output.script))
                            .map(|output| {
                                owner_of(
                                    script_group,
                                    &mut invalid_scripts,
                                    &mut invalid_script_idxs,
                                    &mut valid_script,
                                    &output.script,
                                )
                            });
                        // The creating tx is verified, restore its entry in
                        // the history.
                        let tx_num = utxo.outpoint.tx_num;
                        match owner {
                            Some(Owner::Valid) => kept_tx_nums.push(tx_num),
                            Some(Owner::Invalid(script_idx)) => {
                                invalid_tx_nums.push((script_idx, tx_num))
                            }
                            None => {}
                        }
                        owner
                    }
                };
                match owner {
                    Some(Owner::Invalid(script_idx)) => {
                        invalid_scripts[script_idx].utxos.push(utxo)
                    }
                    Some(Owner::Valid) => kept_utxos.push(utxo),
                    // The creating tx doesn't exist or doesn't pay to this
                    // key: no spend can remove the entry, drop it.
                    None => {}
                }
            }

            if invalid_scripts.is_empty() && num_inconsistencies == 0 {
                continue;
            }
            if num_inconsistencies > 0 {
                log!(
                    "Warning: script index entry {} had {num_inconsistencies} \
                     inconsistencies left by a previous version, which have \
                     been fixed. Its history may be incomplete, use \
                     -chronikreindex to rebuild it completely.\n",
                    hex::encode(&key),
                );
            }
            for (script_idx, tx_num) in invalid_tx_nums {
                invalid_scripts[script_idx].tx_nums.push(tx_num);
            }
            // When scripts sharing the key were in the same block, the legacy
            // writer could append a tx twice (if it uses several of them) and
            // out of order.
            kept_tx_nums.sort_unstable();
            kept_tx_nums.dedup();
            for entry in &mut invalid_scripts {
                entry.tx_nums.sort_unstable();
                entry.tx_nums.dedup();
                log!(
                    "Upgrading invalid P2PK script {}\n",
                    hex::encode(entry.script.bytecode()),
                );
            }
            upgrades.push(EntryUpgrade {
                old_key: key,
                old_page_keys: pages
                    .into_iter()
                    .map(|(page_key, _)| page_key)
                    .collect(),
                valid_script,
                invalid_scripts,
                kept_tx_nums,
                kept_utxos,
            });
        }

        // The scan can take a while, check again before staging the writes
        if shutdown_requested() {
            log!("Cancelled upgrade\n");
            return Ok(UpgradeOutcome::Cancelled);
        }
        log!(
            "Scanned {num_scanned} uncompressed P2PK scripts, upgrading {}\n",
            upgrades.len(),
        );
        for upgrade in upgrades {
            self.upgrade_entry(
                batch,
                script_group,
                upgrade,
                &decompress_script,
                is_scripthash_index_enabled,
            )?;
        }
        Ok(UpgradeOutcome::Done)
    }

    fn upgrade_entry(
        &self,
        batch: &mut WriteBatch,
        script_group: &ScriptGroup,
        upgrade: EntryUpgrade,
        decompress_script: &impl Fn(&[u8]) -> Result<Vec<u8>>,
        is_scripthash_index_enabled: bool,
    ) -> Result<()> {
        let EntryUpgrade {
            old_key,
            old_page_keys,
            valid_script,
            invalid_scripts,
            kept_tx_nums,
            kept_utxos,
        } = upgrade;
        let script_utxo_reader = ScriptUtxoReader::new(self.db)?;

        // Remove the old entry, what's kept is written back below
        for page_key in old_page_keys {
            batch.delete_cf(self.cf_script_history, page_key);
        }
        batch.delete_cf(self.cf_script_history_num_txs, &old_key);
        batch.delete_cf(self.cf_script_utxo, &old_key);

        for InvalidScript {
            script,
            mut tx_nums,
            mut utxos,
        } in invalid_scripts
        {
            let new_key = script_group.ser_member(&&script);
            assert_ne!(new_key.as_ref(), &*old_key);

            // Merge with what has already been indexed under the new key.
            // Only the fixed writer used the new key, for this script alone,
            // so its entries are trusted. Delete its pages, put_entry writes
            // them back, so that no page is left beyond the merged history.
            for (page_key, page_tx_nums) in self.member_pages(&new_key)? {
                batch.delete_cf(self.cf_script_history, page_key);
                tx_nums.extend(page_tx_nums);
            }
            tx_nums.sort_unstable();
            tx_nums.dedup();
            utxos.extend(
                script_utxo_reader.utxos(&new_key)?.unwrap_or_default(),
            );
            utxos.sort_unstable_by_key(|utxo| utxo.outpoint);
            utxos.dedup_by_key(|utxo| utxo.outpoint);
            self.put_entry(batch, &new_key, &tx_nums, utxos)?;

            // The hash of the script pointed to the old key
            let hash = Sha256::digest(script.bytecode()).to_be_bytes();
            if is_scripthash_index_enabled {
                batch.put_cf(self.cf_scripthash, hash, &new_key);
            } else {
                batch.delete_cf(self.cf_scripthash, hash);
            }
        }

        // Write back what stays under the old key
        self.put_entry(batch, &old_key, &kept_tx_nums, kept_utxos)?;
        if let Some(valid_script) = &valid_script {
            // The old key is still used by the valid script. The legacy writer
            // only added its hash if no other script used the key before, so
            // add it.
            if is_scripthash_index_enabled {
                batch.put_cf(
                    self.cf_scripthash,
                    Sha256::digest(valid_script.bytecode()).to_be_bytes(),
                    &old_key,
                );
            }
            return Ok(());
        }

        // A scripthash reindex wrote the hash of the decompressed old key,
        // pointing to the old key. That's the valid P2PK script with the same
        // x, or the empty script if x isn't on the curve. No valid script uses
        // the old key, so remove it.
        let decompressed = decompress_script(&old_key)?;
        let hash = Sha256::digest(&decompressed).to_be_bytes();
        if let Some(value) = self.db.get(self.cf_scripthash, hash)? {
            if value.as_ref() == &*old_key {
                batch.delete_cf(self.cf_scripthash, hash);
            }
        }
        // If the decompressed script has its own entry in the index, point
        // its hash back to it.
        let decompressed = Script::new(decompressed.into());
        let decompressed_key = script_group.ser_member(&&decompressed);
        if is_scripthash_index_enabled
            && decompressed_key.as_ref() != &*old_key
            && self
                .db
                .get(self.cf_script_history_num_txs, &decompressed_key)?
                .is_some()
        {
            batch.put_cf(self.cf_scripthash, hash, &decompressed_key);
        }
        Ok(())
    }

    /// All the keys of uncompressed P2PK scripts, i.e. starting with 0x04 or
    /// 0x05 (no other compressed script starts with these bytes).
    ///
    /// Looks at the history pages and UTXOs too, not just num_txs: the legacy
    /// writer could leave history pages without num_txs when disconnecting
    /// blocks.
    fn legacy_keys(&self) -> Result<BTreeSet<Box<[u8]>>> {
        let mut keys = BTreeSet::new();
        for (cf, suffix_len) in [
            (self.cf_script_history_num_txs, 0),
            // Page keys are member_ser || page_num (u32)
            (self.cf_script_history, 4),
            (self.cf_script_utxo, 0),
        ] {
            let iterator =
                self.db.iterator(cf, &[0x04], rocksdb::Direction::Forward);
            for entry in iterator {
                let (key, _) = entry?;
                if key[0] > 0x05 {
                    break;
                }
                if key.len() > suffix_len {
                    keys.insert(key[..key.len() - suffix_len].into());
                }
            }
        }
        Ok(keys)
    }

    /// All the history pages stored for the member, with their keys.
    ///
    /// Doesn't rely on num_txs: for keys shared by several scripts, the legacy
    /// writer could write more txs than num_txs counts.
    fn member_pages(&self, member_ser: &[u8]) -> Result<Vec<HistoryPage>> {
        let mut pages = Vec::new();
        let iterator = self.db.iterator(
            self.cf_script_history,
            &key_for_member_page(member_ser, 0),
            rocksdb::Direction::Forward,
        );
        for entry in iterator {
            let (page_key, value) = entry?;
            if !page_key.starts_with(member_ser) {
                break;
            }
            // Page keys are member_ser || page_num (u32), skip longer members
            if page_key.len() != member_ser.len() + 4 {
                continue;
            }
            pages.push((page_key, db_deserialize_vec::<TxNum>(&value)?));
        }
        Ok(pages)
    }

    /// Write the history pages, num_txs and UTXOs of a script, replacing
    /// existing ones (the caller must delete extra pages). Empty parts are
    /// not written.
    fn put_entry(
        &self,
        batch: &mut WriteBatch,
        key: &[u8],
        tx_nums: &[TxNum],
        utxos: Vec<DbGroupUtxo<ScriptGroup>>,
    ) -> Result<()> {
        let page_size = ScriptGroup::tx_history_conf().page_size as usize;
        for (page_num, page_tx_nums) in tx_nums.chunks(page_size).enumerate() {
            batch.put_cf(
                self.cf_script_history,
                key_for_member_page(key, page_num as u32),
                db_serialize_vec(page_tx_nums.iter().copied())?,
            );
        }
        if !tx_nums.is_empty() {
            batch.put_cf(
                self.cf_script_history_num_txs,
                key,
                (tx_nums.len() as u32).to_be_bytes(),
            );
        }
        if !utxos.is_empty() {
            batch.put_cf(self.cf_script_utxo, key, db_serialize_vec(utxos)?);
        }
        Ok(())
    }
}

/// Which script of the legacy key the script is, adding it to
/// `invalid_scripts` if it's a new invalid one.
fn owner_of(
    script_group: &ScriptGroup,
    invalid_scripts: &mut Vec<InvalidScript>,
    invalid_script_idxs: &mut HashMap<Script, usize>,
    valid_script: &mut Option<Script>,
    script: &Script,
) -> Owner {
    if is_valid_p2pk(script_group, script) {
        // Only one valid script per key: y is determined by x and its parity.
        *valid_script = Some(script.clone());
        return Owner::Valid;
    }
    let script_idx =
        *invalid_script_idxs
            .entry(script.clone())
            .or_insert_with(|| {
                invalid_scripts.push(InvalidScript {
                    script: script.clone(),
                    tx_nums: vec![],
                    utxos: vec![],
                });
                invalid_scripts.len() - 1
            });
    Owner::Invalid(script_idx)
}

/// Whether the script is compressed to its legacy key, i.e. it's an
/// uncompressed P2PK script with a valid pubkey.
fn is_valid_p2pk(script_group: &ScriptGroup, script: &Script) -> bool {
    legacy_uncompressed_p2pk_key(script.bytecode())
        .is_some_and(|key| script_group.ser_member(&script).as_ref() == key)
}

impl std::fmt::Debug for UpgradeWriter<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("UpgradeWriter")
            .field("db", &self.db)
            .finish_non_exhaustive()
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use abc_rust_error::Result;
    use bitcoinsuite_core::{
        hash::{Hashed, Sha256},
        script::Script,
        tx::{Coin, Tx, TxId, TxInput, TxMut, TxOutput},
    };
    use rocksdb::WriteBatch;

    use crate::{
        data::DbOutpoint,
        db::{
            Db, CF_SCRIPTHASH, CF_SCRIPT_HISTORY, CF_SCRIPT_HISTORY_NUM_TXS,
            CF_SCRIPT_UTXO,
        },
        group::Group,
        groups::{ScriptGroup, ScriptHistoryWriter, ScriptUtxoWriter},
        index_tx::prepare_indexed_txs,
        io::{
            key_for_member_page, upgrade::legacy_uncompressed_p2pk_key,
            BlockTxs, BlockWriter, DbBlock, GroupHistoryMemData,
            GroupHistorySettings, GroupUtxoMemData, TxEntry, TxNum, TxWriter,
            TxsMemData, UpgradeOutcome, UpgradeWriter, UtxoEntry,
        },
        ser::{db_deserialize_vec, db_serialize_vec},
    };

    /// Uncompressed generator point
    const G: [u8; 65] = [
        0x04, 0x79, 0xbe, 0x66, 0x7e, 0xf9, 0xdc, 0xbb, 0xac, 0x55, 0xa0, 0x62,
        0x95, 0xce, 0x87, 0x0b, 0x07, 0x02, 0x9b, 0xfc, 0xdb, 0x2d, 0xce, 0x28,
        0xd9, 0x59, 0xf2, 0x81, 0x5b, 0x16, 0xf8, 0x17, 0x98, 0x48, 0x3a, 0xda,
        0x77, 0x26, 0xa3, 0xc4, 0x65, 0x5d, 0xa4, 0xfb, 0xfc, 0x0e, 0x11, 0x08,
        0xa8, 0xfd, 0x17, 0xb4, 0x48, 0xa6, 0x85, 0x54, 0x19, 0x9c, 0x47, 0xd0,
        0x8f, 0xfb, 0x10, 0xd4, 0xb8,
    ];

    const PAGE_SIZE: usize = 1000;

    /// Only G is considered a valid uncompressed pubkey
    fn script_group() -> ScriptGroup {
        ScriptGroup::new(|pubkey| pubkey.0 == G)
    }

    fn p2pk(pubkey: &[u8; 65]) -> Script {
        Script::new([&[0x41], pubkey.as_ref(), &[0xac]].concat().into())
    }

    fn invalid_p2pk(byte: u8) -> Script {
        let mut pubkey = [byte; 65];
        pubkey[0] = 0x04;
        p2pk(&pubkey)
    }

    fn sha(data: &[u8]) -> [u8; 32] {
        Sha256::digest(data).to_be_bytes()
    }

    fn utxo(tx_num: TxNum, out_idx: u32) -> UtxoEntry<i64> {
        UtxoEntry {
            outpoint: DbOutpoint { tx_num, out_idx },
            data: 546,
        }
    }

    fn key(script: &Script) -> Vec<u8> {
        script_group().ser_member(&script).to_vec()
    }

    fn legacy_key(script: &Script) -> Vec<u8> {
        legacy_uncompressed_p2pk_key(script.bytecode())
            .unwrap()
            .to_vec()
    }

    struct TestDb {
        db: Db,
        txs: HashMap<u32, Tx>,
        next_tx_num: TxNum,
    }

    impl TestDb {
        /// Add a tx in its own block, return its tx_num
        fn add_tx(
            &mut self,
            outputs: Vec<Script>,
            spent_scripts: Vec<Script>,
        ) -> Result<TxNum> {
            let tx_num = self.next_tx_num;
            self.next_tx_num += 1;
            let tx = Tx::with_txid(
                TxId::from(Sha256::digest(tx_num.to_be_bytes()).to_be_bytes()),
                TxMut {
                    version: 1,
                    inputs: spent_scripts
                        .into_iter()
                        .map(|script| TxInput {
                            coin: Some(Coin {
                                output: TxOutput { sats: 546, script },
                                ..Default::default()
                            }),
                            ..Default::default()
                        })
                        .collect(),
                    outputs: outputs
                        .into_iter()
                        .map(|script| TxOutput { sats: 546, script })
                        .collect(),
                    locktime: 0,
                },
            );
            let height = tx_num as i32;
            let data_pos = 1000 + tx_num as u32;
            let mut batch = WriteBatch::default();
            BlockWriter::new(&self.db)?.insert(
                &mut batch,
                &DbBlock {
                    height,
                    file_num: 7,
                    ..Default::default()
                },
            )?;
            TxWriter::new(&self.db)?.insert(
                &mut batch,
                &BlockTxs {
                    block_height: height,
                    txs: vec![TxEntry {
                        txid: tx.txid(),
                        data_pos,
                        ..Default::default()
                    }],
                },
                &mut TxsMemData::default(),
            )?;
            self.db.write_batch(batch)?;
            self.txs.insert(data_pos, tx);
            Ok(tx_num)
        }

        /// Write the script index entries like the indexer does
        fn put_entry(
            &self,
            key: &[u8],
            tx_nums: &[TxNum],
            utxos: &[UtxoEntry<i64>],
        ) -> Result<()> {
            let mut batch = WriteBatch::default();
            for (page_num, page) in tx_nums.chunks(PAGE_SIZE).enumerate() {
                batch.put_cf(
                    self.db.cf(CF_SCRIPT_HISTORY)?,
                    key_for_member_page(key, page_num as u32),
                    db_serialize_vec(page.iter().copied())?,
                );
            }
            batch.put_cf(
                self.db.cf(CF_SCRIPT_HISTORY_NUM_TXS)?,
                key,
                (tx_nums.len() as u32).to_be_bytes(),
            );
            if !utxos.is_empty() {
                batch.put_cf(
                    self.db.cf(CF_SCRIPT_UTXO)?,
                    key,
                    db_serialize_vec(utxos.iter().cloned())?,
                );
            }
            self.db.write_batch(batch)?;
            Ok(())
        }

        fn put(&self, cf: &str, key: &[u8], value: &[u8]) -> Result<()> {
            let mut batch = WriteBatch::default();
            batch.put_cf(self.db.cf(cf)?, key, value);
            self.db.write_batch(batch)?;
            Ok(())
        }

        fn get(&self, cf: &str, key: &[u8]) -> Result<Option<Vec<u8>>> {
            Ok(self.db.get(self.db.cf(cf)?, key)?.map(|v| v.to_vec()))
        }

        /// All the history of the key, checking num_txs and the page sizes
        fn history(&self, key: &[u8]) -> Result<Option<Vec<TxNum>>> {
            let Some(num_txs) = self.get(CF_SCRIPT_HISTORY_NUM_TXS, key)?
            else {
                assert_eq!(
                    self.get(CF_SCRIPT_HISTORY, &key_for_member_page(key, 0))?,
                    None,
                );
                return Ok(None);
            };
            let num_txs = u32::from_be_bytes(num_txs.try_into().unwrap());
            let mut tx_nums = Vec::new();
            let mut page_sizes = Vec::new();
            for page_num in 0.. {
                let Some(page) = self.get(
                    CF_SCRIPT_HISTORY,
                    &key_for_member_page(key, page_num),
                )?
                else {
                    break;
                };
                let page = db_deserialize_vec::<TxNum>(&page)?;
                page_sizes.push(page.len());
                tx_nums.extend(page);
            }
            // Only the last page can be partial
            let (last, full) = page_sizes.split_last().unwrap();
            assert!(full.iter().all(|&size| size == PAGE_SIZE));
            assert!((1..=PAGE_SIZE).contains(last));
            assert_eq!(tx_nums.len(), num_txs as usize);
            Ok(Some(tx_nums))
        }

        fn utxos(&self, key: &[u8]) -> Result<Option<Vec<UtxoEntry<i64>>>> {
            self.get(CF_SCRIPT_UTXO, key)?
                .map(|value| db_deserialize_vec(&value))
                .transpose()
        }

        /// Index the txs as a block with the real history and UTXO writers,
        /// compressing like before schema version 14 (all uncompressed
        /// pubkeys are considered valid).
        fn legacy_index_block(
            &self,
            tx_nums: &[TxNum],
            is_scripthash_index_enabled: bool,
        ) -> Result<()> {
            let legacy_group = ScriptGroup::new(|_| true);
            let txs = tx_nums
                .iter()
                .map(|&tx_num| self.txs[&(1000 + tx_num as u32)].clone())
                .collect::<Vec<_>>();
            let index_txs = prepare_indexed_txs(&self.db, tx_nums[0], &txs)?;
            let mut batch = WriteBatch::default();
            ScriptHistoryWriter::new(&self.db, legacy_group.clone())?.insert(
                &mut batch,
                &index_txs,
                &(),
                &mut GroupHistoryMemData::new(GroupHistorySettings {
                    is_member_hash_index_enabled: is_scripthash_index_enabled,
                }),
            )?;
            ScriptUtxoWriter::new(&self.db, legacy_group)?.insert(
                &mut batch,
                &index_txs,
                &(),
                &mut GroupUtxoMemData::default(),
            )?;
            self.db.write_batch(batch)?;
            Ok(())
        }

        /// Disconnect the txs indexed with [`Self::legacy_index_block`], with
        /// the real history and UTXO writers, and delete their tx records.
        /// The tx_nums are then reused by the next [`Self::add_tx`].
        fn legacy_disconnect_block(
            &mut self,
            tx_nums: &[TxNum],
            is_scripthash_index_enabled: bool,
        ) -> Result<()> {
            self.disconnect_block(
                ScriptGroup::new(|_| true),
                tx_nums,
                is_scripthash_index_enabled,
            )
        }

        /// Disconnect the txs with the history and UTXO writers of the given
        /// group, and delete their tx records.
        fn disconnect_block(
            &mut self,
            legacy_group: ScriptGroup,
            tx_nums: &[TxNum],
            is_scripthash_index_enabled: bool,
        ) -> Result<()> {
            let txs = tx_nums
                .iter()
                .map(|&tx_num| self.txs[&(1000 + tx_num as u32)].clone())
                .collect::<Vec<_>>();
            let index_txs = prepare_indexed_txs(&self.db, tx_nums[0], &txs)?;
            let mut batch = WriteBatch::default();
            ScriptHistoryWriter::new(&self.db, legacy_group.clone())?.delete(
                &mut batch,
                &index_txs,
                &(),
                &mut GroupHistoryMemData::new(GroupHistorySettings {
                    is_member_hash_index_enabled: is_scripthash_index_enabled,
                }),
            )?;
            ScriptUtxoWriter::new(&self.db, legacy_group)?.delete(
                &mut batch,
                &index_txs,
                &(),
                &mut GroupUtxoMemData::default(),
            )?;
            for (&tx_num, tx) in tx_nums.iter().zip(&txs) {
                TxWriter::new(&self.db)?.delete(
                    &mut batch,
                    &BlockTxs {
                        block_height: tx_num as i32,
                        txs: vec![TxEntry {
                            txid: tx.txid(),
                            data_pos: 1000 + tx_num as u32,
                            ..Default::default()
                        }],
                    },
                    &mut TxsMemData::default(),
                )?;
                BlockWriter::new(&self.db)?.delete(
                    &mut batch,
                    &DbBlock {
                        height: tx_num as i32,
                        file_num: 7,
                        ..Default::default()
                    },
                )?;
            }
            self.db.write_batch(batch)?;
            self.next_tx_num = tx_nums[0];
            Ok(())
        }

        fn scripthash(&self, script: &Script) -> Result<Option<Vec<u8>>> {
            self.get(CF_SCRIPTHASH, &sha(script.bytecode()))
        }

        fn upgrade(
            &self,
            is_scripthash_index_enabled: bool,
            shutdown: bool,
        ) -> Result<UpgradeOutcome> {
            self.upgrade_with(is_scripthash_index_enabled, || shutdown)
        }

        fn upgrade_with(
            &self,
            is_scripthash_index_enabled: bool,
            shutdown_requested: impl Fn() -> bool,
        ) -> Result<UpgradeOutcome> {
            let mut batch = WriteBatch::default();
            let outcome = UpgradeWriter::new(&self.db)?
                .recompress_invalid_p2pk_scripts(
                    &mut batch,
                    &script_group(),
                    |file_num, data_pos, _| {
                        assert_eq!(file_num, 7);
                        Ok(self.txs[&data_pos].clone())
                    },
                    // Like DecompressScript: the valid P2PK for G's key, and
                    // an empty script if x isn't on the curve.
                    |key| {
                        Ok(match key {
                            [0x04, x @ ..] if x == &G[1..33] => {
                                p2pk(&G).bytecode().to_vec()
                            }
                            _ => vec![],
                        })
                    },
                    is_scripthash_index_enabled,
                    shutdown_requested,
                )?;
            self.db.write_batch(batch)?;
            Ok(outcome)
        }
    }

    fn new_test_db(tempdir: &tempdir::TempDir) -> Result<TestDb> {
        Ok(TestDb {
            db: Db::open(tempdir.path())?,
            txs: HashMap::new(),
            next_tx_num: 0,
        })
    }

    #[test]
    fn test_recompress_invalid_p2pk_scripts() -> Result<()> {
        abc_rust_error::install();
        for is_scripthash_index_enabled in [true, false] {
            check_single_invalid_script(is_scripthash_index_enabled)?;
            check_shared_with_valid_script(is_scripthash_index_enabled)?;
            check_shared_invalid_scripts(is_scripthash_index_enabled)?;
            check_already_under_new_key(is_scripthash_index_enabled)?;
            check_new_key_extra_page(is_scripthash_index_enabled)?;
            check_unattributed(is_scripthash_index_enabled)?;
            check_legacy_writer(is_scripthash_index_enabled)?;
            check_legacy_writer_page_overflow(is_scripthash_index_enabled)?;
            check_stale_utxos(is_scripthash_index_enabled)?;
            for disconnect_before_upgrade in [false, true] {
                check_legacy_disconnect(
                    is_scripthash_index_enabled,
                    disconnect_before_upgrade,
                )?;
            }
        }
        check_reindex_member_hash()?;
        check_shutdown_during_scan()?;
        Ok(())
    }

    fn check_single_invalid_script(
        is_scripthash_index_enabled: bool,
    ) -> Result<()> {
        let tempdir = tempdir::TempDir::new("chronik-db--upgrade")?;
        let mut t = new_test_db(&tempdir)?;

        // Valid P2PK script, must be left untouched
        let valid_script = p2pk(&G);
        let valid_key = legacy_key(&valid_script);
        assert_eq!(key(&valid_script), valid_key);
        let tx_valid = t.add_tx(vec![valid_script.clone()], vec![])?;
        t.put_entry(&valid_key, &[tx_valid], &[utxo(tx_valid, 0)])?;
        t.put(CF_SCRIPTHASH, &sha(valid_script.bytecode()), &valid_key)?;

        // Empty script, has the scripthash entry taken by the invalid
        // script below (via a scripthash reindex).
        let empty_key = key(&Script::default());
        let tx_empty = t.add_tx(vec![Script::default()], vec![])?;
        t.put_entry(&empty_key, &[tx_empty], &[])?;

        // Invalid P2PK script, alone under its legacy key
        let invalid_script = invalid_p2pk(0x11);
        let old_key = legacy_key(&invalid_script);
        let new_key = key(&invalid_script);
        assert_ne!(old_key, new_key);
        let tx_invalid = t.add_tx(vec![invalid_script.clone()], vec![])?;
        t.put_entry(&old_key, &[tx_invalid], &[utxo(tx_invalid, 0)])?;
        t.put(CF_SCRIPTHASH, &sha(invalid_script.bytecode()), &old_key)?;
        t.put(CF_SCRIPTHASH, &sha(&[]), &old_key)?;

        // Shutdown requested: nothing is changed
        assert_eq!(
            t.upgrade(is_scripthash_index_enabled, true)?,
            UpgradeOutcome::Cancelled,
        );
        assert_eq!(t.history(&old_key)?, Some(vec![tx_invalid]));

        for _ in 0..2 {
            // Upgrading again is a no-op
            assert_eq!(
                t.upgrade(is_scripthash_index_enabled, false)?,
                UpgradeOutcome::Done,
            );

            // Invalid script moved to its new key
            assert_eq!(t.history(&old_key)?, None);
            assert_eq!(t.utxos(&old_key)?, None);
            assert_eq!(t.history(&new_key)?, Some(vec![tx_invalid]));
            assert_eq!(t.utxos(&new_key)?, Some(vec![utxo(tx_invalid, 0)]));

            // Scripthash index fixed
            if is_scripthash_index_enabled {
                assert_eq!(
                    t.scripthash(&invalid_script)?,
                    Some(new_key.clone())
                );
                assert_eq!(
                    t.get(CF_SCRIPTHASH, &sha(&[]))?,
                    Some(empty_key.clone())
                );
            } else {
                assert_eq!(t.scripthash(&invalid_script)?, None);
                assert_eq!(t.get(CF_SCRIPTHASH, &sha(&[]))?, None);
            }

            // Valid and empty scripts untouched
            assert_eq!(t.history(&valid_key)?, Some(vec![tx_valid]));
            assert_eq!(t.utxos(&valid_key)?, Some(vec![utxo(tx_valid, 0)]));
            assert_eq!(t.scripthash(&valid_script)?, Some(valid_key.clone()));
            assert_eq!(t.history(&empty_key)?, Some(vec![tx_empty]));
        }
        Ok(())
    }

    fn check_shared_with_valid_script(
        is_scripthash_index_enabled: bool,
    ) -> Result<()> {
        let tempdir = tempdir::TempDir::new("chronik-db--upgrade")?;
        let mut t = new_test_db(&tempdir)?;

        // An invalid script with the same x and parity of y as G shares the
        // key of the valid script
        let valid_script = p2pk(&G);
        let mut shared_pk = G;
        shared_pk[64] ^= 0x02;
        let shared_script = p2pk(&shared_pk);
        let old_key = legacy_key(&valid_script);
        assert_eq!(legacy_key(&shared_script), old_key);
        let new_key = key(&shared_script);
        let other = invalid_p2pk(0x33);

        // Enough txs for the valid script to fill the first page of the old
        // key, so the shared script's txs make it use a second page.
        let mut valid_txs = Vec::new();
        let mut valid_utxos = Vec::new();
        for _ in 0..PAGE_SIZE - 3 {
            let tx_num = t.add_tx(vec![valid_script.clone()], vec![])?;
            valid_txs.push(tx_num);
            valid_utxos.push(utxo(tx_num, 0));
        }
        let tx_shared =
            t.add_tx(vec![other.clone(), shared_script.clone()], vec![])?;
        let tx_both = t.add_tx(
            vec![shared_script.clone(), valid_script.clone()],
            vec![],
        )?;
        // Spends a valid output, creates a shared one
        let tx_spend =
            t.add_tx(vec![shared_script.clone()], vec![valid_script.clone()])?;
        let tx_shared2 = t.add_tx(vec![shared_script.clone()], vec![])?;
        let tx_valid2 = t.add_tx(vec![valid_script.clone()], vec![])?;
        valid_utxos.remove(0);
        valid_utxos.push(utxo(tx_both, 1));
        valid_utxos.push(utxo(tx_valid2, 0));
        let shared_utxos = vec![
            utxo(tx_shared, 1),
            utxo(tx_both, 0),
            utxo(tx_spend, 0),
            utxo(tx_shared2, 0),
        ];

        let mut all_txs = valid_txs.clone();
        all_txs.extend([tx_shared, tx_both, tx_spend, tx_shared2, tx_valid2]);
        let mut all_utxos = valid_utxos.clone();
        all_utxos.extend(shared_utxos.clone());
        t.put_entry(&old_key, &all_txs, &all_utxos)?;
        assert_eq!(t.history(&old_key)?.unwrap().len(), PAGE_SIZE + 2);
        t.put(CF_SCRIPTHASH, &sha(valid_script.bytecode()), &old_key)?;
        t.put(CF_SCRIPTHASH, &sha(shared_script.bytecode()), &old_key)?;

        assert_eq!(
            t.upgrade(is_scripthash_index_enabled, false)?,
            UpgradeOutcome::Done,
        );

        // The valid script keeps its txs (including the spending tx), on a
        // single page
        let mut expected_valid_txs = valid_txs.clone();
        expected_valid_txs.extend([tx_both, tx_spend, tx_valid2]);
        assert_eq!(expected_valid_txs.len(), PAGE_SIZE);
        assert_eq!(t.history(&old_key)?, Some(expected_valid_txs));
        let mut utxos = t.utxos(&old_key)?.unwrap();
        utxos.sort_by_key(|utxo| utxo.outpoint);
        assert_eq!(utxos, valid_utxos);
        assert_eq!(t.scripthash(&valid_script)?, Some(old_key.clone()));

        // The shared script has its own entry
        assert_eq!(
            t.history(&new_key)?,
            Some(vec![tx_shared, tx_both, tx_spend, tx_shared2]),
        );
        assert_eq!(t.utxos(&new_key)?, Some(shared_utxos));
        if is_scripthash_index_enabled {
            assert_eq!(t.scripthash(&shared_script)?, Some(new_key.clone()));
        } else {
            assert_eq!(t.scripthash(&shared_script)?, None);
        }

        // Unrelated script not indexed by the upgrade
        assert_eq!(t.history(&key(&other))?, None);
        Ok(())
    }

    fn check_shared_invalid_scripts(
        is_scripthash_index_enabled: bool,
    ) -> Result<()> {
        let tempdir = tempdir::TempDir::new("chronik-db--upgrade")?;
        let mut t = new_test_db(&tempdir)?;

        // Two invalid scripts with the same x and parity of y
        let script1 = invalid_p2pk(0x11);
        let mut bytecode = script1.bytecode().to_vec();
        bytecode[65] ^= 0x02;
        let script2 = Script::new(bytecode.into());
        let old_key = legacy_key(&script1);
        assert_eq!(legacy_key(&script2), old_key);

        let tx1 = t.add_tx(vec![script1.clone()], vec![])?;
        let tx2 = t.add_tx(vec![script2.clone(), script1.clone()], vec![])?;
        t.put_entry(&old_key, &[tx1, tx2], &[utxo(tx1, 0), utxo(tx2, 0)])?;
        t.put(CF_SCRIPTHASH, &sha(script1.bytecode()), &old_key)?;
        t.put(CF_SCRIPTHASH, &sha(&[]), &old_key)?;

        assert_eq!(
            t.upgrade(is_scripthash_index_enabled, false)?,
            UpgradeOutcome::Done,
        );
        assert_eq!(t.history(&old_key)?, None);
        assert_eq!(t.utxos(&old_key)?, None);
        assert_eq!(t.history(&key(&script1))?, Some(vec![tx1, tx2]));
        assert_eq!(t.utxos(&key(&script1))?, Some(vec![utxo(tx1, 0)]));
        assert_eq!(t.history(&key(&script2))?, Some(vec![tx2]));
        assert_eq!(t.utxos(&key(&script2))?, Some(vec![utxo(tx2, 0)]));
        // The empty script isn't indexed, so its hash is just removed
        assert_eq!(t.get(CF_SCRIPTHASH, &sha(&[]))?, None);
        if is_scripthash_index_enabled {
            assert_eq!(t.scripthash(&script1)?, Some(key(&script1)));
            assert_eq!(t.scripthash(&script2)?, Some(key(&script2)));
        } else {
            assert_eq!(t.scripthash(&script1)?, None);
            assert_eq!(t.scripthash(&script2)?, None);
        }
        Ok(())
    }

    fn check_already_under_new_key(
        is_scripthash_index_enabled: bool,
    ) -> Result<()> {
        let tempdir = tempdir::TempDir::new("chronik-db--upgrade")?;
        let mut t = new_test_db(&tempdir)?;

        // An invalid script already indexed under its new key, by a node with
        // the new compression but not the upgrade: the histories are merged.
        let script = invalid_p2pk(0x22);
        let old_key = legacy_key(&script);
        let new_key = key(&script);
        let tx_old = t.add_tx(vec![script.clone()], vec![])?;
        let tx_new = t.add_tx(vec![script.clone()], vec![])?;
        t.put_entry(&old_key, &[tx_old], &[utxo(tx_old, 0)])?;
        t.put_entry(&new_key, &[tx_new], &[utxo(tx_new, 0)])?;
        t.put(CF_SCRIPTHASH, &sha(script.bytecode()), &new_key)?;

        assert_eq!(
            t.upgrade(is_scripthash_index_enabled, false)?,
            UpgradeOutcome::Done,
        );
        assert_eq!(t.history(&old_key)?, None);
        assert_eq!(t.utxos(&old_key)?, None);
        assert_eq!(t.history(&new_key)?, Some(vec![tx_old, tx_new]));
        assert_eq!(
            t.utxos(&new_key)?,
            Some(vec![utxo(tx_old, 0), utxo(tx_new, 0)]),
        );
        if is_scripthash_index_enabled {
            assert_eq!(t.scripthash(&script)?, Some(new_key.clone()));
        } else {
            assert_eq!(t.scripthash(&script)?, None);
        }
        Ok(())
    }

    fn check_new_key_extra_page(
        is_scripthash_index_enabled: bool,
    ) -> Result<()> {
        let tempdir = tempdir::TempDir::new("chronik-db--upgrade")?;
        let mut t = new_test_db(&tempdir)?;

        // The new key has a page beyond its num_txs, with a duplicate entry:
        // the merged history fits in one page, the extra page is deleted.
        let script = invalid_p2pk(0x22);
        let old_key = legacy_key(&script);
        let new_key = key(&script);
        let tx_old = t.add_tx(vec![script.clone()], vec![])?;
        let tx_new = t.add_tx(vec![script.clone()], vec![])?;
        t.put_entry(&old_key, &[tx_old], &[])?;
        t.put_entry(&new_key, &[tx_new], &[])?;
        t.put(
            CF_SCRIPT_HISTORY,
            &key_for_member_page(&new_key, 1),
            &db_serialize_vec([tx_new])?,
        )?;

        assert_eq!(
            t.upgrade(is_scripthash_index_enabled, false)?,
            UpgradeOutcome::Done,
        );
        assert_eq!(
            t.get(CF_SCRIPT_HISTORY, &key_for_member_page(&new_key, 1))?,
            None,
        );
        assert_eq!(t.history(&new_key)?, Some(vec![tx_old, tx_new]));
        assert_eq!(t.history(&old_key)?, None);
        Ok(())
    }

    fn check_unattributed(is_scripthash_index_enabled: bool) -> Result<()> {
        let tempdir = tempdir::TempDir::new("chronik-db--upgrade")?;
        let mut t = new_test_db(&tempdir)?;
        let script = invalid_p2pk(0x11);
        let old_key = legacy_key(&script);

        // A tx in the history that doesn't use the script and one that
        // doesn't exist, and a UTXO for an output that doesn't exist: they are
        // dropped.
        let tx = t.add_tx(vec![script.clone()], vec![])?;
        let tx_unrelated = t.add_tx(vec![Script::default()], vec![])?;
        let tx_missing = 1234;
        t.put_entry(
            &old_key,
            &[tx, tx_unrelated, tx_missing],
            &[utxo(tx, 0), utxo(tx, 1)],
        )?;
        // A scripthash reindex mapped the hash of the empty script (the
        // decompressed old key) to the old key.
        t.put(CF_SCRIPTHASH, &sha(&[]), &old_key)?;
        assert_eq!(
            t.upgrade(is_scripthash_index_enabled, false)?,
            UpgradeOutcome::Done,
        );
        assert_eq!(t.history(&key(&script))?, Some(vec![tx]));
        assert_eq!(t.utxos(&key(&script))?, Some(vec![utxo(tx, 0)]));
        assert_eq!(t.history(&old_key)?, None);
        assert_eq!(t.utxos(&old_key)?, None);
        // No valid script uses the old key, so the stale hash is removed
        assert_eq!(t.get(CF_SCRIPTHASH, &sha(&[]))?, None);
        Ok(())
    }

    fn check_legacy_writer(is_scripthash_index_enabled: bool) -> Result<()> {
        let tempdir = tempdir::TempDir::new("chronik-db--upgrade")?;
        let mut t = new_test_db(&tempdir)?;

        let valid_script = p2pk(&G);
        let mut shared_pk = G;
        shared_pk[64] ^= 0x02;
        let shared_script = p2pk(&shared_pk);
        let old_key = legacy_key(&valid_script);
        let new_key = key(&shared_script);

        let tx_shared = t.add_tx(vec![shared_script.clone()], vec![])?;
        let tx_a = t.add_tx(vec![valid_script.clone()], vec![])?;
        let tx_b = t.add_tx(
            vec![valid_script.clone(), shared_script.clone()],
            vec![],
        )?;
        let tx_c = t.add_tx(vec![shared_script.clone()], vec![])?;

        // First block only uses the invalid script
        t.legacy_index_block(&[tx_shared], is_scripthash_index_enabled)?;
        // Second block uses both, and one tx uses both
        t.legacy_index_block(&[tx_a, tx_b, tx_c], is_scripthash_index_enabled)?;

        // Both scripts are grouped separately but read the same num_txs, so
        // tx_b is in the page twice and num_txs is wrong. The hash of the
        // valid script isn't written, as the key already had txs.
        let page = db_deserialize_vec::<TxNum>(
            &t.get(CF_SCRIPT_HISTORY, &key_for_member_page(&old_key, 0))?
                .unwrap(),
        )?;
        let mut sorted_page = page.clone();
        sorted_page.sort_unstable();
        assert_eq!(sorted_page, vec![tx_shared, tx_a, tx_b, tx_b, tx_c]);
        assert_eq!(
            t.get(CF_SCRIPT_HISTORY_NUM_TXS, &old_key)?,
            Some(3u32.to_be_bytes().to_vec()),
        );
        assert_eq!(t.scripthash(&valid_script)?, None);

        assert_eq!(
            t.upgrade(is_scripthash_index_enabled, false)?,
            UpgradeOutcome::Done,
        );
        assert_eq!(t.history(&old_key)?, Some(vec![tx_a, tx_b]));
        assert_eq!(t.history(&new_key)?, Some(vec![tx_shared, tx_b, tx_c]));
        if is_scripthash_index_enabled {
            assert_eq!(t.scripthash(&valid_script)?, Some(old_key.clone()));
            assert_eq!(t.scripthash(&shared_script)?, Some(new_key.clone()));
        } else {
            assert_eq!(t.scripthash(&valid_script)?, None);
            assert_eq!(t.scripthash(&shared_script)?, None);
        }
        Ok(())
    }
    fn check_legacy_writer_page_overflow(
        is_scripthash_index_enabled: bool,
    ) -> Result<()> {
        let tempdir = tempdir::TempDir::new("chronik-db--upgrade")?;
        let mut t = new_test_db(&tempdir)?;

        let valid_script = p2pk(&G);
        // Same x and parity of y as G, and sorts before it
        let mut shared_pk = G;
        shared_pk[64] ^= 0x08;
        let shared_script = p2pk(&shared_pk);
        assert!(shared_script < valid_script);
        let old_key = legacy_key(&valid_script);
        assert_eq!(legacy_key(&shared_script), old_key);
        let new_key = key(&shared_script);

        // First block fills the first page except for one tx
        let mut valid_txs = Vec::new();
        for _ in 0..PAGE_SIZE - 1 {
            valid_txs.push(t.add_tx(vec![valid_script.clone()], vec![])?);
        }
        t.legacy_index_block(&valid_txs, is_scripthash_index_enabled)?;
        // In the next block, the invalid script is grouped first and writes
        // its second tx to the second page. The valid script starts from the
        // same num_txs, so it appends to the first page and num_txs ends up
        // not counting the second page.
        let tx_shared1 = t.add_tx(vec![shared_script.clone()], vec![])?;
        let tx_shared2 = t.add_tx(vec![shared_script.clone()], vec![])?;
        let tx_valid = t.add_tx(vec![valid_script.clone()], vec![])?;
        t.legacy_index_block(
            &[tx_shared1, tx_shared2, tx_valid],
            is_scripthash_index_enabled,
        )?;
        assert_eq!(
            t.get(CF_SCRIPT_HISTORY_NUM_TXS, &old_key)?,
            Some((PAGE_SIZE as u32).to_be_bytes().to_vec()),
        );
        assert_eq!(
            t.get(CF_SCRIPT_HISTORY, &key_for_member_page(&old_key, 1))?,
            Some(db_serialize_vec([tx_shared2])?),
        );

        assert_eq!(
            t.upgrade(is_scripthash_index_enabled, false)?,
            UpgradeOutcome::Done,
        );
        let mut expected_valid_txs = valid_txs.clone();
        expected_valid_txs.push(tx_valid);
        assert_eq!(t.history(&old_key)?, Some(expected_valid_txs));
        assert_eq!(
            t.get(CF_SCRIPT_HISTORY, &key_for_member_page(&old_key, 1))?,
            None,
        );
        assert_eq!(t.history(&new_key)?, Some(vec![tx_shared1, tx_shared2]));
        assert_eq!(
            t.utxos(&new_key)?,
            Some(vec![utxo(tx_shared1, 0), utxo(tx_shared2, 0)]),
        );
        let mut old_utxos = t.utxos(&old_key)?.unwrap();
        old_utxos.sort_by_key(|utxo| utxo.outpoint);
        assert_eq!(old_utxos.len(), PAGE_SIZE);
        assert!(old_utxos.contains(&utxo(tx_valid, 0)));
        assert!(!old_utxos.contains(&utxo(tx_shared2, 0)));
        Ok(())
    }

    fn check_stale_utxos(is_scripthash_index_enabled: bool) -> Result<()> {
        let tempdir = tempdir::TempDir::new("chronik-db--upgrade")?;
        let mut t = new_test_db(&tempdir)?;
        let valid_script = p2pk(&G);
        let old_key = legacy_key(&valid_script);

        // UTXO entries left under the key of the valid script, for a tx_num
        // reused by a tx that doesn't pay to the key and for a tx that doesn't
        // exist: they can never be spent, so they are dropped.
        let tx_valid = t.add_tx(vec![valid_script.clone()], vec![])?;
        let tx_unrelated = t.add_tx(vec![Script::default()], vec![])?;
        let tx_missing = 1234;
        t.put_entry(
            &old_key,
            &[tx_valid],
            &[
                utxo(tx_valid, 0),
                utxo(tx_unrelated, 0),
                utxo(tx_missing, 0),
            ],
        )?;
        assert_eq!(
            t.upgrade(is_scripthash_index_enabled, false)?,
            UpgradeOutcome::Done,
        );
        assert_eq!(t.history(&old_key)?, Some(vec![tx_valid]));
        assert_eq!(t.utxos(&old_key)?, Some(vec![utxo(tx_valid, 0)]));
        Ok(())
    }

    fn check_shutdown_during_scan() -> Result<()> {
        let tempdir = tempdir::TempDir::new("chronik-db--upgrade")?;
        let mut t = new_test_db(&tempdir)?;
        let script = invalid_p2pk(0x11);
        let old_key = legacy_key(&script);
        let tx = t.add_tx(vec![script.clone()], vec![])?;
        t.put_entry(&old_key, &[tx], &[utxo(tx, 0)])?;

        // Shutdown is requested after the first check, while scanning the
        // only key: nothing is written.
        let num_checks = std::cell::Cell::new(0);
        let outcome = t.upgrade_with(true, || {
            num_checks.set(num_checks.get() + 1);
            num_checks.get() > 1
        })?;
        assert_eq!(outcome, UpgradeOutcome::Cancelled);
        assert_eq!(t.history(&old_key)?, Some(vec![tx]));
        assert_eq!(t.history(&key(&script))?, None);
        Ok(())
    }
    /// `disconnect_before_upgrade`: whether the first block is also
    /// disconnected before upgrading, otherwise it's disconnected after.
    fn check_legacy_disconnect(
        is_scripthash_index_enabled: bool,
        disconnect_before_upgrade: bool,
    ) -> Result<()> {
        let tempdir = tempdir::TempDir::new("chronik-db--upgrade")?;
        let mut t = new_test_db(&tempdir)?;

        let valid_script = p2pk(&G);
        // Same x and parity of y as G, and sorts before it
        let mut shared_pk = G;
        shared_pk[64] ^= 0x08;
        let shared_script = p2pk(&shared_pk);
        assert!(shared_script < valid_script);
        let old_key = legacy_key(&valid_script);
        let new_key = key(&shared_script);

        let mut valid_txs = Vec::new();
        for _ in 0..PAGE_SIZE - 2 {
            valid_txs.push(t.add_tx(vec![valid_script.clone()], vec![])?);
        }
        t.legacy_index_block(&valid_txs, is_scripthash_index_enabled)?;
        // The invalid script is grouped first: from num_txs 998, it writes
        // two txs to the first page and one to the second, then the valid
        // script also starts from 998 and sets num_txs to 999.
        let block_txs = vec![
            t.add_tx(vec![shared_script.clone()], vec![])?,
            t.add_tx(vec![shared_script.clone()], vec![])?,
            t.add_tx(vec![shared_script.clone()], vec![])?,
            t.add_tx(vec![valid_script.clone()], vec![])?,
        ];
        t.legacy_index_block(&block_txs, is_scripthash_index_enabled)?;
        assert_eq!(
            t.get(CF_SCRIPT_HISTORY_NUM_TXS, &old_key)?,
            Some(((PAGE_SIZE - 1) as u32).to_be_bytes().to_vec()),
        );
        // Disconnecting the block only trims the first page (removing one of
        // the earlier valid txs too) and leaves the second one.
        t.legacy_disconnect_block(&block_txs, is_scripthash_index_enabled)?;
        assert_eq!(
            t.get(CF_SCRIPT_HISTORY, &key_for_member_page(&old_key, 1))?,
            Some(db_serialize_vec([block_txs[2]])?),
        );
        let page = db_deserialize_vec::<TxNum>(
            &t.get(CF_SCRIPT_HISTORY, &key_for_member_page(&old_key, 0))?
                .unwrap(),
        )?;
        assert_eq!(page, valid_txs[..PAGE_SIZE - 3]);
        // New txs reuse the tx_nums, so the entry now points to an unrelated
        // tx.
        for _ in 0..3 {
            t.add_tx(vec![Script::default()], vec![])?;
        }

        if disconnect_before_upgrade {
            // Disconnecting the first block deletes the first page and
            // num_txs, but not the second page.
            t.legacy_disconnect_block(&valid_txs, is_scripthash_index_enabled)?;
            assert_eq!(t.get(CF_SCRIPT_HISTORY_NUM_TXS, &old_key)?, None);
            assert_eq!(
                t.get(CF_SCRIPT_HISTORY, &key_for_member_page(&old_key, 0))?,
                None,
            );
            assert_eq!(
                t.get(CF_SCRIPT_HISTORY, &key_for_member_page(&old_key, 1))?,
                Some(db_serialize_vec([block_txs[2]])?),
            );

            // The upgrade still finds the key and drops the entry
            assert_eq!(
                t.upgrade(is_scripthash_index_enabled, false)?,
                UpgradeOutcome::Done,
            );
            assert_eq!(
                t.get(CF_SCRIPT_HISTORY, &key_for_member_page(&old_key, 1))?,
                None,
            );
            assert_eq!(t.history(&old_key)?, None);
            assert_eq!(t.utxos(&old_key)?, None);
            assert_eq!(t.history(&new_key)?, None);
            return Ok(());
        }

        // Upgrading drops the entry of the disconnected tx, and restores the
        // entry of the valid tx trimmed by the legacy writer, which still has
        // its UTXO.
        assert_eq!(
            t.upgrade(is_scripthash_index_enabled, false)?,
            UpgradeOutcome::Done,
        );
        assert_eq!(t.history(&old_key)?, Some(valid_txs.clone()));
        assert_eq!(
            t.get(CF_SCRIPT_HISTORY, &key_for_member_page(&old_key, 1))?,
            None,
        );
        assert_eq!(t.history(&new_key)?, None);
        assert_eq!(t.utxos(&new_key)?, None);
        let mut utxos = t.utxos(&old_key)?.unwrap();
        utxos.sort_by_key(|utxo| utxo.outpoint);
        assert_eq!(
            utxos,
            valid_txs
                .iter()
                .map(|&tx_num| utxo(tx_num, 0))
                .collect::<Vec<_>>(),
        );

        // The history is consistent with the UTXOs again: disconnecting the
        // first block with the current writer removes everything.
        t.disconnect_block(
            script_group(),
            &valid_txs,
            is_scripthash_index_enabled,
        )?;
        assert_eq!(t.history(&old_key)?, None);
        // The UTXO merge operator leaves an empty list until compaction
        assert_eq!(t.utxos(&old_key)?.unwrap_or_default(), vec![]);
        Ok(())
    }

    fn check_reindex_member_hash() -> Result<()> {
        let tempdir = tempdir::TempDir::new("chronik-db--upgrade")?;
        let mut t = new_test_db(&tempdir)?;

        // A legacy key of an invalid pubkey, decompressing to the empty
        // script, a valid P2PK key and the key of the empty script.
        let invalid_script = invalid_p2pk(0x11);
        let legacy = legacy_key(&invalid_script);
        let valid_script = p2pk(&G);
        let empty_key = key(&Script::default());
        let tx =
            t.add_tx(vec![invalid_script, valid_script.clone()], vec![])?;
        t.put_entry(&legacy, &[tx], &[])?;
        t.put_entry(&key(&valid_script), &[tx], &[])?;

        let reindex = |t: &TestDb| -> Result<()> {
            ScriptHistoryWriter::new(&t.db, script_group())?
                .reindex_member_hash(
                    |key| {
                        Ok(match key {
                            [0x04, x @ ..] if x == &G[1..33] => {
                                p2pk(&G).bytecode().to_vec()
                            }
                            [0x04 | 0x05, ..] => vec![],
                            // Other scripts: compressed as length + 6
                            [len, script @ ..]
                                if *len as usize == script.len() + 6 =>
                            {
                                script.to_vec()
                            }
                            _ => panic!("unexpected key {}", hex::encode(key)),
                        })
                    },
                    || false,
                )
        };

        // The legacy key doesn't take the hash of the empty script
        reindex(&t)?;
        assert_eq!(t.get(CF_SCRIPTHASH, &sha(&[]))?, None);
        assert_eq!(t.scripthash(&valid_script)?, Some(key(&valid_script)));

        // The genuine empty script entry is indexed
        t.put_entry(&empty_key, &[tx], &[])?;
        reindex(&t)?;
        assert_eq!(t.get(CF_SCRIPTHASH, &sha(&[]))?, Some(empty_key.clone()));
        Ok(())
    }
}
