#!/usr/bin/env node
// Headless Chromium over CDP (no dependencies) for checking the UI.
//   node dev/shot.mjs URL OUT.png [--size 1440x900] [--wait 2500] [--eval "js"]... [--click "css"]... [--full]
// Steps run in the order given after the page loads; each --click/--eval waits 600 ms afterwards.
// Prints console errors and uncaught exceptions from the page, and the result of each --eval.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2);
const url = args.shift(); const out = args.shift();
if (!url || !out) { console.error('usage: shot.mjs URL OUT.png [--size WxH] [--wait ms] [--eval js] [--click css] [--type "css=>text"] [--key Enter] [--full]'); process.exit(2); }
let size = [1440, 900]; let wait = 2500; let full = false; const steps = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--size') size = args[++i].split('x').map(Number);
  else if (a === '--wait') wait = Number(args[++i]);
  else if (a === '--full') full = true;
  else if (a === '--eval') steps.push(['eval', args[++i]]);
  else if (a === '--click') steps.push(['click', args[++i]]);
  else if (a === '--type') steps.push(['type', args[++i]]);
  else if (a === '--key') steps.push(['key', args[++i]]);
  else if (a === '--sleep') steps.push(['sleep', Number(args[++i])]);
}
const CHROME = process.env.CHROME || ['/usr/bin/chromium', '/usr/bin/google-chrome-stable'].find((f) => fs.existsSync(f));
const port = 9300 + Math.floor(Math.random() * 600);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-cdp-'));
const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--hide-scrollbars',
  `--remote-debugging-port=${port}`, `--user-data-dir=${dir}`, `--window-size=${size[0]},${size[1]}`, 'about:blank'], { stdio: 'ignore' });
const cleanup = () => { try { chrome.kill('SIGKILL'); } catch {} fs.rmSync(dir, { recursive: true, force: true }); };
process.on('exit', cleanup);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let target;
for (let i = 0; i < 50 && !target; i++) {
  await sleep(150);
  try { target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === 'page'); } catch {}
}
if (!target) { console.error('chromium did not start'); process.exit(1); }
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let id = 0; const pending = new Map();
ws.onmessage = (m) => {
  const msg = JSON.parse(m.data);
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  else if (msg.method === 'Runtime.exceptionThrown') console.log('PAGE EXCEPTION:', msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
  else if (msg.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(msg.params.type)) console.log(`PAGE ${msg.params.type.toUpperCase()}:`, msg.params.args.map((a) => a.value ?? a.description).join(' '));
  else if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') console.log('PAGE LOG:', msg.params.entry.text, msg.params.entry.url || '');
};
const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
await send('Runtime.enable'); await send('Log.enable'); await send('Page.enable');
await send('Emulation.setDeviceMetricsOverride', { width: size[0], height: size[1], deviceScaleFactor: 1, mobile: size[0] < 700 });
await send('Page.navigate', { url });
await sleep(wait);
const evaluate = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  return r.result?.exceptionDetails ? `EXCEPTION ${r.result.exceptionDetails.exception?.description}` : r.result?.result?.value;
};
for (const [kind, val] of steps) {
  if (kind === 'eval') console.log('EVAL:', JSON.stringify(await evaluate(val)));
  else if (kind === 'click') {
    const r = await evaluate(`(() => { const e = document.querySelector(${JSON.stringify(val)}); if (!e) return 'not found'; e.scrollIntoView({block:'center'}); e.click(); return 'ok'; })()`);
    if (r !== 'ok') console.log(`CLICK ${val}: ${r}`);
  } else if (kind === 'type') {
    const [sel, text] = val.split('=>');
    await evaluate(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.focus(); e.value = ${JSON.stringify(text)}; e.dispatchEvent(new Event('input', {bubbles:true})); })()`);
  } else if (kind === 'key') {
    for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: val, code: val, windowsVirtualKeyCode: { Enter: 13, Escape: 27, ArrowDown: 40, ArrowUp: 38, Tab: 9 }[val] || 0 });
  } else if (kind === 'sleep') await sleep(val);
  if (kind !== 'sleep') await sleep(600);
}
let clip;
if (full) {
  const m = await send('Page.getLayoutMetrics');
  const hgt = Math.ceil(await evaluate('Math.max(document.body.scrollHeight, document.querySelector(".content")?.scrollHeight || 0)'));
  clip = { x: 0, y: 0, width: size[0], height: Math.max(size[1], hgt), scale: 1 };
  await send('Emulation.setDeviceMetricsOverride', { width: size[0], height: clip.height, deviceScaleFactor: 1, mobile: false });
  await sleep(400);
  void m;
}
const shot = await send('Page.captureScreenshot', { format: 'png', ...(clip ? { clip } : {}) });
fs.writeFileSync(out, Buffer.from(shot.result.data, 'base64'));
console.log(`saved ${out}`);
process.exit(0);
