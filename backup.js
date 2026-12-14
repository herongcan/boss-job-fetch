/**
 * backup.js — 本地数据的备份文件格式与恢复策略
 *
 * 存在的理由：chrome.storage.local 只有一个副本，误点「清空数据」、
 * 卸载重装、换电脑，数据就没了。岗位是爬来的，评分是花钱买的，
 * 都值得有一份能落盘的文件。
 *
 * 三个边界，写在前面：
 *   1. **不备份 API Key**。备份文件会被随手扔进网盘、发给别人，
 *      key 一旦进去就再也收不回来。恢复后自己重填一次即可。
 *   2. **分数跟画像版本绑定**。scores 里的每条记录都带 v（profileVersion），
 *      画像版本对不上就不导入分数——宁可重算，也不要出现「v3 的分数挂在 v5 的画像上」。
 *   3. **恢复默认是合并而不是覆盖**。大多数场景是「清空时手滑了」或「换机器」，
 *      合并能把伤害降到最低；覆盖要用户明确选。
 *   4. **收藏按并集合并，不跟岗位走**。favorites 是独立键（jobId → 时间戳），
 *      岗位被重新采集覆盖时它活得好好的，所以备份里有它、恢复时取并集：
 *      只在备份里有 → 加进来；两边都有 → 留较早的时间戳（首次收藏才是真的）。
 *      旧备份没有这个字段就一个都不动，不能因为「备份里没有」就当用户取消了收藏。
 *
 * 本模块是纯函数，不碰 chrome.*，可以 Node 直接测。
 */

