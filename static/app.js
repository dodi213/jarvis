"use strict";

// ---------- session ----------
function getSessionId() {
  try {
    let id = localStorage.getItem("dodi-session");
    if (!id) { id = crypto.randomUUID(); localStorage.setItem("dodi-session", id); }
    return id;
  } catch { return crypto.randomUUID(); }
}
let sessionId = getSessionId();

const $ = (id) => document.getElementById(id);
const logEl = $("log"), stateEl = $("state"), toolChip = $("tool-chip");
const input = $("input"), micBtn = $("mic"), wakeBox = $("wake"), voiceBox = $("voice"), stopBtn = $("stop"), smartBox = $("smart");

// Wake word. Speech recognition often mishears "Dodi", so accept close spellings.
const WAKE = "(?:hey\\s+)?(?:dodi|dody|dodie|dodee|doddy|doddie|dotty|doti|duty|dirty|judy|dudy|doody|dodi's)";
const WAKE_RE = new RegExp(`\\b${WAKE}\\b`, "i");
const WAKE_CMD_RE = new RegExp(`\\b${WAKE}\\b[,.!?]?\\s*(.*)$`, "i");
const STOP_RE = /^\s*(?:stop|shut up|enough|quiet|be quiet|cancel|never ?mind|ok(?:ay)? stop|that's enough)\b/i;

// ---------- state ----------
let state = "idle"; // idle | listening | thinking | speaking
const STATE_LABEL = { idle: "STANDBY", listening: "LISTENING", thinking: "PROCESSING", speaking: "SPEAKING" };
function setState(s) {
  state = s; stateEl.textContent = STATE_LABEL[s];
  stopBtn.hidden = !(s === "speaking" || s === "thinking");
}

// ---------- clock + health ----------
setInterval(() => { $("clock").textContent = new Date().toLocaleTimeString(); }, 1000);

async function checkHealth() {
  const dot = $("link-dot"), txt = $("link-text");
  try {
    const h = await (await fetch("/api/health")).json();
    const ok = h.anthropic_key && h.elevenlabs_key;
    dot.className = "dot " + (ok ? "ok" : "bad");
    txt.textContent = ok ? "ONLINE" : (!h.anthropic_key ? "NO CLAUDE KEY" : "NO VOICE KEY");
    if (!h.elevenlabs_key) voiceBox.checked = false;
  } catch { dot.className = "dot bad"; txt.textContent = "OFFLINE"; }
}
checkHealth();

// ---------- transcript ----------
function addMsg(kind, text) {
  const el = document.createElement("div");
  el.className = "msg " + kind;
  const who = { user: "YOU", jarvis: "DODI", error: "SYSTEM" }[kind];
  el.innerHTML = `<div class="who">${who}</div><div class="body"></div>`;
  el.querySelector(".body").textContent = text;
  logEl.appendChild(el);
  logEl.scrollTop = logEl.scrollHeight;
  return el.querySelector(".body");
}

// ---------- audio / TTS queue ----------
let audioCtx, analyser, levelData, outGain, duckTimer = null;
// While you talk over DODI, its voice drops so you're easier to hear; it comes back if you stop.
function duck(on) {
  if (!outGain) return;
  if (on) {
    outGain.gain.setTargetAtTime(0.25, audioCtx.currentTime, 0.05);
    clearTimeout(duckTimer);
    duckTimer = setTimeout(() => duck(false), 2500);
  } else {
    outGain.gain.setTargetAtTime(1, audioCtx.currentTime, 0.15);
  }
}
function ensureAudio() {
  if (audioCtx) return;
  audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  analyser = audioCtx.createAnalyser();
  analyser.fftSize = 256;
  levelData = new Uint8Array(analyser.frequencyBinCount);
  outGain = audioCtx.createGain();
  analyser.connect(outGain);
  outGain.connect(audioCtx.destination);
}

let speechGen = 0;          // bump to cancel everything queued
let playChain = Promise.resolve();
let currentSource = null;
let pendingClips = 0;

// ---------- echo filter ----------
// The mic stays open while DODI talks, so it can hear its own voice from the speakers.
// Anything that mostly repeats what DODI just said is treated as echo and ignored.
let spokenLog = [];   // [{t, words:Set}]
const words = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}\s']/gu, " ").split(/\s+/).filter(Boolean);
function rememberSpoken(text) {
  const now = Date.now();
  spokenLog.push({ t: now, words: new Set(words(text)) });
  spokenLog = spokenLog.filter((s) => now - s.t < 30000);
}
function isEcho(text) {
  const w = words(text);
  if (!w.length) return true;
  const now = Date.now();
  const recent = new Set();
  for (const s of spokenLog) if (now - s.t < 30000) s.words.forEach((x) => recent.add(x));
  if (!recent.size) return false;
  const hits = w.filter((x) => recent.has(x)).length;
  return hits / w.length >= 0.6;
}

