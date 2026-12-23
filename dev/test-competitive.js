#!/usr/bin/env node
/**
 * dev/test-competitive.js — 竞争力分析纯逻辑单测（competitive.js，纯 Node）
 *
 * 覆盖：综合排名百分比、各维度「超过 / 排名前」换算（复刻网页版口径）、
 * 会员状态解析、竞争分析器道具类型识别、可用次数、沟通职位归一化、
 * 报告解析与错误文案。
 *
 * 跑法：node dev/test-competitive.js
 */

const CP = require('../competitive.js');

let fails = 0;
let count = 0;
const ok = (m) => { count++; console.log('  PASS ' + m); };
const bad = (m, extra) => { count++; fails++; console.log('  FAIL ' + m + (extra ? ' → ' + extra : '')); };
const eq = (label, got, want) => {
  const a = JSON.stringify(got);
  const b = JSON.stringify(want);
  if (a === b) ok(label + ' = ' + b);
  else bad(label, 'got ' + a + ' want ' + b);
};

console.log('\n== rankInfo：综合排名百分比 ==');
eq('11 / 259 人 → 超过 95.75%', CP.rankInfo(11, 259), { rank: 11, total: 259, exceed: 95.75 });
eq('1 / 2 → 50%', CP.rankInfo(1, 2).exceed, 50);
eq('第 1 名 / 共 1 人 → 0%', CP.rankInfo(1, 1).exceed, 0);
eq('1 / 3 → 66.67（两位小数）', CP.rankInfo(1, 3).exceed, 66.67);
eq('259 / 259（垫底）→ 0%', CP.rankInfo(259, 259).exceed, 0);
eq('排名超出总人数时按总人数兜底', CP.rankInfo(300, 259).exceed, 0);
eq('缺 rank → null', CP.rankInfo(0, 259), null);
eq('缺 commNum → null', CP.rankInfo(11, 0), null);
eq('非数字 → null', CP.rankInfo('x', 259), null);

console.log('\n== dimInfo：单维度「超过 X.X%」 ==');
// 对标 App 实测：简历匹配度分布 1.2/2.3/12.4/84.1，当前档 80%+ → 前面累计 15.9%
const cvMatch = [
  { factor: 'CV_30', rate: 1.2, isCur: false },
  { factor: 'CV_50', rate: 2.3, isCur: false },
  { factor: 'CV_80', rate: 12.4, isCur: false },
  { factor: 'CV_80_Plus', rate: 84.1, isCur: true }
];
eq('前面累计 15.9 → 超过 15.9%（保留 1 位小数）', CP.dimInfo(cvMatch), {
  mode: 'exceed', percent: 15.9, text: '超过 15.9%', current: 'CV_80_Plus', rate: 84.1
});
// 学历：第一档没人，第二档（大专）是当前档 -> 前面累计 0 → 兜底超过 1%
const degree = [
  { factor: 'Degree_HighScool_And_Below', rate: 0, isCur: false },
  { factor: 'Degree_Junior', rate: 10.4, isCur: true },
  { factor: 'Degree_Bachelor', rate: 89.6, isCur: false }
];
eq('前面累计 0 → 超过 1%', CP.dimInfo(degree).text, '超过 1%');
eq('percent = 1', CP.dimInfo(degree).percent, 1);
eq('第一档就是我 → 超过 1%', CP.dimInfo([
  { factor: 'a', rate: 30, isCur: true },
  { factor: 'b', rate: 70, isCur: false }
]).text, '超过 1%');
// 前面累计 63.5 → 仍然「超过 63.5%」，不再翻成「排名前 36.5%」
eq('前面累计 63.5 → 超过 63.5%（不翻转）', CP.dimInfo([
  { factor: 'a', rate: 20.5, isCur: false },
  { factor: 'b', rate: 43.0, isCur: false },
  { factor: 'c', rate: 27.6, isCur: true },
  { factor: 'd', rate: 8.9, isCur: false }
]), { mode: 'exceed', percent: 63.5, text: '超过 63.5%', current: 'c', rate: 27.6 });
eq('前面累计 50 → 超过 50.0%（不翻转）', CP.dimInfo([
  { factor: 'a', rate: 50, isCur: false },
  { factor: 'b', rate: 50, isCur: true }
]).text, '超过 50.0%');
// 小数累加保留 1 位：14.32 → 14.3%
eq('前面累计 14.32 → 超过 14.3%', CP.dimInfo([
  { factor: 'a', rate: 14.32, isCur: false },
  { factor: 'b', rate: 85.68, isCur: true }
]).text, '超过 14.3%');
// 前面累计 99.4 → 超过 99.4%（沟通进度当前最高档）
eq('前面累计 99.4 → 超过 99.4%', CP.dimInfo([
  { factor: 'a', rate: 99.4, isCur: false },
  { factor: 'b', rate: 0.6, isCur: true }
]).text, '超过 99.4%');
// 浮点累加误差收敛到 1 位
eq('0.1+0.2 浮点误差 → 超过 0.3%', CP.dimInfo([
  { factor: 'a', rate: 0.1, isCur: false },
  { factor: 'b', rate: 0.2, isCur: false },
  { factor: 'c', rate: 99.7, isCur: true }
]).text, '超过 0.3%');
// isCur 可能是 1 / "1" / "true"
eq('isCur = 1 也算当前档', CP.dimInfo([
  { factor: 'a', rate: 10, isCur: 0 },
  { factor: 'b', rate: 90, isCur: 1 }
]).text, '超过 10.0%');
eq('isCur = "1" 也算当前档', CP.dimInfo([
  { factor: 'a', rate: 10, isCur: false },
  { factor: 'b', rate: 90, isCur: '1' }
]).current, 'b');
eq('没有当前档 → null', CP.dimInfo([{ factor: 'a', rate: 100, isCur: false }]), null);
eq('空数组 → null', CP.dimInfo([]), null);
eq('非数组 → null', CP.dimInfo(undefined), null);
eq('当前档有 name 时用 name', CP.dimInfo([
  { factor: 'Salary_Min', name: '11-23k', rate: 20, isCur: false },
  { factor: 'Salary_Medium', name: '23-34k', rate: 47.9, isCur: true }
]).current, '23-34k');
eq('缺 rate 按 0 计', CP.dimInfo([
  { factor: 'a', isCur: false },
  { factor: 'b', isCur: true }
]).text, '超过 1%');

