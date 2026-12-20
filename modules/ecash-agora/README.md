# ecash-agora: Non-interactive XEC -> token swaps using Script

The Chronik indexer plugin is [`agora.py`](agora.py). How a node loads it is in [Chronik plugin (`agora.py`)](#chronik-plugin-agorapy).

## What's an "Agora"?

The agora (ἀγορά) was a central public space in ancient Greek city-states, and means "market" in modern Greek. The eCash Agora is similar in that sense, it's a protocol on eCash that allows anyone to offer their tokens in exchange for XEC.

## Is Agora a DEX?

Agora is a NEX, a "non-custodial exchange"; in contrast to e.g. Uniswap or other DEXes that are common on ETH, Agora doesn't pool any funds, but everyone offering tokens has them in their own independently controlled UTXOs.

You don't send your tokens to a central smart contract, you keep them in your wallet but expose them for others to take if they meet certain criteria.

In that sense, "exchange" might even be a misnomer, as there's no special server or platform required, it's using the P2P network directly, and trades are accepted on and broadcast from the user's own wallets.

## How can it be used?

eCash Agora allows users to lock their SLP/ALP tokens in a special UTXO, which behaves similar to to a "virtual vending machine", where other's can "insert" XEC and get tokens out.

For example, Alice can lock 1000 GRUMPY into an output with a Agora P2SH Script, and in the rules of the Script it requires others to send 20000 XEC to an output with an address controlled by Alice.

So, if Bob has 20000 XEC, he can send the 1000 GRUMPY to his own address by spending Alice's output with a transaction that sends the 20000 XEC to Alice. And the Agora Script enforces that this is handled correctly.

## Why does it work?

We can use Bitcoin's Script language to put spending conditions on a UTXO, for example a normal P2PKH requires us to provide a matching public key + signature, like this:

`OP_DUP OP_HASH160 <public key hash> OP_EQUALVERIFY OP_CHECKSIG`

These Scripts are little programs that a spender has to make happy (i.e. make them result in producing a "true" result) in order to spend them.

eCash has the ability to put conditions on a transaction spending a UTXO for a while already, you can read about them [here](https://read.cash/@pein/bch-covenants-with-spedn-4a980ed3).

**We can use this to constrain that an output can only be spent if it sends some XEC to a specific address, which is essentially all that Agora does**

At the end, it's an `OP_EQUALVERIFY` operation that will fail if someone tries to get the tokens without sending the required tokens to the required address.

## How does it work?

### Transaction

A transaction will look roughly like this, if Bob accepts all available tokens:
| Inputs | Outputs |
|--------|---------|
| Value: dust<br> Token: 1000 GRUMPY<br> Script: Alice's Agora P2SH | Value: 0<br> Script: SLP OP_RETURN |
| Value: 20000 XEC + fee<br> Script: Bob's P2PKH Script | Value: 20000 XEC<br> Script: Alice's P2PKH Script |
| | Value: dust<br> Token: 1000 GRUMPY<br> Script: Bob's P2PKH Script |

You can see that after the transaction, Alice has 20000 XEC and Bob has 1000 Grumpy.

The Agora P2SH script will ensure that the transaction has the shape as described above.

## Usage

You can create a "one shot" offer (one that offers all or nothing) using `AgoraOneshot`, here to sell an SLP NFT:

```ts
const enforcedOutputs: TxOutput[] = [
    { sats: 0n, script: slpSend(tokenId, SLP_NFT1_CHILD, [0n, 1n]) },
    { sats: 80000n, script: sellerP2pkh },
];
const agoraOneshot = new AgoraOneshot({
    enforcedOutputs,
    cancelPk: sellerPk,
});
const agoraScript = agoraOneshot.script();
const agoraP2sh = Script.p2sh(shaRmd160(agoraScript.bytecode));
```

A buyer can then accept this using `AgoraOneshotSignatory`:

```ts
const txBuilder = new TxBuilder({
    version: 2,
    inputs: [
        {
            input: {
                prevOut: {
                    txid: offerTxid,
                    outIdx: 1,
                },
                signData: {
                    sats: 546n,
                    redeemScript: agoraScript,
                },
            },
            signatory: AgoraOneshotSignatory(
                buyerSk,
                buyerPk,
                enforcedOutputs.length,
            ),
        },
        {
            input: {
                prevOut: {
                    txid: buyerSatsTxid,
                    outIdx: 0,
                },
                signData: {
                    sats: 90000n,
                    outputScript: buyerP2pkh,
                },
            },
            signatory: P2PKHSignatory(buyerSk, buyerPk, ALL_BIP143),
        },
    ],
    outputs: [
        {
            sats: 0n,
            script: slpSend(tokenId, SLP_NFT1_CHILD, [0n, 1n]),
        },
        { sats: 80000n, script: sellerP2pkh },
        { sats: 546n, script: buyerP2pkh },
    ],
});
const acceptTx = txBuilder.sign();
await chronik.broadcastTx(acceptTx.ser());
```

## Chronik plugin (`agora.py`)

`agora.py` indexes Agora offers for a node built with `BUILD_CHRONIK_PLUGINS=ON`. Chronik loads `<datadir>/plugins/agora.py` at startup when `plugins.toml` enables the `agora` module (`plugin.agora = {}` on mainnet). The default datadir is `~/.bitcoin`. In the Chronik plugins Docker image the datadir is the `BITCOIN_DATA` volume (`/data`).

`AgoraPlugin.version` is `0.1.0`. Chronik requires that string to match the version already stored in its database.

### Upgrading an existing node

Replace `<datadir>/plugins/agora.py` with this `agora.py` and restart `bitcoind`. Leave `plugins.toml` and the Chronik database in place. Do not change `AgoraPlugin.version`. A different version makes Chronik refuse to start until `-chronikreindex`.

The plugins Docker image does not refresh an existing copy. `contrib/docker/chronik-plugins/copy_plugin_files.sh` copies `agora.py` only when `<datadir>/plugins/` is missing, so a new image leaves the old file on the volume. Copy the image's `/bitcoin-abc/modules/ecash-agora/agora.py` over `<datadir>/plugins/agora.py` and restart the container.

After restart, `debug.log` includes `Loaded plugin agora.AgoraPlugin (version 0.1.0)`.

Replacing `agora.py` without changing `AgoraPlugin.version` applies the new plugin only to newly indexed mempool and block transactions. Existing plugin UTXOs already stored in Chronik's RocksDB stay indexed until they are spent unless you run `-chronikreindex`.

## Marketplace gotchas

The plugin groups an offer so it can be looked up. A marketplace still has to apply the checks below. They are properties of offers you can receive, including offers this library would not create.

### The UTXO token is the offered token

Honest ALP listings are one EMPP transaction. The plugin files those under the token on the offer output. SLP partials and SLP NFT one-shots use an ad input. An SLP transaction has one token section, so that section is the offered token.

The ad parser also accepts a hand-built transaction: an ad-style first input, plus more than one ALP token section. It files that offer under the first token section. That section can be a zero-amount send of a different token than the one on the offer output. The covenant still pays the token on the output.

A marketplace that asked for token X has to drop any returned offer whose `offer.token.tokenId` is not X, before it sorts or selects a buy. `Agora.activeOffersByTokenId` and Cashtab `prepareBuyableOffers` do this. A pubkey query or an NFT group query is not a token-id query. A maker allowlist does not identify the offered token.

The plugin's grouping is intentionally unchanged. Existing Chronik databases do not need an Agora reindex for this check.

### Partial parameters can make price math throw

A partial can be indexed when its covenant script builds, and still be unusable as a priced offer.

`Agora` skips these while parsing a group, before price math runs: a zero atom amount, a zero minimum, a mint baton, a truncation count outside the range the script evaluates, a scaled value above the signed script-integer maximum (`2^63 - 1`), and a redeem script longer than 520 bytes. A mint baton is dropped here. The price helpers never see that flag.

`minAcceptedAtoms()` and `askedSats()` throw when a scale factor or sats-per-token divisor is below 1 (a zero divisor is `RangeError: Division by zero`). If the caller is pricing a whole group, that one offer blanks the book. Skip it and keep the others. Cashtab `prepareBuyableOffers` also skips an offer whose price math throws.

The plugin still indexes these outputs. This is a reader-side check, not a change to Agora groups.

### Upper-half atom amounts need an extra truncation

`OP_NUM2BIN` treats the high bit of its output width as a sign bit. `approximateParams` truncates a new partial until the amount fits in that positive range, including the upper half of the ALP and SLP atom ranges. A listing created before that truncation can still be indexed, and accepting it fails in the covenant. Skip that buy and keep the rest of the book.

## Development

### Running the integration tests locally

1. Build the node software from source with chronik and plugins enabled

```
mkdir build/
cd build/
cmake -GNinja .. -DBUILD_CHRONIK=ON -DBUILD_CHRONIK_PLUGINS=ON
ninja
```

2. You may need to [adjust](https://stackoverflow.com/questions/72409563/unsupported-hash-type-ripemd160-with-hashlib-in-python/72508879#72508879) your `openssl` settings

3. Specify the location of your built chronik-with-plugins node with the `BUILD_DIR` env variable, e.g.

Running from `bitcoin-abc/modules/ecash-agora` if your build dir is `bitcoin-abc/build/`:

`BUILD_DIR="${PWD}/../../build" npm run integration-tests`

## Changelog

- 0.1.0 - MVP [D16087](https://reviews.bitcoinabc.org/D16087) [D16111](https://reviews.bitcoinabc.org/D16111)
- 0.1.1 - Upgrading dependencies [D16374](https://reviews.bitcoinabc.org/D16374)

### 0.2.0

- Add agora.py plugin [D16544](https://reviews.bitcoinabc.org/D16544)
- Plugin support [D16745](https://reviews.bitcoinabc.org/D16745)|[D16753](https://reviews.bitcoinabc.org/D16753)|[D16754](https://reviews.bitcoinabc.org/D16754)|[D16755](https://reviews.bitcoinabc.org/D16755)
- Improve test framework [D16741](https://reviews.bitcoinabc.org/D16741)
- Websocket subscriptions [D16845](https://reviews.bitcoinabc.org/D16845)
- Build script for partial SLP offers [D16743](https://reviews.bitcoinabc.org/D16743)
- Approximation logic for partial offers [D16735](https://reviews.bitcoinabc.org/D16735)
- Add `historicOffers` function to `Agora` [D16819](https://reviews.bitcoinabc.org/D16819)
- Patch burned tokens issue in agora partial scripts [D16821](https://reviews.bitcoinabc.org/D16821)
- Export partial modules [D16820](https://reviews.bitcoinabc.org/D16820)
- Syntax linting [D16919](https://reviews.bitcoinabc.org/D16919)|[D16928](https://reviews.bitcoinabc.org/D16928)
- README patch for local integration testing [D16952](https://reviews.bitcoinabc.org/D16952)
- Patch minAcceptedTokens() to return true minimum (prepared value) [D16920](https://reviews.bitcoinabc.org/D16920)
- Add validation to acceptTx method of AgoraPartial to prevent creation of unspendable offers [D16944](https://reviews.bitcoinabc.org/D16944)
- Export `scriptOps` helper function [D16972](https://reviews.bitcoinabc.org/D16972)
- Improve approximation for USD-esque tokens [D16995](https://reviews.bitcoinabc.org/D16995)
- Update tsconfig to support use in nodejs [D17019](https://reviews.bitcoinabc.org/D17019)
- Monorepo linting [D17072](https://reviews.bitcoinabc.org/D17072)
- CI publishing [D17243](https://reviews.bitcoinabc.org/D17243)

### 0.3.0

- Add `TakenInfo` in `historicOffers` method to support parsing historic Agora offers [D17422](https://reviews.bitcoinabc.org/D17422)

### 0.3.1

- Do not allow creation of unacceptable agora partials [D17517](https://reviews.bitcoinabc.org/D17517)

### 0.3.2

- Improve offer checks in `historicOffers` [D17630](https://reviews.bitcoinabc.org/D17630)

### 0.4.0

- Add `getAgoraPartialAcceptFuelInputs` and `getAgoraCancelFuelInputs` [D17637](https://reviews.bitcoinabc.org/D17637)

### 1.0.0

- Remove unneeded `ecc` param from various functions [D17640](https://reviews.bitcoinabc.org/D17640)

### 1.0.1

- Do not validate for unspendable offer creation when we calculate fee in `acceptFeeSats()` [D17648](https://reviews.bitcoinabc.org/D17648)

### 2.0.0

- Improve types and shapes in line with chronik proto updates [D17650](https://reviews.bitcoinabc.org/D17650)
- Introduce 'atoms' as term for base unit of tokens. Implement in lib. The term "token" is ambiguous as it is not clear that we are talking about base tokens.

### 2.0.1

- Ensure special case of agora partial offers where `minAcceptedAtoms` should equal `offeredAtoms` will work out this way [D17776](https://reviews.bitcoinabc.org/D17776)

### 2.1.0

- Add support for "UNKNOWN" token protocol type in chronik-client [D18155](https://reviews.bitcoinabc.org/D18155)

### 2.2.0

- Add `src/actions.ts` to support preparing payment Actions for `ecash-wallet`, and add `actions.test.ts` to show implementation [D18673](https://reviews.bitcoinabc.org/D18673)

### 2.3.0

- Expose precision param to allow app creation of 64-bit int offers [D18829](https://reviews.bitcoinabc.org/D18829)

### 2.4.0

- Add new `take` method to `AgoraOffer` that will automatically build and broadcast an agora acceptTx given a `Wallet` from `ecash-wallet` [D18833](https://reviews.bitcoinabc.org/D18833)

### 2.5.0

- Add new `cancel` method to `AgoraOffer` that will automatically build and broadcast an agora cancelTx given a `Wallet` from `ecash-wallet` [D18842](https://reviews.bitcoinabc.org/D18842)

### 2.5.1

- Improve flaky behavior by better organizing sats for the test taker wallet [D18846](https://reviews.bitcoinabc.org/D18846)

### 2.5.2

- Enforce `take()` method accepting agora offer at calling wallet param [D18846](https://reviews.bitcoinabc.org/D18846)

### 2.6.0

- Add new `relist` method to `AgoraOffer` that will automatically build and broadcast an agora tx that cancels an existing offer and relists the same token at new terms (updated price, quantity, and/or other params) [D18847](https://reviews.bitcoinabc.org/D18847)

### 2.6.1

- `ecash-wallet` is now a dependency and not a dev dependency, and must be specified as such for apps that use `ecash-agora` to avoid missing dep errors. [D18852](https://reviews.bitcoinabc.org/D18852)

### 2.6.2

- Patch deployment to make sure we actually get our dependencies installed [D18854](https://reviews.bitcoinabc.org/D18854)

### 2.6.3

- Another deployment patch; make sure we pin our versions to latest instead of using "latest" [D18857](https://reviews.bitcoinabc.org/D18857)

### 2.6.4

- Publish to reflect updated `ecash-wallet` and `ecash-lib` deps [D18921](https://reviews.bitcoinabc.org/D18921)

### 2.6.5

- Publish to catch updated `ecash-wallet` dep [D18925](https://reviews.bitcoinabc.org/D18925)

### 2.6.6

- Publish to catch updated `chronik-client` dep [D18976](https://reviews.bitcoinabc.org/D18976)

### 2.6.7

- Publish to catch updated `chronik-client` and `ecash-wallet` deps [D18995](https://reviews.bitcoinabc.org/D18995)

### 2.6.8

- Publish to catch updated `chronik-client` and `ecash-wallet` deps [D19052](https://reviews.bitcoinabc.org/D19052)

### 2.6.9

- Publish to catch updated `chronik-client` and `ecash-wallet` deps [D19140](https://reviews.bitcoinabc.org/D19140)

### 2.6.10

- Upgrade types for agora fuel utxo functions to support new `WalletUtxo` type in `ecash-wallet` [D19271](https://reviews.bitcoinabc.org/D19271)

### 2.6.11

- Publish to catch updated `ecash-wallet` dep [D19357](https://reviews.bitcoinabc.org/D19357)

### 2.6.12

- Publish to catch updated `ecash-wallet` dep [D19372](https://reviews.bitcoinabc.org/D19372)

### 2.6.13

- Publish to catch updated `ecash-wallet` dep [D19381](https://reviews.bitcoinabc.org/D19381)

### 2.6.14

- Publish to catch updated `ecash-wallet` 3.9.0 dep [D19406](https://reviews.bitcoinabc.org/D19406)

### 2.6.15

- Publish to catch updated `ecash-lib` and `ecash-wallet` after support for arbitrary prefixes [D19451](https://reviews.bitcoinabc.org/D19451)

### 2.6.16

- Publish to catch updated `ecash-wallet` breaking change `4.0.0` [D19476](https://reviews.bitcoinabc.org/D19476)

### 2.7.0 [D19491](https://reviews.bitcoinabc.org/D19491)

- Add a `list()` method to `AgoraOneShot` for building and broadcasting SLP NFT listings with an `ecash-wallet` `Wallet`
- Add a `list()` method to `AgoraPartial` for building and broadcasting SLP and ALP listings with an `ecash-wallet` `Wallet`

### 3.0.0 [D19497](https://reviews.bitcoinabc.org/D19497)

**BREAKING CHANGE**

- Default to 64-bit ints for all created offers

### 3.0.1 [D19556](https://reviews.bitcoinabc.org/D19556)

- Publish to catch updated `ecash-wallet`

### 3.0.2 [D19600](https://reviews.bitcoinabc.org/D19600)

- Upgrade to `ecash-wallet` 4.1.0 and `ecash-lib` 4.8.0

### 3.0.3 [D19613](https://reviews.bitcoinabc.org/D19613)

- Upgrade to `ecash-wallet` 4.2.0

### 3.0.4 [D19626](https://reviews.bitcoinabc.org/D19626)

- Leave token utxo selection and change calculation to `ecash-wallet`

### 4.0.0 [D19628](https://reviews.bitcoinabc.org/D19628)

**BREAKING CHANGE**

- Upgrade to `ecash-wallet` 5.0.0, which requires chronik >= 0.32.10

### 4.0.1 [D19777](https://reviews.bitcoinabc.org/D19777)

- Upgrade to `ecash-wallet` 5.2.0

### 4.0.2 [D19800](https://reviews.bitcoinabc.org/D19800)

- Upgrade to `ecash-wallet` 5.3.0

### 4.1.0 [D19953](https://reviews.bitcoinabc.org/D19953)

- Add utxo auto-update for agora ecash-wallet methods

### 4.2.0

- Add optional `finalizationTimeoutSecs` to `AgoraOffer.take()`, `cancel()`, and `relist()`, and to `AgoraPartial.list()` and `AgoraOneshot.list()`, forwarding to ecash-wallet `BuiltAction.broadcast()` / Chronik `broadcastAndFinalizeTx(s)` [D20025](https://reviews.bitcoinabc.org/D20025)

### 4.2.1 [D20201](https://reviews.bitcoinabc.org/D20201)

- Upgrade to `ecash-lib` 4.13.0 for Next.js-friendly WASM loading (embedded base64 on Node.js as well as the browser)

### 4.2.2 [D20222](https://reviews.bitcoinabc.org/D20222)

- Upgrade to `ecash-wallet` 5.6.0

### 4.2.3 [D20231](https://reviews.bitcoinabc.org/D20231)

- Upgrade to `ecash-wallet` 5.7.0

### 4.2.4 [D20233](https://reviews.bitcoinabc.org/D20233)

- Upgrade to `ecash-wallet` 6.0.0

### 4.2.5 [D20321](https://reviews.bitcoinabc.org/D20321)

- Refuse ONESHOT offers whose enforced outputs would not assign the offered token to the first taker-appended output (NFT redirection)

### 4.2.6 [D20535](https://reviews.bitcoinabc.org/D20535)

- Skip unreadable covenants when reading offer groups so one unparseable utxo does not reject the whole active book or historicOffers page

### 4.2.7 [D20538](https://reviews.bitcoinabc.org/D20538)

- Patch bump to catch the latest `chronik-client`

### 4.2.8 [D20561](https://reviews.bitcoinabc.org/D20561)

- Upgrade to `ecash-lib` 4.14.0 and `ecash-wallet` 6.2.0

### 4.2.9 [D20579](https://reviews.bitcoinabc.org/D20579)

- Guard `historicOffers` against short TAKEN ONESHOT txs (only enforced outputs) and identify partial-accept leftover offers by their Agora plugin instead of a P2PKH script prefix
- Patch-bump `ecash-wallet` to 6.2.1 so it publishes with the latest `ecash-lib`

### 4.2.10 [D20768](https://reviews.bitcoinabc.org/D20768)

- Patch bump to catch the latest `ecash-lib` and `ecash-wallet`

### 4.2.11 [D20775](https://reviews.bitcoinabc.org/D20775)

- Patch bump to catch the latest `chronik-client` and `ecash-wallet`

### 4.2.12 [D20822](https://reviews.bitcoinabc.org/D20822)

- Patch bump to catch the latest `chronik-client`, `ecash-lib`, and `ecash-wallet`

### 4.2.13 [D20878](https://reviews.bitcoinabc.org/D20878)

- Patch bump to catch the latest `chronik-client`, `ecash-lib`, and `ecash-wallet`

### 4.2.14 [D20906](https://reviews.bitcoinabc.org/D20906)

- Patch bump to catch the latest `chronik-client`, `ecash-lib`, and `ecash-wallet`

### 4.2.15 [D21270](https://reviews.bitcoinabc.org/D21270)

- Truncate new partial offers until `OP_NUM2BIN` can encode the atom amount as a positive script integer, including the upper half of the ALP and SLP ranges [D21267](https://reviews.bitcoinabc.org/D21267)
- Skip a partial whose price math cannot run, including a zero minimum, a zero divisor, a mint baton, a bad truncation count, a scaled value above `2^63 - 1`, and a redeem script longer than 520 bytes [D21268](https://reviews.bitcoinabc.org/D21268)
- Drop an offer whose UTXO token is not the token a token-id query asked for [D21270](https://reviews.bitcoinabc.org/D21270)

### 4.2.16 [D21209](https://reviews.bitcoinabc.org/D21209)

- Patch bump to catch the latest `ecash-lib` and `ecash-wallet`

### 4.2.17 [D21269](https://reviews.bitcoinabc.org/D21269)

- Patch bump to catch the latest `ecash-wallet`

### 4.2.18 [D21340](https://reviews.bitcoinabc.org/D21340)

- Patch bump to catch the latest `ecash-lib` and `ecash-wallet`

### 5.0.0 [D21422](https://reviews.bitcoinabc.org/D21422)

- Enforce 64-byte Schnorr covenant signatures (`OP_SIZE 64 OP_EQUALVERIFY`) in `AgoraPartial`, `AgoraOneshot`, and `agora.py`
- Breaking covenant script change: new offers use a new P2SH script hash and require the updated `agora.py` on Chronik nodes; retains cancel-only fallback for pre-5.0 offers so makers can cancel existing listings after upgrading (accepting or creating legacy offers is not permitted)

### 5.0.1 [D21425](https://reviews.bitcoinabc.org/D21425)

- Patch bump to catch the latest `chronik-client` and `ecash-wallet`
