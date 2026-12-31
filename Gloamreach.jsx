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

/* ---- Jobs. Each class climbs four tiers. Novice is the game's original strength, so no hero gets weaker.
   JOB_BASE multiplies the class's own attributes, not gear or spent points. skills: [ability, "pow" or "cd", amount];
   bonuses from earlier tiers are kept. ---- */
const JOB_TIER = ["Novice", "1st Job", "2nd Job", "3rd Job"],
  JOB_LEVEL = [1, 5, 15, 25],
  JOB_BASE = [1, 1.04, 1.08, 1.12];
const JOBS = {
  bladeweaver: [
    { skills: [] },
    {
      skills: [
        ["twinfang", "pow", 0.1],
        ["whirl", "cd", 0.1],
      ],
    },
    {
      skills: [
        ["crescent", "pow", 0.15],
        ["leap", "cd", 0.15],
      ],
    },
    {
      skills: [
        ["tempest", "pow", 0.2],
        ["oath", "cd", 0.15],
      ],
    },
  ],
  pyromancer: [
    { skills: [] },
    {
      skills: [
        ["bolt", "pow", 0.1],
        ["ring", "cd", 0.1],
      ],
    },
    {
      skills: [
        ["fireball", "pow", 0.15],
        ["ward", "cd", 0.15],
      ],
    },
    {
      skills: [
        ["meteor", "pow", 0.2],
        ["cataclysm", "cd", 0.15],
      ],
    },
  ],
  shadowstalker: [
    { skills: [] },
    {
      skills: [
        ["knives", "pow", 0.1],
        ["step", "cd", 0.1],
      ],
    },
    {
      skills: [
        ["fan", "pow", 0.15],
        ["snare", "cd", 0.15],
      ],
    },
    {
      skills: [
        ["thousand", "pow", 0.2],
        ["vanish", "cd", 0.15],
      ],
    },
  ],
};
/* Two job lines per class, chosen at the 1st job. They share the class's abilities and bonuses; the line is the title and icon. */
const JOB_LINES = {
  bladeweaver: [
    { icon: "sword", names: ["Novice", "Swordsman", "Knight", "Rune Knight"] },
    { icon: "hammer", names: ["Novice", "Merchant", "Blacksmith", "Mechanic"] },
  ],
  pyromancer: [
    { icon: "staff", names: ["Novice", "Mage", "Wizard", "Warlock"] },
    { icon: "cross", names: ["Novice", "Acolyte", "Priest", "Arch Bishop"] },
  ],
  shadowstalker: [
    { icon: "dagger", names: ["Novice", "Thief", "Assassin", "Guillotine Cross"] },
    { icon: "bow", names: ["Novice", "Archer", "Hunter", "Ranger"] },
  ],
};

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
  gold: "Zeny Found",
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
    text: "Zeny you pick up heals you for 4% and adds 50% to all gold found.",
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
    text: "Take a weapon to Brannoc the blacksmith and have him refine it. He needs one Oridecon; Sefa sells more.",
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

/* ---- Properties. Attacker's property against the defender's; anything not listed is 100%. ---- */
const ELEMENTS = {
  neutral: { name: "Neutral", color: "#a89a84" },
  fire: { name: "Fire", color: "#e2643a" },
  water: { name: "Water", color: "#3f8fd0" },
  wind: { name: "Wind", color: "#58a84a" },
  earth: { name: "Earth", color: "#a87a3a" },
  shadow: { name: "Shadow", color: "#7a4fa8" },
  holy: { name: "Holy", color: "#d9a52e" },
  ghost: { name: "Ghost", color: "#5fa8a4" },
};
const EL_STRONG = { fire: "earth", earth: "wind", wind: "water", water: "fire", holy: "shadow", shadow: "holy", ghost: "ghost" },
  EL_WEAK = { fire: "water", water: "wind", wind: "earth", earth: "fire", neutral: "ghost" };
const elMul = (a, d) => (EL_STRONG[a] === d ? 1.25 : EL_WEAK[a] === d || (a === d && a !== "neutral") ? 0.8 : 1);
const elOf = (e) => ((e && (e.bd || e.def)) || {}).el || "neutral";
const weakTo = (el) => Object.keys(EL_STRONG).find((k) => EL_STRONG[k] === el);
for (const [k, el] of Object.entries({
  wolf: "neutral",
  thorn: "earth",
  treant: "earth",
  wisp: "ghost",
  ghoul: "shadow",
  imp: "fire",
  brute: "fire",
  shard: "water",
  sentinel: "holy",
  stalker: "shadow",
  golem: "neutral",
}))
  if (ENEMIES[k]) ENEMIES[k].el = el;

/* ---- MVPs. The three world wyrms respawn in the open world. The others live in solo dungeons and return on a timer per hero. ---- */
Object.assign(BOSSES, {
  tidewyrm: {
    name: "Maruvel, the Tide Cantor",
    zone: "rift",
    rig: "wyrm",
    hp: 46,
    dmg: 1.6,
    segs: 15,
    col: "#5ab4d8",
    pool: "crystal",
    moves: ["spiral", "rain", "breath", "grid", "novaring"],
  },
  galewyrm: {
    name: "Sirrocai, the Storm Herald",
    zone: "rift",
    rig: "wyrm",
    hp: 50,
    dmg: 1.7,
    segs: 16,
    col: "#8fd06a",
    pool: "crystal",
    moves: ["charge", "grid", "beams", "spiral", "donut"],
  },
  hollowking: {
    name: "Oswin, the Hollow Regent",
    zone: "rift",
    rig: "tyrant",
    hp: 54,
    dmg: 1.8,
    col: "#7fd8cc",
    skin: "ghost",
    moves: ["fists", "grid", "cross", "spiral", "donut", "novaring"],
  },
});
for (const [k, el] of Object.entries({
  thornwyrm: "earth",
  cinderwyrm: "fire",
  prismwyrm: "holy",
  tyrant: "neutral",
  tidewyrm: "water",
  galewyrm: "wind",
  hollowking: "ghost",
})) {
  BOSSES[k].id = k;
  BOSSES[k].el = el;
  BOSSES[k].mvp = k !== "tyrant";
}
const MVP_WORLD_CD = 300,
  MVP_DUNGEONS = [
    { id: "tidewyrm", name: "The Sunken Choir", lv: 10, cd: 600 },
    { id: "galewyrm", name: "Stormspire Hollow", lv: 18, cd: 900 },
    { id: "hollowking", name: "The Regent's Rest", lv: 25, cd: 1200 },
  ];
const mvpLeft = (c, d) => Math.max(0, Math.ceil(d.cd - (Date.now() - ((c.mvp && c.mvp[d.id]) || 0)) / 1000));

/* ---- Cards. tag: the only kind of gear a card fits. stat: % or points, el: attack property, res: less damage taken from
   a property, vs: more damage to a property. Fixed values, no rolls. ---- */
const CARD_TAGS = {
  weapon: { name: "Weapon", slots: ["weapon"] },
  armor: { name: "Armor", slots: ["armor", "helm"] },
  garment: { name: "Garment", slots: ["boots"] },
  accessory: { name: "Accessory", slots: ["ring", "relic"] },
};
const CARDS = {
  wolf: { tag: "weapon", stat: { crit: 4 } },
  thorn: { tag: "accessory", stat: { hp: 4, regen: 2 } },
  treant: { tag: "armor", stat: { hp: 6 }, res: { earth: 20 } },
  wisp: { tag: "garment", stat: { speed: 3 }, res: { ghost: 20 } },
  ghoul: { tag: "weapon", stat: { leech: 2 }, vs: { holy: 15 } },
  imp: { tag: "weapon", stat: { dmg: 3 }, el: "fire" },
  brute: { tag: "armor", stat: { hp: 4 }, res: { fire: 25 } },
  shard: { tag: "weapon", stat: { crit: 2 }, el: "water" },
  sentinel: { tag: "accessory", stat: { haste: 5 } },
  stalker: { tag: "garment", stat: { speed: 4 }, res: { shadow: 20 } },
  golem: { tag: "armor", stat: { hp: 5 }, res: { neutral: 10 } },
  thornwyrm: { tag: "weapon", stat: { dmg: 8 }, el: "earth" },
  cinderwyrm: { tag: "accessory", stat: { dmg: 6, critDmg: 15 } },
  prismwyrm: { tag: "weapon", stat: { dmg: 6, haste: 4 }, el: "holy" },
  tyrant: { tag: "garment", stat: { speed: 5, hp: 6 } },
  tidewyrm: { tag: "armor", stat: { hp: 12 }, res: { water: 30 } },
  galewyrm: { tag: "weapon", stat: { haste: 10 }, el: "wind" },
  hollowking: { tag: "accessory", stat: { dmg: 6, leech: 3 }, res: { ghost: 30 } },
};
const cardSrc = (id) => ENEMIES[id] || BOSSES[id],
  cardName = (id) => cardSrc(id).name.split(",")[0] + " Card",
  cardMvp = (id) => !!BOSSES[id];
const cardLines = (id) => {
  const k = CARDS[id],
    L = Object.entries(k.stat || {}).map(([s, v]) => `${STAT_NAME[s]} +${v}${PCT[s] ? "%" : ""}`);
  if (k.el) L.push(`Attacks become ${ELEMENTS[k.el].name}`);
  for (const e in k.res || {}) L.push(`${ELEMENTS[e].name} damage taken -${k.res[e]}%`);
  for (const e in k.vs || {}) L.push(`Damage to ${ELEMENTS[e].name} +${k.vs[e]}%`);
  return L;
};
/* Weapons have one or two sockets, everything else one. It follows from a number every item already carries, so old gear gets sockets too. */
const sockets = (it) => (it.slot === "weapon" && it.nm % 2 ? 2 : 1);
const cardFits = (id, it) => !!CARDS[id] && CARD_TAGS[CARDS[id].tag].slots.includes(it.slot);
const freeSockets = (it) => sockets(it) - (it.cards || []).length;
const fixCards = (it) => {
  if (!it || it.cards === undefined) return it;
  const L = (Array.isArray(it.cards) ? it.cards : []).filter((k) => cardFits(k, it)).slice(0, sockets(it)),
    o = { ...it, cards: L };
  if (!L.length) delete o.cards;
  return o;
};
const CARD_RATE = (e) => (e.boss ? (e.bd.mvp ? 0.1 : 0.04) : e.elite ? 0.02 : 0.004);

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
/* ---- Refining, +1 to +15. A weapon's level (1 to 4) comes from its item level; all other gear follows the armor rule.
   Up to the safe limit it always works. Past it, each step is harder and a failure hurts more. ---- */
const MAX_UP = 15,
  REFINE_SAFE = [4, 7, 6, 5, 4]; // armor, then weapon Lv. 1 to 4
const REFINE_OK = [0.6, 0.5, 0.4, 0.4, 0.3, 0.25, 0.2, 0.2, 0.15, 0.1, 0.1];
const weaponLv = (it) => (it.slot !== "weapon" ? 0 : it.ilvl < 8 ? 1 : it.ilvl < 16 ? 2 : it.ilvl < 24 ? 3 : 4);
const refineSafe = (it) => REFINE_SAFE[weaponLv(it)];
const refineStone = (it) => (it.slot === "weapon" ? "oridecon" : "elunium");
/* Chances that add up to 1. An Enriched catalyst adds 10 points of success; an HD catalyst turns breaking into losing one level. */
function refineOdds(it, cat) {
  const k = (it.up || 0) + 1 - refineSafe(it);
  if (k <= 0) return { ok: 1, none: 0, down: 0, brk: 0, safe: true };
  const ok = REFINE_OK[Math.min(k, REFINE_OK.length) - 1] + (cat === "enriched" ? 0.1 : 0),
    fail = 1 - ok,
    b = fail * Math.min(0.6, 0.1 * (k - 1)),
    d = (fail - b) / 2,
    hd = cat === "hd";
  return { ok, none: d, down: hd ? d + b : d, brk: hd ? 0 : b, safe: false };
}
const refineCost = (it, cat) => {
  const u = (it.up || 0) + 1,
    c = { gold: Math.round(22 * (1 + it.ilvl * 0.32) * (1 + it.rar * 0.45) * Math.pow(u, 1.45)), [refineStone(it)]: 1 };
  if (cat && u > refineSafe(it)) c[cat] = 1;
  return c;
};
const MATS = ["ore", "herb", "essence", "oridecon", "elunium", "enriched", "hd", "scroll"],
  SMELT = 5;
const STONE_PRICE = { oridecon: 60, elunium: 60, enriched: 300, hd: 600, scroll: 450 };
/* ---- Broken gear keeps its level and cards, but gives nothing until it is repaired. An item without the flag is whole. ---- */
const repairFee = (it) => Math.round(40 * (1 + it.ilvl * 0.32) * (1 + it.rar * 0.45) * (1 + (it.up || 0) * 0.3)),
  repairStones = (it) => 3 + Math.floor((it.up || 0) / 3);
const fixBroken = (it) => {
  if (!it) return it;
  const bad = ["broken", "locked"].filter((k) => it[k] !== undefined && it[k] !== true);
  if (!bad.length) return it;
  const o = { ...it };
  for (const k of bad) delete o[k];
  return o;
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
  for (const id of it.cards || []) for (const k in (CARDS[id] || {}).stat) out[k] = (out[k] || 0) + CARDS[id].stat[k];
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
/* ---- jobs ---- */
const jobMax = (level) => JOB_LEVEL.filter((l) => level >= l).length - 1;
/* A save from before jobs (or a damaged value) gets the tier its level has already earned. */
const fixJob = (job, level) => (Number.isInteger(job) && job >= 0 ? Math.min(job, jobMax(level)) : jobMax(level));
const nextJob = (c) => (jobMax(c.level) > (c.job || 0) ? (c.job || 0) + 1 : 0);
const jobLine = (c) => JOB_LINES[c.cls][c.line === 1 ? 1 : 0];
const jobName = (c, tier = c.job || 0) => jobLine(c).names[tier];
/* Job Lv counts up from the level where the current tier opens, so it needs no save data of its own. */
const jobLevel = (c) => Math.max(1, c.level - JOB_LEVEL[c.job || 0] + 1);
const jobReady = (c) => {
  const n = nextJob(c);
  return n === 1 ? "Job change ready!" : n ? `Change job: ${jobName(c, n)}` : "";
};
const jobMod = (c, id, kind) => {
  let v = 0;
  for (let i = 1; i <= (c.job || 0); i++) for (const [a, k, n] of JOBS[c.cls][i].skills) if (a === id && k === kind) v += n;
  return v;
};
const jobPerks = (cls, tier) => [
  `+${Math.round((JOB_BASE[tier] - 1) * 100)}% base attributes`,
  ...JOBS[cls][tier].skills.map(
    ([a, k, n]) => `${ABILITIES[a].name} ${k === "pow" ? "+" : "-"}${Math.round(n * 100)}% ${k === "pow" ? "power" : "cooldown"}`
  ),
];
function newCharacter(cls, name) {
  return {
    cls,
    name: (name || "Wanderer").slice(0, 16),
    level: 1,
    job: 0,
    xp: 0,
    asc: 0,
    gold: 50,
    attr: { str: 0, agi: 0, int: 0, vit: 0 },
    attrPts: 0,
    talentPts: 0,
    tal: {},
    gear: starterGear(cls),
    bag: [],
    mats: { ore: 3, herb: 0, essence: 0, oridecon: 2, elunium: 1, enriched: 0, hd: 0, scroll: 0 },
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
    cards: {},
    mvp: {},
    auto: false,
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
  out.mats = { ...(c.mats || {}) };
  for (const k of MATS) out.mats[k] = Math.max(0, Math.floor(+out.mats[k] || 0));
  out.pots = { ...d.pots, ...(c.pots || {}) };
  out.rift = { ...d.rift, ...(c.rift || {}) };
  out.way = { ...d.way, ...(c.way || {}) };
  out.tal = { ...(c.tal || {}) };
  out.gear = { ...d.gear, ...(c.gear || {}) };
  const okItem = (it) => it && SLOTS.includes(it.slot) && RARITY[it.rar] && Array.isArray(it.aff) && it.ilvl > 0;
  for (const s of SLOTS) if (out.gear[s] && !okItem(out.gear[s])) out.gear[s] = null;
  out.bag = (Array.isArray(c.bag) ? c.bag : []).filter(okItem).map((x) => fixBroken(fixCards(x)));
  for (const s of SLOTS) {
    const it = fixBroken(fixCards(out.gear[s]));
    out.gear[s] = it;
    if (it && it.broken) {
      out.gear[s] = null;
      out.bag.push(it);
    }
  }
  out.bag = out.bag.slice(0, BAG_SIZE + SLOTS.length);
  out.auto = c.auto === true;
  const src = c.cards && typeof c.cards === "object" ? c.cards : {},
    mv = c.mvp && typeof c.mvp === "object" ? c.mvp : {};
  out.cards = {};
  out.mvp = {};
  for (const k in CARDS) {
    const n = Math.floor(+src[k] || 0);
    if (n > 0) out.cards[k] = Math.min(n, 9999);
  }
  for (const d of MVP_DUNGEONS) if (+mv[d.id] > 0) out.mvp[d.id] = Math.min(+mv[d.id], Date.now());
  out.bounties = Array.isArray(c.bounties) ? c.bounties : [];
  out.level = clamp(Math.floor(out.level) || 1, 1, MAX_LEVEL);
  out.xp = Math.max(0, +out.xp || 0);
  out.gold = Math.max(0, Math.floor(+out.gold || 0));
  out.job = fixJob(c.job, out.level);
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
    if (!it || it.broken) continue;
    const st = itemStats(it);
    for (const k in st) g[k] = (g[k] || 0) + st[k];
  }
  const G = (k) => g[k] || 0,
    t = (id) => c.tal[id] || 0,
    s = {},
    jb = JOB_BASE[c.job || 0] || 1;
  for (const a of ["str", "agi", "int", "vit"]) s[a] = Math.round((C.base[a] + C.grow[a] * (L - 1)) * jb + (c.attr[a] || 0) + G(a));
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
  s.el = null;
  s.res = {};
  s.vs = {};
  for (const k of SLOTS)
    for (const id of (c.gear[k] && c.gear[k].cards) || []) {
      const q = CARDS[id];
      if (!q) continue;
      if (q.el && !s.el) s.el = q.el;
      for (const e in q.res || {}) s.res[e] = (s.res[e] || 0) + q.res[e];
      for (const e in q.vs || {}) s.vs[e] = (s.vs[e] || 0) + q.vs[e];
    }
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

/* ---- save slots ----
   With DEFAULT_SAVE_SLOT = "auto" every browser gets its own long random slot, so friends never share a save.
   Signing in by email (see below) carries the slot to other devices. Older save links (#save=slot) still open.
   The slot is the only thing protecting a save, so it is never shown. */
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
    this.initEmail();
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

/* ---- Email save link ----
   A save is found by its slot key. Signing in by email stores that key in the player's own Supabase Auth profile
   (user_metadata.gloam_slot), so the same email finds the same save on any device. No table or policy changes.
   These are the REST calls behind supabase.auth.signInWithOtp, verifyOtp, updateUser and signOut. */
const K_AUTH = "gloam.auth.v1",
  K_PEND = "gloam.auth.wait.v1",
  OTP_WAIT = 60000,
  OTP_LIFE = 3600000;
const okEmail = (s) => /^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/.test(s) && s.length <= 254,
  okSlot = (s) => typeof s === "string" && /^[\w-]{6,80}$/.test(s);
/* Reads what a player types: a code, or the whole link from the email. */
const otpFrom = (t) => {
  t = (t || "").trim();
  const d = t.replace(/[\s-]/g, "");
  if (/^\d{6,10}$/.test(d)) return { token: d };
  const m = /[?&#](?:token_hash|token)=([\w-]{10,200})/.exec(t),
    k = /[?&#]type=(magiclink|signup|email|invite)/.exec(t);
  return m ? { token_hash: m[1], type: k ? k[1] : "email" } : null;
};
Object.assign(SaveManager.prototype, {
  initEmail() {
    const a = store.json(K_AUTH, null),
      w = store.json(K_PEND, null),
      wait = w && okEmail(w.email || "") && Date.now() - w.at < OTP_LIFE;
    if (!wait) store.set(K_PEND, "null");
    this.email = new Signal(
      a && a.email ? { step: "linked", email: a.email } : wait ? { step: "sent", email: w.email, at: w.at } : { step: "none", email: "" }
    );
  },
  linked() {
    return this.email.v.step === "linked" ? this.email.v.email : "";
  },
  async auth(path, body, o = {}) {
    let res;
    try {
      res = await fetch(
        this.cfg.url
          .trim()
          .replace(/\/+$/, "")
          .replace(/\/rest\/v1$/, "") +
          "/auth/v1/" +
          path,
        {
          method: o.method || "POST",
          headers: {
            apikey: this.cfg.key.trim(),
            "Content-Type": "application/json",
            ...(o.token ? { Authorization: "Bearer " + o.token } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
          cache: "no-store",
        }
      );
    } catch (e) {
      throw new CloudError("network", "No connection. Try again when you are online.");
    }
    let j = {};
    try {
      j = await res.json();
    } catch (e) {
      /* empty answer */
    }
    if (res.ok) return j;
    const c = j.error_code || j.code || "",
      m = j.msg || j.message || j.error_description || "";
    if (res.status === 429) throw new CloudError("rate", "Too many emails were asked for. Wait a minute, then try again.");
    if (c === "otp_expired" || c === "otp_disabled" || /expired|invalid.*token|token.*invalid/i.test(m))
      throw new CloudError("otp", "That code is wrong, expired or already used. Check it, or send a new one.");
    if (c === "email_address_not_authorized") throw new CloudError("mail", "The game's email service can't write to that address yet.");
    throw new CloudError("server", m || "The sign-in service answered with status " + res.status);
  },
  async sendEmail(email) {
    email = email.trim().toLowerCase();
    if (!okEmail(email)) throw new CloudError("mail", "That doesn't look like an email address.");
    const v = this.email.v,
      left = v.step === "sent" && v.email === email ? OTP_WAIT - (Date.now() - v.at) : 0;
    if (left > 0) throw new CloudError("rate", `You can send another in ${Math.ceil(left / 1000)} sec.`);
    const back = /^https?:/.test(window.location.protocol)
      ? "?redirect_to=" + encodeURIComponent(window.location.origin + window.location.pathname)
      : "";
    await this.auth("otp" + back, { email, create_user: true, data: {} });
    const at = Date.now();
    store.set(K_PEND, JSON.stringify({ email, at }));
    this.email.set({ step: "sent", email, at });
  },
  async useCode(text) {
    const c = otpFrom(text),
      email = this.email.v.email;
    if (!c) throw new CloudError("otp", "Enter the code from the email, or paste the whole link from it.");
    return this.bindEmail(
      await this.auth("verify", c.token ? { type: "email", email, token: c.token } : { type: c.type, token_hash: c.token_hash })
    );
  },
  /* First time: the email remembers this device's save. After that: this device joins the save the email remembers.
     Joining goes through the normal merge, which keeps the further-along hero and backs up the other. */
  async bindEmail(ses) {
    const token = ses && ses.access_token;
    if (!token) throw new CloudError("server", "The sign-in did not finish. Try again.");
    const user = ses.user && ses.user.email ? ses.user : await this.auth("user", null, { method: "GET", token }),
      was = (user.user_metadata || {}).gloam_slot;
    let there = okSlot(was) ? was : null,
      joined = false;
    if (there && there !== this.cfg.slot) {
      const L = await this.look(there);
      if (L.length || !Object.keys(this.data.chars).length) {
        await this.setConfig({ slot: there });
        joined = L.length > 0;
      } else there = null;
    }
    if (there !== this.cfg.slot) await this.auth("user", { data: { gloam_slot: this.cfg.slot } }, { method: "PUT", token });
    store.set(K_AUTH, JSON.stringify({ email: user.email, refresh: ses.refresh_token || "" }));
    store.set(K_PEND, "null");
    this.email.set({ step: "linked", email: user.email });
    if (!joined) this.resume();
    if (this.onToast) this.onToast(joined ? "Your heroes are here" : `Save linked to ${user.email}`);
    return joined;
  },
  cancelEmail() {
    store.set(K_PEND, "null");
    this.email.set({ step: "none", email: "" });
  },
  async session() {
    const a = store.json(K_AUTH, {});
    if (!a.refresh) throw new CloudError("otp", "Sign in again to do that.");
    const s = await this.auth("token?grant_type=refresh_token", { refresh_token: a.refresh });
    store.set(K_AUTH, JSON.stringify({ ...a, refresh: s.refresh_token || a.refresh }));
    return s.access_token;
  },
  /* This device lets go of the linked save. Its heroes stay here, under a new save of their own. */
  async signOut() {
    try {
      await this.auth("logout?scope=local", null, { token: await this.session() });
    } catch (e) {
      /* offline or already signed out: forgetting it here is enough */
    }
    store.set(K_AUTH, "null");
    this.email.set({ step: "none", email: "" });
    await this.setConfig({ slot: "auto" });
  },
  /* The email forgets this save. Devices that already have it keep it. */
  async unlink() {
    const token = await this.session();
    await this.auth("user", { data: { gloam_slot: null } }, { method: "PUT", token });
    await this.auth("logout?scope=local", null, { token }).catch(() => {});
    store.set(K_AUTH, "null");
    this.email.set({ step: "none", email: "" });
  },
  /* Coming back from the link in the email. The address is cleaned at once so a sign-in never sits in the address bar. */
  readEmail() {
    const h = new URLSearchParams(window.location.hash.slice(1)),
      q = new URLSearchParams(window.location.search),
      th = q.get("token_hash"),
      clean = () => {
        q.delete("token_hash");
        q.delete("type");
        const s = q.toString();
        try {
          window.history.replaceState(null, "", window.location.pathname + (s ? "?" + s : ""));
        } catch (e) {
          /* sandboxed */
        }
      },
      bad = (e) => {
        if (this.onToast) this.onToast(e.message);
      };
    if (h.get("access_token")) {
      const ses = { access_token: h.get("access_token"), refresh_token: h.get("refresh_token") };
      clean();
      this.ready()
        .then(() => this.bindEmail(ses))
        .catch(bad);
      return true;
    }
    if (th) {
      const type = q.get("type") || "email";
      clean();
      this.ready()
        .then(() => this.auth("verify", { type, token_hash: th }))
        .then((s) => this.bindEmail(s))
        .catch(bad);
      return true;
    }
    if (h.get("error_code") || h.get("error_description")) {
      clean();
      bad(new Error("That email link has expired or was already used. Send a new one from Settings."));
      return true;
    }
    return false;
  },
  async ready() {
    if (this.connecting) await this.connecting;
  },
});
{
  const read = SaveManager.prototype.readLink;
  SaveManager.prototype.readLink = function () {
    if (!this.sandbox && this.hasSupabase() && this.readEmail()) return;
    read.call(this);
  };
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
    if (document.hidden) return;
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
   Storybook look: warm sage, antique ivory, terracotta and amber light, lavender
   shade, and dark sepia ink instead of black. Everything is painted once into an
   offscreen canvas ("baked"): shapes, brush dabs, a sunlit rim, a lavender under-
   shade, canvas grain, then a sepia outline. Per-frame cost is one drawImage,
   which is what keeps Safari cool. No canvas `filter` is used.
   ========================================================================== */
const INK = "#2b1e16",
  SUN = "#fff1c4",
  SHADE = "#5b4680";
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
      const gr = g.createLinearGradient(w * 0.35, h * 0.3, w * 0.65, h);
      gr.addColorStop(0, rgba(SHADE, 0));
      gr.addColorStop(1, rgba(SHADE, o.ao));
      g.fillStyle = gr;
      g.fillRect(0, 0, w, h);
    }
    /* canvas grain, kept inside the sprite */
    if (o.grain !== 0) {
      const m = mkCanvas(w, h),
        k = m.getContext("2d"),
        t = bristleTile(),
        z = 128 * Math.max(1, s * 0.7);
      for (let y = 0; y < h; y += z) for (let x = 0; x < w; x += z) k.drawImage(t, x, y, z, z);
      k.globalCompositeOperation = "destination-in";
      k.drawImage(c, 0, 0);
      g.globalCompositeOperation = "soft-light";
      g.globalAlpha = o.grain || 0.55;
      g.drawImage(m, 0, 0);
      g.globalAlpha = 1;
    }
    if (o.rim) {
      const m = mkCanvas(w, h),
        k = m.getContext("2d"),
        d = (o.rimW || 1.5) * s;
      k.drawImage(c, 0, 0);
      k.globalCompositeOperation = "source-in";
      k.fillStyle = o.rim;
      k.fillRect(0, 0, w, h);
      k.globalCompositeOperation = "destination-out";
      k.drawImage(c, d, d * 1.1);
      g.globalCompositeOperation = "source-atop";
      g.globalAlpha = o.rimA || 0.5;
      g.drawImage(m, 0, 0);
      g.globalAlpha = 1;
    }
    if (o.line) {
      const m = mkCanvas(w, h),
        k = m.getContext("2d"),
        d = (o.lineW || 0.9) * s;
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
        [0, 0.92],
        [0.14, 0.68],
        [0.32, 0.33],
        [0.56, 0.11],
        [0.8, 0.025],
        [1, 0],
      ].forEach(([p, a]) => r.addColorStop(p, rgba(col, a)));
      g.fillStyle = r;
      g.fillRect(0, 0, 96, 96);
      return c;
    });
  },
  /* Star-dust: a soft core with a four-pointed twinkle. Used for sparks, bolts and motes. */
  spark(col) {
    return this.get("spark" + col, () => {
      const c = mkCanvas(64, 64),
        g = c.getContext("2d"),
        r = g.createRadialGradient(32, 32, 0, 32, 32, 22);
      r.addColorStop(0, "rgba(255,253,240,1)");
      r.addColorStop(0.2, rgba(mixHex(col, "#fffbe6", 0.65), 0.95));
      r.addColorStop(0.5, rgba(col, 0.42));
      r.addColorStop(1, rgba(col, 0));
      g.fillStyle = r;
      g.fillRect(0, 0, 64, 64);
      g.globalCompositeOperation = "lighter";
      g.translate(32, 32);
      for (const [l, w, a] of [
        [31, 2.6, 0.95],
        [18, 1.7, 0.6],
      ]) {
        for (let i = 0; i < 4; i++) {
          g.save();
          g.rotate((i * Math.PI) / 2 + (l < 20 ? Math.PI / 4 : 0));
          const lg = g.createLinearGradient(0, 0, l, 0);
          lg.addColorStop(0, rgba(mixHex(col, "#fffbe6", 0.7), a));
          lg.addColorStop(1, rgba(col, 0));
          g.fillStyle = lg;
          g.beginPath();
          g.moveTo(0, -w);
          g.quadraticCurveTo(l * 0.24, -w * 0.3, l, 0);
          g.quadraticCurveTo(l * 0.24, w * 0.3, 0, w);
          g.fill();
          g.restore();
        }
      }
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
  /* Grounding shadow: a soft ellipse of dusk lavender. */
  shadow() {
    return this.get("shadow", () => {
      const c = mkCanvas(96, 96),
        g = c.getContext("2d"),
        r = g.createRadialGradient(48, 48, 0, 48, 48, 48);
      r.addColorStop(0, "rgba(52,36,66,.72)");
      r.addColorStop(0.5, "rgba(58,42,74,.5)");
      r.addColorStop(0.78, "rgba(70,52,90,.18)");
      r.addColorStop(1, "rgba(70,52,90,0)");
      g.fillStyle = r;
      g.fillRect(0, 0, 96, 96);
      return c;
    });
  },
  /* Filigree circle in gold and ivory over a wash of the spell's own colour. Laid flat by the renderer. */
  rune(col, style = 0) {
    return this.get("rune" + col + style, () => {
      const n = 320,
        c = mkCanvas(n, n),
        g = c.getContext("2d"),
        q = seeded(91 + style * 13),
        gold = mixHex(col, "#e2b04e", 0.62),
        ivory = mixHex(col, "#fff6dc", 0.8);
      g.translate(n / 2, n / 2);
      g.scale(1.25, 1.25);
      g.lineCap = g.lineJoin = "round";
      const w = g.createRadialGradient(0, 0, 10, 0, 0, 124);
      w.addColorStop(0, rgba(col, 0.05));
      w.addColorStop(0.7, rgba(col, 0.2));
      w.addColorStop(0.94, rgba(col, 0.42));
      w.addColorStop(1, rgba(col, 0));
      g.fillStyle = w;
      g.beginPath();
      g.arc(0, 0, 124, 0, TAU);
      g.fill();
      /* every line is drawn twice: sepia-gold underneath, ivory on top */
      const two = (path, lw, a = 1) => {
        for (const [s, k, al] of [
          [gold, 1, 0.95],
          [ivory, 0.42, 1],
        ]) {
          g.strokeStyle = s;
          g.lineWidth = lw * k;
          g.globalAlpha = al * a;
          g.beginPath();
          path();
          g.stroke();
        }
        g.globalAlpha = 1;
      };
      const ring = (r, lw, a) => two(() => g.arc(0, 0, r, 0, TAU), lw, a);
      ring(121, 4.2);
      ring(111, 1.6, 0.8);
      ring(86, 3);
      ring(52, 2.4);
      /* scrollwork between the outer rings */
      const S = style === 1 ? 10 : 12;
      for (let i = 0; i < S; i++) {
        g.save();
        g.rotate((i / S) * TAU);
        two(() => {
          g.moveTo(0, -110);
          g.bezierCurveTo(14, -108, 20, -98, 12, -93);
          g.bezierCurveTo(6, -90, 3, -97, 8, -99);
          g.moveTo(0, -110);
          g.bezierCurveTo(-14, -108, -20, -98, -12, -93);
          g.bezierCurveTo(-6, -90, -3, -97, -8, -99);
        }, 2.3);
        g.fillStyle = ivory;
        g.beginPath();
        g.ellipse(0, -100, 2.6, 5.2, 0, 0, TAU);
        g.fill();
        g.strokeStyle = gold;
        g.lineWidth = 1;
        g.stroke();
        g.restore();
      }
      if (style === 0) {
        /* rose window */
        for (let i = 0; i < 8; i++) {
          g.save();
          g.rotate((i / 8) * TAU);
          two(() => {
            g.moveTo(0, -52);
            g.bezierCurveTo(17, -62, 13, -78, 0, -86);
            g.bezierCurveTo(-13, -78, -17, -62, 0, -52);
          }, 2.4);
          g.restore();
        }
        for (let i = 0; i < 8; i++) {
          g.save();
          g.rotate(((i + 0.5) / 8) * TAU);
          two(() => {
            g.moveTo(0, -50);
            g.lineTo(0, -28);
          }, 1.8);
          g.restore();
        }
      } else if (style === 1) {
        /* sunburst */
        for (let i = 0; i < 16; i++) {
          g.save();
          g.rotate((i / 16) * TAU);
          g.fillStyle = i % 2 ? gold : ivory;
          g.globalAlpha = 0.85;
          poly(g, [-3.4, -56, 0, i % 2 ? -72 : -84, 3.4, -56]);
          g.fill();
          g.globalAlpha = 1;
          g.restore();
        }
        two(() => {
          for (let i = 0; i <= 10; i++) {
            const a = (((i * 3) % 10) / 10) * TAU - Math.PI / 2;
            g[i ? "lineTo" : "moveTo"](Math.cos(a) * 50, Math.sin(a) * 50);
          }
        }, 1.8);
      } else {
        /* eight-pointed star of the lantern order */
        for (const o of [0, Math.PI / 4])
          two(() => {
            for (let i = 0; i <= 4; i++) {
              const a = (i / 4) * TAU + o - Math.PI / 2;
              g[i ? "lineTo" : "moveTo"](Math.cos(a) * 84, Math.sin(a) * 84);
            }
          }, 2.4);
        two(() => {
          for (let i = 0; i <= 8; i++) {
            const a = (((i * 3) % 8) / 8) * TAU - Math.PI / 2;
            g[i ? "lineTo" : "moveTo"](Math.cos(a) * 50, Math.sin(a) * 50);
          }
        }, 1.8);
      }
      /* centre blossom */
      for (let i = 0; i < 6; i++) {
        g.save();
        g.rotate((i / 6) * TAU + 0.26);
        two(() => {
          g.moveTo(0, -4);
          g.bezierCurveTo(9, -10, 7, -22, 0, -27);
          g.bezierCurveTo(-7, -22, -9, -10, 0, -4);
        }, 1.8);
        g.restore();
      }
      g.fillStyle = ivory;
      g.beginPath();
      g.arc(0, 0, 4, 0, TAU);
      g.fill();
      for (let i = 0; i < 24; i++) {
        const a = (i / 24) * TAU + 0.13;
        g.globalAlpha = 0.6 + q() * 0.4;
        g.beginPath();
        g.arc(Math.cos(a) * 116, Math.sin(a) * 116, 1.5, 0, TAU);
        g.fill();
      }
      g.globalAlpha = 1;
      return c;
    });
  },
};
/* Dry-brush texture: short bristle streaks over a woven canvas. Tiles seamlessly at 128. */
const bristleTile = () =>
  Art.get("bristle", () => {
    const n = 128,
      c = mkCanvas(n, n),
      g = c.getContext("2d"),
      q = seeded(404);
    g.fillStyle = "#808080";
    g.fillRect(0, 0, n, n);
    g.lineCap = "round";
    for (let i = 0; i < 620; i++) {
      const x = q() * n,
        y = q() * n,
        a = -0.7 + (q() - 0.5) * 0.9,
        l = 5 + q() * 17,
        v = q() < 0.5 ? 255 : 30;
      g.strokeStyle = `rgba(${v},${v},${v},${0.05 + q() * 0.12})`;
      g.lineWidth = 0.7 + q() * 2.4;
      for (const ox of [-n, 0, n])
        for (const oy of [-n, 0, n]) {
          if (x + ox < -30 || x + ox > n + 30 || y + oy < -30 || y + oy > n + 30) continue;
          g.beginPath();
          g.moveTo(x + ox, y + oy);
          g.lineTo(x + ox + Math.cos(a) * l, y + oy + Math.sin(a) * l);
          g.stroke();
        }
    }
    for (let y = 0; y < n; y += 2)
      for (let x = 0; x < n; x += 2) {
        const v = (x / 2 + y / 2) % 2 ? 255 : 0;
        g.fillStyle = `rgba(${v},${v},${v},${0.05 + q() * 0.05})`;
        g.fillRect(x, y, 2, 2);
      }
    return c;
  });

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
const flame = (g, x, y, s, cols = ["#f2722c", "#ffb347", "#fff3bd"]) => {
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
const ink = (g, w = 1, a = 0.8) => {
  g.strokeStyle = rgba(INK, a);
  g.lineWidth = w;
  g.stroke();
};
const lin = (g, x0, y0, x1, y1, ...c) => {
  const l = g.createLinearGradient(x0, y0, x1, y1);
  c.forEach((v, i) => l.addColorStop(i / (c.length - 1), v));
  return l;
};
/* Scalloped cloud outline: leaf clumps, moss, bushes, smoke. */
function scallop(g, cx, cy, rx, ry, q, n = 11, bump = 0.2) {
  g.beginPath();
  const o = q() * TAU;
  for (let i = 0; i < n; i++) {
    const a0 = o + (i / n) * TAU,
      a1 = o + ((i + 1) / n) * TAU,
      am = (a0 + a1) / 2,
      k = 1 + bump * (0.8 + q() * 0.7);
    if (!i) g.moveTo(cx + Math.cos(a0) * rx, cy + Math.sin(a0) * ry);
    g.quadraticCurveTo(
      cx + Math.cos(am) * rx * k * 1.12,
      cy + Math.sin(am) * ry * k * 1.12,
      cx + Math.cos(a1) * rx,
      cy + Math.sin(a1) * ry
    );
  }
  g.closePath();
}
/* One painted clump of leaves: shaded body, then dabs that follow the light. */
function clump(g, q, cx, cy, r, L, o = {}) {
  const ry = r * (o.sq || 0.82);
  g.fillStyle = L[0];
  scallop(g, cx + r * 0.05, cy + r * 0.09, r, ry, q, o.n || 11, 0.17);
  g.fill();
  g.fillStyle = L[1];
  scallop(g, cx - r * 0.04, cy - r * 0.04, r * 0.94, ry * 0.92, q, o.n || 11, 0.15);
  g.fill();
  const N = Math.round((o.k || 1) * r * r * 0.085);
  for (let i = 0; i < N; i++) {
    const a = q() * TAU,
      d = Math.sqrt(q()),
      dx = Math.cos(a) * d,
      dy = Math.sin(a) * d,
      lit = clamp(0.44 - dx * 0.3 - dy * 0.46 + (q() - 0.5) * 0.3 + (o.lit || 0), 0, 0.999),
      x = cx + dx * r * 0.97,
      y = cy + dy * ry * 0.97;
    g.save();
    g.translate(x, y);
    g.rotate(-0.75 + dx * 0.9 + (q() - 0.5) * 0.7);
    g.globalAlpha = 0.62 + q() * 0.35;
    g.fillStyle = L[1 + Math.floor(lit * (L.length - 1))];
    const z = r * (0.085 + q() * 0.07) + 1.1;
    g.beginPath();
    g.moveTo(-z * 1.5, 0);
    g.quadraticCurveTo(0, -z, z * 1.6, -z * 0.1);
    g.quadraticCurveTo(0, z * 0.9, -z * 1.5, 0);
    g.fill();
    g.restore();
  }
  g.globalAlpha = 1;
}
const mossOn = (g, q, x, y, w, h, n = 5) => {
  for (let i = 0; i < n; i++) clump(g, q, x + (q() - 0.5) * w, y + (q() - 0.5) * h, 3.4 + q() * 3.6, PAL.moss, { sq: 0.62, n: 8 });
};
const blossom = (g, x, y, r, c, eye = "#ffe9a0") => {
  g.fillStyle = c;
  for (let i = 0; i < 5; i++) {
    const a = (i / 5) * TAU - 0.4;
    g.beginPath();
    g.arc(x + Math.cos(a) * r * 0.72, y + Math.sin(a) * r * 0.62, r * 0.56, 0, TAU);
    g.fill();
  }
  g.fillStyle = eye;
  g.beginPath();
  g.arc(x, y, r * 0.42, 0, TAU);
  g.fill();
};
const ivy = (g, q, pts, L = PAL.leaf[0]) => {
  g.strokeStyle = "#5d6b3c";
  g.lineWidth = 1.3;
  g.beginPath();
  pts.forEach((p, i) => g[i ? "lineTo" : "moveTo"](p[0], p[1]));
  g.stroke();
  for (let i = 1; i < pts.length; i++)
    for (let k = 0; k < 4; k++) {
      const t = q(),
        x = lerp(pts[i - 1][0], pts[i][0], t) + (q() - 0.5) * 7,
        y = lerp(pts[i - 1][1], pts[i][1], t) + (q() - 0.5) * 5,
        z = 2.2 + q() * 1.8;
      g.fillStyle = L[1 + Math.floor(q() * 4)];
      g.beginPath();
      g.moveTo(x, y - z);
      g.quadraticCurveTo(x + z * 1.3, y - z * 0.4, x, y + z * 1.2);
      g.quadraticCurveTo(x - z * 1.3, y - z * 0.4, x, y - z);
      g.fill();
    }
};

const RIM = { woods: "#fff3c2", ash: "#ffe7b8", cavern: "#f6ecff", hub: "#fff3cf", rift: "#fbeaff" };
const PAL = {
  leaf: [
    ["#4f6a4c", "#6b8a58", "#8aa866", "#a9c278", "#cbd98f", "#ecefb4"],
    ["#647242", "#84934c", "#a5b35a", "#c4cc70", "#dfe08e", "#f8f2b8"],
    ["#a4637a", "#c98296", "#e2a2ae", "#f2bfc4", "#fbd8d6", "#fff0e6"],
    ["#4b706c", "#649086", "#82ad9c", "#a3c6b0", "#c6dec4", "#e8f3da"],
    ["#9a5a34", "#bf7639", "#db9443", "#efb358", "#f9d07c", "#fff0b6"],
  ],
  bark: ["#4a3426", "#6a4b35", "#8b6647", "#ad865f", "#cfab80"],
  stone: ["#8c8375", "#a89d8a", "#c3b89f", "#dcd1b6", "#f3ead0"],
  moss: ["#5f7440", "#7b9150", "#9bae62", "#bccb7e", "#dbe3a2"],
  basalt: ["#7d4a38", "#9c6046", "#bb7a56", "#d6986d", "#efbd8e"],
  cave: ["#6f6396", "#8a7db0", "#a79bc8", "#c5bbdd", "#e6def0"],
  crys: [
    ["#5a9fc0", "#96d4e2", "#f0fdff"],
    ["#9579c6", "#c8aee6", "#fbf0ff"],
    ["#cc7fa2", "#f0b0c6", "#fff0f4"],
  ],
};
const FIN = {
  woods: { rim: SUN, rimA: 0.55, line: INK, ao: 0.32 },
  stone: { rim: SUN, rimA: 0.6, line: INK, ao: 0.45 },
  ash: { rim: "#ffe9b4", rimA: 0.55, line: INK, ao: 0.4 },
  cave: { rim: "#fff6ff", rimA: 0.6, line: "#3a2a4c", ao: 0.35 },
  hub: { rim: SUN, rimA: 0.5, line: INK, ao: 0.32 },
};
const trunk = (g, q, w, h, B = PAL.bark) => {
  g.fillStyle = lin(g, -w, 0, w * 1.1, 0, B[4], B[3], B[2], B[1]);
  g.beginPath();
  g.moveTo(-w * 2.3, 3);
  g.quadraticCurveTo(-w * 1.15, -5, -w * 0.9, -h * 0.3);
  g.bezierCurveTo(-w * 0.7, -h * 0.56, -w, -h * 0.74, -w * 0.86, -h);
  g.lineTo(w * 0.8, -h);
  g.bezierCurveTo(w * 0.74, -h * 0.7, w * 0.52, -h * 0.5, w, -h * 0.28);
  g.quadraticCurveTo(w * 1.25, -6, w * 2.4, 2);
  g.quadraticCurveTo(w * 1.1, 2, w * 0.75, 6);
  g.quadraticCurveTo(w * 0.2, 0, -w * 0.4, 7);
  g.quadraticCurveTo(-w * 0.9, 1, -w * 2.3, 3);
  g.fill();
  for (let i = 0; i < 9; i++) {
    const x = (-0.8 + i * 0.2) * w;
    g.strokeStyle = rgba(i % 3 ? B[0] : B[4], 0.45);
    g.lineWidth = 1 + q();
    g.beginPath();
    g.moveTo(x * 1.5, -2);
    g.bezierCurveTo(x, -h * 0.3, x + (q() - 0.5) * w * 0.5, -h * 0.55, x * 0.85, -h * 0.97);
    g.stroke();
  }
  g.fillStyle = B[1];
  g.beginPath();
  g.ellipse(w * 0.05, -h * 0.5, w * 0.24, w * 0.38, 0.1, 0, TAU);
  g.fill();
  g.strokeStyle = B[3];
  g.lineWidth = 1.2;
  g.stroke();
};
const inkGem = (g, x, y, a, l, w, P) => crystalShape(g, x, y, a, l, w, P);

/* ---- Props. Each returns { base, tops:[sway layers], glow:[x,y,r,col], light:[z,r,col] } ---- */
const PROP = {
  oak: {
    n: 3,
    r: 15,
    tall: 1,
    sh: 50,
    make(v) {
      const q = seeded(100 + v),
        L = PAL.leaf[v];
      const base = Art.bake(
        120,
        150,
        60,
        140,
        (g) => {
          branch(g, q, -2, -70, -2.15, 32, 9, 2, PAL.bark[2]);
          branch(g, q, 3, -72, -0.95, 32, 9, 2, PAL.bark[1]);
          branch(g, q, 0, -78, -1.55, 28, 8, 2, PAL.bark[2]);
          trunk(g, q, 10, 88);
          mossOn(g, q, -8, -6, 22, 8, 6);
          if (v !== 1) mossOn(g, q, -6, -36, 6, 18, 4);
        },
        FIN.woods
      );
      const layer = (P, lit) =>
        Art.bake(
          200,
          150,
          100,
          78,
          (g) => {
            P.forEach(([x, y, r], i) => clump(g, q, x, y, r, L, { lit: lit + i * 0.03 }));
            if (v === 2)
              for (let i = 0; i < 16; i++)
                blossom(g, P[i % P.length][0] + (q() - 0.5) * 34, P[i % P.length][1] + (q() - 0.5) * 26, 2.4 + q() * 1.2, "#fff3f0");
          },
          FIN.woods
        );
      return {
        base,
        tops: [
          {
            s: layer(
              [
                [-46, 16, 27],
                [46, 18, 26],
                [-18, 24, 26],
                [18, 26, 25],
              ],
              -0.16
            ),
            x: 0,
            y: -104,
            k: 0.7,
          },
          {
            s: layer(
              [
                [-38, 4, 28],
                [34, 2, 29],
                [0, 10, 30],
              ],
              0
            ),
            x: -4,
            y: -128,
            k: 1.15,
          },
          {
            s: layer(
              [
                [-16, 4, 26],
                [18, 6, 23],
                [2, -10, 23],
              ],
              0.12
            ),
            x: 4,
            y: -152,
            k: 1.6,
          },
        ],
      };
    },
  },
  pine: {
    n: 2,
    r: 11,
    tall: 1,
    sh: 36,
    make(v) {
      const q = seeded(200 + v),
        L = v ? PAL.leaf[3] : PAL.leaf[0];
      const base = Art.bake(
        40,
        40,
        20,
        34,
        (g) => {
          g.fillStyle = lin(g, -8, 0, 9, 0, PAL.bark[3], PAL.bark[1]);
          poly(g, [-9, 3, -5, -30, 5, -30, 9, 3]);
          g.fill();
          mossOn(g, q, -2, 0, 14, 4, 3);
        },
        FIN.woods
      );
      const top = Art.bake(
        140,
        196,
        70,
        186,
        (g) => {
          for (let t = 0; t < 6; t++) {
            const y = -16 - t * 25,
              w = 52 - t * 7.4,
              h = 42;
            g.fillStyle = L[Math.min(2, 1 + (t >> 2))];
            g.beginPath();
            g.moveTo(0, y - h);
            g.quadraticCurveTo(w * 0.42, y - h * 0.42, w, y - 3);
            const k = 7;
            for (let i = 0; i < k; i++) {
              const x0 = lerp(w, -w, i / k),
                x1 = lerp(w, -w, (i + 1) / k);
              g.quadraticCurveTo((x0 + x1) / 2, y + 15 - Math.abs(i - 3) * 1.6, x1, y - 3);
            }
            g.quadraticCurveTo(-w * 0.42, y - h * 0.42, 0, y - h);
            g.fill();
            g.save();
            g.clip();
            for (let i = 0; i < 70; i++) {
              const u = Math.sqrt(q()),
                x = (q() * 2 - 1) * w * u,
                yy = y - h + u * h * 1.15,
                lit = clamp(0.52 - (x / w) * 0.4 - (u - 0.6) * 0.5 + (q() - 0.5) * 0.35, 0, 0.999);
              g.globalAlpha = 0.75;
              g.strokeStyle = L[1 + Math.floor(lit * 5)];
              g.lineWidth = 1.7 + q() * 1.6;
              g.beginPath();
              g.moveTo(x, yy);
              g.quadraticCurveTo(x + (x / w) * 6, yy + 4, x + (x / w) * 11, yy + 9);
              g.stroke();
            }
            g.globalAlpha = 1;
            g.fillStyle = rgba(SHADE, 0.28);
            g.beginPath();
            g.ellipse(6, y + 9, w, 9, 0, 0, TAU);
            g.fill();
            g.restore();
          }
        },
        FIN.woods
      );
      return { base, tops: [{ s: top, x: 0, y: 0, k: 1, skew: 1 }] };
    },
  },
  deadtree: {
    n: 2,
    r: 10,
    tall: 1,
    sh: 30,
    make(v) {
      const q = seeded(300 + v);
      return {
        base: Art.bake(
          170,
          200,
          85,
          190,
          (g) => {
            branch(g, q, 0, -40, -1.57 + (v ? 0.2 : -0.22), 40, 11, 4, PAL.bark[2]);
            branch(g, q, 0, -40, -1.57 + (v ? -0.75 : 0.75), 28, 8, 3, PAL.bark[3]);
            trunk(g, q, 8, 46);
            mossOn(g, q, -4, -4, 20, 8, 6);
            for (let i = 0; i < 7; i++) {
              const x = (q() - 0.5) * 70,
                y = -84 - q() * 34;
              clump(g, q, x, y, 7 + q() * 5, PAL.leaf[v ? 0 : 1], { sq: 0.7 });
              g.strokeStyle = PAL.moss[2];
              g.lineWidth = 1.5;
              for (let k = -1; k <= 1; k++) {
                g.beginPath();
                g.moveTo(x + k * 4, y + 3);
                g.quadraticCurveTo(x + k * 5, y + 12, x + k * 4 + 1, y + 14 + q() * 12);
                g.stroke();
              }
            }
          },
          FIN.woods
        ),
      };
    },
  },
  bush: {
    n: 2,
    r: 0,
    sh: 24,
    make(v) {
      const q = seeded(330 + v),
        L = PAL.leaf[v ? 1 : 0];
      return {
        base: Art.bake(4, 4, 2, 2, () => {}),
        tops: [
          {
            s: Art.bake(
              80,
              56,
              40,
              48,
              (g) => {
                [
                  [-15, -11, 14],
                  [16, -11, 13],
                  [0, -20, 17],
                  [1, -9, 14],
                ].forEach(([x, y, r], i) => clump(g, q, x, y, r, L, { lit: i * 0.05 }));
                const c = v ? ["#fbd8dc", "#f2a9b4", "#fff4ea"] : ["#fff6dc", "#f6dd8c"];
                for (let i = 0; i < 11; i++)
                  blossom(g, (q() - 0.5) * 50, -14 + (q() - 0.6) * 20, 2.1 + q(), c[i % c.length], v ? "#f7d977" : "#e8a848");
              },
              FIN.woods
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
    sh: 30,
    make(v) {
      const q = seeded(360 + v),
        w = 22 + v * 6;
      return {
        base: Art.bake(
          110,
          84,
          55,
          66,
          (g) => {
            facet(g, q, 0, -16 - v * 3, w, 20 + v * 4, PAL.stone, 9);
            facet(g, q, w * 0.75, -7, 11, 10, PAL.stone, 7);
            facet(g, q, -w * 0.9, -4, 7, 6, PAL.stone, 6);
            mossOn(g, q, -4, -30 - v * 6, w * 1.1, 7, 8);
            mossOn(g, q, 6, 0, w * 1.6, 4, 5);
            if (v !== 1) for (let i = 0; i < 4; i++) blossom(g, -14 + i * 9 + q() * 4, 1 + q() * 3, 2.2, i % 2 ? "#fff3e2" : "#e9b9d0");
          },
          FIN.stone
        ),
      };
    },
  },
  shroom: {
    n: 2,
    r: 0,
    sh: 18,
    make(v) {
      const q = seeded(390 + v),
        col = v ? ["#7fa9c2", "#aed4de", "#f2fbf6"] : ["#c2603e", "#e58c5c", "#fff1d6"];
      return {
        base: Art.bake(
          66,
          62,
          33,
          54,
          (g) => {
            [
              [0, 0, 1.15],
              [-15, 3, 0.74],
              [14, 4, 0.62],
            ].forEach(([x, y, k]) => {
              g.fillStyle = lin(g, x - 4, 0, x + 5, 0, "#fff8e4", "#d9c6a4");
              g.beginPath();
              g.moveTo(x - 4.4 * k, y + 1);
              g.quadraticCurveTo(x - 1.6 * k, y - 10 * k, x - 2.8 * k, y - 21 * k);
              g.lineTo(x + 2.8 * k, y - 21 * k);
              g.quadraticCurveTo(x + 2 * k, y - 10 * k, x + 4.8 * k, y + 1);
              g.fill();
              ink(g, 0.9, 0.5);
              g.fillStyle = "#efdcb8";
              g.beginPath();
              g.ellipse(x, y - 18 * k, 13 * k, 4.4 * k, 0, 0, TAU);
              g.fill();
              g.fillStyle = lin(g, x - 10 * k, y - 38 * k, x + 12 * k, y - 16 * k, mixHex(col[1], "#ffffff", 0.3), col[1], col[0]);
              g.beginPath();
              g.moveTo(x - 15 * k, y - 18 * k);
              g.bezierCurveTo(x - 14 * k, y - 41 * k, x + 14 * k, y - 41 * k, x + 15 * k, y - 18 * k);
              g.quadraticCurveTo(x, y - 24 * k, x - 15 * k, y - 18 * k);
              g.fill();
              ink(g, 1, 0.55);
              g.fillStyle = col[2];
              [
                [-7, -25, 2.4],
                [1, -32, 3],
                [8, -25, 2.2],
                [0, -24.5, 1.5],
              ].forEach(([a, b, r]) => {
                g.beginPath();
                g.ellipse(x + a * k, y + b * k, r * k, r * 0.8 * k, 0, 0, TAU);
                g.fill();
              });
            });
            mossOn(g, q, 0, 3, 36, 3, 5);
          },
          FIN.woods
        ),
        glow: [0, -22, 52, v ? "#cdeef2" : "#ffd9a0", 0.28],
        light: [18, 80, v ? "#cfeef2" : "#ffdca8", 0.4],
      };
    },
  },
  /* Broken wayside shrine stones, carved with gold */
  monolith: {
    n: 2,
    r: 16,
    tall: 1,
    sh: 30,
    make(v) {
      const q = seeded(420 + v),
        S = PAL.stone;
      return {
        base: Art.bake(
          80,
          120,
          40,
          108,
          (g) => {
            g.fillStyle = S[1];
            rr(g, -24, -9, 48, 13, 3);
            g.fill();
            ink(g, 1, 0.5);
            g.fillStyle = S[3];
            g.fillRect(-23, -9, 46, 3);
            g.fillStyle = lin(g, -18, 0, 20, 0, S[4], S[3], S[1]);
            g.beginPath();
            if (v) {
              g.moveTo(-17, -8);
              g.lineTo(-16, -62);
              g.quadraticCurveTo(-14, -90, 1, -96);
              g.quadraticCurveTo(16, -90, 17, -62);
              g.lineTo(18, -8);
            } else {
              g.moveTo(-17, -8);
              g.lineTo(-16, -72);
              g.lineTo(-8, -80);
              g.lineTo(-3, -74);
              g.lineTo(6, -88);
              g.lineTo(16, -70);
              g.lineTo(18, -8);
            }
            g.closePath();
            g.fill();
            ink(g, 1.1, 0.55);
            g.strokeStyle = "#b98a3e";
            g.lineWidth = 2.6;
            const sun = (x, y, r) => {
              g.beginPath();
              g.arc(x, y, r, 0, TAU);
              for (let i = 0; i < 8; i++) {
                const a = (i / 8) * TAU;
                g.moveTo(x + Math.cos(a) * (r + 2.4), y + Math.sin(a) * (r + 2.4));
                g.lineTo(x + Math.cos(a) * (r + 6), y + Math.sin(a) * (r + 6));
              }
            };
            sun(0, -56, 5.4);
            g.stroke();
            g.strokeStyle = "#ffe7a4";
            g.lineWidth = 1.1;
            g.stroke();
            g.strokeStyle = "#b98a3e";
            g.lineWidth = 2;
            g.beginPath();
            g.moveTo(-9, -34);
            g.quadraticCurveTo(-4, -40, 0, -34);
            g.quadraticCurveTo(4, -28, 9, -34);
            g.moveTo(-9, -25);
            g.quadraticCurveTo(-4, -31, 0, -25);
            g.quadraticCurveTo(4, -19, 9, -25);
            g.stroke();
            g.strokeStyle = rgba(INK, 0.28);
            g.lineWidth = 1;
            for (let i = 0; i < 4; i++) {
              const y = -16 - q() * 60;
              g.beginPath();
              g.moveTo(-15 + q() * 6, y);
              g.lineTo(-7 + q() * 6, y - 3);
              g.lineTo(-4 + q() * 9, y + 3);
              g.stroke();
            }
            ivy(g, q, [
              [16, -6],
              [14, -24],
              [17, -42],
              [11, -58],
            ]);
            mossOn(g, q, -4, -2, 40, 6, 8);
            mossOn(g, q, v ? 0 : 4, v ? -93 : -80, 14, 3, 3);
          },
          FIN.stone
        ),
        glow: [0, -56, 48, "#ffe09a", 0.3],
        light: [40, 100, "#ffe2a6", 0.4],
      };
    },
  },
  log: {
    n: 1,
    r: 14,
    sh: 38,
    make() {
      const q = seeded(450),
        B = PAL.bark;
      return {
        base: Art.bake(
          108,
          52,
          54,
          40,
          (g) => {
            g.fillStyle = lin(g, 0, -20, 0, 4, B[4], B[2], B[1]);
            rr(g, -40, -18, 80, 21, 9);
            g.fill();
            g.strokeStyle = rgba(B[0], 0.5);
            g.lineWidth = 1.1;
            for (let i = 0; i < 6; i++) {
              g.beginPath();
              g.moveTo(-28 + q() * 10, -15 + i * 3);
              g.quadraticCurveTo(0, -16 + i * 3 + q() * 3, 34, -15 + i * 3);
              g.stroke();
            }
            g.fillStyle = "#e6c79a";
            g.beginPath();
            g.ellipse(-37, -8, 7, 10.6, 0, 0, TAU);
            g.fill();
            ink(g, 1, 0.6);
            g.strokeStyle = B[2];
            g.lineWidth = 1;
            [3, 6, 8.4].forEach((r) => {
              g.beginPath();
              g.ellipse(-37, -8, r * 0.62, r, 0, 0, TAU);
              g.stroke();
            });
            mossOn(g, q, 6, -18, 56, 5, 9);
            mossOn(g, q, 0, 2, 70, 3, 6);
            for (let i = 0; i < 3; i++) {
              const x = 12 + i * 8;
              g.fillStyle = "#fff4dc";
              g.fillRect(x - 1, -26, 2, 6);
              g.fillStyle = "#e08a5a";
              g.beginPath();
              g.ellipse(x, -26, 4, 2.8, 0, Math.PI, TAU);
              g.fill();
            }
          },
          FIN.woods
        ),
      };
    },
  },
  /* Ashlands: sun-baked terracotta and autumn */
  charred: {
    n: 2,
    r: 10,
    tall: 1,
    sh: 34,
    make(v) {
      const q = seeded(500 + v),
        L = PAL.leaf[4],
        B = ["#3f2a24", "#5b3d31", "#7a5542", "#9a7259", "#bd9375"];
      const base = Art.bake(
        170,
        200,
        85,
        190,
        (g) => {
          branch(g, q, 0, -46, -1.57 + (v ? 0.24 : -0.2), 38, 11, 4, B[1]);
          branch(g, q, 0, -44, -1.57 + (v ? -0.7 : 0.7), 28, 8, 3, B[2]);
          trunk(g, q, 8.6, 52, B);
          g.strokeStyle = "#ffb657";
          g.lineWidth = 1.5;
          g.beginPath();
          g.moveTo(-3, -4);
          g.lineTo(-1, -16);
          g.lineTo(-4, -27);
          g.stroke();
        },
        FIN.ash
      );
      const top = (P, lit) => Art.bake(170, 120, 85, 64, (g) => P.forEach(([x, y, r]) => clump(g, q, x, y, r, L, { lit })), FIN.ash);
      return {
        base,
        tops: [
          {
            s: top(
              v
                ? [
                    [-40, 10, 17],
                    [30, 14, 19],
                    [0, 2, 20],
                  ]
                : [
                    [-30, 12, 19],
                    [38, 8, 17],
                    [4, 4, 21],
                  ],
              -0.06
            ),
            x: 0,
            y: -104,
            k: 0.9,
          },
          {
            s: top(
              v
                ? [
                    [-18, 0, 17],
                    [16, -6, 16],
                  ]
                : [
                    [-14, -4, 16],
                    [18, 0, 17],
                  ],
              0.1
            ),
            x: 2,
            y: -122,
            k: 1.5,
          },
        ],
      };
    },
  },
  spire: {
    n: 3,
    r: 19,
    tall: 1,
    sh: 38,
    make(v) {
      const q = seeded(530 + v),
        P = PAL.basalt;
      return {
        base: Art.bake(
          116,
          156,
          58,
          142,
          (g) => {
            const cols = [];
            for (let i = 0; i < 6 + v; i++) cols.push([(q() - 0.5) * 50, 40 + q() * 70 * (1 - Math.abs(i - 3) * 0.13), 8 + q() * 5]);
            cols
              .sort((a, b) => b[1] - a[1])
              .forEach(([x, h, w], i) => {
                const y = 3 - (6 - i) * 1.4;
                g.fillStyle = lin(g, 0, y - h, 0, y, P[4], P[3], P[2]);
                poly(g, [x - w, y, x - w, y - h, x, y - h - 5, x, y]);
                g.fill();
                g.fillStyle = lin(g, 0, y - h, 0, y, P[2], P[1], P[0]);
                poly(g, [x, y, x, y - h - 5, x + w, y - h, x + w, y]);
                g.fill();
                g.fillStyle = "#f8d3a2";
                poly(g, [x - w, y - h, x, y - h - 5, x + w, y - h, x, y - h + 5]);
                g.fill();
                poly(g, [x - w, y, x - w, y - h, x, y - h - 5, x + w, y - h, x + w, y]);
                ink(g, 0.9, 0.5);
                for (let k = 1; k < 4; k++) {
                  g.strokeStyle = rgba("#fff0cc", 0.35);
                  g.lineWidth = 1.6;
                  g.beginPath();
                  g.moveTo(x - w + 1, y - (h * k) / 4);
                  g.lineTo(x - 1, y - (h * k) / 4 - 3);
                  g.stroke();
                }
                if (q() < 0.4) {
                  g.strokeStyle = "#ffbe63";
                  g.lineWidth = 1.5;
                  g.beginPath();
                  g.moveTo(x, y);
                  g.lineTo(x + (q() - 0.5) * 5, y - h * 0.45);
                  g.stroke();
                }
              });
            [
              [-26, 1],
              [22, 2],
              [4, 4],
            ].forEach(([x, y]) => clump(g, q, x, y - 2, 7, PAL.leaf[1], { sq: 0.6 }));
          },
          FIN.ash
        ),
      };
    },
  },
  lavarock: {
    n: 2,
    r: 16,
    sh: 30,
    make(v) {
      const q = seeded(560 + v);
      return {
        base: Art.bake(
          96,
          78,
          48,
          62,
          (g) => {
            const p = facet(g, q, 0, -16, 26 + v * 5, 21 + v * 4, PAL.basalt, 9);
            g.strokeStyle = "#ff9a4a";
            g.lineWidth = 2.6;
            g.beginPath();
            for (let i = 0; i < 9; i += 2) {
              g.moveTo(-2, -20);
              g.lineTo(lerp(-2, p[i][0], 0.45) + (q() - 0.5) * 6, lerp(-20, p[i][1], 0.5));
              g.lineTo(lerp(-2, p[i][0], 0.86), lerp(-20, p[i][1], 0.86));
            }
            g.stroke();
            g.strokeStyle = "#fff0b0";
            g.lineWidth = 1;
            g.stroke();
          },
          FIN.ash
        ),
        glow: [0, -16, 52, "#ffb060", 0.4],
        light: [14, 92, "#ffc27a", 0.6],
      };
    },
  },
  ribs: {
    n: 1,
    r: 22,
    tall: 1,
    sh: 50,
    make() {
      const q = seeded(577);
      return {
        base: Art.bake(
          156,
          116,
          78,
          102,
          (g) => {
            for (let i = 0; i < 5; i++) {
              const x = -48 + i * 24,
                h = 66 + Math.sin((i / 4) * Math.PI) * 26,
                path = () => {
                  g.beginPath();
                  g.moveTo(x, 2);
                  g.quadraticCurveTo(x - 18, -h * 0.7, x + 14, -h);
                };
              path();
              g.strokeStyle = rgba(INK, 0.6);
              g.lineWidth = 9.4;
              g.stroke();
              path();
              g.strokeStyle = lin(g, x - 10, 0, x + 14, 0, "#fff6de", "#d8c19a");
              g.lineWidth = 7.4;
              g.stroke();
              g.strokeStyle = "#e9d6b2";
              g.lineWidth = 3.4;
              g.beginPath();
              g.moveTo(x + 14, -h);
              g.lineTo(x + 24, -h + 5);
              g.stroke();
            }
            g.strokeStyle = "#e3cfa9";
            g.lineWidth = 9;
            g.beginPath();
            g.moveTo(-56, 0);
            g.quadraticCurveTo(0, -9, 58, 1);
            g.stroke();
            ivy(
              g,
              q,
              [
                [-50, 0],
                [-57, -24],
                [-54, -46],
                [-42, -62],
              ],
              PAL.leaf[4]
            );
            ivy(
              g,
              q,
              [
                [24, 0],
                [16, -28],
                [20, -58],
                [30, -78],
              ],
              PAL.leaf[4]
            );
            mossOn(g, q, 0, 1, 110, 4, 8);
          },
          FIN.ash
        ),
      };
    },
  },
  obsidian: {
    n: 2,
    r: 13,
    sh: 26,
    make(v) {
      const q = seeded(590 + v);
      return {
        base: Art.bake(
          84,
          94,
          42,
          82,
          (g) => {
            for (let i = 0; i < 6; i++)
              crystalShape(g, (q() - 0.5) * 34, -i, (q() - 0.5) * 0.9, 28 + q() * 36, 5 + q() * 3.5, ["#a5523c", "#e09a5e", "#fff0c4"]);
            facet(g, q, 0, -1, 24, 7, PAL.basalt, 8, 0.6);
          },
          FIN.ash
        ),
        glow: [0, -30, 40, "#ffcb84", 0.22],
      };
    },
  },
  /* Caverns: pastel crystal gardens at twilight */
  crystal: {
    n: 3,
    r: 16,
    tall: 1,
    sh: 34,
    make(v) {
      const q = seeded(620 + v),
        P = PAL.crys[v];
      return {
        base: Art.bake(
          124,
          134,
          62,
          118,
          (g) => {
            const n = 7,
              L = [];
            for (let i = 0; i < n; i++) {
              const u = i / (n - 1) - 0.5;
              L.push([u * 56, u * 1.15 + (q() - 0.5) * 0.15, (1 - Math.abs(u) * 1.2) * 78 + 18 + q() * 10, 7 + q() * 4]);
            }
            L.sort((a, b) => b[2] - a[2]).forEach(([x, a, l, w], i) => crystalShape(g, x, -4 + i, a, l, w, P));
            facet(g, q, 0, -1, 34, 9, PAL.cave, 9, 0.6);
            [
              [-24, 0],
              [20, 2],
              [-4, 5],
            ].forEach(([x, y]) => clump(g, q, x, y - 2, 6.4, PAL.leaf[3], { sq: 0.6 }));
          },
          FIN.cave
        ),
        glow: [0, -42, 82, P[1], 0.34],
        light: [40, 150, P[2], 0.55],
      };
    },
  },
  stalag: {
    n: 2,
    r: 15,
    tall: 1,
    sh: 30,
    make(v) {
      const q = seeded(650 + v),
        C = PAL.cave;
      return {
        base: Art.bake(
          94,
          124,
          47,
          112,
          (g) => {
            [
              [0, 92, 17],
              [-18, 50, 11],
              [19, 60, 12],
            ].forEach(([x, h, w]) => {
              g.fillStyle = lin(g, x - w, 0, x + w, 0, C[4], C[3], C[1]);
              g.beginPath();
              g.moveTo(x - w, 3);
              g.quadraticCurveTo(x - w * 0.35, -h * 0.4, x + (q() - 0.5) * 4, -h);
              g.quadraticCurveTo(x + w * 0.4, -h * 0.4, x + w, 3);
              g.fill();
              ink(g, 1, 0.4);
              g.strokeStyle = rgba(C[0], 0.5);
              g.lineWidth = 1.3;
              for (let i = 1; i < 6; i++) {
                g.beginPath();
                g.ellipse(x, (-h * i) / 7, w * (1 - i / 7) * 0.8, 2.4, 0, 0, Math.PI);
                g.stroke();
              }
            });
            mossOn(g, q, 0, 2, 50, 4, 7);
          },
          FIN.cave
        ),
      };
    },
  },
  geode: {
    n: 1,
    r: 18,
    sh: 32,
    make() {
      const q = seeded(680);
      return {
        base: Art.bake(
          96,
          78,
          48,
          62,
          (g) => {
            facet(g, q, 0, -18, 31, 25, PAL.cave, 10);
            g.fillStyle = "#a35f86";
            blobPath(g, -3, -20, 18, 13, q, 0.12);
            g.fill();
            for (let i = 0; i < 16; i++) {
              const a = (i / 16) * TAU;
              crystalShape(g, -3 + Math.cos(a) * 15, -20 + Math.sin(a) * 10, a - Math.PI / 2, 8 + q() * 5, 2.6, PAL.crys[2]);
            }
            g.fillStyle = "#fff4f2";
            g.beginPath();
            g.ellipse(-3, -20, 6, 4, 0, 0, TAU);
            g.fill();
            mossOn(g, q, 0, 1, 50, 4, 6);
          },
          FIN.cave
        ),
        glow: [-3, -20, 50, "#ffc6d6", 0.4],
        light: [20, 100, "#ffd6e2", 0.5],
      };
    },
  },
  bigshroom: {
    n: 2,
    r: 12,
    tall: 1,
    sh: 36,
    make(v) {
      const q = seeded(700 + v),
        P = v ? ["#8f74bd", "#c1a4e0", "#f8efff"] : ["#5f9aa8", "#9ed0cf", "#f1fff8"];
      return {
        base: Art.bake(
          40,
          96,
          20,
          88,
          (g) => {
            g.fillStyle = lin(g, -8, 0, 10, 0, "#fffaf0", "#e2d4e4", "#a99ac0");
            g.beginPath();
            g.moveTo(-11, 3);
            g.quadraticCurveTo(-3, -40, -6, -80);
            g.lineTo(6, -80);
            g.quadraticCurveTo(4, -38, 12, 3);
            g.fill();
            g.fillStyle = "#f7ecdf";
            g.beginPath();
            g.moveTo(-10, -58);
            g.quadraticCurveTo(0, -64, 11, -58);
            g.quadraticCurveTo(6, -50, 0, -53);
            g.quadraticCurveTo(-6, -49, -10, -58);
            g.fill();
            ink(g, 0.8, 0.35);
            mossOn(g, q, 0, 2, 20, 3, 4);
          },
          FIN.cave
        ),
        tops: [
          {
            s: Art.bake(
              110,
              66,
              55,
              48,
              (g) => {
                g.fillStyle = "#f6e8ea";
                g.beginPath();
                g.ellipse(0, 5, 41, 9, 0, 0, TAU);
                g.fill();
                g.strokeStyle = rgba(P[0], 0.6);
                g.lineWidth = 1.2;
                for (let i = -7; i <= 7; i++) {
                  g.beginPath();
                  g.moveTo(i * 1.4, 8);
                  g.lineTo(i * 5.4, 5 + 7 * Math.sqrt(Math.max(0, 1 - (i * i) / 60)));
                  g.stroke();
                }
                g.fillStyle = lin(g, -30, -36, 30, 10, mixHex(P[1], "#ffffff", 0.45), P[1], P[0]);
                g.beginPath();
                g.moveTo(-44, 5);
                g.bezierCurveTo(-42, -52, 42, -52, 44, 5);
                g.quadraticCurveTo(0, -7, -44, 5);
                g.fill();
                ink(g, 1, 0.45);
                g.fillStyle = P[2];
                [
                  [-22, -13, 6],
                  [2, -26, 7.4],
                  [22, -12, 5.4],
                  [-6, -9, 3.6],
                  [32, -2, 3],
                  [-34, -2, 3],
                ].forEach(([x, y, r]) => {
                  g.beginPath();
                  g.ellipse(x, y, r, r * 0.72, 0, 0, TAU);
                  g.fill();
                });
              },
              FIN.cave
            ),
            x: 0,
            y: -80,
            k: 0.5,
          },
        ],
        glow: [0, -78, 74, P[1], 0.32],
        light: [70, 125, P[2], 0.5],
      };
    },
  },
  /* Built things */
  lantern: {
    n: 1,
    r: 6,
    sh: 13,
    make() {
      return {
        base: Art.bake(
          60,
          104,
          24,
          96,
          (g) => {
            const I = "#4a3a38",
              H = "#8a7468";
            g.strokeStyle = I;
            g.lineWidth = 4.4;
            g.beginPath();
            g.moveTo(0, 0);
            g.lineTo(0, -76);
            g.quadraticCurveTo(1, -90, 12, -88);
            g.quadraticCurveTo(18, -86, 17, -80);
            g.stroke();
            g.strokeStyle = H;
            g.lineWidth = 1.2;
            g.beginPath();
            g.moveTo(-1.2, -2);
            g.lineTo(-1.2, -76);
            g.stroke();
            g.strokeStyle = I;
            g.lineWidth = 2;
            g.beginPath();
            g.moveTo(0, -62);
            g.bezierCurveTo(9, -62, 13, -72, 7, -75);
            g.bezierCurveTo(3, -76, 3, -70, 6, -70);
            g.moveTo(0, -66);
            g.bezierCurveTo(-8, -66, -11, -76, -6, -78);
            g.bezierCurveTo(-2, -79, -2, -73, -5, -73);
            g.stroke();
            g.fillStyle = I;
            [
              [-3.4, -58],
              [-3.4, -22],
            ].forEach(([x, y]) => {
              rr(g, x, y, 6.8, 4, 1.6);
              g.fill();
            });
            g.fillStyle = lin(g, -9, 0, 9, 0, H, I);
            g.beginPath();
            g.moveTo(-10, 3);
            g.quadraticCurveTo(-4, -4, -3.4, -12);
            g.lineTo(3.4, -12);
            g.quadraticCurveTo(4, -4, 10, 3);
            g.fill();
            g.fillStyle = "#ffd98a";
            g.beginPath();
            g.moveTo(10, -76);
            g.lineTo(24, -76);
            g.lineTo(21.6, -60);
            g.lineTo(12.4, -60);
            g.closePath();
            g.fill();
            g.fillStyle = "#fffbe0";
            g.beginPath();
            g.ellipse(17, -67, 3.4, 5, 0, 0, TAU);
            g.fill();
            g.strokeStyle = I;
            g.lineWidth = 1.5;
            g.beginPath();
            g.moveTo(10, -76);
            g.lineTo(12.4, -60);
            g.lineTo(21.6, -60);
            g.lineTo(24, -76);
            g.moveTo(17, -76);
            g.lineTo(17, -60);
            g.stroke();
            g.fillStyle = "#c9964a";
            g.beginPath();
            g.moveTo(7.6, -75);
            g.quadraticCurveTo(13, -79, 17, -85);
            g.quadraticCurveTo(21, -79, 26.4, -75);
            g.closePath();
            g.fill();
            ink(g, 0.9, 0.6);
            g.fillStyle = "#c9964a";
            g.beginPath();
            g.arc(17, -57.6, 2, 0, TAU);
            g.fill();
          },
          FIN.hub
        ),
        glow: [17, -67, 62, "#ffdf94", 0.55],
        light: [62, 220, "#ffdfa4", 0.8],
      };
    },
  },
  brazier: {
    n: 1,
    r: 9,
    sh: 17,
    flame: [0, -34, 9],
    make() {
      const q = seeded(740);
      return {
        base: Art.bake(
          56,
          58,
          28,
          50,
          (g) => {
            g.fillStyle = lin(g, -10, 0, 11, 0, PAL.stone[4], PAL.stone[2], PAL.stone[0]);
            g.beginPath();
            g.moveTo(-14, 3);
            g.lineTo(-11, -3);
            g.quadraticCurveTo(-3, -8, -4.4, -18);
            g.lineTo(4.4, -18);
            g.quadraticCurveTo(3, -8, 11, -3);
            g.lineTo(14, 3);
            g.closePath();
            g.fill();
            ink(g, 0.9, 0.5);
            g.fillStyle = lin(g, -16, 0, 17, 0, "#f2cf80", "#c08a3c", "#855a26");
            g.beginPath();
            g.moveTo(-17, -34);
            g.quadraticCurveTo(-13, -17, 0, -17);
            g.quadraticCurveTo(13, -17, 17, -34);
            g.closePath();
            g.fill();
            ink(g, 0.9, 0.6);
            g.strokeStyle = "#ffeab0";
            g.lineWidth = 1.2;
            g.beginPath();
            for (let i = -2; i <= 2; i++) {
              g.moveTo(i * 5 + 2, -25);
              g.arc(i * 5, -25, 2, 0, TAU);
            }
            g.stroke();
            g.fillStyle = "#e07a35";
            g.beginPath();
            g.ellipse(0, -34, 16, 4.4, 0, 0, TAU);
            g.fill();
            g.fillStyle = "#ffe7a4";
            g.beginPath();
            g.ellipse(0, -34, 9, 2.2, 0, 0, TAU);
            g.fill();
            mossOn(g, q, 0, 2, 22, 2, 3);
          },
          FIN.hub
        ),
        glow: [0, -40, 70, "#ffc06a", 0.5],
        light: [40, 220, "#ffc987", 0.8],
      };
    },
  },
  pillar: {
    n: 2,
    r: 14,
    tall: 1,
    sh: 28,
    make(v) {
      const q = seeded(760 + v),
        h = v ? 62 : 104,
        S = PAL.stone;
      return {
        base: Art.bake(
          70,
          136,
          35,
          124,
          (g) => {
            g.fillStyle = lin(g, -19, 0, 20, 0, S[4], S[2], S[0]);
            rr(g, -19, -9, 38, 13, 2);
            g.fill();
            ink(g, 1, 0.5);
            g.fillStyle = S[4];
            rr(g, -16, -14, 32, 6, 3);
            g.fill();
            ink(g, 0.9, 0.4);
            g.fillStyle = lin(g, -13, 0, 14, 0, S[4], S[3], S[2], S[0]);
            g.beginPath();
            g.moveTo(-12.6, -13);
            g.quadraticCurveTo(-11, -h * 0.5, -11.6, -h);
            if (v) {
              g.lineTo(-6, -h - 5);
              g.lineTo(-1, -h + 6);
              g.lineTo(5, -h - 2);
              g.lineTo(11.4, -h + 9);
            } else g.lineTo(11.6, -h);
            g.quadraticCurveTo(11, -h * 0.5, 12.6, -13);
            g.closePath();
            g.fill();
            ink(g, 1, 0.5);
            g.strokeStyle = rgba("#8b7d92", 0.55);
            g.lineWidth = 1.6;
            [-7.4, -2.6, 2.4, 7.4].forEach((x) => {
              g.beginPath();
              g.moveTo(x, -16);
              g.lineTo(x * 0.94, -h + 10);
              g.stroke();
            });
            if (!v) {
              g.fillStyle = S[3];
              g.beginPath();
              g.moveTo(-12, -h + 2);
              g.quadraticCurveTo(-14, -h - 6, -19, -h - 9);
              g.lineTo(19, -h - 9);
              g.quadraticCurveTo(14, -h - 6, 12, -h + 2);
              g.closePath();
              g.fill();
              ink(g, 0.9, 0.5);
              g.strokeStyle = "#c79b52";
              g.lineWidth = 1.6;
              [-1, 1].forEach((s) => {
                g.beginPath();
                g.arc(s * 12, -h - 3.6, 3.4, 0, TAU);
                g.stroke();
              });
              g.fillStyle = S[4];
              rr(g, -21, -h - 15, 42, 7, 2);
              g.fill();
              ink(g, 0.9, 0.5);
            }
            ivy(g, q, [
              [-13, -4],
              [-10, -24],
              [2, -38],
              [-6, -h * 0.62],
              [-11, -h * 0.8],
            ]);
            mossOn(g, q, 0, 1, 34, 4, 7);
          },
          FIN.stone
        ),
      };
    },
  },
  banner: {
    n: 3,
    r: 4,
    tall: 1,
    sh: 10,
    make(v) {
      const col = ["#c2563c", "#5f86a0", "#8a6cab"][v];
      return {
        base: Art.bake(
          18,
          122,
          9,
          114,
          (g) => {
            g.fillStyle = lin(g, -3, 0, 3, 0, PAL.bark[4], PAL.bark[1]);
            g.fillRect(-2.4, -108, 4.8, 111);
            g.fillStyle = "#e6b85c";
            g.beginPath();
            g.moveTo(0, -118);
            g.quadraticCurveTo(6, -110, 0, -104);
            g.quadraticCurveTo(-6, -110, 0, -118);
            g.fill();
          },
          FIN.hub
        ),
        tops: [
          {
            s: Art.bake(
              54,
              84,
              27,
              8,
              (g) => {
                g.fillStyle = lin(g, -17, 0, 17, 10, mixHex(col, "#fff2d8", 0.35), col, mixHex(col, SHADE, 0.3));
                g.beginPath();
                g.moveTo(-18, 0);
                g.lineTo(18, 0);
                g.lineTo(18, 58);
                g.quadraticCurveTo(9, 60, 0, 72);
                g.quadraticCurveTo(-9, 60, -18, 58);
                g.closePath();
                g.fill();
                g.strokeStyle = "#f2cf80";
                g.lineWidth = 2;
                g.beginPath();
                g.moveTo(-14.6, 3);
                g.lineTo(-14.6, 55);
                g.quadraticCurveTo(-7, 57, 0, 66);
                g.quadraticCurveTo(7, 57, 14.6, 55);
                g.lineTo(14.6, 3);
                g.stroke();
                g.fillStyle = "#fff0c8";
                g.beginPath();
                g.moveTo(0, 12);
                g.quadraticCurveTo(10, 24, 5, 34);
                g.lineTo(-5, 34);
                g.quadraticCurveTo(-10, 24, 0, 12);
                g.fill();
                g.strokeStyle = "#e9bd62";
                g.lineWidth = 1.6;
                for (let i = 0; i < 8; i++) {
                  const a = (i / 8) * TAU;
                  g.beginPath();
                  g.moveTo(Math.cos(a) * 12, 27 + Math.sin(a) * 12);
                  g.lineTo(Math.cos(a) * 16 * 0.86, 27 + Math.sin(a) * 16);
                  g.stroke();
                }
                g.fillStyle = "#e9bd62";
                g.beginPath();
                g.arc(0, 46, 3, 0, TAU);
                g.fill();
                g.fillStyle = PAL.bark[2];
                rr(g, -22, -4, 44, 5, 2);
                g.fill();
                ink(g, 0.9, 0.6);
              },
              FIN.hub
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
    sh: 22,
    make(v) {
      const B = PAL.bark,
        q = seeded(780 + v);
      return {
        base: Art.bake(
          66,
          58,
          33,
          48,
          (g) => {
            if (v) {
              [
                [-9, 0, 0],
                [10, 3, 1],
              ].forEach(([x, y, i]) => {
                g.fillStyle = lin(g, x - 11, 0, x + 11, 0, B[4], B[3], B[1]);
                g.beginPath();
                g.moveTo(x - 8, y);
                g.quadraticCurveTo(x - 13, y - 13, x - 8, y - 27);
                g.lineTo(x + 8, y - 27);
                g.quadraticCurveTo(x + 13, y - 13, x + 8, y);
                g.closePath();
                g.fill();
                ink(g, 1, 0.6);
                g.strokeStyle = "#8d7a6c";
                g.lineWidth = 2.4;
                [-6, -20].forEach((b) => {
                  g.beginPath();
                  g.moveTo(x - 11, y + b);
                  g.quadraticCurveTo(x, y + b + 2.4, x + 11, y + b);
                  g.stroke();
                });
                g.fillStyle = i ? "#d9583c" : "#e8c79a";
                g.beginPath();
                g.ellipse(x, y - 27, 8, 3.4, 0, 0, TAU);
                g.fill();
                ink(g, 0.9, 0.5);
                if (i)
                  for (let k = 0; k < 6; k++) {
                    g.fillStyle = k % 2 ? "#e8714c" : "#f3b04e";
                    g.beginPath();
                    g.arc(x - 6 + k * 2.4, y - 29 - (k % 3), 2.8, 0, TAU);
                    g.fill();
                    ink(g, 0.6, 0.4);
                  }
              });
              return;
            }
            const box = (x, y, s) => {
              g.fillStyle = lin(g, x - s, 0, x + s, 0, B[4], B[3], B[2]);
              rr(g, x - s, y - s * 1.5, s * 2, s * 1.5, 1.6);
              g.fill();
              ink(g, 1.1, 0.6);
              g.fillStyle = "#ecd2a4";
              poly(g, [x - s, y - s * 1.5, x - s * 0.75, y - s * 2, x + s * 0.75, y - s * 2, x + s, y - s * 1.5]);
              g.fill();
              ink(g, 1, 0.5);
              g.strokeStyle = B[1];
              g.lineWidth = 1.7;
              g.beginPath();
              g.moveTo(x - s + 2, y - 2);
              g.lineTo(x + s - 2, y - s * 1.5 + 2);
              g.moveTo(x - s, y - s * 0.75);
              g.lineTo(x + s, y - s * 0.75);
              g.stroke();
            };
            box(-6, 2, 13);
            box(14, 4, 9);
            mossOn(g, q, -12, 3, 14, 2, 2);
          },
          FIN.hub
        ),
      };
    },
  },
  /* Wayside goddess: the save and travel shrines */
  goddess: {
    n: 1,
    r: 17,
    tall: 1,
    sh: 34,
    make() {
      const q = seeded(800);
      return {
        base: Art.bake(
          100,
          150,
          50,
          138,
          (g) => {
            plinth(g, q, 25, 24);
            g.save();
            g.translate(0, -22);
            g.scale(0.74, 0.74);
            lady(g, q, 0);
            g.restore();
            mossOn(g, q, 0, 1, 48, 4, 8);
            [
              [-22, 3],
              [-15, 6],
              [18, 5],
              [25, 2],
            ].forEach(([x, y], i) => blossom(g, x, y, 3, i % 2 ? "#fff4e4" : "#efb7c8"));
          },
          FIN.stone
        ),
        glow: [0, -108, 74, "#ffe7a8", 0.5],
        light: [90, 190, "#ffe6b0", 0.75],
      };
    },
  },
  sign: {
    n: 1,
    r: 5,
    sh: 13,
    make() {
      const B = PAL.bark,
        q = seeded(810);
      return {
        base: Art.bake(
          84,
          86,
          42,
          78,
          (g) => {
            g.fillStyle = lin(g, -4, 0, 4, 0, B[4], B[1]);
            g.beginPath();
            g.moveTo(-4, 3);
            g.lineTo(-2.8, -70);
            g.lineTo(2.8, -72);
            g.lineTo(4.4, 3);
            g.fill();
            ink(g, 0.9, 0.6);
            const plank = (y, s, a, w) => {
              g.save();
              g.translate(0, y);
              g.rotate(a);
              g.fillStyle = lin(g, 0, -7, 0, 7, "#edd0a0", "#cda271", "#a97c52");
              g.beginPath();
              g.moveTo(-s * 12, -7);
              g.lineTo(s * w, -7);
              g.lineTo(s * (w + 9), 0);
              g.lineTo(s * w, 7);
              g.lineTo(-s * 12, 7);
              g.closePath();
              g.fill();
              ink(g, 1, 0.65);
              g.strokeStyle = rgba(INK, 0.55);
              g.lineWidth = 1.3;
              g.beginPath();
              for (let i = 0; i < 4; i++) {
                g.moveTo(s * (-6 + i * 8), -1.6 + (i % 2) * 1.6);
                g.lineTo(s * (-1 + i * 8), -1 + (i % 2) * 1.6);
              }
              g.stroke();
              g.fillStyle = "#8d7a6c";
              g.beginPath();
              g.arc(0, 0, 1.4, 0, TAU);
              g.fill();
              g.restore();
            };
            plank(-60, 1, -0.06, 24);
            plank(-43, -1, -0.05, 22);
            plank(-27, 1, 0.07, 18);
            ivy(g, q, [
              [-3, 0],
              [3, -12],
              [-2, -20],
            ]);
            mossOn(g, q, 0, 2, 16, 3, 4);
          },
          FIN.hub
        ),
      };
    },
  },
  fence: {
    n: 1,
    r: 0,
    sh: 0,
    make() {
      const B = PAL.bark,
        q = seeded(820);
      return {
        base: Art.bake(
          100,
          48,
          50,
          40,
          (g) => {
            [-13, -25].forEach((y) => {
              g.fillStyle = lin(g, 0, y - 3, 0, y + 3, B[4], B[2]);
              poly(g, [-44, y - 2.4, 44, y - 3.4, 44, y + 2.2, -44, y + 3]);
              g.fill();
              ink(g, 0.9, 0.55);
            });
            [-36, -12, 12, 36].forEach((x, i) => {
              g.fillStyle = lin(g, x - 4, 0, x + 4, 0, "#ecd2a6", B[3], B[2]);
              poly(g, [x - 4, 3, x - 3.6, -30 - (i % 2) * 2, x, -36 - (i % 2) * 2, x + 3.6, -30 - (i % 2) * 2, x + 4, 3]);
              g.fill();
              ink(g, 1, 0.6);
            });
            ivy(g, q, [
              [-40, 0],
              [-30, -16],
              [-16, -24],
              [-2, -20],
            ]);
            for (let i = 0; i < 7; i++) blossom(g, -38 + i * 12.6 + q() * 4, 0 + q() * 4, 2.6, ["#fff4e4", "#f0b2c2", "#f7da80"][i % 3]);
            mossOn(g, q, 0, 3, 80, 2, 6);
          },
          FIN.hub
        ),
      };
    },
  },
  planter: {
    n: 2,
    r: 9,
    sh: 20,
    make(v) {
      const q = seeded(830 + v);
      return {
        base: Art.bake(
          64,
          54,
          32,
          44,
          (g) => {
            g.fillStyle = lin(g, -17, 0, 18, 0, PAL.stone[4], PAL.stone[3], PAL.stone[1]);
            g.beginPath();
            g.moveTo(-14, 3);
            g.lineTo(-18, -14);
            g.lineTo(18, -14);
            g.lineTo(14, 3);
            g.closePath();
            g.fill();
            ink(g, 1, 0.55);
            g.fillStyle = PAL.stone[4];
            rr(g, -21, -18, 42, 6, 3);
            g.fill();
            ink(g, 0.9, 0.5);
            g.strokeStyle = "#c79b52";
            g.lineWidth = 1.4;
            g.beginPath();
            g.arc(0, -5, 4, 0, TAU);
            g.moveTo(-11, -5);
            g.lineTo(-6, -5);
            g.moveTo(6, -5);
            g.lineTo(11, -5);
            g.stroke();
            [
              [-11, -21, 9],
              [11, -21, 9],
              [0, -26, 11],
            ].forEach(([x, y, r]) => clump(g, q, x, y, r, PAL.leaf[v ? 0 : 1], { sq: 0.75 }));
            const c = v ? ["#fbe7ef", "#e59cb4", "#c9a4de"] : ["#fff3cc", "#f5b95a", "#e98059"];
            for (let i = 0; i < 13; i++)
              blossom(g, (q() - 0.5) * 38, -24 + (q() - 0.5) * 17, 2.6 + q() * 1.1, c[i % 3], v ? "#f7d977" : "#a9602c");
          },
          FIN.hub
        ),
      };
    },
  },
  /* Ivied stone gateway. The legs block you; the opening does not. */
  arch: {
    n: 2,
    r: 0,
    tall: 1,
    sh: 0,
    hw: 104,
    legs: [
      [-80, 16],
      [80, 16],
    ],
    make(v) {
      const q = seeded(840 + v),
        S = PAL.stone;
      return {
        base: Art.bake(
          240,
          250,
          120,
          232,
          (g) => {
            const leg = (s) => {
              g.fillStyle = lin(g, s * 80 - 20, 0, s * 80 + 20, 0, S[4], S[3], S[1]);
              g.fillRect(s * 80 - 17, -112, 34, 114);
              stoneWall(g, s * 80 - 17, -112, 34, 112, q);
              g.beginPath();
              g.rect(s * 80 - 17, -112, 34, 114);
              ink(g, 1.2, 0.6);
              g.fillStyle = S[3];
              rr(g, s * 80 - 22, -10, 44, 14, 2);
              g.fill();
              ink(g, 1, 0.55);
              g.fillStyle = S[4];
              rr(g, s * 80 - 22, -120, 44, 10, 3);
              g.fill();
              ink(g, 1, 0.55);
            };
            const N = 13,
              r0 = 63,
              r1 = 97;
            for (let i = 0; i < N; i++) {
              if (v && i > 7 && i < 11) continue;
              const a0 = Math.PI + (i / N) * Math.PI,
                a1 = a0 + Math.PI / N - 0.02,
                k = i === 6 ? 9 : 0;
              g.fillStyle = S[1 + Math.floor(q() * 3)];
              g.beginPath();
              g.arc(0, -118, r1 + k, a0, a1);
              g.arc(0, -118, r0 - k * 0.4, a1, a0, true);
              g.closePath();
              g.fill();
              ink(g, 1.1, 0.55);
              g.strokeStyle = rgba("#fffbe8", 0.6);
              g.lineWidth = 1.6;
              g.beginPath();
              g.arc(0, -118, r1 + k - 2, a0 + 0.03, a1 - 0.03);
              g.stroke();
            }
            leg(-1);
            leg(1);
            if (!v) {
              g.fillStyle = "#e6b85c";
              g.beginPath();
              g.arc(0, -198, 9, 0, TAU);
              g.fill();
              ink(g, 1, 0.6);
              g.strokeStyle = "#fff3c8";
              g.lineWidth = 1.6;
              g.beginPath();
              for (let i = 0; i < 8; i++) {
                const a = (i / 8) * TAU;
                g.moveTo(Math.cos(a) * 3, -198 + Math.sin(a) * 3);
                g.lineTo(Math.cos(a) * 7, -198 + Math.sin(a) * 7);
              }
              g.stroke();
            }
            ivy(g, q, [
              [-92, 0],
              [-88, -30],
              [-96, -64],
              [-86, -100],
              [-90, -132],
              [-72, -164],
            ]);
            ivy(g, q, [
              [92, -4],
              [96, -40],
              [88, -76],
              [95, -108],
            ]);
            mossOn(g, q, 0, -210, 60, 5, v ? 3 : 7);
            mossOn(g, q, -80, 1, 44, 4, 6);
            mossOn(g, q, 80, 1, 44, 4, 6);
            mossOn(g, q, -66, -190, 24, 10, 5);
            for (let i = 0; i < 12; i++) blossom(g, -90 + (q() - 0.5) * 20, -20 - q() * 130, 2.6, i % 2 ? "#fff1ea" : "#e7a9c2");
          },
          FIN.stone
        ),
      };
    },
  },
};
/* Scalloped terracotta tiles with a sunlit side. */
const drawRoof = (g, x0, x1, y, h, over, a, b) => {
  const l = lerp(x0, x1, 0.16),
    r = lerp(x0, x1, 0.84),
    q = seeded(Math.round(x1 * 7 + h));
  g.fillStyle = lin(g, x0, y - h, x1, y, mixHex(a, "#ffe2b0", 0.25), a, b);
  poly(g, [x0 - over, y, l, y - h, r, y - h, x1 + over, y]);
  g.fill();
  g.save();
  g.clip();
  const rows = Math.round(h / 9);
  for (let i = 0; i <= rows; i++) {
    const yy = y - h + (h * i) / rows;
    for (let x = x0 - over - 8 + (i % 2) * 6; x < x1 + over + 8; x += 12) {
      const t = q();
      g.fillStyle = rgba(t < 0.4 ? mixHex(a, "#fff0c8", 0.4) : t < 0.75 ? a : b, 0.5);
      g.beginPath();
      g.moveTo(x, yy - 4);
      g.lineTo(x, yy + 4);
      g.quadraticCurveTo(x + 6, yy + 11, x + 12, yy + 4);
      g.lineTo(x + 12, yy - 4);
      g.closePath();
      g.fill();
      g.strokeStyle = rgba(INK, 0.32);
      g.lineWidth = 1.1;
      g.beginPath();
      g.moveTo(x, yy + 4);
      g.quadraticCurveTo(x + 6, yy + 11, x + 12, yy + 4);
      g.stroke();
    }
  }
  g.fillStyle = rgba(SHADE, 0.22);
  poly(g, [lerp(l, r, 0.62), y - h, r, y - h, x1 + over, y, lerp(x0, x1, 0.74), y]);
  g.fill();
  g.restore();
  poly(g, [x0 - over, y, l, y - h, r, y - h, x1 + over, y]);
  ink(g, 1.2, 0.6);
  g.fillStyle = lin(g, 0, y - h - 4, 0, y - h + 4, "#ffdcae", a);
  rr(g, l - 4, y - h - 4, r - l + 8, 8, 4);
  g.fill();
  ink(g, 1, 0.6);
};
const stoneWall = (g, x, y, w, h, q, cols = ["#c9bea4", "#d9ceb3", "#e8dfc6", "#bfb29a", "#d2c2ac"]) => {
  g.fillStyle = "#a3967f";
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
        rr(g, a, y + r * rh, b - a, Math.min(rh - 1.5, h - r * rh), 2.6);
        g.fill();
        g.fillStyle = "rgba(255,252,232,.5)";
        g.fillRect(a + 1.5, y + r * rh + 0.6, b - a - 3, 1.4);
        g.fillStyle = rgba(SHADE, 0.16);
        g.fillRect(a + 1, y + r * rh + Math.min(rh - 1.5, h - r * rh) - 2, b - a - 2, 1.8);
      }
      cx += bw;
    }
  }
};
/* Pedestal and statue. The lady is this world's own: a hooded lamp-bearer with a ring of rays. */
const plinth = (g, q, w, h) => {
  const S = PAL.stone;
  g.fillStyle = lin(g, -w, 0, w, 0, S[4], S[3], S[1]);
  rr(g, -w, -8, w * 2, 12, 3);
  g.fill();
  ink(g, 1, 0.55);
  g.fillRect(-w * 0.76, -h + 2, w * 1.52, h - 8);
  g.beginPath();
  g.rect(-w * 0.76, -h + 2, w * 1.52, h - 8);
  ink(g, 1, 0.45);
  g.fillStyle = S[4];
  rr(g, -w * 0.9, -h - 1, w * 1.8, 6, 3);
  g.fill();
  ink(g, 1, 0.5);
  g.strokeStyle = "#c79b52";
  g.lineWidth = 1.5;
  g.beginPath();
  g.arc(0, -h * 0.5 + 0.5, h * 0.16, 0, TAU);
  g.moveTo(-w * 0.6, -h * 0.5);
  g.lineTo(-w * 0.3, -h * 0.5);
  g.moveTo(w * 0.3, -h * 0.5);
  g.lineTo(w * 0.6, -h * 0.5);
  g.stroke();
};
const lady = (g, q, big) => {
  const S = ["#b9ac96", "#d6cab2", "#ece2ca", "#fff8e4"],
    C = "#d8a94e";
  /* halo of rays behind the head */
  g.strokeStyle = C;
  g.lineWidth = 2.6;
  g.beginPath();
  g.arc(0, -84, 25, 0, TAU);
  g.stroke();
  g.strokeStyle = "#fff0bc";
  g.lineWidth = 1;
  g.stroke();
  for (let i = 0; i < 16; i++) {
    const a = (i / 16) * TAU,
      r = i % 2 ? 31 : 36;
    g.fillStyle = C;
    g.save();
    g.translate(0, -84);
    g.rotate(a);
    poly(g, [26, -2, r, 0, 26, 2]);
    g.fill();
    g.restore();
  }
  /* robe */
  g.fillStyle = lin(g, -26, 0, 28, 0, S[3], S[2], S[1], S[0]);
  g.beginPath();
  g.moveTo(-10, -66);
  g.quadraticCurveTo(-15, -40, -24, -4);
  g.quadraticCurveTo(-26, 2, -18, 2);
  g.quadraticCurveTo(0, 6, 19, 2);
  g.quadraticCurveTo(27, 2, 24, -4);
  g.quadraticCurveTo(15, -40, 10, -66);
  g.closePath();
  g.fill();
  ink(g, 1.1, 0.6);
  g.strokeStyle = rgba("#8a7a92", 0.6);
  g.lineWidth = 1.5;
  [
    [-6, -14],
    [-2, -5],
    [3, 5],
    [7, 15],
  ].forEach(([a, b]) => {
    g.beginPath();
    g.moveTo(a, -52);
    g.quadraticCurveTo(a * 1.3, -26, b, 1);
    g.stroke();
  });
  g.strokeStyle = C;
  g.lineWidth = 2;
  g.beginPath();
  g.moveTo(-10, -48);
  g.quadraticCurveTo(0, -43, 10, -48);
  g.stroke();
  g.beginPath();
  g.moveTo(-22, -5);
  g.quadraticCurveTo(0, 1, 22, -5);
  g.stroke();
  /* arms raised to the lamp */
  [-1, 1].forEach((s) => {
    g.fillStyle = s < 0 ? S[3] : S[1];
    g.beginPath();
    g.moveTo(s * 7, -66);
    g.quadraticCurveTo(s * 24, -74, s * 21, -98);
    g.lineTo(s * 13, -110);
    g.lineTo(s * 9, -107);
    g.lineTo(s * 14, -94);
    g.quadraticCurveTo(s * 13, -80, s * 5, -76);
    g.closePath();
    g.fill();
    ink(g, 1, 0.55);
    g.fillStyle = s < 0 ? S[3] : S[1];
    g.beginPath();
    g.moveTo(s * 16, -76);
    g.quadraticCurveTo(s * 27, -66, s * 24, -50);
    g.quadraticCurveTo(s * 17, -60, s * 9, -62);
    g.closePath();
    g.fill();
    ink(g, 0.9, 0.45);
  });
  /* hair, hood and face */
  g.fillStyle = S[1];
  g.beginPath();
  g.moveTo(-12, -86);
  g.quadraticCurveTo(-15, -66, -9, -58);
  g.quadraticCurveTo(0, -64, 9, -58);
  g.quadraticCurveTo(15, -66, 12, -86);
  g.closePath();
  g.fill();
  ink(g, 0.9, 0.4);
  g.fillStyle = S[3];
  g.beginPath();
  g.ellipse(0, -82, 8.6, 10, 0, 0, TAU);
  g.fill();
  g.fillStyle = lin(g, -12, -98, 12, -78, S[3], S[1]);
  g.beginPath();
  g.moveTo(-13, -80);
  g.quadraticCurveTo(-14, -99, 0, -99);
  g.quadraticCurveTo(14, -99, 13, -80);
  g.quadraticCurveTo(9, -92, 0, -92);
  g.quadraticCurveTo(-9, -92, -13, -80);
  g.fill();
  ink(g, 0.9, 0.5);
  g.strokeStyle = rgba(INK, 0.6);
  g.lineWidth = 1.1;
  [-3.6, 3.6].forEach((x) => {
    g.beginPath();
    g.arc(x, -82.4, 2, 0.25, Math.PI - 0.25);
    g.stroke();
  });
  g.beginPath();
  g.arc(0, -78, 1.8, 0.3, Math.PI - 0.3);
  g.stroke();
  g.fillStyle = C;
  g.beginPath();
  g.arc(0, -94, 1.9, 0, TAU);
  g.fill();
  /* lamp */
  g.fillStyle = lin(g, -15, 0, 15, 0, "#ffe09a", "#d19a42", "#94662c");
  g.beginPath();
  g.moveTo(-16, -116);
  g.quadraticCurveTo(-11, -104, 0, -104);
  g.quadraticCurveTo(11, -104, 16, -116);
  g.closePath();
  g.fill();
  ink(g, 1, 0.6);
  if (!big) {
    g.fillStyle = "#fff6c8";
    g.beginPath();
    g.moveTo(0, -138);
    g.quadraticCurveTo(12, -122, 6, -115);
    g.lineTo(-6, -115);
    g.quadraticCurveTo(-12, -122, 0, -138);
    g.fill();
    g.strokeStyle = "#ffb950";
    g.lineWidth = 1.6;
    g.stroke();
  }
};
const timber = (g, B, bars, w = 7) => {
  for (const [x0, y0, x1, y1] of bars) {
    g.strokeStyle = rgba(INK, 0.6);
    g.lineWidth = w + 1.8;
    g.beginPath();
    g.moveTo(x0, y0);
    g.lineTo(x1, y1);
    g.stroke();
  }
  for (const [x0, y0, x1, y1] of bars) {
    g.strokeStyle = B;
    g.lineWidth = w;
    g.beginPath();
    g.moveTo(x0, y0);
    g.lineTo(x1, y1);
    g.stroke();
  }
};
const windowBox = (g, q, x, y, w, h, cols) => {
  g.fillStyle = lin(g, 0, y, 0, y + h, "#fff3c0", "#ffcf7c");
  g.beginPath();
  g.moveTo(x, y + h);
  g.lineTo(x, y + h * 0.3);
  g.quadraticCurveTo(x + w / 2, y - h * 0.16, x + w, y + h * 0.3);
  g.lineTo(x + w, y + h);
  g.closePath();
  g.fill();
  g.strokeStyle = "#7a5438";
  g.lineWidth = 3;
  g.stroke();
  g.lineWidth = 1.5;
  g.beginPath();
  g.moveTo(x + w / 2, y + h * 0.08);
  g.lineTo(x + w / 2, y + h);
  g.moveTo(x, y + h * 0.58);
  g.lineTo(x + w, y + h * 0.58);
  g.stroke();
  g.fillStyle = "#a9774c";
  rr(g, x - 4, y + h - 1, w + 8, 7, 2);
  g.fill();
  ink(g, 0.9, 0.6);
  for (let i = 0; i < 9; i++) {
    g.fillStyle = PAL.leaf[1][1 + (i % 4)];
    g.beginPath();
    g.arc(x - 3 + (i * (w + 6)) / 8, y + h - 2 - (i % 2) * 2, 3, 0, TAU);
    g.fill();
  }
  for (let i = 0; i < 7; i++) blossom(g, x - 2 + (i * (w + 4)) / 6, y + h - 4 - (i % 2) * 2.4, 2.6, cols[i % cols.length]);
};
const door = (g, x, y, w, h) => {
  g.fillStyle = lin(g, x, 0, x + w, 0, "#b07a4a", "#8a5c38");
  g.beginPath();
  g.moveTo(x, y);
  g.lineTo(x, y - h * 0.72);
  g.quadraticCurveTo(x + w / 2, y - h * 1.12, x + w, y - h * 0.72);
  g.lineTo(x + w, y);
  g.closePath();
  g.fill();
  g.strokeStyle = rgba(INK, 0.4);
  g.lineWidth = 1.1;
  for (let i = 1; i < 5; i++) {
    g.beginPath();
    g.moveTo(x + (w * i) / 5, y);
    g.lineTo(x + (w * i) / 5, y - h * 0.86);
    g.stroke();
  }
  g.beginPath();
  g.moveTo(x, y);
  g.lineTo(x, y - h * 0.72);
  g.quadraticCurveTo(x + w / 2, y - h * 1.12, x + w, y - h * 0.72);
  g.lineTo(x + w, y);
  g.strokeStyle = "#e4d8bc";
  g.lineWidth = 4;
  g.stroke();
  ink(g, 1, 0.4);
  g.strokeStyle = "#5c4a44";
  g.lineWidth = 2.2;
  [0.24, 0.58].forEach((k) => {
    g.beginPath();
    g.moveTo(x + 2, y - h * k);
    g.lineTo(x + w * 0.62, y - h * k);
    g.stroke();
  });
  g.fillStyle = "#e6b85c";
  g.beginPath();
  g.arc(x + w * 0.8, y - h * 0.42, 2.4, 0, TAU);
  g.fill();
};
const T_A = "#d9795a",
  T_B = "#a94f3c",
  PLASTER = ["#fdf3d8", "#f0e0bd", "#d8c4a0"];
const BUILD = {
  forge: {
    w: 236,
    h: 206,
    ax: 118,
    ay: 182,
    r: 74,
    glow: [-28, -34, 96, "#ffb45e", 0.5],
    light: [36, 260, "#ffc07a", 0.85],
    draw(g) {
      const q = seeded(900);
      g.fillStyle = "#cbbfa4";
      stoneWall(g, 44, -180, 28, 66, q);
      g.beginPath();
      g.rect(44, -180, 28, 66);
      ink(g, 1.1, 0.55);
      g.fillStyle = T_A;
      rr(g, 40, -186, 36, 8, 3);
      g.fill();
      ink(g, 1, 0.6);
      stoneWall(g, -84, -96, 168, 98, q);
      g.beginPath();
      g.rect(-84, -96, 168, 98);
      ink(g, 1.2, 0.55);
      g.fillStyle = "#4a2c22";
      g.beginPath();
      g.moveTo(-62, 2);
      g.lineTo(-62, -44);
      g.quadraticCurveTo(-28, -84, 8, -44);
      g.lineTo(8, 2);
      g.fill();
      const lg = g.createRadialGradient(-28, -22, 2, -28, -22, 42);
      lg.addColorStop(0, "#fff6c4");
      lg.addColorStop(0.35, "#ffc05c");
      lg.addColorStop(0.75, "#e2733a");
      lg.addColorStop(1, "rgba(150,60,36,0)");
      g.fillStyle = lg;
      g.fillRect(-62, -64, 70, 66);
      flame(g, -36, -6, 11);
      flame(g, -20, -4, 13);
      const N = 9;
      for (let i = 0; i < N; i++) {
        const a0 = Math.PI * 1.08 + (i / N) * Math.PI * 0.84,
          a1 = a0 + (Math.PI * 0.84) / N - 0.03;
        g.fillStyle = i === 4 ? "#e6b85c" : i % 2 ? "#e9dfc6" : "#d2c6ac";
        g.beginPath();
        g.arc(-27, -34, 45 + (i === 4 ? 4 : 0), a0, a1);
        g.arc(-27, -34, 34, a1, a0, true);
        g.closePath();
        g.fill();
        ink(g, 1, 0.55);
      }
      door(g, 28, 2, 38, 62);
      drawRoof(g, -84, 84, -90, 58, 17, T_A, T_B);
      g.fillStyle = "#7a5438";
      rr(g, -102, -92, 204, 6, 3);
      g.fill();
      ink(g, 1, 0.6);
      g.strokeStyle = "#4a3a38";
      g.lineWidth = 2.4;
      g.beginPath();
      g.moveTo(-86, -80);
      g.lineTo(-106, -80);
      g.moveTo(-104, -80);
      g.lineTo(-104, -70);
      g.moveTo(-90, -80);
      g.quadraticCurveTo(-98, -78, -98, -70);
      g.stroke();
      g.fillStyle = "#b9834f";
      rr(g, -117, -70, 30, 24, 4);
      g.fill();
      ink(g, 1.1, 0.6);
      g.fillStyle = "#fff3d6";
      g.fillRect(-109, -64, 14, 5.6);
      g.fillRect(-104, -60, 4, 11);
      ivy(g, q, [
        [84, 0],
        [78, -26],
        [84, -52],
        [76, -78],
      ]);
      mossOn(g, q, 0, 2, 170, 3, 12);
    },
  },
  anvil: {
    w: 54,
    h: 44,
    ax: 27,
    ay: 34,
    r: 12,
    draw(g) {
      g.fillStyle = lin(g, -12, 0, 12, 0, PAL.bark[4], PAL.bark[1]);
      rr(g, -12, -11, 24, 15, 3);
      g.fill();
      ink(g, 1, 0.6);
      g.strokeStyle = "#8d7a6c";
      g.lineWidth = 2;
      g.beginPath();
      g.moveTo(-12, -4);
      g.lineTo(12, -4);
      g.stroke();
      g.fillStyle = lin(g, 0, -27, 0, -8, "#f2ecdf", "#b9b2ad", "#7f7880");
      g.beginPath();
      g.moveTo(-22, -26);
      g.lineTo(15, -26);
      g.lineTo(15, -20);
      g.quadraticCurveTo(5, -19, 6, -11);
      g.lineTo(-7, -11);
      g.quadraticCurveTo(-6, -19, -13, -20);
      g.quadraticCurveTo(-20, -21, -22, -26);
      g.fill();
      ink(g, 1, 0.6);
      g.fillStyle = "#ffc164";
      rr(g, -6, -29, 16, 3.4, 1.4);
      g.fill();
    },
  },
  shop: {
    w: 216,
    h: 176,
    ax: 108,
    ay: 154,
    r: 62,
    glow: [50, -66, 58, "#ffe0a0", 0.4],
    light: [54, 210, "#ffe0aa", 0.75],
    draw(g) {
      const q = seeded(910),
        B = PAL.bark;
      g.fillStyle = PLASTER[2];
      g.fillRect(-70, -100, 140, 100);
      g.fillStyle = "#6a4b38";
      g.fillRect(-66, -66, 132, 40);
      g.fillStyle = B[3];
      g.fillRect(-66, -47, 132, 3);
      [
        ["#d9583c", -54],
        ["#6f9fb4", -38],
        ["#9bb35e", -22],
        ["#efb95a", -4],
        ["#a98ac6", 14],
        ["#e59cb4", 32],
        ["#d9795a", 50],
      ].forEach(([c, x], i) => {
        const y = i % 2 ? -32 : -52;
        g.fillStyle = c;
        g.beginPath();
        g.arc(x, y, 5.4, 0, TAU);
        g.fill();
        ink(g, 0.8, 0.5);
        g.fillRect(x - 2, y - 11, 4, 7);
        g.fillStyle = "#e8c79a";
        g.fillRect(x - 2.6, y - 13, 5.2, 3);
        g.fillStyle = "rgba(255,255,255,.7)";
        g.beginPath();
        g.arc(x - 2, y - 2, 1.6, 0, TAU);
        g.fill();
      });
      g.fillStyle = lin(g, 0, -17, 0, 3, B[4], B[3], B[2]);
      g.fillRect(-74, -18, 148, 21);
      g.beginPath();
      g.rect(-74, -18, 148, 21);
      ink(g, 1.1, 0.6);
      g.strokeStyle = rgba(INK, 0.4);
      g.lineWidth = 1.2;
      for (let i = 0; i < 12; i++) {
        g.beginPath();
        g.moveTo(-66 + i * 12, -16);
        g.lineTo(-66 + i * 12, 2);
        g.stroke();
      }
      g.fillStyle = "#f3dcb0";
      rr(g, -82, -27, 164, 10, 3);
      g.fill();
      ink(g, 1.1, 0.6);
      [
        [-56, "#e8714c"],
        [-46, "#f3b04e"],
        [-36, "#e8714c"],
      ].forEach(([x, c]) => {
        g.fillStyle = c;
        g.beginPath();
        g.arc(x, -30, 4.6, 0, TAU);
        g.fill();
        ink(g, 0.8, 0.5);
      });
      timber(
        g,
        B[2],
        [
          [-76, -112, -76, 2],
          [76, -112, 76, 2],
        ],
        6
      );
      const n = 9;
      for (let i = 0; i < n; i++) {
        const x0 = lerp(-74, 74, i / n),
          x1 = lerp(-74, 74, (i + 1) / n),
          y0 = lerp(-96, 96, i / n),
          y1 = lerp(-96, 96, (i + 1) / n),
          c = i % 2 ? "#fdf1d6" : "#d2654a";
        g.fillStyle = lin(g, 0, -132, 0, -76, mixHex(c, "#fff6dc", 0.35), c, mixHex(c, SHADE, 0.25));
        g.beginPath();
        g.moveTo(x0, -132);
        g.lineTo(x1, -132);
        g.lineTo(y1, -84);
        g.quadraticCurveTo((y0 + y1) / 2, -68, y0, -84);
        g.closePath();
        g.fill();
        ink(g, 1, 0.5);
      }
      g.fillStyle = "#e6b85c";
      rr(g, -78, -137, 156, 7, 3);
      g.fill();
      ink(g, 1, 0.6);
      g.strokeStyle = "#4a3a38";
      g.lineWidth = 1.4;
      g.beginPath();
      g.moveTo(50, -80);
      g.lineTo(50, -74);
      g.stroke();
      g.fillStyle = "#ffe6a0";
      rr(g, 44, -74, 12, 15, 4);
      g.fill();
      ink(g, 1.2, 0.7);
      mossOn(g, q, 0, 3, 150, 2, 9);
    },
  },
  board: {
    w: 136,
    h: 138,
    ax: 68,
    ay: 122,
    r: 24,
    glow: [0, -92, 40, "#ffe7a8", 0.18],
    light: [60, 140, "#ffe2ac", 0.5],
    draw(g) {
      const q = seeded(920),
        B = PAL.bark;
      timber(
        g,
        B[2],
        [
          [-42, -94, -42, 3],
          [42, -94, 42, 3],
        ],
        7
      );
      g.fillStyle = "#c99a68";
      g.fillRect(-42, -82, 84, 58);
      g.strokeStyle = rgba(INK, 0.35);
      g.lineWidth = 1.2;
      for (let i = 1; i < 5; i++) {
        g.beginPath();
        g.moveTo(-42, -82 + i * 11.6);
        g.lineTo(42, -82 + i * 11.6);
        g.stroke();
      }
      g.beginPath();
      g.rect(-42, -82, 84, 58);
      ink(g, 1.4, 0.65);
      [
        [-34, -76, 20, 24, -0.05],
        [-9, -78, 18, 20, 0.04],
        [14, -75, 22, 26, -0.03],
        [-26, -50, 22, 17, 0.06],
        [2, -52, 26, 20, 0.02],
      ].forEach(([x, y, w, h, a], n) => {
        g.save();
        g.translate(x + w / 2, y + h / 2);
        g.rotate(a);
        g.fillStyle = n % 2 ? "#fff8e4" : "#f7e8c4";
        g.fillRect(-w / 2, -h / 2, w, h);
        g.beginPath();
        g.rect(-w / 2, -h / 2, w, h);
        ink(g, 0.8, 0.45);
        g.strokeStyle = "#a98f68";
        g.lineWidth = 1;
        for (let i = 0; i < 4; i++) {
          g.beginPath();
          g.moveTo(-w / 2 + 3, -h / 2 + 5 + i * 4);
          g.lineTo(w / 2 - 3 - q() * 6, -h / 2 + 5 + i * 4);
          g.stroke();
        }
        g.fillStyle = "#c84a3a";
        g.beginPath();
        g.arc(0, -h / 2 + 2, 2, 0, TAU);
        g.fill();
        g.restore();
      });
      drawRoof(g, -46, 46, -84, 26, 9, T_A, T_B);
      ivy(g, q, [
        [42, 0],
        [45, -20],
        [40, -40],
        [44, -62],
      ]);
      mossOn(g, q, 0, 3, 90, 2, 7);
      for (let i = 0; i < 6; i++) blossom(g, -44 + i * 17, 2 + q() * 3, 2.8, ["#fff4e4", "#f0b2c2", "#f7da80"][i % 3]);
    },
  },
  portal: {
    w: 270,
    h: 240,
    ax: 135,
    ay: 212,
    r: 0,
    draw(g) {
      const q = seeded(930),
        S = PAL.stone;
      [
        [98, 21, S[1], -1],
        [88, 18, S[2], -9],
        [76, 15, S[4], -17],
      ].forEach(([rx, ry, c, y]) => {
        g.fillStyle = mixHex(c, SHADE, 0.28);
        g.beginPath();
        g.ellipse(0, y + 6, rx, ry, 0, 0, TAU);
        g.fill();
        g.fillStyle = c;
        g.beginPath();
        g.ellipse(0, y, rx, ry, 0, 0, TAU);
        g.fill();
        ink(g, 1, 0.45);
      });
      const N = 21;
      for (let i = 0; i < N; i++) {
        const a = Math.PI * 0.71 + (i / (N - 1)) * Math.PI * 1.58,
          a1 = 0.115,
          key = i === 10;
        g.fillStyle = key ? "#e6b85c" : S[1 + Math.floor(q() * 3.4)];
        const P = (r, t) => [Math.cos(t) * 76 * r, -100 + Math.sin(t) * 88 * r];
        const p0 = P(key ? 1.24 : 1.17, a - a1),
          p1 = P(key ? 1.24 : 1.17, a + a1),
          p2 = P(0.86, a + a1),
          p3 = P(0.86, a - a1);
        poly(g, [...p0, ...p1, ...p2, ...p3]);
        g.fill();
        ink(g, 1.2, 0.6);
        if (i % 3 === 1 && !key) {
          const m = P(1.02, a);
          g.strokeStyle = "#c79b52";
          g.lineWidth = 2;
          g.beginPath();
          g.arc(m[0], m[1], 4, 0, TAU);
          g.stroke();
        }
      }
      ivy(g, q, [
        [-70, -20],
        [-86, -52],
        [-90, -84],
        [-88, -118],
        [-74, -150],
      ]);
      ivy(g, q, [
        [74, -16],
        [88, -44],
        [93, -76],
      ]);
      mossOn(g, q, -78, -10, 30, 12, 7);
      mossOn(g, q, 78, -8, 30, 12, 7);
      mossOn(g, q, 0, 14, 150, 5, 12);
      for (let i = 0; i < 16; i++) {
        const s = i % 2 ? 1 : -1;
        blossom(g, s * (70 + q() * 24), -8 - q() * (s < 0 ? 110 : 60), 3, ["#fff4ec", "#efb7c8", "#cfb0e6"][i % 3]);
      }
    },
  },
  shrine: {
    w: 200,
    h: 256,
    ax: 100,
    ay: 230,
    r: 44,
    glow: [0, -148, 170, "#ffdf94", 0.6],
    light: [140, 500, "#ffe2a8", 0.9],
    draw(g) {
      const q = seeded(940),
        S = PAL.stone;
      [
        [64, 18, S[1], 0],
        [52, 14, S[2], -9],
        [41, 11, S[4], -18],
      ].forEach(([rx, ry, c, y]) => {
        g.fillStyle = mixHex(c, SHADE, 0.3);
        g.beginPath();
        g.ellipse(0, y + 7, rx, ry, 0, 0, TAU);
        g.fill();
        g.fillStyle = c;
        g.beginPath();
        g.ellipse(0, y, rx, ry, 0, 0, TAU);
        g.fill();
        ink(g, 1, 0.45);
      });
      g.save();
      g.translate(0, -18);
      g.scale(1.02, 1.02);
      lady(g, q, 1);
      g.restore();
      mossOn(g, q, 0, 14, 100, 5, 12);
      [
        [-46, 6],
        [-34, 11],
        [-20, 14],
        [22, 14],
        [37, 10],
        [49, 5],
        [-54, 0],
        [55, 0],
      ].forEach(([x, y], i) => blossom(g, x, y, 3.6, ["#fff4ec", "#efb7c8", "#f7da80"][i % 3]));
    },
  },
  house: {
    w: 224,
    h: 220,
    ax: 112,
    ay: 192,
    r: 68,
    glow: [-30, -42, 42, "#ffe2a0", 0.35],
    light: [40, 140, "#ffdfa4", 0.55],
    draw(g) {
      const q = seeded(950),
        B = PAL.bark;
      stoneWall(g, 34, -184, 22, 50, q);
      g.beginPath();
      g.rect(34, -184, 22, 50);
      ink(g, 1, 0.55);
      g.fillStyle = T_A;
      rr(g, 30, -189, 30, 7, 3);
      g.fill();
      ink(g, 1, 0.6);
      g.fillStyle = lin(g, -76, 0, 76, 0, PLASTER[0], PLASTER[1], PLASTER[2]);
      g.fillRect(-76, -96, 152, 98);
      for (let i = 0; i < 26; i++) {
        g.fillStyle = rgba(q() < 0.5 ? "#fffbea" : "#cdb48c", 0.3);
        g.beginPath();
        g.ellipse((q() - 0.5) * 140, -90 + q() * 60, 7 + q() * 12, 2 + q() * 2, -0.2, 0, TAU);
        g.fill();
      }
      stoneWall(g, -76, -30, 152, 32, q);
      g.beginPath();
      g.rect(-76, -96, 152, 98);
      ink(g, 1.2, 0.55);
      timber(
        g,
        B[2],
        [
          [-73, -94, -73, 0],
          [73, -94, 73, 0],
          [0, -92, 0, -32],
          [-73, -34, 73, -34],
          [-73, -92, 73, -92],
          [-70, -38, -48, -88],
          [70, -38, 52, -88],
        ],
        6
      );
      windowBox(g, q, -48, -74, 30, 34, ["#fff4e4", "#ef9fb4", "#f7da80"]);
      door(g, 16, 2, 34, 64);
      drawRoof(g, -76, 76, -90, 78, 18, T_A, T_B);
      g.fillStyle = "#7a5438";
      rr(g, -95, -92, 190, 6, 3);
      g.fill();
      ink(g, 1, 0.6);
      /* dormer */ g.fillStyle = PLASTER[0];
      poly(g, [-36, -108, -36, -132, -18, -150, 0, -132, 0, -108]);
      g.fill();
      ink(g, 1.1, 0.55);
      g.fillStyle = "#ffe3a0";
      g.beginPath();
      g.arc(-18, -124, 7, 0, TAU);
      g.fill();
      g.strokeStyle = "#7a5438";
      g.lineWidth = 2.2;
      g.stroke();
      g.lineWidth = 1.2;
      g.beginPath();
      g.moveTo(-18, -131);
      g.lineTo(-18, -117);
      g.moveTo(-25, -124);
      g.lineTo(-11, -124);
      g.stroke();
      g.fillStyle = T_A;
      poly(g, [-44, -130, -18, -157, 8, -130, 3, -126, -18, -147, -39, -126]);
      g.fill();
      ink(g, 1, 0.6);
      ivy(g, q, [
        [-76, 0],
        [-70, -28],
        [-77, -56],
        [-68, -86],
      ]);
      mossOn(g, q, 0, 2, 150, 3, 11);
      for (let i = 0; i < 9; i++) blossom(g, -72 + i * 9 + q() * 4, 1 + q() * 4, 2.8, ["#fff4e4", "#f0b2c2", "#f7da80"][i % 3]);
    },
  },
};
const Bld = (k) =>
  Art.get("bld" + k, () => {
    const b = BUILD[k];
    return { base: Art.bake(b.w, b.h, b.ax, b.ay, b.draw, FIN.hub), glow: b.glow, light: b.light };
  });
const propArt = (t, v) => Art.get("prop" + t + v, () => PROP[t].make(v));
/* Cheap silhouette for cast shadows: quarter resolution, so its edge is soft. */
const silhouette = (key, parts) =>
  Art.get("sil" + key, () => {
    const w = 250,
      h = 270,
      s = 0.4,
      c = mkCanvas(w * s, h * s),
      g = c.getContext("2d");
    g.setTransform(s, 0, 0, s, (w / 2) * s, (h - 12) * s);
    for (const [spr, x, y] of parts) g.drawImage(spr.c, x - spr.ax, y - spr.ay, spr.w, spr.h);
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.globalCompositeOperation = "source-in";
    g.fillStyle = "#4a3868";
    g.fillRect(0, 0, c.width, c.height);
    return { c, w, h, ax: w / 2, ay: h - 12 };
  });
/* ============================ 6b. FIGURES ================================== */
/* ---- Heroes and townsfolk: one chibi rig, about three heads tall, that turns in eight directions ----
   `yaw` is how far the figure is turned from the camera: 0 faces you, 90 is side-on, 180 shows the back.
   The sprite is mirrored for the other side, so five drawn views cover all eight directions. */
const LOOKS = {
  bladeweaver: [
    {
      cloth: "#c94f42",
      cloth2: "#8c2f38",
      under: "#fbf0d6",
      metal: "#eef0ee",
      metal2: "#98a0b2",
      trim: "#ecbb5a",
      glow: "#a9dcf2",
      skin: "#fbd9bd",
      hair: ["#7a4630", "#b8743f", "#e6ac62"],
      eye: "#4f86a8",
    },
    {
      cloth: "#4f78a6",
      cloth2: "#33507c",
      under: "#fff6e0",
      metal: "#f3e3b6",
      metal2: "#b8935a",
      trim: "#f6d987",
      glow: "#ffe08a",
      skin: "#d9a27c",
      hair: ["#3a2c2a", "#5e443a", "#8d6a52"],
      eye: "#7a5a34",
    },
    {
      cloth: "#6f9360",
      cloth2: "#46683f",
      under: "#f8efd4",
      metal: "#dfe6e0",
      metal2: "#8c9a94",
      trim: "#e2c878",
      glow: "#c8f0b0",
      skin: "#fde0c8",
      hair: ["#b5813e", "#e6b75c", "#fbe39a"],
      eye: "#5f9a5a",
    },
    {
      cloth: "#8a6bab",
      cloth2: "#594280",
      under: "#f4e9f4",
      metal: "#d9d0e4",
      metal2: "#8a7ca6",
      trim: "#e9c98a",
      glow: "#e3c2f6",
      skin: "#b9805f",
      hair: ["#8f8a9c", "#c9c4d4", "#f4f1f8"],
      eye: "#9a6ab8",
    },
  ],
  pyromancer: [
    {
      cloth: "#d8643c",
      cloth2: "#97382e",
      under: "#fff1d2",
      metal: "#f0c468",
      metal2: "#b57a34",
      trim: "#ffd98a",
      glow: "#ffb45a",
      skin: "#fcdcc0",
      hair: ["#b8452a", "#ee8044", "#ffc070"],
      eye: "#c4683a",
    },
    {
      cloth: "#6473b0",
      cloth2: "#3f4a80",
      under: "#f4f2ff",
      metal: "#dcdcf2",
      metal2: "#8c8cc0",
      trim: "#cdd6ff",
      glow: "#a9c4ff",
      skin: "#e2ae88",
      hair: ["#46588f", "#7390cc", "#b5cdf5"],
      eye: "#5470c0",
    },
    {
      cloth: "#f2e6c8",
      cloth2: "#c0a678",
      under: "#fffaf0",
      metal: "#ecc26a",
      metal2: "#a87a3a",
      trim: "#f4cf80",
      glow: "#ffe7a0",
      skin: "#fbdcc4",
      hair: ["#cdb27a", "#f2dfa6", "#fffbe0"],
      eye: "#b08a3c",
    },
    {
      cloth: "#5f9a8a",
      cloth2: "#36685f",
      under: "#eef8ea",
      metal: "#cfe6c4",
      metal2: "#7fa884",
      trim: "#d3f0b8",
      glow: "#a8ecc4",
      skin: "#a8745a",
      hair: ["#34403e", "#56706a", "#8fb0a2"],
      eye: "#4c9a7c",
    },
  ],
  shadowstalker: [
    {
      cloth: "#7f66ae",
      cloth2: "#4d3c78",
      under: "#efe6f4",
      metal: "#cdbfe0",
      metal2: "#6b5c90",
      trim: "#e6c987",
      glow: "#d3b4fa",
      skin: "#f8d4ba",
      hair: ["#54486e", "#8a7cae", "#cdc2e4"],
      eye: "#9a63d0",
    },
    {
      cloth: "#6f8f58",
      cloth2: "#44603a",
      under: "#f3efcf",
      metal: "#d3cfa0",
      metal2: "#807c50",
      trim: "#dfe09a",
      glow: "#d3f09a",
      skin: "#cf9a74",
      hair: ["#5a3f2a", "#8d6440", "#c69a66"],
      eye: "#6f9a3c",
    },
    {
      cloth: "#b5566a",
      cloth2: "#763446",
      under: "#fbe9e2",
      metal: "#e2c6c4",
      metal2: "#94686e",
      trim: "#f0c69a",
      glow: "#ffb8c4",
      skin: "#fbdac4",
      hair: ["#3c2c34", "#644852", "#9a7680"],
      eye: "#c24a64",
    },
    {
      cloth: "#5d84a4",
      cloth2: "#385672",
      under: "#eef4f4",
      metal: "#d2dfe8",
      metal2: "#7c93a8",
      trim: "#e2d6a0",
      glow: "#b4e0f8",
      skin: "#fce2cc",
      hair: ["#c98a5a", "#efc08a", "#ffe8c0"],
      eye: "#4a8cb8",
    },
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
const limbInk = (g, pts, w, col) => {
  limb(g, pts, w + 1.7, INK);
  limb(g, pts, w, col);
};
function drawBlade(g, x, y, a, len, w, L, curve = 0.18) {
  g.save();
  g.translate(x, y);
  g.rotate(a);
  g.beginPath();
  g.moveTo(3, -w * 0.5);
  g.quadraticCurveTo(len * 0.6, -w * (0.7 + curve * 4), len, -len * curve);
  g.quadraticCurveTo(len * 0.62, w * 0.6, 3, w * 0.55);
  g.closePath();
  g.fillStyle = lin(g, 0, -w, 0, w, "#fffef4", "#dfe4e8", "#a3a9ba");
  g.fill();
  ink(g, 1, 0.85);
  g.strokeStyle = L.glow;
  g.lineWidth = 1.1;
  g.beginPath();
  g.moveTo(6, 0);
  g.quadraticCurveTo(len * 0.6, -w * curve * 2.4, len * 0.88, -len * curve * 0.84);
  g.stroke();
  g.fillStyle = "#7a4a34";
  rr(g, -6, -1.5, 8, 3, 1.4);
  g.fill();
  ink(g, 0.8, 0.8);
  g.fillStyle = L.trim;
  g.beginPath();
  g.moveTo(1, -w * 1.25);
  g.quadraticCurveTo(4.6, 0, 1, w * 1.25);
  g.quadraticCurveTo(-0.6, 0, 1, -w * 1.25);
  g.fill();
  ink(g, 0.8, 0.8);
  g.beginPath();
  g.arc(-6.4, 0, 1.6, 0, TAU);
  g.fillStyle = L.trim;
  g.fill();
  ink(g, 0.7, 0.8);
  g.restore();
}
/* Direction of travel or aim, as one of five views (0 front .. 4 back). `prev` adds a little stickiness. */
const viewOf = (a, prev) => {
  if (!(a - a === 0)) return prev === undefined ? 1 : prev;
  const y = Math.atan2(Math.abs(Math.cos(a)), Math.sin(a)) / (Math.PI / 4);
  return prev !== undefined && Math.abs(y - prev) < 0.62 ? prev : clamp(Math.round(y), 0, 4);
};

function drawHumanoid(g, o) {
  const L = o.look,
    cls = o.cls,
    mv = o.mv || 0,
    ph = o.ph || 0,
    t = o.t || 0,
    atk = o.atk === undefined ? -1 : o.atk,
    cast = o.cast || 0,
    v = o.view === undefined ? (o.back ? 3 : 1) : o.view,
    yaw = (v * Math.PI) / 4,
    S = Math.sin(yaw),
    C = Math.cos(yaw),
    aS = Math.abs(S),
    aC = Math.abs(C),
    front = v < 2,
    back = v > 2;
  const gear = L.gear || { bladeweaver: "helm", pyromancer: "hat", shadowstalker: "hood" }[cls],
    robe = cls === "pyromancer" || L.robe,
    HR = L.hair || ["#5a3f2a", "#8d6440", "#c69a66"];
  /* walk bounce, idle breath */
  const breath = Math.sin(t * 2.3),
    bob = -Math.abs(Math.sin(ph)) * 3 * mv + breath * 0.45 * (1 - mv),
    sq = 1 + (Math.abs(Math.sin(ph)) - 0.5) * 0.045 * mv + breath * 0.012 * (1 - mv),
    sh = -26 + bob,
    hip = -13.5 + bob * 0.7,
    hx = S * 1.6 + S * mv * 1.4,
    hy = -39.5 + bob * 1.1 + breath * 0.3 * (1 - mv);
  const F = (fill, w = 1, a = 0.82) => {
    g.fillStyle = fill;
    g.fill();
    ink(g, w, a);
  };
  g.save();
  g.scale(1 / Math.sqrt(sq), sq);
  g.rotate(mv * 0.05 * S);

  const cape = () => {
    let p = o.cape ? o.cape.map((q) => [q[0] * 0.9, q[1] * 0.665]) : null;
    if (!p) {
      p = [];
      for (let i = 0; i < 6; i++)
        p.push([
          -2 * S - i * (0.5 + mv * 2.4) * (0.25 + 0.75 * aS) + Math.sin(t * 3.2 + ph * 0.5 - i * 0.8) * i * 0.5,
          sh - 1 + i * (4.7 - mv * 0.7),
        ]);
    }
    const n = p.length,
      k0 = 0.62 + aC * 0.62,
      cw = (i) => (5.4 + i * (robe ? 1.1 : 1.35)) * k0,
      nx = (i) => {
        const a = p[Math.max(0, i - 1)],
          b = p[Math.min(n - 1, i + 1)],
          dx = b[0] - a[0],
          dy = b[1] - a[1],
          l = hyp(dx, dy) || 1;
        return [dy / l, -dx / l];
      },
      at = (i, u) => {
        const k = nx(i);
        return [p[i][0] + k[0] * cw(i) * u, p[i][1] + k[1] * cw(i) * u];
      };
    g.beginPath();
    for (let i = 0; i < n; i++) g[i ? "lineTo" : "moveTo"](...at(i, 1));
    const w3 = 4;
    for (let i = 0; i < w3; i++) {
      const u0 = 1 - (i / w3) * 2,
        u1 = 1 - ((i + 1) / w3) * 2,
        m = at(n - 1, (u0 + u1) / 2),
        e = at(n - 1, u1);
      g.quadraticCurveTo(m[0], m[1] + 3.4 + (cls === "shadowstalker" ? 3 : 0), e[0], e[1]);
    }
    for (let i = n - 1; i >= 0; i--) g.lineTo(...at(i, -1));
    g.closePath();
    F(lin(g, -8, sh, 8, sh + 26, mixHex(L.cloth, "#fff0c8", 0.22), L.cloth, L.cloth2), 1.1);
    g.strokeStyle = rgba(L.cloth2, 0.65);
    g.lineWidth = 1.2;
    for (const u of [-0.45, 0.05, 0.5]) {
      g.beginPath();
      for (let i = 1; i < n; i++) g[i > 1 ? "lineTo" : "moveTo"](...at(i, u));
      g.stroke();
    }
    g.strokeStyle = L.trim;
    g.lineWidth = 1.3;
    g.beginPath();
    for (let i = 0; i < w3; i++) {
      const u0 = 0.94 - (i / w3) * 1.88,
        u1 = 0.94 - ((i + 1) / w3) * 1.88,
        a = at(n - 1, u0),
        m = at(n - 1, (u0 + u1) / 2),
        e = at(n - 1, u1);
      if (!i) g.moveTo(a[0], a[1] - 1.8);
      g.quadraticCurveTo(m[0], m[1] + 1.6 + (cls === "shadowstalker" ? 3 : 0), e[0], e[1] - 1.8);
    }
    g.stroke();
    if (back) {
      const e = at(3, 0);
      g.strokeStyle = L.trim;
      g.lineWidth = 1.1;
      g.beginPath();
      g.arc(e[0], e[1] - 1, 2.6, 0, TAU);
      for (let i = 0; i < 8; i++) {
        const a = (i / 8) * TAU;
        g.moveTo(e[0] + Math.cos(a) * 3.4, e[1] - 1 + Math.sin(a) * 3.4);
        g.lineTo(e[0] + Math.cos(a) * 5, e[1] - 1 + Math.sin(a) * 5);
      }
      g.stroke();
    }
  };
  const legs = () => {
    const near = [
      [1, S],
      [-1, -S],
    ].sort((a, b) => a[1] - b[1]);
    for (const [s] of near) {
      const p = ph + (s > 0 ? 0 : Math.PI),
        swing = Math.sin(p) * mv,
        lift = Math.max(0, Math.cos(p)) * 4 * mv,
        bx = -s * 3.7 * C + s * S * 0.6,
        fx = bx + swing * 6.6 * S,
        fy = swing * 2.4 * C + s * S * 0.8 - lift,
        c = cls === "bladeweaver" ? L.metal2 : L.cloth2;
      if (!robe)
        limbInk(
          g,
          [bx * 0.92, hip + 1, (bx + fx) / 2 + 1.2 * S * mv, (hip + fy) / 2, fx, fy - 4],
          4.8,
          cls === "bladeweaver" ? L.under : mixHex(L.cloth2, "#fff2d8", 0.25)
        );
      /* boot */
      const dx = S * 3.2;
      g.beginPath();
      g.moveTo(fx - 3.3, fy - 6.4);
      g.lineTo(fx + 3.1, fy - 6.4);
      g.quadraticCurveTo(fx + 3.6 + dx, fy - 4, fx + 3.8 + dx, fy - 1.2);
      g.quadraticCurveTo(fx + 3.8 + dx * 0.9, fy + 1.2, fx + dx * 0.4, fy + 1.2);
      g.lineTo(fx - 3.2, fy + 1.1);
      g.quadraticCurveTo(fx - 4.4, fy - 2, fx - 3.3, fy - 6.4);
      g.closePath();
      F(lin(g, fx - 4, 0, fx + 5, 0, mixHex(c, "#fff0d0", 0.35), c), 1);
      g.strokeStyle = L.trim;
      g.lineWidth = 1.3;
      g.beginPath();
      g.moveTo(fx - 3.1, fy - 5.6);
      g.lineTo(fx + 3, fy - 5.6);
      g.stroke();
    }
  };
  const torso = () => {
    const w = 7.4 + aC * 1.5,
      sw = Math.sin(ph) * 2 * mv,
      hem = robe ? -1.6 : -7.6 + bob * 0.4,
      hw = robe ? 10.4 + aC * 1.8 + mv : 8.6 + aC * 1.7,
      mid = 5.4 * S,
      shift = -S * mv * 2.4;
    /* skirt of the tunic or robe */
    g.beginPath();
    g.moveTo(-w * 0.72, hip - 3);
    g.quadraticCurveTo(-hw * 0.86, hip + 3, -hw + shift + sw * 0.4, hem);
    g.quadraticCurveTo(-hw * 0.45 + shift, hem + 3.4, shift * 0.6 + sw * 0.5, hem + 1.6);
    g.quadraticCurveTo(hw * 0.5 + shift, hem + 3.4, hw + shift * 0.5 + sw * 0.4, hem - 0.2);
    g.quadraticCurveTo(hw * 0.86, hip + 3, w * 0.72, hip - 3);
    g.closePath();
    F(lin(g, -hw, hip, hw, hem, mixHex(L.cloth, "#fff0c8", 0.3), L.cloth, L.cloth2), 1.05);
    g.strokeStyle = rgba(L.cloth2, 0.7);
    g.lineWidth = 1.1;
    for (const u of [-0.55, -0.1, 0.4]) {
      g.beginPath();
      g.moveTo(u * w * 0.7, hip);
      g.lineTo(u * hw + shift * 0.6 + sw * 0.4, hem + 1);
      g.stroke();
    }
    g.strokeStyle = L.trim;
    g.lineWidth = 1.7;
    g.beginPath();
    g.moveTo(-hw + shift + sw * 0.4 + 0.9, hem - 1.8);
    g.quadraticCurveTo(-hw * 0.45 + shift, hem + 1.5, shift * 0.6 + sw * 0.5, hem - 0.4);
    g.quadraticCurveTo(hw * 0.5 + shift, hem + 1.5, hw + shift * 0.5 + sw * 0.4 - 0.9, hem - 2);
    g.stroke();
    if (!back) {
      const x0 = mid * 0.7;
      g.beginPath();
      g.moveTo(x0 - 2.9 * aC - 1.2, hip - 2);
      g.lineTo(x0 + 2.9 * aC + 1.2, hip - 2);
      g.lineTo(x0 + 3.5 * aC + 1.3 + sw * 0.6 + shift * 0.6, hem - 0.6);
      g.lineTo(x0 + sw * 0.6 + shift * 0.6, hem + (robe ? 0.6 : 2.6));
      g.lineTo(x0 - 3.5 * aC - 1.3 + sw * 0.6 + shift * 0.6, hem - 0.6);
      g.closePath();
      F(L.under, 0.9, 0.7);
      g.strokeStyle = L.trim;
      g.lineWidth = 1;
      g.beginPath();
      g.arc(x0 + sw * 0.4 + shift * 0.4, (hip + hem) / 2 + 0.8, 1.6, 0, TAU);
      g.stroke();
    }
    /* bodice */
    g.beginPath();
    g.moveTo(-w, sh + 1.6);
    g.quadraticCurveTo(-w * 0.6, sh - 2.2, 0, sh - 2.4);
    g.quadraticCurveTo(w * 0.6, sh - 2.2, w, sh + 1.6);
    g.quadraticCurveTo(w * 0.94, sh + 7, w * 0.76, hip - 0.6);
    g.quadraticCurveTo(0, hip + 1.4, -w * 0.76, hip - 0.6);
    g.quadraticCurveTo(-w * 0.94, sh + 7, -w, sh + 1.6);
    g.closePath();
    const m = cls === "bladeweaver" && !L.gear;
    F(
      m
        ? lin(g, -w, sh, w, hip, "#ffffff", L.metal, L.metal2)
        : lin(g, -w, sh, w, hip, mixHex(L.cloth, "#fff0c8", 0.35), L.cloth, L.cloth2),
      1.05
    );
    if (!back) {
      if (m) {
        g.strokeStyle = L.trim;
        g.lineWidth = 1.4;
        g.beginPath();
        g.moveTo(mid - 5.4 * aC - 1, sh + 0.4);
        g.quadraticCurveTo(mid, sh + 7.4, mid + 5.4 * aC + 1, sh + 0.4);
        g.stroke();
        g.beginPath();
        g.arc(mid, sh + 4.6, 1.9, 0, TAU);
        F(L.glow, 0.8, 0.7);
      } else {
        g.beginPath();
        g.moveTo(mid - 3.6 * aC - 0.8, sh - 1.8);
        g.lineTo(mid, sh + 5.6);
        g.lineTo(mid + 3.6 * aC + 0.8, sh - 1.8);
        g.closePath();
        F(L.under, 0.8, 0.6);
        g.strokeStyle = L.trim;
        g.lineWidth = 1.2;
        g.beginPath();
        g.moveTo(mid, sh + 5.6);
        g.lineTo(mid, hip - 2);
        g.stroke();
      }
      if (L.apron) {
        g.beginPath();
        g.moveTo(mid - 4.6, sh + 2.4);
        g.lineTo(mid + 4.6, sh + 2.4);
        g.lineTo(mid + 6, hem - 1);
        g.quadraticCurveTo(mid, hem + 2, mid - 6, hem - 1);
        g.closePath();
        F(L.apron, 0.9, 0.7);
        g.strokeStyle = rgba(INK, 0.35);
        g.lineWidth = 0.9;
        g.strokeRect(mid - 2.6, hip + 1, 5.2, 3.4);
      }
    }
    if (cls === "shadowstalker") {
      g.strokeStyle = INK;
      g.lineWidth = 3.2;
      const a = -w * 0.8,
        b = w * 0.68;
      g.beginPath();
      g.moveTo(back ? b : a, sh + 0.6);
      g.lineTo(back ? a : b, hip - 1.8);
      g.stroke();
      g.strokeStyle = "#a9754c";
      g.lineWidth = 1.9;
      g.stroke();
    }
    g.beginPath();
    rr(g, -w * 0.84, hip - 3.4, w * 1.68, 3.5, 1.4);
    F("#94603f", 0.9);
    if (!back) {
      rr(g, mid * 0.9 - 2.1, hip - 3.9, 4.2, 4.5, 1.2);
      F(L.trim, 0.8);
    }
  };

  /* ---- head ---- */
  const hyaw = [0, 0.44, 1.02, 2.3, Math.PI][v],
    px = (deg, r = 12) => hx + Math.sin((deg * Math.PI) / 180 + hyaw) * r,
    vis = (deg) => Math.cos((deg * Math.PI) / 180 + hyaw);
  const lock = (x0, y0, x1, y1, w, b = 0) => {
    const mx = (x0 + x1) / 2 + b,
      my = (y0 + y1) / 2;
    g.beginPath();
    g.moveTo(x0 - w, y0);
    g.quadraticCurveTo(mx - w * 0.8, my, x1, y1);
    g.quadraticCurveTo(mx + w * 1.1, my, x0 + w, y0);
    g.closePath();
  };
  const hairFill = () => lin(g, hx - 10, hy - 12, hx + 9, hy + 9, HR[2], HR[1], HR[0]);
  const tress = () => {
    /* hair that hangs behind the shoulders */
    const w1 = Math.sin(t * 2 + 1) * 0.8 - mv * 2 * S,
      long = L.long === undefined ? (cls === "pyromancer" ? 13 : cls === "shadowstalker" ? 4 : 7) : L.long;
    if (long <= 0) return;
    const by = hy + 8 + long,
      bx = hx - S * 5.4;
    g.beginPath();
    g.moveTo(bx - 9 * (0.62 + aC * 0.38), hy - 2);
    g.quadraticCurveTo(bx - 11.4 * (0.6 + aC * 0.4), hy + 8, bx - 7.4 + w1, by - 1);
    g.lineTo(bx - 3.6 + w1, by - 3.6);
    g.lineTo(bx - 0.6 + w1, by + 1.4);
    g.lineTo(bx + 3.2 + w1, by - 3);
    g.lineTo(bx + 7 + w1, by - 0.6);
    g.quadraticCurveTo(bx + 11.2 * (0.6 + aC * 0.4), hy + 7, bx + 9 * (0.62 + aC * 0.38), hy - 2);
    g.closePath();
    F(lin(g, bx - 9, hy, bx + 9, by, HR[1], HR[0]), 1);
  };
  const head = () => {
    /* skull and face */
    g.beginPath();
    g.moveTo(hx - 11.2, hy - 1);
    g.bezierCurveTo(hx - 11.4, hy - 14.6, hx + 11.4, hy - 14.6, hx + 11.2, hy - 1);
    g.bezierCurveTo(hx + 11, hy + 6.8, hx + 4.6 + S * 2.6, hy + 10.4, hx + S * 3, hy + 10.6);
    g.bezierCurveTo(hx - 4.6 + S * 2.6, hy + 10.4, hx - 11, hy + 6.8, hx - 11.2, hy - 1);
    g.closePath();
    F(lin(g, hx - 9, hy - 6, hx + 9, hy + 9, mixHex(L.skin, "#fffaf0", 0.45), L.skin, mixHex(L.skin, "#c9785f", 0.28)), 1.1);
    if (v < 3) {
      /* ear on the near side */
      if (v === 2) {
        g.beginPath();
        g.ellipse(hx - 2.6, hy + 3.4, 2, 2.8, 0, 0, TAU);
        F(L.skin, 0.8, 0.55);
      }
      const blink = t % 4.1 < 0.13 && t > 1,
        eyes = [-25, 25].filter((d) => vis(d) > 0.12);
      g.save();
      for (const d of eyes) {
        const k = clamp(vis(d) * 1.12, 0.42, 1),
          x = px(d, 11.2),
          y = hy + 2.9;
        g.fillStyle = "rgba(238,120,104,.34)";
        g.beginPath();
        g.ellipse(x + Math.sign(d) * 1.6 * C, y + 4.4, 2.6 * k, 1.5, 0, 0, TAU);
        g.fill();
        if (blink || L.shut) {
          g.strokeStyle = INK;
          g.lineWidth = 1.2;
          g.beginPath();
          g.arc(x, y - 0.6, 2.5 * k, 0.3, Math.PI - 0.3);
          g.stroke();
          continue;
        }
        g.fillStyle = "#fffdf6";
        g.beginPath();
        g.ellipse(x, y, 2.9 * k, 3.9, 0, 0, TAU);
        g.fill();
        g.fillStyle = lin(
          g,
          0,
          y - 3.6,
          0,
          y + 3.6,
          mixHex(L.eye || "#6a5a48", INK, 0.62),
          L.eye || "#8a7458",
          mixHex(L.eye || "#8a7458", "#fff6d8", 0.5)
        );
        g.beginPath();
        g.ellipse(x + S * 0.4, y + 0.3, 2.25 * k, 3.5, 0, 0, TAU);
        g.fill();
        g.fillStyle = INK;
        g.beginPath();
        g.ellipse(x + S * 0.4, y + 0.2, 1.05 * k, 1.8, 0, 0, TAU);
        g.fill();
        g.fillStyle = "#fff";
        g.beginPath();
        g.ellipse(x - 0.8 * k + S * 0.3, y - 1.5, 1 * k, 1.3, 0, 0, TAU);
        g.fill();
        g.beginPath();
        g.arc(x + 0.9 * k, y + 1.9, 0.6, 0, TAU);
        g.fill();
        g.strokeStyle = INK;
        g.lineWidth = 1.5;
        g.beginPath();
        g.moveTo(x - 3 * k, y - 1.8);
        g.quadraticCurveTo(x, y - 5, x + 3 * k, y - 1.9);
        g.stroke();
        g.lineWidth = 0.9;
        g.strokeStyle = mixHex(HR[0], INK, 0.4);
        g.beginPath();
        g.moveTo(x - 2.4 * k, y - 6.2);
        g.quadraticCurveTo(x, y - 7.3 - (atk >= 0 ? -0.6 : 0), x + 2.4 * k, y - 6.2 + (atk >= 0 ? Math.sign(d) * -0.8 : 0));
        g.stroke();
      }
      const mx = px(0, 9.6);
      g.strokeStyle = mixHex(INK, "#b0503c", 0.45);
      g.lineWidth = 1;
      g.beginPath();
      if (atk >= 0 || cast > 0.4) {
        g.fillStyle = "#a8483c";
        g.ellipse(mx, hy + 7.6, 1.5 * Math.max(0.6, aC), 1.3, 0, 0, TAU);
        g.fill();
      } else g.arc(mx, hy + 6.4, 1.7 * Math.max(0.55, aC), 0.35, Math.PI - 0.35);
      g.stroke();
      g.restore();
      if (L.beard) {
        g.beginPath();
        g.moveTo(px(-62, 11.4), hy + 3.4);
        g.quadraticCurveTo(px(-30, 11), hy + 6, px(0, 9.6), hy + 5.2);
        g.quadraticCurveTo(px(30, 11), hy + 6, px(62, 11.4), hy + 3.4);
        g.quadraticCurveTo(px(50, 11), hy + 13, px(0, 8), hy + 16);
        g.quadraticCurveTo(px(-50, 11), hy + 13, px(-62, 11.4), hy + 3.4);
        g.closePath();
        F(hairFill(), 1);
      }
    }
    hairFront();
    headgear();
  };
  const hairFront = () => {
    /* cap of hair, open where the face is */
    g.beginPath();
    if (v < 3) {
      const L0 = px(-74, 12.6),
        R1 = px(74, 12.6),
        left = v === 2 ? hx - 12.4 : L0,
        right = v === 2 ? hx + 9.6 : R1;
      g.moveTo(left - 0.4, hy + 5.4);
      g.bezierCurveTo(hx - 14.6, hy - 17.4, hx + 14.6, hy - 17.4, right + 0.4, hy + (v === 0 ? 5.4 : 2));
      g.quadraticCurveTo(right - 1.6, hy - 1, right - 1.6, hy - 5);
      g.quadraticCurveTo(px(0, 9), hy - 9.4, v === 2 ? hx - 1.4 : left + 2.2, hy - 4.6);
      g.quadraticCurveTo(v === 2 ? hx - 2.6 : left + 2.4, hy + 2, v === 2 ? hx - 5 : left + 1.2, hy + 6.6);
      if (v === 2) g.quadraticCurveTo(hx - 10, hy + 9, hx - 12.8, hy + 5.4);
      g.closePath();
      F(hairFill(), 1.05);
    } else {
      g.moveTo(hx - 12, hy + 6);
      g.bezierCurveTo(hx - 15, hy - 18, hx + 15, hy - 18, hx + 12 - (v === 3 ? 1.6 : 0), hy + 5);
      g.quadraticCurveTo(hx + 6, hy + 12, hx, hy + 10);
      g.quadraticCurveTo(hx - 7, hy + 12.4, hx - 12, hy + 6);
      g.closePath();
      F(hairFill(), 1.05);
      g.strokeStyle = rgba(HR[0], 0.7);
      g.lineWidth = 1.1;
      for (const u of [-6, -1, 5]) {
        g.beginPath();
        g.moveTo(hx + u * 0.6, hy - 9);
        g.quadraticCurveTo(hx + u * 1.2, hy, hx + u, hy + 8.6);
        g.stroke();
      }
    }
    if (v < 3) {
      /* fringe */ const T0 =
        cls === "bladeweaver"
          ? [
              [-46, 3.8, 2.8],
              [-24, 1.6, 3],
              [-2, -0.6, 3.2],
              [20, 1.4, 3],
              [44, 3.4, 2.6],
            ]
          : cls === "pyromancer"
            ? [
                [-54, 6.6, 2.7],
                [-32, 0.6, 3],
                [-8, -1.8, 3.4],
                [18, -0.8, 3.2],
                [40, 1.2, 2.8],
                [58, 6.2, 2.4],
              ]
            : [
                [-50, 4.4, 2.6],
                [-26, 0.8, 3.4],
                [2, 1.4, 3.6],
                [30, 0.2, 3],
                [52, 4.4, 2.4],
              ];
      for (const [d, y1, w] of T0) {
        if (vis(d) < -0.05) continue;
        lock(
          px(d * 0.62, 10),
          hy - 8.6,
          px(d, 12.2) + Math.sin(t * 2 + d) * 0.3,
          hy + y1 - 1.6,
          w * (0.55 + 0.45 * Math.max(0, vis(d))),
          Math.sign(d) * 0.6
        );
        F(hairFill(), 0.85, 0.7);
      }
      g.strokeStyle = rgba("#fffbe8", 0.6);
      g.lineWidth = 1.7;
      g.beginPath();
      g.arc(hx - 0.6, hy - 0.6, 9.6, Math.PI * 1.22, Math.PI * 1.56);
      g.stroke();
    }
  };
  const headgear = () => {
    if (gear === "helm") {
      /* winged half-helm */
      const wing = (d) => {
        const x = px(d, 11.8),
          f = Math.sign(x - hx) || 1;
        for (let i = 2; i >= 0; i--) {
          g.beginPath();
          g.moveTo(x, hy - 2.6 - i * 1.2);
          g.quadraticCurveTo(x + f * (5 + i * 1.4), hy - 6 - i * 3.4, x + f * (6.2 + i * 1.8) - S * 2.2, hy - 11 - i * 4.2);
          g.quadraticCurveTo(x + f * 1.8, hy - 9.4 - i * 2, x - f * 1.2, hy - 5 - i * 1.4);
          g.closePath();
          F(i === 1 ? "#f2ead8" : "#fffdf4", 0.85, 0.75);
        }
      };
      for (const d of [-92, 92]) if (vis(d) < -0.2) wing(d);
      g.strokeStyle = INK;
      g.lineWidth = 5.4;
      const tail = () => {
        g.beginPath();
        g.moveTo(hx - S * 2, hy - 13.4);
        g.quadraticCurveTo(
          hx - S * 9 - 1.4 * aC,
          hy - 20 + Math.sin(t * 4),
          hx - S * 15 - 3 * C - mv * 3 * S,
          hy - 9 + Math.sin(t * 4 + 1) * 1.6
        );
        g.stroke();
      };
      tail();
      g.strokeStyle = L.cloth;
      g.lineWidth = 3.8;
      tail();
      g.strokeStyle = mixHex(L.cloth, "#ffe0b0", 0.45);
      g.lineWidth = 1.2;
      tail();
      g.beginPath();
      g.moveTo(hx - 12.2, hy - 3.4);
      g.bezierCurveTo(hx - 13.4, hy - 17.6, hx + 13.4, hy - 17.6, hx + 12.2, hy - 3.4);
      g.quadraticCurveTo(hx + S * 5, hy - (back ? 0.6 : 8.6), hx - 12.2, hy - 3.4);
      g.closePath();
      F(lin(g, hx - 10, hy - 14, hx + 10, hy - 3, "#ffffff", L.metal, L.metal2), 1.1);
      g.beginPath();
      g.moveTo(hx - 12.6, hy - 2.4);
      g.quadraticCurveTo(hx + S * 5, hy - (back ? -0.4 : 7.6), hx + 12.6, hy - 2.4);
      g.lineTo(hx + 12.4, hy - 5);
      g.quadraticCurveTo(hx + S * 5, hy - (back ? 2.4 : 10.6), hx - 12.4, hy - 5);
      g.closePath();
      F(L.trim, 0.9);
      g.strokeStyle = L.trim;
      g.lineWidth = 1.7;
      g.beginPath();
      g.moveTo(px(0, 5), hy - (back ? 2 : 9));
      g.quadraticCurveTo(px(0, 3), hy - 13, hx - S, hy - 14);
      g.stroke();
      if (!back) {
        g.beginPath();
        g.ellipse(px(0, 9.4), hy - 8.4, 1.9 * Math.max(0.55, aC), 2.2, 0, 0, TAU);
        F(L.glow, 0.9);
      }
      for (const d of [-92, 92]) if (vis(d) >= -0.2) wing(d);
    } else if (gear === "hat") {
      /* bent pointed hat */
      const sw = Math.sin(t * 1.7) * 1.2,
        tx = hx - S * 9 - 5 * C + sw - mv * 2 * S,
        ty = hy - 25;
      const brim = (y0) => {
        g.beginPath();
        g.ellipse(hx, y0, 18, 5.6, -0.05 * S, 0, TAU);
        g.closePath();
      };
      brim(hy - 5.2);
      F(lin(g, hx - 18, 0, hx + 18, 0, mixHex(L.cloth, "#fff0c8", 0.3), L.cloth, L.cloth2), 1.1);
      g.strokeStyle = L.trim;
      g.lineWidth = 1.2;
      g.beginPath();
      g.ellipse(hx, hy - 5.4, 16, 4.4, -0.05 * S, back ? Math.PI : 0, back ? TAU : Math.PI);
      g.stroke();
      g.beginPath();
      g.moveTo(hx - 10.8, hy - 6.4);
      g.quadraticCurveTo(hx - 7.6, hy - 16, hx - 4.6 - S * 2, hy - 21);
      g.quadraticCurveTo(tx + 2, ty - 1, tx - 3, ty + 4);
      g.quadraticCurveTo(tx + 2, ty + 2.4, hx + 2.4, hy - 17);
      g.quadraticCurveTo(hx + 8, hy - 13, hx + 10.8, hy - 6.4);
      g.quadraticCurveTo(hx, hy - 2.4, hx - 10.8, hy - 6.4);
      g.closePath();
      F(lin(g, hx - 9, hy - 20, hx + 9, hy - 6, mixHex(L.cloth, "#fff0c8", 0.36), L.cloth, L.cloth2), 1.1);
      g.beginPath();
      g.moveTo(hx - 10.9, hy - 6.2);
      g.quadraticCurveTo(hx, hy - 2.2, hx + 10.9, hy - 6.2);
      g.lineTo(hx + 9.6, hy - 9.6);
      g.quadraticCurveTo(hx, hy - 6, hx - 9.6, hy - 9.6);
      g.closePath();
      F(L.under, 0.9);
      g.beginPath();
      g.arc(tx - 3, ty + 5, 1.9, 0, TAU);
      F(L.trim, 0.9);
      if (!back) {
        const x = px(0, 8.8);
        g.beginPath();
        g.moveTo(x, hy - 13);
        g.quadraticCurveTo(x + 4 * Math.max(0.5, aC), hy - 8, x + 1.8, hy - 5);
        g.lineTo(x - 1.8, hy - 5);
        g.quadraticCurveTo(x - 4 * Math.max(0.5, aC), hy - 8, x, hy - 13);
        g.closePath();
        F(lin(g, 0, hy - 13, 0, hy - 5, "#fff6c4", L.glow), 0.9);
      }
      g.save();
      g.translate(px(78, 11), hy - 8);
      if (vis(78) > -0.3) {
        g.rotate(0.5 + S * 0.3);
        g.beginPath();
        g.moveTo(0, 0);
        g.quadraticCurveTo(6, -7, 3, -15);
        g.quadraticCurveTo(-3, -8, 0, 0);
        g.closePath();
        F(L.under, 0.9);
      }
      g.restore();
    } else if (gear === "hood") {
      const sw = Math.sin(t * 2) * 0.8;
      g.beginPath();
      if (back) {
        g.moveTo(hx - 13, hy + 8);
        g.bezierCurveTo(hx - 16.4, hy - 13, hx - 6, hy - 17.4, hx - S * 5 + 1, hy - 20 + sw);
        g.bezierCurveTo(hx + 7, hy - 17, hx + 16, hy - 12, hx + 12.8, hy + 8);
        g.quadraticCurveTo(hx, hy + 14, hx - 13, hy + 8);
        g.closePath();
        F(lin(g, hx - 10, hy - 14, hx + 10, hy + 8, mixHex(L.cloth, "#fff0d8", 0.3), L.cloth, L.cloth2), 1.1);
        g.strokeStyle = rgba(L.cloth2, 0.8);
        g.lineWidth = 1.2;
        g.beginPath();
        g.moveTo(hx - S * 5 + 1, hy - 18);
        g.quadraticCurveTo(hx + 1, hy - 4, hx, hy + 9);
        g.stroke();
      } else {
        const l = v === 2 ? hx - 14 : px(-88, 13.6),
          r = v === 2 ? hx + 8.2 : px(88, 13.6);
        g.moveTo(l, hy + 9.6);
        g.bezierCurveTo(l - 2.4, hy - 13, hx - 9 - S * 3, hy - 17, hx - S * 9 - 1.4 * C, hy - 20.4 + sw);
        g.bezierCurveTo(hx + 5, hy - 18.4, r + 2.6, hy - 13, r, hy + (v === 0 ? 9.6 : v === 1 ? 7 : -1));
        g.quadraticCurveTo(r - 2.6, hy + 2, r - 2.4 - (v === 2 ? 0.6 : 0), hy - 3);
        g.quadraticCurveTo(px(0, 7), hy - 13.4, v === 2 ? hx - 3.6 : l + 3.4, hy - 3.6);
        g.quadraticCurveTo(v === 2 ? hx - 4.6 : l + 2.4, hy + 4, v === 2 ? hx - 1.4 : l + 5.4, hy + 10.6);
        g.quadraticCurveTo(l + 2, hy + 12.4, l, hy + 9.6);
        g.closePath();
        F(lin(g, hx - 10, hy - 14, hx + 11, hy + 8, mixHex(L.cloth, "#fff0d8", 0.34), L.cloth, L.cloth2), 1.1);
        g.strokeStyle = L.trim;
        g.lineWidth = 1.6;
        g.beginPath();
        g.moveTo(r - 0.8, hy + (v === 0 ? 7 : v === 1 ? 5 : -2));
        g.quadraticCurveTo(r - 1.2, hy - 1, r - 1.6 - (v === 2 ? 0.6 : 0), hy - 4);
        g.quadraticCurveTo(px(0, 7), hy - 14.4, v === 2 ? hx - 4.6 : l + 2.4, hy - 4.4);
        g.quadraticCurveTo(v === 2 ? hx - 5.8 : l + 1.2, hy + 4, v === 2 ? hx - 3 : l + 4, hy + 10);
        g.stroke();
      }
      /* scarf and feather */
      g.beginPath();
      g.moveTo(hx - 11, hy + 8);
      g.quadraticCurveTo(hx + S * 3, hy + (back ? 13 : 5.6), hx + 11, hy + 8 - (v === 2 ? 1 : 0));
      g.quadraticCurveTo(hx + 10, hy + 14.6, hx + S * 2, hy + 15.2);
      g.quadraticCurveTo(hx - 10, hy + 14.6, hx - 11, hy + 8);
      g.closePath();
      F(lin(g, hx - 10, 0, hx + 10, 0, mixHex(L.under, "#ffffff", 0.3), L.under, mixHex(L.under, L.cloth, 0.4)), 1);
      g.strokeStyle = rgba(L.cloth, 0.55);
      g.lineWidth = 1.2;
      g.beginPath();
      g.moveTo(hx - 9, hy + 11);
      g.quadraticCurveTo(hx + S * 2, hy + (back ? 14.4 : 9.4), hx + 9.4, hy + 11);
      g.stroke();
      const fx = px(-70, 12);
      if (vis(-70) > -0.4) {
        g.save();
        g.translate(fx, hy - 6);
        g.rotate(-0.5 - S * 0.5);
        g.beginPath();
        g.moveTo(0, 0);
        g.quadraticCurveTo(-5.6, -7, -1.4, -16);
        g.quadraticCurveTo(4, -8, 0, 0);
        g.closePath();
        F(L.trim, 0.9);
        g.strokeStyle = rgba(INK, 0.4);
        g.lineWidth = 0.8;
        g.beginPath();
        g.moveTo(0, 0);
        g.lineTo(-1.2, -13);
        g.stroke();
        g.beginPath();
        g.arc(0, 0.4, 2, 0, TAU);
        F(L.glow, 0.8);
        g.restore();
      }
    } else if (gear === "bandana") {
      g.beginPath();
      g.moveTo(hx - 12.4, hy - 1.4);
      g.bezierCurveTo(hx - 13.6, hy - 17, hx + 13.6, hy - 17, hx + 12.4, hy - 1.4);
      g.quadraticCurveTo(hx + S * 4, hy - 7.6, hx - 12.4, hy - 1.4);
      g.closePath();
      F(lin(g, hx - 9, hy - 12, hx + 9, hy - 2, mixHex(L.cloth, "#fff0c8", 0.3), L.cloth, L.cloth2), 1.1);
      g.fillStyle = L.under;
      for (const [a, b] of [
        [-6, -8],
        [1, -11.4],
        [7, -7.4],
        [-1, -6.6],
      ]) {
        g.beginPath();
        g.arc(hx + a, hy + b, 1.1, 0, TAU);
        g.fill();
      }
      g.beginPath();
      g.moveTo(px(-95, 12), hy - 3);
      g.lineTo(px(-95, 12) - 5, hy - 0.6);
      g.lineTo(px(-95, 12) - 3, hy + 4);
      g.closePath();
      F(L.cloth, 0.9);
    } else if (gear === "beret") {
      g.beginPath();
      g.ellipse(hx - 2.4, hy - 10, 14.6, 6.8, -0.18, 0, TAU);
      g.closePath();
      F(lin(g, hx - 12, hy - 16, hx + 10, hy - 5, mixHex(L.cloth, "#fff0c8", 0.35), L.cloth, L.cloth2), 1.1);
      g.beginPath();
      g.moveTo(hx - 11.8, hy - 4.4);
      g.quadraticCurveTo(hx + S * 4, hy - 9, hx + 11.8, hy - 4.8);
      g.lineTo(hx + 11, hy - 7.6);
      g.quadraticCurveTo(hx + S * 4, hy - 11.6, hx - 11.6, hy - 7.2);
      g.closePath();
      F(L.trim, 0.9);
      g.save();
      g.translate(hx - 9, hy - 9);
      g.rotate(-0.7);
      g.beginPath();
      g.moveTo(0, 0);
      g.quadraticCurveTo(-5, -9, 1, -19);
      g.quadraticCurveTo(6, -9, 0, 0);
      g.closePath();
      F("#fff6e4", 0.9);
      g.restore();
    } else if (gear === "crown") {
      for (let d = -80; d <= 80; d += 23) {
        if (vis(d) < 0.02) continue;
        const x = px(d, 11.6),
          y = hy - 8.4 + Math.cos((d * Math.PI) / 180) * -1.6;
        g.fillStyle = "#8fa656";
        g.beginPath();
        g.ellipse(x - 2, y + 1, 2.6, 1.4, 0.5, 0, TAU);
        g.ellipse(x + 2, y + 1, 2.6, 1.4, -0.5, 0, TAU);
        g.fill();
        blossom(g, x, y, 2.9, d % 2 ? "#fff6ee" : "#f3b6c4");
      }
    }
  };

  /* ---- arms and weapons. Angles are in the sprite's own right-facing space. ---- */
  const aim = o.aim || 0,
    e = atk >= 0 ? easeOut(clamp(atk * 1.5, 0, 1)) : 0,
    side = o.swing || 1,
    H = Math.PI / 2;
  const arm = (main) => {
    const f = main ? 1 : -1,
      sx = f * (-7.6 * C + S * 1),
      sy = sh + 2.4,
      sway = Math.sin(ph) * 0.55 * mv * aS * f;
    let a = H + f * 0.3 * C + sway,
      wa;
    if (cls === "bladeweaver") {
      wa = H + f * (C * 0.75 - aS * 0.95) + sway * 0.5;
      if (mv > 0.1) {
        const run = lerp(H, 2.75, aS);
        a = lerp(a, H + (run - H) * 0.6, mv * 0.8);
        wa = lerp(wa, main || aS > 0.5 ? run : wa, mv * 0.7);
      }
      const active = atk >= 0 && (main ? side > 0 : side < 0 || o.both);
      if (o.both && atk >= 0) {
        a = aim + lerp(-2.2, 1.2, e);
        wa = a + 0.1;
      } else if (active) {
        a = aim + lerp(-2.1, 1.25, e) * f;
        wa = a + lerp(-0.5, 0.5, e) * f;
      }
      if (cast) {
        a = lerp(a, main ? -1.0 : -2.1, cast);
        wa = lerp(wa, main ? -1.3 : -1.9, cast);
      }
    } else if (cls === "pyromancer") {
      wa = -1.47 + mv * 0.12 * S;
      if (main) a = H - 0.75 * aS + (front && !S ? 0.7 : 0.1) + sway * 0.3;
      if (atk >= 0) {
        const k = Math.sin(clamp(atk, 0, 1) * Math.PI);
        if (main) {
          a = lerp(a, aim, k * 0.9);
          wa = lerp(wa, aim - 0.35, k * 0.75);
        } else a = lerp(a, aim, k);
      }
      if (cast) {
        a = lerp(a, main ? -0.9 : -2.2, cast);
        wa = lerp(wa, -1.57, cast);
      }
    } else if (cls === "shadowstalker") {
      wa = H + f * (C * 0.5 - aS * 1.1) + sway;
      if (mv > 0.1) {
        a = lerp(a, lerp(H, 2.55, aS), mv * 0.6);
        wa = lerp(wa, lerp(wa, 2.95, aS), mv * 0.8);
      }
      const act = atk >= 0 && (main ? side > 0 : side < 0);
      if (act || (atk >= 0 && o.both)) {
        a = aim + lerp(-1.5, 0.35, e) * f;
        wa = a;
      }
      if (cast) {
        a = lerp(a, main ? -0.4 : -2.7, cast);
        wa = a;
      }
    } else wa = main ? -1.2 : 0;
    const len = 9.6,
      qx = sx + Math.cos(a) * len,
      qy = sy + Math.sin(a) * len,
      ex = (sx + qx) / 2 - Math.sin(a) * 1.5,
      ey = (sy + qy) / 2 + Math.cos(a) * 1.5,
      sleeve = robe || !cls.startsWith("blade") ? L.cloth : L.under;
    if (cls === "pyromancer" && main) {
      g.save();
      g.translate(qx, qy);
      g.rotate(wa);
      limb(g, [-17, 0, 24, 0], 4.2, INK);
      limb(g, [-17, 0, 24, 0], 2.6, "#b07a4e");
      g.strokeStyle = "#e3b27c";
      g.lineWidth = 0.9;
      g.beginPath();
      g.moveTo(-15, -0.7);
      g.lineTo(22, -0.7);
      g.stroke();
      for (const [w, c] of [
        [4.4, INK],
        [2.6, L.metal],
      ]) {
        g.strokeStyle = c;
        g.lineWidth = w;
        g.beginPath();
        g.arc(30, 0, 7.6, 0.75, Math.PI * 2 - 0.75);
        g.stroke();
      }
      g.beginPath();
      rr(g, 19.6, -2.6, 4, 5.2, 1.2);
      F(L.trim, 0.8);
      const og = g.createRadialGradient(29, -1.4, 0.5, 30, 0, 5.2);
      og.addColorStop(0, "#fffef0");
      og.addColorStop(0.5, L.trim);
      og.addColorStop(1, L.glow);
      g.beginPath();
      g.arc(30, 0, 4.4, 0, TAU);
      F(og, 0.8, 0.6);
      g.restore();
      if (o.out) {
        o.out.ox = qx + Math.cos(wa) * 30;
        o.out.oy = qy + Math.sin(wa) * 30;
      }
    }
    if (cls === "bladeweaver") drawBlade(g, qx, qy, wa, 23, 3.5, L);
    else if (cls === "shadowstalker") drawBlade(g, qx, qy, wa, 14, 2.9, L, 0.1);
    if (o.out && cls !== "pyromancer" && main) {
      o.out.ox = qx;
      o.out.oy = qy;
    }
    if (L.prop === "hammer" && main) {
      g.save();
      g.translate(qx, qy);
      g.rotate(v === 0 ? -1.95 : -1.15);
      limb(g, [-4, 0, 13, 0], 3.8, INK);
      limb(g, [-4, 0, 13, 0], 2.2, "#b07a4e");
      rr(g, 11, -5.4, 7, 10.8, 1.6);
      F(lin(g, 0, -5, 0, 5, "#f0eee8", "#9a98a4"), 1);
      g.restore();
    }
    if (L.prop === "book" && !main) {
      g.save();
      g.translate(qx + 1, qy - 1);
      rr(g, -5, -4.4, 10, 7.6, 1.2);
      F("#b5566a", 1);
      g.fillStyle = L.trim;
      g.fillRect(-1.2, -2.6, 2.4, 3.6);
      g.restore();
    }
    if (robe || L.gear) {
      /* wide sleeve */ g.beginPath();
      const nx = -Math.sin(a),
        ny = Math.cos(a);
      g.moveTo(sx + nx * 3, sy + ny * 3);
      g.lineTo(qx + nx * 4.8 - Math.cos(a) * 1.4, qy + ny * 4.8 - Math.sin(a) * 1.4);
      g.quadraticCurveTo(qx + Math.cos(a), qy + Math.sin(a), qx - nx * 4.8 - Math.cos(a) * 1.4, qy - ny * 4.8 - Math.sin(a) * 1.4);
      g.lineTo(sx - nx * 3, sy - ny * 3);
      g.closePath();
      F(lin(g, sx - 5, sy, sx + 5, qy, mixHex(L.cloth, "#fff0c8", 0.25), L.cloth, L.cloth2), 1);
      g.strokeStyle = L.trim;
      g.lineWidth = 1.3;
      g.beginPath();
      g.moveTo(qx + nx * 4.4 - Math.cos(a) * 2.6, qy + ny * 4.4 - Math.sin(a) * 2.6);
      g.lineTo(qx - nx * 4.4 - Math.cos(a) * 2.6, qy - ny * 4.4 - Math.sin(a) * 2.6);
      g.stroke();
    } else {
      limbInk(g, [sx, sy, ex, ey, qx, qy], 4.4, sleeve);
      limb(g, [ex, ey, qx, qy], 4.4, cls === "bladeweaver" ? L.metal2 : "#a9754c");
    }
    g.beginPath();
    g.arc(qx, qy, 2.7, 0, TAU);
    F(cls === "bladeweaver" ? L.metal : cls === "shadowstalker" ? "#a9754c" : L.skin, 0.95);
    if (cls === "bladeweaver") {
      for (let i = 1; i >= 0; i--) {
        g.beginPath();
        g.ellipse(sx + f * -C * i * 0.8, sy - 0.8 + i * 2.8, 5.2 - i * 0.5, 4 - i * 0.2, f * -C * 0.3, 0, TAU);
        F(lin(g, sx - 5, sy - 4, sx + 5, sy + 4, "#ffffff", L.metal, L.metal2), 1);
      }
      g.strokeStyle = L.trim;
      g.lineWidth = 1.2;
      g.beginPath();
      g.ellipse(sx, sy - 0.8, 3.6, 2.6, 0, 0, TAU);
      g.stroke();
    } else if (cls === "shadowstalker") {
      g.beginPath();
      g.ellipse(sx, sy - 0.4, 4, 3.2, 0, 0, TAU);
      F(L.cloth, 1);
      g.strokeStyle = L.trim;
      g.lineWidth = 1;
      g.stroke();
    }
  };
  const pack = () => {
    if (!L.pack) return;
    const x = -S * 8 - 5 * C * 0.4;
    rr(g, x - 9, sh - 4, 18, 18, 5);
    F(lin(g, x - 9, 0, x + 9, 0, "#e2b27c", "#a9754c"), 1.1);
    rr(g, x - 9.6, sh - 9, 19.2, 7, 3.4);
    F("#f3e2bc", 1.1);
    g.strokeStyle = "#c94f42";
    g.lineWidth = 1.6;
    g.beginPath();
    g.moveTo(x - 4, sh - 9);
    g.lineTo(x - 4, sh - 2);
    g.moveTo(x + 4, sh - 9);
    g.lineTo(x + 4, sh - 2);
    g.stroke();
  };
  const busy = atk >= 0 || cast > 0.15,
    up = busy && Math.sin(aim) < -0.35;
  if (!back) {
    pack();
    if (!L.noCape) cape();
    tress();
    arm(false);
    legs();
    torso();
    if (!busy && v !== 0) arm(true);
    head();
    if (busy || v === 0) arm(true);
  } else {
    if (up) {
      arm(false);
      arm(true);
    } else arm(false);
    legs();
    torso();
    if (!up) arm(true);
    if (!L.noCape) cape();
    pack();
    tress();
    head();
  }
  g.restore();
}
/* Townsfolk: same rig, own clothes. */
const NPC_LOOK = {
  smith: {
    gear: "bandana",
    cloth: "#b5563c",
    cloth2: "#7c3530",
    under: "#fbeccb",
    metal: "#cfc6bc",
    metal2: "#8a7f7a",
    trim: "#e6b85c",
    glow: "#ffb45a",
    skin: "#e2a57c",
    hair: ["#6a3a26", "#a5603a", "#d8945c"],
    eye: "#7a5434",
    beard: 1,
    apron: "#a9754c",
    prop: "hammer",
    noCape: 1,
    long: 0,
  },
  merchant: {
    gear: "beret",
    cloth: "#5f8fa0",
    cloth2: "#3c6276",
    under: "#fff3d6",
    metal: "#ecc26a",
    metal2: "#a87a3a",
    trim: "#f4cf80",
    glow: "#ffe7a0",
    skin: "#fbd9bd",
    hair: ["#7a4630", "#c07a48", "#f0b87a"],
    eye: "#5a8a7a",
    pack: 1,
    noCape: 1,
    long: 9,
  },
  keeper: {
    gear: "crown",
    robe: 1,
    cloth: "#f0e6cc",
    cloth2: "#b9a27a",
    under: "#fffaf0",
    metal: "#ecc26a",
    metal2: "#a87a3a",
    trim: "#e6b85c",
    glow: "#ffe7a0",
    skin: "#c98f6e",
    hair: ["#b8b0bc", "#e4dee6", "#ffffff"],
    eye: "#8a6ab0",
    prop: "book",
    long: 17,
  },
};
/* Baked frame of a simulated player or villager: 8 walk frames, 4 attack frames, idle, by view. */
function humanFrame(cls, look, view, mode, i) {
  const v = view === true ? 3 : view === false || view === undefined ? 1 : view,
    key = `h${cls}${look}${v}${mode}${i}`;
  return Art.get(key, () => {
    const npc = typeof look !== "number",
      L = npc ? NPC_LOOK[look] : LOOKS[cls][look],
      c = npc ? "npc" : cls,
      out = {};
    const o = {
      cls: c,
      look: L,
      view: v,
      t: i * 0.7,
      mv: mode === "w" ? 1 : 0,
      ph: mode === "w" ? (i / 8) * TAU : 0,
      atk: mode === "a" ? (i + 0.6) / 4 : -1,
      aim: v > 2 ? -0.7 : 0,
      swing: 1,
      both: mode === "a" && c === "bladeweaver",
      out,
    };
    const s = Art.bake(
      110,
      100,
      55,
      84,
      (g) => drawHumanoid(g, o),
      { rim: SUN, rimA: 0.35, line: INK, lineW: 0.7, ao: 0.16, grain: 0.3 },
      Math.min(Art.scale, 2)
    );
    s.ox = out.ox;
    s.oy = out.oy;
    return s;
  });
}

/* ---- Folk-tale creatures. draw(g, ph, k): ph walk cycle 0..TAU, k attack wind-up 0..1 ---- */
const eyeBig = (g, x, y, rx, ry, col, look = 0.5, angry = 0) => {
  g.fillStyle = "#fffdf2";
  g.beginPath();
  g.ellipse(x, y, rx, ry, 0, 0, TAU);
  g.fill();
  ink(g, 0.9, 0.8);
  g.fillStyle = col;
  g.beginPath();
  g.ellipse(x + rx * 0.28 * look * 2, y + ry * 0.08, rx * 0.66, ry * 0.76, 0, 0, TAU);
  g.fill();
  g.fillStyle = INK;
  g.beginPath();
  g.ellipse(x + rx * 0.3 * look * 2, y + ry * 0.08, rx * 0.34, ry * 0.46, 0, 0, TAU);
  g.fill();
  g.fillStyle = "#fff";
  g.beginPath();
  g.arc(x + rx * 0.02, y - ry * 0.34, rx * 0.28, 0, TAU);
  g.fill();
  if (angry) {
    g.strokeStyle = INK;
    g.lineWidth = 1.7;
    g.beginPath();
    g.moveTo(x - rx * 1.15, y - ry * (0.9 + angry * 0.3));
    g.lineTo(x + rx * 1.1, y - ry * (0.9 - angry * 0.42));
    g.stroke();
  }
};
const blush = (g, x, y, r) => {
  g.fillStyle = "rgba(240,126,112,.42)";
  g.beginPath();
  g.ellipse(x, y, r, r * 0.62, 0, 0, TAU);
  g.fill();
};
const Fk = (g, fill, w = 1.1, a = 0.8) => {
  g.fillStyle = fill;
  g.fill();
  ink(g, w, a);
};
const EART = {
  wolf: {
    w: 124,
    h: 88,
    ax: 58,
    ay: 74,
    draw(g, ph, k) {
      const C = ["#66628a", "#86829f", "#aaa6c0", "#d2cede"],
        I = "#fff4de",
        cr = k * 5,
        hop = Math.abs(Math.sin(ph)) * 3,
        st = k > 0.7 ? 6 : 0;
      const leg = (x, p, far) => {
        const s = Math.sin(ph + p) * 8,
          l = Math.max(0, Math.cos(ph + p)) * 5;
        limbInk(
          g,
          [x, -17 + cr * 0.6 - hop, x + s * 0.4 + (x < 0 ? -2 : 1.4), -9 + cr * 0.4 - hop * 0.4, x + s, -l - 2.4],
          5.4,
          far ? C[0] : C[1]
        );
        g.beginPath();
        g.ellipse(x + s + 1.8, -l - 1.6, 4.4, 2.8, 0, 0, TAU);
        Fk(g, far ? C[1] : I, 1);
      };
      leg(-13, 2.6, 1);
      leg(13, 0.4, 1);
      g.save();
      g.translate(st, cr - hop);
      /* brush tail */ const tw = Math.sin(ph) * 4;
      g.beginPath();
      g.moveTo(-19, -20);
      g.bezierCurveTo(-30, -20, -42, -28 + tw, -50, -44 + tw);
      g.bezierCurveTo(-46, -46 + tw, -44, -44 + tw, -42, -46 + tw);
      g.bezierCurveTo(-40, -42 + tw, -37, -44 + tw, -34, -44 + tw);
      g.bezierCurveTo(-28, -38, -22, -34, -16, -28);
      g.closePath();
      Fk(g, lin(g, -48, -44, -18, -20, I, C[2], C[1]));
      /* body */ g.beginPath();
      g.moveTo(-23, -20);
      g.bezierCurveTo(-24, -33, -10, -34, 4, -33);
      g.bezierCurveTo(20, -34, 26, -26, 21, -16);
      g.bezierCurveTo(12, -8, -4, -9, -10, -12);
      g.bezierCurveTo(-18, -9, -22, -12, -23, -20);
      g.closePath();
      Fk(g, lin(g, 0, -34, 0, -9, C[3], C[2], C[1]));
      g.fillStyle = I;
      g.beginPath();
      g.moveTo(-8, -13);
      g.quadraticCurveTo(6, -9, 18, -15);
      g.quadraticCurveTo(6, -16, -8, -13);
      g.fill();
      /* ruff */ g.beginPath();
      const R0 = [
        [4, -36],
        [-1, -29],
        [4, -26],
        [1, -19],
        [8, -18],
        [9, -10],
        [15, -15],
        [21, -9],
        [23, -16],
        [30, -16],
      ];
      g.moveTo(12, -46);
      R0.forEach(([x, y]) => g.lineTo(x, y));
      g.lineTo(32, -34);
      g.closePath();
      Fk(g, lin(g, 4, -40, 28, -12, C[3], I));
      /* head */ g.save();
      g.translate(24, -37 + k * 3 + Math.sin(ph + 0.6) * 0.8);
      g.rotate(-0.04 + k * 0.12);
      for (const [x, a] of [
        [-7, -0.35],
        [5, 0.12],
      ]) {
        g.save();
        g.translate(x, -9);
        g.rotate(a - k * 0.3);
        g.beginPath();
        g.moveTo(-6, 3);
        g.quadraticCurveTo(-4, -9, 0, -15);
        g.quadraticCurveTo(5, -8, 6, 2);
        g.closePath();
        Fk(g, C[2]);
        g.fillStyle = "#f0b2b4";
        g.beginPath();
        g.moveTo(-2.6, 1);
        g.quadraticCurveTo(-2, -6, 0, -10);
        g.quadraticCurveTo(2.6, -5, 3, 1);
        g.fill();
        g.restore();
      }
      if (k > 0.05) {
        g.beginPath();
        g.moveTo(4, 4);
        g.lineTo(20, 4);
        g.lineTo(17, 8 + k * 7);
        g.lineTo(5, 8 + k * 4);
        g.closePath();
        Fk(g, "#a8483c");
        g.fillStyle = "#f4a29a";
        g.beginPath();
        g.ellipse(12, 7 + k * 4, 4, 2, 0.2, 0, TAU);
        g.fill();
      }
      g.beginPath();
      g.moveTo(-13, 1);
      g.bezierCurveTo(-14, -13, 6, -15, 11, -6);
      g.bezierCurveTo(17, -5, 22, -3, 22, 1);
      g.bezierCurveTo(22, 5, 14, 7, 6, 6.6);
      g.bezierCurveTo(0, 11, -12, 9, -13, 1);
      g.closePath();
      Fk(g, lin(g, -10, -12, 12, 8, C[3], C[2]));
      g.fillStyle = I;
      g.beginPath();
      g.moveTo(1, 5);
      g.bezierCurveTo(6, -3, 14, -5, 20, -1.6);
      g.bezierCurveTo(23, 3, 14, 6.4, 6, 6);
      g.closePath();
      g.fill();
      g.fillStyle = INK;
      g.beginPath();
      g.ellipse(21, -2, 2.8, 2.2, 0, 0, TAU);
      g.fill();
      g.fillStyle = "#fff";
      g.beginPath();
      g.arc(20.4, -2.8, 0.8, 0, TAU);
      g.fill();
      g.fillStyle = "#fffdf2";
      [9, 13, 17].forEach((x) => {
        poly(g, [x, 4.6, x + 2.6, 4.4, x + 1.4, 7.4]);
        g.fill();
      });
      eyeBig(g, 4, -3, 3.4, 4, "#e0a23c", 0.5, 0.9);
      g.restore();
      g.restore();
      leg(-18, 0, 0);
      leg(17, 3.5, 0);
    },
  },
  /* A bouncing bulb with a rosebud hat */
  thorn: {
    w: 92,
    h: 92,
    ax: 46,
    ay: 78,
    draw(g, ph, k) {
      const b = Math.sin(ph * 2),
        up = Math.max(0, b) * 7,
        sq = 1 + b * 0.1 - k * 0.12,
        G0 = PAL.leaf[1];
      g.save();
      g.translate(0, -up);
      g.scale(1 / Math.sqrt(sq), sq);
      /* leaf feet and hands */ for (const s of [-1, 1]) {
        g.save();
        g.translate(s * 9, -1);
        g.rotate(s * 0.25 + b * 0.1 * s);
        g.beginPath();
        g.ellipse(0, 0, 7.4, 3.6, 0, 0, TAU);
        Fk(g, G0[2]);
        g.restore();
        g.save();
        g.translate(s * 17, -15);
        g.rotate(s * (0.5 - b * 0.35) - s * k * 1.3);
        g.beginPath();
        g.moveTo(0, 0);
        g.quadraticCurveTo(s * 9, -9, s * 19, -3);
        g.quadraticCurveTo(s * 10, 5, 0, 0);
        g.closePath();
        Fk(g, G0[3]);
        g.strokeStyle = rgba(INK, 0.4);
        g.lineWidth = 0.9;
        g.beginPath();
        g.moveTo(0, 0);
        g.lineTo(s * 15, -3);
        g.stroke();
        g.restore();
      }
      /* body */ g.beginPath();
      g.moveTo(0, -36);
      g.bezierCurveTo(15, -36, 22, -20, 21, -9);
      g.bezierCurveTo(20, 1, 10, 2, 0, 2);
      g.bezierCurveTo(-10, 2, -20, 1, -21, -9);
      g.bezierCurveTo(-22, -20, -15, -36, 0, -36);
      g.closePath();
      Fk(g, lin(g, -12, -34, 12, 2, "#fffbe4", "#f0ecc0", "#c4cf8e"), 1.2);
      g.strokeStyle = rgba("#9aa860", 0.6);
      g.lineWidth = 1.4;
      for (const x of [-12, 12]) {
        g.beginPath();
        g.moveTo(x * 0.4, -34);
        g.quadraticCurveTo(x * 1.5, -18, x * 0.9, 0);
        g.stroke();
      }
      g.fillStyle = "rgba(255,255,255,.7)";
      g.beginPath();
      g.ellipse(-11, -22, 3, 6, 0.4, 0, TAU);
      g.fill();
      for (const [x, y] of [
        [-18, -5],
        [18, -5],
        [-19, -17],
        [19, -17],
      ]) {
        g.beginPath();
        g.moveTo(x - 2.4, y + 2);
        g.lineTo(x + Math.sign(x) * 5, y - 1);
        g.lineTo(x - 2, y - 3);
        g.closePath();
        Fk(g, "#e7a68c", 0.9);
      }
      eyeBig(g, -3, -14, 4, 5, "#6f8f3c", 0.4, k * 0.9);
      eyeBig(g, 10, -14, 3.7, 5, "#6f8f3c", 0.4, -k * 0.9);
      blush(g, -8, -7, 3.4);
      blush(g, 15, -7, 2.8);
      g.fillStyle = "#a8483c";
      g.beginPath();
      g.ellipse(4, -6.4, 2 + k * 2.4, 1.3 + k * 3, 0, 0, TAU);
      g.fill();
      ink(g, 0.9, 0.8);
      /* collar and bud */ g.save();
      g.translate(0, -34);
      for (let i = 0; i < 5; i++) {
        const a = -Math.PI / 2 + (i - 2) * 0.62;
        g.save();
        g.rotate(a + Math.PI / 2 + b * 0.05);
        g.beginPath();
        g.moveTo(-4, 2);
        g.quadraticCurveTo(-7, -8, 0, -17);
        g.quadraticCurveTo(7, -8, 4, 2);
        g.closePath();
        Fk(g, G0[1 + (i % 2)]);
        g.restore();
      }
      const op = 0.5 + k * 0.8;
      for (let i = 0; i < 7; i++) {
        const a = (i - 3) * 0.3 * op;
        g.save();
        g.translate(0, -4);
        g.rotate(a);
        g.beginPath();
        g.moveTo(-3.4, 2);
        g.bezierCurveTo(-8, -9, -4, -19, 0, -21);
        g.bezierCurveTo(4, -19, 8, -9, 3.4, 2);
        g.closePath();
        Fk(g, lin(g, 0, 0, 0, -21, "#d8738a", "#f4a9b6", "#ffe2dc"), 1);
        g.restore();
      }
      g.beginPath();
      g.arc(0, -8, 3.4 + k * 3.6, 0, TAU);
      Fk(g, "#ffe08a", 0.9);
      g.restore();
      g.restore();
    },
  },
  treant: {
    w: 204,
    h: 194,
    ax: 102,
    ay: 172,
    draw(g, ph, k) {
      const q = seeded(11),
        B = PAL.bark,
        up = k * 1.5,
        st = Math.sin(ph) * 5,
        bob = Math.abs(Math.sin(ph)) * 3;
      [-1, 1].forEach((s) => {
        const x = s * 15 + st * s * 0.6,
          l = Math.max(0, st * s) * 0.7;
        g.beginPath();
        g.moveTo(s * 6, -34);
        g.lineTo(s * 25, -30);
        g.quadraticCurveTo(x + s * 11, -14 - l, x + s * 22, 1 - l);
        g.quadraticCurveTo(x + s * 14, 0 - l, x + s * 10, 5 - l);
        g.quadraticCurveTo(x + s * 4, 0 - l, x, 5 - l);
        g.quadraticCurveTo(x - s * 4, 0 - l, x - s * 10, 4 - l);
        g.quadraticCurveTo(x - s * 2, -14 - l, s * 6, -34);
        g.closePath();
        Fk(g, lin(g, -20, 0, 24, 0, B[3], B[2], B[1]), 1.2);
      });
      g.translate(0, -bob);
      const arm = (s) => {
        g.save();
        g.translate(s * 28, -78);
        g.rotate(s * (0.5 - up * 1.2) + Math.sin(ph + s) * 0.08);
        g.beginPath();
        g.moveTo(-s * 2, -9);
        g.quadraticCurveTo(s * 26, 4, s * 22, 40);
        g.lineTo(s * 30, 58);
        g.lineTo(s * 21, 50);
        g.lineTo(s * 16, 64);
        g.lineTo(s * 12, 50);
        g.lineTo(s * 2, 58);
        g.lineTo(s * 8, 38);
        g.quadraticCurveTo(s * 8, 16, -s * 4, 10);
        g.closePath();
        Fk(g, lin(g, 0, -8, 0, 60, B[4], B[2], B[1]), 1.2);
        clump(g, q, s * 9, 0, 13, PAL.leaf[1], { sq: 0.75 });
        g.restore();
      };
      arm(-1);
      g.beginPath();
      g.moveTo(-26, -24);
      g.bezierCurveTo(-33, -56, -38, -72, -30, -98);
      g.quadraticCurveTo(-14, -116, 3, -114);
      g.quadraticCurveTo(26, -114, 31, -94);
      g.bezierCurveTo(38, -66, 28, -48, 27, -22);
      g.quadraticCurveTo(0, -12, -26, -24);
      g.closePath();
      Fk(g, lin(g, -32, 0, 34, 0, B[4], B[3], B[2], B[1]), 1.3);
      for (let i = 0; i < 9; i++) {
        const x = -24 + i * 6;
        g.strokeStyle = rgba(i % 2 ? B[0] : B[4], 0.5);
        g.lineWidth = 1.6;
        g.beginPath();
        g.moveTo(x, -26);
        g.bezierCurveTo(x + 4 * (q() - 0.5), -52, x - 3, -76, x * 0.8, -104);
        g.stroke();
      }
      /* brow, eyes, nose, moss beard */ g.fillStyle = "#4a3426";
      g.beginPath();
      g.ellipse(-8, -84, 9, 7.4, 0.1, 0, TAU);
      g.ellipse(15, -84, 8.4, 7.4, -0.1, 0, TAU);
      g.fill();
      for (const x of [-6.6, 15.6]) {
        g.fillStyle = "#ffd87a";
        g.beginPath();
        g.ellipse(x, -83.6, 5, 4.6 - k, 0, 0, TAU);
        g.fill();
        g.fillStyle = "#fffbe0";
        g.beginPath();
        g.ellipse(x + 0.6, -84, 2.3, 2.4, 0, 0, TAU);
        g.fill();
      }
      g.beginPath();
      g.moveTo(0, -84);
      g.quadraticCurveTo(12, -76, 8, -68);
      g.quadraticCurveTo(0, -66, -2, -72);
      g.closePath();
      Fk(g, B[3]);
      for (const [x, s] of [
        [-10, 1],
        [17, -1],
      ]) {
        g.beginPath();
        g.moveTo(x - 12, -92 - k * 4 * s);
        g.quadraticCurveTo(x, -101, x + 11, -92 + k * 4 * s);
        g.quadraticCurveTo(x, -93, x - 12, -92 - k * 4 * s);
        g.closePath();
        Fk(g, PAL.moss[2]);
      }
      if (k > 0.1) {
        g.fillStyle = "#5a3426";
        g.beginPath();
        g.ellipse(4, -58, 9, 3 + k * 6, 0, 0, TAU);
        g.fill();
      }
      [
        [-13, -54, 9],
        [16, -54, 9],
        [-6, -46, 10],
        [11, -46, 10],
        [2, -36, 9],
      ].forEach(([x, y, r]) => clump(g, q, x, y, r, PAL.moss, { sq: 0.95 }));
      arm(1);
      /* crown */ [
        [-26, -108, 17],
        [28, -106, 17],
        [-10, -118, 19],
        [14, -118, 18],
        [2, -130, 16],
      ].forEach(([x, y, r], i) => clump(g, q, x + Math.sin(ph + i) * 0.8, y, r, PAL.leaf[0], { lit: 0.04 * i }));
      for (const [x, y] of [
        [-24, -114],
        [8, -132],
        [30, -110],
        [-4, -122],
      ])
        blossom(g, x, y, 3.4, "#fff3ea");
      g.save();
      g.translate(20, -128);
      g.fillStyle = "#fff4dc";
      g.fillRect(-1.6, -4, 3.2, 8);
      g.beginPath();
      g.ellipse(0, -4, 7, 5, 0, Math.PI, TAU);
      g.closePath();
      Fk(g, "#e58c5c", 1);
      g.restore();
    },
  },
  /* A weeping lantern-ghost */
  wisp: {
    w: 92,
    h: 98,
    ax: 46,
    ay: 90,
    draw(g, ph, k) {
      const y = -46,
        t = Math.sin(ph) * 4;
      g.beginPath();
      g.moveTo(0, y - 26);
      g.bezierCurveTo(4, y - 20, 18, y - 18, 19, y - 2);
      g.bezierCurveTo(20, y + 12, 15, y + 20, 13 - t * 0.4, y + 27);
      g.quadraticCurveTo(9, y + 20, 5, y + 22);
      g.quadraticCurveTo(4 + t * 0.6, y + 32, -2 + t, y + 37);
      g.quadraticCurveTo(-3, y + 24, -7, y + 22);
      g.quadraticCurveTo(-11, y + 21, -14 + t * 0.4, y + 26);
      g.bezierCurveTo(-18, y + 14, -20, y + 8, -18, y - 4);
      g.bezierCurveTo(-17, y - 15, -6, y - 16, -7 + t * 0.4, y - 29);
      g.quadraticCurveTo(-3, y - 27, 0, y - 26);
      g.closePath();
      Fk(g, lin(g, -12, y - 24, 12, y + 34, "#ffffff", "#ddf3e4", "#a5d3cc", "#86b8c4"), 1.1, 0.7);
      g.fillStyle = "rgba(255,255,255,.75)";
      g.beginPath();
      g.ellipse(-9, y - 7, 3, 6, 0.35, 0, TAU);
      g.fill();
      g.fillStyle = INK;
      g.beginPath();
      g.ellipse(0, y - 1, 2.8, 4.8, 0, 0, TAU);
      g.ellipse(11, y - 1, 2.6, 4.6, 0, 0, TAU);
      g.fill();
      g.fillStyle = "#fff";
      g.beginPath();
      g.arc(-0.8, y - 3, 1.2, 0, TAU);
      g.arc(10.2, y - 3, 1.1, 0, TAU);
      g.fill();
      g.strokeStyle = INK;
      g.lineWidth = 1.2;
      g.beginPath();
      g.moveTo(-4, y - 8);
      g.lineTo(2, y - 9.6);
      g.moveTo(14, y - 8);
      g.lineTo(9, y - 9.6);
      g.stroke();
      blush(g, -4, y + 5, 3);
      blush(g, 14, y + 5, 2.6);
      g.fillStyle = "#7a4a58";
      g.beginPath();
      g.ellipse(5.4, y + 7, 2.2 + k * 2, 1.6 + k * 5, 0, 0, TAU);
      g.fill();
      ink(g, 0.8, 0.7);
      /* paper lantern */ g.save();
      g.translate(22, y + 8 + Math.sin(ph + 1) * 2);
      g.rotate(Math.sin(ph) * 0.14);
      g.strokeStyle = INK;
      g.lineWidth = 1.5;
      g.beginPath();
      g.moveTo(-6, -8);
      g.quadraticCurveTo(0, -13, 2, -6);
      g.stroke();
      g.beginPath();
      g.ellipse(2, 3, 7, 8, 0, 0, TAU);
      Fk(g, lin(g, 0, -6, 0, 12, "#fffbe0", "#ffd88a", "#efa95a"), 1);
      g.strokeStyle = rgba(INK, 0.35);
      g.lineWidth = 0.9;
      for (const e of [-3, 1.6, 6]) {
        g.beginPath();
        g.ellipse(2, e, 6.4 * Math.sqrt(Math.max(0.1, 1 - ((e - 3) * (e - 3)) / 64)), 1.4, 0, 0, Math.PI);
        g.stroke();
      }
      g.fillStyle = "#c94f42";
      g.fillRect(-1, -6.4, 6, 2.4);
      g.fillRect(-1, 10, 6, 2.2);
      g.restore();
    },
  },
  /* A cracked clay jar that woke up angry */
  ghoul: {
    w: 108,
    h: 92,
    ax: 52,
    ay: 78,
    draw(g, ph, k) {
      const C = ["#94503a", "#bf6f4a", "#de976a", "#f8cc9c"],
        s = Math.sin(ph) * 8,
        up = k * 1.9,
        bob = -Math.abs(Math.sin(ph)) * 3;
      const leg = (o, far) => {
        const f = Math.sin(ph + o) * 8,
          l = Math.max(0, Math.cos(ph + o)) * 5;
        limbInk(g, [far ? -5 : 4, -14, 4 + f * 0.4, -8, f, -l - 2], 4.4, far ? "#6a4636" : "#8a5c46");
        g.beginPath();
        g.ellipse(f + 2, -l - 1.4, 5.4, 2.8, 0, 0, TAU);
        Fk(g, far ? "#7a5040" : "#a06c50", 1);
      };
      leg(Math.PI, 1);
      const claw = (x, y, a, far) => {
        const ex = x + Math.cos(a) * 13,
          ey = y + Math.sin(a) * 13,
          b = a - 0.55,
          qx = ex + Math.cos(b) * 14,
          qy = ey + Math.sin(b) * 14;
        limbInk(g, [x, y, ex, ey, qx, qy], far ? 4 : 5, far ? "#6a4636" : "#8a5c46");
        for (const d of [-0.5, 0, 0.5]) {
          g.save();
          g.translate(qx, qy);
          g.rotate(b + d);
          g.beginPath();
          g.moveTo(0, -2.2);
          g.quadraticCurveTo(8, -3, 12, 2);
          g.quadraticCurveTo(6, 2, 0, 2.4);
          g.closePath();
          Fk(g, "#fff4de", 0.9);
          g.restore();
        }
      };
      g.save();
      g.translate(0, bob);
      claw(-6, -30, 1.25 - up + s * 0.03, 1);
      g.beginPath();
      g.moveTo(-9, -9);
      g.bezierCurveTo(-24, -18, -23, -38, -10, -43);
      g.lineTo(-12, -48);
      g.lineTo(13, -48);
      g.lineTo(11, -43);
      g.bezierCurveTo(25, -38, 25, -18, 10, -9);
      g.closePath();
      Fk(g, lin(g, -18, -44, 18, -10, C[3], C[2], C[1], C[0]), 1.3);
      g.strokeStyle = "#fff0cc";
      g.lineWidth = 1.8;
      g.beginPath();
      for (let i = 0; i < 8; i++) {
        const x = -19 + i * 5.6;
        g.moveTo(x, -17);
        g.lineTo(x + 2.8, -20.4);
        g.lineTo(x + 5.6, -17);
      }
      g.stroke();
      g.beginPath();
      rr(g, -14, -52, 29, 5.6, 2.4);
      Fk(g, C[2], 1.1);
      g.strokeStyle = "#ffb24e";
      g.lineWidth = 2.2;
      g.beginPath();
      g.moveTo(-15, -38);
      g.lineTo(-9, -32);
      g.lineTo(-13, -26);
      g.moveTo(-9, -32);
      g.lineTo(-3, -36);
      g.stroke();
      g.strokeStyle = "#fff3bd";
      g.lineWidth = 0.9;
      g.stroke();
      flame(g, 1, -51, 5 + k * 4 + Math.sin(ph) * 0.6);
      const lf = PAL.leaf[4];
      for (const [a, c] of [
        [-0.9, 2],
        [0.8, 3],
      ]) {
        g.save();
        g.translate(0, -51);
        g.rotate(a);
        g.beginPath();
        g.moveTo(0, 0);
        g.quadraticCurveTo(-5, -7, 0, -14);
        g.quadraticCurveTo(5, -7, 0, 0);
        g.closePath();
        Fk(g, lf[c], 0.9);
        g.restore();
      }
      for (const [x, d] of [
        [1, 1],
        [14, -1],
      ]) {
        g.fillStyle = "#4a261c";
        g.beginPath();
        g.moveTo(x - 5.4, -32 - d * 2);
        g.quadraticCurveTo(x, -37 - d, x + 5, -32 + d * 2);
        g.quadraticCurveTo(x, -25, x - 5.4, -32 - d * 2);
        g.fill();
        ink(g, 0.9, 0.7);
        g.fillStyle = "#ffc65a";
        g.beginPath();
        g.ellipse(x + 0.6, -30.6, 2.7, 2.6, 0, 0, TAU);
        g.fill();
        g.fillStyle = "#fffbe0";
        g.beginPath();
        g.arc(x + 1, -31, 1.1, 0, TAU);
        g.fill();
      }
      g.fillStyle = "#4a261c";
      g.beginPath();
      g.moveTo(-1, -23);
      g.lineTo(3, -20.6);
      g.lineTo(7, -23);
      g.lineTo(11, -20.6);
      g.lineTo(16, -23.4);
      g.quadraticCurveTo(14, -16 + k * 3, 7, -15 + k * 4);
      g.quadraticCurveTo(0, -16 + k * 3, -1, -23);
      g.fill();
      ink(g, 0.9, 0.7);
      g.restore();
      leg(0, 0);
      g.save();
      g.translate(0, bob);
      claw(12, -30, 0.95 - up + s * 0.03, 0);
      g.restore();
    },
  },
  imp: {
    w: 118,
    h: 104,
    ax: 59,
    ay: 94,
    draw(g, ph, k) {
      const y = -44 + Math.sin(ph) * 2,
        f = Math.sin(ph * 2) * 0.5;
      [-1, 1].forEach((s) => {
        g.save();
        g.translate(s * 9 - 2, y - 4);
        g.scale(s, 1);
        g.rotate(-0.3 + f * 0.7);
        g.beginPath();
        g.moveTo(0, 0);
        g.quadraticCurveTo(12, -26, 36, -24);
        g.quadraticCurveTo(31, -14, 35, -4);
        g.quadraticCurveTo(26, -8, 22, 2);
        g.quadraticCurveTo(15, -4, 9, 6);
        g.closePath();
        Fk(g, lin(g, 0, -20, 34, 6, "#f7b98a", "#dc7a5a", "#a84c46"), 1.1);
        g.strokeStyle = rgba(INK, 0.4);
        g.lineWidth = 1.2;
        g.beginPath();
        g.moveTo(2, -1);
        g.lineTo(33, -5);
        g.moveTo(3, -4);
        g.lineTo(22, 1);
        g.stroke();
        g.restore();
      });
      const tx = -17 + Math.sin(ph) * 5;
      g.strokeStyle = INK;
      g.lineWidth = 4.4;
      g.beginPath();
      g.moveTo(-6, y + 12);
      g.quadraticCurveTo(-18, y + 22, tx, y + 32);
      g.stroke();
      g.strokeStyle = "#d9624a";
      g.lineWidth = 2.8;
      g.stroke();
      g.save();
      g.translate(tx, y + 33);
      g.beginPath();
      g.moveTo(0, 7);
      g.quadraticCurveTo(-7, 0, -4, -4);
      g.quadraticCurveTo(0, -1, 4, -4);
      g.quadraticCurveTo(7, 0, 0, 7);
      g.closePath();
      Fk(g, "#ffc070", 0.9);
      g.restore();
      for (const [x, l] of [
        [-5, 1],
        [6, 0],
      ]) {
        limbInk(g, [x, y + 13, x + 1, y + 20], 4, "#c94f42");
        g.beginPath();
        g.ellipse(x + 2.4, y + 22, 4, 2.6, 0, 0, TAU);
        Fk(g, "#7a4a4a", 0.9);
        void l;
      }
      limbInk(g, [-11, y + 4, -17, y + 10, -13, y + 14], 3.8, "#c94f42");
      const qx = 21 + k * 4,
        qy = y + 4 - k * 14;
      /* round body is the head */ g.fillStyle = "#fff";
      [-1, 1].forEach((s) => {
        g.beginPath();
        g.moveTo(s * 5 + 1, y - 13);
        g.quadraticCurveTo(s * 17, y - 17, s * 13 + 1, y - 30);
        g.quadraticCurveTo(s * 8, y - 22, s * 1 + 1, y - 17);
        g.closePath();
        Fk(g, lin(g, 0, y - 30, 0, y - 13, "#fff6e0", "#c79b7a"), 1);
      });
      g.beginPath();
      g.moveTo(1, y - 19);
      g.bezierCurveTo(20, y - 19, 20, y + 4, 14, y + 12);
      g.bezierCurveTo(8, y + 18, -7, y + 18, -12, y + 12);
      g.bezierCurveTo(-19, y + 3, -18, y - 19, 1, y - 19);
      g.closePath();
      Fk(g, lin(g, -10, y - 18, 12, y + 16, "#ffa884", "#e8684c", "#b2403c"), 1.2);
      g.fillStyle = "#ffe4c0";
      g.beginPath();
      g.ellipse(3, y + 9, 9, 6.6, 0, 0, TAU);
      g.fill();
      eyeBig(g, -2, y - 4, 4, 5, "#e0962c", 0.5, 0.8);
      eyeBig(g, 10, y - 4, 3.7, 5, "#e0962c", 0.5, -0.6);
      g.beginPath();
      g.moveTo(-4, y + 4);
      g.quadraticCurveTo(5, y + 9 + k * 5, 13, y + 3);
      g.quadraticCurveTo(5, y + 5, -4, y + 4);
      g.closePath();
      Fk(g, "#7a2a28", 1);
      g.fillStyle = "#fffdf2";
      poly(g, [0, y + 5, 3, y + 5.6, 1.4, y + 8.4]);
      g.fill();
      poly(g, [9, y + 5, 12, y + 4, 10.8, y + 7.6]);
      g.fill();
      limbInk(g, [13, y + 4, 17, y + 6 - k * 5, qx, qy], 3.8, "#e8684c");
      flame(g, qx + 2, qy, 4.6 + k * 5.5);
    },
  },
  brute: {
    w: 210,
    h: 204,
    ax: 105,
    ay: 184,
    draw(g, ph, k) {
      golemArt(g, ph, k, PAL.basalt, "#ff9a4a", "#fff0b0", 21, PAL.leaf[4], "#e6b85c");
    },
  },
  golem: {
    w: 210,
    h: 204,
    ax: 105,
    ay: 184,
    draw(g, ph, k) {
      golemArt(g, ph, k, ["#8a8196", "#a69db0", "#c4bcc8", "#e0d9dc", "#f8f3ea"], "#f0a0c0", "#fff0f4", 33, PAL.moss, "#e6b85c");
      const up = -k * 4;
      [
        [-31, -96, -0.6, 28, 5],
        [-22, -99, -0.2, 35, 6],
        [-37, -90, -1.0, 21, 4.5],
        [31, -96, 0.55, 26, 5],
        [23, -99, 0.15, 33, 5.6],
        [38, -90, 0.95, 20, 4.4],
      ].forEach(([x, y, a, l, w], i) => crystalShape(g, x, y + up, a, l, w, PAL.crys[i % 2 ? 1 : 2]));
    },
  },
  /* A crystal-shelled snail-crab */
  shard: {
    w: 112,
    h: 84,
    ax: 54,
    ay: 66,
    draw(g, ph, k) {
      const q = seeded(44),
        y = -16 + k * 4 - Math.abs(Math.sin(ph)) * 2,
        leg = (i, s, far) => {
          const p = Math.sin(ph + i * 1.7 + (s > 0 ? 0 : 1.6)) * 5,
            l = Math.max(0, Math.cos(ph + i * 1.7 + (s > 0 ? 0 : 1.6))) * 4,
            bx = -12 + i * 8,
            kx = bx + s * 10 + (i - 1) * 5,
            ky = y - 5 + k * 3,
            fx = bx + s * 15 + (i - 1) * 8 + p;
          limbInk(g, [bx, y + 4, kx, ky, fx, -l - 1], far ? 3.4 : 4, far ? "#7a8cb4" : "#a9c4dc");
        };
      for (let i = 0; i < 3; i++) leg(i, -1, 1);
      [
        [-24, -0.72, 16],
        [-17, -0.42, 24],
        [-8, -0.12, 29],
        [1, 0.16, 25],
        [8, 0.42, 17],
      ].forEach(([x, a, l], i) => crystalShape(g, x + 2, y - 5, a, l, 5.4, PAL.crys[i % 2 ? 1 : 0]));
      g.beginPath();
      g.moveTo(-26, y + 6);
      g.bezierCurveTo(-28, y - 18, 10, y - 20, 13, y + 5);
      g.quadraticCurveTo(-6, y + 12, -26, y + 6);
      g.closePath();
      Fk(g, lin(g, -20, y - 14, 10, y + 8, "#f4fdff", "#b4dcea", "#7aa9cc"), 1.2);
      g.strokeStyle = "#fffdf2";
      g.lineWidth = 2;
      g.beginPath();
      g.arc(-7, y - 1, 7.4, -2.6, 2.4);
      g.stroke();
      g.strokeStyle = "#e6b85c";
      g.lineWidth = 1.6;
      g.beginPath();
      g.moveTo(-25, y + 4);
      g.quadraticCurveTo(-6, y + 9.6, 12, y + 3);
      g.stroke();
      /* face */ g.beginPath();
      g.ellipse(18, y + 2, 11, 9, 0, 0, TAU);
      Fk(g, lin(g, 10, y - 6, 26, y + 10, "#fff6ee", "#f2cfd6", "#cf9fb8"), 1.1);
      for (const x of [15, 23]) {
        limbInk(g, [x, y - 5, x + 1, y - 13], 2.6, "#f2cfd6");
        eyeBig(g, x + 1, y - 16, 3.7, 4.2, "#8a63c0", 0.5, k * 0.7);
      }
      blush(g, 14, y + 4, 2.6);
      g.strokeStyle = INK;
      g.lineWidth = 1.2;
      g.beginPath();
      g.arc(21, y + 3, 2.4 + k, 0.3, Math.PI - 0.3);
      g.stroke();
      for (const [x, a] of [
        [22, 0.5 - k * 1.2],
        [12, 1.1 - k],
      ]) {
        g.save();
        g.translate(x, y + 7);
        g.rotate(a);
        g.beginPath();
        g.moveTo(0, -3);
        g.quadraticCurveTo(12, -8, 17, -1);
        g.quadraticCurveTo(11, -2, 9, 1);
        g.quadraticCurveTo(13, 2, 15, 5);
        g.quadraticCurveTo(7, 8, 0, 3);
        g.closePath();
        Fk(g, "#e6b0c4", 1.1);
        g.restore();
      }
      for (let i = 0; i < 3; i++) leg(i, 1, 0);
      void q;
    },
  },
  /* Gilded clockwork angel around a crystal heart */
  sentinel: {
    w: 130,
    h: 144,
    ax: 65,
    ay: 126,
    draw(g, ph, k) {
      const y = -60 + Math.sin(ph) * 3,
        Au = "#e6b85c",
        Iv = "#fffaf0";
      const orb = (back) => {
        for (let i = 0; i < 5; i++) {
          const a = ph + (i / 5) * TAU,
            z = Math.sin(a);
          if (z < 0 !== back) continue;
          crystalShape(g, Math.cos(a) * (32 + k * 9), y + 14 + z * 9, Math.cos(a) * 0.3, 17, 4.2, PAL.crys[i % 2 ? 1 : 0]);
        }
      };
      orb(true);
      g.strokeStyle = INK;
      g.lineWidth = 5.4;
      g.beginPath();
      g.arc(0, y - 14, 25, 0, TAU);
      g.stroke();
      g.strokeStyle = Au;
      g.lineWidth = 3.4;
      g.stroke();
      g.strokeStyle = "#fff3c8";
      g.lineWidth = 1;
      g.beginPath();
      g.arc(0, y - 14, 25, 2.6, 4.6);
      g.stroke();
      for (let i = 0; i < 12; i++) {
        g.save();
        g.translate(0, y - 14);
        g.rotate((i / 12) * TAU + ph * 0.16);
        g.beginPath();
        g.moveTo(-2.6, -26);
        g.lineTo(0, i % 2 ? -32 : -36);
        g.lineTo(2.6, -26);
        g.closePath();
        Fk(g, Au, 0.8);
        g.restore();
      }
      [-1, 1].forEach((s) => {
        for (let i = 2; i >= 0; i--) {
          g.save();
          g.translate(s * 12, y + 2);
          g.rotate(s * (0.6 - i * 0.46 - k * 0.3 + Math.sin(ph) * 0.06));
          g.beginPath();
          g.moveTo(0, -4);
          g.quadraticCurveTo(s * 20, -12, s * (36 - i * 3), -2);
          g.quadraticCurveTo(s * 20, 5, 0, 4);
          g.closePath();
          Fk(g, lin(g, 0, 0, s * 36, 0, Iv, "#e9dff2"), 1);
          g.strokeStyle = Au;
          g.lineWidth = 1.2;
          g.beginPath();
          g.moveTo(s * 2, 0);
          g.lineTo(s * 28, -2.6);
          g.stroke();
          g.restore();
        }
      });
      crystalShape(g, 0, y + 34, 0, 40, 9, PAL.crys[1]);
      g.beginPath();
      g.moveTo(-13, y + 2);
      g.quadraticCurveTo(0, y + 13, 13, y + 2);
      g.lineTo(9, y + 16);
      g.quadraticCurveTo(0, y + 22, -9, y + 16);
      g.closePath();
      Fk(g, lin(g, -12, 0, 12, 0, "#ffe9a8", Au, "#a87a3a"), 1.1);
      /* mask */ g.beginPath();
      g.moveTo(0, y - 32);
      g.bezierCurveTo(15, y - 32, 16, y - 14, 12, y - 5);
      g.quadraticCurveTo(7, y + 5, 0, y + 7);
      g.quadraticCurveTo(-7, y + 5, -12, y - 5);
      g.bezierCurveTo(-16, y - 14, -15, y - 32, 0, y - 32);
      g.closePath();
      Fk(g, lin(g, -10, y - 30, 12, y + 4, "#ffffff", Iv, "#d6c8dc"), 1.2);
      g.strokeStyle = Au;
      g.lineWidth = 1.7;
      g.beginPath();
      g.moveTo(1, y - 31);
      g.lineTo(1, y - 20);
      g.moveTo(-6, y - 24);
      g.quadraticCurveTo(1, y - 18, 8, y - 24);
      g.stroke();
      for (const x of [-4, 7]) {
        g.fillStyle = INK;
        g.beginPath();
        g.ellipse(x, y - 11, 3.4, 2.6 + k * 1.6, x < 0 ? 0.2 : -0.2, 0, TAU);
        g.fill();
        g.fillStyle = k > 0.3 ? "#ffb0c8" : "#c8f2ff";
        g.beginPath();
        g.ellipse(x + 0.6, y - 11, 1.9, 1.7 + k, 0, 0, TAU);
        g.fill();
      }
      g.strokeStyle = "#c97a6a";
      g.lineWidth = 1.2;
      g.beginPath();
      g.arc(1.6, y - 3.4, 2, 0.3, Math.PI - 0.3);
      g.stroke();
      orb(false);
    },
  },
  /* Dusk reaper: moth cloak, moon mask, two crescents */
  stalker: {
    w: 136,
    h: 120,
    ax: 66,
    ay: 104,
    draw(g, ph, k) {
      const s = Math.sin(ph) * 3;
      const blade = (x, y, a, far) => {
        limbInk(g, [x, y, x + Math.cos(a) * 14, y + Math.sin(a) * 14], 4.4, far ? "#6a5a90" : "#8a78b4");
        g.save();
        g.translate(x + Math.cos(a) * 14, y + Math.sin(a) * 14);
        g.rotate(a - 0.5);
        g.beginPath();
        g.moveTo(-4, -3.4);
        g.quadraticCurveTo(20, -14, 37, 8);
        g.quadraticCurveTo(18, -1, -4, 4.4);
        g.closePath();
        Fk(g, lin(g, 0, -8, 0, 6, "#ffffff", far ? "#c9bcd8" : "#efe6f6", "#a996c4"), 1.1);
        g.fillStyle = "#e6b85c";
        g.fillRect(-4, -4, 3.6, 8);
        g.restore();
      };
      blade(-8, -42, 1.2 - k * 2.6, 1);
      /* wing-cloak */ [-1, 1].forEach((d) => {
        g.beginPath();
        g.moveTo(d * 6, -52);
        g.quadraticCurveTo(d * 34, -54 - s * d, d * 33, -28);
        g.quadraticCurveTo(d * 30, -10, d * 20, -5);
        g.quadraticCurveTo(d * 10, -20, d * 4, -30);
        g.closePath();
        Fk(g, lin(g, 0, -54, 0, -6, "#cdb9e6", "#a48ac8", "#7f68a8"), 1.1);
        g.beginPath();
        g.ellipse(d * 22, -32, 5.4, 6.6, d * 0.4, 0, TAU);
        Fk(g, "#fff0c4", 0.9);
        g.fillStyle = "#a4637a";
        g.beginPath();
        g.ellipse(d * 22, -31, 2.6, 3.4, d * 0.4, 0, TAU);
        g.fill();
      });
      g.beginPath();
      g.moveTo(-9, -54);
      g.quadraticCurveTo(-15, -30, -16 + s, -4);
      g.quadraticCurveTo(-11 + s, -8, -8 + s, 0);
      g.quadraticCurveTo(-3 + s * 0.6, -7, 1 + s * 0.6, 0);
      g.quadraticCurveTo(6 + s * 0.4, -7, 11 + s * 0.4, -1);
      g.quadraticCurveTo(15, -30, 10, -54);
      g.closePath();
      Fk(g, lin(g, -14, -50, 14, -4, "#a48ac8", "#7f68a8", "#5b4680"), 1.2);
      g.strokeStyle = "#e6b85c";
      g.lineWidth = 1.6;
      g.beginPath();
      g.moveTo(-10, -36);
      g.quadraticCurveTo(1, -30, 12, -36);
      g.moveTo(1, -33);
      g.lineTo(1 + s * 0.5, -8);
      g.stroke();
      /* hood, mask, antennae */ g.save();
      g.translate(2, -62 + k * 2);
      g.strokeStyle = INK;
      g.lineWidth = 1.8;
      for (const d of [-1, 1]) {
        g.beginPath();
        g.moveTo(d * 4, -13);
        g.quadraticCurveTo(d * 9, -26, d * 18, -25 + s * 0.4);
        g.stroke();
        g.beginPath();
        g.ellipse(d * 18.4, -25 + s * 0.4, 2.8, 2, 0, 0, TAU);
        Fk(g, "#e6b85c", 0.8);
      }
      g.beginPath();
      g.moveTo(13, 6);
      g.bezierCurveTo(17, -10, 8, -18, -1, -17);
      g.bezierCurveTo(-13, -17, -16, -4, -12, 9);
      g.quadraticCurveTo(1, 16, 13, 6);
      g.closePath();
      Fk(g, lin(g, -12, -14, 13, 10, "#b9a2da", "#8a72b4", "#5b4680"), 1.2);
      g.beginPath();
      g.ellipse(2.4, -1.6, 9.4, 10, 0, 0, TAU);
      Fk(g, lin(g, -6, -10, 11, 8, "#ffffff", "#fdf3dc", "#dccba8"), 1.1);
      g.strokeStyle = "#e6b85c";
      g.lineWidth = 1.5;
      g.beginPath();
      g.arc(2.4, -7.4, 3, 0.9, 4.2);
      g.stroke();
      g.fillStyle = "#3c2a58";
      for (const [x, d] of [
        [-1.6, 1],
        [7, -1],
      ]) {
        g.beginPath();
        g.moveTo(x - 3.4, -1.4 - d);
        g.quadraticCurveTo(x, -4.4, x + 3.2, -1.4 + d);
        g.quadraticCurveTo(x, 3, x - 3.4, -1.4 - d);
        g.fill();
      }
      g.fillStyle = "#d9b4ff";
      g.beginPath();
      g.arc(-1.2, -1, 1.3, 0, TAU);
      g.arc(7.2, -1, 1.3, 0, TAU);
      g.fill();
      g.restore();
      blade(11, -42, 0.8 - k * 2.6, 0);
    },
  },
};
/* Mossy stone giant. C: stone shades, moss: leaf shades that grow on it, Au: bands of old gold. */
function golemArt(g, ph, k, C, crack, core, seed, moss, Au) {
  const q = seeded(seed),
    st = Math.sin(ph) * 5,
    up = -k * 4 - Math.abs(Math.sin(ph)) * 2;
  const cr = (pts, w = 2.6) => {
    g.strokeStyle = crack;
    g.lineWidth = w;
    g.beginPath();
    g.moveTo(pts[0], pts[1]);
    for (let i = 2; i < pts.length; i += 2) g.lineTo(pts[i], pts[i + 1]);
    g.stroke();
    g.strokeStyle = core;
    g.lineWidth = w * 0.4;
    g.stroke();
  };
  const rock = (x, y, rx, ry, n = 9, f = 1) => {
    const p = facet(g, q, x, y, rx, ry, C, n, f);
    g.beginPath();
    p.forEach((v, i) => g[i ? "lineTo" : "moveTo"](v[0], v[1]));
    g.closePath();
    ink(g, 1.3, 0.75);
  };
  const arm = (s) => {
    const a = lerp(1.25, -1.35, k) + Math.sin(ph + (s > 0 ? 0 : 2)) * 0.12,
      sx = s * 36,
      sy = -78 + up,
      ex = sx + s * Math.cos(a) * 24,
      ey = sy + Math.sin(a) * 24,
      b = a + 0.15,
      qx = ex + s * Math.cos(b) * 26,
      qy = ey + Math.sin(b) * 26;
    rock(ex, ey, 12, 13, 8);
    g.save();
    g.translate((ex + qx) / 2, (ey + qy) / 2);
    g.rotate(Math.atan2(qy - ey, qx - ex));
    rr(g, -4, -13, 8, 26, 3);
    Fk(g, lin(g, 0, -12, 0, 12, "#fff0b8", Au, "#a87a3a"), 1.1);
    g.restore();
    rock(qx, qy, 19, 18, 9);
    for (const d of [-0.5, 0, 0.5]) {
      const u = b + d;
      g.strokeStyle = rgba(INK, 0.5);
      g.lineWidth = 1.6;
      g.beginPath();
      g.moveTo(qx + s * Math.cos(u) * 9, qy + Math.sin(u) * 9);
      g.lineTo(qx + s * Math.cos(u) * 17, qy + Math.sin(u) * 16);
      g.stroke();
    }
    clump(g, q, ex - s * 4, ey - 9, 7, moss, { sq: 0.6 });
  };
  arm(-1);
  [-1, 1].forEach((s) => {
    rock(s * 17 + st * s * 0.5, -13 - Math.max(0, st * s) * 0.6, 14, 15, 8, 0.8);
  });
  rock(0, -58 + up, 40, 35, 12);
  rock(-32, -82 + up, 18, 14, 8, 0.9);
  rock(32, -82 + up, 18, 14, 8, 0.9);
  /* ornate girdle and heart */ g.beginPath();
  g.moveTo(-31, -40 + up);
  g.quadraticCurveTo(0, -28 + up, 31, -40 + up);
  g.lineTo(29, -32 + up);
  g.quadraticCurveTo(0, -20 + up, -29, -32 + up);
  g.closePath();
  Fk(g, lin(g, -30, 0, 30, 0, "#fff0b8", Au, "#a87a3a"), 1.1);
  g.fillStyle = "#fff6d8";
  for (let i = -2; i <= 2; i++) {
    g.beginPath();
    g.arc(i * 10, -31 + up + (2 - Math.abs(i)) * 1.7, 2, 0, TAU);
    g.fill();
  }
  cr([-24, -74 + up, -14, -64 + up, -19, -52 + up]);
  cr([24, -76 + up, 15, -64 + up, 20, -52 + up]);
  g.beginPath();
  g.arc(1, -60 + up, 13.6, 0, TAU);
  Fk(g, Au, 1.1);
  const cg = g.createRadialGradient(-2, -63 + up, 1, 1, -60 + up, 11);
  cg.addColorStop(0, "#ffffff");
  cg.addColorStop(0.45, core);
  cg.addColorStop(1, crack);
  g.beginPath();
  g.arc(1, -60 + up, 10, 0, TAU);
  Fk(g, cg, 1);
  g.strokeStyle = "#fff6d8";
  g.lineWidth = 1.2;
  g.beginPath();
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * TAU;
    g.moveTo(1 + Math.cos(a) * 11, -60 + up + Math.sin(a) * 11);
    g.lineTo(1 + Math.cos(a) * 13, -60 + up + Math.sin(a) * 13);
  }
  g.stroke();
  /* head */ rock(6, -97 + up, 17, 14, 8, 0.9);
  for (const x of [2, 14]) {
    g.fillStyle = INK;
    g.beginPath();
    g.ellipse(x, -97 + up, 4.6, 3.8, 0, 0, TAU);
    g.fill();
    g.fillStyle = core;
    g.beginPath();
    g.ellipse(x + 0.6, -97 + up, 2.9, 2.6, 0, 0, TAU);
    g.fill();
  }
  g.strokeStyle = INK;
  g.lineWidth = 1.6;
  g.beginPath();
  g.moveTo(2, -89 + up);
  g.lineTo(13, -89 + up);
  g.stroke();
  [
    [-3, -108, 8],
    [9, -110, 9],
    [-32, -94, 11],
    [33, -94, 10],
    [-22, -90, 7],
  ].forEach(([x, y, r]) => clump(g, q, x, y + up, r, moss, { sq: 0.66 }));
  blossom(g, 14, -114 + up, 3.4, "#fff4ec");
  blossom(g, -30, -100 + up, 3, "#f3b6c4");
  arm(1);
}
/* Points that keep glowing in the dark: x, y from the feet (facing right), radius, colour. */
const EGLOW = {
  wolf: [[28.6, -40, 8, "#ffd98a"]],
  thorn: [[0, -44, 12, "#ffe9a0"]],
  treant: [
    [-6.6, -84, 11, "#ffe08a"],
    [15.6, -84, 11, "#ffe08a"],
  ],
  ghoul: [
    [1, -31, 8, "#ffc65a"],
    [14, -31, 8, "#ffc65a"],
    [1, -58, 13, "#ffb45a"],
  ],
  imp: [[23, -46, 12, "#ffc070"]],
  brute: [
    [2, -97, 8, "#fff0b0"],
    [14, -97, 8, "#fff0b0"],
    [1, -60, 18, "#ffc070"],
  ],
  golem: [
    [2, -97, 8, "#ffe0ec"],
    [14, -97, 8, "#ffe0ec"],
    [1, -60, 18, "#ffc8dc"],
  ],
  shard: [[-6, -26, 14, "#c8eefa"]],
  sentinel: [[1, -71, 12, "#d8f4ff"]],
  stalker: [
    [0.8, -63, 7, "#d9b4ff"],
    [9.2, -63, 7, "#d9b4ff"],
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
      rim: SUN,
      rimA: 0.42,
      line: INK,
      lineW: 0.9,
      ao: 0.2,
      grain: 0.4,
    });
  });

/* ---- Armoured wyrms. Seen from above, so parts can rotate freely. Point right. ---- */
const WYRM = {
  thornwyrm: {
    c: ["#4f6a3e", "#6f8c4c", "#96b060", "#c0d084", "#eaf0b8"],
    seam: "#d8ee9a",
    horn: ["#a9855a", "#fff2d2"],
    eye: "#f2a63c",
    plate: ["#fffaf0", "#eadfc2", "#bfae8c"],
    gem: "#8fc46a",
    spike: "thorn",
  },
  cinderwyrm: {
    c: ["#9a3f34", "#c45a40", "#e38255", "#f7b27a", "#ffe2b4"],
    seam: "#ffc870",
    horn: ["#7a4236", "#ffd9a0"],
    eye: "#fff0a0",
    plate: ["#fff0c0", "#e2b25c", "#a06a30"],
    gem: "#ff9a4a",
    spike: "rock",
  },
  tidewyrm: {
    c: ["#2f6a94", "#4a90b8", "#78bcd8", "#b0e0ec", "#eafaff"],
    seam: "#c8f6ff",
    horn: ["#5a94b8", "#f4ffff"],
    eye: "#ffd27a",
    plate: ["#ffffff", "#e2f0f2", "#a8c4cc"],
    gem: "#4ac0d8",
    spike: "crystal",
  },
  galewyrm: {
    c: ["#5f8a4a", "#86b05c", "#b4d07a", "#dcebaa", "#fbffe4"],
    seam: "#fff6a8",
    horn: ["#a89a5a", "#fffce0"],
    eye: "#5ab0e8",
    plate: ["#ffffff", "#f2f0d8", "#c4bc94"],
    gem: "#ffd84a",
    spike: "rock",
  },
  prismwyrm: {
    c: ["#6f64ac", "#8f86c8", "#b2aae0", "#d6d0f2", "#f8f4ff"],
    seam: "#ffc8e4",
    horn: ["#a08cd0", "#ffffff"],
    eye: "#c8f2ff",
    plate: ["#ffffff", "#ece4f4", "#bcaed4"],
    gem: "#f0a0c8",
    spike: "crystal",
  },
};
const wyrmPart = (id, part) =>
  Art.get("w" + id + part, () => {
    const W = WYRM[id],
      fin = { rim: SUN, rimA: 0.4, line: INK, lineW: 1, grain: 0.45 },
      q = seeded(id.length * 7 + 3),
      Au = "#e6b85c";
    const spike = (g, x, y, a, l, w) => {
      if (W.spike === "crystal") {
        crystalShape(g, x, y, a + Math.PI / 2, l, w * 0.86, PAL.crys[1]);
        return;
      }
      g.save();
      g.translate(x, y);
      g.rotate(a);
      g.beginPath();
      g.moveTo(0, -w);
      g.quadraticCurveTo(l * 0.6, -w * 0.9, l, w * 0.3);
      g.quadraticCurveTo(l * 0.5, w * 0.5, 0, w);
      g.closePath();
      Fk(g, lin(g, 0, 0, l, 0, W.horn[0], W.horn[1]), 1.2);
      g.strokeStyle = rgba(INK, 0.35);
      g.lineWidth = 1;
      for (const u of [0.25, 0.45, 0.62]) {
        g.beginPath();
        g.moveTo(l * u, -w * (0.86 - u * 0.3));
        g.lineTo(l * u, w * (0.6 - u * 0.4));
        g.stroke();
      }
      g.restore();
    };
    const shell = (g, x, rx, ry) => {
      g.beginPath();
      g.ellipse(x, 0, rx, ry, 0, 0, TAU);
      Fk(g, lin(g, 0, -ry, 0, ry, W.c[4], W.c[3], W.c[2], W.c[1], W.c[0]), 1.3);
    };
    /* gilded plate with a scroll and a gem */
    const plate = (g, x, w, h2, gem) => {
      g.beginPath();
      g.moveTo(x - w * 0.8, -h2);
      g.quadraticCurveTo(x + w * 0.7, -h2 * 1.06, x + w, 0);
      g.quadraticCurveTo(x + w * 0.7, h2 * 1.06, x - w * 0.8, h2);
      g.quadraticCurveTo(x - w * 0.4, 0, x - w * 0.8, -h2);
      g.closePath();
      Fk(g, lin(g, 0, -h2, 0, h2, W.plate[0], W.plate[1], W.plate[2]), 1.2);
      g.strokeStyle = Au;
      g.lineWidth = 2;
      g.beginPath();
      g.moveTo(x - w * 0.62, -h2 * 0.82);
      g.quadraticCurveTo(x + w * 0.56, -h2 * 0.86, x + w * 0.78, 0);
      g.quadraticCurveTo(x + w * 0.56, h2 * 0.86, x - w * 0.62, h2 * 0.82);
      g.stroke();
      g.lineWidth = 1.5;
      for (const s of [-1, 1]) {
        g.beginPath();
        g.moveTo(x - w * 0.2, s * h2 * 0.16);
        g.bezierCurveTo(x + w * 0.3, s * h2 * 0.24, x + w * 0.26, s * h2 * 0.64, x - w * 0.06, s * h2 * 0.58);
        g.bezierCurveTo(x - w * 0.24, s * h2 * 0.52, x - w * 0.12, s * h2 * 0.36, x, s * h2 * 0.42);
        g.stroke();
      }
      if (gem) {
        g.beginPath();
        g.ellipse(x + w * 0.1, 0, gem * 1.2, gem, 0, 0, TAU);
        Fk(g, lin(g, 0, -gem, 0, gem, "#ffffff", W.gem, mixHex(W.gem, INK, 0.3)), 1.1);
      }
    };
    if (part === "seg" || part === "seg2")
      return Art.bake(
        104,
        116,
        52,
        58,
        (g) => {
          [-1, 1].forEach((s) => {
            spike(g, -4, s * 27, s * (part === "seg2" ? 2.0 : 1.75), part === "seg2" ? 24 : 17, 6.8);
          });
          shell(g, 0, 28, 32);
          g.strokeStyle = rgba(W.c[0], 0.75);
          g.lineWidth = 1.5;
          for (let r = 0; r < 4; r++)
            for (let i = -3; i <= 3; i++) {
              const x = -20 + r * 11,
                y = i * 8.4 + (r % 2) * 4.2;
              if (hyp(x / 27, y / 31) > 0.93) continue;
              g.beginPath();
              g.arc(x, y, 5, -1.2, 1.2);
              g.stroke();
            }
          plate(g, 3, 17, part === "seg2" ? 20 : 16, part === "seg2" ? 6 : 4);
          if (part === "seg2") spike(g, -10, 0, Math.PI, 22, 7);
        },
        fin
      );
    if (part === "tail")
      return Art.bake(
        120,
        78,
        46,
        39,
        (g) => {
          g.save();
          g.scale(-1, 1);
          if (W.spike === "thorn") {
            for (const a of [-0.5, 0, 0.5]) {
              g.save();
              g.translate(10, 0);
              g.rotate(a);
              g.beginPath();
              g.moveTo(0, -5);
              g.quadraticCurveTo(20, -14, 36, 0);
              g.quadraticCurveTo(20, 14, 0, 5);
              g.closePath();
              Fk(g, PAL.leaf[1][2 + (a === 0 ? 1 : 0)], 1.1);
              g.restore();
            }
          } else spike(g, 8, 0, 0, 34, 13);
          g.restore();
          shell(g, 0, 21, 22);
          plate(g, 3, 12, 12, 3.6);
        },
        fin
      );
    const open = part === "headO" ? 1 : 0;
    return Art.bake(
      180,
      160,
      80,
      80,
      (g) => {
        [-1, 1].forEach((s) => {
          spike(g, -22, s * 25, s * 2.62, 52, 9.4);
          spike(g, -8, s * 31, s * 2.25, 31, 7.4);
          spike(g, 8, s * 32, s * 1.75, 20, 5.8);
        });
        if (open) {
          const mg = g.createRadialGradient(30, 0, 2, 34, 0, 32);
          mg.addColorStop(0, "#fffef0");
          mg.addColorStop(0.4, W.seam);
          mg.addColorStop(1, "#a8483c");
          g.beginPath();
          g.ellipse(34, 0, 27, 20, 0, 0, TAU);
          Fk(g, mg, 1.2);
        }
        [-1, 1].forEach((s) => {
          g.save();
          g.translate(20, s * (open ? 15 : 8));
          g.rotate(s * (open ? 0.38 : 0.06));
          g.beginPath();
          g.moveTo(-14, -s * 5);
          g.quadraticCurveTo(22, -s * 9, 46, s * 3);
          g.quadraticCurveTo(26, s * 15, -12, s * 17);
          g.closePath();
          Fk(g, lin(g, 0, -10, 0, 10, W.c[s < 0 ? 4 : 3], W.c[s < 0 ? 3 : 1]), 1.3);
          for (let i = 0; i < 5; i++) {
            const x = 8 + i * 7.4;
            poly(g, [x, -s * 6 + s * i * 1.2, x + 4.6, -s * 5.4 + s * i * 1.3, x + 2.6, -s * (13 - i * 1.4)]);
            Fk(g, "#fffaf0", 0.9);
          }
          g.beginPath();
          g.ellipse(38, s * 5, 2.4, 1.6, 0, 0, TAU);
          g.fillStyle = INK;
          g.fill();
          g.restore();
        });
        g.beginPath();
        g.moveTo(-34, 0);
        g.quadraticCurveTo(-32, -34, -4, -36);
        g.quadraticCurveTo(20, -32, 30, -13);
        g.lineTo(36, 0);
        g.lineTo(30, 13);
        g.quadraticCurveTo(20, 32, -4, 36);
        g.quadraticCurveTo(-32, 34, -34, 0);
        g.closePath();
        Fk(g, lin(g, 0, -36, 0, 36, W.c[4], W.c[3], W.c[2], W.c[1], W.c[0]), 1.4);
        /* crowned brow plate */ g.beginPath();
        g.moveTo(-32, 0);
        g.quadraticCurveTo(-26, -17, -6, -15);
        g.quadraticCurveTo(16, -14, 33, 0);
        g.quadraticCurveTo(16, 14, -6, 15);
        g.quadraticCurveTo(-26, 17, -32, 0);
        g.closePath();
        Fk(g, lin(g, 0, -15, 0, 15, W.plate[0], W.plate[1], W.plate[2]), 1.3);
        g.strokeStyle = Au;
        g.lineWidth = 2;
        g.beginPath();
        g.moveTo(-27, 0);
        g.quadraticCurveTo(-22, -12, -6, -11);
        g.quadraticCurveTo(12, -10, 27, 0);
        g.quadraticCurveTo(12, 10, -6, 11);
        g.quadraticCurveTo(-22, 12, -27, 0);
        g.stroke();
        g.lineWidth = 1.4;
        for (const s of [-1, 1]) {
          g.beginPath();
          g.moveTo(4, s * 2);
          g.bezierCurveTo(14, s * 2, 14, s * 8, 6, s * 7);
          g.moveTo(-18, s * 2);
          g.bezierCurveTo(-24, s * 3, -20, s * 9, -14, s * 7);
          g.stroke();
        }
        g.beginPath();
        g.ellipse(-7, 0, 7, 5.6, 0, 0, TAU);
        Fk(g, lin(g, 0, -6, 0, 6, "#ffffff", W.gem, mixHex(W.gem, INK, 0.35)), 1.2);
        [-1, 1].forEach((s) => {
          g.beginPath();
          g.ellipse(14, s * 20, 9.4, 7, s * 0.24, 0, TAU);
          Fk(g, "#fffdf0", 1.2);
          g.fillStyle = W.eye;
          g.beginPath();
          g.ellipse(16, s * 20, 6, 5.8, 0, 0, TAU);
          g.fill();
          g.fillStyle = INK;
          g.beginPath();
          g.ellipse(17, s * 20, 2, 5, 0, 0, TAU);
          g.fill();
          g.fillStyle = "#fff";
          g.beginPath();
          g.arc(13, s * 20 - 2.4, 1.8, 0, TAU);
          g.fill();
          g.strokeStyle = INK;
          g.lineWidth = 3;
          g.beginPath();
          g.moveTo(2, s * 14);
          g.quadraticCurveTo(14, s * 11.6, 25, s * 15.4);
          g.stroke();
        });
        void q;
      },
      fin
    );
  });

/* ---- The Rift Tyrant: a hollow king in parade armour, with two floating gauntlets ---- */
const tyrantPart = (part, skin = "") =>
  Art.get("ty" + part + skin, () => {
    const Iv = ["#ffffff", "#f6edda", "#d6c4b4", "#a48ca4"],
      Pu = skin ? ["#c8ece4", "#78bcb0", "#447a78"] : ["#d4bce8", "#a486c6", "#6f5496"],
      Au = ["#fff0b8", "#e6b85c", "#a87a3a"],
      fin = { rim: SUN, rimA: 0.45, line: INK, lineW: 1, grain: 0.45, ao: 0.14 },
      q = seeded(77);
    void q;
    const scroll = (g, x, y, s, k = 1) => {
      g.strokeStyle = Au[1];
      g.lineWidth = 2;
      g.beginPath();
      g.moveTo(x, y);
      g.bezierCurveTo(x + s * 14 * k, y - 4 * k, x + s * 16 * k, y - 18 * k, x + s * 5 * k, y - 17 * k);
      g.bezierCurveTo(x - s * 2 * k, y - 16 * k, x + s * 1 * k, y - 9 * k, x + s * 6 * k, y - 11 * k);
      g.stroke();
    };
    if (part === "body")
      return Art.bake(
        200,
        200,
        100,
        178,
        (g) => {
          g.beginPath();
          g.moveTo(-34, -84);
          g.quadraticCurveTo(-52, -40, -48, -4);
          [-40, -28, -14, 0, 14, 28, 40, 48].forEach((x, i, A) => {
            const p = i ? A[i - 1] : -48;
            g.quadraticCurveTo((p + x) / 2, 9, x, -4);
          });
          g.quadraticCurveTo(52, -42, 34, -84);
          g.closePath();
          Fk(g, lin(g, 0, -84, 0, 6, Pu[0], Pu[1], Pu[2]), 1.4);
          g.strokeStyle = Au[1];
          g.lineWidth = 2.6;
          g.beginPath();
          g.moveTo(-46, -9);
          [-40, -28, -14, 0, 14, 28, 40, 47].forEach((x, i, A) => {
            const p = i ? A[i - 1] : -46;
            g.quadraticCurveTo((p + x) / 2, 3, x, -9);
          });
          g.stroke();
          g.strokeStyle = rgba(Pu[2], 0.7);
          g.lineWidth = 2;
          [-24, -8, 8, 24].forEach((x) => {
            g.beginPath();
            g.moveTo(x * 0.7, -76);
            g.quadraticCurveTo(x * 1.2, -40, x * 1.4, -12);
            g.stroke();
          });
          g.beginPath();
          g.moveTo(-11, -74);
          g.lineTo(11, -74);
          g.lineTo(14, -18);
          g.lineTo(0, -8);
          g.lineTo(-14, -18);
          g.closePath();
          Fk(g, Iv[1], 1.3);
          scroll(g, 0, -30, 1, 0.8);
          scroll(g, 0, -30, -1, 0.8);
          scroll(g, 0, -50, 1, 0.7);
          scroll(g, 0, -50, -1, 0.7);
          g.beginPath();
          g.moveTo(-46, -128);
          g.quadraticCurveTo(0, -148, 46, -128);
          g.quadraticCurveTo(44, -96, 28, -72);
          g.quadraticCurveTo(0, -60, -28, -72);
          g.quadraticCurveTo(-44, -96, -46, -128);
          g.closePath();
          Fk(g, lin(g, -44, -140, 40, -70, Iv[0], Iv[1], Iv[2], Iv[3]), 1.5);
          scroll(g, -8, -80, -1, 1.4);
          scroll(g, 8, -80, 1, 1.4);
          g.strokeStyle = Au[1];
          g.lineWidth = 3;
          g.beginPath();
          g.moveTo(-40, -124);
          g.quadraticCurveTo(0, -96, 40, -124);
          g.moveTo(-26, -76);
          g.quadraticCurveTo(0, -66, 26, -76);
          g.stroke();
          g.beginPath();
          g.arc(0, -108, 14, 0, TAU);
          Fk(g, lin(g, 0, -122, 0, -94, ...Au), 1.3);
          const c = g.createRadialGradient(-3, -111, 1, 0, -108, 10);
          c.addColorStop(0, "#ffffff");
          c.addColorStop(0.5, "#f6c4ee");
          c.addColorStop(1, "#b07ac8");
          g.beginPath();
          g.arc(0, -108, 9.6, 0, TAU);
          Fk(g, c, 1.1);
          [-1, 1].forEach((s) => {
            for (let i = 2; i >= 0; i--) {
              g.beginPath();
              g.ellipse(s * (52 + i * 6), -130 + i * 12, 27 - i * 3, 16, s * 0.4, 0, TAU);
              Fk(g, lin(g, s * 30, -146, s * 74, -106, s < 0 ? Iv[0] : Iv[1], Iv[2], Iv[3]), 1.3);
              g.strokeStyle = Au[1];
              g.lineWidth = 2.2;
              g.beginPath();
              g.ellipse(s * (52 + i * 6), -130 + i * 12, 22 - i * 3, 12, s * 0.4, 0, TAU);
              g.stroke();
            }
            g.beginPath();
            g.moveTo(s * 54, -142);
            g.quadraticCurveTo(s * 64, -164, s * 88, -168);
            g.quadraticCurveTo(s * 80, -150, s * 72, -134);
            g.closePath();
            Fk(g, lin(g, 0, -168, 0, -134, ...Au), 1.2);
          });
        },
        fin
      );
    if (part === "head")
      return Art.bake(
        130,
        124,
        65,
        92,
        (g) => {
          [-1, 1].forEach((s) => {
            g.beginPath();
            g.moveTo(s * 11, -18);
            g.bezierCurveTo(s * 42, -20, s * 52, -44, s * 34, -72);
            g.bezierCurveTo(s * 40, -46, s * 28, -32, s * 6, -30);
            g.closePath();
            Fk(g, lin(g, 0, 0, s * 40, -60, "#c8a884", "#fff6e0"), 1.3);
          });
          g.beginPath();
          g.moveTo(-20, -10);
          g.quadraticCurveTo(-20, -37, 0, -38);
          g.quadraticCurveTo(20, -37, 20, -10);
          g.quadraticCurveTo(18, 6, 12, 13);
          g.quadraticCurveTo(0, 23, -12, 13);
          g.quadraticCurveTo(-18, 6, -20, -10);
          g.closePath();
          Fk(g, lin(g, -20, -34, 20, 20, Iv[0], Iv[1], Iv[2], Iv[3]), 1.5);
          g.strokeStyle = Au[1];
          g.lineWidth = 2;
          g.beginPath();
          g.moveTo(0, -24);
          g.lineTo(0, 0);
          g.moveTo(-15, 4);
          g.quadraticCurveTo(-9, 14, 0, 16);
          g.quadraticCurveTo(9, 14, 15, 4);
          g.stroke();
          g.fillStyle = "#4a3064";
          for (const s of [-1, 1]) {
            g.beginPath();
            g.moveTo(s * 15, -12);
            g.quadraticCurveTo(s * 8, -13, s * 3, -5);
            g.quadraticCurveTo(s * 7, 1, s * 14, -4);
            g.closePath();
            g.fill();
          }
          g.fillStyle = "#ffd0f2";
          for (const s of [-1, 1]) {
            g.beginPath();
            g.ellipse(s * 8.6, -6, 3.4, 2.4, s * 0.5, 0, TAU);
            g.fill();
          }
          g.fillStyle = "#4a3064";
          for (let i = -2; i <= 2; i++) {
            rr(g, i * 3.6 - 1, 5, 2, 7 - Math.abs(i), 1);
            g.fill();
          }
          g.beginPath();
          g.moveTo(-21, -24);
          g.lineTo(-24, -44);
          g.lineTo(-13, -35);
          g.lineTo(-9, -52);
          g.lineTo(0, -37);
          g.lineTo(9, -52);
          g.lineTo(13, -35);
          g.lineTo(24, -44);
          g.lineTo(21, -24);
          g.quadraticCurveTo(0, -33, -21, -24);
          g.closePath();
          Fk(g, lin(g, 0, -52, 0, -24, ...Au), 1.4);
          for (const [x, y, c] of [
            [-24, -45, "#f6c4ee"],
            [-9, -53, "#c8f2ff"],
            [9, -53, "#c8f2ff"],
            [24, -45, "#f6c4ee"],
            [0, -33, "#ff9ab0"],
          ]) {
            g.beginPath();
            g.arc(x, y, 2.7, 0, TAU);
            Fk(g, c, 0.9);
          }
        },
        fin
      );
    if (part === "hand")
      return Art.bake(
        96,
        100,
        48,
        50,
        (g) => {
          for (let i = 0; i < 4; i++) {
            const x = -19 + i * 12.6;
            rr(g, x - 6, 12, 12, 24, 5.4);
            Fk(g, lin(g, x - 6, 0, x + 6, 0, Iv[0], Iv[1], Iv[2]), 1.2);
            g.strokeStyle = Au[1];
            g.lineWidth = 2;
            g.beginPath();
            g.moveTo(x - 5, 23);
            g.lineTo(x + 5, 23);
            g.stroke();
            g.beginPath();
            g.moveTo(x - 4, 34);
            g.lineTo(x, 44);
            g.lineTo(x + 4, 34);
            g.closePath();
            Fk(g, Au[1], 1);
          }
          g.save();
          g.translate(28, 2);
          g.rotate(-0.6);
          rr(g, -6, -4, 12, 22, 5.4);
          Fk(g, lin(g, -6, 0, 6, 0, Iv[0], Iv[2]), 1.2);
          g.restore();
          g.beginPath();
          g.moveTo(-26, 16);
          g.quadraticCurveTo(-30, -14, -18, -28);
          g.lineTo(18, -28);
          g.quadraticCurveTo(30, -14, 26, 16);
          g.quadraticCurveTo(0, 24, -26, 16);
          g.closePath();
          Fk(g, lin(g, -26, -20, 26, 16, Iv[0], Iv[1], Iv[2], Iv[3]), 1.4);
          scroll(g, -4, 8, -1, 1);
          scroll(g, 4, 8, 1, 1);
          g.beginPath();
          g.ellipse(0, -6, 7, 6, 0, 0, TAU);
          Fk(g, "#e6aee6", 1.1);
          rr(g, -23, -39, 46, 13, 5);
          Fk(g, lin(g, 0, -39, 0, -26, ...Au), 1.3);
        },
        fin
      );
    /* halo of crown rays */
    return Art.bake(
      180,
      180,
      90,
      90,
      (g) => {
        for (let i = 0; i < 16; i++) {
          g.save();
          g.rotate((i / 16) * TAU);
          const l = i % 2 ? 70 : 84;
          g.beginPath();
          g.moveTo(-5, -56);
          g.quadraticCurveTo(-3, -l * 0.86, 0, -l);
          g.quadraticCurveTo(3, -l * 0.86, 5, -56);
          g.closePath();
          Fk(g, lin(g, 0, -56, 0, -l, Au[1], Au[0]), 1.1);
          g.restore();
        }
        g.strokeStyle = INK;
        g.lineWidth = 9;
        g.beginPath();
        g.arc(0, 0, 55, 0, TAU);
        g.stroke();
        g.strokeStyle = Au[1];
        g.lineWidth = 7;
        g.stroke();
        g.strokeStyle = Au[0];
        g.lineWidth = 1.8;
        g.beginPath();
        g.arc(0, 0, 57, 2.4, 5);
        g.stroke();
        for (let i = 0; i < 8; i++) {
          const a = (i / 8) * TAU;
          g.beginPath();
          g.arc(Math.cos(a) * 55, Math.sin(a) * 55, 4.6, 0, TAU);
          Fk(g, i % 2 ? "#f6c4ee" : "#fffaf0", 1);
        }
      },
      { rim: SUN, rimA: 0.4, line: INK, lineW: 1, grain: 0.4 }
    );
  });

/* ---- Icons: drawn at 64 units, cached as data URLs for the React UI ---- */
const ICON_BG = {
  scroll: "#c08a5a",
  card: "#8f62b8",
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
  if (glowDot.off) return;
  a *= 0.7;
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
  oridecon(g) {
    [
      [22, 40, -0.35, 26, 8],
      [42, 42, 0.4, 24, 8],
      [32, 48, 0.02, 40, 11],
    ].forEach(([x, y, a, l, w]) => crystalShape(g, x, y + 8, a, l, w, ["#2f4f8a", "#4a78b8", "#7faee0", "#c4e2fa", "#ffffff"]));
  },
  elunium(g) {
    facet(g, seeded(12), 31, 38, 23, 19, ["#8a6a34", "#b8924c", "#e0bd72", "#f6e0a4", "#fffbe6"], 9, 0.9);
    facet(g, seeded(13), 45, 24, 11, 10, ["#b8924c", "#e0bd72", "#f6e0a4", "#fffbe6", "#ffffff"], 7, 0.9);
  },
  enriched(g) {
    glowDot(g, 32, 34, 28, "#a8e070", 0.8);
    g.fillStyle = "#5f9a3a";
    g.beginPath();
    g.arc(32, 38, 18, 0, TAU);
    g.fill();
    g.fillStyle = "#c4ea8c";
    g.beginPath();
    g.arc(27, 33, 8, 0, TAU);
    g.fill();
    g.strokeStyle = "#fffbe6";
    g.lineWidth = 4;
    g.beginPath();
    g.moveTo(32, 30);
    g.lineTo(32, 46);
    g.moveTo(24, 38);
    g.lineTo(40, 38);
    g.stroke();
    g.fillStyle = "#e6b85c";
    g.fillRect(25, 12, 14, 9);
  },
  hd(g) {
    g.fillStyle = "#a05a9a";
    g.beginPath();
    g.moveTo(32, 8);
    g.lineTo(52, 16);
    g.quadraticCurveTo(52, 44, 32, 58);
    g.quadraticCurveTo(12, 44, 12, 16);
    g.closePath();
    g.fill();
    g.fillStyle = "#e8b4dc";
    g.beginPath();
    g.moveTo(32, 15);
    g.lineTo(45, 21);
    g.quadraticCurveTo(45, 40, 32, 50);
    g.closePath();
    g.fill();
    g.fillStyle = "#fffbe6";
    poly(g, [32, 22, 39, 32, 32, 42, 25, 32]);
    g.fill();
  },
  scroll(g) {
    g.fillStyle = "#e9d3a0";
    g.strokeStyle = "#8a5f2c";
    g.lineWidth = 2.4;
    g.beginPath();
    g.moveTo(17, 14);
    g.lineTo(47, 14);
    g.quadraticCurveTo(43, 32, 47, 50);
    g.lineTo(17, 50);
    g.quadraticCurveTo(21, 32, 17, 14);
    g.fill();
    g.stroke();
    g.fillStyle = "#c08a4a";
    for (const y of [10, 48]) {
      g.beginPath();
      g.ellipse(32, y + 3, 19, 5, 0, 0, TAU);
      g.fill();
      g.stroke();
    }
    g.strokeStyle = "#a8322a";
    g.lineWidth = 4.4;
    g.beginPath();
    g.moveTo(25, 39);
    g.lineTo(37, 27);
    g.stroke();
    g.fillStyle = "#6a4a34";
    poly(g, [31, 21, 41, 23, 43, 33, 38, 32, 33, 27]);
    g.fill();
  },
  card(g) {
    glowDot(g, 32, 32, 30, "#ffe08a", 0.7);
    g.fillStyle = "#b98334";
    g.fillRect(16, 7, 32, 50);
    g.fillStyle = "#fff6da";
    g.fillRect(19, 10, 26, 44);
    g.fillStyle = "#8f62b8";
    g.fillRect(21, 13, 22, 24);
    g.fillStyle = "#ffe08a";
    poly(g, [32, 15, 36, 23, 42, 25, 36, 28, 32, 36, 28, 28, 22, 25, 28, 23]);
    g.fill();
    g.fillStyle = "#c8994e";
    g.fillRect(22, 42, 20, 3);
    g.fillRect(25, 48, 14, 3);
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
/* Glyph on a sunlit wash, with the same sepia outline as the world. */
const iconCanvas = (key, look) =>
  Art.get("ic" + key + (look || ""), () => {
    const n = 96,
      c = mkCanvas(n, n),
      g = c.getContext("2d"),
      L = look ? { ...L0, glow: look, trim: mixHex(look, "#ffe9b8", 0.55) } : L0;
    g.scale(1.5, 1.5);
    g.lineJoin = g.lineCap = "round";
    if (ICON_BG[key]) {
      const b = ICON_BG[key],
        w = g.createRadialGradient(28, 22, 4, 32, 34, 48);
      w.addColorStop(0, mixHex(b, "#ffeec8", 0.72));
      w.addColorStop(0.55, mixHex(b, "#e8b884", 0.36));
      w.addColorStop(1, mixHex(b, "#4a2f3a", 0.35));
      g.fillStyle = w;
      g.fillRect(0, 0, 64, 64);
      g.globalCompositeOperation = "soft-light";
      g.globalAlpha = 0.6;
      g.drawImage(bristleTile(), 0, 0, 64, 64);
      g.globalAlpha = 1;
      g.globalCompositeOperation = "source-over";
      g.strokeStyle = "rgba(255,240,200,.5)";
      g.lineWidth = 1.4;
      g.strokeRect(2.6, 2.6, 58.8, 58.8);
    }
    g.save();
    ICONS[key](g, L);
    g.restore();
    glowDot.off = true;
    const t = mkCanvas(n, n),
      k = t.getContext("2d");
    k.scale(1.5, 1.5);
    k.lineJoin = k.lineCap = "round";
    k.save();
    ICONS[key](k, L);
    k.restore();
    glowDot.off = false;
    Art.finish(t, 1.5, { line: INK, lineW: 1.1, rim: SUN, rimA: 0.4, grain: 0.25 });
    g.globalAlpha = 1;
    g.drawImage(t, 0, 0, 64, 64);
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
      [122, 146, 96],
      [156, 174, 112],
      [196, 200, 134],
    ],
    d: [214, 192, 148],
    amb: [1, 1, 0.98],
    fog: "#fff0c0",
    mote: "#ffeeb0",
  },
  ash: {
    g: [
      [178, 124, 88],
      [206, 156, 108],
      [230, 190, 136],
    ],
    d: [232, 202, 154],
    amb: [1, 0.96, 0.9],
    fog: "#ffd9a0",
    mote: "#ffcf8a",
  },
  cavern: {
    g: [
      [138, 128, 176],
      [166, 156, 200],
      [200, 190, 220],
    ],
    d: [220, 208, 224],
    amb: [0.9, 0.86, 0.98],
    fog: "#efe0ff",
    mote: "#fff0ff",
  },
  hub: {
    g: [
      [140, 160, 100],
      [172, 184, 116],
      [206, 206, 140],
    ],
    d: [222, 204, 164],
    amb: [1, 0.99, 0.95],
    fog: "#ffeab8",
    mote: "#ffe9a8",
  },
  rift: {
    g: [
      [150, 126, 166],
      [180, 156, 190],
      [210, 190, 212],
    ],
    d: [222, 204, 220],
    amb: [0.92, 0.86, 0.97],
    fog: "#f4dcff",
    mote: "#ffe6ff",
  },
};
/* Road and plaza stone by region: shades, then grout. */
const COBBLE = {
  woods: ["#d8cdb0", "#e6dcc2", "#c9bd9f", "#dcd3bd"],
  hub: ["#e4d9bd", "#f1e8d0", "#d3c6a6", "#e9dcc6"],
  ash: ["#e8cba0", "#f3ddb6", "#d6b184", "#e6c6a4"],
  cavern: ["#d9d0e4", "#eae3f0", "#c4b8d6", "#e0d5e2"],
  rift: ["#ded2e4", "#efe6f0", "#cabbd6", "#e4d6dc"],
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
      P("goddess", w.x + 46, w.y - 20, 0);
      P("lantern", w.x - 50, w.y + 8, 0);
      P("planter", w.x + 84, w.y + 2, 0);
      P("planter", w.x + 8, w.y - 34, 1);
    }
    /* town dressing and wayside ruins */
    P("arch", onRoad("cavern", 812).x, onRoad("cavern", 812).y, 0);
    for (const [x, y, v] of [
      [-168, -96, 0],
      [168, -96, 1],
      [-176, 96, 1],
      [182, 118, 0],
      [252, -262, 0],
      [-92, 398, 1],
      [172, 398, 0],
      [-404, -40, 0],
      [330, -44, 1],
    ])
      P("planter", x, y, v);
    for (const [x, y] of [
      [-168, -372],
      [-372, -372],
      [572, -392],
      [366, -392],
      [-456, 90],
      [-664, 92],
      [-212, 470],
      [-118, 566],
      [300, 470],
    ])
      P("fence", x, y);
    for (const z of ZONE_KEYS) {
      const p = onRoad(z, 610, z === "cavern" ? 92 : -92);
      P("sign", p.x, p.y, 0, z === "woods");
    }
    for (const [z, rr0, off, f] of [
      ["woods", 1720, 210, 0],
      ["woods", 2700, -230, 1],
      ["ash", 1640, -220, 0],
      ["ash", 2900, 230, 1],
      ["cavern", 1700, 230, 1],
      ["cavern", 2800, -230, 0],
      ["woods", 3260, 220, 0],
      ["ash", 3300, -220, 0],
      ["cavern", 3300, 220, 1],
    ]) {
      const p = onRoad(z, rr0, off);
      if (this.solid(p.x, p.y) > 130) {
        P("arch", p.x, p.y, 1, f);
        P("pillar", p.x - 140, p.y + 24, 1);
        P("pillar", p.x + 134, p.y - 20, 0);
      }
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
      if (def.legs) for (const [lx, lr] of def.legs) this.addCollider({ x: o.x + lx, y: o.y, r: lr });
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
    const put = c.props.filter((o) => o.t === "arch" || o.t === "goddess").map((o) => [o.x, o.y, 90]),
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
            col: f.kind === "lava" ? "#ffb45a" : "#e8fbff",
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
    const J = this.job && this.job.key === key ? this.job.it : this.paint(cx, cy);
    if (this.job && this.job.key === key) this.job = null;
    let n = J.next();
    while (!n.done) n = J.next();
    return this.keepGround(key, n.value);
  }
  /* Paint ahead in small slices, so walking never waits for a whole tile. */
  groundAhead(cx, cy, ms) {
    const J = this.job || (this.job = { key: cx * 8191 + cy, it: this.paint(cx, cy) }),
      t0 = performance.now();
    if (this.ground.has(J.key)) {
      this.job = null;
      return;
    }
    do {
      const n = J.it.next();
      if (n.done) {
        this.job = null;
        this.keepGround(J.key, n.value);
        return;
      }
    } while (performance.now() - t0 < ms);
  }
  keepGround(key, g) {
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
  *paint(cx, cy) {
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
    yield;
    const c = mkCanvas(W, H),
      g = c.getContext("2d");
    /* 1. colour field, sampled every 8 units with a border so chunks join seamlessly */
    const n = CHUNK / 8 + 2,
      id = g.createImageData(n, n),
      px = id.data,
      B = {},
      kinds = this.kind === "rift" ? ["rift"] : ["hub", "woods", "ash", "cavern"],
      th = this.kind === "rift" ? TINT[this.theme] : null;
    for (let j = 0; j < n; j++) {
      if (j % 6 === 5) yield;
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
            v = lerp(v, d[ch] * (0.86 + fine * 0.2), dirt * 0.8);
            if (ch === 0) R0 += v * w;
            else if (ch === 1) G0 += v * w;
            else B0 += v * w;
          }
        }
        const s = this.land(x, y),
          q0 = 0.84 + 0.16 * smooth(0, 60, s),
          o = (j * n + i) * 4;
        px[o] = R0 * q0;
        px[o + 1] = G0 * q0;
        px[o + 2] = B0 * q0;
        px[o + 3] = 255;
      }
    }
    const lo = mkCanvas(n, n);
    lo.getContext("2d").putImageData(id, 0, 0);
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = "high";
    const cell = W / (CHUNK / 8),
      cellY = H / (CHUNK / 8);
    g.drawImage(lo, -cell, -cellY, cell * n, cellY * n);
    yield;
    /* 2. brush strokes, then canvas grain */
    g.setTransform(rs, 0, 0, rs, -X * rs, -Y * TILT * rs);
    this.strokes(g, X, Y, B);
    g.setTransform(1, 0, 0, 1, 0, 0);
    yield;
    {
      const t = bristleTile(),
        z = 168 * rs;
      g.globalCompositeOperation = "soft-light";
      g.globalAlpha = 0.42;
      const x0 = -(((X * rs) % z) + z) % z,
        y0 = -(((Y * TILT * rs) % z) + z) % z;
      for (let y = y0; y < H; y += z) for (let x = x0; x < W; x += z) g.drawImage(t, x, y, z + 0.6, z + 0.6);
    }
    g.globalCompositeOperation = "overlay";
    g.globalAlpha = 0.2;
    const gr = grainTile();
    g.drawImage(gr, 0, 0, W / 2, H / 2);
    g.drawImage(gr, W / 2, 0, W / 2, H / 2);
    g.drawImage(gr, 0, H / 2, W / 2, H / 2);
    g.drawImage(gr, W / 2, H / 2, W / 2, H / 2);
    g.globalAlpha = 1;
    g.globalCompositeOperation = "source-over";
    /* 3. details, in ground space */ yield;
    g.setTransform(rs, 0, 0, rs, -X * rs, -Y * TILT * rs);
    g.lineCap = "round";
    g.lineJoin = "round";
    if (this.kind === "reach" && hyp(X + 256, Y + 256) < 900) this.plaza(g, X, Y);
    if (this.kind === "rift") this.riftFloor(g, X, Y);
    yield;
    this.slabs(g, X, Y, B);
    yield;
    this.cobbles(g, X, Y, B);
    yield;
    this.liquids(g, X, Y);
    yield;
    this.decals(g, X, Y, B);
    yield;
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
      rg.fillStyle = this.kind === "rift" ? "#fff0fb" : "#fdf6cf";
      rg.fillRect(0, 0, W, H);
      g.globalCompositeOperation = "source-atop";
      g.globalAlpha = 0.75;
      g.drawImage(rim, 0, 0);
      g.globalAlpha = 1;
      yield;
      const cl = mkCanvas(W, H),
        cg = cl.getContext("2d"),
        z = this.kind === "rift" ? "rift" : this.zoneAt(X + 256, Y + 256),
        T0 = { woods: [168, 142, 108], hub: [168, 142, 108], ash: [190, 124, 88], cavern: [150, 134, 180], rift: [168, 144, 184] }[z],
        bands = 15,
        tn = mkCanvas(W, H + off + Math.ceil(8 * rs)),
        tg = tn.getContext("2d");
      for (let i = bands; i >= 1; i--) {
        if (i % 4 === 0) yield;
        const f = i / bands,
          mixC = (ch, sh) => Math.round(lerp(T0[ch] * 1.08, sh, f * 0.72) * (i % 5 === 0 ? 0.93 : 1));
        tg.globalCompositeOperation = "source-over";
        tg.clearRect(0, 0, W, tn.height);
        tg.drawImage(mask, 0, 0);
        tg.globalCompositeOperation = "source-in";
        tg.fillStyle = `rgb(${mixC(0, 122)},${mixC(1, 98)},${mixC(2, 150)})`;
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
        cg.fillStyle = hash2(gx0, 3, 77) < 0.5 ? "rgba(70,48,84,.16)" : "rgba(255,246,220,.17)";
        cg.fillRect(x, 0, w, H);
      }
      if (this.kind === "rift") {
        cg.globalCompositeOperation = "source-atop";
        cg.strokeStyle = "rgba(255,228,170,.6)";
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
  /* Loose directional dabs in the region's own colours. World-seeded, so chunks join. */
  strokes(g, X, Y, B) {
    const S = 46,
      m = 60;
    for (let j = Math.floor((Y - m) / S); j <= Math.floor((Y + CHUNK + m) / S); j++)
      for (let i = Math.floor((X - m) / S); i <= Math.floor((X + CHUNK + m) / S); i++) {
        const cx = (i + 0.5) * S,
          cy = (j + 0.5) * S;
        this.biome(cx, cy, B);
        let b = "rift",
          w0 = 0;
        for (const z in B)
          if (B[z] > w0) {
            w0 = B[z];
            b = z;
          }
        if (this.kind === "rift") b = hash2(i, j, 71) < 0.5 ? "rift" : this.theme;
        const T0 = TINT[b].g,
          flow = vnoise(cx * 0.004, cy * 0.004, 52) * 5 - 1.2,
          big = clamp(fbm(cx * 0.0048, cy * 0.0048, 31, 2) * 1.5 - 0.3, 0, 1);
        for (let k = 0; k < 4; k++) {
          const h = hash2(i * 4 + k, j, 72),
            h2 = hash2(i, j * 4 + k, 73),
            h3 = hash2(i + k * 31, j - k * 17, 74),
            x = (i + h) * S,
            y = (j + h2) * S * TILT,
            t = clamp(big + (h3 - 0.5) * 0.9, 0, 0.999),
            c = T0[Math.floor(t * 3)],
            up = h3 > 0.72 ? 1.09 : h3 < 0.2 ? 0.9 : 1,
            col =
              "#" +
              c
                .map((v) =>
                  Math.min(255, Math.round((v * up) / 6) * 6)
                    .toString(16)
                    .padStart(2, "0")
                )
                .join(""),
            l = 30 + h2 * 40,
            wd = 9 + h * 11;
          g.save();
          g.translate(x, y);
          g.rotate((flow + (h - 0.5) * 0.9) * 0.6);
          g.globalAlpha = 0.2 + h3 * 0.24;
          g.drawImage(brushSpr(col), -l / 2, -wd / 2, l, wd);
          g.restore();
        }
      }
    g.globalAlpha = 1;
  }
  /* Hand-laid stones along the roads, thinning into grass at the edges. */
  cobbles(g, X, Y, B) {
    if (this.kind === "rift") return;
    const S = 21,
      m = 24;
    g.save();
    g.scale(1, TILT);
    g.lineJoin = "round";
    for (let j = Math.floor((Y - m) / S); j <= Math.floor((Y + CHUNK + m) / S); j++)
      for (let i = Math.floor((X - m) / S); i <= Math.floor((X + CHUNK + m) / S); i++) {
        const h = hash2(i, j, 301),
          h2 = hash2(i, j, 302),
          h3 = hash2(i, j, 303),
          x = (i + (j % 2 ? 0.5 : 0) + (h - 0.5) * 0.42) * S,
          y = (j + (h2 - 0.5) * 0.42) * S,
          r = hyp(x, y);
        if (r < 338 && r > 0) continue;
        const rd = this.roadDist(x, y);
        if (rd > 54 || (rd > 27 && h3 < (rd - 27) / 29) || this.land(x, y) < 14 || this.liquid(x, y) < 14) continue;
        this.biome(x, y, B);
        let b = "woods",
          t = h2;
        for (const z of ["hub", "woods", "ash", "cavern"]) {
          t -= B[z];
          if (t <= 0) {
            b = z;
            break;
          }
        }
        const C = COBBLE[b],
          rx = S * (0.43 + h3 * 0.1),
          ry = S * (0.4 + h * 0.12),
          a = (h - 0.5) * 0.7,
          n = 6,
          o = h2 * 6;
        const path = (k, dx, dy) => {
          g.beginPath();
          for (let q = 0; q <= n; q++) {
            const u = o + (q / n) * TAU,
              v = o + ((q + 0.5) / n) * TAU,
              w = 0.92 + hash2(i * 7 + (q % n), j, 304) * 0.18;
            const X1 = x + dx + Math.cos(u + a) * rx * k * w,
              Y1 = y + dy + Math.sin(u + a) * ry * k * w,
              w2 = 0.92 + hash2(i * 7 + ((q + 1) % n), j, 304) * 0.18,
              X2 = x + dx + Math.cos(u + TAU / n + a) * rx * k * w2,
              Y2 = y + dy + Math.sin(u + TAU / n + a) * ry * k * w2;
            void v;
            if (!q) g.moveTo((X1 + X2) / 2, (Y1 + Y2) / 2);
            else g.quadraticCurveTo(X1, Y1, (X1 + X2) / 2, (Y1 + Y2) / 2);
          }
          g.closePath();
        };
        path(1.1, 0.8, 1.9);
        g.fillStyle = rgba(b === "cavern" ? "#6f5f96" : "#8d7452", 0.5);
        g.fill();
        path(1, 0, 0);
        g.fillStyle = C[Math.floor(h3 * 4)];
        g.fill();
        g.strokeStyle = rgba(INK, 0.24);
        g.lineWidth = 1;
        g.stroke();
        path(0.62, -1.4, -2);
        g.fillStyle = "rgba(255,253,238,.42)";
        g.fill();
      }
    g.restore();
  }
  plaza(g, X, Y) {
    g.save();
    g.scale(1, TILT);
    const x1 = X + CHUNK,
      y1 = Y + CHUNK,
      C = COBBLE.hub;
    g.fillStyle = "rgba(150,126,88,.55)";
    g.beginPath();
    g.arc(0, 0, 332, 0, TAU);
    g.fill();
    for (let k = 0; k < 9; k++) {
      const r0 = 66 + k * 30,
        rr1 = r0 + 28,
        N = Math.round((TAU * r0) / 44);
      for (let i = 0; i < N; i++) {
        const h = hash2(k, i, 71),
          h2 = hash2(k, i, 72);
        if (k > 6 && h < (k - 6) * 0.3) continue;
        const a0 = ((i + (k % 2) * 0.5) / N) * TAU + 0.02,
          a1 = a0 + TAU / N - 0.05,
          mx = Math.cos((a0 + a1) / 2) * r0,
          my = Math.sin((a0 + a1) / 2) * r0;
        if (mx < X - 60 || mx > x1 + 60 || my < Y - 60 || my > y1 + 60) continue;
        const accent = k === 3 && i % 2 === 0;
        g.fillStyle = accent ? "#e3b08a" : k === 6 && i % 3 === 0 ? "#c9d0a4" : C[Math.floor(h2 * 4)];
        g.beginPath();
        g.arc(0, 0, rr1 - 1, a0, a1);
        g.arc(0, 0, r0 + 1, a1, a0, true);
        g.closePath();
        g.fill();
        g.strokeStyle = rgba(INK, 0.3);
        g.lineWidth = 1.5;
        g.stroke();
        g.strokeStyle = "rgba(255,254,240,.6)";
        g.lineWidth = 2.4;
        g.beginPath();
        g.arc(0, 0, r0 + 4, a0 + 0.02, a1 - 0.02);
        g.stroke();
        g.fillStyle = rgba(SHADE, 0.05 + h * 0.07);
        g.beginPath();
        g.arc(0, 0, rr1 - 2, a0, a1);
        g.arc(0, 0, rr1 - 9, a1, a0, true);
        g.closePath();
        g.fill();
        if (h > 0.84) {
          g.strokeStyle = rgba(INK, 0.26);
          g.lineWidth = 1.2;
          g.beginPath();
          g.moveTo(mx - 8, my - 9);
          g.lineTo(mx + 3, my + 2);
          g.lineTo(mx + 1, my + 12);
          g.stroke();
        }
        if (h2 < 0.16)
          for (let q = 0; q < 4; q++) {
            const a = lerp(a0, a1, hash2(i, q, k + 7)),
              R1 = rr1 + 0.5;
            g.fillStyle = PAL.moss[1 + (q % 3)];
            g.beginPath();
            g.ellipse(Math.cos(a) * R1, Math.sin(a) * R1, 4, 3, a, 0, TAU);
            g.fill();
          }
      }
    }
    g.globalAlpha = 0.85;
    g.drawImage(Art.rune("#e8b862", 2), -152, -152, 304, 304);
    g.globalAlpha = 1;
    g.restore();
  }
  riftFloor(g, X, Y) {
    g.save();
    g.scale(1, TILT);
    const C = COBBLE.rift.concat(COBBLE[this.theme].slice(0, 2));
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
        const h = hash2(i, len | 0, 3);
        g.save();
        g.translate(x, y);
        g.rotate(a);
        g.fillStyle = C[Math.floor(h * 6)];
        g.fillRect(-15, -47, 30, 94);
        g.strokeStyle = rgba(INK, 0.34);
        g.lineWidth = 2;
        g.strokeRect(-15, -47, 30, 94);
        g.fillStyle = "rgba(255,254,244,.4)";
        g.fillRect(-13, -45, 4, 90);
        g.restore();
      }
    }
    for (const r of this.rooms) {
      if (r.x + r.r < X - 40 || r.x - r.r > X + CHUNK + 40 || r.y + r.r < Y - 40 || r.y - r.r > Y + CHUNK + 40) continue;
      for (let k = 0; k * 44 < r.r - 52; k++) {
        const r0 = 26 + k * 44,
          rr1 = r0 + 41,
          N = Math.max(5, Math.round((TAU * r0) / 74));
        for (let i = 0; i < N; i++) {
          const h = hash2(k + r.i * 9, i, 17),
            a0 = ((i + (k % 2) * 0.5) / N) * TAU,
            a1 = a0 + TAU / N - 3 / r0;
          if (h < 0.1) continue;
          g.globalAlpha = 0.9;
          g.fillStyle = k % 3 === 2 && i % 2 ? "#e9c79a" : C[Math.floor(h * 6)];
          g.beginPath();
          g.arc(r.x, r.y, rr1, a0, a1);
          g.arc(r.x, r.y, r0, a1, a0, true);
          g.closePath();
          g.fill();
          g.strokeStyle = rgba(INK, 0.32);
          g.lineWidth = 2;
          g.stroke();
          g.strokeStyle = "rgba(255,254,244,.5)";
          g.lineWidth = 3;
          g.beginPath();
          g.arc(r.x, r.y, r0 + 4, a0 + 0.02, a1 - 0.02);
          g.stroke();
        }
      }
      g.globalAlpha = 0.8;
      const s = r.boss ? 250 : 130;
      g.drawImage(Art.rune("#d9a8e6", r.i % 3), r.x - s, r.y - s, s * 2, s * 2);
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
        g.fillStyle = h < 0.5 ? `rgba(110,74,112,${0.03 + h * 0.2})` : `rgba(255,248,226,${(h - 0.5) * 0.44})`;
        poly(g, [...a, ...b, ...c, ...d]);
        g.fill();
        g.strokeStyle = rgba(INK, 0.26);
        g.lineWidth = 1.3 + h * 1.3;
        g.stroke();
        g.strokeStyle = B.cavern > B.ash ? "rgba(255,250,255,.45)" : "rgba(255,244,214,.42)";
        g.lineWidth = 1.4;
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
            [24, "rgba(130,70,48,.3)"],
            [15, "#a9603f"],
            [6, "#d57a42"],
            [0, "#f0944a"],
            [-9, "#f9ad58"],
            [-20, "#ffc873"],
            [-33, "#ffe09a"],
          ]
        : [
            [24, "rgba(120,104,72,.28)"],
            [14, "#dcc99a"],
            [5, "#b9c79a"],
            [0, "#8fc0b4"],
            [-10, "#79b4b8"],
            [-24, "#68a4b4"],
            [-38, "#5b95ae"],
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
          g.fillStyle = q() < 0.5 ? "#b9683f" : "#cb7d4a";
          blobPath(g, x, y, w, w * 0.7, q, 0.3, 7);
          g.fill();
          g.strokeStyle = "#fff0b8";
          g.lineWidth = 1.6;
          g.stroke();
        } else if (q() < 0.4) {
          g.fillStyle = q() < 0.5 ? "#7f9f58" : "#a3ba6a";
          g.beginPath();
          g.moveTo(x, y);
          g.ellipse(x, y, w * 0.62, w * 0.55, 0, 0.4, TAU - 0.1);
          g.closePath();
          g.fill();
          ink(g, 1, 0.35);
          if (q() < 0.45) {
            for (let u = 0; u < 7; u++) {
              const a = (u / 7) * TAU;
              g.fillStyle = u % 2 ? "#fff4f0" : "#f6bfcd";
              g.beginPath();
              g.ellipse(x + Math.cos(a) * 3.4, y - 2 + Math.sin(a) * 3.4, 3, 2, a, 0, TAU);
              g.fill();
            }
            g.fillStyle = "#ffe08a";
            g.beginPath();
            g.arc(x, y - 2, 1.8, 0, TAU);
            g.fill();
          }
        } else {
          g.strokeStyle = "rgba(255,255,248,.6)";
          g.lineWidth = 1.8;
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
        const lush = clamp(fbm(i * 0.55, j * 0.55, 88, 2) * 2.1 - 0.35, 0.25, 1.25),
          N = Math.round(19 * lush),
          meadow = hash2(i, j, 515) < 0.4;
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
            } else if (u < 0.67) leaf(g, x, sy, q2);
            else if (u < 0.73) pebble(g, x, sy, 2 + v * 4, q2, b);
            else if (u < (meadow ? 0.95 : 0.81)) flower(g, x, sy, q2, hash2(i, j, 516));
            else clover(g, x, sy, q2);
          } else if (b === "ash") {
            if (u < 0.14) crack(g, x, y, q2, "#ffb45a", v < 0.7);
            else if (u < 0.6) pebble(g, x, sy, 2 + v * 5, q2, b);
            else if (u < 0.8) {
              leaf(g, x, sy, q2, 1);
              if (v > 0.6) tuft(g, x + 5, sy + 2, q2, 2);
            } else if (u < 0.88) {
              g.strokeStyle = "#fff4d8";
              g.lineWidth = 2.4;
              g.beginPath();
              g.moveTo(x - 6, sy);
              g.lineTo(x + 6, sy - 3);
              g.stroke();
              g.fillStyle = "#fff4d8";
              g.beginPath();
              g.arc(x - 7, sy, 2, 0, TAU);
              g.arc(x + 7, sy - 3, 2, 0, TAU);
              g.fill();
            } else tuft(g, x, sy, q2, 2);
          } else {
            if (u < 0.1) crack(g, x, y, q2, v < 0.5 ? "#e6c8ff" : "#d8f6ff", true);
            else if (u < 0.28) shardlet(g, x, sy, q2);
            else if (u < 0.56) pebble(g, x, sy, 2 + v * 5, q2, b);
            else {
              if (v > 0.72) {
                tuft(g, x, sy, q2, 3);
                continue;
              }
              const c = v < 0.36 ? "240,252,255" : "255,226,240";
              for (let e = 0; e < 5; e++) {
                g.fillStyle = `rgba(${c},${0.45 + q2() * 0.5})`;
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
        if (liq < 0) c = this.zoneAt(x, y) === "ash" ? [250, 172, 92] : [116, 176, 186];
        else if (rd < 42 || hyp(x, y) < 300) c = c.map((v, ch) => lerp(v, [246, 234, 206][ch], 0.72));
        const e = 0.72 + 0.28 * smooth(0, 110, l);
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
/* Tapered dry-brush dab, tinted once per colour. */
const brushSpr = (col) =>
  Art.get("brush" + col, () => {
    const c = mkCanvas(96, 32),
      g = c.getContext("2d"),
      q = seeded(col.charCodeAt(2) * 7 + col.charCodeAt(5));
    g.lineCap = "round";
    for (let i = 0; i < 17; i++) {
      const y = 3 + i * 1.6,
        e = Math.abs(i - 8) / 8,
        x0 = 6 + e * 12 + q() * 12,
        x1 = 90 - e * 14 - q() * 18;
      g.strokeStyle = rgba(mixHex(col, q() < 0.5 ? "#fffbe0" : SHADE, q() * 0.2), 0.42 + q() * 0.5);
      g.lineWidth = 1.2 + q() * 1.7;
      g.beginPath();
      g.moveTo(x0, y);
      g.quadraticCurveTo(48, y - 2.4 + q() * 2, x1, y + (q() - 0.5) * 3);
      g.stroke();
    }
    return c;
  });
const TUFT = [
  ["#7f9a4e", "#96ad5a", "#b3c26c", "#d3d888"],
  ["#6f9a78", "#8cb18a", "#a9c79c", "#cfe0b4"],
  ["#b98246", "#d09c56", "#e4b86c", "#f6d890"],
  ["#8f86b8", "#a89fcb", "#c2bade", "#e2dcf0"],
];
const tuft = (g, x, y, q, k) => {
  const P = TUFT[k],
    n = 5 + Math.floor(q() * 4);
  g.fillStyle = rgba(k === 3 ? "#7a6aa0" : "#6f6a48", 0.2);
  g.beginPath();
  g.ellipse(x, y + 0.6, 7, 2.4, 0, 0, TAU);
  g.fill();
  for (let i = 0; i < n; i++) {
    const a = (i / (n - 1) - 0.5) * 1.4 + (q() - 0.5) * 0.3,
      h = 6 + q() * 8,
      bx = x + (i - n / 2) * 1.2,
      tx = x + Math.sin(a) * h,
      ty = y - Math.cos(a) * h;
    g.fillStyle = P[Math.floor(q() * 4)];
    g.beginPath();
    g.moveTo(bx - 1.1, y);
    g.quadraticCurveTo(x + Math.sin(a) * h * 0.35 - 1, y - h * 0.65, tx, ty);
    g.quadraticCurveTo(x + Math.sin(a) * h * 0.45 + 1.2, y - h * 0.55, bx + 1.1, y);
    g.fill();
  }
};
const leaf = (g, x, y, q, k = 0) => {
  const C = k ? ["#d98a3e", "#efb04e", "#c26a3a", "#f7cf78"] : ["#c9a04a", "#dfbf62", "#b78a4a", "#d9825a"];
  for (let i = 0; i < 3 + k * 2; i++) {
    g.save();
    g.translate(x + (q() - 0.5) * 20, y + (q() - 0.5) * 11);
    g.rotate(q() * TAU);
    g.fillStyle = C[Math.floor(q() * 4)];
    g.globalAlpha = 0.9;
    g.beginPath();
    g.moveTo(-3.8, 0);
    g.quadraticCurveTo(0, -2.7, 4.2, 0);
    g.quadraticCurveTo(0, 2.5, -3.8, 0);
    g.fill();
    g.strokeStyle = rgba(INK, 0.28);
    g.lineWidth = 0.6;
    g.beginPath();
    g.moveTo(-3.8, 0);
    g.lineTo(3.4, 0);
    g.stroke();
    g.restore();
  }
  g.globalAlpha = 1;
};
const PEB = { woods: ["#b7ab94", "#e4dac2"], hub: ["#c4b799", "#f0e6cc"], ash: ["#b57a56", "#e8b98a"], cavern: ["#9a8fbe", "#ddd4ec"] };
const pebble = (g, x, y, r, q, b) => {
  const P = PEB[b] || PEB.woods;
  g.fillStyle = rgba(SHADE, 0.32);
  g.beginPath();
  g.ellipse(x + 1, y + r * 0.4, r * 1.25, r * 0.7, 0, 0, TAU);
  g.fill();
  g.fillStyle = P[0];
  blobPath(g, x, y, r * 1.1, r * 0.8, q, 0.2, 7);
  g.fill();
  ink(g, 0.7, 0.35);
  g.fillStyle = P[1];
  g.beginPath();
  g.ellipse(x - r * 0.25, y - r * 0.28, r * 0.6, r * 0.36, -0.3, 0, TAU);
  g.fill();
};
/* Wildflowers grow in drifts of one or two colours. */
const flower = (g, x, y, q, pick0 = q()) => {
  const K = [
      ["#fff8ec", "#f3b84e"],
      ["#f3b6c4", "#fff0b0"],
      ["#c9acdf", "#fff0b0"],
      ["#f8d877", "#c98a3a"],
      ["#a9c8dc", "#fff4c4"],
      ["#ee9a74", "#fff0b0"],
    ],
    c = K[Math.floor(pick0 * 5.99)],
    n = 3 + Math.floor(q() * 3);
  for (let i = 0; i < n; i++) {
    const a = x + (q() - 0.5) * 24,
      b = y + (q() - 0.5) * 12,
      h = 4 + q() * 5,
      d = q() < 0.2 ? K[Math.floor(q() * 6)] : c;
    g.strokeStyle = "#7f9a4e";
    g.lineWidth = 1.1;
    g.beginPath();
    g.moveTo(a, b);
    g.quadraticCurveTo(a + 1, b - h * 0.5, a, b - h);
    g.stroke();
    blossom(g, a, b - h, 2 + q() * 1.1, d[0], d[1]);
  }
};
const clover = (g, x, y, q) => {
  for (let i = 0; i < 16; i++) {
    g.fillStyle = ["#8fa656", "#a9bb66", "#c3cc7c"][Math.floor(q() * 3)];
    const a = x + (q() - 0.5) * 32,
      b = y + (q() - 0.5) * 15,
      r = 1.2 + q();
    g.beginPath();
    g.arc(a - r * 0.7, b, r, 0, TAU);
    g.arc(a + r * 0.7, b, r, 0, TAU);
    g.arc(a, b - r * 0.8, r, 0, TAU);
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
  g.strokeStyle = rgba(INK, 0.34);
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
          84,
          70,
          42,
          56,
          (g) => {
            const q = seeded(8);
            facet(g, q, -3, -15, 24, 21, PAL.stone, 10);
            for (const [x, y, a, l] of [
              [-14, -24, -0.5, 18],
              [-4, -30, -0.1, 24],
              [9, -26, 0.4, 19],
              [15, -14, 0.8, 14],
            ])
              crystalShape(g, x, y, a, l, 4.8, PAL.crys[0]);
            mossOn(g, q, 0, 1, 40, 3, 5);
          },
          FIN.stone
        )
      : Art.bake(
          64,
          64,
          32,
          54,
          (g) => {
            [
              [-11, 1, 0.82],
              [10, 2, 0.78],
              [0, 0, 1.1],
            ].forEach(([x, y, s]) => {
              g.strokeStyle = "#7f9a4e";
              g.lineWidth = 2.6 * s;
              g.beginPath();
              g.moveTo(x, y);
              g.quadraticCurveTo(x - 3, y - 12 * s, x, y - 24 * s);
              g.stroke();
              g.fillStyle = "#a9bb66";
              [-1, 1].forEach((k2) => {
                g.beginPath();
                g.moveTo(x, y - 6 * s);
                g.quadraticCurveTo(x + k2 * 7 * s, y - 14 * s, x + k2 * 10 * s, y - 7 * s);
                g.quadraticCurveTo(x + k2 * 6 * s, y - 3 * s, x, y - 6 * s);
                g.fill();
              });
              for (let i = 0; i < 6; i++) {
                g.save();
                g.translate(x, y - 26 * s);
                g.rotate((i / 6) * TAU);
                g.fillStyle = i % 2 ? "#fbf4ff" : "#cdb2ea";
                g.beginPath();
                g.ellipse(0, -6 * s, 3.8 * s, 6.8 * s, 0, 0, TAU);
                g.fill();
                ink(g, 0.7, 0.4);
                g.restore();
              }
              g.fillStyle = "#ffe38a";
              g.beginPath();
              g.arc(x, y - 26 * s, 3 * s, 0, TAU);
              g.fill();
              ink(g, 0.7, 0.4);
            });
          },
          FIN.woods
        )
  );

/* ============================ 8. PARTICLES AND EFFECTS ===================== */

/* Smoke in this world is dust and dye, so dark colours are lifted toward lavender paper. */
const DUSTY = {},
  dusty = (h) =>
    DUSTY[h] ||
    (DUSTY[h] = mixHex(
      h,
      "#f1e6f2",
      clamp(0.82 - (parseInt(h.slice(1, 3), 16) + parseInt(h.slice(3, 5), 16) + parseInt(h.slice(5, 7), 16)) / 765, 0.12, 0.6)
    ));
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
    const spr = Art.puff(dusty(col));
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
  online: true,
};
const QUALITY = {
  low: {
    dpr: 1,
    rays: 0,
    wash: 0,
    lights: 0,
    fog: 0,
    dens: 0.25,
    sway: 0,
    bloom: 0,
    grass: 0,
    res: 0.8,
    shadow: 0,
    weather: 0,
    parts: 260,
    art: 1.25,
  },
  medium: {
    dpr: 1.25,
    rays: 2,
    wash: 0.55,
    lights: 5,
    fog: 0,
    dens: 0.5,
    sway: 1,
    bloom: 0,
    grass: 0.35,
    res: 1,
    shadow: 0,
    weather: 0,
    parts: 520,
    art: 1.5,
  },
  high: {
    dpr: 2,
    rays: 4,
    wash: 0.85,
    lights: 22,
    fog: 1,
    dens: 1,
    sway: 1,
    bloom: 0,
    grass: 0.7,
    res: 1.4,
    shadow: 1,
    weather: 1,
    parts: 1000,
    art: 2,
  },
  ultra: {
    dpr: 3,
    rays: 6,
    wash: 1,
    lights: 40,
    fog: 3,
    dens: 1.5,
    sway: 1,
    bloom: 1,
    grass: 1,
    res: 2,
    shadow: 1,
    weather: 2,
    parts: 1700,
    art: 3,
  },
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
      card: new Signal(null),
      news: new Signal(null),
      path: new Signal(null),
    };
    this.path = null;
    this.farm = null;
    this.trackId = null;
    this.rates = null;
    this.gmSeen = new Set();
    this.gmGone = new Set();
    this.cardQ = [];
    this.cardOut = [];
    this.newsQ = [];
    this.cardSeen = new Set();
    this.saves = new SaveManager();
    this.saves.onToast = (t) => this.toast(t, "cloud");
    this.saves.onHydrate = (took) => this.hydrated(took);
    this.snd = new Sound(this.set);
    this.fx = new Fx(this.set);
    this.input = new Input(this);
    this.net = new Net(this);
    this.view = new View(this);
    this.gm = { ok: false, god: false, speed: 1, key: null, rates: null };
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
    this.stopFarm();
    this.gmCalm();
    this.path = null;
    this.sig.path.set(null);
    this.trackId = null;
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
    this.stopFarm();
    this.gmCalm();
    this.stopPath();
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
    this.stopPath();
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
    if (this.gm.speed !== 1) this.s.speed *= this.gm.speed;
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
    if (this.tick % 60 === 0) {
      this.gmTick();
      this.farmTick();
    }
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
    const raw = I.moveVec(),
      mv = this.pathVec(raw);
    if (p.autoT > 0) p.autoT -= dt;
    const A =
      p.autoT > 0
        ? { a: p.autoA }
        : this.path || (this.farm && this.farm.hold <= this.time) || this.sig.modal.v || this.sig.card.v
          ? null
          : I.aimVec(p);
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
    /* Behind a window the hero keeps fighting on auto, but takes no input. */
    if (this.input.locked()) return;
    if (this.sig.modal.v || this.sig.card.v) {
      p.buf = null;
      this.autoStep(raw);
      return;
    }
    const want = I.pollCast();
    if (want) p.buf = { ...want, t: 0.22 };
    if (p.buf) {
      p.buf.t -= dt;
      if (this.tryCast(p.buf.i, p.buf.aim)) p.buf = null;
      else if (p.buf.t <= 0) p.buf = null;
    }
    if (!p.buf && I.held(0)) this.tryCast(0);
    else this.autoStep(raw);
    if (I.take("dash")) {
      p.dashBuf = 0.18;
      this.stopPath();
    }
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
    const cd = ab.cd * (ab.basic ? 1 / (1 + this.s.haste / 100) : 1 - this.s.cdr) * (1 - jobMod(c, id, "cd"));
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
  jp(id) {
    return 1 + jobMod(this.c, id, "pow");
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
            c: (fin ? 1.65 : 1) * this.jp("twinfang"),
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
            c: (i === (n - 1) / 2 ? 1.75 : 1.31) * this.jp("crescent"),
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
          c: 0.95 * this.jp("bolt"),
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
        this.meteor(tx, ty, 130 * K, 4.2 * this.jp("meteor"), true);
        if (t("twinmeteor"))
          this.after(0.5, () => this.meteor(tx + rnd(-46, 46), ty + rnd(-46, 46), 130 * K, 4.2 * this.jp("meteor"), true));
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
            c: 0.55 * this.jp("knives"),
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
            c: 0.75 * this.jp("fan"),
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
        boom: { r: 88 * this.area(), c: (n > 1 ? 1.4 : 2) * this.jp("fireball"), burn: 0.8, kb: 90, heavy: true },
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
      this.near(p.x, p.y, r + 44, (e) => this.hit(e, { c: 0.7 * (n / 6) * this.jp("tempest"), kind: "phys", kb: 16, quiet: true }));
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
          c: 1.2 * this.jp("tempest"),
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
    this.near(e.x, e.y, 60, (q) => this.hit(q, { c: 1.6 * this.jp("thousand"), kind: "shadow", kb: 10, heavy: true, thousand: true }));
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
    const de = elOf(e),
      em = elMul(s.el || (o.kind === "fire" ? "fire" : o.kind === "shadow" ? "shadow" : o.kind === "arcane" ? "ghost" : "neutral"), de);
    m *= em * (1 + (s.vs[de] || 0) / 100);
    if (em !== 1 && !o.quiet && this.time - (this.elT || -9) > 2.5) {
      this.elT = this.time;
      F.text(e.x, e.y, (e.h || 40) + 26, em > 1 ? "Weak point" : "Resisted", "info");
    }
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
    const c = this.c,
      had = nextJob(c);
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
    if (!had && nextJob(c)) this.toast("Job change ready! Open your character.", "quest");
    this.changed();
    this.net.track();
    this.persist(true);
    this.after(rnd(0.8, 1.6), () => this.react("gz", 3));
  }

  /* ---- player harm ---- */
  hurt(v, src, o = {}) {
    const p = this.p;
    if (!p || p.state === "dead" || this.gm.god) return false;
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
    let d = v * (1 - this.s.dr) * this.s.taken * rnd(0.92, 1.08) * (src ? 1 - Math.min(60, this.s.res[elOf(src)] || 0) / 100 : 1);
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
    this.stopPath();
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
    this.banner(e.name, (e.bd.mvp ? "MVP" : "Rift Tyrant") + `, ${ELEMENTS[elOf(e)].name} property`, "boss");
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
      const L = this.rift
        ? ZONE_MOBS[this.world.theme]
        : ZONE_MOBS[B.zone] || ZONE_MOBS[this.world.zoneAt(e.home.x, e.home.y)] || ZONE_MOBS.woods;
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
      poolK = e.bd.pool ? e.bd.pool : e.type === "thornwyrm" ? "poison" : e.type === "prismwyrm" ? "crystal" : "lava";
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
      /* A board of circles: every other tile goes off, then the rest. */
      case "grid": {
        const X = foe.x,
          Y = foe.y;
        for (let w = 0; w < 2; w++)
          this.after(w * 0.95 * q, () => {
            if (!this.alive(e)) return;
            for (let i = -2; i <= 2; i++)
              for (let j = -2; j <= 2; j++)
                if ((i + j + 4) % 2 === w)
                  A({ shape: "circle", x: X + i * 128, y: Y + j * 128, r: 66, dur: 1.15, dmg: e.dmg * 0.95, boom: e.bd.col });
          });
        e.end = 1.15 * q + 0.95 * q + 0.35;
        break;
      }
      /* Blasts that wind outward from the boss. */
      case "spiral": {
        const n = e.phase === 2 ? 20 : 14,
          X = e.x,
          Y = e.y,
          d = chance(0.5) ? 1 : -1;
        for (let i = 0; i < n; i++)
          this.after(i * 0.09, () => {
            if (!this.alive(e)) return;
            const b = fa + d * i * 0.72,
              l = 70 + i * 21;
            A({ shape: "circle", x: X + Math.cos(b) * l, y: Y + Math.sin(b) * l, r: 72, dur: 1.0, dmg: e.dmg * 0.95, boom: e.bd.col });
          });
        e.end = n * 0.09 + 1.0 * q;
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
    this.banner(e.name.split(",")[0] + " has fallen", e.bd.mvp ? "MVP! Rolling for loot" : "Loot has dropped", "level");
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
    const rn = this.rate(e.boss && e.bd.mvp ? "mvp" : "normal"),
      ro = this.rate("ore");
    if (chance(0.72 * rn) || big > 1) {
      const g = Math.round((4 + L * 2.3) * rnd(0.6, 1.4) * big * gm * (big > 1 ? rn : Math.max(1, 0.72 * rn))),
        n = e.boss ? 9 : e.elite ? 4 : 1;
      for (let i = 0; i < n; i++) this.toss({ kind: "gold", amt: Math.max(1, Math.round(g / n)) }, e.x, e.y);
    }
    const min = e.boss ? 2 : e.elite ? 1 : 0,
      n = this.times(e.boss ? (this.rift ? 1 : 4) : e.elite ? 1.45 : e.def.hp > 2 ? 0.27 : 0.15, rn, e.boss ? 24 : 10);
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
    const nm = this.times(big > 1 ? irnd(3, 7) : 0.09, ro, 300);
    if (nm) this.toss({ kind: "mat", mat: pick(["ore", "herb", "essence"]), amt: nm }, e.x, e.y);
    if (chance(0.05 * rn)) this.toss({ kind: "pot", pot: chance(0.7) ? "hp" : "en", amt: 1 }, e.x, e.y);
    this.cardRoll(e);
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
      const d = hyp(o.x - p.x, o.y - p.y);
      if (o.hold) {
        if (d > 130) o.hold = false;
        else continue;
      }
      const mag = o.kind === "item" ? 58 : 118;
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
          this.toast(`+${o.amt} ${o.pot === "hp" ? "Health potion" : "Elixir"}`, "mat");
          this.changed();
        } else if (o.kind === "card") this.gainCard(o.card);
        else {
          if (c.bag.length >= BAG_SIZE) {
            if (!(o.full > this.time)) this.toast("Your bag is full", "warn");
            o.full = this.time + 4;
            continue;
          }
          this.gain(o.item);
        }
        L.splice(i, 1);
        if (o.gid) this.gmTook(o.gid);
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
    this.mvpTick();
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
          this.toast(`Goddess statue awakened: ${ZONES[k].name}`, "quest");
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
    /* Once, back in town and out of danger: suggest linking an email. */
    if (
      this.saves.own &&
      !this.saves.sandbox &&
      z === "hub" &&
      c.level >= 4 &&
      !c.tips.link &&
      !this.saves.linked() &&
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
    this.toast(`+${fmt(q.gold)} Zeny`, "mat");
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
  questSpot(which) {
    const q = which || (this.trackId && this.questBy(this.trackId)) || this.story() || this.c.bounties[0],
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
            mvp: r.mvp || null,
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
      this.banner("The gate falls", r.mvp ? "The MVP is waiting" : "The Tyrant is waiting", "boss");
      this.snd.play("portal");
      this.fx.shake(0.5);
      const g = this.world.gatePos;
      this.fx.burst(g.x, g.y, 30, 50, "#e07bff", { sp: 300, up: 300, s: 12 });
    }
    this.riftSig();
  },
  finishRift(e) {
    if (this.rift.mvp) {
      this.finishMvp();
      return;
    }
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
    if (it.broken) {
      this.toast("It is broken. Brannoc can repair it.", "warn");
      this.snd.play("deny");
      return;
    }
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
        if (it.slot === s && !it.broken) {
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
      if (!ids.includes(it.id) || it.locked) return true;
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
      if (!ids.includes(it.id) || it.locked) return true;
      g += itemValue(it);
      n++;
      return false;
    });
    if (!n) return;
    c.gold += g;
    this.toast(`Sold ${n} for ${fmt(g)} Zeny`, "mat");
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
    if (c.gold < (cost.gold || 0) || MATS.some((m) => c.mats[m] < (cost[m] || 0))) {
      this.toast("You don't have the materials for that", "warn");
      this.snd.play("deny");
      return false;
    }
    c.gold -= cost.gold || 0;
    for (const m of MATS) c.mats[m] -= cost[m] || 0;
    return true;
  },
  /* One refine attempt. Returns what happened, for the forge to show: ok, none, down or brk. */
  refine(id, cat, roll = R()) {
    const it = this.findItem(id);
    if (!it || it.broken || (it.up || 0) >= MAX_UP) return null;
    const from = it.up || 0,
      o = refineOdds(it, cat);
    if (!this.pay(refineCost(it, cat))) return null;
    const what = roll < o.ok ? "ok" : roll < o.ok + o.brk ? "brk" : roll < o.ok + o.brk + o.down ? "down" : "none",
      to = what === "ok" ? from + 1 : what === "down" ? Math.max(0, from - 1) : from,
      c = this.c;
    if (what === "brk") {
      for (const s of SLOTS) if (c.gear[s] && c.gear[s].id === id) c.gear = { ...c.gear, [s]: null };
      c.bag = [...c.bag.filter((x) => x.id !== id), { ...it, broken: true }];
      this.recalc();
    } else if (to !== from) this.replaceItem({ ...it, up: to });
    if (what === "ok") this.quest("craft", "upgrade", "hub");
    this.act(what === "ok" ? "forge" : "deny", true);
    this.persist(true);
    return { what, from, to, name: it.name };
  },
  /* The least valuable spare copy: same kind of gear, same base, not broken, not worn. */
  repairDup(it) {
    const L = this.c.bag.filter(
        (x) => x.id !== it.id && !x.broken && !x.locked && x.slot === it.slot && x.cls === it.cls && x.base === it.base
      ),
      w = (x) => (x.cards ? x.cards.length * 1e7 : 0) + (x.up || 0) * 1e5 + x.rar * 1e3 + x.ilvl;
    return L.sort((a, b) => w(a) - w(b))[0] || null;
  },
  repair(id, how) {
    const it = this.findItem(id),
      dup = it && how === "dup" ? this.repairDup(it) : null;
    if (!it || !it.broken || (how === "dup" && !dup)) {
      this.snd.play("deny");
      return false;
    }
    if (
      !this.pay({
        gold: repairFee(it),
        ...(how === "scroll" ? { scroll: 1 } : how === "stone" ? { [refineStone(it)]: repairStones(it) } : {}),
      })
    )
      return false;
    const o = { ...it };
    delete o.broken;
    if (dup) this.c.bag = this.c.bag.filter((x) => x !== dup);
    this.replaceItem(o);
    this.toast(`${it.up ? `+${it.up} ` : ""}${it.name} is whole again`, "quest");
    this.act("forge", true);
    return true;
  },
  stonePrice(k) {
    return Math.round(STONE_PRICE[k] * (1 + this.c.level * 0.16));
  },
  buyStone(k, n = 1) {
    if (!this.pay({ gold: this.stonePrice(k) * n })) return;
    this.c.mats[k] += n;
    this.act("gold", true);
  },
  smelt(k) {
    if (!this.pay({ ore: SMELT })) return;
    this.c.mats[k] += 1;
    this.toast(`+1 ${MAT_NAME[k]}`, "mat");
    this.act("forge", true);
  },
  reforge(id, k) {
    const it = this.findItem(id);
    if (!it || it.broken || !it.aff[k] || !this.pay(reforgeCost(it))) return;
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
  /* One tier per press. Health keeps its share of the new maximum; nothing else about the hero changes. */
  changeJob(line) {
    const c = this.c,
      p = this.p,
      n = nextJob(c);
    if (!n || !p || p.state === "dead") return false;
    if (this.combat > 0) {
      this.toast("You can't change jobs while in combat", "warn");
      this.snd.play("deny");
      return false;
    }
    if (n === 1) c.line = line === 1 ? 1 : 0;
    c.job = n;
    this.recalc();
    this.snd.play("level");
    const F = this.fx;
    F.ring(p.x, p.y, 10, 210, 0.9, "#ffd98a", 24);
    F.flash(p.x, p.y, 30, 230, "#ffe6a8", 0.7);
    for (let i = 0; i < 50; i++) F.ember(p.x, p.y, rnd(0, 60), "#ffd98a", { r: 34, up: 3, life: 1.4, s: 9 });
    this.banner(jobName(c), JOB_TIER[n], "level");
    this.changed();
    this.persist(true);
    return true;
  },
  /* Heroes from before job lines pick theirs once. */
  pickLine(line) {
    const c = this.c;
    if (!c.job || c.line === 0 || c.line === 1) return;
    c.line = line === 1 ? 1 : 0;
    this.snd.play("quest");
    this.changed();
    this.persist(true);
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
const MAT_NAME = {
  ore: "Gloamsteel ore",
  herb: "Moonpetal",
  essence: "Essence",
  oridecon: "Oridecon",
  elunium: "Elunium",
  enriched: "Enriched catalyst",
  hd: "HD catalyst",
  scroll: "Repair Scroll",
};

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
    const inScroll = (t) =>
      t && t.closest && t.closest("[data-modal-scroll], .modal-body, .settings-body, .g-scroll, .g-tabs, input, textarea, select");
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
    if (dn && g.sig.card.v) {
      if (c === "Escape") {
        e.preventDefault();
        if (!e.repeat) g.closeCard();
      }
      return;
    }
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
    else if (c === "KeyR") g.setAuto(!g.c.auto);
    else if (c === "KeyG") g.toggleFarm();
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
/* Host lease, in ms. A host confirms its enemy groups every LEASE_SEND. Others stop trusting it when it keeps talking for
   LEASE_GRACE without confirming, when it says nothing for LEASE_SILENT, or LEASE_GONE after it has left. */
const LEASE_SEND = 1000,
  LEASE_GRACE = 2500,
  LEASE_SILENT = 5000,
  LEASE_GONE = 1000,
  LEASE_TURN = 0.8;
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
      if (e && e.puppet === id && !e.boss) {
        e.lease = now;
        this.moveTo(e, x[1], x[2], x[3], now);
      }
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
    if (Array.isArray(p.l)) this.renew(m, S(p.l), now);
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
  /* The host still runs these groups. If it runs fewer enemies than are shown here, the extras are not confirmed. */
  renew(m, rows, now) {
    m.leases = true;
    for (const x of rows) {
      const k = cleanText(x[0], 24),
        L = this.g.enemies.filter((e) => e.gk === k && e.puppet === m.id && !e.dead);
      if (L.length <= num(x[1], 0, 99)) for (const e of L) e.lease = now;
    }
  }
  lapsed(e, h, now) {
    const t = e.lease || 0;
    if (!h) return now - t > LEASE_GONE;
    if (hyp(h.x - e.x, h.y - e.y) >= 2800) return true;
    return !!h.leases && (h.seen - t > LEASE_GRACE || now - t > LEASE_SILENT);
  }
  /* Distance from a player to a group: its camp or its closest member, since enemies chase far from camp. */
  reach(q, L, c) {
    let d = hyp(q.x - c.x, q.y - c.y);
    for (const e of L) d = Math.min(d, hyp(q.x - e.x, q.y - e.y));
    return d;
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
        const d = this.reach(m, L, c);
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
    if (
      !k ||
      (hyp(cx - g.p.x, cy - g.p.y) > KEEP &&
        !x.m.some((r) => Array.isArray(r) && hyp(num(r[4], -9000, 9000) - g.p.x, num(r[5], -9000, 9000) - g.p.y) < SHARE_IN))
    )
      return;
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
      e.lease = now;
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
        e.lease = now;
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
            e.lease = performance.now();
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
      const S = this.sent.get(k),
        L = this.g.enemies.filter((e) => e.gk === k && !e.puppet && !e.dead);
      if (!S || !S.size) continue;
      if (L.length) this.q.n.push(this.packGroup(k, L, this.center(L)));
      else {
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
        e.orphan = 0;
        e.lease = now;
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
  /* Nobody runs these enemies any more: the lowest active id in reach takes the whole group. Everyone ranks the same list, so
     each next id waits one turn longer and only steps in if those before it did not. The lapsed host is not a candidate. */
  orphans() {
    const g = this.g,
      p = g.p,
      now = performance.now(),
      here = new Set(this.mates),
      G = new Map();
    for (const e of g.enemies)
      if (e.puppet && !e.dead) {
        const m = this.peers.get(e.puppet),
          h = m && here.has(m) ? m : null;
        if (!this.lapsed(e, h, now)) {
          e.orphan = 0;
          continue;
        }
        e.orphan = (e.orphan || 0) + 8 / 60;
        if (!G.has(e.gk)) G.set(e.gk, []);
        G.get(e.gk).push(e);
      }
    for (const [k, L] of G) {
      const c = this.center(L);
      if (this.mates.length && this.reach(p, L, c) > SHARE_IN) continue;
      const was = L[0].puppet,
        turn = this.mates.filter((m) => m.id < this.id && m.id !== was && this.reach(m, L, c) < SHARE_IN).length;
      if (L[0].orphan > turn * LEASE_TURN) {
        this.adopt(
          k,
          g.enemies.filter((e) => e.gk === k && e.puppet && !e.dead)
        );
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
    if (!leaving && now - (this.leaseT || 0) > (slow ? 2 : 1) * LEASE_SEND) {
      const l = [];
      for (const [k, L] of this.groups()) {
        const S = this.sent.get(k);
        if (S && S.size) l.push([k, L.length]);
      }
      if (l.length) {
        m.l = l;
        some = true;
        this.leaseT = now;
      }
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
    } else if (p.k === "gm") this.gmTake(p);
    else if (p.k === "gmt") this.gmGoneBy({ id: m.id, g: p.g });
    else if (p.k === "card") this.cardNews({ id: m.id, card: p.card, n: p.n });
    else if (p.k === "engage" && BOSSES[p.boss])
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

/* ---- Auto farm ----
   Hunts one zone by itself: finds monsters, walks to them, fights, drinks, loots and comes back after a death.
   For everyone, in the open world only. It uses what the hero can already do, and it is off again after a reload. */
const FARM_SKILLS = {
  bladeweaver: [
    [4, (f) => f.d < 150],
    [5, (f) => f.near >= 4 || f.big],
    [3, (f) => f.d > 110 && f.d < 330],
    [2, (f) => f.near >= 2 && f.d < 95],
    [1, (f) => f.d < 260],
  ],
  pyromancer: [
    [4, (f) => f.hp < 0.65],
    [5, (f) => f.near >= 4 || f.big],
    [2, (f) => f.d < 150],
    [3, () => true],
    [1, (f) => f.res > 30],
  ],
  shadowstalker: [
    [4, (f) => f.hp < 0.3],
    [5, (f) => f.near >= 4 || f.big],
    [3, (f) => f.near >= 2],
    [1, (f) => f.near >= 2 || f.big],
  ],
};
const FARM_DEFAULT = { zone: "", what: "any", skills: true, pots: true, loot: true, tidy: false, boss: false };
Object.assign(Game.prototype, {
  /* Turns it on with these choices, or changes them while it runs. */
  setFarm(o) {
    const no = (t) => {
      this.toast(t, "warn");
      this.snd.play("deny");
      return false;
    };
    if (!this.c || !this.p) return false;
    if (this.p.state === "dead") return no("You can't do that right now");
    if (this.world.kind !== "reach") return no("Leave the rift first");
    const O = { ...FARM_DEFAULT, ...o };
    if (!ZONE_KEYS.includes(O.zone))
      O.zone = ZONE_KEYS.includes(this.world.zoneAt(this.p.x, this.p.y)) ? this.world.zoneAt(this.p.x, this.p.y) : "woods";
    if (O.what !== "any" && O.what !== "elite" && !ZONE_MOBS[O.zone].includes(O.what)) O.what = "any";
    if (this.gm.ok) this.gmTouch();
    this.stopPath();
    this.input.release();
    this.farm = {
      ...O,
      t: 0,
      kills: 0,
      gold: this.c.gold,
      deaths: [],
      bad: new Map(),
      seen: new Map(),
      goal: null,
      pts: [],
      i: 0,
      at: 0,
      hold: 0,
      x: this.p.x,
      y: this.p.y,
      still: 0,
    };
    this.sig.modal.set(null);
    this.toast(`Auto farm on: ${ZONES[O.zone].name}`, "quest");
    this.farmGo();
    this.changed();
    this.sig.setVer.bump();
    return true;
  },
  /* The button and the G key: stop, go again with the last choices, or ask the first time. */
  toggleFarm() {
    if (this.farm) this.stopFarm();
    else if (this.farmOpt) this.setFarm(this.farmOpt);
    else this.modal("farm");
  },
  /* Travels by goddess statue if that one is awake. Otherwise the hero walks there. */
  farmGo() {
    const F = this.farm,
      z = F.zone,
      open = this.sig.modal.v;
    if (this.world.zoneAt(this.p.x, this.p.y) === z) return;
    if (this.gm.ok) this.gmGo("way:" + z);
    else if (this.c.way && this.c.way[z] && this.combat <= 0) this.travel(z);
    this.sig.modal.set(open);
    F.goal = null;
    F.pts = [];
  },
  stopFarm(why) {
    const F = this.farm;
    if (!F) return;
    this.farm = null;
    this.toast(why || `Auto farm off. ${F.kills} kills, ${fmt(Math.max(0, this.c.gold - F.gold))} Zeny`, "info");
    this.changed();
    this.sig.setVer.bump();
    this.persist(true);
  },
  /* Once a second: get back up, keep room in the bag, and give up if the place is too dangerous. */
  farmTick() {
    const F = this.farm,
      p = this.p;
    if (!F) return;
    if (!p || this.world.kind !== "reach") {
      this.stopFarm();
      return;
    }
    if (p.state === "dead") {
      if (p.st < 2) return;
      F.deaths = F.deaths.filter((t) => this.time - t < 180);
      F.deaths.push(this.time);
      this.respawn();
      if (F.deaths.length >= 5) {
        this.stopFarm("Auto farm stopped: five deaths in three minutes");
        return;
      }
      this.combat = 0;
      this.farmGo();
      return;
    }
    if (F.tidy && this.c.bag.length >= BAG_SIZE - 4) {
      const c = this.c,
        L = c.bag.filter((x) => x.rar <= 1 && !x.locked && !x.cards && !x.broken && !(x.up > 0) && !betterThanWorn(c, x)).map((x) => x.id);
      if (L.length) this.salvage(L);
    }
    this.changed();
  },
  /* What it hunts, plus anything close enough to be a threat. */
  farmWants(e) {
    const F = this.farm;
    if (!this.alive(e) || e.hidden || (F.bad.get(e.id) || 0) > this.time || (e.boss && !F.boss)) return false;
    if (!e.boss && hyp(e.x - this.p.x, e.y - this.p.y) < 150) return true;
    return (e.boss || F.what === "any" || (F.what === "elite" ? e.elite : e.type === F.what)) && this.world.zoneAt(e.x, e.y) === F.zone;
  },
  /* Loot first, then the nearest monster, then the nearest camp that should have some. */
  farmGoal() {
    const F = this.farm,
      p = this.p,
      T = this.time,
      full = this.c.bag.length >= BAG_SIZE;
    let b = null,
      m = 1e9;
    const near = this.enemies.some((e) => this.alive(e) && !e.boss && hyp(e.x - p.x, e.y - p.y) < 130);
    if (F.loot && !near) {
      for (const o of this.items) {
        if (o.t < 0.5 || o.hold || (o.kind === "item" && full) || (F.bad.get(o.id) || 0) > T) continue;
        const d = hyp(o.x - p.x, o.y - p.y);
        if (d < 480 && d < m) {
          m = d;
          b = { k: "loot", id: o.id, o, x: o.x, y: o.y };
        }
      }
      if (b) return b;
    }
    for (const e of this.enemies) {
      if (!this.farmWants(e)) continue;
      const d = hyp(e.x - p.x, e.y - p.y);
      if (d < m && d < 1500) {
        m = d;
        b = { k: "mob", id: e.id, o: e, x: e.x, y: e.y };
      }
    }
    if (b) return b;
    const cx = Math.floor(p.x / CHUNK),
      cy = Math.floor(p.y / CHUNK);
    for (let j = -4; j <= 4; j++)
      for (let i = -4; i <= 4; i++) {
        const k = this.world.chunk(cx + i, cy + j).camp;
        if (!k || k.z !== F.zone) continue;
        const id = "k" + Math.round(k.x) + "." + Math.round(k.y);
        if ((F.seen.get(id) || 0) > T || (F.bad.get(id) || 0) > T) continue;
        const d = hyp(k.x - p.x, k.y - p.y) + Math.max(0, k.until - T) * 120;
        if (d < m) {
          m = d;
          b = { k: "camp", id, o: k, x: k.x, y: k.y };
        }
      }
    if (!b) {
      F.seen.clear();
      const q = onRoad(F.zone, rnd(900, 1900));
      b = { k: "road", id: "r" + Math.floor(q.x), o: q, x: q.x, y: q.y };
    }
    return b;
  },
  farmSkip(sec) {
    const F = this.farm;
    if (F.goal) F.bad.set(F.goal.id, this.time + sec);
    F.goal = null;
    F.pts = [];
    F.still = 0;
    if (F.bad.size > 200) F.bad.clear();
  },
  /* The legs and hands for one step. Moving yourself takes over, and it carries on shortly after you let go. */
  farmVec(raw) {
    const F = this.farm,
      p = this.p,
      s = this.s,
      T = this.time,
      stay = { x: 0, y: 0 };
    if (hyp(raw.x, raw.y) > 0.1 || p.dashBuf > 0) {
      F.hold = T + 1.2;
      F.goal = null;
      F.pts = [];
      return raw;
    }
    if (F.hold > T || this.input.locked() || this.gathering || p.state !== "idle") return stay;
    F.t += STEP;
    if (F.pots && this.combat > 0) {
      if (p.hp < s.hp * 0.45 && p.potQ <= 0 && this.c.pots.hp > 0) this.potion("hp");
      if (F.skills && this.c.cls !== "bladeweaver" && p.res < 18 && p.potE <= 0 && this.c.pots.en > 0) this.potion("en");
    }
    if (F.t - F.at > 0.3) {
      F.at = F.t;
      let g = F.goal;
      const gone = !g || (g.k === "loot" ? !this.items.includes(g.o) : g.k === "mob" ? !this.farmWants(g.o) : true);
      if (gone || (g.k === "mob" && F.t - (g.t || 0) > 2 && hyp(g.o.x - p.x, g.o.y - p.y) > 220)) {
        const n = this.farmGoal();
        if (!g || n.id !== g.id) {
          F.goal = g = { ...n, t: F.t, hp: n.o.hp, hpT: F.t };
          F.pts = [];
          F.still = 0;
          if (g.k === "mob") this.setTarget(g.o);
        }
      }
      g.x = g.o.x;
      g.y = g.o.y;
      if (hyp(p.x - F.x, p.y - F.y) < 8 && !F.fight && p.atk < 0) {
        if (++F.still > 4) {
          this.farmSkip(g.k === "loot" ? 120 : 25);
          F.x = p.x;
          F.y = p.y;
          return stay;
        }
        F.pts = [];
      } else F.still = 0;
      F.x = p.x;
      F.y = p.y;
      if (g.k === "mob") {
        if (g.o.hp < g.hp) {
          g.hp = g.o.hp;
          g.hpT = F.t;
        } else if (F.fight && F.t - g.hpT > 7) {
          this.farmSkip(40);
          return stay;
        }
        if (!F.fight) g.hpT = F.t;
      }
      const G = { x: g.x, y: g.y };
      if (this.clearLine(p, G)) {
        F.pts = [G];
        F.i = 0;
      } else if (!F.pts.length || F.i >= F.pts.length || !F.to || hyp(F.to.x - g.x, F.to.y - g.y) > 90) {
        const L = this.route(p, G);
        if (!L) {
          this.farmSkip(60);
          return stay;
        }
        F.pts = L;
        F.i = 0;
        F.to = G;
      }
      for (let k = Math.min(F.pts.length - 1, F.i + 9); k > F.i; k--)
        if (this.clearLine(p, F.pts[k])) {
          F.i = k;
          break;
        }
    }
    const g = F.goal;
    if (!g) return stay;
    if (g.k === "mob" && this.farmFight(g.o)) return stay;
    F.fight = false;
    if ((g.k === "camp" || g.k === "road") && hyp(g.x - p.x, g.y - p.y) < 90) {
      F.seen.set(g.id, T + 25);
      F.goal = null;
      return stay;
    }
    while (F.i < F.pts.length - 1 && hyp(F.pts[F.i].x - p.x, F.pts[F.i].y - p.y) < 24) F.i++;
    const n = F.pts[F.i];
    if (!n) return stay;
    const dx = n.x - p.x,
      dy = n.y - p.y,
      l = hyp(dx, dy);
    return l < 5 ? stay : { x: dx / l, y: dy / l };
  },
  /* True while standing still to attack; false means keep walking closer. */
  farmFight(e) {
    const F = this.farm,
      p = this.p,
      c = this.c,
      reach = AUTO_REACH[c.cls];
    let d = 1e9,
      x = e.x,
      y = e.y;
    this.parts(e, (ex, ey, r) => {
      const q = hyp(ex - p.x, ey - p.y) - r;
      if (q < d) {
        d = q;
        x = ex;
        y = ey;
      }
      return false;
    });
    const L = F.fight ? reach : reach * 0.8,
      melee = c.cls === "bladeweaver";
    if (d > (melee && F.skills ? 330 : L) || (!melee && !this.clearLine(p, { x, y }) && d > 60)) {
      F.fight = false;
      return false;
    }
    const lead = melee ? 0 : clamp(d / 700, 0, 0.4),
      a = Math.atan2(y + (e.vy || 0) * lead - p.y, x + (e.vx || 0) * lead - p.x);
    if (p.gcd <= 0 && !p.buf && !(p.whirl > 0)) {
      let near = 0;
      for (const q of this.enemies) if (this.alive(q) && hyp(q.x - x, q.y - y) < 190) near++;
      const f = { d, near, big: e.elite || !!e.boss, hp: p.hp / this.s.hp, res: p.res },
        go = (i) => {
          const ab = ABILITIES[CLASSES[c.cls].abilities[i]];
          if (c.level < ab.lvl || p.cds[i] > 0 || p.res < ab.cost) return false;
          p.autoA = a;
          p.autoT = 0.28;
          return this.tryCast(i, { a, k: ab.range ? clamp((d + 12) / ab.range, 0.1, 1) : 1 });
        };
      if (F.skills)
        for (const [i, when] of FARM_SKILLS[c.cls])
          if (when(f) && go(i)) {
            F.fight = d <= L;
            return d <= L;
          }
      if (d <= L) go(0);
    }
    F.fight = d <= L;
    return F.fight;
  },
});
{
  const drop = Game.prototype.drop;
  Game.prototype.drop = function (e) {
    if (this.farm) this.farm.kills++;
    return drop.call(this, e);
  };
}

/* ---- Moving a refine level between items, and salvaging by rarity ---- */
const gearTag = (it) => Object.keys(CARD_TAGS).find((k) => CARD_TAGS[k].slots.includes(it.slot));
/* Grows with the level moved, and with how good the item receiving it is. */
const transferFee = (src, dst) => Math.round(40 * (1 + dst.ilvl * 0.32) * (1 + dst.rar * 0.45) * Math.pow(src.up || 0, 1.35));
/* Why an item can't be used here, or "" if it can. */
const srcBlock = (it) => (it.broken ? "Broken" : !(it.up > 0) ? "+0" : it.locked ? "Locked" : "");
const dstBlock = (it, src) =>
  !src
    ? ""
    : it.id === src.id
      ? "Source"
      : it.broken
        ? "Broken"
        : gearTag(it) !== gearTag(src)
          ? `Not ${CARD_TAGS[gearTag(src)].name.toLowerCase()}`
          : (it.up || 0) >= src.up
            ? `Already +${it.up}`
            : "";
const SALVAGE_RAR = [0, 1, 2, 3],
  SALVAGE_WHY = {
    rarity: "other rarity",
    broken: "broken",
    locked: "locked",
    cards: "with cards",
    refined: "refined",
    better: "better than yours",
    kept: "left out by you",
  };
/* What a batch salvage would do with one bag item: "" means it goes. Worn gear is never in the bag, so it is never here. */
const salvageBlock = (c, it, o) =>
  it.locked
    ? "locked"
    : it.broken
      ? "broken"
      : it.cards && it.cards.length
        ? "cards"
        : !o.rar.includes(it.rar) || !SALVAGE_RAR.includes(it.rar)
          ? "rarity"
          : o.refined && it.up > 0
            ? "refined"
            : o.better && betterThanWorn(c, it)
              ? "better"
              : o.skip && o.skip.includes(it.id)
                ? "kept"
                : "";
const salvageSum = (L) =>
  L.reduce(
    (a, it) => {
      const y = salvageYield(it);
      a.essence += y.essence;
      a.ore += y.ore;
      return a;
    },
    { essence: 0, ore: 0 }
  );
Object.assign(Game.prototype, {
  setLock(id, on) {
    const it = this.findItem(id);
    if (!it) return;
    const o = { ...it };
    if (on) o.locked = true;
    else delete o.locked;
    this.replaceItem(o);
    this.act("click");
  },
  /* Moves the whole level: the source ends at +0, the target ends at the source's level. Cards stay where they are. */
  transferRefine(from, to) {
    const a = this.findItem(from),
      b = this.findItem(to);
    if (!a || !b || srcBlock(a) || dstBlock(b, a)) {
      this.snd.play("deny");
      return null;
    }
    if (!this.pay({ gold: transferFee(a, b) })) return null;
    const up = a.up;
    this.replaceItem({ ...a, up: 0 });
    this.replaceItem({ ...b, up });
    this.toast(`${b.name} is now +${up}`, "quest");
    this.act("forge", true);
    return { up, from: a.name, to: b.name };
  },
  /* Only takes what was shown and is still allowed when it is confirmed. */
  salvageBatch(ids, o) {
    const L = this.c.bag.filter((it) => ids.includes(it.id) && !salvageBlock(this.c, it, o));
    if (!L.length) {
      this.snd.play("deny");
      return 0;
    }
    this.salvage(L.map((x) => x.id));
    this.persist(true);
    return L.length;
  },
});

/* ---- GM: live tools shared with the shard ----
   The passphrase never leaves the GM's device. It proves itself against a salted hash, and it also derives a signing key.
   The page carries only the public half, so every client can check a GM message but only the GM can make one.
   Rates, ground drops, announcements and lair changes from anyone else are ignored. */
const RATE_CATS = { normal: "Normal Drops", ore: "Ores", card: "Cards", mvp: "MVP Drops" },
  RATE_LIFE = 75000,
  GM_FRESH = 300000,
  okRate = (v) => (v === null || v === undefined || !isFinite(+v) ? null : clamp(+v, 0.01, 50));
const rateX = (v) => (v >= 10 ? Math.round(v) : Math.round(v * 100) / 100) + "x",
  rateText = (r) =>
    !r
      ? "1x"
      : [
          rateX(r.all),
          ...Object.keys(RATE_CATS)
            .filter((k) => r[k] !== null && r[k] !== undefined && r[k] !== r.all)
            .map((k) => `${RATE_CATS[k]} ${rateX(r[k])}`),
        ].join(", ");
const b64 = (u) => window.btoa(String.fromCharCode(...new Uint8Array(u))),
  unb64 = (s) => Uint8Array.from(window.atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)),
  GM_ALG = { name: "ECDSA", namedCurve: "P-256" },
  GM_SIG = { name: "ECDSA", hash: "SHA-256" };
/* Any item, built to order. Also used to rebuild items that arrive over the network, so nothing odd gets into a bag. */
function makeGear(o) {
  const cls = CLASSES[o.cls] ? o.cls : "bladeweaver",
    slot = SLOTS.includes(o.slot) ? o.slot : "weapon",
    rar = clamp(Math.round(+o.rar) || 0, 0, 4),
    it = rollItem({ cls, slot, rar, ilvl: clamp(Math.round(+o.ilvl) || 1, 1, 60) });
  if (o.base) it.base = cleanText(o.base, 24);
  if (rar === 4 && UNIQUES[o.uniq] && UNIQUES[o.uniq].slots.includes(slot)) it.uniq = o.uniq;
  if (Array.isArray(o.aff)) {
    const A = o.aff
      .filter((a) => a && AFFIXES[a.k] && isFinite(a.v))
      .slice(0, 6)
      .map((a) => ({ k: a.k, v: clamp(+a.v, 0, 5000) }));
    if (A.length || !RARITY[rar].aff) it.aff = A;
  }
  it.nm = Number.isInteger(o.nm) ? clamp(o.nm, 0, 11) : slot === "weapon" ? (it.nm & 14) | (o.two ? 1 : 0) : it.nm;
  it.up = clamp(Math.round(+o.up) || 0, 0, MAX_UP);
  if (Array.isArray(o.cards) && o.cards.length) it.cards = o.cards;
  if (o.id) it.id = cleanText(o.id, 40) || it.id;
  return fixCards(nameItem(it));
}
let gmList = null;
/* Everything that can be spawned. */
const gmCatalog = () =>
  gmList ||
  (gmList = [
    ...CLASS_KEYS.flatMap((cls) =>
      [
        ...CLASSES[cls].weapons.map((base) => ["weapon", base]),
        ...["armor", "helm", "boots"].flatMap((s) => CLASSES[cls].wear[s].map((base) => [s, base])),
        ...["Band", "Signet", "Loop"].map((b) => ["ring", b]),
      ].map(([slot, base]) => ({
        id: `g.${cls}.${slot}.${base}`,
        kind: "gear",
        cls,
        slot,
        base,
        name: base,
        sub: `${CLASSES[cls].name} ${SLOT_NAME[slot].toLowerCase()}`,
      }))
    ),
    ...["Idol", "Reliquary", "Talisman", "Lantern"].map((base) => ({
      id: "g.relic." + base,
      kind: "gear",
      slot: "relic",
      base,
      name: base,
      sub: "Relic",
    })),
    ...Object.keys(UNIQUES).flatMap((u) =>
      UNIQUES[u].slots.map((slot) => ({
        id: `u.${u}.${slot}`,
        kind: "gear",
        slot,
        uniq: u,
        name: UNIQUES[u].name,
        sub: `Legendary ${SLOT_NAME[slot].toLowerCase()}`,
      }))
    ),
    ...MATS.map((k) => ({
      id: "m." + k,
      kind: "mat",
      key: k,
      name: MAT_NAME[k],
      sub: k === "scroll" ? "Repairs broken gear" : k === "enriched" || k === "hd" ? "Catalyst" : "Ore or material",
    })),
    { id: "p.hp", kind: "pot", key: "hp", name: "Health potion", sub: "Consumable" },
    { id: "p.en", kind: "pot", key: "en", name: "Elixir", sub: "Consumable" },
    { id: "z", kind: "gold", name: "Zeny", sub: "Currency" },
    ...Object.keys(CARDS).map((k) => ({
      id: "c." + k,
      kind: "card",
      key: k,
      name: cardName(k),
      sub: `${CARD_TAGS[CARDS[k].tag].name} card. ${cardLines(k).join(", ")}`,
    })),
  ]);
Object.assign(Game.prototype, {
  /* ===== drop rates ===== */
  rate(k) {
    const r = this.rates;
    return !r || Date.now() > r.until ? 1 : r[k] === null || r[k] === undefined ? r.all : r[k];
  },
  /* How many times something drops when its base chance is p: 1.45 means one, and 45% for a second. */
  times(p, r, cap) {
    const v = p * r;
    return Math.min(cap, Math.floor(v) + (chance(v % 1) ? 1 : 0));
  },
  setRates(r, mine) {
    const was = rateText(this.rates),
      now = rateText(r);
    this.rates = r ? { ...r, until: mine ? Infinity : Date.now() + RATE_LIFE } : null;
    if (was === now) return;
    this.say("system", "", r ? `Drop rates are now ${now}.` : "Drop rates are back to normal.");
    this.toast(r ? `Drop rates: ${now}` : "Drop rates are back to normal", "quest");
    this.changed();
  },
  gmRates(r) {
    if (!this.gm.ok) return;
    const all = okRate(r && r.all) || 1,
      o = { all };
    let any = all !== 1;
    for (const k in RATE_CATS) {
      o[k] = okRate(r && r[k]);
      if (o[k] !== null && o[k] !== 1) any = true;
      else if (o[k] === 1 && all !== 1) any = true;
    }
    this.gm.rates = any ? o : null;
    this.setRates(this.gm.rates, true);
    this.gmSend({ k: "rates", r: this.gm.rates });
    this.gm.sentAt = Date.now();
    this.sig.setVer.bump();
  },
  gmTick() {
    if (this.rates && Date.now() > this.rates.until) this.setRates(null);
    const G = this.gm,
      N = this.net;
    if (!G.ok || !G.rates || !N.on || !N.peers.size) {
      G.who = "";
      return;
    }
    const who = [...N.peers.keys()].sort().join();
    if (who !== G.who || Date.now() - (G.sentAt || 0) > 20000) {
      G.who = who;
      G.sentAt = Date.now();
      this.gmSend({ k: "rates", r: G.rates });
    }
  },

  /* ===== signed messages ===== */
  async gmSend(o) {
    const N = this.net,
      key = this.gm.key;
    if (!key || !N.on || !N.peers.size) return false;
    const b = { ...o, t: Date.now(), n: uid() + Math.floor(R() * 1e9).toString(36), h: N.shard },
      d = JSON.stringify(b);
    this.gmSeen.add(b.n);
    let s;
    try {
      s = b64(await window.crypto.subtle.sign(GM_SIG, key, new TextEncoder().encode(d)));
    } catch (e) {
      return false;
    }
    return this.gmPost("gm", { d, s });
  },
  /* Same two roads as chat: Supabase Realtime, and the relay for anyone Supabase does not reach. */
  gmPost(k, o) {
    const N = this.net,
      m = { id: N.id, ...o };
    let ok = !!(N.ch && N.ch.live && N.ch.send(k, m));
    if (N.relay && N.relay.live && (!ok || [...N.peers.values()].some((p) => p.rl && !p.sb)))
      ok = N.relay.send({ S: { ...m, u: uid(), k } }) || ok;
    return ok;
  },
  async gmTake(p) {
    const now = Date.now(),
      d = p && p.d,
      s = p && p.s;
    if (typeof d !== "string" || typeof s !== "string" || d.length > 16000 || s.length > 200) return;
    this.gmIn = (this.gmIn || []).filter((t) => now - t < 10000);
    if (this.gmIn.length >= 40) return;
    this.gmIn.push(now);
    let b;
    try {
      const [, , , x, y] = DEFAULT_GM_KEY.split("."),
        S = window.crypto.subtle;
      if (!x || !y) return;
      if (!this.gmPub) this.gmPub = S.importKey("jwk", { kty: "EC", crv: "P-256", x, y }, GM_ALG, false, ["verify"]);
      if (!(await S.verify(GM_SIG, await this.gmPub, unb64(s), new TextEncoder().encode(d)))) return;
      b = JSON.parse(d);
    } catch (e) {
      return;
    }
    if (!b || Math.abs(Date.now() - b.t) > GM_FRESH || b.h !== this.net.shard || typeof b.n !== "string" || this.gmSeen.has(b.n)) return;
    this.gmSeen.add(b.n);
    if (this.gmSeen.size > 400) this.gmSeen.delete(this.gmSeen.values().next().value);
    if (!this.p) return;
    if (b.k === "rates") {
      if (b.t < (this.rateAt || 0)) return;
      this.rateAt = b.t;
      let r = null;
      if (b.r && typeof b.r === "object") {
        r = { all: okRate(b.r.all) || 1 };
        for (const k in RATE_CATS) r[k] = okRate(b.r[k]);
      }
      this.gm.rates = null;
      this.setRates(r);
    } else if (b.k === "note") this.gmNote(b.text, b.n);
    else if (b.k === "drop") this.gmLand(b, false);
    else if (b.k === "lair" && ZONE_KEYS.includes(b.z)) this.bossCd[b.z] = Math.max(this.bossCd[b.z] || 0, this.time + 600);
  },
  gmNote(text, n) {
    const t = cleanText(text, 140);
    if (!t) return;
    this.say("system", "GM", t);
    this.snd.play("quest");
    this.showNews({ gm: t, n: n || uid() });
  },

  /* ===== things on the ground ===== */
  gmLand(b, mine) {
    if (!this.p || (!mine && this.world.kind !== "reach") || !Array.isArray(b.L)) return;
    const x = num(b.x, -9000, 9000),
      y = num(b.y, -9000, 9000);
    b.L.slice(0, 20).forEach((q, i) => {
      if (!q || typeof q !== "object") return;
      const a = i * 2.4,
        r = i ? 22 + i * 7 : 0,
        gid = cleanText(q.g, 40),
        o = { gid, hold: mine, amt: Math.round(num(q.n, 1, 1e8, 1)) };
      if (!gid || this.gmGone.has(gid) || this.items.some((z) => z.gid === gid)) return;
      if (q.kind === "gear" && q.it) Object.assign(o, { kind: "item", item: makeGear(q.it) });
      else if (q.kind === "mat" && MATS.includes(q.key)) Object.assign(o, { kind: "mat", mat: q.key });
      else if (q.kind === "pot" && (q.key === "hp" || q.key === "en")) Object.assign(o, { kind: "pot", pot: q.key });
      else if (q.kind === "card" && Object.prototype.hasOwnProperty.call(CARDS, q.key))
        Object.assign(o, { kind: "card", card: q.key, amt: 1 });
      else if (q.kind === "gold") o.kind = "gold";
      else return;
      this.items.push({
        id: uid(),
        x: x + Math.cos(a) * r,
        y: y + Math.sin(a) * r,
        z: 40,
        vx: 0,
        vy: 0,
        vz: 120,
        t: 0,
        ph: R() * TAU,
        ...o,
      });
    });
    this.sfx("loot", { x, y });
    this.fx.ring(x, y, 8, 90, 0.5, "#ffd98a", 10);
  },
  /* First come, first served: whoever picks it up tells the others to clear it. */
  gmTook(gid) {
    this.gmGone.add(gid);
    if (this.net.on && this.net.peers.size) this.gmPost("gmt", { g: gid });
  },
  gmGoneBy(p) {
    const m = p && this.net.peers.get(p.id),
      g = cleanText(p && p.g, 40);
    if (!m || !m.name || !g) return;
    if (this.gmGone.size > 500) this.gmGone.clear();
    this.gmGone.add(g);
    this.items = this.items.filter((o) => o.gid !== g);
  },
  /* e: a catalog entry. o: how many, and how gear should look. where: bag or ground. */
  gmGive(e, o, where) {
    if (!this.gm.ok || !this.c || !this.p) return false;
    const c = this.c,
      n = clamp(
        Math.round(+o.n) || 1,
        1,
        e.kind === "gear" || (e.kind === "card" && where === "ground") ? 20 : e.kind === "gold" ? 1e8 : 9999
      ),
      gear = () =>
        makeGear({
          cls: e.cls || c.cls,
          slot: e.slot,
          base: e.base,
          uniq: e.uniq,
          rar: e.uniq ? 4 : o.rar,
          ilvl: o.ilvl,
          up: o.up,
          two: o.two,
          cards: o.cards,
        });
    this.gmTouch();
    if (where === "ground") {
      const one = (k) => ({ g: uid() + Math.floor(R() * 1e9).toString(36), kind: e.kind, key: e.key, n: k }),
        L =
          e.kind === "gear"
            ? Array.from({ length: n }, () => ({ ...one(1), it: gear() }))
            : e.kind === "card"
              ? Array.from({ length: n }, () => one(1))
              : [one(n)],
        b = { k: "drop", x: Math.round(this.p.x), y: Math.round(this.p.y), L };
      this.gmLand(b, true);
      if (this.world.kind === "reach") this.gmSend(b);
      this.toast(`Dropped ${n > 1 ? n + " x " : ""}${e.name}`, "quest");
      return true;
    }
    if (e.kind === "gear") {
      const room = Math.min(n, BAG_SIZE - c.bag.length);
      if (room < 1) {
        this.toast("Your bag is full", "warn");
        return false;
      }
      c.bag = [...c.bag, ...Array.from({ length: room }, gear)];
      if (room < n) this.toast(`Only ${room} fit in your bag`, "warn");
    } else if (e.kind === "mat") c.mats[e.key] += n;
    else if (e.kind === "pot") c.pots[e.key] += n;
    else if (e.kind === "gold") c.gold += n;
    else c.cards = { ...c.cards, [e.key]: Math.min(9999, ((c.cards && c.cards[e.key]) || 0) + n) };
    this.toast(`+${n} ${e.name}`, "loot");
    this.act("loot", true);
    return true;
  },

  /* ===== hero and world ===== */
  /* One backup of the hero as it was, before the first change of a session. */
  gmTouch() {
    if (this.gm.saved === this.c.cls) return;
    this.gm.saved = this.c.cls;
    this.persist();
    this.saves.backup("Before GM changes");
  },
  gmCalm() {
    const G = this.gm;
    if (!G.god && G.speed === 1) return;
    G.god = false;
    G.speed = 1;
    if (this.c) this.recalc();
  },
  gmLock() {
    if (this.gm.rates) this.gmRates(null);
    const key = this.gm.key;
    setTimeout(() => {
      if (this.gm.key === key && !this.gm.ok) this.gm.key = null;
    }, 1500);
    this.gmCalm();
    this.gm.ok = false;
    this.gm.saved = null;
    if (this.c) this.persist(true);
    this.changed();
    this.sig.setVer.bump();
    this.toast("GM tools locked", "info");
  },
  gmDo(what, v) {
    const c = this.c,
      p = this.p;
    if (!this.gm.ok || !c || !p) return;
    if (!["god", "speed", "heal", "day"].includes(what)) this.gmTouch();
    if (what === "level") {
      v = clamp(Math.round(+v) || 1, 1, MAX_LEVEL);
      const d = v - c.level;
      c.level = v;
      c.xp = 0;
      c.talentPts += d;
      c.attrPts += d * 3;
      c.job = Math.min(c.job || 0, jobMax(v));
      if (c.talentPts < 0) {
        let n = c.talentPts;
        for (const k in c.tal) n += c.tal[k];
        c.tal = {};
        c.talentPts = Math.max(0, n);
      }
      if (c.attrPts < 0) {
        let n = c.attrPts;
        for (const k in c.attr) n += c.attr[k];
        c.attr = { str: 0, agi: 0, int: 0, vit: 0 };
        c.attrPts = Math.max(0, n);
      }
    } else if (what === "jobLv") {
      this.gmDo("level", JOB_LEVEL[c.job || 0] + clamp(Math.round(+v) || 1, 1, 99) - 1);
      return;
    } else if (what === "job") {
      v = clamp(v, 0, 3);
      if (c.level < JOB_LEVEL[v]) this.gmDo("level", JOB_LEVEL[v]);
      c.job = v;
      if (v && c.line !== 0 && c.line !== 1) c.line = 0;
    } else if (what === "line") c.line = v === 1 ? 1 : 0;
    else if (what === "zeny") c.gold = clamp(Math.floor(+v) || 0, 0, 999999999);
    else if (what === "heal") {
      if (p.state === "dead") this.respawn();
      this.recalc();
      p.hp = this.s.hp;
      p.res = 100;
      p.sta = P_MAXSTA;
      p.cds.fill(0);
      p.charges = 2;
      p.potQ = p.potE = 0;
    } else if (what === "god") this.gm.god = !!v;
    else if (what === "speed") this.gm.speed = clamp(+v || 1, 0.5, 5);
    else if (what === "ways") c.way = { hub: 1, ...Object.fromEntries(ZONE_KEYS.map((z) => [z, 1])) };
    else if (what === "day") this.day = v;
    else if (what === "clear") {
      for (const e of [...this.enemies])
        if (!e.boss && !e.dead && !e.puppet && hyp(e.x - p.x, e.y - p.y) < 1200) {
          e.tagged = false;
          this.kill(e, false);
        }
    }
    this.recalc();
    this.changed();
    this.net.track();
    this.persist(true);
    this.sig.setVer.bump();
  },
  /* Spawned enemies join the normal sharing between players: this device runs them, others see and fight them. */
  gmSpawn(type, o = {}) {
    const p = this.p;
    if (!this.gm.ok || !p || p.state === "dead") return false;
    const lv = clamp(Math.round(+o.level) || this.c.level, 1, MAX_LEVEL + 2),
      n = clamp(Math.round(+o.n) || 1, 1, 12),
      B = BOSSES[type],
      no = (t) => {
        this.toast(t, "warn");
        return false;
      },
      at = (a, r) => {
        let x = p.x + Math.cos(a) * r,
          y = p.y + Math.sin(a) * r;
        for (let i = 0; i < 14 && this.world.solid(x, y) < 18; i++) {
          x = lerp(x, p.x, 0.15);
          y = lerp(y, p.y, 0.15);
        }
        return { x, y };
      };
    if (B) {
      if (this.enemies.some((e) => e.boss && !e.dead)) return no("Another boss is already here");
      const q = at(p.aim, 240),
        e = this.makeBoss(type, q.x, q.y, lv, {});
      if (this.world.kind === "reach" && ZONE_KEYS.includes(B.zone)) {
        this.bossCd[B.zone] = this.time + 600;
        this.gmSend({ k: "lair", z: B.zone });
      }
      this.say("system", "", `GM summoned ${e.name}.`);
      this.sfx("roar", e);
      return e;
    }
    if (!ENEMIES[type]) return false;
    const gk = "g" + uid().slice(-8) + Math.floor(R() * 1e6).toString(36),
      z = this.world.zoneAt(p.x, p.y),
      L = [];
    for (let i = 0; i < n; i++) {
      const q = at(p.aim + (i - (n - 1) / 2) * 0.35, 170 + (i % 3) * 26);
      L.push(this.makeEnemy(type, q.x, q.y, lv, { id: `${gk}.${i}`, gk: this.rift ? null : gk, elite: !!o.elite, zone: z, pack: gk }));
    }
    return L[0];
  },
  gmGo(to) {
    const p = this.p;
    if (!this.gm.ok || !p) return;
    if (p.state === "dead") this.respawn();
    this.combat = 0;
    this.stopPath();
    const [k, v] = to.split(":");
    if (k === "mvp" || k === "rift") {
      this.stopFarm();
      if (this.rift) this.leaveRift(true);
      if (k === "mvp") this.enterMvp(v, true);
      else this.enterRift(clamp(Math.round(+v) || 1, 1, 50));
      return;
    }
    if (this.rift) this.leaveRift(true);
    const w = this.world,
      b = k === "boss" ? w.boss[v] : null,
      l = b && hyp(b.x, b.y),
      s = b ? { x: b.x * (1 - 470 / l), y: b.y * (1 - 470 / l) } : v === "hub" ? w.spawn : { x: w.way[v].x, y: w.way[v].y + 40 };
    p.x = p.px = s.x;
    p.y = p.py = s.y;
    p.vx = p.vy = 0;
    p.inv = Math.max(p.inv, 1.5);
    for (const q of p.cape) {
      q.x = p.x;
      q.y = p.y;
    }
    this.arrive = this.time;
    this.net.force = true;
    this.bots = this.bots.filter((q) => hyp(q.x - p.x, q.y - p.y) < 1500);
    this.view.snap();
    this.sig.modal.set(null);
    this.snd.play("portal");
    this.fx.ring(p.x, p.y, 10, 130, 0.6, "#ffd98a", 14);
  },
});
{
  const msg = Net.prototype.message;
  Net.prototype.message = function (e, p) {
    if (e === "gm") {
      this.g.gmTake(p);
      return;
    }
    if (e === "gmt") {
      this.g.gmGoneBy(p);
      return;
    }
    return msg.call(this, e, p);
  };
}
/* A boss a GM placed lives where it was placed, not in its usual lair. */
{
  const take = Net.prototype.takeGroup;
  Net.prototype.takeGroup = function (m, x) {
    take.call(this, m, x);
    if (!x || !Array.isArray(x.b) || !Array.isArray(x.c)) return;
    const e = this.find("boss." + x.b[0]),
      hx = num(x.c[0], -9000, 9000),
      hy = num(x.c[1], -9000, 9000);
    if (e && e.puppet === m.id && hyp(e.home.x - hx, e.home.y - hy) > 60) e.home = { x: hx, y: hy };
  };
}

/* ---- MVP dungeons, card drops, and card news for everyone in the shard ---- */
Object.assign(Game.prototype, {
  /* A dungeon is a short solo rift with its own MVP at the end. */
  enterMvp(id, free) {
    const d = MVP_DUNGEONS.find((x) => x.id === id),
      c = this.c,
      p = this.p,
      no = (t) => {
        this.toast(t, "warn");
        this.snd.play("deny");
        return false;
      };
    if (!d || !p || this.rift) return false;
    if (p.state === "dead") return no("You can't enter right now");
    if (free) this.combat = 0;
    if (this.combat > 0) return no("You can't enter while in combat");
    if (!free && c.level < d.lv) return no(`You need Base Lv ${d.lv}`);
    const left = mvpLeft(c, d);
    if (!free && left > 0) return no(`${BOSSES[id].name.split(",")[0]} returns in ${mmss(left)}`);
    const sel = c.rift.sel;
    this.enterRift(1);
    c.rift.sel = sel;
    const r = this.rift,
      old = r.boss,
      i = this.enemies.indexOf(old);
    if (i >= 0) this.enemies.splice(i, 1);
    r.mvp = id;
    r.name = d.name;
    r.need = Math.max(8, Math.round(r.need * 0.6));
    r.boss = this.makeBoss(id, old.home.x, old.home.y, c.level + 1, { hpK: r.hpK, dmgK: r.dmgK });
    this.riftSig();
    this.after(0.7, () => this.banner(d.name, `MVP dungeon: ${BOSSES[id].name}`, "boss"));
    return true;
  },
  finishMvp() {
    const r = this.rift,
      c = this.c,
      w = this.world.rooms[this.world.rooms.length - 1];
    r.done = true;
    r.timed = true;
    c.mvp = { ...c.mvp, [r.mvp]: Date.now() };
    this.chests.push({ x: w.x, y: w.y + 96, open: false, i: 0, t: -0.8, tier: 3 });
    r.ex = w.x;
    r.ey = w.y - 60;
    this.riftSig();
    this.after(2.2, () => this.banner("MVP!", `${c.name} defeated ${BOSSES[r.mvp].name.split(",")[0]} in ${mmss(r.time)}`, "level"));
    this.say("system", "", `MVP: ${c.name} defeated ${BOSSES[r.mvp].name}.`);
    this.persist(true);
  },
  /* Tells the player when a world MVP they were waiting for is back. */
  mvpTick() {
    const B = this.mvpWait || (this.mvpWait = {});
    for (const z of ZONE_KEYS) {
      const wait = this.bossCd[z] > this.time;
      if (B[z] && !wait) {
        const n = BOSSES[ZONE_BOSS[z]].name;
        this.toast(`MVP ${n.split(",")[0]} has returned`, "quest");
        this.say("system", "", `MVP ${n} has returned to ${ZONES[z].name}.`);
      }
      B[z] = wait;
    }
  },
  /* One roll per kill you earned. MVP rolls are shown, so a near miss is not a mystery. */
  cardRoll(e, roll = R()) {
    const id = e.type,
      rate = Math.min(1, CARD_RATE(e) * this.rate(e.boss && e.bd.mvp ? "mvp" : "card"));
    if (!CARDS[id] || e.add) return false;
    const hit = roll < rate;
    if (e.boss) {
      const n = Math.max(1, Math.ceil((1 - roll) * 100)),
        need = 101 - Math.round(rate * 100);
      this.say("system", "", `${e.bd.mvp ? "MVP" : "Boss"} loot roll: ${n}. ${hit ? "A card!" : `A card needs ${need} or more.`}`);
      this.after(1.6, () => this.toast(`Loot roll ${n}${hit ? ": card!" : ` (card at ${need}+)`}`, hit ? "quest" : "info"));
    }
    if (hit) this.gainCard(id, e.boss ? 2600 : 500);
    return hit;
  },
  /* The card is saved at once; only the show waits, so leaving early never loses it. */
  gainCard(id, wait = 0) {
    if (!CARDS[id] || !this.c) return;
    const c = this.c,
      n = Date.now().toString(36) + Math.floor(R() * 1e6).toString(36);
    c.cards = { ...c.cards, [id]: ((c.cards && c.cards[id]) || 0) + 1 };
    this.changed();
    this.persist(true);
    if (wait) setTimeout(() => this.revealCard(id, n, c), wait);
    else this.revealCard(id, n, c);
  },
  revealCard(id, n, c) {
    this.say("loot", c.name, `found [${cardName(id)}]`, { rar: cardMvp(id) ? 4 : 3, me: true });
    this.showNews({ who: c.name, card: id, n });
    this.cardQ.push({ id, n });
    if (!this.sig.card.v) this.nextCard();
    if (this.net.on) {
      this.cardOut.push({ card: id, n, at: Date.now() });
      this.sendCards();
    }
  },
  nextCard() {
    const q = this.cardQ.shift() || null;
    if (q) {
      this.input.release();
      this.snd.play("lootLegend");
      if (this.p) this.p.inv = Math.max(this.p.inv, 4);
    }
    this.sig.card.set(q);
    if (q && this.farm)
      setTimeout(() => {
        if (this.farm && this.sig.card.v === q) this.closeCard();
      }, 4000);
  },
  closeCard() {
    if (this.sig.card.v) {
      this.snd.play("click");
      this.nextCard();
    }
  },
  /* At most one send every 2 sec. Waits up to a minute for a dropped connection, then gives up quietly. */
  sendCards() {
    clearTimeout(this.cardTimer);
    const N = this.net;
    this.cardOut = this.cardOut.filter((q) => Date.now() - q.at < 60000).slice(-6);
    if (!this.cardOut.length) return;
    if (!N.on) {
      this.cardOut.length = 0;
      return;
    }
    const wait = 2000 - (Date.now() - (this.cardSent || 0));
    if (wait <= 0) {
      const q = this.cardOut[0],
        live = !!(N.ch && N.ch.live),
        rel = !!(N.relay && N.relay.live);
      let ok = live && N.ch.send("card_drop", { v: 1, id: N.id, card: q.card, n: q.n });
      if (rel && (!ok || [...N.peers.values()].some((m) => m.rl && !m.sb)))
        ok = N.relay.send({ S: { id: N.id, u: q.n, k: "card", card: q.card, n: q.n } }) || ok;
      if (ok) {
        this.cardOut.shift();
        this.cardSent = Date.now();
      }
    }
    if (this.cardOut.length) this.cardTimer = setTimeout(() => this.sendCards(), Math.max(500, wait > 0 ? wait : 2000));
  },
  /* From another player. Must be someone in the shard, a real card, not seen before, and at most three a minute each. */
  cardNews(p) {
    const m = p && this.net.peers.get(p.id),
      n = cleanText(p && p.n, 24);
    if (!m || !m.name || !n || !Object.prototype.hasOwnProperty.call(CARDS, p.card)) return;
    const key = m.id + ":" + n,
      now = Date.now();
    if (this.cardSeen.has(key)) return;
    this.cardSeen.add(key);
    if (this.cardSeen.size > 200) this.cardSeen.delete(this.cardSeen.values().next().value);
    m.cardAt = (m.cardAt || []).filter((t) => now - t < 60000);
    if (m.cardAt.length >= 3) return;
    m.cardAt.push(now);
    this.say("loot", m.name, `found [${cardName(p.card)}]`, { rar: cardMvp(p.card) ? 4 : 3 });
    this.toast(`${m.name} found a ${cardName(p.card)}`, "quest");
    this.showNews({ who: m.name, card: p.card, n });
  },
  showNews(q) {
    if (this.newsQ.length < 5) this.newsQ.push(q);
    if (!this.newsOn) this.nextNews();
  },
  nextNews() {
    const q = this.newsQ.shift() || null;
    this.newsOn = !!q;
    this.sig.news.set(q);
    if (q) setTimeout(() => this.nextNews(), 6000);
  },
  /* Puts a card into a socket for good. */
  socketCard(id, itemId) {
    const it = this.findItem(itemId),
      c = this.c;
    if (!it || !(c.cards && c.cards[id] > 0) || it.broken || !cardFits(id, it) || freeSockets(it) < 1) {
      this.snd.play("deny");
      return false;
    }
    const left = { ...c.cards, [id]: c.cards[id] - 1 };
    if (!left[id]) delete left[id];
    c.cards = left;
    this.replaceItem({ ...it, cards: [...(it.cards || []), id] });
    this.toast(`${cardName(id)} set into ${it.name}`, "quest");
    this.act("forge", true);
    return true;
  },
});
/* Card news has its own event on the game's existing Realtime channel. Everything else goes on as before. */
const netMessage = Net.prototype.message;
Net.prototype.message = function (e, p) {
  if (e === "card_drop") {
    this.g.cardNews(p);
    return;
  }
  return netMessage.call(this, e, p);
};

/* ---- Auto-attack, and walking to a quest by itself ---- */
const WALK_CELL = 48,
  WALK_N = 220,
  AUTO_REACH = { bladeweaver: 84, pyromancer: 460, shadowstalker: 390 };
Object.assign(Game.prototype, {
  setAuto(on) {
    const c = this.c;
    if (!c) return;
    c.auto = !!on;
    this.snd.play("click");
    this.toast(on ? "Auto-attack on" : "Auto-attack off", "info");
    this.changed();
    this.persist(true);
  },
  /* Basic attacks only, at the nearest enemy in reach. Moving, dodging, casting, stealth and gathering all come first. */
  autoStep(raw) {
    const p = this.p,
      c = this.c;
    if (hyp(raw.x, raw.y) > 0.1 || p.state !== "idle") {
      p.autoHold = this.time + 0.2;
      return;
    }
    if (
      !c.auto ||
      this.farm ||
      this.path ||
      p.buf ||
      p.gcd > 0 ||
      p.cds[0] > 0 ||
      p.dashBuf > 0 ||
      (p.autoHold || 0) > this.time ||
      this.buffs.vanish ||
      this.gathering
    )
      return;
    const reach = AUTO_REACH[c.cls];
    let b = null,
      m = reach;
    for (const e of this.enemies) {
      if (!this.alive(e) || e.hidden) continue;
      this.parts(e, (x, y, r) => {
        const d = hyp(x - p.x, y - p.y) - r;
        if (d < m) {
          m = d;
          b = { e, x, y };
        }
        return false;
      });
    }
    if (!b) return;
    const lead = clamp(m / 700, 0, 0.4),
      a = Math.atan2(b.y + (b.e.vy || 0) * lead - p.y, b.x + (b.e.vx || 0) * lead - p.x);
    p.autoA = a;
    p.autoT = 0.28;
    if (!this.target()) this.setTarget(b.e);
    this.tryCast(0, { a, k: 1 });
  },

  /* ===== walking to a quest ===== */
  questBy(key) {
    return key === "story" ? this.story() : this.c.bounties.find((b) => b.id === key) || null;
  },
  goQuest(key) {
    const q = this.c && this.questBy(key);
    if (!q || !this.p) return;
    this.trackId = key;
    this.view.qs = null;
    if (this.path && this.path.key === key) {
      this.stopPath("Stopped");
      return;
    }
    const no = (t) => {
      this.toast(t, "warn");
      this.snd.play("deny");
    };
    if (this.p.state === "dead" || this.sig.dead.v) return no("You can't do that right now");
    if (this.world.kind !== "reach") return no("Leave the rift first");
    this.stopFarm();
    this.stopPath();
    this.path = { key, id: q.id, have: this.questHave(key), pts: [], i: 0, goal: null, at: 0, stuck: 0, x: this.p.x, y: this.p.y, t: 0 };
    if (!this.replan()) {
      this.stopPath();
      return no("There is no way there from here");
    }
    if (!this.path) return;
    this.sig.path.set(key);
    this.snd.play("click");
    this.input.release();
    this.toast(`Heading to: ${q.title}`, "quest");
  },
  questHave(key) {
    const q = this.questBy(key);
    return !q ? -1 : key === "story" ? this.c.storyHave : q.have;
  },
  stopPath(why) {
    if (!this.path) return;
    this.path = null;
    this.sig.path.set(null);
    if (why) this.toast(why, "info");
  },
  arriveAt(q, s) {
    if (q.kind === "craft" || q.kind === "dungeon") return 74;
    if (s.boss && s.home) return 300;
    if (s.def) return Math.min(230, AUTO_REACH[this.c.cls] * 0.85);
    if (q.kind === "boss") return 340;
    if (s.kind === "ore" || s.kind === "herb") return 46;
    return 70;
  },
  walkable(x, y) {
    const w = this.world,
      G = w.walkG || (w.walkG = new Int8Array(WALK_N * WALK_N)),
      i = Math.floor(x / WALK_CELL) + WALK_N / 2,
      j = Math.floor(y / WALK_CELL) + WALK_N / 2;
    if (i < 0 || j < 0 || i >= WALK_N || j >= WALK_N) return false;
    const k = j * WALK_N + i;
    if (!G[k]) G[k] = w.solid(x, y) > 20 ? 1 : 2;
    return G[k] === 1 && !this.bumps(x, y, 14);
  },
  bumps(x, y, pad) {
    const L = this.world.collidersAt(x, y);
    if (L) for (const c of L) if (hyp(c.x - x, c.y - y) < c.r + pad) return true;
    return false;
  },
  clearLine(a, b) {
    const d = hyp(b.x - a.x, b.y - a.y),
      n = Math.ceil(d / 18);
    for (let i = 1; i <= n; i++) {
      const x = lerp(a.x, b.x, i / n),
        y = lerp(a.y, b.y, i / n);
      if (this.world.solid(x, y) < 15 || this.bumps(x, y, 11)) return false;
    }
    return true;
  },
  /* A* over a coarse grid. Terrain answers are remembered; trees and buildings are checked live. */
  route(a, b) {
    const N = WALK_N,
      H = N / 2,
      C = WALK_CELL,
      mid = (k) => ({ x: ((k % N) - H + 0.5) * C, y: (Math.floor(k / N) - H + 0.5) * C }),
      cell = (q) => clamp(Math.floor(q.y / C) + H, 0, N - 1) * N + clamp(Math.floor(q.x / C) + H, 0, N - 1),
      free = (k) => {
        const m = mid(k);
        return this.walkable(m.x, m.y) && !(this.path && this.path.bad && this.path.bad.has(k));
      };
    const s = cell(a);
    let e = cell(b);
    if (!free(e)) {
      let best = -1,
        bd = 1e9;
      const m0 = mid(e);
      for (let j = -5; j <= 5; j++)
        for (let i = -5; i <= 5; i++) {
          const k = e + j * N + i;
          if (k < 0 || k >= N * N || !free(k)) continue;
          const m = mid(k),
            d = hyp(m.x - m0.x, m.y - m0.y);
          if (d < bd) {
            bd = d;
            best = k;
          }
        }
      if (best < 0) return null;
      e = best;
    }
    if (s === e) return [mid(e)];
    const g = new Float32Array(N * N).fill(1e9),
      from = new Int32Array(N * N).fill(-1),
      done = new Uint8Array(N * N),
      heap = [],
      ex = e % N,
      ey = Math.floor(e / N),
      h = (k) => {
        const dx = Math.abs((k % N) - ex),
          dy = Math.abs(Math.floor(k / N) - ey);
        return Math.max(dx, dy) + 0.414 * Math.min(dx, dy);
      };
    const push = (f, k) => {
        let i = heap.length;
        heap.push([f, k]);
        while (i) {
          const p = (i - 1) >> 1;
          if (heap[p][0] <= heap[i][0]) break;
          [heap[p], heap[i]] = [heap[i], heap[p]];
          i = p;
        }
      },
      pop = () => {
        const r = heap[0],
          l = heap.pop();
        if (heap.length) {
          heap[0] = l;
          let i = 0;
          for (;;) {
            let c = i * 2 + 1;
            if (c >= heap.length) break;
            if (c + 1 < heap.length && heap[c + 1][0] < heap[c][0]) c++;
            if (heap[i][0] <= heap[c][0]) break;
            [heap[c], heap[i]] = [heap[i], heap[c]];
            i = c;
          }
        }
        return r[1];
      };
    g[s] = 0;
    push(h(s), s);
    while (heap.length) {
      const k = pop();
      if (done[k]) continue;
      done[k] = 1;
      if (k === e) {
        const L = [];
        for (let q = e; q !== s && q >= 0; q = from[q]) L.push(mid(q));
        return L.reverse();
      }
      const x = k % N;
      for (let j = -1; j <= 1; j++)
        for (let i = -1; i <= 1; i++) {
          if ((!i && !j) || x + i < 0 || x + i >= N) continue;
          const q = k + j * N + i;
          if (q < 0 || q >= N * N || done[q] || !free(q) || (i && j && (!free(k + i) || !free(k + j * N)))) continue;
          const v = g[k] + (i && j ? 1.414 : 1);
          if (v < g[q]) {
            g[q] = v;
            from[q] = k;
            push(v + h(q), q);
          }
        }
    }
    return null;
  },
  replan() {
    const P = this.path,
      q = P && this.questBy(P.key),
      s = q && this.questSpot(q);
    if (!s) return false;
    P.spot = s;
    P.goal = { x: s.x, y: s.y };
    if (hyp(s.x - this.p.x, s.y - this.p.y) <= this.arriveAt(q, s)) {
      this.pathDone(q, s);
      return true;
    }
    const L = this.route(this.p, s);
    if (!L) return false;
    P.pts = L;
    P.i = 0;
    return true;
  },
  pathDone(q, s) {
    if (s.def) this.setTarget(s);
    this.stopPath(q.kind === "craft" ? "Brannoc is right here" : q.kind === "dungeon" ? "The Rift Portal is right here" : "You are there");
  },
  /* What the legs should do this step. Any movement by the player ends it at once. */
  pathVec(raw) {
    const P = this.path;
    if (!P) return this.farm ? this.farmVec(raw) : raw;
    const p = this.p;
    if (hyp(raw.x, raw.y) > 0.1) {
      this.stopPath();
      return raw;
    }
    if (p.state === "dead" || this.world.kind !== "reach" || this.gathering) {
      this.stopPath();
      return raw;
    }
    const q = this.questBy(P.key);
    if (!q || q.id !== P.id) {
      this.stopPath();
      return raw;
    }
    P.t += STEP;
    if (P.t - P.at > 0.4) {
      P.at = P.t;
      const s = this.questSpot(q);
      if (!s) {
        this.stopPath("There is nothing to walk to right now");
        return raw;
      }
      if (hyp(s.x - p.x, s.y - p.y) <= this.arriveAt(q, s)) {
        this.pathDone(q, s);
        return raw;
      }
      if (hyp(p.x - P.x, p.y - P.y) < 14 && p.state === "idle" && p.atk < 0) {
        P.stuck++;
        const n = P.pts[P.i];
        if (n)
          (P.bad || (P.bad = new Set())).add(
            (Math.floor(n.y / WALK_CELL) + WALK_N / 2) * WALK_N + Math.floor(n.x / WALK_CELL) + WALK_N / 2
          );
        if (P.stuck > 6) {
          this.stopPath("Something is in the way");
          return raw;
        }
        if (!this.replan()) {
          P.bad = null;
        }
      } else P.stuck = Math.max(0, P.stuck - 0.25);
      P.x = p.x;
      P.y = p.y;
      if (this.path && (hyp(s.x - P.goal.x, s.y - P.goal.y) > 120 || P.i >= P.pts.length) && !this.replan()) {
        this.stopPath("There is no way there from here");
        return raw;
      }
      if (!this.path) return raw;
      for (let k = Math.min(P.pts.length - 1, P.i + 9); k > P.i; k--)
        if (this.clearLine(p, P.pts[k])) {
          P.i = k;
          break;
        }
    }
    while (P.i < P.pts.length && hyp(P.pts[P.i].x - p.x, P.pts[P.i].y - p.y) < 24) P.i++;
    const n = P.pts[P.i] || P.goal,
      dx = n.x - p.x,
      dy = n.y - p.y,
      l = hyp(dx, dy) || 1;
    return { x: dx / l, y: dy / l };
  },
});

/* ============================ 11. RENDERER =================================
   Order per frame: parallax void, ground, ground effects, cast shadows, y-sorted
   scene, light map (multiply), emissive pass (additive), bloom, fog and weather,
   motion blur, then combat text. Blur, bloom and glow are all built from scaled
   drawImage and blend modes; canvas `filter` is never touched.
   ========================================================================== */
const DAYKEYS = [
  [0, 0.68, 0.65, 0.88],
  [0.2, 0.7, 0.66, 0.87],
  [0.27, 0.95, 0.83, 0.84],
  [0.34, 1, 0.96, 0.89],
  [0.5, 1, 1, 0.96],
  [0.65, 1, 0.97, 0.87],
  [0.735, 1, 0.86, 0.74],
  [0.79, 0.88, 0.76, 0.85],
  [0.87, 0.71, 0.67, 0.88],
  [1, 0.68, 0.65, 0.88],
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
  hit: ["#fff3d2", "#5a3a26", 18],
  crit: ["#ffcf52", "#8a3018", 29],
  tick: ["#ffc276", "#7a3f1e", 14],
  poison: ["#d9ee8e", "#4f662a", 14],
  hurt: ["#ff9684", "#7a1f28", 20],
  heal: ["#dcf5a4", "#48692e", 18],
  gold: ["#ffd970", "#7a4c18", 15],
  xp: ["#ecd0fa", "#5b4274", 15],
  info: ["#eaf4fb", "#46586e", 15],
};
const FONT_UI = '"Alegreya Sans", "Gill Sans", "Trebuchet MS", sans-serif',
  FONT_HEAD = '"Almendra", "Palatino Linotype", Palatino, Georgia, serif',
  FONT_NUM = '"Cinzel", "Palatino Linotype", Palatino, Georgia, serif';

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
    this.alive = performance.now();
    this.startTicks();
  }
  unmount() {
    cancelAnimationFrame(this.raf);
    this.stopTicks();
    window.removeEventListener("resize", this.onRes);
    window.removeEventListener("orientationchange", this.onRes);
    if (this.ro) this.ro.disconnect();
    document.removeEventListener("visibilitychange", this.onVis);
    window.removeEventListener("pagehide", this.onHide);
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
    if (document.hidden) return;
    const g = this.g,
      gap = now - this.lastRaf;
    this.lastRaf = now;
    this.alive = performance.now();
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
    if (g.net.mp) g.slow = 0;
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
    if (!g.p) return;
    this.render(clamp(g.acc / STEP, 0, 1), dt);
    if (this.frames % 900 === 0 && Art.cache.size > 1100) for (const k of [...Art.cache.keys()]) if (/^[LB]/.test(k)) Art.cache.delete(k);
    if (this.frames % 600 === 0) {
      const L = [...Art.cache.keys()].filter((k) => /^h(?!elm)/.test(k));
      if (L.length > 240) for (const k of L.slice(0, L.length - 90)) Art.cache.delete(k);
    }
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
    if (done >= L.length && this.warm(24, 0)) g.sig.load.set(0.9);
    else if (done >= L.length && w.kind === "reach" && !w.mapStep(70)) {
      g.sig.load.set(0.97);
    } else if (done >= L.length) {
      g.sig.load.set(null);
      this.last = 0;
      g.arrive = g.time;
    } else g.sig.load.set(Math.max(0.03, done / L.length));
    this.ctx.setTransform(1, 0, 0, 1, 0, 0);
    this.ctx.fillStyle = "#5a4230";
    this.ctx.fillRect(0, 0, this.cv.width, this.cv.height);
  }
  /* Bake sprites before they are needed: scenery while loading (stage 0), creatures in spare frames (stage 1). Returns true while work is left. */
  warm(ms, stage) {
    const Z = this.wq && this.wqs === Art.scale ? this.wq : ((this.wqs = Art.scale), (this.wq = [[], []]));
    if (!Z[0].made) {
      Z[0].made = 1;
      Z[0].i = Z[1].i = 0;
      for (const t in PROP) for (let v = 0; v < (PROP[t].n || 1); v++) Z[0].push(() => propArt(t, v));
      for (const b in BUILD) Z[0].push(() => Bld(b));
      if (this.Q.wash) Z[0].push(() => washSpr(this.Q.wash > 0.7 ? 1 : 0, 1));
      if (this.Q.fog) for (const z in TINT) if (TINT[z].fog) Z[0].push(() => fogSpr(TINT[z].fog));
      for (const f of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]) for (const e in EART) Z[1].push(() => enemyFrame(e, f));
      for (const e in WYRM) for (const q of ["head", "headO", "seg", "seg2", "tail"]) Z[1].push(() => wyrmPart(e, q));
    }
    const L = Z[stage],
      t0 = performance.now();
    while (L.i < L.length && performance.now() - t0 < ms) L[L.i++]();
    return L.i < L.length;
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
    const mote = (rate, cols, o = {}) =>
      spawn(rate, (x, y) =>
        F.add(x, y, rnd(8, 120), rnd(4, 16), rnd(-6, 6), rnd(-3, 9), rnd(3, 6), rnd(1.6, 3.6), 1.4, moteSpr(pick(cols)), {
          sw: 22,
          a: o.a || 0.85,
          solid: true,
        })
      );
    if (W.woods + W.hub > 0.4) {
      mote(9, ["#ffe9a0", "#fff6d0", "#ffd98a"]);
      if (night > 0.35)
        spawn(night * 8, (x, y) =>
          F.add(x, y, rnd(10, 70), rnd(-9, 9), rnd(-9, 9), rnd(-4, 7), rnd(2, 4), 6, 5, Art.spark(chance(0.7) ? "#f4f3a0" : "#ffe08a"), {
            sw: 30,
            a: 0.8,
          })
        );
      spawn(W.woods > 0.5 ? 2 : 1, (x, y) =>
        F.add(x, y - 40, rnd(90, 150), rnd(12, 34), rnd(4, 14), -26, rnd(2.8, 4.4), 5, 5, leafSpr(Math.floor(R() * 4)), {
          solid: true,
          sw: 46,
          a: 0.95,
        })
      );
    }
    if (W.ash > 0.4) {
      mote(11, ["#ffd98a", "#ffc478", "#fff0c0"]);
      spawn(3, (x, y) =>
        F.add(x, y - 40, rnd(80, 150), rnd(16, 40), rnd(4, 14), -30, rnd(2.6, 4), 5, 5, leafSpr(4 + Math.floor(R() * 2)), {
          solid: true,
          sw: 46,
          a: 0.95,
        })
      );
    }
    if (W.cavern > 0.4 || W.rift) {
      mote(9, ["#fff4ff", "#e8d4ff", "#ffe6ee"]);
      spawn(3, (x, y) =>
        F.add(
          x,
          y,
          rnd(4, 90),
          rnd(-5, 5),
          rnd(-5, 5),
          rnd(2, 16),
          rnd(1.6, 3.4),
          7,
          0,
          Art.spark(pick(["#d8f2ff", "#ecd4ff", "#ffe0ec"])),
          { sw: 10, a: 0.85 }
        )
      );
    }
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
    if (budget > 0 && performance.now() - t0 < 4) {
      const N = w.job ? [0, 0] : this.need(300).find(([x, y]) => !w.hasGround(x, y));
      if (N) w.groundAhead(N[0], N[1], 2.5);
      else if (this.frames % (dt < 0.024 ? 3 : 12) === 0) {
        if (!this.warm(3, 1) && w.kind === "reach") w.mapStep(6);
      }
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
        c.globalAlpha = 0.5 * a;
        c.drawImage(Art.puff("#6a4636"), -d.r * 1.25, -d.r * 1.25, d.r * 2.5, d.r * 2.5);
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
        c.globalAlpha = 0.8 * a;
        c.drawImage(
          Art.puff(kind === "poison" ? "#7f9a3c" : kind === "crystal" ? "#9a78c4" : "#d9642c"),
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
    if (Q.grass) this.grass(D, X0, X1, Y0, Y1, px, py);
    D.sort((a, b) => a.y - b.y);
    /* ---- shadows ---- */
    const dayT = clamp((g.day - 0.25) / 0.5, 0, 1),
      sun = g.day > 0.25 && g.day < 0.75,
      inside = (W.cavern || 0) + (W.rift || 0),
      sx = sun ? lerp(-1.25, 1.25, dayT) : 0.75,
      sy = sun ? 0.22 + Math.abs(dayT - 0.5) * 0.36 : 0.36,
      sa = (sun ? 0.17 + Math.sin(dayT * Math.PI) * 0.14 : 0.16) * (1 - inside * 0.4),
      blob = Art.shadow();
    for (const o of props) {
      if (o.sh) {
        c.globalAlpha = 0.8;
        const r = o.sh * o.s * 1.06;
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
    for (const o of props)
      if (o.t === "arch")
        for (const [lx, lr] of PROP.arch.legs) {
          c.globalAlpha = 0.8;
          c.drawImage(blob, o.x + lx - lr * 2, o.y * TILT - lr * 0.84, lr * 4, lr * 1.68);
        }
    c.globalAlpha = 0.86;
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
      else if (d.t === 3 && o.state !== "dead") sh(o.rx, o.ry, 22);
      else if (d.t === 12 && o.state !== "dead") sh(o.rx, o.ry, 22, o.rz);
      else if (d.t === 2) sh(o.kx || o.x, o.ky || o.y, 22);
      else if (d.t === 7) sh(o.x, o.y, 11, o.z);
    }
    if (p.state !== "dead") sh(px, py, 22, p.rz);
    c.globalAlpha = 1;
    /* rune circles under elites, target ring, portal and shrine */
    for (const e of g.enemies)
      if (e.elite && !e.dead && vis(e.rx, e.ry, 60))
        this.flat(c, Art.rune(e.rare ? "#ffcf5a" : "#e8604a", 1), e.rx, e.ry, e.r * 2.5, this.time * 0.6, 0.62);
    const tg = g.target();
    if (tg && !tg.segs) {
      const r = tg.r * 1.5 + 6;
      c.save();
      c.translate(tg.rx, tg.ry * TILT);
      c.scale(1, TILT);
      c.rotate(this.time * 1.4);
      c.globalAlpha = 0.95;
      for (const [lw, col] of [
        [5, INK],
        [3, "#ffd970"],
      ]) {
        c.strokeStyle = col;
        c.lineWidth = lw;
        for (let i = 0; i < 4; i++) {
          c.beginPath();
          c.arc(0, 0, r, (i * Math.PI) / 2, (i * Math.PI) / 2 + 0.85);
          c.stroke();
        }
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
        case 2: {
          const nx = o.kx || o.x,
            ny = o.ky || o.y,
            near = d2(nx, ny, px, py) < 260 * 260;
          o.vw = near ? viewOf(Math.atan2(py - ny, px - nx), o.vw) : 0;
          this.human(c, "npc", o.look, nx, ny, { t: this.time + nx, face: nx > px ? -1 : 1, view: Math.min(2, o.vw) });
          break;
        }
        case 3:
          if (o.mv > 0.2 && !(o.atk >= 0)) o.vw = viewOf(Math.atan2(o.vy, o.vx), o.vw);
          else if (o.atk >= 0) o.vw = o.back ? 3 : 1;
          this.human(c, o.cls, o.look, o.rx, o.ry, {
            t: this.time + o.wait,
            face: o.face,
            view: o.vw === undefined ? 1 : o.vw,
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
        case 13:
          c.setTransform(k * d.s, 0, -d.b * k * d.s, k * d.s, d.x * k + ox, d.y * TILT * k + oy);
          c.drawImage(d.im.c, -d.im.ax, -d.im.ay, d.im.w, d.im.h);
          base();
          break;
        default:
          break;
      }
    }
    /* ---- light ---- */
    this.lightPass(c, props, px, py, CW, CH, low, inside);
    base();
    /* ---- emissive ---- */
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
    void add;
    c.save();
    c.globalCompositeOperation = "source-over";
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
      const hw = o.b ? BUILD[o.b].w * 0.42 : PROP[o.t].hw || 54,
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
    base();
    const wx = o.x,
      wy = o.y * TILT,
      fd = o.t && PROP[o.t].flame;
    if (fd) this.fire(c, wx + fd[0], wy + fd[1], fd[2] * o.s, o.ph, al);
    if (o.b === "forge") {
      this.fire(c, wx - 36, wy - 8, 9, o.ph, al);
      this.fire(c, wx - 20, wy - 6, 11, o.ph + 2, al);
    } else if (o.b === "shrine") this.fire(c, wx, wy - 132, 21 + Math.sin(this.time * 2) * 1.5, 0, al);
    else if (o.b === "portal") this.portal(c, wx, wy, 1, al);
    c.globalAlpha = 1;
  }
  human(c, cls, look, x, y, o) {
    const mode = o.atk >= 0 ? "a" : o.mv > 0.2 ? "w" : "i",
      i = mode === "a" ? Math.min(3, Math.floor(o.atk * 4)) : mode === "w" ? ((Math.floor((o.ph / TAU) * 8) % 8) + 8) % 8 : 0,
      s = humanFrame(cls, look, o.view === undefined ? 1 : o.view, mode, i),
      k = this.k,
      f = o.face < 0 ? -1 : 1,
      br = mode === "i" ? 1 + Math.sin(o.t * 2.3) * 0.016 : 1;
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
    if (s.ox !== undefined && cls === "pyromancer")
      this.glows.push([x + s.ox * f, y * TILT + s.oy, 20, LOOKS[cls][look] ? LOOKS[cls][look].glow : "#ffe0a0", 0.6]);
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
    p.vw = viewOf(p.state === "dash" ? Math.atan2(p.dy, p.dx) : p.aim, p.vw);
    drawHumanoid(q, {
      cls: g.c.cls,
      look,
      view: spin ? 1 : p.vw,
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
      o.fillStyle = INK;
      o.fillRect(0, 0, n, n);
      c.globalAlpha = al;
      const d = Math.max(0.8, 0.55 * k);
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
        view: spin ? 1 : (m.vw = viewOf(m.aim, m.vw)),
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
      c.globalAlpha = al * (e.flash > 0 ? Math.min(0.55, e.flash * 6) : 0.22);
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
    put(tyrantPart("halo", e.bd.skin), 0, 148 + y, 1.16, t * 0.22);
    const back = e.hands.filter((h) => h.y < e.ry - 4),
      front = e.hands.filter((h) => h.y >= e.ry - 4),
      hand = (h) => put(tyrantPart("hand", e.bd.skin), 0, h.z, 1, Math.sin(t * 2 + h.s) * 0.12, -h.s, h.x, h.y);
    back.forEach(hand);
    put(tyrantPart("body", e.bd.skin), 0, y + 8, 1, Math.sin(t) * 0.02);
    put(tyrantPart("head", e.bd.skin), 0, 156 + y * 1.3, 1, Math.sin(t * 1.3) * 0.05);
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
          : iconCanvas(o.kind === "gold" ? "gold" : o.kind === "mat" ? o.mat : o.kind === "card" ? "card" : o.pot);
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
    for (let i = -4; i <= 4; i++) {
      const ux = -Math.sin(o.a) * i * 14,
        uy = Math.cos(o.a) * i * 14 * TILT,
        h = 74 + Math.sin(t * 3 + i) * 9;
      c.globalAlpha = 0.62 + Math.sin(t * 5 + i * 1.7) * 0.18;
      c.drawImage(beamSpr(i % 2 ? "#f2b8dc" : "#ffe2a0"), ux - 10, uy - h, 20, h + 6);
    }
    c.restore();
    c.globalCompositeOperation = "source-over";
    c.globalAlpha = 1;
  }
  /* Loose grass that bends in the wind and away from the player. */
  grass(D, X0, X1, Y0, Y1, px, py) {
    const pool = this.gp || (this.gp = []);
    let np = 0;
    const W = this.W,
      w = this.g.world,
      a = (W.woods || 0) + (W.hub || 0);
    if (a < 0.15 || w.kind !== "reach") return;
    const S = 58,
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
        const q = pool[np] || (pool[np] = { t: 13, y: 0, o: null, x: 0, s: 1, b: 0, im: null });
        np++;
        q.y = y;
        q.x = x;
        q.s = s;
        q.b = b;
        q.im = im;
        D.push(q);
      }
  }
  teleShape(c, t, glow) {
    const u = clamp(t.t / t.dur, 0, 1),
      col = t.mine ? "#f0a848" : t.col === "#ff3a30" ? "#d21c3c" : t.col,
      pulse = 0.5 + 0.5 * Math.sin(this.time * 14);
    c.save();
    c.globalAlpha = 1;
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
      c.fillStyle = rgba(col, t.mine ? 0.12 : 0.2);
      c.fill();
      path(Math.max(0.02, u));
      c.fillStyle = rgba(col, t.mine ? 0.16 : 0.32);
      c.fill();
      if (t.mine && t.shape === "circle") {
        c.rotate(this.time * 1.6);
        c.globalAlpha = 0.85;
        c.drawImage(Art.rune("#f0a848", 1), -t.r, -t.r, t.r * 2, t.r * 2);
      }
    } else {
      path(1);
      c.strokeStyle = rgba(INK, 0.6);
      c.lineWidth = 6;
      c.stroke();
      c.strokeStyle = "#fff3d6";
      c.lineWidth = 4;
      c.stroke();
      c.strokeStyle = rgba(col, 0.82 + pulse * 0.18);
      c.lineWidth = 2.4;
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
      cave = [0.9, 0.85, 0.98],
      rift = [0.92, 0.85, 0.97],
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
    l.globalAlpha = 0.2;
    l.drawImage(this.vignette("#8a6a86"), 0, 0, w, h);
    if (this.Q.wash) {
      l.globalAlpha = this.Q.wash;
      l.drawImage(washSpr(this.Q.wash > 0.7 ? 1 : 0, 1), 0, 0, w, h);
    }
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
      if (col === "#8a6a86") {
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
      gk = (this.gk = clamp(0.36 + (dark - 0.25) * 1.5, 0.36, 1)),
      G = (x, y, r, col, a) => {
        c.globalCompositeOperation = "lighter";
        c.globalAlpha = a * gk;
        c.drawImage(Art.glow(col), x - r, y - r, r * 2, r * 2);
        c.globalCompositeOperation = "source-over";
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
      if (o.b === "forge") {
        if (g.tick % 9 === 0 && chance(0.6)) g.fx.ember(X + 58, o.y, 178, "#ff9a4a", { r: 6, s: 6, up: 1 });
      }
      if (o.b === "shrine") {
        G(X, Y - 150, 100 + Math.sin(t * 1.7) * 7, "#ffcf6a", 0.4);
        if (chance(0.25)) g.fx.ember(X, o.y, 150, "#ffd98a", { r: 12, s: 7, up: 1.2, life: 1.6 });
      }
    }
    if (g.world.kind === "reach")
      for (const q of g.world.liquidGlows())
        if (this.vis(q.x, q.y, q.r)) {
          const a = q.lava ? 0.34 + Math.sin(t * 1.4 + q.ph) * 0.1 : 0.1 + Math.sin(t * 0.9 + q.ph) * 0.04;
          c.globalCompositeOperation = "lighter";
          c.globalAlpha = a * gk;
          c.drawImage(Art.glow(q.col), q.x - q.r, q.y * TILT - q.r * TILT, q.r * 2, q.r * 2 * TILT);
          c.globalCompositeOperation = "source-over";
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
          col = z.kind === "poison" ? "#b9d860" : z.kind === "crystal" ? "#d9b4f2" : "#ffb45a";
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
      if (d.t === 1) G(o.x, o.y * TILT - 20, 34 + Math.sin(t * 2.4 + o.x) * 4, o.kind === "ore" ? "#c8f0ff" : "#f0dcff", 0.5);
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
          G(o.rx, o.ry * TILT - 114, 74 + o.atk * 40, "#ffd8f4", 0.5);
          for (const h of o.hands) G(h.x, h.y * TILT - h.z, 46, "#ffe6b8", 0.35);
          this.flat(c, Art.rune("#c98ae0", 0), o.rx, o.ry, 96, t * 0.5, 0.6, true);
        }
      } else if (d.t === 4 && !o.dead) {
        const E = EGLOW[o.type];
        if (E && dark > 0.34) {
          const f = o.face < 0 ? -1 : 1,
            ey = o.ry * TILT - o.rz - (o.def.float ? Math.sin(t * 2.4 + o.sx) * 3 : 0),
            al = clamp((dark - 0.28) * 2.6, 0, 1);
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
              ? "#d8f6ec"
              : o.type === "imp"
                ? "#ffc070"
                : o.type === "brute"
                  ? "#ffb45a"
                  : o.type === "golem"
                    ? "#ffd0e0"
                    : "#f0dcff",
            0.3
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
  fire(c, x, y, s, ph, al = 1) {
    const t = this.time,
      f = flameSpr(),
      a = 1 + Math.sin(t * 11 + ph * 3) * 0.12,
      b = 1 + Math.sin(t * 17 + ph) * 0.08;
    c.save();
    c.translate(x, y);
    c.transform(1, 0, Math.sin(t * 7 + ph) * 0.14, 1, 0, 0);
    c.globalAlpha = 0.95 * al;
    c.drawImage(f, -s * 1.25 * b, -s * 3 * a, s * 2.5 * b, s * 3.5 * a);
    c.restore();
    if (this.Q.dens >= 0.5 && chance(0.05)) this.g.fx.ember(x, y / TILT, 6, "#ffa04a", { r: s * 0.4, s: 5, up: 1.4 });
  }
  portal(c, x, y, s = 1, al = 1) {
    const t = this.time,
      im = swirlSpr();
    c.save();
    c.translate(x, y - 100 * s);
    c.scale(0.78 * s, 0.94 * s);
    for (let i = 0; i < 3; i++) {
      c.save();
      c.rotate(t * (0.5 + i * 0.45) * (i % 2 ? -1 : 1));
      const r = 84 - i * 17;
      c.globalAlpha = (0.8 - i * 0.14) * al;
      c.drawImage(im, -r, -r, r * 2, r * 2);
      c.restore();
    }
    c.restore();
    c.globalAlpha = (0.3 + Math.sin(t * 2) * 0.05) * al;
    const r = 130 * s;
    c.drawImage(Art.glow("#ffe6f4"), x - r, y - 100 * s - r, r * 2, r * 2);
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
        Art.spark(chance(0.5) ? "#f6c8ec" : "#ffe6a8")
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
      oy = this.oy,
      low = this.Q.dens < 0.5;
    /* rings: the spell's colour under a gold band, an ivory line and a turning string of beads */
    for (const r of F.rings) {
      const u = r.t / r.dur,
        q = lerp(r.r0, r.r1, easeOut(u)),
        a = 1 - u;
      if (!this.vis(r.x, r.y, r.r1)) continue;
      const X = r.x,
        Y = r.y * TILT,
        el = (rr1) => {
          c.beginPath();
          c.ellipse(X, Y, Math.max(0.1, rr1), Math.max(0.1, rr1 * TILT), 0, 0, TAU);
        },
        w = r.w * a;
      el(q);
      c.strokeStyle = r.col;
      c.globalAlpha = a * 0.6;
      c.lineWidth = w + 1;
      c.stroke();
      el(q);
      c.strokeStyle = mixHex(r.col, "#d99a3c", 0.6);
      c.globalAlpha = a;
      c.lineWidth = Math.max(1, w * 0.36 + 1);
      c.stroke();
      c.strokeStyle = "#fffaf0";
      c.lineWidth = Math.max(0.6, w * 0.14 + 0.5);
      c.stroke();
      if (!low && r.r1 > 40) {
        const n = clamp(Math.round(q / 9), 8, 26);
        c.fillStyle = "#fff3cf";
        c.beginPath();
        for (let i = 0; i < n; i++) {
          const t = (i / n) * TAU + u * 1.4,
            z = 1 + a * 1.8;
          const bx = X + Math.cos(t) * (q + w * 0.6 + 3),
            by = Y + Math.sin(t) * (q + w * 0.6 + 3) * TILT;
          c.moveTo(bx + z, by);
          c.arc(bx, by, z, 0, TAU);
        }
        c.fill();
      }
    }
    for (const s of F.slashes) {
      const u = s.t / s.dur,
        e = easeOut(Math.min(1, u * 1.7)),
        im = slashSpr(s.col),
        r = s.range * 1.12;
      c.save();
      c.translate(s.x, s.y * TILT - s.z);
      c.scale(1, 0.72);
      c.rotate(s.ang + s.dir * lerp(-0.75, 0.5, e) * s.arc * 0.7);
      c.scale(1, s.dir * clamp(s.arc / 1.15, 0.6, 1.7));
      c.globalAlpha = clamp((1 - u) * 1.8, 0, 1);
      const q = r * (0.86 + e * 0.2);
      c.drawImage(im, -q, -q, q * 2, q * 2);
      if (s.w > 1.1) {
        c.globalAlpha *= 0.55;
        c.drawImage(im, -q * 1.14, -q * 1.14, q * 2.28, q * 2.28);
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
    c.globalCompositeOperation = "lighter";
    for (const f of F.flashes) {
      const u = f.t / f.dur;
      c.globalAlpha = (1 - u) * f.a * Math.min(1, (this.gk || 1) + 0.25);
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
          c.strokeStyle = mixHex(p.col, "#fff3cf", 0.45);
          c.lineWidth = 2;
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
    p.drawImage(a, 0, 0);
    q.globalCompositeOperation = "copy";
    q.drawImage(a, 0, 0, b.width, b.height);
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.globalCompositeOperation = "lighter";
    c.globalAlpha = 0.12;
    c.drawImage(a, 0, 0, W, H);
    c.globalAlpha = 0.2;
    c.drawImage(b, 0, 0, W, H);
    c.globalAlpha = 1;
    c.globalCompositeOperation = "source-over";
  }
  /* Fog and sun shafts are painted small, then added to the picture in one go. */
  fog(c, CW, CH, W, dt) {
    const n = this.Q.fog;
    this.fogT += dt;
    const z = ["rift", "cavern", "ash", "woods", "hub"].reduce((a, b) => ((W[b] || 0) > (W[a] || 0) ? b : a), "hub"),
      D = 8,
      hw = Math.ceil(CW / D),
      hh = Math.ceil(CH / D),
      B = this.sb || (this.sb = mkCanvas(8, 8)),
      b = B.getContext("2d");
    if (!n && !this.Q.rays) return;
    if (B.width !== hw || B.height !== hh) {
      B.width = hw;
      B.height = hh;
    }
    b.setTransform(1, 0, 0, 1, 0, 0);
    b.globalCompositeOperation = "source-over";
    b.globalAlpha = 1;
    b.fillStyle = "#000";
    b.fillRect(0, 0, hw, hh);
    b.setTransform(1 / D, 0, 0, 1 / D, 0, 0);
    b.globalCompositeOperation = "lighter";
    const G = 3;
    if (n) {
      const dark = 1 - (this.amb[0] + this.amb[1] + this.amb[2]) / 3,
        im = fogSpr(TINT[z].fog),
        S = Math.round(760 * this.k),
        base = (z === "hub" ? 0.03 : z === "ash" ? 0.05 : 0.055) * (0.8 + dark * 0.8) * G;
      for (let l = 0; l < n; l++) {
        const par = 1.06 + l * 0.17,
          sp = 9 + l * 8,
          ox = Math.floor(((((this.fogT * sp * (l % 2 ? -1 : 1) - this.cx * par) * this.k + l * 400) % S) + S) % S),
          oy = Math.floor(((((this.fogT * sp * 0.24 - this.cy * TILT * par) * this.k + l * 170) % S) + S) % S);
        b.globalAlpha = Math.min(1, base * (1 - l * 0.2));
        for (let y = oy - S; y < CH; y += S) for (let x = ox - S; x < CW; x += S) b.drawImage(im, x, y, S, S);
      }
    }
    const lit = this.rays(b, CW, CH, W, G);
    c.setTransform(1, 0, 0, 1, 0, 0);
    if (n || lit) {
      c.globalCompositeOperation = "lighter";
      c.globalAlpha = 1 / G;
      c.drawImage(B, 0, 0, CW, CH);
      c.globalAlpha = 1;
    }
    if (this.Q.weather > 1 && z === "woods") {
      const q = this.time,
        k = this.k,
        I = clamp(Math.sin(q * 0.05) * 1.6 - 0.5, 0, 1);
      if (I > 0) {
        c.globalCompositeOperation = "source-over";
        c.strokeStyle = "rgba(246,250,255,.75)";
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
  /* Slanting shafts of warm sun that drift with the camera. The preset sets how many. */
  rays(c, CW, CH, W, gain) {
    const n = this.Q.rays;
    if (!n) return 0;
    const inside = (W.cavern || 0) + (W.rift || 0),
      day = clamp((this.amb[0] - 0.72) / 0.25, 0, 1),
      str = lerp(day, 0.62, clamp(inside, 0, 1));
    if (str < 0.05) return 0;
    const im = raySpr(inside > 0.5 ? "#f4e4ff" : (W.ash || 0) > 0.5 ? "#ffdfa0" : "#ffefb8"),
      k = this.k,
      P = 460,
      i0 = Math.floor((this.cx * 0.8) / P);
    const S = Math.max(CH * 1.12, 460 * k);
    for (let i = 0; i < n; i++) {
      const id = i0 + i - (n >> 1),
        h = hash2(id, 5, 8),
        x = ((id + h * 0.6) * P - this.cx * 0.8) * k + CW * 0.62;
      c.globalAlpha = gain * str * (0.15 + 0.07 * Math.sin(this.time * 0.35 + id * 2.1)) * (0.7 + h * 0.5);
      const w = S * (0.62 + h * 0.4);
      if (x < -w || x - w * 0.6 > CW) continue;
      c.drawImage(im, x - w * 0.6, -CH * 0.06, w, S);
    }
    return 1;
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
        woods: ["#a9c4d6", "#e6e4d8", "#fffaf0"],
        hub: ["#a9c4d6", "#e6e4d8", "#fffaf0"],
        ash: ["#e0a98c", "#f8dcb0", "#fff4dc"],
        cavern: ["#9f94c8", "#dccbe4", "#fff6ff"],
      }[z],
      k = this.k;
    const l = c.createLinearGradient(0, 0, 0, H);
    l.addColorStop(0, P[0]);
    l.addColorStop(1, P[1]);
    c.fillStyle = l;
    c.fillRect(0, 0, W, H);
    for (const [par, S0, al] of [
      [0.07, 900, 0.7],
      [0.17, 560, 0.6],
    ]) {
      const im = fogSpr(P[2]),
        S = Math.round(S0 * k),
        ox = Math.floor((((-this.cx * par * k + this.time * 4 * k) % S) + S) % S),
        oy = Math.floor((((-this.cy * TILT * par * k) % S) + S) % S);
      c.globalAlpha = al;
      for (let y = oy - S; y < H; y += S) for (let x = ox - S; x < W; x += S) c.drawImage(im, x, y, S, S);
    }
    const st = moteSpr("#fffaf0");
    for (let i = 0; i < 26; i++) {
      const a = hash2(i, 1, 60),
        b = hash2(i, 2, 60),
        par = 0.1 + a * 0.12,
        x = (((b * W * 1.3 - this.cx * par * k) % (W * 1.1)) + W * 1.1) % (W * 1.1),
        y = (((hash2(i, 3, 60) * H * 1.3 - this.cy * TILT * par * k) % (H * 1.1)) + H * 1.1) % (H * 1.1),
        s = (1.4 + a * 2.6) * k;
      c.globalAlpha = 0.4 + 0.4 * Math.abs(Math.sin(this.time * (0.5 + a) + i));
      c.drawImage(st, x - s, y - s, s * 2, s * 2);
    }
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
      c.globalAlpha = 0.45 + d * 0.4;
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
      g.lineWidth = 3.6;
      g.strokeStyle = rgba(INK, 0.92);
      g.font = f1;
      g.strokeText(text, w / 2, size);
      g.fillStyle = col;
      g.fillText(text, w / 2, size);
      if (sub) {
        g.font = f2;
        g.strokeText(sub, w / 2, size * 1.9);
        g.fillStyle = "#e9dcc0";
        g.fillText(sub, w / 2, size * 1.9);
      }
      return { c, w, h };
    });
  }
  labels(c, D, px, py) {
    const g = this.g,
      u = clamp(1 / this.zoom, 0.8, 1.45),
      put = (L, x, y) => c.drawImage(L.c, x - (L.w * u) / 2, y - L.h * u, L.w * u, L.h * u),
      bar = (x, y, w, h, v, col, back = rgba(INK, 0.88)) => {
        c.fillStyle = back;
        c.fillRect(x - w / 2 - 1, y - 1, w + 2, h + 2);
        c.fillStyle = col;
        c.fillRect(x - w / 2, y, w * clamp(v, 0, 1), h);
      };
    for (const d of D) {
      const o = d.o;
      if (d.t === 4 && !o.dead) {
        const top = o.ry * TILT - Math.max(o.h * 1.08, (ETOP[o.type] || 0) * o.sc) - o.rz - 6;
        if (o.hp < o.max || o.id === g.tid || o.elite) {
          bar(o.rx, top, o.elite ? 56 : 36, o.elite ? 5 : 3.6, o.hp / o.max, o.elite ? (o.rare ? "#ffcf4a" : "#ff8a3a") : "#e0413a");
          if (o.elite || o.id === g.tid)
            put(this.label(`${o.name}  ${o.level}`, o.rare ? "#ffd766" : o.elite ? "#ffb07a" : "#f0d9d0", 12), o.rx, top - 2);
        }
      } else if (d.t === 3) {
        const y = o.ry * TILT - 73;
        if (o.state !== "dead") {
          put(this.label(o.name + (o.title ? " " + o.title : ""), "#bfe3ff", 11.5, 600, o.guild ? `<${o.guild}>` : ""), o.rx, y);
          if (o.hp < o.max * 0.98) bar(o.rx, y + 1, 30, 3, o.hp / o.max, "#6fd07a");
          if (o.sayT > 0) this.bubble(c, o.say, o.rx, y - 26 * u);
        }
      } else if (d.t === 12) {
        const y = o.ry * TILT - 74 - o.rz;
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
          (o.ky || o.y) * TILT - 72
        );
      else if (d.t === 7 && o.kind === "item" && o.land && o.item.rar >= 2)
        put(this.label(o.item.name, RARITY[o.item.rar].color, 11.5), o.x, o.y * TILT - 28);
    }
    if (g.p.sayT > 0) {
      g.p.sayT -= 1 / 60;
      this.bubble(c, g.p.say, px, py * TILT - 74);
    }
    if (g.world.kind === "reach")
      for (const z of ZONE_KEYS) {
        const w = g.world.way[z];
        if (this.vis(w.x, w.y, 60))
          put(this.label(g.c.way[z] ? "Goddess Statue" : "Goddess Statue (dormant)", "#ffe7a8", 12), w.x + 46, w.y * TILT - 156);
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
      g.fillStyle = "#fdf4dc";
      g.fill();
      g.strokeStyle = "#a97c4a";
      g.lineWidth = 1.4;
      g.stroke();
      poly(g, [w / 2 - 5, h - 0.6, w / 2 + 5, h - 0.6, w / 2, h + 6]);
      g.fillStyle = "#fdf4dc";
      g.fill();
      g.font = f;
      g.textAlign = "center";
      g.fillStyle = "#3f2a1c";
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
        f = `800 38px ${FONT_NUM}`,
        t = mkCanvas(4, 4).getContext("2d");
      t.font = f;
      const w = t.measureText(ch).width,
        c = mkCanvas((w + 14) * s, 56 * s),
        g = c.getContext("2d");
      g.scale(s, s);
      g.font = f;
      g.lineJoin = "round";
      g.lineWidth = 9;
      g.strokeStyle = line;
      g.strokeText(ch, 7, 42);
      g.lineWidth = 3.4;
      g.strokeStyle = "#fffaf0";
      g.strokeText(ch, 7, 42);
      const lg = g.createLinearGradient(0, 12, 0, 44);
      lg.addColorStop(0, "#fffef6");
      lg.addColorStop(0.45, col);
      lg.addColorStop(1, mixHex(col, line, 0.42));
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
    if (g.path) this.drawPath(c, px, py);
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
    c.strokeStyle = INK;
    c.lineWidth = 2.6;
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
/* Slash: a brushed crescent of colour with a gold and ivory filigree edge and star-dust at the tip. */
const slashSpr = (col) =>
  Art.get("slash" + col, () => {
    const n = 288,
      c = mkCanvas(n, n),
      g = c.getContext("2d"),
      m = n / 2,
      K = n / 256,
      q = seeded(31),
      gold = mixHex(col, "#dba544", 0.68),
      ivory = "#fffaf0";
    g.lineCap = g.lineJoin = "round";
    const pt = (a, rr1) => [m + Math.cos(a) * rr1 * K, m + Math.sin(a) * rr1 * K],
      thick = (t) => Math.pow(Math.sin(t * Math.PI), 0.7) * (0.35 + t * 0.65),
      cres = (r0, r1, a0, a1, fill) => {
        g.beginPath();
        for (let i = 0; i <= 28; i++) g[i ? "lineTo" : "moveTo"](...pt(lerp(a0, a1, i / 28), r1));
        for (let i = 28; i >= 0; i--) {
          const t = i / 28;
          g.lineTo(...pt(lerp(a0, a1, t), lerp(r1, r0, thick(t))));
        }
        g.closePath();
        g.fillStyle = fill;
        g.fill();
      },
      grad = (h, a) => {
        const l = g.createLinearGradient(m, 14, m, n - 14);
        l.addColorStop(0, rgba(h, 0));
        l.addColorStop(0.45, rgba(h, a * 0.7));
        l.addColorStop(1, rgba(h, a));
        return l;
      };
    cres(50, 123, -1.35, 1.25, grad(col, 0.34));
    cres(72, 121, -1.28, 1.22, grad(mixHex(col, ivory, 0.4), 0.72));
    /* dry brush streaks */ for (let i = 0; i < 26; i++) {
      const r0 = 62 + q() * 52,
        a0 = -0.9 + q() * 0.9,
        a1 = a0 + 0.5 + q() * 0.7;
      g.strokeStyle = rgba(q() < 0.5 ? ivory : col, 0.18 + q() * 0.3);
      g.lineWidth = (1 + q() * 2.6) * K;
      g.beginPath();
      g.arc(m, m, r0 * K, a0, Math.min(1.15, a1));
      g.stroke();
    }
    cres(103, 121, -1.2, 1.2, grad(gold, 0.95));
    cres(108, 119, -1.12, 1.2, grad(ivory, 1));
    /* filigree scrolls along the inner edge */ for (let i = 0; i < 6; i++) {
      const a = -0.62 + i * 0.3,
        s = (4 + i * 1.9) * K,
        [x, y] = pt(a, 99 - i * 0.6);
      g.save();
      g.translate(x, y);
      g.rotate(a + Math.PI);
      for (const [w, h] of [
        [3.4 * K, rgba(gold, 0.95)],
        [1.3 * K, ivory],
      ]) {
        g.strokeStyle = h;
        g.lineWidth = w;
        g.beginPath();
        g.moveTo(0, 0);
        g.bezierCurveTo(s * 1.6, -s * 0.2, s * 2, s * 1.4, s, s * 1.3);
        g.bezierCurveTo(s * 0.4, s * 1.2, s * 0.5, s * 0.5, s * 0.9, s * 0.6);
        g.stroke();
      }
      g.restore();
    }
    const sp = Art.spark(mixHex(col, "#ffe08a", 0.5));
    for (const [a, r0, z] of [
      [1.16, 116, 22],
      [0.86, 126, 11],
      [0.52, 88, 10],
      [0.2, 122, 8],
      [1.0, 82, 9],
    ]) {
      const [x, y] = pt(a, r0),
        d = z * K;
      g.drawImage(sp, x - d, y - d, d * 2, d * 2);
    }
    return c;
  });
const crescentSpr = (col) =>
  Art.get("cres" + col, () => {
    const n = 192,
      c = mkCanvas(n, n),
      g = c.getContext("2d"),
      m = n / 2,
      gold = mixHex(col, "#dba544", 0.68);
    g.lineCap = "round";
    for (const [w, a, q] of [
      [48, 0.42, col],
      [34, 0.75, mixHex(col, "#fffaf0", 0.45)],
      [20, 1, gold],
      [13, 1, "#fffaf0"],
    ]) {
      g.beginPath();
      g.moveTo(m - 6, 14);
      g.quadraticCurveTo(m + 92, m, m - 6, n - 14);
      g.quadraticCurveTo(m + 92 - w * 1.8, m, m - 6, 14);
      g.fillStyle = rgba(q, a);
      g.fill();
    }
    for (let i = -2; i <= 2; i++) {
      const y = m + i * 24,
        x = m + 13 - Math.abs(i) * 5;
      for (const [w, h] of [
        [3.6, gold],
        [1.3, "#fffaf0"],
      ]) {
        g.strokeStyle = h;
        g.lineWidth = w;
        g.beginPath();
        g.moveTo(x + 8, y);
        g.bezierCurveTo(x - 10, y - 9, x - 12, y + 5, x - 3, y + 4);
        g.stroke();
      }
    }
    const sp = Art.spark("#ffe9b0");
    for (const [x, y, z] of [
      [m - 4, 18, 15],
      [m - 4, n - 18, 15],
      [m + 40, m, 13],
    ])
      g.drawImage(sp, x - z, y - z, z * 2, z * 2);
    return c;
  });
const bladeSpr = () =>
  Art.get("blade", () =>
    Art.bake(
      22,
      66,
      11,
      33,
      (g) => {
        g.beginPath();
        g.moveTo(0, -30);
        g.quadraticCurveTo(6, -18, 4, 14);
        g.lineTo(0, 20);
        g.lineTo(-4, 14);
        g.quadraticCurveTo(-6, -18, 0, -30);
        g.closePath();
        Fk(g, lin(g, -5, 0, 5, 0, "#ffffff", "#e6eef4", "#b4c0d6"), 1);
        g.strokeStyle = "#c79b52";
        g.lineWidth = 1;
        g.beginPath();
        g.moveTo(0, -24);
        g.lineTo(0, 12);
        g.stroke();
        g.beginPath();
        g.moveTo(-8, 14);
        g.quadraticCurveTo(0, 19, 8, 14);
        g.quadraticCurveTo(0, 25, -8, 14);
        g.closePath();
        Fk(g, "#e6b85c", 1);
      },
      null,
      2
    )
  );
const knifeSpr = (col) =>
  Art.get("knife" + col, () =>
    Art.bake(
      16,
      34,
      8,
      17,
      (g) => {
        g.beginPath();
        g.moveTo(0, -15);
        g.quadraticCurveTo(4.6, -5, 2.4, 4);
        g.lineTo(-2.4, 4);
        g.quadraticCurveTo(-4.6, -5, 0, -15);
        g.closePath();
        Fk(g, lin(g, -3, 0, 3, 0, "#ffffff", mixHex(col, "#ffffff", 0.5), col), 1);
        rr(g, -1.6, 5, 3.2, 8, 1.4);
        Fk(g, "#8a5c46", 0.9);
        rr(g, -4.6, 3, 9.2, 2.8, 1.3);
        Fk(g, "#e6b85c", 0.9);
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
      ["rgba(232,104,52,.75)", 1],
      ["rgba(255,176,82,.92)", 0.74],
      ["rgba(255,240,186,1)", 0.42],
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
    r.addColorStop(0, "rgba(255,254,244,1)");
    r.addColorStop(0.25, "rgba(255,228,236,.92)");
    r.addColorStop(0.6, "rgba(206,170,226,.8)");
    r.addColorStop(0.9, "rgba(150,130,200,.55)");
    r.addColorStop(1, "rgba(150,130,200,0)");
    g.fillStyle = r;
    g.beginPath();
    g.arc(0, 0, 126, 0, TAU);
    g.fill();
    g.lineCap = "round";
    for (let a = 0; a < 6; a++) {
      g.beginPath();
      for (let i = 0; i < 60; i++) {
        const t = i / 59,
          q = (a / 6) * TAU + t * 3.6,
          d = 8 + t * 108;
        g[i ? "lineTo" : "moveTo"](Math.cos(q) * d, Math.sin(q) * d);
      }
      g.strokeStyle = a % 2 ? "rgba(255,222,160,.75)" : "rgba(244,196,232,.75)";
      g.lineWidth = 10;
      g.stroke();
      g.strokeStyle = "rgba(255,252,240,.95)";
      g.lineWidth = 3;
      g.stroke();
    }
    return c;
  });
const shellSpr = (col) =>
  Art.get("shell" + col, () => {
    const c = mkCanvas(160, 160),
      g = c.getContext("2d"),
      gold = mixHex(col, "#dba544", 0.6),
      r = g.createRadialGradient(80, 80, 30, 80, 80, 77);
    r.addColorStop(0, rgba(col, 0));
    r.addColorStop(0.72, rgba(col, 0.2));
    r.addColorStop(0.95, rgba(col, 0.7));
    r.addColorStop(1, rgba(col, 0));
    g.fillStyle = r;
    g.fillRect(0, 0, 160, 160);
    g.translate(80, 80);
    for (const [w, h] of [
      [4, gold],
      [1.5, "#fffaf0"],
    ]) {
      g.strokeStyle = h;
      g.lineWidth = w;
      g.beginPath();
      g.arc(0, 0, 73, 0, TAU);
      g.stroke();
      for (let i = 0; i < 8; i++) {
        g.save();
        g.rotate((i / 8) * TAU);
        g.beginPath();
        g.moveTo(0, -72);
        g.bezierCurveTo(12, -68, 14, -57, 6, -56);
        g.moveTo(0, -72);
        g.bezierCurveTo(-12, -68, -14, -57, -6, -56);
        g.stroke();
        g.restore();
      }
    }
    g.fillStyle = "rgba(255,255,255,.55)";
    g.beginPath();
    g.ellipse(-28, -34, 17, 8, -0.7, 0, TAU);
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
      [9, rgba(INK, 0.5)],
      [3, "rgba(255,226,160,.8)"],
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
/* Drifting leaves and petals: 0-1 sage, 2-3 blossom, 4-5 autumn. */
const leafSpr = (i = 0) =>
  Art.get("leafs" + i, () => {
    const c = mkCanvas(28, 28),
      g = c.getContext("2d"),
      C = ["#a9bb66", "#cbd98f", "#f6c6cf", "#fff0ea", "#e8a04a", "#f3c268"][i];
    g.translate(14, 14);
    g.rotate(0.6);
    g.beginPath();
    g.moveTo(-11, 0);
    g.quadraticCurveTo(0, -7.6, 11, 0);
    g.quadraticCurveTo(0, 7, -11, 0);
    g.closePath();
    g.fillStyle = C;
    g.fill();
    g.strokeStyle = rgba(INK, 0.45);
    g.lineWidth = 1.3;
    g.stroke();
    if (i < 2 || i > 3) {
      g.beginPath();
      g.moveTo(-10, 0);
      g.lineTo(8, 0);
      g.stroke();
    }
    return c;
  });
const moteSpr = (col) =>
  Art.get("mote" + col, () => {
    const c = mkCanvas(32, 32),
      g = c.getContext("2d"),
      l = g.createRadialGradient(16, 16, 0, 16, 16, 16);
    l.addColorStop(0, "rgba(255,254,244,1)");
    l.addColorStop(0.3, rgba(mixHex(col, "#fffdf0", 0.4), 0.95));
    l.addColorStop(0.55, rgba(col, 0.4));
    l.addColorStop(1, rgba(col, 0));
    g.fillStyle = l;
    g.fillRect(0, 0, 32, 32);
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
const raySpr = (col) =>
  Art.get("ray" + col, () => {
    const n = 160,
      c = mkCanvas(n, n),
      g = c.getContext("2d"),
      q = seeded(66);
    for (let i = 0; i < 26; i++) {
      const u = q(),
        w = 6 + q() * 26,
        x0 = 74 + u * 76,
        x1 = x0 - 82;
      const l = g.createLinearGradient(x0, 0, x0 + w * 0.88, w * 0.46);
      l.addColorStop(0, rgba(col, 0));
      l.addColorStop(0.5, rgba(col, 0.16));
      l.addColorStop(1, rgba(col, 0));
      g.fillStyle = l;
      poly(g, [x0, 0, x0 + w, 0, x1 + w * 1.3, n, x1, n]);
      g.fill();
    }
    g.globalCompositeOperation = "destination-in";
    const f = g.createLinearGradient(0, 0, 0, n);
    f.addColorStop(0, "rgba(0,0,0,1)");
    f.addColorStop(0.55, "rgba(0,0,0,.7)");
    f.addColorStop(1, "rgba(0,0,0,0)");
    g.fillStyle = f;
    g.fillRect(0, 0, n, n);
    return c;
  });
/* Uneven watercolour wash that pools toward the edges of the page. mul: opaque version for the light map. */
const washSpr = (fine, mul) =>
  Art.get("wash" + fine + (mul ? "m" : ""), () => {
    const c = tileNoise(fine ? 256 : 128, 5, 219, (d, o, v) => {
      const n = fine ? 256 : 128,
        i = o / 4,
        x = ((i % n) / n) * 2 - 1,
        y = (Math.floor(i / n) / n) * 2 - 1,
        e = Math.pow(Math.pow(Math.abs(x), 3.2) + Math.pow(Math.abs(y), 3.2), 1 / 3.2) + (v - 0.5) * 0.36,
        a = smooth(0.74, 1.08, e),
        pool = Math.exp(-Math.pow((e - 0.9) / 0.035, 2)) * 0.12,
        t = smooth(0.3, 0.7, v);
      const A = clamp(a * 0.4 + pool, 0, 0.5),
        k = mul ? A * 1.5 : 1,
        b = mul ? 255 * (1 - k) : 0;
      d[o] = b + lerp(150, 206, t) * k;
      d[o + 1] = b + lerp(122, 164, t) * k;
      d[o + 2] = b + lerp(172, 138, t) * k;
      d[o + 3] = mul ? 255 : A * 255;
    });
    return c;
  });
const grassSpr = () =>
  Art.get("grassS", () =>
    [0, 1, 2, 3].map((i) =>
      Art.bake(34, 34, 17, 30, (g) => {
        const q = seeded(40 + i),
          P = TUFT[i === 3 ? 1 : 0];
        for (let k = 0; k < 11; k++) {
          const a = (k / 10 - 0.5) * 1.5 + (q() - 0.5) * 0.3,
            h = 11 + q() * 12,
            bx = (k - 5) * 1.1,
            tx = Math.sin(a) * h + (k - 5) * 0.8,
            ty = -Math.cos(a) * h;
          g.fillStyle = P[Math.floor(q() * 4)];
          g.beginPath();
          g.moveTo(bx - 1.3, 0);
          g.quadraticCurveTo(tx * 0.35 + bx * 0.5 - 1.2, -h * 0.65, tx, ty);
          g.quadraticCurveTo(tx * 0.4 + bx * 0.5 + 1.2, -h * 0.55, bx + 1.3, 0);
          g.fill();
          g.strokeStyle = rgba("#5f6a34", 0.3);
          g.lineWidth = 0.6;
          g.stroke();
        }
        if (i === 1) {
          blossom(g, 3, -20, 3, "#fff6ec", "#f3b84e");
          blossom(g, -6, -16, 2.6, "#fff6ec", "#f3b84e");
        }
        if (i === 2) {
          blossom(g, 5, -19, 2.8, "#f3b6c4");
          blossom(g, -3, -22, 2.4, "#c9acdf");
        }
      })
    )
  );
const islandSpr = (z, v) =>
  Art.get("isl" + z + v, () =>
    Art.bake(
      160,
      170,
      80,
      66,
      (g) => {
        const q = seeded(70 + v),
          C = z === "ash" ? [PAL.basalt, PAL.leaf[4]] : z === "cavern" ? [PAL.cave, PAL.leaf[3]] : [PAL.stone, PAL.leaf[0]],
          w = 36 + q() * 24;
        g.beginPath();
        g.moveTo(-w, 0);
        for (let i = 0; i <= 8; i++) {
          const t = i / 8;
          g.lineTo(lerp(-w, w, t), Math.sin(t * Math.PI) * (52 + q() * 44));
        }
        g.lineTo(w, 0);
        g.closePath();
        g.fillStyle = lin(g, -w, 0, w, 0, C[0][3], C[0][1]);
        g.fill();
        ink(g, 1, 0.3);
        g.beginPath();
        g.ellipse(0, 0, w, w * 0.32, 0, 0, TAU);
        g.fillStyle = C[1][2];
        g.fill();
        ink(g, 1, 0.3);
        g.fillStyle = C[1][3];
        g.beginPath();
        g.ellipse(-4, -1, w * 0.78, w * 0.22, 0, 0, TAU);
        g.fill();
        if (z === "cavern") {
          crystalShape(g, -8, 0, -0.2, 28, 5, PAL.crys[1]);
          crystalShape(g, 6, 1, 0.3, 20, 4, PAL.crys[0]);
        } else {
          g.fillStyle = PAL.bark[2];
          g.fillRect(-9, -16, 5, 17);
          clump(g, q, -7, -26, 14, C[1], {});
          clump(g, q, 12, -6, 8, C[1], {});
        }
      },
      null,
      1.5
    )
  );
const chestArt = (open) =>
  Art.get("chest" + open, () =>
    Art.bake(
      84,
      84,
      42,
      68,
      (g) => {
        const w = 24,
          B = PAL.bark,
          Au = "#e6b85c";
        if (open) {
          g.beginPath();
          g.moveTo(-w, -27);
          g.lineTo(-w + 3, -50);
          g.quadraticCurveTo(0, -58, w - 3, -50);
          g.lineTo(w, -27);
          g.closePath();
          Fk(g, lin(g, 0, -56, 0, -27, B[3], B[1]), 1.2);
          g.strokeStyle = Au;
          g.lineWidth = 3;
          g.stroke();
          g.fillStyle = "#5a3426";
          g.fillRect(-w, -30, w * 2, 8);
          for (let i = 0; i < 9; i++) {
            g.beginPath();
            g.ellipse(-19 + i * 4.8, -25 - (i % 3) * 2, 4.4, 2.8, 0, 0, TAU);
            Fk(g, i % 3 ? "#ffd970" : "#fff0b8", 0.7, 0.5);
          }
        }
        g.beginPath();
        rr(g, -w, -24, w * 2, 26, 3);
        Fk(g, lin(g, 0, -24, 0, 2, B[4], B[3], B[2]), 1.2);
        if (!open) {
          g.beginPath();
          g.moveTo(-w - 1, -23);
          g.quadraticCurveTo(-w - 1, -44, 0, -44);
          g.quadraticCurveTo(w + 1, -44, w + 1, -23);
          g.closePath();
          Fk(g, lin(g, 0, -44, 0, -23, "#ecd2a4", B[3]), 1.2);
        }
        g.strokeStyle = Au;
        g.lineWidth = 3.4;
        g.strokeRect(-w + 1, -23, w * 2 - 2, 24);
        [-13, 13].forEach((x) => {
          g.beginPath();
          g.moveTo(x, 1);
          g.lineTo(x, open ? -24 : -41);
          g.stroke();
        });
        rr(g, -6, -30, 12, 14, 3);
        Fk(g, "#ffe08a", 1.1);
        g.fillStyle = INK;
        g.beginPath();
        g.arc(0, -24, 2.2, 0, TAU);
        g.fill();
      },
      FIN.hub
    )
  );
/* Sprite tops, for placing name plates above the art. */
const ETOP = {
  wolf: 58,
  thorn: 60,
  treant: 150,
  wisp: 80,
  ghoul: 68,
  imp: 80,
  brute: 122,
  shard: 50,
  sentinel: 100,
  stalker: 92,
  golem: 136,
};

/* ---- the trail to a quest ---- */
Object.assign(View.prototype, {
  /* Dotted trail to follow and a gold marker on the target. */
  drawPath(c, px, py) {
    const P = this.g.path;
    if (!P || !P.goal) return;
    const L = [{ x: px, y: py }, ...P.pts.slice(P.i), P.goal];
    c.save();
    c.lineCap = "round";
    c.setLineDash([2, 15]);
    c.lineDashOffset = -this.time * 34;
    for (const [w, s] of [
      [8, "rgba(70,40,22,.55)"],
      [4.6, "#ffe08a"],
    ]) {
      c.lineWidth = w;
      c.strokeStyle = s;
      c.beginPath();
      L.forEach((q, i) => c[i ? "lineTo" : "moveTo"](q.x, q.y * TILT));
      c.stroke();
    }
    c.restore();
    const s = P.spot && P.spot.x !== undefined ? P.spot : P.goal;
    if (!this.vis(s.x, s.y, 120)) return;
    this.flat(c, Art.rune("#ffd766", 1), s.x, s.y, 62, this.time * 1.4, 0.95);
    const y = s.y * TILT - (s.h || 40) - 34 + Math.sin(this.time * 5) * 6;
    c.fillStyle = "#ffd766";
    c.strokeStyle = INK;
    c.lineWidth = 3;
    poly(c, [s.x - 12, y - 14, s.x + 12, y - 14, s.x, y + 6]);
    c.stroke();
    c.fill();
  },
});

/* ---- Keeping the world going ----
   Browsers stop drawing frames for a page nobody can see. A small worker keeps ticking, and those ticks run the same fixed
   60 Hz steps without drawing. Phones freeze the whole page after a few seconds in another app; nothing can run then, so on the
   way back the game carries on from where it was instead of jumping ahead. */
const BG_MS = 100,
  BG_MAX = 1,
  BG_FROZEN = 4000;
Object.assign(View.prototype, {
  startTicks() {
    const f = () => this.bgTick();
    try {
      const u = URL.createObjectURL(new Blob([`setInterval(() => postMessage(0), ${BG_MS})`], { type: "text/javascript" }));
      this.wk = new Worker(u);
      URL.revokeObjectURL(u);
      this.wk.onmessage = f;
      this.wk.onerror = () => {
        this.stopTicks();
        this.bgT = setInterval(f, 250);
      };
    } catch (e) {
      this.bgT = setInterval(f, 250);
    }
  },
  stopTicks() {
    if (this.wk) this.wk.terminate();
    this.wk = null;
    clearInterval(this.bgT);
  },
  bgTick() {
    const g = this.g,
      now = performance.now(),
      gap = now - this.alive;
    if (gap < (document.hidden ? 60 : 1500)) return;
    this.alive = now;
    if (g.sig.screen.v !== "game" || !g.p || !g.world) return;
    try {
      if (g.sig.load.v !== null) {
        this.loading();
        return;
      }
      if (gap > BG_FROZEN) this.rejoin();
      g.hitStop = g.slow = 0;
      g.acc = Math.min(g.acc + Math.min(gap / 1000, BG_MAX), BG_MAX);
      while (g.acc >= STEP) {
        g.step(STEP);
        g.acc -= STEP;
        if (!g.p) return;
        if (performance.now() - now > 250) {
          g.acc = 0;
          break;
        }
      }
      g.fx.update(Math.min(gap / 1000, 0.1));
      this.ghosts.length = 0;
      g.net.frame(now);
      this.last = 0;
      this.beat(now);
    } catch (e) {
      if (!this.err) {
        this.err = true;
        console.error("background error", e);
      }
    }
  },
  /* Timers in hidden tabs can slow to one a minute, which is too slow for Realtime's heartbeat. */
  beat(now) {
    const c = this.g.net.ch;
    if (!c || !c.live || !c.ws || c.ws.readyState !== 1 || now - (this.beatAt || 0) < 25000) return;
    this.beatAt = now;
    try {
      c.ws.send(JSON.stringify({ topic: "phoenix", event: "heartbeat", payload: {}, ref: "hb" }));
    } catch (e) {
      /* reconnects by itself */
    }
  },
  /* After a real freeze: let go of shared enemies someone else has been running, and take the current state from them. */
  rejoin() {
    const N = this.g.net;
    if (N.on && this.g.p) {
      if (!N.asleep) N.sleep();
      N.resume();
    }
  },
  visibility() {
    const g = this.g,
      now = performance.now();
    if (document.hidden) {
      if (g.c) g.persist();
      g.saves.flush();
      g.snd.pause(true);
      g.input.release();
      this.alive = now;
      if (IS_APPLE_TOUCH && g.net.on && g.p) {
        g.net.handAll();
        g.net.flush(false);
      }
      return;
    }
    if (now - this.alive > BG_FROZEN) this.rejoin();
    else g.net.resume();
    this.alive = now;
    this.last = 0;
    this.nextAt = 0;
    this.asT = 0;
    this.stale = true;
    this.snap();
    g.snd.pause(false);
    g.saves.resume();
  },
});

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
/* ---- Animated title screen: a picture-book valley in parallax, with clouds, sun shafts and petals ---- */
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
      hz = h * (w < h ? 0.4 : 0.47),
      T0 = { w, h, W, pad, hz, em: [] },
      cx = W / 2;
    T0.rx = cx + (w > h ? w * 0.3 : w * 0.3);
    T0.ry = h * (w > h ? 0.27 : 0.1);
    /* paper grain over a finished layer, only where paint is */
    const grain = (g, a) => {
      g.save();
      g.globalCompositeOperation = "source-atop";
      g.globalAlpha = a;
      const t = bristleTile();
      for (let y = 0; y < h; y += 256) for (let x = 0; x < W; x += 256) g.drawImage(t, x, y, 256, 256);
      g.restore();
    };
    T0.sky = mk((g) => {
      g.fillStyle = lin(g, 0, 0, 0, hz + h * 0.06, "#8fb7d2", "#bcd4dc", "#f2e6cc", "#ffe2b0");
      g.fillRect(0, 0, W, h);
      const q = seeded(9);
      for (let i = 0; i < 130; i++) {
        const y = q() * hz,
          x = q() * W;
        g.globalAlpha = 0.05 + q() * 0.08;
        g.strokeStyle = q() < 0.5 ? "#ffffff" : "#f8d9b0";
        g.lineWidth = 6 + q() * 26;
        g.beginPath();
        g.moveTo(x, y);
        g.quadraticCurveTo(x + 90, y - 12 + q() * 24, x + 160 + q() * 160, y + q() * 14);
        g.stroke();
      }
      g.globalAlpha = 1;
    });
    T0.clouds = mk((g) => {
      const q = seeded(14),
        puff = (x, y, k) => {
          for (const [dx, dy, r, c] of [
            [-60, 10, 34, "#e9d4dc"],
            [-18, 4, 46, "#efdce0"],
            [34, 8, 40, "#e9d4dc"],
            [70, 14, 26, "#efdce0"],
            [-46, 0, 32, "#fffaf0"],
            [-6, -14, 42, "#ffffff"],
            [38, -3, 34, "#fffaf0"],
            [66, 6, 22, "#ffffff"],
          ]) {
            const l = g.createRadialGradient(x + dx * k, y + dy * k, 0, x + dx * k, y + dy * k, r * k);
            l.addColorStop(0, rgba(c, 0.95));
            l.addColorStop(0.72, rgba(c, 0.8));
            l.addColorStop(1, rgba(c, 0));
            g.fillStyle = l;
            g.beginPath();
            g.arc(x + dx * k, y + dy * k, r * k, 0, TAU);
            g.fill();
          }
        };
      const u = Math.min(1.3, Math.max(0.6, h / 820));
      for (let i = 0; i < 7; i++) puff(((i + 0.2 + q() * 0.6) / 7) * W, hz * (0.16 + q() * 0.46), (0.7 + q() * 0.9) * u);
      for (let i = 0; i < 10; i++) puff(((i + q()) / 10) * W, hz * (0.82 + q() * 0.1), (0.8 + q() * 0.6) * u);
    });
    const ridge = (seed, base, amp, cols, f = 0.004, ln = 0.28) =>
      mk((g) => {
        const pts = [];
        for (let x = 0; x <= W + 6; x += 5) pts.push([x, base - amp * (fbm(x * f + seed, seed, seed, 4) * 1.6 - 0.35)]);
        g.fillStyle = lin(g, 0, base - amp * 1.1, 0, base + amp * 0.7, ...cols);
        g.beginPath();
        g.moveTo(0, h);
        pts.forEach((p) => g.lineTo(p[0], p[1]));
        g.lineTo(W, h);
        g.closePath();
        g.fill();
        const q = seeded(seed + 3);
        g.save();
        g.clip();
        for (let i = 0; i < W / 5; i++) {
          const x = q() * W,
            y = base - amp + q() * amp * 1.9;
          g.globalAlpha = 0.1 + q() * 0.16;
          g.strokeStyle = cols[Math.floor(q() * cols.length)];
          g.lineWidth = 3 + q() * 11;
          g.beginPath();
          g.moveTo(x, y);
          g.quadraticCurveTo(x + 24, y - 8, x + 40 + q() * 50, y + 4 + q() * 12);
          g.stroke();
        }
        g.restore();
        g.globalAlpha = 1;
        g.strokeStyle = rgba(INK, ln);
        g.lineWidth = 1.3;
        g.beginPath();
        pts.forEach((p, i) => g[i ? "lineTo" : "moveTo"](p[0], p[1]));
        g.stroke();
      });
    T0.far = ridge(3, hz + 2, h * 0.2, ["#c3bfe0", "#d7cce0", "#f0dcd4"], 0.004, 0.12);
    T0.mid = ridge(11, hz + 22, h * 0.13, ["#a9bfae", "#c4cfa8", "#e2dcb0"], 0.006, 0.2);
    /* Lanternrest on its hill */
    T0.keep = mk((g) => {
      const y0 = hz + 30,
        u = Math.min(1.2, Math.max(0.6, h / 820)),
        q = seeded(5),
        hill = (x) => y0 - 34 * u * Math.exp(-Math.pow((x - cx) / (w * 0.2 + 120), 2));
      g.fillStyle = lin(g, 0, y0 - 40 * u, 0, y0 + 70, "#c9d894", "#a5bb70", "#8ba65e");
      g.beginPath();
      g.moveTo(0, h);
      for (let x = 0; x <= W; x += 10) g.lineTo(x, hill(x) + 8);
      g.lineTo(W, h);
      g.closePath();
      g.fill();
      ink(g, 1.2, 0.3);
      const house = (x, w1, t, kind) => {
        x = cx + x * u;
        w1 *= u;
        t *= u;
        const b = hill(x) + 14 * u;
        g.beginPath();
        g.rect(x - w1, b - t, w1 * 2, t);
        g.fillStyle = lin(g, x - w1, 0, x + w1, 0, "#fffaec", "#f2e2c4", "#d2bba6");
        g.fill();
        ink(g, 1.2, 0.6);
        if (kind === 1) {
          g.beginPath();
          g.moveTo(x - w1 * 1.4, b - t + 2);
          g.quadraticCurveTo(x - w1 * 0.4, b - t - w1 * 1.1, x, b - t - w1 * 3.4);
          g.quadraticCurveTo(x + w1 * 0.4, b - t - w1 * 1.1, x + w1 * 1.4, b - t + 2);
          g.closePath();
        } else {
          g.beginPath();
          g.moveTo(x - w1 * 1.22, b - t + 2);
          g.lineTo(x - w1 * 0.7, b - t - w1 * 0.95);
          g.lineTo(x + w1 * 0.7, b - t - w1 * 0.95);
          g.lineTo(x + w1 * 1.22, b - t + 2);
          g.closePath();
        }
        g.fillStyle = lin(g, x - w1, 0, x + w1, 0, "#eb9a6e", "#d2724e", "#a85544");
        g.fill();
        ink(g, 1.3, 0.7);
        if (kind === 1) {
          g.fillStyle = "#e6b85c";
          g.beginPath();
          g.arc(x, b - t - w1 * 3.4, 2.6 * u, 0, TAU);
          g.fill();
          ink(g, 0.8, 0.7);
        }
        const n = Math.max(1, Math.floor(t / (30 * u)));
        for (let i = 0; i < n; i++)
          for (const d of w1 > 17 * u ? [-0.5, 0.5] : [0]) {
            if (q() < 0.2) continue;
            const wx = x + d * w1,
              wy = b - t + 10 * u + i * 27 * u,
              r = 3.2 * u;
            g.beginPath();
            g.moveTo(wx - r, wy + r * 3);
            g.lineTo(wx - r, wy);
            g.arc(wx, wy, r, Math.PI, 0);
            g.lineTo(wx + r, wy + r * 3);
            g.closePath();
            g.fillStyle = q() < 0.6 ? "#ffd98a" : "#8a7a9a";
            g.fill();
            ink(g, 0.9, 0.6);
          }
      };
      [
        [-214, 20, 40, 0],
        [-176, 13, 78, 1],
        [-134, 25, 60, 0],
        [-98, 14, 128, 1],
        [-56, 27, 86, 0],
        [58, 27, 82, 0],
        [96, 13, 140, 1],
        [136, 26, 58, 0],
        [174, 14, 86, 1],
        [216, 21, 38, 0],
      ].forEach((a) => house(...a));
      /* the lamp-bearer above the gate */ g.save();
      g.translate(cx, hill(cx) + 16 * u);
      g.scale(u * 1.35, u * 1.35);
      {
        const b = PROP.goddess.make().base;
        g.drawImage(b.c, -b.ax, -b.ay, b.w, b.h);
      }
      g.restore();
      for (let i = 0; i < 30; i++) {
        const x = ((i + q()) / 30) * W,
          r = (11 + q() * 12) * u;
        clump(g, q, x, hill(x) + 13 * u, r, PAL.leaf[[0, 1, 0, 3][i % 4]], { sq: 0.8 });
      }
    });
    const wood = (seed, base, ht, n, pals) =>
      mk((g) => {
        const q = seeded(seed);
        g.fillStyle = lin(g, 0, base - 6, 0, base + ht * 1.6, "#b4c777", "#8fab5c", "#7a9850");
        g.beginPath();
        g.moveTo(0, h);
        for (let x = 0; x <= W; x += 16) g.lineTo(x, base + Math.sin(x * 0.011 + seed) * 7);
        g.lineTo(W, h);
        g.closePath();
        g.fill();
        const L = [];
        for (let i = 0; i < n; i++) L.push([((i + q()) / n) * W, base + 4 + q() * ht * 0.3, ht * (0.5 + q() * 0.6)]);
        L.sort((a, b) => a[1] - b[1]);
        for (const [x, y, t] of L) {
          if (Math.abs(x - cx) < w * 0.1 && q() < 0.7) continue;
          g.fillStyle = "#8a6548";
          g.beginPath();
          g.moveTo(x - t * 0.05, y);
          g.lineTo(x - t * 0.035, y - t * 0.5);
          g.lineTo(x + t * 0.035, y - t * 0.5);
          g.lineTo(x + t * 0.05, y);
          g.closePath();
          g.fill();
          ink(g, 1, 0.5);
          const P = PAL.leaf[pals[Math.floor(q() * pals.length)]];
          clump(g, q, x - t * 0.16, y - t * 0.55, t * 0.24, P);
          clump(g, q, x + t * 0.17, y - t * 0.55, t * 0.23, P);
          clump(g, q, x, y - t * 0.76, t * 0.28, P);
        }
      });
    T0.f1 = wood(21, hz + h * 0.13, h * 0.12, Math.round(W / 46), [0, 1, 0, 3]);
    T0.f2 = wood(33, hz + h * 0.29, h * 0.2, Math.round(W / 92), [1, 0, 2]);
    T0.near = mk((g) => {
      const q = seeded(8),
        top = (x) => h * 0.93 - Math.pow(Math.abs(x / W - 0.5) * 2, 2) * h * 0.09;
      g.fillStyle = lin(g, 0, h * 0.82, 0, h, "#a3bd66", "#7f9e50", "#6b8a48");
      g.beginPath();
      g.moveTo(0, h);
      for (let x = 0; x <= W; x += 20) g.lineTo(x, top(x));
      g.lineTo(W, h);
      g.closePath();
      g.fill();
      const big = (x, sgn, k) => {
        const y = top(x) + 24,
          H = h * 0.7 * k,
          B = PAL.bark;
        g.beginPath();
        g.moveTo(x - 46 * k, y);
        g.quadraticCurveTo(x - 17 * k, y - H * 0.16, x - 18 * k + sgn * 8, y - H * 0.62);
        g.lineTo(x + 18 * k + sgn * 16, y - H * 0.62);
        g.quadraticCurveTo(x + 18 * k, y - H * 0.16, x + 52 * k, y);
        g.closePath();
        g.fillStyle = lin(g, x - 30 * k, 0, x + 34 * k, 0, B[4], B[3], B[2], B[1]);
        g.fill();
        ink(g, 2, 0.8);
        for (let i = -3; i <= 3; i++)
          clump(g, q, x + i * 21 * k, y - 4 + Math.abs(i) * 2, (15 + q() * 8) * k, PAL.leaf[i % 2 ? 0 : 1], { sq: 0.7 });
        const P = PAL.leaf[1];
        for (const [dx, dy, r] of [
          [-70, -0.62, 62],
          [70, -0.6, 64],
          [sgn * 130, -0.55, 50],
          [-30, -0.78, 74],
          [48, -0.8, 72],
          [0, -0.96, 70],
        ])
          clump(g, q, x + dx * k + sgn * 10, y + H * dy, r * k, P);
        for (let i = 0; i < 46; i++) {
          const a = q() * TAU,
            d = Math.sqrt(q()) * 120 * k;
          blossom(
            g,
            x + sgn * 14 + Math.cos(a) * d * 1.05,
            y - H * 0.76 + Math.sin(a) * d * 0.8,
            3.6 + q() * 2.4,
            i % 3 ? "#fff3ea" : "#f6c2cc"
          );
        }
      };
      if (w > 720) {
        big(pad + w * 0.02, 1, Math.min(1.25, h / 760));
        big(pad + w * 0.985, -1, Math.min(1.3, h / 720));
      }
      const blades = ["#c3d883", "#a3bd66", "#8aa856", "#dbe6a0"];
      for (let i = 0; i < W / 3; i++) {
        const x = q() * W,
          y = top(x) + q() * h * 0.06,
          l = 9 + q() * 16;
        g.strokeStyle = blades[Math.floor(q() * 4)];
        g.lineWidth = 1.6 + q() * 1.4;
        g.beginPath();
        g.moveTo(x, y + 4);
        g.quadraticCurveTo(x + 2, y - l * 0.5, x + (q() - 0.5) * 14, y - l);
        g.stroke();
      }
      for (let i = 0; i < W / 17; i++) {
        const x = q() * W;
        blossom(g, x, top(x) + q() * h * 0.05 - 6, 3 + q() * 2.6, ["#fff6ec", "#f6b9c4", "#ffd970", "#c9acdf"][i % 4], "#f3b84e");
      }
    });
    for (const [k, a] of [
      ["mid", 0.5],
      ["keep", 0.35],
      ["f1", 0.4],
      ["f2", 0.4],
      ["near", 0.4],
    ]) {
      const g = T0[k].getContext("2d");
      grain(g, a * 0.5);
    }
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
    const lay = (im, d, dx = 0) => c.drawImage(im, -pad - this.tmx * d + dx, -this.tmy * d * 0.35, W, h),
      fog = (y, H, a, sp, col) => {
        const im = mistSpr(col),
          S = Math.max(w, 700) * 1.1;
        c.globalAlpha = a;
        const o = (((t * sp) % S) + S) % S;
        for (let x = o - S; x < w; x += S) c.drawImage(im, x, y, S + 1, H);
        c.globalAlpha = 1;
      };
    c.setTransform(k, 0, 0, k, 0, 0);
    c.globalAlpha = 1;
    c.globalCompositeOperation = "source-over";
    lay(T0.sky, 5);
    const S = Math.min(w, h * 1.2) * 0.3;
    /* sun, and the healed-over tear beside it: a pearl-coloured ribbon of light */
    const sx = w * 0.2 - this.tmx * 6,
      sy = h * 0.1;
    c.globalCompositeOperation = "lighter";
    c.globalAlpha = 0.55;
    c.drawImage(Art.glow("#ffe6a8"), sx - S * 2, sy - S * 2, S * 4, S * 4);
    c.globalAlpha = 0.9;
    c.drawImage(Art.glow("#fff8e0"), sx - S * 0.6, sy - S * 0.6, S * 1.2, S * 1.2);
    c.globalCompositeOperation = "source-over";
    const rx = T0.rx - pad - this.tmx * 9,
      ry = T0.ry - this.tmy * 4,
      pu = 1 + Math.sin(t * 0.9) * 0.04,
      im = swirlSpr();
    c.save();
    c.translate(rx, ry);
    c.rotate(0.3);
    c.scale(0.2 * pu, 0.62 * pu);
    for (let i = 0; i < 2; i++) {
      c.save();
      c.rotate(t * (0.1 + i * 0.07) * (i ? -1 : 1));
      c.globalAlpha = 0.6 - i * 0.2;
      const r = S * (1 - i * 0.25);
      c.drawImage(im, -r, -r, r * 2, r * 2);
      c.restore();
    }
    c.restore();
    c.globalAlpha = 1;
    const dr = Math.sin(t * 0.05) * 40;
    lay(T0.far, 11);
    lay(T0.clouds, 9, dr);
    lay(T0.mid, 18);
    fog(hz - h * 0.03, h * 0.12, 0.5, 6, "#fff4dc");
    lay(T0.keep, 25);
    fog(hz + h * 0.03, h * 0.12, 0.42, -9, "#fff6e4");
    lay(T0.f1, 34);
    lay(T0.f2, 50);
    const n = this.Q.rays;
    if (n) {
      const ray = raySpr("#ffefb8");
      c.globalCompositeOperation = "lighter";
      for (let i = 0; i < Math.min(n + 1, 6); i++) {
        c.globalAlpha = 0.2 + 0.1 * Math.sin(t * 0.4 + i * 1.9);
        const ww = Math.max(w * 0.5, 420) * (0.7 + (i % 3) * 0.2);
        c.save();
        c.translate(w * (0.02 + i * 0.17), 0);
        c.scale(-1, 1);
        c.drawImage(ray, -ww, -h * 0.05, ww, h * 1.05);
        c.restore();
      }
      c.globalAlpha = 1;
      c.globalCompositeOperation = "source-over";
    }
    lay(T0.near, 78);
    const E = T0.em;
    if (E.length < 40 && R() < dt * 11)
      E.push({ x: -20 + R() * w, y: -10 - R() * h * 0.2, v: 20 + R() * 30, s: 5 + R() * 5, p: R() * 9, k: Math.floor(R() * 5), l: 0 });
    for (let i = E.length - 1; i >= 0; i--) {
      const e = E[i];
      e.l += dt;
      e.y += e.v * dt * (e.k === 4 ? -0.3 : 1);
      e.x += (14 + Math.sin(t * 0.9 + e.p) * 26) * dt;
      if (e.y > h + 12 || e.x > w + 20 || e.l > 26) {
        E.splice(i, 1);
        continue;
      }
      c.globalAlpha = clamp(e.l * 2, 0, 0.95);
      if (e.k === 4) {
        c.drawImage(moteSpr("#ffe08a"), e.x - 4, e.y + h * 0.8 - 4, 8, 8);
        continue;
      }
      c.save();
      c.translate(e.x, e.y);
      c.rotate(Math.sin(t * 1.3 + e.p) * 1.2 + e.p);
      c.scale(1, 0.55 + 0.45 * Math.abs(Math.sin(t * 1.7 + e.p)));
      c.drawImage(leafSpr([2, 3, 2, 0][e.k]), -e.s, -e.s, e.s * 2, e.s * 2);
      c.restore();
    }
    c.globalAlpha = 0.8;
    c.drawImage(washSpr(1), 0, 0, w, h);
    c.globalAlpha = 1;
  },
});

/* ============================ 12. INTERFACE ================================ */

/* A colour darkened enough to read as ink on parchment. */
const inkOf = (hex) => mixHex(hex, INK, 0.5);
const CSS = `
.gl{--gold:#e2b45c;--gold2:#a97f3f;--ink:#fff4dc;--mut:#e3d1ae;--pan:rgba(66,45,32,.88);--pan2:rgba(92,64,46,.62);--ln:rgba(232,190,112,.45);--bad:#ff9c86;--good:#c4e88a;--st:env(safe-area-inset-top,0px);--sb:env(safe-area-inset-bottom,0px);--sl:env(safe-area-inset-left,0px);--sr:env(safe-area-inset-right,0px);
 position:fixed;inset:0;overflow:hidden;background:#e9dcc0;color:var(--ink);text-align:left;letter-spacing:normal;font:500 15px/1.35 "Alegreya Sans","Gill Sans","Trebuchet MS",sans-serif;font-variant-numeric:lining-nums;touch-action:none;-webkit-user-select:none;user-select:none;-webkit-touch-callout:none;-webkit-tap-highlight-color:transparent;overscroll-behavior:none;color-scheme:dark}
.gl *{box-sizing:border-box;min-width:0}
.gl canvas.g-cv{position:absolute;inset:0;width:100%;height:100%;display:block;touch-action:none;outline:none}
:where(.gl) button{font:inherit;color:inherit;background:none;border:0;padding:0;border-radius:0;letter-spacing:inherit;cursor:pointer;touch-action:manipulation;-webkit-user-select:none;user-select:none}
.gl button:focus-visible,.gl input:focus-visible,.gl textarea:focus-visible{outline:2px solid #ffe0a0;outline-offset:2px}
:where(.gl) :is(h1,h2,h3){margin:0;font-family:"Almendra","Palatino Linotype",Palatino,Georgia,serif;font-weight:700;line-height:1.08}
:where(.gl) p{margin:0}
.g-scroll{overflow-y:auto;-webkit-overflow-scrolling:touch;touch-action:pan-y;overscroll-behavior:contain;scrollbar-width:thin;scrollbar-color:var(--gold2) transparent}
.g-pan{background:var(--pan);border:1px solid var(--ln);box-shadow:inset 0 0 0 3px rgba(74,50,35,.85),inset 0 0 0 4px rgba(214,168,92,.13),0 18px 50px rgba(0,0,0,.55);border-radius:6px}
.g-btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:40px;padding:7px 16px!important;border-radius:5px;border:1px solid var(--gold2)!important;background:linear-gradient(#8a6242,#5d3e2a)!important;color:#fff3d8!important;font-weight:700!important;text-shadow:0 1px 2px #3a2417;box-shadow:inset 0 1px 0 rgba(255,230,170,.2),0 2px 8px rgba(0,0,0,.4)}
.g-btn:hover{background:linear-gradient(#9c7350,#6d4a33)!important}.g-btn:active{transform:translateY(1px)}
.g-btn[disabled]{opacity:.45;cursor:default;filter:none}
.g-btn.pri{background:linear-gradient(#ffe39a,#e0a544)!important;color:#40260f!important;border-color:#b98334!important;text-shadow:0 1px 0 rgba(255,240,200,.5)}
.g-btn.pri:hover{background:linear-gradient(#ffedb4,#ecb555)!important}
.g-btn.sm{min-height:34px;padding:4px 11px!important;font-size:14px}
.g-btn.bad{background:linear-gradient(#c0604c,#8f3b34)!important;border-color:#7a2f2a!important;color:#fff0e6!important}
.g-pill b{display:none}.g-dotm{width:12px;height:12px;border-radius:50%;background:#4fe3f5;border:2px solid #ffd766;flex:none}.g-dotm.me{background:#fff}
.g-map button.g-mm8{padding:0;border:0;background:none;width:36px;height:36px;display:grid;place-items:center;overflow:visible;z-index:2}.g-mm8 i{width:13px;height:13px;border-radius:50%;background:#4fe3f5;border:2px solid #ffd766;box-shadow:0 0 10px #4fe3f5}.g-mm8.on i{transform:scale(1.35)}.g-mm8 span{position:absolute;top:28px;left:50%;transform:translateX(-50%);font-size:12px;font-weight:700;color:#c9f8ff;text-shadow:0 1px 3px #3a2417,0 0 4px #3a2417;white-space:nowrap;pointer-events:none}
/* title */
.g-have{justify-self:center;align-self:center;padding:6px 12px;color:#ffe0ae;font-weight:700;text-decoration:underline;text-underline-offset:3px;text-shadow:0 1px 6px #3a2417}
.g-title{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:space-between;padding:calc(18px + var(--st)) calc(16px + var(--sr)) calc(18px + var(--sb)) calc(16px + var(--sl));pointer-events:none}
.g-title>*{pointer-events:auto}
.g-logo{text-align:center;pointer-events:none;margin-top:clamp(30px,6vh,70px)}
.g-logo h1{font-size:clamp(56px,11.4vw,132px);font-weight:700;color:#fffaf0;-webkit-text-stroke:.055em #6b3f26;paint-order:stroke fill;text-shadow:0 .035em 0 #d9a047,0 .055em 0 #6b3f26,0 .09em .22em rgba(74,44,28,.55);line-height:.95}
.g-logo p{display:inline-block;font:italic 700 clamp(15px,1.9vw,20px)/1.3 "Alegreya Sans","Gill Sans",sans-serif;color:#5a3a24;background:rgba(255,248,228,.82);border:1px solid rgba(190,140,70,.6);border-radius:15px;padding:2px 16px;margin-top:12px}
.g-corner{position:absolute;top:calc(12px + var(--st));right:calc(12px + var(--sr));display:flex;gap:8px;align-items:center}
.g-pick{width:min(820px,100%);display:flex;flex-direction:column;gap:10px}
.g-pick h2{justify-self:center;align-self:center;font-size:20px;text-align:center;color:#6b3a20;background:rgba(255,248,228,.9);border:1px solid #c8994e;border-radius:16px;padding:4px 20px 5px}
.g-cards{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}
.g-card{position:relative;display:flex!important;flex-direction:column;align-items:center;padding:0 4px 9px!important;border-radius:7px;border:2px solid #c8994e!important;background:linear-gradient(rgba(255,250,234,.9),rgba(243,226,190,.94))!important;color:#4a3020!important;overflow:hidden;transition:transform .18s,border-color .18s,box-shadow .18s}
.g-card canvas{width:100%;height:clamp(104px,21vh,190px);display:block}
.g-card b{font:700 clamp(17px,2.3vw,24px)/1.05 "Almendra",Palatino,Georgia,serif}
.g-card small{font-size:13px;color:#73593e}
.g-card.on{border-color:#fff3c4!important;box-shadow:0 0 0 2px #b98334,0 6px 26px var(--cc);background:linear-gradient(#fffdf4,#fbe8bd)!important;transform:translateY(-4px)}
.g-det{padding:13px 16px 14px;display:grid;grid-template-columns:minmax(0,1fr) auto;gap:10px 18px;align-items:center}
.g-det p{color:#4a3322;font-size:16px}
.g-abs{display:flex;gap:6px;margin-top:9px;flex-wrap:wrap}
.g-abs img{width:36px;height:36px;border-radius:5px;border:1px solid var(--gold2)}
.g-go{display:flex;flex-direction:column;gap:8px;width:226px}
.g-go .g-btn{min-height:52px;font-size:19px}
.g-in{width:100%;height:40px;border-radius:5px;border:1px solid var(--gold2);background:rgba(56,36,26,.75);color:var(--ink);font:500 16px "Alegreya Sans","Gill Sans",sans-serif;padding:0 11px;-webkit-user-select:text;user-select:text}
.g-in::placeholder{color:#857a69}
/* pills, icon buttons */
.g-pill{display:inline-flex!important;align-items:center;gap:7px;height:28px;padding:0 11px!important;border-radius:14px;background:rgba(64,43,30,.74)!important;border:1px solid var(--ln)!important;font-size:13px!important;white-space:nowrap}
.g-pill i{width:8px;height:8px;border-radius:50%;background:#8a8a8a;flex:none}
.g-pill.synced i{background:#6fe08a;box-shadow:0 0 8px #6fe08a}.g-pill.syncing i{background:#7fc4ff;animation:gpulse .8s infinite alternate}.g-pill.offline i{background:#ffb04a}
@keyframes gpulse{to{opacity:.25}}
.g-ico{position:relative;width:40px;height:40px;border-radius:7px;display:grid!important;place-items:center;background:rgba(66,45,32,.8)!important;border:1px solid var(--ln)!important}
.g-ico svg{width:22px;height:22px;stroke:#f0d8a4;fill:none;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
.g-ico kbd{position:absolute;right:3px;bottom:1px;font:700 11px "Alegreya Sans",sans-serif;color:#c4b187}
.g-ico em{position:absolute;top:-5px;right:-5px;min-width:18px;height:18px;border-radius:9px;background:#e0503a;color:#fff;font:700 12px/18px "Alegreya Sans",sans-serif;text-align:center;padding:0 4px}
/* unit frame */
.g-hud{position:absolute;inset:0;pointer-events:none}
.g-hud>*{position:absolute}
.g-unit{left:calc(12px + var(--sl));top:calc(12px + var(--st));display:grid;grid-template-columns:64px 214px;gap:9px;align-items:start;pointer-events:auto}
.g-face{position:relative;width:64px;height:64px;border-radius:50%;border:2px solid var(--gold);background:radial-gradient(#fff2cf,#d9b982);box-shadow:0 0 0 3px rgba(74,50,35,.85),0 4px 14px rgba(0,0,0,.6)}
.g-face canvas{width:100%;height:100%;border-radius:50%;display:block}
.g-face span{position:absolute;left:50%;bottom:-9px;transform:translateX(-50%);min-width:28px;padding:0 6px;height:20px;border-radius:10px;background:#5a3d29;border:1px solid var(--gold);font:700 13px/18px "Alegreya Sans",sans-serif;text-align:center;color:#ffe2a0}
.g-name{display:flex;justify-content:space-between;gap:8px;font-weight:700;font-size:15px;text-shadow:0 1px 3px #3a2417,0 0 5px #3a2417;line-height:1.1;margin-bottom:3px}
.g-name span{color:#ffd98a;white-space:nowrap}
.g-bar{position:relative;height:16px;border-radius:3px;background:rgba(56,36,26,.82);border:1px solid rgba(214,168,92,.35);overflow:hidden;margin-bottom:3px}
.g-bar i{position:absolute;inset:0;transform-origin:left;background:linear-gradient(#f58a74,#d2473f 60%,#b23434)}
.g-bar i.lag{background:#ffd27a;opacity:.55}.g-bar i.shield{background:linear-gradient(#ffe9b0,#d9a548);opacity:.7}
.g-bar b{position:absolute;inset:0;font:700 12.5px/14px "Alegreya Sans",sans-serif;text-align:center;text-shadow:0 1px 2px #3a2417,0 0 3px #3a2417}
.g-bar.res{height:12px}.g-bar.res b{font-size:11.5px;line-height:10px}
.g-bar.thin{height:5px;border-width:0;margin-bottom:2px}
.g-buffs{display:flex;gap:4px;margin-top:4px;flex-wrap:wrap}
.g-buff{position:relative;width:27px;height:27px;border-radius:4px;border:1px solid var(--gold);overflow:hidden}
.g-buff img{width:100%;height:100%;display:block}.g-buff b{position:absolute;inset:auto 0 0 0;background:rgba(0,0,0,.65);font:700 11px/12px "Alegreya Sans",sans-serif;text-align:center}
/* right column */
.g-right{right:calc(12px + var(--sr));top:calc(12px + var(--st));display:flex;flex-direction:column;align-items:flex-end;gap:7px;pointer-events:auto}
.g-mmw{position:relative;display:block}
.g-mm{width:148px;height:148px;border-radius:50%;border:2px solid var(--gold)!important;box-shadow:0 0 0 3px rgba(74,50,35,.85),0 6px 20px rgba(0,0,0,.6);background:#6b513a;display:block;cursor:pointer}
.g-row{display:flex;gap:7px;align-items:center}
.g-zone{font-weight:700;text-shadow:0 1px 3px #3a2417,0 0 6px #3a2417;text-align:right;font-size:15px}
.g-zone small{color:var(--mut);font-weight:500;font-size:13px;margin-left:5px}
.g-track{width:236px;padding:9px 11px;border-radius:5px;background:linear-gradient(90deg,rgba(64,43,30,.32),rgba(64,43,30,.74));text-shadow:0 1px 2px #3a2417}
.g-track h3{font-size:19px;color:#ffdf9a}
.g-track p{font-size:14px;color:#dccfb8;display:flex;justify-content:space-between;gap:8px}
.g-track p b{color:#fff;white-space:nowrap}
.g-track div+div{margin-top:7px;padding-top:6px;border-top:1px solid rgba(214,168,92,.18)}
.g-rift{width:236px;padding:10px 12px}.g-rift h3{font-size:21px;color:#eeb6ff}
.g-rift .t{font:700 27px/1.1 "Alegreya Sans",sans-serif;font-variant-numeric:lining-nums tabular-nums}
/* centre */
.g-top{left:50%;top:calc(12px + var(--st));transform:translateX(-50%);width:min(420px,40vw);text-align:center}
.g-tgt{width:min(250px,100%);margin:0 auto;padding:6px 11px 7px;border-radius:5px;background:rgba(64,43,30,.72);border:1px solid var(--ln)}
.g-boss h3{font-size:24px;color:#fff0d4;text-shadow:0 2px 6px #3a2417,0 0 10px #3a2417;margin-bottom:3px}
.g-boss .g-bar{height:20px;border-color:#d98a5a}.g-boss .g-bar b{line-height:18px;font-size:14px}
.g-ban{left:50%;top:21%;transform:translateX(-50%);text-align:center;width:min(720px,92vw);animation:gban 3.5s both}
.g-ban h2{font-size:clamp(34px,5.8vw,60px);color:#fffaf0;-webkit-text-stroke:.07em #6b3f26;paint-order:stroke fill;text-shadow:0 .04em 0 #d9a047,0 .1em .3em rgba(74,44,28,.6)}
.g-ban p{font-size:18px;text-shadow:0 1px 5px #3a2417,0 0 9px #3a2417;color:#f5e3c4;margin-top:4px}
.g-ban.boss h2{color:#ffe2d0;-webkit-text-stroke-color:#8f2f2a}.g-ban.level h2{color:#ffe27a}
@keyframes gban{0%{opacity:0;letter-spacing:.12em}14%{opacity:1;letter-spacing:0}80%{opacity:1}100%{opacity:0}}
.g-toasts{left:50%;bottom:calc(172px + var(--sb));transform:translateX(-50%);display:flex;flex-direction:column;gap:5px;align-items:center;width:min(440px,92vw)}
.g-toast{padding:5px 14px;border-radius:15px;background:rgba(64,43,30,.84);border:1px solid var(--ln);font-size:15px;font-weight:700;animation:gin .22s both;display:flex;gap:8px;align-items:center;max-width:100%}
.g-toast img{width:22px;height:22px}.g-toast.warn{color:#ffb9a6;border-color:rgba(255,120,90,.45)}.g-toast.cloud{color:#a8dcff;border-color:rgba(120,190,255,.5)}.g-toast.quest{color:#ffe08a}
@keyframes gin{from{opacity:0;transform:translateY(9px)}}
.g-act{left:50%;bottom:calc(112px + var(--sb));transform:translateX(-50%);pointer-events:auto}
.g-act .g-btn{white-space:nowrap}.g-act kbd,.g-key{display:inline-grid;place-items:center;min-width:22px;height:22px;border-radius:4px;border:1px solid var(--gold);background:#5a3d29;color:#ffe2a0;font:700 13px "Alegreya Sans",sans-serif;padding:0 5px}
.g-castb{left:50%;bottom:calc(120px + var(--sb));transform:translateX(-50%);width:220px;height:22px;border-radius:4px;background:rgba(56,36,26,.85);border:1px solid var(--gold);overflow:hidden;text-align:center;font:700 13px/20px "Alegreya Sans",sans-serif}
.g-castb i{position:absolute;inset:0;background:linear-gradient(#e7bd68,#a8742c);transform-origin:left;animation:gcast linear both}.g-castb span{position:relative;text-shadow:0 1px 2px #3a2417}
@keyframes gcast{from{transform:scaleX(0)}to{transform:scaleX(1)}}
/* action bar */
.g-actions{left:50%;bottom:calc(14px + var(--sb));transform:translateX(-50%);display:flex;align-items:flex-end;gap:12px;pointer-events:auto;padding:9px 12px;border-radius:8px}
.g-slots{display:flex;gap:6px}
.g-slot{position:relative;width:54px;height:54px;border-radius:6px;overflow:hidden;border:1px solid var(--gold2)!important;background:#4a3224!important;display:block!important}
.g-slot img{width:100%;height:100%;display:block;pointer-events:none}
.g-slot .cd{position:absolute;inset:0;background:conic-gradient(rgba(44,28,22,.8) var(--a,0deg),transparent 0)}
.g-slot .n{position:absolute;inset:0;display:grid;place-items:center;font:800 20px "Alegreya Sans",sans-serif;text-shadow:0 1px 3px #3a2417,0 0 6px #3a2417}
.g-slot kbd{position:absolute;left:3px;top:1px;font:700 13px "Alegreya Sans",sans-serif;color:#ffe9b8;text-shadow:0 1px 2px #3a2417,0 0 3px #3a2417}
.g-slot u{position:absolute;right:3px;bottom:0;font:800 14px "Alegreya Sans",sans-serif;text-decoration:none;text-shadow:0 1px 2px #3a2417,0 0 3px #3a2417}
.g-slot.off img{filter:none;opacity:.24}.g-slot.oom::after{content:"";position:absolute;inset:0;background:rgba(40,60,150,.45)}
.g-slot.ult{border-color:#ffd98a!important;box-shadow:0 0 12px rgba(255,200,100,.28)}
.g-slot.sm{width:46px;height:46px}
.g-stam{position:absolute;left:12px;right:12px;top:-7px;height:5px;border-radius:3px;background:rgba(56,36,26,.8);overflow:hidden}.g-stam i{position:absolute;inset:0;background:#7fe0a0;transform-origin:left}
/* touch */
.g-stick{left:calc(26px + var(--sl));bottom:calc(30px + var(--sb));width:124px;height:124px;border-radius:50%;border:2px solid rgba(255,250,235,.62);background:radial-gradient(rgba(74,50,35,.2),rgba(74,50,35,.32));margin:0}
.g-stick.on{border-color:rgba(255,223,154,.6);bottom:auto;transform:translate(-50%,-50%)}
.g-stick i{position:absolute;left:50%;top:50%;width:56px;height:56px;margin:-28px 0 0 -28px;border-radius:50%;background:radial-gradient(circle at 38% 32%,rgba(255,236,200,.72),rgba(200,160,100,.4));border:1px solid rgba(255,236,200,.65)}
.g-arc{right:calc(68px + var(--sr));bottom:calc(76px + var(--sb));width:0;height:0}
.g-tb{position:absolute!important;border-radius:50%;overflow:hidden;border:2px solid rgba(214,168,92,.7)!important;background:rgba(62,42,30,.6)!important;opacity:.88;touch-action:none!important;transform:translate(-50%,-50%);display:block!important}
.g-tb:active{border-color:#fff0c4!important;opacity:1}.g-tb img{width:100%;height:100%;display:block;pointer-events:none}.g-tb .cd{position:absolute;inset:0;border-radius:50%;background:conic-gradient(rgba(44,28,22,.82) var(--a,0deg),transparent 0)}
.g-tb .n{position:absolute;inset:0;display:grid;place-items:center;font:800 19px "Alegreya Sans",sans-serif;text-shadow:0 1px 3px #3a2417,0 0 6px #3a2417}.g-tb u{position:absolute;left:0;right:0;bottom:2px;text-align:center;font:800 13px "Alegreya Sans",sans-serif;text-decoration:none;text-shadow:0 1px 2px #3a2417,0 0 4px #3a2417}.g-tb.off img{opacity:.22}.g-tb.oom::after{content:"";position:absolute;inset:0;background:rgba(40,60,150,.45)}
.g-tb.main{box-shadow:0 0 22px rgba(255,180,90,.3)}
/* chat */
.g-chat{left:calc(12px + var(--sl));bottom:calc(14px + var(--sb));width:min(360px,30vw);pointer-events:auto}
.g-chat .log{height:150px;padding:4px 9px;border-radius:5px;background:linear-gradient(90deg,rgba(52,34,24,.6),rgba(52,34,24,.16));font-size:14px;line-height:1.36;text-shadow:0 1px 2px #3a2417;-webkit-mask-image:linear-gradient(transparent,#000 22%);mask-image:linear-gradient(transparent,#000 22%)}
.g-chat .log{display:flex;flex-direction:column}.g-chat .log div{overflow-wrap:anywhere}.g-chat .log div:first-child{margin-top:auto}
.g-chat .hd{display:flex;gap:6px;margin-bottom:5px}
.g-chat .hd button{font-size:13px;color:var(--mut);padding:3px 9px;border-radius:4px;background:rgba(64,43,30,.6);border:1px solid rgba(214,168,92,.16)}
.g-chat .in{display:flex;gap:6px;margin-top:5px}.g-chat .in .g-in{height:34px}
/* modal */
.g-mod{position:absolute;inset:0;display:grid;grid-template-rows:minmax(0,1fr);place-items:center;padding:calc(8px + var(--st)) calc(12px + var(--sr)) calc(8px + var(--sb)) calc(12px + var(--sl));background:rgba(66,44,36,.5);z-index:20}
.g-win{width:min(var(--w,860px),100%);max-height:calc(100vh - var(--st) - var(--sb) - 16px);max-height:calc(100dvh - var(--st) - var(--sb) - 16px);touch-action:pan-y;display:flex;flex-direction:column;overflow:hidden;animation:gwin .16s both}
@keyframes gwin{from{opacity:0;transform:scale(.975)}}
.g-win>header{flex:none;display:flex;align-items:center;gap:12px;padding:11px 12px 9px 18px;border-bottom:1px solid var(--ln)}
.g-win>header h2{font-size:30px;color:#ffe6bd;flex:1}
.g-win>header .x{width:40px;height:40px;border-radius:6px;font-size:22px;color:#e8d3a2;border:1px solid var(--ln)}
.g-body{flex:1 1 auto;min-height:0;height:100%;padding:14px 18px calc(24px + var(--sb));overflow-x:hidden}
.g-cols{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}
.g-h{font-size:21px!important;color:#ffd98a;margin-bottom:7px!important}
.g-mut{color:var(--mut);font-size:14.5px}
.g-wal{display:flex;flex-wrap:wrap;gap:4px 14px;font-weight:700;font-size:15px}.g-wal span{display:inline-flex;align-items:center;gap:5px}.g-wal img{width:20px;height:20px}
/* gear */
.g-it{position:relative;aspect-ratio:1;border-radius:6px;border:1px solid rgba(214,168,92,.22)!important;background:#57402e!important;display:block!important;width:100%;overflow:hidden}
.g-it img{position:absolute;inset:7%;width:86%;height:86%}
.g-it.r1{border-color:#4aa554!important;background:radial-gradient(#1f3a24,#4a3224)!important}.g-it.r2{border-color:#4a86e0!important;background:radial-gradient(#1c305c,#4a3224)!important}.g-it.r3{border-color:#a35af0!important;background:radial-gradient(#3b1f5e,#4a3224)!important}.g-it.r4{border-color:#ff9a3d!important;background:radial-gradient(#6a3510,#5a3a26)!important;box-shadow:0 0 12px rgba(255,140,50,.35)}
.g-it.on{outline:2px solid #ffe6a8;outline-offset:1px}.g-it b{position:absolute;right:4px;bottom:1px;font:800 13px "Alegreya Sans",sans-serif;text-shadow:0 1px 2px #3a2417,0 0 3px #3a2417}.g-it s{position:absolute;left:4px;top:1px;text-decoration:none;font:800 14px "Alegreya Sans",sans-serif;color:var(--good);text-shadow:0 1px 2px #3a2417}.g-it small{position:absolute;inset:auto 0 7px;text-align:center;font-size:13px;color:#7d7060}
.g-grid{display:grid;grid-template-columns:repeat(8,minmax(0,1fr));gap:6px}
.g-doll{display:grid;grid-template-columns:66px minmax(0,1fr) 66px;gap:9px;align-items:center}.g-doll>div{display:grid;gap:9px}.g-doll canvas{width:100%;height:230px;display:block}
.g-item{padding:12px 14px}.g-item h3{font:700 19px/1.15 "Alegreya Sans",sans-serif}.g-item .s{color:var(--mut);font-size:14px;margin-bottom:6px}
.g-item ul{list-style:none;margin:0;padding:0;font-size:15px}.g-item li{display:flex;justify-content:space-between;gap:10px}.g-item li.m{font-weight:700;color:#fff}.g-item li.a{color:#a9d4ff}.g-item .q{color:#ffb35c;margin-top:7px;font-size:15px}
.g-cmp{margin-top:8px;padding-top:7px;border-top:1px solid var(--ln);font-size:14.5px}.g-cmp .d{display:flex;flex-wrap:wrap;gap:1px 12px}.g-up{color:var(--good)}.g-dn{color:var(--bad)}
.g-big{display:flex;gap:14px;font-weight:800;font-size:16px;margin-bottom:2px}
.g-tip{position:fixed;z-index:60;width:290px;pointer-events:none;background:rgba(66,45,32,.975)}
.g-stats{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:1px 18px;font-size:15px}.g-stats div{display:flex;justify-content:space-between;gap:8px;border-bottom:1px solid rgba(214,168,92,.1);padding:3px 0}.g-stats b{color:#fff}
.g-attr{display:grid;grid-template-columns:minmax(0,1fr) auto auto;gap:4px 9px;align-items:center;font-size:16px}.g-attr b{font-size:19px;color:#fff;text-align:right}.g-attr small{display:block;color:var(--mut);font-size:13.5px;line-height:1.2}
.g-plus{width:34px;height:34px;border-radius:5px;border:1px solid var(--gold)!important;background:#3a2b1c!important;color:#ffe2a0!important;font-weight:800!important;font-size:19px!important}.g-plus[disabled]{opacity:.25}
/* talents */
.g-tal{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}.g-br{padding:10px 8px 13px;border-radius:7px;background:linear-gradient(var(--tint),rgba(62,42,30,.4) 72%);border:1px solid rgba(214,168,92,.17);text-align:center}.g-br h3{font-size:22px;margin-bottom:9px}
.g-node{position:relative;display:block!important;width:100%;padding:8px 7px 7px!important;border-radius:6px;border:1px solid rgba(214,168,92,.2)!important;background:rgba(52,34,24,.66)!important;margin-bottom:12px;text-align:center}.g-node::after{content:"";position:absolute;left:50%;top:100%;width:2px;height:12px;background:rgba(214,168,92,.3)}.g-node:last-child{margin-bottom:0}.g-node:last-child::after{display:none}
.g-node b{display:block;font-size:15.5px;line-height:1.15}.g-node small{color:var(--mut);font-size:13px}.g-node.can{border-color:#ffdf9a!important;box-shadow:0 0 10px rgba(255,210,120,.22)}.g-node.has{background:rgba(74,52,30,.75)!important;border-color:var(--gold)!important}.g-node.max b{color:#ffe08a}.g-node.lock{opacity:.5}.g-node.on{outline:2px solid #ffe6a8}
.g-nd{position:sticky;bottom:-18px;margin:14px -18px -18px;padding:11px 18px 13px;background:#f3e6c8;border-top:1px solid var(--ln);display:flex;gap:14px;align-items:center}.g-nd>div{flex:1}
/* lists */
.g-list{display:grid;gap:8px}.g-li{display:flex;gap:11px;align-items:center;padding:9px 11px;border-radius:6px;background:rgba(120,86,56,.5);border:1px solid rgba(214,168,92,.14)}.g-li>div{flex:1}.g-li h4{margin:0;font-size:17px;line-height:1.15}.g-li .g-it{width:48px;flex:none}
.g-prog{height:7px;border-radius:4px;background:rgba(56,36,26,.8);overflow:hidden;margin-top:5px}.g-prog i{display:block;height:100%;background:linear-gradient(90deg,#d9973f,#ffe08a)}
.g-lb{width:100%;border-collapse:collapse;font-size:15px}.g-lb td{padding:4px 5px;border-bottom:1px solid rgba(214,168,92,.12)}.g-lb td:last-child{text-align:right;font-variant-numeric:lining-nums tabular-nums}.g-lb tr.me td{color:#ffe08a;font-weight:700}
.g-tier{display:flex;align-items:center;justify-content:center;gap:14px;margin:4px 0 10px}.g-tier b{font:700 44px/1 "Cinzel","Almendra",Palatino,serif;color:#f0c4ff;min-width:106px;text-align:center}
/* settings */
.g-tabs{display:flex;gap:6px;overflow-x:auto;padding:10px 18px 0;scrollbar-width:none;touch-action:pan-x;flex:none}.g-tabs::-webkit-scrollbar{display:none}.g-tabs button{flex:none;padding:8px 14px;border-radius:5px 5px 0 0;border:1px solid transparent;border-bottom:0;color:var(--mut);font-weight:700}.g-tabs button.on{color:#ffe6b8;background:rgba(214,168,92,.13);border-color:var(--ln)}
.g-set{display:grid;gap:15px}.g-set label,.g-set .l{display:block;font-weight:700;margin-bottom:5px}.g-set .l small{font-weight:500;color:var(--mut);font-size:14px;margin-left:6px}
.g-seg{display:grid;grid-auto-flow:column;grid-auto-columns:minmax(0,1fr);border:1px solid var(--gold2);border-radius:6px;overflow:hidden}.g-seg button{min-height:42px;padding:3px 5px;font-weight:700;border-left:1px solid rgba(214,168,92,.2);line-height:1.1}.g-seg button:first-child{border-left:0}.g-seg button.on{background:linear-gradient(#d9ab58,#9c6a28);color:#1f1209}.g-seg small{display:block;font-weight:500;font-size:12.5px;opacity:.82}
.g-rng{display:flex;gap:12px;align-items:center}.g-rng input{flex:1;height:30px;accent-color:#d9b56d;touch-action:pan-y}.g-rng output{width:52px;text-align:right;font-weight:700;font-variant-numeric:lining-nums tabular-nums}
.g-tog{display:flex!important;width:100%;justify-content:space-between;align-items:center;gap:14px;text-align:left;padding:4px 0!important}.g-tog span small{display:block;color:var(--mut);font-size:14px;font-weight:500}.g-tog span{font-weight:700}.g-tog i{flex:none;width:52px;height:30px;border-radius:15px;background:#cdb891;border:1px solid var(--gold2);position:relative}.g-tog i::after{content:"";position:absolute;left:3px;top:3px;width:22px;height:22px;border-radius:50%;background:#8d7f69;transition:left .15s}.g-tog.on i{background:#6a4c20}.g-tog.on i::after{left:25px;background:#ffe2a0}
.g-note{padding:10px 13px;border-radius:6px;background:rgba(150,112,70,.42);border:1px solid rgba(214,168,92,.16);font-size:15px;color:#ddd0ba}.g-note.ok{border-color:rgba(110,220,140,.5)}.g-note.no{border-color:rgba(255,130,100,.5)}
.g-code{margin:0;padding:10px 12px;border-radius:6px;background:#fffaf0;border:1px solid var(--ln);font:12.5px/1.45 ui-monospace,Menlo,monospace;color:#3f4a2c;white-space:pre;overflow:auto;max-height:168px;-webkit-user-select:text;user-select:text;touch-action:pan-x pan-y}
.g-btns{display:flex;flex-wrap:wrap;gap:8px}
/* map */
.g-map{position:relative;width:100%;aspect-ratio:1;max-height:calc(100vh - 256px);max-width:calc(100vh - 256px);margin:0 auto;border-radius:6px;overflow:hidden;background:#d9c79c}.g-map canvas{position:absolute;inset:0;width:100%;height:100%}.g-map button{position:absolute;transform:translate(var(--tx,-50%),var(--ty,-50%));padding:4px 9px;border-radius:12px;background:rgba(64,43,30,.88);border:1px solid var(--gold);font-weight:700;font-size:14px;color:#ffe6b8;white-space:nowrap}.g-map button[disabled]{opacity:.6;border-color:#5b4f3a;color:#9b8f7a}
/* overlays */
.g-dead{position:absolute;inset:0;display:grid;place-content:center;justify-items:center;gap:14px;background:radial-gradient(rgba(120,80,110,.3),rgba(70,44,70,.82));z-index:15;animation:gin .5s both;text-align:center;padding:20px}.g-dead h2{font-size:clamp(46px,8vw,82px);color:#fff1e4;text-shadow:0 3px 0 #6b2f3a,0 0 30px rgba(120,50,70,.8)}
.g-load{position:absolute;inset:0;display:grid;place-content:center;justify-items:center;gap:14px;background:#e9dcc0;z-index:30}.g-load h2{font-size:38px;color:#5a3a24}.g-load div{width:min(320px,70vw);height:8px;border-radius:4px;border:1px solid #a97f3f;background:#cdb68c;overflow:hidden}.g-load i{display:block;height:100%;background:linear-gradient(90deg,#d9973f,#ffe08a);transition:width .12s}
.g-fps{right:calc(12px + var(--sr));bottom:calc(12px + var(--sb));font:700 13px/1.25 ui-monospace,Menlo,monospace;color:#b8f0a8;text-shadow:0 1px 2px #3a2417,0 0 3px #3a2417;text-align:right;white-space:pre}
.g-tut{left:50%;top:27%;transform:translateX(-50%);padding:14px 18px;width:min(430px,90vw);pointer-events:auto;text-align:center}.g-tut .r{display:grid;grid-template-columns:auto 1fr;gap:6px 12px;text-align:left;margin:9px 0 12px;align-items:center}
.touch .g-chat{bottom:auto;top:calc(176px + var(--st));width:min(250px,calc(100vw - 232px))}.touch .g-chat .log{height:84px;font-size:13px;background:none;pointer-events:none;overflow:hidden}
.touch .g-toasts{bottom:calc(300px + var(--sb))}.touch .g-act{bottom:calc(246px + var(--sb))}.touch .g-castb{bottom:calc(250px + var(--sb))}.touch .g-fps{right:auto;left:calc(12px + var(--sl));bottom:calc(6px + var(--sb))}
@media(max-width:760px){.g-cols{grid-template-columns:minmax(0,1fr)}.g-unit{grid-template-columns:50px minmax(0,158px);gap:7px}.g-face{width:50px;height:50px}.g-bar{height:14px}.g-bar b{font-size:11.5px;line-height:12px}.g-bar.res{height:11px}.g-mm{width:98px;height:98px}.g-track,.g-rift{width:min(200px,48vw);padding:6px 8px}.g-track h3{font-size:16px}.g-track p{font-size:13px}.g-top{left:calc(12px + var(--sl));top:calc(112px + var(--st));transform:none;width:min(208px,49vw);text-align:left}.g-tgt{margin:0}.g-boss h3{font-size:18px}.g-li.pot{flex-wrap:wrap}.g-li.pot>.g-btns{flex:1 0 100%!important;justify-content:flex-start!important}.g-ban{top:27%}.g-grid{grid-template-columns:repeat(6,minmax(0,1fr))}.g-det{grid-template-columns:minmax(0,1fr);padding:11px 13px 12px}.g-go{width:100%}.g-body{padding:12px 13px 14px}.g-nd{margin:12px -13px -14px;padding:10px 13px;bottom:-14px}.g-win>header{padding:8px 9px 7px 14px}.g-win>header h2{font-size:25px}.g-tal{gap:6px}.g-br{padding:8px 4px 10px}.g-br h3{font-size:17px}.g-node{padding:7px 3px 6px!important}.g-node b{font-size:13.5px}.g-zone small{display:block;margin:0}.g-hud .g-pill span{display:none}.g-hud .g-on{width:40px;height:40px;padding:0!important;flex-direction:column;justify-content:center;gap:4px;border-radius:8px}.g-hud .g-on b{display:block;font-size:12px;line-height:1;font-weight:700}.g-hud .g-sy{position:absolute;right:76px;top:74px;width:26px;height:26px;padding:0!important;justify-content:center;z-index:2;background:rgba(64,43,30,.94)!important;border-color:var(--gold)!important}.g-hud .g-sy::after{content:"";position:absolute;inset:-8px}.g-tabs{padding:9px 13px 0}.g-logo{margin-top:52px}.g-abs img{width:32px;height:32px}}
@media(max-height:520px){.g-logo{margin-top:0}.g-logo h1{font-size:52px}.g-logo p,.g-pick h2{display:none}.g-card canvas{height:84px}.g-pick{gap:7px}.g-det{padding:8px 13px;grid-template-columns:minmax(0,1fr) auto}.g-go{width:220px}.g-det p{font-size:14px;line-height:1.2}.g-go .g-btn{min-height:42px}.g-map{max-height:calc(100vh - 96px);max-width:calc(100vh - 96px)}.g-map button{font-size:12px;padding:3px 7px}.touch .g-chat{top:auto;bottom:calc(8px + var(--sb));left:calc(168px + var(--sl));width:230px}.touch .g-chat .log{height:62px}.touch .g-toasts{bottom:calc(92px + var(--sb))}.touch .g-act{bottom:calc(78px + var(--sb))}.g-mm{width:88px;height:88px}.g-doll canvas{height:170px}.g-ban{top:14%}.g-ban h2{font-size:38px}.g-top{top:calc(8px + var(--st))}.touch .g-stick{bottom:calc(14px + var(--sb))}.touch .g-arc{bottom:calc(58px + var(--sb))}.touch .g-track,.touch .g-rift{position:fixed;left:calc(12px + var(--sl));top:calc(100px + var(--st));width:196px;padding:6px 9px}}
@media(max-width:900px) and (min-width:761px){.g-chat{width:210px}}
@media(max-width:1430px){.gl:not(.touch) .g-chat{bottom:calc(104px + var(--sb))}}
@media(prefers-reduced-motion:reduce){.gl *{animation-duration:.01s!important;transition:none!important}.g-ban{animation:none!important}}
/* Parchment: windows, item cards and the class sheet are ivory paper with sepia ink. */
.g-win,.g-tip,.g-det,.g-tut{--ink:#3f2a1c;--mut:#71573c;--ln:rgba(150,104,50,.38);--gold:#b98334;--gold2:#b08546;--bad:#b23a30;--good:#4f7a26;color:var(--ink);text-shadow:none;background:radial-gradient(120% 90% at 20% 0,#fffaea,rgba(255,250,234,0) 60%),radial-gradient(90% 80% at 100% 100%,rgba(214,172,110,.36),rgba(214,172,110,0) 70%),#f6e9cb!important;border:2px solid #b98334!important;box-shadow:inset 0 0 0 3px #fdf6e2,inset 0 0 0 4px rgba(185,131,52,.5),0 16px 44px rgba(74,44,28,.42)!important;color-scheme:light}
.g-tip{background:#f9eed4!important}
.g-win>header{border-bottom:2px solid rgba(185,131,52,.45);background:linear-gradient(90deg,rgba(226,180,92,.3),rgba(226,180,92,0))}.g-win>header h2{color:#6b3a20}.g-win>header .x{color:#6b3a20;border-color:#c8a062;background:#fff6de}
.g-win .g-h,.g-det h3,.g-tut h3,.g-tut h2{color:#7c4420!important}.g-win .g-btn:not(.pri):not(.bad){box-shadow:inset 0 1px 0 rgba(255,235,190,.35),0 1px 4px rgba(74,44,28,.3)}
.g-win .g-in,.g-det .g-in{background:#fffaf0;color:#3f2a1c;border-color:#b08546}.g-win .g-in::placeholder,.g-det .g-in::placeholder{color:#8a7050}
.g-win .g-it{border-color:rgba(150,104,50,.45)!important;background:#ecdab2!important}.g-win .g-it.r1{border-color:#6f9a3e!important;background:radial-gradient(#e6f0c4,#c9d99a)!important}.g-win .g-it.r2{border-color:#4d86c0!important;background:radial-gradient(#e2f0fa,#aecbe4)!important}.g-win .g-it.r3{border-color:#8f62b8!important;background:radial-gradient(#f3e6fa,#cdb0e2)!important}.g-win .g-it.r4{border-color:#d9822e!important;background:radial-gradient(#fff0c8,#f2bd72)!important;box-shadow:0 0 10px rgba(236,150,60,.5)}
.g-win .g-it.on{outline-color:#8f4a1c}.g-win .g-it b{color:#fff;text-shadow:0 1px 2px #3a2417,0 0 3px #3a2417}.g-win .g-it s{color:#3f6a1c;text-shadow:0 0 2px #fff,0 0 3px #fff}.g-win .g-it small{color:#7d6242}
.g-item li.m{color:#2f1d12}.g-item li.a{color:#2f5f94}.g-item .q{color:#a04f14}.g-stats b,.g-attr b{color:#2f1d12}
.g-plus{background:#8a6242!important;color:#fff3d8!important}
.g-win .g-br{background:linear-gradient(var(--tint),rgba(255,248,226,.65) 72%);border-color:rgba(150,104,50,.35)}.g-win .g-br h3{color:#5a3420}.g-win .g-node{background:rgba(255,250,234,.82)!important;border-color:rgba(150,104,50,.4)!important}.g-win .g-node::after{background:rgba(150,104,50,.5)}.g-win .g-node.can{border-color:#d9922e!important;box-shadow:0 0 9px rgba(236,170,70,.6)}.g-win .g-node.has{background:#fbe0a2!important;border-color:#b98334!important}.g-win .g-node.max b{color:#8a4a10}.g-win .g-node.lock{opacity:.62}.g-win .g-node.on{outline-color:#8f4a1c}
.g-win .g-nd{background:#f3e3bd}.g-win .g-li{background:rgba(255,250,234,.72);border-color:rgba(150,104,50,.32)}.g-win .g-prog,.g-rift .g-prog{background:#d9c496}.g-win .g-prog i,.g-rift .g-prog i{background:linear-gradient(90deg,#d9822e,#f2bd52)}
.g-win .g-lb tr.me td{color:#a04f14}.g-win .g-tier b{color:#7a4a9a}
.g-win .g-tabs button.on{color:#6b3a20;background:rgba(226,180,92,.32)}.g-win .g-seg{background:#fffaf0}.g-win .g-seg button.on{background:linear-gradient(#ffdf94,#dfa443);color:#40260f}.g-win .g-rng input{accent-color:#c98a34}
.g-win .g-tog i{background:#d9c69c}.g-win .g-tog i::after{background:#fffaf0;box-shadow:0 1px 3px rgba(74,44,28,.5)}.g-win .g-tog.on i{background:#8fae4a}.g-win .g-tog.on i::after{background:#fffdf2}
.g-win .g-note{background:rgba(255,248,226,.8);border-color:rgba(150,104,50,.4);color:#4a3322}.g-win .g-note.ok{border-color:#7a9a3e}.g-win .g-note.no{border-color:#c0604c}
.g-win .g-pill{color:#fff4dc}.g-win .g-wal{color:#4a3020}.g-win .g-key,.g-tut .g-key,.g-win kbd,.g-tut kbd{background:#fff6de;color:#6b3a20;border-color:#b98334}
.g-map{box-shadow:inset 0 0 0 2px #b98334}.g-map button{color:#fff4dc}.g-map button[disabled]{color:#e3d1ae;border-color:#a08a66}
.g-abs img,.g-slot,.g-tb{box-shadow:0 2px 6px rgba(74,44,28,.35)}
.g-win .g-pan,.g-win .g-item{background:rgba(255,250,234,.78)!important;border:1px solid rgba(150,104,50,.42)!important;box-shadow:none!important}
.g-zone{padding:1px 11px 2px;border-radius:12px;background:rgba(66,45,32,.72);width:max-content;max-width:100%;margin-left:auto}
.g-track{background:linear-gradient(90deg,rgba(66,45,32,.6),rgba(66,45,32,.82))}
.touch .g-chat .log{background:linear-gradient(90deg,rgba(66,45,32,.5),rgba(66,45,32,.12))}
.g-win .g-rng input{accent-color:#a2641e}
/* jobs */
.g-job{display:block!important;max-width:100%;margin:0 0 4px!important;padding:1px 9px 2px!important;border-radius:9px;border:1px solid #c8994e!important;background:#f8edd0!important;color:#5a3420!important;font:700 12.5px/1.25 "Alegreya Sans",sans-serif!important;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;text-align:left}
.g-job.on{background:linear-gradient(#ffe39a,#e8b04e)!important;color:#40260f!important;box-shadow:0 0 9px rgba(255,214,120,.9)}.g-job.gm{background:#8f3b34!important;border-color:#f0b0a0!important;color:#fff0e6!important}
.g-jobs{margin-top:16px;display:grid;gap:7px}.g-jobs .g-h{margin-bottom:0!important}.g-jobs ol{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:6px}.g-jobs li{display:grid;align-content:center;justify-items:center;gap:1px;min-height:62px;padding:5px 3px;border-radius:6px;border:1px solid rgba(150,104,50,.4);background:rgba(255,250,234,.7);text-align:center;line-height:1.1}.g-jobs li b{font-size:14px}.g-jobs li small{font-size:12px;color:var(--mut)}.g-jobs li.done{background:#e6edc4}.g-jobs li.on{background:#fbe0a2;border-color:#b98334;box-shadow:0 0 0 1px #b98334}.g-jobs p{font-size:14.5px;line-height:1.3}
@media(max-width:760px){.g-top{top:calc(131px + var(--st))}.touch .g-chat{top:calc(194px + var(--st))}}
@media(max-height:520px){.g-top{top:calc(8px + var(--st))}.touch .g-chat{top:auto}.touch .g-track,.touch .g-rift{top:calc(124px + var(--st))}}
.g-ji{width:15px;height:15px;flex:none;vertical-align:-3px;margin-right:4px;fill:none;stroke:currentColor;stroke-width:2.2;stroke-linecap:round;stroke-linejoin:round}.g-jobs li .g-ji{width:20px;height:20px;margin:0}.g-jobs li b{overflow-wrap:anywhere}
.g-bar.xp{height:14px}.g-bar.xp b{font-size:11.5px;line-height:12px}
.g-share{font-size:14.5px;color:var(--mut)}.g-share b{display:inline-block;margin-right:6px;padding:1px 9px 2px;border-radius:9px;background:#e6edc4;border:1px solid #9ab060;color:#3f5a1c}
@media(max-width:760px){.g-top{top:calc(140px + var(--st))}.touch .g-chat{top:calc(203px + var(--st))}}
@media(max-height:520px){.g-top{top:calc(8px + var(--st))}.touch .g-chat{top:auto}.touch .g-track,.touch .g-rift{top:calc(133px + var(--st))}}
/* refining */
.g-mats{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;margin-bottom:12px;padding:8px 11px;border-radius:6px;background:rgba(255,250,234,.72);border:1px solid rgba(150,104,50,.32)}
.g-odds{display:grid;grid-auto-flow:column;grid-auto-columns:minmax(0,1fr);gap:6px;margin-top:8px}.g-odds div{display:grid;justify-items:center;padding:4px 3px 5px;border-radius:6px;border:1px solid rgba(150,104,50,.4);background:#fffaf0;line-height:1.15;text-align:center}.g-odds b{font-size:18px}.g-odds small{font-size:12.5px;color:var(--mut)}.g-odds .ok{background:#e6edc4}.g-odds .down{background:#fbe3bd}.g-odds .brk{background:#f6cfc4}
.g-win .g-res{font-size:16px;animation:gwin .22s both}.g-win .g-res.ok{background:#e6edc4}.g-win .g-res.no{background:#f6cfc4;color:#7a2620}
/* cards and MVPs */
.g-el{display:inline-block;padding:0 8px 1px;border-radius:9px;color:#fff!important;font:700 12px/1.45 "Alegreya Sans",sans-serif;text-shadow:0 1px 2px rgba(50,30,20,.75);vertical-align:2px;white-space:nowrap}
.g-item .k{margin-top:5px;font-size:14.5px;color:#6b3f86}
.g-cf{width:min(270px,100%);margin:0 auto;padding:11px 12px 12px;border-radius:12px;border:3px solid #b98334;background:linear-gradient(#fffaea,#f3e0b4);color:#3f2a1c;text-align:center;box-shadow:inset 0 0 0 2px #fff6d8,0 8px 26px rgba(74,44,28,.4)}
.g-cf.mvp{border-color:#8a5ab0;background:linear-gradient(#fffaf4,#ecd8f2)}.g-cf h3{font-size:21px;color:#6b3a20;margin-bottom:7px}.g-cf canvas{display:block;width:100%;aspect-ratio:320/230;border-radius:7px;border:2px solid #c8994e}.g-cf .t{display:flex;justify-content:center;gap:7px;margin:8px 0 5px}.g-cf .t b{padding:0 9px 1px;border-radius:9px;background:#6b4a32;color:#fff3d8;font-size:12.5px}.g-cf .t .m{background:#8a5ab0}.g-cf ul{list-style:none;margin:0;padding:0;font-weight:700;font-size:15.5px;line-height:1.35}
.g-cr{width:100%;text-align:left}.g-cr.on{background:#fbe0a2!important;border-color:#b98334!important}
.g-reveal{position:fixed;inset:0;z-index:70;display:grid;place-items:center;overflow:hidden;padding:calc(66px + var(--st)) calc(16px + var(--sr)) calc(16px + var(--sb)) calc(16px + var(--sl));background:radial-gradient(rgba(120,84,48,.72),rgba(44,28,34,.92));animation:gfade .25s both;cursor:pointer}
.g-reveal .in{position:relative;max-height:100%;overflow-y:auto;text-align:center;color:#fff4dc}.g-reveal .k{font:700 clamp(26px,5vw,38px)/1.1 "Almendra",Georgia,serif;margin-bottom:13px;text-shadow:0 2px 8px #3a2417}.g-reveal .h{margin-top:13px;font-size:15.5px;max-width:300px}
.g-reveal .g-cf{animation:gcard .75s cubic-bezier(.2,1.2,.35,1) both}.g-reveal .rays{position:absolute;left:50%;top:50%;width:170vmax;height:170vmax;margin:-85vmax 0 0 -85vmax;background:repeating-conic-gradient(rgba(255,226,150,.2) 0 9deg,transparent 9deg 22.5deg);-webkit-mask-image:radial-gradient(#000,transparent 60%);mask-image:radial-gradient(#000,transparent 60%);animation:gspin 40s linear infinite;pointer-events:none}
.gl .g-rx{position:absolute;z-index:2;top:calc(12px + var(--st));right:calc(12px + var(--sr));width:48px;height:48px;border-radius:50%;border:2px solid #ffe2a0;background:#6b4a32;color:#fff6de;font:700 30px/1 "Alegreya Sans",sans-serif}
@keyframes gfade{from{opacity:0}}@keyframes gspin{to{transform:rotate(1turn)}}@keyframes gcard{0%{opacity:0;transform:perspective(900px) rotateY(180deg) scale(.4)}60%{opacity:1}100%{transform:none}}
.g-news{position:fixed;z-index:45;left:50%;top:calc(96px + var(--st));transform:translateX(-50%);max-width:min(560px,92vw);padding:6px 20px 7px;border-radius:18px;border:2px solid #d9a047;background:linear-gradient(90deg,#fff3cf,#fffdf2,#fff3cf);color:#5a3420;font-size:16px;text-align:center;box-shadow:0 5px 18px rgba(74,44,28,.4);pointer-events:none;animation:gnews 6s both}.g-news.mvp{border-color:#8a5ab0;background:linear-gradient(90deg,#f0def6,#fffaff,#f0def6)}
@keyframes gnews{0%{opacity:0;transform:translate(-20%,0)}8%{opacity:1;transform:translate(-50%,0)}92%{opacity:1;transform:translate(-50%,0)}100%{opacity:0;transform:translate(-80%,0)}}
@media(max-width:760px){.g-news{top:calc(318px + var(--st));font-size:15px;padding:5px 14px 6px}}
@media(max-height:520px){.g-news{top:calc(62px + var(--st))}.g-reveal{padding-top:calc(12px + var(--st))}.g-reveal .in{display:grid;grid-template-columns:auto auto;gap:0 22px;align-items:center}.g-reveal .g-cf{grid-row:1/3;width:230px;padding:8px}.g-reveal .g-cf canvas{height:120px;object-fit:cover}.g-reveal .k{align-self:end}.g-reveal .h{align-self:start}}
/* sideways phones: slim header so the rows get the room */
@media(max-height:520px){.g-win>header{padding:5px 10px 4px 16px}.g-win>header h2{font-size:24px}.g-win>header .x{width:38px;height:38px}.g-tabs{padding:5px 16px 0}.g-tabs button{padding:6px 12px}}
.g-it.brk{filter:saturate(.35)}.g-it.brk::after,.g-brk{font:800 11px/1.3 "Alegreya Sans",sans-serif;letter-spacing:.4px;color:#fff;background:#a8322a}.g-it.brk::after{content:"BROKEN";position:absolute;left:0;right:0;top:50%;transform:translateY(-50%);text-align:center}.g-brk{display:inline-block;padding:1px 8px;border-radius:8px;margin:4px 0;font-size:13px}.g-win .g-it.brk{background:#e6bcb0!important;border-color:#a8322a!important}
/* quests you can tap, auto-attack, GM */
.g-track .g-qh{display:flex;justify-content:space-between;width:100%;font-size:13px;font-weight:700;color:#e3d1ae;padding:0 0 3px}.g-track .g-qh i{font-style:normal;color:#ffdf9a}.g-track .g-q{display:block;width:100%;text-align:left;padding:5px 6px 6px;margin:3px -6px 0;width:calc(100% + 12px);border-radius:6px;border:1px solid transparent}.g-track .g-q:hover,.g-track .g-q:focus-visible{background:rgba(255,226,150,.14)}.g-track .g-q.on{background:rgba(255,214,102,.24);border-color:#ffd766}.g-track .g-q.on p span{color:#ffe7a8}
.g-rate{color:#ffe08a!important;font-size:14px}
.g-auto{display:grid!important;place-items:center;font:800 13px "Alegreya Sans",sans-serif!important;color:#e3d1ae!important}.g-slot.g-auto span{margin-top:12px}.g-auto.on{background:radial-gradient(#ffe39a,#d9922e)!important;color:#40260f!important;border-color:#fff0c4!important;box-shadow:0 0 12px rgba(255,214,120,.8);opacity:1}
.g-news.gm{border-color:#a8322a;background:linear-gradient(90deg,#ffe0d2,#fffaf2,#ffe0d2)}
.g-gm{display:grid;gap:18px}.g-gm section{padding-top:12px;border-top:1px solid var(--ln)}.g-gmt{display:flex;flex-wrap:wrap;gap:9px;align-items:center}.g-gmt .g-mut{flex:1}.g-live{padding:3px 11px 4px;border-radius:12px;background:#a8322a;color:#fff6ec;font-size:14px;letter-spacing:.4px}
.g-gmr{display:flex;flex-wrap:wrap;gap:8px;align-items:flex-end}.g-num{display:block;flex:1 1 96px;min-width:0;margin:0!important}.g-num span{display:block;font-size:13.5px;margin-bottom:2px;font-weight:700}.g-num .g-in{width:100%}.g-gmr .g-btn{min-height:40px}
.g-cat{max-height:210px;border:1px solid var(--ln);border-radius:7px;background:#fffaf0}.g-cat button{display:block;width:100%;text-align:left;padding:7px 11px;border-bottom:1px solid rgba(150,104,50,.18);touch-action:pan-y}.g-cat button.on{background:#fbe0a2}.g-cat small{display:block;color:var(--mut);font-size:13px}
@media(max-height:520px){.touch .g-rate{display:none}}
.g-job.farm{background:linear-gradient(#ffe39a,#e8b04e)!important;color:#40260f!important;border-color:#fff0c4!important;box-shadow:0 0 10px rgba(255,214,120,.95)}
/* transfer and salvage */
.g-it .lk{position:absolute;right:2px;top:2px;width:17px;height:17px;display:grid;place-items:center;border-radius:50%;background:#5a3420;color:#ffe2a0}.g-it .lk svg{width:12px;height:12px;fill:none;stroke:currentColor;stroke-width:2.6}
.g-pk{grid-template-columns:repeat(auto-fill,minmax(62px,1fr));gap:8px 6px}.g-pk>div{min-width:0;text-align:center}.g-pk>div>small{display:block;font-size:12px;line-height:1.15;font-weight:700;color:var(--mut);margin-top:2px;overflow-wrap:anywhere}.g-pk .off .g-it{opacity:.38;filter:grayscale(.6)}.g-pk .go>small{color:#a8322a}
.g-trs{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}.g-tr{padding:10px 12px}.g-tr h4{margin:0;font-size:16.5px;line-height:1.15}.g-tr .big{font-size:20px;margin:3px 0}
.g-ask{position:fixed;inset:0;z-index:30;display:grid;place-items:center;padding:calc(12px + var(--st)) calc(14px + var(--sr)) calc(12px + var(--sb)) calc(14px + var(--sl));background:rgba(50,30,24,.6)}.g-ask .g-pan{width:min(400px,100%);max-height:100%;overflow-y:auto;padding:16px 18px;color:#3f2a1c;background:linear-gradient(#fffaea,#f3e0b4)!important;opacity:1}
`;

/* ---- small shared pieces ---- */
const PATHS = {
  gear: "M12 8.6a3.4 3.4 0 1 0 0 6.8 3.4 3.4 0 0 0 0-6.8zM19.4 13.5l1.7 1.3-1.9 3.3-2-.8a7.6 7.6 0 0 1-2.1 1.2l-.3 2.1h-3.7l-.3-2.1a7.6 7.6 0 0 1-2.1-1.2l-2 .8-1.9-3.3 1.7-1.3a7.4 7.4 0 0 1 0-2.9L4.8 9.3 6.700 6l2 .8a7.600 7.600 0 0 1 2.100-1.200l.3-2.100h3.700l.3 2.100a7.600 7.600 0 0 1 2.100 1.200l2-.8 1.900 3.300-1.700 1.300a7.400 7.400 0 0 1 0 2.900z",
  lock: "M6.500 11h11v9h-11zM8.500 11V8a3.500 3.500 0 0 1 7 0v3",
  farm: "M12 2.500v4.500M12 17v4.500M2.500 12h4.500M17 12h4.500M12 12m-6.500 0a6.500 6.500 0 1 0 13 0a6.500 6.500 0 1 0-13 0M12 12m-1.500 0a1.500 1.500 0 1 0 3 0a1.500 1.500 0 1 0-3 0",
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
const JOB_ICONS = {
  novice: "M12 21V11M12 13c-5 0-7-3-7-7 5 0 7 3 7 7zM12 11c0-4 2-7 7-7 0 5-3 7-7 7",
  sword: "M20 4l-1 4-9 9-3-3 9-9zM5 12l7 7M8 16l-4 4",
  hammer: "M5 5h11l3 3v3H5zM11 11v10",
  staff: "M7 21L14 10M16 3l1.500 3.500L21 8l-3.500 1.500L16 13l-1.500-3.500L11 8l3.500-1.500z",
  cross: "M12 3v18M6.500 8.500h11",
  dagger: "M12 3l3 6v5H9V9zM6.500 14h11M12 14v7",
  bow: "M7 3c9 3 9 15 0 18M7 3v18M4 12h17M18 9l3 3-3 3",
};
const JobIcon = ({ n }) => (
  <svg className="g-ji" viewBox="0 0 24 24" aria-hidden="true">
    <path d={JOB_ICONS[n]} />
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
/* A touch that becomes a scroll ends in pointercancel, so the slider goes back to where it was. */
const Range = ({ id, v, set, min = 0, max = 100, step = 1, unit = "%", label }) => (
  <div className="g-rng">
    <input
      id={id}
      aria-label={label}
      type="range"
      min={min}
      max={max}
      step={step}
      value={v}
      onPointerDown={(e) => {
        e.currentTarget.dataset.v = v;
      }}
      onPointerCancel={(e) => {
        const o = e.currentTarget.dataset.v;
        if (o !== undefined) set(+o);
      }}
      onChange={(e) => set(+e.target.value)}
    />
    <output>
      {v}
      {unit}
    </output>
  </div>
);
const Wallet = ({ c, mats = true }) => (
  <div className="g-wal">
    <span>
      <img src={iconUrl("gold")} alt="Zeny" />
      {fmt(c.gold)}
    </span>
    {mats &&
      (Array.isArray(mats) ? mats : ["ore", "herb", "essence"]).map((m) => (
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
        <img src={iconUrl("gold")} alt="Zeny" />
        {fmt(cost.gold)}
      </span>
    )}
    {MATS.map(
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
        s = (Math.min(w / 80, h / 84) * scale) / 2;
      g.setTransform(d, 0, 0, d, 0, 0);
      g.clearRect(0, 0, w, h);
      g.globalAlpha = 0.75;
      const r = h * 0.62;
      g.drawImage(Art.glow("#ffe2a0"), w / 2 - r, h * 0.6 - r, r * 2, r * 2);
      g.save();
      g.translate(w / 2, h * 0.9);
      g.scale(1, 0.32);
      g.rotate(t * 0.4);
      g.globalAlpha = 0.75;
      const q = Math.min(w * 0.42, h * 0.5);
      g.drawImage(Art.rune(L.glow, 1), -q, -q, q * 2, q * 2);
      g.restore();
      g.globalAlpha = 0.8;
      {
        const q2 = 19 * s;
        g.drawImage(Art.shadow(), w / 2 - q2, h * 0.89 - q2 * 0.42, q2 * 2, q2 * 0.84);
      }
      g.globalAlpha = 1;
      g.translate(w / 2 - (cls === "pyromancer" ? 5 : 0) * s, h * 0.89);
      g.scale(s, s);
      g.lineJoin = g.lineCap = "round";
      const k = pose ? (t * 0.55) % 3 : 0;
      drawHumanoid(g, {
        cls,
        look: L,
        view: 1,
        t,
        mv: 0,
        ph: 0,
        atk: k > 2.4 ? (k - 2.4) / 0.6 : -1,
        aim: -0.1,
        swing: 1,
        both: true,
        cast: 0,
      });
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
              <b style={{ color: mixHex(CLASSES[k].color, INK, 0.52) }}>{CLASSES[k].name}</b>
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
    g.translate(64, 66);
    g.scale(3.1, 3.1);
    g.translate(-1, 41);
    drawHumanoid(g, { cls, look: LOOKS[cls][0], t: 0, view: 1 });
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
          <span>{fmt(c.gold)} Zeny</span>
        </div>
        <button
          className={"g-job" + (g.farm ? " farm" : g.gm.ok ? " gm" : nextJob(c) ? " on" : "")}
          aria-label={g.farm ? "Stop auto farm" : undefined}
          onClick={() => {
            if (g.farm) {
              g.stopFarm();
              return;
            }
            if (g.gm.ok) g.setTab = "gm";
            g.modal(g.gm.ok ? "settings" : "char");
          }}
        >
          {g.farm ? (
            `Farming: ${g.farm.kills} kills. Stop`
          ) : g.gm.ok ? (
            "LIVE GM ACTIVE"
          ) : (
            <>
              <JobIcon n={c.job ? jobLine(c).icon : "novice"} />
              {jobReady(c) || jobName(c)}
            </>
          )}
        </button>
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
        <div className="g-bar xp" title="Experience">
          <i ref={s("xp")} style={{ background: "#9a6fd0" }} />
          <b>
            Base Lv {c.level}
            {c.asc ? `+${c.asc}` : ""} / Job Lv {jobLevel(c)}
          </b>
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
  c.fillStyle = "#d9c79c";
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
    c.strokeStyle = "#b9a2cc";
    c.lineCap = "round";
    for (const l of w.links) {
      c.lineWidth = l.w * 2 * k;
      c.beginPath();
      c.moveTo(...at(...l.a));
      c.lineTo(...at(...l.b));
      c.stroke();
    }
    for (const r of w.rooms) {
      c.fillStyle = r.boss ? "#f0c2d6" : "#efe4f2";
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
  for (const b of g.bots) dot(b.x, b.y, 2, "#3d78c0");
  for (const e of g.enemies)
    if (!e.dead && !e.hidden) dot(e.x, e.y, e.boss ? 5 : e.elite ? 3.4 : 2.1, e.boss ? "#a02878" : e.elite ? "#e0701c" : "#d8322c");
  for (const o of w.npcs) dot(o.x, o.y, 3, "#fff0b0");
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
    path = useSignal(g.sig.path),
    t = useRef(null),
    [open, setOpen] = useState(true);
  useHud(g, () => {
    if (t.current && g.rift) {
      const r = g.rift;
      t.current.textContent = mmss(r.done || r.mvp ? r.time : Math.max(0, r.limit - r.time));
      t.current.style.color = !r.done && r.time > r.limit ? "#ff8a7a" : "#fff";
    }
  });
  const c = g.c;
  if (!c) return null;
  if (rift)
    return (
      <div className="g-pan g-rift">
        <h3>
          {rift.name}
          {rift.mvp ? "" : ` +${rift.tier}`}
        </h3>
        <div className="t" ref={t} />
        <p className="g-mut">
          {rift.done
            ? rift.mvp
              ? "MVP defeated"
              : rift.timed
                ? "Cleared in time"
                : "Cleared"
            : rift.open
              ? rift.mvp
                ? "Defeat the MVP"
                : "Defeat the Tyrant"
              : `Enemy forces ${rift.pct}%`}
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
  const s = g.story();
  const on = path,
    row = (key, title, line, have, need) => (
      <button
        key={key}
        className={"g-q" + (on === key ? " on" : "")}
        aria-pressed={on === key}
        aria-label={`${title}, ${have} of ${need}. ${on === key ? "Stop walking" : "Walk there"}`}
        onClick={() => g.goQuest(key)}
      >
        <h3>{title}</h3>
        <p>
          <span>{on === key ? "On the way. Tap to stop" : line}</span>
          <b>
            {have}/{need}
          </b>
        </p>
      </button>
    );
  return (
    <div className="g-track">
      <button className="g-qh" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span>Quests</span>
        <i>{open ? "Hide" : "Show"}</i>
      </button>
      {open && (
        <>
          {s ? (
            row(
              "story",
              s.title,
              s.kind === "craft"
                ? "Refine gear at the forge"
                : s.kind === "dungeon"
                  ? "Clear a Mythic Rift"
                  : s.kind === "boss"
                    ? BOSSES[s.target].name.split(",")[0]
                    : s.kind === "bounty"
                      ? "Elites, " + ZONES[s.zone].name
                      : s.kind === "collect"
                        ? MAT_NAME[s.target]
                        : ENEMIES[s.target].plural,
              c.storyHave,
              s.need
            )
          ) : (
            <div>
              <h3>The Reach is yours</h3>
              <p>Take bounties and push rifts</p>
            </div>
          )}
          {c.bounties.map((b) => row(b.id, b.title, ZONES[b.zone] ? ZONES[b.zone].name : "Lanternrest", b.have, b.need))}
        </>
      )}
    </div>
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
                <IconBtn n="char" label="Character" badge={c.attrPts + (nextJob(c) ? 1 : 0)} onClick={() => g.modal("char")} />
                <IconBtn n="talents" label="Talents" badge={pts} onClick={() => g.modal("talents")} />
              </div>
              <div className="g-row">
                <IconBtn n="farm" label="Auto farm" onClick={() => g.modal("farm")} />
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
      {g.rates && (
        <div className="g-zone g-rate">
          Drops {rateX(g.rates.all)}
          {Object.keys(RATE_CATS).some((k) => g.rates[k] !== null && g.rates[k] !== undefined) ? "+" : ""}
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
  const foe = g.enemies.find((x) => x.id === (b || t).id),
    el = foe && elOf(foe),
    bar = (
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
          <h3>
            {b.name}
            {el && (
              <>
                {" "}
                <ElTag el={el} />
              </>
            )}
          </h3>
          {bar}
        </div>
      ) : (
        <div className="g-tgt">
          <div className="g-name">
            <b style={{ color: t.elite ? "#ffc08a" : "#ffd9cf" }}>{t.name}</b>
            <span>
              {el && <ElTag el={el} />} {t.level}
            </span>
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
        <button
          className={"g-slot sm g-auto" + (c.auto ? " on" : "")}
          role="switch"
          aria-checked={!!c.auto}
          aria-label="Auto-attack"
          title="Auto-attack (R)"
          onClick={(e) => {
            e.currentTarget.blur();
            g.setAuto(!c.auto);
          }}
        >
          <kbd>R</kbd>
          <span>Auto</span>
        </button>
      </div>
      <div className="g-slots">
        <IconBtn n="farm" k="G" label="Auto farm" onClick={() => g.modal("farm")} />
        <IconBtn n="char" k="C" label="Character" badge={c.attrPts + (nextJob(c) ? 1 : 0)} onClick={() => g.modal("char")} />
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
        <button
          className={"g-tb g-auto" + (c.auto ? " on" : "")}
          role="switch"
          aria-checked={!!c.auto}
          aria-label="Auto-attack"
          style={{ ...pos(184, 146), width: 46, height: 46 }}
          onPointerDown={(e) => {
            e.preventDefault();
            e.stopPropagation();
            g.setAuto(!c.auto);
          }}
          onContextMenu={(e) => e.preventDefault()}
        >
          <span>Auto</span>
        </button>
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
        Red shapes on the ground are about to hurt. The gold arrow points at your quest. Tap a quest on the right to walk there.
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

/* ---- cards and MVPs ---- */
const ElTag = ({ el }) => (
  <span className="g-el" style={{ background: ELEMENTS[el].color }}>
    {ELEMENTS[el].name}
  </span>
);
function CardArt({ id }) {
  const ref = useRef(null);
  useEffect(() => {
    const cv = ref.current,
      W = 320,
      H = 230,
      g = cv.getContext("2d"),
      el = ELEMENTS[CARDS[id].el || elOf({ def: cardSrc(id) })].color;
    cv.width = W;
    cv.height = H;
    const l = g.createRadialGradient(W / 2, H * 0.45, 10, W / 2, H / 2, W * 0.62);
    l.addColorStop(0, "#fffbe8");
    l.addColorStop(0.5, mixHex(el, "#ffeec8", 0.6));
    l.addColorStop(1, mixHex(el, "#5a4030", 0.3));
    g.fillStyle = l;
    g.fillRect(0, 0, W, H);
    g.save();
    g.translate(W / 2, H * 0.48);
    g.fillStyle = "rgba(255,252,232,.35)";
    for (let i = 0; i < 14; i++) {
      g.rotate(TAU / 14);
      poly(g, [0, 0, -13, -260, 13, -260]);
      g.fill();
    }
    g.restore();
    g.globalAlpha = 0.5;
    g.drawImage(Art.rune(mixHex(el, "#dba544", 0.5), 2), W / 2 - 105, H * 0.48 - 105, 210, 210);
    g.globalAlpha = 1;
    const put = (s, x, y, k) => g.drawImage(s.c, x - s.ax * k, y - s.ay * k, s.w * k, s.h * k),
      B = BOSSES[id];
    if (B && B.rig === "wyrm") {
      put(wyrmPart(id, "seg2"), W / 2 - 78, H / 2 + 8, 1.15);
      put(wyrmPart(id, "seg"), W / 2 - 42, H / 2 + 4, 1.25);
      put(wyrmPart(id, "headO"), W / 2 + 18, H / 2, 1.4);
    } else if (B) {
      const k = 0.98;
      put(tyrantPart("halo", B.skin), W / 2, H * 0.4, k);
      put(tyrantPart("body", B.skin), W / 2, H - 8, k);
      put(tyrantPart("head", B.skin), W / 2, H - 8 - 148 * k, k);
    } else {
      const s = enemyFrame(id, 0),
        k = Math.min(1.9, (H - 26) / s.ay, (200 / s.w) * 1.2);
      g.globalAlpha = 0.6;
      g.drawImage(Art.shadow(), W / 2 - 60, H - 40, 120, 34);
      g.globalAlpha = 1;
      put(s, W / 2, H - 22, k);
    }
  }, [id]);
  return <canvas ref={ref} aria-hidden="true" />;
}
const CardFace = ({ id }) => {
  const k = CARDS[id],
    src = cardSrc(id);
  return (
    <div className={"g-cf" + (cardMvp(id) ? " mvp" : "")}>
      <h3>{cardName(id)}</h3>
      <CardArt id={id} />
      <div className="t">
        <b>{CARD_TAGS[k.tag].name}</b>
        {k.el && <ElTag el={k.el} />}
        {cardMvp(id) && <b className="m">{src.mvp ? "MVP" : "Boss"}</b>}
      </div>
      <ul>
        {cardLines(id).map((t) => (
          <li key={t}>{t}</li>
        ))}
      </ul>
    </div>
  );
};
/* Full-screen reveal for whoever found the card. The backdrop, the button and Esc all close it. */
function CardReveal({ g }) {
  const q = useSignal(g.sig.card),
    x = useRef(null);
  useEffect(() => {
    if (q && x.current) x.current.focus({ preventScroll: true });
  }, [q]);
  if (!q) return null;
  return (
    <div
      className="g-reveal"
      key={q.n}
      role="dialog"
      aria-modal="true"
      aria-label={`You found ${cardName(q.id)}`}
      onClick={() => g.closeCard()}
    >
      <i className="rays" />
      <button
        className="g-rx"
        ref={x}
        aria-label="Close"
        onClick={(e) => {
          e.stopPropagation();
          g.closeCard();
        }}
      >
        ×
      </button>
      <div className="in">
        <p className="k">You found a card!</p>
        <CardFace id={q.id} />
        <p className="h">
          Fits {CARD_TAGS[CARDS[q.id].tag].slots.map((s) => SLOT_NAME[s].toLowerCase()).join(" or ")}. Set it from your bag, under Cards.
        </p>
      </div>
    </div>
  );
}
function CardNews({ g }) {
  const q = useSignal(g.sig.news),
    scr = useSignal(g.sig.screen);
  if (!q || scr !== "game") return null;
  return (
    <div className={"g-news" + (q.gm ? " gm" : cardMvp(q.card) ? " mvp" : "")} key={q.n} role="status">
      {q.gm ? (
        <>
          <b>GM</b> {q.gm}
        </>
      ) : (
        <>
          <b>{q.who}</b> found a <b>{cardName(q.card)}</b>!
        </>
      )}
    </div>
  );
}
function CardsModal({ g }) {
  useSignal(g.sig.ver);
  const c = g.c,
    own = Object.keys(CARDS).filter((k) => c.cards && c.cards[k] > 0),
    [sel, setSel] = useState(own[0] || null),
    [ask, setAsk] = useState(null),
    id = own.includes(sel) ? sel : own[0],
    gear = id ? [...SLOTS.map((s) => c.gear[s]).filter(Boolean), ...c.bag].filter((it) => cardFits(id, it) && !it.broken) : [];
  return (
    <Win
      g={g}
      title="Cards"
      w={820}
      extra={
        <b className="g-mut">
          {own.length} of {Object.keys(CARDS).length} kinds
        </b>
      }
    >
      {!own.length ? (
        <p className="g-note">No cards yet. Any monster can drop its card, elites more often, and MVPs one time in ten.</p>
      ) : (
        <div className="g-cols">
          <div>
            <div className="g-list">
              {own.map((k) => (
                <button
                  key={k}
                  className={"g-li g-cr" + (k === id ? " on" : "")}
                  aria-pressed={k === id}
                  onClick={() => {
                    setSel(k);
                    setAsk(null);
                  }}
                >
                  <div>
                    <h4>
                      {cardName(k)} <span className="g-mut">x{c.cards[k]}</span>
                    </h4>
                    <p className="g-mut">
                      {CARD_TAGS[CARDS[k].tag].name}. {cardLines(k).join(", ")}
                    </p>
                  </div>
                </button>
              ))}
            </div>
          </div>
          <div>
            <CardFace id={id} />
            <h3 className="g-h" style={{ marginTop: 14 }}>
              Set it into
            </h3>
            <p className="g-mut" style={{ marginBottom: 7 }}>
              A card can't be taken out again.
            </p>
            <div className="g-list">
              {gear.length ? (
                gear.map((it) => {
                  const f = freeSockets(it);
                  return (
                    <div className="g-li" key={it.id}>
                      <ItemBtn it={it} />
                      <div>
                        <h4 style={{ color: inkOf(rarOf(it).color) }}>
                          {it.name} [{sockets(it)}]
                        </h4>
                        <p className="g-mut">
                          {f ? `${f} empty socket${f > 1 ? "s" : ""}` : "No empty socket"}
                          {c.gear[it.slot] === it ? ", equipped" : ""}
                        </p>
                      </div>
                      <button
                        className={"g-btn sm" + (ask === it.id ? " pri" : "")}
                        disabled={!f}
                        onClick={() => {
                          if (ask === it.id) {
                            g.socketCard(id, it.id);
                            setAsk(null);
                          } else setAsk(it.id);
                        }}
                      >
                        {ask === it.id ? "Confirm" : "Set"}
                      </button>
                    </div>
                  );
                })
              ) : (
                <p className="g-note">You have no gear this card fits.</p>
              )}
            </div>
          </div>
        </div>
      )}
    </Win>
  );
}
function MvpModal({ g }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const i = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(i);
  }, []);
  const c = g.c,
    info = (id) => {
      const el = BOSSES[id].el,
        w = weakTo(el);
      return (
        <p className="g-mut">
          <ElTag el={el} /> {w ? `Weak to ${ELEMENTS[w].name}. ` : ""}Card: {cardLines(id).join(", ")}
        </p>
      );
    };
  return (
    <Win g={g} title="MVP board" w={760}>
      <h3 className="g-h">MVP dungeons</h3>
      <p className="g-mut" style={{ marginBottom: 8 }}>
        Solo. Clear the way, then defeat the MVP. It returns on its own timer after you beat it.
      </p>
      <div className="g-list">
        {MVP_DUNGEONS.map((d) => {
          const left = mvpLeft(c, d),
            low = c.level < d.lv;
          return (
            <div className="g-li" key={d.id}>
              <div>
                <h4>{d.name}</h4>
                <p>{BOSSES[d.id].name}</p>
                {info(d.id)}
              </div>
              <button className="g-btn pri" disabled={low || left > 0 || !!g.rift} onClick={() => g.enterMvp(d.id)}>
                {low ? `Base Lv ${d.lv}` : left > 0 ? mmss(left) : "Enter"}
              </button>
            </div>
          );
        })}
      </div>
      <h3 className="g-h" style={{ marginTop: 16 }}>
        World MVPs
      </h3>
      <div className="g-list">
        {ZONE_KEYS.map((z) => {
          const id = ZONE_BOSS[z],
            left = Math.max(0, Math.ceil((g.bossCd[z] || 0) - g.time));
          return (
            <div className="g-li" key={z}>
              <div>
                <h4>{BOSSES[id].name}</h4>
                <p>
                  {ZONES[z].name}, back {MVP_WORLD_CD / 60} minutes after it falls
                </p>
                {info(id)}
              </div>
              <b className={left ? "g-dn" : "g-up"}>{left ? mmss(left) : "Up now"}</b>
            </div>
          );
        })}
      </div>
    </Win>
  );
}

/* ---- email save link ---- */
function EmailLink({ g }) {
  const S = g.saves,
    st = useSignal(S.email),
    [v, setV] = useState(st.email || ""),
    [code, setCode] = useState(""),
    [msg, setMsg] = useState(null),
    [busy, setBusy] = useState(false),
    [ask, setAsk] = useState(""),
    [, tick] = useState(0);
  useEffect(() => {
    if (st.step !== "sent") return undefined;
    const i = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(i);
  }, [st]);
  const run = async (f, good) => {
      if (busy) return;
      setBusy(true);
      setMsg(null);
      try {
        const r = await f();
        if (good) setMsg({ ok: true, t: typeof good === "function" ? good(r) : good });
      } catch (e) {
        setMsg({ t: e.message });
      }
      setBusy(false);
      setAsk("");
      g.changed();
    },
    send = (e) => run(() => S.sendEmail(e)),
    use = () =>
      run(
        async () => {
          const r = await S.useCode(code);
          setCode("");
          if (g.c) {
            g.c.tips = { ...g.c.tips, link: 1 };
            g.persist();
          }
          return r;
        },
        (j) => (j ? "Your heroes are on this device now." : "Done. Use this email on your other devices to play the same heroes.")
      );
  const note = msg && (
      <div className={"g-note " + (msg.ok ? "ok" : "no")} role="status">
        {msg.t}
      </div>
    ),
    left = st.step === "sent" ? Math.max(0, Math.ceil((OTP_WAIT - (Date.now() - st.at)) / 1000)) : 0;
  if (st.step === "linked")
    return (
      <div className="g-set" id="email-linked">
        <div>
          <h3 className="g-h">Your save</h3>
          <div className="g-li">
            <div>
              <h4>{st.email}</h4>
              <p className="g-mut">Your heroes are linked to this email. Sign in with it on any device to play them there.</p>
            </div>
          </div>
        </div>
        {note}
        {ask ? (
          <div className="g-note">
            <p style={{ marginBottom: 8 }}>
              {ask === "out"
                ? "Sign out on this device? Your heroes stay here as a separate copy, and the linked save keeps its own."
                : "Unlink this email? You won't be able to bring these heroes back with it. Devices that already have them keep them."}
            </p>
            <div className="g-btns">
              <button className="g-btn sm bad" disabled={busy} onClick={() => run(() => (ask === "out" ? S.signOut() : S.unlink()))}>
                {ask === "out" ? "Sign out" : "Unlink"}
              </button>
              <button className="g-btn sm" onClick={() => setAsk("")}>
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <div className="g-btns">
            <button className="g-btn" onClick={() => setAsk("out")}>
              Sign out
            </button>
            <button className="g-btn" onClick={() => setAsk("un")}>
              Unlink email
            </button>
          </div>
        )}
      </div>
    );
  if (st.step === "sent")
    return (
      <div className="g-set" id="email-sent">
        <div>
          <h3 className="g-h">Check your email</h3>
          <p>
            We sent a sign-in email to <b>{st.email}</b>.
          </p>
          <p className="g-mut" style={{ marginTop: 4 }}>
            Type its code here. If the email only has a link, press and hold the link, copy it, and paste it here. Playing from your Home
            Screen? Do it this way, not by opening the link.
          </p>
        </div>
        <div className="g-row">
          <input
            id="email-code"
            className="g-in"
            style={{ flex: 1 }}
            value={code}
            onChange={(e) => setCode(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && use()}
            placeholder="Code or link"
            aria-label="Code from the email"
            autoComplete="one-time-code"
            inputMode="text"
            autoCapitalize="off"
            spellCheck={false}
          />
          <button className="g-btn pri" disabled={busy || !code.trim()} onClick={use}>
            {busy ? "Checking..." : "Confirm"}
          </button>
        </div>
        {note}
        <div className="g-btns">
          <button className="g-btn sm" disabled={busy || left > 0} onClick={() => send(st.email)}>
            {left > 0 ? `Send again in ${left}s` : "Send again"}
          </button>
          <button
            className="g-btn sm"
            onClick={() => {
              setMsg(null);
              S.cancelEmail();
            }}
          >
            Use another email
          </button>
        </div>
      </div>
    );
  return (
    <div className="g-set" id="email-new">
      <div>
        <h3 className="g-h">Keep your heroes with your email</h3>
        <p className="g-mut">
          We send a code to your email. It links this device's heroes to that address, or brings back the heroes you linked before. There is
          no password.
        </p>
      </div>
      <div className="g-row">
        <input
          id="email-in"
          className="g-in"
          style={{ flex: 1 }}
          type="email"
          value={v}
          onChange={(e) => setV(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && send(v)}
          placeholder="you@example.com"
          aria-label="Email address"
          autoComplete="email"
          inputMode="email"
          autoCapitalize="off"
          spellCheck={false}
        />
        <button className="g-btn pri" disabled={busy || !v.trim()} onClick={() => send(v)}>
          {busy ? "Sending..." : "Send code"}
        </button>
      </div>
      {note}
    </div>
  );
}
/* ---- repairing broken gear ---- */
function RepairPanel({ g, it }) {
  const c = g.c,
    fee = repairFee(it),
    dup = g.repairDup(it),
    st = refineStone(it),
    n = repairStones(it),
    [sure, setSure] = useState(false),
    row = (id, name, sub, cost, off, on, label) => (
      <div className="g-li" key={id}>
        <div>
          <h4>{name}</h4>
          <p className="g-mut">{sub}</p>
          <Cost cost={cost} c={c} />
        </div>
        <button className={"g-btn sm" + (off ? "" : " pri")} disabled={off} onClick={on}>
          {label || "Repair"}
        </button>
      </div>
    ),
    poor = c.gold < fee;
  return (
    <div id="repair">
      <h3 className="g-h">Repair</h3>
      <p className="g-mut" style={{ marginBottom: 7 }}>
        It comes back as +{it.up || 0}
        {it.cards ? ", with its cards still in it" : ""}.
      </p>
      <div className="g-list">
        {row(
          "dup",
          "With a duplicate",
          dup
            ? `Uses up ${dup.up ? `+${dup.up} ` : ""}${dup.name} from your bag${dup.cards ? ", cards included" : ""}.`
            : `You need another unbroken ${it.base} in your bag.`,
          { gold: fee },
          !dup || poor,
          () => {
            if (!sure) {
              setSure(true);
              return;
            }
            setSure(false);
            g.repair(it.id, "dup");
          },
          sure ? "Confirm" : "Repair"
        )}
        {row("scroll", "With a Repair Scroll", "Sefa sells them at her stall.", { gold: fee, scroll: 1 }, poor || c.mats.scroll < 1, () =>
          g.repair(it.id, "scroll")
        )}
        {row(
          "stone",
          `With ${MAT_NAME[st]}`,
          it.slot === "weapon" ? "Oridecon mends weapons." : "Elunium mends armor and accessories.",
          { gold: fee, [st]: n },
          poor || c.mats[st] < n,
          () => g.repair(it.id, "stone")
        )}
      </div>
    </div>
  );
}

/* ---- auto farm ---- */
function FarmModal({ g }) {
  useSignal(g.sig.ver);
  const F = g.farm,
    [o, setO] = useState(() => ({
      ...FARM_DEFAULT,
      zone: g.c.level >= ZONES.cavern.min ? "cavern" : g.c.level >= ZONES.ash.min + 2 ? "ash" : "woods",
      ...(F || g.farmOpt),
    })),
    set = (k) => (v) => {
      const n = { ...o, [k]: v };
      if (k === "zone") n.what = n.what === "elite" ? "elite" : "any";
      setO(n);
      g.farmOpt = n;
      if (g.farm && k !== "zone" && k !== "what") g.farm[k] = v;
    };
  return (
    <Win g={g} title="Auto farm" w={600}>
      <div className="g-set" id="farm">
        <p className="g-mut">
          Your hero hunts by itself in the open world. Move by hand at any time and it carries on after you let go. It keeps going while
          windows are open or the game is in a background tab. Phones freeze it a few seconds after you switch to another app.
        </p>
        <div className="g-gmr">
          <Pick
            id="farm-zone"
            label="Where"
            v={o.zone}
            set={set("zone")}
            opts={ZONE_KEYS.map((z) => [z, `${ZONES[z].name}, Lv. ${ZONES[z].min}-${ZONES[z].max}`])}
          />
          <Pick
            id="farm-what"
            label="Hunt"
            v={o.what}
            set={set("what")}
            opts={[["any", "Any monster"], ["elite", "Elites only"], ...[...new Set(ZONE_MOBS[o.zone])].map((k) => [k, ENEMIES[k].name])]}
          />
        </div>
        <Toggle id="farm-skills" on={o.skills} set={set("skills")} label="Use skills" sub="Off: basic attacks only" />
        <Toggle id="farm-loot" on={o.loot} set={set("loot")} label="Pick up loot" sub="Walks to drops nearby" />
        <Toggle id="farm-pots" on={o.pots} set={set("pots")} label="Drink potions" sub="Uses the potions in your bag" />
        <Toggle
          id="farm-tidy"
          on={o.tidy}
          set={set("tidy")}
          label="Salvage junk when the bag fills"
          sub="Common and uncommon gear that is no better than yours. Never refined, broken or carded gear"
        />
        <Toggle id="farm-boss" on={o.boss} set={set("boss")} label="Fight MVPs too" sub="Off: walks past them" />
        {!F && !(g.c.way && g.c.way[o.zone]) && !g.gm.ok && (
          <p className="g-mut">You haven't awakened the goddess statue in {ZONES[o.zone].name} yet, so your hero will walk there.</p>
        )}
        {g.c.level < ZONES[o.zone].min && (
          <p className="g-dn">These monsters are above your level. Farming stops after five deaths in three minutes.</p>
        )}
        <div className="g-btns">
          <button
            className={"g-btn " + (F ? "bad" : "pri")}
            onClick={() => {
              if (F && F.zone === o.zone && F.what === o.what) g.stopFarm();
              else {
                g.farmOpt = o;
                g.setFarm(o);
              }
            }}
          >
            {!F ? "Start auto farm" : F.zone === o.zone && F.what === o.what ? "Stop auto farm" : "Switch to this"}
          </button>
          {F && (
            <span className="g-mut" style={{ alignSelf: "center" }}>
              {F.kills} kills so far
            </span>
          )}
        </div>
      </div>
    </Win>
  );
}

/* ---- refine transfer, salvage by rarity, item locks ---- */
const LockBtn = ({ g, it }) => (
  <button className="g-btn sm" aria-pressed={!!it.locked} onClick={() => g.setLock(it.id, !it.locked)}>
    {it.locked ? "Unlock" : "Lock"}
  </button>
);
/* A row of items where each one that can't be used says why. */
function PickRow({ items, why, on, pick, c }) {
  return (
    <div className="g-grid g-pk">
      {items.map((x) => {
        const w = why(x);
        return (
          <div key={x.id} className={w ? "off" : ""}>
            <ItemBtn it={x} on={on === x.id} off={!!w} onClick={w ? undefined : () => pick(x.id)} />
            <small>{w || (c.gear[x.slot] && c.gear[x.slot].id === x.id ? "Worn" : `[${sockets(x)}]`)}</small>
          </div>
        );
      })}
    </div>
  );
}
function TransferPanel({ g }) {
  const c = g.c,
    all = [...SLOTS.map((s) => c.gear[s]).filter(Boolean), ...[...c.bag].sort((a, b) => (b.up || 0) - (a.up || 0) || b.rar - a.rar)],
    [a, setA] = useState(null),
    [b, setB] = useState(null),
    [ask, setAsk] = useState(false),
    [done, setDone] = useState(null),
    src = all.find((x) => x.id === a && !srcBlock(x)) || null,
    dst = (src && all.find((x) => x.id === b && !dstBlock(x, src))) || null,
    fee = src && dst ? transferFee(src, dst) : 0,
    any = all.some((x) => !srcBlock(x));
  useEffect(() => {
    setAsk(false);
  }, [a, b]);
  const side = (it, up, t) => {
    const n = { ...it, up },
      k0 = baseStats(it),
      k1 = baseStats(n);
    return (
      <div className="g-pan g-tr">
        <small>{t}</small>
        <h4 style={{ color: inkOf(rarOf(it).color) }}>
          {it.name} [{sockets(it)}]
        </h4>
        <p className="big">
          <b>+{it.up || 0}</b> to <b className={up > (it.up || 0) ? "g-up" : "g-dn"}>+{up}</b>
        </p>
        {Object.keys(k0).map((k) => (
          <p key={k}>
            {STAT_NAME[k]} {statText(k, k0[k])} to {statText(k, k1[k])}
          </p>
        ))}
        <p className="g-mut">{it.cards ? `Keeps ${it.cards.map(cardName).join(" and ")}` : "No cards in it"}</p>
      </div>
    );
  };
  return (
    <div id="transfer" className="g-set">
      <p className="g-mut">
        Moves the whole refine level from one item to another of the same kind. It always works, and the first item goes back to +0.
      </p>
      {done && (
        <div className="g-note ok" role="status">
          {done}
        </div>
      )}
      <div>
        <h3 className="g-h">1. Take the refine from</h3>
        {any ? (
          <PickRow
            items={all}
            c={c}
            on={src && src.id}
            why={srcBlock}
            pick={(id) => {
              setA(id);
              setB(null);
              setDone(null);
            }}
          />
        ) : (
          <p className="g-mut">You have nothing refined to +1 or higher that can be used.</p>
        )}
      </div>
      {src && (
        <div>
          <h3 className="g-h">2. Put +{src.up} on</h3>
          {all.some((x) => !dstBlock(x, src)) ? (
            <PickRow items={all} c={c} on={dst && dst.id} why={(x) => dstBlock(x, src)} pick={setB} />
          ) : (
            <p className="g-mut">
              You have no other {CARD_TAGS[gearTag(src)].name.toLowerCase()} below +{src.up}.
            </p>
          )}
        </div>
      )}
      {src && dst && (
        <>
          <div className="g-trs">
            {side(src, 0, "From")}
            {side(dst, src.up, "To")}
          </div>
          <div className="g-btns" style={{ alignItems: "center" }}>
            <button
              id="transfer-go"
              className={"g-btn " + (ask ? "bad" : "pri")}
              disabled={c.gold < fee}
              onClick={() => {
                if (!ask) {
                  setAsk(true);
                  return;
                }
                const r = g.transferRefine(src.id, dst.id);
                setAsk(false);
                if (r) {
                  setDone(`${r.to} is now +${r.up}. ${r.from} is back to +0.`);
                  setA(null);
                  setB(null);
                }
              }}
            >
              {ask ? `Confirm: ${src.name} drops to +0` : `Transfer +${src.up}`}
            </button>
            {ask && (
              <button className="g-btn sm" onClick={() => setAsk(false)}>
                Cancel
              </button>
            )}
            <Cost cost={{ gold: fee }} c={c} />
          </div>
        </>
      )}
    </div>
  );
}
function SalvagePanel({ g }) {
  const c = g.c,
    [rar, setRar] = useState([0, 1]),
    [refined, setRef] = useState(true),
    [better, setBet] = useState(true),
    [skip, setSkip] = useState([]),
    [ask, setAsk] = useState(null),
    o = { rar, refined, better, skip },
    bag = [...c.bag].sort((a, b) => a.rar - b.rar || a.ilvl - b.ilvl),
    go = bag.filter((x) => !salvageBlock(c, x, o)),
    sum = salvageSum(go),
    left = {};
  for (const x of bag) {
    const w = salvageBlock(c, x, o);
    if (w) left[w] = (left[w] || 0) + 1;
  }
  const flip = (id) => setSkip(skip.includes(id) ? skip.filter((x) => x !== id) : [...skip, id]),
    names = (L) =>
      SALVAGE_RAR.filter((r) => L.some((x) => x.rar === r))
        .map((r) => `${L.filter((x) => x.rar === r).length} ${RARITY[r].name.toLowerCase()}`)
        .join(", ");
  return (
    <div id="salvage" className="g-set">
      <div>
        <div className="l">Rarities to salvage</div>
        <div className="g-seg" role="group" aria-label="Rarities to salvage">
          {SALVAGE_RAR.map((r) => (
            <button
              key={r}
              aria-pressed={rar.includes(r)}
              className={rar.includes(r) ? "on" : ""}
              onClick={() => setRar(rar.includes(r) ? rar.filter((x) => x !== r) : [...rar, r])}
            >
              {RARITY[r].name}
              <small>{c.bag.filter((x) => x.rar === r).length} in bag</small>
            </button>
          ))}
        </div>
      </div>
      <Toggle id="sv-ref" on={refined} set={setRef} label="Keep refined gear" sub="Anything at +1 or higher stays" />
      <Toggle id="sv-bet" on={better} set={setBet} label="Keep upgrades" sub="Gear better than what you wear stays" />
      <p className="g-mut">
        Always kept: equipped, locked, broken and Legendary gear, and anything with a card in it. Tap an item below to leave it out.
      </p>
      {bag.length ? (
        <div className="g-grid g-pk">
          {bag.map((x) => {
            const w = salvageBlock(c, x, o),
              free = !w || w === "kept";
            return (
              <div key={x.id} className={w ? "off" : "go"}>
                <ItemBtn it={x} on={!w} off={!free} onClick={free ? () => flip(x.id) : undefined} />
                <small>
                  {w
                    ? {
                        rarity: RARITY[x.rar].name,
                        broken: "Broken",
                        locked: "Locked",
                        cards: "Has card",
                        refined: `+${x.up}`,
                        better: "Upgrade",
                        kept: "Left out",
                      }[w]
                    : "Salvage"}
                </small>
              </div>
            );
          })}
        </div>
      ) : (
        <p className="g-mut">Your bag is empty.</p>
      )}
      <div className="g-note" id="sv-sum">
        <b>{go.length ? `${go.length} item${go.length > 1 ? "s" : ""}: ${names(go)}` : "Nothing selected"}</b>
        {go.length > 0 && (
          <p>
            You get {sum.essence} essence and {sum.ore} ore. Salvaging gives no Zeny.
          </p>
        )}
        {Object.keys(left).length > 0 && (
          <p className="g-mut">
            Staying:{" "}
            {Object.keys(left)
              .map((k) => `${left[k]} ${SALVAGE_WHY[k]}`)
              .join(", ")}
            .
          </p>
        )}
      </div>
      <div className="g-btns">
        <button id="sv-go" className="g-btn pri" disabled={!go.length} onClick={() => setAsk(go.map((x) => x.id))}>
          Salvage {go.length || ""}
        </button>
      </div>
      {ask &&
        (() => {
          const L = c.bag.filter((x) => ask.includes(x.id) && !salvageBlock(c, x, o)),
            s = salvageSum(L);
          return (
            <div
              className="g-ask"
              role="alertdialog"
              aria-modal="true"
              aria-label="Confirm salvage"
              onClick={(e) => {
                if (e.target === e.currentTarget) setAsk(null);
              }}
            >
              <div className="g-pan">
                <h3 className="g-h">
                  Salvage {L.length} item{L.length === 1 ? "" : "s"}?
                </h3>
                <p>{names(L)}.</p>
                <p>
                  You get {s.essence} essence and {s.ore} ore. This can't be undone.
                </p>
                <div className="g-btns" style={{ marginTop: 12 }}>
                  <button
                    id="sv-yes"
                    className="g-btn bad"
                    disabled={!L.length}
                    onClick={() => {
                      g.salvageBatch(ask, o);
                      setAsk(null);
                      setSkip([]);
                    }}
                  >
                    Salvage
                  </button>
                  <button className="g-btn" onClick={() => setAsk(null)}>
                    Cancel
                  </button>
                </div>
              </div>
            </div>
          );
        })()}
    </div>
  );
}
function SalvageModal({ g }) {
  useSignal(g.sig.ver);
  return (
    <Win g={g} title="Salvage" w={640} extra={<Wallet c={g.c} />}>
      <SalvagePanel g={g} />
    </Win>
  );
}

/* ============================ 12b. GM TOOLS ================================
   Hidden unless DEFAULT_GM_KEY is set and the page is opened with #gm at the end of its address.
   Once unlocked, everything here acts on the real hero and the live shard, and it is saved.
   The key is "rounds.salt.hash.x.y", made by gm-key.js: a salted PBKDF2 hash and a public key, never the passphrase. */
const DEFAULT_GM_KEY = "600000.Mvj1eqeF7w9suqNLxhL7Hw==.PQAbR+45ho2mxxmlqsxAFgX+dEF/faieK0ifjg3QRDg=.pyROmQIXZs8qHhx2gnOHnDX3ryoWQG1WIZgNANXQQHM.OYb7EU_lLhOJrhW1cQ-Xh2pBtUgKPCyFPvwoX8e86Iw";
const gmWanted = () => !!DEFAULT_GM_KEY && typeof window !== "undefined" && window.location.hash === "#gm";
/* Resolves to the signing key if the passphrase is right, otherwise to null. */
async function gmCheck(pass) {
  const S = window.crypto && window.crypto.subtle,
    [n, salt, want, x, y] = DEFAULT_GM_KEY.split(".");
  if (!S) throw new Error("This page needs https to check the passphrase.");
  const key = await S.importKey("raw", new TextEncoder().encode(pass.trim()), "PBKDF2", false, ["deriveBits"]),
    all = new Uint8Array(await S.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: unb64(salt), iterations: +n }, key, 512)),
    got = all.slice(0, 32),
    ref = unb64(want);
  let bad = got.length ^ ref.length;
  for (let i = 0; i < ref.length; i++) bad |= got[i] ^ ref[i];
  if (bad) return null;
  return S.importKey(
    "jwk",
    { kty: "EC", crv: "P-256", x, y, d: b64(all.slice(32)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") },
    GM_ALG,
    false,
    ["sign"]
  );
}
/* A button that asks once more before it does something you can't take back. */
function Sure({ children, ask, on, need = true, cls = "", disabled }) {
  const [q, setQ] = useState(false);
  useEffect(() => {
    if (!q) return undefined;
    const t = setTimeout(() => setQ(false), 5000);
    return () => clearTimeout(t);
  }, [q]);
  return (
    <button
      className={"g-btn sm " + (q ? "bad" : cls)}
      disabled={disabled}
      onClick={() => {
        if (need && !q) {
          setQ(true);
          return;
        }
        setQ(false);
        on();
      }}
    >
      {q ? ask : children}
    </button>
  );
}
const Num = ({ id, label, v, set, min = 0, max, step = 1 }) => (
  <label className="g-num" htmlFor={id}>
    <span>{label}</span>
    <input
      id={id}
      className="g-in"
      type="number"
      inputMode="decimal"
      value={v}
      min={min}
      max={max}
      step={step}
      onChange={(e) => set(e.target.value)}
    />
  </label>
);
const Pick = ({ id, label, v, set, opts }) => (
  <label className="g-num" htmlFor={id}>
    <span>{label}</span>
    <select id={id} className="g-in" value={v} onChange={(e) => set(e.target.value)}>
      {opts.map(([k, t]) => (
        <option key={k} value={k}>
          {t}
        </option>
      ))}
    </select>
  </label>
);
function GmHero({ g }) {
  const c = g.c,
    G = g.gm,
    [lv, setLv] = useState(c.level),
    [jl, setJl] = useState(jobLevel(c)),
    [z, setZ] = useState(c.gold);
  useEffect(() => {
    setLv(c.level);
    setJl(jobLevel(c));
  }, [c.level, c.job]);
  useEffect(() => {
    setZ(c.gold);
  }, [c.gold]);
  const low = +lv < c.level,
    jlow = +jl < jobLevel(c);
  return (
    <section>
      <h3 className="g-h">Hero</h3>
      <div className="g-set">
        <div className="g-gmr">
          <Num id="gm-lv" label="Base Lv" v={lv} set={setLv} min={1} max={MAX_LEVEL} />
          <Sure need={low} ask="Lower it?" on={() => g.gmDo("level", lv)}>
            Set
          </Sure>
          <Num id="gm-jl" label="Job Lv" v={jl} set={setJl} min={1} max={MAX_LEVEL} />
          <Sure need={jlow} ask="Lower it?" on={() => g.gmDo("jobLv", jl)}>
            Set
          </Sure>
        </div>
        <p className="g-mut">Job Lv follows Base Lv, so setting one moves the other. Lowering a level can reset talents and attributes.</p>
        <div>
          <div className="l">Job</div>
          <Seg
            label="Job"
            v={c.job || 0}
            set={(v) => g.gmDo("job", v)}
            opts={JOB_TIER.map((t, i) => [i, t, i ? jobName(c, i) : undefined])}
          />
        </div>
        <div>
          <div className="l">Job line</div>
          <Seg
            label="Job line"
            v={c.line === 1 ? 1 : 0}
            set={(v) => g.gmDo("line", v)}
            opts={JOB_LINES[c.cls].map((l, i) => [i, l.names.slice(1).join(", ")])}
          />
        </div>
        <div className="g-gmr">
          <Num id="gm-zeny" label="Zeny" v={z} set={setZ} max={999999999} />
          <Sure need={+z < c.gold} ask="Lower it?" on={() => g.gmDo("zeny", z)}>
            Set
          </Sure>
          <button className="g-btn sm" onClick={() => g.gmDo("heal")}>
            Full heal and restore
          </button>
        </div>
        <Toggle id="gm-god" on={G.god} set={(v) => g.gmDo("god", v)} label="God Mode" sub="Nothing can hurt you" />
        <div>
          <div className="l">Movement speed</div>
          <Seg
            label="Movement speed"
            v={G.speed}
            set={(v) => g.gmDo("speed", v)}
            opts={[
              [1, "1x"],
              [1.5, "1.5x"],
              [2, "2x"],
              [3, "3x"],
              [5, "5x"],
            ]}
          />
        </div>
      </div>
    </section>
  );
}
function GmRates({ g }) {
  const r0 = g.gm.rates || {},
    P = (v) => (v === null || v === undefined ? "" : String(Math.round(v * 100))),
    [all, setAll] = useState(P(r0.all) || "100"),
    [cat, setCat] = useState(() => Object.fromEntries(Object.keys(RATE_CATS).map((k) => [k, P(r0[k])]))),
    val = (s) => (s === "" ? null : clamp(+s || 1, 1, 5000) / 100),
    go = () => g.gmRates({ all: val(all) || 1, ...Object.fromEntries(Object.keys(RATE_CATS).map((k) => [k, val(cat[k])])) });
  return (
    <section>
      <h3 className="g-h">Drop rates for the shard</h3>
      <div className="g-set">
        <p>
          Now: <b id="gm-rate-now">{rateText(g.rates)}</b>
        </p>
        <Seg
          label="Global drop rate"
          v={+all / 100}
          set={(v) => setAll(String(v * 100))}
          opts={[
            [0.5, "0.5x"],
            [1, "1x"],
            [2, "2x"],
            [5, "5x"],
            [10, "10x"],
            [25, "25x"],
            [50, "50x"],
          ]}
        />
        <div className="g-gmr">
          <Num id="gm-r-all" label="Global %" v={all} set={setAll} min={1} max={5000} />
          {Object.keys(RATE_CATS).map((k) => (
            <Num
              key={k}
              id={"gm-r-" + k}
              label={RATE_CATS[k] + " %"}
              v={cat[k]}
              set={(v) => setCat({ ...cat, [k]: v })}
              min={1}
              max={5000}
            />
          ))}
        </div>
        <p className="g-mut">
          Leave a category empty to follow the global rate. Everyone returns to normal when you reset, lock or leave the shard.
        </p>
        <div className="g-btns">
          <button className="g-btn pri" onClick={go}>
            Apply to everyone
          </button>
          <button
            className="g-btn"
            onClick={() => {
              setAll("100");
              setCat(Object.fromEntries(Object.keys(RATE_CATS).map((k) => [k, ""])));
              g.gmRates(null);
            }}
          >
            Reset to Default
          </button>
        </div>
      </div>
    </section>
  );
}
function GmItems({ g }) {
  const c = g.c,
    [q, setQ] = useState(""),
    [kind, setKind] = useState("all"),
    [sel, setSel] = useState(null),
    [n, setN] = useState("1"),
    [o, setO] = useState({ rar: "2", ilvl: String(c.level), up: "0", two: false, a: "", b: "" }),
    set = (k) => (v) => setO({ ...o, [k]: v }),
    words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const L = useMemo(
      () =>
        gmCatalog().filter(
          (e) =>
            (kind === "all" ||
              (kind === "weapon"
                ? e.slot === "weapon"
                : kind === "gear"
                  ? e.kind === "gear" && e.slot !== "weapon"
                  : kind === "mat"
                    ? e.kind === "mat" || e.kind === "pot" || e.kind === "gold"
                    : e.kind === "card")) &&
            words.every((w) => (e.name + " " + e.sub).toLowerCase().includes(w))
        ),
      [q, kind]
    ),
    e = sel && gmCatalog().find((x) => x.id === sel),
    gear = e && e.kind === "gear",
    slots = gear ? (e.slot === "weapon" && o.two ? 2 : 1) : 0,
    fits = gear
      ? [
          ["", "No card"],
          ...Object.keys(CARDS)
            .filter((k) => CARD_TAGS[CARDS[k].tag].slots.includes(e.slot))
            .map((k) => [k, cardName(k)]),
        ]
      : [];
  const give = (where) =>
    g.gmGive(e, { n, rar: +o.rar, ilvl: +o.ilvl, up: +o.up, two: o.two, cards: [o.a, slots > 1 ? o.b : ""].filter(Boolean) }, where);
  return (
    <section>
      <h3 className="g-h">Items</h3>
      <div className="g-set">
        <input
          id="gm-find"
          className="g-in"
          value={q}
          onChange={(x) => setQ(x.target.value)}
          placeholder={`Search ${gmCatalog().length} items`}
          aria-label="Search items"
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
        />
        <Seg
          label="Kind"
          v={kind}
          set={setKind}
          opts={[
            ["all", "All"],
            ["weapon", "Weapons"],
            ["gear", "Gear"],
            ["mat", "Supplies"],
            ["card", "Cards"],
          ]}
        />
        <div className="g-cat g-scroll" data-modal-scroll="" role="listbox" aria-label="Items">
          {L.map((x) => (
            <button
              key={x.id}
              role="option"
              aria-selected={sel === x.id}
              className={sel === x.id ? "on" : ""}
              onClick={() => {
                setSel(x.id);
                setO({ ...o, a: "", b: "" });
              }}
            >
              <b>{x.name}</b>
              <small>{x.sub}</small>
            </button>
          ))}
          {!L.length && (
            <p className="g-mut" style={{ padding: 10 }}>
              Nothing matches.
            </p>
          )}
        </div>
        {e && (
          <>
            <p>
              Selected: <b>{e.name}</b>
            </p>
            {gear && (
              <div className="g-gmr">
                {!e.uniq && <Pick id="gm-rar" label="Rarity" v={o.rar} set={set("rar")} opts={RARITY.map((r, i) => [i, r.name])} />}
                <Num id="gm-il" label="Item level" v={o.ilvl} set={set("ilvl")} min={1} max={60} />
                <Pick
                  id="gm-up"
                  label="Refine"
                  v={o.up}
                  set={set("up")}
                  opts={Array.from({ length: MAX_UP + 1 }, (_, i) => [i, "+" + i])}
                />
                {e.slot === "weapon" && (
                  <Pick
                    id="gm-sock"
                    label="Sockets"
                    v={o.two ? "2" : "1"}
                    set={(v) => setO({ ...o, two: v === "2" })}
                    opts={[
                      ["1", "[1]"],
                      ["2", "[2]"],
                    ]}
                  />
                )}
                <Pick id="gm-ca" label="Card 1" v={o.a} set={set("a")} opts={fits} />
                {slots > 1 && <Pick id="gm-cb" label="Card 2" v={o.b} set={set("b")} opts={fits} />}
              </div>
            )}
            <div className="g-gmr">
              <Num id="gm-n" label="Quantity" v={n} set={setN} min={1} max={9999} />
              <button className="g-btn sm pri" onClick={() => give("bag")}>
                Add to Bag
              </button>
              <button className="g-btn sm" onClick={() => give("ground")}>
                Drop on Ground
              </button>
            </div>
          </>
        )}
      </div>
    </section>
  );
}
function GmWorld({ g }) {
  const [type, setType] = useState("wolf"),
    [n, setN] = useState("1"),
    [lv, setLv] = useState(String(g.c.level)),
    [text, setText] = useState(""),
    [to, setTo] = useState("way:hub"),
    boss = !!BOSSES[type],
    places = [
      ["way:hub", ZONES.hub.name],
      ...ZONE_KEYS.map((z) => ["way:" + z, ZONES[z].name]),
      ...ZONE_KEYS.map((z) => ["boss:" + z, `Lair of ${BOSSES[ZONE_BOSS[z]].name.split(",")[0]}`]),
      ...MVP_DUNGEONS.map((d) => ["mvp:" + d.id, `${d.name} (MVP dungeon)`]),
      ...[1, 5, 10, 20].map((t) => ["rift:" + t, `Mythic Rift +${t}`]),
    ];
  return (
    <section>
      <h3 className="g-h">World</h3>
      <div className="g-set">
        <div className="g-gmr">
          <Pick
            id="gm-type"
            label="Monster or MVP"
            v={type}
            set={setType}
            opts={[
              ...Object.keys(BOSSES).map((k) => [k, `${BOSSES[k].mvp ? "MVP" : "Boss"}: ${BOSSES[k].name}`]),
              ...Object.keys(ENEMIES).map((k) => [k, ENEMIES[k].name]),
            ]}
          />
          <Num id="gm-mlv" label="Level" v={lv} set={setLv} min={1} max={MAX_LEVEL + 2} />
          {!boss && <Num id="gm-mn" label="How many" v={n} set={setN} min={1} max={12} />}
          <button className="g-btn sm pri" onClick={() => g.gmSpawn(type, { level: lv, n })}>
            Spawn here
          </button>
          {!boss && (
            <button className="g-btn sm" onClick={() => g.gmSpawn(type, { level: lv, n, elite: true })}>
              As elite
            </button>
          )}
          <Sure ask="Remove them all?" on={() => g.gmDo("clear")}>
            Clear nearby monsters
          </Sure>
        </div>
        <div>
          <div className="l">Announce to everyone in the shard</div>
          <div className="g-row">
            <input
              id="gm-say"
              className="g-in"
              style={{ flex: 1 }}
              value={text}
              maxLength={140}
              onChange={(e) => setText(e.target.value)}
              placeholder="Your announcement"
              aria-label="Announcement"
              autoComplete="off"
            />
            <button
              className="g-btn sm pri"
              disabled={!text.trim()}
              onClick={() => {
                g.gmNote(text);
                g.gmSend({ k: "note", text });
                setText("");
              }}
            >
              Broadcast
            </button>
          </div>
        </div>
        <div className="g-gmr">
          <Pick id="gm-to" label="Teleport to" v={to} set={setTo} opts={places} />
          <Sure need={!!g.rift} ask="Leave this rift?" cls="pri" on={() => g.gmGo(to)}>
            Go
          </Sure>
          <button className="g-btn sm" onClick={() => g.gmDo("ways")}>
            Awaken all goddess statues
          </button>
        </div>
        {!g.net.on && (
          <div className="g-btns">
            {[
              ["Noon", 0.5],
              ["Dusk", 0.74],
              ["Midnight", 0],
            ].map(([t, v]) => (
              <button key={t} className="g-btn sm" onClick={() => g.gmDo("day", v)}>
                {t}
              </button>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
function GmTab({ g }) {
  useSignal(g.sig.setVer);
  useSignal(g.sig.ver);
  useSignal(g.net.sig);
  const [pass, setPass] = useState(""),
    [msg, setMsg] = useState(""),
    [busy, setBusy] = useState(false),
    c = g.c,
    G = g.gm;
  const unlock = async () => {
    if (busy || !pass) return;
    setBusy(true);
    setMsg("");
    let key = null,
      why = "That passphrase isn't right.";
    try {
      key = await gmCheck(pass);
    } catch (e) {
      why = e.message;
    }
    if (!key) await new Promise((r) => setTimeout(r, 1500));
    setPass("");
    setBusy(false);
    if (key) {
      G.key = key;
      G.ok = true;
      g.changed();
      g.sig.setVer.bump();
    } else setMsg(why);
  };
  if (!G.ok)
    return (
      <div className="g-set">
        <p>Enter the GM passphrase to continue. What you do here changes your real hero and the live shard.</p>
        <div className="g-row">
          <input
            id="gm-pass"
            className="g-in"
            style={{ flex: 1 }}
            type="password"
            value={pass}
            onChange={(e) => setPass(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && unlock()}
            aria-label="GM passphrase"
            placeholder="GM passphrase"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
          />
          <button className="g-btn pri" disabled={busy || !pass} onClick={unlock}>
            {busy ? "Checking..." : "Unlock"}
          </button>
        </div>
        {msg && (
          <p className="g-dn" role="status">
            {msg}
          </p>
        )}
      </div>
    );
  return (
    <div className="g-gm">
      <div className="g-gmt">
        <b className="g-live">LIVE GM ACTIVE</b>
        <span className="g-mut">
          {g.net.peers.size ? `${g.net.peers.size + 1} players here` : g.net.on ? "No one else is here" : "Solo"}. Changes are saved.
        </span>
        <button className="g-btn sm" onClick={() => g.gmLock()}>
          Lock and exit
        </button>
      </div>
      {!c || !g.p ? (
        <p>Unlocked. Enter the game with a hero to use the tools.</p>
      ) : (
        <>
          <GmHero key={c.cls} g={g} />
          <GmRates g={g} />
          <GmItems g={g} />
          <GmWorld g={g} />
        </>
      )}
    </div>
  );
}

/* ---- items ---- */
function ItemBtn({ it, on, onClick, setTip, c, empty, arrow, off }) {
  if (!it)
    return (
      <button className="g-it" onClick={onClick} disabled={!onClick} aria-label={empty ? empty + " slot, empty" : "Empty"}>
        {empty && <small>{empty}</small>}
      </button>
    );
  return (
    <button
      className={`g-it r${it.rar}` + (on ? " on" : "") + (it.broken ? " brk" : "")}
      aria-label={`${it.name}, ${rarOf(it).name}${it.broken ? ", broken" : ""}${it.locked ? ", locked" : ""}`}
      disabled={!!off}
      onClick={onClick}
      onPointerEnter={(e) => e.pointerType === "mouse" && setTip && setTip({ kind: "item", it, x: e.clientX, y: e.clientY })}
      onPointerLeave={() => setTip && setTip(null)}
    >
      <img src={itemIcon(it)} alt="" />
      {arrow && <s>▲</s>}
      {it.locked && (
        <i className="lk">
          <Ico n="lock" />
        </i>
      )}
      {it.up > 0 && <b>+{it.up}</b>}
    </button>
  );
}
function ItemCard({ it, c, compare = true }) {
  const q = rarOf(it),
    base = baseStats(it),
    worn = c.gear[it.slot] && c.gear[it.slot].id === it.id,
    cmp = compare && !worn && !it.broken ? compareEquip(c, it) : null,
    pc = (v) => (
      <span className={v >= 0.05 ? "g-up" : v <= -0.05 ? "g-dn" : ""}>
        {v >= 0 ? "+" : ""}
        {v.toFixed(1)}%
      </span>
    );
  return (
    <div className="g-item">
      <h3 style={{ color: inkOf(q.color) }}>
        {it.up > 0 ? `+${it.up} ` : ""}
        {it.name} [{sockets(it)}]
      </h3>
      <div className="s">
        {it.sub ? it.sub + ", " : ""}
        {q.name} {SLOT_NAME[it.slot].toLowerCase()}, item level {it.ilvl}
        {worn ? ", equipped" : ""}
      </div>
      {it.broken && (
        <>
          <b className="g-brk">BROKEN</b>
          <p className="g-dn">It can't be worn and gives nothing until Brannoc repairs it.</p>
        </>
      )}
      <ul style={it.broken ? { opacity: 0.55 } : null}>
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
      {(it.cards || []).map((k, i) => (
        <p key={i} className="k">
          <b>{cardName(k)}.</b> {cardLines(k).join(", ")}
        </p>
      ))}
      {it.cards && freeSockets(it) > 0 && <p className="k">{freeSockets(it)} empty socket</p>}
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
      <div className="g-body g-scroll modal-body settings-body" data-modal-scroll="">
        {children}
      </div>
    </section>
  </div>
);
const betterThanWorn = (c, it) => {
  if (it.broken) return false;
  const d = compareEquip(c, it);
  return d.dps + d.ehp * 0.55 > 0.05;
};

/* ---- character ---- */
function JobPanel({ g }) {
  const c = g.c,
    j = c.job || 0,
    n = nextJob(c),
    up = j < 3 ? j + 1 : 0,
    two = JOB_LINES[c.cls],
    fresh = !j,
    open = j > 0 && c.line !== 0 && c.line !== 1;
  return (
    <div className="g-jobs">
      <h3 className="g-h">Job</h3>
      <ol>
        {JOB_TIER.map((t, i) => (
          <li key={i} className={i === j ? "on" : i < j ? "done" : ""} aria-current={i === j ? "step" : undefined}>
            <JobIcon n={i ? (fresh ? "novice" : jobLine(c).icon) : "novice"} />
            <small>{t}</small>
            {i > 0 && <b>{fresh ? two.map((l) => l.names[i]).join(" / ") : jobName(c, i)}</b>}
            <small>Base Lv {JOB_LEVEL[i]}</small>
          </li>
        ))}
      </ol>
      {open && (
        <div className="g-note">
          <p>Your hero started before job lines existed. Pick one, once. Both have the same bonuses.</p>
          <div className="g-btns" style={{ marginTop: 7 }}>
            {two.map((l, k) => (
              <button key={k} className="g-btn sm" onClick={() => g.pickLine(k)}>
                <JobIcon n={l.icon} />
                {l.names.slice(1).join(", ")}
              </button>
            ))}
          </div>
        </div>
      )}
      {j > 0 && (
        <p>
          <b>Now:</b>{" "}
          {[jobPerks(c.cls, j)[0], ...JOBS[c.cls].slice(1, j + 1).flatMap((t, i) => jobPerks(c.cls, i + 1).slice(1))].join(", ")}.
        </p>
      )}
      {up > 0 ? (
        <>
          <p className="g-mut">
            <b>{fresh ? "1st Job" : jobName(c, up)}:</b> {jobPerks(c.cls, up).join(", ")}.
          </p>
          {n === 1 ? (
            <div className="g-btns">
              {two.map((l, k) => (
                <button key={k} className="g-btn pri" style={{ flex: 1 }} onClick={() => g.changeJob(k)}>
                  <JobIcon n={l.icon} />
                  Become {/^[AEIOU]/.test(l.names[1]) ? "an" : "a"} {l.names[1]}
                </button>
              ))}
            </div>
          ) : (
            <button className={"g-btn" + (n ? " pri" : "")} disabled={!n} onClick={() => g.changeJob()}>
              {n ? `Change job to ${jobName(c, n)}` : `Next job at Base Lv ${JOB_LEVEL[up]}`}
            </button>
          )}
        </>
      ) : (
        <p className="g-mut">You have reached the highest job.</p>
      )}
    </div>
  );
}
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
            Base Lv {c.level}, Job Lv {jobLevel(c)}. {CLASSES[c.cls].name} {jobName(c)}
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
          <JobPanel g={g} />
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
              ["Zeny found", "+" + Math.round(s.gold) + "%"],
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
                  <b style={{ color: inkOf(RARITY[4].color) }}>{UNIQUES[u].name}.</b> {UNIQUES[u].text}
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
            <h3 style={{ color: inkOf(b.color) }}>{b.name}</h3>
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
            Reset{cost ? ` (${fmt(cost)}z)` : ""}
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
    better = useMemo(() => new Set(c.bag.filter((x) => betterThanWorn(c, x)).map((x) => x.id)), [c.bag, c.gear, c.level]);
  return (
    <Win g={g} title="Bag" w={900} extra={<Wallet c={c} />}>
      <div className="g-cols">
        <div>
          <div className="g-grid">
            {Array.from({ length: Math.max(BAG_SIZE, c.bag.length) }, (_, i) => {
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
                          if (sel === x.id && !x.broken) {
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
                  disabled={it.broken}
                  onClick={() => {
                    g.equip(it.id);
                    setSel(null);
                  }}
                >
                  Equip
                </button>
                <button
                  className="g-btn"
                  disabled={!!it.locked}
                  onClick={() => {
                    g.salvage([it.id]);
                    setSel(null);
                  }}
                >
                  Salvage
                </button>
                <LockBtn g={g} it={it} />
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
            <button className="g-btn" disabled={!c.bag.length} onClick={() => g.modal("salvage")}>
              Salvage by rarity
            </button>
            <button className="g-btn" onClick={() => g.modal("cards")}>
              Cards ({Object.values(c.cards || {}).reduce((a, n) => a + n, 0)})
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
      q.fillStyle = "#d9c79c";
      q.fillRect(0, 0, s, s);
      q.imageSmoothingEnabled = true;
      if (w.map) q.drawImage(w.map, 0, 0, s, s);
      const at = (x, y) => [(x / w.mapSpan + 0.5) * s, (y / w.mapSpan + 0.5) * s];
      for (const z of ZONE_KEYS) {
        const [a, b] = at(w.boss[z].x, w.boss[z].y);
        q.fillStyle = "rgba(122,40,58,.92)";
        q.strokeStyle = "#ffe2a0";
        q.lineWidth = 2;
        q.beginPath();
        q.arc(a, b, 9, 0, TAU);
        q.fill();
        q.stroke();
        q.fillStyle = "#fff4dc";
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
              Base Lv {sel.level} {CLASSES[sel.cls].name}
            </p>
          </div>
          <button className="g-btn pri" onClick={() => g.joinMate(sel.id)}>
            Teleport to Party Member
          </button>
        </div>
      )}
      <p className="g-mut" style={{ marginTop: 9 }}>
        Tap a name to travel to a goddess statue you have found. W marks a wyrm's lair, the gold diamond is your quest,{" "}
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
          Base Lv {m.level} {CLASSES[m.cls].name}, {z}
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
                    Base Lv {c.level} / Job Lv {jobLevel(c)} {jobName(c)}
                  </p>
                </div>
              </div>
            )}
            {L.map((m) => (
              <MateRow key={m.id} g={g} m={m} />
            ))}
          </div>
        )}
        {s.mode === "live" && L.length > 0 && (
          <p className="g-share">
            <b>Even Share</b> Everyone who hits an enemy earns its full XP. Loot is separate for each player.
          </p>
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
/* What one refine would do, how likely it is, and what the last one did. */
function RefinePanel({ g, it, say }) {
  const c = g.c,
    [cat, setCat] = useState(""),
    [sure, setSure] = useState(false),
    up = it.up || 0,
    wl = weaponLv(it),
    safe = refineSafe(it),
    nx = up < MAX_UP ? { ...it, up: up + 1 } : null,
    risky = up >= safe,
    use = risky ? cat : "",
    o = refineOdds(it, use),
    cost = refineCost(it, use),
    pc = (v) => Math.round(v * 100) + "%";
  useEffect(() => {
    setSure(false);
  }, [it.id, up, cat]);
  const go = () => {
    if (o.brk > 0 && !sure) {
      setSure(true);
      return;
    }
    setSure(false);
    say(g.refine(it.id, use));
  };
  return (
    <div>
      <h3 className="g-h">Refine</h3>
      <p className="g-mut">
        {wl ? `Weapon Lv. ${wl}` : "Armor rule"}. Safe up to +{safe}, highest +{MAX_UP}.
      </p>
      {nx ? (
        <>
          <p>
            {Object.keys(baseStats(it))
              .map((k) => `${STAT_NAME[k]} ${statText(k, baseStats(it)[k])} to ${statText(k, baseStats(nx)[k])}`)
              .join(", ")}
          </p>
          <div className="g-odds">
            {[
              ["ok", "Success", o.ok],
              ["none", "No change", o.none],
              ["down", "Drops to +" + Math.max(0, up - 1), o.down],
              ["brk", "Breaks", o.brk],
            ]
              .filter((x) => x[0] === "ok" || (risky && (x[2] > 0 || x[0] === "brk")))
              .map(([k, t, v]) => (
                <div key={k} className={k}>
                  <b>{pc(v)}</b>
                  <small>{t}</small>
                </div>
              ))}
          </div>
          {risky && (
            <div style={{ margin: "8px 0" }}>
              <Seg
                label="Catalyst"
                v={cat}
                set={setCat}
                opts={[
                  ["", "No catalyst"],
                  ["enriched", "Enriched", `+10% success (${c.mats.enriched})`],
                  ["hd", "HD", `Can't break (${c.mats.hd})`],
                ]}
              />
            </div>
          )}
          <div className="g-btns" style={{ alignItems: "center", marginTop: 7 }}>
            <button className={"g-btn " + (sure ? "bad" : "pri")} onClick={go}>
              {sure ? `${pc(o.brk)} chance to break. Refine anyway` : `Refine to +${up + 1}`}
            </button>
            {sure && (
              <button className="g-btn sm" onClick={() => setSure(false)}>
                Cancel
              </button>
            )}
            {sure && <span className="g-mut">Broken gear can be repaired.</span>}
            <Cost cost={cost} c={c} />
          </div>
        </>
      ) : (
        <p className="g-mut">This is as good as Brannoc can make it.</p>
      )}
    </div>
  );
}
function SmithModal({ g, setTip }) {
  void setTip;
  const [tab, setTab] = useState("refine"),
    c = g.c,
    all = [...SLOTS.map((s) => c.gear[s]).filter(Boolean), ...c.bag],
    [sel, setSel] = useState(all[0] && all[0].id),
    [res, setRes] = useState(null),
    it = g.findItem(sel) || all[0],
    rf = it && reforgeCost(it),
    pickIt = (id) => {
      setSel(id);
      setRes(null);
    },
    say = (r) => {
      if (r) setRes({ ...r, n: uid() });
    },
    T0 =
      res &&
      {
        ok: ["ok", `Success! ${res.name} is now +${res.to}.`],
        none: ["", `The refine failed. ${res.name} stays at +${res.from}.`],
        down: ["no", `The refine failed. ${res.name} dropped to +${res.to}.`],
        brk: ["no", `${res.name} +${res.from} broke. You can repair it below.`],
      }[res.what];
  const tabs = (
    <div className="g-tabs" role="tablist">
      {[
        ["refine", "Refine and repair"],
        ["transfer", "Transfer refine"],
        ["salvage", "Salvage"],
      ].map(([k, t]) => (
        <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? "on" : ""} onClick={() => setTab(k)}>
          {t}
        </button>
      ))}
    </div>
  );
  if (tab !== "refine")
    return (
      <Win key={tab} g={g} title="Brannoc's forge" w={900} tabs={tabs} extra={<Wallet c={c} mats={false} />}>
        {tab === "transfer" ? <TransferPanel g={g} /> : <SalvagePanel g={g} />}
      </Win>
    );
  return (
    <Win key="refine" g={g} title="Brannoc's forge" w={900} tabs={tabs} extra={<Wallet c={c} mats={false} />}>
      <div className="g-mats">
        <Wallet c={c} mats={MATS} />
        <button className="g-btn sm" disabled={c.mats.ore < SMELT} onClick={() => g.smelt("oridecon")}>
          {SMELT} ore to Oridecon
        </button>
        <button className="g-btn sm" disabled={c.mats.ore < SMELT} onClick={() => g.smelt("elunium")}>
          {SMELT} ore to Elunium
        </button>
      </div>
      <div className="g-cols">
        <div>
          <h3 className="g-h">Equipped</h3>
          <div className="g-grid">
            {SLOTS.map(
              (s) => c.gear[s] && <ItemBtn key={s} it={c.gear[s]} on={it && it.id === c.gear[s].id} onClick={() => pickIt(c.gear[s].id)} />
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
                  <ItemBtn key={x.id} it={x} on={it && it.id === x.id} onClick={() => pickIt(x.id)} />
                ))}
            </div>
          ) : (
            <p className="g-mut">Nothing in here yet.</p>
          )}
        </div>
        <div style={{ display: "grid", gap: 10, alignContent: "start" }}>
          {T0 && (
            <div key={res.n} className={"g-note g-res " + T0[0]} role="status">
              <b>{T0[1]}</b>
            </div>
          )}
          {it ? (
            <div className="g-pan">
              <ItemCard it={it} c={c} compare={false} />
              <div style={{ padding: "0 14px 14px", display: "grid", gap: 12 }}>
                <div className="g-btns">
                  <LockBtn g={g} it={it} />
                </div>
                {it.broken ? <RepairPanel key={it.id} g={g} it={it} /> : <RefinePanel key={it.id} g={g} it={it} say={say} />}
                {!it.broken && it.aff.length > 0 && (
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
      </div>
    </Win>
  );
}
function ShopModal({ g, setTip }) {
  const c = g.c,
    better = new Set(c.bag.filter((x) => betterThanWorn(c, x)).map((x) => x.id)),
    junk = c.bag.filter((x) => x.rar <= 1 && !x.locked && !x.cards && !x.broken && !better.has(x.id));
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
          {fmt(g.potPrice(k))}z
        </button>
        <button className="g-btn sm" onClick={() => g.buyPot(k, 5)}>
          5 for {fmt(g.potPrice(k) * 5)}z
        </button>
        <button className="g-btn sm" disabled={c.mats.herb < 2} onClick={() => g.brew(k)}>
          Brew 2 (2 moonpetal)
        </button>
      </div>
    </div>
  );
  const stone = (k, t) => (
    <div className="g-li pot">
      <div style={{ width: 44, flex: "none" }}>
        <img src={iconUrl(k)} alt="" width="44" height="44" />
      </div>
      <div>
        <h4>
          {MAT_NAME[k]} <span className="g-mut">({c.mats[k]})</span>
        </h4>
        <p className="g-mut">{t}</p>
      </div>
      <div className="g-btns" style={{ flex: "none", justifyContent: "flex-end" }}>
        <button className="g-btn sm" onClick={() => g.buyStone(k)}>
          {fmt(g.stonePrice(k))}z
        </button>
        <button className="g-btn sm" onClick={() => g.buyStone(k, 5)}>
          5 for {fmt(g.stonePrice(k) * 5)}z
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
        Refining ores
      </h3>
      <div className="g-list">
        {stone("oridecon", "Refines weapons at Brannoc's forge.")}
        {stone("elunium", "Refines armor, helms, boots, rings and relics.")}
        {stone("enriched", "Optional. Adds 10% to the chance of a risky refine.")}
        {stone("hd", "Optional. A failed refine can't break the item.")}
        {stone("scroll", "Mends one broken item at Brannoc's forge.")}
      </div>
      <h3 className="g-h" style={{ marginTop: 16 }}>
        Gear for a {CLASSES[c.cls].name}
      </h3>
      <div className="g-list">
        {g.stock.map((it) => (
          <div className="g-li" key={it.id}>
            <ItemBtn it={it} c={c} setTip={setTip} arrow={betterThanWorn(c, it)} />
            <div>
              <h4 style={{ color: inkOf(rarOf(it).color) }}>{it.name}</h4>
              <p className="g-mut">
                {SLOT_NAME[it.slot]}, item level {it.ilvl}.{" "}
                {(() => {
                  const d = compareEquip(c, it);
                  return `Damage ${d.dps >= 0 ? "+" : ""}${d.dps.toFixed(1)}%, toughness ${d.ehp >= 0 ? "+" : ""}${d.ehp.toFixed(1)}%`;
                })()}
              </p>
            </div>
            <button className="g-btn sm" onClick={() => g.buy(it.id)}>
              {fmt(buyPrice(it))}z
            </button>
          </div>
        ))}
      </div>
      <div className="g-btns" style={{ marginTop: 13 }}>
        <button className="g-btn" disabled={!junk.length} onClick={() => g.sell(junk.map((x) => x.id))}>
          Sell {junk.length} common and uncommon ({fmt(junk.reduce((a, x) => a + itemValue(x), 0))}z)
        </button>
      </div>
    </Win>
  );
}
function BoardModal({ g }) {
  const c = g.c,
    s = g.story(),
    rew = (q) => `${fmt(q.gold)} Zeny${q.item ? `, ${RARITY[q.item].name.toLowerCase()} or better gear` : ""}`;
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
      <div className="g-li" style={{ marginBottom: 13 }}>
        <div>
          <h4>MVP board</h4>
          <p className="g-mut">Solo dungeons and world MVPs, their timers and their cards.</p>
        </div>
        <button className="g-btn" onClick={() => g.modal("mvp")}>
          Open
        </button>
      </div>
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
    <Win g={g} title="Keep your hero safe" w={520}>
      <div className="g-set">
        <p>Your progress is in the cloud, but only this browser knows it is yours. Safari can clear that after a week without a visit.</p>
        <EmailLink g={g} />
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
      setRes(await S.test(simple ? { ...f, slot: S.cfg.slot } : f));
      setBusy(false);
    },
    save = async () => {
      if (isSecretKey(f.key)) {
        setRes({ ok: false, msg: SECRET_MSG });
        return;
      }
      setBusy(true);
      setRes(null);
      const ok = await S.setConfig({
        url: f.url.trim(),
        key: f.key.trim(),
        slot: simple ? S.cfg.slot : slotFrom(f.slot) || f.slot.trim() || DEFAULT_SAVE_SLOT,
      });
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
      {simple && <EmailLink g={g} />}
      {simple && (
        <div className="g-btns">
          <button
            id="sync-now"
            className="g-btn sm"
            disabled={busy || !S.provider}
            onClick={async () => {
              setBusy(true);
              await S.resume();
              setBusy(false);
            }}
          >
            {busy ? "Syncing..." : "Sync now"}
          </button>
          {(S.cfg.url !== DEFAULT_SUPABASE_URL || S.cfg.key !== DEFAULT_SUPABASE_ANON_KEY) && (
            <button
              id="sync-own"
              className="g-btn sm"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                await S.setConfig({ url: DEFAULT_SUPABASE_URL, key: DEFAULT_SUPABASE_ANON_KEY });
                setF({ url: S.cfg.url, key: S.cfg.key, slot: S.cfg.slot });
                setBusy(false);
              }}
            >
              Go back to the game's own cloud
            </button>
          )}
          {g.gm.ok && (
            <button className="g-btn sm" onClick={() => setAdv(!adv)} aria-expanded={adv}>
              {adv ? "Hide" : "Show"} project settings
            </button>
          )}
        </div>
      )}
      {(!simple || (adv && g.gm.ok)) && (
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
          {!simple && (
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
          )}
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
      const old = /[#?&]save=/.test(code) && slotFrom(code);
      if (old) {
        setCode("");
        if (old === S.cfg.slot) setMsg("This device already uses that save.");
        else S.invite.set(old);
        return;
      }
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
          placeholder="Paste a save code, or an old save link"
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
      ...(g.gm.ok || gmWanted() ? [["gm", "GM"]] : []),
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
              ["Auto-attack", "R"],
              ["Auto farm", "G"],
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
      {tab === "gm" && <GmTab g={g} />}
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
  cards: CardsModal,
  mvp: MvpModal,
  farm: FarmModal,
  salvage: SalvageModal,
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
        "https://fonts.googleapis.com/css2?family=Alegreya+Sans:wght@500;700;800&family=Almendra:ital,wght@0,400;0,700;1,700&family=Cinzel:wght@700;800&display=swap";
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
      <CardNews g={g} />
      <CardReveal g={g} />
    </div>
  );
}
