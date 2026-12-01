// Gate: server-spawned projectiles (match/projectiles.ts) — class tables, hero lookup rules, encoder, slot ring, aim. Headless.
// The encoder was checked bit-for-bit against retail traffic; those recordings are not shipped, so this
// gate checks structure and behaviour only.
import * as P from "../../../match/projectiles.ts";
import { T } from "../t.ts";
const t = new T("projectiles");

// ---- 1. tables
const all = [...P.PROJECTILE_CLASSES, ...P.ABILITY_PROJECTILE_CLASSES, P.FALLBACK_PROJECTILE];
const guids = all.flatMap((c) => [c.pkgGuid, c.guid, c.cosPkgGuid, c.cosGuid]);
t.ok("tables: every static GUID odd and unique", new Set(guids).size === guids.length && guids.every((g) => (g & 1n) === 1n));
t.ok("tables: class objects are the BP CDOs", all.every((c) => c.obj === `Default__${c.pkg.split("/").pop()}_C`));
t.ok("tables: cosmetics flag matches whether a cosmetics package is given", all.every((c) => c.cosmetics === !!c.cosPkg));
t.ok("tables: GUIDs stay below the per-shot range", guids.every((g) => g < 0xb4000n));
t.ok("lookup: LMB by hero folder, case-insensitive", P.projectileFor("huntress") === P.projectileFor("Huntress") && P.projectileFor("Huntress")?.measured === true);
t.ok("lookup: melee heroes fire nothing", P.projectileFor("Stalker") === null && P.projectileFor("Reaper") === null);
t.ok("lookup: ranged hero with no LMB projectile actor gets the fallback shot", P.projectileFor("FarShot") === P.FALLBACK_PROJECTILE);
t.ok("lookup: ability = the hero's own ability projectile", P.abilityProjectileFor("Flex")?.obj.includes("Trickshot") === true);
t.ok("lookup: ability falls back to the LMB class", P.abilityProjectileFor("FireFox") === P.projectileFor("FireFox"));
t.ok("fallback: renders without a CosmeticsClass", P.FALLBACK_PROJECTILE.cosmetics === false);

// ---- 2. encoder
const hunt = P.projectileFor("Huntress")!;
const withCos = P.encodeProjectile(P.aimShot(hunt, [0, 0, 100], 0, [400, 0, 100], 1, 0x1001n, 1));
const fb = P.aimShot(P.FALLBACK_PROJECTILE, [0, 0, 100], 0, null, 1, 0x1001n, 1);
const noCos = P.encodeProjectile(fb);
t.ok("encoder: fallback spec carries no InstigatorCosmeticsAsset", fb.cosmeticsAsset === null);
t.ok("encoder: cosmetics handles 18-20 add bits only when present", withCos.bits > noCos.bits && noCos.bits > 0);

// ---- 3. slot ring
type C = { id: string; channels: Set<number>; exportedGuids: Set<bigint> };
const mk = (id: string): C => ({ id, channels: new Set(), exportedGuids: new Set() });
let now = 1_000_000;
const sent: Array<{ conn: string; ch: number; open?: boolean; close?: boolean; exports: number; must: number }> = [];
const proj = new P.Projectiles<C>({ sendBunch: (c, _b, o) => sent.push({ conn: c.id, ch: o.ch, open: o.open, close: o.close, exports: o.exports?.length ?? 0, must: o.mustBeMapped?.length ?? 0 }), log: () => {} }, () => now);
const A = mk("A"), B = mk("B");
const spec = P.aimShot(hunt, [0, 0, 100], 0, [400, 300, 100], 12.5, 0x1010n, 3);
t.ok("ring: one open per conn", proj.spawn(spec, [A, B]) === 0 && sent.filter((s) => s.open).length === 2);
t.ok("ring: first open exports projectile CDO + cosmetics class and must-maps both", sent[0]!.exports === 4 && sent[0]!.must === 2);
proj.spawn(spec, [A]);
t.ok("ring: exports once per conn; the next shot takes the next slot", sent[2]!.exports === 0 && sent[2]!.ch === P.PROJ_CH_BASE + 1);
now += P.lifetimeMs(spec) - 10; proj.tick();
t.ok("ring: nothing closes before the flight ends", !sent.some((s) => s.close));
now += 20; proj.tick();
t.ok("ring: closes on every conn after the flight", sent.filter((s) => s.close).length === 3 && proj.liveCount() === 0);
proj.spawn(spec, [A, B]); proj.dropConn(B); now += 5000; const before = sent.length; proj.tick();
t.ok("ring: a dropped conn gets no close", sent.slice(before).every((s) => s.conn === "A"));
now += 2000;
let got = 0; for (let i = 0; i < 200; i++) if (proj.spawn(spec, [A]) >= 0) got++;
t.eq("ring: rate limit per second", got, proj.perSec);
const fbConn = mk("F"); const fbSent = sent.length; now += 2000;
proj.spawn(fb, [fbConn]);
t.ok("ring: a fallback shot exports only its class and must-maps only it", sent[fbSent]!.exports === 2 && sent[fbSent]!.must === 1);

// ---- 4. aim
const a = P.aimShot(hunt, [0, 0, 50], 90, [3000, 0, 50], 1, 1n, 0);
t.ok("aim: flies the full class range toward the target", Math.abs(a.to[0] - hunt.range) < 1e-6 && a.to[1] === 0);
t.ok("aim: velocity = class speed, yaw faces the target", Math.abs(Math.hypot(a.velocity[0], a.velocity[1]) - hunt.speed) < 1e-6 && Math.abs(a.yaw) < 1e-9);
const b = P.aimShot(hunt, [0, 0, 50], 90, null, 1, 1n, 0);
t.ok("aim: no target -> along the caster's yaw", Math.abs(b.to[1] - hunt.range) < 1e-6 && Math.abs(b.to[0]) < 1e-6);
t.done();