console.log('\n== parseVipInfo：会员状态 ==');
eq('vipStatus=1 且 endDate 有值 → 已开通', CP.parseVipInfo({
  code: 0, zpData: { geekVipInfo: { vipStatus: 1, endDate: '2026.12.31', privilegeCount: 10 } }
}), { code: 0, message: '', vip: true, status: 1, endDate: '2026.12.31', privilegeCount: 10, ok: true });
eq('vipStatus=2（临期）仍算会员', CP.parseVipInfo({
  code: 0, zpData: { geekVipInfo: { vipStatus: 2, endDate: '2026.02.01' } }
}).vip, true);
eq('vipStatus=0 → 未开通', CP.parseVipInfo({
  code: 0, zpData: { geekVipInfo: { vipStatus: 0, privilegeCount: 8 } }
}).vip, false);
eq('登录失效（code=7）→ ok=false', CP.parseVipInfo({ code: 7, message: '当前登录状态已失效', zpData: {} }), {
  code: 7, message: '当前登录状态已失效', vip: false, status: 0, endDate: '', privilegeCount: 0, ok: false
});
eq('空响应 → ok=false', CP.parseVipInfo(null).ok, false);

console.log('\n== findCompetitiveItem：找竞争分析器道具 ==');
eq('从 myItemList 按名称命中', CP.findCompetitiveItem({
  code: 0,
  zpData: {
    myItemList: [
      { itemType: 48, itemName: '简历刷新', encryptItemType: 'encRefresh' },
      { itemType: 51, itemName: '竞争分析器', encryptItemType: 'encComp' }
    ],
    itemList: []
  }
}), { encryptItemType: 'encComp', itemName: '竞争分析器', itemType: 51 });
eq('只有 itemList 元数据也能命中', CP.findCompetitiveItem({
  code: 0,
  zpData: {
    myItemList: [],
    itemList: [{ itemType: 51, itemName: '竞争力分析器', encryptItemType: 'encComp2' }]
  }
}).encryptItemType, 'encComp2');
eq('没有竞争类道具 → null', CP.findCompetitiveItem({
  code: 0,
  zpData: { myItemList: [{ itemType: 48, itemName: '简历刷新', encryptItemType: 'x' }], itemList: [] }
}), null);
eq('接口报错 → null', CP.findCompetitiveItem({ code: 7, zpData: null }), null);
eq('空响应 → null', CP.findCompetitiveItem(null), null);

