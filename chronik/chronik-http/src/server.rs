// Copyright (c) 2022 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

//! Module for [`ChronikServer`].

use std::collections::HashMap;
use std::time::Duration;
use std::{net::SocketAddr, sync::Arc};

use abc_rust_error::{Result, WrapErr};
use axum::{
    extract::{
        connect_info::ConnectInfo, DefaultBodyLimit, Path, Query,
        WebSocketUpgrade,
    },
    response::IntoResponse,
    routing::{self, MethodFilter},
    Extension, Router,
};
use bitcoinsuite_core::tx::TxId;
use chronik_bridge::ffi;
use chronik_indexer::query::verify_timeout_finalization;
use chronik_indexer::{
    indexer::{ChronikIndexer, Node},
    pause::PauseNotify,
};
use chronik_proto::proto;
use thiserror::Error;
use tokio::sync::RwLock;
use tower_http::cors::{AllowMethods, AllowOrigin, CorsLayer};

use crate::{
    error::ReportError,
    handlers,
    protobuf::{Protobuf, MAX_REQUEST_BODY_SIZE},
    subscription_limits::SubscriptionLimiterRef,
    tasks::{wait_until_cancelled, ChronikTasks},
    ws::{handle_subscribe_socket, MAX_WS_MESSAGE_SIZE},
};

/// Ref-counted indexer with read or write access
pub type ChronikIndexerRef = Arc<RwLock<ChronikIndexer>>;
/// Ref-counted access to the bitcoind node
pub type NodeRef = Arc<Node>;
/// Ref-counted pause notifier for Chronik indexing
pub type PauseNotifyRef = Arc<PauseNotify>;

/// Settings to tune Chronik
#[derive(Clone, Debug)]
pub struct ChronikSettings {
    /// Duration between WebSocket pings initiated by Chronik.
    pub ws_ping_interval: Duration,
    /// Enable CORS headers
    pub enable_cors: bool,
    /// Maximum script size in bytes for WebSocket script subscriptions
    pub subscription_max_script_size: usize,
    /// Maximum plugin group size in bytes for WebSocket plugin subscriptions
    pub subscription_max_plugin_size: usize,
}

/// Params defining what and where to serve for [`ChronikServer`].
#[derive(Clone, Debug)]
pub struct ChronikServerParams {
    /// Host address (port + IP) where to serve Chronik at.
    pub hosts: Vec<SocketAddr>,
    /// Indexer to read data from
    pub indexer: ChronikIndexerRef,
    /// Access to the bitcoind node
    pub node: NodeRef,
    /// Handle for pausing/resuming indexing any updates from the node
    pub pause_notify: PauseNotifyRef,
    /// Settings to tune Chronik
    pub settings: ChronikSettings,
    /// Shared subscription limiter (Chronik WS + Electrum)
    pub subscription_limiter: SubscriptionLimiterRef,
    /// Shared async task registry for cooperative shutdown
    pub tasks: Arc<ChronikTasks>,
}

/// Chronik HTTP server, holding all the data/handles required to serve an
/// instance.
#[derive(Debug)]
pub struct ChronikServer {
    tcp_listeners: Vec<tokio::net::TcpListener>,
    indexer: ChronikIndexerRef,
    node: NodeRef,
    pause_notify: PauseNotifyRef,
    settings: ChronikSettings,
    subscription_limiter: SubscriptionLimiterRef,
    tasks: Arc<ChronikTasks>,
}

/// Errors for [`ChronikServer`].
#[derive(Debug, Eq, Error, PartialEq)]
pub enum ChronikServerError {
    /// Binding to host address failed
    #[error("Chronik failed binding to {0}: {1}")]
    FailedBindingAddress(SocketAddr, String),

    /// Serving Chronik failed
    #[error("Chronik failed serving: {0}")]
    ServingFailed(String),

    /// Query is neither a hex hash nor an integer string
    #[error("400: Not a hash or height: {0}")]
    NotHashOrHeight(String),

