// 数据页脚本 - 扩展页面有完整 DOM 生命周期，导出在这里做才不会像 Service Worker 那样静默失败

const STORAGE_KEY = 'jobs';
// 数据页 ⇄ 侧边栏的交接点：点整行把整条记录写进去，面板监听这个键切到详情视图
const DETAIL_KEY = 'detailJob';
// 打分相关的三个键。scores 必须与 jobs 分开存：
// saveJobs 是「整表读出来改一条再整表写回」，把分数塞进 job 会让每次采集都重写 5MB。
const PROFILE_KEY = 'profile';
const PROFILE_VERSION_KEY = 'profileVersion';
const SCORES_KEY = 'scores';
const PROVIDER_KEY = 'provider';
// 批量打分任务状态，由 SW 写入，这里只读来渲染进度
const QUEUE_KEY = 'scoreTask';

// 瀑布流：首屏铺一屏多一点，滚到底再追加一批
const LOAD_STEP = 60;

// ---- 主题 ----
// 用 localStorage 而不是 chrome.storage：同一扩展 origin 下读写是同步的，
// 首屏不会闪白；侧边栏与数据页在同一 origin，靠 storage 事件互相同步。
const THEME_KEY = 'bossJobFetch.theme';

// 在「本页所在的那个窗口」开新标签页，解析逻辑在 open-tab.js。
// 无痕窗口里用另一个账号时，窗口开错等于用错账号，所以这里失败要出声。
async function openInThisWindow(url, extra) {
  const result = await OpenTab.inThisWindow(url, extra);
  if (result.windowId === null && result.wantIncognito) {
    toast('没定位到无痕窗口，页面可能开到普通窗口；请检查「允许在无痕模式下运行」');
  }
  return result;
}

function currentTheme() {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
}

function applyTheme(theme) {
  const next = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = next;
  const btn = $('themeBtn');
  if (!btn) return;
  btn.textContent = next === 'dark' ? '☀' : '☾';
  btn.title = next === 'dark' ? '切换到浅色主题' : '切换到深色主题';
}

function setTheme(theme) {
  applyTheme(theme);
  try {
    localStorage.setItem(THEME_KEY, currentTheme());
  } catch (error) {
    // 存不了就只在本次生效
  }
}

const CSV_COLUMNS = [
  ['id', '岗位ID'],
  ['title', '职位名称'],
  ['salary', '薪资'],
  ['salaryMin', '月薪下限K'],
  ['salaryMax', '月薪上限K'],
  ['salaryMonths', '薪资月数'],
  ['salaryStatus', '薪资校验'],
  ['company', '公司'],
  ['location', '地点'],
  ['experience', '经验'],
  ['education', '学历'],
  ['skills', '技能标签'],
  ['industry', '行业'],
  ['scale', '公司规模'],
  ['description', '岗位描述'],
  ['url', '链接'],
  ['detailSource', '详情来源'],
  ['detailError', '失败原因'],
  ['detailAttempts', '失败次数'],
  ['crawlTime', '首次发现时间'],
  ['publishHint', 'BOSS发布标签'],
  ['publishHintAt', '发布标签采集时间'],
  ['aliveAt', '上次确认在招时间'],
  ['closedAt', '下架发现时间'],
  ['closedReason', '下架依据'],
  ['competitiveRank', '竞争力排名'],
  ['competitiveTotal', '竞争力总人数'],
  ['competitiveExceed', '竞争力超过百分比'],
  ['competitiveDims', '竞争力各维度'],
  ['competitiveAt', '竞争力分析时间']
];

// 竞争力结果存在 job.competitive 里，CSV 需要展开成列
const CSV_GETTERS = {
  competitiveRank: (job) => (job.competitive && job.competitive.total ? job.competitive.rank : ''),
  competitiveTotal: (job) => (job.competitive && job.competitive.total ? job.competitive.total : ''),
  competitiveExceed: (job) => (job.competitive && job.competitive.total ? job.competitive.exceed + '%' : ''),
  competitiveDims: (job) => {
    const dims = job.competitive && Array.isArray(job.competitive.dims) ? job.competitive.dims : [];
    return dims.map((d) => `${d.name} ${d.text}`).join(' / ');
  },
  competitiveAt: (job) => {
    const at = job.competitive && job.competitive.at;
    return at ? new Date(at).toLocaleString('zh-CN') : '';
  }
};

// BOSS 详情页里的发布粗标签：精确的 lastModifyTime 已被移除，只剩「最新/招聘中」
const PUBLISH_HINT_LABEL = { new: '一周内发布（BOSS标注：最新）', recruiting: '超过一周（BOSS标注：招聘中）' };
const PUBLISH_HINT_SHORT = { new: '一周内', recruiting: '超一周' };
const PUBLISH_HINT_TITLE = {
  new: 'BOSS 标注「最新」：约一周内发布',
  recruiting: 'BOSS 标注「招聘中」：发布已超过一周'
};
const PUBLISH_HINT_NOTE = '这是 BOSS 详情页的粗标签（jobStatusDesc），只能区分是否一周内，不是精确发布时间';

// 与 content.js 的 classifyPage 返回码对应
const FAIL_REASON = {
  security: '安全验证拦截',
  'rate-limit': '请求被限流',
  login: '需要登录',
  closed: '岗位已关闭',
  empty: '页面无 JD 正文',
  short: '返回内容为空',
  network: '网络异常',
  'iframe-timeout': '加载超时',
  // 校验下架的判定码
  'closed-text': '页面提示职位已关闭',
  redirect: '跳转到了别的岗位',
  'http-404': '详情页 404',
  'http-410': '详情页 410'
};

let jobs = [];

// ---- 筛选：地区多选 + 关键词搜索 ----
// 地区从 location 的第 2 段自动提取（「深圳·宝安·西乡」→「宝安区」），
// 不写死城市/区县名单，换城市也能用；数据里没有区县的记录不参与地区筛选。
// 多选：空集合 = 全部地区，多个区县之间取并集（OR）。
let searchTerm = '';
let areaFilter = new Set();
// 行业是两级的：一级分类（互联网/AI、电子/通信/半导体…）+ 组内叶子词。
// 多选集合里放三类 token：
//   - 叶子词（存归一后的键，不是原值——「生活服务（O2O）」和「生活服务(O2O)」
//     要算同一个词，否则条数各算一半）；
//   - 整组（'G:' + 一级组名），一次看完整组；
//   - INDUSTRY_NONE，表示行业字段为空（早期采集的记录没这个字段）。
// 一个 token 都不选 = 全部行业；多个 token 之间取并集（OR）。
// 「未标注」单独留一项是因为「没采到行业」和「行业不匹配」是两件事：把它们混在
// 一起，用户会以为某个行业下真没有岗位，实际是那批数据缺字段。
const INDUSTRY_NONE = '__none__';
const INDUSTRY_GROUP_PREFIX = 'G:';
const TAXONOMY = typeof IndustryTaxonomy !== 'undefined' ? IndustryTaxonomy : null;
const OTHER_GROUP = TAXONOMY ? TAXONOMY.OTHER : '其他';
let industryPicked = new Set();
let industryActive = '';
// '' = 全部岗位；'1' = 只看已收藏。与其它筛选并列叠加
let favFilter = '';
// 沟通状态：'' = 全部 / 'yes' = 已沟通（greeted 里有记录，含待核对）/ 'no' = 未沟通
let contactFilter = '';

// ---- 时间筛选（纯逻辑，dev/test-time-filter.js 直接抠这段做单测） ----
// 职位每天更新，数据页的「时间」列只是一个展示列；这里给一个可按字段 + 范围查的入口。
// 字段：首次发现（crawlTime）/ 上次确认在招（aliveAt）/ 下架发现（closedAt）。
// 范围：今天 / 近3天 / 近7天 / 近30天 / 自定义起止日期，均按本地自然日算。
const TIME_DAY_MS = 24 * 60 * 60 * 1000;
const TIME_FIELDS = {
  crawlTime: '首次发现',
  aliveAt: '上次确认在招',
  closedAt: '下架发现'
};
const TIME_RANGE_DAYS = { today: 1, '3d': 3, '7d': 7, '30d': 30 };
const TIME_RANGE_LABELS = { today: '今天', '3d': '近3天', '7d': '近7天', '30d': '近30天' };

function timeToMs(value) {
  if (value == null || value === '') return NaN;
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  const text = String(value).trim();
  if (!text) return NaN;
  if (/^\d+$/.test(text)) return Number(text);
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : NaN;
}

function timeValueOf(job, field) {
  if (!job) return NaN;
  if (field === 'crawlTime') return timeToMs(job.crawlTime);
  if (field === 'aliveAt') return timeToMs(job.aliveAt);
  if (field === 'closedAt') return timeToMs(job.closedAt);
  return NaN;
}

// 本地自然日零点，offsetDays 可为负 / 正；用日期构造而不是加减 24h，避开夏令时那些坑
function localDayStart(ms, offsetDays) {
  const d = new Date(Number(ms));
  if (!Number.isFinite(d.getTime())) return NaN;
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + (Number(offsetDays) || 0)).getTime();
}

// 'YYYY-MM-DD'（input[type=date] 的值）→ 本地零点毫秒；非法日期返回 NaN
function parseLocalDay(text) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(text || '').trim());
  if (!m) return NaN;
  const y = Number(m[1]);
  const mon = Number(m[2]);
  const day = Number(m[3]);
  const d = new Date(y, mon - 1, day);
  if (d.getFullYear() !== y || d.getMonth() !== mon - 1 || d.getDate() !== day) return NaN;
  return d.getTime();
}

/**
 * 把范围换算成时间戳闭区间；无有效范围返回 null（= 不过滤）。
 * 预设档位按自然日含今天：今天 = [今天00:00, 明天00:00)，近3天 = [今天往前2天00:00, 明天00:00)。
 * 自定义：只填起 / 只填止都生效；起止填反了自动摆正。
 *
 * @param {string} range '' | 'today' | '3d' | '7d' | '30d' | 'custom'
 * @param {string} fromText 起始日期 YYYY-MM-DD
 * @param {string} toText 结束日期 YYYY-MM-DD
 * @param {number} [now] 当前时间，测试可注入
 * @returns {{from:number,to:number}|null}
 */
function timeBoundsOf(range, fromText, toText, now) {
  if (!range) return null;
  const at = now == null ? Date.now() : now;
  const days = TIME_RANGE_DAYS[range];
  if (days) {
    return {
      from: localDayStart(at, -(days - 1)),
      to: localDayStart(at, 1) - 1
    };
  }
  if (range !== 'custom') return null;
  let f = parseLocalDay(fromText);
  let t = parseLocalDay(toText);
  const hasF = Number.isFinite(f);
  const hasT = Number.isFinite(t);
  if (!hasF && !hasT) return null;
  if (hasF && hasT && f > t) {
    const tmp = f;
    f = t;
    t = tmp;
  }
  return {
    from: hasF ? f : -Infinity,
    to: hasT ? localDayStart(t, 1) - 1 : Infinity
  };
}

// 这条岗位在所选字段上有没有落在区间里；没有该字段的记录不命中（不是「时间未知也算」）
function timeHit(job, field, bounds) {
  if (!bounds) return true;
  const at = timeValueOf(job, field);
  return Number.isFinite(at) && at >= bounds.from && at <= bounds.to;
}
// ---- 时间筛选纯逻辑结束 ----

let timeField = 'crawlTime';
let timeRange = '';
let timeFrom = '';
let timeTo = '';
// 选「下架发现」时默认隐藏会让结果恒为空：自动把下架记录放出来，切走时再恢复，避免动到用户自己的设置
let timeOfflineAuto = false;

// ---- 薪资筛选（纯逻辑，dev/test-salary-filter.js 直接抠这段做单测） ----
// 薪资按月薪（K）比较，不算薪数（14 薪等）。岗位区间 [salaryMin, salaryMax] 与所填范围
// 有交集即命中（只贴端点不算）：只填「最低 20K」时，15-25K 的岗位也会出现（上限高过 20K）。
// 面议 / 薪资异常 / 没填薪资的记录没有数值区间，不参与筛选（与时间筛「缺字段不命中」同口径）。
const SALARY_PRESETS = {
  lt10: { label: '10K以下', from: null, to: 10 },
  '10-20': { label: '10-20K', from: 10, to: 20 },
  '20-30': { label: '20-30K', from: 20, to: 30 },
  '30-50': { label: '30-50K', from: 30, to: 50 },
  gt50: { label: '50K以上', from: 50, to: null }
};

function salaryReadNumber(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}

/**
 * 把最低 / 最高输入换算成区间；两头都无效返回 null（不过滤）。
 * 只填一头也生效；两头填反了自动摆正。
 *
 * @param {string|number} fromText 最低月薪（K）
 * @param {string|number} toText 最高月薪（K）
 * @returns {{from:number|null, to:number|null}|null}
 */
function salaryBoundsOf(fromText, toText) {
  let from = salaryReadNumber(fromText);
  let to = salaryReadNumber(toText);
  if (from == null && to == null) return null;
  if (from != null && to != null && from > to) {
    const tmp = from;
    from = to;
    to = tmp;
  }
  return { from: from, to: to };
}

// 岗位的月薪数值区间；没有结构化薪资（面议/异常/空）返回 null
function salaryRangeOf(job) {
  if (!job) return null;
  const min = job.salaryMin;
  const max = job.salaryMax;
  if (typeof min !== 'number' || typeof max !== 'number') return null;
  if (!Number.isFinite(min) || !Number.isFinite(max)) return null;
  return min <= max ? { min: min, max: max } : { min: max, max: min };
}

// 岗位区间与筛选区间是否有交集（只贴一个端点不算：10-15K 不算进「10K以下」，30-35K 不算进「20-30K」）
function salaryHit(job, bounds) {
  if (!bounds) return true;
  const range = salaryRangeOf(job);
  if (!range) return false;
  if (bounds.from != null && range.max <= bounds.from) return false;
  if (bounds.to != null && range.min >= bounds.to) return false;
  return true;
}

function salaryPresetKey(bounds) {
  if (!bounds) return '';
  for (const key of Object.keys(SALARY_PRESETS)) {
    const preset = SALARY_PRESETS[key];
    if (preset.from === bounds.from && preset.to === bounds.to) return key;
  }
  return '';
}
// ---- 薪资筛选纯逻辑结束 ----

let salaryFrom = '';
let salaryTo = '';
// 已下架：'' = 隐藏（默认，校验标记为下架的不占列表）/ 'only' = 只看已下架 / 'all' = 全部
let offlineFilter = '';
const filtered = [];

const AREA_SEP = /[·•・>›\/\\|,，、;；\s]+/;
const CITY_WORDS = new Set([
  '北京', '上海', '天津', '重庆', '深圳', '广州', '杭州', '成都', '武汉', '南京', '苏州',
  '西安', '长沙', '郑州', '青岛', '宁波', '东莞', '佛山', '珠海', '厦门', '福州', '合肥',
  '济南', '昆明', '南昌', '南宁', '贵阳', '太原', '石家庄', '哈尔滨', '沈阳', '大连',
  '长春', '无锡', '常州', '温州', '嘉兴', '绍兴', '金华', '泉州', '中山', '惠州',
  '全国', '远程', '其他', '不限'
]);
const AREA_ALIAS = { 浦东: '浦东新区', 宝安: '宝安区', 南山: '南山区' };

// 优先取区县；只有城市的记录（列表接口常只给 cityName）回退成城市名，
// 不能返回空串——否则这些岗位在地区筛选里整批消失。
function areaOf(location) {
  const parts = String(location || '').split(AREA_SEP).filter(Boolean);
  if (!parts.length) return '';
  const first = parts[0].trim();
  let city = '';
  let start = 0;
  if (/[区县]$/.test(first) && first.length <= 8) return first;
  if (AREA_ALIAS[first]) return AREA_ALIAS[first];
  if (/^\d+$/.test(first)) {
    start = 1;
  } else {
    city = first;
    start = 1;
  }
  for (let i = start; i < parts.length; i++) {
    const part = parts[i].trim();
    // 纯数字不是地名，多半是地址里的脏字段，跳过
    if (!part || /^\d+$/.test(part)) continue;
    if (CITY_WORDS.has(part)) {
      if (!city) city = part;
      continue;
    }
    if (/[区县]$/.test(part) && part.length <= 8) return part;
    if (/^[\u4e00-\u9fa5]{2,6}$/.test(part)) return AREA_ALIAS[part] || part + '区';
    return part;
  }
  return city;
}

// 行业直接取列表接口的 brandIndustry，只做去噪：BOSS 偶尔带首尾空格和连续空格，
// 不压掉会分裂成两个选项，看起来像两条不同的行业。不做分隔符拆词——
// 拆开后一条岗位会同时出现在多个行业里，按下拉条数之和会超过岗位总数。
function industryOf(job) {
  const raw = job && job.industry;
  if (typeof raw !== 'string') return '';
  return raw.replace(/\s+/g, ' ').trim();
}

// 筛选和面板都按「键」比较：空格已压掉，全角括号转半角
function industryKey(job) {
  const value = industryOf(job);
  if (!value) return '';
  return TAXONOMY ? TAXONOMY.keyOf(value) : value;
}

// 名单外的词统一归「其他」，不丢也不猜
function industryGroupOf(key) {
  if (!key) return '';
  return TAXONOMY ? TAXONOMY.groupOf(key) : OTHER_GROUP;
}

// 面板和按钮共用一份统计，避免两处各算一遍后数字对不上
function industryIndex() {
  const byGroup = new Map();
  const leaves = new Map();
  let missing = 0;
  for (const job of jobs) {
    const key = industryKey(job);
    if (!key) {
      missing++;
      continue;
    }
    const group = industryGroupOf(key);
    byGroup.set(group, (byGroup.get(group) || 0) + 1);
    const rec = leaves.get(key) || { count: 0, group: group };
    rec.count++;
    leaves.set(key, rec);
  }
  return { byGroup: byGroup, leaves: leaves, missing: missing };
}

// JD 也可能很长，但 500 多条一次性拼接只在防抖后跑一次，实测没有卡顿
function searchBlob(job) {
  return [
    job.title, job.company, job.location, job.experience, job.education,
    Array.isArray(job.skills) ? job.skills.join(' ') : '', job.industry, job.description
  ].filter(Boolean).join(' ').toLowerCase();
}

// 未评分的岗位永远放行：过滤掉它们会让用户以为数据丢了，
// 而「没打分」和「分数低」是两件事，不该被同一个筛选条件吞掉。
function passesCompFilter(job) {
  if (!compFilter) return true;
  const comp = job && job.competitive && job.competitive.total ? job.competitive : null;
  if (compFilter === 'done') return !!comp;
  if (compFilter === 'todo') return !comp;
  if (compFilter === 'high') return !!comp && Number(comp.exceed) >= 90;
  return true;
}

function passesScoreFilter(job) {
  if (!scoreFilter) return true;
  const rec = scoreOf(job);
  if (!rec) return true;
  if (scoreFilter === 'low') return rec.score < 60;
  return rec.score >= Number(scoreFilter);
}

function isGroupToken(token) {
  return token.indexOf(INDUSTRY_GROUP_PREFIX) === 0;
}

function groupToken(name) {
  return INDUSTRY_GROUP_PREFIX + name;
}

// 多选之间是并集：命中任意已选叶子 / 已选整组，或选了「未标注」且这条缺行业，就留下
function matchesIndustry(job) {
  if (industryPicked.size === 0) return true;
  const key = industryKey(job);
  if (!key) return industryPicked.has(INDUSTRY_NONE);
  if (industryPicked.has(key)) return true;
  return industryPicked.has(groupToken(industryGroupOf(key)));
}

function applyFilters() {
  filtered.length = 0;
  const timeBounds = timeBoundsOf(timeRange, timeFrom, timeTo, Date.now());
  const salaryBounds = salaryBoundsOf(salaryFrom, salaryTo);
  for (const job of jobs) {
    if (areaFilter.size && !areaFilter.has(areaOf(job.location))) continue;
    if (!matchesIndustry(job)) continue;
    if (searchTerm && !searchBlob(job).includes(searchTerm)) continue;
    if (favFilter && !isFaved(job.id)) continue;
    if (contactFilter === 'yes' && !greetState(job.id)) continue;
    if (contactFilter === 'no' && greetState(job.id)) continue;
    if (!salaryHit(job, salaryBounds)) continue;
    if (!timeHit(job, timeField, timeBounds)) continue;
    // 校验确认下架的记录默认不展示（筛选里切「只看已下架 / 全部」才显示）
    if (offlineFilter === '' && job.closedAt) continue;
    if (offlineFilter === 'only' && !job.closedAt) continue;
    if (!passesCompFilter(job)) continue;
    if (!passesScoreFilter(job)) continue;
    filtered.push(job);
  }
  if (sortKey) filtered.sort(compareBySort);
  return filtered;
}

function industryTokenShort(token) {
  if (token === INDUSTRY_NONE) return '行业未标注';
  if (isGroupToken(token)) return token.slice(INDUSTRY_GROUP_PREFIX.length);
  return token;
}

function industryTokenLabel(token) {
  if (token === INDUSTRY_NONE) return '行业未标注';
  if (isGroupToken(token)) return `${token.slice(INDUSTRY_GROUP_PREFIX.length)} › 整组`;
  return `${industryGroupOf(token)} › ${token}`;
}

