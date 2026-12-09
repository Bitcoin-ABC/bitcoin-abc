// Copyright (c) 2024 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

//! Module for [`ChronikElectrumServer`].

use std::{
    cmp,
    collections::{HashMap, HashSet},
    net::{IpAddr, SocketAddr, ToSocketAddrs},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};

use abc_rust_error::Result;
use bitcoinsuite_core::{
    address::{CashAddress, CashAddressError},
    hash::{Hashed, Sha256, Sha256d},
    tx::TxId,
};
use bytes::Bytes;
use chronik_bridge::ffi;
use chronik_db::{group::GroupMember, groups::ScriptGroup};
use chronik_indexer::{
    indexer::ChronikIndexer,
    merkle::merkle_root_and_branch,
    query::{
        QueryBlockError, QueryBlocks, QueryGroupHistory,
        QueryGroupHistoryError, QueryGroupUtxosError, QueryTxError,
    },
    subs::BlockMsgType,
    subs_group::TxMsgType,
};
use chronik_proto::proto::{BlockMetadata, Tx};
use chronik_util::log_chronik;
use itertools::izip;
use karyon_jsonrpc::{
    client::ClientBuilder,
    error::RPCError,
    message, rpc_impl, rpc_method, rpc_pubsub_impl,
    server::{
        channel::{Channel, NewNotification, Subscription},
        ServerBuilder,
    },
};
use karyon_net::{
    tls::{ClientTlsConfig, ServerTlsConfig},
    Addr, Endpoint,
};
use rustls::{
    pki_types::{
        pem::PemObject,
        {CertificateDer, PrivateKeyDer},
    },
    RootCertStore,
};
use serde_json::{json, Map, Value};
use sha2::Digest;
use thiserror::Error;
use tokio::sync::{
    broadcast::error::{RecvError, TryRecvError},
    oneshot, watch, Mutex,
};
use versions::Versioning;

use crate::{
    server::{ChronikIndexerRef, NodeRef},
    subscription_limits::{
        SubscriptionClientKey, SubscriptionGuard, SubscriptionLimiterRef,
    },
    tasks::{wait_until_cancelled, ChronikTasks},
    {electrum::ChronikElectrumServerError::*, electrum_codec::ElectrumCodec},
};

/// Minimum protocol version implemented by this server
pub const ELECTRUM_PROTOCOL_MIN_VERSION: &str = "1.4";
/// Maximum protocol version implemented by this server
pub const ELECTRUM_PROTOCOL_MAX_VERSION: &str = "1.5.2";

// Fulcrum's application error codes are 1 (bad request), 2 (daemon error),
// 3 (excessive flood) and 4 (subscription limit exceeded).

/// Error code returned when the requested transaction history of a script hash
/// exceeds -chronikelectrummaxhistory.
const ELECTRUM_HISTORY_TOO_LARGE_ERROR_CODE: i32 = 100;

/// Chronik Electrum protocol
#[derive(Clone, Copy, Debug)]
pub enum ChronikElectrumProtocol {
    /// TCP
    Tcp,
    /// TLS
    Tls,
    /// WS
    Ws,
    /// WSS
    Wss,
}

/// Params defining what and where to serve for [`ChronikElectrumServer`].
#[derive(Clone, Debug)]
pub struct ChronikElectrumServerParams {
    /// Host address (port + IP) where to serve the electrum server at.
    pub hosts: Vec<(SocketAddr, ChronikElectrumProtocol)>,
    /// Host URL (fqdn) where this server is deployed. This is used to
    /// advertise in the server.features() response so other peers don't
    /// drop the connection. Note: there is no verification on this value.
    pub url: String,
    /// Indexer to read data from
    pub indexer: ChronikIndexerRef,
    /// Access to the bitcoind node
    pub node: NodeRef,
    /// The TLS certificate chain file
    pub tls_cert_path: String,
    /// The TLS private key file
    pub tls_privkey_path: String,
    /// Maximum transaction history length
    pub max_history: u32,
    /// Server donation address
    pub donation_address: String,
    /// Peers validation interval in seconds
    pub peers_validation_interval: u32,
    /// Drop clients idle (no inbound data) this many seconds; 0 disables
    pub idle_timeout: u32,
    /// Shared subscription limiter (Electrum + Chronik WS)
    pub subscription_limiter: SubscriptionLimiterRef,
    /// Shared async task registry for cooperative shutdown
    pub tasks: Arc<ChronikTasks>,
}

/// Chronik Electrum server, holding all the data/handles required to serve an
/// instance.
#[derive(Debug)]
pub struct ChronikElectrumServer {
    hosts: Vec<(SocketAddr, ChronikElectrumProtocol)>,
    url: String,
    indexer: ChronikIndexerRef,
    node: NodeRef,
    tls_cert_path: String,
    tls_privkey_path: String,
    max_history: u32,
    donation_address: String,
    peers_validation_interval: u32,
    idle_timeout: u32,
    subscription_limiter: SubscriptionLimiterRef,
    tasks: Arc<ChronikTasks>,
}

/// Errors for [`ChronikElectrumServer`].
#[derive(Debug, Eq, Error, PartialEq)]
pub enum ChronikElectrumServerError {
    /// Binding to host address failed
    #[error("Chronik Electrum failed binding to {0}: {1}")]
    FailedBindingAddress(SocketAddr, String),

    /// Serving Electrum failed
    #[error("Chronik Electrum failed serving: {0}")]
    ServingFailed(String),

    /// Chronik Electrum TLS invalid configuration
    #[error("Chronik Electrum TLS configuration is invalid: {0}")]
    InvalidTlsConfiguration(String),

    /// Chronik Electrum TLS configuration failed
    #[error("Chronik Electrum TLS configuration failed: {0}")]
    TlsConfigurationFailed(String),

    /// Missing certificate chain file
    #[error(
        "Chronik Electrum TLS configuration requires a certificate chain file \
         (see -chronikelectrumcert)"
    )]
    MissingCertificateFile,

    /// Certificate chain file not found
    #[error(
        "Chronik Electrum TLS configuration failed to open the certificate \
         chain file {0}: {1}"
    )]
    CertificateFileNotFound(String, String),

    /// Missing private key file
    #[error(
        "Chronik Electrum TLS configuration requires a private key file (see \
         -chronikelectrumprivkey)"
    )]
    MissingPrivateKeyFile,

    /// Private key file not found
    #[error(
        "Chronik Electrum TLS configuration failed to open the private key \
         file {0}, {1}"
    )]
    PrivateKeyFileNotFound(String, String),
}

fn electrum_notification_encoder(nt: NewNotification) -> message::Notification {
    message::Notification {
        jsonrpc: message::JSONRPC_VERSION.to_string(),
        method: nt.method,
        params: Some(nt.result),
    }
}

impl ChronikElectrumServer {
    /// Binds the Chronik server on the given hosts
    pub fn setup(params: ChronikElectrumServerParams) -> Result<Self> {
        Ok(ChronikElectrumServer {
            hosts: params.hosts,
            url: params.url,
            indexer: params.indexer,
            node: params.node,
            tls_cert_path: params.tls_cert_path,
            tls_privkey_path: params.tls_privkey_path,
            max_history: params.max_history,
            donation_address: params.donation_address,
            peers_validation_interval: params.peers_validation_interval,
            idle_timeout: params.idle_timeout,
            subscription_limiter: params.subscription_limiter,
            tasks: params.tasks,
        })
    }

    /// Start the Chronik electrum server
    pub async fn serve(self) -> Result<()> {
        let genesis_hash = self.node.bridge.get_genesis_hash();
        let genesis_hash = Sha256::from_le_bytes(genesis_hash.data).hex_be();
        let tasks = self.tasks;

        // The behavior is to bind the endpoint name to its method name like so:
        // endpoint.method as the name of the RPC
        let server_endpoint = Arc::new(ChronikElectrumRPCServerEndpoint {
            donation_address: self.donation_address,
            url: self.url,
            hosts: self.hosts.clone(),
            genesis_hash,
            peers: Mutex::new(Vec::new()),
            peers_validation_interval: self.peers_validation_interval,
        });

        // Validate peers periodically in the background unless validation is
        // disabled (i.e. validation interval is set to 0)
        if self.peers_validation_interval > 0 {
            let moved_endpoint = server_endpoint.clone();
            let cancel_rx = tasks.cancel_receiver();
            let peers_validation_interval = self.peers_validation_interval;
            tasks.spawn(async move {
                let mut interval =
                    tokio::time::interval(tokio::time::Duration::from_secs(
                        peers_validation_interval as u64,
                    ));

                loop {
                    tokio::select! {
                        _ = interval.tick() => {
                            // Also race cancel against the validation pass
                            // itself: otherwise network I/O in validate_peers
                            // can hold ChronikTasks::shutdown until the full
                            // timeout.
                            tokio::select! {
                                // This might fail, in this case we just wait
                                // for the next interval and retry
                                _ = moved_endpoint.validate_peers() => {}
                                _ = wait_until_cancelled(
                                    cancel_rx.clone(),
                                ) => break,
                            }
                        }
                        _ = wait_until_cancelled(cancel_rx.clone()) => break,
                    }
                }
            });
        } else {
            log_chronik!(
                "Electrum peers validation is disabled, server.add_peer will \
                 reject peers and server.peers.subscribe will not share any \
                 peer\n"
            );
        }

        let blockchain_endpoint =
            Arc::new(ChronikElectrumRPCBlockchainEndpoint {
                indexer: self.indexer.clone(),
                node: self.node.clone(),
                max_history: self.max_history,
                subscription_limiter: self.subscription_limiter.clone(),
                notify_tasks: Arc::new(Mutex::new(HashMap::new())),
                watched_conns: Arc::new(Mutex::new(HashSet::new())),
                next_notify_token: AtomicU64::new(1),
                tasks: Arc::clone(&tasks),
            });

        let mempool_endpoint = Arc::new(ChronikElectrumRPCMempoolEndpoint {
            indexer: self.indexer,
            node: self.node,
        });

        let tls_cert_path = self.tls_cert_path.clone();
        let tls_privkey_path = self.tls_privkey_path.clone();
        let idle_timeout = self.idle_timeout;

        let servers = izip!(
            self.hosts,
            std::iter::repeat(server_endpoint),
            std::iter::repeat(blockchain_endpoint),
            std::iter::repeat(mempool_endpoint),
            std::iter::repeat(tls_cert_path),
            std::iter::repeat(tls_privkey_path),
            std::iter::repeat(tasks.cancel_receiver())
        )
        .map(
            |(
                (host, protocol),
                server_endpoint,
                blockchain_endpoint,
                mempool_endpoint,
                tls_cert_path,
                tls_privkey_path,
                cancel_rx,
            )| {
                Box::pin(async move {
                    let mut require_tls_config = false;
                    // Don't use the karyon Endpoint parsing as it doesn't
                    // appear to support IPv6.
                    let endpoint = match protocol {
                        ChronikElectrumProtocol::Tcp => {
                            Endpoint::Tcp(Addr::Ip(host.ip()), host.port())
                        }
                        ChronikElectrumProtocol::Tls => {
                            require_tls_config = true;
                            Endpoint::Tls(Addr::Ip(host.ip()), host.port())
                        }
                        ChronikElectrumProtocol::Ws => {
                            // Prefer constructing via URL: Ws/Wss take Url in
                            // karyon_net 1.0. Bracket IPv6 for a valid URL.
                            let url = match host.ip() {
                                IpAddr::V4(ip) => {
                                    format!("ws://{}:{}", ip, host.port())
                                }
                                IpAddr::V6(ip) => {
                                    format!("ws://[{}]:{}", ip, host.port())
                                }
                            };
                            url.parse::<Endpoint>().map_err(|err| {
                                FailedBindingAddress(host, err.to_string())
                            })?
                        }
                        ChronikElectrumProtocol::Wss => {
                            require_tls_config = true;
                            let url = match host.ip() {
                                IpAddr::V4(ip) => {
                                    format!("wss://{}:{}", ip, host.port())
                                }
                                IpAddr::V6(ip) => {
                                    format!("wss://[{}]:{}", ip, host.port())
                                }
                            };
                            url.parse::<Endpoint>().map_err(|err| {
                                FailedBindingAddress(host, err.to_string())
                            })?
                        }
                    };

                    let mut builder = ServerBuilder::new_with_codec(
                        endpoint,
                        ElectrumCodec {},
                    )
                    .map_err(|err| FailedBindingAddress(host, err.to_string()))?
                    .with_ws_codec(ElectrumCodec {});

                    if require_tls_config {
                        if tls_cert_path.is_empty() {
                            return Err(MissingCertificateFile);
                        }
                        if tls_privkey_path.is_empty() {
                            return Err(MissingPrivateKeyFile);
                        }

                        let certs: Vec<_> = CertificateDer::pem_file_iter(
                            tls_cert_path.as_str(),
                        )
                        .map_err(|err| {
                            CertificateFileNotFound(
                                tls_cert_path,
                                err.to_string(),
                            )
                        })?
                        .map(|cert| cert.unwrap())
                        .collect();
                        let private_key = PrivateKeyDer::from_pem_file(
                            tls_privkey_path.as_str(),
                        )
                        .map_err(|err| {
                            PrivateKeyFileNotFound(
                                tls_privkey_path,
                                err.to_string(),
                            )
                        })?;

                        let tls_config = rustls::ServerConfig::builder()
                            .with_no_client_auth()
                            .with_single_cert(certs, private_key)
                            .map_err(|err| {
                                InvalidTlsConfiguration(err.to_string())
                            })?;
                        builder = builder
                            .tls_config(ServerTlsConfig {
                                server_config: tls_config,
                            })
                            .map_err(|err| {
                                TlsConfigurationFailed(err.to_string())
                            })?;
                    }

                    builder = builder.with_notification_encoder(
                        electrum_notification_encoder,
                    );
                    if idle_timeout > 0 {
                        builder = builder.read_timeout(Duration::from_secs(
                            idle_timeout.into(),
                        ));
                    }

                    let server = builder
                        .service(server_endpoint)
                        .service(blockchain_endpoint.clone())
                        .service(mempool_endpoint)
                        .pubsub_service(blockchain_endpoint)
                        .build()
                        .await
                        .map_err(|err| ServingFailed(err.to_string()))?;
                    tokio::select! {
                        result = server.start_block() => {
                            result.map_err(|err| {
                                ServingFailed(err.to_string())
                            })?;
                        }
                        _ = wait_until_cancelled(cancel_rx) => {}
                    }

                    Ok::<(), ChronikElectrumServerError>(())
                })
            },
        );

        // Wait for every host, but fail fast on the first error so the caller
        // can abort on a bind/TLS failure.
        futures::future::try_join_all(servers).await?;
        Ok(())
    }
}

