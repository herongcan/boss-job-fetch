// 「校验下架」的任务规划（纯函数，不碰 DOM、不碰 storage）。
// 后台（Service Worker）和导出页都要用同一套判定，否则按钮上写的「待查 N 条」
// 和真正下发的任务会对不上。
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ValidatePlan = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  // 一次下发全部待查记录：不再按 50 条分批，点一次就把所有需要复查的岗位都查完。
  // 单条节奏、冷却与熔断仍在内容脚本里（遇到连续风控会自动中断，已下的结论照常回写）。
  const BATCH = Infinity;

  // 按本地自然日比较：职位每天都会更新，当天确认在招的当天不重复查，
  // 过了零点自动回到「待查」——这就是每日重置可校验数量的口径。
  function sameLocalDay(a, b) {
    const da = new Date(Number(a));
    const db = new Date(Number(b));
    return da.getFullYear() === db.getFullYear()
      && da.getMonth() === db.getMonth()
      && da.getDate() === db.getDate();
  }

  /**
   * 这条记录还需不需要校验。
   * - 已经标了下架（closedAt）：永久退出校验，不参与每日重置
   * - 今天已经确认过在招（aliveAt 与当前同一自然日）：今天跳过，明天重新可查
   * - 其余（从没查过、昨天或更早确认在招）：要查
   *
   * @param {object} job 岗位记录
   * @param {number} [now] 当前时间戳（毫秒），便于测试注入
   * @returns {boolean}
   */
  function needsCheck(job, now) {
    if (!job || !job.id) return false;
    if (job.closedAt) return false;
    const at = now == null ? Date.now() : now;
    if (job.aliveAt && sameLocalDay(job.aliveAt, at)) return false;
    return true;
  }

  function pendingCount(jobs, now) {
    const at = now == null ? Date.now() : now;
    return (Array.isArray(jobs) ? jobs : []).filter((job) => needsCheck(job, at)).length;
  }

  // 从未校验过的排在前面（先处理最可能是死数据的），同档按时间从旧到新
  function stampOf(job) {
    if (job.aliveAt) return job.aliveAt;
    const parsed = Date.parse(job.crawlTime || '');
    return Number.isFinite(parsed) ? parsed : 0;
  }

  /**
   * 生成一批校验任务。
   *
   * @param {object[]} jobs 全部岗位
   * @param {number} [limit] 本次最多下发多少条，不传则全部下发
   * @param {number} [now] 当前时间戳（毫秒）
   * @returns {{remaining:number, tasks:Array<{id:string, title:string}>}}
   */
  function buildTasks(jobs, limit, now) {
    const at = now == null ? Date.now() : now;
    const cap = Number(limit) > 0 ? Math.floor(Number(limit)) : BATCH;
    const all = (Array.isArray(jobs) ? jobs : [])
      .filter((job) => needsCheck(job, at))
      .sort((a, b) => {
        const aSeen = a.aliveAt ? 1 : 0;
        const bSeen = b.aliveAt ? 1 : 0;
        if (aSeen !== bSeen) return aSeen - bSeen;
        const diff = stampOf(a) - stampOf(b);
        if (diff !== 0) return diff;
        return String(a.id).localeCompare(String(b.id));
      });
    return {
      remaining: all.length,
      tasks: all.slice(0, cap).map((job) => ({ id: String(job.id), title: job.title || '' }))
    };
  }

  return {
    BATCH: BATCH,
    sameLocalDay: sameLocalDay,
    needsCheck: needsCheck,
    pendingCount: pendingCount,
    buildTasks: buildTasks
  };
});
