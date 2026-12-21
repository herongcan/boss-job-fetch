// 求职画像 —— 存入 chrome.storage.local 的 profile + profileVersion
//
// 为什么用「显式保存」而不是自动保存：
// profileVersion 的语义是「画像变了，已有分数作废」。如果每敲一个字就自增，
// 打分队列会被无意义地反复触发。所以只在用户确认保存、且内容确实变化时才 +1。

const PROFILE_KEY = 'profile';
const VERSION_KEY = 'profileVersion';
const THEME_KEY = 'bossJobFetch.theme';

const MAX_SKILLS = 24;
const MAX_EXCLUDES = 40;
const MAX_TAG_LENGTH = 24;

// 用逗号/顿号/分号/斜杠都能分隔，照顾中文输入习惯
const SEPARATOR_RE = /[,，、;；/|]+/;

const SKILL_SUGGEST = [
  'Java', 'Spring Boot', 'SpringCloud', 'MySQL', 'Redis', 'RabbitMQ',
  'Kafka', 'MyBatis-Plus', '微服务', '分布式事务', '高并发', 'Docker', 'Kubernetes'
];

const $ = (id) => document.getElementById(id);

const state = {
  skills: [],
  excludes: [],
  dirty: false,
  version: 0
};

/* ---------------- 工具 ---------------- */

function splitList(text) {
  const parts = String(text == null ? '' : text).split(SEPARATOR_RE);
  const seen = [];
  for (const part of parts) {
    const value = part.trim();
    if (!value) continue;
    if (seen.some((item) => item.toLowerCase() === value.toLowerCase())) continue;
    seen.push(value);
  }
  return seen;
}

function numOrNull(text) {
  const raw = String(text == null ? '' : text).trim();
  if (!raw) return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

let toastTimer = 0;
function toast(text) {
  const node = $('toast');
  node.textContent = text;
  node.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.remove('show'), 2200);
}

/* ---------------- 主题 ---------------- */

function currentTheme() {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
}

function applyTheme(theme) {
  const next = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = next;
  const btn = $('themeBtn');
  btn.textContent = next === 'dark' ? '☀' : '☾';
  btn.title = next === 'dark' ? '切换到浅色主题' : '切换到深色主题';
}

function setTheme(theme) {
  applyTheme(theme);
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch (error) {
    // 隐私模式下 localStorage 可能抛错，主题退化为仅本次生效
  }
}

/* ---------------- 标签云 ---------------- */

function renderTags(kind) {
  const isSkill = kind === 'skill';
  const host = $(isSkill ? 'skillTags' : 'excludeTags');
  const input = $(isSkill ? 'skillInput' : 'excludeInput');
  const list = isSkill ? state.skills : state.excludes;

  host.querySelectorAll('.chip').forEach((node) => node.remove());

  list.forEach((value, index) => {
    const chip = document.createElement('span');
    chip.className = isSkill ? 'chip' : 'chip warn';

    const label = document.createElement('span');
    label.textContent = value;
    label.title = value;

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '×';
    remove.title = '移除「' + value + '」';
    remove.addEventListener('click', () => {
      list.splice(index, 1);
      renderTags(kind);
      if (isSkill) renderSuggests();
      markDirty();
    });

    chip.append(label, remove);
    host.insertBefore(chip, input);
  });

  $(isSkill ? 'skillCount' : 'excludeCount').textContent = list.length + ' 个';
}

function addTag(kind, raw) {
  const value = String(raw == null ? '' : raw).replace(SEPARATOR_RE, ' ').trim();
  if (!value) return false;

  const isSkill = kind === 'skill';
  const list = isSkill ? state.skills : state.excludes;
  const limit = isSkill ? MAX_SKILLS : MAX_EXCLUDES;

  if (value.length > MAX_TAG_LENGTH) {
    toast('单个标签最多 ' + MAX_TAG_LENGTH + ' 个字');
    return false;
  }
  if (list.some((item) => item.toLowerCase() === value.toLowerCase())) {
    toast('「' + value + '」已经在列表里');
    return false;
  }
  if (list.length >= limit) {
    toast('最多 ' + limit + ' 个，先删掉几个再加');
    return false;
  }

  list.push(value);
  renderTags(kind);
  if (isSkill) renderSuggests();
  markDirty();
  return true;
}

