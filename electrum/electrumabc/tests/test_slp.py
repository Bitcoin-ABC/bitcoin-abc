import json
import unittest
from unittest.mock import Mock

from .. import address
from ..storage import WalletStorage
from ..tokens import slp
from ..transaction import Transaction

script_tests_json = r"""
[
 {
  "msg": "OK: minimal GENESIS",
  "script": "6a04534c500001010747454e455349534c004c004c004c0001004c00080000000000000064",
  "code": null
 },
 {
  "msg": "OK: typical MINT without baton",
  "script": "6a04534c50000101044d494e5420ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff4c00080000000000000064",
  "code": null
 },
 {
  "msg": "OK: typical 1-output SEND",
  "script": "6a04534c500001010453454e44208888888888888888888888888888888888888888888888888888888888888888080000000000000042",
  "code": null
 },
 {
  "msg": "OK: typical 2-output SEND",
  "script": "6a04534c500001010453454e44208888888888888888888888888888888888888888888888888888888888888888080000000000000042080000000000000063",
  "code": null
 },
 {
  "msg": "Script ending mid-PUSH (one byte short) must be SLP-invalid",
  "script": "6a04534c500001010747454e455349534c004c004c004c0001004c000800000000000064",
  "code": 1
 },
 {
  "msg": "Script ending mid-PUSH (no length) must be SLP-invalid",
  "script": "6a04534c500001010747454e455349534c004c004c004c0001004c004c",
  "code": 1
 },
 {
  "msg": "Script ending mid-PUSH (length is one byte short) must be SLP-invalid",
  "script": "6a04534c500001010747454e455349534c004c004c004c0001004c004d00",
  "code": 1
 },
 {
  "msg": "(must be invalid: forbidden opcode): uses opcode OP_0",
  "script": "6a04534c500001010747454e455349534c00004c004c0001004c00080000000000000064",
  "code": 2
 },
 {
  "msg": "(must be invalid: forbidden opcode): uses opcode OP_1",
  "script": "6a04534c5000510747454e455349534c004c004c004c0001004c00080000000000000064",
  "code": 2
 },
 {
  "msg": "(must be invalid: forbidden opcode): uses opcode OP_1NEGATE",
  "script": "6a04534c50004f0747454e455349534c004c004c004c0001004c00080000000000000064",
  "code": 2
 },
 {
  "msg": "(must be invalid: forbidden opcode): uses opcode 0x50",
  "script": "6a04534c5000500747454e455349534c004c004c004c0001004c00080000000000000064",
  "code": 2
 },
 {
  "msg": "(not SLP): p2pkh address script",
  "script": "76a914ffffffffffffffffffffffffffffffffffffffff88ac",
  "code": 3
 },
 {
  "msg": "(not SLP): empty op_return",
  "script": "6a",
  "code": 3
 },
 {
  "msg": "(not SLP): first push is 9-byte 'yours.org'",
  "script": "6a09796f7572732e6f7267",
  "code": 3
 },
 {
  "msg": "(not SLP): first push is 4-byte '\\x00BET'",
  "script": "6a0400424554",
  "code": 3
 },
 {
  "msg": "(not SLP): first push is 4-byte '\\x00SLP'",
  "script": "6a0400534c5001010747454e455349534c004c004c004c0001004c00080000000000000064",
  "code": 3
 },
 {
  "msg": "(not SLP): first push is 3-byte 'SLP'",
  "script": "6a03534c5001010747454e455349534c004c004c004c0001004c00080000000000000064",
  "code": 3
 },
 {
  "msg": "(not SLP): first push is 5-byte 'SLP\\x00\\x00'",
  "script": "6a05534c50000001010747454e455349534c004c004c004c0001004c00080000000000000064",
  "code": 3
 },
 {
  "msg": "(not SLP): first push is 7-byte '\\xef\\xbb\\xbfSLP\\x00' (UTF8 byte order mark + 'SLP\\x00')",
  "script": "6a07efbbbf534c500001010747454e455349534c004c004c004c0001004c00080000000000000064",
  "code": 3
 },
 {
  "msg": "OK: lokad pushed using PUSHDATA1",
  "script": "6a4c04534c500001010747454e455349534c004c004c004c0001004c00080000000000000064",
  "code": null
 },
 {
  "msg": "OK: lokad pushed using PUSHDATA2",
  "script": "6a4d0400534c500001010747454e455349534c004c004c004c0001004c00080000000000000064",
  "code": null
 },
 {
  "msg": "OK: lokad pushed using PUSHDATA4",
  "script": "6a4e04000000534c500001010747454e455349534c004c004c004c0001004c00080000000000000064",
  "code": null
 },
 {
  "msg": "OK: 2 bytes for token_type=1",
  "script": "6a04534c50000200010747454e455349534c004c004c004c0001004c00080000000000000064",
  "code": null
 },
 {
    "msg": "(unsupported token type): 2 bytes for token_type=3",
    "script": "6a04534c50000200030747454e455349534c004c004c004c0001004c00080000000000000064",
    "code": 255
 },
 {
  "msg": "OK: minimal type 2 (Mint Vault) GENESIS",
  "script": "6a04534c500001020747454e455349534c004c004c004c000100147777777777777777777777777777777777777777080000000000000064",
  "code": null
 },
 {
  "msg": "OK: type 2 (Mint Vault) GENESIS with lokad pushed using PUSHDATA1",
  "script": "6a4c04534c500001020747454e455349534c004c004c004c000100147777777777777777777777777777777777777777080000000000000064",
  "code": null
 },
 {
  "msg": "(must be invalid: wrong size): type 2 GENESIS with empty mint vault scripthash",
  "script": "6a04534c500001020747454e455349534c004c004c004c0001004c00080000000000000064",
  "code": 10
 },
 {
  "msg": "(must be invalid: wrong size): type 2 GENESIS with mint baton instead of mint vault scripthash",
  "script": "6a04534c500001020747454e455349534c004c004c004c0001000102080000000000000064",
  "code": 10
 },
 {
  "msg": "(must be invalid: wrong size): type 2 GENESIS with 21-byte mint vault scripthash",
  "script": "6a04534c500001020747454e455349534c004c004c004c00010015777777777777777777777777777777777777777777080000000000000064",
  "code": 10
 },
 {
  "msg": "(must be invalid: too few parameters): type 2 GENESIS without initial quantity",
  "script": "6a04534c500001020747454e455349534c004c004c004c000100147777777777777777777777777777777777777777",
  "code": 12
 },
 {
  "msg": "OK: type 2 (Mint Vault) MINT with 1 quantity",
  "script": "6a04534c50000102044d494e54208888888888888888888888888888888888888888888888888888888888888888080000000000000064",
  "code": null
 },
 {
  "msg": "OK: type 2 (Mint Vault) MINT with 19 quantities",
  "script": "6a04534c50000102044d494e54208888888888888888888888888888888888888888888888888888888888888888080000000000000064080000000000000064080000000000000064080000000000000064080000000000000064080000000000000064080000000000000064080000000000000064080000000000000064080000000000000064080000000000000064080000000000000064080000000000000064080000000000000064080000000000000064080000000000000064080000000000000064080000000000000064080000000000000064",
  "code": null
 },
 {
  "msg": "(must be invalid: too few parameters): type 2 MINT without quantity",
  "script": "6a04534c50000102044d494e54208888888888888888888888888888888888888888888888888888888888888888",
  "code": 12
 },
 {
  "msg": "(must be invalid: too many parameters): type 2 MINT with 20 quantities",
  "script": "6a04534c50000102044d494e54208888888888888888888888888888888888888888888888888888888888888888080000000000000064080000000000000064080000000000000064080000000000000064080000000000000064080000000000000064080000000000000064080000000000000064080000000000000064080000000000000064080000000000000064080000000000000064080000000000000064080000000000000064080000000000000064080000000000000064080000000000000064080000000000000064080000000000000064080000000000000064",
  "code": 21
 },
 {
  "msg": "(must be invalid: wrong size): type 2 MINT with 7-byte quantity",
  "script": "6a04534c50000102044d494e542088888888888888888888888888888888888888888888888888888888888888880700000000000000",
  "code": 10
 },
 {
  "msg": "(must be invalid: wrong size): type 2 MINT with 31-byte token_id",
  "script": "6a04534c50000102044d494e541f88888888888888888888888888888888888888888888888888888888888888080000000000000064",
  "code": 10
 },
 {
  "msg": "OK: type 2 (Mint Vault) 2-output SEND",
  "script": "6a04534c500001020453454e44208888888888888888888888888888888888888888888888888888888888888888080000000000000064080000000000000064",
  "code": null
 },
 {
  "msg": "(unsupported token type): token_type=3",
  "script": "6a04534c500001030453454e44208888888888888888888888888888888888888888888888888888888888888888080000000000000064",
  "code": 255
 },
 {
  "msg": "(must be invalid: wrong size): 3 bytes for token_type",
  "script": "6a04534c5000030000010747454e455349534c004c004c004c0001004c00080000000000000064",
  "code": 10
 },
 {
  "msg": "(must be invalid: wrong size): 0 bytes for token_type",
  "script": "6a04534c50004c000747454e455349534c004c004c004c0001004c00080000000000000064",
  "code": 10
 },
 {
  "msg": "(must be invalid: too short): stopped after lokad ID",
  "script": "6a04534c5000",
  "code": 12
 },
 {
  "msg": "(must be invalid: too short): stopped after token_type",
  "script": "6a04534c50000101",
  "code": 12
 },
 {
  "msg": "(must be invalid: too short): stopped after transaction_type GENESIS",
  "script": "6a04534c500001010747454e45534953",
  "code": 12
 },
 {
  "msg": "(must be invalid: too short): stopped after transaction_type MINT",
  "script": "6a04534c50000101044d494e54",
  "code": 12
 },
 {
  "msg": "(must be invalid: too short): stopped after transaction_type SEND",
  "script": "6a04534c500001010453454e44",
  "code": 12
 },
 {
  "msg": "(must be invalid: bad value): transaction_type 'INIT'",
  "script": "6a04534c5000010104494e49544c004c004c004c0001004c00080000000000000064",
  "code": 11
 },
 {
  "msg": "(must be invalid: bad value): transaction_type 'TRAN'",
  "script": "6a04534c50000101045452414e208888888888888888888888888888888888888888888888888888888888888888080000000000000042",
  "code": 11
 },
 {
  "msg": "(must be invalid: bad value): transaction_type 'send'",
  "script": "6a04534c500001010473656e64208888888888888888888888888888888888888888888888888888888888888888080000000000000042",
  "code": 11
 },
 {
  "msg": "(must be invalid: bad value): transaction_type = 7-byte '\\xef\\xbb\\xbfSEND' (UTF8 byte order mark + 'SEND')",
  "script": "6a04534c5000010107efbbbf53454e44208888888888888888888888888888888888888888888888888888888888888888080000000000000042",
  "code": 11
 },
 {
  "msg": "(must be invalid: bad value): transaction_type = 10-byte UTF16 'SEND' (incl. BOM)",
  "script": "6a04534c500001010afffe530045004e004400208888888888888888888888888888888888888888888888888888888888888888080000000000000042",
  "code": 11
 },
 {
  "msg": "(must be invalid: bad value): transaction_type = 20-byte UTF32 'SEND' (incl. BOM)",
  "script": "6a04534c5000010114fffe000053000000450000004e00000044000000208888888888888888888888888888888888888888888888888888888888888888080000000000000042",
  "code": 11
 },
 {
  "msg": "OK: 8-character ticker 'NAKAMOTO' ascii",
  "script": "6a04534c500001010747454e45534953084e414b414d4f544f4c004c004c0001094c00080000000000000064",
  "code": null
 },
 {
  "msg": "OK: 9-character ticker 'Satoshi_N' ascii",
  "script": "6a04534c500001010747454e45534953095361746f7368695f4e4c004c004c0001094c00080000000000000064",
  "code": null
 },
 {
  "msg": "OK: 2-character ticker '\u4e2d\u672c' ('nakamoto' kanji) -- 6 bytes utf8",
  "script": "6a04534c500001010747454e4553495306e4b8ade69cac4c004c004c0001094c00080000000000000064",
  "code": null
 },
 {
  "msg": "OK: 4-character ticker '\u30ca\u30ab\u30e2\u30c8' ('nakamoto' katakana) -- 12 bytes utf8",
  "script": "6a04534c500001010747454e455349530ce3838ae382abe383a2e383884c004c004c0001094c00080000000000000064",
  "code": null
 },
 {
  "msg": "(must be invalid: wrong size): Genesis with 0-byte decimals",
  "script": "6a04534c500001010747454e455349534c004c004c004c004c004c00080000000000000064",
  "code": 10
 },
 {
  "msg": "(must be invalid: wrong size): Genesis with 2-byte decimals",
  "script": "6a04534c500001010747454e455349534c004c004c004c000200004c00080000000000000064",
  "code": 10
 },
 {
  "msg": "OK: Genesis with 32-byte dochash",
  "script": "6a04534c500001010747454e455349534c004c004c0020ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff01004c00080000000000000064",
  "code": null
 },
 {
  "msg": "(must be invalid: wrong size): Genesis with 31-byte dochash",
  "script": "6a04534c500001010747454e455349534c004c004c001fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff01004c00080000000000000064",
  "code": 10
 },
 {
  "msg": "(must be invalid: wrong size): Genesis with 33-byte dochash",
  "script": "6a04534c500001010747454e455349534c004c004c0021ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff01004c00080000000000000064",
  "code": 10
 },
 {
  "msg": "(must be invalid: wrong size): Genesis with 64-byte dochash",
  "script": "6a04534c500001010747454e455349534c004c004c0040ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff01004c00080000000000000064",
  "code": 10
 },
 {
  "msg": "(must be invalid: wrong size): Genesis with 20-byte dochash",
  "script": "6a04534c500001010747454e455349534c004c004c0014ffffffffffffffffffffffffffffffffffffffff01004c00080000000000000064",
  "code": 10
 },
 {
  "msg": "(must be invalid: wrong size): SEND with 0-byte token_id",
  "script": "6a04534c500001010453454e444c00080000000000000064",
  "code": 10
 },
 {
  "msg": "(must be invalid: wrong size): SEND with 31-byte token_id",
  "script": "6a04534c500001010453454e441fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff080000000000000064",
  "code": 10
 },
 {
  "msg": "(must be invalid: wrong size): SEND with 33-byte token_id",
  "script": "6a04534c500001010453454e4421ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff080000000000000064",
  "code": 10
 },
 {
  "msg": "(must be invalid: wrong size): MINT with 0-byte token_id",
  "script": "6a04534c50000101044d494e544c004c00080000000000000064",
  "code": 10
 },
 {
  "msg": "(must be invalid: wrong size): MINT with 31-byte token_id",
  "script": "6a04534c50000101044d494e541fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff4c00080000000000000064",
  "code": 10
 },
 {
  "msg": "(must be invalid: wrong size): MINT with 32-byte token_id",
  "script": "6a04534c50000101044d494e5421ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff4c00080000000000000064",
  "code": 10
 },
 {
  "msg": "(must be invalid: wrong size): SEND with a 7-byte amount",
  "script": "6a04534c500001010453454e442088888888888888888888888888888888888888888888888888888888888888880800000000000000630700000000000042080000000000000063",
  "code": 10
 },
 {
  "msg": "(must be invalid: wrong size): SEND with a 9-byte amount",
  "script": "6a04534c500001010453454e4420888888888888888888888888888888888888888888888888888888888888888808000000000000006309000000000000000042080000000000000063",
  "code": 10
 },
 {
  "msg": "(must be invalid: wrong size): SEND with a 0-byte amount",
  "script": "6a04534c500001010453454e442088888888888888888888888888888888888888888888888888888888888888880800000000000000634c00080000000000000063",
  "code": 10
 },
 {
  "msg": "OK: Genesis with decimals=9",
  "script": "6a04534c500001010747454e455349534c004c004c004c0001094c00080000000000000064",
  "code": null
 },
 {
  "msg": "(must be invalid: bad value): Genesis with decimals=10",
  "script": "6a04534c500001010747454e455349534c004c004c004c00010a4c00080000000000000064",
  "code": 11
 },
 {
  "msg": "OK: Genesis with mint_baton_vout=255",
  "script": "6a04534c500001010747454e455349534c004c004c004c00010001ff080000000000000064",
  "code": null
 },
 {
  "msg": "OK: Genesis with mint_baton_vout=95",
  "script": "6a04534c500001010747454e455349534c004c004c004c000100015f080000000000000064",
  "code": null
 },
 {
  "msg": "OK: Genesis with mint_baton_vout=2",
  "script": "6a04534c500001010747454e455349534c004c004c004c0001000102080000000000000064",
  "code": null
 },
 {
  "msg": "(must be invalid: bad value): Genesis with mint_baton_vout=1",
  "script": "6a04534c500001010747454e455349534c004c004c004c0001000101080000000000000064",
  "code": 11
 },
 {
  "msg": "(must be invalid: bad value): Genesis with mint_baton_vout=0",
  "script": "6a04534c500001010747454e455349534c004c004c004c0001000100080000000000000064",
  "code": 11
 },
 {
  "msg": "OK: MINT with mint_baton_vout=255",
  "script": "6a04534c50000101044d494e5420ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff01ff080000000000000064",
  "code": null
 },
 {
  "msg": "OK: MINT with mint_baton_vout=95",
  "script": "6a04534c50000101044d494e5420ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff015f080000000000000064",
  "code": null
 },
 {
  "msg": "OK: MINT with mint_baton_vout=2",
  "script": "6a04534c50000101044d494e5420ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff0102080000000000000064",
  "code": null
 },
 {
  "msg": "(must be invalid: bad value): MINT with mint_baton_vout=1",
  "script": "6a04534c50000101044d494e5420ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff0101080000000000000064",
  "code": 11
 },
 {
  "msg": "(must be invalid: bad value): MINT with mint_baton_vout=0",
  "script": "6a04534c50000101044d494e5420ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff0100080000000000000064",
  "code": 11
 },
 {
  "msg": "(must be invalid: wrong number of params) GENESIS with extra token amount",
  "script": "6a04534c500001010747454e455349534c004c004c004c0001004c00080000000000000064080000000000000064",
  "code": 12
 },
 {
  "msg": "(must be invalid: wrong number of params) MINT with extra token amount",
  "script": "6a04534c50000101044d494e5420ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff4c00080000000000000064080000000000000064",
  "code": 12
 },
 {
  "msg": "OK: SEND with 19 token output amounts",
  "script": "6a04534c500001010453454e44208888888888888888888888888888888888888888888888888888888888888888080000000000000001080000000000000001080000000000000001080000000000000001080000000000000001080000000000000001080000000000000001080000000000000001080000000000000001080000000000000001080000000000000001080000000000000001080000000000000001080000000000000001080000000000000001080000000000000001080000000000000001080000000000000001080000000000000001",
  "code": null
 },
 {
  "msg": "(must be invalid: too many parameters): SEND with 20 token output amounts",
  "script": "6a04534c500001010453454e44208888888888888888888888888888888888888888888888888888888888888888080000000000000001080000000000000001080000000000000001080000000000000001080000000000000001080000000000000001080000000000000001080000000000000001080000000000000001080000000000000001080000000000000001080000000000000001080000000000000001080000000000000001080000000000000001080000000000000001080000000000000001080000000000000001080000000000000001080000000000000001",
  "code": 21
 },
 {
  "msg": "OK: all output amounts 0",
  "script": "6a04534c500001010453454e44208888888888888888888888888888888888888888888888888888888888888888080000000000000000080000000000000000",
  "code": null
 },
 {
  "msg": "OK: three inputs of max value (2**64-1) whose sum overflows a 64-bit int",
  "script": "6a04534c500001010453454e4420888888888888888888888888888888888888888888888888888888888888888808ffffffffffffffff08ffffffffffffffff08ffffffffffffffff",
  "code": null
 },
 {
  "msg": "OK: using opcode PUSHDATA1 for 8-byte push",
  "script": "6a04534c500001010747454e455349534c004c004c004c0001004c004c080000000000000064",
  "code": null
 },
 {
  "msg": "OK: using opcode PUSHDATA2 for empty push",
  "script": "6a04534c500001010747454e455349534c004d00004c004c0001004c00080000000000000064",
  "code": null
 },
 {
  "msg": "OK: using opcode PUSHDATA4 for empty push",
  "script": "6a04534c500001010747454e455349534c004e000000004c004c0001004c00080000000000000064",
  "code": null
 },
 {
  "msg": "OK: ticker is bad utf8 E08080 (validators must not require decodeable strings)",
  "script": "6a04534c500001010747454e4553495303e080804c004c004c0001094c00080000000000000064",
  "code": null
 },
 {
  "msg": "OK: ticker is bad utf8 C0 (validators must not require decodeable strings)",
  "script": "6a04534c500001010747454e4553495301c04c004c004c0001094c00080000000000000064",
  "code": null
 },
 {
  "msg": "OK: name is bad utf8 E08080 (validators must not require decodeable strings)",
  "script": "6a04534c500001010747454e455349534c0003e080804c004c0001094c00080000000000000064",
  "code": null
 },
 {
  "msg": "OK: name is bad utf8 C0 (validators must not require decodeable strings)",
  "script": "6a04534c500001010747454e455349534c0001c04c004c0001094c00080000000000000064",
  "code": null
 },
 {
  "msg": "OK: url is bad utf8 E08080 (validators must not require decodeable strings)",
  "script": "6a04534c500001010747454e455349534c004c0003e080804c0001094c00080000000000000064",
  "code": null
 },
 {
  "msg": "OK: url is bad utf8 C0 (validators must not require decodeable strings)",
  "script": "6a04534c500001010747454e455349534c004c0001c04c0001094c00080000000000000064",
  "code": null
 },
 {
  "msg": "OK: genesis with 300-byte name 'UUUUU...' (op_return over 223 bytes, validators must not refuse this)",
  "script": "6a04534c500001010747454e455349534c004d2c015555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555554c004c0001004c00080000000000000064",
  "code": null
 },
 {
  "msg": "OK: genesis with 300-byte document url 'UUUUU...' (op_return over 223 bytes, validators must not refuse this)",
  "script": "6a04534c500001010747454e455349534c004c004d2c015555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555555554c0001004c00080000000000000064",
  "code": null
 }
]
"""