console.log('\n== pickInstances / usableCount：可用次数 ==');
const statResp = {
  code: 0,
  zpData: {
    myItemListBeanUnite: {
      usingList: [{ encryptUserItemId: 'u-1', itemName: '竞争分析器', totalCount: 2, leftCount: 2, expireStr: '2026.12.31', status: 1 }],
      newList: [
        { encryptUserItemId: 'u-2', itemName: '竞争分析器', totalCount: 1, expireStr: '2026.12.31', status: 1 },
        { encryptUserItemId: '', itemName: '无 id 的忽略' }
      ],
      usedList: [{ encryptUserItemId: 'u-3', itemName: '已用过' }]
    }
  }
};
eq('只取 usingList + newList，忽略 usedList 与空 id', CP.pickInstances(statResp), [
  { encryptUserItemId: 'u-1', itemName: '竞争分析器', totalCount: 2, leftCount: 2, unlimited: false, expireStr: '2026.12.31', state: 'using' },
  { encryptUserItemId: 'u-2', itemName: '竞争分析器', totalCount: 1, leftCount: 1, unlimited: false, expireStr: '2026.12.31', state: 'new' }
]);
eq('可用次数按 leftCount 累加：2 + 1', CP.usableCount(CP.pickInstances(statResp)), 3);
eq('没有统计结构 → 空数组', CP.pickInstances({ code: 0, zpData: {} }), []);
eq('报错响应 → 空数组', CP.pickInstances({ code: 7 }), []);
eq('空实例 → 0 次', CP.usableCount([]), 0);

// 真实统计返回（2026-12-23 抓包）：会员专享 leftCount=3 是剩余天数（不是 30 次），
// newList 两条体验版 status=2/已过期 不能算成 2 次，所以旧算法算出 30+2=32 是错的。
const realStatResp = {
  code: 0,
  zpData: {
    myItemListBeanUnite: {
      usingList: [{
        encryptUserItemId: 'vip-1', itemName: '竞争力分析器', status: 1, totalCount: 30, leftCount: 3,
        expireStr: '2026.12.25', saleType: 12, saleTypeLabel: 'VIP专享', geekVipItem: true
      }],
      newList: [
        { encryptUserItemId: 'old-1', itemName: '竞争力分析器', status: 2, totalCount: 0, leftCount: 0, expireStr: '已过期', saleTypeLabel: '体验版' },
        { encryptUserItemId: 'old-2', itemName: '竞争力分析器', status: 2, totalCount: 0, leftCount: 0, expireStr: '已过期', saleTypeLabel: '体验版' }
      ],
      usedList: []
    }
  }
};
const realInst = CP.pickInstances(realStatResp);
eq('已过期实例被过滤（只剩会员权益 1 个）', realInst.length, 1);
eq('会员专享标记 unlimited', realInst[0].unlimited, true);
eq('会员剩余天数 = leftCount（3 天）', realInst[0].leftCount, 3);
eq('hasUnlimited 为真', CP.hasUnlimited(realInst), true);
eq('unlimitedDays = 3', CP.unlimitedDays(realInst), 3);
eq('普通次数不把 30 天当成 30 次', CP.usableCount(realInst), 0);
eq('会员不限次槽位按 needed 补齐', CP.itemSlots(realInst, 5), ['vip-1', 'vip-1', 'vip-1', 'vip-1', 'vip-1']);
// 普通道具（非会员）：totalCount=30 用了 27 次，leftCount=3 → 只算 3 次
const usedItemResp = {
  code: 0,
  zpData: {
    myItemListBeanUnite: {
      usingList: [{ encryptUserItemId: 'p-1', itemName: '竞争分析器', status: 1, totalCount: 30, leftCount: 3, expireStr: '2026.12.25' }],
      newList: [],
      usedList: []
    }
  }
};
eq('普通道具按剩余 leftCount 计（不是 totalCount）', CP.usableCount(CP.pickInstances(usedItemResp)), 3);
eq('普通道具 leftover 槽位展开 3 个', CP.itemSlots(CP.pickInstances(usedItemResp), 10), ['p-1', 'p-1', 'p-1']);
eq('会员 `geekVipItem`/`saleTypeLabel` 单独也能识别', CP.hasUnlimited(CP.pickInstances({
  code: 0,
  zpData: { myItemListBeanUnite: { usingList: [{ encryptUserItemId: 'v2', itemName: '竞争分析器', status: 1, leftCount: 2, saleTypeLabel: 'VIP专享' }], newList: [], usedList: [] } }
})), true);
eq('已用完普通道具（leftCount=0）不算可用', CP.usableCount(CP.pickInstances({
  code: 0,
  zpData: { myItemListBeanUnite: { usingList: [{ encryptUserItemId: 'p2', itemName: '竞争分析器', status: 1, totalCount: 10, leftCount: 0 }], newList: [], usedList: [] } }
})), 0);