function bindTagInput(kind) {
  const input = $(kind === 'skill' ? 'skillInput' : 'excludeInput');

  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    // 中文输入法选词也会触发 Enter：isComposing / keyCode 229 必须放过，
    // 否则打「分布式」时敲回车选字，会被当成「添加标签」
    if (event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    if (addTag(kind, input.value)) input.value = '';
  });

  // 失焦时把没提交的内容收下，避免用户打完字直接点保存导致丢内容
  input.addEventListener('blur', () => {
    if (!input.value.trim()) return;
    if (addTag(kind, input.value)) input.value = '';
  });
}

function renderSuggests() {
  const host = $('skillSuggests');
  host.textContent = '';
  const remaining = SKILL_SUGGEST
    .filter((item) => !state.skills.some((value) => value.toLowerCase() === item.toLowerCase()))
    .slice(0, 10);

  remaining.forEach((item) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'sug';
    btn.textContent = '+ ' + item;
    btn.addEventListener('click', () => addTag('skill', item));
    host.append(btn);
  });
}

/* ---------------- 表单 ---------------- */

const FIELD_IDS = ['fTitles', 'fCity', 'fDistricts', 'fSalaryMin', 'fSalaryMax', 'fYears', 'fEducation'];

function countFilled() {
  const values = [
    $('fTitles').value,
    $('fCity').value,
    $('fDistricts').value,
    $('fSalaryMin').value || $('fSalaryMax').value,
    $('fYears').value,
    $('fEducation').value
  ];
  return values.filter((value) => String(value == null ? '' : value).trim()).length;
}

function readForm() {
  return {
    titles: splitList($('fTitles').value),
    city: $('fCity').value.trim(),
    districts: splitList($('fDistricts').value),
    salaryMin: numOrNull($('fSalaryMin').value),
    salaryMax: numOrNull($('fSalaryMax').value),
    years: numOrNull($('fYears').value),
    education: $('fEducation').value,
    coreSkills: state.skills.slice(),
    excludes: state.excludes.slice(),
    updatedAt: Date.now()
  };
}

function validate(profile) {
  if (profile.titles.length === 0) return '目标岗位必填，至少填一个岗位名';
  if (profile.salaryMin !== null && profile.salaryMax !== null && profile.salaryMin > profile.salaryMax) {
    return '期望薪资的下限不能大于上限';
  }
  if (profile.years !== null && (profile.years < 0 || profile.years > 50)) {
    return '工作年限应在 0–50 之间';
  }
  return '';
}

// 只比较会影响打分的字段，updatedAt 不参与，否则每次保存都算「有变化」
function signature(profile) {
  if (!profile) return '';
  return JSON.stringify([
    profile.titles || [],
    profile.city || '',
    profile.districts || [],
    profile.salaryMin === undefined ? null : profile.salaryMin,
    profile.salaryMax === undefined ? null : profile.salaryMax,
    profile.years === undefined ? null : profile.years,
    profile.education || '',
    profile.coreSkills || [],
    profile.excludes || []
  ]);
}

/* ---------------- 保存状态 ---------------- */

function paintState(kind) {
  const note = $('versionNote');
  const bar = $('saveState');
  note.classList.remove('ok', 'dirty');
  bar.classList.remove('ok', 'dirty');

  if (kind === 'dirty') {
    note.textContent = '有未保存的改动';
    bar.textContent = '有未保存的改动，保存后才会参与打分';
    note.classList.add('dirty');
    bar.classList.add('dirty');
    return;
  }

  if (kind === 'saved') {
    note.textContent = '已保存 · 版本 v' + state.version;
    bar.textContent = '已保存 · 需要重新打分才会用上新画像';
    note.classList.add('ok');
    bar.classList.add('ok');
    return;
  }

  if (kind === 'same') {
    note.textContent = '版本 v' + state.version + '（内容无变化）';
    bar.textContent = '画像没有变化，未触发重新打分';
    note.classList.add('ok');
    return;
  }

  // 首次进入不该显示「已保存」，那会误导成"刚刚保存过"
  if (kind === 'loaded') {
    note.textContent = '版本 v' + state.version;
    bar.textContent = '画像改动后需要重新打分';
    return;
  }

  note.textContent = '尚未填写';
  bar.textContent = '画像改动后需要重新打分';
}

function markDirty() {
  $('filled').textContent = String(countFilled());
  state.dirty = true;
  paintState('dirty');
}

