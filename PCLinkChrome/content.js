// PC Link content script — runs on gemini.google.com in the user's real Chrome (already signed in).
// Reads Gemini's replies, runs any !EXEC/!FILE/!PHONE/!ENV line through the native host, and types
// the result back into Gemini's composer. Ported from DeepApp preload.js; command execution goes
// through the background worker -> native-messaging host instead of Electron IPC.
(function () {
  'use strict';
  console.log('[PC Link ext] content script loaded on', location.host);

  // ---------- talk to the native host via the background worker ----------
  // After the extension is reloaded, an already-open tab's content script is orphaned and every
  // chrome.* call throws "Extension context invalidated". Detect that and fail with a clear message.
  function extAlive() { try { return !!(chrome.runtime && chrome.runtime.id); } catch (e) { return false; } }

  function callHost(payload) {
    return new Promise((resolve) => {
      if (!extAlive()) { resolve({ error: 'extension was reloaded — refresh this Gemini tab (F5)' }); return; }
      let done = false;
      try {
        chrome.runtime.sendMessage({ channel: 'pclink', payload }, (resp) => {
          done = true;
          if (chrome.runtime.lastError) { resolve({ error: chrome.runtime.lastError.message }); return; }
          resolve(resp || {});
        });
      } catch (e) { resolve({ error: String(e && e.message) }); }
      setTimeout(() => { if (!done) resolve({ error: 'host timeout' }); }, 120000);
    });
  }
  async function cfg() { const r = await callHost({ type: 'get-config' }); return r && !r.error ? r : {}; }

  // ---------- diagnostic logging (buffered, flushed to the host's pclink_events.log) ----------
  const logBuf = [];
  function logEvent(m) {
    try { logBuf.push({ t: Date.now(), m: String(m) }); if (logBuf.length > 400) logBuf.shift(); } catch (e) {}
    try { console.log('[PCLink]', m); } catch (e) {}
  }
  async function flushLogs() {
    if (!logBuf.length) return;
    const lines = logBuf.splice(0, logBuf.length);
    try { await callHost({ type: 'log', lines }); } catch (e) {}
  }
  function tg(text) { try { callHost({ type: 'telegram-send', text: String(text) }); } catch (e) {} }   // text the user on Telegram

  // ---------- "limit reached" freeze ----------
  // When Gemini hits its usage cap it silently falls back to a weaker model (Flash-Lite). If the
  // pauseOnLimit setting is on, we FREEZE — run no commands and send nothing back — while the
  // "Limit reached" banner is showing, so the weak model can't drive the phone/PC with bad commands.
  let cachedCfg = {};
  let limitActive = false;
  function limitReached() {
    try {
      const nodes = document.querySelectorAll('[class*="limit" i], [class*="banner" i], [class*="usage" i], [class*="rate" i]');
      for (const n of nodes) { if (/limit reached/i.test(n.textContent || '')) return true; }
      return /limit reached[\s\S]{0,40}reset/i.test(document.body.innerText || '');   // fallback: both words close together
    } catch (e) { return false; }
  }
  function isPaused() { return cachedCfg.pauseOnLimit !== false && limitActive; }   // default ON
  async function refreshState() {
    try { cachedCfg = await cfg(); } catch (e) {}
    try { limitActive = limitReached(); } catch (e) { limitActive = false; }
  }

  // ---------- Gemini DOM adapter ----------
  const A = {
    messageSelector: 'message-content.model-response-text, .model-response-text',
    skip(el) { return el.closest('[class*="thinking" i]') || el.closest('mat-expansion-panel'); },
    getText(el) { const md = el.querySelector('.markdown'); return ((md || el).innerText || '').trim(); },
    isNoise(t) { return !t; },
    composer() { return document.querySelector('div.ql-editor[contenteditable="true"], rich-textarea div[contenteditable="true"], div[contenteditable="true"][role="textbox"]'); },
    setInput(text) {
      const el = this.composer(); if (!el) return false;
      try { el.focus(); } catch (e) {}
      try { const s = window.getSelection(); s.removeAllRanges(); const r = document.createRange(); r.selectNodeContents(el); s.addRange(r); } catch (e) {}
      // 1) execCommand — fast path, but only works when the document actually has focus (foreground)
      try { if (document.execCommand('insertText', false, text) && this.inputValue()) return true; } catch (e) {}
      // 2) synthetic paste of text/plain — the Quill editor accepts this even when the tab is NOT focused
      try { const dt = new DataTransfer(); dt.setData('text/plain', text); el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt })); } catch (e) {}
      if (this.inputValue()) return true;
      // 3) last resort: set the text directly and fire an input event so the editor model updates
      try { el.textContent = text; el.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, inputType: 'insertText', data: text })); } catch (e) {}
      return true;
    },
    inputValue() { const el = this.composer(); return el ? (el.innerText || '').replace(/​/g, '').trim() : ''; },
    submit() {
      const el = this.composer();
      const b = document.querySelector('button.send-button, button[aria-label*="Send" i], button[aria-label*="Submit" i]');
      if (b && !b.disabled) { try { b.click(); return; } catch (e) {} }
      if (el) el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
    },
    isGenerating() { return !!document.querySelector('button[aria-label*="Stop" i], [class*="stop-icon" i], [data-test-id*="stop" i]'); },
  };
  function isGenerating() { return A.isGenerating(); }

  // ---------- state ----------
  const RAN_KEY = 'pclink:ran:' + location.host;
  const PEND_KEY = 'pclink:pending:' + location.host;
  const LAST_KEY = 'pclink:lastbatch:' + location.host;
  let ran = new Set();
  try { ran = new Set(JSON.parse(localStorage.getItem(RAN_KEY) || '[]')); } catch (e) {}
  function markRan(k) { ran.add(k); try { localStorage.setItem(RAN_KEY, JSON.stringify([...ran].slice(-500))); } catch (e) {} }
  let pending = null;
  try { localStorage.removeItem(PEND_KEY); } catch (e) {}   // never resume a stale result across a load
  function setPending(p) { pending = p; try { localStorage.setItem(PEND_KEY, JSON.stringify(p)); } catch (e) {} }
  function clearPending() { pending = null; try { localStorage.removeItem(PEND_KEY); } catch (e) {} }
  let lastActivity = Date.now();
  let lastBatch = null;
  try { lastBatch = localStorage.getItem(LAST_KEY) || null; } catch (e) {}
  let busy = false;
  let flushing = false;   // re-entrancy lock so deliver + watchdog can't flush the same result twice

  // ---------- single-driver lock: only ONE Gemini tab/instance drives the phone ----------
  // Two open Gemini tabs (or a stale one left after a reload) each run this script and each fire phone
  // commands; they interleave and replay old replies ("the old cmd thing"). This keeps exactly one tab
  // active — the others go passive until the driver stops refreshing its claim.
  const TAB_ID = Math.random().toString(36).slice(2) + Date.now().toString(36);
  const DRIVER_KEY = 'pclink:driver:' + location.host;
  const DRIVER_TTL = 9000;   // a claim older than this = that tab closed/froze, so another may take over
  function readDriver() { try { return JSON.parse(localStorage.getItem(DRIVER_KEY) || 'null'); } catch (e) { return null; } }
  function claimDriver() {
    const now = Date.now(), d = readDriver();
    if (!d || !d.id || d.id === TAB_ID || (now - (d.ts || 0)) > DRIVER_TTL) {
      try { localStorage.setItem(DRIVER_KEY, JSON.stringify({ id: TAB_ID, ts: now })); } catch (e) {}
      const r = readDriver(); return !!(r && r.id === TAB_ID);   // re-read to resolve a simultaneous claim
    }
    return false;
  }
  function isDriver() { const d = readDriver(); return !!(d && d.id === TAB_ID && (Date.now() - (d.ts || 0)) <= DRIVER_TTL); }
  let epoch = 0;                       // bumped by the Stop button to abort in-flight + queued batches
  let runChain = Promise.resolve();   // serialize batches so a new reply can't interleave with one in flight
  function queueBatch(text) { const e = epoch; runChain = runChain.then(() => { if (e !== epoch) return; return processText(text); }).catch(() => {}); }   // ALL batch runs go through here

  // ---------- survey mode + stall auto-nudge ----------
  // The "Start Survey" button is the explicit driving signal. While it's ON, a model reply that
  // contains NO command is a stall (it stopped to ask, gave up, or spewed promo) — so we paste one
  // robust nudge. No second model, no classifying: every stall wants the same "keep going" answer.
  let surveyOn = false;
  let stallStreak = 0;                 // consecutive stalls with no command run in between
  const MAX_STALLS = 3;                // after this many in a row, stop nudging and flag the operator
  const NUDGE_TEXT = [
    'Do not exit, skip, or stop the survey.',
    'Never leave the survey app — do not open Chrome or any other browser or app, and do not switch apps, even if a survey says to. If a survey only works outside the app (for example it needs Chrome or microphone access), back out of that one survey and pick another; never leave the app.',
    'If you are having trouble finding a control, use `!PHONE shot grid=1` and look at the screen.',
    'Do not stop to ask me survey questions — adapt, pick the answer most likely to qualify, and stay consistent with the answers you already gave in this survey.',
    'Reply with `!DOCS`.'
  ].join('\n');
  // ---------- background keep-alive ----------
  // A looping (near-silent) <audio> element marks the tab as "playing audio", which exempts it from
  // Chrome's intensive background-tab throttling — so timers keep firing while the tab is not focused.
  // An <audio> element keeps playing in the background (unlike an AudioContext, which Chrome can suspend).
  // play() needs a user gesture; the Survey button click (which calls setSurvey) provides it.
  let keepAudio = null;
  function silentWavUrl() {
    const rate = 8000, n = rate;                 // 1s of 16-bit mono silence, looped
    const buf = new ArrayBuffer(44 + n * 2), dv = new DataView(buf);
    const w = (o2, str) => { for (let k = 0; k < str.length; k++) dv.setUint8(o2 + k, str.charCodeAt(k)); };
    w(0, 'RIFF'); dv.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
    dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
    dv.setUint32(24, rate, true); dv.setUint32(28, rate * 2, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
    w(36, 'data'); dv.setUint32(40, n * 2, true);
    return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
  }
  function startKeepAlive() {
    try {
      if (!keepAudio) { keepAudio = new Audio(silentWavUrl()); keepAudio.loop = true; keepAudio.volume = 0.02; }
      const pr = keepAudio.play();
      if (pr && pr.then) pr.then(() => logEvent('keep-alive: audio playing')).catch((e) => logEvent('keep-alive play blocked: ' + (e && e.message)));
    } catch (e) { logEvent('keep-alive start failed: ' + (e && e.message)); }
  }
  function stopKeepAlive() { try { if (keepAudio) { keepAudio.pause(); keepAudio = null; logEvent('keep-alive: stopped'); } } catch (e) {} }
  // Resume playback on any user gesture (covers a later remote "start").
  try {
    const prime = () => { if (surveyOn && keepAudio && keepAudio.paused) keepAudio.play().catch(() => {}); };
    window.addEventListener('click', prime, true); window.addEventListener('keydown', prime, true);
  } catch (e) {}

  function setSurvey(on) {
    surveyOn = !!on; stallStreak = 0;
    try { if (surveyOn) startKeepAlive(); else stopKeepAlive(); } catch (e) {}
    try {
      const btn = document.getElementById('pclink-survey');
      if (btn) { btn.textContent = surveyOn ? '■ Survey: ON' : '▶ Survey: off'; btn.style.background = surveyOn ? '#2e7d32' : '#555'; }
    } catch (e) {}
    try { setStatus(surveyOn ? 'survey mode ON — watching for stalls' : 'survey mode off', surveyOn ? '#4caf50' : '#777'); } catch (e) {}
    logEvent('SURVEY MODE ' + (surveyOn ? 'ON' : 'OFF'));
    flushLogs().catch(() => {});
  }
  function sendNudge(text) {           // auto-send the nudge; serialized + epoch-guarded like a batch
    const e = epoch;
    runChain = runChain.then(async () => {
      if (e !== epoch) return;
      if (isPaused()) { logEvent('nudge held: paused (limit)'); return; }
      setPending({ text, images: [], attempts: 0, attached: false });
      await flushPending();            // holds until the tab is focused, then sends; retried on foreground
    }).catch(() => {});
  }
  function handleStall(text) {
    stallStreak++;
    logEvent('STALL #' + stallStreak + ' — survey mode, reply had no command');
    if (stallStreak > MAX_STALLS) {    // loop guard: don't nudge forever into a wall
      setStatus('⚠ ' + stallStreak + ' stalls in a row — auto-nudge paused, check the phone', '#ff5555');
      logEvent('LOOP_GUARD: ' + stallStreak + ' consecutive stalls — nudge suppressed, operator needed');
      tg('\u26a0 Survey stuck: ' + stallStreak + ' stalls in a row, auto-nudge paused. Send "stop", or check the phone.');
      flushLogs().catch(() => {});
      return;
    }
    setStatus('stall — nudging (' + stallStreak + ')…', '#ff9800');
    sendNudge(NUDGE_TEXT);
  }
  function handleRemote(action) {   // start/stop/status arriving from Telegram via the host
    logEvent('REMOTE action: ' + action);
    if (action === 'start') { if (!surveyOn) setSurvey(true); tg('\u2705 Survey mode ON'); }
    else if (action === 'stop') { terminate(); tg('\u25a0 Stopped — commands aborted, survey mode off'); }
    else if (action === 'status') { tg('Status: survey ' + (surveyOn ? 'ON' : 'off') + (isPaused() ? ', paused(limit)' : '') + (busy ? ', running' : '') + ', stalls=' + stallStreak); }
  }
  function clearComposer() {
    try {
      const el = A.composer(); if (!el) return;
      el.focus();
      try { const s = window.getSelection(); s.removeAllRanges(); const r = document.createRange(); r.selectNodeContents(el); s.addRange(r); document.execCommand('delete', false, null); } catch (e) {}
      if ((el.innerText || '').trim()) { el.textContent = ''; el.dispatchEvent(new InputEvent('input', { bubbles: true })); }
    } catch (e) {}
  }
  function terminate() {               // Stop button: abort everything running/queued and clear the box so the user can type
    epoch++;
    runChain = Promise.resolve();
    busy = false;
    try { setSurvey(false); } catch (e) {}   // Stop also leaves survey mode so your typing isn't nudged over
    try { clearPending(); } catch (e) {}
    try { clearComposer(); } catch (e) {}
    try { clearAttachments(); } catch (e) {}
    try { setStatus('■ stopped — composer cleared, you can type', '#ff5555'); } catch (e) {}
    logEvent('TERMINATE: aborted running+queued batches, cleared composer');
    flushLogs().catch(() => {});
  }
  const retried = new Set();
  const hash = s => { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0; return h; };
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  // ---------- badge ----------
  function lastCmdSummary() {
    if (!lastBatch) return '';
    const cmds = String(lastBatch).split('\n').map(x => x.trim()).filter(x => /^!(EXEC|PHONE|FILE|ENV)\b/i.test(x));
    if (!cmds.length) return '';
    const first = cmds[0].length > 42 ? cmds[0].slice(0, 42) + '…' : cmds[0];
    return cmds.length > 1 ? ('↻ ' + cmds.length + ' cmds · ' + first) : ('↻ ' + first);   // show the count so a multi-cmd batch is clear
  }
  function updateLast() {
    const el = document.getElementById('pclink-last');
    if (el) { const c = lastCmdSummary(); el.textContent = c; el.style.display = c ? 'block' : 'none'; el.title = lastBatch || ''; }
  }
  function badge() {
    let b = document.getElementById('pclink-badge');
    if (!b) {
      b = document.createElement('div');
      b.id = 'pclink-badge';
      b.style.cssText = 'position:fixed;bottom:16px;right:16px;z-index:2147483647;font:12px/1.3 Segoe UI,Arial,sans-serif;background:#1e1e1e;color:#fff;border:1px solid #444;border-radius:8px;padding:7px 10px;box-shadow:0 2px 10px rgba(0,0,0,.45);display:flex;flex-direction:column;gap:5px;max-width:330px;';
      const row = document.createElement('div'); row.style.cssText = 'display:flex;align-items:center;gap:8px;';
      const dot = document.createElement('span'); dot.id = 'pclink-dot';
      dot.style.cssText = 'width:9px;height:9px;border-radius:50%;background:#777;display:inline-block;flex:0 0 auto;';
      const txt = document.createElement('span'); txt.id = 'pclink-txt'; txt.textContent = 'PC Link (Gemini): idle';
      const btn = document.createElement('button'); btn.id = 'pclink-rerun'; btn.textContent = 'Re-run last';
      btn.style.cssText = 'background:#4daafc;border:none;border-radius:4px;color:#000;font-weight:bold;cursor:pointer;padding:3px 7px;flex:0 0 auto;';
      btn.onclick = () => { if (lastBatch) { try { retried.delete(hash(lastBatch)); } catch (e) {} setStatus('re-running…', '#ffcc00'); queueBatch(lastBatch); } };
      const survey = document.createElement('button'); survey.id = 'pclink-survey'; survey.textContent = surveyOn ? '■ Survey: ON' : '▶ Survey: off';
      survey.style.cssText = 'background:' + (surveyOn ? '#2e7d32' : '#555') + ';border:none;border-radius:4px;color:#fff;font-weight:bold;cursor:pointer;padding:3px 7px;margin-left:auto;flex:0 0 auto;';
      survey.title = 'Start survey mode: while ON, any model reply with no command is treated as a stall and nudged automatically';
      survey.onclick = () => setSurvey(!surveyOn);
      const stop = document.createElement('button'); stop.id = 'pclink-stop'; stop.textContent = '■ Stop';
      stop.style.cssText = 'background:#ff3b3b;border:none;border-radius:4px;color:#fff;font-weight:bold;cursor:pointer;padding:3px 7px;flex:0 0 auto;';
      stop.title = 'Abort all running/queued commands, leave survey mode, and clear the box so you can type';
      stop.onclick = () => terminate();
      row.appendChild(dot); row.appendChild(txt); row.appendChild(survey); row.appendChild(stop); row.appendChild(btn);
      const last = document.createElement('div'); last.id = 'pclink-last';
      last.style.cssText = 'font-size:11px;color:#9ad;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:310px;display:none;';
      b.appendChild(row); b.appendChild(last);
      (document.body || document.documentElement).appendChild(b);
      updateLast();
    }
    return b;
  }
  function setStatus(text, color) {
    const b = badge();
    const t = b.querySelector('#pclink-txt'); if (t) t.textContent = 'PC Link (Gemini): ' + text;
    const d = b.querySelector('#pclink-dot'); if (d) d.style.background = color || '#777';
  }
  let wasPaused = false, lastTick = Date.now();
  setInterval(async () => {
    try {
      const gap = Date.now() - lastTick; lastTick = Date.now();
      if (gap > 6000) logEvent('HEARTBEAT GAP ' + gap + 'ms — browser throttled/froze this tab (this is the "lag")');
      badge();
      if (!extAlive()) { setStatus('reload this tab (extension was updated)', '#ff5555'); return; }
      if (!claimDriver()) { setStatus('passive — another Gemini tab is driving (close it to drive here)', '#9e9e9e'); return; }
      await refreshState();
      const paused = isPaused();
      if (paused) setStatus('⏸ Gemini limit reached — paused until reset', '#ff5555');
      else if (wasPaused && !busy) { setStatus('resumed', '#4caf50'); flushPending().catch(() => {}); }
      wasPaused = paused;
      try { const rc = await callHost({ type: 'poll-remote' }); if (rc && rc.action) handleRemote(rc.action); } catch (e) {}
      flushLogs().catch(() => {});
    } catch (e) {}
  }, 3000);
  try { badge(); } catch (e) {}
  try { claimDriver(); } catch (e) {}

  // ---------- cooldown ----------
  let lastSendTime = 0;
  function showCountdown(secs) {
    const b = badge();
    let cd = document.getElementById('pclink-cd');
    if (!cd) { cd = document.createElement('div'); cd.id = 'pclink-cd'; cd.style.cssText = 'font-size:11px;font-weight:bold;color:#ffcc00;'; b.insertBefore(cd, b.firstChild); }
    cd.textContent = '⏳ next message in ' + secs + 's'; cd.style.display = 'block';
  }
  function hideCountdown() { const cd = document.getElementById('pclink-cd'); if (cd) cd.style.display = 'none'; }
  async function cooldownBefore() {
    let c = {}; try { c = await cfg(); } catch (e) {}
    const cdMs = ((c && c.sendCooldownSec) ? Number(c.sendCooldownSec) : 8) * 1000;
    let remain = cdMs - (Date.now() - lastSendTime);
    while (remain > 0) { showCountdown(Math.ceil(remain / 1000)); await sleep(Math.min(500, remain)); remain = cdMs - (Date.now() - lastSendTime); }
    hideCountdown();
  }
  // ---------- attach a screenshot to Gemini's composer so its vision can read it ----------
  function b64ToFile(b64, mime, name) {
    const bin = atob(b64);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return new File([arr], name, { type: mime || 'image/jpeg' });
  }
  function attachmentCount() {
    // Scope to the composer area ONLY — counting the whole page matched dozens of history thumbnails
    // and made attach-detection a false positive.
    try { return composerArea().querySelectorAll('img[src^="blob:"], img[src^="data:"], [aria-label*="Remove" i], [class*="attachment" i], [class*="file-preview" i]').length; }
    catch (e) { return 0; }
  }
  function composerArea() {
    try { const el = A.composer(); return el ? (el.closest('form') || el.closest('[class*="input" i]') || (el.parentElement && el.parentElement.parentElement) || document) : document; }
    catch (e) { return document; }
  }
  // Remove any attachment still sitting in the composer (e.g. a shot that lingered from a previous
  // batch because its upload hadn't finished when we submitted). Prevents the "old shot rides into the
  // next command" desync. Scoped to the composer area so we don't click unrelated "Remove" buttons.
  async function clearAttachments() {
    try {
      const btns = composerArea().querySelectorAll('button[aria-label*="Remove" i], button[aria-label*="remove attachment" i]');
      let removed = 0;
      btns.forEach(b => { try { b.click(); removed++; } catch (e) {} });
      if (removed) { logEvent('clearAttachments: removed ' + removed + ' leftover attachment(s)'); await sleep(400); }
    } catch (e) {}
  }
  async function attachImage(file) {
    const el = A.composer() || document.body;
    const before = attachmentCount();
    const t0 = Date.now();
    const makeDT = () => { const dt = new DataTransfer(); dt.items.add(file); return dt; };
    // The hidden file input is the path Gemini actually uses. attachmentCount() often can't SEE the
    // preview, so we must NOT treat "not detected" as "failed" and try a second method — that was
    // attaching the SAME image twice (two shots per command). If a file input exists, use ONLY it.
    const inp = document.querySelector('input[type="file"]');
    if (inp) {
      try { inp.files = makeDT().files; inp.dispatchEvent(new Event('change', { bubbles: true })); } catch (e) {}
      await sleep(2200);   // let the upload attach + settle before we submit
      logEvent('attach via file-input (count ' + before + '->' + attachmentCount() + ') in ' + (Date.now() - t0) + 'ms');
      return true;
    }
    // No file input on the page: fall back to ONE method — drop, then paste only if drop didn't take.
    try {
      const o = { bubbles: true, cancelable: true, dataTransfer: makeDT() };
      el.dispatchEvent(new DragEvent('dragenter', o));
      el.dispatchEvent(new DragEvent('dragover', o));
      el.dispatchEvent(new DragEvent('drop', o));
    } catch (e) {}
    await sleep(1500);
    if (attachmentCount() > before) { logEvent('attach via drop (count ' + before + '->' + attachmentCount() + ')'); await sleep(2000); return true; }
    try { el.focus(); el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: makeDT() })); } catch (e) {}
    await sleep(2000);
    logEvent('attach via paste/fallback (count ' + before + '->' + attachmentCount() + ') in ' + (Date.now() - t0) + 'ms');
    return true;
  }
  async function attachImages(images) {
    if (!images || !images.length) return;
    await clearAttachments();                   // drop any leftover attachment before adding the new one
    for (let i = 0; i < images.length; i++) {
      try { await attachImage(b64ToFile(images[i].b64, images[i].mime, 'phone-' + Date.now() + '-' + i + '.jpg')); } catch (e) {}
    }
  }

  // Overlay a coordinate grid, labelled in DEVICE pixels, so the model can read tap coordinates straight
  // off the screenshot instead of guessing. Decodes via createImageBitmap (NOT an <img>/data: URL) so the
  // page's CSP img-src can't block it. Returns {b64,mime} or null (caller falls back to the plain shot).
  async function drawGridB64(b64, mime, scale) {
    try {
      const bin = atob(b64);
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      const bmp = await createImageBitmap(new Blob([arr], { type: mime || 'image/jpeg' }));
      const c = document.createElement('canvas');
      c.width = bmp.width; c.height = bmp.height;
      const ctx = c.getContext('2d');
      ctx.drawImage(bmp, 0, 0);
      const s = scale || 0.5, stepDev = 100;
      const Wdev = Math.round(bmp.width / s), Hdev = Math.round(bmp.height / s);
      ctx.font = 'bold 12px monospace'; ctx.textBaseline = 'top';
      const lab = (t, x, y) => { const w = ctx.measureText(t).width + 3; ctx.fillStyle = 'rgba(0,0,0,0.7)'; ctx.fillRect(x, y, w, 14); ctx.fillStyle = '#ffd24a'; ctx.fillText(t, x + 1, y + 1); };
      for (let dx = 0; dx <= Wdev; dx += stepDev) {
        const ix = dx * s, major = (dx % 200 === 0);
        ctx.strokeStyle = major ? 'rgba(255,45,45,0.75)' : 'rgba(255,45,45,0.4)';
        ctx.lineWidth = major ? 1.5 : 1;
        ctx.beginPath(); ctx.moveTo(ix, 0); ctx.lineTo(ix, bmp.height); ctx.stroke();
        if (major) lab(String(dx), ix + 1, 1);
      }
      for (let dy = 0; dy <= Hdev; dy += stepDev) {
        const iy = dy * s, major = (dy % 200 === 0);
        ctx.strokeStyle = major ? 'rgba(255,45,45,0.75)' : 'rgba(255,45,45,0.4)';
        ctx.lineWidth = major ? 1.5 : 1;
        ctx.beginPath(); ctx.moveTo(0, iy); ctx.lineTo(bmp.width, iy); ctx.stroke();
        if (major) lab(String(dy), 1, iy + 1);
      }
      const outBlob = await new Promise(res => c.toBlob(res, 'image/jpeg', 0.85));
      const buf = new Uint8Array(await outBlob.arrayBuffer());
      let str = ''; for (let i = 0; i < buf.length; i++) str += String.fromCharCode(buf[i]);
      return { b64: btoa(str), mime: 'image/jpeg' };
    } catch (e) { return null; }
  }

  async function trySendOnce(text) {
    if (!A.setInput(text)) return false;
    await sleep(300);
    await cooldownBefore();
    if (!A.setInput(text)) return false;
    const pre = A.inputValue();
    logEvent('pre-submit: composer len=' + (pre ? pre.length : 0) + (document.hasFocus() ? ' [focused]' : ' [UNFOCUSED]'));
    A.submit();
    lastSendTime = Date.now();
    await sleep(1300);
    const v = A.inputValue();
    const sent = !v || !v.trim();
    logEvent('submit: box ' + (sent ? 'EMPTY(sent)' : 'STILL-HAS-TEXT(not sent)') + ', attachments-left=' + attachmentCount());
    return sent;
  }

  // ---------- approval (no native dialog here; ask in-page when auto is off) ----------
  async function approve(kind, desc) {
    const c = await cfg();
    if (kind === 'phone') { if (c.autoAllow || c.autoAllowPhone) return true; }
    else if (c.autoAllow) return true;
    try { return window.confirm('PC Link — run this ' + kind + '?\n\n' + desc); } catch (e) { return false; }
  }

  // Only these keys are turned into numbers / 0-1 flags. text/shell/url/etc. stay STRINGS, so
  // `type text=28` sends "28" (not the number 28, which crashed send_keys and corrupted fields).
  const PHONE_PARSE_KEYS = new Set(['x', 'y', 'x1', 'y1', 'x2', 'y2', 'secs', 'scale', 'index', 'n',
    'scrolls', 'timeout', 'steps', 'settle', 'clear', 'then_shot', 'stop', 'scan', 'exact', 'dedupe']);
  function parsePhoneArgs(argstr) {
    const args = {};
    const re = /(\w+)=(.*?)(?=\s+\w+=|$)/g; let m;
    while ((m = re.exec(argstr)) !== null) {
      const key = m[1];
      let v = m[2].trim();
      if (v.length >= 2 && ((v[0] === '"' && v[v.length - 1] === '"') || (v[0] === "'" && v[v.length - 1] === "'"))) v = v.slice(1, -1);
      if (PHONE_PARSE_KEYS.has(key)) {
        if (/^-?\d+$/.test(v)) v = parseInt(v, 10);
        else if (/^-?\d+\.\d+$/.test(v)) v = parseFloat(v);
      }
      args[key] = v;
    }
    return args;
  }

  async function processText(text) {
    if (isPaused()) { setStatus('⏸ Gemini limit — paused', '#ff5555'); return; }
    lastActivity = Date.now();
    setStatus('running…', '#ffcc00');
    busy = true;
    const myEpoch = epoch;
    logEvent('--- processText start (len=' + text.length + ') ---');
    try {
      const lines = text.split('\n');
      const hadCommandSyntax = lines.some(l => /^\s*!(ENV|DOCS|EXEC|PHONE|FILE)\b/i.test(l));   // for stall detection
      let results = [];
      let images = [];
      let foundCommand = false;
      for (let i = 0; i < lines.length; i++) {
        if (myEpoch !== epoch) { logEvent('batch aborted mid-run (Stop pressed)'); break; }
        let s = lines[i].trim();
        if (/^!ENV\b/i.test(s)) {
          foundCommand = true;
          const env = await callHost({ type: 'get-env' });
          if (env && !env.error) {
            results.push('**SYSTEM INFO**\nConnected to a Windows PC + Android phone.\n\n**Trusted Folders:**\n' +
              (env.trustedFolders || []).map(f => '- ' + f).join('\n') +
              '\n\n**Allowed Shell Commands:**\n' + (env.allowlist || []).join(', ') +
              '\n\n*Use `!EXEC`, `!FILE`, or `!PHONE <verb> key=value`. Python/chaining disabled; use !PHONE for the phone.*' +
              '\n*NEVER exit, close, skip, or force-stop a survey. If you get stuck or can\'t find a control, DON\'T back out — use `!PHONE shot grid=1` to see the screen and find your way.*' +
              '\n*NEVER leave the survey app: do not open Chrome or any other browser/app, and do not switch apps, even if a survey says to. If a survey only works outside the app (for example it needs Chrome or microphone access), back out of that one survey and choose another — never leave the app.*' +
              '\n*Forgot how the tool works? Reply `!DOCS` for a quick cheat-sheet, or `!DOCS full` for the complete guide.*');
          } else results.push('**!ENV error:** ' + (env && env.error));
        }
        else if (/^!DOCS\b/i.test(s)) {
          foundCommand = true;
          const full = /^!DOCS\s+full\b/i.test(s);
          const r = await callHost({ type: 'get-docs', mode: full ? 'full' : 'cheat' });
          if (r && !r.error) results.push('**PC Link guide — how to use the tool (re-read this):**\n\n' + r.result);
          else results.push('**!DOCS error:** ' + (r && r.error));
        }
        else if (s.startsWith('!EXEC ')) {
          const raw = s.substring(6);
          const [cmd, reason] = raw.includes('::') ? raw.split('::') : [raw, 'No reason provided'];
          if (!(await approve('command', cmd.trim()))) { continue; }
          foundCommand = true;
          const r = await callHost({ type: 'run-command', cmd: cmd.trim(), reason: reason.trim() });
          const result = r && !r.error ? r.result : ('error: ' + (r && r.error));
          if (result != null) results.push('**Command:** `' + cmd.trim() + '`\n**Output:**\n```\n' + (typeof result === 'object' ? JSON.stringify(result) : String(result)) + '\n```');
        }
        else if (s.startsWith('!PHONE ')) {
          const rest = s.substring(7).trim();
          const sp = rest.indexOf(' ');
          const verb = (sp === -1 ? rest : rest.slice(0, sp)).trim();
          let argstr = sp === -1 ? '' : rest.slice(sp + 1);
          if (argstr.includes('::')) argstr = argstr.split('::')[0].trim();
          const a = argstr.trim();
          if (!/^[a-z_]+$/i.test(verb) || !(a === '' || /^\w+=/.test(a) || a.startsWith('::'))) continue;
          if (!(await approve('phone', verb + ' ' + argstr))) { continue; }
          foundCommand = true;
          setStatus('running ' + verb + '…', '#ffcc00');
          const tC = Date.now();
          const r = await callHost({ type: 'phone-command', verb, args: parsePhoneArgs(argstr) });
          logEvent('!PHONE ' + verb + ' -> ' + (Date.now() - tC) + 'ms' + (r && r.shotB64 ? (', shotB64=' + r.shotB64.length + 'b scale=' + r.shotScale) : ''));
          const result = r && !r.error ? r.result : ('error: ' + (r && r.error));
          if (r && r.shotB64) {
            setStatus('attaching screenshot…', '#ffcc00');
            if (/\bgrid\b/i.test(argstr)) {
              const tg = Date.now();
              const g = await drawGridB64(r.shotB64, r.shotMime, r.shotScale);
              logEvent('grid draw ' + (Date.now() - tg) + 'ms ' + (g ? ('ok b64=' + g.b64.length + 'b') : 'FAILED'));
              if (g) images.push(g);
              else { images.push({ b64: r.shotB64, mime: r.shotMime }); setStatus('grid draw failed — plain shot', '#ff9800'); }
            } else {
              images.push({ b64: r.shotB64, mime: r.shotMime });
            }
          }
          if (result != null) results.push('**Phone:** `' + verb + ' ' + argstr + '`\n**Result:**\n```\n' + (typeof result === 'object' ? JSON.stringify(result) : String(result)) + '\n```');
        }
        else if (s.startsWith('!FILE ')) {
          const raw = s.substring(6);
          const parts = raw.split('::');
          const reason = parts[1] ? parts[1].trim() : 'No reason provided';
          const match = parts[0].trim().match(/^(\w+)\s+([^\s]+)(?:\s+([\s\S]+))?$/);
          if (match) {
            const action = match[1], target = match[2];
            const content = match[3] ? match[3].replace(/\\n/g, '\n') : '';
            if (!(await approve('file op', action + ' ' + target))) { continue; }
            foundCommand = true;
            const r = await callHost({ type: 'file-op', action, target, content, reason });
            const result = r && !r.error ? r.result : ('error: ' + (r && r.error));
            if (result != null) results.push('**File Op:** `' + action + ' ' + target + '`\n**Result:** ' + (typeof result === 'object' ? JSON.stringify(result) : String(result)));
          }
        }
      }
      if (hadCommandSyntax) stallStreak = 0;   // the model is acting — not stalled
      if (foundCommand) {
        if (myEpoch !== epoch) { logEvent('batch aborted before send (Stop pressed)'); return; }
        lastBatch = text; try { localStorage.setItem(LAST_KEY, text); } catch (e) {} updateLast();
        const k = hash(text);
        const failedToRun = results.some(r => /No answer from phone-bridge|is phone_bridge\.bat running|Error writing to phone-bridge inbox|phone-bridge not found/i.test(String(r)));
        if (results.length > 0 && !failedToRun) {
          setStatus('done ✓', '#4caf50');
          await deliver(results.join('\n\n---\n\n'), images);
        } else if (!retried.has(k)) {
          retried.add(k);
          setStatus('no reply — auto-rerunning…', '#ff9800');
          setTimeout(() => queueBatch(text), 1500);   // rerun through the queue, never concurrently
        } else {
          setStatus('failed ✗ — use Re-run', '#ff5555');
          if (results.length > 0) await deliver(results.join('\n\n---\n\n'), images);
        }
      }
      if (!hadCommandSyntax && surveyOn && myEpoch === epoch && !isPaused()) handleStall(text);   // no command while driving = stall
    } finally { busy = false; lastActivity = Date.now(); flushLogs().catch(() => {}); }
  }

  async function deliver(text, images) {
    lastActivity = Date.now();
    const c = await cfg();
    const autoReturn = !!(c && (c.autoReturnToChat || c.autoAllow));
    if (!autoReturn) { if (images && images.length) await attachImages(images); else await clearAttachments(); A.setInput('[PC Link result — review, then press Enter to send]\n' + text); return; }
    setPending({ text, images, attempts: 0, attached: false });
    await flushPending();          // sends now if the tab is focused; otherwise waits for focus/visibility
  }

  // Typing into Gemini's composer (and attaching images) only works while the tab is focused+visible.
  // While it's hidden we keep the result pending and flush it the moment the tab comes back.
  function isActive() { try { return !document.hidden && document.hasFocus(); } catch (e) { return true; } }
  async function flushPending() {
    if (!pending) return;                              // NOT gated on busy: the in-batch deliver must be able to send
    if (flushing) { logEvent('flush skipped: already in progress'); return; }   // prevent concurrent flush = duplicate attach/send
    if (isPaused()) { try { setStatus('⏸ Gemini limit — holding result until reset', '#ff9800'); } catch (e) {} logEvent('flush held: paused (limit)'); return; }
    if (!isActive() && !surveyOn) { try { setStatus('⏸ focus this tab to send the result', '#ff9800'); } catch (e) {} logEvent('flush held: tab not focused/visible (manual mode)'); return; }
    flushing = true;
    try {
      const p = pending;
      const myEpoch = epoch;
      logEvent('flushing result (images=' + (p.images ? p.images.length : 0) + ', attempt ' + (p.attempts + 1) + ', attached=' + !!p.attached + ')');
      if (!p.attached) {
        if (p.images && p.images.length) await attachImages(p.images);
        else await clearAttachments();                 // no image this batch → drop any leftover so it can't ride along
        p.attached = true; setPending(p);
      }
      for (let i = 0; i < 3 && pending; i++) {
        if (myEpoch !== epoch) { logEvent('send aborted (Stop pressed)'); return; }
        lastActivity = Date.now();
        if (await trySendOnce(p.text)) { clearPending(); setStatus('done ✓', '#4caf50'); return; }
        if (pending) { pending.attempts++; setPending(pending); }
        if (!isActive()) return;     // tab went away mid-send; resume when it's focused again
        await sleep(1000);
      }
    } finally { flushing = false; }
  }

  // ---------- scan for new model replies ----------
  const processedEl = new WeakSet();
  const preAtLoad = new WeakSet();
  const scheduled = new WeakSet();        // elements already queued for the ready-check
  const loadAt = Date.now();
  const graceUntil = loadAt + 8000;       // everything on screen in the first 8s = history
  const RAN_GUARD_MS = 60000;             // for 60s after load, also skip anything we've run before
                                          // (catches old commands that re-render slowly after a refresh)

  // Only execute a reply's commands once Gemini has FINISHED generating and the text has stopped
  // growing — otherwise a mid-stream pause makes us run a partial message and drop later commands.
  async function processWhenReady(el) {
    const startedAt = Date.now();
    logEvent('reply detected; waiting for generation (gen=' + isGenerating() + ')');
    // 1) wait until generation stops (capped, in case the stop-button selector is off).
    while (isGenerating() && Date.now() - startedAt < 30000) await sleep(500);
    // 2) wait until the message text stops changing (selector-independent safety net).
    let prev = A.getText(el);
    for (let i = 0; i < 25; i++) {
      await sleep(700);
      const cur = A.getText(el);
      if (cur === prev) break;
      prev = cur;
    }
    if (!el.isConnected || processedEl.has(el)) return;
    const t = A.getText(el);                               // the FINAL text, so every command line is present
    if (A.isNoise ? A.isNoise(t) : !t) return;
    if (isPaused()) { setStatus('⏸ Gemini limit — not running commands (paused)', '#ff5555'); logEvent('skipped: paused (limit)'); return; }
    logEvent('executing reply (len=' + t.length + ') after ' + (Date.now() - startedAt) + 'ms wait');
    if (!isDriver()) { logEvent('passive tab: another Gemini tab is the driver — not executing this reply'); return; }
    processedEl.add(el);
    markRan(hash(t.replace(/\s+/g, ' ')));
    queueBatch(t);   // queue — one batch at a time
  }

  function scan() {
    document.querySelectorAll(A.messageSelector).forEach(el => {
      if (A.skip && A.skip(el)) return;
      const t = A.getText(el);
      if (A.isNoise ? A.isNoise(t) : !t) return;
      if (processedEl.has(el) || scheduled.has(el)) return;
      if (Date.now() < graceUntil) preAtLoad.add(el);
      if (preAtLoad.has(el)) return;                       // present at load = history, never auto-run
      // Backstop for history that renders AFTER the 8s grace (long chats re-rendering on refresh):
      // within 20s of load, skip any message whose text we've already executed before.
      if (Date.now() - loadAt < RAN_GUARD_MS && ran.has(hash(A.getText(el).replace(/\s+/g, ' ')))) return;
      scheduled.add(el);
      setTimeout(() => processWhenReady(el), 1200);
    });
  }
  new MutationObserver(scan).observe(document.body, { childList: true, subtree: true, characterData: true });
  scan();

  // When the tab returns to the foreground, catch up: re-scan for a reply we missed while Chrome
  // throttled this background tab, and flush a result that was waiting for focus.
  function onForeground() { try { scan(); } catch (e) {} if (!busy) flushPending().catch(() => {}); }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) onForeground(); });
  window.addEventListener('focus', onForeground);

  // ---------- watchdog: keep re-sending the latest undelivered result (auto mode only) ----------
  setInterval(async () => {
    try {
      const c = await cfg();
      if (!c || !c.autoAllow) return;
      if (isPaused()) return;
      if (busy || !pending) return;
      if (pending.attempts >= 12) { clearPending(); return; }
      if (isGenerating()) return;
      await flushPending();
    } catch (e) {}
  }, 5000);
})();