    /// Query is not a txid
    #[error("400: Not a txid: {0}")]
    NotTxId(String),

    /// Block not found in DB
    #[error("404: Block not found: {0}")]
    BlockNotFound(String),
}

use self::ChronikServerError::*;

impl ChronikServer {
    /// Binds the Chronik server on the given hosts
    pub fn setup(params: ChronikServerParams) -> Result<Self> {
        let tcp_listeners = params
            .hosts
            .into_iter()
            .map(|host| -> Result<_> {
                let tcp = std::net::TcpListener::bind(host).map_err(|err| {
                    FailedBindingAddress(host, err.to_string())
                })?;
                // Important: We need to set non-blocking ourselves
                tcp.set_nonblocking(true)?;
                Ok(tokio::net::TcpListener::from_std(tcp)?)
            })
            .collect::<Result<Vec<_>>>()?;
        Ok(ChronikServer {
            tcp_listeners,
            indexer: params.indexer,
            node: params.node,
            pause_notify: params.pause_notify,
            settings: params.settings,
            subscription_limiter: params.subscription_limiter,
            tasks: params.tasks,
        })
    }

    /// Serve a Chronik HTTP endpoint with the given parameters.
    pub async fn serve(self) -> Result<()> {
        let app = Self::make_router(
            self.indexer,
            self.node,
            self.pause_notify,
            self.settings,
            self.subscription_limiter,
        );
        let cancel_rx = self.tasks.cancel_receiver();
        let servers = self
            .tcp_listeners
            .into_iter()
            .zip(std::iter::repeat(app))
            .zip(std::iter::repeat(cancel_rx))
            .map(|((tcp_listener, app), cancel_rx)| {
                Box::pin(async move {
                    axum::serve(
                        tcp_listener,
                        app.into_make_service_with_connect_info::<SocketAddr>(),
                    )
                    .with_graceful_shutdown(wait_until_cancelled(cancel_rx))
                    .await
                    .map_err(|err| ServingFailed(err.to_string()))
                })
            });
        // Wait for every listener, but fail fast on the first error.
        futures::future::try_join_all(servers).await?;
        Ok(())
    }