async function save() {
  const profile = readForm();
  const error = validate(profile);
  if (error) {
    toast(error);
    return;
  }

  const stored = await chrome.storage.local.get([PROFILE_KEY, VERSION_KEY]);
  const previous = stored[PROFILE_KEY] || null;
  const previousVersion = Number(stored[VERSION_KEY]) || 0;
  const changed = signature(previous) !== signature(profile);
  const version = changed ? previousVersion + 1 : previousVersion;

  await chrome.storage.local.set({
    [PROFILE_KEY]: profile,
    [VERSION_KEY]: version,
    // 话术模板单独存：改它不该让已有分数作废，所以不参与版本号计算
    greetTemplate: ($('fGreetTemplate').value || '').trim()
  });

  state.version = version;
  state.dirty = false;
  paintState(changed ? 'saved' : 'same');
  toast(changed ? '画像已保存 · 版本 v' + version : '内容没有变化，版本不变');
}

/* ---------------- AI 服务商（BYOK） ---------------- */
// 这区块独立于画像：保存它不碰 profileVersion，因为换模型不该让已有分数作废。

const providerState = { configured: false, lastTest: null };

function setAiHint(text, kind) {
  const node = $('aiHint');
  node.textContent = text;
  node.classList.remove('ok', 'err');
  if (kind) node.classList.add(kind);
}

// 右上角只放得下几个字，错误码直接抛给用户等于没说。
const CODE_LABEL = {
  AUTH_401: 'Key 无效',
  QUOTA_402: '余额不足',
  RATE_429: '被限流',
  NET_TIMEOUT: '请求超时',
  NET_FAIL: '网络不通',
  BAD_REQUEST: '参数不被接受',
  BAD_JSON: '返回格式不对',
  OUTPUT_TRUNCATED: '输出被思考吃满',
  JSON_EMPTY: '返回空内容',
  MODEL_5XX: '服务商故障',
  NO_PERMISSION: '缺少域名权限'
};

function paintAiState() {
  const node = $('aiState');
  const test = providerState.lastTest;
  if (!providerState.configured) {
    node.textContent = '未配置';
  } else if (!test) {
    node.textContent = '已保存 · 未测试';
  } else if (test.ok) {
    node.textContent = '可用 · ' + (test.latencyMs || 0) + 'ms';
  } else {
    node.textContent = '上次失败 · ' + (CODE_LABEL[test.code] || test.code || '未知');
  }
}

function renderPresets() {
  const select = $('fPreset');
  select.innerHTML = Provider.PRESETS
    .map((item) => '<option value="' + item.id + '">' + item.label + '</option>')
    .join('');
}

async function loadProvider() {
  renderPresets();
  const saved = await Provider.read();
  const hasSaved = !!(saved.baseUrl || saved.apiKey);

  $('fBaseUrl').value = saved.baseUrl;
  $('fModel').value = saved.model;
  $('fApiKey').value = saved.apiKey;

  if (!hasSaved) {
    // 首次进入预填一个能直接用的服务商，用户只需要贴 key
    const preset = Provider.presetById('deepseek');
    $('fBaseUrl').value = preset.baseUrl;
    $('fModel').value = preset.model;
  }

  const matched = Provider.PRESETS.find((item) => item.baseUrl && item.baseUrl === $('fBaseUrl').value);
  $('fPreset').value = matched ? matched.id : 'custom';

  providerState.configured = Provider.isConfigured(saved);
  providerState.lastTest = saved.lastTest;
  paintAiState();
}

async function saveProviderAndTest() {
  const baseUrl = $('fBaseUrl').value.trim();
  const model = $('fModel').value.trim();
  const apiKey = $('fApiKey').value.trim();
  if (!baseUrl || !model) return setAiHint('接口地址和模型名都要填', 'err');
  if (!apiKey) return setAiHint('先填 API Key（本地模型随便填一个非空值即可）', 'err');

  const origin = Provider.originOf(baseUrl);
  if (!origin) return setAiHint('接口地址格式不对，应形如 https://api.deepseek.com/v1', 'err');

  const btn = $('aiTestBtn');
  btn.disabled = true;
  btn.textContent = '测试中…';

  // 申请权限必须是点击后的第一个异步动作：先 await 别的东西，Chrome 会认定不是用户触发
  const granted = await Provider.ensurePermission(origin);
  if (!granted) {
    btn.disabled = false;
    btn.textContent = '保存并测试';
    return setAiHint('没有授予 ' + origin + ' 的访问权限，请求发不出去', 'err');
  }

  try {
    const saved = await Provider.write({ baseUrl: baseUrl, model: model, apiKey: apiKey });
    providerState.configured = Provider.isConfigured(saved);
    const response = await chrome.runtime.sendMessage({ action: 'providerTest' });
    providerState.lastTest = (response && response.lastTest) || null;
    if (response && response.success) {
      setAiHint('连接正常 · ' + response.model + ' · ' + response.latencyMs + 'ms', 'ok');
      toast('模型可用');
    } else {
      setAiHint((response && response.message) || '测试失败，原因未知', 'err');
    }
  } catch (error) {
    setAiHint('测试请求发不出去：' + String((error && error.message) || error), 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = '保存并测试';
    paintAiState();
  }
}

/* ---------------- 新消息提醒 ---------------- */
// 与求职画像分开存、改完即生效（不需要重新打分，也没版本号）：
// chatNotify = 配置 { enabled, keywords[] }；chatWatchState = 后台写入的扫描诊断/最近通知。
const CHAT_CONFIG_KEY = 'chatNotify';
const CHAT_STATE_KEY = 'chatWatchState';
let chatSaveTimer = 0;
const chatUi = { state: null };

function clockOf(ts) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
}

