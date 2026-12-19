import test from 'node:test';
import assert from 'node:assert/strict';
import { effectiveWindowsOf, weekendAwareTimeVerdict, isWeekendDay, dayOfDate } from '../lib/weekend.mjs';
import { switchTimeVerdict, validateModelPool, normalizeModelPool } from '../lib/model-pool.mjs';
import { switchVerdictOf, switchTableOf } from '../lib/adapter/api-pool.mjs';

const SAT = new Date('2026-12-19T10:00:00'); // 周六
const SUN = new Date('2026-12-20T22:30:00'); // 周日（跨零点段另一侧）
const WED = new Date('2026-12-16T10:00:00'); // 周三

test('weekend: isWeekendDay/dayOfDate 口径（0=周日 6=周六；非法 Date → null）', () => {
  assert.equal(isWeekendDay(0), true);
  assert.equal(isWeekendDay(6), true);
  assert.equal(isWeekendDay(3), false);
  assert.equal(dayOfDate(new Date('2026-12-19T10:00:00')), 6);
  assert.equal(dayOfDate(new Date('2026-12-16T10:00:00')), 3);
  assert.equal(dayOfDate(new Date('not a date')), null);
});

test('weekend: effectiveWindowsOf 选套矩阵（无键/未启用/工作日/周末/惰性兜底）', () => {
  const base = ['02:00-06:00'];
  const wk = ['00:00-08:00'];
  assert.deepEqual(effectiveWindowsOf({ disabledWindows: base }, 6), base, '无 weekend 键 → 单套（旧数据零迁移）');
  assert.deepEqual(effectiveWindowsOf({ disabledWindows: base, weekend: { enabled: false, disabledWindows: wk } }, 6), base, 'enabled=false → 单套');
  assert.deepEqual(effectiveWindowsOf({ disabledWindows: base, weekend: { enabled: true, disabledWindows: wk } }, 3), base, '启用但今天工作日 → 工作日套');
  assert.deepEqual(effectiveWindowsOf({ disabledWindows: base, weekend: { enabled: true, disabledWindows: wk } }, 6), wk, '启用且周末 → 周末套');
  assert.deepEqual(effectiveWindowsOf({ disabledWindows: base, weekend: { enabled: true } }, 6), base, '启用但周末套缺失 → 惰性复制工作日套');
  assert.deepEqual(effectiveWindowsOf({ disabledWindows: base, weekend: { enabled: true, disabledWindows: wk } }, null), base, '无法判星期 → 工作日套（保守）');
});

test('weekend: switchTimeVerdict 判定矩阵（周六落周末禁用段被拒；工作日互不干扰；跨零点）', () => {
  const sw = { enabled: true, disabledWindows: ['02:00-06:00'], weekend: { enabled: true, disabledWindows: ['22:00-08:00'] } };
  assert.deepEqual(weekendAwareTimeVerdict(switchTimeVerdict, sw, SAT).within, true, '周六 10:00：周末禁用段 22-08 外 → 可用');
  assert.deepEqual(weekendAwareTimeVerdict(switchTimeVerdict, sw, new Date('2026-12-19T23:00:00')).within, false, '周六 23:00：落周末禁用段（22-08 跨零点）→ 不可用');
  assert.deepEqual(weekendAwareTimeVerdict(switchTimeVerdict, sw, SUN).within, false, '周日 22:30：落周末禁用段 → 不可用');
  assert.deepEqual(weekendAwareTimeVerdict(switchTimeVerdict, sw, new Date('2026-12-16T03:00:00')).within, false, '周三 03:00：落工作日禁用段 → 不可用');
  assert.deepEqual(weekendAwareTimeVerdict(switchTimeVerdict, sw, new Date('2026-12-19T03:00:00')).within, false, '周六 03:00：周末段 22-08 跨零点覆盖 03:00 → 不可用（两套独立，周末段生效）');
  assert.deepEqual(weekendAwareTimeVerdict(switchTimeVerdict, sw, new Date('2026-12-19T12:00:00')).within, true, '周六 12:00：两套段都不覆盖 → 可用');
  // 单套语义：无 weekend 键时周六仍走 disabledWindows（行为与 1.0.10 字节级一致）
  const legacy = { enabled: true, disabledWindows: ['02:00-06:00'] };
  assert.deepEqual(weekendAwareTimeVerdict(switchTimeVerdict, legacy, new Date('2026-12-19T03:00:00')).within, false, '旧数据周六 03:00 仍被单套禁用（零迁移）');
  assert.deepEqual(weekendAwareTimeVerdict(switchTimeVerdict, legacy, new Date('2026-12-19T10:00:00')).within, true, '旧数据周六 10:00 可用（单套段外）');
  // 旧 window 字段兼容读在包装下不丢
  const legacyWin = { enabled: true, window: '22:00-08:00' };
  assert.deepEqual(weekendAwareTimeVerdict(switchTimeVerdict, legacyWin, SAT).within, false, '旧 window 数据周六判定仍走兼容读（包装不丢字段）');
});

