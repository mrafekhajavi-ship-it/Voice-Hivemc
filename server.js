const express = require('express');
const http = require('http');
const crypto = require('crypto');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const SECRET = process.env.SECRET || 'change-me';
const CODE_TTL = 30 * 60 * 1000;
const TOKEN_TTL = 12 * 60 * 60 * 1000;
const GRACE = 30 * 60 * 1000; // a player whose app went to sleep stays in his room this long

const app = express();
app.use(express.json());
app.all('/health', (req, res) => res.send('ok'));
app.use(express.static(__dirname + '/public'));
const server = http.createServer(app);
const io = new Server(server, { pingInterval: 20000, pingTimeout: 60000 });

const codes = new Map();    // code -> { name, exp }
const tokens = new Map();   // token -> { name, exp }
const state = new Map();    // playerName -> { game, team }   (set by the plugin)
const players = new Map();  // playerName -> { name, sock, room, team, timer }
const deaf = new Set();     // players who stopped hearing others
const muted = new Set();    // players who muted their mic (from the in-game menu or the app)

// ---------- API for the PocketMine plugin ----------
function auth(req, res, next) {
  if (req.body.secret !== SECRET) return res.status(403).json({ error: 'forbidden' });
  next();
}

app.post('/api/code', auth, (req, res) => {
  const name = String(req.body.name || '').slice(0, 32);
  if (!name) return res.status(400).json({ error: 'name' });
  for (const [c, v] of codes) if (v.name === name || v.exp < Date.now()) codes.delete(c);
  let code;
  do { code = String(crypto.randomInt(100000, 1000000)); } while (codes.has(code));
  codes.set(code, { name, exp: Date.now() + CODE_TTL });
  res.json({ code });
});

app.post('/api/state', auth, (req, res) => {
  const { name, game, team } = req.body;
  if (!name) return res.status(400).json({ error: 'name' });
  if (game && team) state.set(name, { game: String(game), team: String(team) });
  else state.delete(name);
  const p = players.get(name);
  if (p) place(p, false);
  res.json({ ok: true });
});

app.post('/api/mute', auth, (req, res) => {
  const { name, muted: m } = req.body;
  if (!name) return res.status(400).json({ error: 'name' });
  setMute(name, !!m);
  const p = players.get(name);
  res.json({ ok: true, online: !!(p && p.sock) });
});

app.post('/api/deafen', auth, (req, res) => {
  const { name, deaf: d } = req.body;
  if (!name) return res.status(400).json({ error: 'name' });
  setDeaf(name, !!d);
  const p = players.get(name);
  res.json({ ok: true, online: !!(p && p.sock) });
});

app.get('/config', (req, res) => {
  const iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
  if (process.env.TURN_URL) {
    iceServers.push({ urls: process.env.TURN_URL, username: process.env.TURN_USER, credential: process.env.TURN_PASS });
  }
  res.json({ iceServers, allowPublic: process.env.ALLOW_PUBLIC !== 'false' });
});

// ---------- Rooms: one room per game/group, teams are a tag inside it ----------
const gameOf = (n) => (state.has(n) ? state.get(n).game : 'lobby');
const teamOf = (n) => (state.has(n) ? state.get(n).team : 'lobby');
const send = (p, ev, data) => { if (p.sock) p.sock.emit(ev, data); };
const members = (room, except) => [...players.values()].filter((p) => p.room === room && p.name !== except);
const info = (p) => ({ id: p.name, name: p.name, team: p.team, muted: muted.has(p.name), deaf: deaf.has(p.name) });

function place(p, announce) {
  const room = gameOf(p.name), team = teamOf(p.name);
  const s = state.get(p.name);
  const meta = { game: s ? s.game : null, team: s ? s.team : null, muted: muted.has(p.name), deaf: deaf.has(p.name) };
  if (p.room === room) {
    if (p.team !== team) {
      p.team = team;
      members(room).forEach((m) => send(m, 'team', { id: p.name, team }));
    }
    if (announce) send(p, 'room', { ...meta, peers: members(room, p.name).map(info), resume: true });
    return;
  }
  if (p.room) members(p.room, p.name).forEach((m) => send(m, 'peer-left', p.name));
  p.room = room; p.team = team;
  send(p, 'room', { ...meta, peers: members(room, p.name).map(info), resume: false });
  members(room, p.name).forEach((m) => send(m, 'peer-joined', info(p)));
}

function remove(p) {
  clearTimeout(p.timer);
  if (p.room) members(p.room, p.name).forEach((m) => send(m, 'peer-left', p.name));
  players.delete(p.name);
  muted.delete(p.name);
  deaf.delete(p.name);
}

function setDeaf(name, d) {
  if (d) deaf.add(name); else deaf.delete(name);
  const p = players.get(name);
  if (p && p.room) members(p.room).forEach((x) => send(x, 'deaf', { id: name, deaf: d }));
}

function setMute(name, m) {
  if (m) muted.add(name); else muted.delete(name);
  const p = players.get(name);
  if (p && p.room) members(p.room).forEach((x) => send(x, 'mute', { id: name, muted: m }));
}

io.on('connection', (sock) => {
  sock.on('join', (arg, cb) => {
    const a = arg && typeof arg === 'object' ? arg : { code: arg };
    let name = null, tok = null;
    if (a.token) {
      const t = tokens.get(String(a.token));
      if (t && t.exp > Date.now()) { name = t.name; tok = String(a.token); }
    }
    if (!name && a.code) {
      const e = codes.get(String(a.code));
      if (e && e.exp > Date.now()) name = e.name;
    }
    if (!name) {
      sock.data.fails = (sock.data.fails || 0) + 1;
      cb({ ok: false, error: 'Wrong or expired code. Type /voice in game again.' });
      if (sock.data.fails > 5) sock.disconnect(true);
      return;
    }
    if (!tok) { tok = crypto.randomBytes(24).toString('hex'); tokens.set(tok, { name, exp: Date.now() + TOKEN_TTL }); }

    let p = players.get(name);
    if (!p) { p = { name, sock: null, room: null, team: null, timer: null }; players.set(name, p); }
    clearTimeout(p.timer);
    if (p.sock && p.sock !== sock) { const old = p.sock; p.sock = null; old.disconnect(true); }
    p.sock = sock;
    sock.data.name = name;
    cb({ ok: true, name, token: tok });
    place(p, true);
  });

  sock.on('signal', ({ to, data }) => {
    const me = players.get(sock.data.name), t = players.get(to);
    if (me && t && t.sock && me.room && t.room === me.room) {
      t.sock.emit('signal', { from: me.name, name: me.name, team: me.team, data });
    }
  });

  sock.on('mute', (m) => { if (sock.data.name) setMute(sock.data.name, !!m); });

  sock.on('deaf', (d) => { if (sock.data.name) setDeaf(sock.data.name, !!d); });

  sock.on('leave', () => {
    const p = players.get(sock.data.name);
    if (p && p.sock === sock) remove(p);
  });

  // Mobile apps lose their socket when they go to the background. Do NOT kick the player out:
  // keep him in the room so the WebRTC calls (which keep running) stay valid.
  sock.on('disconnect', () => {
    const p = players.get(sock.data.name);
    if (!p || p.sock !== sock) return;
    p.sock = null;
    p.timer = setTimeout(() => remove(p), GRACE);
  });
});

setInterval(() => {
  const now = Date.now();
  for (const [t, v] of tokens) if (v.exp < now) tokens.delete(t);
}, 10 * 60 * 1000);

server.listen(PORT, () => console.log(`VoiceLink listening on :${PORT}`));