function cleanForSpeech(t) {
  return t.replace(/```[\s\S]*?```/g, " ")
          .replace(/https?:\/\/\S+/g, "the link")
          .replace(/[*_#`>|~]/g, "")
          .replace(/\[(.*?)\]\(.*?\)/g, "$1")
          .replace(/\s+/g, " ").trim();
}

function speak(text) {
  const clean = cleanForSpeech(text);
  if (!clean || !voiceBox.checked) return;
  rememberSpoken(clean);
  ensureAudio();
  const gen = speechGen;
  pendingClips++;
  // Fetch immediately (prefetch) but play in order.
  const bufferP = fetch("/api/tts", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: clean }),
  }).then(async (r) => {
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || `TTS ${r.status}`);
    return audioCtx.decodeAudioData(await r.arrayBuffer());
  });

  playChain = playChain.then(async () => {
    let buffer;
    try { buffer = await bufferP; }
    catch (e) { if (gen === speechGen) addMsg("error", "Voice: " + e.message); return; }
    if (gen !== speechGen) return;
    setState("speaking");
    await new Promise((resolve) => {
      const src = audioCtx.createBufferSource();
      src.buffer = buffer;
      src.connect(analyser);
      src.onended = resolve;
      currentSource = src;
      src.start();
    });
    currentSource = null;
  }).finally(() => {
    pendingClips--;
    if (pendingClips === 0) { lastReplyAt = Date.now(); quietSince = Date.now(); keepAwake(); }
    if (pendingClips === 0 && gen === speechGen && !busy) setState(listeningNow ? "listening" : "idle");
  });
}

function stopSpeaking() {
  speechGen++;
  clearTimeout(duckTimer);
  if (outGain) outGain.gain.setValueAtTime(1, audioCtx.currentTime);
  pendingClips = 0;
  playChain = Promise.resolve();
  if (currentSource) { try { currentSource.stop(); } catch {} currentSource = null; }
}

// ---------- activity panel (left) ----------
const activityEl = $("activity");
const ACT_LABEL = {
  web_search: ["⌕", "Web search"], get_current_time: ["◷", "Check time"],
  get_system_status: ["▤", "System status"], remember: ["✚", "Remember"],
  recall_memories: ["↺", "Recall memories"], open_website: ["↗", "Open website"],
  code_execution: ["</>", "Filter results"], deep_think: ["◈", "Deep think"],
  web_fetch: ["⇣", "Read page"],
};
const activityCards = new Map();

function activityDetail(name, input) {
  if (!input) return "";
  if (name === "web_search") return input.query ? `“${input.query}”` : "";
  if (name === "open_website") return input.url || "";
  if (name === "remember") return input.fact || input.memory || input.text || JSON.stringify(input);
  const vals = Object.values(input).filter((v) => typeof v === "string");
  return vals.join(" · ");
}

