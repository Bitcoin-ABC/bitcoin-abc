// Copyright (c) 2023 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

//! Module for [`QueryTxs`], to query txs from mempool/db.

use abc_rust_error::{Result, WrapErr};
use bitcoinsuite_core::{
    ser::BitcoinSer,
    tx::{Tx, TxId},
};
use chronik_db::{
    db::Db,
    io::{BlockHeight, BlockReader, SpentByReader, TxReader},
    mem::Mempool,
};
use chronik_plugin::data::PluginNameMap;
use chronik_proto::proto;
use thiserror::Error;

use crate::{
    avalanche::Avalanche,
    indexer::Node,
    query::{
        make_genesis_info_proto, make_token_type_proto, make_tx_proto,
        read_plugin_outputs, read_token_info, MakeTxProtoParams, OutputsSpent,
        QueryTxError::*, TxTokenData,
    },
};

/// Struct for querying txs from the db/mempool.
#[derive(Debug)]
pub struct QueryTxs<'a> {
    /// Database
    pub db: &'a Db,
    /// Avalanche
    pub avalanche: &'a Avalanche,
    /// Mempool
    pub mempool: &'a Mempool,
    /// Access to bitcoind to read txs
    pub node: &'a Node,
    /// Whether the SLP/ALP token index is enabled
    pub is_token_index_enabled: bool,
    /// Map plugin name <-> plugin idx of all loaded plugins
    pub plugin_name_map: &'a PluginNameMap,
}

/// Errors indicating something went wrong with reading txs.
#[derive(Debug, Error, PartialEq)]
pub enum QueryTxError {
    /// Transaction not in mempool nor DB.
    #[error("404: Transaction {0} not found in the index")]
    TxNotFound(TxId),

    /// Token not found in mempool nor DB.
    #[error("404: Token {0} not found in the index")]
    TokenNotFound(TxId),

    /// Transaction in DB without block
    #[error("500: Inconsistent DB: {0} has no block")]
    DbTxHasNoBlock(TxId),

    /// Reading failed, likely corrupted block data
    #[error("500: Reading {0} failed")]
    ReadFailure(TxId),
}

impl<'a> QueryTxs<'a> {
    /// Query the height of the block of a confirmed tx and its position in
    /// that block from the DB, or [`None`] if the tx isn't in the DB (unknown
    /// or only in the mempool).
    pub fn block_position_by_txid(
        &self,
        txid: &TxId,
    ) -> Result<Option<(BlockHeight, usize)>> {
        let tx_reader = TxReader::new(self.db)?;
        let Some(tx_num) = tx_reader.tx_num_by_txid(txid)? else {
            return Ok(None);
        };
        let block_height = tx_reader.block_height_by_tx_num(tx_num)?;
        let first_tx_num = tx_reader
            .first_tx_num_by_block(block_height)?
            .ok_or(DbTxHasNoBlock(*txid))?;
        Ok(Some((block_height, (tx_num - first_tx_num) as usize)))
    }

    /// Query a tx by txid from the mempool or DB.
    pub fn tx_by_id(&self, txid: TxId) -> Result<proto::Tx> {
        let is_final_preconsensus = self
            .node
            .bridge
            .is_avalanche_finalized_preconsensus(txid.as_bytes());
        match self.mempool.tx(&txid) {
            Some(tx) => Ok(make_tx_proto(MakeTxProtoParams {
                tx: &tx.tx,
                outputs_spent: &OutputsSpent::new_mempool(
                    self.mempool.spent_by().outputs_spent(&txid),
                ),
                time_first_seen: tx.time_first_seen,
                is_coinbase: false,
                block: None,
                avalanche: self.avalanche,
                token: TxTokenData::from_mempool(self.mempool.tokens(), &tx.tx)
                    .as_ref(),
                plugin_outputs: &read_plugin_outputs(
                    self.db,
                    self.mempool,
                    &tx.tx,
                    None,
                    !self.plugin_name_map.is_empty(),
                )?,
                plugin_name_map: self.plugin_name_map,
                is_final_preconsensus,
            })),
            None => {
                let tx_reader = TxReader::new(self.db)?;
                let (tx_num, block_tx) = tx_reader
                    .tx_and_num_by_txid(&txid)?
                    .ok_or(TxNotFound(txid))?;
                let tx_entry = block_tx.entry;
                let block_reader = BlockReader::new(self.db)?;
                let spent_by_reader = SpentByReader::new(self.db)?;
                let block = block_reader
                    .by_height(block_tx.block_height)?
                    .ok_or(DbTxHasNoBlock(txid))?;
                let tx = Tx::from(
                    self.node
                        .bridge
                        .load_tx(
                            block.file_num,
                            tx_entry.data_pos,
                            tx_entry.undo_pos,
                        )
                        .wrap_err(ReadFailure(txid))?,
                );
                let outputs_spent = OutputsSpent::query(
                    &spent_by_reader,
                    &tx_reader,
                    self.mempool.spent_by().outputs_spent(&txid),
                    tx_num,
                )?;
                let token = TxTokenData::from_db(
                    self.db,
                    tx_num,
                    &tx,
                    self.is_token_index_enabled,
                )?;
                Ok(make_tx_proto(MakeTxProtoParams {
                    tx: &tx,
                    outputs_spent: &outputs_spent,
                    time_first_seen: tx_entry.time_first_seen,
                    is_coinbase: tx_entry.is_coinbase,
                    block: Some(&block),
                    avalanche: self.avalanche,
                    token: token.as_ref(),
                    plugin_outputs: &read_plugin_outputs(
                        self.db,
                        self.mempool,
                        &tx,
                        Some(tx_num),
                        !self.plugin_name_map.is_empty(),
                    )?,
                    plugin_name_map: self.plugin_name_map,
                    is_final_preconsensus,
                }))
            }
        }
    }

