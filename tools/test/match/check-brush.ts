// Gate: brush concealment (match/brush.ts) on a synthetic brush file (real placements come from your own install, never shipped).
//   1. lookup: inside a clump / above it / open ground; no file = nothing concealed.
//   2. rule: hidden from enemies outside the reveal range, never from teammates, attacking reveals.
//   3. sim: an aggressive bot held 700 uu from a human in brush never hits them; the same fight on open ground does.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { T } from "../t.ts";
const t = new T("brush");

const dir = mkdtempSync(join(tmpdir(), "revive-brush-"));
// a 3x3 patch of scale-1 clumps round (10000, 10000), ground z 0, plus one tall-grass clump
const clumps: number[][] = [];
for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) clumps.push([10000 + i * 150, 10000 + j * 150, 0, 1, 0]);
clumps.push([20000, 20000, 0, 1, 1]);
writeFileSync(join(dir, "brush-breach.json"), JSON.stringify({ clumps }));
process.env.LOKI_BRUSH_DIR = dir;
const B = await import("../../../match/brush.ts");
const { MatchWorld } = await import("../../../match/match.ts");
const BREACH = "/Game/Loki/Maps/SkylandsBreach/LVL_SkylandsBreach";

// 1. lookup
t.eq("data: clumps loaded from LOKI_BRUSH_DIR", B.clumpCount(BREACH), clumps.length);
t.ok("lookup: patch centre is brush", B.brushAt(BREACH, 10000, 10000, 10) !== null);
t.ok("lookup: edge of the patch is brush", B.brushAt(BREACH, 10260, 10000, 10) !== null);
t.ok("lookup: 2000 uu above the patch is not", B.brushAt(BREACH, 10000, 10000, 2000) === null);
t.ok("lookup: open ground is not", B.brushAt(BREACH, 13000, 13000, 0) === null);
t.ok("lookup: tall grass counts", B.brushAt(BREACH, 20000, 20050, 0) !== null);
t.eq("lookup: a map without a brush file has none", B.clumpCount("/Game/Loki/Maps/Battlefield/LVL_Battlefield"), 0);

// 2. rule
const hider = { x: 10000, y: 10000, z: 0, team: 1 };
t.ok("rule: an enemy 900 uu away cannot see a unit in brush", B.concealed(BREACH, { x: 10900, y: 10000, z: 0, team: 2 }, hider));
t.ok("rule: teammates always see each other", !B.concealed(BREACH, { x: 10900, y: 10000, z: 0, team: 1 }, hider));
t.ok(`rule: an enemy within ${B.REVEAL_RANGE} uu sees into the brush`, !B.concealed(BREACH, { x: 10150, y: 10000, z: 0, team: 2 }, hider));
t.ok("rule: attacking reveals for a moment", !B.concealed(BREACH, { x: 10900, y: 10000, z: 0, team: 2 }, { ...hider, lastAttackMs: Date.now() }));
t.ok("rule: a unit on open ground is never concealed", !B.concealed(BREACH, { x: 10900, y: 10000, z: 0, team: 2 }, { x: 13000, y: 13000, z: 0, team: 1 }));

// 3. sim
function fight(withBrush: boolean) {
  let now = 1000;
  const events: any[] = [];
  const w = new MatchWorld({ minPlayers: 1, botCount: 1, maxPlayers: 2, fillBots: true, countdownMs: 0, durationMs: 600_000,
    zone: { enabled: false }, botGraceMs: 0, botAggroSpreadMs: 0 } as any,
    { now: () => now, rng: () => 0.42, onEvent: (e: any) => events.push(e), ...(withBrush ? { concealed: (o: any, tg: any) => B.concealed(BREACH, o, tg, now) } : {}) } as any);
  const h = w.addPlayer("human", "pilot", { heroId: "Hero:Huntress" });
  w.forceStart();
  const bot = w.all().find((c) => c.isBot)!;
  for (let i = 0; i < 400; i++) {
    w.setClientState("human", { x: 10000, y: 10000, z: 90, vx: 0, vy: 0, vz: 0, yaw: 0, pitch: 0, grounded: true });
    bot.x = 10700; bot.y = 10000; bot.z = 90; // held outside the reveal range (walking into the bush reveals, by design)
    now += 50; w.tick(0.05);
  }
  return events.filter((e) => e.type === "damage" && e.target === h.id).length;
}
const open = fight(false), hidden = fight(true);
t.ok("sim: on open ground an aggressive bot 700 uu away hits the human", open > 0, `${open} hits`);
t.eq("sim: the same human in brush is never hit", hidden, 0);
t.done();