function activityStart(id, name) {
  if (!id || activityCards.has(id)) return;
  $("activity-empty")?.remove();
  const [icon, label] = ACT_LABEL[name] || ["⚙", name.replace(/_/g, " ")];
  const el = document.createElement("div");
  el.className = "act running";
  el.innerHTML = `<div class="act-head"><span class="act-icon"></span><span class="act-name"></span>
    <span class="act-time"></span></div><div class="act-detail"></div><div class="act-result"></div>`;
  el.querySelector(".act-icon").textContent = icon;
  el.querySelector(".act-name").textContent = label;
  el.querySelector(".act-time").textContent = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  activityEl.prepend(el);
  activityCards.set(id, el);
  while (activityEl.children.length > 25) {           // keep the panel short
    const last = activityEl.lastElementChild;
    for (const [k, v] of activityCards) if (v === last) activityCards.delete(k);
    last.remove();
  }
}

function activityInput(id, name, input) {
  activityStart(id, name);
  const el = activityCards.get(id);
  if (el) el.querySelector(".act-detail").textContent = activityDetail(name, input);
}

function activityResult(id, ok, summary, links) {
  const el = activityCards.get(id);
  if (!el) return;
  el.classList.remove("running");
  el.classList.add(ok ? "done" : "failed");
  const res = el.querySelector(".act-result");
  res.textContent = "";
  if (links && links.length) {
    for (const l of links) {
      const a = document.createElement("a");
      a.href = l.url; a.target = "_blank"; a.rel = "noopener noreferrer";
      a.textContent = l.title || l.url;
      res.appendChild(a);
    }
  } else if (summary) {
    res.textContent = summary;
  }
}

// ---------- chat ----------
let busy = false;
let chatAbort = null;
let lastReplyAt = null;   // when DODI last stopped talking (ms)
let quietSince = 0;       // ignore our own echo for a moment after speech ends

function interrupt() {
  stopSpeaking();
  if (chatAbort) chatAbort.abort();
  if (!busy) setState(listeningNow ? "listening" : "idle");
}

async function send(text) {
  text = text.trim();
  if (!text) return;
  interrupt();
  while (busy) await new Promise((r) => setTimeout(r, 30));
  ensureAudio();
  if (audioCtx.state === "suspended") audioCtx.resume();

  addMsg("user", text);
  const body = addMsg("jarvis", "");
  busy = true;
  setState("thinking");
  chatAbort = new AbortController();

  let full = "", speechBuf = "";
  const flushSentences = (force) => {
    // Speak complete sentences as soon as they arrive for low latency.
    const re = /[^.!?…]+[.!?…]+["')\]]*(\s+|$)/g;
    let m, consumed = 0;
    while ((m = re.exec(speechBuf)) !== null) {
      if (!force && m.index + m[0].length === speechBuf.length && !/\s$/.test(m[0])) break;
      const chunk = speechBuf.slice(consumed, m.index + m[0].length);
      if (chunk.trim().length >= 2) { speak(chunk); consumed = m.index + m[0].length; }
    }
    speechBuf = speechBuf.slice(consumed);
    if (force && speechBuf.trim()) { speak(speechBuf); speechBuf = ""; }
  };

  try {
    const res = await fetch("/api/chat", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session_id: sessionId, message: text }),
      signal: chatAbort.signal,
    });
    if (!res.ok) throw new Error(`Server ${res.status}`);
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf("\n\n")) >= 0) {
        const line = buf.slice(0, idx); buf = buf.slice(idx + 2);
        if (!line.startsWith("data: ")) continue;
        const ev = JSON.parse(line.slice(6));
        if (ev.type === "text") {
          toolChip.hidden = true;
          // Text blocks on either side of a tool call arrive unspaced.
          if (/[.!?:]$/.test(full) && /^[A-Z]/.test(ev.delta)) { full += " "; speechBuf += " "; }
          full += ev.delta; speechBuf += ev.delta;
          body.textContent = full;
          logEl.scrollTop = logEl.scrollHeight;
          flushSentences(false);
        } else if (ev.type === "tool") {
          toolChip.textContent = ev.name.replace(/_/g, " ").toUpperCase();
          toolChip.hidden = false;
          activityStart(ev.id, ev.name);
        } else if (ev.type === "activity_input") {
          activityInput(ev.id, ev.name, ev.input);
        } else if (ev.type === "activity_result") {
          activityResult(ev.id, ev.ok, ev.summary, ev.links);
        } else if (ev.type === "error") {
          addMsg("error", ev.message);
        }
      }
    }
    flushSentences(true);
  } catch (e) {
    if (e.name !== "AbortError") addMsg("error", e.message);
  } finally {
    toolChip.hidden = true;
    for (const el of activityCards.values()) if (el.classList.contains("running")) { el.classList.remove("running"); el.classList.add("done"); }
    busy = false;
    chatAbort = null;
    if (!full) body.parentElement.remove();
    else lastReplyAt = Date.now();
    if (pendingClips === 0) setState(listeningNow ? "listening" : "idle");
  }
}