function industryLabel() {
  if (industryPicked.size === 0) return '';
  const labels = Array.from(industryPicked).map(industryTokenLabel);
  if (labels.length === 1) return labels[0];
  if (labels.length <= 3) return `行业：${labels.join('、')}`;
  return `行业：${labels.slice(0, 2).join('、')} 等 ${labels.length} 项`;
}

function areaLabel() {
  if (areaFilter.size === 0) return '';
  if (areaFilter.size === 1) return Array.from(areaFilter)[0];
  return `地区已选 ${areaFilter.size} 个`;
}

function timeRangeText() {
  if (TIME_RANGE_LABELS[timeRange]) return TIME_RANGE_LABELS[timeRange];
  if (timeRange !== 'custom') return '';
  const f = parseLocalDay(timeFrom);
  const t = parseLocalDay(timeTo);
  const hasF = Number.isFinite(f);
  const hasT = Number.isFinite(t);
  if (!hasF && !hasT) return '';
  if (hasF && hasT) {
    const lo = f <= t ? f : t;
    const hi = f <= t ? t : f;
    return `${shortDate(lo)}~${shortDate(hi)}`;
  }
  return hasF ? `${shortDate(f)} 起` : `截至 ${shortDate(t)}`;
}

function timeIsActive() {
  return !!timeBoundsOf(timeRange, timeFrom, timeTo, Date.now());
}

function timeFilterLabel() {
  const text = timeRangeText();
  if (!text) return '';
  return `${TIME_FIELDS[timeField]}：${text}`;
}

function salaryRangeText() {
  const bounds = salaryBoundsOf(salaryFrom, salaryTo);
  if (!bounds) return '';
  if (bounds.from != null && bounds.to != null) return `${bounds.from}-${bounds.to}K`;
  if (bounds.from != null) return `${bounds.from}K以上`;
  return `${bounds.to}K以下`;
}

function salaryActive() {
  return !!salaryBoundsOf(salaryFrom, salaryTo);
}

function filterLabel() {
  const bits = [];
  if (areaFilter.size) bits.push(areaLabel());
  if (industryPicked.size) bits.push(industryLabel());
  if (salaryRangeText()) bits.push(`薪资：${salaryRangeText()}`);
  if (timeRangeText()) bits.push(timeFilterLabel());
  if (searchTerm) bits.push(`搜索「${searchTerm}」`);
  if (scoreFilter) bits.push(scoreFilterLabel());
  if (compFilter === 'done') bits.push('已做竞争力分析');
  if (compFilter === 'todo') bits.push('未做竞争力分析');
  if (compFilter === 'high') bits.push('竞争力 >90%');
  if (favFilter) bits.push('只看已收藏');
  if (contactFilter === 'yes') bits.push('已沟通');
  if (contactFilter === 'no') bits.push('未沟通');
  if (offlineFilter === 'only') bits.push('只看已下架');
  return bits.join(' · ');
}

function filterActive() {
  return !!(areaFilter.size || industryPicked.size || salaryActive() || timeIsActive() || searchTerm || scoreFilter || compFilter || favFilter || contactFilter || offlineFilter === 'only');
}

function areaButtonText() {
  if (areaFilter.size === 0) return '全部地区';
  if (areaFilter.size === 1) return Array.from(areaFilter)[0];
  return `已选 ${areaFilter.size} 个地区`;
}

// 选项来自当前数据，按命中条数排；切换数据后保留仍然有效的选择
function renderAreaOptions() {
  const list = $('areaList');
  if (!list) return;
  const counts = new Map();
  for (const job of jobs) {
    const area = areaOf(job.location);
    if (area) counts.set(area, (counts.get(area) || 0) + 1);
  }
  // 数据变了，已选但已不存在的地区要剔掉，否则按钮写着「已选 N 个」却一条都不命中
  for (const area of Array.from(areaFilter)) {
    if (!counts.has(area)) areaFilter.delete(area);
  }
  const areas = Array.from(counts.entries()).sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-CN')
  );
  list.innerHTML = areas.length
    ? areas.map(([area, count]) => {
      const on = areaFilter.has(area);
      return `<button class="ind-leaf area-item${on ? ' on' : ''}" type="button" data-area="${escapeAttr(area)}" aria-pressed="${on}">` +
        `<span>${escapeHtml(area)}</span><span class="n">${count}</span></button>`;
    }).join('')
    : '<div class="ind-empty">没有识别到地区</div>';
  $('areaBtnText').textContent = areaButtonText();
  $('areaBtn').classList.toggle('on', areaFilter.size > 0);
  $('filterNote').textContent = areas.length ? `识别到 ${areas.length} 个地区` : '';
  $('filterReset').hidden = !filterActive();
}

// ---------------- 行业二级筛选（左栏一级分类 + 右栏组内行业） ----------------
// 和 BOSS 自己的筛法一致：一级只是分组，右栏才是可选词。
// 多给一个「整组」——想一次看完整组时不用挨个点。多选后一轮可以同时选多个组/叶子。

function industryButtonText() {
  if (industryPicked.size === 0) return '全部行业';
  if (industryPicked.size === 1) return industryTokenShort(Array.from(industryPicked)[0]);
  return `已选 ${industryPicked.size} 个行业`;
}

function industryGroupCount(idx, name) {
  return idx.byGroup.get(name) || 0;
}

// 这组下有没有已选项（整组或任一叶子）：左栏用 ✓ 标出来，不用点进去才知道筛了哪个
function groupHasSelection(name) {
  if (industryPicked.has(groupToken(name))) return true;
  for (const token of industryPicked) {
    if (token === INDUSTRY_NONE || isGroupToken(token)) continue;
    if (industryGroupOf(token) === name) return true;
  }
  return false;
}

function renderIndustryPanel(idx) {
  const rail = $('industryRail');
  const grid = $('industryGrid');
  if (!rail || !grid) return;

  // 组按官方树的顺序排；「其他」自然排到最后（它不是行业，是没归类的一堆）
  const groups = Array.from(idx.byGroup.keys()).sort((a, b) => {
    const oa = TAXONOMY ? TAXONOMY.groupOrder(a) : 0;
    const ob = TAXONOMY ? TAXONOMY.groupOrder(b) : 0;
    return oa - ob || a.localeCompare(b, 'zh-CN');
  });

  // 数据换了组可能就没了：把浏览位置校正到一个还存在的组
  if (industryActive && !idx.byGroup.has(industryActive)) industryActive = '';
  if (!industryActive) industryActive = groups[0] || '';

  // .on = 正在浏览哪一组；.sel = 这组里有已选项（多选时可能同时选了好几组）
  const railHtml = groups.map((name) =>
    `<button class="ind-group${name === industryActive ? ' on' : ''}${groupHasSelection(name) ? ' sel' : ''}" type="button"` +
    ` data-rail="${escapeAttr(name)}"><span>${escapeHtml(name)}</span>` +
    `<span class="n">${industryGroupCount(idx, name)}</span></button>`
  );
  // 「未标注」不是行业，是数据缺字段：放在最后单独一条，点了直接筛这批
  if (idx.missing) {
    railHtml.push(
      `<button class="ind-group missing${industryActive === '' ? ' on' : ''}${industryPicked.has(INDUSTRY_NONE) ? ' sel' : ''}" type="button" data-missing="1">` +
      `<span>未标注</span><span class="n">${idx.missing}</span></button>`
    );
  }
  rail.innerHTML = railHtml.join('') || '<div class="ind-empty">还没有岗位数据</div>';

  const leaves = Array.from(idx.leaves.entries())
    .filter(([, rec]) => rec.group === industryActive)
    .sort((a, b) => {
      const oa = TAXONOMY ? TAXONOMY.orderOf(a[0]) : 0;
      const ob = TAXONOMY ? TAXONOMY.orderOf(b[0]) : 0;
      return b[1].count - a[1].count || oa - ob || a[0].localeCompare(b[0], 'zh-CN');
    });

  if (!leaves.length) {
    grid.innerHTML = '<div class="ind-empty">这组暂时没有岗位。</div>';
    return;
  }

  const cells = [
    `<button class="ind-leaf whole${industryPicked.has(groupToken(industryActive)) ? ' on' : ''}"` +
    ` type="button" data-whole="${escapeAttr(industryActive)}" aria-pressed="${industryPicked.has(groupToken(industryActive))}"><span>整组</span>` +
    `<span class="n">${industryGroupCount(idx, industryActive)}</span></button>`
  ];
  for (const [key, rec] of leaves) {
    const on = industryPicked.has(key);
    cells.push(
      `<button class="ind-leaf${on ? ' on' : ''}" type="button"` +
      ` data-leaf="${escapeAttr(key)}" aria-pressed="${on}"><span>${escapeHtml(key)}</span>` +
      `<span class="n">${rec.count}</span></button>`
    );
  }
  grid.innerHTML = cells.join('');
}

function renderIndustryUI() {
  if (!$('industryBtn')) return;
  const idx = industryIndex();
  // 数据变了，旧选择可能已不存在：先校正，否则按钮写着「已选 2 个」却一条都不命中
  for (const token of Array.from(industryPicked)) {
    if (token === INDUSTRY_NONE) {
      if (!idx.missing) industryPicked.delete(token);
    } else if (isGroupToken(token)) {
      if (!idx.byGroup.has(token.slice(INDUSTRY_GROUP_PREFIX.length))) industryPicked.delete(token);
    } else if (!idx.leaves.has(token)) {
      industryPicked.delete(token);
    }
  }
  $('industryBtnText').textContent = industryButtonText();
  $('industryBtn').classList.toggle('on', industryPicked.size > 0);
  renderIndustryPanel(idx);
  $('filterReset').hidden = !filterActive();
}

// 面板贴按钮左边展开，按钮靠右时会顶出窗口：贴边时改成右对齐
function placePanel(panel, btn) {
  panel.style.left = '0';
  panel.style.right = 'auto';
  const rect = btn.getBoundingClientRect();
  if (rect.left + panel.offsetWidth > window.innerWidth - 12) {
    panel.style.left = 'auto';
    panel.style.right = '0';
  }
}

function openIndustryPanel() {
  const panel = $('industryPanel');
  if (!panel) return;
  closeAreaPanel();
  closeTimePanel();
  closeSalaryPanel();
  const idx = industryIndex();
  // 打开时如果当前浏览的组已不存在，优先跳到已选叶子所在的组
  if (!industryActive || !idx.byGroup.has(industryActive)) {
    let pref = '';
    for (const token of industryPicked) {
      if (token !== INDUSTRY_NONE && !isGroupToken(token)) { pref = industryGroupOf(token); break; }
    }
    industryActive = pref || industryActive;
  }
  renderIndustryPanel(idx);
  panel.hidden = false;
  $('industryBtn').setAttribute('aria-expanded', 'true');
  placePanel(panel, $('industryBtn'));
}

function closeIndustryPanel() {
  const panel = $('industryPanel');
  if (!panel || panel.hidden) return;
  panel.hidden = true;
  $('industryBtn').setAttribute('aria-expanded', 'false');
}

function openAreaPanel() {
  const panel = $('areaPanel');
  if (!panel) return;
  closeIndustryPanel();
  closeTimePanel();
  closeSalaryPanel();
  renderAreaOptions();
  panel.hidden = false;
  $('areaBtn').setAttribute('aria-expanded', 'true');
  placePanel(panel, $('areaBtn'));
}

function closeAreaPanel() {
  const panel = $('areaPanel');
  if (!panel || panel.hidden) return;
  panel.hidden = true;
  $('areaBtn').setAttribute('aria-expanded', 'false');
}

function openTimePanel() {
  const panel = $('timePanel');
  if (!panel) return;
  closeIndustryPanel();
  closeAreaPanel();
  closeSalaryPanel();
  renderTimeUI();
  panel.hidden = false;
  $('timeBtn').setAttribute('aria-expanded', 'true');
  placePanel(panel, $('timeBtn'));
}

function closeTimePanel() {
  const panel = $('timePanel');
  if (!panel || panel.hidden) return;
  panel.hidden = true;
  $('timeBtn').setAttribute('aria-expanded', 'false');
}

function openSalaryPanel() {
  const panel = $('salaryPanel');
  if (!panel) return;
  closeIndustryPanel();
  closeAreaPanel();
  closeTimePanel();
  renderSalaryUI();
  panel.hidden = false;
  $('salaryBtn').setAttribute('aria-expanded', 'true');
  placePanel(panel, $('salaryBtn'));
}

function closeSalaryPanel() {
  const panel = $('salaryPanel');
  if (!panel || panel.hidden) return;
  panel.hidden = true;
  $('salaryBtn').setAttribute('aria-expanded', 'false');
}

// 统一入口：整组、叶子和「未标注」都从这里切换，多选面板保持展开方便连点
function toggleIndustry(token) {
  if (industryPicked.has(token)) industryPicked.delete(token);
  else industryPicked.add(token);
  renderIndustryUI();
  loaded = LOAD_STEP;
  render();
}

function clearIndustry() {
  if (!industryPicked.size) return false;
  industryPicked.clear();
  renderIndustryUI();
  loaded = LOAD_STEP;
  render();
  return true;
}

// ---- 契合度打分 ----
// 规则层打分（score-rules.js）在页面里同步完成，537 条实测 7ms，不需要队列。
// AI 层（v2.1）会复用同一份 scores 结构，只是把 dims/score 换成模型返回值。
let profile = null;
let profileVersion = 0;
let scores = {};
let scoreStats = null;
// '' = 不过滤；'80' / '60' = 分数下限；'low' = 只看 60 以下
let scoreFilter = '';
// 竞争力筛选：'' 全部 / 'done' 已分析 / 'todo' 未分析 / 'high' 超过 90%
let compFilter = '';

// 服务商配置的公开视图（无 key 明文）。预加载的意义是：点 AI 按钮时能同步拿到
// baseUrl 立刻申请权限——中间插一个 await，Chrome 可能就不再认这是用户手势了。
let providerMeta = null;

// 已选中、还没确认落库的备份。用户在面板上切「合并/覆盖」时反复重算预览，
// 但只有点确认才真正写 storage——选错文件不该有任何副作用。
let pendingBackup = null;

// 打过招呼的岗位（jobId → 时间戳）。只用来把图标标成已联系，不参与打分。
let greetedMap = {};

// 收藏（jobId → 时间戳）。侧栏详情层写，这里只读来筛选和画星标。
// 与岗位记录分开存：岗位会被重新采集覆盖，写在 job 上的标记活不过一次补全。
let favMap = {};

async function loadFavorites() {
  try {
    const data = await chrome.storage.local.get('favorites');
    favMap = data.favorites && typeof data.favorites === 'object' ? data.favorites : {};
  } catch (error) {
    favMap = {};
  }
}

function isFaved(id) {
  return !!(id != null && favMap[String(id)]);
}

async function loadGreeted() {
  try {
    const data = await chrome.storage.local.get('greeted');
    greetedMap = data.greeted && typeof data.greeted === 'object' ? data.greeted : {};
  } catch (error) {
    greetedMap = {};
  }
}

function scoreOf(job) {
  if (!job || job.id == null) return null;
  return scores[String(job.id)] || null;
}

async function loadProviderMeta() {
  try {
    const data = await chrome.storage.local.get(PROVIDER_KEY);
    // publicView 刻意不带 key：数据页不需要、也不该拿到明文
    providerMeta = Provider.publicView(data[PROVIDER_KEY]);
  } catch (error) {
    providerMeta = null;
  }
}

/**
 * 分数与画像是否还匹配。
 * 判据有三条，任一成立就重算：画像版本变了、有新岗位没打过分、分数条数和岗位数不一致。
 * 不逐条比对内容——画像一改，旧分数全部作废是设计约定，不是异常。
 */
function scoresAreStale() {
  if (!jobs.length) return false;
  const keys = Object.keys(scores);
  if (keys.length !== jobs.length) return true;
  for (const job of jobs) {
    const rec = scores[String(job.id)];
    if (!rec || rec.v !== profileVersion) return true;
  }
  return false;
}

/**
 * 读画像 + 分数，必要时重算并落库。
 * 画像没填就不打分：没有目标方向时算出来的分数全是噪声，
 * 显示一堆 50 分比显示「—」更容易误导。
 */
async function syncScores() {
  try {
    const data = await chrome.storage.local.get([PROFILE_KEY, PROFILE_VERSION_KEY, SCORES_KEY]);
    profile = data[PROFILE_KEY] || null;
    profileVersion = Number(data[PROFILE_VERSION_KEY]) || 0;
    const stored = data[SCORES_KEY];
    scores = stored && typeof stored === 'object' ? stored : {};

    const hasProfile = !!(profile && (profile.titles || []).length);
    if (!hasProfile) {
      // 画像被清空时把旧分数一起丢掉，避免残留分数和空画像对不上
      if (Object.keys(scores).length) {
        scores = {};
        scoreStats = null;
        await chrome.storage.local.remove(SCORES_KEY);
      }
      return;
    }
    if (!scoresAreStale()) {
      scoreStats = summarizeScores();
      return;
    }

    // 传旧 scores 进去：规则重算不能把已付费的 AI 精判冲掉
    const result = ScoreRules.scoreAll(profile, jobs, profileVersion, scores);
    scores = result.scores;
    scoreStats = result.stats;
    await chrome.storage.local.set({ [SCORES_KEY]: scores });
  } catch (error) {
    // 打分失败不能挡住数据表：岗位列表本身仍然可看可导出
    console.warn('[score] 打分失败', error);
  }
}

function summarizeScores() {
  const stats = { total: 0, strong: 0, partial: 0, weak: 0, missingProfile: false };
  for (const job of jobs) {
    const rec = scoreOf(job);
    if (!rec) continue;
    stats.total++;
    stats[rec.verdict] = (stats[rec.verdict] || 0) + 1;
  }
  return stats;
}

// 分数说明：只说「能评多少」，不列一堆「你缺什么」。
// 未评分条数必须显式说出来，否则用户会以为数据丢了（阈值过滤时尤其容易误会）。
function scoreNoteText() {
  const total = jobs.length;
  if (!total) return '';
  if (!profile || !(profile.titles || []).length) return '未填求职画像，暂不打分';
  const scored = scoreStats ? scoreStats.total : 0;
  const strong = scoreStats ? scoreStats.strong : 0;
  const unscored = total - scored;
  const bits = [`已评分 ${scored}/${total}`];
  if (strong) bits.push(`强匹配 ${strong}`);
  if (unscored > 0) bits.push(`${unscored} 条未评分`);
  return bits.join(' · ');
}

function scoreFilterLabel() {
  if (scoreFilter === 'low') return '契合度 <60';
  if (scoreFilter) return '契合度 ≥' + scoreFilter;
  return '';
}

// ---- 表格排序 ----
// 默认按薪资降序；点表头切升序，再点恢复采集顺序，第三次回到降序
// sortKey 为空 = 保持存储顺序（先采集在前）
let sortKey = 'salary';
let sortDir = 'desc';

// ---- 瀑布流状态 ----
// loaded 是「已经铺到第几条」，滚动到底继续加，排序/刷新时回到首屏数量
let loaded = LOAD_STEP;

// 当前在侧边栏展示详情的岗位 id：表格里对应行高亮，方便定位
let activeDetailId = null;

// 只在已铺出来的行上切换高亮，不重绘整张表（保住滚动位置）
function refreshDetailHighlight() {
  document.querySelectorAll('#tableWrap tbody tr[data-row]').forEach((row) => {
    row.classList.toggle('detail-active', !!activeDetailId && row.dataset.row === activeDetailId);
  });
}

const SOURCE_RANK = { 'detail-page': 3, 'click-panel': 2, api: 1, failed: 0 };

// 列定义：key 对应排序字段，label 是表头文案；空 key 表示不可排序的列
const COLUMNS = [
  ['title', '职位'],
  ['salary', '薪资'],
  ['comp', '竞争力'],
  ['score', '契合度'],
  ['company', '公司'],
  ['location', '地点'],
  ['experience', '经验/学历'],
  ['skills', '技能'],
  ['description', '详情'],
  ['time', '时间'],
  ['source', '来源'],
  ['', '']
];

// 数字列首次点击按降序（薪资、完整度这类默认想看高的）
const DESC_FIRST = new Set(['salary', 'comp', 'description', 'source', 'score', 'time']);

// 取值函数：返回 null 表示该字段为空，排序时永远沉底，不随升降序翻转
const SORT_VALUE = {
  title: (job) => job.title || null,
  salary: (job) => (typeof job.salaryMin === 'number' ? job.salaryMin : null),
  comp: (job) => (job.competitive && job.competitive.total ? Number(job.competitive.exceed) : null),
  score: (job) => {
    const rec = scoreOf(job);
    return rec ? rec.score : null;
  },
  company: (job) => job.company || null,
  location: (job) => job.location || null,
  experience: (job) => job.experience || job.education || null,
  skills: (job) => (Array.isArray(job.skills) && job.skills.length ? job.skills.join(' / ') : null),
  description: (job) => (job.description ? job.description.length : null),
  time: (job) => {
    const at = Date.parse(job.crawlTime || '');
    return Number.isNaN(at) ? null : at;
  },
  source: (job) => SOURCE_RANK[job.detailSource] ?? 0
};