    fn make_router(
        indexer: ChronikIndexerRef,
        node: NodeRef,
        pause_notify: PauseNotifyRef,
        settings: ChronikSettings,
        subscription_limiter: SubscriptionLimiterRef,
    ) -> Router {
        let enable_cors = settings.enable_cors;
        let mut router = Router::new()
            .route("/blockchain-info", routing::get(handle_blockchain_info))
            .route("/block/:hash_or_height", routing::get(handle_block))
            .route(
                "/block-header/:hash_or_height",
                routing::get(handle_block_header),
            )
            .route("/block-txs/:hash_or_height", routing::get(handle_block_txs))
            .route("/blocks/:start/:end", routing::get(handle_block_range))
            .route(
                "/block-headers/:start/:end",
                routing::get(handle_block_headers),
            )
            .route("/unconfirmed-txs", routing::get(handle_unconfirmed_txs))
            .route("/chronik-info", routing::get(handle_chronik_info))
            .route("/tx/:txid", routing::get(handle_tx))
            .route("/token/:txid", routing::get(handle_token_info))
            .route(
                "/validate-tx",
                routing::post(handle_validate_tx)
                    .on(MethodFilter::OPTIONS, handle_post_options),
            )
            .route(
                "/broadcast-tx",
                routing::post(handle_broadcast_tx)
                    .on(MethodFilter::OPTIONS, handle_post_options),
            )
            .route(
                "/broadcast-txs",
                routing::post(handle_broadcast_txs)
                    .on(MethodFilter::OPTIONS, handle_post_options),
            )
            .route("/raw-tx/:txid", routing::get(handle_raw_tx))
            .route(
                "/script/batch/utxos",
                routing::post(handle_script_batch_utxos)
                    .on(MethodFilter::OPTIONS, handle_post_options),
            )
            .route(
                "/script/batch/summary",
                routing::post(handle_script_batch_summary)
                    .on(MethodFilter::OPTIONS, handle_post_options),
            )
            .route(
                "/script/:type/:payload/confirmed-txs",
                routing::get(handle_script_confirmed_txs),
            )
            .route(
                "/script/:type/:payload/history",
                routing::get(handle_script_history),
            )
            .route(
                "/script/:type/:payload/unconfirmed-txs",
                routing::get(handle_script_unconfirmed_txs),
            )
            .route(
                "/script/:type/:payload/utxos",
                routing::get(handle_script_utxos),
            )
            .route(
                "/token-id/:token_id/confirmed-txs",
                routing::get(handle_token_id_confirmed_txs),
            )
            .route(
                "/token-id/:token_id/history",
                routing::get(handle_token_id_history),
            )
            .route(
                "/token-id/:token_id/unconfirmed-txs",
                routing::get(handle_token_id_unconfirmed_txs),
            )
            .route(
                "/token-id/:token_id/utxos",
                routing::get(handle_token_id_utxos),
            )
            .route(
                "/lokad-id/:lokad_id/confirmed-txs",
                routing::get(handle_lokad_id_confirmed_txs),
            )
            .route(
                "/lokad-id/:lokad_id/history",
                routing::get(handle_lokad_id_history),
            )
            .route(
                "/lokad-id/:lokad_id/unconfirmed-txs",
                routing::get(handle_lokad_id_unconfirmed_txs),
            )
            .route(
                "/plugin/:plugin_name/:group_hex/utxos",
                routing::get(handle_plugin_utxos),
            )
            .route(
                "/plugin/:plugin_name/:group_hex/confirmed-txs",
                routing::get(handle_plugin_confirmed_txs),
            )
            .route(
                "/plugin/:plugin_name/:group_hex/history",
                routing::get(handle_plugin_history),
            )
            .route(
                "/plugin/:plugin_name/:group_hex/unconfirmed-txs",
                routing::get(handle_plugin_unconfirmed_txs),
            )
            .route(
                "/plugin/:plugin_name/groups",
                routing::get(handle_plugin_groups),
            )
            .route("/ws", routing::get(handle_ws))
            .route("/pause", routing::get(handle_pause))
            .route("/resume", routing::get(handle_resume))
            .fallback(handlers::handle_not_found)
            .layer(Extension(indexer))
            .layer(Extension(node))
            .layer(Extension(pause_notify))
            .layer(Extension(settings))
            .layer(Extension(subscription_limiter))
            .layer(DefaultBodyLimit::max(MAX_REQUEST_BODY_SIZE));
        if enable_cors {
            router = router.layer(
                CorsLayer::new()
                    .allow_origin(AllowOrigin::any())
                    .allow_methods(AllowMethods::any()),
            );
        }
        router
    }
}

async fn handle_blockchain_info(
    Extension(indexer): Extension<ChronikIndexerRef>,
    Extension(node): Extension<NodeRef>,
) -> Result<Protobuf<proto::BlockchainInfo>, ReportError> {
    let indexer = indexer.read().await;
    let blocks = indexer.blocks(&node);
    Ok(Protobuf(blocks.blockchain_info()?))
}

async fn handle_chronik_info(
) -> Result<Protobuf<proto::ChronikInfo>, ReportError> {
    let this_chronik_version: String = ffi::format_full_version();
    let chronik_info = proto::ChronikInfo {
        version: this_chronik_version,
    };
    Ok(Protobuf(chronik_info))
}

async fn handle_block_range(
    Path((start_height, end_height)): Path<(i32, i32)>,
    Extension(indexer): Extension<ChronikIndexerRef>,
    Extension(node): Extension<NodeRef>,
) -> Result<Protobuf<proto::Blocks>, ReportError> {
    let indexer = indexer.read().await;
    let blocks = indexer.blocks(&node);
    Ok(Protobuf(blocks.by_range(start_height, end_height)?))
}

