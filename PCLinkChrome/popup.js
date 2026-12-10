// PC Link popup — reads/writes the safe toggles in config.json via the native host.
const BOOLS = ['autoAllow', 'autoReturnToChat', 'autoAllowPhone', 'showSkipped', 'pauseOnLimit'];
const statusEl = document.getElementById('status');
const errEl = document.getElementById('err');

function host(payload) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage({ channel: 'pclink', payload }, (resp) => {
        if (chrome.runtime.lastError) { resolve({ error: chrome.runtime.lastError.message }); return; }
        resolve(resp || {});
      });
    } catch (e) { resolve({ error: String(e && e.message) }); }
  });
}

function fill(cfg) {
  if (!cfg) return;
  BOOLS.forEach(k => { const el = document.getElementById(k); if (el) el.checked = !!cfg[k]; });
  const cd = document.getElementById('sendCooldownSec');
  if (cd) cd.value = Number(cfg.sendCooldownSec != null ? cfg.sendCooldownSec : 8);
}

function flash(msg, isErr) {
  if (isErr) { errEl.textContent = msg; statusEl.textContent = ''; }
  else { statusEl.textContent = msg; errEl.textContent = ''; setTimeout(() => { statusEl.textContent = ''; }, 1500); }
}

async function load() {
  const r = await host({ type: 'get-config' });
  if (r.error) { flash('Can’t reach the native host. Is it installed? (see SETUP.md)', true); return; }
  fill(r);
}

async function save(changes) {
  const r = await host({ type: 'set-config', changes });
  if (r.error) { flash(r.error, true); return; }
  if (r.config) fill(r.config);
  flash('Saved ✓', false);
}

document.addEventListener('DOMContentLoaded', () => {
  load();
  BOOLS.forEach(k => {
    const el = document.getElementById(k);
    if (el) el.addEventListener('change', () => save({ [k]: el.checked }));
  });
  const cd = document.getElementById('sendCooldownSec');
  if (cd) cd.addEventListener('change', () => save({ sendCooldownSec: Number(cd.value) }));
});
