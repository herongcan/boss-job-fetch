# CHANGELOG

> 用途：把「manifest 版本号」和「方案文档里的节点」对上。
> 起因：v2.0 / v2.1 / v2.2 三个发版点在文档里都有「这一版验证什么」，实际一路 1.16 → 1.33 没停过，
> 谁也没验证过。这份表把历史补齐，并把往后怎么编号定死，避免继续漂。
> 数据来源：`git log --reverse -- manifest.json`，版本号取自各 commit 的 `manifest.json`。

---

## 1. 版本对照表

### 1.1 v2 之前（采集器时代）

| 版本 | commit | 日期 | 关键变更 |
| --- | --- | --- | --- |
| 1.0 | `3b8412e` | 11-17 | 初始化：拦截采集、导出 Excel / JSON |
| 1.1 | `671db9d` | 11-21 | 数据页表头支持排序 |
| 1.2 | `9c53f69` | 12-03 | 改为侧边栏 + 长驻控制台 |
| 1.3 | `31cf8e4` | 12-03 | 数据页前端分页 |
| 1.12 | `4092583` | 12-07 | 数据页交互与岗位解析全面升级（版本号一次跳了 9 位，当时没记录原因） |
| 1.13 | `f5bde23` | 12-07 | 补全去上限 + 用户手册 |
| 1.14 | `0392295` | 12-07 | 修复刷新后主题回退浅色 |
| 1.15 | `9cf3d87` | 12-07 | 详情行高亮定位 |

### 1.2 v2 规则分与 AI 打分

| 版本 | commit | 日期 | 关键变更 | 文档节点 |
| --- | --- | --- | --- | --- |
| 1.16 | `57a92a7` | 12-11 | 求职画像设置页（`options.html/js`） | v2.0 S1 |
| **1.17** | `cb735de` | 12-11 | 规则层契合度打分 + 数据页排序/阈值 | v2.0 S2 → **v2.0 里程碑落在这里** |
| 1.18 | `1fb0c11` | 12-11 | BYOK 单条 AI 精判 + toast 避让 | v2.1 S3 |
| 1.19 | `09a4f36` | 12-11 | 修复思考型模型空正文导致 AI 测试误报 `BAD_JSON` | v2.1 S3 补丁 |
| **1.20** | `b289c32` | 12-11 | 批量 AI 打分队列 + 进度控制（`alarms` 驱动） | v2.1 S4 → **v2.1 里程碑落在这里** |

### 1.3 v2.1 批量沟通

| 版本 | commit | 日期 | 关键变更 | 文档节点 |
| --- | --- | --- | --- | --- |
| 1.21 | `1a0caa3` | 12-11 | 数据备份与恢复 | **排期外插队**（commit message 误标为 S5） |
| 1.22 | `5951989` | 12-11 | 数据页一键打招呼：填话术不代发 | **排期外插队**（v2.1 之前的口子） |
| 1.23 | `dd89245` | 12-11 | 打开的页面钉在当前窗口，无痕下不再跳普通窗口 | 插队修复 |
| 1.24 | `a6d66a3` | 12-11 | 窗口定位加无痕交叉校验 | 插队修复 |
| 1.25 | `ba0a6b0` | 12-11 | 批量沟通 B 档：勾选 → 逐条填话术 → 人按 Enter | v2.1 S5 |
| 1.26 | `0e7a01f` | 12-12 | 改为人工点「立即沟通」，不代点代发 | v2.1 S6 回退 |
| 1.27 | `8328378` | 12-12 | 单条恢复自动代点；判定改为四路并联 + `unverified` 标黄 | v2.1 S6 |
| 1.28 | `03419e5` | 12-12 | 批量改为键盘流（空格发这一条） | v2.1 S6 |
| 1.29 | `895bb70` | 12-12 | 发出后自动关页，只关扩展自己开的标签页 | v2.1 S6 |
| 1.30 | `81aa5ef` | 12-12 | 批量改为全自动代点 + 每条随机停留 18–45 秒 | v2.1 S6 |
| 1.31 | `9a1a0d9` | 12-13 | 沟通链路控制台日志（DevTools 侧） | v2.1 S6 |
| **1.32** | `194967d` | 12-13 | 沟通日志写进侧边栏控制台，一条三行 | **v2.2 里程碑落在这里**（四路判定 + 全自动 + 日志齐了） |

### 1.4 文档对齐

