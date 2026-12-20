// Files: browse the server folder, edit text files (line numbers, syntax colours, JSON checks, Ctrl+S), upload by drag
// and drop (folders too) with progress, download files or folders, rename/copy/move/compress/extract, and a trash.
import { h, clear, icon, btn, iconBtn, toast, confirm, modal, prompt, menu, callout, badge, empty, skeleton, copy, bytes, ago, dateTime, useCss, debounce, switchEl, plural } from '/js/ui.js';

const P = {
  join: (...a) => a.filter((x) => x !== '' && x != null).join('/').replace(/\/+/g, '/').replace(/^\/|\/$/g, ''),
  parent: (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : ''),
  base: (p) => p.slice(p.lastIndexOf('/') + 1),
  ext: (p) => { const b = p.slice(p.lastIndexOf('/') + 1).toLowerCase(); const m = b.match(/\.(tar\.(?:gz|xz|bz2|zst)|[^.]+)$/); return m && m.index > 0 ? m[1] : ''; },
};
const TEXT_EXT = new Set(['txt', 'json', 'json5', 'mcmeta', 'properties', 'toml', 'yml', 'yaml', 'cfg', 'conf', 'ini', 'log', 'sh', 'bat', 'md', 'mcfunction', 'snbt', 'csv', 'js', 'xml', 'html', 'css', 'lang', 'secret', 'env']);
const ARCHIVE = /^(zip|jar|mrpack|tar|tgz|txz|tar\.gz|tar\.xz|tar\.bz2|tar\.zst)$/;
const EXTRACTABLE = /^(zip|mrpack|tar|tgz|txz|tar\.gz|tar\.xz|tar\.bz2|tar\.zst)$/;
const IMAGE = /^(png|jpe?g|gif|webp|svg)$/;
const LANG = { json: 'json', json5: 'json', mcmeta: 'json', properties: 'properties', toml: 'toml', yml: 'yaml', yaml: 'yaml', log: 'log', sh: 'sh', cfg: 'toml', ini: 'toml', conf: 'toml', mcfunction: 'mcfunction', lang: 'properties' };

function fileIcon(e) {
  if (e.type === 'dir' || e.target === 'dir') return e.type === 'link' ? 'link' : 'folder';
  const x = P.ext(e.name || e.path || '');
  if (x === 'jar') return 'package';
  if (ARCHIVE.test(x) || x === 'gz') return 'fileZip';
  if (IMAGE.test(x)) return 'fileImage';
  if (x === 'log') return 'scroll';
  if (x === 'sh' || x === 'bat') return 'terminal';
  if (['dat', 'mca', 'nbt', 'dat_old', 'mcr', 'db'].includes(x)) return 'database';
  if (['json', 'toml', 'yml', 'yaml', 'properties', 'cfg', 'conf', 'ini', 'mcmeta', 'json5'].includes(x)) return 'fileCode';
  if (TEXT_EXT.has(x)) return 'fileText';
  return 'file';
}
const qs = (o) => Object.entries(o).filter(([, v]) => v != null && v !== '').map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');