function readChatConfig() {
  const enabled = !$('fChatNotify') || $('fChatNotify').checked;
  const raw = $('fChatKeywords') ? $('fChatKeywords').value : '';
  const keywords = typeof ChatWatch !== 'undefined' ? ChatWatch.normalizeKeywords(raw) : [];
  return { enabled: enabled, keywords: keywords };
}

function saveChatConfig(immediate) {
  if (chatSaveTimer) {
    clearTimeout(chatSaveTimer);
    chatSaveTimer = 0;
  }
  const run = () => chrome.storage.local.set({ [CHAT_CONFIG_KEY]: readChatConfig() }).catch(() => {});
  if (immediate) {
    run().then(() => toast('提醒设置已保存'));
    return;
  }
  chatSaveTimer = setTimeout(() => {
    chatSaveTimer = 0;
    run();
  }, 350);
}

function renderChatState(state) {
  const badge = $('chatNotifyState');
  const hint = $('chatDiagHint');
  if (!badge || !hint) return;
  chatUi.state = state || null;
  const diag = state && state.diag;
  if (!diag) {
    badge.textContent = '未监听';
    hint.className = 'hint';
    hint.textContent = '还没收到聊天页上报：打开一个 BOSS 消息页（www.zhipin.com/web/geek/chat）并保持标签开着';
    return;
  }
  const at = Number(diag.at) || Number(state.updatedAt) || 0;
  const fresh = at > 0 && Date.now() - at < 45000;
  badge.textContent = fresh ? '监听中' : '已离线';
  const sample = Array.isArray(diag.sample) && diag.sample[0] ? diag.sample[0] : null;
  const parts = [
    '最近扫描 ' + (at ? clockOf(at) : '—'),
    (Number(diag.rows) || 0) + ' 个会话',
    '未读 ' + (Number(diag.unread) || 0)
  ];
  if (sample) {
    parts.push('样例：' + (sample.name || '?') +
      (sample.preview ? '「' + String(sample.preview).slice(0, 16) + '」' : '') +
      (sample.unread ? ' (' + sample.unread + ')' : ''));
  } else {
    parts.push('没识别到会话，页面可能还没加载完或结构变了');
  }
  hint.className = fresh ? 'hint ok' : 'hint';
  hint.textContent = parts.join(' · ');
}

async function loadChatNotify() {
  try {
    const stored = await chrome.storage.local.get([CHAT_CONFIG_KEY, CHAT_STATE_KEY]);
    const cfg = typeof ChatWatch !== 'undefined'
      ? ChatWatch.normalizeConfig(stored[CHAT_CONFIG_KEY])
      : { enabled: true, keywords: [] };
    if ($('fChatNotify')) $('fChatNotify').checked = cfg.enabled !== false;
    if ($('fChatKeywords')) $('fChatKeywords').value = (cfg.keywords || []).join(', ');
    renderChatState(stored[CHAT_STATE_KEY] || null);
  } catch (error) {
    /* 页面提示保持默认 */
  }
}

/* ---------------- 初始化 ---------------- */

async function load() {
  const stored = await chrome.storage.local.get([PROFILE_KEY, VERSION_KEY, 'greetTemplate']);
  const profile = stored[PROFILE_KEY] || null;
  state.version = Number(stored[VERSION_KEY]) || 0;
  // 空串表示用内置模板，所以不做默认值回填——回填了用户就改不回默认了
  $('fGreetTemplate').value = typeof stored.greetTemplate === 'string' ? stored.greetTemplate : '';

  if (profile) {
    $('fTitles').value = (profile.titles || []).join(', ');
    $('fCity').value = profile.city || '';
    $('fDistricts').value = (profile.districts || []).join(', ');
    $('fSalaryMin').value = profile.salaryMin == null ? '' : profile.salaryMin;
    $('fSalaryMax').value = profile.salaryMax == null ? '' : profile.salaryMax;
    $('fYears').value = profile.years == null ? '' : profile.years;
    $('fEducation').value = profile.education || '';
    state.skills = Array.isArray(profile.coreSkills) ? profile.coreSkills.slice() : [];
    state.excludes = Array.isArray(profile.excludes) ? profile.excludes.slice() : [];
  }

  $('filled').textContent = String(countFilled());
  renderTags('skill');
  renderTags('exclude');
  renderSuggests();
  renderGreetPreview(profile);
  state.dirty = false;
  paintState(profile ? 'loaded' : 'empty');
}

