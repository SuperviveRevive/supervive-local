/**
 * projectiles.ts — server-spawned projectiles for bots and other players.
 *
 * Retail replicates every ability projectile as its own dynamic actor (ALokiProjectile subclasses, archetype = the BP's CDO).
 * A caster's own client predicts its own shots locally, so these go to every *other* connection that has the caster's hero
 * open. The client moves the projectile itself from SimpleProjectileMovement (anchor + velocity + anchor world time), so one
 * open bunch and one close bunch per shot is the whole wire cost.
 *
 * ALokiProjectile open payload (handles in the client's numbering; this layout was checked bit-for-bit against retail
 * traffic — those recordings are not part of this repository):
 *    1 bReplicateMovement (bool, 0)      5 RemoteRole (3-bit enum, 1)     13 Owner (object)      14 Role (3-bit enum, 3)
 *   15 Instigator (object)              17 TargetLocation (FVector, 3 doubles)
 *   18-20 CosmeticsClass + InstigatorCosmeticsAsset (hero shots only; minion shots carry none)
 *   22 TerrainHeightOffset (f32)
 *   24 SimpleProjectileMovement = FLokiProjectileMovementReplication NetSerialize:
 *        AnchorPosition Vector_NetQuantize (scale 1), AnchorTime f32, Velocity Vector_NetQuantize, TravelledDistance f32,
 *        ForwardFacingAccelerationMagnitude f32, bIsLobbed (32-bit UBOOL), GravityScale f32
 *   27 InstanceMaxDistance (f32)       30 TeamIndex (int32)
 * Speeds/ranges marked `measured: true` are what retail used for that class; the rest use a generic guess (`measured: false`).
 * Three tables: ROWS (each hero's LMB shot), ABILITY_ROWS (bot ability casts), FALLBACK_ROW (ranged heroes whose LMB is not a
 * projectile actor — hitscan/beam heroes — get a minion shot so a shot is never invisible).
 */
import { BitWriter } from "./bits.ts";
import { writeNewActor, writeQuantizedVector, writeContentBlock, writeNetGuid, GUID, type GuidExport } from "./protocol.ts";

export type V3 = [number, number, number];

export interface ProjectileClass {
  hero: string; pkg: string; obj: string; speed: number; range: number; measured: boolean; pkgGuid: bigint; guid: bigint;
  /** the hero's default cosmetics class for this projectile (handle 18 CosmeticsClass; retail always sends it for hero shots) */
  cosPkg: string; cosObj: string; cosPkgGuid: bigint; cosGuid: bigint;
  /** false = the class renders without a CosmeticsClass (retail minion projectiles carry none); handles 18-20 are not sent */
  cosmetics: boolean;
}

