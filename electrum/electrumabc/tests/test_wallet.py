import json
import os
import shutil
import sys
import tempfile
import unittest
from io import StringIO
from typing import Sequence

from ..address import Address
from ..bitcoin import TYPE_ADDRESS, ScriptType, push_script
from ..json_db import FINAL_SEED_VERSION
from ..keystore import HardwareKeyStore
from ..simple_config import SimpleConfig
from ..storage import STO_EV_USER_PW, WalletStorage
from ..transaction import (
    DummyAddressUsedInTxException,
    OutPoint,
    Transaction,
    TxInput,
    TxOutput,
    get_dummy_address,
)
from ..uint256 import UInt256
from ..util import NotEnoughFunds
from ..wallet import (
    AbstractWallet,
    StandardWallet,
    Wallet,
    create_new_wallet,
    restore_wallet_from_text,
    sweep,
    sweep_may_burn_tokens,
    sweep_preparations,
)
from .test_slp import P2PKH, make_tx_hex


class FakeSynchronizer:
    def __init__(self):
        self.store = []

    def add(self, address):
        self.store.append(address)


class WalletTestCase(unittest.TestCase):
    def setUp(self):
        super(WalletTestCase, self).setUp()
        self.user_dir = tempfile.mkdtemp()
        self.config = SimpleConfig({"data_path": self.user_dir})

        self.wallet_path = os.path.join(self.user_dir, "somewallet")

        self._saved_stdout = sys.stdout
        self._stdout_buffer = StringIO()
        sys.stdout = self._stdout_buffer

    def tearDown(self):
        super(WalletTestCase, self).tearDown()
        shutil.rmtree(self.user_dir)
        # Restore the "real" stdout
        sys.stdout = self._saved_stdout


class TestWalletStorage(WalletTestCase):
    def test_read_dictionary_from_file(self):
        some_dict = {"a": "b", "c": "d"}
        contents = json.dumps(some_dict)
        with open(self.wallet_path, "w", encoding="utf-8") as f:
            contents = f.write(contents)

        storage = WalletStorage(self.wallet_path, manual_upgrades=True)
        self.assertEqual("b", storage.get("a"))
        self.assertEqual("d", storage.get("c"))

    def test_write_dictionary_to_file(self):
        storage = WalletStorage(self.wallet_path)

        some_dict = {"a": "b", "c": "d", "seed_version": FINAL_SEED_VERSION}

        for key, value in some_dict.items():
            storage.put(key, value)
        storage.write()

        contents = ""
        with open(self.wallet_path, "r", encoding="utf-8") as f:
            contents = f.read()
        self.assertEqual(some_dict, json.loads(contents))

    def test_put_flags_modified_only_on_change(self):
        storage = WalletStorage(self.wallet_path)
        storage.put("a", {"b": [1, 2]})
        storage.write()
        self.assertFalse(storage.db.modified())

        # Same key and an equal value, or removing a missing key: no change
        self.assertFalse(storage.db.put("a", {"b": [1, 2]}))
        self.assertFalse(storage.db.put("missing", None))
        self.assertFalse(storage.db.modified())

        self.assertTrue(storage.db.put("a", {"b": [1, 2, 3]}))
        self.assertTrue(storage.db.modified())
        storage.write()
        self.assertFalse(storage.db.modified())

        self.assertTrue(storage.db.put("a", None))
        self.assertTrue(storage.db.modified())

    def test_write_skips_unmodified_storage(self):
        storage = WalletStorage(self.wallet_path)
        storage.put("a", "b")
        storage.write()
        # write() replaces the file with a new one, so the inode changes on
        # every actual write
        inode = os.stat(self.wallet_path).st_ino

        storage.put("a", "b")
        storage.write()
        self.assertEqual(inode, os.stat(self.wallet_path).st_ino)

        storage.put("a", "c")
        storage.write()
        self.assertNotEqual(inode, os.stat(self.wallet_path).st_ino)

    def test_set_password_rewrites_unmodified_storage(self):
        storage = WalletStorage(self.wallet_path)
        storage.put("a", "b")
        storage.write()

        # Only the encryption changes, not the data
        storage.set_password("secret", STO_EV_USER_PW)
        storage.write()
        storage = WalletStorage(self.wallet_path)
        self.assertTrue(storage.is_encrypted())
        storage.decrypt("secret")
        self.assertEqual("b", storage.get("a"))

        storage.set_password(None)
        storage.write()
        storage = WalletStorage(self.wallet_path)
        self.assertFalse(storage.is_encrypted())
        self.assertEqual("b", storage.get("a"))


