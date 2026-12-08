// Copyright (c) 2024 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

use std::{
    borrow::Cow, collections::BTreeMap, collections::BTreeSet,
    collections::HashMap, mem::take, sync::Arc, time::Duration,
};

use abc_rust_error::Result;
use bitcoinsuite_core::{
    error::DataError,
    ser::BitcoinSer,
    tx::{OutPoint, Tx, TxId, TxMut},
};
use bitcoinsuite_slp::{token_tx::TokenTx, verify::SpentToken};
use bytes::Bytes;
use chronik_bridge::ffi;
use chronik_db::{db::Db, mem::Mempool};
use chronik_plugin::{
    context::PluginContext,
    data::{PluginNameMap, PluginOutput},
};
use chronik_proto::proto;
use thiserror::Error;
use tokio::{
    sync::{broadcast, RwLock},
    time::timeout,
};

use crate::{
    avalanche::Avalanche,
    indexer::Node,
    query::{
        make_tx_proto, MakeTxProtoParams, OutputsSpent, QueryBroadcastError::*,
        TxTokenData,
    },
    subs::Subs,
    subs_group::{TxMsg, TxMsgType},
};

// Can wait at most for 2 minutes for finalization
const MAX_TIMEOUT_FINALIZATION_SECS: u64 = 120;

/// RAII guard so coins loaded into `pcoinsTip` via `lookup_spent_coins` are
/// always uncached if token checks fail (mirrors mempool PreChecks behavior).
struct UncacheCoinsGuard<'a> {
    node: &'a Node,
    coins: Vec<ffi::OutPoint>,
    armed: bool,
}

impl<'a> UncacheCoinsGuard<'a> {
    fn new(node: &'a Node) -> Self {
        Self {
            node,
            coins: Vec::new(),
            armed: true,
        }
    }

    fn extend(&mut self, coins: Vec<ffi::OutPoint>) {
        self.coins.extend(coins);
    }

    /// Success path: hand coins to the caller; do not uncache on Drop.
    fn disarm(mut self) -> Vec<ffi::OutPoint> {
        self.armed = false;
        std::mem::take(&mut self.coins)
    }
}

impl Drop for UncacheCoinsGuard<'_> {
    fn drop(&mut self) {
        if !self.armed || self.coins.is_empty() {
            return;
        }
        // Best-effort: failing to uncache must not panic during Drop.
        let _ = self.node.bridge.uncache_coins(&self.coins);
    }
}

/// Struct for broadcasting txs on the network
#[derive(Debug)]
pub struct QueryBroadcast<'a> {
    /// Database
    pub db: &'a Db,
    /// Avalanche
    pub avalanche: &'a Avalanche,
    /// Mempool
    pub mempool: &'a Mempool,
    /// Access to bitcoind to actually broadcast txs
    pub node: &'a Node,
    /// Whether the SLP/ALP token index is enabled
    pub is_token_index_enabled: bool,
    /// Map plugin name <-> plugin idx of all loaded plugins
    pub plugin_name_map: &'a PluginNameMap,
    /// Loaded plugins. Empty when the plugin system is disabled.
    pub plugin_ctx: Arc<PluginContext>,
    /// Subscriptions (to receive updates about broadcasts)
    pub subs: Arc<RwLock<Subs>>,
}

/// Struct returned after broadcast. Allows accessing the txs' TxIds, and
/// waiting for finalization.
///
/// When subscribed for finalization, Drop unsubscribes from the txid
/// SubsGroup entries — including if the HTTP handler future is cancelled.
#[derive(Debug)]
pub struct BroadcastResult {
    /// TxIds of the broadcast transactions.
    pub txids: Vec<TxId>,
    tx_msg_receivers: Vec<broadcast::Receiver<TxMsg>>,
    /// If set, Drop will unsubscribe `txids` from this Subs lock.
    subs_cleanup: Option<Arc<RwLock<Subs>>>,
}

/// Errors indicating something went wrong with reading txs.
#[derive(Debug, Error, PartialEq)]
pub enum QueryBroadcastError {
    /// Transaction not in mempool nor DB.
    #[error("400: Parsing tx failed {0}")]
    ParsingFailed(DataError),

    /// Token validation error that prevented us from broadcasting the tx
    #[error("400: {0}")]
    TokenError(String),

    /// Node rejected the tx
    #[error("400: Broadcast failed: {0}")]
    BroadcastFailed(String),