/// Enforce maximum number of parameters for a JSONRPC method
macro_rules! check_max_number_of_params {
    ($params:expr, $max_num_params:expr) => {
        let mut err_max =
            format!("Expected at most {} parameter", $max_num_params);
        if $max_num_params != 1 {
            err_max.push_str("s");
        }
        match $params {
            Value::Array(ref arr) => {
                if arr.len() > $max_num_params {
                    return Err(RPCError::InvalidParams(err_max));
                }
            }
            Value::Object(ref obj) => {
                if obj.len() > $max_num_params {
                    return Err(RPCError::InvalidParams(err_max));
                }
            }
            Value::Null => {
                if $max_num_params != 0 {
                    return Err(RPCError::InvalidParams(
                        "Missing required params".to_string(),
                    ));
                }
            }
            _ => {
                return Err(RPCError::InvalidParams(
                    "'params' must be an array or an object".to_string(),
                ))
            }
        };
    };
}

/// Get a mandatory JSONRPC param by index or by name.
macro_rules! get_param {
    ($params:expr, $index:expr, $key:expr) => {{
        match $params {
            Value::Array(ref arr) => Ok(arr
                .get($index)
                .ok_or(RPCError::InvalidParams(format!(
                    "Missing mandatory '{}' parameter",
                    $key
                )))?
                .clone()),
            Value::Object(ref obj) => match obj.get($key) {
                Some(value) => Ok(value.clone()),
                None => Err(RPCError::InvalidParams(format!(
                    "Missing mandatory '{}' parameter",
                    $key
                ))),
            },
            _ => Err(RPCError::InvalidParams(
                "'params' must be an array or an object".to_string(),
            )),
        }
    }};
}

/// Get an optional JSONRPC param by index or by name, return the
/// provided default if the param not specified.
macro_rules! get_optional_param {
    ($params:expr, $index:expr, $key:expr, $default:expr) => {{
        match $params {
            Value::Array(ref arr) => match arr.get($index) {
                Some(val) => Ok(val.clone()),
                None => Ok($default),
            },
            Value::Object(ref obj) => match obj.get($key) {
                Some(value) => Ok(value.clone()),
                None => Ok($default),
            },
            _ => Err(RPCError::InvalidParams(
                "'params' must be an array or an object".to_string(),
            )),
        }
    }};
}

/// Generate the address.* variant of a scripthash.* endpoint
macro_rules! address_wrapper {
    ($params:expr, $self:ident, $endpoint:ident) => {{
        address_wrapper!($params, $self, $endpoint, 1)
    }};
    // Forward the parameters after the address to the scripthash.* endpoint
    ($params:expr, $self:ident, $endpoint:ident, $max_num_params:expr) => {{
        check_max_number_of_params!($params, $max_num_params);

        let address = match get_param!($params, 0, "address")? {
            Value::String(v) => Ok(v),
            _ => Err(RPCError::CustomError(1, "Invalid address".to_string())),
        }?;

        let scripthash = json!(address_to_scripthash(&address)?.hex_be());

        let scripthash_params = match $params {
            Value::Array(mut arr) => {
                arr[0] = scripthash;
                Value::Array(arr)
            }
            Value::Object(mut obj) => {
                obj.remove("address");
                obj.insert("scripthash".to_string(), scripthash);
                Value::Object(obj)
            }
            // Unreachable, get_param! fails for other types
            _ => json!([scripthash]),
        };

        $self.$endpoint(scripthash_params).await
    }};
}

struct ElectrumPeer {
    url: String,
    ip_addr: IpAddr,
    max_protocol_version: String,
    pruning: Option<i64>,
    tcp_port: Option<u16>,
    ssl_port: Option<u16>,
    validated: bool,
}

struct ChronikElectrumRPCServerEndpoint {
    donation_address: String,
    hosts: Vec<(SocketAddr, ChronikElectrumProtocol)>,
    url: String,
    genesis_hash: String,
    peers: Mutex<Vec<ElectrumPeer>>,
    /// Interval in seconds between peer validation passes; 0 disables
    /// validation and causes server.add_peer to reject peers.
    peers_validation_interval: u32,
}

struct ChronikElectrumRPCBlockchainEndpoint {
    indexer: ChronikIndexerRef,
    node: NodeRef,
    max_history: u32,
    subscription_limiter: SubscriptionLimiterRef,
    /// Active notification tasks and their limiter guards, keyed by
    /// `(channel pointer, subscription id)`.
    notify_tasks: Arc<Mutex<HashMap<(usize, u32), ActiveElectrumSub>>>,
    /// Channel pointers that already have a disconnect watcher.
    watched_conns: Arc<Mutex<HashSet<usize>>>,
    /// Monotonic token minted for each tracked notification task.
    next_notify_token: AtomicU64,
    /// Shared async task registry for cooperative shutdown
    tasks: Arc<ChronikTasks>,
}

/// An Electrum notification task plus the optional limiter slot it holds.
struct ActiveElectrumSub {
    /// Identifies this task instance so stale cleanup cannot remove a newer
    /// registration for the same `(channel, sub_id)`.
    token: u64,
    /// Cooperative cancel so the task can release indexer subscriptions and
    /// log unsubscription before exiting.
    cancel: oneshot::Sender<()>,
    /// Dropped synchronously on unsubscribe / disconnect so the slot is
    /// freed without waiting for the next indexer event. `None` for
    /// subscriptions that are not subject to the limiter (e.g. headers).
    _guard: Option<SubscriptionGuard>,
}

struct ChronikElectrumRPCMempoolEndpoint {
    indexer: ChronikIndexerRef,
    node: NodeRef,
}

fn get_version() -> String {
    let client_name = ffi::client_name();
    let version_number = ffi::format_full_version();
    format!("{client_name} {version_number}")
}

fn channel_ptr(chan: &Arc<Channel>) -> usize {
    Arc::as_ptr(chan) as usize
}

/// Attribute Electrum subscriptions by peer IP when karyon exposes one.
///
/// Falls back to the channel pointer if the peer address is unavailable
/// (e.g. Unix sockets), so those clients are not collapsed into one bucket.
fn subscription_client_key(chan: &Arc<Channel>) -> SubscriptionClientKey {
    match chan
        .peer_endpoint()
        .and_then(|endpoint| endpoint.addr().ok())
    {
        Some(Addr::Ip(ip)) => SubscriptionClientKey::Ip(ip),
        _ => SubscriptionClientKey::Connection(channel_ptr(chan)),
    }
}

impl ChronikElectrumRPCBlockchainEndpoint {
    /// Register a notification task so unsubscribe / disconnect can cancel it
    /// and drop its limiter guard immediately.
    async fn track_notify_task(
        &self,
        chan: &Arc<Channel>,
        sub_id: u32,
        token: u64,
        cancel: oneshot::Sender<()>,
        guard: Option<SubscriptionGuard>,
    ) {
        let ptr = channel_ptr(chan);
        let prev = self.notify_tasks.lock().await.insert(
            (ptr, sub_id),
            ActiveElectrumSub {
                token,
                cancel,
                _guard: guard,
            },
        );
        if let Some(prev) = prev {
            // Cancel the task we just replaced, otherwise it keeps notifying
            // while untracked. Dropping `_guard` frees its limiter slot.
            let _ = prev.cancel.send(());
        }
        self.ensure_disconnect_watcher(chan).await;
    }

    /// Remove a map entry only when it still belongs to `token`.
    async fn remove_notify_task_if_token(
        notify_tasks: &Mutex<HashMap<(usize, u32), ActiveElectrumSub>>,
        chan_ptr: usize,
        sub_id: u32,
        token: u64,
    ) {
        let mut tasks = notify_tasks.lock().await;
        let key = (chan_ptr, sub_id);
        if tasks.get(&key).is_some_and(|active| active.token == token) {
            tasks.remove(&key);
        }
    }

    /// Spawn a notification task that does not start until it is registered.
    ///
    /// `make_fut` receives a cancel receiver that completes on unsubscribe or
    /// disconnect, and a shutdown receiver that completes on Chronik interrupt.
    /// The task waits on a oneshot start signal sent after
    /// [`Self::track_notify_task`]. If this future is cancelled before the
    /// signal is sent, dropping the sender makes the task exit (and drop any
    /// guard that was already inserted for this task's token).
    async fn spawn_tracked_notify_task<F, Fut>(
        &self,
        chan: &Arc<Channel>,
        sub_id: u32,
        guard: Option<SubscriptionGuard>,
        make_fut: F,
    ) where
        F: FnOnce(oneshot::Receiver<()>, watch::Receiver<bool>) -> Fut,
        Fut: std::future::Future<Output = ()> + Send + 'static,
    {
        let token = self.next_notify_token.fetch_add(1, Ordering::Relaxed);
        let (start_tx, start_rx) = oneshot::channel();
        let (cancel_tx, cancel_rx) = oneshot::channel();
        let notify_tasks = Arc::clone(&self.notify_tasks);
        let chan_ptr = channel_ptr(chan);
        let fut = make_fut(cancel_rx, self.tasks.cancel_receiver());
        self.tasks.spawn(async move {
            if start_rx.await.is_err() {
                // Registration was cancelled; drop any late-inserted guard
                // for this token only.
                Self::remove_notify_task_if_token(
                    &notify_tasks,
                    chan_ptr,
                    sub_id,
                    token,
                )
                .await;
                return;
            }
            fut.await;
            // Natural exit: free the limiter slot if unsubscribe did not, but
            // only if we still own the map entry.
            Self::remove_notify_task_if_token(
                &notify_tasks,
                chan_ptr,
                sub_id,
                token,
            )
            .await;
        });
        self.track_notify_task(chan, sub_id, token, cancel_tx, guard)
            .await;
        let _ = start_tx.send(());
    }

    /// Cancel the notification task and drop its limiter guard.
    async fn cancel_notify_task(&self, chan: &Arc<Channel>, sub_id: u32) {
        if let Some(active) = self
            .notify_tasks
            .lock()
            .await
            .remove(&(channel_ptr(chan), sub_id))
        {
            let _ = active.cancel.send(());
            // `_guard` drops here and frees the limiter slot.
        }
    }

    /// When the karyon [`Channel`] is dropped (client disconnect), cancel any
    /// remaining notification tasks for that connection.
    async fn ensure_disconnect_watcher(&self, chan: &Arc<Channel>) {
        let ptr = channel_ptr(chan);
        {
            let mut watched = self.watched_conns.lock().await;
            if !watched.insert(ptr) {
                return;
            }
        }

        let weak = Arc::downgrade(chan);
        let notify_tasks = Arc::clone(&self.notify_tasks);
        let watched_conns = Arc::clone(&self.watched_conns);
        let cancel_rx = self.tasks.cancel_receiver();
        self.tasks.spawn(async move {
            loop {
                if weak.strong_count() == 0 {
                    break;
                }
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_secs(1)) => {}
                    _ = wait_until_cancelled(cancel_rx.clone()) => return,
                }
            }
            let mut tasks = notify_tasks.lock().await;
            let keys: Vec<_> = tasks
                .keys()
                .filter(|(chan_ptr, _)| *chan_ptr == ptr)
                .copied()
                .collect();
            for key in keys {
                if let Some(active) = tasks.remove(&key) {
                    let _ = active.cancel.send(());
                    // `_guard` drops with `active`.
                }
            }
            watched_conns.lock().await.remove(&ptr);
        });
    }
}

