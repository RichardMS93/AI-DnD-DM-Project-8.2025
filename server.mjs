// ---- server.mjs (with voice picker + rooms + Socket.IO + Campaigns + Animaze bridge) ----
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load .env next to this file (works in dev & packaged)
dotenv.config({ path: path.join(__dirname, '.env') });

// --- ENV after dotenv ---
const ROOM_PIN = process.env.ROOM_PIN || '';  // set in .env on the public server

import express from 'express';
import cors from 'cors';
import OpenAI from 'openai';

// --- A) HTTP server + Socket.IO host (share port 3000) ---
import http from 'http';
import { Server as SocketIOServer } from 'socket.io';

// --- fs for campaigns persistence ---
import fs from 'node:fs';

// --- Animaze WS client ---
import WebSocket from 'ws';

console.log('[server] __dirname =', __dirname);
console.log('[server] PORT =', process.env.PORT || 3000);
console.log('[server] OPENAI key present =', Boolean(process.env.OPENAI_API_KEY));

const app = express();

/* ===============================
 * 1A) trust proxy + 1B) tightened CORS
 * =============================== */
app.set('trust proxy', 1);

// Read public origin(s) from env (comma-separated ok)
const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL || '';   // e.g. "https://your-app.onrender.com"
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || PUBLIC_BASE_URL || '')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);

// CORS: allow same-origin (no Origin header) + explicit allowlist when provided
app.use(cors({
  origin: (origin, cb) => {
    if (!origin) return cb(null, true); // same-origin, curl, etc.
    if (!ALLOWED_ORIGINS.length) return cb(null, true); // open if unset
    return cb(null, ALLOWED_ORIGINS.includes(origin));
  }
}));

app.use(express.json({ limit: '2mb' }));

/* ===============================
 * 1B) local-only guard (helpers)
 * =============================== */
function isLocal(req) {
  // Normalize IPv4-mapped IPv6 and common localhost forms
  const ip = (req.ip || req.connection?.remoteAddress || '').replace('::ffff:', '');
  return ip === '127.0.0.1' || ip === '::1' || req.hostname === 'localhost';
}
function requireLocal(req, res, next) {
  if (isLocal(req)) return next();
  return res.status(403).json({ error: 'Local access only' });
}

// Serve frontend
app.use(express.static(path.join(__dirname, 'public')));

// Health
app.get('/ping', (_req, res) => res.send('ok'));

// ===== Voices =====
const ALLOWED_VOICES = ['alloy', 'verse', 'lumen', 'sage']; // add/remove as you like

app.get('/voices', (_req, res) => {
  res.json({
    voices: ALLOWED_VOICES,
    default: process.env.OPENAI_TTS_VOICE || 'alloy'
  });
});

// ===== Queue =====
const queue = [];

app.post('/enqueue', (req, res) => {
  const text = (req.body?.text || '').trim();
  if (!text) return res.status(400).json({ error: 'Missing text' });
  queue.push(text);
  return res.json({ ok: true, size: queue.length });
});

app.get('/dequeue', (_req, res) => {
  if (queue.length === 0) return res.json({ text: null });
  return res.json({ text: queue.shift() });
});

// ===== OpenAI client (lazy) =====
let openaiClient = null;
function getOpenAI() {
  if (!openaiClient) {
    const key = process.env.OPENAI_API_KEY || '';
    if (!key) {
      console.warn('[server] OPENAI_API_KEY missing; /speak and /chat will 500 until you set it.');
      return null;
    }
    openaiClient = new OpenAI({ apiKey: key });
  }
  return openaiClient;
}

/* ===============================
 * 1B) apply local-only guard for /speak and /animaze/*
 * =============================== */
app.use('/speak', requireLocal);
app.use('/animaze', requireLocal);