    /// Transaction didn't finalize within the given finalization timeout
    #[error("504: Transaction(s) failed to finalize within {}s", .0.as_secs())]
    FinalizationTimedOut(Duration),

    /// Requested finalization timeout is too long
    #[error(
        "400: Finalization timeout of {0}s exceeds maximum of \
         {MAX_TIMEOUT_FINALIZATION_SECS}s"
    )]
    FinalizationTimeoutTooLong(u64),
}

impl QueryBroadcast<'_> {
    /// Broadcast all the txs; if one fails token validation we don't broadcast
    /// any of them.
    pub async fn broadcast_txs(
        &self,
        raw_txs: &[Bytes],
        skip_token_checks: bool,
        should_subscribe: bool,
    ) -> Result<BroadcastResult> {
        let mut coins_to_uncache = vec![];
        if !skip_token_checks && self.is_token_index_enabled {
            coins_to_uncache = self.do_token_checks(raw_txs)?;
        }
        let mut txids = Vec::with_capacity(raw_txs.len());
        let default_max_fee_rate = ffi::default_max_raw_tx_fee_rate_per_kb();
        for raw_tx in raw_txs.iter() {
            let max_fee =
                ffi::calc_fee(raw_tx.len() as i32, default_max_fee_rate);
            txids.push(TxId::from(
                self.node.bridge.broadcast_tx(raw_tx, max_fee).or_else(
                    |err| -> Result<_> {
                        self.node.bridge.uncache_coins(&coins_to_uncache)?;
                        Err(BroadcastFailed(err.to_string()).into())
                    },
                )?,
            ));
        }
        let mut tx_msg_receivers = Vec::new();
        let mut subs_cleanup = None;
        if should_subscribe {
            let mut subs = self.subs.write().await;
            tx_msg_receivers = txids
                .iter()
                .map(|txid| subs.subs_txid_mut().subscribe_to_member(txid))
                .collect::<Vec<_>>();
            subs_cleanup = Some(Arc::clone(&self.subs));
        }
        Ok(BroadcastResult {
            txids,
            tx_msg_receivers,
            subs_cleanup,
        })
    }

    fn do_token_checks(&self, raw_txs: &[Bytes]) -> Result<Vec<ffi::OutPoint>> {
        let mut token_errors = Vec::new();
        let mut coins_to_uncache = UncacheCoinsGuard::new(self.node);
        let mut batch_txids = BTreeSet::new();
        let mut batch_txs = HashMap::new();
        for mut raw_tx in raw_txs.iter().cloned() {
            let tx = TxMut::deser(&mut raw_tx).map_err(ParsingFailed)?;
            let mut ffi_tx = ffi::Tx::from(tx);

            let mut tx_not_found = Vec::new();
            let mut tx_coins_to_uncache = Vec::new();
            self.node.bridge.lookup_spent_coins(
                &mut ffi_tx,
                &mut tx_not_found,
                &mut tx_coins_to_uncache,
            )?;
            coins_to_uncache.extend(tx_coins_to_uncache);

            let tx = Tx::from(ffi_tx);
            let token = TxTokenData::from_unbroadcast_tx_batch(
                self.db,
                self.mempool,
                &tx,
                Some(&batch_txids),
                &batch_txs,
            )?;
            // Add this tx to batch_txs and batch_txids after the call so that
            // later txs in the batch can resolve token inputs that
            // reference earlier txs (e.g. chained SEND then BURN).
            // Inserting after processing preserves ordering.
            if let Some(ref token_data) = token {
                batch_txs.insert(tx.txid(), token_data.tx.clone().into_owned());
            }
            batch_txids.insert(tx.txid());
            let Some(token) = token else {
                continue;
            };
            let mut burn_msgs = Vec::new();
            for failed_parsing in &token.tx.failed_parsings {
                burn_msgs.push(failed_parsing.to_string());
            }
            for entry in &token.tx.entries {
                if !entry.is_normal() {
                    burn_msgs.push(entry.burn_summary());
                }
            }
            if !burn_msgs.is_empty() {
                token_errors.push((tx.txid(), burn_msgs));
            }
        }
        let mut error_msg = String::new();
        for (tx_idx, (txid, errors)) in token_errors.iter().enumerate() {
            error_msg.push_str(&format!("Tx {} failed token checks: ", txid));
            for (error_idx, error) in errors.iter().enumerate() {
                error_msg.push_str(error);
                error_msg.push('.');
                if tx_idx != token_errors.len() - 1
                    || error_idx != errors.len() - 1
                {
                    error_msg.push(' ');
                }
            }
        }
        if !token_errors.is_empty() {
            return Err(TokenError(error_msg).into());
        }
        Ok(coins_to_uncache.disarm())
    }

    /// Parse the tx and load the chain data a preview needs.
    ///
    /// Plugin execution is [`ValidatePreview::plugin_outputs`], which does
    /// not borrow the indexer. Call that after dropping the indexer read lock.
    pub fn prepare_validate_tx(
        &self,
        raw_tx: Vec<u8>,
    ) -> Result<ValidatePreview> {
        let tx = TxMut::deser(&mut raw_tx.into())?;
        let mut ffi_tx = ffi::Tx::from(tx);
        let mut coins_to_uncache = Vec::new();
        self.node.bridge.lookup_spent_coins(
            &mut ffi_tx,
            &mut vec![],
            &mut coins_to_uncache,
        )?;
        self.node.bridge.uncache_coins(&coins_to_uncache)?;
        let tx = Tx::from(ffi_tx);
        let token = if self.is_token_index_enabled {
            TxTokenData::from_unbroadcast_tx(self.db, self.mempool, &tx)?
                .map(owned_token)
        } else {
            None
        };
        let parent_plugin_outputs = self.fetch_parent_plugin_outputs(&tx)?;
        let is_final_preconsensus = self
            .node
            .bridge
            .is_avalanche_finalized_preconsensus(tx.txid().as_bytes());
        Ok(ValidatePreview {
            tx,
            token,
            parent_plugin_outputs,
            plugin_name_map: self.plugin_name_map.clone(),
            plugin_ctx: Arc::clone(&self.plugin_ctx),
            is_final_preconsensus,
        })
    }

    /// Plugin rows of inputs this tx spends. Empty when no plugins are loaded.
    /// Does not run plugins and does not write the index.
    fn fetch_parent_plugin_outputs(
        &self,
        tx: &Tx,
    ) -> Result<BTreeMap<OutPoint, PluginOutput>> {
        if self.plugin_ctx.plugins().is_empty() {
            return Ok(BTreeMap::new());
        }
        Ok(self.mempool.plugins().fetch_plugin_outputs(
            tx.inputs.iter().map(|input| (input.prev_out, None)),
            self.db,
            |txid| self.mempool.tx(txid).is_some(),
        )??)
    }
}