test('weekend: switchVerdictOf 全链（周六落周末段 → outside-window；工作日同时刻 → on）', () => {
  const table = switchTableOf({ apiSwitches: [{ provider: 'p', enabled: true, disabledWindows: ['02:00-06:00'], weekend: { enabled: true, disabledWindows: ['00:00-08:00'] } }] });
  assert.deepEqual(switchVerdictOf(table, 'p', new Date('2026-12-19T06:30:00')), { allowed: false, reason: 'outside-window' }, '周六 06:30 落周末禁用段 00-08');
  assert.deepEqual(switchVerdictOf(table, 'p', SAT), { allowed: true, reason: 'on' }, '周六 10:00 周末段外（且工作日段不适用周六）');
  assert.deepEqual(switchVerdictOf(table, 'p', WED), { allowed: true, reason: 'on' }, '周三 10:00 工作日段外（02-06 不含 10:00）');
  const table2 = switchTableOf({ apiSwitches: [{ provider: 'q', enabled: true, disabledWindows: ['02:00-06:00'] }] });
  assert.deepEqual(switchVerdictOf(table2, 'q', SAT), { allowed: true, reason: 'on' }, '周六 10:00：旧数据单套 02-06 不含 10:00 → on（零迁移）');
});

test('weekend: schema 校验与归一（合法/非法/缺省键不落盘）', () => {
  const ok = validateModelPool({ apiSwitches: [{ provider: 'a', enabled: true, disabledWindows: [], weekend: { enabled: true, disabledWindows: ['01:00-02:00'] } }], pools: { logic: [], normal: [], multimodal: [] } });
  assert.equal(ok.ok, true);
  const bad1 = validateModelPool({ apiSwitches: [{ provider: 'a', enabled: true, weekend: { enabled: 'yes' } }], pools: { logic: [], normal: [], multimodal: [] } });
  assert.equal(bad1.ok, false, 'weekend.enabled 非布尔拒收');
  const bad2 = validateModelPool({ apiSwitches: [{ provider: 'a', enabled: true, weekend: { enabled: true, disabledWindows: '02:00-06:00' } }], pools: { logic: [], normal: [], multimodal: [] } });
  assert.equal(bad2.ok, false, 'weekend.disabledWindows 非数组拒收');
  const bad3 = validateModelPool({ apiSwitches: [{ provider: 'a', enabled: true, weekend: [] }], pools: { logic: [], normal: [], multimodal: [] } });
  assert.equal(bad3.ok, false, 'weekend 非对象拒收');
  const n = normalizeModelPool({ apiSwitches: [
    { provider: 'a', enabled: true, disabledWindows: ['02:00-06:00'], weekend: { enabled: true, disabledWindows: ['01:00-02:00', '03:00-04:00'] } },
    { provider: 'b', enabled: true, disabledWindows: ['02:00-06:00'] },
  ], pools: { logic: [], normal: [], multimodal: [] } });
  assert.deepEqual(n.data.apiSwitches[0].weekend, { enabled: true, disabledWindows: ['01:00-02:00', '03:00-04:00'] }, '启用→写键');
  assert.equal(n.data.apiSwitches[1].weekend, undefined, '无 weekend 键 → 归一不落键（旧存储形态不变）');
});

/** 伪时钟：固定 now 供「整数分钟 / null 路径按真实时钟判星期」用例——weekend.mjs 用 new Date()，这里用系统时间无法注入，
 * 故该组用例按「今天星期几」分两组断言（今天周末 / 今天工作日），两组互斥但都验证「整数分钟与 null 路径选套一致」。 */