async fn handle_block(
    Path(hash_or_height): Path<String>,
    Extension(indexer): Extension<ChronikIndexerRef>,
    Extension(node): Extension<NodeRef>,
) -> Result<Protobuf<proto::Block>, ReportError> {
    let indexer = indexer.read().await;
    let blocks = indexer.blocks(&node);
    Ok(Protobuf(blocks.by_hash_or_height(hash_or_height)?))
}

async fn handle_block_header(
    Path(hash_or_height): Path<String>,
    Query(query_params): Query<HashMap<String, String>>,
    Extension(indexer): Extension<ChronikIndexerRef>,
    Extension(node): Extension<NodeRef>,
) -> Result<Protobuf<proto::BlockHeader>, ReportError> {
    let indexer = indexer.read().await;
    Ok(Protobuf(
        handlers::handle_block_header(
            hash_or_height,
            &query_params,
            &indexer,
            &node,
        )
        .await?,
    ))
}

async fn handle_block_headers(
    Path((start_height, end_height)): Path<(i32, i32)>,
    Query(query_params): Query<HashMap<String, String>>,
    Extension(indexer): Extension<ChronikIndexerRef>,
    Extension(node): Extension<NodeRef>,
) -> Result<Protobuf<proto::BlockHeaders>, ReportError> {
    let indexer = indexer.read().await;
    Ok(Protobuf(
        handlers::handle_block_headers(
            start_height,
            end_height,
            &query_params,
            &indexer,
            &node,
        )
        .await?,
    ))
}

async fn handle_block_txs(
    Path(hash_or_height): Path<String>,
    Query(query_params): Query<HashMap<String, String>>,
    Extension(indexer): Extension<ChronikIndexerRef>,
    Extension(node): Extension<NodeRef>,
) -> Result<Protobuf<proto::TxHistoryPage>, ReportError> {
    let indexer = indexer.read().await;
    Ok(Protobuf(
        handlers::handle_block_txs(
            hash_or_height,
            &query_params,
            &indexer,
            &node,
        )
        .await?,
    ))
}

async fn handle_unconfirmed_txs(
    Extension(indexer): Extension<ChronikIndexerRef>,
    Extension(node): Extension<NodeRef>,
) -> Result<Protobuf<proto::TxHistoryPage>, ReportError> {
    let indexer = indexer.read().await;
    Ok(Protobuf(
        handlers::handle_unconfirmed_txs(&indexer, &node).await?,
    ))
}

async fn handle_tx(
    Path(txid): Path<String>,
    Extension(indexer): Extension<ChronikIndexerRef>,
    Extension(node): Extension<NodeRef>,
) -> Result<Protobuf<proto::Tx>, ReportError> {
    let indexer = indexer.read().await;
    let txid = txid.parse::<TxId>().wrap_err(NotTxId(txid))?;
    Ok(Protobuf(indexer.txs(&node).tx_by_id(txid)?))
}

async fn handle_token_info(
    Path(txid): Path<String>,
    Extension(indexer): Extension<ChronikIndexerRef>,
    Extension(node): Extension<NodeRef>,
) -> Result<Protobuf<proto::TokenInfo>, ReportError> {
    let indexer = indexer.read().await;
    let txid = txid.parse::<TxId>().wrap_err(NotTxId(txid))?;
    Ok(Protobuf(indexer.txs(&node).token_info(&txid)?))
}

/// Wait until Chronik has processed validation-interface callbacks for the
/// txs just broadcast, so clients can query them immediately.
async fn sync_validation_interface_queue(
    node: &NodeRef,
) -> Result<(), ReportError> {
    let node = Arc::clone(node);
    tokio::task::spawn_blocking(move || {
        node.bridge.sync_with_validation_interface_queue();
    })
    .await
    .wrap_err("500: syncing validation interface queue failed")?;
    Ok(())
}

