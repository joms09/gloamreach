/* =============================================================================
   GLOAMREACH: a single-file React action MMORPG (HTML5 canvas, no other deps)
   Up to 16 players share a world. Alone or offline, simulated players fill in.
   =============================================================================

   CLOUD SAVES AND MULTIPLAYER (Supabase, optional)
   ------------------------------------------------
   1. Run this once in your Supabase project's SQL editor:

      create table if not exists public.mmorpg_saves (
        save_slot   text primary key,
        data        jsonb not null,
        updated_at  timestamptz not null default now()
      );
      alter table public.mmorpg_saves enable row level security;
      drop policy if exists "slot read"   on public.mmorpg_saves;
      drop policy if exists "slot insert" on public.mmorpg_saves;
      drop policy if exists "slot update" on public.mmorpg_saves;
      create policy "slot read"   on public.mmorpg_saves for select to anon
        using (save_slot = (current_setting('request.headers', true)::json ->> 'x-save-slot'));
      create policy "slot insert" on public.mmorpg_saves for insert to anon
        with check (save_slot = (current_setting('request.headers', true)::json ->> 'x-save-slot'));
      create policy "slot update" on public.mmorpg_saves for update to anon
        using (save_slot = (current_setting('request.headers', true)::json ->> 'x-save-slot'));
      grant select, insert, update on public.mmorpg_saves to anon;

   2. Fill in the three constants below (or use Settings > Cloud sync in the game).

   The anon (or publishable) key is public by design. Never use a secret key here. The policies above only ever expose the one
   row whose save_slot the client already knows, and slots are long
   random IDs.

   DEFAULT_SAVE_SLOT: "auto" gives every player a separate save of their own. Any
   other value makes everyone who opens the page share that one save.

   DEFAULT_RELAY_URL: address of the small WebSocket relay in /server. Supabase counts
   every delivered copy of a message and its Free plan stops at 100 a second, so without
   the relay movement gets choppier as more people join. Leave it empty to use Supabase alone.
   ============================================================================= */
import React, { useState, useEffect, useLayoutEffect, useRef, useMemo, useCallback, useSyncExternalStore } from "react";

const DEFAULT_SUPABASE_CONFIG = { url: "https://uxbtuikhzevdknonlzee.supabase.co", anonKey: "sb_publishable_tjTwpozNws51rT_7ZTFfKw_NfsCihyn" };
const DEFAULT_SAVE_SLOT = "auto";
const DEFAULT_RELAY_URL = "wss://gloamreach-relay.onrender.com";
const DEFAULT_SUPABASE_URL = DEFAULT_SUPABASE_CONFIG.url,
  DEFAULT_SUPABASE_ANON_KEY = DEFAULT_SUPABASE_CONFIG.anonKey;

/* ============================ 1. UTILITIES ================================= */

const TAU = Math.PI * 2;
const TILT = 0.62; // vertical squash of the ground plane (2.5D camera)
const CHUNK = 512; // world units per terrain chunk
const STEP = 1 / 60; // fixed simulation timestep, independent of render FPS

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const lerp = (a, b, t) => a + (b - a) * t;
const damp = (a, b, rate, dt) => lerp(a, b, 1 - Math.exp(-rate * dt));
const smooth = (a, b, x) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
const hyp = (x, y) => Math.sqrt(x * x + y * y);
const d2 = (ax, ay, bx, by) => (ax - bx) * (ax - bx) + (ay - by) * (ay - by);
const dist = (a, b) => hyp(a.x - b.x, a.y - b.y);
const angDiff = (a, b) => {
  let d = (b - a) % TAU;
  if (d > Math.PI) d -= TAU;
  if (d < -Math.PI) d += TAU;
  return d;
};
const easeOut = (t) => 1 - (1 - t) * (1 - t) * (1 - t);
const easeInOut = (t) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);
const R = Math.random;
const rnd = (a, b) => a + R() * (b - a);
const irnd = (a, b) => Math.floor(rnd(a, b + 1));
const pick = (arr, r = R) => arr[Math.floor(r() * arr.length)];
const chance = (p) => R() < p;
const uid = () => Date.now().toString(36) + Math.floor(R() * 1e9).toString(36);

function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function hash2(x, y, s) {
  let h = Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263) ^ Math.imul(s | 0, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
const seedOf = (x, y, s) => Math.floor(hash2(x, y, s) * 4294967295);
function vnoise(x, y, s) {
  const xi = Math.floor(x),
    yi = Math.floor(y);
  let fx = x - xi,
    fy = y - yi;
  fx = fx * fx * (3 - 2 * fx);
  fy = fy * fy * (3 - 2 * fy);
  const a = hash2(xi, yi, s),
    b = hash2(xi + 1, yi, s),
    c = hash2(xi, yi + 1, s),
    d = hash2(xi + 1, yi + 1, s);
  return a + (b - a) * fx + (c - a) * fy + (a - b - c + d) * fx * fy;
}
function fbm(x, y, s, oct = 3) {
  let v = 0,
    a = 0.5,
    n = 0;
  for (let i = 0; i < oct; i++) {
    v += vnoise(x, y, s + i * 17) * a;
    n += a;
    a *= 0.5;
    x = x * 2.03 + 11.3;
    y = y * 2.03 + 7.7;
  }
  return v / n;
}
/* Fast stable string hash, used to skip cloud pushes when nothing changed. */
function strHash(str) {
  let h1 = 0xdeadbeef,
    h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}
const fmt = (n) => {
  n = Math.round(n);
  if (n >= 1e9) return (n / 1e9).toFixed(2) + "B";
  if (n >= 1e6) return (n / 1e6).toFixed(2) + "M";
  if (n >= 1e4) return (n / 1e3).toFixed(1) + "K";
  return n.toLocaleString("en-US");
};
const mmss = (s) => {
  s = Math.max(0, s);
  const m = Math.floor(s / 60),
    q = Math.floor(s % 60);
  return m + ":" + (q < 10 ? "0" : "") + q;
};

const hex = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
const rgba = (h, a) => {
  const c = typeof h === "string" ? hex(h) : h;
  return `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${a})`;
};
const mixHex = (a, b, t) => {
  const x = hex(a),
    y = hex(b);
  return (
    "#" +
    [0, 1, 2]
      .map((i) =>
        Math.round(lerp(x[i], y[i], t))
          .toString(16)
          .padStart(2, "0")
      )
      .join("")
  );
};

function mkCanvas(w, h) {
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.ceil(w));
  c.height = Math.max(1, Math.ceil(h));
  return c;
}
/* Rounded rectangle path that also works on older WebKit. */
function rr(g, x, y, w, h, r) {
  r = Math.min(r, w / 2, h / 2);
  g.beginPath();
  g.moveTo(x + r, y);
  g.arcTo(x + w, y, x + w, y + h, r);
  g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r);
  g.arcTo(x, y, x + w, y, r);
  g.closePath();
}
function poly(g, pts) {
  g.beginPath();
  g.moveTo(pts[0], pts[1]);
  for (let i = 2; i < pts.length; i += 2) g.lineTo(pts[i], pts[i + 1]);
  g.closePath();
}

/* localStorage that never throws (private mode, sandboxed frames, quota). */
const store = {
  mem: {},
  get(k) {
    try {
      const v = window.localStorage.getItem(k);
      return v === null ? (k in this.mem ? this.mem[k] : null) : v;
    } catch (e) {
      return k in this.mem ? this.mem[k] : null;
    }
  },
  set(k, v) {
    this.mem[k] = v;
    try {
      window.localStorage.setItem(k, v);
      return true;
    } catch (e) {
      return false;
    }
  },
  del(k) {
    delete this.mem[k];
    try {
      window.localStorage.removeItem(k);
    } catch (e) {
      /* unavailable */
    }
  },
  json(k, d) {
    try {
      const v = this.get(k);
      return v ? JSON.parse(v) : d;
    } catch (e) {
      return d;
    }
  },
};

/* Tiny observable value. The engine writes, React reads via useSignal(). */
class Signal {
  constructor(v) {
    this.v = v;
    this.subs = new Set();
    this.get = () => this.v;
    this.subscribe = (f) => {
      this.subs.add(f);
      return () => this.subs.delete(f);
    };
  }
  set(v) {
    if (Object.is(v, this.v)) return;
    this.v = v;
    for (const f of [...this.subs]) f();
  }
  bump() {
    this.set((this.v | 0) + 1);
  }
}
const useSignal = (s) => useSyncExternalStore(s.subscribe, s.get, s.get);

const IS_APPLE_TOUCH =
  typeof navigator !== "undefined" &&
  (/iPhone|iPod|iPad/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1));
const COARSE = typeof window !== "undefined" && !!window.matchMedia && window.matchMedia("(pointer: coarse)").matches;
const REDUCED_MOTION =
  typeof window !== "undefined" && !!window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/* ============================ 2. GAME DATA ================================= */

const MAX_LEVEL = 30;
const ZONES = {
  hub: { name: "Lanternrest Sanctuary", sub: "Safe haven", color: "#ffcf87", min: 1, max: 1 },
  woods: { name: "Whispering Woods", sub: "The trees remember", color: "#7fe3b4", min: 1, max: 10, ang: Math.PI * 0.8 },
  ash: { name: "The Ashlands", sub: "Where the sky burned down", color: "#ff8b52", min: 9, max: 20, ang: Math.PI * 0.14 },
  cavern: { name: "Crystal Caverns", sub: "Light without a sun", color: "#9d8bff", min: 18, max: 30, ang: -Math.PI * 0.5 },
  rift: { name: "Mythic Rift", sub: "Hold the line", color: "#e07bff", min: 1, max: 99 },
};
const ZONE_KEYS = ["woods", "ash", "cavern"];

const RARITY = [
  { name: "Common", color: "#d8d4cc", glow: "#b9b4aa", aff: 0, mul: 1.0, w: 54 },
  { name: "Uncommon", color: "#5fd46a", glow: "#3fae4c", aff: 1, mul: 1.08, w: 30 },
  { name: "Rare", color: "#5aa2ff", glow: "#2f78e6", aff: 2, mul: 1.18, w: 11.5 },
  { name: "Epic", color: "#c07bff", glow: "#9340ea", aff: 3, mul: 1.3, w: 3.8 },
  { name: "Legendary", color: "#ff9a3d", glow: "#ff7410", aff: 4, mul: 1.45, w: 0.7 },
];

/* ---- Classes ---- */
const CLASSES = {
  bladeweaver: {
    name: "Bladeweaver",
    res: "Rage",
    resColor: "#ff5a3c",
    main: "str",
    role: "Melee, relentless",
    line: "Twin blades, no shield. Every wound you deal feeds the next one.",
    base: { str: 9, agi: 6, int: 2, vit: 8 },
    grow: { str: 2.2, agi: 1.1, int: 0.3, vit: 1.7 },
    hp: 150,
    hpLvl: 17,
    speed: 236,
    color: "#ff5f52",
    accent: "#ffd2a8",
    dmg: "phys",
    abilities: ["twinfang", "crescent", "whirl", "leap", "oath", "tempest"],
    weapons: ["Twinblades", "Greatsword", "Falchions", "War Sabres"],
    wear: { armor: ["Cuirass", "Hauberk"], helm: ["Greathelm", "Visor"], boots: ["Sabatons", "Warboots"] },
  },
  pyromancer: {
    name: "Pyromancer",
    res: "Mana",
    resColor: "#4d8dff",
    main: "int",
    role: "Ranged, explosive",
    line: "Calls down embers, comets and worse. Stand far back and point.",
    base: { str: 2, agi: 5, int: 10, vit: 6 },
    grow: { str: 0.3, agi: 1.0, int: 2.4, vit: 1.3 },
    hp: 118,
    hpLvl: 13,
    speed: 226,
    color: "#ff8a2b",
    accent: "#ffe08a",
    dmg: "fire",
    abilities: ["bolt", "fireball", "ring", "meteor", "ward", "cataclysm"],
    weapons: ["Staff", "Scepter", "Emberwand", "Runestave"],
    wear: { armor: ["Robes", "Vestments"], helm: ["Circlet", "Hood"], boots: ["Slippers", "Treads"] },
  },
  shadowstalker: {
    name: "Shadowstalker",
    res: "Energy",
    resColor: "#f2d14b",
    main: "agi",
    role: "Mobile, precise",
    line: "Knives from nowhere. By the time they turn around, you have left.",
    base: { str: 3, agi: 10, int: 3, vit: 6 },
    grow: { str: 0.4, agi: 2.4, int: 0.5, vit: 1.4 },
    hp: 124,
    hpLvl: 14,
    speed: 248,
    color: "#a673ff",
    accent: "#7ff0c8",
    dmg: "shadow",
    abilities: ["knives", "fan", "step", "snare", "vanish", "thousand"],
    weapons: ["Daggers", "Kris Pair", "Shortblades", "Talons"],
    wear: { armor: ["Jerkin", "Leathers"], helm: ["Cowl", "Mask"], boots: ["Striders", "Softboots"] },
  },
};
const CLASS_KEYS = Object.keys(CLASSES);

/* ---- Abilities. aim: dir = skillshot, point = ground target, self = around you ---- */
const ABILITIES = {
  twinfang: {
    name: "Twinfang Slash",
    cd: 0.42,
    cost: 0,
    lvl: 1,
    aim: "dir",
    basic: true,
    desc: "Sweep both blades for 100% power. Every third swing is a wide 165% finisher. Builds 7 Rage per hit.",
  },
  crescent: {
    name: "Crescent Wave",
    cd: 1.2,
    cost: 20,
    lvl: 1,
    aim: "dir",
    desc: "Launch a flying arc that cuts through everything in its path for 175% power.",
  },
  whirl: {
    name: "Whirling Steel",
    cd: 5,
    cost: 30,
    lvl: 2,
    aim: "self",
    desc: "Spin for 1.2 sec, striking all nearby enemies for 55% power several times. You can move while spinning.",
  },
  leap: {
    name: "Sundering Leap",
    cd: 8,
    cost: 0,
    lvl: 4,
    aim: "point",
    range: 340,
    desc: "Leap to the target spot and slam for 260% power, stunning for 1 sec. Grants 15 Rage.",
  },
  oath: { name: "Blood Oath", cd: 18, cost: 0, lvl: 6, aim: "self", desc: "For 7 sec gain 12% Lifesteal, 25% Haste and 15% damage." },
  tempest: {
    name: "Blade Tempest",
    cd: 50,
    cost: 0,
    lvl: 8,
    aim: "self",
    ult: true,
    desc: "Six spectral blades orbit you for 8 sec, shredding anything close and lancing out at distant foes.",
  },

  bolt: {
    name: "Cinder Bolt",
    cd: 0.45,
    cost: 0,
    lvl: 1,
    aim: "dir",
    basic: true,
    desc: "Hurl a quick ember for 95% power that sets the target burning. Restores 3 Mana per hit.",
  },
  fireball: {
    name: "Fireball",
    cd: 1.5,
    cost: 18,
    lvl: 1,
    aim: "dir",
    desc: "A roaring sphere that explodes for 200% power and burns for 80% more over 4 sec.",
  },
  ring: {
    name: "Searing Ring",
    cd: 7,
    cost: 24,
    lvl: 2,
    aim: "self",
    desc: "Fire erupts outward for 190% power, knocking enemies back and igniting them.",
  },
  meteor: {
    name: "Meteor",
    cd: 9,
    cost: 30,
    lvl: 4,
    aim: "point",
    range: 480,
    desc: "Mark a spot. A moment later a meteor lands there for 420% power and stuns for 0.8 sec.",
  },
  ward: {
    name: "Phoenix Ward",
    cd: 16,
    cost: 20,
    lvl: 6,
    aim: "self",
    desc: "Shield yourself for 28% of max health for 6 sec. Enemies near the shield burn.",
  },
  cataclysm: {
    name: "Cataclysm",
    cd: 50,
    cost: 0,
    lvl: 8,
    aim: "point",
    range: 460,
    ult: true,
    desc: "Open the sky. Sixteen meteors hammer the area for 200% power each.",
  },

  knives: {
    name: "Umbral Knives",
    cd: 0.36,
    cost: 0,
    lvl: 1,
    aim: "dir",
    basic: true,
    desc: "Throw a pair of knives for 55% power each. Restores 2 Energy per hit.",
  },
  fan: {
    name: "Venom Fan",
    cd: 2.4,
    cost: 30,
    lvl: 1,
    aim: "dir",
    desc: "Throw seven poisoned knives in a wide fan for 75% power each, plus 100% poison over 5 sec.",
  },
  step: {
    name: "Shadowstep",
    cd: 6,
    cost: 15,
    lvl: 2,
    aim: "point",
    range: 360,
    desc: "Blink to your target and strike for 220% power. Your next hit always crits.",
  },
  snare: {
    name: "Umbral Snare",
    cd: 10,
    cost: 25,
    lvl: 4,
    aim: "point",
    range: 420,
    desc: "Throw a trap that roots enemies for 1.8 sec, then erupts for 300% power.",
  },
  vanish: {
    name: "Vanish",
    cd: 16,
    cost: 0,
    lvl: 6,
    aim: "self",
    desc: "Fade for 3 sec: enemies lose you, you move 40% faster, and your next hit crits for double damage.",
  },
  thousand: {
    name: "Thousand Cuts",
    cd: 50,
    cost: 0,
    lvl: 8,
    aim: "self",
    ult: true,
    desc: "Become untouchable and blink between enemies, landing twelve strikes of 160% power.",
  },
};
for (const k in ABILITIES) ABILITIES[k].id = k;

/* ---- Talents: three branches per class, five tiers each ---- */
const T = (id, name, max, desc) => ({ id, name, max, desc });
const TIER_REQ = [0, 2, 3, 5, 7];
const TALENTS = {
  bladeweaver: [
    {
      name: "Bloodletting",
      color: "#ff4d4d",
      nodes: [
        T("serrated", "Serrated Edge", 5, (r) => `Twinfang Slash makes enemies bleed for ${r * 12}% power over 4 sec.`),
        T("tricrescent", "Triple Crescent", 1, () => "Crescent Wave gains two side waves, each dealing 75% damage."),
        T("harvest", "Red Harvest", 3, (r) => `+${r * 2}% Lifesteal. Kills restore ${r * 2}% of your max health.`),
        T("hemorrhage", "Hemorrhage", 1, () => "Critting a bleeding enemy detonates the rest of the bleed at once."),
        T("reign", "Crimson Reign", 1, () => "During Blood Oath, Whirling Steel is free and ends in a nova of blood for 200% power."),
      ],
    },
    {
      name: "Stormblade",
      color: "#7fc4ff",
      nodes: [
        T("quickhands", "Quickened Hands", 5, (r) => `+${r * 3}% Haste.`),
        T("cyclone", "Cyclone", 1, () => "Whirling Steel lasts 50% longer and drags enemies into the blades."),
        T(
          "bladedance",
          "Blade Dance",
          3,
          (r) => `Hitting 2 or more enemies at once cuts ability cooldowns by ${(r * 0.12).toFixed(2)} sec.`
        ),
        T("shockstep", "Shockstep", 1, () => "Dodge-rolling through enemies hits them for 120% power and stuns for 0.8 sec."),
        T("endless", "Endless Tempest", 1, () => "Blade Tempest summons 4 more blades, and each kill extends it by 0.5 sec."),
      ],
    },
    {
      name: "Juggernaut",
      color: "#ffbf5e",
      nodes: [
        T("ironhide", "Ironhide", 5, (r) => `+${r * 5}% Armor and +${r * 2}% max health.`),
        T("aftershock", "Aftershock", 1, () => "Sundering Leap cracks the ground, releasing a second, larger shockwave for 180% power."),
        T("unyielding", "Unyielding", 3, (r) => `Take ${r * 3}% less damage.`),
        T("riposte", "Riposte", 1, () => "Rolling through an attack empowers your next hit by 80%."),
        T("titan", "Titan's Landing", 1, () => "Hitting 3 or more enemies with Sundering Leap refunds 70% of its cooldown."),
      ],
    },
  ],
  pyromancer: [
    {
      name: "Inferno",
      color: "#ff7a2e",
      nodes: [
        T("kindling", "Kindling", 5, (r) => `+${r * 4}% damage to burning enemies.`),
        T("trinity", "Trinity Flame", 1, () => "Fireball becomes a three-way spread, each dealing 70% damage."),
        T("embers", "Lingering Embers", 3, (r) => `Burns deal ${r * 25}% more damage.`),
        T("chain", "Chain Detonation", 1, () => "Enemies that die while burning explode for 150% power."),
        T("comet", "Comet Heart", 1, () => "Every fourth Cinder Bolt launches a free Fireball."),
      ],
    },
    {
      name: "Cataclysm",
      color: "#ffd04a",
      nodes: [
        T("quickmind", "Quickened Mind", 5, (r) => `+${r * 3}% Haste.`),
        T("twinmeteor", "Twin Meteor", 1, () => "A second meteor follows half a second after the first."),
        T("overheat", "Overheat", 3, (r) => `+${r * 10}% Crit Damage.`),
        T("molten", "Molten Ground", 1, () => "Meteors leave a pool of lava that burns for 45% power every half second for 4 sec."),
        T("rain", "Endless Rain", 1, () => "Cataclysm calls 8 more meteors, and your crits cut its cooldown by 0.3 sec."),
      ],
    },
    {
      name: "Phoenix",
      color: "#ff5c7a",
      nodes: [
        T("warmblood", "Warm Blood", 5, (r) => `+${r * 3}% max health and +${r * 10}% health regeneration.`),
        T("blazestep", "Blazing Step", 1, () => "Dodge-rolling leaves a trail of fire that burns enemies for 35% power per tick."),
        T("furnace", "Mana Furnace", 3, (r) => `+${r * 12}% Mana regeneration. Cinder Bolt restores ${r} more Mana.`),
        T("solarflare", "Solar Flare", 1, () => "When Phoenix Ward breaks or fades it explodes for 320% power."),
        T("rebirth", "Rebirth", 1, () => "A killing blow heals you for 45% instead. Once every 90 sec."),
      ],
    },
  ],
  shadowstalker: [
    {
      name: "Venom",
      color: "#6fe06a",
      nodes: [
        T("toxic", "Toxic Edge", 5, (r) => `Umbral Knives poison for ${r * 7}% power. All poison deals ${r * 6}% more damage.`),
        T("ricochet", "Ricochet", 1, () => "Umbral Knives bounce to two more enemies."),
        T("cripple", "Crippling Venom", 3, (r) => `Poisoned enemies move ${r * 10}% slower and deal ${r * 4}% less damage.`),
        T("epidemic", "Epidemic", 1, () => "When a poisoned enemy dies, its poison leaps to everything nearby."),
        T("bloom", "Toxic Bloom", 1, () => "Venom Fan becomes a full circle of sixteen knives."),
      ],
    },
    {
      name: "Shadow",
      color: "#a673ff",
      nodes: [
        T("embrace", "Night's Embrace", 5, (r) => `+${r * 2}% Crit Chance.`),
        T("doublestep", "Double Step", 1, () => "Shadowstep holds two charges."),
        T("ambush", "Ambush", 3, (r) => `The hit that breaks Vanish deals ${r * 30}% more damage.`),
        T("echo", "Umbral Echo", 1, () => "Dodge-rolling leaves a shadow of you behind that throws knives for 3 sec."),
        T("deathmark", "Deathmark", 1, () => "Shadowstep marks its target to take 25% more damage. If it dies marked, Shadowstep resets."),
      ],
    },
    {
      name: "Precision",
      color: "#7ff0c8",
      nodes: [
        T("fleet", "Fleetfoot", 5, (r) => `+${r * 2}% Move Speed and +${r * 6}% Stamina regeneration.`),
        T("barbed", "Barbed Snare", 1, () => "Umbral Snare pulls enemies to its center and makes them bleed for 150% power."),
        T("keen", "Keen Edge", 3, (r) => `+${r * 10}% Crit Damage.`),
        T("relentless", "Relentless", 1, () => "Crits restore 4 Energy."),
        T("thousandfold", "Thousandfold", 1, () => "Thousand Cuts lands 8 more strikes, and kills during it heal you for 5%."),
      ],
    },
  ],
};

/* ---- Items ---- */
const SLOTS = ["weapon", "helm", "armor", "boots", "ring", "relic"];
const SLOT_NAME = { weapon: "Weapon", helm: "Helm", armor: "Armor", boots: "Boots", ring: "Ring", relic: "Relic" };
const MATERIALS = [
  [0, "Rusted"],
  [3, "Iron"],
  [6, "Steel"],
  [9, "Gloamsteel"],
  [13, "Obsidian"],
  [17, "Emberforged"],
  [21, "Dragonbone"],
  [25, "Prismatic"],
  [29, "Voidforged"],
  [34, "Starfallen"],
  [40, "Eternal"],
];
const STAT_NAME = {
  str: "Strength",
  agi: "Agility",
  int: "Intellect",
  vit: "Vitality",
  crit: "Crit Chance",
  critDmg: "Crit Damage",
  haste: "Haste",
  armor: "Armor",
  leech: "Lifesteal",
  speed: "Move Speed",
  dmg: "Damage",
  hp: "Max Health",
  regen: "Health per sec",
  gold: "Gold Found",
  wd: "Weapon Damage",
};
const PCT = { crit: 1, critDmg: 1, haste: 1, leech: 1, speed: 1, dmg: 1, hp: 1, gold: 1 };
const AFFIXES = {
  str: { pre: ["Brutal", "Titan's"], suf: ["of the Bear", "of Might"], v: (l) => 2 + l * 0.62, w: 10 },
  agi: { pre: ["Fleet", "Serpent's"], suf: ["of the Fox", "of Reflexes"], v: (l) => 2 + l * 0.62, w: 10 },
  int: { pre: ["Arcane", "Sage's"], suf: ["of the Owl", "of Insight"], v: (l) => 2 + l * 0.62, w: 10 },
  vit: { pre: ["Stalwart", "Mammoth"], suf: ["of the Boar", "of Vigor"], v: (l) => 2 + l * 0.6, w: 12 },
  crit: { pre: ["Keen", "Hawkeyed"], suf: ["of Precision", "of the Hunt"], v: (l) => 2 + l * 0.07, w: 9 },
  critDmg: { pre: ["Savage", "Cruel"], suf: ["of Ruin", "of Wrath"], v: (l) => 7 + l * 0.26, w: 9 },
  haste: { pre: ["Swift", "Quicksilver"], suf: ["of Haste", "of the Storm"], v: (l) => 3 + l * 0.11, w: 9 },
  armor: { pre: ["Ironclad", "Bulwark"], suf: ["of Warding", "of the Wall"], v: (l) => 5 + l * 2.1, w: 8 },
  leech: { pre: ["Vampiric", "Bloodfed"], suf: ["of the Leech", "of Hunger"], v: (l) => 1 + l * 0.04, w: 6 },
  speed: { pre: ["Windborne", "Nimble"], suf: ["of the Gale", "of Swiftness"], v: (l) => 2 + l * 0.08, w: 6 },
  dmg: { pre: ["Merciless", "Dread"], suf: ["of Slaughter", "of Doom"], v: (l) => 3 + l * 0.12, w: 7 },
  hp: { pre: ["Vital", "Undying"], suf: ["of Life", "of the Colossus"], v: (l) => 3 + l * 0.1, w: 7 },
  gold: { pre: ["Gilded", "Prosperous"], suf: ["of Greed", "of Fortune"], v: (l) => 8 + l * 0.4, w: 4 },
};
/* Legendary powers: each one changes how a build plays. */
const UNIQUES = {
  emberheart: { name: "Emberheart", slots: ["weapon", "relic", "ring"], text: "Crits release a fire nova for 90% power." },
  stormcoil: {
    name: "Stormcoil",
    slots: ["weapon", "ring"],
    text: "Every fifth hit calls lightning that strikes for 110% power and leaps to four more enemies. Up to once every 0.8 sec.",
  },
  echo: { name: "Echo of the Twin", slots: ["weapon", "relic", "helm"], text: "Abilities have a 25% chance to cast twice." },
  soulreaver: { name: "Soulreaver", slots: ["weapon", "armor"], text: "Each kill grants 3% damage for 10 sec, stacking 10 times." },
  timeweaver: { name: "Timeweaver", slots: ["boots", "helm", "ring"], text: "Dodge-rolling cuts all your cooldowns by 1.2 sec." },
  bulwark: {
    name: "Bulwark of the Fallen",
    slots: ["armor", "helm"],
    text: "Dropping below 35% health grants a shield worth 35% of your health. Once every 25 sec.",
  },
  rimeheart: {
    name: "Rimeheart",
    slots: ["ring", "relic", "boots"],
    text: "Hits chill enemies. Chilled enemies are slowed 30% and take 12% more damage.",
  },
  phantom: { name: "Phantom Tread", slots: ["boots", "armor"], text: "Dodge-rolling leaves a phantom that explodes for 180% power." },
  executioner: { name: "Executioner's Vow", slots: ["weapon", "helm"], text: "Deal 40% more damage to enemies below 35% health." },
  constellation: { name: "Constellation", slots: ["relic", "ring"], text: "Three stars orbit you, striking for 45% power." },
  gluttony: {
    name: "Gluttony",
    slots: ["ring", "armor", "relic"],
    text: "Gold you pick up heals you for 4% and adds 50% to all gold found.",
  },
  colossus: {
    name: "Colossus Marrow",
    slots: ["armor", "helm", "boots"],
    text: "You are larger, take 15% less damage, and your area attacks reach 20% farther.",
  },
};

/* ---- Enemies ---- */
const ENEMIES = {
  wolf: {
    name: "Gloomwolf",
    plural: "Gloomwolves",
    zone: "woods",
    hp: 0.85,
    dmg: 0.95,
    spd: 168,
    r: 17,
    h: 34,
    range: 130,
    cd: 2.1,
    atk: "lunge",
    blood: "#7a1020",
  },
  thorn: {
    name: "Thornling",
    plural: "Thornlings",
    zone: "woods",
    hp: 0.65,
    dmg: 0.8,
    spd: 74,
    r: 15,
    h: 40,
    range: 340,
    cd: 2.4,
    atk: "spit",
    blood: "#4f8a2c",
  },
  treant: {
    name: "Rootbound Husk",
    plural: "Rootbound Husks",
    zone: "woods",
    hp: 2.4,
    dmg: 1.7,
    spd: 58,
    r: 30,
    h: 92,
    range: 100,
    cd: 3.4,
    atk: "slam",
    blood: "#6d5a2c",
  },
  wisp: {
    name: "Wailing Wisp",
    plural: "Wailing Wisps",
    zone: "woods",
    hp: 0.55,
    dmg: 0.9,
    spd: 120,
    r: 13,
    h: 46,
    range: 210,
    cd: 3.2,
    atk: "nova",
    blood: "#7ff0dc",
    float: true,
  },
  ghoul: {
    name: "Ash Ghoul",
    plural: "Ash Ghouls",
    zone: "ash",
    hp: 0.9,
    dmg: 1.0,
    spd: 158,
    r: 16,
    h: 46,
    range: 66,
    cd: 1.7,
    atk: "claw",
    blood: "#ff7a2e",
  },
  imp: {
    name: "Cinder Imp",
    plural: "Cinder Imps",
    zone: "ash",
    hp: 0.62,
    dmg: 0.85,
    spd: 110,
    r: 14,
    h: 52,
    range: 360,
    cd: 2.2,
    atk: "bolt",
    blood: "#ff5a1f",
    float: true,
  },
  brute: {
    name: "Magma Brute",
    plural: "Magma Brutes",
    zone: "ash",
    hp: 2.7,
    dmg: 1.8,
    spd: 62,
    r: 32,
    h: 88,
    range: 130,
    cd: 3.4,
    atk: "cone",
    blood: "#ffb347",
  },
  shard: {
    name: "Shardling",
    plural: "Shardlings",
    zone: "cavern",
    hp: 0.8,
    dmg: 0.95,
    spd: 172,
    r: 17,
    h: 30,
    range: 220,
    cd: 2.5,
    atk: "pounce",
    blood: "#7fe8ff",
  },
  sentinel: {
    name: "Prism Sentinel",
    plural: "Prism Sentinels",
    zone: "cavern",
    hp: 1.2,
    dmg: 1.25,
    spd: 66,
    r: 18,
    h: 74,
    range: 420,
    cd: 3.3,
    atk: "beam",
    blood: "#c9a2ff",
    float: true,
  },
  stalker: {
    name: "Void Stalker",
    plural: "Void Stalkers",
    zone: "cavern",
    hp: 1.0,
    dmg: 1.2,
    spd: 150,
    r: 16,
    h: 62,
    range: 300,
    cd: 2.9,
    atk: "blink",
    blood: "#8a5cff",
  },
  golem: {
    name: "Geode Golem",
    plural: "Geode Golems",
    zone: "cavern",
    hp: 2.9,
    dmg: 1.9,
    spd: 56,
    r: 33,
    h: 90,
    range: 150,
    cd: 3.8,
    atk: "quake",
    blood: "#ff9de2",
  },
};
for (const k in ENEMIES) ENEMIES[k].id = k;
const ZONE_MOBS = {
  woods: ["wolf", "wolf", "thorn", "wisp", "treant"],
  ash: ["ghoul", "ghoul", "imp", "imp", "brute"],
  cavern: ["shard", "shard", "stalker", "sentinel", "golem"],
};

const RARES = {
  woods: [
    ["Old Mosshide", "treant"],
    ["Fenris Halfmoon", "wolf"],
    ["The Weeping Light", "wisp"],
  ],
  ash: [
    ["Cinderjaw", "ghoul"],
    ["Gorrath Slagheart", "brute"],
    ["Skrix the Kindler", "imp"],
  ],
  cavern: [
    ["Glimmermaw", "shard"],
    ["Oculus Prime", "sentinel"],
    ["The Hollow Knife", "stalker"],
  ],
};
const BOSSES = {
  thornwyrm: {
    name: "Vharoth, the Thornwyrm",
    zone: "woods",
    rig: "wyrm",
    hp: 66,
    dmg: 1.7,
    segs: 15,
    col: "#6fd08a",
    moves: ["charge", "rain", "breath", "burrow", "novaring"],
  },
  cinderwyrm: {
    name: "Ignathar, the Cinderwyrm",
    zone: "ash",
    rig: "wyrm",
    hp: 74,
    dmg: 1.8,
    segs: 16,
    col: "#ff8a3c",
    moves: ["breath", "rain", "charge", "donut", "novaring"],
  },
  prismwyrm: {
    name: "Ilmaxis, the Prism Leviathan",
    zone: "cavern",
    rig: "wyrm",
    hp: 80,
    dmg: 1.9,
    segs: 17,
    col: "#b69cff",
    moves: ["beams", "novaring", "charge", "rain", "burrow"],
  },
  tyrant: {
    name: "Nhal, the Rift Tyrant",
    zone: "rift",
    rig: "tyrant",
    hp: 40,
    dmg: 1.7,
    col: "#e07bff",
    moves: ["fists", "cross", "rain", "donut", "beams", "novaring"],
  },
};
for (const k in BOSSES) BOSSES[k].id = k;
const ZONE_BOSS = { woods: "thornwyrm", ash: "cinderwyrm", cavern: "prismwyrm" };

/* ---- Quests ---- */
const STORY = [
  {
    id: "s1",
    kind: "kill",
    zone: "woods",
    target: "wolf",
    need: 6,
    title: "Teeth in the Gloam",
    text: "Gloomwolves are taking travellers off the west road. Thin the pack.",
    xp: 1.0,
    gold: 60,
  },
  {
    id: "s2",
    kind: "collect",
    zone: "woods",
    target: "herb",
    need: 4,
    title: "Moonpetal for the Lanterns",
    text: "The lanterns burn on moonpetal oil. Gather some from the Whispering Woods.",
    xp: 1.0,
    gold: 80,
    item: 1,
  },
  {
    id: "s3",
    kind: "craft",
    zone: "hub",
    target: "upgrade",
    need: 1,
    title: "A Better Edge",
    text: "Take a weapon to Brannoc the blacksmith and have him upgrade it.",
    xp: 0.8,
    gold: 120,
  },
  {
    id: "s4",
    kind: "kill",
    zone: "woods",
    target: "treant",
    need: 4,
    title: "What the Roots Hold",
    text: "Something is waking the old husks deeper in the woods. Put them back to sleep.",
    xp: 1.2,
    gold: 140,
    item: 2,
  },
  {
    id: "s5",
    kind: "bounty",
    zone: "woods",
    target: "elite",
    need: 2,
    title: "Bounty: The Marked",
    text: "Two elites in the Whispering Woods carry a bounty. Elites wear a rune circle.",
    xp: 1.4,
    gold: 260,
    item: 2,
  },
  {
    id: "s6",
    kind: "dungeon",
    zone: "rift",
    target: "rift",
    need: 1,
    title: "Through the Tear",
    text: "The Rift Portal in Lanternrest is unstable. Go in, defeat its Tyrant, come back.",
    xp: 1.5,
    gold: 400,
    item: 3,
  },
  {
    id: "s7",
    kind: "boss",
    zone: "woods",
    target: "thornwyrm",
    need: 1,
    title: "The Thornwyrm",
    text: "Vharoth coils at the far end of the woods. Other adventurers will answer when the fight begins.",
    xp: 2.0,
    gold: 600,
    item: 3,
  },
  {
    id: "s8",
    kind: "kill",
    zone: "ash",
    target: "ghoul",
    need: 12,
    title: "Cinders and Bone",
    text: "The road east runs into the Ashlands. Burn-dead walk it at all hours.",
    xp: 1.2,
    gold: 420,
  },
  {
    id: "s9",
    kind: "collect",
    zone: "ash",
    target: "ore",
    need: 6,
    title: "Gloamsteel",
    text: "Brannoc needs ore from the Ashlands to keep his forge honest.",
    xp: 1.1,
    gold: 460,
    item: 2,
  },
  {
    id: "s10",
    kind: "kill",
    zone: "ash",
    target: "brute",
    need: 6,
    title: "Slag Giants",
    text: "Magma Brutes are blocking the obsidian road. Bring them down.",
    xp: 1.4,
    gold: 620,
    item: 3,
  },
  {
    id: "s11",
    kind: "boss",
    zone: "ash",
    target: "cinderwyrm",
    need: 1,
    title: "The Cinderwyrm",
    text: "Ignathar is why the sky burned. End it.",
    xp: 2.0,
    gold: 1100,
    item: 3,
  },
  {
    id: "s12",
    kind: "kill",
    zone: "cavern",
    target: "shard",
    need: 14,
    title: "Light Without a Sun",
    text: "The caverns to the north glow for a reason, and the reason has legs.",
    xp: 1.3,
    gold: 900,
  },
  {
    id: "s13",
    kind: "kill",
    zone: "cavern",
    target: "sentinel",
    need: 8,
    title: "Break the Prism",
    text: "The sentinels guard something older. Shatter them.",
    xp: 1.4,
    gold: 1200,
    item: 3,
  },
  {
    id: "s14",
    kind: "boss",
    zone: "cavern",
    target: "prismwyrm",
    need: 1,
    title: "The Prism Leviathan",
    text: "Ilmaxis is the last of the three wyrms. After it, only the rifts remain.",
    xp: 2.2,
    gold: 2400,
    item: 4,
  },
];

/* ---- Simulated players ---- */
const BOT_NAMES = [
  "Nyxara",
  "Legolazz",
  "HealzPlz",
  "Kaelthorn",
  "MoonSylph",
  "TankyMcTank",
  "PewPewMage",
  "SirLagsalot",
  "Vexiria",
  "BoomstickBob",
  "Ravenquill",
  "xDarkOrderx",
  "Mirelle",
  "Grimtooth",
  "ArrowToTheKnee",
  "Solenne",
  "Puddinz",
  "Thalorin",
  "CritsNGiggles",
  "Yukihana",
  "Bjornulf",
  "Ashwynn",
  "NoobSlayer42",
  "Celestrix",
  "OneMorePull",
  "Drakkarin",
  "Lumi",
  "Morwenna",
  "Stabitha",
  "FrostyPaws",
  "Iskander",
  "Wrenfield",
  "Zugzug",
  "Elowen",
  "RollForLoot",
  "Vantablack",
  "Tamsin",
  "Orrin",
  "Kestrel",
  "Hexabyte",
  "Oathbreakr",
  "Pippa",
  "Sorrowsong",
  "Bramblewick",
];
const GUILDS = [
  "Last Pull",
  "Nightfall",
  "Wipe It Up",
  "Lantern Watch",
  "AFK Gods",
  "Ember Oath",
  "Salt Miners",
  "The Unlit",
  "Second Wind",
];
const TITLES = ["the Undying", "Riftwalker", "the Patient", "Wyrmsbane", "of the Gloam", "the Lucky", "Lanternbearer", ""];
const CHAT = {
  idle: [
    "anyone else's lanterns flickering near the portal",
    "how do i get to caverns, i keep ending up in lava",
    "north gate",
    "rip my repair bill",
    "brb dinner",
    "this music though",
    "first legendary after 60 hours lets gooo",
    "did they nerf leap or am i just bad",
    "both",
    "sunset in the ashlands is unreal",
    "who left the wyrm at 3% and walked away",
    "is haste better than crit for pyro",
    "crit until 40 then haste",
    "need one more moonpetal and i am done forever",
    "the husks hit way harder at night i swear",
    "my cat just rolled better loot than me",
    "ok which one of you pulled the brute into town",
    "looking for a chill guild",
    "check your inventory b4 you salvage. ask me how i know",
    "the blacksmith judged me",
    "that rift boss does a donut now?? stand IN the ring",
    "small tip: roll into the slam not away",
  ],
  trade: [
    "WTS {epic} 2.4k",
    "WTB moonpetal x20 paying well",
    "WTS {epic} or trade for boots",
    "pc on {epic}?",
    "WTS gloamsteel ore stacks, at the forge",
    "WTB any relic with haste",
  ],
  lfg: [
    "LFM Mythic +{n}, need one dmg",
    "LF1M +{n} rift, chill run",
    "anyone for {boss}?",
    "+{n} push group at portal",
    "need tank for +{n} pls we have cookies",
  ],
  boss: [
    "{boss} IS UP",
    "omw",
    "inv pls",
    "wait for me",
    "i can see it from here, it is huge",
    "stack behind the head",
    "on my way, 20 sec",
    "do not stand in the red",
  ],
  bossdown: ["gg", "GG everyone", "clean kill", "what dropped??", "no boots again...", "ggs that was close", "ty for the pull {p}"],
  gz: ["gz", "gz {p}!", "grats", "grats!!", "gratz {p}", "woo"],
  loot: ["omg {p}", "jealous", "gz on the drop", "link it", "of course {p} gets it", "that is a build"],
  hello: ["hey {p}", "o/", "hi!", "yo {p}", "hey hey"],
  thanks: ["np", "anytime", "np {p}"],
  where: ["woods are southwest, ashlands southeast, caverns north", "check the map, M"],
  generic: ["haha", "true", "lol", "same", "big if true", "agreed", "hmm maybe", "ask in guild", "this"],
  death: ["rip", "F", "ouch {p}", "walk it off", "it happens"],
  rift: ["nice, +{n} timed", "gz on the +{n}", "+{n} already?"],
};

/* ---- Mythic+ rift affixes ---- */
const RIFT_AFFIXES = {
  fortified: { name: "Fortified", text: "Lesser enemies have 25% more health.", from: 2 },
  tyrannical: { name: "Tyrannical", text: "The Tyrant has 35% more health and hits 15% harder.", from: 2 },
  volcanic: { name: "Volcanic", text: "The ground erupts beneath you. Keep moving.", from: 3 },
  bursting: { name: "Bursting", text: "Enemies explode shortly after they die.", from: 4 },
  raging: { name: "Raging", text: "Below 30% health, enemies deal 50% more damage.", from: 5 },
  swift: { name: "Swift", text: "Enemies move and attack 20% faster.", from: 6 },
};
const RIFT_NAMES = [
  "The Sunken Belfry",
  "Maw of Glass",
  "Cinder Vault",
  "The Unlit Stair",
  "Hall of Quiet Teeth",
  "The Drowned Orrery",
  "Spire of Splinters",
  "The Hollow Court",
];

/* ============================ 3. STATS, ITEMS, CHARACTER =================== */

const rarOf = (it) => RARITY[it.rar];
function baseStats(it) {
  const l = it.ilvl,
    m = RARITY[it.rar].mul * (1 + 0.07 * (it.up || 0));
  switch (it.slot) {
    case "weapon":
      return { wd: (9 + l * 2.6 + 0.09 * l * l) * m };
    case "armor":
      return { armor: (14 + l * 6) * m, vit: (2 + l * 0.5) * m };
    case "helm":
      return { armor: (9 + l * 3.6) * m, vit: (1 + l * 0.3) * m };
    case "boots":
      return { armor: (7 + l * 3) * m, speed: 4 + (it.up || 0) * 0.3 };
    case "ring":
      return { [CLASSES[it.cls].main]: (2 + l * 0.7) * m };
    default:
      return { vit: (2 + l * 0.7) * m, regen: (0.4 + l * 0.12) * m };
  }
}
const affVal = (it, a) => a.v * (1 + 0.03 * (it.up || 0));
const statText = (k, v) => (PCT[k] ? Math.round(v * 10) / 10 + "%" : k === "regen" ? (Math.round(v * 10) / 10).toString() : fmt(v));

function rollAffix(ilvl, rar, taken, cls) {
  const main = CLASSES[cls].main,
    pool = [];
  let total = 0;
  for (const k in AFFIXES) {
    if (taken.includes(k)) continue;
    let w = AFFIXES[k].w;
    if ((k === "str" || k === "agi" || k === "int") && k !== main) w *= 0.25;
    total += w;
    pool.push([k, total]);
  }
  const r = R() * total,
    k = pool.find((p) => r <= p[1])[0];
  let v = AFFIXES[k].v(ilvl) * rnd(0.8, 1.18) * (1 + 0.07 * rar);
  v = PCT[k] ? Math.round(v * 10) / 10 : Math.max(1, Math.round(v));
  return { k, v };
}
function matFor(ilvl) {
  let m = MATERIALS[0][1];
  for (const [l, n] of MATERIALS) if (ilvl >= l) m = n;
  return m;
}
function nameItem(it) {
  const mat = matFor(it.ilvl),
    core = `${mat} ${it.base}`;
  if (it.uniq) {
    it.name = UNIQUES[it.uniq].name;
    it.sub = core;
    return it;
  }
  const a = it.aff;
  let pre = "",
    suf = "";
  if (a[0]) pre = AFFIXES[a[0].k].pre[it.nm % 2] + " ";
  if (a[1]) suf = " " + AFFIXES[a[1].k].suf[(it.nm >> 1) % 2];
  if (a.length === 1 && it.nm % 3 === 0) {
    suf = " " + AFFIXES[a[0].k].suf[it.nm % 2];
    pre = "";
  }
  it.name = pre + core + suf;
  it.sub = "";
  return it;
}
function rollRarity(luck = 0, min = 0, max = 4) {
  const w = RARITY.map((r, i) => (i < min || i > max ? 0 : r.w * Math.pow(1 + luck, i)));
  let t = w.reduce((a, b) => a + b, 0) * R();
  for (let i = 0; i < w.length; i++) {
    t -= w[i];
    if (t <= 0 && w[i] > 0) return i;
  }
  return max;
}
function rollItem(o) {
  const cls = o.cls,
    slot = o.slot || pick(SLOTS),
    C = CLASSES[cls];
  const rar = o.rar !== undefined ? o.rar : rollRarity(o.luck || 0, o.min || 0, o.max === undefined ? 4 : o.max);
  const ilvl = Math.max(1, Math.round(o.ilvl));
  const base =
    slot === "weapon"
      ? pick(C.weapons)
      : slot === "ring"
        ? pick(["Band", "Signet", "Loop"])
        : slot === "relic"
          ? pick(["Idol", "Reliquary", "Talisman", "Lantern"])
          : pick(C.wear[slot]);
  const it = { id: uid(), slot, cls, base, ilvl, rar, up: 0, aff: [], nm: irnd(0, 11) };
  for (let i = 0; i < RARITY[rar].aff; i++)
    it.aff.push(
      rollAffix(
        ilvl,
        rar,
        it.aff.map((a) => a.k),
        cls
      )
    );
  if (rar === 4) it.uniq = pick(Object.keys(UNIQUES).filter((u) => UNIQUES[u].slots.includes(slot)));
  return nameItem(it);
}
const itemValue = (it) => Math.round((8 + it.ilvl * 5) * [1, 2, 4.5, 11, 30][it.rar] * (1 + (it.up || 0) * 0.15));
const buyPrice = (it) => itemValue(it) * 5;
const MAX_UP = 10;
const upgradeCost = (it) => {
  const u = (it.up || 0) + 1;
  return {
    gold: Math.round(28 * (1 + it.ilvl * 0.32) * (1 + it.rar * 0.45) * Math.pow(u, 1.45)),
    ore: Math.ceil(1 + u * 0.9 + it.rar * 0.5),
    essence: u > 5 ? (u - 5) * 2 * (1 + it.rar) : 0,
  };
};
const reforgeCost = (it) => ({
  gold: Math.round(45 * (1 + it.ilvl * 0.35) * (1 + it.rar * 0.6)),
  herb: 1 + it.rar,
  essence: 2 + it.rar * 3,
});
const salvageYield = (it) => ({ essence: [1, 2, 6, 14, 40][it.rar], ore: Math.max(1, Math.round(it.ilvl / 9)) + (it.up || 0) });

/* Every stat contributed by one item, summed: used by the stat sheet and comparisons. */
function itemStats(it) {
  const out = {};
  if (!it) return out;
  const b = baseStats(it);
  for (const k in b) out[k] = (out[k] || 0) + b[k];
  for (const a of it.aff) out[a.k] = (out[a.k] || 0) + affVal(it, a);
  return out;
}

const xpNeed = (l) => Math.round(70 + 62 * l + 31 * Math.pow(l, 2.08));
const ASC_XP = 42000;
const mobHp = (l) => 72 * Math.pow(1.187, l - 1) + 40 * (l - 1);
const mobDmg = (l) => (13 + 17 * l + 0.06 * l * l) * Math.min(1, 0.6 + 0.08 * l); // gentle for the first few levels
const mobXp = (l) => 8 + 3.4 * l + 0.12 * l * l;

function starterGear(cls) {
  const mk = (slot, base) => nameItem({ id: uid(), slot, cls, base, ilvl: 1, rar: 0, up: 0, aff: [], nm: 0 });
  const C = CLASSES[cls];
  return {
    weapon: mk("weapon", C.weapons[0]),
    armor: mk("armor", C.wear.armor[1]),
    boots: mk("boots", C.wear.boots[1]),
    helm: null,
    ring: null,
    relic: null,
  };
}
function newCharacter(cls, name) {
  return {
    cls,
    name: (name || "Wanderer").slice(0, 16),
    level: 1,
    xp: 0,
    asc: 0,
    gold: 50,
    attr: { str: 0, agi: 0, int: 0, vit: 0 },
    attrPts: 0,
    talentPts: 0,
    tal: {},
    gear: starterGear(cls),
    bag: [],
    mats: { ore: 3, herb: 0, essence: 0 },
    pots: { hp: 5, en: 3 },
    story: 0,
    storyHave: 0,
    bounties: [],
    done: 0,
    rift: { best: 0, runs: [], sel: 1 },
    way: { hub: 1 },
    kills: 0,
    deaths: 0,
    played: 0,
    bossKills: {},
    bornAt: Date.now(),
    tips: {},
  };
}
/* Fills in anything a save from an older version (or a hand-edited row) is missing. */
function repairCharacter(c) {
  if (!c || !CLASSES[c.cls]) return null;
  const d = newCharacter(c.cls, c.name),
    out = { ...d, ...c };
  out.attr = { ...d.attr, ...(c.attr || {}) };
  out.mats = { ...d.mats, ...(c.mats || {}) };
  out.pots = { ...d.pots, ...(c.pots || {}) };
  out.rift = { ...d.rift, ...(c.rift || {}) };
  out.way = { ...d.way, ...(c.way || {}) };
  out.tal = { ...(c.tal || {}) };
  out.gear = { ...d.gear, ...(c.gear || {}) };
  const okItem = (it) => it && SLOTS.includes(it.slot) && RARITY[it.rar] && Array.isArray(it.aff) && it.ilvl > 0;
  for (const s of SLOTS) if (out.gear[s] && !okItem(out.gear[s])) out.gear[s] = null;
  out.bag = (Array.isArray(c.bag) ? c.bag : []).filter(okItem).slice(0, BAG_SIZE);
  out.bounties = Array.isArray(c.bounties) ? c.bounties : [];
  out.level = clamp(Math.floor(out.level) || 1, 1, MAX_LEVEL);
  out.xp = Math.max(0, +out.xp || 0);
  out.gold = Math.max(0, Math.floor(+out.gold || 0));
  return out;
}
const BAG_SIZE = 40;

/* Primary attributes -> secondary stats. `b` carries temporary buffs. */
function computeStats(c, b = {}) {
  const C = CLASSES[c.cls],
    g = {},
    L = c.level;
  for (const s of SLOTS) {
    const it = c.gear[s];
    if (!it) continue;
    const st = itemStats(it);
    for (const k in st) g[k] = (g[k] || 0) + st[k];
  }
  const G = (k) => g[k] || 0,
    t = (id) => c.tal[id] || 0,
    s = {};
  for (const a of ["str", "agi", "int", "vit"]) s[a] = Math.round(C.base[a] + C.grow[a] * (L - 1) + (c.attr[a] || 0) + G(a));
  const main = s[C.main];
  s.crit = Math.min(75, 5 + s.agi * 0.08 + G("crit") + t("embrace") * 2 + (b.crit || 0));
  s.critDmg = 150 + G("critDmg") + t("overheat") * 10 + t("keen") * 10;
  s.haste = G("haste") + s.int * 0.05 + (t("quickhands") + t("quickmind")) * 3 + (b.haste || 0);
  s.cdr = s.haste / (100 + s.haste);
  s.armor = (G("armor") + s.str * 1.2 + 6) * (1 + t("ironhide") * 0.05);
  s.leech = Math.min(30, G("leech") + t("harvest") * 2 + (b.leech || 0));
  s.speedPct = Math.min(60, G("speed") + t("fleet") * 2);
  s.speed = C.speed * (1 + s.speedPct / 100) * (1 + (b.speed || 0) / 100);
  s.dmg = G("dmg") + (b.dmg || 0);
  s.gold = G("gold");
  s.hp = Math.round((C.hp + C.hpLvl * (L - 1) + s.vit * 9) * (1 + (G("hp") + t("warmblood") * 3 + t("ironhide") * 2) / 100));
  s.regen = (1.2 + s.vit * 0.09 + G("regen")) * (1 + t("warmblood") * 0.1);
  s.wd = G("wd") || 6;
  s.power = s.wd * (1 + main * 0.009) * (1 + s.dmg / 100);
  s.taken = 1 - t("unyielding") * 0.03;
  s.dr = Math.min(0.72, s.armor / (s.armor + 80 + 18 * L));
  s.uniq = {};
  for (const k of SLOTS) if (c.gear[k] && c.gear[k].uniq) s.uniq[c.gear[k].uniq] = true;
  if (s.uniq.colossus) s.taken *= 0.85;
  s.dps = s.power * (1 + (s.crit / 100) * (s.critDmg / 100 - 1)) * (1 + s.haste / 100);
  s.ehp = s.hp / ((1 - s.dr) * s.taken);
  return s;
}
/* What changes if `it` replaces the equipped item in its slot. */
function compareEquip(c, it) {
  const cur = c.gear[it.slot];
  const a = computeStats(c),
    b = computeStats({ ...c, gear: { ...c.gear, [it.slot]: it } });
  const x = itemStats(cur),
    y = itemStats(it),
    rows = [];
  for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) {
    const d = (y[k] || 0) - (x[k] || 0);
    if (Math.abs(d) > 0.049) rows.push({ k, d });
  }
  rows.sort((p, q) => Math.abs(q.d) - Math.abs(p.d));
  return { dps: (b.dps / a.dps - 1) * 100, ehp: (b.ehp / a.ehp - 1) * 100, rows, cur };
}
const talentSpent = (c, branch) => branch.nodes.reduce((n, t) => n + (c.tal[t.id] || 0), 0);
function canTalent(c, bi, ti) {
  const br = TALENTS[c.cls][bi],
    n = br.nodes[ti];
  return c.talentPts > 0 && (c.tal[n.id] || 0) < n.max && talentSpent(c, br) >= TIER_REQ[ti];
}

/* ============================ 4. OFFLINE-FIRST SAVES + CLOUD SYNC ==========
   localStorage is always the first write. A cloud provider mirrors it:
     - SupabaseProvider: PostgREST over fetch (any host that allows outbound calls)
     - ClaudeProvider:   private per-user store, used only inside a claude.ai artifact,
                         where the sandbox blocks fetch to other hosts
   ========================================================================== */
const K_SAVE = "gloam.save.v1",
  K_BASE = "gloam.base.v1",
  K_CFG = "gloam.cloud.v1",
  K_BAK = "gloam.backup.",
  K_SET = "gloam.settings.v1";
const SAVES_TABLE = "mmorpg_saves";
const SETUP_SQL = `create table if not exists public.${SAVES_TABLE} (
  save_slot   text primary key,
  data        jsonb not null,
  updated_at  timestamptz not null default now()
);
alter table public.${SAVES_TABLE} enable row level security;
drop policy if exists "slot read"   on public.${SAVES_TABLE};
drop policy if exists "slot insert" on public.${SAVES_TABLE};
drop policy if exists "slot update" on public.${SAVES_TABLE};
create policy "slot read"   on public.${SAVES_TABLE} for select to anon
  using (save_slot = (current_setting('request.headers', true)::json ->> 'x-save-slot'));
create policy "slot insert" on public.${SAVES_TABLE} for insert to anon
  with check (save_slot = (current_setting('request.headers', true)::json ->> 'x-save-slot'));
create policy "slot update" on public.${SAVES_TABLE} for update to anon
  using (save_slot = (current_setting('request.headers', true)::json ->> 'x-save-slot'));
grant select, insert, update on public.${SAVES_TABLE} to anon;`;

/* Secret and service_role keys bypass row-level security and must never reach a browser. */
function isSecretKey(k) {
  k = (k || "").trim();
  if (/^sb_secret_/.test(k)) return true;
  try {
    return JSON.parse(atob(k.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).role === "service_role";
  } catch (e) {
    return false;
  }
}
const SECRET_MSG =
  "That is a secret key. It gives full access to your database, so it must never go in a web page. Use the anon or publishable key.";

const stamp = (t) => {
  const d = Date.parse(t);
  return isNaN(d) ? null : new Date(d).toISOString();
};

/* ---- save links ----
   With DEFAULT_SAVE_SLOT = "auto" every browser gets its own long random slot, so friends never share a save.
   A save link (page address + #save=slot) joins another device to the same save, or brings it back after the
   browser cleared its storage. The slot is the only thing protecting a save, so treat the link as private. */
const newSlot = () => {
  const b = new Uint8Array(15),
    A = "abcdefghjkmnpqrstuvwxyz23456789";
  if (window.crypto && window.crypto.getRandomValues) window.crypto.getRandomValues(b);
  else for (let i = 0; i < b.length; i++) b[i] = Math.floor(R() * 256);
  return "p-" + [...b].map((x) => A[x % 31]).join("") + Date.now().toString(36);
};
const slotFrom = (text) => {
  const m = /[#?&]save=([\w-]+)/.exec(text || ""),
    s = m ? m[1] : (text || "").trim();
  return /^[\w-]{6,80}$/.test(s) ? s : null;
};

class CloudError extends Error {
  constructor(kind, msg) {
    super(msg);
    this.kind = kind;
  }
}

class SupabaseProvider {
  constructor(cfg) {
    this.name = "Supabase";
    this.url = cfg.url
      .trim()
      .replace(/\/+$/, "")
      .replace(/\/rest\/v1$/, "");
    this.key = cfg.key.trim();
    this.slot = (cfg.slot || DEFAULT_SAVE_SLOT).trim();
  }
  /* Legacy anon keys are JWTs and also go in Authorization. The newer sb_publishable_ keys belong in apikey only. */
  headers(extra) {
    return {
      apikey: this.key,
      ...(/^eyJ/.test(this.key) ? { Authorization: "Bearer " + this.key } : {}),
      "x-save-slot": this.slot,
      ...extra,
    };
  }
  async call(path, opt) {
    let res;
    const ctl = typeof AbortController !== "undefined" && !opt.keepalive ? new AbortController() : null;
    const timer = ctl && setTimeout(() => ctl.abort(), 9000);
    try {
      res = await fetch(this.url + "/rest/v1/" + path, { ...opt, signal: ctl ? ctl.signal : undefined });
    } catch (e) {
      throw new CloudError("network", "No connection to Supabase");
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (res.ok) return res;
    let body = {};
    try {
      body = await res.json();
    } catch (e) {
      /* no JSON body */
    }
    if (res.status === 404 || body.code === "PGRST205" || body.code === "42P01")
      throw new CloudError("table", `Table "${SAVES_TABLE}" not found. Run the setup SQL first.`);
    if (res.status === 401 || res.status === 403)
      throw new CloudError(
        "auth",
        body.code === "42501" ? "Supabase refused access to the table. Run the setup SQL again." : "Supabase rejected the key."
      );
    throw new CloudError("server", body.message || "Supabase answered with status " + res.status);
  }
  async pull() {
    const res = await this.call(`${SAVES_TABLE}?save_slot=eq.${encodeURIComponent(this.slot)}&select=*`, {
      method: "GET",
      headers: this.headers(),
      cache: "no-store",
    });
    const rows = await res.json();
    return rows && rows[0] ? { data: rows[0].data, updated_at: rows[0].updated_at } : null;
  }
  /* Timestamp of the cloud row only. Cheap enough to ask before every write. */
  async peek() {
    const res = await this.call(`${SAVES_TABLE}?save_slot=eq.${encodeURIComponent(this.slot)}&select=updated_at`, {
      method: "GET",
      headers: this.headers(),
      cache: "no-store",
    });
    const rows = await res.json();
    return rows && rows[0] ? stamp(rows[0].updated_at) : null;
  }
  /* Writes only if the row is still a version this device wrote or last saw. Resolves to false if it is not. */
  async swap(data, known) {
    const body = JSON.stringify({ data, updated_at: data.updated_at });
    const res = await this.call(
      `${SAVES_TABLE}?save_slot=eq.${encodeURIComponent(this.slot)}&updated_at=in.(${encodeURIComponent(known.map((t) => `"${t}"`).join(","))})&select=updated_at`,
      {
        method: "PATCH",
        body,
        keepalive: body.length < 60000,
        headers: this.headers({ "Content-Type": "application/json", Prefer: "return=representation" }),
      }
    );
    const rows = await res.json();
    return rows.length > 0;
  }
  async push(data, keepalive) {
    const body = JSON.stringify({ save_slot: this.slot, data, updated_at: data.updated_at });
    await this.call(`${SAVES_TABLE}?on_conflict=save_slot`, {
      method: "POST",
      body,
      keepalive: !!keepalive && body.length < 60000,
      headers: this.headers({ "Content-Type": "application/json", Prefer: "resolution=merge-duplicates,return=minimal" }),
    });
  }
}

class ClaudeProvider {
  constructor(doc) {
    this.name = "Claude";
    this.doc = doc;
    this.chain = Promise.resolve();
  }
  static async open(slot) {
    const c = typeof window !== "undefined" && window.claude;
    if (!c || typeof c.use !== "function") return null;
    const [db, user] = await Promise.all([c.use("db"), c.use("user")]);
    if (!db || !user) return null;
    const id = await user.id();
    return id ? new ClaudeProvider(db.doc("data/users/" + id + "/save-" + String(slot).replace(/[^A-Za-z0-9_-]/g, "_"))) : null;
  }
  /* Only a snapshot the store has confirmed counts; a cached one may be stale. */
  pull() {
    return new Promise((resolve, reject) => {
      let off = null,
        done = false;
      const end = (f, v) => {
        if (done) return;
        done = true;
        clearTimeout(t);
        setTimeout(() => off && off(), 0);
        f(v);
      };
      const t = setTimeout(() => end(reject, new CloudError("network", "Cloud store did not answer")), 10000);
      off = this.doc.onSnapshot(
        (s) => {
          if (s.metadata && s.metadata.fromCache) return;
          const d = s.exists ? s.data() : null;
          end(resolve, d && d.json ? { data: JSON.parse(d.json), updated_at: d.updated_at } : null);
        },
        (e) => end(reject, new CloudError("network", (e && e.message) || "Cloud store unavailable"))
      );
    });
  }
  async peek() {
    const row = await this.pull();
    return row ? stamp(row.updated_at) : null;
  }
  push(data) {
    const run = async () => {
      try {
        await this.doc.set({ json: JSON.stringify(data), updated_at: data.updated_at });
      } catch (e) {
        throw new CloudError(e && e.code === "invalid_argument" ? "auth" : "network", (e && e.message) || "Cloud store unavailable");
      }
    };
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => {});
    return p;
  }
}

const progressOf = (c) => (c ? (c.asc || 0) * 1e8 + (c.level || 1) * 1e6 + Math.min(999999, c.xp || 0) : -1);

class SaveManager {
  constructor() {
    const raw = store.json(K_SAVE, null);
    this.data = this.clean(raw);
    this.base = store.json(K_BASE, {}); // per class: the cloud timestamp this device last agreed with
    this.cfg = { url: DEFAULT_SUPABASE_URL, key: DEFAULT_SUPABASE_ANON_KEY, slot: DEFAULT_SAVE_SLOT, ...store.json(K_CFG, {}) };
    this.own = DEFAULT_SAVE_SLOT === "auto"; // every player has a separate save
    if (!this.cfg.slot || this.cfg.slot === "auto") {
      this.cfg.slot = this.own ? newSlot() : DEFAULT_SAVE_SLOT;
      if (this.own) this.writeCfg();
    }
    this.invite = new Signal(null); // slot from a save link, waiting for a yes or no
    this.hash = this.hashOf(this.data);
    this.pushedHash = null;
    this.provider = null;
    this.blocked = false;
    this.sandbox = typeof window !== "undefined" && !!(window.claude && window.claude.use);
    this.status = new Signal({ s: "local", label: "Local save", detail: "Progress is kept on this device." });
    this.booted = new Signal(false);
    this.onHydrate = null;
    this.onToast = null;
    this.timer = null;
    this.busy = null;
    this.fails = 0;
    this.retry = null;
    this.known = undefined; // known: version of the cloud row this device last saw
  }
  clean(raw) {
    const out = {
      v: 1,
      updated_at: (raw && raw.updated_at) || new Date(0).toISOString(),
      chars: {},
      gone: (raw && raw.gone) || {},
      last: (raw && raw.last) || null,
    };
    for (const k of CLASS_KEYS) {
      const c = raw && raw.chars && repairCharacter(raw.chars[k]);
      if (c) {
        c.at = c.at || out.updated_at;
        out.chars[k] = c;
      }
    }
    return out;
  }
  hashOf(d) {
    return strHash(JSON.stringify(d.chars, (k, v) => (k === "at" || k === "played" ? undefined : v)) + JSON.stringify(d.gone));
  }
  writeLocal() {
    return store.set(K_SAVE, JSON.stringify(this.data));
  }

  /* Called on every meaningful state change: instant local write, debounced cloud push. */
  touch(char, urgent) {
    if (char) {
      this.data.chars[char.cls] = char;
      this.data.last = char.cls;
    }
    const h = this.hashOf(this.data);
    if (h !== this.hash) {
      this.hash = h;
      const now = new Date().toISOString();
      this.data.updated_at = now;
      if (char) char.at = now;
    }
    this.writeLocal();
    if (urgent) this.schedule(1200);
  }
  remove(cls) {
    this.backup("Before deleting " + CLASSES[cls].name);
    const now = new Date().toISOString();
    delete this.data.chars[cls];
    this.data.gone[cls] = now;
    this.data.updated_at = now;
    if (this.data.last === cls) this.data.last = null;
    this.hash = this.hashOf(this.data);
    this.writeLocal();
    this.schedule(300);
  }
  dirty() {
    return this.hash !== this.pushedHash;
  }

  /* ---- rolling backups (3 kept) ---- */
  backup(label) {
    if (!Object.keys(this.data.chars).length) return;
    const json = JSON.stringify(this.data),
      first = store.json(K_BAK + 0, null);
    if (first && first.json === json) return;
    for (let i = 1; i >= 0; i--) {
      const v = store.get(K_BAK + i);
      if (v) store.set(K_BAK + (i + 1), v);
    }
    store.set(K_BAK + 0, JSON.stringify({ at: new Date().toISOString(), label, json }));
  }
  backups() {
    const out = [];
    for (let i = 0; i < 3; i++) {
      const b = store.json(K_BAK + i, null);
      if (!b) continue;
      try {
        const d = this.clean(JSON.parse(b.json));
        out.push({ i, at: b.at, label: b.label, chars: Object.values(d.chars).map((c) => `${CLASSES[c.cls].name} Lv. ${c.level}`) });
      } catch (e) {
        /* unreadable backup */
      }
    }
    return out;
  }
  restore(i) {
    const b = store.json(K_BAK + i, null);
    if (!b) return false;
    const d = this.clean(JSON.parse(b.json)),
      now = new Date().toISOString();
    this.backup("Before restoring");
    d.updated_at = now;
    d.gone = {};
    for (const k in d.chars) d.chars[k].at = now;
    this.data = d;
    this.hash = this.hashOf(d);
    this.writeLocal();
    this.schedule(300);
    if (this.onHydrate) this.onHydrate(null);
    return true;
  }

  /* ---- cloud ---- */
  setStatus(s, detail) {
    const label = { synced: "Cloud synced", syncing: "Syncing...", offline: "Offline (queued)", local: "Local save" }[s];
    const cur = this.status.v;
    if (cur.s !== s || cur.detail !== detail)
      this.status.set({ s, label, detail: detail || "", provider: this.provider && this.provider.name });
  }
  /* Only what differs from the constants is stored, so a key changed in the file reaches every player. */
  writeCfg() {
    const c = this.cfg,
      o = { slot: c.slot };
    if (c.url !== DEFAULT_SUPABASE_URL) o.url = c.url;
    if (c.key !== DEFAULT_SUPABASE_ANON_KEY) o.key = c.key;
    store.set(K_CFG, JSON.stringify(o));
  }
  async setConfig(cfg) {
    const old = this.cfg;
    if (this.connecting) await this.connecting;
    if (this.busy) await this.busy;
    this.cfg = { ...this.cfg, ...cfg };
    if (this.cfg.slot === "auto") this.cfg.slot = newSlot();
    /* A different save: forget what was agreed with the old one, and never carry old deletions across. */
    if (this.cfg.slot !== old.slot || this.cfg.url !== old.url) {
      this.backup("Before switching saves");
      this.base = {};
      store.set(K_BASE, "{}");
      this.data.gone = {};
      const now = new Date().toISOString();
      for (const k in this.data.chars) this.data.chars[k].at = now;
      this.hash = this.hashOf(this.data);
      this.writeLocal();
    }
    this.writeCfg();
    this.blocked = false;
    this.pushedHash = null;
    return this.connect();
  }
  link() {
    return window.location.origin + window.location.pathname + window.location.search + "#save=" + this.cfg.slot;
  }
  /* Reads a save link, then removes it from the address bar so the page can be shared safely. */
  readLink() {
    if (!/[#&]save=/.test(window.location.hash)) return;
    const s = slotFrom(window.location.hash);
    try {
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
    } catch (e) {
      /* sandboxed */
    }
    if (s && s !== this.cfg.slot && this.hasSupabase()) this.invite.set(s);
  }
  /* Who is behind a slot, without changing anything here. */
  async look(slot) {
    const row = await new SupabaseProvider({ ...this.cfg, slot }).pull();
    return row && row.data ? Object.values(this.clean(row.data).chars) : [];
  }
  hasSupabase() {
    return !!(this.cfg.url && this.cfg.key && !isSecretKey(this.cfg.key));
  }
  async chooseProvider() {
    if (this.hasSupabase() && !this.blocked) return new SupabaseProvider(this.cfg);
    if (this.sandbox) {
      try {
        return await ClaudeProvider.open(this.cfg.slot || DEFAULT_SAVE_SLOT);
      } catch (e) {
        return null;
      }
    }
    return null;
  }
  /* Only one connection attempt at a time, however many tabs-visible events arrive. */
  connect() {
    return (
      this.connecting ||
      (this.connecting = this.open().finally(() => {
        this.connecting = null;
      }))
    );
  }
  async open() {
    this.provider = null;
    this.known = undefined;
    if (this.cfg.key && isSecretKey(this.cfg.key)) {
      this.setStatus("offline", SECRET_MSG);
      this.booted.set(true);
      return false;
    }
    if (!this.hasSupabase() && !this.sandbox) {
      this.setStatus("local", "Add your Supabase project in Settings to sync between devices.");
      this.booted.set(true);
      return false;
    }
    this.setStatus("syncing", "Checking for newer progress");
    let ok = false;
    try {
      this.provider = await this.chooseProvider();
      if (!this.provider) {
        this.setStatus("local", "No cloud store is available here. Progress is kept on this device.");
        this.booted.set(true);
        return false;
      }
      await this.reconcile();
      ok = true;
    } catch (e) {
      if (e.kind === "network" && this.sandbox && this.provider instanceof SupabaseProvider) {
        this.blocked = true;
        try {
          this.provider = await this.chooseProvider();
          if (this.provider) {
            await this.reconcile();
            ok = true;
          }
        } catch (e2) {
          this.fail(e2);
        }
      } else this.fail(e);
    }
    this.booted.set(true);
    return ok;
  }
  /* Newest copy wins, per character. If both sides changed since they last agreed, the one
     with more progress wins, and the other is kept as a local backup. */
  async reconcile() {
    if (!this.provider) return;
    this.setStatus("syncing", "Checking for newer progress");
    const row = await this.provider.pull();
    this.known = row ? stamp(row.updated_at) : null;
    this.sending = null;
    if (!row || !row.data) {
      if (Object.keys(this.data.chars).length) await this.pushNow();
      else {
        this.pushedHash = this.hash;
        this.setStatus("synced", "Connected. Nothing to sync yet.");
      }
      return;
    }
    const cloud = this.clean(row.data),
      took = [],
      keep = [];
    const out = { v: 1, updated_at: this.data.updated_at, chars: {}, gone: { ...cloud.gone, ...this.data.gone }, last: this.data.last };
    for (const k of new Set([...Object.keys(cloud.gone), ...Object.keys(this.data.gone)]))
      out.gone[k] = [cloud.gone[k], this.data.gone[k]].filter(Boolean).sort().pop();
    for (const k of CLASS_KEYS) {
      let l = this.data.chars[k],
        c = cloud.chars[k];
      if (l && out.gone[k] && l.at <= out.gone[k]) l = null;
      if (c && out.gone[k] && c.at <= out.gone[k]) {
        c = null;
        keep.push(k);
      }
      if (!l && !c) continue;
      let useCloud;
      if (!l) useCloud = true;
      else if (!c) useCloud = false;
      else {
        const lt = Date.parse(l.at),
          ct = Date.parse(c.at),
          b = this.base[k] ? Date.parse(this.base[k]) : 0;
        if (lt === ct) useCloud = false;
        else if (ct === b) useCloud = false;
        else if (lt === b) useCloud = true;
        else useCloud = progressOf(c) === progressOf(l) ? ct > lt : progressOf(c) > progressOf(l);
        if (lt !== ct && !useCloud) keep.push(k);
      }
      out.chars[k] = useCloud ? c : l;
      if (useCloud) took.push(k);
      else if (!c) keep.push(k);
    }
    const lostLocal = Object.keys(this.data.chars).some((k) => !out.chars[k]);
    if (took.length || lostLocal) {
      this.backup("Before cloud sync");
      out.last = cloud.last || this.data.last;
      out.updated_at = Date.parse(cloud.updated_at) > Date.parse(this.data.updated_at) ? cloud.updated_at : this.data.updated_at;
      this.data = out;
      this.hash = this.hashOf(out);
      this.writeLocal();
      const best = took.map((k) => out.chars[k]).sort((a, b) => (a.at < b.at ? 1 : -1))[0];
      if (best && this.onToast) this.onToast(`Synced latest progress from Cloud (Lv. ${best.level})`);
      if (this.onHydrate) this.onHydrate(took);
    } else {
      this.data.gone = out.gone;
    }
    if (keep.length) await this.pushNow();
    else {
      this.pushedHash = this.hash;
      this.agree();
      this.setStatus("synced", this.syncDetail());
    }
  }
  agree() {
    for (const k in this.data.chars) this.base[k] = this.data.chars[k].at;
    store.set(K_BASE, JSON.stringify(this.base));
    this.fails = 0;
  }
  syncDetail() {
    return `${this.provider instanceof SupabaseProvider ? "Supabase" : "Private Claude storage"}, ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
  }
  schedule(ms) {
    if (!this.provider) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.sync(), ms);
  }
  /* One push at a time; a change during a push queues exactly one more. */
  async sync() {
    if (!this.provider || !this.dirty()) return;
    if (this.busy) {
      this.again = true;
      return;
    }
    this.busy = (async () => {
      try {
        /* Another device may have saved since. If so, merge first instead of overwriting it. */
        if (this.known === undefined || (await this.provider.peek()) !== this.known) await this.reconcile();
        else await this.pushNow();
      } catch (e) {
        this.fail(e);
      }
    })();
    await this.busy;
    this.busy = null;
    if (this.again) {
      this.again = false;
      this.schedule(1500);
    }
  }
  async pushNow(leaving) {
    this.data.updated_at = new Date().toISOString();
    const h = this.hash,
      snap = JSON.parse(JSON.stringify(this.data)),
      seq = (this.seq = (this.seq || 0) + 1);
    const mine = [this.known, this.sending].filter(Boolean); // versions this device knows it is allowed to replace
    this.sending = snap.updated_at;
    this.setStatus("syncing", "Saving to the cloud");
    if (leaving && mine.length && this.provider.swap) {
      /* Another device saved in between: merge right away if the page is still alive, otherwise on the next visit. */
      if (!(await this.provider.swap(snap, mine))) {
        this.known = undefined;
        await this.reconcile();
        return;
      }
    } else await this.provider.push(snap, leaving);
    if (seq < (this.acked || 0)) {
      this.known = undefined;
      this.pushedHash = null;
      return;
    } // answers arrived out of order: look again before the next write
    this.acked = seq;
    this.known = snap.updated_at;
    this.pushedHash = h;
    for (const k in snap.chars) this.base[k] = snap.chars[k].at;
    store.set(K_BASE, JSON.stringify(this.base));
    this.fails = 0;
    this.setStatus("synced", this.syncDetail());
  }
  fail(e) {
    this.fails++;
    this.lastError = e.message;
    this.setStatus("offline", e.kind === "network" ? "No connection. Your progress is safe here and will sync later." : e.message);
    clearTimeout(this.retry);
    this.retry = setTimeout(() => this.resume(), Math.min(60000, 4000 * Math.pow(1.7, this.fails)));
  }
  async resume() {
    if (!this.hasSupabase() && !this.sandbox) return;
    if (this.busy || this.connecting) return;
    if (!this.provider) {
      await this.connect();
      return;
    }
    this.busy = this.reconcile().catch((e) => this.fail(e));
    await this.busy;
    this.busy = null;
  }
  /* Page is going away: last write, sent with keepalive so it outlives the tab. */
  flush() {
    this.writeLocal();
    if (!this.provider || !this.dirty()) return;
    clearTimeout(this.timer);
    /* Safe even with a sync in flight: a conditional write can never replace newer progress. */
    if (this.provider.swap && this.known !== undefined) this.pushNow(true).catch((e) => this.fail(e));
    else this.sync();
  }
  async test(cfg) {
    if (!cfg.url || !cfg.key) return { ok: false, msg: "Enter both the project URL and the key." };
    if (isSecretKey(cfg.key)) return { ok: false, msg: SECRET_MSG };
    if (!/^https?:\/\//.test(cfg.url.trim())) return { ok: false, msg: "The URL should start with https://" };
    try {
      const row = await new SupabaseProvider(cfg).pull();
      return { ok: true, msg: row ? "Connected. A save already exists in this slot." : "Connected. This slot is empty and ready." };
    } catch (e) {
      if (e.kind === "network" && this.sandbox)
        return {
          ok: false,
          msg: "claude.ai blocks calls to other sites from inside a preview, so Supabase can't be reached here. The same settings work once you host the game yourself.",
        };
      return { ok: false, msg: e.message };
    }
  }
}

/* ============================ 5. SOUND (synthesised, no files) ============= */

class Sound {
  constructor(settings) {
    this.set = settings;
    this.ctx = null;
    this.last = {};
    this.heat = 0;
    this.zone = "hub";
    this.nextBar = 0;
    this.bar = 0;
  }
  unlock() {
    if (this.ctx) {
      if (this.ctx.state === "suspended" && !document.hidden) this.ctx.resume().catch(() => {});
      return;
    }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    try {
      const c = (this.ctx = new AC());
      this.out = c.createGain();
      const comp = c.createDynamicsCompressor();
      comp.threshold.value = -16;
      comp.ratio.value = 5;
      this.out.connect(comp);
      comp.connect(c.destination);
      this.sfx = c.createGain();
      this.mus = c.createGain();
      this.sfx.connect(this.out);
      this.mus.connect(this.out);
      const len = c.sampleRate,
        buf = c.createBuffer(1, len, len),
        d = buf.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = R() * 2 - 1;
      this.noiseBuf = buf;
      /* short synthetic room so hits do not sound dry */
      const ir = c.createBuffer(2, Math.floor(len * 1.4), len);
      for (let ch = 0; ch < 2; ch++) {
        const q = ir.getChannelData(ch);
        for (let i = 0; i < q.length; i++) q[i] = (R() * 2 - 1) * Math.pow(1 - i / q.length, 3.2);
      }
      this.rev = c.createConvolver();
      this.rev.buffer = ir;
      const rg = c.createGain();
      rg.gain.value = 0.22;
      this.rev.connect(rg);
      rg.connect(this.out);
      this.volumes();
      if (c.state === "suspended") c.resume().catch(() => {});
      this.loop = setInterval(() => this.music(), 400);
    } catch (e) {
      this.ctx = null;
    }
  }
  volumes() {
    if (!this.ctx) return;
    const s = this.set;
    this.out.gain.value = s.master / 100;
    this.sfx.gain.value = (s.sfx / 100) * 0.9;
    this.mus.gain.value = (s.music / 100) * 0.5;
  }
  pause(on) {
    if (!this.ctx) return;
    (on ? this.ctx.suspend() : this.ctx.resume()).catch(() => {});
  }
  close() {
    clearInterval(this.loop);
    if (this.ctx) {
      this.ctx.close().catch(() => {});
      this.ctx = null;
    }
  }

  chain(v, pan, wet, bus) {
    const c = this.ctx,
      g = c.createGain();
    g.gain.value = 0;
    let end = g;
    if (pan && c.createStereoPanner) {
      const p = c.createStereoPanner();
      p.pan.value = clamp(pan, -0.8, 0.8);
      g.connect(p);
      end = p;
    }
    end.connect(bus || this.sfx);
    if (wet) end.connect(this.rev);
    return g;
  }
  tone(o) {
    const c = this.ctx,
      t = c.currentTime + (o.at || 0),
      g = this.chain(o.v, o.pan, o.wet, o.bus),
      osc = c.createOscillator();
    osc.type = o.type || "sine";
    osc.frequency.setValueAtTime(o.f, t);
    if (o.f2) osc.frequency.exponentialRampToValueAtTime(Math.max(20, o.f2), t + (o.glide || o.d));
    if (o.det) osc.detune.value = o.det;
    let n = osc;
    if (o.lp) {
      const f = c.createBiquadFilter();
      f.type = "lowpass";
      f.frequency.value = o.lp;
      f.Q.value = o.q || 0.7;
      osc.connect(f);
      n = f;
    }
    n.connect(g);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(o.v, t + (o.a || 0.004));
    g.gain.exponentialRampToValueAtTime(0.0001, t + (o.a || 0.004) + o.d);
    osc.start(t);
    osc.stop(t + (o.a || 0.004) + o.d + 0.03);
  }
  noise(o) {
    const c = this.ctx,
      t = c.currentTime + (o.at || 0),
      g = this.chain(o.v, o.pan, o.wet, o.bus),
      s = c.createBufferSource(),
      f = c.createBiquadFilter();
    s.buffer = this.noiseBuf;
    s.loop = true;
    f.type = o.type || "bandpass";
    f.Q.value = o.q || 1;
    f.frequency.setValueAtTime(o.f, t);
    if (o.f2) f.frequency.exponentialRampToValueAtTime(Math.max(30, o.f2), t + o.d);
    s.connect(f);
    f.connect(g);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(o.v, t + (o.a || 0.004));
    g.gain.exponentialRampToValueAtTime(0.0001, t + (o.a || 0.004) + o.d);
    s.start(t, R() * 0.8);
    s.stop(t + (o.a || 0.004) + o.d + 0.03);
  }
  play(name, pan = 0, vol = 1) {
    if (!this.ctx || this.ctx.state !== "running" || this.set.master <= 0 || this.set.sfx <= 0) return;
    const now = this.ctx.currentTime,
      gap = { hit: 0.045, swing: 0.06, bolt: 0.05, knives: 0.05, gold: 0.05, die: 0.05, telegraph: 0.12 }[name] || 0.03;
    if (now - (this.last[name] || -1) < gap) return;
    this.last[name] = now;
    const T = (o) => this.tone({ pan, ...o, v: o.v * vol }),
      N = (o) => this.noise({ pan, ...o, v: o.v * vol }),
      j = rnd(0.94, 1.06);
    switch (name) {
      case "swing":
        N({ f: 900 * j, f2: 3400, q: 1.4, d: 0.13, v: 0.22 });
        break;
      case "hit":
        N({ f: 1500 * j, f2: 400, q: 0.8, d: 0.09, v: 0.36 });
        T({ f: 190 * j, f2: 70, d: 0.1, v: 0.3, type: "triangle" });
        break;
      case "crit":
        N({ f: 2600, f2: 500, q: 0.8, d: 0.16, v: 0.5 });
        T({ f: 260, f2: 55, d: 0.2, v: 0.5, type: "triangle" });
        T({ f: 1900 * j, f2: 900, d: 0.12, v: 0.12, type: "square", lp: 3000 });
        break;
      case "bolt":
        N({ f: 700, f2: 2200, q: 1.2, d: 0.13, v: 0.2 });
        T({ f: 520 * j, f2: 210, d: 0.12, v: 0.14, type: "sawtooth", lp: 1600 });
        break;
      case "fireball":
        N({ f: 320, f2: 1300, q: 0.7, d: 0.34, v: 0.4 });
        T({ f: 150, f2: 320, d: 0.25, v: 0.2, type: "sawtooth", lp: 700 });
        break;
      case "explode":
        N({ f: 1200, f2: 90, q: 0.5, d: 0.5, v: 0.75, type: "lowpass", wet: 1 });
        T({ f: 120, f2: 34, d: 0.45, v: 0.7 });
        break;
      case "meteor":
        N({ f: 1800, f2: 60, q: 0.4, d: 1.1, v: 0.95, type: "lowpass", wet: 1 });
        T({ f: 92, f2: 26, d: 0.9, v: 0.95 });
        break;
      case "ring":
        N({ f: 260, f2: 2400, q: 0.6, d: 0.42, v: 0.5, wet: 1 });
        T({ f: 90, f2: 240, d: 0.3, v: 0.4 });
        break;
      case "ward":
        T({ f: 330, d: 0.9, v: 0.16, wet: 1 });
        T({ f: 495, d: 0.9, v: 0.13, wet: 1, at: 0.05 });
        T({ f: 660, d: 1.0, v: 0.1, wet: 1, at: 0.1 });
        break;
      case "knives":
        N({ f: 3200 * j, f2: 6200, q: 3, d: 0.08, v: 0.16 });
        break;
      case "blink":
        N({ f: 4200, f2: 260, q: 1.4, d: 0.24, v: 0.36, wet: 1 });
        T({ f: 880, f2: 110, d: 0.22, v: 0.16 });
        break;
      case "vanish":
        N({ f: 2000, f2: 160, q: 0.8, d: 0.6, v: 0.34, wet: 1 });
        break;
      case "dash":
        N({ f: 500, f2: 1700, q: 0.8, d: 0.2, v: 0.3 });
        break;
      case "leap":
        N({ f: 300, f2: 1200, q: 0.8, d: 0.35, v: 0.3 });
        break;
      case "slam":
        T({ f: 130, f2: 32, d: 0.4, v: 0.9 });
        N({ f: 900, f2: 100, q: 0.5, d: 0.35, v: 0.6, type: "lowpass", wet: 1 });
        break;
      case "wave":
        N({ f: 1200, f2: 4200, q: 2, d: 0.24, v: 0.3, wet: 1 });
        T({ f: 640, f2: 320, d: 0.2, v: 0.12, type: "triangle" });
        break;
      case "oath":
        T({ f: 110, d: 0.8, v: 0.4, type: "sawtooth", lp: 500, wet: 1 });
        T({ f: 165, d: 0.8, v: 0.25, type: "sawtooth", lp: 600, wet: 1 });
        break;
      case "ult":
        T({ f: 82, f2: 41, d: 1.6, v: 0.7, type: "sawtooth", lp: 420, wet: 1 });
        N({ f: 200, f2: 5000, q: 0.7, d: 0.9, v: 0.4, wet: 1 });
        T({ f: 440, f2: 880, d: 0.8, v: 0.14, wet: 1 });
        break;
      case "hurt":
        T({ f: 210 * j, f2: 85, d: 0.18, v: 0.45, type: "sawtooth", lp: 900 });
        N({ f: 700, d: 0.1, v: 0.3 });
        break;
      case "dodge":
        T({ f: 900, f2: 1800, d: 0.1, v: 0.16 });
        break;
      case "die":
        N({ f: 700 * j, f2: 120, q: 0.7, d: 0.28, v: 0.3 });
        T({ f: 150 * j, f2: 48, d: 0.25, v: 0.25, type: "triangle" });
        break;
      case "gold":
        T({ f: 1760 * j, d: 0.07, v: 0.1, type: "square", lp: 5000 });
        T({ f: 2640 * j, d: 0.1, v: 0.08, at: 0.05, type: "square", lp: 6000 });
        break;
      case "loot":
        T({ f: 523, d: 0.16, v: 0.16, type: "triangle" });
        T({ f: 784, d: 0.24, v: 0.15, at: 0.07, type: "triangle", wet: 1 });
        break;
      case "lootEpic":
        [523, 659, 784, 1047].forEach((f, i) => T({ f, d: 0.5, v: 0.17, at: i * 0.07, type: "triangle", wet: 1 }));
        break;
      case "lootLegend":
        [392, 523, 659, 784, 1047, 1319].forEach((f, i) => {
          T({ f, d: 1.3, v: 0.18, at: i * 0.09, type: "triangle", wet: 1 });
          T({ f: f * 2, d: 0.8, v: 0.05, at: i * 0.09, wet: 1 });
        });
        T({ f: 65, d: 1.8, v: 0.5 });
        break;
      case "level":
        [392, 494, 587, 784].forEach((f, i) => T({ f, d: 0.9, v: 0.2, at: i * 0.11, type: "triangle", wet: 1 }));
        T({ f: 98, d: 1.6, v: 0.4 });
        break;
      case "quest":
        [587, 740, 880].forEach((f, i) => T({ f, d: 0.6, v: 0.16, at: i * 0.1, type: "triangle", wet: 1 }));
        break;
      case "click":
        T({ f: 700, f2: 480, d: 0.05, v: 0.1, type: "triangle" });
        break;
      case "open":
        N({ f: 900, f2: 2600, q: 1.5, d: 0.12, v: 0.1 });
        T({ f: 300, f2: 420, d: 0.1, v: 0.08, type: "triangle" });
        break;
      case "equip":
        N({ f: 2400, q: 4, d: 0.07, v: 0.24 });
        T({ f: 340, f2: 210, d: 0.12, v: 0.2, type: "triangle" });
        break;
      case "deny":
        T({ f: 170, d: 0.12, v: 0.16, type: "square", lp: 700 });
        T({ f: 140, d: 0.16, v: 0.16, at: 0.09, type: "square", lp: 700 });
        break;
      case "potion":
        T({ f: 300, f2: 760, d: 0.28, v: 0.18 });
        N({ f: 1200, f2: 3000, q: 3, d: 0.25, v: 0.1 });
        break;
      case "gather":
        N({ f: 1800 * j, q: 5, d: 0.06, v: 0.34 });
        T({ f: 620 * j, d: 0.09, v: 0.16, type: "triangle", wet: 1 });
        break;
      case "forge":
        T({ f: 1250, d: 0.5, v: 0.22, type: "square", lp: 4200, wet: 1 });
        T({ f: 1874, d: 0.4, v: 0.1, wet: 1 });
        N({ f: 3400, q: 2, d: 0.09, v: 0.4 });
        break;
      case "telegraph":
        T({ f: 220, f2: 300, d: 0.22, v: 0.09, type: "triangle" });
        break;
      case "roar":
        T({ f: 95, f2: 48, d: 1.3, v: 0.75, type: "sawtooth", lp: 520, wet: 1 });
        T({ f: 101, f2: 44, d: 1.3, v: 0.6, type: "sawtooth", lp: 460, wet: 1 });
        N({ f: 420, f2: 120, q: 0.8, d: 1.2, v: 0.5, wet: 1 });
        break;
      case "portal":
        T({ f: 130, f2: 390, d: 1.0, v: 0.3, wet: 1 });
        N({ f: 400, f2: 5200, q: 1, d: 0.9, v: 0.3, wet: 1 });
        break;
      case "death":
        T({ f: 220, f2: 55, d: 1.5, v: 0.45, type: "triangle", wet: 1 });
        T({ f: 165, f2: 41, d: 1.8, v: 0.4, wet: 1 });
        break;
      case "chest":
        T({ f: 220, f2: 440, d: 0.3, v: 0.2, type: "triangle", wet: 1 });
        [659, 880, 1109].forEach((f, i) => T({ f, d: 0.7, v: 0.14, at: 0.2 + i * 0.08, wet: 1 }));
        break;
      case "zap":
        N({ f: 5200, f2: 900, q: 2, d: 0.16, v: 0.4 });
        T({ f: 1500, f2: 200, d: 0.12, v: 0.14, type: "sawtooth", lp: 4000 });
        break;
      case "beam":
        T({ f: 880, f2: 440, d: 0.4, v: 0.14, type: "sawtooth", lp: 2600, wet: 1 });
        break;
      default:
        break;
    }
  }
  /* Slow generative score: pad, bells, and a drum layer that rises with combat. */
  music() {
    if (!this.ctx || this.ctx.state !== "running" || this.set.music <= 0 || this.set.master <= 0) return;
    const now = this.ctx.currentTime;
    if (this.nextBar < now - 1) this.nextBar = now + 0.1;
    while (this.nextBar < now + 0.9) {
      const Z = {
        hub: [146.8, [0, 3, 7, 10, 14], 0.9],
        woods: [130.8, [0, 2, 3, 7, 10], 1],
        ash: [98, [0, 1, 5, 7, 8], 0.8],
        cavern: [164.8, [0, 2, 7, 9, 11], 1.2],
        rift: [110, [0, 1, 6, 7, 10], 1],
      }[this.zone] || [130.8, [0, 3, 7], 1];
      const [root, scale, bright] = Z,
        at = this.nextBar - now,
        step = [0, -4, -2, -5, 3, -4, -7, -2][this.bar % 8],
        n = (s) => root * Math.pow(2, s / 12),
        bus = this.mus,
        dur = 3.6;
      [0, 7, 12, scale[1] + 12].forEach((s, i) => {
        for (const det of [-6, 6])
          this.tone({
            f: n(step + s),
            det,
            type: "sawtooth",
            lp: 420 * bright,
            a: 1.3,
            d: 3.4,
            v: i === 0 ? 0.075 : 0.045,
            at,
            bus,
            wet: i > 1,
          });
      });
      this.tone({ f: n(step - 12), a: 0.5, d: 3.4, v: 0.16, at, bus });
      const bells = this.zone === "cavern" ? 5 : this.zone === "ash" ? 1 : 3;
      for (let i = 0; i < bells; i++)
        if (chance(0.62))
          this.tone({
            f: n(step + pick(scale) + 24 + (chance(0.3) ? 12 : 0)),
            type: "triangle",
            d: 1.7,
            v: rnd(0.025, 0.06),
            at: at + irnd(0, 7) * (dur / 8),
            bus,
            wet: 1,
            pan: rnd(-0.6, 0.6),
          });
      if (this.heat > 0.15)
        for (let i = 0; i < 8; i++) {
          const v = this.heat * (i % 4 === 0 ? 0.42 : i % 2 ? 0.12 : 0.22);
          this.tone({ f: i % 4 === 0 ? 70 : 105, f2: 38, d: 0.22, v, at: at + i * (dur / 8), bus });
          if (i % 2) this.noise({ f: 5200, q: 1, d: 0.05, v: v * 0.35, at: at + i * (dur / 8), bus });
        }
      this.nextBar += dur;
      this.bar++;
    }
  }
}

/* ============================ 6. PROCEDURAL ART ============================
   Everything is drawn once with vector paths into an offscreen canvas ("baked"),
   given a rim light, contact shade and outline, then blitted. Per-frame cost is
   a drawImage, which is what keeps Safari cool. No canvas `filter` is used.
   ========================================================================== */
const Art = {
  scale: 2,
  cache: new Map(),
  clear() {
    this.cache.clear();
  },
  get(key, make) {
    let v = this.cache.get(key);
    if (!v) {
      v = make();
      this.cache.set(key, v);
    }
    return v;
  },
  /* Draw into a w*h unit sprite whose origin (feet) sits at ax, ay. */
  bake(w, h, ax, ay, draw, fin, sc) {
    const s = sc || this.scale,
      c = mkCanvas(w * s, h * s),
      g = c.getContext("2d");
    g.setTransform(s, 0, 0, s, ax * s, ay * s);
    g.lineJoin = "round";
    g.lineCap = "round";
    draw(g);
    if (fin) this.finish(c, s, fin);
    return { c, w, h, ax, ay };
  },
  finish(c, s, o) {
    const w = c.width,
      h = c.height,
      g = c.getContext("2d");
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.globalAlpha = 1;
    if (o.ao) {
      g.globalCompositeOperation = "source-atop";
      const gr = g.createLinearGradient(0, h * 0.4, 0, h);
      gr.addColorStop(0, "rgba(12,6,22,0)");
      gr.addColorStop(1, `rgba(12,6,22,${o.ao})`);
      g.fillStyle = gr;
      g.fillRect(0, 0, w, h);
    }
    if (o.rim) {
      const m = mkCanvas(w, h),
        k = m.getContext("2d"),
        d = (o.rimW || 1.2) * s;
      k.drawImage(c, 0, 0);
      k.globalCompositeOperation = "source-in";
      k.fillStyle = o.rim;
      k.fillRect(0, 0, w, h);
      k.globalCompositeOperation = "destination-out";
      k.drawImage(c, d, d * 1.15);
      g.globalCompositeOperation = "source-atop";
      g.globalAlpha = o.rimA || 0.5;
      g.drawImage(m, 0, 0);
      g.globalAlpha = 1;
    }
    if (o.line) {
      const m = mkCanvas(w, h),
        k = m.getContext("2d"),
        d = (o.lineW || 0.8) * s;
      for (let i = 0; i < 8; i++) k.drawImage(c, Math.cos((i * TAU) / 8) * d, Math.sin((i * TAU) / 8) * d);
      k.globalCompositeOperation = "source-in";
      k.fillStyle = o.line;
      k.fillRect(0, 0, w, h);
      g.globalCompositeOperation = "destination-over";
      g.drawImage(m, 0, 0);
    }
    g.globalCompositeOperation = "source-over";
  },
  /* Soft additive glow, tinted once per colour. */
  glow(col) {
    return this.get("glow" + col, () => {
      const c = mkCanvas(96, 96),
        g = c.getContext("2d"),
        r = g.createRadialGradient(48, 48, 0, 48, 48, 48);
      [
        [0, 1],
        [0.12, 0.8],
        [0.3, 0.4],
        [0.55, 0.13],
        [0.8, 0.03],
        [1, 0],
      ].forEach(([p, a]) => r.addColorStop(p, rgba(col, a)));
      g.fillStyle = r;
      g.fillRect(0, 0, 96, 96);
      return c;
    });
  },
  /* Hot core: white centre falling into the colour. Used for sparks and bolts. */
  spark(col) {
    return this.get("spark" + col, () => {
      const c = mkCanvas(48, 48),
        g = c.getContext("2d"),
        r = g.createRadialGradient(24, 24, 0, 24, 24, 24);
      r.addColorStop(0, "rgba(255,255,255,1)");
      r.addColorStop(0.18, rgba(mixHex(col, "#ffffff", 0.6), 0.95));
      r.addColorStop(0.42, rgba(col, 0.55));
      r.addColorStop(0.75, rgba(col, 0.1));
      r.addColorStop(1, rgba(col, 0));
      g.fillStyle = r;
      g.fillRect(0, 0, 48, 48);
      return c;
    });
  },
  light(col) {
    return this.get("light" + col, () => {
      const c = mkCanvas(128, 128),
        g = c.getContext("2d"),
        r = g.createRadialGradient(64, 64, 0, 64, 64, 64);
      [
        [0, 1],
        [0.2, 0.82],
        [0.45, 0.42],
        [0.7, 0.14],
        [1, 0],
      ].forEach(([p, a]) => r.addColorStop(p, rgba(col, a)));
      g.fillStyle = r;
      g.fillRect(0, 0, 128, 128);
      return c;
    });
  },
  puff(col) {
    return this.get("puff" + col, () => {
      const c = mkCanvas(64, 64),
        g = c.getContext("2d"),
        q = seeded(7);
      for (let i = 0; i < 9; i++) {
        const x = 32 + (q() - 0.5) * 26,
          y = 32 + (q() - 0.5) * 26,
          r = 9 + q() * 10,
          gr = g.createRadialGradient(x, y, 0, x, y, r);
        gr.addColorStop(0, rgba(col, 0.34));
        gr.addColorStop(1, rgba(col, 0));
        g.fillStyle = gr;
        g.fillRect(0, 0, 64, 64);
      }
      return c;
    });
  },
  shadow() {
    return this.get("shadow", () => {
      const c = mkCanvas(64, 64),
        g = c.getContext("2d"),
        r = g.createRadialGradient(32, 32, 0, 32, 32, 32);
      r.addColorStop(0, "rgba(4,2,12,.62)");
      r.addColorStop(0.55, "rgba(4,2,12,.4)");
      r.addColorStop(1, "rgba(4,2,12,0)");
      g.fillStyle = r;
      g.fillRect(0, 0, 64, 64);
      return c;
    });
  },
  /* Rune circle, laid flat on the ground by the renderer. */
  rune(col, style = 0) {
    return this.get("rune" + col + style, () => {
      const n = 256,
        c = mkCanvas(n, n),
        g = c.getContext("2d"),
        q = seeded(91 + style * 13);
      g.translate(n / 2, n / 2);
      g.strokeStyle = col;
      g.fillStyle = col;
      g.lineCap = "round";
      const ring = (r, w, a) => {
        g.globalAlpha = a;
        g.lineWidth = w;
        g.beginPath();
        g.arc(0, 0, r, 0, TAU);
        g.stroke();
      };
      ring(121, 2.5, 0.95);
      ring(116, 1, 0.5);
      ring(94, 1.6, 0.8);
      ring(58, 1.4, 0.7);
      ring(121, 9, 0.12);
      const star = (r, k, st, w) => {
        g.lineWidth = w;
        g.beginPath();
        for (let i = 0; i <= k; i++) {
          const a = (((i * st) % k) / k) * TAU - Math.PI / 2;
          g[i ? "lineTo" : "moveTo"](Math.cos(a) * r, Math.sin(a) * r);
        }
        g.stroke();
      };
      g.globalAlpha = 0.7;
      if (style === 0) star(94, 7, 3, 1.5);
      else if (style === 1) {
        for (let i = 0; i < 9; i++) {
          const a = (i / 9) * TAU;
          g.lineWidth = 1.4;
          g.beginPath();
          g.arc(Math.cos(a) * 47, Math.sin(a) * 47, 47, 0, TAU);
          g.stroke();
        }
      } else {
        star(94, 4, 1, 1.6);
        g.rotate(Math.PI / 4);
        star(94, 4, 1, 1.6);
        g.rotate(-Math.PI / 4);
        star(58, 8, 3, 1.1);
      }
      g.globalAlpha = 0.95;
      g.lineWidth = 2;
      const N = 20;
      for (let i = 0; i < N; i++) {
        g.save();
        g.rotate((i / N) * TAU);
        g.translate(0, -105);
        g.beginPath();
        let x = -3 + q() * 3,
          y = -5;
        g.moveTo(x, y);
        for (let k = 0; k < 3; k++) {
          x = -4 + q() * 8;
          y = -5 + q() * 11;
          g.lineTo(x, y);
        }
        if (q() < 0.5) {
          g.moveTo(-4, 0);
          g.lineTo(4, 0);
        }
        g.stroke();
        g.restore();
      }
      for (let i = 0; i < 6; i++) {
        g.save();
        g.rotate((i / 6) * TAU);
        g.beginPath();
        g.arc(0, -76, 4, 0, TAU);
        g.stroke();
        g.restore();
      }
      return c;
    });
  },
};

/* Closed organic outline through n wobbling points. */
function blobPath(g, cx, cy, rx, ry, q, wob = 0.18, n = 12) {
  const p = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * TAU,
      k = 1 + (q() - 0.5) * 2 * wob;
    p.push([cx + Math.cos(a) * rx * k, cy + Math.sin(a) * ry * k]);
  }
  g.beginPath();
  for (let i = 0; i < n; i++) {
    const a = p[i],
      b = p[(i + 1) % n],
      mx = (a[0] + b[0]) / 2,
      my = (a[1] + b[1]) / 2;
    if (!i) {
      const z = p[n - 1];
      g.moveTo((z[0] + a[0]) / 2, (z[1] + a[1]) / 2);
    }
    g.quadraticCurveTo(a[0], a[1], mx, my);
  }
  g.closePath();
}
function stipple(g, q, cx, cy, rx, ry, n, sz, cols, bias = 0) {
  for (let i = 0; i < n; i++) {
    const a = q() * TAU,
      d = Math.sqrt(q()),
      x = cx + Math.cos(a) * d * rx,
      y = cy + Math.sin(a) * d * ry;
    const lit = clamp(0.5 - (((x - cx) / rx) * 0.45 + ((y - cy) / ry) * 0.75) * 0.6 + (q() - 0.5) * 0.5 + bias, 0, 0.999);
    g.fillStyle = cols[Math.floor(lit * cols.length)];
    g.beginPath();
    g.ellipse(x, y, sz * (0.7 + q() * 0.7), sz * (0.35 + q() * 0.35), q() * Math.PI, 0, TAU);
    g.fill();
  }
}
/* Faceted solid lit from the upper left. Rocks, golems and ore all use it. */
function facet(g, q, cx, cy, rx, ry, cols, n = 9, flat = 0.55) {
  const p = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * TAU + (q() - 0.5) * 0.35,
      k = 0.86 + q() * 0.24;
    p.push([cx + Math.cos(a) * rx * k, cy + Math.sin(a) * ry * k * (Math.sin(a) > 0 ? flat : 1)]);
  }
  const ix = cx - rx * 0.12,
    iy = cy - ry * 0.22,
    inner = p.map(([x, y]) => [lerp(ix, x, 0.45 + q() * 0.14), lerp(iy, y, 0.45 + q() * 0.14)]);
  const shade = (x, y, j) => {
    const l = clamp(0.5 - (((x - cx) / rx) * 0.5 + ((y - cy) / ry) * 0.75) * 0.62 + (j - 0.5) * 0.16, 0, 0.999);
    return cols[Math.floor(l * cols.length)];
  };
  for (let i = 0; i < n; i++) {
    const a = p[i],
      b = p[(i + 1) % n],
      c = inner[(i + 1) % n],
      d = inner[i];
    g.fillStyle = shade((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, q());
    poly(g, [...a, ...b, ...c, ...d]);
    g.fill();
    g.strokeStyle = g.fillStyle;
    g.lineWidth = 0.6;
    g.stroke();
  }
  g.fillStyle = shade(ix - rx * 0.25, iy - ry * 0.3, 0.6);
  g.beginPath();
  inner.forEach((v, i) => g[i ? "lineTo" : "moveTo"](v[0], v[1]));
  g.closePath();
  g.fill();
  return p;
}
function branch(g, q, x, y, a, len, w, depth, col) {
  const x2 = x + Math.cos(a) * len,
    y2 = y + Math.sin(a) * len,
    mx = (x + x2) / 2 + (q() - 0.5) * len * 0.25,
    my = (y + y2) / 2 + (q() - 0.5) * len * 0.2;
  g.strokeStyle = col;
  g.lineWidth = w;
  g.beginPath();
  g.moveTo(x, y);
  g.quadraticCurveTo(mx, my, x2, y2);
  g.stroke();
  if (depth <= 0) return;
  const n = 2 + (q() < 0.35 ? 1 : 0);
  for (let i = 0; i < n; i++) branch(g, q, x2, y2, a + (q() - 0.5) * 1.5, len * (0.62 + q() * 0.2), w * 0.62, depth - 1, col);
}
function crystalShape(g, x, y, ang, len, w, pal) {
  g.save();
  g.translate(x, y);
  g.rotate(ang);
  const cap = w * 1.5,
    lg = g.createLinearGradient(0, 0, 0, -len);
  lg.addColorStop(0, pal[0]);
  lg.addColorStop(0.55, pal[1]);
  lg.addColorStop(1, pal[2]);
  g.fillStyle = lg;
  poly(g, [-w, 2, -w * 0.92, -len + cap, 0, -len, w * 0.92, -len + cap, w, 2]);
  g.fill();
  g.fillStyle = "rgba(255,255,255,.26)";
  poly(g, [-w, 2, -w * 0.92, -len + cap, 0, -len, -w * 0.2, -len + cap * 1.1, -w * 0.25, 2]);
  g.fill();
  g.fillStyle = "rgba(10,4,40,.3)";
  poly(g, [w, 2, w * 0.92, -len + cap, 0, -len, w * 0.35, -len + cap * 1.15, w * 0.4, 2]);
  g.fill();
  g.strokeStyle = "rgba(255,255,255,.6)";
  g.lineWidth = 0.7;
  g.beginPath();
  g.moveTo(-w * 0.2, 0);
  g.lineTo(-w * 0.2, -len + cap * 1.1);
  g.lineTo(0, -len);
  g.stroke();
  g.restore();
}
const flame = (g, x, y, s, cols = ["#ff5a14", "#ffa02e", "#fff0a8"]) => {
  cols.forEach((c, i) => {
    const k = s * (1 - i * 0.3);
    g.fillStyle = c;
    g.beginPath();
    g.moveTo(x, y - k * 2.3);
    g.bezierCurveTo(x + k * 0.5, y - k * 1.3, x + k, y - k * 0.9, x + k * 0.62, y - k * 0.1);
    g.quadraticCurveTo(x, y + k * 0.28, x - k * 0.62, y - k * 0.1);
    g.bezierCurveTo(x - k, y - k * 0.8, x - k * 0.35, y - k * 1.2, x, y - k * 2.3);
    g.fill();
  });
};

const RIM = { woods: "#a9e6d8", ash: "#ffb98a", cavern: "#c4b4ff", hub: "#ffe0a8", rift: "#d8a8ff" };
const PAL = {
  leaf: [
    ["#0f2320", "#17342b", "#23493a", "#326049", "#4b7f5a", "#76a66c"],
    ["#16231c", "#22382a", "#33503a", "#4b6c46", "#6d8c52", "#a0ae68"],
    ["#171d33", "#212c48", "#2f4160", "#43607a", "#5c8493", "#8bb6b4"],
  ],
  bark: ["#1b1412", "#2b1f1a", "#3f2e25", "#584236", "#715746"],
  stone: ["#26272e", "#363842", "#4b4e59", "#656974", "#858a92"],
  moss: ["#2a3d2a", "#3c5636", "#557343", "#7a9455"],
  basalt: ["#161215", "#241c1f", "#352a2c", "#4a3b3b", "#64504c"],
  cave: ["#17142c", "#231f42", "#332d5c", "#483f78", "#665c99"],
  crys: [
    ["#2a2f8f", "#3f8fe0", "#c8fbff"],
    ["#4a1f8c", "#a04ff0", "#f3d6ff"],
    ["#7a1f62", "#f060b0", "#ffe0f2"],
  ],
};

/* ---- Props. Each returns { base, tops:[sway layers], glow:[x,y,r,col], light:[z,r,col] } ---- */
const PROP = {
  oak: {
    n: 3,
    r: 15,
    tall: 1,
    sh: 46,
    make(v) {
      const q = seeded(100 + v),
        L = PAL.leaf[v % 3],
        fin = { rim: RIM.woods, rimA: 0.42, line: "rgba(6,8,14,.75)", ao: 0.3 };
      const base = Art.bake(
        120,
        150,
        60,
        140,
        (g) => {
          const lg = g.createLinearGradient(-14, 0, 16, 0);
          lg.addColorStop(0, PAL.bark[3]);
          lg.addColorStop(0.45, PAL.bark[2]);
          lg.addColorStop(1, PAL.bark[0]);
          branch(g, q, -2, -70, -2.1, 34, 8, 2, PAL.bark[1]);
          branch(g, q, 3, -72, -0.95, 34, 8, 2, PAL.bark[1]);
          branch(g, q, 0, -78, -1.55, 30, 7, 2, PAL.bark[1]);
          g.fillStyle = lg;
          g.beginPath();
          g.moveTo(-26, 3);
          g.quadraticCurveTo(-13, -5, -10, -26);
          g.bezierCurveTo(-8, -48, -11, -64, -9, -86);
          g.lineTo(8, -86);
          g.bezierCurveTo(8, -60, 6, -44, 11, -24);
          g.quadraticCurveTo(14, -6, 27, 2);
          g.quadraticCurveTo(12, 2, 8, 6);
          g.quadraticCurveTo(2, 0, -4, 7);
          g.quadraticCurveTo(-10, 1, -26, 3);
          g.fill();
          g.strokeStyle = "rgba(10,6,8,.55)";
          g.lineWidth = 1.1;
          for (let i = 0; i < 9; i++) {
            const x = -8 + i * 2;
            g.beginPath();
            g.moveTo(x * 1.4, -2);
            g.bezierCurveTo(x, -25, x + (q() - 0.5) * 5, -45, x * 0.8, -82);
            g.stroke();
          }
          stipple(g, q, -8, -14, 10, 14, 26, 2.4, PAL.moss);
        },
        fin
      );
      const layer = (cx, cy, rx, ry, n, bias) =>
        Art.bake(
          190,
          150,
          95,
          75,
          (g) => {
            g.fillStyle = L[0];
            for (let i = 0; i < 9; i++) {
              const a = (i / 9) * TAU;
              blobPath(g, cx + Math.cos(a) * rx * 0.55, cy + Math.sin(a) * ry * 0.5, rx * 0.5, ry * 0.55, q, 0.2, 9);
              g.fill();
            }
            stipple(g, q, cx, cy, rx, ry, n, 5.4, L.slice(0, 4), bias - 0.08);
            stipple(g, q, cx - rx * 0.16, cy - ry * 0.22, rx * 0.78, ry * 0.7, Math.floor(n * 0.8), 4.4, L.slice(1), bias);
          },
          fin
        );
      return {
        base,
        tops: [
          { s: layer(8, 6, 68, 44, 230, -0.12), x: 0, y: -108, k: 0.7 },
          { s: layer(-10, 0, 62, 42, 230, 0.05), x: -8, y: -128, k: 1.15 },
          { s: layer(6, -4, 44, 30, 170, 0.18), x: 12, y: -148, k: 1.6 },
        ],
      };
    },
  },
  pine: {
    n: 2,
    r: 11,
    tall: 1,
    sh: 32,
    make(v) {
      const q = seeded(200 + v),
        L = v ? PAL.leaf[2] : PAL.leaf[0],
        fin = { rim: RIM.woods, rimA: 0.4, line: "rgba(6,8,14,.75)", ao: 0.35 };
      const base = Art.bake(
        40,
        40,
        20,
        34,
        (g) => {
          g.fillStyle = PAL.bark[1];
          poly(g, [-9, 2, -5, -30, 5, -30, 9, 2]);
          g.fill();
          g.fillStyle = PAL.bark[0];
          poly(g, [1, 2, 1, -30, 5, -30, 9, 2]);
          g.fill();
        },
        fin
      );
      const top = Art.bake(
        130,
        190,
        65,
        180,
        (g) => {
          for (let t = 0; t < 7; t++) {
            const y = -14 - t * 22,
              w = 50 - t * 6.4,
              h = 38;
            g.fillStyle = L[Math.min(3, Math.floor(t / 2))];
            g.beginPath();
            g.moveTo(0, y - h);
            const k = 11;
            for (let i = 0; i <= k; i++) {
              const x = w - (i / k) * w * 2;
              g.lineTo(x, y + (i % 2 ? -5 : 4) + Math.cos((i / k) * Math.PI * 2) * 2 + q() * 3);
            }
            g.closePath();
            g.fill();
            for (let i = 0; i < 46; i++) {
              const u = q(),
                x = (q() * 2 - 1) * w * u * 0.95,
                yy = y - h + u * h * 0.98;
              g.strokeStyle = L[clamp(Math.floor((0.55 - (x / w) * 0.5 + q() * 0.3) * 5), 1, 5)];
              g.lineWidth = 1.3;
              g.beginPath();
              g.moveTo(x, yy);
              g.lineTo(x + Math.sign(x || 1) * 4, yy + 5);
              g.stroke();
            }
          }
        },
        fin
      );
      return { base, tops: [{ s: top, x: 0, y: 0, k: 1, skew: 1 }] };
    },
  },
  deadtree: {
    n: 2,
    r: 10,
    tall: 1,
    sh: 26,
    make(v) {
      const q = seeded(300 + v);
      return {
        base: Art.bake(
          130,
          150,
          65,
          142,
          (g) => {
            branch(g, q, 0, 2, -1.57 + (v ? 0.1 : -0.12), 48, 13, 5, PAL.bark[1]);
            g.fillStyle = PAL.bark[1];
            poly(g, [-14, 3, -6, -14, 6, -14, 15, 3]);
            g.fill();
          },
          { rim: RIM.woods, rimA: 0.5, line: "rgba(6,8,14,.7)" }
        ),
      };
    },
  },
  bush: {
    n: 2,
    r: 0,
    sh: 20,
    make(v) {
      const q = seeded(330 + v),
        L = PAL.leaf[v ? 1 : 0];
      return {
        base: Art.bake(4, 4, 2, 2, () => {}),
        tops: [
          {
            s: Art.bake(
              70,
              50,
              35,
              44,
              (g) => {
                g.fillStyle = L[0];
                blobPath(g, 0, -15, 27, 17, q, 0.15);
                g.fill();
                stipple(g, q, 0, -16, 26, 17, 130, 4, L.slice(1));
                if (v)
                  for (let i = 0; i < 9; i++) {
                    g.fillStyle = i % 2 ? "#f0a7c4" : "#ffd9e6";
                    g.beginPath();
                    g.arc((q() - 0.5) * 42, -16 + (q() - 0.6) * 20, 1.8, 0, TAU);
                    g.fill();
                  }
              },
              { rim: RIM.woods, rimA: 0.4, line: "rgba(6,8,14,.6)", ao: 0.35 }
            ),
            x: 0,
            y: 0,
            k: 0.8,
            skew: 1,
          },
        ],
      };
    },
  },
  rock: {
    n: 3,
    r: 17,
    sh: 26,
    make(v) {
      const q = seeded(360 + v),
        w = 22 + v * 6;
      return {
        base: Art.bake(
          100,
          80,
          50,
          64,
          (g) => {
            facet(g, q, 0, -16 - v * 3, w, 20 + v * 4, PAL.stone, 9);
            facet(g, q, w * 0.75, -7, 11, 10, PAL.stone, 7);
            stipple(g, q, -4, -27 - v * 5, w * 0.6, 7, 60, 2.6, PAL.moss, 0.1);
          },
          { rim: RIM.woods, rimA: 0.45, line: "rgba(6,8,14,.75)", ao: 0.45 }
        ),
      };
    },
  },
  shroom: {
    n: 2,
    r: 0,
    sh: 14,
    make(v) {
      const q = seeded(390 + v),
        col = v ? ["#2a4f9c", "#58a8ff", "#d5f3ff"] : ["#1c6b66", "#4be0c4", "#dcfff4"];
      return {
        base: Art.bake(
          60,
          60,
          30,
          52,
          (g) => {
            [
              [0, 0, 1.15],
              [-14, 3, 0.72],
              [13, 4, 0.6],
            ].forEach(([x, y, k]) => {
              g.fillStyle = "#cfd6cc";
              poly(g, [x - 3 * k, y, x - 2 * k, y - 20 * k, x + 2 * k, y - 20 * k, x + 3.4 * k, y]);
              g.fill();
              const lg = g.createLinearGradient(0, y - 34 * k, 0, y - 16 * k);
              lg.addColorStop(0, col[1]);
              lg.addColorStop(1, col[0]);
              g.fillStyle = lg;
              g.beginPath();
              g.moveTo(x - 14 * k, y - 18 * k);
              g.bezierCurveTo(x - 13 * k, y - 38 * k, x + 13 * k, y - 38 * k, x + 14 * k, y - 18 * k);
              g.quadraticCurveTo(x, y - 13 * k, x - 14 * k, y - 18 * k);
              g.fill();
              g.fillStyle = col[2];
              for (let i = 0; i < 5; i++) {
                g.beginPath();
                g.arc(x + (q() - 0.5) * 18 * k, y - (21 + q() * 10) * k, (0.8 + q() * 1.2) * k, 0, TAU);
                g.fill();
              }
            });
          },
          { rim: col[2], rimA: 0.6, line: "rgba(4,10,16,.7)" }
        ),
        glow: [0, -22, 62, col[1], 0.5],
        light: [18, 92, col[1], 0.7],
      };
    },
  },
  monolith: {
    n: 2,
    r: 16,
    tall: 1,
    sh: 26,
    make(v) {
      const q = seeded(420 + v);
      return {
        base: Art.bake(
          70,
          110,
          35,
          100,
          (g) => {
            const lg = g.createLinearGradient(-18, 0, 20, 0);
            lg.addColorStop(0, "#6a6f7a");
            lg.addColorStop(0.5, "#474b57");
            lg.addColorStop(1, "#262833");
            g.fillStyle = lg;
            poly(g, [-19, 3, -16, -58, -10, -84, 6, -90, 16, -76, 18, -30, 21, 3]);
            g.fill();
            g.strokeStyle = "rgba(10,10,20,.5)";
            g.lineWidth = 1;
            for (let i = 0; i < 6; i++) {
              g.beginPath();
              const y = -10 - q() * 70;
              g.moveTo(-15 + q() * 8, y);
              g.lineTo(-4 + q() * 14, y - 4 + q() * 8);
              g.stroke();
            }
            stipple(g, q, -6, -4, 16, 10, 50, 2.6, PAL.moss);
            g.strokeStyle = "#7ff5dc";
            g.lineWidth = 2.2;
            [
              [-4, -66],
              [2, -46],
              [-2, -28],
            ].forEach(([x, y], i) => {
              g.beginPath();
              g.moveTo(x - 5, y + 6);
              g.lineTo(x, y - 6);
              g.lineTo(x + 6, y + 5);
              if (i % 2) {
                g.moveTo(x - 4, y);
                g.lineTo(x + 5, y);
              }
              g.stroke();
            });
          },
          { rim: RIM.woods, rimA: 0.5, line: "rgba(6,8,14,.75)", ao: 0.4 }
        ),
        glow: [0, -46, 70, "#4be0c4", 0.35],
        light: [40, 110, "#4be0c4", 0.5],
      };
    },
  },
  log: {
    n: 1,
    r: 14,
    sh: 34,
    make() {
      const q = seeded(450);
      return {
        base: Art.bake(
          100,
          46,
          50,
          36,
          (g) => {
            const lg = g.createLinearGradient(0, -20, 0, 4);
            lg.addColorStop(0, PAL.bark[4]);
            lg.addColorStop(1, PAL.bark[0]);
            g.fillStyle = lg;
            rr(g, -40, -18, 78, 20, 8);
            g.fill();
            g.fillStyle = PAL.bark[2];
            g.beginPath();
            g.ellipse(-37, -8, 6, 10, 0, 0, TAU);
            g.fill();
            g.strokeStyle = PAL.bark[4];
            g.lineWidth = 1;
            [3, 6].forEach((r) => {
              g.beginPath();
              g.ellipse(-37, -8, r * 0.6, r, 0, 0, TAU);
              g.stroke();
            });
            stipple(g, q, 4, -18, 32, 5, 90, 2.6, PAL.moss, 0.1);
          },
          { rim: RIM.woods, rimA: 0.45, line: "rgba(6,8,14,.7)", ao: 0.4 }
        ),
      };
    },
  },
  /* Ashlands */
  charred: {
    n: 2,
    r: 10,
    tall: 1,
    sh: 26,
    make(v) {
      const q = seeded(500 + v);
      return {
        base: Art.bake(
          130,
          150,
          65,
          142,
          (g) => {
            branch(g, q, 0, 2, -1.57 + (v ? 0.14 : -0.1), 46, 14, 4, "#171114");
            g.fillStyle = "#171114";
            poly(g, [-14, 3, -7, -20, 7, -20, 15, 3]);
            g.fill();
            g.strokeStyle = "#ff7a2a";
            g.lineWidth = 1.5;
            g.beginPath();
            g.moveTo(-3, 0);
            g.lineTo(-1, -14);
            g.lineTo(-5, -26);
            g.moveTo(4, -4);
            g.lineTo(2, -20);
            g.lineTo(5, -36);
            g.stroke();
            g.strokeStyle = "#ffd98a";
            g.lineWidth = 0.6;
            g.stroke();
          },
          { rim: RIM.ash, rimA: 0.55, line: "rgba(8,4,6,.7)" }
        ),
        glow: [0, -16, 40, "#ff6a1f", 0.35],
      };
    },
  },
  spire: {
    n: 3,
    r: 19,
    tall: 1,
    sh: 34,
    make(v) {
      const q = seeded(530 + v);
      return {
        base: Art.bake(
          110,
          150,
          55,
          138,
          (g) => {
            const cols = [];
            for (let i = 0; i < 6 + v; i++) cols.push([(q() - 0.5) * 50, 40 + q() * 70 * (1 - Math.abs(i - 3) * 0.13), 8 + q() * 5]);
            cols
              .sort((a, b) => b[1] - a[1])
              .forEach(([x, h, w], i) => {
                const y = 3 - (6 - i) * 1.4;
                g.fillStyle = PAL.basalt[2];
                poly(g, [x - w, y, x - w, y - h, x, y - h - 5, x, y]);
                g.fill();
                g.fillStyle = PAL.basalt[1];
                poly(g, [x, y, x, y - h - 5, x + w, y - h, x + w, y]);
                g.fill();
                g.fillStyle = PAL.basalt[4];
                poly(g, [x - w, y - h, x, y - h - 5, x + w, y - h, x, y - h + 5]);
                g.fill();
                if (q() < 0.55) {
                  g.strokeStyle = "#ff6a1f";
                  g.lineWidth = 1.4;
                  g.beginPath();
                  g.moveTo(x, y);
                  g.lineTo(x + (q() - 0.5) * 5, y - h * 0.5);
                  g.stroke();
                }
              });
          },
          { rim: RIM.ash, rimA: 0.5, line: "rgba(8,4,6,.75)", ao: 0.45 }
        ),
      };
    },
  },
  lavarock: {
    n: 2,
    r: 16,
    sh: 26,
    make(v) {
      const q = seeded(560 + v);
      return {
        base: Art.bake(
          90,
          74,
          45,
          60,
          (g) => {
            const p = facet(g, q, 0, -16, 26 + v * 5, 21 + v * 4, PAL.basalt, 9);
            g.strokeStyle = "#ff6a1f";
            g.lineWidth = 2;
            g.beginPath();
            for (let i = 0; i < 9; i += 2) {
              g.moveTo(-2, -20);
              g.lineTo(lerp(-2, p[i][0], 0.45) + (q() - 0.5) * 6, lerp(-20, p[i][1], 0.5));
              g.lineTo(lerp(-2, p[i][0], 0.86), lerp(-20, p[i][1], 0.86));
            }
            g.stroke();
            g.strokeStyle = "#ffe08a";
            g.lineWidth = 0.7;
            g.stroke();
          },
          { rim: RIM.ash, rimA: 0.4, line: "rgba(8,4,6,.75)", ao: 0.3 }
        ),
        glow: [0, -16, 58, "#ff6a1f", 0.5],
        light: [14, 100, "#ff7a2e", 0.75],
      };
    },
  },
  ribs: {
    n: 1,
    r: 22,
    tall: 1,
    sh: 44,
    make() {
      return {
        base: Art.bake(
          150,
          110,
          75,
          98,
          (g) => {
            for (let i = 0; i < 5; i++) {
              const x = -48 + i * 24,
                h = 66 + Math.sin((i / 4) * Math.PI) * 26,
                lg = g.createLinearGradient(x - 10, 0, x + 14, 0);
              lg.addColorStop(0, "#d6c9b4");
              lg.addColorStop(1, "#7d6f61");
              g.strokeStyle = lg;
              g.lineWidth = 7;
              g.beginPath();
              g.moveTo(x, 2);
              g.quadraticCurveTo(x - 18, -h * 0.7, x + 14, -h);
              g.stroke();
              g.lineWidth = 3;
              g.beginPath();
              g.moveTo(x + 14, -h);
              g.lineTo(x + 24, -h + 5);
              g.stroke();
            }
            g.strokeStyle = "#a89a86";
            g.lineWidth = 9;
            g.beginPath();
            g.moveTo(-56, 0);
            g.quadraticCurveTo(0, -9, 58, 1);
            g.stroke();
          },
          { rim: "#fff0d8", rimA: 0.5, line: "rgba(12,6,6,.75)", ao: 0.4 }
        ),
      };
    },
  },
  obsidian: {
    n: 2,
    r: 13,
    sh: 22,
    make(v) {
      const q = seeded(590 + v);
      return {
        base: Art.bake(
          80,
          90,
          40,
          80,
          (g) => {
            for (let i = 0; i < 6; i++)
              crystalShape(g, (q() - 0.5) * 34, -i, (q() - 0.5) * 0.9, 28 + q() * 36, 5 + q() * 3.5, ["#120d16", "#2c2233", "#8b7a94"]);
          },
          { rim: "#ffb08a", rimA: 0.5, line: "rgba(8,4,6,.7)", ao: 0.3 }
        ),
      };
    },
  },
  /* Caverns */
  crystal: {
    n: 3,
    r: 16,
    tall: 1,
    sh: 30,
    make(v) {
      const q = seeded(620 + v),
        P = PAL.crys[v];
      return {
        base: Art.bake(
          120,
          130,
          60,
          116,
          (g) => {
            const n = 7,
              L = [];
            for (let i = 0; i < n; i++) {
              const u = i / (n - 1) - 0.5;
              L.push([u * 56, u * 1.15 + (q() - 0.5) * 0.15, (1 - Math.abs(u) * 1.2) * 78 + 18 + q() * 10, 7 + q() * 4]);
            }
            L.sort((a, b) => b[2] - a[2]).forEach(([x, a, l, w], i) => crystalShape(g, x, -4 + i, a, l, w, P));
            facet(g, q, 0, -1, 34, 9, PAL.cave, 9, 0.6);
          },
          { rim: P[2], rimA: 0.5, line: "rgba(8,4,24,.65)" }
        ),
        glow: [0, -42, 96, P[1], 0.5],
        light: [40, 165, P[1], 0.85],
      };
    },
  },
  stalag: {
    n: 2,
    r: 15,
    tall: 1,
    sh: 26,
    make(v) {
      const q = seeded(650 + v);
      return {
        base: Art.bake(
          90,
          120,
          45,
          110,
          (g) => {
            [
              [0, 92, 17],
              [-18, 50, 11],
              [19, 60, 12],
            ].forEach(([x, h, w]) => {
              const lg = g.createLinearGradient(x - w, 0, x + w, 0);
              lg.addColorStop(0, PAL.cave[4]);
              lg.addColorStop(0.45, PAL.cave[2]);
              lg.addColorStop(1, PAL.cave[0]);
              g.fillStyle = lg;
              g.beginPath();
              g.moveTo(x - w, 3);
              g.quadraticCurveTo(x - w * 0.35, -h * 0.4, x + (q() - 0.5) * 4, -h);
              g.quadraticCurveTo(x + w * 0.4, -h * 0.4, x + w, 3);
              g.fill();
              g.strokeStyle = "rgba(8,4,24,.4)";
              g.lineWidth = 1;
              for (let i = 1; i < 6; i++) {
                g.beginPath();
                g.ellipse(x, (-h * i) / 7, w * (1 - i / 7) * 0.8, 2, 0, 0, Math.PI);
                g.stroke();
              }
            });
          },
          { rim: RIM.cavern, rimA: 0.5, line: "rgba(8,4,24,.7)", ao: 0.4 }
        ),
      };
    },
  },
  geode: {
    n: 1,
    r: 18,
    sh: 28,
    make() {
      const q = seeded(680);
      return {
        base: Art.bake(
          90,
          74,
          45,
          60,
          (g) => {
            facet(g, q, 0, -18, 31, 25, PAL.cave, 10);
            g.fillStyle = "#1a0f38";
            blobPath(g, -3, -20, 18, 13, q, 0.12);
            g.fill();
            for (let i = 0; i < 16; i++) {
              const a = (i / 16) * TAU;
              crystalShape(g, -3 + Math.cos(a) * 15, -20 + Math.sin(a) * 10, a - Math.PI / 2, 8 + q() * 5, 2.4, PAL.crys[2]);
            }
          },
          { rim: RIM.cavern, rimA: 0.5, line: "rgba(8,4,24,.7)", ao: 0.3 }
        ),
        glow: [-3, -20, 56, "#f060b0", 0.55],
        light: [20, 105, "#f060b0", 0.7],
      };
    },
  },
  bigshroom: {
    n: 2,
    r: 12,
    tall: 1,
    sh: 30,
    make(v) {
      const q = seeded(700 + v),
        P = PAL.crys[v];
      return {
        base: Art.bake(
          30,
          92,
          15,
          86,
          (g) => {
            const lg = g.createLinearGradient(-8, 0, 9, 0);
            lg.addColorStop(0, "#b9b4d8");
            lg.addColorStop(1, "#4c4577");
            g.fillStyle = lg;
            g.beginPath();
            g.moveTo(-9, 3);
            g.quadraticCurveTo(-3, -40, -6, -80);
            g.lineTo(5, -80);
            g.quadraticCurveTo(4, -38, 10, 3);
            g.fill();
          },
          { rim: RIM.cavern, rimA: 0.5, line: "rgba(8,4,24,.6)" }
        ),
        tops: [
          {
            s: Art.bake(
              100,
              60,
              50,
              44,
              (g) => {
                const lg = g.createLinearGradient(0, -36, 0, 8);
                lg.addColorStop(0, P[1]);
                lg.addColorStop(1, P[0]);
                g.fillStyle = lg;
                g.beginPath();
                g.moveTo(-42, 4);
                g.bezierCurveTo(-40, -48, 40, -48, 42, 4);
                g.quadraticCurveTo(0, 16, -42, 4);
                g.fill();
                g.strokeStyle = P[2];
                g.lineWidth = 1.2;
                for (let i = -3; i <= 3; i++) {
                  g.beginPath();
                  g.moveTo(i * 5, 9);
                  g.lineTo(i * 12, 4);
                  g.stroke();
                }
                g.fillStyle = P[2];
                for (let i = 0; i < 9; i++) {
                  g.beginPath();
                  g.ellipse((q() - 0.5) * 60, -8 - q() * 20, 2 + q() * 2.4, 1.5 + q(), 0, 0, TAU);
                  g.fill();
                }
              },
              { rim: P[2], rimA: 0.6, line: "rgba(8,4,24,.6)" }
            ),
            x: 0,
            y: -80,
            k: 0.5,
          },
        ],
        glow: [0, -78, 92, P[1], 0.45],
        light: [70, 130, P[1], 0.7],
      };
    },
  },
  /* Built things */
  lantern: {
    n: 1,
    r: 6,
    sh: 10,
    make() {
      return {
        base: Art.bake(
          50,
          96,
          20,
          90,
          (g) => {
            g.strokeStyle = "#2a2428";
            g.lineWidth = 4.5;
            g.beginPath();
            g.moveTo(0, 2);
            g.lineTo(0, -74);
            g.quadraticCurveTo(2, -84, 16, -80);
            g.stroke();
            g.strokeStyle = "#5b4d49";
            g.lineWidth = 1.4;
            g.beginPath();
            g.moveTo(-1, 0);
            g.lineTo(-1, -74);
            g.stroke();
            g.fillStyle = "#3a3236";
            poly(g, [-7, 3, -4, -6, 4, -6, 7, 3]);
            g.fill();
            g.fillStyle = "#ffcf73";
            rr(g, 10, -74, 12, 15, 3);
            g.fill();
            g.fillStyle = "#fff6cf";
            rr(g, 13, -71, 6, 9, 2);
            g.fill();
            g.strokeStyle = "#2a2428";
            g.lineWidth = 1.6;
            rr(g, 10, -74, 12, 15, 3);
            g.stroke();
            g.fillStyle = "#2a2428";
            poly(g, [8, -74, 16, -82, 24, -74]);
            g.fill();
          },
          { rim: "#ffdf9a", rimA: 0.6, line: "rgba(8,6,10,.8)" }
        ),
        glow: [16, -66, 74, "#ffb84a", 0.7],
        light: [62, 230, "#ffbd66", 1],
      };
    },
  },
  brazier: {
    n: 1,
    r: 9,
    sh: 14,
    flame: [0, -34, 9],
    make() {
      return {
        base: Art.bake(
          50,
          54,
          25,
          48,
          (g) => {
            g.strokeStyle = "#3a3034";
            g.lineWidth = 3.4;
            g.beginPath();
            g.moveTo(-10, 2);
            g.lineTo(-4, -20);
            g.moveTo(10, 2);
            g.lineTo(4, -20);
            g.moveTo(0, 4);
            g.lineTo(0, -20);
            g.stroke();
            g.fillStyle = "#463a3c";
            g.beginPath();
            g.moveTo(-15, -34);
            g.quadraticCurveTo(-11, -18, 0, -18);
            g.quadraticCurveTo(11, -18, 15, -34);
            g.closePath();
            g.fill();
            g.fillStyle = "#ff7a2a";
            g.beginPath();
            g.ellipse(0, -34, 14, 4, 0, 0, TAU);
            g.fill();
            g.fillStyle = "#ffd98a";
            g.beginPath();
            g.ellipse(0, -34, 8, 2, 0, 0, TAU);
            g.fill();
          },
          { rim: "#ffc07a", rimA: 0.6, line: "rgba(8,6,10,.8)" }
        ),
        glow: [0, -40, 84, "#ff8a33", 0.65],
        light: [40, 240, "#ff9a4a", 1],
      };
    },
  },
  pillar: {
    n: 2,
    r: 14,
    tall: 1,
    sh: 24,
    make(v) {
      const q = seeded(760 + v),
        h = v ? 62 : 104;
      return {
        base: Art.bake(
          60,
          130,
          30,
          120,
          (g) => {
            const lg = g.createLinearGradient(-13, 0, 14, 0);
            lg.addColorStop(0, "#9a917f");
            lg.addColorStop(0.4, "#716a60");
            lg.addColorStop(1, "#37333a");
            g.fillStyle = "#57514c";
            rr(g, -18, -8, 36, 12, 2);
            g.fill();
            g.fillStyle = lg;
            g.fillRect(-12, -h, 24, h - 6);
            g.strokeStyle = "rgba(20,14,20,.45)";
            g.lineWidth = 1.5;
            [-7, -2, 3, 8].forEach((x) => {
              g.beginPath();
              g.moveTo(x, -8);
              g.lineTo(x, -h);
              g.stroke();
            });
            if (v) {
              g.globalCompositeOperation = "destination-out";
              poly(g, [-14, -h - 2, -14, -h + 10, -6, -h + 3, 0, -h + 14, 7, -h + 4, 14, -h + 17, 14, -h - 2]);
              g.fill();
              g.globalCompositeOperation = "source-over";
            } else {
              g.fillStyle = "#847b6c";
              rr(g, -17, -h - 6, 34, 9, 2);
              g.fill();
              g.fillStyle = "#a99e88";
              rr(g, -19, -h - 11, 38, 6, 2);
              g.fill();
            }
            stipple(g, q, -6, -5, 14, 8, 30, 2.3, PAL.moss);
          },
          { rim: RIM.hub, rimA: 0.45, line: "rgba(8,6,12,.75)", ao: 0.35 }
        ),
      };
    },
  },
  banner: {
    n: 3,
    r: 4,
    tall: 1,
    sh: 8,
    make(v) {
      const col = ["#7a1f2e", "#24406f", "#4b2a74"][v];
      return {
        base: Art.bake(
          16,
          118,
          8,
          112,
          (g) => {
            g.fillStyle = "#4a3d33";
            g.fillRect(-2, -108, 4, 110);
            g.fillStyle = "#d9b56d";
            poly(g, [-4, -106, 0, -114, 4, -106]);
            g.fill();
          },
          { rim: RIM.hub, rimA: 0.4, line: "rgba(8,6,12,.8)" }
        ),
        tops: [
          {
            s: Art.bake(
              50,
              80,
              25,
              6,
              (g) => {
                const lg = g.createLinearGradient(0, 0, 0, 66);
                lg.addColorStop(0, mixHex(col, "#ffffff", 0.14));
                lg.addColorStop(1, mixHex(col, "#000000", 0.35));
                g.fillStyle = lg;
                poly(g, [-17, 0, 17, 0, 17, 58, 0, 68, -17, 58]);
                g.fill();
                g.strokeStyle = "#d9b56d";
                g.lineWidth = 1.6;
                poly(g, [-14, 3, 14, 3, 14, 55, 0, 63, -14, 55]);
                g.stroke();
                g.fillStyle = "#e8c67f";
                g.beginPath();
                g.arc(0, 26, 7, 0, TAU);
                g.fill();
                g.fillStyle = col;
                g.beginPath();
                g.arc(0, 26, 4.4, 0, TAU);
                g.fill();
                g.fillStyle = "#e8c67f";
                poly(g, [-2, 26, 0, 14, 2, 26, 0, 46]);
                g.fill();
                g.fillStyle = "#4a3d33";
                g.fillRect(-20, -3, 40, 4);
              },
              { rim: RIM.hub, rimA: 0.35, line: "rgba(8,6,12,.8)" }
            ),
            x: 0,
            y: -98,
            k: 0.5,
            skew: -1,
          },
        ],
      };
    },
  },
  crate: {
    n: 2,
    r: 13,
    sh: 18,
    make(v) {
      return {
        base: Art.bake(
          60,
          50,
          30,
          42,
          (g) => {
            if (v) {
              [
                [-9, 0],
                [9, 3],
              ].forEach(([x, y]) => {
                const lg = g.createLinearGradient(x - 10, 0, x + 10, 0);
                lg.addColorStop(0, "#8a6647");
                lg.addColorStop(1, "#3a281d");
                g.fillStyle = lg;
                g.beginPath();
                g.moveTo(x - 8, y);
                g.quadraticCurveTo(x - 12, y - 13, x - 8, y - 26);
                g.lineTo(x + 8, y - 26);
                g.quadraticCurveTo(x + 12, y - 13, x + 8, y);
                g.fill();
                g.strokeStyle = "#2a2224";
                g.lineWidth = 2;
                [-7, -19].forEach((b) => {
                  g.beginPath();
                  g.moveTo(x - 10, y + b);
                  g.lineTo(x + 10, y + b);
                  g.stroke();
                });
                g.fillStyle = "#a17a56";
                g.beginPath();
                g.ellipse(x, y - 26, 8, 3, 0, 0, TAU);
                g.fill();
              });
              return;
            }
            const box = (x, y, s) => {
              g.fillStyle = "#7a5a3e";
              g.fillRect(x - s, y - s * 1.5, s * 2, s * 1.5);
              g.fillStyle = "#9a7552";
              poly(g, [x - s, y - s * 1.5, x - s * 0.75, y - s * 2, x + s * 0.75, y - s * 2, x + s, y - s * 1.5]);
              g.fill();
              g.strokeStyle = "#33231a";
              g.lineWidth = 1.6;
              g.strokeRect(x - s, y - s * 1.5, s * 2, s * 1.5);
              g.beginPath();
              g.moveTo(x - s, y);
              g.lineTo(x + s, y - s * 1.5);
              g.stroke();
            };
            box(-6, 2, 13);
            box(13, 4, 9);
          },
          { rim: RIM.hub, rimA: 0.45, line: "rgba(8,6,12,.75)", ao: 0.3 }
        ),
      };
    },
  },
};
const drawRoof = (g, x0, x1, y, h, over, a, b) => {
  const lg = g.createLinearGradient(0, y - h, 0, y);
  lg.addColorStop(0, a);
  lg.addColorStop(1, b);
  g.fillStyle = lg;
  const l = lerp(x0, x1, 0.16),
    r = lerp(x0, x1, 0.84);
  poly(g, [x0 - over, y, l, y - h, r, y - h, x1 + over, y]);
  g.fill();
  g.save();
  g.clip();
  g.strokeStyle = "rgba(10,6,12,.35)";
  g.lineWidth = 1.2;
  for (let i = 1; i < 6; i++) {
    const yy = y - h + (h * i) / 6;
    g.beginPath();
    g.moveTo(x0 - over, yy);
    g.lineTo(x1 + over, yy);
    g.stroke();
  }
  for (let i = 0; i < 6; i++)
    for (let x = x0 - over + (i % 2) * 7; x < x1 + over; x += 14) {
      g.beginPath();
      g.moveTo(x, y - h + (h * i) / 6);
      g.lineTo(x, y - h + (h * (i + 1)) / 6);
      g.stroke();
    }
  g.restore();
};
const stoneWall = (g, x, y, w, h, q, cols = ["#5f5850", "#6d655b", "#7c7265", "#544d49"]) => {
  g.fillStyle = "#3d3737";
  g.fillRect(x, y, w, h);
  const rh = 10;
  for (let r = 0; r * rh < h; r++) {
    let cx = x - (r % 2) * 9;
    while (cx < x + w) {
      const bw = 14 + q() * 9,
        a = Math.max(cx, x),
        b = Math.min(cx + bw - 1.5, x + w);
      if (b > a) {
        g.fillStyle = cols[Math.floor(q() * cols.length)];
        rr(g, a, y + r * rh, b - a, Math.min(rh - 1.5, h - r * rh), 2);
        g.fill();
        g.fillStyle = "rgba(255,240,210,.1)";
        g.fillRect(a + 1, y + r * rh, b - a - 2, 1.4);
      }
      cx += bw;
    }
  }
};
const BUILD = {
  forge: {
    w: 230,
    h: 200,
    ax: 115,
    ay: 178,
    r: 74,
    glow: [-28, -34, 110, "#ff7a2a", 0.6],
    light: [36, 270, "#ff8a3a", 1],
    draw(g) {
      const q = seeded(900);
      stoneWall(g, -84, -96, 168, 98, q);
      g.fillStyle = "#171013";
      g.beginPath();
      g.moveTo(-62, 2);
      g.lineTo(-62, -44);
      g.quadraticCurveTo(-28, -84, 8, -44);
      g.lineTo(8, 2);
      g.fill();
      const lg = g.createRadialGradient(-28, -22, 2, -28, -22, 40);
      lg.addColorStop(0, "#fff0a0");
      lg.addColorStop(0.3, "#ffa030");
      lg.addColorStop(0.7, "#c2340e");
      lg.addColorStop(1, "rgba(60,10,6,0)");
      g.fillStyle = lg;
      g.fillRect(-62, -64, 70, 66);
      flame(g, -36, -6, 11);
      flame(g, -20, -4, 13);
      g.strokeStyle = "#8d8273";
      g.lineWidth = 6;
      g.beginPath();
      g.moveTo(-62, 2);
      g.lineTo(-62, -44);
      g.quadraticCurveTo(-28, -84, 8, -44);
      g.lineTo(8, 2);
      g.stroke();
      g.fillStyle = "#3a2a22";
      g.fillRect(30, -56, 34, 58);
      g.strokeStyle = "#1d1412";
      g.lineWidth = 1.5;
      for (let i = 0; i < 4; i++) {
        g.beginPath();
        g.moveTo(38 + i * 7, -55);
        g.lineTo(38 + i * 7, 0);
        g.stroke();
      }
      g.fillStyle = "#d9b56d";
      g.beginPath();
      g.arc(58, -27, 2.4, 0, TAU);
      g.fill();
      stoneWall(g, 44, -176, 28, 62, q);
      drawRoof(g, -84, 84, -92, 56, 16, "#5b3a34", "#2c1c22");
      g.fillStyle = "#2c1c22";
      g.fillRect(-100, -94, 200, 5);
      g.fillStyle = "#2a2428";
      g.fillRect(-98, -84, 3, 16);
      g.fillStyle = "#4b3a2e";
      rr(g, -112, -70, 32, 24, 3);
      g.fill();
      g.fillStyle = "#d8d2c4";
      g.fillRect(-103, -64, 14, 6);
      g.fillRect(-98, -60, 4, 11);
    },
  },
  anvil: {
    w: 50,
    h: 40,
    ax: 25,
    ay: 32,
    r: 12,
    draw(g) {
      g.fillStyle = "#4b3628";
      rr(g, -11, -10, 22, 13, 2);
      g.fill();
      const lg = g.createLinearGradient(0, -26, 0, -8);
      lg.addColorStop(0, "#a5acb8");
      lg.addColorStop(1, "#3c414d");
      g.fillStyle = lg;
      g.beginPath();
      g.moveTo(-20, -25);
      g.lineTo(14, -25);
      g.lineTo(14, -19);
      g.quadraticCurveTo(5, -18, 6, -10);
      g.lineTo(-7, -10);
      g.quadraticCurveTo(-6, -18, -13, -19);
      g.fill();
      g.fillStyle = "#ff9a3a";
      g.fillRect(-6, -28, 16, 3);
    },
  },
  shop: {
    w: 210,
    h: 170,
    ax: 105,
    ay: 150,
    r: 62,
    glow: [50, -66, 70, "#ffbd5a", 0.5],
    light: [54, 220, "#ffc070", 0.95],
    draw(g) {
      const q = seeded(910);
      g.fillStyle = "#4a3527";
      g.fillRect(-72, -60, 144, 62);
      g.fillStyle = "#1c1316";
      g.fillRect(-64, -58, 128, 34);
      [
        ["#c24a4a", -52],
        ["#4a86c2", -36],
        ["#7ac25a", -20],
        ["#c29a3a", -2],
        ["#9a5ac2", 16],
        ["#c24a7a", 34],
      ].forEach(([c, x], i) => {
        g.fillStyle = c;
        g.beginPath();
        g.arc(x, -30, 5, 0, TAU);
        g.fill();
        g.fillRect(x - 2, -42, 4, 9);
        g.fillStyle = "rgba(255,255,255,.4)";
        g.beginPath();
        g.arc(x - 2, -32, 1.6, 0, TAU);
        g.fill();
      });
      g.fillStyle = "#6e4f38";
      g.fillRect(-80, -26, 160, 9);
      g.fillStyle = "#8d6a4c";
      g.fillRect(-80, -27, 160, 3);
      g.strokeStyle = "#2f2018";
      g.lineWidth = 1.3;
      for (let i = 0; i < 12; i++) {
        g.beginPath();
        g.moveTo(-70 + i * 12.6, -17);
        g.lineTo(-70 + i * 12.6, 1);
        g.stroke();
      }
      g.fillStyle = "#3d2c22";
      g.fillRect(-78, -112, 6, 114);
      g.fillRect(72, -112, 6, 114);
      const n = 9;
      for (let i = 0; i < n; i++) {
        const x0 = lerp(-72, 72, i / n),
          x1 = lerp(-72, 72, (i + 1) / n),
          y0 = lerp(-92, 92, i / n),
          y1 = lerp(-92, 92, (i + 1) / n),
          c = i % 2 ? "#d8c7a0" : "#7c2f3c",
          lg = g.createLinearGradient(0, -130, 0, -76);
        lg.addColorStop(0, mixHex(c, "#ffffff", 0.12));
        lg.addColorStop(1, mixHex(c, "#000000", 0.3));
        g.fillStyle = lg;
        g.beginPath();
        g.moveTo(x0, -128);
        g.lineTo(x1, -128);
        g.lineTo(y1, -82);
        g.quadraticCurveTo((y0 + y1) / 2, -68, y0, -82);
        g.fill();
      }
      g.fillStyle = "#ffcf73";
      rr(g, 45, -72, 10, 13, 3);
      g.fill();
      g.strokeStyle = "#2a2024";
      g.lineWidth = 1.4;
      rr(g, 45, -72, 10, 13, 3);
      g.stroke();
    },
  },
  board: {
    w: 130,
    h: 130,
    ax: 65,
    ay: 116,
    r: 24,
    glow: [0, -92, 50, "#ffd070", 0.25],
    light: [60, 150, "#ffc880", 0.7],
    draw(g) {
      const q = seeded(920);
      g.fillStyle = "#3d2c22";
      g.fillRect(-46, -92, 7, 95);
      g.fillRect(39, -92, 7, 95);
      g.fillStyle = "#6b4d36";
      g.fillRect(-42, -80, 84, 54);
      g.strokeStyle = "#2c1d15";
      g.lineWidth = 1.3;
      for (let i = 1; i < 5; i++) {
        g.beginPath();
        g.moveTo(-42, -80 + i * 11);
        g.lineTo(42, -80 + i * 11);
        g.stroke();
      }
      [
        [-34, -74, 20, 24, -0.05],
        [-9, -76, 18, 20, 0.04],
        [14, -73, 22, 26, -0.03],
        [-26, -48, 22, 17, 0.06],
        [2, -50, 26, 20, 0.02],
      ].forEach(([x, y, w, h, a]) => {
        g.save();
        g.translate(x + w / 2, y + h / 2);
        g.rotate(a);
        g.fillStyle = "#e9d9b2";
        g.fillRect(-w / 2, -h / 2, w, h);
        g.strokeStyle = "#8a744f";
        g.lineWidth = 1;
        for (let i = 0; i < 4; i++) {
          g.beginPath();
          g.moveTo(-w / 2 + 3, -h / 2 + 5 + i * 4);
          g.lineTo(w / 2 - 3 - q() * 6, -h / 2 + 5 + i * 4);
          g.stroke();
        }
        g.fillStyle = "#b03040";
        g.beginPath();
        g.arc(0, -h / 2 + 2, 1.8, 0, TAU);
        g.fill();
        g.restore();
      });
      drawRoof(g, -46, 46, -84, 22, 8, "#6a4438", "#38232a");
      g.fillStyle = "#ffd070";
      g.beginPath();
      g.moveTo(0, -119);
      g.lineTo(4, -108);
      g.lineTo(-4, -108);
      g.fill();
    },
  },
  portal: {
    w: 260,
    h: 230,
    ax: 130,
    ay: 206,
    r: 0,
    draw(g) {
      const q = seeded(930);
      g.fillStyle = "#3c3743";
      g.beginPath();
      g.ellipse(0, -2, 98, 20, 0, 0, TAU);
      g.fill();
      g.fillStyle = "#57505f";
      g.beginPath();
      g.ellipse(0, -9, 88, 17, 0, 0, TAU);
      g.fill();
      g.fillStyle = "#6f6678";
      g.beginPath();
      g.ellipse(0, -16, 76, 14, 0, 0, TAU);
      g.fill();
      const N = 23;
      for (let i = 0; i < N; i++) {
        const a = Math.PI * 0.71 + (i / (N - 1)) * Math.PI * 1.58,
          x = Math.cos(a) * 76,
          y = -100 + Math.sin(a) * 88;
        g.save();
        g.translate(x, y);
        g.rotate(a + Math.PI / 2);
        facet(g, q, 0, 0, 15, 13, ["#2c2834", "#3e3949", "#565062", "#746c80", "#958ca0"], 7, 1);
        if (i % 2 === 0) {
          g.strokeStyle = "#e79bff";
          g.lineWidth = 1.8;
          g.beginPath();
          g.moveTo(-4, 4);
          g.lineTo(0, -5);
          g.lineTo(4, 4);
          g.moveTo(-3, 0);
          g.lineTo(3, 0);
          g.stroke();
        }
        g.restore();
      }
    },
  },
  shrine: {
    w: 170,
    h: 250,
    ax: 85,
    ay: 224,
    r: 44,
    glow: [0, -148, 210, "#ffb84a", 0.75],
    light: [140, 520, "#ffc476", 1.15],
    draw(g) {
      const q = seeded(940);
      [
        [62, 16, "#4c4540", 0],
        [50, 13, "#655c53", -10],
        [38, 10, "#7f7466", -20],
      ].forEach(([rx, ry, c, y]) => {
        g.fillStyle = mixHex(c, "#000000", 0.35);
        g.beginPath();
        g.ellipse(0, y + 6, rx, ry, 0, 0, TAU);
        g.fill();
        g.fillStyle = c;
        g.beginPath();
        g.ellipse(0, y, rx, ry, 0, 0, TAU);
        g.fill();
      });
      const lg = g.createLinearGradient(-20, 0, 22, 0);
      lg.addColorStop(0, "#c6b795");
      lg.addColorStop(0.45, "#8f826f");
      lg.addColorStop(1, "#443c42");
      g.fillStyle = lg;
      g.beginPath();
      g.moveTo(-20, -22);
      g.quadraticCurveTo(-10, -60, -15, -112);
      g.lineTo(15, -112);
      g.quadraticCurveTo(10, -60, 20, -22);
      g.fill();
      g.strokeStyle = "rgba(30,20,28,.5)";
      g.lineWidth = 1.3;
      [-8, 0, 8].forEach((x) => {
        g.beginPath();
        g.moveTo(x * 1.2, -24);
        g.quadraticCurveTo(x * 0.6, -60, x, -110);
        g.stroke();
      });
      g.fillStyle = "#a8997c";
      rr(g, -25, -122, 50, 12, 3);
      g.fill();
      g.strokeStyle = "#4a3f38";
      g.lineWidth = 5;
      [-22, 22].forEach((x) => {
        g.beginPath();
        g.moveTo(x, -120);
        g.quadraticCurveTo(x * 1.35, -160, x * 0.5, -186);
        g.stroke();
      });
      g.lineWidth = 4;
      g.beginPath();
      g.moveTo(0, -198);
      g.lineTo(0, -184);
      g.stroke();
      g.fillStyle = "#4a3f38";
      poly(g, [-17, -182, 0, -202, 17, -182]);
      g.fill();
      const cg = g.createRadialGradient(0, -150, 2, 0, -150, 30);
      cg.addColorStop(0, "#fffbe0");
      cg.addColorStop(0.35, "#ffd56e");
      cg.addColorStop(0.8, "#f08a24");
      cg.addColorStop(1, "rgba(200,80,10,0)");
      g.fillStyle = cg;
      g.beginPath();
      g.moveTo(0, -180);
      g.quadraticCurveTo(26, -152, 12, -126);
      g.lineTo(-12, -126);
      g.quadraticCurveTo(-26, -152, 0, -180);
      g.fill();
    },
  },
  house: {
    w: 210,
    h: 210,
    ax: 105,
    ay: 186,
    r: 68,
    glow: [-30, -42, 50, "#ffbd5a", 0.45],
    light: [40, 150, "#ffb860", 0.7],
    draw(g) {
      const q = seeded(950);
      stoneWall(g, -76, -34, 152, 36, q);
      g.fillStyle = "#b8a888";
      g.fillRect(-74, -92, 148, 60);
      g.fillStyle = "#4a3428";
      [
        [-76, -94, 152, 6],
        [-76, -37, 152, 6],
        [-76, -94, 7, 60],
        [69, -94, 7, 60],
        [-4, -94, 7, 60],
      ].forEach((b) => g.fillRect(...b));
      g.strokeStyle = "#4a3428";
      g.lineWidth = 6;
      g.beginPath();
      g.moveTo(-70, -36);
      g.lineTo(-6, -90);
      g.moveTo(70, -36);
      g.lineTo(6, -90);
      g.stroke();
      g.fillStyle = "#ffcf73";
      rr(g, -44, -56, 26, 28, 3);
      g.fill();
      g.strokeStyle = "#3a281e";
      g.lineWidth = 3;
      rr(g, -44, -56, 26, 28, 3);
      g.stroke();
      g.beginPath();
      g.moveTo(-31, -56);
      g.lineTo(-31, -28);
      g.moveTo(-44, -42);
      g.lineTo(-18, -42);
      g.stroke();
      g.fillStyle = "#3a281e";
      rr(g, 20, -50, 28, 52, 6);
      g.fill();
      g.fillStyle = "#d9b56d";
      g.beginPath();
      g.arc(42, -22, 2, 0, TAU);
      g.fill();
      drawRoof(g, -76, 76, -90, 72, 16, "#4e4a63", "#262238");
      stoneWall(g, 34, -178, 22, 44, q);
    },
  },
};
const Bld = (k) =>
  Art.get("bld" + k, () => {
    const b = BUILD[k];
    return {
      base: Art.bake(b.w, b.h, b.ax, b.ay, b.draw, { rim: RIM.hub, rimA: 0.4, line: "rgba(8,6,12,.8)", ao: 0.25 }),
      glow: b.glow,
      light: b.light,
    };
  });
const propArt = (t, v) => Art.get("prop" + t + v, () => PROP[t].make(v));
/* Cheap silhouette for cast shadows: quarter resolution, so its edge is soft. */
const silhouette = (key, parts) =>
  Art.get("sil" + key, () => {
    const w = 220,
      h = 260,
      s = 0.5,
      c = mkCanvas(w * s, h * s),
      g = c.getContext("2d");
    g.setTransform(s, 0, 0, s, (w / 2) * s, (h - 12) * s);
    for (const [spr, x, y] of parts) g.drawImage(spr.c, x - spr.ax, y - spr.ay, spr.w, spr.h);
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.globalCompositeOperation = "source-in";
    g.fillStyle = "#05030f";
    g.fillRect(0, 0, c.width, c.height);
    return { c, w, h, ax: w / 2, ay: h - 12 };
  });

/* ---- Humanoids: the player, simulated players and townsfolk share one rig ---- */
const LOOKS = {
  bladeweaver: [
    { cloth: "#8e2430", cloth2: "#4d1220", metal: "#aab2c4", metal2: "#4c5368", trim: "#e3b565", glow: "#7fd0ff", skin: "#d9a784" },
    { cloth: "#274a80", cloth2: "#122347", metal: "#c2b48e", metal2: "#5f5136", trim: "#f0e2b4", glow: "#ffd066", skin: "#b98462" },
    { cloth: "#2f5b45", cloth2: "#152f25", metal: "#8f98a0", metal2: "#3b434b", trim: "#a9d08a", glow: "#8affb0", skin: "#e4bd9c" },
    { cloth: "#4a2d68", cloth2: "#231236", metal: "#57506a", metal2: "#241f33", trim: "#c79bff", glow: "#d28aff", skin: "#8a5e46" },
  ],
  pyromancer: [
    {
      cloth: "#7c2418",
      cloth2: "#3b0f12",
      metal: "#d99a3e",
      metal2: "#8a4d1c",
      trim: "#ffc463",
      glow: "#ff8a2b",
      skin: "#dba985",
      hair: ["#ff5a1a", "#ffb43a"],
    },
    {
      cloth: "#38306e",
      cloth2: "#191438",
      metal: "#b8b4dc",
      metal2: "#5d5890",
      trim: "#a7b8ff",
      glow: "#7fa8ff",
      skin: "#c48f6c",
      hair: ["#5a78ff", "#bcd4ff"],
    },
    {
      cloth: "#d8cfbb",
      cloth2: "#8b8068",
      metal: "#d9b15c",
      metal2: "#8d6a2c",
      trim: "#ffd98a",
      glow: "#ffd36b",
      skin: "#e8c3a2",
      hair: ["#e8d9b0", "#fff6d8"],
    },
    {
      cloth: "#1f4f4a",
      cloth2: "#0d2826",
      metal: "#8ec6a8",
      metal2: "#3d6d58",
      trim: "#9ff0c8",
      glow: "#5ff0b0",
      skin: "#96684c",
      hair: ["#1d2a30", "#3f5560"],
    },
  ],
  shadowstalker: [
    { cloth: "#33244f", cloth2: "#171027", metal: "#6d6a80", metal2: "#2d2a3c", trim: "#8f6cd6", glow: "#a673ff", skin: "#caa088" },
    { cloth: "#23382f", cloth2: "#0f1b17", metal: "#6f6a50", metal2: "#302c1e", trim: "#8fbf6a", glow: "#9dff7a", skin: "#a87858" },
    { cloth: "#4a1f28", cloth2: "#220c12", metal: "#5d5a62", metal2: "#26242b", trim: "#d0596a", glow: "#ff5a78", skin: "#d8ae92" },
    { cloth: "#2b3b52", cloth2: "#121b29", metal: "#7f8ea6", metal2: "#353f50", trim: "#86b4e0", glow: "#74d4ff", skin: "#e0b898" },
  ],
};
const limb = (g, pts, w, col) => {
  g.strokeStyle = col;
  g.lineWidth = w;
  g.beginPath();
  g.moveTo(pts[0], pts[1]);
  for (let i = 2; i < pts.length; i += 2) g.lineTo(pts[i], pts[i + 1]);
  g.stroke();
};
function drawBlade(g, x, y, a, len, w, L, curve = 0.18) {
  g.save();
  g.translate(x, y);
  g.rotate(a);
  const lg = g.createLinearGradient(0, -w, 0, w);
  lg.addColorStop(0, "#f4f8ff");
  lg.addColorStop(0.5, "#aeb9cc");
  lg.addColorStop(1, "#5b6478");
  g.fillStyle = lg;
  g.beginPath();
  g.moveTo(3, -w * 0.5);
  g.quadraticCurveTo(len * 0.6, -w * (0.7 + curve * 4), len, -len * curve);
  g.quadraticCurveTo(len * 0.62, w * 0.6, 3, w * 0.55);
  g.closePath();
  g.fill();
  g.strokeStyle = L.glow;
  g.lineWidth = 0.9;
  g.globalAlpha *= 0.95;
  g.beginPath();
  g.moveTo(5, 0);
  g.quadraticCurveTo(len * 0.6, -w * curve * 2.4, len * 0.9, -len * curve * 0.86);
  g.stroke();
  g.fillStyle = L.trim;
  g.fillRect(1, -w * 0.95, 2.4, w * 1.9);
  g.fillStyle = "#3a2620";
  g.fillRect(-5, -1.3, 6.4, 2.6);
  g.restore();
}
function drawHumanoid(g, o) {
  const L = o.look,
    cls = o.cls,
    mv = o.mv || 0,
    ph = o.ph || 0,
    t = o.t || 0,
    back = !!o.back,
    atk = o.atk === undefined ? -1 : o.atk,
    cast = o.cast || 0;
  const bob = -Math.abs(Math.sin(ph)) * 1.8 * mv + Math.sin(t * 2.2) * 0.5 * (1 - mv),
    lean = mv * 0.07;
  const robe = cls === "pyromancer" || o.robe,
    sh = -38 + bob,
    hip = -21 + bob * 0.6;
  g.save();
  /* cape */
  const cape = () => {
    let p = o.cape;
    if (!p) {
      p = [];
      for (let i = 0; i < 6; i++)
        p.push([-3 - i * (0.8 + mv * 3.1) + Math.sin(t * 3.2 + ph * 0.5 - i * 0.8) * i * 0.7, sh - 2 + i * (6.6 - mv * 1.3)]);
    }
    const n = p.length,
      cw = (i) => 5.6 + i * (robe ? 0.9 : 1.35),
      lg = g.createLinearGradient(0, sh, -10, sh + 36);
    lg.addColorStop(0, L.cloth);
    lg.addColorStop(1, L.cloth2);
    g.fillStyle = lg;
    const nx = (i) => {
      const a = p[Math.max(0, i - 1)],
        b = p[Math.min(n - 1, i + 1)],
        dx = b[0] - a[0],
        dy = b[1] - a[1],
        l = hyp(dx, dy) || 1;
      return [dy / l, -dx / l];
    };
    g.beginPath();
    for (let i = 0; i < n; i++) {
      const k = nx(i);
      g[i ? "lineTo" : "moveTo"](p[i][0] + k[0] * cw(i), p[i][1] + k[1] * cw(i));
    }
    const e = nx(n - 1),
      b = p[n - 1],
      w = cw(n - 1);
    if (cls === "shadowstalker")
      for (let i = 1; i < 6; i++) {
        const u = 1 - (i / 5.5) * 2 + 0.3;
        g.lineTo(b[0] + e[0] * w * u + (i % 2 ? -1 : 1), b[1] + e[1] * w * u + (i % 2 ? 6 : -1));
      }
    else g.quadraticCurveTo(b[0] + 1, b[1] + 5, b[0] - e[0] * w, b[1] - e[1] * w);
    for (let i = n - 1; i >= 0; i--) {
      const k = nx(i);
      g.lineTo(p[i][0] - k[0] * cw(i), p[i][1] - k[1] * cw(i));
    }
    g.closePath();
    g.fill();
    g.strokeStyle = "rgba(0,0,0,.28)";
    g.lineWidth = 1;
    for (const u of [-0.45, 0.1, 0.5]) {
      g.beginPath();
      for (let i = 1; i < n; i++) {
        const k = nx(i);
        g[i > 1 ? "lineTo" : "moveTo"](p[i][0] + k[0] * cw(i) * u, p[i][1] + k[1] * cw(i) * u);
      }
      g.stroke();
    }
    g.strokeStyle = L.trim;
    g.lineWidth = 1;
    g.globalAlpha *= 0.8;
    g.beginPath();
    for (let i = 1; i < n; i++) {
      const k = nx(i);
      g[i > 1 ? "lineTo" : "moveTo"](p[i][0] + k[0] * cw(i), p[i][1] + k[1] * cw(i));
    }
    g.stroke();
    g.globalAlpha /= 0.8;
  };
  /* legs */
  const legs = () => {
    for (const s of [-1, 1]) {
      const p = ph + (s > 0 ? 0 : Math.PI),
        fx = s * 4.2 + Math.sin(p) * 8.5 * mv,
        fy = -Math.max(0, Math.cos(p)) * 5.5 * mv,
        kx = (s * 3.4 + fx) / 2 + 2.2 * mv + 0.6,
        ky = (hip + fy) / 2 - 0.5;
      const c = s < 0 ? mixHex(L.metal2, "#000000", 0.35) : L.metal2;
      if (!robe) {
        limb(g, [s * 3.2, hip, kx, ky, fx, fy - 4], 6.4, c);
        limb(g, [kx, ky, fx, fy - 4], 5.4, s < 0 ? L.metal2 : L.metal);
        if (cls === "bladeweaver") {
          g.fillStyle = L.trim;
          g.beginPath();
          g.arc(kx + 0.6, ky, 2.3, 0, TAU);
          g.fill();
        }
      }
      g.fillStyle = robe ? L.cloth2 : c;
      g.beginPath();
      g.moveTo(fx - 3.6, fy - 6);
      g.lineTo(fx + 2.6, fy - 6);
      g.quadraticCurveTo(fx + 7, fy - 2.4, fx + 6.4, fy);
      g.lineTo(fx - 3.8, fy);
      g.closePath();
      g.fill();
    }
  };
  const skirt = () => {
    const sw = Math.sin(ph) * 3.4 * mv,
      lg = g.createLinearGradient(-13, 0, 14, 0);
    lg.addColorStop(0, mixHex(L.cloth, "#ffffff", 0.1));
    lg.addColorStop(0.5, L.cloth);
    lg.addColorStop(1, L.cloth2);
    g.fillStyle = lg;
    g.beginPath();
    g.moveTo(-6.6, hip - 4);
    g.quadraticCurveTo(-10, hip + 8, -13 - mv * 4 + sw, -2.4);
    g.quadraticCurveTo(-5, 1.6 + sw * 0.2, 0, -1.6);
    g.quadraticCurveTo(6, 2, 12 - mv + sw, -2.8);
    g.quadraticCurveTo(9, hip + 8, 6.6, hip - 4);
    g.closePath();
    g.fill();
    g.strokeStyle = L.trim;
    g.lineWidth = 1.5;
    g.beginPath();
    g.moveTo(-12.6 - mv * 4 + sw, -3.4);
    g.quadraticCurveTo(-5, 0.4 + sw * 0.2, 0, -2.8);
    g.quadraticCurveTo(6, 0.8, 11.6 - mv + sw, -3.9);
    g.stroke();
    if (!back) {
      g.fillStyle = L.cloth2;
      g.beginPath();
      g.moveTo(-2.4, hip - 3);
      g.lineTo(3, hip - 3);
      g.lineTo(4.2 + sw * 0.7, -4);
      g.lineTo(-3 + sw * 0.7, -4);
      g.fill();
      g.strokeStyle = L.trim;
      g.lineWidth = 0.9;
      g.stroke();
    }
  };
  const torso = () => {
    const c = robe ? L.cloth : cls === "bladeweaver" ? L.metal : L.cloth,
      d = robe ? L.cloth2 : cls === "bladeweaver" ? L.metal2 : L.cloth2;
    const lg = g.createLinearGradient(-9, sh, 10, sh + 6);
    lg.addColorStop(0, mixHex(c, "#ffffff", 0.18));
    lg.addColorStop(0.45, c);
    lg.addColorStop(1, d);
    g.fillStyle = lg;
    g.beginPath();
    g.moveTo(-9.2, sh + 1);
    g.quadraticCurveTo(0, sh - 4, 9.2, sh + 1);
    g.lineTo(6.8, hip - 1);
    g.quadraticCurveTo(0, hip + 2, -6.8, hip - 1);
    g.closePath();
    g.fill();
    if (cls === "bladeweaver") {
      g.strokeStyle = L.trim;
      g.lineWidth = 1.3;
      if (!back) {
        g.beginPath();
        g.moveTo(-6, sh + 3);
        g.quadraticCurveTo(0.6, sh + 11, 7, sh + 3);
        g.stroke();
        g.fillStyle = L.glow;
        g.beginPath();
        g.arc(0.6, sh + 7.2, 1.8, 0, TAU);
        g.fill();
      }
      g.fillStyle = L.cloth;
      const w = Math.sin(ph) * 2.6 * mv;
      g.beginPath();
      g.moveTo(-4.4, hip - 2);
      g.lineTo(4.8, hip - 2);
      g.lineTo(4.4 + w, hip + 13);
      g.lineTo(0.2 + w, hip + 16);
      g.lineTo(-4 + w, hip + 13);
      g.fill();
      g.strokeStyle = L.trim;
      g.lineWidth = 0.9;
      g.stroke();
    }
    if (cls === "shadowstalker") {
      g.strokeStyle = L.metal;
      g.lineWidth = 2;
      g.beginPath();
      g.moveTo(-8, sh + 2);
      g.lineTo(6, hip - 2);
      g.stroke();
      g.fillStyle = L.trim;
      for (let i = 0; i < 3; i++) g.fillRect(-4.6 + i * 3.6, sh + 5 + i * 4, 1.4, 4.4);
    }
    if (robe && !back) {
      g.strokeStyle = L.trim;
      g.lineWidth = 1.4;
      g.beginPath();
      g.moveTo(-5, sh);
      g.lineTo(0.6, sh + 10);
      g.lineTo(6, sh);
      g.moveTo(0.6, sh + 10);
      g.lineTo(0.6, hip - 2);
      g.stroke();
    }
    g.fillStyle = "#33241d";
    g.fillRect(-7.2, hip - 3.4, 14.4, 3.6);
    g.fillStyle = L.trim;
    g.fillRect(-1.6, hip - 3.8, 4, 4.4);
  };
  const head = () => {
    const hx = 0.8 + mv * 1.4,
      hy = -47.5 + bob;
    if (cls === "bladeweaver") {
      g.strokeStyle = L.cloth;
      g.lineWidth = 4.6;
      g.beginPath();
      g.moveTo(hx, hy - 8);
      g.quadraticCurveTo(hx - 9, hy - 14 + Math.sin(t * 4) * 1.4, hx - 16 - mv * 4, hy - 4 + Math.sin(t * 4 + 1) * 2);
      g.stroke();
      g.strokeStyle = mixHex(L.cloth, "#ffffff", 0.25);
      g.lineWidth = 1.5;
      g.stroke();
      const lg = g.createLinearGradient(hx - 7, hy - 8, hx + 7, hy + 6);
      lg.addColorStop(0, mixHex(L.metal, "#ffffff", 0.3));
      lg.addColorStop(0.5, L.metal);
      lg.addColorStop(1, L.metal2);
      g.fillStyle = lg;
      g.beginPath();
      g.moveTo(hx - 7, hy + 5);
      g.quadraticCurveTo(hx - 9, hy - 9, hx, hy - 9.5);
      g.quadraticCurveTo(hx + 9, hy - 9, hx + 7.6, hy + 2);
      g.lineTo(hx + 4, hy + 7.5);
      g.lineTo(hx - 4, hy + 7);
      g.closePath();
      g.fill();
      if (!back) {
        g.fillStyle = "#0b0d16";
        poly(g, [
          hx - 2,
          hy - 1.8,
          hx + 7.6,
          hy - 2.6,
          hx + 7.4,
          hy + 0.6,
          hx + 3.6,
          hy + 1.2,
          hx + 3,
          hy + 6.6,
          hx + 1.4,
          hy + 6.6,
          hx + 1.2,
          hy + 1,
          hx - 2,
          hy + 0.8,
        ]);
        g.fill();
        g.fillStyle = L.glow;
        g.fillRect(hx + 0.4, hy - 1.2, 2, 1.4);
        g.fillRect(hx + 4.6, hy - 1.4, 2, 1.4);
      }
      g.strokeStyle = L.trim;
      g.lineWidth = 1.2;
      g.beginPath();
      g.moveTo(hx, hy - 9.5);
      g.lineTo(hx + (back ? -1 : 2.4), hy - 2.6);
      g.stroke();
    } else if (cls === "pyromancer") {
      if (!back) {
        g.fillStyle = L.skin;
        g.beginPath();
        g.ellipse(hx + 1, hy, 6, 7, 0, 0, TAU);
        g.fill();
        g.fillStyle = "rgba(60,20,20,.25)";
        g.beginPath();
        g.ellipse(hx + 3.4, hy + 2, 4, 5, 0, 0, TAU);
        g.fill();
        g.fillStyle = L.glow;
        g.fillRect(hx + 1.2, hy - 1, 1.8, 1.8);
        g.fillRect(hx + 4.6, hy - 1, 1.8, 1.8);
      }
      const hr = L.hair,
        w = (i) => Math.sin(t * 6 + i * 1.7) * 1.5,
        lg = g.createLinearGradient(0, hy + 6, 0, hy - 18);
      lg.addColorStop(0, hr[0]);
      lg.addColorStop(1, hr[1]);
      g.fillStyle = lg;
      g.beginPath();
      g.moveTo(hx + 7, hy - 4);
      g.quadraticCurveTo(hx + 7, hy - 9, hx + 5 + w(0) * 0.5, hy - 14);
      g.quadraticCurveTo(hx + 1, hy - 11, hx + w(1), hy - 18);
      g.quadraticCurveTo(hx - 4, hy - 12, hx - 7 + w(2), hy - 15);
      g.quadraticCurveTo(hx - 7, hy - 9, hx - 13 - mv * 3 + w(3), hy - 7);
      g.quadraticCurveTo(hx - 8, hy - 3, hx - 12 - mv * 3 + w(4), hy + 4);
      g.quadraticCurveTo(hx - 6, hy + 4, hx - 5, hy + 8);
      if (back) {
        g.lineTo(hx + 5, hy + 7);
        g.lineTo(hx + 7.4, hy);
      } else {
        g.quadraticCurveTo(hx - 4, hy - 3, hx + 1, hy - 5);
      }
      g.closePath();
      g.fill();
      g.strokeStyle = L.trim;
      g.lineWidth = 1.7;
      g.beginPath();
      g.moveTo(hx - 5.6, hy - 4);
      g.quadraticCurveTo(hx + 1, hy - 7.6, hx + 7.2, hy - 4.4);
      g.stroke();
      if (!back) {
        g.fillStyle = L.glow;
        g.beginPath();
        g.arc(hx + 3, hy - 6, 1.6, 0, TAU);
        g.fill();
      }
      const cg = g.createLinearGradient(-10, sh, 10, sh);
      cg.addColorStop(0, L.metal);
      cg.addColorStop(1, L.metal2);
      g.fillStyle = cg;
      g.beginPath();
      g.moveTo(-10.6, sh + 3);
      g.quadraticCurveTo(-9, sh - 5, -5, sh - 5.6);
      g.quadraticCurveTo(0.6, sh + 2.6, 6, sh - 5.6);
      g.quadraticCurveTo(10, sh - 5, 11, sh + 3);
      g.quadraticCurveTo(0, sh + 7, -10.6, sh + 3);
      g.fill();
    } else {
      const lg = g.createLinearGradient(hx - 8, hy - 10, hx + 8, hy + 8);
      lg.addColorStop(0, mixHex(L.cloth, "#ffffff", 0.22));
      lg.addColorStop(0.5, L.cloth);
      lg.addColorStop(1, L.cloth2);
      g.fillStyle = lg;
      g.beginPath();
      g.moveTo(hx + 8, hy + 1);
      g.quadraticCurveTo(hx + 8, hy - 9, hx - 1, hy - 11);
      g.quadraticCurveTo(hx - 8, hy - 11, hx - 13 - mv * 2, hy - 7);
      g.quadraticCurveTo(hx - 8, hy - 2, hx - 9, hy + 8);
      g.lineTo(hx + 5, hy + 8);
      g.closePath();
      g.fill();
      if (!back) {
        g.fillStyle = "#08060f";
        g.beginPath();
        g.moveTo(hx + 7.4, hy + 0.6);
        g.quadraticCurveTo(hx + 6.6, hy - 6.6, hx, hy - 6.6);
        g.quadraticCurveTo(hx - 3.4, hy - 2, hx - 1.6, hy + 5.6);
        g.lineTo(hx + 4.6, hy + 6);
        g.closePath();
        g.fill();
        g.fillStyle = L.glow;
        g.beginPath();
        g.ellipse(hx + 1.7, hy - 0.8, 1.5, 0.95, 0.25, 0, TAU);
        g.fill();
        g.beginPath();
        g.ellipse(hx + 5.4, hy - 0.9, 1.4, 0.95, -0.2, 0, TAU);
        g.fill();
        g.fillStyle = L.trim;
        g.beginPath();
        g.moveTo(hx - 3, hy + 3);
        g.lineTo(hx + 6.6, hy + 2.4);
        g.lineTo(hx + 5, hy + 8);
        g.lineTo(hx - 2, hy + 8);
        g.fill();
      }
    }
  };
  const pad = (x, k) => {
    if (cls === "bladeweaver") {
      for (let i = 1; i >= 0; i--) {
        const lg = g.createLinearGradient(x - 6, sh - 4, x + 6, sh + 6);
        lg.addColorStop(0, mixHex(L.metal, "#ffffff", 0.3));
        lg.addColorStop(1, L.metal2);
        g.fillStyle = lg;
        g.beginPath();
        g.ellipse(x + k * i * 1.4, sh + 0.6 + i * 3.6, 6.4 - i * 0.6, 4.8, k * 0.35, 0, TAU);
        g.fill();
        g.strokeStyle = L.trim;
        g.lineWidth = 1;
        g.stroke();
      }
    } else if (cls === "shadowstalker") {
      g.fillStyle = L.metal2;
      g.beginPath();
      g.ellipse(x, sh + 1.4, 4.6, 3.8, k * 0.3, 0, TAU);
      g.fill();
      g.strokeStyle = L.trim;
      g.lineWidth = 0.9;
      g.stroke();
    }
  };
  /* arms + weapons. Angles are in the sprite's own right-facing space. */
  const aim = o.aim || 0,
    e = atk >= 0 ? easeOut(clamp(atk * 1.5, 0, 1)) : 0,
    side = o.swing || 1;
  const arm = (front) => {
    const sx = front ? 6.4 : -6,
      sy = sh + 1.6;
    let a, wa;
    if (cls === "bladeweaver") {
      const rest = front ? 1.15 + Math.sin(ph) * 0.4 * mv : 1.9 - Math.sin(ph) * 0.4 * mv,
        active = atk >= 0 && (front ? side > 0 : side < 0 || o.both);
      a = lerp(rest, 2.5, mv * 0.6);
      wa = lerp(front ? 0.5 : 2.6, 2.85, mv * 0.8);
      if (o.both && atk >= 0) {
        a = aim + lerp(-2.2, 1.2, e);
        wa = a + 0.1;
      } else if (active) {
        a = aim + lerp(-2.1, 1.25, e) * (front ? 1 : -1);
        wa = a + lerp(-0.5, 0.5, e) * (front ? 1 : -1);
      } else if (atk >= 0) {
        a = front ? 0.9 : 2.2;
        wa = front ? -0.3 : 3.2;
      }
      if (cast) {
        a = lerp(a, front ? -1.0 : -2.1, cast);
        wa = lerp(wa, front ? -1.3 : -1.9, cast);
      }
    } else if (cls === "pyromancer") {
      a = front ? 0.95 + Math.sin(ph) * 0.18 * mv : 1.9 + Math.sin(ph) * 0.4 * mv;
      wa = -1.45 + mv * 0.16;
      if (atk >= 0) {
        const k = Math.sin(clamp(atk, 0, 1) * Math.PI);
        if (front) {
          a = lerp(a, aim, k * 0.9);
          wa = lerp(wa, aim - 0.35, k * 0.75);
        } else a = lerp(a, aim, k);
      }
      if (cast) {
        a = lerp(a, front ? -0.9 : -2.2, cast);
        wa = lerp(wa, -1.57, cast);
      }
    } else {
      a = lerp(front ? 1.0 : 2.0, 2.55, mv * 0.7) + Math.sin(ph) * 0.25 * mv * (front ? 1 : -1);
      wa = lerp(front ? 0.2 : 2.9, 2.9, mv * 0.8);
      const act = atk >= 0 && (front ? side > 0 : side < 0);
      if (act || (atk >= 0 && o.both)) {
        a = aim + lerp(-1.5, 0.35, e) * (front ? 1 : -1);
        wa = a;
      }
      if (cast) {
        a = lerp(a, front ? -0.4 : -2.7, cast);
        wa = a;
      }
    }
    const len = 13.5,
      hx = sx + Math.cos(a) * len,
      hy = sy + Math.sin(a) * len,
      ex = (sx + hx) / 2 - Math.sin(a) * 2.4,
      ey = (sy + hy) / 2 + Math.cos(a) * 2.4;
    const c = robe ? L.cloth : cls === "bladeweaver" ? L.metal2 : L.cloth2;
    if (cls === "pyromancer" && front) {
      g.save();
      g.translate(hx, hy);
      g.rotate(wa);
      const lg = g.createLinearGradient(0, -2, 0, 2);
      lg.addColorStop(0, "#8a6242");
      lg.addColorStop(1, "#38231a");
      g.strokeStyle = lg;
      g.lineWidth = 2.8;
      g.beginPath();
      g.moveTo(-21, 0);
      g.lineTo(26, 0);
      g.stroke();
      g.strokeStyle = L.metal;
      g.lineWidth = 2.2;
      g.beginPath();
      g.moveTo(23, 0);
      g.quadraticCurveTo(29, -7, 36, -4);
      g.moveTo(23, 0);
      g.quadraticCurveTo(29, 7, 36, 4);
      g.stroke();
      g.fillStyle = L.trim;
      g.fillRect(20, -2.4, 3, 4.8);
      const og = g.createRadialGradient(31, 0, 0.5, 31, 0, 5.4);
      og.addColorStop(0, "#fff");
      og.addColorStop(0.4, L.trim);
      og.addColorStop(1, L.glow);
      g.fillStyle = og;
      g.beginPath();
      g.arc(31, 0, 4.7, 0, TAU);
      g.fill();
      g.restore();
      if (o.out) {
        o.out.orbA = wa;
        o.out.ox = hx + Math.cos(wa) * 31;
        o.out.oy = hy + Math.sin(wa) * 31;
      }
    }
    if (!robe || cls !== "pyromancer") {
      if (cls === "bladeweaver") drawBlade(g, hx, hy, wa, 27, 3.7, L);
      else if (cls === "shadowstalker") drawBlade(g, hx, hy, wa, 15, 2.8, L, 0.1);
      if (o.out && (front || cls === "bladeweaver")) {
        o.out.ox = hx;
        o.out.oy = hy;
      }
    }
    limb(g, [sx, sy, ex, ey, hx, hy], robe ? 6 : 5, front ? c : mixHex(c, "#000000", 0.3));
    if (robe) {
      g.fillStyle = front ? L.cloth : L.cloth2;
      g.beginPath();
      g.ellipse(hx - Math.cos(a) * 2, hy - Math.sin(a) * 2, 4.6, 3.6, a, 0, TAU);
      g.fill();
      g.strokeStyle = L.trim;
      g.lineWidth = 0.9;
      g.stroke();
    } else limb(g, [ex, ey, hx, hy], 4.6, cls === "bladeweaver" ? L.metal : L.metal2);
    g.fillStyle = robe ? L.skin : L.trim;
    g.beginPath();
    g.arc(hx, hy, 2.5, 0, TAU);
    g.fill();
    pad(sx + (front ? 1.6 : -1.6), front ? 1 : -1);
  };
  g.rotate(lean);
  if (back) {
    arm(true);
    legs();
    if (robe) skirt();
    torso();
    arm(false);
    cape();
    head();
  } else {
    cape();
    arm(false);
    legs();
    if (robe) skirt();
    torso();
    head();
    arm(true);
  }
  g.restore();
}
/* Townsfolk: same rig, own colours. */
const NPC_LOOK = {
  smith: {
    cls: "npc",
    cloth: "#5b3a2a",
    cloth2: "#2c1a14",
    metal: "#8c8078",
    metal2: "#4a3a34",
    trim: "#d9b56d",
    glow: "#ff9a3a",
    skin: "#b9805c",
    hair: ["#7a3a22", "#a65a30"],
  },
  merchant: {
    cls: "npc",
    cloth: "#3b5c78",
    cloth2: "#1c2c40",
    metal: "#c9a05a",
    metal2: "#6e5228",
    trim: "#f0d48a",
    glow: "#ffe08a",
    skin: "#dfb08c",
    hair: ["#3b2a24", "#5b4236"],
  },
  keeper: {
    cls: "npc",
    cloth: "#c9bfa6",
    cloth2: "#75694f",
    metal: "#d9b56d",
    metal2: "#8a6b34",
    trim: "#ffdf9a",
    glow: "#ffd06a",
    skin: "#8f6347",
    hair: ["#d8d2c8", "#f6f2ea"],
  },
};
/* Baked frame of a simulated player: 8 walk frames, 4 attack frames, idle, front and back. */
function humanFrame(cls, look, back, mode, i) {
  const key = `h${cls}${look}${back ? 1 : 0}${mode}${i}`;
  return Art.get(key, () => {
    const L = typeof look === "number" ? LOOKS[cls][look] : NPC_LOOK[look],
      c = typeof look === "number" ? cls : "pyromancer",
      out = {};
    const o = {
      cls: c,
      look: L,
      back,
      t: i * 0.7,
      mv: mode === "w" ? 1 : 0,
      ph: mode === "w" ? (i / 8) * TAU : 0,
      atk: mode === "a" ? (i + 0.6) / 4 : -1,
      aim: 0,
      swing: i % 2 ? 1 : 1,
      both: mode === "a" && c === "bladeweaver",
      out,
    };
    const s = Art.bake(
      120,
      100,
      60,
      84,
      (g) => {
        if (typeof look !== "number") {
          g.save();
          g.scale(1.02, 1.02);
        }
        drawHumanoid(g, o);
        if (typeof look !== "number") g.restore();
      },
      { rim: "#dfe8ff", rimA: 0.45, line: "rgba(8,6,14,.85)", ao: 0.25 },
      Math.min(Art.scale, 2)
    );
    s.ox = out.ox;
    s.oy = out.oy;
    return s;
  });
}

/* ---- Enemies. draw(g, ph, k): ph walk cycle 0..TAU, k attack wind-up 0..1 ---- */
const EART = {
  wolf: {
    w: 110,
    h: 74,
    ax: 52,
    ay: 62,
    rim: "#9ad8e8",
    draw(g, ph, k) {
      const C = ["#0f131f", "#1c2335", "#2f3b55", "#4a5b7c"],
        cr = k * 5,
        st = k > 0.7 ? 6 : 0;
      const leg = (x, p, far) => {
        const s = Math.sin(ph + p) * 8,
          l = Math.max(0, Math.cos(ph + p)) * 5;
        limb(g, [x, -17 + cr * 0.6, x + s * 0.35 + (x < 0 ? -3 : 2), -9 + cr * 0.4, x + s, -l - 1], far ? 4.4 : 5, far ? C[0] : C[1]);
        g.fillStyle = far ? C[0] : C[2];
        g.beginPath();
        g.ellipse(x + s + 1.6, -l - 1, 3.6, 2, 0, 0, TAU);
        g.fill();
      };
      leg(-11, 2.6, 1);
      leg(13, 0.4, 1);
      g.strokeStyle = C[1];
      g.lineWidth = 7;
      g.beginPath();
      g.moveTo(-20, -23 + cr);
      g.quadraticCurveTo(-32, -30 + Math.sin(ph) * 3, -41, -20 + Math.sin(ph + 1) * 4);
      g.stroke();
      g.lineWidth = 3;
      g.strokeStyle = C[3];
      g.stroke();
      g.save();
      g.translate(st, cr);
      const lg = g.createLinearGradient(0, -34, 0, -10);
      lg.addColorStop(0, C[3]);
      lg.addColorStop(0.5, C[2]);
      lg.addColorStop(1, C[0]);
      g.fillStyle = lg;
      g.beginPath();
      g.moveTo(-22, -22);
      g.quadraticCurveTo(-18, -33, -4, -30);
      g.quadraticCurveTo(10, -36, 21, -32);
      g.quadraticCurveTo(27, -22, 18, -14);
      g.quadraticCurveTo(4, -9, -8, -15);
      g.quadraticCurveTo(-19, -10, -22, -22);
      g.fill();
      g.fillStyle = C[1];
      for (let i = 0; i < 8; i++) {
        const x = -12 + i * 4.6;
        poly(g, [x - 4, -30 - i * 0.6, x - 7, -38 - i * 0.9 - (i % 2) * 3, x + 3, -31 - i * 0.6]);
        g.fill();
      }
      g.save();
      g.translate(26, -34 + k * 3);
      g.rotate(-0.05 + k * 0.12);
      g.fillStyle = C[2];
      poly(g, [-7, -5, -9, -15, -1, -8]);
      g.fill();
      poly(g, [-1, -7, 1, -16, 6, -6]);
      g.fill();
      g.fillStyle = "#2a0d14";
      poly(g, [2, 2, 15, 1, 12, 6 + k * 5, 2, 6]);
      g.fill();
      g.fillStyle = C[2];
      g.beginPath();
      g.moveTo(-9, 0);
      g.quadraticCurveTo(-6, -9, 3, -8);
      g.lineTo(16, -2);
      g.lineTo(16, 1.6);
      g.lineTo(4, 3);
      g.quadraticCurveTo(-7, 8, -9, 0);
      g.fill();
      g.fillStyle = C[1];
      g.beginPath();
      g.moveTo(0, 4);
      g.lineTo(12, 5 + k * 6);
      g.lineTo(10, 8 + k * 6);
      g.lineTo(-4, 8);
      g.fill();
      g.fillStyle = "#f2efe2";
      [6, 9.4, 12.6].forEach((x) => {
        poly(g, [x, 1.6, x + 2, 1.4, x + 1, 4.4]);
        g.fill();
      });
      g.fillStyle = "#0a0a10";
      g.beginPath();
      g.arc(15.6, -1.6, 1.7, 0, TAU);
      g.fill();
      g.fillStyle = "#8affde";
      g.beginPath();
      g.ellipse(4.4, -3.4, 2.3, 1.3, 0.3, 0, TAU);
      g.fill();
      g.fillStyle = "#fff";
      g.fillRect(4.2, -4, 1.2, 1);
      g.restore();
      g.restore();
      leg(-16, 0, 0);
      leg(17, 3.5, 0);
    },
  },
  thorn: {
    w: 90,
    h: 86,
    ax: 45,
    ay: 72,
    rim: "#c8f0a0",
    draw(g, ph, k) {
      const q = seeded(5),
        sw = Math.sin(ph) * 3;
      g.strokeStyle = "#263d22";
      for (let i = 0; i < 5; i++) {
        const x = -16 + i * 8;
        g.lineWidth = 4;
        g.beginPath();
        g.moveTo(x * 0.4, -8);
        g.quadraticCurveTo(x, -9, x + Math.sin(ph + i) * 3, 1);
        g.stroke();
      }
      [-1, 1].forEach((s) => {
        g.strokeStyle = "#35562c";
        g.lineWidth = 3.6;
        g.beginPath();
        g.moveTo(s * 9, -18);
        g.bezierCurveTo(s * 24, -20 - k * 10, s * 20, -36 - k * 6, s * (31 + sw * s * 0.4), -34 - k * 16);
        g.stroke();
        g.fillStyle = "#b8d47a";
        for (let i = 1; i < 4; i++) {
          const x = s * (9 + i * 6),
            y = -21 - i * 4 - k * i * 3;
          poly(g, [x, y, x + s * 2, y - 6, x + s * 3.4, y + 1]);
          g.fill();
        }
      });
      const lg = g.createRadialGradient(-5, -20, 2, 0, -14, 20);
      lg.addColorStop(0, "#7fae52");
      lg.addColorStop(0.6, "#3d6a35");
      lg.addColorStop(1, "#1b331e");
      g.fillStyle = lg;
      blobPath(g, 0, -14, 16, 14, q, 0.08);
      g.fill();
      g.strokeStyle = "rgba(14,30,16,.6)";
      g.lineWidth = 1.3;
      [-8, 0, 8].forEach((x) => {
        g.beginPath();
        g.moveTo(x * 0.3, -28);
        g.quadraticCurveTo(x * 1.5, -14, x * 0.5, -1);
        g.stroke();
      });
      g.save();
      g.translate(sw * 0.5, -32 - k * 3);
      const open = 0.6 + k * 0.65;
      for (let i = 0; i < 9; i++) {
        const a = -Math.PI / 2 + (i - 4) * 0.38 * open;
        g.save();
        g.rotate(a + Math.PI / 2);
        const pg = g.createLinearGradient(0, 0, 0, -24);
        pg.addColorStop(0, "#5a1240");
        pg.addColorStop(0.6, "#b8306e");
        pg.addColorStop(1, "#ff8ab0");
        g.fillStyle = pg;
        g.beginPath();
        g.moveTo(-3, 2);
        g.quadraticCurveTo(-7, -12, 0, -24);
        g.quadraticCurveTo(7, -12, 3, 2);
        g.fill();
        g.restore();
      }
      const cg = g.createRadialGradient(0, -3, 0, 0, -3, 9);
      cg.addColorStop(0, "#fffbd0");
      cg.addColorStop(0.5, "#e8e04a");
      cg.addColorStop(1, "#5b7a1c");
      g.fillStyle = cg;
      g.beginPath();
      g.arc(0, -3, 6 + k * 2.6, 0, TAU);
      g.fill();
      g.restore();
    },
  },
  treant: {
    w: 190,
    h: 170,
    ax: 95,
    ay: 152,
    rim: "#a9e6d8",
    draw(g, ph, k) {
      const q = seeded(11),
        B = PAL.bark,
        up = k * 1.5,
        st = Math.sin(ph) * 5;
      [-1, 1].forEach((s) => {
        const x = s * 15 + st * s * 0.6;
        g.fillStyle = B[1];
        g.beginPath();
        g.moveTo(s * 7, -34);
        g.lineTo(s * 24, -30);
        g.lineTo(x + s * 14, 0);
        g.lineTo(x + s * 20, 4);
        g.lineTo(x - s * 9, 3);
        g.closePath();
        g.fill();
      });
      [-1, 1].forEach((s) => {
        g.save();
        g.translate(s * 27, -82);
        g.rotate(s * (0.5 - up * 1.2) + Math.sin(ph + s) * 0.08);
        g.strokeStyle = B[2];
        g.lineWidth = 15;
        g.beginPath();
        g.moveTo(0, 0);
        g.quadraticCurveTo(s * 17, 14, s * 14, 44);
        g.stroke();
        g.strokeStyle = B[1];
        g.lineWidth = 5;
        [-9, 0, 9].forEach((d) => {
          g.beginPath();
          g.moveTo(s * 14, 42);
          g.quadraticCurveTo(s * 14 + d, 52, s * 14 + d * 1.5, 62);
          g.stroke();
        });
        stipple(g, q, s * 5, 2, 13, 9, 46, 3.4, PAL.moss);
        g.restore();
      });
      const lg = g.createLinearGradient(-30, 0, 32, 0);
      lg.addColorStop(0, B[4]);
      lg.addColorStop(0.45, B[2]);
      lg.addColorStop(1, B[0]);
      g.fillStyle = lg;
      g.beginPath();
      g.moveTo(-23, -26);
      g.bezierCurveTo(-30, -56, -36, -72, -27, -98);
      g.quadraticCurveTo(-14, -116, 3, -112);
      g.quadraticCurveTo(24, -112, 28, -92);
      g.bezierCurveTo(36, -66, 25, -48, 24, -24);
      g.quadraticCurveTo(0, -14, -23, -26);
      g.fill();
      g.strokeStyle = "rgba(14,8,8,.6)";
      g.lineWidth = 1.7;
      for (let i = 0; i < 9; i++) {
        const x = -22 + i * 5.6;
        g.beginPath();
        g.moveTo(x, -28);
        g.bezierCurveTo(x + 4 * (q() - 0.5), -52, x - 3, -76, x * 0.8, -102);
        g.stroke();
      }
      branch(g, q, -14, -106, -2.0, 21, 6, 2, B[1]);
      branch(g, q, 14, -106, -1.05, 21, 6, 2, B[1]);
      g.fillStyle = "#0b0a0c";
      g.beginPath();
      g.ellipse(-8, -86, 7, 5, 0.35, 0, TAU);
      g.ellipse(13, -86, 6.4, 5, -0.35, 0, TAU);
      g.fill();
      g.beginPath();
      g.moveTo(-12, -66);
      g.quadraticCurveTo(2, -72 + k * 4, 17, -66);
      g.quadraticCurveTo(6, -58 + k * 10, -12, -66);
      g.fill();
      g.fillStyle = "#7ff5dc";
      g.beginPath();
      g.ellipse(-7, -86, 3.4, 2.6, 0.3, 0, TAU);
      g.ellipse(13, -86, 3.2, 2.6, -0.3, 0, TAU);
      g.fill();
      g.strokeStyle = "#4be0c4";
      g.lineWidth = 1.8;
      g.beginPath();
      g.moveTo(-18, -50);
      g.lineTo(-13, -40);
      g.lineTo(-17, -30);
      g.moveTo(17, -52);
      g.lineTo(13, -42);
      g.stroke();
      stipple(g, q, -10, -106, 21, 7, 70, 3.6, PAL.moss, 0.08);
    },
  },
  wisp: {
    w: 80,
    h: 90,
    ax: 40,
    ay: 84,
    rim: "#ffffff",
    rimA: 0.2,
    noline: 1,
    draw(g, ph, k) {
      const y = -44,
        t = Math.sin(ph) * 4;
      const tg = g.createLinearGradient(0, y, 0, y + 38);
      tg.addColorStop(0, "rgba(127,240,220,.95)");
      tg.addColorStop(1, "rgba(60,140,190,0)");
      g.fillStyle = tg;
      g.beginPath();
      g.moveTo(-15, y);
      g.quadraticCurveTo(-14, y + 16, -8 + t, y + 28);
      g.lineTo(-3 + t * 0.6, y + 17);
      g.lineTo(2 - t, y + 38);
      g.lineTo(6 + t * 0.4, y + 18);
      g.lineTo(11 - t * 0.6, y + 29);
      g.quadraticCurveTo(15, y + 12, 15, y);
      g.fill();
      const r = 15 + k * 4,
        cg = g.createRadialGradient(-3, y - 4, 1, 0, y, r + 6);
      cg.addColorStop(0, "#fff");
      cg.addColorStop(0.4, "#b8fff0");
      cg.addColorStop(0.75, "#4bc8c0");
      cg.addColorStop(1, "rgba(50,140,170,.0)");
      g.fillStyle = cg;
      g.beginPath();
      g.arc(0, y, r + 6, 0, TAU);
      g.fill();
      g.fillStyle = "#0b2430";
      g.beginPath();
      g.ellipse(-1, y - 1, 2.6, 4.4, 0, 0, TAU);
      g.ellipse(8, y - 1, 2.4, 4.2, 0, 0, TAU);
      g.fill();
      g.beginPath();
      g.ellipse(4, y + 8, 3 + k * 2, 2 + k * 5, 0, 0, TAU);
      g.fill();
      g.strokeStyle = "rgba(200,255,245,.85)";
      g.lineWidth = 1.2;
      g.save();
      g.translate(0, y);
      g.rotate(ph * 0.5);
      g.beginPath();
      g.ellipse(0, 0, 25, 8, 0.4, 0, TAU);
      g.stroke();
      g.fillStyle = "#fff";
      g.beginPath();
      g.arc(23, 9, 2.2, 0, TAU);
      g.fill();
      g.restore();
    },
  },
  ghoul: {
    w: 96,
    h: 84,
    ax: 46,
    ay: 72,
    rim: "#ffb98a",
    draw(g, ph, k) {
      const C = ["#1a1214", "#2e2224", "#4a3936", "#6d574e"],
        s = Math.sin(ph) * 8,
        up = k * 1.9;
      const leg = (o, far) => {
        const f = Math.sin(ph + o) * 9,
          l = Math.max(0, Math.cos(ph + o)) * 5;
        limb(g, [far ? -5 : 1, -20, 5 + f * 0.3, -12, f - 1, -l - 1], far ? 5 : 6, far ? C[0] : C[1]);
        g.fillStyle = far ? C[0] : C[2];
        g.beginPath();
        g.ellipse(f + 2, -l - 1, 5, 2.2, 0, 0, TAU);
        g.fill();
      };
      leg(Math.PI, 1);
      const claw = (x, y, a, far) => {
        const ex = x + Math.cos(a) * 14,
          ey = y + Math.sin(a) * 14,
          b = a - 0.55,
          hx = ex + Math.cos(b) * 15,
          hy = ey + Math.sin(b) * 15;
        limb(g, [x, y, ex, ey, hx, hy], far ? 4 : 5, far ? C[0] : C[2]);
        g.strokeStyle = far ? "#8a7a66" : "#e6d8bc";
        g.lineWidth = 1.8;
        for (const d of [-0.45, -0.1, 0.25, 0.55]) {
          g.beginPath();
          g.moveTo(hx, hy);
          g.quadraticCurveTo(
            hx + Math.cos(b + d) * 7,
            hy + Math.sin(b + d) * 7,
            hx + Math.cos(b + d + 0.35) * 12,
            hy + Math.sin(b + d + 0.35) * 12
          );
          g.stroke();
        }
      };
      claw(-2, -36, 1.25 - up + s * 0.03, 1);
      g.fillStyle = C[1];
      const lg = g.createLinearGradient(-12, -46, 12, -16);
      lg.addColorStop(0, C[3]);
      lg.addColorStop(0.5, C[2]);
      lg.addColorStop(1, C[0]);
      g.fillStyle = lg;
      g.beginPath();
      g.moveTo(-10, -18);
      g.quadraticCurveTo(-19, -40, -4, -46);
      g.quadraticCurveTo(11, -47, 13, -33);
      g.quadraticCurveTo(10, -22, 6, -17);
      g.closePath();
      g.fill();
      g.fillStyle = C[3];
      for (let i = 0; i < 5; i++) {
        const x = -13 + i * 4.5,
          y = -34 - i * 3.2;
        poly(g, [x - 2.4, y + 2, x - 7, y - 7, x + 2.6, y - 1]);
        g.fill();
      }
      g.strokeStyle = "#ff7a2a";
      g.lineWidth = 1.7;
      g.beginPath();
      g.moveTo(-7, -38);
      g.lineTo(-2, -31);
      g.lineTo(-6, -25);
      g.moveTo(-2, -31);
      g.lineTo(6, -29);
      g.stroke();
      g.strokeStyle = "#ffe08a";
      g.lineWidth = 0.6;
      g.stroke();
      leg(0, 0);
      g.save();
      g.translate(14, -44 + k * 2);
      g.fillStyle = C[2];
      g.beginPath();
      g.moveTo(-9, 1);
      g.quadraticCurveTo(-7, -10, 3, -9);
      g.quadraticCurveTo(12, -7, 12, 0);
      g.lineTo(9, 4);
      g.lineTo(-3, 6);
      g.closePath();
      g.fill();
      g.fillStyle = "#170b0a";
      poly(g, [0, 3, 11, 2, 9, 7 + k * 5, 0, 8 + k * 3]);
      g.fill();
      g.fillStyle = "#f0e2c2";
      [2, 5, 8].forEach((x) => {
        poly(g, [x, 3, x + 2, 3, x + 1, 6]);
        g.fill();
      });
      g.fillStyle = "#ffb03a";
      g.beginPath();
      g.ellipse(5, -3, 2.6, 1.8, 0.2, 0, TAU);
      g.fill();
      g.fillStyle = "#fff6c8";
      g.fillRect(4.8, -3.8, 1.4, 1.2);
      g.restore();
      claw(7, -36, 0.95 - up + s * 0.03, 0);
    },
  },
  imp: {
    w: 110,
    h: 96,
    ax: 55,
    ay: 88,
    rim: "#ffc08a",
    draw(g, ph, k) {
      const y = -44 + Math.sin(ph) * 2,
        f = Math.sin(ph * 2) * 0.5;
      [-1, 1].forEach((s) => {
        g.save();
        g.translate(s * 5 - 3, y - 6);
        g.scale(s, 1);
        g.rotate(-0.35 + f * 0.7);
        const lg = g.createLinearGradient(0, -20, 34, 10);
        lg.addColorStop(0, "#7a1f16");
        lg.addColorStop(1, "#2c0b10");
        g.fillStyle = lg;
        g.beginPath();
        g.moveTo(0, 0);
        g.quadraticCurveTo(14, -26, 38, -22);
        g.quadraticCurveTo(33, -11, 35, -1);
        g.quadraticCurveTo(27, -7, 22, 4);
        g.quadraticCurveTo(15, -2, 9, 7);
        g.closePath();
        g.fill();
        g.strokeStyle = "#a8402a";
        g.lineWidth = 1.4;
        g.beginPath();
        g.moveTo(0, 0);
        g.lineTo(38, -22);
        g.moveTo(6, -7);
        g.lineTo(34, -2);
        g.moveTo(4, -4);
        g.lineTo(21, 3);
        g.stroke();
        g.restore();
      });
      g.strokeStyle = "#8f2a1c";
      g.lineWidth = 3;
      g.beginPath();
      g.moveTo(-3, y + 14);
      g.quadraticCurveTo(-15, y + 24, -12 + Math.sin(ph) * 5, y + 33);
      g.stroke();
      g.fillStyle = "#ff8a3a";
      g.save();
      g.translate(-12 + Math.sin(ph) * 5, y + 33);
      poly(g, [-4, 0, 0, 8, 4, 0, 0, -3]);
      g.fill();
      g.restore();
      limb(g, [-3, y + 12, -5, y + 20, -2, y + 25], 4, "#6d1d15");
      limb(g, [4, y + 12, 5, y + 20, 8, y + 24], 4, "#8f2a1c");
      const lg = g.createLinearGradient(-9, y - 8, 9, y + 14);
      lg.addColorStop(0, "#d6502c");
      lg.addColorStop(1, "#5c1512");
      g.fillStyle = lg;
      g.beginPath();
      g.ellipse(0, y + 5, 8.4, 10.5, 0, 0, TAU);
      g.fill();
      limb(g, [-6, y, -12, y + 6, -8, y + 11], 3.4, "#6d1d15");
      const hx = 15 + k * 4,
        hy = y + 2 - k * 13;
      limb(g, [6, y, 11, y + 4 - k * 5, hx, hy], 3.6, "#b23d22");
      flame(g, hx + 2, hy, 4 + k * 5.5);
      g.save();
      g.translate(2, y - 11);
      g.fillStyle = "#3a1412";
      [-1, 1].forEach((s) => {
        g.beginPath();
        g.moveTo(s * 4, -5);
        g.quadraticCurveTo(s * 13, -8, s * 10, -18);
        g.quadraticCurveTo(s * 7, -10, s * 1, -8);
        g.fill();
      });
      g.fillStyle = "#c9462a";
      g.beginPath();
      g.moveTo(-9, -2);
      g.quadraticCurveTo(-7, -10, 1, -10);
      g.quadraticCurveTo(10, -9, 10, -1);
      g.quadraticCurveTo(7, 8, 1, 8);
      g.quadraticCurveTo(-7, 7, -9, -2);
      g.fill();
      poly(g, [-8, -2, -17, -6, -8, 3]);
      g.fill();
      g.fillStyle = "#ffe066";
      poly(g, [-3, -3, 2, -1, -2, 1]);
      g.fill();
      poly(g, [9, -3, 4, -1, 8, 1]);
      g.fill();
      g.fillStyle = "#2a0808";
      g.beginPath();
      g.moveTo(-3, 3);
      g.quadraticCurveTo(3, 7 + k * 3, 8, 3);
      g.closePath();
      g.fill();
      g.restore();
    },
  },
  brute: {
    w: 196,
    h: 190,
    ax: 98,
    ay: 172,
    rim: "#ffb98a",
    draw(g, ph, k) {
      golemArt(g, ph, k, PAL.basalt, "#ff6a1f", "#ffe08a", 21);
    },
  },
  golem: {
    w: 196,
    h: 190,
    ax: 98,
    ay: 172,
    rim: "#c4b4ff",
    draw(g, ph, k) {
      golemArt(g, ph, k, PAL.cave, "#f060b0", "#ffe0f2", 33);
      const up = -k * 4;
      [
        [-31, -92, -0.6, 28, 5],
        [-22, -95, -0.2, 35, 6],
        [-37, -86, -1.0, 21, 4.5],
        [31, -92, 0.55, 26, 5],
        [23, -95, 0.15, 33, 5.6],
        [38, -86, 0.95, 20, 4.4],
      ].forEach(([x, y, a, l, w], i) => crystalShape(g, x, y + up, a, l, w, PAL.crys[i % 2 ? 1 : 2]));
    },
  },
  shard: {
    w: 104,
    h: 74,
    ax: 52,
    ay: 60,
    rim: "#c8fbff",
    draw(g, ph, k) {
      const q = seeded(44),
        y = -17 + k * 4;
      const leg = (i, s, far) => {
        const p = Math.sin(ph + i * 1.7 + (s > 0 ? 0 : 1.6)) * 5,
          l = Math.max(0, Math.cos(ph + i * 1.7 + (s > 0 ? 0 : 1.6))) * 4,
          bx = -9 + i * 6,
          kx = bx + s * 14 + (i - 1.5) * 4,
          ky = y - 15 + k * 4,
          fx = bx + s * 24 + (i - 1.5) * 7 + p;
        g.strokeStyle = far ? "#26306a" : "#5a8ae0";
        g.lineWidth = far ? 3 : 3.6;
        g.beginPath();
        g.moveTo(bx, y);
        g.lineTo(kx, ky);
        g.lineTo(fx, -l);
        g.stroke();
        if (!far) {
          g.strokeStyle = "#c8fbff";
          g.lineWidth = 1;
          g.beginPath();
          g.moveTo(kx, ky);
          g.lineTo(fx, -l);
          g.stroke();
        }
      };
      for (let i = 0; i < 4; i++) leg(i, -1, 1);
      facet(g, q, -6, y - 3, 17, 13, ["#1b2558", "#2c4a9c", "#4a82d8", "#86c8ff", "#d8fbff"], 9, 0.8);
      for (let i = 0; i < 6; i++)
        crystalShape(
          g,
          -18 + i * 5,
          y - 9 - Math.sin((i / 5) * Math.PI) * 5,
          -0.55 + i * 0.14,
          12 + Math.sin((i / 5) * Math.PI) * 13,
          3.6,
          PAL.crys[0]
        );
      g.save();
      g.translate(14, y);
      facet(g, q, 0, 0, 9, 8, ["#1b2558", "#2c4a9c", "#4a82d8", "#86c8ff"], 7, 0.9);
      g.fillStyle = "#ff6ad0";
      [
        [2, -3, 1.9],
        [6, -1, 1.7],
        [1, 1.6, 1.3],
        [5.4, 2.6, 1.2],
      ].forEach(([x, yy, r]) => {
        g.beginPath();
        g.arc(x, yy, r, 0, TAU);
        g.fill();
      });
      g.strokeStyle = "#c8fbff";
      g.lineWidth = 2;
      g.beginPath();
      g.moveTo(5, 5);
      g.quadraticCurveTo(12 + k * 3, 6, 11, 12 + k * 2);
      g.moveTo(1, 6);
      g.quadraticCurveTo(5, 11, 3, 15);
      g.stroke();
      g.restore();
      for (let i = 0; i < 4; i++) leg(i, 1, 0);
    },
  },
  sentinel: {
    w: 110,
    h: 130,
    ax: 55,
    ay: 120,
    rim: "#f3d6ff",
    draw(g, ph, k) {
      const y = -58 + Math.sin(ph) * 3;
      const orb = (back) => {
        for (let i = 0; i < 5; i++) {
          const a = ph + (i / 5) * TAU,
            z = Math.sin(a);
          if (z < 0 !== back) continue;
          const x = Math.cos(a) * (28 + k * 9),
            yy = y + 6 + z * 9;
          g.globalAlpha = back ? 0.7 : 1;
          crystalShape(g, x, yy + 8, Math.cos(a) * 0.3, 19, 3.8, PAL.crys[i % 2 ? 1 : 0]);
          g.globalAlpha = 1;
        }
      };
      orb(true);
      g.strokeStyle = "#8f86b8";
      g.lineWidth = 3.4;
      g.beginPath();
      g.arc(0, y - 6, 23, Math.PI * 0.8, Math.PI * 2.2);
      g.stroke();
      g.strokeStyle = "#d9c8ff";
      g.lineWidth = 1;
      g.stroke();
      const P = PAL.crys[1];
      const half = (d) => {
        const lg = g.createLinearGradient(-13, 0, 13, 0);
        lg.addColorStop(0, P[2]);
        lg.addColorStop(0.4, P[1]);
        lg.addColorStop(1, P[0]);
        g.fillStyle = lg;
        poly(g, d);
        g.fill();
      };
      half([0, y - 38, -14, y - 9, 0, y + 30, 14, y - 9]);
      g.fillStyle = "rgba(255,255,255,.28)";
      poly(g, [0, y - 38, -14, y - 9, -3, y - 6]);
      g.fill();
      g.fillStyle = "rgba(10,4,40,.32)";
      poly(g, [0, y + 30, 14, y - 9, 4, y - 6]);
      g.fill();
      g.strokeStyle = "rgba(255,255,255,.6)";
      g.lineWidth = 0.9;
      g.beginPath();
      g.moveTo(-14, y - 9);
      g.lineTo(-3, y - 6);
      g.lineTo(4, y - 6);
      g.lineTo(14, y - 9);
      g.moveTo(0, y - 38);
      g.lineTo(-3, y - 6);
      g.lineTo(0, y + 30);
      g.stroke();
      g.fillStyle = "#160a30";
      g.beginPath();
      g.ellipse(2, y - 7, 8, 5.4 + k * 2, 0, 0, TAU);
      g.fill();
      const eg = g.createRadialGradient(3, y - 7, 0, 3, y - 7, 5);
      eg.addColorStop(0, "#fff");
      eg.addColorStop(0.5, k > 0.3 ? "#ff7ae0" : "#7fe8ff");
      eg.addColorStop(1, "rgba(80,40,200,0)");
      g.fillStyle = eg;
      g.beginPath();
      g.arc(3, y - 7, 5, 0, TAU);
      g.fill();
      orb(false);
    },
  },
  stalker: {
    w: 120,
    h: 106,
    ax: 58,
    ay: 94,
    rim: "#c9a2ff",
    draw(g, ph, k) {
      const s = Math.sin(ph) * 3;
      const blade = (x, y, a, far) => {
        limb(g, [x, y, x + Math.cos(a) * 15, y + Math.sin(a) * 15], 4, far ? "#1c1238" : "#33235c");
        g.save();
        g.translate(x + Math.cos(a) * 15, y + Math.sin(a) * 15);
        g.rotate(a - 0.5);
        const lg = g.createLinearGradient(0, -4, 0, 4);
        lg.addColorStop(0, far ? "#5a48a0" : "#d9c8ff");
        lg.addColorStop(1, "#4a2f9c");
        g.fillStyle = lg;
        g.beginPath();
        g.moveTo(-3, -3);
        g.quadraticCurveTo(20, -11, 36, 7);
        g.quadraticCurveTo(18, 0, -3, 4);
        g.fill();
        g.restore();
      };
      blade(-7, -44, 1.2 - k * 2.6, 1);
      const lg = g.createLinearGradient(0, -66, 0, 2);
      lg.addColorStop(0, "#33235c");
      lg.addColorStop(0.5, "#1c1238");
      lg.addColorStop(1, "rgba(20,10,50,.15)");
      g.fillStyle = lg;
      g.beginPath();
      g.moveTo(-8, -56);
      g.quadraticCurveTo(-18, -38, -20 + s, -4);
      g.lineTo(-13 + s, -12);
      g.lineTo(-7 + s, 1);
      g.lineTo(-1 + s * 0.6, -10);
      g.lineTo(6 + s * 0.4, 0);
      g.lineTo(10, -13);
      g.lineTo(18 + s * 0.4, -5);
      g.quadraticCurveTo(16, -36, 9, -55);
      g.closePath();
      g.fill();
      g.strokeStyle = "rgba(140,100,255,.5)";
      g.lineWidth = 1.2;
      [-9, -1, 7].forEach((x) => {
        g.beginPath();
        g.moveTo(x * 0.6, -50);
        g.quadraticCurveTo(x * 1.4, -30, x * 1.6 + s, -12);
        g.stroke();
      });
      g.save();
      g.translate(3, -60 + k * 2);
      g.fillStyle = "#2a1c50";
      g.beginPath();
      g.moveTo(9, 3);
      g.quadraticCurveTo(10, -9, 0, -12);
      g.quadraticCurveTo(-10, -14, -17, -9);
      g.quadraticCurveTo(-9, -3, -10, 10);
      g.lineTo(6, 10);
      g.closePath();
      g.fill();
      g.fillStyle = "#07040f";
      g.beginPath();
      g.moveTo(8.4, 2);
      g.quadraticCurveTo(7, -7, 0, -7);
      g.quadraticCurveTo(-5, -1, -2, 8);
      g.lineTo(5, 8.4);
      g.closePath();
      g.fill();
      g.fillStyle = "#c08aff";
      poly(g, [-1, -2, 3.4, 0, -0.4, 1.6]);
      g.fill();
      poly(g, [8, -2.6, 4.6, 0, 7.6, 1.2]);
      g.fill();
      g.restore();
      blade(8, -44, 0.8 - k * 2.6, 0);
    },
  },
};
function golemArt(g, ph, k, C, crack, core, seed) {
  const q = seeded(seed),
    st = Math.sin(ph) * 5,
    up = -k * 4;
  const cr = (pts, w = 2.2) => {
    g.strokeStyle = crack;
    g.lineWidth = w;
    g.beginPath();
    g.moveTo(pts[0], pts[1]);
    for (let i = 2; i < pts.length; i += 2) g.lineTo(pts[i], pts[i + 1]);
    g.stroke();
    g.strokeStyle = core;
    g.lineWidth = w * 0.35;
    g.stroke();
  };
  const arm = (s) => {
    const a = lerp(1.25, -1.35, k) + Math.sin(ph + (s > 0 ? 0 : 2)) * 0.12,
      sx = s * 34,
      sy = -78 + up,
      ex = sx + s * Math.cos(a) * 24,
      ey = sy + Math.sin(a) * 24,
      b = a + 0.15,
      hx = ex + s * Math.cos(b) * 25,
      hy = ey + Math.sin(b) * 25;
    facet(g, q, ex, ey, 12, 13, C, 8, 1);
    facet(g, q, hx, hy, 17, 16, C, 9, 1);
    cr([ex - 5, ey - 6, ex + 2, ey, ex - 1, ey + 8]);
    cr([hx - 7, hy - 5, hx, hy + 1, hx + 6, hy - 3], 1.8);
  };
  arm(-1);
  [-1, 1].forEach((s) => {
    facet(g, q, s * 16 + st * s * 0.5, -12 - Math.max(0, st * s) * 0.6, 13, 14, C, 8, 0.8);
  });
  facet(g, q, 0, -58 + up, 38, 33, C, 12, 1);
  facet(g, q, -31, -82 + up, 17, 13, C, 8, 0.9);
  facet(g, q, 31, -82 + up, 17, 13, C, 8, 0.9);
  cr([-20, -72 + up, -9, -60 + up, -15, -46 + up, -5, -34 + up]);
  cr([19, -74 + up, 10, -60 + up, 17, -48 + up]);
  cr([-9, -60 + up, 10, -60 + up], 1.8);
  const cg = g.createRadialGradient(1, -59 + up, 1, 1, -59 + up, 13);
  cg.addColorStop(0, "#fff");
  cg.addColorStop(0.35, core);
  cg.addColorStop(0.75, crack);
  cg.addColorStop(1, rgba(crack, 0));
  g.fillStyle = cg;
  g.beginPath();
  g.arc(1, -59 + up, 13, 0, TAU);
  g.fill();
  facet(g, q, 5, -95 + up, 15, 12, C, 8, 0.9);
  g.fillStyle = core;
  poly(g, [0, -97 + up, 6, -95 + up, 0, -92.6 + up]);
  g.fill();
  poly(g, [15, -97 + up, 10, -95 + up, 15, -92.6 + up]);
  g.fill();
  arm(1);
}
/* Points that keep glowing in the dark: x, y from the feet (facing right), radius, colour. */
const EGLOW = {
  wolf: [[30.4, -37, 9, "#8affde"]],
  thorn: [[0, -35, 15, "#e8e04a"]],
  treant: [
    [-7, -86, 12, "#7ff5dc"],
    [13, -86, 12, "#7ff5dc"],
    [-15, -40, 12, "#4be0c4"],
  ],
  ghoul: [
    [19, -47, 10, "#ffb03a"],
    [-2, -31, 15, "#ff7a2a"],
  ],
  imp: [
    [2, -56, 8, "#ffe066"],
    [9, -56, 8, "#ffe066"],
  ],
  brute: [
    [3, -95, 10, "#ffe08a"],
    [12, -95, 10, "#ffe08a"],
  ],
  golem: [
    [3, -95, 10, "#ffb0e0"],
    [12, -95, 10, "#ffb0e0"],
  ],
  shard: [[17, -18, 11, "#ff6ad0"]],
  sentinel: [[3, -65, 13, "#7fe8ff"]],
  stalker: [
    [4.5, -60, 9, "#c08aff"],
    [10, -60, 9, "#c08aff"],
  ],
};
const WALK_F = 8,
  ATK_F = 4;
/* frame 0..7 walk, 8..11 wind-up */
const enemyFrame = (id, f) =>
  Art.get("e" + id + f, () => {
    const d = EART[id],
      atk = f >= WALK_F;
    return Art.bake(d.w, d.h, d.ax, d.ay, (g) => d.draw(g, atk ? 0.6 : (f / WALK_F) * TAU, atk ? (f - WALK_F + 1) / ATK_F : 0), {
      rim: d.rim,
      rimA: d.rimA || 0.5,
      line: d.noline ? null : "rgba(8,5,14,.85)",
      ao: d.noline ? 0 : 0.28,
    });
  });

/* ---- Segmented wyrms. Seen from above, so parts can rotate freely. Point right. ---- */
const WYRM = {
  thornwyrm: {
    c: ["#172a22", "#28473a", "#3f6b50", "#6a9c6c", "#a8cf8a"],
    seam: "#5ff0c0",
    horn: ["#5a4630", "#cdbb8c"],
    eye: "#d8ff6a",
    spike: "thorn",
  },
  cinderwyrm: {
    c: ["#1a1214", "#322426", "#4d3a38", "#70564e", "#a28672"],
    seam: "#ff6a1f",
    horn: ["#2a1c1c", "#c2683a"],
    eye: "#fff0a0",
    spike: "rock",
  },
  prismwyrm: {
    c: ["#1a1840", "#2c2c70", "#4a4eac", "#7f86e6", "#cdd6ff"],
    seam: "#ff8ae8",
    horn: ["#4a2fa0", "#c8fbff"],
    eye: "#ffffff",
    spike: "crystal",
  },
};
const wyrmPart = (id, part) =>
  Art.get("w" + id + part, () => {
    const W = WYRM[id],
      fin = { rim: W.c[4], rimA: 0.5, line: "rgba(8,5,14,.85)" },
      q = seeded(id.length * 7 + 3);
    const spike = (g, x, y, a, l, w) => {
      if (W.spike === "crystal") {
        crystalShape(g, x, y, a + Math.PI / 2, l, w * 0.8, PAL.crys[1]);
        return;
      }
      g.save();
      g.translate(x, y);
      g.rotate(a);
      const lg = g.createLinearGradient(0, 0, l, 0);
      lg.addColorStop(0, W.horn[0]);
      lg.addColorStop(1, W.horn[1]);
      g.fillStyle = lg;
      g.beginPath();
      g.moveTo(0, -w);
      g.quadraticCurveTo(l * 0.6, -w * 0.9, l, w * 0.3);
      g.quadraticCurveTo(l * 0.5, w * 0.5, 0, w);
      g.fill();
      g.restore();
    };
    const shell = (g, x, rx, ry) => {
      const lg = g.createLinearGradient(0, -ry, 0, ry);
      lg.addColorStop(0, W.c[3]);
      lg.addColorStop(0.3, W.c[2]);
      lg.addColorStop(0.65, W.c[1]);
      lg.addColorStop(1, W.c[0]);
      g.fillStyle = lg;
      g.beginPath();
      g.ellipse(x, 0, rx, ry, 0, 0, TAU);
      g.fill();
    };
    if (part === "seg" || part === "seg2")
      return Art.bake(
        96,
        110,
        48,
        55,
        (g) => {
          [-1, 1].forEach((s) => {
            spike(g, -4, s * 27, s * (part === "seg2" ? 2.0 : 1.75), part === "seg2" ? 24 : 17, 6.4);
          });
          shell(g, 0, 28, 32);
          g.strokeStyle = W.seam;
          g.lineWidth = 3;
          g.beginPath();
          g.ellipse(-9, 0, 15, 27, 0, Math.PI * 0.6, Math.PI * 1.4);
          g.stroke();
          g.strokeStyle = "#fff";
          g.globalAlpha = 0.5;
          g.lineWidth = 1;
          g.stroke();
          g.globalAlpha = 1;
          for (let i = 0; i < 5; i++) {
            const y = -20 + i * 10;
            g.fillStyle = W.c[i < 2 ? 3 : i < 3 ? 2 : 1];
            g.beginPath();
            g.moveTo(-9, y - 5.6);
            g.quadraticCurveTo(18, y - 6, 23, y);
            g.quadraticCurveTo(18, y + 6, -9, y + 5.6);
            g.fill();
            g.strokeStyle = "rgba(8,5,14,.45)";
            g.lineWidth = 1;
            g.stroke();
          }
          if (part === "seg2") spike(g, 0, 0, Math.PI, 27, 7);
          else {
            g.fillStyle = W.c[4];
            g.beginPath();
            g.ellipse(2, -2, 9, 5, 0, 0, TAU);
            g.fill();
          }
        },
        fin
      );
    if (part === "tail")
      return Art.bake(
        110,
        70,
        40,
        35,
        (g) => {
          g.save();
          g.scale(-1, 1);
          spike(g, 8, 0, 0, 50, 13);
          g.restore();
          shell(g, 0, 21, 22);
          g.strokeStyle = W.seam;
          g.lineWidth = 2.6;
          g.beginPath();
          g.ellipse(4, 0, 11, 17, 0, -0.9, 0.9);
          g.stroke();
        },
        fin
      );
    const open = part === "headO" ? 1 : 0;
    return Art.bake(
      170,
      150,
      75,
      75,
      (g) => {
        [-1, 1].forEach((s) => {
          spike(g, -22, s * 25, s * 2.62, 50, 9);
          spike(g, -8, s * 31, s * 2.25, 31, 7);
          spike(g, 8, s * 32, s * 1.75, 20, 5.4);
        });
        if (open) {
          const mg = g.createRadialGradient(30, 0, 2, 34, 0, 34);
          mg.addColorStop(0, "#fff");
          mg.addColorStop(0.3, W.seam);
          mg.addColorStop(1, "#1a0610");
          g.fillStyle = mg;
          g.beginPath();
          g.ellipse(34, 0, 27, 20, 0, 0, TAU);
          g.fill();
        }
        [-1, 1].forEach((s) => {
          g.save();
          g.translate(20, s * (open ? 15 : 8));
          g.rotate(s * (open ? 0.38 : 0.06));
          const lg = g.createLinearGradient(0, -10, 0, 10);
          lg.addColorStop(0, W.c[s < 0 ? 4 : 2]);
          lg.addColorStop(1, W.c[s < 0 ? 2 : 0]);
          g.fillStyle = lg;
          g.beginPath();
          g.moveTo(-14, -s * 5);
          g.quadraticCurveTo(22, -s * 9, 46, s * 3);
          g.quadraticCurveTo(26, s * 15, -12, s * 17);
          g.closePath();
          g.fill();
          g.strokeStyle = "rgba(8,5,14,.5)";
          g.lineWidth = 1.3;
          g.stroke();
          g.fillStyle = "#f5ecd2";
          for (let i = 0; i < 5; i++) {
            const x = 8 + i * 7.4;
            poly(g, [x, -s * 6 + s * i * 1.2, x + 4.6, -s * 5.4 + s * i * 1.3, x + 2.6, -s * (13 - i * 1.4)]);
            g.fill();
          }
          g.restore();
        });
        const lg = g.createLinearGradient(0, -36, 0, 36);
        lg.addColorStop(0, W.c[4]);
        lg.addColorStop(0.28, W.c[3]);
        lg.addColorStop(0.6, W.c[1]);
        lg.addColorStop(1, W.c[0]);
        g.fillStyle = lg;
        g.beginPath();
        g.moveTo(-34, 0);
        g.quadraticCurveTo(-32, -34, -4, -36);
        g.quadraticCurveTo(20, -32, 30, -13);
        g.lineTo(36, 0);
        g.lineTo(30, 13);
        g.quadraticCurveTo(20, 32, -4, 36);
        g.quadraticCurveTo(-32, 34, -34, 0);
        g.fill();
        g.fillStyle = W.c[2];
        poly(g, [-30, -4, 10, -9, 33, 0, 10, 9, -30, 4]);
        g.fill();
        g.strokeStyle = W.seam;
        g.lineWidth = 2;
        g.beginPath();
        g.moveTo(-26, 0);
        g.lineTo(18, 0);
        g.moveTo(-12, -4);
        g.lineTo(-20, -20);
        g.moveTo(-12, 4);
        g.lineTo(-20, 20);
        g.moveTo(4, -4);
        g.lineTo(0, -24);
        g.moveTo(4, 4);
        g.lineTo(0, 24);
        g.stroke();
        [-1, 1].forEach((s) => {
          g.fillStyle = "#0a0610";
          g.beginPath();
          g.moveTo(3, s * 15);
          g.quadraticCurveTo(13, s * 28, 27, s * 16);
          g.quadraticCurveTo(14, s * 13, 3, s * 15);
          g.fill();
          g.fillStyle = W.eye;
          g.beginPath();
          g.moveTo(6, s * 16.4);
          g.quadraticCurveTo(13, s * 24, 24, s * 17);
          g.quadraticCurveTo(14, s * 15.4, 6, s * 16.4);
          g.fill();
          g.fillStyle = "#fff";
          g.beginPath();
          g.ellipse(15, s * 18.4, 3.4, 1.5, s * -0.1, 0, TAU);
          g.fill();
          g.strokeStyle = W.c[0];
          g.lineWidth = 3;
          g.beginPath();
          g.moveTo(-1, s * 12.6);
          g.lineTo(29, s * 14.4);
          g.stroke();
        });
      },
      fin
    );
  });

/* ---- The Rift Tyrant: floating torso, crown and two detached gauntlets ---- */
const tyrantPart = (part) =>
  Art.get("ty" + part, () => {
    const M = ["#1b1428", "#322648", "#54426f", "#83699f", "#c3a9d8"],
      fin = { rim: "#f0c8ff", rimA: 0.55, line: "rgba(8,4,16,.85)" },
      q = seeded(77);
    if (part === "body")
      return Art.bake(
        170,
        190,
        85,
        170,
        (g) => {
          const cg = g.createLinearGradient(0, -80, 0, 4);
          cg.addColorStop(0, "#40255e");
          cg.addColorStop(1, "rgba(40,16,70,.08)");
          g.fillStyle = cg;
          g.beginPath();
          g.moveTo(-34, -84);
          g.quadraticCurveTo(-46, -40, -40, -4);
          [-26, -15, -4, 8, 20, 31].forEach((x, i) => {
            g.lineTo(x, i % 2 ? 2 : -18);
          });
          g.lineTo(42, -8);
          g.quadraticCurveTo(46, -42, 34, -84);
          g.closePath();
          g.fill();
          const lg = g.createLinearGradient(-46, 0, 46, 0);
          lg.addColorStop(0, M[4]);
          lg.addColorStop(0.35, M[2]);
          lg.addColorStop(1, M[0]);
          g.fillStyle = lg;
          g.beginPath();
          g.moveTo(-46, -128);
          g.quadraticCurveTo(0, -148, 46, -128);
          g.lineTo(28, -72);
          g.quadraticCurveTo(0, -60, -28, -72);
          g.closePath();
          g.fill();
          g.strokeStyle = "#e7b8ff";
          g.lineWidth = 2;
          g.beginPath();
          g.moveTo(-32, -122);
          g.quadraticCurveTo(0, -92, 32, -122);
          g.moveTo(-22, -82);
          g.lineTo(0, -98);
          g.lineTo(22, -82);
          g.stroke();
          const c = g.createRadialGradient(0, -106, 1, 0, -106, 16);
          c.addColorStop(0, "#fff");
          c.addColorStop(0.4, "#f09aff");
          c.addColorStop(1, "rgba(160,40,220,0)");
          g.fillStyle = c;
          g.beginPath();
          g.arc(0, -106, 16, 0, TAU);
          g.fill();
          [-1, 1].forEach((s) => {
            for (let i = 2; i >= 0; i--) {
              const pg = g.createLinearGradient(s * 30, -146, s * 74, -106);
              pg.addColorStop(0, M[s < 0 ? 4 : 3]);
              pg.addColorStop(1, M[0]);
              g.fillStyle = pg;
              g.beginPath();
              g.ellipse(s * (52 + i * 5), -130 + i * 11, 25 - i * 3, 15, s * 0.4, 0, TAU);
              g.fill();
              g.strokeStyle = "#e7b8ff";
              g.lineWidth = 1.2;
              g.stroke();
            }
            g.fillStyle = M[4];
            poly(g, [s * 58, -140, s * 82, -168, s * 72, -134]);
            g.fill();
          });
        },
        fin
      );
    if (part === "head")
      return Art.bake(
        120,
        110,
        60,
        80,
        (g) => {
          [-1, 1].forEach((s) => {
            const lg = g.createLinearGradient(0, 0, s * 40, -50);
            lg.addColorStop(0, M[1]);
            lg.addColorStop(1, "#f3d6ff");
            g.fillStyle = lg;
            g.beginPath();
            g.moveTo(s * 11, -18);
            g.bezierCurveTo(s * 42, -20, s * 50, -44, s * 32, -68);
            g.bezierCurveTo(s * 40, -46, s * 28, -32, s * 6, -30);
            g.fill();
          });
          const lg = g.createLinearGradient(-20, -34, 20, 20);
          lg.addColorStop(0, M[4]);
          lg.addColorStop(0.5, M[2]);
          lg.addColorStop(1, M[0]);
          g.fillStyle = lg;
          g.beginPath();
          g.moveTo(-19, -10);
          g.quadraticCurveTo(-19, -36, 0, -37);
          g.quadraticCurveTo(19, -36, 19, -10);
          g.lineTo(12, 12);
          g.lineTo(0, 20);
          g.lineTo(-12, 12);
          g.closePath();
          g.fill();
          g.fillStyle = "#0a0414";
          poly(g, [-15, -11, -3, -6, -4, 0, -14, -3]);
          g.fill();
          poly(g, [15, -11, 3, -6, 4, 0, 14, -3]);
          g.fill();
          poly(g, [-6, 6, 6, 6, 3, 15, -3, 15]);
          g.fill();
          g.fillStyle = "#ff9af6";
          poly(g, [-13, -8.4, -4, -5, -5, -2, -12, -4.4]);
          g.fill();
          poly(g, [13, -8.4, 4, -5, 5, -2, 12, -4.4]);
          g.fill();
          g.fillStyle = "#f3d6ff";
          [-10, 0, 10].forEach((x, i) => {
            poly(g, [x - 4, -32 - (i === 1 ? 4 : 0), x, -48 - (i === 1 ? 10 : 0), x + 4, -32 - (i === 1 ? 4 : 0)]);
            g.fill();
          });
        },
        fin
      );
    if (part === "hand")
      return Art.bake(
        90,
        90,
        45,
        45,
        (g) => {
          facet(g, q, 0, 0, 25, 23, M, 10, 1);
          for (let i = 0; i < 4; i++) {
            const x = -19 + i * 12.6;
            facet(g, q, x, 20, 7.6, 10, M, 7, 1);
            facet(g, q, x + 1, 31, 6, 7, M, 7, 1);
          }
          facet(g, q, 26, 6, 8, 12, M, 7, 1);
          g.strokeStyle = "#f09aff";
          g.lineWidth = 2.4;
          g.beginPath();
          g.moveTo(-12, -8);
          g.lineTo(0, 4);
          g.lineTo(12, -8);
          g.moveTo(0, 4);
          g.lineTo(0, 14);
          g.stroke();
        },
        fin
      );
    return Art.bake(
      260,
      260,
      130,
      130,
      (g) => {
        for (let i = 0; i < 12; i++) {
          g.save();
          g.rotate((i / 12) * TAU);
          g.translate(0, -92);
          const lg = g.createLinearGradient(0, 24, 0, -34);
          lg.addColorStop(0, "#54426f");
          lg.addColorStop(1, "#f3d6ff");
          g.fillStyle = lg;
          poly(g, [-6, 20, 0, 28, 6, 20, 4, -16, 0, -34, -4, -16]);
          g.fill();
          g.restore();
        }
        g.strokeStyle = "#e7b8ff";
        g.lineWidth = 2.4;
        g.beginPath();
        g.arc(0, 0, 76, 0, TAU);
        g.stroke();
        g.lineWidth = 1;
        g.beginPath();
        g.arc(0, 0, 68, 0, TAU);
        g.stroke();
      },
      { line: "rgba(8,4,16,.7)" }
    );
  });

/* ---- Icons: drawn at 64 units, cached as data URLs for the React UI ---- */
const ICON_BG = {
  twinfang: "#5a1f28",
  crescent: "#24507a",
  whirl: "#3c4a66",
  leap: "#7a4a1c",
  oath: "#7a1424",
  tempest: "#28386e",
  bolt: "#7a3a14",
  fireball: "#8a2c0c",
  ring: "#8a3c10",
  meteor: "#6a1c10",
  ward: "#8a5a14",
  cataclysm: "#5a0f18",
  knives: "#33265c",
  fan: "#22502c",
  step: "#3a2370",
  snare: "#2c2a52",
  vanish: "#1f2438",
  thousand: "#4a1c5c",
};
const glowDot = (g, x, y, r, c, a = 1) => {
  g.save();
  g.globalCompositeOperation = "lighter";
  g.globalAlpha = a;
  g.drawImage(Art.glow(c), x - r, y - r, r * 2, r * 2);
  g.restore();
};
const arcSlash = (g, x, y, r, a0, a1, w, c0, c1) => {
  const lg = g.createLinearGradient(x - r, y, x + r, y);
  lg.addColorStop(0, c0);
  lg.addColorStop(1, c1);
  g.fillStyle = lg;
  g.beginPath();
  g.arc(x, y, r, a0, a1);
  g.arc(x + Math.cos((a0 + a1) / 2) * w * -0.9, y + Math.sin((a0 + a1) / 2) * w * -0.9, r * 0.92, a1, a0, true);
  g.closePath();
  g.fill();
};
const L0 = LOOKS.bladeweaver[0],
  L2 = LOOKS.shadowstalker[0];
const ICONS = {
  twinfang(g) {
    glowDot(g, 32, 32, 34, "#ff5a4d", 0.5);
    drawBlade(g, 14, 50, -0.8, 50, 5, L0, 0.08);
    g.save();
    g.translate(64, 0);
    g.scale(-1, 1);
    drawBlade(g, 14, 50, -0.8, 50, 5, L0, 0.08);
    g.restore();
  },
  crescent(g) {
    glowDot(g, 36, 30, 36, "#4db8ff", 0.7);
    arcSlash(g, 22, 32, 26, -1.25, 1.25, 12, "#4db8ff", "#f0fbff");
    arcSlash(g, 10, 32, 24, -0.9, 0.9, 7, "rgba(80,160,255,.2)", "rgba(200,235,255,.7)");
  },
  whirl(g) {
    glowDot(g, 32, 32, 34, "#9ac4ff", 0.6);
    for (let i = 0; i < 3; i++) {
      g.save();
      g.translate(32, 32);
      g.rotate((i * TAU) / 3);
      arcSlash(g, 0, 0, 23, -1.3, 0.5, 9, "#6a8ac0", "#ffffff");
      g.restore();
    }
    g.fillStyle = "#fff";
    g.beginPath();
    g.arc(32, 32, 4, 0, TAU);
    g.fill();
  },
  leap(g) {
    glowDot(g, 32, 50, 34, "#ffb347", 0.8);
    g.strokeStyle = "#ffd98a";
    g.lineWidth = 3;
    g.beginPath();
    g.moveTo(10, 44);
    g.quadraticCurveTo(24, 2, 40, 34);
    g.stroke();
    g.fillStyle = "#fff3cf";
    poly(g, [32, 30, 48, 32, 42, 48]);
    g.fill();
    g.strokeStyle = "#ff9a3a";
    g.lineWidth = 2.6;
    [
      [42, 50, 54, 58],
      [42, 50, 30, 59],
      [42, 50, 58, 47],
      [42, 50, 22, 52],
    ].forEach((l) => {
      g.beginPath();
      g.moveTo(l[0], l[1]);
      g.lineTo(l[2], l[3]);
      g.stroke();
    });
  },
  oath(g) {
    glowDot(g, 32, 34, 36, "#ff2f4a", 0.8);
    g.fillStyle = "#ff3a50";
    g.beginPath();
    g.moveTo(32, 8);
    g.bezierCurveTo(36, 24, 50, 30, 48, 42);
    g.arc(32, 41, 16, 0.05, Math.PI - 0.05);
    g.bezierCurveTo(14, 30, 28, 24, 32, 8);
    g.fill();
    g.fillStyle = "rgba(255,255,255,.6)";
    g.beginPath();
    g.ellipse(26, 40, 3.4, 7, 0.3, 0, TAU);
    g.fill();
    drawBlade(g, 32, 60, -1.57, 34, 3.4, L0, 0);
  },
  tempest(g) {
    glowDot(g, 32, 32, 36, "#7f9cff", 0.8);
    for (let i = 0; i < 6; i++) {
      g.save();
      g.translate(32, 32);
      g.rotate((i / 6) * TAU);
      drawBlade(g, 9, 0, 0, 19, 3.2, { ...L0, glow: "#fff", trim: "#9fb8ff" }, 0.05);
      g.restore();
    }
    g.strokeStyle = "#cfe0ff";
    g.lineWidth = 1.6;
    g.beginPath();
    g.arc(32, 32, 8, 0, TAU);
    g.stroke();
  },
  bolt(g) {
    glowDot(g, 40, 26, 30, "#ff9a3a", 0.9);
    g.strokeStyle = "#ff7a1a";
    g.lineWidth = 7;
    g.beginPath();
    g.moveTo(10, 54);
    g.lineTo(38, 27);
    g.stroke();
    g.strokeStyle = "#ffd27a";
    g.lineWidth = 3;
    g.stroke();
    g.fillStyle = "#fff6d0";
    g.beginPath();
    g.arc(41, 24, 7, 0, TAU);
    g.fill();
  },
  fireball(g) {
    glowDot(g, 34, 34, 38, "#ff6a1a", 1);
    g.save();
    g.translate(36, 32);
    g.rotate(-2.3);
    flame(g, 0, 10, 17);
    g.restore();
    g.fillStyle = "#fff3c0";
    g.beginPath();
    g.arc(40, 28, 7, 0, TAU);
    g.fill();
  },
  ring(g) {
    glowDot(g, 32, 36, 36, "#ff7a2a", 0.7);
    g.strokeStyle = "#ff8a2a";
    g.lineWidth = 7;
    g.beginPath();
    g.ellipse(32, 40, 23, 13, 0, 0, TAU);
    g.stroke();
    g.strokeStyle = "#ffe08a";
    g.lineWidth = 2.6;
    g.stroke();
    [
      [12, 38, 6],
      [23, 30, 8],
      [41, 30, 8],
      [52, 38, 6],
      [32, 52, 8],
    ].forEach(([x, y, s]) => flame(g, x, y, s));
  },
  meteor(g) {
    glowDot(g, 24, 42, 36, "#ff5a1a", 1);
    g.fillStyle = "#ff7a2a";
    poly(g, [60, 4, 34, 48, 16, 32]);
    g.fill();
    g.fillStyle = "#ffd27a";
    poly(g, [54, 10, 31, 43, 21, 34]);
    g.fill();
    facet(g, seeded(3), 22, 43, 14, 13, PAL.basalt, 9, 1);
    g.strokeStyle = "#ffb04a";
    g.lineWidth = 2;
    g.beginPath();
    g.moveTo(14, 40);
    g.lineTo(22, 45);
    g.lineTo(28, 38);
    g.moveTo(22, 45);
    g.lineTo(20, 53);
    g.stroke();
  },
  ward(g) {
    glowDot(g, 32, 32, 36, "#ffb84a", 0.8);
    g.fillStyle = "rgba(255,190,90,.25)";
    g.strokeStyle = "#ffd98a";
    g.lineWidth = 3;
    g.beginPath();
    g.moveTo(32, 8);
    g.lineTo(52, 16);
    g.quadraticCurveTo(52, 44, 32, 57);
    g.quadraticCurveTo(12, 44, 12, 16);
    g.closePath();
    g.fill();
    g.stroke();
    flame(g, 32, 44, 10);
    g.fillStyle = "#ff9a3a";
    poly(g, [22, 34, 9, 24, 24, 26]);
    g.fill();
    poly(g, [42, 34, 55, 24, 40, 26]);
    g.fill();
  },
  cataclysm(g) {
    glowDot(g, 32, 48, 40, "#ff3a1a", 1);
    [
      [46, 6, 18],
      [26, 14, 13],
      [58, 26, 10],
    ].forEach(([x, y, l]) => {
      g.strokeStyle = "#ff8a3a";
      g.lineWidth = 5;
      g.beginPath();
      g.moveTo(x + 6, y - 6);
      g.lineTo(x - l, y + l * 1.4);
      g.stroke();
      g.fillStyle = "#fff0b0";
      g.beginPath();
      g.arc(x - l, y + l * 1.4, 5, 0, TAU);
      g.fill();
    });
    flame(g, 18, 58, 9);
    flame(g, 34, 60, 12);
    flame(g, 50, 58, 9);
  },
  knives(g) {
    glowDot(g, 36, 30, 32, "#a673ff", 0.6);
    drawBlade(g, 10, 46, -0.62, 40, 5, L2, 0.04);
    drawBlade(g, 18, 58, -0.62, 38, 5, L2, 0.04);
  },
  fan(g) {
    glowDot(g, 32, 40, 36, "#5fe06a", 0.7);
    for (let i = -2; i <= 2; i++) drawBlade(g, 32 + i * 3, 56, -1.57 + i * 0.38, 40, 4, { ...L2, glow: "#8aff7a", trim: "#5fae5a" }, 0.02);
  },
  step(g) {
    glowDot(g, 40, 32, 34, "#8a5cff", 0.9);
    g.globalAlpha = 0.35;
    g.fillStyle = "#c0a0ff";
    g.beginPath();
    g.arc(16, 20, 5, 0, TAU);
    g.fill();
    poly(g, [8, 27, 24, 27, 20, 54, 11, 54]);
    g.fill();
    g.globalAlpha = 1;
    g.fillStyle = "#efe4ff";
    g.beginPath();
    g.arc(45, 16, 6.4, 0, TAU);
    g.fill();
    poly(g, [35, 25, 55, 25, 51, 56, 39, 56]);
    g.fill();
    g.strokeStyle = "#a673ff";
    g.lineWidth = 3;
    g.beginPath();
    g.moveTo(24, 36);
    g.lineTo(34, 36);
    g.moveTo(22, 44);
    g.lineTo(32, 44);
    g.stroke();
  },
  snare(g) {
    glowDot(g, 32, 36, 36, "#7a6cff", 0.7);
    g.save();
    g.translate(32, 38);
    g.scale(1, 0.62);
    g.drawImage(Art.rune("#b8a8ff", 2), -27, -27, 54, 54);
    g.restore();
    g.fillStyle = "#d8ccff";
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * TAU,
        x = 32 + Math.cos(a) * 20,
        y = 38 + Math.sin(a) * 12;
      poly(g, [x - 3.6, y + 2, x + (32 - x) * 0.3, y - 17, x + 3.6, y + 2]);
      g.fill();
    }
  },
  vanish(g) {
    [
      [22, 40, 20],
      [42, 44, 18],
      [32, 26, 18],
    ].forEach(([x, y, r]) => {
      g.globalAlpha = 0.9;
      g.drawImage(Art.puff("#6a72a8"), x - r, y - r, r * 2, r * 2);
    });
    g.globalAlpha = 1;
    g.fillStyle = "rgba(20,18,40,.85)";
    g.beginPath();
    g.moveTo(47, 50);
    g.quadraticCurveTo(48, 14, 30, 12);
    g.quadraticCurveTo(16, 12, 17, 50);
    g.quadraticCurveTo(32, 58, 47, 50);
    g.fill();
    g.fillStyle = "#c9a8ff";
    g.beginPath();
    g.ellipse(27, 31, 3.6, 2.2, 0.25, 0, TAU);
    g.ellipse(39, 31, 3.6, 2.2, -0.25, 0, TAU);
    g.fill();
  },
  thousand(g) {
    glowDot(g, 32, 32, 38, "#d060ff", 0.8);
    [
      [8, 50, 58, 14],
      [6, 22, 58, 46],
      [20, 60, 44, 4],
      [4, 36, 60, 28],
    ].forEach(([a, b, c, d], i) => {
      const lg = g.createLinearGradient(a, b, c, d);
      lg.addColorStop(0, "rgba(200,120,255,0)");
      lg.addColorStop(0.5, "#fff");
      lg.addColorStop(1, "rgba(200,120,255,0)");
      g.strokeStyle = lg;
      g.lineWidth = 4.4 - i * 0.6;
      g.beginPath();
      g.moveTo(a, b);
      g.lineTo(c, d);
      g.stroke();
    });
  },
  /* gear */
  w_bladeweaver(g, L) {
    drawBlade(g, 14, 52, -0.8, 52, 6, L, 0.06);
    drawBlade(g, 25, 57, -0.95, 40, 4.6, L, 0.06);
  },
  w_pyromancer(g, L) {
    g.strokeStyle = "#7a5438";
    g.lineWidth = 5;
    g.beginPath();
    g.moveTo(12, 56);
    g.lineTo(42, 22);
    g.stroke();
    g.strokeStyle = "#b08258";
    g.lineWidth = 1.6;
    g.beginPath();
    g.moveTo(11, 55);
    g.lineTo(41, 21);
    g.stroke();
    g.strokeStyle = L.trim;
    g.lineWidth = 3.4;
    g.beginPath();
    g.arc(47, 16, 10, 0.9, 4.0);
    g.stroke();
    glowDot(g, 48, 15, 17, L.glow, 0.9);
    g.fillStyle = "#fff8e0";
    g.beginPath();
    g.arc(48, 15, 5, 0, TAU);
    g.fill();
  },
  w_shadowstalker(g, L) {
    drawBlade(g, 12, 44, -0.65, 38, 6, L, 0.05);
    drawBlade(g, 24, 56, -0.65, 38, 6, L, 0.05);
  },
  armor(g, L) {
    const lg = g.createLinearGradient(12, 8, 52, 56);
    lg.addColorStop(0, "#c8cddb");
    lg.addColorStop(0.5, "#7c8398");
    lg.addColorStop(1, "#343a4c");
    g.fillStyle = lg;
    g.beginPath();
    g.moveTo(20, 10);
    g.quadraticCurveTo(32, 20, 44, 10);
    g.lineTo(57, 18);
    g.lineTo(52, 32);
    g.lineTo(47, 29);
    g.lineTo(46, 54);
    g.quadraticCurveTo(32, 60, 18, 54);
    g.lineTo(17, 29);
    g.lineTo(12, 32);
    g.lineTo(7, 18);
    g.closePath();
    g.fill();
    g.strokeStyle = L.trim;
    g.lineWidth = 2.2;
    g.beginPath();
    g.moveTo(20, 11);
    g.quadraticCurveTo(32, 32, 44, 11);
    g.moveTo(18, 42);
    g.quadraticCurveTo(32, 48, 46, 42);
    g.stroke();
    g.fillStyle = L.glow;
    g.beginPath();
    g.arc(32, 30, 3.6, 0, TAU);
    g.fill();
  },
  helm(g, L) {
    const lg = g.createLinearGradient(14, 8, 50, 56);
    lg.addColorStop(0, "#d2d6e2");
    lg.addColorStop(0.5, "#838a9e");
    lg.addColorStop(1, "#363c4e");
    g.fillStyle = lg;
    g.beginPath();
    g.moveTo(12, 44);
    g.quadraticCurveTo(10, 9, 33, 9);
    g.quadraticCurveTo(55, 10, 53, 38);
    g.lineTo(46, 56);
    g.lineTo(22, 55);
    g.closePath();
    g.fill();
    g.fillStyle = "#0c0e18";
    poly(g, [26, 30, 52, 27, 52, 34, 42, 36, 41, 52, 35, 52, 34, 36, 26, 36]);
    g.fill();
    g.fillStyle = L.glow;
    g.fillRect(31, 31, 5, 3);
    g.fillRect(43, 30, 5, 3);
    g.strokeStyle = L.trim;
    g.lineWidth = 2.4;
    g.beginPath();
    g.moveTo(33, 9);
    g.lineTo(37, 28);
    g.moveTo(12, 42);
    g.lineTo(26, 40);
    g.stroke();
  },
  boots(g, L) {
    [
      [0, 0, 0.82],
      [12, 5, 1],
    ].forEach(([x, y, k], i) => {
      const lg = g.createLinearGradient(x + 10, 8, x + 44, 52);
      lg.addColorStop(0, i ? "#b8856034".slice(0, 7) : "#6b4a34");
      lg.addColorStop(1, "#3a2418");
      g.fillStyle = lg;
      g.beginPath();
      g.moveTo(x + 10, y + 8);
      g.lineTo(x + 27, y + 8);
      g.lineTo(x + 26, y + 34);
      g.quadraticCurveTo(x + 44, y + 38, x + 45, y + 50);
      g.lineTo(x + 9, y + 50);
      g.closePath();
      g.fill();
      g.fillStyle = "#231610";
      g.fillRect(x + 8, y + 48, 38, 4);
      g.strokeStyle = L.trim;
      g.lineWidth = 2.4;
      g.beginPath();
      g.moveTo(x + 10, y + 13);
      g.lineTo(x + 27, y + 13);
      g.moveTo(x + 11, y + 30);
      g.lineTo(x + 26, y + 27);
      g.stroke();
    });
  },
  ring_(g, L) {
    g.strokeStyle = "#8a6428";
    g.lineWidth = 8;
    g.beginPath();
    g.ellipse(32, 40, 16, 15, 0, 0, TAU);
    g.stroke();
    g.strokeStyle = L.trim;
    g.lineWidth = 5;
    g.stroke();
    g.strokeStyle = "#fff0c0";
    g.lineWidth = 1.4;
    g.beginPath();
    g.arc(32, 40, 17, 2.6, 4.2);
    g.stroke();
    glowDot(g, 32, 18, 20, L.glow, 0.8);
    g.fillStyle = L.glow;
    poly(g, [32, 6, 42, 15, 32, 28, 22, 15]);
    g.fill();
    g.fillStyle = "rgba(255,255,255,.6)";
    poly(g, [32, 6, 22, 15, 31, 15]);
    g.fill();
  },
  relic(g, L) {
    glowDot(g, 32, 32, 34, L.glow, 0.8);
    g.strokeStyle = L.trim;
    g.lineWidth = 3.4;
    g.beginPath();
    g.arc(32, 30, 18, 0, TAU);
    g.stroke();
    g.beginPath();
    g.moveTo(20, 54);
    g.lineTo(44, 54);
    g.moveTo(26, 46);
    g.lineTo(24, 54);
    g.moveTo(38, 46);
    g.lineTo(40, 54);
    g.stroke();
    crystalShape(g, 32, 43, 0, 29, 7, [mixHex(L.glow, "#000000", 0.5), L.glow, "#ffffff"]);
  },
  /* consumables and materials */
  hp(g) {
    vial(g, "#ff3a4a", "#8a0f1c");
  },
  en(g) {
    vial(g, "#3aa8ff", "#0f3a8a");
  },
  ore(g) {
    facet(g, seeded(8), 30, 38, 23, 21, ["#2c3140", "#444c62", "#66708a", "#8f9ab4", "#c4d0e4"], 10, 0.9);
    facet(g, seeded(9), 47, 46, 12, 11, ["#2c3140", "#444c62", "#66708a", "#8f9ab4"], 8, 0.9);
    g.strokeStyle = "#7fd0ff";
    g.lineWidth = 2;
    g.beginPath();
    g.moveTo(16, 34);
    g.lineTo(26, 40);
    g.lineTo(34, 30);
    g.stroke();
  },
  herb(g) {
    glowDot(g, 32, 24, 26, "#c8a0ff", 0.7);
    g.strokeStyle = "#4b8a4a";
    g.lineWidth = 3;
    g.beginPath();
    g.moveTo(32, 60);
    g.quadraticCurveTo(29, 44, 32, 30);
    g.stroke();
    g.fillStyle = "#5fae5a";
    [
      [-1, 48],
      [1, 42],
    ].forEach(([s, y]) => {
      g.beginPath();
      g.ellipse(32 + s * 9, y, 9, 4, s * -0.5, 0, TAU);
      g.fill();
    });
    for (let i = 0; i < 6; i++) {
      g.save();
      g.translate(32, 24);
      g.rotate((i / 6) * TAU);
      g.fillStyle = i % 2 ? "#e6d4ff" : "#b995f0";
      g.beginPath();
      g.ellipse(0, -10, 5, 10, 0, 0, TAU);
      g.fill();
      g.restore();
    }
    g.fillStyle = "#fff3a8";
    g.beginPath();
    g.arc(32, 24, 4.4, 0, TAU);
    g.fill();
  },
  essence(g) {
    glowDot(g, 32, 32, 34, "#56e0d0", 0.9);
    g.fillStyle = "#2f9c98";
    poly(g, [32, 6, 50, 32, 32, 58, 14, 32]);
    g.fill();
    g.fillStyle = "#7ff5e4";
    poly(g, [32, 6, 32, 32, 14, 32]);
    g.fill();
    g.fillStyle = "#d6fff8";
    poly(g, [32, 14, 32, 30, 22, 30]);
    g.fill();
  },
  gold(g) {
    [
      [24, 42],
      [40, 44],
      [32, 32],
    ].forEach(([x, y]) => {
      g.fillStyle = "#8a5f1c";
      g.beginPath();
      g.ellipse(x, y + 4, 14, 9, 0, 0, TAU);
      g.fill();
      g.fillStyle = "#ffcf5a";
      g.beginPath();
      g.ellipse(x, y, 14, 9, 0, 0, TAU);
      g.fill();
      g.strokeStyle = "#fff0b0";
      g.lineWidth = 1.6;
      g.beginPath();
      g.ellipse(x, y, 9.4, 5.6, 0, 0, TAU);
      g.stroke();
    });
  },
  dash(g) {
    glowDot(g, 40, 32, 30, "#bcd4ff", 0.5);
    g.strokeStyle = "#e8f0ff";
    g.lineWidth = 4.4;
    [
      [10, 22, 34],
      [6, 33, 30],
      [14, 44, 32],
    ].forEach(([a, y, b]) => {
      g.beginPath();
      g.moveTo(a, y);
      g.lineTo(b, y);
      g.stroke();
    });
    g.fillStyle = "#fff";
    poly(g, [36, 14, 58, 33, 36, 52, 42, 33]);
    g.fill();
  },
};
function vial(g, c, d) {
  glowDot(g, 32, 38, 28, c, 0.6);
  g.fillStyle = "rgba(220,235,255,.25)";
  g.strokeStyle = "#dfe8f6";
  g.lineWidth = 2;
  g.beginPath();
  g.moveTo(26, 14);
  g.lineTo(26, 25);
  g.quadraticCurveTo(12, 32, 13, 44);
  g.quadraticCurveTo(15, 58, 32, 58);
  g.quadraticCurveTo(49, 58, 51, 44);
  g.quadraticCurveTo(52, 32, 38, 25);
  g.lineTo(38, 14);
  g.closePath();
  g.fill();
  const lg = g.createLinearGradient(0, 32, 0, 58);
  lg.addColorStop(0, c);
  lg.addColorStop(1, d);
  g.save();
  g.clip();
  g.fillStyle = lg;
  g.fillRect(8, 34, 48, 26);
  g.fillStyle = "rgba(255,255,255,.35)";
  g.beginPath();
  g.ellipse(32, 34, 20, 3, 0, 0, TAU);
  g.fill();
  g.restore();
  g.stroke();
  g.fillStyle = "#8a6242";
  rr(g, 24.5, 6, 15, 9, 2);
  g.fill();
  g.fillStyle = "rgba(255,255,255,.75)";
  g.beginPath();
  g.ellipse(21, 43, 2.4, 7, 0.2, 0, TAU);
  g.fill();
}
const iconCanvas = (key, look) =>
  Art.get("ic" + key + (look || ""), () => {
    const n = 96,
      c = mkCanvas(n, n),
      g = c.getContext("2d");
    g.scale(1.5, 1.5);
    g.lineJoin = "round";
    g.lineCap = "round";
    if (ICON_BG[key]) {
      const r = g.createRadialGradient(32, 28, 4, 32, 34, 46);
      r.addColorStop(0, mixHex(ICON_BG[key], "#ffffff", 0.16));
      r.addColorStop(0.6, ICON_BG[key]);
      r.addColorStop(1, mixHex(ICON_BG[key], "#000000", 0.7));
      g.fillStyle = r;
      g.fillRect(0, 0, 64, 64);
    }
    const L = look ? { ...L0, glow: look, trim: mixHex(look, "#ffe9b8", 0.55) } : L0;
    ICONS[key](g, L);
    return c;
  });
const iconUrls = {};
const iconUrl = (key, look) => {
  const k = key + (look || "");
  return iconUrls[k] || (iconUrls[k] = iconCanvas(key, look).toDataURL());
};
const itemIconKey = (it) => (it.slot === "weapon" ? "w_" + it.cls : it.slot === "ring" ? "ring_" : it.slot);
const itemIcon = (it) => iconUrl(itemIconKey(it), RARITY[it.rar].color);

/* ============================ 7. WORLD =====================================
   Terrain is an analytic signed-distance field: solid(x, y) > 0 is walkable.
   The same field drives collision, the painted cliffs and the minimap, so what
   you see is always what you bump into.
   ========================================================================== */
const HUB_R = 620,
  WORLD_R = 4500,
  CLIFF = 84;
const PHASE = { woods: 0.4, ash: 2.1, cavern: 4.4 };
const zoneAng = (z, r) => ZONES[z].ang + 0.15 * Math.sin(r * 0.00165 + PHASE[z]) + 0.05 * Math.sin(r * 0.0046 + PHASE[z] * 2);
const onRoad = (z, r, off = 0) => {
  const a = zoneAng(z, r) + off / r;
  return { x: Math.cos(a) * r, y: Math.sin(a) * r };
};
const segDist = (x, y, a, b) => {
  const dx = b[0] - a[0],
    dy = b[1] - a[1],
    l = dx * dx + dy * dy,
    t = l ? clamp(((x - a[0]) * dx + (y - a[1]) * dy) / l, 0, 1) : 0;
  return hyp(x - a[0] - dx * t, y - a[1] - dy * t);
};
const TINT = {
  woods: {
    g: [
      [34, 54, 44],
      [52, 80, 54],
      [84, 108, 62],
    ],
    d: [112, 90, 66],
    amb: [1, 1, 1],
    fog: "#8fd0c0",
    mote: "#9dffd0",
  },
  ash: {
    g: [
      [50, 40, 42],
      [82, 66, 62],
      [122, 104, 94],
    ],
    d: [134, 106, 88],
    amb: [1, 0.8, 0.72],
    fog: "#ff9a62",
    mote: "#ff9a3a",
  },
  cavern: {
    g: [
      [36, 32, 74],
      [56, 50, 108],
      [88, 78, 150],
    ],
    d: [138, 126, 186],
    amb: [0.62, 0.58, 0.95],
    fog: "#8a7bff",
    mote: "#9fe8ff",
  },
  hub: {
    g: [
      [56, 78, 52],
      [78, 102, 62],
      [104, 124, 72],
    ],
    d: [140, 122, 98],
    amb: [1, 0.97, 0.92],
    fog: "#ffcf8a",
    mote: "#ffd98a",
  },
  rift: {
    g: [
      [40, 32, 58],
      [64, 50, 90],
      [96, 78, 130],
    ],
    d: [130, 108, 168],
    amb: [0.74, 0.62, 0.98],
    fog: "#c07bff",
    mote: "#f0a8ff",
  },
};

class World {
  constructor(kind, seed, res) {
    this.kind = kind;
    this.seed = seed || 1337;
    this.res = res || 1;
    this.id = kind + this.seed;
    this.chunks = new Map();
    this.ground = new Map();
    this.cells = new Map();
    this.w = { hub: 0, woods: 0, ash: 0, cavern: 0, rift: 0 };
    this.feats = [];
    this.rooms = [];
    this.links = [];
    if (kind === "reach") this.layoutReach();
    else this.layoutRift();
  }
  /* ---- layout ---- */
  layoutReach() {
    this.boss = {};
    this.way = { hub: { x: 0, y: 150 } };
    for (const z of ZONE_KEYS) {
      this.boss[z] = onRoad(z, 3850);
      this.way[z] = onRoad(z, 1250, 95);
    }
    const q = seeded(this.seed + 5);
    let guard = 0;
    while (this.feats.length < 34 && guard++ < 600) {
      const z = ZONE_KEYS[this.feats.length % 3],
        r = 1000 + q() * 3300,
        a = ZONES[z].ang + (q() - 0.5) * 1.75,
        x = Math.cos(a) * r,
        y = Math.sin(a) * r;
      if (this.roadDist(x, y) < 330 || hyp(x - this.boss[z].x, y - this.boss[z].y) < 760 || hyp(x - this.way[z].x, y - this.way[z].y) < 420)
        continue;
      const kindOf = z === "woods" ? (q() < 0.62 ? "pond" : "chasm") : z === "ash" ? (q() < 0.7 ? "lava" : "chasm") : "chasm";
      const pts = [];
      let px = x,
        py = y,
        d = q() * TAU;
      const n = kindOf === "pond" ? 3 : 4 + Math.floor(q() * 3),
        stepL = kindOf === "pond" ? 60 : 95;
      for (let i = 0; i < n; i++) {
        pts.push([px, py]);
        d += (q() - 0.5) * 1.2;
        px += Math.cos(d) * stepL;
        py += Math.sin(d) * stepL;
      }
      if (pts.some((p) => this.roadDist(p[0], p[1]) < 170)) continue;
      const w = kindOf === "pond" ? 62 + q() * 44 : 44 + q() * 34;
      if (this.feats.some((f) => hyp(f.cx - x, f.cy - y) < 560)) continue;
      const cx = pts.reduce((s, p) => s + p[0], 0) / n,
        cy = pts.reduce((s, p) => s + p[1], 0) / n,
        rad = Math.max(...pts.map((p) => hyp(p[0] - cx, p[1] - cy))) + w + 30;
      this.feats.push({ kind: kindOf, pts, w, cx, cy, rad });
    }
    this.fixed = [];
    const F = (b, x, y, o) => this.fixed.push({ b, x, y, ...o });
    F("shrine", 0, 0);
    F("forge", -400, -128);
    F("anvil", -300, -72);
    F("shop", 418, -140);
    F("board", 190, -322);
    F("portal", 40, 452);
    F("house", -270, -400);
    F("house", 470, -420, { flip: 1 });
    F("house", -560, 60);
    const P = (t, x, y, v = 0, flip) => this.fixed.push({ t, v, x, y, flip });
    for (let i = 0; i < 9; i++) {
      const a = (i / 9) * TAU + 0.12,
        x = Math.cos(a) * 322,
        y = Math.sin(a) * 322;
      if (this.roadDist(x, y) > 44 && hyp(x - 190, y + 322) > 70) P("lantern", x, y, 0, x < 0);
    }
    P("brazier", -70, 452);
    P("brazier", 150, 452);
    P("pillar", -118, 520, 1);
    P("pillar", 198, 518, 0);
    P("crate", -500, -60, 0);
    P("crate", -470, -20, 1);
    P("crate", 322, -92, 1);
    P("crate", 520, -92, 0);
    P("banner", -120, -300, 0);
    P("banner", 90, -340, 1);
    P("banner", -330, 120, 2);
    P("banner", 330, 60, 0);
    for (let i = 0; i < 26; i++) {
      const a = (i / 26) * TAU,
        r = 612,
        x = Math.cos(a) * r,
        y = Math.sin(a) * r;
      if (this.roadDist(x, y) > 96 && y < 500) P("pillar", x, y, hash2(i, 3, 9) < 0.55 ? 1 : 0);
    }
    for (const z of ZONE_KEYS) {
      for (const s of [-1, 1])
        for (const r of [690, 980]) {
          const p = onRoad(z, r, s * 74);
          P(z === "ash" ? "brazier" : "lantern", p.x, p.y, 0, s > 0);
        }
      const b = this.boss[z];
      for (let i = 0; i < 9; i++) {
        const a = (i / 9) * TAU + 0.3;
        P(
          i % 3 === 0 ? "brazier" : z === "woods" ? "monolith" : z === "ash" ? "spire" : "crystal",
          b.x + Math.cos(a) * 400,
          b.y + Math.sin(a) * 400,
          i % 2
        );
      }
      const w = this.way[z];
      P("monolith", w.x + 46, w.y - 20, 0);
      P("lantern", w.x - 50, w.y + 8, 0);
    }
    this.npcs = [
      { id: "smith", look: "smith", name: "Brannoc", role: "Blacksmith", x: -346, y: -56 },
      { id: "merchant", look: "merchant", name: "Sefa", role: "Merchant", x: 418, y: -104 },
      { id: "board", x: 190, y: -290, name: "Quest Board", role: "Bounties", obj: true, look: "keeper", kx: 244, ky: -286 },
      { id: "portal", x: 40, y: 490, name: "Mythic Rift", role: "Portal", obj: true },
    ];
    this.spawn = { x: 0, y: 120 };
  }
  layoutRift() {
    const q = seeded(this.seed);
    let x = 0,
      y = 0,
      a = -Math.PI / 2 + (q() - 0.5) * 0.7;
    const N = 6;
    this.theme = pick(ZONE_KEYS, q);
    for (let i = 0; i <= N; i++) {
      const last = i === N,
        r = last ? 430 : i === 0 ? 210 : 270 + q() * 80;
      if (i > 0) {
        const p = this.rooms[i - 1],
          d = p.r + r + 170 + q() * 90;
        a = clamp(a + (q() - 0.5) * 1.5, -Math.PI * 0.95, -0.05 * Math.PI);
        x = p.x + Math.cos(a) * d;
        y = p.y + Math.sin(a) * d;
        this.links.push({ a: [p.x, p.y], b: [x, y], w: 58 });
      }
      this.rooms.push({ x, y, r, i, boss: last, ph: q() * TAU });
    }
    this.fixed = [];
    for (const R0 of this.rooms) {
      const n = R0.boss ? 10 : 6;
      for (let i = 0; i < n; i++) {
        const an = (i / n) * TAU + R0.ph;
        const px = R0.x + Math.cos(an) * (R0.r - 46),
          py = R0.y + Math.sin(an) * (R0.r - 46);
        if (this.links.some((l) => segDist(px, py, l.a, l.b) < 105)) continue;
        const t =
          i % 2
            ? "brazier"
            : pick(
                this.theme === "woods"
                  ? ["monolith", "pillar", "shroom"]
                  : this.theme === "ash"
                    ? ["spire", "obsidian", "pillar"]
                    : ["crystal", "pillar", "crystal"],
                q
              );
        this.fixed.push({ t, v: Math.floor(q() * PROP[t].n), x: px, y: py });
      }
    }
    this.npcs = [];
    this.spawn = { x: this.rooms[0].x, y: this.rooms[0].y + 40 };
    this.gate = 1;
    const l = this.links[N - 1],
      bz = this.rooms[N],
      dx = l.b[0] - l.a[0],
      dy = l.b[1] - l.a[1],
      len = hyp(dx, dy);
    this.gatePos = { x: bz.x - (dx / len) * (bz.r + 46), y: bz.y - (dy / len) * (bz.r + 46), a: Math.atan2(dy, dx) };
    this.bounds = this.rooms.reduce(
      (b, R0) => ({
        x0: Math.min(b.x0, R0.x - R0.r),
        x1: Math.max(b.x1, R0.x + R0.r),
        y0: Math.min(b.y0, R0.y - R0.r),
        y1: Math.max(b.y1, R0.y + R0.r),
      }),
      { x0: 1e9, x1: -1e9, y0: 1e9, y1: -1e9 }
    );
  }
  /* ---- fields ---- */
  roadDist(x, y) {
    const r = hyp(x, y);
    if (r < 60) return r;
    let m = 1e9;
    const a = Math.atan2(y, x);
    for (const z of ZONE_KEYS) m = Math.min(m, Math.abs(angDiff(a, zoneAng(z, r))) * r);
    return r > 3950 ? Math.max(m, r - 3950) : m;
  }
  featDist(f, x, y) {
    let m = 1e9;
    const p = f.pts;
    for (let i = 1; i < p.length; i++) m = Math.min(m, segDist(x, y, p[i - 1], p[i]));
    return m - f.w + Math.sin(x * 0.031 + y * 0.017) * 8 + Math.sin(y * 0.043 - x * 0.02) * 7;
  }
  /* > 0 where there is ground at all (chasms and the world edge are < 0) */
  land(x, y) {
    if (this.kind === "rift") {
      let m = -1e9;
      for (const r of this.rooms) {
        const dx = x - r.x,
          dy = y - r.y,
          a = Math.atan2(dy, dx);
        m = Math.max(m, r.r + Math.sin(a * 5 + r.ph) * 13 + Math.sin(a * 9 + r.ph * 2) * 7 - hyp(dx, dy));
      }
      for (const l of this.links) m = Math.max(m, l.w - segDist(x, y, l.a, l.b) + Math.sin(x * 0.05 + y * 0.04) * 5);
      return m;
    }
    const a = Math.atan2(y, x);
    let m = WORLD_R + 170 * Math.sin(3 * a + 1) + 110 * Math.sin(7 * a + 2) + 46 * Math.sin(17 * a) - hyp(x, y);
    for (const f of this.feats)
      if (f.kind === "chasm" && Math.abs(x - f.cx) < f.rad + 200 && Math.abs(y - f.cy) < f.rad + 200)
        m = Math.min(m, this.featDist(f, x, y));
    return m;
  }
  liquid(x, y) {
    let m = 1e9;
    if (this.kind === "rift") return m;
    for (const f of this.feats)
      if (f.kind !== "chasm" && Math.abs(x - f.cx) < f.rad + 160 && Math.abs(y - f.cy) < f.rad + 160)
        m = Math.min(m, this.featDist(f, x, y));
    return m;
  }
  solid(x, y) {
    let s = Math.min(this.land(x, y), this.liquid(x, y));
    if (this.kind === "rift" && this.gate) {
      const g = this.gatePos,
        dx = x - g.x,
        dy = y - g.y,
        u = dx * Math.cos(g.a) + dy * Math.sin(g.a);
      if (Math.abs(u) < 60 && hyp(dx, dy) < 140) s = Math.min(s, -(u + 8));
    }
    return s;
  }
  biome(x, y, out = this.w) {
    out.hub = out.woods = out.ash = out.cavern = out.rift = 0;
    if (this.kind === "rift") {
      out.rift = 1;
      return out;
    }
    const r = hyp(x, y),
      a = Math.atan2(y, x),
      n = vnoise(x * 0.006, y * 0.006, 21) - 0.5;
    out.hub = 1 - smooth(HUB_R - 40, HUB_R + 170, r + n * 150);
    let i1 = null,
      d1 = 9,
      i2 = null,
      dd = 9;
    for (const z of ZONE_KEYS) {
      const d = Math.abs(angDiff(a, ZONES[z].ang));
      if (d < d1) {
        i2 = i1;
        dd = d1;
        i1 = z;
        d1 = d;
      } else if (d < dd) {
        i2 = z;
        dd = d;
      }
    }
    const t = smooth(-150, 150, (dd - d1) * r * 0.5 + n * 190),
      k = 1 - out.hub,
      w1 = 0.5 + t * 0.5 - (1 - t) * 0;
    const mixT = clamp((dd - d1) * r * 0.5 + n * 160, -140, 140) / 280 + 0.5;
    out[i1] += k * (mixT > 0.999 ? 1 : mixT < 0 ? 0 : mixT);
    out[i2] += k * (1 - (mixT > 0.999 ? 1 : mixT < 0 ? 0 : mixT));
    return out;
  }
  zoneAt(x, y) {
    if (this.kind === "rift") return "rift";
    if (hyp(x, y) < HUB_R + 20) return "hub";
    const a = Math.atan2(y, x);
    let b = null,
      m = 9;
    for (const z of ZONE_KEYS) {
      const d = Math.abs(angDiff(a, ZONES[z].ang));
      if (d < m) {
        m = d;
        b = z;
      }
    }
    return b;
  }
  levelAt(x, y, pl) {
    const z = ZONES[this.zoneAt(x, y)],
      t = clamp((hyp(x, y) - HUB_R) / 3300, 0, 1),
      base = lerp(z.min, z.max - 1, t);
    return clamp(Math.round(Math.max(base, pl + irnd(-1, 1))), 1, z.max);
  }

  /* ---- chunk contents (props, camps, nodes) ---- */
  addCollider(c) {
    const g = 128,
      m = c.r + 40;
    for (let i = Math.floor((c.x - m) / g); i <= Math.floor((c.x + m) / g); i++)
      for (let j = Math.floor((c.y - m) / g); j <= Math.floor((c.y + m) / g); j++) {
        const k = i * 4099 + j;
        let a = this.cells.get(k);
        if (!a) this.cells.set(k, (a = []));
        a.push(c);
      }
  }
  collidersAt(x, y) {
    return this.cells.get(Math.floor(x / 128) * 4099 + Math.floor(y / 128));
  }
  chunk(cx, cy) {
    const key = cx * 8191 + cy;
    let c = this.chunks.get(key);
    if (c) return c;
    const X = cx * CHUNK,
      Y = cy * CHUNK,
      q = seeded(seedOf(cx, cy, this.seed));
    c = { cx, cy, props: [], camp: null, nodes: [], glows: [] };
    this.chunks.set(key, c);
    const inC = (o) => o.x >= X && o.x < X + CHUNK && o.y >= Y && o.y < Y + CHUNK;
    const add = (o) => {
      const isB = !!o.b,
        def = isB ? BUILD[o.b] : PROP[o.t];
      const p = { ...o, r: def.r, ph: q() * TAU, tall: isB || def.tall, sh: isB ? 0 : def.sh, s: isB ? 1 : o.s || 1 };
      c.props.push(p);
      if (def.r) {
        if (o.b === "forge" || o.b === "house" || o.b === "shop") {
          const w = o.b === "shop" ? 60 : 66;
          for (const k of [-1, 0, 1]) this.addCollider({ x: o.x + k * w * 0.75, y: o.y - 16, r: o.b === "shop" ? 26 : 34 });
        } else this.addCollider({ x: o.x, y: o.y - (isB ? 2 : 0), r: def.r * p.s });
      }
      return p;
    };
    for (const f of this.fixed) if (inC(f)) add(f);
    if (this.kind === "rift") return c;
    const mid = { x: X + CHUNK / 2, y: Y + CHUNK / 2 },
      r0 = hyp(mid.x, mid.y);
    if (r0 > WORLD_R + 700) return c;
    /* enemy camp */
    if (r0 > HUB_R + 330 && q() < 0.86)
      for (let i = 0; i < 8; i++) {
        const x = X + 70 + q() * (CHUNK - 140),
          y = Y + 70 + q() * (CHUNK - 140),
          z = this.zoneAt(x, y);
        if (
          hyp(x, y) < HUB_R + 330 ||
          this.solid(x, y) < 90 ||
          hyp(x - this.boss[z].x, y - this.boss[z].y) < 620 ||
          hyp(x - this.way[z].x, y - this.way[z].y) < 260
        )
          continue;
        c.camp = { x, y, z, n: 3 + Math.floor(q() * 3), mobs: null, until: 0, seed: Math.floor(q() * 1e6) };
        break;
      }
    /* resource nodes */
    if (r0 > HUB_R + 200)
      for (let i = 0; i < 2; i++) {
        if (q() > 0.62) continue;
        const x = X + q() * CHUNK,
          y = Y + q() * CHUNK;
        if (this.solid(x, y) < 40 || this.roadDist(x, y) < 70) continue;
        c.nodes.push({
          x,
          y,
          kind: (this.zoneAt(x, y) === "woods" ? q() < 0.68 : q() < 0.36) ? "herb" : "ore",
          ready: 0,
          id: key + ":" + i,
        });
      }
    /* scenery */
    const put = [],
      W = {};
    const free = (x, y, d) =>
      put.every((p) => d2(p[0], p[1], x, y) > (d + p[2]) * (d + p[2])) &&
      c.nodes.every((n) => d2(n.x, n.y, x, y) > 2500) &&
      (!c.camp || d2(c.camp.x, c.camp.y, x, y) > 9000);
    for (let i = 0; i < 40; i++) {
      const x = X + q() * CHUNK,
        y = Y + q() * CHUNK,
        rr0 = hyp(x, y);
      if (rr0 < HUB_R + 45 || (Math.abs(x - 40) < 250 && y > 0 && y < 1010)) continue;
      const rd = this.roadDist(x, y),
        s = this.solid(x, y);
      if (s < 34 || rd < 62) continue;
      const z = this.zoneAt(x, y);
      this.biome(x, y, W);
      if (hyp(x - this.boss[z].x, y - this.boss[z].y) < 470 || hyp(x - this.way[z].x, y - this.way[z].y) < 90) continue;
      const bz = q() < W.woods + W.hub ? "woods" : q() < W.ash / (W.ash + W.cavern + 1e-6) ? "ash" : "cavern",
        dens = fbm(x * 0.0022, y * 0.0022, 61, 2),
        u = q();
      let t;
      if (bz === "woods")
        t =
          u < 0.36 * (0.4 + dens) + 0.1
            ? "oak"
            : u < 0.56
              ? "pine"
              : u < 0.68
                ? "bush"
                : u < 0.76
                  ? "rock"
                  : u < 0.86
                    ? "shroom"
                    : u < 0.9
                      ? "deadtree"
                      : u < 0.94
                        ? "log"
                        : u < 0.965
                          ? "monolith"
                          : "bush";
      else if (bz === "ash") t = u < 0.3 ? "charred" : u < 0.56 ? "spire" : u < 0.74 ? "lavarock" : u < 0.93 ? "obsidian" : "ribs";
      else t = u < 0.36 ? "crystal" : u < 0.58 ? "stalag" : u < 0.76 ? "bigshroom" : u < 0.88 ? "geode" : "crystal";
      const rad = PROP[t].tall ? (t === "oak" ? 76 : 58) : 30;
      if (!free(x, y, rad)) continue;
      if (put.length > 9 + dens * 7) break;
      put.push([x, y, rad]);
      add({ t, v: Math.floor(q() * PROP[t].n), x, y, s: 0.85 + q() * 0.4, flip: q() < 0.5 });
    }
    return c;
  }
  /* Runtime glow spots along lava and ponds. */
  liquidGlows() {
    if (this.lg) return this.lg;
    this.lg = [];
    for (const f of this.feats) {
      if (f.kind === "chasm") continue;
      for (let i = 1; i < f.pts.length; i++)
        for (let k = 0; k < 2; k++)
          this.lg.push({
            x: lerp(f.pts[i - 1][0], f.pts[i][0], k / 2),
            y: lerp(f.pts[i - 1][1], f.pts[i][1], k / 2),
            r: f.w * 1.7,
            col: f.kind === "lava" ? "#ff6a1f" : "#3f9cb8",
            lava: f.kind === "lava",
            ph: i * 1.7 + k,
          });
    }
    return this.lg;
  }

  /* ---- ground painting ---- */
  hasGround(cx, cy) {
    return this.ground.has(cx * 8191 + cy);
  }
  groundFor(cx, cy) {
    const key = cx * 8191 + cy;
    let g = this.ground.get(key);
    if (g !== undefined) {
      this.ground.delete(key);
      this.ground.set(key, g);
      return g;
    }
    g = this.paint(cx, cy);
    this.ground.set(key, g);
    const cap = Math.max(this.cap || 0, this.res > 1.2 ? 34 : 26);
    while (this.ground.size > cap) this.ground.delete(this.ground.keys().next().value);
    return g;
  }
  /* Marching squares over a field: fills region where f > 0. */
  trace(g, f, x0, y0, x1, y1, st) {
    const nx = Math.ceil((x1 - x0) / st),
      ny = Math.ceil((y1 - y0) / st),
      v = new Float32Array((nx + 1) * (ny + 1));
    let any = false,
      all = true;
    for (let j = 0; j <= ny; j++)
      for (let i = 0; i <= nx; i++) {
        const s = f(x0 + i * st, y0 + j * st);
        v[j * (nx + 1) + i] = s;
        if (s > 0) any = true;
        else all = false;
      }
    if (!any) return "none";
    if (all) return "all";
    g.beginPath();
    for (let j = 0; j < ny; j++) {
      let run = -1;
      for (let i = 0; i <= nx; i++) {
        const a = i < nx ? v[j * (nx + 1) + i] : -1,
          b = i < nx ? v[j * (nx + 1) + i + 1] : -1,
          c = i < nx ? v[(j + 1) * (nx + 1) + i + 1] : -1,
          d = i < nx ? v[(j + 1) * (nx + 1) + i] : -1,
          X = x0 + i * st,
          Y = y0 + j * st;
        const full = i < nx && a > 0 && b > 0 && c > 0 && d > 0;
        if (full) {
          if (run < 0) run = i;
          continue;
        }
        if (run >= 0) {
          g.rect(x0 + run * st - 0.4, Y - 0.4, (i - run) * st + 0.8, st + 0.8);
          run = -1;
        }
        if (i >= nx || (a <= 0 && b <= 0 && c <= 0 && d <= 0)) continue;
        const P = [];
        const E = (p, q2, ax, ay, bx, by) => {
          if (p > 0) P.push(ax, ay);
          if (p > 0 !== q2 > 0) {
            const t = p / (p - q2);
            P.push(ax + (bx - ax) * t, ay + (by - ay) * t);
          }
        };
        E(a, b, X, Y, X + st, Y);
        E(b, c, X + st, Y, X + st, Y + st);
        E(c, d, X + st, Y + st, X, Y + st);
        E(d, a, X, Y + st, X, Y);
        if (P.length >= 6) {
          g.moveTo(P[0], P[1]);
          for (let k = 2; k < P.length; k += 2) g.lineTo(P[k], P[k + 1]);
          g.closePath();
        }
      }
    }
    return "some";
  }
  paint(cx, cy) {
    const X = cx * CHUNK,
      Y = cy * CHUNK,
      rs = this.res,
      W = Math.round(CHUNK * rs),
      H = Math.round(CHUNK * TILT * rs),
      up = CLIFF / TILT + 10;
    if (this.kind === "reach" && hyp(X + 256, Y + 256) > WORLD_R + 900) return null;
    const mask = mkCanvas(W, H + Math.ceil((CLIFF + 8) * rs)),
      mg = mask.getContext("2d");
    mg.setTransform(rs, 0, 0, rs * TILT, -X * rs, (-Y * TILT + CLIFF) * rs);
    mg.fillStyle = "#fff";
    const st = this.trace(mg, (x, y) => this.land(x, y), X - 8, Y - up, X + CHUNK + 8, Y + CHUNK + 20, 11);
    if (st === "none") return null;
    if (st === "some") mg.fill();
    const c = mkCanvas(W, H),
      g = c.getContext("2d");
    /* 1. colour field, sampled every 8 units with a border so chunks join seamlessly */
    const n = CHUNK / 8 + 2,
      id = g.createImageData(n, n),
      px = id.data,
      B = {},
      kinds = this.kind === "rift" ? ["rift"] : ["hub", "woods", "ash", "cavern"],
      th = this.kind === "rift" ? TINT[this.theme] : null;
    for (let j = 0; j < n; j++)
      for (let i = 0; i < n; i++) {
        const x = X + (i - 0.5) * 8,
          y = Y + (j - 0.5) * 8;
        this.biome(x, y, B);
        const big = fbm(x * 0.0048, y * 0.0048, 31, 3),
          fine = vnoise(x * 0.034, y * 0.034, 43);
        let R0 = 0,
          G0 = 0,
          B0 = 0;
        const t = clamp(big * 1.5 - 0.32 + (fine - 0.5) * 0.42, 0, 1) * 2,
          k = Math.min(1, Math.floor(t)),
          u = t - k;
        const rd = this.kind === "rift" ? 1e9 : this.roadDist(x, y),
          patch = smooth(0.6, 0.74, fbm(x * 0.0075 + 40, y * 0.0075, 95, 2) + (fine - 0.5) * 0.12) * 0.5,
          dirt = Math.max(patch, 1 - smooth(26, 58, rd + (vnoise(x * 0.03, y * 0.03, 77) - 0.5) * 34));
        for (const b of kinds) {
          const w = B[b];
          if (w <= 0.002) continue;
          const T0 = TINT[b].g,
            d = TINT[b].d;
          for (let ch = 0; ch < 3; ch++) {
            let v = lerp(T0[k][ch], T0[k + 1][ch], u);
            if (th) v = lerp(v, lerp(th.g[k][ch], th.g[k + 1][ch], u), 0.5);
            v = lerp(v, d[ch] * (0.78 + fine * 0.34), dirt * 0.86);
            if (ch === 0) R0 += v * w;
            else if (ch === 1) G0 += v * w;
            else B0 += v * w;
          }
        }
        const s = this.land(x, y),
          q0 = 0.62 + 0.38 * smooth(0, 60, s),
          o = (j * n + i) * 4;
        px[o] = R0 * q0;
        px[o + 1] = G0 * q0;
        px[o + 2] = B0 * q0;
        px[o + 3] = 255;
      }
    const lo = mkCanvas(n, n);
    lo.getContext("2d").putImageData(id, 0, 0);
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = "high";
    const cell = W / (CHUNK / 8),
      cellY = H / (CHUNK / 8);
    g.drawImage(lo, -cell, -cellY, cell * n, cellY * n);
    /* 2. painterly grain */
    g.globalCompositeOperation = "overlay";
    g.globalAlpha = 0.5;
    const gr = grainTile();
    g.drawImage(gr, 0, 0, W / 2, H / 2);
    g.drawImage(gr, W / 2, 0, W / 2, H / 2);
    g.drawImage(gr, 0, H / 2, W / 2, H / 2);
    g.drawImage(gr, W / 2, H / 2, W / 2, H / 2);
    g.globalAlpha = 1;
    g.globalCompositeOperation = "source-over";
    /* 3. details, in ground space */
    g.setTransform(rs, 0, 0, rs, -X * rs, -Y * TILT * rs);
    g.lineCap = "round";
    g.lineJoin = "round";
    if (this.kind === "reach" && hyp(X + 256, Y + 256) < 900) this.plaza(g, X, Y);
    if (this.kind === "rift") this.riftFloor(g, X, Y);
    this.slabs(g, X, Y, B);
    this.liquids(g, X, Y);
    this.decals(g, X, Y, B);
    /* 4. cut the land out, then hang cliffs beneath it */
    if (st === "some") {
      g.setTransform(1, 0, 0, 1, 0, 0);
      const off = Math.ceil(CLIFF * rs);
      g.globalCompositeOperation = "destination-in";
      g.drawImage(mask, 0, -off);
      const rim = mkCanvas(W, H),
        rg = rim.getContext("2d");
      rg.drawImage(mask, 0, -off);
      rg.globalCompositeOperation = "destination-out";
      rg.drawImage(mask, 0, -off - 3.4 * rs);
      rg.globalCompositeOperation = "source-in";
      rg.fillStyle = this.kind === "rift" ? "#e7b8ff" : "#f0dcb8";
      rg.fillRect(0, 0, W, H);
      g.globalCompositeOperation = "source-atop";
      g.globalAlpha = 0.5;
      g.drawImage(rim, 0, 0);
      g.globalAlpha = 1;
      const cl = mkCanvas(W, H),
        cg = cl.getContext("2d"),
        z = this.kind === "rift" ? "rift" : this.zoneAt(X + 256, Y + 256),
        T0 = TINT[z === "hub" ? "woods" : z].g,
        bands = 15,
        tn = mkCanvas(W, H + off + Math.ceil(8 * rs)),
        tg = tn.getContext("2d");
      for (let i = bands; i >= 1; i--) {
        const f = i / bands,
          k = 0.95 - f * 0.78;
        tg.globalCompositeOperation = "source-over";
        tg.clearRect(0, 0, W, tn.height);
        tg.drawImage(mask, 0, 0);
        tg.globalCompositeOperation = "source-in";
        tg.fillStyle = `rgb(${T0[1][0] * k + 8},${T0[1][1] * k * 0.86 + 6},${T0[1][2] * k + 12})`;
        tg.fillRect(0, 0, W, tn.height);
        cg.globalAlpha = f > 0.6 ? 1 - (f - 0.6) * 1.9 : 1;
        cg.drawImage(tn, 0, -off + f * CLIFF * rs);
      }
      cg.globalAlpha = 1;
      cg.globalCompositeOperation = "source-atop";
      const q = seeded(cx * 71 + cy * 13 + 5);
      for (let i = -2; i < 98; i++) {
        const gx0 = cx * 96 + i,
          h1 = hash2(gx0, 1, 77),
          h2 = hash2(gx0, 2, 77),
          x = ((i + h1) * W) / 96,
          w = (2 + h2 * 9) * rs;
        cg.fillStyle = hash2(gx0, 3, 77) < 0.5 ? "rgba(0,0,0,.2)" : "rgba(255,235,210,.05)";
        cg.fillRect(x, 0, w, H);
      }
      if (this.kind === "rift") {
        cg.globalCompositeOperation = "source-atop";
        cg.strokeStyle = "rgba(224,123,255,.5)";
        cg.lineWidth = 1.4 * rs;
        for (let i = 0; i < 26; i++) {
          let x = q() * W,
            y = q() * H;
          cg.beginPath();
          cg.moveTo(x, y);
          for (let k = 0; k < 3; k++) {
            x += (q() - 0.5) * 16 * rs;
            y += (8 + q() * 12) * rs;
            cg.lineTo(x, y);
          }
          cg.stroke();
        }
      }
      g.globalCompositeOperation = "destination-over";
      g.drawImage(cl, 0, 0);
      g.globalCompositeOperation = "source-over";
    }
    return c;
  }
  plaza(g, X, Y) {
    g.save();
    g.scale(1, TILT);
    const x1 = X + CHUNK,
      y1 = Y + CHUNK;
    for (let k = 0; k < 9; k++) {
      const r0 = 66 + k * 30,
        r1 = r0 + 28,
        N = Math.round((TAU * r0) / 44);
      for (let i = 0; i < N; i++) {
        const h = hash2(k, i, 71);
        if (k > 6 && h < (k - 6) * 0.3) continue;
        const a0 = ((i + (k % 2) * 0.5) / N) * TAU + 0.006,
          a1 = a0 + TAU / N - 0.05,
          mx = Math.cos((a0 + a1) / 2) * r0,
          my = Math.sin((a0 + a1) / 2) * r0;
        if (mx < X - 60 || mx > x1 + 60 || my < Y - 60 || my > y1 + 60) continue;
        const v = 98 + h * 46;
        g.fillStyle = `rgb(${v},${v * 0.92},${v * 0.82})`;
        g.beginPath();
        g.arc(0, 0, r1, a0, a1);
        g.arc(0, 0, r0, a1, a0, true);
        g.closePath();
        g.fill();
        g.strokeStyle = "rgba(255,245,220,.17)";
        g.lineWidth = 1.6;
        g.beginPath();
        g.arc(0, 0, r1 - 1, a0, a1);
        g.stroke();
        g.strokeStyle = "rgba(20,12,18,.42)";
        g.lineWidth = 2;
        g.beginPath();
        g.arc(0, 0, r0 + 0.5, a0, a1);
        g.stroke();
        if (h > 0.8) {
          g.strokeStyle = "rgba(20,12,18,.35)";
          g.lineWidth = 1.2;
          g.beginPath();
          g.moveTo(mx - 8, my - 9);
          g.lineTo(mx + 3, my + 2);
          g.lineTo(mx + 1, my + 12);
          g.stroke();
        }
      }
    }
    g.globalAlpha = 0.5;
    g.drawImage(Art.rune("#ffd98a", 2), -148, -148, 296, 296);
    g.globalAlpha = 1;
    g.restore();
  }
  riftFloor(g, X, Y) {
    g.save();
    g.scale(1, TILT);
    for (const l of this.links) {
      const dx = l.b[0] - l.a[0],
        dy = l.b[1] - l.a[1],
        len = hyp(dx, dy),
        a = Math.atan2(dy, dx),
        n = Math.floor(len / 34);
      for (let i = 0; i < n; i++) {
        const x = l.a[0] + (dx * i) / n,
          y = l.a[1] + (dy * i) / n;
        if (x < X - 90 || x > X + 602 || y < Y - 90 || y > Y + 602) continue;
        const h = hash2(i, len | 0, 3),
          v = 74 + h * 34;
        g.save();
        g.translate(x, y);
        g.rotate(a);
        g.fillStyle = `rgb(${v},${v * 0.84},${v * 1.18})`;
        g.fillRect(-15, -47, 30, 94);
        g.strokeStyle = "rgba(10,4,20,.5)";
        g.lineWidth = 2;
        g.strokeRect(-15, -47, 30, 94);
        g.restore();
      }
    }
    for (const r of this.rooms) {
      if (r.x + r.r < X - 40 || r.x - r.r > X + CHUNK + 40 || r.y + r.r < Y - 40 || r.y - r.r > Y + CHUNK + 40) continue;
      for (let k = 0; k * 44 < r.r - 52; k++) {
        const r0 = 26 + k * 44,
          r1 = r0 + 41,
          N = Math.max(5, Math.round((TAU * r0) / 74));
        for (let i = 0; i < N; i++) {
          const h = hash2(k + r.i * 9, i, 17),
            a0 = ((i + (k % 2) * 0.5) / N) * TAU,
            a1 = a0 + TAU / N - 3 / r0,
            v = 62 + h * 36;
          if (h < 0.1) continue;
          g.fillStyle = `rgba(${v * 1.02},${v * 0.84},${v * 1.24},.86)`;
          g.beginPath();
          g.arc(r.x, r.y, r1, a0, a1);
          g.arc(r.x, r.y, r0, a1, a0, true);
          g.closePath();
          g.fill();
          g.strokeStyle = "rgba(10,4,20,.45)";
          g.lineWidth = 2;
          g.stroke();
        }
      }
      g.globalAlpha = 0.6;
      const s = r.boss ? 250 : 130;
      g.drawImage(Art.rune(ZONES[this.theme].color, r.i % 3), r.x - s, r.y - s, s * 2, s * 2);
      g.globalAlpha = 1;
    }
    g.restore();
  }
  /* Broken rock plates for the Ashlands and the Caverns. */
  slabs(g, X, Y, B) {
    if (this.kind === "rift") return;
    const S = 78,
      P = (i, j) => [(i + 0.5 + (hash2(i, j, 811) - 0.5) * 0.74) * S, (j + 0.5 + (hash2(i, j, 812) - 0.5) * 0.74) * S * TILT];
    for (let j = Math.floor(Y / S) - 2; j <= Math.floor((Y + CHUNK) / S) + 1; j++)
      for (let i = Math.floor(X / S) - 2; i <= Math.floor((X + CHUNK) / S) + 1; i++) {
        this.biome((i + 1) * S, (j + 1) * S, B);
        const w = B.ash + B.cavern;
        if (w < 0.25) continue;
        const a = P(i, j),
          b = P(i + 1, j),
          c = P(i + 1, j + 1),
          d = P(i, j + 1),
          h = hash2(i, j, 813),
          rd = smooth(30, 90, this.roadDist((i + 1) * S, (j + 1) * S));
        if (rd <= 0) continue;
        g.globalAlpha = w * rd;
        g.fillStyle = h < 0.5 ? `rgba(8,4,14,${0.05 + h * 0.34})` : `rgba(255,236,225,${(h - 0.5) * 0.16})`;
        poly(g, [...a, ...b, ...c, ...d]);
        g.fill();
        g.strokeStyle = "rgba(8,4,14,.42)";
        g.lineWidth = 1.6 + h * 1.4;
        g.stroke();
        g.strokeStyle = B.cavern > B.ash ? "rgba(190,180,255,.2)" : "rgba(255,214,190,.13)";
        g.lineWidth = 1;
        g.beginPath();
        g.moveTo(d[0] + 2, d[1] - 1);
        g.lineTo(a[0] + 2, a[1] + 2);
        g.lineTo(b[0] - 1, b[1] + 2);
        g.stroke();
      }
    g.globalAlpha = 1;
  }
  liquids(g, X, Y) {
    const L = this.feats.filter(
      (f) =>
        f.kind !== "chasm" &&
        f.cx + f.rad > X - 40 &&
        f.cx - f.rad < X + CHUNK + 40 &&
        f.cy + f.rad > Y - 40 &&
        f.cy - f.rad < Y + CHUNK + 40
    );
    if (!L.length) return;
    g.save();
    g.scale(1, TILT);
    for (const f of L) {
      const lava = f.kind === "lava",
        area = (k) => {
          const s = this.trace(g, (x, y) => k - this.featDist(f, x, y), X - 12, Y - 12, X + CHUNK + 12, Y + CHUNK + 12, 11);
          if (s === "all") {
            g.beginPath();
            g.rect(X - 12, Y - 12, CHUNK + 24, CHUNK + 24);
          }
          return s !== "none";
        };
      const steps = lava
        ? [
            [24, "rgba(18,8,8,.4)"],
            [15, "#1d1213"],
            [6, "#4b1c10"],
            [0, "#c93a0c"],
            [-9, "#f2670f"],
            [-20, "#ff9226"],
            [-33, "#ffc04a"],
          ]
        : [
            [24, "rgba(12,24,24,.35)"],
            [14, "#3d4a3c"],
            [5, "#203a3c"],
            [0, "#17414c"],
            [-12, "#1c5564"],
            [-28, "#226a7a"],
          ];
      for (const [k, col] of steps)
        if (area(k)) {
          g.fillStyle = col;
          g.fill();
        }
      const q = seeded((f.cx | 0) * 7 + (f.cy | 0));
      for (let i = 0; i < f.pts.length * 9; i++) {
        const s = Math.floor(q() * (f.pts.length - 1)),
          t = q(),
          x = lerp(f.pts[s][0], f.pts[s + 1][0], t) + (q() - 0.5) * f.w * 1.3,
          y = lerp(f.pts[s][1], f.pts[s + 1][1], t) + (q() - 0.5) * f.w * 1.3,
          w = 6 + q() * 13;
        if (this.featDist(f, x, y) > -10) continue;
        if (lava) {
          g.fillStyle = q() < 0.5 ? "#3a1a12" : "#5a2412";
          blobPath(g, x, y, w, w * 0.7, q, 0.3, 7);
          g.fill();
          g.strokeStyle = "#ffcf6a";
          g.lineWidth = 1.2;
          g.stroke();
        } else if (q() < 0.4) {
          g.fillStyle = q() < 0.5 ? "#3f7a4c" : "#5a9a58";
          g.beginPath();
          g.moveTo(x, y);
          g.ellipse(x, y, w * 0.62, w * 0.55, 0, 0.4, TAU - 0.1);
          g.closePath();
          g.fill();
          if (q() < 0.3) {
            g.fillStyle = "#ffd6ee";
            g.beginPath();
            g.arc(x, y - 2, 3, 0, TAU);
            g.fill();
          }
        } else {
          g.strokeStyle = "rgba(190,240,250,.32)";
          g.lineWidth = 1.4;
          g.beginPath();
          g.moveTo(x - w, y);
          g.quadraticCurveTo(x, y - 3, x + w, y);
          g.stroke();
        }
      }
    }
    g.restore();
  }
  decals(g, X, Y, B) {
    const S = 128,
      m = 30;
    for (let j = Math.floor((Y - m) / S); j <= Math.floor((Y + CHUNK + m) / S); j++)
      for (let i = Math.floor((X - m) / S); i <= Math.floor((X + CHUNK + m) / S); i++) {
        const q = seeded(seedOf(i, j, 501 + (this.seed & 1023)));
        const lush = clamp(fbm(i * 0.55, j * 0.55, 88, 2) * 2.1 - 0.35, 0.18, 1.25),
          N = Math.round(15 * lush);
        for (let k = 0; k < N; k++) {
          const x = (i + q()) * S,
            y = (j + q()) * S,
            u = q(),
            v = q(),
            w = q(),
            sd = Math.floor(q() * 1e6);
          if (x < X - m || x > X + CHUNK + m || y < Y - m || y > Y + CHUNK + m) continue;
          const s = Math.min(this.land(x, y), this.liquid(x, y));
          if (s < 12) continue;
          this.biome(x, y, B);
          let b = this.kind === "rift" ? this.theme : null;
          if (!b) {
            let t = w;
            for (const z of ["hub", "woods", "ash", "cavern"]) {
              t -= B[z];
              if (t <= 0) {
                b = z;
                break;
              }
            }
            b = b || "woods";
          }
          const rd = this.kind === "rift" ? 999 : this.roadDist(x, y),
            r = hyp(x, y);
          if (b === "hub" && (r < 330 || rd < 34)) {
            if (r > 60 && r < 340 && u < 0.12) tuft(g, x, y * TILT, seeded(sd), 0);
            continue;
          }
          const q2 = seeded(sd),
            sy = y * TILT;
          if (rd < 40) {
            if (u < 0.5) pebble(g, x, sy, 1.5 + v * 3.4, q2, b);
            continue;
          }
          if (b === "woods" || b === "hub") {
            if (u < 0.6) {
              tuft(g, x, sy, q2, v < 0.16 ? 1 : 0);
              if (v > 0.5) tuft(g, x + 9, sy + 4, q2, 0);
            } else if (u < 0.74) leaf(g, x, sy, q2);
            else if (u < 0.82) pebble(g, x, sy, 2 + v * 4, q2, b);
            else if (u < 0.88) flower(g, x, sy, q2);
            else clover(g, x, sy, q2);
          } else if (b === "ash") {
            if (u < 0.14) crack(g, x, y, q2, "#ff6a1f", v < 0.7);
            else if (u < 0.6) pebble(g, x, sy, 2 + v * 5, q2, b);
            else if (u < 0.8) {
              g.fillStyle = "rgba(190,176,166,.16)";
              g.beginPath();
              g.ellipse(x, sy, 12 + v * 16, 4 + v * 5, 0, 0, TAU);
              g.fill();
            } else if (u < 0.88) {
              g.strokeStyle = "#c9bca4";
              g.lineWidth = 2;
              g.beginPath();
              g.moveTo(x - 6, sy);
              g.lineTo(x + 6, sy - 3);
              g.stroke();
              g.fillStyle = "#c9bca4";
              g.beginPath();
              g.arc(x - 7, sy, 2, 0, TAU);
              g.arc(x + 7, sy - 3, 2, 0, TAU);
              g.fill();
            } else tuft(g, x, sy, q2, 2);
          } else {
            if (u < 0.1) crack(g, x, y, q2, v < 0.5 ? "#7f8cff" : "#5fe9ff", true);
            else if (u < 0.28) shardlet(g, x, sy, q2);
            else if (u < 0.56) pebble(g, x, sy, 2 + v * 5, q2, b);
            else {
              const c = v < 0.5 ? "95,233,255" : "224,107,255";
              for (let e = 0; e < 5; e++) {
                g.fillStyle = `rgba(${c},${0.25 + q2() * 0.45})`;
                g.beginPath();
                g.arc(x + (q2() - 0.5) * 20, sy + (q2() - 0.5) * 11, 0.8 + q2() * 1.3, 0, TAU);
                g.fill();
              }
            }
          }
        }
      }
  }
  /* Low-resolution painted map, built a few rows per frame. */
  mapStep(rows = 10) {
    if (this.kind !== "reach") return true;
    const N = 300;
    if (!this.map) {
      this.map = mkCanvas(N, N);
      this.mapY = 0;
      this.mapSpan = (WORLD_R + 420) * 2;
    }
    if (this.mapY >= N) return true;
    const g = this.map.getContext("2d"),
      h = Math.min(rows, N - this.mapY),
      im = g.createImageData(N, h),
      d = im.data,
      B = {},
      S = this.mapSpan;
    for (let j = 0; j < h; j++)
      for (let i = 0; i < N; i++) {
        const x = (i / N - 0.5) * S,
          y = ((j + this.mapY) / N - 0.5) * S,
          o = (j * N + i) * 4,
          l = this.land(x, y);
        if (l < 0) continue;
        const liq = this.liquid(x, y),
          rd = this.roadDist(x, y);
        this.biome(x, y, B);
        let c = [0, 0, 0];
        const n = fbm(x * 0.0016, y * 0.0016, 31, 3),
          k = clamp(0.5 + (n - 0.5) * 1.15, 0, 0.99) * 2,
          a = Math.min(1, Math.floor(k));
        for (const b of ["hub", "woods", "ash", "cavern"])
          for (let ch = 0; ch < 3; ch++) c[ch] += lerp(TINT[b].g[a][ch], TINT[b].g[a + 1][ch], k - a) * B[b] * 1.12;
        if (liq < 0) c = this.zoneAt(x, y) === "ash" ? [240, 110, 30] : [40, 110, 130];
        else if (rd < 42 || hyp(x, y) < 300) c = c.map((v, ch) => lerp(v, [206, 180, 138][ch], 0.62));
        const e = 0.55 + 0.45 * smooth(0, 90, l);
        d[o] = c[0] * e;
        d[o + 1] = c[1] * e;
        d[o + 2] = c[2] * e;
        d[o + 3] = 255;
      }
    g.putImageData(im, 0, this.mapY);
    this.mapY += h;
    return this.mapY >= N;
  }
}
/* ---- ground detail stamps ---- */
const grainTile = () =>
  Art.get("grain", () => {
    const n = 256,
      c = mkCanvas(n, n),
      g = c.getContext("2d"),
      id = g.createImageData(n, n),
      d = id.data;
    const wrap = (x, y, f, s) => {
      const P = n * f;
      const xi = Math.floor(x * f),
        yi = Math.floor(y * f);
      let fx = x * f - xi,
        fy = y * f - yi;
      fx = fx * fx * (3 - 2 * fx);
      fy = fy * fy * (3 - 2 * fy);
      const H = (a, b) => hash2(((a % P) + P) % P, ((b % P) + P) % P, s);
      return lerp(lerp(H(xi, yi), H(xi + 1, yi), fx), lerp(H(xi, yi + 1), H(xi + 1, yi + 1), fx), fy);
    };
    for (let y = 0; y < n; y++)
      for (let x = 0; x < n; x++) {
        const v = wrap(x, y, 0.0625, 1) * 0.42 + wrap(x, y, 0.125, 2) * 0.27 + wrap(x, y, 0.5, 3) * 0.2 + hash2(x, y, 4) * 0.11,
          o = (y * n + x) * 4,
          k = clamp(128 + (v - 0.5) * 250, 0, 255);
        d[o] = d[o + 1] = d[o + 2] = k;
        d[o + 3] = 255;
      }
    g.putImageData(id, 0, 0);
    return c;
  });
const TUFT = [
  ["#2b4c34", "#3c6442", "#557f4a", "#7d9f58"],
  ["#28504c", "#3c6c60", "#56897a", "#86b8a0"],
  ["#4a3c38", "#5e4d46", "#7a685c", "#98867a"],
];
const tuft = (g, x, y, q, k) => {
  const P = TUFT[k],
    n = 5 + Math.floor(q() * 4);
  for (let i = 0; i < n; i++) {
    const a = (i / (n - 1) - 0.5) * 1.3 + (q() - 0.5) * 0.3,
      h = 6 + q() * 8;
    g.strokeStyle = P[Math.floor(q() * 4)];
    g.lineWidth = 1.2 + q() * 0.8;
    g.beginPath();
    g.moveTo(x + (i - n / 2) * 1.2, y);
    g.quadraticCurveTo(x + Math.sin(a) * h * 0.4, y - h * 0.7, x + Math.sin(a) * h, y - Math.cos(a) * h);
    g.stroke();
  }
};
const leaf = (g, x, y, q) => {
  for (let i = 0; i < 3; i++) {
    g.save();
    g.translate(x + (q() - 0.5) * 18, y + (q() - 0.5) * 10);
    g.rotate(q() * TAU);
    g.fillStyle = ["#7a5a2e", "#94702f", "#5a4326", "#a8452e"][Math.floor(q() * 4)];
    g.globalAlpha = 0.8;
    g.beginPath();
    g.ellipse(0, 0, 3.4, 1.7, 0, 0, TAU);
    g.fill();
    g.restore();
  }
};
const PEB = { woods: ["#5a5f62", "#8a9092"], hub: ["#7a7266", "#a89f8c"], ash: ["#3a2f30", "#6b5852"], cavern: ["#3b3468", "#766bab"] };
const pebble = (g, x, y, r, q, b) => {
  const P = PEB[b] || PEB.woods;
  g.fillStyle = "rgba(6,4,12,.35)";
  g.beginPath();
  g.ellipse(x + 1, y + r * 0.4, r * 1.25, r * 0.7, 0, 0, TAU);
  g.fill();
  g.fillStyle = P[0];
  blobPath(g, x, y, r * 1.1, r * 0.8, q, 0.2, 7);
  g.fill();
  g.fillStyle = P[1];
  g.beginPath();
  g.ellipse(x - r * 0.25, y - r * 0.28, r * 0.55, r * 0.32, -0.3, 0, TAU);
  g.fill();
};
const flower = (g, x, y, q) => {
  const c = ["#d8a8ff", "#ffd98a", "#ff9ab8", "#a8e0ff"][Math.floor(q() * 4)];
  for (let i = 0; i < 3; i++) {
    const a = x + (q() - 0.5) * 16,
      b = y + (q() - 0.5) * 8;
    g.strokeStyle = "#4b7a4a";
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(a, b);
    g.lineTo(a, b - 5);
    g.stroke();
    g.fillStyle = c;
    for (let k = 0; k < 5; k++) {
      const t = (k / 5) * TAU;
      g.beginPath();
      g.arc(a + Math.cos(t) * 1.6, b - 6 + Math.sin(t) * 1.4, 1.2, 0, TAU);
      g.fill();
    }
    g.fillStyle = "#fff6c8";
    g.fillRect(a - 0.5, b - 6.5, 1, 1);
  }
};
const clover = (g, x, y, q) => {
  for (let i = 0; i < 16; i++) {
    g.fillStyle = q() < 0.5 ? "#3e6b3f" : "#56864a";
    g.beginPath();
    g.arc(x + (q() - 0.5) * 30, y + (q() - 0.5) * 14, 1.4 + q(), 0, TAU);
    g.fill();
  }
};
const crack = (g, x, y, q, glow, hot) => {
  g.save();
  g.scale(1, TILT);
  g.beginPath();
  let a = q() * TAU,
    px = x,
    py = y;
  g.moveTo(px, py);
  for (let i = 0; i < 5; i++) {
    a += (q() - 0.5) * 1.3;
    px += Math.cos(a) * 11;
    py += Math.sin(a) * 11;
    g.lineTo(px, py);
    if (q() < 0.4) {
      g.lineTo(px + Math.cos(a + 1) * 9, py + Math.sin(a + 1) * 9);
      g.moveTo(px, py);
    }
  }
  g.strokeStyle = "rgba(8,4,10,.6)";
  g.lineWidth = 4;
  g.stroke();
  if (hot) {
    g.strokeStyle = glow;
    g.lineWidth = 1.9;
    g.stroke();
    g.strokeStyle = "rgba(255,245,210,.75)";
    g.lineWidth = 0.6;
    g.stroke();
  }
  g.restore();
};
const shardlet = (g, x, y, q) => {
  const P = PAL.crys[Math.floor(q() * 3)];
  for (let i = 0; i < 3; i++) crystalShape(g, x + (i - 1) * 5, y, (i - 1) * 0.45, 7 + q() * 9, 2.1, P);
};
const nodeArt = (k) =>
  Art.get("node" + k, () =>
    k === "ore"
      ? Art.bake(
          80,
          66,
          40,
          54,
          (g) => {
            facet(g, seeded(8), -3, -15, 24, 21, ["#22252f", "#363b4b", "#525a70", "#7a849e", "#a9b6d0"], 10);
            for (const [x, y, a, l] of [
              [-14, -24, -0.5, 18],
              [-4, -30, -0.1, 24],
              [9, -26, 0.4, 19],
              [15, -14, 0.8, 14],
            ])
              crystalShape(g, x, y, a, l, 4.4, ["#1f5a8a", "#5ac8ff", "#e6fbff"]);
          },
          { rim: "#c8f0ff", rimA: 0.5, line: "rgba(8,6,14,.8)", ao: 0.3 }
        )
      : Art.bake(
          60,
          60,
          30,
          52,
          (g) => {
            [
              [-10, 1, 0.8],
              [9, 2, 0.75],
              [0, 0, 1.1],
            ].forEach(([x, y, s]) => {
              g.strokeStyle = "#4b8a4a";
              g.lineWidth = 2.4 * s;
              g.beginPath();
              g.moveTo(x, y);
              g.quadraticCurveTo(x - 3, y - 12 * s, x, y - 24 * s);
              g.stroke();
              for (let i = 0; i < 6; i++) {
                g.save();
                g.translate(x, y - 26 * s);
                g.rotate((i / 6) * TAU);
                g.fillStyle = i % 2 ? "#ecdcff" : "#bd98f5";
                g.beginPath();
                g.ellipse(0, -6 * s, 3.4 * s, 6.6 * s, 0, 0, TAU);
                g.fill();
                g.restore();
              }
              g.fillStyle = "#fff3a8";
              g.beginPath();
              g.arc(x, y - 26 * s, 2.8 * s, 0, TAU);
              g.fill();
            });
          },
          { rim: "#ffffff", rimA: 0.5, line: "rgba(8,6,14,.75)" }
        )
  );

/* ============================ 8. PARTICLES AND EFFECTS ===================== */

class Fx {
  constructor(set) {
    this.set = set;
    this.parts = [];
    this.free = [];
    this.rings = [];
    this.slashes = [];
    this.texts = [];
    this.decals = [];
    this.beams = [];
    this.flashes = [];
    this.ghosts = [];
    this.lights = [];
    this.trauma = 0;
    this.kick = { x: 0, y: 0 };
    this.hurt = 0;
    this.density = 1;
    this.max = 900;
  }
  clear() {
    for (const k of ["parts", "rings", "slashes", "texts", "decals", "beams", "flashes", "ghosts", "lights"]) this[k].length = 0;
    this.trauma = 0;
    this.hurt = 0;
  }
  add(x, y, z, vx, vy, vz, life, s0, s1, spr, o) {
    if (this.parts.length >= this.max) return null;
    const p = this.free.pop() || {};
    p.x = x;
    p.y = y;
    p.z = z;
    p.vx = vx;
    p.vy = vy;
    p.vz = vz;
    p.life = p.max = life;
    p.s0 = s0;
    p.s1 = s1;
    p.spr = spr;
    p.add = !(o && o.solid);
    p.g = (o && o.g) || 0;
    p.drag = (o && o.drag) || 0;
    p.a = (o && o.a) || 1;
    p.st = (o && o.st) || 0;
    p.col = (o && o.col) || null;
    p.sw = (o && o.sw) || 0;
    p.grow = (o && o.grow) || 0;
    this.parts.push(p);
    return p;
  }
  n(k) {
    const v = k * this.density,
      f = Math.floor(v);
    return f + (R() < v - f ? 1 : 0);
  }
  burst(x, y, z, k, col, o = {}) {
    const spr = o.solid ? Art.puff(col) : Art.spark(col),
      sp = o.sp || 180;
    for (let i = this.n(k); i > 0; i--) {
      const a = R() * TAU,
        u = sp * (0.3 + R() * 0.8);
      this.add(
        x,
        y,
        z,
        Math.cos(a) * u,
        Math.sin(a) * u,
        rnd(0, 1) * (o.up === undefined ? 160 : o.up),
        (o.life || 0.6) * rnd(0.6, 1.2),
        (o.s || 9) * rnd(0.6, 1.3),
        0,
        spr,
        { g: o.g === undefined ? 320 : o.g, drag: o.drag || 2.4, solid: o.solid, a: o.a }
      );
    }
  }
  /* Directional streaks for blade clashes. */
  sparks(x, y, z, ang, spread, k, col, sp = 420) {
    for (let i = this.n(k); i > 0; i--) {
      const a = ang + (R() - 0.5) * spread,
        u = sp * (0.35 + R() * 0.8);
      this.add(x, y, z, Math.cos(a) * u, Math.sin(a) * u, rnd(-20, 170), rnd(0.16, 0.42), 1.7, 0.4, null, {
        st: rnd(0.028, 0.05),
        col,
        g: 480,
        drag: 3,
      });
    }
  }
  smoke(x, y, z, k, col, o = {}) {
    const spr = Art.puff(col);
    for (let i = this.n(k); i > 0; i--) {
      const a = R() * TAU,
        u = (o.sp || 50) * R();
      this.add(
        x + Math.cos(a) * (o.r || 6),
        y + Math.sin(a) * (o.r || 6),
        z,
        Math.cos(a) * u,
        Math.sin(a) * u,
        rnd(15, 60) * (o.up === undefined ? 1 : o.up),
        (o.life || 0.9) * rnd(0.7, 1.3),
        (o.s || 18) * rnd(0.6, 1),
        (o.s || 18) * rnd(1.6, 2.4),
        spr,
        { solid: true, drag: 2, a: o.a || 0.55 }
      );
    }
  }
  ember(x, y, z, col, o = {}) {
    if (R() > this.density) return;
    this.add(
      x + rnd(-1, 1) * (o.r || 6),
      y + rnd(-1, 1) * (o.r || 6),
      z,
      rnd(-14, 14),
      rnd(-14, 14),
      rnd(20, 70) * (o.up === undefined ? 1 : o.up),
      rnd(0.4, 1) * (o.life || 1),
      (o.s || 7) * rnd(0.6, 1.2),
      0,
      Art.spark(col),
      { sw: 26, drag: 0.6 }
    );
  }
  ring(x, y, r0, r1, dur, col, w = 10) {
    this.rings.push({ x, y, r0, r1, t: 0, dur, col, w });
  }
  flash(x, y, z, r, col, dur = 0.22, a = 1) {
    this.flashes.push({ x, y, z, r, col, t: 0, dur, a });
    this.light(x, y, z, r * 2.1, col, dur * 1.7, a);
  }
  light(x, y, z, r, col, dur, a = 1) {
    if (this.lights.length < 40) this.lights.push({ x, y, z, r, col, t: 0, dur, a });
  }
  slash(x, y, z, ang, range, arc, dur, col, dir = 1, w = 1) {
    this.slashes.push({ x, y, z, ang, range, arc, t: 0, dur, col, dir, w });
  }
  beam(x0, y0, z0, x1, y1, z1, col, dur = 0.2, w = 3, jag = 0) {
    const pts = [[x0, y0, z0]];
    if (jag) {
      const n = 6;
      for (let i = 1; i < n; i++) {
        const t = i / n;
        pts.push([lerp(x0, x1, t) + rnd(-jag, jag), lerp(y0, y1, t) + rnd(-jag, jag), lerp(z0, z1, t) + rnd(-jag, jag) * 0.6]);
      }
    }
    pts.push([x1, y1, z1]);
    this.beams.push({ pts, col, t: 0, dur, w });
  }
  decal(kind, x, y, r, col, dur = 9) {
    if (this.decals.length > 46) this.decals.shift();
    this.decals.push({ kind, x, y, r, col, t: 0, dur, a: R() * TAU });
  }
  text(x, y, z, str, kind) {
    if (!this.set.numbers && kind !== "info") return;
    if (this.texts.length > 60) this.texts.shift();
    this.texts.push({
      x: x + rnd(-9, 9),
      y,
      z,
      str: String(str),
      kind,
      t: 0,
      dur: kind === "crit" ? 1.05 : kind === "info" ? 1.5 : 0.8,
      vx: rnd(-26, 26),
      vz: kind === "crit" ? 120 : 76,
      oz: 0,
    });
  }
  shake(v) {
    this.trauma = Math.min(1, this.trauma + v * (this.set.shake / 100));
  }
  push(ang, v) {
    const k = this.set.shake / 100;
    this.kick.x += Math.cos(ang) * v * k;
    this.kick.y += Math.sin(ang) * v * k;
  }
  update(dt) {
    const ps = this.parts;
    for (let i = ps.length - 1; i >= 0; i--) {
      const p = ps[i];
      p.life -= dt;
      if (p.life <= 0) {
        this.free.push(p);
        ps[i] = ps[ps.length - 1];
        ps.pop();
        continue;
      }
      const k = Math.max(0, 1 - p.drag * dt);
      p.vx *= k;
      p.vy *= k;
      p.vz = p.vz * (p.g ? 1 : k) - p.g * dt;
      if (p.sw) p.vx += Math.sin(p.life * 7 + p.y) * p.sw * dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.z += p.vz * dt;
      if (p.z < 0 && p.g) {
        p.z = 0;
        p.vz *= -0.35;
        p.vx *= 0.6;
        p.vy *= 0.6;
      }
    }
    const age = (a) => {
      for (let i = a.length - 1; i >= 0; i--) {
        a[i].t += dt;
        if (a[i].t >= a[i].dur) a.splice(i, 1);
      }
    };
    age(this.rings);
    age(this.slashes);
    age(this.beams);
    age(this.flashes);
    age(this.decals);
    age(this.ghosts);
    age(this.lights);
    for (const t of this.texts) {
      t.x += t.vx * dt;
      t.oz += t.vz * dt;
      t.vz -= (t.kind === "crit" ? 210 : 96) * dt;
      t.vx *= 0.97;
      if (t.kind === "crit" && t.oz < 26 && t.vz < 0) t.vz = -t.vz * 0.42;
    }
    age(this.texts);
    this.trauma = Math.max(0, this.trauma - dt * 1.9);
    this.hurt = Math.max(0, this.hurt - dt * 2.2);
    this.kick.x = damp(this.kick.x, 0, 13, dt);
    this.kick.y = damp(this.kick.y, 0, 13, dt);
  }
}

/* ============================ 9. GAME SIMULATION =========================== */

const DEFAULT_SETTINGS = {
  quality: IS_APPLE_TOUCH || COARSE ? "medium" : "high",
  blurMode: REDUCED_MOTION ? "off" : "medium",
  blur: REDUCED_MOTION ? 0 : 50,
  fps: 60,
  showFps: false,
  forceTouch: false,
  shake: REDUCED_MOTION ? 25 : 100,
  master: 70,
  sfx: 80,
  music: 45,
  zoom: 100,
  numbers: true,
  autoScale: true,
  pauseMenus: true,
  online: true,
};
const QUALITY = {
  low: { dpr: 1, lights: 0, fog: 0, dens: 0.25, sway: 0, bloom: 0, grass: 0, res: 0.8, shadow: 0, weather: 0, parts: 260, art: 1.25 },
  medium: { dpr: 1.25, lights: 5, fog: 0, dens: 0.5, sway: 1, bloom: 0, grass: 0.35, res: 1, shadow: 0, weather: 0, parts: 520, art: 1.5 },
  high: { dpr: 2, lights: 22, fog: 1, dens: 1, sway: 1, bloom: 0, grass: 0.7, res: 1.4, shadow: 1, weather: 1, parts: 1000, art: 2 },
  ultra: { dpr: 3, lights: 40, fog: 3, dens: 1.5, sway: 1, bloom: 1, grass: 1, res: 2, shadow: 1, weather: 2, parts: 1700, art: 3 },
};
const DAY_LEN = 600;
const GCD = 0.3;
const P_MAXSTA = 100,
  DASH_COST = 34;

class Game {
  constructor() {
    this.set = { ...DEFAULT_SETTINGS, ...store.json(K_SET, {}) };
    if (!QUALITY[this.set.quality]) this.set.quality = "high";
    this.sig = {
      screen: new Signal("title"),
      modal: new Signal(null),
      ver: new Signal(0),
      setVer: new Signal(0),
      toasts: new Signal([]),
      chat: new Signal([]),
      target: new Signal(null),
      boss: new Signal(null),
      zone: new Signal(null),
      rift: new Signal(null),
      act: new Signal(null),
      dead: new Signal(null),
      banner: new Signal(null),
      touch: new Signal(COARSE || IS_APPLE_TOUCH),
      load: new Signal(null),
      levels: new Signal(0),
      cast: new Signal(null),
    };
    this.saves = new SaveManager();
    this.saves.onToast = (t) => this.toast(t, "cloud");
    this.saves.onHydrate = (took) => this.hydrated(took);
    this.snd = new Sound(this.set);
    this.fx = new Fx(this.set);
    this.input = new Input(this);
    this.net = new Net(this);
    this.view = new View(this);
    this.time = 0;
    this.day = 0.71;
    this.hitStop = 0;
    this.slow = 0;
    this.slowK = 1;
    this.acc = 0;
    this.heat = 0;
    this.enemies = [];
    this.shots = [];
    this.teles = [];
    this.zones = [];
    this.items = [];
    this.bots = [];
    this.timers = [];
    this.chests = [];
    this.p = null;
    this.c = null;
    this.s = null;
    this.world = null;
    this.reach = null;
    this.rift = null;
    this.offers = [];
    this.stock = [];
    this.bossCd = {};
    this.combat = 0;
    this.saveT = 0;
    this.cloudT = 0;
    this.hud = new Set();
    this.hudT = 0;
    this.chatT = 4;
    this.tick = 0;
    if (typeof window !== "undefined") window.__gloam = this;
  }
  /* ---- settings ---- */
  setting(k, v) {
    this.set[k] = v;
    if (k === "blurMode") this.set.blur = { off: 0, low: 25, medium: 50, high: 85 }[v];
    if (k === "blur") this.set.blurMode = v === 0 ? "off" : v < 38 ? "low" : v < 68 ? "medium" : "high";
    store.set(K_SET, JSON.stringify(this.set));
    if (k === "quality" || k === "zoom") this.view.applyQuality();
    if (k === "master" || k === "sfx" || k === "music") this.snd.volumes();
    if (k === "online") {
      if (!v) this.net.leave();
      else if (this.p) this.net.join();
      this.net.bump();
    }
    this.sig.setVer.bump();
  }
  get touch() {
    return this.set.forceTouch || this.sig.touch.v;
  }
  /* ---- messages ---- */
  toast(text, kind = "info", item) {
    const t = { id: uid(), text, kind, item };
    this.sig.toasts.set([...this.sig.toasts.v.slice(-3), t]);
    setTimeout(() => this.sig.toasts.set(this.sig.toasts.v.filter((x) => x.id !== t.id)), kind === "loot" ? 4200 : 3400);
  }
  banner(title, sub, kind = "") {
    const b = { id: uid(), title, sub, kind };
    this.sig.banner.set(b);
    setTimeout(() => {
      if (this.sig.banner.v === b) this.sig.banner.set(null);
    }, 3600);
  }
  say(ch, who, text, extra) {
    const m = { id: uid(), ch, who, text, ...extra };
    this.sig.chat.set([...this.sig.chat.v.slice(-59), m]);
  }
  modal(m) {
    if (this.sig.modal.v === m) m = null;
    if (m && this.sig.dead.v && m !== "settings") return;
    this.snd.play(m ? "open" : "click");
    this.sig.modal.set(m);
    this.input.release();
    if (this.c && !m) this.persist();
  }
  changed() {
    this.sig.ver.bump();
  }
  persist(urgent) {
    if (this.c && this.sig.screen.v === "game") this.saves.touch(this.c, urgent);
  }

  /* ---- session ---- */
  start(cls, name) {
    this.snd.unlock();
    this.snd.play("portal");
    let c = this.saves.data.chars[cls];
    const fresh = !c;
    if (!c) {
      c = newCharacter(cls, name);
      delete this.saves.data.gone[cls];
    }
    this.c = c;
    this.saves.backup("Session start");
    if (!this.reach) this.reach = new World("reach", 1337, QUALITY[this.set.quality].res);
    this.world = this.reach;
    this.rift = null;
    this.sig.rift.set(null);
    this.resetField();
    this.sig.chat.set([]);
    this.buffs = {};
    this.recalc();
    if (this.net.enabled) this.world.spawn = { x: rnd(-90, 90), y: rnd(100, 160) };
    this.spawnPlayer(this.world.spawn.x, this.world.spawn.y);
    this.p.hp = this.s.hp;
    this.view.snap();
    this.makeOffers();
    this.makeStock();
    this.bots = [];
    this.seedBots(9);
    this.sig.load.set(0.02);
    this.sig.screen.set("game");
    this.sig.modal.set(null);
    this.sig.dead.set(null);
    this.say("system", "", fresh ? `Welcome to Lanternrest, ${c.name}.` : `Welcome back, ${c.name}.`);
    this.zoneNow = null;
    this.net.join();
    this.persist(true);
  }
  quit() {
    this.net.leave();
    this.persist(true);
    this.saves.flush();
    this.sig.modal.set(null);
    this.sig.boss.set(null);
    this.sig.target.set(null);
    this.sig.dead.set(null);
    this.sig.screen.set("title");
    this.p = null;
    this.c = null;
    this.world = null;
    this.resetField();
  }
  hydrated(took) {
    if (this.sig.screen.v !== "game" || !this.c) {
      this.changed();
      return;
    }
    const c = this.saves.data.chars[this.c.cls];
    if (!c) {
      this.c = null;
      this.sig.screen.set("title");
      this.p = null;
      this.world = null;
      this.resetField();
      return;
    }
    if (took && !took.includes(this.c.cls)) return;
    this.c = c;
    if (this.rift) this.leaveRift(true);
    this.net.track();
    this.recalc();
    this.p.x = this.p.px = this.world.spawn.x;
    this.p.y = this.p.py = this.world.spawn.y;
    this.p.hp = this.s.hp;
    this.view.snap();
    this.changed();
  }
  resetField() {
    this.enemies.length = 0;
    this.shots.length = 0;
    this.teles.length = 0;
    this.zones.length = 0;
    this.items.length = 0;
    this.timers.length = 0;
    this.chests.length = 0;
    this.fx.clear();
    this.sig.boss.set(null);
    this.sig.target.set(null);
    this.tid = null;
    this.combat = 0;
    this.heat = 0;
    this.zoneNow = null;
    if (this.reach) for (const ch of this.reach.chunks.values()) if (ch.camp) ch.camp.mobs = null;
  }
  spawnPlayer(x, y) {
    this.p = {
      isP: true,
      x,
      y,
      z: 0,
      px: x,
      py: y,
      pz: 0,
      vx: 0,
      vy: 0,
      vz: 0,
      r: 13,
      h: 52,
      hp: 1,
      res: this.c.cls === "bladeweaver" ? 0 : 100,
      sta: P_MAXSTA,
      aim: Math.PI / 2,
      face: 1,
      back: false,
      mv: 0,
      ph: 0,
      state: "idle",
      st: 0,
      inv: 0,
      cds: [0, 0, 0, 0, 0, 0],
      cdm: [1, 1, 1, 1, 1, 1],
      gcd: 0,
      gcdm: 1,
      charges: 2,
      combo: 0,
      comboT: 0,
      atk: -1,
      atkD: 0.3,
      swing: 1,
      cast: 0,
      buf: null,
      shield: 0,
      shieldT: 0,
      potQ: 0,
      potE: 0,
      dashCd: 0,
      cape: [],
      hits: 0,
      bolts: 0,
      coil: 0,
      souls: 0,
      soulT: 0,
      rebirth: 0,
      bulwark: 0,
      star: 0,
      orbT: 0,
      tempest: 0,
      whirl: 0,
      vanish: 0,
      sure: false,
      amb: 0,
      rip: 0,
      hurtT: 9,
      lastDmg: 0,
      cataT: 0,
    };
    for (let i = 0; i < 6; i++) this.p.cape.push({ x, y, z: 40 - i * 6.4 });
  }
  recalc() {
    const b = { crit: 0, haste: 0, leech: 0, speed: 0, dmg: 0 },
      B = this.buffs || (this.buffs = {});
    if (B.oath) {
      b.haste += 25;
      b.leech += 12;
      b.dmg += 15;
    }
    if (B.vanish) b.speed += 40;
    if (B.elixir) {
      b.dmg += 15;
      b.haste += 10;
    }
    if (this.p && this.p.souls) b.dmg += this.p.souls * 3;
    if (B.shrine) {
      b.speed += 12;
    }
    const old = this.s ? this.s.hp : 0;
    this.s = computeStats(this.c, b);
    if (this.p) {
      if (old && this.s.hp !== old) this.p.hp = Math.min(this.s.hp, this.p.hp * (this.s.hp > old ? this.s.hp / old : 1));
      this.p.hp = Math.min(this.p.hp, this.s.hp);
    }
  }
  tal(id) {
    return this.c.tal[id] || 0;
  }
  after(t, fn) {
    this.timers.push({ t, fn });
  }
  buff(k, t) {
    this.buffs[k] = Math.max(this.buffs[k] || 0, t);
    this.recalc();
    this.changed();
  }
  pan(x) {
    return this.view ? clamp((x - this.view.cx) / 700, -0.8, 0.8) : 0;
  }
  sfx(n, o, v = 1) {
    const d = o ? hyp(o.x - this.p.x, o.y - this.p.y) : 0;
    if (d > 1100) return;
    this.snd.play(n, o ? this.pan(o.x) : 0, v * clamp(1.15 - d / 1000, 0.1, 1));
  }

  /* ---- fixed step ---- */
  step(dt) {
    const p = this.p;
    if (!p || !this.world) return;
    this.tick++;
    p.px = p.x;
    p.py = p.y;
    p.pz = p.z;
    for (const e of this.enemies) {
      e.px = e.x;
      e.py = e.y;
      e.pz = e.z;
      if (e.segs)
        for (const s of e.segs) {
          s.px = s.x;
          s.py = s.y;
          s.pz = s.z;
        }
    }
    for (const b of this.bots) {
      b.px = b.x;
      b.py = b.y;
    }
    for (const s of this.shots) {
      s.px = s.x;
      s.py = s.y;
      s.pz = s.z;
    }
    this.net.step(dt);
    this.time += dt;
    this.day = this.net.on ? (Date.now() / 1000 / DAY_LEN) % 1 : (this.day + dt / DAY_LEN) % 1;
    this.c.played += dt;
    this.combat = Math.max(0, this.combat - dt);
    this.heat = damp(this.heat, this.combat > 0 ? (this.sig.boss.v ? 1 : 0.55) : 0, 0.8, dt);
    this.snd.heat = this.heat;
    for (let i = this.timers.length - 1; i >= 0; i--) {
      const t = this.timers[i];
      if (!t) continue;
      t.t -= dt;
      if (t.t <= 0) {
        this.timers.splice(i, 1);
        t.fn();
        if (!this.p || this.p !== p) return;
      }
    }
    this.stepPlayer(dt);
    this.stepEnemies(dt);
    this.stepBots(dt);
    this.stepShots(dt);
    this.stepTeles(dt);
    this.stepZones(dt);
    this.stepItems(dt);
    if (this.rift) this.stepRift(dt);
    if (this.tick % 20 === 0) this.manage();
    if (this.tick % 9 === 0) this.scan();
    this.chatter(dt);
    this.saveT += dt;
    if (this.saveT > 6) {
      this.saveT = 0;
      this.persist();
    }
    this.cloudT += dt;
    if (this.cloudT > 30) {
      this.cloudT = 0;
      this.persist();
      this.saves.sync();
    }
    if (this.c.played > (this.bakAt || 0)) {
      if (this.bakAt) this.saves.backup("Auto, every 10 minutes");
      this.bakAt = this.c.played + 600;
    }
  }
  /* Moves with sliding collision against terrain edges and props. */
  move(e, dx, dy, ghost) {
    const w = this.world;
    if (e.puppet) {
      if (this.net.mp) this.net.hit(e, 0, { dx, dy });
      return;
    }
    let x = e.x + dx,
      y = e.y + dy;
    const m = e.r * 0.7;
    for (let k = 0; k < 2; k++) {
      const s = w.solid(x, y);
      if (s >= m) break;
      const gx = (w.solid(x + 4, y) - w.solid(x - 4, y)) / 8,
        gy = (w.solid(x, y + 4) - w.solid(x, y - 4)) / 8,
        l = hyp(gx, gy) || 1,
        push = Math.min(12, (m - s) / Math.max(0.35, l));
      x += (gx / l) * push;
      y += (gy / l) * push;
    }
    if (w.solid(x, y) < 0) {
      x = e.x;
      y = e.y;
      if (w.solid(x, y) < 0 && w.kind === "reach") {
        const r = hyp(x, y) || 1;
        x -= (x / r) * 4;
        y -= (y / r) * 4;
      }
    }
    /* Slide along edges instead of sticking, and keep sliding the same way through small bays in the rim. */
    if (e.isP && !ghost) {
      const want = hyp(dx, dy),
        s = w.solid(e.x + dx, e.y + dy);
      if (e.slideT > 0) e.slideT -= STEP;
      if (want > 0.01 && s < m && hyp(x - e.x, y - e.y) < want * 0.6) {
        const gx = w.solid(e.x + 5, e.y) - w.solid(e.x - 5, e.y),
          gy = w.solid(e.x, e.y + 5) - w.solid(e.x, e.y - 5),
          l = hyp(gx, gy) || 1,
          tx = -gy / l,
          ty = gx / l,
          along = (dx * tx + dy * ty) / want;
        if (Math.abs(along) > 0.2) {
          e.slideS = Math.sign(along);
          e.slideT = 0.3;
        } else if (!(e.slideT > 0)) e.slideS = 0;
        if (e.slideS && along * e.slideS > -0.4) {
          const v = want * clamp(0.4 + along * e.slideS, 0.3, 0.85) * e.slideS,
            nx = e.x + tx * v + (gx / l) * 0.6,
            ny = e.y + ty * v + (gy / l) * 0.6;
          if (w.solid(nx, ny) > m * 0.55) {
            x = nx;
            y = ny;
            e.slideT = Math.max(e.slideT, 0.2);
          }
        }
      }
    }
    if (!ghost) {
      const cs = w.collidersAt(x, y);
      if (cs)
        for (const c of cs) {
          const ax = x - c.x,
            ay = y - c.y,
            rr0 = c.r + e.r * 0.72,
            dd = ax * ax + ay * ay;
          if (dd < rr0 * rr0 && dd > 0.01) {
            const l = Math.sqrt(dd);
            x = c.x + (ax / l) * rr0;
            y = c.y + (ay / l) * rr0;
          }
        }
    }
    e.x = x;
    e.y = y;
  }

  /* ---- player ---- */
  stepPlayer(dt) {
    const p = this.p,
      s = this.s,
      c = this.c,
      I = this.input,
      B = this.buffs;
    for (const k in B) {
      B[k] -= dt;
      if (B[k] <= 0) {
        delete B[k];
        this.recalc();
        this.changed();
      }
    }
    if (p.soulT > 0) {
      p.soulT -= dt;
      if (p.soulT <= 0) {
        p.souls = 0;
        this.recalc();
      }
    }
    for (const k of ["inv", "gcd", "potQ", "potE", "dashCd", "rebirth", "bulwark", "rip", "amb"]) if (p[k] > 0) p[k] -= dt;
    p.hurtT += dt;
    for (let i = 0; i < 6; i++)
      if (p.cds[i] > 0) {
        p.cds[i] -= dt;
        if (p.cds[i] <= 0 && CLASSES[c.cls].abilities[i] === "step" && p.charges < 2) {
          p.charges++;
          if (p.charges < 2) p.cds[i] = p.cdm[i];
        }
      }
    if (p.state === "dead") {
      p.st += dt;
      return;
    }
    /* resources */
    const regen = this.combat > 0 ? 1 : 3.2;
    p.hp = Math.min(s.hp, p.hp + s.regen * regen * dt);
    if (c.cls === "bladeweaver") {
      if (this.combat <= 0) p.res = Math.max(0, p.res - 5 * dt);
    } else if (c.cls === "pyromancer") p.res = Math.min(100, p.res + 7.5 * (1 + this.tal("furnace") * 0.12) * dt);
    else p.res = Math.min(100, p.res + 15 * dt);
    p.sta = Math.min(P_MAXSTA, p.sta + 27 * (1 + this.tal("fleet") * 0.06) * dt);
    if (p.shieldT > 0) {
      p.shieldT -= dt;
      if (p.shieldT <= 0) this.endShield();
    }
    /* aim */
    const mv = I.moveVec(),
      A = I.aimVec(p);
    if (A) p.aim = A.a;
    else if (hyp(mv.x, mv.y) > 0.1 && p.atk < 0) p.aim = Math.atan2(mv.y, mv.x);
    if (p.state !== "dash" && (p.atk >= 0 || !this.touch || hyp(mv.x, mv.y) < 0.1)) {
      const cx = Math.cos(p.aim);
      if (Math.abs(cx) > 0.12) p.face = cx > 0 ? 1 : -1;
      p.back = Math.sin(p.aim) < -0.42;
    } else if (hyp(mv.x, mv.y) > 0.1) {
      if (Math.abs(mv.x) > 0.12) p.face = mv.x > 0 ? 1 : -1;
      p.back = mv.y < -0.42;
    }
    /* states */
    let spd = s.speed,
      ax = mv.x,
      ay = mv.y;
    if (p.state === "dash") {
      p.st += dt;
      const k = p.st / 0.24;
      this.move(p, p.dx * 790 * dt * (k > 0.7 ? 0.6 : 1), p.dy * 790 * dt * (k > 0.7 ? 0.6 : 1));
      p.vx = p.dx * spd;
      p.vy = p.dy * spd;
      if (this.tal("shockstep"))
        this.near(p.x, p.y, 44, (e) => {
          if (p.dashHit.has(e)) return;
          p.dashHit.add(e);
          this.hit(e, { c: 1.2, stun: 0.8, ang: p.aim, kind: "phys" });
        });
      if (this.tal("blazestep") && this.tick % 5 === 0)
        this.zones.push({ x: p.x, y: p.y, r: 34, t: 0, dur: 2.6, every: 0.4, next: 0, c: 0.35, kind: "fire", burn: true });
      if (this.tick % 2 === 0) this.view.ghost(p);
      if (p.st >= 0.24) p.state = "idle";
    } else if (p.state === "leap") {
      p.st += dt;
      const t = clamp(p.st / p.leapD, 0, 1),
        e = easeInOut(t);
      const nx = lerp(p.lx, p.tx, e),
        ny = lerp(p.ly, p.ty, e);
      this.move(p, nx - p.x, ny - p.y, true);
      p.z = Math.sin(t * Math.PI) * 92;
      if (this.tick % 2 === 0) this.view.ghost(p);
      if (t >= 1) {
        p.z = 0;
        p.state = "idle";
        this.leapLand();
      }
    } else if (p.state === "thousand") {
      this.stepThousand(dt);
    } else {
      if (p.atk >= 0) spd *= p.whirl > 0 ? 0.9 : 0.78;
      if (this.input.locked()) {
        ax = ay = 0;
      }
      const tx = ax * spd,
        ty = ay * spd;
      p.vx = damp(p.vx, tx, 18, dt);
      p.vy = damp(p.vy, ty, 18, dt);
      if (Math.abs(p.vx) + Math.abs(p.vy) > 1) this.move(p, p.vx * dt, p.vy * dt);
      const sp = hyp(p.vx, p.vy);
      p.mv = damp(p.mv, clamp(sp / 150, 0, 1), 14, dt);
      p.ph += sp * dt * 0.052 * (Math.cos(Math.atan2(p.vy, p.vx)) * p.face < -0.3 ? -1 : 1);
      if (sp > 120 && this.tick % 16 === 0)
        this.fx.smoke(p.x - p.vx * 0.05, p.y, 1, 1, this.world.kind === "rift" ? "#6a5a80" : "#8a7d6a", {
          s: 9,
          a: 0.22,
          life: 0.5,
          up: 0.3,
        });
    }
    if (p.atk >= 0) {
      p.atk += dt / p.atkD;
      if (p.atk >= 1) p.atk = -1;
    }
    p.cast = damp(p.cast, p.castT > 0 ? 1 : 0, 16, dt);
    if (p.castT > 0) p.castT -= dt;
    if (p.comboT > 0) {
      p.comboT -= dt;
      if (p.comboT <= 0) p.combo = 0;
    }
    this.capeStep(p, dt);
    /* channels and orbiters */
    if (p.whirl > 0) this.stepWhirl(dt);
    if (p.tempest > 0) this.stepTempest(dt);
    if (p.cataT > 0) this.stepCata(dt);
    if (s.uniq.constellation) this.stepStars(dt);
    if (p.shieldT > 0 && this.c.cls === "pyromancer") {
      p.wardT = (p.wardT || 0) - dt;
      if (p.wardT <= 0) {
        p.wardT = 0.4;
        this.near(p.x, p.y, 92, (e) => this.hit(e, { c: 0.35, kind: "fire", burn: 0.3, quiet: true }));
      }
    }
    /* input */
    if (this.sig.modal.v || this.input.locked()) return;
    const want = I.pollCast();
    if (want) p.buf = { ...want, t: 0.22 };
    if (p.buf) {
      p.buf.t -= dt;
      if (this.tryCast(p.buf.i, p.buf.aim)) p.buf = null;
      else if (p.buf.t <= 0) p.buf = null;
    }
    if (!p.buf && I.held(0)) this.tryCast(0);
    if (I.take("dash")) p.dashBuf = 0.18;
    if (p.dashBuf > 0) {
      p.dashBuf -= dt;
      if (this.dash(mv)) p.dashBuf = 0;
    }
    if (I.take("potQ")) this.potion("hp");
    if (I.take("potE")) this.potion("en");
    if (I.take("act")) this.interact();
    if (I.take("tab")) this.cycleTarget();
  }
  capeStep(p, dt) {
    const n = p.cape.length,
      a = p.cape[0],
      back = p.back ? 1 : -1;
    a.x = p.x - p.face * 3;
    a.y = p.y + (p.back ? 1.5 : -1.5);
    a.z = 41 + p.z;
    const wind = Math.sin(this.time * 2.1) * 8 + 10;
    for (let i = 1; i < n; i++) {
      const q = p.cape[i],
        o = p.cape[i - 1];
      q.vx = (q.vx || 0) * 0.86;
      q.vz = (q.vz || 0) * 0.88;
      q.vy = (q.vy || 0) * 0.86;
      q.vz -= 720 * dt;
      q.vx += (Math.sin(this.time * 5 + i) * 26 - p.face * wind) * dt * 5;
      q.x += q.vx * dt;
      q.y += q.vy * dt;
      q.z += q.vz * dt;
      let dx = q.x - o.x,
        dy = q.y - o.y,
        dz = q.z - o.z;
      const l = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1,
        L = 6.7,
        ox = q.x,
        oy = q.y,
        oz = q.z;
      q.x = o.x + (dx / l) * L;
      q.y = o.y + (dy / l) * L;
      q.z = Math.max(2, o.z + (dz / l) * L);
      q.vx += ((q.x - ox) / dt) * 0.55;
      q.vy += ((q.y - oy) / dt) * 0.55;
      q.vz += ((q.z - oz) / dt) * 0.55;
      q.vx = clamp(q.vx, -420, 420);
      q.vy = clamp(q.vy, -420, 420);
      q.vz = clamp(q.vz, -420, 420);
    }
  }
  dash(mv) {
    const p = this.p;
    if (p.sta < DASH_COST || p.dashCd > 0 || p.state !== "idle") return false;
    let a = p.aim;
    if (hyp(mv.x, mv.y) > 0.15) a = Math.atan2(mv.y, mv.x);
    p.sta -= DASH_COST;
    p.state = "dash";
    p.st = 0;
    p.dx = Math.cos(a);
    p.dy = Math.sin(a);
    p.inv = Math.max(p.inv, 0.34);
    p.dashCd = 0.42;
    p.dashHit = new Set();
    p.atk = -1;
    if (Math.abs(p.dx) > 0.15) p.face = p.dx > 0 ? 1 : -1;
    p.back = p.dy < -0.5;
    this.sfx("dash");
    this.fx.smoke(p.x, p.y, 4, 6, "#b9b2a6", { s: 13, a: 0.35, life: 0.5, up: 0.4 });
    this.fx.push(a, 7);
    const U = this.s.uniq;
    if (U.timeweaver) {
      for (let i = 1; i < 6; i++) p.cds[i] = Math.max(0, p.cds[i] - 1.2);
      this.fx.ring(p.x, p.y, 8, 46, 0.35, "#8ad8ff", 5);
    }
    if (U.phantom) {
      const x = p.x,
        y = p.y;
      this.zones.push({ x, y, r: 1, t: 0, dur: 0.7, every: 9, next: 9, c: 0, kind: "phantom" });
      this.after(0.7, () => {
        this.explode(x, y, 105, { c: 1.8, kind: "shadow" }, "#a673ff");
      });
    }
    if (this.tal("echo")) this.zones.push({ x: p.x, y: p.y, r: 1, t: 0, dur: 3, every: 0.45, next: 0.2, c: 0, kind: "echo", face: p.face });
    return true;
  }
  potion(k) {
    const p = this.p,
      c = this.c;
    const slot = k === "hp" ? "potQ" : "potE";
    if (p[slot] > 0) return;
    if (c.pots[k] <= 0) {
      this.toast(k === "hp" ? "No health potions. Sefa sells them in town." : "No elixirs. Sefa sells them in town.", "warn");
      this.snd.play("deny");
      p[slot] = 0.5;
      return;
    }
    if (k === "hp" && p.hp >= this.s.hp * 0.995) {
      p[slot] = 0.3;
      return;
    }
    c.pots[k]--;
    p[slot] = k === "hp" ? 10 : 18;
    this.snd.play("potion");
    if (k === "hp") {
      this.heal(this.s.hp * 0.45);
      this.fx.burst(p.x, p.y, 26, 16, "#ff5a6a", { sp: 70, g: -60, up: 90, s: 8 });
    } else {
      p.res = c.cls === "bladeweaver" ? Math.min(100, p.res + 60) : 100;
      p.sta = P_MAXSTA;
      this.buff("elixir", 8);
      this.fx.burst(p.x, p.y, 26, 16, "#5ab8ff", { sp: 70, g: -60, up: 90, s: 8 });
    }
    this.changed();
    this.persist();
  }
  heal(v, quiet) {
    const p = this.p;
    if (p.state === "dead") return;
    const h = Math.min(this.s.hp - p.hp, v);
    if (h <= 0) return;
    p.hp += h;
    if (!quiet && h > this.s.hp * 0.015) this.fx.text(p.x, p.y, 58, "+" + fmt(h), "heal");
  }

  /* ---- targeting ---- */
  alive(e) {
    return e && !e.dead && e.state !== "gone";
  }
  target() {
    const e = this.tid && this.enemies.find((x) => x.id === this.tid);
    return this.alive(e) ? e : null;
  }
  pickTarget(range, aim) {
    let b = null,
      m = 1e9;
    const p = this.p;
    for (const e of this.enemies) {
      if (!this.alive(e) || e.hidden || !this.view.onScreen(e)) continue;
      const d = hyp(e.x - p.x, e.y - p.y) - e.r;
      if (d > range) continue;
      let w = d;
      if (aim !== undefined) {
        const off = Math.abs(angDiff(aim, Math.atan2(e.y - p.y, e.x - p.x)));
        if (off > 1.1) continue;
        w += off * 160;
      }
      if (e.id === this.tid) w -= 90;
      if (w < m) {
        m = w;
        b = e;
      }
    }
    return b;
  }
  cycleTarget() {
    const p = this.p,
      L = this.enemies
        .filter((e) => this.alive(e) && !e.hidden && hyp(e.x - p.x, e.y - p.y) < 720)
        .sort((a, b) => hyp(a.x - p.x, a.y - p.y) - hyp(b.x - p.x, b.y - p.y));
    if (!L.length) {
      this.setTarget(null);
      return;
    }
    const i = L.findIndex((e) => e.id === this.tid);
    this.setTarget(L[(i + 1) % L.length]);
    this.snd.play("click");
  }
  setTarget(e) {
    this.tid = e ? e.id : null;
    this.syncTarget();
  }
  syncTarget() {
    const e = this.target();
    this.sig.target.set(e ? { id: e.id, name: e.name, level: e.level, elite: e.elite, boss: !!e.boss } : null);
  }

  /* ---- casting ---- */
  tryCast(i, aim) {
    const p = this.p,
      c = this.c,
      id = CLASSES[c.cls].abilities[i],
      ab = ABILITIES[id];
    if (!ab || p.state !== "idle") return false;
    if (c.level < ab.lvl) {
      if (!p.lockT || this.time - p.lockT > 1.5) {
        p.lockT = this.time;
        this.toast(`${ab.name} unlocks at level ${ab.lvl}`, "warn");
      }
      return true;
    }
    if (p.gcd > 0) return false;
    const multi = id === "step" && this.tal("doublestep");
    if (multi ? p.charges <= 0 : p.cds[i] > 0) return false;
    let cost = ab.cost;
    if (id === "whirl" && this.tal("reign") && this.buffs.oath) cost = 0;
    if (p.res < cost) {
      if (!p.oomT || this.time - p.oomT > 1.2) {
        p.oomT = this.time;
        this.fx.text(p.x, p.y, 60, "Not enough " + CLASSES[c.cls].res, "info");
        this.snd.play("deny");
      }
      return !ab.basic;
    }
    /* aim: explicit drag > mouse > auto-target */
    const range = ab.range || (c.cls === "bladeweaver" ? 220 : 560);
    let a = p.aim,
      tx,
      ty;
    const soft = this.target();
    if (aim) {
      a = aim.a;
      const r = ab.range ? ab.range * aim.k : 220;
      tx = p.x + Math.cos(a) * r;
      ty = p.y + Math.sin(a) * r;
    } else if (!this.touch) {
      const m = this.input.mouseWorld();
      a = Math.atan2(m.y - p.y, m.x - p.x);
      tx = m.x;
      ty = m.y;
      if (soft && soft !== p) {
        const ta = Math.atan2(soft.y - p.y, soft.x - p.x);
        if (Math.abs(angDiff(a, ta)) < 0.3 && dist(p, soft) < range + 60) a = ta;
      }
    } else {
      const t = (soft && dist(p, soft) < range + soft.r + 80 ? soft : null) || this.pickTarget(range + 60);
      if (t) {
        const lead = ab.basic || ab.aim === "dir" ? clamp(dist(p, t) / 620, 0, 0.5) : 0;
        tx = t.x + (t.vx || 0) * lead;
        ty = t.y + (t.vy || 0) * lead;
        a = Math.atan2(ty - p.y, tx - p.x);
        if (!soft) this.setTarget(t);
      } else {
        tx = p.x + Math.cos(a) * range * 0.6;
        ty = p.y + Math.sin(a) * range * 0.6;
      }
    }
    if (ab.range) {
      const d = hyp(tx - p.x, ty - p.y);
      if (d > ab.range) {
        tx = p.x + ((tx - p.x) / d) * ab.range;
        ty = p.y + ((ty - p.y) / d) * ab.range;
      }
    }
    p.aim = a;
    if (Math.abs(Math.cos(a)) > 0.1) p.face = Math.cos(a) > 0 ? 1 : -1;
    p.back = Math.sin(a) < -0.42;
    p.res -= cost;
    const cd = ab.cd * (ab.basic ? 1 / (1 + this.s.haste / 100) : 1 - this.s.cdr);
    if (multi) {
      p.charges--;
      if (p.cds[i] <= 0) {
        p.cds[i] = cd;
        p.cdm[i] = cd;
      }
    } else {
      p.cds[i] = cd;
      p.cdm[i] = cd;
    }
    p.gcd = p.gcdm = ab.basic ? Math.min(cd * 0.85, 0.26) : GCD / (1 + this.s.haste / 200);
    if (this.net.mp) this.net.cast(i, a, tx, ty, this.talBits());
    if (id !== "vanish" && this.buffs.vanish) this.breakVanish();
    this.useAbility(id, a, tx, ty);
    if (!ab.basic && this.s.uniq.echo && chance(0.25) && id !== "vanish" && id !== "oath") {
      this.after(0.2, () => {
        if (p.state !== "dead" && p.state !== "leap") this.useAbility(id, a, tx, ty, true);
      });
      this.fx.text(p.x, p.y, 66, "Echo", "info");
    }
    return true;
  }
  swingAnim(d, both) {
    const p = this.p;
    p.atk = 0;
    p.atkD = d;
    p.swing = -p.swing;
    p.both = both;
  }
  breakVanish() {
    delete this.buffs.vanish;
    this.p.amb = 0.45;
    this.p.sure = true;
    this.recalc();
    this.changed();
  }
  orb() {
    const p = this.p;
    return { x: p.x + Math.cos(p.aim) * 20, y: p.y + Math.sin(p.aim) * 14, z: 30 };
  }
  area() {
    return this.s.uniq.colossus ? 1.2 : 1;
  }
  useAbility(id, a, tx, ty, echo) {
    const p = this.p,
      s = this.s,
      K = this.area(),
      F = this.fx,
      t = (n) => this.tal(n);
    switch (id) {
      case "twinfang": {
        const fin = p.combo === 2;
        p.combo = (p.combo + 1) % 3;
        p.comboT = 1.1;
        this.swingAnim(fin ? 0.34 : 0.26, fin);
        this.sfx("swing");
        if (hyp(p.vx, p.vy) < 60) {
          p.vx += Math.cos(a) * 150;
          p.vy += Math.sin(a) * 150;
        }
        const range = (fin ? 104 : 90) * K,
          arc = fin ? 1.45 : 1.0;
        F.slash(p.x, p.y, 26, a, range, arc * 1.12, fin ? 0.26 : 0.2, this.buffs.oath ? "#ff5a5a" : "#9adcff", p.swing, fin ? 1.5 : 1);
        this.after(0.06, () => {
          const n = this.arcHit(p.x, p.y, a, range, arc, {
            c: fin ? 1.65 : 1,
            kind: "phys",
            kb: fin ? 90 : 34,
            heavy: fin,
            bleed: t("serrated") * 0.12,
          });
          if (n) {
            p.res = Math.min(100, p.res + 7 * Math.min(n, 3));
            if (fin) F.shake(0.16);
          }
        });
        break;
      }
      case "crescent": {
        this.swingAnim(0.3, true);
        this.sfx("wave");
        const n = t("tricrescent") ? 3 : 1;
        for (let i = 0; i < n; i++)
          this.shoot({
            a: a + (i - (n - 1) / 2) * 0.32,
            spd: 640,
            r: 34 * K,
            life: 0.85,
            fx: "crescent",
            c: i === (n - 1) / 2 ? 1.75 : 1.31,
            pierce: 99,
            kb: 60,
            kind: "phys",
            col: this.buffs.oath ? "#ff6a6a" : "#7fd0ff",
          });
        F.push(a, 5);
        break;
      }
      case "whirl":
        p.whirl = 1.2 * (t("cyclone") ? 1.5 : 1);
        p.whirlT = 0;
        p.atk = 0;
        p.atkD = p.whirl;
        p.both = true;
        this.sfx("whirl");
        this.snd.play("swing");
        break;
      case "leap": {
        p.state = "leap";
        p.st = 0;
        p.lx = p.x;
        p.ly = p.y;
        const w = this.world;
        for (let k = 0; k < 14 && w.solid(tx, ty) < 14; k++) {
          tx = lerp(tx, p.x, 0.12);
          ty = lerp(ty, p.y, 0.12);
        }
        p.tx = tx;
        p.ty = ty;
        p.leapD = clamp(hyp(tx - p.x, ty - p.y) / 760, 0.26, 0.48);
        p.inv = Math.max(p.inv, p.leapD);
        p.castT = p.leapD;
        this.sfx("leap");
        F.smoke(p.x, p.y, 2, 9, "#b9b2a6", { s: 15, a: 0.4 });
        F.ring(p.x, p.y, 10, 60, 0.3, "#ffd9a0", 6);
        break;
      }
      case "oath":
        this.buff("oath", 7);
        p.castT = 0.35;
        this.sfx("oath");
        F.ring(p.x, p.y, 12, 130, 0.5, "#ff3a4a", 12);
        F.burst(p.x, p.y, 22, 34, "#ff3a4a", { sp: 150, up: 200, s: 10 });
        F.flash(p.x, p.y, 26, 130, "#ff3a4a", 0.4, 0.8);
        break;
      case "tempest":
        p.tempest = 8;
        p.tempT = 0;
        p.tempL = 0;
        p.castT = 0.4;
        this.ult("#8fb4ff");
        break;
      case "bolt": {
        this.swingAnim(0.24);
        this.sfx("bolt");
        const o = this.orb();
        p.bolts++;
        this.shoot({
          a,
          spd: 680,
          r: 9,
          life: 0.95,
          fx: "bolt",
          c: 0.95,
          kind: "fire",
          kb: 24,
          burn: 0.2,
          col: "#ff9a3a",
          o,
          mana: 3 + t("furnace"),
        });
        F.flash(o.x, o.y, o.z, 26, "#ffb24a", 0.1, 0.8);
        if (t("comet") && p.bolts % 4 === 0) this.after(0.08, () => this.fireball(a, true));
        break;
      }
      case "fireball":
        this.swingAnim(0.34);
        this.fireball(a);
        break;
      case "ring": {
        p.castT = 0.3;
        this.sfx("ring");
        const r = 190 * K;
        F.ring(p.x, p.y, 20, r, 0.42, "#ff8a2a", 26);
        F.ring(p.x, p.y, 10, r * 0.86, 0.5, "#ffe08a", 9);
        F.flash(p.x, p.y, 20, r, "#ff8a2a", 0.36);
        F.shake(0.25);
        for (let i = 0; i < 40; i++) {
          const q = (i / 40) * TAU;
          F.add(
            p.x,
            p.y,
            8,
            Math.cos(q) * 430,
            Math.sin(q) * 430,
            rnd(20, 90),
            rnd(0.35, 0.6),
            17,
            2,
            Art.spark(i % 2 ? "#ff7a1a" : "#ffc04a"),
            { drag: 2.6 }
          );
        }
        this.near(p.x, p.y, r, (e) => this.hit(e, { c: 1.9, kind: "fire", kb: 260, ang: Math.atan2(e.y - p.y, e.x - p.x), burn: 0.5 }));
        break;
      }
      case "meteor":
        p.castT = 0.35;
        this.meteor(tx, ty, 130 * K, 4.2, true);
        if (t("twinmeteor")) this.after(0.5, () => this.meteor(tx + rnd(-46, 46), ty + rnd(-46, 46), 130 * K, 4.2, true));
        break;
      case "ward":
        p.shield = s.hp * 0.28;
        p.shieldM = p.shield;
        p.shieldT = 6;
        p.castT = 0.35;
        this.sfx("ward");
        F.ring(p.x, p.y, 10, 95, 0.45, "#ffc46a", 14);
        F.flash(p.x, p.y, 28, 110, "#ffc46a", 0.35);
        this.changed();
        break;
      case "cataclysm":
        p.cataT = 5;
        p.cataN = 0;
        p.cataX = tx;
        p.cataY = ty;
        p.castT = 0.8;
        this.ult("#ff5a1a");
        break;
      case "knives": {
        this.swingAnim(0.2);
        this.sfx("knives");
        for (let i = -1; i <= 1; i += 2)
          this.shoot({
            a: a + i * 0.045,
            spd: 860,
            r: 9,
            life: 0.52,
            fx: "knife",
            c: 0.55,
            kind: "shadow",
            kb: 12,
            poison: t("toxic") * 0.07,
            col: "#c8a8ff",
            en: 2,
            bounce: t("ricochet") ? 2 : 0,
            off: i * 6,
          });
        break;
      }
      case "fan": {
        this.swingAnim(0.3, true);
        this.sfx("knives");
        this.snd.play("wave");
        const full = t("bloom"),
          n = full ? 16 : 7;
        for (let i = 0; i < n; i++)
          this.shoot({
            a: full ? a + (i / n) * TAU : a + (i - 3) * 0.17,
            spd: 720,
            r: 10,
            life: 0.56,
            fx: "vknife",
            c: 0.75,
            kind: "shadow",
            kb: 30,
            poison: 1,
            pierce: 2,
            col: "#8aff7a",
          });
        break;
      }
      case "step":
        this.shadowstep(tx, ty);
        break;
      case "snare":
        this.swingAnim(0.3);
        this.sfx("knives");
        this.zones.push({ x: tx, y: ty, r: 92 * K, t: 0, dur: 7, every: 9, next: 9, c: 0, kind: "snare", arm: 0.35, sx: p.x, sy: p.y });
        break;
      case "vanish":
        this.buffs.vanish = 3;
        this.recalc();
        this.changed();
        p.sure = false;
        this.sfx("vanish");
        F.smoke(p.x, p.y, 14, 26, "#4a4470", { s: 26, a: 0.8, sp: 130, life: 0.8 });
        for (const e of this.enemies)
          if (e.tgt === p && !e.boss) {
            e.tgt = null;
            e.state = "idle";
            e.alert = 0;
          }
        break;
      case "thousand": {
        p.state = "thousand";
        p.st = 0;
        p.cuts = 12 + (t("thousandfold") ? 8 : 0);
        p.cutT = 0;
        p.ox = p.x;
        p.oy = p.y;
        p.inv = 99;
        this.ult("#b06aff");
        break;
      }
      default:
        break;
    }
  }
  ult(col) {
    const p = this.p,
      F = this.fx;
    this.sfx("ult");
    F.shake(0.5);
    F.ring(p.x, p.y, 20, 260, 0.7, col, 22);
    F.ring(p.x, p.y, 10, 170, 0.5, "#ffffff", 7);
    F.flash(p.x, p.y, 28, 260, col, 0.55);
    F.burst(p.x, p.y, 20, 60, col, { sp: 320, up: 260, s: 13, life: 0.9 });
    this.slow = 0.28;
    this.slowK = 0.35;
  }
  fireball(a, free) {
    const n = this.tal("trinity") ? 3 : 1;
    this.sfx("fireball");
    const o = this.orb();
    this.fx.flash(o.x, o.y, o.z, 50, "#ff8a2a", 0.16);
    if (!free) this.fx.push(a + Math.PI, 5);
    for (let i = 0; i < n; i++)
      this.shoot({
        a: a + (i - (n - 1) / 2) * 0.26,
        spd: 540,
        r: 15,
        life: 1.15,
        fx: "fireball",
        c: 0,
        kind: "fire",
        col: "#ff7a1a",
        o,
        boom: { r: 88 * this.area(), c: n > 1 ? 1.4 : 2, burn: 0.8, kb: 90, heavy: true },
      });
  }
  meteor(x, y, r, c, big) {
    this.teles.push({
      mine: true,
      shape: "circle",
      x,
      y,
      r,
      t: 0,
      dur: big ? 0.75 : 0.55,
      col: "#ff8a2a",
      fall: true,
      big,
      fire: () => {
        this.fx.shake(big ? 0.55 : 0.28);
        this.sfx(big ? "meteor" : "explode", { x, y });
        this.explode(x, y, r, { c, kind: "fire", stun: big ? 0.8 : 0, burn: 0.8, kb: 120, heavy: true }, "#ff7a1a", big);
        if (big && this.tal("molten"))
          this.zones.push({ x, y, r: r * 0.86, t: 0, dur: 4, every: 0.5, next: 0.3, c: 0.45, kind: "lava", burn: true });
      },
    });
  }
  shadowstep(tx, ty) {
    const p = this.p,
      F = this.fx;
    let e = this.target();
    if (!e || dist(p, e) > 420) {
      let m = 130 * 130;
      e = null;
      for (const q of this.enemies) {
        if (!this.alive(q) || q.hidden) continue;
        const dd = d2(q.x, q.y, tx, ty);
        if (dd < m) {
          m = dd;
          e = q;
        }
      }
    }
    const x0 = p.x,
      y0 = p.y;
    let x = tx,
      y = ty;
    if (e) {
      const a = Math.atan2(e.y - p.y, e.x - p.x);
      x = e.x + Math.cos(a) * (e.r + 22);
      y = e.y + Math.sin(a) * (e.r + 22);
      if (this.world.solid(x, y) < 12) {
        x = e.x - Math.cos(a) * (e.r + 22);
        y = e.y - Math.sin(a) * (e.r + 22);
      }
      p.aim = Math.atan2(e.y - y, e.x - x);
    }
    for (let k = 0; k < 16 && this.world.solid(x, y) < 12; k++) {
      x = lerp(x, x0, 0.12);
      y = lerp(y, y0, 0.12);
    }
    this.view.ghost(p);
    F.smoke(x0, y0, 16, 12, "#5a3f9c", { s: 20, a: 0.7 });
    for (let i = 1; i < 5; i++) this.view.ghost(p, lerp(x0, x, i / 5), lerp(y0, y, i / 5));
    p.x = p.px = x;
    p.y = p.py = y;
    p.inv = Math.max(p.inv, 0.28);
    p.vx = p.vy = 0;
    F.smoke(x, y, 16, 10, "#5a3f9c", { s: 18, a: 0.6 });
    F.flash(x, y, 24, 70, "#a673ff", 0.2);
    this.sfx("blink");
    for (const q of p.cape) {
      q.x = x;
      q.y = y;
    }
    this.swingAnim(0.24, true);
    F.slash(x, y, 26, p.aim, 88, 1.3, 0.22, "#c08aff", 1, 1.3);
    p.face = Math.cos(p.aim) >= 0 ? 1 : -1;
    const n = this.arcHit(x, y, p.aim, 96, 1.5, { c: 2.2, kind: "shadow", kb: 40, heavy: true });
    if (n) F.shake(0.2);
    if (e && this.tal("deathmark")) e.mark = 4;
    p.sure = true;
  }
  leapLand() {
    const p = this.p,
      F = this.fx,
      r = 122 * this.area();
    this.sfx("slam", p);
    F.shake(0.5);
    F.ring(p.x, p.y, 14, r * 1.15, 0.38, "#ffcf8a", 20);
    F.flash(p.x, p.y, 8, 120, "#ffb45a", 0.2);
    F.decal("crack", p.x, p.y, r * 0.8, "#ffb45a", 7);
    F.smoke(p.x, p.y, 2, 16, "#a89a84", { s: 24, a: 0.5, sp: 170, r: 20 });
    F.burst(p.x, p.y, 4, 18, "#c9b48a", { solid: true, sp: 260, up: 280, s: 7, life: 0.7 });
    let n = 0;
    this.near(p.x, p.y, r, (e) => {
      n++;
      this.hit(e, { c: 2.6, kind: "phys", stun: 1, kb: 90, ang: Math.atan2(e.y - p.y, e.x - p.x), heavy: true });
    });
    p.res = Math.min(100, p.res + 15);
    if (n >= 3 && this.tal("titan")) p.cds[3] *= 0.3;
    if (this.tal("aftershock")) {
      const x = p.x,
        y = p.y;
      this.after(0.45, () => {
        F.ring(x, y, 20, r * 1.6, 0.45, "#ff9a4a", 24);
        F.shake(0.3);
        this.sfx("slam", { x, y });
        this.near(x, y, r * 1.5, (e) => this.hit(e, { c: 1.8, kind: "phys", kb: 120, ang: Math.atan2(e.y - y, e.x - x) }));
      });
    }
  }
  stepWhirl(dt) {
    const p = this.p,
      r = 108 * this.area();
    p.whirl -= dt;
    p.whirlT -= dt;
    p.atk = Math.max(0, Math.min(0.99, p.atk));
    p.spin = (p.spin || 0) + dt * 21;
    if (this.tal("cyclone"))
      this.near(p.x, p.y, r * 2, (e) => {
        if (e.boss) return;
        const a = Math.atan2(p.y - e.y, p.x - e.x);
        this.move(e, Math.cos(a) * 135 * dt, Math.sin(a) * 135 * dt);
      });
    if (p.whirlT <= 0) {
      p.whirlT = 0.15 / (1 + this.s.haste / 200);
      this.fx.slash(p.x, p.y, 24, p.spin, r, 1.7, 0.2, this.buffs.oath ? "#ff5a5a" : "#b8e2ff", 1, 1.15);
      this.sfx("swing", null, 0.8);
      this.near(p.x, p.y, r, (e) => this.hit(e, { c: 0.55, kind: "phys", kb: 10, bleed: 0 }));
      this.fx.smoke(p.x, p.y, 1, 1, "#a89f90", { s: 14, a: 0.25, r: 50 });
    }
    if (p.whirl <= 0) {
      p.atk = -1;
      if (this.tal("reign") && this.buffs.oath) {
        this.fx.ring(p.x, p.y, 20, r * 1.5, 0.45, "#ff3a4a", 22);
        this.fx.burst(p.x, p.y, 20, 40, "#ff3a4a", { sp: 300 });
        this.sfx("explode");
        this.near(p.x, p.y, r * 1.45, (e) => this.hit(e, { c: 2, kind: "phys", kb: 60, heavy: true }));
      }
    }
  }
  stepTempest(dt) {
    const p = this.p,
      n = this.tal("endless") ? 10 : 6;
    p.tempest -= dt;
    p.tempT -= dt;
    p.tempL -= dt;
    p.tempA = (p.tempA || 0) + dt * 4.6;
    const r = 92 + Math.sin(this.time * 3) * 12;
    if (p.tempT <= 0) {
      p.tempT = 0.25;
      this.near(p.x, p.y, r + 44, (e) => this.hit(e, { c: 0.7 * (n / 6), kind: "phys", kb: 16, quiet: true }));
    }
    if (p.tempL <= 0) {
      p.tempL = 0.42;
      const L = this.enemies.filter((e) => this.alive(e) && !e.hidden && dist(e, p) < 360);
      if (L.length) {
        const e = pick(L),
          a = R() * TAU;
        this.shoot({
          a: Math.atan2(e.y - p.y - Math.sin(a) * r, e.x - p.x - Math.cos(a) * r),
          spd: 980,
          r: 13,
          life: 0.5,
          fx: "blade",
          c: 1.2,
          kind: "phys",
          kb: 30,
          col: "#a8c4ff",
          o: { x: p.x + Math.cos(a) * r, y: p.y + Math.sin(a) * r, z: 30 },
        });
      }
    }
  }
  stepCata(dt) {
    const p = this.p,
      max = 16 + (this.tal("rain") ? 8 : 0);
    p.cataT -= dt;
    p.cataN -= dt;
    if (p.cataN <= 0 && p.cataT > 0) {
      p.cataN = 5 / max;
      const a = R() * TAU,
        r = Math.sqrt(R()) * 250,
        L = this.enemies.filter((e) => this.alive(e) && !e.hidden && hyp(e.x - p.cataX, e.y - p.cataY) < 320);
      let x = p.cataX + Math.cos(a) * r,
        y = p.cataY + Math.sin(a) * r;
      if (L.length && chance(0.6)) {
        const e = pick(L);
        x = e.x + rnd(-30, 30);
        y = e.y + rnd(-30, 30);
      }
      this.meteor(x, y, 95 * this.area(), 2, false);
    }
  }
  stepStars(dt) {
    const p = this.p;
    p.orbT -= dt;
    p.star += dt * 2.7;
    if (p.orbT <= 0) {
      p.orbT = 0.35;
      for (let i = 0; i < 3; i++) {
        const a = p.star + (i / 3) * TAU,
          x = p.x + Math.cos(a) * 78,
          y = p.y + Math.sin(a) * 78;
        this.near(x, y, 24, (e) => {
          this.hit(e, { c: 0.45, kind: "arcane", quiet: true, noProc: true });
          this.fx.burst(x, y, 24, 5, "#ffe9a0", { sp: 120, s: 6 });
        });
      }
    }
  }
  stepThousand(dt) {
    const p = this.p,
      F = this.fx;
    p.cutT -= dt;
    if (p.cutT > 0) return;
    p.cutT = 0.115;
    const L = this.enemies.filter((e) => this.alive(e) && !e.hidden && hyp(e.x - p.ox, e.y - p.oy) < 440);
    if (!p.cuts || !L.length) {
      p.state = "idle";
      p.inv = 0.5;
      F.flash(p.x, p.y, 26, 90, "#c08aff", 0.25);
      return;
    }
    p.cuts--;
    const e = pick(L),
      a = R() * TAU,
      x0 = p.x,
      y0 = p.y;
    let x = e.x + Math.cos(a) * (e.r + 26),
      y = e.y + Math.sin(a) * (e.r + 26);
    if (this.world.solid(x, y) < 10) {
      x = e.x;
      y = e.y;
    }
    this.view.ghost(p);
    p.x = p.px = x;
    p.y = p.py = y;
    p.aim = Math.atan2(e.y - y, e.x - x);
    p.face = Math.cos(p.aim) >= 0 ? 1 : -1;
    for (const q of p.cape) {
      q.x = x;
      q.y = y;
    }
    F.beam(x0, y0, 26, e.x + Math.cos(a + Math.PI) * 60, e.y + Math.sin(a + Math.PI) * 60, 26, "#c08aff", 0.24, 5);
    F.slash(e.x, e.y, 24, p.aim, 74, 1.5, 0.18, "#e0c0ff", chance(0.5) ? 1 : -1, 1.3);
    this.swingAnim(0.12, true);
    this.sfx("knives", e);
    this.near(e.x, e.y, 60, (q) => this.hit(q, { c: 1.6, kind: "shadow", kb: 10, heavy: true, thousand: true }));
    F.shake(0.08);
  }
  endShield() {
    const p = this.p;
    const had = p.shieldM > 0;
    p.shield = 0;
    p.shieldT = 0;
    p.shieldM = 0;
    if (had && this.tal("solarflare") && this.c.cls === "pyromancer")
      this.explode(p.x, p.y, 170 * this.area(), { c: 3.2, kind: "fire", kb: 200, burn: 0.8, heavy: true }, "#ffb04a", true);
    this.changed();
  }

  /* ---- hitting things ---- */
  parts(e, f) {
    if (f(e.x, e.y, e.r)) return true;
    if (e.segs) for (const s of e.segs) if (f(s.x, s.y, s.r)) return true;
    return false;
  }
  near(x, y, r, f) {
    for (const e of [...this.enemies])
      if (this.alive(e) && !e.hidden && this.parts(e, (a, b, q) => d2(a, b, x, y) < (r + q) * (r + q))) f(e);
  }
  arcHit(x, y, a, range, half, o) {
    let n = 0;
    for (const e of [...this.enemies]) {
      if (!this.alive(e) || e.hidden) continue;
      if (
        this.parts(e, (ex, ey, er) => {
          const d = hyp(ex - x, ey - y);
          return (
            d < range + er &&
            (d < er + 16 || Math.abs(angDiff(a, Math.atan2(ey - y, ex - x))) < half + Math.asin(Math.min(1, er / Math.max(d, er))))
          );
        })
      ) {
        n++;
        this.hit(e, { ...o, ang: a });
      }
    }
    if (n >= 2 && this.tal("bladedance")) this.cutCds(this.tal("bladedance") * 0.12);
    return n;
  }
  cutCds(v) {
    for (let i = 1; i < 6; i++) this.p.cds[i] = Math.max(0, this.p.cds[i] - v);
  }
  explode(x, y, r, o, col, big) {
    const F = this.fx;
    F.flash(x, y, 16, r * 1.2, col, big ? 0.34 : 0.22);
    F.ring(x, y, r * 0.2, r * 1.08, big ? 0.42 : 0.3, col, big ? 22 : 13);
    F.burst(x, y, 12, big ? 54 : 26, col, { sp: r * 3, up: 230, s: big ? 15 : 11, life: 0.7 });
    F.burst(x, y, 12, big ? 22 : 9, "#ffe6a0", { sp: r * 2.4, up: 280, s: 7, life: 0.6 });
    F.smoke(x, y, 10, big ? 14 : 6, "#2c2228", { s: r * 0.3, a: 0.6, sp: r, r: r * 0.3 });
    if (o.kind === "fire") F.decal("scorch", x, y, r * 0.75, col, big ? 9 : 5);
    if (!big) this.sfx("explode", { x, y }, o.vis ? 0.5 : 0.8);
    if (o.vis) return;
    this.near(x, y, r, (e) => this.hit(e, { ...o, ang: Math.atan2(e.y - y, e.x - x) }));
  }
  hit(e, o) {
    if (!this.alive(e) || e.hidden) return;
    const p = this.p,
      s = this.s,
      U = s.uniq,
      F = this.fx,
      d = e.dots;
    let m = 1,
      crit = o.crit || chance(s.crit / 100),
      cm = s.critDmg / 100;
    if (!o.quiet || o.heavy) {
      if (p.amb > 0) {
        crit = true;
        m *= 2 * (1 + this.tal("ambush") * 0.3);
      } else if (p.sure) {
        crit = true;
        p.sure = false;
      }
      if (p.rip > 0) {
        m *= 1.8;
        p.rip = 0;
        F.text(p.x, p.y, 66, "Riposte", "info");
      }
    }
    if (d.burn) m *= 1 + this.tal("kindling") * 0.04;
    if (U.executioner && e.hp < e.max * 0.35) m *= 1.4;
    if (e.chill > 0 && U.rimeheart) m *= 1.12;
    if (e.mark > 0) m *= 1.25;
    let v = s.power * o.c * rnd(0.93, 1.07) * m * (1 - (e.armor || 0));
    if (crit) v *= cm;
    v = Math.max(1, Math.round(v));
    const kill = this.damage(e, v, crit, o);
    p.hits++;
    this.combat = 5;
    if (s.leech > 0) this.heal(((v * s.leech) / 100) * (o.quiet ? 0.5 : 1) * 0.35, true);
    if (o.burn) this.dot(e, "burn", o.burn, 4);
    if (o.poison) this.dot(e, "poison", o.poison, 5);
    if (o.bleed) this.dot(e, "bleed", o.bleed, 4);
    if (e.puppet) {
      if (!e.boss && (o.stun || o.kb)) {
        const k = e.heavy ? 1 : 3.2,
          on = o.kb && o.ang !== undefined;
        this.net.hit(e, 0, { stun: o.stun, kx: on ? Math.cos(o.ang) * o.kb * k : 0, ky: on ? Math.sin(o.ang) * o.kb * k : 0 });
      }
    } else if (!e.boss) {
      if (o.stun) {
        e.stun = Math.max(e.stun, o.stun);
        if (e.state === "wind") this.interrupt(e);
      }
      if (o.kb && o.ang !== undefined && !e.heavy) {
        e.kx += Math.cos(o.ang) * o.kb * 3.2;
        e.ky += Math.sin(o.ang) * o.kb * 3.2;
      } else if (o.kb && o.ang !== undefined) {
        e.kx += Math.cos(o.ang) * o.kb;
        e.ky += Math.sin(o.ang) * o.kb;
      }
    }
    if (U.rimeheart) e.chill = 2.5;
    if (o.mana) p.res = Math.min(100, p.res + o.mana);
    if (o.en) p.res = Math.min(100, p.res + o.en);
    if (crit) {
      if (this.tal("relentless")) p.res = Math.min(100, p.res + 4);
      if (this.tal("rain") && p.cds[5] > 0) p.cds[5] -= 0.3;
      if (d.bleed && this.tal("hemorrhage")) {
        const left = Math.round(d.bleed.dps * d.bleed.t * 1);
        delete d.bleed;
        if (left > 0) {
          this.damage(e, left, true, { kind: "phys" });
          F.burst(e.x, e.y, e.h * 0.5, 16, "#ff2a3a", { sp: 220 });
        }
      }
    }
    if (!o.noProc) {
      if (crit && U.emberheart && this.time - (p.novaT || 0) > 0.7) {
        p.novaT = this.time;
        this.after(0.02, () => {
          F.ring(e.x, e.y, 8, 96, 0.3, "#ff8a2a", 12);
          F.burst(e.x, e.y, 14, 16, "#ff8a2a", { sp: 260 });
          this.near(e.x, e.y, 92, (q) => this.hit(q, { c: 0.9, kind: "fire", noProc: true, burn: 0.2 }));
        });
      }
      if (U.stormcoil && ++p.coil >= 5 && this.time - (p.coilT || 0) > 0.8) {
        p.coil = 0;
        p.coilT = this.time;
        this.chain(e, 4, 1.1);
      }
    }
    if (crit && (o.heavy || v > e.max * 0.35)) {
      this.hitStop = Math.max(this.hitStop, 0.03);
      F.shake(0.14);
    }
    return kill;
  }
  dot(e, k, c, dur) {
    const mul = k === "burn" ? 1 + this.tal("embers") * 0.25 : k === "poison" ? 1 + this.tal("toxic") * 0.06 : 1,
      dps = (this.s.power * c * mul) / dur,
      cur = e.dots[k];
    if (!cur || cur.dps * cur.t < dps * dur) e.dots[k] = { dps, t: dur, max: dur };
    if (k === "poison" && this.tal("cripple")) e.crip = dur;
  }
  chain(e, n, c) {
    const seen = new Set([e]);
    let cur = e;
    this.sfx("zap", e);
    this.fx.flash(e.x, e.y, e.h * 0.5, 40, "#8ad8ff", 0.18);
    this.hit(e, { c, kind: "arcane", noProc: true, quiet: true });
    for (let i = 0; i < n; i++) {
      let b = null,
        m = 260 * 260;
      for (const q of this.enemies)
        if (this.alive(q) && !q.hidden && !seen.has(q)) {
          const dd = d2(q.x, q.y, cur.x, cur.y);
          if (dd < m) {
            m = dd;
            b = q;
          }
        }
      if (!b) break;
      this.fx.beam(cur.x, cur.y, cur.h * 0.5, b.x, b.y, b.h * 0.5, "#8ad8ff", 0.24, 3.4, 16);
      this.fx.flash(b.x, b.y, b.h * 0.5, 34, "#8ad8ff", 0.16);
      seen.add(b);
      this.hit(b, { c, kind: "arcane", noProc: true, quiet: true });
      cur = b;
    }
  }
  damage(e, v, crit, o = {}) {
    if (e.boss && !this.rift && this.p && hyp(this.p.x - e.home.x, this.p.y - e.home.y) > 1400) {
      if (!o.tickd) this.fx.text(e.x, e.y, e.h, "Out of range", "info");
      return false;
    }
    if (e.puppet) {
      this.net.hit(e, v);
      e.hp = Math.max(1, e.hp - v);
    } else {
      if (this.net.mp) this.net.addPart(e, this.net.id);
      e.hp -= v;
    }
    if (!o.tickd) e.flash = 0.12;
    e.tagged = true;
    e.alert = 6;
    if (!e.tgt && !e.boss && !e.puppet) e.tgt = this.p;
    if (e.boss) this.engage(e);
    const part = e.segs && this.p ? this.closest(e) : e,
      F = this.fx,
      z = part.z + (e.h || 40) * 0.62;
    if (!o.tickd) {
      F.text(part.x, part.y, z + 14, fmt(v), crit ? "crit" : "hit");
      if (!o.quiet) {
        const a = o.ang === undefined ? R() * TAU : o.ang;
        this.sfx(crit ? "crit" : "hit", part);
        F.sparks(part.x, part.y, z, a, 1.5, crit ? 12 : 6, crit ? "#fff2c0" : "#ffdca0");
        F.burst(part.x, part.y, z, crit ? 9 : 4, e.blood || "#ff5a5a", { sp: 150, s: 6, life: 0.4 });
      }
    } else if (v >= 1) F.text(part.x, part.y, z, fmt(v), o.kind === "poison" ? "poison" : "tick");
    if (!e.puppet && e.hp <= 0) {
      this.kill(e, true);
      return true;
    }
    return false;
  }
  closest(e) {
    let b = e,
      m = 1e9;
    const p = this.p;
    for (const s of [e, ...e.segs]) {
      const dd = d2(s.x, s.y, p.x, p.y);
      if (dd < m) {
        m = dd;
        b = s;
      }
    }
    return b;
  }
  interrupt(e) {
    if (this.net.sharing(e)) {
      this.net.q.x.push(e.id);
      this.net.urgent = true;
    }
    this.teles = this.teles.filter((t) => t.src !== e || t.t > t.dur * 0.94);
    e.state = "recover";
    e.st = 0.5;
    e.z = e.def.float ? 0 : 0;
  }
  kill(e, mine) {
    if (e.dead) return;
    if (this.net.sharing(e)) {
      this.net.q.k.push(e.id);
      this.net.urgent = true;
    }
    e.dead = true;
    e.hp = 0;
    e.deadT = 0;
    this.teles = this.teles.filter((t) => t.src !== e);
    const F = this.fx,
      p = this.p,
      c = this.c,
      credit = mine || e.tagged;
    this.sfx("die", e);
    F.burst(e.x, e.y, e.h * 0.4, e.boss ? 90 : 18, e.blood || "#ff5a5a", { sp: e.boss ? 420 : 210, s: e.boss ? 15 : 9, up: 220 });
    F.smoke(e.x, e.y, 10, e.boss ? 30 : 6, "#3a3040", { s: 20, a: 0.5 });
    if (e.dots.burn && this.tal("chain"))
      this.after(0.08, () => this.explode(e.x, e.y, 100, { c: 1.5, kind: "fire", burn: 0.6 }, "#ff7a1a"));
    if (e.dots.poison && this.tal("epidemic")) {
      F.smoke(e.x, e.y, 14, 10, "#4fae4a", { s: 26, a: 0.6 });
      const dp = e.dots.poison;
      this.near(e.x, e.y, 170, (q) => {
        if (!q.dots.poison || q.dots.poison.dps < dp.dps) q.dots.poison = { dps: dp.dps, t: 5, max: 5 };
        if (this.tal("cripple")) q.crip = 5;
      });
    }
    if (e.mark > 0) {
      p.cds[2] = 0;
      p.charges = 2;
    }
    if (e.camp && e.camp.mobs) {
      e.camp.mobs = e.camp.mobs.filter((q) => q !== e);
      if (!e.camp.mobs.length) {
        e.camp.until = this.time + rnd(34, 60);
        e.camp.mobs = null;
      }
    }
    if (this.rift) this.riftKill(e);
    if (e.boss && !this.rift && this.net.on) {
      this.bossCd[e.zone] = this.time + 300;
      this.sig.boss.set(null);
      for (const q of this.enemies) if (q.add && !q.dead && !q.puppet) this.after(rnd(0.2, 0.8), () => this.kill(q, false));
      if (e.parts && e.parts.size && this.net.peers.size) {
        const who = [...e.parts]
          .map((id) => (id === this.net.id ? c.name : (this.net.peers.get(id) || {}).name))
          .filter(Boolean)
          .join(", ");
        this.net.shout({ k: "boss", boss: e.type, who, cd: 300 });
        this.say("system", "", `${who} brought down ${e.name}.`);
      }
    }
    if (!credit) return;
    c.kills++;
    if (this.s.uniq.soulreaver) {
      p.souls = Math.min(10, p.souls + 1);
      p.soulT = 10;
      this.recalc();
    }
    if (this.tal("harvest")) this.heal(this.s.hp * this.tal("harvest") * 0.02);
    if (p.state === "thousand" && this.tal("thousandfold")) this.heal(this.s.hp * 0.05);
    if (p.tempest > 0 && this.tal("endless")) p.tempest = Math.min(12, p.tempest + 0.5);
    const lvDiff = clamp(1 - (c.level - e.level) * 0.09, 0.15, 1.35);
    this.gainXp(mobXp(e.level) * (e.boss ? 26 : e.elite ? 5 : e.def.hp > 2 ? 1.9 : 1) * lvDiff);
    this.drop(e);
    this.quest("kill", e.type, e.zone);
    if (e.elite && !e.boss) this.quest("bounty", "elite", e.zone);
    if (e.boss) this.bossDown(e);
    if (e.id === this.tid) this.setTarget(null);
    this.persist(e.boss || e.elite);
  }
  gainXp(v) {
    const c = this.c;
    v = Math.round(v);
    c.xp += v;
    if (this.p) this.fx.text(this.p.x, this.p.y, 74, `+${fmt(v)} XP`, "xp");
    let up = false;
    while (c.level < MAX_LEVEL && c.xp >= xpNeed(c.level)) {
      c.xp -= xpNeed(c.level);
      c.level++;
      c.talentPts++;
      c.attrPts += 3;
      up = true;
    }
    if (c.level >= MAX_LEVEL)
      while (c.xp >= ASC_XP) {
        c.xp -= ASC_XP;
        c.asc++;
        c.attrPts += 4;
        up = true;
      }
    if (!up) return;
    this.recalc();
    const p = this.p,
      F = this.fx;
    p.hp = this.s.hp;
    if (c.cls !== "bladeweaver") p.res = 100;
    p.sta = P_MAXSTA;
    this.snd.play("level");
    F.ring(p.x, p.y, 10, 190, 0.8, "#ffd98a", 22);
    F.flash(p.x, p.y, 30, 220, "#ffd98a", 0.7);
    for (let i = 0; i < 60; i++) F.ember(p.x, p.y, rnd(0, 60), "#ffd98a", { r: 34, up: 3, life: 1.4, s: 9 });
    const ab = Object.values(ABILITIES).find((a) => a.lvl === c.level && c.level > 1 && CLASSES[c.cls].abilities.includes(a.id));
    this.banner(
      c.level >= MAX_LEVEL && c.asc ? `Ascension ${c.asc}` : `Level ${c.level}`,
      ab ? `${ab.name} unlocked` : "New talent and attribute points",
      "level"
    );
    this.sig.levels.set(c.level);
    this.changed();
    this.net.track();
    this.persist(true);
    this.after(rnd(0.8, 1.6), () => this.react("gz", 3));
  }

  /* ---- player harm ---- */
  hurt(v, src, o = {}) {
    const p = this.p;
    if (!p || p.state === "dead") return false;
    if (p.inv > 0) {
      if (!p.dodgeT || this.time - p.dodgeT > 0.25) {
        p.dodgeT = this.time;
        this.fx.text(p.x, p.y, 62, "Dodged", "info");
        this.snd.play("dodge");
        if (this.tal("riposte")) p.rip = 4;
      }
      return false;
    }
    if (this.buffs.vanish && !o.sure) return false;
    let d = v * (1 - this.s.dr) * this.s.taken * rnd(0.92, 1.08);
    if (src && src.crip > 0) d *= 1 - this.tal("cripple") * 0.04;
    if (this.rift && this.rift.aff.includes("raging") && src && src.hp < src.max * 0.3) d *= 1.5;
    d = Math.max(1, Math.round(d));
    this.combat = 6;
    if (p.shield > 0) {
      const a = Math.min(p.shield, d);
      p.shield -= a;
      d -= a;
      this.fx.text(p.x, p.y, 58, "Absorb " + fmt(a), "info");
      if (p.shield <= 0) this.endShield();
      if (d <= 0) return true;
    }
    p.hp -= d;
    p.hurtT = 0;
    this.fx.text(p.x, p.y, 56, "-" + fmt(d), "hurt");
    this.fx.hurt = Math.min(1, this.fx.hurt + 0.35 + (d / this.s.hp) * 2);
    this.fx.shake(0.15 + (d / this.s.hp) * 1.2);
    this.sfx("hurt");
    this.fx.burst(p.x, p.y, 28, 8, "#ff3a3a", { sp: 160, s: 7 });
    if (this.c.cls === "bladeweaver") p.res = Math.min(100, p.res + 4);
    if (p.hp < this.s.hp * 0.35 && this.s.uniq.bulwark && p.bulwark <= 0) {
      p.bulwark = 25;
      p.shield = p.shieldM = this.s.hp * 0.35;
      p.shieldT = 6;
      this.fx.ring(p.x, p.y, 10, 80, 0.4, "#ffd98a", 12);
      this.changed();
    }
    if (p.hp <= 0) {
      if (this.tal("rebirth") && p.rebirth <= 0) {
        p.rebirth = 90;
        p.hp = this.s.hp * 0.45;
        p.inv = 1.5;
        this.explode(p.x, p.y, 150, { c: 2, kind: "fire", kb: 220, burn: 0.6 }, "#ff9a3a", true);
        this.banner("Rebirth", "The phoenix rises", "level");
      } else this.die(src);
    }
    return true;
  }
  die(src) {
    const p = this.p;
    p.hp = 0;
    p.state = "dead";
    p.st = 0;
    p.whirl = p.tempest = p.cataT = 0;
    p.atk = -1;
    this.c.deaths++;
    this.snd.play("death");
    this.fx.shake(0.6);
    this.slow = 0.9;
    this.slowK = 0.3;
    this.fx.burst(p.x, p.y, 24, 40, "#ff4a4a", { sp: 240 });
    this.sig.modal.set(null);
    this.after(0.5, () => {
      this.sig.dead.set({ by: src ? src.name : "the Gloam", rift: !!this.rift });
      this.react("death", 2);
    });
    if (this.rift && !this.rift.done) {
      this.rift.time += 5;
      this.rift.deaths++;
    }
    for (const e of this.enemies) if (e.tgt === p) e.tgt = null;
    this.persist(true);
  }
  respawn() {
    if (!this.p) return;
    const w = this.world,
      p = this.p;
    let s = w.spawn;
    if (this.rift) {
      const r = w.rooms[Math.max(0, Math.min(this.rift.room, w.rooms.length - 2))];
      s = { x: r.x, y: r.y };
      if (this.rift.boss && this.alive(this.rift.boss)) {
        const b = this.rift.boss;
        b.hp = Math.min(b.max, b.hp + b.max * 0.12);
      }
    }
    p.x = p.px = s.x;
    p.y = p.py = s.y;
    p.z = p.pz = 0;
    p.vx = p.vy = 0;
    p.state = "idle";
    p.hp = this.s.hp;
    p.res = this.c.cls === "bladeweaver" ? 0 : 100;
    p.sta = P_MAXSTA;
    p.inv = 2.5;
    p.shield = p.shieldM = p.shieldT = 0;
    for (const q of p.cape) {
      q.x = s.x;
      q.y = s.y;
    }
    this.buffs = {};
    this.recalc();
    this.sig.dead.set(null);
    this.view.snap();
    this.fx.ring(s.x, s.y, 10, 120, 0.6, "#ffd98a", 14);
    this.snd.play("portal");
    this.changed();
    if (!this.rift)
      for (const e of this.enemies)
        if (e.boss && e.engaged && !e.puppet) {
          const h = this.net.mp && this.net.near(e.home.x, e.home.y, 1500);
          if (h && h.m && this.net.sharing(e)) this.net.give(e.gk, h.m.id);
          else this.resetBoss(e);
        }
    this.arrive = this.time;
  }
}

/* ---- Enemies, bosses, telegraphs, projectiles, ground effects ---- */
Object.assign(Game.prototype, {
  makeEnemy(type, x, y, level, o = {}) {
    const def = ENEMIES[type],
      el = !!o.elite,
      sc = (el ? 1.32 : 1) * rnd(0.94, 1.06),
      hpK = (o.hpK || 1) * (el ? 4.2 : 1),
      max = Math.round(mobHp(level) * def.hp * hpK);
    const e = {
      id: o.id || uid(),
      gk: o.gk || null,
      puppet: null,
      type,
      def,
      name: o.name || def.name,
      level,
      elite: el,
      rare: !!o.name,
      boss: null,
      x,
      y,
      z: 0,
      px: x,
      py: y,
      pz: 0,
      vx: 0,
      vy: 0,
      kx: 0,
      ky: 0,
      r: def.r * sc,
      h: def.h * sc,
      sc,
      hp: max,
      max,
      dmg: mobDmg(level) * def.dmg * (o.dmgK || 1) * (el ? 1.35 : 1),
      spd: def.spd * (el ? 1.08 : 1) * rnd(0.93, 1.07),
      state: "idle",
      st: rnd(0, 2),
      cd: rnd(0.4, 1.6),
      tgt: null,
      sx: x,
      sy: y,
      dots: {},
      stun: 0,
      chill: 0,
      crip: 0,
      mark: 0,
      flash: 0,
      alert: 0,
      ph: R() * TAU,
      face: chance(0.5) ? 1 : -1,
      atk: 0,
      dead: false,
      deadT: 0,
      blood: def.blood,
      zone: o.zone || def.zone,
      camp: o.camp || null,
      heavy: def.hp > 2 || el,
      born: this.time,
      pack: o.pack,
    };
    this.enemies.push(e);
    return e;
  },
  stepEnemies(dt) {
    const p = this.p,
      L = this.enemies,
      swift = this.rift && this.rift.aff.includes("swift") ? 1.2 : 1,
      mp = this.net.mp;
    for (let i = L.length - 1; i >= 0; i--) {
      const e = L[i];
      if (e.dead) {
        e.deadT += dt;
        if (e.deadT > (e.boss ? 1.4 : 0.42)) L.splice(i, 1);
        continue;
      }
      for (const k in e.dots) {
        const d = e.dots[k];
        d.t -= dt;
        d.acc = (d.acc || 0) + dt;
        if (d.acc >= 0.5) {
          d.acc -= 0.5;
          if (this.damage(e, Math.max(1, Math.round(d.dps * 0.5)), false, { tickd: true, kind: k })) break;
          if (k === "burn") this.fx.ember(e.x, e.y, e.h * 0.5, "#ff8a2a", { r: e.r });
          else if (k === "poison") this.fx.ember(e.x, e.y, e.h * 0.5, "#7fe05a", { r: e.r });
        }
        if (d.t <= 0) delete e.dots[k];
      }
      if (e.dead) continue;
      for (const k of ["chill", "crip", "mark", "flash", "alert"]) if (e[k] > 0) e[k] -= dt;
      if (e.puppet) {
        this.net.puppet(e, dt);
        continue;
      }
      if (Math.abs(e.kx) + Math.abs(e.ky) > 2) {
        this.move(e, e.kx * dt, e.ky * dt);
        const k = Math.exp(-7 * dt);
        e.kx *= k;
        e.ky *= k;
      }
      if (e.boss) {
        this.stepBoss(e, dt);
        continue;
      }
      const dp = hyp(e.x - p.x, e.y - p.y);
      if (dp > 1500 && !this.rift && !(mp && this.net.near(e.x, e.y, 1500).m)) continue;
      if (e.stun > 0) {
        e.stun -= dt;
        e.atk = 0;
        e.vx = e.vy = 0;
        if (chance(dt * 6)) this.fx.ember(e.x, e.y, e.h + 6, "#ffe9a0", { r: 12, up: 0.2, s: 6 });
        continue;
      }
      const slow = (e.chill > 0 ? 0.7 : 1) * (e.crip > 0 ? 1 - this.tal("cripple") * 0.1 : 1) * swift;
      e.st += dt;
      e.cd -= dt * swift;
      /* choose a target */
      if (e.tgt && (e.tgt.state === "dead" || e.tgt.gone || e.tgt.hid || e.tgt.away || (e.tgt === p && this.buffs.vanish))) e.tgt = null;
      if (!e.tgt && e.state !== "return" && (this.tick + i) % 12 === 0) {
        const ag = (this.rift ? 360 : 250) + (e.elite ? 60 : 0) + (e.alert > 0 ? 260 : 0);
        const mt = mp ? this.net.near(e.x, e.y, ag) : null;
        if (p.state !== "dead" && !this.buffs.vanish && dp < ag && !(mt && mt.d < dp && !mt.m.hid)) e.tgt = p;
        else if (mt && mt.m && !mt.m.hid) e.tgt = mt.m;
        else {
          for (const b of this.bots)
            if (b.state !== "dead" && d2(b.x, b.y, e.x, e.y) < 170 * 170) {
              e.tgt = b;
              break;
            }
        }
        if (e.tgt && e.state !== "wind") {
          e.state = "chase";
          if (e.pack)
            for (const q of L)
              if (q.pack === e.pack && !q.tgt && !q.dead) {
                q.tgt = e.tgt;
                q.state = "chase";
              }
        }
      }
      const t = e.tgt;
      let tx = 0,
        ty = 0;
      switch (e.state) {
        case "idle":
          if (e.st > e.wt) {
            e.st = 0;
            e.wt = rnd(1.4, 4);
            const a = R() * TAU,
              r = rnd(0, 80);
            e.wx = e.sx + Math.cos(a) * r;
            e.wy = e.sy + Math.sin(a) * r;
          }
          if (e.wt === undefined) e.wt = rnd(0.5, 3);
          if (e.wx !== undefined) {
            const dx = e.wx - e.x,
              dy = e.wy - e.y,
              d = hyp(dx, dy);
            if (d > 8) {
              tx = (dx / d) * e.spd * 0.32;
              ty = (dy / d) * e.spd * 0.32;
            }
          }
          break;
        case "return": {
          const dx = e.sx - e.x,
            dy = e.sy - e.y,
            d = hyp(dx, dy);
          e.hp = Math.min(e.max, e.hp + e.max * dt * 0.4);
          if (d < 20) {
            e.state = "idle";
            e.tagged = false;
          } else {
            tx = (dx / d) * e.spd * 1.5;
            ty = (dy / d) * e.spd * 1.5;
          }
          break;
        }
        case "chase": {
          if (!t) {
            e.state = "return";
            break;
          }
          const dx = t.x - e.x,
            dy = t.y - e.y,
            d = hyp(dx, dy) || 1;
          if (!this.rift && hyp(e.x - e.sx, e.y - e.sy) > 900) {
            e.tgt = null;
            e.state = "return";
            break;
          }
          e.face = dx > 0 ? 1 : -1;
          const def = e.def,
            want = def.range * 0.82 + (t.r || 12),
            kite = def.range > 250;
          if (d < def.range + e.r * 0.5 && e.cd <= 0) {
            this.windup(e, t, Math.atan2(dy, dx), d);
            break;
          }
          if (kite && d < want * 0.55) {
            tx = (-dx / d) * e.spd * 0.8;
            ty = (-dy / d) * e.spd * 0.8;
          } else if (d > want * 0.75) {
            tx = (dx / d) * e.spd;
            ty = (dy / d) * e.spd;
          } else {
            const s = e.ph > Math.PI ? 1 : -1;
            tx = (-dy / d) * e.spd * 0.45 * s;
            ty = (dx / d) * e.spd * 0.45 * s;
          }
          for (const q of L) {
            if (q === e || q.dead || q.boss) continue;
            const ax = e.x - q.x,
              ay = e.y - q.y,
              rr0 = e.r + q.r + 8,
              dd = ax * ax + ay * ay;
            if (dd < rr0 * rr0 && dd > 0.1) {
              const l = Math.sqrt(dd);
              tx += (ax / l) * (rr0 - l) * 6;
              ty += (ay / l) * (rr0 - l) * 6;
            }
          }
          break;
        }
        case "wind":
          e.atk = clamp(e.st / e.wind, 0.01, 1);
          if (e.hop) {
            const u = clamp((e.st - e.wind * 0.42) / (e.wind * 0.58), 0, 1);
            if (u > 0) {
              e.x = lerp(e.hop.x, e.hop.tx, u);
              e.y = lerp(e.hop.y, e.hop.ty, u);
              e.z = Math.sin(u * Math.PI) * 62;
            }
          }
          if (e.st >= e.wind) {
            e.state = "recover";
            e.st = rnd(0.25, 0.5);
            e.recT = e.st;
            e.st = 0;
            e.hop = null;
            e.z = 0;
            if (e.after) {
              const f = e.after;
              e.after = null;
              f();
            }
          }
          break;
        case "recover":
          e.atk = Math.max(0, e.atk - dt * 4);
          if (e.rush) {
            this.move(e, e.rush.x * dt, e.rush.y * dt);
            e.rush.t -= dt;
            if (e.rush.t <= 0) e.rush = null;
          }
          if (e.st > (e.recT || 0.4)) {
            e.state = e.tgt ? "chase" : "return";
            e.atk = 0;
          }
          break;
        default:
          e.state = "idle";
      }
      e.vx = damp(e.vx, tx * slow, 9, dt);
      e.vy = damp(e.vy, ty * slow, 9, dt);
      const sp = hyp(e.vx, e.vy);
      if (sp > 2) {
        this.move(e, e.vx * dt, e.vy * dt, e.def.float);
        if (e.state !== "chase" && Math.abs(e.vx) > 6) e.face = e.vx > 0 ? 1 : -1;
      }
      e.ph += (0.045 * sp + (e.def.float ? 3 : 0.7)) * dt;
    }
  },
  tele(e, o) {
    const t = { src: e, t: 0, col: "#ff3a30", dmg: e.dmg, ...o };
    this.teles.push(t);
    if (this.net.sharing(e)) this.net.tele(e, t);
    if (d2(e.x, e.y, this.p.x, this.p.y) < 640 * 640) this.sfx("telegraph", e);
    return t;
  },
  windup(e, t, a, d) {
    const W = (this.rift && this.rift.aff.includes("swift") ? 0.86 : 1) * (e.elite ? 0.92 : 1),
      k = e.sc,
      go = (w, cd) => {
        e.state = "wind";
        e.st = 0;
        e.wind = w * W;
        e.cd = cd * rnd(0.78, 1.08) + w;
        e.vx = e.vy = 0;
        if (this.net.sharing(e)) {
          this.net.q.w.push([e.id, Math.round(e.wind * 1000), Math.cos(a) > 0 ? 1 : -1]);
          this.net.urgent = true;
        }
      };
    e.face = Math.cos(a) > 0 ? 1 : -1;
    const cd = e.def.cd;
    switch (e.def.atk) {
      case "lunge":
        go(0.58, cd);
        this.tele(e, { shape: "line", x: e.x, y: e.y, ang: a, len: 178 * k, w: 23 * k, dur: e.wind });
        e.after = () => {
          e.rush = { x: Math.cos(a) * 640, y: Math.sin(a) * 640, t: 0.2 };
        };
        break;
      case "spit":
        go(0.5, cd);
        e.after = () => {
          if (e.dead) return;
          const b = Math.atan2(t.y - e.y, t.x - e.x);
          for (let i = 0; i < (e.elite ? 3 : 1); i++) this.eshot(e, b + (i - (e.elite ? 1 : 0)) * 0.2, 275, 9, 0.9, "spit", "#b8f04a");
        };
        break;
      case "slam":
        go(1.02, cd);
        this.tele(e, { shape: "circle", x: e.x + Math.cos(a) * 58, y: e.y + Math.sin(a) * 58, r: 104 * k, dur: e.wind, big: true });
        break;
      case "nova":
        if (d > 130) {
          e.cd = 0;
          e.vx = Math.cos(a) * e.spd;
          e.vy = Math.sin(a) * e.spd;
          this.move(e, e.vx / 30, e.vy / 30, true);
          return;
        }
        go(0.95, cd);
        this.tele(e, { shape: "circle", x: e.x, y: e.y, r: 102 * k, dur: e.wind, fx: "frost" });
        break;
      case "claw":
        go(0.46, cd);
        this.tele(e, { shape: "cone", x: e.x, y: e.y, ang: a, r: 92 * k, half: 0.72, dur: e.wind });
        break;
      case "bolt":
        go(0.52, cd);
        e.after = () => {
          if (e.dead) return;
          const b = Math.atan2(t.y - e.y, t.x - e.x),
            n = e.elite ? 5 : 2;
          for (let i = 0; i < n; i++) this.eshot(e, b + (i - (n - 1) / 2) * 0.2, 300, 9, 0.8, "ember", "#ff7a2a");
          if (d < 140) {
            const c2 = b + Math.PI + rnd(-0.7, 0.7);
            this.fx.smoke(e.x, e.y, 30, 6, "#7a2a1a", { s: 18 });
            const x0 = e.x,
              y0 = e.y;
            this.move(e, Math.cos(c2) * 190, Math.sin(c2) * 190);
            if (this.world.solid(e.x, e.y) < 10) {
              e.x = x0;
              e.y = y0;
            }
            this.fx.smoke(e.x, e.y, 30, 6, "#ff7a2a", { s: 16 });
          }
        };
        break;
      case "cone":
        go(1.0, cd);
        this.tele(e, { shape: "cone", x: e.x, y: e.y, ang: a, r: 196 * k, half: 0.52, dur: e.wind, fx: "fire", big: true });
        break;
      case "pounce": {
        go(0.66, cd);
        const dd = Math.min(d, 240),
          x = e.x + Math.cos(a) * dd,
          y = e.y + Math.sin(a) * dd;
        if (this.world.solid(x, y) < 12) {
          this.tele(e, { shape: "circle", x: e.x, y: e.y, r: 70 * k, dur: e.wind });
          break;
        }
        e.hop = { x: e.x, y: e.y, tx: x, ty: y };
        this.tele(e, { shape: "circle", x, y, r: 66 * k, dur: e.wind });
        break;
      }
      case "beam":
        go(0.98, cd);
        this.tele(e, { shape: "line", x: e.x, y: e.y, ang: a, len: 500, w: 17 * k, dur: e.wind, fx: "beam", col: "#ff4ad0" });
        break;
      case "blink": {
        const b = a + rnd(-0.6, 0.6);
        let x = t.x + Math.cos(b) * 58,
          y = t.y + Math.sin(b) * 58;
        if (this.world.solid(x, y) < 12) {
          x = e.x;
          y = e.y;
        }
        this.fx.smoke(e.x, e.y, 26, 8, "#4a2f9c", { s: 20, a: 0.7 });
        e.x = e.px = x;
        e.y = e.py = y;
        this.fx.smoke(x, y, 26, 8, "#4a2f9c", { s: 20, a: 0.7 });
        this.sfx("blink", e, 0.5);
        const q = Math.atan2(t.y - y, t.x - x);
        e.face = Math.cos(q) > 0 ? 1 : -1;
        go(0.56, cd);
        this.tele(e, { shape: "cone", x, y, ang: q, r: 112 * k, half: 0.85, dur: e.wind });
        break;
      }
      default:
        go(1.08, cd);
        this.tele(e, { shape: "circle", x: e.x, y: e.y, r: 98 * k, dur: e.wind, big: true });
        this.tele(e, { shape: "donut", x: e.x, y: e.y, r0: 98 * k, r: 205 * k, dur: e.wind + 0.62, big: true });
    }
  },
  inTele(t, q) {
    const dx = q.x - t.x,
      dy = q.y - t.y,
      d = hyp(dx, dy),
      m = (q.r || 12) * 0.45;
    if (t.shape === "circle") return d < t.r + m;
    if (t.shape === "donut") return d < t.r + m && d > t.r0 - m * 0.4;
    if (t.shape === "cone") return d < t.r + m && (d < 16 || Math.abs(angDiff(t.ang, Math.atan2(dy, dx))) < t.half + 0.06);
    const c = Math.cos(t.ang),
      s = Math.sin(t.ang),
      u = dx * c + dy * s,
      v = -dx * s + dy * c;
    return u > -m && u < t.len + m && Math.abs(v) < t.w + m;
  },
  stepTeles(dt) {
    /* Collect what detonates first: hits below can kill casters and edit this.teles. */
    const due = [];
    this.teles = this.teles.filter((t) => {
      if (t.src && t.src.dead) return false;
      t.t += dt;
      if (t.follow && t.t < t.dur - 0.55) {
        const q = (typeof t.follow === "string" && this.net.who(t.follow)) || this.p;
        t.x = damp(t.x, q.x, 6, dt);
        t.y = damp(t.y, q.y, 6, dt);
      }
      if (t.t < t.dur) return true;
      due.push(t);
      return false;
    });
    for (const t of due) {
      if (t.src && t.src.dead) continue;
      if (t.fire) {
        t.fire();
        continue;
      }
      const F = this.fx,
        p = this.p,
        fire = t.fx === "fire",
        col = t.fx === "beam" ? "#ff7ae0" : t.fx === "frost" ? "#7ff0dc" : fire ? "#ff8a2a" : t.boom || "#ffb48a",
        near = d2(t.x, t.y, p.x, p.y) < 700 * 700;
      if (near) {
        if (t.shape === "line") {
          const x1 = t.x + Math.cos(t.ang) * t.len,
            y1 = t.y + Math.sin(t.ang) * t.len;
          if (t.fx === "beam") {
            F.beam(t.x, t.y, 34, x1, y1, 14, col, 0.3, t.w * 0.7);
            this.sfx("beam", t.src || t);
            for (let k = 0; k < 10; k++) {
              const u = R();
              F.burst(lerp(t.x, x1, u), lerp(t.y, y1, u), 16, 2, col, { sp: 130 });
            }
          } else
            for (let k = 0; k < 7; k++) {
              const u = k / 7;
              F.smoke(lerp(t.x, x1, u), lerp(t.y, y1, u), 4, 1, "#9a8f80", { s: 14, a: 0.35 });
            }
        } else if (t.shape === "cone") {
          F.slash(t.x, t.y, 18, t.ang, t.r, t.half * 1.6, 0.24, fire ? "#ff8a2a" : "#ff9a8a", 1, 1.3);
          if (fire)
            for (let k = 0; k < 26; k++) {
              const a = t.ang + rnd(-t.half, t.half);
              F.add(
                t.x,
                t.y,
                20,
                Math.cos(a) * rnd(180, 460),
                Math.sin(a) * rnd(180, 460),
                rnd(0, 80),
                rnd(0.3, 0.6),
                22,
                4,
                Art.spark(chance(0.5) ? "#ff7a1a" : "#ffc04a"),
                { drag: 2.4 }
              );
            }
          this.sfx(t.big ? "slam" : "swing", t, 0.7);
        } else {
          F.ring(t.x, t.y, t.shape === "donut" ? t.r0 : t.r * 0.2, t.r * 1.05, 0.3, col, t.big ? 16 : 9);
          F.burst(t.x, t.y, 6, t.big ? 22 : 9, col, { sp: t.r * 2, s: 9 });
          F.smoke(t.x, t.y, 4, t.big ? 10 : 4, "#8d8274", { s: 20, a: 0.4, r: t.r * 0.5, sp: 90 });
          if (t.big) {
            F.decal("crack", t.x, t.y, t.r * 0.7, "#ff9a6a", 4);
            F.shake(0.16);
          }
          this.sfx(t.big ? "slam" : "hit", t, 0.6);
        }
      }
      if (this.inTele(t, p) && p.z < 30) this.hurt(t.dmg, t.src);
      for (const b of this.bots) if (b.state !== "dead" && this.inTele(t, b) && chance(0.6)) this.botHurt(b, t.dmg, t.src);
      if (t.pool)
        this.zones.push({
          foe: true,
          x: t.x,
          y: t.y,
          r: t.r * 0.8,
          t: 0,
          dur: t.pool,
          every: 0.5,
          next: 0.4,
          dmg: t.dmg * 0.28,
          kind: t.poolKind || "lava",
          src: t.src,
        });
    }
  },
  /* ---- projectiles ---- */
  shoot(o) {
    const p = this.p,
      s = o.o || { x: p.x + Math.cos(o.a) * 16, y: p.y + Math.sin(o.a) * 12, z: 26 },
      off = o.off || 0;
    this.shots.push({
      x: s.x - Math.sin(o.a) * off,
      y: s.y + Math.cos(o.a) * off,
      z: s.z,
      px: s.x,
      py: s.y,
      pz: s.z,
      vx: Math.cos(o.a) * o.spd,
      vy: Math.sin(o.a) * o.spd,
      a: o.a,
      spd: o.spd,
      r: o.r,
      life: o.life,
      t: 0,
      own: "p",
      fx: o.fx,
      col: o.col,
      o,
      pierce: o.pierce || 0,
      bounce: o.bounce || 0,
      seen: new Set(),
    });
  },
  eshot(e, a, spd, r, k, fx, col, life = 2.4) {
    const push = (s) => {
      this.shots.push(s);
      if (this.net.sharing(e)) this.net.shot(e, s);
    };
    push({
      x: e.x + Math.cos(a) * e.r,
      y: e.y + Math.sin(a) * e.r,
      z: (e.h || 40) * 0.5,
      px: e.x,
      py: e.y,
      pz: (e.h || 40) * 0.5,
      vx: Math.cos(a) * spd,
      vy: Math.sin(a) * spd,
      a,
      spd,
      r,
      life,
      t: 0,
      own: "e",
      fx,
      col,
      dmg: e.dmg * k,
      src: e,
    });
  },
  stepShots(dt) {
    const L = this.shots,
      p = this.p,
      F = this.fx;
    for (let i = L.length - 1; i >= 0; i--) {
      const s = L[i];
      s.t += dt;
      s.x += s.vx * dt;
      s.y += s.vy * dt;
      if (s.own === "e") s.z = Math.max(16, s.z - 14 * dt);
      else s.z = damp(s.z, 24, 3, dt);
      let gone = s.t >= s.life;
      if (this.tick % 2 === 0) {
        if (s.fx === "fireball") {
          F.ember(s.x, s.y, s.z, chance(0.5) ? "#ff7a1a" : "#ffb03a", { r: 9, s: 15, up: 0.5, life: 0.6 });
          F.ember(s.x, s.y, s.z, "#ff5a14", { r: 7, s: 12, up: 0.4, life: 0.7 });
        } else if (s.fx === "bolt" || s.fx === "ember") F.ember(s.x, s.y, s.z, s.col, { r: 4, s: 8, up: 0.3, life: 0.45 });
        else if (s.fx === "vknife" || s.fx === "spit") F.ember(s.x, s.y, s.z, "#7fe05a", { r: 4, s: 6, up: 0.2, life: 0.5 });
        else if (s.fx === "crescent" && chance(0.7))
          F.ember(s.x + rnd(-24, 24) * Math.sin(s.a), s.y + rnd(-24, 24) * Math.cos(s.a), s.z, s.col, { r: 6, s: 8, up: 0.2, life: 0.5 });
        else if (s.fx === "orb") F.ember(s.x, s.y, s.z, s.col, { r: 5, s: 8, up: 0.2, life: 0.5 });
      }
      if (s.own === "p") {
        for (const e of this.enemies) {
          if (!this.alive(e) || e.hidden || s.seen.has(e)) continue;
          if (s.o.vis) {
            if (this.parts(e, (x, y, r) => d2(x, y, s.x, s.y) < (r + s.r) * (r + s.r))) {
              s.seen.add(e);
              if (s.o.boom || s.pierce-- <= 0) {
                gone = true;
                break;
              }
            }
            continue;
          }
          if (!this.parts(e, (x, y, r) => d2(x, y, s.x, s.y) < (r + s.r) * (r + s.r))) continue;
          s.seen.add(e);
          const o = s.o;
          if (o.boom) {
            gone = true;
            break;
          }
          this.hit(e, { ...o, ang: s.a });
          if (s.bounce > 0) {
            s.bounce--;
            let b = null,
              m = 250 * 250;
            for (const q of this.enemies)
              if (this.alive(q) && !q.hidden && !s.seen.has(q)) {
                const dd = d2(q.x, q.y, s.x, s.y);
                if (dd < m) {
                  m = dd;
                  b = q;
                }
              }
            if (b) {
              s.a = Math.atan2(b.y - s.y, b.x - s.x);
              s.vx = Math.cos(s.a) * s.spd;
              s.vy = Math.sin(s.a) * s.spd;
              s.life = s.t + 0.35;
              break;
            }
          }
          if (s.pierce-- <= 0) {
            gone = true;
            break;
          }
        }
        if (gone && s.o.boom) {
          const b = s.o.boom;
          this.explode(s.x, s.y, b.r, { ...b, kind: s.o.kind, vis: s.o.vis }, s.col);
          if (!s.o.vis) F.shake(0.18);
        }
      } else if (s.own === "e") {
        if (p.state !== "dead" && d2(p.x, p.y, s.x, s.y) < (s.r + 11) * (s.r + 11) && p.z < 30) {
          if (p.inv > 0) {
            if (!s.dodged) {
              s.dodged = true;
              this.hurt(s.dmg, s.src);
            }
          } else {
            this.hurt(s.dmg, s.src);
            gone = true;
          }
        }
        if (!gone && this.net.mp)
          for (const b of this.net.mates)
            if (b.state !== "dead" && !(b.fl & PF.dash) && d2(b.x, b.y, s.x, s.y) < 400) {
              gone = true;
              break;
            }
        if (!gone)
          for (const b of this.bots)
            if (b.state !== "dead" && d2(b.x, b.y, s.x, s.y) < 400) {
              this.botHurt(b, s.dmg, s.src);
              gone = true;
              break;
            }
        if (gone && s.t < s.life) F.burst(s.x, s.y, s.z, 7, s.col, { sp: 130, s: 7 });
      } else {
        const e = s.te;
        if (!e || !this.alive(e)) gone = true;
        else {
          const a = Math.atan2(e.y - s.y, e.x - s.x);
          s.vx = Math.cos(a) * s.spd;
          s.vy = Math.sin(a) * s.spd;
          s.a = a;
          if (d2(e.x, e.y, s.x, s.y) < (e.r + 10) * (e.r + 10)) {
            this.botHit(s.bot, e, s.dmg);
            F.burst(s.x, s.y, s.z, 6, s.col, { sp: 140, s: 8 });
            gone = true;
          }
        }
      }
      if (gone) L.splice(i, 1);
    }
  },
  stepZones(dt) {
    const p = this.p,
      F = this.fx;
    for (let i = this.zones.length - 1; i >= 0; i--) {
      const z = this.zones[i];
      z.t += dt;
      z.next -= dt;
      if (z.vis) {
        if (z.t >= z.dur) this.zones.splice(i, 1);
        continue;
      }
      if (z.kind === "snare") {
        if (z.t > z.arm && !z.trig) {
          let any = false;
          this.near(z.x, z.y, z.r * 0.8, () => {
            any = true;
          });
          if (any || z.t > 6) {
            z.trig = z.t;
            this.sfx("blink", z);
            F.ring(z.x, z.y, z.r, z.r * 0.4, 0.4, "#b8a8ff", 8);
            this.near(z.x, z.y, z.r * 1.1, (e) => {
              if (e.boss) return;
              if (e.puppet) {
                this.net.hit(e, 0, { stun: 1.8 });
                return;
              }
              e.stun = Math.max(e.stun, 1.8);
              if (e.state === "wind") this.interrupt(e);
            });
          }
        }
        if (z.trig && this.tal("barbed") && z.t - z.trig < 0.5)
          this.near(z.x, z.y, z.r * 1.9, (e) => {
            if (e.boss) return;
            const a = Math.atan2(z.y - e.y, z.x - e.x),
              d = hyp(z.x - e.x, z.y - e.y);
            if (d > 14) this.move(e, Math.cos(a) * 340 * dt, Math.sin(a) * 340 * dt);
          });
        if (z.trig && z.t - z.trig > 0.75) {
          this.explode(
            z.x,
            z.y,
            z.r * 1.3,
            { c: 3, kind: "shadow", kb: 40, heavy: true, bleed: this.tal("barbed") ? 1.5 : 0 },
            "#8a6cff",
            true
          );
          F.shake(0.3);
          this.zones.splice(i, 1);
          continue;
        }
      } else if (z.kind === "echo") {
        if (z.next <= 0) {
          z.next = z.every;
          let b = null,
            m = 420 * 420;
          for (const e of this.enemies)
            if (this.alive(e) && !e.hidden) {
              const dd = d2(e.x, e.y, z.x, z.y);
              if (dd < m) {
                m = dd;
                b = e;
              }
            }
          if (b) {
            const a = Math.atan2(b.y - z.y, b.x - z.x);
            z.face = Math.cos(a) > 0 ? 1 : -1;
            this.shoot({
              a,
              spd: 820,
              r: 9,
              life: 0.55,
              fx: "knife",
              c: 0.6,
              kind: "shadow",
              kb: 8,
              col: "#c8a8ff",
              poison: this.tal("toxic") * 0.07,
              o: { x: z.x, y: z.y, z: 26 },
            });
            this.sfx("knives", z, 0.6);
          }
        }
      } else if (z.next <= 0 && z.kind !== "phantom") {
        z.next = z.every;
        if (z.foe) {
          if (p.state !== "dead" && p.z < 20 && d2(p.x, p.y, z.x, z.y) < z.r * z.r && p.inv <= 0) this.hurt(z.dmg, z.src);
        } else this.near(z.x, z.y, z.r, (e) => this.hit(e, { c: z.c, kind: "fire", burn: 0.3, quiet: true, noProc: true }));
      }
      if ((z.kind === "fire" || z.kind === "lava") && this.tick % 4 === 0) {
        const a = R() * TAU,
          r = Math.sqrt(R()) * z.r;
        F.ember(z.x + Math.cos(a) * r, z.y + Math.sin(a) * r, 2, chance(0.5) ? "#ff7a1a" : "#ffb84a", { r: 3, s: 13, up: 1.2, life: 0.8 });
      }
      if (z.t >= z.dur) this.zones.splice(i, 1);
    }
  },

  /* ---- bosses ---- */
  makeBoss(id, x, y, level, o = {}) {
    const B = BOSSES[id],
      max = Math.round(mobHp(level) * B.hp * (o.hpK || 1)),
      wy = B.rig === "wyrm";
    const e = {
      id: this.rift ? uid() : "boss." + id,
      gk: this.rift ? null : "b." + B.zone,
      puppet: null,
      type: id,
      def: { hp: 9, float: true, range: 999 },
      bd: B,
      boss: id,
      name: B.name,
      level,
      x,
      y,
      z: 0,
      px: x,
      py: y,
      pz: 0,
      vx: 0,
      vy: 0,
      kx: 0,
      ky: 0,
      r: wy ? 40 : 46,
      h: wy ? 60 : 150,
      sc: 1,
      hp: max,
      max,
      dmg: mobDmg(level) * B.dmg * (o.dmgK || 1),
      spd: 170,
      state: "idle",
      st: 0,
      cd: 2.2,
      tgt: null,
      sx: x,
      sy: y,
      home: { x, y },
      dots: {},
      stun: 0,
      chill: 0,
      crip: 0,
      mark: 0,
      flash: 0,
      alert: 0,
      ph: 0,
      face: 1,
      atk: 0,
      dead: false,
      deadT: 0,
      heavy: true,
      zone: B.zone,
      dir: R() * TAU,
      blood: B.col,
      phase: 1,
      mv: null,
      segs: null,
    };
    if (wy) {
      e.segs = [];
      e.trail = [];
      const n = B.segs;
      for (let i = 0; i < n * 9; i++) e.trail.push({ x: x - Math.cos(e.dir) * i * 5, y: y - Math.sin(e.dir) * i * 5 });
      for (let i = 0; i < n; i++) {
        const s = 1.06 - (i / n) * 0.62;
        e.segs.push({ x, y, z: 0, px: x, py: y, pz: 0, r: 30 * s, s, a: 0 });
      }
      this.trailStep(e, 0);
      for (const s of e.segs) {
        s.px = s.x;
        s.py = s.y;
      }
    } else e.hands = [-1, 1].map((s) => ({ s, x: x + s * 95, y: y + 20, z: 62, ox: 0, oy: 0, k: 0 }));
    this.enemies.push(e);
    return e;
  },
  trailStep(e) {
    const T0 = e.trail,
      h = T0[0];
    if (hyp(e.x - h.x, e.y - h.y) > 5) {
      T0.unshift({ x: e.x, y: e.y });
      while (T0.length > e.segs.length * 9 + 8) T0.pop();
    }
    let j = 0,
      acc = 0,
      prev = { x: e.x, y: e.y },
      want = 40;
    for (let i = 0; i < e.segs.length; i++) {
      const s = e.segs[i];
      while (j < T0.length - 1 && acc < want) {
        const d = hyp(T0[j].x - prev.x, T0[j].y - prev.y);
        if (acc + d >= want) {
          const u = (want - acc) / (d || 1);
          prev = { x: lerp(prev.x, T0[j].x, u), y: lerp(prev.y, T0[j].y, u) };
          acc = want;
          break;
        }
        acc += d;
        prev = T0[j];
        j++;
      }
      s.x = prev.x;
      s.y = prev.y;
      const b = i ? e.segs[i - 1] : e;
      s.a = Math.atan2(b.y - s.y, b.x - s.x);
      s.z = Math.max(0, Math.sin(this.time * 3.4 - i * 0.62)) * 15 + (e.under > 0 ? -70 * clamp(e.under * 3 - i * 0.12, 0, 1) : 0);
      want += 34 * s.s;
    }
  },
  engage(e) {
    if (e.engaged) return;
    e.engaged = true;
    e.engAt = performance.now();
    const near = this.rift || hyp(this.p.x - e.home.x, this.p.y - e.home.y) < 1500;
    if (!e.puppet && this.net.mp) this.net.shout({ k: "engage", boss: e.type });
    if (!near) {
      e.cd = 1.2;
      e.tgt = this.p;
      return;
    }
    e.cd = 1.2;
    e.tgt = this.p;
    this.combat = 8;
    this.sig.boss.set({ id: e.id, name: e.name, level: e.level });
    this.setTarget(e);
    this.sfx("roar", e);
    this.fx.shake(0.7);
    this.fx.ring(e.x, e.y, 30, 420, 0.8, e.bd.col, 26);
    this.banner(e.name, e.zone === "rift" ? "Rift Tyrant" : "World Boss", "boss");
    if (!this.rift && !this.net.mp && !e.puppet) this.callHelp(e);
  },
  resetBoss(e) {
    e.engaged = false;
    if (e.parts && e.parts.size > 1) e.max = Math.round(e.max / (1 + 0.7 * (e.parts.size - 1)));
    e.parts = null;
    e.foe = null;
    e.tagged = false;
    if (!e.puppet) e.hp = e.max;
    else {
      this.sig.boss.set(null);
      return;
    }
    e.hp = e.max;
    e.phase = 1;
    e.mv = null;
    e.under = 0;
    e.hidden = false;
    e.dots = {};
    this.teles = this.teles.filter((t) => t.src !== e);
    this.sig.boss.set(null);
    for (const b of this.bots) if (b.boss === e) b.boss = null;
  },
  stepBoss(e, dt) {
    const p = this.p,
      B = e.bd,
      wy = !!e.segs,
      mp = this.net.mp;
    e.st += dt;
    e.ph += dt;
    const dp = hyp(e.x - p.x, e.y - p.y),
      hd = hyp(p.x - e.home.x, p.y - e.home.y),
      L = mp ? this.net.alive(e.home.x, e.home.y, 1500) : null;
    if (!e.engaged) {
      if ((p.state !== "dead" && dp < 330 && !this.buffs.vanish) || (mp && this.net.near(e.x, e.y, 330).m)) this.engage(e);
      else if (wy) {
        const a = this.time * 0.35,
          tx = e.home.x + Math.cos(a) * 170,
          ty = e.home.y + Math.sin(a) * 170;
        this.steer(e, tx, ty, 95, 2.2, dt);
        this.trailStep(e);
      }
      return;
    }
    if (mp ? !L.length : hd > 1500 || (p.state === "dead" && p.st > 7 && !this.rift)) {
      this.resetBoss(e);
      return;
    }
    if (hd > 1080 && !this.rift && this.time - (e.warnT || -9) > 5) {
      e.warnT = this.time;
      this.toast(`Go back, or ${e.name.split(",")[0]} will recover`, "warn");
    }
    if (hd < 1500) this.combat = Math.max(this.combat, 2);
    if (e.phase === 1 && e.hp < e.max * 0.5) {
      e.phase = 2;
      this.sfx("roar", e);
      this.fx.shake(0.8);
      this.fx.ring(e.x, e.y, 30, 380, 0.7, B.col, 24);
      this.slow = 0.35;
      this.slowK = 0.4;
      const L = this.rift ? ZONE_MOBS[this.world.theme] : ZONE_MOBS[B.zone];
      for (let i = 0; i < 4; i++) {
        const a = (i / 4) * TAU,
          x = e.home.x + Math.cos(a) * 240,
          y = e.home.y + Math.sin(a) * 240;
        if (this.world.solid(x, y) > 20) {
          const q = this.makeEnemy(pick(L), x, y, e.level, {
            hpK: 0.7 * (this.rift ? this.rift.hpK : 1),
            dmgK: this.rift ? this.rift.dmgK : 1,
            gk: this.rift ? null : e.gk,
            zone: B.zone,
          });
          if (e.gk) this.net.sent.delete(e.gk);
          q.tgt = p.state === "dead" ? null : p;
          q.state = "chase";
          q.add = true;
          this.fx.smoke(x, y, 20, 10, "#4a2f6c", { s: 26 });
        }
      }
    }
    let foe = p;
    if (p.state === "dead" || this.buffs.vanish) {
      foe = this.bots.find((b) => b.boss === e && b.state !== "dead") || p;
    }
    if (mp && L.length) {
      if (!e.foe || !L.includes(e.foe) || e.foe.hid || (e.foeT -= dt) <= 0) {
        e.foe = pick(L);
        e.foeT = rnd(6, 10);
      }
      foe = e.foe;
    }
    const fa = Math.atan2(foe.y - e.y, foe.x - e.x),
      quick = e.phase === 2 ? 0.8 : 1;
    if (e.mv) this.bossMove(e, dt, foe);
    else {
      e.cd -= dt;
      e.atk = Math.max(0, e.atk - dt * 2);
      if (wy) {
        const orb = this.time * 0.9 + (e.phase === 2 ? 1 : 0),
          tx = foe.x + Math.cos(orb) * 215,
          ty = foe.y + Math.sin(orb) * 215;
        this.steer(
          e,
          lerp(tx, e.home.x, clamp((hyp(e.x - e.home.x, e.y - e.home.y) - 330) / 200, 0, 1)),
          lerp(ty, e.home.y, clamp((hyp(e.x - e.home.x, e.y - e.home.y) - 330) / 200, 0, 1)),
          190 / quick,
          2.7,
          dt
        );
      } else {
        const d = hyp(foe.x - e.x, foe.y - e.y);
        if (d > 190) {
          e.vx = damp(e.vx, (Math.cos(fa) * 92) / quick, 3, dt);
          e.vy = damp(e.vy, (Math.sin(fa) * 92) / quick, 3, dt);
        } else {
          e.vx = damp(e.vx, 0, 3, dt);
          e.vy = damp(e.vy, 0, 3, dt);
        }
        e.x += e.vx * dt;
        e.y += e.vy * dt;
        e.face = foe.x > e.x ? 1 : -1;
      }
      if (e.cd <= 0) {
        let m;
        do m = pick(B.moves);
        while (m === e.lastMv && B.moves.length > 1);
        e.lastMv = m;
        e.mv = m;
        e.st = 0;
        e.step = 0;
        e.aim = fa;
        this.bossStart(e, m, foe, fa);
      }
    }
    if (wy) this.trailStep(e);
    else
      for (const h of e.hands) {
        if (h.busy) continue;
        const bob = Math.sin(this.time * 2 + h.s) * 7;
        h.x = damp(h.x, e.x + h.s * 98, 7, dt);
        h.y = damp(h.y, e.y + 18, 7, dt);
        h.z = damp(h.z, 64 + bob, 7, dt);
      }
  },
  steer(e, tx, ty, spd, turn, dt) {
    const a = Math.atan2(ty - e.y, tx - e.x),
      d = angDiff(e.dir, a);
    e.dir += clamp(d, -turn * dt, turn * dt);
    const wob = Math.sin(this.time * 4) * 0.28;
    e.x += Math.cos(e.dir + wob) * spd * dt;
    e.y += Math.sin(e.dir + wob) * spd * dt;
    e.face = Math.cos(e.dir) > 0 ? 1 : -1;
  },
  bossStart(e, m, foe, fa) {
    const mp = this.net.mp,
      q = e.phase === 2 ? 0.86 : 1,
      A = (o) => this.tele(e, { ...o, dur: o.dur * q }),
      rng = () => ({ x: foe.x + rnd(-250, 250), y: foe.y + rnd(-250, 250) }),
      poolK = e.type === "thornwyrm" ? "poison" : e.type === "prismwyrm" ? "crystal" : "lava";
    switch (m) {
      case "charge":
        e.dir = fa;
        A({ shape: "line", x: e.x, y: e.y, ang: fa, len: 640, w: 46, dur: 1.05, dmg: e.dmg * 1.25, big: true });
        e.end = 1.05 * q + 0.55;
        break;
      case "breath":
        e.dir = fa;
        A({
          shape: "cone",
          x: e.x + Math.cos(fa) * 26,
          y: e.y + Math.sin(fa) * 26,
          ang: fa,
          r: 360,
          half: 0.52,
          dur: 1.25,
          dmg: e.dmg * 1.2,
          fx: "fire",
          big: true,
        });
        e.end = 1.25 * q + 0.5;
        break;
      case "rain": {
        const n = e.phase === 2 ? 13 : 9;
        for (let i = 0; i < n; i++) {
          const c = i === 0 ? { x: foe.x, y: foe.y } : rng();
          this.after(i * 0.11, () => {
            if (!this.alive(e)) return;
            A({
              shape: "circle",
              x: c.x,
              y: c.y,
              r: 68,
              dur: 1.05,
              dmg: e.dmg * 0.9,
              fall: true,
              pool: i % 4 === 0 ? 4 : 0,
              poolKind: poolK,
              boom: e.bd.col,
            });
          });
        }
        e.end = 1.5;
        break;
      }
      case "novaring": {
        const w = e.phase === 2 ? 3 : 2;
        for (let k = 0; k < w; k++)
          this.after(0.55 + k * 0.42, () => {
            if (!this.alive(e)) return;
            const n = 16;
            for (let i = 0; i < n; i++) this.eshot(e, ((i + (k % 2) * 0.5) / n) * TAU, 215, 11, 0.7, "orb", e.bd.col, 3);
            this.sfx("bolt", e);
            this.fx.flash(e.x, e.y, 40, 110, e.bd.col, 0.25);
          });
        e.end = 0.6 + w * 0.42;
        break;
      }
      case "donut":
        A({ shape: "donut", x: e.x, y: e.y, r0: 118, r: 400, dur: 1.45, dmg: e.dmg * 1.3, big: true, fx: "fire" });
        if (e.phase === 2)
          this.after(1.5 * q, () => {
            if (this.alive(e)) A({ shape: "circle", x: e.x, y: e.y, r: 150, dur: 0.9, dmg: e.dmg * 1.2, big: true });
          });
        e.end = 1.5 * q + (e.phase === 2 ? 0.95 : 0.2);
        break;
      case "beams": {
        const n = e.phase === 2 ? 5 : 3,
          w = 2;
        for (let k = 0; k < w; k++)
          this.after(k * 0.8 * q, () => {
            if (!this.alive(e)) return;
            const b = Math.atan2(foe.y - e.y, foe.x - e.x);
            for (let i = 0; i < n; i++)
              A({
                shape: "line",
                x: e.x,
                y: e.y,
                ang: b + (i / n) * TAU + (k * Math.PI) / n,
                len: 600,
                w: 22,
                dur: 1.0,
                dmg: e.dmg,
                fx: "beam",
                col: "#ff4ad0",
              });
          });
        e.end = 1.0 * q + 0.8 * q + 0.25;
        break;
      }
      case "burrow":
        e.end = 2.7;
        e.under = 0.01;
        this.sfx("slam", e);
        this.fx.smoke(e.x, e.y, 6, 20, "#7a6c58", { s: 30, a: 0.6 });
        this.after(0.5, () => {
          if (this.alive(e))
            this.tele(e, {
              shape: "circle",
              x: foe.x,
              y: foe.y,
              r: 158,
              dur: 1.75,
              dmg: e.dmg * 1.5,
              big: true,
              follow: mp ? (foe === this.p ? this.net.id : foe.id) || true : true,
            });
        });
        break;
      case "fists":
        for (let k = 0; k < (e.phase === 2 ? 4 : 2); k++)
          this.after(k * 0.55, () => {
            if (!this.alive(e)) return;
            const h = e.hands[k % 2],
              x = foe.x + (foe.vx || 0) * 0.3,
              y = foe.y + (foe.vy || 0) * 0.3;
            h.busy = 1;
            h.tx = x;
            h.ty = y;
            h.t = 0;
            h.fx = h.x;
            h.fy = h.y;
            h.fz = h.z;
            h.dur = 0.85 * q;
            A({ shape: "circle", x, y, r: 98, dur: 0.85, dmg: e.dmg * 1.1, big: true });
          });
        e.end = (e.phase === 2 ? 2.2 : 1.1) + 0.9 * q;
        break;
      default: {
        const X = foe.x,
          Y = foe.y;
        for (let k = 0; k < 2; k++)
          this.after(k * 0.75 * q, () => {
            if (!this.alive(e)) return;
            for (let i = 0; i < 2; i++) {
              const b = (i * Math.PI) / 2 + (k * Math.PI) / 4;
              A({
                shape: "line",
                x: X - Math.cos(b) * 330,
                y: Y - Math.sin(b) * 330,
                ang: b,
                len: 660,
                w: 30,
                dur: 0.95,
                dmg: e.dmg,
                fx: "beam",
                col: "#ff4ad0",
              });
            }
          });
        e.end = 1.9 * q;
      }
    }
  },
  bossMove(e, dt, foe) {
    const q = e.phase === 2 ? 0.86 : 1;
    e.atk = damp(e.atk, 1, 7, dt);
    const m = e.mv;
    if (e.hands)
      for (const h of e.hands)
        if (h.busy) {
          h.t += dt;
          const u = clamp(h.t / h.dur, 0, 1),
            k = easeInOut(Math.min(1, u * 1.35));
          h.x = lerp(h.fx, h.tx, k);
          h.y = lerp(h.fy, h.ty, k);
          h.z = u < 0.78 ? lerp(h.fz, 175, Math.sin((Math.min(1, u / 0.6) * Math.PI) / 2)) : lerp(175, 16, Math.pow((u - 0.78) / 0.22, 2));
          if (h.t > h.dur + 0.3) h.busy = 0;
        }
    if (m === "charge" && e.st > 1.05 * q && e.st < 1.05 * q + 0.45) {
      const v = 640 / 0.45;
      e.x += Math.cos(e.aim) * v * dt;
      e.y += Math.sin(e.aim) * v * dt;
      this.fx.shake(0.05);
      this.fx.smoke(e.x, e.y, 6, 2, "#8d8274", { s: 26, a: 0.4 });
    } else if (m === "burrow") {
      if (e.st < 0.6) {
        e.under = clamp(e.st / 0.6, 0, 1);
      } else if (e.st < 2.2) {
        e.under = 1;
        e.hidden = true;
        const t = this.teles.find((x) => x.src === e && x.follow);
        if (t) {
          e.x = t.x;
          e.y = t.y;
          e.trail.forEach((v) => {
            v.x = t.x;
            v.y = t.y;
          });
        }
      } else {
        if (e.hidden) {
          e.hidden = false;
          this.fx.shake(0.8);
          this.fx.smoke(e.x, e.y, 10, 30, "#8d7c62", { s: 40, a: 0.6, sp: 260 });
          this.fx.burst(e.x, e.y, 10, 40, e.bd.col, { sp: 420, up: 380, s: 13 });
          this.sfx("roar", e, 0.7);
          e.dir = R() * TAU;
        }
        e.under = Math.max(0, 1 - (e.st - 2.2) / 0.3);
        this.steer(e, foe.x, foe.y, 240, 1, dt);
      }
    } else if (e.segs && m !== "charge" && m !== "breath") this.steer(e, e.home.x, e.home.y, 46, 1.2, dt);
    e.z = e.under > 0 ? -70 * e.under : 0;
    if (m === "breath" && e.st > 1.2 * q && e.st < 1.3 * q) this.sfx("fireball", e);
    if (e.st >= e.end) {
      e.mv = null;
      e.under = 0;
      e.hidden = false;
      e.z = 0;
      e.cd = (this.rift ? 1.15 : 1.35) * (e.phase === 2 ? 0.66 : 1) * rnd(0.85, 1.2);
    }
  },
  bossDown(e) {
    const c = this.c;
    this.slow = 1.1;
    this.slowK = 0.25;
    this.fx.shake(1);
    this.sfx("roar", e);
    this.sfx("meteor", e);
    for (let i = 0; i < 7; i++) {
      const s = e.segs ? pick(e.segs) : { x: e.x + rnd(-70, 70), y: e.y + rnd(-40, 40) };
      this.after(0.05 + i * 0.13, () => {
        this.fx.flash(s.x, s.y, 30, 150, e.bd.col, 0.3);
        this.fx.burst(s.x, s.y, 20, 26, e.bd.col, { sp: 330, up: 320, s: 12 });
        this.sfx("explode", s, 0.7);
      });
    }
    if (e.segs) for (const s of e.segs) this.fx.smoke(s.x, s.y, 14, 3, "#3a3040", { s: 28 });
    if (this.net.mp) this.slow = 0;
    for (const q of this.enemies) if (q.add && !q.dead && !q.puppet) this.after(rnd(0.2, 0.8), () => this.kill(q, false));
    c.bossKills[e.type] = (c.bossKills[e.type] || 0) + 1;
    this.sig.boss.set(null);
    this.quest("boss", e.type, e.zone);
    this.banner(e.name.split(",")[0] + " has fallen", "Loot has dropped", "level");
    if (!this.rift) {
      this.bossCd[e.zone] = this.time + 300;
      this.after(1.4, () => this.react("bossdown", 5));
      for (const b of this.bots) b.boss = null;
    }
    this.persist(true);
  },
});

/* ---- Simulated players, loot, quests, chat, rifts, town services ---- */
Object.assign(Game.prototype, {
  /* ===== simulated players ===== */
  seedBots(n) {
    const names = [...BOT_NAMES].sort(() => R() - 0.5);
    this.botPool = names;
    for (let i = 0; i < n; i++) this.addBot(true);
  },
  addBot(town, at) {
    const name = this.botPool.length ? this.botPool.pop() : pick(BOT_NAMES),
      cls = pick(CLASS_KEYS),
      lvl = clamp(this.c.level + irnd(-3, 6), 1, MAX_LEVEL),
      a = R() * TAU,
      r = rnd(120, 430);
    const b = {
      id: uid(),
      bot: true,
      name,
      guild: chance(0.8) ? pick(GUILDS) : "",
      title: chance(0.5) ? pick(TITLES) : "",
      cls,
      look: irnd(0, 3),
      level: lvl,
      x: at ? at.x : Math.cos(a) * r,
      y: at ? at.y : Math.sin(a) * r,
      z: 0,
      px: 0,
      py: 0,
      vx: 0,
      vy: 0,
      r: 12,
      h: 52,
      max: 100,
      hp: 100,
      state: "idle",
      st: rnd(0, 5),
      wait: rnd(1, 7),
      face: chance(0.5) ? 1 : -1,
      back: false,
      mv: 0,
      ph: 0,
      atk: -1,
      cd: rnd(0, 1),
      tgt: null,
      boss: null,
      spd: rnd(195, 235),
      gx: null,
      gy: 0,
      town: !!town,
      skill: rnd(0.35, 0.95),
    };
    b.px = b.x;
    b.py = b.y;
    this.bots.push(b);
    return b;
  },
  stepBots(dt) {
    const p = this.p;
    if (this.rift) return;
    for (let i = this.bots.length - 1; i >= 0; i--) {
      const b = this.bots[i],
        far = hyp(b.x - p.x, b.y - p.y);
      b.st += dt;
      b.cd -= dt;
      if (b.sayT > 0) b.sayT -= dt;
      if (far > 1650 && !b.boss) {
        this.botPool.push(b.name);
        this.bots.splice(i, 1);
        continue;
      }
      if (b.state === "dead") {
        if (b.st > 7) {
          b.state = "idle";
          b.hp = b.max;
          b.st = 0;
          this.fx.ring(b.x, b.y, 6, 60, 0.4, "#ffd98a", 8);
        }
        continue;
      }
      b.hp = Math.min(b.max, b.hp + (b.tgt || b.boss ? 2 : 14) * dt);
      let tx = 0,
        ty = 0;
      const rng = CLASSES[b.cls].abilities[0] === "twinfang" ? 64 : 260;
      if (b.boss && !this.alive(b.boss)) b.boss = null;
      if (b.tgt && !this.alive(b.tgt)) b.tgt = null;
      const foe = b.boss || b.tgt;
      if (foe) {
        const q = foe.segs ? this.closestTo(foe, b) : foe,
          dx = q.x - b.x,
          dy = q.y - b.y,
          d = hyp(dx, dy) || 1,
          want = rng * 0.85 + foe.r * 0.7;
        let dodge = false;
        for (const t of this.teles)
          if (!t.mine && t.t / t.dur > 1 - b.skill * 0.75 && this.inTele(t, b)) {
            const a = t.shape === "line" ? t.ang + Math.PI / 2 : Math.atan2(b.y - t.y, b.x - t.x) + (t.shape === "donut" ? Math.PI : 0);
            tx = Math.cos(a) * b.spd * 1.35;
            ty = Math.sin(a) * b.spd * 1.35;
            dodge = true;
            break;
          }
        if (!dodge) {
          if (d > want) {
            tx = (dx / d) * b.spd;
            ty = (dy / d) * b.spd;
          } else if (d < want * 0.5 && rng > 100) {
            tx = (-dx / d) * b.spd * 0.7;
            ty = (-dy / d) * b.spd * 0.7;
          } else {
            const s = b.skill > 0.6 ? 1 : -1;
            tx = (-dy / d) * b.spd * 0.3 * s;
            ty = (dx / d) * b.spd * 0.3 * s;
          }
        }
        if (d < want + 60 && b.cd <= 0 && !foe.hidden) {
          b.cd = rnd(0.75, 1.15);
          b.atk = 0;
          b.face = dx > 0 ? 1 : -1;
          b.back = dy < -Math.abs(dx) * 0.6;
          const v = foe.boss ? foe.max * 0.0007 * rnd(0.8, 1.2) : foe.max * rnd(0.07, 0.12),
            a = Math.atan2(dy, dx);
          if (rng < 100) {
            this.fx.slash(b.x, b.y, 26, a, 84, 1.1, 0.2, LOOKS[b.cls][b.look].glow, chance(0.5) ? 1 : -1, 0.8);
            this.botHit(b, foe, v);
            this.sfx("swing", b, 0.35);
          } else {
            this.shots.push({
              x: b.x,
              y: b.y,
              z: 28,
              px: b.x,
              py: b.y,
              pz: 28,
              vx: 0,
              vy: 0,
              a,
              spd: 620,
              r: 8,
              life: 1.4,
              t: 0,
              own: "b",
              bot: b,
              te: foe,
              dmg: v,
              fx: b.cls === "pyromancer" ? "bolt" : "knife",
              col: LOOKS[b.cls][b.look].glow,
            });
            this.sfx(b.cls === "pyromancer" ? "bolt" : "knives", b, 0.3);
          }
        }
        if (!b.boss && b.hp < 26) {
          b.tgt = null;
          b.state = "walk";
          const a = Math.atan2(-dy, -dx);
          b.gx = b.x + Math.cos(a) * 320;
          b.gy = b.y + Math.sin(a) * 320;
        }
      } else if (b.state === "walk" && b.gx !== null) {
        const dx = b.gx - b.x,
          dy = b.gy - b.y,
          d = hyp(dx, dy);
        if (d < 14 || b.st > 9) {
          b.state = "idle";
          b.st = 0;
          b.wait = b.town ? rnd(3, 14) : rnd(0.4, 2);
          b.gx = null;
        } else {
          tx = (dx / d) * b.spd;
          ty = (dy / d) * b.spd;
        }
      } else if (b.st > b.wait) {
        b.st = 0;
        let e = null;
        if (!b.town || hyp(b.x, b.y) > HUB_R + 60) {
          let m = 460 * 460;
          for (const q of this.enemies)
            if (this.alive(q) && !q.boss && !q.elite && q.tgt !== p) {
              const dd = d2(q.x, q.y, b.x, b.y);
              if (dd < m) {
                m = dd;
                e = q;
              }
            }
        }
        if (e) b.tgt = e;
        else {
          for (let k = 0; k < 6; k++) {
            let x, y;
            if (b.town) {
              if (chance(0.06)) {
                b.town = false;
                const z = pick(ZONE_KEYS.filter((v) => ZONES[v].min <= b.level + 2)),
                  g = onRoad(z || "woods", 900);
                x = g.x;
                y = g.y;
                b.gx = x;
                b.gy = y;
                b.state = "walk";
                b.st = -10;
                break;
              }
              const s = pick([
                [-330, -20],
                [400, -60],
                [215, -250],
                [40, 500],
                [0, 120],
                [-120, -90],
                [150, 60],
                [-200, 200],
              ]);
              x = s[0] + rnd(-60, 60);
              y = s[1] + rnd(-34, 50);
            } else {
              const a = R() * TAU,
                r = rnd(90, 330);
              x = b.x + Math.cos(a) * r;
              y = b.y + Math.sin(a) * r;
            }
            if (this.world.solid(x, y) > 24) {
              b.gx = x;
              b.gy = y;
              b.state = "walk";
              break;
            }
          }
        }
      }
      b.vx = damp(b.vx, tx, 9, dt);
      b.vy = damp(b.vy, ty, 9, dt);
      const sp = hyp(b.vx, b.vy);
      if (sp > 3) this.move(b, b.vx * dt, b.vy * dt);
      b.mv = damp(b.mv, clamp(sp / 140, 0, 1), 10, dt);
      b.ph += sp * dt * 0.052;
      if (b.atk < 0 && sp > 24) {
        if (Math.abs(b.vx) > 12) b.face = b.vx > 0 ? 1 : -1;
        b.back = b.vy < -Math.abs(b.vx) * 0.6;
      }
      if (b.atk >= 0) {
        b.atk += dt / 0.32;
        if (b.atk >= 1) b.atk = -1;
      }
    }
  },
  closestTo(e, b) {
    let r = e,
      m = d2(e.x, e.y, b.x, b.y);
    for (const s of e.segs) {
      const dd = d2(s.x, s.y, b.x, b.y);
      if (dd < m) {
        m = dd;
        r = s;
      }
    }
    return r;
  },
  botHit(b, e, v) {
    if (!this.alive(e)) return;
    e.hp -= v;
    e.flash = 0.08;
    if (!e.boss && !e.tgt) {
      e.tgt = b;
      e.state = e.state === "wind" ? "wind" : "chase";
    }
    if (e.hp <= 0) this.kill(e, false);
  },
  botHurt(b, v, src) {
    b.hp -= clamp((v / (this.s.hp * 0.9)) * 100, 8, 34);
    this.fx.burst(b.x, b.y, 28, 5, "#ff5a5a", { sp: 120, s: 6 });
    if (b.hp <= 0) {
      b.state = "dead";
      b.st = 0;
      b.tgt = null;
      b.hp = 0;
      if (chance(0.5))
        this.after(rnd(1, 3), () => this.botSay(b, pick(["lag", "ok who aggroed", "one sec running back", "worth it", "my bad"])));
    }
  },
  callHelp(e) {
    const n = irnd(4, 6);
    this.say("system", "", `${e.name} has been engaged in ${ZONES[e.zone].name}!`);
    this.after(rnd(1, 2), () => this.react("boss", 4, { boss: e.name.split(",")[0] }));
    for (const b of this.bots)
      if (b.state !== "dead" && hyp(b.x - e.x, b.y - e.y) < 1500 && !b.boss) {
        b.boss = e;
        b.town = false;
      }
    for (let i = 0; i < n; i++)
      this.after(rnd(2.5, 11), () => {
        if (!this.alive(e) || !e.engaged || this.rift || this.bots.filter((q) => q.boss === e).length >= 7) return;
        for (let k = 0; k < 10; k++) {
          const a = R() * TAU,
            x = e.home.x + Math.cos(a) * 640,
            y = e.home.y + Math.sin(a) * 640;
          if (this.world.solid(x, y) < 30 || hyp(x - this.p.x, y - this.p.y) < 420) continue;
          const b = this.addBot(false, { x, y });
          b.boss = e;
          b.st = 0;
          if (chance(0.4)) this.botSay(b, pick(["here!", "made it", "what phase", "lets go", "hi all"]));
          break;
        }
      });
  },

  /* ===== chat ===== */
  botSay(b, text) {
    this.say("global", b.name, text, { guild: b.guild });
    b.say = text;
    b.sayT = 4.2;
  },
  fill(t, x = {}) {
    return t
      .replace("{p}", this.c ? this.c.name : "you")
      .replace("{boss}", x.boss || BOSSES[ZONE_BOSS[pick(ZONE_KEYS)]].name.split(",")[0])
      .replace(/\{n\}/g, x.n || irnd(2, Math.max(4, (this.c ? this.c.rift.best : 1) + 5)))
      .replace("{epic}", () => {
        const it = rollItem({ cls: pick(CLASS_KEYS), ilvl: this.c.level + irnd(0, 4), rar: chance(0.12) ? 4 : 3 });
        return `[${it.name}]`;
      });
  },
  react(kind, n, x) {
    if (this.net.peers.size) return;
    const L = [...CHAT[kind]].sort(() => R() - 0.5);
    let t = 0;
    for (let i = 0; i < Math.min(n, L.length); i++) {
      t += rnd(0.3, 1.5);
      const line = L[i];
      this.after(t, () => {
        if (!this.c) return;
        const near = this.bots.filter((b) => hyp(b.x - this.p.x, b.y - this.p.y) < 700),
          b = near.length && chance(0.7) ? pick(near) : null;
        if (b) this.botSay(b, this.fill(line, x));
        else this.say("global", pick(BOT_NAMES), this.fill(line, x), { guild: pick(GUILDS) });
      });
    }
  },
  chatter(dt) {
    if (this.net.peers.size) return; // real people are talking
    this.chatT -= dt;
    if (this.chatT > 0) return;
    this.chatT = rnd(7, 16);
    const u = R(),
      who = pick(BOT_NAMES),
      g = { guild: chance(0.7) ? pick(GUILDS) : "" };
    if (u < 0.5) {
      const near = this.bots.filter((b) => b.state !== "dead" && hyp(b.x - this.p.x, b.y - this.p.y) < 600);
      if (near.length && chance(0.45)) this.botSay(pick(near), this.fill(pick(CHAT.idle)));
      else this.say("global", who, this.fill(pick(CHAT.idle)), g);
    } else if (u < 0.74) this.say("trade", who, this.fill(pick(CHAT.trade)), g);
    else if (u < 0.92) this.say("lfg", who, this.fill(pick(CHAT.lfg)), g);
    else {
      const it = rollItem({ cls: pick(CLASS_KEYS), ilvl: this.c.level + irnd(0, 5), rar: chance(0.3) ? 4 : 3 });
      this.say("loot", who, `has looted [${it.name}]`, { rar: it.rar, guild: g.guild });
      if (it.rar === 4)
        this.after(1.6, () =>
          this.say("global", pick(BOT_NAMES), pick(["jealous", "gz", "no way", "link it", "that is a build"]), { guild: pick(GUILDS) })
        );
    }
  },
  sendChat(text) {
    text = cleanText(text, 120);
    if (!text || !this.c) return;
    this.say("global", this.c.name, text, { me: true });
    if (this.p) {
      this.p.say = text;
      this.p.sayT = 4.2;
    }
    if (this.net.peers.size) {
      if (!this.net.chat(text)) this.toast("Chat is reconnecting. That message was not sent.", "warn");
      return;
    }
    const t = text.toLowerCase();
    let k = "generic",
      n = 1;
    if (/\b(hi|hey|hello|yo|sup|good (morning|evening))\b/.test(t)) {
      k = "hello";
      n = 3;
    } else if (/\b(thanks|thank you|ty|thx)\b/.test(t)) k = "thanks";
    else if (/\b(where|how do i|map|find)\b/.test(t)) k = "where";
    else if (/\b(gg|gz|grats)\b/.test(t)) {
      k = "gz";
      n = 2;
    } else if (/\b(boss|wyrm|wb|lfg|lfm|inv|help)\b/.test(t)) {
      k = "boss";
      n = 2;
      for (const b of this.bots.slice(0, 3)) {
        b.town = false;
        b.state = "walk";
        b.gx = this.p.x + rnd(-70, 70);
        b.gy = this.p.y + rnd(-50, 50);
        b.st = 0;
      }
    }
    this.after(rnd(0.7, 1.6), () => this.react(k, n));
  },

  /* ===== loot ===== */
  toss(o, x, y) {
    const a = R() * TAU,
      v = rnd(40, 130);
    this.items.push({ id: uid(), x, y, z: 12, vx: Math.cos(a) * v, vy: Math.sin(a) * v, vz: rnd(180, 270), t: 0, ph: R() * TAU, ...o });
  },
  drop(e) {
    const c = this.c,
      L = e.level,
      big = e.boss ? 30 : e.elite ? 6 : 1,
      luck = (e.boss ? 0.9 : e.elite ? 0.45 : 0) + (this.rift ? this.rift.tier * 0.04 : 0),
      gm = (1 + this.s.gold / 100) * (this.s.uniq.gluttony ? 1.5 : 1);
    if (chance(0.72) || big > 1) {
      const g = Math.round((4 + L * 2.3) * rnd(0.6, 1.4) * big * gm),
        n = e.boss ? 9 : e.elite ? 4 : 1;
      for (let i = 0; i < n; i++) this.toss({ kind: "gold", amt: Math.max(1, Math.round(g / n)) }, e.x, e.y);
    }
    const min = e.boss ? 2 : e.elite ? 1 : 0,
      n = e.boss ? (this.rift ? 1 : 4) : e.elite ? (chance(0.45) ? 2 : 1) : chance(e.def.hp > 2 ? 0.27 : 0.15) ? 1 : 0;
    for (let i = 0; i < n; i++)
      this.toss(
        {
          kind: "item",
          item: rollItem({
            cls: c.cls,
            ilvl: L + irnd(0, 2) + (this.rift ? Math.floor(this.rift.tier * 0.7) : 0),
            luck,
            min: e.boss && i === 0 ? 3 : min,
          }),
        },
        e.x,
        e.y
      );
    if (chance(0.09) || big > 1) this.toss({ kind: "mat", mat: pick(["ore", "herb", "essence"]), amt: big > 5 ? irnd(3, 7) : 1 }, e.x, e.y);
    if (chance(0.05)) this.toss({ kind: "pot", pot: chance(0.7) ? "hp" : "en", amt: 1 }, e.x, e.y);
  },
  stepItems(dt) {
    const p = this.p,
      c = this.c,
      L = this.items;
    for (let i = L.length - 1; i >= 0; i--) {
      const o = L[i];
      o.t += dt;
      if (o.vz !== 0 || o.z > 0) {
        o.vz -= 620 * dt;
        o.z += o.vz * dt;
        o.x += o.vx * dt;
        o.y += o.vy * dt;
        if (this.world.solid(o.x, o.y) < 8) {
          o.x -= o.vx * dt;
          o.y -= o.vy * dt;
          o.vx *= -0.5;
          o.vy *= -0.5;
        }
        if (o.z <= 0) {
          o.z = 0;
          if (o.vz < -90) {
            o.vz *= -0.4;
            o.vx *= 0.5;
            o.vy *= 0.5;
          } else {
            o.vz = 0;
            o.vx = o.vy = 0;
            if (!o.land) {
              o.land = true;
              if (o.kind === "item" && o.item.rar >= 3) {
                this.sfx(o.item.rar === 4 ? "lootLegend" : "lootEpic", o);
                this.fx.flash(o.x, o.y, 8, 130, RARITY[o.item.rar].glow, 0.5);
                this.fx.ring(o.x, o.y, 6, 80, 0.5, RARITY[o.item.rar].glow, 10);
              }
            }
          }
        }
      }
      if (p.state === "dead" || o.t < 0.5) continue;
      const d = hyp(o.x - p.x, o.y - p.y),
        mag = o.kind === "item" ? 58 : 118;
      if (d < mag && !(o.kind === "item" && o.full > this.time)) {
        const k = clamp((mag - d) / mag, 0, 1) * 520 + 90;
        o.x += ((p.x - o.x) / (d || 1)) * k * dt;
        o.y += ((p.y - o.y) / (d || 1)) * k * dt;
      }
      if (d < 22) {
        if (o.kind === "gold") {
          c.gold += o.amt;
          this.snd.play("gold", 0, 0.7);
          this.fx.text(o.x, o.y, 40, "+" + fmt(o.amt), "gold");
          if (this.s.uniq.gluttony) this.heal(this.s.hp * 0.04);
          this.goldDirty = true;
        } else if (o.kind === "mat") {
          c.mats[o.mat] += o.amt;
          this.snd.play("loot", 0, 0.6);
          this.toast(`+${o.amt} ${MAT_NAME[o.mat]}`, "mat");
          this.changed();
        } else if (o.kind === "pot") {
          c.pots[o.pot] += o.amt;
          this.snd.play("loot", 0, 0.6);
          this.toast(o.pot === "hp" ? "+1 Health potion" : "+1 Elixir", "mat");
          this.changed();
        } else {
          if (c.bag.length >= BAG_SIZE) {
            if (!(o.full > this.time)) this.toast("Your bag is full", "warn");
            o.full = this.time + 4;
            continue;
          }
          this.gain(o.item);
        }
        L.splice(i, 1);
      } else if (o.t > 150) L.splice(i, 1);
    }
  },
  gain(it) {
    const c = this.c;
    c.bag.push(it);
    if (it.rar >= 4) this.net.shout({ k: "loot", name: it.name });
    this.snd.play("loot");
    this.toast(it.name, "loot", it);
    if (it.rar >= 4) {
      this.say("loot", c.name, `has looted [${it.name}]`, { rar: 4, me: true });
      this.after(0.8, () => this.react("loot", 3));
    }
    this.changed();
    this.persist(it.rar >= 2);
  },

  /* ===== world upkeep ===== */
  manage() {
    const p = this.p,
      w = this.world;
    if (this.goldDirty) {
      this.goldDirty = false;
      this.changed();
    }
    if (w.kind !== "reach") return;
    const mp = this.net.mp;
    this.net.manage();
    const cx = Math.floor(p.x / CHUNK),
      cy = Math.floor(p.y / CHUNK),
      cap = this.set.quality === "low" ? 34 : 52,
      vis = this.view.radius * 0.92;
    for (let j = -3; j <= 3; j++)
      for (let i = -3; i <= 3; i++) {
        const k = w.chunk(cx + i, cy + j).camp;
        if (!k || k.mobs || this.time < k.until || this.enemies.length > cap) continue;
        const d = hyp(k.x - p.x, k.y - p.y);
        if (d > 1250 || (d < Math.max(430, vis) && this.time - (this.arrive || -9) > (mp ? 3.4 : 0.8))) continue;
        if (mp && !this.net.mayClaim(k.x, k.y)) continue;
        this.spawnCamp(k);
      }
    const shed = new Set();
    for (let i = this.enemies.length - 1; i >= 0; i--) {
      const e = this.enemies[i],
        d = hyp(e.x - p.x, e.y - p.y);
      if (
        e.puppet
          ? d > KEEP
          : e.boss
            ? d > 2100 && !e.engaged
            : d > 1650 && !(mp && this.net.sharing(e) && this.net.near(e.x, e.y, 1300).m && d < 2600)
      ) {
        if (e.camp) {
          const k = e.camp;
          if (k.mobs) {
            k.mobs = k.mobs.filter((q) => q !== e);
            if (!k.mobs.length) {
              k.mobs = null;
              k.until = this.time + 4;
            }
          }
        }
        if (mp && !e.puppet && e.gk) shed.add(e.gk);
        this.enemies.splice(i, 1);
      }
    }
    if (shed.size) this.net.shed(shed);
    for (const z of ZONE_KEYS) {
      const b = w.boss[z];
      if (
        hyp(b.x - p.x, b.y - p.y) < 1500 &&
        !(this.bossCd[z] > this.time) &&
        !this.enemies.some((e) => e.boss === ZONE_BOSS[z]) &&
        !(mp && !this.net.mayClaim(b.x, b.y, 1500))
      ) {
        const Z = ZONES[z];
        this.makeBoss(ZONE_BOSS[z], b.x, b.y, clamp(this.c.level + 1, Z.min + 4, Z.max + 1));
      }
    }
    const n = this.bots.length,
      town = hyp(p.x, p.y) < HUB_R + 200;
    if (this.net.peers.size) return;
    if (n < (town ? 9 : 5) && chance(0.2)) {
      if (town) this.addBot(true);
      else
        for (let k = 0; k < 8; k++) {
          const a = R() * TAU,
            r = Math.max(560, vis) + rnd(0, 260),
            x = p.x + Math.cos(a) * r,
            y = p.y + Math.sin(a) * r;
          if (w.solid(x, y) > 40) {
            const b = this.addBot(false, { x, y });
            b.state = "walk";
            b.gx = p.x + rnd(-280, 280);
            b.gy = p.y + rnd(-220, 220);
            b.st = 0;
            break;
          }
        }
    }
  },
  spawnCamp(k) {
    const gk = "c" + Math.floor(k.x / CHUNK) + "_" + Math.floor(k.y / CHUNK),
      ep = Math.floor(R() * 46656).toString(36);
    const q = seeded(k.seed + Math.floor(this.time)),
      pool = ZONE_MOBS[k.z],
      main = pool[Math.floor(q() * pool.length)],
      alt = pool[Math.floor(q() * pool.length)],
      n = ENEMIES[main].hp > 2 ? Math.max(2, k.n - 2) : k.n;
    k.mobs = [];
    const rare = chance(0.055),
      elite = !rare && chance(0.13),
      pack = uid();
    for (let i = 0; i < n; i++) {
      const a = (i / n) * TAU + q(),
        r = 26 + q() * 60,
        x = k.x + Math.cos(a) * r,
        y = k.y + Math.sin(a) * r;
      if (this.world.solid(x, y) < 18) continue;
      const ty = i < Math.ceil(n * 0.65) ? main : alt;
      k.mobs.push(
        this.makeEnemy(ty, x, y, this.world.levelAt(x, y, this.c.level), {
          id: `${gk}.${ep}${i}`,
          gk,
          camp: k,
          zone: k.z,
          elite: elite && i === 0,
          pack,
        })
      );
    }
    if (rare) {
      const [nm, ty] = pick(RARES[k.z]);
      k.mobs.push(
        this.makeEnemy(ty, k.x, k.y, this.world.levelAt(k.x, k.y, this.c.level) + 1, {
          id: `${gk}.${ep}r`,
          gk,
          camp: k,
          zone: k.z,
          elite: true,
          name: nm,
          hpK: 1.35,
          pack,
        })
      );
      if (!this.rareT || this.time - this.rareT > 60) {
        this.rareT = this.time;
        this.say("system", "", `${nm} has been sighted in ${ZONES[k.z].name}.`);
      }
    }
    if (!k.mobs.length) {
      k.mobs = null;
      k.until = this.time + 60;
    }
  },
  scan() {
    const p = this.p,
      w = this.world,
      c = this.c,
      z = w.zoneAt(p.x, p.y);
    if (z !== this.zoneNow) {
      const first = this.zoneNow === null;
      this.zoneNow = z;
      this.net.track();
      this.snd.zone = z === "rift" ? "rift" : z;
      const Z = ZONES[z];
      this.sig.zone.set({
        id: z,
        name: this.rift ? this.rift.name : Z.name,
        color: Z.color,
        lv: z === "hub" ? "" : z === "rift" ? `Mythic +${this.rift.tier}` : `Lv. ${Z.min}-${Z.max}`,
      });
      if (!first && z !== "rift") this.banner(Z.name, z === "hub" ? Z.sub : `Levels ${Z.min} to ${Z.max}`, "zone");
    }
    if (w.way)
      for (const k in w.way)
        if (!c.way[k] && hyp(p.x - w.way[k].x, p.y - w.way[k].y) < 190) {
          c.way[k] = 1;
          this.toast(`Waystone found: ${ZONES[k].name}`, "quest");
          this.snd.play("quest");
          this.changed();
          this.persist(true);
        }
    let best = null,
      m = 82 * 82;
    const consider = (o, x, y, r = 0) => {
      const dd = d2(x, y, p.x, p.y) - r * r;
      if (dd < m) {
        m = dd;
        best = o;
      }
    };
    if (p.state !== "dead") {
      for (const n of w.npcs)
        consider(
          {
            kind: "npc",
            id: n.id,
            text: n.id === "board" ? "Read the Quest Board" : n.id === "portal" ? "Enter the Rift Portal" : `Talk to ${n.name}`,
          },
          n.x,
          n.y,
          40
        );
      if (w.kind === "reach") {
        const cx = Math.floor(p.x / CHUNK),
          cy = Math.floor(p.y / CHUNK);
        for (let j = -1; j <= 1; j++)
          for (let i = -1; i <= 1; i++)
            for (const n of w.chunk(cx + i, cy + j).nodes)
              if (n.ready <= this.time)
                consider({ kind: "node", ref: n, text: n.kind === "ore" ? "Mine ore" : "Gather moonpetal" }, n.x, n.y);
      }
      for (const h of this.chests) if (!h.open) consider({ kind: "chest", ref: h, text: "Open chest" }, h.x, h.y, 20);
      if (this.rift && this.rift.done) consider({ kind: "exit", text: "Return to Lanternrest" }, this.rift.ex, this.rift.ey, 30);
    }
    if (this.gathering) best = null;
    const cur = this.sig.act.v;
    if (!best !== !cur || (best && (best.text !== cur.text || best.ref !== cur.ref))) this.sig.act.set(best);
    const g = this.gathering;
    if (g) {
      g.t += 9 / 60;
      if (hyp(p.x - g.x, p.y - g.y) > 16 || p.hurtT < 0.2 || p.state !== "idle") {
        this.gathering = null;
        this.sig.cast.set(null);
      } else if (g.t >= g.dur) {
        this.gathering = null;
        this.sig.cast.set(null);
        this.harvest(g.node);
      } else if (this.tick % 18 === 0) {
        this.sfx("gather", g.node);
        this.fx.burst(g.node.x, g.node.y, 14, 5, g.node.kind === "ore" ? "#9ad8ff" : "#d8b0ff", { sp: 110, s: 6 });
      }
    }
    /* Once, back in town and out of danger: suggest saving the save link. */
    if (
      this.saves.own &&
      !this.saves.sandbox &&
      z === "hub" &&
      c.level >= 4 &&
      !c.tips.link &&
      this.combat <= 0 &&
      !this.sig.modal.v &&
      !this.input.typing &&
      this.p.state === "idle" &&
      this.saves.status.v.s === "synced" &&
      c.tips.start
    ) {
      c.tips = { ...c.tips, link: 1 };
      this.modal("keep");
    }
    this.syncTarget();
    const b = this.sig.boss.v;
    if (b && !this.enemies.some((e) => e.id === b.id && !e.dead)) this.sig.boss.set(null);
  },
  interact() {
    const a = this.sig.act.v;
    if (!a || this.p.state === "dead") return;
    if (a.kind === "npc") {
      this.modal({ smith: "smith", merchant: "shop", board: "board", portal: "rift" }[a.id]);
      return;
    }
    if (a.kind === "node") {
      this.gathering = { node: a.ref, t: 0, dur: 0.9, x: this.p.x, y: this.p.y };
      this.p.castT = 0.9;
      this.sig.act.set(null);
      this.sig.cast.set({ label: a.ref.kind === "ore" ? "Mining" : "Gathering", dur: 0.9, id: uid() });
    } else if (a.kind === "chest") this.openChest(a.ref);
    else if (a.kind === "exit") this.leaveRift();
  },
  harvest(n) {
    const z = this.world.zoneAt(n.x, n.y),
      k = 1 + ZONE_KEYS.indexOf(z),
      amt = irnd(1, 2) + (k > 1 && chance(0.5) ? 1 : 0);
    n.ready = this.time + 110;
    this.c.mats[n.kind] += amt;
    this.toast(`+${amt} ${MAT_NAME[n.kind]}`, "mat");
    this.snd.play("loot");
    this.fx.burst(n.x, n.y, 16, 18, n.kind === "ore" ? "#9ad8ff" : "#d8b0ff", { sp: 170, s: 8 });
    this.gainXp(4 + this.c.level * 1.5);
    this.quest("collect", n.kind, z);
    this.changed();
    this.persist();
    this.sig.act.set(null);
  },
  travel(z) {
    if (this.combat > 0) {
      this.toast("You can't travel while in combat", "warn");
      this.snd.play("deny");
      return;
    }
    if (this.rift) {
      this.leaveRift();
      if (z === "hub") {
        this.modal(null);
        return;
      }
    }
    const s = z === "hub" ? this.world.spawn : this.world.way[z],
      p = this.p;
    this.fx.flash(p.x, p.y, 26, 160, "#ffd98a", 0.4);
    p.x = p.px = s.x;
    p.y = p.py = s.y + (z === "hub" ? 0 : 40);
    p.vx = p.vy = 0;
    for (const q of p.cape) {
      q.x = p.x;
      q.y = p.y;
    }
    this.arrive = this.time;
    this.bots = this.bots.filter((b) => hyp(b.x - p.x, b.y - p.y) < 1500);
    this.view.snap();
    this.sig.modal.set(null);
    this.snd.play("portal");
    this.after(0.05, () => {
      this.fx.ring(p.x, p.y, 10, 130, 0.6, "#ffd98a", 14);
      this.fx.flash(p.x, p.y, 26, 170, "#ffd98a", 0.5);
    });
  },

  /* ===== quests ===== */
  story() {
    return STORY[this.c.story] || null;
  },
  matches(q, kind, target, zone) {
    if (q.kind !== kind) return false;
    if (kind === "bounty" || kind === "collect") return q.target === target && q.zone === zone;
    return q.target === target;
  },
  quest(kind, target, zone, n = 1) {
    const c = this.c,
      s = this.story();
    let any = false;
    if (s && this.matches(s, kind, target, zone)) {
      any = true;
      c.storyHave = Math.min(s.need, c.storyHave + n);
      if (c.storyHave >= s.need) {
        c.story++;
        c.storyHave = 0;
        this.finishQuest(s, true);
      }
    }
    for (const b of [...c.bounties])
      if (this.matches(b, kind, target, zone) && b.have < b.need) {
        any = true;
        b.have = Math.min(b.need, b.have + n);
        if (b.have >= b.need) {
          c.bounties = c.bounties.filter((x) => x !== b);
          this.finishQuest(b, false);
          this.makeOffers();
        }
      }
    if (any) this.changed();
  },
  finishQuest(q, main) {
    const c = this.c;
    c.done++;
    c.gold += q.gold;
    this.snd.play("quest");
    this.banner(q.title, "Quest complete", "quest");
    this.toast(`+${fmt(q.gold)} gold`, "mat");
    this.gainXp(xpNeed(Math.min(c.level, MAX_LEVEL - 1)) * 0.2 * q.xp);
    const give = (min, max) => {
      const it = rollItem({ cls: c.cls, ilvl: c.level + 1, min, max: max === undefined ? 4 : max, luck: 0.3 });
      if (c.bag.length < BAG_SIZE) this.gain(it);
      else this.toss({ kind: "item", item: it }, this.p.x, this.p.y);
    };
    if (q.item) give(q.item, Math.min(4, q.item + 1));
    if (main && q.id === "s2") {
      c.mats.ore += 4;
      this.toast("+4 " + MAT_NAME.ore, "mat");
    }
    if (c.done % 5 === 0) {
      c.mats.essence += 8;
      this.toast(`Milestone: ${c.done} quests complete`, "quest");
      give(3);
    }
    const nx = this.story();
    if (main && nx) this.after(1.6, () => this.toast(`New quest: ${nx.title}`, "quest"));
    this.changed();
    this.persist(true);
  },
  makeOffers() {
    const c = this.c,
      L = c.level,
      Z = ZONE_KEYS.filter((z) => ZONES[z].min <= L + 1),
      out = this.offers.filter((o) => !c.bounties.some((b) => b.id === o.id)).slice(0, 1);
    const mk = (o) => ({ id: uid(), have: 0, xp: 0.8, gold: Math.round((40 + L * 22) * (o.k || 1)), ...o });
    while (out.length < 4) {
      const z = pick(Z.length ? Z : ["woods"]),
        u = R();
      let o;
      if (u < 0.4) {
        const t = pick([...new Set(ZONE_MOBS[z])]),
          n = ENEMIES[t].hp > 2 ? irnd(4, 6) : irnd(8, 12);
        o = mk({
          kind: "kill",
          zone: z,
          target: t,
          need: n,
          title: `Cull: ${ENEMIES[t].plural}`,
          text: `Defeat ${n} ${ENEMIES[t].plural} in ${ZONES[z].name}.`,
        });
      } else if (u < 0.6) {
        const t = chance(0.5) ? "ore" : "herb",
          n = irnd(4, 7);
        o = mk({
          kind: "collect",
          zone: z,
          target: t,
          need: n,
          title: `Gather: ${MAT_NAME[t]}`,
          text: `Bring back ${n} loads of ${MAT_NAME[t]} from ${ZONES[z].name}.`,
          k: 1.1,
        });
      } else if (u < 0.82)
        o = mk({
          kind: "bounty",
          zone: z,
          target: "elite",
          need: 2,
          title: "Bounty: Elites",
          text: `Hunt down 2 elites in ${ZONES[z].name}.`,
          k: 1.8,
          xp: 1.1,
          item: 2,
        });
      else if (u < 0.92)
        o = mk({
          kind: "dungeon",
          zone: "rift",
          target: "rift",
          need: 1,
          title: "Rift Contract",
          text: "Clear any Mythic Rift.",
          k: 2.2,
          xp: 1.2,
          item: 2,
        });
      else
        o = mk({
          kind: "boss",
          zone: z,
          target: ZONE_BOSS[z],
          need: 1,
          title: `Bounty: ${BOSSES[ZONE_BOSS[z]].name.split(",")[0]}`,
          text: `Bring down the wyrm of ${ZONES[z].name}.`,
          k: 3,
          xp: 1.6,
          item: 3,
        });
      if (!out.some((x) => x.title === o.title) && !c.bounties.some((x) => x.title === o.title)) out.push(o);
    }
    this.offers = out;
    this.changed();
  },
  accept(id) {
    const o = this.offers.find((x) => x.id === id),
      c = this.c;
    if (!o) return;
    if (c.bounties.length >= 3) {
      this.toast("You can carry 3 bounties at a time", "warn");
      return;
    }
    c.bounties = [...c.bounties, { ...o }];
    this.offers = this.offers.filter((x) => x !== o);
    this.makeOffers();
    this.snd.play("quest");
    this.persist();
  },
  abandon(id) {
    this.c.bounties = this.c.bounties.filter((b) => b.id !== id);
    this.changed();
    this.persist();
  },
  /* World position the tracked quest points at. */
  questSpot() {
    const s = this.story(),
      q = s || this.c.bounties[0],
      w = this.world;
    if (!q || w.kind !== "reach") return null;
    const p = this.p;
    if (q.kind === "craft") return w.npcs[0];
    if (q.kind === "dungeon") return w.npcs[3];
    if (q.kind === "boss") return w.boss[BOSSES[q.target].zone];
    if (w.zoneAt(p.x, p.y) !== q.zone) return onRoad(q.zone, 900);
    let b = null,
      m = 1e9;
    if (q.kind === "collect") {
      const cx = Math.floor(p.x / CHUNK),
        cy = Math.floor(p.y / CHUNK);
      for (let j = -3; j <= 3; j++)
        for (let i = -3; i <= 3; i++)
          for (const n of w.chunk(cx + i, cy + j).nodes)
            if (n.kind === q.target && n.ready <= this.time && w.zoneAt(n.x, n.y) === q.zone) {
              const dd = d2(n.x, n.y, p.x, p.y);
              if (dd < m) {
                m = dd;
                b = n;
              }
            }
    } else
      for (const e of this.enemies)
        if (this.alive(e) && (q.kind === "bounty" ? e.elite : e.type === q.target)) {
          const dd = d2(e.x, e.y, p.x, p.y);
          if (dd < m) {
            m = dd;
            b = e;
          }
        }
    return b || onRoad(q.zone, clamp(hyp(p.x, p.y) + 500, 1000, 3000));
  },

  /* ===== mythic rifts ===== */
  enterRift(tier) {
    const c = this.c,
      seed = irnd(1, 1e9);
    this.sig.modal.set(null);
    this.net.handAll();
    if (this.net.on) this.net.flush(true);
    this.resetField();
    c.rift.sel = tier;
    const w = (this.world = new World("rift", seed, QUALITY[this.set.quality].res));
    const pool = Object.keys(RIFT_AFFIXES)
        .filter((k) => RIFT_AFFIXES[k].from <= tier)
        .sort(() => R() - 0.5),
      aff = pool.slice(0, tier < 2 ? 0 : tier < 4 ? 1 : tier < 7 ? 2 : 3);
    const r = (this.rift = {
      tier,
      seed,
      name: pick(RIFT_NAMES),
      aff,
      time: 0,
      limit: 330,
      kills: 0,
      need: 0,
      done: false,
      room: 0,
      deaths: 0,
      hpK: 1.2 * Math.pow(1.13, tier - 1),
      dmgK: 1.05 * Math.pow(1.075, tier - 1),
      vol: 3,
      boss: null,
    });
    let total = 0;
    const lv = c.level,
      fort = aff.includes("fortified") ? 1.25 : 1;
    w.rooms.forEach((o, i) => {
      if (!i || o.boss) return;
      const n = 3 + (i > 2 ? 1 : 0);
      for (let k = 0; k < n; k++) {
        const a = o.ph + (k / n) * TAU,
          px = o.x + Math.cos(a) * o.r * 0.48,
          py = o.y + Math.sin(a) * o.r * 0.48,
          L = ZONE_MOBS[w.theme],
          ty = pick(L),
          pack = uid(),
          m = ENEMIES[ty].hp > 2 ? 2 : irnd(3, 5),
          el = chance(0.24 + tier * 0.02);
        for (let q = 0; q < m; q++) {
          const b = (q / m) * TAU,
            e = this.makeEnemy(q && chance(0.4) ? pick(L) : ty, px + Math.cos(b) * 34, py + Math.sin(b) * 34, lv, {
              elite: el && q === 0,
              hpK: r.hpK * fort,
              dmgK: r.dmgK,
              pack,
              zone: "rift",
            });
          e.wt = 1;
          total += e.elite ? 4 : e.def.hp > 2 ? 2 : 1;
        }
      }
    });
    r.need = Math.max(8, Math.round(total * 0.82));
    const bz = w.rooms[w.rooms.length - 1],
      ty = aff.includes("tyrannical");
    r.boss = this.makeBoss("tyrant", bz.x, bz.y - 40, lv + 1, { hpK: r.hpK * (ty ? 1.35 : 1), dmgK: r.dmgK * (ty ? 1.15 : 1) });
    const p = this.p;
    p.x = p.px = w.spawn.x;
    p.y = p.py = w.spawn.y;
    p.vx = p.vy = 0;
    for (const q of p.cape) {
      q.x = p.x;
      q.y = p.y;
    }
    p.hp = this.s.hp;
    p.cds.fill(0);
    p.charges = 2;
    this.bots = [];
    this.view.snap();
    this.snd.play("portal");
    this.sig.load.set(0.02);
    this.riftSig();
    this.zoneNow = "rift";
    this.net.mates = [];
    this.net.track();
    this.after(0.6, () => this.banner(r.name, `Mythic +${tier}`, "boss"));
    this.persist(true);
  },
  riftSig() {
    const r = this.rift;
    this.sig.rift.set(
      r
        ? {
            tier: r.tier,
            name: r.name,
            aff: r.aff,
            pct: Math.min(100, Math.round((r.kills / r.need) * 100)),
            limit: r.limit,
            done: r.done,
            time: r.done ? r.time : 0,
            timed: r.timed,
            open: !this.world.gate,
            deaths: r.deaths,
          }
        : null
    );
  },
  stepRift(dt) {
    const r = this.rift,
      p = this.p,
      w = this.world;
    if (r.done) return;
    r.time += dt;
    if (this.tick % 15 === 0) {
      let b = 0,
        m = 1e9;
      w.rooms.forEach((o, i) => {
        const d = hyp(o.x - p.x, o.y - p.y) - o.r;
        if (d < m) {
          m = d;
          b = i;
        }
      });
      if (m < 0) r.room = Math.max(r.room, Math.min(b, w.rooms.length - 2));
    }
    if (r.aff.includes("volcanic") && this.combat > 3) {
      r.vol -= dt;
      if (r.vol <= 0) {
        r.vol = 2.4;
        this.teles.push({
          src: null,
          t: 0,
          shape: "circle",
          x: p.x,
          y: p.y,
          r: 74,
          dur: 1.0,
          dmg: mobDmg(this.c.level) * r.dmgK * 1.3,
          col: "#ff6a1f",
          fx: "fire",
          big: true,
        });
      }
    }
  },
  riftKill(e) {
    const r = this.rift;
    if (r.done) return;
    if (e.boss) {
      this.finishRift(e);
      return;
    }
    if (e.add) return;
    r.kills += e.elite ? 4 : e.def.hp > 2 ? 2 : 1;
    if (r.aff.includes("bursting")) {
      const x = e.x,
        y = e.y;
      this.teles.push({
        src: null,
        t: 0,
        shape: "circle",
        x,
        y,
        r: 78,
        dur: 1.1,
        dmg: mobDmg(e.level) * r.dmgK * 0.9,
        col: "#e05aff",
        big: false,
      });
    }
    if (r.kills >= r.need && this.world.gate) {
      this.world.gate = 0;
      this.banner("The gate falls", "The Tyrant is waiting", "boss");
      this.snd.play("portal");
      this.fx.shake(0.5);
      const g = this.world.gatePos;
      this.fx.burst(g.x, g.y, 30, 50, "#e07bff", { sp: 300, up: 300, s: 12 });
    }
    this.riftSig();
  },
  finishRift(e) {
    const r = this.rift,
      c = this.c;
    r.done = true;
    r.timed = r.time <= r.limit;
    const fast = r.time <= r.limit * 0.6;
    if (r.timed) c.rift.best = Math.max(c.rift.best, r.tier + (fast ? 1 : 0));
    c.rift.runs = [{ tier: r.tier, time: Math.round(r.time * 10) / 10, timed: r.timed, at: Date.now() }, ...c.rift.runs]
      .sort((a, b) => b.tier - a.tier || a.time - b.time)
      .slice(0, 12);
    const n = 1 + (r.timed ? 1 : 0) + (fast ? 1 : 0),
      w = this.world.rooms[this.world.rooms.length - 1];
    for (let i = 0; i < n; i++)
      this.chests.push({ x: w.x + (i - (n - 1) / 2) * 92, y: w.y + 96, open: false, i, t: -0.8 - i * 0.3, tier: r.tier });
    r.ex = w.x;
    r.ey = w.y - 60;
    this.riftSig();
    this.after(2.2, () => {
      this.banner(r.timed ? (fast ? "Flawless clear" : "Rift timed") : "Rift cleared", `Mythic +${r.tier} in ${mmss(r.time)}`, "level");
      this.react("rift", 3, { n: r.tier });
    });
    this.quest("dungeon", "rift", "rift");
    this.persist(true);
  },
  openChest(h) {
    if (h.open || h.t < 0) return;
    h.open = true;
    const c = this.c,
      il = c.level + Math.floor(h.tier * 0.9);
    this.snd.play("chest");
    this.fx.flash(h.x, h.y, 14, 170, "#ffd98a", 0.5);
    this.fx.burst(h.x, h.y, 14, 40, "#ffd98a", { sp: 210, up: 330, s: 9 });
    const n = h.i === 0 ? 2 : 1;
    for (let i = 0; i < n; i++)
      this.toss(
        { kind: "item", item: rollItem({ cls: c.cls, ilvl: il, min: h.i === 0 && i === 0 ? 3 : 2, luck: 0.6 + h.tier * 0.22 }) },
        h.x,
        h.y + 10
      );
    for (let i = 0; i < 6; i++)
      this.toss({ kind: "gold", amt: Math.round((20 + c.level * 9) * (1 + h.tier * 0.12) * rnd(0.7, 1.2)) }, h.x, h.y + 10);
    this.toss({ kind: "mat", mat: "essence", amt: 4 + h.tier }, h.x, h.y + 10);
    this.toss({ kind: "mat", mat: "ore", amt: 3 }, h.x, h.y + 10);
  },
  leaveRift(silent) {
    if (!this.rift) return;
    this.items.forEach((o) => {
      if (o.kind === "item" && this.c.bag.length < BAG_SIZE) this.gain(o.item);
    });
    this.rift = null;
    this.sig.rift.set(null);
    this.sig.dead.set(null);
    this.world = this.reach;
    this.resetField();
    const p = this.p;
    if (p.state === "dead") {
      p.state = "idle";
      p.hp = this.s.hp;
    }
    p.x = p.px = 40;
    p.y = p.py = 540;
    p.z = 0;
    p.vx = p.vy = 0;
    for (const q of p.cape) {
      q.x = p.x;
      q.y = p.y;
    }
    this.arrive = this.time;
    this.net.back = this.net.force = true;
    this.zoneNow = null;
    if (!this.net.peers.size) this.seedBots(8);
    this.view.snap();
    if (!silent) {
      this.snd.play("portal");
      this.makeStock();
      this.persist(true);
    }
  },
  riftBoard(tier) {
    const q = seeded(tier * 997 + 41),
      used = new Set(),
      L = [];
    while (L.length < 7) {
      const nm = BOT_NAMES[Math.floor(q() * BOT_NAMES.length)];
      if (used.has(nm)) continue;
      used.add(nm);
      L.push({ name: nm, cls: pick(CLASS_KEYS, q), time: 330 * (0.46 + L.length * 0.055 + q() * 0.05 + Math.min(0.2, tier * 0.012)) });
    }
    const mine = this.c.rift.runs.filter((r) => r.tier === tier).sort((a, b) => a.time - b.time)[0];
    if (mine) L.push({ name: this.c.name, cls: this.c.cls, time: mine.time, me: true });
    return L.sort((a, b) => a.time - b.time).slice(0, 8);
  },

  /* ===== inventory, smith, merchant, talents ===== */
  act(sound, urgent) {
    this.recalc();
    this.snd.play(sound);
    this.changed();
    this.persist(urgent);
  },
  equip(id) {
    const c = this.c,
      i = c.bag.findIndex((x) => x.id === id);
    if (i < 0) return;
    const it = c.bag[i],
      old = c.gear[it.slot];
    c.bag = c.bag.filter((x) => x !== it);
    if (old) c.bag.splice(i, 0, old);
    c.gear = { ...c.gear, [it.slot]: it };
    this.act("equip", it.rar >= 2);
  },
  unequip(slot) {
    const c = this.c,
      it = c.gear[slot];
    if (!it) return;
    if (c.bag.length >= BAG_SIZE) {
      this.toast("Your bag is full", "warn");
      return;
    }
    c.gear = { ...c.gear, [slot]: null };
    c.bag = [...c.bag, it];
    this.act("equip");
  },
  equipBest() {
    const c = this.c;
    let n = 0;
    for (const s of SLOTS) {
      let best = null,
        sc = 0;
      for (const it of c.bag)
        if (it.slot === s) {
          const d = compareEquip(c, it),
            v = d.dps + d.ehp * 0.55;
          if (v > sc + 0.05) {
            sc = v;
            best = it;
          }
        }
      if (best) {
        this.equip(best.id);
        n++;
      }
    }
    this.toast(n ? `Equipped ${n} upgrade${n > 1 ? "s" : ""}` : "You are already wearing your best gear", n ? "quest" : "info");
  },
  salvage(ids) {
    const c = this.c;
    let e = 0,
      o = 0,
      n = 0;
    c.bag = c.bag.filter((it) => {
      if (!ids.includes(it.id)) return true;
      const y = salvageYield(it);
      e += y.essence;
      o += y.ore;
      n++;
      return false;
    });
    if (!n) return;
    c.mats.essence += e;
    c.mats.ore += o;
    this.toast(`Salvaged ${n}: +${e} essence, +${o} ore`, "mat");
    this.act("forge");
  },
  sell(ids) {
    const c = this.c;
    let g = 0,
      n = 0;
    c.bag = c.bag.filter((it) => {
      if (!ids.includes(it.id)) return true;
      g += itemValue(it);
      n++;
      return false;
    });
    if (!n) return;
    c.gold += g;
    this.toast(`Sold ${n} for ${fmt(g)} gold`, "mat");
    this.act("gold");
  },
  findItem(id) {
    const c = this.c;
    for (const s of SLOTS) if (c.gear[s] && c.gear[s].id === id) return c.gear[s];
    return c.bag.find((x) => x.id === id) || null;
  },
  replaceItem(it) {
    const c = this.c;
    for (const s of SLOTS)
      if (c.gear[s] && c.gear[s].id === it.id) {
        c.gear = { ...c.gear, [s]: it };
        return;
      }
    c.bag = c.bag.map((x) => (x.id === it.id ? it : x));
  },
  pay(cost) {
    const c = this.c;
    if (
      c.gold < (cost.gold || 0) ||
      c.mats.ore < (cost.ore || 0) ||
      c.mats.herb < (cost.herb || 0) ||
      c.mats.essence < (cost.essence || 0)
    ) {
      this.toast("You don't have the materials for that", "warn");
      this.snd.play("deny");
      return false;
    }
    c.gold -= cost.gold || 0;
    for (const m of ["ore", "herb", "essence"]) c.mats[m] -= cost[m] || 0;
    return true;
  },
  upgrade(id) {
    const it = this.findItem(id);
    if (!it || it.up >= MAX_UP || !this.pay(upgradeCost(it))) return;
    this.replaceItem({ ...it, up: (it.up || 0) + 1 });
    this.quest("craft", "upgrade", "hub");
    this.toast(`${it.name} is now +${(it.up || 0) + 1}`, "quest");
    this.act("forge", it.rar >= 2);
  },
  reforge(id, k) {
    const it = this.findItem(id);
    if (!it || !it.aff[k] || !this.pay(reforgeCost(it))) return;
    const aff = it.aff.map((a) => ({ ...a }));
    aff[k] = rollAffix(
      it.ilvl,
      it.rar,
      aff.map((a) => a.k),
      it.cls
    );
    this.replaceItem(nameItem({ ...it, aff }));
    this.act("forge", it.rar >= 2);
  },
  makeStock() {
    const c = this.c,
      out = [];
    for (const s of [...SLOTS].sort(() => R() - 0.5))
      out.push(rollItem({ cls: c.cls, slot: s, ilvl: c.level + irnd(0, 2), min: 1, max: 3, luck: 0.7 }));
    this.stock = out;
    this.stockT = Date.now();
    this.stockL = c.level;
  },
  buy(id) {
    const it = this.stock.find((x) => x.id === id);
    if (!it) return;
    if (this.c.bag.length >= BAG_SIZE) {
      this.toast("Your bag is full", "warn");
      return;
    }
    if (!this.pay({ gold: buyPrice(it) })) return;
    this.stock = this.stock.filter((x) => x !== it);
    this.c.bag = [...this.c.bag, it];
    this.toast(it.name, "loot", it);
    this.act("gold", it.rar >= 2);
  },
  potPrice(k) {
    return Math.round((k === "hp" ? 18 : 26) * (1 + this.c.level * 0.16));
  },
  buyPot(k, n = 1) {
    if (!this.pay({ gold: this.potPrice(k) * n })) return;
    this.c.pots[k] += n;
    this.act("potion");
  },
  brew(k) {
    if (!this.pay({ herb: 2 })) return;
    this.c.pots[k] += 2;
    this.act("potion");
  },
  spend(a, n = 1) {
    const c = this.c;
    n = Math.min(n, c.attrPts);
    if (n <= 0) return;
    c.attrPts -= n;
    c.attr = { ...c.attr, [a]: c.attr[a] + n };
    this.act("click", true);
  },
  learn(bi, ti) {
    const c = this.c;
    if (!canTalent(c, bi, ti)) {
      this.snd.play("deny");
      return;
    }
    const n = TALENTS[c.cls][bi].nodes[ti];
    c.talentPts--;
    c.tal = { ...c.tal, [n.id]: (c.tal[n.id] || 0) + 1 };
    if (n.id === "doublestep") this.p.charges = 2;
    this.act("equip", true);
  },
  respecCost() {
    return this.c.level < 8 ? 0 : 60 * this.c.level;
  },
  respec() {
    const c = this.c;
    if (!Object.keys(c.tal).length) return;
    if (!this.pay({ gold: this.respecCost() })) return;
    let n = 0;
    for (const k in c.tal) n += c.tal[k];
    c.tal = {};
    c.talentPts += n;
    let a = 0;
    for (const k in c.attr) a += c.attr[k];
    c.attr = { str: 0, agi: 0, int: 0, vit: 0 };
    c.attrPts += a;
    this.toast("Talents and attributes reset", "quest");
    this.act("open", true);
  },
});
const MAT_NAME = { ore: "Gloamsteel ore", herb: "Moonpetal", essence: "Essence" };

/* ============================ 10. INPUT ==================================== */

class Input {
  constructor(g) {
    this.g = g;
    this.keys = {};
    this.mx = 0;
    this.my = 0;
    this.mouse = false;
    this.rmb = false;
    this.taps = new Set();
    this.queue = null;
    this.stick = { on: false, id: null, ox: 0, oy: 0, x: 0, y: 0 };
    this.btn = {};
    this.typing = false;
    this.drag = null;
    this.els = {};
    this.off = [];
  }
  attach(cv) {
    this.cv = cv;
    const on = (t, e, f, o) => {
        t.addEventListener(e, f, o);
        this.off.push(() => t.removeEventListener(e, f, o));
      },
      np = { passive: false };
    on(window, "keydown", (e) => this.key(e, true));
    on(window, "keyup", (e) => this.key(e, false));
    on(window, "blur", () => this.release());
    on(cv, "pointerdown", (e) => this.down(e), np);
    on(window, "pointermove", (e) => this.moveP(e), np);
    on(window, "pointerup", (e) => this.up(e));
    on(window, "pointercancel", (e) => this.up(e));
    on(cv, "contextmenu", (e) => e.preventDefault());
    on(
      cv,
      "wheel",
      (e) => {
        e.preventDefault();
        if (this.g.sig.screen.v === "game") this.g.setting("zoom", clamp(Math.round(this.g.set.zoom - Math.sign(e.deltaY) * 4), 70, 140));
      },
      np
    );
    /* Safari: stop page bounce, pinch zoom, double-tap zoom and the edge swipe-back. */
    const inScroll = (t) => t && t.closest && t.closest(".g-scroll, input, textarea");
    on(
      document,
      "touchmove",
      (e) => {
        if (!inScroll(e.target)) e.preventDefault();
      },
      np
    );
    on(
      cv,
      "touchstart",
      (e) => {
        if (e.cancelable) e.preventDefault();
        this.g.snd.unlock();
      },
      np
    );
    for (const n of ["gesturestart", "gesturechange", "gestureend"]) on(document, n, (e) => e.preventDefault(), np);
    on(
      document,
      "dblclick",
      (e) => {
        if (!inScroll(e.target)) e.preventDefault();
      },
      np
    );
    on(window, "pointerdown", () => this.g.snd.unlock(), true);
  }
  detach() {
    this.off.forEach((f) => f());
    this.off = [];
  }
  release() {
    this.keys = {};
    this.mouse = this.rmb = false;
    this.btn = {};
    this.drag = null;
    this.endStick();
  }
  locked() {
    return this.typing;
  }
  key(e, dn) {
    const g = this.g,
      t = e.target,
      inField = t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT"),
      c = e.code;
    if (inField) {
      if (dn && c === "Escape") t.blur();
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (dn && c === "Escape") {
      e.preventDefault();
      g.modal(g.sig.modal.v ? null : "settings");
      return;
    }
    if (g.sig.screen.v !== "game") return;
    if (["Space", "Tab", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(c)) e.preventDefault();
    if (dn && !g.set.forceTouch && !e.repeat) g.sig.touch.set(false);
    this.keys[c] = dn;
    if (!dn || e.repeat) return;
    const M = { KeyC: "char", KeyK: "talents", KeyI: "bag", KeyM: "map" }[c];
    if (M) {
      g.modal(M);
      return;
    }
    if (g.sig.modal.v) return;
    if (c === "Enter") {
      e.preventDefault();
      if (this.els.chat) this.els.chat();
      return;
    }
    if (c === "Space") this.taps.add("dash");
    else if (c === "KeyQ") this.taps.add("potQ");
    else if (c === "KeyE") this.taps.add("potE");
    else if (c === "KeyF") this.taps.add("act");
    else if (c === "Tab") this.taps.add("tab");
    else if (/^Digit[1-6]$/.test(c)) this.queue = { i: +c[5] - 1 };
  }
  down(e) {
    const g = this.g;
    if (e.pointerType === "touch") {
      g.sig.touch.set(true);
    } else if (!g.set.forceTouch) g.sig.touch.set(false);
    if (g.sig.screen.v !== "game") return;
    if (document.activeElement && document.activeElement !== document.body && document.activeElement.blur) document.activeElement.blur();
    if (g.sig.modal.v) return;
    this.mx = e.clientX;
    this.my = e.clientY;
    const r = this.cv.getBoundingClientRect(),
      x = e.clientX - r.left,
      y = e.clientY - r.top;
    if (g.touch) {
      const hit = this.enemyAt(x, y);
      if (hit && !(x < r.width * 0.5 && y > r.height * 0.55)) {
        g.setTarget(hit);
        return;
      }
      if (x < r.width * 0.52 && y > r.height * 0.34 && !this.stick.on) {
        this.stick = { on: true, id: e.pointerId, ox: clamp(x, 62, r.width * 0.5), oy: clamp(y, 60, r.height - 62), x: 0, y: 0 };
        this.drawStick();
      }
      return;
    }
    if (e.button === 0) {
      this.mouse = true;
      const h = this.enemyAt(x, y);
      if (h) g.setTarget(h);
    } else if (e.button === 2) {
      this.rmb = true;
      this.queue = { i: 1 };
    }
  }
  moveP(e) {
    if (this.stick.on && e.pointerId === this.stick.id) {
      const r = this.cv.getBoundingClientRect();
      let dx = e.clientX - r.left - this.stick.ox,
        dy = e.clientY - r.top - this.stick.oy;
      const l = hyp(dx, dy),
        M = 46;
      if (l > M) {
        dx = (dx / l) * M;
        dy = (dy / l) * M;
      }
      this.stick.x = dx / M;
      this.stick.y = dy / M;
      this.drawStick();
      return;
    }
    if (this.drag && e.pointerId === this.drag.id) {
      const dx = e.clientX - this.drag.sx,
        dy = e.clientY - this.drag.sy,
        l = hyp(dx, dy);
      if (l > 13) {
        this.drag.a = Math.atan2(dy / TILT, dx);
        this.drag.k = clamp((l - 8) / 74, 0.12, 1);
        this.drag.live = true;
      }
      return;
    }
    if (e.pointerType !== "touch") {
      this.mx = e.clientX;
      this.my = e.clientY;
      if (this.g.sig.touch.v && !this.g.set.forceTouch && Math.abs(e.movementX) + Math.abs(e.movementY) > 1) this.g.sig.touch.set(false);
    }
  }
  up(e) {
    if (this.stick.on && e.pointerId === this.stick.id) {
      this.endStick();
      return;
    }
    if (e.pointerType !== "touch" || !this.g.touch) {
      if (e.button === 0) this.mouse = false;
      if (e.button === 2) this.rmb = false;
    }
  }
  endStick() {
    this.stick.on = false;
    this.stick.x = this.stick.y = 0;
    this.drawStick();
  }
  drawStick() {
    const b = this.els.base,
      k = this.els.knob;
    if (!b || !k) return;
    const s = this.stick;
    b.style.left = s.on ? s.ox + "px" : "";
    b.style.top = s.on ? s.oy + "px" : "";
    b.classList.toggle("on", s.on);
    k.style.transform = `translate(${s.x * 40}px, ${s.y * 40}px)`;
  }
  /* On-screen skill buttons. Ground skills can be dragged to aim. */
  press(i, e) {
    e.preventDefault();
    e.stopPropagation();
    this.g.snd.unlock();
    const id = CLASSES[this.g.c.cls].abilities[i],
      ab = ABILITIES[id];
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch (x) {
      /* capture not available */
    }
    if (i === 0) {
      this.btn[0] = true;
      return;
    }
    if (ab.aim === "point") this.drag = { i, id: e.pointerId, sx: e.clientX, sy: e.clientY, a: 0, k: 0, live: false, range: ab.range };
    else this.queue = { i };
  }
  lift(i, e) {
    this.btn[i] = false;
    const d = this.drag;
    if (d && d.i === i && e.pointerId === d.id) {
      if (e.type === "pointerup") this.queue = { i, aim: d.live ? { a: d.a, k: d.k } : null };
      this.drag = null;
    }
  }
  tap(n, e) {
    e.preventDefault();
    e.stopPropagation();
    this.g.snd.unlock();
    this.taps.add(n);
  }
  enemyAt(x, y) {
    const v = this.g.view,
      w = v.toWorld(x, y);
    let b = null,
      m = 1e9;
    for (const e of this.g.enemies) {
      if (!this.g.alive(e) || e.hidden) continue;
      this.g.parts(e, (a, c, r) => {
        const dx = a - w.x,
          dy = c - ((e.h || 40) * 0.5) / TILT - w.y,
          d = dx * dx + dy * dy,
          R0 = r + (this.g.touch ? 34 : 18);
        if (d < R0 * R0 && d < m) {
          m = d;
          b = e;
        }
        return false;
      });
    }
    return b;
  }
  moveVec() {
    const k = this.keys;
    let x = (k.KeyD || k.ArrowRight ? 1 : 0) - (k.KeyA || k.ArrowLeft ? 1 : 0),
      y = (k.KeyS || k.ArrowDown ? 1 : 0) - (k.KeyW || k.ArrowUp ? 1 : 0);
    if (this.stick.on) {
      x = this.stick.x;
      y = this.stick.y;
      const l = hyp(x, y);
      if (l < 0.16) return { x: 0, y: 0 };
      const s = clamp((l - 0.1) / 0.62, 0, 1);
      return { x: (x / l) * s, y: (y / l) * s };
    }
    const l = hyp(x, y);
    if (this.g.sig.modal.v || this.typing) return { x: 0, y: 0 };
    return l > 0 ? { x: x / l, y: y / l } : { x: 0, y: 0 };
  }
  mouseWorld() {
    const r = this.cv ? this.cv.getBoundingClientRect() : { left: 0, top: 0 },
      w = this.g.view.toWorld(this.mx - r.left, this.my - r.top);
    return { x: w.x, y: w.y + 26 / TILT };
  }
  aimVec(p) {
    if (this.g.touch) {
      if (p.atk < 0) return null;
      const t = this.g.target();
      return t && dist(p, t) < 620 ? { a: Math.atan2(t.y - p.y, t.x - p.x) } : null;
    }
    const m = this.mouseWorld();
    return { a: Math.atan2(m.y - p.y, m.x - p.x) };
  }
  held(i) {
    return i === 0 ? this.mouse || this.keys.Digit1 || this.btn[0] : false;
  }
  pollCast() {
    if (this.queue) {
      const q = this.queue;
      this.queue = null;
      return q;
    }
    if (this.rmb) return { i: 1 };
    for (let i = 5; i >= 1; i--) if (this.keys["Digit" + (i + 1)]) return { i };
    return null;
  }
  take(n) {
    return this.taps.delete(n);
  }
}
/* ============================ 10b. MULTIPLAYER =============================
   One shard holds up to 16 players in the same Reach.

   Two connections share the work:
     - Supabase Realtime (Broadcast + Presence): who is online, chat, announcements, and movement
       when a player cannot reach the relay.
     - The relay (a tiny WebSocket server): movement and combat, 8 packets a second per player.
   Why both: Supabase counts a message once when it is sent and once for every player who gets it.
   Ten players at 8 Hz are about 800 messages a second, and the Free plan stops at 100. On Supabase
   alone the send rate is therefore cut to fit (RT_BUDGET / players squared).

   Each player's device decides where its own hero is and whether it was hit. Enemies are simulated by
   one player at a time: the nearby player with the lowest id hosts a group, streams it to the others,
   and hands it over when they walk away, disconnect or lock their phone.
   ========================================================================== */
const SHARD_NAME = "mmorpg_world_shard_",
  SHARD_CAP = 16,
  NET_HZ = 8,
  RT_BUDGET = 60,
  HEARTBEAT = 2.5;
const SHARE_IN = 1700,
  SHARE_OUT = 1850,
  KEEP = 1950,
  CLAIM = 1250;
const M_KEYS = Object.keys(ENEMIES),
  PF = { dead: 1, dash: 2, vanish: 4, shield: 8, oath: 16, whirl: 32, tempest: 64, right: 128, back: 256, cast: 512, elixir: 1024 };
const num = (v, lo, hi, d = 0) => {
  v = +v;
  return isFinite(v) ? clamp(v, lo, hi) : d;
};
const cleanText = (s, n) =>
  String(s === undefined || s === null ? "" : s)
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028-\u202e]/g, "")
    .trim()
    .slice(0, n);

/* The small part of the Supabase Realtime (Phoenix) protocol the game needs. */
class RealtimeChannel {
  constructor(url, key, topic, id, on) {
    this.url =
      url
        .trim()
        .replace(/\/+$/, "")
        .replace(/\/rest\/v1$/, "")
        .replace(/^http/, "ws") +
      "/realtime/v1/websocket?apikey=" +
      encodeURIComponent(key.trim()) +
      "&vsn=1.0.0";
    this.key = key.trim();
    this.topic = "realtime:" + topic;
    this.id = id;
    this.on = on;
    this.ref = 0;
    this.who = new Map();
    this.live = false;
    this.tries = 0;
    this.open();
  }
  open() {
    if (this.dead) return;
    let ws;
    try {
      ws = this.ws = new WebSocket(this.url);
    } catch (e) {
      this.drop();
      return;
    }
    ws.onopen = () => {
      this.joinRef = String(++this.ref);
      this.raw(
        "phx_join",
        {
          config: {
            broadcast: { ack: false, self: false },
            presence: { enabled: true, key: this.id },
            postgres_changes: [],
            private: false,
          },
          ...(/^eyJ/.test(this.key) ? { access_token: this.key } : {}),
        },
        this.joinRef
      );
      clearInterval(this.hb);
      this.hb = setInterval(() => {
        if (this.waiting) {
          ws.close();
          return;
        }
        this.waiting = true;
        ws.readyState === 1 && ws.send(JSON.stringify({ topic: "phoenix", event: "heartbeat", payload: {}, ref: "hb" }));
      }, 20000);
    };
    ws.onmessage = (e) => {
      let m;
      try {
        m = JSON.parse(e.data);
      } catch (x) {
        return;
      }
      this.take(m);
    };
    ws.onclose = () => {
      if (this.ws === ws) this.drop();
    };
    ws.onerror = () => {};
  }
  raw(event, payload, ref) {
    if (!this.ws || this.ws.readyState !== 1) return false;
    this.ws.send(JSON.stringify({ topic: this.topic, event, payload, ref: ref || String(++this.ref), join_ref: this.joinRef }));
    return true;
  }
  take(m) {
    if (m.topic === "phoenix") {
      this.waiting = false;
      return;
    }
    if (m.topic !== this.topic) return;
    const p = m.payload || {};
    if (m.event === "phx_reply" && m.ref === this.joinRef) {
      if (p.status === "ok") {
        this.live = true;
        this.tries = 0;
        this.on.state(true);
      } else {
        this.ws.close();
      }
    } else if (m.event === "presence_state") {
      this.who.clear();
      for (const k in p) this.who.set(k, new Map((p[k].metas || []).map((x) => [x.phx_ref, x])));
      this.synced = true;
      this.on.sync(this.list());
    } else if (m.event === "presence_diff") {
      for (const k in p.joins || {}) {
        const c = this.who.get(k) || new Map();
        for (const x of p.joins[k].metas || []) c.set(x.phx_ref, x);
        this.who.set(k, c);
      }
      for (const k in p.leaves || {}) {
        const c = this.who.get(k);
        if (!c) continue;
        for (const x of p.leaves[k].metas || []) c.delete(x.phx_ref);
        if (!c.size) this.who.delete(k);
      }
      this.on.sync(this.list());
    } else if (m.event === "broadcast") this.on.msg(p.event, p.payload);
    else if (m.event === "phx_error" || m.event === "phx_close" || (m.event === "system" && p.status === "error")) this.ws.close();
  }
  list() {
    const L = new Map();
    for (const [k, c] of this.who) L.set(k, [...c.values()].pop());
    return L;
  }
  send(event, payload) {
    return this.live && this.raw("broadcast", { type: "broadcast", event, payload });
  }
  track(meta) {
    return this.live && this.raw("presence", { type: "presence", event: "track", payload: meta });
  }
  drop() {
    const was = this.live;
    this.live = this.synced = this.waiting = false;
    clearInterval(this.hb);
    if (this.dead) return;
    this.who.clear();
    this.on.state(false, was);
    clearTimeout(this.rt);
    this.rt = setTimeout(() => this.open(), Math.min(30000, 1500 * Math.pow(1.8, this.tries++)) * rnd(0.8, 1.2));
  }
  close() {
    this.dead = true;
    clearTimeout(this.rt);
    clearInterval(this.hb);
    if (this.ws) {
      try {
        this.raw("phx_leave", {});
        this.ws.close();
      } catch (e) {
        /* already closed */
      }
    }
  }
}
class RelayLink {
  constructor(url, shard, id, on) {
    this.url = url.replace(/^http/, "ws").replace(/\/+$/, "") + `/ws?r=${shard}&i=${id}`;
    this.on = on;
    this.tries = 0;
    this.roster = new Set();
    this.live = false;
    this.open();
  }
  open() {
    if (this.dead) return;
    let ws;
    try {
      ws = this.ws = new WebSocket(this.url);
    } catch (e) {
      this.drop();
      return;
    }
    ws.onmessage = (e) => {
      let m;
      this.rx = performance.now();
      try {
        m = JSON.parse(e.data);
      } catch (x) {
        return;
      }
      if (m.full) {
        this.dead = true;
        this.on.full();
        return;
      }
      if (m.r) {
        this.live = true;
        this.tries = 0;
        this.roster = new Set(m.r.map((x) => x[0]));
        this.on.roster(m.r);
      }
      if (m.b)
        for (const [id, p] of m.b) {
          if (p.gone) this.roster.delete(id);
          else this.roster.add(id);
          this.on.packet(id, p);
        }
    };
    ws.onclose = () => {
      if (this.ws === ws) this.drop();
    };
    ws.onerror = () => {};
    clearInterval(this.ka);
    this.ka = setInterval(() => this.send({ h: 1 }), 60000);
  }
  send(m) {
    if (!this.live || this.ws.readyState !== 1) return false;
    if (this.ws.bufferedAmount > 200000) return false;
    this.ws.send(JSON.stringify(m));
    return true;
  }
  /* A phone that changes networks can keep a dead socket that still looks open. */
  kick() {
    const ws = this.ws;
    this.kicked = performance.now();
    if (ws) {
      ws.onclose = ws.onmessage = null;
      try {
        ws.close();
      } catch (e) {
        /* already closed */
      }
    }
    this.drop();
  }
  drop() {
    const was = this.live;
    this.live = false;
    this.roster.clear();
    clearInterval(this.ka);
    if (this.dead) return;
    if (was) this.on.down();
    clearTimeout(this.rt);
    this.rt = setTimeout(() => this.open(), Math.min(20000, 1200 * Math.pow(1.6, this.tries++)) * rnd(0.8, 1.2));
  }
  close() {
    this.dead = true;
    clearTimeout(this.rt);
    clearInterval(this.ka);
    if (this.ws) this.ws.close();
  }
}

class Net {
  constructor(g) {
    this.g = g;
    this.id =
      Date.now().toString(36).slice(-8).padStart(8, "0") +
      Math.floor(R() * 46656)
        .toString(36)
        .padStart(3, "0");
    this.shard = 1;
    this.peers = new Map();
    this.mates = [];
    this.ch = null;
    this.relay = null;
    this.sig = new Signal({ mode: "off", n: 1, v: 0 });
    this.sent = new Map();
    this.trackLog = [];
    this.last = 0;
    this.lastP = null;
    this.stats = { tx: 0, rx: 0, rt: 0 };
    this.clear();
  }
  get sandboxed() {
    return this.g.saves.sandbox;
  }
  get enabled() {
    return this.g.set.online && !this.sandboxed && (this.g.saves.hasSupabase() || !!DEFAULT_RELAY_URL);
  }
  get joined() {
    return !!this.on && !!((this.ch && this.ch.live) || (this.relay && this.relay.live));
  }
  /* True while other heroes share the open world with you. */
  get mp() {
    return this.mates.length > 0 && !!this.g.world && this.g.world.kind === "reach";
  }
  clear() {
    this.q = { c: [], n: [], H: new Map(), L: [], s: [], w: [], x: [], k: [], o: [] };
    this.urgent = false;
  }
  bump() {
    const n = 1 + [...this.peers.values()].filter((m) => m.name).length,
      mode = !this.enabled ? "off" : !this.on ? "ready" : this.joined ? "live" : "connecting",
      s = this.sig.v;
    this.sig.set({ mode, n, relay: !!(this.relay && this.relay.live), v: s.v + 1 });
  }
  /* The free relay sleeps when nobody plays. Poke it from the title screen so it is awake in time. */
  wake() {
    if (this.enabled && this.sig.v.mode === "off") this.bump();
    if (!this.enabled || !DEFAULT_RELAY_URL || this.woke) return;
    this.woke = true;
    try {
      fetch(DEFAULT_RELAY_URL.replace(/^ws/, "http"), { mode: "no-cors", cache: "no-store" }).catch(() => {
        setTimeout(() => {
          this.woke = false;
        }, 8000);
      });
    } catch (e) {
      /* offline */
    }
  }

  join() {
    if (!this.enabled || this.on) {
      this.bump();
      return;
    }
    this.on = true;
    this.since = Date.now();
    this.connect();
    this.bump();
  }
  connect() {
    const g = this.g,
      name = SHARD_NAME + this.shard;
    if (g.saves.hasSupabase())
      this.ch = new RealtimeChannel(g.saves.cfg.url, g.saves.cfg.key, name, this.id, {
        state: (up, was) => {
          if (up) this.track(true);
          else if (was) this.gone("sb");
          this.bump();
        },
        sync: (L) => this.presence(L),
        msg: (e, p) => this.message(e, p),
      });
    if (DEFAULT_RELAY_URL)
      this.relay = new RelayLink(DEFAULT_RELAY_URL, name, this.id, {
        roster: (L) => {
          this.relay.send({ j: this.info() });
          for (const [id, info] of L) {
            const m = this.peer(id);
            m.rl = true;
            if (info) this.setInfo(m, info);
          }
          this.force = true;
          this.bump();
        },
        packet: (id, p) => this.packet(id, p, "rl"),
        down: () => {
          this.gone("rl");
          this.bump();
        },
        full: () => this.nextShard(),
      });
  }
  nextShard() {
    if (!this.on) return;
    this.stop();
    this.shard = (this.shard % 9) + 1;
    this.on = true;
    this.g.toast(`That shard is full. Joining shard ${this.shard}.`, "info");
    this.connect();
    this.bump();
  }
  stop() {
    this.on = false;
    if (this.ch) this.ch.close();
    if (this.relay) this.relay.close();
    this.ch = this.relay = null;
    for (const m of [...this.peers.values()]) this.forget(m, true);
    this.mates = [];
    this.sent.clear();
    this.lastP = null;
    this.clear();
  }
  leave() {
    if (!this.on) return;
    this.handAll();
    this.flush(true);
    this.stop();
    this.shard = 1;
    this.bump();
  }

  /* ---- who is here ---- */
  zone() {
    const g = this.g;
    return g.rift ? "rift" : g.zoneNow || "hub";
  }
  info() {
    const g = this.g,
      c = g.c,
      p = g.p;
    return [
      c.name,
      c.cls,
      c.level,
      this.zone(),
      Math.round(p ? p.hp : 1),
      g.s.hp,
      c.gear.weapon ? c.gear.weapon.rar : 0,
      this.heroKey(),
      c.asc,
    ];
  }
  heroKey() {
    return strHash(this.g.saves.cfg.slot + this.g.c.cls);
  }
  /* Presence goes out on join, zone change and level-up only, and never more than 4 times in 30 seconds. */
  track(now) {
    if (!this.on || !this.g.c || !this.g.p) return;
    if (this.relay && this.relay.live) this.relay.send({ j: this.info() });
    if (!this.ch || !this.ch.live) return;
    const t = Date.now();
    this.trackLog = this.trackLog.filter((x) => t - x < 30000);
    if (this.trackLog.length >= 4) {
      if (!this.trackT)
        this.trackT = setTimeout(
          () => {
            this.trackT = null;
            this.track();
          },
          30500 - (t - this.trackLog[0])
        );
      return;
    }
    const i = this.info(),
      key = i.slice(0, 4).join("|");
    if (!now && key === this.tracked) return;
    this.tracked = key;
    this.trackLog.push(t);
    this.ch.track({
      playerId: this.id,
      name: i[0],
      class: i[1],
      level: i[2],
      zone: i[3],
      hp: i[4],
      maxHp: i[5],
      rar: i[6],
      hero: i[7],
      asc: i[8],
      since: this.since,
    });
  }
  presence(L) {
    if (!this.on) return;
    const order = [...L].map(([id, m]) => [num(m.since, 0, 9e15), id]).sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : 1));
    const at = order.findIndex((x) => x[1] === this.id);
    if (at >= SHARD_CAP) {
      this.nextShard();
      return;
    }
    for (const [id, m] of L) {
      if (id === this.id) continue;
      const q = this.peer(id);
      q.sb = true;
      this.setInfo(q, [m.name, m.class, m.level, m.zone, m.hp, m.maxHp, m.rar, m.hero, m.asc]);
    }
    for (const m of [...this.peers.values()])
      if (m.sb && !L.has(m.id)) {
        m.sb = false;
        if (!m.rl) this.forget(m);
      }
    this.bump();
  }
  gone(src) {
    for (const m of [...this.peers.values()]) {
      m[src] = false;
      if (!m.sb && !m.rl) this.forget(m, true);
    }
  }
  peer(id) {
    let m = this.peers.get(id);
    if (m) return m;
    m = {
      id,
      mate: true,
      name: "",
      cls: "bladeweaver",
      level: 1,
      asc: 0,
      zone: "hub",
      hp: 1,
      max: 1,
      rar: 0,
      x: 0,
      y: 0,
      z: 0,
      px: 0,
      py: 0,
      pz: 0,
      vx: 0,
      vy: 0,
      r: 13,
      h: 52,
      aim: 1.57,
      face: 1,
      back: false,
      mv: 0,
      ph: 0,
      atk: -1,
      atkD: 0.3,
      swing: 1,
      both: false,
      cast: 0,
      castT: 0,
      fl: 0,
      state: "idle",
      st: 0,
      buf: [],
      cape: [],
      seen: 0,
      pos: false,
      iv: 130,
      spin: 0,
      leap: 0,
    };
    for (let i = 0; i < 6; i++) m.cape.push({ x: 0, y: 0, z: 40 - i * 6.4 });
    this.peers.set(id, m);
    this.force = true;
    return m;
  }
  setInfo(m, a) {
    const first = !m.name;
    m.name = cleanText(a[0], 16) || "Wanderer";
    if (CLASSES[a[1]]) m.cls = a[1];
    m.level = Math.round(num(a[2], 1, MAX_LEVEL, 1));
    m.zone = ZONES[a[3]] || a[3] === "rift" ? a[3] : "hub";
    m.max = Math.round(num(a[5], 1, 1e7, 1));
    if (first) m.hp = num(a[4], 0, 1e7, 1);
    m.rar = Math.round(num(a[6], 0, 4));
    m.hero = cleanText(a[7], 24);
    m.asc = Math.round(num(a[8], 0, 9999));
    if (first) {
      this.force = true;
      this.g.mateJoined(m);
      if (m.hero && m.hero === this.heroKey() && !this.twin) {
        this.twin = true;
        this.g.toast("You're playing this same hero on another device. The further-along copy is kept.", "warn");
      }
    }
    this.bump();
  }
  forget(m, quiet) {
    this.peers.delete(m.id);
    m.gone = true;
    m.state = "gone";
    this.mates = this.mates.filter((q) => q !== m);
    if (m.name && !quiet) this.g.mateLeft(m);
    this.bump();
  }
  here(m) {
    return m.pos && m.name && !m.away && m.zone !== "rift" && performance.now() - m.seen < 9000;
  }

  /* ---- receiving ---- */
  message(e, p) {
    if (!p || typeof p !== "object") return;
    if (e === "state") {
      const id = cleanText(p.i, 24);
      if (id && id !== this.id && !(this.relay && this.relay.live && this.relay.roster.has(id))) this.packet(id, p, "sb");
    } else if (e === "chat_msg" || e === "shout") {
      const m = this.peers.get(p.id),
        now = Date.now();
      if (!m || !m.name) return;
      m.said = (m.said || []).filter((x) => now - x[0] < 6000);
      if (m.said.length > 10 || m.said.some((x) => x[1] === p.u)) return;
      m.said.push([now, p.u]);
      if (e === "shout") this.g.mateShout(m, p);
      else {
        const t = cleanText(p.text, 120);
        if (t) this.g.mateSays(m, t);
      }
    }
  }
  packet(id, p, src) {
    if (id === this.id || !this.on) return;
    if (p.gone) {
      const m = this.peers.get(id);
      if (m) {
        m.rl = false;
        if (!m.sb) this.forget(m);
        else m.seen = 0;
      }
      return;
    }
    const m = this.peer(id);
    if (src === "rl") m.rl = true;
    this.stats.rx++;
    if (Array.isArray(p.j)) {
      this.setInfo(m, p.j);
      return;
    }
    if (p.T || p.S) {
      this.message(p.T ? "chat_msg" : "shout", { ...(p.T || p.S), id });
      return;
    }
    const now = performance.now(),
      g = this.g;
    if (p.a !== undefined) {
      m.away = !!p.a;
      if (m.away) {
        m.buf.length = 0;
        m.pos = false;
      }
    }
    if (p.a) {
      this.owners(m, p);
      return;
    }
    m.away = false;
    if (p.f) this.force = true;
    if (Array.isArray(p.p)) this.place(m, p, now);
    m.seen = now;
    if (!g.p || !g.world || g.world.kind !== "reach") return;
    const S = (v) => (Array.isArray(v) ? v.slice(0, 80) : []);
    for (const x of S(p.n)) this.takeGroup(m, x);
    this.owners(m, p);
    for (const x of S(p.e)) {
      const e = this.find(x[0]);
      if (e && e.puppet === id && !e.boss) this.moveTo(e, x[1], x[2], x[3], now);
    }
    for (const x of S(p.b)) this.takeBoss(m, x, now);
    for (const x of S(p.w)) {
      const e = this.find(x[0]);
      if (e && e.puppet === id) {
        e.state = "wind";
        e.st = 0;
        e.wind = num(x[1], 50, 5000, 500) / 1000;
        if (x[2] !== undefined) e.face = x[2] > 0 ? 1 : -1;
      }
    }
    for (const x of S(p.x)) {
      const e = this.find(x);
      if (e && e.puppet === id) {
        g.teles = g.teles.filter((t) => t.src !== e);
        e.state = "recover";
        e.st = 0;
        e.recT = 0.5;
      }
    }
    for (const x of S(p.L)) this.takeTele(m, x);
    for (const x of S(p.s)) this.takeShot(m, x);
    for (const x of S(p.H)) if (x[0] === this.id) this.takeHit(m, x);
    for (const x of S(p.k)) {
      const e = this.find(x);
      if (e && !e.dead && (e.puppet || m.id < this.id)) {
        e.puppet = null;
        g.kill(e, false);
      }
    }
    if (this.here(m))
      for (const x of S(p.c))
        g.mateCast(m, Math.round(num(x[0], 0, 5)), num(x[1], -700, 700) / 100, num(x[2], -9000, 9000), num(x[3], -9000, 9000), x[4] | 0);
  }
  place(m, p, now) {
    const a = p.p,
      t = num(p.t, 0, 9e15),
      s = {
        t,
        x: num(a[0], -9000, 9000),
        y: num(a[1], -9000, 9000),
        vx: num(a[2], -1500, 1500),
        vy: num(a[3], -1500, 1500),
        aim: num(a[4], -700, 700) / 100,
        fl: a[5] | 0,
      };
    m.hp = num(a[6], 0, 1e7);
    if (a[7]) m.max = num(a[7], 1, 1e7, 1);
    const off = now - t;
    m.off = m.off === undefined || off < m.off || Math.abs(off - m.off) > 4000 ? off : m.off + (off - m.off) * 0.02;
    m.jit = Math.min(500, Math.max(off - m.off, (m.jit || 0) * 0.98));
    const L = m.buf[m.buf.length - 1];
    if (L && t <= L.t) return;
    if (L && t - L.t < 1500) m.iv = lerp(m.iv, t - L.t, 0.15);
    if (!m.pos || (L && hyp(s.x - L.x, s.y - L.y) > 520)) {
      m.buf.length = 0;
      const jump = m.pos;
      m.x = m.px = s.x;
      m.y = m.py = s.y;
      for (const q of m.cape) {
        q.x = s.x;
        q.y = s.y;
        q.vx = q.vy = 0;
      }
      if (jump && this.g.fx) this.g.fx.flash(s.x, s.y, 26, 120, "#ffd98a", 0.4);
      m.pos = true;
    }
    m.buf.push(s);
    if (m.buf.length > 24) m.buf.shift();
  }

  /* ---- every simulation step ---- */
  step(dt) {
    const g = this.g,
      now = performance.now();
    if (!this.on) return;
    if (g.tick % 8 === 0) {
      const was = this.mates.length;
      this.mates = g.world.kind === "reach" ? [...this.peers.values()].filter((m) => this.here(m)) : [];
      if (!was && this.mates.length) {
        this.lastP = null;
        this.force = true;
        g.botsLeave();
      }
      if (was && !this.mates.length) this.sent.clear();
      this.orphans();
      const L = this.relay;
      if (
        L &&
        L.live &&
        now - L.rx > 9000 &&
        now - (L.kicked || -1e6) > 30000 &&
        [...this.peers.values()].some((m) => m.rl && !m.away && m.zone !== "rift")
      )
        L.kick();
    }
    for (const m of this.mates) this.glide(m, dt, now);
  }
  /* Shows each player slightly in the past, between two known positions, and runs ahead briefly if a packet is late. */
  glide(m, dt, now) {
    const g = this.g,
      B = m.buf;
    m.px = m.x;
    m.py = m.y;
    m.pz = m.z;
    if (!B.length) return;
    m.lag = damp(m.lag || 190, clamp(m.iv * 1.1 + m.jit * 0.9 + 20, 120, 1100), 1.6, dt);
    const T0 = now - m.off - m.lag;
    while (B.length > 2 && B[1].t <= T0) B.shift();
    const a = B[0],
      b = B[1];
    let x,
      y,
      vx,
      vy,
      s = a;
    if (b && T0 >= a.t) {
      const span = b.t - a.t,
        u = clamp((T0 - a.t) / span, 0, 1);
      if (span > 600) {
        const w = clamp(1 - (b.t - T0) / 160, 0, 1);
        x = lerp(a.x, b.x, w);
        y = lerp(a.y, b.y, w);
      } else {
        x = lerp(a.x, b.x, u);
        y = lerp(a.y, b.y, u);
      }
      vx = span > 600 ? b.vx : ((b.x - a.x) / span) * 1000;
      vy = span > 600 ? b.vy : ((b.y - a.y) / span) * 1000;
      s = u > 0.5 ? b : a;
    } else {
      const e = clamp((T0 - a.t) / 1000, 0, clamp((m.iv * 2) / 1000, 0.3, 1.2));
      x = a.x + a.vx * e;
      y = a.y + a.vy * e;
      vx = a.vx;
      vy = a.vy;
    }
    const k = 1 - Math.exp(-24 * dt);
    m.x += (x - m.x) * k;
    m.y += (y - m.y) * k;
    m.vx = damp(m.vx, vx, 12, dt);
    m.vy = damp(m.vy, vy, 12, dt);
    m.aim += angDiff(m.aim, s.aim) * (1 - Math.exp(-16 * dt));
    const f = s.fl,
      was = m.fl;
    m.fl = f;
    m.face = f & PF.right ? 1 : -1;
    m.back = !!(f & PF.back);
    m.hid = !!(f & PF.vanish);
    const dead = !!(f & PF.dead);
    if (dead && m.state !== "dead") {
      m.state = "dead";
      m.st = 0;
      g.fx.burst(m.x, m.y, 24, 30, "#ff4a4a", { sp: 220 });
    } else if (!dead && m.state === "dead") {
      m.state = "idle";
      m.st = 0;
    }
    m.st += dt;
    if (f & PF.dash && !(was & PF.dash)) {
      g.fx.smoke(m.x, m.y, 4, 5, "#b9b2a6", { s: 13, a: 0.35, life: 0.5 });
      g.sfx("dash", m, 0.5);
    }
    const sp = hyp(m.vx, m.vy);
    m.mv = damp(m.mv, clamp(sp / 150, 0, 1), 14, dt);
    m.ph += sp * dt * 0.052 * (m.vx * m.face < -30 ? -1 : 1);
    if (m.atk >= 0) {
      m.atk += dt / m.atkD;
      if (m.atk >= 1) m.atk = -1;
    }
    if (m.castT > 0) m.castT -= dt;
    m.cast = damp(m.cast, m.castT > 0 || f & PF.cast ? 1 : 0, 16, dt);
    if (f & PF.whirl) m.spin += dt * 21;
    if (m.sayT > 0) m.sayT -= dt;
    if (m.leapT > 0) {
      m.leapT -= dt;
      m.z = Math.sin(clamp(1 - m.leapT / m.leapD, 0, 1) * Math.PI) * 92;
    } else m.z = 0;
    g.capeStep(m, dt);
    if (f & PF.whirl && g.tick % 9 === 0) g.fx.slash(m.x, m.y, 24, m.spin, 108, 1.7, 0.2, f & PF.oath ? "#ff5a5a" : "#b8e2ff", 1, 1.15);
  }

  /* ---- shared enemies ---- */
  find(id) {
    return this.g.enemies.find((e) => e.id === id);
  }
  near(x, y, max = 1e9) {
    let b = null,
      m = max;
    for (const q of this.mates) {
      if (q.state === "dead") continue;
      const d = hyp(q.x - x, q.y - y);
      if (d < m) {
        m = d;
        b = q;
      }
    }
    return b ? { m: b, d: m } : { m: null, d: 1e9 };
  }
  /* Living players, this one included, within range of a spot. */
  alive(x, y, r) {
    const p = this.g.p,
      L = this.mates.filter((m) => m.state !== "dead" && hyp(m.x - x, m.y - y) < r);
    if (p.state !== "dead" && hyp(p.x - x, p.y - y) < r) L.push(p);
    return L;
  }
  mayClaim(x, y, r = CLAIM) {
    if (this.g.time - (this.g.arrive || -9) < 2.5 && this.near(x, y, SHARE_IN).m) return false;
    for (const m of this.mates) if (m.id < this.id && hyp(m.x - x, m.y - y) < r) return false;
    return true;
  }
  sharing(e) {
    const s = e && !e.puppet && e.gk && this.sent.get(e.gk);
    return !!(s && s.size && this.mp);
  }
  groups() {
    const G = new Map();
    for (const e of this.g.enemies)
      if (!e.puppet && !e.dead && e.gk) {
        let L = G.get(e.gk);
        if (!L) G.set(e.gk, (L = []));
        L.push(e);
      }
    return G;
  }
  center(L) {
    const e = L.find((x) => x.boss) || L[0];
    return e.boss ? e.home : e.camp ? e.camp : { x: e.sx, y: e.sy };
  }
  /* A few times a second: tell newcomers about enemies this device hosts, and hand over groups it is leaving. */
  manage() {
    if (!this.mp) return;
    const p = this.g.p,
      G = this.groups();
    for (const k of [...this.sent.keys()]) if (!G.has(k)) this.sent.delete(k);
    for (const [k, L] of G) {
      const c = this.center(L),
        S = this.sent.get(k) || new Set();
      this.sent.set(k, S);
      let need = false;
      const ids = new Set(this.mates.map((m) => m.id));
      for (const id of [...S]) if (!ids.has(id)) S.delete(id);
      for (const m of this.mates) {
        const d = hyp(m.x - c.x, m.y - c.y);
        if (d < SHARE_IN) {
          if (!S.has(m.id)) {
            S.add(m.id);
            need = true;
          }
        } else if (d > SHARE_OUT) S.delete(m.id);
      }
      if (need) this.q.n.push(this.packGroup(k, L, c));
      const mine = hyp(p.x - c.x, p.y - c.y);
      if (mine > 1400 || p.state === "dead") {
        const h = this.near(c.x, c.y, 1300);
        if (h.m && S.has(h.m.id) && h.d < mine) this.give(k, h.m.id);
      }
    }
  }
  packGroup(k, L, c) {
    const rows = [],
      b = L.find((e) => e.boss);
    for (const e of L)
      if (!e.boss)
        rows.push([
          e.id,
          M_KEYS.indexOf(e.type),
          e.level,
          e.rare ? 2 : e.elite ? 1 : 0,
          Math.round(e.x),
          Math.round(e.y),
          Math.round(e.hp),
          e.max,
          Math.round(e.sc * 100),
          e.rare ? e.name : 0,
          Math.round(e.dmg * 10) / 10,
        ]);
    return {
      g: k,
      c: [Math.round(c.x), Math.round(c.y)],
      m: rows,
      b: b ? [b.type, b.level, Math.round(b.hp), b.max, Math.round(b.x), Math.round(b.y), b.phase] : 0,
    };
  }
  takeGroup(m, x) {
    const g = this.g,
      w = g.world;
    if (!x || typeof x !== "object" || !Array.isArray(x.c) || !Array.isArray(x.m)) return;
    const k = cleanText(x.g, 24),
      cx = num(x.c[0], -9000, 9000),
      cy = num(x.c[1], -9000, 9000);
    if (!k || hyp(cx - g.p.x, cy - g.p.y) > KEEP) return;
    const now = performance.now();
    /* Two devices spawned the same group at once: the lower id keeps it. */
    const own = g.enemies.filter((e) => e.gk === k && !e.puppet && !e.dead);
    if (own.length) {
      if (this.id < m.id) {
        this.sent.delete(k);
        return;
      }
    }
    const camp = k[0] === "c" ? w.chunk(Math.floor(cx / CHUNK), Math.floor(cy / CHUNK)).camp : null,
      keep = new Set(),
      rows = x.m.slice(0, 24);
    for (const r of rows) {
      const type = M_KEYS[r[1]];
      if (!type) continue;
      const id = cleanText(r[0], 32);
      keep.add(id);
      let e = this.find(id);
      if (e && e.dead) continue;
      if (!e) {
        e = g.makeEnemy(type, num(r[4], -9000, 9000), num(r[5], -9000, 9000), Math.round(num(r[2], 1, MAX_LEVEL + 2, 1)), {
          id,
          gk: k,
          elite: r[3] > 0,
          name: r[3] === 2 ? cleanText(r[9], 32) || null : null,
          camp,
          zone: w.zoneAt(cx, cy),
        });
        e.sc = num(r[8], 50, 250, 100) / 100;
        e.r = e.def.r * e.sc;
        e.h = e.def.h * e.sc;
        if (k[0] === "b") e.add = true;
      }
      e.puppet = m.id;
      e.orphan = 0;
      e.max = num(r[7], 1, 1e9, e.max);
      e.hp = num(r[6], 0, e.max, e.max);
      e.dmg = num(r[10], 0, mobDmg(MAX_LEVEL) * 4, e.dmg);
      this.moveTo(e, r[4], r[5], r[6], now);
    }
    if (Array.isArray(x.b) && BOSSES[x.b[0]]) {
      const b = x.b,
        id = "boss." + b[0];
      keep.add(id);
      let e = this.find(id);
      if (!e) {
        const h = w.boss[BOSSES[b[0]].zone] || { x: cx, y: cy };
        e = g.makeBoss(b[0], h.x, h.y, Math.round(num(b[1], 1, MAX_LEVEL + 2, 1)), {});
        e.x = e.px = num(b[4], -9000, 9000);
        e.y = e.py = num(b[5], -9000, 9000);
      }
      if (!e.dead) {
        e.puppet = m.id;
        e.orphan = 0;
        e.max = num(b[3], 1, 1e9, e.max);
        e.hp = num(b[2], 0, e.max, e.max);
        e.phase = b[6] === 2 ? 2 : 1;
        this.moveTo(e, b[4], b[5], b[2], now);
      }
    }
    for (let i = g.enemies.length - 1; i >= 0; i--) {
      const e = g.enemies[i];
      if (e.gk === k && !e.dead && !keep.has(e.id)) g.enemies.splice(i, 1);
    }
    if (camp) camp.mobs = g.enemies.filter((e) => e.gk === k && !e.dead);
    if (own.length) this.sent.delete(k);
  }
  moveTo(e, x, y, hp, now) {
    x = num(x, -9000, 9000, e.x);
    y = num(y, -9000, 9000, e.y);
    const d = clamp((now - (e.nt || now)) / 1000, 0, 1);
    if (d > 0.03 && d < 0.6) {
      e.nvx = clamp((x - e.nx) / d, -900, 900);
      e.nvy = clamp((y - e.ny) / d, -900, 900);
    } else e.nvx = e.nvy = 0;
    e.nx = x;
    e.ny = y;
    e.nt = now;
    hp = num(hp, 0, e.max, e.hp);
    if (hp < e.hp || now - (e.myHit || -1e4) > 450) e.hp = Math.max(1, hp);
  }
  puppet(e, dt) {
    const now = performance.now(),
      a = clamp((now - e.nt) / 1000, 0, 0.3),
      tx = e.nx + e.nvx * a,
      ty = e.ny + e.nvy * a,
      dx = tx - e.x,
      dy = ty - e.y;
    if (hyp(dx, dy) > (e.boss ? 520 : 260)) {
      e.x = e.px = tx;
      e.y = e.py = ty;
    } else {
      const k = 1 - Math.exp(-11 * dt);
      e.x += dx * k;
      e.y += dy * k;
    }
    const sp = hyp(e.nvx, e.nvy);
    e.st += dt;
    if (e.boss) {
      e.dir += angDiff(e.dir, e.ndir === undefined ? e.dir : e.ndir) * (1 - Math.exp(-10 * dt));
      e.under = damp(e.under || 0, e.nunder || 0, 14, dt);
      if (e.under < 0.02) e.under = 0;
      e.z = e.under > 0 ? -70 * e.under : 0;
      e.atk = damp(e.atk, e.mv ? 1 : 0, 6, dt);
      e.face = Math.cos(e.dir) > 0 ? 1 : -1;
      if (e.segs) this.g.trailStep(e);
      if (e.engaged) this.g.combat = Math.max(this.g.combat, hyp(this.g.p.x - e.x, this.g.p.y - e.y) < 1100 ? 2 : 0);
      return;
    }
    if (e.state === "wind") {
      e.atk = clamp(e.st / e.wind, 0.01, 1);
      if (e.st >= e.wind) {
        e.state = "recover";
        e.st = 0;
        e.recT = 0.4;
      }
    } else {
      e.atk = Math.max(0, e.atk - dt * 4);
      if (sp > 26 && Math.abs(e.nvx) > 14) e.face = e.nvx > 0 ? 1 : -1;
      if (e.state === "recover" && e.st > (e.recT || 0.4)) e.state = "chase";
      if (e.state === "idle" && sp > 60) e.state = "chase";
    }
    e.ph += (0.045 * sp + (e.def.float ? 3 : 0.7)) * dt;
  }
  takeBoss(m, b, now) {
    const e = this.find("boss." + b[0]),
      g = this.g;
    if (!e || e.puppet !== m.id || e.dead) return;
    if (num(b[4], 1, 1e9, e.max) !== e.max) e.max = num(b[4], 1, 1e9, e.max);
    this.moveTo(e, b[1], b[2], b[3], now);
    e.ndir = num(b[5], -900, 900) / 100;
    const f = b[6] | 0;
    e.nunder = num(b[7], 0, 100) / 100;
    const hid = !!(f & 2);
    if (e.hidden && !hid) {
      g.fx.shake(0.6);
      g.fx.smoke(e.nx, e.ny, 10, 24, "#8d7c62", { s: 40, a: 0.6, sp: 260 });
      g.sfx("roar", e, 0.7);
    }
    e.hidden = hid;
    e.mv = b[8] ? cleanText(b[8], 12) : null;
    e.foeId = cleanText(b[9], 24);
    if (f & 4 && e.phase === 1) {
      e.phase = 2;
      g.sfx("roar", e);
      g.fx.shake(0.7);
      g.fx.ring(e.x, e.y, 30, 380, 0.7, e.bd.col, 24);
    }
    if (f & 1) {
      if (!e.engaged && hyp(g.p.x - e.home.x, g.p.y - e.home.y) < 1500) g.engage(e);
    } else if (e.engaged && now - (e.engAt || 0) > 1800) g.resetBoss(e);
  }
  who(id) {
    return id === this.id ? this.g.p : this.peers.get(id);
  }
  takeTele(m, o) {
    const e = o && this.find(o.i);
    if (!e || e.puppet !== m.id || e.dead) return;
    const g = this.g,
      t = {
        src: e,
        t: 0,
        col: "#ff3a30",
        dmg: num(o.d, 0, mobDmg(MAX_LEVEL) * 6),
        shape: ["circle", "donut", "cone", "line"].includes(o.s) ? o.s : "circle",
        x: num(o.x, -9000, 9000),
        y: num(o.y, -9000, 9000),
        dur: num(o.u, 100, 6000, 900) / 1000,
      };
    if (o.r) t.r = num(o.r, 5, 700);
    if (o.q) t.r0 = num(o.q, 0, 600);
    if (o.a !== undefined) t.ang = num(o.a, -900, 900) / 100;
    if (o.l) t.len = num(o.l, 5, 900);
    if (o.w) t.w = num(o.w, 2, 90);
    if (o.h) t.half = num(o.h, 5, 314) / 100;
    if (o.f) t.fx = ["fire", "frost", "beam"].includes(o.f) ? o.f : undefined;
    if (o.g) t.big = true;
    if (o.z) t.fall = true;
    if (/^#[0-9a-f]{6}$/i.test(o.c || "")) t.col = o.c;
    if (/^#[0-9a-f]{6}$/i.test(o.m || "")) t.boom = o.m;
    if (o.p) {
      t.pool = num(o.p, 0, 9);
      t.poolKind = ["poison", "crystal", "lava"].includes(o.k) ? o.k : "lava";
    }
    if (o.o) t.follow = cleanText(o.o, 24);
    if (t.ang !== undefined && !e.boss) e.face = Math.cos(t.ang) > 0 ? 1 : -1;
    g.teles.push(t);
    if (d2(e.x, e.y, g.p.x, g.p.y) < 640 * 640) g.sfx("telegraph", e);
  }
  takeShot(m, s) {
    const e = this.find(s[0]);
    if (!e || e.puppet !== m.id || this.g.shots.length > 400) return;
    const a = num(s[1], -900, 900) / 100,
      spd = num(s[2], 40, 900, 275);
    this.g.shots.push({
      x: num(s[7], -9000, 9000, e.x),
      y: num(s[8], -9000, 9000, e.y),
      z: e.h * 0.5,
      px: e.x,
      py: e.y,
      pz: e.h * 0.5,
      vx: Math.cos(a) * spd,
      vy: Math.sin(a) * spd,
      a,
      spd,
      r: num(s[3], 3, 40, 9),
      life: num(s[9], 1, 60, 24) / 10,
      t: 0,
      own: "e",
      fx: ["spit", "ember", "orb"].includes(s[5]) ? s[5] : "orb",
      col: /^#[0-9a-f]{6}$/i.test(s[6] || "") ? s[6] : "#ff7a2a",
      dmg: num(s[4], 0, mobDmg(MAX_LEVEL) * 4),
      src: e,
    });
  }
  takeHit(m, x) {
    const g = this.g,
      e = this.find(x[1]);
    if (!e || e.dead) {
      this.q.k.push(cleanText(x[1], 32));
      this.urgent = true;
      return;
    }
    if (e.puppet) return;
    const v = num(x[2], 0, e.max * 1.01);
    if (e.boss && !e.engaged) g.engage(e);
    this.addPart(e, m.id);
    if (x[3]) {
      e.stun = Math.max(e.stun, num(x[3], 0, 40) / 10);
      if (e.state === "wind") g.interrupt(e);
    }
    e.kx += num(x[4], -2200, 2200);
    e.ky += num(x[5], -2200, 2200);
    if (x[6] || x[7]) g.move(e, num(x[6], -90, 90), num(x[7], -90, 90), e.def.float);
    if (!v) return;
    e.hp -= v;
    e.flash = 0.08;
    e.alert = 6;
    if (!e.tgt && !e.boss) {
      e.tgt = m;
      if (e.state !== "wind") e.state = "chase";
    }
    if (e.hp <= 0) g.kill(e, false);
  }
  /* More players on an elite or boss: its health pool grows, everyone who hits it is rewarded. */
  addPart(e, id) {
    if (!e.elite && !e.boss) return;
    if (!e.parts) e.parts = new Set();
    if (e.parts.has(id)) return;
    const n = e.parts.size;
    e.parts.add(id);
    if (!n) return;
    const k = e.boss ? 0.7 : 0.55,
      f = (1 + k * n) / (1 + k * (n - 1));
    e.hp = Math.round(e.hp * f);
    e.max = Math.round(e.max * f);
  }
  hit(e, v, o) {
    const H = this.q.H,
      r = H.get(e.id) || [e.puppet, e.id, 0, 0, 0, 0, 0, 0];
    r[0] = e.puppet;
    r[2] += v || 0;
    if (o) {
      r[3] = Math.max(r[3], o.stun || 0);
      r[4] += o.kx || 0;
      r[5] += o.ky || 0;
      r[6] += o.dx || 0;
      r[7] += o.dy || 0;
    }
    H.set(e.id, r);
    if (v) {
      e.myHit = performance.now();
      if (v >= e.hp) this.urgent = true;
    }
  }
  owners(m, p) {
    for (const x of Array.isArray(p.o) ? p.o.slice(0, 60) : []) {
      const k = cleanText(x[0], 24),
        to = cleanText(x[1], 24),
        L = this.g.enemies.filter((e) => e.gk === k && !e.dead);
      if (!L.length) continue;
      if (!to) {
        const g = this.g;
        for (const e of L)
          if (e.puppet === m.id) {
            g.enemies.splice(g.enemies.indexOf(e), 1);
            if (e.camp && e.camp.mobs) {
              e.camp.mobs = null;
              e.camp.until = g.time + 1;
            }
          }
        continue;
      }
      if (to === this.id) this.adopt(k, L);
      else
        for (const e of L)
          if (e.puppet || to < this.id) {
            e.puppet = to;
            e.orphan = 0;
            e.nx = e.nx === undefined ? e.x : e.nx;
            e.ny = e.ny === undefined ? e.y : e.ny;
            e.nt = e.nt || performance.now();
            e.nvx = e.nvx || 0;
            e.nvy = e.nvy || 0;
          }
    }
  }
  /* This device let a group go. Anyone still showing it should let it go too. */
  shed(keys) {
    for (const k of keys) {
      const S = this.sent.get(k);
      if (S && S.size && !this.g.enemies.some((e) => e.gk === k && !e.puppet && !e.dead)) {
        this.q.o.push([k, ""]);
        this.sent.delete(k);
      }
    }
  }
  adopt(k, L) {
    for (const e of L) {
      e.puppet = null;
      e.orphan = 0;
      e.vx = e.vy = 0;
      if (e.boss) {
        e.mv = null;
        e.cd = 1.3;
        e.hidden = false;
        e.under = 0;
        e.z = 0;
        e.st = 0;
      } else {
        e.tgt = null;
        e.state = "idle";
        e.st = 0;
        e.atk = 0;
      }
    }
    this.sent.delete(k);
  }
  give(k, id) {
    this.q.o.push([k, id]);
    this.urgent = true;
    const now = performance.now();
    for (const e of this.g.enemies)
      if (e.gk === k && !e.puppet && !e.dead) {
        e.puppet = id;
        e.nx = e.x;
        e.ny = e.y;
        e.nvx = e.nvy = 0;
        e.nt = now;
        e.mine = e.mine || 0;
      }
    this.sent.delete(k);
  }
  handAll() {
    if (!this.mates.length || !this.g.world || this.g.world.kind !== "reach") return;
    for (const [k, L] of this.groups()) {
      const c = this.center(L),
        S = this.sent.get(k),
        h = this.near(c.x, c.y, SHARE_IN);
      if (h.m && S && S.has(h.m.id)) this.give(k, h.m.id);
    }
  }
  /* Whoever hosted these enemies is gone: the lowest id nearby takes over. */
  orphans() {
    const p = this.g.p,
      ok = new Set(this.mates.map((m) => m.id)),
      G = new Map();
    for (const e of this.g.enemies)
      if (e.puppet && !e.dead) {
        const h = ok.has(e.puppet) && this.peers.get(e.puppet);
        if (h && hyp(h.x - e.x, h.y - e.y) < 2800) {
          e.orphan = 0;
          continue;
        }
        e.orphan = (e.orphan || 0) + 8 / 60;
        if (!G.has(e.gk)) G.set(e.gk, []);
        G.get(e.gk).push(e);
      }
    for (const [k, L] of G) {
      const c = this.center(L),
        d = hyp(p.x - c.x, p.y - c.y);
      if (d > SHARE_IN && this.mates.length) continue;
      const low = !this.mates.some((m) => m.id < this.id && hyp(m.x - c.x, m.y - c.y) < SHARE_IN);
      if (low || L[0].orphan > 3) {
        this.adopt(k, L);
        this.q.o.push([k, this.id]);
        this.urgent = true;
      }
    }
  }
  dropPuppets() {
    const g = this.g;
    for (let i = g.enemies.length - 1; i >= 0; i--)
      if (g.enemies[i].puppet) {
        const e = g.enemies[i];
        if (e.camp) e.camp.mobs = null;
        g.enemies.splice(i, 1);
      }
  }

  /* ---- sending ---- */
  cast(i, a, tx, ty, bits) {
    if (!this.mates.length) return;
    this.q.c.push([i, Math.round(a * 100), Math.round(tx), Math.round(ty), bits]);
    this.urgent = true;
  }
  tele(e, t) {
    const o = { i: e.id, s: t.shape, x: Math.round(t.x), y: Math.round(t.y), u: Math.round(t.dur * 1000), d: Math.round(t.dmg) };
    if (t.r) o.r = Math.round(t.r);
    if (t.r0) o.q = Math.round(t.r0);
    if (t.ang !== undefined) o.a = Math.round(t.ang * 100);
    if (t.len) o.l = Math.round(t.len);
    if (t.w) o.w = Math.round(t.w);
    if (t.half) o.h = Math.round(t.half * 100);
    if (t.fx) o.f = t.fx;
    if (t.big) o.g = 1;
    if (t.fall) o.z = 1;
    if (t.col !== "#ff3a30") o.c = t.col;
    if (t.boom) o.m = t.boom;
    if (t.pool) {
      o.p = t.pool;
      o.k = t.poolKind;
    }
    if (t.follow) o.o = t.follow;
    this.q.L.push(o);
    this.urgent = true;
  }
  shot(e, s) {
    this.q.s.push([
      e.id,
      Math.round(s.a * 100),
      Math.round(s.spd),
      Math.round(s.r),
      Math.round(s.dmg),
      s.fx,
      s.col,
      Math.round(s.x),
      Math.round(s.y),
      Math.round(s.life * 10),
    ]);
    this.urgent = true;
  }
  me() {
    const p = this.g.p,
      g = this.g;
    let f = 0;
    if (p.state === "dead") f |= PF.dead;
    if (p.state === "dash") f |= PF.dash;
    if (g.buffs.vanish) f |= PF.vanish;
    if (p.shield > 0) f |= PF.shield;
    if (g.buffs.oath) f |= PF.oath;
    if (p.whirl > 0) f |= PF.whirl;
    if (p.tempest > 0) f |= PF.tempest;
    if (p.face > 0) f |= PF.right;
    if (p.back) f |= PF.back;
    if (p.castT > 0) f |= PF.cast;
    if (g.buffs.elixir) f |= PF.elixir;
    const still = hyp(p.vx, p.vy) < 12 || p.state === "dead";
    return [
      Math.round(p.x),
      Math.round(p.y),
      still ? 0 : Math.round(p.state === "dash" ? p.dx * 700 : p.vx),
      still ? 0 : Math.round(p.state === "dash" ? p.dy * 700 : p.vy),
      Math.round(p.aim * 100),
      f,
      Math.round(p.hp),
      g.s.hp,
    ];
  }
  /* Everyone reachable on the relay? If not, Supabase has to carry this packet too. */
  slow() {
    if (!this.ch || !this.ch.live) return false;
    if (!this.relay || !this.relay.live) return true;
    for (const m of this.mates) if (m.sb && !this.relay.roster.has(m.id)) return true;
    return [...this.peers.values()].some((m) => m.sb && !m.rl && m.zone !== "rift");
  }
  frame(now) {
    if (!this.on || this.asleep || !this.g.p || !this.g.c) return;
    if (!this.peers.size) {
      if (this.q.c.length || this.q.L.length) this.clear();
      this.force = true;
      return;
    }
    const g = this.g,
      inside = g.world.kind !== "reach";
    if (inside) {
      this.clear();
      return;
    }
    const slow = this.slow(),
      N = this.peers.size + 1,
      hz = slow ? Math.min(NET_HZ, (RT_BUDGET / (N * N)) * (this.tight || 1)) : NET_HZ,
      gap = 1000 / hz,
      since = now - this.last;
    if (since < (this.urgent && !slow ? 62 : gap) - 4) return;
    this.flush(false, slow, since);
  }
  flush(leaving, slow = this.slow(), since = 1e9) {
    const g = this.g,
      now = performance.now(),
      Q = this.q,
      m = { t: Math.round(now) };
    if (!g.p || (!this.peers.size && !leaving)) return;
    let some = false;
    const s = this.me(),
      L = this.lastP,
      idleT = now - (this.lastFull || 0) > HEARTBEAT * 1000;
    if (
      this.force ||
      idleT ||
      !L ||
      Math.abs(s[0] - L[0]) + Math.abs(s[1] - L[1]) > 1 ||
      s[2] !== L[2] ||
      s[3] !== L[3] ||
      s[5] !== L[5] ||
      s[6] !== L[6] ||
      (Math.abs(s[4] - L[4]) > 14 && since > 240)
    ) {
      m.p = L && L[7] === s[7] && !this.force && !idleT ? s.slice(0, 7) : s;
      this.lastP = s;
      this.lastFull = now;
      some = true;
    }
    const E = [];
    for (const e of g.enemies) {
      if (e.dead || e.puppet || !this.sharing(e)) continue;
      if (e.boss) {
        if (!e.engaged && e.bt && now - e.bt < 450) continue;
        e.bt = now;
        (m.b || (m.b = [])).push([
          e.type,
          Math.round(e.x),
          Math.round(e.y),
          Math.round(e.hp),
          e.max,
          Math.round(e.dir * 100),
          (e.engaged ? 1 : 0) | (e.hidden ? 2 : 0) | (e.phase === 2 ? 4 : 0),
          Math.round((e.under || 0) * 100),
          e.mv || 0,
          e.foe && e.foe !== g.p ? e.foe.id : this.id,
        ]);
        some = true;
        continue;
      }
      const n = e.ns,
        x = Math.round(e.x),
        y = Math.round(e.y),
        h = Math.round(e.hp),
        lim = e.state === "idle" ? 16 : 3;
      if (n && Math.abs(n[0] - x) + Math.abs(n[1] - y) < lim && n[2] === h) {
        if (n[3] && e.state !== "idle") {
          E.push([e.id, x, y, h]);
          e.ns = [x, y, h, 0];
        }
        continue;
      }
      e.ns = [x, y, h, 1];
      E.push([e.id, x, y, h]);
    }
    if (E.length) {
      m.e = E;
      some = true;
    }
    for (const k of ["c", "n", "L", "s", "w", "x", "k", "o"])
      if (Q[k].length) {
        m[k] = Q[k];
        some = true;
      }
    if (Q.H.size) {
      m.H = [...Q.H.values()].map((r) => {
        const a = [
          r[0],
          r[1],
          Math.round(r[2]),
          Math.round(r[3] * 10),
          Math.round(r[4]),
          Math.round(r[5]),
          Math.round(r[6]),
          Math.round(r[7]),
        ];
        while (a.length > 3 && !a[a.length - 1]) a.pop();
        return a;
      });
      some = true;
    }
    if (leaving) {
      m.a = 1;
      some = true;
    } else if (this.back) {
      m.a = 0;
      m.f = 1;
      this.back = false;
      some = true;
    }
    if (this.force && !leaving) {
      if (this.hello !== N0(this)) {
        m.f = 1;
        this.hello = N0(this);
      }
      this.force = false;
    }
    if (!some) {
      this.urgent = false;
      return;
    }
    const viaRelay = this.relay && this.relay.live && this.relay.send(m);
    if (slow || !viaRelay) {
      if (this.ch && this.ch.live && this.ch.send("state", { i: this.id, ...m })) this.stats.rt++;
    }
    this.stats.tx++;
    this.last = now;
    this.clear();
  }
  /* Phone locked or tab hidden: hand enemies over and step out until the player is back. */
  sleep() {
    if (!this.on || !this.g.p) return;
    this.handAll();
    this.flush(true);
    this.asleep = true;
  }
  resume() {
    if (!this.on) return;
    if (this.asleep) {
      this.asleep = false;
      this.dropPuppets();
      this.g.arrive = this.g.time;
      this.back = this.force = true;
      this.lastP = null;
      this.sent.clear();
    }
    for (const c of [this.ch, this.relay])
      if (c && !c.live && !c.dead) {
        clearTimeout(c.rt);
        c.tries = 0;
        if (!c.ws || c.ws.readyState > 1) c.open();
      }
  }
  /* Chat and announcements use Supabase. The relay steps in for anyone Supabase does not reach. */
  tell(e, o) {
    const m = { id: this.id, u: (this.nonce = (this.nonce || 0) + 1), ...o },
      sb = !!(this.ch && this.ch.live && this.ch.send(e, m));
    let rl = false;
    if (this.relay && this.relay.live && (!sb || [...this.peers.values()].some((p) => p.rl && !p.sb)))
      rl = this.relay.send(e === "chat_msg" ? { T: m } : { S: m });
    return sb || rl;
  }
  chat(text) {
    return this.tell("chat_msg", { name: this.g.c.name, text });
  }
  shout(o) {
    if (this.peers.size) this.tell("shout", o);
  }
}
const N0 = (n) => [...n.peers.keys()].sort().join();
/* ---- What other players do on your screen: joining, chat, and their abilities. Visual only, no damage. ---- */
const TB = { tricrescent: 1, trinity: 2, bloom: 4, cyclone: 8, twinmeteor: 16, endless: 32, thousandfold: 64 };
Object.assign(Game.prototype, {
  talBits() {
    let b = 0;
    for (const k in TB) if (this.tal(k)) b |= TB[k];
    return b;
  },
  mateJoined(m) {
    this.say("system", "", `${m.name} joined the shard.`);
    this.toast(`${m.name} is here`, "info");
    this.snd.play("open");
  },
  mateLeft(m) {
    this.say("system", "", `${m.name} left the shard.`);
  },
  mateSays(m, text) {
    this.say("global", m.name, text, { real: true });
    m.say = text;
    m.sayT = 5;
  },
  mateShout(m, p) {
    if (p.k === "loot") {
      const t = cleanText(p.name, 60);
      if (t) this.say("loot", m.name, `has looted [${t}]`, { rar: 4 });
    } else if (p.k === "boss" && BOSSES[p.boss]) {
      const z = BOSSES[p.boss].zone;
      this.say("system", "", `${cleanText(p.who, 90)} brought down ${BOSSES[p.boss].name}.`);
      if (z && ZONES[z]) this.bossCd[z] = Math.max(this.bossCd[z] || 0, this.time + num(p.cd, 0, 900, 120));
    } else if (p.k === "engage" && BOSSES[p.boss])
      this.say("system", "", `${m.name} has engaged ${BOSSES[p.boss].name} in ${ZONES[BOSSES[p.boss].zone].name}!`);
  },
  /* The simulated players make room as soon as a real one arrives. */
  botsLeave() {
    for (const b of this.bots) this.fx.flash(b.x, b.y, 26, 60, "#ffd98a", 0.35);
    this.bots.length = 0;
  },
  boomFx(x, y, r, col, big, fire) {
    this.explode(x, y, r, { vis: true, kind: fire ? "fire" : "shadow" }, col, big);
  },
  meteorFx(x, y, r, big) {
    this.teles.push({
      mine: true,
      shape: "circle",
      x,
      y,
      r,
      t: 0,
      dur: big ? 0.75 : 0.55,
      col: "#ff8a2a",
      fall: true,
      big,
      fire: () => {
        this.fx.shake(big ? 0.3 : 0.12);
        this.sfx(big ? "meteor" : "explode", { x, y }, 0.7);
        this.boomFx(x, y, r, "#ff7a1a", big, true);
      },
    });
  },
  mateCast(m, i, a, tx, ty, bits) {
    const id = CLASSES[m.cls].abilities[i],
      x = m.x,
      y = m.y,
      fx = this.fx,
      on = (k) => !!(bits & TB[k]),
      look = LOOKS[m.cls][0],
      swing = (d, both) => {
        m.atk = 0;
        m.atkD = d;
        m.swing = -m.swing;
        m.both = !!both;
        m.aim = a;
      },
      shoot = (o) => this.shoot({ ...o, vis: true, o: o.o || { x: m.x + Math.cos(o.a) * 16, y: m.y + Math.sin(o.a) * 12, z: 26 } }),
      ult = (col) => {
        this.sfx("ult", m, 0.7);
        fx.ring(x, y, 20, 260, 0.7, col, 22);
        fx.flash(x, y, 28, 240, col, 0.5);
        fx.burst(x, y, 20, 36, col, { sp: 300, up: 240, s: 12, life: 0.9 });
      };
    if (hyp(tx - x, ty - y) > 900) {
      tx = x + Math.cos(a) * 200;
      ty = y + Math.sin(a) * 200;
    }
    const oath = !!(m.fl & PF.oath),
      n3 = (n, sp, f) => {
        for (let k = 0; k < n; k++) f(a + (k - (n - 1) / 2) * sp);
      };
    switch (id) {
      case "twinfang":
        m.combo = ((m.combo || 0) + 1) % 3;
        swing(m.combo ? 0.26 : 0.34, !m.combo);
        this.sfx("swing", m, 0.6);
        fx.slash(
          x,
          y,
          26,
          a,
          m.combo ? 90 : 104,
          m.combo ? 1.12 : 1.6,
          m.combo ? 0.2 : 0.26,
          oath ? "#ff5a5a" : "#9adcff",
          m.swing,
          m.combo ? 1 : 1.5
        );
        break;
      case "crescent":
        swing(0.3, true);
        this.sfx("wave", m, 0.6);
        n3(on("tricrescent") ? 3 : 1, 0.32, (q) =>
          shoot({ a: q, spd: 640, r: 34, life: 0.85, fx: "crescent", pierce: 99, col: oath ? "#ff6a6a" : "#7fd0ff" })
        );
        break;
      case "whirl":
        this.sfx("whirl", m, 0.6);
        break;
      case "leap":
        m.leapD = m.leapT = clamp(hyp(tx - x, ty - y) / 760, 0.26, 0.48);
        m.castT = m.leapD;
        this.sfx("leap", m, 0.6);
        fx.ring(x, y, 10, 60, 0.3, "#ffd9a0", 6);
        this.after(m.leapD, () => {
          this.sfx("slam", { x: tx, y: ty }, 0.7);
          fx.ring(tx, ty, 14, 140, 0.38, "#ffcf8a", 20);
          fx.flash(tx, ty, 8, 120, "#ffb45a", 0.2);
          fx.decal("crack", tx, ty, 98, "#ffb45a", 6);
          fx.smoke(tx, ty, 2, 10, "#a89a84", { s: 24, a: 0.5, sp: 170, r: 20 });
          if (hyp(tx - this.p.x, ty - this.p.y) < 500) fx.shake(0.2);
        });
        break;
      case "oath":
        this.sfx("oath", m, 0.6);
        m.castT = 0.35;
        fx.ring(x, y, 12, 130, 0.5, "#ff3a4a", 12);
        fx.burst(x, y, 22, 22, "#ff3a4a", { sp: 150, up: 200, s: 10 });
        break;
      case "tempest":
        m.castT = 0.4;
        ult("#8fb4ff");
        break;
      case "bolt":
        swing(0.24);
        this.sfx("bolt", m, 0.5);
        shoot({ a, spd: 680, r: 9, life: 0.95, fx: "bolt", col: "#ff9a3a" });
        break;
      case "fireball":
        swing(0.34);
        this.sfx("fireball", m, 0.6);
        n3(on("trinity") ? 3 : 1, 0.26, (q) =>
          shoot({ a: q, spd: 540, r: 15, life: 1.15, fx: "fireball", kind: "fire", col: "#ff7a1a", boom: { r: 88, kind: "fire" } })
        );
        break;
      case "ring":
        m.castT = 0.3;
        this.sfx("ring", m, 0.6);
        fx.ring(x, y, 20, 190, 0.42, "#ff8a2a", 26);
        fx.ring(x, y, 10, 163, 0.5, "#ffe08a", 9);
        fx.flash(x, y, 20, 190, "#ff8a2a", 0.36);
        break;
      case "meteor":
        m.castT = 0.35;
        this.meteorFx(tx, ty, 130, true);
        if (on("twinmeteor")) this.after(0.5, () => this.meteorFx(tx + 30, ty - 20, 130, true));
        break;
      case "ward":
        m.castT = 0.35;
        this.sfx("ward", m, 0.6);
        fx.ring(x, y, 10, 95, 0.45, "#ffc46a", 14);
        break;
      case "cataclysm":
        m.castT = 0.8;
        ult("#ff5a1a");
        for (let k = 0; k < 16; k++)
          this.after(0.3 + k * 0.3, () => {
            const q = R() * TAU,
              r = Math.sqrt(R()) * 250;
            this.meteorFx(tx + Math.cos(q) * r, ty + Math.sin(q) * r, 95, false);
          });
        break;
      case "knives":
        swing(0.2);
        this.sfx("knives", m, 0.5);
        for (const s of [-1, 1]) shoot({ a: a + s * 0.045, spd: 860, r: 9, life: 0.52, fx: "knife", col: "#c8a8ff", off: s * 6 });
        break;
      case "fan":
        swing(0.3, true);
        this.sfx("knives", m, 0.6);
        if (on("bloom"))
          for (let k = 0; k < 16; k++)
            shoot({ a: a + (k / 16) * TAU, spd: 720, r: 10, life: 0.56, fx: "vknife", pierce: 2, col: "#8aff7a" });
        else n3(7, 0.17, (q) => shoot({ a: q, spd: 720, r: 10, life: 0.56, fx: "vknife", pierce: 2, col: "#8aff7a" }));
        break;
      case "step":
        this.sfx("blink", m, 0.6);
        fx.smoke(x, y, 16, 10, "#5a3f9c", { s: 20, a: 0.7 });
        fx.smoke(tx, ty, 16, 8, "#5a3f9c", { s: 18, a: 0.6 });
        swing(0.24, true);
        fx.slash(tx, ty, 26, a, 88, 1.3, 0.22, "#c08aff", 1, 1.3);
        break;
      case "snare":
        swing(0.3);
        this.sfx("knives", m, 0.5);
        this.zones.push({
          vis: true,
          x: tx,
          y: ty,
          r: 92,
          t: 0,
          dur: 1.6,
          every: 9,
          next: 9,
          c: 0,
          kind: "snare",
          arm: 0.35,
          sx: x,
          sy: y,
        });
        this.after(1.6, () => this.boomFx(tx, ty, 120, "#8a6cff", true));
        break;
      case "vanish":
        this.sfx("vanish", m, 0.6);
        fx.smoke(x, y, 14, 20, "#4a4470", { s: 26, a: 0.8, sp: 130, life: 0.8 });
        break;
      case "thousand":
        ult("#b06aff");
        for (let k = 0; k < (on("thousandfold") ? 20 : 12); k++)
          this.after(0.12 + k * 0.115, () => {
            const L = this.enemies.filter((e) => this.alive(e) && !e.hidden && hyp(e.x - x, e.y - y) < 440);
            if (!L.length) return;
            const e = pick(L),
              q = R() * TAU;
            fx.slash(e.x, e.y, 24, q, 74, 1.5, 0.18, "#e0c0ff", chance(0.5) ? 1 : -1, 1.3);
            fx.beam(
              e.x - Math.cos(q) * 70,
              e.y - Math.sin(q) * 70,
              26,
              e.x + Math.cos(q) * 70,
              e.y + Math.sin(q) * 70,
              26,
              "#c08aff",
              0.2,
              4
            );
          });
        break;
      default:
        void look;
    }
  },
  /* Jump next to another player. */
  joinMate(id) {
    const m = this.net.peers.get(id),
      p = this.p;
    if (!m || !p) return;
    const no = (t) => {
      this.toast(t, "warn");
      this.snd.play("deny");
    };
    if (p.state === "dead") return no("You can't travel right now");
    if (this.combat > 0) return no("You can't travel while in combat");
    if (m.zone === "rift") return no(`${m.name} is inside a rift`);
    if (!m.pos || m.away) return no(`${m.name} can't be reached right now`);
    if (this.rift) this.leaveRift(true);
    const w = this.world;
    let x = m.x,
      y = m.y;
    for (let k = 0; k < 24; k++) {
      const a = R() * TAU,
        r = 50 + k * 5,
        tx = m.x + Math.cos(a) * r,
        ty = m.y + Math.sin(a) * r;
      if (w.solid(tx, ty) > 20 && !(w.collidersAt(tx, ty) || []).some((c) => hyp(c.x - tx, c.y - ty) < c.r + 16)) {
        x = tx;
        y = ty;
        break;
      }
    }
    this.fx.flash(p.x, p.y, 26, 160, "#ffd98a", 0.4);
    p.x = p.px = x;
    p.y = p.py = y;
    p.vx = p.vy = 0;
    p.inv = Math.max(p.inv, 1.5);
    for (const q of p.cape) {
      q.x = x;
      q.y = y;
    }
    this.arrive = this.time;
    this.view.snap();
    this.sig.modal.set(null);
    this.snd.play("portal");
    this.net.force = true;
    this.after(0.05, () => {
      this.fx.ring(p.x, p.y, 10, 130, 0.6, "#ffd98a", 14);
      this.fx.flash(p.x, p.y, 26, 170, "#ffd98a", 0.5);
    });
  },
});

/* ============================ 11. RENDERER =================================
   Order per frame: parallax void, ground, ground effects, cast shadows, y-sorted
   scene, light map (multiply), emissive pass (additive), bloom, fog and weather,
   motion blur, then combat text. Blur, bloom and glow are all built from scaled
   drawImage and blend modes; canvas `filter` is never touched.
   ========================================================================== */
const DAYKEYS = [
  [0, 0.3, 0.35, 0.62],
  [0.2, 0.33, 0.36, 0.61],
  [0.27, 0.8, 0.6, 0.58],
  [0.34, 0.96, 0.89, 0.82],
  [0.5, 1, 0.985, 0.94],
  [0.65, 0.99, 0.91, 0.79],
  [0.735, 0.9, 0.61, 0.53],
  [0.79, 0.56, 0.43, 0.6],
  [0.87, 0.34, 0.37, 0.64],
  [1, 0.3, 0.35, 0.62],
];
function dayColor(t) {
  for (let i = 1; i < DAYKEYS.length; i++)
    if (t <= DAYKEYS[i][0]) {
      const a = DAYKEYS[i - 1],
        b = DAYKEYS[i],
        u = (t - a[0]) / (b[0] - a[0]);
      return [lerp(a[1], b[1], u), lerp(a[2], b[2], u), lerp(a[3], b[3], u)];
    }
  return DAYKEYS[0].slice(1);
}
const TXT = {
  hit: ["#fff6e2", "#2a1a14", 17],
  crit: ["#ffd84a", "#7a1408", 27],
  tick: ["#ffb45a", "#2a1408", 13],
  poison: ["#9df06a", "#12280c", 13],
  hurt: ["#ff6a5a", "#2c0808", 19],
  heal: ["#7df09a", "#0c2a14", 16],
  gold: ["#ffd766", "#3a2408", 14],
  xp: ["#d9a8ff", "#241038", 14],
  info: ["#cfe4ff", "#101828", 14],
};
const FONT_UI = '"Alegreya Sans", "Gill Sans", "Trebuchet MS", sans-serif',
  FONT_HEAD = '"Grenze Gotisch", "Palatino Linotype", Palatino, Georgia, serif';

class View {
  constructor(g) {
    this.g = g;
    this.cx = 0;
    this.cy = 0;
    this.zoom = 1;
    this.dpr = 1;
    this.w = 1;
    this.h = 1;
    this.k = 1;
    this.auto = 1;
    this.radius = 700;
    this.frames = 0;
    this.fps = 60;
    this.ms = 0;
    this.hz = 60;
    this.hzMax = 60;
    this.nextAt = 0;
    this.lastRaf = 0;
    this.last = 0;
    this.list = [];
    this.vx = 0;
    this.vy = 0;
    this.amb = [1, 1, 1];
    this.ghosts = [];
    this.gpool = [];
    this.W = { hub: 1 };
    this.fogT = 0;
    this.hidden = false;
    this.title = null;
    this.time = 0;
  }
  mount(cv) {
    this.cv = cv;
    this.ctx = cv.getContext("2d", { alpha: false });
    this.lm = mkCanvas(8, 8);
    this.lg = this.lm.getContext("2d");
    this.bb = mkCanvas(8, 8);
    this.bg = this.bb.getContext("2d");
    this.pc = mkCanvas(8, 8);
    this.pg = this.pc.getContext("2d");
    this.po = mkCanvas(8, 8);
    this.pog = this.po.getContext("2d");
    this.applyQuality();
    this.resize();
    this.onRes = () => {
      this.stale = true;
    };
    window.addEventListener("resize", this.onRes);
    window.addEventListener("orientationchange", this.onRes);
    if (typeof ResizeObserver !== "undefined") {
      this.ro = new ResizeObserver(this.onRes);
      this.ro.observe(cv.parentElement || cv);
    }
    this.onVis = () => this.visibility();
    document.addEventListener("visibilitychange", this.onVis);
    window.addEventListener(
      "pagehide",
      (this.onHide = () => {
        if (this.g.c) this.g.persist();
        this.g.net.sleep();
        this.g.saves.flush();
      })
    );
    this.loop = (t) => this.frame(t);
    this.raf = requestAnimationFrame(this.loop);
  }
  unmount() {
    cancelAnimationFrame(this.raf);
    window.removeEventListener("resize", this.onRes);
    window.removeEventListener("orientationchange", this.onRes);
    if (this.ro) this.ro.disconnect();
    document.removeEventListener("visibilitychange", this.onVis);
    window.removeEventListener("pagehide", this.onHide);
  }
  visibility() {
    const g = this.g;
    if (document.hidden) {
      if (g.c) g.persist();
      g.saves.flush();
      g.snd.pause(true);
      g.input.release();
      g.net.sleep();
    } else {
      g.snd.pause(false);
      this.last = 0;
      this.nextAt = 0;
      g.net.resume();
      g.saves.resume();
    }
  }
  applyQuality() {
    const g = this.g,
      q = (this.Q = QUALITY[g.set.quality]);
    this.auto = 1;
    this.stale = true;
    g.fx.density = q.dens;
    g.fx.max = q.parts;
    if (g.fx.parts.length > q.parts) g.fx.parts.length = q.parts;
    for (const w of [g.world, g.reach])
      if (w && w.res !== q.res) {
        w.res = q.res;
        w.ground.clear();
      }
  }
  resize() {
    this.stale = false;
    if (!this.cv) return;
    const el = this.cv.parentElement || this.cv,
      w = Math.max(1, el.clientWidth),
      h = Math.max(1, el.clientHeight),
      q = this.Q;
    this.w = w;
    this.h = h;
    this.dpr = Math.min(q.dpr, window.devicePixelRatio || 1) * this.auto;
    const W = Math.max(2, Math.round(w * this.dpr)),
      H = Math.max(2, Math.round(h * this.dpr));
    this.zoom = clamp(Math.min(w / 640, h / 590), 0.78, 1.5) * (this.g.set.zoom / 100);
    this.radius = Math.max(w / 2, h / 2 / TILT) / this.zoom + 60;
    if (this.cv.width !== W || this.cv.height !== H) {
      this.cv.width = W;
      this.cv.height = H;
    }
    const ls = this.g.set.quality === "ultra" ? 5 : 7;
    this.lm.width = Math.max(2, Math.ceil(w / ls));
    this.lm.height = Math.max(2, Math.ceil(h / ls));
    this.k = this.zoom * this.dpr;
    const want = clamp(Math.ceil(this.k * 1.04 * 2) / 2, 1, q.art);
    if (want !== Art.scale) {
      Art.scale = want;
      Art.clear();
      this.ghosts.length = 0;
    }
    this.pS = Math.min(3, Math.max(1, this.k));
    this.pc.width = this.pc.height = this.po.width = this.po.height = Math.ceil(160 * this.pS);
    this.title = null;
    this.vig = null;
  }
  snap() {
    const p = this.g.p;
    if (!p) return;
    this.cx = p.x;
    this.cy = p.y - 14;
    this.pcx = this.cx;
    this.pcy = this.cy;
    this.vx = this.vy = 0;
    this.ghosts.length = 0;
  }
  toWorld(sx, sy) {
    return { x: this.cx + (sx - this.w / 2) / this.zoom, y: this.cy + (sy - this.h / 2) / (this.zoom * TILT) };
  }
  toScreen(x, y, z = 0) {
    return { x: this.w / 2 + (x - this.cx) * this.zoom, y: this.h / 2 + ((y - this.cy) * TILT - z) * this.zoom };
  }

  onScreen(o, m = 30) {
    const s = this.toScreen(o.x, o.y, 20);
    return s.x > -m && s.y > -m && s.x < this.w + m && s.y < this.h + m;
  }

  /* ---- frame pacing: render rate is capped here, simulation always steps at 60 Hz ---- */
  frame(now) {
    this.raf = requestAnimationFrame(this.loop);
    const g = this.g,
      gap = now - this.lastRaf;
    this.lastRaf = now;
    if (gap > 3 && gap < 70) {
      this.hz = lerp(this.hz, 1000 / gap, 0.06);
      this.hzMax = Math.max(this.hzMax * 0.99995, this.hz);
    }
    const cap = g.set.fps;
    if (cap) {
      const iv = 1000 / cap,
        tol = Math.min(2.6, iv * 0.22);
      if (now < this.nextAt - tol) return;
      this.nextAt = now - this.nextAt > iv ? now + iv : this.nextAt + iv;
    }
    const dt = this.last ? clamp((now - this.last) / 1000, 0.0005, 0.1) : 1 / 60;
    this.last = now;
    const t0 = performance.now();
    this.time += dt;
    /* Resizing wipes the canvas, so it only ever happens right before a draw. */
    this.autoScale(dt);
    if (this.stale) this.resize();
    try {
      if (g.sig.screen.v === "title") {
        this.drawTitle(dt);
        g.net.wake();
      } else if (g.p && g.world) {
        this.game(dt);
        g.net.frame(now);
      }
    } catch (e) {
      if (!this.err) {
        this.err = true;
        console.error("frame error", e);
      }
    }
    const cost = performance.now() - t0;
    this.ms = lerp(this.ms, cost, 0.08);
    this.fps = lerp(this.fps, 1 / dt, 0.07);
    this.frames++;
    g.hudT -= dt;
    if (g.hudT <= 0) {
      g.hudT = 0.05;
      for (const f of g.hud) f();
    }
  }
  /* Drops internal resolution a little when the device cannot hold the chosen rate (heat, low power). */
  autoScale(dt) {
    const g = this.g;
    if (!g.set.autoScale || g.sig.screen.v !== "game" || g.sig.load.v !== null) {
      this.asT = 0;
      return;
    }
    this.asT = (this.asT || 0) + dt;
    const goal = Math.min(g.set.fps || 240, this.hzMax),
      r = this.fps / goal;
    if (this.asT < 3) return;
    if (r < 0.8 && this.auto > 0.62 && !(this.asHold > this.time)) {
      this.asT = 0;
      if (this.asFps && this.fps < this.asFps * 1.06) {
        this.asBad = (this.asBad || 0) + 1;
      } else this.asBad = 0;
      if (this.asBad >= 2) {
        this.auto = 1;
        this.asHold = this.time + 90;
        this.asBad = 0;
        this.asFps = 0;
        this.stale = true;
        return;
      }
      this.asFps = this.fps;
      this.auto = Math.max(0.6, this.auto - 0.12);
      this.stale = true;
    } else if (r > 0.95 && this.auto < 1 && this.asT > 14) {
      this.asT = 0;
      this.auto = Math.min(1, this.auto + 0.08);
      this.asFps = 0;
      this.stale = true;
    }
  }
  game(dt) {
    const g = this.g;
    if (g.sig.load.v !== null) {
      this.loading();
      return;
    }
    const pause = g.sig.modal.v && g.set.pauseMenus && !g.rift && !g.net.peers.size;
    if (g.net.mp) g.slow = 0;
    if (!pause) {
      if (g.hitStop > 0) g.hitStop -= dt;
      else {
        let s = dt;
        if (g.slow > 0) {
          g.slow -= dt;
          s *= g.slowK;
        }
        g.acc = Math.min(g.acc + s, STEP * 6);
        let n = 0;
        while (g.acc >= STEP && n < 6) {
          g.step(STEP);
          g.acc -= STEP;
          n++;
          if (!g.p) return;
        }
        g.fx.update(s);
        for (const v of this.ghosts) v.t += s;
        this.ghosts = this.ghosts.filter((v) => {
          if (v.t < v.dur) return true;
          this.gpool.push(v.c);
          return false;
        });
        for (const h of g.chests) h.t += s;
        this.ambient(s);
      }
    }
    if (!g.p) return;
    this.render(clamp(g.acc / STEP, 0, 1), dt);
    if (this.frames % 900 === 0 && Art.cache.size > 1100) for (const k of [...Art.cache.keys()]) if (/^[LB]/.test(k)) Art.cache.delete(k);
  }
  /* First frames of a zone: paint what is on screen before showing it. */
  loading() {
    const g = this.g,
      w = g.world,
      L = this.need(0);
    const t0 = performance.now();
    let done = 0;
    for (const [x, y] of L) if (w.hasGround(x, y)) done++;
    for (const [x, y] of L) {
      if (performance.now() - t0 > 26) break;
      if (!w.hasGround(x, y)) {
        w.groundFor(x, y);
        done++;
      }
    }
    if (done >= L.length && w.kind === "reach" && !w.mapStep(70)) {
      g.sig.load.set(0.97);
    } else if (done >= L.length) {
      g.sig.load.set(null);
      this.last = 0;
      g.arrive = g.time;
    } else g.sig.load.set(Math.max(0.03, done / L.length));
    this.ctx.setTransform(1, 0, 0, 1, 0, 0);
    this.ctx.fillStyle = "#0b0810";
    this.ctx.fillRect(0, 0, this.cv.width, this.cv.height);
  }
  need(m) {
    const hw = this.w / 2 / this.zoom + m,
      hh = this.h / 2 / this.zoom / TILT + m,
      x0 = Math.floor((this.cx - hw) / CHUNK),
      x1 = Math.floor((this.cx + hw) / CHUNK),
      y0 = Math.floor((this.cy - hh) / CHUNK),
      y1 = Math.floor((this.cy + hh) / CHUNK),
      L = [];
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) L.push([x, y]);
    return L.sort(
      (a, b) =>
        hyp(a[0] + 0.5 - this.cx / CHUNK, a[1] + 0.5 - this.cy / CHUNK) - hyp(b[0] + 0.5 - this.cx / CHUNK, b[1] + 0.5 - this.cy / CHUNK)
    );
  }
  /* Snapshot of the player's current pose for dash trails. */
  ghost(p, x = p.x, y = p.y) {
    const b = this.g.set.blur / 100;
    if (b <= 0.01) return;
    if (this.ghosts.length > 11) {
      const o = this.ghosts.shift();
      this.gpool.push(o.c);
    }
    const c = this.gpool.pop() || mkCanvas(8, 8);
    if (c.width !== this.pc.width) c.width = c.height = this.pc.width;
    const q = c.getContext("2d");
    q.setTransform(1, 0, 0, 1, 0, 0);
    q.globalCompositeOperation = "copy";
    q.drawImage(this.pc, 0, 0);
    q.globalCompositeOperation = "source-atop";
    q.globalAlpha = 0.55;
    q.fillStyle = LOOKS[this.g.c.cls][0].glow;
    q.fillRect(0, 0, c.width, c.height);
    q.globalAlpha = 1;
    this.ghosts.push({ c, x, y, z: p.z, t: 0, dur: 0.16 + b * 0.26, f: p.face });
  }

  /* Fireflies, embers, dust, leaves: by zone, around the camera. */
  ambient(dt) {
    const g = this.g,
      F = g.fx,
      W = this.W,
      hw = this.w / 2 / this.zoom,
      hh = this.h / 2 / this.zoom / TILT;
    if (this.Q.dens < 0.3) return;
    const spawn = (rate, f) => {
      let n = rate * dt * Math.min(1.4, hw / 420);
      while (n > 0) {
        if (R() < n) f(this.cx + rnd(-hw, hw), this.cy + rnd(-hh, hh));
        n -= 1;
      }
    };
    const night = 1 - clamp((this.amb[0] - 0.4) / 0.5, 0, 1);
    if (W.woods + W.hub > 0.4) {
      spawn(3 + night * 9, (x, y) =>
        F.add(x, y, rnd(10, 60), rnd(-9, 9), rnd(-9, 9), rnd(-4, 7), rnd(2, 4), 5, 5, Art.spark(chance(0.7) ? "#b8ff8a" : "#7ff5dc"), {
          sw: 30,
          a: 0.75,
        })
      );
      if (W.woods > 0.5)
        spawn(1.6, (x, y) =>
          F.add(x, y - 40, rnd(90, 150), rnd(12, 34), rnd(4, 14), -26, rnd(2.6, 4), 5, 5, leafSpr(), { solid: true, sw: 46, a: 0.8 })
        );
    }
    if (W.ash > 0.4) {
      spawn(26, (x, y) =>
        F.add(
          x,
          y,
          rnd(0, 30),
          rnd(-6, 24),
          rnd(-8, 8),
          rnd(26, 64),
          rnd(1.4, 3),
          rnd(3, 7),
          0,
          Art.spark(chance(0.6) ? "#ff8a2a" : "#ffc04a"),
          { sw: 40 }
        )
      );
      if (this.Q.weather)
        spawn(14 * this.Q.weather, (x, y) =>
          F.add(x, y, rnd(120, 220), rnd(8, 26), rnd(4, 12), -44, 3.4, rnd(2.4, 4.4), 3, ashSpr(), { solid: true, sw: 24, a: 0.55 })
        );
    }
    if (W.cavern > 0.4 || W.rift)
      spawn(16, (x, y) =>
        F.add(
          x,
          y,
          rnd(4, 90),
          rnd(-5, 5),
          rnd(-5, 5),
          rnd(2, 16),
          rnd(1.6, 3.4),
          4.6,
          0,
          Art.spark(W.rift ? "#e07bff" : pick(["#7fe8ff", "#c48aff", "#ff9ae0"])),
          { sw: 10, a: 0.9 }
        )
      );
  }

  /* ===================================================== main draw ===================================================== */
  render(al, dt) {
    const g = this.g,
      c = this.ctx,
      w = g.world,
      p = g.p,
      F = g.fx,
      Q = this.Q,
      CW = this.cv.width,
      CH = this.cv.height,
      low = g.set.quality === "low";
    const ix = (o) => lerp(o.px, o.x, al),
      iy = (o) => lerp(o.py, o.y, al);
    const px = (p.rx = ix(p)),
      py = (p.ry = iy(p));
    p.rz = lerp(p.pz, p.z, al);
    /* camera */
    let lx = 0,
      ly = 0;
    if (!g.touch && p.state !== "dead") {
      lx = clamp((g.input.mx - this.w / 2) / this.w, -0.5, 0.5) * 84;
      ly = clamp((g.input.my - this.h / 2) / this.h, -0.5, 0.5) * 84;
    } else {
      lx = p.vx * 0.13;
      ly = p.vy * 0.13;
    }
    const ocx = this.cx,
      ocy = this.cy,
      tx = px + lx,
      ty = py - 16 + ly;
    this.cx = damp(this.cx, tx, 7.5, dt);
    this.cy = damp(this.cy, ty, 7.5, dt);
    this.vx = lerp(this.vx, (this.cx - ocx) / dt, 0.5);
    this.vy = lerp(this.vy, (this.cy - ocy) / dt, 0.5);
    const s2 = F.trauma * F.trauma * 15,
      st = this.time * 34,
      shx = (vnoise(st, 0, 3) - 0.5) * 2 * s2 + F.kick.x,
      shy = (vnoise(0, st, 5) - 0.5) * 2 * s2 + F.kick.y;
    const k = this.k,
      ox = Math.round(CW / 2 - (this.cx + shx) * k),
      oy = Math.round(CH / 2 - (this.cy * TILT + shy) * k);
    this.ox = ox;
    this.oy = oy;
    const base = () => c.setTransform(k, 0, 0, k, ox, oy),
      hw = this.w / 2 / this.zoom,
      hh = this.h / 2 / this.zoom / TILT,
      X0 = this.cx - hw,
      X1 = this.cx + hw,
      Y0 = this.cy - hh,
      Y1 = this.cy + hh,
      vis = (x, y, m = 40, up = 0) => x > X0 - m && x < X1 + m && y > Y0 - m && y < Y1 + m + up;
    this.vis = vis;
    w.biome(this.cx, this.cy, this.Wn || (this.Wn = {}));
    for (const b in this.Wn) this.W[b] = damp(this.W[b] || 0, this.Wn[b], 3, dt);
    const W = this.W;
    /* ---- ground ---- */
    c.globalAlpha = 1;
    c.globalCompositeOperation = "source-over";
    c.imageSmoothingEnabled = true;
    const L = this.need(20),
      tiles = [];
    w.cap = L.length + 18;
    let hole = false,
      budget = 1;
    const t0 = performance.now();
    for (const [x, y] of L) {
      let im = w.hasGround(x, y) ? w.groundFor(x, y) : undefined;
      if (im === undefined && budget > 0) {
        budget--;
        im = w.groundFor(x, y);
      }
      if (im === undefined || im === null || im.width === undefined) hole = true;
      tiles.push([x, y, im]);
      if (im === null) hole = true;
    }
    if (w.kind === "rift") hole = true;
    else if (!hole)
      hole =
        w.feats.some((f) => f.kind === "chasm" && f.cx + f.rad > X0 && f.cx - f.rad < X1 && f.cy + f.rad > Y0 - 120 && f.cy - f.rad < Y1) ||
        hyp(this.cx, this.cy) + this.radius > WORLD_R - 300;
    c.setTransform(1, 0, 0, 1, 0, 0);
    if (hole) this.voidSky(c, CW, CH);
    for (const [x, y, im] of tiles) {
      if (!im) continue;
      const a = Math.round(x * CHUNK * k + ox),
        b = Math.round(y * CHUNK * TILT * k + oy),
        a2 = Math.round((x + 1) * CHUNK * k + ox),
        b2 = Math.round((y + 1) * CHUNK * TILT * k + oy);
      c.drawImage(im, a, b, a2 - a, b2 - b);
    }
    if (budget > 0 && performance.now() - t0 < 4 && this.frames % 3 === 0) {
      const N = this.need(300).find(([x, y]) => !w.hasGround(x, y));
      if (N) w.groundFor(N[0], N[1]);
      else if (w.kind === "reach") w.mapStep(6);
    }
    base();
    const gx = (x, y, z = 0) => y * TILT - z;
    /* ---- decals and zones on the ground ---- */
    for (const d of F.decals) {
      if (!vis(d.x, d.y, d.r)) continue;
      const a = clamp((d.dur - d.t) / 2, 0, 1);
      c.save();
      c.translate(d.x, d.y * TILT);
      c.scale(1, TILT);
      c.rotate(d.a);
      if (d.kind === "scorch") {
        c.globalAlpha = 0.6 * a;
        c.drawImage(Art.puff("#0a0508"), -d.r * 1.25, -d.r * 1.25, d.r * 2.5, d.r * 2.5);
      } else {
        c.globalAlpha = 0.85 * a;
        const s = crackSpr();
        c.drawImage(s, -d.r, -d.r, d.r * 2, d.r * 2);
      }
      c.restore();
    }
    c.globalAlpha = 1;
    for (const z of g.zones) {
      if ((z.kind === "lava" || z.kind === "fire" || z.foe) && vis(z.x, z.y, z.r)) {
        const a = Math.min(1, z.t * 5, (z.dur - z.t) * 2),
          kind = z.kind;
        c.globalAlpha = 0.62 * a;
        c.drawImage(
          Art.puff(kind === "poison" ? "#2f6a1c" : kind === "crystal" ? "#5a2f9c" : "#a02c08"),
          z.x - z.r * 1.4,
          z.y * TILT - z.r * 1.4 * TILT,
          z.r * 2.8,
          z.r * 2.8 * TILT
        );
      }
    }
    c.globalAlpha = 1;
    for (const t of g.teles) if (vis(t.x, t.y, (t.r || t.len || 0) + 40)) this.teleShape(c, t, false);
    /* ---- collect the scene ---- */
    const D = this.list;
    D.length = 0;
    const add = (t, y, o) => D.push({ t, y, o }),
      C0 = Math.floor((X0 - 130) / CHUNK),
      C1 = Math.floor((X1 + 130) / CHUNK),
      R0 = Math.floor((Y0 - 40) / CHUNK),
      R1 = Math.floor((Y1 + 330) / CHUNK),
      props = [];
    for (let j = R0; j <= R1; j++)
      for (let i = C0; i <= C1; i++) {
        const ch = w.chunk(i, j);
        for (const o of ch.props)
          if (vis(o.x, o.y, 130, 330)) {
            props.push(o);
            add(0, o.y, o);
          }
        for (const n of ch.nodes) if (vis(n.x, n.y, 50, 60) && n.ready <= g.time) add(1, n.y, n);
      }
    for (const n of w.npcs)
      if (!n.obj || n.kx) {
        const x = n.kx || n.x,
          y = n.ky || n.y;
        if (vis(x, y, 60, 80)) add(2, y, n);
      }
    for (const b of g.bots) {
      b.rx = ix(b);
      b.ry = iy(b);
      if (vis(b.rx, b.ry, 70, 90)) add(3, b.ry, b);
    }
    for (const m of g.net.mates) {
      m.rx = ix(m);
      m.ry = iy(m);
      m.rz = lerp(m.pz, m.z, al);
      if (vis(m.rx, m.ry, 90, 120)) add(12, m.ry, m);
    }
    for (const e of g.enemies) {
      e.rx = ix(e);
      e.ry = iy(e);
      e.rz = lerp(e.pz, e.z, al);
      if (e.boss) {
        if (e.segs) {
          for (let i = e.segs.length - 1; i >= 0; i--) {
            const s = e.segs[i];
            s.rx = ix(s);
            s.ry = iy(s);
            s.rz = lerp(s.pz, s.z, al);
            if (vis(s.rx, s.ry, 80, 80)) add(5, s.ry - 0.5, { e, s, i });
          }
        }
        add(6, e.ry, e);
      } else if (vis(e.rx, e.ry, 110, 150)) add(4, e.ry, e);
    }
    for (const o of g.items) if (vis(o.x, o.y, 40, 60)) add(7, o.y, o);
    for (const h of g.chests) add(8, h.y, h);
    for (const z of g.zones) if (z.kind === "echo" || z.kind === "phantom") add(9, z.y, z);
    add(10, py, p);
    if (w.kind === "rift" && w.gate) add(11, w.gatePos.y, w.gatePos);
    D.sort((a, b) => a.y - b.y);
    /* ---- shadows ---- */
    const dayT = clamp((g.day - 0.25) / 0.5, 0, 1),
      sun = g.day > 0.25 && g.day < 0.75,
      inside = (W.cavern || 0) + (W.rift || 0),
      sx = sun ? lerp(-1.25, 1.25, dayT) : 0.75,
      sy = sun ? 0.22 + Math.abs(dayT - 0.5) * 0.36 : 0.36,
      sa = (sun ? 0.16 + Math.sin(dayT * Math.PI) * 0.2 : 0.17) * (1 - inside * 0.55),
      blob = Art.shadow();
    for (const o of props) {
      if (o.sh) {
        c.globalAlpha = 0.75;
        const r = o.sh * o.s;
        c.drawImage(blob, o.x - r, o.y * TILT - r * 0.42, r * 2, r * 0.84);
      }
      if (Q.shadow && (o.tall || o.b)) {
        const a = o.b ? Bld(o.b) : propArt(o.t, o.v),
          sil = silhouette((o.b || o.t) + (o.v || 0), [[a.base, 0, 0], ...(a.tops || []).map((v) => [v.s, v.x, v.y])]),
          f = o.flip ? -1 : 1;
        c.globalAlpha = sa;
        c.setTransform(k * o.s * f, 0, -sx * k * o.s, -sy * k * o.s, o.x * k + ox, o.y * TILT * k + oy);
        c.drawImage(sil.c, -sil.ax, -sil.ay, sil.w, sil.h);
        base();
      }
    }
    c.globalAlpha = 0.8;
    const sh = (x, y, r, z = 0) => {
      const q = r * clamp(1 - z / 260, 0.4, 1);
      c.drawImage(blob, x - q, y * TILT - q * 0.42, q * 2, q * 0.84);
    };
    for (const d of D) {
      const o = d.o;
      if (d.t === 4 && !o.dead) sh(o.rx, o.ry, o.r * 1.5, o.rz);
      else if (d.t === 5) {
        if (o.s.rz > -20) sh(o.s.rx, o.s.ry + 6, o.s.r * 1.5, o.s.rz);
      } else if (d.t === 6 && !o.hidden) sh(o.rx, o.ry, o.segs ? 58 : 82);
      else if (d.t === 3 && o.state !== "dead") sh(o.rx, o.ry, 19);
      else if (d.t === 12 && o.state !== "dead") sh(o.rx, o.ry, 20, o.rz);
      else if (d.t === 2) sh(o.kx || o.x, o.ky || o.y, 19);
      else if (d.t === 7) sh(o.x, o.y, 11, o.z);
    }
    if (p.state !== "dead") sh(px, py, 20, p.rz);
    c.globalAlpha = 1;
    /* rune circles under elites, target ring, portal and shrine */
    for (const e of g.enemies)
      if (e.elite && !e.dead && vis(e.rx, e.ry, 60))
        this.flat(c, Art.rune(e.rare ? "#ffcf5a" : "#ff5a4a", 1), e.rx, e.ry, e.r * 2.5, this.time * 0.6, 0.62);
    const tg = g.target();
    if (tg && !tg.segs) {
      const r = tg.r * 1.5 + 6;
      c.save();
      c.translate(tg.rx, tg.ry * TILT);
      c.scale(1, TILT);
      c.rotate(this.time * 1.4);
      c.strokeStyle = "#ffdf8a";
      c.lineWidth = 2.4;
      c.globalAlpha = 0.9;
      for (let i = 0; i < 4; i++) {
        c.beginPath();
        c.arc(0, 0, r, (i * Math.PI) / 2, (i * Math.PI) / 2 + 0.85);
        c.stroke();
      }
      c.restore();
    }
    this.foes = g.enemies.filter(
      (e) => !e.dead && (e.state === "chase" || e.state === "wind" || e.engaged) && d2(e.x, e.y, px, py) < 360 * 360
    );
    /* ---- y-sorted scene ---- */
    for (const v of this.ghosts) this.drawGhost(c, v);
    for (const d of D) {
      const o = d.o;
      switch (d.t) {
        case 0:
          this.prop(c, o, px, py, base);
          break;
        case 1: {
          const a = nodeArt(o.kind);
          c.drawImage(a.c, o.x - a.ax, o.y * TILT - a.ay, a.w, a.h);
          break;
        }
        case 2:
          this.human(c, "npc", o.look, o.kx || o.x, o.ky || o.y, { t: this.time, face: (o.kx || o.x) > px ? -1 : 1 });
          break;
        case 3:
          this.human(c, o.cls, o.look, o.rx, o.ry, {
            t: this.time + o.wait,
            face: o.face,
            back: o.back,
            mv: o.mv,
            ph: o.ph,
            atk: o.atk,
            dead: o.state === "dead",
          });
          break;
        case 4:
          this.enemy(c, o, base);
          break;
        case 5:
          this.wyrmSeg(c, o, base);
          break;
        case 6:
          this.bossHead(c, o, base);
          break;
        case 7:
          this.loot(c, o);
          break;
        case 8:
          this.chest(c, o);
          break;
        case 9:
          if (o.kind === "echo") {
            c.globalAlpha = 0.5 * clamp((o.dur - o.t) * 2, 0, 1);
            this.human(c, g.c.cls, 0, o.x, o.y, { t: this.time, face: o.face, keep: true });
            c.globalAlpha = 1;
          } else {
            c.globalAlpha = 0.55;
            this.human(c, g.c.cls, 0, o.x, o.y, { t: 0, face: 1, keep: true });
            c.globalAlpha = 1;
          }
          break;
        case 10:
          this.player(c, p, px, py, base);
          break;
        case 11:
          this.gate(c, o);
          break;
        case 12:
          this.mate(c, o, base);
          break;
        default:
          break;
      }
    }
    if (Q.grass) this.grass(c, X0, X1, Y0, Y1, px, py, base);
    /* ---- light ---- */
    this.lightPass(c, props, px, py, CW, CH, low, inside);
    base();
    /* ---- emissive ---- */
    c.globalCompositeOperation = "lighter";
    this.emissive(c, props, px, py, base, D);
    this.fxPass(c, base);
    c.globalCompositeOperation = "source-over";
    c.globalAlpha = 1;
    if (Q.bloom) this.bloom(c, CW, CH);
    this.fog(c, CW, CH, W, dt);
    this.blurPass(c, CW, CH, dt);
    /* ---- overlay ---- */
    c.setTransform(1, 0, 0, 1, 0, 0);
    if (F.hurt > 0.01 || p.hp < g.s.hp * 0.3) {
      const a = Math.max(F.hurt * 0.8, p.state === "dead" ? 0.7 : p.hp < g.s.hp * 0.3 ? 0.3 + Math.sin(this.time * 5) * 0.12 : 0);
      c.globalAlpha = clamp(a, 0, 1);
      c.drawImage(this.vignette("#a00818"), 0, 0, CW, CH);
      c.globalAlpha = 1;
    }
    base();
    this.labels(c, D, px, py);
    this.texts(c);
    base();
    this.pointer(c, px, py);
  }

  /* ---- scene pieces ---- */
  flat(c, im, x, y, r, rot, a, add) {
    c.save();
    if (add) c.globalCompositeOperation = "lighter";
    c.globalAlpha = a;
    c.translate(x, y * TILT);
    c.scale(1, TILT);
    c.rotate(rot);
    c.drawImage(im, -r, -r, r * 2, r * 2);
    c.restore();
  }
  prop(c, o, px, py, base) {
    const a = o.b ? Bld(o.b) : propArt(o.t, o.v),
      k = this.k,
      f = o.flip ? -1 : 1,
      s = o.s,
      X = o.x * k + this.ox,
      Y = o.y * TILT * k + this.oy;
    let al = 1;
    if (o.tall) {
      const hw = o.b ? BUILD[o.b].w * 0.42 : 54,
        up = o.b ? 230 : 230,
        hid = (x, y) => o.y - y > 4 && o.y - y < up && Math.abs(o.x - x) < hw;
      let cover = hid(px, py);
      if (!cover && !o.b)
        for (const e of this.foes)
          if (hid(e.rx, e.ry)) {
            cover = true;
            break;
          }
      o.fade = lerp(o.fade === undefined ? 1 : o.fade, cover ? 0.36 : 1, 0.14);
      al = o.fade;
    }
    c.globalAlpha = al;
    c.setTransform(k * s * f, 0, 0, k * s, X, Y);
    const b = a.base;
    c.drawImage(b.c, -b.ax, -b.ay, b.w, b.h);
    if (a.tops) {
      const sway = this.Q.sway,
        gust = 0.6 + 0.5 * Math.sin(this.time * 0.42 + o.x * 0.0021);
      for (const t of a.tops) {
        const m = sway ? Math.sin(this.time * 1.35 + o.ph + t.k * 0.9) * gust * t.k : 0;
        if (t.skew) c.setTransform(k * s * f, 0, -m * 0.045 * k * s * t.skew, k * s, X + t.x * k * s * f, Y + t.y * k * s);
        else c.setTransform(k * s * f, 0, 0, k * s, X + (t.x * f + m * 2.3) * k * s, Y + t.y * k * s);
        c.drawImage(t.s.c, -t.s.ax, -t.s.ay, t.s.w, t.s.h);
      }
    }
    c.globalAlpha = 1;
    base();
  }
  human(c, cls, look, x, y, o) {
    const mode = o.atk >= 0 ? "a" : o.mv > 0.2 ? "w" : "i",
      i = mode === "a" ? Math.min(3, Math.floor(o.atk * 4)) : mode === "w" ? ((Math.floor((o.ph / TAU) * 8) % 8) + 8) % 8 : 0,
      s = humanFrame(cls, look, !!o.back, mode, i),
      k = this.k,
      f = o.face < 0 ? -1 : 1,
      br = mode === "i" ? 1 + Math.sin(o.t * 2.1) * 0.012 : 1;
    if (o.dead) {
      c.save();
      c.globalAlpha = 0.7;
      c.translate(x, y * TILT);
      c.rotate(-1.45 * f);
      c.scale(f, 0.9);
      c.drawImage(s.c, -s.ax, -s.ay, s.w, s.h);
      c.restore();
      c.globalAlpha = 1;
      return;
    }
    c.setTransform(k * f, 0, 0, k * br, x * k + this.ox, y * TILT * k + this.oy);
    c.drawImage(s.c, -s.ax, -s.ay, s.w, s.h);
    c.setTransform(k, 0, 0, k, this.ox, this.oy);
    if (s.ox !== undefined && !o.back && cls === "pyromancer")
      this.glows.push([x + s.ox * f, y * TILT + s.oy, 20, LOOKS[cls][look] ? LOOKS[cls][look].glow : "#ffb84a", 0.6]);
  }
  player(c, p, x, y, base) {
    const g = this.g,
      S = this.pS,
      q = this.pg,
      n = this.pc.width,
      L = LOOKS[g.c.cls][0],
      out = this.pOut || (this.pOut = {});
    q.setTransform(1, 0, 0, 1, 0, 0);
    q.clearRect(0, 0, n, n);
    q.setTransform(S * p.face, 0, 0, S, 80 * S, 128 * S);
    q.lineJoin = q.lineCap = "round";
    const cape = p.cape.map((v) => [(v.x - p.x) * p.face, (v.y - p.y) * TILT - (v.z - p.z)]);
    const aim = p.face > 0 ? Math.atan2(Math.sin(p.aim) * TILT, Math.cos(p.aim)) : Math.atan2(Math.sin(p.aim) * TILT, -Math.cos(p.aim)),
      spin = p.whirl > 0;
    const wg = RARITY[(g.c.gear.weapon || { rar: 0 }).rar];
    const look = g.c.gear.weapon && g.c.gear.weapon.rar >= 2 ? { ...L, glow: wg.color } : L;
    if (spin) {
      const u = Math.cos(p.spin || 0);
      q.setTransform(S * (u < 0 ? -1 : 1) * Math.max(0.42, Math.abs(u)), 0, 0, S, 80 * S, 128 * S);
    }
    drawHumanoid(q, {
      cls: g.c.cls,
      look,
      back: p.back && !spin,
      t: g.time,
      mv: p.mv,
      ph: p.ph,
      atk: spin ? 0.5 : p.atk,
      aim: spin ? 0 : aim,
      swing: p.swing,
      both: p.both || spin,
      cast: p.cast,
      cape,
      out,
    });
    const k = this.k,
      sz = 160 * (g.s.uniq.colossus ? 1.16 : 1),
      X = x * k + this.ox,
      Y = (y * TILT - p.rz) * k + this.oy,
      dw = sz * k;
    let al = g.buffs.vanish ? 0.34 : 1;
    if (p.state === "dead") {
      c.save();
      c.setTransform(1, 0, 0, 1, X, Y);
      c.rotate(-1.5 * p.face * easeOut(clamp(p.st * 2.4, 0, 1)));
      c.globalAlpha = 0.95;
      c.drawImage(this.pc, -dw / 2, -dw * 0.8, dw, dw);
      c.restore();
      base();
      return;
    }
    c.setTransform(1, 0, 0, 1, 0, 0);
    if (this.Q.art >= 2) {
      const o = this.pog;
      o.setTransform(1, 0, 0, 1, 0, 0);
      o.globalCompositeOperation = "copy";
      o.drawImage(this.pc, 0, 0);
      o.globalCompositeOperation = "source-in";
      o.fillStyle = "rgba(8,6,14,.9)";
      o.fillRect(0, 0, n, n);
      c.globalAlpha = al;
      const d = Math.max(1, 0.75 * k);
      for (const [a, b] of [
        [-d, 0],
        [d, 0],
        [0, -d],
        [0, d],
      ])
        c.drawImage(this.po, X - dw / 2 + a, Y - dw * 0.8 + b, dw, dw);
    }
    c.globalAlpha = al;
    c.drawImage(this.pc, X - dw / 2, Y - dw * 0.8, dw, dw);
    if (p.hurtT < 0.12) {
      c.globalCompositeOperation = "lighter";
      c.globalAlpha = 0.6;
      c.drawImage(this.pc, X - dw / 2, Y - dw * 0.8, dw, dw);
      c.globalCompositeOperation = "source-over";
    }
    c.globalAlpha = 1;
    base();
    p.orbX = x + (out.ox || 0) * p.face;
    p.orbY = y * TILT - p.rz + (out.oy || 0);
  }
  /* Another player, drawn with the same live rig as yours. Redrawn every other frame to save time. */
  mate(c, m, base) {
    const g = this.g,
      S = this.pS,
      n = this.pc.width,
      L = LOOKS[m.cls][0],
      out = m.out || (m.out = {});
    if (!m.cv) {
      m.cv = mkCanvas(8, 8);
      m.cg = m.cv.getContext("2d");
      m.slot = Math.floor(R() * 2);
    }
    const fresh = m.cv.width !== n;
    if (fresh) m.cv.width = m.cv.height = n;
    if (fresh || (this.frames + m.slot) % 2 === 0) {
      const q = m.cg,
        spin = !!(m.fl & PF.whirl),
        aim = Math.atan2(Math.sin(m.aim) * TILT, Math.cos(m.aim) * m.face);
      q.setTransform(1, 0, 0, 1, 0, 0);
      q.clearRect(0, 0, n, n);
      q.setTransform(S * m.face, 0, 0, S, 80 * S, 128 * S);
      if (spin) {
        const u = Math.cos(m.spin);
        q.setTransform(S * (u < 0 ? -1 : 1) * Math.max(0.42, Math.abs(u)), 0, 0, S, 80 * S, 128 * S);
      }
      q.lineJoin = q.lineCap = "round";
      const cape = m.cape.map((v) => [(v.x - m.x) * m.face, (v.y - m.y) * TILT - (v.z - m.z)]);
      drawHumanoid(q, {
        cls: m.cls,
        look: m.rar >= 2 ? { ...L, glow: RARITY[m.rar].color } : L,
        back: m.back && !spin,
        t: g.time + m.slot * 3,
        mv: m.mv,
        ph: m.ph,
        atk: spin ? 0.5 : m.atk,
        aim: spin ? 0 : aim,
        swing: m.swing,
        both: m.both || spin,
        cast: m.cast,
        cape,
        out,
      });
    }
    const k = this.k,
      X = m.rx * k + this.ox,
      Y = (m.ry * TILT - m.rz) * k + this.oy,
      dw = 160 * k;
    if (m.state === "dead") {
      c.save();
      c.setTransform(1, 0, 0, 1, X, Y);
      c.rotate(-1.5 * m.face * easeOut(clamp(m.st * 2.4, 0, 1)));
      c.globalAlpha = 0.8;
      c.drawImage(m.cv, -dw / 2, -dw * 0.8, dw, dw);
      c.restore();
      c.globalAlpha = 1;
      base();
      return;
    }
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.globalAlpha = m.fl & PF.vanish ? 0.3 : 1;
    c.drawImage(m.cv, X - dw / 2, Y - dw * 0.8, dw, dw);
    if (m.fl & PF.dash && g.set.blur > 0) {
      const b = g.set.blur / 100;
      for (let i = 1; i < 4; i++) {
        c.globalAlpha = (0.28 * b) / i;
        c.drawImage(m.cv, X - dw / 2 - m.vx * 0.022 * i * k, Y - dw * 0.8 - m.vy * TILT * 0.022 * i * k, dw, dw);
      }
    }
    c.globalAlpha = 1;
    base();
    m.orbX = m.rx + (out.ox || 0) * m.face;
    m.orbY = m.ry * TILT - m.rz + (out.oy || 0);
  }
  mateGlow(c, m, G) {
    if (m.state === "dead" || m.fl & PF.vanish) return;
    const t = this.time,
      x = m.rx === undefined ? m.x : m.rx,
      Y = (m.ry === undefined ? m.y : m.ry) * TILT - m.z,
      L = LOOKS[m.cls][0],
      wc = m.rar >= 2 ? RARITY[m.rar].glow : L.glow;
    if (m.orbX !== undefined) G(m.orbX, m.orbY, m.cls === "pyromancer" ? 26 : 14 + m.rar * 2, wc, m.cls === "pyromancer" ? 0.7 : 0.4);
    if (m.fl & PF.oath) {
      G(x, Y - 26, 56, "#ff2a3a", 0.4);
      this.flat(c, Art.rune("#ff3a4a", 1), x, m.y, 52, t * 1.8, 0.6, true);
    }
    if (m.fl & PF.elixir) G(x, Y - 24, 44, "#5ab8ff", 0.25);
    if (m.fl & PF.shield) {
      const col = m.cls === "pyromancer" ? "#ffb04a" : "#ffe0a0";
      c.globalAlpha = 0.6;
      c.drawImage(shellSpr(col), x - 44, Y - 72, 88, 88);
      this.flat(c, Art.rune(col, 0), x, m.y, 62, -t * 1.2, 0.5, true);
    }
    if (m.fl & PF.tempest) {
      const r = 92 + Math.sin(t * 3) * 12,
        s = bladeSpr();
      for (let i = 0; i < 6; i++) {
        const q = t * 4.6 + (i / 6) * TAU;
        c.save();
        c.translate(x + Math.cos(q) * r, m.y * TILT + Math.sin(q) * r * TILT - 26);
        c.rotate(q + Math.PI / 2 + 0.3);
        c.globalAlpha = 0.9;
        c.drawImage(s.c, -s.w / 2, -s.h / 2, s.w, s.h);
        c.restore();
      }
      G(x, Y - 20, 90, "#7f9cff", 0.22);
    }
    if (m.cast > 0.1) {
      this.flat(c, Art.rune(L.glow, 1), x, m.y, 46 + m.cast * 12, t * 3, m.cast * 0.75, true);
      G(x, Y - 30, 54, L.glow, m.cast * 0.35);
    }
  }
  drawGhost(c, v) {
    const b = this.g.set.blur / 100,
      k = this.k,
      dw = 160 * k;
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.globalAlpha = clamp((1 - v.t / v.dur) * (0.2 + b * 0.5), 0, 0.8);
    c.drawImage(v.c, v.x * k + this.ox - dw / 2, (v.y * TILT - v.z) * k + this.oy - dw * 0.8, dw, dw);
    c.globalAlpha = 1;
    c.setTransform(k, 0, 0, k, this.ox, this.oy);
  }
  enemy(c, e, base) {
    const atk = e.atk > 0.02,
      f = atk ? 8 + Math.min(3, Math.floor(e.atk * 3.99)) : ((Math.floor((e.ph / TAU) * 8) % 8) + 8) % 8,
      s = enemyFrame(e.type, f),
      k = this.k,
      fl = e.face < 0 ? -1 : 1,
      bob = e.def.float ? Math.sin(this.time * 2.4 + e.sx) * 3 : 0,
      br = 1 + Math.sin(this.time * 2.6 + e.sy) * 0.014;
    let al = clamp((this.g.time - e.born) * 2.5, 0, 1),
      sx = e.sc,
      sy = e.sc * br;
    if (e.dead) {
      const u = clamp(e.deadT / 0.42, 0, 1);
      al = 1 - u;
      sx *= 1 + u * 0.25;
      sy *= 1 - u * 0.5;
    }
    if (e.flash > 0) {
      sx *= 1.05;
      sy *= 0.96;
    }
    c.globalAlpha = al;
    c.setTransform(k * sx * fl, 0, 0, k * sy, e.rx * k + this.ox, (e.ry * TILT - e.rz - bob) * k + this.oy);
    c.drawImage(s.c, -s.ax, -s.ay, s.w, s.h);
    if (e.flash > 0 || e.chill > 0 || e.stun > 0) {
      c.globalCompositeOperation = "lighter";
      c.globalAlpha = al * (e.flash > 0 ? Math.min(0.85, e.flash * 9) : 0.22);
      c.drawImage(s.c, -s.ax, -s.ay, s.w, s.h);
      c.globalCompositeOperation = "source-over";
    }
    c.globalAlpha = 1;
    base();
  }
  partAt(c, im, x, y, z, a, s, al, flash, base) {
    const k = this.k,
      co = Math.cos(a),
      si = Math.sin(a),
      q = 0.84,
      w = im.w,
      h = im.h;
    c.globalAlpha = al;
    c.setTransform(co * s * k, si * s * k * q, -si * s * k, co * s * k * q, x * k + this.ox, (y * TILT - z) * k + this.oy);
    c.drawImage(im.c, -im.ax, -im.ay, w, h);
    if (flash > 0) {
      c.globalCompositeOperation = "lighter";
      c.globalAlpha = al * Math.min(0.22, flash * 2.4);
      c.drawImage(im.c, -im.ax, -im.ay, w, h);
      c.globalCompositeOperation = "source-over";
    }
    c.globalAlpha = 1;
    base();
  }
  wyrmSeg(c, o, base) {
    const { e, s, i } = o,
      n = e.segs.length,
      al = clamp(1 + s.rz / 46, 0, 1) * (e.dead ? clamp(1 - e.deadT * 1.1 + i * 0.03, 0, 1) : 1);
    if (al < 0.02) return;
    this.partAt(
      c,
      wyrmPart(e.type, i === n - 1 ? "tail" : i % 3 === 1 ? "seg2" : "seg"),
      s.rx,
      s.ry,
      16 + s.rz,
      s.a,
      s.s * 1.12,
      al,
      e.flash,
      base
    );
  }
  bossHead(c, e, base) {
    if (e.hidden) return;
    const al = e.dead ? clamp(1 - e.deadT, 0, 1) : clamp(1 + e.rz / 46, 0, 1),
      t = this.time;
    if (e.segs) {
      this.partAt(
        c,
        wyrmPart(e.type, e.atk > 0.35 || e.mv === "breath" ? "headO" : "head"),
        e.rx,
        e.ry,
        24 + e.rz + Math.sin(t * 3) * 3,
        e.dir + Math.sin(t * 4) * 0.12,
        1.32,
        al,
        e.flash,
        base
      );
      return;
    }
    const y = Math.sin(t * 1.8) * 6,
      k = this.k,
      put = (im, dx, dz, s, rot, fx = 1, X = e.rx, Y = e.ry, fl = e.flash) => {
        c.globalAlpha = al;
        const co = Math.cos(rot) * s * k,
          si = Math.sin(rot) * s * k;
        c.setTransform(co * fx, si * fx, -si, co, (X + dx) * k + this.ox, (Y * TILT - dz) * k + this.oy);
        c.drawImage(im.c, -im.ax, -im.ay, im.w, im.h);
        if (fl > 0) {
          c.globalCompositeOperation = "lighter";
          c.globalAlpha = al * Math.min(0.22, fl * 2.4);
          c.drawImage(im.c, -im.ax, -im.ay, im.w, im.h);
          c.globalCompositeOperation = "source-over";
        }
      };
    put(tyrantPart("halo"), 0, 142 + y, 0.92, t * 0.35);
    const back = e.hands.filter((h) => h.y < e.ry - 4),
      front = e.hands.filter((h) => h.y >= e.ry - 4),
      hand = (h) => put(tyrantPart("hand"), 0, h.z, 1, Math.sin(t * 2 + h.s) * 0.12, -h.s, h.x, h.y);
    back.forEach(hand);
    put(tyrantPart("body"), 0, y + 8, 1, Math.sin(t) * 0.02);
    put(tyrantPart("head"), 0, 156 + y * 1.3, 1, Math.sin(t * 1.3) * 0.05);
    front.forEach(hand);
    c.globalAlpha = 1;
    base();
  }
  loot(c, o) {
    const y = o.y * TILT - o.z - 11 - Math.sin(this.time * 2.6 + o.ph) * 2.4,
      r = o.kind === "item" ? 15 : 9,
      im =
        o.kind === "item"
          ? iconCanvas(itemIconKey(o.item), RARITY[o.item.rar].color)
          : iconCanvas(o.kind === "gold" ? "gold" : o.kind === "mat" ? o.mat : o.pot);
    c.drawImage(im, o.x - r, y - r, r * 2, r * 2);
  }
  chest(c, h) {
    if (h.t < 0) return;
    const u = clamp(h.t * 2.4, 0, 1),
      s = chestArt(h.open),
      y = h.y * TILT - (1 - easeOut(u)) * 130;
    c.drawImage(s.c, h.x - s.ax, y - s.ay, s.w, s.h);
  }
  gate(c, o) {
    c.save();
    c.translate(o.x, o.y * TILT);
    const t = this.time;
    c.globalCompositeOperation = "lighter";
    for (let i = -4; i <= 4; i++) {
      const ux = -Math.sin(o.a) * i * 14,
        uy = Math.cos(o.a) * i * 14 * TILT,
        h = 74 + Math.sin(t * 3 + i) * 9;
      c.globalAlpha = 0.62 + Math.sin(t * 5 + i * 1.7) * 0.18;
      c.drawImage(beamSpr("#e07bff"), ux - 10, uy - h, 20, h + 6);
    }
    c.restore();
    c.globalCompositeOperation = "source-over";
    c.globalAlpha = 1;
  }
  /* Loose grass that bends in the wind and away from the player. */
  grass(c, X0, X1, Y0, Y1, px, py, base) {
    const W = this.W,
      w = this.g.world,
      a = (W.woods || 0) + (W.hub || 0);
    if (a < 0.15 || w.kind !== "reach") return;
    const S = 58,
      k = this.k,
      d = this.Q.grass,
      t = this.time,
      G = grassSpr();
    for (let j = Math.floor(Y0 / S); j <= Math.floor(Y1 / S) + 1; j++)
      for (let i = Math.floor(X0 / S); i <= Math.floor(X1 / S); i++) {
        const h = hash2(i, j, 933);
        if (h > d * 0.62) continue;
        const x = (i + hash2(i, j, 934)) * S,
          y = (j + hash2(i, j, 935)) * S,
          key = i * 4099 + j;
        let ok = this.gc && this.gc.get(key);
        if (!this.gc) this.gc = new Map();
        if (ok === undefined) {
          const r = hyp(x, y);
          ok =
            w.zoneAt(x, y) === "woods" || (r < HUB_R + 20 && r > 350)
              ? w.roadDist(x, y) > 50 && w.solid(x, y) > 24 && w.biome(x, y, this.gb || (this.gb = {})) && this.gb.woods + this.gb.hub > 0.7
                ? 1
                : 0
              : 0;
          if (this.gc.size > 6000) this.gc.clear();
          this.gc.set(key, ok);
        }
        if (!ok) continue;
        const dx = x - px,
          dy = y - py,
          dd = dx * dx + dy * dy;
        let b = Math.sin(t * 1.7 + x * 0.018 + y * 0.01) * 0.16 + Math.sin(t * 3.1 + x * 0.05) * 0.05;
        if (dd < 1500) b += Math.sign(dx || 1) * (1 - dd / 1500) * 0.8;
        const s = 0.75 + h * 0.7,
          im = G[Math.floor(h * 997) % G.length];
        c.setTransform(k * s, 0, -b * k * s, k * s, x * k + this.ox, y * TILT * k + this.oy);
        c.drawImage(im.c, -im.ax, -im.ay, im.w, im.h);
      }
    base();
  }
  teleShape(c, t, glow) {
    const u = clamp(t.t / t.dur, 0, 1),
      col = t.mine ? "#ff9a3a" : t.col,
      pulse = 0.5 + 0.5 * Math.sin(this.time * 14);
    c.save();
    c.translate(t.x, t.y * TILT);
    c.scale(1, TILT);
    const path = (f) => {
      c.beginPath();
      if (t.shape === "circle") c.arc(0, 0, t.r * f, 0, TAU);
      else if (t.shape === "donut") {
        c.arc(0, 0, lerp(t.r0, t.r, f), 0, TAU);
        c.moveTo(t.r0, 0);
        c.arc(0, 0, t.r0, 0, TAU, true);
      } else if (t.shape === "cone") {
        c.moveTo(0, 0);
        c.arc(0, 0, t.r * f, t.ang - t.half, t.ang + t.half);
        c.closePath();
      } else {
        const x = Math.cos(t.ang),
          y = Math.sin(t.ang),
          l = t.len * f,
          w = t.w;
        c.moveTo(-y * w, x * w);
        c.lineTo(x * l - y * w, y * l + x * w);
        c.lineTo(x * l + y * w, y * l - x * w);
        c.lineTo(y * w, -x * w);
        c.closePath();
      }
    };
    if (!glow) {
      path(1);
      c.fillStyle = rgba(col, t.mine ? 0.12 : 0.24);
      c.fill();
      path(Math.max(0.02, u));
      c.fillStyle = rgba(col, t.mine ? 0.16 : 0.34);
      c.fill();
      if (t.mine && t.shape === "circle") {
        c.rotate(this.time * 1.6);
        c.globalAlpha = 0.85;
        c.drawImage(Art.rune("#ff9a3a", 1), -t.r, -t.r, t.r * 2, t.r * 2);
      }
    } else {
      path(1);
      c.strokeStyle = rgba(col, 0.75 + pulse * 0.25);
      c.lineWidth = 3;
      c.stroke();
      c.strokeStyle = rgba("#ffffff", 0.22 + u * 0.4);
      c.lineWidth = 1.2;
      c.stroke();
      path(Math.max(0.02, u));
      c.strokeStyle = rgba(col, 0.6);
      c.lineWidth = 2;
      c.stroke();
      if (u > 0.86 && !t.mine) {
        path(1);
        c.fillStyle = rgba(col, (u - 0.86) * 3.2);
        c.fill();
      }
    }
    c.restore();
  }

  /* ---- lighting ---- */
  lightPass(c, props, px, py, CW, CH, low, inside) {
    const g = this.g,
      W = this.W,
      d = dayColor(g.day),
      cave = [0.56, 0.51, 0.82],
      rift = [0.6, 0.49, 0.8],
      a = this.amb;
    let tr = 0,
      tg = 0,
      tb = 0;
    for (const b of ["hub", "woods", "ash", "cavern", "rift"]) {
      const w = W[b] || 0;
      if (!w) continue;
      const A = TINT[b].amb,
        s = b === "cavern" ? cave : b === "rift" ? rift : [d[0] * A[0], d[1] * A[1], d[2] * A[2]];
      tr += s[0] * w;
      tg += s[1] * w;
      tb += s[2] * w;
    }
    a[0] = tr;
    a[1] = tg;
    a[2] = tb;
    if (low) {
      c.setTransform(1, 0, 0, 1, 0, 0);
      c.globalCompositeOperation = "multiply";
      c.fillStyle = `rgb(${Math.round((0.32 + tr * 0.68) * 255)},${Math.round((0.32 + tg * 0.68) * 255)},${Math.round((0.34 + tb * 0.66) * 255)})`;
      c.fillRect(0, 0, CW, CH);
      c.globalCompositeOperation = "source-over";
      return;
    }
    const l = this.lg,
      w = this.lm.width,
      h = this.lm.height,
      s = (w / this.w) * this.zoom,
      ex = w / 2 - this.cx * s,
      ey = h / 2 - this.cy * TILT * s,
      dark = 1 - Math.min(1, (tr + tg + tb) / 3);
    l.setTransform(1, 0, 0, 1, 0, 0);
    l.globalCompositeOperation = "source-over";
    l.globalAlpha = 1;
    l.fillStyle = `rgb(${Math.round(tr * 255)},${Math.round(tg * 255)},${Math.round(tb * 255)})`;
    l.fillRect(0, 0, w, h);
    l.setTransform(s, 0, 0, s, ex, ey);
    l.globalCompositeOperation = "lighter";
    let n = this.Q.lights;
    const amt = 0.2 + dark * 0.95;
    const put = (x, y, z, r, col, al) => {
      if (n <= 0 || !this.vis(x, y, r)) return;
      n--;
      l.globalAlpha = clamp(al * amt, 0, 1);
      l.drawImage(Art.light(col), x - r, y * TILT - z * 0.6 - r * 0.8, r * 2, r * 1.6);
    };
    if (g.p.state !== "dead") put(px, py, 20 + g.p.rz, 270, "#ffcf96", 0.72);
    for (const m of g.net.mates) if (m.state !== "dead") put(m.x, m.y, 20, 230, "#ffcf96", 0.6);
    for (const f of g.fx.lights) put(f.x, f.y, f.z, f.r, f.col, f.a * (1 - f.t / f.dur) * 1.3);
    if (this.Q.lights > 8) {
      for (const s2 of g.shots) put(s2.x, s2.y, s2.z, s2.fx === "fireball" ? 190 : 96, s2.col, 0.8);
      for (const o of g.items)
        if (o.kind === "item" && o.item.rar >= 2) put(o.x, o.y, 14, 90 + o.item.rar * 18, RARITY[o.item.rar].glow, 0.7);
      for (const z of g.zones) if (z.kind === "lava" || z.kind === "fire") put(z.x, z.y, 0, z.r * 2.4, "#ff7a2a", 0.8);
      for (const t of g.teles) put(t.x, t.y, 0, Math.min(330, (t.r || 130) * 1.7), t.mine ? "#ff8a2a" : "#ff4a3a", 0.42);
      for (const e of g.enemies) if (e.boss && !e.hidden) put(e.rx, e.ry, 60, 290, e.bd.col, 0.6);
    }
    const L = [];
    for (const o of props) {
      const v = o.b ? Bld(o.b).light : propArt(o.t, o.v).light;
      if (v) L.push([d2(o.x, o.y, px, py), o, v]);
    }
    L.sort((p, q) => p[0] - q[0]);
    for (const [, o, v] of L) {
      const fl = /lantern|brazier|forge|shop|shrine|board|house/.test(o.t || o.b)
        ? 0.93 + Math.sin(this.time * 9 + o.ph) * 0.035 + Math.sin(this.time * 23 + o.ph * 3) * 0.03
        : 1;
      put(o.x, o.y, v[0], v[1] * fl, v[2], v[3] * fl);
    }
    if (g.world.kind === "reach")
      for (const q of g.world.liquidGlows())
        if (q.lava) put(q.x, q.y, 0, q.r * 1.6, "#ff7a2a", 0.75 + Math.sin(this.time * 1.4 + q.ph) * 0.12);
    l.setTransform(1, 0, 0, 1, 0, 0);
    l.globalCompositeOperation = "multiply";
    l.globalAlpha = 0.72;
    l.drawImage(this.vignette("#07040f"), 0, 0, w, h);
    l.globalAlpha = 1;
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.globalCompositeOperation = "multiply";
    c.imageSmoothingEnabled = true;
    c.drawImage(this.lm, 0, 0, CW, CH);
    c.globalCompositeOperation = "source-over";
  }
  vignette(col) {
    return Art.get("vig" + col, () => {
      const c = mkCanvas(256, 256),
        g = c.getContext("2d"),
        r = g.createRadialGradient(128, 128, 60, 128, 128, 182);
      r.addColorStop(0, rgba(col, 0));
      r.addColorStop(0.55, rgba(col, 0.16));
      r.addColorStop(1, rgba(col, 0.92));
      if (col === "#07040f") {
        g.fillStyle = "#fff";
        g.fillRect(0, 0, 256, 256);
      }
      g.fillStyle = r;
      g.fillRect(0, 0, 256, 256);
      return c;
    });
  }

  /* ---- everything that glows ---- */
  emissive(c, props, px, py, base, D) {
    const g = this.g,
      t = this.time,
      low = g.set.quality === "low",
      dark = clamp(1.15 - (this.amb[0] + this.amb[1] + this.amb[2]) / 3, 0.25, 1),
      G = (x, y, r, col, a) => {
        c.globalAlpha = a;
        c.drawImage(Art.glow(col), x - r, y - r, r * 2, r * 2);
      };
    for (const o of props) {
      const a = o.b ? Bld(o.b) : propArt(o.t, o.v),
        v = a.glow,
        X = o.x,
        Y = o.y * TILT,
        f = o.flip ? -1 : 1;
      if (v) {
        const fl = 0.9 + Math.sin(t * 3.1 + o.ph) * 0.1;
        G(
          X + v[0] * o.s * f,
          Y + v[1] * o.s,
          v[2] * o.s * fl,
          v[3],
          v[4] * (0.45 + dark * 0.75) * fl * (o.fade === undefined ? 1 : o.fade)
        );
      }
      const fd = o.t && PROP[o.t].flame;
      if (fd) this.fire(c, X + fd[0], Y + fd[1], fd[2] * o.s, o.ph);
      if (o.b === "forge") {
        this.fire(c, X - 36, Y - 8, 9, o.ph);
        this.fire(c, X - 20, Y - 6, 11, o.ph + 2);
        if (g.tick % 9 === 0 && chance(0.6)) g.fx.ember(X + 58, o.y, 178, "#ff9a4a", { r: 6, s: 6, up: 1 });
      }
      if (o.b === "shrine") {
        this.fire(c, X, Y - 132, 21 + Math.sin(t * 2) * 1.5, 0);
        G(X, Y - 150, 120 + Math.sin(t * 1.7) * 8, "#ffcf6a", 0.55);
        if (chance(0.25)) g.fx.ember(X, o.y, 150, "#ffd98a", { r: 12, s: 7, up: 1.2, life: 1.6 });
      }
      if (o.b === "portal") this.portal(c, X, Y);
    }
    if (g.world.kind === "reach")
      for (const q of g.world.liquidGlows())
        if (this.vis(q.x, q.y, q.r)) {
          const a = q.lava ? 0.34 + Math.sin(t * 1.4 + q.ph) * 0.1 : 0.1 + Math.sin(t * 0.9 + q.ph) * 0.04;
          c.globalAlpha = a;
          c.drawImage(Art.glow(q.col), q.x - q.r, q.y * TILT - q.r * TILT, q.r * 2, q.r * 2 * TILT);
          if (q.lava && chance(0.03)) g.fx.ember(q.x, q.y, 2, "#ff9a3a", { r: q.r * 0.4, s: 8, up: 1.4 });
        }
    if (g.rift && g.rift.done) this.portal(c, g.rift.ex, g.rift.ey * TILT + 40, 0.62);
    for (const q of this.glows) G(q[0], q[1], q[2], q[3], q[4]);
    this.glows.length = 0;
    for (const z of g.zones) {
      if (z.kind === "snare") {
        const u = clamp(z.t / z.arm, 0, 1);
        c.globalAlpha = 1;
        if (u < 1) {
          const x = lerp(z.sx, z.x, u),
            y = lerp(z.sy, z.y, u) * TILT - Math.sin(u * Math.PI) * 60 - 10;
          G(x, y, 16, "#a89aff", 0.9);
        } else {
          this.flat(
            c,
            Art.rune("#a89aff", 2),
            z.x,
            z.y,
            z.r * (z.trig ? 1.25 - (z.t - z.trig) * 0.7 : 0.78 + Math.sin(t * 4) * 0.02),
            t * (z.trig ? 5 : 0.8),
            z.trig ? 1 : 0.62,
            true
          );
          G(z.x, z.y * TILT, z.r * 0.7, "#7a5cff", z.trig ? 0.6 : 0.25);
        }
      } else if (z.kind === "lava" || z.kind === "fire" || z.foe) {
        const a = Math.min(1, z.t * 5, (z.dur - z.t) * 2),
          col = z.kind === "poison" ? "#6fd04a" : z.kind === "crystal" ? "#b07aff" : "#ff7a1f";
        c.globalAlpha = (0.42 + Math.sin(t * 6 + z.x) * 0.1) * a;
        c.drawImage(Art.glow(col), z.x - z.r * 1.35, z.y * TILT - z.r * 1.35 * TILT, z.r * 2.7, z.r * 2.7 * TILT);
        if (z.foe) {
          c.globalAlpha = 0.75 * a;
          c.strokeStyle = col;
          c.lineWidth = 1.6;
          c.beginPath();
          c.ellipse(z.x, z.y * TILT, z.r, z.r * TILT, 0, 0, TAU);
          c.stroke();
        }
      } else if (z.kind === "phantom") G(z.x, z.y * TILT - 24, 40 + z.t * 40, "#a673ff", 0.6);
    }
    for (const q of g.teles) {
      if (this.vis(q.x, q.y, (q.r || q.len || 0) + 40)) this.teleShape(c, q, true);
      if (q.fall) this.falling(c, q);
    }
    /* nodes, loot beams, npc lamps */
    for (const d of D) {
      const o = d.o;
      if (d.t === 1) G(o.x, o.y * TILT - 20, 34 + Math.sin(t * 2.4 + o.x) * 4, o.kind === "ore" ? "#5ac8ff" : "#c08aff", 0.5);
      else if (d.t === 7) {
        const y = o.y * TILT;
        if (o.kind === "item") {
          const q = RARITY[o.item.rar];
          G(o.x, y - 11, 24 + o.item.rar * 4, q.glow, 0.5);
          if (o.item.rar >= 2 && o.land) {
            const h = 60 + o.item.rar * 34 + Math.sin(t * 2) * 5;
            c.globalAlpha = 0.5 + o.item.rar * 0.1;
            c.drawImage(beamSpr(q.glow), o.x - 11, y - h, 22, h + 4);
          }
        } else G(o.x, y - 11, 14, o.kind === "gold" ? "#ffc04a" : "#7fd8ff", 0.4);
      } else if (d.t === 8 && o.t > 0 && !o.open) G(o.x, o.y * TILT - 20, 70 + Math.sin(t * 3) * 6, "#ffc85a", 0.6);
      else if (d.t === 5 && o.s.rz > -20 && !low) G(o.s.rx, o.s.ry * TILT - 16 - o.s.rz, o.s.r * 1.25, WYRM[o.e.type].seam, 0.22);
      else if (d.t === 6 && !o.hidden && !o.dead) {
        if (o.segs) {
          G(o.rx + Math.cos(o.dir) * 34, o.ry * TILT - 24 + Math.sin(o.dir) * 24, 60 + o.atk * 50, WYRM[o.type].seam, 0.35 + o.atk * 0.45);
        } else {
          G(o.rx, o.ry * TILT - 114, 74 + o.atk * 40, "#e07bff", 0.5);
          for (const h of o.hands) G(h.x, h.y * TILT - h.z, 46, "#c05aff", 0.35);
          this.flat(c, Art.rune("#c05aff", 0), o.rx, o.ry, 96, t * 0.5, 0.6, true);
        }
      } else if (d.t === 4 && !o.dead) {
        const E = EGLOW[o.type];
        if (E && dark > 0.36) {
          const f = o.face < 0 ? -1 : 1,
            ey = o.ry * TILT - o.rz - (o.def.float ? Math.sin(t * 2.4 + o.sx) * 3 : 0),
            al = clamp((dark - 0.3) * 1.5, 0, 1);
          for (const q of E) {
            const x = o.rx + q[0] * o.sc * f,
              y = ey + q[1] * o.sc,
              r = q[2] * o.sc;
            G(x, y, r * 1.5, q[3], al * 0.75);
            if (r < 14) {
              c.drawImage(Art.spark(q[3]), x - r * 0.36, y - r * 0.36, r * 0.72, r * 0.72);
            }
          }
        }
        if (o.def.float || o.type === "brute" || o.type === "golem")
          G(
            o.rx,
            o.ry * TILT - o.h * 0.6 - o.rz,
            o.h * 0.55,
            o.type === "wisp"
              ? "#5ff0dc"
              : o.type === "imp"
                ? "#ff7a2a"
                : o.type === "brute"
                  ? "#ff6a1f"
                  : o.type === "golem"
                    ? "#f060b0"
                    : "#b07aff",
            0.32
          );
        if (o.atk > 0.05) G(o.rx, o.ry * TILT - o.h * 0.55 - o.rz, o.h * 0.8, "#ff4a3a", o.atk * 0.38);
        if (o.dots.burn) this.fire(c, o.rx, o.ry * TILT - o.h * 0.42, o.r * 0.5, o.ph);
        if (o.dots.poison) G(o.rx, o.ry * TILT - o.h * 0.4, o.h * 0.5, "#6fd04a", 0.3);
        if (o.mark > 0) this.flat(c, Art.rune("#c08aff", 1), o.rx, o.ry, o.r * 2.4, -t * 2, 0.9, true);
      }
    }
    for (const m of g.net.mates) if (this.vis(m.x, m.y, 130, 130)) this.mateGlow(c, m, G);
    this.playerGlow(c, px, py, G);
    for (const s of g.shots) this.shot(c, s, G);
  }
  playerGlow(c, x, y, G) {
    const g = this.g,
      p = g.p,
      t = this.time,
      Y = y * TILT - p.rz,
      L = LOOKS[g.c.cls][0];
    if (p.state === "dead") return;
    const u = g.c.gear.weapon ? g.c.gear.weapon.rar : 0,
      wc = u >= 2 ? RARITY[u].glow : L.glow;
    if (p.orbX !== undefined && !g.buffs.vanish)
      G(
        p.orbX,
        p.orbY,
        g.c.cls === "pyromancer" ? 26 + Math.sin(t * 7) * 2 : 13 + u * 2,
        wc,
        g.c.cls === "pyromancer" ? 0.8 : 0.35 + u * 0.08
      );
    if (u >= 4) this.flat(c, Art.rune(wc, 2), x, y, 38, t * 0.7, 0.4, true);
    if (g.buffs.oath) {
      G(x, Y - 26, 58 + Math.sin(t * 8) * 4, "#ff2a3a", 0.42);
      this.flat(c, Art.rune("#ff3a4a", 1), x, y, 52, t * 1.8, 0.7, true);
      if (chance(0.4)) g.fx.ember(x, y, 4, "#ff3a4a", { r: 18, s: 8, up: 1.6 });
    }
    if (g.buffs.elixir) G(x, Y - 24, 44, "#5ab8ff", 0.25);
    if (p.shield > 0) {
      const a = 0.35 + (0.4 * p.shield) / (p.shieldM || 1),
        col = g.c.cls === "pyromancer" ? "#ffb04a" : "#ffe0a0";
      c.globalAlpha = a;
      c.drawImage(shellSpr(col), x - 44, Y - 72, 88, 88);
      this.flat(c, Art.rune(col, 0), x, y, 62, -t * 1.2, a, true);
      if (g.c.cls === "pyromancer")
        for (let i = 0; i < 4; i++) {
          const q = t * 2.6 + (i * Math.PI) / 2;
          this.fire(c, x + Math.cos(q) * 46, Y + Math.sin(q) * 46 * TILT - 12, 6, i);
        }
    }
    if (p.tempest > 0) {
      const n = g.tal("endless") ? 10 : 6,
        r = 92 + Math.sin(g.time * 3) * 12,
        s = bladeSpr();
      for (let i = 0; i < n; i++) {
        const q = p.tempA + (i / n) * TAU;
        c.save();
        c.translate(x + Math.cos(q) * r, y * TILT + Math.sin(q) * r * TILT - 26);
        c.rotate(q + Math.PI / 2 + 0.3);
        c.globalAlpha = 0.95;
        c.drawImage(s.c, -s.w / 2, -s.h / 2, s.w, s.h);
        c.restore();
      }
      G(x, Y - 20, 90, "#7f9cff", 0.25);
    }
    if (g.s.uniq.constellation)
      for (let i = 0; i < 3; i++) {
        const q = p.star + (i / 3) * TAU,
          X = x + Math.cos(q) * 78,
          Y2 = (y + Math.sin(q) * 78) * TILT - 26;
        G(X, Y2, 17, "#ffe08a", 1);
        c.globalAlpha = 1;
        c.drawImage(Art.spark("#ffe9a0"), X - 9, Y2 - 9, 18, 18);
      }
    if (p.cast > 0.1) {
      this.flat(c, Art.rune(L.glow, 1), x, y, 46 + p.cast * 12, t * 3, p.cast * 0.85, true);
      G(x, Y - 30, 56, L.glow, p.cast * 0.4);
    }
    if (p.rip > 0) G(x, Y - 26, 40, "#ffd98a", 0.4);
    if (p.amb > 0 || g.buffs.vanish) G(x, Y - 26, 40, "#8a5cff", 0.3);
    if (p.sta > 99.9 === false && p.state === "dash") G(x, Y - 24, 50, L.glow, 0.5);
  }
  fire(c, x, y, s, ph) {
    const t = this.time,
      f = flameSpr(),
      a = 1 + Math.sin(t * 11 + ph * 3) * 0.12,
      b = 1 + Math.sin(t * 17 + ph) * 0.08;
    c.save();
    c.translate(x, y);
    c.transform(1, 0, Math.sin(t * 7 + ph) * 0.14, 1, 0, 0);
    c.globalAlpha = 0.95;
    c.drawImage(f, -s * 1.25 * b, -s * 3 * a, s * 2.5 * b, s * 3.5 * a);
    c.restore();
    if (this.Q.dens >= 0.5 && chance(0.05)) this.g.fx.ember(x, y / TILT, 6, "#ffa04a", { r: s * 0.4, s: 5, up: 1.4 });
  }
  portal(c, x, y, s = 1) {
    const t = this.time,
      im = swirlSpr();
    c.save();
    c.translate(x, y - 100 * s);
    c.scale(0.78 * s, 0.94 * s);
    for (let i = 0; i < 3; i++) {
      c.save();
      c.rotate(t * (0.5 + i * 0.45) * (i % 2 ? -1 : 1));
      const r = 84 - i * 17;
      c.globalAlpha = 0.72 - i * 0.12;
      c.drawImage(im, -r, -r, r * 2, r * 2);
      c.restore();
    }
    c.restore();
    c.globalAlpha = 0.6 + Math.sin(t * 2) * 0.1;
    const r = 150 * s;
    c.drawImage(Art.glow("#b85aff"), x - r, y - 100 * s - r, r * 2, r * 2);
    if (chance(0.35)) {
      const a = R() * TAU;
      this.g.fx.add(
        x + Math.cos(a) * 64 * s,
        y / TILT,
        (100 + Math.sin(a) * 76) * s,
        -Math.cos(a) * 70,
        0,
        -Math.sin(a) * 70,
        0.8,
        7,
        0,
        Art.spark("#e07bff")
      );
    }
  }
  falling(c, q) {
    const u = clamp(q.t / q.dur, 0, 1);
    if (u < 0.35) return;
    const v = (u - 0.35) / 0.65,
      h = (1 - v) * 620,
      dx = (1 - v) * 250,
      x = q.x + dx,
      y = q.y * TILT - h,
      col = q.mine ? "#ff7a1a" : q.src && q.src.bd ? q.src.bd.col : "#ff7a1a",
      s = q.big ? 34 : 21,
      b = 0.55 + (this.g.set.blur / 100) * 0.8;
    c.save();
    c.translate(x, y);
    c.rotate(Math.atan2(620, -250) + Math.PI / 2);
    c.globalAlpha = 0.85;
    c.drawImage(beamSpr(col), -s * 0.8, 0, s * 1.6, s * 6.4 * b);
    c.restore();
    c.globalAlpha = 1;
    c.drawImage(Art.glow(col), x - s * 2, y - s * 2, s * 4, s * 4);
    c.drawImage(Art.spark(col), x - s, y - s, s * 2, s * 2);
  }
  shot(c, s, G) {
    const g = this.g,
      al = clamp(g.acc / STEP, 0, 1),
      x = lerp(s.px, s.x, al),
      y = lerp(s.py, s.y, al) * TILT - lerp(s.pz, s.z, al);
    if (!this.vis(x, s.y, 60, 60)) return;
    const vx = s.vx,
      vy = s.vy * TILT,
      a = Math.atan2(vy, vx),
      b = g.set.blur / 100,
      sp = hyp(vx, vy);
    const streak = (len, w, col, al2) => {
      if (b <= 0.01) return;
      c.save();
      c.translate(x, y);
      c.rotate(a - Math.PI / 2);
      c.globalAlpha = al2 * (0.35 + b * 0.65);
      c.drawImage(beamSpr(col), -w / 2, -len * (0.35 + b), w, len * (0.35 + b));
      c.restore();
    };
    switch (s.fx) {
      case "fireball":
        G(x, y, 52, "#ff7a1a", 0.8);
        streak(sp * 0.16, 30, "#ff6a14", 0.9);
        c.globalAlpha = 1;
        c.drawImage(Art.spark("#ff8a2a"), x - 25, y - 25, 50, 50);
        c.drawImage(Art.spark("#ffe08a"), x - 13, y - 13, 26, 26);
        break;
      case "bolt":
      case "ember":
        G(x, y, 24, s.col, 0.7);
        streak(sp * 0.1, 14, s.col, 0.95);
        c.globalAlpha = 1;
        c.drawImage(Art.spark(s.col), x - 11, y - 11, 22, 22);
        break;
      case "orb":
      case "spit":
        G(x, y, 30, s.col, 0.75);
        streak(sp * 0.16, 16, s.col, 0.6);
        c.globalAlpha = 1;
        c.drawImage(Art.spark(s.col), x - 14, y - 14, 28, 28);
        break;
      case "crescent": {
        const im = crescentSpr(s.col),
          r = 46 * (s.o.r / 34),
          u = Math.min(1, s.t * 9) * clamp((s.life - s.t) * 6, 0, 1);
        c.save();
        c.translate(x, y);
        c.scale(1, 0.8);
        c.rotate(Math.atan2(s.vy, s.vx));
        c.globalAlpha = u;
        c.drawImage(im, -r, -r, r * 2, r * 2);
        if (b > 0)
          for (let i = 1; i < 4; i++) {
            c.globalAlpha = u * b * (0.42 - i * 0.1);
            c.drawImage(im, -r - i * 15 * b * 1.4, -r * (1 - i * 0.05), r * 2, r * 2 * (1 - i * 0.05));
          }
        c.restore();
        G(x, y, 46, s.col, 0.35 * u);
        break;
      }
      default: {
        const im = s.fx === "blade" ? bladeSpr() : knifeSpr(s.col);
        streak(sp * 0.09, 11, s.col, 0.9);
        c.save();
        c.translate(x, y);
        c.rotate(a + Math.PI / 2);
        c.globalAlpha = 1;
        c.drawImage(im.c, -im.w / 2, -im.h / 2, im.w, im.h);
        c.restore();
        G(x, y, 14, s.col, 0.5);
      }
    }
  }
  fxPass(c, base) {
    const F = this.g.fx,
      k = this.k,
      ox = this.ox,
      oy = this.oy;
    for (const r of F.rings) {
      const u = r.t / r.dur,
        q = lerp(r.r0, r.r1, easeOut(u)),
        a = 1 - u;
      if (!this.vis(r.x, r.y, r.r1)) continue;
      c.strokeStyle = r.col;
      c.globalAlpha = a * 0.85;
      c.lineWidth = r.w * a + 0.6;
      c.beginPath();
      c.ellipse(r.x, r.y * TILT, q, q * TILT, 0, 0, TAU);
      c.stroke();
      c.globalAlpha = a * 0.5;
      c.strokeStyle = "#fff";
      c.lineWidth = Math.max(0.5, r.w * a * 0.24);
      c.stroke();
    }
    for (const s of F.slashes) {
      const u = s.t / s.dur,
        e = easeOut(Math.min(1, u * 1.7)),
        im = slashSpr(s.col),
        r = s.range * 1.1;
      c.save();
      c.translate(s.x, s.y * TILT - s.z);
      c.scale(1, 0.72);
      c.rotate(s.ang + s.dir * lerp(-0.75, 0.5, e) * s.arc * 0.7);
      c.scale(1, s.dir * clamp(s.arc / 1.15, 0.6, 1.7));
      c.globalAlpha = clamp((1 - u) * 1.8, 0, 1);
      const q = r * (0.86 + e * 0.2);
      c.drawImage(im, -q, -q, q * 2, q * 2);
      if (s.w > 1.1) {
        c.globalAlpha *= 0.7;
        c.drawImage(im, -q * 1.12, -q * 1.12, q * 2.24, q * 2.24);
      }
      c.restore();
    }
    c.lineCap = "round";
    for (const b of F.beams) {
      const a = 1 - b.t / b.dur;
      for (const [w, col, al] of [
        [b.w * 3.4, b.col, 0.28],
        [b.w * 1.5, b.col, 0.7],
        [b.w * 0.6, "#ffffff", 0.95],
      ]) {
        c.strokeStyle = col;
        c.globalAlpha = a * al;
        c.lineWidth = w;
        c.beginPath();
        b.pts.forEach((p, i) => c[i ? "lineTo" : "moveTo"](p[0], p[1] * TILT - p[2]));
        c.stroke();
      }
    }
    for (const f of F.flashes) {
      const u = f.t / f.dur;
      c.globalAlpha = (1 - u) * f.a;
      const r = f.r * (0.7 + u * 0.5);
      c.drawImage(Art.glow(f.col), f.x - r, f.y * TILT - f.z - r, r * 2, r * 2);
    }
    /* particles: solid first, then additive, then streaks batched by colour */
    const P = F.parts,
      cw = this.cv.width + 40,
      chh = this.cv.height + 40;
    c.globalCompositeOperation = "source-over";
    c.setTransform(1, 0, 0, 1, 0, 0);
    let streaks = null;
    for (let pass = 0; pass < 2; pass++) {
      if (pass) c.globalCompositeOperation = "lighter";
      for (const p of P) {
        if (p.st) {
          if (!pass) (streaks || (streaks = [])).push(p);
          continue;
        }
        if (p.add !== !!pass) continue;
        const u = p.life / p.max,
          s = lerp(p.s1, p.s0, u) * k,
          x = p.x * k + ox,
          y = (p.y * TILT - p.z) * k + oy;
        if (x < -40 || y < -40 || x > cw || y > chh || s < 0.3) continue;
        c.globalAlpha = p.a * (p.add ? Math.min(1, u * 1.7) : Math.min(1, u * 2.2, (1 - u) * 6 + 0.25));
        c.drawImage(p.spr, x - s, y - s, s * 2, s * 2);
      }
    }
    if (streaks) {
      base();
      c.globalAlpha = 1;
      let last = null;
      for (const p of streaks) {
        if (p.col !== last) {
          if (last) c.stroke();
          last = p.col;
          c.strokeStyle = p.col;
          c.lineWidth = 1.5;
          c.beginPath();
        }
        const z = p.y * TILT - p.z;
        c.moveTo(p.x, z);
        c.lineTo(p.x - p.vx * p.st, z - (p.vy * TILT - p.vz) * p.st);
      }
      c.stroke();
    }
    base();
    for (const s of F.ghosts) void s;
  }

  /* ---- post ---- */
  bloom(c, W, H) {
    const a = this.b1 || (this.b1 = mkCanvas(8, 8)),
      b = this.b2 || (this.b2 = mkCanvas(8, 8)),
      w = W >> 2,
      h = H >> 2;
    if (a.width !== w || a.height !== h) {
      a.width = w;
      a.height = h;
      b.width = w >> 2;
      b.height = h >> 2;
    }
    const p = a.getContext("2d"),
      q = b.getContext("2d");
    p.globalCompositeOperation = "copy";
    p.drawImage(this.cv, 0, 0, w, h);
    p.globalCompositeOperation = "multiply";
    p.drawImage(a, 0, 0);
    p.drawImage(a, 0, 0);
    q.globalCompositeOperation = "copy";
    q.drawImage(a, 0, 0, b.width, b.height);
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.globalCompositeOperation = "lighter";
    c.globalAlpha = 0.42;
    c.drawImage(a, 0, 0, W, H);
    c.globalAlpha = 0.55;
    c.drawImage(b, 0, 0, W, H);
    c.globalAlpha = 1;
    c.globalCompositeOperation = "source-over";
  }
  fog(c, CW, CH, W, dt) {
    const n = this.Q.fog;
    this.fogT += dt;
    if (!n) return;
    const z = ["rift", "cavern", "ash", "woods", "hub"].reduce((a, b) => ((W[b] || 0) > (W[a] || 0) ? b : a), "hub"),
      col = TINT[z].fog,
      dark = 1 - (this.amb[0] + this.amb[1] + this.amb[2]) / 3,
      im = fogSpr(col),
      S = Math.round(760 * this.k),
      base = (z === "hub" ? 0.09 : z === "ash" ? 0.13 : 0.17) * (0.55 + dark * 0.8);
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.globalCompositeOperation = "lighter";
    for (let l = 0; l < n; l++) {
      const par = 1.06 + l * 0.17,
        sp = 9 + l * 8,
        ox = Math.floor(((((this.fogT * sp * (l % 2 ? -1 : 1) - this.cx * par) * this.k + l * 400) % S) + S) % S),
        oy = Math.floor(((((this.fogT * sp * 0.24 - this.cy * TILT * par) * this.k + l * 170) % S) + S) % S);
      c.globalAlpha = base * (1 - l * 0.2);
      for (let y = oy - S; y < CH; y += S) for (let x = ox - S; x < CW; x += S) c.drawImage(im, x, y, S, S);
    }
    if (this.Q.weather && z === "woods" && this.amb[0] > 0.6) {
      const r = raySpr();
      for (let i = 0; i < 5; i++) {
        const wx = (Math.floor(this.cx / 420) + i - 2) * 420 + hash2(Math.floor(this.cx / 420) + i - 2, 5, 8) * 300,
          x = (wx - this.cx * 1) * this.k + CW / 2;
        c.globalAlpha = 0.1 + 0.07 * Math.sin(this.time * 0.5 + wx);
        c.drawImage(r, x - 160 * this.k, -20, 320 * this.k, CH * 1.05);
      }
    }
    if (this.Q.weather > 1 && z === "woods") {
      const q = this.time,
        k = this.k,
        I = clamp(Math.sin(q * 0.05) * 1.6 - 0.5, 0, 1);
      if (I > 0) {
        c.strokeStyle = "rgba(170,210,235,.5)";
        c.lineWidth = Math.max(1, k * 0.7);
        c.globalAlpha = I * 0.6;
        c.beginPath();
        for (let i = 0; i < 130; i++) {
          const h1 = hash2(i, 1, 4),
            h2 = hash2(i, 2, 4),
            x = (((h1 * CW * 1.2 - this.cx * k + q * -90 * k) % (CW * 1.1)) + CW * 1.1) % (CW * 1.1),
            y = (((h2 * CH + q * (900 + h1 * 300) * k - this.cy * TILT * k) % (CH * 1.1)) + CH * 1.1) % (CH * 1.1);
          c.moveTo(x, y);
          c.lineTo(x - 2.4 * k, y + 19 * k);
        }
        c.stroke();
      }
    }
    c.globalAlpha = 1;
    c.globalCompositeOperation = "source-over";
  }
  /* Directional blur along the camera's velocity: a half-size copy of the frame is
     re-drawn along the motion vector with falling opacity. Strength is the slider. */
  blurPass(c, W, H, dt) {
    const s = this.g.set.blur / 100;
    if (s <= 0.01) return;
    const base = 230,
      sp = hyp(this.vx, this.vy * TILT),
      over = clamp((sp - base) / 420, 0, 1);
    if (over <= 0.02) return;
    const len = clamp((((sp - base) * this.k) / 60) * 2.6, 0, 46 * this.dpr) * s;
    if (len < 1.2) return;
    const a = Math.atan2(this.vy * TILT, this.vx),
      b = this.bb,
      w = Math.max(2, W >> 1),
      h = Math.max(2, H >> 1);
    if (b.width !== w || b.height !== h) {
      b.width = w;
      b.height = h;
    }
    this.bg.globalCompositeOperation = "copy";
    this.bg.drawImage(this.cv, 0, 0, w, h);
    c.setTransform(1, 0, 0, 1, 0, 0);
    const n = this.Q.dpr > 1.3 ? 5 : 3;
    for (let i = 1; i <= n; i++) {
      const d = (len * i) / n;
      c.globalAlpha = (0.5 * s * over) / (i * 0.55 + 0.8);
      c.drawImage(b, Math.cos(a) * d, Math.sin(a) * d, W, H);
      c.drawImage(b, -Math.cos(a) * d, -Math.sin(a) * d, W, H);
    }
    c.globalAlpha = 1;
  }
  /* Parallax void under chasms, world's edge and rifts. */
  voidSky(c, W, H) {
    const z = this.g.world.kind === "rift" ? this.g.world.theme : this.g.world.zoneAt(this.cx, this.cy),
      P = {
        woods: ["#070d16", "#2f7f8a", "#1c3f6a"],
        hub: ["#070d16", "#2f7f8a", "#1c3f6a"],
        ash: ["#12070a", "#b0401a", "#5a1a2a"],
        cavern: ["#0a0618", "#6a3fd0", "#a02f8a"],
      }[z];
    c.fillStyle = P[0];
    c.fillRect(0, 0, W, H);
    const k = this.k,
      im = nebulaSpr(P[1], P[2]);
    c.globalCompositeOperation = "lighter";
    for (const [par, S0, al] of [
      [0.07, 900, 0.75],
      [0.17, 560, 0.45],
    ]) {
      const S = Math.round(S0 * k),
        ox = Math.floor((((-this.cx * par * k + this.time * 3 * k) % S) + S) % S),
        oy = Math.floor((((-this.cy * TILT * par * k) % S) + S) % S);
      c.globalAlpha = al;
      for (let y = oy - S; y < H; y += S) for (let x = ox - S; x < W; x += S) c.drawImage(im, x, y, S, S);
    }
    c.globalAlpha = 1;
    const st = Art.spark("#cfe4ff");
    for (let i = 0; i < 54; i++) {
      const a = hash2(i, 1, 60),
        b = hash2(i, 2, 60),
        par = 0.1 + a * 0.12,
        x = (((b * W * 1.3 - this.cx * par * k) % (W * 1.1)) + W * 1.1) % (W * 1.1),
        y = (((hash2(i, 3, 60) * H * 1.3 - this.cy * TILT * par * k) % (H * 1.1)) + H * 1.1) % (H * 1.1),
        s = (1 + a * 2.4) * k;
      c.globalAlpha = 0.35 + 0.5 * Math.abs(Math.sin(this.time * (0.5 + a) + i));
      c.drawImage(st, x - s, y - s, s * 2, s * 2);
    }
    c.globalCompositeOperation = "source-over";
    c.globalAlpha = 1;
    for (let i = 0; i < 9; i++) {
      const d = hash2(i, 7, 61),
        par = 0.3 + d * 0.34,
        sW = W + 300 * k,
        sH = H + 300 * k,
        x = ((((hash2(i, 8, 61) * sW * 1.4 - this.cx * par * k) % sW) + sW) % sW) - 150 * k,
        y = ((((hash2(i, 9, 61) * sH * 1.4 - (this.cy * TILT + Math.sin(this.time * 0.4 + i) * 9) * par * k) % sH) + sH) % sH) - 150 * k,
        r = islandSpr(z, i % 3),
        s = (0.5 + d * 0.75) * k;
      c.globalAlpha = 0.5 + d * 0.4;
      c.drawImage(r.c, x - r.ax * s, y - r.ay * s, r.w * s, r.h * s);
    }
    c.globalAlpha = 1;
  }

  /* ---- names, bars, combat text ---- */
  label(text, col, size, weight = 600, sub) {
    return Art.get("L" + text + col + size + (sub || ""), () => {
      const s = Math.max(1.5, this.k),
        t = mkCanvas(4, 4).getContext("2d"),
        f1 = `${weight} ${size}px ${FONT_UI}`,
        f2 = `500 ${size * 0.82}px ${FONT_UI}`;
      t.font = f1;
      let w = t.measureText(text).width;
      if (sub) {
        t.font = f2;
        w = Math.max(w, t.measureText(sub).width);
      }
      w += 10;
      const h = size * (sub ? 2.15 : 1.35),
        c = mkCanvas(w * s, h * s),
        g = c.getContext("2d");
      g.scale(s, s);
      g.textAlign = "center";
      g.lineJoin = "round";
      g.lineWidth = 3.2;
      g.strokeStyle = "rgba(6,4,10,.85)";
      g.font = f1;
      g.strokeText(text, w / 2, size);
      g.fillStyle = col;
      g.fillText(text, w / 2, size);
      if (sub) {
        g.font = f2;
        g.strokeText(sub, w / 2, size * 1.9);
        g.fillStyle = "#b9ad97";
        g.fillText(sub, w / 2, size * 1.9);
      }
      return { c, w, h };
    });
  }
  labels(c, D, px, py) {
    const g = this.g,
      u = clamp(1 / this.zoom, 0.8, 1.45),
      put = (L, x, y) => c.drawImage(L.c, x - (L.w * u) / 2, y - L.h * u, L.w * u, L.h * u),
      bar = (x, y, w, h, v, col, back = "rgba(8,5,12,.78)") => {
        c.fillStyle = back;
        c.fillRect(x - w / 2 - 1, y - 1, w + 2, h + 2);
        c.fillStyle = col;
        c.fillRect(x - w / 2, y, w * clamp(v, 0, 1), h);
      };
    for (const d of D) {
      const o = d.o;
      if (d.t === 4 && !o.dead) {
        const top = o.ry * TILT - o.h * 1.08 - o.rz - 8;
        if (o.hp < o.max || o.id === g.tid || o.elite) {
          bar(o.rx, top, o.elite ? 56 : 36, o.elite ? 5 : 3.6, o.hp / o.max, o.elite ? (o.rare ? "#ffcf4a" : "#ff8a3a") : "#e0413a");
          if (o.elite || o.id === g.tid)
            put(this.label(`${o.name}  ${o.level}`, o.rare ? "#ffd766" : o.elite ? "#ffb07a" : "#f0d9d0", 12), o.rx, top - 2);
        }
      } else if (d.t === 3) {
        const y = o.ry * TILT - 64;
        if (o.state !== "dead") {
          put(this.label(o.name + (o.title ? " " + o.title : ""), "#bfe3ff", 11.5, 600, o.guild ? `<${o.guild}>` : ""), o.rx, y);
          if (o.hp < o.max * 0.98) bar(o.rx, y + 1, 30, 3, o.hp / o.max, "#6fd07a");
          if (o.sayT > 0) this.bubble(c, o.say, o.rx, y - 26 * u);
        }
      } else if (d.t === 12) {
        const y = o.ry * TILT - 66 - o.rz;
        if (!(o.fl & PF.vanish)) {
          put(this.label(`[Lv.${o.level}${o.asc ? "+" + o.asc : ""}] ${o.name}`, "#ffd766", 12.5, 700), o.rx, y - 6);
          bar(o.rx, y - 4, 40, 4, o.hp / o.max, o.hp / o.max > 0.35 ? "#4fd6e8" : "#ff7a5a");
          if (o.sayT > 0) this.bubble(c, o.say, o.rx, y - 26 * u);
        }
      } else if (d.t === 2)
        put(
          this.label(
            o.name === "Quest Board" ? "Keeper Ilse" : o.name,
            "#ffe2a0",
            12.5,
            700,
            o.name === "Quest Board" ? "Bounties" : o.role
          ),
          o.kx || o.x,
          (o.ky || o.y) * TILT - 62
        );
      else if (d.t === 7 && o.kind === "item" && o.land && o.item.rar >= 2)
        put(this.label(o.item.name, RARITY[o.item.rar].color, 11.5), o.x, o.y * TILT - 28);
    }
    if (g.p.sayT > 0) {
      g.p.sayT -= 1 / 60;
      this.bubble(c, g.p.say, px, py * TILT - 66);
    }
    if (g.world.kind === "reach")
      for (const z of ZONE_KEYS) {
        const w = g.world.way[z];
        if (this.vis(w.x, w.y, 60))
          put(this.label(g.c.way[z] ? "Waystone" : "Waystone (dormant)", "#8ff0dc", 11), w.x + 46, w.y * TILT - 116);
      }
    const q = g.world.kind === "reach" ? g.story() : null;
    if (q && q.kind === "craft") {
      const n = g.world.npcs[0];
      if (this.vis(n.x, n.y, 60)) put(this.label("!", "#ffd84a", 30, 800), n.x, n.y * TILT - 90 + Math.sin(this.time * 4) * 3);
    }
  }
  bubble(c, text, x, y) {
    const L = Art.get("B" + text, () => {
      const s = Math.max(1.5, this.k),
        t = mkCanvas(4, 4).getContext("2d"),
        f = `500 12.5px ${FONT_UI}`;
      t.font = f;
      const words = text.split(" "),
        lines = [""];
      for (const w of words) {
        const v = (lines[lines.length - 1] + " " + w).trim();
        if (t.measureText(v).width > 170 && lines[lines.length - 1]) lines.push(w);
        else lines[lines.length - 1] = v;
      }
      const w = Math.max(...lines.map((l) => t.measureText(l).width)) + 18,
        h = lines.length * 15 + 11,
        cv = mkCanvas((w + 4) * s, (h + 10) * s),
        g = cv.getContext("2d");
      g.scale(s, s);
      g.translate(2, 2);
      rr(g, 0, 0, w, h, 7);
      g.fillStyle = "rgba(18,13,22,.88)";
      g.fill();
      g.strokeStyle = "rgba(217,181,109,.5)";
      g.lineWidth = 1;
      g.stroke();
      poly(g, [w / 2 - 5, h, w / 2 + 5, h, w / 2, h + 6]);
      g.fillStyle = "rgba(18,13,22,.88)";
      g.fill();
      g.font = f;
      g.textAlign = "center";
      g.fillStyle = "#efe4cf";
      lines.forEach((l, i) => g.fillText(l, w / 2, 16 + i * 15));
      return { c: cv, w: w + 4, h: h + 10 };
    });
    const u = clamp(1 / this.zoom, 0.8, 1.4);
    c.drawImage(L.c, x - (L.w * u) / 2, y - L.h * u, L.w * u, L.h * u);
  }
  glyph(ch, kind) {
    return Art.get("G" + kind + ch, () => {
      const [col, line] = TXT[kind],
        s = 2,
        f = `800 40px ${FONT_UI}`,
        t = mkCanvas(4, 4).getContext("2d");
      t.font = f;
      const w = t.measureText(ch).width,
        c = mkCanvas((w + 14) * s, 56 * s),
        g = c.getContext("2d");
      g.scale(s, s);
      g.font = f;
      g.lineJoin = "round";
      g.lineWidth = 8;
      g.strokeStyle = line;
      g.strokeText(ch, 7, 42);
      const lg = g.createLinearGradient(0, 10, 0, 46);
      lg.addColorStop(0, "#ffffff");
      lg.addColorStop(0.42, col);
      lg.addColorStop(1, mixHex(col, "#000000", 0.16));
      g.fillStyle = lg;
      g.fillText(ch, 7, 42);
      return { c, w: w + 14, a: w };
    });
  }
  texts(c) {
    const F = this.g.fx,
      u = clamp(1 / this.zoom, 0.78, 1.5);
    for (const t of F.texts) {
      if (!this.vis(t.x, t.y, 60)) continue;
      const q = t.t / t.dur;
      let s = (TXT[t.kind][2] / 40) * u;
      if (t.kind === "crit") s *= q < 0.12 ? lerp(2.1, 1.15, q / 0.12) : 1.15;
      else if (q < 0.1) s *= lerp(1.4, 1, q / 0.1);
      c.globalAlpha = clamp((1 - q) * 2.6, 0, 1);
      let w = 0;
      const gl = [];
      for (const ch of t.str) {
        const v = this.glyph(ch, t.kind);
        gl.push(v);
        w += v.a;
      }
      let x = t.x - (w * s) / 2;
      const y = t.y * TILT - t.z - t.oz;
      for (const v of gl) {
        c.drawImage(v.c, x - 7 * s, y - 42 * s, v.w * s, 56 * s);
        x += v.a * s;
      }
    }
    c.globalAlpha = 1;
  }
  /* Quest direction marker and touch aim indicator. */
  pointer(c, px, py) {
    const g = this.g,
      d = g.input.drag;
    if (d && d.live) {
      const r = d.range,
        x = px + Math.cos(d.a) * r * d.k,
        y = py + Math.sin(d.a) * r * d.k;
      c.strokeStyle = "rgba(255,223,138,.55)";
      c.lineWidth = 1.6;
      c.beginPath();
      c.ellipse(px, py * TILT, r, r * TILT, 0, 0, TAU);
      c.stroke();
      this.flat(c, Art.rune("#ffdf8a", 1), x, y, 70, this.time * 2, 0.95);
    }
    if (g.tick % 20 === 0 || !this.qs) this.qs = g.questSpot();
    const q = this.qs;
    if (!q || g.sig.modal.v || g.p.state === "dead" || g.rift) {
      if (g.rift) this.qs = null;
      return;
    }
    const dx = q.x - px,
      dy = q.y - py,
      l = hyp(dx, dy);
    if (l < 210) return;
    const a = Math.atan2(dy * TILT, dx),
      R0 = 74,
      x = px + Math.cos(a) * R0,
      y = py * TILT - 22 + Math.sin(a) * R0 * 0.8,
      b = Math.sin(this.time * 4) * 3;
    c.save();
    c.translate(x + Math.cos(a) * b, y + Math.sin(a) * b);
    c.rotate(a);
    c.globalAlpha = 0.9;
    c.fillStyle = "#ffd766";
    c.strokeStyle = "rgba(20,10,4,.8)";
    c.lineWidth = 2;
    poly(c, [9, 0, -5, -7, -1, 0, -5, 7]);
    c.stroke();
    c.fill();
    c.restore();
    c.globalAlpha = 1;
  }
  get glows() {
    return this._g || (this._g = []);
  }
}
/* ---- small effect sprites ---- */
const beamSpr = (col) =>
  Art.get("beam" + col, () => {
    const c = mkCanvas(32, 128),
      g = c.getContext("2d"),
      l = g.createLinearGradient(0, 0, 0, 128);
    l.addColorStop(0, rgba(col, 0));
    l.addColorStop(1, rgba(col, 1));
    g.fillStyle = l;
    g.fillRect(0, 0, 32, 128);
    g.globalCompositeOperation = "destination-in";
    const m = g.createLinearGradient(0, 0, 32, 0);
    m.addColorStop(0, "rgba(0,0,0,0)");
    m.addColorStop(0.5, "rgba(0,0,0,1)");
    m.addColorStop(1, "rgba(0,0,0,0)");
    g.fillStyle = m;
    g.fillRect(0, 0, 32, 128);
    g.globalCompositeOperation = "lighter";
    const w = g.createLinearGradient(0, 0, 0, 128);
    w.addColorStop(0.2, "rgba(255,255,255,0)");
    w.addColorStop(1, "rgba(255,255,255,.75)");
    g.fillStyle = w;
    g.fillRect(14, 0, 4, 128);
    return c;
  });
const slashSpr = (col) =>
  Art.get("slash" + col, () => {
    const n = 256,
      c = mkCanvas(n, n),
      g = c.getContext("2d"),
      m = n / 2;
    const cres = (r0, r1, a0, a1, fill) => {
      g.beginPath();
      for (let i = 0; i <= 28; i++) {
        const a = lerp(a0, a1, i / 28);
        g[i ? "lineTo" : "moveTo"](m + Math.cos(a) * r1, m + Math.sin(a) * r1);
      }
      for (let i = 28; i >= 0; i--) {
        const t = i / 28,
          a = lerp(a0, a1, t),
          r = lerp(r1, r0, Math.pow(Math.sin(t * Math.PI), 0.7) * (0.35 + t * 0.65));
        g.lineTo(m + Math.cos(a) * r, m + Math.sin(a) * r);
      }
      g.closePath();
      g.fillStyle = fill;
      g.fill();
    };
    const grad = (a) => {
      const l = g.createLinearGradient(m, 10, m, n - 10);
      l.addColorStop(0, rgba(col, 0));
      l.addColorStop(0.55, rgba(col, a * 0.75));
      l.addColorStop(1, rgba(col, a));
      return l;
    };
    cres(52, 124, -1.35, 1.25, grad(0.35));
    cres(78, 120, -1.25, 1.2, grad(0.75));
    const w = g.createLinearGradient(m, 20, m, n - 20);
    w.addColorStop(0, "rgba(255,255,255,0)");
    w.addColorStop(1, "rgba(255,255,255,.95)");
    cres(101, 119, -1.1, 1.18, w);
    return c;
  });
const crescentSpr = (col) =>
  Art.get("cres" + col, () => {
    const n = 192,
      c = mkCanvas(n, n),
      g = c.getContext("2d"),
      m = n / 2;
    for (const [w, a, q] of [
      [46, 0.28, col],
      [30, 0.7, col],
      [12, 1, "#ffffff"],
    ]) {
      g.beginPath();
      g.moveTo(m - 6, 14);
      g.quadraticCurveTo(m + 92, m, m - 6, n - 14);
      g.quadraticCurveTo(m + 92 - w * 1.8, m, m - 6, 14);
      g.fillStyle = rgba(q, a);
      g.fill();
    }
    return c;
  });
const bladeSpr = () =>
  Art.get("blade", () =>
    Art.bake(
      18,
      62,
      9,
      31,
      (g) => {
        const l = g.createLinearGradient(0, -30, 0, 28);
        l.addColorStop(0, "#fff");
        l.addColorStop(0.5, "#a8c4ff");
        l.addColorStop(1, "rgba(90,120,255,.2)");
        g.fillStyle = l;
        poly(g, [0, -30, 5, -18, 4, 14, 0, 26, -4, 14, -5, -18]);
        g.fill();
        g.fillStyle = "rgba(200,220,255,.9)";
        g.fillRect(-7, 12, 14, 2.4);
      },
      null,
      2
    )
  );
const knifeSpr = (col) =>
  Art.get("knife" + col, () =>
    Art.bake(
      12,
      30,
      6,
      15,
      (g) => {
        g.fillStyle = "#ffffff";
        poly(g, [0, -14, 3, -5, 2, 4, -2, 4, -3, -5]);
        g.fill();
        g.fillStyle = col;
        poly(g, [0, -14, 3, -5, 2, 4, 0, 4]);
        g.fill();
        g.fillStyle = "#4a3a6a";
        g.fillRect(-1.4, 4, 2.8, 8);
        g.fillStyle = col;
        g.fillRect(-4, 3, 8, 2);
      },
      null,
      2
    )
  );
const flameSpr = () =>
  Art.get("flame", () => {
    const c = mkCanvas(64, 96),
      g = c.getContext("2d");
    [
      ["rgba(255,80,16,.55)", 1],
      ["rgba(255,150,40,.8)", 0.72],
      ["rgba(255,236,170,.95)", 0.4],
    ].forEach(([f, k]) => {
      g.fillStyle = f;
      g.beginPath();
      g.moveTo(32, 90 - 84 * k);
      g.bezierCurveTo(32 + 12 * k, 90 - 52 * k, 32 + 29 * k, 90 - 40 * k, 32 + 24 * k, 90 - 16 * k);
      g.quadraticCurveTo(32 + 14 * k, 92, 32, 92);
      g.quadraticCurveTo(32 - 14 * k, 92, 32 - 24 * k, 90 - 16 * k);
      g.bezierCurveTo(32 - 29 * k, 90 - 38 * k, 32 - 9 * k, 90 - 48 * k, 32, 90 - 84 * k);
      g.fill();
    });
    return c;
  });
const swirlSpr = () =>
  Art.get("swirl", () => {
    const n = 256,
      c = mkCanvas(n, n),
      g = c.getContext("2d");
    g.translate(128, 128);
    const r = g.createRadialGradient(0, 0, 4, 0, 0, 126);
    r.addColorStop(0, "rgba(255,240,255,.95)");
    r.addColorStop(0.2, "rgba(230,140,255,.7)");
    r.addColorStop(0.6, "rgba(110,50,210,.45)");
    r.addColorStop(1, "rgba(50,20,130,0)");
    g.fillStyle = r;
    g.beginPath();
    g.arc(0, 0, 126, 0, TAU);
    g.fill();
    g.lineCap = "round";
    for (let a = 0; a < 5; a++) {
      g.beginPath();
      for (let i = 0; i < 60; i++) {
        const t = i / 59,
          q = (a / 5) * TAU + t * 3.6,
          d = 8 + t * 110;
        g[i ? "lineTo" : "moveTo"](Math.cos(q) * d, Math.sin(q) * d);
      }
      g.strokeStyle = "rgba(240,180,255,.5)";
      g.lineWidth = 9;
      g.stroke();
      g.strokeStyle = "rgba(255,240,255,.7)";
      g.lineWidth = 2.4;
      g.stroke();
    }
    return c;
  });
const shellSpr = (col) =>
  Art.get("shell" + col, () => {
    const c = mkCanvas(128, 128),
      g = c.getContext("2d"),
      r = g.createRadialGradient(64, 64, 30, 64, 64, 62);
    r.addColorStop(0, rgba(col, 0));
    r.addColorStop(0.75, rgba(col, 0.22));
    r.addColorStop(0.94, rgba(col, 0.9));
    r.addColorStop(1, rgba(col, 0));
    g.fillStyle = r;
    g.fillRect(0, 0, 128, 128);
    g.fillStyle = "rgba(255,255,255,.35)";
    g.beginPath();
    g.ellipse(42, 36, 14, 7, -0.7, 0, TAU);
    g.fill();
    return c;
  });
const crackSpr = () =>
  Art.get("crackd", () => {
    const c = mkCanvas(256, 256),
      g = c.getContext("2d"),
      q = seeded(12);
    g.translate(128, 128);
    g.lineCap = "round";
    const L = [];
    for (let i = 0; i < 11; i++) {
      let a = (i / 11) * TAU + q() * 0.4,
        x = 0,
        y = 0;
      const p = [[0, 0]];
      for (let k = 0; k < 5; k++) {
        a += (q() - 0.5) * 0.7;
        const d = 14 + q() * 15;
        x += Math.cos(a) * d;
        y += Math.sin(a) * d;
        p.push([x, y]);
      }
      L.push(p);
    }
    for (const [w, s] of [
      [9, "rgba(6,3,10,.8)"],
      [3, "rgba(255,160,80,.55)"],
    ])
      for (const p of L)
        for (let k = 1; k < p.length; k++) {
          g.strokeStyle = s;
          g.lineWidth = w * (1 - k / 6);
          g.beginPath();
          g.moveTo(...p[k - 1]);
          g.lineTo(...p[k]);
          g.stroke();
        }
    return c;
  });
const leafSpr = () =>
  Art.get("leafs", () => {
    const c = mkCanvas(24, 24),
      g = c.getContext("2d");
    g.fillStyle = "#a8873a";
    g.beginPath();
    g.ellipse(12, 12, 10, 4.4, 0.6, 0, TAU);
    g.fill();
    return c;
  });
const ashSpr = () =>
  Art.get("ashs", () => {
    const c = mkCanvas(12, 12),
      g = c.getContext("2d");
    g.fillStyle = "#cfc4ba";
    g.beginPath();
    g.ellipse(6, 6, 4.6, 3, 0.5, 0, TAU);
    g.fill();
    return c;
  });
const tileNoise = (n, f0, seed, fn) => {
  const c = mkCanvas(n, n),
    g = c.getContext("2d"),
    im = g.createImageData(n, n),
    d = im.data;
  const N = (x, y, P, s) => {
    const fx0 = (x * P) / n,
      fy0 = (y * P) / n,
      xi = Math.floor(fx0),
      yi = Math.floor(fy0);
    let u = fx0 - xi,
      v = fy0 - yi;
    u = u * u * (3 - 2 * u);
    v = v * v * (3 - 2 * v);
    const H = (a, b) => hash2(a % P, b % P, s);
    return lerp(lerp(H(xi, yi), H(xi + 1, yi), u), lerp(H(xi, yi + 1), H(xi + 1, yi + 1), u), v);
  };
  for (let y = 0; y < n; y++)
    for (let x = 0; x < n; x++) {
      let v = 0,
        a = 0.5,
        P = f0;
      for (let o = 0; o < 4; o++) {
        v += N(x, y, P, seed + o) * a;
        a *= 0.5;
        P *= 2;
      }
      fn(d, (y * n + x) * 4, v / 0.9375);
    }
  g.putImageData(im, 0, 0);
  return c;
};
const fogSpr = (col) =>
  Art.get("fog" + col, () => {
    const q = hex(col);
    return tileNoise(192, 4, 71, (d, o, v) => {
      const a = smooth(0.42, 0.82, v);
      d[o] = q[0];
      d[o + 1] = q[1];
      d[o + 2] = q[2];
      d[o + 3] = a * 235;
    });
  });
const nebulaSpr = (a, b) =>
  Art.get("neb" + a + b, () => {
    const p = hex(a),
      q = hex(b);
    return tileNoise(192, 3, 133, (d, o, v) => {
      const t = smooth(0.35, 0.75, v),
        u = smooth(0.4, 0.85, v);
      for (let i = 0; i < 3; i++) d[o + i] = lerp(q[i], p[i], t);
      d[o + 3] = u * 190;
    });
  });
const raySpr = () =>
  Art.get("ray", () => {
    const c = mkCanvas(128, 128),
      g = c.getContext("2d"),
      l = g.createLinearGradient(0, 0, 0, 128);
    l.addColorStop(0, "rgba(255,240,190,.9)");
    l.addColorStop(1, "rgba(255,240,190,0)");
    g.fillStyle = l;
    poly(g, [70, 0, 104, 0, 60, 128, 4, 128]);
    g.fill();
    poly(g, [112, 0, 124, 0, 96, 128, 74, 128]);
    g.fill();
    return c;
  });
const grassSpr = () =>
  Art.get("grassS", () =>
    [0, 1, 2, 3].map((i) =>
      Art.bake(30, 30, 15, 27, (g) => {
        const q = seeded(40 + i),
          P = TUFT[i === 3 ? 1 : 0];
        for (let k = 0; k < 10; k++) {
          const a = (k / 9 - 0.5) * 1.5 + (q() - 0.5) * 0.3,
            h = 11 + q() * 11;
          g.strokeStyle = P[Math.floor(q() * 4)];
          g.lineWidth = 1.5;
          g.beginPath();
          g.moveTo((k - 5) * 1.1, 0);
          g.quadraticCurveTo(Math.sin(a) * h * 0.4 + (k - 5), -h * 0.7, Math.sin(a) * h + (k - 5) * 0.8, -Math.cos(a) * h);
          g.stroke();
        }
        if (i === 1) {
          g.fillStyle = "#e6c8ff";
          g.beginPath();
          g.arc(3, -19, 1.8, 0, TAU);
          g.arc(-5, -16, 1.5, 0, TAU);
          g.fill();
        }
      })
    )
  );
const islandSpr = (z, v) =>
  Art.get("isl" + z + v, () =>
    Art.bake(
      150,
      150,
      75,
      40,
      (g) => {
        const q = seeded(70 + v),
          cols =
            z === "ash"
              ? ["#1a0f12", "#2c1a1c", "#43292a", "#5e3c38"]
              : z === "cavern"
                ? ["#151030", "#221a48", "#332a66", "#4d4090"]
                : ["#101a22", "#1a2a33", "#284148", "#3c5c5a"],
          w = 34 + q() * 24;
        g.fillStyle = cols[1];
        g.beginPath();
        g.moveTo(-w, 0);
        for (let i = 0; i <= 8; i++) {
          const t = i / 8;
          g.lineTo(lerp(-w, w, t), Math.sin(t * Math.PI) * (52 + q() * 44));
        }
        g.lineTo(w, 0);
        g.closePath();
        g.fill();
        g.fillStyle = cols[0];
        g.beginPath();
        g.moveTo(w * 0.1, 4);
        g.lineTo(w, 0);
        for (let i = 8; i >= 4; i--) {
          const t = i / 8;
          g.lineTo(lerp(-w, w, t), Math.sin(t * Math.PI) * 50);
        }
        g.fill();
        g.fillStyle = cols[3];
        g.beginPath();
        g.ellipse(0, 0, w, w * 0.32, 0, 0, TAU);
        g.fill();
        g.fillStyle = cols[2];
        g.beginPath();
        g.ellipse(4, 2, w * 0.8, w * 0.22, 0, 0, TAU);
        g.fill();
        if (z === "cavern") {
          crystalShape(g, -8, 0, -0.2, 28, 5, PAL.crys[1]);
          crystalShape(g, 6, 1, 0.3, 20, 4, PAL.crys[0]);
        } else
          for (let i = 0; i < 3; i++) {
            const x = (q() - 0.5) * w;
            g.fillStyle = cols[1];
            poly(g, [x - 7, 0, x, -24 - q() * 14, x + 7, 0]);
            g.fill();
          }
      },
      null,
      1.5
    )
  );
const chestArt = (open) =>
  Art.get("chest" + open, () =>
    Art.bake(
      80,
      80,
      40,
      66,
      (g) => {
        const w = 24,
          wood = (y, h, a, b) => {
            const l = g.createLinearGradient(0, y, 0, y + h);
            l.addColorStop(0, a);
            l.addColorStop(1, b);
            return l;
          };
        if (open) {
          g.fillStyle = wood(-52, 26, "#6b4530", "#38211a");
          g.beginPath();
          g.moveTo(-w, -27);
          g.lineTo(-w + 3, -50);
          g.quadraticCurveTo(0, -58, w - 3, -50);
          g.lineTo(w, -27);
          g.fill();
          g.strokeStyle = "#d9b56d";
          g.lineWidth = 2.6;
          g.stroke();
          g.fillStyle = "#1c0f0c";
          g.fillRect(-w, -30, w * 2, 8);
          g.fillStyle = "#ffd766";
          for (let i = 0; i < 9; i++) {
            g.beginPath();
            g.ellipse(-19 + i * 4.8, -25 - (i % 3) * 2, 4.4, 2.8, 0, 0, TAU);
            g.fill();
          }
        }
        g.fillStyle = wood(-24, 26, "#7d5238", "#3e261b");
        g.fillRect(-w, -24, w * 2, 25);
        if (!open) {
          g.fillStyle = wood(-44, 22, "#94643f", "#5a3826");
          g.beginPath();
          g.moveTo(-w - 1, -23);
          g.quadraticCurveTo(-w - 1, -43, 0, -43);
          g.quadraticCurveTo(w + 1, -43, w + 1, -23);
          g.fill();
        }
        g.strokeStyle = "#d9b56d";
        g.lineWidth = 3;
        g.strokeRect(-w, -24, w * 2, 25);
        [-13, 13].forEach((x) => {
          g.beginPath();
          g.moveTo(x, 1);
          g.lineTo(x, open ? -24 : -40);
          g.stroke();
        });
        g.fillStyle = "#e8c67f";
        rr(g, -5, -29, 10, 13, 2);
        g.fill();
        g.fillStyle = "#2a1a12";
        g.beginPath();
        g.arc(0, -24, 2, 0, TAU);
        g.fill();
      },
      { rim: "#ffe6b0", rimA: 0.5, line: "rgba(8,6,12,.85)", ao: 0.25 }
    )
  );

const mistSpr = (col) =>
  Art.get("mist" + col, () => {
    const c = mkCanvas(192, 192),
      g = c.getContext("2d");
    g.drawImage(fogSpr(col), 0, 0);
    g.globalCompositeOperation = "destination-in";
    const l = g.createLinearGradient(0, 0, 0, 192);
    l.addColorStop(0, "rgba(0,0,0,0)");
    l.addColorStop(0.5, "rgba(0,0,0,1)");
    l.addColorStop(1, "rgba(0,0,0,0)");
    g.fillStyle = l;
    g.fillRect(0, 0, 192, 192);
    return c;
  });
/* ---- Animated title screen: seven parallax layers, drifting mist, a tear in the sky ---- */
Object.assign(View.prototype, {
  buildTitle() {
    const w = this.w,
      h = this.h,
      s = Math.min(1.5, this.dpr),
      pad = 90,
      W = w + pad * 2,
      mk = (f) => {
        const c = mkCanvas(W * s, h * s),
          g = c.getContext("2d");
        g.scale(s, s);
        g.lineJoin = g.lineCap = "round";
        f(g);
        return c;
      },
      hz = h * (w < h ? 0.44 : 0.6),
      T0 = { w, h, W, pad, hz, em: [] },
      cx = W / 2;
    T0.rx = cx + (w > h ? w * 0.0 : 0);
    T0.ry = hz - h * 0.22;
    T0.sky = mk((g) => {
      const l = g.createLinearGradient(0, 0, 0, hz + h * 0.08);
      l.addColorStop(0, "#080716");
      l.addColorStop(0.35, "#1b1236");
      l.addColorStop(0.66, "#4a2350");
      l.addColorStop(0.86, "#a4474a");
      l.addColorStop(1, "#f0a060");
      g.fillStyle = l;
      g.fillRect(0, 0, W, h);
      const q = seeded(9);
      for (let i = 0; i < 170; i++) {
        const y = q() * hz * 0.8;
        g.globalAlpha = (1 - y / hz) * (0.25 + q() * 0.75);
        g.fillStyle = q() < 0.2 ? "#ffd9b0" : "#dfe8ff";
        g.beginPath();
        g.arc(q() * W, y, 0.5 + q() * 1.1, 0, TAU);
        g.fill();
      }
      g.globalAlpha = 1;
    });
    const ridge = (seed, base, amp, col, top, f = 0.004) =>
      mk((g) => {
        const pts = [];
        for (let x = 0; x <= W + 6; x += 5) pts.push([x, base - amp * (fbm(x * f + seed, seed, seed, 4) * 1.6 - 0.35)]);
        const l = g.createLinearGradient(0, base - amp, 0, base + amp * 0.5);
        l.addColorStop(0, top);
        l.addColorStop(1, col);
        g.fillStyle = l;
        g.beginPath();
        g.moveTo(0, h);
        pts.forEach((p) => g.lineTo(p[0], p[1]));
        g.lineTo(W, h);
        g.fill();
        g.strokeStyle = "rgba(255,190,150,.22)";
        g.lineWidth = 1.4;
        g.beginPath();
        pts.forEach((p, i) => g[i ? "lineTo" : "moveTo"](p[0], p[1]));
        g.stroke();
      });
    T0.far = ridge(3, hz + 8, h * 0.16, "#7a3a55", "#3a2150");
    T0.mid = ridge(11, hz + 34, h * 0.12, "#40203f", "#221438", 0.006);
    T0.keep = mk((g) => {
      const y0 = hz + 46,
        u = Math.min(1.15, Math.max(0.62, h / 820)),
        q = seeded(5);
      const tower = (x, w1, t, roof) => {
        x = cx + x * u;
        w1 *= u;
        t *= u;
        const l = g.createLinearGradient(x - w1, 0, x + w1, 0);
        l.addColorStop(0, "#2b1838");
        l.addColorStop(1, "#120a1e");
        g.fillStyle = l;
        g.fillRect(x - w1, y0 - t, w1 * 2, t + 60);
        if (roof) {
          g.fillStyle = "#170d24";
          poly(g, [x - w1 * 1.35, y0 - t, x, y0 - t - w1 * 3.1, x + w1 * 1.35, y0 - t]);
          g.fill();
          g.strokeStyle = "rgba(255,170,130,.4)";
          g.lineWidth = 1;
          g.beginPath();
          g.moveTo(x - w1 * 1.35, y0 - t);
          g.lineTo(x, y0 - t - w1 * 3.1);
          g.stroke();
        } else {
          g.fillStyle = "#170d24";
          for (let i = -1; i <= 1; i++) g.fillRect(x + i * w1 * 0.8 - 3 * u, y0 - t - 7 * u, 6 * u, 8 * u);
        }
        g.fillStyle = "#ffbf66";
        for (let i = 0; i < t / 34; i++)
          if (q() < 0.55) {
            g.globalAlpha = 0.5 + q() * 0.5;
            g.fillRect(x - w1 * 0.3 + (q() - 0.5) * w1, y0 - t + 12 * u + i * 24 * u, 2.6 * u, 6 * u);
          }
        g.globalAlpha = 1;
        g.strokeStyle = "rgba(255,160,120,.3)";
        g.beginPath();
        g.moveTo(x - w1, y0 - t);
        g.lineTo(x - w1, y0);
        g.stroke();
      };
      [
        [-196, 13, 70, 1],
        [-150, 20, 104, 0],
        [-104, 12, 146, 1],
        [-58, 24, 128, 0],
        [-16, 15, 216, 1],
        [30, 27, 158, 0],
        [76, 13, 184, 1],
        [122, 21, 112, 0],
        [166, 12, 84, 1],
        [210, 17, 58, 0],
      ].forEach((a) => tower(...a));
      g.fillStyle = "#150c20";
      g.fillRect(cx - 236 * u, y0 - 42 * u, 480 * u, 110);
      for (let i = 0; i < 24; i++) g.fillRect(cx - 236 * u + i * 20 * u, y0 - 50 * u, 11 * u, 10 * u);
    });
    const forest = (seed, base, ht, n, col, rim) =>
      mk((g) => {
        const q = seeded(seed);
        g.fillStyle = col;
        g.fillRect(0, base - 3, W, h);
        for (let i = 0; i < n; i++) {
          const x = ((i + q()) / n) * W,
            t = ht * (0.55 + q() * 0.75),
            b = base + q() * 8,
            w1 = t * 0.24;
          g.fillStyle = col;
          g.beginPath();
          g.moveTo(x, b - t);
          for (let k = 1; k <= 6; k++) {
            const yy = b - t + (t * k) / 6,
              ww = (w1 * k) / 6;
            g.lineTo(x + ww, yy);
            g.lineTo(x + ww * 0.55, yy - 1);
          }
          g.lineTo(x - w1 * 0.55, b);
          for (let k = 6; k >= 1; k--) {
            const yy = b - t + (t * k) / 6,
              ww = (w1 * k) / 6;
            g.lineTo(x - ww, yy);
            g.lineTo(x - ww * 0.55, yy - t / 6);
          }
          g.closePath();
          g.fill();
          if (rim) {
            g.strokeStyle = rim;
            g.lineWidth = 0.8;
            g.beginPath();
            g.moveTo(x, b - t);
            g.lineTo(x - w1 * 0.7, b - t * 0.3);
            g.stroke();
          }
        }
      });
    T0.f1 = forest(21, hz + h * 0.085, h * 0.085, Math.round(W / 13), "#1c1130", "rgba(255,170,130,.16)");
    T0.f2 = forest(33, hz + h * 0.17, h * 0.15, Math.round(W / 26), "#110a20", "rgba(200,150,255,.1)");
    T0.near = mk((g) => {
      const q = seeded(8);
      g.fillStyle = "#08050f";
      g.beginPath();
      g.moveTo(0, h);
      g.lineTo(0, h * 0.86);
      for (let x = 0; x <= W; x += 24) g.lineTo(x, h * 0.9 - Math.pow(Math.abs(x / W - 0.5) * 2, 2) * h * 0.07 + (q() - 0.5) * 8);
      g.lineTo(W, h);
      g.fill();
      const big = (x, sgn, k) => {
        branch(g, q, x, h * 0.95, -1.57 - sgn * 0.12, h * 0.2 * k, 26 * k, 5, "#08050f");
        g.fillStyle = "#08050f";
        poly(g, [x - 40 * k, h, x - 12 * k, h * 0.8, x + 12 * k, h * 0.8, x + 42 * k, h]);
        g.fill();
      };
      if (w > 720) {
        big(pad + w * 0.04, 1, 1.15);
        big(pad + w * 0.965, -1, 1.25);
      }
      for (let i = 0; i < 80; i++) {
        const x = q() * W,
          y = h * 0.92 - Math.pow(Math.abs(x / W - 0.5) * 2, 2) * h * 0.07;
        g.strokeStyle = "#08050f";
        g.lineWidth = 2;
        g.beginPath();
        g.moveTo(x, y + 8);
        g.quadraticCurveTo(x + 3, y - 8, x + (q() - 0.5) * 18, y - 14 - q() * 16);
        g.stroke();
      }
    });
    return T0;
  },
  drawTitle(dt) {
    const T0 = this.title || (this.title = this.buildTitle()),
      c = this.ctx,
      g = this.g,
      k = this.dpr,
      t = this.time,
      { w, h, W, pad, hz } = T0,
      mx = g.touch ? Math.sin(t * 0.22) * 0.5 : g.input.mx / w - 0.5,
      my = g.touch ? Math.cos(t * 0.17) * 0.3 : g.input.my / h - 0.5;
    this.tmx = damp(this.tmx || 0, clamp(mx, -0.6, 0.6), 3, dt);
    this.tmy = damp(this.tmy || 0, clamp(my, -0.6, 0.6), 3, dt);
    const lay = (im, d) => c.drawImage(im, -pad - this.tmx * d, -this.tmy * d * 0.35, W, h),
      fog = (y, H, a, sp, col) => {
        const im = mistSpr(col),
          S = Math.max(w, 700) * 1.1;
        c.globalCompositeOperation = "lighter";
        c.globalAlpha = a;
        const o = (((t * sp) % S) + S) % S;
        for (let x = o - S; x < w; x += S) c.drawImage(im, x, y, S + 1, H);
        c.globalAlpha = 1;
        c.globalCompositeOperation = "source-over";
      };
    c.setTransform(k, 0, 0, k, 0, 0);
    c.globalAlpha = 1;
    c.globalCompositeOperation = "source-over";
    lay(T0.sky, 5);
    const rx = T0.rx - pad - this.tmx * 9,
      ry = T0.ry - this.tmy * 4,
      S = Math.min(w, h * 1.2) * 0.3,
      pu = 1 + Math.sin(t * 0.9) * 0.05;
    c.globalCompositeOperation = "lighter";
    const im = swirlSpr();
    c.globalAlpha = 0.5;
    c.drawImage(Art.glow("#b85aff"), rx - S * 2.1, ry - S * 1.5, S * 4.2, S * 3);
    c.save();
    c.translate(rx, ry);
    c.rotate(0.22);
    c.scale(0.3 * pu, 1.02 * pu);
    for (let i = 0; i < 3; i++) {
      c.save();
      c.rotate(t * (0.12 + i * 0.09) * (i % 2 ? -1 : 1));
      c.globalAlpha = 0.6 - i * 0.12;
      const r = S * (1.12 - i * 0.22);
      c.drawImage(im, -r, -r, r * 2, r * 2);
      c.restore();
    }
    c.restore();
    c.save();
    c.translate(rx, ry);
    c.rotate(0.22);
    c.globalAlpha = 0.95;
    c.drawImage(Art.glow("#ffe6ff"), -S * 0.075, -S * 0.92, S * 0.15, S * 1.84);
    c.restore();
    if (R() < dt * 0.35)
      this.bolt = {
        t: 0,
        p: Array.from({ length: 9 }, (_, i) => [
          rx + (R() - 0.5) * 60 + (R() - 0.5) * i * 26,
          ry + S * 0.4 + (i * (hz - ry - S * 0.4)) / 8,
        ]),
      };
    if (this.bolt) {
      const b = this.bolt;
      b.t += dt;
      if (b.t > 0.32) this.bolt = null;
      else {
        c.strokeStyle = "#f0c8ff";
        for (const [lw, a] of [
          [7, 0.2],
          [2, 0.9],
        ]) {
          c.globalAlpha = a * (1 - b.t / 0.32);
          c.lineWidth = lw;
          c.beginPath();
          b.p.forEach((q, i) => c[i ? "lineTo" : "moveTo"](q[0], q[1]));
          c.stroke();
        }
      }
    }
    c.globalAlpha = 1;
    c.globalCompositeOperation = "source-over";
    lay(T0.far, 11);
    fog(hz - h * 0.05, h * 0.16, 0.16, 7, "#ff9a7a");
    lay(T0.mid, 18);
    lay(T0.keep, 25);
    c.globalCompositeOperation = "lighter";
    c.globalAlpha = 0.34 + Math.sin(t * 1.3) * 0.05;
    c.drawImage(Art.glow("#ffb84a"), rx - S * 0.95, hz - S * 0.42, S * 1.9, S * 1.0);
    c.globalCompositeOperation = "source-over";
    c.globalAlpha = 1;
    fog(hz + h * 0.0, h * 0.16, 0.2, -11, "#c88aff");
    lay(T0.f1, 34);
    fog(hz + h * 0.07, h * 0.2, 0.17, 15, "#8a9aff");
    lay(T0.f2, 50);
    fog(hz + h * 0.18, h * 0.3, 0.13, -19, "#b07aff");
    lay(T0.near, 78);
    const E = T0.em;
    if (E.length < 46 && R() < dt * 16) E.push({ x: R() * w, y: h + 6, v: 16 + R() * 34, s: 1.4 + R() * 3, p: R() * 9, l: 0 });
    c.globalCompositeOperation = "lighter";
    const sp = Art.spark("#ffb04a");
    for (let i = E.length - 1; i >= 0; i--) {
      const e = E[i];
      e.l += dt;
      e.y -= e.v * dt;
      e.x += Math.sin(t * 0.8 + e.p) * 13 * dt;
      if (e.y < h * 0.1 || e.l > 22) {
        E.splice(i, 1);
        continue;
      }
      c.globalAlpha = clamp(e.l, 0, 1) * clamp((e.y - h * 0.1) / (h * 0.4), 0, 1) * (0.6 + Math.sin(t * 5 + e.p) * 0.3);
      c.drawImage(sp, e.x - e.s, e.y - e.s, e.s * 2, e.s * 2);
    }
    c.globalCompositeOperation = "source-over";
    c.globalAlpha = 0.85;
    c.drawImage(this.vignette("#05030a"), 0, 0, w, h);
    c.globalAlpha = 1;
  },
});

/* ============================ 12. INTERFACE ================================ */

const CSS = `
.gl{--gold:#d9b56d;--gold2:#8f7340;--ink:#efe4cf;--mut:#b0a38c;--pan:rgba(17,12,20,.9);--pan2:rgba(40,30,42,.62);--ln:rgba(217,181,109,.3);--bad:#ff7a6a;--good:#86e29a;--st:env(safe-area-inset-top,0px);--sb:env(safe-area-inset-bottom,0px);--sl:env(safe-area-inset-left,0px);--sr:env(safe-area-inset-right,0px);
 position:fixed;inset:0;overflow:hidden;background:#0b0810;color:var(--ink);text-align:left;letter-spacing:normal;font:500 15px/1.35 "Alegreya Sans","Gill Sans","Trebuchet MS",sans-serif;font-variant-numeric:lining-nums;touch-action:none;-webkit-user-select:none;user-select:none;-webkit-touch-callout:none;-webkit-tap-highlight-color:transparent;overscroll-behavior:none;color-scheme:dark}
.gl *{box-sizing:border-box;min-width:0}
.gl canvas.g-cv{position:absolute;inset:0;width:100%;height:100%;display:block;touch-action:none;outline:none}
:where(.gl) button{font:inherit;color:inherit;background:none;border:0;padding:0;border-radius:0;letter-spacing:inherit;cursor:pointer;touch-action:manipulation;-webkit-user-select:none;user-select:none}
.gl button:focus-visible,.gl input:focus-visible,.gl textarea:focus-visible{outline:2px solid #ffe0a0;outline-offset:2px}
:where(.gl) :is(h1,h2,h3){margin:0;font-family:"Grenze Gotisch","Palatino Linotype",Palatino,Georgia,serif;font-weight:600;line-height:1.05}
:where(.gl) p{margin:0}
.g-scroll{overflow-y:auto;-webkit-overflow-scrolling:touch;touch-action:pan-y;overscroll-behavior:contain;scrollbar-width:thin;scrollbar-color:var(--gold2) transparent}
.g-pan{background:var(--pan);border:1px solid var(--ln);box-shadow:inset 0 0 0 3px rgba(9,6,12,.85),inset 0 0 0 4px rgba(217,181,109,.13),0 18px 50px rgba(0,0,0,.55);border-radius:6px}
.g-btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:40px;padding:7px 16px!important;border-radius:5px;border:1px solid var(--gold2)!important;background:linear-gradient(#4a3826,#2b2019)!important;color:#ffe9bf!important;font-weight:700!important;text-shadow:0 1px 2px #000;box-shadow:inset 0 1px 0 rgba(255,230,170,.2),0 2px 8px rgba(0,0,0,.4)}
.g-btn:hover{background:linear-gradient(#5d4730,#35271d)!important}.g-btn:active{transform:translateY(1px)}
.g-btn[disabled]{opacity:.45;cursor:default;filter:none}
.g-btn.pri{background:linear-gradient(#e7bd68,#a8742c)!important;color:#23140a!important;border-color:#ffe2a0!important;text-shadow:0 1px 0 rgba(255,240,200,.5)}
.g-btn.pri:hover{background:linear-gradient(#f4cf80,#b9833a)!important}
.g-btn.sm{min-height:34px;padding:4px 11px!important;font-size:14px}
.g-btn.bad{background:linear-gradient(#5c2323,#331214)!important;border-color:#a8504a!important;color:#ffd6cf!important}
.g-pill b{display:none}.g-dotm{width:12px;height:12px;border-radius:50%;background:#4fe3f5;border:2px solid #ffd766;flex:none}.g-dotm.me{background:#fff}
.g-map button.g-mm8{padding:0;border:0;background:none;width:36px;height:36px;display:grid;place-items:center;overflow:visible;z-index:2}.g-mm8 i{width:13px;height:13px;border-radius:50%;background:#4fe3f5;border:2px solid #ffd766;box-shadow:0 0 10px #4fe3f5}.g-mm8.on i{transform:scale(1.35)}.g-mm8 span{position:absolute;top:28px;left:50%;transform:translateX(-50%);font-size:12px;font-weight:700;color:#c9f8ff;text-shadow:0 1px 3px #000,0 0 4px #000;white-space:nowrap;pointer-events:none}
/* title */
.g-have{justify-self:center;align-self:center;padding:6px 12px;color:#ffe0ae;font-weight:700;text-decoration:underline;text-underline-offset:3px;text-shadow:0 1px 6px #000}
.g-title{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:space-between;padding:calc(18px + var(--st)) calc(16px + var(--sr)) calc(18px + var(--sb)) calc(16px + var(--sl));pointer-events:none}
.g-title>*{pointer-events:auto}
.g-logo{text-align:center;pointer-events:none;margin-top:clamp(30px,6vh,70px)}
.g-logo h1{font-size:clamp(66px,13vw,148px);font-weight:600;color:#ffeccb;text-shadow:0 0 34px rgba(255,150,70,.55),0 3px 0 #5a2a1c,0 6px 22px rgba(0,0,0,.8);line-height:.86}
.g-logo p{font-size:clamp(15px,1.9vw,20px);color:#ffdcb4;text-shadow:0 1px 6px #000,0 0 12px #000;margin-top:8px}
.g-corner{position:absolute;top:calc(12px + var(--st));right:calc(12px + var(--sr));display:flex;gap:8px;align-items:center}
.g-pick{width:min(820px,100%);display:flex;flex-direction:column;gap:10px}
.g-pick h2{font-size:26px;text-align:center;color:#ffe6bd;text-shadow:0 2px 8px #000}
.g-cards{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}
.g-card{position:relative;display:flex!important;flex-direction:column;align-items:center;padding:0 4px 9px!important;border-radius:7px;border:1px solid rgba(217,181,109,.34)!important;background:linear-gradient(rgba(26,17,30,.38),rgba(12,8,16,.86))!important;overflow:hidden;transition:transform .18s,border-color .18s,box-shadow .18s}
.g-card canvas{width:100%;height:clamp(104px,21vh,190px);display:block}
.g-card b{font:600 clamp(19px,2.6vw,27px)/1 "Grenze Gotisch",Palatino,Georgia,serif}
.g-card small{font-size:13px;color:var(--mut)}
.g-card.on{border-color:#ffdf9a!important;box-shadow:0 0 0 1px #ffdf9a,0 0 34px var(--cc);transform:translateY(-4px)}
.g-det{padding:13px 16px 14px;display:grid;grid-template-columns:minmax(0,1fr) auto;gap:10px 18px;align-items:center}
.g-det p{color:#e6d9c1;font-size:16px}
.g-abs{display:flex;gap:6px;margin-top:9px;flex-wrap:wrap}
.g-abs img{width:36px;height:36px;border-radius:5px;border:1px solid var(--gold2)}
.g-go{display:flex;flex-direction:column;gap:8px;width:226px}
.g-go .g-btn{min-height:52px;font-size:19px}
.g-in{width:100%;height:40px;border-radius:5px;border:1px solid var(--gold2);background:rgba(8,5,12,.75);color:var(--ink);font:500 16px "Alegreya Sans","Gill Sans",sans-serif;padding:0 11px;-webkit-user-select:text;user-select:text}
.g-in::placeholder{color:#857a69}
/* pills, icon buttons */
.g-pill{display:inline-flex!important;align-items:center;gap:7px;height:28px;padding:0 11px!important;border-radius:14px;background:rgba(14,10,18,.74)!important;border:1px solid var(--ln)!important;font-size:13px!important;white-space:nowrap}
.g-pill i{width:8px;height:8px;border-radius:50%;background:#8a8a8a;flex:none}
.g-pill.synced i{background:#6fe08a;box-shadow:0 0 8px #6fe08a}.g-pill.syncing i{background:#7fc4ff;animation:gpulse .8s infinite alternate}.g-pill.offline i{background:#ffb04a}
@keyframes gpulse{to{opacity:.25}}
.g-ico{position:relative;width:40px;height:40px;border-radius:7px;display:grid!important;place-items:center;background:rgba(17,12,20,.8)!important;border:1px solid var(--ln)!important}
.g-ico svg{width:22px;height:22px;stroke:#f0d8a4;fill:none;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
.g-ico kbd{position:absolute;right:3px;bottom:1px;font:700 11px "Alegreya Sans",sans-serif;color:#c4b187}
.g-ico em{position:absolute;top:-5px;right:-5px;min-width:18px;height:18px;border-radius:9px;background:#e0503a;color:#fff;font:700 12px/18px "Alegreya Sans",sans-serif;text-align:center;padding:0 4px}
/* unit frame */
.g-hud{position:absolute;inset:0;pointer-events:none}
.g-hud>*{position:absolute}
.g-unit{left:calc(12px + var(--sl));top:calc(12px + var(--st));display:grid;grid-template-columns:64px 214px;gap:9px;align-items:start;pointer-events:auto}
.g-face{position:relative;width:64px;height:64px;border-radius:50%;border:2px solid var(--gold);background:radial-gradient(#4a3350,#150e1a);box-shadow:0 0 0 3px rgba(9,6,12,.85),0 4px 14px rgba(0,0,0,.6)}
.g-face canvas{width:100%;height:100%;border-radius:50%;display:block}
.g-face span{position:absolute;left:50%;bottom:-9px;transform:translateX(-50%);min-width:28px;padding:0 6px;height:20px;border-radius:10px;background:#20161f;border:1px solid var(--gold);font:700 13px/18px "Alegreya Sans",sans-serif;text-align:center;color:#ffe2a0}
.g-name{display:flex;justify-content:space-between;gap:8px;font-weight:700;font-size:15px;text-shadow:0 1px 3px #000,0 0 5px #000;line-height:1.1;margin-bottom:3px}
.g-name span{color:#ffd98a;white-space:nowrap}
.g-bar{position:relative;height:16px;border-radius:3px;background:rgba(8,5,12,.82);border:1px solid rgba(217,181,109,.35);overflow:hidden;margin-bottom:3px}
.g-bar i{position:absolute;inset:0;transform-origin:left;background:linear-gradient(#f0605a,#a0141f 60%,#7c0d18)}
.g-bar i.lag{background:#ffd27a;opacity:.55}.g-bar i.shield{background:linear-gradient(#ffe9b0,#d9a548);opacity:.7}
.g-bar b{position:absolute;inset:0;font:700 12.5px/14px "Alegreya Sans",sans-serif;text-align:center;text-shadow:0 1px 2px #000,0 0 3px #000}
.g-bar.res{height:12px}.g-bar.res b{font-size:11.5px;line-height:10px}
.g-bar.thin{height:5px;border-width:0;margin-bottom:2px}
.g-buffs{display:flex;gap:4px;margin-top:4px;flex-wrap:wrap}
.g-buff{position:relative;width:27px;height:27px;border-radius:4px;border:1px solid var(--gold);overflow:hidden}
.g-buff img{width:100%;height:100%;display:block}.g-buff b{position:absolute;inset:auto 0 0 0;background:rgba(0,0,0,.65);font:700 11px/12px "Alegreya Sans",sans-serif;text-align:center}
/* right column */
.g-right{right:calc(12px + var(--sr));top:calc(12px + var(--st));display:flex;flex-direction:column;align-items:flex-end;gap:7px;pointer-events:auto}
.g-mmw{position:relative;display:block}
.g-mm{width:148px;height:148px;border-radius:50%;border:2px solid var(--gold)!important;box-shadow:0 0 0 3px rgba(9,6,12,.85),0 6px 20px rgba(0,0,0,.6);background:#0d0a12;display:block;cursor:pointer}
.g-row{display:flex;gap:7px;align-items:center}
.g-zone{font-weight:700;text-shadow:0 1px 3px #000,0 0 6px #000;text-align:right;font-size:15px}
.g-zone small{color:var(--mut);font-weight:500;font-size:13px;margin-left:5px}
.g-track{width:236px;padding:9px 11px;border-radius:5px;background:linear-gradient(90deg,rgba(14,10,18,.32),rgba(14,10,18,.74));text-shadow:0 1px 2px #000}
.g-track h3{font-size:19px;color:#ffdf9a}
.g-track p{font-size:14px;color:#dccfb8;display:flex;justify-content:space-between;gap:8px}
.g-track p b{color:#fff;white-space:nowrap}
.g-track div+div{margin-top:7px;padding-top:6px;border-top:1px solid rgba(217,181,109,.18)}
.g-rift{width:236px;padding:10px 12px}.g-rift h3{font-size:21px;color:#eeb6ff}
.g-rift .t{font:700 27px/1.1 "Alegreya Sans",sans-serif;font-variant-numeric:lining-nums tabular-nums}
/* centre */
.g-top{left:50%;top:calc(12px + var(--st));transform:translateX(-50%);width:min(420px,40vw);text-align:center}
.g-tgt{width:min(250px,100%);margin:0 auto;padding:6px 11px 7px;border-radius:5px;background:rgba(14,10,18,.72);border:1px solid var(--ln)}
.g-boss h3{font-size:25px;color:#ffc9a0;text-shadow:0 2px 6px #000,0 0 10px #000;margin-bottom:3px}
.g-boss .g-bar{height:20px;border-color:#d98a5a}.g-boss .g-bar b{line-height:18px;font-size:14px}
.g-ban{left:50%;top:21%;transform:translateX(-50%);text-align:center;width:min(720px,92vw);animation:gban 3.5s both}
.g-ban h2{font-size:clamp(38px,6.6vw,68px);color:#ffeccb;text-shadow:0 0 26px rgba(255,170,80,.6),0 3px 12px #000}
.g-ban p{font-size:18px;text-shadow:0 1px 5px #000,0 0 9px #000;color:#f5e3c4;margin-top:4px}
.g-ban.boss h2{color:#ffb79a;text-shadow:0 0 30px rgba(255,60,40,.8),0 3px 12px #000}.g-ban.level h2{color:#ffe27a}
@keyframes gban{0%{opacity:0;letter-spacing:.12em}14%{opacity:1;letter-spacing:0}80%{opacity:1}100%{opacity:0}}
.g-toasts{left:50%;bottom:calc(172px + var(--sb));transform:translateX(-50%);display:flex;flex-direction:column;gap:5px;align-items:center;width:min(440px,92vw)}
.g-toast{padding:5px 14px;border-radius:15px;background:rgba(14,10,18,.84);border:1px solid var(--ln);font-size:15px;font-weight:700;animation:gin .22s both;display:flex;gap:8px;align-items:center;max-width:100%}
.g-toast img{width:22px;height:22px}.g-toast.warn{color:#ffb9a6;border-color:rgba(255,120,90,.45)}.g-toast.cloud{color:#a8dcff;border-color:rgba(120,190,255,.5)}.g-toast.quest{color:#ffe08a}
@keyframes gin{from{opacity:0;transform:translateY(9px)}}
.g-act{left:50%;bottom:calc(112px + var(--sb));transform:translateX(-50%);pointer-events:auto}
.g-act .g-btn{white-space:nowrap}.g-act kbd,.g-key{display:inline-grid;place-items:center;min-width:22px;height:22px;border-radius:4px;border:1px solid var(--gold);background:#1c141c;color:#ffe2a0;font:700 13px "Alegreya Sans",sans-serif;padding:0 5px}
.g-castb{left:50%;bottom:calc(120px + var(--sb));transform:translateX(-50%);width:220px;height:22px;border-radius:4px;background:rgba(8,5,12,.85);border:1px solid var(--gold);overflow:hidden;text-align:center;font:700 13px/20px "Alegreya Sans",sans-serif}
.g-castb i{position:absolute;inset:0;background:linear-gradient(#e7bd68,#a8742c);transform-origin:left;animation:gcast linear both}.g-castb span{position:relative;text-shadow:0 1px 2px #000}
@keyframes gcast{from{transform:scaleX(0)}to{transform:scaleX(1)}}
/* action bar */
.g-actions{left:50%;bottom:calc(14px + var(--sb));transform:translateX(-50%);display:flex;align-items:flex-end;gap:12px;pointer-events:auto;padding:9px 12px;border-radius:8px}
.g-slots{display:flex;gap:6px}
.g-slot{position:relative;width:54px;height:54px;border-radius:6px;overflow:hidden;border:1px solid var(--gold2)!important;background:#120c16!important;display:block!important}
.g-slot img{width:100%;height:100%;display:block;pointer-events:none}
.g-slot .cd{position:absolute;inset:0;background:conic-gradient(rgba(6,4,10,.8) var(--a,0deg),transparent 0)}
.g-slot .n{position:absolute;inset:0;display:grid;place-items:center;font:800 20px "Alegreya Sans",sans-serif;text-shadow:0 1px 3px #000,0 0 6px #000}
.g-slot kbd{position:absolute;left:3px;top:1px;font:700 13px "Alegreya Sans",sans-serif;color:#ffe9b8;text-shadow:0 1px 2px #000,0 0 3px #000}
.g-slot u{position:absolute;right:3px;bottom:0;font:800 14px "Alegreya Sans",sans-serif;text-decoration:none;text-shadow:0 1px 2px #000,0 0 3px #000}
.g-slot.off img{filter:none;opacity:.24}.g-slot.oom::after{content:"";position:absolute;inset:0;background:rgba(40,60,150,.45)}
.g-slot.ult{border-color:#ffd98a!important;box-shadow:0 0 12px rgba(255,200,100,.28)}
.g-slot.sm{width:46px;height:46px}
.g-stam{position:absolute;left:12px;right:12px;top:-7px;height:5px;border-radius:3px;background:rgba(8,5,12,.8);overflow:hidden}.g-stam i{position:absolute;inset:0;background:#7fe0a0;transform-origin:left}
/* touch */
.g-stick{left:calc(26px + var(--sl));bottom:calc(30px + var(--sb));width:124px;height:124px;border-radius:50%;border:2px solid rgba(239,228,207,.28);background:radial-gradient(rgba(239,228,207,.1),rgba(239,228,207,.03));margin:0}
.g-stick.on{border-color:rgba(255,223,154,.6);bottom:auto;transform:translate(-50%,-50%)}
.g-stick i{position:absolute;left:50%;top:50%;width:56px;height:56px;margin:-28px 0 0 -28px;border-radius:50%;background:radial-gradient(circle at 38% 32%,rgba(255,236,200,.72),rgba(200,160,100,.4));border:1px solid rgba(255,236,200,.65)}
.g-arc{right:calc(68px + var(--sr));bottom:calc(76px + var(--sb));width:0;height:0}
.g-tb{position:absolute!important;border-radius:50%;overflow:hidden;border:2px solid rgba(217,181,109,.7)!important;background:rgba(18,12,22,.6)!important;opacity:.88;touch-action:none!important;transform:translate(-50%,-50%);display:block!important}
.g-tb:active{border-color:#fff0c4!important;opacity:1}.g-tb img{width:100%;height:100%;display:block;pointer-events:none}.g-tb .cd{position:absolute;inset:0;border-radius:50%;background:conic-gradient(rgba(6,4,10,.82) var(--a,0deg),transparent 0)}
.g-tb .n{position:absolute;inset:0;display:grid;place-items:center;font:800 19px "Alegreya Sans",sans-serif;text-shadow:0 1px 3px #000,0 0 6px #000}.g-tb u{position:absolute;left:0;right:0;bottom:2px;text-align:center;font:800 13px "Alegreya Sans",sans-serif;text-decoration:none;text-shadow:0 1px 2px #000,0 0 4px #000}.g-tb.off img{opacity:.22}.g-tb.oom::after{content:"";position:absolute;inset:0;background:rgba(40,60,150,.45)}
.g-tb.main{box-shadow:0 0 22px rgba(255,180,90,.3)}
/* chat */
.g-chat{left:calc(12px + var(--sl));bottom:calc(14px + var(--sb));width:min(360px,30vw);pointer-events:auto}
.g-chat .log{height:150px;padding:4px 9px;border-radius:5px;background:linear-gradient(90deg,rgba(12,8,16,.6),rgba(12,8,16,.16));font-size:14px;line-height:1.36;text-shadow:0 1px 2px #000;-webkit-mask-image:linear-gradient(transparent,#000 22%);mask-image:linear-gradient(transparent,#000 22%)}
.g-chat .log{display:flex;flex-direction:column}.g-chat .log div{overflow-wrap:anywhere}.g-chat .log div:first-child{margin-top:auto}
.g-chat .hd{display:flex;gap:6px;margin-bottom:5px}
.g-chat .hd button{font-size:13px;color:var(--mut);padding:3px 9px;border-radius:4px;background:rgba(14,10,18,.6);border:1px solid rgba(217,181,109,.16)}
.g-chat .in{display:flex;gap:6px;margin-top:5px}.g-chat .in .g-in{height:34px}
/* modal */
.g-mod{position:absolute;inset:0;display:grid;place-items:center;padding:calc(12px + var(--st)) calc(12px + var(--sr)) calc(12px + var(--sb)) calc(12px + var(--sl));background:rgba(7,4,10,.5);z-index:20}
.g-win{width:min(var(--w,860px),100%);max-height:100%;display:flex;flex-direction:column;animation:gwin .16s both}
@keyframes gwin{from{opacity:0;transform:scale(.975)}}
.g-win>header{display:flex;align-items:center;gap:12px;padding:11px 12px 9px 18px;border-bottom:1px solid var(--ln)}
.g-win>header h2{font-size:30px;color:#ffe6bd;flex:1}
.g-win>header .x{width:40px;height:40px;border-radius:6px;font-size:22px;color:#e8d3a2;border:1px solid var(--ln)}
.g-body{padding:14px 18px 18px;overflow-x:hidden}
.g-cols{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}
.g-h{font-size:21px!important;color:#ffd98a;margin-bottom:7px!important}
.g-mut{color:var(--mut);font-size:14.5px}
.g-wal{display:flex;flex-wrap:wrap;gap:4px 14px;font-weight:700;font-size:15px}.g-wal span{display:inline-flex;align-items:center;gap:5px}.g-wal img{width:20px;height:20px}
/* gear */
.g-it{position:relative;aspect-ratio:1;border-radius:6px;border:1px solid rgba(217,181,109,.22)!important;background:#17101b!important;display:block!important;width:100%;overflow:hidden}
.g-it img{position:absolute;inset:7%;width:86%;height:86%}
.g-it.r1{border-color:#4aa554!important;background:radial-gradient(#1f3a24,#120c16)!important}.g-it.r2{border-color:#4a86e0!important;background:radial-gradient(#1c305c,#120c16)!important}.g-it.r3{border-color:#a35af0!important;background:radial-gradient(#3b1f5e,#120c16)!important}.g-it.r4{border-color:#ff9a3d!important;background:radial-gradient(#6a3510,#1a0e10)!important;box-shadow:0 0 12px rgba(255,140,50,.35)}
.g-it.on{outline:2px solid #ffe6a8;outline-offset:1px}.g-it b{position:absolute;right:4px;bottom:1px;font:800 13px "Alegreya Sans",sans-serif;text-shadow:0 1px 2px #000,0 0 3px #000}.g-it s{position:absolute;left:4px;top:1px;text-decoration:none;font:800 14px "Alegreya Sans",sans-serif;color:var(--good);text-shadow:0 1px 2px #000}.g-it small{position:absolute;inset:auto 0 7px;text-align:center;font-size:13px;color:#7d7060}
.g-grid{display:grid;grid-template-columns:repeat(8,minmax(0,1fr));gap:6px}
.g-doll{display:grid;grid-template-columns:66px minmax(0,1fr) 66px;gap:9px;align-items:center}.g-doll>div{display:grid;gap:9px}.g-doll canvas{width:100%;height:230px;display:block}
.g-item{padding:12px 14px}.g-item h3{font:700 19px/1.15 "Alegreya Sans",sans-serif}.g-item .s{color:var(--mut);font-size:14px;margin-bottom:6px}
.g-item ul{list-style:none;margin:0;padding:0;font-size:15px}.g-item li{display:flex;justify-content:space-between;gap:10px}.g-item li.m{font-weight:700;color:#fff}.g-item li.a{color:#a9d4ff}.g-item .q{color:#ffb35c;margin-top:7px;font-size:15px}
.g-cmp{margin-top:8px;padding-top:7px;border-top:1px solid var(--ln);font-size:14.5px}.g-cmp .d{display:flex;flex-wrap:wrap;gap:1px 12px}.g-up{color:var(--good)}.g-dn{color:var(--bad)}
.g-big{display:flex;gap:14px;font-weight:800;font-size:16px;margin-bottom:2px}
.g-tip{position:fixed;z-index:60;width:290px;pointer-events:none;background:rgba(17,12,20,.975)}
.g-stats{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:1px 18px;font-size:15px}.g-stats div{display:flex;justify-content:space-between;gap:8px;border-bottom:1px solid rgba(217,181,109,.1);padding:3px 0}.g-stats b{color:#fff}
.g-attr{display:grid;grid-template-columns:minmax(0,1fr) auto auto;gap:4px 9px;align-items:center;font-size:16px}.g-attr b{font-size:19px;color:#fff;text-align:right}.g-attr small{display:block;color:var(--mut);font-size:13.5px;line-height:1.2}
.g-plus{width:34px;height:34px;border-radius:5px;border:1px solid var(--gold)!important;background:#3a2b1c!important;color:#ffe2a0!important;font-weight:800!important;font-size:19px!important}.g-plus[disabled]{opacity:.25}
/* talents */
.g-tal{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}.g-br{padding:10px 8px 13px;border-radius:7px;background:linear-gradient(var(--tint),rgba(18,12,22,.4) 72%);border:1px solid rgba(217,181,109,.17);text-align:center}.g-br h3{font-size:22px;margin-bottom:9px}
.g-node{position:relative;display:block!important;width:100%;padding:8px 7px 7px!important;border-radius:6px;border:1px solid rgba(217,181,109,.2)!important;background:rgba(12,8,16,.66)!important;margin-bottom:12px;text-align:center}.g-node::after{content:"";position:absolute;left:50%;top:100%;width:2px;height:12px;background:rgba(217,181,109,.3)}.g-node:last-child{margin-bottom:0}.g-node:last-child::after{display:none}
.g-node b{display:block;font-size:15.5px;line-height:1.15}.g-node small{color:var(--mut);font-size:13px}.g-node.can{border-color:#ffdf9a!important;box-shadow:0 0 10px rgba(255,210,120,.22)}.g-node.has{background:rgba(74,52,30,.75)!important;border-color:var(--gold)!important}.g-node.max b{color:#ffe08a}.g-node.lock{opacity:.5}.g-node.on{outline:2px solid #ffe6a8}
.g-nd{position:sticky;bottom:-18px;margin:14px -18px -18px;padding:11px 18px 13px;background:#1a121d;border-top:1px solid var(--ln);display:flex;gap:14px;align-items:center}.g-nd>div{flex:1}
/* lists */
.g-list{display:grid;gap:8px}.g-li{display:flex;gap:11px;align-items:center;padding:9px 11px;border-radius:6px;background:rgba(40,30,42,.5);border:1px solid rgba(217,181,109,.14)}.g-li>div{flex:1}.g-li h4{margin:0;font-size:17px;line-height:1.15}.g-li .g-it{width:48px;flex:none}
.g-prog{height:7px;border-radius:4px;background:rgba(8,5,12,.8);overflow:hidden;margin-top:5px}.g-prog i{display:block;height:100%;background:linear-gradient(90deg,#d9973f,#ffe08a)}
.g-lb{width:100%;border-collapse:collapse;font-size:15px}.g-lb td{padding:4px 5px;border-bottom:1px solid rgba(217,181,109,.12)}.g-lb td:last-child{text-align:right;font-variant-numeric:lining-nums tabular-nums}.g-lb tr.me td{color:#ffe08a;font-weight:700}
.g-tier{display:flex;align-items:center;justify-content:center;gap:14px;margin:4px 0 10px}.g-tier b{font:600 52px/1 "Grenze Gotisch",Palatino,serif;color:#f0c4ff;min-width:106px;text-align:center}
/* settings */
.g-tabs{display:flex;gap:6px;overflow-x:auto;padding:10px 18px 0;scrollbar-width:none;touch-action:pan-x;flex:none}.g-tabs::-webkit-scrollbar{display:none}.g-tabs button{flex:none;padding:8px 14px;border-radius:5px 5px 0 0;border:1px solid transparent;border-bottom:0;color:var(--mut);font-weight:700}.g-tabs button.on{color:#ffe6b8;background:rgba(217,181,109,.13);border-color:var(--ln)}
.g-set{display:grid;gap:15px}.g-set label,.g-set .l{display:block;font-weight:700;margin-bottom:5px}.g-set .l small{font-weight:500;color:var(--mut);font-size:14px;margin-left:6px}
.g-seg{display:grid;grid-auto-flow:column;grid-auto-columns:minmax(0,1fr);border:1px solid var(--gold2);border-radius:6px;overflow:hidden}.g-seg button{min-height:42px;padding:3px 5px;font-weight:700;border-left:1px solid rgba(217,181,109,.2);line-height:1.1}.g-seg button:first-child{border-left:0}.g-seg button.on{background:linear-gradient(#d9ab58,#9c6a28);color:#1f1209}.g-seg small{display:block;font-weight:500;font-size:12.5px;opacity:.82}
.g-rng{display:flex;gap:12px;align-items:center}.g-rng input{flex:1;height:30px;accent-color:#d9b56d;touch-action:none}.g-rng output{width:52px;text-align:right;font-weight:700;font-variant-numeric:lining-nums tabular-nums}
.g-tog{display:flex!important;width:100%;justify-content:space-between;align-items:center;gap:14px;text-align:left;padding:4px 0!important}.g-tog span small{display:block;color:var(--mut);font-size:14px;font-weight:500}.g-tog span{font-weight:700}.g-tog i{flex:none;width:52px;height:30px;border-radius:15px;background:#2a2029;border:1px solid var(--gold2);position:relative}.g-tog i::after{content:"";position:absolute;left:3px;top:3px;width:22px;height:22px;border-radius:50%;background:#8d7f69;transition:left .15s}.g-tog.on i{background:#6a4c20}.g-tog.on i::after{left:25px;background:#ffe2a0}
.g-note{padding:10px 13px;border-radius:6px;background:rgba(60,46,66,.42);border:1px solid rgba(217,181,109,.16);font-size:15px;color:#ddd0ba}.g-note.ok{border-color:rgba(110,220,140,.5)}.g-note.no{border-color:rgba(255,130,100,.5)}
.g-code{margin:0;padding:10px 12px;border-radius:6px;background:#0c080f;border:1px solid var(--ln);font:12.5px/1.45 ui-monospace,Menlo,monospace;color:#cfe0c8;white-space:pre;overflow:auto;max-height:168px;-webkit-user-select:text;user-select:text;touch-action:pan-x pan-y}
.g-btns{display:flex;flex-wrap:wrap;gap:8px}
/* map */
.g-map{position:relative;width:100%;aspect-ratio:1;max-height:calc(100vh - 256px);max-width:calc(100vh - 256px);margin:0 auto;border-radius:6px;overflow:hidden;background:#07050c}.g-map canvas{position:absolute;inset:0;width:100%;height:100%}.g-map button{position:absolute;transform:translate(var(--tx,-50%),var(--ty,-50%));padding:4px 9px;border-radius:12px;background:rgba(14,10,18,.88);border:1px solid var(--gold);font-weight:700;font-size:14px;color:#ffe6b8;white-space:nowrap}.g-map button[disabled]{opacity:.6;border-color:#5b4f3a;color:#9b8f7a}
/* overlays */
.g-dead{position:absolute;inset:0;display:grid;place-content:center;justify-items:center;gap:14px;background:radial-gradient(rgba(40,4,10,.35),rgba(12,2,6,.85));z-index:15;animation:gin .5s both;text-align:center;padding:20px}.g-dead h2{font-size:clamp(50px,9vw,92px);color:#ff9a8a;text-shadow:0 0 30px rgba(255,40,40,.7)}
.g-load{position:absolute;inset:0;display:grid;place-content:center;justify-items:center;gap:14px;background:#0b0810;z-index:30}.g-load h2{font-size:38px;color:#ffe6bd}.g-load div{width:min(320px,70vw);height:6px;border-radius:3px;background:#241a28;overflow:hidden}.g-load i{display:block;height:100%;background:linear-gradient(90deg,#d9973f,#ffe08a);transition:width .12s}
.g-fps{right:calc(12px + var(--sr));bottom:calc(12px + var(--sb));font:700 13px/1.25 ui-monospace,Menlo,monospace;color:#b8f0a8;text-shadow:0 1px 2px #000,0 0 3px #000;text-align:right;white-space:pre}
.g-tut{left:50%;top:27%;transform:translateX(-50%);padding:14px 18px;width:min(430px,90vw);pointer-events:auto;text-align:center}.g-tut .r{display:grid;grid-template-columns:auto 1fr;gap:6px 12px;text-align:left;margin:9px 0 12px;align-items:center}
.touch .g-chat{bottom:auto;top:calc(176px + var(--st));width:min(250px,calc(100vw - 232px))}.touch .g-chat .log{height:84px;font-size:13px;background:none;pointer-events:none;overflow:hidden}
.touch .g-toasts{bottom:calc(300px + var(--sb))}.touch .g-act{bottom:calc(246px + var(--sb))}.touch .g-castb{bottom:calc(250px + var(--sb))}.touch .g-fps{right:auto;left:calc(12px + var(--sl));bottom:calc(6px + var(--sb))}
@media(max-width:760px){.g-cols{grid-template-columns:minmax(0,1fr)}.g-unit{grid-template-columns:50px minmax(0,158px);gap:7px}.g-face{width:50px;height:50px}.g-bar{height:14px}.g-bar b{font-size:11.5px;line-height:12px}.g-bar.res{height:11px}.g-mm{width:98px;height:98px}.g-track,.g-rift{width:min(200px,48vw);padding:6px 8px}.g-track h3{font-size:16px}.g-track p{font-size:13px}.g-top{left:calc(12px + var(--sl));top:calc(112px + var(--st));transform:none;width:min(208px,49vw);text-align:left}.g-tgt{margin:0}.g-boss h3{font-size:18px}.g-li.pot{flex-wrap:wrap}.g-li.pot>.g-btns{flex:1 0 100%!important;justify-content:flex-start!important}.g-ban{top:27%}.g-grid{grid-template-columns:repeat(6,minmax(0,1fr))}.g-det{grid-template-columns:minmax(0,1fr);padding:11px 13px 12px}.g-go{width:100%}.g-body{padding:12px 13px 14px}.g-nd{margin:12px -13px -14px;padding:10px 13px;bottom:-14px}.g-win>header{padding:8px 9px 7px 14px}.g-win>header h2{font-size:25px}.g-tal{gap:6px}.g-br{padding:8px 4px 10px}.g-br h3{font-size:17px}.g-node{padding:7px 3px 6px!important}.g-node b{font-size:13.5px}.g-zone small{display:block;margin:0}.g-hud .g-pill span{display:none}.g-hud .g-on{width:40px;height:40px;padding:0!important;flex-direction:column;justify-content:center;gap:4px;border-radius:8px}.g-hud .g-on b{display:block;font-size:12px;line-height:1;font-weight:700}.g-hud .g-sy{position:absolute;right:76px;top:74px;width:26px;height:26px;padding:0!important;justify-content:center;z-index:2;background:rgba(14,10,18,.94)!important;border-color:var(--gold)!important}.g-hud .g-sy::after{content:"";position:absolute;inset:-8px}.g-tabs{padding:9px 13px 0}.g-logo{margin-top:52px}.g-abs img{width:32px;height:32px}}
@media(max-height:520px){.g-logo{margin-top:0}.g-logo h1{font-size:52px}.g-logo p,.g-pick h2{display:none}.g-card canvas{height:84px}.g-pick{gap:7px}.g-det{padding:8px 13px;grid-template-columns:minmax(0,1fr) auto}.g-go{width:220px}.g-det p{font-size:14px;line-height:1.2}.g-go .g-btn{min-height:42px}.g-map{max-height:calc(100vh - 96px);max-width:calc(100vh - 96px)}.g-map button{font-size:12px;padding:3px 7px}.touch .g-chat{top:auto;bottom:calc(8px + var(--sb));left:calc(168px + var(--sl));width:230px}.touch .g-chat .log{height:62px}.touch .g-toasts{bottom:calc(92px + var(--sb))}.touch .g-act{bottom:calc(78px + var(--sb))}.g-mm{width:88px;height:88px}.g-doll canvas{height:170px}.g-ban{top:14%}.g-ban h2{font-size:38px}.g-top{top:calc(8px + var(--st))}.touch .g-stick{bottom:calc(14px + var(--sb))}.touch .g-arc{bottom:calc(58px + var(--sb))}.touch .g-track,.touch .g-rift{position:fixed;left:calc(12px + var(--sl));top:calc(100px + var(--st));width:196px;padding:6px 9px}}
@media(max-width:900px) and (min-width:761px){.g-chat{width:210px}}
@media(max-width:1430px){.gl:not(.touch) .g-chat{bottom:calc(104px + var(--sb))}}
@media(prefers-reduced-motion:reduce){.gl *{animation-duration:.01s!important;transition:none!important}.g-ban{animation:none!important}}
`;

/* ---- small shared pieces ---- */
const PATHS = {
  gear: "M12 8.6a3.4 3.4 0 1 0 0 6.8 3.4 3.4 0 0 0 0-6.8zM19.4 13.5l1.7 1.3-1.9 3.3-2-.8a7.6 7.6 0 0 1-2.1 1.2l-.3 2.1h-3.7l-.3-2.1a7.6 7.6 0 0 1-2.1-1.2l-2 .8-1.9-3.3 1.7-1.3a7.4 7.4 0 0 1 0-2.9L4.8 9.3 6.700 6l2 .8a7.600 7.600 0 0 1 2.100-1.200l.3-2.100h3.700l.3 2.100a7.600 7.600 0 0 1 2.100 1.200l2-.8 1.900 3.300-1.700 1.300a7.400 7.400 0 0 1 0 2.900z",
  char: "M12 4a3.6 3.6 0 1 1 0 7.200A3.600 3.600 0 0 1 12 4zM4.800 20c.7-4.300 3.400-6.300 7.200-6.300s6.500 2 7.200 6.300",
  talents:
    "M12 3v6m0 0l-5 4m5-4l5 4M7 13v4m10-4v4M12 3m-2 0a2 2 0 1 0 4 0a2 2 0 1 0-4 0M7 19m-2 0a2 2 0 1 0 4 0a2 2 0 1 0-4 0M17 19m-2 0a2 2 0 1 0 4 0a2 2 0 1 0-4 0",
  bag: "M5 9h14l1 11H4L5 9zM8.500 9V7a3.500 3.500 0 0 1 7 0v2M9 13h6",
  map: "M4 6l5-2 6 2 5-2v14l-5 2-6-2-5 2V6zM9 4v14M15 6v14",
  chat: "M4 5h16v11H11l-5 4v-4H4z",
  close: "M6 6l12 12M18 6L6 18",
};
const Ico = ({ n }) => (
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <path d={PATHS[n]} />
  </svg>
);
const useHud = (g, fn) => {
  const r = useRef(fn);
  r.current = fn;
  useEffect(() => {
    const f = () => {
      if (g.p || g.sig.screen.v === "title") r.current();
    };
    g.hud.add(f);
    f();
    return () => g.hud.delete(f);
  }, [g]);
};
const SyncPill = ({ g, onClick }) => {
  const s = useSignal(g.saves.status);
  return (
    <button className={"g-pill g-sy " + s.s} onClick={onClick} title={s.detail} aria-label={`Save status: ${s.label}. ${s.detail}`}>
      <i />
      <span>{s.label}</span>
    </button>
  );
};
const OnlinePill = ({ g }) => {
  const s = useSignal(g.net.sig);
  if (g.net.sandboxed) return null;
  const on = s.mode === "live",
    t =
      s.mode === "off"
        ? "Solo"
        : s.mode === "connecting"
          ? "Joining..."
          : s.mode === "ready"
            ? "Multiplayer"
            : `Online: ${s.n}/${SHARD_CAP}`;
  return (
    <button
      className={"g-pill g-on " + (on ? "synced" : s.mode === "connecting" ? "syncing" : "")}
      onClick={() => g.modal("players")}
      title="Players online"
      aria-label={`Players online: ${t}`}
    >
      <i />
      <span>{t}</span>
      <b>{on ? `${s.n}/${SHARD_CAP}` : s.mode === "off" ? "Solo" : "..."}</b>
    </button>
  );
};
const IconBtn = ({ n, k, label, badge, onClick }) => (
  <button className="g-ico" onClick={onClick} aria-label={label} title={label + (k ? ` (${k})` : "")}>
    <Ico n={n} />
    {k && <kbd>{k}</kbd>}
    {badge > 0 && <em>{badge}</em>}
  </button>
);
const Toggle = ({ on, set, label, sub, id }) => (
  <button id={id} className={"g-tog" + (on ? " on" : "")} role="switch" aria-checked={on} onClick={() => set(!on)}>
    <span>
      {label}
      {sub && <small>{sub}</small>}
    </span>
    <i />
  </button>
);
const Seg = ({ opts, v, set, label }) => (
  <div className="g-seg" role="group" aria-label={label}>
    {opts.map(([k, t, s]) => (
      <button key={k} className={v === k ? "on" : ""} aria-pressed={v === k} onClick={() => set(k)}>
        {t}
        {s && <small>{s}</small>}
      </button>
    ))}
  </div>
);
const Range = ({ id, v, set, min = 0, max = 100, step = 1, unit = "%", label }) => (
  <div className="g-rng">
    <input id={id} aria-label={label} type="range" min={min} max={max} step={step} value={v} onChange={(e) => set(+e.target.value)} />
    <output>
      {v}
      {unit}
    </output>
  </div>
);
const Wallet = ({ c, mats = true }) => (
  <div className="g-wal">
    <span>
      <img src={iconUrl("gold")} alt="Gold" />
      {fmt(c.gold)}
    </span>
    {mats &&
      ["ore", "herb", "essence"].map((m) => (
        <span key={m} title={MAT_NAME[m]}>
          <img src={iconUrl(m)} alt={MAT_NAME[m]} />
          {c.mats[m]}
        </span>
      ))}
  </div>
);
const Cost = ({ cost, c }) => (
  <span className="g-wal">
    {cost.gold > 0 && (
      <span className={c.gold < cost.gold ? "g-dn" : ""}>
        <img src={iconUrl("gold")} alt="Gold" />
        {fmt(cost.gold)}
      </span>
    )}
    {["ore", "herb", "essence"].map(
      (m) =>
        cost[m] > 0 && (
          <span key={m} className={c.mats[m] < cost[m] ? "g-dn" : ""}>
            <img src={iconUrl(m)} alt={MAT_NAME[m]} />
            {cost[m]}
          </span>
        )
    )}
  </span>
);

/* Live hero drawn with the in-game rig. */
function Hero({ cls, scale = 2, fps = 30, weapon, pose = 0 }) {
  const ref = useRef(null);
  useEffect(() => {
    const cv = ref.current;
    let raf = 0,
      last = 0;
    const L = weapon ? { ...LOOKS[cls][0], glow: weapon } : LOOKS[cls][0],
      t0 = R() * 5;
    const draw = (now) => {
      raf = requestAnimationFrame(draw);
      if (now - last < 1000 / fps) return;
      last = now;
      const w = cv.clientWidth,
        h = cv.clientHeight,
        d = Math.min(2, window.devicePixelRatio || 1);
      if (!w) return;
      if (cv.width !== Math.round(w * d) || cv.height !== Math.round(h * d)) {
        cv.width = Math.round(w * d);
        cv.height = Math.round(h * d);
      }
      const g = cv.getContext("2d"),
        t = now / 1000 + t0,
        s = ((Math.min(w / 74, h / 80) * scale) / 2) * 1.02;
      g.setTransform(d, 0, 0, d, 0, 0);
      g.clearRect(0, 0, w, h);
      g.globalCompositeOperation = "lighter";
      g.globalAlpha = 0.5;
      const r = h * 0.62;
      g.drawImage(Art.glow(L.glow), w / 2 - r, h * 0.6 - r, r * 2, r * 2);
      g.save();
      g.translate(w / 2, h * 0.9);
      g.scale(1, 0.32);
      g.rotate(t * 0.4);
      g.globalAlpha = 0.75;
      const q = Math.min(w * 0.42, h * 0.5);
      g.drawImage(Art.rune(L.glow, 1), -q, -q, q * 2, q * 2);
      g.restore();
      g.globalAlpha = 1;
      g.globalCompositeOperation = "source-over";
      g.translate(w / 2 - (cls === "pyromancer" ? 5 : 0) * s, h * 0.92);
      g.scale(s, s);
      g.lineJoin = g.lineCap = "round";
      const k = pose ? (t * 0.55) % 3 : 0;
      drawHumanoid(g, { cls, look: L, t, mv: 0, ph: 0, atk: k > 2.4 ? (k - 2.4) / 0.6 : -1, aim: -0.1, swing: 1, both: true, cast: 0 });
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [cls, scale, fps, weapon, pose]);
  return <canvas ref={ref} aria-hidden="true" />;
}

/* ---- title ---- */
function Title({ g }) {
  useSignal(g.sig.ver);
  const booted = useSignal(g.saves.booted),
    [late, setLate] = useState(false),
    chars = g.saves.data.chars,
    [sel, setSel] = useState(g.saves.data.last || "bladeweaver"),
    [name, setName] = useState(""),
    touched = useRef(false);
  useEffect(() => {
    const t = setTimeout(() => setLate(true), 4500);
    return () => clearTimeout(t);
  }, []);
  useEffect(() => {
    if (!touched.current && g.saves.data.last) setSel(g.saves.data.last);
  });
  const C = CLASSES[sel],
    c = chars[sel],
    ready = booted || late,
    go = () => ready && g.start(sel, name.trim());
  return (
    <div className="g-title">
      <div className="g-corner">
        <OnlinePill g={g} />
        <SyncPill
          g={g}
          onClick={() => {
            g.setTab = "cloud";
            g.modal("settings");
          }}
        />
        <IconBtn n="gear" label="Settings" onClick={() => g.modal("settings")} />
      </div>
      <div className="g-logo">
        <h1>Gloamreach</h1>
        <p>The sky tore open. The lanterns still burn.</p>
      </div>
      <div className="g-pick">
        <h2>Choose your class</h2>
        <div className="g-cards">
          {CLASS_KEYS.map((k) => (
            <button
              key={k}
              className={"g-card" + (sel === k ? " on" : "")}
              style={{ "--cc": rgba(CLASSES[k].color, 0.5) }}
              aria-pressed={sel === k}
              onClick={() => {
                touched.current = true;
                g.snd.unlock();
                g.snd.play("click");
                setSel(k);
              }}
              onDoubleClick={go}
            >
              <Hero cls={k} pose={sel === k ? 1 : 0} fps={sel === k ? 40 : 24} />
              <b style={{ color: CLASSES[k].accent }}>{CLASSES[k].name}</b>
              <small>{chars[k] ? `${chars[k].name}, level ${chars[k].level}` : CLASSES[k].role}</small>
            </button>
          ))}
        </div>
        <div className="g-pan g-det">
          <div>
            <p>{C.line}</p>
            <div className="g-abs">
              {C.abilities.map((a) => (
                <img key={a} src={iconUrl(a)} alt={ABILITIES[a].name} title={ABILITIES[a].name} />
              ))}
            </div>
          </div>
          <div className="g-go">
            {!c && (
              <input
                id="hero-name"
                className="g-in"
                value={name}
                maxLength={16}
                placeholder="Name your hero"
                aria-label="Hero name"
                autoComplete="off"
                autoCapitalize="words"
                spellCheck={false}
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && go()}
              />
            )}
            <button className="g-btn pri" disabled={!ready} onClick={go}>
              {!ready ? "Checking cloud save..." : c ? `Continue, level ${c.level}` : "Enter the Reach"}
            </button>
          </div>
        </div>
        {g.saves.own && !g.saves.sandbox && !Object.keys(chars).length && (
          <button
            className="g-have"
            onClick={() => {
              g.setTab = "cloud";
              g.modal("settings");
            }}
          >
            Already have a hero on another device?
          </button>
        )}
      </div>
    </div>
  );
}

/* ---- HUD ---- */
function Face({ cls }) {
  const ref = useRef(null);
  useEffect(() => {
    const cv = ref.current,
      g = cv.getContext("2d");
    cv.width = cv.height = 128;
    g.lineJoin = g.lineCap = "round";
    g.translate(64, 64);
    g.scale(4.1, 4.1);
    g.translate(-1.4, 46);
    drawHumanoid(g, { cls, look: LOOKS[cls][0], t: 0 });
  }, [cls]);
  return <canvas ref={ref} aria-hidden="true" />;
}
const BUFF_ICON = { oath: "oath", vanish: "vanish", elixir: "en" };
function UnitFrame({ g }) {
  useSignal(g.sig.ver);
  const c = g.c,
    r = useRef({}),
    s = (k) => (e) => {
      r.current[k] = e;
    },
    [buffs, setBuffs] = useState([]);
  useHud(g, () => {
    const p = g.p,
      q = r.current;
    if (!p || !q.hp) return;
    const f = clamp(p.hp / g.s.hp, 0, 1);
    q.hp.style.transform = `scaleX(${f})`;
    q.lagv = Math.max(f, (q.lagv || f) - 0.018);
    q.lag.style.transform = `scaleX(${q.lagv})`;
    q.sh.style.transform = `scaleX(${clamp(p.shield / g.s.hp, 0, 1)})`;
    q.hpt.textContent = `${fmt(Math.max(0, p.hp))} / ${fmt(g.s.hp)}`;
    q.res.style.transform = `scaleX(${p.res / 100})`;
    q.rt.textContent = Math.round(p.res);
    q.xp.style.transform = `scaleX(${clamp(c.xp / (c.level >= MAX_LEVEL ? ASC_XP : xpNeed(c.level)), 0, 1)})`;
    const L = Object.keys(g.buffs).map((k) => [BUFF_ICON[k] || "ward", Math.ceil(g.buffs[k])]);
    if (p.shield > 0) L.push(["ward", Math.ceil(p.shieldT)]);
    if (p.souls) L.push(["essence", p.souls]);
    if (JSON.stringify(L) !== q.bk) {
      q.bk = JSON.stringify(L);
      setBuffs(L);
    }
  });
  if (!c) return null;
  const C = CLASSES[c.cls];
  return (
    <div className="g-unit">
      <button className="g-face" onClick={() => g.modal("char")} aria-label="Character">
        <Face cls={c.cls} />
        <span>{c.asc ? `${c.level}+${c.asc}` : c.level}</span>
      </button>
      <div>
        <div className="g-name">
          <b>{c.name}</b>
          <span>{fmt(c.gold)} gold</span>
        </div>
        <div className="g-bar">
          <i className="lag" ref={s("lag")} />
          <i ref={s("hp")} />
          <i className="shield" ref={s("sh")} />
          <b ref={s("hpt")} />
        </div>
        <div className="g-bar res">
          <i ref={s("res")} style={{ background: `linear-gradient(${C.resColor},${mixHex(C.resColor, "#000000", 0.5)})` }} />
          <b ref={s("rt")} />
        </div>
        <div className="g-bar thin" title="Experience">
          <i ref={s("xp")} style={{ background: "#b58cff" }} />
        </div>
        <div className="g-buffs">
          {buffs.map(([k, n], i) => (
            <div className="g-buff" key={k + i}>
              <img src={iconUrl(k)} alt="" />
              <b>{n}</b>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
function drawMini(g, cv) {
  const p = g.p,
    w = g.world,
    n = cv.clientWidth,
    d = Math.min(2, window.devicePixelRatio || 1);
  if (!p || !n) return;
  if (cv.width !== Math.round(n * d)) cv.width = cv.height = Math.round(n * d);
  const c = cv.getContext("2d"),
    S = g.rift ? 1500 : 1750,
    k = n / S,
    at = (x, y) => [n / 2 + (x - p.x) * k, n / 2 + (y - p.y) * k];
  c.setTransform(d, 0, 0, d, 0, 0);
  c.fillStyle = "#0a0712";
  c.fillRect(0, 0, n, n);
  if (w.kind === "reach" && w.map) {
    const N = w.map.width,
      f = N / w.mapSpan;
    c.imageSmoothingEnabled = true;
    const sx = (p.x + w.mapSpan / 2 - S / 2) * f,
      sy = (p.y + w.mapSpan / 2 - S / 2) * f,
      ss = S * f;
    const a = Math.max(0, sx),
      b = Math.max(0, sy),
      e = Math.min(N, sx + ss),
      h = Math.min(N, sy + ss);
    if (e > a && h > b)
      c.drawImage(w.map, a, b, e - a, h - b, ((a - sx) / ss) * n, ((b - sy) / ss) * n, ((e - a) / ss) * n, ((h - b) / ss) * n);
  } else if (w.kind === "rift") {
    c.strokeStyle = "#5c4a78";
    c.lineCap = "round";
    for (const l of w.links) {
      c.lineWidth = l.w * 2 * k;
      c.beginPath();
      c.moveTo(...at(...l.a));
      c.lineTo(...at(...l.b));
      c.stroke();
    }
    for (const r of w.rooms) {
      c.fillStyle = r.boss ? "#7a3f8f" : "#6a5688";
      c.beginPath();
      c.arc(...at(r.x, r.y), r.r * k, 0, TAU);
      c.fill();
    }
  }
  const dot = (x, y, r, col) => {
    const [a, b] = at(x, y);
    if (hyp(a - n / 2, b - n / 2) > n / 2 - 3) return;
    c.fillStyle = col;
    c.beginPath();
    c.arc(a, b, r, 0, TAU);
    c.fill();
  };
  for (const b of g.bots) dot(b.x, b.y, 2, "#7fc4ff");
  for (const e of g.enemies)
    if (!e.dead && !e.hidden) dot(e.x, e.y, e.boss ? 5 : e.elite ? 3.4 : 2.1, e.boss ? "#ff4ad0" : e.elite ? "#ffb04a" : "#ff5a4a");
  for (const o of w.npcs) dot(o.x, o.y, 3, "#ffe08a");
  for (const o of g.items) if (o.kind === "item") dot(o.x, o.y, 2, RARITY[o.item.rar].color);
  for (const m of g.net.mates) {
    let [a, b] = at(m.x, m.y);
    const l = hyp(a - n / 2, b - n / 2),
      q = n / 2 - 7;
    if (l > q) {
      a = n / 2 + ((a - n / 2) / l) * q;
      b = n / 2 + ((b - n / 2) / l) * q;
    }
    c.fillStyle = "#4fe3f5";
    c.strokeStyle = "#ffd766";
    c.lineWidth = 1.8;
    c.beginPath();
    c.arc(a, b, 4, 0, TAU);
    c.fill();
    c.stroke();
  }
  const q = g.view.qs;
  if (q && !g.rift) {
    let [a, b] = at(q.x, q.y);
    const l = hyp(a - n / 2, b - n / 2),
      m = n / 2 - 9;
    if (l > m) {
      a = n / 2 + ((a - n / 2) / l) * m;
      b = n / 2 + ((b - n / 2) / l) * m;
    }
    c.fillStyle = "#ffd84a";
    c.strokeStyle = "#2a1605";
    c.lineWidth = 1.5;
    poly(c, [a, b - 6, a + 5, b, a, b + 6, a - 5, b]);
    c.fill();
    c.stroke();
  }
  c.save();
  c.translate(n / 2, n / 2);
  c.rotate(p.aim);
  c.fillStyle = "#fff";
  c.strokeStyle = "#000";
  c.lineWidth = 1.4;
  poly(c, [7, 0, -4.5, -4.5, -2, 0, -4.5, 4.5]);
  c.fill();
  c.stroke();
  c.restore();
}
function Tracker({ g }) {
  useSignal(g.sig.ver);
  const rift = useSignal(g.sig.rift),
    t = useRef(null),
    [open, setOpen] = useState(true);
  useHud(g, () => {
    if (t.current && g.rift) {
      const r = g.rift;
      t.current.textContent = mmss(r.done ? r.time : Math.max(0, r.limit - r.time));
      t.current.style.color = !r.done && r.time > r.limit ? "#ff8a7a" : "#fff";
    }
  });
  const c = g.c;
  if (!c) return null;
  if (rift)
    return (
      <div className="g-pan g-rift">
        <h3>
          {rift.name} +{rift.tier}
        </h3>
        <div className="t" ref={t} />
        <p className="g-mut">
          {rift.done ? (rift.timed ? "Cleared in time" : "Cleared") : rift.open ? "Defeat the Tyrant" : `Enemy forces ${rift.pct}%`}
        </p>
        {!rift.done && (
          <div className="g-prog">
            <i style={{ width: rift.pct + "%" }} />
          </div>
        )}
        {rift.aff.length > 0 && (
          <p className="g-mut" style={{ marginTop: 5 }}>
            {rift.aff.map((a) => RIFT_AFFIXES[a].name).join(", ")}
          </p>
        )}
      </div>
    );
  const s = g.story(),
    verb = { kill: "Defeated", collect: "Gathered", bounty: "Elites", dungeon: "Rifts cleared", boss: "Defeated", craft: "Upgraded" };
  return (
    <button className="g-track" style={{ textAlign: "left" }} onClick={() => setOpen(!open)} aria-expanded={open}>
      {s ? (
        <div>
          <h3>{s.title}</h3>
          {open && (
            <p>
              <span>
                {s.kind === "craft"
                  ? "Upgrade gear at the forge"
                  : s.kind === "dungeon"
                    ? "Clear a Mythic Rift"
                    : s.kind === "boss"
                      ? BOSSES[s.target].name.split(",")[0]
                      : s.kind === "bounty"
                        ? "Elites, " + ZONES[s.zone].name
                        : s.kind === "collect"
                          ? MAT_NAME[s.target]
                          : ENEMIES[s.target].plural}
              </span>
              <b>
                {c.storyHave}/{s.need}
              </b>
            </p>
          )}
        </div>
      ) : (
        <div>
          <h3>The Reach is yours</h3>
          {open && <p>Take bounties and push rifts</p>}
        </div>
      )}
      {open &&
        c.bounties.map((b) => (
          <div key={b.id}>
            <p>
              <span>{b.title}</span>
              <b>
                {b.have}/{b.need}
              </b>
            </p>
          </div>
        ))}
    </button>
  );
}
function RightCol({ g, touch }) {
  const mm = useRef(null),
    zone = useSignal(g.sig.zone),
    n = useRef(0);
  useSignal(g.sig.ver);
  useHud(g, () => {
    if (mm.current && n.current++ % 3 === 0) drawMini(g, mm.current);
  });
  const c = g.c;
  if (!c) return null;
  const pts = c.talentPts;
  return (
    <div className="g-right">
      <div className="g-row" style={{ alignItems: "flex-start" }}>
        <div className="g-row" style={{ flexDirection: "column", alignItems: "flex-end" }}>
          <div className="g-row">
            <OnlinePill g={g} />
            <SyncPill
              g={g}
              onClick={() => {
                g.setTab = "cloud";
                g.modal("settings");
              }}
            />
            <IconBtn n="gear" label="Settings" k={touch ? "" : "Esc"} onClick={() => g.modal("settings")} />
          </div>
          {touch && (
            <>
              <div className="g-row">
                <IconBtn n="char" label="Character" badge={c.attrPts} onClick={() => g.modal("char")} />
                <IconBtn n="talents" label="Talents" badge={pts} onClick={() => g.modal("talents")} />
              </div>
              <div className="g-row">
                <IconBtn n="bag" label="Bag" onClick={() => g.modal("bag")} />
                <IconBtn n="map" label="Map" onClick={() => g.modal("map")} />
              </div>
            </>
          )}
        </div>
        <canvas className="g-mm" ref={mm} onClick={() => g.modal("map")} aria-label="Minimap" role="img" />
      </div>
      {zone && (
        <div className="g-zone" style={{ color: zone.color }}>
          {zone.name}
          <small>{zone.lv}</small>
        </div>
      )}
      <Tracker g={g} />
    </div>
  );
}
function TopFrame({ g }) {
  const t = useSignal(g.sig.target),
    b = useSignal(g.sig.boss),
    r = useRef({});
  useHud(g, () => {
    const id = g.sig.boss.v ? g.sig.boss.v.id : g.tid,
      e = id && g.enemies.find((x) => x.id === id),
      q = r.current;
    if (e && q.bar) {
      q.bar.style.transform = `scaleX(${clamp(e.hp / e.max, 0, 1)})`;
      q.txt.textContent = g.sig.boss.v ? `${((e.hp / e.max) * 100).toFixed(1)}%` : `${fmt(Math.max(0, e.hp))} / ${fmt(e.max)}`;
    }
  });
  if (!t && !b) return null;
  const bar = (
    <div className="g-bar">
      <i
        ref={(e) => {
          r.current.bar = e;
        }}
      />
      <b
        ref={(e) => {
          r.current.txt = e;
        }}
      />
    </div>
  );
  return (
    <div className="g-top">
      {b ? (
        <div className="g-boss">
          <h3>{b.name}</h3>
          {bar}
        </div>
      ) : (
        <div className="g-tgt">
          <div className="g-name">
            <b style={{ color: t.elite ? "#ffc08a" : "#ffd9cf" }}>{t.name}</b>
            <span>{t.level}</span>
          </div>
          {bar}
        </div>
      )}
    </div>
  );
}
const slotState = (g, i) => {
  const p = g.p,
    id = CLASSES[g.c.cls].abilities[i],
    ab = ABILITIES[id],
    multi = id === "step" && g.tal("doublestep"),
    cd = multi && p.charges > 0 ? 0 : p.cds[i],
    left = Math.max(cd, i === 0 ? 0 : p.gcd),
    max = left === cd ? p.cdm[i] : p.gcdm;
  return {
    frac: left > 0 ? clamp(left / Math.max(0.01, max), 0, 1) : 0,
    n: cd > 0.95 ? Math.ceil(cd) : "",
    oom: p.res < ab.cost && !(id === "whirl" && g.tal("reign") && g.buffs.oath),
    ch: multi ? p.charges : "",
  };
};
const paintSlot = (el, s) => {
  if (!el) return;
  const a = Math.round(s.frac * 360);
  if (el._a !== a) {
    el._a = a;
    el._cd.style.setProperty("--a", a + "deg");
  }
  if (el._n0 !== s.n) {
    el._n0 = s.n;
    el._n.textContent = s.n;
  }
  if (el._o !== s.oom) {
    el._o = s.oom;
    el.classList.toggle("oom", s.oom);
  }
  if (el._u && el._c !== s.ch) {
    el._c = s.ch;
    el._u.textContent = s.ch;
  }
};
const bindSlot = (store, k) => (e) => {
  store.current[k] = e;
  if (e) {
    e._cd = e.querySelector(".cd");
    e._n = e.querySelector(".n");
    e._u = e.querySelector("u");
  }
};
function ActionBar({ g, setTip }) {
  useSignal(g.sig.ver);
  useSignal(g.sig.levels);
  const c = g.c,
    r = useRef({}),
    st = useRef(null);
  useHud(g, () => {
    if (!g.c || !g.p) return;
    for (let i = 0; i < 6; i++) paintSlot(r.current[i], slotState(g, i));
    const p = g.p;
    paintSlot(r.current.q, { frac: clamp(p.potQ / 10, 0, 1), n: p.potQ > 0.9 ? Math.ceil(p.potQ) : "", oom: false, ch: g.c.pots.hp });
    paintSlot(r.current.e, { frac: clamp(p.potE / 18, 0, 1), n: p.potE > 0.9 ? Math.ceil(p.potE) : "", oom: false, ch: g.c.pots.en });
    if (st.current) {
      st.current.style.transform = `scaleX(${p.sta / P_MAXSTA})`;
      st.current.style.background = p.sta < DASH_COST ? "#c0683a" : "#7fe0a0";
    }
  });
  if (!c) return null;
  const A = CLASSES[c.cls].abilities;
  const slot = (k, icon, key, o = {}) => (
    <button
      key={k}
      ref={bindSlot(r, k)}
      className={"g-slot" + (o.off ? " off" : "") + (o.ult ? " ult" : "") + (o.sm ? " sm" : "")}
      aria-label={o.name}
      onPointerEnter={(e) =>
        e.pointerType === "mouse" && setTip({ kind: "text", title: o.name, text: o.text, sub: o.sub, x: e.clientX, y: e.clientY })
      }
      onPointerLeave={() => setTip(null)}
      onClick={o.on}
    >
      <img src={iconUrl(icon)} alt="" />
      <i className="cd" />
      <span className="n" />
      <kbd>{key}</kbd>
      <u />
    </button>
  );
  return (
    <div className="g-pan g-actions">
      <div className="g-stam" title="Stamina">
        <i ref={st} />
      </div>
      <div className="g-slots">
        {A.map((a, i) => {
          const b = ABILITIES[a],
            off = c.level < b.lvl;
          return slot(i, a, i + 1, {
            off,
            ult: b.ult,
            name: b.name,
            text: b.desc,
            sub: off ? `Unlocks at level ${b.lvl}` : `${b.cost ? `${b.cost} ${CLASSES[c.cls].res}, ` : ""}${b.cd} sec cooldown`,
            on: () => {
              g.input.queue = { i };
            },
          });
        })}
      </div>
      <div className="g-slots">
        {slot("q", "hp", "Q", {
          sm: 1,
          name: "Health potion",
          text: "Restores 45% of your health.",
          sub: "10 sec cooldown",
          on: () => g.input.taps.add("potQ"),
        })}
        {slot("e", "en", "E", {
          sm: 1,
          name: "Elixir",
          text: "Refills your resource and stamina. +15% damage and +10% Haste for 8 sec.",
          sub: "18 sec cooldown",
          on: () => g.input.taps.add("potE"),
        })}
      </div>
      <div className="g-slots">
        <IconBtn n="char" k="C" label="Character" badge={c.attrPts} onClick={() => g.modal("char")} />
        <IconBtn n="talents" k="K" label="Talents" badge={c.talentPts} onClick={() => g.modal("talents")} />
        <IconBtn n="bag" k="I" label="Bag" onClick={() => g.modal("bag")} />
        <IconBtn n="map" k="M" label="Map" onClick={() => g.modal("map")} />
      </div>
    </div>
  );
}
function TouchPad({ g }) {
  useSignal(g.sig.ver);
  useSignal(g.sig.levels);
  const c = g.c,
    r = useRef({}),
    I = g.input;
  useHud(g, () => {
    if (!g.c || !g.p) return;
    for (let i = 0; i < 6; i++) paintSlot(r.current[i], slotState(g, i));
    const p = g.p;
    paintSlot(r.current.q, { frac: clamp(p.potQ / 10, 0, 1), n: p.potQ > 0.9 ? Math.ceil(p.potQ) : "", oom: false, ch: g.c.pots.hp });
    paintSlot(r.current.e, { frac: clamp(p.potE / 18, 0, 1), n: p.potE > 0.9 ? Math.ceil(p.potE) : "", oom: false, ch: g.c.pots.en });
    paintSlot(r.current.d, { frac: clamp(1 - p.sta / DASH_COST, 0, 1), n: "", oom: p.sta < DASH_COST, ch: "" });
  });
  if (!c) return null;
  const A = CLASSES[c.cls].abilities,
    pos = (deg, rad) => ({ left: Math.cos((deg * Math.PI) / 180) * rad, top: -Math.sin((deg * Math.PI) / 180) * rad });
  const inner = (icon) => (
      <>
        <img src={iconUrl(icon)} alt="" />
        <i className="cd" />
        <span className="n" />
        <u />
      </>
    ),
    sk = (i, deg, rad, sz) => (
      <button
        key={i}
        ref={bindSlot(r, i)}
        className={"g-tb" + (c.level < ABILITIES[A[i]].lvl ? " off" : "") + (i === 0 ? " main" : "")}
        aria-label={ABILITIES[A[i]].name}
        style={{ ...pos(deg, rad), width: sz, height: sz }}
        onPointerDown={(e) => I.press(i, e)}
        onPointerUp={(e) => I.lift(i, e)}
        onPointerCancel={(e) => I.lift(i, e)}
        onLostPointerCapture={(e) => I.lift(i, e)}
        onContextMenu={(e) => e.preventDefault()}
      >
        {inner(A[i])}
      </button>
    ),
    tp = (k, icon, n, deg, rad, sz, label) => (
      <button
        ref={bindSlot(r, k)}
        className="g-tb"
        aria-label={label}
        style={{ ...pos(deg, rad), width: sz, height: sz }}
        onPointerDown={(e) => I.tap(n, e)}
        onContextMenu={(e) => e.preventDefault()}
      >
        {inner(icon)}
      </button>
    );
  return (
    <>
      <div
        className="g-stick"
        ref={(e) => {
          I.els.base = e;
        }}
        aria-hidden="true"
      >
        <i
          ref={(e) => {
            I.els.knob = e;
          }}
        />
      </div>
      <div className="g-arc" style={{ pointerEvents: "auto" }}>
        {sk(0, 0, 0, 88)}
        {tp("d", "dash", "dash", 188, 92, 62, "Dodge")}
        {sk(1, 149, 96, 58)}
        {sk(2, 110, 96, 58)}
        {sk(3, 71, 97, 58)}
        {sk(4, 162, 158, 54)}
        {sk(5, 138, 158, 58)}
        {tp("q", "hp", "potQ", 114, 158, 48, "Health potion")}
        {tp("e", "en", "potE", 93, 160, 48, "Elixir")}
      </div>
    </>
  );
}
const CH_COL = { global: "#f0e4cc", trade: "#ffc48a", lfg: "#9fd8ff", system: "#ffe27a", loot: "#d9b8ff" },
  CH_NAME = { global: "", trade: "Trade", lfg: "Looking for group", system: "", loot: "" };
function Chat({ g, touch }) {
  const L = useSignal(g.sig.chat),
    log = useRef(null),
    inp = useRef(null),
    [open, setOpen] = useState(true),
    [typing, setTyping] = useState(false),
    [v, setV] = useState("");
  useLayoutEffect(() => {
    if (log.current) log.current.scrollTop = 1e6;
  }, [L, open]);
  useEffect(() => {
    g.input.els.chat = () => {
      setOpen(true);
      setTyping(true);
    };
  }, [g]);
  useEffect(() => {
    g.input.typing = typing;
    if (typing && inp.current) inp.current.focus();
    return () => {
      g.input.typing = false;
    };
  }, [typing, g]);
  const send = () => {
    if (v.trim()) g.sendChat(v);
    setV("");
    setTyping(false);
  };
  return (
    <div className="g-chat">
      <div className="hd">
        <button onClick={() => setOpen(!open)} aria-expanded={open}>
          {open ? "Hide chat" : "Chat"}
        </button>
        {open && <button onClick={() => setTyping(!typing)}>{touch ? "Say" : "Say (Enter)"}</button>}
      </div>
      {open && (
        <div className="log g-scroll" ref={log}>
          {L.slice(touch ? -9 : -40).map((m) => (
            <div key={m.id} style={{ color: m.ch === "loot" ? RARITY[m.rar].color : CH_COL[m.ch] }}>
              {CH_NAME[m.ch] && `[${CH_NAME[m.ch]}] `}
              {m.who && <b style={{ color: m.me ? "#ffe08a" : m.real ? "#5fe6f5" : "#9fd0ff" }}>{m.who}</b>}
              {m.who && (m.ch === "loot" ? " " : ": ")}
              {m.text}
            </div>
          ))}
        </div>
      )}
      {typing && (
        <div className="in">
          <input
            id="chat-input"
            ref={inp}
            className="g-in"
            value={v}
            maxLength={120}
            placeholder="Say something"
            aria-label="Chat message"
            autoComplete="off"
            onChange={(e) => setV(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                send();
              } else if (e.key === "Escape") setTyping(false);
            }}
            onBlur={() => setTimeout(() => setTyping(false), 180)}
          />
          <button
            className="g-btn sm"
            onPointerDown={(e) => {
              e.preventDefault();
              send();
            }}
          >
            Send
          </button>
        </div>
      )}
    </div>
  );
}
function FpsMeter({ g }) {
  useSignal(g.sig.setVer);
  const r = useRef(null),
    n = useRef(0);
  useHud(g, () => {
    if (r.current && n.current++ % 5 === 0) {
      const v = g.view;
      r.current.textContent = `${Math.round(v.fps)} FPS  ${(1000 / Math.max(1, v.fps)).toFixed(1)} ms\ncpu ${v.ms.toFixed(1)} ms  ${v.cv.width}x${v.cv.height}`;
    }
  });
  return g.set.showFps ? <div className="g-fps" ref={r} /> : null;
}
function Tutorial({ g, touch }) {
  const [on, setOn] = useState(() => g.c && !g.c.tips.start);
  if (!on || !g.c) return null;
  const K = (k) => <span className="g-key">{k}</span>,
    rows = touch
      ? [
          ["Left thumb", "Move"],
          ["Big button", "Hold to attack. It aims for you."],
          ["Arrow", "Dodge-roll. You can't be hit while rolling."],
          ["Skills", "Tap to cast. Drag ground skills to aim them."],
        ]
      : [
          ["W A S D", "Move, or use the arrow keys"],
          ["Mouse", "Aim. Hold left click to attack."],
          ["Space", "Dodge-roll. You can't be hit while rolling."],
          ["1 to 6", "Abilities. Q and E are potions."],
        ];
  return (
    <div className="g-pan g-tut">
      <h2 className="g-h">Before you go</h2>
      <div className="r">
        {rows.map(([a, b]) => (
          <React.Fragment key={a}>
            {K(a)}
            <span>{b}</span>
          </React.Fragment>
        ))}
      </div>
      <p className="g-mut" style={{ marginBottom: 10 }}>
        Red shapes on the ground are about to hurt. The gold arrow points at your quest.
      </p>
      <button
        className="g-btn pri"
        onClick={() => {
          g.c.tips = { ...g.c.tips, start: 1 };
          setOn(false);
          g.persist();
          g.banner("Lanternrest Sanctuary", "The last light in the Reach");
        }}
      >
        Got it
      </button>
    </div>
  );
}
function Hud({ g, setTip }) {
  useSignal(g.sig.setVer);
  const t0 = useSignal(g.sig.touch),
    touch = g.set.forceTouch || t0,
    act = useSignal(g.sig.act),
    ban = useSignal(g.sig.banner),
    cast = useSignal(g.sig.cast),
    dead = useSignal(g.sig.dead),
    load = useSignal(g.sig.load),
    modal = useSignal(g.sig.modal);
  if (load !== null)
    return (
      <div className="g-load">
        <h2>{g.rift ? "Entering the rift" : "Lighting the lanterns"}</h2>
        <div>
          <i style={{ width: Math.round(load * 100) + "%" }} />
        </div>
      </div>
    );
  return (
    <div className="g-hud">
      <UnitFrame g={g} />
      <RightCol g={g} touch={touch} />
      <TopFrame g={g} />
      {ban && (
        <div key={ban.id} className={"g-ban " + ban.kind}>
          <h2>{ban.title}</h2>
          {ban.sub && <p>{ban.sub}</p>}
        </div>
      )}
      <Chat g={g} touch={touch} />
      {touch ? <TouchPad g={g} /> : <ActionBar g={g} setTip={setTip} />}
      {act && !modal && !dead && (
        <div className="g-act">
          <button className="g-btn" onClick={() => g.interact()}>
            {!touch && <kbd>F</kbd>}
            {act.text}
          </button>
        </div>
      )}
      {cast && (
        <div className="g-castb" key={cast.id}>
          <i style={{ animationDuration: cast.dur + "s" }} />
          <span>{cast.label}</span>
        </div>
      )}
      <FpsMeter g={g} />
      <Tutorial g={g} touch={touch} />
      {dead && (
        <div className="g-dead" style={{ pointerEvents: "auto" }}>
          <h2>You have fallen</h2>
          <p>
            Slain by {dead.by}
            {dead.rift ? ". 5 seconds added to the clock." : "."}
          </p>
          <button className="g-btn pri" onClick={() => g.respawn()}>
            {dead.rift ? "Return to the last platform" : "Return to the lantern"}
          </button>
        </div>
      )}
    </div>
  );
}

/* ---- items ---- */
function ItemBtn({ it, on, onClick, setTip, c, empty, arrow }) {
  if (!it)
    return (
      <button className="g-it" onClick={onClick} disabled={!onClick} aria-label={empty ? empty + " slot, empty" : "Empty"}>
        {empty && <small>{empty}</small>}
      </button>
    );
  return (
    <button
      className={`g-it r${it.rar}` + (on ? " on" : "")}
      aria-label={`${it.name}, ${rarOf(it).name}`}
      onClick={onClick}
      onPointerEnter={(e) => e.pointerType === "mouse" && setTip && setTip({ kind: "item", it, x: e.clientX, y: e.clientY })}
      onPointerLeave={() => setTip && setTip(null)}
    >
      <img src={itemIcon(it)} alt="" />
      {arrow && <s>▲</s>}
      {it.up > 0 && <b>+{it.up}</b>}
    </button>
  );
}
function ItemCard({ it, c, compare = true }) {
  const q = rarOf(it),
    base = baseStats(it),
    worn = c.gear[it.slot] && c.gear[it.slot].id === it.id,
    cmp = compare && !worn ? compareEquip(c, it) : null,
    pc = (v) => (
      <span className={v >= 0.05 ? "g-up" : v <= -0.05 ? "g-dn" : ""}>
        {v >= 0 ? "+" : ""}
        {v.toFixed(1)}%
      </span>
    );
  return (
    <div className="g-item">
      <h3 style={{ color: q.color }}>
        {it.name}
        {it.up > 0 ? ` +${it.up}` : ""}
      </h3>
      <div className="s">
        {it.sub ? it.sub + ", " : ""}
        {q.name} {SLOT_NAME[it.slot].toLowerCase()}, item level {it.ilvl}
        {worn ? ", equipped" : ""}
      </div>
      <ul>
        {Object.keys(base).map((k) => (
          <li key={k} className="m">
            <span>{STAT_NAME[k]}</span>
            <span>{k === "wd" ? fmt(base[k]) : "+" + statText(k, base[k])}</span>
          </li>
        ))}
        {it.aff.map((a, i) => (
          <li key={i} className="a">
            <span>{STAT_NAME[a.k]}</span>
            <span>+{statText(a.k, affVal(it, a))}</span>
          </li>
        ))}
      </ul>
      {it.uniq && <p className="q">{UNIQUES[it.uniq].text}</p>}
      {cmp && (
        <div className="g-cmp">
          <div className="g-mut">{cmp.cur ? `Compared with ${cmp.cur.name}` : `Nothing equipped in this slot`}</div>
          <div className="g-big">
            <span>Damage {pc(cmp.dps)}</span>
            <span>Toughness {pc(cmp.ehp)}</span>
          </div>
          <div className="d">
            {cmp.rows.slice(0, 8).map((r) => (
              <span key={r.k} className={r.d > 0 ? "g-up" : "g-dn"}>
                {r.d > 0 ? "+" : "-"}
                {statText(r.k, Math.abs(r.d))} {STAT_NAME[r.k]}
              </span>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
function Tip({ tip, g }) {
  const ref = useRef(null),
    [p, setP] = useState({ x: -999, y: 0 });
  useLayoutEffect(() => {
    if (!tip || !ref.current) return;
    const r = ref.current.getBoundingClientRect(),
      W = window.innerWidth,
      H = window.innerHeight;
    let x = tip.x + 18,
      y = tip.y - r.height / 2;
    if (x + r.width > W - 10) x = tip.x - r.width - 18;
    if (tip.kind === "text") {
      x = tip.x - r.width / 2;
      y = tip.y - r.height - 30;
    }
    setP({ x: clamp(x, 8, W - r.width - 8), y: clamp(y, 8, H - r.height - 8) });
  }, [tip]);
  if (!tip || !g.c) return null;
  return (
    <div className="g-pan g-tip" ref={ref} style={{ left: p.x, top: p.y }}>
      {tip.kind === "item" ? (
        <ItemCard it={tip.it} c={g.c} />
      ) : (
        <div className="g-item">
          <h3>{tip.title}</h3>
          {tip.sub && <div className="s">{tip.sub}</div>}
          <p>{tip.text}</p>
        </div>
      )}
    </div>
  );
}
const Win = ({ g, title, w, children, extra, tabs }) => (
  <div
    className="g-mod"
    onPointerDown={(e) => {
      if (e.target === e.currentTarget) g.modal(null);
    }}
  >
    <section className="g-pan g-win" style={{ "--w": (w || 860) + "px" }} role="dialog" aria-modal="true" aria-label={title}>
      <header>
        <h2>{title}</h2>
        {extra}
        <button className="x" onClick={() => g.modal(null)} aria-label="Close">
          ✕
        </button>
      </header>
      {tabs}
      <div className="g-body g-scroll">{children}</div>
    </section>
  </div>
);
const betterThanWorn = (c, it) => {
  const d = compareEquip(c, it);
  return d.dps + d.ehp * 0.55 > 0.05;
};

/* ---- character ---- */
function CharModal({ g, setTip }) {
  const c = g.c,
    s = computeStats(c),
    [sel, setSel] = useState(null),
    it = sel && c.gear[sel],
    C = CLASSES[c.cls],
    wp = c.gear.weapon,
    info = {
      str: C.main === "str" ? "Main attribute: damage. Also armor." : "Armor",
      agi: C.main === "agi" ? "Main attribute: damage. Also crit chance." : "Crit chance",
      int: C.main === "int" ? "Main attribute: damage. Also Haste." : "Haste",
      vit: "Health and regeneration",
    };
  const slot = (k) => (
    <ItemBtn
      key={k}
      it={c.gear[k]}
      c={c}
      setTip={setTip}
      on={sel === k}
      empty={SLOT_NAME[k]}
      onClick={() => setSel(sel === k ? null : k)}
    />
  );
  return (
    <Win g={g} title={c.name} w={900} extra={<Wallet c={c} mats={false} />}>
      <div className="g-cols">
        <div>
          <p className="g-mut" style={{ marginBottom: 8 }}>
            Level {c.level} {C.name}
            {c.asc ? `, Ascension ${c.asc}` : ""}. {fmt(c.kills)} kills, {c.done} quests, best rift +{c.rift.best}.
          </p>
          <div className="g-doll">
            <div>{["helm", "armor", "boots"].map(slot)}</div>
            <Hero cls={c.cls} pose={1} weapon={wp && wp.rar >= 2 ? RARITY[wp.rar].color : null} />
            <div>{["weapon", "ring", "relic"].map(slot)}</div>
          </div>
          {it ? (
            <div className="g-pan" style={{ marginTop: 10 }}>
              <ItemCard it={it} c={c} />
              <div className="g-btns" style={{ padding: "0 14px 13px" }}>
                <button
                  className="g-btn sm"
                  onClick={() => {
                    g.unequip(sel);
                    setSel(null);
                  }}
                >
                  Unequip
                </button>
              </div>
            </div>
          ) : (
            <div className="g-btns" style={{ marginTop: 12 }}>
              <button className="g-btn" onClick={() => g.modal("bag")}>
                Open bag
              </button>
              <button className="g-btn" onClick={() => g.equipBest()}>
                Equip best gear
              </button>
            </div>
          )}
        </div>
        <div>
          <h3 className="g-h">Attributes{c.attrPts > 0 && <span className="g-up"> ({c.attrPts} to spend)</span>}</h3>
          <div className="g-attr">
            {["str", "agi", "int", "vit"].map((a) => (
              <React.Fragment key={a}>
                <span>
                  {STAT_NAME[a]}
                  <small>{info[a]}</small>
                </span>
                <b>{s[a]}</b>
                <button
                  className="g-plus"
                  disabled={c.attrPts <= 0}
                  aria-label={`Add to ${STAT_NAME[a]}`}
                  onClick={(e) => g.spend(a, e.shiftKey ? 10 : 1)}
                >
                  +
                </button>
              </React.Fragment>
            ))}
          </div>
          <h3 className="g-h" style={{ marginTop: 15 }}>
            Combat
          </h3>
          <div className="g-stats">
            {[
              ["Damage per sec", fmt(s.dps)],
              ["Toughness", fmt(s.ehp)],
              ["Power", fmt(s.power)],
              ["Health", fmt(s.hp)],
              ["Crit chance", s.crit.toFixed(1) + "%"],
              ["Crit damage", Math.round(s.critDmg) + "%"],
              ["Haste", s.haste.toFixed(1) + "%"],
              ["Cooldowns", "-" + (s.cdr * 100).toFixed(1) + "%"],
              ["Armor", fmt(s.armor)],
              ["Damage taken", "-" + ((1 - (1 - s.dr) * s.taken) * 100).toFixed(1) + "%"],
              ["Lifesteal", s.leech.toFixed(1) + "%"],
              ["Move speed", "+" + s.speedPct.toFixed(1) + "%"],
              ["Health per sec", s.regen.toFixed(1)],
              ["Gold found", "+" + Math.round(s.gold) + "%"],
            ].map(([k, v]) => (
              <div key={k}>
                <span>{k}</span>
                <b>{v}</b>
              </div>
            ))}
          </div>
          {Object.keys(s.uniq).length > 0 && (
            <>
              <h3 className="g-h" style={{ marginTop: 15 }}>
                Legendary powers
              </h3>
              {Object.keys(s.uniq).map((u) => (
                <p key={u} style={{ marginBottom: 5 }}>
                  <b style={{ color: RARITY[4].color }}>{UNIQUES[u].name}.</b> {UNIQUES[u].text}
                </p>
              ))}
            </>
          )}
        </div>
      </div>
    </Win>
  );
}
/* ---- talents ---- */
function TalentModal({ g }) {
  const c = g.c,
    [sel, setSel] = useState([0, 0]),
    T0 = TALENTS[c.cls],
    [bi, ti] = sel,
    n = T0[bi].nodes[ti],
    r = c.tal[n.id] || 0,
    can = canTalent(c, bi, ti),
    sp = talentSpent(c, T0[bi]),
    cost = g.respecCost();
  return (
    <Win
      g={g}
      title="Talents"
      w={860}
      extra={
        <b className={c.talentPts ? "g-up" : "g-mut"}>
          {c.talentPts} point{c.talentPts === 1 ? "" : "s"}
        </b>
      }
    >
      <div className="g-tal">
        {T0.map((b, i) => (
          <div className="g-br" key={b.name} style={{ "--tint": rgba(b.color, 0.2) }}>
            <h3 style={{ color: mixHex(b.color, "#ffffff", 0.35) }}>{b.name}</h3>
            {b.nodes.map((t, k) => {
              const v = c.tal[t.id] || 0,
                ok = canTalent(c, i, k),
                open = talentSpent(c, b) >= TIER_REQ[k];
              return (
                <button
                  key={t.id}
                  className={
                    "g-node" +
                    (ok ? " can" : "") +
                    (v ? " has" : "") +
                    (v === t.max ? " max" : "") +
                    (!open ? " lock" : "") +
                    (bi === i && ti === k ? " on" : "")
                  }
                  onClick={() => setSel([i, k])}
                  onDoubleClick={() => g.learn(i, k)}
                >
                  <b>{t.name}</b>
                  <small>
                    {v} / {t.max}
                  </small>
                </button>
              );
            })}
          </div>
        ))}
      </div>
      <div className="g-nd">
        <div>
          <b style={{ fontSize: 18 }}>{n.name}</b>
          <p>{n.desc(Math.max(1, r))}</p>
          {r > 0 && r < n.max && <p className="g-mut">Next: {n.desc(r + 1)}</p>}
          {sp < TIER_REQ[ti] && (
            <p className="g-dn">
              Needs {TIER_REQ[ti]} points in {T0[bi].name}
            </p>
          )}
        </div>
        <div style={{ flex: "none", display: "grid", gap: 7 }}>
          <button className="g-btn pri" disabled={!can} onClick={() => g.learn(bi, ti)}>
            {r >= n.max ? "Mastered" : "Learn"}
          </button>
          <button className="g-btn sm" onClick={() => g.respec()}>
            Reset{cost ? ` (${fmt(cost)}g)` : ""}
          </button>
        </div>
      </div>
    </Win>
  );
}
/* ---- bag ---- */
function BagModal({ g, setTip }) {
  const c = g.c,
    [sel, setSel] = useState(null),
    it = sel && c.bag.find((x) => x.id === sel),
    order = useMemo(() => [...c.bag].sort((a, b) => b.rar - a.rar || b.ilvl - a.ilvl), [c.bag]),
    better = useMemo(() => new Set(c.bag.filter((x) => betterThanWorn(c, x)).map((x) => x.id)), [c.bag, c.gear, c.level]),
    junk = c.bag.filter((x) => x.rar <= 1 && !better.has(x.id)).map((x) => x.id);
  return (
    <Win g={g} title="Bag" w={900} extra={<Wallet c={c} />}>
      <div className="g-cols">
        <div>
          <div className="g-grid">
            {Array.from({ length: BAG_SIZE }, (_, i) => {
              const x = order[i];
              return (
                <ItemBtn
                  key={x ? x.id : "e" + i}
                  it={x}
                  c={c}
                  setTip={setTip}
                  on={x && sel === x.id}
                  arrow={x && better.has(x.id)}
                  onClick={
                    x
                      ? () => {
                          if (sel === x.id) {
                            g.equip(x.id);
                            setSel(null);
                            setTip(null);
                          } else setSel(x.id);
                        }
                      : undefined
                  }
                />
              );
            })}
          </div>
          <p className="g-mut" style={{ marginTop: 8 }}>
            {c.bag.length} of {BAG_SIZE}. Tap an item twice to equip it. Green arrows mark upgrades.
          </p>
        </div>
        <div>
          {it ? (
            <div className="g-pan">
              <ItemCard it={it} c={c} />
              <div className="g-btns" style={{ padding: "0 14px 13px" }}>
                <button
                  className="g-btn pri"
                  onClick={() => {
                    g.equip(it.id);
                    setSel(null);
                  }}
                >
                  Equip
                </button>
                <button
                  className="g-btn"
                  onClick={() => {
                    g.salvage([it.id]);
                    setSel(null);
                  }}
                >
                  Salvage
                </button>
              </div>
            </div>
          ) : (
            <div className="g-note">
              Pick an item to see how it compares with what you are wearing. Salvaging turns gear into essence and ore for the forge.
            </div>
          )}
          <div className="g-btns" style={{ marginTop: 11 }}>
            <button
              className="g-btn"
              onClick={() => {
                g.equipBest();
                setSel(null);
              }}
            >
              Equip best gear
            </button>
            <button
              className="g-btn"
              disabled={!junk.length}
              onClick={() => {
                g.salvage(junk);
                setSel(null);
              }}
            >
              Salvage {junk.length} common and uncommon
            </button>
          </div>
        </div>
      </div>
    </Win>
  );
}
/* ---- map ---- */
function MapModal({ g }) {
  const cv = useRef(null),
    c = g.c,
    w = g.reach,
    [who, setWho] = useState(null),
    [, tick] = useState(0),
    near = g.rift ? [] : g.net.mates,
    sel = near.find((m) => m.id === who) || near[0];
  useSignal(g.net.sig);
  useEffect(() => {
    const i = setInterval(() => tick((n) => n + 1), 500);
    return () => clearInterval(i);
  }, []);
  useEffect(() => {
    let raf = 0,
      n = 0;
    const f = () => {
      raf = requestAnimationFrame(f);
      if (n++ % 4) return;
      const el = cv.current;
      if (!el || !w) return;
      const s = el.clientWidth,
        d = Math.min(2, window.devicePixelRatio || 1);
      if (el.width !== Math.round(s * d)) el.width = el.height = Math.round(s * d);
      while (!w.map || w.mapY < 300) {
        if (w.mapStep(24)) break;
        if (w.mapY % 96 === 0) break;
      }
      const q = el.getContext("2d");
      q.setTransform(d, 0, 0, d, 0, 0);
      q.fillStyle = "#07050c";
      q.fillRect(0, 0, s, s);
      q.imageSmoothingEnabled = true;
      if (w.map) q.drawImage(w.map, 0, 0, s, s);
      const at = (x, y) => [(x / w.mapSpan + 0.5) * s, (y / w.mapSpan + 0.5) * s];
      for (const z of ZONE_KEYS) {
        const [a, b] = at(w.boss[z].x, w.boss[z].y);
        q.fillStyle = "rgba(20,4,12,.8)";
        q.strokeStyle = "#ff6ad0";
        q.lineWidth = 2;
        q.beginPath();
        q.arc(a, b, 9, 0, TAU);
        q.fill();
        q.stroke();
        q.fillStyle = "#ffd0f0";
        q.font = `700 13px ${FONT_UI}`;
        q.textAlign = "center";
        q.textBaseline = "middle";
        q.fillText("W", a, b + 0.5);
      }
      if (!g.rift) {
        for (const b of g.bots) {
          const [x, y] = at(b.x, b.y);
          q.fillStyle = "#8accff";
          q.beginPath();
          q.arc(x, y, 2.4, 0, TAU);
          q.fill();
        }
        const Q = g.questSpot();
        if (Q) {
          const [x, y] = at(Q.x, Q.y);
          q.fillStyle = "#ffd84a";
          q.strokeStyle = "#2a1605";
          q.lineWidth = 2;
          poly(q, [x, y - 9, x + 7, y, x, y + 9, x - 7, y]);
          q.fill();
          q.stroke();
        }
        const [x, y] = at(g.p.x, g.p.y);
        q.save();
        q.translate(x, y);
        q.rotate(g.p.aim);
        q.fillStyle = "#fff";
        q.strokeStyle = "#000";
        q.lineWidth = 2;
        poly(q, [10, 0, -7, -6.5, -3, 0, -7, 6.5]);
        q.fill();
        q.stroke();
        q.restore();
      }
    };
    f();
    return () => cancelAnimationFrame(raf);
  }, [g, w]);
  const pos = (z) => {
    const p = z === "hub" ? { x: 0, y: 0 } : w.way[z];
    const [tx, ty] = { hub: ["-50%", "-50%"], woods: ["-94%", "0%"], ash: ["-6%", "0%"], cavern: ["-50%", "-96%"] }[z];
    return { left: (p.x / w.mapSpan + 0.5) * 100 + "%", top: (p.y / w.mapSpan + 0.5) * 100 + "%", "--tx": tx, "--ty": ty };
  };
  return (
    <Win g={g} title="The Reach" w={760}>
      {g.rift && (
        <p className="g-note" style={{ marginBottom: 10 }}>
          You are inside a rift. Travelling abandons it.
        </p>
      )}
      <div className="g-map">
        <canvas ref={cv} />
        {!g.rift &&
          g.net.mates.map((m) => (
            <button
              key={m.id}
              className={"g-mm8" + (sel === m ? " on" : "")}
              style={{ left: (m.x / w.mapSpan + 0.5) * 100 + "%", top: (m.y / w.mapSpan + 0.5) * 100 + "%" }}
              onClick={() => setWho(m.id)}
              aria-label={`${m.name}, level ${m.level}`}
            >
              <i />
              <span>{m.name}</span>
            </button>
          ))}
        {["hub", ...ZONE_KEYS].map((z) => (
          <button key={z} style={pos(z)} disabled={!c.way[z]} onClick={() => g.travel(z)}>
            {z === "hub" ? "Lanternrest" : ZONES[z].name.replace("The ", "")}
            {z !== "hub" && `\u2002${ZONES[z].min}-${ZONES[z].max}`}
          </button>
        ))}
      </div>
      {near.length > 1 && (
        <div className="g-btns" style={{ marginTop: 9, justifyContent: "flex-start" }}>
          {near.map((m) => (
            <button key={m.id} className={"g-btn sm" + (sel === m ? " pri" : "")} onClick={() => setWho(m.id)}>
              {m.name}
            </button>
          ))}
        </div>
      )}
      {sel && (
        <div className="g-li" style={{ marginTop: 9 }}>
          <span className="g-dotm" />
          <div>
            <h4>{sel.name}</h4>
            <p className="g-mut">
              Level {sel.level} {CLASSES[sel.cls].name}
            </p>
          </div>
          <button className="g-btn pri" onClick={() => g.joinMate(sel.id)}>
            Teleport to Party Member
          </button>
        </div>
      )}
      <p className="g-mut" style={{ marginTop: 9 }}>
        Tap a name to travel to a waystone you have found. W marks a wyrm's lair, the gold diamond is your quest,{" "}
        {g.net.peers.size ? "cyan dots are other players." : "blue dots are other players."}
      </p>
    </Win>
  );
}
/* ---- players online ---- */
function MateRow({ g, m }) {
  const z = m.zone === "rift" ? "In a rift" : m.away ? "Away" : ZONES[m.zone] ? ZONES[m.zone].name : "",
    ok = m.pos && !m.away && m.zone !== "rift";
  return (
    <div className="g-li">
      <span className="g-dotm" />
      <div>
        <h4>{m.name}</h4>
        <p className="g-mut">
          Level {m.level} {CLASSES[m.cls].name}, {z}
        </p>
      </div>
      <button className="g-btn sm" disabled={!ok || !g.p} onClick={() => g.joinMate(m.id)}>
        Teleport
      </button>
    </div>
  );
}
function PlayersModal({ g }) {
  const s = useSignal(g.net.sig),
    [, tick] = useState(0);
  useSignal(g.sig.setVer);
  useEffect(() => {
    const i = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(i);
  }, []);
  const L = [...g.net.peers.values()].filter((m) => m.name),
    c = g.c,
    copy = async () => {
      const url = window.location.origin + window.location.pathname;
      try {
        if (navigator.share && g.touch) await navigator.share({ title: "Gloamreach", text: "Come play Gloamreach with me", url });
        else {
          await navigator.clipboard.writeText(url);
          g.toast("Game link copied", "cloud");
        }
      } catch (e) {
        /* cancelled */
      }
    };
  const note = {
    off: g.set.online ? "Multiplayer needs the cloud settings filled in." : "Multiplayer is off. You are playing solo.",
    ready: "Enter the Reach and you join your friends automatically.",
    connecting: "Connecting to the shard...",
    live: L.length ? "" : "Nobody else is here yet. The other heroes in town are simulated, and step aside when a real player joins.",
  }[s.mode];
  return (
    <Win
      g={g}
      title="Players online"
      w={560}
      extra={
        s.mode === "live" && (
          <b className="g-up">
            {s.n}/{SHARD_CAP}
          </b>
        )
      }
    >
      <div className="g-set">
        <Toggle
          id="t-online"
          on={g.set.online}
          set={(v) => g.setting("online", v)}
          label="Multiplayer shard"
          sub="Share the world with up to 15 other players"
        />
        {note && <p className="g-note">{note}</p>}
        {s.mode === "live" && (
          <div className="g-list">
            {c && (
              <div className="g-li">
                <span className="g-dotm me" />
                <div>
                  <h4>{c.name} (you)</h4>
                  <p className="g-mut">
                    Level {c.level} {CLASSES[c.cls].name}
                  </p>
                </div>
              </div>
            )}
            {L.map((m) => (
              <MateRow key={m.id} g={g} m={m} />
            ))}
          </div>
        )}
        {s.mode === "live" && !s.relay && DEFAULT_RELAY_URL && (
          <p className="g-mut">The fast connection is still waking up. Movement may look rougher for a minute.</p>
        )}
        <div className="g-btns">
          <button className="g-btn" onClick={copy}>
            Invite a friend
          </button>
        </div>
      </div>
    </Win>
  );
}
/* ---- town ---- */
function SmithModal({ g, setTip }) {
  const c = g.c,
    all = [...SLOTS.map((s) => c.gear[s]).filter(Boolean), ...c.bag],
    [sel, setSel] = useState(all[0] && all[0].id),
    it = g.findItem(sel) || all[0],
    up = it && upgradeCost(it),
    rf = it && reforgeCost(it),
    nx = it && it.up < MAX_UP ? { ...it, up: it.up + 1 } : null;
  return (
    <Win g={g} title="Brannoc's forge" w={900} extra={<Wallet c={c} />}>
      <div className="g-cols">
        <div>
          <h3 className="g-h">Equipped</h3>
          <div className="g-grid">
            {SLOTS.map(
              (s) => c.gear[s] && <ItemBtn key={s} it={c.gear[s]} on={it && it.id === c.gear[s].id} onClick={() => setSel(c.gear[s].id)} />
            )}
          </div>
          <h3 className="g-h" style={{ marginTop: 13 }}>
            In your bag
          </h3>
          {c.bag.length ? (
            <div className="g-grid">
              {[...c.bag]
                .sort((a, b) => b.rar - a.rar || b.ilvl - a.ilvl)
                .map((x) => (
                  <ItemBtn key={x.id} it={x} on={it && it.id === x.id} onClick={() => setSel(x.id)} />
                ))}
            </div>
          ) : (
            <p className="g-mut">Nothing in here yet.</p>
          )}
        </div>
        {it ? (
          <div className="g-pan">
            <ItemCard it={it} c={c} compare={false} />
            <div style={{ padding: "0 14px 14px", display: "grid", gap: 12 }}>
              <div>
                <h3 className="g-h">Upgrade</h3>
                {nx ? (
                  <>
                    <p className="g-mut">
                      {Object.keys(baseStats(it))
                        .map((k) => `${STAT_NAME[k]} ${statText(k, baseStats(it)[k])} to ${statText(k, baseStats(nx)[k])}`)
                        .join(", ")}
                    </p>
                    <div className="g-btns" style={{ alignItems: "center", marginTop: 7 }}>
                      <button className="g-btn pri" onClick={() => g.upgrade(it.id)}>
                        Upgrade to +{it.up + 1}
                      </button>
                      <Cost cost={up} c={c} />
                    </div>
                  </>
                ) : (
                  <p className="g-mut">This is as good as Brannoc can make it.</p>
                )}
              </div>
              {it.aff.length > 0 && (
                <div>
                  <h3 className="g-h">Reforge a property</h3>
                  <div className="g-btns">
                    {it.aff.map((a, i) => (
                      <button key={i} className="g-btn sm" onClick={() => g.reforge(it.id, i)}>
                        {STAT_NAME[a.k]} +{statText(a.k, affVal(it, a))}
                      </button>
                    ))}
                  </div>
                  <p className="g-mut" style={{ marginTop: 6, display: "flex", gap: 8, flexWrap: "wrap" }}>
                    Each reroll costs <Cost cost={rf} c={c} />
                  </p>
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className="g-note">Bring Brannoc some gear.</div>
        )}
      </div>
    </Win>
  );
}
function ShopModal({ g, setTip }) {
  const c = g.c,
    better = new Set(c.bag.filter((x) => betterThanWorn(c, x)).map((x) => x.id)),
    junk = c.bag.filter((x) => x.rar <= 1 && !better.has(x.id));
  useEffect(() => {
    if (Date.now() - (g.stockT || 0) > 300000 || c.level > g.stockL + 1) {
      g.makeStock();
      g.changed();
    }
  }, [g]);
  const pot = (k, n, t) => (
    <div className="g-li pot">
      <div style={{ width: 44, flex: "none" }}>
        <img src={iconUrl(k)} alt="" width="44" height="44" />
      </div>
      <div>
        <h4>
          {n} <span className="g-mut">({c.pots[k]})</span>
        </h4>
        <p className="g-mut">{t}</p>
      </div>
      <div className="g-btns" style={{ flex: "none", justifyContent: "flex-end" }}>
        <button className="g-btn sm" onClick={() => g.buyPot(k)}>
          {fmt(g.potPrice(k))}g
        </button>
        <button className="g-btn sm" onClick={() => g.buyPot(k, 5)}>
          5 for {fmt(g.potPrice(k) * 5)}g
        </button>
        <button className="g-btn sm" disabled={c.mats.herb < 2} onClick={() => g.brew(k)}>
          Brew 2 (2 moonpetal)
        </button>
      </div>
    </div>
  );
  return (
    <Win g={g} title="Sefa's stall" w={840} extra={<Wallet c={c} />}>
      <div className="g-list">
        {pot("hp", "Health potion", "Restores 45% of your health.")}
        {pot("en", "Elixir", "Refills your resource and stamina, and boosts damage.")}
      </div>
      <h3 className="g-h" style={{ marginTop: 16 }}>
        Gear for a {CLASSES[c.cls].name}
      </h3>
      <div className="g-list">
        {g.stock.map((it) => (
          <div className="g-li" key={it.id}>
            <ItemBtn it={it} c={c} setTip={setTip} arrow={betterThanWorn(c, it)} />
            <div>
              <h4 style={{ color: rarOf(it).color }}>{it.name}</h4>
              <p className="g-mut">
                {SLOT_NAME[it.slot]}, item level {it.ilvl}.{" "}
                {(() => {
                  const d = compareEquip(c, it);
                  return `Damage ${d.dps >= 0 ? "+" : ""}${d.dps.toFixed(1)}%, toughness ${d.ehp >= 0 ? "+" : ""}${d.ehp.toFixed(1)}%`;
                })()}
              </p>
            </div>
            <button className="g-btn sm" onClick={() => g.buy(it.id)}>
              {fmt(buyPrice(it))}g
            </button>
          </div>
        ))}
      </div>
      <div className="g-btns" style={{ marginTop: 13 }}>
        <button className="g-btn" disabled={!junk.length} onClick={() => g.sell(junk.map((x) => x.id))}>
          Sell {junk.length} common and uncommon ({fmt(junk.reduce((a, x) => a + itemValue(x), 0))}g)
        </button>
      </div>
    </Win>
  );
}
function BoardModal({ g }) {
  const c = g.c,
    s = g.story(),
    rew = (q) => `${fmt(q.gold)} gold${q.item ? `, ${RARITY[q.item].name.toLowerCase()} or better gear` : ""}`;
  const next = 5 - (c.done % 5);
  return (
    <Win g={g} title="Quest board" w={760}>
      {s && (
        <>
          <h3 className="g-h">Your story</h3>
          <div className="g-li">
            <div>
              <h4>{s.title}</h4>
              <p>{s.text}</p>
              <p className="g-mut">Reward: {rew(s)}</p>
              <div className="g-prog">
                <i style={{ width: (c.storyHave / s.need) * 100 + "%" }} />
              </div>
            </div>
            <b>
              {c.storyHave}/{s.need}
            </b>
          </div>
        </>
      )}
      {c.bounties.length > 0 && (
        <>
          <h3 className="g-h" style={{ marginTop: 14 }}>
            Accepted
          </h3>
          <div className="g-list">
            {c.bounties.map((b) => (
              <div className="g-li" key={b.id}>
                <div>
                  <h4>{b.title}</h4>
                  <p className="g-mut">{b.text}</p>
                  <div className="g-prog">
                    <i style={{ width: (b.have / b.need) * 100 + "%" }} />
                  </div>
                </div>
                <b>
                  {b.have}/{b.need}
                </b>
                <button className="g-btn sm bad" onClick={() => g.abandon(b.id)}>
                  Drop
                </button>
              </div>
            ))}
          </div>
        </>
      )}
      <h3 className="g-h" style={{ marginTop: 14 }}>
        Bounties
      </h3>
      <div className="g-list">
        {g.offers.map((o) => (
          <div className="g-li" key={o.id}>
            <div>
              <h4>{o.title}</h4>
              <p className="g-mut">
                {o.text} Reward: {rew(o)}
              </p>
            </div>
            <button className="g-btn sm" onClick={() => g.accept(o.id)}>
              Accept
            </button>
          </div>
        ))}
      </div>
      <p className="g-note" style={{ marginTop: 13 }}>
        Quests hand themselves in the moment you finish them. {next} more until your next milestone: 8 essence and an epic or better item.
      </p>
    </Win>
  );
}
function RiftModal({ g }) {
  const c = g.c,
    max = c.rift.best + 1,
    [t, setT] = useState(clamp(c.rift.sel > c.rift.best ? c.rift.sel : max, 1, max)),
    aff = Object.keys(RIFT_AFFIXES).filter((k) => RIFT_AFFIXES[k].from <= t),
    n = t < 2 ? 0 : t < 4 ? 1 : t < 7 ? 2 : 3,
    L = useMemo(() => g.riftBoard(t), [g, t, c.rift.runs]);
  return (
    <Win g={g} title="Mythic rift" w={820}>
      <div className="g-cols">
        <div>
          <div className="g-tier">
            <button className="g-plus" disabled={t <= 1} aria-label="Lower tier" onClick={() => setT(t - 1)}>
              -
            </button>
            <b>+{t}</b>
            <button className="g-plus" disabled={t >= max} aria-label="Higher tier" onClick={() => setT(t + 1)}>
              +
            </button>
          </div>
          <p>Clear {`five platforms`} of enemies to bring down the gate, then defeat the Rift Tyrant before the clock runs out.</p>
          <div className="g-stats" style={{ margin: "11px 0" }}>
            <div>
              <span>Time limit</span>
              <b>5:30</b>
            </div>
            <div>
              <span>Enemy health</span>
              <b>+{Math.round((Math.pow(1.13, t - 1) * 1.2 - 1) * 100)}%</b>
            </div>
            <div>
              <span>Reward level</span>
              <b>{c.level + Math.floor(t * 0.9)}</b>
            </div>
            <div>
              <span>Enemy damage</span>
              <b>+{Math.round((Math.pow(1.075, t - 1) * 1.05 - 1) * 100)}%</b>
            </div>
          </div>
          <p className="g-mut">
            {n ? `${n} random modifier${n > 1 ? "s" : ""} from: ` : "No modifiers at this tier."}
            {n > 0 && aff.map((a) => RIFT_AFFIXES[a].name).join(", ")}
          </p>
          {n > 0 && (
            <ul style={{ margin: "7px 0 0", paddingLeft: 18, fontSize: 14.5 }} className="g-mut">
              {aff.map((a) => (
                <li key={a}>
                  {RIFT_AFFIXES[a].name}: {RIFT_AFFIXES[a].text}
                </li>
              ))}
            </ul>
          )}
          <button
            className="g-btn pri"
            style={{ marginTop: 14, width: "100%", minHeight: 50, fontSize: 19 }}
            onClick={() => g.enterRift(t)}
          >
            Enter the rift
          </button>
          <p className="g-mut" style={{ marginTop: 8 }}>
            The first chest always holds an epic or better. Beat the clock for a second chest, beat it by 40% for a third and a two-tier
            jump.
          </p>
        </div>
        <div>
          <h3 className="g-h">Fastest at +{t}</h3>
          <table className="g-lb">
            <tbody>
              {L.map((r, i) => (
                <tr key={i} className={r.me ? "me" : ""}>
                  <td>{i + 1}</td>
                  <td>{r.name}</td>
                  <td className="g-mut">{CLASSES[r.cls].name}</td>
                  <td>{mmss(r.time)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <h3 className="g-h" style={{ marginTop: 14 }}>
            Your runs
          </h3>
          {c.rift.runs.length ? (
            <table className="g-lb">
              <tbody>
                {c.rift.runs.slice(0, 6).map((r, i) => (
                  <tr key={i}>
                    <td>+{r.tier}</td>
                    <td className={r.timed ? "g-up" : "g-dn"}>{r.timed ? "In time" : "Over time"}</td>
                    <td>{mmss(r.time)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="g-mut">No clears yet.</p>
          )}
        </div>
      </div>
    </Win>
  );
}

/* ---- settings ---- */
/* Copies, or opens the share sheet on a phone. Shows the link as text if neither is allowed. */
function LinkButtons({ g, pri }) {
  const S = g.saves,
    [msg, setMsg] = useState(""),
    [raw, setRaw] = useState(false),
    done = () => {
      if (g.c) {
        g.c.tips = { ...g.c.tips, link: 1 };
        g.persist();
      }
    };
  const copy = async () => {
      try {
        await navigator.clipboard.writeText(S.link());
        setMsg("Copied. Keep it private.");
        done();
      } catch (e) {
        setRaw(true);
        setMsg("Select the link and copy it.");
      }
    },
    share = async () => {
      try {
        await navigator.share({ title: "My Gloamreach save", url: S.link() });
        setMsg("Keep it private.");
        done();
      } catch (e) {
        if (e && e.name !== "AbortError") copy();
      }
    },
    can = typeof navigator !== "undefined" && !!navigator.share && g.touch;
  return (
    <div>
      <div className="g-btns" style={{ alignItems: "center" }}>
        {can && (
          <button className={"g-btn" + (pri ? " pri" : "")} onClick={share}>
            Send my save link
          </button>
        )}
        <button className={"g-btn" + (pri && !can ? " pri" : "")} onClick={copy}>
          Copy my save link
        </button>
        <span className="g-mut" role="status">
          {msg}
        </span>
      </div>
      {raw && (
        <input
          id="save-link"
          className="g-in"
          style={{ marginTop: 8 }}
          readOnly
          value={S.link()}
          aria-label="Your save link"
          onFocus={(e) => e.target.select()}
        />
      )}
    </div>
  );
}
/* What players see when the game already comes with a cloud set up. */
function PlayerCloud({ g }) {
  const S = g.saves,
    [v, setV] = useState(""),
    [msg, setMsg] = useState(""),
    [ask, setAsk] = useState(false),
    use = () => {
      const s = slotFrom(v);
      if (!s) {
        setMsg("That doesn't look like a save link.");
        return;
      }
      if (s === S.cfg.slot) {
        setMsg("This device already uses that save.");
        return;
      }
      setMsg("");
      setV("");
      S.invite.set(s);
    };
  return (
    <>
      <div>
        <h3 className="g-h">Your save link</h3>
        <p className="g-mut" style={{ marginBottom: 8 }}>
          Open it on your other devices to play the same heroes there. Keep a copy too: it brings your heroes back if this browser clears
          its data. Anyone with the link can play your save, so don't share it.
        </p>
        <LinkButtons g={g} />
      </div>
      <div>
        <h3 className="g-h">Bring in a save</h3>
        <p className="g-mut" style={{ marginBottom: 8 }}>
          Paste the save link from your other device. Use this after adding the game to your Home Screen.
        </p>
        <div className="g-row">
          <input
            id="save-in"
            className="g-in"
            style={{ flex: 1 }}
            value={v}
            onChange={(e) => setV(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && use()}
            placeholder="Paste your save link"
            aria-label="Save link"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
          />
          <button className="g-btn" disabled={!v.trim()} onClick={use}>
            Use it
          </button>
        </div>
        {msg && (
          <p className="g-mut" role="status" style={{ marginTop: 6 }}>
            {msg}
          </p>
        )}
      </div>
      <div className="g-btns">
        {ask ? (
          <>
            <button
              className="g-btn sm bad"
              onClick={async () => {
                setAsk(false);
                const ok = await S.setConfig({ slot: "auto" });
                setMsg(
                  ok
                    ? "New link ready. The old one no longer follows this device."
                    : "New link ready. It will sync when you are back online."
                );
              }}
            >
              Replace my link
            </button>
            <button className="g-btn sm" onClick={() => setAsk(false)}>
              Keep it
            </button>
            <span className="g-mut">Your other devices will need the new link.</span>
          </>
        ) : (
          <button className="g-btn sm" onClick={() => setAsk(true)}>
            I shared my link by mistake
          </button>
        )}
      </div>
    </>
  );
}
/* Asked before a device joins the save behind a link, so a stray link never swaps anyone's heroes. */
function InvitePrompt({ g }) {
  const S = g.saves,
    slot = useSignal(S.invite),
    [found, setFound] = useState(null),
    [busy, setBusy] = useState(false),
    look = useCallback(() => {
      if (!slot) return;
      setFound(null);
      S.look(slot).then(
        (L) => setFound(L),
        () => setFound("offline")
      );
    }, [slot, S]);
  useEffect(() => {
    look();
  }, [look]);
  if (!slot) return null;
  const L = Array.isArray(found) ? found : [],
    mine = Object.keys(S.data.chars).length > 0,
    no = () => S.invite.set(null),
    yes = async () => {
      setBusy(true);
      const ok = await S.setConfig({ slot });
      setBusy(false);
      S.invite.set(null);
      if (!ok) g.toast("Saved. It will sync when you are back online.", "cloud");
      g.changed();
    };
  return (
    <div className="g-mod" style={{ zIndex: 60 }}>
      <section className="g-pan g-win" style={{ "--w": "480px" }} role="dialog" aria-modal="true" aria-label="Use the save from this link?">
        <header>
          <h2>Use the save from this link?</h2>
        </header>
        <div className="g-body g-scroll">
          <div className="g-set">
            {found === null && <p>Looking it up...</p>}
            {found === "offline" && <p>The cloud can't be reached right now. Check your connection and try again.</p>}
            {Array.isArray(found) && !L.length && (
              <p>There are no heroes behind this link yet. Play on the first device for a moment, then try again.</p>
            )}
            {L.length > 0 && (
              <>
                <div className="g-list">
                  {L.map((c) => (
                    <div className="g-li" key={c.cls}>
                      <div>
                        <h4>{c.name}</h4>
                        <p className="g-mut">
                          Level {c.level} {CLASSES[c.cls].name}
                        </p>
                      </div>
                    </div>
                  ))}
                </div>
                <p>
                  Say yes only if this is your own save. This device will play and save to it from now on.
                  {mine &&
                    " Heroes already on this device join it. If both have the same class, the further-along one stays and the other goes to your backups."}
                </p>
              </>
            )}
            <div className="g-btns">
              {L.length > 0 && (
                <button className="g-btn pri" disabled={busy} onClick={yes}>
                  {busy ? "Joining..." : "Yes, it's mine"}
                </button>
              )}
              {found === "offline" && (
                <button className="g-btn pri" onClick={look}>
                  Try again
                </button>
              )}
              <button className="g-btn" disabled={busy} onClick={no}>
                {L.length ? "No, keep my own" : "Close"}
              </button>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
function KeepModal({ g }) {
  return (
    <Win g={g} title="Keep your hero safe" w={500}>
      <div className="g-set">
        <p>Your progress is in the cloud, but only this browser knows it is yours. Safari can clear that after a week without a visit.</p>
        <p className="g-mut">Send yourself your save link once. It brings your hero back, and it lets you play on your other devices.</p>
        <LinkButtons g={g} pri />
        <div className="g-btns">
          <button className="g-btn sm" onClick={() => g.modal(null)}>
            Later
          </button>
        </div>
      </div>
    </Win>
  );
}
function CloudTab({ g }) {
  const S = g.saves,
    simple = S.own && !S.sandbox && !!DEFAULT_SUPABASE_URL && !!DEFAULT_SUPABASE_ANON_KEY,
    [adv, setAdv] = useState(false),
    st = useSignal(S.status),
    [f, setF] = useState({ url: S.cfg.url, key: S.cfg.key, slot: S.cfg.slot }),
    [res, setRes] = useState(null),
    [busy, setBusy] = useState(false),
    [sql, setSql] = useState(false),
    [cp, setCp] = useState(""),
    set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const test = async () => {
      setBusy(true);
      setRes(null);
      setRes(await S.test(f));
      setBusy(false);
    },
    save = async () => {
      if (isSecretKey(f.key)) {
        setRes({ ok: false, msg: SECRET_MSG });
        return;
      }
      setBusy(true);
      setRes(null);
      const ok = await S.setConfig({ url: f.url.trim(), key: f.key.trim(), slot: slotFrom(f.slot) || f.slot.trim() || DEFAULT_SAVE_SLOT });
      setBusy(false);
      setRes(
        ok && S.provider instanceof SupabaseProvider
          ? { ok: true, msg: "Saved. Progress now syncs through Supabase." }
          : f.url && f.key
            ? await S.test(f)
            : { ok: true, msg: "Saved." }
      );
    },
    copy = async () => {
      try {
        await navigator.clipboard.writeText(SETUP_SQL);
        setCp("Copied");
      } catch (e) {
        setCp("Select the text and copy it");
      }
    };
  return (
    <div className="g-set">
      <div className={"g-note " + (st.s === "synced" ? "ok" : st.s === "offline" ? "no" : "")}>
        <b>{st.label}.</b> {st.detail}
      </div>
      {S.sandbox && (
        <div className="g-note">
          You are playing inside claude.ai, which blocks calls to other sites. Here, saves sync between your devices through this page's own
          private storage. Supabase takes over when you host the game yourself.
        </div>
      )}
      {simple && <PlayerCloud g={g} />}
      {simple && (
        <button className="g-btn sm" style={{ justifySelf: "start" }} onClick={() => setAdv(!adv)} aria-expanded={adv}>
          {adv ? "Hide" : "Show"} project settings
        </button>
      )}
      {(!simple || adv) && (
        <>
          <div>
            <label htmlFor="sb-url">Supabase URL</label>
            <input
              id="sb-url"
              className="g-in"
              value={f.url}
              onChange={set("url")}
              placeholder="https://yourproject.supabase.co"
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              inputMode="url"
            />
          </div>
          <div>
            <label htmlFor="sb-key">Anon or publishable key</label>
            <input
              id="sb-key"
              className="g-in"
              value={f.key}
              onChange={set("key")}
              placeholder="eyJ... or sb_publishable_..."
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
            />
          </div>
          <div>
            <label htmlFor="sb-slot">Save slot ID</label>
            <input
              id="sb-slot"
              className="g-in"
              value={f.slot}
              onChange={set("slot")}
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
            />
            <p className="g-mut" style={{ marginTop: 4 }}>
              Use the same slot on every device. Anyone who has your key and slot ID can read this save, so make the ID hard to guess.
            </p>
          </div>
          <div className="g-btns">
            <button className="g-btn" disabled={busy} onClick={test}>
              Test connection
            </button>
            <button className="g-btn pri" disabled={busy} onClick={save}>
              Save and connect
            </button>
            <button
              className="g-btn"
              disabled={busy || !S.provider}
              onClick={async () => {
                setBusy(true);
                await S.resume();
                setBusy(false);
              }}
            >
              Sync now
            </button>
          </div>
          {res && (
            <div className={"g-note " + (res.ok ? "ok" : "no")} role="status">
              {res.msg}
            </div>
          )}
          <div>
            <button className="g-btn sm" onClick={() => setSql(!sql)} aria-expanded={sql}>
              {sql ? "Hide" : "Show"} table setup SQL
            </button>
            {sql && (
              <div style={{ marginTop: 9 }}>
                <pre className="g-code g-scroll">{SETUP_SQL}</pre>
                <div className="g-btns" style={{ marginTop: 8, alignItems: "center" }}>
                  <button className="g-btn sm" onClick={copy}>
                    Copy SQL
                  </button>
                  <span className="g-mut">{cp}</span>
                </div>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
function SavesTab({ g }) {
  useSignal(g.sig.ver);
  const S = g.saves,
    [n, bump] = useState(0),
    [ask, setAsk] = useState(null),
    [code, setCode] = useState(""),
    [msg, setMsg] = useState(""),
    L = S.backups(),
    copy = async () => {
      const t = JSON.stringify(S.data);
      try {
        await navigator.clipboard.writeText(t);
        setMsg("Save code copied");
      } catch (e) {
        setCode(t);
        setMsg("Copy the text from the box");
      }
    },
    load = () => {
      try {
        const d = S.clean(JSON.parse(code));
        if (!Object.keys(d.chars).length) throw new Error("empty");
        S.backup("Before importing");
        const now = new Date().toISOString();
        for (const k in d.chars) {
          d.chars[k].at = now;
          S.data.chars[k] = d.chars[k];
          delete S.data.gone[k];
        }
        S.data.last = d.last || S.data.last;
        S.data.updated_at = now;
        S.hash = S.hashOf(S.data);
        S.writeLocal();
        S.schedule(300);
        g.hydrated(Object.keys(d.chars));
        setCode("");
        setMsg("Imported");
        g.changed();
      } catch (e) {
        setMsg("That doesn't look like a save code");
      }
    };
  return (
    <div className="g-set">
      <div>
        <h3 className="g-h">Heroes</h3>
        <div className="g-list">
          {Object.values(S.data.chars).map((c) => (
            <div className="g-li" key={c.cls}>
              <div>
                <h4>{c.name}</h4>
                <p className="g-mut">
                  Level {c.level} {CLASSES[c.cls].name}, played {Math.floor(c.played / 3600)}h {Math.floor(c.played / 60) % 60}m
                </p>
              </div>
              {ask === c.cls ? (
                <>
                  <button
                    className="g-btn sm bad"
                    onClick={() => {
                      const cur = g.c && g.c.cls === c.cls;
                      if (cur) {
                        g.c = null;
                      }
                      S.remove(c.cls);
                      if (cur) {
                        g.sig.screen.set("title");
                        g.p = null;
                        g.world = null;
                        g.resetField();
                      }
                      setAsk(null);
                      g.changed();
                    }}
                  >
                    Delete for good
                  </button>
                  <button className="g-btn sm" onClick={() => setAsk(null)}>
                    Keep
                  </button>
                </>
              ) : (
                <button className="g-btn sm" onClick={() => setAsk(c.cls)}>
                  Delete
                </button>
              )}
            </div>
          ))}
          {!Object.keys(S.data.chars).length && <p className="g-mut">No heroes yet.</p>}
        </div>
      </div>
      <div>
        <h3 className="g-h">Backups on this device</h3>
        <div className="g-list">
          {L.map((b) => (
            <div className="g-li" key={b.i}>
              <div>
                <h4>{new Date(b.at).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}</h4>
                <p className="g-mut">
                  {b.label}. {b.chars.join(", ")}
                </p>
              </div>
              <button
                className="g-btn sm"
                onClick={() => {
                  S.restore(b.i);
                  bump(n + 1);
                  g.changed();
                  g.toast("Backup restored", "cloud");
                }}
              >
                Restore
              </button>
            </div>
          ))}
          {!L.length && <p className="g-mut">The last three are kept automatically once you start playing.</p>}
        </div>
      </div>
      <div>
        <h3 className="g-h">Move a save by hand</h3>
        <textarea
          id="save-code"
          className="g-in g-scroll"
          style={{ height: 76, padding: 9 }}
          value={code}
          onChange={(e) => setCode(e.target.value)}
          placeholder="Paste a save code here"
          aria-label="Save code"
        />
        <div className="g-btns" style={{ marginTop: 8, alignItems: "center" }}>
          <button className="g-btn sm" onClick={copy}>
            Copy save code
          </button>
          <button className="g-btn sm" disabled={!code.trim()} onClick={load}>
            Import
          </button>
          <span className="g-mut" role="status">
            {msg}
          </span>
        </div>
      </div>
    </div>
  );
}
function SettingsModal({ g }) {
  useSignal(g.sig.setVer);
  const s = g.set,
    [tab, setTab] = useState(g.setTab || "graphics"),
    [hz, setHz] = useState(0),
    inGame = g.sig.screen.v === "game";
  g.setTab = null;
  useEffect(() => {
    const i = setInterval(() => setHz(Math.round(g.view.hzMax)), 700);
    return () => clearInterval(i);
  }, [g]);
  const S = (k) => (v) => g.setting(k, v),
    Q = {
      low: "Coolest and longest battery. No dynamic lights or fog, a quarter of the particles.",
      medium: "Good on a phone. Soft character light and half the particles.",
      high: "Full Retina resolution, dynamic lights, cast shadows and day-night grading.",
      ultra: "Everything: layered fog, bloom, weather and 150% particles. Made for the M4.",
    },
    tabs = [
      ["graphics", "Graphics"],
      ["controls", "Controls"],
      ["sound", "Sound"],
      ["cloud", "Cloud sync"],
      ["saves", "Saves"],
    ],
    fs = typeof document !== "undefined" && document.fullscreenEnabled;
  return (
    <Win
      g={g}
      title="Settings"
      w={640}
      tabs={
        <div className="g-tabs" role="tablist">
          {tabs.map(([k, t]) => (
            <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? "on" : ""} onClick={() => setTab(k)}>
              {t}
            </button>
          ))}
        </div>
      }
    >
      {tab === "graphics" && (
        <div className="g-set">
          <div>
            <div className="l">Graphics quality</div>
            <Seg
              label="Graphics quality"
              v={s.quality}
              set={S("quality")}
              opts={[
                ["low", "Low"],
                ["medium", "Medium"],
                ["high", "High"],
                ["ultra", "Ultra"],
              ]}
            />
            <p className="g-mut" style={{ marginTop: 6 }}>
              {Q[s.quality]}
            </p>
          </div>
          <div>
            <div className="l">Motion blur</div>
            <Seg
              label="Motion blur"
              v={s.blurMode}
              set={S("blurMode")}
              opts={[
                ["off", "Off"],
                ["low", "Low"],
                ["medium", "Medium"],
                ["high", "High"],
              ]}
            />
            <div style={{ marginTop: 7 }}>
              <Range id="blur" label="Motion blur strength" v={s.blur} set={S("blur")} />
            </div>
          </div>
          <div>
            <div className="l">Frame rate limit</div>
            <Seg
              label="Frame rate limit"
              v={s.fps}
              set={S("fps")}
              opts={[
                [30, "30", "Battery"],
                [60, "60", "Standard"],
                [120, "120", "ProMotion"],
                [0, "Uncapped"],
              ]}
            />
            <p className="g-mut" style={{ marginTop: 6 }}>
              Game speed is the same at every setting.{hz > 0 && ` Your browser is currently giving the game up to ${hz} frames a second.`}
              {(s.fps === 120 || s.fps === 0) &&
                hz > 0 &&
                hz < 75 &&
                ' Safari holds pages to 60 by default. To allow 120, turn off "Prefer Page Rendering Updates near 60fps" in Safari\'s Advanced settings, under Feature Flags.'}
            </p>
          </div>
          <Toggle id="t-fps" on={s.showFps} set={S("showFps")} label="Show FPS and frame time" />
          <Toggle
            id="t-auto"
            on={s.autoScale}
            set={S("autoScale")}
            label="Protect frame rate"
            sub="Lowers resolution a little if the device gets too hot to keep up"
          />
          <div>
            <div className="l">Screen shake</div>
            <Range id="shake" label="Screen shake" v={s.shake} set={S("shake")} />
          </div>
          <div>
            <div className="l">Camera zoom</div>
            <Range id="zoom" label="Camera zoom" v={s.zoom} set={S("zoom")} min={70} max={140} />
          </div>
          <Toggle id="t-num" on={s.numbers} set={S("numbers")} label="Damage numbers" />
          {fs && (
            <button
              className="g-btn"
              onClick={() => {
                const d = document;
                (d.fullscreenElement ? d.exitFullscreen() : d.documentElement.requestFullscreen()).catch(() => {});
              }}
            >
              Toggle full screen
            </button>
          )}
        </div>
      )}
      {tab === "controls" && (
        <div className="g-set">
          <Toggle
            id="t-touch"
            on={s.forceTouch}
            set={S("forceTouch")}
            label="Force touch controls"
            sub="Otherwise the game switches by itself when you touch the screen or use a mouse"
          />
          {!g.net.sandboxed && <Toggle id="t-mp" on={s.online} set={S("online")} label="Multiplayer shard" sub="Turn off to play solo" />}
          <Toggle
            id="t-pause"
            on={s.pauseMenus}
            set={S("pauseMenus")}
            label="Pause while menus are open"
            sub="Never in rifts or with other players online"
          />
          <div className="g-stats">
            {[
              ["Move", "WASD or arrows"],
              ["Aim", "Mouse"],
              ["Attack", "Left click or 1"],
              ["Second ability", "Right click or 2"],
              ["Abilities", "3 to 6"],
              ["Dodge-roll", "Space"],
              ["Next target", "Tab"],
              ["Interact", "F"],
              ["Health potion", "Q"],
              ["Elixir", "E"],
              ["Character", "C"],
              ["Talents", "K"],
              ["Bag", "I"],
              ["Map", "M"],
              ["Chat", "Enter"],
              ["Zoom", "Mouse wheel"],
            ].map(([a, b]) => (
              <div key={a}>
                <span>{a}</span>
                <b>{b}</b>
              </div>
            ))}
          </div>
        </div>
      )}
      {tab === "sound" && (
        <div className="g-set">
          {[
            ["master", "Master volume"],
            ["sfx", "Effects"],
            ["music", "Music"],
          ].map(([k, t]) => (
            <div key={k}>
              <div className="l">{t}</div>
              <Range id={"v-" + k} label={t} v={s[k]} set={S(k)} />
            </div>
          ))}
        </div>
      )}
      {tab === "cloud" && <CloudTab g={g} />}
      {tab === "saves" && <SavesTab g={g} />}
      {inGame && (
        <div className="g-btns" style={{ marginTop: 18, paddingTop: 14, borderTop: "1px solid var(--ln)" }}>
          {g.rift && (
            <button
              className="g-btn bad"
              onClick={() => {
                g.modal(null);
                g.leaveRift();
              }}
            >
              Leave rift
            </button>
          )}
          <button className="g-btn" onClick={() => g.quit()}>
            Save and return to title
          </button>
        </div>
      )}
    </Win>
  );
}
const MODALS = {
  char: CharModal,
  talents: TalentModal,
  bag: BagModal,
  map: MapModal,
  smith: SmithModal,
  shop: ShopModal,
  board: BoardModal,
  rift: RiftModal,
  settings: SettingsModal,
  keep: KeepModal,
  players: PlayersModal,
};
function Modals({ g, setTip }) {
  const m = useSignal(g.sig.modal),
    ver = useSignal(g.sig.ver);
  useEffect(() => {
    setTip(null);
  }, [m, ver, setTip]);
  const M = MODALS[m];
  return M && (m === "settings" || m === "players" || g.c) ? <M key={m} g={g} setTip={setTip} /> : null;
}
function Toasts({ g }) {
  const L = useSignal(g.sig.toasts);
  return (
    <div className="g-hud" style={{ zIndex: 40 }}>
      <div className="g-toasts" role="status">
        {L.map((t) => (
          <div key={t.id} className={"g-toast " + t.kind} style={t.item ? { color: rarOf(t.item).color } : null}>
            {t.item && <img src={itemIcon(t.item)} alt="" />}
            {t.text}
          </div>
        ))}
      </div>
    </div>
  );
}

/* ============================ 13. ROOT ===================================== */
export default function Gloamreach() {
  const ref = useRef(null);
  if (!ref.current) ref.current = new Game();
  const g = ref.current,
    cv = useRef(null),
    [tip, setTip] = useState(null),
    screen = useSignal(g.sig.screen),
    t0 = useSignal(g.sig.touch);
  useSignal(g.sig.setVer);
  useEffect(() => {
    if (!document.getElementById("gloam-fonts")) {
      const l = document.createElement("link");
      l.id = "gloam-fonts";
      l.rel = "stylesheet";
      l.href =
        "https://fonts.googleapis.com/css2?family=Alegreya+Sans:wght@500;700;800&family=Grenze+Gotisch:wght@500;600;700&display=swap";
      document.head.appendChild(l);
    }
    /* Lets the picture run under the notch and stops double-tap zoom when the host page did not set this up. */
    let vp = document.querySelector('meta[name="viewport"]');
    if (!vp) {
      vp = document.createElement("meta");
      vp.name = "viewport";
      document.head.appendChild(vp);
    }
    if (!/viewport-fit/.test(vp.content))
      vp.content = "width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover";
    g.view.mount(cv.current);
    g.input.attach(cv.current);
    g.saves.connect();
    g.saves.readLink();
    const onHash = () => g.saves.readLink();
    window.addEventListener("hashchange", onHash);
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    const on = () => g.saves.resume(),
      fonts = () => {
        for (const k of [...Art.cache.keys()]) if (/^[GLB]/.test(k)) Art.cache.delete(k);
      };
    window.addEventListener("online", on);
    if (document.fonts && document.fonts.addEventListener) document.fonts.addEventListener("loadingdone", fonts);
    /* Inside a claude.ai artifact a new version reloads the page: carry the session across. */
    const hot = window.claude && window.claude.hot;
    if (hot && hot.snapshot) {
      try {
        hot.snapshot(() => ({ cls: g.c && g.sig.screen.v === "game" ? g.c.cls : null }));
        const resume = (d) => {
          if (d && d.cls && g.saves.data.chars[d.cls] && g.sig.screen.v === "title") g.start(d.cls);
        };
        if (hot.ready) hot.ready(resume);
        else resume(hot.data);
      } catch (e) {
        /* optional */
      }
    }
    return () => {
      g.net.leave();
      g.view.unmount();
      g.input.detach();
      g.snd.close();
      window.removeEventListener("online", on);
      window.removeEventListener("hashchange", onHash);
      if (document.fonts && document.fonts.removeEventListener) document.fonts.removeEventListener("loadingdone", fonts);
    };
  }, [g]);
  return (
    <div className={"gl" + (g.set.forceTouch || t0 ? " touch" : "")}>
      <style>{CSS}</style>
      <canvas className="g-cv" ref={cv} tabIndex={-1} aria-label="Gloamreach game view" />
      {screen === "title" ? <Title g={g} /> : <Hud g={g} setTip={setTip} />}
      <Modals g={g} setTip={setTip} />
      <InvitePrompt g={g} />
      <Toasts g={g} />
      <Tip tip={tip} g={g} />
    </div>
  );
}
