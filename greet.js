/**
 * greet.js — 打招呼话术生成
 *
 * 边界先说清楚：**这个模块只生成文字，不发消息**。
 * 真正的发送动作留给用户按回车——脚本化的"主动联系"是 BOSS 风控里权重最高的行为，
 * 2026-12-11 那次 24 小时封禁就是这类风险区。
 *
 * 话术设计上的两个考虑：
 *   1. 千篇一律的模板本身就是机器人特征。所以留了模板自定义入口，
 *      变量只是骨架，用词由用户自己定。
 *   2. 变量缺失时不能让句子断掉。"{intro}" 和 "{skillLine}" 是整段变量，
 *      空值就是空串，不会留下"技术栈以  为主"这种残句。
 */

(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Greet = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // 300 字足够说清来意，再长对方也不会看；BOSS 输入框也有上限
  const MAX_LEN = 300;

  const DEFAULT_TEMPLATE =
    '您好，看到贵司在招「{title}」，{intro}{skillLine}和岗位要求比较对口，方便聊聊吗？';

  const VARS = [
    ['{title}', '岗位名称'],
    ['{company}', '公司名'],
    ['{myTitle}', '你的目标岗位'],
    ['{years}', '工作年限'],
    ['{skills}', '技能标签（最多 3 个）'],
    ['{intro}', '「我有 N 年 X 经验，」整句'],
    ['{skillLine}', '「技术栈以 … 为主，」整句']
  ];

  function buildMessage(job, profile, template) {
    const j = job || {};
    const p = profile || {};

    const myTitle = (Array.isArray(p.titles) && p.titles[0]) || '开发';
    const years = Number(p.years) || 0;
    // 岗位自己的技能标签比画像里的更贴合这条 JD，优先用
    const pool = Array.isArray(j.skills) && j.skills.length ? j.skills : (Array.isArray(p.coreSkills) ? p.coreSkills : []);
    const skills = pool.slice(0, 3).join('、');

    const vars = {
      title: String(j.title || '该岗位').trim(),
      company: String(j.company || '').trim(),
      myTitle: myTitle,
      years: years ? String(years) : '',
      skills: skills,
      intro: years ? `我有 ${years} 年${myTitle}经验，` : '',
      skillLine: skills ? `技术栈以 ${skills} 为主，` : ''
    };

    let text = String(template || DEFAULT_TEMPLATE).trim() || DEFAULT_TEMPLATE;
    // 只替换认得的变量，不认识的保留原样——用户写错占位符时能一眼看出来
    text = text.replace(/\{(\w+)\}/g, (token, key) => (key in vars ? vars[key] : token));
    // 变量为空会留下连续空白，收一下；不动换行结构
    text = text.replace(/[ \t]{2,}/g, ' ').trim();

    if (text.length > MAX_LEN) {
      text = text.slice(0, MAX_LEN - 1).replace(/[，、\s]+$/, '') + '…';
    }
    return text;
  }

  return {
    MAX_LEN: MAX_LEN,
    DEFAULT_TEMPLATE: DEFAULT_TEMPLATE,
    VARS: VARS,
    buildMessage: buildMessage
  };
});