function compareBySort(a, b) {
  const read = SORT_VALUE[sortKey];
  const va = read(a);
  const vb = read(b);
  if (va === null && vb === null) return 0;
  if (va === null) return 1;   // 空值固定沉底
  if (vb === null) return -1;
  const result =
    typeof va === 'number' && typeof vb === 'number'
      ? va - vb
      : String(va).localeCompare(String(vb), 'zh-CN', { numeric: true });
  return sortDir === 'desc' ? -result : result;
}

// 导出、瀑布流、渲染都走这里：先筛选再排序，跟表格看到的一致
function sortedJobs() {
  return applyFilters();
}

function sortLabel() {
  const column = COLUMNS.find(([key]) => key === sortKey);
  return column ? `按${column[1]}${sortDir === 'desc' ? '降序' : '升序'}` : '';
}

// ---- 瀑布流 ----

function loaderHtml(total, shown) {
  if (shown >= total) return `<div class="loader done">已加载全部 ${total} 条</div>`;
  return `<div class="loader">
    <span>已加载 <b>${shown}</b> / ${total} 条</span>
    <button id="loadMoreBtn">加载更多</button>
  </div>`;
}

// 追加一批行，不重建整个表格，滚动位置和已加载的行都不会跳
function loadMore() {
  const ordered = sortedJobs();
  const total = ordered.length;
  if (loaded >= total) return;
  const tbody = document.querySelector('#tableWrap tbody');
  if (!tbody) return render();
  const from = loaded;
  const to = Math.min(total, loaded + LOAD_STEP);
  tbody.insertAdjacentHTML('beforeend', ordered.slice(from, to).map(rowHtml).join(''));
  loaded = to;
  const bar = document.querySelector('.loader');
  if (bar) bar.outerHTML = loaderHtml(total, loaded);
  fillViewport();
}

// 首屏几十条填不满大屏时继续追加，否则用户看不到「加载更多」在哪
function fillViewport() {
  if (loaded >= filtered.length) return;
  if (document.documentElement.scrollHeight <= window.innerHeight + 160) loadMore();
}

// 排序后把表格拉回视口，别让用户还停在页脚
function scrollToTable() {
  const wrap = $('tableWrap');
  if (!wrap) return;
  if (wrap.getBoundingClientRect().top < 0) wrap.scrollIntoView({ block: 'start' });
}

function $(id) {
  return document.getElementById(id);
}

function toast(message) {
  const node = $('toast');
  node.textContent = message;
  node.classList.add('show');
  clearTimeout(node.__timer);
  node.__timer = setTimeout(() => node.classList.remove('show'), 2000);
}

// 优先走 Clipboard API；扩展页没给剪贴板权限或页面失焦时退回 execCommand
async function copyText(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (error) {
    // 落进下面的兜底
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
  document.body.appendChild(area);
  area.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch (error) {
    ok = false;
  }
  area.remove();
  return ok;
}

function stamp() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}`;
}

// 先把侧边栏打开（点一下就走，保住用户手势），再写数据让面板自己渲染
async function openDetail(job) {
  activeDetailId = String(job.id || '');
  refreshDetailHighlight();
  let opening = null;
  try {
    if (chrome.sidePanel && chrome.sidePanel.open) {
      let windowId = null;
      try {
        const win = await chrome.windows.getCurrent();
        windowId = win && win.id;
      } catch (error) {
        // 拿不到窗口 id 就让 Chrome 用当前窗口
      }
      opening = chrome.sidePanel.open(windowId ? { windowId } : {});
    }
  } catch (error) {
    opening = null;
  }

  try {
    await chrome.storage.local.set({ [DETAIL_KEY]: { job: job, at: Date.now() } });
  } catch (error) {
    return toast('写入详情失败：' + ((error && error.message) || error));
  }

  if (!opening) return toast('已定位到该岗位，请点工具栏图标打开侧边栏');
  try {
    await opening;
    toast('已在侧边栏打开详情');
  } catch (error) {
    toast('已定位到该岗位，请点工具栏图标打开侧边栏');
  }
}

// ---- 删除单条：两击确认，避免手滑 ----

let pendingDelete = { id: '', btn: null, timer: null };

function resetDeleteButton() {
  const { btn, timer } = pendingDelete;
  if (timer) clearTimeout(timer);
  if (btn && btn.isConnected) {
    btn.classList.remove('confirming');
    btn.innerHTML = ICON_TRASH;
    btn.title = '从本地删除这条记录';
    btn.setAttribute('aria-label', '删除这条记录');
  }
  pendingDelete = { id: '', btn: null, timer: null };
}

function armDelete(btn) {
  const id = btn.dataset.del;
  if (!id) return;
  if (pendingDelete.id === id) {
    resetDeleteButton();
    deleteJob(id);
    return;
  }
  resetDeleteButton();
  btn.classList.add('confirming');
  // 图标按钮说不清「再点一次」，靠红色实心 + toast 补一句；不展开成文字是为了不让列宽跳动
  btn.title = '再点一次删除，3.5 秒后自动取消';
  btn.setAttribute('aria-label', '再点一次确认删除');
  toast('再点一次删除这条记录');
  pendingDelete = { id: id, btn: btn, timer: setTimeout(resetDeleteButton, 3500) };
}

async function deleteJob(id) {
  const target = jobs.find((item) => String(item.id) === id);
  try {
    const result = await chrome.runtime.sendMessage({ action: 'deleteJobs', ids: [id] });
    if (!result || !result.success) throw new Error((result && result.error) || '后台无响应');
    jobs = jobs.filter((item) => String(item.id) !== String(id));
    // 后台已把评分与收藏一起清掉，本地镜像跟着删，避免这次 render 还画着星标
    delete scores[id];
    delete favMap[id];
    picked.delete(String(id));
    render();
    toast(`已删除「${(target && target.title) || id}」，剩 ${jobs.length} 条`);
  } catch (error) {
    resetDeleteButton();
    toast('删除失败：' + ((error && error.message) || error));
  }
}

// ---- 危险操作：两击确认 ----
// 原生 confirm 在深色主题下是白底弹窗，跟页面不搭；和侧边栏一样改成按钮内确认
const confirmTimers = new WeakMap();

function resetTwoClick(btn, label) {
  if (!btn) return;
  const timer = confirmTimers.get(btn);
  if (timer) clearTimeout(timer);
  confirmTimers.delete(btn);
  btn.classList.remove('confirming');
  btn.textContent = label;
}

function armTwoClick(btn, label, confirmingLabel, onConfirm, timeout) {
  if (!btn) return;
  const timer = confirmTimers.get(btn);
  if (!timer) {
    btn.classList.add('confirming');
    btn.textContent = confirmingLabel;
    confirmTimers.set(btn, setTimeout(() => resetTwoClick(btn, label), timeout || 3500));
    toast('再点一次确认，或等待自动取消');
    return;
  }
  clearTimeout(timer);
  confirmTimers.delete(btn);
  btn.classList.remove('confirming');
  onConfirm();
}

const SALARY_OK_RE = /(\d+(?:\.\d+)?)\s*[-~－]\s*(\d+(?:\.\d+)?)\s*K(?:\s*[·.．]\s*(\d+)\s*薪)?/i;

// 兜底：后台不可用时自己算一遍结构化薪资（与 background.js 规则一致）
function structureLocal(job) {
  const text = typeof job.salary === 'string' ? job.salary.trim() : '';
  if (!text) return { ...job, salaryStatus: 'empty' };
  if (text.indexOf('面议') !== -1) return { ...job, salaryStatus: 'negotiable' };
  const matched = SALARY_OK_RE.exec(text);
  if (!matched) {
    const next = { ...job, salaryStatus: 'invalid' };
    delete next.salaryMin;
    delete next.salaryMax;
    delete next.salaryMonths;
    return next;
  }
  return {
    ...job,
    salaryStatus: 'ok',
    salaryMin: Number(matched[1]),
    salaryMax: Number(matched[2]),
    salaryMonths: matched[3] ? Number(matched[3]) : 12
  };
}

async function loadJobs() {
  try {
    await loadGreeted();
    await loadFavorites();
    const response = await chrome.runtime.sendMessage({ action: 'getJobs' });
    if (response && response.success && Array.isArray(response.jobs)) {
      jobs = response.jobs;
      await syncScores();
      renderAreaOptions();
      renderIndustryUI();
      render();
      return;
    }
    throw new Error((response && response.error) || '后台无响应');
  } catch (error) {
    try {
      await loadFavorites();
      const data = await chrome.storage.local.get(STORAGE_KEY);
      const raw = Array.isArray(data[STORAGE_KEY]) ? data[STORAGE_KEY] : [];
      jobs = raw.map(structureLocal);
      await syncScores();
      renderAreaOptions();
      renderIndustryUI();
      render();
    } catch (inner) {
      jobs = [];
      renderError((inner && inner.message) || inner);
    }
  }
}

function renderError(message) {
  const wrap = $('tableWrap');
  if (!wrap) return;
  wrap.innerHTML = `<div class="empty">读取本地数据失败：${escapeHtml(message)}<br>请确认该页面是从扩展入口打开的（chrome-extension:// 协议）。</div>`;
  $('previewNote').textContent = '';
  renderAreaOptions();
  renderIndustryUI();
}

// 行内操作图标：内联 SVG，不依赖外部字体，颜色跟着 currentColor 走
// 复制图标用「两张叠放的纸」而不是眼睛——眼睛已经不再承担查看详情
const ICON_COPY =
  '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
  '<rect x="8" y="8" width="12" height="12" rx="2"/>' +
  '<path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg>';
const ICON_TRASH =
  '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
  '<path d="M4.5 7h15"/><path d="M9.5 7V4.8h5V7"/>' +
  '<path d="M6.8 7l.85 12.2h8.7L17.2 7"/>' +
  '<path d="M10.2 10.8v5.2"/><path d="M13.8 10.8v5.2"/></svg>';
// AI 精判用「星芒」而不是「魔棒」：魔棒暗示会替用户改数据，这里只是重打分
const ICON_AI =
  '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
  '<path d="M11 3.5l1.7 4.6 4.6 1.7-4.6 1.7L11 16.1 9.3 11.5 4.7 9.8l4.6-1.7z"/>' +
  '<path d="M17.8 15l.7 1.9 1.9.7-1.9.7-.7 1.9-.7-1.9-1.9-.7 1.9-.7z"/></svg>';
// 打招呼用对话气泡：这个动作的本质是「开一个对话」，不是「投递」
const ICON_GREET =
  '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
  '<path d="M20.2 11.6a7.6 7.6 0 0 1-11 6.8l-4.4 1.2 1.2-4.3A7.6 7.6 0 1 1 20.2 11.6z"/></svg>';

// 契合度单元格。
// 未评分显示「—」而不是 0：0 分是「算过且很差」，— 是「还没算」，两者不能混。
// 竞争力列：百分比 + 迷你条 + 分级配色；未分析显示占位符
function compCellHtml(job) {
  const comp = job && job.competitive && job.competitive.total ? job.competitive : null;
  if (!comp) return '<td class="comp dim" title="尚未分析竞争力：勾选岗位后点工具栏「竞争力分析」">—</td>';
  const level = Competitive.compLevel(comp.exceed);
  const width = Math.max(0, Math.min(100, Number(comp.exceed) || 0));
  const dims = (comp.dims || []).map((d) => `${d.name} ${d.text}`).join(' · ');
  const tip = '竞争力：' + Competitive.summaryText(comp) + (dims ? '\n' + dims : '') + '\n点击行可在侧边栏查看详情';
  return `<td class="comp" title="${escapeAttr(tip)}"><span class="comp-cell comp-${level.key}"><span class="comp-pct">${escapeHtml(String(comp.exceed))}%</span><span class="comp-bar"><i style="width:${escapeAttr(String(width))}%"></i></span></span></td>`;
}

function scoreCellHtml(job) {
  const rec = scoreOf(job);
  if (!rec) {
    const tip = profile && (profile.titles || []).length ? '尚未打分' : '未填求职画像，无法打分';
    return `<td class="score dim" title="${escapeAttr(tip)}">—</td>`;
  }
  const cls = (rec.verdict === 'strong' ? 's-strong' : rec.verdict === 'partial' ? 's-partial' : 's-weak')
    + (rec.by === 'ai' ? ' ai' : '');
  const dims = rec.dims || {};
  const aiScored = rec.by === 'ai';
  const parts = [
    `方向 ${dims.direction}/25`,
    `能力 ${dims.ability}/40${aiScored ? '（AI）' : ''}`,
    `层级 ${dims.level}/15${aiScored ? '（AI）' : ''}`,
    `硬性 ${dims.hard}/20`
  ];
  if (Array.isArray(rec.fits) && rec.fits.length) parts.push('契合：' + rec.fits.join('；'));
  if (rec.advice) parts.push('建议：' + rec.advice);
  if (rec.blockers && rec.blockers.length) parts.push('硬伤：' + rec.blockers.join('；'));
  if (rec.risks && rec.risks.length && !(rec.blockers || []).some((b) => rec.risks.indexOf(b) >= 0)) {
    parts.push('风险：' + rec.risks.join('；'));
  }
  if (aiScored) parts.unshift(`AI 精判${rec.model ? ' · ' + rec.model : ''}${rec.ms ? ' · ' + (rec.ms / 1000).toFixed(1) + 's' : ''}`);
  const tip = parts.join(' · ');
  return `<td class="score"><span class="score-badge ${cls}" title="${escapeAttr(tip)}">${rec.score}</span></td>`;
}

// 只换这一行的契合度单元格，不整表重绘——重绘会把滚到一半的位置弹回顶部
function refreshScoreCell(job) {
  const rows = document.querySelectorAll('#tableWrap tbody tr[data-row]');
  const row = Array.from(rows).find((item) => item.dataset.row === String(job.id));
  if (!row) return;
  const cell = row.querySelector('td.score');
  if (cell) cell.outerHTML = scoreCellHtml(job);
  const note = $('scoreNote');
  if (note) note.textContent = scoreNoteText();
  // 阈值筛选生效时，重判后可能不再命中：当场移掉，别让筛选结果自相矛盾
  if (scoreFilter && !passesScoreFilter(job)) row.remove();
}

/**
 * 单条 AI 精判。
 * 规则分先有，AI 只替换「能力 / 层级」两维，方向与硬性沿用规则结果——
 * 城市不对就是不对，这个不该让模型投票。key 由 SW 读，页面全程不碰明文。
 */
async function aiScoreOne(button) {
  const id = button.dataset.ai;
  const job = jobs.find((item) => String(item.id) === id);
  if (!job) return toast('记录已不存在，请刷新后重试');
  if (!profile || !(profile.titles || []).length) {
    return toast('先填求职画像的目标岗位，AI 才有比对基准');
  }
  if (!providerMeta || !providerMeta.baseUrl || !providerMeta.hasKey) {
    return toast('还没配置 AI 模型：右上角「求职画像」→ AI 打分');
  }

  // 权限申请紧贴点击动作：providerMeta 是预加载的，这里不插读配置的 await
  const origin = Provider.originOf(providerMeta.baseUrl);
  if (origin) {
    const granted = await Provider.ensurePermission(origin);
    if (!granted) return toast('没有 ' + origin + ' 的访问权限，请求发不出去');
  }

  button.disabled = true;
  try {
    const response = await chrome.runtime.sendMessage({ action: 'aiScore', job: job, profile: profile });
    if (!response || !response.success) {
      return toast((response && response.message) || 'AI 打分失败，原因未知');
    }
    const ruleRec = scoreOf(job) || { dims: {}, blockers: [], reasons: {} };
    const rec = ScoreAI.combine(ruleRec, response.ai, {
      profileVersion: profileVersion,
      latencyMs: response.latencyMs,
      model: response.model
    });
    scores[id] = rec;
    scoreStats = summarizeScores();
    await chrome.storage.local.set({ [SCORES_KEY]: scores });
    refreshScoreCell(job);
    const secs = ((response.latencyMs || 0) / 1000).toFixed(1);
    toast('AI 精判 ' + rec.score + ' 分 · ' + secs + 's' +
      (rec.outsourcing && rec.outsourcing.is ? ' · 疑似外包已降级' : ''));
  } catch (error) {
    toast('AI 打分失败：' + String((error && error.message) || error));
  } finally {
    button.disabled = false;
  }
}

/* ---------------- 批量 AI 打分 ---------------- */
// 调度全在 SW 里跑（alarms 驱动），页面只负责「发起 / 显示 / 暂停」。
// 这样关掉数据页也不影响进度，重新打开时从 storage 读回来即可。

let bulkTask = ScoreQueue.normalizeTask(null);
let lastBulkDone = -1;

// ---- 批量沟通（B 档）----
// 用户勾选若干岗位 → 扩展逐条打开、随机停留、自动点「立即沟通」并记账。
// 用户明确要求全自动（v1.30）：随机停留是为了打散「详情页请求 → 打招呼请求」的时间差，
// 但脚本点击的 isTrusted 仍是 false，这一层改变不了。
// 勾选集合只存内存：刷新页面就清空，避免"看不见的残留选择"被误投。
const picked = new Set();
// 最近一次确认面板的预演结果（哪些会被跳过、实际待处理几条）
let applyPreview = null;
// 当前的沟通任务，由 storage 变化驱动刷新
let applyTask = ApplyQueue.normalizeTask(null);

/** 本地数一遍「还没 AI 精判、且规则分够格」的条数。不改存储，只为了让确认面板有个准数 */
// 勾选模式下只算勾选的：勾了就是明确授权，不再按 60 分门槛二次筛选
function estimatePending(scope, ids) {
  if (!profile || !(profile.titles || []).length) return 0;
  const pickedSet = Array.isArray(ids) && ids.length ? new Set(ids.map(String)) : null;
  let count = 0;
  for (const job of jobs) {
    if (!job || job.id == null) continue;
    const id = String(job.id);
    if (pickedSet && !pickedSet.has(id)) continue;
    const rec = scores[id];
    // 有规则分不算完成——AI 精判过才算
    if (rec && rec.v === profileVersion && rec.by === 'ai') continue;
    if (!pickedSet && scope === 'good') {
      const rule = rec && rec.v === profileVersion ? rec : ScoreRules.scoreJob(profile, job);
      if (!rule || rule.score < ScoreQueue.MIN_RULE_SCORE) continue;
    }
    count++;
  }
  return count;
}

function renderBulk(raw) {
  bulkTask = ScoreQueue.normalizeTask(raw);
  const box = $('bulkBox');
  const t = bulkTask;

  // 从没开始过的任务不占版面，等用户点按钮再展开
  if (t.status === 'idle' && box.dataset.open !== '1') {
    box.hidden = true;
    return;
  }
  box.hidden = false;

  const running = t.status === 'running';
  const paused = t.status === 'paused';
  const done = t.status === 'done';
  const setup = t.status === 'idle' || done;

  const setScope = $('bulkScope');
  const pickedIds = Array.from(picked);
  const pickedMode = pickedIds.length > 0;
  // 勾选的优先级高于范围下拉：勾了 5 条却还按「全库规则分≥60」跑，是这一版修掉的 bug
  setScope.hidden = !setup || pickedMode;

  $('bulkStart').hidden = !setup;
  $('bulkPause').hidden = !running;
  $('bulkResume').hidden = !paused;
  $('bulkReset').hidden = !(paused || done);
  $('bulkClose').hidden = running;

  const p = ScoreQueue.progressOf(t);
  $('bulkFill').style.width = p.pct + '%';
  $('bulkTrack').classList.toggle('paused', paused);
  // 还没开始时进度条是 0%，留着只是一条无意义的暗线
  $('bulkTrack').hidden = t.status === 'idle';

  const note = $('bulkNote');
  note.className = 'bulk-note';

  if (setup) {
    const scope = pickedMode ? 'picked' : ($('bulkScope').value || 'good');
    const n = estimatePending(scope, pickedIds);
    const cost = ScoreQueue.estimateCost(n);
    if (done) {
      $('bulkTitle').textContent = 'AI 打分已完成';
      $('bulkMeta').textContent = p.done + ' 条' + (p.failed ? ' · 失败 ' + p.failed : '');
    } else if (pickedMode) {
      $('bulkTitle').textContent = 'AI 批量打分 · 已勾选 ' + pickedIds.length + ' 条';
      $('bulkMeta').textContent = '待精判 ' + n + ' / ' + pickedIds.length + ' 条';
    } else {
      $('bulkTitle').textContent = 'AI 批量打分';
      $('bulkMeta').textContent = '待精判 ' + n + ' 条';
    }
    $('bulkStart').disabled = !n;
    $('bulkStart').textContent = pickedMode ? '只打这 ' + n + ' 条' : '开始';
    if (done) {
      note.textContent = '可以按契合度排序看结果了；再点「开始」会补算新采集的岗位。';
    } else if (!n) {
      note.textContent = pickedMode
        ? '勾选的 ' + pickedIds.length + ' 条都已经是 AI 分了，不用再花一次钱。'
        : '没有需要打分的岗位：要么都算过了，要么规则分都没到 ' +
          ScoreQueue.MIN_RULE_SCORE + ' 分。';
    } else if (pickedMode) {
      note.textContent = '只跑勾选的 ' + pickedIds.length + ' 条，不再按规则分 ' +
        ScoreQueue.MIN_RULE_SCORE + ' 分二次筛选（勾了就算授权）。预计 ¥' +
        cost.low.toFixed(1) + '～' + cost.high.toFixed(1) + '。取消勾选可改回按范围跑全库。';
    } else {
      note.textContent = '当前按范围跑全库：预计花费约 ¥' + cost.low.toFixed(1) + '～' + cost.high.toFixed(1) +
        '（按你配置的模型计费，只是估算）。每 30 秒跑 5 条，中途可以随时暂停。';
    }
    return;
  }

  if (running) {
    // 这里读任务自己的名单而不是当前勾选：任务在跑时用户可能已经改了勾选，
    // 标题要反映「正在跑的那批」，不能跟着复选框跳
    $('bulkTitle').textContent = t.scope === 'picked'
      ? 'AI 打分中 · 勾选 ' + t.ids.length + ' 条'
      : 'AI 打分中';
    $('bulkMeta').textContent = p.done + ' / ' + p.total + (p.failed ? ' · 失败 ' + p.failed : '');
    note.textContent = '每 30 秒处理 5 条，关掉这个页面也会继续跑。';
  } else if (paused) {
    $('bulkTitle').textContent = t.scope === 'picked'
      ? 'AI 打分已暂停 · 勾选 ' + t.ids.length + ' 条'
      : 'AI 打分已暂停';
    $('bulkMeta').textContent = p.done + ' / ' + p.total;
    note.className = 'bulk-note warn';
    note.textContent = t.pauseReason || '已暂停';
  }
}

