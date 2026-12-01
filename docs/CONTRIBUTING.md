# Contributing

## Start here

1. Read [ARCHITECTURE.md](ARCHITECTURE.md) (the pieces) and [CODE-GUIDE.md](CODE-GUIDE.md) (what every file does, how
   the match server talks to the game, channel/GUID maps, recipes, traps).
2. `bun run setup` against your own 2.0.4 install, then `bun start`, `bun run proxy`, `bun run match`.
3. `bun run check` — every gate must pass before and after your change.

## Workflow

- Branch from `main`, one topic per pull request, a short description of **what changed and how you checked it**:
  which gates, and whether you ran it against the real client (and what the client log said).
- New behaviour gets a gate (or a case in an existing one) under `tools/test/`. `tools/test/match/check-breach-e2e.ts`
  shows how to test a match-server change over the real protocol without the game.
- Mark guesses as guesses in the module header (`measured` vs `ours`). A wrong "fact" in a comment costs the next
  person days.

## Licence of contributions

By contributing you agree your contribution is licensed under the repository licence (PolyForm
Noncommercial 1.0.0, `LICENSE.md`).

## Rules that keep this project publishable

1. **No game files, ever** — no executables, DLLs, paks, `.usmap`, extracted assets, screenshots or audio.
2. **No data dumped from the game** checked in, except the pinned match-server structure tables in
   `match/data/` (`tools/match-tables.json`). Anything else that needs game data gets a generator that reads
   the user's own install during setup and writes into `local-data/`.
3. **No network captures** of the original live service in the repository — no capture files, packet
   dumps or replayed recorded bytes. Rules and values *learned* from recordings are fine in code.
4. **No code or data from third parties without permission** (a licence or the owner's explicit say-so).
5. **Nothing that bypasses or weakens protection** — signing, encryption, anti-tamper, memory reading.
   The game must run unmodified.
6. **No secrets, personal data, private hostnames or IPs.**

`bun tools/check-oss.ts` enforces what it can (extensions, sizes, secret shapes, private strings,
forbidden directories, dumped data). Run `bun run check` before every pull request; all gates must pass.

## Reporting what the game does

The most useful contribution is evidence: the request the client made, what it expected, what happened.
`local-data/logs/unknown.jsonl` lists every call the backend did not implement. Share method + path,
and describe the response shape the client needed — not dumps of game files.

## Code style

TypeScript on Bun, no runtime dependencies. Keep handlers small, match field names exactly, accept
PascalCase and camelCase request bodies (`pick()` in `server/lib/http.ts`).

## Brush data

`match/brush.ts` hides units standing in bushes, but bush placements are data from the game's map files, so none ship
(rule 2). The match server reads them from your install's data folder if they are there:

```
<REVIVE_DATA_DIR>/match/brush-breach.json      (or set LOKI_BRUSH_DIR)
{ "clumps": [[x, y, z, scale, tall], ...] }    one row per BP_Brush* actor in LVL_SkylandsBreach; tall = 1 for BP_BrushTall*
```

Without the file nothing is concealed and everything else behaves the same. A setup-time generator that reads the
placements from your own paks (like the catalog generators in `tools/gen/`) would be a welcome contribution; until
then the file has to come from your own extraction.

