# Copyright (c) 2023 The Bitcoin developers
# Distributed under the MIT software license, see the accompanying
# file COPYING or http://www.opensource.org/licenses/mit-license.php.
"""
Extend the test framework to run IPC messaging stepped setup scripts.
"""

import pathmagic  # noqa
from ipc import ready, receive_ipc_messages, send_ipc_message
from test_framework.address import ADDRESS_ECREG_UNSPENDABLE
from test_framework.test_framework import BitcoinTestFramework

IPC_RECEIVE_DEFAULT_TIMEOUT = 60


class SetupFramework(BitcoinTestFramework):
    # Make the metaclass happy by providing the expected method.
    # This will be overridden by the child class.
    def set_test_params(self):
        raise NotImplementedError

    # This will be overridden by the child class
    def setup_test_info(self):
        test_info = {}
        test_info["chronik"] = f"http://127.0.0.1:{self.nodes[0].chronik_port}"
        test_info["setup_script_timeout"] = self.rpc_timeout
        send_ipc_message({"test_info": test_info})
        self.log.info("Passed test setup data to mocha")

    # Make the metaclass happy by providing the expected method.
    # This will be overridden by the child class.
    def run_test(self):
        raise NotImplementedError

    def _ready(self):
        """Signal the integration test that the step is done.

        Chronik is notified of the node's changes (blocks connected,
        disconnected or finalized, txs finalized...) asynchronously, through
        the validation interface queue: flush it first so the integration test
        queries an up-to-date Chronik.
        """
        for node in self.nodes:
            if node.running and node.rpc_connected:
                node.syncwithvalidationinterfacequeue()
        ready()

    def _run_test_internal(self):
        timeout = getattr(self, "ipc_timeout", IPC_RECEIVE_DEFAULT_TIMEOUT)

        # Initialize test params used in all chronik-client tests and pass to mocha
        self.setup_test_info()

        # Build the generator
        setup_steps = self.run_test()

        # Init
        next(setup_steps)
        self._ready()

        # Keep running for as many steps as defined in self.run_tests()
        running = True
        while running:
            cmds = receive_ipc_messages(timeout)
            if not cmds:
                raise TimeoutError(f"No IPC message after {timeout}s, exiting")
            for cmd in cmds:
                if cmd == "next":
                    try:
                        next(setup_steps)
                        self._ready()
                    except StopIteration:
                        self.log.info("Got a next message but no more step, exiting")
                        running = False
                        break
                elif cmd == "generate":
                    self.generatetoaddress(self.nodes[0], 1, ADDRESS_ECREG_UNSPENDABLE)
                elif cmd == "stop":
                    self.log.info("Received a stop message, exiting")
                    running = False
                    break
                else:
                    raise Exception(f"Unknown command {cmd}, exiting")
