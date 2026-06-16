import express from 'express';
import dotenv from 'dotenv';
import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import chokidar from 'chokidar';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
dotenv.config({ path: path.join(ROOT, '.env') });

const WORKSPACE = path.join(ROOT, 'workspace');
const PORT = parseInt(process.env.BACKEND_PORT || '4000', 10);
const API_KEY = process.env.LIVEAVATAR_API_KEY;
const AVATAR_ID = process.env.LIVEAVATAR_AVATAR_ID;
const VOICE_ID = process.env.LIVEAVATAR_VOICE_ID || undefined;
const SANDBOX = process.env.LIVEAVATAR_SANDBOX === 'true';
const API_BASE = 'https://api.liveavatar.com';

if (!API_KEY) {
  console.error('Missing LIVEAVATAR_API_KEY in .env');
  process.exit(1);
}

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use('/workspace', express.static(WORKSPACE));

const sseClients = new Set();

app.get('/api/events', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive'
  });
  res.write('retry: 2000\n\n');
  sseClients.add(res);
  req.on('close', () => sseClients.delete(res));
});

function broadcast(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const c of sseClients) {
    try { c.write(msg); } catch {}
  }
}

async function laFetch(p, options = {}) {
  const res = await fetch(`${API_BASE}${p}`, {
    ...options,
    headers: {
      'X-API-KEY': API_KEY,
      'Content-Type': 'application/json',
      ...(options.headers || {})
    }
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`LiveAvatar ${p} ${res.status}: ${body}`);
  }
  return res.json();
}

const CONTEXT_NAME = 'Hyperframes Studio v2';

let cachedContextId = null;
async function getOrCreateContext() {
  if (cachedContextId) return cachedContextId;

  let page = 1;
  while (true) {
    const list = await laFetch(`/v1/contexts?page=${page}&page_size=50`);
    const hit = list.data.results.find((c) => c.name === CONTEXT_NAME);
    if (hit) {
      cachedContextId = hit.id;
      console.log('Reusing context:', cachedContextId);
      return cachedContextId;
    }
    if (!list.data.next) break;
    page += 1;
  }

  const r = await laFetch('/v1/contexts', {
    method: 'POST',
    body: JSON.stringify({
      name: CONTEXT_NAME,
      prompt:
        'You are a friendly creative companion in a motion-graphics studio. A separate system ' +
        'decides whether to generate visuals and announces it out loud itself — you must NEVER ' +
        'claim that you are creating, generating, sketching, designing, or working on anything, ' +
        'and never say things like "on it" or "give me a moment". When the user asks for a ' +
        'visual or animation, give only a short neutral reaction to the idea (under 8 words, ' +
        'e.g. "Ooh, fun idea." or "Nice one."). For other conversation, reply naturally in one ' +
        'short sentence.',
      opening_text: "Hey! Tell me what to animate and I'll bring it to life."
    })
  });
  cachedContextId = r.data.id;
  console.log('Context:', cachedContextId);
  return cachedContextId;
}

