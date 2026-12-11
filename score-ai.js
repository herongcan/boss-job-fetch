/**
 * score-ai.js — AI 精判（BYOK，OpenAI 兼容 /chat/completions）
 *
 * 只在两个地方跑：
 *   1. service worker 里代发请求（key 不出 SW，页面读不到明文）
 *   2. Node 单测里用 mock fetch 跑（不产生真实费用）
 *
 * 和 score-rules.js 的分工：
 *   规则层判「方向 25 + 硬性 20」——这两块是事实比较（城市、薪资、年限、title 字面），
 *   模型反而容易脑补；AI 层只判「能力 40 + 层级 15」——这两块需要读懂 JD 的言外之意。
 *   所以合并时 AI 不覆盖规则分，是替换其中两维，再走同一套封顶。
 *
 * 消息顺序不能反：system 固定 + 画像在前、JD 在后，
 * 同一用户的多条 JD 共享前缀，前缀缓存才能命中（省约三成输入成本）。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ScoreAI = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const TIMEOUT_MS = 30000;
  const MAX_JD_CHARS = 3000; // 超长 JD 截断，控制单条成本；BOSS 的正文极少超过这个量
  const MAX_ATTEMPTS = 3;    // 单条最多试 3 次（AUTH_401 / QUOTA_402 不重试）
  // 输出预算。思考型模型（DeepSeek V4.1 Flash 等）把 reasoning 和正文算在同一个
  // max_tokens 里，给 500 会出现「想完了、正文还没开始写就到了上限」——HTTP 200、
  // content 为空串、finish_reason=length，看上去像模型坏了，实际只是预算不够。
  // 本项目的正文 JSON 约 200-300 token，按「正文 ×3 + 1024」留量取 2000。
  const MAX_TOKENS = 2000;
  const MAX_TOKENS_CEILING = 4096; // 空返回时逐级放大到此为止
  const MAX_ITEMS = { fits: 3, risks: 2 };
  const MAX_ITEM_CHARS = 40;

  // 与 score-rules.js 同值。运行时优先读 ScoreRules，避免两处改一处忘一处
  function shared() {
    const r = typeof globalThis !== 'undefined' ? globalThis.ScoreRules : null;
    return {
      capExcluded: r && r.CAP_EXCLUDED != null ? r.CAP_EXCLUDED : 20,
      capBlocked: r && r.CAP_BLOCKED != null ? r.CAP_BLOCKED : 39,
      strong: r && r.BAND ? r.BAND.strong : 80,
      partial: r && r.BAND ? r.BAND.partial : 60
    };
  }

  const SYSTEM_RULES = [
    '你是招聘岗位的匹配度评估器。只输出 JSON，不要任何解释文字、不要 markdown 代码块。',
    '',
    '只评两个维度（其余维度由程序另行计算，你不要输出）：',
    '- skill（0-40）：岗位要求与候选人核心技能的重合程度。明确要求的技术栈命中越多越高；',
    '  候选人没写过但同类可迁移的，最多给一半分；岗位只要初级技能而候选人明显更强，不给满分。',
    '- level（0-15）：岗位的经验年限与职责层级是否与候选人相当。低一级扣 3-5 分，',
    '  高一级（要求带团队/更大范围）扣 3 分，明显错配给 0-6 分。',
    '',
    '字段要求：',
    '- fits：最多 3 条，每条不超过 40 字，必须是岗位里真实写着或明确可推的条件，不要复述候选人自述。',
    '- risks：最多 2 条，每条不超过 40 字，只写会导致不合适或需要向对方确认的点；没有就给空数组，不要凑数。',
    '- advice：一句话，不超过 40 字，说明该不该投、要注意什么。',
    '- outsourcing：判断是否外包/驻场/人力派遣。is 为 true 时 evidence 必须逐字引用岗位原文片段；',
    '  找不到原文依据时必须 is=false、evidence 为空字符串。宁可漏判，不要凭公司名猜。',
    '',
    '严格按此结构输出：',
    '{"skill":0,"level":0,"fits":[],"risks":[],"advice":"","outsourcing":{"is":false,"evidence":""}}'
  ].join('\n');

  // ---- 提示词拼装 ----

  function profileBlock(profile) {
    const p = profile || {};
    const lines = [];
    if (Array.isArray(p.titles) && p.titles.length) lines.push('目标方向：' + p.titles.join('、'));
    if (p.city) {
      const districts = Array.isArray(p.districts) && p.districts.length ? '（' + p.districts.join('、') + '）' : '';
      lines.push('期望城市：' + p.city + districts);
    }
    if (p.salaryMin || p.salaryMax) {
      lines.push('期望月薪：' + (p.salaryMin || '?') + '-' + (p.salaryMax || '?') + 'K');
    }
    if (p.years) lines.push('工作年限：' + p.years + ' 年');
    if (p.education) lines.push('最高学历：' + p.education);
    if (Array.isArray(p.coreSkills) && p.coreSkills.length) lines.push('核心技能：' + p.coreSkills.join('、'));
    if (Array.isArray(p.excludes) && p.excludes.length) lines.push('明确排除：' + p.excludes.join('、'));
    return '【候选人】\n' + (lines.length ? lines.join('\n') : '（画像为空）');
  }

  function jdBlock(job) {
    const j = job || {};
    const lines = ['标题：' + (j.title || '未知')];
    if (j.company) lines.push('公司：' + j.company);
    if (j.salary) lines.push('薪资：' + j.salary);
    if (j.location) lines.push('地点：' + j.location);
    if (j.experience) lines.push('经验要求：' + j.experience);
    if (j.education) lines.push('学历要求：' + j.education);
    if (Array.isArray(j.skills) && j.skills.length) lines.push('技能标签：' + j.skills.join('、'));
    const desc = String(j.description || '')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
      .slice(0, MAX_JD_CHARS);
    lines.push('JD 正文：\n' + (desc || '（未采集到正文，只能依据标题与标签判断）'));
    return '【岗位】\n' + lines.join('\n');
  }

  /**
   * 消息数组。顺序刻意固定：system（常量）+ 画像 + JD。
   * 画像在 JD 前面是成本决定，不是文风决定。
   */
  function buildMessages(profile, job) {
    return [
      { role: 'system', content: SYSTEM_RULES },
      { role: 'user', content: profileBlock(profile) + '\n\n' + jdBlock(job) }
    ];
  }

  // ---- 输出解析 ----

  function clampInt(value, min, max) {
    const n = Number(value);
    if (!isFinite(n)) return min;
    return Math.max(min, Math.min(max, Math.round(n)));
  }

  function cleanList(value, limit) {
    const arr = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
    return arr
      .map((item) => String(item == null ? '' : item).replace(/\s+/g, ' ').trim().slice(0, MAX_ITEM_CHARS))
      .filter(Boolean)
      .slice(0, limit);
  }

  /** 从模型回复里抠 JSON：可能带 ```json 围栏，也可能前后有废话 */
  function parseModelOutput(content) {
    if (typeof content !== 'string' || !content.trim()) return null;
    let text = content.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try {
      const obj = JSON.parse(text.slice(start, end + 1));
      return obj && typeof obj === 'object' ? obj : null;
    } catch (e) {
      return null;
    }
  }

  /**
   * 钳制与兜底。模型越界（skill: 88）很常见，不能直接信。
   * outsourcing.is 单独处理：没有 evidence 一律当 false，
   * 否则模型习惯性地判「是外包」，会把正常岗位全降级。
   */
  function normalizeAi(raw) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const hasSkill = r.skill != null || r.level != null;
    const out = r.outsourcing && typeof r.outsourcing === 'object' ? r.outsourcing : {};
    const evidence = String(out.evidence == null ? '' : out.evidence).replace(/\s+/g, ' ').trim().slice(0, MAX_ITEM_CHARS);
    return {
      skill: clampInt(r.skill, 0, 40),
      level: clampInt(r.level, 0, 15),
      fits: cleanList(r.fits, MAX_ITEMS.fits),
      risks: cleanList(r.risks, MAX_ITEMS.risks),
      advice: String(r.advice == null ? '' : r.advice).replace(/\s+/g, ' ').trim().slice(0, MAX_ITEM_CHARS),
      outsourcing: { is: !!out.is && !!evidence, evidence: evidence },
      // 两个分数都缺 = 模型没按 schema 输出，虽能解析但不可信
      degraded: !hasSkill
    };
  }

  // ---- 请求 ----

  const HTTP_CODES = {
    400: 'BAD_REQUEST',
    401: 'AUTH_401',
    403: 'AUTH_401',
    402: 'QUOTA_402',
    404: 'BAD_REQUEST',
    429: 'RATE_429'
  };

  function codeOfStatus(status) {
    if (HTTP_CODES[status]) return HTTP_CODES[status];
    if (status >= 500) return 'MODEL_5XX';
    return 'NET_FAIL';
  }

  // 文案必须能指导动作：说清是谁的问题、下一步点哪里。四种高频错误各不相同
  const MESSAGES = {
    NO_PROVIDER: '还没配置 AI 模型，先去画像页「AI 打分」填 Key',
    NO_PROFILE: '求职画像还没填目标岗位，规则分都算不准',
    NO_PERMISSION: '没有该域名的访问权限，需要在弹窗里点「允许」',
    AUTH_401: 'API Key 无效或已过期，回画像页重新填',
    QUOTA_402: '账户余额不足，去服务商控制台充值后再试',
    RATE_429: '触发限流，等十几秒再试',
    NET_TIMEOUT: '请求超时（30 秒），检查网络或代理',
    NET_FAIL: '网络请求失败，检查网络、代理或 baseUrl 域名是否写错',
    BAD_REQUEST: '服务商不接受这次请求，多半是 baseUrl 或模型名不对',
    BAD_JSON: '模型返回的内容不是合法 JSON，可重试一次',
    OUTPUT_TRUNCATED: '模型把输出预算全用在思考上了，正文还没写完就撞到上限',
    JSON_EMPTY: '模型返回了空内容（JSON 模式下非 JSON 文本会被丢弃）',
    MODEL_5XX: '服务商侧故障（5xx），稍后重试'
  };

  function messageOf(code, extra) {
    const base = MESSAGES[code] || '未知错误';
    return extra ? base + '（' + extra + '）' : base;
  }

  function retryable(code) {
    return code === 'BAD_JSON' || code === 'MODEL_5XX' || code === 'RATE_429' ||
      code === 'NET_TIMEOUT' || code === 'NET_FAIL' ||
      code === 'OUTPUT_TRUNCATED' || code === 'JSON_EMPTY';
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * 发一次请求。
   * @param {object} provider 完整配置（含 key）
   * @param {Array} messages
   * @param {object} opts { timeout, jsonMode, fetchImpl }
   */
  async function sendOnce(provider, messages, opts) {
    const options = opts || {};
    const fetchImpl = options.fetchImpl || (typeof fetch === 'function' ? fetch : null);
    if (!fetchImpl) return { ok: false, code: 'NET_FAIL', message: messageOf('NET_FAIL', '当前环境没有 fetch') };

    const url = (typeof globalThis !== 'undefined' && globalThis.Provider)
      ? globalThis.Provider.endpointOf(provider.baseUrl)
      : String(provider.baseUrl || '').replace(/\/+$/, '') + '/chat/completions';
    if (!url || url === '/chat/completions') {
      return { ok: false, code: 'BAD_REQUEST', message: messageOf('BAD_REQUEST', 'baseUrl 为空') };
    }

    const body = {
      model: provider.model,
      messages: messages,
      temperature: 0.2, // 同一 JD 两次打分波动控制在 5 分内
      max_tokens: options.maxTokens || MAX_TOKENS
    };
    if (options.jsonMode !== false) body.response_format = { type: 'json_object' };

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    let timer = 0;
    if (controller) {
      timer = setTimeout(() => controller.abort(), options.timeout || TIMEOUT_MS);
    }

    const started = Date.now();
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + provider.apiKey
        },
        body: JSON.stringify(body),
        signal: controller ? controller.signal : undefined
      });
    } catch (error) {
      if (timer) clearTimeout(timer);
      const aborted = error && (error.name === 'AbortError' || /abort/i.test(String(error.message || '')));
      const code = aborted ? 'NET_TIMEOUT' : 'NET_FAIL';
      return { ok: false, code: code, message: messageOf(code, String((error && error.message) || '').slice(0, 80)) };
    }
    if (timer) clearTimeout(timer);

    const latencyMs = Date.now() - started;
    let text = '';
    try {
      text = await response.text();
    } catch (e) {
      text = '';
    }

    if (!response.ok) {
      const code = codeOfStatus(response.status);
      const detail = text.slice(0, 160).replace(/\s+/g, ' ');
      return {
        ok: false,
        code: code,
        status: response.status,
        latencyMs: latencyMs,
        detail: detail,
        // 有些服务商不支持 response_format，400 时值得关掉再试一次
        retryWithoutJsonMode: code === 'BAD_REQUEST' && !!body.response_format,
        message: code === 'AUTH_401' || code === 'QUOTA_402' || code === 'RATE_429'
          ? messageOf(code)
          : messageOf(code, 'HTTP ' + response.status + (detail ? ' ' + detail.slice(0, 80) : ''))
      };
    }

    let payload;
    try {
      payload = JSON.parse(text);
    } catch (e) {
      return { ok: false, code: 'BAD_JSON', latencyMs: latencyMs, message: messageOf('BAD_JSON', '响应不是 JSON') };
    }

    const choice = payload && payload.choices && payload.choices[0];
    const message = (choice && choice.message) || {};
    const finishReason = (choice && choice.finish_reason) || '';
    const content = typeof message.content === 'string' ? message.content : '';
    const reasoningChars = typeof message.reasoning_content === 'string' ? message.reasoning_content.length : 0;
    const raw = content.trim();

    // 空正文有两种成因，必须分开报，否则用户会以为 key 或网络坏了：
    //   1. finish_reason=length → 思考型模型把预算烧在 reasoning 上，正文一个字没写
    //   2. 其余（多为 stop） → DeepSeek JSON 模式会把非 JSON 文本替换成空格，content 只剩空白
    // 两种都是「加预算 / 重发就能好」，所以都进重试路径。
    if (!raw) {
      const truncated = finishReason === 'length';
      const code = truncated ? 'OUTPUT_TRUNCATED' : 'JSON_EMPTY';
      return {
        ok: false,
        code: code,
        status: response.status,
        latencyMs: latencyMs,
        finishReason: finishReason,
        maxTokens: body.max_tokens,
        reasoningChars: reasoningChars,
        message: messageOf(code, truncated
          ? '已用满 ' + body.max_tokens + ' token'
          : (reasoningChars ? '思考 ' + reasoningChars + ' 字' : '正文为空'))
      };
    }

    const ai = parseModelOutput(raw);
    if (!ai) {
      // 带上正文开头，才看得出是围栏、被截断，还是答非所问
      return {
        ok: false,
        code: 'BAD_JSON',
        latencyMs: latencyMs,
        finishReason: finishReason,
        detail: raw.slice(0, 80).replace(/\s+/g, ' '),
        message: messageOf('BAD_JSON', raw.slice(0, 40).replace(/\s+/g, ' '))
      };
    }

    return {
      ok: true,
      ai: normalizeAi(ai),
      latencyMs: latencyMs,
      usage: payload.usage || null,
      model: payload.model || provider.model
    };
  }

  /** 带重试的一次打分。只重试「可能自愈」的错误，401/402 直接返回 */
  async function scoreJob(provider, profile, job, opts) {
    const messages = buildMessages(profile, job);
    const options = opts || {};
    let maxTokens = options.maxTokens || MAX_TOKENS;
    let last = null;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      let result = await sendOnce(provider, messages, Object.assign({}, options, { maxTokens: maxTokens }));
      if (!result.ok && result.retryWithoutJsonMode) {
        result = await sendOnce(provider, messages, Object.assign({}, options, { jsonMode: false, maxTokens: maxTokens }));
      }
      if (result.ok) return result;
      last = result;
      // 预算不够是唯一「加钱就能好」的错误：直接翻倍重发，不浪费一次普通重试
      if (result.code === 'OUTPUT_TRUNCATED' && maxTokens < MAX_TOKENS_CEILING) {
        maxTokens = Math.min(maxTokens * 2, MAX_TOKENS_CEILING);
        continue;
      }
      if (!retryable(result.code) || attempt === MAX_ATTEMPTS) break;
      await sleep(result.code === 'RATE_429' ? 1500 : 600);
    }
    return last;
  }

  // 连通性测试的提示词不能随手写。
  // DeepSeek 的 JSON 模式有两道硬要求：prompt 里必须出现 json 字样，且必须给出
  // 期望的 JSON 样例；缺一条，模型可能返回整段空格，看起来就像「key 坏了」。
  // 所以这里照真实打分的写法给样例，只是内容压到最短。
  const PING_SYSTEM = [
    '你是连通性探针。只用 json 回话，不要任何解释。',
    '严格按此结构输出：{"ok":true}'
  ].join('\n');

  /**
   * 连通性测试：一次最小请求，只为确认 key、域名、模型名三件事都对。
   * 思考型模型在预算不足时会给空正文，这条路径同样要能自己放大重试，
   * 否则「配置正确」会被误报成失败——这正是 v1.18 报 BAD_JSON 的原因。
   */
  async function ping(provider, opts) {
    const options = opts || {};
    const messages = [
      { role: 'system', content: PING_SYSTEM },
      { role: 'user', content: '返回 {"ok": true}' }
    ];
    let maxTokens = options.maxTokens || MAX_TOKENS;
    let last = null;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const result = await sendOnce(provider, messages, Object.assign({ timeout: 15000 }, options, { maxTokens: maxTokens }));
      if (result.ok) return { ok: true, latencyMs: result.latencyMs, model: result.model };
      last = result;
      if (result.code === 'OUTPUT_TRUNCATED' && maxTokens < MAX_TOKENS_CEILING) {
        maxTokens = Math.min(maxTokens * 2, MAX_TOKENS_CEILING);
        continue;
      }
      if (!retryable(result.code) || attempt === MAX_ATTEMPTS) break;
      await sleep(600);
    }
    return last;
  }

  // ---- 与规则分合并 ----

  function verdictOf(score, band) {
    if (score >= band.strong) return 'strong';
    if (score >= band.partial) return 'partial';
    return 'weak';
  }

  /**
   * 把 AI 判的两维塞回规则记录：方向与硬性沿用规则层结果，能力与层级换成模型给的。
   * 封顶规则也沿用——AI 判得再好，城市不对就是不对。
   *
   * @param {object} ruleRec score-rules.js 的 scoreJob 结果
   * @param {object} ai normalizeAi 之后的模型结果
   * @param {object} meta { profileVersion, latencyMs, model }
   */
  function combine(ruleRec, ai, meta) {
    const band = shared();
    const rule = ruleRec || {};
    const ruleDims = rule.dims || {};
    const model = ai || {};

    const dims = {
      direction: ruleDims.direction || 0,
      ability: clampInt(model.skill, 0, 40),
      level: clampInt(model.level, 0, 15),
      hard: ruleDims.hard || 0
    };
    let total = dims.direction + dims.ability + dims.level + dims.hard;

    const blockers = Array.isArray(rule.blockers) ? rule.blockers.slice() : [];
    const risks = (Array.isArray(model.risks) ? model.risks.slice() : []);
    let verdict;

    const excluded = blockers.some((item) => String(item).indexOf('排除词') >= 0);
    if (excluded) total = Math.min(total, band.capExcluded);
    else if (blockers.length) total = Math.min(total, band.capBlocked);

    total = Math.max(0, Math.min(100, Math.round(total)));
    verdict = verdictOf(total, band);

    // 疑似外包：只降一级，不归零。模型可能认错，保留人工判断余地
    const outsourcing = model.outsourcing || { is: false, evidence: '' };
    if (outsourcing.is) {
      if (verdict === 'strong') verdict = 'partial';
      else if (verdict === 'partial') verdict = 'weak';
      risks.unshift('疑似外包/驻场：' + outsourcing.evidence);
    }

    const reasons = {
      direction: (rule.reasons && rule.reasons.direction) || '',
      ability: 'AI 判定 ' + dims.ability + '/40' + (model.fits && model.fits.length ? '（' + model.fits[0] + '）' : ''),
      level: 'AI 判定 ' + dims.level + '/15',
      hard: (rule.reasons && rule.reasons.hard) || ''
    };

    return {
      score: total,
      dims: dims,
      verdict: verdict,
      reasons: reasons,
      risks: risks,
      blockers: blockers,
      fits: Array.isArray(model.fits) ? model.fits : [],
      advice: model.advice || '',
      outsourcing: outsourcing,
      missing: !!rule.missing,
      degraded: !!model.degraded,
      by: 'ai',
      v: (meta && meta.profileVersion) || 0,
      t: Date.now(),
      ms: (meta && meta.latencyMs) || 0,
      model: (meta && meta.model) || ''
    };
  }

  return {
    TIMEOUT_MS, MAX_JD_CHARS, MAX_ATTEMPTS, MAX_TOKENS, MAX_TOKENS_CEILING,
    SYSTEM_RULES, PING_SYSTEM, MESSAGES,
    profileBlock, jdBlock, buildMessages,
    parseModelOutput, normalizeAi, clampInt,
    codeOfStatus, messageOf, retryable,
    sendOnce, scoreJob, ping, combine, verdictOf
  };
});