async fn handle_broadcast_tx(
    Extension(indexer): Extension<ChronikIndexerRef>,
    Extension(node): Extension<NodeRef>,
    Protobuf(request): Protobuf<proto::BroadcastTxRequest>,
) -> Result<Protobuf<proto::BroadcastTxResponse>, ReportError> {
    let timeout_finalization =
        verify_timeout_finalization(request.finalization_timeout_secs)?;
    // Drop indexer lock before syncing/waiting otherwise we get a deadlock
    let broadcast_result = {
        let indexer = indexer.read().await;
        indexer
            .broadcast(node.as_ref())
            .broadcast_txs(
                &[request.raw_tx.into()],
                request.skip_token_checks,
                !timeout_finalization.is_zero(),
            )
            .await
    };
    sync_validation_interface_queue(&node).await?;
    // BroadcastResult Drop unsubscribes txid SubsGroup entries (also if this
    // handler future is cancelled mid-wait by a client disconnect).
    let mut broadcast_result = broadcast_result?;
    broadcast_result
        .wait_for_finalization(timeout_finalization)
        .await?;
    Ok(Protobuf(proto::BroadcastTxResponse {
        txid: broadcast_result.txids[0].to_vec(),
    }))
}

async fn handle_broadcast_txs(
    Extension(indexer): Extension<ChronikIndexerRef>,
    Extension(node): Extension<NodeRef>,
    Protobuf(request): Protobuf<proto::BroadcastTxsRequest>,
) -> Result<Protobuf<proto::BroadcastTxsResponse>, ReportError> {
    let timeout_finalization =
        verify_timeout_finalization(request.finalization_timeout_secs)?;
    // Drop indexer lock before syncing/waiting otherwise we get a deadlock
    let broadcast_result = {
        let indexer = indexer.read().await;
        indexer
            .broadcast(node.as_ref())
            .broadcast_txs(
                &request
                    .raw_txs
                    .into_iter()
                    .map(Into::into)
                    .collect::<Vec<_>>(),
                request.skip_token_checks,
                !timeout_finalization.is_zero(),
            )
            .await
    };
    sync_validation_interface_queue(&node).await?;
    // BroadcastResult Drop unsubscribes txid SubsGroup entries (also if this
    // handler future is cancelled mid-wait by a client disconnect).
    let mut broadcast_result = broadcast_result?;
    broadcast_result
        .wait_for_finalization(timeout_finalization)
        .await?;
    Ok(Protobuf(proto::BroadcastTxsResponse {
        txids: broadcast_result
            .txids
            .iter()
            .map(|txid| txid.to_vec())
            .collect(),
    }))
}

async fn handle_validate_tx(
    Extension(indexer): Extension<ChronikIndexerRef>,
    Extension(node): Extension<NodeRef>,
    Protobuf(raw_tx): Protobuf<proto::RawTx>,
) -> Result<Protobuf<proto::Tx>, ReportError> {
    // Chain lookups stay under the indexer read lock. Plugin code runs on
    // Tokio's blocking pool: the lock is not held, and an async worker is
    // not occupied for the duration of the plugin.
    let preview = {
        let indexer = indexer.read().await;
        indexer
            .broadcast(node.as_ref())
            .prepare_validate_tx(raw_tx.raw_tx)?
    };
    let (preview, plugin_outputs) =
        tokio::task::spawn_blocking(move || -> Result<_> {
            let plugin_outputs = preview.plugin_outputs()?;
            Ok((preview, plugin_outputs))
        })
        .await
        .wrap_err("500: validate-tx plugin preview failed")??;
    Ok(Protobuf(preview.to_proto(&plugin_outputs)))
}

async fn handle_raw_tx(
    Path(txid): Path<String>,
    Extension(indexer): Extension<ChronikIndexerRef>,
    Extension(node): Extension<NodeRef>,
) -> Result<Protobuf<proto::RawTx>, ReportError> {
    let indexer = indexer.read().await;
    let txid = txid.parse::<TxId>().wrap_err(NotTxId(txid))?;
    Ok(Protobuf(indexer.txs(&node).raw_tx_by_id(&txid)?))
}

