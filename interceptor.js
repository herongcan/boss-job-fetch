// 页面主世界脚本 - 在 document_start 注入，抢占 window.fetch / XMLHttpRequest
// 注意：world=MAIN 的脚本没有 chrome.* API，采集结果通过 window.postMessage 交给 content.js 中转。

(function () {
  'use strict';

  const CHANNEL = '__bzpCollector';

  // --- 页面 token 桥（隔离世界的 content.js 读不到 window._PAGE） ---
  // BOSS 的 wapi 请求头要带 token = _PAGE.token.split('|')[0]，还要带 cookie 里的 bst 作为 zp_token。
  // 主世界才看得到 _PAGE，所以由这里按需应答；只在收到明确请求时回，不做别的。
  // 这段放在 __bzpCollectorHooked 守卫之前：扩展更新后旧标签页已经执行过旧版 interceptor，
  // 补注入新版时需要单独装上 token 桥（用自己的标记避免重复挂监听）。
  if (!window.__bzpTokenBridge) {
    window.__bzpTokenBridge = true;
    window.addEventListener('message', function (event) {
      const data = event && event.data;
      if (!data || !data[CHANNEL] || data.type !== 'getToken') return;
      let token = '';
      try {
        token = String((window._PAGE && window._PAGE.token) || '');
      } catch (error) {
        token = '';
      }
      try {
        window.postMessage({ [CHANNEL]: true, type: 'token', token: token }, '*');
      } catch (error) {
        // 回不出去时 content.js 会按无 token 继续，接口如果拒绝会直接报错
      }
    });
  }

  if (window.__bzpCollectorHooked) return;
  window.__bzpCollectorHooked = true;
  const URL_HINTS = ['joblist', 'search/job', 'job/list', 'geek/job', 'wapi/zpgeek'];
  const MAX_JOBS_PER_PAYLOAD = 200;

  function post(jobs, source) {
    if (!jobs || jobs.length === 0) return;
    try {
      window.postMessage({ [CHANNEL]: true, type: 'jobs', source: source, jobs: jobs }, '*');
    } catch (error) {
      // 页面被 CSP 限制时静默失败，不影响原页面逻辑
    }
  }

  function pickJobList(payload) {
    if (!payload || typeof payload !== 'object') return [];
    const candidates = [
      payload.zpData && payload.zpData.jobList,
      payload.jobList,
      payload.data && payload.data.jobList,
      payload.zpData && payload.zpData.jobCardList,
      payload.jobCardList
    ];
    for (const candidate of candidates) {
      if (Array.isArray(candidate) && candidate.length > 0) return candidate;
    }
    return [];
  }

  function normalize(job) {
    const id = job.encryptJobId || job.jobId || job.encryptId || '';
    if (!id) return null;
    const location = [job.cityName, job.areaDistrict, job.businessDistrict].filter(Boolean).join('·');
    return {
      id: String(id),
      title: job.jobName || job.positionName || '',
      salary: job.salaryDesc || '',
      company: job.brandName || job.companyName || '',
      location: location,
      experience: job.jobExperience || '',
      education: job.jobDegree || '',
      skills: Array.isArray(job.skills) ? job.skills : Array.isArray(job.jobLabels) ? job.jobLabels : [],
      industry: job.brandIndustry || '',
      scale: job.brandScaleName || '',
      stage: job.brandStageName || '',
      url: `https://www.zhipin.com/job_detail/${id}.html`,
      source: 'api'
    };
  }

  function handlePayload(payload, source) {
    const list = pickJobList(payload).slice(0, MAX_JOBS_PER_PAYLOAD);
    if (list.length === 0) return;
    post(list.map(normalize).filter(Boolean), source);
  }

  function isTarget(url) {
    if (typeof url !== 'string' || url.length === 0) return false;
    return URL_HINTS.some((hint) => url.indexOf(hint) !== -1);
  }

  // --- fetch 劫持 ---
  const nativeFetch = window.fetch;
  if (typeof nativeFetch === 'function') {
    window.fetch = function (...args) {
      const input = args[0];
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      const promise = nativeFetch.apply(this, args);
      if (!isTarget(url)) return promise;
      return promise.then((response) => {
        try {
          response
            .clone()
            .json()
            .then((data) => handlePayload(data, 'api-fetch'))
            .catch(() => {});
        } catch (error) {
          // ignore
        }
        return response;
      });
    };
  }

  // --- XHR 劫持（BOSS 部分列表仍走 XHR） ---
  const XHR = window.XMLHttpRequest;
  if (XHR && XHR.prototype) {
    const nativeOpen = XHR.prototype.open;
    const nativeSend = XHR.prototype.send;

    XHR.prototype.open = function (method, url, ...rest) {
      this.__bzpUrl = url;
      return nativeOpen.call(this, method, url, ...rest);
    };

    XHR.prototype.send = function (...args) {
      if (isTarget(this.__bzpUrl)) {
        this.addEventListener('load', function () {
          try {
            const type = this.responseType;
            if (type && type !== 'text' && type !== 'json') return;
            const data = type === 'json' ? this.response : JSON.parse(this.responseText);
            handlePayload(data, 'api-xhr');
          } catch (error) {
            // ignore
          }
        });
      }
      return nativeSend.apply(this, args);
    };
  }
})();