errorcodes = {
    # no-error maps to None
    # various script format errors
    ("Bad OP_RETURN", "Script error"): 1,
    # disallowed opcodes
    ("Bad OP_RETURN", "Non-push opcode"): 2,
    ("Bad OP_RETURN", "OP_1NEGATE to OP_16 not allowed"): 2,
    ("Bad OP_RETURN", "OP_0 not allowed"): 2,
    # not OP_RETURN script / not SLP
    # (note in some implementations, parsers should never be given such non-SLP scripts in the first place. In such implementations, error code 3 tests may be skipped.)
    ("Bad OP_RETURN", "No OP_RETURN"): 3,
    ("Empty OP_RETURN",): 3,
    ("Not SLP",): 3,
    # 10- field bytesize is wrong
    ("Field has wrong length",): 10,
    ("Ticker too long",): 10,
    ("Token document hash is incorrect length",): 10,
    ("token_id is wrong length",): 10,
    ("Mint vault scripthash is incorrect length",): 10,
    # 11- improper value
    ("Too many decimals",): 11,
    ("Bad transaction type",): 11,
    ("Mint baton cannot be on vout=0 or 1",): 11,
    # 12- missing field / too few fields
    ("Missing output amounts",): 12,
    ("Missing token_type",): 12,
    ("Missing SLP command",): 12,
    ("GENESIS with incorrect number of parameters",): 12,
    ("SEND with too few parameters",): 12,
    ("MINT with incorrect number of parameters",): 12,
    ("MINT with too few parameters",): 12,
    # specific
    ("More than 19 output amounts",): 21,
    # SlpUnsupportedSlpTokenType : 255 below
}