class TestCreateRestoreWallet(WalletTestCase):
    def test_create_new_wallet(self):
        passphrase = "mypassphrase"
        password = "mypassword"
        encrypt_file = True
        d = create_new_wallet(
            path=self.wallet_path,
            passphrase=passphrase,
            password=password,
            encrypt_file=encrypt_file,
        )
        wallet: StandardWallet = d["wallet"]
        wallet.check_password(password)
        self.assertEqual(passphrase, wallet.keystore.get_passphrase(password))
        self.assertEqual(d["seed"], wallet.keystore.get_seed(password))
        self.assertEqual(encrypt_file, wallet.storage.is_encrypted())

    def test_restore_wallet_from_text_mnemonic(self):
        text = "head frost nest keep flavor winner pretty mimic truly sense snack laugh"
        passphrase = "mypassphrase"
        password = "mypassword"
        encrypt_file = True
        d = restore_wallet_from_text(
            text,
            path=self.wallet_path,
            passphrase=passphrase,
            password=password,
            encrypt_file=encrypt_file,
            config=self.config,
        )
        wallet: StandardWallet = d["wallet"]
        self.assertEqual(passphrase, wallet.keystore.get_passphrase(password))
        self.assertEqual(text, wallet.keystore.get_seed(password))
        self.assertEqual(encrypt_file, wallet.storage.is_encrypted())
        self.assertEqual(
            Address.from_string("qrrqa5sv8xrg7lrq3l4c3ememxfwwsa09gp9aycw57"),
            wallet.get_receiving_addresses()[0],
        )

    def _load_wallet_file(self) -> AbstractWallet:
        return Wallet(WalletStorage(self.wallet_path))

    def test_create_new_wallet_saves_addresses(self):
        wallet = create_new_wallet(path=self.wallet_path, encrypt_file=False)["wallet"]
        self.assertGreater(len(wallet.get_receiving_addresses()), 0)
        self.assertGreater(len(wallet.get_change_addresses()), 0)
        self.assertEqual(
            self._load_wallet_file().get_addresses(), wallet.get_addresses()
        )

    def test_restore_wallet_from_text_saves_addresses(self):
        text = "head frost nest keep flavor winner pretty mimic truly sense snack laugh"
        wallet = restore_wallet_from_text(
            text, path=self.wallet_path, encrypt_file=False, config=self.config
        )["wallet"]
        self.assertGreater(len(wallet.get_addresses()), 0)
        self.assertEqual(
            self._load_wallet_file().get_addresses(), wallet.get_addresses()
        )

    def test_offline_wallet_creates_addresses(self):
        """A wallet file without addresses (e.g. created before they were saved
        on creation) gets its addresses when loaded without network."""
        expected = create_new_wallet(path=self.wallet_path, encrypt_file=False)[
            "wallet"
        ].get_addresses()
        self.assertGreater(len(expected), 0)
        storage = WalletStorage(self.wallet_path)
        storage.put("addresses", {"receiving": [], "change": []})
        storage.write()

        wallet = self._load_wallet_file()
        self.assertEqual(wallet.get_addresses(), [])
        wallet.start_threads(None)
        self.assertEqual(wallet.get_addresses(), expected)
        # They are saved when the wallet is closed
        wallet.stop_threads()
        self.assertEqual(self._load_wallet_file().get_addresses(), expected)

    def test_restore_wallet_from_text_xpub(self):
        text = "xpub6CUzEfgtza7ZNtfDGYwHPnbPMPiQh93mAbP6v7C3ozUgkZq4tXSgYb9qqZ62oh8RCeexdSF7ZJmTzCm5bdWLB3zSMF8rNfuY8kccNAsdF4d"
        d = restore_wallet_from_text(text, path=self.wallet_path, config=self.config)
        wallet: StandardWallet = d["wallet"]
        self.assertEqual(text, wallet.keystore.get_master_public_key())
        self.assertEqual(
            Address.from_string("qzrseeup3rhehuaf9e6nr3sgm6t5eegufuuht750at"),
            wallet.get_receiving_addresses()[0],
        )

    def test_encrypt_watching_only_wallet_file(self):
        """Enabling file encryption on a watching-only wallet changes nothing in
        the wallet data, but the file must still be rewritten encrypted."""
        text = "xpub6CUzEfgtza7ZNtfDGYwHPnbPMPiQh93mAbP6v7C3ozUgkZq4tXSgYb9qqZ62oh8RCeexdSF7ZJmTzCm5bdWLB3zSMF8rNfuY8kccNAsdF4d"
        wallet = restore_wallet_from_text(
            text, path=self.wallet_path, config=self.config
        )["wallet"]
        self.assertFalse(wallet.storage.is_encrypted())

        wallet.update_password(None, "secret", encrypt_storage=True)
        storage = WalletStorage(self.wallet_path)
        self.assertTrue(storage.is_encrypted())
        storage.decrypt("secret")
        self.assertEqual(text, Wallet(storage).keystore.get_master_public_key())

    def test_restore_wallet_from_text_xprv(self):
        text = "xprv9y4nb6Akxru8R68sYGrihutfqUgMNxmiF83ViTf65MobJrRRyHWc1M8mSZJSmZ1nQCJntxmF99sKGkkcQQGziECvdkwA4kqxsH5srNAzRin"
        d = restore_wallet_from_text(text, path=self.wallet_path, config=self.config)
        wallet: StandardWallet = d["wallet"]
        self.assertEqual(text, wallet.keystore.get_master_private_key(password=None))
        self.assertEqual(
            Address.from_string("qr2q6aadv6nxmqwjt8qmax76yqp09mlqzqdlyf0nlj"),
            wallet.get_receiving_addresses()[0],
        )

    def test_restore_wallet_from_text_addresses(self):
        text = "qr2q6aadv6nxmqwjt8qmax76yqp09mlqzqdlyf0nlj"
        d = restore_wallet_from_text(text, path=self.wallet_path, config=self.config)
        wallet: AbstractWallet = d["wallet"]
        self.assertEqual(
            Address.from_string("qr2q6aadv6nxmqwjt8qmax76yqp09mlqzqdlyf0nlj"),
            wallet.get_receiving_addresses()[0],
        )
        self.assertEqual(1, len(wallet.get_receiving_addresses()))

    def test_restore_wallet_from_text_privkeys(self):
        text = "Kz7FS9Adyj6RgSVGx5YLjZPanUhuze4yvcziZ1qLA24a3GJJZvBr"
        d = restore_wallet_from_text(text, path=self.wallet_path, config=self.config)
        wallet: AbstractWallet = d["wallet"]
        addr0 = wallet.get_receiving_addresses()[0]
        self.assertEqual(
            Address.from_string("qzrseeup3rhehuaf9e6nr3sgm6t5eegufuuht750at"), addr0
        )
        self.assertEqual(
            "Kz7FS9Adyj6RgSVGx5YLjZPanUhuze4yvcziZ1qLA24a3GJJZvBr",
            wallet.export_private_key(addr0, password=None),
        )
        self.assertEqual(1, len(wallet.get_receiving_addresses()))


