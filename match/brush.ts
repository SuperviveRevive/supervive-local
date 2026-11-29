/**
 * brush.ts — brush (bushes / tall grass) concealment, server side.
 *
 * Data: the map's level-placed BP_Brush* actors, read from YOUR install into
 *   <REVIVE_DATA_DIR>/match/brush-breach.json  ({ "clumps": [[x, y, z, scale, tall], ...] }).
 *   Brush placements are data from the game's map files, so they are not shipped here (EXCLUDED.md rule 2). With no file,
 *   nothing is concealed and every other system behaves exactly as before. A generator is not included yet — see
 *   docs/CONTRIBUTING.md ("Brush data").
 *   BP_Brush CDO: bush meshes + SphereUsable radius 85; BP_BrushTall: capsule radius 65 / half-height 200. A field of brush is
 *   many adjacent clumps, so "in brush" = inside the footprint of any clump.
 * Rule (ours — it plays like the game, but retail's vision code is not available to check against):
 *   a unit standing in brush is hidden from enemies, unless the enemy is close (LOKI_BRUSH_REVEAL, default 300 uu, i.e. in
 *   the same patch / next to it) or the unit attacked within LOKI_BRUSH_ATTACK_REVEAL_MS (default 1500). Teammates always
 *   see each other.
 * Used by: match.ts bot target acquisition + bot shots (bots cannot find or shoot a hidden unit), and server.ts visible sets (a
 *   hidden enemy hero leaves the observer's LokiPlayerState.VisibleUnits, so the client stops drawing it).
 * The client handles its own side of brush (your own hero turns translucent inside a BP_Brush overlap).
 */
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const DATA_DIR = process.env.LOKI_BRUSH_DIR || join(process.env.REVIVE_DATA_DIR || join(import.meta.dir, "..", "local-data"), "match");
export const BRUSH_ENABLED = process.env.LOKI_BRUSH !== "0";
const CLUMP_R = Number(process.env.LOKI_BRUSH_R || 120);          // footprint radius of a scale-1 clump (bush mesh ~ 2× the 85 sphere)
const TALL_R = Number(process.env.LOKI_BRUSH_TALL_R || 90);
const MAX_DZ = Number(process.env.LOKI_BRUSH_DZ || 250);
export const REVEAL_RANGE = Number(process.env.LOKI_BRUSH_REVEAL || 300);
export const ATTACK_REVEAL_MS = Number(process.env.LOKI_BRUSH_ATTACK_REVEAL_MS || 1500);
const CELL = 400;

type Clump = [number, number, number, number, number];
const cache = new Map<string, Map<string, Clump[]> | null>();

function mapKey(map: string): string | null {
  if (/LVL_SkylandsBreach$/.test(map)) return "breach";
  return null;
}

function grid(map: string): Map<string, Clump[]> | null {
  const k = mapKey(map);
  if (!k || !BRUSH_ENABLED) return null;
  if (cache.has(k)) return cache.get(k)!;
  const file = join(DATA_DIR, `brush-${k}.json`);
  let g: Map<string, Clump[]> | null = null;
  if (existsSync(file)) {
    g = new Map();
    const clumps = (JSON.parse(readFileSync(file, "utf8")) as { clumps: Clump[] }).clumps;
    for (const c of clumps) {
      const key = `${Math.floor(c[0] / CELL)},${Math.floor(c[1] / CELL)}`;
      let l = g.get(key); if (!l) g.set(key, (l = [])); l.push(c);
    }
  }
  cache.set(k, g);
  return g;
}

export function clumpCount(map: string): number {
  const g = grid(map); if (!g) return 0;
  let n = 0; for (const l of g.values()) n += l.length; return n;
}

/** The clump a point (feet or capsule centre z) is standing in, or null. */
export function brushAt(map: string, x: number, y: number, z: number): Clump | null {
  const g = grid(map); if (!g) return null;
  const cx = Math.floor(x / CELL), cy = Math.floor(y / CELL);
  let best: Clump | null = null, bestD = Infinity;
  for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
    for (const c of g.get(`${cx + dx},${cy + dy}`) ?? []) {
      const r = (c[4] ? TALL_R : CLUMP_R) * Math.max(0.3, c[3]);
      const d = Math.hypot(x - c[0], y - c[1]);
      if (d <= r && Math.abs(z - c[2]) <= MAX_DZ && d < bestD) { best = c; bestD = d; }
    }
  }
  return best;
}

export interface Unit { x: number; y: number; z: number; team: number; lastAttackMs?: number }

/** Is `target` hidden from `observer` by brush right now? */
export function concealed(map: string, observer: Unit, target: Unit, now = Date.now()): boolean {
  if (!BRUSH_ENABLED || observer.team === target.team) return false;
  if (target.lastAttackMs && now - target.lastAttackMs < ATTACK_REVEAL_MS) return false;
  if (Math.hypot(observer.x - target.x, observer.y - target.y) <= REVEAL_RANGE) return false;
  return brushAt(map, target.x, target.y, target.z) !== null;
}
