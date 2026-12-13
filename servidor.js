'use strict';
// Caçadores da Floresta — servidor do jogo (sem dependências, só Node.js)
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto'), os = require('os');
const PORT = Number(process.env.PORT) || 3000;
const PUB = path.join(__dirname, 'public');
const THREE_URL = 'https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.module.js';
const LIB = path.join(PUB, 'lib', 'three.module.js');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg', '.json': 'application/json', '.ico': 'image/x-icon' };

// Texturas fotográficas do Poly Haven (CC0). Baixadas uma vez e guardadas em public/tex.
const PH = 'https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/';
const TEXTURES = [
  ['ground.jpg', PH + 'forrest_ground_01/forrest_ground_01_diff_1k.jpg'],
  ['bark.jpg', PH + 'bark_brown_02/bark_brown_02_diff_1k.jpg'],
  ['pine.jpg', PH + 'pine_bark/pine_bark_diff_1k.jpg'],
  ['rock.jpg', PH + 'mossy_rock/mossy_rock_diff_1k.jpg'],
  ['leaves.jpg', PH + 'forest_leaves_02/forest_leaves_02_diff_1k.jpg']
];
async function ensureTextures() {
  const dir = path.join(PUB, 'tex'); fs.mkdirSync(dir, { recursive: true });
  for (const [name, url] of TEXTURES) {
    const f = path.join(dir, name); if (fs.existsSync(f) && fs.statSync(f).size > 20000) continue;
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(20000) }); if (!r.ok) throw new Error(r.status);
      const b = Buffer.from(await r.arrayBuffer()); if (b.length < 20000 || b[0] !== 0xff || b[1] !== 0xd8) throw new Error('arquivo inesperado');
      fs.writeFileSync(f, b); console.log(`  Textura ${name} baixada (${Math.round(b.length / 1024)} KB).`);
    } catch (e) { console.log(`  Não consegui baixar a textura ${name} (${e.message}); o jogo usa a versão desenhada.`); }
  }
}
async function ensureThree() {
  if (fs.existsSync(LIB)) return;
  try {
    const r = await fetch(THREE_URL, { signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error(r.status);
    const t = await r.text();
    fs.mkdirSync(path.dirname(LIB), { recursive: true });
    fs.writeFileSync(LIB, t);
    console.log('  Gráficos 3D baixados e guardados (agora funciona até sem internet).');
  } catch (e) {
    console.log('  Não consegui baixar os gráficos 3D agora; os tablets vão baixar direto da internet.');
  }
}

let BUILD = 'dev';
try { BUILD = crypto.createHash('md5').update(fs.readFileSync(path.join(PUB, 'index.html'))).update(fs.readFileSync(__filename)).digest('hex').slice(0, 10); } catch (e) { }
const server = http.createServer((req, res) => {
  let u = decodeURIComponent((req.url || '/').split('?')[0]);
  if (u === '/') u = '/index.html';
  if (u === '/lib/three.module.js' && !fs.existsSync(LIB)) { res.writeHead(302, { Location: THREE_URL }); return res.end(); }
  const f = path.normalize(path.join(PUB, u));
  if (!f.startsWith(PUB)) { res.writeHead(403); return res.end(); }
  fs.readFile(f, (e, d) => {
    if (e) { res.writeHead(404); return res.end('Não encontrado'); }
    if (u === '/index.html') d = Buffer.from(d.toString('utf8').replace('__BUILD__', BUILD));
    res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream', 'Cache-Control': /^\/(tex|lib)\//.test(u) ? 'public, max-age=604800' : 'no-cache' });
    res.end(d);
  });
});

// ---------- WebSocket mínimo ----------
class Conn {
  constructor(sock) {
    this.sock = sock; this.buf = Buffer.alloc(0); this.alive = true;
    sock.on('data', d => { this.buf = Buffer.concat([this.buf, d]); this.parse(); });
    sock.on('close', () => this.close()); sock.on('error', () => this.close());
  }
  parse() {
    while (this.buf.length >= 2) {
      const b0 = this.buf[0], b1 = this.buf[1], op = b0 & 15, masked = b1 & 128;
      let len = b1 & 127, off = 2;
      if (len === 126) { if (this.buf.length < 4) return; len = this.buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (this.buf.length < 10) return; len = Number(this.buf.readBigUInt64BE(2)); off = 10; }
      if (len > 1e6) { this.close(); return; }
      let mask = null;
      if (masked) { if (this.buf.length < off + 4) return; mask = this.buf.subarray(off, off + 4); off += 4; }
      if (this.buf.length < off + len) return;
      const p = Buffer.from(this.buf.subarray(off, off + len));
      if (mask) for (let i = 0; i < p.length; i++) p[i] ^= mask[i & 3];
      this.buf = this.buf.subarray(off + len);
      if (op === 8) { this.close(); return; }
      if (op === 9) { this.frame(p, 10); continue; }
      if (op === 1 && this.onmsg) { let m; try { m = JSON.parse(p.toString()); } catch (e) { continue; } try { this.onmsg(m); } catch (e) { console.error(e); } }
    }
  }
  frame(p, op = 1) {
    if (!this.alive) return;
    const len = p.length; let h;
    if (len < 126) h = Buffer.from([128 | op, len]);
    else if (len < 65536) { h = Buffer.alloc(4); h[0] = 128 | op; h[1] = 126; h.writeUInt16BE(len, 2); }
    else { h = Buffer.alloc(10); h[0] = 128 | op; h[1] = 127; h.writeBigUInt64BE(BigInt(len), 2); }
    try { this.sock.write(Buffer.concat([h, p])); } catch (e) { }
  }
  send(o) { this.frame(Buffer.from(JSON.stringify(o))); }
  close() { if (!this.alive) return; this.alive = false; try { this.sock.destroy(); } catch (e) { } if (this.onclose) this.onclose(); }
}

// ---------- jogo ----------
const CLS = {
  papai: { name: 'Papai', color: '#e53935' },
  benicio: { name: 'Benício', color: '#1e88e5' },
  benjamin: { name: 'Benjamin', color: '#fbc02d' },
  thomas: { name: 'Thomas', color: '#43a047' }
};
const TYPES = {
  rabbit: { hp: 1, pts: 5, walk: 1.6, run: 7, fear: 9, count: 9 },
  deer: { hp: 3, pts: 10, walk: 1.6, run: 9, fear: 18, count: 7 },
  boar: { hp: 4, pts: 15, walk: 1.4, run: 7.5, fear: 13, aggro: 7, dmg: 20, reach: 1.5, count: 5 },
  bear: { hp: 8, pts: 30, walk: 1.2, run: 6.6, fear: 0, aggro: 16, dmg: 30, reach: 1.9, count: 2 },
  wolf: { hp: 3, pts: 20, walk: 1.9, run: 8.4, fear: 0, aggro: 15, dmg: 12, reach: 1.5, count: 0 },
  fox: { hp: 2, pts: 15, walk: 2, run: 10.5, fear: 16, count: 4 },
  duck: { hp: 1, pts: 15, walk: 5, run: 9, fear: 0, count: 5, fly: true },
  gold: { hp: 3, pts: 40, walk: 2.2, run: 12, fear: 26, count: 1 },
  mula: { hp: 60, pts: 0, walk: 9, run: 11, fear: 0, dmg: 25, reach: 2.8, count: 1, legend: true },
  fera: { hp: 110, pts: 0, walk: 2.6, run: 3.6, fear: 0, aggro: 9, dmg: 40, reach: 4.4, count: 1, boss: true },
  giant: { hp: 45, pts: 50, walk: 1.2, run: 6.1, fear: 0, aggro: 22, dmg: 45, reach: 3.3, count: 1 }
};
const TYPE_LIST = ['rabbit', 'deer', 'boar', 'bear', 'giant', 'wolf', 'gold', 'fox', 'duck', 'fera', 'mula'];
const SIEGE_ON = process.env.SIEGE === '1'; // cerco da fogueira desligado a pedido
let siege = 0, campHp = 100, bossDone = false;
const CABIN = { x: -52, z: -40 }, CIRCLE = { x: 50, z: 46 }, CAVE = { x: -60, z: 34 };
const camp = { wood: 0, stone: 0, fence: 0, torches: 0, turret: 0, shotAt: 0 };
const BUILDS = { fence: [6, 0], torches: [4, 2], turret: [6, 6] };
const lg = { kind: '', on: false, saci: { x: 0, z: 0, tx: 0, tz: 0, stun: 0, flee: 0, hideUntil: 0, target: 0, nextSteal: 0 }, mulaAt: 0 };
const ex = { wood: [], stone: [], cave: false, chests: [], shrooms: [], circle: false, curu: { x: 0, z: 0, next: 0 }, fruits: [], pot: null };
function exPos(minR = 18, maxR = 84) {
  for (let i = 0; i < 40; i++) {
    const a = Math.random() * 6.283, r = minR + Math.random() * (maxR - minR), x = Math.cos(a) * r, z = Math.sin(a) * r;
    if (Math.hypot(x - 22, z + 16) < 17 || Math.hypot(x - CABIN.x, z - CABIN.z) < 10 || Math.hypot(x - CIRCLE.x, z - CIRCLE.z) < 10 || Math.hypot(x - CAVE.x, z - CAVE.z) < 12) continue;
    if (ex.chests.some(c => Math.hypot(c.x - x, c.z - z) < 18)) continue;
    return { x: Math.round(x * 10) / 10, z: Math.round(z * 10) / 10 };
  }
  return { x: 30, z: 60 };
}
function resetExplore() {
  ex.chests = []; for (let i = 0; i < 6; i++) ex.chests.push({ ...exPos(28, 86), open: false });
  ex.shrooms = []; for (let i = 0; i < 12; i++) ex.shrooms.push({ ...exPos(14, 86), got: false });
  ex.wood = []; for (let i = 0; i < 14; i++) ex.wood.push({ ...exPos(12, 80), got: 0 });
  ex.stone = []; for (let i = 0; i < 9; i++) ex.stone.push({ ...exPos(12, 80), got: 0 });
  ex.fruits = []; for (let i = 0; i < 10; i++) ex.fruits.push({ ...exPos(14, 84), k: i % 3, got: 0 }); ex.pot = null;
  ex.cave = false; ex.circle = false; Object.assign(ex.curu, exPos(30, 80), { next: Date.now() + 60000 });
}
resetExplore();
function tickExplore(now) {
  const play = phase === 'play', ps = [...players.values()].filter(p => p.joined && !p.down);
  if (ex.pot && now > ex.pot.until) ex.pot = null;
  if (now > ex.curu.next) { Object.assign(ex.curu, exPos(30, 80), { next: now + 60000 }); }
  let inCircle = 0;
  for (const p of ps) {
    ex.chests.forEach((c, i) => { if (!c.open && Math.hypot(p.x - c.x, p.z - c.z) < 3.6) { c.open = true; if (play) { p.score += 30; p.found++; } broadcast({ t: 'chest', i, name: p.name, c: p.color, by: p.id, pts: play ? 30 : 0 }); } });
    ex.shrooms.forEach((s, i) => { if (!s.got && Math.hypot(p.x - s.x, p.z - s.z) < 2.6) { s.got = true; if (play) { p.score += 5; p.found++; } broadcast({ t: 'shroom', i, by: p.id, left: ex.shrooms.filter(q => !q.got).length });
      if (play && ex.shrooms.every(q => q.got)) { for (const q of players.values()) if (q.joined) q.score += 30; broadcast({ t: 'feed', msg: 'TODOS os cogumelos brilhantes encontrados! +30 para cada caçador!', c: '#7dffea' }); broadcast({ t: 'allshrooms' }); } } });
    if (Math.hypot(p.x - CABIN.x, p.z - CABIN.z) < 5.2 && now - (p.cabinAt || 0) > 30000) { p.cabinAt = now; p.hp = 100; p.trapsLeft = 2; p.conn.send({ t: 'cabin' }); }
    if (Math.hypot(p.x - ex.curu.x, p.z - ex.curu.z) < 5) { if (play) { p.score += 40; p.found++; } broadcast({ t: 'curu', name: p.name, c: p.color, by: p.id, x: ex.curu.x, z: ex.curu.z, pts: play ? 40 : 0 }); Object.assign(ex.curu, exPos(30, 80), { next: now + 60000 }); }
    for (const [list, key, lab] of [[ex.wood, 'wood', 'madeira'], [ex.stone, 'stone', 'pedra']]) for (const w of list) {
      if (w.got) { if (now > w.got) Object.assign(w, exPos(12, 80), { got: 0 }); continue; }
      if (Math.hypot(p.x - w.x, p.z - w.z) < 2.8) { w.got = now + 35000; camp[key] += 2; if (play) p.score += 2; p.conn.send({ t: 'res', k: key }); }
    }
    for (const f of ex.fruits) {
      if (f.got) { if (now > f.got) Object.assign(f, exPos(14, 84), { got: 0 }); continue; }
      if (Math.hypot(p.x - f.x, p.z - f.z) < 2.6) { f.got = now + 45000; if (f.k === 1) p.powerUntil = now + 15000; if (f.k === 2) { p.hp = 100; if (play) p.score += 5; } p.conn.send({ t: 'fruit', k: f.k, pts: play && f.k === 2 ? 5 : 0 }); }
    }
    if (ex.pot && Math.hypot(p.x - ex.pot.x, p.z - ex.pot.z) < 3.6) { const o = ex.pot; ex.pot = null; if (play) { p.score += 50; p.found++; } broadcast({ t: 'pot', name: p.name, c: p.color, by: p.id, x: o.x, z: o.z, pts: play ? 50 : 0 }); }
    if (Math.hypot(p.x - CIRCLE.x, p.z - CIRCLE.z) < 5) inCircle++;
    if (!ex.cave && Math.hypot(p.x - CAVE.x, p.z - CAVE.z) < 2.8) { ex.cave = true; if (play) { p.score += 60; p.found++; } broadcast({ t: 'cave', name: p.name, c: p.color, by: p.id, pts: play ? 60 : 0 }); }
  }
  const joinedN = [...players.values()].filter(p => p.joined).length;
  if (!ex.circle && play && joinedN > 0 && inCircle >= Math.min(3, joinedN)) {
    ex.circle = true; for (const q of players.values()) if (q.joined) q.score += 50;
    const g = animals.find(a => a.type === 'gold' && a.state !== 'dead'); if (g) { g.x = CIRCLE.x + 14; g.z = CIRCLE.z - 8; g.tx = g.x; g.tz = g.z; g.state = 'idle'; g.speed = 0; g.timer = 6; }
    broadcast({ t: 'circle' }); broadcast({ t: 'feed', msg: 'O CÍRCULO DE PEDRA despertou! +50 para cada um, e o Veado Dourado apareceu por perto!', c: '#7dffea' });
  }
}
const POND = { x: 22, z: -16 }, CRATE_KINDS = ['heal', 'ammo', 'power', 'speed'];
let crate = null, nextCrate = 0; const traps = [];
const CAMP_R = 8;
const GUN_KINDS = ['pistol', 'rifle', 'shotgun', 'bow', 'smg', 'dart'];
const MISSIONS = [['boar', 3], ['deer', 4], ['rabbit', 5], ['bear', 2]];
const WEATHER_K = Number(process.env.WEATHER_K) || 1;
let weather = 0, mission = null, record = 0, nextWeather = 0;
try { record = JSON.parse(fs.readFileSync(path.join(__dirname, 'recorde.json'), 'utf8')).record | 0; } catch (e) { }
function newMission() { let m; do { m = MISSIONS[Math.floor(Math.random() * MISSIONS.length)]; } while (mission && m[0] === mission.type); mission = { type: m[0], need: m[1], have: 0, done: false }; }
const WORLD_R = 88, ROUND_MS = Number(process.env.ROUND_MS) || 600000;
const SIEGE_MS = Math.min(180000, ROUND_MS * .45), BOSS_MS = Math.min(75000, ROUND_MS * .2);
const players = new Map(), animals = [];
let phase = 'lobby', roundEnd = 0, nextId = 1;

const rand = (a, b) => a + Math.random() * (b - a);
const r2 = v => Math.round(v * 100) / 100;
function broadcast(o) { const b = Buffer.from(JSON.stringify(o)); for (const p of players.values()) p.conn.frame(b); }
function spawnPos() {
  for (let i = 0; i < 30; i++) {
    const a = Math.random() * Math.PI * 2, r = rand(24, WORLD_R - 4), x = Math.cos(a) * r, z = Math.sin(a) * r;
    let ok = true;
    for (const p of players.values()) if (p.joined && Math.hypot(p.x - x, p.z - z) < 25) ok = false;
    if (ok) return { x, z };
  }
  const a = Math.random() * Math.PI * 2; return { x: Math.cos(a) * 70, z: Math.sin(a) * 70 };
}
function resetAnimal(a) {
  const s = spawnPos();
  Object.assign(a, { x: s.x, z: s.z, rot: Math.random() * 6.28, hp: TYPES[a.type].hp, state: 'idle', timer: rand(1, 4), tx: s.x, tz: s.z, speed: 0, deadAt: 0, calmUntil: 0, helpers: new Set() });
  a.capBonus = false; a.trapped = false;
  if (TYPES[a.type].boss || TYPES[a.type].legend) { a.state = 'dead'; a.deadAt = Infinity; }
}
function initAnimals() {
  animals.length = 0; let id = 0;
  for (const t of TYPE_LIST) for (let i = 0; i < TYPES[t].count; i++) { const a = { id: id++, type: t }; resetAnimal(a); animals.push(a); }
  { const g = animals.find(a => a.type === 'giant'); if (g) { g.x = CAVE.x + 9; g.z = CAVE.z - 6; g.tx = g.x; g.tz = g.z; } }
  const pack = animals.filter(a => a.type === 'wolf'); pack.forEach((w, i) => { if (i) { w.x = pack[0].x + rand(-5, 5); w.z = pack[0].z + rand(-5, 5); } });
}
initAnimals();

function nearestPlayer(a) {
  let best = null, bd = 1e9;
  for (const p of players.values()) {
    if (!p.joined || p.up || p.down || (!siege && Math.hypot(p.x, p.z) < CAMP_R)) continue; // acampamento é zona segura // quem está no alto da árvore fica invisível para os bichos
    const d = Math.hypot(p.x - a.x, p.z - a.z);
    if (d < bd) { bd = d; best = p; }
  }
  return [best, bd];
}
function setFlee(a, fx, fz) {
  const ang = Math.atan2(a.x - fx, a.z - fz) + rand(-.5, .5);
  a.tx = a.x + Math.sin(ang) * 30; a.tz = a.z + Math.cos(ang) * 30;
  a.state = 'flee'; a.timer = rand(2.5, 4); a.speed = TYPES[a.type].run;
}
function newWander(a) {
  const T0 = TYPES[a.type];
  if (!T0.aggro && !T0.fly && Math.random() < .14) { // vai beber água no lago
    const an = Math.random() * 6.283; a.tx = POND.x + Math.cos(an) * 10; a.tz = POND.z + Math.sin(an) * 10; a.state = 'walk'; a.speed = T0.walk * 1.2; a.timer = 30; return;
  }
  if (a.type === 'deer' && Math.random() < .6) { // manada: segue o líder
    const lead = animals.find(d => d.type === 'deer' && d.state !== 'dead');
    if (lead && lead !== a && Math.hypot(lead.x - a.x, lead.z - a.z) > 8) { a.tx = lead.x + rand(-5, 5); a.tz = lead.z + rand(-5, 5); a.state = 'walk'; a.speed = T0.walk * 1.4; a.timer = 12; return; }
  }
  if (Math.random() < .4) { a.state = 'idle'; a.speed = 0; a.timer = rand(2, 5); return; }
  const ang = Math.random() * 6.283, d = rand(5, 15);
  a.tx = a.x + Math.sin(ang) * d; a.tz = a.z + Math.cos(ang) * d;
  a.state = 'walk'; a.speed = TYPES[a.type].walk; a.timer = rand(4, 9);
}
function turn(a, b, max) {
  let d = ((b - a + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
  return Math.abs(d) <= max ? b : a + Math.sign(d) * max;
}
function contact(a, p) {
  const T = TYPES[a.type], ang = Math.atan2(a.x - p.x, a.z - p.z), big = a.type === 'bear' || a.type === 'giant' || a.type === 'fera', nm = a.type === 'mula' ? 'A Mula sem Cabeça' : a.type === 'fera' ? 'A Fera da Noite' : a.type === 'giant' ? 'O Urso Gigante' : a.type === 'bear' ? 'O urso' : a.type === 'wolf' ? 'Um lobo' : 'O javali';
  let dmg = T.dmg;
  if (p.cls === 'papai') {
    dmg = Math.round(dmg * .4);
    if (big) {
      a.x += Math.sin(ang) * 4; a.z += Math.cos(ang) * 4;
      a.state = 'stun'; a.timer = a.type === 'fera' ? 1.5 : a.type === 'giant' ? 2.5 : 3; a.speed = 0; a.calmUntil = Date.now() + 6000;
      p.conn.send({ t: 'shove' });
      broadcast({ t: 'feed', msg: `${p.name} segurou ${nm.toLowerCase()} na FORÇA BRUTA!`, c: p.color });
      broadcast({ t: 'hurt', id: a.id, by: p.id });
    }
  }
  if (a.state !== 'stun') { a.state = 'retreat'; a.tx = a.x + Math.sin(ang) * 22; a.tz = a.z + Math.cos(ang) * 22; a.speed = T.walk * 2.2; a.timer = a.type === 'giant' ? 3 : 5; }
  p.hp -= dmg; p.lastHit = Date.now();
  p.conn.send({ t: 'hit', dmg, x: a.x, z: a.z });
  if (p.hp <= 0) {
    p.hp = 0; p.down = true; p.downT = 8;
    p.conn.send({ t: 'down' }); broadcast({ t: 'fell', name: p.name });
    broadcast({ t: 'feed', msg: `${nm} derrubou ${p.name}! Alguém ajuda!`, c: '#ff8a65' });
  } else broadcast({ t: 'feed', msg: `${nm} atacou ${p.name}!`, c: '#ff8a65' });
}
function tickCrate(now) {
  if (phase !== 'play') { crate = null; return; }
  if (now > nextWeather) { const was = weather; nextWeather = now + rand(70000, 130000) * WEATHER_K; weather = weather ? 0 : (Math.random() < .5 ? 1 : 0);
    if (was && !weather) { ex.pot = { ...exPos(30, 80), until: now + 75000 }; broadcast({ t: 'feed', msg: 'A chuva passou e saiu um ARCO-ÍRIS! Tem um POTE DE OURO onde ele encosta no chão!', c: '#ffd54a' }); broadcast({ t: 'rainbow' }); } }
  if (crate && now > crate.until) crate = null;
  if (!crate && now > nextCrate) {
    let x = 0, z = 0; for (let i = 0; i < 20; i++) { const a = Math.random() * 6.283, r = rand(14, 70); x = Math.cos(a) * r; z = Math.sin(a) * r; if (Math.hypot(x - POND.x, z - POND.z) > 16) break; }
    crate = { x, z, kind: CRATE_KINDS[Math.floor(Math.random() * CRATE_KINDS.length)], until: now + 90000, born: now }; nextCrate = now + 110000;
    broadcast({ t: 'feed', msg: 'Uma CAIXA DE SUPRIMENTOS caiu de paraquedas! Veja o quadrado amarelo no radar.', c: '#ffd54a' }); broadcast({ t: 'crate' });
  }
  if (crate && now - crate.born > 3000) for (const p of players.values()) {
    if (!p.joined || p.down || Math.hypot(p.x - crate.x, p.z - crate.z) > 4.5) continue;
    const k = crate.kind; crate = null;
    if (k === 'heal') { for (const q of players.values()) if (q.joined && !q.down) q.hp = 100; broadcast({ t: 'feed', msg: `${p.name} pegou a caixa: VIDA CHEIA para o time!`, c: p.color }); }
    else { if (k === 'power') p.powerUntil = now + 20000; broadcast({ t: 'feed', msg: `${p.name} pegou a caixa: ${k === 'power' ? 'DANO EM DOBRO' : k === 'ammo' ? 'MUNIÇÃO INFINITA' : 'SUPER VELOCIDADE'} por 20 segundos!`, c: p.color }); }
    p.conn.send({ t: 'boost', kind: k, dur: 20 }); break;
  }
}
function tickSaci(now, dt) {
  const s = lg.saci; if (now < s.hideUntil) return;
  if (s.stun > 0) { s.stun -= dt; for (const p of players.values()) if (p.joined && !p.down && Math.hypot(p.x - s.x, p.z - s.z) < 3.2) { if (phase === 'play') { p.score += 50; p.found++; } broadcast({ t: 'legend', k: 'sacicaught', name: p.name, c: p.color, by: p.id }); broadcast({ t: 'feed', msg: `${p.name} pegou o GORRO DO SACI! +50`, c: p.color }); s.stun = 0; s.hideUntil = now + 70000; Object.assign(s, exPos(30, 70)); return; } return; }
  for (let i = traps.length - 1; i >= 0; i--) if (Math.hypot(traps[i].x - s.x, traps[i].z - s.z) < 1.8) { traps.splice(i, 1); s.stun = 9; broadcast({ t: 'legend', k: 'sacitrap', x: s.x, z: s.z }); broadcast({ t: 'feed', msg: 'O SACI ficou preso na armadilha! Corram para pegar o gorro!', c: '#ff8a3a' }); return; }
  const ps = [...players.values()].filter(p => p.joined && !p.down && !p.up);
  let tgt = null; if (now > s.nextSteal && now > s.flee && ps.length) { tgt = players.get(s.target); if (!tgt || !ps.includes(tgt)) { tgt = ps[Math.floor(Math.random() * ps.length)]; s.target = tgt.id; } s.tx = tgt.x; s.tz = tgt.z; }
  else if (Math.hypot(s.tx - s.x, s.tz - s.z) < 2) { const an = Math.random() * 6.283, r = rand(20, 70); s.tx = Math.cos(an) * r; s.tz = Math.sin(an) * r; }
  const dx = s.tx - s.x, dz = s.tz - s.z, d = Math.hypot(dx, dz) || 1, sp = 7.2 * dt; s.x += dx / d * sp + Math.sin(now / 300) * dt * 2; s.z += dz / d * sp + Math.cos(now / 260) * dt * 2;
  if (tgt && Math.hypot(tgt.x - s.x, tgt.z - s.z) < 2.4) { tgt.conn.send({ t: 'legend', k: 'steal' }); broadcast({ t: 'feed', msg: `O Saci roubou a munição de ${tgt.name}!`, c: '#ff8a3a' }); s.nextSteal = now + 28000; s.flee = now + 6000; s.target = 0; const an = Math.atan2(s.x - tgt.x, s.z - tgt.z); s.tx = s.x + Math.sin(an) * 40; s.tz = s.z + Math.cos(an) * 40; }
}
function tickPlayers(dt) {
  const now = Date.now(); tickCrate(now); tickExplore(now);
  if (siege && campHp > 0 && campHp < 100) { let n = 0; for (const p of players.values()) if (p.joined && !p.down && Math.hypot(p.x, p.z) < CAMP_R) n++; campHp = Math.min(100, campHp + n * .5 * dt); } // quem fica no acampamento alimenta a fogueira
  for (const p of players.values()) {
    if (!p.joined) continue;
    if (p.down) {
      let mate = false;
      for (const q of players.values()) if (q !== p && q.joined && !q.down && Math.hypot(q.x - p.x, q.z - p.z) < 3.5) mate = true;
      p.downT -= dt * (mate ? 5 : 1);
      if (p.downT <= 0) { if (mate) { let best = null, bd = 9; for (const q of players.values()) { const dd = Math.hypot(q.x - p.x, q.z - p.z); if (q !== p && q.joined && !q.down && dd < bd) { bd = dd; best = q; } } if (best) { best.revives++; broadcast({ t: 'feed', msg: `${best.name} levantou ${p.name}!`, c: best.color }); } } p.down = false; p.hp = mate ? 60 : 100; p.lastHit = now; p.conn.send({ t: 'up', camp: !mate }); if (!mate) { p.x = 0; p.z = 0; } }
    } else if (p.hp < 100 && Math.hypot(p.x, p.z) < CAMP_R) p.hp = Math.min(100, p.hp + 18 * dt);
    else if (p.hp < 100 && now - p.lastHit > 6000) p.hp = Math.min(100, p.hp + 4 * dt);
  }
}
function tick(dt) {
  const now = Date.now();
  for (const a of animals) {
    const T = TYPES[a.type];
    if (a.state === 'dead') { if (now - a.deadAt > (siege && T.aggro ? 12000 : 7000)) resetAnimal(a); continue; }
    if (a.state === 'stun') { a.timer -= dt; if (a.timer <= 0) { a.trapped = false; newWander(a); if (T.legend) a.state = 'charge'; } continue; }
    if (T.legend) { // Mula sem Cabeça: galopa atravessando o mapa
      const dd = Math.hypot(a.tx - a.x, a.tz - a.z);
      if (dd < 3 || a.state !== 'charge') { const an = Math.random() * 6.283; a.tx = Math.cos(an) * 80; a.tz = Math.sin(an) * 80; if (Math.random() < .6) { a.tx = -a.x * .9 + rand(-12, 12); a.tz = -a.z * .9 + rand(-12, 12); } a.state = 'charge'; }
      a.speed = T.run; a.rot = turn(a.rot, Math.atan2(a.tx - a.x, a.tz - a.z), dt * 3); a.x += Math.sin(a.rot) * a.speed * dt; a.z += Math.cos(a.rot) * a.speed * dt;
      if (now > (a.hitAt || 0)) for (const q of players.values()) if (q.joined && !q.down && !q.up && Math.hypot(q.x - a.x, q.z - a.z) < T.reach) { a.hitAt = now + 2000; contact(a, q); a.state = 'charge'; break; }
      continue;
    }
    if (T.fly) { // patos voam em círculos sobre o lago
      if (a.ang === undefined) { a.ang = Math.random() * 6.283; a.rad = rand(9, 24); a.dir = Math.random() < .5 ? 1 : -1; }
      a.ang += a.dir * T.walk / a.rad * dt; a.x = POND.x + Math.cos(a.ang) * a.rad; a.z = POND.z + Math.sin(a.ang) * a.rad;
      a.rot = Math.atan2(-Math.sin(a.ang) * a.dir, Math.cos(a.ang) * a.dir); a.state = 'walk'; continue;
    }
    for (let i = traps.length - 1; i >= 0; i--) { const tr = traps[i]; if (Math.hypot(tr.x - a.x, tr.z - a.z) < 1.4) { traps.splice(i, 1); a.trapped = true; a.state = 'stun'; a.timer = a.type === 'fera' ? 2 : a.type === 'giant' ? 4 : 7; a.speed = 0; broadcast({ t: 'trap', x: tr.x, z: tr.z, id: a.id }); broadcast({ t: 'feed', msg: `Um bicho caiu na armadilha de ${tr.name}!`, c: tr.c }); break; } }
    if (a.state === 'stun') continue;
    const [p, d] = nearestPlayer(a);
    if (siege && T.aggro && campHp > 0) { // noite da fera: os bichos bravos atacam a fogueira
      const dc = Math.hypot(a.x, a.z);
      if (p && d < (T.boss ? 8 : 6)) { a.state = 'charge'; a.tx = p.x; a.tz = p.z; a.speed = T.run; if (d < T.reach && now > (a.hitAt || 0)) { a.hitAt = now + 1600; contact(a, p); a.state = 'charge'; } }
      else { a.state = 'charge'; a.tx = 0; a.tz = 0; a.speed = (T.boss ? T.walk * .8 * (a.hornBroken ? .6 : 1) : T.run * .6) * (camp.torches && dc < 16 ? .7 : 1);
        if (dc < (T.boss ? 5.5 : 2.8)) { a.speed = 0; campHp = Math.max(0, campHp - (T.boss ? .8 : .1) * (1 - .2 * camp.fence) * dt); if (campHp <= 0) { broadcast({ t: 'camplost' }); broadcast({ t: 'feed', msg: 'A FOGUEIRA APAGOU! O acampamento foi tomado...', c: '#ff8a65' }); } } }
    } else {
      if (T.aggro) {
        if (a.state === 'charge') {
          if (!p || d > Math.max(14, T.aggro * 1.8)) newWander(a);
          else if (Math.hypot(a.x, a.z) < CAMP_R + 3) { const an = Math.atan2(a.x, a.z); a.state = 'retreat'; a.tx = Math.sin(an) * 30; a.tz = Math.cos(an) * 30; a.speed = T.walk * 2; a.timer = 5; }
          else { a.tx = p.x; a.tz = p.z; a.speed = T.run; if (d < T.reach) contact(a, p); }
        } else if (a.state !== 'retreat' && p && d < T.aggro && now > a.calmUntil) { a.state = 'charge'; if (a.type === 'bear' || a.type === 'giant') broadcast({ t: 'roar', id: a.id }); else if (a.type === 'wolf') { broadcast({ t: 'howl', id: a.id }); for (const w of animals) if (w.type === 'wolf' && w !== a && w.state !== 'dead' && w.state !== 'stun' && Math.hypot(w.x - a.x, w.z - a.z) < 45) { w.state = 'charge'; w.calmUntil = 0; } } }
        else if (a.type === 'boar' && p && d < T.fear && a.state !== 'flee' && a.state !== 'retreat') setFlee(a, p.x, p.z);
      } else if (p && d < (a.state === 'lure' ? 7 : T.fear * (p.quad ? 1.5 : 1)) && a.state !== 'flee') setFlee(a, p.x, p.z);
      if (a.state !== 'charge') { a.timer -= dt; if (a.timer <= 0) { if (a.state === 'retreat') a.calmUntil = now + 8000; newWander(a); } }
    }
    if (a.speed > 0) {
      const dx = a.tx - a.x, dz = a.tz - a.z, dd = Math.hypot(dx, dz);
      if (dd < .5) { if (a.state === 'walk' || a.state === 'lure') { a.state = 'idle'; a.speed = 0; a.timer = rand(2, 5); } }
      else {
        a.rot = turn(a.rot, Math.atan2(dx, dz), dt * (a.state === 'walk' ? 2.5 : 7));
        a.x += Math.sin(a.rot) * a.speed * dt; a.z += Math.cos(a.rot) * a.speed * dt;
      }
    }
    const r = Math.hypot(a.x, a.z);
    if (r > WORLD_R) { a.x *= WORLD_R / r; a.z *= WORLD_R / r; if (a.state !== 'charge') { a.tx = a.x * .4; a.tz = a.z * .4; } }
  }
  tickPlayers(dt);
  if (phase === 'play') {
    const left = roundEnd - now, el = ROUND_MS - left;
    if (!lg.on && lg.kind === 'saci' && el > Math.min(100000, ROUND_MS * .2)) { lg.on = true; lg.saci.nextSteal = now + 15000; broadcast({ t: 'legend', k: 'saci' }); broadcast({ t: 'feed', msg: 'LENDA DA RODADA: o SACI está solto na mata! Ele rouba munição. Prendam ele numa armadilha e peguem o gorro!', c: '#ff8a3a' }); }
    if (!lg.on && lg.kind === 'mula' && siege) { lg.on = true; const m = animals.find(a => a.type === 'mula'); if (m) { const an = Math.random() * 6.283; Object.assign(m, { x: Math.cos(an) * 80, z: Math.sin(an) * 80, tx: 0, tz: 0, hp: TYPES.mula.hp, state: 'charge', deadAt: 0, rot: an + Math.PI, helpers: new Set() }); } broadcast({ t: 'legend', k: 'mula' }); broadcast({ t: 'feed', msg: 'LENDA DA RODADA: a MULA SEM CABEÇA galopa pela noite! Cuidado com o fogo!', c: '#ff8a3a' }); }
    if (lg.on && lg.kind === 'saci') tickSaci(now, dt);
    if (siege && camp.turret && campHp > 0 && now - camp.shotAt > 1500) {
      let best = null, bd = 18; for (const a of animals) { if (a.state === 'dead' || !(TYPES[a.type].aggro || TYPES[a.type].legend)) continue; const d = Math.hypot(a.x, a.z); if (d < bd) { bd = d; best = a; } }
      if (best) { camp.shotAt = now; best.hp -= 1; broadcast({ t: 'turret', id: best.id }); if (best.hp <= 0 && !TYPES[best.type].boss && !TYPES[best.type].legend) { best.state = 'dead'; best.speed = 0; best.deadAt = now; broadcast({ t: 'kill', id: best.id, by: 0, team: [], name: 'A balista', c: '#ddd', type: best.type, pts: 0 }); } else if (best.hp <= 0) best.hp = 1; }
    }
    if (SIEGE_ON && !siege && left <= SIEGE_MS) { siege = 1; campHp = 100; broadcast({ t: 'siege', s: 1 }); broadcast({ t: 'feed', msg: 'A NOITE CHEGOU! Os bichos vão atacar a fogueira. Defendam o acampamento!', c: '#ff8a65' }); }
    if (siege === 1 && left <= BOSS_MS) {
      siege = 2; const b = animals.find(a => a.type === 'fera'), an = Math.random() * 6.283;
      if (b) { Object.assign(b, { x: Math.cos(an) * 62, z: Math.sin(an) * 62, rot: an + Math.PI, hp: TYPES.fera.hp, horn: 0, hornBroken: false, state: 'charge', tx: 0, tz: 0, speed: TYPES.fera.walk, deadAt: 0, timer: 0, helpers: new Set() }); broadcast({ t: 'siege', s: 2, id: b.id }); broadcast({ t: 'feed', msg: 'A FERA DA NOITE saiu da mata! Todos juntos!', c: '#c98cff' }); }
    }
  }
  if (phase === 'play' && now >= roundEnd) endRound();
}
function damage(a, p, dmg, stun) {
  if (!a || a.state === 'dead') return;
  const T = TYPES[a.type], giant = a.type === 'giant';
  if (T.boss && stun) stun = Math.min(stun, 1.5);
  if (giant) {
    if (stun && a.state !== 'stun') { a.state = 'stun'; a.timer = stun + 1.5; a.speed = 0; broadcast({ t: 'feed', msg: `${p.name} atordoou o Urso Gigante! Dano em DOBRO, atirem!`, c: p.color }); }
    if (a.state === 'stun') dmg *= 2;
  }
  a.hp -= dmg; a.helpers.add(p.id);
  if (a.hp <= 0) {
    a.state = 'dead'; a.speed = 0; a.deadAt = Date.now();
    if (T.boss) { a.deadAt = Infinity; bossDone = true; if (phase === 'play') for (const q of players.values()) if (q.joined) q.score += 100; broadcast({ t: 'bossdead', id: a.id }); broadcast({ t: 'feed', msg: 'A FERA DA NOITE FOI DERROTADA! +100 para cada caçador!', c: '#7dff5a' }); }
    const counted = phase === 'play', pts = counted ? T.pts * (a.capBonus ? 2 : 1) : 0, team = giant ? [...a.helpers] : [p.id];
    if (counted && mission && !mission.done && a.type === mission.type && ++mission.have >= mission.need) {
      mission.done = true;
      for (const q of players.values()) if (q.joined) q.score += 25;
      broadcast({ t: 'feed', msg: 'MISSÃO DO TIME CUMPRIDA! +25 pontos para cada caçador!', c: '#7dff5a' }); broadcast({ t: 'mission' });
      setTimeout(() => { if (phase === 'play' && mission && mission.done) { newMission(); broadcast({ t: 'feed', msg: 'Nova missão do time!', c: '#7dff5a' }); } }, 9000);
    }
    if (counted) for (const id of team) { const q = players.get(id); if (q) { q.score += pts; q.bag[a.type] = (q.bag[a.type] || 0) + 1; q.kills++; if (giant) q.giant = true; } }
    if (T.legend) { a.deadAt = Infinity; if (counted) for (const q of players.values()) if (q.joined) q.score += 40; broadcast({ t: 'feed', msg: 'A MULA SEM CABEÇA foi vencida! +40 para cada caçador!', c: '#7dff5a' }); broadcast({ t: 'legend', k: 'muladead' }); }
    broadcast({ t: 'kill', id: a.id, by: p.id, team, cap: a.capBonus ? 1 : 0, name: giant && team.length > 1 ? 'O time' : p.name, c: p.color, type: a.type, pts });
  } else {
    broadcast({ t: 'hurt', id: a.id, by: p.id });
    if (giant) { if (stun) a.timer = Math.max(a.timer, stun); }
    else if (stun) { a.state = 'stun'; a.timer = stun; a.speed = 0; }
    else if (T.aggro) { if (!p.up && !p.down && a.state !== 'stun') { a.state = 'charge'; a.calmUntil = 0; } }
    else if (a.state !== 'stun') setFlee(a, p.x, p.z);
  }
}
function startRound(p) {
  phase = 'play'; roundEnd = Date.now() + ROUND_MS; siege = 0; campHp = 100; bossDone = false;
  for (const q of players.values()) { q.score = 0; q.bag = {}; q.hp = 100; q.down = false; }
  initAnimals();
  resetExplore(); for (const q of players.values()) q.found = 0;
  Object.assign(camp, { wood: 0, stone: 0, fence: 0, torches: 0, turret: 0 }); lg.kind = 'mula'; lg.on = false; lg.mulaAt = 0; Object.assign(lg.saci, exPos(30, 70), { stun: 0, flee: 0, hideUntil: 0, nextSteal: 0 });
  weather = Math.random() < .4 ? 1 : 0; crate = null; nextCrate = Date.now() + 22000; traps.length = 0;
  for (const q of players.values()) { q.trapsLeft = 2; q.shots = 0; q.hitShots = 0; q.revives = 0; q.kills = 0; q.giant = false; q.powerUntil = 0; }
  mission = null; newMission(); nextWeather = Date.now() + 100000 * WEATHER_K;
  broadcast({ t: 'start', by: p.name });
  setTimeout(() => { if (phase === 'play') broadcast({ t: 'feed', msg: 'Um VEADO DOURADO foi visto na floresta! Vale 40 pontos!', c: '#ffd54a' }); }, 20000);
}
function endRound() {
  phase = 'end'; const campSaved = siege > 0 && campHp > 0;
  if (campSaved) for (const p of players.values()) if (p.joined) p.score += 50;
  const ps = [...players.values()].filter(p => p.joined), acc = p => p.shots >= 5 ? p.hitShots / p.shots : 0;
  const top = (f) => { let b = null; for (const p of ps) if (f(p) > 0 && (!b || f(p) > f(b))) b = p; return b; };
  const bestAcc = top(acc), bestKills = top(p => p.kills), bestRev = top(p => p.revives);
  const res = ps.sort((a, b) => b.score - a.score).map(p => {
    const medals = []; if (p === top(q => q.found)) medals.push('Explorador');
    if (p === bestKills) medals.push('Maior caçador'); if (p === bestAcc) medals.push(`Melhor pontaria (${Math.round(acc(p) * 100)}%)`);
    if (p === bestRev) medals.push('Anjo da guarda'); if (p.giant) medals.push('Caça-gigante'); if (mission && mission.done) medals.push('Missão cumprida');
    return { name: p.name, color: p.color, score: p.score, bag: p.bag, medals };
  });
  const team = ps.reduce((s, p) => s + p.score, 0), stars = team >= 1300 ? 3 : team >= 800 ? 2 : team >= 400 ? 1 : 0, newRecord = team > record;
  if (newRecord) { record = team; try { fs.writeFileSync(path.join(__dirname, 'recorde.json'), JSON.stringify({ record })); } catch (e) { } }
  broadcast({ t: 'end', res, team, stars, record, newRecord, camp: campSaved, boss: bossDone, goals: [400, 800, 1300] });
}
function snapshot() {
  return {
    t: 's', v: BUILD, ph: phase, ex: [ex.chests.map(c => [c.x, c.z, c.open ? 1 : 0]), ex.shrooms.map(s => [s.x, s.z, s.got ? 1 : 0]), ex.circle ? 1 : 0, [ex.curu.x, ex.curu.z], ex.cave ? 1 : 0, ex.wood.map(w => [w.x, w.z, w.got ? 1 : 0]), ex.stone.map(w => [w.x, w.z, w.got ? 1 : 0]), ex.fruits.map(f => [f.x, f.z, f.k, f.got ? 1 : 0]), ex.pot ? [ex.pot.x, ex.pot.z] : 0],
    cp: [camp.wood, camp.stone, camp.fence, camp.torches, camp.turret], lg: lg.on ? [lg.kind, r2(lg.saci.x), r2(lg.saci.z), lg.saci.stun > 0 ? 1 : 0, Date.now() < lg.saci.hideUntil ? 1 : 0] : null, sg: siege && phase === 'play' ? [siege, Math.round(campHp), (() => { const b = animals.find(a => a.type === 'fera'); return b && b.state !== 'dead' ? Math.round(b.hp / TYPES.fera.hp * 100) : 0; })()] : null, rl: ROUND_MS / 1000, c: crate ? [r2(crate.x), r2(crate.z), CRATE_KINDS.indexOf(crate.kind)] : null, tr: traps.map(t => [r2(t.x), r2(t.z)]), w: phase === 'play' ? weather : 0, ms: mission && phase === 'play' ? [TYPE_LIST.indexOf(mission.type), mission.have, mission.need, mission.done ? 1 : 0] : null, tl: phase === 'play' ? Math.max(0, Math.ceil((roundEnd - Date.now()) / 1000)) : 0,
    a: animals.map(a => [a.id, TYPE_LIST.indexOf(a.type), r2(a.x), r2(a.z), r2(a.rot), a.state === 'dead' ? 0 : a.state === 'idle' ? 1 : a.state === 'walk' || a.state === 'lure' ? 2 : a.state === 'stun' ? 4 : 3]),
    p: [...players.values()].filter(p => p.joined).map(p => [p.id, p.name, p.color, r2(p.x), r2(p.y), r2(p.z), r2(p.yaw), r2(p.pitch), p.score, p.cls, p.up ? 1 : 0, Math.round(p.hp), p.down ? 1 : 0, p.quad ? 1 : 0])
  };
}

server.on('upgrade', (req, sock) => {
  const key = req.headers['sec-websocket-key'];
  if (!key || String(req.headers.upgrade).toLowerCase() !== 'websocket') { sock.destroy(); return; }
  const acc = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + acc + '\r\n\r\n');
  sock.setNoDelay(true);
  const conn = new Conn(sock);
  const p = { id: nextId++, conn, joined: false, name: '', color: '#fff', cls: 'papai', x: 0, y: 0, z: 0, yaw: 0, pitch: 0, score: 0, bag: {}, up: false, hp: 100, down: false, downT: 0, lastHit: 0, trapsLeft: 2, shots: 0, hitShots: 0, revives: 0, kills: 0, giant: false, powerUntil: 0, pingAt: 0, found: 0 };
  players.set(p.id, p);
  conn.onclose = () => { players.delete(p.id); if (p.joined) broadcast({ t: 'feed', msg: `${p.name} saiu da floresta.`, c: '#ccc' }); };
  conn.onmsg = m => {
    if (m.t === 'join') {
      const c = CLS[m.cls] ? m.cls : 'papai';
      p.cls = c; p.name = CLS[c].name; p.color = CLS[c].color; p.joined = true;
      conn.send({ t: 'welcome', id: p.id, ph: phase, v: BUILD });
      broadcast({ t: 'feed', msg: `${p.name} entrou na floresta!`, c: p.color });
      return;
    }
    if (!p.joined) return;
    const near = (a, lim) => a && Math.hypot(a.x - p.x, a.z - p.z) < lim;
    if (p.down) return;
    if (m.t === 'pos') {
      p.x = +m.x || 0; p.y = +m.y || 0; p.z = +m.z || 0; p.yaw = +m.yaw || 0; p.pitch = +m.pitch || 0; p.up = !!m.up; p.quad = !!m.q;
    } else if (m.t === 'shoot') {
      const k = GUN_KINDS.includes(m.k) ? m.k : 'pistol';
      const silent = k === 'bow' || k === 'dart', tranq = k === 'dart', maxDmg = 6;
      broadcast({ t: 'shot', by: p.id, k }); p.shots++; const pw = Date.now() < p.powerUntil ? 2 : 1; let anyHit = false;
      if (!silent) for (const a of animals) if (a.state !== 'dead' && a.state !== 'stun' && a.type !== 'bear' && a.type !== 'giant' && a.type !== 'wolf' && a.state !== 'charge' && a.state !== 'retreat' && a.state !== 'flee' && Math.hypot(a.x - p.x, a.z - p.z) < 35 && !p.up) setFlee(a, p.x, p.z);
      if (Array.isArray(m.hits)) {
        let total = 0;
        for (const h of m.hits.slice(0, 8)) {
          if (!Array.isArray(h)) continue;
          const a = animals[h[0] | 0], dmg = Math.max(0, Math.min(maxDmg, h[1] | 0));
          if (total + dmg > 8) break; total += dmg;
          if (dmg && near(a, 240)) {
            anyHit = true; let d2 = (tranq ? 1 : dmg) * pw;
            if (a.type === 'fera' && h[2] && a.state !== 'dead') { d2 *= 2; a.horn = (a.horn || 0) + d2; if (!a.hornBroken && a.horn >= 30) { a.hornBroken = true; if (phase === 'play') for (const q of players.values()) if (q.joined) q.score += 30; broadcast({ t: 'horn', id: a.id, name: p.name }); broadcast({ t: 'feed', msg: `${p.name} QUEBROU OS CHIFRES DA FERA! Ela ficou mais lenta. +30 para cada um!`, c: p.color }); } }
            if (tranq && a.trapped && a.state === 'stun' && !TYPES[a.type].boss && !TYPES[a.type].legend) { a.capBonus = true; damage(a, p, 999, 0); }
            else damage(a, p, d2, tranq ? 5 : 0);
          }
        }
        if (anyHit) p.hitShots++;
      }
    } else if (m.t === 'build') {
      const c = BUILDS[m.k]; if (!c || phase !== 'play') return;
      if ((m.k === 'fence' && camp.fence >= 3) || (m.k !== 'fence' && camp[m.k])) return;
      if (camp.wood < c[0] || camp.stone < c[1]) { p.conn.send({ t: 'nores' }); return; }
      camp.wood -= c[0]; camp.stone -= c[1]; camp[m.k]++; p.score += 10;
      broadcast({ t: 'built', k: m.k, lvl: camp[m.k], name: p.name, c: p.color });
    } else if (m.t === 'fish') {
      const now = Date.now(); if (now - (p.fishAt || 0) < 2500 || Math.hypot(p.x - POND.x, p.z - POND.z) > 18) return; p.fishAt = now;
      const pts = Math.max(0, Math.min(35, m.pts | 0)); if (phase === 'play') { p.score += pts; p.bag.fish = (p.bag.fish || 0) + 1; }
      if (pts >= 20) broadcast({ t: 'feed', msg: `${p.name} pescou um peixão! (+${pts})`, c: p.color });
    } else if (m.t === 'rtc' && m.d && typeof m.d === 'object') {
      if (m.to) { const q = players.get(m.to); if (q && q.joined && q !== p) q.conn.send({ t: 'rtc', from: p.id, d: m.d }); }
      else for (const q of players.values()) if (q !== p && q.joined) q.conn.send({ t: 'rtc', from: p.id, d: m.d });
    } else if (m.t === 'ping') {
      const now = Date.now(); if (now - p.pingAt < 1500) return; p.pingAt = now;
      broadcast({ t: 'ping', x: r2(+m.x || 0), z: r2(+m.z || 0), by: p.id, name: p.name, c: p.color });
    } else if (m.t === 'trap') {
      if (p.trapsLeft > 0 && traps.length < 8) { p.trapsLeft--; traps.push({ x: p.x, z: p.z, name: p.name, c: p.color }); p.conn.send({ t: 'trapok', left: p.trapsLeft }); }
    } else if (m.t === 'call') {
      const now = Date.now(); if (now - (p.callAt || 0) < 12000) return; p.callAt = now;
      broadcast({ t: 'call', by: p.id });
      for (const a of animals) { const T = TYPES[a.type]; if (!T.aggro && !T.fly && a.state !== 'dead' && a.state !== 'stun' && a.state !== 'flee' && near(a, 55)) { a.state = 'lure'; a.tx = p.x; a.tz = p.z; a.speed = T.walk * 1.7; a.timer = 11; } }
    } else if (m.t === 'slam' && p.cls === 'papai') {
      broadcast({ t: 'slam', by: p.id });
      for (const a of animals) if (a.state !== 'dead' && !TYPES[a.type].fly && near(a, 9)) damage(a, p, 1, 3.5);
    } else if (m.t === 'punch' && p.cls === 'benjamin') {
      broadcast({ t: 'punch', by: p.id });
      const a = animals[m.id | 0];
      if (Number.isInteger(m.id) && a && !TYPES[a.type].fly && near(a, 4.5)) damage(a, p, 3, 2);
    } else if (m.t === 'start') {
      if (phase !== 'play') startRound(p);
    }
  };
});

setInterval(() => {
  tick(.05);
  const b = Buffer.from(JSON.stringify(snapshot()));
  for (const p of players.values()) p.conn.frame(b);
}, 50);

function lanIPs() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) for (const n of list || []) if (n.family === 'IPv4' && !n.internal) out.push(n.address);
  return out;
}
server.on('error', e => {
  if (e.code === 'EADDRINUSE') console.log(`\n  A porta ${PORT} já está em uso. O jogo já está aberto em outra janela?\n`);
  else console.log(e);
});
ensureThree().then(ensureTextures).then(() => server.listen(PORT, '0.0.0.0', () => {
  console.log('\n  ==============================================');
  console.log('     CAÇADORES DA FLORESTA — servidor ligado!');
  console.log('  ==============================================\n');
  console.log('  Nos tablets e celulares (mesmo Wi-Fi), abra no navegador:\n');
  for (const ip of lanIPs()) console.log(`      http://${ip}:${PORT}`);
  console.log(`\n  Neste computador: http://localhost:${PORT}`);
  console.log('\n  Deixe esta janela aberta enquanto jogam. Para desligar: feche a janela ou aperte Ctrl+C.\n');
}));