class TestAddrBalanceCache(WalletTestCase):
    def _restore_address_wallet(self) -> AbstractWallet:
        text = "qr2q6aadv6nxmqwjt8qmax76yqp09mlqzqdlyf0nlj"
        return restore_wallet_from_text(
            text, path=self.wallet_path, config=self.config
        )["wallet"]

    def test_coinbase_balance_matures_with_height(self):
        w = self._restore_address_wallet()
        addr = w.get_receiving_addresses()[0]
        txid = "11" * 32
        w._history[addr] = [(txid, 1000)]
        w.txo[txid] = {addr: [(0, 5000, True)]}

        w.storage.put("stored_height", 1050)
        self.assertEqual((0, 0, 5000), w.get_addr_balance(addr))
        # The balance is cached for this chain tip
        self.assertEqual((1051, (0, 0, 5000)), w._addr_bal_cache[addr])

        w.storage.put("stored_height", 1100)
        self.assertEqual((5000, 0, 0), w.get_addr_balance(addr))

    def test_add_tx_to_history_invalidates_balance(self):
        w = self._restore_address_wallet()
        addr = w.get_receiving_addresses()[0]
        self.assertEqual((0, 0, 0), w.get_addr_balance(addr))

        txid = "22" * 32
        w.txo[txid] = {addr: [(0, 7000, False)]}
        w.add_tx_to_history(txid)
        self.assertEqual((0, 7000, 0), w.get_addr_balance(addr))


