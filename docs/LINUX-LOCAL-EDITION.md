# Linux host, Docker, and a real-client validation pass (2026-11-26 → 28)

Everything below was found by running the Local Edition against a **real 2.0.4 client** on
Linux (CachyOS, Proton Experimental), with a fresh Steam install (buildid 21233293 =
`release2.4.live-156430-shipping`). Each item names the evidence that proved it.

## 1. What this branch adds

| Path | What |
|---|---|
| `Dockerfile`, `compose.yaml`, `.dockerignore` | Backend + match server in containers. Host networking on purpose: `addressAllowed()` only accepts loopback unless `REVIVE_LAN=1`, and the match server is UDP. The game install is never copied in. |
| `client/launch.sh` | Proton counterpart of `launch.ps1`: same `-ab*` flags, same in-install CA trust via `proxy.mjs trust`, `Game.ini` written into the Proton prefix (the only setting without a flag). |
| `server/lib/catalog.ts` | Prunes generated ids to the asset's real `InternalName`, lowercases every id, emits the real `IsDefault`. Reads `<data>/generated/internal-names.json` when present; unchanged behaviour otherwise. |
| `server/lib/players.ts` | Manifest: retail semantics (`nonEnabledOnly=true` → only restricted assets; metadata `ID`, `Version`, `CurrentSeason`, `PatchVersions`), lowercase ids, `AssetPath` ending in `_C`. `/storefront/heroes` reduced to `{Etag, Heroes}` with lowercase ids. |
| `server/lib/services.ts` | 14 routes given the field names the client reads (see §3). `/mailbox/players/<uid>` `Messages` as a map. `/basic/v1/public/misc/time` → `{currentTime}`. |
| `server/lib/play.ts` | `/core-game/regions` with `ETag` and per-region `Routes`. |

## 2. Setup findings (first run of `tools/setup.ts` on a real install)

- `setup.ts` passes: 25 hunters, 391 hunter skins, 326 emotes, 680 titles, 535 slot cosmetics, 65 maps.
- **`DefaultEngine.ini` is not on disk** — it is inside the paks (`Loki/Config/`, 10 files). Without
  extracting it, `--ini` cannot be given and there are **zero queues**. `docs/SETUP.md` should say so.
- `skylands-breach-br` is seeded twice (two INI aliases collapse to one id; no dedupe).
- Catalog counts: the generator finds 65 maps; `modeconfig.ts` mentions 116 from `catalog-204.json`.

## 3. Client-facing bugs fixed in this branch

1. **Empty hunter grid → wrong primary-asset ids.** The generator records several guessed spellings
   per asset. Each still resolves to a valid `AssetPath`, so it registers and then fails at load:
   `LogAssetManager: Invalid Primary Asset Id HeroCosmeticsBundle:Alchemist_Default: GetPrimaryAssetLoadSet failed to find NameData`.
   The real name is the cooked CDO's `InternalName`; it is not derivable by rule
   (`AlchemistDefault`, `AlchemistDefault_MAS`, `AssaultCommando`). 1338 generated bundle ids → 342 real
   (347 with case-insensitive matching). Filtered in `catalog()` so `defaultSkinFor()` and ownership cannot
   hand out an unloadable id (it otherwise comes straight back from the saved loadout).
2. **`IsDefault` was `true` on every manifest entry.** Exactly 25 cooked bundles carry it — one per hunter.
   Serving the real flag is what made the hunter model render on the lobby platform.
3. **Ids are lowercase everywhere in retail** (`hero:alchemist`, `emote:firefoxbye`,
   `herocosmeticsbundle:…`). The generator emits `Hero:Alchemist`; the client compares strings.
4. **`nonEnabledOnly=true` means "exceptions only".** Retail answered it with `Heroes:{}` and only the
   restricted assets (`Status` ∈ `hidden` / `ownedonly` / `disabled`, never `Enabled`). The roster never came
   from this call; `emptyManifest()` was right in spirit. Returning the full catalog there declares every
   asset an exception.
5. **`/storefront/heroes`**: retail is exactly `{"Etag","Heroes":[…]}`; `UnlockedHeroes`, `PlayerID`,
   `Version` were never sent.
6. **Messenger / lobby WebSocket**: libwebsockets verifies DNS SANs only; an IP SAN fails with
   `X509_V_ERR_HOSTNAME_MISMATCH` (err=62). `wss://localhost:` connects (upstream has this now, plus the `[::1]` bind).
7. **`/mailbox/players/<uid>`**: `Messages` is a map keyed by message id, not an array. The array made the
   client reject the payload and retry: **1035 calls in one session**, 1 after the fix.
8. **`/basic/v1/public/misc/time`** fell through to the paged fallback (`{data:[],paging:{}}`) — no clock at all.
9. **`/progression/…/login/rewards/checkin`**: `HeroMastery`, `EventProgression`, `LoginReward` are
   arrays; `Matches`, `MissionInfo`, `AccountPass`, `HeroMasteryOBEvent` are objects. One wrong type and
   `JsonObjectToUStruct` drops the whole payload.
10. **Feature toggles were empty** → `ULokiGameFeatureToggles::Get … called when feature toggles were not ready`.
    54 toggles exist in retail; the host drops them in `<data>/feature-toggles.json`.