class SLPTests(unittest.TestCase):
    def test_opreturn_parse(self):
        testlist = json.loads(script_tests_json)

        for d in testlist:
            description = d["msg"]
            scripthex = d["script"]
            code = d["code"]
            if scripthex is None:
                continue
            if hasattr(code, "__iter__"):
                expected_codes = tuple(code)
            else:
                expected_codes = (code,)

            with self.subTest(description=description, script=scripthex):
                sco = address.ScriptOutput(bytes.fromhex(scripthex))
                try:
                    slp.ScriptOutput(sco.script)
                except Exception as e:
                    if isinstance(e, slp.InvalidOutputMessage):
                        self.assertIn(
                            errorcodes[e.args],
                            expected_codes,
                            "Invalidity reason %r (code: %d) not in expected reasons %r"
                            % (e.args, errorcodes[e.args], expected_codes),
                        )
                    elif isinstance(e, slp.UnsupportedSlpTokenType):
                        self.assertIn(
                            255,
                            expected_codes,
                            "UnsupportedSlpTokenType exception raised (code 255) but"
                            " not in expected reasons (%r)" % (expected_codes,),
                        )
                    else:
                        raise
                else:
                    # no exception
                    self.assertIn(
                        None,
                        expected_codes,
                        "Script was found valid but should have been invalid, for a"
                        " reason code in %r." % (expected_codes,),
                    )

    def test_opreturn_build(self):
        testlist = json.loads(script_tests_json)

        ctr = 0
        for d in testlist:
            description = d["msg"]
            scripthex = d["script"]
            code = d["code"]
            if code is not None:
                # we are only interested in "None" tests, that is, ones
                # that are expected to parse as valid
                continue
            if scripthex is None:
                continue

            def check_is_equal_message(msg1, msg2):
                seen = {"chunks"}
                for k in msg1.valid_properties:
                    if k.startswith("_") or k in seen:
                        continue
                    v = getattr(msg1, k, None)
                    if v is not None and not callable(v):
                        self.assertEqual(v, getattr(msg2, k, None))
                        seen.add(k)
                for k in msg2.valid_properties:
                    if k.startswith("_") or k in seen:
                        continue
                    v = getattr(msg2, k, None)
                    if v is not None and not callable(v):
                        self.assertEqual(v, getattr(msg1, k, None))
                        seen.add(k)

            with self.subTest(description=description, script=scripthex):
                sco = address.ScriptOutput(bytes.fromhex(scripthex))
                slp_sco = slp.ScriptOutput(sco.script)  # should not raise
                if slp_sco.message.token_type == slp.TOKEN_TYPE_MINT_VAULT:
                    # We have no builder for type 2 (Mint Vault) messages
                    continue
                _type = slp_sco.message.transaction_type
                if _type == "GENESIS":
                    try:
                        outp = slp.Build.GenesisOpReturnOutput_V1(
                            ticker=slp_sco.message.ticker.decode("utf-8"),
                            token_name=slp_sco.message.token_name.decode("utf-8"),
                            token_document_url=slp_sco.message.token_doc_url
                            and slp_sco.message.token_doc_url.decode("utf-8"),
                            token_document_hash_hex=slp_sco.message.token_doc_hash
                            and slp_sco.message.token_doc_hash.decode("utf-8"),
                            decimals=slp_sco.message.decimals,
                            baton_vout=slp_sco.message.mint_baton_vout,
                            initial_token_mint_quantity=slp_sco.message.initial_token_mint_quantity,
                            token_type=slp_sco.message.token_type,
                        )
                    except (UnicodeError, slp.OPReturnTooLarge):
                        # some of the test data doesn't decode to utf8 because it contains 0xff
                        # some of the test data has too-big op_return
                        continue
                    check_is_equal_message(slp_sco.message, outp[1].message)
                elif _type == "MINT":
                    try:
                        outp = slp.Build.MintOpReturnOutput_V1(
                            token_id_hex=slp_sco.message.token_id_hex,
                            baton_vout=slp_sco.message.mint_baton_vout,
                            token_mint_quantity=slp_sco.message.additional_token_quantity,
                            token_type=slp_sco.message.token_type,
                        )
                    except (UnicodeError, slp.OPReturnTooLarge):
                        continue
                    check_is_equal_message(slp_sco.message, outp[1].message)
                elif _type == "SEND":
                    try:
                        outp = slp.Build.SendOpReturnOutput_V1(
                            token_id_hex=slp_sco.message.token_id_hex,
                            output_qty_array=slp_sco.message.token_output[1:],
                            token_type=slp_sco.message.token_type,
                        )
                    except (UnicodeError, slp.OPReturnTooLarge):
                        continue
                    check_is_equal_message(slp_sco.message, outp[1].message)
                elif _type == "COMMIT":
                    continue
                else:
                    raise RuntimeError("Unexpected transation_type")
                ctr += 1


