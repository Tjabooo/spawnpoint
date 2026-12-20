// Shared UI for the content pages (mods, modpacks, versions): safe markdown, mod icons, side badges,
// the live job progress view, and the Modrinth install flow with a dependency preview.
import { h, clear, icon, btn, badge, callout, modal, toast, bytes, ago, num, useCss } from '/js/ui.js';

export function contentCss() { useCss('/css/pages/content.css'); }

export const loaderName = (l) => ({ fabric: 'Fabric', quilt: 'Quilt', forge: 'Forge', neoforge: 'NeoForge', vanilla: 'Vanilla' })[l] || (l ? l[0].toUpperCase() + l.slice(1) : 'Vanilla');
export const compact = (n) => (n == null ? '–' : n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k` : String(n));

// ---------- icons ----------
const TINTS = ['orange', 'gold', 'blue', 'green', 'purple', 'red'];
export function modIcon(src, name = '?', size = '') {
  const letter = () => {
    let hsh = 0; for (const c of String(name)) hsh = (hsh * 31 + c.charCodeAt(0)) | 0;
    return h(`div.cx-ico.letter.${TINTS[Math.abs(hsh) % TINTS.length]}${size ? '.' + size : ''}`, { 'aria-hidden': 'true' }, String(name).replace(/[^A-Za-z0-9]/g, '').slice(0, 1).toUpperCase() || '?');
  };
  if (!src) return letter();
  const img = h(`img.cx-ico${size ? '.' + size : ''}`, { src, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer', draggable: false });
  img.addEventListener('error', () => img.replaceWith(letter()), { once: true });
  return img;
}

// What a mod means for players: needed on their side too, server-only, client-only (ignored by the server).
export function sideBadges(m, { quiet = false } = {}) {
  const out = [];
  const env = m.meta?.environment; const cs = m.modrinth?.clientSide ?? m.clientSide; const ss = m.modrinth?.serverSide ?? m.serverSide;
  if (env === 'client' || ss === 'unsupported') out.push(h('span.badge.red', { 'data-tip': "Client-only: the server doesn't load it. Players install it themselves." }, icon('alert'), 'Client-only'));
  else if (cs === 'required') out.push(h('span.badge.blue', { 'data-tip': 'Players must install this mod too, or they can’t join.' }, icon('users'), 'Players need it'));
  else if (cs === 'unsupported' || env === 'server') out.push(h('span.badge.green', { 'data-tip': "Server-side only: players don't need to install anything." }, icon('server'), 'Server-only'));
  else if (cs === 'optional' && !quiet) out.push(h('span.badge', { 'data-tip': 'Works on the server alone. Players may install it too for extra features.' }, 'Optional for players'));
  return out;
}

// ---------- markdown (safe) ----------
const ALLOWED = new Set(['a', 'abbr', 'b', 'blockquote', 'br', 'center', 'code', 'del', 'details', 'div', 'em', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'img', 'kbd', 'li', 'ol', 'p', 'pre', 's', 'small', 'span', 'strong', 'sub', 'summary', 'sup', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'u', 'ul', 'mark', 'figure', 'figcaption', 'picture', 'font']);
const DROP = new Set(['script', 'style', 'object', 'embed', 'form', 'input', 'button', 'textarea', 'select', 'svg', 'math', 'link', 'meta', 'template', 'noscript', 'audio', 'video', 'canvas', 'frame', 'frameset', 'base', 'head', 'title']);
const ATTRS = { a: ['href', 'title'], img: ['src', 'alt', 'title', 'width', 'height'], td: ['align', 'colspan', 'rowspan'], th: ['align', 'colspan', 'rowspan'], p: ['align'], div: ['align'], h1: ['align'], h2: ['align'], h3: ['align'], h4: ['align'], details: ['open'], ol: ['start'] };
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const safeUrl = (u, img) => {
  u = String(u || '').trim();
  if (img) return /^https?:\/\//i.test(u) ? u.replace(/^http:/i, 'https:') : null;
  return /^(https?:|mailto:)/i.test(u) || u.startsWith('#') ? u : null;
};

function inline(s) {
  const codes = [];
  s = s.replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, (_, __, c) => { codes.push(`<code>${esc(c.trim())}</code>`); return `\u0000${codes.length - 1}\u0000`; });
  s = s.replace(/!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"([^"]*)")?\s*\)/g, (_, alt, url, t) => `<img src="${esc(url)}" alt="${esc(alt)}"${t ? ` title="${esc(t)}"` : ''}>`);
  s = s.replace(/\[((?:[^\[\]]|\[[^\]]*\])*)\]\(\s*<?([^)\s>]+)>?(?:\s+"([^"]*)")?\s*\)/g, (_, text, url, t) => `<a href="${esc(url)}"${t ? ` title="${esc(t)}"` : ''}>${text}</a>`);
  s = s.replace(/<(https?:\/\/[^\s>]+)>/g, (_, u) => `<a href="${esc(u)}">${esc(u)}</a>`);
  s = s.replace(/(^|[\s(])(https?:\/\/[^\s<)]+[^\s<).,;:!?])/g, (_, pre, u) => `${pre}<a href="${esc(u)}">${esc(u)}</a>`);
  s = s.replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, '<strong>$2</strong>');
  s = s.replace(/(^|[^*\w])\*(?=\S)([^*]*?\S)\*(?!\*)/g, '$1<em>$2</em>');
  s = s.replace(/(^|[^_\w])_(?=\S)([^_]*?\S)_(?![_\w])/g, '$1<em>$2</em>');
  s = s.replace(/~~(?=\S)([\s\S]*?\S)~~/g, '<del>$1</del>');
  s = s.replace(/ {2,}\n/g, '<br>');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => codes[i]);
}

function blocks(lines) {
  const out = []; let para = [];
  const flush = () => { if (para.length) { out.push(`<p>${inline(para.join('\n'))}</p>`); para = []; } };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let m;
    if (/^\s*$/.test(line)) { flush(); continue; }
    if ((m = line.match(/^\s{0,3}(`{3,}|~{3,})\s*([\w+-]*)/))) {
      flush(); const fence = m[1]; const body = [];
      while (++i < lines.length && !lines[i].trim().startsWith(fence)) body.push(lines[i]);
      out.push(`<pre><code>${esc(body.join('\n'))}</code></pre>`); continue;
    }
    if ((m = line.match(/^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/))) { flush(); out.push(`<h${m[1].length}>${inline(m[2])}</h${m[1].length}>`); continue; }
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) { flush(); out.push('<hr>'); continue; }
    if (/^\s{0,3}>/.test(line)) {
      flush(); const body = [];
      while (i < lines.length && /^\s{0,3}>/.test(lines[i])) body.push(lines[i++].replace(/^\s{0,3}>\s?/, ''));
      i--; out.push(`<blockquote>${blocks(body)}</blockquote>`); continue;
    }
    if (line.includes('|') && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(lines[i + 1])) {
      flush();
      const cells = (l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      const head = cells(line); i += 2; const rows = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) rows.push(cells(lines[i++]));
      i--;
      out.push(`<table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`);
      continue;
    }
    if ((m = line.match(/^(\s*)([-*+]|\d{1,9}[.)])\s+/))) {
      flush();
      const ordered = /\d/.test(m[2]); const base = m[1].length; const items = [];
      while (i < lines.length) {
        const l = lines[i]; const mm = l.match(/^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/);
        if (mm && mm[1].length <= base + 1 && /\d/.test(mm[2]) === ordered) { items.push([mm[3]]); i++; continue; }
        if (items.length && (/^\s{2,}\S/.test(l) || (mm && mm[1].length > base + 1))) { items.at(-1).push(l.replace(new RegExp(`^\\s{0,${base + 4}}`), '')); i++; continue; }
        if (items.length && /^\s*$/.test(l) && i + 1 < lines.length && /^\s{2,}\S|^(\s*)([-*+]|\d{1,9}[.)])\s+/.test(lines[i + 1])) { i++; continue; }
        break;
      }
      i--;
      const start = ordered ? parseInt(m[2], 10) : 1;
      out.push(`<${ordered ? 'ol' : 'ul'}${ordered && start !== 1 ? ` start="${start}"` : ''}>${items.map((it) => {
        const [first, ...rest] = it;
        return `<li>${inline(first)}${rest.length ? blocks(rest) : ''}</li>`;
      }).join('')}</${ordered ? 'ol' : 'ul'}>`);
      continue;
    }
    if (/^\s*<\/?[a-zA-Z][\w-]*[\s>/]/.test(line) && !para.length) {
      // raw HTML block: pass through until a blank line (sanitised below)
      const body = [];
      while (i < lines.length && !/^\s*$/.test(lines[i])) body.push(lines[i++]);
      out.push(inline(body.join('\n')));
      continue;
    }
    para.push(line);
  }
  flush();
  return out.join('\n');
}

