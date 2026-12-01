// ==UserScript==
// @name         雨课堂刷课助手
// @namespace    http://tampermonkey.net/
// @version      3.5.2
// @description  雨课堂视频优先播放与完成核验，支持雨课堂和学堂在线截图读题
// @author       舒服鱼头
// @license      GPL3
// @match        *://*.yuketang.cn/*
// @match        *://*.gdufemooc.cn/*
// @match        https://examination.xuetangx.com/cover/*
// @match        https://examination.xuetangx.com/start/*
// @match        https://examination.xuetangx.com/exam/*
// @run-at       document-start
// @icon         http://yuketang.cn/favicon.ico
// @grant        unsafeWindow
// @grant        GM_xmlhttpRequest
// @connect      api.openai.com
// @connect      api.moonshot.cn
// @connect      api.deepseek.com
// @connect      dashscope.aliyuncs.com
// @connect      api.anthropic.com
// @connect      *
// @connect      cdn.jsdelivr.net
// @connect      unpkg.com
// @require      https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js
// @require      https://cdn.jsdelivr.net/npm/tesseract.js@6.0.1/dist/tesseract.min.js
// ==/UserScript==

(() => {
  'use strict';

  let panel; // UI 面板实例后置初始化

  // 本脚本修改自 Niuwh 的 yuketang-jiaoben 项目。
  // 上游仓库：https://github.com/Niuwh/yuketang-jiaoben
  // 上游脚本署名：风之子。此版本由舒服鱼头修改。

  // ---- 脚本配置，用户可修改 ----
  const Config = {
    version: '3.5.2',     // 版本号
    playbackRate: 2,      // 视频播放倍速
    pptInterval: 3000,    // ppt翻页间隔
    storageKeys: {        // 使用者勿动
      progress: '[雨课堂脚本]刷课进度信息',
      ai: 'ykt_ai_conf',
      proClassCount: 'pro_lms_classCount',
      feature: 'ykt_feature_conf', // 是否开启AI作答/自动评论
      rate: 'ykt_rate_conf', // 视频倍速配置：目标倍速与各解锁限制修改点开关
      flow: 'ykt_flow_conf', // 刷课流程配置：自动切换任务点/界面、停止后还原修改
      pendingAutoStart: 'ykt_pending_auto_start',
      pendingExercise: 'ykt_pending_exercise',
      userStopped: 'ykt_user_stopped' // 用户已点击停止刷课（持久化，防止重新加载后自动恢复）
    }
  };

  // 本地诊断：只观察真实播放和网页原有请求，不产生或重放学习请求。
  const Diagnostics = (() => {
    const storageKey = 'ykt_diagnostic_log_v1';
    const maxRecords = 600;
    const completionByLeaf = new Map();
    const responseStatuses = new Map();
    function requestContext(rawUrl, body) {
      try {
        const route = AiWorkspace.getRoute();
        if (!route) return {};
        const url = new URL(String(rawUrl), location.href);
        let data = {};
        try { data = typeof body === 'string' ? JSON.parse(body) : {}; } catch (_) {}
        const suppliedLeaf = url.searchParams.get('leaf_id') || url.searchParams.get('leafId') || data?.leaf_id || data?.leafId;
        if (suppliedLeaf && String(suppliedLeaf) !== route.leafId) return {};
        return { classroomId: route.classroomId, leafId: route.leafId };
      } catch (_) { return {}; }
    }
    function acceptCompletion(data) {
      if (data.endpoint !== '/video-log/get_video_watch_progress/' || !data.leafId || !data.classroomId || responseStatuses.get(data.requestId) !== 200) return;
      const rates = [...new Set((data.fields || []).filter(x => x.field === 'rate').map(x => x.value))];
      const completed = [...new Set((data.fields || []).filter(x => x.field === 'completed').map(x => x.value))];
      // 提取结果可能包含嵌套重复值；多份互相冲突的数值不用于自动跳转。
      if (rates.length > 1 || completed.length > 1) return;
      const rate = rates[0];
      const flag = completed[0];
      if (rate === undefined && flag === undefined) return;
      if (rate !== undefined && (typeof rate !== 'number' || rate < 0 || rate > 1)) return;
      if (flag !== undefined && ![0, 1, false, true].includes(flag)) return;
      const errors = (data.fields || []).filter(x => x.field === 'code');
      if (errors.some(x => x.value !== 0)) return;
      const key = data.classroomId + '/' + data.leafId;
      const previous = completionByLeaf.get(key);
      if (previous && previous.requestId > data.requestId) return;
      completionByLeaf.set(key, {
        requestId: data.requestId, timestamp: Date.now(),
        done: flag !== undefined ? flag === 1 || flag === true : rate === 1,
        detail: '平台观看记录：' + (rate === undefined ? '' : (rate * 100).toFixed(2) + '%，')
          + (flag === 1 || flag === true ? '已完成' : flag === 0 || flag === false ? '未完成' : '未提供完成标志')
      });
    }
    function getCompletion(route) {
      if (!route) return null;
      const result = completionByLeaf.get(route.classroomId + '/' + route.leafId);
      return result && Date.now() - result.timestamp <= 120000 ? result : null;
    }
    let records = [];
    try {
      const saved = JSON.parse(sessionStorage.getItem(storageKey) || '[]');
      if (Array.isArray(saved)) records = saved.slice(-maxRecords);
    } catch (_) {}
    const pageId = Date.now().toString(36);
    const allowed = /^(cp|tp|sp|pg|d|et|progress|percent|percentage|completion|completion_rate|completed|is_completed|finished|is_finished|duration|video_duration|current_time|currentTime|playback_rate|playbackRate|rate|speed|watch_time|watched_time|watch_duration|learn_time|learning_time|study_time|learning_duration|total_time|total_duration|code|success)$/;
    const blocked = /token|cookie|auth|secret|password|api.?key|question|answer|content|message|email|phone|name|user|student/i;
    const finite = value => Number.isFinite(Number(value)) ? Number(value) : null;
    function flush() {
      try { sessionStorage.setItem(storageKey, JSON.stringify(records)); } catch (_) {}
    }
    function add(type, data = {}) {
      if (type === 'response') { responseStatuses.set(data.requestId, data.status); if (responseStatuses.size > 600) responseStatuses.delete(responseStatuses.keys().next().value); }
      if (type === 'response_fields') { try { acceptCompletion(data); } catch (_) {} }
      records.push({ time: new Date().toISOString(), pageId, type, ...data });
      if (records.length > maxRecords) records.splice(0, records.length - maxRecords);
    }
    // 请求/响应只提取明确允许的数值和布尔值，永不保存原始正文。
    function extract(value) {
      const fields = [];
      let visits = 0;
      function walk(node, depth) {
        if (!node || typeof node !== 'object' || depth > 5 || visits++ > 160 || fields.length >= 60) return;
        for (const [key, item] of Object.entries(node).slice(0, 100)) {
          if (blocked.test(key)) continue;
          if (allowed.test(key) && (typeof item === 'number' || typeof item === 'boolean')) {
            if (typeof item !== 'number' || Number.isFinite(item)) fields.push({ field: key, value: item });
          } else if (allowed.test(key) && typeof item === 'string' && /^\d+(?:\.\d+)?%?$/.test(item)) {
            fields.push({ field: key, value: item });
          } else if (typeof item === 'object') walk(item, depth + 1);
        }
      }
      walk(value, 0);
      return fields;
    }
    function bodyFields(body) {
      try {
        if (typeof body === 'string' && body.length <= 262144) {
          try { return extract(JSON.parse(body)); }
          catch (_) { return extract(Object.fromEntries(new URLSearchParams(body))); }
        }
        if (body instanceof URLSearchParams) return extract(Object.fromEntries(body));
      } catch (_) {}
      return [];
    }
    function endpoint(value) {
      try {
        const url = new URL(String(value), location.href);
        if (url.origin !== location.origin || !/heartbeat|heart_beat|schedule|progress|learn|study|video|media|record/i.test(url.pathname)) return null;
        if (/\.(mp4|m3u8|ts|mp3|png|jpg|svg|js|css)$/i.test(url.pathname)) return null;
        // 丢弃查询参数，路径仅保留接口名称，去除数字和不透明标识。
        return url.pathname.split('/').map(part => /^[a-zA-Z_-]{1,48}$/.test(part) ? part : part ? ':id' : '').join('/');
      } catch (_) { return null; }
    }
    function snapshot(reason) {
      try {
        const route = AiWorkspace.getRoute();
        if (!route) return;
        const media = AiWorkspace.getMedia();
        const active = document.querySelector('.leaf-item.is-active') || document.querySelector('.nav-item-leaf-box .is-active');
        const root = active?.closest('.nav-item-leaf-box') || active;
        const progress = [];
        for (const node of [...(root?.querySelectorAll('[role="progressbar"], [class*="progress"], [class*="status"], svg circle, svg path') || [])].slice(0, 24)) {
          const item = {};
          for (const key of ['aria-valuenow', 'aria-valuemax', 'stroke-dasharray', 'stroke-dashoffset', 'r']) {
            const raw = node.getAttribute(key);
            if (raw && /^[\d.\s,%+-]+$/.test(raw) && raw.length < 100) item[key] = raw;
          }
          const text = String(node.getAttribute('aria-valuetext') || node.innerText || '').trim();
          if (/^\d+(?:\.\d+)?\s*%$/.test(text) || /^(已完成|学习完成|观看完成)$/.test(text)) item.label = text;
          if (Object.keys(item).length) progress.push(item);
        }
        add('sample', {
          reason, leafId: route.leafId, mediaType: route.type,
          visibility: document.visibilityState, focused: document.hasFocus(), online: navigator.onLine,
          media: media ? {
            time: finite(media.currentTime), duration: finite(media.duration), rate: finite(media.playbackRate),
            paused: media.paused, ended: media.ended, seeking: media.seeking,
            readyState: media.readyState, networkState: media.networkState,
            errorCode: media.error?.code || null
          } : null,
          directoryProgress: progress
        });
        if (media && !bound.has(media)) {
          bound.add(media);
          for (const event of ['play', 'playing', 'pause', 'ended', 'seeking', 'seeked', 'ratechange', 'waiting', 'stalled', 'error', 'loadedmetadata']) {
            media.addEventListener(event, () => snapshot('media:' + event));
          }
        }
      } catch (_) { add('sample_unavailable'); }
    }
    const bound = new WeakSet();
    function installNetworkObserver() {
      const win = unsafeWindow;
      let seq = 0;
      if (typeof win.fetch === 'function') {
        const originalFetch = win.fetch;
        win.fetch = function (...args) {
          let info = null;
          try {
            const resource = args[0];
            const target = endpoint(typeof resource === 'string' || resource instanceof URL ? resource : resource?.url);
            if (target) {
              info = { requestId: ++seq, endpoint: target, transport: 'fetch', ...requestContext(typeof resource === 'string' || resource instanceof URL ? resource : resource?.url, args[1]?.body) };
              add('request', { ...info, fields: bodyFields(args[1]?.body) });
            }
          } catch (_) {}
          const promise = originalFetch.apply(this, args);
          if (info) promise.then(response => {
            add('response', { ...info, status: response.status });
            try {
              if (/json/i.test(response.headers.get('content-type') || '') && Number(response.headers.get('content-length') || 0) <= 262144) {
                response.clone().text().then(text => {
                  if (text.length <= 262144) {
                    try { add('response_fields', { ...info, fields: extract(JSON.parse(text)) }); } catch (_) {}
                  }
                }).catch(() => {});
              }
            } catch (_) {}
          }, () => add('network_error', info)).catch(() => {});
          // 原始 Promise 原样返回，不等待或修改响应。
          return promise;
        };
      }
      const proto = win.XMLHttpRequest?.prototype;
      if (proto) {
        const originalOpen = proto.open;
        const originalSend = proto.send;
        const pending = new WeakMap();
        proto.open = function (...args) {
          const result = originalOpen.apply(this, args);
          try {
            const target = endpoint(args[1]);
            pending.set(this, target ? { requestId: ++seq, endpoint: target, transport: 'xhr', rawUrl: String(args[1]) } : null);
          } catch (_) {}
          return result;
        };
        proto.send = function (...args) {
          try {
            const pendingInfo = pending.get(this);
            const info = pendingInfo ? {
              requestId: pendingInfo.requestId, endpoint: pendingInfo.endpoint, transport: pendingInfo.transport,
              ...requestContext(pendingInfo.rawUrl, args[0])
            } : null;
            if (info) {
              add('request', { ...info, fields: bodyFields(args[0]) });
              this.addEventListener('loadend', () => {
                try {
                  add('response', { ...info, status: this.status });
                  if (this.responseType === 'json') add('response_fields', { ...info, fields: extract(this.response) });
                  else if (!this.responseType || this.responseType === 'text') {
                    const text = this.responseText;
                    if (text && text.length <= 262144) {
                      try { add('response_fields', { ...info, fields: extract(JSON.parse(text)) }); } catch (_) {}
                    }
                  }
                } catch (_) { add('response_unreadable', info); }
              }, { once: true });
            }
          } catch (_) {}
          return originalSend.apply(this, args);
        };
      }
      add('observer_ready', { fetch: typeof win.fetch === 'function', xhr: Boolean(proto) });
    }
    function download() {
      snapshot('export');
      flush();
      const payload = {
        schema: 1, exportedAt: new Date().toISOString(),
        note: '只读观察；HTTP成功不等于进度入账。未观察到请求也不证明网页没有发送。仅保留最近600条日志。',
        records
      };
      const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }));
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = '雨课堂诊断-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    }
    function start() {
      if (window.top !== window.self) return;
      try { installNetworkObserver(); } catch (_) { add('observer_unavailable'); }
      // 首次执行时工具对象已初始化，随后定时采集。
      setTimeout(() => snapshot('page_ready'), 0);
      setInterval(() => { snapshot('interval'); flush(); }, 10000);
      for (const event of ['focus', 'blur', 'online', 'offline', 'pagehide']) {
        window.addEventListener(event, () => { snapshot('page:' + event); flush(); });
      }
      document.addEventListener('visibilitychange', () => { snapshot('page:visibilitychange'); flush(); });
    }
    return { start, snapshot, download, add, extract, bodyFields, endpoint, getCompletion };
  })();


  const Utils = {
    isXuetangExamHost() {
      return location.hostname === 'examination.xuetangx.com';
    },
    isXuetangQuestionPage() {
      return this.isXuetangExamHost() && /^\/exam\/[^/]+/.test(location.pathname);
    },
    // 短暂睡眠，等待网页加载
    sleep: (ms = 1000) => new Promise(resolve => setTimeout(resolve, ms)),
    // 依次发送按下、抬起和点击事件，兼容依赖完整鼠标事件序列的控件。
    async humanClick(element) {
      if (!element) return;
      const view = element.ownerDocument?.defaultView || window;
      const mouse = type => element.dispatchEvent(new view.MouseEvent(type, { bubbles: true, cancelable: true, view }));
      mouse('mousedown');
      await this.sleep(40 + Math.random() * 60);
      mouse('mouseup');
      await this.sleep(40 + Math.random() * 80);
      element.click();
    },
    // 解析失败时返回调用方提供的默认值。
    safeJSONParse(value, fallback) {
      try {
        return JSON.parse(value);
      } catch (_) {
        return fallback;
      }
    },
    // 定期检查条件，超时或取消时返回 false。答题传入自己的取消信号。
    poll(checker, { interval = 1000, timeout = 20000, signal } = {}) {
      return new Promise(resolve => {
        const start = Date.now();
        const timer = setInterval(() => {
          if (signal ? signal.aborted : Session.isStopped()) {
            clearInterval(timer);
            resolve(false);
            return;
          }
          if (checker()) {
            clearInterval(timer);
            resolve(true);
            return;
          }
          if (Date.now() - start > timeout) {
            clearInterval(timer);
            resolve(false);
          }
        }, interval);
      });
    },
    // 旧版课程目录把 98%–100% 和「已完成」视为完成。
    isProgressDone(text) {
      if (!text) return false;
      return text.includes('100%') || text.includes('99%') || text.includes('98%') || text.includes('已完成');
    },
    getCurrentClassroomId() {
      const query = new URLSearchParams(location.search);
      const queryId = query.get('classroom_id');
      if (queryId) return queryId;

      const path = location.pathname;
      return path.match(/^\/ai-workspace\/lms-graph\/([^/]+)/)?.[1]
        || path.match(/^\/v2\/web\/studentLog\/([^/]+)/)?.[1]
        || path.match(/\/(\d+)\/studycontent$/)?.[1]
        || '';
    },
    returnUrl() { // 得到课程开始的url
      if (location.pathname.includes('/v2/web/studentLog/') || location.pathname.includes('pro/lms/')) {
        return location.href
      }
      return ""
    },
    isSupportedLearningPage() {
      const path = location.pathname;
      return path.includes('/ai-workspace/lms-graph/')
        || path.includes('/v2/web/')
        || path.includes('/pro/lms/');
    },
    waitForMountTarget(timeout = 15000) {
      const getTarget = () => document.body || document.documentElement;
      const existing = getTarget();
      if (existing) return Promise.resolve(existing);

      return new Promise(resolve => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          observer.disconnect();
          clearTimeout(timer);
          resolve(getTarget());
        };
        const observer = new MutationObserver(() => {
          if (getTarget()) finish();
        });
        observer.observe(document, { childList: true, subtree: true });
        document.addEventListener('DOMContentLoaded', finish, { once: true });
        window.addEventListener('load', finish, { once: true });
        const timer = setTimeout(finish, timeout);
      });
    },
    async getDDL() {
      const element = document.querySelector('video') || document.querySelector('audio');

      const fallback = 180_000;
      if (!element) return fallback;

      let duration = Number(element.duration);
      if (!Number.isFinite(duration) || duration <= 0) {
        await new Promise(resolve => element.addEventListener('loadedmetadata', resolve, { once: true }));
        duration = Number(element.duration);
      }

      const elementDurationMs = duration * 1000;               // 转为秒
      const timeout = Math.max(elementDurationMs * 3, 10_000); // 至少 10 秒（防极短视频）;
      return timeout;
    },
    // 关闭雨课堂的挂机/离开检测弹窗，避免遮罩拦截刷课流程
    dismissPopups() {
      const wrappers = document.querySelectorAll('.el-dialog__wrapper, .el-message-box__wrapper');
      for (const wrapper of wrappers) {
        const style = getComputedStyle(wrapper);
        const rect = wrapper.getBoundingClientRect();
        if (style.display === 'none' || style.visibility === 'hidden' || rect.width === 0) continue;
        const text = wrapper.innerText || '';
        const buttons = [...wrapper.querySelectorAll('button')];
        const clickBtn = label => {
          const btn = buttons.find(b => (b.innerText || '').trim().includes(label));
          if (btn) btn.click();
        };
        if (text.includes('好好学习') || text.includes('继续观看')) {
          clickBtn('继续观看');
        } else if (text.includes('报告老师')) {
          clickBtn('取消');
        }
      }
    }
  };

  // ---- 存储工具 ----
  const Store = {
    getProgress(url) {
      const raw = localStorage.getItem(Config.storageKeys.progress);
      const all = Utils.safeJSONParse(raw, {}) || { url: { outside: 0, inside: 0 } };
      if (!all[url]) {
        all[url] = { outside: 0, inside: 0 };
        localStorage.setItem(Config.storageKeys.progress, JSON.stringify(all));
      }
      return { all, current: all[url] };
    },
    setProgress(url, outside, inside = 0) {
      const raw = localStorage.getItem(Config.storageKeys.progress);
      const all = Utils.safeJSONParse(raw, {});
      all[url] = { outside, inside };
      localStorage.setItem(Config.storageKeys.progress, JSON.stringify(all));
    },
    removeProgress(url) {
      const raw = localStorage.getItem(Config.storageKeys.progress);
      const all = Utils.safeJSONParse(raw, {});
      delete all[url];
      localStorage.setItem(Config.storageKeys.progress, JSON.stringify(all));
    },
    getAIConf() {
      const raw = localStorage.getItem(Config.storageKeys.ai);
      const saved = Utils.safeJSONParse(raw, {}) || {};
      const previousFeatures = Utils.safeJSONParse(localStorage.getItem(Config.storageKeys.feature), {}) || {};
      const readMode = saved.readMode ?? (previousFeatures.useOCR === true ? 'ocr' : 'image');
      const conf = {
        url: saved.url ?? "https://api.deepseek.com/chat/completions",
        key: saved.key ?? "sk-xxxxxxx",
        model: saved.model ?? "deepseek-chat",
        apiFormat: saved.apiFormat ?? "openai", // openai 或 anthropic
        authMethod: saved.authMethod ?? "bearer", // bearer 或 x-api-key
        courseNotes: saved.courseNotes ?? {},
        readMode: readMode === "ocr" ? "ocr" : "image",
      };
      localStorage.setItem(Config.storageKeys.ai, JSON.stringify(conf));
      return conf;
    },
    setAIConf(conf) {
      localStorage.setItem(Config.storageKeys.ai, JSON.stringify(conf));
    },
    getProClassCount() {
      const value = localStorage.getItem(Config.storageKeys.proClassCount);
      return value ? Number(value) : 1;
    },
    setProClassCount(count) {
      localStorage.setItem(Config.storageKeys.proClassCount, count);
    },
    getFeatureConf() {
      const raw = localStorage.getItem(Config.storageKeys.feature);
      const saved = Utils.safeJSONParse(raw, {}) || {};
      const conf = {
        autoAI: saved.autoAI ?? false,
        autoComment: saved.autoComment ?? false,
        useOCR: saved.useOCR ?? true, // 是否启用 OCR 识题（关闭后截图直传多模态模型）
      };
      localStorage.setItem(Config.storageKeys.feature, JSON.stringify(conf));
      return conf;
    },
    setFeatureConf(conf) {
      localStorage.setItem(Config.storageKeys.feature, JSON.stringify(conf));
    },
    getRateConf() {
      const raw = localStorage.getItem(Config.storageKeys.rate);
      const saved = Utils.safeJSONParse(raw, {}) || {};
      // 目标倍速钳制到 1-16（与倍速迁移说明一致）；缺失、非法或非正值回退默认值
      const num = Number(saved.targetRate);
      const targetRate = Number.isFinite(num) && num > 0 ? Math.min(16, Math.max(1, num)) : Config.playbackRate;
      return {
        targetRate,
        buttonSetEnabled: saved.buttonSetEnabled ?? true,
        directSetEnabled: saved.directSetEnabled ?? true,
        keepAliveEnabled: saved.keepAliveEnabled ?? true,
        ratechangeBlockEnabled: saved.ratechangeBlockEnabled ?? true,
      };
    },
    setRateConf(conf) {
      localStorage.setItem(Config.storageKeys.rate, JSON.stringify(conf));
    },
    getFlowConf() {
      const saved = Utils.safeJSONParse(localStorage.getItem(Config.storageKeys.flow), {}) || {};
      return {
        autoSwitch: saved.autoSwitch ?? true,
        restoreOnStop: saved.restoreOnStop ?? true,
      };
    },
    setFlowConf(conf) {
      localStorage.setItem(Config.storageKeys.flow, JSON.stringify(conf));
    },
    getPendingAutoStart() {
      const raw = localStorage.getItem(Config.storageKeys.pendingAutoStart);
      const saved = Utils.safeJSONParse(raw, null);
      if (!saved || !saved.classroomId || !saved.ts) return null;
      if (Date.now() - saved.ts > 30 * 60 * 1000) {
        localStorage.removeItem(Config.storageKeys.pendingAutoStart);
        return null;
      }
      return saved;
    },
    setPendingAutoStart(classroomId = '', returnUrl = '') {
      if (!classroomId) return;
      const prev = this.getPendingAutoStart() || {};
      localStorage.setItem(Config.storageKeys.pendingAutoStart, JSON.stringify({
        classroomId,
        returnUrl: returnUrl || (prev.classroomId === classroomId ? prev.returnUrl : '') || '',
        ts: Date.now()
      }));
    },
    clearPendingAutoStart() {
      localStorage.removeItem(Config.storageKeys.pendingAutoStart);
    },
  };

  // ---- 刷课会话状态 ----
  // 用户点击“停止刷课”后持久化停止标记：重新加载页面（含其它标签页）也不会自动恢复刷课，
  // 只有再次点击“开始刷课”才会清除该状态。每次读取持久化值，保证多标签页之间状态一致。
  const Session = {
    isStopped() {
      return localStorage.getItem(Config.storageKeys.userStopped) === '1';
    },
    begin() {
      localStorage.removeItem(Config.storageKeys.userStopped);
    },
    stop() {
      localStorage.setItem(Config.storageKeys.userStopped, '1');
    }
  };

  // ---- UI 面板 ----
  function createPanel() {
    const iframe = document.createElement('iframe');
    iframe.style.position = 'fixed';
    iframe.style.top = '40px';
    iframe.style.left = '40px';
    iframe.style.width = '720px';
    iframe.style.height = '340px';
    iframe.style.zIndex = '999999';
    iframe.style.border = '1px solid #a3a3a3';
    iframe.style.borderRadius = '10px';
    iframe.style.background = '#fff';
    iframe.style.overflow = 'hidden';
    iframe.style.boxShadow = '6px 4px 17px 2px #000000';
    iframe.setAttribute('frameborder', '0');
    iframe.setAttribute('id', 'ykt-helper-iframe');
    iframe.setAttribute('allowtransparency', 'true');
    const mountTarget = document.body || document.documentElement;
    if (!mountTarget) {
      throw new Error('面板挂载点不存在');
    }
    mountTarget.appendChild(iframe);

    const doc = iframe.contentDocument || iframe.contentWindow.document;
    doc.open();
    doc.write(`
                  <style>
              /* 全局重置 */
              html, body { overflow: hidden; margin: 0; padding: 0; font-family: "Segoe UI", "PingFang SC", Avenir, Helvetica, Arial, sans-serif; color: #4a4a4a; background: transparent; }

              /* 主容器 */
              .mini-basic {
                position: absolute;
                inset: 0;
                background: #3a7afe;
                color: white;
                height: 100%;
                width: 100%;
                min-height: 42px;
                min-width: 42px;
                border-radius: 10px;
                text-align: center;
                line-height: 1;
                z-index: 1000000;
                cursor: pointer;
                display: none;
                align-items: center;
                justify-content: center;
                font-weight: bold;
                box-shadow: 0 4px 12px rgba(0,0,0,0);
              }
              .mini-basic.show {
                display: flex;
              }

              /* 面板主容器 */
              .panel {
                width: 100%;
                height: 100%;
                background: white;
                border-radius: 10px;
                position: relative;
                overflow: hidden;
              }

              /* 标题栏 */
              .header {
                text-align: center;
                height: 40px;
                background: #f7f7f7;
                color: #000;
                font-size: 18px;
                line-height: 40px;
                border-radius: 10px 10px 0 0;
                border-bottom: 2px solid #eee;
                cursor: move;
                position: relative;
                display: flex;
                align-items: center;
                justify-content: space-between;
                padding: 0 10px;
              }
              .tools ul {
                margin: 0;
                padding: 0;
                list-style: none;
                display: flex;
                gap: 5px;
              }
              .tools li {
                display: inline-block;
                cursor: pointer;
                font-size: 14px;
                padding: 0 5px;
              }

              /* 内容区 */
              .body {
                font-weight: normal;
                font-size: 13px;
                line-height: 22px;
                height: calc(100% - 85px);
                overflow-y: auto;
                padding: 6px 8px;
                box-sizing: border-box;
              }

              .info {
                margin: 0;
                padding: 0;
                list-style: none;
              }
              .info li {
                margin-bottom: 4px;
                color: #333;
              }

              /* 设置面板 */
              #settings {
                display: none;
                position: absolute;
                top: 40px;
                left: 0;
                width: 100%;
                height: calc(100% - 40px);
                background: white;
                z-index: 99;
                padding: 15px;
                box-sizing: border-box;
                overflow-y: auto;
              }

              /* 表单项 */
              .form-item {
                margin-bottom: 15px;
              }
              .form-item label {
                display: block;
                margin-bottom: 5px;
                font-size: 12px;
                color: #333;
              }
              .form-item input[type="text"],
              .form-item input[type="password"],
              .form-item input[type="number"] {
                width: 100%;
                padding: 8px;
                border: 1px solid #ddd;
                border-radius: 4px;
                font-size: 12px;
                box-sizing: border-box;
              }

              /* 复选框标签优化：避免“启用”跑到右边 */
              .form-item .checkbox-label {
                display: flex;
                align-items: center;
                gap: 8px;
                font-size: 12px;
                cursor: pointer;
              }
              .form-item .checkbox-label input[type="checkbox"] {
                margin: 0;
                width: auto;
              }

              /* 表单项提示文案 */
              .form-item .hint {
                margin-top: 4px;
                font-size: 11px;
                color: #999;
                line-height: 1.5;
              }

              /* 底部按钮栏 */
              .footer {
                position: absolute;
                bottom: 0;
                left: 0;
                width: 100%;
                background: #f7f7f7;
                color: #c5c5c5;
                font-size: 13px;
                line-height: 25px;
                border-radius: 0 0 10px 10px;
                border-bottom: 2px solid #eee;
                display: flex;
                justify-content: center;
                align-items: center;
                padding: 6px 0;
                gap: 10px;
              }
              .footer button {
                border: none;
                border-radius: 6px;
                color: white;
                cursor: pointer;
                padding: 6px 12px;
                font-size: 12px;
                transition: all 0.2s ease;
              }
              #btn-start {
                background-color: #1677ff;
              }
              #btn-start:hover {
                background-color: #f6ff00;
                color: black;
              }
              #btn-clear {
                background-color: #ff4d4f;
              }
              #btn-answer {
                background-color: #6554c0;
              }
              #btn-answer:disabled {
                opacity: 0.65;
                cursor: wait;
              }
              #btn-stop-answer { background-color: #9b4545; }
              #btn-stop-answer:disabled { opacity: .45; cursor: default; }
              #fill-answer-dialog {
                box-sizing: border-box;
                width: min(460px, calc(100% - 24px));
                height: 245px;
                min-width: min(270px, calc(100% - 24px));
                min-height: min(205px, calc(100% - 24px));
                max-width: calc(100% - 24px);
                max-height: calc(100% - 24px);
                border: 1px solid #d5d8df;
                border-radius: 10px;
                padding: 18px;
                color: #252835;
                overflow: auto;
                resize: both;
              }
              #fill-answer-dialog[open] { display: flex; flex-direction: column; }
              #fill-answer-dialog::backdrop { background: rgba(20, 25, 40, .28); }
              #fill-answer-title { margin: 0 0 10px; font-size: 16px; }
              #fill-answer-text {
                box-sizing: border-box;
                width: 100%;
                flex: 1;
                min-height: 42px;
                padding: 8px;
                border: 1px solid #d5d8df;
                border-radius: 6px;
                font: inherit;
                resize: none;
              }
              #fill-answer-status { margin-top: 8px; font-size: 12px; }
              #fill-answer-dialog form { margin-top: 10px; display: flex; justify-content: flex-end; gap: 8px; }
              #fill-answer-apply { color: white; background: #4859bb; border: 0; border-radius: 4px; padding: 5px 9px; }
              #fill-answer-apply:disabled { opacity: .45; }
              #btn-setting {
                background-color: #52c41a;
              }
              #btn-stop {
                background-color: #8c8c8c;
              }
              #btn-reload {
                background-color: #fa8c16;
              }

              /* 设置页底部按钮 */
              .settings-footer {
                text-align: center;
                margin-top: 12px;
                display: flex;
                justify-content: center;
                gap: 10px;
              }
              .settings-footer button {
                padding: 6px 15px;
                font-size: 12px;
                border-radius: 6px;
                border: none;
                cursor: pointer;
              }
              #save_settings {
                background-color: #1677ff;
                color: white;
              }
              #close_settings {
                background-color: #999;
                color: white;
              }
            </style>

            <div class="mini-basic" id="mini-basic">展开</div>
            <div class="panel" id="panel">
              <div class="header" id="header">
                雨课堂刷课助手
                <div class='tools'>
                  <ul>
                    <li class='minimality' id="minimality">_</li>
                    <li class='question' id="question">?</li>
                  </ul>
                </div>
              </div>
              <div class="body">
                <ul class="info" id="info">
                  <li>⭐ 脚本支持：雨课堂所有版本</li>
                  <li>🤖 <strong>支持模型：</strong>DeepSeek、Kimi(Moonshot)、通义千问、OpenAI、Claude(Anthropic)</li>
                  <li>「开始刷课」优先播放视频。「AI 答题」单独启动截图读题，停止答题会保留日志。</li>
                  <li>本脚本修改自 <a href="https://github.com/Niuwh/yuketang-jiaoben" target="_blank" rel="noopener noreferrer">Niuwh 的 yuketang-jiaoben 项目</a>。</li>
                  <li>🤝 脚本还有很多不足，欢迎各位一起完善代码</li>
                  <hr>
                </ul>
              </div>
              <div id="settings">
                <div class="form-item">
                  <label>API URL:</label>
                  <input type="text" id="ai_url" placeholder="https://api.deepseek.com/chat/completions">
                </div>
                <div class="form-item">
                  <label>API KEY:</label>
                  <input type="password" id="ai_key" placeholder="sk-xxxxxxxx">
                </div>
                <div class="form-item">
                  <label>Model Name:</label>
                  <input type="text" id="ai_model" placeholder="deepseek-chat">
                </div>
                <div class="form-item">
                  <label for="ai_course_notes">本课程讲义或术语（选填，供填空题使用）</label>
                  <textarea id="ai_course_notes" rows="4" style="box-sizing:border-box;width:100%;resize:vertical" placeholder="粘贴老师讲义里的原词、定义或固定列举"></textarea>
                </div>
                <div class="form-item">
                  <label for="ai_read_mode">读题方式</label>
                  <select id="ai_read_mode">
                    <option value="image">截图直传（模型和接口需支持图片）</option>
                    <option value="ocr">OCR 转文字（兼容纯文本接口）</option>
                  </select>
                </div>
                <div class="form-item">
                  <label>API Format:</label>
                  <select id="ai_format" style="width:100%;padding:8px;border:1px solid #ddd;border-radius:4px;font-size:12px;">
                    <option value="openai">OpenAI Format (Chat Completions)</option>
                    <option value="anthropic">Anthropic Format (Messages API)</option>
                  </select>
                </div>
                <div class="form-item">
                  <label>Auth Method:</label>
                  <select id="auth_method" style="width:100%;padding:8px;border:1px solid #ddd;border-radius:4px;font-size:12px;">
                    <option value="bearer">Bearer Token (Authorization: Bearer)</option>
                    <option value="x-api-key">X-API-Key Header</option>
                  </select>
                </div>
                <div class="form-item">
                  <label class="checkbox-label">
                    <input type="checkbox" id="feature_auto_comment">
                    用批量区图文/讨论自动回复
                  </label>
                </div>
                <div class="form-item">
                  <label style="font-weight:bold;font-size:13px;">视频倍速</label>
                  <input type="number" id="rate_target" min="1" max="16" step="0.5">
                  <div class="hint">目标倍速，范围 1-16（超出自动钳制），设为 1 即原速播放</div>
                </div>
                <div class="form-item">
                  <label class="checkbox-label">
                    <input type="checkbox" id="rate_button_set">
                    速度按钮改写设速（当前实现）
                  </label>
                  <div class="hint">改写播放器速度按钮并点击来设速；关闭后不再走按钮路径</div>
                </div>
                <div class="form-item">
                  <label class="checkbox-label">
                    <input type="checkbox" id="rate_direct_set">
                    直设媒体倍速（当前实现）
                  </label>
                  <div class="hint">直接给 video/audio 的 playbackRate 赋值（含按钮不可用时的兜底与倍速保活）；关闭后仅在按钮路径设速</div>
                </div>
                <div class="form-item">
                  <label class="checkbox-label">
                    <input type="checkbox" id="rate_keep_alive">
                    倍速保活（当前实现）
                  </label>
                  <div class="hint">播放期间定时检测并恢复被页面重置的倍速</div>
                </div>
                <div class="form-item">
                  <label class="checkbox-label">
                    <input type="checkbox" id="rate_unlock">
                    解除倍速限制：拦截倍速回写（新增）
                  </label>
                  <div class="hint">包装媒体元素的 playbackRate，拦截雨课堂播放器把倍速回写为低值（含限速定时器的异步回写）；用户手动调速不受影响</div>
                </div>
                <div class="form-item">
                  <label style="font-weight:bold;font-size:13px;">刷课流程</label>
                </div>
                <div class="form-item">
                  <label class="checkbox-label">
                    <input type="checkbox" id="flow_auto_switch">
                    自动切换下一个任务点/切换界面
                  </label>
                  <div class="hint">开启：当前任务点完成后自动点击下一个任务点或跳转其它页面继续刷课；关闭：完成后停留当前页面，手动切换后点击[开始刷课]继续（避免切换页面后抓取失败）</div>
                </div>
                <div class="form-item">
                  <label class="checkbox-label">
                    <input type="checkbox" id="flow_restore_on_stop">
                    停止刷课后还原修改
                  </label>
                  <div class="hint">开启：点击[停止刷课]时还原倍速、静音、倍速/暂停拦截包装等页面修改；关闭：保留这些修改（例如继续保持倍速播放）</div>
                </div>
                <div class="settings-footer">
                  <button id="save_settings">保存并关闭</button>
                  <button id="close_settings">取消</button>
                </div>
              </div>
              <div class="footer">
                <button id="btn-setting">脚本设置</button>
                <button id="btn-clear">清除课程进度缓存</button>
                <button id="btn-answer">AI 答题</button>
                <button id="btn-stop-answer" disabled>停止答题</button>
                <button id="btn-diagnostic">导出日志</button>
                <button id="btn-start">开始刷课</button>
                <button id="btn-stop">停止刷课</button>
                <button id="btn-reload">重新加载</button>
              </div>
            </div>
            <dialog id="fill-answer-dialog" aria-labelledby="fill-answer-title">
              <h2 id="fill-answer-title">填空题 AI 建议</h2>
              <textarea id="fill-answer-text" readonly aria-label="按空格顺序给出的 AI 建议"></textarea>
              <div id="fill-answer-status" role="status"></div>
              <form method="dialog">
                <button id="fill-answer-apply" type="button">填入答案</button>
                <button autofocus>关闭</button>
              </form>
            </dialog>
    `);
    doc.close();

    const ui = {
      iframe,
      doc,
      panel: doc.getElementById('panel'),
      header: doc.getElementById('header'),
      info: doc.getElementById('info'),
      btnAnswer: doc.getElementById('btn-answer'),
      btnStopAnswer: doc.getElementById('btn-stop-answer'),
      btnDiagnostic: doc.getElementById('btn-diagnostic'),
      btnStart: doc.getElementById('btn-start'),
      btnClear: doc.getElementById('btn-clear'),
      btnSetting: doc.getElementById('btn-setting'),
      btnStop: doc.getElementById('btn-stop'),
      btnReload: doc.getElementById('btn-reload'),
      settings: doc.getElementById('settings'),
      saveSettings: doc.getElementById('save_settings'),
      closeSettings: doc.getElementById('close_settings'),
      aiUrlInput: doc.getElementById('ai_url'),
      aiKeyInput: doc.getElementById('ai_key'),
      aiModelInput: doc.getElementById('ai_model'),
      aiCourseNotes: doc.getElementById('ai_course_notes'),
      aiReadMode: doc.getElementById('ai_read_mode'),
      aiFormatSelect: doc.getElementById('ai_format'),
      authMethodSelect: doc.getElementById('auth_method'),
      featureAutoComment: doc.getElementById('feature_auto_comment'),
      rateTargetInput: doc.getElementById('rate_target'),
      rateButtonSet: doc.getElementById('rate_button_set'),
      rateDirectSet: doc.getElementById('rate_direct_set'),
      rateKeepAlive: doc.getElementById('rate_keep_alive'),
      rateUnlock: doc.getElementById('rate_unlock'),
      flowAutoSwitch: doc.getElementById('flow_auto_switch'),
      flowRestoreOnStop: doc.getElementById('flow_restore_on_stop'),
      minimality: doc.getElementById('minimality'),
      question: doc.getElementById('question'),
      miniBasic: doc.getElementById('mini-basic')
    };

    let isDragging = false;
    let startX = 0, startY = 0, startLeft = 0, startTop = 0;
    const hostWindow = window.parent || window;
    const onMove = e => {
      if (!isDragging) return;
      const deltaX = e.screenX - startX;
      const deltaY = e.screenY - startY;
      const maxLeft = Math.max(0, hostWindow.innerWidth - iframe.offsetWidth);
      const maxTop = Math.max(0, hostWindow.innerHeight - iframe.offsetHeight);
      iframe.style.left = Math.min(Math.max(0, startLeft + deltaX), maxLeft) + 'px';
      iframe.style.top = Math.min(Math.max(0, startTop + deltaY), maxTop) + 'px';
    };
    const stopDrag = () => {
      if (!isDragging) return;
      isDragging = false;
      iframe.style.transition = '';
      doc.body.style.userSelect = '';
    };
    ui.header.addEventListener('mousedown', e => {
      isDragging = true;
      startX = e.screenX;
      startY = e.screenY;
      startLeft = parseFloat(iframe.style.left) || 0;
      startTop = parseFloat(iframe.style.top) || 0;
      iframe.style.transition = 'none';
      doc.body.style.userSelect = 'none';
      e.preventDefault();
    });
    doc.addEventListener('mousemove', onMove);
    hostWindow.addEventListener('mousemove', onMove);
    doc.addEventListener('mouseup', stopDrag);
    hostWindow.addEventListener('mouseup', stopDrag);
    hostWindow.addEventListener('blur', stopDrag);

    const normalSize = { width: parseFloat(iframe.style.width), height: parseFloat(iframe.style.height) };
    const miniSize = 64;
    let isMinimized = false;
    const enterMini = () => {
      if (isMinimized) return;
      isMinimized = true;
      ui.panel.style.display = 'none';
      ui.miniBasic.classList.add('show');
      iframe.style.width = miniSize + 'px';
      iframe.style.height = miniSize + 'px';
    };
    const exitMini = () => {
      if (!isMinimized) return;
      isMinimized = false;
      ui.panel.style.display = '';
      ui.miniBasic.classList.remove('show');
      iframe.style.width = normalSize.width + 'px';
      iframe.style.height = normalSize.height + 'px';
    };
    ui.minimality.addEventListener('click', enterMini);
    ui.miniBasic.addEventListener('click', exitMini);

    ui.question.addEventListener('click', () => {
      window.parent.alert('作者：niuwh.cn（重构版 by Codex）');
    });

    // 日志节点上限：长时间刷课时避免面板 DOM 无限增长拖慢渲染
    const MAX_LOG_ITEMS = 200;
    const appendLog = text => {
      const li = doc.createElement('li');
      li.innerText = text;
      ui.info.appendChild(li);
      while (ui.info.childElementCount > MAX_LOG_ITEMS) {
        ui.info.firstElementChild.remove();
      }
      if (ui.info.lastElementChild) ui.info.lastElementChild.scrollIntoView({ behavior: 'smooth', block: 'end', inline: 'nearest' });
    };

    const log = message => appendLog(message);
    const logScreenshot = imageUrl => {
      const li = doc.createElement('li');
      li.textContent = '发给 AI 的当前题截图';
      const image = doc.createElement('img');
      image.src = imageUrl;
      image.alt = '题干与选项或编号空格';
      image.style.cssText = 'display:block;max-width:100%;max-height:260px;object-fit:contain;object-position:left top';
      li.appendChild(image);
      ui.info.appendChild(li);
      while (ui.info.childElementCount > MAX_LOG_ITEMS) ui.info.firstElementChild.remove();
      li.scrollIntoView({ block: 'end', inline: 'nearest' });
    };

    const warn = message => appendLog('⚠️警告：' + message);
    const error = message => appendLog('🚨报错：' + message);

    const defaultAI = { url: 'https://api.deepseek.com/chat/completions', key: 'sk-xxxxxxx', model: 'deepseek-chat', apiFormat: 'openai', authMethod: 'bearer' };
    const loadAIConf = () => {
      const saved = Store.getAIConf();
      ui.aiUrlInput.value = saved.url || defaultAI.url;
      ui.aiKeyInput.value = saved.key || defaultAI.key;
      ui.aiModelInput.value = saved.model || defaultAI.model;
      ui.aiFormatSelect.value = saved.apiFormat || defaultAI.apiFormat;
      ui.authMethodSelect.value = saved.authMethod || defaultAI.authMethod;
      ui.aiCourseNotes.value = saved.courseNotes?.[Utils.getCurrentClassroomId() || "default"] || "";
      ui.aiReadMode.value = saved.readMode;
    };
    const loadFeatureConf = () => {
      const saved = Store.getFeatureConf();
      ui.featureAutoComment.checked = saved.autoComment;
    };
    const loadRateConf = () => {
      const saved = Store.getRateConf();
      ui.rateTargetInput.value = saved.targetRate;
      ui.rateButtonSet.checked = saved.buttonSetEnabled;
      ui.rateDirectSet.checked = saved.directSetEnabled;
      ui.rateKeepAlive.checked = saved.keepAliveEnabled;
      ui.rateUnlock.checked = saved.ratechangeBlockEnabled;
    };
    const loadFlowConf = () => {
      const saved = Store.getFlowConf();
      ui.flowAutoSwitch.checked = saved.autoSwitch;
      ui.flowRestoreOnStop.checked = saved.restoreOnStop;
    };
    loadAIConf();
    loadFeatureConf();
    loadRateConf();
    loadFlowConf();
    ui.btnSetting.onclick = () => {
      loadAIConf();
      loadFeatureConf();
      loadRateConf();
      loadFlowConf();
      ui.settings.style.display = 'block';
    };
    ui.closeSettings.onclick = () => {
      ui.settings.style.display = 'none';
    };
    ui.saveSettings.onclick = () => {
      const courseNotes = { ...Store.getAIConf().courseNotes };
      const classroom = Utils.getCurrentClassroomId() || 'default';
      const notes = ui.aiCourseNotes.value.trim();
      if (notes) courseNotes[classroom] = notes;
      else delete courseNotes[classroom];
      const conf = {
        url: ui.aiUrlInput.value.trim(),
        key: ui.aiKeyInput.value.trim(),
        model: ui.aiModelInput.value.trim(),
        apiFormat: ui.aiFormatSelect.value,
        authMethod: ui.authMethodSelect.value,
        courseNotes,
        readMode: ui.aiReadMode.value
      };
      Store.setAIConf(conf);
      const featureConf = {
        autoComment: ui.featureAutoComment.checked,
        useOCR: conf.readMode === "ocr"
      };
      Store.setFeatureConf(featureConf);
      const rateConf = {
        targetRate: Number(ui.rateTargetInput.value),
        buttonSetEnabled: ui.rateButtonSet.checked,
        directSetEnabled: ui.rateDirectSet.checked,
        keepAliveEnabled: ui.rateKeepAlive.checked,
        ratechangeBlockEnabled: ui.rateUnlock.checked
      };
      Store.setRateConf(rateConf);
      const flowConf = {
        autoSwitch: ui.flowAutoSwitch.checked,
        restoreOnStop: ui.flowRestoreOnStop.checked
      };
      Store.setFlowConf(flowConf);
      // 先还原旧的倍速拦截包装，下次接管媒体时按新开关重新安装
      RateUnlock.uninstallAll();
      ui.settings.style.display = 'none';
      log('✅ 脚本配置已保存');
      if (!featureConf.useOCR) {
        log('已关闭 OCR：答题时截图将直接发送给多模态模型');
      }
    };

    let answerRun = null;
    ui.btnAnswer.onclick = async () => {
      if (ui.btnAnswer.disabled) return;
      if (running) {
        log('请先停止刷课，再启动 AI 答题');
        return;
      }
      const pending = Store.getPendingAutoStart();
      if (pending && pending.classroomId === Utils.getCurrentClassroomId()) Store.clearPendingAutoStart();
      const run = new AbortController();
      answerRun = run;
      ui.btnAnswer.disabled = true;
      ui.btnStopAnswer.disabled = false;
      try {
        await Solver.answerExercises(run.signal);
      } catch (err) {
        if (!run.signal.aborted) warn(`AI 答题失败：${err?.message || err}`);
      } finally {
        if (answerRun === run) {
          answerRun = null;
          ui.btnAnswer.disabled = false;
          ui.btnStopAnswer.disabled = true;
        }
      }
    };
    ui.btnStopAnswer.onclick = () => {
      if (!answerRun) return;
      answerRun.abort();
      answerRun = null;
      sessionStorage.removeItem(Config.storageKeys.pendingExercise);
      ui.btnAnswer.disabled = false;
      ui.btnStopAnswer.disabled = true;
      log('已停止连续答题，日志已保留');
    };

    ui.btnDiagnostic.onclick = () => Diagnostics.download();

    ui.btnClear.onclick = () => {
      Store.removeProgress(window.parent.location.href);
      localStorage.removeItem(Config.storageKeys.proClassCount);
      Store.clearPendingAutoStart();
      log('已清除当前课程的刷课进度缓存');
    };

    let stopHandler = null;
    // 结束刷课会话，根据设置还原页面和播放器，保留课程进度缓存。
    ui.btnStop.onclick = () => {
      if (stopHandler) {
        stopHandler();
        return;
      }
      Session.stop();
      Store.clearPendingAutoStart();
      log('已停止刷课');
    };

    // 刷新会结束答题；仅在刷课仍在运行时记录刷课续跑状态。
    ui.btnReload.onclick = () => {
      ui.btnStopAnswer.onclick();
      sessionStorage.removeItem(Config.storageKeys.pendingExercise);
      if (running && !Session.isStopped()) {
        Store.setPendingAutoStart(Utils.getCurrentClassroomId());
      }
      log('正在重新加载脚本...');
      window.parent.location.reload();
    };

    let startHandler = null;
    let running = false;
    const invokeStart = () => {
      if (answerRun) {
        log('请先停止答题，再启动刷课');
        return;
      }
      if (running) {
        log('已在刷课中，忽略重复启动');
        return;
      }
      running = true;
      log('启动中...');
      ui.btnStart.innerText = '刷课中...';
      startHandler && startHandler();
    };

    const fillDialog = doc.getElementById('fill-answer-dialog');
    const fillApply = doc.getElementById('fill-answer-apply');
    const fillStatus = doc.getElementById('fill-answer-status');
    let panelBounds;
    fillDialog.addEventListener('close', () => {
      if (fillDialog.open || !panelBounds) return;
      Object.assign(iframe.style, panelBounds);
      panelBounds = null;
      fillApply.onclick = null;
    });

    // 暴露面板控件和流程入口。
    return {
      ...ui,
      log,
      logScreenshot,
      warn,
      error,
      showFillAnswer(answer, count, apply) {
        doc.getElementById('fill-answer-title').textContent = `填空题 AI 建议（${count} 空）`;
        doc.getElementById('fill-answer-text').value = answer;
        fillApply.disabled = !apply;
        fillStatus.textContent = apply ? '可拖动右下角调整大小。' : '没有可按编号填入的答案，请手动核对。';
        const runApply = async () => {
          fillApply.disabled = true;
          try {
            const result = await apply();
            if (fillApply.onclick !== runApply) return;
            fillStatus.textContent = result;
            log(fillStatus.textContent);
          } catch (err) {
            if (fillApply.onclick !== runApply) return;
            fillStatus.textContent = err.message;
            warn(err.message);
          } finally {
            if (fillApply.onclick === runApply) fillApply.disabled = false;
          }
        };
        fillApply.onclick = apply ? runApply : null;
        if (fillDialog.open) return;
        if (!panelBounds) {
          panelBounds = Object.fromEntries(['width', 'height', 'left', 'top'].map(key => [key, iframe.style[key]]));
        }
        const bounds = iframe.getBoundingClientRect();
        const width = Math.min(760, hostWindow.innerWidth - 12);
        const height = Math.min(490, hostWindow.innerHeight - 12);
        Object.assign(iframe.style, {
          width: `${width}px`, height: `${height}px`,
          left: `${Math.max(0, Math.min(bounds.left, hostWindow.innerWidth - width - 4))}px`,
          top: `${Math.max(0, Math.min(bounds.top, hostWindow.innerHeight - height - 4))}px`
        });
        fillDialog.showModal();
      },
      setStartHandler(fn) {
        startHandler = fn;
        ui.btnStart.onclick = invokeStart;
      },
      setStopHandler(fn) {
        stopHandler = fn;
      },
      start() {
        invokeStart();
      },
      resetStartButton(text = '开始刷课') {
        ui.btnStart.innerText = text;
        if (text !== '刷课中...') running = false;
      }
    };
  }

  // ---- 倍速解锁：拦截雨课堂 xt 播放器的倍速回写 ----
  // xt 播放器的限速器（timeupdate + setInterval 每秒执行）会把倍速强制写回内部记录值（默认 1）。
  // 这里不删除页面的监听（内部数据结构不可靠），而是包装媒体元素自身的 playbackRate setter：
  // 拦截低于目标倍速的非手动回写（限速定时器/事件回调里的回写），用户手势内的手动调速放行。
  const RateUnlock = {
    // media -> { hadOwn, origDesc }：元素级 playbackRate 包装的还原记录
    // 停止或更新设置时需要枚举已包装元素，以便还原。
    installedMedia: new Map(),

    // 幂等安装：同一元素重复调用不叠加包装；必须先于首次设速调用（设速后限速器就开始回写）
    ensure(media) {
      media = media || document.querySelector('video') || document.querySelector('audio');
      if (!media || !Store.getRateConf().ratechangeBlockEnabled) return false;
      if (this.installedMedia.has(media)) return true;
      const ownDesc = Object.getOwnPropertyDescriptor(media, 'playbackRate');
      const desc = ownDesc || Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'playbackRate');
      if (!desc || typeof desc.get !== 'function' || typeof desc.set !== 'function') return false;
      let interceptLogged = false;
      try {
        Object.defineProperty(media, 'playbackRate', {
          configurable: true,
          enumerable: desc.enumerable,
          get() {
            return desc.get.call(this);
          },
          set(value) {
            const num = Number(value);
            const conf = Store.getRateConf();
            // 低于目标倍速的非手动回写（如限速定时器写回 1）一律拦截
            if (conf.ratechangeBlockEnabled && conf.targetRate > 1
              && Number.isFinite(num) && num < conf.targetRate
              && !RateUnlock.isUserGesture()) {
              if (!interceptLogged) {
                interceptLogged = true;
                console.log('[倍速] 已拦截页面的倍速回写（解除倍速限制生效）');
              }
              return;
            }
            desc.set.call(this, value);
          }
        });
      } catch (e) {
        console.warn('[倍速] 倍速回写拦截安装失败：', e);
        return false;
      }
      this.installedMedia.set(media, { hadOwn: !!ownDesc, origDesc: ownDesc || null });
      console.log(`[倍速] 倍速回写拦截已启用：低于 ${Store.getRateConf().targetRate}x 的非手动回写将被拦截`);
      return true;
    },

    // 是否处于用户手势中；不支持 userActivation 的浏览器按非手势处理（优先保证拦截生效）
    isUserGesture() {
      try {
        if (navigator.userActivation) return navigator.userActivation.isActive === true;
      } catch (_) { /* 忽略环境差异 */ }
      return false;
    },

    // 明确的清理/还原入口：恢复全部被包装的元素（面板保存后按新开关重新安装）
    uninstallAll() {
      for (const [media, record] of this.installedMedia) {
        try {
          if (record.hadOwn && record.origDesc) Object.defineProperty(media, 'playbackRate', record.origDesc);
          else delete media.playbackRate;
        } catch (_) { /* 单个还原失败不影响其余对象 */ }
      }
      this.installedMedia.clear();
    }
  };

  // ---- 旧版播放器暂停拦截 ----
  // 旧版播放器会在失焦等场景调用媒体的 pause()。
  // 旧版刷课期间包装 pause；停止刷课、临近结尾、视频结束或当前任务完成时允许暂停。
  // 新版学习空间通过 guardForegroundPlayback 实现失焦暂停。
  const PauseGuard = {
    // media -> { hadOwn, origPause, allowPause }：元素级 pause 包装的还原记录与放行判定
    // 卸载时需要枚举全部已包装元素，以便还原。
    installed: new Map(),

    // 幂等安装：同一元素重复调用不叠加包装，仅更新放行判定（随任务轮换更新 shouldResume）
    install(media, allowPause = () => true) {
      if (!media) return false;
      const record = this.installed.get(media);
      if (record) {
        record.allowPause = allowPause;
        return true;
      }
      const hadOwn = Object.prototype.hasOwnProperty.call(media, 'pause');
      const origPause = media.pause;
      if (typeof origPause !== 'function') return false;
      let interceptLogged = false;
      try {
        media.pause = function () {
          const rec = PauseGuard.installed.get(media);
          if (!rec || rec.allowPause()) return origPause.apply(this, arguments);
          if (!interceptLogged) {
            interceptLogged = true;
            console.log('[暂停] 已拦截页面的暂停动作（暂停拦截生效）');
          }
          // 空方法：吞掉本次暂停动作
        };
      } catch (e) {
        console.warn('[暂停] 暂停拦截安装失败：', e);
        return false;
      }
      this.installed.set(media, { hadOwn, origPause, allowPause });
      return true;
    },

    // 还原单个元素被包装的 pause
    uninstall(media) {
      const record = this.installed.get(media);
      if (!record) return;
      try {
        if (record.hadOwn) media.pause = record.origPause;
        else delete media.pause;
      } catch (_) { /* 单个还原失败不影响其余对象 */ }
      this.installed.delete(media);
    },

    // 明确的清理/还原入口：恢复全部被包装的元素（停止刷课时还原页面修改）
    uninstallAll() {
      for (const media of [...this.installed.keys()]) {
        this.uninstall(media);
      }
    }
  };

  // ---- 页面/播放器修改的还原记录 ----
  // 快照脚本首次改动前的原值（媒体倍速/音量/静音、速度按钮 DOM、防切屏包装），
  // 停止刷课时一次性还原。用 Map 保证还原时可枚举全部对象（记录仅在页面生命周期内有效）。
  const PageRestore = {
    mediaStates: new Map(), // media -> { playbackRate, volume, muted, defaultMuted }
    nodeStates: new Map(), // node -> { attrs: {name: 原值|null}, text }
    screenCheckUndo: null,

    snapshotMedia(media) {
      if (!media || this.mediaStates.has(media)) return;
      this.mediaStates.set(media, {
        playbackRate: media.playbackRate,
        volume: media.volume,
        muted: media.muted,
        defaultMuted: media.defaultMuted
      });
    },
    snapshotNode(node, attrs = []) {
      if (!node || this.nodeStates.has(node)) return;
      const savedAttrs = {};
      for (const name of attrs) savedAttrs[name] = node.getAttribute(name);
      this.nodeStates.set(node, { attrs: savedAttrs, text: node.innerText });
    },
    restoreAll() {
      // 先卸载倍速/暂停拦截包装，避免还原时被拦截
      RateUnlock.uninstallAll();
      PauseGuard.uninstallAll();
      for (const [media, state] of this.mediaStates) {
        try {
          media.playbackRate = state.playbackRate;
          media.volume = state.volume;
          media.muted = state.muted;
          media.defaultMuted = state.defaultMuted;
        } catch (_) { /* 单个对象还原失败不影响其余对象 */ }
      }
      this.mediaStates.clear();
      for (const [node, state] of this.nodeStates) {
        try {
          for (const [name, value] of Object.entries(state.attrs)) {
            if (value === null) node.removeAttribute(name);
            else node.setAttribute(name, value);
          }
          node.innerText = state.text;
        } catch (_) { }
      }
      this.nodeStates.clear();
      if (this.screenCheckUndo) {
        this.screenCheckUndo();
        this.screenCheckUndo = null;
      }
    }
  };

  // ---- 播放器工具 ----
  const Player = {
    isNearEnd(media, threshold = 1) {
      if (!media) return false;
      const duration = Number(media.duration || 0);
      const currentTime = Number(media.currentTime || 0);
      return Number.isFinite(duration) && duration > 1 && currentTime > 0 && duration - currentTime <= threshold;
    },
    // 接管媒体并设速：autoplay 为 true 时先启动播放并静音（音频/内嵌视频路径）
    applySpeed(media, autoplay = false) {
      if (Session.isStopped()) return;
      const conf = Store.getRateConf();
      const target = media || document.querySelector('video') || document.querySelector('audio');
      if (!target) return;
      // 倍速回写拦截必须先于首次设速安装：设速后限速器就会开始回写
      RateUnlock.ensure(target);
      // 记录原值，停止刷课时还原
      PageRestore.snapshotMedia(target);
      if (autoplay) {
        target.play();
        target.volume = 0;
      }
      const rate = conf.targetRate;
      const rateText = Number(rate).toFixed(2);
      const speedBtn = document.querySelector('xt-speedlist xt-button') || document.getElementsByTagName('xt-speedlist')[0]?.firstElementChild?.firstElementChild;
      const speedWrap = document.getElementsByTagName('xt-speedbutton')[0];
      if (conf.buttonSetEnabled && speedBtn && speedWrap && target.tagName.toLowerCase() === 'video') {
        PageRestore.snapshotNode(speedBtn, ['data-speed', 'keyt']);
        speedBtn.setAttribute('data-speed', rate);
        speedBtn.setAttribute('keyt', rateText);
        speedBtn.innerText = `${rateText}X`;
        const mousemove = document.createEvent('MouseEvent');
        mousemove.initMouseEvent('mousemove', true, true, unsafeWindow, 0, 10, 10, 10, 10, 0, 0, 0, 0, 0, null);
        speedWrap.dispatchEvent(mousemove);
        speedBtn.click();
      } else if (conf.directSetEnabled) {
        target.playbackRate = rate;
      }
    },
    mute() {
      if (Session.isStopped()) return;
      const muteBtn = document.querySelector('#video-box > div > xt-wrap > xt-controls > xt-inner > xt-volumebutton > xt-icon');
      if (muteBtn) muteBtn.click();
      const video = document.querySelector('video');
      if (video) {
        PageRestore.snapshotMedia(video);
        video.volume = 0;
      }
    },
    // 暂停拦截：刷课期间把 pause 替换为空方法，而非“检测到暂停再自动播放”（后者会与页面暂停互相打架）
    // 停止刷课/视频结束/临近结尾/任务完成时放行真实暂停
    blockPause(media, shouldResume = () => true) {
      if (!media) return () => { };
      const allowPause = () => Session.isStopped() || media.ended || this.isNearEnd(media) || !shouldResume();
      PauseGuard.install(media, allowPause);
      // 启动播放（仅需一次；之后页面的暂停动作直接被拦截，无需反复检测恢复）
      let retryTimer = 0;
      const startPlay = () => {
        if (allowPause()) return;
        media.play().catch(e => {
          if (allowPause()) return;
          console.warn('自动播放失败:', e);
          retryTimer = setTimeout(startPlay, 3000);
        });
      };
      startPlay();
      return () => {
        clearTimeout(retryTimer);
        PauseGuard.uninstall(media);
      };
    },
    waitForEnd(media, timeout = 0) {
      return new Promise(resolve => {
        if (!media) return resolve();
        if (media.ended) return resolve();
        let timer;
        let stopTimer;
        const finish = () => {
          clearTimeout(timer);
          clearInterval(stopTimer);
          media.removeEventListener('ended', onEnded);
          resolve();
        };
        const onEnded = () => finish();
        media.addEventListener('ended', onEnded, { once: true });
        // 停止刷课时提前结束等待，让调用流程尽快收尾
        stopTimer = setInterval(() => { if (Session.isStopped()) finish(); }, 500);
        if (timeout > 0) {
          timer = setTimeout(finish, timeout);
        }
      });
    }
  };

  // ---- ai-workspace 路由工具 ----
  const AiWorkspace = {
    normalizeText(text) {
      return String(text || '').replace(/\s+/g, ' ').trim();
    },
    isVisibleElement(element) {
      if (!element || element.nodeType !== 1) return false;
      const view = element.ownerDocument?.defaultView || window;
      const style = view.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== 'none'
        && style.visibility !== 'hidden'
        && rect.width > 0
        && rect.height > 0;
    },
    getRoute() {
      const match = location.pathname.match(/^\/ai-workspace\/lms-graph\/([^/]+)\/([^/]+)\/([^/?#]+)/);
      if (!match) return null;
      const [, classroomId, type, leafId] = match;
      const query = new URLSearchParams(location.search);
      return {
        classroomId,
        type,
        leafId,
        nodeId: query.get('node_id') || ''
      };
    },
    getMedia() {
      // 选取可见的 video 或任意 audio 作为接管目标
      const candidates = [...document.querySelectorAll('video, audio')].filter(media => {
        if (!(media instanceof HTMLMediaElement)) return false;
        const rect = media.getBoundingClientRect();
        return (rect.width > 0 && rect.height > 0) || media.tagName.toLowerCase() === 'audio';
      });
      if (!candidates.length) return document.querySelector('video') || document.querySelector('audio');
      const score = media => {
        const rect = media.getBoundingClientRect();
        const area = rect.width * rect.height;
        const playingBoost = !media.paused && !media.ended ? 1_000_000 : 0;
        const currentBoost = Number(media.currentTime || 0);
        return playingBoost + area + currentBoost;
      };
      return [...candidates].sort((a, b) => score(b) - score(a))[0];
    },
    isPlayerDone(media, { startTime = 0, minPlayedDelta = 0 } = {}) {
      if (!media) return false;
      const currentTime = Number(media?.currentTime || 0);
      const duration = Number(media?.duration || 0);
      const playedDelta = Math.max(0, currentTime - startTime);
      if (playedDelta < minPlayedDelta) return false;
      if (media?.ended) return true;
      if (duration > 1 && currentTime > 0 && duration - currentTime <= 1) return true;
      const display = document.querySelector('.xt_video_player_current_time_display')?.innerText?.trim() || '';
      const [current, total] = display.split(' / ').map(text => text?.trim());
      return Boolean(playedDelta >= minPlayedDelta && current && total && current === total);
    },
    getActiveLeafTitle() {
      return document.querySelector('.leaf-item.is-active')?.innerText?.replace(/\s+/g, ' ').trim() || '';
    },
    getExerciseDocument() {
      const localHasExercise = document.querySelector('#app .container-body .container-problem')
        || document.querySelector('#app .container-problem')
        || document.querySelector('.container-problem');
      if (localHasExercise) return document;

      const frames = [...document.querySelectorAll('iframe')];
      for (const frame of frames) {
        try {
          const doc = frame.contentDocument;
          if (!doc?.body) continue;
          if (
            doc.querySelector('.container-problem')
            || doc.querySelector('.subject-item')
            || doc.querySelector('.item-body')
          ) {
            return doc;
          }
        } catch (_) {
          // 跳过浏览器限制访问的 iframe。
        }
      }
      return null;
    },
    getExerciseContainer() {
      const exerciseDoc = this.getExerciseDocument();
      return exerciseDoc?.querySelector('#app .container-body .container-problem')
        || exerciseDoc?.querySelector('#app .container-problem')
        || exerciseDoc?.querySelector('.container-problem')
        || null;
    },
    getExerciseQuestionBody(root = this.getExerciseContainer()) {
      if (!root) return null;
      const itemType = [...root.querySelectorAll('.item-type')].find(el => this.isVisibleElement(el));
      if (itemType?.parentElement) return itemType.parentElement;
      const selectors = [
        '.item-body',
        '.problem-content',
        '.question-content',
        '.problem-main',
        '.problem-body',
        '.question-body',
        '[class*="problem-content"]',
        '[class*="question-content"]',
        '[class*="problem-body"]',
        '[class*="question-body"]'
      ];
      for (const selector of selectors) {
        const match = [...root.querySelectorAll(selector)].find(el => this.isVisibleElement(el));
        if (match) return match;
      }
      return root.nodeType === 1 ? root : null;
    },
    getAllScourse() { // 获得ai-workspace的课程列表
      const list = document?.querySelectorAll(".nav-item-leaf-box")
      if (!list) panel.warn("没有发现课程资源")
      return list
    }
  };

  // ---- pro/lms 课件页的可见性兼容处理 ----
  function preventScreenCheck() {
    const win = unsafeWindow;
    // 幂等安装：重复调用不再叠加包装，并登记还原入口（停止刷课时恢复页面原行为）
    if (PageRestore.screenCheckUndo) return;
    const blackList = new Set(['visibilitychange', 'blur', 'pagehide']);
    const origWinAdd = win.addEventListener;
    const origDocAdd = document.addEventListener;
    win._addEventListener = origWinAdd;
    win.addEventListener = (...args) => blackList.has(args[0]) ? undefined : win._addEventListener(...args);
    document._addEventListener = origDocAdd;
    document.addEventListener = (...args) => blackList.has(args[0]) ? undefined : document._addEventListener(...args);
    // 属性遮蔽声明为可配置，便于停止刷课时删除还原
    Object.defineProperties(document, {
      hidden: { value: false, configurable: true },
      visibilityState: { value: 'visible', configurable: true },
      hasFocus: { value: () => true, configurable: true },
      onvisibilitychange: { get: () => undefined, set: () => { }, configurable: true },
      onblur: { get: () => undefined, set: () => { }, configurable: true }
    });
    Object.defineProperties(win, {
      onblur: { get: () => undefined, set: () => { }, configurable: true },
      onpagehide: { get: () => undefined, set: () => { }, configurable: true }
    });
    PageRestore.screenCheckUndo = () => {
      try {
        win.addEventListener = origWinAdd;
        delete win._addEventListener;
      } catch (_) { /* 尽力还原 */ }
      try {
        document.addEventListener = origDocAdd;
        delete document._addEventListener;
      } catch (_) { }
      for (const key of ['hidden', 'visibilityState', 'hasFocus', 'onvisibilitychange', 'onblur']) {
        try { delete document[key]; } catch (_) { }
      }
      for (const key of ['onblur', 'onpagehide']) {
        try { delete win[key]; } catch (_) { }
      }
    };
  }

  // ---- 截图读题与 AI ----
  const fillFieldSelector = 'input:not([type]), input[type="text"], input[type="number"], textarea, [contenteditable="true"]';
  const Solver = {
    screenshotData(canvas) {
      const url = canvas.toDataURL('image/png');
      if (!url.startsWith('data:image/png;base64,')) throw new Error('当前题截图为空或尺寸过大');
      return url;
    },
    async encodeOcrImage(image, label) {
      try {
        const png = await new Promise(resolve => image.toBlob(resolve, 'image/png'));
        if (!png?.size) throw new Error('图片为空');
        return new Uint8Array(await png.arrayBuffer());
      } catch (err) {
        throw new Error(`${label}截图转换失败：${err?.message || err}`);
      }
    },
    isFillHeading(root) {
      const heading = root.querySelector('.item-type, h1, h2, h3, h4');
      const pattern = /^(?:第\s*\d+\s*题\s*)?(?:\d+\s*[.．、)）]?\s*)?填\s*空\s*题/;
      return [heading?.innerText, root.innerText].some(text => pattern.test(AiWorkspace.normalizeText(text)));
    },
    getFillFields(root) {
      const fields = [...root.querySelectorAll(fillFieldSelector)].filter(field => AiWorkspace.isVisibleElement(field));
      if (!this.isFillHeading(root) && !fields.some(field => /^(?:请输入|输入|请填写|填写)答案$/.test(field.getAttribute('placeholder')?.trim()))) return [];
      return fields.filter(field => !fields.some(outer => outer !== field && outer.contains(field)));
    },
    parseFillAnswers(text, count) {
      const answers = new Array(count).fill('');
      const conflicts = new Set();
      for (const line of text.split(/\r?\n|[；;]\s*(?=第\s*[\d０-９]+\s*空)/)) {
        const clean = line.trim().replace(/^(?:[-*•]\s+)?/, '').replace(/\*\*/g, '').trim();
        const match = clean.match(/^(?:第\s*([\d０-９]+)\s*空\s*[:：.、]?\s*|([\d０-９]+)\s*[.．、:：)）]\s*)(.+)$/);
        const single = count === 1 ? clean.match(/^(?:正确)?答案\s*[:：]\s*(.+)$/) : null;
        if (!match && !single) continue;
        const index = match ? Number((match[1] || match[2]).normalize('NFKC')) - 1 : 0;
        const value = (match?.[3] || single[1]).trim().replace(/^`(.+)`$/, '$1');
        if (index < 0 || index >= count || /^(?:[（(])?(?:不确定|无法确定|无法判断|无法识别|未知)(?:[）)])?[。.!！]?$/.test(value)) continue;
        if (answers[index] && answers[index] !== value) conflicts.add(index);
        answers[index] = value;
      }
      for (const index of conflicts) answers[index] = '';
      return answers;
    },
    fillFieldValue(field) {
      return (field.matches('input, textarea') ? field.value : field.textContent)?.trim() || '';
    },
    writeFillField(field, answer, notifyChange = true) {
      if (!answer || this.fillFieldValue(field) || field.matches(':disabled, [readonly], [aria-disabled="true"]') || !AiWorkspace.isVisibleElement(field)) return false;
      const view = field.ownerDocument.defaultView;
      if (field.matches('input, textarea')) {
        const prototype = field.tagName === 'INPUT' ? view.HTMLInputElement.prototype : view.HTMLTextAreaElement.prototype;
        Object.getOwnPropertyDescriptor(prototype, 'value').set.call(field, answer);
        if (!field.value) return false;
      } else {
        field.textContent = answer;
      }
      field.dispatchEvent(new view.Event('input', { bubbles: true, composed: true }));
      if (notifyChange && field.isConnected) field.dispatchEvent(new view.Event('change', { bubbles: true }));
      return true;
    },
    applyFillAnswers(root, fields, answers) {
      let filled = 0;
      for (const [index, field] of fields.entries()) {
        if (this.getQuestionRoot() !== root || !root.contains(field)) break;
        if (this.writeFillField(field, answers[index])) filled++;
      }
      return filled;
    },
    async applyXuetangFillAnswers(root, fields, answers, signal) {
      const expected = fields.map(field => this.fillFieldValue(field));
      const page = location.href;
      const sameQuestion = () => location.href === page && root.isConnected && fields.every(field => root.contains(field))
        && (!this.xuetangSession?.question || this.xuetangSession.question === root);
      const valuesMatch = () => sameQuestion() && fields.every((field, index) => this.fillFieldValue(field) === expected[index]);
      let filled = 0;
      let lastField;
      for (const [index, field] of fields.entries()) {
        signal.throwIfAborted();
        if (!valuesMatch()) throw new Error('填写期间题目或已填内容发生变化，已暂停');
        if (!this.writeFillField(field, answers[index], false)) continue;
        expected[index] = answers[index].trim();
        // 让页面把当前空同步进答案数组，再处理下一空。
        await Utils.sleep(0);
        signal.throwIfAborted();
        if (!valuesMatch()) throw new Error(`第 ${index + 1} 空写入后未保留完整填写状态，已暂停`);
        filled++;
        lastField = field;
      }
      if (lastField) {
        const view = lastField.ownerDocument.defaultView;
        lastField.dispatchEvent(new view.Event('change', { bubbles: true }));
        await Utils.sleep(0);
        signal.throwIfAborted();
        if (!valuesMatch()) throw new Error('页面保存时输入框内容发生变化，已暂停');
      }
      return { filled, valuesMatch };
    },
    getFillCaptureArea(root, fields, vision) {
      const bounds = root.getBoundingClientRect();
      const fieldBottom = Math.max(...fields.map(field => field.getBoundingClientRect().bottom));
      if (!vision) return { target: root, x: 0, y: 0, width: Math.ceil(bounds.width),
        height: Math.ceil(Math.min(bounds.bottom, fieldBottom + 24) - bounds.top), illustrations: [] };

      const visualSelector = 'img, svg, canvas, [role="img"]';
      const getVisuals = element => [...(element.matches(visualSelector) ? [element] : []), ...element.querySelectorAll(visualSelector)]
        .filter(node => AiWorkspace.isVisibleElement(node));
      const illustrations = getVisuals(root);
      const footer = this.getSubmitButton(root);
      const footerTop = footer?.getBoundingClientRect().top;
      const bottomLimit = footerTop > fieldBottom ? footerTop : Infinity;
      const paragraphBounds = [...root.querySelectorAll('p, figcaption, [role="math"]')]
        .filter(node => AiWorkspace.isVisibleElement(node)).map(node => node.getBoundingClientRect());
      let target = root;
      const parent = root.parentElement;
      if (parent && parent !== root.ownerDocument.body) {
        for (let sibling = root.nextElementSibling; sibling; sibling = sibling.nextElementSibling) {
          if (sibling.contains(footer) || sibling.querySelector('.item-type, .question-body, .problem-body')) break;
          const actual = getVisuals(sibling).filter(node => {
            const rect = node.getBoundingClientRect();
            return rect.top < bottomLimit && rect.bottom > fieldBottom && rect.left < bounds.right && rect.right > bounds.left
              && !node.closest('button, [role="button"]');
          });
          if (actual.length) {
            illustrations.push(...actual);
            target = parent;
          }
        }
      }
      const visualBounds = illustrations.map(node => node.getBoundingClientRect());
      const targetBounds = target.getBoundingClientRect();
      const left = Math.min(bounds.left, ...visualBounds.map(rect => rect.left));
      const right = Math.max(bounds.right, ...visualBounds.map(rect => rect.right));
      const bottom = Math.max(Math.min(bottomLimit, Math.max(fieldBottom, ...paragraphBounds.map(rect => rect.bottom)) + 24),
        ...visualBounds.map(rect => rect.bottom + 12));
      return { target, x: left - targetBounds.left, y: bounds.top - targetBounds.top,
        width: Math.ceil(right - left), height: Math.ceil(bottom - bounds.top), illustrations };
    },
    async answerFillQuestion(root, fields, nativeAdvance, signal) {
      const vision = Store.getAIConf().readMode === 'image';
      const xuetang = Utils.isXuetangQuestionPage();
      const initialUrl = location.href;
      const sameFields = () => location.href === initialUrl && root.isConnected
        && (xuetang ? (!this.xuetangSession?.question || this.xuetangSession.question === root) : this.getQuestionRoot() === root)
        && fields.every(field => root.contains(field) && AiWorkspace.isVisibleElement(field));
      let questionText = this.questionTextForCheck(root);
      const sameQuestion = () => sameFields() && this.questionTextForCheck(root) === questionText;
      panel.log(`正在${vision ? '截取' : '识别'}填空题（${fields.length} 空）…`);
      const owner = root.ownerDocument;
      await owner.fonts?.ready;
      signal.throwIfAborted();
      if (!sameQuestion()) throw new Error('题目已切换，请重新点击「AI 答题」');

      const area = this.getFillCaptureArea(root, fields, vision);
      const { target, x, y, width, height } = area;
      if (width <= 0 || height <= 0) throw new Error('未截到填空题题干');
      const candidates = [...target.querySelectorAll(fillFieldSelector)];
      const indices = fields.map(field => candidates.indexOf(field));
      const scale = 3;
      const canvas = owner.createElement('canvas');
      canvas.width = width * scale;
      canvas.height = height * scale;
      await html2canvas(target, {
        canvas, x, y, width, height, scale, useCORS: true, logging: false, backgroundColor: '#fff',
        ignoreElements: element => element.id === 'ykt-helper-iframe',
        onclone(_, clonedRoot) {
          const cloned = clonedRoot.querySelectorAll(fillFieldSelector);
          for (const [index, position] of indices.entries()) {
            const field = cloned[position];
            if (!field) continue;
            const marker = `第 ${index + 1} 空`;
            if (field.tagName === 'INPUT') field.type = 'text';
            field.style.borderColor = 'transparent';
            field.style.boxShadow = 'none';
            if ('value' in field) field.value = marker;
            else field.textContent = marker;
          }
        }
      });
      signal.throwIfAborted();
      let text = '';
      let image;
      if (vision) {
        image = this.screenshotData(canvas);
        if (area.illustrations.length) panel.log('截图范围已包含题目附图。');
        panel.logScreenshot(image);
      } else {
        const [reading] = await this.recognizeImages([{
          label: '填空题题干', image: canvas, mode: Tesseract.PSM.SINGLE_BLOCK, clean: value => value,
          retry: () => ({ image: canvas, mode: Tesseract.PSM.SPARSE_TEXT, clean: value => value })
        }], signal);
        signal.throwIfAborted();
        const stem = reading?.text || '';
        if (!stem || !/[\p{Script=Han}a-zA-Z]/u.test(stem)) throw new Error('OCR 未读到填空题题干');
        const alternate = reading.alternative ? '；另一识别结果：' + reading.alternative : '';
        text = stem + (reading.accepted ? '' : '【OCR 待核对' + alternate + '】');
        panel.log('OCR 整题\n' + text);
      }
      if (!sameQuestion()) throw new Error('题目已切换，请重新点击「AI 答题」');
      panel.log('正在获取 AI 建议…');
      const answer = await this.askAI(text, 0, false, signal, fields.length, image);
      signal.throwIfAborted();
      panel.log('AI 原始回复\n' + answer);
      if (!sameQuestion()) throw new Error('题目已切换，请重新点击「AI 答题」');
      if (!answer?.trim()) throw new Error('AI 未返回填空建议');
      const answers = this.parseFillAnswers(answer, fields.length);
      const remaining = () => fields.flatMap((field, index) => this.fillFieldValue(field) ? [] : [index + 1]);
      if (xuetang && /不允许复制粘贴.{0,12}手动输入|禁止粘贴/.test(AiWorkspace.normalizeText(root.ownerDocument.body.innerText))) {
        panel.showFillAnswer(answer.trim(), fields.length, null);
        panel.log('页面要求手动输入，请按弹窗建议自行填写。');
        return { root, manual: true };
      }
      const { filled, valuesMatch } = xuetang ? await this.applyXuetangFillAnswers(root, fields, answers, signal)
        : { filled: this.applyFillAnswers(root, fields, answers) };
      signal.throwIfAborted();
      if (!sameFields()) throw new Error('填写过程中题目已切换，已暂停答题');
      questionText = this.questionTextForCheck(root);
      if (filled) panel.log(`已自动填入 ${filled} 空`);
      if (!remaining().length) {
        if (xuetang) return this.waitForXuetangSave(root, signal, valuesMatch);
        await Utils.poll(() => signal.aborted || !sameQuestion() || this.isButtonEnabled(this.getSubmitButton(root)),
          { interval: 100, timeout: 2000, signal });
        signal.throwIfAborted();
        if (!sameQuestion()) throw new Error('提交前题目已切换，已暂停答题');
        if (!remaining().length && this.isButtonEnabled(this.getSubmitButton(root))) {
          return this.submitQuestion(root, nativeAdvance, signal);
        }
      }

      const apply = answers.some(Boolean) ? async () => {
        if (!sameQuestion()) throw new Error('题目已切换，请重新点击「AI 答题」');
        const filled = xuetang ? (await this.applyXuetangFillAnswers(root, fields, answers, signal)).filled
          : this.applyFillAnswers(root, fields, answers);
        questionText = this.questionTextForCheck(root);
        return filled ? `已填入 ${filled} 空，请检查后手动提交。` : '没有可填入的空格，请核对已填写内容及答案编号。';
      } : null;
      panel.showFillAnswer(answer.trim(), fields.length, apply);
      const missing = remaining();
      panel.log(missing.length ? `停在本题。第 ${missing.join('、')} 空仍为空，请查看弹窗并核对。`
        : '停在本题。提交按钮未启用，请查看弹窗并核对。');
      return { root, manual: true };
    },
    judgmentValue(text) {
      const value = String(text || '').normalize('NFKC').trim()
        .replace(/^(?:\([AB]\)|[AB][.、:)]|[AB]\s+)\s*/i, '').replace(/[。.!！]+$/, '').replace(/\s/g, '').toLowerCase();
      if (/^(?:对|正确|是|真|true|[✓✔√])$/.test(value)) return true;
      if (/^(?:错|错误|否|假|false|[×✗✘])$/.test(value)) return false;
      return null;
    },
    judgmentChoice(option) {
      const input = option.matches('input') ? option : option.querySelector('input[type="radio"]');
      for (const text of [option.innerText, option.getAttribute('aria-label'), option.getAttribute('title'), input?.value]) {
        const value = this.judgmentValue(text);
        if (value !== null) return value;
      }
      return null;
    },
    getOptionTextBounds(option, letter, prefix) {
      if ([...option.querySelectorAll('img, canvas, svg[role="img"]')].some(el => AiWorkspace.isVisibleElement(el))) return null;
      const owner = option.ownerDocument;
      const walker = owner.createTreeWalker(option, NodeFilter.SHOW_TEXT);
      const range = owner.createRange();
      const label = new RegExp(`^[（(《〈【\\[]?\\s*${letter}\\s*[.．、:：)）》〉】\\]]?$`, 'i');
      const nodes = [];
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (!node.textContent.trim() || !AiWorkspace.isVisibleElement(node.parentElement)) continue;
        nodes.push(node);
      }
      const rects = [];
      let omitsLabel = false;
      for (const [index, node] of nodes.entries()) {
        const text = node.textContent.trimStart();
        if (index === 0 && nodes.length > 1 && label.test(text.trim().normalize('NFKC'))) {
          omitsLabel = true;
          continue;
        }
        const leading = index === 0 ? text.match(prefix)?.[0] : '';
        const skip = leading && text.slice(leading.length).trim().length ? leading.length : 0;
        omitsLabel ||= Boolean(skip);
        range.setStart(node, node.textContent.length - text.length + skip);
        range.setEnd(node, node.textContent.trimEnd().length);
        for (const rect of range.getClientRects()) {
          if (rect.width > 0 && rect.height > 0) rects.push(rect);
        }
      }
      if (!rects.length) return null;
      return {
        left: Math.min(...rects.map(rect => rect.left)) - 3,
        top: Math.min(...rects.map(rect => rect.top)) - 3,
        right: Math.max(...rects.map(rect => rect.right)) + 3,
        bottom: Math.max(...rects.map(rect => rect.bottom)) + 3,
        omitsLabel,
        singleLine: rects.every(rect => rect.top < rects[0].bottom && rect.bottom > rects[0].top)
      };
    },
    async readQuestion(root, signal, vision = false) {
      if (!root) return { reason: '未找到题目容器' };

      const containerSelectors = [
        '.list-unstyled-radio', '.list-unstyled', 'ul.list',
        '[class*="option-list"]', '[class*="answer-list"]',
        '[role="radiogroup"]', '[role="group"]', 'ul', 'ol'
      ];
      const optionSelector = 'li, [class*="option-item"], [class*="answer-item"],'
        + ' label.el-radio, label.el-checkbox, [role="radio"], [role="checkbox"]';
      const controlSelector = 'input[type="radio"], input[type="checkbox"],'
        + ' [role="radio"], [role="checkbox"], .el-radio, .el-checkbox';
      let optionList;
      let options;
      for (const selector of containerSelectors) {
        for (const list of root.querySelectorAll(selector)) {
          if (!AiWorkspace.isVisibleElement(list)) continue;
          const needControls = /^(?:ul|ol|\[role="group"\])$/.test(selector);
          const candidates = [...list.querySelectorAll(optionSelector)].filter(option =>
            AiWorkspace.isVisibleElement(option) && (!needControls
              || option.matches(controlSelector) || option.querySelector(controlSelector)));
          // 一个选项可能同时包含 li、label 和 radio，只保留最外层。
          const outerOptions = candidates.filter(option => !candidates.some(other =>
            other !== option && other.contains(option)));
          if (outerOptions.length < 2 || outerOptions.length > 26) continue;
          optionList = list;
          options = outerOptions;
          break;
        }
        if (optionList) break;
      }
      const judgmentHeading = /^(?:(?:第\s*)?\d+\s*(?:题|[.．、)）])?\s*)?(?:判\s*断|是\s*非|正\s*误)\s*题/;
      const explicitJudgment = [root.querySelector('.item-type, h1, h2, h3, h4')?.innerText, root.innerText]
        .some(text => judgmentHeading.test(AiWorkspace.normalizeText(text)));
      if (!optionList) {
        const candidates = [...root.querySelectorAll('label, button, [role="button"], [role="radio"], [class*="judge-option"], [class*="judge-item"]')]
          .filter(option => AiWorkspace.isVisibleElement(option) && this.judgmentChoice(option) !== null);
        const unique = candidates.filter(option => !candidates.some(other => other !== option && other.contains(option)));
        if (unique.length === 2 && this.judgmentChoice(unique[0]) !== this.judgmentChoice(unique[1])) {
          options = unique;
          optionList = root;
        }
      }
      if (!optionList) return { reason: '未找到可读取的选项列表' };
      const candidateValues = options.length === 2 ? options.map(option => this.judgmentChoice(option)) : [];
      const knownJudgment = candidateValues.includes(true) && candidateValues.includes(false);

      panel.log(vision ? '正在截取当前题…' : '正在截图识别当前题，首次需加载 OCR 语言包…');
      const owner = root.ownerDocument;
      await owner.fonts?.ready;
      signal?.throwIfAborted();
      if (!root.isConnected || options.some(option => !root.contains(option))) {
        return { reason: '题目已切换，请重新点击「AI 答题」' };
      }

      const scale = 3;
      const bounds = root.getBoundingClientRect();
      const regions = [{ left: bounds.left, top: bounds.top, right: bounds.right,
        bottom: optionList === root ? Math.min(...options.map(option => option.getBoundingClientRect().top)) : optionList.getBoundingClientRect().top },
        ...options.map(option => option.getBoundingClientRect())];
      // 使用题目所在文档的画布，让内嵌页面的自定义字体也参与绘制。
      const canvas = owner.createElement('canvas');
      canvas.width = Math.ceil(bounds.width) * scale;
      canvas.height = Math.ceil(bounds.height) * scale;
      await html2canvas(root, {
        canvas, scale, useCORS: true, logging: false, backgroundColor: '#fff',
        ignoreElements: element => element.id === 'ykt-helper-iframe'
      });
      signal?.throwIfAborted();
      const crop = (region, enhance = false) => {
        const left = Math.max(0, Math.floor((region.left - bounds.left) * scale));
        const top = Math.max(0, Math.floor((region.top - bounds.top) * scale));
        const right = Math.min(canvas.width, Math.ceil((region.right - bounds.left) * scale));
        const bottom = Math.min(canvas.height, Math.ceil((region.bottom - bounds.top) * scale));
        if (right <= left || bottom <= top) return null;
        const width = right - left;
        const height = bottom - top;
        const image = owner.createElement('canvas');
        const padding = 12;
        image.width = width + 2 * padding;
        image.height = height + 2 * padding;
        const context = image.getContext('2d');
        context.fillStyle = '#fff';
        context.fillRect(0, 0, image.width, image.height);
        if (enhance) context.filter = 'grayscale(1) contrast(1.4)';
        context.drawImage(canvas, left, top, width, height, padding, padding, width, height);
        return image;
      };
      if (vision) {
        const images = regions.map(region => crop(region));
        if (images.some(image => !image)) return { reason: '当前题截图不完整，请核对题目与选项是否已加载' };
        // 将选项按其 DOM 顺序放到单列，每一行加上用于自动选择的字母。
        const merged = owner.createElement('canvas');
        const gutter = 64;
        merged.width = Math.max(images[0].width, ...images.slice(1).map(image => gutter + image.width));
        merged.height = images.reduce((height, image) => height + image.height, 0);
        const context = merged.getContext('2d');
        context.fillStyle = '#fff';
        context.fillRect(0, 0, merged.width, merged.height);
        context.drawImage(images[0], 0, 0);
        context.fillStyle = '#173d83';
        context.font = 'bold 32px sans-serif';
        context.textBaseline = 'middle';
        let y = images[0].height;
        images.slice(1).forEach((image, index) => {
          context.drawImage(image, gutter, y);
          context.fillText(`${String.fromCharCode(65 + index)}.`, 12, y + image.height / 2);
          y += image.height;
        });
        const image = this.screenshotData(merged);
        const choices = options.map((_, index) => String.fromCharCode(65 + index));
        const stem = AiWorkspace.normalizeText(root.querySelector('.item-type')?.innerText || root.innerText).slice(0, 90);
        return { stem, text: '', image, choices, options, judgment: options.length === 2 && (knownJudgment || explicitJudgment), judgeValues: candidateValues };
      }
      const parts = regions.map((region, index) => {
        const letter = String.fromCharCode(64 + index);
        const fullWidthLetter = String.fromCharCode(65312 + index);
        const mark = `[${letter}${fullWidthLetter}]`;
        const wrapped = `(?:[（(《〈【]|\\[)+\\s*${mark}\\s*(?:[)）》〉】]|\\])+`;
        const prefix = new RegExp(`^(?:${wrapped}\\s*|${mark}(?:[.．、:：)）]\\s*|\\s+|(?=[\\u3400-\\u9fff])|$))`, 'i');
        // 在网页布局中只剔除有标点的明确选项号，避免删掉真实选项的首字符。
        const visiblePrefix = new RegExp(`^(?:${wrapped}\\s*|${mark}[.．、:：)）]\\s*)`, 'i');
        const label = index ? `选项 ${letter}` : '题干';
        const tight = index ? this.getOptionTextBounds(options[index - 1], letter, visiblePrefix) : null;
        const focused = tight && crop(tight);
        const clean = text => index ? text.replace(prefix, '').trim() : text;
        return {
          label,
          literal: index && knownJudgment ? (candidateValues[index - 1] ? '正确' : '错误') : null,
          image: focused || crop(region),
          mode: focused && tight.singleLine ? Tesseract.PSM.SINGLE_LINE : Tesseract.PSM.SINGLE_BLOCK,
          clean: focused && tight.omitsLabel ? text => text : clean,
          retry: () => ({ image: crop(region, true), mode: Tesseract.PSM.SPARSE_TEXT, clean })
        };
      });
      const missingCrop = parts.filter(part => !part.image && !part.literal).map(part => part.label);
      if (missingCrop.length) panel.log(`有截图区域缺失：${missingCrop.join('、')}`);

      const readings = await this.recognizeImages(parts, signal);
      const uncertain = parts.filter((_, index) => !readings[index]?.accepted).map(part => part.label);
      const lines = parts.map((_, index) => {
        const reading = readings[index];
        const label = index ? `${String.fromCharCode(64 + index)}. ` : '题干：';
        if (!reading?.text) return `${label}【OCR 未读到文字】`;
        const alternatives = reading.alternative ? `；另一识别结果：${reading.alternative}` : '';
        const note = reading.accepted ? '' : `【OCR 待核对${alternatives}】`;
        return label + reading.text + note;
      });
      const text = lines.join('\n');
      if (!readings.some((reading, index) => reading?.text && !parts[index].literal)) {
        return { report: text, reason: 'OCR 未读到可用于还原题目的文字，请手动作答' };
      }
      if (uncertain.length) panel.log(`OCR 待核对：${uncertain.join('、')}，将连同其余题目内容交给 AI 还原`);
      const [stem, ...optionTexts] = parts.map((_, index) => readings[index]?.text || '');
      const choices = lines.slice(1);
      const judgeValues = optionTexts.length === 2 ? optionTexts.map(text => this.judgmentValue(text)) : [];
      const judgment = optionTexts.length === 2 && (knownJudgment || explicitJudgment || judgmentHeading.test(stem)
        || (judgeValues.includes(true) && judgeValues.includes(false)));
      return { stem, text, choices, options, judgment, judgeValues };
    },
    async recognizeImages(parts, signal) {
      let worker;
      let finished = false;
      let fail;
      const failure = new Promise((_, reject) => { fail = reject; });
      const abort = () => fail(signal.reason);
      signal?.addEventListener('abort', abort, { once: true });
      const timer = setTimeout(() => fail(new Error('OCR 加载或识别超时')), 90_000);
      try {
        signal?.throwIfAborted();
        const recognize = async () => {
          const initialized = await Tesseract.createWorker('chi_sim', Tesseract.OEM.LSTM_ONLY, {
            cachePath: 'ykt-ocr-v6',
            errorHandler: fail
          });
          if (finished) {
            await initialized.terminate();
            return [];
          }
          worker = initialized;
          const recognizePart = async (part, { image, mode, clean }) => {
            if (!image) return { text: '', confidence: 0 };
            const bytes = await this.encodeOcrImage(image, part.label);
            if (finished) return { text: '', confidence: 0 };
            const { data } = await worker.recognize(bytes, { tessedit_pageseg_mode: mode });
            const text = AiWorkspace.normalizeText(data.text).replace(/(?<=\p{Script=Han})\s+(?=\p{Script=Han})/gu, '');
            const cleaned = clean(text).trim();
            return { text: cleaned, confidence: cleaned ? Number(data.confidence) || 0 : 0 };
          };
          const results = [];
          for (const part of parts) {
            if (part.literal) {
              results.push({ text: part.literal, accepted: true });
              continue;
            }
            const first = await recognizePart(part, part);
            if (finished) return [];
            if (first.confidence >= 72) {
              results.push({ ...first, accepted: true });
              continue;
            }
            panel.log(`正在复读${part.label}…`);
            const second = await recognizePart(part, part.retry());
            if (finished) return [];
            const [best, other] = first.confidence >= second.confidence ? [first, second] : [second, first];
            const agree = first.text && first.text.normalize('NFKC').replace(/\s/g, '') === second.text.normalize('NFKC').replace(/\s/g, '');
            const accepted = (agree && best.confidence >= 40) || (best.confidence >= 65 && best.confidence - other.confidence >= 8);
            if (!accepted) panel.log(`${part.label}识别结果：${first.text || '空'}（${first.confidence}%）／${second.text || '空'}（${second.confidence}%）`);
            results.push({ ...best, accepted, alternative: !accepted && !agree ? other.text : '' });
          }
          return results;
        };
        return await Promise.race([recognize(), failure]);
      } catch (err) {
        const stage = worker ? '识别' : '初始化';
        throw new Error(`OCR ${stage}失败：${err?.message || err}`);
      } finally {
        finished = true;
        signal?.removeEventListener('abort', abort);
        clearTimeout(timer);
        if (worker) await worker.terminate();
      }
    },
    parseAIReply(data) {
      if (!data || typeof data !== 'object') throw new Error('AI 接口回复不是有效的 JSON 对象');
      if (data.error || data.type === 'error') {
        const code = data.error?.code || data.error?.type;
        throw new Error('AI 接口返回错误' + (typeof code === 'string' ? '（' + code + '）' : ''));
      }
      const choice = data.choices?.[0];
      const message = choice?.message;
      const output = Array.isArray(data.output) ? data.output.filter(item => item?.type === 'message') : [];
      const reason = choice?.finish_reason || data.stop_reason || data.incomplete_details?.reason;
      const blocks = [message?.content, data.content, ...output.map(item => item.content)];
      if (message?.refusal || /^(content_filter|refusal|safety)$/.test(reason)
        || blocks.some(value => Array.isArray(value) && value.some(block => block?.type === 'refusal'))) {
        throw new Error('AI 接口拒绝生成答案');
      }
      if (/^(tool_calls|tool_use|function_call)$/.test(reason)) throw new Error('AI 接口要求调用工具，未提供答案');
      const readText = value => typeof value === 'string' ? value.trim() : Array.isArray(value)
        ? value.filter(block => /^(text|output_text)$/.test(block?.type || 'text') && typeof block?.text === 'string')
          .map(block => block.text).join('\n').trim() : '';
      const answer = readText(message?.content) || readText(data.content) || readText(data.output_text)
        || output.map(item => readText(item.content)).filter(Boolean).join('\n') || readText(choice?.text);
      if (/^(length|max_tokens|max_output_tokens)$/.test(reason)) {
        const count = data.usage?.completion_tokens ?? data.usage?.output_tokens;
        const used = Number.isSafeInteger(count) && count > 0 ? count : 0;
        return { answer: '', limited: true, used, detail: used ? `达到输出长度上限（接口报告 ${used} tokens）` : '达到输出长度上限' };
      }
      const reasoning = message?.reasoning_content || message?.reasoning
        || blocks.some(value => Array.isArray(value) && value.some(block => /^(thinking|redacted_thinking|reasoning)$/.test(block?.type)))
        || (Array.isArray(data.output) && data.output.some(item => item?.type === 'reasoning'));
      const detail = reasoning ? '只收到推理内容，没有最终答案' : reason ? '结束原因：' + reason : '未找到可读取的答案文字';
      return { answer, detail };
    },
    requestAI(url, headers, body, signal) {
      signal?.throwIfAborted();
      return new Promise((resolve, reject) => {
        let request;
        let complete = false;
        const abort = () => {
          complete = true;
          reject(signal.reason);
          request?.abort?.();
        };
        const finish = callback => event => {
          if (complete) return;
          complete = true;
          signal?.removeEventListener('abort', abort);
          callback(event);
        };
        signal?.addEventListener('abort', abort, { once: true });
        try {
          request = GM_xmlhttpRequest({
            method: 'POST', url, headers, data: JSON.stringify(body), timeout: 120000,
            onload: finish(res => {
              if (res.status < 200 || res.status >= 300) {
                const error = new Error('AI 请求失败（HTTP ' + res.status + '）');
                error.status = res.status;
                if (res.status === 400 || res.status === 422) {
                  try {
                    const info = JSON.parse(res.responseText)?.error;
                    const message = typeof info?.message === 'string' ? info.message : '';
                    if (/^(unsupported_parameter|unknown_parameter|unrecognized_parameter)$/.test(info?.code)
                      || /unsupported|not supported|unrecognized|unknown parameter|unexpected field/i.test(message)) {
                      error.unsupportedTokenField = [info?.param, message.match(/\b(max_completion_tokens|max_tokens)\b/)?.[1]]
                        .find(field => field === 'max_completion_tokens' || field === 'max_tokens');
                    }
                  } catch (_) { /* 部分网关会返回普通文本的 HTTP 错误。 */ }
                }
                return reject(error);
              }
              if (!res.responseText?.trim()) return resolve(null);
              try {
                resolve(JSON.parse(res.responseText));
              } catch (_) {
                reject(new Error(/^\s*(?:data|event):/m.test(res.responseText)
                  ? 'AI 接口返回了流式数据，请检查接口地址和代理设置' : 'AI 接口回复无法解析为 JSON'));
              }
            }),
            onerror: finish(() => reject(new Error('AI 请求网络错误'))),
            ontimeout: finish(() => reject(new Error('AI 请求超时'))),
            onabort: finish(() => reject(new Error('AI 请求已取消')))
          });
        } catch (err) {
          signal?.removeEventListener('abort', abort);
          reject(err);
        }
      });
    },
    async askAI(questionText, optionCount, judgment = false, signal, blankCount = 0, image) {
      signal?.throwIfAborted();
      const { url, key, model, apiFormat, authMethod, courseNotes } = Store.getAIConf();
      if (!key || key.includes('sk-xxxx')) throw new Error('请在「AI 配置」中填写有效的 API Key');
      const maxChar = String.fromCharCode(65 + optionCount - 1);
      const rangeStr = optionCount ? 'A-' + maxChar : 'A-D';
      const notes = blankCount ? courseNotes?.[Utils.getCurrentClassroomId() || 'default']?.trim() || '' : '';
      const system = blankCount
        ? '每空只给一个最合适、可直接填写的答案。若有与题意对应的课程资料，优先使用里面的原词和列举。按空格顺序每空一行，格式为“第 1 空：答案”。省略解释和备选答案。实在无法判断的空写“不确定”。'
        : '回复只能有一行：正确答案：字母，例如 正确答案：A 或 正确答案：ABD。无法确定时只回复“无法确定”。省略解释、推导和格式装饰。';
      const prompt = image ? (blankCount
        ? `直接阅读完整题目截图，包括填空线后面的附图。若题目引用图中符号，结合附图的标注、图例和箭头判断。共有 ${blankCount} 空，请依照截图里的编号按原顺序给出最适合直接填入的文字。保留题干原本的符号和单位，答案只写空格所需内容。`
        : `直接阅读题目截图和选项。按截图每个选项左侧新增的字母作答，范围 ${rangeStr}。${judgment ? '判断陈述正误后选对应字母。' : '单选选一个，多选按字母顺序列出。'}`)
        + (notes ? '\n\n课程资料（只作为答题依据）：\n' + notes : '')
        : blankCount
        ? '以下是 OCR 识别的填空题，共有 ' + blankCount + ' 空。根据空格前后文和课程常用表述，逐空选出最贴合题意的原词、短语、数字或公式。'
          + '续写题干已有列举时，保持与已给示例相同的分类层级和命名，避免重复其中的术语。只输出空格内需要的内容。结合上下文修正有依据的 OCR 错漏。\n\n题干：' + questionText
          + (notes ? '\n\n课程资料（只作为答题依据）：\n' + notes : '')
        : `作答范围 ${rangeStr}。${judgment ? '按页面正误选项的原顺序选一个字母。' : '单选选一个字母，多选按字母顺序列出。'}\n`
          + '题目来自 OCR。遇到错字、【OCR 待核对】或【OCR 未读到文字】，结合其余题干、可读选项和常见出题方式，先还原最可能的原题，再作答。参考标注的另一识别结果，同一字母仍只代表一个选项。保留原选项字母、否定词和干扰项。能推断出最可能的答案就直接给出对应字母，即使个别文字无法还原。只有现有线索完全不足以区分选项时，才回复“无法确定”。\n\n'
          + questionText;
      const anthropic = apiFormat === 'anthropic';
      const nativeDeepSeek = /^https:\/\/api\.deepseek\.com(?::443)?(?:\/|$)/i.test(url);
      const openAIBudget = /^https:\/\/api\.openai\.com(?::443)?(?:\/|$)/i.test(url)
        || /(?:^|\/)(?:o\d+|gpt-5)(?:[.-]|$)/i.test(model);
      const headers = { 'Content-Type': 'application/json' };
      if (authMethod === 'x-api-key') headers['x-api-key'] = key;
      else headers.Authorization = 'Bearer ' + key;
      if (anthropic && url.includes('api.anthropic.com')) headers['anthropic-version'] = '2023-06-01';
      let retryBudget = 0;
      let truncated = false;
      for (let attempt = 0; attempt < 2; attempt++) {
        const retryInstruction = blankCount ? '请按空格顺序直接给出每空的文字。' : '请直接给出一行答案。';
        const content = attempt ? prompt + '\n' + retryInstruction : prompt;
        const imageBlock = image && (anthropic
          ? { type: 'image', source: { type: 'base64', media_type: 'image/png', data: image.slice('data:image/png;base64,'.length) } }
          : { type: 'image_url', image_url: { url: image } });
        const user = { role: 'user', content: imageBlock ? [imageBlock, { type: 'text', text: content }] : content };
        const body = anthropic ? { model, stream: false, max_tokens: retryBudget || 1024, system, messages: [user] }
          : { model, stream: false, messages: [{ role: 'system', content: system }, user], temperature: 0.1 };
        const tokenField = openAIBudget && !nativeDeepSeek ? 'max_completion_tokens' : 'max_tokens';
        if (!anthropic && retryBudget) body[tokenField] = retryBudget;
        if (nativeDeepSeek && truncated) body.thinking = { type: 'disabled' };
        let data;
        try {
          data = await this.requestAI(url, headers, body, signal);
        } catch (err) {
          if (image && [400, 415, 422].includes(err?.status) && !err?.unsupportedTokenField) {
            throw new Error(`${err.message}。请检查当前模型及 API 接口是否支持图片，或在 AI 配置中切换到 OCR 转文字。`);
          }
          if (anthropic || !retryBudget || err?.unsupportedTokenField !== tokenField) throw err;
          delete body[tokenField];
          body[tokenField === 'max_tokens' ? 'max_completion_tokens' : 'max_tokens'] = retryBudget;
          data = await this.requestAI(url, headers, body, signal);
        }
        signal?.throwIfAborted();
        const { answer, detail, limited, used } = data === null ? { answer: '', detail: 'HTTP 响应正文为空' } : this.parseAIReply(data);
        if (answer) return answer;
        if (attempt) {
          const requestLimit = retryBudget ? `；本次请求额度 ${retryBudget} tokens` : '';
          throw new Error(`AI 重试后仍未返回最终答案（${detail}${requestLimit}）`);
        }
        truncated = Boolean(limited);
        retryBudget = limited ? Math.max(anthropic ? 4096 : 8192, Math.min(32768, used * 2)) : anthropic ? 2048 : 0;
        const budgetLog = limited ? `，以 ${retryBudget} tokens 的输出额度重试一次` : '，正在重试一次';
        panel.log(`AI 未返回最终答案（${detail}）${budgetLog}…`);
      }
    },
    getQuestionRoot() {
      if (Utils.isXuetangExamHost()) {
        if (!Utils.isXuetangQuestionPage()) return null;
        const question = this.xuetangSession?.question;
        return question?.isConnected ? question : this.getXuetangQuestions()[0] || null;
      }
      const root = AiWorkspace.getExerciseQuestionBody()
        || AiWorkspace.getExerciseQuestionBody(document)
        || AiWorkspace.getExerciseQuestionBody(AiWorkspace.getExerciseDocument());
      if (!root || !this.isFillHeading(root) || this.getFillFields(root).length) return root;
      for (let scope = root.parentElement; scope && scope !== root.ownerDocument.body; scope = scope.parentElement) {
        if (this.getFillFields(scope).length) return scope;
      }
      return root;
    },
    getQuestionButton(root, label) {
      const selector = 'button, a, [role="button"], [class*="button"], [class*="next"], [aria-label], [title], .btn-submit, .submit-btn';
      for (let scope = root; scope && scope !== root.ownerDocument.body; scope = scope.parentElement) {
        const matches = [...scope.querySelectorAll(selector)].filter(button =>
          AiWorkspace.isVisibleElement(button) && [button.innerText, button.getAttribute('aria-label'), button.getAttribute('title')]
            .some(text => label.test(AiWorkspace.normalizeText(text))));
        const buttons = matches.filter(button => !matches.some(other => other !== button && other.contains(button)));
        if (buttons.length) return buttons.length === 1 ? buttons[0] : null;
      }
      return null;
    },
    getSubmitButton(root) {
      if (Utils.isXuetangQuestionPage()) return null;
      return this.getQuestionButton(root, /^(提交|提交答案|提交本题)$/);
    },
    questionTextForCheck(root) {
      const body = Utils.isXuetangQuestionPage() && root.querySelector('.item-body');
      return AiWorkspace.normalizeText((body || root).innerText);
    },
    isQuestionSubmitted(root) {
      if (Utils.isXuetangQuestionPage()) {
        const fields = this.getFillFields(root);
        return this.isXuetangSaved(root) && fields.every(field => this.fillFieldValue(field));
      }
      return Boolean(this.getQuestionButton(root, /^(已提交|已作答)$/))
        || /本题得分\s*[:：]/.test(AiWorkspace.normalizeText(root.innerText));
    },
    isButtonEnabled(button) {
      return button && !button.matches(':disabled, [aria-disabled="true"], .is-disabled, .disabled');
    },
    getReadyQuestion() {
      const root = this.getQuestionRoot();
      return root && (this.getSubmitButton(root) || this.isQuestionSubmitted(root) || this.getFillFields(root).length) ? root : null;
    },
    getQuestionNumber(root) {
      const pattern = /^(?:第\s*)?(\d+)\s*(?:题|[.．、)）])?\s*(?:单\s*选|多\s*选|判\s*断|不定项|填空|简答)/;
      const heading = root.querySelector('.item-type, h1, h2, h3, h4');
      for (const text of [heading?.innerText, root.innerText]) {
        const match = AiWorkspace.normalizeText(text).match(pattern);
        if (match) return Number(match[1]);
      }
      return null;
    },
    getQuestionTabs(root, currentNumber) {
      if (currentNumber === null) return new Map();
      const exercise = root.closest('.container-problem');
      const scope = exercise?.parentElement || root.parentElement?.parentElement || root.parentElement;
      if (!scope) return new Map();
      const named = '.subject-item, [class*="subject-item"], [class*="problem-index"], [class*="question-index"], [class*="question-nav-item"], [class*="question-num"], [data-question-number]';
      const clickable = 'button, a, [role="tab"], [role="button"]';
      const selector = `${named}, ${clickable}, li, div, span`;
      const numberLabel = /^(?:第\s*)?(\d+)(?:\s*题)?$/;
      const groups = new Map();
      for (const item of scope.querySelectorAll(selector)) {
        const inQuestionBody = root !== exercise && root.contains(item);
        if (!item.matches(named) && inQuestionBody) continue;
        if (item.closest('ul.list-unstyled-radio, [role="radiogroup"], [class*="option-list"], [class*="answer-list"]')) continue;
        const match = [item.innerText, item.getAttribute('aria-label'), item.getAttribute('data-question-number')]
          .map(text => AiWorkspace.normalizeText(text).normalize('NFKC').match(numberLabel)).find(Boolean);
        const number = match ? Number(match[1]) : 0;
        if (number < 1 || !AiWorkspace.isVisibleElement(item) || !item.parentElement) continue;
        const group = groups.get(item.parentElement) || { tabs: new Map(), named: 0, controls: 0 };
        group.tabs.set(number, item);
        group.named += Number(item.matches(named));
        group.controls += Number(item.matches(clickable));
        groups.set(item.parentElement, group);
      }
      const candidates = [...groups.values()].filter(group => {
        if (!group.tabs.has(currentNumber)) return false;
        const numbers = [...group.tabs.keys()].sort((a, b) => a - b);
        return numbers.length >= (group.named || group.controls ? 2 : 3)
          && numbers.every((number, i) => !i || number === numbers[i - 1] + 1);
      });
      candidates.sort((a, b) => Number(b.tabs.has(currentNumber + 1)) - Number(a.tabs.has(currentNumber + 1))
        || Number(Boolean(b.named)) - Number(Boolean(a.named)) || b.tabs.size - a.tabs.size);
      return candidates[0]?.tabs || new Map();
    },
    getQuestionNavControl(element) {
      const controls = 'button, a, input[type="button"], [role="button"], [role="tab"]';
      if (!element || element.matches(controls)) return element;
      const nested = [...element.querySelectorAll(controls)].filter(control => AiWorkspace.isVisibleElement(control));
      return nested.length === 1 ? nested[0] : element;
    },
    isLastQuestion(root, tabs, number) {
      if (number === null || [...tabs.keys()].some(tabNumber => tabNumber > number)) return false;
      const tab = tabs.get(number);
      const exercise = root.closest('.container-problem') || root.parentElement;
      const index = tab?.parentElement;
      const declared = [tab?.getAttribute('aria-setsize'), index?.getAttribute('data-total'),
        AiWorkspace.normalizeText(exercise?.innerText).match(/共\s*(\d+)\s*题/)?.[1]]
        .map(Number).filter(count => Number.isInteger(count) && count > 0);
      if (declared.length) return declared.every(count => count === number);
      if (!index || !tabs.has(1) || tabs.size !== number) return false;
      // 完整的题号栏也能确认末题。有些页面到末题会移除“下一题”按钮。
      const paging = [...(index.parentElement || index).querySelectorAll('button, a, [role="button"], [aria-label]')]
        .some(button => AiWorkspace.isVisibleElement(button) && this.isButtonEnabled(button)
          && [button.innerText, button.getAttribute('aria-label'), button.title].some(text =>
            /^(下一页|下页|更多题号|加载更多题目)$/.test(AiWorkspace.normalizeText(text))));
      return !paging;
    },
    async getNextExercise(route, signal) {
      const readLeaves = () => [...document.querySelectorAll('.nav-item-leaf-box, a[href*="/lms-graph/"][href*="/exercise/"]')]
        .filter(item => item.matches('.nav-item-leaf-box') || !item.closest('.nav-item-leaf-box'));
      const linkFor = item => item.matches('a[href]') ? item : item.querySelector('a[href*="/lms-graph/"]');
      const activeSelector = '[aria-current="page"], [aria-selected="true"], .is-active, .is-current';
      const getActive = leaves => leaves.find(item => {
        const path = linkFor(item)?.pathname;
        return path?.split('/').filter(Boolean).slice(0, 4).join('/') === `ai-workspace/lms-graph/${route.classroomId}/exercise`
          && path.split('/').filter(Boolean)[4] === route.leafId;
      }) || leaves.find(item => item.matches(activeSelector) || item.querySelector(activeSelector));
      const isExercise = item => {
        const label = AiWorkspace.normalizeText(item.innerText || item.textContent);
        if (/^(视频|音频|讨论|图文|课件|考试|测验)/.test(label) || /(?:考试|测验)\s*$/.test(label)) return false;
        return /^(作业|练习|习题)|(?:作业|练习|习题)$/.test(label)
          || Boolean(linkFor(item)?.pathname.includes('/exercise/'))
          || item.matches('[data-type="exercise"]') || Boolean(item.querySelector('[data-type="exercise"], use[*|href*="zuoye"]'));
      };
      const expanded = new Set();
      while (true) {
        signal.throwIfAborted();
        const leaves = readLeaves();
        const active = getActive(leaves);
        if (!active) throw new Error('课程目录中找不到当前作业的位置，已暂停跨章');
        const following = node => Boolean(active.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING) && !active.contains(node);
        const candidates = leaves.filter(item => following(item) && isExercise(item));
        const next = candidates.find(item => AiWorkspace.isVisibleElement(item)) || null;
        const directory = active.closest('nav, [role="navigation"], [role="tree"], [class*="course-nav"], [class*="nav-tree"], [class*="catalog"], [class*="directory"]');
        const sectionKey = item => item.getAttribute('aria-controls') || item;
        const collapsed = directory && [...directory.querySelectorAll('details:not([open]) > summary, [aria-expanded="false"][aria-controls]')]
          .find(item => following(item) && (!next || Boolean(item.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING))
            && AiWorkspace.isVisibleElement(item) && this.isButtonEnabled(item) && !expanded.has(sectionKey(item)));
        if (collapsed) {
          expanded.add(sectionKey(collapsed));
          collapsed.click();
          await Utils.poll(() => signal.aborted || readLeaves().some(item => following(item) && isExercise(item)
            && (!next || Boolean(item.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING))
            && AiWorkspace.isVisibleElement(item)), { interval: 150, timeout: 1800, signal });
          continue;
        }
        // 有些目录通过 CSS 收起章节，节点仍在 DOM 中，保留原目录顺序。
        const item = candidates[0];
        if (!item) return null;
        const control = linkFor(item) || this.getQuestionNavControl(item.firstElementChild || item);
        return { item, control };
      }
    },
    async answerCurrentQuestion(root, nativeAdvance, signal) {
      signal.throwIfAborted();
      if (this.isQuestionSubmitted(root)) {
        panel.log(Utils.isXuetangQuestionPage() ? '当前题答案已保存' : '当前题已提交');
        return { root, advanced: false };
      }
      const fillFields = this.getFillFields(root);
      if (fillFields.length) return this.answerFillQuestion(root, fillFields, nativeAdvance, signal);
      const initialText = this.questionTextForCheck(root);
      const initialUrl = location.href;
      const vision = Store.getAIConf().readMode === 'image';
      const question = await this.readQuestion(root, signal, vision);
      signal.throwIfAborted();
      if (question.image) panel.logScreenshot(question.image);
      const readout = question.text || question.report;
      if (readout) panel.log(`OCR 整题\n${readout}`);
      if (question.reason) throw new Error(question.reason);

      const stem = question.stem;
      panel.log('正在获取 AI 建议…');
      const response = await this.askAI(question.text, question.choices.length, question.judgment, signal, 0, question.image);
      signal.throwIfAborted();
      panel.log(`AI 原始回复\n${response || '空回复'}`);
      const match = response.match(/(?:正确)?答案[：:]?\s*([A-Z]+(?:[ \t,，、]+[A-Z]+)*)/i);
      const bareJudgmentLetter = question.judgment && /^[AB]$/i.test(response.trim()) ? response.trim() : '';
      const letters = (match?.[1] || bareJudgmentLetter).replace(/[ \t,，、]/g, '').toUpperCase();
      const meaning = question.judgment ? this.judgmentValue(response.trim().replace(/^(?:正确)?答案[：:]?\s*/, '')) : null;
      const indices = meaning !== null ? [question.judgeValues.indexOf(meaning)]
        : [...new Set(letters)].map(letter => letter.charCodeAt(0) - 65);
      if (question.judgment && indices.length !== 1) throw new Error('判断题需要一个明确的答案，请查看日志');
      if (!indices.length || indices.some(index => !question.choices[index])) {
        throw new Error(response.trim() === '无法确定' ? 'AI 无法可靠还原题意，请查看完整 OCR 日志' : 'AI 返回的答案格式或选项有误');
      }
      panel.log(`采用选项｜${indices.map(index => question.choices[index]).join('；')}`);

      const sameQuestion = () => location.href === initialUrl && root.isConnected
        && AiWorkspace.isVisibleElement(root) && this.questionTextForCheck(root) === initialText
        && question.options.every(option => root.contains(option) && AiWorkspace.isVisibleElement(option));
      const assertCurrentQuestion = () => {
        signal.throwIfAborted();
        if (!sameQuestion()) throw new Error('题目已切换，请在当前题重新点击「AI 答题」');
      };
      assertCurrentQuestion();
      if (!Utils.isXuetangQuestionPage() && !this.getSubmitButton(root)) throw new Error('找不到当前题的提交按钮，请按日志中的建议手动作答');

      const controlSelector = 'label.el-radio, label.el-checkbox, [role="radio"], [role="checkbox"], label, input[type="radio"], input[type="checkbox"], button, [role="button"]';
      const options = question.options.map(option => ({
        control: option.matches(controlSelector) ? option : option.querySelector(controlSelector) || option,
        input: option.querySelector('input[type="radio"], input[type="checkbox"]'),
        element: option
      }));
      const isCheckbox = ({ control, input }) => input?.type === 'checkbox' || control.matches('[role="checkbox"], .el-checkbox');
      const isRadio = ({ control, input }) => input?.type === 'radio' || control.matches('[role="radio"], .el-radio');
      const multiple = !question.judgment && (options.some(isCheckbox) || (!options.some(isRadio) && /多选|不定项/.test(stem)));
      if (!multiple && indices.length !== 1) throw new Error('单选题收到多个选项，请按日志手动核对');
      const selected = ({ control, input, element }) => input ? input.checked : [control, element].some(node =>
        node.matches('[aria-checked="true"], [aria-selected="true"], [aria-pressed="true"], .is-checked, .checked, .is-selected, .selected'));
      const chosen = new Set(indices);
      for (const [index, option] of options.entries()) {
        const shouldSelect = chosen.has(index);
        if ((!multiple && !shouldSelect) || selected(option) === shouldSelect) continue;
        assertCurrentQuestion();
        option.control.click();
        await Utils.sleep(100);
        if ((option.input || isCheckbox(option) || isRadio(option)) && selected(option) !== shouldSelect) {
          throw new Error('页面未确认选项变化，请手动检查后提交');
        }
      }

      if (Utils.isXuetangQuestionPage()) return this.waitForXuetangSave(root, signal);
      await Utils.poll(() => signal.aborted || !sameQuestion() || this.isButtonEnabled(this.getSubmitButton(root)), { interval: 100, timeout: 1600, signal });
      assertCurrentQuestion();
      return this.submitQuestion(root, nativeAdvance, signal);
    },
    async submitQuestion(root, nativeAdvance, signal) {
      signal.throwIfAborted();
      const submit = this.getSubmitButton(root);
      if (!this.isButtonEnabled(submit)) throw new Error('当前题的提交按钮仍不可用，请手动检查');
      const initialText = AiWorkspace.normalizeText(root.innerText);
      const initialUrl = location.href;
      const initialRoute = AiWorkspace.getRoute();
      const initialNumber = this.getQuestionNumber(root);
      submit.click();
      const identity = initialText.replace(/(?:提交本题|提交答案|提交)$/, '').trim().slice(0, 120);
      const settleTime = nativeAdvance ? 3000 : 2000;
      let confirmedAt = null;
      let previousCandidate = null;
      let outcome;
      const confirmed = await Utils.poll(() => {
        if (signal.aborted) return true;
        const currentRoute = AiWorkspace.getRoute();
        const sameExercise = initialRoute?.type === 'exercise'
          ? currentRoute?.type === 'exercise' && currentRoute.classroomId === initialRoute.classroomId
            && currentRoute.leafId === initialRoute.leafId
          : location.href === initialUrl;
        if (!sameExercise) return false;
        const current = this.getReadyQuestion();
        if (!current) {
          previousCandidate = null;
          return false;
        }
        const currentNumber = this.getQuestionNumber(current);
        const text = AiWorkspace.normalizeText(current.innerText);
        const numbered = initialNumber !== null && currentNumber !== null;
        if (numbered ? initialNumber !== currentNumber : text && !text.startsWith(identity)) {
          if (!numbered && !this.getSubmitButton(current) && confirmedAt === null) return false;
          if (previousCandidate !== text) {
            previousCandidate = text;
            return false;
          }
          outcome = { root: current, advanced: true, outOfOrder: numbered && currentNumber !== initialNumber + 1 };
          return true;
        }
        previousCandidate = null;
        if (!this.isQuestionSubmitted(current)) return false;
        confirmedAt ??= Date.now();
        if (Date.now() - confirmedAt < settleTime) return false;
        outcome = { root: current, advanced: false };
        return true;
      }, { interval: 150, timeout: 10000, signal });
      signal.throwIfAborted();
      if (!confirmed) throw new Error('未识别到提交结果或下一题，已暂停连续答题');
      if (outcome.outOfOrder) throw new Error('页面跳到了非紧接的题目，已暂停连续答题');
      panel.log(outcome.advanced ? '页面已在提交后进入下一题，继续答题' : '当前题提交成功');
      return outcome;
    },
    async answerExercise(signal) {
      let root;
      if (!await Utils.poll(() => signal.aborted || (root = this.getReadyQuestion()), { interval: 150, timeout: 6000, signal })) {
        throw new Error('未找到可作答的题目');
      }
      const visited = new Set();
      let nativeAdvance = false;
      while (true) {
        signal.throwIfAborted();
        const key = AiWorkspace.normalizeText(root.innerText);
        if (!key || visited.has(key)) throw new Error('无法辨别是否切到新题，已暂停连续答题');
        visited.add(key);
        const outcome = await this.answerCurrentQuestion(root, nativeAdvance, signal);
        signal.throwIfAborted();
        if (outcome.manual) return false;
        root = outcome.root;
        if (outcome.advanced) {
          nativeAdvance = true;
          continue;
        }

        const previous = AiWorkspace.normalizeText(root.innerText);
        const previousNumber = this.getQuestionNumber(root);
        const startRoute = AiWorkspace.getRoute();
        const startDocument = root.ownerDocument;
        const next = this.getQuestionNavControl(this.getQuestionButton(root, /^(下一题|下一道|下一道题)$/));
        const tabs = this.getQuestionTabs(root, previousNumber);
        const tab = this.getQuestionNavControl(tabs.get(previousNumber + 1));
        const action = this.isButtonEnabled(next) ? next : this.isButtonEnabled(tab) ? tab : null;
        if (!action) {
          if (this.isLastQuestion(root, tabs, previousNumber)) return;
          panel.log('找不到可用的下一题，也无法确认已到最后一题。已停在本作业。');
          return false;
        }
        const sameExercise = () => {
          const route = AiWorkspace.getRoute();
          return startRoute?.type !== 'exercise' || (route?.type === 'exercise'
            && route.classroomId === startRoute.classroomId && route.leafId === startRoute.leafId);
        };
        const isOriginal = candidate => {
          if (!candidate || candidate.ownerDocument !== startDocument) return false;
          const number = this.getQuestionNumber(candidate);
          if (previousNumber !== null && number !== null) return previousNumber === number;
          return AiWorkspace.normalizeText(candidate.innerText) === previous;
        };
        let current;
        const waitForQuestionChange = () => Utils.poll(() => {
          if (signal.aborted || !sameExercise()) return true;
          const candidate = this.getReadyQuestion();
          if (!candidate || !AiWorkspace.normalizeText(candidate.innerText) || isOriginal(candidate)) return false;
          current = candidate;
          return true;
        }, { interval: 150, timeout: 6000, signal });
        if (action === tab) panel.log(`通过题号进入第 ${previousNumber + 1} 题`);
        action.click();
        await waitForQuestionChange();
        signal.throwIfAborted();
        if (sameExercise() && !current && action === next) {
          const stillOpen = this.getReadyQuestion();
          if (isOriginal(stillOpen)) {
            const retry = this.getQuestionNavControl(this.getQuestionTabs(stillOpen, previousNumber).get(previousNumber + 1));
            if (this.isButtonEnabled(retry) && retry !== action) {
              panel.log(`「下一题」未切换，改用题号进入第 ${previousNumber + 1} 题`);
              retry.click();
              await waitForQuestionChange();
            }
          }
        }
        signal.throwIfAborted();
        if (!sameExercise()) throw new Error('翻题时作业页面已切换，已暂停连续答题');
        if (!current) {
          const stillOpen = this.getReadyQuestion();
          if (isOriginal(stillOpen) && this.isLastQuestion(stillOpen, this.getQuestionTabs(stillOpen, previousNumber), previousNumber)) return;
          throw new Error('未确认已进入下一题，仍停在当前作业');
        }
        const nextNumber = this.getQuestionNumber(current);
        if (previousNumber !== null && nextNumber !== null && nextNumber !== previousNumber + 1) {
          throw new Error('页面跳到了非紧接的题目，已暂停连续答题');
        }
        root = current;
      }
    },
    async answerExercises(signal) {
      if (Utils.isXuetangExamHost()) return this.answerXuetangExam(signal);
      const storageKey = Config.storageKeys.pendingExercise;
      const completed = new Set();
      while (true) {
        signal.throwIfAborted();
        const route = AiWorkspace.getRoute();
        if (completed.has(route?.leafId)) throw new Error('课程目录回到了同一份作业，已暂停连续答题');
        if (await this.answerExercise(signal) === false) return;
        signal.throwIfAborted();
        if (route?.type !== 'exercise') {
          panel.log('当前作业已答到最后一题');
          return;
        }
        if (AiWorkspace.getRoute()?.leafId !== route.leafId) throw new Error('作业页面已切换，已暂停连续答题');
        completed.add(route.leafId);

        const next = await this.getNextExercise(route, signal);
        signal.throwIfAborted();
        if (!next) {
          panel.log('当前作业已答到最后一题，课程目录中没有找到后续作业');
          return;
        }

        const title = AiWorkspace.normalizeText(next.item.innerText || next.item.textContent);
        panel.log(`当前作业已答到最后一题，进入 ${title}`);
        sessionStorage.setItem(storageKey, JSON.stringify({
          classroomId: route.classroomId, leafId: route.leafId, timestamp: Date.now()
        }));
        try {
          const previousRoot = this.getQuestionRoot();
          const previousText = AiWorkspace.normalizeText(previousRoot?.innerText);
          const previousSubmitted = previousRoot && this.isQuestionSubmitted(previousRoot);
          next.control.click();
          if (!await Utils.poll(() => {
            if (signal.aborted) return true;
            const current = AiWorkspace.getRoute();
            const currentRoot = this.getReadyQuestion();
            return current?.classroomId === route.classroomId && current.type === 'exercise'
              && current.leafId !== route.leafId && currentRoot
              && (currentRoot !== previousRoot || AiWorkspace.normalizeText(currentRoot.innerText) !== previousText
                || (previousSubmitted && !this.isQuestionSubmitted(currentRoot)));
          }, { interval: 150, timeout: 8000, signal })) {
            throw new Error('未确认进入下一份作业，已暂停连续答题');
          }
        } finally {
          if (!signal.aborted) sessionStorage.removeItem(storageKey);
        }
      }
    },
    getXuetangQuestions() {
      return [...document.querySelectorAll('.exam-main--content .subject-item .exercise-item')]
        .filter(question => AiWorkspace.isVisibleElement(question));
    },
    isXuetangSaved(root) {
      return [...root.querySelectorAll('.item-type .status.success')].some(status =>
        AiWorkspace.isVisibleElement(status) && /答案保存成功|^saved$|answer saved/i.test(AiWorkspace.normalizeText(status.innerText)));
    },
    async waitForXuetangSave(root, signal, valuesMatch = () => true) {
      const finished = await Utils.poll(() => signal.aborted || !Utils.isXuetangQuestionPage()
        || !root.isConnected || !valuesMatch() || this.isXuetangSaved(root), { interval: 150, timeout: 6500, signal });
      signal.throwIfAborted();
      if (root.isConnected && !valuesMatch()) throw new Error('保存核对失败：部分空格内容发生变化，已停在本题');
      if (!finished || !root.isConnected || !Utils.isXuetangQuestionPage() || !this.isXuetangSaved(root)) {
        throw new Error('页面尚未确认当前答案已保存，请检查后继续');
      }
      panel.log('当前答案已由页面保存');
      return { root, advanced: false };
    },
    async answerXuetangExam(signal) {
      if (!Utils.isXuetangQuestionPage()) {
        panel.log('请先在学堂在线页面进入答题界面，再点「AI 答题」。');
        return;
      }
      let questions;
      if (!await Utils.poll(() => signal.aborted || (questions = this.getXuetangQuestions()).length,
        { interval: 150, timeout: 6000, signal })) throw new Error('尚未找到学堂在线题目，请确认已进入答题页');
      signal.throwIfAborted();
      const initialPage = location.pathname;
      const session = { question: null };
      this.xuetangSession = session;
      try {
        for (const question of questions) {
          signal.throwIfAborted();
          if (location.pathname !== initialPage || !question.isConnected) throw new Error('答题页面已切换');
          if (this.isQuestionSubmitted(question)) continue;
          if (!question.querySelector('ul, [role="radiogroup"]') && !this.getFillFields(question).length) {
            panel.log('遇到暂不支持的题型，已停在当前题。');
            question.scrollIntoView({ block: 'start' });
            return;
          }
          session.question = question;
          question.scrollIntoView({ block: 'start' });
          const outcome = await this.answerCurrentQuestion(question, false, signal);
          if (outcome.manual) return;
        }
        panel.log('已处理本页支持的题目，请检查保存结果和试卷。');
      } finally {
        if (this.xuetangSession === session) this.xuetangSession = null;
      }
    }
  };

  // ---- 刷课自动切换开关 ----
  // 关闭时在下次切换前停在当前任务点，并清除跨页刷课续跑状态。
  function haltIfNoAutoSwitch(context) {
    if (Store.getFlowConf().autoSwitch) return false;
    panel.log(`${context}：已关闭“自动切换任务点/界面”，停留当前页面；请手动切换后点击[开始刷课]继续`);
    Store.clearPendingAutoStart();
    panel.resetStartButton('开始刷课');
    return true;
  }

  // ---- v2 逻辑 ----
  class V2Runner {
    constructor() {
      this.baseUrl = location.href;
      const { current } = Store.getProgress(this.baseUrl);
      this.outside = current.outside;
      this.inside = current.inside;
      this.shouldStop = false;
    }

    updateProgress(outside, inside = 0) {
      this.outside = outside;
      this.inside = inside;
      Store.setProgress(this.baseUrl, outside, inside);
    }

    async waitForExternalHandoff(timeout = 1200) {
      await Utils.sleep(timeout);
      if (document.visibilityState === 'hidden' || !document.hasFocus()) {
        this.shouldStop = true;
        panel.log('已交给新页面继续，返回目录页后会自动续跑');
        return true;
      }
      return false;
    }

    checkCompletionStatus(statusBox, statusText) {
      // 1. 检查明确的完成状态文本
      if (statusText.includes('已完成') || statusText.includes('已读')) {
        return true;
      }

      // 2. 检查明确的未完成状态文本
      if (statusText.includes('未开始') || statusText.includes('未读') || statusText.includes('进行中')) {
        return false;
      }

      // 3. 检查学习进度数字比例
      const progressMatch = statusText.match(/(\d+)\/(\d+)/);
      if (progressMatch) {
        const [, current, total] = progressMatch;
        const currentNum = parseInt(current, 10);
        const totalNum = parseInt(total, 10);

        // 根据数字进度判断：相等且大于0表示已完成
        return currentNum === totalNum && totalNum > 0;
      }

      // 缺少明确完成标记时按未完成处理。
      return false;
    }

    async run() {
      panel.log(`检测到已播放到第 ${this.outside} 集，继续刷课...`);
      // 在课件页恢复时直接续播当前内容，不重新走列表流程
      if (location.pathname.includes('/studentCards/')) {
        const videoBox = document.querySelector('.video-box');
        const boxText = videoBox?.innerText || '';
        if ((videoBox || document.querySelector('video')) && !boxText.includes('已完成')) {
          panel.log('检测到当前课件页，直接续播当前内容');
          await this.waitCoursewareVideo();
          if (haltIfNoAutoSwitch('当前课件内容播放完成')) return;
          history.back();
          await Utils.sleep(1000);
        }
      }
      while (!Session.isStopped()) {
        await this.autoSlide();
        const list = document.querySelector('.logs-list')?.childNodes;
        if (!list || !list.length) {
          // 可能停留在课件页：跳回目录页继续，避免无限重试
          const pending = Store.getPendingAutoStart();
          const returnUrl = pending?.returnUrl
            || (pending?.classroomId ? `/v2/web/studentLog/${pending.classroomId}` : '');
          if (returnUrl && !location.pathname.includes('/studentLog/')) {
            if (haltIfNoAutoSwitch('当前页面无课程列表')) return;
            panel.log('当前页面无课程列表，返回目录页继续');
            location.href = returnUrl;
            return;
          }
          panel.log('未找到课程列表，稍后重试');
          await Utils.sleep(2000);
          continue;
        }
        console.log(`当前集数:${this.outside}/全部集数${list.length}`);
        if (this.outside >= list.length) {
          panel.log('课程刷完啦 🎉');
          panel.resetStartButton('刷完啦~');
          Store.removeProgress(this.baseUrl);
          Store.clearPendingAutoStart();
          break;
        }
        const course = list[this.outside]?.querySelector('.content-box')?.querySelector('section');
        if (!course) {
          panel.log('未找到当前课程节点，跳过');
          this.updateProgress(this.outside + 1, 0);
          continue;
        }
        const type = course.querySelector('.tag')?.querySelector('use')?.getAttribute('xlink:href') || 'piliang';
        const title = course.querySelector('h2')?.innerText?.trim() || `第${this.outside + 1}项`;

        // 预检查完成状态
        const statusBox = course.querySelector('.statistics-box .aside');
        const statusText = statusBox?.innerText || '';

        // 判断是否已完成
        let isCompleted = this.checkCompletionStatus(statusBox, statusText);

        if (isCompleted) {
          panel.log(`✅ ${title} 已完成，跳过`);
          this.updateProgress(this.outside + 1, 0);
          continue;
        }

        panel.log(`刷课状态：第 ${this.outside + 1}/${list.length} 个，类型 ${type}，标题：${title}`);
        if (type.includes('shipin')) {
          await this.handleVideo(course);
        } else if (type.includes('piliang')) {
          await this.handleBatch(course, list);
        } else if (type.includes('ketang')) {
          await this.handleClassroom(course);
        } else if (type.includes('kejian')) {
          await this.handleCourseware(course);
        } else if (type.includes('kaoshi')) {
          panel.log('考试区域脚本会被屏蔽，已跳过');
          this.updateProgress(this.outside + 1, 0);
        } else {
          panel.log('非视频/批量/课件/考试，已跳过');
          this.updateProgress(this.outside + 1, 0);
        }
        if (this.shouldStop || Session.isStopped()) return;
      }
    }

    async autoSlide() {
      const frequency = Math.floor((this.outside + 1) / 20) + 1;
      for (let i = 0; i < frequency; i++) {
        // 下滑到最底部，触发课程加载
        const container = document.querySelector('.viewContainer');
        if (container) container.scrollTop = container.scrollHeight;
        await Utils.sleep(800);
      }
    }

    async handleVideo(course) {
      course.click();
      if (await this.waitForExternalHandoff(1500)) return;
      await Utils.sleep(3000);
      const progressNode = document.querySelector('.progress-wrap')?.querySelector('.text');
      const title = document.querySelector('.title')?.innerText || '视频';
      const isDeadline = document.querySelector('.box')?.innerText.includes('已过考核截止时间');
      if (isDeadline) panel.log(`${title} 已过截止，进度不再增加，将直接跳过`);
      Player.applySpeed();
      Player.mute();
      const stopObserve = Player.blockPause(document.querySelector('video'));
      await Utils.poll(() => {
        Utils.dismissPopups();
        return isDeadline || Utils.isProgressDone(progressNode?.innerHTML);
      }, { interval: 5000, timeout: await Utils.getDDL() });
      stopObserve();
      if (Session.isStopped()) return;
      this.updateProgress(this.outside + 1, 0);
      if (haltIfNoAutoSwitch('当前视频播放完成')) {
        this.shouldStop = true;
        return;
      }
      history.back();
      await Utils.sleep(1200);
    }

    async handleBatch(course, list) {
      const expandBtn = course.querySelector('.sub-info')?.querySelector('.gray')?.querySelector('span');
      if (!expandBtn) {
        panel.log('未找到批量展开按钮，跳过');
        this.updateProgress(this.outside + 1, 0);
        return;
      }
      expandBtn.click();
      await Utils.sleep(1200);
      const activities = list[this.outside]?.querySelector('.leaf_list__wrap')?.querySelectorAll('.activity__wrap') || [];
      let idx = this.inside;
      panel.log(`进入批量区，内部进度 ${idx}/${activities.length}`);
      while (idx < activities.length) {
        const item = activities[idx];
        if (!item) break;

        const tagText = item.querySelector('.tag')?.innerText || '';
        const tagHref = item.querySelector('.tag')?.querySelector('use')?.getAttribute('xlink:href') || '';
        const title = item.querySelector('h2')?.innerText || `第${idx + 1}项`;

        // 检查当前项目的完成状态
        const statusBox = item.querySelector('.statistics-box .aside');
        const statusText = statusBox?.innerText || '';
        const isCompleted = this.checkCompletionStatus(statusBox, statusText);

        if (isCompleted) {
          panel.log(`✅ ${title} 已完成，跳过`);
          idx++;
          this.updateProgress(this.outside, idx);
          continue;
        }

        if (tagText === '音频') {
          idx = await this.playMediaItem(item, title, idx, true);
        } else if (tagHref.includes('shipin')) {
          idx = await this.playMediaItem(item, title, idx);
        } else if (tagHref.includes('tuwen') || tagHref.includes('taolun')) {
          idx = await this.autoCommentItem(item, tagHref.includes('tuwen') ? '图文' : '讨论', idx);
        } else if (tagHref.includes('zuoye')) {
          idx = await this.handleHomework(item, idx);
        } else {
          panel.log(`类型未知，已跳过：${title}`);
          idx++;
          this.updateProgress(this.outside, idx);
        }
        if (this.shouldStop || Session.isStopped()) return;
      }
      this.updateProgress(this.outside + 1, 0);
      await Utils.sleep(1000);
    }

    // 批量区媒体条目：打开并等待播放进度完成，audio 区分音频/视频的接管方式
    async playMediaItem(item, title, idx, audio = false) {
      panel.log(`开始播放${audio ? '音频' : '视频'}：${title}`);
      item.click();
      if (await this.waitForExternalHandoff()) return idx;
      await Utils.sleep(2500);
      let stopPause = () => { };
      if (audio) {
        Player.applySpeed(document.querySelector('audio'), true);
      } else {
        Player.applySpeed();
        Player.mute();
        stopPause = Player.blockPause(document.querySelector('video'));
      }
      const progressNode = document.querySelector('.progress-wrap')?.querySelector('.text');
      await Utils.poll(() => {
        Utils.dismissPopups();
        return Utils.isProgressDone(progressNode?.innerHTML);
      }, { interval: 3000, timeout: await Utils.getDDL() });
      stopPause();
      if (Session.isStopped()) return idx;
      panel.log(`${title} 播放完成`);
      idx++;
      this.updateProgress(this.outside, idx);
      if (haltIfNoAutoSwitch(`${title} 播放完成`)) {
        this.shouldStop = true;
        return idx;
      }
      history.back();
      await Utils.sleep(1500);
      return idx;
    }

    async autoCommentItem(item, typeText, idx) {
      panel.log(`开始处理${typeText}：${item.querySelector('h2')?.innerText || ''}`);
      item.click();
      await Utils.sleep(1200);

      // 检查是否开启自动评论功能
      const featureFlags = Store.getFeatureConf();
      if (!featureFlags.autoComment) {
        panel.log(`${typeText}已查看，但未开启自动回复功能`);
        idx++;
        this.updateProgress(this.outside, idx);
        if (haltIfNoAutoSwitch(`${typeText}已查看`)) {
          this.shouldStop = true;
          return idx;
        }
        history.back();
        await Utils.sleep(1000);
        return idx;
      }

      // 开启了自动评论功能，执行评论逻辑
      window.scrollTo(0, document.body.scrollHeight);
      await Utils.sleep(800);
      window.scrollTo(0, 0);
      const commentSelectors = ['#new_discuss .new_discuss_list .cont_detail', '.new_discuss_list dd .cont_detail', '.cont_detail.word-break'];
      let firstComment = '';
      for (let retry = 0; retry < 30 && !firstComment; retry++) {
        for (const sel of commentSelectors) {
          const list = document.querySelectorAll(sel);
          for (const node of list) {
            if (node?.innerText?.trim()) {
              firstComment = node.innerText.trim();
              break;
            }
          }
          if (firstComment) break;
        }
        if (!firstComment) await Utils.sleep(500);
      }
      if (!firstComment) {
        panel.log('未找到评论内容，跳过该项');
      } else {
        const input = document.querySelector('.el-textarea__inner');
        if (input) {
          input.value = firstComment;
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new Event('change', { bubbles: true }));
          await Utils.sleep(800);
          const sendBtn = document.querySelector('.el-button.submitComment') ||
            document.querySelector('.publish_discuss .postBtn button') ||
            document.querySelector('.el-button--primary');
          if (sendBtn && !sendBtn.disabled && !sendBtn.classList.contains('is-disabled')) {
            sendBtn.click();
            panel.log(`已在${typeText}区发表评论`);
          } else {
            panel.log('发送按钮不可用或不存在');
          }
        } else {
          panel.log('未找到评论输入框，跳过');
        }
      }
      idx++;
      this.updateProgress(this.outside, idx);
      if (haltIfNoAutoSwitch(`${typeText}已处理`)) {
        this.shouldStop = true;
        return idx;
      }
      history.back();
      await Utils.sleep(1000);
      return idx;
    }

    async handleHomework(item, idx) {
      Store.clearPendingAutoStart();
      this.shouldStop = true;
      panel.resetStartButton();
      panel.log("已在作业处暂停，请打开题目后点击「AI 答题」。");
      return idx;
    }

    async handleClassroom(course) {
      panel.log('进入课堂模式...');
      course.click();
      await Utils.sleep(5000);
      const iframe = document.querySelector('iframe.lesson-report-mobile');
      if (!iframe || !iframe.contentDocument) {
        panel.log('未找到课堂 iframe，跳过');
        this.updateProgress(this.outside + 1, 0);
        return;
      }
      const video = iframe.contentDocument.querySelector('video');
      const audio = iframe.contentDocument.querySelector('audio');
      if (video) {
        Player.applySpeed(video, true);
        await Player.waitForEnd(video);
      }
      if (!Session.isStopped() && audio) {
        Player.applySpeed(audio, true);
        await Player.waitForEnd(audio);
      }
      if (Session.isStopped()) return;
      this.updateProgress(this.outside + 1, 0);
      if (haltIfNoAutoSwitch('当前课堂内容播放完成')) {
        this.shouldStop = true;
        return;
      }
      history.go(-1);
      await Utils.sleep(1200);
    }

    // 等待课件视频播放完毕；播放器被关闭（弹窗关闭/元素销毁）时自动重新打开
    async waitCoursewareVideo() {
      const deadline = await Utils.getDDL();
      const start = Date.now();
      let boundVideo = null;
      let stopObserve = () => { };
      let reopenAttempts = 0;
      try {
        while (Date.now() - start < deadline && !Session.isStopped()) {
          Utils.dismissPopups();
          const video = document.querySelector('video');
          const display = document.querySelector('.xt_video_player_current_time_display');
          if (!video) {
            // 播放器被关闭或视频元素被销毁，重新打开视频框
            const videoBox = document.querySelector('.video-box');
            if (videoBox && !videoBox.innerText.includes('已完成')) {
              panel.log('播放器被关闭，正在重新打开');
              videoBox.click();
              boundVideo = null;
            }
            reopenAttempts++;
            if (reopenAttempts >= 4) {
              panel.log('播放器恢复失败，刷新页面重试');
              location.reload();
              return false;
            }
            await Utils.sleep(2000);
            continue;
          }
          reopenAttempts = 0;
          if (!display) {
            // 播放器加载中，等待渲染
            await Utils.sleep(800);
            continue;
          }
          if (video !== boundVideo) {
            stopObserve();
            Player.applySpeed();
            Player.mute();
            boundVideo = video;
            stopObserve = Player.blockPause(video);
          }
          const times = display.innerText || '';
          const [nowTime, totalTime] = times.split(' / ');
          if (nowTime && totalTime && nowTime === totalTime) return true;
          await Utils.sleep(800);
        }
        return false;
      } finally {
        stopObserve();
      }
    }

    async handleCourseware(course) {
      const tableData = course.parentNode?.parentNode?.parentNode?.__vue__?.tableData;
      const deadlinePassed = (tableData?.deadline || tableData?.end) ? (tableData.deadline < Date.now() || tableData.end < Date.now()) : false;
      if (deadlinePassed) {
        panel.log(`${course.querySelector('h2')?.innerText || '课件'} 已结课，跳过`);
        this.updateProgress(this.outside + 1, 0);
        return;
      }
      course.click();
      await Utils.sleep(3000);

      // 检测"查看课件"按钮（课件概况页专用）
      const checkBtn = document.querySelector('.ppt_img_box .check') || document.querySelector('p.check');
      if (checkBtn && checkBtn.innerText?.trim() === '查看课件') {
        panel.log('检测到"查看课件"按钮，正在点击...');
        checkBtn.click();
        await Utils.sleep(2000);
      }
      const classType = document.querySelector('.el-card__header')?.innerText || '';
      const className = document.querySelector('.dialog-header')?.firstElementChild?.innerText || '课件';
      if (classType.includes('PPT')) {
        const slides = document.querySelector('.swiper-wrapper')?.children || [];
        panel.log(`开始播放 PPT：${className}`);
        for (let i = 0; i < slides.length; i++) {
          if (Session.isStopped()) return;
          slides[i].click();
          panel.log(`${className}：第 ${i + 1} 张`);
          await Utils.sleep(Config.pptInterval);
        }
        await Utils.sleep(Config.pptInterval);
        const videoBoxes = document.querySelectorAll('.video-box');
        if (videoBoxes?.length) {
          panel.log('PPT 中有视频，继续播放');
          for (let i = 0; i < videoBoxes.length; i++) {
            if (Session.isStopped()) return;
            if (videoBoxes[i].innerText === '已完成') {
              panel.log(`第 ${i + 1} 个视频已完成，跳过`);
              continue;
            }
            videoBoxes[i].click();
            await Utils.sleep(2000);
            await this.waitCoursewareVideo();
          }
        }
        panel.log(`${className} 已播放完毕`);
      } else {
        const videoBox = document.querySelector('.video-box');
        if (videoBox) {
          videoBox.click();
          await Utils.sleep(1800);
          await this.waitCoursewareVideo();
          panel.log(`${className} 视频播放完毕`);
        }
      }
      if (Session.isStopped()) return;
      this.updateProgress(this.outside + 1, 0);
      if (haltIfNoAutoSwitch('当前课件播放完成')) {
        this.shouldStop = true;
        return;
      }
      history.back();
      await Utils.sleep(1000);
    }
  }

  // ---- pro/lms 旧版（仅做转发） ----
  class ProOldRunner {
    run() {
      panel.log('准备打开新标签页...');
      const leafDetail = document.querySelectorAll('.leaf-detail');
      let classCount = Store.getProClassCount() - 1;
      while (leafDetail[classCount] && !leafDetail[classCount].firstChild.querySelector('i').className.includes('shipin')) {
        classCount++;
        Store.setProClassCount(classCount + 1);
        panel.log('课程不属于视频，已跳过');
      }
      leafDetail[classCount]?.click();
    }
  }

  // ---- pro/lms 新版（主要逻辑） ----
  class ProNewRunner {
    async run() {
      preventScreenCheck();
      let classCount = Store.getProClassCount();
      while (!Session.isStopped()) {
        panel.log(`准备播放第 ${classCount} 集...`);
        await Utils.sleep(2000);
        const className = document.querySelector('.header-bar')?.firstElementChild?.innerText || '';
        const classType = document.querySelector('.header-bar')?.firstElementChild?.firstElementChild?.getAttribute('class') || '';
        const classStatus = document.querySelector('#app > div.app_index-wrapper > div.wrap > div.viewContainer.heightAbsolutely > div > div > div > div > section.title')?.lastElementChild?.innerText || '';
        if (classType.includes('tuwen') && !classStatus.includes('已读')) {
          panel.log(`正在阅读：${className}`);
          await Utils.sleep(2000);
        } else if (classType.includes('taolun')) {
          panel.log(`讨论区暂不自动发帖，${className}`);
          await Utils.sleep(2000);
        } else if (classType.includes('shipin') && !classStatus.includes('100%')) {
          panel.log(`2s 后开始播放：${className}`);
          await Utils.sleep(2000);
          let statusTimer;
          let videoTimer;
          try {
            statusTimer = setInterval(() => {
              const status = document.querySelector('#app > div.app_index-wrapper > div.wrap > div.viewContainer.heightAbsolutely > div > div > div > div > section.title')?.lastElementChild?.innerText || '';
              if (status.includes('100%') || status.includes('99%') || status.includes('98%') || status.includes('已完成')) {
                panel.log(`${className} 播放完毕`);
                clearInterval(statusTimer);
                statusTimer = null;
              }
            }, 200);

            const videoWaitStart = Date.now();
            videoTimer = setInterval(() => {
              if (Session.isStopped()) return;
              const video = document.querySelector('video');
              if (video) {
                setTimeout(() => {
                  if (Session.isStopped()) return;
                  Player.applySpeed();
                  Player.mute();
                  Player.blockPause(video); // 不接管清理：暂停拦截随页面持续生效，跨集数不中断
                }, 2000);
                clearInterval(videoTimer);
                videoTimer = null;
              } else if (Date.now() - videoWaitStart > 20000) {
                location.reload();
              }
            }, 5000);

            await Utils.sleep(8000);
            await Utils.poll(() => {
              const status = document.querySelector('#app > div.app_index-wrapper > div.wrap > div.viewContainer.heightAbsolutely > div > div > div > div > section.title')?.lastElementChild?.innerText || '';
              return status.includes('100%') || status.includes('99%') || status.includes('98%') || status.includes('已完成');
            }, { interval: 1000, timeout: await Utils.getDDL() });
          } finally {
            if (statusTimer) clearInterval(statusTimer);
            if (videoTimer) clearInterval(videoTimer);
          }
        } else if (classType.includes('zuoye')) {
          panel.log(`进入作业：${className}（暂无自动答题）`);
          await Utils.sleep(2000);
        } else if (classType.includes('kaoshi')) {
          panel.log(`进入考试：${className}（不会自动答题）`);
          await Utils.sleep(2000);
        } else if (classType.includes('ketang')) {
          panel.log(`进入课堂：${className}（暂无自动功能）`);
          await Utils.sleep(2000);
        } else {
          panel.log(`已看过：${className}`);
          await Utils.sleep(2000);
        }
        if (Session.isStopped()) return;
        panel.log(`第 ${classCount} 集播放完毕`);
        classCount++;
        Store.setProClassCount(classCount);
        const nextBtn = document.querySelector('.btn-next');
        if (nextBtn) {
          if (haltIfNoAutoSwitch(`第 ${classCount - 1} 集播放完毕`)) break;
          const event1 = new Event('mousemove', { bubbles: true });
          event1.clientX = 9999;
          event1.clientY = 9999;
          nextBtn.dispatchEvent(event1);
          nextBtn.dispatchEvent(new Event('click'));
        } else {
          localStorage.removeItem(Config.storageKeys.proClassCount);
          panel.log('课程播放完毕 🎉');
          Store.clearPendingAutoStart();
          panel.resetStartButton('开始刷课');
          break;
        }
      }
    }
  }

  // ---- ai-workspace 新版学习空间 ----
  class AiWorkspaceRunner {
    constructor(panel) {
      this.panel = panel;
    }

    // 获取要跳转回去的目标地址
    getReturnUrl() {
      const pending = Store.getPendingAutoStart();
      const route = AiWorkspace.getRoute();
      if (!pending || !route) return '';
      if (pending.classroomId !== route.classroomId) return '';
      console.log(`returnUrl:${pending.returnUrl}`)
      return pending.returnUrl || '';
    }

    async autoSelect() {
      if (Session.isStopped()) return;
      // 根据进入新版学习空间的方式，决定返回课程目录或在当前页切换。
      const returnUrl = this.getReturnUrl()
      // 从旧版目录打开媒体时，处理完后回到原目录页。
      if (returnUrl) {
        await this.returnToSource(returnUrl)
      } else {
        // 直接在新版学习空间开始刷课时，沿当前目录切换。
        this.panel.log("检测到是从ai - workspac页面点击开始刷课");
        this.source = document.querySelectorAll('.nav-item-leaf-box'); // 得到课程列表
        this.activateIndex = Array.from(this.source).findIndex(el =>
          el.matches('.is-active, [aria-current="page"]')
          || el.querySelector('.is-active, [aria-current="page"]'));
        if (this.activateIndex < 0) {
          Store.clearPendingAutoStart();
          this.panel.log('未能定位当前目录项，停止切换；请导出日志');
          this.panel.resetStartButton('重新检查当前项');
          return;
        }
        await this.handleNext(this.activateIndex + 1)
      }
    }

    // 获取父窗口对象 window.opener
    getSourceWindow() {
      try {
        if (!window.opener || window.opener.closed) return null;
        if (window.opener.location.origin !== location.origin) return null;
        return window.opener;
      } catch (_) {
        return null;
      }
    }

    async returnToSource(returnUrl) {
      this.panel.log('媒体播放完成，返回课程目录页继续匹配');
      await Utils.sleep(1200);
      if (Session.isStopped()) return false;
      const sourceWindow = this.getSourceWindow();
      if (sourceWindow) {
        try {
          sourceWindow.location.href = returnUrl;
          sourceWindow.focus();
          window.close();
          return true;
        } catch (e) {
          console.error("跳转父窗口异常", e);
        }
      }
      Store.clearPendingAutoStart();
      this.panel.log('找不到可返回的课程目录窗口，已停在当前任务。');
      this.panel.resetStartButton();
      return false;
    }

    // 优先读取平台返回的观看进度，其次查找当前目录项的明确完成标记。
    readRecordedCompletion() {
      const recorded = Diagnostics.getCompletion(AiWorkspace.getRoute());
      if (recorded) return recorded;
      const active = document.querySelector('.leaf-item.is-active')
        || document.querySelector('.nav-item-leaf-box .is-active');
      if (!active) return { done: false, detail: '未找到当前目录项' };
      const root = active.closest('.nav-item-leaf-box') || active;
      for (const node of root.querySelectorAll('[role="progressbar"]')) {
        const raw = node.getAttribute('aria-valuenow');
        const maxRaw = node.getAttribute('aria-valuemax');
        // 不猜测未声明的数值单位。
        if (raw !== null && maxRaw !== null) {
          const value = Number(raw);
          const max = Number(maxRaw);
          if (Number.isFinite(value) && Number.isFinite(max) && max > 0) {
            return { done: value >= max, detail: '目录进度 ' + (100 * value / max).toFixed(1) + '%' };
          }
        }
      }
      const statusNodes = root.querySelectorAll('[role="progressbar"], [class*="progress"], [class*="status"]');
      for (const node of statusNodes) {
        const candidates = [node.getAttribute('aria-valuetext'), node.getAttribute('title'), node.innerText];
        for (const candidate of candidates) {
          const text = String(candidate || '').trim();
          const percent = text.match(/^(\d+(?:\.\d+)?)\s*%$/);
          if (percent) {
            const value = Number(percent[1]);
            return { done: value === 100, detail: '目录进度 ' + value + '%' };
          }
          if (/^(已完成|学习完成|观看完成)$/.test(text)) {
            return { done: true, detail: text };
          }
        }
      }
      return { done: false, detail: '未读到明确的平台完成状态（不会猜测圆形图标）' };
    }

    async restartVideoFromBeginning(media, sameRoute) {
      if (media.tagName.toLowerCase() !== 'video') return true;
      this.panel.log('从头播放：等待视频加载，再归零播放位置；不改写平台已有进度');
      const ready = await Utils.poll(() => !sameRoute() || (media.readyState >= 1 && Number.isFinite(media.duration) && media.duration > 0), { interval: 250, timeout: 20000 });
      if (!ready || !sameRoute()) return false;
      // 给网页播放器加载断点续播位置的过程留出时间。
      media.pause();
      await Utils.sleep(1200);
      if (!sameRoute()) return false;
      const previousTime = Number(media.currentTime || 0);
      for (let attempt = 0; attempt < 3; attempt++) {
        media.pause();
        media.currentTime = 0;
        const rewound = await Utils.poll(() => !sameRoute() || (!media.seeking && Number(media.currentTime) <= 0.5), { interval: 100, timeout: 3000 });
        if (!sameRoute()) return false;
        if (rewound) {
          await Utils.sleep(500);
          if (!sameRoute()) return false;
          if (!media.seeking && Number(media.currentTime) <= 0.5) {
            Diagnostics.snapshot('runner:rewound-to-start');
            this.panel.log('播放位置已从 ' + previousTime.toFixed(1) + ' 秒归零；完成度以平台记录为准');
            return true;
          }
        }
      }
      this.panel.log('未能确认视频回到开头，已停止；不从中途继续');
      return false;
    }

    // 只在当前课程、当前媒体仍处于前台时播放，退出后清理监听和定时器。
    guardForegroundPlayback(sameRoute, shouldResume) {
      let media;
      let stopped = false;
      let pendingPlay = false;
      let configured = false;
      let lastAttempt = -Infinity;
      const pause = () => {
        if (media && !media.paused && !media.ended) media.pause();
      };
      const update = () => {
        if (stopped || !sameRoute()) {
          pause();
          return;
        }
        const current = AiWorkspace.getMedia();
        if (!current) return;
        const changed = media !== current;
        if (changed) {
          pause();
          media = current;
          configured = false;
          lastAttempt = -Infinity;
        }
        if (!shouldResume()) {
          pause();
          return;
        }
        if (!configured) {
          PageRestore.snapshotMedia(media);
          Player.applySpeed(media);
          configured = true;
        }
        if (media.volume !== 0) media.volume = 0;
        const rate = Store.getRateConf();
        if (rate.keepAliveEnabled && rate.directSetEnabled && media.playbackRate !== rate.targetRate) {
          media.playbackRate = rate.targetRate;
        }
        if (!media.paused || media.ended || pendingPlay || Date.now() - lastAttempt < 1000) return;
        const target = media;
        lastAttempt = Date.now();
        pendingPlay = true;
        Promise.resolve(target.play()).catch(() => {}).finally(() => {
          pendingPlay = false;
          if ((stopped || !sameRoute() || !shouldResume() || target !== media) && !target.paused && !target.ended) {
            target.pause();
          }
        });
      };
      const timer = setInterval(update, 500);
      document.addEventListener('visibilitychange', update);
      window.addEventListener('focus', update);
      window.addEventListener('blur', pause);
      update();
      return () => {
        stopped = true;
        clearInterval(timer);
        document.removeEventListener('visibilitychange', update);
        window.removeEventListener('focus', update);
        window.removeEventListener('blur', pause);
        pause();
      };
    }

    async handleMedia(route) {
      const title = AiWorkspace.getActiveLeafTitle() || route.type + ' ' + route.leafId;
      const sameRoute = () => {
        const now = AiWorkspace.getRoute();
        return !Session.isStopped() && now && now.classroomId === route.classroomId && now.leafId === route.leafId && now.type === route.type;
      };
      Diagnostics.snapshot('runner:start');
      this.panel.log('开始播放：' + title);
      const ready = await Utils.poll(() => !sameRoute() || Boolean(AiWorkspace.getMedia()), { interval: 500, timeout: 20000 });
      let media = AiWorkspace.getMedia();
      if (!ready || !media || !sameRoute()) {
        this.panel.log('未找到当前媒体，停止，不跳过');
        return false;
      }
      if (this.readRecordedCompletion().done) {
        this.panel.log('当前目录明确显示已完成，跳过重播');
        return true;
      }
      if (route.type === 'video') {
        try {
          if (!await this.restartVideoFromBeginning(media, sameRoute)) return false;
        } catch (_) {
          this.panel.log('视频归零失败，已停止；请导出日志');
          return false;
        }
      }
      const startedAt = Date.now();
      const initialTime = Number(media.currentTime || 0);
      this.panel.log('播放起点：' + initialTime.toFixed(1) + ' 秒；时长：' + (Number.isFinite(media.duration) ? media.duration.toFixed(1) : '加载中') + ' 秒');
      if (route.type === 'video' && initialTime > 0.5) { this.panel.log('播放起点异常，已停止播放'); return false; }
      let completed = false;
      const shouldResume = () => !completed && sameRoute()
        && document.visibilityState === 'visible' && document.hasFocus();
      this.panel.log('前台播放模式：切换标签页、最小化或离开窗口时暂停，返回后继续；后台强行续播会造成播放与记录脱节');
      let stopKeepAlive = () => {};
      try {
        stopKeepAlive = this.guardForegroundPlayback(sameRoute, shouldResume);
        const duration = Number(media.duration);
        const deadline = Date.now() + (Number.isFinite(duration) && duration > 0 ? Math.max(duration * 3000, 180000) : 180000);
        let playerEnded = false;
        while (Date.now() < deadline && sameRoute()) {
          media = AiWorkspace.getMedia();
          if (!media) break;
          const endTime = Number(media.currentTime || 0);
          const total = Number(media.duration);
          // 仅用于判断是否应停止播放守护，不作为平台完成凭据。
          if (media.ended || (Number.isFinite(total) && total > 0 && endTime >= total - 0.25)) {
            playerEnded = true;
            break;
          }
          await Utils.sleep(500);
        }
        completed = true;
        stopKeepAlive();
        const endTime = Number(media?.currentTime || 0);
        this.panel.log('本次实际经过 ' + ((Date.now() - startedAt) / 1000).toFixed(1) + ' 秒；播放位置 ' + endTime.toFixed(1) + '/' + (Number.isFinite(media?.duration) ? media.duration.toFixed(1) : '?') + ' 秒');
        if (!playerEnded || !sameRoute()) {
          this.panel.log('未确认当前媒体播到结尾，停止，不跳过');
          return false;
        }
        Diagnostics.snapshot('runner:player-ended');
        this.panel.log('播放器已到结尾；等待目录中的完成状态，最多 30 秒');
        const recorded = await Utils.poll(() => !sameRoute() || this.readRecordedCompletion().done, { interval: 1000, timeout: 30000 });
        if (!sameRoute()) return false;
        const status = this.readRecordedCompletion();
        Diagnostics.snapshot('runner:completion-check');
        this.panel.log(status.detail);
        if (!recorded || !status.done) {
          this.panel.log('平台完成状态未获确认，已停止；请刷新目录核对，不会自动重播或跳到下一节');
          return false;
        }
        this.panel.log(title + '：目录已明确显示完成');
        return true;
      } catch (err) {
        this.panel.log('播放处理异常，已停止：' + (err?.message || String(err)));
        return false;
      } finally {
        completed = true;
        stopKeepAlive();
      }
    }

    // 切换到目录中的下一项，并确认页面已载入新任务。
    async handleNext(count) {
      if (Session.isStopped()) return;
      if (count >= this.source.length) {
        this.panel.log('课程刷完啦 🎉');
        this.panel.resetStartButton('刷完啦~');
        Store.clearPendingAutoStart();
        return;
      }
      const previousRoute = AiWorkspace.getRoute();
      const entry = this.source[count];
      const target = entry.querySelector('a[href]') || entry.firstElementChild || entry;
      target.click();
      const moved = await Utils.poll(() => {
        if (Session.isStopped()) return true;
        const current = AiWorkspace.getRoute();
        return current && previousRoute && current.classroomId === previousRoute.classroomId
          && current.leafId !== previousRoute.leafId;
      }, { interval: 250, timeout: 10000 });
      if (Session.isStopped()) return;
      if (!moved) {
        Store.clearPendingAutoStart();
        this.panel.log('点击下一项后未确认页面切换，已停止；请导出日志');
        this.panel.resetStartButton('重新检查当前项');
        return;
      }
      await Utils.sleep(1200);
      await this.run();
    }

    async run() {
      if (Session.isStopped()) return;
      // 保留真实前后台状态；播放守护在离开窗口时暂停。
      const route = AiWorkspace.getRoute();
      if (!route) {
        this.panel.log('当前页面已离开 ai-workspace/lms-graph');
        return;
      }
      if (!route.leafId) {
        this.panel.log('未能识别当前知识点');
        return;
      }
      let ok = false;
      if (route.type === 'video' || route.type === 'audio') {
        ok = await this.handleMedia(route);
      } else if (route.type === 'exercise') {
        this.panel.log('遇到作业，自动跳过，继续后续视频；需要时可停止播放后手动点击「AI 答题」。');
        ok = true;
      } else {
        this.panel.log(`当前类型为 ${route.type}，当前暂不自动处理此类型，自动跳过`);
        await Utils.sleep(2000);
        ok = true;
      }
      if (Session.isStopped()) return;
      if (!ok) {
        Store.clearPendingAutoStart();
        Diagnostics.snapshot('runner:stopped-unconfirmed');
        this.panel.log('已停止在当前项：未确认完成，禁止自动切换；请点击导出日志');
        this.panel.resetStartButton('重新检查当前项');
        return;
      }
      // 进入下一项前再次读取用户的自动切换设置。
      if (haltIfNoAutoSwitch('当前任务点处理完成')) return;
      Diagnostics.snapshot('runner:advance-confirmed');
      await this.autoSelect()
    }
  }

  // ---- 路由 ----
  // 持久化刷课停止状态，并按设置还原播放器和页面修改。
  function stopBrushing() {
    Session.stop();
    Store.clearPendingAutoStart();
    const restoreOnStop = Store.getFlowConf().restoreOnStop;
    if (restoreOnStop) PageRestore.restoreAll();
    panel.resetStartButton('开始刷课');
    panel.log(restoreOnStop
      ? '已停止刷课：对页面/播放器的修改已还原；重新加载后不会自动恢复，点击[开始刷课]可重新启动'
      : '已停止刷课：已按设置保留对页面/播放器的修改（倍速/静音等）；重新加载后不会自动恢复，点击[开始刷课]可重新启动');
  }

  function start() {
    if (Utils.isXuetangExamHost()) {
      panel.resetStartButton();
      panel.log("学堂在线答题页请使用「AI 答题」。");
      return;
    }
    // 显式开始刷课：清除“用户已停止”状态，之后的跨页面跳转才允许自动续跑
    Session.begin();
    // 保存当前课程及目录地址，供跨页刷课和返回目录使用。
    const classroomId = Utils.getCurrentClassroomId();
    const returnUrl = Utils.returnUrl()
    Store.setPendingAutoStart(classroomId, returnUrl);
    const aiRoute = AiWorkspace.getRoute();
    if (aiRoute) {
      panel.log(`正在匹配处理逻辑：ai-workspace/lms-graph/${aiRoute.type}`);
      new AiWorkspaceRunner(panel).run();
      return;
    }
    const url = location.host;
    const path = location.pathname.split('/');
    const matchURL = `${url}${path[0]}/${path[1]}/${path[2]}`;
    panel.log(`正在匹配处理逻辑：${matchURL}`);
    if (matchURL.includes('yuketang.cn/v2/web') || matchURL.includes('gdufemooc.cn/v2/web')) {
      new V2Runner().run();
    } else if (matchURL.includes('yuketang.cn/pro/lms') || matchURL.includes('gdufemooc.cn/pro/lms')) {
      if (document.querySelector('.btn-next')) {
        new ProNewRunner().run();
      } else {
        new ProOldRunner().run();
      }
    } else {
      panel.resetStartButton('开始刷课');
      panel.log('当前页面非刷课页面，应匹配 */v2/web/*、*/pro/lms/* 或 */ai-workspace/lms-graph/*');
    }
  }

  // ---- 启动 ----
  async function boot() {
    // 只在顶层页面创建面板，避免 iframe 重复启动。
    if (window.top !== window.self) return;
    await Utils.waitForMountTarget();
    try {
      panel = createPanel();
      panel.log(`雨课堂刷课助手 v${Config.version} 已加载`);
      panel.setStartHandler(start);
      panel.setStopHandler(stopBrushing);
      // 有效的作业续跑优先于刷课续跑。
      const exerciseKey = Config.storageKeys.pendingExercise;
      const pendingExercise = Utils.safeJSONParse(sessionStorage.getItem(exerciseKey), null);
      const exerciseRoute = AiWorkspace.getRoute();
      sessionStorage.removeItem(exerciseKey);
      if (pendingExercise && exerciseRoute?.type === 'exercise'
        && exerciseRoute.classroomId === pendingExercise.classroomId
        && exerciseRoute.leafId !== pendingExercise.leafId
        && Date.now() - pendingExercise.timestamp < 60_000) {
        panel.btnAnswer.click();
        return;
      }
      const pendingAutoStart = Store.getPendingAutoStart();
      const currentClassroomId = Utils.getCurrentClassroomId();
      if (
        pendingAutoStart
        && !Session.isStopped()
        && Utils.isSupportedLearningPage()
        && currentClassroomId
        && pendingAutoStart.classroomId === currentClassroomId
      ) {
        panel.log(`检测到跨页面跳转，自动恢复刷课：课堂 ${currentClassroomId}`);
        // 等页面加载后重新校验续跑状态，处理等待期间的停止或答题启动。
        setTimeout(() => {
          const pending = Store.getPendingAutoStart();
          if (!Session.isStopped() && pending?.classroomId === pendingAutoStart.classroomId
            && pending.ts === pendingAutoStart.ts && Utils.getCurrentClassroomId() === pending.classroomId
            && Utils.isSupportedLearningPage()) panel.start();
        }, 1200);
      }
    } catch (err) {
      console.error('面板初始化失败:', err);
    }
  }

  if (!Utils.isXuetangExamHost() && window.top === window.self) Diagnostics.start();
  boot();

})();