export default {
  async mount(el, ctx) {
    useCss('/css/pages/files.css');
    el.classList.add('pg-files');
    const st = { dir: '', entries: [], sort: JSON.parse(localStorage.getItem('sp.files.sort') || '{"by":"name","dir":1}'), selected: new Set(), anchor: null,
      search: '', file: null, editor: null, dirty: false, view: 'list', quick: [] };
    const api = ctx.api;

    // ---------- layout ----------
    const crumbs = h('nav.fl-crumbs', { 'aria-label': 'Folder path' });
    const searchInput = h('input.input', { type: 'search', placeholder: 'Find files by name…', autocomplete: 'off', spellcheck: false, oninput: debounce(() => runSearch(), 250) });
    const fileInput = h('input', { type: 'file', multiple: true, hidden: true, onchange: () => { uploadFiles([...fileInput.files].map((f) => ({ file: f, rel: f.name }))); fileInput.value = ''; } });
    const dirInput = h('input', { type: 'file', multiple: true, hidden: true, webkitdirectory: true, onchange: () => { uploadFiles([...dirInput.files].map((f) => ({ file: f, rel: f.webkitRelativePath || f.name }))); dirInput.value = ''; } });
    const trashBtn = btn('Trash', { icon: 'trash', kind: 'ghost', onclick: () => ctx.navigate('files/trash') });
    const toolbar = h('div.fl-toolbar', crumbs, h('div.grow'), h('div.input-wrap.fl-search', icon('search'), searchInput),
      btn('New', { icon: 'plus', onclick: (e) => menu(e.currentTarget, [{ label: 'New file', icon: 'filePlus', onclick: () => createItem('file') }, { label: 'New folder', icon: 'folderPlus', onclick: () => createItem('dir') }]) }),
      btn('Upload', { icon: 'upload', kind: 'primary', onclick: (e) => menu(e.currentTarget, [{ label: 'Upload files', icon: 'file', onclick: () => fileInput.click() }, { label: 'Upload a folder', icon: 'folder', onclick: () => dirInput.click() }]) }),
      trashBtn, fileInput, dirInput);
    const quickEl = h('div.fl-quick');
    const selBar = h('div.fl-selbar');
    const listCard = h('div.card.fl-card');
    const body = h('div.fl-body');
    const dropOverlay = h('div.fl-drop', h('div', icon('upload'), h('b', 'Drop to upload'), h('span.fl-drop-to')));
    clear(el, body);

    // ---------- routing ----------
    async function route(sub = ctx.sub, query = new URLSearchParams(location.search)) {
      if (st.dirty && st.editor && !(query.get('path') === st.file?.path)) {
        // navigation via history while editing: keep the editor unless the user agrees
        if (!(await confirm({ title: 'Discard unsaved changes?', message: `${P.base(st.file.path)} has unsaved changes.`, confirm: 'Discard', danger: true }))) {
          history.pushState(null, '', `/${ctx.sid}/files?${qs({ path: st.file.path })}`); return;
        }
      }
      st.dirty = false;
      if (sub[0] === 'trash') return showTrash();
      const path = query.get('path'); const dir = query.get('dir');
      if (path) {
        try {
          const s = await api.get(`/files/stat?${qs({ path })}`);
          if (s.type === 'dir' || s.target === 'dir') return showDir(s.path);
          return showFile(s.path);
        } catch (e) { toast.error(`Couldn't open ${path}`, { sub: e.message }); return showDir(P.parent(path)); }
      }
      return showDir(dir || '');
    }
    ctx.onRoute((sub, query) => route(sub, query));
    const goDir = (d) => ctx.navigate(`files${d ? `?${qs({ dir: d })}` : ''}`);
    const goFile = (p) => ctx.navigate(`files?${qs({ path: p })}`);

    // ---------- folder view ----------
    async function showDir(dir) {
      st.view = 'list'; st.file = null; st.editor = null; st.dir = dir; st.selected.clear(); st.search = ''; searchInput.value = '';
      clear(body, toolbar, quickEl, selBar, h('div.fl-listwrap', listCard, dropOverlay));
      renderCrumbs(); renderSel();
      clear(listCard, h('div.body', skeleton(8, 16)));
      loadQuick();
      try {
        const r = await api.get(`/files/list?${qs({ path: dir })}`);
        if (st.dir !== dir || st.view !== 'list') return;
        st.entries = r.entries; renderList();
        if (r.truncated) toast('This folder is huge; showing the first 5000 entries');
      } catch (e) {
        clear(listCard, empty('alert', "Couldn't open this folder", e.message, btn('Go to the server folder', { icon: 'home', onclick: () => goDir('') })));
      }
    }

    async function loadQuick() {
      if (!st.quick.length) st.quick = await api.get('/files/quick').catch(() => []);
      clear(quickEl, st.quick.map((q) => h('button.chip', { type: 'button', 'data-tip': q.hint || q.path, onclick: () => (q.dir ? goDir(q.path) : goFile(q.path)) }, icon(q.icon), q.label)));
    }

    function renderCrumbs(extra) {
      const parts = st.dir ? st.dir.split('/') : [];
      clear(crumbs, h('a', { href: `/${ctx.sid}/files`, class: 'home', 'aria-label': 'Server folder', onclick: (e) => { e.preventDefault(); goDir(''); } }, icon('home'), h('span', 'server')),
        parts.map((p, i) => [h('span.sep', '/'), i === parts.length - 1 && !extra ? h('span.cur', p) : h('a', { href: '#', onclick: (e) => { e.preventDefault(); goDir(parts.slice(0, i + 1).join('/')); } }, p)]),
        extra ? [h('span.sep', '/'), h('span.cur', extra)] : null);
    }

    function sorted() {
      const { by, dir } = st.sort;
      const isDir = (e) => e.type === 'dir' || e.target === 'dir';
      return [...st.entries].sort((a, b) => (isDir(b) - isDir(a)) || dir * (by === 'size' ? a.size - b.size : by === 'mtime' ? a.mtime - b.mtime : a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })));
    }

    function renderList(list = sorted(), { searching = false } = {}) {
      if (!list.length) {
        clear(listCard, searching ? empty('search', 'No files match', `Nothing named like “${st.search}” in ${st.dir || 'the server folder'}.`)
          : empty('folderOpen', 'This folder is empty', 'Drop files here to upload them, or create something new.',
            btn('Upload files', { icon: 'upload', onclick: () => fileInput.click() }), btn('New file', { icon: 'filePlus', kind: 'ghost', onclick: () => createItem('file') })));
        return;
      }
      const sortTh = (by, label, cls = '') => h(`th.sortable${cls ? '.' + cls : ''}${st.sort.by === by ? '.on' : ''}`, { onclick: () => { st.sort = { by, dir: st.sort.by === by ? -st.sort.dir : 1 }; localStorage.setItem('sp.files.sort', JSON.stringify(st.sort)); renderList(); } },
        label, st.sort.by === by ? icon(st.sort.dir > 0 ? 'arrowUp' : 'arrowDown') : null);
      const all = h('input', { type: 'checkbox', 'aria-label': 'Select all', checked: list.length && list.every((e) => st.selected.has(keyOf(e))), onchange: () => { if (all.checked) list.forEach((e) => st.selected.add(keyOf(e))); else st.selected.clear(); renderList(list, { searching }); renderSel(); } });
      const rows = list.map((e, i) => {
        const k = keyOf(e); const isDir = e.type === 'dir' || e.target === 'dir';
        const cb = h('input', { type: 'checkbox', checked: st.selected.has(k), 'aria-label': `Select ${e.name}`, onclick: (ev) => { ev.stopPropagation(); toggleSel(list, i, ev.shiftKey, cb.checked); } });
        const tr = h(`tr.fl-row${st.selected.has(k) ? '.sel' : ''}${e.name.startsWith('.') ? '.hidden-file' : ''}`, { tabindex: 0, dataset: { key: k },
          onclick: (ev) => { if (ev.target.closest('button, input, a')) return; if (ev.ctrlKey || ev.metaKey || ev.shiftKey) { toggleSel(list, i, ev.shiftKey, !st.selected.has(k)); return; } open(e); },
          oncontextmenu: (ev) => { ev.preventDefault(); rowMenu(ev, e); },
          onkeydown: (ev) => { if (ev.key === 'Enter') open(e); else if (ev.key === 'F2') renameItem(e); else if (ev.key === 'Delete') deleteItems(st.selected.size && st.selected.has(k) ? selectedEntries() : [e]); else if (ev.key === ' ') { ev.preventDefault(); toggleSel(list, i, ev.shiftKey, !st.selected.has(k)); } } },
          h('td.cb', cb),
          h('td.name', h('div.row', h(`span.fl-ic.${isDir ? 'dir' : 'f'}`, icon(fileIcon(e))), h('span.ellipsis', searching ? h('span', h('span.dim', P.parent(e.path) ? `${P.parent(e.path)}/` : ''), P.base(e.path)) : e.name),
            e.type === 'link' ? badge('link', '', 'link') : null)),
          h('td.size.num', isDir ? h('span.dim', '—') : bytes(e.size)),
          h('td.mtime', { 'data-tip': dateTime(e.mtime) }, ago(e.mtime)),
          h('td.actions', iconBtn('moreV', 'Actions', (ev) => rowMenu(ev.currentTarget, e))));
        return tr;
      });
      clear(listCard, h('div.fl-tablewrap', h('table.table.fl-table', h('thead', h('tr', h('th.cb', all), sortTh('name', 'Name'), sortTh('size', 'Size', 'size'), sortTh('mtime', 'Modified', 'mtime'), h('th.actions'))), h('tbody', rows))),
        h('div.fl-foot', `${plural(list.filter((e) => e.type === 'dir' || e.target === 'dir').length, 'folder')} · ${plural(list.filter((e) => !(e.type === 'dir' || e.target === 'dir')).length, 'file')}`, searching ? null : h('span.dim', ` · ${bytes(list.reduce((n, e) => n + (e.type === 'file' ? e.size : 0), 0))}`)));
    }
    const keyOf = (e) => e.path || P.join(st.dir, e.name);
    const entryOf = (k) => st.entries.find((e) => keyOf(e) === k) || st.searchResults?.find((e) => keyOf(e) === k);
    const selectedEntries = () => [...st.selected].map(entryOf).filter(Boolean);

    function toggleSel(list, i, range, on) {
      if (range && st.anchor != null) { const [a, b] = [Math.min(st.anchor, i), Math.max(st.anchor, i)]; for (let j = a; j <= b; j++) st.selected.add(keyOf(list[j])); }
      else { const k = keyOf(list[i]); if (on) st.selected.add(k); else st.selected.delete(k); st.anchor = i; }
      for (const tr of listCard.querySelectorAll('tr.fl-row')) { const on2 = st.selected.has(tr.dataset.key); tr.classList.toggle('sel', on2); tr.querySelector('input').checked = on2; }
      renderSel();
    }

    function renderSel() {
      const n = st.selected.size;
      selBar.classList.toggle('on', n > 0);
      if (!n) return clear(selBar);
      const items = selectedEntries();
      clear(selBar, h('b', `${n} selected`), h('span.grow'),
        btn('Download', { icon: 'download', size: 'sm', onclick: () => download(items.map(keyOf)) }),
        btn('Copy to…', { icon: 'copy', size: 'sm', onclick: () => transfer('copy', items) }),
        btn('Move to…', { icon: 'move', size: 'sm', onclick: () => transfer('move', items) }),
        btn('Compress', { icon: 'fileZip', size: 'sm', onclick: () => compress(items) }),
        btn('Delete', { icon: 'trash', size: 'sm', kind: 'danger', onclick: () => deleteItems(items) }),
        iconBtn('x', 'Clear selection', () => { st.selected.clear(); renderSel(); listCard.querySelectorAll('tr.fl-row').forEach((tr) => { tr.classList.remove('sel'); tr.querySelector('input').checked = false; }); }));
    }

    function open(e) {
      const p = keyOf(e);
      if (e.type === 'dir' || e.target === 'dir') return goDir(p);
      goFile(p);
    }

    function rowMenu(anchor, e) {
      const p = keyOf(e); const isDir = e.type === 'dir' || e.target === 'dir'; const x = P.ext(e.name || p);
      const multi = st.selected.size > 1 && st.selected.has(p) ? selectedEntries() : null;
      if (multi) {
        return menu(anchor, [{ label: `${multi.length} items`, group: true },
          { label: 'Download as .tar.gz', icon: 'download', onclick: () => download(multi.map(keyOf)) },
          { label: 'Copy to…', icon: 'copy', onclick: () => transfer('copy', multi) }, { label: 'Move to…', icon: 'move', onclick: () => transfer('move', multi) },
          { label: 'Compress', icon: 'fileZip', onclick: () => compress(multi) }, '-', { label: 'Delete', icon: 'trash', danger: true, onclick: () => deleteItems(multi) }]);
      }
      menu(anchor, [
        { label: isDir ? 'Open' : TEXT_EXT.has(x) || !x ? 'Edit' : 'Open', icon: isDir ? 'folderOpen' : TEXT_EXT.has(x) ? 'edit' : 'eye', onclick: () => open(e) },
        { label: isDir ? 'Download as .tar.gz' : 'Download', icon: 'download', onclick: () => download([p]) },
        EXTRACTABLE.test(x) ? { label: 'Extract here', icon: 'folderOpen', onclick: () => extract(p) } : null,
        '-',
        { label: 'Rename', icon: 'type', hint: 'F2', onclick: () => renameItem(e) },
        { label: 'Copy to…', icon: 'copy', onclick: () => transfer('copy', [e]) },
        { label: 'Move to…', icon: 'move', onclick: () => transfer('move', [e]) },
        { label: 'Duplicate', icon: 'layers', onclick: () => api.post('/files/copy', { paths: [p], to: P.parent(p) }).then((r) => { toast.ok(`Copied as ${P.base(r.paths[0])}`); refresh(); }) },
        { label: 'Compress', icon: 'fileZip', onclick: () => compress([e]) },
        isDir ? { label: 'Calculate size', icon: 'disk', onclick: async () => { const r = await api.get(`/files/size?${qs({ path: p })}`); toast(`${e.name}: ${bytes(r.bytes)}`, { sub: `${r.files.toLocaleString()} files` }); } } : null,
        { label: 'Copy path', icon: 'link', onclick: () => copy(p, 'Path copied') },
        !isDir ? { label: (parseInt(e.mode, 8) & 0o111) ? 'Make not executable' : 'Make executable', icon: 'terminal', onclick: () => chmod(e) } : null,
        '-',
        { label: 'Delete', icon: 'trash', danger: true, hint: 'Del', onclick: () => deleteItems([e]) },
      ]);
    }

    const refresh = () => (st.view === 'list' ? (st.search ? runSearch() : showDir(st.dir)) : null);

    async function runSearch() {
      st.search = searchInput.value.trim();
      if (st.search.length < 2) { if (st.view === 'list') { st.searchResults = null; renderCrumbs(); renderList(); } return; }
      renderCrumbs(`search “${st.search}”`);
      clear(listCard, h('div.body', skeleton(5, 16)));
      try {
        const r = await api.get(`/files/search?${qs({ q: st.search, path: st.dir })}`);
        if (searchInput.value.trim() !== st.search) return;
        st.searchResults = r.results.map((x) => ({ ...x, name: P.base(x.path) }));
        renderList(st.searchResults, { searching: true });
        if (r.truncated) toast('Showing the first 300 matches');
      } catch (e) { clear(listCard, empty('alert', 'Search failed', e.message)); }
    }

    // ---------- actions ----------
    async function createItem(type) {
      const name = await prompt({ title: type === 'dir' ? 'New folder' : 'New file', label: 'Name', placeholder: type === 'dir' ? 'my-folder' : 'notes.txt', confirm: 'Create', mono: true,
        hint: st.dir ? `In ${st.dir}/` : 'In the server folder', validate: (v) => (!v.trim() ? 'Enter a name' : /(^|\/)\.\.?(\/|$)/.test(v) ? 'Not a valid name' : null) });
      if (!name) return;
      const path = P.join(st.dir, name.trim());
      try {
        await api.post('/files/create', { path, type });
        toast.ok(`${type === 'dir' ? 'Folder' : 'File'} created`, { sub: path });
        if (type === 'dir') showDir(st.dir); else goFile(path);
      } catch (e) { toast.error(`Couldn't create ${name}`, { sub: e.message }); }
    }

    async function renameItem(e) {
      const p = keyOf(e); const old = P.base(p);
      const name = await prompt({ title: `Rename ${old}`, label: 'New name', value: old, confirm: 'Rename', mono: true, validate: (v) => (!v.trim() || v.includes('/') ? 'Names cannot be empty or contain /' : null) });
      if (!name || name === old) return;
      try { await api.post('/files/rename', { path: p, name: name.trim() }); toast.ok('Renamed', { sub: `${old} → ${name}` }); refresh(); } catch (x) { toast.error("Couldn't rename", { sub: x.message }); }
    }

    async function deleteItems(items) {
      if (!items.length) return;
      const names = items.map((e) => P.base(keyOf(e)));
      const important = names.find((n) => /^(world|world_nether|world_the_end|server\.properties|mods|config|libraries|.*\.jar)$/.test(n));
      const ok = await confirm({ title: items.length === 1 ? `Delete ${names[0]}?` : `Delete ${items.length} items?`, danger: true, confirm: 'Move to trash',
        message: h('div', h('p', items.length === 1 ? 'It goes to the trash, where you can restore it until you empty the trash.' : `${names.slice(0, 6).join(', ')}${names.length > 6 ? ` and ${names.length - 6} more` : ''} go to the trash. You can restore them until you empty it.`),
          important ? callout('warn', 'alert', null, `${important} is important for the server. Deleting it while the server runs can break things.`) : null) });
      if (!ok) return;
      try {
        await api.post('/files/delete', { paths: items.map(keyOf) });
        st.selected.clear(); renderSel();
        toast.ok(items.length === 1 ? `${names[0]} moved to the trash` : `${items.length} items moved to the trash`, { sub: 'Open the trash to restore' });
        refresh();
      } catch (x) { toast.error("Couldn't delete", { sub: x.message }); }
    }

    async function transfer(op, items) {
      const to = await pickFolder({ title: op === 'copy' ? `Copy ${items.length === 1 ? P.base(keyOf(items[0])) : `${items.length} items`} to…` : `Move ${items.length === 1 ? P.base(keyOf(items[0])) : `${items.length} items`} to…`, confirmLabel: op === 'copy' ? 'Copy here' : 'Move here', start: st.dir, api });
      if (to == null) return;
      try {
        await api.post(`/files/${op}`, { paths: items.map(keyOf), to });
        st.selected.clear(); renderSel();
        toast.ok(`${op === 'copy' ? 'Copied' : 'Moved'} to ${to || 'the server folder'}`);
        refresh();
      } catch (x) { toast.error(`Couldn't ${op}`, { sub: x.message }); }
    }

    async function compress(items) {
      const def = items.length === 1 ? P.base(keyOf(items[0])) : P.base(st.dir) || 'archive';
      const name = await prompt({ title: 'Compress', label: 'Archive name', value: def, confirm: 'Compress', mono: true, hint: 'Saved next to the files as .zip (or .tar.gz if zip is not installed on the server).' });
      if (!name) return;
      const done = toast('Compressing…', { timeout: 0 });
      try { const r = await api.post('/files/compress', { paths: items.map(keyOf), name }); done(); toast.ok('Archive created', { sub: r.path }); refresh(); } catch (x) { done(); toast.error("Couldn't compress", { sub: x.message }); }
    }

    async function extract(p) {
      const done = toast(`Extracting ${P.base(p)}…`, { timeout: 0 });
      try { const r = await api.post('/files/extract', { path: p }); done(); toast.ok('Extracted', { sub: r.path }); if (st.view === 'list') refresh(); else goDir(r.path); } catch (x) { done(); toast.error("Couldn't extract", { sub: x.message }); }
    }

    async function chmod(e) {
      const mode = parseInt(e.mode, 8); const next = (mode & 0o111 ? mode & ~0o111 : mode | ((mode & 0o444) >> 2)).toString(8);
      try { await api.post('/files/chmod', { path: keyOf(e), mode: next }); toast.ok(`${e.name} is ${mode & 0o111 ? 'no longer executable' : 'now executable'}`); refresh(); } catch (x) { toast.error("Couldn't change permissions", { sub: x.message }); }
    }

    function download(paths) {
      const url = paths.length === 1 ? `${api.base}/files/download?${qs({ path: paths[0] })}` : `${api.base}/files/download?${qs({ paths: JSON.stringify(paths) })}`;
      const a = h('a', { href: url, download: '' }); document.body.append(a); a.click(); a.remove();
      toast('Download started', { sub: paths.length === 1 ? P.base(paths[0]) : `${paths.length} items as .tar.gz`, timeout: 2500 });
    }

    // ---------- uploads ----------
    const upPanel = h('div.fl-uploads.hidden');
    document.body.append(upPanel);
    async function uploadFiles(items, dir = st.dir) {
      if (!items.length) return;
      const tops = new Set(items.map((i) => i.rel.split('/')[0]));
      const clash = st.view === 'list' && dir === st.dir ? st.entries.filter((e) => tops.has(e.name)).map((e) => e.name) : [];
      let overwrite = false;
      if (clash.length) {
        const m = modal({ title: clash.length === 1 ? `${clash[0]} already exists` : `${clash.length} items already exist`, icon: 'alert',
          body: h('p', clash.length === 1 ? 'Replace it with the uploaded one? The current version is not kept.' : `${clash.slice(0, 5).join(', ')}${clash.length > 5 ? '…' : ''}. Replace them? The current versions are not kept.`),
          foot: (close) => [btn('Cancel', { kind: 'ghost', onclick: () => close('cancel') }), btn('Skip existing', { onclick: () => close('skip') }), btn('Replace', { kind: 'danger solid', onclick: () => close('replace') })] });
        const r = await m.done;
        if (!r || r === 'cancel') return;
        overwrite = r === 'replace';
        if (!overwrite) items = items.filter((i) => !clash.includes(i.rel.split('/')[0]));
      }
      upPanel.classList.remove('hidden');
      const rows = items.map((it) => {
        const bar = h('div.meter', h('i', { style: { width: '0%' } }));
        const status = h('span.small.dim', bytes(it.file.size));
        const row = h('div.fl-up', h('div.row', icon(fileIcon({ name: it.rel })), h('span.ellipsis.grow', it.rel), status), bar);
        upPanel.append(row);
        return { ...it, bar, status, row };
      });
      upPanel.scrollTop = upPanel.scrollHeight;
      let ok = 0; let failed = 0; let next = 0;
      const worker = async () => {
        while (next < rows.length) {
          const r = rows[next++];
          try {
            await api.upload(`/files/upload?${qs({ path: dir, name: r.rel, overwrite: overwrite ? 1 : '' })}`, r.file, { onProgress: (f) => { r.bar.firstChild.style.width = `${Math.round(f * 100)}%`; } });
            r.bar.firstChild.style.width = '100%'; r.bar.classList.add('green'); r.status.textContent = 'done'; ok++;
          } catch (e) { r.bar.classList.add('red'); r.status.textContent = e.message; r.status.className = 'small bad ellipsis'; failed++; }
        }
      };
      await Promise.all([worker(), worker()]);
      if (failed) toast.error(`${failed} upload${failed === 1 ? '' : 's'} failed`, { sub: ok ? `${ok} succeeded` : undefined });
      else toast.ok(rows.length === 1 ? `${rows[0].rel} uploaded` : `${rows.length} files uploaded`, { sub: `to ${dir || 'the server folder'}` });
      setTimeout(() => { rows.forEach((r) => { if (r.bar.classList.contains('green')) r.row.remove(); }); if (!upPanel.children.length) upPanel.classList.add('hidden'); }, failed ? 12000 : 2500);
      if (st.view === 'list' && st.dir === dir) refresh();
    }

    // drag & drop (files and whole folders) onto the list
    let dragDepth = 0;
    const onDragEnter = (e) => { if (st.view !== 'list' || !e.dataTransfer?.types?.includes('Files')) return; e.preventDefault(); dragDepth++; dropOverlay.classList.add('on'); dropOverlay.querySelector('.fl-drop-to').textContent = `into ${st.dir || 'the server folder'}`; };
    const onDragOver = (e) => { if (st.view === 'list' && e.dataTransfer?.types?.includes('Files')) e.preventDefault(); };
    const onDragLeave = () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) dropOverlay.classList.remove('on'); };
    const onDrop = async (e) => {
      if (st.view !== 'list' || !e.dataTransfer?.types?.includes('Files')) return;
      e.preventDefault(); dragDepth = 0; dropOverlay.classList.remove('on');
      const entries = [...e.dataTransfer.items].map((i) => i.webkitGetAsEntry?.()).filter(Boolean);
      const out = [];
      if (entries.length) { for (const en of entries) await walk(en, '', out); } else for (const f of e.dataTransfer.files) out.push({ file: f, rel: f.name });
      uploadFiles(out);
    };
    el.addEventListener('dragenter', onDragEnter); el.addEventListener('dragover', onDragOver); el.addEventListener('dragleave', onDragLeave); el.addEventListener('drop', onDrop);

    // ---------- trash ----------
    async function showTrash() {
      st.view = 'trash'; st.file = null; st.editor = null;
      const list = h('div.card.fl-card', h('div.body', skeleton(5, 16)));
      const emptyBtn = btn('Empty trash', { icon: 'trash', kind: 'danger', onclick: async () => {
        if (!(await confirm({ title: 'Empty the trash?', message: 'Everything in it is deleted for good. This cannot be undone.', confirm: 'Delete forever', danger: true }))) return;
        await api.del('/files/trash'); toast.ok('Trash emptied'); showTrash();
      } });
      clear(body, h('div.fl-toolbar', h('nav.fl-crumbs', h('a', { href: `/${ctx.sid}/files`, class: 'home', onclick: (e) => { e.preventDefault(); goDir(''); } }, icon('home'), h('span', 'server')), h('span.sep', '/'), h('span.cur', 'Trash')),
        h('div.grow'), btn('Back to files', { icon: 'arrowLeft', kind: 'ghost', onclick: () => goDir(st.dir) }), emptyBtn), list);
      let t;
      try { t = await api.get('/files/trash'); } catch (e) { return clear(list, empty('alert', "Couldn't read the trash", e.message)); }
      emptyBtn.disabled = !t.items.length;
      if (!t.items.length) return clear(list, empty('trash', 'The trash is empty', 'Deleted files land here first, so you can bring them back.'));
      clear(list, h('div.card-head', icon('trash'), h('div', h('h2', `${t.items.length} item${t.items.length === 1 ? '' : 's'}`), h('div.sub', `${bytes(t.total)} on disk. Kept until you empty the trash.`))),
        h('div.fl-tablewrap', h('table.table.fl-table.fl-trash', h('thead', h('tr', h('th', 'Name'), h('th', 'Was in'), h('th.mtime', 'Deleted'), h('th.size', 'Size'), h('th.actions'))),
          h('tbody', t.items.map((it) => h('tr',
            h('td.name', h('div.row', h(`span.fl-ic.${it.type === 'dir' ? 'dir' : 'f'}`, icon(fileIcon(it))), h('span.ellipsis', it.name))),
            h('td.small.muted.ellipsis', P.parent(it.path) || 'server folder'),
            h('td.mtime', { 'data-tip': dateTime(it.deletedAt) }, ago(it.deletedAt)),
            h('td.size.num', bytes(it.diskSize ?? it.size)),
            h('td.actions', h('div.row', btn('Restore', { icon: 'undo', size: 'sm', onclick: async () => {
              const r = await api.post('/files/trash/restore', { id: it.id }); toast.ok(`${it.name} restored`, { sub: r.path }); showTrash();
            } }), iconBtn('trash', 'Delete forever', async () => {
              if (!(await confirm({ title: `Delete ${it.name} forever?`, message: 'This cannot be undone.', confirm: 'Delete forever', danger: true }))) return;
              await api.del('/files/trash', { id: it.id }); toast.ok('Deleted for good'); showTrash();
            })))))))));
    }

    // ---------- file view / editor ----------
    async function showFile(path) {
      st.view = 'file'; st.dir = P.parent(path); st.dirty = false;
      const head = h('div.fl-edhead');
      const area = h('div.card.fl-edcard', h('div.body', skeleton(12, 14)));
      clear(body, h('div.fl-toolbar', crumbs), head, area);
      renderCrumbs(P.base(path));
      let f;
      try { f = await api.get(`/files/read?${qs({ path })}`); } catch (e) {
        clear(area, empty('alert', `Couldn't open ${P.base(path)}`, e.message, btn('Back to the folder', { icon: 'arrowLeft', onclick: () => goDir(st.dir) })));
        return;
      }
      if (st.view !== 'file') return;
      st.file = f;
      const x = P.ext(path);
      const back = btn('', { icon: 'arrowLeft', kind: 'ghost', title: 'Back to the folder', onclick: () => goDir(st.dir) });
      const dl = btn('Download', { icon: 'download', onclick: () => download([path]) });
      const meta = h('div.small.dim', `${bytes(f.size)} · modified ${ago(f.mtime)}`);
      if (!f.editable) {
        clear(head, back, h('div.grow', h('div.fl-edtitle', icon(fileIcon({ name: path })), h('b', P.base(path))), meta), EXTRACTABLE.test(x) ? btn('Extract here', { icon: 'folderOpen', onclick: () => extract(path) }) : null, dl);
        if (IMAGE.test(x)) {
          return clear(area, h('div.fl-imgview', h('img', { src: `${api.base}/files/download?${qs({ path, inline: 1 })}`, alt: P.base(path),
            onload: (e) => { meta.textContent = `${e.target.naturalWidth}×${e.target.naturalHeight} · ${bytes(f.size)} · modified ${ago(f.mtime)}`; } })));
        }
        if (f.binary) {
          return clear(area, empty(fileIcon({ name: path }), x === 'jar' ? 'Java archive' : ARCHIVE.test(x) ? 'Archive' : 'Binary file',
            ARCHIVE.test(x) ? (EXTRACTABLE.test(x) ? 'Extract it into a folder next to it, or download it.' : 'Mods and libraries are jar files. Download it to look inside.') : 'This file is not text, so it can’t be edited here. Download it instead.', dl.cloneNode(true)));
        }
        // too large: read-only preview of the start
        const ed = createEditor({ text: f.text, lang: LANG[x], readOnly: true });
        clear(area, callout('info', 'info', 'Read-only preview', `This file is ${bytes(f.size)}, too big to edit here. Showing the first ${bytes(f.text.length)}; download it for the rest.`), ed.el);
        return;
      }
      const lang = LANG[x] || (path.endsWith('.json') ? 'json' : null);
      const ed = createEditor({ text: f.text, lang, onChange: () => { setDirty(ed.value() !== st.saved); validate(); }, onSave: () => save() });
      st.editor = ed; st.saved = f.text;
      const errBar = h('div.fl-err.hidden');
      const dirtyDot = h('span.dot.orange.hidden', { 'data-tip': 'Unsaved changes' });
      const keepBak = h('label.row.small.fl-bak', switchEl(localStorage.getItem('sp.files.bak') === '1', (on) => localStorage.setItem('sp.files.bak', on ? '1' : '0')), h('span', 'Keep a .bak'));
      keepBak.dataset.tip = 'Save the previous version as <name>.bak next to the file';
      const saveBtn = btn('Save', { icon: 'save', kind: 'primary', title: 'Save (Ctrl+S)', onclick: () => save() });
      clear(head, back, h('div.grow', h('div.fl-edtitle', icon(fileIcon({ name: path })), h('b', P.base(path)), dirtyDot, lang ? badge(lang.toUpperCase()) : null), meta),
        keepBak, iconBtn('refresh', 'Reload from disk', async () => {
          if (st.dirty && !(await confirm({ title: 'Reload from disk?', message: 'Your unsaved changes are lost.', confirm: 'Reload', danger: true }))) return;
          showFile(path);
        }, { size: '' }), dl, saveBtn);
      clear(area, errBar, ed.el);
      setTimeout(() => ed.focus(), 30);
      function setDirty(d) { st.dirty = d; dirtyDot.classList.toggle('hidden', !d); saveBtn.classList.toggle('pulse', d); document.title = `${d ? '● ' : ''}${P.base(path)} · Files · spawnpoint`; }
      function validate() {
        if (lang !== 'json') return true;
        const err = jsonLocate(ed.value());
        errBar.classList.toggle('hidden', !err);
        ed.markError(err ? err.line : null);
        if (err) clear(errBar, icon('alert'), h('span.grow', h('b', `Line ${err.line}, column ${err.col}: `), err.message), btn('Go to line', { size: 'sm', onclick: () => ed.gotoLine(err.line, err.col) }));
        saveBtn.disabled = !!err;
        return !err;
      }
      validate();
      let saving = false;
      async function save(force = false) {
        if (!validate()) { toast.error('Fix the JSON error first', { sub: errBar.textContent }); return; }
        if (saving) return; // Ctrl+S twice / Save while saving: one write at a time
        saving = true;
        const content = ed.value();
        try {
          const r = await api.put('/files/write', { path, content, mtime: st.file.mtime, force, backup: localStorage.getItem('sp.files.bak') === '1' });
          st.file.mtime = r.mtime; st.saved = content; setDirty(false);
          meta.textContent = `${bytes(r.size)} · saved just now`;
          toast.ok(`${P.base(path)} saved`, { sub: path === 'server.properties' ? 'Settings that need a restart apply after the next one' : /\.(json|toml|properties|ya?ml|cfg)$/.test(path) && ctx.status?.service?.state === 'active' ? 'Most config files are only read at startup: restart to apply' : undefined, timeout: 3000 });
        } catch (e) {
          if (e.status === 409 && /changed on disk/.test(e.message)) {
            saving = false;
            if (await confirm({ title: 'The file changed on disk', message: 'Something else (the server or a mod) changed this file since you opened it. Overwrite it with your version?', confirm: 'Overwrite', danger: true })) return save(true);
            return;
          }
          toast.error("Couldn't save", { sub: e.message });
        } finally { saving = false; }
      }
      st.saveFile = save;
    }

    // ---------- page wiring ----------
    const onKey = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's' && st.view === 'file' && st.editor && !e.defaultPrevented) { e.preventDefault(); st.saveFile?.(); }
      if (e.key === 'Escape' && st.view === 'list' && st.selected.size && !document.querySelector('.overlay, .menu')) { st.selected.clear(); renderSel(); renderList(st.searchResults && st.search ? st.searchResults : sorted(), { searching: !!(st.searchResults && st.search) }); }
    };
    const onBeforeUnload = (e) => { if (st.dirty) { e.preventDefault(); e.returnValue = ''; } };
    const onNav = async (e) => {
      const a = e.target.closest?.('a[href^="/"]');
      if (!a || !st.dirty || e.ctrlKey || e.metaKey || e.button !== 0) return;
      e.preventDefault(); e.stopPropagation();
      if (await confirm({ title: 'Discard unsaved changes?', message: `${P.base(st.file.path)} has unsaved changes.`, confirm: 'Discard', danger: true })) { st.dirty = false; ctx.navigate(a.getAttribute('href')); }
    };
    // buttons inside the page that navigate (Back, breadcrumbs) go through goDir/goFile → route() asks there
    document.addEventListener('keydown', onKey);
    window.addEventListener('beforeunload', onBeforeUnload);
    document.addEventListener('click', onNav, true);

    await route();
    return () => {
      document.removeEventListener('keydown', onKey); window.removeEventListener('beforeunload', onBeforeUnload); document.removeEventListener('click', onNav, true);
      upPanel.remove();
    };
  },
};

