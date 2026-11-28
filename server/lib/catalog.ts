// Game data, all of it generated on first setup from the player's OWN install (see tools/setup.ts),
// plus the queue list in <data>/queues.json which the host may edit freely. Nothing here is bundled.
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "./config.ts";
import type { Catalog, Entry } from "../../tools/gen/catalog.ts";
import type { QueueDef } from "../../tools/gen/modes.ts";

export type { Entry, QueueDef };
export const CLIENT_BUILD = "release2.4.live-156430-shipping";

const EMPTY: Catalog = { generatedAt: "", source: "none", heroes: [], heroCosmetics: [], emotes: [], titles: [], slotCosmetics: [], lobbyPlatforms: [], maps: [] };

function readJson<T>(file: string | URL, fallback: T): T {
  try { return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : fallback; } catch (e) {
    console.error(`[catalog] cannot read ${file}: ${(e as Error).message}`);
    return fallback;
  }
}

/** Authoritative PrimaryAssetNames per type, each read from the asset's own InternalName
 *  with CUE4Parse + the 2.0.4 usmap (tools/gen writes <data>/generated/internal-names.json).
 *
 *  The catalog generator can only guess spellings from file names and records several per
 *  asset, but the real names are not derivable by rule: BP_Alchemist_Default_CosmeticsBundle
 *  is "AlchemistDefault" while its chroma is "AlchemistDefault_MAS", and
 *  BP_Assault_CommandoCosmeticsBundle is "AssaultCommando". A guessed id still points at a
 *  real AssetPath, so it registers and then fails at load time:
 *    LogAssetManager:   Invalid Primary Asset Id HeroCosmeticsBundle:Alchemist_Default:
 *                       GetPrimaryAssetLoadSet failed to find NameData
 *    LogLokiAssetLoader: Failed to load cosmetics bundle asset with ID ...
 *  and the hunter grid stays empty. Filtering here rather than in the manifest keeps
 *  defaultSkinFor() and ownership from handing out ids the client cannot load.
 *  Absent file = previous behaviour, every spelling kept. */
function pruneToRealNames(c: Catalog): Catalog {
  // Per-install table first (tools/gen), else the one shipped with the server (strings and booleans only,
  // read from the cooked CDOs' InternalName / IsDefault with CUE4Parse + the 2.0.4 usmap).
  let raw = readJson<Record<string, Record<string, boolean>>>(join(DATA_DIR, "generated", "internal-names.json"), {});
  if (!Object.keys(raw).length) raw = readJson(new URL("../data/internal-names-204.json", import.meta.url), {});
  const hasTable = Object.keys(raw).length > 0;
  // Retail ids are lowercase everywhere — manifest, /storefront/heroes and inventory all
  // use "emote:firefoxbye" / "hero:alchemist" form (capture 2026-01-04). The generator
  // emits "Hero:Alchemist", so every id the client compares against fails.
  const lower = (id: string) => id.toLowerCase();
  const uniq = (ids: string[]) => [...new Set(ids)];
  const nameOf = (e: Entry, id: string) => id.slice(e.type.length + 1).toLowerCase();
  // Only prune a type when the catalog actually overlaps the table: a catalog built from another build,
  // or a synthetic one (the gates), shares no names with it and must not be emptied.
  const tableFor = (type: string, list: Entry[]) => {
    const names = hasTable ? raw[type] : undefined;
    if (!names) return null;
    const byLower = new Map(Object.entries(names).map(([k, v]) => [k.toLowerCase(), v]));
    const overlaps = list.some((e) => e.type === type && e.ids.some((id) => byLower.has(nameOf(e, id))));
    return overlaps ? byLower : null;
  };
  const prune = (list: Entry[] | undefined) => {
    const all = list || [];
    const tables = new Map<string, Map<string, boolean> | null>();
    return all.flatMap((e) => {
      if (!tables.has(e.type)) tables.set(e.type, tableFor(e.type, all));
      const byLower = tables.get(e.type);
      // Lowercase is unconditional: retail ids are lowercase everywhere, with or without a name table.
      if (!byLower) return [{ ...e, ids: uniq(e.ids.map(lower)), id: lower(e.id) }];
      // match case-insensitively: InternalName casing is irregular (RONIN, assault, AlchemistDefault)
      const kept = e.ids.filter((id) => byLower.has(nameOf(e, id)));
      if (!kept.length) return [];
      const isDefault = kept.some((id) => byLower.get(nameOf(e, id)));
      const ids = uniq(kept.map(lower));
      return [{ ...e, ids, id: ids.includes(lower(e.id)) ? lower(e.id) : ids[0], isDefault }];
    });
  };
  return {
    ...c,
    heroes: prune(c.heroes), heroCosmetics: prune(c.heroCosmetics), emotes: prune(c.emotes),
    titles: prune(c.titles), slotCosmetics: prune(c.slotCosmetics), lobbyPlatforms: prune(c.lobbyPlatforms),
  };
}

let cache: { mtime: number; catalog: Catalog } | null = null;
export function catalog(): Catalog {
  const f = join(DATA_DIR, "generated", "catalog.json");
  const m = existsSync(f) ? statSync(f).mtimeMs : 0;
  if (!cache || cache.mtime !== m) cache = { mtime: m, catalog: pruneToRealNames({ ...EMPTY, ...readJson(f, EMPTY) }) };
  return cache.catalog;
}

let qcache: { mtime: number; queues: QueueDef[] } | null = null;
export function queues(): QueueDef[] {
  const f = join(DATA_DIR, "queues.json");
  const m = existsSync(f) ? statSync(f).mtimeMs : 0;
  if (!qcache || qcache.mtime !== m) {
    const raw = readJson<{ queues?: Partial<QueueDef>[] }>(f, {}).queues || [];
    qcache = {
      mtime: m,
      queues: raw.filter((q) => q.id && q.map).map((q) => ({
        id: String(q.id), name: String(q.name || q.id), alias: String(q.alias || ""), map: String(q.map),
        teamSize: Math.max(1, Number(q.teamSize) || 1), teams: Math.max(1, Number(q.teams) || 1),
        maxPartySize: Math.max(1, Number(q.maxPartySize) || Number(q.teamSize) || 1), botFill: q.botFill !== false,
      })),
    };
  }
  return qcache.queues;
}

/** The client may append "-ranked" to a queue id; the Local Edition has no ranked play, so it maps back. */
export function queueById(id: unknown): QueueDef | undefined {
  const all = queues();
  const s = String(id ?? "").toLowerCase().replace(/(-ranked)+$/, "");
  return all.find((q) => q.id.toLowerCase() === s) || (s ? undefined : all[0]);
}

export const allEntries = (): Entry[] => {
  const c = catalog();
  return [...c.heroes, ...c.heroCosmetics, ...c.emotes, ...c.titles, ...c.slotCosmetics, ...c.lobbyPlatforms];
};

export const defaultHero = () => catalog().heroes[0]?.id || "";

/** A hero's base skin: the bundle under the hero's folder whose name says "Default", else its first bundle. */
export function defaultSkinFor(heroId: string): string {
  const c = catalog();
  const hero = c.heroes.find((h) => h.ids.some((i) => i.toLowerCase() === heroId.toLowerCase()));
  if (!hero) return "";
  const mine = c.heroCosmetics.filter((b) => b.hero?.toLowerCase() === hero.hero?.toLowerCase());
  return (mine.find((b) => /default/i.test(b.name) && !/_[A-Z]{3}$/.test(b.name)) || mine[0])?.id || "";
}
