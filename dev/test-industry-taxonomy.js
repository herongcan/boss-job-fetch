#!/usr/bin/env node
/**
 * dev/test-industry-taxonomy.js — 行业树映射的单测（纯 Node，不碰 DOM）
 *
 * 这份表是「一句话决定的」配置，错了不会报错，只会让面板把岗位分到错的组，
 * 或者让某条数据悄悄消失。所以钉四件事：
 *   1. 同一个叶子词只能出现在一组里（重复时以先写的为准，改行会换组，必须报出来）；
 *   2. 名单外的词必须落到「其他」，不能返回空——空会被当成「未标注」，
 *      于是一条有行业的岗位被算进「数据缺字段」；
 *   3. 空值/非字符串返回空组（未标注有自己的入口，不走「其他」）；
 *   4. 全角括号、连续空格要归一：`生活服务（O2O）` 和 `生活服务(O2O)` 是同一个词。
 *
 * 跑法：node dev/test-industry-taxonomy.js
 */

const path = require('path');
const T = require(path.join(__dirname, '..', 'industry-taxonomy.js'));

let fails = 0;
const check = (cond, label, detail) => {
  if (cond) console.log('  PASS ' + label);
  else {
    fails++;
    console.log('  FAIL ' + label + (detail ? '  → ' + detail : ''));
  }
};

console.log('[1] 树的形状');
{
  check(T.GROUPS.length >= 10, `一级分类 ${T.GROUPS.length} 组`);
  check(T.groupNames.every((name) => name && name.trim() === name), '组名没有首尾空格');
  check(new Set(T.groupNames).size === T.groupNames.length, '组名没有重复');

  const seen = new Map();
  const dup = [];
  for (const group of T.GROUPS) {
    for (const item of group.items) {
      if (seen.has(item) && seen.get(item) !== group.name) dup.push(`${item}: ${seen.get(item)} / ${group.name}`);
      seen.set(item, group.name);
    }
  }
  check(dup.length === 0, '没有跨组重复的叶子词', dup.slice(0, 4).join('; '));
  check(T.GROUPS.every((group) => group.items.length > 0), '没有空组');
  check(!T.groupNames.includes(T.OTHER), '「其他」不是树里的组，由未知词动态产生');
}

console.log('\n[2] 已知词的归组');
{
  const cases = [
    ['互联网', '互联网/AI'],
    ['电子商务', '互联网/AI'],
    ['计算机软件', '互联网/AI'],
    ['游戏', '互联网/AI'],
    ['人工智能', '互联网/AI'],
    ['在线教育', '互联网/AI'],
    ['半导体/芯片', '电子/通信/半导体'],
    ['通信/网络设备', '电子/通信/半导体'],
    ['银行', '金融'],
    ['食品/饮料', '消费品/零售'],
    ['医疗器械', '医疗/医药'],
    ['汽车零部件', '汽车/制造'],
    ['房地产开发', '房产/建筑'],
    ['物流/仓储', '物流/交通'],
    ['新能源', '能源/化工/环保'],
    ['教育培训', '教育/科研'],
    ['影视/广播', '传媒/文化/娱乐'],
    ['人力资源', '专业服务'],
    ['政府/公共事业', '政府/非营利'],
    ['农/林/牧/渔', '农林牧渔']
  ];
  const wrong = cases.filter(([leaf, want]) => T.groupOf(leaf) !== want);
  check(wrong.length === 0, `${cases.length} 个常见词都落到预期组`, wrong.map((c) => c[0]).join('; '));
  check(cases.every(([leaf]) => T.orderOf(leaf) < 9999), '这些词都有组内排序位次');
}

console.log('\n[3] 名单外的词不丢');
{
  check(T.groupOf('文化传媒') === T.OTHER, '「文化传媒」落到「其他」');
  check(T.groupOf('某个大厂自填的行业') === T.OTHER, '自填词落到「其他」');
  check(T.groupOf('文化传媒') !== '', '「其他」不等于空（空是未标注，会被算成缺字段）');
  check(T.orderOf('文化传媒') === 9999, '名单外的词排在组尾，由条数决定实际位置');
}

console.log('\n[4] 空值与非字符串');
{
  check(T.groupOf('') === '', '空串返回空组');
  check(T.groupOf('   ') === '', '全空格返回空组');
  check(T.groupOf(null) === '', 'null 返回空组');
  check(T.groupOf(undefined) === '', 'undefined 返回空组');
  check(T.groupOf(123) === '', '数字返回空组（schema 不对时不当字符串硬转）');
  check(T.normalize('  互联网  ') === '互联网', 'normalize 去首尾空格');
  check(T.normalize('计算\t机\n软件') === '计算 机 软件', 'normalize 把换行/制表符压成一个空格');
}

console.log('\n[5] 归一：括号与空格');
{
  check(T.groupOf('生活服务（O2O）') === T.groupOf('生活服务(O2O)'), '全角括号与半角括号同组');
  check(T.keyOf('生活服务（O2O）') === T.keyOf('生活服务(O2O)'), 'keyOf 把两种括号归一成同一个键');
  check(T.keyOf('  生活服务（O2O） ') === '生活服务(O2O)', 'keyOf 同时去空格与转括号');
  check(T.groupOf('互联网 ') === T.groupOf('互联网'), '带尾空格不影响归组');
  check(T.groupOf('半导体 / 芯片') !== T.OTHER, '斜杠两侧有空格也能命中别名/原词');
}

console.log('\n[6] 别名只指向存在的词');
{
  const broken = Object.keys(T.ALIAS).filter((alias) => T.groupOf(alias) === T.OTHER);
  check(broken.length === 0, '别名都能落到某个真实组', broken.slice(0, 5).join('; '));
  check(T.groupOf('IT服务') === '互联网/AI', 'IT服务 → 计算机服务（互联网/AI）');
  check(T.groupOf('医疗/护理/卫生') === '医疗/医药', '医疗/护理/卫生 → 医疗服务');
  check(T.groupOf('电子技术/半导体/集成电路') === '电子/通信/半导体', '长写法也归到半导体组');
}

console.log('');
if (fails === 0) {
  console.log('全部通过');
  process.exit(0);
}
console.log(fails + ' 项失败');
process.exit(1);
