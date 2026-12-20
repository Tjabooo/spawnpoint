// Shared bits for the people pages (Players, Chat, Access, Activity): Minecraft item/effect icons and English names
// (from the client assets the server downloads on first use), HUD-style health/food bars, dimension labels and the
// activity event renderer. Styles live in /css/pages/players.css under the `.pp` scope class.
import { api } from './api.js';
import { h, icon, num, prettyId, duration, useCss } from './ui.js';

export const usePeopleCss = () => useCss('/css/pages/players.css');
const strip = (id) => String(id || '').replace(/^minecraft:/, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- game assets ----------
// Icons answer with a placeholder until the client jar is downloaded; once it's ready, pending <img>s reload.
let assetsState = null; let assetsP = null;
export function assetsReady() {
  if (!assetsP) {
    assetsP = (async () => {
      for (let i = 0; i < 400; i++) {
        const s = await api.get('/api/assets/status?start=1').catch(() => null);
        if (s?.ready) return true;
        if (s?.phase === 'failed' && i > 3) return false;
        await sleep(i < 10 ? 1000 : 3000);
      }
      return false;
    })().then((ok) => {
      assetsState = ok;
      if (ok) for (const img of document.querySelectorAll('img[data-pending]')) { img.src = `${img.dataset.src}?r=1`; img.removeAttribute('data-pending'); }
      return ok;
    });
  }
  return assetsP;
}
const pending = (img, src) => { img.src = src; if (assetsState !== true) { img.dataset.src = src; img.dataset.pending = ''; assetsReady(); } return img; };
export const itemSrc = (id) => `/api/assets/item/${encodeURIComponent(String(id).includes(':') ? id : `minecraft:${id}`)}.png`;
export const itemIcon = (id, cls = '') => pending(h(`img.mc-item${cls ? '.' + cls : ''}`, { alt: '', draggable: false }), itemSrc(id));
export const texSrc = (rel) => `/api/assets/texture/${rel}.png`;
export const effectIcon = (id) => pending(h('img.mc-effect', { alt: '', draggable: false }), texSrc(`mob_effect/${strip(id)}`));

// English names (falls back to "Diamond Sword" style from the id)
export let L = {};
let langP = null;
export const loadLang = () => (langP ||= assetsReady().then((ok) => (ok ? api.get('/api/assets/lang') : {})).then((l) => (L = l || {})).catch(() => L));
export const itemName = (id) => L[`item.minecraft.${strip(id)}`] || L[`block.minecraft.${strip(id)}`] || prettyId(id);
export const effectName = (id) => L[`effect.minecraft.${strip(id)}`] || prettyId(id);
export const enchName = (id) => L[`enchantment.minecraft.${strip(id)}`] || prettyId(id);
export const entityName = (id) => L[`entity.minecraft.${strip(id)}`] || prettyId(id);
export const advTitle = (id) => { const p = strip(id); return L[`advancements.${p.replace(/\//g, '.')}.title`] || prettyId(p.split('/').pop()); };
export const advDesc = (id) => L[`advancements.${strip(id).replace(/\//g, '.')}.description`] || '';
export const roman = (n) => { n = Number(n); if (!(n > 0 && n < 40)) return String(n); const r = [['X', 10], ['IX', 9], ['V', 5], ['IV', 4], ['I', 1]]; let s = ''; for (const [k, v] of r) while (n >= v) { s += k; n -= v; } return s; };

// ---------- small displays ----------
const DIMS = { 'minecraft:overworld': ['Overworld', 'green'], 'minecraft:the_nether': ['Nether', 'red'], 'minecraft:the_end': ['The End', 'purple'] };
export const dimInfo = (d) => { const x = DIMS[d]; return x ? { label: x[0], color: x[1] } : { label: d ? prettyId(d) : 'Unknown', color: 'blue' }; };
export const dimBadge = (d) => { const i = dimInfo(d); return h(`span.badge.${i.color}`, icon('globe'), i.label); };
export const coordsText = (pos) => (pos ? pos.slice(0, 3).map((v) => Math.floor(v)).join(', ') : '–');
export const GAMEMODE = { survival: ['Survival', 'green', 'heart'], creative: ['Creative', 'gold', 'sparkles'], adventure: ['Adventure', 'blue', 'compass'], spectator: ['Spectator', 'purple', 'eye'] };
export const modeBadge = (m) => { const g = GAMEMODE[m]; return g ? h(`span.badge.${g[1]}`, icon(g[2]), g[0]) : null; };

// HUD-style bars with the game's own sprites (9×9 px, drawn at 2× like the in-game GUI)
export function hearts(health, max = 20, absorption = 0) {
  const el = h('span.mc-bar.hearts', { 'data-tip': `${num(health, 1)} / ${num(max)} health${absorption ? ` (+${num(absorption, 1)} absorption)` : ''}` });
  const n = Math.min(20, Math.ceil(max / 2));
  for (let i = 0; i < n; i++) { const v = health - i * 2; el.append(h(`i.${v >= 2 ? 'full' : v >= 1 ? 'half' : 'e0'}`)); }
  for (let i = 0; i < Math.min(10, Math.ceil(absorption / 2)); i++) { const v = absorption - i * 2; el.append(h(`i.abs.${v >= 2 ? 'full' : 'half'}`)); }
  return el;
}
export function food(level, saturation) {
  const el = h('span.mc-bar.food', { 'data-tip': `${level} / 20 food${saturation != null ? ` · ${num(saturation, 1)} saturation` : ''}` });
  for (let i = 0; i < 10; i++) { const v = level - (9 - i) * 2; el.append(h(`i.${v >= 2 ? 'full' : v >= 1 ? 'half' : 'e0'}`)); } // drains right to left
  return el;
}
export function xpBar(level, progress) {
  return h('div.mc-xp', { 'data-tip': `Level ${level} · ${Math.round((progress || 0) * 100)}% to the next` }, h('i', { style: { width: `${Math.round((progress || 0) * 100)}%` } }), h('b', String(level ?? 0)));
}

// ---------- activity events ----------
export const KIND = {
  join: { icon: 'logIn', color: 'green', label: 'Joined' }, leave: { icon: 'logOut', color: 'dim', label: 'Left' },
  chat: { icon: 'chat', color: 'fg', label: 'Chat' }, say: { icon: 'megaphone', color: 'gold', label: 'Broadcast' }, whisper: { icon: 'whisper', color: 'purple', label: 'Whisper' },
  death: { icon: 'skull', color: 'red', label: 'Death' }, advancement: { icon: 'trophy', color: 'gold', label: 'Advancement' },
  kick: { icon: 'userX', color: 'red', label: 'Kick' }, ban: { icon: 'ban', color: 'red', label: 'Ban' }, pardon: { icon: 'checkCircle', color: 'green', label: 'Unban' },
  op: { icon: 'crown', color: 'purple', label: 'Op' }, deop: { icon: 'crown', color: 'dim', label: 'De-op' }, whitelist: { icon: 'shieldCheck', color: 'blue', label: 'Whitelist' },
  ipban: { icon: 'ban', color: 'red', label: 'IP ban' }, denied: { icon: 'lock', color: 'gold', label: 'Refused' },
  start: { icon: 'play', color: 'green', label: 'Started' }, stop: { icon: 'stop', color: 'dim', label: 'Stopped' }, crash: { icon: 'alert', color: 'red', label: 'Crash' },
  lag: { icon: 'hourglass', color: 'gold', label: 'Lag' }, profile: { icon: 'layers', color: 'blue', label: 'Profile' },
};
// Filter groups for chips
export const GROUPS = [
  { id: 'presence', label: 'Joins & leaves', icon: 'logIn', kinds: ['join', 'leave', 'denied'] },
  { id: 'chat', label: 'Chat', icon: 'chat', kinds: ['chat', 'say', 'whisper'] },
  { id: 'death', label: 'Deaths', icon: 'skull', kinds: ['death'] },
  { id: 'advancement', label: 'Advancements', icon: 'trophy', kinds: ['advancement'] },
  { id: 'moderation', label: 'Moderation', icon: 'shield', kinds: ['kick', 'ban', 'pardon', 'op', 'deop', 'whitelist', 'ipban'] },
  { id: 'server', label: 'Server', icon: 'server', kinds: ['start', 'stop', 'crash', 'lag', 'profile'] },
];

// name → link that opens the player's drawer on the Players page
export const playerLink = (sid, name) => h('a.pl', { href: `/${sid}/players?p=${encodeURIComponent(name)}` }, name);

const QUIET_REASONS = /^(Disconnected|Killed|Server closed|disconnect\.quitting|.* died)$/;
// Activity event → inline nodes describing it
export function eventText(ev, sid) {
  const d = ev.data || {}; const p = ev.player ? playerLink(sid, ev.player) : null;
  const by = d.by && d.by !== 'management' ? h('span.dim', ` · by ${d.by === 'dashboard' ? 'spawnpoint' : d.by}`) : null;
  const q = (t) => (t ? h('span.quote', t) : null);
  switch (ev.kind) {
    case 'join': return [p, ' joined', d.formerly ? h('span.dim', ` (formerly ${d.formerly})`) : null];
    case 'leave': return [p, d.kicked ? ' was kicked' : ' left', d.reason && !QUIET_REASONS.test(d.reason) && !d.kicked ? h('span.dim', ` · ${d.reason}`) : null];
    case 'chat': return d.emote ? [h('i', '* ', p, ' ', ev.text)] : [p, ': ', ev.text];
    case 'say': return [h('b.say-from', `[${d.from === 'system' ? 'Server' : d.from || ev.player || 'Server'}] `), h('span', { style: d.color && d.color.startsWith('#') ? { color: d.color } : null, class: d.color && !d.color.startsWith('#') ? `mcc-${d.color}` : '' }, ev.text)];
    case 'whisper': return [h('b', d.from || 'Server'), ' → ', p, ': ', h('i', ev.text)];
    case 'death': {
      if (!ev.player || !ev.text?.includes(ev.player)) return [p, ' died', q(ev.text)];
      const i = ev.text.indexOf(ev.player);
      return [ev.text.slice(0, i), p, ev.text.slice(i + ev.player.length)];
    }
    case 'advancement': {
      const t = { challenge: ['completed the challenge', 'purple'], goal: ['reached the goal', 'blue'] }[d.type] || ['made the advancement', 'gold'];
      return [p, ` ${t[0]} `, h(`b.adv.${t[1]}`, `[${ev.text}]`)];
    }
    case 'kick': return [p, ' was kicked', q(ev.text), by];
    case 'ban': return [p, d.expires ? ` was banned until ${new Date(d.expires).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}` : ' was banned', q(ev.text), by];
    case 'pardon': return [p, ' was unbanned', by];
    case 'op': return [p, ' became an operator', d.level ? h('span.dim', ` (level ${d.level})`) : null, by];
    case 'deop': return [p, ' is no longer an operator', by];
    case 'whitelist': return [p, d.action === 'remove' ? ' was removed from the whitelist' : ' was added to the whitelist', by];
    case 'ipban': return [h('code', d.ip || '?'), d.removed ? ' was unbanned (IP)' : ' was IP-banned', q(ev.text), by];
    case 'denied': return [p, " couldn't join", q(ev.text)];
    case 'start': return ['Server started', d.version ? h('span.dim', ` · ${d.version}`) : null, d.boot ? h('span.dim', ` · ready in ${num(d.boot, 1)} s`) : null];
    case 'stop': return [d.unclean ? 'Server stopped without saying goodbye (killed or lost)' : 'Server stopped'];
    case 'crash': return ['Server crashed', d.report ? h('span.dim', ` · ${d.report}`) : null];
    case 'lag': return ['Server fell behind', d.count > 1 ? ` ${d.count} times` : '', h('span.dim', ` · worst ${num((d.ms || 0) / 1000, 1)} s (${num(d.ticks || 0)} ticks skipped)`), d.last && d.last - ev.ts > 60e3 ? h('span.dim', ` over ${duration(d.last - ev.ts, { short: true })}`) : null];
    case 'profile': return [ev.text || 'Switched profiles'];
    default: return [p, ` ${ev.kind}`, q(ev.text)];
  }
}
export const kindIcon = (kind) => { const k = KIND[kind] || { icon: 'info', color: 'dim' }; return h(`span.kind-ic.k-${k.color}`, icon(k.icon)); };

export const dayLabel = (ts) => {
  const d = new Date(ts); const today = new Date(); const y = new Date(); y.setDate(y.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === y.toDateString()) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric' });
};
export const hhmm = (ts) => new Date(ts).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });

// Minecraft's 16 chat colours (for the chat composer and rendering)
export const MC_COLORS = [
  ['white', '#ffffff'], ['gray', '#aaaaaa'], ['dark_gray', '#555555'], ['black', '#000000'], ['yellow', '#ffff55'], ['gold', '#ffaa00'],
  ['red', '#ff5555'], ['dark_red', '#aa0000'], ['light_purple', '#ff55ff'], ['dark_purple', '#aa00aa'], ['blue', '#5555ff'], ['dark_blue', '#0000aa'],
  ['aqua', '#55ffff'], ['dark_aqua', '#00aaaa'], ['green', '#55ff55'], ['dark_green', '#00aa00'],
];
