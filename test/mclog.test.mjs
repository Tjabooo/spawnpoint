import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseMessage, parseLogText } from '../src/mclog.js';

const known = (n) => ['Alice', 'Bob', 'Notch'].includes(n);
const p = (msg, level) => parseMessage(msg, { level, known });

test('joins, leaves, chat, say', () => {
  assert.deepEqual(p('System chat: Alice joined the game'), { kind: 'join', player: 'Alice', text: null, data: null });
  assert.equal(p('Alice joined the game').kind, 'join');
  assert.equal(p('Bob (formerly known as Bobby) joined the game').data.formerly, 'Bobby');
  assert.equal(p('System chat: Bob left the game').kind, 'leave');
  assert.deepEqual(p('Bob lost connection: Timed out'), { kind: '_lost', player: 'Bob', reason: 'Timed out' });
  assert.deepEqual(p('<Alice> hello <3 world'), { kind: 'chat', player: 'Alice', text: 'hello <3 world', data: null });
  assert.deepEqual(p('[Not Secure] <Alice> hi').data, { unsigned: true });
  assert.equal(p('[Not Secure] * Alice waves').data.emote, true);
  assert.deepEqual(p('[Not Secure] [Rcon] hello from rcon'), { kind: 'say', player: null, text: 'hello from rcon', data: { from: 'Rcon' } });
  assert.equal(p('[Server] restart soon').player, null);
  assert.equal(p('[Alice] i am alice').player, 'Alice');
  const login = p('Alice[/192.168.1.5:51234] logged in with entity id 1 at (0.5, -60.0, 12.25)');
  assert.equal(login.kind, '_login'); assert.equal(login.ip, '192.168.1.5'); assert.deepEqual(login.pos, [0.5, -60, 12.25]);
  assert.equal(p('Bob[local] logged in with entity id 2 at ([world]1.0, 2.0, 3.0)').pos[2], 3);
});

test('deaths and advancements', () => {
  assert.deepEqual(p('System chat: Notch was slain by Zed'), { kind: 'death', player: 'Notch', text: 'Notch was slain by Zed', data: { killer: 'Zed' } });
  assert.deepEqual(p('System chat: Bob hit the ground too hard while trying to escape Zed').data, { killer: 'Zed' });
  assert.equal(p('Alice fell from a high place').kind, 'death');
  assert.deepEqual(p('Alice was shot by Skeleton using Bow of Doom').data, { killer: 'Skeleton', weapon: 'Bow of Doom' });
  assert.equal(p('Alice drowned').kind, 'death');
  assert.equal(p('Stranger drowned'), null); // unknown name without the System chat prefix
  assert.equal(p('System chat: Stranger drowned').kind, 'death');
  assert.equal(p('Villager drowned while... not a template'), null);
  assert.deepEqual(p('System chat: Alice has made the advancement [Stone Age]'), { kind: 'advancement', player: 'Alice', text: 'Stone Age', data: { type: 'task' } });
  assert.equal(p('Alice has completed the challenge [How Did We Get Here?]').data.type, 'challenge');
  assert.equal(p('Alice has reached the goal [Sky\'s the Limit]').data.type, 'goal');
});

test('server events and admin feedback', () => {
  assert.deepEqual(p('Done (12.345s)! For help, type "help"'), { kind: 'start', player: null, text: null, data: { boot: 12.345 } });
  assert.equal(p('Stopping server').kind, 'stop');
  assert.equal(p("Can't keep up! Is the server overloaded? Running 2041ms or 40 ticks behind", 'WARN').data.ms, 2041);
  assert.equal(p('This crash report has been saved to: /srv/mc/crash-reports/crash-2026.txt').data.report, 'crash-reports/crash-2026.txt');
  assert.deepEqual(p('[Alice: Made Bob a server operator]'), { kind: 'op', player: 'Bob', text: null, data: { by: 'Alice' } });
  assert.equal(p('[Alice: Banned Bob: griefing]').text, 'griefing');
  assert.equal(p('[Server: Added Carol to the whitelist]').data.action, 'add');
  assert.equal(p('[Alice: Teleported Bob to Alice]'), null);
  const d = p('Disconnecting Mallory (3587c6c4-e826-4a08-8cf8-3d34b26e91fe): You are not white-listed on this server!');
  assert.equal(d.kind, 'denied'); assert.equal(d.player, 'Mallory');
  assert.equal(p('Disconnecting /1.2.3.4:5555: Took too long to log in'), null);
  assert.equal(p('Saving chunks for level'), null);
});

test('parseLogText dates lines and rolls over midnight', () => {
  const text = [
    '[23:59:50] [Server thread/INFO]: System chat: Alice joined the game',
    '[23:59:59] [Server thread/INFO]: <Alice> almost midnight',
    '[00:00:05] [Server thread/INFO]: <Alice> happy new day',
    'java.lang.Exception: continuation line',
    '[00:01:00] [Server thread/INFO]: System chat: Alice left the game',
  ].join('\n');
  const evs = parseLogText(text, { startDate: new Date(2026, 11, 19) });
  assert.equal(evs.length, 4);
  assert.equal(new Date(evs[0].ts).getDate(), 19);
  assert.equal(new Date(evs[2].ts).getDate(), 20);
  const back = parseLogText(text, { endDate: new Date(2026, 11, 20, 0, 2) });
  assert.equal(new Date(back[0].ts).getDate(), 19);
  assert.equal(new Date(back[3].ts).getDate(), 20);
});