class TestDummyAddressGuard(WalletTestCase):
    def test_we_dont_sign_tx_including_dummy_address(self):
        wallet = create_new_wallet(path=self.wallet_path)["wallet"]
        txin = TxInput.from_scriptsig(OutPoint(UInt256.from_hex("aa" * 32), 0), 0, b"")

        def make_tx(address: Address) -> Transaction:
            return Transaction.from_io(
                inputs=[txin], outputs=[TxOutput(TYPE_ADDRESS, address, 1000)]
            )

        # This does not raise
        wallet.sign_transaction(
            make_tx(Address.from_P2PKH_hash(b"\x42" * 20)), password=None
        )

        with self.assertRaises(DummyAddressUsedInTxException):
            wallet.sign_transaction(make_tx(get_dummy_address()), password=None)


WIF1 = "Kwr371tjA9u2rFSMZjTNun2PXXP3WPZu2afRHTcta6KxEUdm1vEw"
PRIVKEY1 = b"\x12\xb0\x04\xff\xf7\xf4\xb6\x9e\xf8e\x0ev\x7f\x18\xf1\x1e\xde\x15\x81H\xb4%f\x07#\xb9\xf9\xa6na\xf7G"
PUBKEY1 = "030b4c866585dd868a9d62348a9cd008d6a312937048fff31670e7e920cfc7a744"
ADDR1 = Address.from_string("ecash:qrh3ethkfms79tlcw7m736t38hp9kg5f7gycxeymme")
P2PKH_SCRIPTHASH1 = "4ff699e4c5d1e90dfd03e4c6d3016c6758da16f257d7871c9b2a2b9171a60e88"
P2PK_SCRIPTHASH1 = "b9984de1cafa27ed314350b06e12dbcf686a31f4fe739b426c85523290a39e22"

MOCK_P2PKH_SCRIPTSIG = push_script(0x41 * "00") + push_script(PUBKEY1)
MOCK_P2PK_SCRIPTSIG = push_script(PUBKEY1)


class MockNetwork:
    P2PKH_SCRIPTSIG = push_script("")

    def __init__(self, use_dust_values: bool = False):
        self._use_dust_values = use_dust_values

    def synchronous_get(self, request: tuple[str, Sequence]):
        values = [2, 4, 8]
        if not self._use_dust_values:
            values = [1000 * x for x in values]
        req, args = request
        assert req == "blockchain.scripthash.listunspent"

        scripthash = args[0]
        if scripthash == P2PKH_SCRIPTHASH1:
            return [
                {
                    "tx_hash": "11" * 32,
                    "tx_pos": 0,
                    "value": values[0],
                    "scriptSig": MOCK_P2PKH_SCRIPTSIG,
                    "sequence": 0,
                },
                {
                    "tx_hash": "12" * 32,
                    "tx_pos": 8,
                    "value": values[1],
                    "scriptSig": MOCK_P2PKH_SCRIPTSIG,
                    "sequence": 0,
                },
            ]
        if scripthash == P2PK_SCRIPTHASH1:
            return [
                {
                    "tx_hash": "13" * 32,
                    "tx_pos": 1,
                    "value": values[2],
                    "scriptSig": MOCK_P2PK_SCRIPTSIG,
                    "sequence": 0,
                },
            ]
        return []