async function walk(entry, prefix, out) {
  if (entry.isFile) { const f = await new Promise((res, rej) => entry.file(res, rej)); out.push({ file: f, rel: prefix + f.name }); return; }
  if (!entry.isDirectory) return;
  const reader = entry.createReader();
  for (;;) {
    const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
    if (!batch.length) break;
    for (const e of batch) await walk(e, `${prefix}${entry.name}/`, out);
  }
}

// Folder picker for copy/move.
function pickFolder({ title, confirmLabel, start = '', api }) {
  let cur = start;
  const list = h('div.fl-pick-list'); const crumbs = h('div.fl-crumbs.fl-pick-crumbs');
  const load = async () => {
    const parts = cur ? cur.split('/') : [];
    clear(crumbs, h('a', { href: '#', class: 'home', onclick: (e) => { e.preventDefault(); cur = ''; load(); } }, icon('home'), h('span', 'server')),
      parts.map((p, i) => [h('span.sep', '/'), h('a', { href: '#', onclick: (e) => { e.preventDefault(); cur = parts.slice(0, i + 1).join('/'); load(); } }, p)]));
    clear(list, skeleton(4, 14));
    try {
      const r = await api.get(`/files/list?path=${encodeURIComponent(cur)}`);
      const dirs = r.entries.filter((e) => e.type === 'dir' || e.target === 'dir').sort((a, b) => a.name.localeCompare(b.name));
      clear(list, dirs.length ? dirs.map((d) => h('button.fl-pick-item', { type: 'button', onclick: () => { cur = P.join(cur, d.name); load(); } }, icon('folder'), h('span.ellipsis', d.name), icon('chevronRight'))) : h('div.small.dim', { style: { padding: '14px' } }, 'No folders inside.'));
    } catch (e) { clear(list, h('div.small.bad', { style: { padding: '14px' } }, e.message)); }
  };
  const m = modal({ title, icon: 'folderOpen', body: h('div.col', crumbs, list),
    foot: (close) => [btn('New folder', { icon: 'folderPlus', kind: 'ghost', onclick: async () => {
      const n = await prompt({ title: 'New folder', label: 'Name', confirm: 'Create', mono: true, validate: (v) => (!v.trim() || v.includes('/') ? 'Enter a name without /' : null) });
      if (!n) return; await api.post('/files/create', { path: P.join(cur, n.trim()), type: 'dir' }); cur = P.join(cur, n.trim()); load();
    } }), h('span.grow'), btn('Cancel', { kind: 'ghost', onclick: () => close(null) }), btn(confirmLabel, { kind: 'primary', onclick: () => close(cur) })] });
  m.el.querySelector('.modal-foot').style.alignItems = 'center';
  load();
  return m.done.then((v) => (typeof v === 'string' ? v : null));
}