// ===== TTS =====
app.post('/speak', async (req, res) => {
  try {
    const text = (req.body?.text || '').trim();
    if (!text) return res.status(400).json({ error: 'Missing text' });

    const client = getOpenAI();
    if (!client) return res.status(500).json({ error: 'OPENAI_API_KEY missing' });

    // Use requested voice if valid, else default from .env, else first allowed
    const requestedVoice = (req.body?.voice || '').trim().toLowerCase();
    const envDefault = (process.env.OPENAI_TTS_VOICE || 'alloy').toLowerCase();
    const voice = ALLOWED_VOICES.includes(requestedVoice)
      ? requestedVoice
      : (ALLOWED_VOICES.includes(envDefault) ? envDefault : ALLOWED_VOICES[0]);

    const model = process.env.OPENAI_TTS_MODEL || 'gpt-4o-mini-tts';

    const speech = await client.audio.speech.create({
      model,
      voice,
      input: text,
      format: 'mp3'
    });

    const buf = Buffer.from(await speech.arrayBuffer());
    res.set('Content-Type', 'audio/mpeg');
    res.send(buf);
  } catch (e) {
    const status = e?.status || e?.response?.status;
    const data = e?.response?.data || e?.message;
    console.error('[server] TTS error:', status, data);
    res.status(500).json({ error: 'TTS failed', status, data });
  }
});

// --- Simple chat memory (single-session fallback) ---
const chatHistory = [
  { role: 'system', content: 'You are an AI Dungeon Master. Keep replies concise unless asked for detail.' }
];

// POST /chat { user: "text" } -> { text: "assistant reply" }
app.post('/chat', async (req, res) => {
  try {
    const userText = (req.body?.user || '').trim();
    if (!userText) return res.status(400).json({ error: 'Missing user text' });

    const client = getOpenAI();
    if (!client) return res.status(500).json({ error: 'OPENAI_API_KEY missing' });

    chatHistory.push({ role: 'user', content: userText });

    const result = await client.chat.completions.create({
      model: process.env.OPENAI_TEXT_MODEL || 'gpt-4o-mini',
      messages: chatHistory,
      temperature: 0.7
    });

    const reply = result.choices?.[0]?.message?.content?.trim() || '(no reply)';
    chatHistory.push({ role: 'assistant', content: reply });

    res.json({ text: reply });
  } catch (e) {
    console.error('[server] /chat error:', e?.response?.data || e.message);
    res.status(500).json({ error: 'chat failed' });
  }
});

// ======= Campaigns (allow-list of ChatGPT chat URLs) =======
const CAMPAIGNS_PATH = path.join(__dirname, 'campaigns.json');
let campaigns = new Map();      // name -> { name, urls: string[] }
let selectedCampaign = null;

function loadCampaigns() {
  try {
    const raw = fs.readFileSync(CAMPAIGNS_PATH, 'utf8');
    const data = JSON.parse(raw);
    campaigns = new Map((data.campaigns || []).map(c => [c.name, { name: c.name, urls: c.urls || [] }]));
    selectedCampaign = data.selected || null;
    console.log('[camp] loaded', campaigns.size, 'campaigns; selected =', selectedCampaign);
  } catch (_) {
    console.log('[camp] no campaigns.json yet (will create on save)');
  }
}
function saveCampaigns() {
  const data = {
    selected: selectedCampaign,
    campaigns: Array.from(campaigns.values())
  };
  fs.writeFileSync(CAMPAIGNS_PATH, JSON.stringify(data, null, 2));
}
loadCampaigns();

// List campaigns (light list + full list for convenience)
app.get('/campaigns', (_req, res) => {
  const list = Array.from(campaigns.values()).map(c => ({ name: c.name, count: c.urls.length }));
  res.json({
    selected: selectedCampaign,
    campaigns: list,
    campaigns_full: Array.from(campaigns.values()) // includes URLs
  });
});

// Create/update a campaign
// body: { name: string, urlsText?: string, urls?: string[] }
app.post('/campaigns', (req, res) => {
  const name = (req.body?.name || '').trim();
  let urls = req.body?.urls;
  const urlsText = req.body?.urlsText;
  if (!name) return res.status(400).json({ error: 'Missing name' });

  if (!urls && typeof urlsText === 'string') {
    urls = urlsText
      .split(/\r?\n/)
      .map(s => s.trim())
      .filter(Boolean);
  }
  urls = Array.isArray(urls) ? urls : [];

  campaigns.set(name, { name, urls });
  if (!selectedCampaign) selectedCampaign = name;
  saveCampaigns();

  res.json({ ok: true, campaign: { name, urls } });
});

