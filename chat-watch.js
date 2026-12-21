// 聊天新消息提醒 —— 纯逻辑（UMD：Node 单测与扩展共用）
//
// 职责边界：这里只做「快照对比 / 去重 / 关键词过滤 / 通知文案 / 角标文案」，
// 不碰 DOM 也不碰 chrome.* API：
//   - content.js 负责从 BOSS 聊天页 DOM 抽出会话行快照并上报事件；
//   - background.js 负责调 notifications、维护角标与点击跳转；
//   - options.js 负责配置读写与状态展示。
// 这样判定逻辑能脱离浏览器做单测，页面结构变化时也只需要改抽取那一侧。

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ChatWatch = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const CONFIG_KEY = 'chatNotify';
  const STATE_KEY = 'chatWatchState';
  const MAX_KEYWORDS = 30;
  const MAX_KEYWORD_LEN = 24;
  const RECENT_TTL = 12000;   // 同一会话同一预览 12 秒内只提醒一次
  const SAME_KEY_GAP = 1500;  // 同一会话 1.5 秒内的连续变更只取首条（防止列表重渲染连弹）
  const SEPARATOR_RE = /[,，、;；/\s]+/;

  // 关键词输入：字符串（逗号/空格/顿号分隔）或数组 → 去重、去空、限长
  function normalizeKeywords(input) {
    let raw = [];
    if (Array.isArray(input)) raw = input;
    else if (typeof input === 'string') raw = input.split(SEPARATOR_RE);
    const out = [];
    for (const item of raw) {
      const text = String(item == null ? '' : item).trim();
      if (!text) continue;
      const value = text.length > MAX_KEYWORD_LEN ? text.slice(0, MAX_KEYWORD_LEN) : text;
      if (out.some((item2) => item2.toLowerCase() === value.toLowerCase())) continue;
      out.push(value);
      if (out.length >= MAX_KEYWORDS) break;
    }
    return out;
  }

  // 缺省开启；旧数据或坏数据一律回落默认值
  function normalizeConfig(raw) {
    if (!raw || typeof raw !== 'object') return { enabled: true, keywords: [] };
    return { enabled: raw.enabled !== false, keywords: normalizeKeywords(raw.keywords) };
  }

  function matches(row, keywords) {
    if (!keywords || keywords.length === 0) return true;
    const hay = ((row && row.name) || '') + ' ' + ((row && row.company) || '') + ' ' +
      ((row && row.preview) || '');
    const lower = hay.toLowerCase();
    return keywords.some((kw) => lower.indexOf(String(kw).toLowerCase()) !== -1);
  }

  // 先看总开关，再看关键词（空关键词 = 全部提醒）
  function filterEvents(events, config) {
    const cfg = normalizeConfig(config);
    if (!cfg.enabled) return [];
    return (events || []).filter((ev) => ev && matches(ev, cfg.keywords));
  }

  function isTimeLike(text) {
    return /^(?:\d{1,2}:\d{2}|昨天|前天|星期[一二三四五六日天]|周[一二三四五六日天]|(?:\d{1,2}月\d{1,2}日)|\d{4}-\d{1,2}-\d{1,2}|\d+\s*(?:分钟|小时|天)前)$/.test(text);
  }

  function makeEvent(row, prevUnread, unread, reason) {
    return {
      key: row.key,
      name: row.name || 'BOSS 联系人',
      company: row.company || '',
      preview: String(row.preview || '').trim().slice(0, 200),
      unread: unread,
      delta: Math.max(1, unread - prevUnread),
      reason: reason,
      source: row.source || 'list'
    };
  }

  // prev 为 null 表示还没建立基线：返回空数组（历史未读不补弹）。
  // 之后：新出现的会话带未读 / 已有会话未读数增加 / 有未读且预览变了 → 各出一条事件。
  function diffRows(prev, next) {
    if (!Array.isArray(prev)) return [];
    const old = new Map();
    for (const row of prev) {
      if (row && row.key) old.set(row.key, row);
    }
    const events = [];
    const used = new Set();
    for (const row of (next || [])) {
      if (!row || !row.key || used.has(row.key)) continue;
      used.add(row.key);
      const unread = Math.max(0, Number(row.unread) || 0);
      const preview = String(row.preview || '').trim();
      const before = old.get(row.key);
      if (!before) {
        // 新冒出来的会话：有未读就提醒。预览抽不到也照提（通知正文有兜底文案），
        // 不能因为某个页面的预览 class 变了就把提醒整条吞掉。
        if (unread > 0) events.push(makeEvent(row, 0, unread, 'new'));
        continue;
      }
      const oldUnread = Math.max(0, Number(before.unread) || 0);
      const oldPreview = String(before.preview || '').trim();
      if (unread > oldUnread) {
        events.push(makeEvent(row, oldUnread, unread, 'unread'));
      } else if (unread > 0 && preview && preview !== oldPreview) {
        events.push(makeEvent(row, oldUnread, unread, 'preview'));
      }
    }
    return events;
  }

  // 比 diffRows 更适合真实聊天页的版本：用「记住所有见过的会话」的 known 表比，而不是
  // 只比上一轮快照。原因：
  //   1) 切到「未读 / 仅沟通」筛选、列表虚拟滚动时，一批老会话会重新出现——上一轮快照
  //      里没有它们，diffRows 会把它们当新会话刷屏；known 表记得它们，就不会误报。
  //   2) 首次加载或一次涌进大量没见过的会话（懒加载/筛选切换）用 bulk 判定整批静默吸收。
  // silent=true 时只更新 known 不产事件（首轮基线 / 页面加载稳定期用）。
  function diffKnown(known, rows, options) {
    const opts = options || {};
    const prev = known && typeof known === 'object' ? known : {};
    const map = {};
    for (const key of Object.keys(prev)) {
      const item = prev[key];
      if (!item || typeof item !== 'object') continue;
      map[key] = { preview: String(item.preview || ''), unread: Math.max(0, Number(item.unread) || 0) };
    }
    const list = (rows || []).filter((row) => row && row.key);
    const listed = new Set();
    const unseen = [];
    for (const row of list) {
      if (listed.has(row.key)) continue;
      listed.add(row.key);
      if (!map[row.key]) unseen.push(row);
    }
    const threshold = opts.bulkThreshold == null ? 3 : opts.bulkThreshold;
    const bulk = unseen.length > threshold;
    const silent = !!opts.silent || bulk;
    const events = [];
    for (const row of list) {
      const unread = Math.max(0, Number(row.unread) || 0);
      const preview = String(row.preview || '').trim();
      const before = map[row.key];
      if (!before) {
        if (!silent && unread > 0) events.push(makeEvent(row, 0, unread, 'new'));
        map[row.key] = { preview: preview, unread: unread };
        continue;
      }
      if (unread > before.unread) {
        if (!silent) events.push(makeEvent(row, before.unread, unread, 'unread'));
      } else if (unread > 0 && preview && preview !== before.preview) {
        if (!silent) events.push(makeEvent(row, before.unread, unread, 'preview'));
      }
      map[row.key] = { preview: preview, unread: unread };
    }
    return { events: events, known: map, bulk: bulk, unseen: unseen.length };
  }

  // 去重：同一会话短时间内的多次 DOM 变化、或列表与当前会话两路同时上报同一条消息，
  // 只放第一条过去。recent 形如 { [key]: { preview, at } }，返回新对象不原地改。
  function acceptEvents(events, recent, now) {
    const at = Number.isFinite(now) ? now : Date.now();
    const next = {};
    const input = recent && typeof recent === 'object' ? recent : {};
    for (const key of Object.keys(input)) {
      const item = input[key];
      if (!item || typeof item !== 'object') continue;
      if (at - Number(item.at || 0) <= RECENT_TTL * 5) next[key] = { preview: String(item.preview || ''), at: Number(item.at) || 0 };
    }
    const accepted = [];
    for (const ev of (events || [])) {
      if (!ev || !ev.key) continue;
      const preview = String(ev.preview || '');
      // 列表一路与「当前打开会话」一路可能同时报同一条消息（换会话后 key 不同），
      // 再按 姓名+预览 做一层跨来源去重。
      const sig = 'sig:' + String(ev.name || '') + '|' + preview;
      const beforeSig = next[sig];
      if (preview && beforeSig && at - beforeSig.at < RECENT_TTL) continue;
      const before = next[ev.key];
      if (before) {
        if (at - before.at < SAME_KEY_GAP) continue;
        if (before.preview === preview && at - before.at < RECENT_TTL) continue;
      }
      next[ev.key] = { preview: preview, at: at };
      if (preview) next[sig] = { preview: preview, at: at };
      accepted.push(ev);
    }
    return { accepted: accepted, recent: next };
  }

  // 稳定 32 位哈希 → base36，用作通知 id（同一会话的新通知覆盖旧的，不无限堆叠）
  function hashKey(text) {
    const input = String(text || '');
    let hash = 5381;
    for (let i = 0; i < input.length; i++) {
      hash = ((hash << 5) + hash + input.charCodeAt(i)) | 0;
    }
    return (hash >>> 0).toString(36);
  }

  function cut(text, n) {
    const s = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
    return s.length > n ? s.slice(0, n) + '…' : s;
  }

  function buildNotification(event) {
    const ev = event || {};
    const name = cut(ev.name || 'BOSS 联系人', 20);
    const company = cut(ev.company || '', 20);
    const title = cut('BOSS 新消息 · ' + name + (company ? ' · ' + company : ''), 60);
    const preview = cut(ev.preview || '', 120);
    let message = preview || '发来一条新消息，点开查看';
    if (Number(ev.delta) > 1 && preview) message = '（' + ev.delta + ' 条）' + message;
    return {
      id: 'bzp-chat-' + hashKey(ev.key || name),
      title: title,
      message: cut(message, 160)
    };
  }

  function sumUnread(rows) {
    let total = 0;
    for (const row of (rows || [])) total += Math.max(0, Number(row && row.unread) || 0);
    return total;
  }

  function badgeText(unread) {
    const n = Math.max(0, Number(unread) || 0);
    if (n <= 0) return '';
    return n > 99 ? '99+' : String(n);
  }

  return {
    CONFIG_KEY: CONFIG_KEY,
    STATE_KEY: STATE_KEY,
    RECENT_TTL: RECENT_TTL,
    SAME_KEY_GAP: SAME_KEY_GAP,
    normalizeKeywords: normalizeKeywords,
    normalizeConfig: normalizeConfig,
    matches: matches,
    filterEvents: filterEvents,
    isTimeLike: isTimeLike,
    diffRows: diffRows,
    diffKnown: diffKnown,
    acceptEvents: acceptEvents,
    hashKey: hashKey,
    buildNotification: buildNotification,
    sumUnread: sumUnread,
    badgeText: badgeText
  };
});
