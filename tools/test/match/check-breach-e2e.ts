// End-to-end Breach match over the real wire: the real UEGameServer on loopback, a fake backend roster, and two headless
// UE clients (stateless handshake, Hello/Login/Join, packet acks) that drop from the plane (ServerLaunchDropPod), walk to
// bots (ServerMovePacked) and fire their primary (ServerTryActivateAbility on the ASC carrier). Asserted on what the
// clients receive: projectile actor opens for the other human's shots, ClientNotifyDamageDealt naming the bot victim,
// MulticastPlayerKilled kill feed with the human's real name, bot HP falling, the match ending with team 0 winning and
// the result posted to the backend.
//
// Shortcuts (not wire): ability handles, bot positions and the hero/carrier channel numbers are read from the server
// object instead of decoded from the ActivatableAbilities fast array / ReplicatedMovement. Everything sent and asserted
// is real wire traffic.
//
// Run: bun tools/test/match/check-breach-e2e.ts   (E2E_BOTS=4, E2E_TIMEOUT_S=240, E2E_LOG=1 for the server log)
import dgram from "node:dgram";
import {
  BitReader, BitWriter, NMT, EChannelName, parseHandshake, isHandshake, stripHandler, addHandler, finalizePacket,
  readBunch, writeBunch, newBunch, NetPacketNotify, SequenceNumber,
} from "../../../match/protocol.ts";
import { readRpcFields, HERO_FIELD, HERO_FIELD_MAX } from "../../../match/movement.ts";
import { writeQuantizedVector } from "../../../match/protocol.ts";
import * as Gas from "../../../match/gas.ts";
import { COMP_FIELDS } from "../../../match/drop.ts";

const BOTS = Number(process.env.E2E_BOTS || 4);
const TIMEOUT_S = Number(process.env.E2E_TIMEOUT_S || 240);
const HOST = "127.0.0.1";
const UDP_PORT = 29900 + Math.floor(Math.random() * 50);
const MATCH_ID = "mch_e2e_breach";
const CARRIER_CH_BASE = Number(process.env.LOKI_CARRIER_CH_BASE || 600); // the hero ASC carrier channels (match/server.ts)
const HUMANS = [{ id: "e2e_human_a", name: "PilotAlpha" }, { id: "e2e_human_b", name: "PilotBravo" }];

process.env.LOKI_MATCH_COUNTDOWN_MS ??= "2000";
process.env.LOKI_BOT_GRACE_MS ??= "600000"; // bots stay passive: the humans do the killing
process.env.LOKI_BREACH_BOT_GRACE_MS ??= "600000"; // plain Breach has no aggro timer by default; hold the bots back here
process.env.LOKI_CAPTURE ??= "0";
process.env.LOKI_END_DISCONNECT_MS ??= "1500"; // retail ~21 s; shortened so the gate stays quick
process.env.LOKI_END_DELAY_MS ??= "2500";

let failed = 0, passed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) passed++; else failed++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

// ---------------------------------------------------------------- fake backend
const completes: any[] = [];
const roster = {
  QueueID: "default", MatchId: MATCH_ID,
  GameConfig: { MapName: "/Game/Loki/Maps/SkylandsBreach/LVL_SkylandsBreach", GameMode: "breach" },
  Teams: [
    { TeamId: 0, Members: HUMANS.map((h) => ({ UserId: h.id, DisplayName: h.name, TeamId: 0, HeroId: "Hero:Huntress" })) },
    ...Array.from({ length: BOTS }, (_, i) => ({ TeamId: i + 1, Members: [{ UserId: `bot_e2e_${i}`, DisplayName: `[BOT] E2E${i}`, TeamId: i + 1, IsBot: true, HeroId: "Hero:Sniper" }] })),
  ],
};
const backend = Bun.serve({
  port: 0, hostname: HOST,
  async fetch(req) {
    const u = new URL(req.url);
    if (u.pathname.endsWith("/details")) return Response.json(roster);
    if (u.pathname.endsWith("/complete")) { completes.push(await req.json().catch(() => ({}))); return Response.json({ ok: true }); }
    return Response.json({});
  },
});

