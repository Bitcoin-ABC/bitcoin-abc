# Electrum ABC - lightweight eCash client
# Copyright (C) 2026-present The Electrum ABC developers
#
# Permission is hereby granted, free of charge, to any person
# obtaining a copy of this software and associated documentation files
# (the "Software"), to deal in the Software without restriction,
# including without limitation the rights to use, copy, modify, merge,
# publish, distribute, sublicense, and/or sell copies of the Software,
# and to permit persons to whom the Software is furnished to do so,
# subject to the following conditions:
#
# The above copyright notice and this permission notice shall be
# included in all copies or substantial portions of the Software.
#
# THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
# EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
# MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
# NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS
# BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN
# ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
# CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
# SOFTWARE.

from __future__ import annotations

import unittest
from typing import TYPE_CHECKING, cast
from unittest import mock

from ..address import Address
from ..synchronizer import Synchronizer

if TYPE_CHECKING:
    from ..wallet import AbstractWallet

ADDR = Address.from_string("ecash:qrh3ethkfms79tlcw7m736t38hp9kg5f7gycxeymme")
SCRIPTHASH = ADDR.to_scripthash_hex()

# Histories as returned by blockchain.scripthash.get_history
HIST_A = [{"tx_hash": "aa" * 32, "height": 0}]
HIST_B = HIST_A + [{"tx_hash": "bb" * 32, "height": 0}]
HIST_C = HIST_B + [{"tx_hash": "cc" * 32, "height": 0}]


def status(hist) -> str | None:
    return Synchronizer.get_status([(h["tx_hash"], h["height"]) for h in hist])


class FakeWallet:
    limit_change_addr_subs = 0
    storage = object()

    def __init__(self):
        self.histories: dict[Address, list[tuple[str, int]]] = {ADDR: []}
        # All the txs are known, so the synchronizer doesn't request them
        self.transactions = {item["tx_hash"]: None for item in HIST_A + HIST_B + HIST_C}

    def diagnostic_name(self):
        return "fake_wallet"

    def get_history_values(self):
        return self.histories.values()

    def get_receiving_addresses(self):
        return [ADDR]

    def get_change_addresses(self):
        return []

    def get_address_history(self, addr):
        return self.histories[addr]

    def receive_history_callback(self, addr, hist, tx_fees):
        self.histories[addr] = hist

    def synchronize(self):
        pass

    def is_up_to_date(self):
        return False

    def set_up_to_date(self, up_to_date):
        pass


class FakeInterface:
    server = "fake_server"


class FakeNetwork:
    def __init__(self):
        self.history_requests = 0
        self.interface = FakeInterface()
        self.disconnected_servers: list[str] = []

    def connection_down(self, server):
        self.disconnected_servers.append(server)

    def trigger_callback(self, event, *args):
        pass

    def subscribe_to_scripthashes(self, scripthashes, callback):
        pass

    def request_scripthash_history(self, scripthash, callback):
        self.history_requests += 1

    def send(self, requests, callback):
        # Missing tx requests, never answered
        pass


class SynchronizerTestCase(unittest.TestCase):
    def setUp(self):
        self.wallet = FakeWallet()
        self.network = FakeNetwork()
        self.synchronizer = Synchronizer(
            cast("AbstractWallet", self.wallet), self.network
        )

    def notify_status(self, hist):
        self.synchronizer._on_address_status(
            {"params": [SCRIPTHASH], "result": status(hist)}
        )

    def respond_history(self, hist):
        self.synchronizer._on_address_history({"params": [SCRIPTHASH], "result": hist})

    def respond_error(self):
        self.synchronizer._on_address_history(
            {"params": [SCRIPTHASH], "error": {"code": 1, "message": "error"}}
        )

    def stored_status(self) -> str | None:
        return Synchronizer.get_status(self.wallet.get_address_history(ADDR))