| 版本 | 日期 | 关键变更 | 说明 |
| --- | --- | --- | --- |
| 1.33 | 12-13 | 侧边栏补「AI 打分 / 批量沟通」两条只读进度与暂停·继续 | R2。此前跑批量时只盯侧栏看不到还剩几条，容易误判卡住 |
| 1.34 | 12-13 | **修复**：AI 批量打分无视勾选，永远按范围扫全库 | 勾选集合进 `scoreTask.ids`，`scope=picked`；勾了即授权，不再按规则分 60 分二次筛选；名单全失效时暂停并说明，不再静默「已完成 0 条」 |
| 1.35 | 12-14 | 岗位收藏：侧栏详情层「☆ 收藏」+ 列表页「只看已收藏」筛选与星标 | `favorites` 独立键（不写进 job，避免被重新采集覆盖）；两页靠 `storage.onChanged` 实时联动（备份快照欠账在 1.36 补上） |
| 1.36 | 12-14 | **补齐欠账**：收藏纳入备份快照，恢复按并集合并 | `buildBackup` 带上 `favorites`；合并取并集、同一条留较早时间戳；旧备份没有该字段就一条不动（覆盖模式也不动），覆盖真会清掉本地收藏时先在预览里警告 |
| 1.37 | 12-14 | BOSS 页面深色：整页反色 + 侧栏顶栏开关 | `page-dark.js` 在 `document_start` 给 html 加类名反色，图片/视频/iframe/二维码再反回来（逆变换顺序相反）；开关存 storage `pageDark`，所有 zhipin 标签页实时跟随；html 的 class 被 BOSS 抹掉时自动补回；打印时去掉反色 |
| 1.38 | 12-14 | 公司简介预览：详情层按钮，当前 BOSS 页现抓、弹窗排版、**不落库** | `company-intro.js`（纯 DOM）先按「公司介绍」标题定位、再退到最长段落兜底，档案短句不会被误当正文；`companyIntro` 消息只读不写；弹窗复用 JD 排版，jobId 对不上时明确提示，关掉即弃 |
| 1.39 | 12-14 | 列表页加行业筛选：选项按条数排序，脏值压空格归一，缺字段的旧记录归到「未标注」 | 数据页 `filterIndustry` 下拉与地区下拉同构；`industryOf` 只做去噪不做拆词（拆开会让一条岗位出现在多个行业里，条数之和超过总数）；与搜索/地区/契合度/收藏并列叠加；清除筛选一次复位 |
| 1.40 | 12-14 | 公司简介补内容：职位页没有长介绍时，一键后台打开该公司主页抓，读完即关 | `company-intro.js` 增加 `extractHomeUrl`（只认侧栏公司卡片的 `/gongsi/<id>.html`，推荐公司的链接不取）；`textAfterTitle` 先读标题的下一个兄弟，公司主页的行业/规模行不再混进正文；`background.js` 白名单 + 隐藏标签页 + 15s 超时 + 内容脚本重试，`finally` 必关页；面板标题两行完整显示，失败给原因与重试，仍零落库 |
| 1.41 | 12-15 | 行业筛选改两级：仿 BOSS 的左栏分类 + 右栏组内行业，内置官方行业树 | 新增 `industry-taxonomy.js`（14 个一级组；`keyOf` 归一空格/全角括号/斜杠；名单外归「其他」，空值仍是「未标注」）；数据页下拉换成按钮 + 面板，左栏只切浏览、右栏「整组 / 叶子」才筛；`industryGroup` 与 `industryFilter` 分开存，标签写 `互联网/AI › 人工智能`；点外面/Esc 收起，筛选不落库 |
| 1.42 | 12-15 | 公司简介改成按 jobId 静默两跳：不再读「当前页」，也不再开标签页 | `content.js` 新增 `readIntroJob`：详情页 HTML → 侧栏 `/gongsi/` 链接 → 公司主页 HTML，两跳都走 `fetch`，被风控时由屏外同源 `iframe` 跑挑战脚本（`loadFrame` 泛化成任意同源 URL）；不再要求「当前标签页正好是这条岗位」，列表页/数据页都能点；面板文案改为「静默回捞 · 不开标签页 · 不写入本地数据」，来源标「公司主页 / 职位页片段 / 经安全验证通道」；删除 `background.js` 的开页抓取整段（`safeCompanyHome` / `waitTabComplete` / `readCompanyHomeIntro` / `companyIntroFromHome`） |
| 1.43 | 12-15 | 行业树按 BOSS 官方面板重抄：15 组 / 143 个叶子，修掉「其他」组暴涨 | `industry-taxonomy.js` 整体重写（v1.41 那份是自造词，官方词对不上大批掉进兜底「其他」）；组名改官方版（服务业、消费品/批发/零售、广告/传媒/文化/体育、制造业、制药/医疗、汽车、交通运输/物流、政府/非营利组织/其他）；`ALIAS` 补到 40+ 条兜住 v1.41 自造词；官方自带的重复词「仪器仪表/工业自动化」只认先出现的电子组；单测钉死每组项数 + 143 词无一落兜底 |
| 1.44 | 12-15 | 修公司简介真机失败：无应答文案误导 + 扩展更新后旧标签页自动补注入 | `introFailText` 补 `no-script` / `short` / `http-xxx` 映射（原来 reason=no-script 落到默认文案「页面上没有可读介绍段落」）；失败提示末尾加「诊断：原因 · lastError」小字；`openCompanyIntro` 改为遍历所有 BOSS 标签页（验证页排最后），无应答时 `chrome.scripting.executeScript` 自动补注入 `company-intro.js`+`content.js` 再重试；`content.js` 顶部加 `__bjfContentLoaded` 防重复注入叠加监听；`e2e-intro-fetch` 加 10 项：文案/诊断码/补注入幂等/验证页排序/无应答自愈全链路 |

