# alp-fusion deploy notes (continuous clients)

CashFusion-class privacy needs **warm pools**. One-shot Cashtab sessions alone
cannot keep `(tokenId, atomTier)` liquid — long-lived desktop/daemon clients
must rejoin after each round (success, idle, or failure).

This document is the ops target for that model.

## What is in-tree today

| Piece                                                          | Status                                                   |
| -------------------------------------------------------------- | -------------------------------------------------------- |
| Pool match + one-shot assemble (`PoolMatcher`, `OneShotRound`) | Landed ([D20430](https://reviews.bitcoinabc.org/D20430)) |
| Continuous loop driver (`runFuseLoop`, `ContinuousClient`)     | Landed ([D20449](https://reviews.bitcoinabc.org/D20449)) |
| Framed TCP/TLS control channel (`FusionConnection`)            | Landed ([D20457](https://reviews.bitcoinabc.org/D20457)) |
| Control-channel protobuf (`ClientMessage` / `ServerMessage`)   | Landed ([D20466](https://reviews.bitcoinabc.org/D20466)) |
| Covert sockets + SOCKS5 (`CovertSubmitter`)                    | Landed ([D20506](https://reviews.bitcoinabc.org/D20506)) |
| Coordinator + client round RPCs over the wire                  | Landed ([D20575](https://reviews.bitcoinabc.org/D20575)) |
| Pedersen + blind-auth verify                                   | Landed ([D20591](https://reviews.bitcoinabc.org/D20591)) |
| Chronik sync + covert sign + broadcast                         | Landed ([D20609](https://reviews.bitcoinabc.org/D20609)) |
| Shared `FusionClient` (inject Chronik / keys / `runRound`)     | Landed ([D20638](https://reviews.bitcoinabc.org/D20638)) |
| Coordinator process (`pnpm start:coordinator`)                 | Landed — config from `.env` / `env.sample`               |
| Node participant CLI (`pnpm start:participant`)                | Landed                                                   |
| WebSocket gateway (`WSS_PORT`, `/control` and `/covert`)       | Landed — same frames as TCP; TLS via cert and key        |
| FusionClient WebSocket `runRound` (`createWebSocketRunRound`)  | Landed — dials `/control` and `/covert`                  |
| TCP TLS on control and covert (`TLS_CERT` / `TLS_KEY`)         | Landed — `start()` uses `listen({ ssl: true })`          |
| Public or staging coordinator                                  | **None deployed**                                        |
| Blame / restart                                                | Landed — opt-in salt opening drops a missing player      |
| Session DoS cap                                                | Not yet — punchlist 26                                   |

Unit verification:

```bash
cd apps/alp-fusion && pnpm test
```

## Target topology

Minimum live smoke fleet for `DEFAULT_MIN_PLAYERS = 8` is large; for early
correctness labs a lower `minPlayers` override is fine. Conceptually:

| Role                    | Count          | Role of process                                            |
| ----------------------- | -------------- | ---------------------------------------------------------- |
| Coordinator             | 1              | Match pools, run rounds, broadcast fused tx (no user keys) |
| Continuous participants | ≥ `minPlayers` | Unique mnemonic each; rejoin until stopped                 |

```
                 ┌──────────────────┐
                 │   Coordinator    │
                 │   :8788 TCP/TLS  │
                 └────────┬─────────┘
        ┌─────────────────┼─────────────────┐
   Client 1 …        Client N (continuous)   …
   (mnemonic A)      (rejoin after each round)
```

Each continuous client should:

1. Sync wallet (Chronik) and select fuseable ALP UTXOs + XEC fuel.
2. Register for every `(tokenId, atomTier)` it can fund (or a pinned tier).
3. Run one round attempt (`runOnce`).
4. Delay per `FUSE_LOOP` (`success` / `failure` / `idle`), then rejoin — until
   operator stop (SIGINT).

Default delays (Electrum-ABC-shaped):

| Outcome  | Pause |
| -------- | ----- |
| `fused`  | 5s    |
| `failed` | 15s   |
| `idle`   | 30s   |

## Deployed servers

**None.** No public or staging hostname is published. Local bind
(build, then run compiled `dist`; config from `.env`):

```bash
cd apps/alp-fusion
cp env.sample .env   # edit CHRONIK_URLS (and lab HOST / COVERT_DOMAIN / MIN_PLAYERS)
pnpm build
pnpm start:coordinator
```

`pnpm dev:coordinator` uses `tsx` for source without a rebuild (still reads
`.env`). Defaults: bind `127.0.0.1:8788` (control) / `:8789` (covert),
advertise the bind host, `minPlayers=8`. Lab (all interfaces): set
`HOST=0.0.0.0`, `COVERT_DOMAIN=<reachable-host>`, `MIN_PLAYERS=2`.
`COVERT_DOMAIN` is required for wildcard bind so FusionBegin does not tell
peers to dial `0.0.0.0`. Mocha still starts `FusionCoordinator` on
`127.0.0.1` in unit tests.

Staging deploy (15):

1. One host: coordinator with `HOST=0.0.0.0`, control `:8788` / covert
   `:8789`, and `COVERT_DOMAIN` set to a hostname/IP clients can reach.
   Lab: `MIN_PLAYERS=2`. Chronik URL(s) in `CHRONIK_URLS`. Optional:
   `WSS_PORT=8790` plus `WSS_CERT` / `WSS_KEY` so browsers can dial
   `/control` and `/covert`.
2. N Node participant CLIs, each with a **unique** mnemonic, same
   `tokenId`, overlapping atom tiers, and enough XEC for fees/dust.
3. Participants in **loop / continuous** mode so pools refill.
4. Confirm: two lab wallets complete a round; txid visible on Chronik.
5. Publish the TCP ports and, when `WSS_PORT` is set, the WebSocket URL
   (`createWebSocketRunRound`). Cashtab still needs the wallet adapter (19)
   before it dials that URL. WebSocket rounds are correctness-only: the
   platform socket has no SOCKS5 or Tor hook, so the coordinator sees one
   client IP on `/control` and `/covert` until a covert path hides it.

Public launch (23) additionally requires TCP TLS (`TLS_CERT` /
`TLS_KEY`), TLS on the WebSocket gateway, `minPlayers >= 8`, and warm-pool
daemons (22) for each advertised `(tokenId, atomTier)`.

Wallets and daemons call `FusionClient` (one-shot `fuseOnce` or continuous
`run` / `stop`) once the CLIs exist. Expect roughly:

1. **One coordinator** bound on `0.0.0.0:8788` (TLS before public).
2. **N participant hosts**, each with a **unique** mnemonic, same target
   `tokenId`, overlapping atom tiers, and enough XEC for fees/dust.
3. Participants run in **loop / continuous** mode (not one-shot exit) so pools
   refill after each fusion.
4. Outbound HTTPS to Chronik from every participant (and from the coordinator
   for broadcast).

## Privacy / ops reminders

- Prefer `DEFAULT_MIN_PLAYERS >= 8` on public coordinators; 2-player rounds
  deanonymize the counterparty.
- `tokenId` remains public in every ALP `SEND`.
- Covert/Tor is required before claiming CashFusion-class network privacy —
  plain TCP control channels are correctness-only. `CovertSubmitter` +
  SOCKS5 are the hook; participants point `socks5` at a Tor SOCKS port
  (typically `127.0.0.1:9050`) when they dial a public coordinator. That
  hook is Node TCP only. `createWebSocketRunRound` cannot set it, so it
  does not cover browser rounds. The coordinator side still needs an
  inbound Tor path (onion service).
- Covert reveals are unlinkable to the committer: `saltedComponentHash` is
  `sha256(salt || component)` and the salt is not sent. The coordinator
  counts components and checks blind signatures. It does not match a reveal
  to a player's commitment. After a covert timeout, a player that set
  `openSaltsOnRestart` opens its salts; a component that never arrived
  blames that player. Opening trusts the coordinator with that player's
  components for the failed attempt, so it is off by default and a
  restart then just fails the attempt. A retry, and every later round
  that shares the wallet's `SaltDisclosures`, uses coins and output
  scripts that were never opened.