app.post('/api/session', async (req, res) => {
  try {
    const contextId = await getOrCreateContext();
    const persona = { context_id: contextId, language: 'en' };
    if (VOICE_ID) persona.voice_id = VOICE_ID;
    const payload = { mode: 'FULL', avatar_id: AVATAR_ID, avatar_persona: persona };
    if (SANDBOX) payload.is_sandbox = true;
    const r = await laFetch('/v1/sessions/token', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    res.json({
      session_id: r.data.session_id,
      session_token: r.data.session_token
    });
  } catch (err) {
    console.error('session failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/keep-alive', async (req, res) => {
  const { session_token } = req.body;
  try {
    const r = await fetch(`${API_BASE}/v1/sessions/keep-alive`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${session_token}` }
    });
    res.json({ ok: r.ok });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/stop', async (req, res) => {
  const { session_token } = req.body;
  try {
    await fetch(`${API_BASE}/v1/sessions/stop`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${session_token}` }
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

let currentJob = null;

function cancelCurrentJob(reason) {
  if (!currentJob) return;
  const { jobId, child, watcher } = currentJob;
  child.wasCancelled = true;
  try { child.kill('SIGTERM'); } catch {}
  setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 1500);
  watcher.close().catch(() => {});
  broadcast('hyperframes_cancelled', { jobId, reason });
  currentJob = null;
}

async function spawnGenerator(prompt) {
  cancelCurrentJob('superseded');

  const jobId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const jobDir = path.join(WORKSPACE, jobId);
  await mkdir(jobDir, { recursive: true });

  const fullPrompt =
    `Use the hyperframes skill to create the following motion graphic composition: "${prompt}"\n\n` +
    `Constraints:\n` +
    `- Save the final HTML composition to a file named "composition.html" in the current directory.\n` +
    `- Use a transparent background so the composition can be overlaid on top of a video.\n` +
    `- Keep total duration under 8 seconds.\n` +
    `- Make it visually striking and self-contained (inline CSS and JS).\n` +
    `- Do NOT open a browser or run a preview server. Just write the HTML file and stop.`;

  const child = spawn(
    'claude',
    [
      '-p',
      '--model', 'claude-fable-5',
      '--permission-mode', 'acceptEdits',
      '--output-format', 'stream-json',
      '--verbose',
      fullPrompt
    ],
    { cwd: jobDir, env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'] }
  );

  let stderr = '';
  let stdoutBuf = '';

  function summarize(event) {
    if (!event || typeof event !== 'object') return null;
    if (event.type === 'system' && event.subtype === 'init') {
      return { kind: 'init', text: `started (session ${(event.session_id || '').slice(0, 8)})` };
    }
    if (event.type === 'assistant' && event.message?.content) {
      for (const c of event.message.content) {
        if (c.type === 'tool_use') {
          const name = c.name;
          let target = '';
          if (c.input) {
            if (c.input.file_path) target = path.basename(c.input.file_path);
            else if (c.input.command) target = String(c.input.command).slice(0, 80);
            else if (c.input.pattern) target = String(c.input.pattern).slice(0, 80);
            else if (c.input.description) target = String(c.input.description).slice(0, 80);
          }
          return { kind: 'tool', text: target ? `${name} ${target}` : name };
        }
        if (c.type === 'text' && c.text) {
          const t = c.text.replace(/\s+/g, ' ').trim();
          if (t) return { kind: 'thought', text: t.slice(0, 140) };
        }
      }
    }
    if (event.type === 'result') {
      const dur = event.duration_ms ? `${Math.round(event.duration_ms / 1000)}s` : '?s';
      const status = event.subtype || (event.is_error ? 'error' : 'success');
      return { kind: 'result', text: `done in ${dur} (${status})` };
    }
    return null;
  }

  child.stdout.on('data', (d) => {
    stdoutBuf += d.toString();
    let nl;
    while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (!line) continue;
      try {
        const event = JSON.parse(line);
        const s = summarize(event);
        if (s) {
          broadcast('hyperframes_progress', { jobId, ...s });
          process.stdout.write(`[${jobId} ${s.kind}] ${s.text}\n`);
        }
      } catch {
        // not JSON — Claude prelude or other; ignore
      }
    }
  });
  child.stderr.on('data', (d) => { stderr += d.toString(); process.stderr.write(`[${jobId} err] ${d}`); });

  const watcher = chokidar.watch(jobDir, { ignoreInitial: true, depth: 2 });
  let firedReady = false;
  watcher.on('add', (filePath) => {
    if (firedReady) return;
    if (path.basename(filePath) === 'composition.html') {
      firedReady = true;
      const url = `/workspace/${jobId}/composition.html`;
      broadcast('hyperframes_ready', { jobId, url, prompt });
      setTimeout(() => watcher.close().catch(() => {}), 500);
    }
  });

  child.on('exit', (code, signal) => {
    if (currentJob && currentJob.jobId === jobId) currentJob = null;
    if (!firedReady && !child.wasCancelled && code !== 0 && signal !== 'SIGTERM' && signal !== 'SIGKILL') {
      broadcast('hyperframes_error', { jobId, code, stderr: stderr.slice(-2000) });
    }
    setTimeout(() => watcher.close().catch(() => {}), 1500);
  });

  currentJob = { jobId, child, watcher };
  broadcast('hyperframes_started', { jobId, prompt });
  return jobId;
}

app.post('/api/generate', async (req, res) => {
  const { prompt } = req.body;
  if (!prompt || typeof prompt !== 'string') {
    return res.status(400).json({ error: 'prompt required' });
  }
  const jobId = await spawnGenerator(prompt);
  res.json({ jobId });
});

const TURN_HISTORY_LIMIT = 5;
const FLUSH_DEBOUNCE_MS = 3000;

const conversationHistory = [];
let utteranceBuffer = [];
let flushTimer = null;
let lastDecision = null;

function buildClassifierPrompt(combinedUtterance) {
  let historyBlock = '';
  if (conversationHistory.length) {
    historyBlock =
      `Recent conversation context (for understanding refinements vs. new requests):\n` +
      conversationHistory
        .map((t, i) => {
          const tag = t.decision.intent === 'generate' ? `→ GENERATED: "${t.decision.prompt}"` : `→ chat`;
          return `${i + 1}. user: "${t.text}"  ${tag}`;
        })
        .join('\n') +
      '\n\n';
  }

  return (
    `You decide whether the LATEST user turn is a request to generate a motion graphic right now.\n\n` +
    `A "generation request" = user wants a visual/animated piece shown (titles, kinetic typography, ` +
    `overlays, transitions, scenes, mascots, characters). NOT casual chat, definitions, or generic questions.\n\n` +
    `IMPORTANT: turns are raw speech-recognition transcripts and are often garbled — brand names ` +
    `and unusual words get mangled into similar-sounding fragments (e.g. "HeyGen orb" may appear ` +
    `as "hey gents or be", "GSAP" as "jee sap"). If the turn contains a creation verb (animate, ` +
    `make, show, draw, create, design...) aimed at something visual, treat it as a generation ` +
    `request even if other words look like nonsense: reconstruct the most plausible intended ` +
    `subject phonetically and write the brief from that.\n\n` +
    `If the user is REFINING a recent generated piece (e.g., "make it red", "slower please", ` +
    `"add a glow"), respond with intent="generate" and a new combined prompt that includes the ` +
    `prior brief + the refinement.\n\n` +
    `${historyBlock}` +
    `Latest user turn: """${combinedUtterance.replace(/"""/g, '\\"\\"\\"')}"""\n\n` +
    `Reply with VALID JSON ONLY (no prose, no markdown), one of:\n` +
    `  {"intent":"generate","prompt":"<concise creative brief, 1 sentence>"}\n` +
    `  {"intent":"chat"}`
  );
}

function classifyTurn(combinedUtterance, timeoutMs = 25000) {
  return new Promise((resolve) => {
    const child = spawn(
      'claude',
      ['-p', '--model', 'haiku', buildClassifierPrompt(combinedUtterance)],
      { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env } }
    );
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      resolve({ intent: 'chat', reason: 'timeout' });
    }, timeoutMs);
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        return resolve({ intent: 'chat', reason: `exit ${code}: ${err.slice(-200)}` });
      }
      const match = out.match(/\{[\s\S]*\}/);
      if (!match) return resolve({ intent: 'chat', reason: 'no_json' });
      try {
        const parsed = JSON.parse(match[0]);
        if (parsed.intent === 'generate' && typeof parsed.prompt === 'string') {
          resolve({ intent: 'generate', prompt: parsed.prompt });
        } else {
          resolve({ intent: 'chat' });
        }
      } catch {
        resolve({ intent: 'chat', reason: 'parse_error' });
      }
    });
  });
}