test('weekend: 整数分钟与 null 路径按真实时钟判星期（回归）——两种 now 形态选套一致', () => {
  const sw = { enabled: true, disabledWindows: ['02:00-06:00'], weekend: { enabled: true, disabledWindows: ['09:00-10:00'] } };
  const today = new Date().getDay();
  const weekendToday = today === 0 || today === 6;
  // 同一分钟，整数形态与 null 形态（null 由原判定取当前分钟，这里用同一分钟对比不可控；改为对比「整数形态」与「Date 形态（今天）」）
  for (const minute of [180, 570, 780]) {
    const viaInt = weekendAwareTimeVerdict(switchTimeVerdict, sw, minute);
    const todayDate = new Date(); todayDate.setHours(Math.floor(minute / 60), minute % 60, 0, 0);
    const viaDate = weekendAwareTimeVerdict(switchTimeVerdict, sw, todayDate);
    assert.equal(viaInt.within, viaDate.within, `minute ${minute}: 整数形态 (${JSON.stringify(viaInt)}) 应与 今天 Date 形态 (${JSON.stringify(viaDate)}) 同套同结论`);
  }
  // 独立验证选套正确性（不依赖时钟）：用显式 Date 固定周六/周三各验一遍（与上方矩阵互补）
  const sat = new Date('2026-12-19T09:30:00'), wed = new Date('2026-12-16T09:30:00');
  assert.equal(weekendAwareTimeVerdict(switchTimeVerdict, sw, sat).within, false, '周六 09:30 落周末套 09-10');
  assert.equal(weekendAwareTimeVerdict(switchTimeVerdict, sw, wed).within, true, '周三 09:30 默认套 02-06 外');
  // 说明性断言：今天若是周末，整数 570 应落周末套；若工作日则不落
  const int570 = weekendAwareTimeVerdict(switchTimeVerdict, sw, 570);
  assert.equal(int570.within, !weekendToday, '整数 570：今天周末→周末套 09-10 命中（false）；今天工作日→默认套不命中（true）');
});

test('weekend: 可用性分套（weekend.availability）与 API 级继承分套（weekend.inherit）', async () => {
  const m = await import('../lib/weekend.mjs');
  const api = await import('../lib/adapter/api-pool.mjs');
  const wed = new Date('2026-12-16T09:30:00');
  const sat = new Date('2026-12-19T09:30:00');
  // availability: 周末生效且已配 → 用周末档；否则默认档
  const sw = { provider: 'p', enabled: true, weekend: { enabled: true, availability: 'blocked' } };
  assert.equal(m.effectiveAvailabilityOf(sw, 3), true, '周三 → 默认档 true');
  assert.equal(m.effectiveAvailabilityOf(sw, 6), 'blocked', '周六 → 周末档 blocked');
  assert.equal(m.effectiveAvailabilityOf({ enabled: false, weekend: { enabled: true } }, 6), false, '周末未配 availability → 默认档 false');
  // 全链 switchVerdictOf: 周五可用、周六 hard-disabled
  const table = api.switchTableOf({ apiSwitches: [sw] });
  assert.deepEqual(api.switchVerdictOf(table, 'p', wed), { allowed: true, reason: 'on' }, '周三走默认档 true → on');
  assert.deepEqual(api.switchVerdictOf(table, 'p', sat), { allowed: false, reason: 'hard-disabled' }, '周六走周末档 blocked → hard-disabled');
  // inherit: API 级周末 inherit 与默认 windowsInherited 分套
  const e = { windowsInherited: false, weekend: { enabled: true, inherit: true } };
  assert.equal(m.effectiveWindowsInheritedOf(e, 3), false, '周三 → 默认档 inherit false');
  assert.equal(m.effectiveWindowsInheritedOf(e, 6), true, '周六 → 周末档 inherit true');
  assert.equal(m.effectiveWindowsInheritedOf({ windowsInherited: false, weekend: { enabled: true } }, 6), false, '周末未配 inherit → 默认档');
  // 全链 apiSwitchVerdictOf: 周末 inherit=true → 跟 provider（PV 判）；默认 inherit=false 用自己的段
  const table2 = api.switchTableOf({ apiSwitches: [{ provider: 'q', enabled: true, disabledWindows: [], apis: [{ model: 'm', inherit: false, enabled: true, disabledWindows: ['09:00-10:00'], weekend: { enabled: true, inherit: true } }] }] });
  assert.deepEqual(api.apiSwitchVerdictOf(table2, { provider: 'q', model: 'm' }, wed), { allowed: false, reason: 'outside-window' }, '周三：默认 inherit=false → 自己 09-10 命中');
  assert.deepEqual(api.apiSwitchVerdictOf(table2, { provider: 'q', model: 'm' }, sat), { allowed: true, reason: 'on' }, '周六：周末 inherit=true → 跟 provider 无段 → on');
  // 未启用周末 → 两套字段都不生效
  const off = { enabled: true, weekend: { enabled: false, availability: 'blocked', inherit: true } };
  assert.equal(m.effectiveAvailabilityOf(off, 6), true, '周末未启用 → 默认档');
});