const H = "/Game/Loki/Characters/Heroes";
const ROWS: Array<[string, string, string, number, number, boolean]> = [
  // hero, projectile BP, default cosmetics BP, speed uu/s, range uu, measured (class pair + speed + range as retail used them)
  ["Huntress", `${H}/Huntress/Abilities/Bow/BP_Huntress_Arrow_ProjectileV2`, `${H}/Huntress/Cosmetics/Default/Abilities/Bow/BP_Huntress_LMB_Default`, 2909, 625, true],
  ["Sniper", `${H}/Sniper/Abilities/SniperShot/BP_HERO_Sniper_SniperShot_ProjectileV2`, `${H}/Sniper/Abilities/SniperShot/BP_SniperShot_ProjectileCosmetics_Default`, 4700, 1278, true],
  ["Storm", `${H}/Storm/Abilities/LMB/BP_Storm_LightningBolt_Projectile`, `${H}/Storm/Cosmetics/Default/Abilities/LMB/BP_Storm_LMB_Cosmetic_Default`, 3900, 1060, true],
  ["Freeze", `${H}/Freeze/Abilities/IceDart/BP_IceDart_Projectile`, `${H}/Freeze/Cosmetics/Default/Abilities/IceDart/BP_Freeze_IceDart_ProjectileCosmetics_Default`, 2600, 900, false],
  ["FireFox", `${H}/FireFox/Abilities/FireBolt/BP_FireBolt_Projectile`, `${H}/FireFox/Cosmetics/Default/Abilities/Firebolt/BP_FireBolt_ProjectileCosmetics_Default`, 3000, 1000, false],
  ["Void", `${H}/Void/Abilities/LostSoul/BP_LostSoul_Heavy_ProjectileV2`, `${H}/Void/Cosmetics/Default/Abilities/LostSoul/BP_Void_LostSoul_Heavy_ProjectileCosmetic_Default`, 2600, 1000, false],
  ["Assault", `${H}/Assault/Abilities/AssaultRifle/BP_HERO_Assault_AssaultRifle_Projectile_V2`, `${H}/Assault/Cosmetics/Default/AssaultRifle/BP_Assault_AssaultRifle_ProjectileCosmetics`, 4500, 1000, false],
  ["Gunner", `${H}/Gunner/Abilities/Minigun/BP_Gunner_Minigun_Projectile`, `${H}/Gunner/Abilities/Minigun/BP_Gunner_Minigun_ProjectileCosmetics_Default`, 4000, 900, false],
  ["ResHealer", `${H}/ResHealer/Abilities/MoonShot/BP_ResHealer_Moon_ProjectileV2`, `${H}/ResHealer/Cosmetics/Default/Abilities/MoonShot/BP_ResHealer_Moon_ProjectileCosmetics_Default`, 3000, 900, false],
  ["RocketJumper", `${H}/RocketJumper/Abilities/Rocket/BP_RocketJumper_RocketProjectile`, `${H}/RocketJumper/Cosmetics/Default/Abilities/Rocket_BasicAttack/BP_RocketJumper_LMB_cosmetic_Default`, 2500, 1000, false],
  ["BacklineHealer", `${H}/BacklineHealer/Abilities/WindShot/BP_Windshot_Projectile`, `${H}/BacklineHealer/Cosmetics/Default/Abilities/WindShot/BP_BacklineHealer_Default_Windshot_small_Cosmetic`, 3000, 900, false],
  ["BurstCaster", `${H}/BurstCaster/Abilities/LMB/BP_BurstCaster_LMB_Projectile_BeamRifle`, `${H}/BurstCaster/Cosmetics/Default/VFX/BPs/BP_BurstCaster_LMB_Projectile_Default`, 4000, 1000, false],
];
/** Bot ability shots (sim "bolt" / "barrage"): each hero's own non-LMB projectile, speed + range measured in retail
 *  (retail's own value for that archetype). */
const ABILITY_ROWS: Array<[string, string, string, number, number, boolean]> = [
  ["Flex", `${H}/Flex/Abilities/Trickshot/BP_Trickshot_Projectile`, `${H}/Flex/Cosmetics/Default/Abilities/Trickshot/BP_TrickshotProjectile_ProjectileCosmetics_Default`, 1400, 950, true],
  ["Freeze", `${H}/Freeze/Abilities/FreezeCannon/BP_FreezeCannon_LineProjectile`, `${H}/Freeze/Cosmetics/Default/Abilities/FreezeCannon/BP_FreezeCannon_ProjectileCosmetics_Default`, 2200, 621, true],
  ["Void", `${H}/Void/Abilities/VoidSnap/BP_VoidSnap_ProjectileV2`, `${H}/Void/Cosmetics/Default/Abilities/VoidSnap/BP_Void_VoidSnap_ProjectileCosmetic_Default`, 1900, 915, true],
  ["Huntress", `${H}/Huntress/Abilities/NetShot/BP_Huntress_NetShot_Projectile`, `${H}/Huntress/Cosmetics/Default/Abilities/NetShot/BP_Huntress_NetShot_ProjectileCosmetic_Default`, 2300, 1300, true],
];
/** Ranged heroes with no LMB projectile actor in 2.0.4 (hitscan / beam heroes such as FarShot — retail draws those with
 *  GameplayCues, which we do not replicate): a retail-measured minion shot that renders with no CosmeticsClass, so a shot is
 *  never invisible. Not the hero's own visual. LOKI_PROJ_FALLBACK=0 turns it off. */
