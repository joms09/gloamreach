# Gloamreach

A storybook action MMORPG that runs in the browser, drawn in a warm, hand-painted 2.5D style. Up to 16 players share one world, on a Mac or an iPhone, with nothing to install.

**Play:** https://joms09.github.io/gloamreach/

## What is in here

| Path | What it is |
| --- | --- |
| `index.html` | The whole game, ready to serve. GitHub Pages publishes this file. |
| `Gloamreach.jsx` | The same game as one readable React component. |
| `server/` | The relay: a small WebSocket server that passes movement and combat between players. |
| `test/lease.js` | A short three-player check that enemies always have exactly one host. It loads helper files (`mp.js`, `play.js` and others) that are not in this repository. |
| `test/refine.js` | Checks refining, the ore shop and old saves. Needs the same helper files. |
| `test/mvp.js` | Checks MVP dungeons, properties, cards, the card reveal, shard news and old saves. Needs the same helper files. |
| `test/settings.js` | Checks that Settings and every other window fit and scroll on iPhone screen sizes. Needs the same helper files. |
| `test/patch3g.js` | Checks the email save link, broken gear and repair, auto-attack, walking to quests and the live GM tools. Needs the same helper files. |
| `test/cloudtab.js` | Checks that players never see the project settings. Needs the same helper files. |
| `test/farm.js` | Checks the auto farm that every player can use. Needs the same helper files. |
| `test/live.js` | Checks that the game never pauses for windows, hidden tabs or lost focus. Needs the same helper files. |
| `test/gear.js` | Checks refine transfer, salvage by rarity, item locks, phone layout and reloads. Needs the same helper files. |
| `test/party.js` | Checks parties, Lv 100, job requirements and trials, every job skill, job news, old saves and reloads. Needs the same helper files. |
| `test/share.js` | Checks Auto-Transfer Refine, party EXP and drop modes, party chat and that reconnects repeat nothing. Needs the same helper files. |
| `test/autocard.js` | Checks Auto-Transfer Cards, taking cards out by hand, old saves, reloads and phone layout. Needs the same helper files. |
| `test/world.js` | Checks Lv 100 and Job Lv 70, job gates, the aura, treasure chests, World Map and Kafra Warp, party summon, bounty boards, dungeons on Normal and Hard, saves and reloads. Needs the same helper files. |
| `test/social.js` | Checks every job quest from tap to promotion, duels, player profiles and privacy, the refine button and its sounds, saves and reloads. Needs the same helper files. |
| `test/pets.js` | Auto-Skills and Auto-Buffs, taming, pets and Auto-Feed, the Adventure Handbook, pet adventures, old saves |

## How multiplayer works

Two connections share the work.

- **Supabase Realtime** handles who is online, chat and announcements (channel `mmorpg_world_shard_1`, Broadcast and Presence).
- **The relay** (`server/relay.js`, on Render) handles movement and combat, 8 packets a second per player.

Supabase counts a message once when it is sent and once more for each player who receives it. Ten players at 8 Hz come to about 800 a second, and the Free plan allows 100. So Supabase only carries movement when a player cannot reach the relay, and then at a reduced rate that stays under the limit.

Each player's device decides where its own hero is and whether it was hit. Enemies are run by one nearby player at a time and handed over when that player leaves. That player confirms them about once a second; if the confirmations stop, the lowest player ID nearby takes over. There is no server-side cheat protection, so share the link with people you trust.

Rifts are solo. When nobody else is online, simulated players fill the town.

## Settings

Three constants at the top of `index.html` and `Gloamreach.jsx`:

| Constant | Meaning |
| --- | --- |
| `DEFAULT_SUPABASE_CONFIG` | Project URL and publishable key. The key is public by design. Never put a secret key here. |
| `DEFAULT_SAVE_SLOT` | `"auto"` gives every player a private save of their own. |
| `DEFAULT_RELAY_URL` | Address of the relay. Empty means Supabase alone. |

A fourth constant, `DEFAULT_GM_KEY`, sits further down in the code. It is a salted hash that hides the GM test tools; empty turns them off. The check runs in the browser, so it is not server security. The tools work on an unsaved copy of a hero, in solo play only.

The database setup SQL is in the comment at the top of `Gloamreach.jsx`.

## Running the relay

```
cd server
npm install
npm start
```

It listens on `PORT` (10000 by default) and only accepts game pages from `ALLOWED_ORIGINS` (default `https://joms09.github.io`) and localhost. Opening its address in a browser shows how many players are connected and how much data it has sent since it started.

On Render's free plan the relay sleeps after 15 minutes without players and takes about a minute to wake. The game pokes it from the title screen and uses Supabase until it answers.