P2PKH = "76a914" + 20 * "aa" + "88ac"
P2PK = "21" + "02" + 32 * "bb" + "ac"


def make_tx_hex(op_return_hex: str, output_scripts: list[str]) -> str:
    """Serialize a dummy transaction with an OP_RETURN output followed by
    outputs with the given scripts."""
    return (
        "02000000"
        # 1 input with a dummy outpoint and empty scriptSig
        + "01"
        + 32 * "33"
        + "00000000"
        + "00"
        + "ffffffff"
        + f"{len(output_scripts) + 1:02x}"
        + 8 * "00"
        + f"{len(op_return_hex) // 2:02x}"
        + op_return_hex
        + "".join(
            "2202000000000000" + f"{len(script) // 2:02x}" + script
            for script in output_scripts
        )
        + "00000000"
    )


LOKAD = "6a04534c5000"
TOKEN_ID = 32 * "88"
QTY_100 = "080000000000000064"
QTY_42 = "08000000000000002a"
GENESIS_V2 = (
    LOKAD
    + "0102"
    + "0747454e45534953"
    + 4 * "4c00"
    + "0100"
    + "14"
    + 20 * "77"
    + QTY_100
)
MINT_V2 = LOKAD + "0102" + "044d494e54" + "20" + TOKEN_ID + QTY_100 + QTY_42
SEND_V2 = LOKAD + "0102" + "0453454e44" + "20" + TOKEN_ID + QTY_100 + QTY_42
SEND_UNKNOWN_TYPE = LOKAD + "0103" + "0453454e44" + "20" + TOKEN_ID + QTY_100


