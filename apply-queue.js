// 批量沟通的队列逻辑（纯函数，不碰 DOM、不碰 API）。
//
// 与打分队列的根本差别：打分是幂等的，重复跑只是浪费钱；打招呼不幂等，
// 重复一次就是骚扰一次 HR。所以这里必须有游标，不能靠"重算待办"推进。
//
// 状态机：idle → running → waiting →（用户动作）→ running → … → done
//                              ↘ paused → running（人工恢复）
(function (root) {
  const DAILY_LIMIT = 15;
  const MAX_COMPANY_DAYS = 7;

  function todayKey(now) {
    const d = now ? new Date(now) : new Date();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return d.getFullYear() + '-' + mm + '-' + dd;
  }

  // 岗位能不能投：缺 URL 和已关闭都要在导航前拦掉，省掉一次 1-3 秒的加载
  function isClosed(job) {
    if (!job) return false;
    if (job.closed === true) return true;
    // 「校验下架」确认过的记录（有 JD 也可能下架，和 detailError 那条路径无关）
    if (job.closedAt) return true;
    const err = String(job.detailError || '');
    return err === 'closed' || err === 'gone' || /已关闭|已下线|停止招聘/.test(err);
  }

  function normalizeTask(raw) {
    const t = raw && typeof raw === 'object' ? raw : {};
    const queue = Array.isArray(t.queue) ? t.queue.map(String) : [];
    const cursor = Math.max(0, Math.min(queue.length, Number(t.cursor) || 0));
    return {
      id: String(t.id || ''),
      status: ['idle', 'running', 'waiting', 'paused', 'done'].includes(t.status) ? t.status : 'idle',
      tabId: typeof t.tabId === 'number' ? t.tabId : null,
      queue: queue,
      cursor: cursor,
      result: t.result && typeof t.result === 'object' ? t.result : {},
      // items 保存每条岗位的导航与话术（由数据页生成后随任务一起落库），
      // 后台不重复读 jobs，避免队列跑一半时用户在数据页删了记录
      items: t.items && typeof t.items === 'object' ? t.items : {},
      counters: {
        greeted: Number(t.counters && t.counters.greeted) || 0,
        skipped: Number(t.counters && t.counters.skipped) || 0,
        failed: Number(t.counters && t.counters.failed) || 0
      },
      startedAt: Number(t.startedAt) || 0,
      updatedAt: Number(t.updatedAt) || 0,
      pauseReason: String(t.pauseReason || ''),
      note: String(t.note || '')
    };
  }

  /**
   * 从选中的岗位里排出待办。
   * 返回 { queue, skipped }，skipped 带原因，确认面板直接展示给用户看。
   */
  function buildQueue(jobs, options) {
    const opts = options || {};
    const greeted = opts.greeted || {};
    const logDay = opts.logDay && typeof opts.logDay === 'object' ? opts.logDay : {};
    const allowSameCompany = !!opts.allowSameCompany;
    const selected = Array.isArray(opts.ids) ? new Set(opts.ids.map(String)) : null;

    const queue = [];
    const skipped = [];
    // 今天投过的公司在进去重集合，同一家挂多个岗位不投第二次
    const companySeen = new Set(Object.keys(logDay.byCompany || {}));

    for (const job of (jobs || [])) {
      if (!job) continue;
      const id = String(job.id || '');
      if (selected && !selected.has(id)) continue;
      const title = job.title || '';
      if (!id) {
        skipped.push({ id: '', reason: 'no-id', title: title });
        continue;
      }
      if (!job.url) {
        skipped.push({ id: id, reason: 'no-url', title: title });
        continue;
      }
      if (isClosed(job)) {
        skipped.push({ id: id, reason: 'closed', title: title });
        continue;
      }
      if (greeted[id]) {
        skipped.push({ id: id, reason: 'already', title: title });
        continue;
      }
      const company = String(job.company || '').trim();
      if (!allowSameCompany && company) {
        if (companySeen.has(company)) {
          skipped.push({ id: id, reason: 'dup-company', title: title, company: company });
          continue;
        }
        companySeen.add(company);
      }
      queue.push(id);
    }

    return { queue: queue, skipped: skipped };
  }

  function quotaOf(log, options) {
    const opts = options || {};
    const limit = Math.max(1, Number(opts.dailyLimit) || DAILY_LIMIT);
    const day = log && log[todayKey()] ? log[todayKey()] : { count: 0, byCompany: {} };
    const used = Math.max(0, Number(day.count) || 0);
    return { limit: limit, used: used, left: Math.max(0, limit - used), exhausted: used >= limit };
  }

  // 记录一次成功沟通，顺便把 7 天以前的日子清掉（applyLog 不能无限长）
  function recordGreet(log, company, now) {
    const next = log && typeof log === 'object' ? Object.assign({}, log) : {};
    const key = todayKey(now);
    const day = next[key] && typeof next[key] === 'object' ? next[key] : { count: 0, byCompany: {} };
    day.count = (Number(day.count) || 0) + 1;
    if (company) {
      const by = day.byCompany && typeof day.byCompany === 'object' ? Object.assign({}, day.byCompany) : {};
      by[company] = (Number(by[company]) || 0) + 1;
      day.byCompany = by;
    }
    next[key] = day;

    const keys = Object.keys(next).sort();
    while (keys.length > MAX_COMPANY_DAYS) {
      delete next[keys.shift()];
    }
    return next;
  }

  // 一直往后找第一条还没结果的——游标可能因为手工改数据往前走过头
  function nextPending(task) {
    const t = normalizeTask(task);
    for (let i = t.cursor; i < t.queue.length; i += 1) {
      const id = t.queue[i];
      if (!t.result[id]) return { index: i, id: id };
    }
    return null;
  }

  function commit(task, jobId, status, reason, sent) {
    const t = normalizeTask(task);
    const id = String(jobId || '');
    if (!id) return t;
    // sent 是弹窗里读回的实际文案：BOSS 走「立即沟通」直发预设语时，
    // 这一条才说得清到底发出去了什么
    t.result[id] = { status: status, reason: reason || '', at: Date.now() };
    if (sent) t.result[id].sent = String(sent).slice(0, 200);
    if (status === 'greeted') t.counters.greeted += 1;
    else if (status === 'skipped') t.counters.skipped += 1;
    else if (status === 'failed') t.counters.failed += 1;

    // 游标只在结果落在当前条目上时才推进，避免乱序回报把后面几条跳过去
    if (t.queue[t.cursor] === id) {
      let i = t.cursor + 1;
      while (i < t.queue.length && t.result[t.queue[i]]) i += 1;
      t.cursor = i;
    }
    t.updatedAt = Date.now();
    return t;
  }

  // 连续 3 条 failed 就停：BOSS 改版后按钮选择器失效时，
  // 不熔断用户会看着它一条条失败刷完整个队列。
  function consecutiveFailed(task, limit) {
    const t = normalizeTask(task);
    const max = Math.max(1, Number(limit) || 3);
    let streak = 0;
    for (let i = t.queue.length - 1; i >= 0; i -= 1) {
      const r = t.result[t.queue[i]];
      if (!r) continue;
      if (r.status === 'failed') {
        streak += 1;
        if (streak >= max) return true;
      } else {
        return false;
      }
    }
    return false;
  }

  function isFinished(task) {
    const t = normalizeTask(task);
    return t.cursor >= t.queue.length;
  }

  function summarize(task) {
    const t = normalizeTask(task);
    const total = t.queue.length;
    const done = Object.keys(t.result).length;
    return {
      total: total,
      done: done,
      remaining: Math.max(0, total - done),
      greeted: t.counters.greeted,
      skipped: t.counters.skipped,
      failed: t.counters.failed,
      percent: total ? Math.round((done / total) * 100) : 0
    };
  }

  const api = {
    DAILY_LIMIT: DAILY_LIMIT,
    todayKey: todayKey,
    isClosed: isClosed,
    normalizeTask: normalizeTask,
    buildQueue: buildQueue,
    quotaOf: quotaOf,
    recordGreet: recordGreet,
    nextPending: nextPending,
    commit: commit,
    consecutiveFailed: consecutiveFailed,
    isFinished: isFinished,
    summarize: summarize
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.ApplyQueue = api;
})(typeof window !== 'undefined' ? window : globalThis);