class TestSweep(unittest.TestCase):
    def test_sweep(self):
        config = SimpleConfig()
        network = MockNetwork()
        recipient = Address.from_string(
            "ecash:qrupwtz3a7lngsf6xz9qxr75k9jvt07d3uexmwmpqy"
        )

        inputs, keypairs = sweep_preparations([WIF1], network)
        self.assertEqual(inputs[0].type, ScriptType.p2pkh)
        self.assertEqual(inputs[1].type, ScriptType.p2pkh)
        self.assertEqual(inputs[2].type, ScriptType.p2pk)

        self.assertEqual(keypairs, {bytes.fromhex(PUBKEY1): (PRIVKEY1, True)})

        fee = 2500
        expected_value = sum(inp.get_value() for inp in inputs) - fee
        tx = sweep([WIF1], network, config, recipient, fee)

        expected_txinputs = [
            TxInput.from_scriptsig(
                OutPoint(UInt256.from_hex("11" * 32), 0),
                0,
                bytes.fromhex(MOCK_P2PKH_SCRIPTSIG),
            ),
            TxInput.from_scriptsig(
                OutPoint(UInt256.from_hex("12" * 32), 8),
                0,
                bytes.fromhex(MOCK_P2PKH_SCRIPTSIG),
            ),
            TxInput.from_scriptsig(
                OutPoint(UInt256.from_hex("13" * 32), 1),
                0,
                bytes.fromhex(MOCK_P2PK_SCRIPTSIG),
            ),
        ]
        # the order of inputs in the transaction is randomized
        for txin in tx.txinputs():
            self.assertTrue(
                any(txin == expected_txin for expected_txin in expected_txinputs)
            )

        self.assertEqual(
            tx.outputs(),
            [TxOutput(type=0, destination=recipient, value=expected_value)],
        )

    def test_sweep_dust(self):
        config = SimpleConfig()
        network = MockNetwork(use_dust_values=True)
        recipient = Address.from_string(
            "ecash:qrupwtz3a7lngsf6xz9qxr75k9jvt07d3uexmwmpqy"
        )

        with self.assertRaisesRegex(NotEnoughFunds, "Not enough funds on address"):
            sweep([WIF1], network, config, recipient)

        # Total value would be enough but we bump the fee to make it insufficient
        network = MockNetwork(use_dust_values=False)
        with self.assertRaisesRegex(
            NotEnoughFunds, ".*Total: 14000 satoshis\nFee: 13500\nDust Threshold: 546"
        ):
            sweep([WIF1], network, config, recipient, fee=13500)

        # This one works
        fee = 13400
        tx = sweep([WIF1], network, config, recipient, fee)
        self.assertEqual(tx.input_value(), 14000)
        self.assertEqual(tx.output_value(), 600)
        self.assertEqual(tx.get_fee(), fee)


class TestSweepMayBurnTokens(unittest.TestCase):
    def test_sweep_may_burn_tokens(self):
        op_return_tx = make_tx_hex("6a04534c5000", [P2PKH])
        plain_tx = make_tx_hex(P2PKH, [P2PKH])
        txs = {
            Transaction(bytes.fromhex(raw)).txid(): raw
            for raw in (op_return_tx, plain_tx)
        }
        op_return_txid, plain_txid = txs

        class TxNetwork:
            def synchronous_get(self, request):
                req, [txid] = request
                assert req == "blockchain.transaction.get"
                return txs[txid]

        def check(outpoints) -> bool:
            inputs = [
                TxInput.from_scriptsig(OutPoint(UInt256.from_hex(txid), n), 0, b"")
                for txid, n in outpoints
            ]
            return sweep_may_burn_tokens(inputs, TxNetwork())

        self.assertFalse(check([]))
        self.assertFalse(check([(plain_txid, 1)]))
        # Output 0 can't hold tokens, so the parent tx is not even fetched
        self.assertFalse(check([(op_return_txid, 0), (32 * "ff", 0)]))
        self.assertTrue(check([(op_return_txid, 1)]))
        self.assertTrue(check([(plain_txid, 1), (op_return_txid, 1)]))


