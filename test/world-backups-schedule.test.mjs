// Pure helpers of the backups, world and schedule modules.
import test from 'node:test';
import assert from 'node:assert/strict';
import { archiveName, dateFromName, compression, retentionVictims, slug } from '../src/modules/40-backups.js';
import { parseDatapackList, ruleMeta } from '../src/modules/41-world.js';
import { nextRun, nextRuns, describeSchedule, validateSchedule, periodMs } from '../src/modules/42-schedule.js';

const at = (y, mo, d, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime();

test('archive names', () => {
  const d = new Date(2026, 11, 20, 4, 5, 6);
  assert.equal(archiveName('world', { date: d }), 'world-20261220-040506.tar.zst');
  assert.equal(archiveName('world', { date: d, label: 'Before the End fight!', ext: 'tar.gz' }), 'world-20261220-040506-before-the-end-fight.tar.gz');
  assert.equal(slug('  Ünïcode   name__x '), 'unicode-name-x');
});

test('dates from foreign backup names', () => {
  assert.equal(dateFromName('world-26.4-20261220-0226.tar.gz'), at(2026, 12, 20, 2, 26));
  assert.equal(dateFromName('world-20261220-031500-x.tar.zst'), new Date(2026, 11, 20, 3, 15, 0).getTime());
  assert.equal(dateFromName('random.zip'), null);
  assert.equal(compression('a.tar.zst'), 'zstd');
  assert.equal(compression('a.tgz'), 'gzip');
  assert.equal(compression('a.zip'), 'zip');
});

test('retention keeps newest N or newer than D days, never pinned or foreign', () => {
  const now = at(2026, 12, 20, 12);
  const mk = (i, days, extra = {}) => ({ file: `b${i}`, created: now - days * 86400e3, managed: true, pinned: false, ...extra });
  const list = [mk(1, 0.1), mk(2, 1), mk(3, 2), mk(4, 3, { pinned: true }), mk(5, 4), mk(6, 5, { managed: false }), mk(7, 10)];
  assert.deepEqual(retentionVictims(list, { keepLast: 2 }, now).map((e) => e.file), ['b3', 'b5', 'b7']);
  assert.deepEqual(retentionVictims(list, { keepDays: 3 }, now).map((e) => e.file), ['b5', 'b7']);
  assert.deepEqual(retentionVictims(list, { keepLast: 1, keepDays: 1.5 }, now).map((e) => e.file), ['b3', 'b5', 'b7']);
  assert.deepEqual(retentionVictims(list, { keepLast: 0, keepDays: 0 }, now), []);
});

test('datapack list parsing', () => {
  const t = 'There are 3 data pack(s) enabled: [vanilla (built-in)], [fabric-convention-tags-v2 (Fabric mod)], [file/My Pack (v2).zip (world)]';
  assert.deepEqual(parseDatapackList(t), [
    { id: 'vanilla', source: 'built-in' }, { id: 'fabric-convention-tags-v2', source: 'Fabric mod' }, { id: 'file/My Pack (v2).zip', source: 'world' }]);
  assert.deepEqual(parseDatapackList('There are no more data packs available'), []);
});

test('game rule metadata, new and legacy names', () => {
  assert.equal(ruleMeta('minecraft:keep_inventory').label, 'Keep inventory');
  assert.equal(ruleMeta('keepInventory').category, 'Players');
  assert.equal(ruleMeta('minecraft:random_tick_speed').default, 3);
  assert.equal(ruleMeta('mymod:thing').category, 'Other');
});

test('schedules: daily, weekly, interval', () => {
  const now = at(2026, 12, 20, 3, 59); // Sunday
  assert.equal(nextRun({ kind: 'daily', time: '04:00' }, now), at(2026, 12, 20, 4, 0));
  assert.equal(nextRun({ kind: 'daily', time: '04:00' }, at(2026, 12, 20, 4, 0)), at(2026, 12, 21, 4, 0));
  assert.equal(nextRun({ kind: 'weekly', days: [1, 3], time: '05:30' }, now), at(2026, 12, 21, 5, 30));
  assert.equal(nextRun({ kind: 'weekly', days: [0], time: '03:00' }, now), at(2026, 12, 27, 3, 0));
  assert.equal(nextRun({ kind: 'interval', every: 6, unit: 'hours', offset: 0 }, now), at(2026, 12, 20, 6, 0));
  assert.equal(nextRun({ kind: 'interval', every: 6, unit: 'hours', offset: 30 }, at(2026, 12, 20, 23, 0)), at(2026, 12, 21, 0, 30));
  assert.equal(nextRun({ kind: 'interval', every: 15, unit: 'minutes', offset: 0 }, at(2026, 12, 20, 10, 7)), at(2026, 12, 20, 10, 15));
  assert.deepEqual(nextRuns({ kind: 'interval', every: 8, unit: 'hours', offset: 0 }, 3, now), [at(2026, 12, 20, 8), at(2026, 12, 20, 16), at(2026, 12, 21, 0)]);
  assert.equal(describeSchedule({ kind: 'weekly', days: [1, 2, 3, 4, 5], time: '04:00' }), 'Weekdays at 04:00');
  assert.equal(describeSchedule({ kind: 'interval', every: 1, unit: 'hours', offset: 0 }), 'Every hour');
  assert.equal(periodMs({ kind: 'weekly', days: [0, 3], time: '01:00' }), 3.5 * 86400e3);
});

test('schedule validation', () => {
  assert.throws(() => validateSchedule({ kind: 'daily', time: '25:00' }));
  assert.throws(() => validateSchedule({ kind: 'weekly', days: [], time: '04:00' }));
  assert.throws(() => validateSchedule({ kind: 'interval', every: 2, unit: 'minutes' }));
  assert.deepEqual(validateSchedule({ kind: 'weekly', days: [5, 1, 1, 9], time: '04:00' }), { kind: 'weekly', days: [1, 5], time: '04:00' });
});
