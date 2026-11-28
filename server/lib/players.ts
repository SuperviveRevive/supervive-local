// Per-player loadout and ownership. The Local Edition has no shop and no economy: every asset in the
// catalog generated from your own install is owned by everyone.
import { collection, save } from "./store.ts";
import { allEntries, catalog, CLIENT_BUILD, defaultHero, defaultSkinFor } from "./catalog.ts";
import { nowIso } from "./http.ts";

type Loadout = {
  version: number; hero: string; skins: Record<string, string>; chromas: Record<string, string>;
  emotes: string[]; titles: string[]; slots: { Slot: string; Asset: string }[]; lobbyPlatform: string;
  clientProfile: Record<string, unknown>;
};
const db = collection("players", { byId: {} as Record<string, Loadout> });

export function loadoutOf(uid: string): Loadout {
  let l = db.byId[uid];
  if (!l) {
    const hero = defaultHero();
    l = db.byId[uid] = { version: 1, hero, skins: hero ? { [hero]: defaultSkinFor(hero) } : {}, chromas: {}, emotes: [], titles: [], slots: [], lobbyPlatform: "", clientProfile: {} };
    save("players");
  }
  return l;
}

export function changed(uid: string) { loadoutOf(uid).version++; save("players"); }

export function rememberHero(uid: string, hero: string, skin: string) {
  const l = loadoutOf(uid);
  if (hero) l.hero = hero;
  if (hero && skin) l.skins[hero] = skin;
  changed(uid);
}

export function personalization(uid: string) {
  const l = loadoutOf(uid);
  return {
    ID: uid, PlayerID: uid, Version: l.version, Token: `p-${uid}-${l.version}`, IsAnonymous: false,
    HeroCosmeticsBundlePreferences: { ...l.skins }, LuxeSkinChromaPreferences: { ...l.chromas },
    LobbyPlatformPreference: l.lobbyPlatform, EmoteIDs: [...l.emotes], TitleIDs: [...l.titles], SlotCosmeticsEntries: [...l.slots],
  };
}

/** Every spelling of every catalog asset, marked owned. */
export function inventory(uid: string) {
  const l = loadoutOf(uid);
  const ids = [...new Set(allEntries().flatMap((e) => e.ids))];
  return {
    PlayerID: uid, Version: l.version, ETag: `inv-${ids.length}-${l.version}`,
    AssetEntries: ids.map((AssetID) => ({ AssetID, IsFree: true, IsOwned: true, IsDefault: true, IsPremiumBenefit: false, EntitlementIDs: [], AdditionalDetails: {} })),
  };
}

export function heroesOut(uid: string) {
  // Shape taken from a recorded retail response (GET /storefront/heroes, 2026-01-04):
  //   {"Etag":"11525346198925753232","Heroes":["hero:alchemist","hero:wukong", ...]}
  // Retail sends lowercase ids and exactly two fields. We used to add UnlockedHeroes,
  // PlayerID and Version, and capitalise the type — none of which retail ever sent.
  const ids = catalog().heroes.flatMap((h) => h.ids).map((id) => id.toLowerCase());
  void uid;
  return { Etag: String(ids.length), Heroes: ids };
}

/** The content manifest.
 *
 *  Shape and semantics taken from a recorded retail response
 *  (GET /content-service/manifest/release2.4.live-156430-shipping?nonEnabledOnly=true, 2026-01-04):
 *
 *    {"ID":"release2.4.live-156430-shipping","ETag":"9524824152353104673","Version":1826,
 *     "CurrentPatchVersion":"2.4","PatchVersions":[...],"CurrentSeason":"season:s2",
 *     "Heroes":{}, "Items":{68}, "Emotes":{36}, "HeroCosmeticsBundles":{11}, ...}
 *
 *  nonEnabledOnly=true really does mean "only the exceptions": retail answered with
 *  Heroes {} and listed just the 132 assets that were hidden / ownedonly / disabled.
 *  Every Status seen was "hidden", "ownedonly" or "disabled" — never "Enabled".
 *  So the client does NOT build its roster from this call, and an empty answer is correct
 *  when nothing is restricted, which is always true for a Local Edition that unlocks all.
 *
 *  Retail ids, types and names are all lowercase, and AssetPath points at the generated
 *  class (".BP_Foo_C"), not the asset (".BP_Foo"). */
const RETAIL_PATCH_VERSIONS = [
  "0.16", "0.17", "0.18", "0.18.1", "0.19", "0.20", "0.21", "0.22", "0.23", "0.24", "0.25", "0.26",
  "0.27", "0.28", "0.29", "0.30", "0.31", "0.32", "1.0", "1.1", "1.2", "1.3", "1.4", "1.5",
  "2.0", "2.1", "2.2", "2.3", "2.4", "2.5", "2.6", "3.0",
];

function manifestHead(c: ReturnType<typeof catalog>) {
  return {
    ID: CLIENT_BUILD, ETag: `local-${c.generatedAt}`, Version: 1826,
    CurrentPatchVersion: "2.4", PatchVersions: RETAIL_PATCH_VERSIONS, CurrentSeason: "season:s2",
  };
}

const EMPTY_COLLECTIONS = {
  Heroes: {}, Items: {}, Minions: {}, Emotes: {}, GameFeatures: {}, HeroCosmeticsBundles: {},
  Missions: {}, MissionPools: {}, PlayerTitles: {}, SlotCosmetics: {}, GameAugments: {},
  LobbyPlatforms: {}, LoginReward: {}, EventTrack: {}, HeroMastery: {}, ProgressionTracks: {},
  StoreOffers: {}, ExchangeTokens: {}, Powers: {}, Seasons: {}, Capsules: {}, ArmoryCraftOffers: {},
  Equipment: {},
};

/** Nothing is restricted locally, so the "exceptions only" answer is empty. */
export function nonEnabledManifest() {
  return { ...manifestHead(catalog()), ...EMPTY_COLLECTIONS, LastUpdated: nowIso() };
}

/** The full listing, for the unfiltered call. */
export function contentManifest() {
  const c = catalog();
  const map = (list: typeof c.heroes) => Object.fromEntries(list.flatMap((e) => e.ids.map((id) => {
    const name = id.slice(e.type.length + 1).toLowerCase();
    const type = e.type.toLowerCase();
    return [`${type}:${name}`, {
      PrimaryAssetType: type, PrimaryAssetName: name,
      // retail points at the generated class
      AssetPath: /_C$/.test(e.path) ? e.path : `${e.path}_C`,
      Status: "enabled", IsDefault: (e as { isDefault?: boolean }).isDefault ?? true, IsFree: true,
    }];
  })));
  return {
    ...manifestHead(c), ...EMPTY_COLLECTIONS,
    Heroes: map(c.heroes), HeroCosmeticsBundles: map(c.heroCosmetics), Emotes: map(c.emotes),
    PlayerTitles: map(c.titles), SlotCosmetics: map(c.slotCosmetics), LobbyPlatforms: map(c.lobbyPlatforms),
    LastUpdated: nowIso(),
  };
}