impl ChronikElectrumRPCServerEndpoint {
    async fn validate_peers(&self) -> Result<(), RPCError> {
        let mut peers = self.peers.lock().await;

        let check_protocol_features = async |peer: &ElectrumPeer,
                                             feature_field: &str,
                                             scheme: &str,
                                             expected_port: i64|
               -> bool {
            let endpoint =
                format!("{}://{}:{}", scheme, peer.ip_addr, expected_port);
            let Ok(client) = (match ClientBuilder::new_with_codec(
                endpoint,
                ElectrumCodec {},
            ) {
                Ok(client) => {
                    let client = match scheme {
                        "tls" => {
                            let root_store = RootCertStore {
                                roots: webpki_roots::TLS_SERVER_ROOTS.into(),
                            };
                            let tls_config = rustls::ClientConfig::builder()
                                .with_root_certificates(root_store)
                                .with_no_client_auth();
                            let Ok(client) =
                                client.tls_config(ClientTlsConfig {
                                    client_config: tls_config,
                                    dns_name: peer.url.clone(),
                                })
                            else {
                                return false;
                            };
                            client
                        }
                        _ => client,
                    };
                    client.build().await
                }
                Err(_) => {
                    return false;
                }
            }) else {
                return false;
            };

            let Ok(features): Result<Value, _> =
                client.call("server.features", ()).await
            else {
                return false;
            };

            if !features.get("genesis_hash").is_some_and(|genesis| {
                genesis
                    .as_str()
                    .is_some_and(|genesis| genesis == self.genesis_hash)
            }) {
                // The genesis doesn't match, the peer might be on another
                // chain
                return false;
            };

            features.get("hosts").is_some_and(|hosts| {
                hosts.get(&peer.url).is_some_and(|host| {
                    host.get(feature_field).is_some_and(|port| {
                        if !port.is_i64() {
                            return false;
                        }
                        port.as_i64().unwrap() == expected_port
                    })
                })
            })
        };

        for peer in (*peers).as_mut_slice() {
            if peer.tcp_port.is_none() && peer.ssl_port.is_none() {
                // No tcp nor ssl, nothing to validate
                continue;
            }

            // Check the ip is within the resolved url ips
            let mut ip_found = false;
            if let Ok(addrs) = format!("{}:0", peer.url).to_socket_addrs() {
                for addr in addrs {
                    ip_found |= addr.ip() == peer.ip_addr;
                }
            }
            if !ip_found {
                continue;
            }

            // Validate the tcp port is reachable and advertised properly
            if let Some(port) = peer.tcp_port {
                if !check_protocol_features(
                    peer,
                    "tcp_port",
                    "tcp",
                    port as i64,
                )
                .await
                {
                    peer.validated = false;
                    continue;
                }
            }

            // Repeat with the ssl port
            if let Some(port) = peer.ssl_port {
                if !check_protocol_features(
                    peer,
                    "ssl_port",
                    "tls",
                    port as i64,
                )
                .await
                {
                    peer.validated = false;
                    continue;
                }
            }

            // Everything was correct, validate the peer
            peer.validated = true;
        }

        Ok(())
    }
}

#[rpc_impl(name = "server")]
impl ChronikElectrumRPCServerEndpoint {
    async fn donation_address(&self, params: Value) -> Result<Value, RPCError> {
        check_max_number_of_params!(params, 0);
        Ok(json!(self.donation_address))
    }

    async fn ping(&self, params: Value) -> Result<Value, RPCError> {
        check_max_number_of_params!(params, 0);
        Ok(Value::Null)
    }

    async fn version(&self, params: Value) -> Result<Value, RPCError> {
        check_max_number_of_params!(params, 2);
        let _client_name =
            get_optional_param!(params, 0, "client_name", json!(""))?;
        let client_protocol_versions =
            get_optional_param!(params, 1, "protocol_version", json!("1.4"))?;
        let unsup_version_err = || {
            RPCError::CustomError(1, "Unsupported protocol version".to_string())
        };
        // The client sends either a [min, max] range of versions, or a single
        // version string which is equivalent to a range with min == max.
        let (min_version_str, max_version_str) = match client_protocol_versions
        {
            Value::String(version_string) => {
                (version_string.clone(), version_string)
            }
            Value::Array(arr) => {
                if arr.len() != 2 {
                    return Err(unsup_version_err());
                }
                let bad_version_err = || {
                    RPCError::CustomError(
                        1,
                        format!("Bad version tuple: {arr:?}"),
                    )
                };
                let min_version_str =
                    arr[0].as_str().ok_or_else(bad_version_err)?.to_string();
                let max_version_str =
                    arr[1].as_str().ok_or_else(bad_version_err)?.to_string();
                let min_version = Versioning::new(&min_version_str)
                    .ok_or_else(bad_version_err)?;
                let max_version = Versioning::new(&max_version_str)
                    .ok_or_else(bad_version_err)?;
                // Only allow versions in the correct order
                if min_version > max_version {
                    return Err(bad_version_err());
                }
                (min_version_str, max_version_str)
            }
            _ => {
                return Err(unsup_version_err());
            }
        };
        let min_version =
            Versioning::new(&min_version_str).ok_or_else(unsup_version_err)?;
        let max_version =
            Versioning::new(&max_version_str).ok_or_else(unsup_version_err)?;

        // Negotiate the highest version supported by both the client and the
        // server.
        let server_min_version =
            Versioning::new(ELECTRUM_PROTOCOL_MIN_VERSION).unwrap();
        let server_max_version =
            Versioning::new(ELECTRUM_PROTOCOL_MAX_VERSION).unwrap();
        let negotiated_version = if max_version >= server_max_version {
            ELECTRUM_PROTOCOL_MAX_VERSION.to_string()
        } else {
            max_version_str
        };
        let negotiated = Versioning::new(&negotiated_version).unwrap();
        if negotiated < min_version || negotiated < server_min_version {
            return Err(unsup_version_err());
        }

        Ok(json!([get_version(), negotiated_version]))
    }

    async fn features(&self, _params: Value) -> Result<Value, RPCError> {
        let mut protocol_ports = Map::new();
        for (host, protocol) in &self.hosts {
            // Extract all enabled protocols and the port used
            match protocol {
                ChronikElectrumProtocol::Tcp => {
                    protocol_ports
                        .insert("tcp_port".to_owned(), host.port().into());
                }
                ChronikElectrumProtocol::Tls => {
                    protocol_ports
                        .insert("ssl_port".to_owned(), host.port().into());
                }
                ChronikElectrumProtocol::Ws => {
                    protocol_ports
                        .insert("ws_port".to_owned(), host.port().into());
                }
                ChronikElectrumProtocol::Wss => {
                    protocol_ports
                        .insert("wss_port".to_owned(), host.port().into());
                }
            };
        }
        Ok(json!({
            "genesis_hash": self.genesis_hash,
            "hash_function": "sha256",
            "server_version": get_version(),
            "protocol_min": ELECTRUM_PROTOCOL_MIN_VERSION,
            "protocol_max": ELECTRUM_PROTOCOL_MAX_VERSION,
            // Pruning is not allowed with chronik
            "pruning": Value::Null,
            "hosts": {
                &self.url: protocol_ports,
            },
            // This is an optional key added in ElectrumX version 1.4.5 but we
            // can explicitly deny the feature as it's not supported on eCash.
            "dsproof": false,
        }))
    }

    async fn add_peer(&self, params: Value) -> Result<Value, RPCError> {
        // Peer discovery is inactive when validation is disabled: do not
        // process peers that could never be advertised via peers.subscribe.
        if self.peers_validation_interval == 0 {
            return Ok(json!(false));
        }

        let mut peers = self.peers.lock().await;

        // Limit the number of peers we can store. If the peers list is full
        // already, bail early
        const MAX_PEERS: usize = 10;
        if peers.len() >= MAX_PEERS {
            return Ok(json!(false));
        }

        let mut features = match get_param!(params, 0, "features")? {
            Value::Object(v) => Ok(v),
            _ => Err(RPCError::CustomError(
                1,
                "sever.add_peer expected a non-empty dictionary argument"
                    .to_string(),
            )),
        }?;

        // Mandatory params
        let Some(max_protocol_version) = features.remove("protocol_max") else {
            return Ok(json!(false));
        };
        let max_protocol_version: String = match max_protocol_version.as_str() {
            Some(max_protocol_version) => max_protocol_version.into(),
            None => {
                return Ok(json!(false));
            }
        };

        let Some(hosts) = features.remove("hosts") else {
            return Ok(json!(false));
        };
        let Some(hosts) = hosts.as_object() else {
            return Ok(json!(false));
        };

        if hosts.is_empty() {
            return Ok(json!(false));
        }

        // From there it's only optional params
        let pruning = features
            .remove("pruning")
            .and_then(|pruning| pruning.as_i64());

        let mut peers_to_add = Vec::new();
        for (url, protocols) in hosts {
            for peer in &*peers {
                if &peer.url == url {
                    // Don't allow duplicates
                    return Ok(json!(false));
                }
            }

            // We need a port to resolve the url, just use 0
            let Ok(mut addrs) = format!("{url}:0").to_socket_addrs() else {
                return Ok(json!(false));
            };
            // Use the first IPv4 if several are available, the first address
            // otherwise
            let ip_addr =
                match addrs.find(|addr| addr.is_ipv4()).or(addrs.next()) {
                    Some(addr) => addr.ip(),
                    None => return Ok(json!(false)),
                };

            let tcp_port = match protocols.get("tcp_port") {
                Some(tcp_port) => {
                    let Some(tcp_port) = tcp_port.as_i64() else {
                        return Ok(json!(false));
                    };
                    match u16::try_from(tcp_port) {
                        Ok(tcp_port) => Some(tcp_port),
                        _ => return Ok(json!(false)),
                    }
                }
                None => None,
            };
            let ssl_port = match protocols.get("ssl_port") {
                Some(ssl_port) => {
                    let Some(ssl_port) = ssl_port.as_i64() else {
                        return Ok(json!(false));
                    };
                    match u16::try_from(ssl_port) {
                        Ok(ssl_port) => Some(ssl_port),
                        _ => return Ok(json!(false)),
                    }
                }
                None => None,
            };

            peers_to_add.push(ElectrumPeer {
                url: url.into(),
                ip_addr,
                max_protocol_version: max_protocol_version.clone(),
                pruning,
                tcp_port,
                ssl_port,
                validated: false,
            });
        }

        if peers.len() + peers_to_add.len() > MAX_PEERS {
            return Ok(json!(false));
        }
        peers.extend(peers_to_add);

        Ok(json!(true))
    }

    // Note that despite the name this is not a subscription, and the server
    // must send no notifications.
    #[rpc_method(name = "peers.subscribe")]
    async fn peers_subscribe(&self, _params: Value) -> Result<Value, RPCError> {
        let peers = self.peers.lock().await;

        let mut peers_data = Vec::new();
        for peer in &*peers {
            if !peer.validated {
                continue;
            }

            let mut features = Vec::new();
            features.push(format!("v{}", peer.max_protocol_version));
            if let Some(pruning) = peer.pruning {
                features.push(format!("p{}", pruning));
            }
            if let Some(tcp_port) = peer.tcp_port {
                features.push(format!("t{}", tcp_port));
            }
            if let Some(ssl_port) = peer.ssl_port {
                features.push(format!("s{}", ssl_port));
            }

            peers_data.push(json!([
                peer.ip_addr.to_string(),
                peer.url,
                features,
            ]));
        }

        Ok(json!(peers_data))
    }

    async fn banner(&self, _params: Value) -> Result<Value, RPCError> {
        let banner_msg = format!("Connected to {} server", get_version());
        Ok(json!(banner_msg))
    }
}

fn json_to_u31(num: Value, err_msg: &str) -> Result<i32, RPCError> {
    match num {
        Value::Number(n) => match n.as_i64() {
            Some(n) if n >= 0 => i32::try_from(n)
                .map_err(|_| RPCError::CustomError(1, err_msg.to_string())),
            _ => Err(RPCError::CustomError(1, err_msg.to_string())),
        },
        _ => Err(RPCError::CustomError(1, err_msg.to_string())),
    }
}

fn be_bytes_to_le_hex(hash: &[u8]) -> String {
    hex::encode(Sha256::from_be_slice(hash).unwrap().as_le_bytes())
}