console.log('\n== normalizeJobs：沟通职位列表 ==');
const jobsResp = {
  code: 0,
  zpData: {
    hasMore: true,
    jobList: [
      {
        id: 1, encryptId: 'enc-1', positionName: 'Java开发工程师', company: '甲公司', salary: '20-30K',
        city: '深圳', experienceName: '3-5年', degreeName: '本科', useCompetitive: true
      },
      { id: 2, encryptId: 'enc-2', positionName: '后端架构师', proxyBrandName: '乙公司', salaryDesc: '30-50K', deleted: true },
      { id: 3, positionName: '缺 ID 的丢弃' }
    ]
  }
};
const jobsView = CP.normalizeJobs(jobsResp);
eq('归一化字段 + 丢缺 id 项', jobsView.jobs, [
  {
    encryptJobId: 'enc-1', title: 'Java开发工程师', company: '甲公司', salary: '20-30K',
    city: '深圳', experience: '3-5年', education: '本科', stopped: false, analyzed: true
  },
  {
    encryptJobId: 'enc-2', title: '后端架构师', company: '乙公司', salary: '30-50K',
    city: '', experience: '', education: '', stopped: true, analyzed: false
  }
]);
eq('响应元信息', { ok: jobsView.ok, code: jobsView.code, message: jobsView.message, hasMore: jobsView.hasMore }, {
  ok: true, code: 0, message: '', hasMore: true
});
eq('未通过简历校验（60051）→ 带中文原因', CP.normalizeJobs({ code: 60051, message: '' }).message, '简历未完善，完善简历后才能使用竞争力分析');
eq('次数用完（600050）→ ok=false', CP.normalizeJobs({ code: 600050, message: '道具次数已用完' }).ok, false);

console.log('\n== itemSlots：次数槽位 ==');
const slotInstances = CP.pickInstances(statResp);
eq('槽位展开：leftCount=2 → 2 个 u-1，leftCount=1 → 1 个 u-2', CP.itemSlots(slotInstances), ['u-1', 'u-1', 'u-2']);
eq('槽位数 = usableCount', CP.itemSlots(slotInstances).length, CP.usableCount(slotInstances));
eq('空实例 → 无槽位', CP.itemSlots([]), []);