// Select a campaign
// body: { name: string }
app.put('/campaigns/select', (req, res) => {
  const name = (req.body?.name || '').trim();
  if (!campaigns.has(name)) return res.status(404).json({ error: 'Unknown campaign' });
  selectedCampaign = name;
  saveCampaigns();
  res.json({ ok: true, selected: selectedCampaign });
});

// Delete a campaign
app.delete('/campaigns/:name', (req, res) => {
  const name = (req.params.name || '').trim();
  if (!campaigns.has(name)) return res.status(404).json({ error: 'Unknown campaign' });
  campaigns.delete(name);
  if (selectedCampaign === name) {
    selectedCampaign = campaigns.size ? Array.from(campaigns.keys())[0] : null;
  }
  saveCampaigns();
  res.json({ ok: true, selected: selectedCampaign });
});

// For the extension: which URLs are allowed right now?
app.get('/allowed-urls', (_req, res) => {
  const c = selectedCampaign ? campaigns.get(selectedCampaign) : null;
  res.json({
    name: selectedCampaign || null,
    urls: c ? c.urls : []
  });
});

// ===== B) Multiplayer Room State =====
/**
 * rooms: Map<roomName, {
 *   players: Map<socketId, { name, ready, action }>,
 *   history: Array<{ role: 'system'|'user'|'assistant', content: string }>
 * }>
 */
const rooms = new Map();

function makeSystemPrompt() {
  return 'You are an AI Dungeon Master. Respond concisely, narratively, and fairly. Use second person for players.';
}

function getRoom(roomName) {
  if (!rooms.has(roomName)) {
    rooms.set(roomName, {
      players: new Map(),
      history: [{ role: 'system', content: makeSystemPrompt() }]
    });
  }
  return rooms.get(roomName);
}

function serializeState(room) {
  return {
    players: Array.from(room.players.values()).map(p => ({
      name: p.name, ready: p.ready, action: p.action || ''
    }))
  };
}

function allReady(room) {
  const vals = Array.from(room.players.values());
  return vals.length > 0 && vals.every(p => p.ready && (p.action || '').trim().length > 0);
}

function combinedActions(room) {
  const lines = Array.from(room.players.values()).map(p => `${p.name}: ${p.action.trim()}`);
  return `The players declare their actions:\n${lines.join('\n')}\n\nDM: Resolve these actions in order, clarify conflicts, and describe outcomes.`;
}

// ===== C) Per-room DM reply helper =====
async function dmReply(roomName, userText) {
  const client = getOpenAI();
  if (!client) throw new Error('OPENAI_API_KEY missing');

  const room = getRoom(roomName);
  room.history.push({ role: 'user', content: userText });

  const result = await client.chat.completions.create({
    model: process.env.OPENAI_TEXT_MODEL || 'gpt-4o-mini',
    messages: room.history,
    temperature: 0.7
  });

  const reply = result.choices?.[0]?.message?.content?.trim() || '(no reply)';
  room.history.push({ role: 'assistant', content: reply });
  return reply;
}

// --- A) Create a single HTTP server (Express + Socket.IO share port) ---
const port = process.env.PORT || 3000;
const httpServer = http.createServer(app);

/* ===============================
 * 1C) Socket.IO CORS tightening
 * =============================== */
const io = new SocketIOServer(httpServer, {
  cors: { origin: ALLOWED_ORIGINS.length ? ALLOWED_ORIGINS : true }
});

// --- D) Socket.IO events (players + spectator monitor) ---
const SPEAK_ROOM_REPLIES = true; // push DM replies into narrator queue so your app speaks them

