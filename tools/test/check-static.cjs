#!/usr/bin/env node
// Static contract checks for the HemoPaws pre-release suite.
// Usage: node tools/test/check-static.cjs <manifest|input|cat|window> [project-root]
const fs = require('node:fs');
const path = require('node:path');

const mode = process.argv[2];
const root = path.resolve(process.argv[3] || path.join(__dirname, '..', '..'));
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const exists = (rel) => fs.existsSync(path.join(root, rel));

function manifest() {
  const problems = [];
  for (const name of ['manifest.json', 'manifest.firefox.json']) {
    const rel = `browser-extension/${name}`;
    if (!exists(rel)) {
      if (name === 'manifest.json') problems.push(`${rel} missing`);
      continue;
    }
    let m;
    try { m = JSON.parse(read(rel)); } catch (e) { problems.push(`${rel} is not valid JSON`); continue; }
    if (m.manifest_version !== 3) problems.push(`${rel}: manifest_version must be 3`);
    const hosts = m.host_permissions || [];
    for (const h of hosts) if (!/^http:\/\/127\.0\.0\.1:8765\//.test(h)) problems.push(`${rel}: unexpected host permission ${h}`);
    if (!hosts.some((h) => /127\.0\.0\.1:8765/.test(h))) problems.push(`${rel}: missing local state host permission`);
    for (const p of m.permissions || []) if (!['storage'].includes(p)) problems.push(`${rel}: unexpected permission ${p}`);
    const cs = (m.content_scripts || []).flatMap((c) => c.matches || []);
    if (!cs.includes('http://*/*') || !cs.includes('https://*/*')) problems.push(`${rel}: content script must run on regular http/https pages`);
    if (cs.some((c) => c === '<all_urls>')) problems.push(`${rel}: <all_urls> is too broad`);
  }
  if (!exists('browser-extension/background.js')) problems.push('browser-extension/background.js missing');
  else {
    const bg = read('browser-extension/background.js');
    if (!bg.includes('127.0.0.1:8765')) problems.push('background.js does not target 127.0.0.1:8765');
    if (!bg.includes('/state/extension')) problems.push('background.js does not poll /state/extension');
  }
  if (!exists('browser-extension/content.js')) problems.push('browser-extension/content.js missing');
  if (problems.length) { console.log(problems.join('; ')); process.exit(1); }
  console.log('extension manifest: MV3, local-only state host, storage-only permission, http/https content script');
}

function input() {
  const src = read('planner/bridge.c');
  const m = src.match(/int64_t\s+hp_key_mask\s*\([^)]*\)\s*\{([\s\S]*?)\n\}/);
  if (!m) { console.log('hp_key_mask() not found in planner/bridge.c'); process.exit(1); }
  const body = m[1].replace(/\s+/g, ' ').trim();
  const returns = [...body.matchAll(/return\s+([^;]+);/g)].map((r) => r[1].trim());
  if (!returns.length) { console.log(`hp_key_mask() has no return: ${body}`); process.exit(1); }
  const okReturn = (r) => /^0$/.test(r) || /^1\s*<<\s*\w+$/.test(r) || /^g_atomic_int_get\(\s*&key_bits\s*\)$/.test(r) || /^__atomic_load_n\(\s*&key_bits\s*,\s*__ATOMIC_RELAXED\s*\)$/.test(r);
  const bad = returns.filter((r) => !okReturn(r));
  if (bad.length) { console.log(`hp_key_mask() must return 0, 1<<key, or the key_bits mask; unexpected return: ${bad.join(', ')}`); process.exit(1); }
  // key_bits must only ever be written as 0 or single-key bit set/clear operations.
  const writes = [...src.matchAll(/(?:g_atomic_int_set|__atomic_store_n)\(\s*&key_bits\s*,\s*([^;]+?)(?:,\s*__ATOMIC_RELAXED\s*)?\)\s*;/g)].map((w) => w[1].trim());
  const okWrite = (w) => /^0$/.test(w) || /^\(\s*1\s*<<\s*\w+\s*\)$/.test(w) || /^m\s*\|\s*\(?\s*\(gint64\)1\s*<<\s*\w+\s*\)?$/.test(w) || /^m\s*&\s*~\s*\(?\s*\(gint64\)1\s*<<\s*\w+\s*\)?$/.test(w);
  const badWrites = writes.filter((w) => !okWrite(w));
  if (!writes.length) { console.log('no writes to key_bits found; cannot verify single-key mask contract'); process.exit(1); }
  if (badWrites.length) { console.log(`key_bits written with non-single-bit value: ${badWrites.join(' | ')}`); process.exit(1); }
  const banned = ['gdk_keyval_to_unicode', 'XLookupString', 'XRecord', 'gdk_event_get_string', 'xkb_state_key_get_utf8', 'gdk_keyval_name'];
  const hits = banned.filter((b) => src.includes(b));
  if (hits.length) { console.log(`key content capture API present in bridge.c: ${hits.join(', ')}`); process.exit(1); }
  const kh = src.match(/static\s+gboolean\s+key\s*\([^)]*\)\s*\{([^}]*)\}/);
  if (kh && /keyval|->key\b|->string/.test(kh[1])) {
    console.log(`GTK key handler inspects key content: ${kh[1].replace(/\s+/g, ' ').trim()}`);
    process.exit(1);
  }
  console.log(`hp_key_mask returns ${returns.join(' / ')}; key_bits written only with 0 or single-key 1<<bit set/clear (${writes.length} write sites); no key content APIs`);
}