/// Owned snapshot of an unpublished tx, used to finish `validate-tx`
/// without holding the indexer lock while plugins run.
#[derive(Debug)]
pub struct ValidatePreview {
    tx: Tx,
    token: Option<TxTokenData<'static>>,
    parent_plugin_outputs: BTreeMap<OutPoint, PluginOutput>,
    plugin_name_map: PluginNameMap,
    plugin_ctx: Arc<PluginContext>,
    is_final_preconsensus: bool,
}

impl ValidatePreview {
    /// Plugin rows this tx would have if it were indexed.
    ///
    /// Same shape as the token preview: compute from the tx and its
    /// already-indexed parents, and do not write the result. Servers with
    /// no plugins skip this. Only plugins whose lokad id matches the tx run.
    pub fn plugin_outputs(&self) -> Result<BTreeMap<OutPoint, PluginOutput>> {
        if self.plugin_ctx.plugins().is_empty() {
            return Ok(BTreeMap::new());
        }
        let mut plugin_outputs = self.parent_plugin_outputs.clone();
        self.plugin_ctx.with_py(|py| -> Result<()> {
            let result = self.plugin_ctx.run_on_tx(
                py,
                &self.tx,
                plugin_token_data(self.token.as_ref()),
                &plugin_outputs,
                &self.plugin_name_map,
            )?;
            for (out_idx, plugin_output) in result.outputs {
                plugin_outputs.insert(
                    OutPoint {
                        txid: self.tx.txid(),
                        out_idx,
                    },
                    plugin_output,
                );
            }
            Ok(())
        })?;
        Ok(plugin_outputs)
    }