io.on('connection', (socket) => {
  let joinedRoom = null;

  // Players join a room with a display name (+ optional PIN)
  socket.on('join', ({ room: roomName, name, pin }) => {
    if (!roomName || !name) return;

    // Enforce room PIN if set
    if (ROOM_PIN && pin !== ROOM_PIN) {
      io.to(socket.id).emit('msg', { role: 'system', text: 'Wrong PIN.' });
      return;
    }

    joinedRoom = roomName;
    socket.join(roomName);

    const room = getRoom(roomName);
    room.players.set(socket.id, { name: name.trim(), ready: false, action: '' });

    io.to(roomName).emit('state', serializeState(room));
  });

  // Player types/updates their action (not ready yet)
  socket.on('action', (text) => {
    if (!joinedRoom) return;
    const room = getRoom(joinedRoom);
    const p = room.players.get(socket.id);
    if (!p) return;
    p.action = (text || '').trim();
    p.ready = false;
    io.to(joinedRoom).emit('state', serializeState(room));
  });

  // Player marks Ready; if everyone is ready, combine and ask DM
  socket.on('ready', async () => {
    if (!joinedRoom) return;
    const room = getRoom(joinedRoom);
    const p = room.players.get(socket.id);
    if (!p) return;

    p.ready = true;
    io.to(joinedRoom).emit('state', serializeState(room));

    if (allReady(room)) {
      const prompt = combinedActions(room);
      io.to(joinedRoom).emit('msg', { role: 'system', text: 'All players ready. Resolving…' });

      try {
        const reply = await dmReply(joinedRoom, prompt);
        io.to(joinedRoom).emit('msg', { role: 'assistant', text: reply });

        // reset for next round
        for (const pl of room.players.values()) { pl.ready = false; pl.action = ''; }
        io.to(joinedRoom).emit('state', serializeState(room));

        if (SPEAK_ROOM_REPLIES) queue.push(reply); // narrator queue → your app speaks it
      } catch (e) {
        console.error('[server] dmReply error:', e?.response?.data || e.message);
        io.to(joinedRoom).emit('msg', { role: 'system', text: 'Error contacting DM.' });
      }
    }
  });

  // Player cancels ready
  socket.on('unready', () => {
    if (!joinedRoom) return;
    const room = getRoom(joinedRoom);
    const p = room.players.get(socket.id);
    if (!p) return;
    p.ready = false;
    io.to(joinedRoom).emit('state', serializeState(room));
  });

  // Optional: freeform say-to-DM outside ready cycle
  socket.on('say', async (text) => {
    if (!joinedRoom) return;
    const t = (text || '').trim();
    if (!t) return;
    io.to(joinedRoom).emit('msg', { role: 'user', text: t });

    try {
      const reply = await dmReply(joinedRoom, t);
      io.to(joinedRoom).emit('msg', { role: 'assistant', text: reply });
      if (SPEAK_ROOM_REPLIES) queue.push(reply);
    } catch (e) {
      io.to(joinedRoom).emit('msg', { role: 'system', text: 'Error contacting DM.' });
    }
  });

  // Spectator: let the Electron app (or any viewer) watch a room without being a player
  socket.on('spectate', ({ room: roomName }) => {
    if (!roomName) return;
    socket.join(roomName);

    const room = getRoom(roomName);

    // send current players/ready state
    io.to(socket.id).emit('state', serializeState(room));

    // send a short backscroll of recent convo (exclude system)
    const recent = (room.history || [])
      .filter(m => m.role !== 'system')
      .slice(-20)
      .map(m => ({ role: m.role === 'assistant' ? 'assistant' : 'user', text: m.content }));

    for (const m of recent) {
      io.to(socket.id).emit('msg', m);
    }
  });

  // Cleanup on disconnect
  socket.on('disconnect', () => {
    if (!joinedRoom) return;
    const room = getRoom(joinedRoom);
    room.players.delete(socket.id);
    io.to(joinedRoom).emit('state', serializeState(room));
    // optional: if (room.players.size === 0) rooms.delete(joinedRoom);
  });
});

// ===== Animaze WebSocket bridge =====
const ANIMAZE_URL = process.env.ANIMAZE_WS || 'ws://localhost:9000';

let animazeWS = null;
let animazeReady = false;