function sanitize(html) {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
  const walk = (node) => {
    for (const child of [...node.childNodes]) {
      if (child.nodeType === 3) continue;
      if (child.nodeType !== 1) { child.remove(); continue; }
      const tag = child.tagName.toLowerCase();
      if (tag === 'iframe') {
        const src = child.getAttribute('src') || '';
        const yt = src.match(/youtube(?:-nocookie)?\.com\/embed\/([\w-]{6,})/);
        const a = doc.createElement('a');
        a.setAttribute('href', yt ? `https://www.youtube.com/watch?v=${yt[1]}` : safeUrl(src) || '#');
        a.textContent = yt ? '▶ Watch the video on YouTube' : 'Embedded content (open link)';
        child.replaceWith(a); continue;
      }
      if (DROP.has(tag)) { child.remove(); continue; }
      if (!ALLOWED.has(tag)) { walk(child); child.replaceWith(...child.childNodes); continue; }
      const keep = ATTRS[tag] || [];
      for (const at of [...child.attributes]) if (!keep.includes(at.name)) child.removeAttribute(at.name);
      if (tag === 'a') {
        const u = safeUrl(child.getAttribute('href'));
        if (!u) child.removeAttribute('href'); else { child.setAttribute('href', u); if (!u.startsWith('#')) { child.setAttribute('target', '_blank'); child.setAttribute('rel', 'noopener noreferrer nofollow'); } }
      }
      if (tag === 'img') {
        const u = safeUrl(child.getAttribute('src'), true);
        if (!u) { child.remove(); continue; }
        child.setAttribute('src', u); child.setAttribute('loading', 'lazy'); child.setAttribute('referrerpolicy', 'no-referrer');
        for (const d of ['width', 'height']) { const v = child.getAttribute(d); if (v && !/^\d{1,4}%?$/.test(v)) child.removeAttribute(d); }
      }
      walk(child);
    }
  };
  walk(doc.body);
  return [...doc.body.childNodes];
}