class TestSynchronizerStatusRace(SynchronizerTestCase):
    """Status updates received while a history request is in flight"""

    def test_no_race(self):
        self.notify_status(HIST_A)
        self.assertEqual(self.network.history_requests, 1)
        self.respond_history(HIST_A)
        self.assertEqual(self.stored_status(), status(HIST_A))
        self.assertNotIn(SCRIPTHASH, self.synchronizer.requested_histories)

    def test_response_reflects_newer_status(self):
        self.notify_status(HIST_A)
        self.notify_status(HIST_B)
        # The second notification doesn't trigger a concurrent request
        self.assertEqual(self.network.history_requests, 1)
        # The server built the response after the second status update
        self.respond_history(HIST_B)
        self.assertEqual(self.stored_status(), status(HIST_B))
        # No need to request again
        self.assertEqual(self.network.history_requests, 1)
        self.assertNotIn(SCRIPTHASH, self.synchronizer.requested_histories)

    def test_response_reflects_older_status(self):
        self.notify_status(HIST_A)
        self.notify_status(HIST_B)
        # The server built the response before the second status update
        self.respond_history(HIST_A)
        self.assertEqual(self.stored_status(), status(HIST_A))
        # The history is requested again for the latest status
        self.assertEqual(self.network.history_requests, 2)
        self.assertEqual(
            self.synchronizer.requested_histories[SCRIPTHASH], [status(HIST_B)]
        )
        self.respond_history(HIST_B)
        self.assertEqual(self.stored_status(), status(HIST_B))
        self.assertEqual(self.network.history_requests, 2)

    def test_three_status_updates(self):
        self.notify_status(HIST_A)
        self.notify_status(HIST_B)
        self.notify_status(HIST_C)
        self.assertEqual(self.network.history_requests, 1)
        # The response matches an intermediate status: store it, then request again
        # for the latest status
        self.respond_history(HIST_B)
        self.assertEqual(self.stored_status(), status(HIST_B))
        self.assertEqual(self.network.history_requests, 2)
        self.respond_history(HIST_C)
        self.assertEqual(self.stored_status(), status(HIST_C))
        self.assertEqual(self.network.history_requests, 2)

    def test_history_emptied_while_requesting(self):
        # An empty history has a None status, which is a valid newer status
        self.notify_status(HIST_A)
        self.notify_status([])
        self.respond_history(HIST_A)
        self.assertEqual(self.stored_status(), status(HIST_A))
        self.assertEqual(self.network.history_requests, 2)
        self.respond_history([])
        self.assertEqual(self.stored_status(), None)
        self.assertEqual(self.network.history_requests, 2)

    def test_back_to_local_status_while_requesting(self):
        self.notify_status(HIST_A)
        self.respond_history(HIST_A)
        # B is announced, then reverted (e.g. the tx is evicted) while the request
        # is in flight
        self.notify_status(HIST_B)
        self.notify_status(HIST_A)
        self.respond_history(HIST_B)
        self.assertEqual(self.stored_status(), status(HIST_B))
        # The history is requested again to get back to A
        self.assertEqual(self.network.history_requests, 3)
        self.respond_history(HIST_A)
        self.assertEqual(self.stored_status(), status(HIST_A))
        self.assertEqual(self.network.history_requests, 3)

    def test_reverted_to_local_status_while_requesting(self):
        self.notify_status(HIST_A)
        self.respond_history(HIST_A)
        # B is announced, then reverted while the request is in flight, and the
        # response matches neither (e.g. the server's state changed again in
        # between). The wallet's history matches the latest status, so there is no
        # need to request it again.
        self.notify_status(HIST_B)
        self.notify_status(HIST_A)
        self.respond_history(HIST_C)
        self.assertEqual(self.stored_status(), status(HIST_A))
        self.assertEqual(self.network.history_requests, 2)
        self.assertNotIn(SCRIPTHASH, self.synchronizer.requested_histories)

    def test_status_mismatch(self):
        # A history matching no announced status is not stored, and doesn't cause
        # a new request
        self.notify_status(HIST_A)
        self.respond_history(HIST_B)
        self.assertEqual(self.stored_status(), None)
        self.assertEqual(self.network.history_requests, 1)
        self.assertNotIn(SCRIPTHASH, self.synchronizer.requested_histories)
        self.assertIn(SCRIPTHASH, self.synchronizer.stale_histories)
        self.assertFalse(self.synchronizer.is_up_to_date())

    def test_status_mismatch_with_newer_status(self):
        # A history matching no announced status is not stored, but the history is
        # requested again for the newer status
        self.notify_status(HIST_A)
        self.notify_status(HIST_B)
        self.respond_history(HIST_C)
        self.assertEqual(self.stored_status(), None)
        self.assertEqual(self.network.history_requests, 2)
        self.respond_history(HIST_B)
        self.assertEqual(self.stored_status(), status(HIST_B))
        self.assertEqual(self.network.history_requests, 2)

    def test_non_unique_txids_with_newer_status(self):
        # A history with non-unique txids is not stored, but the history is
        # requested again for the newer status
        self.notify_status(HIST_A)
        self.notify_status(HIST_B)
        self.respond_history(HIST_A + HIST_A)
        self.assertEqual(self.stored_status(), None)
        self.assertEqual(self.network.history_requests, 2)
        self.respond_history(HIST_B)
        self.assertEqual(self.stored_status(), status(HIST_B))
        self.assertEqual(self.network.history_requests, 2)

    def test_error_response(self):
        # A failed request is removed, so the next status notification triggers a
        # new request
        self.notify_status(HIST_A)
        self.respond_error()
        self.assertEqual(self.stored_status(), None)
        self.assertNotIn(SCRIPTHASH, self.synchronizer.requested_histories)
        self.assertEqual(self.network.history_requests, 1)
        self.notify_status(HIST_B)
        self.assertEqual(self.network.history_requests, 2)
        self.respond_history(HIST_B)
        self.assertEqual(self.stored_status(), status(HIST_B))

    def test_error_response_with_newer_status(self):
        # The history is requested again right away if a status was announced
        # while the failed request was in flight
        self.notify_status(HIST_A)
        self.notify_status(HIST_B)
        self.respond_error()
        self.assertEqual(self.network.history_requests, 2)
        self.respond_history(HIST_B)
        self.assertEqual(self.stored_status(), status(HIST_B))
        self.assertEqual(self.network.history_requests, 2)