def genesis_v1(baton_hex: str) -> str:
    return (
        LOKAD + "0101" + "0747454e45534953" + 4 * "4c00" + "0100" + baton_hex + QTY_100
    )


def mint_v1(baton_hex: str) -> str:
    return LOKAD + "0101" + "044d494e54" + "20" + TOKEN_ID + baton_hex + QTY_100


SEND_V1_PUSHDATA1_LOKAD = (
    "6a4c04534c5000" + "0101" + "0453454e44" + "20" + TOKEN_ID + QTY_100
)


class SLPWalletDataTests(unittest.TestCase):
    def setUp(self):
        self.wallet = Mock()
        self.wallet.storage = WalletStorage("dummy_path", in_memory_only=True)
        # Make the wallet recognize all outputs as ours.
        self.wallet.is_mine.return_value = True
        self.wallet.diagnostic_name.return_value = "test_wallet"
        self.slp_data = slp.WalletData(self.wallet)

    def add_tx(self, op_return_hex: str, outputs: int | list[str]) -> str:
        """`outputs` is either a list of output scripts, or a number of P2PKH
        outputs."""
        if isinstance(outputs, int):
            outputs = outputs * [P2PKH]
        tx = Transaction(bytes.fromhex(make_tx_hex(op_return_hex, outputs)))
        txid = tx.txid()
        self.slp_data.add_tx(txid, tx)
        return txid

    def test_mint_vault_genesis(self):
        txid = self.add_tx(GENESIS_V2, 2)
        self.assertFalse(self.slp_data.txo_has_token(f"{txid}:0"))
        self.assertEqual(self.slp_data.token_info_for_txo(f"{txid}:1"), (txid, 100))
        self.assertFalse(self.slp_data.txo_has_token(f"{txid}:2"))

    def test_mint_vault_mint(self):
        txid = self.add_tx(MINT_V2, 3)
        self.assertFalse(self.slp_data.txo_has_token(f"{txid}:0"))
        self.assertEqual(self.slp_data.token_info_for_txo(f"{txid}:1"), (TOKEN_ID, 100))
        self.assertEqual(self.slp_data.token_info_for_txo(f"{txid}:2"), (TOKEN_ID, 42))
        self.assertFalse(self.slp_data.txo_has_token(f"{txid}:3"))
        self.assertEqual(self.slp_data.get_batons(TOKEN_ID), [])

    def test_mint_vault_send(self):
        txid = self.add_tx(SEND_V2, 3)
        self.assertEqual(self.slp_data.token_info_for_txo(f"{txid}:1"), (TOKEN_ID, 100))
        self.assertEqual(self.slp_data.token_info_for_txo(f"{txid}:2"), (TOKEN_ID, 42))
        self.assertFalse(self.slp_data.txo_has_token(f"{txid}:3"))

    def test_unknown_token_type(self):
        txid = self.add_tx(SEND_UNKNOWN_TYPE, 3)
        self.assertFalse(self.slp_data.txo_has_token(f"{txid}:0"))
        # All the outputs are assumed to hold tokens
        for n in (1, 2, 3):
            self.assertEqual(
                self.slp_data.token_info_for_txo(f"{txid}:{n}"),
                (slp.UNKNOWN_TOKEN_ID_HEX, 0),
            )
        self.slp_data.rm_tx(txid)
        for n in (1, 2, 3):
            self.assertFalse(self.slp_data.txo_has_token(f"{txid}:{n}"))

    def test_non_minimal_lokad_push(self):
        txid = self.add_tx(SEND_V1_PUSHDATA1_LOKAD, 2)
        self.assertEqual(self.slp_data.token_info_for_txo(f"{txid}:1"), (TOKEN_ID, 100))
        self.assertFalse(self.slp_data.txo_has_token(f"{txid}:2"))

    def test_mint_baton_out_of_range(self):
        # The mint baton output does not exist. This doesn't invalidate the
        # minted tokens.
        txid = self.add_tx(genesis_v1("0105"), 2)
        self.assertEqual(self.slp_data.token_info_for_txo(f"{txid}:1"), (txid, 100))
        self.assertFalse(self.slp_data.txo_has_token(f"{txid}:2"))
        self.assertEqual(self.slp_data.get_batons(txid), [])

        txid = self.add_tx(mint_v1("0109"), 2)
        self.assertEqual(self.slp_data.token_info_for_txo(f"{txid}:1"), (TOKEN_ID, 100))
        self.assertFalse(self.slp_data.txo_has_token(f"{txid}:2"))

        # Out of range mint baton with only the OP_RETURN output
        txid = self.add_tx(genesis_v1("0102"), 0)
        self.assertEqual(self.slp_data.get_batons(txid), [])

    def test_mint_baton_with_non_address_output_1(self):
        # The minted tokens are sent to a non-address output. This doesn't
        # invalidate the mint baton.
        txid = self.add_tx(genesis_v1("0102"), [P2PK, P2PKH])
        self.assertFalse(self.slp_data.txo_has_token(f"{txid}:1"))
        self.assertEqual(self.slp_data.get_batons(txid), [f"{txid}:2"])

        txid = self.add_tx(mint_v1("0102"), [P2PK, P2PKH])
        self.assertFalse(self.slp_data.txo_has_token(f"{txid}:1"))
        self.assertEqual(self.slp_data.get_batons(TOKEN_ID), [f"{txid}:2"])

    def test_not_slp(self):
        txid = self.add_tx("6a04deadbeef", 2)
        self.assertFalse(self.slp_data.txo_has_token(f"{txid}:1"))
        self.assertFalse(self.slp_data.txo_has_token(f"{txid}:2"))

    def test_old_data_version_needs_rebuild(self):
        self.slp_data.save()
        self.assertTrue(self.slp_data.load())
        data = self.wallet.storage.get("slp")
        data["version"] = 0.1
        self.wallet.storage.put("slp", data)
        self.assertFalse(self.slp_data.load())
        self.assertTrue(self.slp_data.need_rebuild)


if __name__ == "__main__":
    unittest.main()
