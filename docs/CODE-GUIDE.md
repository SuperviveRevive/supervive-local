# Code guide — what does what

A map of the code for people who want to change it. Read [ARCHITECTURE.md](ARCHITECTURE.md) first for the
big picture (backend + proxy + match server); this guide goes one level deeper, file by file, and explains
the parts of the match server that are hard to work out from the code alone.

- [1. Ten-minute tour](#1-ten-minute-tour)
- [2. The backend (`server/`)](#2-the-backend-server)
- [3. The client side (`client/`)](#3-the-client-side-client)
- [4. The match server (`match/`)](#4-the-match-server-match)
- [5. How the match server talks to the game](#5-how-the-match-server-talks-to-the-game)
- [6. A match, start to finish](#6-a-match-start-to-finish)
- [7. Combat: abilities, projectiles, damage, kills](#7-combat-abilities-projectiles-damage-kills)
- [8. Visibility and brush](#8-visibility-and-brush)
- [9. Channels and NetGUIDs](#9-channels-and-netguids)
- [10. Recipes](#10-recipes)
- [11. Testing](#11-testing)
- [12. Debugging a real client](#12-debugging-a-real-client)
- [13. Traps that cost us days](#13-traps-that-cost-us-days)

---

## 1. Ten-minute tour

```
bun run setup     tools/setup.ts      reads YOUR install -> local-data/ (catalog, version check)
bun start         server/main.ts      backend: login, IAM, lobby + messenger WebSockets, parties, queues, matches
bun run proxy     client/proxy.mjs    TLS redirect so the unmodified game talks to the backend
bun run match     match/run.ts        match server: the UE5 network protocol on UDP 7777
bun run check     tools/test/run-all.ts   every gate (no game needed)
```

Everything is TypeScript on Bun with **no runtime dependencies**. There is no build step: `bun file.ts` runs it.

The rule of thumb for where a change belongs:

| You want to change… | Look in |
|---|---|
| a lobby/menu call the game makes over HTTPS or WebSocket | `server/lib/services.ts`, `play.ts`, `lobby.ts`, `messenger.ts` |
| how a match is formed, filled with bots, handed out | `server/lib/play.ts` |
| what happens *inside* a match (rules, bots, damage, storm) | `match/match.ts` (the simulation, no networking) |
| what the game *sees* inside a match (actors, properties, RPCs) | `match/server.ts` + the module for that feature |
| a wire encoding (bits on the network) | `match/protocol.ts`, `bits.ts`, `gas.ts`, the feature module |

---

## 2. The backend (`server/`)

| File | What it does |
|---|---|
| `main.ts` | Bun HTTP + WebSocket server. Address gate (loopback only, private ranges with `REVIVE_LAN=1`), route table. |
| `lib/config.ts` | `.env` settings, `DATA_DIR` (`REVIVE_DATA_DIR`, default `local-data/`). |
| `lib/http.ts` | JSON helpers; `pick()` accepts PascalCase **and** camelCase bodies (the 2.0.4 client mixes both). |
| `lib/accounts.ts` | Local profiles (name + key hash), one-time launcher codes, token issue. |
| `lib/jwt.ts` | RS256 key generated per install, sign/verify, JWKS. |
| `lib/services.ts` | IAM grants, user lookups, client config, content manifest, inventory, personalisation, the "empty but valid" answers for services we do not implement, and the **unknown-call log** (`local-data/logs/unknown.jsonl`). |
| `lib/play.ts` | Parties, invites, queues, bot fill, Hero Select, the match lifecycle and the registry of match servers (`/api/ds/*`). |
| `lib/lobby.ts` | Lobby WebSocket (`key: value` frames): friends, presence. |
| `lib/messenger.ts` | Messenger WebSocket: `hb` keepalive, `{Resource, Version, Payload}` pushes. |
| `lib/catalog.ts`, `lib/players.ts` | The catalog generated from your install + editable queues; loadouts; "everything owned". |
| `lib/store.ts` | JSON persistence under `local-data/`. |
| `data/` | Small shipped tables (feature toggles, internal names) — strings and booleans only. |

**Adding a backend endpoint:** find the call in `local-data/logs/unknown.jsonl` (method, path, body), add a route
in `services.ts` (or `play.ts` if it is about parties/matches), return the *exact* field names the client reads, and add a
case to `tools/test/check-backend.ts`.

---

## 3. The client side (`client/`)

| File | What it does |
|---|---|
| `proxy.mjs` | Intercepts the game's service hostnames (CONNECT) and a direct TLS endpoint, with a per-install CA. Installs/uninstalls that CA. |
| `launch.ps1` / `launch.sh` | Writes reversible config overrides, signs in at `/revive/login`, launches the game with a one-time code (`launch.sh` = Linux/Proton). |
| `host.ps1`, `agones-sdk.mjs` | Experimental: the game's own server mode instead of `match/` ([GAME-SERVER-MODE.md](GAME-SERVER-MODE.md)). |

---

## 4. The match server (`match/`)

The match server is a from-scratch implementation of the UE5 network protocol, enough for the 2.0.4 client to
load a map, possess a hero and play. **The client is authoritative for its own movement; the server is
authoritative for everything else** (damage, deaths, the storm, loot, scores).

### Core

| File | What it does |
|---|---|
| `run.ts` | Entry point (`bun run match`): starts one `UEGameServer` (or a fleet via `fleet.ts`). |
| `server.ts` | **The hub.** UDP socket, connections, the replication of every actor, every client RPC handler, and the glue between the simulation and the wire. See the method map below. |
| `match.ts` | **The simulation.** Combatants (humans + bots), teams, abilities, damage, shields, kills, assists, respawns, the storm's damage, bot brains, win conditions, round phases. Pure logic — no sockets — so it is tested headlessly. Emits `MatchEvent`s that `server.ts` turns into network traffic. |
| `protocol.ts` | Packet framing: stateless handshake, `NetPacketNotify` (sequence numbers + ack history), bunches (open/close/reliable/partial), NetGUID exports, content blocks, new-actor headers. |
| `bits.ts` | `BitReader`/`BitWriter`: UE's LSB-first bit streams, `SerializeInt` (fixed width), `SerializeIntPacked` (continuation bit is **bit 0**), wrapped ints, FString/FName. |
| `connection.ts` | Per-connection packet sequencing helpers. |
| `config.ts`, `matchconfig.ts`, `modeconfig.ts` | Rules from `data/match-config.json` + env; usmap-derived constants; the mode table (map, GameState/GameMode classes and rules per queue). |
| `netlayout.ts` | Replication layout handles (`data/sv-replayout-204.json`): which number a property has on the wire. |
| `heroes.ts` | Hero id → hero pawn blueprint. |
| `spawnpoints.ts` | Spawn floors per map, floor height lookup, learned floor heights. |
| `tables/` | Hero kits, montages, instance policy, Breach floor/spawns (pinned, see [MATCHES.md](MATCHES.md#data-tables)). |
| `data/` | Pinned structure tables (layouts, function flags, enums, spawns). **Every file there is pinned by SHA-256** in `tools/match-tables.json`; the release gate refuses anything else. |

### Features (one module each, called from `server.ts`)

| File | What it does |
|---|---|
| `gas.ts` | Gameplay Ability System wire codecs: ability grants, activation/end, prediction keys, target data (aim), damage notifications, the kill feed. Pure encoders/decoders. |
| `abilities.ts` | Best-effort bridge for GAS RPCs. |
| `castvis.ts` | Other players' cast animations (the ASC `RepAnimMontageInfo`). |
| `projectiles.ts` | Projectile actors: which class each hero fires, the open payload, a slot ring that opens/closes them. |
| `brush.ts` | Bush/tall-grass concealment (needs brush data from your install — see [CONTRIBUTING.md](CONTRIBUTING.md#brush-data)). |
| `drop.ts` | The Breach drop: plane, pods, landing. |
| `zone.ts` | The storm (death circle) actor and its phases. |
| `loot.ts` | Searchable boxes, their inventories, E-to-interact looting, death boxes. |
| `interact.ts` | Shops (basecamp shopkeeper, vending machines) and other E-interactables. |
| `armory.ts` | In-match Armory purchases and the gold purse. |
| `capture.ts` | Basecamps (bonfires) you capture by standing on them. |
| `objectives.ts` | Objectives for the non-Breach modes (Domination, Battlefield, Prisma Bank …). |
| `retailworld.ts` | Optional world-actor replay — empty here (no recordings ship). |
| `fleet.ts` | Runs N match servers on consecutive ports. |

### `server.ts` method map

| Area | Methods |
|---|---|
| Startup / backend | `start`, `heartbeat`, `loadRoster`, `postMatchResult`, `resetWorld` |
| Network in | `onDatagram` → `onHandshake` / `onPacket` → `handleBunch` → `handleControl` (channel 0), `onPcBunch` (PlayerController RPCs), `onHeroBunch` → `onClientMove` (movement), `onPsBunch` (drop RPCs), `onCarrierBunch` (ability RPCs) |
| Network out | `beginPacket` / `endPacket` / `sendBunch` (pacing, batching, reliability), `sendControl`, `sendKeepalive`, `sendPcRpc`, `sendHeroRpc`, `propPayload` (a property block), `writeStableBlock` (a subobject block) |
| Join | `onJoin` → `spawnTeams`, `spawnPlayer` (PlayerState + PlayerController + hero), `spawnCarrier`, `grantAbilities`, `sendSetHud`, `sendClientRestart`, `sendAuthConfig` |
| Every tick (`tick`) | `match.tick` → `syncMatchState` → per connection: resends, `replicateWorld` (movement of everyone), `replicatePlane`, `replicateZone`, projectile closes, `syncVisibleSets` |
| Sim → wire | `onMatchEvent` (kills, damage, shots, ability casts, match end), `sendKillFeed`, `sendDamageNotify`, `sendCarrierHealth`, `sendStats`, `sendMatchEnd` |
| World | `spawnTrains`, `spawnZone`, `spawnLoot`, `setupZone`, `launchDrop`, `sendVisibleSet` |

---

## 5. How the match server talks to the game

You do not need to know UE networking to work here, but these five ideas explain almost every line of `server.ts`:

1. **Packets carry bunches.** A UDP packet has a header (sequence number + which of the client's packets we
   received) and one or more *bunches*. A bunch belongs to a **channel**. Channel 0 is control (login, join);
   every actor has its own channel.
2. **Opening a channel spawns an actor.** The first bunch on a channel (`open: true`) names the actor's
   archetype — the class default object, e.g. `Default__BP_HERO_Huntress_C` — and its location. Closing the
   channel destroys it on the client.
3. **Objects are referred to by NetGUID.** Before the client can resolve a GUID we **export** it once per
   connection: GUID → path (+ outer GUID). Static things (packages, classes, CDOs) use odd GUIDs; dynamic
   actors use even ones. `conn.exportedGuids` remembers what each client already knows.
4. **Properties are sent by handle.** A property block is `[bDoChecksum bit][handle][value]…[handle 0]`. The
   handle is the property's index in the class's replication layout (`netlayout.ts`). Handles must ascend.
   A wrong handle or one bit too many shifts everything after it — the client then logs
   `Invalid property terminator handle` and drops the channel.
5. **RPCs are fields too.** An RPC on an actor channel is `[field index][bit count][parameters]`. The field index
   is the function's position in the class's net cache (all replicated properties first, then functions sorted
   by name), written with `SerializeIntVar(index, fieldCount + 1)`. Components (e.g. the ability system) send
   their RPCs inside a *subobject block* on the owning actor's channel.

Reliable bunches are resent until acked (`sentPackets`, `resendBunches`); unreliable ones are fire-and-forget.
Use unreliable for anything that repeats often (movement, damage numbers): a channel holds at most 256
unacked reliable bunches before the client closes the connection.

---

## 6. A match, start to finish

1. The backend allocates a match to this server; `heartbeat` picks it up and `loadRoster` fetches the teams
   from `/core-game/matches/:id/details`. `applyModeProfile` sets the rules for the mode (plain Breach: bots
   fight from the first second).
2. A client connects: stateless handshake → `NMT_Hello` → `NMT_Challenge` → `NMT_Login` (the URL carries the
   user id) → `NMT_Welcome` (map + game mode) → the client loads the map → `NMT_Join`.
3. `onJoin` spawns the GameState (channel 3), team states, every player's PlayerState / PlayerController / hero,
   the carrier (ability system) and grants abilities.
4. **Breach drop:** the plane opens; the client sends `ServerLaunchDropPod` on its PlayerState; `launchDrop`
   lands the hero, possesses it (`ClientRestart`) and the match starts.
5. **Playing:** the client streams `ServerMovePacked`; the server acks every move and only corrects falls into
   the void. Abilities arrive on the carrier channel (section 7). Bots are moved by `match.ts`.
6. **End:** the last team standing (or the clock) ends the match; `sendMatchEnd` shows the end screen and
   `postMatchResult` reports placements to the backend.

---

## 7. Combat: abilities, projectiles, damage, kills

```
client press ──► ServerTryActivateAbility (carrier ch)   ──► onCarrierBunch
                 ServerSetReplicatedTargetData (aim)          ├─ ClientActivateAbilitySucceed / EndAbility (GAS bookkeeping)
                                                              ├─ broadcastCastMontage (others see the cast animation)
                                                              ├─ spawnShot (others see the LMB projectile)
                                                              └─ humanCast ──► match.requestAbility(aim) ──► applyDamage
bots: match.ts botThink ──► "shot" / "ability" events ──► spawnShot (+ cast animation)
applyDamage ──► "damage" event ──► sendCarrierHealth (HP bars) + sendDamageNotify (damage numbers)
kill        ──► "kill" event   ──► sendKillFeed + death bundle on the victim's hero
```

- **Ability → simulation.** `ABILITY_SIM` maps an ability's input slot to a simulated ability (`primary`, `bolt`,
  `barrage`, `nova`). The real ability graph runs on the client; the server resolves the *hit*.
- **Aim.** `gas.ts decodeServerSetReplicatedTargetData` + `aimFromTargetData` turn the client's target data into a
  yaw, a cursor point and/or targeted actors. `humanCast` waits up to `LOKI_AIM_WAIT_MS` for it, then
  `match.humanTargets` picks the hit: explicit targets, then an AoE at the cursor, then the nearest enemy along the
  aim ray. Held weapons (flamethrower, beams, full-auto) keep ticking until the button is released.
- **Projectiles** (`projectiles.ts`). The caster's own client predicts its shot, so a projectile actor is opened only on
  *other* connections near the caster. Three tables: each hero's LMB shot, bot ability shots, and a fallback for ranged
  heroes whose basic attack is hitscan (retail draws those with effects we do not replicate yet — the fallback keeps
  them from being invisible). One open bunch + one close bunch per shot; the client flies it.
- **Damage numbers.** `sendDamageNotify` sends `ClientNotifyDamageDealt` (to a human attacker) and
  `ClientNotifyDamageTaken` (to a human victim), unreliable, one per hit; storm ticks send none.
- **Players are keyed two ways** — humans by connection key, bots by id. Always look a player up with
  `playerById(id)` when you have an id from a `MatchEvent`.

---

## 8. Visibility and brush

The client only draws units listed in the observer's `LokiPlayerState.VisibleUnits`. `sendVisibleSet` keeps that
set in step with chained `ClientVisibleSetDelta` RPCs (each names the previous set id), and `syncVisibleSets`
re-checks every 500 ms.

Brush (`brush.ts`): a unit standing in a bush is hidden from enemies more than `LOKI_BRUSH_REVEAL` (300) uu away,
unless it attacked in the last 1.5 s. Hidden enemies leave your visible set, and bots cannot find or shoot what brush
hides. Teammates always see each other. The brush *placements* come from your own install (not shipped); without
them nothing is concealed.

---

## 9. Channels and NetGUIDs

| Channels | What |
|---|---|
| 0 / 1 / 2 | control / voice / data stream — **reserved by the client**; never put an actor there |
| 3 | GameState |
| `5 + 3·n` ± 1 | player *n*: PlayerState = ch − 1, PlayerController = ch, hero = ch + 1 |
| 330+, 390 | drop pods, drop plane |
| 398 | storm |
| 400 + 2t, +1 | team state *t*, its team-only state |
| 500 + n | player stats |
| 600 + n | carrier (the hero's ability system) |
| 700+ | trains |
| 800+ | loot boxes |
| 1000+ | world replay (empty here) |
| 3000 – 3383 | projectiles (slot ring) |

| NetGUIDs | What |
|---|---|
| `0x1000 + 0x10·n` / `0x2000 +` / `0x3000 +` | hero / PlayerState / PlayerController of player *n* |
| `0x5000`, `0x5800` | team states |
| `0x8000`, `0x8800` | stats, carrier |
| `0xb0001` … `0xb3803` | projectile classes and their cosmetics (static, odd) |
| `0xb4000 + 4·slot` | projectile instances (dynamic, even) |

Pick new ranges that do not overlap these; most are overridable with a `LOKI_*_CH` env var.

---

## 10. Recipes

**Handle a client RPC we ignore.** Look in the match log for `pc rpc idx=…`, `hero rpc idx=… (unhandled)`, `[gas] asc rpc idx=…` or
`pc subobject block UNHANDLED obj=…`. Find the function by field index (properties first, then functions sorted by
name, in the class's net cache), decode its parameters in the handler for that channel (`onPcBunch`,
`onHeroBunch`, `onCarrierBunch`, `onPsBunch`), and put the logic in a module.

**Replicate a new property.** Get its handle from `netlayout.ts` (or the layout data), add an entry to the
`propPayload` call for that actor, and send it on the actor's channel. Test with the real client: a wrong handle shows
up immediately in the client log.

**Add a projectile for a hero.** Add a row to `ROWS` (LMB) or `ABILITY_ROWS` (ability casts) in `projectiles.ts`:
the projectile blueprint, its default cosmetics blueprint, speed and range. Mark `measured: false` unless you
have the real value. `check-projectiles.ts` checks GUIDs and lookups.

**Change a match rule.** Rules live in `match.ts` (`MatchRules`, `DEFAULT_RULES`) and per mode in
`modeconfig.ts`. Keep the simulation free of networking; emit a `MatchEvent` if the client must see something,
and turn it into traffic in `server.ts onMatchEvent`.

**Add a backend endpoint.** See section 2.

---

## 11. Testing

`bun run check` runs every gate; all must pass before a pull request. The match ones:

| Gate | Proves |
|---|---|
| `match/check-ue-protocol.ts` | framing, acks |
| `match/check-ue-server.ts` | handshake, login, spawn, status, layout handles |
| `match/check-ue-match.ts` | the simulation: bots, teams, abilities, combat, storm, respawn, win conditions |
| `match/check-projectiles.ts` | projectile tables, lookups, encoder, slot ring, aim |
| `match/check-brush.ts` | brush lookup + rule on a synthetic brush file; a bot never hits a human hidden in brush |
| `match/check-breach-e2e.ts` | **a whole Breach match over the real protocol**: two headless wire clients log in, drop, walk to bots and fire; asserts projectiles reach the other client, damage numbers, kill feed with the right name, all bots dead, a winner, the result posted (~2 min) |
| `match/check-objectives.ts`, `check-modes.ts`, `check-kits.ts` | modes, objectives, hero kits |
| `check-match-hosting.ts` | backend ↔ match server allocation |

The e2e gate is the best template for testing a match-server change end to end without the game: it runs the real
`UEGameServer` against a fake backend and speaks the wire protocol itself. Set `E2E_LOG=1` to see the server log.

A gate passing is not the same as the real client accepting it. Say which one you checked in your pull request.

---

## 12. Debugging a real client

- **Client log first:** `%LOCALAPPDATA%\SUPERVIVE\Saved\Logs\Loki.log` (Windows) or the Proton prefix equivalent.
  Property/handle mistakes, failed package loads and RPC errors all show up there by name.
- **Match server log:** every join, possession, ability activation (`[gas] activate`), projectile (`[proj]`), kill
  (`[match] kill`, `[killfeed]`) and unhandled client RPC is logged.
- **Unknown backend calls:** `local-data/logs/unknown.jsonl`.

---

## 13. Traps that cost us days

- `SerializeIntPacked` puts the continuation bit in **bit 0**, not bit 7.
- Every property block starts with a `bDoChecksum` bit. Forget it and every handle is off by one bit.
- Channels 1 and 2 are reserved by the client (voice, data stream); an actor there kills the connection.
- Spawn archetypes are **CDOs** (`Default__X_C`), not classes, and packages are full asset paths, not folders.
- A reliable RPC per hit / per tick overflows the 256-bunch reliable buffer — use unreliable for frequent RPCs.
- Humans are keyed by connection, bots by id (`playerById`).
- The client sends its own movement; fighting it with corrections makes it rubber-band. Correct only real falls.
- Rules in the real game are not always where you expect: verify a guess against the client log, then write it
  down in the module header as *measured* or *ours*.