const FALLBACK_ROW = ["*", "/Game/Loki/Characters/Minions/KaijuSniper/BP_Minion_Sniper_SniperShot_Leader_Projectile", "", 3000, 1325, true] as const;
export const MELEE_HEROES = new Set(["Ronin", "Stalker", "Wukong", "Reaper", "Earthtank", "ShieldBot", "Flex", "HookGuy", "Succubus"]);

const leaf = (pkg: string) => pkg.split("/").pop()!;
/** Static (odd) NetGUIDs: projectile package/CDO from 0xb0001, cosmetics package/class from 0xb2001. */
const mkClass = (base: bigint, cosBase: bigint) => ([hero, pkg, cos, speed, range, measured]: readonly [string, string, string, number, number, boolean], i: number): ProjectileClass => ({
  hero, pkg, obj: `Default__${leaf(pkg)}_C`, speed, range, measured,
  pkgGuid: base + BigInt(i) * 4n, guid: base + 2n + BigInt(i) * 4n,
  cosPkg: cos, cosObj: cos ? `${leaf(cos)}_C` : "", cosPkgGuid: cosBase + BigInt(i) * 4n, cosGuid: cosBase + 2n + BigInt(i) * 4n, cosmetics: !!cos,
});
export const PROJECTILE_CLASSES: ProjectileClass[] = ROWS.map(mkClass(0xb0001n, 0xb2001n));
export const ABILITY_PROJECTILE_CLASSES: ProjectileClass[] = ABILITY_ROWS.map(mkClass(0xb1001n, 0xb3001n));
export const FALLBACK_PROJECTILE: ProjectileClass = mkClass(0xb1801n, 0xb3801n)(FALLBACK_ROW, 0);
const FALLBACK = process.env.LOKI_PROJ_FALLBACK !== "0";
const BY_HERO = new Map(PROJECTILE_CLASSES.map((c) => [c.hero.toLowerCase(), c]));
const BY_HERO_ABILITY = new Map(ABILITY_PROJECTILE_CLASSES.map((c) => [c.hero.toLowerCase(), c]));
const isMelee = (heroId: string) => [...MELEE_HEROES].some((h) => h.toLowerCase() === heroId.toLowerCase());
/** The hero's LMB projectile; ranged heroes without one get the fallback shot, melee heroes nothing. */
export function projectileFor(heroId: string): ProjectileClass | null {
  return BY_HERO.get(heroId.toLowerCase()) ?? (FALLBACK && !isMelee(heroId) ? FALLBACK_PROJECTILE : null);
}
/** A bot ability shot: the hero's own measured ability projectile, else its LMB class / the fallback (ranged heroes only). */
export function abilityProjectileFor(heroId: string): ProjectileClass | null {
  return BY_HERO_ABILITY.get(heroId.toLowerCase()) ?? projectileFor(heroId);
}

export const PROJ_CH_BASE = Number(process.env.LOKI_PROJ_CH || 3000);
export const PROJ_SLOTS = Number(process.env.LOKI_PROJ_SLOTS || 384);
export const projectileGuid = (slot: number) => 0xb4000n + BigInt(slot) * 4n; // even = dynamic

export interface ProjectileSpec {
  cls: ProjectileClass;
  from: V3;
  yaw: number;
  to: V3;
  velocity: V3;
  anchorTime: number;
  owner: bigint;
  team: number;
  heightOffset: number;
  /** InstigatorCosmeticsAsset PrimaryAssetName (HeroCosmeticsBundle), e.g. "HuntressDefault"; omitted with the class when null */
  cosmeticsAsset: string | null;
  /** optional retail fields (defaults: Instigator = Owner, InstanceMaxDistance = class range, the rest 0) */
  instigator?: bigint; maxDistance?: number; travelled?: number; forwardAccel?: number; lobbed?: number; gravity?: number;
}