---

## 2. 里程碑与 tag

历史 commit 都在，所以补 tag 不用改写历史：

| tag | 指向 | manifest 版本 | 含义 |
| --- | --- | --- | --- |
| `milestone-v2.0` | `cb735de` | 1.17 | 规则分可用、契合度列可排序 —— 文档 v2.0 |
| `milestone-v2.1` | `b289c32` | 1.20 | 批量 AI 打分能断点续跑 —— 文档 v2.1 |
| `milestone-v2.2` | `194967d` | 1.32 | 批量沟通全自动 + 判定四路 + 日志可见 —— 文档 v2.2 |

用 `milestone-` 前缀而不是 `v2.0`，是为了不跟将来的真实发布 tag（`v2.0.0`）撞名。

---

## 3. 往后怎么编号

| 规则 | 说明 |
| --- | --- |
| 小改动 / 修补 | `1.33 → 1.34 → 1.35`，逐位递增，不发观察期 |
| 下一个里程碑版 | **1.40** = 文档的 v2.2 收尾（真站验证批量沟通通过） |
| 大版本 | **2.0.0** 只在 S7（状态回流）+ S8（离线授权）都完成、且真站验证过之后才跳 |
| 不为版本号造假 | 现在跳到 2.0.0 只会让人以为数据格式变了，功能上没有对应变化 |

---

## 4. 一笔没补回来的账

v2.0 的止损判据是「画像填写率 ≥ 40%」「契合度列使用率 ≥ 30%」。这两个数据需要「v2.0 发版后观察一两周」，
而 v2.1 / v2.2 紧接着就堆上去了，窗口已经错过——**这段数据永远拿不到了**，本文件也补不回来。

替代指标（不依赖用户主动填画像，比填写率可信）：

- `scores` 里 `by === 'ai'` 的条目占比 → 有多少岗位真的被精判过
- 数据页导出前的排序 / 筛选操作次数 → 契合度列到底有没有被用

