#!/usr/bin/env node
/**
 * dev/test-time-filter.js — 数据页「时间查询」纯逻辑单测（纯 Node）
 *
 * 从 export.js 抠出时间筛选片段求值，不依赖浏览器。
 * 覆盖：时间字段取值（crawlTime / aliveAt / closedAt、数字与字符串）、
 * 自然日边界（今天 / 近3天 / 近7天 / 近30天）、自定义起止与填反自动摆正、
 * 缺字段不命中、非法日期与空范围。
 *
 * 跑法：node dev/test-time-filter.js
 */

const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'export.js'), 'utf8');
const begin = src.indexOf('// ---- 时间筛选（纯逻辑');
const end = src.indexOf('// ---- 时间筛选纯逻辑结束 ----');
if (begin < 0 || end < 0) {
  console.error('在 export.js 里找不到时间筛选纯逻辑片段');
  process.exit(1);
}
const api = new Function(
  src.slice(begin, end) +
  '\nreturn { timeToMs, timeValueOf, localDayStart, parseLocalDay, timeBoundsOf, timeHit, TIME_FIELDS, TIME_RANGE_DAYS };'
)();

let fails = 0;
let count = 0;
const eq = (label, got, want) => {
  count++;
  if (got === want) console.log('  PASS ' + label + ' → ' + JSON.stringify(got));
  else {
    fails++;
    console.log('  FAIL ' + label + ' → got ' + JSON.stringify(got) + ' want ' + JSON.stringify(want));
  }
};

const now = new Date(2026, 11, 22, 10, 30, 0).getTime();
const day = (m, d, h = 0, mi = 0, s = 0, ms = 0) => new Date(2026, m - 1, d, h, mi, s, ms).getTime();

console.log('== 1. timeToMs ==');
eq('毫秒数字', api.timeToMs(now), now);
eq('数字字符串', api.timeToMs(String(now)), now);
eq('ISO 字符串', api.timeToMs('2026-12-22T02:30:00.000Z'), Date.parse('2026-12-22T02:30:00.000Z'));
eq('空串 → NaN', Number.isNaN(api.timeToMs('')), true);
eq('null → NaN', Number.isNaN(api.timeToMs(null)), true);
eq('非法文本 → NaN', Number.isNaN(api.timeToMs('昨天')), true);

console.log('\n== 2. timeValueOf 三个字段 ==');
const job = {
  crawlTime: new Date(day(12, 21, 9)).toISOString(),
  aliveAt: day(12, 20, 18),
  closedAt: day(12, 22, 8)
};
eq('crawlTime 取到', api.timeValueOf(job, 'crawlTime'), Date.parse(job.crawlTime));
eq('aliveAt 取到', api.timeValueOf(job, 'aliveAt'), job.aliveAt);
eq('closedAt 取到', api.timeValueOf(job, 'closedAt'), job.closedAt);
eq('缺失字段 → NaN', Number.isNaN(api.timeValueOf({ crawlTime: job.crawlTime }, 'aliveAt')), true);
eq('未知字段 → NaN', Number.isNaN(api.timeValueOf(job, 'updateTime')), true);
eq('空对象 → NaN', Number.isNaN(api.timeValueOf(null, 'crawlTime')), true);

console.log('\n== 3. parseLocalDay ==');
eq('2026-12-22', api.parseLocalDay('2026-12-22'), day(12, 22));
eq('非法 2026-02-31 → NaN', Number.isNaN(api.parseLocalDay('2026-02-31')), true);
eq('格式不对 → NaN', Number.isNaN(api.parseLocalDay('2026/12/22')), true);
eq('空 → NaN', Number.isNaN(api.parseLocalDay('')), true);

console.log('\n== 4. 预设档位按自然日（含今天） ==');
const today = api.timeBoundsOf('today', '', '', now);
eq('今天 from = 当天 00:00', today.from, day(12, 22));
eq('今天 to = 当天 23:59:59.999', today.to, day(12, 22, 23, 59, 59, 999));
const d3 = api.timeBoundsOf('3d', '', '', now);
eq('近3天 from = 12-20 00:00', d3.from, day(12, 20));
eq('近3天 to = 12-22 23:59:59.999', d3.to, day(12, 22, 23, 59, 59, 999));
eq('近7天 from = 12-16 00:00', api.timeBoundsOf('7d', '', '', now).from, day(12, 16));
eq('近30天 from = 11-23 00:00', api.timeBoundsOf('30d', '', '', now).from, day(11, 23));

console.log('\n== 5. 自定义起止 ==');
const both = api.timeBoundsOf('custom', '2026-12-01', '2026-12-10', now);
eq('自定义 from = 12-01 00:00', both.from, day(12, 1));
eq('自定义 to = 12-10 23:59:59.999', both.to, day(12, 10, 23, 59, 59, 999));
const onlyFrom = api.timeBoundsOf('custom', '2026-12-01', '', now);
eq('只填起：from 生效', onlyFrom.from, day(12, 1));
eq('只填起：to = Infinity', onlyFrom.to, Infinity);
const onlyTo = api.timeBoundsOf('custom', '', '2026-12-10', now);
eq('只填止：from = -Infinity', onlyTo.from, -Infinity);
eq('只填止：to 生效', onlyTo.to, day(12, 10, 23, 59, 59, 999));
const reversed = api.timeBoundsOf('custom', '2026-12-10', '2026-12-01', now);
eq('起止填反自动摆正：from', reversed.from, day(12, 1));
eq('起止填反自动摆正：to', reversed.to, day(12, 10, 23, 59, 59, 999));
eq('自定义都不填 → null', api.timeBoundsOf('custom', '', '', now), null);
eq('空范围 → null', api.timeBoundsOf('', '', '', now), null);
eq('未知档位 → null', api.timeBoundsOf('1y', '', '', now), null);

console.log('\n== 6. timeHit ==');
const b7 = api.timeBoundsOf('7d', '', '', now);
eq('不过滤（bounds=null）恒命中', api.timeHit({ crawlTime: 'x' }, 'crawlTime', null), true);
eq('首次发现在 7 天内 → 命中', api.timeHit({ crawlTime: new Date(day(12, 18, 12)).toISOString() }, 'crawlTime', b7), true);
eq('首次发现在 7 天外 → 不命中', api.timeHit({ crawlTime: new Date(day(12, 10, 12)).toISOString() }, 'crawlTime', b7), false);
eq('没有该字段 → 不命中', api.timeHit({ id: 'x' }, 'aliveAt', b7), false);
eq('aliveAt 今天 → 命中今天', api.timeHit({ aliveAt: day(12, 22, 0, 0, 0, 1) }, 'aliveAt', api.timeBoundsOf('today', '', '', now)), true);
eq('closedAt 昨天 → 不命中今天', api.timeHit({ closedAt: day(12, 21, 23, 59, 59, 999) }, 'closedAt', api.timeBoundsOf('today', '', '', now)), false);
eq('closedAt 昨天 → 命中近3天', api.timeHit({ closedAt: day(12, 21, 23, 59, 59, 999) }, 'closedAt', api.timeBoundsOf('3d', '', '', now)), true);
eq('自定义单边界：只填起', api.timeHit({ aliveAt: day(12, 5) }, 'aliveAt', onlyFrom), true);
eq('自定义单边界：更早的记录不命中', api.timeHit({ aliveAt: day(11, 30, 23, 59) }, 'aliveAt', onlyFrom), false);

console.log(`\n共 ${count} 项，${fails} 项失败`);
process.exit(fails ? 1 : 0);
