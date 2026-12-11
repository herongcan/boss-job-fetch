/**
 * score-rules.js — 纯规则契合度打分（无 AI、无网络、零依赖）
 *
 * 定位：BYOK 之前的兜底打分层。用户在设置页填完画像就能立刻看到分数，
 *       不需要 API Key、不产生任何费用。AI 层（v2.1）只在规则分基础上做二次精判。
 *
 * 四维权重对齐参考项目 ai-delivery-officer 的打分提示词（engine/scorer.js + lib/prompts.js）：
 *   方向契合 25 / 核心能力 40 / 经验层级 15 / 硬性条件 20 → 满分 100
 *   档位也一致：>=80 强匹配，60-79 部分匹配，<60 不匹配
 *
 * 一条必须照抄的判据（参考项目 lib/matcher.js: applyLocalSalaryScoring）：
 *   薪资不交给模型判断，由程序独立给分——达标就给满分。
 *   原因：模型看到「你期望 25-40K，岗位开 60-80K」会当成"要求过高"扣分，
 *   但那恰恰是好岗位。所以薪资只做区间比较，不做语义联想。
 *
 * 用法：
 *   scoreJob(profile, job)      → 单条打分记录
 *   scoreAll(profile, jobs)     → { scores: {jobId: record}, stats }
 *   （浏览器里挂到 window.ScoreRules，Node 里走 module.exports，便于单测）
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ScoreRules = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // 满分与档位：改这里等于改整个评分口径，别在别处写魔法数字
  const MAX = { direction: 25, ability: 40, level: 15, hard: 20 };
  const BAND = { strong: 80, partial: 60 };

  // 硬伤封顶：硬性条件不符的岗位不该爬到"部分匹配"档，
  // 否则排序后它会挤在正常岗位中间，用户点进去才发现城市不对。
  const CAP_BLOCKED = 39;   // 城市不符 / 薪资上限够不着
  const CAP_EXCLUDED = 20;  // 命中排除词：用户明确说过不要

  // 缺字段时的中性系数：不奖励也不惩罚。
  // 用 0.5 而不是 0，是因为"没填"和"不符合"必须区分开——
  // 前者是用户没配置，后者才是真的不匹配。
  const NEUTRAL = 0.5;

  // 岗位名里不承载方向的通用词：剥掉后剩下的才是"方向本体"
  const TITLE_NOISE = [
    '开发工程师', '研发工程师', '高级工程师', '资深工程师', '工程师',
    '架构师', '开发', '研发', '专家', '经理', '主管', '负责人', '总监',
    '高级', '资深', '中级', '初级', 'senior', 'junior', 'lead', 'staff', 'principal'
  ].sort((a, b) => b.length - a.length); // 长的先剥，避免「高级工程师」被「工程师」先吃掉

  // 学历梯度：只比高低，不做院校/专业判断
  const EDU_RANK = [
    ['博士', 6], ['硕士', 5], ['研究生', 5], ['本科', 4],
    ['大专', 3], ['专科', 3], ['中专', 2], ['高中', 2], ['初中', 1]
  ];

  // ---- 文本归一化 ----

  // 去掉空格和标点后比较：这样「Spring Boot」「SpringBoot」「spring-boot」视为同一个技能
  function norm(s) {
    return String(s == null ? '' : s)
      .toLowerCase()
      .replace(/[\s\-_/·、,，.。:：;；()（）[\]【】|+&]/g, '');
  }

  // 字符二元组：中文没有空格分词，bigram 是最稳的近似手段
  function bigrams(s) {
    const set = new Set();
    for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
    if (s.length === 1) set.add(s);
    return set;
  }

  // Dice 相似度：2*交集/(|A|+|B|)，对长度差异不敏感，适合短标题互比
  function dice(a, b) {
    if (!a || !b) return 0;
    if (a === b) return 1;
    const A = bigrams(a);
    const B = bigrams(b);
    let hit = 0;
    A.forEach((g) => { if (B.has(g)) hit++; });
    return (2 * hit) / (A.size + B.size);
  }

  // 剥掉通用后缀，留下方向本体：「Java后端开发」→「java后端」
  function stripNoise(t) {
    let s = t;
    for (const w of TITLE_NOISE) {
      const n = norm(w);
      if (n && s.endsWith(n) && s.length > n.length) { s = s.slice(0, s.length - n.length); break; }
    }
    return s;
  }

  // 方向关键词：优先按空格切（「Java 后端开发」→ java / 后端开发），
  // 切不开就去掉后缀整词用（「Java后端开发」→ java后端）
  function titleKeywords(target) {
    const raw = String(target == null ? '' : target).trim();
    if (!raw) return [];
    const parts = raw.split(/[\s/,，、|]+/).map(norm).filter(Boolean);
    const out = new Set(parts);
    const stem = stripNoise(norm(raw));
    if (stem.length >= 2) out.add(stem);
    return Array.from(out);
  }

  // ---- 薪资与年限解析 ----

  /**
   * 从薪资文本里解析出月薪区间（单位 K）。
   * 支持：25-40K·13薪 / 1.5-3万 / 20K以上 / 薪资面议
   * 解析不出来一律返回 null —— 调用方按「面议」中性处理，不能当成 0 分。
   */
  function parseSalary(text) {
    const s = String(text == null ? '' : text).replace(/,/g, '');
    if (!s || /面议|保密|negotiable/i.test(s)) return null;
    const unitK = (u) => (/万|w/i.test(u) ? 10 : 1); // 1万 = 10K

    let m = s.match(/(\d+(?:\.\d+)?)\s*(?:[-~至到]\s*(\d+(?:\.\d+)?))?\s*(k|千|万|w)/i);
    if (!m) {
      // 只写数字不写单位：「25-40」在 BOSS 上不常见，按 K 理解但只在两位数时采纳
      const m2 = s.match(/^(\d{2})\s*[-~至]\s*(\d{2})$/);
      if (m2) return { min: +m2[1], max: +m2[2] };
      return null;
    }
    const k = unitK(m[3]);
    const a = +m[1] * k;
    const b = m[2] ? +m[2] * k : a;
    return { min: Math.min(a, b), max: Math.max(a, b) };
  }

  /**
   * 解析经验要求：「3-5年」「5年以上」「1年以内」「经验不限」
   * @returns {{min:number, max:number}|null} null = 不限或无法解析
   */
  function parseYears(text) {
    const s = String(text == null ? '' : text).replace(/\s/g, '');
    if (!s || /不限|无经验|应届|在校/.test(s)) return null;
    let m = s.match(/(\d+)[-~至到](\d+)年/);
    if (m) return { min: +m[1], max: +m[2] };
    m = s.match(/(\d+)年以上/);
    if (m) return { min: +m[1], max: 99 };
    m = s.match(/(\d+)年以内/);
    if (m) return { min: 0, max: +m[1] };
    m = s.match(/(\d+)-(\d+)年/); // 「3-5年经验」的变体
    if (m) return { min: +m[1], max: +m[2] };
    return null;
  }

  function eduRank(text) {
    const s = String(text == null ? '' : text);
    if (!s || /不限/.test(s)) return null;
    for (const [name, rank] of EDU_RANK) if (s.indexOf(name) >= 0) return rank;
    return null;
  }

  // 城市比较前去掉行政后缀：「深圳市」≈「深圳」≈「深圳·南山区」
  function bareCity(s) {
    return norm(s).replace(/市|区|县|镇|街道/g, '');
  }

  // ---- 四个维度 ----

  /**
   * 维度一 方向契合（25）
   * 两个信号加权：标题相似度 0.6 + 方向词命中率 0.4。
   * 只用相似度会把「Java架构师」判得过高（字面都像），
   * 只用关键词又会把「后端开发（Java方向）」判成 0（没出现 Java 二字）。
   */
  function scoreDirection(profile, job) {
    const targets = (profile.titles || []).map((t) => String(t || '').trim()).filter(Boolean);
    if (!targets.length) return { value: MAX.direction * NEUTRAL, reason: '未填目标方向，按中性计', missing: true };

    const jobTitle = norm(job.title);
    const jobText = norm([job.title, job.description, (job.skills || []).join(' ')].filter(Boolean).join(' '));

    let best = { sim: 0, cover: 0, target: '' };
    for (const t of targets) {
      const sim = dice(jobTitle, norm(t));
      // 关键词命中看「岗位全文」而不是只标题：技能栏里常写着方向
      const kws = titleKeywords(t);
      const hit = kws.filter((k) => jobText.indexOf(k) >= 0).length;
      const cover = kws.length ? hit / kws.length : 0;
      if (sim * 0.6 + cover * 0.4 > best.sim * 0.6 + best.cover * 0.4) best = { sim, cover, target: t };
    }

    // 相似度曲线:x<=0.2 认为无关;x>=0.65 认为同方向
    const simCurve = Math.max(0, Math.min(1, (best.sim - 0.2) / 0.45));
    const ratio = simCurve * 0.6 + best.cover * 0.4;
    const value = MAX.direction * ratio;

    let reason;
    if (ratio >= 0.85) reason = '命中目标方向「' + best.target + '」';
    else if (ratio >= 0.5) reason = '接近「' + best.target + '」，但方向词不全';
    else if (ratio > 0.1) reason = '与「' + best.target + '」仅部分沾边';
    else reason = '与目标方向无关';
    return { value, reason };
  }

  /**
   * 维度二 核心能力（40）
   * 命中 4 个技能即满分。不除以用户填的全部技能数——
   * 一个人写 8 个技能，岗位只提到 4 个属于正常（JD 不会抄你的简历），
   * 除以 8 会把好岗位压到一半，排序全乱。
   */
  function scoreAbility(profile, job) {
    const skills = (profile.coreSkills || []).map(norm).filter(Boolean);
    if (!skills.length) return { value: MAX.ability * NEUTRAL, reason: '未填核心技能，按中性计', missing: true };

    const text = norm([job.title, job.description, (job.skills || []).join(' ')].filter(Boolean).join(' '));
    const hit = skills.filter((s) => text.indexOf(s) >= 0);
    const need = Math.min(skills.length, 4);
    const ratio = Math.min(1, hit.length / need);
    const value = MAX.ability * ratio;

    let reason;
    if (!hit.length) reason = 'JD 未提及你的核心技能';
    else reason = '命中 ' + hit.length + '/' + skills.length + ' 项技能（' + hit.slice(0, 4).join('、') + '）';
    return { value, reason, matched: hit };
  }

  /**
   * 维度三 经验层级（15）
   * 只比年限，不比级别——画像里没有「管理幅度」字段，硬比管理岗会全部误判。
   * 超出上限只轻扣（0.85）：资历过高是议价问题，不是匹配问题。
   */
  function scoreLevel(profile, job) {
    const years = Number(profile.years);
    if (!years || years <= 0) return { value: MAX.level * NEUTRAL, reason: '未填工作年限，按中性计', missing: true };

    const need = parseYears(job.experience);
    if (!need) return { value: MAX.level * 0.7, reason: '岗位年限不限或未写', missing: true };

    if (years >= need.min && years <= need.max) {
      return { value: MAX.level, reason: '年限匹配（岗位要 ' + need.min + '-' + need.max + ' 年）' };
    }
    if (years > need.max) {
      return { value: MAX.level * 0.85, reason: '资历高于岗位要求（要 ' + need.min + '-' + need.max + ' 年）' };
    }
    // 年限不足：缺口越大扣得越多，但不归零（差 1 年不该判死刑）
    const gap = (need.min - years) / Math.max(need.min, 1);
    const ratio = Math.max(0, 1 - gap);
    return { value: MAX.level * ratio, reason: '年限不足（要 ' + need.min + ' 年起，你 ' + years + ' 年）' };
  }

  /**
   * 维度四 硬性条件（20）= 城市 8 + 薪资 8 + 学历 4
   * 城市不符/薪资够不着会进 blockers，由 scoreJob 统一封顶。
   */
  function scoreHard(profile, job) {
    const blockers = [];
    const notes = [];
    let value = 0;

    // 城市 8
    const city = bareCity(profile.city);
    if (!city) { value += 8 * NEUTRAL; notes.push('未填期望城市'); }
    else {
      const loc = bareCity(job.location);
      const districts = (profile.districts || []).map(bareCity).filter(Boolean);
      if (loc.indexOf(city) >= 0) {
        // 配了期望区域且岗位地点命中 → 给满；只命中城市 → 给 5/8
        const dHit = districts.length ? districts.some((d) => loc.indexOf(d) >= 0) : null;
        if (dHit === true) { value += 8; notes.push('城市与区域都匹配'); }
        else if (dHit === false) { value += 5; notes.push('城市匹配，但不在期望区域'); }
        else { value += 8; notes.push('城市匹配'); }
      } else if (!loc) { value += 8 * NEUTRAL; notes.push('岗位地点未写'); }
      else { blockers.push('城市不符：' + (job.location || '')); notes.push('城市不符'); }
    }

    // 薪资 8 —— 只做区间比较，不看语义（见文件头注释）
    const wantMin = Number(profile.salaryMin) || 0;
    if (!wantMin) { value += 8 * NEUTRAL; notes.push('未填期望薪资'); }
    else {
      const got = parseSalary(job.salary);
      if (!got) { value += 6; notes.push('薪资面议'); }
      else if (got.min >= wantMin) { value += 8; notes.push('薪资达标'); }
      else if (got.max >= wantMin) { value += 5; notes.push('薪资上限够得着'); }
      else { blockers.push('薪资偏低：' + job.salary + '（期望 ' + wantMin + 'K 起）'); notes.push('薪资偏低'); }
    }

    // 学历 4
    const mine = eduRank(profile.education);
    const need = eduRank(job.education);
    if (mine === null) { value += 4 * NEUTRAL; notes.push('未填学历'); }
    else if (need === null) { value += 3; notes.push('学历不限'); }
    else if (mine >= need) { value += 4; notes.push('学历满足'); }
    else { blockers.push('学历要求高于你的学历'); notes.push('学历不足'); }

    return { value, reason: notes.join('、'), blockers };
  }

  // ---- 汇总 ----

  /**
   * 排除词命中检查：与参考项目一致，匹配 title + description + skills 全文子串。
   * 单列出来是因为它的封顶最狠（20 分），语义是「用户明确说过不要」。
   */
  function hitExclude(profile, job) {
    const words = (profile.excludes || []).map((w) => String(w || '').trim()).filter(Boolean);
    if (!words.length) return null;
    const text = [job.title, job.company, job.description, (job.skills || []).join(' ')]
      .filter(Boolean).join(' ').toLowerCase();
    for (const w of words) {
      if (text.indexOf(w.toLowerCase()) >= 0) return w;
    }
    return null;
  }

  function verdictOf(score) {
    if (score >= BAND.strong) return 'strong';
    if (score >= BAND.partial) return 'partial';
    return 'weak';
  }

  /**
   * 单岗位打分。
   * @param {object} profile 求职画像（storage 里的 profile）
   * @param {object} job 岗位（含 title/salary/company/location/experience/education/skills/description）
   * @returns {{score:number, dims:object, verdict:string, reasons:object, risks:string[], blockers:string[], missing:boolean}}
   */
  function scoreJob(profile, job) {
    const p = profile || {};
    const j = job || {};

    const dir = scoreDirection(p, j);
    const abi = scoreAbility(p, j);
    const lvl = scoreLevel(p, j);
    const hard = scoreHard(p, j);

    const dims = {
      direction: Math.round(dir.value),
      ability: Math.round(abi.value),
      level: Math.round(lvl.value),
      hard: Math.round(hard.value)
    };
    let total = dims.direction + dims.ability + dims.level + dims.hard;

    // 硬伤封顶：先排除词（最严），再硬性不符
    const blockers = hard.blockers.slice();
    const excluded = hitExclude(p, j);
    if (excluded) {
      blockers.unshift('命中排除词「' + excluded + '」');
      total = Math.min(total, CAP_EXCLUDED);
    } else if (blockers.length) {
      total = Math.min(total, CAP_BLOCKED);
    }

    total = Math.max(0, Math.min(100, Math.round(total)));

    return {
      score: total,
      dims,
      verdict: verdictOf(total),
      // 来源标记。AI 精判会把它改成 'ai'，重算时靠这个字段决定能不能保留旧分
      by: 'rule',
      reasons: {
        direction: dir.reason,
        ability: abi.reason,
        level: lvl.reason,
        hard: hard.reason
      },
      risks: blockers,
      blockers,
      missing: !!(dir.missing || abi.missing || lvl.missing) // 画像不全导致某些维度按中性计
    };
  }

  /**
   * 批量打分。每条的记录带 profileVersion，用于判断分数是否过期：
   * 画像一改，旧分数全部作废，但不必立刻重算（用户可能在浏览），
   * 由界面提示「画像已更新，分数待刷新」。
   *
   * previous 的作用只有一个：别把花过钱的分冲掉。规则层重算是免费的，
   * AI 精判按条计费，所以「画像没变的 AI 记录」必须原样保留，只补算缺失和过期的。
   * 早先版本无条件整体替换，导致每采集到一个新岗位就把全部 AI 分覆盖成规则分。
   *
   * @param {object} profile
   * @param {Array} jobs
   * @param {number} profileVersion
   * @param {object} [previous] 上一次的 scores，用来保留仍有效的 AI 记录
   * @returns {{scores:object, stats:{total:number, strong:number, partial:number, weak:number, keptAi:number, ms:number}}}
   */
  function scoreAll(profile, jobs, profileVersion, previous) {
    const started = Date.now();
    const pv = profileVersion || 0;
    const prev = previous && typeof previous === 'object' ? previous : {};
    const scores = {};
    const stats = { total: 0, strong: 0, partial: 0, weak: 0, keptAi: 0, ms: 0, missingProfile: !!(profile && !(profile.titles || []).length) };

    for (const job of jobs || []) {
      const id = job && job.id != null ? String(job.id) : '';
      if (!id) continue;

      const old = prev[id];
      if (old && old.by === 'ai' && old.v === pv && old.dims) {
        scores[id] = old;
        stats.total++;
        stats[old.verdict] = (stats[old.verdict] || 0) + 1;
        stats.keptAi++;
        continue;
      }

      const rec = scoreJob(profile, job);
      rec.v = pv;
      rec.t = started;
      scores[id] = rec;
      stats.total++;
      stats[rec.verdict]++;
    }
    stats.ms = Date.now() - started;
    return { scores, stats };
  }

  return {
    MAX, BAND, CAP_BLOCKED, CAP_EXCLUDED,
    norm, dice, stripNoise, titleKeywords,
    parseSalary, parseYears, eduRank,
    scoreJob, scoreAll, verdictOf, hitExclude
  };
});