// ---------- editor: textarea over a highlighted <pre>, gutter with line numbers ----------
const LINE = 20;
function createEditor({ text, lang, readOnly = false, onChange, onSave }) {
  const ta = h('textarea.fl-ta', { spellcheck: false, autocapitalize: 'off', autocomplete: 'off', wrap: 'off', readOnly, 'aria-label': 'File contents' });
  ta.value = text;
  const pre = h('pre.fl-hl', { 'aria-hidden': 'true' });
  const gutter = h('div.fl-gutter', { 'aria-hidden': 'true' });
  const errLine = h('div.fl-errline.hidden');
  const curLine = h('div.fl-curline');
  const scroller = h('div.fl-scroll', curLine, errLine, pre, ta);
  const el = h(`div.fl-editor${readOnly ? '.ro' : ''}`, gutter, scroller);
  const big = text.length > 400000;
  let lines = 0;
  const paint = () => {
    const v = ta.value;
    pre.innerHTML = (big || !lang ? esc(v) : highlight(v, lang)) + (v.endsWith('\n') || !v ? ' ' : '');
    const n = v.split('\n').length;
    if (n !== lines) { lines = n; gutter.textContent = Array.from({ length: n }, (_, i) => i + 1).join('\n'); }
    size();
  };
  const size = () => {
    // the textarea grows to its content so the outer box scrolls everything together (gutter included)
    ta.style.height = '0px';
    const hgt = Math.max(ta.scrollHeight, lines * LINE + 24);
    ta.style.height = `${hgt}px`; pre.style.minHeight = `${hgt}px`;
    ta.style.width = '0px'; ta.style.width = `${Math.max(ta.scrollWidth, scroller.clientWidth)}px`;
  };
  const caret = () => { const ln = ta.value.slice(0, ta.selectionStart).split('\n').length; curLine.style.transform = `translateY(${(ln - 1) * LINE + 12}px)`; };
  const repaint = debounce(paint, big ? 300 : 40);
  ta.addEventListener('input', () => { repaint(); onChange?.(); caret(); });
  for (const ev of ['click', 'keyup', 'select']) ta.addEventListener(ev, caret);
  ta.addEventListener('keydown', (e) => {
    if (readOnly) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); onSave?.(); return; }
    if (e.key === 'Tab' && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      const unit = /^\t/m.test(ta.value) ? '\t' : '  ';
      const a = ta.selectionStart; const b = ta.selectionEnd; const v = ta.value;
      if (a === b && !e.shiftKey) { document.execCommand('insertText', false, unit); return; }
      const ls = v.lastIndexOf('\n', a - 1) + 1; const block = v.slice(ls, b);
      const out = e.shiftKey ? block.replace(/^(\t| {1,2})/gm, '') : block.replace(/^/gm, unit);
      ta.setSelectionRange(ls, b); document.execCommand('insertText', false, out); ta.setSelectionRange(ls, ls + out.length);
    } else if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey) {
      const a = ta.selectionStart; const v = ta.value; const ls = v.lastIndexOf('\n', a - 1) + 1;
      let ind = v.slice(ls, a).match(/^[ \t]*/)[0];
      if (/[{[]\s*$/.test(v.slice(ls, a))) ind += /^\t/m.test(v) ? '\t' : '  ';
      e.preventDefault(); document.execCommand('insertText', false, `\n${ind}`);
    }
  });
  const ro = new ResizeObserver(() => size());
  requestAnimationFrame(() => { paint(); ro.observe(scroller); caret(); });
  return {
    el, value: () => ta.value, focus: () => ta.focus({ preventScroll: true }),
    gotoLine(n, col = 1) {
      const v = ta.value; let pos = 0; for (let i = 1; i < n; i++) pos = v.indexOf('\n', pos) + 1;
      ta.focus(); ta.setSelectionRange(pos + col - 1, pos + col - 1); caret();
      const box = el.closest('.fl-edcard') ? el : el; box.scrollTop = Math.max(0, (n - 5) * LINE);
    },
    markError(n) { errLine.classList.toggle('hidden', !n); if (n) errLine.style.transform = `translateY(${(n - 1) * LINE + 12}px)`; gutter.dataset.err = n || ''; },
  };
}