class TestAddInputInfo(WalletTestCase):
    def get_mock_wallet_and_tx(self, use_hw_keystore=False, use_complete_tx=True):
        dummy_pubkey = b"\x03" + b"\x00" * 32
        self.dummy_address = Address.from_pubkey(dummy_pubkey)
        self.prev_amount = 13371337
        self.prev_tx = Transaction.from_io(
            inputs=[],
            outputs=[
                TxOutput(
                    TYPE_ADDRESS, Address.from_pubkey(dummy_pubkey), self.prev_amount
                )
            ],
        )
        amount = 1337

        num_required_sigs = 1 if use_complete_tx else 2
        signatures = [b"\x00" * 0x41]
        if not use_complete_tx:
            # add a missing signature
            signatures.append(None)
        dummy_txin = TxInput.from_keys(
            OutPoint.from_str("ba" * 32 + ":0"),
            sequence=0,
            script_type=ScriptType.p2pkh,
            num_required_sigs=num_required_sigs,
            x_pubkeys=[b""],
            signatures=signatures,
            pubkeys=[dummy_pubkey],
            address=self.dummy_address,
        )
        tx = Transaction.from_io(
            inputs=[dummy_txin],
            outputs=[TxOutput(TYPE_ADDRESS, self.dummy_address, amount)],
        )

        d = create_new_wallet(path=self.wallet_path)
        wallet = d["wallet"]

        # Monkey patch a few methods for testing
        if use_hw_keystore:
            keystore = HardwareKeyStore({})
            keystore.needs_prevtx = lambda: True
            keystore.can_sign = lambda tx: True
            wallet.get_keystores = lambda: [keystore]
        wallet.get_input_tx = lambda tx_hash: self.prev_tx
        self.dummy_txid = UInt256.from_hex("aa" * 32)
        wallet.txo = {
            self.dummy_txid.to_string(): {
                self.dummy_address: [
                    [0, 1337, False],
                    [42, 1337, False],
                ]
            }
        }

        return wallet, tx

    def test_add_input_values_to_complete_tx(self):
        """Test that prev_tx is added to the inputs"""
        wallet, tx = self.get_mock_wallet_and_tx()
        self.assertNotIn("prev_tx", tx.inputs()[0])
        self.assertIsNone(tx.txinputs()[0].get_prev_tx())

        wallet.add_input_values_to_tx(tx)
        self.assertIs(tx.inputs()[0]["prev_tx"], self.prev_tx)
        self.assertIs(tx.txinputs()[0].get_prev_tx(), self.prev_tx)

    def test_add_input_values_to_incomplete_tx(self):
        """Test that prev_tx and value is added to the inputs"""
        wallet, tx = self.get_mock_wallet_and_tx(use_complete_tx=False)
        self.assertNotIn("value", tx.inputs()[0])
        self.assertNotIn("prev_tx", tx.inputs()[0])
        self.assertIsNone(tx.txinputs()[0].get_value())
        self.assertIsNone(tx.txinputs()[0].get_prev_tx())

        wallet.add_input_values_to_tx(tx)
        self.assertEqual(tx.inputs()[0]["value"], self.prev_amount)
        self.assertIs(tx.inputs()[0]["prev_tx"], self.prev_tx)
        self.assertEqual(tx.txinputs()[0].get_value(), self.prev_amount)
        self.assertIs(tx.txinputs()[0].get_prev_tx(), self.prev_tx)

    def test_add_hw_info(self):
        """Test that prev_tx is added to the inputs for hardware wallets"""
        wallet, tx = self.get_mock_wallet_and_tx(use_hw_keystore=True)
        self.assertNotIn("prev_tx", tx.inputs()[0])
        self.assertIsNone(tx.txinputs()[0].get_prev_tx())

        wallet.add_hw_info(tx)
        self.assertIs(tx.inputs()[0]["prev_tx"], self.prev_tx)
        self.assertIs(tx.txinputs()[0].get_prev_tx(), self.prev_tx)

    def test_get_address_for_outpoint(self):
        wallet, _ = self.get_mock_wallet_and_tx()
        self.assertEqual(
            wallet.get_address_for_outpoint(OutPoint(self.dummy_txid, 42)),
            self.dummy_address,
        )
        self.assertEqual(
            wallet.get_address_for_outpoint(OutPoint(self.dummy_txid, 0)),
            self.dummy_address,
        )
        self.assertIsNone(
            wallet.get_address_for_outpoint(OutPoint(UInt256.from_hex("bb" * 32), 42))
        )
        self.assertIsNone(wallet.get_address_for_outpoint(OutPoint(self.dummy_txid, 1)))


if __name__ == "__main__":
    unittest.main()
