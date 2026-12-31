/* Gloamreach relay.
   Passes movement and combat packets between the players of one shard. It keeps no game state and
   stores nothing. Supabase Realtime carries presence and chat; this carries the high-frequency traffic,
   because Supabase counts every delivered copy of a message against a small monthly quota.

   Traffic is kept low in three ways: packets for one player are bundled into one frame, players far
   apart only get each other's position once a second, and frames are compressed.                     */
const http = require("http");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 10000;
const CAP = 16;                 // players per shard
const FLUSH_MS = 60;            // bundling window
const MAX_BYTES = 24 * 1024;    // largest packet a player may send
const RATE = 30;                // packets per second per player, with a short burst allowance
const NEAR = 1900;              // full-rate range for plain movement, in world units
const NEAR_FIGHT = 3300;        // full-rate range for packets that carry enemies or combat
const ORIGINS = (process.env.ALLOWED_ORIGINS || "https://joms09.github.io").split(",").map((s) => s.trim());
const originOk = (o) => !o || ORIGINS.includes(o) || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o);

const shards = new Map();       // shard name -> Map(player id -> client)
const perIp = new Map();
let closedBytes = 0;             // sent on connections that have since closed
const bytesOf = (c) => (c.sock ? c.sock.bytesWritten : 0);

const server = http.createServer((req, res) => {
  const n = [...shards.values()].reduce((a, s) => a + s.size, 0);
  res.writeHead(200, { "content-type": "application/json", "access-control-allow-origin": "*", "cache-control": "no-store" });
  const sent = [...shards.values()].reduce((a, s) => a + [...s.values()].reduce((b, c) => b + bytesOf(c), 0), closedBytes);
  res.end(JSON.stringify({ ok: true, game: "gloamreach", players: n, sentMB: +(sent / 1e6).toFixed(2), upHours: +(process.uptime() / 3600).toFixed(2) }));
});
const wss = new WebSocketServer({
  noServer: true, maxPayload: MAX_BYTES,
  perMessageDeflate: { threshold: 40, zlibDeflateOptions: { level: 5, memLevel: 7 }, clientNoContextTakeover: false, serverNoContextTakeover: false, serverMaxWindowBits: 13, concurrencyLimit: 10 },
});

server.on("upgrade", (req, socket, head) => {
  const u = new URL(req.url, "http://x"), id = u.searchParams.get("i") || "", shard = u.searchParams.get("r") || "";
  const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress).split(",")[0].trim();
  if (u.pathname !== "/ws" || !/^[a-z0-9]{6,24}$/.test(id) || !/^[a-z0-9_]{1,40}$/.test(shard) || !originOk(req.headers.origin) || (perIp.get(ip) || 0) >= 20) { socket.end("HTTP/1.1 403 Forbidden\r\n\r\n"); return; }
  wss.handleUpgrade(req, socket, head, (ws) => join(ws, id, shard, ip));
});

function join(ws, id, shard, ip) {
  let room = shards.get(shard);
  if (!room) shards.set(shard, (room = new Map()));
  const old = room.get(id);
  if (!old && room.size >= CAP) { ws.send('{"full":1}'); ws.close(4001, "full"); return; }
  if (old) old.ws.terminate();
  const me = { id, ws, info: null, out: [], pos: null, far: new Map(), tokens: RATE * 2, at: Date.now(), alive: true, sock: ws._socket };
  room.set(id, me); perIp.set(ip, (perIp.get(ip) || 0) + 1);
  ws.send(JSON.stringify({ r: [...room.values()].filter((o) => o !== me).map((o) => [o.id, o.info]) }));

  ws.on("pong", () => { me.alive = true; });
  ws.on("error", () => {});
  ws.on("message", (data, binary) => {
    if (binary) return;
    const now = Date.now(); me.tokens = Math.min(RATE * 2, me.tokens + (now - me.at) / 1000 * RATE); me.at = now; me.alive = true;
    if (me.tokens < 1) return; me.tokens--;
    let m; try { m = JSON.parse(data.toString()); } catch (e) { return; }
    if (!m || typeof m !== "object" || Array.isArray(m) || m.h) return;
    if (Array.isArray(m.j)) { me.info = m.j.slice(0, 12); for (const o of room.values()) if (o !== me) o.out.push([id, { j: me.info }]); return; }
    if (Array.isArray(m.p) && m.p.length > 1) me.pos = [+m.p[0] || 0, +m.p[1] || 0];
    const fight = m.n || m.e || m.b || m.L || m.s || m.H || m.k || m.o || m.x, all = m.a !== undefined || m.f || m.T || m.S, range = fight ? NEAR_FIGHT : NEAR;
    for (const o of room.values()) {
      if (o === me) continue;
      const near = all || !me.pos || !o.pos || Math.hypot(me.pos[0] - o.pos[0], me.pos[1] - o.pos[1]) < range;
      if (near) { o.out.push([id, m]); continue; }
      if (m.p && now - (o.far.get(id) || 0) > 1000) { o.far.set(id, now); o.out.push([id, { t: m.t, p: m.p }]); }
    }
  });
  ws.on("close", () => {
    closedBytes += bytesOf(me);
    const n = (perIp.get(ip) || 1) - 1; if (n > 0) perIp.set(ip, n); else perIp.delete(ip);
    if (room.get(id) !== me) return;
    room.delete(id); for (const o of room.values()) { o.far.delete(id); o.out.push([id, { gone: 1 }]); }
    if (!room.size) shards.delete(shard);
  });
}

setInterval(() => {
  for (const room of shards.values()) for (const c of room.values()) {
    if (!c.out.length || c.ws.readyState !== 1) continue;
    if (c.ws.bufferedAmount > 400000) { c.out.length = 0; continue; }      // hopelessly behind: skip ahead
    c.ws.send(JSON.stringify({ b: c.out })); c.out = [];
  }
}, FLUSH_MS);
setInterval(() => { for (const room of shards.values()) for (const c of room.values()) { if (!c.alive) { c.ws.terminate(); continue; } c.alive = false; c.ws.ping(); } }, 20000);

/* Tell players to reconnect instead of leaving them hanging when Render replaces the instance. */
process.on("SIGTERM", () => { for (const room of shards.values()) for (const c of room.values()) c.ws.close(1012, "restart"); setTimeout(() => process.exit(0), 400); });
server.listen(PORT, () => console.log("relay listening on " + PORT));
