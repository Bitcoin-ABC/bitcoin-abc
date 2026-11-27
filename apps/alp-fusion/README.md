# alp-fusion

Protocol detail: [SPEC.md](./SPEC.md). Source-count estimates:
[PRIVACY.md](./PRIVACY.md).

## Why ALP needs fusion

ALP balances live on a transparent chain. Anyone can follow token UTXOs from
mint → transfers → current holders. That is useful for auditability and bad for
everyday privacy:

- A merchant who receives an ALP payment can often see where those tokens came
  from (payroll, prior buys, other counterparties).
- Competitors or observers can map holder graphs for a given `tokenId`.
- Cashtab / mobile users have no opt-in way to break that history today.

**Fusion** does not hide that someone holds a token. It makes it hard to prove
which of a round’s outputs belong to which of the round’s inputs — so later
spends are no longer a clean continuation of a known prior history.

## Privacy requirements

Must provide:

1. **Non-custodial rounds** — participants keep keys; the coordinator never
   holds tokens or XEC.
2. **Input ↔ output unlinkability within a round** — for a fused `tokenId`, an
   observer should not be able to map a participant’s inputs to their outputs
   with useful confidence when the anonymity set is large enough.
3. **Amount conservation** — token atoms and XEC fees/dust balance; no
   burns or theft via the protocol path.
4. **Network privacy path** — a realistic plan to stop the coordinator (or a
   network observer) from trivially linking IP ↔ components (CashFusion uses
   Tor + a covert channel; ALP fusion must reach equivalent strength before it
   is presented as production privacy).

## Benefits (if the end state ships)

| Benefit                                     | Why it matters                                                              |
| ------------------------------------------- | --------------------------------------------------------------------------- |
| Breakable token history                     | Holders can spend ALP without handing counterparties a full prior trail     |
| Opt-in, same mental model as XEC CashFusion | Users who already understand “fuse then spend” can apply it to tokens       |
| Wallet-native UX                            | Privacy only helps if Cashtab (and others) can turn it on without a VPS CLI |
| Ecosystem parity                            | XEC already has fusion; ALP is the main token surface without it            |

## Today: Electrum ABC CashFusion (XEC) vs this project (ALP)

|                    | Electrum ABC CashFusion (XEC)                                                | alp-fusion (ALP)                                                                                    |
| ------------------ | ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Asset              | Native XEC only                                                              | One ALP `tokenId` per pool / round                                                                  |
| Status             | Production in Electrum ABC (and some third-party wallets)                    | Library, coordinator, participant CLI, and WebSocket gateway (`env.sample`). No public coordinator. |
| Token UTXOs        | **Excluded** — ALP/SLP coins are frozen out of fusion so they are not burned | **Target** — fuse ALP deliberately with correct `alpSend` coloring                                  |
| Coordinator        | Public fusion servers; long-lived desktop/daemon clients keep pools warm     | Same role expected; public coordinators + continuous clients required                               |
| Covert / Tor       | Separate covert channel over Tor                                             | Covert sockets + SOCKS5 hook in-tree; live Tor still required for CashFusion-class privacy          |
| Crypto sketch      | Blind Schnorr component auth, Pedersen commitments, shuffled multi-party tx  | Same family, extended for token atoms + ALP EMPP `SEND`                                             |
| Wallet UX          | Toggle in Electrum; “spend only fused coins”                                 | End goal: Cashtab toggle (+ other wallets via a shared client)                                      |
| What stays visible | That XEC moved in a large fusion                                             | That a given `tokenId` moved in a fusion; amounts↔addresses obscured inside the round               |

Electrum already gives XEC holders opt-in fusion and
actively _avoids_ touching ALP UTXOs; this project is the missing path that
fuses ALP without burning tokens.

## End state

1. **Public coordinators** with TLS (and covert/Tor-class unlinkability).
2. **Continuous desktop/daemon clients** that keep `(tokenId, atomTier)` pools
   liquid (mobile alone cannot warm pools).
3. **Shared TypeScript client** usable from Node and Cashtab.
4. **Cashtab (and other wallets)** expose fuse / auto-fuse for selected tokens.
5. **Operational norms** close to CashFusion: deep enough pools, randomized
   outputs, multi-round churn, blame/restart for bad rounds.

## Expected benefits of that end state

- ALP holders get the same _class_ of opt-in privacy XEC holders already have.
- Merchants and apps can accept ALP without forcing payers to expose full
  histories by default (payers can fuse first).
- Liquidity from daemons makes short Cashtab sessions useful instead of empty
  pools.
- One reviewed protocol + client library.