/** Aim a shot from `from` toward `target` (or along `yaw` when there is no target), flying the class range. */
export function aimShot(cls: ProjectileClass, from: V3, yaw: number, target: V3 | null, anchorTime: number, owner: bigint, team: number,
  cosmeticsAsset: string | null = `${cls.hero}Default`): ProjectileSpec {
  if (!cls.cosmetics) cosmeticsAsset = null;
  let dx = Math.cos((yaw * Math.PI) / 180), dy = Math.sin((yaw * Math.PI) / 180);
  // Retail TargetLocation is always the full range along the aim (Sniper 1278, Storm 1060, Huntress 787 in retail),
  // not the enemy's position: the target only sets the direction.
  const dist = cls.range;
  if (target) {
    const tx = target[0] - from[0], ty = target[1] - from[1], d = Math.hypot(tx, ty);
    if (d > 1) { dx = tx / d; dy = ty / d; }
  }
  const z = from[2];
  return {
    cls, from, yaw: (Math.atan2(dy, dx) * 180) / Math.PI,
    to: [from[0] + dx * dist, from[1] + dy * dist, z],
    velocity: [dx * cls.speed, dy * cls.speed, 0],
    anchorTime, owner, team, heightOffset: 128.8, cosmeticsAsset,
  };
}

/** Lifetime of a shot on the wire (flight to TargetLocation + a short tail so the impact plays). */
export function lifetimeMs(s: ProjectileSpec): number {
  const d = Math.hypot(s.to[0] - s.from[0], s.to[1] - s.from[1]);
  return Math.round((d / Math.max(1, s.cls.speed)) * 1000) + 250;
}

function enum3(w: BitWriter, v: number) { for (let i = 0; i < 3; i++) w.bit((v >> i) & 1); }

/** ALokiProjectile open payload (bDoChecksum + ascending handles + terminator). */
export function encodeProjectile(s: ProjectileSpec, withCosmetics = s.cosmeticsAsset !== null): BitWriter {
  const p = new BitWriter(1024);
  p.bit(false); // bDoChecksum
  p.packed32(1); p.bit(false);                    // bReplicateMovement
  p.packed32(5); enum3(p, 1);                     // RemoteRole = SimulatedProxy
  p.packed32(13); writeNetGuid(p, s.owner);       // Owner
  p.packed32(14); enum3(p, 3);                    // Role = Authority
  p.packed32(15); writeNetGuid(p, s.instigator ?? s.owner); // Instigator
  p.packed32(17); for (const v of s.to) p.double(v); // TargetLocation
  if (withCosmetics) {
    p.packed32(18); writeNetGuid(p, s.cls.cosGuid);                  // CosmeticsClass
    p.packed32(19); p.fname("HeroCosmeticsBundle");                 // InstigatorCosmeticsAsset.PrimaryAssetType
    p.packed32(20); p.fname(s.cosmeticsAsset ?? `${s.cls.hero}Default`); // InstigatorCosmeticsAsset.PrimaryAssetName
  }
  p.packed32(22); p.float(s.heightOffset);        // TerrainHeightOffset
  p.packed32(24);                                 // SimpleProjectileMovement
  writeQuantizedVector(p, ...s.from, 1);
  p.float(s.anchorTime);
  writeQuantizedVector(p, ...s.velocity, 1);
  p.float(s.travelled ?? 0); p.float(s.forwardAccel ?? 0); p.uint32(s.lobbed ?? 0); p.float(s.gravity ?? 0);
  p.packed32(27); p.float(s.maxDistance ?? s.cls.range); // InstanceMaxDistance
  p.packed32(30); p.int32(s.team);                // TeamIndex
  p.packed32(0);
  return p;
}

export interface ProjConn { channels: Set<number>; exportedGuids: Set<bigint> }
export interface ProjHost<C extends ProjConn> {
  sendBunch(conn: C, body: (w: BitWriter) => void, opts: { ch: number; open?: boolean; close?: boolean; reliable?: boolean; exports?: GuidExport[]; mustBeMapped?: bigint[] }): void;
  log(msg: string): void;
}