/// Whether this tx has unconfirmed parents. This is required for the Electrum
/// protocol which returns a different block height for mempool transactions
/// depending on this.
async fn has_unconfirmed_parents(
    tx: &Tx,
    indexer: &tokio::sync::RwLockReadGuard<'_, ChronikIndexer>,
    node: &NodeRef,
) -> Result<bool, RPCError> {
    if tx.is_coinbase {
        // This should be unreachable because we only check for unconfirmed txs,
        // but this is cheap, more correct and makes the code more robust.
        // A coinbase tx can't have missing parents.
        return Ok(true);
    }
    for input in tx.inputs.iter() {
        let prev_txid = match &input.prev_out {
            Some(prev_out) => TxId::try_from(prev_out.txid.as_slice())
                .map_err(|_| RPCError::InternalError)?,
            // This should be unreachable. However if there is no prevout,
            // assume this is a coinbase so it can't be missing parents.
            None => return Ok(false),
        };
        // This should never fail
        let tx = indexer
            .txs(node)
            .tx_by_id(prev_txid)
            .map_err(|_| RPCError::InternalError)?;
        if tx.block.is_none() {
            return Ok(true);
        }
    }

    Ok(false)
}

/// Return the mempool txs of the script hash in the format the Electrum
/// protocol expects: the block height is overridden with 0 if the tx has no
/// unconfirmed parents or -1 otherwise, and the txs are sorted by block height
/// (0 first) then by txid.
///
/// Returns None if there are more than `max_txs` mempool txs. This is checked
/// before looking up the parents of the txs, so an oversized history is
/// rejected cheaply.
async fn get_scripthash_mempool_history(
    script_hash: Sha256,
    indexer: &tokio::sync::RwLockReadGuard<'_, ChronikIndexer>,
    node: &NodeRef,
    max_txs: Option<usize>,
) -> Result<Option<Vec<Tx>>, RPCError> {
    let script_history = indexer
        .script_history(node)
        .map_err(|_| RPCError::InternalError)?;

    // Note that there is currently no pagination for the mempool.
    let mut txs = script_history
        .unconfirmed_txs(GroupMember::MemberHash(script_hash).as_ref())
        .map_err(|_| RPCError::InternalError)?
        .txs;

    if max_txs.is_some_and(|max_txs| txs.len() > max_txs) {
        return Ok(None);
    }

    for tx in txs.iter_mut() {
        let block_height = if has_unconfirmed_parents(tx, indexer, node).await?
        {
            -1
        } else {
            0
        };

        // Override the block height:
        //  - -1 if the tx has some unconfirmed parents
        //  - 0 if the tx has no unconfirmed parents
        let electrum_fake_block = BlockMetadata {
            height: block_height,
            hash: vec![0; 64],
            timestamp: 0,
            is_final: false,
        };
        tx.block = Some(electrum_fake_block);
    }

    // Return the mempool txs in the reverse block height then txid order
    txs.sort_by(|a, b| {
        let a_height = a.block.as_ref().unwrap().height;
        let b_height = b.block.as_ref().unwrap().height;
        if a_height != b_height {
            // Warning: reverse order! We place txs with no unconfirmed parents
            // first (height = 0) then txs with unconfirmed parents
            // (height = -1).
            return b_height.cmp(&a_height);
        }

        let a_txid =
            hex::encode(a.txid.iter().copied().rev().collect::<Vec<u8>>());
        let b_txid =
            hex::encode(b.txid.iter().copied().rev().collect::<Vec<u8>>());
        a_txid.cmp(&b_txid)
    });

    Ok(Some(txs))
}

/// Return the (confirmed, unconfirmed) balance of the script hash.
///
/// The confirmed balance is the value of the script UTXOs in the DB, i.e. as of
/// the chain tip, ignoring the mempool. The unconfirmed balance is the net
/// amount the mempool txs move to or from the script.
fn get_scripthash_balance(
    script_hash: Sha256,
    indexer: &tokio::sync::RwLockReadGuard<'_, ChronikIndexer>,
    node: &NodeRef,
) -> Result<(i64, i64), RPCError> {
    // All reads must happen under the same indexer lock, so the DB UTXOs and
    // the mempool txs are consistent with each other.
    let script_utxos = indexer
        .script_utxos(node)
        .map_err(|_| RPCError::InternalError)?;
    let script = match script_utxos.script(
        GroupMember::MemberHash(script_hash),
        indexer.decompress_script_fn,
    ) {
        Ok(script) => script,
        Err(err) => match err.downcast::<QueryGroupUtxosError>() {
            // The script is looked up in both the mempool and the DB, so an
            // unknown script has no UTXO and no mempool tx
            Ok(QueryGroupUtxosError::ScriptHashNotFound(_)) => {
                return Ok((0, 0))
            }
            _ => return Err(RPCError::InternalError),
        },
    };
    let confirmed = script_utxos
        .confirmed_sats(&script)
        .map_err(|_| RPCError::InternalError)?;

    let mempool_txs = indexer
        .script_history(node)
        .map_err(|_| RPCError::InternalError)?
        .unconfirmed_txs(GroupMember::Member(&script))
        .map_err(|_| RPCError::InternalError)?
        .txs;

    let script_bytes: &[u8] = script.as_ref();
    let mut unconfirmed: i64 = 0;
    for tx in mempool_txs.iter() {
        for output in tx.outputs.iter() {
            if output.output_script == script_bytes {
                unconfirmed += output.sats;
            }
        }
        for input in tx.inputs.iter() {
            if input.output_script == script_bytes {
                unconfirmed -= input.sats;
            }
        }
    }

    Ok((confirmed, unconfirmed))
}

fn history_too_large_error(
    script_hash: Sha256,
    max_history: usize,
) -> RPCError {
    RPCError::CustomError(
        ELECTRUM_HISTORY_TOO_LARGE_ERROR_CODE,
        format!(
            "transaction history for scripthash {} exceeds limit \
             ({max_history})",
            hex::encode(script_hash.to_be_bytes()),
        ),
    )
}

/// Fail if the full history of the script hash (confirmed and mempool txs) has
/// more than `max_history` txs.
///
/// This only reads the tx counts, so the cost doesn't depend on the history
/// length. Call it before building a full history or status, so an oversized
/// history is rejected without reading any of its txs.
///
/// Note that Fulcrum would return an empty history in this case.
fn check_history_size(
    script_history: &QueryGroupHistory<'_, ScriptGroup>,
    script_hash: Sha256,
    max_history: usize,
) -> Result<(), RPCError> {
    let (num_confirmed_txs, num_mempool_txs) = script_history
        .num_txs(GroupMember::MemberHash(script_hash).as_ref())
        .map_err(|_| RPCError::InternalError)?;
    if num_confirmed_txs + num_mempool_txs > max_history {
        return Err(history_too_large_error(script_hash, max_history));
    }
    Ok(())
}

/// An entry of the Electrum history of a script hash
struct HistoryEntry {
    txid: TxId,
    /// Block height of the tx, or 0/-1 for mempool txs as described in
    /// `get_scripthash_mempool_history`
    height: i32,
    /// The Electrum protocol only returns the fee for mempool txs
    fee: Option<i64>,
}

/// Return the history of the script hash in the order the Electrum protocol
/// expects: the confirmed txs mined in the block height range
/// [from_height, to_height) in blockchain order, then the mempool txs if
/// to_height is None (i.e. the range extends to the tip).
///
/// The confirmed txs are not loaded from the block files, which makes this
/// suitable for long histories. Fails if the history has more than
/// `max_history` txs.
async fn get_scripthash_history(
    script_hash: Sha256,
    indexer: &tokio::sync::RwLockReadGuard<'_, ChronikIndexer>,
    node: &NodeRef,
    from_height: i32,
    to_height: Option<i32>,
    max_history: usize,
) -> Result<Vec<HistoryEntry>, RPCError> {
    let script_history = indexer
        .script_history(node)
        .map_err(|_| RPCError::InternalError)?;
    // The limit applies to the requested range. When it covers the full
    // history, the tx counts are enough to reject an oversized history.
    // Smaller ranges are checked while reading them.
    if from_height == 0 && to_height.is_none() {
        check_history_size(&script_history, script_hash, max_history)?;
    }

    let confirmed_txs = script_history
        .confirmed_txids_by_height_range(
            GroupMember::MemberHash(script_hash).as_ref(),
            from_height,
            to_height,
            max_history,
        )
        .map_err(|err| match err.downcast::<QueryGroupHistoryError>() {
            Ok(QueryGroupHistoryError::TooManyTxs(_)) => {
                history_too_large_error(script_hash, max_history)
            }
            _ => RPCError::InternalError,
        })?;

    let mut history: Vec<HistoryEntry> = confirmed_txs
        .into_iter()
        .map(|(txid, height)| HistoryEntry {
            txid,
            height,
            fee: None,
        })
        .collect();

    // The mempool txs are only part of a range that extends to the tip
    if to_height.is_none() {
        let mempool_txs = get_scripthash_mempool_history(
            script_hash,
            indexer,
            node,
            Some(max_history.saturating_sub(history.len())),
        )
        .await?
        .ok_or_else(|| history_too_large_error(script_hash, max_history))?;

        for tx in mempool_txs {
            history.push(HistoryEntry {
                txid: TxId::try_from(tx.txid.as_slice())
                    .map_err(|_| RPCError::InternalError)?,
                // The height is set by get_scripthash_mempool_history()
                height: tx.block.as_ref().map_or(0, |block| block.height),
                fee: Some(get_tx_fee(&tx)),
            });
        }
    }

    Ok(history)
}

async fn get_scripthash_status(
    script_hash: Sha256,
    indexer: ChronikIndexerRef,
    node: NodeRef,
    max_history: u32,
) -> Result<Option<String>, RPCError> {
    let indexer = indexer.read().await;
    let history = get_scripthash_history(
        script_hash,
        &indexer,
        &node,
        0,
        None,
        max_history as usize,
    )
    .await?;

    if history.is_empty() {
        return Ok(None);
    }

    // Then compute the status
    let mut hasher = sha2::Sha256::new();

    for entry in history {
        hasher.update(format!("{}:{}:", entry.txid, entry.height));
    }

    Ok(Some(Sha256(hasher.finalize().into()).hex_le()))
}

fn get_tx_fee(tx: &Tx) -> i64 {
    let mut fee: i64 = 0;
    for inp in tx.inputs.iter() {
        fee += inp.sats;
    }
    for outp in tx.outputs.iter() {
        fee -= outp.sats;
    }
    fee
}

async fn header_hex_from_height(
    blocks: &QueryBlocks<'_>,
    height: i32,
) -> Result<String, RPCError> {
    let header = blocks.header(height.to_string(), 0).await.map_err(|_| {
        RPCError::CustomError(
            1,
            format!("Unable to retrieve the header at height {height}"),
        )
    })?;

    Ok(hex::encode(header.raw_header))
}

fn hash_to_sub_id(hash_bytes: &[u8; 32]) -> u32 {
    let id_bytes: [u8; 4] = hash_bytes[..4].try_into().unwrap();

    u32::from_le_bytes(id_bytes)
}

fn address_to_scripthash(address: &String) -> Result<Sha256, RPCError> {
    let supported_prefixes = ["ecash", "ectest", "ecregtest", "etoken"];
    let cash_address: CashAddress = match address.parse() {
        Ok(cash_address) => cash_address,
        Err(CashAddressError::MissingPrefix) => {
            match supported_prefixes.iter().find_map(|&prefix| {
                let prefixed_candidate: Result<CashAddress, CashAddressError> =
                    [prefix, address].join(":").parse();
                prefixed_candidate.ok()
            }) {
                Some(prefixed_address) => prefixed_address,
                None => {
                    return Err(RPCError::CustomError(
                        1,
                        format!("Invalid address: {address}"),
                    ));
                }
            }
        }
        _ => {
            return Err(RPCError::CustomError(
                1,
                format!("Invalid address: {address}"),
            ));
        }
    };

    Ok(Sha256::digest(cash_address.to_script()))
}

/// Send a subscription notification, unless the subscription is cancelled
/// (unsubscription or disconnection) or Chronik shuts down first.
///
/// `notify` waits for room in the connection's bounded notification queue,
/// which only drains as fast as the client reads from its socket. Racing it
/// against the cancellation signals makes sure the notification task can
/// always exit promptly.
///
/// Returns `false` if the notification task should exit.
async fn notify_unless_cancelled(
    sub: &Subscription,
    params: Value,
    cancel_rx: &mut oneshot::Receiver<()>,
    shutdown_rx: &watch::Receiver<bool>,
) -> bool {
    tokio::select! {
        // On error, don't log: it's likely a client unsubscription or
        // disconnection
        result = sub.notify(params) => result.is_ok(),
        _ = cancel_rx => false,
        _ = wait_until_cancelled(shutdown_rx.clone()) => false,
    }
}

