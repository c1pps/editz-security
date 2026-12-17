// Records the captured tab into short self-contained segments (each one a playable file) and keeps a rolling buffer.
import { addSegment, prune, clearAll } from './lib/db.js';

const SEG_MS = 15000;
let size = {};
let stream = null, rec = null, timer = null, keepMs = 600000, audioCtx = null, running = false;

function pickType() {
  const c = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
  return c.find(t => MediaRecorder.isTypeSupported(t)) || '';
}

let lastSave = Promise.resolve();
function startSegment() {
  if (!running) return;
  const chunks = []; let start = Date.now();
  const px = (size.w || 1920) * (size.h || 1080);
  const r = new MediaRecorder(stream, { mimeType: pickType(), videoBitsPerSecond: Math.round(Math.min(16e6, Math.max(6e6, px * 3.4))), audioBitsPerSecond: 160_000 });
  r.onstart = () => { start = Date.now(); };   // the real moment the file's time 0 corresponds to
  r.ondataavailable = e => e.data.size && chunks.push(e.data);
  let done; r.saved = new Promise(res => done = res);
  r.onstop = async () => {
    const end = Date.now();
    try { if (chunks.length) { await addSegment({ start, end, type: r.mimeType, blob: new Blob(chunks, { type: r.mimeType }) }); await prune(keepMs); } } finally { done(); }
  };
  r.start(1000);
  rec = r;
  timer = setTimeout(cut, SEG_MS);
}
// close the running segment now (so it is saved) and keep recording in a new one
// the old segment keeps running 1 s after the new one starts, so there is never a gap between files
function cut(now = false) {
  clearTimeout(timer); const old = rec; startSegment();
  if (old && old.state !== 'inactive') {
    const p = new Promise(res => setTimeout(() => { try { if (old.state !== 'inactive') old.stop(); } catch (e) {} old.saved.then(res); }, now ? 0 : 1000));
    lastSave = p;
  }
  return lastSave;
}

async function start(streamId, keep, w, h, cont) {
  keepMs = keep || keepMs; size = { w, h };
  const dims = w && h ? { minWidth: w, maxWidth: w, minHeight: h, maxHeight: h } : { maxWidth: 2560, maxHeight: 1440 };
  // exact size first; if the machine refuses it, fall back to looser settings rather than not recording at all
  const tries = [{ ...dims, minFrameRate: 30, maxFrameRate: 30 }, { maxWidth: w || 2560, maxHeight: h || 1440, maxFrameRate: 30 }, { maxFrameRate: 30 }, {}];
  let err = null;
  for (const v of tries) {
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
        video: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId, ...v } }
      });
      break;
    } catch (e) { err = e; if (String(e && e.name) === 'NotAllowedError' || /invalid|stream id/i.test(String(e && e.message))) break; }
  }
  if (!stream) throw err || new Error('capture failed');
  const s = stream.getVideoTracks()[0].getSettings(); if (s.width && s.height) size = { w: s.width, h: s.height };
  // the tab keeps playing its own sound while captured: no playback here, or every sound is heard twice
  // capturing a tab mutes it for you: play its sound back once, so you still hear Terminal / Blanks while recording
  try { if (audioCtx) audioCtx.close(); audioCtx = new AudioContext(); audioCtx.createMediaStreamSource(new MediaStream(stream.getAudioTracks())).connect(audioCtx.destination); } catch (e) { audioCtx = null; }
  stream.getVideoTracks()[0].addEventListener('ended', () => { stop(); chrome.runtime.sendMessage({ cmd: 'recError' }); });
  // going on with the last recording (same tab, stopped less than 10 min ago): keep it, only drop what is too old
  if (cont) await prune(keepMs); else await clearAll();
  running = true; startSegment();
}

function stop() {
  running = false; clearTimeout(timer);
  try { if (rec && rec.state !== 'inactive') { rec.stop(); lastSave = rec.saved; } } catch (e) {}
  setTimeout(() => { stream?.getTracks().forEach(t => t.stop()); audioCtx?.close(); stream = null; }, 300);
}

chrome.runtime.onMessage.addListener((msg, _s, reply) => {
  if (msg.to !== 'offscreen') return;
  if (msg.cmd === 'start') { start(msg.streamId, msg.keepMs, msg.w, msg.h, !!msg.keep).then(() => reply({ ok: true }), e => reply({ ok: false, error: String(e?.message || e) })); return true; }
  if (msg.cmd === 'stop') { stop(); reply({ ok: true }); }
  if (msg.cmd === 'flush') { (running ? cut(true) : lastSave).then(() => reply({ ok: true }), () => reply({ ok: true })); return true; }
});
