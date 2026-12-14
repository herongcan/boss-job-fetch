/**
 * industry-taxonomy.js — 把 BOSS 的「行业叶子词」归到一级分类
 *
 * 数据里的 job.industry 来自列表接口的 brandIndustry，是叶子词（互联网、电子商务、
 * 计算机软件…），而 BOSS 自己的筛选面板是「一级组 + 组内多个叶子」两级的。
 * 这里维护一份静态树，让数据页也能按一级组筛，并给组内叶子排序用。
 *
 * 三条约定：
 *   1. 一棵树只允许一个叶子词归属一组（重复会让映射依赖书写顺序，改一行就换组）。
 *      测试里会兜住重复。
 *   2. 名单外的词（BOSS 改过名、旧数据、大厂自填）不丢，统一落到「其他」组，
 *      面板里照样能选、能筛——只是没有一级归类。
 *   3. 只做「归一 + 查表」，不做关键词猜测。猜错比不猜更糟：用户会看到
 *      「游戏」里混进游戏机硬件，而这没法从 UI 上察觉。
 */

(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.IndustryTaxonomy = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // 顺序即面板左栏顺序：越靠前的行业在本地数据里越常见
  const GROUPS = [
    {
      name: '互联网/AI',
      items: [
        '互联网', '电子商务', '计算机软件', '生活服务(O2O)', '企业服务', '医疗健康',
        '游戏', '社交网络与媒体', '人工智能', '云计算', '在线教育', '计算机服务',
        '大数据', '广告营销', '物联网', '新零售', '信息安全'
      ]
    },
    {
      name: '电子/通信/半导体',
      items: [
        '半导体/芯片', '电子/硬件开发', '通信/网络设备', '智能硬件/消费电子',
        '运营商/增值服务', '计算机硬件', '仪器仪表/工业自动化'
      ]
    },
    {
      name: '金融',
      items: [
        '银行', '保险', '证券/期货', '基金/信托', '投资/融资', '互联网金融',
        '支付', '租赁/拍卖/典当', '担保'
      ]
    },
    {
      name: '消费品/零售',
      items: [
        '食品/饮料', '服装/纺织', '日化/化妆品', '家电', '家具/家居', '珠宝/首饰',
        '母婴', '零售/批发', '贸易/进出口', '烟酒', '奢侈品'
      ]
    },
    {
      name: '医疗/医药',
      items: ['制药', '医疗器械', '生物/制药', '医疗服务', '健康/体检', '美容/整形']
    },
    {
      name: '汽车/制造',
      items: [
        '汽车研发/制造', '汽车零部件', '汽车销售/服务', '机械/设备', '原材料/加工',
        '印刷/包装', '船舶/航空制造'
      ]
    },
    {
      name: '房产/建筑',
      items: ['房地产开发', '建筑工程', '建筑设计', '物业管理', '装饰装修', '建材', '中介服务']
    },
    {
      name: '物流/交通',
      items: ['物流/仓储', '交通/运输', '快递/配送', '航空/航天']
    },
    {
      name: '能源/化工/环保',
      items: ['石油/石化', '电力/热力', '化工', '环保', '矿产/地质', '燃气/水务', '新能源']
    },
    {
      name: '教育/科研',
      items: ['教育培训', '院校', '学术/科研', '职业技能培训']
    },
    {
      name: '传媒/文化/娱乐',
      items: [
        '广告/公关/会展', '影视/广播', '出版/印刷', '文化艺术', '体育',
        '娱乐/休闲', '婚庆/摄影', '旅游/酒店', '餐饮'
      ]
    },
    {
      name: '专业服务',
      items: ['法律', '会计/审计', '咨询', '人力资源', '检测/认证', '外包服务']
    },
    {
      name: '政府/非营利',
      items: ['政府/公共事业', '非营利组织']
    },
    {
      name: '农林牧渔',
      items: ['农/林/牧/渔', '农业']
    }
  ];

  const OTHER = '其他';

  // 旧数据/接口改名前后的同义写法。只收「确定属于同一个词」的，
  // 语义相近但可能跨组的（如「快速消费品」）宁可落到「其他」让用户自己看出来
  const ALIAS = {
    '生活服务': '生活服务(O2O)',
    'O2O': '生活服务(O2O)',
    '本地生活': '生活服务(O2O)',
    'IT服务': '计算机服务',
    '信息技术服务': '计算机服务',
    '互联网/电子商务': '电子商务',
    '电子/半导体/集成电路': '半导体/芯片',
    '电子技术/半导体/集成电路': '半导体/芯片',
    '集成电路': '半导体/芯片',
    '通信/电信/网络设备': '通信/网络设备',
    '通信/电信运营': '运营商/增值服务',
    '医疗/护理/卫生': '医疗服务',
    '机械制造/机电/重工': '机械/设备',
    '房地产/建筑/建材/工程': '建筑工程',
    '金融/银行': '银行',
    '交通/物流/运输': '交通/运输',
    '专业服务(咨询/财会/法律)': '咨询'
  };

  const LEAF_GROUP = new Map();
  const LEAF_ORDER = new Map();
  const GROUP_ORDER = new Map();

  GROUPS.forEach((group, groupIndex) => {
    GROUP_ORDER.set(group.name, groupIndex);
    group.items.forEach((item, itemIndex) => {
      // 同一个词在一棵树里只能属于一组；重复时以先出现的为准（测试会报出来）
      if (!LEAF_GROUP.has(item)) LEAF_GROUP.set(item, group.name);
      if (!LEAF_ORDER.has(item)) LEAF_ORDER.set(item, groupIndex * 100 + itemIndex);
    });
  });

  for (const alias of Object.keys(ALIAS)) {
    const target = ALIAS[alias];
    if (!LEAF_GROUP.has(target)) delete ALIAS[alias];
    else if (!LEAF_ORDER.has(alias)) LEAF_ORDER.set(alias, LEAF_ORDER.get(target));
  }

  /** 压空格、去首尾；非字符串一律当空 */
  function normalize(text) {
    if (typeof text !== 'string') return '';
    return text.replace(/\s+/g, ' ').trim();
  }

  /**
   * 归一成用于比较的键：空格压掉 + 全角括号转半角 + 斜杠两侧空格去掉。
   * 接口偶尔返回「生活服务（O2O）」「半导体 / 芯片」，和表里差一个括号宽度或空格，
   * 不归一会分成两个选项、条数各算一半。
   */
  function keyOf(text) {
    return normalize(text)
      .replace(/（/g, '(')
      .replace(/）/g, ')')
      .replace(/\s*\/\s*/g, '/');
  }

  /** 一级分类；空值返回 ''（未标注是数据缺失，不是行业） */
  function groupOf(industry) {
    const key = keyOf(industry);
    if (!key) return '';
    if (LEAF_GROUP.has(key)) return LEAF_GROUP.get(key);
    const alias = ALIAS[key];
    return alias ? LEAF_GROUP.get(alias) : OTHER;
  }

  /** 组内排序权重；名单外的词排在组尾（大数），由条数决定实际位置 */
  function orderOf(industry) {
    const key = keyOf(industry);
    if (LEAF_ORDER.has(key)) return LEAF_ORDER.get(key);
    const alias = ALIAS[key];
    return alias && LEAF_ORDER.has(alias) ? LEAF_ORDER.get(alias) : 9999;
  }

  function groupOrder(name) {
    return GROUP_ORDER.has(name) ? GROUP_ORDER.get(name) : 9999;
  }

  return {
    GROUPS: GROUPS,
    OTHER: OTHER,
    ALIAS: ALIAS,
    normalize: normalize,
    keyOf: keyOf,
    groupOf: groupOf,
    orderOf: orderOf,
    groupOrder: groupOrder,
    groupNames: GROUPS.map((group) => group.name)
  };
});