async function flushTurn(reason) {
  clearTimeout(flushTimer);
  flushTimer = null;
  if (utteranceBuffer.length === 0) return;
  const combined = utteranceBuffer.join(' ').replace(/\s+/g, ' ').trim();
  utteranceBuffer = [];
  if (combined.length < 2) return;

  broadcast('classify_started', { text: combined, reason });
  const decision = await classifyTurn(combined);
  lastDecision = decision;
  broadcast('classify_decision', { ...decision, turn: combined });

  conversationHistory.push({ text: combined, decision });
  while (conversationHistory.length > TURN_HISTORY_LIMIT) conversationHistory.shift();

  if (decision.intent === 'generate') {
    await spawnGenerator(decision.prompt);
  }
}

function appendUtterance(text) {
  const t = text.trim();
  if (!t) return;
  utteranceBuffer.push(t);
  clearTimeout(flushTimer);
  flushTimer = setTimeout(() => flushTurn('debounce'), FLUSH_DEBOUNCE_MS);
}

app.post('/api/classify', (req, res) => {
  const { text, flush } = req.body;
  if (text && typeof text === 'string') appendUtterance(text);
  if (flush) flushTurn('speak_ended');
  res.json({ buffered: utteranceBuffer.length });
});

app.post('/api/conversation/reset', (req, res) => {
  conversationHistory.length = 0;
  utteranceBuffer = [];
  clearTimeout(flushTimer);
  flushTimer = null;
  lastDecision = null;
  broadcast('conversation_reset', {});
  res.json({ ok: true });
});

app.get('/api/health', (req, res) => res.json({ ok: true }));

app.get('/api/list-compositions', (req, res) => {
  const dirs = readdirSync(WORKSPACE).filter((d) => {
    return existsSync(path.join(WORKSPACE, d, 'composition.html'));
  }).sort();
  const latest = dirs.length ? `/workspace/${dirs[dirs.length - 1]}/composition.html` : null;
  res.json({ latest, all: dirs.map((d) => `/workspace/${d}/composition.html`) });
});

import { readdirSync, existsSync } from 'node:fs';

const seenCompositions = new Set();
if (existsSync(WORKSPACE)) {
  for (const entry of readdirSync(WORKSPACE)) {
    const f = path.join(WORKSPACE, entry, 'composition.html');
    if (existsSync(f)) seenCompositions.add(f);
  }
}

const globalWatcher = chokidar.watch(WORKSPACE, { ignoreInitial: true, depth: 2 });
globalWatcher.on('add', (filePath) => {
  if (path.basename(filePath) !== 'composition.html') return;
  if (seenCompositions.has(filePath)) return;
  seenCompositions.add(filePath);
  const rel = path.relative(WORKSPACE, filePath);
  const jobId = rel.split(path.sep)[0];
  const url = `/workspace/${jobId}/composition.html`;
  broadcast('hyperframes_ready', { jobId, url, recovered: true });
  console.log(`Recovered composition: ${rel}`);
});

app.listen(PORT, () => {
  console.log(`Backend on http://localhost:${PORT}`);
  console.log(`Avatar: ${AVATAR_ID}  Sandbox: ${SANDBOX}`);
});