function cat() {
  const problems = [];
  const bridge = read('planner/bridge.c');
  const session = read('planner/session.blood');
  const main = read('planner/main.blood');
  const mix = exists('planner/mix.blood') ? read('planner/mix.blood') : '';
  if (!/enqueue\s*\(\s*8\s*\)/.test(bridge)) problems.push('bridge.c does not enqueue cat-click event 8');
  if (!/id\s*==\s*8\s*\{[\s\S]{0,300}?Desktop\.show\s*\(\s*10\s*,\s*1\s*\)/.test(session)) problems.push('session.blood does not open controls (window 10) on event 8');
  if (!/id\s*==\s*8\s*\{[\s\S]{0,400}?(play_effect\s*\(|chirp_left\s*=)[\s\S]{0,250}?Desktop\.show\s*\(\s*10\s*,\s*1\s*\)/.test(session)) problems.push('session.blood does not trigger the cat-click sound (play_effect/chirp) on event 8 before opening controls');
  if (!/Desktop\.pose\s*\(\s*\)/.test(main)) problems.push('main.blood does not query Desktop.pose()');
  if (!/play_effect\s*\(/.test(main) || !/Desktop\.get\s*\(\s*49\s*\)/.test(main)) problems.push('main.blood has no key/click sound effect gated by the key-sounds setting (49)');
  if (!/fn\s+play_effect/.test(mix + main)) problems.push('play_effect implementation not found');
  if (problems.length) { console.log(problems.join('; ')); process.exit(1); }
  console.log('cat click -> event 8 -> plays click sound (play_effect/chirp) and opens controls; key-sound path gated by settings 49/47');
}

function windowHidden() {
  const problems = [];
  const bridge = read('planner/bridge.c');
  const main = read('planner/main.blood');
  const lib = exists('planner/lib.blood') ? read('planner/lib.blood') : '';
  const renderBody = (main.match(/fn\s+render\s*\([^)]*\)[^{]*\{([\s\S]*?)\n\}/) || ['', ''])[1];
  if (!/Desktop\.pose\s*\(\s*\)/.test(renderBody)) problems.push('render() does not call Desktop.pose() unconditionally');
  if (/Desktop\.show|w\[10\]|controls.*visible/i.test(renderBody)) problems.push('render() gates pose on controls-window visibility');
  const poseBody = (bridge.match(/int\s+hp_pose\s*\(\s*void\s*\)\s*\{([\s\S]*?)\n\}/) || ['', ''])[1];
  if (!/last_input|last_ev_time|last_key_time/.test(poseBody)) problems.push('hp_pose() does not derive the reaction from last_input/last_ev_time/last_key_time');
  if (/pet_hidden|w\[10\]|gtk_widget_get_visible/i.test(poseBody)) problems.push('hp_pose() depends on window visibility; reaction would stop when controls are hidden');
  const showBody = (bridge.match(/void\s+hp_show\s*\([^)]*\)\s*\{([\s\S]*?)\n\}/) || ['', ''])[1];
  if (/last_input|last_ev_time/.test(showBody)) problems.push('hp_show() modifies the input timestamp');
  if (!/hp_reaction/.test(lib)) problems.push('hp_reaction export missing in planner/lib.blood');
  if (problems.length) { console.log(problems.join('; ')); process.exit(1); }
  console.log('input reaction (render -> Desktop.pose -> hp_pose/last_input|last_ev_time) is independent of controls-window visibility');
}

try {
  if (mode === 'manifest') manifest();
  else if (mode === 'input') input();
  else if (mode === 'cat') cat();
  else if (mode === 'window') windowHidden();
  else { console.log('usage: check-static.cjs <manifest|input|cat|window> [root]'); process.exit(2); }
} catch (e) {
  console.log(`static check error: ${e.message}`);
  process.exit(1);
}