impl ChronikElectrumRPCBlockchainEndpoint {
    async fn scripthash_or_address_suscribe(
        &self,
        chan: Arc<Channel>,
        method: String,
        script_hash: Sha256,
        formatted_subscription: String,
    ) -> Result<Value, RPCError> {
        // Reserve the limiter slot before any indexer work so a rejection
        // cannot leave SubsGroup entries behind.
        let sub_guard = self
            .subscription_limiter
            .try_acquire(subscription_client_key(&chan))
            .map_err(|err| RPCError::CustomError(1, err.to_string()))?;

        let max_history = self.max_history;
        let status = get_scripthash_status(
            script_hash,
            self.indexer.clone(),
            self.node.clone(),
            max_history,
        )
        .await?;

        let mut recv = {
            let indexer = self.indexer.read().await;
            let mut subs = indexer.subs().write().await;
            subs.subs_script_mut()
                .subscribe_to_hash_member(&script_hash.to_be_bytes())
        };

        let indexer_clone = self.indexer.clone();
        let node_clone = self.node.clone();

        let sub_id = hash_to_sub_id(&script_hash.into());
        match chan.new_subscription(&method, Some(sub_id)).await {
            Ok(sub) => {
                self.spawn_tracked_notify_task(
                    &chan,
                    sub_id,
                    Some(sub_guard),
                    |mut cancel_rx, shutdown_rx| async move {
                        log_chronik!("Subscription to electrum scripthash\n");

                        let mut last_status = None;

                        loop {
                            let tx_msg = tokio::select! {
                                tx_msg = recv.recv() => tx_msg,
                                _ = &mut cancel_rx => break,
                                _ = wait_until_cancelled(
                                    shutdown_rx.clone(),
                                ) => break,
                            };

                            match tx_msg {
                                // We want all the events except finalization
                                // (this might change in the future):
                                // - added to mempool
                                // - removed from mempool
                                // - confirmed
                                Ok(tx_msg) => {
                                    if let TxMsgType::Finalized(_) =
                                        tx_msg.msg_type
                                    {
                                        continue;
                                    }
                                }
                                // We missed some events because the channel
                                // was full. That's fine: we're recomputing the
                                // status from the current state anyway.
                                Err(RecvError::Lagged(_)) => {}
                                Err(RecvError::Closed) => break,
                            }

                            // The status reflects the current state, so a
                            // single computation covers all the queued
                            // events. This avoids recomputing it once per tx
                            // (e.g. for each tx of a block), which could make
                            // the subscription lag further behind.
                            while let Ok(_) | Err(TryRecvError::Lagged(_)) =
                                recv.try_recv()
                            {}

                            if let Ok(status) = get_scripthash_status(
                                script_hash,
                                indexer_clone.clone(),
                                node_clone.clone(),
                                max_history,
                            )
                            .await
                            {
                                if last_status == status {
                                    continue;
                                }
                                last_status = status.clone();

                                if !notify_unless_cancelled(
                                    &sub,
                                    json!([formatted_subscription, status]),
                                    &mut cancel_rx,
                                    &shutdown_rx,
                                )
                                .await
                                {
                                    break;
                                }
                            }
                        }

                        std::mem::drop(recv);
                        let indexer = indexer_clone.read().await;
                        indexer
                            .subs()
                            .write()
                            .await
                            .subs_script_mut()
                            .unsubscribe_from_hash_member(
                                &script_hash.to_be_bytes(),
                            );

                        log_chronik!(
                            "Unsubscription from electrum scripthash\n"
                        );
                    },
                )
                .await;
            }
            Err(_) => {
                // Karyon rejected the subscription (e.g. duplicate sub_id);
                // release the indexer member we just created. Dropping
                // sub_guard frees the limiter slot.
                std::mem::drop(recv);
                let indexer = self.indexer.read().await;
                indexer
                    .subs()
                    .write()
                    .await
                    .subs_script_mut()
                    .unsubscribe_from_hash_member(&script_hash.to_be_bytes());
                drop(sub_guard);
            }
        }

        Ok(serde_json::json!(status))
    }

    fn block_txids(
        &self,
        indexer: &tokio::sync::RwLockReadGuard<'_, ChronikIndexer>,
        block_hash: Vec<u8>,
    ) -> Result<Vec<Sha256d>, RPCError> {
        let bindex = self
            .node
            .bridge
            .lookup_block_index(
                block_hash.try_into().map_err(|_| RPCError::InternalError)?,
            )
            .map_err(|_| RPCError::InternalError)?;
        let block = indexer
            .load_chronik_block(&self.node, bindex)
            .map_err(|_| RPCError::InternalError)?;

        let txids: Vec<Sha256d> = block
            .block_txs
            .txs
            .iter()
            .map(|txentry| Sha256d(txentry.txid.to_bytes()))
            .collect();

        Ok(txids)
    }
}

#[rpc_pubsub_impl(name = "blockchain")]
impl ChronikElectrumRPCBlockchainEndpoint {
    #[rpc_method(name = "headers.subscribe")]
    async fn headers_subscribe(
        &self,
        chan: Arc<Channel>,
        method: String,
        _params: Value,
    ) -> Result<Value, RPCError> {
        let mut block_subs = {
            let indexer = self.indexer.read().await;
            let subs = indexer.subs().read().await;
            subs.sub_to_block_msgs()
        };

        let indexer_clone = self.indexer.clone();
        let node_clone = self.node.clone();

        if let Ok(sub) = chan.new_subscription(&method, Some(0)).await {
            self.spawn_tracked_notify_task(
                &chan,
                0,
                None,
                |mut cancel_rx, shutdown_rx| async move {
                    log_chronik!("Subscription to electrum headers\n");

                    loop {
                        let block_msg = tokio::select! {
                            block_msg = block_subs.recv() => match block_msg {
                                Ok(block_msg) => block_msg,
                                // We missed some blocks because the channel
                                // was full. The queued ones will still notify
                                // the client of the latest tip.
                                Err(RecvError::Lagged(_)) => continue,
                                Err(RecvError::Closed) => break,
                            },
                            _ = &mut cancel_rx => break,
                            _ = wait_until_cancelled(
                                shutdown_rx.clone(),
                            ) => break,
                        };

                        if !matches!(
                            block_msg.msg_type,
                            BlockMsgType::Connected
                                | BlockMsgType::Disconnected
                        ) {
                            // We're only sending headers upon block
                            // dis/connection. At some point we might want to
                            // wait for block finalization instead, but this
                            // behavior would differ from Fulcrum.
                            continue;
                        }

                        let header = {
                            let indexer = indexer_clone.read().await;
                            let blocks: chronik_indexer::query::QueryBlocks<
                                '_,
                            > = indexer.blocks(&node_clone);

                            let height = if block_msg.msg_type
                                == BlockMsgType::Disconnected
                            {
                                // Send the tip, so upon disconnection
                                // it's the previous block
                                block_msg.height - 1
                            } else {
                                block_msg.height
                            };

                            match header_hex_from_height(&blocks, height).await
                            {
                                Err(err) => {
                                    log_chronik!("{err}\n");
                                    // Under deep reorg conditions, the
                                    // header might be missing. In this
                                    // case we simply skip sending it so
                                    // only the actual tip will be sent.
                                    None
                                }
                                Ok(header_hex) => Some((height, header_hex)),
                            }
                        };
                        let Some((height, header_hex)) = header else {
                            continue;
                        };

                        if !notify_unless_cancelled(
                            &sub,
                            json!([{
                                "height": height,
                                "hex": header_hex,
                            }]),
                            &mut cancel_rx,
                            &shutdown_rx,
                        )
                        .await
                        {
                            break;
                        }
                    }

                    log_chronik!("Unsubscription from electrum headers\n");
                },
            )
            .await;
        }

        let indexer = self.indexer.read().await;
        let blocks: chronik_indexer::query::QueryBlocks<'_> =
            indexer.blocks(&self.node);

        let tip_height = blocks
            .blockchain_info()
            .map_err(|_| RPCError::InternalError)?
            .tip_height;

        let header_hex = header_hex_from_height(&blocks, tip_height).await?;

        Ok(json!({
            "height": tip_height,
            "hex": header_hex,
        }))
    }

    #[rpc_method(name = "headers.unsubscribe")]
    async fn headers_unsubscribe(
        &self,
        chan: Arc<Channel>,
        _method: String,
        _params: Value,
    ) -> Result<Value, RPCError> {
        let sub_id: message::SubscriptionID = 0;
        let success = chan.remove_subscription(&sub_id).await.is_ok();
        if success {
            self.cancel_notify_task(&chan, sub_id).await;
        }
        Ok(json!(success))
    }

    #[rpc_method(name = "scripthash.subscribe")]
    async fn scripthash_subscribe(
        &self,
        chan: Arc<Channel>,
        method: String,
        params: Value,
    ) -> Result<Value, RPCError> {
        let script_hash_hex = match get_param!(params, 0, "scripthash")? {
            Value::String(v) => Ok(v),
            _ => {
                Err(RPCError::CustomError(1, "Invalid scripthash".to_string()))
            }
        }?;

        let script_hash =
            Sha256::from_be_hex(&script_hash_hex).map_err(|_| {
                RPCError::CustomError(1, "Invalid scripthash".to_string())
            })?;

        self.scripthash_or_address_suscribe(
            chan,
            method,
            script_hash,
            hex::encode(script_hash.to_be_bytes()),
        )
        .await
    }

    #[rpc_method(name = "address.subscribe")]
    async fn address_subscribe(
        &self,
        chan: Arc<Channel>,
        method: String,
        params: Value,
    ) -> Result<Value, RPCError> {
        check_max_number_of_params!(params, 1);

        let address = match get_param!(params, 0, "address")? {
            Value::String(v) => Ok(v),
            _ => Err(RPCError::CustomError(1, "Invalid address".to_string())),
        }?;

        let script_hash = address_to_scripthash(&address)?;

        self.scripthash_or_address_suscribe(chan, method, script_hash, address)
            .await
    }

    #[rpc_method(name = "transaction.subscribe")]
    async fn transaction_subscribe(
        &self,
        chan: Arc<Channel>,
        method: String,
        params: Value,
    ) -> Result<Value, RPCError> {
        let txid_hex = get_param!(params, 0, "tx_hash")?;
        let txid = TxId::try_from(&txid_hex)
            .map_err(|err| RPCError::CustomError(1, err.to_string()))?;

        // Reserve the limiter slot before any indexer work so a rejection
        // cannot leave SubsGroup entries behind.
        let sub_guard = self
            .subscription_limiter
            .try_acquire(subscription_client_key(&chan))
            .map_err(|err| RPCError::CustomError(1, err.to_string()))?;

        let mut recv = {
            let indexer = self.indexer.read().await;
            let mut subs = indexer.subs().write().await;
            subs.subs_txid_mut().subscribe_to_member(&txid)
        };

        let indexer_clone = self.indexer.clone();
        let node_clone = self.node.clone();

        let sub_id = hash_to_sub_id(txid.as_bytes());
        match chan.new_subscription(&method, Some(sub_id)).await {
            Ok(sub) => {
                self.spawn_tracked_notify_task(
                    &chan,
                    sub_id,
                    Some(sub_guard),
                    |mut cancel_rx, shutdown_rx| async move {
                        log_chronik!(
                            "Subscription to electrum txid {txid_hex}\n"
                        );

                        loop {
                            let tx_msg = tokio::select! {
                                tx_msg = recv.recv() => tx_msg,
                                _ = &mut cancel_rx => break,
                                _ = wait_until_cancelled(
                                    shutdown_rx.clone(),
                                ) => break,
                            };

                            match tx_msg {
                                // We want all the events except finalization
                                // (this might change in the future):
                                // - added to mempool
                                // - removed from mempool
                                // - confirmed
                                Ok(tx_msg) => {
                                    if let TxMsgType::Finalized(_) =
                                        tx_msg.msg_type
                                    {
                                        continue;
                                    }
                                }
                                // We missed some events because the channel
                                // was full, notify the current height.
                                Err(RecvError::Lagged(_)) => {}
                                Err(RecvError::Closed) => break,
                            }

                            let height = {
                                let indexer = indexer_clone.read().await;
                                let txs = indexer.txs(&node_clone);
                                txs.tx_by_id(txid).ok().map(|tx| {
                                    if let Some(block) = tx.block {
                                        return block.height;
                                    }
                                    0
                                })
                            };

                            if !notify_unless_cancelled(
                                &sub,
                                json!([txid_hex, height]),
                                &mut cancel_rx,
                                &shutdown_rx,
                            )
                            .await
                            {
                                break;
                            }
                        }

                        std::mem::drop(recv);
                        let indexer = indexer_clone.read().await;
                        indexer
                            .subs()
                            .write()
                            .await
                            .subs_txid_mut()
                            .unsubscribe_from_member(&txid);

                        log_chronik!(
                            "Unsubscription from electrum txid {txid_hex}\n"
                        );
                    },
                )
                .await;
            }
            Err(_) => {
                // Karyon rejected the subscription (e.g. duplicate sub_id);
                // release the indexer member we just created. Dropping
                // sub_guard frees the limiter slot.
                std::mem::drop(recv);
                let indexer = self.indexer.read().await;
                indexer
                    .subs()
                    .write()
                    .await
                    .subs_txid_mut()
                    .unsubscribe_from_member(&txid);
                drop(sub_guard);
            }
        }

        let indexer = self.indexer.read().await;

        let txs = indexer.txs(&self.node);
        let height = txs.tx_by_id(txid).ok().map(|tx| {
            if let Some(block) = tx.block {
                return block.height;
            }
            0
        });

        Ok(json!(height))
    }