// markdown(text) → <div class="cx-md"> with sanitised content (no scripts, no event handlers, https images only)
export function markdown(text) {
  const el = h('div.cx-md');
  el.append(...sanitize(blocks(String(text || '').replace(/\r\n?/g, '\n').split('\n'))));
  return el;
}

// ---------- job progress ----------
const STEP_ICON = { pending: () => h('span.cx-step-dot'), running: () => h('span.spinner'), done: () => icon('checkCircle'), failed: () => icon('xCircle'), skipped: () => icon('minus') };

// jobView({ onRollback, onUninstall, onClose, compact }) → el with .update(job)
export function jobView(opts = {}) {
  const el = h('div.cx-job');
  el.update = (job) => {
    if (!job) { clear(el); return; }
    const running = job.state === 'running';
    const failed = job.state === 'failed';
    const fail = job.result?.failure;
    const head = h('div.cx-job-head',
      h(`div.cx-job-state.${job.state}`, running ? h('span.spinner') : icon(failed ? 'xCircle' : 'checkCircle')),
      h('div.grow', h('div.strong', job.title), h('div.small.muted', running ? `Started ${ago(job.startedAt)} · you can leave this page, it keeps going` : failed ? `Failed ${ago(job.endedAt)}` : `Finished ${ago(job.endedAt)} · took ${Math.max(1, Math.round((job.endedAt - job.startedAt) / 1000))} s`)),
      !running && opts.onClose ? btn('', { icon: 'x', kind: 'ghost', size: 'sm', title: 'Dismiss', onclick: opts.onClose }) : null);
    const steps = h('ol.cx-steps', job.steps.map((s) => h(`li.${s.state}`,
      h('span.cx-step-ic', STEP_ICON[s.state]?.() || null),
      h('div.grow', h('div.cx-step-label', s.label), s.detail ? h('div.cx-step-detail', s.state === 'failed' && failed ? String(s.detail).split('\n')[0].slice(0, 200) : s.detail) : null,
        s.state === 'running' && s.progress != null ? h('div.meter', { style: { marginTop: '6px' } }, h('i', { style: { width: `${Math.round(s.progress * 100)}%` } })) : null))));
    const extra = [];
    if (failed) {
      extra.push(callout('danger', 'alert', 'It didn’t work', h('div', h('div.cx-pre', job.error || fail?.reason || 'Unknown error'))));
      const actions = [];
      if (job.result?.rollback && opts.onRollback) actions.push(btn('Roll back', { icon: 'restart', kind: 'primary', onclick: opts.onRollback, title: 'Put the old version and mods back and start the server' }));
      if (job.result?.uninstall && opts.onUninstall) actions.push(btn('Uninstall the pack', { icon: 'restart', kind: 'primary', onclick: opts.onUninstall, title: 'Remove the pack and restore your previous mods' }));
      if (actions.length) extra.push(h('div.row.wrap', actions, h('span.small.muted', job.result?.rollback ? 'Restores the old launcher jar and mods. Your backup stays in Backups.' : '')));
      if (fail?.lines?.length) extra.push(h('details.cx-log', h('summary', 'Server log (last lines)'), h('pre', fail.lines.join('\n'))));
      if (fail?.journal) extra.push(h('details.cx-log', h('summary', 'Service output'), h('pre', fail.journal)));
    }
    if (job.log?.length) extra.push(h('details.cx-log', { open: running && job.log.length < 6 ? true : null }, h('summary', `Details (${job.log.length})`), h('pre', job.log.map((l) => `${new Date(l.t).toLocaleTimeString()}  ${l.text}`).join('\n'))));
    clear(el, head, steps, extra);
  };
  return el;
}

