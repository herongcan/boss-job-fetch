#!/usr/bin/env node
/**
 * dev/test-area-of.js — 地区解析 areaOf() 单测（纯 Node）
 *
 * 从 export.js 里抠出地区解析片段求值，不依赖浏览器。
 * 重点覆盖：列表接口只给城市名（如「成都」）时要回退成城市，不能返回空串
 * 把整批岗位从地区筛选里漏掉；以及脏字段（纯数字）、别名、只有区县等形态。
 *
 * 跑法：node dev/test-area-of.js
 */

const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'export.js'), 'utf8');
const begin = src.indexOf('const AREA_SEP');
const end = src.indexOf('// 行业直接取列表接口', begin);
if (begin < 0 || end < 0) {
  console.error('在 export.js 里找不到地区解析片段');
  process.exit(1);
}
const areaOf = new Function(src.slice(begin, end) + '\nreturn areaOf;')();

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

console.log('== 城市 + 区县 ==');
eq('深圳·南山区', areaOf('深圳·南山区'), '南山区');
eq('深圳·宝安区', areaOf('深圳·宝安区'), '宝安区');
eq('上海·浦东新区', areaOf('上海·浦东新区'), '浦东新区');
eq('杭州·余杭区', areaOf('杭州·余杭区'), '余杭区');
eq('广州·天河区', areaOf('广州·天河区'), '天河区');
eq('北京·朝阳区·三里屯', areaOf('北京·朝阳区·三里屯'), '朝阳区');
eq('空格分隔 深圳 南山区', areaOf('深圳 南山区'), '南山区');
eq('未知城市 绵阳·涪城区', areaOf('绵阳·涪城区'), '涪城区');
eq('区县别名 深圳·宝安', areaOf('深圳·宝安'), '宝安区');

console.log('\n== 只有城市（本次修复重点） ==');
eq('成都', areaOf('成都'), '成都');
eq('深圳', areaOf('深圳'), '深圳');
eq('上海', areaOf('上海'), '上海');
eq('成都·822（脏数字跳过，回退城市）', areaOf('成都·822'), '成都');
eq('远程', areaOf('远程'), '远程');
eq('全国', areaOf('全国'), '全国');

console.log('\n== 只有区县 / 别名 ==');
eq('南山区', areaOf('南山区'), '南山区');
eq('浦东（别名）', areaOf('浦东'), '浦东新区');

console.log('\n== 脏值 / 空值 ==');
eq('空串', areaOf(''), '');
eq('null', areaOf(null), '');
eq('纯数字 822', areaOf('822'), '');
eq('数字开头 822·成都', areaOf('822·成都'), '成都');

console.log('\n' + (fails === 0 ? `ALL PASS (${count})` : `FAILED ${fails}/${count}`));
if (fails) process.exit(1);