function connectAnimaze() {
  if (animazeWS && (animazeWS.readyState === WebSocket.OPEN || animazeWS.readyState === WebSocket.CONNECTING)) return;

  animazeWS = new WebSocket(ANIMAZE_URL);

  animazeWS.on('open', () => {
    animazeReady = true;
    console.log('[animaze] connected:', ANIMAZE_URL);
  });

  animazeWS.on('message', (_data) => {
    // Optional debug:
    // console.log('[animaze] <-', _data.toString());
  });

  animazeWS.on('close', () => {
    animazeReady = false;
    console.warn('[animaze] disconnected, retrying in 2s…');
    setTimeout(connectAnimaze, 2000);
  });

  animazeWS.on('error', (err) => {
    animazeReady = false;
    console.error('[animaze] error:', err.message);
  });
}

function sendAnimaze(actionObj) {
  return new Promise((resolve, reject) => {
    if (!animazeReady) return reject(new Error('Animaze WS not connected'));
    try {
      const msg = JSON.stringify(actionObj);
      // console.log('[animaze] ->', msg);
      animazeWS.send(msg, (err) => (err ? reject(err) : resolve(true)));
    } catch (e) {
      reject(e);
    }
  });
}

// One-shot collector for an action response (simple dev helper)
function collectOnce(expectAction, timeoutMs = 1500) {
  return new Promise((resolve) => {
    let done = false;
    const onMsg = (data) => {
      try {
        const obj = JSON.parse(data.toString());
        if (obj?.action === expectAction && !done) {
          done = true;
          animazeWS?.off('message', onMsg);
          resolve(obj);
        }
      } catch (_) {}
    };
    animazeWS?.on('message', onMsg);
    setTimeout(() => {
      if (!done) {
        animazeWS?.off('message', onMsg);
        resolve(null);
      }
    }, timeoutMs);
  });
}

// connect on boot
connectAnimaze();

// Minimal HTTP endpoints to control Animaze
app.get('/animaze/avatars', async (_req, res) => {
  try {
    await sendAnimaze({ action: 'GetAvatars' });
    const list = await collectOnce('GetAvatars', 1500);
    res.json({ avatars: list?.avatars || [] });
  } catch (e) {
    res.status(500).json({ error: 'GetAvatars failed', detail: e.message });
  }
});

app.get('/animaze/scenes', async (_req, res) => {
  try {
    await sendAnimaze({ action: 'GetScenes' });
    const list = await collectOnce('GetScenes', 1500);
    res.json({ scenes: list?.scenes || [] });
  } catch (e) {
    res.status(500).json({ error: 'GetScenes failed', detail: e.message });
  }
});

app.get('/animaze/emotes', async (_req, res) => {
  try {
    await sendAnimaze({ action: 'GetEmotes' });
    const list = await collectOnce('GetEmotes', 1500);
    // some builds return array of {itemName: "..."}; normalize to strings
    const names = Array.isArray(list?.emotes) ? list.emotes.map(e => e.itemName || e) : [];
    res.json({ emotes: names });
  } catch (e) {
    res.status(500).json({ error: 'GetEmotes failed', detail: e.message });
  }
});

app.post('/animaze/loadAvatar', async (req, res) => {
  const name = (req.body?.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Missing name' });
  try {
    await sendAnimaze({ action: 'LoadAvatar', name });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'LoadAvatar failed', detail: e.message });
  }
});

app.post('/animaze/loadScene', async (req, res) => {
  const name = (req.body?.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Missing name' });
  try {
    await sendAnimaze({ action: 'LoadScene', name });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'LoadScene failed', detail: e.message });
  }
});

app.post('/animaze/emote', async (req, res) => {
  const itemName = (req.body?.itemName || '').trim();
  if (!itemName) return res.status(400).json({ error: 'Missing itemName' });
  try {
    await sendAnimaze({ action: 'TriggerEmote', itemName });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'TriggerEmote failed', detail: e.message });
  }
});

app.post('/animaze/broadcast', async (req, res) => {
  const toggle = Boolean(req.body?.toggle);
  try {
    await sendAnimaze({ action: 'Broadcast', toggle });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'Broadcast failed', detail: e.message });
  }
});

// Simple Animaze ping so the UI can show a status badge
app.get('/animaze/ping', (_req, res) => {
  res.json({ ok: animazeReady });
});

// Start server last
httpServer.listen(port, () => console.log('[server] listening on', port));
