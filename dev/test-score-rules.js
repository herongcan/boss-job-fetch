/**
 * dev/test-score-rules.js — score-rules.js 的断言测试
 * 跑法：node dev/test-score-rules.js
 * 目的不是追求覆盖率，而是钉住「有明显硬伤的岗位不能得高分」这条底线。
 */
const path = require('path');
const R = require(path.join(__dirname, '..', 'score-rules.js'));

let fails = 0;
const ok = (m) => console.log('  PASS ' + m);
const bad = (m) => { fails++; console.log('  FAIL ' + m); };
const check = (cond, m) => (cond ? ok(m) : bad(m));

// 真实画像：8 年 Java 后端，深圳，25-40K
const PROFILE = {
  titles: ['Java 后端开发'],
  city: '深圳',
  districts: ['南山区'],
  coreSkills: ['Java', 'Spring Boot', 'MySQL', 'Redis', 'RabbitMQ', '微服务', '分布式'],
  excludes: ['外包', '驻场'],
  salaryMin: 25,
  salaryMax: 40,
  years: 8,
  education: '本科'
};

const job = (o) => Object.assign({
  id: 'x', title: '', company: '某公司', salary: '', location: '深圳',
  experience: '', education: '', skills: [], description: ''
}, o);

console.log('\n== 1. 工具函数 ==');
check(R.parseSalary('25-40K·13薪').min === 25 && R.parseSalary('25-40K·13薪').max === 40, '25-40K → 25~40');
check(R.parseSalary('1.5-3万').max === 30, '1.5-3万 → 上限 30K');
check(R.parseSalary('薪资面议') === null, '薪资面议 → null');
check(R.parseYears('3-5年').min === 3, '3-5年 → min 3');
check(R.parseYears('经验不限') === null, '经验不限 → null');
check(R.parseYears('5年以上').max === 99, '5年以上 → max 99');
check(R.eduRank('本科') === 4 && R.eduRank('硕士') === 5, '学历梯度');
check(R.norm('Spring Boot') === 'springboot', 'norm 抹掉空格');
check(R.dice('java后端开发', 'java后端开发工程师') > 0.6, 'bigram：同类标题相似度 > 0.6');

console.log('\n== 2. 明显匹配的岗位应该高分 ==');
const A = R.scoreJob(PROFILE, job({
  title: 'Java 后端开发工程师', salary: '30-50K', location: '深圳·南山区',
  experience: '5-10年', education: '本科',
  skills: ['Java', 'Spring Boot', 'MySQL', 'Redis'],
  description: '负责后端服务开发，要求熟悉 Java、Spring Boot、MySQL、Redis，有微服务与分布式经验'
}));
console.log('    → ' + A.score + ' 分 ' + JSON.stringify(A.dims));
check(A.score >= 80, '完全匹配 ≥ 80（实际 ' + A.score + '）');
check(A.verdict === 'strong', '档位 = strong');
check(!A.blockers.length, '无硬伤');

console.log('\n== 3. 方向不对的岗位应该低分 ==');
const B = R.scoreJob(PROFILE, job({
  title: '前端开发工程师', salary: '20-35K', location: '深圳',
  experience: '3-5年', education: '本科', skills: ['Vue', 'React'],
  description: '负责 H5 与小程序开发'
}));
console.log('    → ' + B.score + ' 分 ' + JSON.stringify(B.dims));
check(B.score < 60, '前端岗 < 60（实际 ' + B.score + '）');
check(B.verdict === 'weak', '档位 = weak');

console.log('\n== 4. 城市不符必须封顶 ==');
const C = R.scoreJob(PROFILE, job({
  title: 'Java 后端开发工程师', salary: '30-50K', location: '北京·朝阳区',
  experience: '5-10年', education: '本科',
  skills: ['Java', 'Spring Boot', 'MySQL', 'Redis'],
  description: '熟悉 Java、Spring Boot、MySQL、Redis、微服务、分布式'
}));
console.log('    → ' + C.score + ' 分 ' + JSON.stringify(C.dims) + ' 硬伤=' + JSON.stringify(C.blockers));
check(C.score <= R.CAP_BLOCKED, '城市不符 ≤ ' + R.CAP_BLOCKED + '（实际 ' + C.score + '）');
check(C.blockers.some((b) => b.indexOf('城市不符') >= 0), '硬伤里写明城市不符');
check(C.verdict === 'weak', '城市不符不会落到 strong/partial');

console.log('\n== 5. 排除词命中封顶更狠 ==');
const D = R.scoreJob(PROFILE, job({
  title: 'Java 后端开发工程师（外包驻场）', salary: '30-50K', location: '深圳·南山区',
  experience: '5-10年', education: '本科',
  skills: ['Java', 'Spring Boot', 'MySQL', 'Redis'],
  description: '熟悉 Java、Spring Boot、微服务、分布式'
}));
console.log('    → ' + D.score + ' 分 硬伤=' + JSON.stringify(D.blockers));
check(D.score <= R.CAP_EXCLUDED, '命中排除词 ≤ ' + R.CAP_EXCLUDED + '（实际 ' + D.score + '）');
check(D.blockers.some((b) => b.indexOf('外包') >= 0), '硬伤里写明命中的排除词');