## Roadmap

1. **Docs [D20284](https://reviews.bitcoinabc.org/D20284)** — privacy model, Electrum comparison, end state, roadmap, SPEC.
2. **Protocol primitives [D20318](https://reviews.bitcoinabc.org/D20318)** —
   Pedersen over sats + token atoms, blind Schnorr, and component hashing in
   `ecash-lib`, plus alp-fusion session/round constants; unit tests only.
3. **Tx assembly [D20400](https://reviews.bitcoinabc.org/D20400)** — build/validate
   fused ALP `SEND` + fee/dust rules against `ecash-lib` limits
   (`ALP_POLICY_MAX_OUTPUTS`, dust, atom conservation); unsigned single-tx only.
4. **Coordinator + one-shot client [D20430](https://reviews.bitcoinabc.org/D20430)** —
   in-process pool match → collect contributions → shuffle outs →
   `assembleAlpSend`; unit tests. No network, signing, broadcast, or Tor yet
   (those follow).
5. **Continuous client + deploy notes [D20449](https://reviews.bitcoinabc.org/D20449)** —
   `runFuseLoop` / `ContinuousClient` (Electrum-ABC-style rejoin delays) +
   [DEPLOY.md](./DEPLOY.md) ops target.
6. **Control-channel TCP/TLS framing [D20457](https://reviews.bitcoinabc.org/D20457)** —
   CashFusion-shaped framed sockets (`FusionConnection`, `connect` / `listen`).
7. **Control-channel protobuf messages [D20466](https://reviews.bitcoinabc.org/D20466)** —
   CashFusion-shaped `ClientMessage` / `ServerMessage` (+ ALP pool fields)
   encode/decode over `FusionConnection`.
8. **Covert channel + SOCKS5 (Tor hook) [D20506](https://reviews.bitcoinabc.org/D20506)** —
   separate covert sockets (`CovertSubmitter`, slots/spares, `randTrap`
   stagger) and SOCKS5 CONNECT with unique per-connection credentials. No live
   Tor daemon, Chronik, or signing.
9. **Control-channel round RPCs [D20575](https://reviews.bitcoinabc.org/D20575)** —
   hello / join / pool status / FusionBegin / StartRound / PlayerCommit +
   covert component reveal, then unsigned `FusionResult` via `OneShotRound`.
10. **Pedersen + blind-auth verify [D20591](https://reviews.bitcoinabc.org/D20591)** —
    dual Pedersen openings on PlayerCommit (sats → excess fee, atoms → 0)
    and Schnorr-unblinded covert component signatures.
11. **Chronik sync + covert sign + broadcast [D20609](https://reviews.bitcoinabc.org/D20609)** —
    load P2PKH UTXOs from Chronik, sign fused inputs over covert
    (`CovertTransactionSignature`), broadcast via injected Chronik.
12. **Shared client library [D20638](https://reviews.bitcoinabc.org/D20638)** —
    `FusionClient` so wallets inject Chronik / keys / outputs / `runRound`.
    Node TCP is `createNodeFusionClient` in `src/node.ts`.
13. **Coordinator process** — `pnpm start:coordinator` binds control + covert
    from `.env`.
14. **Node participant CLI** — `pnpm start:participant` opens an HD wallet
    from the mnemonic and runs `createNodeFusionClient` until SIGINT. It
    spends from any address holding coins and pays the fused token and XEC
    change to unused change addresses, so its outputs cannot be told apart
    from other players'. One ALP UTXO per round; XEC change pays an equal
    fee share.

- **16. Coordinator WebSocket gateway** — `WSS_PORT` binds `/control` and
  `/covert` with the same frames as TCP. `WSS_CERT` and `WSS_KEY` turn that
  listener into TLS. Node daemons keep the TCP ports.
- **17. FusionClient WebSocket `runRound`** — `createWebSocketRunRound` dials
  `/control` and `/covert` with the platform WebSocket. Wallets pass it as
  `runRound` and do not import `src/node.ts`.
- **21. TLS on coordinator TCP** — `TLS_CERT` and `TLS_KEY` make
  `FusionCoordinator.start()` wrap control and covert with
  `listen({ ssl: true })`. FusionBegin `covertSsl` matches.
- **24. Covert unlinkability** — PlayerCommit stores
  `sha256(salt || component)`. The salt stays with the committer, so a
  covert reveal cannot be mapped back to that commitment.
- **25. Blame / restart** — a covert timeout asks each committed player
  to open `salt || component`. Only a player who opens every commitment
  in time, and whose components all arrived, gets `BlameCleared` and
  rejoins with `JoinPools` once it has fresh coins. Everyone else is
  dropped, including a player who declines to open or misses the
  deadline. Opening is opt-in (`openSaltsOnRestart`): it shows the
  coordinator which components are the player's, and a client cannot
  check that a component really went missing. A wallet keeps one
  `SaltDisclosures` across rounds. It refuses a contribution that reuses
  an opened outpoint or output script, or that overlaps a round still
  running.
  Blame that does not trust the coordinator (CashFusion-style proofs
  encrypted to other players) is still open.
- **26. Session DoS cap** — `MAX_SESSIONS` (default 256) caps live
  control sessions across TCP and WebSocket; a new one gets an error and
  is closed before ClientHello. `MAX_COVERT_CONNECTIONS` (default
  4 × components × `MIN_PLAYERS`) caps live covert sockets. Unmatched
  covert blobs were already capped (`maxEarlyCovert`).
- **27. Equal-amount tiers** — `atomTier` is the exact atom amount of every
  fused output in a pool; leftover atoms go to token change. Before this,
  each fused output carried its input's atoms, so outputs matched inputs by
  amount. The coordinator fails a round with fewer tier outputs than
  players, and clients check the same before signing. Fee shares are per
  player (`fairFeeShare`), so rounds can mix players with and without token
  change. `ATOM_TIERS` restricts the tiers a coordinator offers.

**Aside:** [PRIVACY.md](./PRIVACY.md) concludes that alp-fusion is worth
building. One round of 16 inputs has the same source count as a Monero ring.
Thousands of distinct inputs across rounds reach the Zcash count for a small
common amount. The token supply stays auditable.

### Remaining (Cashtab launch punchlist)

Each item is one Differential. **15 and 18–19** are the lab bar: one
opted-in Cashtab Android user completes a round against a staging
coordinator.
**20, 22, 23 and 28–31** are the open public-launch items. Cashtab HD work is a parallel track
([cashtab/ROADMAP.md](../../cashtab/ROADMAP.md) P0) and blocks 19.

**No coordinator is deployed.** `pnpm start:coordinator` and
`pnpm start:participant` bind or dial locally (`env.sample`). Mocha also
starts `FusionCoordinator` on `127.0.0.1`. There is no hostname to ping.

- **15. Staging deploy** — run the coordinator and participant CLIs on a
  host; publish control/covert/WebSocket URLs; confirm a 2-player lab round.
  See [DEPLOY.md](./DEPLOY.md).
- **18. Cashtab HD wallets** — fresh receive/change per round. Hard blocker;
  several Cashtab diffs ([cashtab/ROADMAP.md](../../cashtab/ROADMAP.md) P0).
- **19. Cashtab wallet adapter** — `buildContribution` + keys + UTXO lock
  from HD Cashtab state; one-shot `fuseOnce` against staging (15).
- **20. Cashtab Fusion UX** — opt-in toggle, token allowlist, fee caps,
  status, fuse-now. Do not ship the toggle before 19.
- **22. Warm-pool daemons** — deploy ≥ `minPlayers` continuous Node clients
  for target `(tokenId, atomTier)`. Cashtab one-shots cannot fill pools.
- **23. Public coordinator** — TLS + WSS, `minPlayers >= 8`, Chronik
  broadcast, URL in Cashtab config. Replaces staging defaults.
- **28. Deploy kit** — Dockerfile, systemd unit, Caddyfile, onion service,
  and daemon setup for a staging coordinator (15).
- **29. Trustless blame** — blame without opening salts to the coordinator
  (CashFusion-style proofs encrypted to other players), and blame for a
  player who stops before signing. Until then, `openSaltsOnRestart` is
  opt-in and a withholder is only identified among players who trust the
  coordinator.
- **30. Tor for wallets** — clients reach the coordinator over Tor (onion
  service) with per-connection circuit isolation for covert sockets.
  **Required for network privacy**, not a post-launch extra: without it the
  coordinator links control and covert connections by IP. Node daemons
  have the SOCKS5 hook today; Cashtab needs embedded Tor
  ([cashtab/ROADMAP.md](../../cashtab/ROADMAP.md)).
- **31. Evict when full** — the caps (26) limit how many slots exist, not
  how long a peer holds them, so a few peers can keep every slot busy. When
  full, evict a random session that is not in the active round, or a random
  covert socket that has not delivered anything this round, instead of
  refusing the newcomer.

Android background sessions (count/duration) follow the first Cashtab
round. See [cashtab/ROADMAP.md](../../cashtab/ROADMAP.md) P4.