async fn handle_script_confirmed_txs(
    Path((script_type, payload)): Path<(String, String)>,
    Query(query_params): Query<HashMap<String, String>>,
    Extension(indexer): Extension<ChronikIndexerRef>,
    Extension(node): Extension<NodeRef>,
) -> Result<Protobuf<proto::TxHistoryPage>, ReportError> {
    let indexer = indexer.read().await;
    Ok(Protobuf(
        handlers::handle_script_confirmed_txs(
            &script_type,
            &payload,
            &query_params,
            &indexer,
            &node,
        )
        .await?,
    ))
}

async fn handle_script_history(
    Path((script_type, payload)): Path<(String, String)>,
    Query(query_params): Query<HashMap<String, String>>,
    Extension(indexer): Extension<ChronikIndexerRef>,
    Extension(node): Extension<NodeRef>,
) -> Result<Protobuf<proto::TxHistoryPage>, ReportError> {
    let indexer = indexer.read().await;
    Ok(Protobuf(
        handlers::handle_script_history(
            &script_type,
            &payload,
            &query_params,
            &indexer,
            &node,
        )
        .await?,
    ))
}

async fn handle_script_unconfirmed_txs(
    Path((script_type, payload)): Path<(String, String)>,
    Extension(indexer): Extension<ChronikIndexerRef>,
    Extension(node): Extension<NodeRef>,
) -> Result<Protobuf<proto::TxHistoryPage>, ReportError> {
    let indexer = indexer.read().await;
    Ok(Protobuf(
        handlers::handle_script_unconfirmed_txs(
            &script_type,
            &payload,
            &indexer,
            &node,
        )
        .await?,
    ))
}

async fn handle_script_utxos(
    Path((script_type, payload)): Path<(String, String)>,
    Extension(indexer): Extension<ChronikIndexerRef>,
    Extension(node): Extension<NodeRef>,
) -> Result<Protobuf<proto::ScriptUtxos>, ReportError> {
    let indexer = indexer.read().await;
    Ok(Protobuf(
        handlers::handle_script_utxos(&script_type, &payload, &indexer, &node)
            .await?,
    ))
}

/// Request the utxos for a batch of scripts in a single request.
///
/// Batch script UTXOs allow the caller to get UTXOs for multiple
/// scripts in a single request, which is more efficient than calling
/// the single script UTXOs endpoint multiple times.
/// Benchmarks show that this can be up to ~10x faster when getting
/// UTXOs for 500 scripts (max allowed) versus parallel calls to
/// the single script UTXOs endpoint. This benchmark was run against
/// a local Chronik regtest instance which makes it a best case
/// scenario for the parallel calls since there is no network
/// latency. Each one of the unique 500 scripts had a single UTXO and
/// all of them were confirmed in the same block.
/// The measurement was done 100 times for each method, the high and
/// low 10% outliers dropped and the min/max/avg calculated on the
/// remaining measurements.
///
/// Parallel single script UTXOs:
///     min=31.27ms / max=42.69ms / avg=35.68ms
/// Batch script UTXOs:
///     min=2.96ms / max=4.05ms / avg=3.34ms
async fn handle_script_batch_utxos(
    Extension(indexer): Extension<ChronikIndexerRef>,
    Extension(node): Extension<NodeRef>,
    Protobuf(request): Protobuf<proto::ScriptBatchUtxosRequest>,
) -> Result<Protobuf<proto::ScriptBatchUtxosResponse>, ReportError> {
    let scripts = request.params.map(|p| p.scripts).unwrap_or_default();
    let indexer = indexer.read().await;
    Ok(Protobuf(handlers::handle_script_utxos_batch(
        scripts, &indexer, &node,
    )?))
}

async fn handle_script_batch_summary(
    Extension(indexer): Extension<ChronikIndexerRef>,
    Extension(node): Extension<NodeRef>,
    Protobuf(request): Protobuf<proto::ScriptBatchSummaryRequest>,
) -> Result<Protobuf<proto::ScriptBatchSummaryResponse>, ReportError> {
    let scripts = request.params.map(|p| p.scripts).unwrap_or_default();
    let indexer = indexer.read().await;
    Ok(Protobuf(handlers::handle_script_batch_summary(
        scripts, &indexer, &node,
    )?))
}

