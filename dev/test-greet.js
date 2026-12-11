#!/usr/bin/env node
/**
 * dev/test-greet.js — 打招呼话术单测（纯 Node）
 *
 * 重点不是"文案好不好"，而是**变量缺值时不能出残句**：
 * 没填年限却渲染出「我 年经验」这种，发出去比不发更糟。
 *
 * 跑法：node dev/test-greet.js
 */

const path = require('path');
const G = require(path.join(__dirname, '..', 'greet.js'));

let fails = 0;
const check = (cond, label) => {
  if (cond) console.log('  PASS ' + label);
  else {
    fails++;
    console.log('  FAIL ' + label);
  }
};

const PROFILE = {
  titles: ['Java 后端'],
  years: 8,
  coreSkills: ['Java', 'Spring Boot']
};

const JOB = {
  title: 'Java 后端开发工程师',
  company: '某科技',
  skills: ['Spring Boot', 'MySQL', 'Redis', 'Kafka']
};

console.log('\n[1] 默认模板 + 完整画像');
{
  const text = G.buildMessage(JOB, PROFILE, '');
  console.log('  ·    ' + text);
  check(text.indexOf('Java 后端开发工程师') >= 0, '带岗位名');
  check(text.indexOf('8 年Java 后端经验') >= 0, '带年限与方向');
  check(text.indexOf('Spring Boot、MySQL、Redis') >= 0, '技能最多取 3 个');
  check(text.indexOf('Kafka') < 0, '第 4 个技能被截掉');
  check(text.indexOf('{') < 0 && text.indexOf('}') < 0, '没有残留占位符');
}

console.log('\n[2] 没填年限：不能出现「我 年经验」');
{
  const text = G.buildMessage(JOB, { titles: ['Java 后端'] }, '');
  console.log('  ·    ' + text);
  check(text.indexOf('经验') < 0, '整段年限句被拿掉');
  check(!/\s{2,}/.test(text), '没有连续空格');
  check(text.indexOf('技术栈以 Spring Boot') >= 0, '技能句照常出现');
}

console.log('\n[3] 岗位和画像都没技能：不能出现「技术栈以  为主」');
{
  const text = G.buildMessage({ title: '产品经理' }, { titles: ['产品经理'], years: 5 }, '');
  console.log('  ·    ' + text);
  check(text.indexOf('技术栈') < 0, '空技能整句被拿掉');
  check(text.indexOf('「产品经理」') >= 0, '岗位名照常');
  check(!/以\s+为主/.test(text), '没有空技能残句');
}

console.log('\n[4] 岗位技能优先于画像技能');
{
  const text = G.buildMessage(JOB, PROFILE, '');
  check(text.indexOf('Spring Boot') >= 0 && text.indexOf('Java、') < 0, '用岗位标签而不是画像标签');
  const fallback = G.buildMessage({ title: 'X' }, PROFILE, '');
  check(fallback.indexOf('Java、Spring Boot') >= 0, '岗位没标签时退回画像技能');
}

console.log('\n[5] 自定义模板');
{
  const text = G.buildMessage(JOB, PROFILE, '你好，我想应聘{company}的{title}。');
  check(text === '你好，我想应聘某科技的Java 后端开发工程师。', '变量替换正确：' + text);
}

console.log('\n[6] 未知变量保留原样（写错占位符要能看出来）');
{
  const text = G.buildMessage(JOB, PROFILE, '你好 {nickname}，看到{title}');
  check(text.indexOf('{nickname}') >= 0, '未知变量没被吃掉');
  check(text.indexOf('Java 后端开发工程师') >= 0, '已知变量正常替换');
}

console.log('\n[7] 超长截断');
{
  const long = '这是一段很长的开场白，'.repeat(40);
  const text = G.buildMessage(JOB, PROFILE, long);
  check(text.length <= G.MAX_LEN, '长度不超过 ' + G.MAX_LEN + '（实际 ' + text.length + '）');
  check(/…$/.test(text), '截断处有省略号');
  check(!/[，、]\s*…$/.test(text), '省略号前没有孤零零的标点');
}

console.log('\n[8] 空输入不崩');
{
  const a = G.buildMessage(null, null, '');
  check(typeof a === 'string' && a.length > 0, '全空也能产出一句话：' + a);
  const b = G.buildMessage({ title: '' }, { titles: [] }, '');
  check(b.indexOf('该岗位') >= 0, '空标题兜底为「该岗位」');
  const c = G.buildMessage(JOB, PROFILE, '   ');
  check(c.indexOf('Java 后端开发工程师') >= 0, '纯空白模板回退默认');
}

console.log('\n[9] 模板变量清单与实际支持一致');
{
  const declared = G.VARS.map(([token]) => token);
  const text = G.buildMessage(JOB, PROFILE, declared.join('|'));
  const leaked = declared.filter((token) => text.indexOf(token) >= 0);
  check(leaked.length === 0, '清单里每个变量都能被替换（残留：' + (leaked.join(',') || '无') + '）');
}

console.log('');
if (fails === 0) {
  console.log('全部通过');
  process.exit(0);
}
console.log(fails + ' 项失败');
process.exit(1);