console.log('\n== 6. 薪资面议不能当 0 分处理 ==');
const E = R.scoreJob(PROFILE, job({
  title: 'Java 后端开发工程师', salary: '薪资面议', location: '深圳·南山区',
  experience: '5-10年', education: '本科',
  skills: ['Java', 'Spring Boot', 'MySQL', 'Redis'],
  description: '熟悉 Java、Spring Boot、微服务、分布式'
}));
console.log('    → ' + E.score + ' 分 ' + JSON.stringify(E.dims));
check(E.dims.hard >= 14, '面议时硬性维度不塌（实际 ' + E.dims.hard + '/20）');
check(E.score >= 80, '面议岗位整体仍可高分（实际 ' + E.score + '）');

console.log('\n== 7. 空画像不能把分数打到 0 ==');
const F = R.scoreJob({}, job({
  title: 'Java 后端开发工程师', salary: '30-50K', location: '深圳',
  experience: '5-10年', education: '本科', skills: ['Java']
}));
console.log('    → ' + F.score + ' 分 missing=' + F.missing);
check(F.score >= 30 && F.score <= 60, '空画像落在中性区间（实际 ' + F.score + '）');
check(F.missing === true, '标记为画像不全');

console.log('\n== 8. 资历过高只轻扣 ==');
const G = R.scoreJob(PROFILE, job({
  title: 'Java 后端开发工程师', salary: '30-50K', location: '深圳·南山区',
  experience: '1-3年', education: '本科',
  skills: ['Java', 'Spring Boot', 'MySQL', 'Redis'],
  description: '熟悉 Java、Spring Boot、微服务、分布式'
}));
console.log('    → ' + G.score + ' 分 level=' + G.dims.level + '/15');
check(G.dims.level >= 12, '超出年限上限只轻扣，不低于 12/15（实际 ' + G.dims.level + '）');

console.log('\n== 9. 性能：537 条全量 < 2000ms ==');
const many = [];
for (let i = 0; i < 537; i++) {
  many.push(job({
    id: 'j' + i,
    title: ['Java 后端开发工程师', '高级 Java 工程师', '后端架构师', '前端开发', '产品经理'][i % 5],
    salary: ['30-50K', '25-40K', '薪资面议', '15-25K', '40-60K'][i % 5],
    location: ['深圳·南山区', '深圳·宝安区', '北京', '广州', '深圳'][i % 5],
    experience: ['5-10年', '3-5年', '经验不限', '1-3年'][i % 4],
    education: ['本科', '大专', '硕士', '不限'][i % 4],
    skills: [['Java', 'Spring Boot'], ['Redis'], ['Vue'], ['Java', 'MySQL']][i % 4],
    description: '负责系统设计与开发，熟悉 Java、Spring Boot、MySQL、Redis、微服务、分布式者优先'
  }));
}
const t0 = Date.now();
const all = R.scoreAll(PROFILE, many, 1);
const elapsed = Date.now() - t0;
console.log('    → 537 条耗时 ' + elapsed + 'ms，分布 ' + JSON.stringify({
  strong: all.stats.strong, partial: all.stats.partial, weak: all.stats.weak
}));
check(elapsed < 2000, '537 条 < 2000ms（实际 ' + elapsed + 'ms）');
check(all.stats.total === 537, '全部打分（' + all.stats.total + ' 条）');
check(all.stats.strong > 0 && all.stats.weak > 0, '分档有区分度，不是全挤一档');
check(Object.keys(all.scores).length === 537, 'scores 按 id 建索引');

console.log('\n== 10. 排序可用性：高分必须排在低分前 ==');
const sorted = many.map((j) => all.scores[j.id].score).sort((a, b) => b - a);
check(sorted[0] >= sorted[sorted.length - 1], '分数区间 ' + sorted[sorted.length - 1] + ' ~ ' + sorted[0]);

console.log('\n== 11. 重算不能冲掉已付费的 AI 分 ==');
const aiId = many[0].id;
const prevScores = Object.assign({}, all.scores, {
  [aiId]: {
    score: 96, verdict: 'strong', by: 'ai', v: 1,
    dims: { direction: 24, ability: 36, level: 14, hard: 20 },
    model: 'deepseek-chat', fits: ['技术栈完全对口'], risks: [], advice: '投'
  },
  // 版本过期的 AI 分：画像改过了，理应作废重算
  'stale-ai': { score: 90, verdict: 'strong', by: 'ai', v: 0, dims: { direction: 20, ability: 30, level: 10, hard: 20 } }
});
const rerun = R.scoreAll(PROFILE, many, 1, prevScores);
check(rerun.scores[aiId].by === 'ai' && rerun.scores[aiId].score === 96, '画像未变的 AI 分原样保留');
check(rerun.stats.keptAi === 1, '保留条数统计正确（' + rerun.stats.keptAi + '）');
check(rerun.scores[aiId].dims.ability === 36, 'AI 判的两维没被规则值覆盖');
const rest = Object.keys(rerun.scores).filter((k) => k !== aiId);
check(rest.every((k) => rerun.scores[k].by !== 'ai'), '其余条目重新按规则算');
check(Object.keys(rerun.scores).length === 537, '总条数不变（' + Object.keys(rerun.scores).length + '）');

const rerun2 = R.scoreAll(PROFILE, many, 2, prevScores);
check(rerun2.scores[aiId].by !== 'ai', '画像版本变了则 AI 分作废（v1 的分不适用于 v2）');

console.log('\n=== 结果：FAIL ' + fails + ' ===');
process.exit(fails ? 1 : 0);
