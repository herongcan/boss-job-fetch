/**
 * provider.js — BYOK 服务商配置（读写 / 预设 / host 权限匹配式 / 脱敏）
 *
 * 边界划清：这个文件只管「配置长什么样、存在哪、需要什么权限」，
 * 一个网络请求都不发。发请求在 score-ai.js，且只在 service worker 里跑——
 * 页面拿不到 key 明文，被 XSS 也读不出来。
 *
 * 无服务端、无中转：key 直接存 chrome.storage.local，UI 必须明说这一点。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Provider = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const PROVIDER_KEY = 'provider';

  // 预设几个常见服务商，省得用户去翻文档抄 baseUrl。
  // 只填地址和默认模型，不含任何密钥。
  const PRESETS = [
    {
      id: 'deepseek',
      label: 'DeepSeek',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      note: '预置域名已授权，开箱可用'
    },
    {
      id: 'openai',
      label: 'OpenAI',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      note: '需要先授权 api.openai.com'
    },
    {
      id: 'dashscope',
      label: '通义千问（阿里云）',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      model: 'qwen-plus',
      note: 'OpenAI 兼容模式，需要授权该域名'
    },
    {
      id: 'ollama',
      label: '本地 Ollama',
      baseUrl: 'http://localhost:11434/v1',
      model: 'qwen2.5:7b',
      note: '本机模型不产生费用，key 随便填一个非空值'
    },
    {
      id: 'custom',
      label: '自定义（OpenAI 兼容）',
      baseUrl: '',
      model: '',
      note: '任何兼容 /chat/completions 的服务都能用'
    }
  ];

  const EMPTY = {
    baseUrl: '',
    apiKey: '',
    model: '',
    kind: 'openai-compatible',
    lastTest: null
  };

  function presetById(id) {
    for (const p of PRESETS) if (p.id === id) return p;
    return null;
  }

  /** 去掉尾部斜杠：用户从文档里复制常带着 `/`，拼端点时会变成 `//chat/completions` */
  function trimUrl(url) {
    return String(url == null ? '' : url).trim().replace(/\/+$/, '');
  }

  /**
   * 归一化配置。缺字段补默认，多余字段丢掉一半（保留 kind/lastTest）。
   * 不校验 key 格式——各家前缀不同，猜错反而挡住用户。
   */
  function normalize(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    return {
      baseUrl: trimUrl(src.baseUrl),
      apiKey: String(src.apiKey == null ? '' : src.apiKey).trim(),
      model: String(src.model == null ? '' : src.model).trim(),
      kind: src.kind || EMPTY.kind,
      lastTest: src.lastTest && typeof src.lastTest === 'object' ? src.lastTest : null
    };
  }

  function isConfigured(p) {
    const n = normalize(p);
    return !!(n.baseUrl && n.apiKey && n.model);
  }

  /**
   * baseUrl → host 权限匹配式。
   *
   * 关键点：Chrome 的 match pattern **不写端口**，`http://localhost/*` 就能覆盖
   * localhost:11434。所以这里只取协议 + 主机名，带上端口会导致 patterns 非法、
   * permissions.request 直接抛错。
   *
   * @returns {string|null} 如 'https://api.deepseek.com/*'；无法解析返回 null
   */
  function originOf(baseUrl) {
    const raw = trimUrl(baseUrl);
    if (!raw) return null;
    let url;
    try {
      url = new URL(raw);
    } catch (e) {
      return null;
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (!url.hostname) return null;
    return url.protocol + '//' + url.hostname + '/*';
  }

  /**
   * 端点：兼容两种写法——填到 `/v1` 或填到根路径。
   * 已经是 `/chat/completions` 结尾的不再重复拼。
   */
  function endpointOf(baseUrl) {
    const base = trimUrl(baseUrl);
    if (!base) return '';
    if (/\/chat\/completions$/.test(base)) return base;
    return base + '/chat/completions';
  }

  /** key 脱敏：只露后 4 位，用于「已保存」状态回显 */
  function maskKey(key) {
    const s = String(key == null ? '' : key);
    if (!s) return '';
    if (s.length <= 8) return '••••';
    return '••••' + s.slice(-4);
  }

  /** 从完整配置里摘出可以安全回传给页面的部分（无 key 明文） */
  function publicView(raw) {
    const p = normalize(raw);
    return {
      baseUrl: p.baseUrl,
      model: p.model,
      hasKey: !!p.apiKey,
      keyMask: maskKey(p.apiKey),
      lastTest: p.lastTest
    };
  }

  async function read() {
    if (typeof chrome === 'undefined' || !chrome.storage) return normalize(null);
    const data = await chrome.storage.local.get(PROVIDER_KEY);
    return normalize(data[PROVIDER_KEY]);
  }

  async function write(patch) {
    const current = await read();
    const next = normalize(Object.assign({}, current, patch || {}));
    await chrome.storage.local.set({ [PROVIDER_KEY]: next });
    return next;
  }

  // ---- host 权限 ----

  function permissionsApi() {
    return typeof chrome !== 'undefined' && chrome.permissions ? chrome.permissions : null;
  }

  async function hasPermission(origin) {
    const api = permissionsApi();
    if (!origin) return false;
    if (!api) return false; // 非扩展环境（Node 单测）一律视为无权限
    try {
      return await api.contains({ origins: [origin] });
    } catch (e) {
      return false;
    }
  }

  /**
   * 申请 host 权限。
   * 必须在用户手势（click）里调用——所以在调用点要先算好 origin，
   * 不能「先 await 读配置、再申请」，那样手势可能已经过期。
   */
  async function requestPermission(origin) {
    const api = permissionsApi();
    if (!origin) return false;
    if (!api) return false;
    try {
      return await api.request({ origins: [origin] });
    } catch (e) {
      return false;
    }
  }

  /**
   * 确保有权限：已有就直接过，没有再申请。
   *
   * 为什么不能直接 request：manifest 里 host_permissions 已声明的域名（如预置的
   * api.deepseek.com）**不允许被 request**，调用会抛错「Only permissions specified
   * in the manifest may be requested」。所以必须先 contains 再 request。
   */
  async function ensurePermission(origin) {
    if (!origin) return false;
    if (await hasPermission(origin)) return true;
    return requestPermission(origin);
  }

  return {
    PROVIDER_KEY, PRESETS, EMPTY,
    presetById, trimUrl, normalize, isConfigured,
    originOf, endpointOf, maskKey, publicView,
    read, write, hasPermission, requestPermission, ensurePermission
  };
});