// ---------- install from Modrinth (with dependency preview) ----------
// installFlow(ctx, { project: idOrSlug, version?: id, title? }) → resolves true when installed
export async function installFlow(ctx, { project, version, title }) {
  let pl;
  const loading = modal({ title: `Install ${title || project}`, icon: 'package', body: h('div.col', h('div.row', h('span.spinner'), h('span.muted', 'Checking versions and dependencies…'))) });
  try { pl = await ctx.api.post('/mods/plan', { project, version }); }
  catch (e) { loading.close(); toast.error(e.message); return false; }
  loading.close();
  const opt = new Set();
  const newDeps = pl.deps.filter((d) => !d.installed);
  const total = newDeps.length + 1;
  const size = [pl.version.file?.size, ...newDeps.map((d) => d.version?.file?.size)].reduce((a, b) => a + (b || 0), 0);
  const row = (p, sub, right, cls = '') => h(`div.cx-dep${cls}`, modIcon(p.icon, p.title, 'sm'), h('div.grow', h('div.strong.ellipsis', p.title), sub ? h('div.small.muted.ellipsis', sub) : null), right);
  const body = h('div.col',
    row(pl.project, `${pl.version.number} · ${bytes(pl.version.file?.size)}`, pl.existing ? badge(`replaces ${pl.existing.version || pl.existing.file}`, 'gold') : null, '.lead'),
    pl.clientOnly ? callout('danger', 'alert', `${pl.project.title} is client-only`, ' It does nothing on a server; players install it in their own game. Installing it here only adds a file the server ignores.') : null,
    ...pl.warnings.map((w) => callout('warn', 'alert', null, w)),
    newDeps.length ? h('div', h('div.cx-sec', `Also installs ${newDeps.length} required ${newDeps.length === 1 ? 'library' : 'libraries'}`), h('div.cx-deps', newDeps.map((d) => row(d.project, `${d.version.number} · ${d.reason}`, badge('required', 'orange'))))) : null,
    pl.deps.some((d) => d.installed) ? h('div', h('div.cx-sec', 'Already installed'), h('div.cx-deps', pl.deps.filter((d) => d.installed).map((d) => row(d.project, d.reason, h('span.ok', icon('check')), '.dim')))) : null,
    pl.missing.length ? h('div', h('div.cx-sec.bad', 'Missing'), h('div.cx-deps', pl.missing.map((d) => row(d.project, d.reason, badge('no build', 'red'))))) : null,
    pl.optional.filter((o) => !o.installed).length ? h('div', h('div.cx-sec', 'Optional add-ons'), h('div.cx-deps', pl.optional.filter((o) => !o.installed).map((o) => {
      const cb = h('input', { type: 'checkbox', onchange: () => (cb.checked ? opt.add(o.project.id) : opt.delete(o.project.id)) });
      return h('label.cx-dep.check', cb, modIcon(o.project.icon, o.project.title, 'sm'), h('div.grow', h('div.strong.ellipsis', o.project.title), h('div.small.muted.ellipsis', o.reason)));
    }))) : null,
    h('div.small.muted', `Downloads ${bytes(size)} straight to the server and checks every file’s hash. The server picks up new mods after a restart.`));
  const go = await new Promise((resolve) => {
    const m = modal({
      title: pl.existing ? `Update ${pl.project.title}` : `Install ${pl.project.title}`, icon: 'package', body,
      foot: (close) => [btn('Cancel', { kind: 'ghost', onclick: () => close(false) }),
        btn(pl.clientOnly ? 'Install anyway' : total > 1 ? `Install ${total} mods` : 'Install', { kind: pl.clientOnly ? 'danger' : 'primary', icon: 'download', onclick: () => close(true) })],
    });
    m.done.then(resolve);
  });
  if (!go) return false;
  const off = toast(`Installing ${pl.project.title}…`, { timeout: 0 });
  try {
    const r = await ctx.api.post('/mods/install', { project: pl.project.id, version: pl.version.id, optional: [...opt], force: pl.clientOnly });
    off();
    const extra = r.installed.length - 1;
    toast.ok(`Installed ${pl.project.title}${extra > 0 ? ` + ${extra} more` : ''}`, { sub: ctx.status?.service?.state === 'active' ? 'Restart the server to load it.' : 'It loads the next time the server starts.' });
    if (r.failed.length) toast.error(`${r.failed.length} couldn't be installed`, { sub: r.failed.map((f) => `${f.title}: ${f.error}`).join('\n') });
    return true;
  } catch (e) { off(); toast.error(e.message); return false; }
}

// Infinite scroll helper: calls load() when the sentinel comes into view. Returns { el, disconnect }.
export function sentinel(load) {
  const el = h('div.cx-sentinel');
  let busy = false;
  const io = new IntersectionObserver(async (entries) => {
    if (!entries.some((e) => e.isIntersecting) || busy) return;
    busy = true; try { await load(); } finally { busy = false; }
  }, { rootMargin: '600px 0px' });
  io.observe(el);
  return { el, disconnect: () => io.disconnect(), recheck: () => { io.unobserve(el); io.observe(el); } };
}

export const typeBadge = (t) => (t && t !== 'release' ? badge(t, t === 'alpha' ? 'red' : 'gold') : null);
export { num };
