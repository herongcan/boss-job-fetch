/**
 * score-queue.js — 批量 AI 打分的调度逻辑
 *
 * 存在的理由：MV3 的 service worker 30 秒空闲就被杀，不能写「for 循环跑 700 条」。
 * 所以任务切片交给 chrome.alarms：每 30 秒醒来做 5 条，做完就把火关掉。
 * alarms 本身是持久化的——浏览器重启后照样触发，断点续跑不需要专门写代码。
 *
 * 核心设计：**不维护游标**。
 * 每次醒来重新算「还差哪些」，而不是记「上次处理到第几个」。
 * 因为集合在任务期间会变：用户可能新采集、手动删除、改画像导致全部分数过期。
 * 重算天然幂等，也就不存在游标越界、重复扣费这类问题。
 *
 * 本模块分成两半，边界是「谁负责 IO」：
 *   - planBatch / executeBatch：纯逻辑，可 Node 测，不碰 chrome.*
 *   - background.js：负责读 storage、调 alarm、把结果写回去
 */

(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ScoreQueue = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const QUEUE_KEY = 'scoreTask';
  const ALARM_NAME = 'score-tick';

  const BATCH = 5;             // 每 tick 处理条数。串行跑，5 条 ≈ 30 秒，正好一个周期
  const TICK_MS = 30 * 1000;   // chrome.alarms 的最小有效粒度就是 30 秒
  const MAX_CONSEC_FAIL = 3;   // 连续失败这么多条就整体暂停，避免一直烧钱
  const MIN_RULE_SCORE = 60;   // 默认只精判规则分达到及格线的岗位
  const COST_PER_ITEM = 0.02;  // 单条成本量级（元），只用于给用户一个预期，不是账单
  const MAX_IDS = 5000;        // 勾选名单上限，防止把整页 id 当参数塞进来时失控

  function nowMs() {
    return Date.now();
  }

  function emptyTask() {
    return {
      status: 'idle',                  // idle | running | paused | done
      scope: 'good',                   // good = 只跑规则分达标 | all = 全部未评分 | picked = 只跑勾选的
      minRule: MIN_RULE_SCORE,
      ids: [],                         // scope=picked 时的名单。空 = 不限（按 scope 走全库）
      total: 0,
      done: 0,
      failed: 0,
      skipped: 0,                      // 规则分不够、主动跳过（不花钱）
      consecutiveFailures: 0,
      pauseReason: '',
      lastError: '',
      startedAt: 0,
      updatedAt: 0,
      finishedAt: 0
    };
  }

  /** 把 storage 里读出来的对象补成完整形状，兼容旧版本或半截写入 */
  function normalizeTask(raw) {
    const base = emptyTask();
    if (!raw || typeof raw !== 'object') return base;
    const out = Object.assign(base, raw);
    ['total', 'done', 'failed', 'skipped', 'consecutiveFailures'].forEach((k) => {
      out[k] = Number(out[k]) || 0;
    });
    if (['idle', 'running', 'paused', 'done'].indexOf(out.status) < 0) out.status = 'idle';
    if (['good', 'all', 'picked'].indexOf(out.scope) < 0) out.scope = 'good';
    out.minRule = Number(out.minRule) || MIN_RULE_SCORE;
    // ids 去重、转字符串、丢掉空值：storage 里可能是数字 id，也可能是别人手工写坏的数组
    const rawIds = Array.isArray(out.ids) ? out.ids : [];
    const seen = new Set();
    out.ids = [];
    for (const item of rawIds) {
      const id = String(item == null ? '' : item).trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.ids.push(id);
      if (out.ids.length >= MAX_IDS) break;
    }
    // 声明了 picked 却没名单，等价于没指定范围——退回去按 good 跑，不要把整库当成勾选
    if (out.scope === 'picked' && !out.ids.length) out.scope = 'good';
    return out;
  }

  function deps() {
    const g = typeof globalThis !== 'undefined' ? globalThis : {};
    return { rules: g.ScoreRules || null, ai: g.ScoreAI || null };
  }

  /**
   * 算出这一轮要做什么。
   *
   * 顺带把「规则分」补进 scores：规则分是本地纯计算，零成本，
   * 而且「该不该花钱精判」这个判断本身就依赖它。所以每轮都重算一遍缺分条目，
   * 700 条约 7ms，比维护「哪些算过」的状态便宜得多。
   *
   * @param {object} input { jobs, scores, profile, profileVersion, task }
   * @returns {{skip:boolean, run:boolean, scores:object, batch:Array, task:object}}
   */
  function planBatch(input) {
    const { rules } = deps();
    const jobList = Array.isArray(input.jobs) ? input.jobs : [];
    const prevScores = input.scores && typeof input.scores === 'object' ? input.scores : {};
    const profile = input.profile || null;
    const pv = Number(input.profileVersion) || 0;
    const task = normalizeTask(input.task);

    if (task.status !== 'running') {
      return { skip: true, run: false, scores: prevScores, batch: [], task: task };
    }
    if (!profile || !(profile.titles || []).length) {
      // 没画像就没有判断依据，硬跑只会把 700 条全打成分数噪声
      task.status = 'paused';
      task.pauseReason = '求职画像还没填目标岗位，先去画像页补上';
      task.updatedAt = nowMs();
      return { skip: true, run: false, scores: prevScores, batch: [], task: task };
    }
    if (!rules) {
      task.status = 'paused';
      task.pauseReason = '规则打分模块没加载';
      task.updatedAt = nowMs();
      return { skip: true, run: false, scores: prevScores, batch: [], task: task };
    }

    const scores = Object.assign({}, prevScores);
    const eligible = [];   // 值得花 AI 钱的
    let aiDone = 0;        // 已经有 AI 精判的条数
    let skipped = 0;       // 规则分够不着、主动放弃的条数
    let matched = 0;       // 名单里真正在本地列表命中几条（用来判断名单是否已失效）
    const started = nowMs();
    // 名单非空 = 只在这几条里挑。这是「勾哪几条就打哪几条」的唯一依据，
    // 不能让 scope 再参与一遍，否则勾了 3 条仍会按规则分把其中 1 条筛掉。
    const pickedSet = task.ids.length ? new Set(task.ids) : null;

    for (const job of jobList) {
      if (!job || job.id == null) continue;
      const id = String(job.id);
      if (pickedSet && !pickedSet.has(id)) continue;
      if (pickedSet) matched++;
      const old = scores[id];

      // 关键区别：规则分只是「本地估算」，AI 精判才算这条岗完成。
      // 页面一打开就会把所有岗位算成规则分（免费、7ms），若把规则分也当成"已完成"，
      // 批量任务会一启动就判定全部做完——这是必须区分 by 的原因。
      if (old && old.v === pv) {
        if (old.by === 'ai') { aiDone++; continue; }
        if (!pickedSet && task.scope === 'good' && (Number(old.score) || 0) < task.minRule) { skipped++; continue; }
      }

      let rule = old && old.v === pv ? old : null;
      if (!rule) {
        rule = rules.scoreJob(profile, job);
        rule.v = pv;
        rule.t = started;
        scores[id] = rule;
      }

      // 勾选模式下不做 60 分门槛：人已经逐条挑过了，再替他筛一遍只会让
      // 「勾了 10 条只打出 6 条」，比多花几分钱更难解释。
      if (!pickedSet && task.scope === 'good' && rule.score < task.minRule) { skipped++; continue; }
      eligible.push({ job: job, rule: rule });
    }

    // 名单里的岗位全都不在本地列表了（被清空/清理过），不该静默跑成「已完成 0 条」
    if (pickedSet && matched === 0) {
      task.status = 'paused';
      task.pauseReason = '勾选的 ' + task.ids.length + ' 个岗位已不在本地列表（可能被清空或清理过），重新勾选再试';
      task.updatedAt = nowMs();
      return { skip: true, run: false, scores: scores, batch: [], task: task };
    }

    // done 用「实际已有 AI 分条数」推导，而不是跨轮累加：
    // 累加会因重复触发、SW 重启、用户手动单条打分而错乱，推导值天然幂等。
    task.done = aiDone;
    task.skipped = skipped;
    // total 只增不减：中途新采集的岗位会让待办变多，进度条不该往回跳
    task.total = Math.max(task.total, aiDone + eligible.length);
    task.updatedAt = started;

    if (!eligible.length) {
      task.status = 'done';
      task.finishedAt = started;
      task.pauseReason = '';
      task.consecutiveFailures = 0;
      return { skip: false, run: false, scores: scores, batch: [], task: task };
    }

    return {
      skip: false,
      run: true,
      scores: scores,
      batch: eligible.slice(0, BATCH),
      remaining: eligible.length,
      task: task
    };
  }

  /**
   * 逐条执行本批任务。
   *
   * 错误处理分三类，不能一刀切：
   *   - 401/402：key 或余额出问题，继续跑只会一直失败并产生无效请求 → 立即暂停整个任务
   *   - 429：服务端限流，本条不算失败（也不是它的错）→ 本 tick 提前收工，下个周期再来
   *   - 其余：计入失败，连续 3 条就暂停——多半是配置错了，别让用户在不知道的情况下烧钱
   *
   * @param {object} plan planBatch 的返回
   * @param {function} callAi async (job) => {ok, ai, latencyMs, model, code, message}
   * @returns {Promise<{scores:object, task:object, stop:boolean}>}
   */
  async function executeBatch(plan, callAi) {
    const { ai: aiModule } = deps();
    const scores = Object.assign({}, plan.scores);
    const task = normalizeTask(plan.task);
    let consec = task.consecutiveFailures || 0;
    let stop = false;

    for (const item of plan.batch) {
      const id = String(item.job.id);
      const result = await callAi(item.job);

      if (result && result.ok) {
        const rec = aiModule
          ? aiModule.combine(item.rule, result.ai, {
              profileVersion: item.rule.v,
              latencyMs: result.latencyMs,
              model: result.model || ''
            })
          : item.rule;
        scores[id] = rec;
        task.done++;
        consec = 0;
        task.lastError = '';
        continue;
      }

      const code = (result && result.code) || 'UNKNOWN';
      task.lastError = (result && result.message) || code;

      if (code === 'AUTH_401' || code === 'QUOTA_402') {
        task.status = 'paused';
        task.pauseReason = task.lastError;
        task.consecutiveFailures = consec;
        task.updatedAt = nowMs();
        return { scores: scores, task: task, stop: true };
      }

      if (code === 'RATE_429') {
        // 限流不是这条岗位的问题，下个周期重来即可，不计失败也不中断任务
        task.consecutiveFailures = consec;
        task.updatedAt = nowMs();
        return { scores: scores, task: task, stop: true };
      }

      task.failed++;
      consec++;
      if (consec >= MAX_CONSEC_FAIL) {
        task.status = 'paused';
        task.pauseReason = '连续 ' + consec + ' 条失败：' + task.lastError;
        task.consecutiveFailures = consec;
        task.updatedAt = nowMs();
        return { scores: scores, task: task, stop: true };
      }
    }

    task.consecutiveFailures = consec;
    task.updatedAt = nowMs();
    return { scores: scores, task: task, stop: stop };
  }

  /** 进度百分比：total 为 0 时给 0，别让 UI 出现 NaN */
  function progressOf(task) {
    const t = normalizeTask(task);
    const handled = t.done + t.failed;
    const pct = t.total > 0 ? Math.min(100, Math.round((handled / t.total) * 100)) : 0;
    return {
      pct: pct,
      handled: handled,
      total: t.total,
      done: t.done,
      failed: t.failed,
      skipped: t.skipped
    };
  }

  /** 给确认面板用的粗略成本预期。宁可说个区间，也别让人以为这是精确账单 */
  function estimateCost(count) {
    const n = Math.max(0, Number(count) || 0);
    return { low: n * COST_PER_ITEM * 0.6, high: n * COST_PER_ITEM * 1.8, per: COST_PER_ITEM };
  }

  return {
    QUEUE_KEY, ALARM_NAME,
    BATCH, TICK_MS, MAX_CONSEC_FAIL, MIN_RULE_SCORE, COST_PER_ITEM, MAX_IDS,
    emptyTask, normalizeTask, planBatch, executeBatch, progressOf, estimateCost
  };
});