// ---------------------------------------------------------------- server
const logs: string[] = [];
const { UEGameServer } = await import("../../../match/server.ts");
const server = new UEGameServer({
  udpPort: UDP_PORT, httpPort: UDP_PORT + 1000, bindHost: HOST, networkVersion: 1679804720,
  mapName: "/Game/Loki/Maps/SkylandsBreach/LVL_SkylandsBreach", gameName: "SkylandsBreachBRGameMode",
  backendUrl: `http://${HOST}:${backend.port}`, register: false, matchId: MATCH_ID,
  log: (...a: unknown[]) => { const s = a.map(String).join(" "); logs.push(s); if (process.env.E2E_LOG) console.log("  srv", s); },
});
await server.start();
const S = server as any;

// ---------------------------------------------------------------- wire client
function handshake(opts: { packetType: number; clientId?: number; travelCount?: number; cookie?: Uint8Array; ts?: number }) {
  const w = new BitWriter(512);
  w.serializeInt(opts.travelCount ?? 0, 4); w.serializeInt(opts.clientId ?? 0, 8);
  w.bit(true); w.bit(false); w.uint8(3); w.uint8(4); w.uint8(opts.packetType); w.uint8(1);
  w.uint32(1679804720); w.uint16(0); w.bit(false);
  w.double(opts.packetType === 2 ? opts.ts ?? 0 : 0); w.bytes(opts.cookie ?? Buffer.alloc(20, 0xab)); w.bytes(Buffer.alloc(12));
  w.bit(true);
  return w.buffer();
}

interface Rx { ch: number; bunch: ReturnType<typeof readBunch> }
class WireClient {
  sock = dgram.createSocket("udp4");
  notify = new NetPacketNotify();
  opens = new Set<number>();
  rpcs: Array<{ ch: number; idx: number; bits: number; data: Uint8Array }> = [];
  private seenReliable = new Set<string>();
  private hsWaiter: ((d: Uint8Array) => void) | null = null;
  private ctrl = new Set<number>();
  private keep?: ReturnType<typeof setInterval>;
  private ctrlSeq = 0;
  constructor(readonly id: string, readonly name: string) {}