    /// Query the raw serialized tx by txid.
    ///
    /// Serializes the tx if it's in the mempool, or reads the tx data from the
    /// node's storage otherwise.
    pub fn raw_tx_by_id(&self, txid: &TxId) -> Result<proto::RawTx> {
        let raw_tx = match self.mempool.tx(txid) {
            Some(mempool_tx) => mempool_tx.tx.ser().to_vec(),
            None => {
                let tx_reader = TxReader::new(self.db)?;
                let block_reader = BlockReader::new(self.db)?;
                let block_tx =
                    tx_reader.tx_by_txid(txid)?.ok_or(TxNotFound(*txid))?;
                let block = block_reader
                    .by_height(block_tx.block_height)?
                    .ok_or(DbTxHasNoBlock(*txid))?;
                self.node
                    .bridge
                    .load_raw_tx(block.file_num, block_tx.entry.data_pos)
                    .wrap_err(ReadFailure(*txid))?
            }
        };
        Ok(proto::RawTx { raw_tx })
    }

    /// Get token info of the token by token ID.
    pub fn token_info(&self, token_id_txid: &TxId) -> Result<proto::TokenInfo> {
        let token_info = read_token_info(
            self.db,
            self.mempool,
            self.avalanche,
            token_id_txid,
        )?
        .ok_or(TokenNotFound(*token_id_txid))?;
        let meta = &token_info.meta;
        Ok(proto::TokenInfo {
            token_id: meta.token_id.to_string(),
            token_type: Some(make_token_type_proto(meta.token_type)),
            genesis_info: Some(make_genesis_info_proto(
                &token_info.genesis_info,
            )),
            block: token_info.block,
            time_first_seen: token_info.time_first_seen,
        })
    }

    /// Query the mempool txs. This doesn't provide pagination (yet):
    ///  - It's consistent with other unconfirmed txs endpoints.
    ///  - Mempool txs are volatile, so pagination might not be very useful.
    ///
    /// So it currently returns a single page with all the txs which is
    /// consistent with the other unconfirmed txs endpoints.
    pub fn unconfirmed_txs(&self) -> Result<proto::TxHistoryPage> {
        let mut txs = self
            .mempool
            .txs()
            .iter()
            .map(|(txid, entry)| {
                let is_final_preconsensus = self
                    .node
                    .bridge
                    .is_avalanche_finalized_preconsensus(txid.as_bytes());
                Ok(make_tx_proto(MakeTxProtoParams {
                    tx: &entry.tx,
                    outputs_spent: &OutputsSpent::new_mempool(
                        self.mempool.spent_by().outputs_spent(txid),
                    ),
                    time_first_seen: entry.time_first_seen,
                    is_coinbase: false,
                    block: None,
                    avalanche: self.avalanche,
                    token: TxTokenData::from_mempool(
                        self.mempool.tokens(),
                        &entry.tx,
                    )
                    .as_ref(),
                    plugin_outputs: &read_plugin_outputs(
                        self.db,
                        self.mempool,
                        &entry.tx,
                        None,
                        !self.plugin_name_map.is_empty(),
                    )?,
                    plugin_name_map: self.plugin_name_map,
                    is_final_preconsensus,
                }))
            })
            .collect::<Result<Vec<_>>>()?;

        txs.sort_by_key(|tx| {
            (tx.time_first_seen, TxId::try_from(&tx.txid[..]).unwrap())
        });

        Ok(proto::TxHistoryPage {
            num_pages: if txs.is_empty() { 0 } else { 1 },
            num_txs: txs.len() as u32,
            txs,
        })
    }
}