// 预览用一条示例岗位：变量填进去长什么样，得当场看得见，
// 否则用户不知道 {skillLine} 会渲染成「技术栈以 … 为主，」还是别的什么。
const SAMPLE_JOB = {
  title: 'Java 后端开发工程师',
  company: '某科技',
  skills: ['Spring Boot', 'MySQL', 'Redis']
};

function renderGreetPreview(profile) {
  const node = $('greetPreview');
  if (!node || typeof Greet === 'undefined') return;
  const template = ($('fGreetTemplate').value || '').trim();
  node.textContent = Greet.buildMessage(SAMPLE_JOB, profile || readForm(), template);
}

function init() {
  applyTheme(currentTheme());

  $('themeBtn').addEventListener('click', () => {
    setTheme(currentTheme() === 'dark' ? 'light' : 'dark');
  });
  $('saveBtn').addEventListener('click', save);

  $('aiTestBtn').addEventListener('click', saveProviderAndTest);
  $('fGreetTemplate').addEventListener('input', () => renderGreetPreview());
  $('fPreset').addEventListener('change', () => {
    const preset = Provider.presetById($('fPreset').value);
    if (!preset) return;
    if (preset.baseUrl) {
      $('fBaseUrl').value = preset.baseUrl;
      $('fModel').value = preset.model;
    }
    setAiHint(preset.note || '', '');
  });
  $('fBaseUrl').addEventListener('input', () => {
    const matched = Provider.PRESETS.find((item) => item.baseUrl && item.baseUrl === $('fBaseUrl').value.trim());
    $('fPreset').value = matched ? matched.id : 'custom';
  });

  // 侧栏导航：目前只有分区跳转，不做页面切换
  document.querySelectorAll('.nav-item[data-target]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = $(btn.dataset.target);
      if (!target) return;
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      document.querySelectorAll('.nav-item').forEach((item) => item.classList.remove('active'));
      btn.classList.add('active');
    });
  });

  bindTagInput('skill');
  bindTagInput('exclude');

  FIELD_IDS.forEach((id) => {
    $(id).addEventListener('input', markDirty);
    $(id).addEventListener('change', markDirty);
  });

  // Cmd/Ctrl + S 保存，符合在这个页面写长表单的直觉
  document.addEventListener('keydown', (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      save();
    }
  });

  window.addEventListener('beforeunload', (event) => {
    if (!state.dirty) return;
    event.preventDefault();
    event.returnValue = '';
  });

  // 新消息提醒：改完即存，不走「保存画像」也不触发重新打分
  if ($('fChatNotify')) {
    $('fChatNotify').addEventListener('change', () => saveChatConfig(true));
  }
  if ($('fChatKeywords')) {
    $('fChatKeywords').addEventListener('input', () => saveChatConfig(false));
    $('fChatKeywords').addEventListener('change', () => saveChatConfig(true));
  }
  if ($('chatTestBtn')) {
    $('chatTestBtn').addEventListener('click', async () => {
      const btn = $('chatTestBtn');
      btn.disabled = true;
      try {
        const reply = await new Promise((resolve) => {
          chrome.runtime.sendMessage({ action: 'chatTestNotify' }, (res) => {
            void chrome.runtime.lastError;
            resolve(res);
          });
        });
        if (reply && reply.success) toast('测试通知已发出，看桌面通知');
        else toast('发送失败：' + ((reply && reply.error) || '未知原因'));
      } catch (error) {
        toast('发送失败');
      }
      btn.disabled = false;
    });
  }
  if (chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes[CHAT_STATE_KEY]) {
        renderChatState(changes[CHAT_STATE_KEY].newValue || null);
      }
    });
  }
  // 扫描心跳有间隔，「监听中 / 已离线」会随时间变化，定时重画一次
  setInterval(() => {
    if (chatUi.state) renderChatState(chatUi.state);
  }, 5000);

  load();
  loadProvider();
  loadChatNotify();
}

document.addEventListener('DOMContentLoaded', init);