    #[rpc_method(name = "scripthash.unsubscribe")]
    async fn scripthash_unsubscribe(
        &self,
        chan: Arc<Channel>,
        _method: String,
        params: Value,
    ) -> Result<Value, RPCError> {
        let script_hash_hex = match get_param!(params, 0, "scripthash")? {
            Value::String(v) => Ok(v),
            _ => {
                Err(RPCError::CustomError(1, "Invalid scripthash".to_string()))
            }
        }?;

        let script_hash =
            Sha256::from_be_hex(&script_hash_hex).map_err(|_| {
                RPCError::CustomError(1, "Invalid scripthash".to_string())
            })?;

        let sub_id = hash_to_sub_id(&script_hash.into());
        let success = chan.remove_subscription(&sub_id).await.is_ok();
        if success {
            self.cancel_notify_task(&chan, sub_id).await;
        }
        Ok(serde_json::json!(success))
    }

    #[rpc_method(name = "address.unsubscribe")]
    async fn address_unsubscribe(
        &self,
        chan: Arc<Channel>,
        _method: String,
        params: Value,
    ) -> Result<Value, RPCError> {
        check_max_number_of_params!(params, 1);

        let address = match get_param!(params, 0, "address")? {
            Value::String(v) => Ok(v),
            _ => Err(RPCError::CustomError(1, "Invalid address".to_string())),
        }?;

        let script_hash = address_to_scripthash(&address)?;

        let sub_id = hash_to_sub_id(&script_hash.into());
        let success = chan.remove_subscription(&sub_id).await.is_ok();
        if success {
            self.cancel_notify_task(&chan, sub_id).await;
        }
        Ok(serde_json::json!(success))
    }

    #[rpc_method(name = "transaction.unsubscribe")]
    async fn transaction_unsubscribe(
        &self,
        chan: Arc<Channel>,
        _method: String,
        params: Value,
    ) -> Result<Value, RPCError> {
        check_max_number_of_params!(params, 1);

        let txid_hex = get_param!(params, 0, "tx_hash")?;
        let txid = TxId::try_from(&txid_hex)
            .map_err(|err| RPCError::CustomError(1, err.to_string()))?;

        let sub_id = hash_to_sub_id(txid.as_bytes());
        let success = chan.remove_subscription(&sub_id).await.is_ok();
        if success {
            self.cancel_notify_task(&chan, sub_id).await;
        }
        Ok(serde_json::json!(success))
    }
}

#[rpc_impl(name = "blockchain")]
impl ChronikElectrumRPCBlockchainEndpoint {
    #[rpc_method(name = "block.header")]
    async fn block_header(&self, params: Value) -> Result<Value, RPCError> {
        check_max_number_of_params!(params, 2);
        let height =
            json_to_u31(get_param!(params, 0, "height")?, "Invalid height")?;
        let checkpoint_height = json_to_u31(
            get_optional_param!(params, 1, "cp_height", json!(0))?,
            "Invalid cp_height",
        )?;

        let indexer = self.indexer.read().await;
        let blocks = indexer.blocks(&self.node);

        if checkpoint_height > 0 && height > checkpoint_height {
            let tip_height = blocks
                .blockchain_info()
                .map_err(|_| RPCError::InternalError)?
                .tip_height;
            return Err(RPCError::CustomError(
                1,
                format!(
                    "header height {height} must be <= cp_height \
                     {checkpoint_height} which must be <= chain height \
                     {tip_height}"
                ),
            ));
        }

        let proto_header = blocks
            .header(height.to_string(), checkpoint_height)
            .await
            .map_err(|_| {
                RPCError::CustomError(
                    1,
                    format!("Height {height} is out of range"),
                )
            })?;
        if checkpoint_height == 0 {
            Ok(json!(hex::encode(proto_header.raw_header)))
        } else {
            let branch: Vec<String> = proto_header
                .branch
                .iter()
                .map(|h| be_bytes_to_le_hex(h))
                .collect();
            Ok(json!({
                "branch": branch,
                "header": hex::encode(proto_header.raw_header),
                "root": be_bytes_to_le_hex(&proto_header.root),
            }))
        }
    }

    #[rpc_method(name = "block.headers")]
    async fn block_headers(&self, params: Value) -> Result<Value, RPCError> {
        check_max_number_of_params!(params, 3);
        let start_height = json_to_u31(
            get_param!(params, 0, "start_height")?,
            "Invalid height",
        )?;
        let max_count = 2016;
        let mut count =
            json_to_u31(get_param!(params, 1, "count")?, "Invalid count")?;
        count = cmp::min(count, max_count);
        let checkpoint_height = json_to_u31(
            get_optional_param!(params, 2, "cp_height", json!(0))?,
            "Invalid cp_height",
        )?;

        let indexer = self.indexer.read().await;
        let blocks = indexer.blocks(&self.node);

        let end_height = start_height + count - 1;
        let tip_height = blocks
            .blockchain_info()
            .map_err(|_| RPCError::InternalError)?
            .tip_height;
        if checkpoint_height > 0
            && (end_height > checkpoint_height
                || checkpoint_height > tip_height)
        {
            return Err(RPCError::CustomError(
                1,
                format!(
                    "header height + (count - 1) {end_height} must be <= \
                     cp_height {checkpoint_height} which must be <= chain \
                     height {tip_height}"
                ),
            ));
        }

        if count == 0 {
            return Ok(json!({
                "count": 0,
                "hex": "",
                "max": max_count,
            }));
        }

        // The RPC may return less headers than requested when there aren't
        // enough blocks in the chain.
        count = cmp::min(count, tip_height - start_height + 1);
        let proto_headers = blocks
            .headers_by_range(
                start_height,
                start_height + count - 1,
                checkpoint_height,
                false,
            )
            .await
            .map_err(|_| RPCError::InternalError)?;
        let headers_hex = proto_headers
            .headers
            .iter()
            .map(|proto_header| hex::encode(&proto_header.raw_header))
            .collect::<String>();

        if checkpoint_height == 0 {
            Ok(json!({
                "count": count,
                "hex": headers_hex,
                "max": max_count,
            }))
        } else {
            let last_header = proto_headers
                .headers
                .last()
                .ok_or(RPCError::InternalError)?;
            let branch: Vec<String> = last_header
                .branch
                .iter()
                .map(|h| be_bytes_to_le_hex(h))
                .collect();
            Ok(json!({
                "branch": branch,
                "count": count,
                "hex": headers_hex,
                "max": max_count,
                "root": be_bytes_to_le_hex(&last_header.root),
            }))
        }
    }

    #[rpc_method(name = "transaction.broadcast")]
    async fn transaction_broadcast(
        &self,
        params: Value,
    ) -> Result<Value, RPCError> {
        check_max_number_of_params!(params, 1);
        let raw_tx = match get_param!(params, 0, "raw_tx")? {
            Value::String(raw_tx) => Ok(raw_tx),
            _ => Err(RPCError::CustomError(
                1,
                "Invalid raw_tx argument; expected hex string".to_string(),
            )),
        }?;
        let raw_tx = Bytes::from(hex::decode(raw_tx).map_err(
            |_err: hex::FromHexError| {
                RPCError::CustomError(
                    1,
                    "Failed to decode raw_tx as a hex string".to_string(),
                )
            },
        )?);

        let max_fee = ffi::calc_fee(
            raw_tx.len() as i32,
            ffi::default_max_raw_tx_fee_rate_per_kb(),
        );
        let txid = match self.node.bridge.broadcast_tx(&raw_tx, max_fee) {
            Ok(txid) => Ok(TxId::from(txid)),
            Err(err) => Err(RPCError::CustomError(1, err.what().to_string())),
        }?;

        Ok(Value::String(txid.to_string()))
    }

    #[rpc_method(name = "transaction.get")]
    async fn transaction_get(&self, params: Value) -> Result<Value, RPCError> {
        check_max_number_of_params!(params, 2);
        let txid_hex = get_param!(params, 0, "tx_hash")?;
        let txid = TxId::try_from(&txid_hex)
            .map_err(|err| RPCError::CustomError(1, err.to_string()))?;

        let verbose =
            get_optional_param!(params, 1, "verbose", Value::Bool(false))?;
        let verbose = match verbose {
            Value::Bool(v) => Ok(v),
            _ => Err(RPCError::CustomError(
                1,
                "Invalid verbose argument; expected boolean".to_string(),
            )),
        }?;

        let indexer = self.indexer.read().await;
        let query_tx = indexer.txs(&self.node);
        let unknown_txid_msg =
            "No transaction matching the requested hash was found".to_string();
        let raw_tx = hex::encode(
            query_tx
                .raw_tx_by_id(&txid)
                .or(Err(RPCError::CustomError(1, unknown_txid_msg.clone())))?
                .raw_tx,
        );
        if !verbose {
            return Ok(Value::String(raw_tx));
        }

        let tx = query_tx
            .tx_by_id(txid)
            // The following error should be unreachable, unless raw_tx_by_id
            // and tx_by_id are inconsistent
            .or(Err(RPCError::CustomError(1, unknown_txid_msg)))?;
        let blockchaininfo = indexer.blocks(&self.node).blockchain_info();
        if blockchaininfo.is_err() {
            return Err(RPCError::InternalError);
        }

        // Some of the verbose fields are not directly accessible via chronik
        // and are not implemented. They are annotated as comments in the code
        // below.
        let inputs: Vec<Value> = tx
            .inputs
            .iter()
            .map(|input| {
                if tx.is_coinbase {
                    json!({
                        "coinbase": hex::encode(&input.input_script),
                        "sequence": input.sequence_no,
                    })
                } else {
                    let prev_out = input.prev_out.clone().unwrap_or_default();
                    let prev_txid = TxId::try_from(prev_out.txid.as_slice())
                        .unwrap_or_default()
                        .to_string();
                    json!({
                        "txid": prev_txid,
                        "vout": prev_out.out_idx,
                        "scriptSig": json!({
                            // "asm": ,
                            "hex": hex::encode(&input.input_script),
                        }),
                        "sequence": input.sequence_no,
                    })
                }
            })
            .collect();
        let outputs: Vec<Value> = tx
            .outputs
            .iter()
            .enumerate()
            .map(|(index, output)| {
                json!({
                    "value": output.sats as f64 / 100.0,
                    "n": index,
                    "scriptPubKey": json!({
                        // "asm": ,
                        "hex": hex::encode(&output.output_script),
                        // "reqSigs": ,
                        // "type": ,
                        // "addresses": ,
                    }),
                })
            })
            .collect();

        // The tx is in the mempool, there is no block info
        if tx.block.is_none() {
            // mempool transaction
            return Ok(json!({
                "hex": raw_tx,
                "txid": txid.to_string(),
                "hash": txid.to_string(),
                "size": tx.size,
                "version": tx.version,
                "locktime": tx.lock_time,
                "vin": inputs,
                "vout": outputs,
                "confirmations": 0,
                "time": tx.time_first_seen,
                "avalanche_finalized": tx.is_final,
            }));
        }

        let block = tx.block.unwrap();
        let blockhash = Sha256::from_le_slice(block.hash.as_ref()).unwrap();
        let confirmations =
            blockchaininfo.ok().unwrap().tip_height - block.height + 1;

        Ok(json!({
            "hex": raw_tx,
            "txid": txid.to_string(),
            "hash": txid.to_string(),
            "size": tx.size,
            "version": tx.version,
            "locktime": tx.lock_time,
            "vin": inputs,
            "vout": outputs,
            "blockhash": blockhash.hex_be(),
            "confirmations": confirmations,
            "blocktime": block.timestamp,
            "time": tx.time_first_seen,
            "avalanche_finalized": tx.is_final,
        }))
    }