class TestSynchronizerInconsistentHistory(SynchronizerTestCase):
    """Histories that don't match any status announced by the server"""

    def setUp(self):
        super().setUp()
        self.now = 1000.0
        patcher = mock.patch(
            "electrumabc.synchronizer.time.monotonic", lambda: self.now
        )
        patcher.start()
        self.addCleanup(patcher.stop)

    def tick(self, seconds: float):
        self.now += seconds
        self.synchronizer.run()

    def test_retry_after_timeout(self):
        self.notify_status(HIST_A)
        self.respond_history(HIST_B)
        self.assertEqual(self.stored_status(), None)
        self.assertFalse(self.synchronizer.is_up_to_date())
        # Nothing happens until the timeout
        self.tick(Synchronizer.STALE_HISTORY_TIMEOUT - 1)
        self.assertEqual(self.network.history_requests, 1)
        # The history is requested again
        self.tick(1)
        self.assertEqual(self.network.history_requests, 2)
        self.assertNotIn(SCRIPTHASH, self.synchronizer.stale_histories)
        self.respond_history(HIST_A)
        self.assertEqual(self.stored_status(), status(HIST_A))
        self.assertTrue(self.synchronizer.is_up_to_date())
        self.assertNotIn(SCRIPTHASH, self.synchronizer.retried_histories)
        self.tick(Synchronizer.STALE_HISTORY_TIMEOUT)
        self.assertEqual(self.network.history_requests, 2)
        self.assertEqual(self.network.disconnected_servers, [])

    def test_new_status_before_timeout(self):
        # The server's state changed before it sent the status notification
        self.notify_status(HIST_A)
        self.respond_history(HIST_B)
        self.tick(1)
        # The notification triggers a new request right away
        self.notify_status(HIST_B)
        self.assertEqual(self.network.history_requests, 2)
        self.assertNotIn(SCRIPTHASH, self.synchronizer.stale_histories)
        self.respond_history(HIST_B)
        self.assertEqual(self.stored_status(), status(HIST_B))
        self.assertTrue(self.synchronizer.is_up_to_date())
        # No request after the timeout
        self.tick(Synchronizer.STALE_HISTORY_TIMEOUT)
        self.assertEqual(self.network.history_requests, 2)

    def test_new_status_back_to_local_before_timeout(self):
        self.notify_status(HIST_A)
        self.respond_history(HIST_A)
        self.notify_status(HIST_B)
        self.respond_history(HIST_C)
        self.assertFalse(self.synchronizer.is_up_to_date())
        # The status reverts to the wallet's history (e.g. the tx was evicted)
        self.notify_status(HIST_A)
        self.assertEqual(self.network.history_requests, 2)
        self.assertTrue(self.synchronizer.is_up_to_date())
        self.tick(Synchronizer.STALE_HISTORY_TIMEOUT)
        self.assertEqual(self.network.history_requests, 2)

    def test_disconnect_inconsistent_server(self):
        self.notify_status(HIST_A)
        self.respond_history(HIST_B)
        self.tick(Synchronizer.STALE_HISTORY_TIMEOUT)
        self.assertEqual(self.network.history_requests, 2)
        # Still inconsistent: the server is disconnected
        self.respond_history(HIST_B)
        self.assertEqual(self.stored_status(), None)
        self.assertEqual(self.network.disconnected_servers, [])
        self.tick(0)
        self.assertEqual(self.network.disconnected_servers, ["fake_server"])
        self.assertNotIn(SCRIPTHASH, self.synchronizer.stale_histories)
        self.assertNotIn(SCRIPTHASH, self.synchronizer.retried_histories)
        # Not up to date until the status is received again
        self.assertFalse(self.synchronizer.is_up_to_date())
        self.tick(Synchronizer.STALE_HISTORY_TIMEOUT)
        self.assertEqual(self.network.history_requests, 2)
        self.assertEqual(self.network.disconnected_servers, ["fake_server"])
        # The subscription is sent again to the next server
        self.notify_status(HIST_B)
        self.assertEqual(self.network.history_requests, 3)
        self.respond_history(HIST_B)
        self.assertEqual(self.stored_status(), status(HIST_B))
        self.assertTrue(self.synchronizer.is_up_to_date())

    def test_new_status_during_retry(self):
        self.notify_status(HIST_A)
        self.respond_history(HIST_B)
        self.tick(Synchronizer.STALE_HISTORY_TIMEOUT)
        self.assertEqual(self.network.history_requests, 2)
        # A new status is announced while the retry is in flight, so the server
        # gets a new chance
        self.notify_status(HIST_C)
        self.respond_history(HIST_B)
        self.assertEqual(self.network.history_requests, 3)
        self.respond_history(HIST_B)
        self.tick(0)
        self.assertEqual(self.network.disconnected_servers, [])
        self.assertIn(SCRIPTHASH, self.synchronizer.stale_histories)

    def test_error_retry_after_timeout(self):
        self.notify_status(HIST_A)
        self.respond_error()
        self.assertIn(SCRIPTHASH, self.synchronizer.stale_histories)
        self.assertFalse(self.synchronizer.is_up_to_date())
        self.tick(Synchronizer.STALE_HISTORY_TIMEOUT)
        self.assertEqual(self.network.history_requests, 2)
        self.respond_history(HIST_A)
        self.assertEqual(self.stored_status(), status(HIST_A))
        self.assertTrue(self.synchronizer.is_up_to_date())

    def test_repeated_error_disconnects(self):
        self.notify_status(HIST_A)
        self.respond_error()
        self.tick(Synchronizer.STALE_HISTORY_TIMEOUT)
        self.assertEqual(self.network.history_requests, 2)
        self.respond_error()
        self.tick(0)
        self.assertEqual(self.network.disconnected_servers, ["fake_server"])
        self.assertFalse(self.synchronizer.is_up_to_date())

    def test_non_unique_txids(self):
        self.notify_status(HIST_A + HIST_A)
        self.respond_history(HIST_A + HIST_A)
        self.assertEqual(self.stored_status(), None)
        self.assertIn(SCRIPTHASH, self.synchronizer.stale_histories)