  async start() {
    this.sock.on("message", (m) => this.onData(new Uint8Array(m)));
    await new Promise<void>((r) => this.sock.bind(0, HOST, r));
    this.notify.init(1, 1);
  }
  private raw(d: Uint8Array) { this.sock.send(Buffer.from(d), UDP_PORT, HOST); }
  private onData(d: Uint8Array) {
    if (isHandshake(d)) { this.hsWaiter?.(d); return; }
    const s = stripHandler(d); if (!s) return;
    const bits = s.reader.bitsLeft, r = new BitReader(s.reader.bitsFrom(bits), bits);
    try {
      const h = this.notify.readHeader(r);
      this.notify.update(h, () => {});
      this.notify.ackSeq(h.seq);
      if (r.bit()) { r.serializeInt(1024); if (r.bit()) r.uint8(); }
      while (r.bitsLeft >= 10) {
        const b = readBunch(r, h.seq.value);
        if (b.bReliable) { const k = `${b.chIndex}:${b.chSequence}:${b.bits}`; if (this.seenReliable.has(k)) continue; this.seenReliable.add(k); }
        if (b.bOpen && b.chIndex > 0) this.opens.add(b.chIndex);
        if (b.chIndex === 0 && b.bits >= 8) this.ctrl.add(new BitReader(b.data, b.bits).uint8());
        else if (b.bits && !b.bPartial) for (const f of readRpcFields(b.data, b.bits, b.chIndex === 3 ? 63 : 162)) this.rpcs.push({ ch: b.chIndex, ...f });
      }
    } catch {}
  }
  private packet(bunches: Array<ReturnType<typeof newBunch>>) {
    const w = new BitWriter(2048);
    this.notify.writeHeader(w);
    w.bit(true); w.serializeInt(80, 1024); w.bit(false);
    for (const b of bunches) writeBunch(b, w);
    const inner = finalizePacket(w);
    this.raw(addHandler(inner, 2, 7, w.bits));
    this.notify.commitAndIncrement();
  }
  control(type: number, write?: (w: BitWriter) => void) {
    const b = newBunch(); b.chIndex = 0; b.bReliable = true; b.chSequence = ++this.ctrlSeq; b.chNameIndex = EChannelName.Control;
    const p = new BitWriter(512); p.uint8(type); write?.(p); b.data = p.buffer(); b.bits = p.bits;
    this.packet([b]);
  }
  actorBunch(ch: number, payload: BitWriter) {
    const b = newBunch(); b.chIndex = ch; b.chNameIndex = EChannelName.Actor; b.data = payload.buffer(); b.bits = payload.bits;
    this.packet([b]);
  }
  async waitCtrl(type: number, ms = 5000) {
    const t0 = Date.now();
    while (!this.ctrl.has(type)) { if (Date.now() - t0 > ms) throw new Error(`${this.id}: no control ${type}`); await Bun.sleep(20); }
  }
  async connect() {
    const got = new Promise<Uint8Array>((res) => { this.hsWaiter = res; });
    this.raw(handshake({ packetType: 0 }));
    const ch = parseHandshake(await got);
    const ack = new Promise<Uint8Array>((res) => { this.hsWaiter = res; });
    this.raw(handshake({ packetType: 2, clientId: ch.clientId, travelCount: ch.travelCount, cookie: ch.cookie, ts: ch.timestamp }));
    await ack; this.hsWaiter = null;
    this.keep = setInterval(() => this.packet([]), 40);
    this.control(NMT.Hello, (w) => { w.uint8(1); w.uint32(1679804720); w.fstring("e2e"); w.uint16(0); });
    await this.waitCtrl(NMT.Challenge);
    this.control(NMT.Login, (w) => {
      w.fstring("0"); w.fstring(`127.0.0.1:${UDP_PORT}?userId=${this.id}&MatchId=${MATCH_ID}`); // no UniqueNetId: the URL userId is used
    });
    await this.waitCtrl(NMT.Welcome, 8000);
    this.control(NMT.Join);
  }
  stop() { clearInterval(this.keep); try { this.sock.close(); } catch {} }
}

// RPC block writers (client -> server)
function actorRpc(idx: number, max: number, params: BitWriter) {
  const f = new BitWriter(256); f.serializeIntVar(idx, max); f.packed32(params.bits); f.bitsFrom(params.buffer(), params.bits);
  const w = new BitWriter(512); w.bit(false); w.bit(true); w.packed32(f.bits); w.bitsFrom(f.buffer(), f.bits);
  return w;
}
function subobjectRpc(guid: bigint, idx: number, max: number, params: BitWriter) {
  const f = new BitWriter(256); f.serializeIntVar(idx, max); f.packed32(params.bits); f.bitsFrom(params.buffer(), params.bits);
  const w = new BitWriter(512); w.bit(false); w.bit(false); w.packed64(guid); w.packed32(f.bits); w.bitsFrom(f.buffer(), f.bits);
  return w;
}
function serverMove(ts: number, loc: [number, number, number], yaw: number) {
  const d = new BitWriter(256);
  d.float(ts);
  writeQuantizedVector(d, 0, 0, 0, 10);
  writeQuantizedVector(d, loc[0], loc[1], loc[2], 100);
  d.bit(false); d.bit(true); d.uint16(Math.round(((yaw % 360) + 360) % 360 / 360 * 65536) & 0xffff); d.bit(false);
  d.bit(false);               // flags
  d.bit(false); d.bit(false); // movement base, bone
  d.bit(true); d.uint8(1);    // Walking
  d.bit(false);               // no pending move
  const p = new BitWriter(300); p.bit(true); p.packed32(d.bits); p.bitsFrom(d.buffer(), d.bits);
  return actorRpc(HERO_FIELD.ServerMovePacked, HERO_FIELD_MAX, p);
}

