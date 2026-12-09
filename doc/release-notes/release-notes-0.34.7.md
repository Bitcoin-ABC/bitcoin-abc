# Bitcoin ABC 0.34.7 Release Notes

Bitcoin ABC version 0.34.7 is now available from:

  <https://download.bitcoinabc.org/0.34.7/>

This release includes the following features and fixes:
 - Bugfix: Chronik WebSocket clients subscribed to all transactions now always
   receive the confirmed and finalized events for the transactions of a block.
   Previously these events were only sent while another client held a
   subscription to a txid, script, token id, lokad id or plugin, so a client
   that only subscribed to all transactions missed them.
 - The Chronik Electrum `blockchain.transaction.get` endpoint now includes an
   `avalanche_finalized` boolean in its verbose output.
 - The Chronik Electrum `blockchain.scripthash.get_history` and
   `blockchain.address.get_history` endpoints now support the optional `from_height` and
   `to_height` parameters to fetch the history of a block height range. The
   `-chronikelectrummaxhistory` limit applies to the number of transactions in the
   requested range. The server now supports the Electrum Cash protocol up to version
   1.5.2, and negotiates the highest version supported by both the client and the server.
 - The Chronik Electrum endpoints now return the dedicated error code 100,
   instead of the generic error code 1, when the transaction history of the
   script hash exceeds the `-chronikelectrummaxhistory` limit.
 - Fixed a bug where `getavalancheinfo` could report `local.verified: true`
   after the local proof had been invalidated by Avalanche vote.
