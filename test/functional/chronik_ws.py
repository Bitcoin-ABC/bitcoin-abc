# Copyright (c) 2023 The Bitcoin developers
# Distributed under the MIT software license, see the accompanying
# file COPYING or http://www.opensource.org/licenses/mit-license.php.
"""Test whether Chronik sends WebSocket messages correctly."""

import time

from test_framework.avatools import can_find_inv_in_poll, get_ava_p2p_interface
from test_framework.blocktools import create_block, create_coinbase
from test_framework.cashaddr import decode
from test_framework.messages import (
    XEC,
    AvalancheTxVoteError,
    AvalancheVoteError,
    CTransaction,
    CTxOut,
    FromHex,
    msg_block,
)
from test_framework.p2p import P2PDataStore
from test_framework.script import OP_EQUAL, OP_HASH160, CScript
from test_framework.test_framework import BitcoinTestFramework
from test_framework.test_node import ErrorMatch
from test_framework.txtools import pad_tx
from test_framework.util import (
    assert_equal,
    assert_recv_all_any_order,
    chronik_sub_script,
    chronik_sub_to_blocks,
    chronik_sub_to_txs,
    chronik_sub_txid,
    uint256_hex,
)
from test_framework.wallet import MiniWallet

QUORUM_NODE_COUNT = 16

# Keep in sync with chronik-http MAX_WS_MESSAGE_SIZE (2 * MAX_SCRIPT_SIZE).
MAX_WS_MESSAGE_SIZE = 2 * 10_000