const esc = (s) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
const span = (cls, s) => (s ? `<span class="t-${cls}">${esc(s)}</span>` : '');

// Lightweight highlighters: return HTML with exactly the same characters as the input.
function highlight(text, lang) {
  if (lang === 'json') return tokens(text, /("(?:[^"\\\n]|\\.)*"?)(?=\s*:)|("(?:[^"\\\n]|\\.)*"?)|(-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)|\b(true|false|null)\b|(\/\/.*$)|([{}[\]])/gm, ['key', 'str', 'num', 'kw', 'com', 'punc']);
  if (lang === 'properties') return text.split('\n').map((l) => {
    if (/^\s*[#!]/.test(l)) return span('com', l);
    const m = l.match(/^(\s*)((?:\\.|[^=:\s\\])+)(\s*[=:]\s*|\s+)?(.*)$/);
    if (!m) return esc(l);
    return esc(m[1]) + span('key', m[2]) + span('punc', m[3] || '') + value(m[4]);
  }).join('\n');
  if (lang === 'toml') return text.split('\n').map((l) => {
    if (/^\s*[#;]/.test(l)) return span('com', l);
    const sec = l.match(/^(\s*)(\[\[?[^\]]*\]\]?)(.*)$/); if (sec) return esc(sec[1]) + span('sec', sec[2]) + inline(sec[3]);
    const kv = l.match(/^(\s*)([^=#\s][^=#]*?)(\s*[=:]\s*)(.*)$/); if (kv) return esc(kv[1]) + span('key', kv[2]) + span('punc', kv[3]) + inline(kv[4]);
    return inline(l);
  }).join('\n');
  if (lang === 'yaml') return text.split('\n').map((l) => {
    if (/^\s*#/.test(l)) return span('com', l);
    const kv = l.match(/^(\s*(?:-\s+)?)("[^"]*"|'[^']*'|[^\s#:'"-][^#:]*?|-[^\s#:][^#:]*?)(:)(\s.*|$)/);
    if (kv) return esc(kv[1]).replace('-', '<span class="t-punc">-</span>') + span('key', kv[2]) + span('punc', kv[3]) + inline(kv[4]);
    const li = l.match(/^(\s*)(-)(\s.*|$)/); if (li) return esc(li[1]) + span('punc', li[2]) + inline(li[3]);
    return inline(l);
  }).join('\n');
  if (lang === 'log') return text.split('\n').map((l) => {
    const m = l.match(/^(\[[\d:]+\] )(\[[^\]]*\/)(INFO|WARN|ERROR|FATAL|DEBUG)(\][^:]*:)(.*)$/);
    if (!m) return /^\s+at |^\S+Exception|^Caused by/.test(l) ? span('err', l) : esc(l);
    return span('com', m[1]) + span('dim', m[2]) + span(m[3] === 'INFO' ? 'dim' : m[3] === 'WARN' ? 'warn' : m[3] === 'DEBUG' ? 'kw' : 'err', m[3]) + span('dim', m[4]) + (m[3] === 'WARN' ? span('warn', m[5]) : /ERROR|FATAL/.test(m[3]) ? span('err', m[5]) : esc(m[5]));
  }).join('\n');
  if (lang === 'sh') return tokens(text, /(#.*$)|("(?:[^"\\]|\\.)*"|'[^']*')|(\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|\$\(|\$\d)|(^\s*(?:exec|cd|if|then|fi|else|for|do|done|export|set|while|case|esac)\b)|(\s-{1,2}[A-Za-z][\w:+=.-]*)/gm, ['com', 'str', 'kw', 'key', 'num']);
  if (lang === 'mcfunction') return text.split('\n').map((l) => (/^\s*#/.test(l) ? span('com', l) : l.replace(/^(\s*)(\S+)(.*)$/, (_, a, b, c) => esc(a) + span('key', b) + inline(c)) || esc(l))).join('\n');
  return esc(text);
}
function value(v) {
  if (/^(true|false)$/.test(v)) return span('kw', v);
  if (/^-?\d+(\.\d+)?$/.test(v)) return span('num', v);
  return span('str', v);
}
function inline(s) { return tokens(s, /(\s#.*$|^#.*$)|("(?:[^"\\]|\\.)*"?|'[^']*'?)|(-?\b\d+(?:\.\d+)?\b)|\b(true|false|null|yes|no|on|off)\b|([[\]{},])/g, ['com', 'str', 'num', 'kw', 'punc']); }
function tokens(text, re, names) {
  let out = ''; let last = 0;
  for (const m of text.matchAll(re)) {
    if (!m[0]) { re.lastIndex++; continue; }
    out += esc(text.slice(last, m.index));
    const gi = m.findIndex((g, i) => i > 0 && g !== undefined);
    out += span(names[gi - 1] || 'str', m[0]);
    last = m.index + m[0].length;
  }
  return out + esc(text.slice(last));
}

// JSON error with line/column (same idea as the server check, so the UI can point at the line).
function jsonLocate(t) {
  if (!t.trim()) return null;
  try { JSON.parse(t); return null; } catch { /* find where */ }
  let i = 0;
  const err = (message) => { throw { pos: i, message }; };
  const ws = () => { while (i < t.length && ' \t\n\r'.includes(t[i])) i++; };
  const str = () => { i++; while (i < t.length && t[i] !== '"') { if (t[i] === '\\') i++; else if (t[i] === '\n') err('line break inside a string (missing closing quote?)'); i++; } if (i >= t.length) err('missing closing quote'); i++; };
  const value = () => {
    ws(); const c = t[i];
    if (c === '{') { i++; ws(); if (t[i] === '}') { i++; return; } for (;;) { ws(); if (t[i] !== '"') err(t[i] === '}' ? 'trailing comma before }' : 'expected a "quoted" key'); str(); ws(); if (t[i] !== ':') err('expected : after the key'); i++; value(); ws(); if (t[i] === ',') { i++; continue; } if (t[i] === '}') { i++; return; } err('expected , or } (missing comma?)'); } }
    if (c === '[') { i++; ws(); if (t[i] === ']') { i++; return; } for (;;) { ws(); if (t[i] === ']') err('trailing comma before ]'); value(); ws(); if (t[i] === ',') { i++; continue; } if (t[i] === ']') { i++; return; } err('expected , or ] (missing comma?)'); } }
    if (c === '"') return str();
    const m = t.slice(i, i + 40).match(/^(-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?|true|false|null)/);
    if (m) { i += m[0].length; return; }
    err(i >= t.length ? 'unexpected end of file' : `unexpected ${JSON.stringify(t[i])}`);
  };
  try { value(); ws(); if (i < t.length) err('unexpected text after the end'); return { line: 1, col: 1, message: 'invalid JSON' }; } catch (e) {
    if (e.pos == null) return { line: 1, col: 1, message: 'invalid JSON' };
    const before = t.slice(0, e.pos); return { line: before.split('\n').length, col: e.pos - before.lastIndexOf('\n'), message: e.message };
  }
}