console.log('\n== planBatch：勾选岗位按次数切分（不再要求沟通过） ==');
const pickedForBatch = [
  { encryptJobId: 'enc-2', title: '后端架构师', stopped: true },
  { encryptJobId: 'enc-1', title: 'Java开发工程师', stopped: false },
  { encryptJobId: 'enc-404', title: '前端工程师', stopped: false }
];
eq('全部勾选都进队列，保持传入顺序', CP.planBatch(pickedForBatch, 5), {
  queue: [
    { encryptJobId: 'enc-2', title: '后端架构师', stopped: true },
    { encryptJobId: 'enc-1', title: 'Java开发工程师', stopped: false },
    { encryptJobId: 'enc-404', title: '前端工程师', stopped: false }
  ],
  over: []
});
eq('次数不足时截断进 over', CP.planBatch(pickedForBatch, 1), {
  queue: [{ encryptJobId: 'enc-2', title: '后端架构师', stopped: true }],
  over: ['enc-1', 'enc-404']
});
eq('次数为 0 → 全进 over', CP.planBatch(pickedForBatch, 0), {
  queue: [],
  over: ['enc-2', 'enc-1', 'enc-404']
});
eq('重复 id 去重', CP.planBatch([pickedForBatch[0], pickedForBatch[0]], 5).queue.length, 1);
eq('缺 id 的条目丢弃', CP.planBatch([{ title: '无 ID' }, { encryptJobId: 'enc-1' }], 5), {
  queue: [{ encryptJobId: 'enc-1', title: '', stopped: false }],
  over: []
});
eq('空列表 → 空计划', CP.planBatch([], 3), { queue: [], over: [] });
// 不再有 20 条单批上限：30 个勾选 + 30 次可用 → 30 条全进队列
const manyPicked = Array.from({ length: 30 }, (_, i) => ({ encryptJobId: 'enc-' + i, title: 'j' + i }));
eq('30 个勾选 + 30 次可用 → 30 条全进队列（无 20 条上限）', CP.planBatch(manyPicked, 30).queue.length, 30);
eq('30 个勾选 + 25 次可用 → 截到 25，over 5 条', CP.planBatch(manyPicked, 25).over.length, 5);

console.log('\n== parseReport：报告解析 ==');
const reportZp = {
  rank: 11,
  commNum: 259,
  securityId: 'sec',
  lid: 'lid',
  salaryDesc: '25-40K',
  job: {
    jobName: 'Java开发工程师（风控）',
    locationName: '深圳·南山区',
    experienceName: '3-5年',
    degreeName: '本科',
    brand: { name: '某科技公司' }
  },
  bossInfo: { name: '张先生', encryptId: 'boss-1' },
  reportDataJson: {
    CVMatch: [
      { factor: 'CV_30', rate: 1.2, isCur: false },
      { factor: 'CV_50', rate: 2.3, isCur: false },
      { factor: 'CV_80', rate: 12.4, isCur: false },
      { factor: 'CV_80_Plus', rate: 84.1, isCur: true }
    ],
    Degree: [
      { factor: 'Degree_Junior', rate: 10.4, isCur: false },
      { factor: 'Degree_Bachelor', rate: 59.2, isCur: true },
      { factor: 'Degree_Master', rate: 30.4, isCur: false }
    ],
    Experience: [
      { factor: 'Exp_Fresh', rate: 1.1, isCur: false },
      { factor: 'Exp_1_3', rate: 10.2, isCur: false },
      { factor: 'Exp_3_5', rate: 39.4, isCur: true },
      { factor: 'Exp_5_10', rate: 49.3, isCur: false }
    ],
    Salary_Dynamic: [
      { factor: 'Salary_NO', rate: 5.2, isCur: false },
      { factor: 'Salary_Min', name: '11-23k', rate: 47.9, isCur: true }
    ],
    Communicate: [
      { factor: 'Comm_Boss_Ignore', rate: 29.3, isCur: false },
      { factor: 'Comm_Comm', rate: 10, isCur: true },
      { factor: 'Comm_Interview', rate: 60.7, isCur: false }
    ]
  }
};
const parsed = CP.parseReport(reportZp);
eq('综合排名', { rank: parsed.rank, total: parsed.total, exceed: parsed.exceed }, { rank: 11, total: 259, exceed: 95.75 });
eq('职位信息', { title: parsed.title, company: parsed.company, salary: parsed.salary }, {
  title: 'Java开发工程师（风控）', company: '某科技公司', salary: '25-40K'
});
eq('维度顺序与数量', parsed.dims.map((d) => d.key), ['CVMatch', 'Degree', 'Experience', 'Salary_Dynamic', 'Communicate']);
eq('简历匹配度：前面累计 15.9%', parsed.dims[0], {
  key: 'CVMatch', name: '简历匹配度', mode: 'exceed', percent: 15.9, text: '超过 15.9%', current: 'CV_80_Plus', rate: 84.1
});
eq('学历：前面累计 10.4% → 超过 10.4%', parsed.dims[1].text, '超过 10.4%');
eq('工作经验：前面累计 11.3% → 超过 11.3%', parsed.dims[2].text, '超过 11.3%');
eq('期望薪酬：前面累计 5.2% → 超过 5.2%（档名用 name）', parsed.dims[3].text + ' / ' + parsed.dims[3].current, '超过 5.2% / 11-23k');
eq('沟通进度：前面累计 29.3% → 超过 29.3%', parsed.dims[4].text, '超过 29.3%');
eq('落库带时间戳', typeof parsed.at, 'number');
eq('旧字段名 data 兜底', CP.parseReport({
  rank: 1, commNum: 2,
  data: { Degree: [{ factor: 'a', rate: 0, isCur: false }, { factor: 'b', rate: 100, isCur: true }] }
}).dims[0].text, '超过 1%');
eq('缺维度时跳过', CP.parseReport({ rank: 2, commNum: 4, reportDataJson: {} }).dims.length, 0);
eq('没有排名数据 → null', CP.parseReport({ reportDataJson: {} }), null);
eq('空 → null', CP.parseReport(null), null);
// 实测汇合发展：commNum=1943, rank=1, position=1715 → 综合排名应取 position
const picked = CP.parseReport({ commNum: 1943, rank: 1, position: 1715, reportDataJson: {} });
eq('position>1 优先：rank=1715', picked && picked.rank, 1715);
eq('position>1 优先：超过 11.73%', picked && picked.exceed, 11.73);
eq('position=1 占位回退 rank', CP.pickRank({ commNum: 1038, rank: 432, position: 1 }), 432);
eq('position 缺失回退 rank', CP.pickRank({ commNum: 1038, rank: 432 }), 432);
eq('position 越界回退 rank', CP.pickRank({ commNum: 100, rank: 50, position: 101 }), 50);
eq('空对象 → 0', CP.pickRank(null), 0);

