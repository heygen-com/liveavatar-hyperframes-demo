import { LiveAvatarSession, SessionEvent, AgentEventsEnum } from '@heygen/liveavatar-web-sdk';
import '@hyperframes/player';

const $video = document.getElementById('avatar-video');
const $overlay = document.getElementById('overlay');
const $placeholder = document.getElementById('placeholder');
const $start = document.getElementById('start-btn');
const $stop = document.getElementById('stop-btn');
const $log = document.getElementById('log');
const $status = document.getElementById('status');
const $statusText = document.getElementById('status-text');

function setStatus(state, label) {
  $status.dataset.state = state;
  $statusText.textContent = label || state;
}

// Debug indicator — shows which overlay element type is actually in the DOM
const $debug = document.createElement('div');
$debug.id = 'debug-indicator';
$debug.style.cssText = 'position:fixed;top:8px;left:8px;background:#000a;color:#0f0;padding:4px 8px;border-radius:4px;font:11px ui-monospace,monospace;z-index:9999;pointer-events:none;';
document.body.appendChild($debug);
function updateDebug(extra = '') {
  const rect = $overlay.getBoundingClientRect();
  const cs = getComputedStyle($overlay);
  $debug.textContent =
    `overlay: ${$overlay.tagName} | ` +
    `size ${Math.round(rect.width)}×${Math.round(rect.height)} | ` +
    `opacity ${cs.opacity} | ` +
    `src ${($overlay.getAttribute('src') || '∅').slice(-40)}` +
    (extra ? ` | ${extra}` : '');
}
updateDebug('init');
setInterval(updateDebug, 1000);

let session = null;
let sessionToken = null;
let keepAliveTimer = null;

function log(kind, text) {
  const p = document.createElement('p');
  p.className = kind;
  p.textContent = text;
  $log.prepend(p);
}

const events = new EventSource('/api/events');
events.addEventListener('classify_started', (e) => {
  const { text, reason } = JSON.parse(e.data);
  log('system', `[classify ${reason}] "${text}"`);
});
events.addEventListener('classify_decision', (e) => {
  const d = JSON.parse(e.data);
  if (d.intent === 'generate') {
    log('system', `[intent: generate] → "${d.prompt}"`);
    try { session?.repeat?.("On it — generating that now. It'll appear in a moment."); } catch {}
  } else {
    log('system', `[intent: chat]${d.reason ? ` (${d.reason})` : ''}`);
  }
});
events.addEventListener('conversation_reset', () => log('system', '[history cleared]'));
events.addEventListener('hyperframes_started', (e) => {
  const { jobId, prompt } = JSON.parse(e.data);
  log('system', `[generation started] ${jobId}: "${prompt}"`);
  if (session) setStatus('generating');
});
events.addEventListener('hyperframes_progress', (e) => {
  const { kind, text } = JSON.parse(e.data);
  log('progress', `· ${kind}: ${text}`);
});
events.addEventListener('hyperframes_cancelled', (e) => {
  const { jobId, reason } = JSON.parse(e.data);
  log('system', `[cancelled] ${jobId} (${reason})`);
  if (session) setStatus('live');
});
let lastReadyUrl = null;
events.addEventListener('hyperframes_ready', (e) => {
  const { url, prompt } = JSON.parse(e.data);
  if (url === lastReadyUrl) return;
  lastReadyUrl = url;
  log('system', `[overlay ready] ${prompt ? `"${prompt}" → ` : ''}${url}`);
  $overlay.setAttribute('src', url + `?t=${Date.now()}`);
  $overlay.classList.add('visible');
  updateDebug('READY-FIRED');
  if (session) {
    setStatus('live');
    try { session.repeat?.('Here it is!'); } catch {}
  }
});
events.addEventListener('hyperframes_error', (e) => {
  const { code, stderr } = JSON.parse(e.data);
  log('error', `[generation failed] exit ${code}: ${(stderr || '').slice(0, 200)}`);
  if (session) setStatus('live');
});

async function sendTranscript(text, flush = false) {
  try {
    await fetch('/api/classify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, flush })
    });
  } catch (err) {
    log('error', `classify failed: ${err.message}`);
  }
}

$start.addEventListener('click', async () => {
  $start.disabled = true;
  setStatus('connecting');
  try {
    const resp = await fetch('/api/session', { method: 'POST' });
    if (!resp.ok) throw new Error(`session http ${resp.status}: ${await resp.text()}`);
    const { session_token } = await resp.json();
    sessionToken = session_token;
    log('system', 'session token received');

    session = new LiveAvatarSession(session_token);

    session.on(SessionEvent.SESSION_STREAM_READY, () => {
      session.attach($video);
      $placeholder.classList.add('hidden');
      $stop.disabled = false;
      setStatus('live');
      log('system', 'avatar stream ready');
    });

    session.on(SessionEvent.SESSION_DISCONNECTED, (reason) => {
      log('error', `disconnected: ${reason}`);
      setStatus('error', 'disconnected');
    });

    session.on(AgentEventsEnum.USER_TRANSCRIPTION, (e) => {
      const text = e?.text || '';
      if (!text) return;
      log('user', `you: ${text}`);
      sendTranscript(text, false);
    });

    session.on(AgentEventsEnum.USER_SPEAK_ENDED, () => {
      sendTranscript('', true);
    });

    session.on(AgentEventsEnum.AVATAR_TRANSCRIPTION, (e) => {
      const text = e?.text || '';
      if (text) log('avatar', `avatar: ${text}`);
    });

    session.on(AgentEventsEnum.SESSION_STOPPED, (e) => {
      log('system', `session stopped: ${e?.stop_reason || ''}`);
    });

    await session.start();
    await session.voiceChat.start();
    log('system', 'voice chat started');

    keepAliveTimer = setInterval(() => {
      fetch('/api/keep-alive', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session_token: sessionToken })
      });
    }, 120000);
  } catch (err) {
    log('error', `start failed: ${err.message}`);
    setStatus('error');
    $start.disabled = false;
  }
});

$stop.addEventListener('click', async () => {
  clearInterval(keepAliveTimer);
  try { await session?.stop?.(); } catch {}
  try {
    await fetch('/api/stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_token: sessionToken })
    });
  } catch {}
  $overlay.classList.remove('visible');
  $overlay.src = '';
  $placeholder.classList.remove('hidden');
  $stop.disabled = true;
  $start.disabled = false;
  setStatus('idle');
});
