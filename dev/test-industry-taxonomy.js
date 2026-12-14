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

console.log('[1] 树的形状：严格对齐 BOSS 官方面板（2026-12）');
{
  // 逐组钉死项数。任何一处「顺手改一下」都会让官方词掉进兜底的「其他」组，
  // 那种错在 UI 上只表现为某个组少几条，很难被发现。
  const SHAPE = [
    ['互联网/AI', 17],
    ['电子/通信/半导体', 7],
    ['服务业', 14],
    ['消费品/批发/零售', 9],
    ['房地产/建筑', 12],
    ['教育培训', 5],
    ['广告/传媒/文化/体育', 5],
    ['制造业', 17],
    ['专业服务', 6],
    ['制药/医疗', 7],
    ['汽车', 8],
    ['交通运输/物流', 10],
    ['能源/化工/环保', 12],
    ['金融', 10],
    ['政府/非营利组织/其他', 4]
  ];
  check(T.GROUPS.length === SHAPE.length, `一级分类 ${T.GROUPS.length} 组（官方 ${SHAPE.length} 组）`);
  check(JSON.stringify(T.groupNames) === JSON.stringify(SHAPE.map((s) => s[0])), '组名与顺序照官方：' + T.groupNames.join(' > '));
  const shapeWrong = SHAPE.filter(([name, n]) => {
    const group = T.GROUPS.find((g) => g.name === name);
    return !group || group.items.length !== n;
  });
  check(shapeWrong.length === 0, '每组叶子数与官方一致', shapeWrong.map((s) => s[0]).join('; '));

  const total = T.GROUPS.reduce((sum, group) => sum + group.items.length, 0);
  check(total === 143, `叶子共 ${total} 个（官方 143，含 1 个跨组重复）`);
  check(T.groupNames.every((name) => name && name.trim() === name), '组名没有首尾空格');
  check(new Set(T.groupNames).size === T.groupNames.length, '组名没有重复');

  // 官方面板自己把「仪器仪表/工业自动化」放在两组，属于已知重复，只认先出现那组。
  // 其它任何重复都是抄错的信号。
  const KNOWN_DUP = new Set(['仪器仪表/工业自动化: 电子/通信/半导体 / 制造业']);
  const seen = new Map();
  const dup = [];
  for (const group of T.GROUPS) {
    for (const item of group.items) {
      if (seen.has(item) && seen.get(item) !== group.name) dup.push(`${item}: ${seen.get(item)} / ${group.name}`);
      seen.set(item, group.name);
    }
  }
  const unexpected = dup.filter((d) => !KNOWN_DUP.has(d));
  check(unexpected.length === 0, '除官方自带那处，没有跨组重复的叶子词', unexpected.slice(0, 4).join('; '));
  check(dup.length === 1, `跨组重复只有官方自带的 1 处（${dup.join('; ') || '无'}）`);
  check(T.GROUPS.every((group) => group.items.length > 0), '没有空组');
  check(!T.groupNames.includes(T.OTHER), '「其他」不是树里的组，由未知词动态产生');
  check(T.groupOf('其他制造业') === '制造业', '「其他制造业」是官方叶子，归制造业，不是兜底组');
  check(T.groupOf('其他生活服务') === '服务业', '「其他生活服务」归服务业');
  check(T.groupOf('其他新能源') === '能源/化工/环保', '「其他新能源」归能源/化工/环保');
  check(T.groupOf('其他金融业') === '金融', '「其他金融业」归金融');
  check(T.groupOf('其他行业') === '政府/非营利组织/其他', '「其他行业」也是官方叶子');

  // 143 个官方词逐个过一遍：只要有一个落到兜底组，就是抄错了词（多/少一个空格、
  // 斜杠换成顿号之类），面板上表现为那个组莫名少一条
  const leaked = [];
  for (const group of T.GROUPS) {
    for (const item of group.items) {
      if (T.groupOf(item) === T.OTHER) leaked.push(item);
    }
  }
  check(leaked.length === 0, '官方 143 个叶子没有一个掉进兜底「其他」', leaked.slice(0, 5).join('; '));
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
    ['食品/饮料/烟酒', '消费品/批发/零售'],
    ['医疗器械', '制药/医疗'],
    ['汽车零部件', '汽车'],
    ['房地产开发经营', '房地产/建筑'],
    ['物流/仓储', '交通运输/物流'],
    ['新能源', '能源/化工/环保'],
    ['培训/辅导机构', '教育培训'],
    ['广播/影视', '广告/传媒/文化/体育'],
    ['人力资源服务', '专业服务'],
    ['政府/公共事业', '政府/非营利组织/其他'],
    ['农/林/牧/渔', '政府/非营利组织/其他'],
    // v1.41 那套自造词必须还能归对组，否则历史数据会整批掉进「其他」
    ['食品/饮料', '消费品/批发/零售'],
    ['房地产开发', '房地产/建筑'],
    ['影视/广播', '广告/传媒/文化/体育'],
    ['人力资源', '专业服务'],
    ['教育培训', '教育培训'],
    ['机械/设备', '制造业']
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
  check(T.groupOf('医疗/护理/卫生') === '制药/医疗', '医疗/护理/卫生 → 医疗服务（制药/医疗）');
  check(T.groupOf('电子技术/半导体/集成电路') === '电子/通信/半导体', '长写法也归到半导体组');
}

console.log('');
if (fails === 0) {
  console.log('全部通过');
  process.exit(0);
}
console.log(fails + ' 项失败');
process.exit(1);