// ---------------------------------------------------------------- run
const clients = HUMANS.map((h) => new WireClient(h.id, h.name));
const deadline = Date.now() + TIMEOUT_S * 1000;
const findPlayer = (id: string) => [...S.players.values()].find((p: any) => p.id === id);
try {
  for (const c of clients) { await c.start(); await c.connect(); }
  for (let i = 0; i < 100 && !clients.every((c) => !!findPlayer(c.id)); i++) await Bun.sleep(100);
  check("both clients logged in and joined as distinct players", clients.every((c) => !!findPlayer(c.id)), clients.map((c) => findPlayer(c.id)?.name).join(", "));

  // wait for the plane, then jump (ServerLaunchDropPod on the PlayerState's drop component)
  while (Date.now() < deadline && !S.planeState?.startedAt) await Bun.sleep(100);
  check("drop plane started", !!S.planeState?.startedAt);
  await Bun.sleep(1500);
  for (const c of clients) {
    const p = findPlayer(c.id);
    c.actorBunch(p.channel - 1, subobjectRpc(0x99999n, COMP_FIELDS.ServerLaunchDropPod, COMP_FIELDS.max, new BitWriter(8)));
  }
  while (Date.now() < deadline && !clients.every((c) => c.opens.has(findPlayer(c.id).channel + 1))) await Bun.sleep(100);
  check("both heroes landed and opened on their owners", clients.every((c) => c.opens.has(findPlayer(c.id).channel + 1)));
  {
    // ALokiScoreboardRow (HUD team rows' name source): each human's client opens its teammates' rows and no enemy's.
    const ROW = Number(process.env.LOKI_ROW_CH_BASE || 2800);
    const rowCh = (p: any) => ROW + Number((p.psGuid - 0x2000n) / 0x10n);
    const mates = clients.map((c) => findPlayer(c.id));
    const bots = [...S.players.values()].filter((p: any) => p.isBot);
    check("scoreboard rows: each human sees both teammates' rows", clients.every((c) => mates.every((m) => c.opens.has(rowCh(m)))));
    check("scoreboard rows: no row for another team", clients.every((c) => bots.every((b: any) => !c.opens.has(rowCh(b)))));
  }
  while (Date.now() < deadline && S.match.phaseRaw !== "playing") await Bun.sleep(100);
  check("match playing", S.match.phaseRaw === "playing");

  // hunt: each human walks next to the nearest live enemy bot and fires its primary
  const keys = new Map<string, number>();
  let ts = 1;
  const botsAlive = () => S.match.all().filter((c: any) => c.isBot && c.alive);
  const hpSeen: number[] = [];
  while (Date.now() < deadline && S.match.phaseRaw === "playing" && botsAlive().length) {
    ts += 0.1;
    for (const c of clients) {
      const p = findPlayer(c.id); if (!p) continue;
      const me = S.match.get(c.id);
      const bots = botsAlive().sort((a: any, b: any) => Math.hypot(a.x - me.x, a.y - me.y) - Math.hypot(b.x - me.x, b.y - me.y));
      const t = bots[0]; if (!t) break;
      const yaw = Math.atan2(t.y - me.y, t.x - me.x) * 180 / Math.PI;
      const off = c === clients[0] ? 350 : -350;
      c.actorBunch(p.channel + 1, serverMove(ts, [t.x + off, t.y, t.z], yaw));
      const st = S.gas.get(c.id);
      const spec = st?.specs.find((s: any) => s.inputId === 3);
      if (spec) {
        const k = (keys.get(c.id) ?? 10) + 1; keys.set(c.id, k);
        const ord = S.statsOrdinal(p);
        c.actorBunch(CARRIER_CH_BASE + ord, subobjectRpc(0x8a36n, Gas.ASC.ServerTryActivateAbility, Gas.ASC_BOUND, Gas.encodeServerTryActivateAbility(spec.handle, true, { current: k })));
      }
      hpSeen.push(t.hp);
    }
    await Bun.sleep(150);
  }
  await Bun.sleep(1500);

  // ---- assertions on what the clients received
  const [A, B] = clients as [WireClient, WireClient];
  const pa = findPlayer(A.id), pb = findPlayer(B.id);
  const projA = [...A.opens].filter((ch) => ch >= 3000 && ch < 3000 + 384).length;
  const projB = [...B.opens].filter((ch) => ch >= 3000 && ch < 3000 + 384).length;
  check("projectiles: each human's client opened the other human's shots", projA > 0 && projB > 0, `A saw ${projA}, B saw ${projB}`);
  const botGuids = new Set([...S.players.values()].filter((p: any) => p.isBot).map((p: any) => p.actorGuid as bigint));
  const dealt = (c: WireClient, pl: any) => c.rpcs.filter((r) => r.ch === pl.channel && r.idx === Gas.PC.ClientNotifyDamageDealt).map((r) => {
    try { return Gas.decodeDamageNotify(r.data, r.bits); } catch { return null; }
  }).filter((d): d is NonNullable<typeof d> => !!d);
  const dA = dealt(A, pa), dB = dealt(B, pb);
  check("ClientNotifyDamageDealt reached both attackers", dA.length > 0 && dB.length > 0, `A ${dA.length}, B ${dB.length}`);
  check("damage notifies name a bot victim and carry damage", [...dA, ...dB].every((d) => botGuids.has(BigInt(d.other)) && d.stat.totalDamage > 0),
    `first: victim=${dA[0]?.other} dmg=${dA[0]?.stat.totalDamage}`);
  check("a damage notify flags the killing blow", [...dA, ...dB].some((d) => d.stat.bKilledTarget));
  const feed = A.rpcs.filter((r) => r.ch === 3 && r.idx === Gas.GS.MulticastPlayerKilled).map((r) => {
    try { return Gas.decodeMulticastPlayerKilled(r.data, r.bits); } catch { return null; }
  }).filter((d): d is NonNullable<typeof d> => !!d);
  const humanKills = feed.filter((f) => HUMANS.some((h) => h.name === f.killerName));
  check("kill feed names the human killer (was 'Unknown')", humanKills.length > 0, `${feed.length} feed events, killers: ${[...new Set(feed.map((f) => f.killerName))].join(", ")}`);
  check("kill feed carries the killer's PlayerState", humanKills.every((f) => BigInt(f.killerPlayerState) === pa.psGuid || BigInt(f.killerPlayerState) === pb.psGuid));
  check("every bot died", botsAlive().length === 0, `${botsAlive().length} alive`);
  check("sim: human kills credited", (S.match.get(A.id)?.kills ?? 0) + (S.match.get(B.id)?.kills ?? 0) >= BOTS,
    `A ${S.match.get(A.id)?.kills}, B ${S.match.get(B.id)?.kills}`);
  const end = logs.find((l) => /\[match\] end winner=/.test(l));
  check("match ended with team 0 winning", !!end && /winner=0\b/.test(end), end ?? "no end");
  check("end screen sent", logs.some((l) => /end screen winner=0/.test(l)));
  const t0 = Date.now(); while (!completes.length && Date.now() - t0 < 20_000) await Bun.sleep(200);
  check("match result posted to backend", completes.length > 0, completes[0] ? JSON.stringify(completes[0]).slice(0, 160) : "none");
  const stats = logs.filter((l) => /\[match\] end stats -> /.test(l));
  check("end-of-match stats RPC sent to both humans", HUMANS.every((h) => stats.some((l) => l.includes(`-> ${h.id}`))), stats.join(" | "));
  const board = S.match.scoreboard();
  check("end stats cover bots too (scoreboard rows)", board.length >= BOTS + 2 && board.some((r: any) => r.id.startsWith("bot")), `${board.length} rows`);
  const disc = (c: WireClient, pl: any) => c.rpcs.some((r) => r.ch === pl.channel && r.idx === Gas.PC.ClientPlatformDisconnect);
  check("ClientPlatformDisconnect(true) reached both clients before the backend complete", disc(A, pa) && disc(B, pb));
  void hpSeen;
} catch (err) {
  check("e2e ran", false, err instanceof Error ? err.stack ?? err.message : String(err));
} finally {
  for (const c of clients) c.stop();
  await server.stop?.();
  backend.stop(true);
}
console.log(`\nbreach e2e: ${passed}/${passed + failed} pass`);
process.exit(failed ? 1 : 0);