(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Backup = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const SCHEMA = 'boss-job-fetch/backup';
  const SCHEMA_VERSION = 1;
  // chrome.storage.local 的默认配额。manifest 没申请 unlimitedStorage，
  // 所以这就是硬上限——超了 set 直接抛 QUOTA_BYTES。
  const QUOTA_BYTES = 10 * 1024 * 1024;

  function fail(error) {
    return { ok: false, error: error };
  }

  function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }

  function hasProfile(profile) {
    return !!(profile && Array.isArray(profile.titles) && profile.titles.length);
  }

  /**
   * 收藏的时间戳历史上存过两种形状：侧栏写的是毫秒数，
   * 早期手搓数据里有 { at: 毫秒 }。统一折成数字，认不出来就给 0（表示"时间未知"）。
   * 0 在合并时被当作「没有时间」，不会把有效时间戳顶掉。
   */
  function favTime(value) {
    if (typeof value === 'number') return isFinite(value) && value > 0 ? value : 0;
    if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value) || 0;
    if (isPlainObject(value)) return favTime(value.at);
    return 0;
  }

  /**
   * 清洗收藏表：只留 jobId → 时间戳，丢掉 null / 布尔这类脏值。
   * 收藏没有分数那种「依赖画像」的问题，唯一的风险是 id 是数字还是字符串——
   * 统一成字符串，跟 storage 里其它以 id 为键的结构保持一致。
   */
  function sanitizeFavorites(map) {
    const out = {};
    if (!isPlainObject(map)) return out;
    for (const key of Object.keys(map)) {
      const id = String(key).trim();
      if (!id) continue;
      out[id] = favTime(map[key]);
    }
    return out;
  }

  function byteSize(value) {
    const text = JSON.stringify(value);
    if (typeof TextEncoder === 'function') return new TextEncoder().encode(text).length;
    // 老环境兜底：按 UTF-8 粗略估，中文按 3 字节
    return unescape(encodeURIComponent(text)).length;
  }

  // ---- 导出 ----

  /**
   * 生成备份对象。调用方给的是「当前 storage 里的原样数据」，这里只做整形和计数，
   * 不改内容——备份的可信度来自「原样」，任何重写都会让人怀疑丢字段。
   */
  function buildBackup(input) {
    const source = input || {};
    const jobs = Array.isArray(source.jobs) ? source.jobs : [];
    const scores = isPlainObject(source.scores) ? source.scores : {};
    const profile = isPlainObject(source.profile) ? source.profile : null;
    // 收藏原样带上，不在这里改形状：备份要能原样还原，任何"顺手整形"
    // 都可能让下次恢复少一个字段。形状统一放到 sanitizeFavorites 里做，
    // 那是恢复路径的事，出问题也只影响这一次合并。
    const favorites = isPlainObject(source.favorites) ? source.favorites : {};
    const scoreKeys = Object.keys(scores);
    let ai = 0;
    for (const key of scoreKeys) {
      if (scores[key] && scores[key].by === 'ai') ai++;
    }
    return {
      schema: SCHEMA,
      schemaVersion: SCHEMA_VERSION,
      exportedAt: new Date().toISOString(),
      extension: String(source.extension || ''),
      counts: {
        jobs: jobs.length,
        withDetail: jobs.filter((job) => job && job.description).length,
        scores: scoreKeys.length,
        aiScores: ai,
        favorites: Object.keys(favorites).length
      },
      profile: profile,
      profileVersion: Number(source.profileVersion) || 0,
      jobs: jobs,
      scores: scores,
      favorites: favorites
    };
  }

  // ---- 解析 ----

  /**
   * 解析备份文件内容。
   * 除了自家格式，还兼容「下载 JSON」产出的裸数组——那个文件只有岗位，
   * 但用户手上最可能有的就是它，能用就别让人重爬。
   */
  function parseBackup(text) {
    if (typeof text !== 'string' || !text.trim()) return fail('文件是空的');

    let raw;
    try {
      raw = JSON.parse(text);
    } catch (error) {
      return fail('不是合法的 JSON 文件：' + ((error && error.message) || error));
    }

    let backup;
    let kind = 'backup';
    if (Array.isArray(raw)) {
      // 「下载 JSON」的产物：纯岗位数组，没有评分和画像
      kind = 'jobs-only';
      backup = { profile: null, profileVersion: 0, jobs: raw, scores: {} };
    } else if (isPlainObject(raw)) {
      if (raw.schema !== SCHEMA) {
        if (!Array.isArray(raw.jobs)) return fail('不是本扩展的备份文件（缺少 schema 标记，也没有 jobs 数组）');
        // 手搓或旧版本的备份：字段都在，只是没有标记
        kind = 'unmarked';
      }
      backup = raw;
    } else {
      return fail('文件内容既不是对象也不是数组');
    }

    if (!Array.isArray(backup.jobs)) return fail('备份里没有 jobs 数组');

    const jobs = [];
    let dropped = 0;
    for (const job of backup.jobs) {
      if (!isPlainObject(job) || job.id === undefined || job.id === null || job.id === '') {
        dropped++;
        continue;
      }
      jobs.push(job);
    }
    if (!jobs.length) return fail('备份里没有一条有效的岗位记录（每条都需要 id）');

    const scores = isPlainObject(backup.scores) ? backup.scores : {};
    const profile = isPlainObject(backup.profile) ? backup.profile : null;
    // 有没有这个字段比有多少条更重要：有字段而空 = 当时确实一条没收藏，
    // 没字段 = 旧版本导出的，恢复时不能拿它去清空本地收藏
    const hasFavorites = isPlainObject(backup.favorites);
    const favorites = hasFavorites ? sanitizeFavorites(backup.favorites) : {};
    let aiScores = 0;
    const scoreKeys = Object.keys(scores);
    for (const key of scoreKeys) {
      if (scores[key] && scores[key].by === 'ai') aiScores++;
    }

    return {
      ok: true,
      kind: kind,
      backup: backup,
      summary: {
        jobs: jobs.length,
        withDetail: jobs.filter((job) => job.description).length,
        scores: scoreKeys.length,
        aiScores: aiScores,
        favorites: Object.keys(favorites).length,
        hasFavorites: hasFavorites,
        droppedJobs: dropped,
        exportedAt: typeof backup.exportedAt === 'string' ? backup.exportedAt : '',
        extension: typeof backup.extension === 'string' ? backup.extension : '',
        profile: profile,
        profileVersion: Number(backup.profileVersion) || 0,
        bytes: byteSize({ jobs: jobs, scores: scores, profile: profile, favorites: favorites })
      }
    };
  }

  // ---- 恢复 ----

  /**
   * 同一条岗位，本地和备份各有一份时该信谁。
   * 详情是采集链路里最贵的一环（要开详情页、可能被限流），谁有详情信谁；
   * 都有或都没有时比字段数，仍然平手就信备份——备份是「当时的完整快照」。
   */
  function pickRicher(local, incoming) {
    const localDetail = !!local.description;
    const incomingDetail = !!incoming.description;
    if (localDetail !== incomingDetail) return incomingDetail ? incoming : local;
    const localKeys = Object.keys(local).length;
    const incomingKeys = Object.keys(incoming).length;
    if (localKeys !== incomingKeys) return incomingKeys > localKeys ? incoming : local;
    return incoming;
  }

  function mergeJobs(localJobs, incomingJobs) {
    const byId = new Map();
    for (const job of localJobs) byId.set(String(job.id), job);
    let added = 0;
    let updated = 0;
    let kept = 0;
    for (const job of incomingJobs) {
      const key = String(job.id);
      const local = byId.get(key);
      if (!local) {
        // Map 保持插入序：新增的岗位自然排在本地之后
        byId.set(key, job);
        added++;
        continue;
      }
      const winner = pickRicher(local, job);
      if (winner === job) {
        byId.set(key, job);
        updated++;
      } else {
        kept++;
      }
    }
    return { jobs: Array.from(byId.values()), added, updated, kept };
  }

  /**
   * 算出「这次恢复会发生什么」，不落库。
   * UI 拿这个结果也能做预览，避免「点了确认才知道影响了 700 条」。
   *
   * @param {object} backup   parseBackup 返回的 backup
   * @param {object} current  { jobs, scores, profile, profileVersion }
   * @param {string} mode     'merge' | 'replace'
   */
  function planRestore(backup, current, mode) {
    if (!backup || !Array.isArray(backup.jobs)) return fail('备份内容不可用');
    const replace = mode === 'replace';
    const cur = current || {};
    const localJobs = Array.isArray(cur.jobs) ? cur.jobs : [];
    const localScores = isPlainObject(cur.scores) ? cur.scores : {};
    const localProfile = isPlainObject(cur.profile) ? cur.profile : null;
    const localVersion = Number(cur.profileVersion) || 0;

    const incomingJobs = backup.jobs;
    const incomingScores = isPlainObject(backup.scores) ? backup.scores : {};
    const incomingVersion = Number(backup.profileVersion) || 0;

    const warnings = [];

    // ---- 岗位 ----
    let jobs;
    let jobStats;
    if (replace) {
      jobs = incomingJobs.slice();
      jobStats = { added: incomingJobs.length, updated: 0, kept: 0, removed: localJobs.length };
    } else {
      const merged = mergeJobs(localJobs, incomingJobs);
      jobs = merged.jobs;
      jobStats = { added: merged.added, updated: merged.updated, kept: merged.kept, removed: 0 };
      if (jobStats.kept > 0) {
        warnings.push(`${jobStats.kept} 条同 ID 岗位本地版本更完整（有详情），已保留本地版本`);
      }
    }

    // ---- 画像 ----
    // 合并模式下只有「当前压根没画像」才采用备份的画像；
    // 覆盖模式下连画像一起还原，否则分数版本必然对不上。
    let profile = localProfile;
    let profileVersion = localVersion;
    let profileSource = 'keep';
    if ((replace || !hasProfile(localProfile)) && hasProfile(backup.profile)) {
      profile = backup.profile;
      profileVersion = incomingVersion;
      profileSource = 'backup';
    }

    // ---- 分数 ----
    // 分数是「画像 + 岗位」的函数。版本对不上就不导入，理由见文件头第 2 条。
    const versionMatches = profileVersion === incomingVersion;
    const incomingScoreKeys = Object.keys(incomingScores);
    const jobIds = new Set(jobs.map((job) => String(job.id)));
    let scores;
    let scoreStats = { imported: 0, ai: 0, orphan: 0, skipped: 0 };

    if (!incomingScoreKeys.length) {
      scores = replace ? {} : localScores;
    } else if (!versionMatches) {
      scores = replace ? {} : localScores;
      scoreStats.skipped = incomingScoreKeys.length;
      warnings.push(
        `备份的评分基于画像 v${incomingVersion || '?'}，与当前 v${profileVersion || '?'} 不一致，未导入；` +
          `规则分将按当前画像重算，AI 精判需要重跑`
      );
    } else {
      scores = replace ? {} : Object.assign({}, localScores);
      for (const key of incomingScoreKeys) {
        if (!jobIds.has(String(key))) {
          scoreStats.orphan++;
          continue;
        }
        scores[key] = incomingScores[key];
        scoreStats.imported++;
        if (incomingScores[key] && incomingScores[key].by === 'ai') scoreStats.ai++;
      }
      if (scoreStats.orphan > 0) {
        warnings.push(`${scoreStats.orphan} 条评分找不到对应岗位，已跳过`);
      }
    }

    // ---- 收藏 ----
    // 和分数不一样，收藏不依赖画像、也不算"可重算"的东西，丢了就是用户白点了。
    // 所以：能合就合，拿不准就不动。
    //   - 备份里没这个字段（旧版本导出）→ null，一个都不碰，哪怕选了覆盖；
    //   - 合并 → 并集，同一条取较早的时间戳（首次收藏才是真的）；
    //   - 覆盖 → 以备份为准，本地多出来的收藏会没，这事必须提前说清。
    const hasFavField = isPlainObject(backup.favorites);
    const incomingFav = hasFavField ? sanitizeFavorites(backup.favorites) : {};
    const localFav = isPlainObject(cur.favorites) ? sanitizeFavorites(cur.favorites) : {};
    const incomingFavKeys = Object.keys(incomingFav);
    const localFavCount = Object.keys(localFav).length;
    let favorites = null;
    let favAdded = 0;
    let favCleared = 0;

    if (!hasFavField) {
      if (localFavCount > 0) {
        warnings.push(`这份备份没有收藏记录（较早版本导出的），本地 ${localFavCount} 条收藏已保留`);
      }
    } else if (replace) {
      favorites = incomingFav;
      // 算「本地有、备份没有」的条数：两边 id 集合不一定谁包含谁，
      // 不能拿总数相减，那会把"备份有本地没有"的也算进清除数里
      for (const key of Object.keys(localFav)) {
        if (!Object.prototype.hasOwnProperty.call(incomingFav, key)) favCleared++;
      }
      if (favCleared > 0) {
        warnings.push(`覆盖会清掉本地多出来的 ${favCleared} 条收藏`);
      }
    } else {
      favorites = Object.assign({}, localFav);
      for (const key of incomingFavKeys) {
        const mine = Object.prototype.hasOwnProperty.call(localFav, key) ? localFav[key] : null;
        if (mine === null) {
          favorites[key] = incomingFav[key];
          favAdded++;
        } else {
          // 0 表示时间未知，此时留已知的那个；都未知就还是 0
          favorites[key] = mine && incomingFav[key] ? Math.min(mine, incomingFav[key]) : mine || incomingFav[key] || 0;
        }
      }
      // 备份里的收藏可能找不到对应岗位（清空后重新采集还没采到）——不删，
      // 它本来就设计成跟着 id 走，岗位回来了星标自然也回来
    }
    const favTotal = favorites ? Object.keys(favorites).length : localFavCount;

    return {
      ok: true,
      mode: replace ? 'replace' : 'merge',
      jobs: jobs,
      scores: scores,
      profile: profile,
      profileVersion: profileVersion,
      profileSource: profileSource,
      // null 的含义是「本次不要动 storage 里的 favorites」
      favorites: favorites,
      stats: {
        jobs: jobs.length,
        added: jobStats.added,
        updated: jobStats.updated,
        kept: jobStats.kept,
        removed: jobStats.removed,
        scores: scoreStats.imported,
        ai: scoreStats.ai,
        orphanScores: scoreStats.orphan,
        skippedScores: scoreStats.skipped,
        favorites: favTotal,
        favAdded: favAdded,
        favCleared: favCleared
      },
      warnings: warnings,
      bytes: byteSize({ jobs: jobs, scores: scores, profile: profile, favorites: favorites || localFav })
    };
  }

  /**
   * 写入前先算会不会撑爆配额。
   * 提前拦比让 set 抛 QUOTA_BYTES 好：那个报错只会甩一句英文，用户不知道要删什么。
   */
  function quotaCheck(plan) {
    const bytes = (plan && plan.bytes) || 0;
    return {
      ok: bytes <= QUOTA_BYTES,
      bytes: bytes,
      quota: QUOTA_BYTES,
      percent: Math.min(100, Math.round((bytes / QUOTA_BYTES) * 100))
    };
  }

  return {
    SCHEMA: SCHEMA,
    SCHEMA_VERSION: SCHEMA_VERSION,
    QUOTA_BYTES: QUOTA_BYTES,
    buildBackup: buildBackup,
    parseBackup: parseBackup,
    planRestore: planRestore,
    quotaCheck: quotaCheck,
    _pickRicher: pickRicher,
    _sanitizeFavorites: sanitizeFavorites
  };
});