$("form").addEventListener("submit", (e) => { e.preventDefault(); const t = input.value; input.value = ""; send(t); });
$("reset").addEventListener("click", async () => {
  interrupt();
  await fetch("/api/reset", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ session_id: sessionId, message: "-" }) });
  logEl.innerHTML = "";
  addMsg("jarvis", "Memory of this conversation cleared. Long-term memories are kept.");
});

// ---------- speech recognition: ElevenLabs Scribe (realtime) ----------
// Mic -> 16 kHz 16-bit PCM -> WebSocket straight to ElevenLabs. The server only
// mints a short-lived single-use token, so the API key never reaches the browser.
const STT_URL = "wss://api.elevenlabs.io/v1/speech-to-text/realtime";
const KEYTERMS = ["Dodi"];                          // bias recognition towards the wake word
const FATAL_STT = new Set(["auth_error", "quota_exceeded", "unaccepted_terms"]);
const PCM_TAP = `class PcmTap extends AudioWorkletProcessor {
  process(inputs) { const ch = inputs[0][0]; if (ch) this.port.postMessage(ch.slice()); return true; }
}
registerProcessor("pcm-tap", PcmTap);`;

let listeningNow = false, wakeArmed = false;
let sttWs = null, sttConnecting = false, sttWanted = false, sttRetry = 0, pttMode = false;
let micStream = null, micCtx = null;

function setListening(on) {
  listeningNow = on;
  micBtn.classList.toggle("live", on);
  input.placeholder = on ? "Listening…" : "Speak, or type a command…";
  if (on && !busy && state !== "speaking") setState("listening");
  else if (!on && state === "listening") setState("idle");
}

function sendPcm(int16) {
  if (!sttWs || sttWs.readyState !== WebSocket.OPEN) return;
  const bytes = new Uint8Array(int16.buffer);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  sttWs.send(JSON.stringify({ message_type: "input_audio_chunk", audio_base_64: btoa(bin), commit: false, sample_rate: 16000 }));
}

async function startMic() {
  if (micStream) return;
  // Echo cancellation keeps DODI's own voice (from the speakers) out of the mic as much as possible.
  micStream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
  });
  micCtx = new AudioContext({ sampleRate: 16000 });
  await micCtx.audioWorklet.addModule(URL.createObjectURL(new Blob([PCM_TAP], { type: "text/javascript" })));
  const tap = new AudioWorkletNode(micCtx, "pcm-tap");
  let buf = new Int16Array(1600), n = 0;            // 100 ms per chunk
  tap.port.onmessage = (e) => {
    for (const s of e.data) {
      buf[n++] = s < 0 ? Math.max(-32768, s * 32768) : Math.min(32767, s * 32767);
      if (n === buf.length) { sendPcm(buf); buf = new Int16Array(1600); n = 0; }
    }
  };
  micCtx.createMediaStreamSource(micStream).connect(tap);
  tap.connect(micCtx.destination);                  // outputs silence; keeps the node running
}