async fn handle_token_id_confirmed_txs(
    Path(token_id_hex): Path<String>,
    Query(query_params): Query<HashMap<String, String>>,
    Extension(indexer): Extension<ChronikIndexerRef>,
    Extension(node): Extension<NodeRef>,
) -> Result<Protobuf<proto::TxHistoryPage>, ReportError> {
    let indexer = indexer.read().await;
    Ok(Protobuf(
        handlers::handle_token_id_confirmed_txs(
            &token_id_hex,
            &query_params,
            &indexer,
            &node,
        )
        .await?,
    ))
}

async fn handle_token_id_history(
    Path(token_id_hex): Path<String>,
    Query(query_params): Query<HashMap<String, String>>,
    Extension(indexer): Extension<ChronikIndexerRef>,
    Extension(node): Extension<NodeRef>,
) -> Result<Protobuf<proto::TxHistoryPage>, ReportError> {
    let indexer = indexer.read().await;
    Ok(Protobuf(
        handlers::handle_token_id_history(
            &token_id_hex,
            &query_params,
            &indexer,
            &node,
        )
        .await?,
    ))
}

async fn handle_token_id_unconfirmed_txs(
    Path(token_id_hex): Path<String>,
    Extension(indexer): Extension<ChronikIndexerRef>,
    Extension(node): Extension<NodeRef>,
) -> Result<Protobuf<proto::TxHistoryPage>, ReportError> {
    let indexer = indexer.read().await;
    Ok(Protobuf(
        handlers::handle_token_id_unconfirmed_txs(
            &token_id_hex,
            &indexer,
            &node,
        )
        .await?,
    ))
}

async fn handle_token_id_utxos(
    Path(token_id_hex): Path<String>,
    Extension(indexer): Extension<ChronikIndexerRef>,
    Extension(node): Extension<NodeRef>,
) -> Result<Protobuf<proto::Utxos>, ReportError> {
    let indexer = indexer.read().await;
    Ok(Protobuf(
        handlers::handle_token_id_utxos(&token_id_hex, &indexer, &node).await?,
    ))
}

async fn handle_lokad_id_confirmed_txs(
    Path(lokad_id_hex): Path<String>,
    Query(query_params): Query<HashMap<String, String>>,
    Extension(indexer): Extension<ChronikIndexerRef>,
    Extension(node): Extension<NodeRef>,
) -> Result<Protobuf<proto::TxHistoryPage>, ReportError> {
    let indexer = indexer.read().await;
    Ok(Protobuf(
        handlers::handle_lokad_id_confirmed_txs(
            &lokad_id_hex,
            &query_params,
            &indexer,
            &node,
        )
        .await?,
    ))
}

async fn handle_lokad_id_history(
    Path(lokad_id_hex): Path<String>,
    Query(query_params): Query<HashMap<String, String>>,
    Extension(indexer): Extension<ChronikIndexerRef>,
    Extension(node): Extension<NodeRef>,
) -> Result<Protobuf<proto::TxHistoryPage>, ReportError> {
    let indexer = indexer.read().await;
    Ok(Protobuf(
        handlers::handle_lokad_id_history(
            &lokad_id_hex,
            &query_params,
            &indexer,
            &node,
        )
        .await?,
    ))
}

async fn handle_lokad_id_unconfirmed_txs(
    Path(lokad_id_hex): Path<String>,
    Extension(indexer): Extension<ChronikIndexerRef>,
    Extension(node): Extension<NodeRef>,
) -> Result<Protobuf<proto::TxHistoryPage>, ReportError> {
    let indexer = indexer.read().await;
    Ok(Protobuf(
        handlers::handle_lokad_id_unconfirmed_txs(
            &lokad_id_hex,
            &indexer,
            &node,
        )
        .await?,
    ))
}

