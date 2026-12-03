# Copyright (c) 2026 The Bitcoin developers
# Distributed under the MIT software license, see the accompanying
# file COPYING or http://www.opensource.org/licenses/mit-license.php.
"""
A 1-of-3 bare multisig spend costs 3 sigchecks per input. With the default
50 bytes-per-sigcheck factor, virtual size exceeds serialized size, so a tx
can meet min relay / blockmintxfee on size while falling short on vsize.

Make sure such a tx is accepted by the mempool and included in the block
template.
"""

from test_framework.key import ECKey
from test_framework.messages import COutPoint, CTransaction, CTxIn, CTxOut, ToHex
from test_framework.p2p import P2PInterface
from test_framework.script import OP_0, OP_1, OP_3, OP_CHECKMULTISIG, CScript
from test_framework.signature_hash import (
    SIGHASH_ALL,
    SIGHASH_FORKID,
    SignatureHashForkId,
)
from test_framework.test_framework import BitcoinTestFramework
from test_framework.util import assert_equal, assert_greater_than
from test_framework.wallet import MiniWallet

# Two 1-of-3 inputs is enough for sigchecks*50 to exceed serialized size.
NUM_INPUTS = 2
# Sats per bare-multisig UTXO (plenty of headroom for the spend fee)
FUND_AMOUNT = 100_000


class MiningBlockMinTxFeeSigChecksTest(BitcoinTestFramework):
    def set_test_params(self):
        self.num_nodes = 1

    def run_test(self):
        node = self.nodes[0]
        # getblocktemplate requires a peer
        node.add_p2p_connection(P2PInterface())
        wallet = MiniWallet(node)

        privkey = ECKey()
        privkey.generate(compressed=True)
        pubkey = privkey.get_pubkey().get_bytes()
        # 1-of-3 bare multisig: spending costs 3 sigchecks per input
        redeem_script = CScript([OP_1, pubkey, pubkey, pubkey, OP_3, OP_CHECKMULTISIG])

        self.log.info("Create 1-of-3 bare multisig UTXOs via MiniWallet")
        fund_outpoints = []
        for _ in range(NUM_INPUTS):
            txid, vout = wallet.send_to(
                from_node=node,
                scriptPubKey=redeem_script,
                amount=FUND_AMOUNT,
            )
            fund_outpoints.append((txid, vout, FUND_AMOUNT))
        self.generate(wallet, 1)

        self.log.info("Spend them priced at >= 1 sat/byte of serialized size")
        spend = CTransaction()
        input_value = sum(value for _, _, value in fund_outpoints)
        for txid, vout, _ in fund_outpoints:
            spend.vin.append(CTxIn(COutPoint(int(txid, 16), vout), b""))
        spend.vout.append(CTxOut(1, wallet.get_scriptPubKey()))

        sighashtype = SIGHASH_ALL | SIGHASH_FORKID
        # 71-byte DER signature + 1 sighash byte, is ~50% of ECDSA signatures
        SIG_WITH_SIGHASH_LEN = 72

        def sign_inputs():
            for i, (_, _, value) in enumerate(fund_outpoints):
                sighash = SignatureHashForkId(
                    redeem_script, spend, i, sighashtype, value
                )
                while True:
                    sig = privkey.sign_ecdsa(sighash) + bytes([sighashtype & 0xFF])
                    if len(sig) == SIG_WITH_SIGHASH_LEN:
                        break
                spend.vin[i].scriptSig = CScript([OP_0, sig])

        # Grind fixed-length sigs, set fee to that size, grind again (nValue
        # changed the sighash). Same-length sigs keep the size stable.
        sign_inputs()
        spend.vout[0].nValue = input_value - len(spend.serialize())
        sign_inputs()

        tx_size = len(spend.serialize())
        fee = input_value - spend.vout[0].nValue
        # fee == size from the grind above
        assert_equal(fee, tx_size)
        # vsize = max(size, sigchecks * bytespersigcheck). Legacy ECDSA 1-of-3
        # CHECKMULTISIG counts N=3 sigchecks per input; default bytespersigcheck
        # is 50, so dense sigchecks push vsize above serialized size.
        vsize = max(tx_size, NUM_INPUTS * 3 * 50)

        # vsize > size
        assert_greater_than(vsize, tx_size)

        txid = node.sendrawtransaction(ToHex(spend))
        assert txid in node.getrawmempool()

        assert txid in [tx["txid"] for tx in node.getblocktemplate()["transactions"]]


if __name__ == "__main__":
    MiningBlockMinTxFeeSigChecksTest().main()