async function connectStt() {
  if (!sttWanted || sttWs || sttConnecting) return;
  sttConnecting = true;
  let token;
  try {
    const r = await fetch("/api/stt-token", { method: "POST" });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || `token ${r.status}`);
    token = (await r.json()).token;
  } catch (e) {
    sttConnecting = false;
    if (sttRetry === 0) addMsg("error", "Listening: " + e.message);
    return retryStt();
  }
  const qs = new URLSearchParams({
    model_id: "scribe_v2_realtime", audio_format: "pcm_16000",
    commit_strategy: "vad", vad_silence_threshold_secs: "0.8", token,
  });
  for (const k of KEYTERMS) qs.append("keyterms", k);
  const ws = new WebSocket(`${STT_URL}?${qs}`);
  sttWs = ws; sttConnecting = false;

  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (sttWs !== ws) return;
    switch (m.message_type) {
      case "session_started": sttRetry = 0; setListening(true); break;
      case "partial_transcript": onInterim(m.text || ""); break;
      case "committed_transcript": onCommitted(m.text || ""); break;
      default:
        if (m.error) {
          console.warn("STT", m.message_type, m.error);
          if (FATAL_STT.has(m.message_type)) {
            addMsg("error", `Listening stopped (${m.message_type.replace(/_/g, " ")}): ${m.error}`);
            stopListening(); wakeBox.checked = false;
          }
        }
    }
  };
  ws.onclose = () => {
    if (sttWs !== ws) return;
    sttWs = null;
    setListening(false);
    retryStt();                                     // sessions time out; reconnect quietly
  };
}

function retryStt() {
  if (!sttWanted) return;
  setTimeout(connectStt, Math.min(15000, 300 * 2 ** sttRetry++));
}

async function startListening(ptt = false) {
  pttMode = ptt;
  sttWanted = true;
  try { await startMic(); }
  catch (e) {
    addMsg("error", "Microphone: " + (e.name === "NotAllowedError" ? "permission denied. Allow the mic for this site and reload." : e.message));
    sttWanted = false; wakeBox.checked = false; return;
  }
  if (micCtx.state === "suspended") micCtx.resume();
  if (sttWs && sttWs.readyState === WebSocket.OPEN) setListening(true);
  else connectStt();
}

function stopListening() {
  sttWanted = false; pttMode = false;
  if (sttWs) { const w = sttWs; sttWs = null; w.close(); }
  if (micStream) { micStream.getTracks().forEach((t) => t.stop()); micStream = null; }
  if (micCtx) { micCtx.close(); micCtx = null; }
  setListening(false);
}

function onInterim(text) {
  if (!text) return;
  input.placeholder = text;
  const talking = state === "speaking" || busy;
  if (!pttMode && talking && (WAKE_RE.test(text) || STOP_RE.test(text))) interrupt(); // instant barge-in
  duck(talking && wakeArmed && !pttMode && words(text).length >= 3 && !isEcho(text)); // lower voice while you talk
}

function onCommitted(text) {
  input.placeholder = "Listening…";
  if (!text.trim()) return;
  if (pttMode) {                                    // push-to-talk: one sentence, then stop
    stopListening();
    send(text);
    return;
  }
  handleFinal(text, true);
}

// Conversation mode: say "Dodi" once, then keep talking without it.
// DODI goes back to sleep after AWAKE_MS of nobody talking to it, or when told "that's all".
const AWAKE_MS = 45000;
const SLEEP_RE = /^\s*(?:(?:ok(?:ay)?|thanks?|thank you)[,\s]*)?(?:that's all|that is all|that's it|goodbye|bye(?: bye)?|go to sleep|we're done|i'm done)\b/i;
let armTimer = null;
function arm(on) {
  wakeArmed = on;
  clearTimeout(armTimer);
  document.body.classList.toggle("armed", on);
  if (on) armTimer = setTimeout(function sleepCheck() {
    // never fall asleep mid-answer; wait until it's quiet again
    if (busy || state === "speaking") { armTimer = setTimeout(sleepCheck, 2000); return; }
    arm(false);
  }, AWAKE_MS);
}
function keepAwake() { if (wakeArmed) arm(true); }

