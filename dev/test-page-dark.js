#!/usr/bin/env node
/**
 * dev/test-page-dark.js — BOSS 页面反色的单测（纯 Node，不碰 chrome、不写盘）
 *
 * 反色本身没法在 Node 里"看"效果，但有三件事必须钉住，都是错了会静默出问题的：
 *   1. 父级反色与子级还原的滤镜顺序必须是相反的两组，否则色相会歪；
 *   2. apply 要幂等（重复调用不能叠出两个 style），关掉要摘干净；
 *   3. 开关值的判定只认 true，storage 里脏数据不能把页面搞黑。
 *
 * 真浏览器里 CSS 到底生效没有，交给 dev/e2e-page-dark.js。
 *
 * 跑法：node dev/test-page-dark.js
 */

const path = require('path');
const D = require(path.join(__dirname, '..', 'page-dark.js'));

let fails = 0;
const check = (cond, label) => {
  if (cond) console.log('  PASS ' + label);
  else {
    fails++;
    console.log('  FAIL ' + label);
  }
};

/** 极简假 document：只实现 apply 用到的那几个口子 */
function makeDoc() {
  const kids = [];
  const classes = new Set();
  const root = {
    classList: {
      contains: (name) => classes.has(name),
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name)
    }
  };
  root.appendChild = (el) => {
    kids.push(el);
    el.parentNode = { removeChild: (x) => { const i = kids.indexOf(x); if (i >= 0) kids.splice(i, 1); } };
  };
  const doc = {
    documentElement: root,
    head: null,
    createElement: (tag) => ({ tagName: tag, id: '', textContent: '' }),
    getElementById: (id) => kids.find((el) => el.id === id) || null
  };
  doc._kids = kids;
  doc._classes = classes;
  return doc;
}

console.log('\n[1] CSS 内容：父反色 + 子还原，顺序必须相反');
{
  check(D.CSS.indexOf('filter:invert(1) hue-rotate(180deg)') >= 0, '父级是 invert → hue-rotate');
  check(D.CSS.indexOf('hue-rotate(180deg) invert(1)') >= 0, '子级是 hue-rotate → invert（逆变换）');
  check(D.CSS.indexOf('img') >= 0 && D.CSS.indexOf('video') >= 0 && D.CSS.indexOf('canvas') >= 0, '图片/视频/画布都还原');
  check(D.CSS.indexOf('iframe') >= 0, 'iframe 也还原（否则内嵌内容反两次）');
  check(D.CSS.indexOf('qrcode') >= 0, '二维码容器单独还原（反色后扫不出来）');
  check(D.CSS.indexOf('@media print') >= 0, '打印时去掉反色，别打出一张黑纸');
  check(D.CSS.indexOf('.' + D.CLASS) >= 0, '所有规则都挂在页面类名下，不会误伤别的站');
}

console.log('\n[2] apply 幂等与清理');
{
  const doc = makeDoc();
  check(D.apply(doc, true) === true, '开启返回 true');
  check(doc._classes.has(D.CLASS), 'html 上有页面类名');
  check(doc._kids.length === 1, 'style 插了一条');
  check(doc._kids[0].id === D.STYLE_ID, 'style 的 id 可被后续找到');
  check(doc._kids[0].textContent === D.CSS, '插进去的就是那份 CSS');

  D.apply(doc, true);
  check(doc._kids.length === 1, '重复开启不会叠出第二个 style');

  D.apply(doc, false);
  check(!doc._classes.has(D.CLASS), '关闭后类名摘掉');
  check(doc._kids.length === 0, '关闭后 style 也摘掉');
  check(doc.getElementById(D.STYLE_ID) === null, '再找 style 找不到了');

  D.apply(doc, false);
  check(doc._kids.length === 0, '重复关闭不报错、不产生副作用');
}

console.log('\n[3] head 还没解析出来时挂 html（document_start 的真实情况）');
{
  const doc = makeDoc();
  check(doc.head === null, '这份假 doc 没有 head');
  D.apply(doc, true);
  check(doc._kids.length === 1, 'style 挂到 documentElement 上也算成功');
}

console.log('\n[4] 开关值判定：只认 true');
{
  check(D.enabled(true) === true, 'true 开');
  check(D.enabled(false) === false, 'false 关');
  check(D.enabled(undefined) === false, 'undefined 关');
  check(D.enabled(1) === false, '数字 1 不算开（防止脏数据）');
  check(D.enabled('true') === false, '字符串 "true" 不算开');
  check(D.enabled({}) === false, '对象不算开');
}

console.log('\n[5] 没有 document 时不炸');
{
  check(D.apply(null, true) === false, 'apply(null) 返回 false 而不是抛错');
  check(D.apply({}, true) === false, '空对象也安全');
}

console.log('');
if (fails === 0) {
  console.log('全部通过');
  process.exit(0);
}
console.log(fails + ' 项失败');
process.exit(1);
