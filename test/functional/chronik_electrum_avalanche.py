# Copyright (c) 2026 The Bitcoin ABC developers
# Distributed under the MIT software license, see the accompanying
# file COPYING or http://www.opensource.org/licenses/mit-license.php.
import time

from test_framework.address import ADDRESS_ECREG_P2SH_OP_TRUE, ADDRESS_ECREG_UNSPENDABLE
from test_framework.avatools import can_find_inv_in_poll, get_ava_p2p_interface
from test_framework.blocktools import COINBASE_MATURITY
from test_framework.messages import AvalancheVoteError
from test_framework.test_framework import BitcoinTestFramework
from test_framework.util import assert_equal, chronikelectrum_port
from test_framework.wallet import MiniWallet

QUORUM_NODE_COUNT = 16


class ChronikElectrumAvalanche(BitcoinTestFramework):
    def set_test_params(self):
        self.setup_clean_chain = True
        self.num_nodes = 1
        self.noban_tx_relay = True
        self.extra_args = [
            [
                "-avaproofstakeutxodustthreshold=1000000",
                "-avaproofstakeutxoconfirmations=1",
                "-avacooldown=0",
                "-avaminquorumstake=0",
                "-avaminavaproofsnodecount=0",
                "-chronik",
                f"-chronikelectrumbind=127.0.0.1:{chronikelectrum_port(0)}:t",
            ],
        ]

    def skip_test_if_missing_module(self):
        self.skip_if_no_chronik()

    def run_test(self):
        node = self.nodes[0]
        wallet = MiniWallet(self.nodes[0])
        client = self.nodes[0].get_chronik_electrum_client(name="client")

        now = int(time.time())
        node.setmocktime(now)

        def get_quorum():
            return [
                get_ava_p2p_interface(self, node) for _ in range(0, QUORUM_NODE_COUNT)
            ]

        def has_finalized_tip(tip_expected):
            hash_tip_final = int(tip_expected, 16)
            can_find_inv_in_poll(quorum, hash_tip_final)
            return node.isfinalblock(tip_expected)

        # Generate us a coin
        self.generatetoaddress(node, 1, ADDRESS_ECREG_P2SH_OP_TRUE, sync_fun=self.no_op)
        # Mature coin
        self.generatetoaddress(
            node, COINBASE_MATURITY, ADDRESS_ECREG_UNSPENDABLE, sync_fun=self.no_op
        )

        quorum = get_quorum()
        assert node.getavalancheinfo()["ready_to_poll"] is True

        def finalize_tx(txid):
            def vote_until_final():
                can_find_inv_in_poll(
                    quorum,
                    int(txid, 16),
                    other_response=AvalancheVoteError.UNKNOWN,
                )
                return node.isfinaltransaction(txid)

            self.wait_until(vote_until_final)

        self.generate(wallet, 2)

        # Finalize the tip so we don't get extra polls
        tip = node.getbestblockhash()
        self.wait_until(lambda: has_finalized_tip(tip))

        # Create a mempool transaction
        tx = wallet.send_self_transfer(from_node=node)

        assert_equal(
            client.blockchain.transaction.get(tx_hash=tx["txid"], verbose=True).result[
                "avalanche_finalized"
            ],
            False,
        )

        finalize_tx(tx["txid"])
        assert_equal(
            client.blockchain.transaction.get(tx_hash=tx["txid"], verbose=True).result[
                "avalanche_finalized"
            ],
            True,
        )


if __name__ == "__main__":
    ChronikElectrumAvalanche().main()