async function syncBulk() {
  try {
    const data = await chrome.storage.local.get(QUEUE_KEY);
    const task = ScoreQueue.normalizeTask(data[QUEUE_KEY]);
    lastBulkDone = task.done;
    renderBulk(task);
  } catch (error) {
    /* 读不到就不显示，不影响数据表 */
  }
}

/**
 * 重新读分数并重绘。
 * 本页不监听 SCORES_KEY——自己也会写它，监容易自激成 loadJobs → 重算 → 再写。
 * 批量打分的分数是 SW 写的，所以改由任务进度变化来驱动刷新。
 */
async function refreshScoresFromStorage() {
  try {
    const data = await chrome.storage.local.get([SCORES_KEY, PROFILE_KEY, PROFILE_VERSION_KEY]);
    scores = data[SCORES_KEY] && typeof data[SCORES_KEY] === 'object' ? data[SCORES_KEY] : {};
    profile = data[PROFILE_KEY] || profile;
    profileVersion = Number(data[PROFILE_VERSION_KEY]) || profileVersion;
    scoreStats = summarizeScores();
    const scrolled = window.scrollY;
    render();
    window.scrollTo(0, scrolled);
  } catch (error) {
    console.warn('[bulk] 刷新分数失败', error);
  }
}

async function sendBulk(action, extra) {
  const payload = Object.assign({ action: action }, extra || {});
  const response = await chrome.runtime.sendMessage(payload);
  if (!response || response.success === false) {
    toast((response && (response.message || response.error)) || '操作失败');
    return null;
  }
  if (response.task) renderBulk(response.task);
  return response;
}

async function startBulk() {
  // 勾了就跑勾选的，没勾才按范围下拉（全库）跑
  const pickedIds = Array.from(picked);
  const scope = pickedIds.length ? 'picked' : ($('bulkScope').value || 'good');
  const n = estimatePending(scope, pickedIds);
  if (!n) {
    return toast(pickedIds.length ? '勾选的岗位都已经是 AI 分了' : '没有需要打分的岗位');
  }

  // 权限申请必须是点击后的第一个异步动作：providerMeta 是预加载的，这里不读 storage
  if (providerMeta && providerMeta.baseUrl) {
    const origin = Provider.originOf(providerMeta.baseUrl);
    if (origin) {
      const granted = await Provider.ensurePermission(origin);
      if (!granted) return toast('没有 ' + origin + ' 的访问权限，请求发不出去');
    }
  }

  const btn = $('bulkStart');
  btn.disabled = true;
  try {
    await sendBulk('scoreQueueStart', { scope: scope, ids: pickedIds });
  } finally {
    btn.disabled = false;
  }
}

// 已联系状态：done 是确认过的，pending 是「点了但没抓到 BOSS 确认」。
// 早期版本直接把时间戳数字存进 greeted，这里要兼容，否则老数据会取属性报错。
function greetState(id) {
  const hit = greetedMap[id];
  if (!hit) return '';
  return typeof hit === 'object' && hit.unverified ? 'pending' : 'done';
}

function greetTitle(id) {
  const state = greetState(id);
  if (state === 'pending') return '已记录为联系过，但没抓到 BOSS 确认，建议去消息里核对这条';
  if (state === 'done') return '已联系过，再点会重新打开岗位页';
  return '打开岗位页并自动点「立即沟通」';
}

// 时间列：首次发现（本地第一次采集入库）+ BOSS 发布粗标签 + 下架区间。
// 精确上线/下架时间 BOSS 都不给：上线只能给首次发现 + 一周内/超一周粗标签；
// 下架只能靠「校验下架」的检查点，真实下架落在「上次确认在招」与「首次发现下架」之间。
function shortDate(ms) {
  const date = new Date(Number(ms));
  if (!Number.isFinite(date.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return (sameYear ? '' : date.getFullYear() + '-') + pad(date.getMonth() + 1) + '-' + pad(date.getDate());
}

function timeCellHtml(job) {
  const seenAt = Date.parse(job.crawlTime || '');
  const hint = job.publishHint && PUBLISH_HINT_SHORT[job.publishHint] ? job.publishHint : '';
  const closedAt = job.closedAt ? Number(job.closedAt) : 0;
  const aliveAt = Number(job.aliveAt) || 0;
  const lines = [];

  if (Number.isFinite(seenAt)) {
    const tip = '首次发现：' + new Date(seenAt).toLocaleString('zh-CN') +
      '（本地第一次采集到这条岗位的时间，不等于 BOSS 发布时间）';
    let line = `<div class="time-line" title="${escapeAttr(tip)}">发现 ${escapeHtml(shortDate(seenAt))}`;
    if (hint) {
      const hintAt = job.publishHintAt ? '；取于 ' + new Date(job.publishHintAt).toLocaleString('zh-CN') : '';
      line += ` <span class="tag hint" title="${escapeAttr(PUBLISH_HINT_TITLE[hint] + '；' + PUBLISH_HINT_NOTE + hintAt)}">${PUBLISH_HINT_SHORT[hint]}</span>`;
    }
    line += '</div>';
    lines.push(line);
  } else if (hint) {
    // 没有采集时间的老记录：标签也照样显示
    lines.push(`<div class="time-line"><span class="tag hint" title="${escapeAttr(PUBLISH_HINT_TITLE[hint] + '；' + PUBLISH_HINT_NOTE)}">${PUBLISH_HINT_SHORT[hint]}</span></div>`);
  }

  if (closedAt) {
    const tip = '首次发现下架：' + new Date(closedAt).toLocaleString('zh-CN') +
      (aliveAt
        ? '；上次确认在招：' + new Date(aliveAt).toLocaleString('zh-CN') + '（真实下架时间在这两者之间）'
        : '；没有更早的在招确认记录，真实下架时间可能更早');
    let line = `<div class="time-line off" title="${escapeAttr(tip)}">下架 ${escapeHtml(shortDate(closedAt))}`;
    if (aliveAt) line += `<span class="dim"> · 在招至 ${escapeHtml(shortDate(aliveAt))}</span>`;
    line += '</div>';
    lines.push(line);
  }

  if (!lines.length) return '<td class="dim time-cell">—</td>';
  return `<td class="time-cell">${lines.join('')}</td>`;
}

function rowHtml(job) {  const desc = job.description ? `${job.description.length} 字` : '待补';
  let source;
  if (job.detailSource === 'detail-page') {
    source = '<span class="tag detail">详情页</span>';
  } else if (job.detailSource === 'click-panel') {
    source = '<span class="tag detail">面板</span>';
  } else if (job.detailSource === 'failed') {
    const reason = FAIL_REASON[job.detailError] || '原因未知';
    const times = job.detailAttempts ? ' ×' + job.detailAttempts : '';
    const tip = job.detailError === 'closed' ? '岗位已下架，补不到 JD' : `连续失败 ${job.detailAttempts || 0} 次`;
    const label = job.detailError === 'closed' ? '已关闭' : `失败·${escapeHtml(reason)}${times}`;
    source = `<span class="tag warn" title="${escapeAttr(tip)}">${label}</span>`;
  } else {
    source = '<span class="tag api">列表摘要</span>';
  }
  const skills = Array.isArray(job.skills) && job.skills.length ? job.skills.slice(0, 3).join(' / ') : '—';
  const id = escapeAttr(job.id || '');
  const salaryBadge = job.salaryStatus === 'invalid' ? ' <span class="tag warn">异常</span>' : '';
  const offline = !!job.closedAt;
  const offlineTip = '校验下架时确认岗位已下架' + (job.aliveAt ? '；上次确认在招：' + new Date(job.aliveAt).toLocaleString('zh-CN') : '');
  const offlineBadge = offline ? ` <span class="tag warn" title="${escapeAttr(offlineTip)}">已下架</span>` : '';
  const timeCell = timeCellHtml(job);

  const isPicked = picked.has(String(job.id));
  // 两个状态可能同时存在，必须拼成一个 class 属性，写两个 class= 后者会把前者吃掉
  const rowClass = [
    activeDetailId && String(job.id) === activeDetailId ? 'detail-active' : '',
    isPicked ? 'picked' : '',
    offline ? 'offline' : ''
  ].filter(Boolean).join(' ');
  return `<tr data-row="${id}"${rowClass ? ` class="${rowClass}"` : ''} title="点击在侧边栏查看岗位详情">
    <td class="pick"><input type="checkbox" data-pick="${id}"${isPicked ? ' checked' : ''} aria-label="选择这条岗位"></td>
    <td class="title">${isFaved(job.id) ? '<span class="star" title="已收藏，可在筛选里只看已收藏">★</span>' : ''}${escapeHtml(job.title || '(无标题)')}${offlineBadge}</td>
    <td class="salary">${escapeHtml(job.salary || '—')}${salaryBadge}</td>
    ${compCellHtml(job)}
    ${scoreCellHtml(job)}
    <td>${escapeHtml(job.company || '—')}</td>
    <td class="dim">${escapeHtml(job.location || '—')}</td>
    <td class="dim">${escapeHtml([job.experience, job.education].filter(Boolean).join(' / ') || '—')}</td>
    <td class="dim">${escapeHtml(skills)}</td>
    <td class="dim len">${desc}</td>
    ${timeCell}
    <td>${source}</td>
    <td class="act">
      <button class="icon-act greet${greetState(id) ? ' ' + greetState(id) : ''}" data-greet="${id}" title="${greetTitle(id)}" aria-label="打招呼">${ICON_GREET}</button>
      <button class="icon-act" data-ai="${id}" title="用 AI 精判这一条（消耗你自己的 key）" aria-label="用 AI 精判这一条">${ICON_AI}</button>
      <button class="icon-act" data-copy="${id}" title="复制这条岗位的 JSON" aria-label="复制这条岗位的 JSON">${ICON_COPY}</button>
      <button class="icon-act del" data-del="${id}" title="从本地删除这条记录" aria-label="删除这条记录">${ICON_TRASH}</button>
    </td>
  </tr>`;
}

// 收藏项带上条数，并在一颗星都没有时禁用——否则选了只会得到空列表，
// 用户第一反应是「数据丢了」而不是「我还没收藏过」
function renderFavOption() {
  const select = $('filterFav');
  if (!select || select.options.length < 2) return;
  // 只数「还在列表里」的收藏：清空数据后 favorites 键按设计保留（重新采集还能对上），
  // 直接 Object.keys 会把孤儿算进去，显示「已收藏 5」却只筛出 2 条
  const n = jobs.reduce((count, job) => count + (isFaved(job.id) ? 1 : 0), 0);
  const option = select.options[1];
  option.textContent = n ? `只看已收藏（${n}）` : '只看已收藏';
  option.disabled = n === 0;
  if (n === 0 && favFilter) {
    favFilter = '';
    select.value = '';
  }
}

// 沟通状态同理：带条数，某一类为 0 时禁用，避免选了只看到空列表还以为数据丢了
function renderContactOption() {
  const select = $('filterContact');
  if (!select || select.options.length < 3) return;
  let done = 0;
  for (const job of jobs) {
    if (greetState(job.id)) done++;
  }
  const todo = jobs.length - done;
  select.options[1].textContent = `已沟通（${done}）`;
  select.options[1].disabled = done === 0;
  select.options[2].textContent = `未沟通（${todo}）`;
  select.options[2].disabled = todo === 0;
  const stillValid = (contactFilter === 'yes' && done > 0) || (contactFilter === 'no' && todo > 0);
  if (contactFilter && !stillValid) {
    contactFilter = '';
    select.value = '';
  }
}

const TIME_FIELD_HINTS = {
  crawlTime: '首次发现 = 本地第一次采集到这条岗位的时间，老记录都有',
  aliveAt: '上次确认在招 = 「校验下架」最近一次确认还在招的时间；没校验过的记录不参与',
  closedAt: '下架发现 = 「校验下架」确认下架的时间；查这个字段会自动显示已下架记录'
};

// 「下架发现」配合默认「隐藏已下架」会恒为空：自动把下架记录放出来，切走时恢复
function syncTimeOffline() {
  const select = $('filterOffline');
  if (!select) return;
  const active = timeIsActive();
  if (timeField === 'closedAt' && active && offlineFilter === '') {
    offlineFilter = 'all';
    timeOfflineAuto = true;
    select.value = 'all';
    return;
  }
  if (timeOfflineAuto && (timeField !== 'closedAt' || !active)) {
    if (offlineFilter === 'all') {
      offlineFilter = '';
      select.value = '';
    }
    timeOfflineAuto = false;
  }
}

function renderTimeUI() {
  const btn = $('timeBtn');
  if (!btn) return;
  if ($('timeField')) $('timeField').value = timeField;
  document.querySelectorAll('#timePresets [data-range]').forEach((chip) => {
    chip.classList.toggle('on', timeRange === chip.getAttribute('data-range'));
  });
  $('timeBtnText').textContent = timeRangeText() || '全部时间';
  btn.classList.toggle('on', !!timeRangeText());
  const hint = $('timeHint');
  if (hint) {
    const f = parseLocalDay(timeFrom);
    const t = parseLocalDay(timeTo);
    const reversed = timeRange === 'custom' && Number.isFinite(f) && Number.isFinite(t) && f > t;
    hint.textContent = (reversed ? '起止日期填反了，已按前后顺序查询；' : '') + TIME_FIELD_HINTS[timeField];
  }
  $('filterReset').hidden = !filterActive();
}

function renderSalaryUI() {
  const btn = $('salaryBtn');
  if (!btn) return;
  const bounds = salaryBoundsOf(salaryFrom, salaryTo);
  const activeKey = salaryPresetKey(bounds);
  document.querySelectorAll('#salaryPresets [data-salary]').forEach((chip) => {
    chip.classList.toggle('on', activeKey === chip.getAttribute('data-salary'));
  });
  $('salaryBtnText').textContent = salaryRangeText() || '全部薪资';
  btn.classList.toggle('on', !!salaryRangeText());
  const hint = $('salaryHint');
  if (hint) {
    const rawF = salaryFrom === '' ? null : Number(salaryFrom);
    const rawT = salaryTo === '' ? null : Number(salaryTo);
    const reversed = rawF != null && rawT != null && Number.isFinite(rawF) && Number.isFinite(rawT) && rawF > rawT;
    hint.textContent = (reversed ? '最低/最高填反了，已按前后顺序查；' : '')
      + '按月薪（K）比较，与所填范围有交集即命中；面议/异常不参与';
  }
  $('filterReset').hidden = !filterActive();
}

function commitSalaryFilter() {
  renderSalaryUI();
  loaded = LOAD_STEP;
  render();
}

function commitTimeFilter() {
  syncTimeOffline();
  renderTimeUI();
  loaded = LOAD_STEP;
  render();
}

// ---- 「校验下架」任务状态 ----
// 判定逻辑与后台共用 ValidatePlan，按钮上的「待查 N 条」和真正下发的任务才不会对不上
const VALIDATE_PLAN = typeof ValidatePlan !== 'undefined' ? ValidatePlan : null;
let validateTask = null;

function checkPendingCount() {
  return VALIDATE_PLAN ? VALIDATE_PLAN.pendingCount(jobs) : 0;
}

function renderValidateButton() {
  const btn = $('btnValidate');
  if (!btn) return;
  const running = validateTask && validateTask.status === 'running'
    && Date.now() - (validateTask.updatedAt || 0) < 12000;
  if (running) {
    btn.disabled = true;
    btn.textContent = `校验中 ${validateTask.done || 0}/${validateTask.total || 0}（下架 ${validateTask.closed || 0}）`;
    return;
  }
  const pending = checkPendingCount();
  btn.disabled = pending === 0;
  btn.textContent = pending > 0 ? `校验下架（待查 ${pending}）` : '校验下架';
}

async function syncValidateState() {
  try {
    const data = await chrome.storage.local.get('validateTask');
    validateTask = data.validateTask || null;
    renderValidateButton();
  } catch (error) {
    // 读不到就当没有任务
  }
}

// 「待查 N 条」按自然日重置：跨零点或页面从后台切回来时刷新按钮，
// 否则一个开着的标签页会一直停在昨天的数字上。
function scheduleValidateRollover() {
  const now = new Date();
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 1);
  const wait = Math.min(Math.max(next.getTime() - now.getTime(), 1000), 2147483647);
  setTimeout(() => {
    renderValidateButton();
    scheduleValidateRollover();
  }, wait);
}

function render() {
  // 勾选状态会影响「竞争力分析」按钮能不能点，必须在任何提前 return 之前同步
  syncCompButton();
  // 必须在算出可见列表之前调用：收藏/沟通记录清空时它会把筛选条件收回去
  renderFavOption();
  renderContactOption();
  renderSalaryUI();
  renderTimeUI();
  const visible = sortedJobs(); // 先按当前筛选 + 排序算出可见列表
  const shown = visible.length;
  const total = jobs.length;
  const withDesc = jobs.filter((job) => job.description).length;
  const offlineCount = jobs.filter((job) => !!job.closedAt).length;

  $('statTotal').textContent = total;
  $('statOffline').textContent = `已下架 ${offlineCount}`;
  $('statOffline').classList.toggle('has', offlineCount > 0);
  $('statDesc').textContent = withDesc;
  const invalidSalary = jobs.filter((job) => job.salaryStatus === 'invalid').length;
  $('btnSalaryCheck').textContent = invalidSalary > 0 ? `薪资体检（${invalidSalary}）` : '薪资体检';
  $('btnSalaryCheck').disabled = invalidSalary === 0;
  $('btnSalaryCheck').title = invalidSalary > 0
    ? `有 ${invalidSalary} 条薪资解析异常，点击查看并修正`
    : '没有薪资异常的记录';
  $('statCoverage').textContent = total === 0 ? '0%' : Math.round((withDesc / total) * 100) + '%';
  const compDone = jobs.filter((job) => job.competitive && job.competitive.total);
  $('statComp').textContent = String(compDone.length);
  if (compDone.length) {
    const avg = Math.round((compDone.reduce((sum, job) => sum + (Number(job.competitive.exceed) || 0), 0) / compDone.length) * 100) / 100;
    $('statCompSub').textContent = `平均超过 ${avg}%`;
  } else {
    $('statCompSub').textContent = '尚未分析';
  }

  let updatedAt = '';
  for (const job of jobs) {
    if (job.updateTime && job.updateTime > updatedAt) updatedAt = job.updateTime;
  }
  $('statUpdated').textContent = updatedAt ? new Date(updatedAt).toLocaleString('zh-CN') : '—';

  const closed = jobs.filter((job) => !job.description && job.detailError === 'closed').length;
  const purgeLabel = closed > 0 ? `清理已关闭（${closed}）` : '清理已关闭';
  $('btnPurge').textContent = purgeLabel;
  $('btnPurge').disabled = closed === 0;
  // 刷新/数据变更会重绘按钮，顺手取消等待中的确认，避免文字复原但定时器还在
  resetTwoClick($('btnPurge'), purgeLabel);

  // 校验下架：确认下架的记录默认隐藏，按钮上给出去重后的条数
  const purgeOfflineLabel = offlineCount > 0 ? `清理已下架（${offlineCount}）` : '清理已下架';
  $('btnPurgeOffline').textContent = purgeOfflineLabel;
  $('btnPurgeOffline').disabled = offlineCount === 0;
  resetTwoClick($('btnPurgeOffline'), purgeOfflineLabel);
  resetTwoClick($('btnClear'), '清空数据');
  renderValidateButton();

  const downloadDisabled = shown === 0;
  $('btnJson').disabled = downloadDisabled;
  $('btnCsv').disabled = downloadDisabled;
  $('btnCopy').disabled = downloadDisabled;
  $('btnClear').disabled = downloadDisabled;

  const wrap = $('tableWrap');
  const scoreNote = $('scoreNote');
  if (scoreNote) scoreNote.textContent = scoreNoteText();

  const hiddenOffline = !offlineFilter && offlineCount > 0 ? ` · 已隐藏 ${offlineCount} 条已下架` : '';

  if (shown === 0) {
    const allOffline = total > 0 && offlineCount === total && !offlineFilter;
    const message = total === 0
      ? '暂无数据<br>打开 BOSS 直聘职位列表页，扩展会自动采集；<br>或回到侧边栏点击「补全岗位详情」。'
      : allOffline
        ? `没有可展示的岗位<br>全部 ${total} 条都被标记为「已下架」，可在筛选里切到「只看已下架」查看或清理。`
        : '没有匹配的岗位<br>换个关键词或时间范围，或点上方「清除筛选」试试。';
    wrap.innerHTML = `<div class="empty">${message}</div>`;
    $('previewNote').textContent = `共 0 条${filterLabel() ? ' · ' + filterLabel() : ''}${hiddenOffline}`;
    $('filterReset').hidden = !filterActive();
    return;
  }

  // 瀑布流只影响铺多少行，筛选与排序针对整个列表
  loaded = Math.max(LOAD_STEP, Math.min(loaded, shown));
  const rows = visible.slice(0, loaded);
  $('previewNote').textContent =
    `共 ${shown} 条${shown !== total ? `（从 ${total} 条中筛选）` : ''}` +
    `${filterLabel() ? ' · ' + filterLabel() : ''}${sortKey ? ' · ' + sortLabel() : ''}${hiddenOffline}`;
  $('filterReset').hidden = !filterActive();

  const body = rows.map(rowHtml).join('');

  const head = COLUMNS.map(([key, label]) => {    if (!key) return '<th></th>';
    const active = sortKey === key;
    const arrow = active ? `<span class="arrow">${sortDir === 'desc' ? '↓' : '↑'}</span>` : '';
    const tip = active ? '再点切换升降序，第三次恢复采集顺序' : '点击排序';
    return `<th class="sortable${active ? ' active' : ''}" data-key="${key}" title="${tip}">${label}${arrow}</th>`;
  }).join('');

  const allPicked = rows.length > 0 && rows.every((job) => picked.has(String(job.id)));
  wrap.innerHTML = `<table>
    <thead><tr><th class="pick"><input type="checkbox" id="pickAll"${allPicked ? ' checked' : ''} aria-label="全选当前列表"></th>${head}</tr></thead>
    <tbody>${body}</tbody>
  </table>${loaderHtml(shown, rows.length)}`;

  // 勾选数量直接写在按钮上，用户不用数
  syncApplyButton();

  fillViewport();
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[char]));
}