console.log('\n== summaryText / errorText ==');
eq('摘要文案', CP.summaryText(parsed), '第 11 / 259 人 · 超过 95.75% 竞争者');
eq('空报告 → 空串', CP.summaryText(null), '');
eq('600050 → 次数用完', CP.errorText(600050, ''), '竞争分析器次数已用完，可去 BOSS 购买，或等次日重置');
eq('600052 → 职位已停招', CP.errorText(600052, ''), '该职位已停止招聘，暂时无法分析');
eq('60051 → 简历未完善', CP.errorText(60051, ''), '简历未完善，完善简历后才能使用竞争力分析');
eq('7 → 登录失效', CP.errorText(7, ''), '登录状态已失效，请刷新 BOSS 页面重新登录');
eq('未知码带后端文案', CP.errorText(999, '系统繁忙'), '系统繁忙');
eq('未知码无文案', CP.errorText(999, ''), '请求失败（code 999）');

console.log('\n== 展示分级 / 维度条形 ==');
eq('95.75 → 强', CP.compLevel(95.75), { key: 'high', label: '强' });
eq('90 边界 → 强', CP.compLevel(90), { key: 'high', label: '强' });
eq('89.9 → 中', CP.compLevel(89.9), { key: 'mid', label: '中' });
eq('75 边界 → 中', CP.compLevel(75), { key: 'mid', label: '中' });
eq('74.9 → 偏弱', CP.compLevel(74.9), { key: 'low', label: '偏弱' });
eq('0 / 非法 → 偏弱', [CP.compLevel(0), CP.compLevel(''), CP.compLevel(null)], [
  { key: 'low', label: '偏弱' }, { key: 'low', label: '偏弱' }, { key: 'low', label: '偏弱' }
]);
eq('exceed 维度 → 条形宽度用 percent', CP.dimScore({ mode: 'exceed', percent: 15 }), 15);
eq('top 维度 → 100 - percent', CP.dimScore({ mode: 'top', percent: 10 }), 90);
eq('空 / 越界夹取', [CP.dimScore(null), CP.dimScore({ mode: 'top', percent: 0 }), CP.dimScore({ mode: 'exceed', percent: 150 })], [0, 100, 100]);

console.log('\n' + (fails === 0 ? '全部通过（' + count + ' 项）' : fails + ' 项失败（共 ' + count + ' 项）'));
process.exit(fails === 0 ? 0 : 1);