async fn handle_plugin_utxos(
    Path((plugin_name, payload)): Path<(String, String)>,
    Extension(indexer): Extension<ChronikIndexerRef>,
    Extension(node): Extension<NodeRef>,
) -> Result<Protobuf<proto::Utxos>, ReportError> {
    let indexer = indexer.read().await;
    Ok(Protobuf(
        handlers::handle_plugin_utxos(&plugin_name, &payload, &indexer, &node)
            .await?,
    ))
}

async fn handle_plugin_confirmed_txs(
    Path((plugin_name, payload)): Path<(String, String)>,
    Query(query_params): Query<HashMap<String, String>>,
    Extension(indexer): Extension<ChronikIndexerRef>,
    Extension(node): Extension<NodeRef>,
) -> Result<Protobuf<proto::TxHistoryPage>, ReportError> {
    let indexer = indexer.read().await;
    Ok(Protobuf(
        handlers::handle_plugin_confirmed_txs(
            &plugin_name,
            &payload,
            &query_params,
            &indexer,
            &node,
        )
        .await?,
    ))
}

async fn handle_plugin_unconfirmed_txs(
    Path((plugin_name, payload)): Path<(String, String)>,
    Extension(indexer): Extension<ChronikIndexerRef>,
    Extension(node): Extension<NodeRef>,
) -> Result<Protobuf<proto::TxHistoryPage>, ReportError> {
    let indexer = indexer.read().await;
    Ok(Protobuf(
        handlers::handle_plugin_unconfirmed_txs(
            &plugin_name,
            &payload,
            &indexer,
            &node,
        )
        .await?,
    ))
}

async fn handle_plugin_history(
    Path((plugin_name, payload)): Path<(String, String)>,
    Query(query_params): Query<HashMap<String, String>>,
    Extension(indexer): Extension<ChronikIndexerRef>,
    Extension(node): Extension<NodeRef>,
) -> Result<Protobuf<proto::TxHistoryPage>, ReportError> {
    let indexer = indexer.read().await;
    Ok(Protobuf(
        handlers::handle_plugin_history(
            &plugin_name,
            &payload,
            &query_params,
            &indexer,
            &node,
        )
        .await?,
    ))
}

async fn handle_plugin_groups(
    Path(plugin_name): Path<String>,
    Query(query_params): Query<HashMap<String, String>>,
    Extension(indexer): Extension<ChronikIndexerRef>,
) -> Result<Protobuf<proto::PluginGroups>, ReportError> {
    let indexer = indexer.read().await;
    Ok(Protobuf(
        handlers::handle_plugin_groups(&plugin_name, &query_params, &indexer)
            .await?,
    ))
}

async fn handle_pause(
    Extension(pause_notify): Extension<PauseNotifyRef>,
) -> Result<Protobuf<proto::Empty>, ReportError> {
    pause_notify.pause()?;
    Ok(Protobuf(proto::Empty {}))
}

async fn handle_resume(
    Extension(pause_notify): Extension<PauseNotifyRef>,
) -> Result<Protobuf<proto::Empty>, ReportError> {
    pause_notify.resume()?;
    Ok(Protobuf(proto::Empty {}))
}

async fn handle_ws(
    ws: WebSocketUpgrade,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    Extension(indexer): Extension<ChronikIndexerRef>,
    Extension(settings): Extension<ChronikSettings>,
    Extension(subscription_limiter): Extension<SubscriptionLimiterRef>,
) -> impl IntoResponse {
    ws.max_message_size(MAX_WS_MESSAGE_SIZE)
        .max_frame_size(MAX_WS_MESSAGE_SIZE)
        .on_upgrade(move |ws| {
            handle_subscribe_socket(
                ws,
                indexer,
                settings,
                subscription_limiter,
                addr.ip(),
            )
        })
}

async fn handle_post_options(
) -> Result<axum::http::Response<axum::body::Body>, ReportError> {
    axum::http::Response::builder()
        .header("Allow", "OPTIONS, HEAD, POST")
        .body(axum::body::Body::empty())
        .map_err(|err| ReportError(err.into()))
}
