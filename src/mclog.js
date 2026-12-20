// Turns Minecraft server log messages into activity events (joins, chat, deaths, advancements, server start/stop,
// lag warnings, op/ban/whitelist changes made in game...). Pure functions so they can be unit-tested; the activity
// module adds timestamps, storage and dedupe.
import { DEATH_TEMPLATES } from './deaths.js';

const NAME = '[A-Za-z0-9_.\\-]{1,32}'; // player names (vanilla: 3-16 of [A-Za-z0-9_], fake/bedrock-bridge names vary)
const NAME_RE = new RegExp(`^${NAME}$`);
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Death templates → regexes with named groups (p = victim, k = killer, w = weapon).
const DEATHS = DEATH_TEMPLATES.map((t) => {
  let src = ''; let rest = t; const order = [];
  for (;;) {
    const m = rest.match(/%(\d)\$s/);
    if (!m) { src += esc(rest); break; }
    src += esc(rest.slice(0, m.index));
    const g = { 1: 'p', 2: 'k', 3: 'w' }[m[1]];
    src += order.includes(g) ? `\\k<${g}>` : g === 'p' ? `(?<p>${NAME})` : `(?<${g}>.+?)`;
    order.push(g);
    rest = rest.slice(m.index + m[0].length);
  }
  return new RegExp(`^${src}$`);
});

const ADMIN = [
  [/^Made (\S+) a server operator$/, (m) => ({ kind: 'op', player: m[1] })],
  [/^Made (\S+) no longer a server operator$/, (m) => ({ kind: 'deop', player: m[1] })],
  [/^Banned IP (\S+): (.*)$/, (m) => ({ kind: 'ipban', player: null, text: m[2], data: { ip: m[1] } })],
  [/^Unbanned IP (\S+)$/, (m) => ({ kind: 'ipban', player: null, text: null, data: { ip: m[1], removed: true } })],
  [/^Banned (\S+): (.*)$/, (m) => ({ kind: 'ban', player: m[1], text: m[2] })],
  [/^Unbanned (\S+)$/, (m) => ({ kind: 'pardon', player: m[1] })],
  [/^Kicked (\S+): (.*)$/, (m) => ({ kind: 'kick', player: m[1], text: m[2] })],
  [/^Added (\S+) to the whitelist$/, (m) => ({ kind: 'whitelist', player: m[1], data: { action: 'add' } })],
  [/^Removed (\S+) from the whitelist$/, (m) => ({ kind: 'whitelist', player: m[1], data: { action: 'remove' } })],
];