    #[rpc_method(name = "transaction.get_confirmed_blockhash")]
    async fn transaction_get_confirmed_blockhash(
        &self,
        params: Value,
    ) -> Result<Value, RPCError> {
        check_max_number_of_params!(params, 2);

        let txid_hex = get_param!(params, 0, "tx_hash")?;
        let txid = TxId::try_from(&txid_hex)
            .map_err(|err| RPCError::CustomError(1, err.to_string()))?;

        let include_header = match get_optional_param!(
            params,
            1,
            "include_header",
            Value::Bool(false)
        )? {
            Value::Bool(v) => v,
            _ => {
                return Err(RPCError::CustomError(
                    1,
                    "Invalid second argument; expected boolean".to_string(),
                ))
            }
        };

        let indexer = self.indexer.read().await;
        let query_tx = indexer.txs(&self.node);

        let no_confirmed_tx_message = "No confirmed transaction matching the \
                                       requested hash was found"
            .to_string();
        let tx = query_tx.tx_by_id(txid).or(Err(RPCError::CustomError(
            1,
            no_confirmed_tx_message.clone(),
        )))?;
        let block = match tx.block {
            Some(block) => block,
            None => {
                return Err(RPCError::CustomError(
                    1,
                    no_confirmed_tx_message.clone(),
                ))
            }
        };

        let block_hash = Sha256::from_le_slice(&block.hash)
            .map_err(|_| RPCError::InternalError)?
            .hex_be();
        let block_height = block.height;

        if include_header {
            let blocks = indexer.blocks(&self.node);
            let proto_header = blocks
                .header(block_height.to_string(), 0)
                .await
                .map_err(|_| RPCError::InternalError)?;

            return Ok(json!({
                "block_hash": block_hash,
                "block_header": hex::encode(proto_header.raw_header),
                "block_height": block_height,
            }));
        }

        Ok(json!({
            "block_hash": block_hash,
            "block_height": block_height,
        }))
    }

    #[rpc_method(name = "transaction.get_height")]
    async fn transaction_get_height(
        &self,
        params: Value,
    ) -> Result<Value, RPCError> {
        check_max_number_of_params!(params, 1);
        let txid_hex = get_param!(params, 0, "tx_hash")?;
        let txid = TxId::try_from(&txid_hex)
            .map_err(|err| RPCError::CustomError(1, err.to_string()))?;

        let indexer = self.indexer.read().await;
        let query_tx = indexer.txs(&self.node);
        let tx = query_tx
            .tx_by_id(txid)
            .or(Err(RPCError::InvalidRequest("Unknown tx_hash".to_string())))?;

        match tx.block {
            Some(block) => Ok(json!(block.height)),
            None => Ok(json!(0)), // mempool transaction
        }
    }

    #[rpc_method(name = "transaction.get_merkle")]
    async fn transaction_get_merkle(
        &self,
        params: Value,
    ) -> Result<Value, RPCError> {
        check_max_number_of_params!(params, 2);
        let txid = TxId::try_from(&get_param!(params, 0, "tx_hash")?)
            .map_err(|err| RPCError::CustomError(1, err.to_string()))?;
        let mut block_height = json_to_u31(
            get_optional_param!(params, 1, "height", json!(0))?,
            "Invalid height argument; expected non-negative numeric value",
        )?;

        let indexer = self.indexer.read().await;

        let query_tx = indexer.txs(&self.node);
        let conf_tx_not_found_err =
            "No confirmed transaction matching the requested hash was found";
        let tx = query_tx.tx_by_id(txid).or(Err(RPCError::CustomError(
            1,
            conf_tx_not_found_err.to_string(),
        )))?;

        let block_hash = match tx.block {
            Some(b) => {
                // We don't actually need the block height param. In Fulcrum
                // it is optional and saves a database access when provided.
                // Let's just make sure we get the same error message when an
                // incorrect value is provided.
                if block_height != 0 && block_height != b.height {
                    return Err(RPCError::CustomError(
                        1,
                        format!(
                            "No transaction matching the requested hash found \
                             at height {block_height}"
                        ),
                    ));
                }
                block_height = b.height;
                Ok(b.hash)
            }
            None => {
                Err(RPCError::CustomError(1, conf_tx_not_found_err.to_string()))
            }
        }?;

        let txids = self.block_txids(&indexer, block_hash)?;
        let index_in_block = txids
            .iter()
            .position(|&id| id == Sha256d(txid.to_bytes()))
            .ok_or(RPCError::InternalError)?;

        let (_root, branch) = merkle_root_and_branch(&txids, index_in_block);
        let branch: Vec<String> = branch
            .iter()
            .map(|h| hex::encode(h.to_be_bytes()))
            .collect();
        Ok(json!({
            "merkle": branch,
            "block_height": block_height,
            "pos": index_in_block,
        }))
    }

    #[rpc_method(name = "transaction.id_from_pos")]
    async fn transaction_id_from_pos(
        &self,
        params: Value,
    ) -> Result<Value, RPCError> {
        check_max_number_of_params!(params, 3);

        let block_height = json_to_u31(
            get_param!(params, 0, "height")?,
            "Invalid height argument; expected non-negative numeric value",
        )?;
        let tx_pos = json_to_u31(
            get_param!(params, 1, "tx_pos")?,
            "Invalid tx_pos argument; expected non-negative numeric value",
        )? as usize;
        let merkle =
            match get_optional_param!(params, 2, "merkle", Value::Bool(false))?
            {
                Value::Bool(v) => Ok(v),
                _ => Err(RPCError::CustomError(
                    1,
                    "Invalid merkle argument; expected boolean".to_string(),
                )),
            }?;

        let indexer = self.indexer.read().await;
        let blocks = indexer.blocks(&self.node);

        let error_msg = format!(
            "No transaction at position {tx_pos} for height {block_height}"
        );

        // We don't access the block txs via the indexer directly because we
        // need all the txs, and pagination is in the way. Instead we retrieve
        // the block hash and load the block via the bridge.
        let block_hash = blocks
            .by_hash_or_height(block_height.to_string())
            .map_err(|_| RPCError::CustomError(1, error_msg.clone()))?
            .block_info
            .ok_or(RPCError::InternalError)?
            .hash;

        let txids = self.block_txids(&indexer, block_hash)?;

        if tx_pos >= txids.len() {
            return Err(RPCError::CustomError(1, error_msg));
        }

        if merkle {
            let (_root, branch) = merkle_root_and_branch(&txids, tx_pos);
            let branch: Vec<String> = branch
                .iter()
                .map(|h| hex::encode(h.to_be_bytes()))
                .collect();

            return Ok(json!({
                "tx_hash": txids[tx_pos].hex_be(),
                "merkle": branch,
            }));
        }

        Ok(json!(txids[tx_pos].hex_be()))
    }

    #[rpc_method(name = "scripthash.get_balance")]
    async fn scripthash_get_balance(
        &self,
        params: Value,
    ) -> Result<Value, RPCError> {
        check_max_number_of_params!(params, 1);

        let script_hash_hex = match get_param!(params, 0, "scripthash")? {
            Value::String(v) => Ok(v),
            _ => {
                Err(RPCError::CustomError(1, "Invalid scripthash".to_string()))
            }
        }?;

        let script_hash =
            Sha256::from_be_hex(&script_hash_hex).map_err(|_| {
                RPCError::CustomError(1, "Invalid scripthash".to_string())
            })?;

        let indexer = self.indexer.read().await;
        let (confirmed, unconfirmed) =
            get_scripthash_balance(script_hash, &indexer, &self.node)?;

        Ok(json!({
          "confirmed": confirmed,
          "unconfirmed": unconfirmed,
        }))
    }

    #[rpc_method(name = "address.get_balance")]
    async fn address_get_balance(
        &self,
        params: Value,
    ) -> Result<Value, RPCError> {
        address_wrapper!(params, self, scripthash_get_balance)
    }

    #[rpc_method(name = "scripthash.get_history")]
    async fn scripthash_get_history(
        &self,
        params: Value,
    ) -> Result<Value, RPCError> {
        check_max_number_of_params!(params, 3);

        let script_hash_hex = match get_param!(params, 0, "scripthash")? {
            Value::String(v) => Ok(v),
            _ => {
                Err(RPCError::CustomError(1, "Invalid scripthash".to_string()))
            }
        }?;

        let script_hash =
            Sha256::from_be_hex(&script_hash_hex).map_err(|_| {
                RPCError::CustomError(1, "Invalid scripthash".to_string())
            })?;

        // The confirmed history is returned for the block height range
        // [from_height, to_height). A to_height of -1 means up to the chain
        // tip, and is the only case where the mempool txs are also returned.
        let from_height = json_to_u31(
            get_optional_param!(params, 1, "from_height", json!(0))?,
            "Invalid from_height",
        )?;
        let to_height =
            match get_optional_param!(params, 2, "to_height", json!(-1))? {
                Value::Number(n) if n.as_i64() == Some(-1) => None,
                to_height => Some(json_to_u31(to_height, "Invalid to_height")?),
            };
        if let Some(to_height) = to_height {
            if from_height > to_height {
                return Err(RPCError::CustomError(
                    1,
                    "Invalid range: from_height must be lower than or equal \
                     to to_height"
                        .to_string(),
                ));
            }
        }

        let indexer = self.indexer.read().await;
        let history = get_scripthash_history(
            script_hash,
            &indexer,
            &self.node,
            from_height,
            to_height,
            self.max_history as usize,
        )
        .await?;

        let json_history: Vec<Value> = history
            .into_iter()
            .map(|entry| {
                let mut json_entry = json!({
                    "height": entry.height,
                    "tx_hash": entry.txid.to_string(),
                });
                if let Some(fee) = entry.fee {
                    json_entry["fee"] = json!(fee);
                }
                json_entry
            })
            .collect();

        Ok(json!(json_history))
    }

    #[rpc_method(name = "address.get_history")]
    async fn address_get_history(
        &self,
        params: Value,
    ) -> Result<Value, RPCError> {
        address_wrapper!(params, self, scripthash_get_history, 3)
    }

    #[rpc_method(name = "scripthash.listunspent")]
    async fn scripthash_listunspent(
        &self,
        params: Value,
    ) -> Result<Value, RPCError> {
        check_max_number_of_params!(params, 1);

        let script_hash_hex = match get_param!(params, 0, "scripthash")? {
            Value::String(v) => Ok(v),
            _ => {
                Err(RPCError::CustomError(1, "Invalid scripthash".to_string()))
            }
        }?;

        let script_hash =
            Sha256::from_be_hex(&script_hash_hex).map_err(|_| {
                RPCError::CustomError(1, "Invalid scripthash".to_string())
            })?;

        let indexer = self.indexer.read().await;
        let script_utxos = indexer
            .script_utxos(&self.node)
            .map_err(|_| RPCError::InternalError)?;
        let script = match script_utxos.script(
            GroupMember::MemberHash(script_hash),
            indexer.decompress_script_fn,
        ) {
            Ok(script) => script,
            Err(err) => match err.downcast::<QueryGroupUtxosError>() {
                // Unknown script, so it has no UTXO
                Ok(QueryGroupUtxosError::ScriptHashNotFound(_)) => {
                    return Ok(json!([]))
                }
                _ => return Err(RPCError::InternalError),
            },
        };
        let utxos = script_utxos
            .utxos(&script)
            .map_err(|_| RPCError::InternalError)?;

        let mut json_utxos: Vec<Value> = vec![];
        for utxo in utxos.iter() {
            let outpoint =
                utxo.outpoint.as_ref().ok_or(RPCError::InternalError)?;
            let be_txid: Vec<u8> =
                outpoint.txid.iter().copied().rev().collect();
            // The electrum spec says mempool utxos have a block height of 0
            let height: i32 = match utxo.block_height {
                -1 => 0,
                i => i,
            };
            json_utxos.push(json!({
                "height": height,
                "tx_hash": hex::encode(be_txid),
                "tx_pos": outpoint.out_idx,
                "value": &utxo.sats,
            }));
        }

        Ok(json!(json_utxos))
    }

    #[rpc_method(name = "address.listunspent")]
    async fn address_listunspent(
        &self,
        params: Value,
    ) -> Result<Value, RPCError> {
        address_wrapper!(params, self, scripthash_listunspent)
    }

