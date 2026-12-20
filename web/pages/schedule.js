// Schedule: automatic tasks (backups, restarts with warnings, start/stop, commands, announcements) with a friendly
// schedule builder, conditions, run now, last result, next runs and a run history.
import { h, clear, btn, iconBtn, switchEl, seg, toast, modal, confirm, menu, drawer, empty, skeleton, callout, badge, field,
  duration, ago, dateTime, plural, debounce, useCss, icon } from '/js/ui.js';

const TYPES = {
  backup: { label: 'Back up', icon: 'archive', color: 'orange', text: 'Save a backup of the world.' },
  restart: { label: 'Restart', icon: 'restart', color: 'gold', text: 'Restart the server, warning players first.' },
  stop: { label: 'Stop', icon: 'stop', color: 'red', text: 'Shut the server down (e.g. at night).' },
  start: { label: 'Start', icon: 'play', color: 'green', text: 'Start the server if it is off.' },
  command: { label: 'Run commands', icon: 'terminal', color: 'blue', text: 'Run one or more console commands.' },
  broadcast: { label: 'Announce', icon: 'send', color: 'purple', text: 'Send a message to everyone online.' },
};
const DAYS = [[1, 'Mon'], [2, 'Tue'], [3, 'Wed'], [4, 'Thu'], [5, 'Fri'], [6, 'Sat'], [0, 'Sun']];
export const PRESETS = [
  { id: 'backup', title: 'Nightly backup', text: 'Every day at 04:00, only if someone played since the last one.', icon: 'archive',
    task: { type: 'backup', name: 'Nightly backup', schedule: { kind: 'daily', time: '04:00' }, payload: { label: '', scope: 'world' }, conditions: { players: 'any', onlyIfActivity: true } } },
  { id: 'restart', title: 'Daily restart', text: 'Every day at 05:00 with a 5-minute warning in chat. Keeps memory use fresh.', icon: 'restart',
    task: { type: 'restart', name: 'Daily restart', schedule: { kind: 'daily', time: '05:00' }, payload: { warn: 300 }, conditions: { players: 'any', onlyIfRunning: true } } },
  { id: 'announce', title: 'Hourly announcement', text: 'A message every hour while players are online, e.g. your Discord link.', icon: 'send',
    task: { type: 'broadcast', name: 'Hourly announcement', schedule: { kind: 'interval', every: 1, unit: 'hours', offset: 0 }, payload: { message: 'Join our Discord: ' }, conditions: { players: 'online' } } },
  { id: 'backup6', title: 'Backup every 6 hours', text: 'For busy servers: never lose more than a few hours.', icon: 'archive',
    task: { type: 'backup', name: 'Backup every 6 hours', schedule: { kind: 'interval', every: 6, unit: 'hours', offset: 0 }, payload: { label: '', scope: 'world' }, conditions: { players: 'any', onlyIfActivity: true } } },
];
const fmtTime = (t) => new Date(t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
function whenText(t) {
  if (!t) return '–';
  const d = new Date(t); const now = new Date();
  const tomorrow = new Date(now); tomorrow.setDate(now.getDate() + 1);
  const day = d.toDateString() === now.toDateString() ? 'today' : d.toDateString() === tomorrow.toDateString() ? 'tomorrow' : d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
  return `${day} ${fmtTime(t)}`;
}
const STATUS = { ok: ['green', 'checkCircle', 'Done'], failed: ['red', 'xCircle', 'Failed'], skipped: ['', 'minus', 'Skipped'], running: ['orange', 'refresh', 'Running'] };

export default {
  async mount(el, ctx) {
    useCss('/css/pages/schedule.css');
    el.classList.add('pg-schedule');
    let data = null; let runs = [];
    const listEl = h('div', skeleton(4, 22));
    const runsEl = h('div');
    const tzEl = h('span');
    el.append(
      h('div.page-head',
        h('div.grow', h('p', 'Let the server look after itself: backups, restarts and messages on a timetable. ', tzEl)),
        h('div.row.wrap',
          btn('Presets', { icon: 'sparkles', onclick: (e) => menu(e.currentTarget, PRESETS.map((p) => ({ label: p.title, icon: p.icon, onclick: () => editor(p.task) }))) }),
          btn('New task', { icon: 'plus', kind: 'primary', onclick: () => editor() }))),
      h('div.layout', listEl, h('div.side', runsEl)));

    async function load() {
      try { [data, runs] = await Promise.all([ctx.api.get('/schedule'), ctx.api.get('/schedule/runs?limit=30')]); }
      catch (e) { clear(listEl, empty('alert', "Couldn't load the schedule", e.message, btn('Try again', { icon: 'refresh', onclick: load }))); return; }
      tzEl.textContent = `Times are in ${data.tz} (the dashboard's time zone).`;
      renderList(); renderRuns();
    }
    const reload = debounce(load, 250);

    function renderList() {
      if (!data.tasks.length) {
        clear(listEl, h('div.card.onboard',
          h('div.ob-head', h('div.ob-icon', icon('calendar')), h('div', h('h2', 'Nothing scheduled yet'), h('p.muted', 'Start with a preset; you can change every detail before saving.'))),
          h('div.presets', PRESETS.map((p) => h('button.preset', { type: 'button', onclick: () => editor(p.task) },
            h(`div.t-icon.${TYPES[p.task.type].color}`, icon(p.icon)), h('div.grow', h('div.strong', p.title), h('div.small.muted', p.text)), icon('plus')))),
          h('div.row', { style: { justifyContent: 'center', marginTop: '6px' } }, btn('Or build one from scratch', { kind: 'ghost', icon: 'plus', onclick: () => editor() }))));
        return;
      }
      const tasks = [...data.tasks].sort((a, b) => (b.enabled - a.enabled) || ((a.nextRun || Infinity) - (b.nextRun || Infinity)));
      clear(listEl, h('div.card.flush', h('div.card-head', icon('calendar'), h('div', h('h2', 'Tasks'), h('div.sub', `${plural(data.tasks.filter((t) => t.enabled).length, 'active task')} of ${data.tasks.length}`))),
        h('div.tasks', tasks.map(taskRow))));
    }

    function conditionsText(t) {
      const c = t.conditions || {}; const out = [];
      if (c.players === 'empty') out.push('only when nobody is online');
      if (c.players === 'online') out.push('only while players are online');
      if (c.onlyIfRunning) out.push('only if running');
      if (c.onlyIfActivity) out.push('skipped if nobody played');
      return out;
    }
    function payloadText(t) {
      const p = t.payload;
      switch (t.type) {
        case 'backup': return `${p.scope === 'full' ? 'Whole server' : 'World'}${p.label ? ` · "${p.label}"` : ''}`;
        case 'restart': return p.whenEmpty ? 'Waits until everyone has left' : p.warn ? `${duration(p.warn * 1000, { short: true })} warning in chat` : 'No warning';
        case 'stop': return p.warn ? `${duration(p.warn * 1000, { short: true })} warning in chat` : 'No warning';
        case 'command': return p.commands.map((c) => `/${c}`).join(' · ');
        case 'broadcast': return `“${p.message}”`;
        default: return '';
      }
    }

    function taskRow(t) {
      const ty = TYPES[t.type];
      const st = t.running ? 'running' : t.lastStatus;
      const [color, ic, word] = STATUS[st] || ['', 'clock', 'Never run'];
      const conds = conditionsText(t);
      return h(`div.task${t.enabled ? '' : '.off'}`, { dataset: { id: t.id } },
        h(`div.t-icon.${ty.color}`, icon(ty.icon)),
        h('div.grow.t-main',
          h('div.row.wrap.t-title', h('span.title', t.name), !t.enabled ? badge('Paused', '') : null),
          h('div.t-when', icon('clock'), h('span', t.describe), conds.map((c) => h('span.cond', c))),
          h('div.t-payload.ellipsis', payloadText(t))),
        h('div.t-status',
          t.enabled && t.nextRun ? h('div.next', h('span.dim', 'Next '), h('b', ago(t.nextRun)), h('span.dim', ` · ${whenText(t.nextRun)}`)) : h('div.next.dim', t.enabled ? 'No upcoming run' : 'Paused'),
          h(`div.last.${color || 'plain'}`, { 'data-tip': t.lastMessage || null }, st === 'running' ? h('span.spinner.tiny-spin') : icon(ic),
            st ? h('span', st === 'running' ? 'Running now' : `${word} ${ago(t.lastRun)}`, t.lastDuration && st !== 'running' && t.lastDuration >= 1000 ? ` · ${duration(t.lastDuration, { short: true })}` : '') : h('span', 'Never run'))),
        h('div.row.t-actions',
          switchEl(t.enabled, async (on) => { await ctx.api.put(`/schedule/${t.id}`, { enabled: on }); toast.ok(on ? `"${t.name}" is on` : `"${t.name}" paused`); load(); }),
          btn('', { icon: 'play', size: 'sm', title: 'Run now', disabled: !!t.running, onclick: () => runNow(t) }),
          iconBtn('moreV', 'More', (e) => menu(e.currentTarget, [
            { label: 'Edit', icon: 'edit', onclick: () => editor(t) },
            { label: 'History', icon: 'history', onclick: () => showHistory(t) },
            { label: 'Duplicate', icon: 'copy', onclick: () => editor({ ...t, id: undefined, name: `${t.name} (copy)` }) },
            '-',
            { label: 'Delete', icon: 'trash', danger: true, onclick: async () => {
              if (!(await confirm({ title: `Delete "${t.name}"?`, message: 'The task and its run history are removed. Nothing it made (like backups) is touched.', confirm: 'Delete', danger: true }))) return;
              await ctx.api.del(`/schedule/${t.id}`); toast.ok('Task deleted'); load();
            } },
          ]))));
    }

    async function runNow(t) {
      const warn = t.type === 'stop' || t.type === 'restart';
      if (warn && !(await confirm({ title: `Run "${t.name}" now?`, message: `This ${t.type === 'stop' ? 'stops' : 'restarts'} the server${t.payload.warn ? ` after a ${duration(t.payload.warn * 1000, { short: true })} warning in chat` : ' right away'}. Conditions are ignored when you run a task by hand.`, confirm: 'Run now' }))) return;
      toast(`Running "${t.name}"…`);
      try {
        const r = await ctx.api.post(`/schedule/${t.id}/run`);
        (r.status === 'failed' ? toast.error : r.status === 'skipped' ? toast : toast.ok)(r.status === 'failed' ? `"${t.name}" failed` : r.status === 'skipped' ? `"${t.name}" skipped` : `"${t.name}" done`, { sub: r.message });
      } catch (e) { toast.error(e.message); }
      load();
    }

    function renderRuns() {
      clear(runsEl, h('div.card.flush.runs-card', h('div.card-head', icon('history'), h('div', h('h2', 'Recent runs'))),
        runs.length ? h('div.runs', runs.map((r) => runRow(r, true))) : h('div', empty('history', 'No runs yet', 'Runs show up here with their result.'))));
    }
    function runRow(r, withName) {
      const [color, ic, word] = STATUS[r.status] || ['', 'clock', r.status];
      const ty = TYPES[r.type] || TYPES.command;
      return h('div.run',
        h(`div.r-dot.${color || 'plain'}`, r.status === 'running' ? h('span.spinner.tiny-spin') : icon(ic)),
        h('div.grow',
          h('div.row.wrap', { style: { gap: '6px' } }, withName ? h('span.strong', r.name || 'Deleted task') : h('span.strong', word), r.trigger !== 'schedule' ? badge(r.trigger === 'manual' ? 'by hand' : 'catch-up', r.trigger === 'manual' ? '' : 'blue') : null),
          r.message ? h('div.small.muted.msg', r.message) : null,
          h('div.tiny.dim', { 'data-tip': dateTime(r.started) }, `${ago(r.started)}${r.finished && r.finished - r.started >= 1000 ? ` · took ${duration(r.finished - r.started, { short: true })}` : ''}`, withName ? ` · ${ty.label.toLowerCase()}` : '')));
    }

    async function showHistory(t) {
      const d = drawer({ title: t.name, sub: t.describe, body: skeleton(5, 18) });
      try {
        const list = await ctx.api.get(`/schedule/${t.id}/runs?limit=100`);
        const ok = list.filter((r) => r.status === 'ok').length; const failed = list.filter((r) => r.status === 'failed').length;
        clear(d.body, list.length ? h('div.col',
          h('div.row.wrap', badge(`${ok} done`, 'green'), failed ? badge(`${failed} failed`, 'red') : null, badge(`${list.length - ok - failed} skipped or running`)),
          h('div.runs.sched-runs', list.map((r) => runRow({ ...r, type: t.type }, false)))) : empty('history', 'Never run', 'Use the play button to try it now.'));
      } catch (e) { clear(d.body, empty('alert', "Couldn't load the history", e.message)); }
    }

    // ---------- editor ----------
    function editor(src) {
      const editing = !!src?.id;
      const tk = JSON.parse(JSON.stringify(src || { type: 'backup', schedule: { kind: 'daily', time: '04:00' }, payload: {}, conditions: { players: 'any' } }));
      tk.payload ||= {}; tk.conditions ||= { players: 'any' };
      let nameTouched = !!src?.name;
      const name = h('input.input', { value: tk.name || '', placeholder: 'Name', maxlength: 80, oninput: () => { nameTouched = true; } });
      const typeEl = h('div.type-grid');
      const payloadEl = h('div.col');
      const schedEl = h('div.col');
      const condEl = h('div.col');
      const previewEl = h('div.preview');
      const err = h('div.hint.bad');
      const defaultNames = { backup: 'Backup', restart: 'Restart', stop: 'Stop the server', start: 'Start the server', command: 'Commands', broadcast: 'Announcement' };

      const renderType = () => clear(typeEl, Object.entries(TYPES).map(([k, ty]) => h(`button.type${tk.type === k ? '.on' : ''}`, { type: 'button', disabled: editing && tk.type !== k, onclick: () => {
        if (editing) return;
        tk.type = k; tk.payload = {};
        if (!nameTouched) name.value = '';
        name.placeholder = defaultNames[k];
        if (k === 'broadcast' && tk.conditions.players === 'any') tk.conditions.players = 'online';
        renderType(); renderPayload(); renderCond();
      } }, h(`div.t-icon.${ty.color}`, icon(ty.icon)), h('div', h('div.strong', ty.label), h('div.tiny.muted', ty.text)))));

      function renderPayload() {
        const p = tk.payload;
        const warnSel = (def) => {
          p.warn ??= def;
          const opts = [[0, 'No warning'], [30, '30 seconds'], [60, '1 minute'], [120, '2 minutes'], [300, '5 minutes'], [600, '10 minutes'], [900, '15 minutes']];
          const sel = h('select.input', { onchange: () => { p.warn = Number(sel.value); } }, opts.map(([v, l]) => h('option', { value: v, selected: p.warn === v }, l)));
          return field('Warn players first', sel, 'Counts down in chat (5 min, 1 min, 30 s, 10…1) so nobody is caught mid-fight. Skipped when nobody is online.');
        };
        switch (tk.type) {
          case 'backup': {
            p.scope ||= 'world';
            const label = h('input.input', { value: p.label || '', placeholder: 'Optional label, e.g. nightly', maxlength: 60, oninput: () => { p.label = label.value; } });
            clear(payloadEl, field('What to include', seg([{ value: 'world', label: 'World only' }, { value: 'full', label: 'Whole server' }], p.scope, (v) => { p.scope = v; })),
              field('Label', label, 'Retention and the copy to this machine follow your settings on the Backups page.'));
            break;
          }
          case 'restart':
            clear(payloadEl, field('How', seg([{ value: false, label: 'With a countdown' }, { value: true, label: 'When everyone has left' }], !!p.whenEmpty, (v) => { p.whenEmpty = v; renderPayload(); })),
              p.whenEmpty ? callout('info', 'hourglass', null, 'Waits until the server is empty, then restarts. If nobody is online it restarts right away.') : warnSel(300));
            break;
          case 'stop': clear(payloadEl, warnSel(60)); break;
          case 'start': clear(payloadEl, h('p.small.muted', 'Starts the server if it is stopped. Pair it with a Stop task to keep the server off at night.')); break;
          case 'command': {
            const ta = h('textarea.input.mono', { rows: 4, placeholder: 'One command per line, e.g.\nsave-all\nkill @e[type=item]', oninput: () => { p.commands = ta.value; } }, Array.isArray(p.commands) ? p.commands.join('\n') : p.commands || '');
            clear(payloadEl, field('Commands', ta, 'Run in order, like typing them in the console. No leading slash needed.'));
            break;
          }
          case 'broadcast': {
            const ta = h('textarea.input', { rows: 3, maxlength: 500, placeholder: 'Message shown in chat to everyone online', oninput: () => { p.message = ta.value; } }, p.message || '');
            clear(payloadEl, field('Message', ta, 'Shown as a server message in chat.'));
            break;
          }
          default: clear(payloadEl);
        }
      }

      function renderSchedule() {
        const sc = tk.schedule;
        const timeInput = () => {
          const i = h('input.input.time', { type: 'time', value: sc.time || '04:00', required: true, onchange: () => { sc.time = i.value; preview(); } });
          return i;
        };
        const kindSeg = seg([{ value: 'daily', label: 'Every day' }, { value: 'weekly', label: 'On certain days' }, { value: 'interval', label: 'Repeating' }], sc.kind, (k) => {
          if (k === 'daily') tk.schedule = { kind: 'daily', time: sc.time || '04:00' };
          if (k === 'weekly') tk.schedule = { kind: 'weekly', days: sc.days || [1, 2, 3, 4, 5], time: sc.time || '04:00' };
          if (k === 'interval') tk.schedule = { kind: 'interval', every: sc.every || 1, unit: sc.unit || 'hours', offset: sc.offset || 0 };
          renderSchedule();
        });
        const rows = [kindSeg];
        if (sc.kind === 'daily') rows.push(h('div.row', h('span.muted', 'at'), timeInput()));
        if (sc.kind === 'weekly') {
          rows.push(h('div.row.wrap.days', DAYS.map(([d, l]) => h(`button.day${sc.days.includes(d) ? '.on' : ''}`, { type: 'button', onclick: (e) => {
            sc.days = sc.days.includes(d) ? sc.days.filter((x) => x !== d) : [...sc.days, d];
            e.currentTarget.classList.toggle('on'); preview();
          } }, l)),
          h('span.quick', h('button.link', { type: 'button', onclick: () => { sc.days = [1, 2, 3, 4, 5]; renderSchedule(); } }, 'Weekdays'), ' · ', h('button.link', { type: 'button', onclick: () => { sc.days = [0, 6]; renderSchedule(); } }, 'Weekends'))));
          rows.push(h('div.row', h('span.muted', 'at'), timeInput()));
        }
        if (sc.kind === 'interval') {
          const every = h('input.input.num.every', { type: 'number', min: sc.unit === 'minutes' ? 5 : 1, value: sc.every, oninput: () => { sc.every = Number(every.value); preview(); } });
          const unit = h('select.input.unit', { onchange: () => { sc.unit = unit.value; if (sc.unit === 'minutes' && sc.every < 5) { sc.every = 15; } sc.offset = 0; renderSchedule(); } },
            h('option', { value: 'hours', selected: sc.unit === 'hours' }, sc.every === 1 ? 'hour' : 'hours'), h('option', { value: 'minutes', selected: sc.unit === 'minutes' }, 'minutes'));
          rows.push(h('div.row.wrap', h('span.muted', 'every'), every, unit,
            sc.unit === 'hours' ? [h('span.muted', 'at minute'), (() => { const o = h('input.input.num.every', { type: 'number', min: 0, max: 59, value: sc.offset || 0, oninput: () => { sc.offset = Number(o.value); preview(); } }); return o; })()] : null));
          rows.push(h('div.small.dim', sc.unit === 'hours' ? 'Counted from midnight: every 6 hours runs at 00, 06, 12 and 18.' : 'Counted from midnight, e.g. every 15 minutes runs at :00, :15, :30 and :45.'));
        }
        clear(schedEl, rows, previewEl);
        preview();
      }
      const preview = debounce(async () => {
        try {
          const r = await ctx.api.post('/schedule/preview', { schedule: tk.schedule });
          clear(previewEl, h('div.pv-head', icon('calendar'), h('b', r.describe)), h('div.pv-list', r.next.map((t, i) => h('span', { class: i ? '' : 'first' }, whenText(t)))));
          err.textContent = '';
        } catch (e) { clear(previewEl, h('div.small.bad', e.message)); }
      }, 200);

      function renderCond() {
        const c = tk.conditions;
        const isBackup = tk.type === 'backup';
        clear(condEl,
          field('Players', seg([{ value: 'any', label: 'Always' }, { value: 'empty', label: 'Only when empty' }, { value: 'online', label: 'Only when players are on' }], c.players || 'any', (v) => { c.players = v; }),
            'Checked at the moment the task is due; otherwise this run is skipped.'),
          h('label.check', h('input', { type: 'checkbox', checked: !!c.onlyIfRunning, onchange: (e) => { c.onlyIfRunning = e.target.checked; } }), h('span', 'Only if the server is running')),
          isBackup ? h('label.check', h('input', { type: 'checkbox', checked: !!c.onlyIfActivity, onchange: (e) => { c.onlyIfActivity = e.target.checked; } }),
            h('span', 'Skip if nobody has played since the last backup', h('span.tiny.muted.block', 'Saves space: an untouched world needs no new copy.'))) : null);
      }

      const enabledSw = switchEl(src ? src.enabled !== false : true, () => {});
      const m = modal({
        title: editing ? 'Edit task' : 'New task', icon: 'calendar', wide: true,
        body: h('div.col.sched-editor',
          h('div.section', h('div.label-text', 'What'), typeEl),
          h('div.section', payloadEl),
          h('div.section', h('div.label-text', 'When'), schedEl),
          h('details.section.more', { open: !!(tk.conditions.players !== 'any' || tk.conditions.onlyIfRunning || tk.conditions.onlyIfActivity) }, h('summary', 'Conditions'), h('div', { style: { marginTop: '10px' } }, condEl)),
          h('div.grid.c2', field('Name', name, 'Shown in the list and the history.'), h('div.field', h('label', 'Active'), h('div.row', enabledSw, h('span.small.muted', 'Paused tasks keep their settings')))),
          err),
        foot: (close) => [btn('Cancel', { kind: 'ghost', onclick: () => close() }), btn(editing ? 'Save' : 'Create task', { kind: 'primary', icon: 'check', onclick: save })],
      });
      name.placeholder = defaultNames[tk.type];
      renderType(); renderPayload(); renderSchedule(); renderCond();
      async function save() {
        const body = { name: name.value.trim(), type: tk.type, schedule: tk.schedule, payload: tk.payload, conditions: tk.conditions, enabled: enabledSw.input.checked };
        try {
          const r = editing ? await ctx.api.put(`/schedule/${src.id}`, body) : await ctx.api.post('/schedule', body);
          m.close();
          toast.ok(editing ? 'Task saved' : 'Task created', { sub: r.enabled && r.nextRun ? `Next run ${whenText(r.nextRun)}` : undefined });
          load();
        } catch (e) { err.textContent = e.message; }
      }
    }

    ctx.on('schedule', () => reload());
    await load();
    const preset = ctx.query.get('preset');
    if (preset) {
      const p = PRESETS.find((x) => x.id === preset);
      history.replaceState(null, '', `/${ctx.sid}/schedule`);
      if (p) editor(p.task);
    }
    const timer = setInterval(() => { if (data && !document.hidden) { renderList(); } }, 30000);
    return () => clearInterval(timer);
  },
};