// msg: the message part of a log line (after "[time] [thread/LEVEL]: "). Returns an event
// { kind, player, text, data } or an internal hint (kind starting with "_") or null.
export function parseMessage(msg, { level = 'INFO', known } = {}) {
  if (!msg) return null;
  let m;
  if (level === 'WARN' && (m = msg.match(/^Can't keep up! Is the server overloaded\? Running (\d+)ms or (\d+) ticks behind/)))
    return { kind: 'lag', player: null, text: null, data: { ms: Number(m[1]), ticks: Number(m[2]) } };
  if ((m = msg.match(/^Done \(([\d.,]+)s\)! For help/))) return { kind: 'start', player: null, text: null, data: { boot: parseFloat(m[1].replace(',', '.')) } };
  if ((m = msg.match(/^Starting minecraft server version (.+)$/))) return { kind: '_version', version: m[1].trim() };
  if (msg === 'Stopping server') return { kind: 'stop', player: null, text: null, data: null };
  if ((m = msg.match(/^This crash report has been saved to: (.+)$/))) return { kind: 'crash', player: null, text: null, data: { report: m[1].trim().replace(/^.*[\\/](crash-reports[\\/])/, '$1') } };
  if ((m = msg.match(new RegExp(`^(${NAME})\\[([^\\]]*)\\] logged in with entity id \\d+ at \\(\\[?[^\\]]*?\\]?\\s*(-?[\\d.]+), (-?[\\d.]+), (-?[\\d.]+)\\)`))))
    return { kind: '_login', player: m[1], ip: m[2].replace(/^\//, '').replace(/:\d+$/, ''), pos: [Number(m[3]), Number(m[4]), Number(m[5])] };
  if ((m = msg.match(new RegExp(`^(${NAME}) lost connection: (.*)$`)))) return { kind: '_lost', player: m[1], reason: m[2] };
  if ((m = msg.match(/^Disconnecting (.+?): (.+)$/))) {
    const who = m[1].match(new RegExp(`^(${NAME}) \\(`)) || m[1].match(new RegExp(`^(?:com\\.mojang\\.authlib\\.GameProfile.*?name=)(${NAME})`));
    const ip = m[1].match(/\/([\d.:a-f]+?)(?::\d+)?\)?$/i);
    if (!who) return null;
    return { kind: 'denied', player: who[1], text: m[2], data: ip ? { ip: ip[1] } : null };
  }

  let sys = false; let secure = true;
  if (msg.startsWith('System chat: ')) { sys = true; msg = msg.slice(13); }
  if (msg.startsWith('[Not Secure] ')) { secure = false; msg = msg.slice(13); }

  if ((m = msg.match(new RegExp(`^(${NAME}) \\(formerly known as (${NAME})\\) joined the game$`)))) return { kind: 'join', player: m[1], text: null, data: { formerly: m[2] } };
  if ((m = msg.match(new RegExp(`^(${NAME}) joined the game$`)))) return { kind: 'join', player: m[1], text: null, data: null };
  if ((m = msg.match(new RegExp(`^(${NAME}) left the game$`)))) return { kind: 'leave', player: m[1], text: null, data: null };
  if ((m = msg.match(new RegExp(`^(${NAME}) has (made the advancement|completed the challenge|reached the goal) \\[(.+)\\]$`))))
    return { kind: 'advancement', player: m[1], text: m[3], data: { type: { 'made the advancement': 'task', 'completed the challenge': 'challenge', 'reached the goal': 'goal' }[m[2]] } };
  if (!sys && (m = msg.match(new RegExp(`^<(${NAME})> (.*)$`)))) return { kind: 'chat', player: m[1], text: m[2], data: secure ? null : { unsigned: true } };
  if (!sys && (m = msg.match(new RegExp(`^\\* (${NAME}) (.*)$`)))) return { kind: 'chat', player: m[1], text: m[2], data: { emote: true } };
  if ((m = msg.match(/^\[([^\]:]+): (.+)\]$/))) {
    for (const [re, fn] of ADMIN) { const mm = m[2].match(re); if (mm) { const ev = fn(mm); return { text: null, data: null, ...ev, data: { ...(ev.data || {}), by: m[1] } }; } }
    return null; // other op command feedback ("[Alice: Teleported …]") is noise for the timeline
  }
  if (!sys && (m = msg.match(/^\[([^\]]+)\] (.*)$/))) {
    const from = m[1];
    const server = /^(Server|Rcon)$/i.test(from) || !NAME_RE.test(from);
    return { kind: 'say', player: server ? null : from, text: m[2], data: { from } };
  }
  // deaths: "<player> <death phrase>"
  const first = msg.match(new RegExp(`^(${NAME}) `)) || msg.match(new RegExp(` (${NAME}) that not`));
  if (first && (sys || known?.(first[1]))) {
    for (const re of DEATHS) {
      const d = msg.match(re);
      if (d) return { kind: 'death', player: d.groups.p, text: msg, data: { ...(d.groups.k ? { killer: d.groups.k } : {}), ...(d.groups.w ? { weapon: d.groups.w } : {}) } };
    }
  }
  if (sys && msg.trim()) return { kind: 'say', player: null, text: msg, data: { from: 'system' } };
  return null;
}

// Local-time epoch ms for a date (Y-M-D) and "HH:MM:SS".
export function at(date, hms) {
  const [hh, mm, ss] = hms.split(':').map(Number);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), hh, mm, ss).getTime();
}

// Parse a whole log file into timestamped events. startDate: the day the file begins (from its name), or
// { endDate } for latest.log (we walk backwards from its last-modified time). Lines before midnight roll the day.
const LINE = /^\[(\d\d:\d\d:\d\d)\] \[([^\]]*?)\/([A-Z]+)\]: ?(.*)$/;
export function parseLogText(text, { startDate, endDate, known } = {}) {
  const lines = [];
  for (const raw of text.split('\n')) { const m = raw.replace(/\r$/, '').match(LINE); if (m) lines.push({ time: m[1], level: m[3], msg: m[4] }); }
  if (!lines.length) return [];
  // assign dates
  const secs = (t) => { const [a, b, c] = t.split(':').map(Number); return a * 3600 + b * 60 + c; };
  const days = new Array(lines.length).fill(0);
  if (endDate) {
    let d = 0;
    for (let i = lines.length - 1; i > 0; i--) { days[i] = d; if (secs(lines[i - 1].time) > secs(lines[i].time) + 60) d--; }
    days[0] = d;
  } else {
    let d = 0;
    for (let i = 1; i < lines.length; i++) { if (secs(lines[i].time) + 60 < secs(lines[i - 1].time)) d++; days[i] = d; }
  }
  const base = endDate || startDate;
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const ev = parseMessage(lines[i].msg, { level: lines[i].level, known });
    if (!ev) continue;
    const day = new Date(base.getFullYear(), base.getMonth(), base.getDate() + days[i]);
    out.push({ ...ev, ts: at(day, lines[i].time), time: lines[i].time });
  }
  return out;
}

export const isPlayerName = (s) => NAME_RE.test(String(s));