function handleFinal(text, wakeMode) {
  text = text.trim();
  if (!text) return;
  const talking = state === "speaking" || busy;
  if (talking && !WAKE_RE.test(text) && !STOP_RE.test(text) && isEcho(text)) return; // DODI hearing itself
  if (!wakeMode) { send(text); return; }
  const m = text.match(WAKE_CMD_RE);
  if (m) {
    const cmd = m[1].trim();
    if (STOP_RE.test(cmd)) { interrupt(); arm(true); return; }   // "Dodi, stop" - still awake
    if (SLEEP_RE.test(cmd)) { interrupt(); arm(false); speak("Okay."); return; }
    arm(true);                                                  // wake (or stay awake)
    if (cmd) send(cmd);
    else { interrupt(); speak("Yes?"); }
  } else if (STOP_RE.test(text) && talking) {
    interrupt(); keepAwake();
  } else if (wakeArmed) {
    if (SLEEP_RE.test(text)) { interrupt(); arm(false); speak("Okay."); return; }
    if (smartBox.checked) maybeForMe(text);                     // decide if it was meant for DODI
    else { keepAwake(); send(text); }
  }
  // asleep and no wake word: ignore (nothing leaves the browser)
}

// No wake word: ask the server whether this sentence was meant for DODI.
let checkSeq = 0;
async function maybeForMe(text) {
  if (isEcho(text)) return;                           // DODI hearing itself
  if (text.split(/\s+/).length < 2) return;           // single words are almost always noise
  const seq = ++checkSeq;
  document.body.classList.add("checking");
  try {
    const r = await fetch("/api/addressed", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        session_id: sessionId, text,
        seconds_since_reply: lastReplyAt ? (Date.now() - lastReplyAt) / 1000 : null,
      }),
    });
    const { addressed } = await r.json();
    if (seq !== checkSeq) return;                      // something newer happened meanwhile
    if (addressed) { keepAwake(); send(text); }        // send() cuts off whatever DODI was saying
    else addOverheard(text);
  } catch { /* network hiccup: just ignore the sentence */ }
  finally { if (seq === checkSeq) document.body.classList.remove("checking"); }
}

function addOverheard(text) {
  const el = document.createElement("div");
  el.className = "msg overheard";
  el.textContent = `“${text}” — not for me`;
  logEl.appendChild(el);
  logEl.scrollTop = logEl.scrollHeight;
  // keep only the last few ignored lines
  const all = logEl.querySelectorAll(".msg.overheard");
  if (all.length > 4) all[0].remove();
}

micBtn.addEventListener("click", () => {
  ensureAudio();
  if (state === "speaking" || busy) interrupt();
  if (wakeBox.checked) { arm(true); return; }       // tapping the mic = same as saying "Dodi"
  if (listeningNow || sttWanted) stopListening();
  else startListening(true);
});

wakeBox.addEventListener("change", () => {
  ensureAudio();
  if (wakeBox.checked) startListening(false);
  else { arm(false); stopListening(); }
});

// Space = push to talk (when not typing).
document.addEventListener("keydown", (e) => {
  if (e.code === "Space" && document.activeElement !== input && !e.repeat) { e.preventDefault(); micBtn.click(); }
  if (e.code === "Escape") interrupt();
});

// ---------- arc reactor visual ----------
const canvas = $("reactor"), ctx = canvas.getContext("2d");
let t0 = performance.now(), smoothLevel = 0;
const COLORS = { idle: [56, 225, 255], listening: [120, 255, 200], thinking: [255, 181, 71], speaking: [56, 225, 255] };
let col = [...COLORS.idle];

canvas.addEventListener("click", () => { ensureAudio(); interrupt(); });
stopBtn.addEventListener("click", () => { interrupt(); keepAwake(); });

// Browsers only allow audio + mic after a user gesture, so one tap boots DODI,
// then it listens continuously for "Dodi".
$("boot-btn").addEventListener("click", () => {
  ensureAudio();
  if (audioCtx.state === "suspended") audioCtx.resume();
  $("boot").remove();
  if (wakeBox.checked) startListening(false);
});

