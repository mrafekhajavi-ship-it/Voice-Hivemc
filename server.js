const express = require('express');
const http = require('http');
const crypto = require('crypto');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const SECRET = process.env.SECRET || 'change-me';
const CODE_TTL = 30 * 60 * 1000;

const app = express();
app.use(express.json());
app.use(express.static(__dirname + '/public'));
const server = http.createServer(app);
const io = new Server(server);

const codes = new Map();   // code -> { name, exp }
const state = new Map();   // playerName -> { game, team }
const online = new Map();  // playerName -> socket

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
  const s = online.get(name);
  if (s) move(s);
  res.json({ ok: true });
});

app.get('/config', (req, res) => {
  const iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
  if (process.env.TURN_URL) {
    iceServers.push({
      urls: process.env.TURN_URL,
      username: process.env.TURN_USER,
      credential: process.env.TURN_PASS,
    });
  }
  res.json({ iceServers });
});

// ---------- Rooms ----------
const roomOf = (name) => {
  const s = state.get(name);
  return s ? `${s.game}|${s.team}` : 'lobby';
};

function move(sock) {
  const room = roomOf(sock.data.name);
  if (sock.data.room === room) return;
  if (sock.data.room) {
    sock.leave(sock.data.room);
    io.to(sock.data.room).emit('peer-left', sock.id);
  }
  sock.data.room = room;
  const peers = [...(io.sockets.adapter.rooms.get(room) || [])]
    .map((id) => io.sockets.sockets.get(id))
    .filter(Boolean)
    .map((o) => ({ id: o.id, name: o.data.name }));
  sock.join(room);
  const s = state.get(sock.data.name);
  sock.emit('room', { game: s ? s.game : null, team: s ? s.team : null, peers });
}

io.on('connection', (sock) => {
  sock.on('join', (code, cb) => {
    const entry = codes.get(String(code));
    if (!entry || entry.exp < Date.now()) return cb({ ok: false, error: 'کد اشتباه است یا منقضی شده. در بازی دوباره /voice بزن.' });
    const name = entry.name;
    const old = online.get(name);
    if (old && old.id !== sock.id) old.disconnect(true);
    sock.data.name = name;
    online.set(name, sock);
    cb({ ok: true, name });
    move(sock);
  });

  sock.on('signal', ({ to, data }) => {
    const t = io.sockets.sockets.get(to);
    if (t && sock.data.room && t.data.room === sock.data.room) {
      t.emit('signal', { from: sock.id, name: sock.data.name, data });
    }
  });

  sock.on('disconnect', () => {
    if (sock.data.room) io.to(sock.data.room).emit('peer-left', sock.id);
    if (online.get(sock.data.name) === sock) online.delete(sock.data.name);
  });
});

server.listen(PORT, () => console.log(`VoiceLink listening on :${PORT}`));