class ChronikWsTest(BitcoinTestFramework):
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
                "-enableminerfund",
                # Disable staking preconsensus to avoid too many votes
                "-avalanchestakingpreconsensus=0",
                # Use a high thresold to avoid stalling transactions
                "-avastalevotethreshold=100000",
            ],
        ]
        self.supports_cli = False

    def skip_test_if_missing_module(self):
        self.skip_if_no_chronik()

    def run_test(self):
        node = self.nodes[0]
        chronik = node.get_chronik_client()

        # Oversized client WS messages are rejected (connection closed).
        ws_oversized = chronik.ws()
        ws_oversized.send_bytes(bytes(MAX_WS_MESSAGE_SIZE + 1))
        self.wait_until(lambda: not ws_oversized.is_open)
        # Connection is already closed; ignore leftover close errors.
        ws_oversized.errors.clear()
        # This should be a no-op at this point
        ws_oversized.close()

        now = int(time.time())
        node.setmocktime(now)

        # Build a fake quorum of nodes.
        def get_quorum():
            return [
                get_ava_p2p_interface(self, node) for _ in range(0, QUORUM_NODE_COUNT)
            ]

        def has_finalized_tip(tip_expected):
            hash_tip_final = int(tip_expected, 16)
            can_find_inv_in_poll(quorum, hash_tip_final)
            return node.isfinalblock(tip_expected)

        # Connect, but don't subscribe yet
        ws = chronik.ws()

        # WS subscribing to all txs
        ws_all = chronik.ws()

        # Pick one node from the quorum for polling.
        # ws will not receive msgs because it's not subscribed to blocks yet.
        quorum = get_quorum()

        assert node.getavalancheinfo()["ready_to_poll"] is True

        def finalize_proofs(quorum):
            proofids = [q.proof.proofid for q in quorum]
            for proofid in proofids:
                can_find_inv_in_poll(quorum, proofid)
            return all(
                node.getrawavalancheproof(uint256_hex(proofid))["finalized"]
                for proofid in proofids
            )

        self.wait_until(lambda: finalize_proofs(quorum))

        tip = node.getbestblockhash()
        self.wait_until(lambda: has_finalized_tip(tip))

        # Make sure chronik has synced
        node.syncwithvalidationinterfacequeue()

        # Now subscribe to blocks, we'll get block updates from now on
        chronik_sub_to_blocks(ws, node)

        # Bump time so next blocks are mined with now as a time (instead of now
        # plus something to accommodate the MTP increase rule).
        now += 1000
        node.setmocktime(now)

        # Mine block
        tip = self.generate(node, 1)[-1]
        height = node.getblockcount()

        from test_framework.chronik.client import pb

        # We get a CONNECTED msg
        assert_equal(
            ws.recv(),
            pb.WsMsg(
                block=pb.MsgBlock(
                    msg_type=pb.BLK_CONNECTED,
                    block_hash=bytes.fromhex(tip)[::-1],
                    block_height=height,
                    block_timestamp=now,
                )
            ),
        )

        # After we wait, we get a FINALIZED msg
        self.wait_until(lambda: has_finalized_tip(tip))
        assert_equal(
            ws.recv(),
            pb.WsMsg(
                block=pb.MsgBlock(
                    msg_type=pb.BLK_FINALIZED,
                    block_hash=bytes.fromhex(tip)[::-1],
                    block_height=height,
                    block_timestamp=now,
                )
            ),
        )

        def coinbase_data_from_block(blockhash):
            coinbase = node.getblock(blockhash, 2)["tx"][0]
            coinbase_scriptsig = bytes.fromhex(coinbase["vin"][0]["coinbase"])
            coinbase_outputs = [
                {
                    "sats": int(txout["value"] * XEC),
                    "output_script": bytes.fromhex(txout["scriptPubKey"]["hex"]),
                }
                for txout in coinbase["vout"]
            ]
            return pb.CoinbaseData(
                coinbase_scriptsig=coinbase_scriptsig, coinbase_outputs=coinbase_outputs
            )

        coinbase_data = coinbase_data_from_block(tip)

        # When we invalidate, we get a DISCONNECTED msg
        node.invalidateblock(tip)
        assert_equal(
            ws.recv(),
            pb.WsMsg(
                block=pb.MsgBlock(
                    msg_type=pb.BLK_DISCONNECTED,
                    block_hash=bytes.fromhex(tip)[::-1],
                    block_height=height,
                    block_timestamp=now,
                    coinbase_data=coinbase_data,
                )
            ),
        )

        now += 1
        node.setmocktime(now)

        tip = self.generate(node, 1)[-1]
        height = node.getblockcount()

        # We get a CONNECTED msg
        assert_equal(
            ws.recv(),
            pb.WsMsg(
                block=pb.MsgBlock(
                    msg_type=pb.BLK_CONNECTED,
                    block_hash=bytes.fromhex(tip)[::-1],
                    block_height=height,
                    block_timestamp=now,
                )
            ),
        )

        # Reject the block via avalanche
        with node.wait_for_debug_log(
            [f"Avalanche rejected block {tip}".encode()],
            chatty_callable=lambda: can_find_inv_in_poll(
                quorum, int(tip, 16), AvalancheVoteError.INVALID
            ),
        ):
            pass

        coinbase_data = coinbase_data_from_block(tip)

        # We get a DISCONNECTED msg
        assert_equal(
            ws.recv(),
            pb.WsMsg(
                block=pb.MsgBlock(
                    msg_type=pb.BLK_DISCONNECTED,
                    block_hash=bytes.fromhex(tip)[::-1],
                    block_height=height,
                    block_timestamp=now,
                    coinbase_data=coinbase_data,
                )
            ),
        )

        # Keep rejected the block until it gets invalidated
        with node.wait_for_debug_log(
            [f"Avalanche invalidated block {tip}".encode()],
            chatty_callable=lambda: can_find_inv_in_poll(
                quorum, int(tip, 16), AvalancheVoteError.INVALID
            ),
        ):
            pass

        # We get an INVALIDATED msg
        assert_equal(
            ws.recv(),
            pb.WsMsg(
                block=pb.MsgBlock(
                    msg_type=pb.BLK_INVALIDATED,
                    block_hash=bytes.fromhex(tip)[::-1],
                    block_height=height,
                    block_timestamp=now,
                    coinbase_data=coinbase_data,
                )
            ),
        )

        now += 1
        node.setmocktime(now)
        tip = node.getbestblockhash()

        # Create a block that will be immediately parked by the node so it will
        # not even disconnect.
        # This coinbase is missing the miner fund output
        height = node.getblockcount() + 1
        cb1 = create_coinbase(height)
        block1 = create_block(int(tip, 16), cb1, now, version=4)
        block1.solve()

        # And a second block that builds on top of the first one, which will
        # also be rejected
        cb2 = create_coinbase(height + 1)
        block2 = create_block(int(block1.hash_hex, 16), cb2, now, version=4)
        block2.solve()

        # Send the first block and invalidate it
        with node.assert_debug_log(["policy-bad-miner-fund"]):
            quorum[0].send_without_ping(msg_block(block1))
        with node.wait_for_debug_log(
            [f"Avalanche invalidated block {block1.hash_hex}".encode()],
            chatty_callable=lambda: can_find_inv_in_poll(
                quorum, int(block1.hash_hex, 16), AvalancheVoteError.INVALID
            ),
        ):
            pass

        # Then the second one
        quorum[0].send_without_ping(msg_block(block2))
        with node.wait_for_debug_log(
            [f"Avalanche invalidated block {block2.hash_hex}".encode()],
            chatty_callable=lambda: can_find_inv_in_poll(
                quorum, int(block2.hash_hex, 16), AvalancheVoteError.INVALID
            ),
        ):
            pass

        # We get an INVALIDATED msg for the first block ...
        coinbase_data1 = coinbase_data_from_block(block1.hash_hex)
        assert_equal(
            ws.recv(),
            pb.WsMsg(
                block=pb.MsgBlock(
                    msg_type=pb.BLK_INVALIDATED,
                    block_hash=bytes.fromhex(block1.hash_hex)[::-1],
                    block_height=height,
                    block_timestamp=now,
                    coinbase_data=coinbase_data1,
                )
            ),
        )

        # ... but not for the second one
        ws.timeout = 2
        try:
            ws.recv()
        except TimeoutError as e:
            assert str(e).startswith("No message received"), (
                "The websocket did receive an unexpected message"
            )
            pass
        except Exception as e:
            assert False, (
                f"The websocket did not time out as expected. Got {type(e).__name__}: {e}"
            )
        else:
            assert False, "The websocket did receive an unexpected message"

        # From now on we stop receiving the block events
        chronik_sub_to_blocks(ws, node, is_unsub=True)

        self.log.info("Testing the subscription to a txid")

        # Mature some coinbase outputs
        wallet = MiniWallet(node)
        tip = self.generate(wallet, 101)[-1]
        self.wait_until(lambda: has_finalized_tip(tip))

        # Make sure chronik has processed the block finalization, so we don't
        # get the related tx events after subscribing below
        node.syncwithvalidationinterfacequeue()

        # Subscribe to all txs. This is the only active tx subscription, check
        # that we get the events for the block txs anyway.
        chronik_sub_to_txs(ws_all, node)

        tip = self.generate(wallet, 1)[0]
        block_txids = node.getblock(tip)["tx"]
        assert_recv_all_any_order(
            ws_all,
            [
                pb.WsMsg(
                    tx=pb.MsgTx(
                        msg_type=pb.TX_CONFIRMED,
                        txid=bytes.fromhex(txid)[::-1],
                    )
                )
                for txid in block_txids
            ],
        )

        self.wait_until(lambda: has_finalized_tip(tip))
        assert_recv_all_any_order(
            ws_all,
            [
                pb.WsMsg(
                    tx=pb.MsgTx(
                        msg_type=pb.TX_FINALIZED,
                        txid=bytes.fromhex(txid)[::-1],
                        finalization_reason=pb.TxFinalizationReason(
                            finalization_type=pb.TX_FINALIZATION_REASON_POST_CONSENSUS
                        ),
                    )
                )
                for txid in block_txids
            ],
        )

        utxo = wallet.get_utxo()
        tx = wallet.create_self_transfer(utxo_to_spend=utxo)
        txid = tx["txid"]

        chronik_sub_txid(ws, node, txid)

        # Tx added to the mempool
        wallet.sendrawtransaction(from_node=node, tx_hex=tx["hex"])
        msg = pb.WsMsg(
            tx=pb.MsgTx(
                msg_type=pb.TX_ADDED_TO_MEMPOOL,
                txid=bytes.fromhex(txid)[::-1],
            )
        )
        assert_equal(ws.recv(), msg)
        assert_equal(ws_all.recv(), msg)

        # Tx confirmed
        tip = self.generate(wallet, 1)[0]
        assert_equal(
            ws.recv(),
            pb.WsMsg(
                tx=pb.MsgTx(
                    msg_type=pb.TX_CONFIRMED,
                    txid=bytes.fromhex(txid)[::-1],
                )
            ),
        )
        assert_recv_all_any_order(
            ws_all,
            [
                pb.WsMsg(
                    tx=pb.MsgTx(
                        msg_type=pb.TX_CONFIRMED,
                        txid=bytes.fromhex(txid)[::-1],
                    )
                )
                for txid in node.getblock(tip)["tx"]
            ],
        )

        node.parkblock(tip)
        msg = pb.WsMsg(
            tx=pb.MsgTx(
                msg_type=pb.TX_ADDED_TO_MEMPOOL,
                txid=bytes.fromhex(txid)[::-1],
            )
        )
        assert_equal(ws.recv(), msg)
        assert_equal(ws_all.recv(), msg)

        conflicting_tx = wallet.create_self_transfer(utxo_to_spend=utxo, fee_rate=1000)

        now += 101
        node.setmocktime(now)

        gbt = node.getblocktemplate()

        miner_fund_amount = gbt["coinbasetxn"]["minerfund"]["minimumvalue"]
        _, _, script_hash = decode(gbt["coinbasetxn"]["minerfund"]["addresses"][0])

        cb = create_coinbase(node.getblockcount() + 1)
        cb.vout = cb.vout[:1]
        cb.vout[0].nValue -= miner_fund_amount
        cb.vout.append(
            CTxOut(
                nValue=miner_fund_amount,
                scriptPubKey=CScript([OP_HASH160, script_hash, OP_EQUAL]),
            )
        )
        pad_tx(cb)

        block = create_block(
            int(node.getbestblockhash(), 16),
            cb,
            now,
            txlist=[FromHex(CTransaction(), conflicting_tx["hex"])],
        )
        block.solve()

        peer = node.add_p2p_connection(P2PDataStore())
        peer.send_blocks_and_test([block], node)

        msg = pb.WsMsg(
            tx=pb.MsgTx(
                msg_type=pb.TX_REMOVED_FROM_MEMPOOL,
                txid=bytes.fromhex(txid)[::-1],
            )
        )
        assert_equal(ws.recv(), msg)
        assert_equal(ws_all.recv(), msg)

        assert_recv_all_any_order(
            ws_all,
            [
                pb.WsMsg(
                    tx=pb.MsgTx(
                        msg_type=pb.TX_CONFIRMED,
                        txid=bytes.fromhex(txid)[::-1],
                    )
                )
                for txid in node.getblock(block.hash_hex)["tx"]
            ],
        )

        node.parkblock(block.hash_hex)

        assert_equal(
            ws_all.recv(),
            pb.WsMsg(
                tx=pb.MsgTx(
                    msg_type=pb.TX_ADDED_TO_MEMPOOL,
                    txid=bytes.fromhex(conflicting_tx["txid"])[::-1],
                )
            ),
        )

        node.unparkblock(tip)
        assert_equal(
            ws.recv(),
            pb.WsMsg(
                tx=pb.MsgTx(
                    msg_type=pb.TX_CONFIRMED,
                    txid=bytes.fromhex(txid)[::-1],
                )
            ),
        )
        assert_equal(
            ws_all.recv(),
            pb.WsMsg(
                tx=pb.MsgTx(
                    msg_type=pb.TX_REMOVED_FROM_MEMPOOL,
                    txid=bytes.fromhex(conflicting_tx["txid"])[::-1],
                )
            ),
        )
        assert_recv_all_any_order(
            ws_all,
            [
                pb.WsMsg(
                    tx=pb.MsgTx(
                        msg_type=pb.TX_CONFIRMED,
                        txid=bytes.fromhex(txid)[::-1],
                    )
                )
                for txid in node.getblock(tip)["tx"]
            ],
        )

        self.wait_until(lambda: has_finalized_tip(tip))
        msg = pb.WsMsg(
            tx=pb.MsgTx(
                msg_type=pb.TX_FINALIZED,
                txid=bytes.fromhex(txid)[::-1],
                finalization_reason=pb.TxFinalizationReason(
                    finalization_type=pb.TX_FINALIZATION_REASON_POST_CONSENSUS
                ),
            ),
        )
        assert_equal(ws.recv(), msg)
        assert_recv_all_any_order(
            ws_all,
            [
                pb.WsMsg(
                    tx=pb.MsgTx(
                        msg_type=pb.TX_FINALIZED,
                        txid=bytes.fromhex(txid)[::-1],
                        finalization_reason=pb.TxFinalizationReason(
                            finalization_type=pb.TX_FINALIZATION_REASON_POST_CONSENSUS
                        ),
                    ),
                )
                for txid in node.getblock(tip)["tx"]
            ],
        )

        chronik_sub_txid(ws, node, txid, is_unsub=True)

        # Build another tx to check the unsubscription
        tx = wallet.create_self_transfer()
        txid = tx["txid"]

        chronik_sub_txid(ws, node, txid)

        # Tx added to the mempool
        wallet.sendrawtransaction(from_node=node, tx_hex=tx["hex"])
        msg = pb.WsMsg(
            tx=pb.MsgTx(
                msg_type=pb.TX_ADDED_TO_MEMPOOL,
                txid=bytes.fromhex(txid)[::-1],
            )
        )
        assert_equal(ws.recv(), msg)
        assert_equal(ws_all.recv(), msg)

        def finalize_tx(txid):
            def vote_until_final():
                can_find_inv_in_poll(
                    quorum,
                    int(txid, 16),
                    other_response=AvalancheVoteError.UNKNOWN,
                )
                return node.isfinaltransaction(txid)

            self.wait_until(vote_until_final)

        finalize_tx(txid)
        msg = pb.WsMsg(
            tx=pb.MsgTx(
                msg_type=pb.TX_FINALIZED,
                txid=bytes.fromhex(txid)[::-1],
                finalization_reason=pb.TxFinalizationReason(
                    finalization_type=pb.TX_FINALIZATION_REASON_PRE_CONSENSUS
                ),
            )
        )
        assert_equal(ws.recv(), msg)
        assert_equal(ws_all.recv(), msg)

        def invalidate_tx(txid):
            def vote_until_final():
                can_find_inv_in_poll(
                    quorum,
                    int(txid, 16),
                    response=AvalancheTxVoteError.INVALID,
                    other_response=AvalancheVoteError.UNKNOWN,
                )
                return (
                    txid not in node.getrawmempool()
                    and node.gettransactionstatus(txid)["pool"] == "none"
                )

            self.wait_until(vote_until_final)

        # Create a new tx that will be invalidated
        utxo = wallet.get_utxo()
        tx2 = wallet.create_self_transfer(utxo_to_spend=utxo, fee_rate=1000)
        txid2 = tx2["txid"]
        chronik_sub_txid(ws, node, txid2)

        tx3 = wallet.create_self_transfer(utxo_to_spend=utxo, fee_rate=2000)
        txid3 = tx3["txid"]
        chronik_sub_txid(ws, node, txid3)

        wallet.sendrawtransaction(from_node=node, tx_hex=tx2["hex"])
        msg = pb.WsMsg(
            tx=pb.MsgTx(
                msg_type=pb.TX_ADDED_TO_MEMPOOL,
                txid=bytes.fromhex(txid2)[::-1],
            )
        )
        assert_equal(ws.recv(), msg)
        assert_equal(ws_all.recv(), msg)

        # It's a conflicting tx so it goes to the conflicting pool, and we
        # expect no message. We can't just use sendrawtransaction here as the tx
        # will be rejected for conflict.
        peer.send_txs_and_test(
            [tx3["tx"]], node, success=False, reject_reason="txn-mempool-conflict"
        )
        assert_equal(node.gettransactionstatus(txid3)["pool"], "conflicting")

        invalidate_tx(txid2)
        # We first get the tx2 removal message, then the conflicting tx3 is
        # added to the mempool, then tx2 is invalidated. Note that it's possible
        # that txid2 gets invalidated in a single cycle in which case the
        # invalidation message might fire first. So we check all 3 are received
        # but we don't ensure strict ordering.
        msgs = [
            pb.WsMsg(
                tx=pb.MsgTx(
                    msg_type=pb.TX_REMOVED_FROM_MEMPOOL,
                    txid=bytes.fromhex(txid2)[::-1],
                )
            ),
            pb.WsMsg(
                tx=pb.MsgTx(
                    msg_type=pb.TX_ADDED_TO_MEMPOOL,
                    txid=bytes.fromhex(txid3)[::-1],
                )
            ),
            pb.WsMsg(
                tx=pb.MsgTx(
                    msg_type=pb.TX_INVALIDATED,
                    txid=bytes.fromhex(txid2)[::-1],
                )
            ),
        ]

        assert_recv_all_any_order(ws, msgs)
        assert_recv_all_any_order(ws_all, msgs)

        finalize_tx(txid3)
        msg = pb.WsMsg(
            tx=pb.MsgTx(
                msg_type=pb.TX_FINALIZED,
                txid=bytes.fromhex(txid3)[::-1],
                finalization_reason=pb.TxFinalizationReason(
                    finalization_type=pb.TX_FINALIZATION_REASON_PRE_CONSENSUS
                ),
            )
        )
        assert_equal(ws.recv(), msg)
        assert_equal(ws_all.recv(), msg)

        # Unsubscribe
        chronik_sub_txid(ws, node, txid, is_unsub=True)
        chronik_sub_txid(ws, node, txid2, is_unsub=True)
        chronik_sub_txid(ws, node, txid3, is_unsub=True)
        chronik_sub_to_txs(ws_all, node, is_unsub=True)

        # Tx confirmed
        tip = self.generate(wallet, 1)[0]
        assert_equal(len(node.getrawmempool()), 0)

        for ws_item in [ws, ws_all]:
            ws_item.timeout = 2
            try:
                ws_item.recv()
            except TimeoutError as e:
                assert str(e).startswith("No message received"), (
                    "The websocket did receive an unexpected message"
                )
            except Exception:
                assert False, "The websocket did not time out as expected"
            else:
                assert False, "The websocket did receive an unexpected message"

        ws.close()
        ws_all.close()

        self.test_subscription_limits(node)

    def test_subscription_limits(self, node):
        self.log.info("Test Chronik subscription limit options")
        from test_framework.chronik.client import pb

        # Subscription limit options must be within range
        node.stop_node()
        node.assert_start_raises_init_error(
            ["-chronik", "-chronikmaxsubs=0"],
            r"Error: The -chronikmaxsubs value should be within the range \[1,",
            match=ErrorMatch.PARTIAL_REGEX,
        )
        node.assert_start_raises_init_error(
            ["-chronik", "-chronikmaxsubs=-1"],
            r"Error: The -chronikmaxsubs value should be within the range \[1,",
            match=ErrorMatch.PARTIAL_REGEX,
        )
        node.assert_start_raises_init_error(
            ["-chronik", "-chronikmaxsubsperip=0"],
            r"Error: The -chronikmaxsubsperip value should be within the range \[1,",
            match=ErrorMatch.PARTIAL_REGEX,
        )
        node.assert_start_raises_init_error(
            ["-chronik", "-chronikmaxsubsperip=-1"],
            r"Error: The -chronikmaxsubsperip value should be within the range \[1,",
            match=ErrorMatch.PARTIAL_REGEX,
        )
        node.assert_start_raises_init_error(
            ["-chronik", "-chroniksubsmaxscriptsize=-1"],
            r"Error: The -chroniksubsmaxscriptsize value should be within the range \[1, 10000\]",
            match=ErrorMatch.PARTIAL_REGEX,
        )
        node.assert_start_raises_init_error(
            ["-chronik", "-chroniksubsmaxscriptsize=0"],
            r"Error: The -chroniksubsmaxscriptsize value should be within the range \[1, 10000\]",
            match=ErrorMatch.PARTIAL_REGEX,
        )
        node.assert_start_raises_init_error(
            ["-chronik", "-chroniksubsmaxscriptsize=10001"],
            r"Error: The -chroniksubsmaxscriptsize value should be within the range \[1, 10000\]",
            match=ErrorMatch.PARTIAL_REGEX,
        )
        node.assert_start_raises_init_error(
            ["-chronik", "-chroniksubsmaxpluginsize=-1"],
            r"Error: The -chroniksubsmaxpluginsize value should be within the range \[1, 20000\]",
            match=ErrorMatch.PARTIAL_REGEX,
        )
        node.assert_start_raises_init_error(
            ["-chronik", "-chroniksubsmaxpluginsize=0"],
            r"Error: The -chroniksubsmaxpluginsize value should be within the range \[1, 20000\]",
            match=ErrorMatch.PARTIAL_REGEX,
        )
        node.assert_start_raises_init_error(
            ["-chronik", "-chroniksubsmaxpluginsize=20001"],
            r"Error: The -chroniksubsmaxpluginsize value should be within the range \[1, 20000\]",
            match=ErrorMatch.PARTIAL_REGEX,
        )

        self.start_node(
            0,
            extra_args=self.extra_args[0]
            + [
                "-chroniksubsmaxscriptsize=201",
                "-chroniksubsmaxpluginsize=100",
            ],
        )
        chronik = node.get_chronik_client()
        ws = chronik.ws()
        # 201-byte "other" script is accepted
        chronik_sub_script(ws, node, "other", bytes(201))
        # 202-byte "other" script is rejected
        ws.sub_script("other", bytes(202))
        assert_equal(
            ws.recv(),
            pb.WsMsg(
                error=pb.Error(
                    msg="400: Script subscription of 202 bytes exceeds the maximum of 201 bytes"
                ),
            ),
        )
        # Plugin group size is enforced before the plugin-loaded check, so an
        # oversized group is rejected even if the plugin is not loaded.
        ws.sub_plugin("agora", bytes(101))
        assert_equal(
            ws.recv(),
            pb.WsMsg(
                error=pb.Error(
                    msg="400: Plugin group of 101 bytes exceeds the maximum of 100 bytes"
                ),
            ),
        )
        # A 100-byte group passes the size cap and fails only because agora is
        # not loaded in this test.
        ws.sub_plugin("agora", bytes(100))
        assert_equal(
            ws.recv(),
            pb.WsMsg(
                error=pb.Error(msg='404: Plugin "agora" not loaded'),
            ),
        )
        ws.close()
        node.stop_node()

        # Per-IP limit
        self.start_node(
            0,
            extra_args=self.extra_args[0]
            + ["-chronikmaxsubsperip=2", "-chronikmaxsubs=100"],
        )
        chronik = node.get_chronik_client()
        ws = chronik.ws()

        txid1 = "00" * 32
        txid2 = "11" * 32
        txid3 = "22" * 32

        chronik_sub_txid(ws, node, txid1)
        chronik_sub_txid(ws, node, txid2)

        # Third subscription from the same IP is rejected
        ws.sub_txid(txid3)
        assert_equal(
            ws.recv(),
            pb.WsMsg(
                error=pb.Error(
                    msg="503: Subscription limit of 2 exceeded for this client"
                ),
            ),
        )

        # A second WS from the same IP shares the per-IP budget
        ws2 = chronik.ws()
        ws2.sub_txid(txid3)
        assert_equal(
            ws2.recv(),
            pb.WsMsg(
                error=pb.Error(
                    msg="503: Subscription limit of 2 exceeded for this client"
                ),
            ),
        )

        # Unsubscribing frees a slot immediately for Chronik WS
        chronik_sub_txid(ws, node, txid1, is_unsub=True)
        chronik_sub_txid(ws2, node, txid3)

        ws.close()
        ws2.close()

        # Global limit across connections
        self.restart_node(
            0,
            extra_args=self.extra_args[0]
            + ["-chronikmaxsubs=2", "-chronikmaxsubsperip=100"],
        )
        chronik = node.get_chronik_client()
        ws1 = chronik.ws()
        ws2 = chronik.ws()

        chronik_sub_txid(ws1, node, txid1)
        chronik_sub_txid(ws2, node, txid2)

        ws1.sub_txid(txid3)
        assert_equal(
            ws1.recv(),
            pb.WsMsg(
                error=pb.Error(msg="503: Global subscription limit of 2 exceeded"),
            ),
        )

        ws1.close()
        ws2.close()


if __name__ == "__main__":
    ChronikWsTest().main()