    #[rpc_method(name = "scripthash.get_first_use")]
    async fn scripthash_get_first_use(
        &self,
        params: Value,
    ) -> Result<Value, RPCError> {
        check_max_number_of_params!(params, 1);

        let script_hash_hex = match get_param!(params, 0, "scripthash")? {
            Value::String(v) => Ok(v),
            _ => {
                Err(RPCError::CustomError(1, "Invalid scripthash".to_string()))
            }
        }?;

        let script_hash =
            Sha256::from_be_hex(&script_hash_hex).map_err(|_| {
                RPCError::CustomError(1, "Invalid scripthash".to_string())
            })?;

        // We could just call get_scripthash_history but since we only need the
        // first use of this scripthash we can be more performant and bail
        // early.
        let indexer = self.indexer.read().await;
        let script_history = indexer
            .script_history(&self.node)
            .map_err(|_| RPCError::InternalError)?;

        let history = script_history
            .confirmed_txs(
                GroupMember::MemberHash(script_hash).as_ref(),
                /* request_page_num= */ 0,
                /* request_page_size= */ 1,
            )
            .map_err(|_| RPCError::InternalError)?;

        // We have a confirmed tx using this scripthash, return the first one as
        // it appears in the block.
        if !history.txs.is_empty() {
            let tx = &history.txs[0];
            let (block_hash, height) = match &tx.block {
                Some(block) => {
                    let block_hash =
                        Sha256::from_le_slice(block.hash.as_ref()).unwrap();
                    (block_hash.hex_be(), block.height)
                }
                // This should never happen because this is a confirmed tx
                None => ("00".repeat(32), 0),
            };
            let txid_be: Vec<u8> = tx.txid.iter().copied().rev().collect();

            return Ok(json!({
                "block_hash": block_hash,
                "height": height,
                "tx_hash": hex::encode(txid_be),
            }));
        }

        // Note that there is currently no pagination for the mempool.
        let mut history = script_history
            .unconfirmed_txs(GroupMember::MemberHash(script_hash).as_ref())
            .map_err(|_| RPCError::InternalError)?;

        // Sort by txid
        history.txs.sort_by(|a, b| {
            let a_txid =
                hex::encode(a.txid.iter().copied().rev().collect::<Vec<u8>>());
            let b_txid =
                hex::encode(b.txid.iter().copied().rev().collect::<Vec<u8>>());
            a_txid.cmp(&b_txid)
        });

        if !history.txs.is_empty() {
            let tx = &history.txs[0];
            let txid_be: Vec<u8> = tx.txid.iter().copied().rev().collect();
            return Ok(json!({
                "block_hash": "00".repeat(32),
                "height": 0,
                "tx_hash": hex::encode(txid_be),
            }));
        }

        Ok(Value::Null)
    }

    #[rpc_method(name = "address.get_first_use")]
    async fn address_get_first_use(
        &self,
        params: Value,
    ) -> Result<Value, RPCError> {
        address_wrapper!(params, self, scripthash_get_first_use)
    }

    #[rpc_method(name = "scripthash.get_mempool")]
    async fn scripthash_get_mempool(
        &self,
        params: Value,
    ) -> Result<Value, RPCError> {
        check_max_number_of_params!(params, 1);

        let script_hash_hex = match get_param!(params, 0, "scripthash")? {
            Value::String(v) => Ok(v),
            _ => {
                Err(RPCError::CustomError(1, "Invalid scripthash".to_string()))
            }
        }?;

        let script_hash =
            Sha256::from_be_hex(&script_hash_hex).map_err(|_| {
                RPCError::CustomError(1, "Invalid scripthash".to_string())
            })?;

        let indexer = self.indexer.read().await;
        // The mempool endpoint is not limited by max_history
        let mempool_txs = get_scripthash_mempool_history(
            script_hash,
            &indexer,
            &self.node,
            None,
        )
        .await?
        .unwrap_or_default();

        let mut json_mempool: Vec<Value> = vec![];
        for tx in mempool_txs.iter() {
            let txid_be: Vec<u8> = tx.txid.iter().copied().rev().collect();
            json_mempool.push(json!({
                "height": tx.block.as_ref().unwrap().height,
                "tx_hash": hex::encode(txid_be),
                "fee": get_tx_fee(tx),
            }));
        }

        Ok(json!(json_mempool))
    }

    #[rpc_method(name = "address.get_mempool")]
    async fn address_get_mempool(
        &self,
        params: Value,
    ) -> Result<Value, RPCError> {
        address_wrapper!(params, self, scripthash_get_mempool)
    }

    #[rpc_method(name = "address.get_scripthash")]
    async fn address_get_scripthash(
        &self,
        params: Value,
    ) -> Result<Value, RPCError> {
        check_max_number_of_params!(params, 1);

        let address = match get_param!(params, 0, "address")? {
            Value::String(v) => Ok(v),
            _ => Err(RPCError::CustomError(1, "Invalid address".to_string())),
        }?;

        let scripthash = address_to_scripthash(&address)?;

        Ok(json!(scripthash.hex_be()))
    }

    #[rpc_method(name = "estimatefee")]
    async fn estimate_fee(&self, params: Value) -> Result<Value, RPCError> {
        check_max_number_of_params!(params, 1);

        let err_msg = "blockchain.estimatefee parameter should be a single \
                       non-negative integer"
            .to_string();
        // We don't need it but it's mandatory
        let _confirmations = match get_param!(params, 0, "number")? {
            Value::Number(v) => match v.as_i64() {
                Some(n) if n >= 0 => Ok(n),
                _ => Err(RPCError::CustomError(1, err_msg)),
            },
            _ => Err(RPCError::CustomError(1, err_msg)),
        }?;

        let sats_per_kb = self.node.bridge.estimate_feerate_sats_per_kb();
        if sats_per_kb < 0 {
            // Unable to estimate
            return Ok(json!(-1));
        }

        // Return in XEC/kB, and 1 XEC = 100 sats
        Ok(json!(sats_per_kb as f64 / 100.0))
    }

    #[rpc_method(name = "relayfee")]
    async fn relay_fee(&self, params: Value) -> Result<Value, RPCError> {
        check_max_number_of_params!(params, 0);

        let sats_per_kb = self.node.bridge.min_relay_feerate_sats_per_kb();
        if sats_per_kb < 0 {
            // Unable to estimate.
            // Note that this is not specified by the protocol but it is
            // consistent with the blockchain.estimatefee endpoint and is only
            // reachable if the mempool is disabled.
            return Ok(json!(-1));
        }

        // Return in XEC/kB, and 1 XEC = 100 sats
        Ok(json!(sats_per_kb as f64 / 100.0))
    }

    #[rpc_method(name = "header.get")]
    async fn header_get(&self, params: Value) -> Result<Value, RPCError> {
        check_max_number_of_params!(params, 1);

        let indexer = self.indexer.read().await;
        let blocks = indexer.blocks(&self.node);

        let mut is_height = false;
        let hash_or_height = match get_param!(params, 0, "block_hash")? {
            Value::Number(height) => {
                is_height = true;
                let height = height.as_i64().unwrap_or(-1);
                if height < 0 || height > i32::MAX.into() {
                    return Err(RPCError::CustomError(
                        1,
                        "Invalid height".to_string(),
                    ));
                }

                let tip_height = blocks
                    .blockchain_info()
                    .map_err(|_| RPCError::InternalError)?
                    .tip_height;
                if height > tip_height.into() {
                    return Err(RPCError::CustomError(
                        1,
                        format!("Height {height} is out of range"),
                    ));
                }

                height.to_string()
            }
            Value::String(block_hash) => block_hash,
            _ => {
                return Err(RPCError::CustomError(
                    1,
                    "Invalid block hash".to_string(),
                ))
            }
        };

        let err_message = if is_height {
            "Invalid height".to_string()
        } else {
            "Invalid block hash".to_string()
        };

        let block_height = match blocks.by_hash_or_height(hash_or_height) {
            Ok(block) => block.block_info.unwrap().height,
            Err(e) => {
                if let Ok(err) = e.downcast::<QueryBlockError>() {
                    match err {
                        QueryBlockError::BlockNotFound(_) => {
                            return Err(RPCError::CustomError(
                                2,
                                "Block not found".to_string(),
                            ))
                        }
                        _ => return Err(RPCError::CustomError(1, err_message)),
                    };
                }
                return Err(RPCError::CustomError(1, err_message));
            }
        };

        let proto_header = blocks
            .header(block_height.to_string(), 0)
            .await
            .map_err(|_| RPCError::InternalError)?;

        Ok(json!({
            "height": block_height,
            "hex": hex::encode(proto_header.raw_header),
        }))
    }

    #[rpc_method(name = "headers.get_tip")]
    async fn headers_get_tip(&self, params: Value) -> Result<Value, RPCError> {
        check_max_number_of_params!(params, 0);

        let indexer = self.indexer.read().await;
        let blocks = indexer.blocks(&self.node);

        let tip_height = blocks
            .blockchain_info()
            .map_err(|_| RPCError::InternalError)?
            .tip_height;
        if tip_height < 0 {
            return Err(RPCError::CustomError(
                2,
                "Block not found".to_string(),
            ));
        }

        let proto_header = blocks
            .header(tip_height.to_string(), 0)
            .await
            .map_err(|_| RPCError::InternalError)?;

        Ok(json!({
            "height": tip_height,
            "hex": hex::encode(proto_header.raw_header),
        }))
    }

    #[rpc_method(name = "utxo.get_info")]
    async fn utxo_get_info(&self, params: Value) -> Result<Value, RPCError> {
        check_max_number_of_params!(params, 2);

        let txid_hex = get_param!(params, 0, "tx_hash")?;
        let txid = TxId::try_from(&txid_hex)
            .map_err(|err| RPCError::CustomError(1, err.to_string()))?;

        let out_n_err_msg = "Invalid tx out number: expected a value >= 0 and \
                             <= 4294967295"
            .to_string();
        let out_n = match get_param!(params, 1, "out_n")? {
            Value::Number(n) => match n.as_i64() {
                Some(n) if (0..=4294967295).contains(&n) => usize::try_from(n)
                    .map_err(|_| RPCError::CustomError(1, out_n_err_msg)),
                _ => Err(RPCError::CustomError(1, out_n_err_msg)),
            },
            _ => Err(RPCError::CustomError(1, out_n_err_msg)),
        }?;

        let indexer = self.indexer.read().await;
        let txs = indexer.txs(&self.node);
        let tx = match txs.tx_by_id(txid) {
            Ok(tx) => tx,
            Err(err) => match err.downcast::<QueryTxError>() {
                // The txid doesn't exist
                Ok(QueryTxError::TxNotFound(_)) => return Ok(Value::Null),
                _ => return Err(RPCError::InternalError),
            },
        };

        if out_n >= tx.outputs.len() {
            // No such output in that transaction
            return Ok(Value::Null);
        }

        let output = &tx.outputs[out_n];
        if output.spent_by.is_some() {
            // This output is spent
            return Ok(Value::Null);
        }

        let script_hash = Sha256::digest(&output.output_script).hex_be();

        match tx.block {
            // The tx is confirmed
            Some(block) => Ok(json!({
                "confirmed_height": block.height,
                "scripthash": script_hash,
                "value": output.sats,
            })),
            None => Ok(json!({
                "scripthash": script_hash,
                "value": output.sats,
            })),
        }
    }
}

#[rpc_impl(name = "mempool")]
impl ChronikElectrumRPCMempoolEndpoint {
    async fn get_fee_histogram(
        &self,
        params: Value,
    ) -> Result<Value, RPCError> {
        check_max_number_of_params!(params, 0);

        let indexer = self.indexer.read().await;
        let mempool_txs = indexer.mempool().txs();

        let mut feerate_info: Vec<(u64, u64)> =
            Vec::with_capacity(mempool_txs.len());
        for txid in mempool_txs.keys() {
            let mut feerate: i64 = 0;
            let mut vsize: u32 = 0;

            if self.node.bridge.get_feerate_info(
                *txid.as_bytes(),
                &mut feerate,
                &mut vsize,
            ) {
                if feerate < 0 {
                    // Clamp the feerate lowest bound to 0.
                    feerate = 0;
                }
                // Convert the feerate to sat/B
                feerate_info.push(((feerate / 1000) as u64, vsize as u64));
            }
        }

        if feerate_info.is_empty() {
            return Ok(json!([]));
        }

        // Sort by decreasing feerate
        feerate_info.sort_by(|a: &(u64, u64), b| b.0.cmp(&a.0));

        // Find the lowest power of 2 that is greater than the max fee rate,
        // with 1 as a minimum.
        let mut max_feerate =
            cmp::max(1, feerate_info[0].0.next_power_of_two());

        // Build the intervals from highest fee rate to lowest, by using powers
        // of 2 down to 1. Initialze with zero as a cumulative vsize.
        let mut histogram = vec![[max_feerate, 0]];
        while max_feerate > 1 {
            max_feerate /= 2;
            histogram.push([max_feerate, 0]);
        }

        // Fill up the histogram with txs cumulative vsize
        let mut histo_index = histogram.len() - 1;
        for (feerate, vsize) in feerate_info.into_iter().rev() {
            // Because the vector is sorted and the first interval is guaranteed
            // greater or equal to the max feerate, the histo_index > 0 check is
            // actually redundant and only here for good measure.
            while feerate > histogram[histo_index][0] && histo_index > 0 {
                histo_index -= 1;
            }
            histogram[histo_index][1] += vsize;
        }

        // Remove the empty intervals
        histogram.retain(|interval| interval[1] > 0);

        Ok(json!(histogram))
    }
}
