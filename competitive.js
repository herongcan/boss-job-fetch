// 竞争力分析 —— 纯逻辑（UMD：Node 单测与扩展共用）
//
// 职责边界：这里只做「接口返回归一化 / 排名与各维度百分比换算 / 错误文案」，
// 不碰 DOM 也不碰 chrome.* API：
//   - content.js 在已登录的 BOSS 页面上下文里发 wapi 请求（带页面 token / zp_token）；
//   - export.js 负责把结果渲染到面板并落库；
//   - background.js 负责把抓到的结果写回岗位记录。
// 百分比口径按 BOSS App「竞争力分析报告」实测校准（2026-12-23）：
//   - 综合：排名 / commNum → 超过 (1 - 排名/commNum) * 100%（保留 2 位，如 1426/1943 = 26.61%）；
//     排名优先取 position（实测 report.json 的 rank 在部分岗位只有 1/4 这类子榜值，
//     综合排名在 position，如 1715/1943）；position 为 1 或缺失时回退 rank。
//   - 单维度：当前档之前各档 rate 累加 acc，一律记「超过 acc%」（保留 1 位小数，
//     如简历匹配度 3.x + 3.x + 34.x = 40.5%）；App 各维度都是「超过 X% 的竞争者」，
//     没有网页旧版「排名前 (100-acc)%」的翻转；排第一档或累计为 0 仍按「超过 1%」兜底。
// 这样页面结构或接口字段变化时，只需要改这一侧并有单测兜住。

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Competitive = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // reportDataJson 里各维度的键 → 页面上的中文名（顺序即展示顺序）
  const DIMS = [
    { key: 'CVMatch', name: '简历匹配度' },
    { key: 'Degree', name: '学历' },
    { key: 'Experience', name: '工作经验' },
    { key: 'Salary_Dynamic', name: '期望薪酬' },
    { key: 'Communicate', name: '沟通进度' }
  ];

  // BOSS 竞争分析器的错误码（取自网页版道具页的提示文案）
  const ERRORS = {
    600050: '竞争分析器次数已用完，可去 BOSS 购买，或等次日重置',
    60051: '简历未完善，完善简历后才能使用竞争力分析',
    600052: '该职位已停止招聘，暂时无法分析',
    60082: '需要先在隐私设置里取消隐藏',
    7: '登录状态已失效，请刷新 BOSS 页面重新登录',
    1011: '登录状态已失效，请刷新 BOSS 页面重新登录'
  };

  function asList(value) {
    return Array.isArray(value) ? value : [];
  }

  function num(value) {
    const n = Number(value);
    return isFinite(n) ? n : 0;
  }

  function errorText(code, message) {
    const n = Number(code);
    if (ERRORS[n]) return ERRORS[n];
    return String(message || '') || ('请求失败（code ' + code + '）');
  }

  // report.json 里综合排名字段的取舍：position > 1 才是有效综合排名（实测 1715/1943），
  // position 为 1 时是未填充占位，回退 rank（很多岗位 rank 才是真实名次，如 432/1038）。
  function pickRank(zpData) {
    if (!zpData || typeof zpData !== 'object') return 0;
    const total = num(zpData.commNum);
    const pos = num(zpData.position);
    if (pos > 1 && (total <= 0 || pos <= total)) return pos;
    return num(zpData.rank);
  }

  // 综合排名：第 rank / 共 total 人 → 超过百分比
  function rankInfo(rank, total) {
    const r = num(rank);
    const t = num(total);
    if (r <= 0 || t <= 0) return null;
    const pos = Math.min(r, t);
    return { rank: r, total: t, exceed: Math.round((1 - pos / t) * 10000) / 100 };
  }

  function round1(value) {
    return Math.round(num(value) * 10) / 10;
  }

  // 单维度：当前档之前各档 rate 累加，保留 1 位小数，统一「超过 X.X%」
  function dimInfo(list) {
    const arr = asList(list);
    if (!arr.length) return null;
    let idx = -1;
    for (let i = 0; i < arr.length; i++) {
      const item = arr[i];
      if (item && (item.isCur === true || item.isCur === 1 || item.isCur === '1' || item.isCur === 'true')) {
        idx = i;
        break;
      }
    }
    if (idx < 0) return null;
    const cur = arr[idx] || {};
    let acc = 0;
    for (let i = 0; i < idx; i++) acc += num(arr[i] && arr[i].rate);
    const hasAcc = idx > 0 && acc > 0;
    const percent = hasAcc ? round1(acc) : 1;
    return {
      mode: 'exceed',
      percent: percent,
      text: hasAcc ? '超过 ' + percent.toFixed(1) + '%' : '超过 1%',
      current: String(cur.name || cur.factor || ''),
      rate: num(cur.rate)
    };
  }

  // /wapi/zpitem/geek/vip/info → 会员状态（vipStatus >= 1 视为已开通；2 是临期提示态，仍算会员）
  function parseVipInfo(resp) {
    const code = num(resp && resp.code);
    const info = resp && resp.zpData && resp.zpData.geekVipInfo;
    const base = { code: code, message: (resp && resp.message) || '', vip: false, status: 0, endDate: '', privilegeCount: 0 };
    if (!resp || !info) return Object.assign(base, { ok: false });
    const status = num(info.vipStatus);
    return Object.assign(base, {
      ok: code === 0,
      vip: code === 0 && status >= 1,
      status: status,
      endDate: String(info.endDate || ''),
      privilegeCount: num(info.privilegeCount)
    });
  }

  // /wapi/zpitem/web/geek/getMyItem → 找到「竞争分析器」这个道具类型
  function findCompetitiveItem(resp) {
    const zp = resp && num(resp.code) === 0 ? resp.zpData : null;
    if (!zp) return null;
    const pools = asList(zp.myItemList).concat(asList(zp.itemList));
    for (const it of pools) {
      if (!it) continue;
      const name = String(it.itemName || it.name || '');
      if (name.indexOf('竞争') < 0) continue;
      const type = String(it.encryptItemType || it.encryptItemId || '');
      if (!type) continue;
      return { encryptItemType: type, itemName: name, itemType: it.itemType };
    }
    return null;
  }

  // 会员权益里的「竞争力分析器」：geekVipItem / saleTypeLabel=VIP专享 / saleType=12，
  // 期限按天算（leftCount 是剩余天数），有效期内不限次数。
  function isUnlimitedItem(it) {
    if (!it) return false;
    return it.geekVipItem === true || it.geekVipItem === 1 ||
      num(it.saleType) === 12 || String(it.saleTypeLabel || '') === 'VIP专享';
  }

  // 过期/停用实例：status=2 或 expireStr=已过期
  function isExpiredItem(it) {
    if (!it) return true;
    if (num(it.status) === 2) return true;
    return String(it.expireStr || '') === '已过期';
  }

  // /wapi/zpitem/web/userItem/myitem/statistics.json → 可用的竞争分析器实例
  // 只用「使用中 + 未使用」两个列表，已使用/已过期的不参与。
  // leftCount 才是剩余次数（totalCount 是购买总量）；会员专享实例 leftCount 是剩余天数，标 unlimited。
  function pickInstances(resp) {
    const zp = resp && num(resp.code) === 0 ? resp.zpData : null;
    const bean = zp && (zp.myItemListBeanUnite || zp.myItemListBean);
    if (!bean) return [];
    const out = [];
    const push = (list, state) => {
      for (const it of asList(list)) {
        if (!it) continue;
        if (isExpiredItem(it)) continue;
        const id = it.encryptUserItemId || '';
        if (!id) continue;
        const unlimited = isUnlimitedItem(it);
        const total = num(it.totalCount);
        const hasLeft = it.leftCount !== undefined && it.leftCount !== null;
        const left = hasLeft ? num(it.leftCount) : total;
        out.push({
          encryptUserItemId: String(id),
          itemName: String(it.itemName || ''),
          totalCount: total,
          leftCount: unlimited ? left : Math.max(0, left),
          unlimited: unlimited,
          expireStr: String(it.expireStr || ''),
          state: state
        });
      }
    };
    push(bean.usingList, 'using');
    push(bean.newList, 'new');
    return out;
  }

  function hasUnlimited(instances) {
    return asList(instances).some((it) => !!(it && it.unlimited));
  }

  // 会员权益剩余天数（多个实例取最大）
  function unlimitedDays(instances) {
    let days = 0;
    for (const it of asList(instances)) {
      if (it && it.unlimited) days = Math.max(days, num(it.leftCount));
    }
    return days;
  }

  // 每个实例展开成「一次可用次数」对应的 encryptUserItemId 槽位：
  // 普通实例按剩余次数 leftCount 展开；会员不限次实例用同一个 id 补齐到 needed 个槽位。
  function itemSlots(instances, needed) {
    const out = [];
    const openIds = [];
    for (const it of asList(instances)) {
      if (!it) continue;
      const id = String(it.encryptUserItemId || '');
      if (!id) continue;
      if (it.unlimited) {
        openIds.push(id);
        continue;
      }
      const times = Math.max(0, Math.floor(num(it.leftCount)));
      for (let i = 0; i < times; i++) out.push(id);
    }
    const need = Math.max(0, Math.floor(num(needed)));
    if (openIds.length && need > out.length) {
      for (let i = out.length; i < need; i++) out.push(openIds[i % openIds.length]);
    }
    return out;
  }

  // 可用次数（不含会员不限次；会员是否不限次看 hasUnlimited）
  function usableCount(instances) {
    let n = 0;
    for (const it of asList(instances)) {
      if (it && !it.unlimited) n += Math.max(0, Math.floor(num(it.leftCount)));
    }
    return n;
  }

  // 批量分析计划：拿到已勾选的职位列表（按勾选顺序），直接按可用次数切分
  //   queue → 本次能分析的（最多 slotsCount 条，每条耗 1 次）
  //   over  → 因次数不够本次排不上的 encryptJobId
  // 不再与 BOSS「沟通过的职位」名单取交集：勾选什么就分析什么
  function planBatch(jobList, slotsCount) {
    const all = [];
    const seen = {};
    for (const raw of asList(jobList)) {
      if (!raw) continue;
      const id = String(raw.encryptJobId || raw.id || '');
      if (!id || seen[id]) continue;
      seen[id] = true;
      all.push({ encryptJobId: id, title: String(raw.title || ''), stopped: !!raw.stopped });
    }
    const max = num(slotsCount) > 0 ? Math.floor(num(slotsCount)) : 0;
    return {
      queue: all.slice(0, max),
      over: all.slice(max).map((it) => it.encryptJobId)
    };
  }

  // /wapi/zpitem/web/competitive/selectJob.json → 沟通过的职位列表
  function normalizeJobs(resp) {
    const code = num(resp && resp.code);
    const zp = resp && code === 0 ? resp.zpData : null;
    if (!zp) {
      return { ok: false, code: code, message: errorText(code, resp && resp.message), jobs: [], hasMore: false };
    }
    const jobs = [];
    for (const j of asList(zp.jobList)) {
      if (!j) continue;
      const id = String(j.encryptId || j.encryptJobId || j.jobId || '');
      if (!id) continue;
      jobs.push({
        encryptJobId: id,
        title: String(j.positionName || j.jobName || ''),
        company: String(j.company || j.proxyBrandName || j.brandName || ''),
        salary: String(j.salary || j.salaryDesc || ''),
        city: String(j.city || ''),
        experience: String(j.experienceName || ''),
        education: String(j.degreeName || ''),
        stopped: !!j.deleted,
        analyzed: !!j.useCompetitive
      });
    }
    return { ok: true, code: 0, message: '', jobs: jobs, hasMore: !!zp.hasMore };
  }

  // /wapi/zpitem/web/competitive/report.json 的 zpData → 页面要展示/落库的精简结果
  function parseReport(zpData) {
    if (!zpData || typeof zpData !== 'object') return null;
    const base = rankInfo(pickRank(zpData), zpData.commNum);
    if (!base) return null;
    const json = zpData.reportDataJson && typeof zpData.reportDataJson === 'object'
      ? zpData.reportDataJson
      : (zpData.data && typeof zpData.data === 'object' ? zpData.data : {});
    const dims = [];
    for (const d of DIMS) {
      const info = dimInfo(json[d.key]);
      if (!info) continue;
      dims.push({
        key: d.key,
        name: d.name,
        mode: info.mode,
        percent: info.percent,
        text: info.text,
        current: info.current,
        rate: info.rate
      });
    }
    const job = zpData.job || {};
    const brand = job.brand || {};
    return {
      rank: base.rank,
      total: base.total,
      exceed: base.exceed,
      dims: dims,
      title: String(job.jobName || ''),
      company: String(brand.name || ''),
      salary: String(zpData.salaryDesc || ''),
      at: Date.now()
    };
  }

  // 综合排名百分比分级：表格列配色与详情摘要共用同一套阈值
  function compLevel(exceed) {
    const v = Number(exceed);
    if (!isFinite(v) || v <= 0) return { key: 'low', label: '偏弱' };
    if (v >= 90) return { key: 'high', label: '强' };
    if (v >= 75) return { key: 'mid', label: '中' };
    return { key: 'low', label: '偏弱' };
  }

  // 单维度条形宽度（0-100）：exceed 直接用 percent，top 取 100-percent
  function dimScore(dim) {
    if (!dim) return 0;
    const p = Number(dim.percent);
    if (!isFinite(p)) return 0;
    const v = dim.mode === 'top' ? 100 - p : p;
    return Math.max(0, Math.min(100, v));
  }

  // 列表/面板里的一行摘要：第 11 / 259 人 · 超过 95.75%
  function summaryText(report) {
    if (!report || !report.total) return '';
    const parts = ['第 ' + report.rank + ' / ' + report.total + ' 人'];
    if (report.exceed != null) parts.push('超过 ' + report.exceed + '% 竞争者');
    return parts.join(' · ');
  }

  return {
    DIMS: DIMS,
    ERRORS: ERRORS,
    errorText: errorText,
    rankInfo: rankInfo,
    dimInfo: dimInfo,
    compLevel: compLevel,
    dimScore: dimScore,
    parseVipInfo: parseVipInfo,
    findCompetitiveItem: findCompetitiveItem,
    pickInstances: pickInstances,
    itemSlots: itemSlots,
    usableCount: usableCount,
    hasUnlimited: hasUnlimited,
    unlimitedDays: unlimitedDays,
    planBatch: planBatch,
    normalizeJobs: normalizeJobs,
    parseReport: parseReport,
    pickRank: pickRank,
    summaryText: summaryText
  };
});
