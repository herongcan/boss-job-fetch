#!/usr/bin/env node
/**
 * dev/test-salary-filter.js — 数据页「薪资筛选」纯逻辑单测（纯 Node）
 *
 * 从 export.js 抠出薪资筛选片段求值，不依赖浏览器。
 * 覆盖：salaryBoundsOf（只填一头、两头填反、非法值）、salaryRangeOf（面议/异常/缺失）、
 * salaryHit（交集口径、边界包含）、快捷档位匹配。
 *
 * 跑法：node dev/test-salary-filter.js
 */

const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'export.js'), 'utf8');
const begin = src.indexOf('// ---- 薪资筛选（纯逻辑');
const end = src.indexOf('// ---- 薪资筛选纯逻辑结束 ----');
if (begin < 0 || end < 0) {
  console.error('在 export.js 里找不到薪资筛选纯逻辑片段');
  process.exit(1);
}
const api = new Function(
  src.slice(begin, end) +
  '\nreturn { SALARY_PRESETS, salaryReadNumber, salaryBoundsOf, salaryRangeOf, salaryHit, salaryPresetKey };'
)();

let fails = 0;
let count = 0;
const eq = (label, got, want) => {
  count++;
  if (JSON.stringify(got) === JSON.stringify(want)) console.log('  PASS ' + label + ' → ' + JSON.stringify(got));
  else {
    fails++;
    console.log('  FAIL ' + label + ' → got ' + JSON.stringify(got) + ' want ' + JSON.stringify(want));
  }
};

console.log('== 1. salaryBoundsOf ==');
eq('两头都空 → null', api.salaryBoundsOf('', ''), null);
eq('null/undefined → null', api.salaryBoundsOf(null, undefined), null);
eq('只填最低', api.salaryBoundsOf('20', ''), { from: 20, to: null });
eq('只填最高', api.salaryBoundsOf('', '30'), { from: null, to: 30 });
eq('两头都填', api.salaryBoundsOf('20', '30'), { from: 20, to: 30 });
eq('填反自动摆正', api.salaryBoundsOf('30', '20'), { from: 20, to: 30 });
eq('小数可以', api.salaryBoundsOf('12.5', '18.5'), { from: 12.5, to: 18.5 });
eq('0 是有效值（只填最高 0）', api.salaryBoundsOf('', '0'), { from: null, to: 0 });
eq('负数视为未填', api.salaryBoundsOf('-5', ''), null);
eq('非数字视为未填', api.salaryBoundsOf('abc', ''), null);
eq('一头非法一头有效', api.salaryBoundsOf('abc', '25'), { from: null, to: 25 });
eq('数字类型也接受', api.salaryBoundsOf(20, 30), { from: 20, to: 30 });

console.log('\n== 2. salaryRangeOf ==');
eq('正常薪资', api.salaryRangeOf({ salaryMin: 20, salaryMax: 30 }), { min: 20, max: 30 });
eq('面议（无结构化字段）→ null', api.salaryRangeOf({ salaryStatus: 'negotiable' }), null);
eq('异常薪资 → null', api.salaryRangeOf({ salaryStatus: 'invalid' }), null);
eq('空薪资 → null', api.salaryRangeOf({ salary: '' }), null);
eq('上限小于下限也摆正', api.salaryRangeOf({ salaryMin: 30, salaryMax: 20 }), { min: 20, max: 30 });
eq('字符串数字不算（按结构化字段）', api.salaryRangeOf({ salaryMin: '20', salaryMax: '30' }), null);
eq('null → null', api.salaryRangeOf(null), null);

console.log('\n== 3. salaryHit 交集口径 ==');
const j2030 = { salaryMin: 20, salaryMax: 30 };
eq('无筛选 → 全放行（含面议）', api.salaryHit({ salaryStatus: 'negotiable' }, null), true);
eq('15-25K 命中 20-30K', api.salaryHit({ salaryMin: 15, salaryMax: 25 }, api.salaryBoundsOf('20', '30')), true);
eq('10-15K 不命中 20-30K', api.salaryHit({ salaryMin: 10, salaryMax: 15 }, api.salaryBoundsOf('20', '30')), false);
eq('35-40K 不命中 20-30K', api.salaryHit({ salaryMin: 35, salaryMax: 40 }, api.salaryBoundsOf('20', '30')), false);
eq('只贴下边界 15-20K 不算命中 20-30K', api.salaryHit({ salaryMin: 15, salaryMax: 20 }, api.salaryBoundsOf('20', '30')), false);
eq('只贴上边界 30-40K 不算命中 20-30K', api.salaryHit({ salaryMin: 30, salaryMax: 40 }, api.salaryBoundsOf('20', '30')), false);
eq('10-15K 不算「10K以下」', api.salaryHit({ salaryMin: 10, salaryMax: 15 }, api.salaryBoundsOf('', '10')), false);
eq('10-20K 不算「20K以上」', api.salaryHit({ salaryMin: 10, salaryMax: 20 }, api.salaryBoundsOf('20', '')), false);
eq('20K以上：25-35K 命中', api.salaryHit({ salaryMin: 25, salaryMax: 35 }, api.salaryBoundsOf('20', '')), true);
eq('20K以上：15-25K 命中（上限高过 20K）', api.salaryHit({ salaryMin: 15, salaryMax: 25 }, api.salaryBoundsOf('20', '')), true);
eq('20K以上：10-18K 不命中', api.salaryHit({ salaryMin: 10, salaryMax: 18 }, api.salaryBoundsOf('20', '')), false);
eq('10K以下：8-12K 命中', api.salaryHit({ salaryMin: 8, salaryMax: 12 }, api.salaryBoundsOf('', '10')), true);
eq('10K以下：15-20K 不命中', api.salaryHit({ salaryMin: 15, salaryMax: 20 }, api.salaryBoundsOf('', '10')), false);
eq('面议在有筛选时不命中', api.salaryHit({ salaryStatus: 'negotiable' }, api.salaryBoundsOf('20', '30')), false);
eq('异常薪资在有筛选时不命中', api.salaryHit({ salaryStatus: 'invalid' }, api.salaryBoundsOf('20', '30')), false);
eq('缺字段在有筛选时不命中', api.salaryHit({}, api.salaryBoundsOf('20', '30')), false);

console.log('\n== 4. 快捷档位 ==');
eq('预设常量 5 档', Object.keys(api.SALARY_PRESETS).length, 5);
eq('匹配 lt10', api.salaryPresetKey(api.salaryBoundsOf('', '10')), 'lt10');
eq('匹配 20-30', api.salaryPresetKey(api.salaryBoundsOf('20', '30')), '20-30');
eq('填反后仍匹配 20-30', api.salaryPresetKey(api.salaryBoundsOf('30', '20')), '20-30');
eq('匹配 gt50', api.salaryPresetKey(api.salaryBoundsOf('50', '')), 'gt50');
eq('自定义 22-28 不匹配任何档位', api.salaryPresetKey(api.salaryBoundsOf('22', '28')), '');
eq('无筛选不匹配', api.salaryPresetKey(api.salaryBoundsOf('', '')), '');

console.log(`\n${count} 项，${fails ? 'FAILED ' + fails : 'ALL PASS'}`);
process.exit(fails ? 1 : 0);
