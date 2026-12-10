#!/usr/bin/env node
/**
 * PC Link native-messaging host.
 * Chrome (the PC Link extension) launches this and talks over stdio using the native-messaging
 * framing: a 4-byte little-endian length prefix followed by a UTF-8 JSON message.
 *
 * It is a faithful port of DeepApp main.js's hardened backend (run-command / file-op / phone-command)
 * with the SAME allowlist, FORBIDDEN interpreters, path confinement and phone-bridge forwarding,
 * reading the SAME config.json. There is no UI here: approval prompts live in the content script;
 * this host always enforces the hard limits regardless of what the page sends.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');

// Deepseek_pclink root is two levels up from PCLinkChrome/nativehost/
const BASE_DIR = path.resolve(__dirname, '..', '..');
const CONFIG_FILE = path.join(BASE_DIR, 'config.json');
const DEEPAPP_DIR = path.join(BASE_DIR, 'DeepApp');
const EXT_DIR = path.resolve(__dirname, '..');            // PCLinkChrome/
const LOG_FILE = path.join(__dirname, 'pclink_host.log');
const EVENTS_LOG = path.join(__dirname, 'pclink_events.log');   // timing/diagnostic events from the content script

function log() {
  try {
    const line = '[' + new Date().toISOString() + '] ' + Array.from(arguments).join(' ') + '\n';
    fs.appendFileSync(LOG_FILE, line);
  } catch (e) {}
}

function loadConfig() {
  const def = {
    autoAllow: false, showSkipped: false, autoReturnToChat: false, autoRefresh: false,
    allowlist: ['echo', 'dir', 'type', 'whoami', 'ver', 'hostname', 'cd', 'vol', 'where', 'ffmpeg'],
    trustedFolders: [BASE_DIR],
    phoneBridgeDir: 'C:\\Users\\Espada\\Documents\\phone-bridge',
    sendCooldownSec: 8, autoRefreshSec: 20,
    telegramToken: '', telegramChatId: '',
  };
  try {
    const loaded = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    const c = Object.assign({}, def, loaded);
    if (!c.trustedFolders || !c.trustedFolders.length) c.trustedFolders = [BASE_DIR];
    return c;
  } catch (e) { return def; }
}

// ---------- interpreters / launchers / net tools: blocked even if allowlisted ----------
const FORBIDDEN = new Set([
  'python', 'python3', 'py', 'pythonw', 'start', 'powershell', 'pwsh', 'cmd', 'node',
  'wscript', 'cscript', 'mshta', 'rundll32', 'regsvr32', 'bash', 'sh', 'wsl',
  'curl', 'wget', 'certutil', 'bitsadmin', 'ftp', 'scp', 'ssh', 'nc', 'ncat', 'telnet',
]);

// ---------- path confinement (ported from main.js) ----------
const SENSITIVE = [
  '\\.ssh\\', '\\.aws\\', '\\.gnupg\\', '\\.config\\gcloud', '\\.docker\\',
  '\\appdata\\local\\google\\chrome', '\\appdata\\roaming\\mozilla', '\\appdata\\local\\microsoft\\edge',
  'id_rsa', '\\.env', '\\.git\\config', '\\ntuser.dat',
];
function trustedRoots(config) {
  const roots = (config.trustedFolders && config.trustedFolders.length) ? config.trustedFolders : [BASE_DIR];
  return roots.map(r => { try { return fs.realpathSync(r); } catch (e) { return path.resolve(r); } });
}
function resolveReal(p) {
  try { return fs.realpathSync(p); }
  catch (e) {
    let parent = path.dirname(p);
    try { parent = fs.realpathSync(parent); } catch (_) { parent = path.resolve(path.dirname(p)); }
    return path.join(parent, path.basename(p));
  }
}
function underDir(resolvedLow, dir) {
  const d = (dir.endsWith(path.sep) ? dir : dir + path.sep).toLowerCase();
  return resolvedLow === dir.toLowerCase() || resolvedLow.startsWith(d);
}
function isSensitive(resolved) {
  const low = resolved.toLowerCase();
  if (SENSITIVE.some(s => low.includes(s.toLowerCase()))) return true;
  if (low === CONFIG_FILE.toLowerCase()) return true;          // never let the model rewrite its own config
  if (underDir(low, DEEPAPP_DIR)) return true;                 // or the DeepApp code
  if (underDir(low, EXT_DIR)) return true;                     // or the extension / this host
  return false;
}
function checkInsideTrusted(absPath, config) {
  const resolved = resolveReal(absPath);
  if (isSensitive(resolved)) return { ok: false, resolved, reason: 'a blocked/sensitive location' };
  const low = (resolved + path.sep).toLowerCase();
  const ok = trustedRoots(config).some(root => {
    const r = (root.endsWith(path.sep) ? root : root + path.sep).toLowerCase();
    return low.startsWith(r) || resolved.toLowerCase() === root.toLowerCase();
  });
  return { ok, resolved, reason: ok ? null : 'outside your trusted folders' };
}
const SHELL_META = /[&|<>^%`\n\r\u0000]/;
function tokenize(cmd) {
  const out = []; let cur = '', q = false;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (c === '"') { q = !q; continue; }
    if (!q && /\s/.test(c)) { if (cur) { out.push(cur); cur = ''; } continue; }
    cur += c;
  }
  if (cur) out.push(cur);
  return out;
}
function looksLikePath(a) { return a.includes('\\') || /^[A-Za-z]:/.test(a) || a.startsWith('..') || a.startsWith('/'); }
function resolveTarget(target, config) {
  const t = String(target || '');
  if (path.isAbsolute(t)) return t;
  const underBase = path.resolve(BASE_DIR, t);
  try { if (fs.existsSync(underBase)) return underBase; } catch (e) {}
  const parts = t.replace(/^[\\/]+/, '').split(/[\\/]/);
  const seg = (parts[0] || '').toLowerCase();
  for (const root of (config.trustedFolders || [])) {
    if (path.basename(root).toLowerCase() === seg) {
      const rest = parts.slice(1).join(path.sep);
      return rest ? path.join(root, rest) : root;
    }
  }
  return underBase;
}

// ---------- clipboard without Electron (host's own trusted code, not model-controlled) ----------
function clipboardWrite(text) {
  return new Promise((resolve) => {
    try {
      const p = spawn('clip', { shell: false });
      p.on('error', () => resolve('Error: clip unavailable'));
      p.on('close', () => resolve('Copied to clipboard'));
      p.stdin.write(String(text)); p.stdin.end();
    } catch (e) { resolve('Error: ' + e.message); }
  });
}
function clipboardRead() {
  return new Promise((resolve) => {
    execFile('powershell', ['-NoProfile', '-Command', 'Get-Clipboard -Raw'], { timeout: 8000, maxBuffer: 1024 * 1024 },
      (err, stdout) => resolve(err ? '(clipboard empty)' : (String(stdout).replace(/\r?\n$/, '') || '(clipboard empty)')));
  });
}

// ---------- phone-bridge forwarding (ported from main.js) ----------
const PHONE_BLOCK = new Set(['pc', 'restart', 'startup', 'tcpip', 'net']);
function formatPhone(r) {
  try {
    if (r && typeof r === 'object') {
      if (Array.isArray(r.ui)) {
        const lines = r.ui.map(e => {
          const label = e.text || e.desc || (e.rid ? ('[' + e.rid + ']') : '');
          if (!label && !e.edit) return null;
          const f = (e.click ? 'C' : '-') + (e.edit ? 'E' : '-');
          const c = e.center ? e.center.join(',') : '';
          return f + ' ' + c + ' ' + (e.cls || '') + ' ' + label;
        }).filter(Boolean).join('\n');
        const head = Object.assign({}, r); delete head.ui;
        return JSON.stringify(head) + '\n--- screen ---\n' + lines;
      }
      return JSON.stringify(r);
    }
    return String(r);
  } catch (e) { return String(r); }
}
function phoneCommand(verb, args, config) {
  verb = String(verb || '').trim();
  args = args || {};
  if (!verb) return Promise.resolve('Refused: no phone verb given.');
  if (PHONE_BLOCK.has(verb.toLowerCase()))
    return Promise.resolve("Refused: '" + verb + "' runs on the PC or reconfigures the bridge; not available via !PHONE. Use !EXEC for PC commands.");
  const bridge = config.phoneBridgeDir || 'C:\\Users\\Espada\\Documents\\phone-bridge';
  const inbox = path.join(bridge, 'inbox'), outbox = path.join(bridge, 'outbox');
  if (!fs.existsSync(inbox)) return Promise.resolve('Error: phone-bridge not found at ' + bridge + ' (is phone_bridge.bat running?).');
  const id = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
  const timeoutMs = (args.timeout ? Number(args.timeout) * 1000 : 60000) + 2000;
  const payload = Object.assign({ id: id, cmd: verb, deadline: Date.now() + timeoutMs }, args);
  try {
    const tmp = path.join(inbox, id + '.part');
    fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
    fs.renameSync(tmp, path.join(inbox, id + '.json'));
  } catch (e) { return Promise.resolve('Error writing to phone-bridge inbox: ' + e.message); }
  const outfile = path.join(outbox, id + '.json');
  const t0 = Date.now();
  return new Promise((resolve) => {
    const tick = () => {
      if (fs.existsSync(outfile)) {
        try { const r = JSON.parse(fs.readFileSync(outfile, 'utf8')); let out = formatPhone(r); if (out.length > 8000) out = out.slice(0, 8000) + '\n...[truncated]'; resolve(out); }
        catch (e) { setTimeout(tick, 150); }
        return;
      }
      if (Date.now() - t0 > timeoutMs) { resolve('No answer from phone-bridge (is phone_bridge.bat running?).'); return; }
      setTimeout(tick, 200);
    };
    tick();
  });
}

// ---------- run-command (ported) ----------
function runCommand(cmd, reason, config) {
  cmd = String(cmd || '');
  if (SHELL_META.test(cmd)) return Promise.resolve('Refused: shell metacharacters (& | > < ^ % ` newline) are not allowed.');
  const argv = tokenize(cmd);
  if (!argv.length) return Promise.resolve('Refused: empty command.');
  const name = argv[0].toLowerCase();
  if (FORBIDDEN.has(name)) return Promise.resolve("Refused: '" + name + "' can run arbitrary code and is blocked by this bridge.");
  if (!config.allowlist.map(s => String(s).toLowerCase()).includes(name)) return Promise.resolve("Refused: '" + name + "' is not on the allowlist.");
  for (const a of argv.slice(1)) {
    if (looksLikePath(a)) {
      const abs = path.isAbsolute(a) ? a : path.resolve(BASE_DIR, a);
      const chk = checkInsideTrusted(abs, config);
      if (!chk.ok) return Promise.resolve("Refused: path argument '" + a + "' is " + chk.reason + '.');
    }
  }
  return new Promise((resolve) => {
    execFile('cmd', ['/d', '/s', '/c', ...argv], { cwd: BASE_DIR, timeout: 1800000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      if (stdout || stderr) resolve(String(stdout || stderr));
      else if (error) resolve(String(error.message || error || 'Command failed.'));
      else resolve('Executed successfully (no output)');
    });
  });
}

// ---------- file-op (ported) ----------
async function fileOp(action, target, content, reason, config) {
  if (action === 'read' && target === 'clipboard') return clipboardRead();
  if (action === 'write' && target === 'clipboard') return clipboardWrite(content);
  const abs = resolveTarget(target, config);
  const chk = checkInsideTrusted(abs, config);
  if (!chk.ok) return 'Access denied: target is ' + chk.reason + '.';
  const targetPath = chk.resolved;
  try {
    if (action === 'write' || action === 'write_b64') {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      if (action === 'write_b64') fs.writeFileSync(targetPath, Buffer.from(content, 'base64'));
      else fs.writeFileSync(targetPath, content, 'utf8');
      return 'Wrote to ' + targetPath;
    } else if (action === 'read') {
      return fs.readFileSync(targetPath, 'utf8');
    } else if (action === 'list') {
      return fs.readdirSync(targetPath).join('\n');
    } else if (action === 'delete') {
      if (fs.statSync(targetPath).isDirectory()) fs.rmdirSync(targetPath);
      else fs.unlinkSync(targetPath);
      return 'Deleted ' + targetPath;
    }
    return 'Unknown action: ' + action;
  } catch (err) { return 'Error: ' + err.message; }
}

// ---------- settings the popup may change (deliberately NOT trustedFolders / allowlist) ----------
const SETTABLE = new Set(['autoAllow', 'autoReturnToChat', 'autoAllowPhone', 'showSkipped', 'sendCooldownSec', 'pauseOnLimit']);
function currentToggles(c) {
  return {
    autoAllow: !!c.autoAllow, autoReturnToChat: !!c.autoReturnToChat,
    autoAllowPhone: !!c.autoAllowPhone, showSkipped: !!c.showSkipped,
    pauseOnLimit: c.pauseOnLimit !== false,          // default ON: freeze when Gemini hits its limit
    sendCooldownSec: Number(c.sendCooldownSec || 8),
  };
}
function setConfig(changes) {
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch (e) { cfg = {}; }
  for (const k of Object.keys(changes || {})) {
    if (!SETTABLE.has(k)) continue;                       // ignore anything outside the safe set
    if (k === 'sendCooldownSec') { const v = Number(changes[k]); if (isFinite(v) && v >= 0) cfg[k] = v; }
    else cfg[k] = !!changes[k];
  }
  try { fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf8'); }
  catch (e) { return { error: 'write failed: ' + e.message }; }
  return { ok: true, config: currentToggles(cfg) };
}

// ---------- remote control (Telegram) ----------
// A separate always-on helper (telegram_bridge.py) drops remote_cmd.json here; the content script
// polls for it. consume-once; ignore anything older than 2 min so a stale command can't fire late.
function pollRemote() {
  const f = path.join(__dirname, 'remote_cmd.json');
  try {
    if (!fs.existsSync(f)) return { action: null };
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    try { fs.unlinkSync(f); } catch (e) {}
    const ts = Number(j.ts || 0);
    if (ts && Date.now() - ts > 120000) return { action: null, stale: true };
    return { action: String(j.action || '') || null };
  } catch (e) { return { action: null }; }
}
function telegramSend(text, config) {
  return new Promise((resolve) => {
    const token = config.telegramToken, chat = config.telegramChatId;
    if (!token || !chat) { resolve({ error: 'telegram not configured' }); return; }
    const https = require('https');
    const data = JSON.stringify({ chat_id: chat, text: String(text) });
    const req = https.request({ hostname: 'api.telegram.org', path: '/bot' + token + '/sendMessage',
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }, timeout: 8000 },
      (res) => { res.on('data', () => {}); res.on('end', () => resolve({ ok: true })); });
    req.on('error', (e) => resolve({ error: String(e && e.message) }));
    req.on('timeout', () => { try { req.destroy(); } catch (e) {} resolve({ error: 'timeout' }); });
    req.write(data); req.end();
  });
}

// ---------- dispatch ----------
async function handle(msg) {
  const config = loadConfig();
  const type = msg && msg.type;
  if (type === 'ping') return { ok: true, alive: true };
  if (type === 'log') {
    try {
      const lines = (msg.lines || []).map(e => '[' + new Date(e.t || Date.now()).toISOString() + '] ' + String(e.m)).join('\n');
      if (lines) {
        fs.appendFileSync(EVENTS_LOG, lines + '\n');
        const st = fs.statSync(EVENTS_LOG);
        if (st.size > 400000) { const d = fs.readFileSync(EVENTS_LOG, 'utf8').split('\n'); fs.writeFileSync(EVENTS_LOG, d.slice(-2000).join('\n')); }   // trim
      }
    } catch (e) {}
    return { ok: true };
  }
  if (type === 'get-docs') {
    // Re-prime a forgetful model. Default = the short cheat-sheet block in AI_README (cheap on context);
    // mode:'full' = the complete guide (AI_README + EXPERIENCE).
    if (msg.mode === 'full') {
      const out = [];
      for (const f of ['AI_README.md', 'EXPERIENCE.md']) {
        try { out.push('===== ' + f + ' =====\n' + fs.readFileSync(path.join(BASE_DIR, f), 'utf8')); }
        catch (e) { out.push('(' + f + ' not found)'); }
      }
      return { result: out.join('\n\n') };
    }
    try {
      const txt = fs.readFileSync(path.join(BASE_DIR, 'AI_README.md'), 'utf8');
      const m = txt.match(/<!--\s*CHEAT:START\s*-->([\s\S]*?)<!--\s*CHEAT:END\s*-->/);
      return { result: (m ? m[1].trim() : txt) + '\n\n(Reply `!DOCS full` for the complete guide.)' };
    } catch (e) { return { result: '(AI_README.md not found)' }; }
  }
  if (type === 'get-env') return { allowlist: config.allowlist, trustedFolders: config.trustedFolders, autoAllow: !!config.autoAllow };
  if (type === 'get-config') return Object.assign({
    autoRefresh: config.autoRefresh !== false, autoRefreshSec: Number(config.autoRefreshSec || 20),
  }, currentToggles(config));
  if (type === 'set-config') return setConfig(msg.changes);
  if (type === 'poll-remote') return pollRemote();
  if (type === 'telegram-send') return await telegramSend(msg.text, config);
  if (type === 'run-command') return { result: await runCommand(msg.cmd, msg.reason, config) };
  if (type === 'file-op') return { result: await fileOp(msg.action, msg.target, msg.content, msg.reason, config) };
  if (type === 'phone-command') {
    const result = await phoneCommand(msg.verb, msg.args, config);
    const out = { result };
    // If the phone result carries a screenshot path, read the jpg and hand its bytes to the
    // extension so it can ATTACH the image to the composer (Gemini vision needs pixels, not a path).
    try {
      const m = /"shot":\s*"([^"]+)"/.exec(String(result));
      if (m) {
        const bridge = config.phoneBridgeDir || 'C:\\Users\\Espada\\Documents\\phone-bridge';
        const rel = m[1].replace(/\\\\/g, '\\');
        const abs = path.isAbsolute(rel) ? rel : path.join(bridge, rel);
        const chk = checkInsideTrusted(abs, config);                 // confine to trusted folders
        if (chk.ok) {
          const st = fs.statSync(chk.resolved);
          if (st.isFile() && st.size < 900000) {                     // keep under the native-messaging message cap
            out.shotB64 = fs.readFileSync(chk.resolved).toString('base64');
            out.shotMime = chk.resolved.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg';
            const sm = /"shot_scale":\s*([\d.]+)/.exec(String(result));
            out.shotScale = sm ? Number(sm[1]) : 0.5;      // so the extension can label a grid in device coords
          } else { out.shotNote = 'screenshot too large to attach (' + st.size + ' bytes)'; }
        }
      }
    } catch (e) {}
    return out;
  }
  return { error: 'unknown message type: ' + String(type) };
}

// ---------- native-messaging stdio framing ----------
function sendMessage(obj) {
  const json = Buffer.from(JSON.stringify(obj), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(json.length, 0);
  process.stdout.write(Buffer.concat([header, json]));
}

let buf = Buffer.alloc(0);
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (buf.length >= 4) {
    const len = buf.readUInt32LE(0);
    if (buf.length < 4 + len) break;
    const body = buf.slice(4, 4 + len);
    buf = buf.slice(4 + len);
    let msg = null;
    try { msg = JSON.parse(body.toString('utf8')); } catch (e) { log('bad json', e.message); continue; }
    const id = msg && msg.id;
    Promise.resolve(handle(msg))
      .then((res) => sendMessage(Object.assign({ id }, res)))
      .catch((e) => { log('handler error', e && e.message); sendMessage({ id, error: String(e && e.message || e) }); });
  }
});
process.stdin.on('end', () => process.exit(0));
process.on('uncaughtException', (e) => { log('uncaught', e && e.stack || e); });
log('host started; base=' + BASE_DIR);