取数方式：看图 / 看代码，不是看文档。这两项要等下一次真实使用才测得到。
| 1.45 | 12-15 | 公司简介真机 no-home 修复 + 切换详情自动刷新 | `company-intro.js`：`HOME_PATH_RE` 放宽到 `/gongsi/<任何非斜杠>`（BOSS 加密 id 带 `~=`，旧正则直接拒掉）；不再只认侧栏容器，全文档 `a[href*="/gongsi/"]` 按公司名/「公司主页」/卡片打分兜底，推荐/相似公司区块跳过；新增 `extractHomeInfo` 带 `homeVia`/`homeLinks` 诊断；`content.js`：侧栏没链接时抽 HTML 内嵌 `encryptBrandId` 拼 `https://www.zhipin.com/gongsi/<id>.html`（`homeVia=brand`），公司页 404 报 `home-missing` 而非 `closed`，`introFetch` 消息带公司名；`panel.js`：切换详情时开着的简介弹层自动按新岗位重取（`introSeq` 序号抢占，旧应答丢弃），`isGate` 认 `_security_check=` 重定向页；`e2e-intro-fetch` 加 8 项、`e2e-company-intro` 加 2 项 |
| 1.46 | 12-15 | 公司简介只拿到职位页截断片段时，把「为什么没拿到主页正文」摆出来 | 面板 `from:'detail'` 分支显示 `诊断：公司主页没取到：<reason> · links=…;via=…;home=…` 并保留「重试」按钮（原来片段态不给重试）；`readIntroJob` 的片段分支补 `detail` 诊断串；`e2e-company-intro` 加 2 项 |
| 1.47 | 12-15 | 侧边栏顶栏只留图标：扩展名改为零宽字符，去掉「boss直聘职位采集器」文字 | Chrome 侧边栏顶栏标题取自 manifest `name`（Chromium `SidePanelUtil::GetTitleText` → 扩展 ActionItem 文本），无 API 可隐藏，只能把 `name` 设成零宽空格 U+200B；Chrome 校验通过、扩展可正常加载，`chrome://extensions` 里名称也会变空白；工具栏提示仍由 `action.default_title` = `boss-job-fetch` 保留 |
| 1.48 | 12-18 | 新增「边刷边存」开关（默认开启）：关掉后浏览 BOSS 列表不再自动入库 | `content.js` `forward` 读到 `storage.autoSave === false` 时丢掉非 manual 来源（api-fetch/api-xhr/auto），且在记 `seen` 之前返回，重新打开后同一条还能入库；`storage.onChanged` 实时跟随，不用刷页面；手动提取、补全 JD 仍照常入库；`panel.html` 新增 `#autoSave` 勾选框（在自动补全上方），`panel.js` 默认勾选并写日志；新增 `dev/e2e-autosave.js` 11 项 |
| 1.49 | 12-21 | 新增「校验下架」：复查已存岗位是否还在招，确认下架的默认隐藏，一键清理 | 新增 `validate-plan.js`（UMD 纯函数：`needsCheck` 跳过已标下架与 7 天内确认在招、`buildTasks` 每批 50 条且从未查过的优先）；`content.js` 新增 `validate` 批任务：复用补全的 fetch→iframe 通道但不写 JD，三态判定 alive / closed / unknown，关闭文案优先于 JD 容器（`closedText` 去推荐区块，修掉关闭页保留 JD 容器被当正文的 bug），页面 canonical/og/JSON-LD 指向别的 jobId 记为 `redirect`，未知不写任何字段，节流/熔断沿用补全，结果每 5 条批量回写；`background.js` 新增 `startValidate` / `validateProgress` / `purgeOffline`，字段 `aliveAt` / `closedAt` / `closedReason` 直写 jobs（`needsDetail` 跳过已下架，补全不再占待补名额），进度存独立 `validateTask` 键；`export.html/js` 工具栏加「校验下架」「清理已下架」、筛选加「隐藏已下架(默认)/只看已下架/全部」、行灰显加「已下架」标、`getStats.offline`；`apply-queue.js` 拦已标下架岗位；新增 `dev/test-validate-plan.js` 22 项、`dev/e2e-validate.js` 全链路 |
| 1.50 | 12-21 | 修复「校验下架」点击后报「页面未就绪，请刷新 BOSS 页面」 | 新增 `collector-tab.js`（UMD）：扫 BOSS 标签页时跳过安全验证页 / discarded 页，按「上次跑任务的页 → 活动页 → 最近访问」排序；投递消息无应答（扩展重载后旧标签页内容脚本失联）时先等页面加载完，再补注入 `company-intro.js`+`content.js` 重试，仍失败换下一个标签页，全失败才报错并带尝试页数；`background.js` 的 `startBackfill` / `startValidate` 统一走 `sendToCollector`；新增 `dev/test-collector-tab.js` 29 项 | 
| 1.51 | 12-21 | 「校验下架」不再按 50 条分批，一次下发全部待查 | `validate-plan.js` 的 `BATCH` 改为 `Infinity`，`buildTasks(jobs)` 默认下发全部待查（显式传 limit 仍可限制）；`background.js` 的 `startValidate` 不再传批上限；`export.js` 起始 toast 简化为「开始校验 N 条」；单条节奏 0.7–1.5s、每 10 条冷却、连续 3 次失败自动熔断保持原样；同步更新 README / USER_GUIDE 与 `dev/test-validate-plan.js` | 
| 1.52 | 12-21 | 新增批量删除；移除数据体检入口；批量沟通取消每日数量上限 | `export.html/js` 工具栏加「批量删除（n）」（复用勾选框、两击确认，删完清空勾选并刷新），移除「数据体检」按钮与监听（诊断面板/代码保留）；`background.js` 的 `deleteJobs` 删除岗位时连带清理 `scores` 与 `favorites`（`greeted` 保留），单条删除同步生效；`apply-queue.js` 移除 `DAILY_LIMIT`/`quotaOf`，`background.js` 的 `applyStart`/`applyResult`/`applyStatus`/`applyPreview`/`applySetConfig` 去掉每日额度拦截与字段，日志不再带今日已用，确认面板改显示实际待处理条数，同公司当天去重与连续 3 次失败熔断保留；新增 `dev/e2e-batch-delete.js`，更新 `test-apply-queue.js` 与 README / USER_GUIDE | 
| 1.53 | 12-21 | 筛选栏「地区」「行业」改为多选 | `export.html/js`：地区由原生 `<select>` 换成复选浮层（`#areaBtn/#areaPanel/#areaList`，选中项带 ✓、按钮显示「已选 N 个地区」、面板连点不收起、清空/Esc/点外面关闭）；行业改为多选 token 集合 `industryPicked`（叶子键 / `G:组名` 整组 / `__none__` 未标注），同维度取并集、跨维度仍取交集，左栏浏览高亮 `.on` 与已选标记 `.sel` 分离，面板不再点完就关；口径多选显示「行业：… 等 N 项」；`dev/e2e-industry.js` 补地区多选 16 项并改写行业为多选断言 | 
| 1.54 | 12-21 | 新增岗位「上线/下架时间」（近似口径）：首次发现时间 + BOSS 发布粗标签（一周内/超一周）+ 下架区间 | BOSS 自 2024-05 起移除详情接口的 lastModifyTime，精确发布时间拿不到：`content.js` 新增 `readPublishHint` 从详情页内联状态里读 `jobStatusDesc`（最新→`new` 一周内 / 招聘中→`recruiting` 超一周，兼容转义与 `\uXXXX`），补全解析与下架校验共用，拿不到就留空不额外请求；`background.js` 合并岗位时保护 `crawlTime` 不被后续采集覆盖，`publishHint`/`publishHintAt` 成对写入，校验在招时顺手刷新；`export.js/html` 表格新增可排序「时间」列（发现日期 + 一周内/超一周标签；已下架行加「下架 日期 · 在招至 日期」与口径 tooltip），CSV 新增首次发现时间、BOSS发布标签（可读文案）、发布标签采集时间、上次确认在招时间、下架发现时间、下架依据；`panel.js` 详情补三行；新增 `dev/e2e-time.js`，扩展 `dev/e2e-validate.js` | 
| 1.55 | 12-21 | 新增「新消息提醒」：HR 回复时弹系统通知 + 图标角标，支持关键词过滤，点通知打开对应会话 | 新增 `chat-watch.js`（UMD 纯逻辑：`normalizeKeywords`/`normalizeConfig`、`diffKnown` 记住见过的会话防筛选切换/懒加载误报、`acceptEvents` 跨来源去重、`buildNotification`/`badgeText`）；`content.js` 在聊天页（`/web/geek/chat` 与旧 `/web/chat/*`）读 DOM：`.friend-content` 会话行抽姓名/公司/预览/未读数（`.badge-count` 等），`.chat-record .message-item.item-friend` 监听当前打开会话的对方新消息；MutationObserver 首次立即扫描建基线并设 5 秒稳定期，距上次扫描≥500ms 的变更同步扫（不押后台标签会被节流的 setTimeout），4 秒兜底轮询；`background.js` 新增 `chatScan`/`chatTestNotify` 消息处理：去重、过滤、`chrome.notifications` 弹通知、`chrome.action.setBadgeText` 显示未读总数、点通知切回标签页并下发 `chatOpen` 点开会话，状态存 `chatWatchState`（含诊断行与通知映射，SW 重启恢复角标）；`manifest` 加 `notifications` 权限并把 `chat-watch.js` 加入聊天页内容脚本；`options.html/js` 新增「新消息提醒」卡片（总开关、关键词、测试通知、监听状态+诊断行）；`PRIVACY.md`/`README.md`/`USER_GUIDE.md` 同步；新增 `dev/test-chat-watch.js` 69 项、`dev/e2e-chat-notify.js` 31 项 |
| 1.56 | 12-21 | 修复地区筛选缺失：只有城市的记录（如「成都」）不再被漏掉，回退按城市名参与筛选 | `export.js` 的 `areaOf()` 不再固定跳过首段后返回空串：先认区县（含别名/只有区县），取不到时回退成城市名；纯数字脏字段（如 `成都·822`）跳过，避免下拉出现「822」这类选项；过滤提示由「识别到 N 个区县」改为「识别到 N 个地区」；新增 `dev/test-area-of.js` 21 项单测，`README`/`USER_GUIDE` 同步口径 |
| 1.57 | 12-21 | 数据页新增「已沟通 / 未沟通」筛选条件，可与其它筛选叠加（取交集） | `export.js` 新增 `contactFilter`（`yes`/`no`）与 `renderContactOption`（选项带条数，为 0 时禁用并把已选条件收回）；判定复用 `greetState()`，`greeted` 里有记录（含旧的数字时间戳与 `unverified` 待核对）即算已沟通；接入 `applyFilters`、`filterLabel`、`filterActive`、清除筛选与 `storage.onChanged` 实时刷新；`export.html` 筛选栏新增 `#filterContact`；新增 `dev/e2e-contact-filter.js` 19 项，文档同步 |
| 1.58 | 12-22 | 校验下架改为按自然日重置待查数量：当天确认在招的次日重新可查，已下架的不参与重置 | `validate-plan.js` 去掉 7 天 `FRESH_MS` 窗口，改为 `sameLocalDay(aliveAt, now)`：同一自然日跳过、跨天自动变回待查；`closedAt` 仍永久跳过；`export.js` 增加 `scheduleValidateRollover`（跨零点刷新「待查 N 条」按钮）与 `visibilitychange` 刷新；`background.js` 空任务提示同步；更新 `dev/test-validate-plan.js`（24 项）与 `dev/e2e-validate.js`，文档口径同步 |
| 1.59 | 12-22 | 数据页新增「时间查询」入口：筛选栏「全部时间」面板，可按首次发现/上次确认在招/下架发现 + 今天/近3天/近7天/近30天/自定义起止日期筛选 | `export.js` 新增时间筛选纯逻辑 `timeToMs`/`timeValueOf`/`localDayStart`/`parseLocalDay`/`timeBoundsOf`/`timeHit`（本地自然日、含今天；自定义只填一头可查、起止填反自动摆正；缺字段不命中）与状态 `timeField`/`timeRange`/`timeFrom`/`timeTo`；`applyFilters` 叠加时间条件，`filterLabel`/`filterActive`/清除筛选联动；`syncTimeOffline` 在选「下架发现」且范围生效时临时放开下架隐藏、切走恢复；`export.html` 筛选栏加入 `#timeBtn/#timePanel` 面板（字段下拉、四个档位、两个日期输入与提示行）；新增 `dev/test-time-filter.js` 42 项单测、`dev/e2e-time-filter.js` 31 项端到端，文档同步 |
| 1.74 | 12-23 | 批量竞争力分析结束后清空表格勾选 | `export.js` `startCompBatch` 收尾在刷新次数/加载岗位后 `picked.clear()` + `render()` + `syncCompButton()`，工具栏按钮回到「竞争力分析」并禁用，不再残留上一次的 N 条；确认/停止均重置；`e2e-competitive` 增补重置断言并通过 |
| 1.73 | 12-23 | 修正竞争力次数统计：会员专享按天不限次，过期实例不计入 | 实测 `statistics.json`：VIP 专享实例 `leftCount=3` 是剩余天数（不是 30 次），`newList` 里两条已过期体验版被误算成 2 次，旧算法合计算出 32 次；`competitive.js` `pickInstances` 过滤 `status=2/已过期`、按 `leftCount` 算剩余次数、`geekVipItem/saleType=12/VIP专享` 标 `unlimited`，新增 `hasUnlimited/unlimitedDays`，`itemSlots(instances, needed)` 为不限次实例按需补槽位；`export.js` 状态显示「会员不限次（剩余 N 天）」、确认区/批量/单条对会员不按次数截断；`test-competitive` 102 项、`e2e-competitive` 新增会员专享节全过 |
| 1.72 | 12-23 | 取消竞争力单批 20 条上限，并加强长停防风控 | `export.js`：移除 `COMP_BATCH_MAX=20`，确认区/队列只按可用次数截断（`planBatch(pickedJobs, slots.length)`、`plan.queue.slice(0, slots.length)`）；长停由每 8 条 5–8s 提高到 8–15s（`COMP_LONG_MIN=8000`/`COMP_LONG_SPAN=7000`），保留每条 1.5–3.5s 随机间隔、每 5 条刷新次数、风控响应即停、连续 2 次网络失败熔断；`test-competitive` 91 项、`e2e-competitive`、`collector-tab` 全过 |
| 1.71 | 12-23 | 竞争力综合排名改用 `position` 字段 | 抓到的真实 `report.json` 显示 `commNum=1943` 时 `rank=1/4` 而 `position=1715`（`rank` 只是子榜/占位值）；`competitive.js` 新增 `pickRank`：`position>1` 且不超过 `commNum` 时取 `position`，否则回退 `rank`；`test-competitive` 89 项通过 |
| 1.70 | 12-23 | 竞争力百分比对齐 BOSS App 报告口径：维度改精确到 1 位小数并统一「超过 X.X%」，新增不扣次数的报告刷新 | `competitive.js` `dimInfo`：当前档之前各档 `rate` 累加后保留 1 位小数（`round1`），去掉旧网页版 ≥50% 翻转「排名前 (100-acc)%」的分支，统一输出 `超过 X.X%`（App 实测：简历匹配度 40.5%）；`content.js` `competitiveCall` 新增 `report` 步骤（只 GET `report.json`，不调 `use`）；`export.js` 候选列表已分析行新增「刷新（不扣次数）」按钮（`refreshOneReport`，`compState.refreshing` 防重入），不扣次数重读报告并写回；文档口径同步；`test-competitive` 83 项、`e2e-competitive` 新增刷新节（89 项）通过 |
| 1.69 | 12-23 | 竞争力分析补反风控节流，结果直观展示：表格新增「竞争力」列（排序/分级）、侧栏详情块、顶部统计、筛选与 CSV 列 | `export.js`：节流常量 `COMP_BATCH_MAX=20`/随机间隔 1.5–3.5s/每 8 条停 5–8s/每 5 条刷新次数/连续 2 次网络失败熔断/403 或验证页按 `risk` 立即停止；`content.js` `wapiJson` 识别 401/403/429 与非 JSON 验证页并回传 `risk`；`compCall` 遇 `risk` 直接抛出不换页；`analyzeOne` 标 `network`/`risk`。展示：`COLUMNS` 新增 `comp` 列（`compCellHtml` 显示百分比+迷你条+`comp-high/mid/low`，`SORT_VALUE.comp` 排序）、`#filterComp` 筛选、`#statComp` 顶部统计、`CSV_GETTERS` 导出 5 列竞争力；`competitive.js` 新增 `compLevel`/`dimScore`（单测 83 项）；`panel.html/js` 引入 `competitive.js` 并在岗位详情渲染综合排名+5 维度条形；`dev/e2e-competitive.js` 增风控 403、间隔、统计/排序/筛选/CSV/详情断言（86 项） |
| 1.68 | 12-23 | 竞争力分析不再限制「沟通过的职位」：表格勾选的岗位全部可分析，面板列表只展示当前勾选的岗位并随勾选实时更新 | `competitive.js`：`planBatch(jobList, slotsCount)` 改为直接按传入的勾选职位列表截断（去掉与 BOSS 沟通名单取交集与 `skipped`）；`export.js`：新增 `compPickedJobs()` 从本地 `jobs` 按 `picked` 生成面板列表，`openCompetitive` 不再请求 `selectJob.json`，`renderCompetitive`/`openCompConfirm`/`runCompetitive` 改用勾选列表，`cancelCompConfirm` 顺手调 `refreshCompList()` 刷新面板；`test-competitive`/`e2e-competitive` 同步（断言不再请求 selectJob、不在沟通名单的勾选岗位照常分析、列表只展示勾选且随勾选更新） |
| 1.67 | 12-23 | 侧边栏精简：移除「自动补全」「补全结束后自动删除已关闭岗位」两个勾选框、「清空全部数据」按钮与补全进度条；对应自动补全/自动清理后台触发逻辑一并下线 | `panel.html/js`：删除 `autoDetail`/`autoPurge` 勾选框、`clearBtn`、`progressWrap` 整块及绑定，`renderProgress` 只保留控制台状态点；`content.js` 删除 `autoBackfill` 及其延时调用；`background.js` 删除 `autoPurgeIfEnabled`、`resetProgress`/`clearJobs` 无调用方的动作；数据页「清空数据」与「清理已关闭」入口不受影响 |
| 1.66 | 12-23 | 竞争力分析改为表格勾选批量：未勾选岗位按钮禁用，勾选后确认并逐条分析选中岗位 | `export.html/js`：工具栏 `#btnCompetitive` 默认禁用（`syncCompButton` 随勾选数变化，文案 `竞争力分析（N）`，运行中显示进度）；点击改为 `clickCompetitive`：先检测会员与次数、拉沟通职位名单，用 `Competitive.planBatch` 把勾选岗位与名单取交集（名单外跳过需先沟通过、次数不够的排后），弹出 `#compConfirm` 确认区（本次条数、消耗次数、跳过/排不上明细）后再 `startCompBatch` 逐条扣次数 → 抓报告 → 落库（`analyzeOne` 复用单条按钮；`itemSlots` 按实例 totalCount 分配 `encryptUserItemId`；遇到 600050/60051/60082/7/1011 等错误立即停止后续；面板可「停止后续」，完成后给成功/失败汇总与明细）；勾选变化自动收起确认区；`competitive.js` 新增 `itemSlots`/`planBatch`（`usableCount` 复用 `itemSlots`）；`dev/test-competitive.js` 加 9 项（共 74 项），`dev/e2e-competitive.js` 重写为勾选批量流程（69 项），文档同步 |
| 1.65 | 12-23 | 修复刷新后仍提示「BOSS 页面没有响应」：逐个尝试所有 BOSS 标签页，旧标签页无应答时先补注入再重试 | `export.js`：`compCall` 改为按优先级遍历全部 BOSS 标签页（验证页垫底），单个无应答时先用 `chrome.scripting` 补注入（清 `__bjfContentLoaded` 守卫 → 主世界补 `interceptor.js` token 桥 → 注入 `competitive.js`+`content.js`）后重试，仍失败再换下一个页；全部无应答报「已尝试 N 个标签页并补注入脚本」；`run` 扣次数不跨页盲目重发；`interceptor.js` token 桥移到 `__bzpCollectorHooked` 守卫之前并加 `__bzpTokenBridge` 独立标记，旧页面补注入也能装上桥；`panel.js` `detectAuto` 遍历所有 BOSS 页并在全无应答时补注入一次，`ensureIntroScripts` 同步补注入清单；`collector-tab.js` `ensureScripts` 同步清守卫 + 补主世界桥 + 新脚本清单，单测同步；`dev/e2e-competitive.js` 加多标签页换页与全部无应答提示 7 项（共 42 项） |
| 1.64 | 12-23 | 新增「竞争力分析」：检测会员状态 + 抓取沟通职位的竞争力排名百分比与各维度百分比 | 新增 `competitive.js`（UMD 纯逻辑）：`rankInfo` 按 BOSS 网页版口径把 `rank / commNum` 换算成「超过 X% 竞争者」（11/259 → 95.75%），`dimInfo` 复刻各维度「超过 / 排名前」累计算法，另有会员/道具/职位/报告解析与错误码中文提示；`interceptor.js` 增加页面 token 桥（隔离世界向主世界要 `_PAGE.token`）；`content.js` 新增 `competitiveCall`（status / jobs / run），在当前 BOSS 页上下文按网页版请求头（`X-Requested-With`、`token`、`zp_token`=cookie `bst`）调 `vip/info`、`getMyItem`、`myitem/statistics.json`、`competitive/selectJob.json`、`POST competitive/use`、`competitive/report.json`；`export.html/js` 工具栏新增「竞争力分析」按钮与 `#compPanel` 面板（会员状态、竞争分析器可用次数、沟通职位列表、逐个「分析（耗 1 次）」、结果摘要与各维度、接口原始返回诊断区），结果写回岗位 `competitive` 字段并在表格标题旁显示「竞争力 xx%」徽标；`background.js` 新增 `setCompetitive`；`manifest.json` v1.64；新增 `dev/test-competitive.js`（65 项）与 `dev/e2e-competitive.js`（离线伪造 BOSS wapi，36 项），文档同步 |
| 1.63 | 12-22 | 批量沟通遇到同一位 Boss 换职位弹窗不再卡住：聊天页接管自动点「沟通新职位」并继续记账 | `content.js`：新增 `findSwitchDialog()` 识别「您与该Boss已沟通过，是否就新职位…继续沟通」弹窗；`runImmediate` 在详情页命中时自动代点一次并重置 15 秒兜底；跨页用新 storage 键 `greetActive`（5 分钟过期）接力，聊天页 `watchSwitchFromChat` 按职位标题匹配活跃任务后接管，`runSwitchFromChat` 点「沟通新职位」并依次识别「已向BOSS发送消息」弹窗 / 会话新增己方消息 / 切换后的聊天输入框（留 1.8 秒避免发到旧上下文）；单条与批量的回传统一到 `makeGreetReport` 并在结束时清 `greetActive`；新增 `dev/e2e-apply-switch.js` 覆盖自动发预设语、切职位后填话术、无活跃任务不误点三条路径，文档同步 |
| 1.62 | 12-22 | 薪资异常可处理：恢复数据页「薪资体检」入口，支持行内手动修正/清除，侧栏提示可点击直达；修掉「补全成功后旧残值仍卡在异常」 | `export.html/js`：工具栏恢复 `#btnSalaryCheck`（`薪资体检（N）`，无异常时禁用），诊断面板 `#diagPanel` 标题改「薪资体检」并加 `#diagClose`；异常明细每条加输入框 `[data-fix-input]` + 「保存修正」（支持回车），调用新后台 action `fixSalary`，留空保存=清除残缺值记为空；`background.js`：`fixSalary` 校验格式（`20-30K` / `15-25K·14薪` / `面议` / 空）后重算结构化字段落库；`mergeJobs` 在 `detailSource === 'detail-page'` 且本次没解析出薪资时清掉旧的 invalid 薪资（不再卡在异常），合法旧薪资不受影响；`panel.html/js`：侧栏警告文案改为「去数据页『薪资体检』处理 →」且整行可点击打开数据页；新增 `dev/e2e-salary-fix.js` 26 项，文档同步 |
| 1.61 | 12-22 | 岗位总数卡旁显示已下架数；批量沟通完成后加「关闭」按钮 | `export.html/js`：岗位总数卡片标签行新增 `#statOffline`（`已下架 N`，N>0 时红色强调，口径为 `closedAt` 非空的记录，与「清理已下架」一致）；`export.js` 的 `render()` 提前计算 `offlineCount` 并同步刷新；批量沟通面板 `#applyBox` 新增 `#applyClose`，仅 `status === 'done'` 时显示并隐藏「放弃」，点击走新建的 `background.js` `applyDismiss`（只把任务清成 idle、关掉残留队列页，不动 `greeted` / `applyLog`），避免刷新后完成面板一直挂在顶部；`dev/e2e-validate.js` 补已下架计数断言、`dev/e2e-apply.js` 补完成态按钮与关闭持久化断言 |
| 1.60 | 12-22 | 数据页新增「薪资筛选」入口：筛选栏「全部薪资」面板，按月薪（K）填最低/最高或点快捷档位，区间有交集即命中 | `export.js` 新增薪资筛选纯逻辑 `salaryBoundsOf`/`salaryRangeOf`/`salaryHit`/`salaryPresetKey` 与 `SALARY_PRESETS`（只填一头生效、填反自动摆正；严格交集，只贴端点不算；面议/异常不参与）及状态 `salaryFrom`/`salaryTo`；接入 `applyFilters`（与其它筛选取交集）、`filterLabel`/`filterActive`/清除筛选；`export.html` 筛选栏加入 `#salaryBtn/#salaryPanel` 面板（最低/最高数字输入、五个档位、提示行），与其它面板互斥；新增 `dev/test-salary-filter.js` 42 项单测、`dev/e2e-salary-filter.js` 26 项端到端，文档同步 |\n