/**
 * Slot ring shared by every connection (slot -> channel PROJ_CH_BASE+slot and NetGUID projectileGuid(slot)), so one shot has
 * one id everywhere. A slot is reused only after its previous shot was closed on every connection; spawns beyond
 * LOKI_PROJ_PER_SEC (default 60) per second are dropped rather than stalling the ring.
 */
export class Projectiles<C extends ProjConn> {
  private next = 0;
  private live = new Map<number, { until: number; conns: Set<C> }>();
  private windowStart = 0; private windowCount = 0;
  readonly perSec = Number(process.env.LOKI_PROJ_PER_SEC || 60);
  stats = { spawned: 0, sends: 0, dropped: 0 };
  constructor(private host: ProjHost<C>, private now: () => number = () => Date.now()) {}

  /** Opens `s` on each of `conns`; returns the slot or -1 when rate-limited. */
  spawn(s: ProjectileSpec, conns: C[]): number {
    const t = this.now();
    if (t - this.windowStart >= 1000) { this.windowStart = t; this.windowCount = 0; }
    if (!conns.length) return -1;
    if (this.windowCount >= this.perSec) { this.stats.dropped++; return -1; }
    this.windowCount++;
    const slot = this.next; this.next = (this.next + 1) % PROJ_SLOTS;
    this.closeSlot(slot);
    const ch = PROJ_CH_BASE + slot, guid = projectileGuid(slot);
    const payload = encodeProjectile(s);
    const sent = new Set<C>();
    for (const conn of conns) {
      if (conn.channels.has(ch)) continue;
      conn.channels.add(ch);
      const exports: GuidExport[] = [];
      if (!conn.exportedGuids.has(s.cls.guid)) {
        conn.exportedGuids.add(s.cls.pkgGuid); conn.exportedGuids.add(s.cls.guid);
        exports.push({ guid: s.cls.pkgGuid, path: s.cls.pkg, outer: 0n }, { guid: s.cls.guid, path: s.cls.obj, outer: s.cls.pkgGuid });
      }
      if (s.cosmeticsAsset !== null && !conn.exportedGuids.has(s.cls.cosGuid)) {
        conn.exportedGuids.add(s.cls.cosPkgGuid); conn.exportedGuids.add(s.cls.cosGuid);
        exports.push({ guid: s.cls.cosPkgGuid, path: s.cls.cosPkg, outer: 0n }, { guid: s.cls.cosGuid, path: s.cls.cosObj, outer: s.cls.cosPkgGuid });
      }
      this.host.sendBunch(conn, (w) => {
        writeNewActor(w, guid, s.cls.guid, s.from, [0, s.yaw, 0], GUID.Level);
        writeContentBlock(w, true, true, payload.buffer(), payload.bits);
      }, { ch, open: true, reliable: true, exports, mustBeMapped: s.cosmeticsAsset !== null ? [s.cls.guid, s.cls.cosGuid] : [s.cls.guid] });
      sent.add(conn);
      this.stats.sends++;
    }
    this.live.set(slot, { until: t + lifetimeMs(s), conns: sent });
    this.stats.spawned++;
    return slot;
  }

  /** Closes every shot whose flight is over (call from the server tick). */
  tick() {
    const t = this.now();
    for (const [slot, l] of this.live) if (t >= l.until) this.closeSlot(slot);
  }

  /** A connection went away: forget it (its channels die with it). */
  dropConn(conn: C) { for (const l of this.live.values()) l.conns.delete(conn); }

  liveCount() { return this.live.size; }

  private closeSlot(slot: number) {
    const l = this.live.get(slot); if (!l) return;
    this.live.delete(slot);
    const ch = PROJ_CH_BASE + slot;
    for (const conn of l.conns) {
      if (!conn.channels.has(ch)) continue;
      conn.channels.delete(ch);
      this.host.sendBunch(conn, () => {}, { ch, close: true, reliable: true });
    }
  }
}
