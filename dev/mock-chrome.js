// 仅用于本地验证 options 页：模拟 chrome.storage.local，并自动跑一遍关键路径
// 不参与打包，验证完即删
const store = {
  profile: {
    titles: ['Java 后端'],
    city: '深圳',
    districts: ['南山区'],
    salaryMin: 25,
    salaryMax: 40,
    years: 8,
    education: '本科',
    coreSkills: ['Java', 'Redis'],
    excludes: ['外包'],
    updatedAt: Date.now()
  },
  profileVersion: 3
};

function pick(keys) {
  const out = {};
  const list = Array.isArray(keys) ? keys : (keys ? Object.keys(keys) : Object.keys(store));
  for (const key of list) {
    if (key in store) out[key] = JSON.parse(JSON.stringify(store[key]));
  }
  return out;
}

window.chrome = {
  runtime: {
    openOptionsPage() {},
    lastError: null
  },
  storage: {
    local: {
      get: (keys) => Promise.resolve(pick(keys)),
      set: (obj) => {
        Object.assign(store, JSON.parse(JSON.stringify(obj)));
        return Promise.resolve();
      }
    }
  }
};

const results = [];
function check(name, ok, detail) {
  results.push((ok ? 'PASS' : 'FAIL') + ' ' + name + (detail ? ' [' + detail + ']' : ''));
}

function typeInto(input, text) {
  input.value = text;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function pressEnter(input) {
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
}

async function runTests() {
  const $ = (id) => document.getElementById(id);
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  await wait(200);

  check('技能标签渲染', $('skillTags').querySelectorAll('.chip').length === 2,
    String($('skillTags').querySelectorAll('.chip').length));
  check('排除词渲染', $('excludeTags').querySelectorAll('.chip').length === 1);
  check('已填计数 6/6', $('filled').textContent === '6', $('filled').textContent);
  check('版本号显示 v3', $('versionNote').textContent.indexOf('v3') >= 0, $('versionNote').textContent);
  check('薪资回填', $('fSalaryMin').value === '25' && $('fSalaryMax').value === '40');

  // 添加新标签
  const skillInput = $('skillInput');
  typeInto(skillInput, 'Kafka');
  pressEnter(skillInput);
  check('回车添加标签', $('skillTags').querySelectorAll('.chip').length === 3);

  // 大小写不同的重复标签
  typeInto(skillInput, 'redis');
  pressEnter(skillInput);
  check('重复标签被拒', $('skillTags').querySelectorAll('.chip').length === 3);

  // 中文输入法选词的回车不能当提交
  skillInput.value = '分布式';
  skillInput.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'Enter', isComposing: true, bubbles: true, cancelable: true
  }));
  check('输入法回车不误加', $('skillTags').querySelectorAll('.chip').length === 3);
  skillInput.value = '';
  skillInput.blur();

  // 改动后应标记未保存
  typeInto($('fCity'), '广州');
  check('改动标记未保存', $('saveState').textContent.indexOf('未保存') >= 0, $('saveState').textContent);

  // 保存 → 版本递增
  $('saveBtn').click();
  await wait(150);
  check('保存后版本 v4', store.profileVersion === 4, String(store.profileVersion));
  check('城市已写入', store.profile.city === '广州', store.profile.city);
  check('标签已写入', store.profile.coreSkills.indexOf('Kafka') >= 0, store.profile.coreSkills.join(','));
  check('保存后状态更新', $('saveState').textContent.indexOf('已保存') >= 0, $('saveState').textContent);

  // 无改动重复保存 → 版本不跳
  $('saveBtn').click();
  await wait(150);
  check('无改动不涨版本', store.profileVersion === 4, String(store.profileVersion));

  // 校验：清空必填项后保存必须失败
  typeInto($('fTitles'), '');
  $('saveBtn').click();
  await wait(120);
  check('必填校验生效', store.profile.titles.length === 1, JSON.stringify(store.profile.titles));

  document.documentElement.setAttribute('data-test', results.join(' | '));
  document.documentElement.setAttribute('data-test-fail', String(results.filter(r => r.indexOf('FAIL') === 0).length));
}

window.addEventListener('load', () => {
  runTests().catch((error) => {
    document.documentElement.setAttribute('data-test', 'EXCEPTION ' + error.message);
  });
});