function escapeAttr(value) {
  return escapeHtml(value).replace(/`/g, '&#96;');
}

// 关键：在扩展页面里创建 blob URL 才是可靠的。Service Worker 没有 DOM，createObjectURL 直接不可用。
function download(content, filename, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  setTimeout(() => {
    URL.revokeObjectURL(url);
    anchor.remove();
  }, 30000);
}

function toCsv(rows) {
  const header = CSV_COLUMNS.map(([, label]) => label);
  const lines = [header.map(csvCell).join(',')];
  for (const job of rows) {
    const line = CSV_COLUMNS.map(([key]) => {
      const raw = CSV_GETTERS[key] ? CSV_GETTERS[key](job) : job[key];
      const value = key === 'publishHint' ? (PUBLISH_HINT_LABEL[raw] || raw) : raw;
      if (Array.isArray(value)) return csvCell(value.join(' / '));
      return csvCell(value === undefined || value === null ? '' : value);
    });
    lines.push(line.join(','));
  }
  // 加 BOM，避免 Excel 打开中文乱码
  return '\uFEFF' + lines.join('\r\n');
}

function csvCell(value) {
  const text = String(value).replace(/\r?\n/g, ' ').trim();
  return '"' + text.replace(/"/g, '""') + '"';
}

// 私有区码位：字体反爬把 0-9 换成 U+E000–U+F8FF 的字符，视觉上仍是数字，文本里却不是
const PUA_RE = /[\uE000-\uF8FF]/;

function codepoints(text) {
  return Array.from(String(text))
    .map((char) => char.codePointAt(0).toString(16).padStart(4, '0'))
    .join(' ');
}

function runDiagnostics() {
  const panel = $('diagPanel');
  panel.style.display = 'block';
  const body = $('diagBody');

  if (jobs.length === 0) {
    $('diagSummary').textContent = '';
    body.innerHTML = '暂无数据，先去采集岗位。';
    return;
  }

  const ok = jobs.filter((job) => job.salaryStatus === 'ok' || job.salaryStatus === 'negotiable');
  const invalid = jobs.filter((job) => job.salaryStatus === 'invalid');
  const empty = jobs.filter((job) => job.salaryStatus === 'empty');
  const puaCount = invalid.filter((job) => PUA_RE.test(job.salary || '')).length;

  $('diagSummary').textContent = `可解析 ${ok.length} · 异常 ${invalid.length} · 空 ${empty.length}`;

  const parts = [];
  parts.push(
    `<div>共 <b>${jobs.length}</b> 条：可解析 <b style="color:var(--tag-detail-fg)">${ok.length}</b> 条，` +
      `异常 <b style="color:var(--danger)">${invalid.length}</b> 条，空 <b>${empty.length}</b> 条。</div>`
  );

  if (invalid.length > 0) {
    const conclusion =
      puaCount > 0
        ? `有 <b>${puaCount}</b> 条薪资含私有区字符（U+E000–U+F8FF）。这类码位靠页面字体映射成数字显示，` +
          `字符串本身不是 0-9，复制粘贴时会被整段丢弃，看起来就像"数字凭空消失"。` +
          `修法：从详情页 JSON-LD 结构化数据取薪，或重新执行「补全岗位详情」。`
        : `未检测到私有区字符，说明拿到手的原文本身就是残缺的（如 "-K"），不是显示问题。` +
          `对这批记录重新执行「补全岗位详情」，会从详情页结构化数据取真实薪资并覆盖。`;
    parts.push(
      `<div style="margin-top:8px; padding:10px 12px; background:var(--warn-bg); color:var(--warn-fg); border-left:3px solid var(--warn-border); border-radius:4px;">${conclusion}</div>`
    );

    const rows = invalid
      .slice(0, 10)
      .map((job, index) => {
        const raw = job.salary || '';
        const hasPua = PUA_RE.test(raw);
        const badge = hasPua ? '<span class="tag warn">私有区字符</span>' : '<span class="tag">纯 ASCII 残缺</span>';
        const idAttr = escapeAttr(String(job.id || ''));
        return `<div class="diag-row" data-fix-id="${idAttr}">
          <div><b>${index + 1}. ${escapeHtml(job.title || '(无标题)')}</b> ${badge}</div>
          <div style="font-family:ui-monospace,monospace; font-size:12px; color:var(--muted);">
            原文 ${escapeHtml(JSON.stringify(raw))} ｜ 字符数 ${Array.from(raw).length}
          </div>
          <div style="font-family:ui-monospace,monospace; font-size:12px; color:var(--sub); word-break:break-all;">
            码位 ${escapeHtml(codepoints(raw))}
          </div>
          <div class="diag-fix-row">
            <input class="diag-input" type="text" data-fix-input="${idAttr}" placeholder="填正确薪资，如 20-30K / 15-25K·14薪 / 面议；留空保存 = 清除这条残缺薪资" autocomplete="off">
            <button class="ghost" type="button" data-fix-save="${idAttr}">保存修正</button>
          </div>
        </div>`;
      })
      .join('');
    parts.push(
      `<div style="margin-top:12px;"><b>异常明细</b>${
        invalid.length > 10 ? `（前 10 条，共 ${invalid.length} 条）` : ''
      } · 可在下面直接修正薪资，或留空保存清除残缺值</div>${rows}`
    );
  } else {
    parts.push('<div style="margin-top:8px; color:var(--tag-detail-fg);">薪资字段全部可解析，无需处理。</div>');
  }

  body.innerHTML = parts.join('');
}

// 薪资体检里保存一条修正：输入为空表示清除残缺值（记为未采集薪资）
async function saveSalaryFix(row) {
  if (!row) return;
  const id = row.dataset.fixId || '';
  const input = row.querySelector('input[data-fix-input]');
  const btn = row.querySelector('button[data-fix-save]');
  const salary = input ? input.value.trim() : '';
  if (btn) btn.disabled = true;
  try {
    const reply = await chrome.runtime.sendMessage({ action: 'fixSalary', id: id, salary: salary });
    if (!reply || !reply.success) {
      if (btn) btn.disabled = false;
      return toast((reply && reply.reason) || '保存失败');
    }
    await loadJobs();
    if ($('diagPanel').style.display !== 'none') runDiagnostics();
    toast(salary ? `薪资已改为 ${salary}` : '已清除残缺薪资，不再算异常');
  } catch (error) {
    if (btn) btn.disabled = false;
    toast('保存失败：' + ((error && error.message) || error));
  }
}

// ---- 竞争力分析：检测会员状态 + 抓取表格勾选岗位的排名百分比 ----
// 请求全部在已登录的 BOSS 标签页上下文里发（见 content.js competitiveCall）：
//   status: vip/info + getMyItem + myitem/statistics.json → 会员状态与可用次数
//   run:    competitive/use（扣 1 次）→ competitive/report.json → 解析并写回岗位记录
// 没找到 BOSS 标签页 / 页面没注入新脚本时只给提示，不自动开新标签页——避免把没登录的会话当登录态。
// 列表只展示表格勾选的岗位，不再要求先在 BOSS 上沟通过；未勾选时按钮禁用。
const compState = { loaded: false, loading: false, status: null, error: '', running: '', refreshing: '', raw: null, batch: null, plan: null };

// 面板列表的数据源：表格当前勾选的本地岗位（按表格顺序）
function compPickedJobs() {
  const out = [];
  for (const job of jobs) {
    if (!job || job.id == null) continue;
    const id = String(job.id);
    if (!picked.has(id)) continue;
    out.push({
      encryptJobId: id,
      title: job.title || '',
      company: job.company || '',
      salary: job.salary || '',
      city: job.location || '',
      experience: job.experience || '',
      education: job.education || '',
      stopped: !!job.closedAt
    });
  }
  return out;
}

// 勾选变化时，已打开的竞争力面板列表要跟着换成当前勾选的岗位
function refreshCompList() {
  if (compState.loading || !compState.loaded) return;
  const panel = $('compPanel');
  if (!panel || panel.style.display === 'none') return;
  renderCompetitive();
}

// 勾选/取消勾选会改变批量分析的范围，已打开的确认区必须收起，否则用户看到的还是旧名单
function cancelCompConfirm() {
  const box = $('compConfirm');
  if (box && !box.hidden) box.hidden = true;
  compState.plan = null;
  refreshCompList();
}

// BOSS 标签页常常不止一个（批量沟通、详情页都会留下标签页），扩展重载后旧标签页里的
// 内容脚本已经断开，只问第一个会误报「没有响应」。按优先级排好逐个问，验证页放最后。
function bossTabsInOrder(tabs) {
  const list = (tabs || []).filter((tab) => tab && typeof tab.url === 'string' && tab.url.indexOf('https://www.zhipin.com/') === 0);
  const isGate = (tab) => /\/web\/passport\/zp\/(?:security|verify)\.html|[?&]_security_check=/.test(tab.url);
  return list.filter((tab) => !isGate(tab)).concat(list.filter(isGate));
}

// 给旧标签页补注入内容脚本：清掉可能残留的 __bjfContentLoaded 守卫（旧隔离世界还在时
// content.js 会直接 return），主世界补 interceptor.js 的 token 桥，再注入 competitive/content。
async function injectBossCompScripts(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId: tabId },
      func: () => {
        try { delete globalThis.__bjfContentLoaded; } catch (error) { /* ignore */ }
      }
    });
  } catch (error) {
    // 清守卫失败不拦着后面的注入
  }
  try {
    await chrome.scripting.executeScript({ target: { tabId: tabId }, files: ['interceptor.js'], world: 'MAIN' });
  } catch (error) {
    // 主世界桥接失败仍继续，少了 token 接口可能会拒
  }
  try {
    await chrome.scripting.executeScript({ target: { tabId: tabId }, files: ['competitive.js', 'content.js'] });
    return true;
  } catch (error) {
    return false;
  }
}

async function sendCompCall(tabId, step, payload) {
  try {
    const reply = await chrome.tabs.sendMessage(tabId, { action: 'competitiveCall', step: step, payload: payload || {} });
    return { reply: reply || null, error: '' };
  } catch (error) {
    return { reply: null, error: String((error && error.message) || error) };
  }
}

async function compCall(step, payload) {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({});
  } catch (error) {
    tabs = [];
  }
  const list = bossTabsInOrder(tabs);
  if (!list.length) throw new Error('没有找到 BOSS 直聘标签页：请先打开并登录 https://www.zhipin.com 任意页面');
  let lastError = '';
  for (const tab of list) {
    let result = await sendCompCall(tab.id, step, payload);
    if (!result.reply) {
      // 只有连接都没建立（明确未注入）才补注入重试；端口中途关闭可能是请求已发出，
      // 尤其 run 会扣 1 次次数，不能换页盲目重发
      const notInjected = !result.error || result.error.indexOf('Receiving end does not exist') >= 0;
      if (notInjected) {
        if (await injectBossCompScripts(tab.id)) {
          result = await sendCompCall(tab.id, step, payload);
        }
      } else if (step === 'run') {
        lastError = result.error;
        break;
      }
    }
    if (result.reply && result.reply.ok) return result.reply;
    if (result.reply && !result.reply.ok) {
      // 风控/登录失效类响应：换标签页也没用，立刻抛出并带 risk 标记让上层停止后续
      if (result.reply.risk) {
        const err = new Error(result.reply.error || 'BOSS 返回验证/风控响应，请稍后再试');
        err.risk = true;
        throw err;
      }
      lastError = result.reply.error || result.reply.reason || '请求失败';
      // 当前页可能是验证页或未登录，换下一个标签页；run 可能已扣次数，不再跨页重试
      if (step === 'run') break;
      continue;
    }
    if (result.error) lastError = result.error;
  }
  const noReply = !lastError || lastError.indexOf('Receiving end does not exist') >= 0 || lastError.indexOf('port closed') >= 0;
  if (noReply) {
    throw new Error(`BOSS 页面没有响应（已尝试 ${list.length} 个标签页并补注入脚本）：请刷新 BOSS 页面后重试`);
  }
  throw new Error(lastError);
}

// 只留诊断需要的字段，避免界面被整包响应撑爆
function trimRaw(value) {
  try {
    const text = JSON.stringify(value);
    if (!text) return null;
    return text.length > 1600 ? text.slice(0, 1600) + '…' : JSON.parse(text);
  } catch (error) {
    return null;
  }
}

function parseCompStatus(reply) {
  const vip = Competitive.parseVipInfo(reply && reply.vipResp);
  const item = Competitive.findCompetitiveItem(reply && reply.myItemResp);
  const instances = Competitive.pickInstances(reply && reply.statResp);
  const unlimited = Competitive.hasUnlimited(instances);
  const days = Competitive.unlimitedDays(instances);
  const count = Competitive.usableCount(instances);
  const usable = unlimited || count > 0;
  return { vip: vip, item: item, instances: instances, count: count, unlimited: unlimited, days: days, usable: usable };
}

function compJobRow(job) {
  const local = jobs.find((item) => String(item.id) === job.encryptJobId);
  const report = local && local.competitive && local.competitive.total ? local.competitive : null;
  const batch = compState.batch;
  const isCurrent = !!(batch && batch.running && batch.current === job.encryptJobId);
  const isRefresh = compState.refreshing === job.encryptJobId;
  const running = compState.running === job.encryptJobId || isCurrent || isRefresh;
  const busy = !!compState.running || !!compState.refreshing;
  const meta = [job.company, job.salary, job.city, [job.experience, job.education].filter(Boolean).join(' / ')]
    .filter(Boolean)
    .join(' · ');
  let resHtml = '';
  if (report) {
    const dims = (report.dims || []).map((d) => `${escapeHtml(d.name)} ${escapeHtml(d.text)}`).join(' · ');
    resHtml =
      `<div class="comp-job-res">第 ${escapeHtml(String(report.rank))} / ${escapeHtml(String(report.total))} 人 · 超过 ${escapeHtml(String(report.exceed))}% 竞争者</div>` +
      (dims ? `<div class="comp-job-dims">${dims}</div>` : '');
  } else if (job.stopped) {
    resHtml = '<div class="comp-job-res comp-note">该职位已停止招聘，可能无法分析</div>';
  }
  const label = isRefresh ? '刷新中…' : compState.running === job.encryptJobId || isCurrent ? '分析中…' : report ? '重新分析（耗 1 次）' : '分析（耗 1 次）';
  const refreshBtn = report
    ? `<button class="ghost" type="button" data-comp-refresh="${escapeAttr(job.encryptJobId)}" title="只重新读取 BOSS 已生成的报告，不消耗次数"${(running || busy) ? ' disabled' : ''}>刷新（不扣次数）</button>`
    : '';
  return `<li class="comp-job">
    <div class="comp-job-main">
      <div><span class="comp-job-title">${escapeHtml(job.title || '(无标题)')}</span> <span class="comp-job-meta">${escapeHtml(meta)}</span></div>
      ${resHtml}
    </div>
    <div class="comp-actions">${refreshBtn}<button class="ghost" type="button" data-comp-run="${escapeAttr(job.encryptJobId)}"${(running || busy) ? ' disabled' : ''}>${escapeHtml(label)}</button></div>
  </li>`;
}

// 批量进度块：运行中显示当前进度与「停止后续」，结束后给成功/失败明细
function compBatchHtml() {
  const b = compState.batch;
  if (!b) return '';
  const rows = [];
  if (b.running) {
    const cur = (b.queue || []).find((it) => it.encryptJobId === b.current);
    const curName = cur && cur.title ? `「${escapeHtml(cur.title)}」` : '';
    rows.push(`<div class="comp-batch-head">
      <b>正在批量分析：第 ${Math.min(b.done + 1, b.total)} / ${b.total} 条${curName}</b>
      <button class="ghost" type="button" data-comp-stop="1"${b.stop ? ' disabled' : ''}>${b.stop ? '正在停止…' : '停止后续'}</button>
    </div>`);
    if (b.stop) rows.push('<div class="dim">当前这条结束后停止，后续不再消耗次数。</div>');
  } else {
    rows.push(`<div class="comp-batch-head"><b>${b.stopped ? '批量分析已停止' : '批量分析完成'}：成功 ${b.ok} 条${b.fail ? `，失败 ${b.fail} 条` : ''}（共 ${b.total} 条）</b></div>`);
  }
  const fails = (b.logs || []).filter((x) => !x.ok);
  if (fails.length) {
    rows.push('<div class="dim">失败明细：' + fails.map((x) => `${escapeHtml(x.title || x.id)}（${escapeHtml(x.message || '分析失败')}）`).join('；') + '</div>');
  }
  if (b.stopReason) rows.push(`<div class="dim">停止原因：${escapeHtml(b.stopReason)}</div>`);
  return `<div class="comp-batch">${rows.join('')}</div>`;
}

function renderCompetitive() {
  const body = $('compBody');
  const summary = $('compSummary');
  if (!body) return;
  if (compState.loading) {
    summary.textContent = '';
    body.innerHTML = '<div class="comp-note">正在检测会员状态…（需要已登录的 BOSS 标签页）</div>';
    return;
  }
  if (compState.error) {
    summary.textContent = '';
    body.innerHTML = `<div class="comp-note">检测失败：${escapeHtml(compState.error)}</div>`;
    return;
  }
  const st = compState.status;
  if (!st) return;
  const vip = st.vip;
  const vipText = vip.ok
    ? (vip.vip
      ? `会员：<span class="ok">VIP 已开通</span>${vip.endDate ? '（有效期至 ' + escapeHtml(vip.endDate) + '）' : ''}`
      : '<span class="no">未开通 VIP</span>')
    : `会员状态读取失败：${escapeHtml(vip.message || ('code ' + vip.code))}`;
  const itemText = st.unlimited
    ? `竞争分析器：<span class="ok">会员权益不限次</span>${st.days ? `（剩余 ${st.days} 天）` : ''}`
    : st.item
      ? `竞争分析器：${st.usable ? '可用 <b>' + st.count + '</b> 次' : '<span class="no">没有可用次数</span>'}`
      : '竞争分析器：<span class="no">未找到道具类型</span>（可能未购买，或今日次数已用完）';
  summary.textContent = st.usable ? (st.unlimited ? '会员不限次' : `可用 ${st.count} 次`) : '暂不可用';
  let html = `<div class="comp-status">
    <div>${vipText}</div>
    <div>${itemText}</div>
    ${st.usable
      ? (st.unlimited
        ? '<div class="dim">会员期间竞争力分析不限次；百分比按 BOSS 竞争力报告口径换算（综合保留 2 位小数、维度保留 1 位，近 90 天数据）。</div>'
        : '<div class="dim">每次分析消耗 1 次竞争分析器次数；百分比按 BOSS 竞争力报告口径换算（综合保留 2 位小数、维度保留 1 位，近 90 天数据）。</div>')
      : '<div class="dim">没有可用的竞争分析器次数时无法发起分析：可去 BOSS 开通会员 / 购买次数，或等次日重置。</div>'}
  </div>`;
  html += compBatchHtml();
  if (st.usable) {
    const list = compPickedJobs();
    if (!list.length) {
      html += '<div class="comp-note" style="margin-top:10px;">还没有勾选岗位：先在表格勾选要分析的岗位，再点工具栏「竞争力分析」批量分析。</div>';
    } else {
      html += `<div class="comp-note" style="margin-top:10px;">只展示已勾选的 ${list.length} 个岗位；点工具栏「竞争力分析」可出确认区批量分析，也可点下方「分析」单条抓取，结果会写回岗位记录。</div>`;
      html += '<ul class="comp-list">' + list.map(compJobRow).join('') + '</ul>';
    }
  }
  if (compState.raw) {
    html += `<details class="comp-raw"><summary>查看接口原始返回（诊断用）</summary><pre>${escapeHtml(JSON.stringify(compState.raw, null, 1))}</pre></details>`;
  }
  body.innerHTML = html;
}

async function openCompetitive(force) {
  const panel = $('compPanel');
  panel.style.display = '';
  if (panel.scrollIntoView) panel.scrollIntoView({ block: 'start', behavior: 'smooth' });
  if (compState.running) {
    renderCompetitive();
    return false;
  }
  if (!force && compState.loaded) {
    renderCompetitive();
    return true;
  }
  if (compState.loading) return false;
  compState.loading = true;
  compState.error = '';
  compState.status = null;
  compState.raw = null;
  cancelCompConfirm();
  syncCompButton();
  renderCompetitive();
  try {
    const reply = await compCall('status');
    compState.status = parseCompStatus(reply);
    compState.raw = { vip: trimRaw(reply.vipResp), myItem: trimRaw(reply.myItemResp), stat: trimRaw(reply.statResp) };
    compState.loaded = true;
  } catch (error) {
    compState.error = String((error && error.message) || error);
  }
  compState.loading = false;
  syncCompButton();
  renderCompetitive();
  return !!(compState.loaded && !compState.error);
}

// 批量中每完成一条只刷新会员状态 / 剩余次数，不重置已拉到的沟通职位名单
async function refreshCompStatusOnly() {
  try {
    const reply = await compCall('status');
    compState.status = parseCompStatus(reply);
    compState.raw = { vip: trimRaw(reply.vipResp), myItem: trimRaw(reply.myItemResp), stat: trimRaw(reply.statResp) };
    return true;
  } catch (error) {
    return false;
  }
}

// 点了就消耗次数的错误码：这类错误后续条目必然也会失败，直接停止剩余队列
const COMP_STOP_CODES = { 600050: 1, 60051: 1, 60082: 1, 7: 1, 1011: 1 };

// 反风控节流：本地降低请求密度，避免连续批量触发 BOSS 验证码/限流
// 不设单批条数上限（有多少可用次数就能排多少条），靠间隔 + 长停 + 风控熔断兜底
const COMP_GAP_MIN = 1500;      // 每条之间随机间隔下限（毫秒）
const COMP_GAP_SPAN = 2000;     // 随机间隔浮动范围（1.5s–3.5s）
const COMP_LONG_EVERY = 8;      // 每分析 N 条后长停一次
const COMP_LONG_MIN = 8000;     // 长停下限（毫秒）
const COMP_LONG_SPAN = 7000;    // 长停浮动范围（8s–15s）
const COMP_STATUS_EVERY = 5;    // 每 N 条才刷新一次次数，其余请求能省则省
const COMP_NET_FAIL_STOP = 2;   // 连续网络/无响应失败达到 N 次自动停止后续

// 分析单条：扣 1 次 → 拉报告 → 解析 → 写回岗位记录
async function analyzeOne(jobId, encryptUserItemId) {
  let reply;
  try {
    reply = await compCall('run', { encryptJobId: jobId, encryptUserItemId: encryptUserItemId });
  } catch (error) {
    const msg = String((error && error.message) || error);
    const risk = !!(error && error.risk);
    // risk：已确认触发风控/登录失效，直接停止后续
    // network：无响应等临时失败，交给批量循环按连续次数熔断
    return {
      ok: false,
      network: !risk,
      risk: risk,
      stop: risk,
      message: risk ? msg : '分析失败：' + msg
    };
  }
  const useResp = reply.useResp || {};
  if (Number(useResp.code) !== 0) {
    return {
      ok: false,
      stop: !!COMP_STOP_CODES[Number(useResp.code)],
      message: Competitive.errorText(useResp.code, useResp.message)
    };
  }
  const reportResp = reply.reportResp || {};
  if (Number(reportResp.code) !== 0) {
    return {
      ok: false,
      stop: !!COMP_STOP_CODES[Number(reportResp.code)],
      message: '已扣次数但读取报告失败：' + Competitive.errorText(reportResp.code, reportResp.message)
    };
  }
  const parsed = Competitive.parseReport(reportResp.zpData);
  if (!parsed) return { ok: false, message: '报告里没有排名数据，可能这个职位数据不足' };
  let saved = null;
  try {
    saved = await chrome.runtime.sendMessage({ action: 'setCompetitive', id: jobId, competitive: parsed });
  } catch (error) {
    saved = null;
  }
  if (!saved || !saved.success) {
    return { ok: false, message: '结果已抓到，但没写回岗位记录：' + ((saved && (saved.reason || saved.error)) || '后台无响应') };
  }
  return { ok: true, parsed: parsed };
}

// 工具栏「竞争力分析」：检测会员状态/次数 → 把当前勾选岗位列进确认区 → 确认后批量分析
async function clickCompetitive() {
  if (compState.running) return toast('已有竞争力分析在进行中');
  if (compState.refreshing) return toast('正在刷新报告，稍候再试');
  if (picked.size === 0) return toast('先勾选要分析的岗位');
  cancelCompConfirm();
  const ready = await openCompetitive(true);
  if (!ready) return;
  const st = compState.status;
  if (!st || !st.usable) return; // 面板已说明不可用原因
  openCompConfirm();
}

function compNameOf(id) {
  const job = jobs.find((item) => String(item.id) === String(id));
  return job ? (job.title || job.company || id) : String(id);
}

function openCompConfirm() {
  const st = compState.status;
  if (!st || !st.usable) return;
  const unlimited = !!(st.unlimited || Competitive.hasUnlimited(st.instances));
  const pickedJobs = compPickedJobs();
  const slots = Competitive.itemSlots(st.instances, pickedJobs.length);
  const cap = unlimited ? pickedJobs.length : slots.length;
  const plan = Competitive.planBatch(pickedJobs, cap);
  compState.plan = plan;

  const box = $('compConfirm');
  $('compConfirmTitle').textContent = `批量竞争力分析 · 已勾选 ${pickedJobs.length} 个岗位`;
  $('compConfirmMeta').textContent = plan.queue.length
    ? (unlimited
      ? `本次分析 ${plan.queue.length} 条 · 会员不限次`
      : `本次分析 ${plan.queue.length} 条 · 消耗 ${plan.queue.length} 次`)
    : '';

  const lines = [];
  if (unlimited) {
    lines.push(`会员权益：竞争分析器<b>不限次</b>${st.days ? `（剩余 ${st.days} 天）` : ''}，可分析全部勾选岗位。`);
  } else {
    lines.push(`当前可用 <b>${slots.length}</b> 次竞争分析器次数，每条分析消耗 1 次，扣掉不退还。`);
  }
  lines.push(`防风控节流：每条间隔约 1.5–3.5 秒，每分析 ${COMP_LONG_EVERY} 条会暂停 8–15 秒，可随时停止。`);
  if (plan.queue.length) {
    const names = plan.queue.slice(0, 6).map((it) => escapeHtml(it.title || it.encryptJobId)).join('、');
    lines.push(`将分析已勾选的 <b>${plan.queue.length}</b> 个岗位：${names}${plan.queue.length > 6 ? ' 等' : ''}`);
  }
  if (plan.over.length) {
    const names = plan.over.slice(0, 6).map((id) => escapeHtml(compNameOf(id))).join('、');
    lines.push(`<span class="warn">可用次数不够，另有 ${plan.over.length} 个勾选岗位本次排不上：</span>${names}${plan.over.length > 6 ? ' 等' : ''}`);
  }
  if (!plan.queue.length) {
    lines.push('<span class="warn">没有可分析的岗位：请先在表格勾选岗位，或当前没有可用次数。</span>');
  }
  $('compConfirmNote').innerHTML = lines.map((line) => `<div>${line}</div>`).join('');

  const startBtn = $('compStart');
  startBtn.disabled = plan.queue.length === 0;
  startBtn.textContent = plan.queue.length ? `开始分析（${plan.queue.length} 条）` : '开始分析';
  box.hidden = false;
  if (box.scrollIntoView) box.scrollIntoView({ block: 'nearest' });
}

async function startCompBatch() {
  const plan = compState.plan;
  if (!plan || !plan.queue.length) return toast('没有可分析的岗位');
  if (compState.running) return toast('已有竞争力分析在进行中');
  const st = compState.status;
  if (!st || !st.usable) return toast('没有可用的竞争分析器次数');
  const unlimited = !!(st.unlimited || Competitive.hasUnlimited(st.instances));
  const slots = Competitive.itemSlots(st.instances, plan.queue.length);
  const queue = unlimited ? plan.queue.slice(0) : plan.queue.slice(0, slots.length);
  if (!queue.length) return toast('没有可用的竞争分析器次数');

  $('compConfirm').hidden = true;
  compState.plan = null;
  compState.running = '__batch__';
  compState.batch = {
    running: true, stopped: false, stop: false, stopReason: '',
    total: queue.length, done: 0, ok: 0, fail: 0, current: '',
    queue: queue, logs: []
  };
  const b = compState.batch;
  syncCompButton();
  renderCompetitive();
  let netFailStreak = 0;
  for (let i = 0; i < queue.length; i++) {
    if (b.stop) { b.stopped = true; break; }
    const item = queue[i];
    b.current = item.encryptJobId;
    syncCompButton();
    renderCompetitive();
    let res;
    try {
      res = await analyzeOne(item.encryptJobId, slots[i]);
    } catch (error) {
      res = { ok: false, network: true, message: '分析失败：' + String((error && error.message) || error) };
    }
    b.done = i + 1;
    if (res.ok) {
      b.ok += 1;
      netFailStreak = 0;
    } else {
      b.fail += 1;
      if (res.risk) {
        b.stop = true;
        b.stopReason = res.message || 'BOSS 返回验证/风控响应，已自动停止后续';
      } else if (res.network) {
        netFailStreak += 1;
        if (netFailStreak >= COMP_NET_FAIL_STOP) {
          b.stop = true;
          b.stopReason = `连续 ${COMP_NET_FAIL_STOP} 条请求失败（可能触发风控或网络异常），已自动停止后续`;
        }
      } else {
        netFailStreak = 0;
      }
    }
    b.logs.push({ id: item.encryptJobId, title: item.title || item.encryptJobId, ok: !!res.ok, message: res.message || '' });
    if (res.stop && !b.stopReason) {
      b.stop = true;
      b.stopReason = res.message || '';
    } else if (res.stop) {
      b.stop = true;
    }
    try { await loadJobs(); } catch (error) { /* 结果已写入，下次刷新可见 */ }
    // 次数刷新降频：每 COMP_STATUS_EVERY 条才重新查一次，其余请求能省则省
    if ((i + 1) % COMP_STATUS_EVERY === 0 && i + 1 < queue.length && !b.stop) {
      await refreshCompStatusOnly();
    }
    renderCompetitive();
    if (i + 1 < queue.length && !b.stop) {
      const longPause = (i + 1) % COMP_LONG_EVERY === 0;
      const wait = longPause
        ? COMP_LONG_MIN + Math.random() * COMP_LONG_SPAN
        : COMP_GAP_MIN + Math.random() * COMP_GAP_SPAN;
      await new Promise((resolve) => setTimeout(resolve, Math.round(wait)));
    }
  }
  if (b.stop) b.stopped = true;
  b.running = false;
  b.current = '';
  compState.running = '';
  await refreshCompStatusOnly();
  try { await loadJobs(); } catch (error) { /* ignore */ }
  // 批量结束（含手动/自动停止）后清空勾选，避免工具栏按钮残留上一次的选择数量
  picked.clear();
  render();
  syncCompButton();
  renderCompetitive();
  const msg = `竞争力分析完成：成功 ${b.ok} 条${b.fail ? `，失败 ${b.fail} 条` : ''}${b.stopped ? '（已停止）' : ''}`;
  toast(msg);
}

// 只重新拉取 BOSS 已生成好的报告（report.json，不调 use、不扣次数），
// 用于校准旧记录的百分比精度 / 补刷展示口径。
async function refreshOneReport(jobId) {
  if (compState.running || compState.refreshing) return toast('有任务进行中，稍后再刷新');
  compState.refreshing = jobId;
  syncCompButton();
  renderCompetitive();
  try {
    const reply = await compCall('report', { encryptJobId: jobId });
    const reportResp = (reply && reply.reportResp) || {};
    if (Number(reportResp.code) !== 0) {
      throw new Error('读取报告失败：' + Competitive.errorText(reportResp.code, reportResp.message));
    }
    const parsed = Competitive.parseReport(reportResp.zpData);
    if (!parsed) throw new Error('报告里没有排名数据');
    const saved = await chrome.runtime.sendMessage({ action: 'setCompetitive', id: jobId, competitive: parsed });
    if (!saved || !saved.success) {
      throw new Error('没写回岗位记录：' + ((saved && (saved.reason || saved.error)) || '后台无响应'));
    }
    compState.refreshing = '';
    syncCompButton();
    toast(`已刷新（未消耗次数）：第 ${parsed.rank} / ${parsed.total} 人 · 超过 ${parsed.exceed}%`);
    await loadJobs();
    renderCompetitive();
  } catch (error) {
    compState.refreshing = '';
    syncCompButton();
    toast('刷新失败：' + ((error && error.message) || error));
    renderCompetitive();
  }
}

async function runCompetitive(jobId, button) {
  const st = compState.status;
  const job = compPickedJobs().find((item) => item.encryptJobId === jobId);
  if (!job) return toast('该岗位已不在勾选列表里，请重新勾选后刷新');
  if (!st || !st.usable) return toast('没有可用的竞争分析器次数');
  if (compState.running) return toast('正在分析另一条，请稍候');
  const unlimited = !!(st.unlimited || Competitive.hasUnlimited(st.instances));
  const slots = Competitive.itemSlots(st.instances, 1);
  if (!unlimited && !slots.length) return toast('没有可用的竞争分析器次数');
  compState.running = jobId;
  syncCompButton();
  if (button) {
    button.disabled = true;
    button.textContent = '分析中…';
  }
  try {
    const res = await analyzeOne(jobId, slots[0]);
    if (!res.ok) {
      compState.running = '';
      syncCompButton();
      toast(res.message);
      await openCompetitive(true);
      return;
    }
    const parsed = res.parsed;
    compState.running = '';
    syncCompButton();
    toast(`已抓取：第 ${parsed.rank} / ${parsed.total} 人 · 超过 ${parsed.exceed}% 竞争者`);
    await loadJobs();
    await openCompetitive(true);
  } catch (error) {
    compState.running = '';
    syncCompButton();
    toast('分析失败：' + ((error && error.message) || error));
    renderCompetitive();
  }
}

// ---- 打招呼：开页面 + 代点 + 记录 ----
// 边界：单条自动，批量人工。
// 单条是「人已经在数据页逐条点了一次」，意图明确、一次点击对应一次发送、间隔由人控制，
// 代点只是省掉在详情页再找一次按钮。批量连续脚本点击才是风控最认的特征，
// 2026-12-11 那次 24 小时限制就是这类行为的结果，所以批量一定要留人工确认。

async function greetJob(button) {
  const id = button.dataset.greet;
  const job = jobs.find((item) => String(item.id) === id);
  if (!job) return toast('记录已不存在，请刷新后重试');
  if (!job.url) return toast('这条记录没有岗位链接，无法打开');

  button.disabled = true;
  try {
    const stored = await chrome.storage.local.get(['greetTemplate', 'greetTasks']);
    const template = typeof stored.greetTemplate === 'string' ? stored.greetTemplate : '';
    const text = Greet.buildMessage(job, profile, template);

    const now = Date.now();
    const tasks = stored.greetTasks && typeof stored.greetTasks === 'object' ? stored.greetTasks : {};
    for (const key of Object.keys(tasks)) {
      if (!tasks[key] || now - (tasks[key].at || 0) > 5 * 60 * 1000) delete tasks[key];
    }
    // company/title 只为侧边栏控制台那三行日志服务：批量日志带公司名，
    // 单条若只有 jobId，一轮几十行全是数字，人在面板上分不清谁是谁
    tasks[id] = { text: text, at: now, closeOnDone: true, company: job.company || '', title: job.title || '' };

    // 先落 storage 再开标签页。反过来的话页面可能比任务先到，那一趟就白开了。
    // 注意这里**不写 greeted**：还没发出去。等页面确认发出后会回 greetDone，
    // 由后台落库，storage 变更会把图标刷绿。
    await chrome.storage.local.set({ greetTasks: tasks });

    button.title = '已打开岗位页，正在自动点「立即沟通」';

    // 岗位页必须开在当前窗口：无痕里点「打招呼」却在普通窗口打开，
    // 用的就是另一个账号的登录态，话术会发错人。
    const opened = await openInThisWindow(job.url, { active: true });

    // 登记这个 tabId：后台收到 greetDone 后据此关掉它。
    // 不能按 URL 关——用户自己开着的岗位页和扩展开的页面地址一模一样，
    // 只有「我开的这个 id」才是可以动的。
    if (opened && opened.tab && opened.tab.id !== null && opened.tab.id !== undefined) {
      const saved = await chrome.storage.local.get('greetTabs');
      const owned = saved.greetTabs && typeof saved.greetTabs === 'object' ? saved.greetTabs : {};
      for (const key of Object.keys(owned)) {
        if (now - (owned[key].at || 0) > 10 * 60 * 1000) delete owned[key];
      }
      owned[opened.tab.id] = { jobId: id, at: now };
      await chrome.storage.local.set({ greetTabs: owned });
    }

    toast('已打开岗位页：自动点「立即沟通」，发出后这一行变绿，页面会自动关闭');
  } catch (error) {
    toast('打开失败：' + ((error && error.message) || error));
  } finally {
    button.disabled = false;
  }
}

// ---- 批量沟通（B 档）----

function syncCompButton() {
  const btn = $('btnCompetitive');
  if (!btn) return;
  const n = picked.size;
  const withComp = jobs.filter((job) => job.competitive && job.competitive.total).length;
  const running = !!compState.running;
  const b = compState.batch;
  const progress = running && b && b.total ? ` ${Math.min(b.done, b.total)}/${b.total}` : '';
  btn.disabled = n === 0 || running || compState.loading || !!compState.refreshing;
  btn.textContent = running
    ? `竞争力分析中${progress}…`
    : (n === 0 ? '竞争力分析' : `竞争力分析（${n}）`);
  btn.title = n === 0
    ? '先勾选岗位：对勾选的岗位批量抓取竞争力分析排名百分比（每条消耗 1 次竞争分析器次数）'
    : `对勾选的 ${n} 个岗位批量抓取竞争力分析排名百分比（每条约消耗 1 次竞争分析器次数）`
      + (withComp > 0 ? `；已抓取 ${withComp} 条` : '');
}

function syncApplyButton() {
  const btn = $('btnApply');
  if (!btn) return;
  const n = picked.size;
  btn.disabled = n === 0;
  btn.textContent = n === 0 ? '批量沟通' : `批量沟通（${n}）`;
  btn.title = n === 0
    ? '先勾选岗位。扩展会逐条打开岗位页，随机停留十几秒后自动发送招呼语'
    : `逐条打开这 ${n} 个岗位并自动发送：每条先随机停留 18–45 秒再点「立即沟通」，全程不用你操作`;

  // 批量删除与批量沟通、批量打分共用同一份勾选
  const del = $('btnBatchDel');
  if (del) {
    const label = n === 0 ? '批量删除' : `批量删除（${n}）`;
    del.disabled = n === 0;
    resetTwoClick(del, label);
  }
}

function togglePick(id, on) {
  const key = String(id || '');
  if (!key) return;
  if (on) picked.add(key);
  else picked.delete(key);
  cancelCompConfirm();
  render();
  // 打分确认区开着的时候，勾选就是它的范围，必须跟着重算条数
  if ($('bulkBox').dataset.open === '1') renderBulk(bulkTask);
}

async function openApplyConfirm() {
  if (picked.size === 0) return toast('先勾选要沟通的岗位');
  try {
    const preview = await chrome.runtime.sendMessage({ action: 'applyPreview', ids: Array.from(picked) });
    if (!preview || !preview.success) return toast((preview && preview.reason) || '读取失败');
    if (preview.running) return toast('已有批量沟通在进行中，先在上方结束它');

    applyPreview = preview;
    const box = $('applyConfirm');
    box.hidden = false;
    $('applyConfirmTitle').textContent = `批量沟通 · 已勾选 ${picked.size} 个岗位`;

    const skipList = preview.skipped.slice(0, 4).map((item) => {
      const label = SKIP_REASON[item.reason] || item.reason;
      const name = item.company || item.title || item.id || '（无标题）';
      return `<div>· ${escapeHtml(name)}（${escapeHtml(label)}）</div>`;
    });
    if (preview.skipped.length > 4) skipList.push(`<div>· 另有 ${preview.skipped.length - 4} 条被跳过</div>`);

    $('applyConfirmMeta').textContent = `实际待处理 ${preview.queue.length} 条`;

    const notes = [];
    if (skipList.length) notes.push(`<div>已自动跳过 ${preview.skipped.length} 条：</div>${skipList.join('')}`);
    notes.push('<div>每一页会打开岗位详情，<b>随机停留 18–45 秒后自动点「立即沟通」</b>，然后自己翻下一条。BOSS 发出的是你在【设置打招呼语】里配的内容。</div>');
    notes.push('<div class="warn">全程不需要你操作。想停就点页面顶部的【暂停】，想放弃这条点【跳过这条】。</div>');
    notes.push('<div>不设每日上限，队列会一直跑到完；每条都由扩展自动发送，你不用留在页面前，随时可「暂停」或「结束」。</div>');
    $('applyConfirmNote').innerHTML = notes.join('');

    const startBtn = $('applyStart');
    startBtn.textContent = `开始自动发送（${preview.queue.length} 条）`;
    startBtn.disabled = preview.queue.length === 0;
    if (preview.queue.length === 0) {
      $('applyConfirmNote').innerHTML += '<div class="warn">勾选的岗位都已被跳过，没有可处理的项。</div>';
    }
  } catch (error) {
    toast('准备失败：' + ((error && error.message) || error));
  }
}

const SKIP_REASON = {
  'dup-company': '今天已沟通过这家',
  already: '这个岗位联系过',
  closed: '岗位已关闭',
  'no-url': '缺岗位链接',
  'no-id': '记录不完整'
};

async function startApply() {
  if (!applyPreview || applyPreview.queue.length === 0) return toast('没有可处理的岗位');
  const btn = $('applyStart');
  btn.disabled = true;
  try {
    const stored = await chrome.storage.local.get(['greetTemplate']);
    const template = typeof stored.greetTemplate === 'string' ? stored.greetTemplate : '';
    const byId = jobs.reduce((acc, job) => {
      acc[String(job.id)] = job;
      return acc;
    }, {});

    const items = applyPreview.queue.map((entry) => ({
      id: entry.id,
      url: entry.url,
      company: entry.company,
      title: entry.title,
      // 话术在页面侧生成：Greet 依赖画像与模板，后台不重复实现一份
      text: Greet.buildMessage(byId[entry.id] || entry, profile, template)
    }));

    // 队列标签页要开在当前窗口，否则无痕里会开到普通窗口去
    let windowId = null;
    try {
      const win = await chrome.windows.getCurrent();
      windowId = win && win.id;
    } catch (error) {
      windowId = null;
    }

    const reply = await chrome.runtime.sendMessage({ action: 'applyStart', items: items, windowId: windowId });
    if (!reply || !reply.success) {
      btn.disabled = false;
      return toast((reply && reply.reason) || '启动失败');
    }
    $('applyConfirm').hidden = true;
    picked.clear();
    cancelCompConfirm();
    render();
    await refreshApplyState();
    toast('已开始，会自动逐条发送；每条随机停留一段时间再点发送');
  } catch (error) {
    btn.disabled = false;
    toast('启动失败：' + ((error && error.message) || error));
  }
}

function exportApplyList() {
  if (!applyPreview) return;
  const lines = ['岗位,公司,链接,状态'];
  applyPreview.queue.forEach((item) => {
    lines.push([item.title, item.company, item.url, '待沟通'].map((v) => `"${String(v || '').replace(/"/g, '""')}"`).join(','));
  });
  applyPreview.skipped.forEach((item) => {
    lines.push([item.title || '', item.company || '', '', SKIP_REASON[item.reason] || item.reason]
      .map((v) => `"${String(v || '').replace(/"/g, '""')}"`).join(','));
  });
  download('\uFEFF' + lines.join('\r\n'), `待沟通清单_${stamp()}.csv`, 'text/csv;charset=utf-8');
}