class FakeStorage:
    def get(self, key, default=None):
        return default


class FakeChangeWallet(FakeWallet):
    """A wallet with ADDR as its only change address, limiting the change
    subscriptions"""

    limit_change_addr_subs = 1

    def __init__(self):
        super().__init__()
        self.storage = FakeStorage()
        # A change address that received and spent a coin
        self.histories = {ADDR: [(item["tx_hash"], item["height"]) for item in HIST_B]}
        # All the txs are known, so the synchronizer doesn't request them
        self.transactions = {item["tx_hash"]: None for item in HIST_C}

    def get_history_items(self):
        return self.histories.items()

    def get_receiving_addresses(self):
        return []

    def get_change_addresses(self):
        return [ADDR]

    def get_addr_balance(self, addr):
        # The balance of the stored history
        return 0, 0, 0


class TestSynchronizerChangeRetirement(unittest.TestCase):
    """Used change addresses with a zero balance can be retired (unsubscribed) to
    limit the number of subscriptions. This must only happen when the stored
    history is up to date."""

    def setUp(self):
        self.wallet = FakeChangeWallet()
        self.network = FakeNetwork()
        self.synchronizer = Synchronizer(
            cast("AbstractWallet", self.wallet), self.network
        )
        self.synchronizer._subscribe_to_addresses([ADDR], for_change=True)

    def notify_status(self, hist):
        self.synchronizer._on_address_status(
            {"params": [SCRIPTHASH], "result": status(hist)}
        )

    def is_expiry_candidate(self) -> bool:
        return SCRIPTHASH in self.synchronizer.change_subs_expiry_candidates

    def test_synchronized_spent_address(self):
        self.notify_status(HIST_B)
        self.assertEqual(self.network.history_requests, 0)
        self.assertTrue(self.is_expiry_candidate())

    def test_failed_history_request(self):
        self.notify_status(HIST_B)
        self.assertTrue(self.is_expiry_candidate())
        # The address receives a new payment
        self.notify_status(HIST_C)
        self.assertEqual(self.network.history_requests, 1)
        self.assertFalse(self.is_expiry_candidate())
        # The request fails, so the stored history is missing the new payment
        self.synchronizer._on_address_history(
            {"params": [SCRIPTHASH], "error": {"code": 1, "message": "error"}}
        )
        self.assertFalse(self.is_expiry_candidate())

    def test_inconsistent_history(self):
        self.notify_status(HIST_B)
        self.notify_status(HIST_C)
        # The history doesn't match the announced status and is rejected
        self.synchronizer._on_address_history(
            {"params": [SCRIPTHASH], "result": HIST_A}
        )
        self.assertEqual(
            Synchronizer.get_status(self.wallet.get_address_history(ADDR)),
            status(HIST_B),
        )
        self.assertFalse(self.is_expiry_candidate())


if __name__ == "__main__":
    unittest.main()
