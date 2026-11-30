# Bitcoin ABC 0.34.7 Release Notes

Bitcoin ABC version 0.34.7 is now available from:

  <https://download.bitcoinabc.org/0.34.7/>

This release includes the following features and fixes:
 - Bugfix: Chronik WebSocket clients subscribed to all transactions now always
   receive the confirmed and finalized events for the transactions of a block.
   Previously these events were only sent while another client held a
   subscription to a txid, script, token id, lokad id or plugin, so a client
   that only subscribed to all transactions missed them.
 - The Chronik Electrum blockchain.transaction.get endpoint now includes an avalanche_finalized boolean
   in its verbose output.