function paintApply(task) {
  applyTask = ApplyQueue.normalizeTask(task);
  const box = $('applyBox');
  if (!box) return;
  const t = applyTask;

  if (!t.id || t.status === 'idle') {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  const s = ApplyQueue.summarize(t);

  const running = t.status === 'waiting' || t.status === 'running';
  $('applyTitle').textContent = t.status === 'done' ? '批量沟通已完成' : '批量沟通';
  $('applyMeta').textContent = `${s.done}/${s.total} · 已发送 ${s.greeted} · 跳过 ${s.skipped} · 失败 ${s.failed}`;
  $('applyFill').style.width = s.percent + '%';
  $('applyTrack').classList.toggle('paused', t.status === 'paused');

  $('applyPause').hidden = !running;
  $('applyResume').hidden = t.status !== 'paused';
  $('applyAbort').hidden = t.status === 'done';
  $('applyClose').hidden = t.status !== 'done';

  const notes = [];
  if (t.status === 'waiting') {
    notes.push('<div>正在自动发送：当前这一条会在详情页随机停留一段时间再点「立即沟通」，发完自动翻下一条。</div>');
    notes.push('<div>想停就点页面顶部【暂停】，想放弃这条点【跳过这条】；全程不用你操作。</div>');
  }
  else if (t.status === 'paused') notes.push(`<div class="warn">已暂停：${escapeHtml(t.pauseReason || '未知原因')}</div>`);
  else if (t.status === 'done') {
    notes.push(`<div>本轮结束：发送 ${s.greeted} 条，跳过 ${s.skipped} 条，失败 ${s.failed} 条。</div>`);
    // 队列页在最后一条处理完就被关掉了，这里明说一下，免得以为页面崩了
    notes.push('<div>队列标签页已自动关闭。</div>');
  }

  const failedIds = Object.keys(t.result).filter((id) => t.result[id].status === 'failed');
  if (failedIds.length) notes.push(`<div>有 ${failedIds.length} 条没成功，可单独重试或稍后再说。</div>`);
  $('applyNote').innerHTML = notes.join('');
}

async function refreshApplyState() {
  try {
    const reply = await chrome.runtime.sendMessage({ action: 'applyStatus' });
    if (reply && reply.success) paintApply(reply.task);
  } catch (error) {
    // 后台没起来就保持原样
  }
}

// ---- 备份与恢复 ----
// 「下载 JSON/CSV」是给人看的数据表导出；「导出备份」是能原样恢复的快照。
// 两者分开是因为语义不同：前者的内容是筛选排序后的结果，后者必须是 storage 里的全量。

function formatKb(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return Math.round(n / 1024) + ' KB';
  return (n / 1024 / 1024).toFixed(1) + ' MB';
}

function formatTime(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function profileBrief(target) {
  if (!target || !Array.isArray(target.titles) || !target.titles.length) return '未填';
  const bits = [target.titles.slice(0, 2).join(' / ')];
  if (target.city) bits.push(target.city);
  if (target.salaryMin || target.salaryMax) bits.push(`${target.salaryMin || '?'}-${target.salaryMax || '?'}K`);
  return bits.join(' · ');
}

async function exportBackup() {
  const btn = $('btnBackup');
  if (btn.disabled) return;
  btn.disabled = true;
  try {
    // 从 storage 读全量，而不是用内存里的 jobs：内存里那份可能只是当前筛选/已加载的部分
    const data = await chrome.storage.local.get([
      STORAGE_KEY, SCORES_KEY, PROFILE_KEY, PROFILE_VERSION_KEY, 'favorites'
    ]);
    const backup = Backup.buildBackup({
      jobs: data[STORAGE_KEY],
      scores: data[SCORES_KEY],
      profile: data[PROFILE_KEY],
      profileVersion: data[PROFILE_VERSION_KEY],
      favorites: data.favorites,
      extension: chrome.runtime.getManifest().version
    });
    if (!backup.counts.jobs) {
      toast('还没有岗位数据，无需备份');
      return;
    }
    const text = JSON.stringify(backup);
    download(text, `boss_backup_${stamp()}.json`, 'application/json;charset=utf-8');
    const favBit = backup.counts.favorites ? `、${backup.counts.favorites} 条收藏` : '';
    toast(`已备份 ${backup.counts.jobs} 条岗位、${backup.counts.scores} 条评分${favBit}（${formatKb(new Blob([text]).size)}）`);
  } catch (error) {
    toast('备份失败：' + ((error && error.message) || error));
  } finally {
    btn.disabled = false;
  }
}

function openRestorePicker() {
  const input = $('backupFile');
  // 先清空 value，否则连着选同一个文件不会再触发 change
  input.value = '';
  input.click();
}

async function onBackupPicked(event) {
  const file = event.target.files && event.target.files[0];
  if (!file) return;
  let text;
  try {
    text = await file.text();
  } catch (error) {
    return toast('读取文件失败：' + ((error && error.message) || error));
  }

  const parsed = Backup.parseBackup(text);
  if (!parsed.ok) {
    // 选错文件的概率很高，报错要说清「这份文件为什么不能用」，而不是甩一句 invalid
    toast('这不是可用的备份：' + parsed.error);
    pendingBackup = null;
    $('restoreBox').hidden = true;
    return;
  }

  pendingBackup = parsed;
  pendingBackup.fileName = file.name;
  pendingBackup.fileSize = file.size;
  $('restoreMode').value = 'merge';
  $('restoreBox').hidden = false;
  renderRestore();
  $('restoreBox').scrollIntoView({ block: 'nearest' });
}

function discardRestore() {
  pendingBackup = null;
  $('restoreBox').hidden = true;
  $('backupFile').value = '';
}

function renderRestore() {
  if (!pendingBackup) return;
  const mode = $('restoreMode').value === 'replace' ? 'replace' : 'merge';
  const plan = Backup.planRestore(pendingBackup.backup, {
    jobs: jobs, scores: scores, profile: profile, profileVersion: profileVersion, favorites: favMap
  }, mode);
  const quota = Backup.quotaCheck(plan);

  const head = [pendingBackup.fileName, formatKb(pendingBackup.fileSize)];
  if (pendingBackup.summary.exportedAt) head.push('备份于 ' + formatTime(pendingBackup.summary.exportedAt));
  $('restoreMeta').textContent = head.join(' · ');

  const lines = [];
  const summary = pendingBackup.summary;
  const content = [`岗位 ${summary.jobs} 条`];
  if (summary.withDetail) content.push(`含详情 ${summary.withDetail}`);
  if (summary.scores) {
    content.push(`评分 ${summary.scores} 条${summary.aiScores ? `（AI 精判 ${summary.aiScores}）` : ''}`);
  }
  // 备份里一条收藏都没有也值得说一句：用户会拿它判断"这个文件够不够新"
  content.push(summary.hasFavorites ? `收藏 ${summary.favorites} 条` : '不含收藏');
  content.push(`画像：${profileBrief(summary.profile)}`);
  lines.push({ text: '备份内容：' + content.join(' · ') });

  if (pendingBackup.kind === 'jobs-only') {
    lines.push({ text: '这份文件来自「下载 JSON」，只有岗位，不含评分与画像。', tone: 'warn' });
  }

  if (mode === 'replace') {
    lines.push({
      text: `将替换为 ${plan.stats.jobs} 条岗位，现有 ${plan.stats.removed} 条会被移除` +
        (plan.stats.scores ? `，评分整体替换为 ${plan.stats.scores} 条` : '') +
        (plan.favorites ? `，收藏替换为 ${plan.stats.favorites} 条` : '')
    });
  } else {
    const effort = [`新增 ${plan.stats.added} 条`, `更新 ${plan.stats.updated} 条`];
    if (plan.stats.kept) effort.push(`保留本地 ${plan.stats.kept} 条`);
    const scoreBit = plan.stats.scores
      ? `；导入 ${plan.stats.scores} 条评分${plan.stats.ai ? `（含 AI 精判 ${plan.stats.ai}）` : ''}`
      : '';
    // 收藏只在真有新增时才提，否则每份备份都多一句"收藏 +0 条"
    const favBit = plan.stats.favAdded ? `；收藏 +${plan.stats.favAdded} 条` : '';
    lines.push({
      text: `合并后共 ${plan.stats.jobs} 条：${effort.join('、')}${scoreBit}${favBit}`
    });
  }

  if (plan.profileSource === 'backup') {
    lines.push({
      text: mode === 'replace'
        ? `画像将回退到备份时的版本（v${plan.profileVersion}）`
        : `当前没有画像，将采用备份里的画像（v${plan.profileVersion}）`
    });
  }

  for (const warning of plan.warnings) lines.push({ text: warning, tone: 'warn' });

  if (quota.ok) {
    lines.push({ text: `恢复后约占本地存储 ${formatKb(quota.bytes)} / ${formatKb(quota.quota)}` });
  } else {
    lines.push({
      text: `恢复后约 ${formatKb(quota.bytes)}，超过本地存储上限 ${formatKb(quota.quota)}，无法写入。请先删掉一些岗位或只保留部分数据。`,
      tone: 'warn'
    });
  }

  $('restoreNote').innerHTML = lines
    .map((line) => `<div${line.tone === 'warn' ? ' class="warn"' : ''}>${escapeHtml(line.text)}</div>`)
    .join('');

  const confirmBtn = $('restoreConfirm');
  confirmBtn.disabled = !quota.ok;
  // 覆盖是危险动作：换成和「清空数据」同一套红底样式，别只靠文案提醒
  const dangerous = mode === 'replace';
  confirmBtn.textContent = dangerous ? '覆盖并恢复' : '确认恢复';
  confirmBtn.classList.toggle('danger', dangerous);
  confirmBtn.classList.toggle('primary', !dangerous);
}

/**
 * 清空与恢复之前都要先停掉批量打分。
 * 队列每批都会把整份 scores 写回 storage，放着不管的话，
 * 用户刚恢复的数据可能被它按旧 jobs 覆盖掉——这是静默的数据损坏，事后很难发现。
 */
async function pauseBulkIfRunning() {
  try {
    const stored = await chrome.storage.local.get(QUEUE_KEY);
    const task = ScoreQueue.normalizeTask(stored[QUEUE_KEY]);
    if (task.status !== 'running') return false;
    await chrome.runtime.sendMessage({ action: 'scoreQueuePause' });
    return true;
  } catch (error) {
    return false;
  }
}

async function doRestore() {
  if (!pendingBackup) return;
  const mode = $('restoreMode').value === 'replace' ? 'replace' : 'merge';
  // 重新算一次：从选文件到点确认之间，岗位可能被采集或删除过
  const plan = Backup.planRestore(pendingBackup.backup, {
    jobs: jobs, scores: scores, profile: profile, profileVersion: profileVersion, favorites: favMap
  }, mode);
  if (!plan.ok) return toast('恢复失败：' + plan.error);
  if (!Backup.quotaCheck(plan).ok) return toast('恢复失败：数据超过本地存储上限');

  const btn = $('restoreConfirm');
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = '恢复中…';
  try {
    // 批量打分正在跑就先暂停，理由见 pauseBulkIfRunning
    const paused = await pauseBulkIfRunning();

    const payload = { [STORAGE_KEY]: plan.jobs, [SCORES_KEY]: plan.scores };
    if (plan.profile) {
      payload[PROFILE_KEY] = plan.profile;
      payload[PROFILE_VERSION_KEY] = plan.profileVersion;
    }
    // favorites 为 null 表示"备份里没这个字段"，此时不写，本地收藏原样留着
    if (plan.favorites) payload.favorites = plan.favorites;
    await chrome.storage.local.set(payload);

    discardRestore();
    // storage.onChanged 也会把 favMap 刷一遍，但那个事件和 set 的 resolve 顺序没有保证；
    // 显式读一次，星标不会在恢复后短暂显示成"未收藏"
    await loadFavorites();
    await loadJobs();
    const bits = [`已恢复 ${plan.stats.jobs} 条岗位`];
    if (plan.stats.scores) bits.push(`${plan.stats.scores} 条评分`);
    if (plan.stats.favAdded) bits.push(`新增 ${plan.stats.favAdded} 条收藏`);
    if (paused) bits.push('批量打分已暂停');
    toast(bits.join('，'));
  } catch (error) {
    toast('恢复失败：' + ((error && error.message) || error));
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
}

document.addEventListener('DOMContentLoaded', () => {
  // 首屏主题已由 head 里的内联脚本定好，这里只补按钮文案和交互
  applyTheme(currentTheme());
  $('themeBtn').addEventListener('click', () => setTheme(currentTheme() === 'dark' ? 'light' : 'dark'));
  $('profileBtn').addEventListener('click', () => {
    openInThisWindow(chrome.runtime.getURL('options.html'));
  });

  // 侧边栏切换主题时，这个标签页跟着变
  window.addEventListener('storage', (event) => {
    if (event.key === THEME_KEY && event.newValue) applyTheme(event.newValue);
  });

  // 筛选：搜索防抖 120ms，地区下拉即时生效；两者叠加后重新铺瀑布流
  let searchTimer = null;
  $('filterSearch').addEventListener('input', (event) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      searchTerm = event.target.value.trim().toLowerCase();
      loaded = LOAD_STEP;
      render();
    }, 120);
  });
  // 地区：多选面板，点选项即时生效且面板不收起，方便连选几个区县
  $('areaBtn').addEventListener('click', (event) => {
    event.stopPropagation();
    if ($('areaPanel').hidden) openAreaPanel();
    else closeAreaPanel();
  });
  $('areaClear').addEventListener('click', (event) => {
    event.stopPropagation();
    if (!areaFilter.size) {
      closeAreaPanel();
      return;
    }
    areaFilter.clear();
    renderAreaOptions();
    loaded = LOAD_STEP;
    render();
  });
  $('areaPanel').addEventListener('click', (event) => {
    // 面板内点击不冒到 document，否则刚点开就被「点外面关闭」收走
    event.stopPropagation();
    const item = event.target.closest('[data-area]');
    if (!item) return;
    const area = item.getAttribute('data-area');
    if (areaFilter.has(area)) areaFilter.delete(area);
    else areaFilter.add(area);
    renderAreaOptions();
    loaded = LOAD_STEP;
    render();
  });
  // 行业：按钮展开二级面板；左栏只是切换要看哪一组，点「整组 / 叶子 / 未标注」切换选中
  $('industryBtn').addEventListener('click', (event) => {
    event.stopPropagation();
    if ($('industryPanel').hidden) openIndustryPanel();
    else closeIndustryPanel();
  });
  $('industryClear').addEventListener('click', (event) => {
    event.stopPropagation();
    if (industryPicked.size) clearIndustry();
    else closeIndustryPanel();
  });
  $('industryPanel').addEventListener('click', (event) => {
    // 面板内点击不冒到 document，否则刚点开就被「点外面关闭」收走
    event.stopPropagation();
    const whole = event.target.closest('[data-whole]');
    if (whole) {
      toggleIndustry(groupToken(whole.getAttribute('data-whole')));
      return;
    }
    const leaf = event.target.closest('[data-leaf]');
    if (leaf) {
      toggleIndustry(leaf.getAttribute('data-leaf'));
      return;
    }
    if (event.target.closest('[data-missing]')) {
      toggleIndustry(INDUSTRY_NONE);
      return;
    }
    const rail = event.target.closest('[data-rail]');
    if (rail) {
      industryActive = rail.getAttribute('data-rail');
      renderIndustryPanel(industryIndex());
    }
  });
  document.addEventListener('click', (event) => {
    if (!$('industryPanel').hidden && !$('industryWrap').contains(event.target)) closeIndustryPanel();
    if (!$('areaPanel').hidden && !$('areaWrap').contains(event.target)) closeAreaPanel();
    if (!$('timePanel').hidden && !$('timeWrap').contains(event.target)) closeTimePanel();
    if (!$('salaryPanel').hidden && !$('salaryWrap').contains(event.target)) closeSalaryPanel();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    closeIndustryPanel();
    closeAreaPanel();
    closeTimePanel();
    closeSalaryPanel();
  });
  $('salaryBtn').addEventListener('click', (event) => {
    event.stopPropagation();
    if ($('salaryPanel').hidden) openSalaryPanel();
    else closeSalaryPanel();
  });
  $('salaryPanel').addEventListener('click', (event) => event.stopPropagation());
  const onSalaryInput = () => {
    salaryFrom = $('salaryFrom').value.trim();
    salaryTo = $('salaryTo').value.trim();
    commitSalaryFilter();
  };
  $('salaryFrom').addEventListener('change', onSalaryInput);
  $('salaryTo').addEventListener('change', onSalaryInput);
  $('salaryPresets').addEventListener('click', (event) => {
    const chip = event.target.closest('[data-salary]');
    if (!chip) return;
    const key = chip.getAttribute('data-salary');
    // 再点一次同一档位 = 取消
    if (salaryPresetKey(salaryBoundsOf(salaryFrom, salaryTo)) === key) {
      salaryFrom = '';
      salaryTo = '';
    } else {
      const preset = SALARY_PRESETS[key];
      salaryFrom = preset.from == null ? '' : String(preset.from);
      salaryTo = preset.to == null ? '' : String(preset.to);
    }
    $('salaryFrom').value = salaryFrom;
    $('salaryTo').value = salaryTo;
    commitSalaryFilter();
  });
  $('salaryClear').addEventListener('click', (event) => {
    event.stopPropagation();
    if (!salaryBoundsOf(salaryFrom, salaryTo)) {
      closeSalaryPanel();
      return;
    }
    salaryFrom = '';
    salaryTo = '';
    $('salaryFrom').value = '';
    $('salaryTo').value = '';
    commitSalaryFilter();
  });
  $('timeBtn').addEventListener('click', (event) => {
    event.stopPropagation();
    if ($('timePanel').hidden) openTimePanel();
    else closeTimePanel();
  });
  $('timePanel').addEventListener('click', (event) => event.stopPropagation());
  $('timeField').addEventListener('change', (event) => {
    timeField = event.target.value;
    commitTimeFilter();
  });
  $('timePresets').addEventListener('click', (event) => {
    const chip = event.target.closest('[data-range]');
    if (!chip) return;
    const range = chip.getAttribute('data-range');
    // 再点一次同一个档位 = 取消
    timeRange = timeRange === range ? '' : range;
    timeFrom = '';
    timeTo = '';
    $('timeFrom').value = '';
    $('timeTo').value = '';
    commitTimeFilter();
  });
  const onTimeDateChange = () => {
    timeFrom = $('timeFrom').value || '';
    timeTo = $('timeTo').value || '';
    timeRange = (timeFrom || timeTo) ? 'custom' : '';
    commitTimeFilter();
  };
  $('timeFrom').addEventListener('change', onTimeDateChange);
  $('timeTo').addEventListener('change', onTimeDateChange);
  $('timeClear').addEventListener('click', (event) => {
    event.stopPropagation();
    if (!timeRange && !timeFrom && !timeTo) {
      closeTimePanel();
      return;
    }
    timeRange = '';
    timeFrom = '';
    timeTo = '';
    $('timeFrom').value = '';
    $('timeTo').value = '';
    commitTimeFilter();
  });
  $('filterScore').addEventListener('change', (event) => {
    scoreFilter = event.target.value;
    loaded = LOAD_STEP;
    render();
  });
  $('filterComp').addEventListener('change', (event) => {
    compFilter = event.target.value;
    loaded = LOAD_STEP;
    render();
  });
  $('filterFav').addEventListener('change', (event) => {
    favFilter = event.target.value;
    loaded = LOAD_STEP;
    render();
  });
  $('filterContact').addEventListener('change', (event) => {
    contactFilter = event.target.value;
    loaded = LOAD_STEP;
    render();
  });
  $('filterOffline').addEventListener('change', (event) => {
    offlineFilter = event.target.value;
    timeOfflineAuto = false;
    loaded = LOAD_STEP;
    render();
  });
  $('filterReset').addEventListener('click', () => {
    clearTimeout(searchTimer);
    searchTerm = '';
    areaFilter.clear();
    industryPicked.clear();
    scoreFilter = '';
    compFilter = '';
    favFilter = '';
    contactFilter = '';
    offlineFilter = '';
    timeField = 'crawlTime';
    timeRange = '';
    timeFrom = '';
    timeTo = '';
    timeOfflineAuto = false;
    salaryFrom = '';
    salaryTo = '';
    closeIndustryPanel();
    closeAreaPanel();
    closeTimePanel();
    closeSalaryPanel();
    $('filterSearch').value = '';
    $('filterScore').value = '';
    $('filterComp').value = '';
    $('filterFav').value = '';
    $('filterContact').value = '';
    $('filterOffline').value = '';
    $('timeField').value = 'crawlTime';
    $('timeFrom').value = '';
    $('timeTo').value = '';
    $('salaryFrom').value = '';
    $('salaryTo').value = '';
    loaded = LOAD_STEP;
    renderAreaOptions();
    renderIndustryUI();
    render();
    toast('已清除筛选');
  });

  loadJobs()
    .then(() => {
      syncValidateState();
      scheduleValidateRollover();
    })
    .catch((error) => toast('读取失败：' + ((error && error.message) || error)));
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) renderValidateButton();
  });
  // 上次没跑完的批量沟通会在这里恢复成可见的进度条
  refreshApplyState();
  // 上次没跑完的任务（可能浏览器重开过）在这里接着显示进度
  syncBulk();
  loadProviderMeta();

  $('btnJson').addEventListener('click', () => {
    const rows = sortedJobs();
    download(JSON.stringify(rows, null, 2), `boss_jobs_${stamp()}.json`, 'application/json;charset=utf-8');
    toast(`已导出 ${rows.length} 条 JSON${sortKey ? `（${sortLabel()}）` : ''}`);
  });

  $('btnCsv').addEventListener('click', () => {
    const rows = sortedJobs();
    download(toCsv(rows), `boss_jobs_${stamp()}.csv`, 'text/csv;charset=utf-8');
    toast(`已导出 ${rows.length} 条 CSV${sortKey ? `（${sortLabel()}）` : ''}`);
  });

  $('btnCopy').addEventListener('click', async () => {
    const ok = await copyText(JSON.stringify(sortedJobs(), null, 2));
    toast(ok ? '已复制全部岗位 JSON 到剪贴板' : '复制失败，请改用下载');
  });

  // 表头排序：升序 → 降序 → 取消；换排序回到第 1 页
  $('tableWrap').addEventListener('click', async (event) => {
    const th = event.target.closest('th[data-key]');
    if (th) {
      const key = th.dataset.key;
      if (sortKey !== key) {
        sortKey = key;
        sortDir = DESC_FIRST.has(key) ? 'desc' : 'asc';
      } else if (sortDir === (DESC_FIRST.has(key) ? 'desc' : 'asc')) {
        sortDir = DESC_FIRST.has(key) ? 'asc' : 'desc';
      } else {
        sortKey = '';
        sortDir = '';
      }
      loaded = LOAD_STEP;
      render();
      scrollToTable();
      return;
    }

    const moreButton = event.target.closest('#loadMoreBtn');
    if (moreButton) return loadMore();

    // 勾选：不能冒泡到行上，否则勾一条就把侧边栏详情也打开了
    const pickAll = event.target.closest('#pickAll');
    if (pickAll) {
      const rows = filtered.slice(0, loaded);
      const on = event.target.checked;
      rows.forEach((job) => {
        if (on) picked.add(String(job.id));
        else picked.delete(String(job.id));
      });
      cancelCompConfirm();
      render();
      if ($('bulkBox').dataset.open === '1') renderBulk(bulkTask);
      return;
    }
    const pickBox = event.target.closest('input[data-pick]');
    if (pickBox) return togglePick(event.target.dataset.pick, event.target.checked);

    // AI 单条精判：按钮自己处理，不冒泡到行去开详情
    const aiTrigger = event.target.closest('button[data-ai]');
    if (aiTrigger) return aiScoreOne(aiTrigger);

    // 打招呼：开岗位页并填话术（不发送），同样不冒泡到行
    const greetTrigger = event.target.closest('button[data-greet]');
    if (greetTrigger) return greetJob(greetTrigger);

    // 复制单条 JSON：图标按钮自己处理，不会冒泡到行去开详情
    const copyTrigger = event.target.closest('button[data-copy]');
    if (copyTrigger) {
      const id = copyTrigger.dataset.copy;
      const job = jobs.find((item) => String(item.id) === id);
      if (!job) return toast('记录已不存在，请刷新后重试');
      const ok = await copyText(JSON.stringify(job, null, 2));
      const title = String(job.title || '').slice(0, 20);
      return toast(ok ? `已复制「${title}」的 JSON 到剪贴板` : '复制失败，请改用下载');
    }

    // 删除：第一次点变「确认删除」，3.5 秒内再点才真的删
    const delTrigger = event.target.closest('button[data-del]');
    if (delTrigger) return armDelete(delTrigger);

    // 点整行在侧边栏看详情；正在选文字时不抢交互
    const row = event.target.closest('tr[data-row]');
    if (row) {
      if (window.getSelection && String(window.getSelection())) return;
      const id = row.dataset.row;
      const job = jobs.find((item) => String(item.id) === id);
      if (!job) return toast('记录已不存在，请刷新后重试');
      return openDetail(job);
    }
  });

  // 滚到底自动续传。用 document 的滚动高度判断，表格再长也不用 IntersectionObserver
  window.addEventListener(
    'scroll',
    () => {
      if (loaded >= filtered.length) return;
      if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 320) loadMore();
    },
    { passive: true }
  );

  $('btnReload').addEventListener('click', () => {
    loadJobs().then(() => toast('已刷新'));
  });

  // ---- 批量 AI 打分 ----
  // ---- 批量沟通 ----
  $('btnApply').addEventListener('click', openApplyConfirm);

  // 批量删除：删勾选的记录（后台连带清掉对应评分与收藏），两击确认防误点
  $('btnBatchDel').addEventListener('click', () => {
    const btn = $('btnBatchDel');
    const ids = Array.from(picked);
    if (ids.length === 0) return toast('先勾选要删除的岗位');
    const label = `批量删除（${ids.length}）`;
    armTwoClick(
      btn,
      label,
      `确认删除勾选的 ${ids.length} 条？再点一次`,
      async () => {
        btn.disabled = true;
        try {
          const result = await chrome.runtime.sendMessage({ action: 'deleteJobs', ids: ids });
          if (!result || !result.success) throw new Error((result && result.error) || '后台无响应');
          picked.clear();
          cancelCompConfirm();
          await loadJobs();
          toast(`已删除 ${result.removed} 条，剩 ${result.total} 条（评分与收藏已一并清理）`);
        } catch (error) {
          toast('批量删除失败：' + ((error && error.message) || error));
          btn.disabled = false;
          resetTwoClick(btn, label);
        }
      },
      4000
    );
  });
  $('applyCancel').addEventListener('click', () => {
    $('applyConfirm').hidden = true;
  });
  $('applyExportList').addEventListener('click', exportApplyList);
  $('applyStart').addEventListener('click', startApply);

  $('applyPause').addEventListener('click', async () => {
    const reply = await chrome.runtime.sendMessage({ action: 'applyPause' });
    paintApply(reply && reply.task);
    toast('已暂停，回数据页可以继续');
  });

  $('applyResume').addEventListener('click', async () => {
    let windowId = null;
    try {
      const win = await chrome.windows.getCurrent();
      windowId = win && win.id;
    } catch (error) {
      windowId = null;
    }
    const reply = await chrome.runtime.sendMessage({ action: 'applyResume', windowId: windowId });
    if (!reply || !reply.success) return toast((reply && reply.reason) || '继续失败');
    paintApply(reply.task);
  });

  // 放弃会让已发出去的记录留在 greeted 里，用于"别重复骚扰同一家"，
  // 所以这里不是清空数据，只是结束本轮的排队
  $('applyAbort').addEventListener('click', () => {
    armTwoClick($('applyAbort'), '放弃', '确认放弃？', async () => {
      const reply = await chrome.runtime.sendMessage({ action: 'applyReset' });
      paintApply(reply && reply.task);
      resetTwoClick($('applyAbort'), '放弃');
      toast('已放弃本轮');
    });
  });

  // 完成后的「关闭」：只把已结束的任务清成 idle，不动 greeted / applyLog，
  // 否则刷新页面后这块完成面板还会一直挂在顶上
  $('applyClose').addEventListener('click', async () => {
    const reply = await chrome.runtime.sendMessage({ action: 'applyDismiss' });
    paintApply(reply && reply.task);
  });

  // 后台每推进一条都会写 applyTask，页面靠这个即时刷新，不需要轮询
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.validateTask) {
      const before = validateTask;
      const next = changes.validateTask.newValue || null;
      validateTask = next;
      renderValidateButton();
      const wasRunning = before && before.status === 'running';
      if (wasRunning && next && (next.status === 'done' || next.status === 'aborted')) {
        if (next.status === 'aborted') {
          const why = FAIL_REASON[next.aborted] || next.aborted || '原因未知';
          toast(`校验中断：连续「${why}」，已确认下架 ${next.closed || 0} 条，其余未校验`);
        } else {
          toast(`校验完成：在招 ${next.alive || 0} · 下架 ${next.closed || 0} · 未确认 ${next.unknown || 0}`);
        }
        // 结果已落到 jobs：重新读一遍，已下架的行会从默认列表里消失
        loadJobs().catch(() => {});
      }
    }
    if (changes.applyTask) paintApply(changes.applyTask.newValue);
    if (changes.greeted) {
      greetedMap = changes.greeted.newValue && typeof changes.greeted.newValue === 'object' ? changes.greeted.newValue : {};
      render();
    }
    // 侧栏详情层点了收藏，列表要立刻能筛出来，不用刷新页面
    if (changes.favorites) {
      favMap = changes.favorites.newValue && typeof changes.favorites.newValue === 'object'
        ? changes.favorites.newValue
        : {};
      render();
    }
  });

  $('btnBulkScore').addEventListener('click', async () => {
    const box = $('bulkBox');
    box.dataset.open = '1';
    await syncBulk();
    // 任务是 idle 且一条都不需要打分时，直接把原因说清楚，别让人对着禁用按钮发愣
    const pickedIds = Array.from(picked);
    const scope = pickedIds.length ? 'picked' : ($('bulkScope').value || 'good');
    if (bulkTask.status === 'idle' && !estimatePending(scope, pickedIds)) {
      if (!(profile && (profile.titles || []).length)) {
        toast('先填求职画像，没有目标方向算不出契合度');
      } else if (pickedIds.length) {
        toast('勾选的 ' + pickedIds.length + ' 条都已经是 AI 分了');
      } else {
        toast('当前没有需要打分的岗位');
      }
    }
  });

  $('bulkScope').addEventListener('change', () => renderBulk(bulkTask));

  $('bulkStart').addEventListener('click', startBulk);
  $('bulkPause').addEventListener('click', () => sendBulk('scoreQueuePause'));
  $('bulkResume').addEventListener('click', () => sendBulk('scoreQueueResume'));
  $('bulkReset').addEventListener('click', () => sendBulk('scoreQueueReset'));
  $('bulkClose').addEventListener('click', () => {
    $('bulkBox').dataset.open = '';
    $('bulkBox').hidden = true;
  });

  // 竞争力分析：只对表格里勾选的岗位批量分析（先检测会员状态并出确认区）
  $('btnCompetitive').addEventListener('click', () => {
    clickCompetitive();
  });
  $('compRefresh').addEventListener('click', () => {
    if (compState.loading || compState.running) return;
    cancelCompConfirm();
    openCompetitive(true);
  });
  $('compClose').addEventListener('click', () => {
    $('compPanel').style.display = 'none';
    cancelCompConfirm();
  });
  $('compStart').addEventListener('click', () => {
    startCompBatch();
  });
  $('compCancel').addEventListener('click', () => {
    cancelCompConfirm();
  });
  $('compBody').addEventListener('click', (event) => {
    const stopBtn = event.target.closest('button[data-comp-stop]');
    if (stopBtn) {
      if (compState.batch && compState.batch.running) {
        compState.batch.stop = true;
        renderCompetitive();
      }
      return;
    }
    const refreshBtn = event.target.closest('button[data-comp-refresh]');
    if (refreshBtn) {
      refreshOneReport(refreshBtn.dataset.compRefresh);
      return;
    }
    const btn = event.target.closest('button[data-comp-run]');
    if (!btn) return;
    runCompetitive(btn.dataset.compRun, btn);
  });

  // 薪资体检：查看异常明细并直接修正/清除
  $('btnSalaryCheck').addEventListener('click', () => {
    runDiagnostics();
    const panel = $('diagPanel');
    if (panel.scrollIntoView) panel.scrollIntoView({ block: 'start', behavior: 'smooth' });
  });
  $('diagClose').addEventListener('click', () => {
    $('diagPanel').style.display = 'none';
  });
  $('diagBody').addEventListener('click', (event) => {
    const btn = event.target.closest('button[data-fix-save]');
    if (!btn) return;
    saveSalaryFix(btn.closest('[data-fix-id]'));
  });
  $('diagBody').addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    const input = event.target.closest('input[data-fix-input]');
    if (!input) return;
    event.preventDefault();
    saveSalaryFix(input.closest('[data-fix-id]'));
  });

  // 校验下架：只做标记、不自动删；后台在任意 BOSS 标签页里逐条复查
  $('btnValidate').addEventListener('click', async () => {
    const btn = $('btnValidate');
    btn.disabled = true;
    let result = null;
    try {
      result = await chrome.runtime.sendMessage({ action: 'startValidate' });
    } catch (error) {
      result = { success: false, reason: (error && error.message) || '后台无响应' };
    }
    if (!result || !result.success || !result.started) {
      renderValidateButton();
      toast('无法开始校验：' + ((result && (result.reason || result.error)) || '后台无响应'));
      return;
    }
    toast(`开始校验 ${result.total} 条`);
  });

  // 清理已下架：删的只是校验确认过 closedAt 的记录，二次确认防误点
  $('btnPurgeOffline').addEventListener('click', () => {
    const btn = $('btnPurgeOffline');
    const count = jobs.filter((job) => !!job.closedAt).length;
    if (count === 0) return;
    const label = `清理已下架（${count}）`;
    armTwoClick(
      btn,
      label,
      `确认删除 ${count} 条已下架记录？再点一次`,
      async () => {
        btn.disabled = true;
        try {
          const result = await chrome.runtime.sendMessage({ action: 'purgeOffline' });
          if (!result || !result.success) throw new Error((result && result.error) || '后台无响应');
          await loadJobs();
          toast(`已清理 ${result.removed} 条已下架记录，剩 ${result.total} 条`);
        } catch (error) {
          toast('清理失败：' + ((error && error.message) || error));
          btn.disabled = false;
          resetTwoClick(btn, label);
        }
      },
      3500
    );
  });

  // 下线岗位一次性清掉：这些岗位补不到 JD，留着只占列表
  $('btnPurge').addEventListener('click', () => {
    const btn = $('btnPurge');
    const closed = jobs.filter((job) => !job.description && job.detailError === 'closed').length;
    if (closed === 0) return;
    const label = closed > 0 ? `清理已关闭（${closed}）` : '清理已关闭';
    armTwoClick(
      btn,
      label,
      `确认清理 ${closed} 条？再点一次`,
      async () => {
        btn.disabled = true;
        try {
          const result = await chrome.runtime.sendMessage({ action: 'purgeClosed' });
          if (!result || !result.success) throw new Error((result && result.error) || '后台无响应');
          await loadJobs();
          toast(`已清理 ${result.removed} 条，剩 ${result.total} 条`);
        } catch (error) {
          toast('清理失败：' + ((error && error.message) || error));
          btn.disabled = false;
          resetTwoClick(btn, label);
        }
      },
      3500
    );
  });

  $('btnBackup').addEventListener('click', exportBackup);
  $('btnRestore').addEventListener('click', openRestorePicker);
  $('backupFile').addEventListener('change', onBackupPicked);
  $('restoreMode').addEventListener('change', renderRestore);
  $('restoreConfirm').addEventListener('click', doRestore);
  $('restoreCancel').addEventListener('click', discardRestore);

  $('btnClear').addEventListener('click', () => {
    const btn = $('btnClear');
    const total = jobs.length;
    if (!total) return;
    armTwoClick(
      btn,
      '清空数据',
      `确认清空 ${total} 条？再点一次`,
      async () => {
        btn.disabled = true;
        try {
          await pauseBulkIfRunning();
          // 分数跟着一起清：岗位没了，分数就全是孤儿记录，白占本地配额
          await chrome.storage.local.remove([STORAGE_KEY, SCORES_KEY]);
          await loadJobs();
          toast('数据已清空，可用「导入备份」恢复');
        } catch (error) {
          toast('清空失败：' + ((error && error.message) || error));
          btn.disabled = false;
          resetTwoClick(btn, '清空数据');
        }
      },
      5000
    );
  });

  // 保持和其他标签页/弹窗的写入同步
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes[STORAGE_KEY]) loadJobs();
      // 画像在设置页改过了：旧分数全部作废，回来这一屏自动重算。
      // 不监听 SCORES_KEY——本页自己写分数，监听它会 loadJobs → 重算 → 再写，转成死循环。
      if (changes[PROFILE_KEY] || changes[PROFILE_VERSION_KEY]) loadJobs();
      // 在设置页改了服务商：重读一次公开视图，否则 AI 按钮还在用旧 baseUrl
      if (changes[PROVIDER_KEY]) loadProviderMeta();
      // SW 每处理完一批都会写回任务状态，这里跟着刷新进度条
      if (changes[QUEUE_KEY]) {
        renderBulk(changes[QUEUE_KEY].newValue);
        const next = ScoreQueue.normalizeTask(changes[QUEUE_KEY].newValue);
        if (next.done !== lastBulkDone) {
          lastBulkDone = next.done;
          refreshScoresFromStorage();
        }
      }
      // 详情开合同步行高亮：关掉详情时清掉，别处打开详情时定位到对应行
      if (changes[DETAIL_KEY]) {
        const next = changes[DETAIL_KEY].newValue;
        activeDetailId = next && next.job ? String(next.job.id || '') : null;
        refreshDetailHighlight();
      }
    });
  } catch (error) {
    // 非扩展上下文（例如本地直接打开该文件）时忽略
  }
});