function draw(now) {
  const t = (now - t0) / 1000;
  const W = canvas.width, H = canvas.height, cx = W / 2, cy = H / 2;
  ctx.clearRect(0, 0, W, H);

  let level = 0;
  if (analyser && state === "speaking") {
    analyser.getByteFrequencyData(levelData);
    level = levelData.reduce((a, b) => a + b, 0) / levelData.length / 255;
  }
  smoothLevel += (level - smoothLevel) * 0.25;
  const target = COLORS[state];
  col = col.map((c, i) => c + (target[i] - c) * 0.08);
  const rgb = (a) => `rgba(${col[0] | 0},${col[1] | 0},${col[2] | 0},${a})`;

  const speed = state === "thinking" ? 2.6 : state === "listening" ? 1.4 : 0.6;
  const pulse = 1 + smoothLevel * 0.35 + (state === "listening" ? Math.sin(t * 4) * 0.02 : 0);

  ctx.shadowColor = rgb(1);

  // outer tick ring
  ctx.save(); ctx.translate(cx, cy); ctx.rotate(t * 0.1 * speed);
  for (let i = 0; i < 120; i++) {
    const a = (i / 120) * Math.PI * 2, long = i % 10 === 0;
    ctx.strokeStyle = rgb(long ? 0.7 : 0.25); ctx.lineWidth = long ? 2 : 1;
    ctx.beginPath();
    ctx.moveTo(Math.cos(a) * 235, Math.sin(a) * 235);
    ctx.lineTo(Math.cos(a) * (long ? 220 : 228), Math.sin(a) * (long ? 220 : 228));
    ctx.stroke();
  }
  ctx.restore();

  // segmented arcs
  const arcs = [
    { r: 200, w: 6, segs: 3, gap: 0.5, dir: 1, sp: 0.4 },
    { r: 180, w: 2, segs: 8, gap: 0.25, dir: -1, sp: 0.7 },
    { r: 160, w: 10, segs: 5, gap: 0.35, dir: 1, sp: 0.25 },
  ];
  ctx.shadowBlur = 14;
  for (const a of arcs) {
    ctx.save(); ctx.translate(cx, cy); ctx.rotate(t * a.sp * a.dir * speed);
    ctx.strokeStyle = rgb(0.75); ctx.lineWidth = a.w;
    const step = (Math.PI * 2) / a.segs;
    for (let i = 0; i < a.segs; i++) {
      ctx.beginPath(); ctx.arc(0, 0, a.r * pulse, i * step, i * step + step * (1 - a.gap)); ctx.stroke();
    }
    ctx.restore();
  }

  // audio spectrum ring
  if (analyser && state === "speaking") {
    ctx.save(); ctx.translate(cx, cy);
    const n = 64; ctx.strokeStyle = rgb(0.9); ctx.lineWidth = 3;
    for (let i = 0; i < n; i++) {
      const v = levelData[i % levelData.length] / 255;
      const a = (i / n) * Math.PI * 2 - Math.PI / 2;
      const r1 = 118, r2 = 118 + v * 40;
      ctx.beginPath(); ctx.moveTo(Math.cos(a) * r1, Math.sin(a) * r1); ctx.lineTo(Math.cos(a) * r2, Math.sin(a) * r2); ctx.stroke();
    }
    ctx.restore();
  }

  // inner triangle + core
  ctx.save(); ctx.translate(cx, cy); ctx.rotate(-t * 0.2 * speed);
  ctx.strokeStyle = rgb(0.6); ctx.lineWidth = 3; ctx.beginPath();
  for (let i = 0; i < 3; i++) { const a = (i / 3) * Math.PI * 2 - Math.PI / 2; ctx[i ? "lineTo" : "moveTo"](Math.cos(a) * 95, Math.sin(a) * 95); }
  ctx.closePath(); ctx.stroke(); ctx.restore();

  const coreR = 62 * pulse;
  const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, coreR * 1.8);
  g.addColorStop(0, "rgba(255,255,255,0.95)");
  g.addColorStop(0.35, rgb(0.85));
  g.addColorStop(1, rgb(0));
  ctx.shadowBlur = 40; ctx.fillStyle = g;
  ctx.beginPath(); ctx.arc(cx, cy, coreR * 1.8, 0, Math.PI * 2); ctx.fill();
  ctx.shadowBlur = 0;

  requestAnimationFrame(draw);
}
requestAnimationFrame(draw);

addMsg("jarvis", "Online. Say \"Dodi\" once to start talking to me; after that just keep talking and I'll work out what's meant for me. Say \"stop\" to cut me off, \"that's all\" to send me back to sleep.");