    /// Build the `validate-tx` response from the snapshot and plugin rows.
    ///
    /// There is no block on this response, so the shared proto builder's
    /// Avalanche height is unused.
    pub fn to_proto(
        &self,
        plugin_outputs: &BTreeMap<OutPoint, PluginOutput>,
    ) -> proto::Tx {
        let avalanche = Avalanche::default();
        make_tx_proto(MakeTxProtoParams {
            tx: &self.tx,
            outputs_spent: &OutputsSpent::default(),
            time_first_seen: 0,
            is_coinbase: false,
            block: None,
            avalanche: &avalanche,
            token: self.token.as_ref(),
            plugin_outputs,
            plugin_name_map: &self.plugin_name_map,
            is_final_preconsensus: self.is_final_preconsensus,
        })
    }
}

fn owned_token(token: TxTokenData<'_>) -> TxTokenData<'static> {
    TxTokenData {
        inputs: Cow::Owned(token.inputs.into_owned()),
        tx: Cow::Owned(token.tx.into_owned()),
    }
}

/// Token data to show plugins, matching mempool indexing: only txs that
/// actually carry tokens. A non-token tx is `None`.
fn plugin_token_data<'a>(
    token: Option<&'a TxTokenData<'a>>,
) -> Option<(&'a TokenTx, &'a [Option<SpentToken>])> {
    let token = token?;
    let is_token_tx = token.inputs.iter().any(|spent| spent.is_some())
        || !token.tx.entries.is_empty()
        || !token.tx.failed_parsings.is_empty()
        || token.tx.outputs.iter().any(|output| output.is_some());
    if !is_token_tx {
        return None;
    }
    Some((token.tx.as_ref(), token.inputs.as_ref()))
}

impl BroadcastResult {
    /// Wait for the txids to finalize via Avalanche.
    /// Returns immediately if result is not configured to wait for
    /// finalization, or if the timeout is zero.
    ///
    /// Subscriptions are released when this [`BroadcastResult`] is dropped
    /// (success, error, timeout, or handler cancellation).
    pub async fn wait_for_finalization(
        &mut self,
        timeout_finalization: Duration,
    ) -> Result<()> {
        if self.tx_msg_receivers.is_empty() || timeout_finalization.is_zero() {
            return Ok(());
        }
        let future_all_finalized = futures::future::join_all(
            take(&mut self.tx_msg_receivers).into_iter().map(
                |mut tx_msg_receiver| async move {
                    loop {
                        let tx_msg = tx_msg_receiver.recv().await?;
                        if let TxMsgType::Finalized(_) = tx_msg.msg_type {
                            return Ok(());
                        }
                    }
                },
            ),
        );
        let results = timeout(timeout_finalization, future_all_finalized)
            .await
            .map_err(|_| FinalizationTimedOut(timeout_finalization))?;
        results.into_iter().collect::<Result<Vec<_>>>()?;
        Ok(())
    }
}

impl Drop for BroadcastResult {
    fn drop(&mut self) {
        // Drop receivers first so unsubscribe_from_member can reclaim senders
        // (it only removes when receiver_count == 0).
        self.tx_msg_receivers.clear();
        let Some(subs) = self.subs_cleanup.take() else {
            return;
        };
        let txids = self.txids.clone();
        unsubscribe_broadcast_txids(subs, txids);
    }
}

/// Remove SubsGroup sender entries for `txids`. Tries a non-blocking write;
/// if the lock is held, spawns a task to finish cleanup.
fn unsubscribe_broadcast_txids(subs: Arc<RwLock<Subs>>, txids: Vec<TxId>) {
    if txids.is_empty() {
        return;
    }
    if let Ok(mut subs) = subs.try_write() {
        for txid in &txids {
            subs.subs_txid_mut().unsubscribe_from_member(txid);
        }
        return;
    }
    // `tokio::spawn` panics without a runtime; a panic in Drop during unwind
    // aborts the process.
    let Ok(handle) = tokio::runtime::Handle::try_current() else {
        return;
    };
    handle.spawn(async move {
        let mut subs = subs.write().await;
        for txid in &txids {
            subs.subs_txid_mut().unsubscribe_from_member(txid);
        }
    });
}

/// Verify the finalization timeout is within the bounds we allow, and return a
/// [`Duration`] struct.
pub fn verify_timeout_finalization(
    timeout_finalization_secs: u64,
) -> Result<Duration> {
    if timeout_finalization_secs > MAX_TIMEOUT_FINALIZATION_SECS {
        return Err(
            FinalizationTimeoutTooLong(timeout_finalization_secs).into()
        );
    }
    Ok(Duration::from_secs(timeout_finalization_secs))
}