11. Routes that answered with a generic `{PlayerID, Offers, Entitlements, Version}` and now carry the
    keys the client reads: `/storefront/battlepass/progressiontracks` (`ProgressionTracks`),
    `/storefront/offers` + `/real/offers` (`FeaturedItemOffers`, `ItemOffers`, `RotatingOffers`, `TypeOffers`,
    `NextRotation`, `Region`), `/storefront/wallet` (`Balances`), `/progression/…/tracks` (`Progress`),
    `/…/tracks/rewards` (`TrackIDToClaimableRewards`), `/player-stats` (`StatsByQueue`), `/mmr/…/rank`
    (`QueueRankRating`, `RewardsToClaim`), `/match-history` (`Matches`), `/referral/player/<uid>`
    (`ReferrerCode`, `Progress`, `Referrals`), `/mailbox/config/version` (`ETag`), `/inventory/free`
    (free rotation only), `/core-game/regions` (`ETag`, `Routes`).

Result after the pass: client reaches the lobby with hunters, abilities, Messenger and party; 0 JSON
deserialization errors, 0 asset-load failures, unhandled calls down from >1100 to 5 per session.

## 4. Match-side findings (not fixed here)

- **Dead match hosts are never evicted.** Heartbeat is 2 s; a killed host was still `Ready` 159 s later and
  stayed in `/revive/hosts` until deleted by hand. The backend will allocate to it.
- **Floor collision exists only for Breach** (`spawnpoints.ts`). On Training (and every other map) the
  client itself reports falling from t≈7 s; the sim follows and kills by abyss every tick. Anything
  observed there is client-side only.
- **Ability pipeline today**: grant kit → confirm every `ServerTryActivateAbility` → play montage for others
  → run a generic placeholder sim (`DEFAULT_ABILITIES`) → end after `LOKI_GAS_END_MS`. Target data (RPC 48)
  is logged once and dropped; `ActiveGameplayEffects` not implemented; no projectile actors. A confirmed
  spell is therefore hollow server-side.
- Unlisted ASC RPC indices seen from the client: 37/38/39 are `ServerCurrentMontageJumpToSectionName /
  SetNextSectionName / SetPlayRate` (per `netlayout.json`'s function list) — harmless.
- RocketJumper: every input slot (3/4/5/15/6) reaches the server. Alchemist: only LMB/RMB were ever seen,
  but those matches predate the test protocol — **unconfirmed**, needs one controlled match on Breach.
- ~~`REVIVE_MATCH_PACKET_LOG` caps at 600 packets per direction~~ — fixed (#6): unlimited by default,
  `REVIVE_MATCH_PACKET_LOG_MAX=<n>` caps it, and the log rolls per match id (`ue-<matchId>-<address>.jsonl`).
- `assetId()` stores the pick as `Hero:rocketjumper` (mixed case) while the catalog is lowercase; harmless for
  `heroBlueprint()`, but `loadoutOf().skins[hero]` is case-sensitive.

## 5. Mode profiles: real cooked values vs `evidence: "guess"`

Dumping `Default__BP_LokiGameModeLastMan_C` (CUE4Parse + usmap) for `arena`:

| Property | profile | cooked |
|---|---:|---:|
| TeamScoreToWin | 4 | 5 |
| RoundDuration | 90 s | 95 s |
| IntermissionTime | 6 s | 120 s |
| MaxPlayersPerTeam | 4 | 14 |

Plus a full phase set (`FirstRoundLineup` 20, `Lineup` 6, `PostRound` 2, `Post` 30, `SpawnSelection`/`Reveal`
0.1), an arena economy (`RoundWinBonus` 500, `RoundPlayedIncome` 900, `GoldPerRoundMap`, `LevelByRound`
[1,3,5,6,7,8,9], `FreeArenaItems` = SmokeBomb) and `PlayerControllerClass = BP_LokiPlayerController_LastMan_C`,
for which `ModeProfile` has no slot. The same pass can be run on the other 11 guessed modes.

**Resolved (#7):** that pass was run on all 12 game-mode CDOs. Eleven profiles are now `evidence: "asset"` and
carry their cooked values verbatim in `ModeProfile.cooked`; every value with a sim equivalent in the same units is
applied (arena: first to 5, 95 s rounds, 20 s first lineup, 2 + 6 s between rounds, 14 per team), and each
profile's `notes` names what was *not* applied and why (economy, revives, or scores our sim counts differently —
e.g. Tournament's 3 lives vs `TeamScoreToWin` 999999). `IntermissionTime` 120 s is the post-match wait, not the
gap between rounds. `ModeProfile.playerController` now exists and is filled from the CDO, but is only spawned with
`LOKI_MODE_PC=1`: a mode's PlayerController subclass can add net functions, which would shift the PC RPC indices the
server hard-codes. `BP_GameMode_BasicTraining` overrides nothing, so `training` alone stays `guess`.

## 6. How to run on Linux

```sh
bun tools/setup.ts --game "$HOME/.local/share/Steam/steamapps/common/SUPERVIVE" \
    --listing <packaged-path-list> --ini <extracted DefaultEngine.ini> --data ./local-data
docker build -t supervive-revive-local:dev .
docker run -d --name revive-backend --network host -v "$PWD/local-data:/data" -e REVIVE_DATA_DIR=/data supervive-revive-local:dev bun server/main.ts
docker run -d --name revive-match   --network host -v "$PWD/local-data:/data" -e REVIVE_DATA_DIR=/data supervive-revive-local:dev bun match/run.ts
bun client/proxy.mjs trust --game "$HOME/.local/share/Steam/steamapps/common/SUPERVIVE"
./client/launch.sh --name <you> --windowed
```

A per-route comparison of the live client's requests against the live server's answers (field names and
types only, no recorded bytes) is available on request.
