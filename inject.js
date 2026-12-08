/* ============================================================================
 * WorkBuddy RateBar —— 输入框底部原生风格速率条
 *   实时：tok/s、TTFT、缓存命中率、上/下行 token
 *
 * 设计原则
 *  1. 零改动安装目录：只活在渲染进程里，进程退出即消失。
 *  2. 视觉完全借用 WorkBuddy 自己的 design token（与首页底部
 *     "内容由 AI 生成，请核实重要信息" 同一套：12px + --wb-color-text-disabled），
 *     深浅色主题自动跟随，不需要自己判断主题。
 *  3. 数据全部来自旁路观测：hook window.fetch → 克隆 SSE 流 → 解析文本增量与 usage。
 *     不改任何请求/响应，失败也绝不阻塞原请求（所有 hook 内部 try/catch 兜底）。
 *  4. 幂等：重复注入会先拆掉旧实例，不会叠加。
 * ========================================================================== */
(() => {
  'use strict';

  const VERSION = '1.0.0';
  const TAG = '[wb-ratebar]';
  const STORE_KEY = 'wb-ratebar:cfg';
  const CAL_KEY = 'wb-ratebar:calib';

  // 同版本已注入 → 只重新挂载，不重复 hook
  if (window.__wbRateBar && window.__wbRateBar.version === VERSION) {
    try { window.__wbRateBar.remount(); } catch (e) { /* ignore */ }
    return;
  }
  // 旧版本 → 拆掉
  try { window.__wbRateBar && window.__wbRateBar.destroy && window.__wbRateBar.destroy(); } catch (e) {}

  /* ---------------------------------------------------------------- 配置 */

  const DEFAULTS = {
    enabled: true,
    pos: 'auto',        // auto | composer | bottom-right
    showCache: true,    // 缓存命中率
    showTtft: false,    // 首 token 延迟
    showTokens: false,  // ↑prompt ↓completion
    idleKeep: true,     // 空闲时保留上一轮的数字
    colorize: false,    // 命中率是否上色（默认纯灰，最贴近原生）
    fontSize: 12
  };

  function loadCfg() {
    try {
      const raw = JSON.parse(localStorage.getItem(STORE_KEY) || '{}');
      return Object.assign({}, DEFAULTS, raw || {});
    } catch (e) { return Object.assign({}, DEFAULTS); }
  }
  let CFG = loadCfg();

  /* ---------------------------------------------------------------- 状态 */

  const S = {
    phase: 'idle',        // idle | streaming
    turnStart: 0,         // 本轮首个增量的时间
    reqStart: 0,          // 本轮请求发出/响应到达时间（TTFT 基准）
    firstTokenAt: 0,
    chars: 0,             // 本轮累计字符（估算 token 用）
    accText: '',          // 用于识别"增量"vs"全量快照"
    liveTps: 0,           // 平滑后的 tok/s
    lastDeltaAt: 0,
    // usage（服务端权威值）
    prompt: 0, completion: 0, hit: 0, miss: 0, write: 0,
    hitRate: null,
    ttft: 0,
    model: '',
    recent: [],           // 滑动窗口 [{t, tok}]，用于实时速率
    endedAt: 0,           // 上一轮收尾时刻（防止尾巴增量开新轮）
    // 上一轮快照（空闲时展示）
    last: null,
    // 会话累计
    sessTurns: 0, sessHitTurns: 0, sessTokens: 0
  };

  // 字符→token 的标定系数：每轮拿到权威 usage 后回填，减少估算误差
  let calib = (() => {
    const v = Number(localStorage.getItem(CAL_KEY));
    return Number.isFinite(v) && v > 0.05 && v < 3 ? v : 0.62; // 0.62 tok/字 ≈ 中文 1.7 字/token
  })();

  /* ---------------------------------------------------------------- 工具 */

  const now = () => performance.now();

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const st = getComputedStyle(el);
    return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity) > 0.05;
  }

  function num(v) { return typeof v === 'number' && Number.isFinite(v) ? v : undefined; }

  function fmtTokens(n) {
    if (!n && n !== 0) return '—';
    if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
    if (n >= 1000) return (n / 1000).toFixed(n >= 10000 ? 0 : 1) + 'k';
    return String(Math.round(n));
  }

  /* -------------------------------------------------- SSE / JSON 增量解析 */

  // JSON 里哪些 key 的字符串算"模型吐出来的正文"
  const TEXT_KEYS = new Set([
    'text', 'delta', 'content', 'thinking', 'reasoning', 'answer', 'chunk',
    'content_delta', 'text_delta', 'delta_text', 'partial', 'output_text'
  ]);
  // 明显不是正文的容器，跳过（工具参数、文件内容等）
  const SKIP_KEYS = new Set([
    'arguments', 'input', 'output', 'params', 'args', 'result', 'raw',
    'stdout', 'stderr', 'command', 'partial_json', 'tool_input', 'tool_result'
  ]);

  const USAGE_RULES = [
    [/(^|_)prompt_tokens$|^promptTokens$/i, 'prompt'],
    [/(^|_)input_tokens$|^inputTokens$/i, 'prompt'],
    [/(^|_)completion_tokens$|^completionTokens$/i, 'completion'],
    [/(^|_)output_tokens$|^outputTokens$/i, 'completion'],
    [/cache[_-]?read|cache[_-]?hit|cached_tokens|cachedTokens|promptCacheHitTokens/i, 'hit'],
    [/cache[_-]?miss|promptCacheMissTokens/i, 'miss'],
    [/cache[_-]?(write|creation)|promptCacheWrite/i, 'write']
  ];

  function scanPayload(obj, out, depth) {
    if (!obj || typeof obj !== 'object' || depth > 8) return;
    if (Array.isArray(obj)) {
      for (const it of obj) scanPayload(it, out, depth + 1);
      return;
    }
    for (const k of Object.keys(obj)) {
      const v = obj[k];
      if (typeof v === 'string') {
        if (TEXT_KEYS.has(k) && v.length) out.texts.add(v);
        if (k === 'model' && v.length && v.length < 64) out.model = v;
        continue;
      }
      if (typeof v === 'number') {
        for (const [re, field] of USAGE_RULES) {
          if (re.test(k)) {
            // 同一个字段可能被多个对象重复上报，取最大值（流式 token 计数只会增长）
            if (out.usage[field] === undefined || v > out.usage[field]) out.usage[field] = v;
          }
        }
        continue;
      }
      if (SKIP_KEYS.has(k)) continue;
      if (v && typeof v === 'object') scanPayload(v, out, depth + 1);
    }
  }

  // 一轮里"新增了多少字"。兼容两种协议：增量 delta / 累积快照。
  function ingestText(t) {
    if (!t) return 0;
    const acc = S.accText;
    let delta = 0;
    if (!acc) {
      delta = t.length; S.accText = t;
    } else if (t.startsWith(acc)) {
      delta = t.length - acc.length; S.accText = t;
    } else if (acc.startsWith(t) || t === acc) {
      delta = 0;                                  // 旧快照回放
    } else {
      // 全新片段（多为 delta）：若与累积尾部有重叠则去重
      let overlap = 0;
      const max = Math.min(acc.length, t.length, 64);
      for (let i = max; i > 0; i--) {
        if (acc.endsWith(t.slice(0, i))) { overlap = i; break; }
      }
      delta = t.length - overlap;
      S.accText = acc + t.slice(overlap);
    }
    if (delta > 0) {
      const t = now();
      if (S.phase !== 'streaming') {
        // usage 已经先到、尾巴还在吐字的情况：算作同一轮，别开新轮
        if (S.endedAt && t - S.endedAt < 2000) {
          S.chars += delta;
          S.lastDeltaAt = t;
          return delta;
        }
        startTurn();
      } else if (t - S.lastDeltaAt > 1500) {
        // 距上次增量静默超过 1.5s → 视为新的一轮（会话式长连接也适用）
        startTurn();
      }
      S.phase = 'streaming';
      S.lastDeltaAt = t;
      if (!S.firstTokenAt) {
        S.firstTokenAt = t;
        // TTFT 从"请求发出/响应到达"算起，而不是从第一个字算起
        S.ttft = Math.max(0, t - (S.reqStart || S.turnStart));
      }
      S.chars += delta;
      S.recent.push({ t, tok: delta * calib });
      if (S.recent.length > 400) S.recent.splice(0, S.recent.length - 400);
    }
    return delta;
  }

  function startTurn() {
    S.phase = 'streaming';
    S.turnStart = now();
    S.firstTokenAt = 0;
    S.chars = 0;
    S.accText = '';
    S.recent = [];
    S.prompt = 0; S.completion = 0; S.hit = 0; S.miss = 0; S.write = 0;
    S.hitRate = null;
    S.ttft = 0;
  }

  // 拿到权威 usage 后收尾本轮
  function finalizeTurn() {
    if (S.phase !== 'streaming') return;
    S.phase = 'idle';
    S.endedAt = now();
    const dur = Math.max(0.05, (S.lastDeltaAt - S.turnStart) / 1000);
    const genDur = Math.max(0.05, (S.lastDeltaAt - (S.firstTokenAt || S.turnStart)) / 1000);

    let tokens = S.completion;
    if (!tokens) tokens = S.chars * calib;

    // 用本轮权威值标定 chars→tokens
    if (S.chars > 40 && S.completion > 0) {
      const f = S.completion / S.chars;
      if (f > 0.05 && f < 3) {
        calib = calib * 0.7 + f * 0.3;
        try { localStorage.setItem(CAL_KEY, String(calib)); } catch (e) {}
      }
    }

    const hit = S.hit, miss = S.miss !== undefined && S.miss > 0 ? S.miss
      : (S.prompt > S.hit ? S.prompt - S.hit : 0);
    const rate = (hit > 0 && hit + miss > 0) ? hit / (hit + miss) : null;

    S.hitRate = rate;
    S.sessTurns++;
    if (rate !== null && rate > 0.5) S.sessHitTurns++;
    S.sessTokens += (S.prompt || 0) + (S.completion || 0);

    S.last = {
      tps: tokens / genDur,
      tokens: Math.round(tokens),
      ttft: S.ttft,
      dur,
      prompt: S.prompt,
      completion: S.completion,
      hit, miss, rate,
      model: S.model,
      at: Date.now()
    };
    S.liveTps = S.last.tps;
  }

  /* ------------------------------------------------------------ fetch hook */

  const decoder = new TextDecoder('utf-8');
  let hooked = false;
  const origFetch = window.fetch;
  const origES = window.EventSource;
  const origXhrOpen = XMLHttpRequest.prototype.open;

  function looksStreaming(ct) {
    return /event-stream|x-ndjson|ndjson|stream|octet-stream/i.test(ct || '');
  }

  function isApiUrl(url) {
    if (!url) return false;
    const s = String(url);
    if (/\.(js|css|png|jpg|svg|woff2?|ico|map)(\?|$)/i.test(s)) return false;
    return /\/acp|\/chat|\/conversation|\/thread|completion|generate|message|stream|\/v\d\//i.test(s);
  }

  function hookFetch() {
    if (hooked) return;
    hooked = true;

    // 1) fetch（主路径：桌面端对话走 fetch + SSE）
    window.fetch = function (input, init) {
      const p = origFetch.apply(this, arguments);
      try {
        const url = typeof input === 'string' ? input : (input && input.url) || '';
        if (!isApiUrl(url)) return p;
        p.then((res) => {
          try {
            const ct = res.headers && res.headers.get('content-type');
            if (!res.ok || !res.body || !looksStreaming(ct)) return;
            // 记下请求时刻，用来算 TTFT（首字延迟）
            if (S.phase !== 'streaming' || now() - S.lastDeltaAt > 1500) S.reqStart = now();
            const clone = res.clone();
            pump(clone.body.getReader());
          } catch (e) { /* ignore */ }
        }).catch(() => {});
      } catch (e) { /* ignore */ }
      return p;
    };

    // 2) EventSource
    const OrigES = origES;
    if (OrigES) {
      const Wrapped = function (url, conf) {
        const es = new OrigES(url, conf);
        try {
          if (isApiUrl(url)) es.addEventListener('message', (ev) => {
            try { const o = JSON.parse(ev.data); consume(o); } catch (e) {}
          });
        } catch (e) {}
        return es;
      };
      Wrapped.prototype = OrigES.prototype;
      ['CONNECTING', 'OPEN', 'CLOSED'].forEach((k) => { try { Wrapped[k] = OrigES[k]; } catch (e) {} });
      window.EventSource = Wrapped;
    }

    // 3) XHR（兜底，万一某处用 XMLHttpRequest 拉流）
    const OrigOpen = origXhrOpen;
    XMLHttpRequest.prototype.open = function (method, url) {
      try {
        this.__wbrbUrl = String(url || '');
        this.__wbrbSeen = 0;
        this.addEventListener('progress', () => {
          try {
            if (!isApiUrl(this.__wbrbUrl)) return;
            const txt = this.responseType === '' || this.responseType === 'text' ? this.responseText : '';
            if (!txt || txt.length <= this.__wbrbSeen) return;
            const slice = txt.slice(this.__wbrbSeen);
            this.__wbrbSeen = txt.length;
            handleLines(slice);
          } catch (e) {}
        });
      } catch (e) {}
      return OrigOpen.apply(this, arguments);
    };
  }

  // 把流复制一份出来扫，原流不受影响
  function pump(reader) {
    let buf = '';
    const loop = () => {
      reader.read().then(({ done, value }) => {
        if (done) return;
        try {
          buf += decoder.decode(value, { stream: true });
          // 按行切，最后一段留到下次
          let cut = buf.lastIndexOf('\n');
          if (cut >= 0) {
            const chunk = buf.slice(0, cut + 1);
            buf = buf.slice(cut + 1);
            handleLines(chunk);
          }
          if (buf.length > 8192) { handleLines(buf); buf = ''; } // 单行超长兜底
        } catch (e) { /* ignore */ }
        loop();
      }).catch(() => {});
    };
    loop();
  }

  function handleLines(text) {
    const lines = text.split('\n');
    for (const line of lines) {
      const s = line.trim();
      if (!s) continue;
      let payload = null;
      if (s.startsWith('data:')) payload = s.slice(5).trim();
      else if (s.startsWith('{') || s.startsWith('[')) payload = s; // ndjson
      if (!payload || payload === '[DONE]') continue;
      let obj;
      try { obj = JSON.parse(payload); } catch (e) { continue; }
      consume(obj);
    }
  }

  function consume(obj) {
    const out = { texts: new Set(), usage: {}, model: '' };
    scanPayload(obj, out, 0);
    if (out.model) S.model = out.model;

    // 同一个 payload 内，同一段文本可能出现在多个层级，去重后逐段消化
    for (const t of out.texts) ingestText(t);

    const u = out.usage;
    if (Object.keys(u).length) {
      if (u.prompt !== undefined) S.prompt = u.prompt;
      if (u.completion !== undefined) S.completion = u.completion;
      if (u.hit !== undefined) S.hit = u.hit;
      if (u.miss !== undefined) S.miss = u.miss;
      if (u.write !== undefined) S.write = u.write;
      // usage 出现通常意味着本轮结束
      if (S.phase === 'streaming' && (u.completion !== undefined || u.hit !== undefined)) {
        S.lastDeltaAt = Math.max(S.lastDeltaAt, now());
        finalizeTurn();
      } else if (S.phase === 'idle') {
        // 有可能是历史消息的 usage（打开旧会话），只在没有 last 时采纳
        if (!S.last) {
          const hit = S.hit, miss = S.miss || (S.prompt > S.hit ? S.prompt - S.hit : 0);
          if (hit && hit + miss > 0) S.hitRate = hit / (hit + miss);
        }
      }
    }
  }

  /* ------------------------------------------------------------------ 视图 */

  let host = null, root = null, elRate = null, elCache = null, elTok = null, elTtft = null;
  let rafId = 0, lastPaint = 0, lastLocate = 0, anchorRect = null, observer = null;

  const CSS = `
  .wb-ratebar{position:fixed;display:flex;align-items:center;justify-content:flex-end;gap:7px;
    width:max-content;max-width:calc(100vw - 32px);
    font-size:var(--wbrb-fs,12px);line-height:1;letter-spacing:.01em;
    font-variant-numeric:tabular-nums;color:var(--wb-color-text-tertiary,#00000059);
    pointer-events:auto;user-select:none;white-space:nowrap;z-index:2147483000;
    transition:opacity .18s ease;font-family:inherit;font-weight:400}
  .wb-ratebar--hidden{opacity:0;pointer-events:none}
  .wb-ratebar--idle{opacity:.9}
  .wb-ratebar__seg{display:inline-flex;align-items:center;gap:4px}
  .wb-ratebar__unit{opacity:.62}
  .wb-ratebar__dot{width:5px;height:5px;border-radius:50%;background:currentColor;
    opacity:.35;flex:none}
  .wb-ratebar--idle .wb-ratebar__dot{display:none}
  .wb-ratebar--streaming .wb-ratebar__dot{opacity:1;animation:wbrb-pulse 1.15s ease-in-out infinite}
  @keyframes wbrb-pulse{0%,100%{opacity:.25;transform:scale(.85)}50%{opacity:1;transform:scale(1.15)}}
  .wb-ratebar__sep{opacity:.35;flex:none}
  .wb-ratebar__num{font-weight:500;color:var(--wb-color-text-secondary,#0000008a)}
  .wb-ratebar--streaming .wb-ratebar__num{color:var(--wb-color-text-primary,#000000d9)}
  .wb-ratebar__warm{color:inherit}
  .wb-ratebar__good{color:inherit}
  .wb-ratebar__stale{opacity:.5}
  .wb-ratebar--color .wb-ratebar__warm{color:#b45309}
  .wb-ratebar--color .wb-ratebar__good{color:#0d9f6e}
  @media (prefers-color-scheme:dark){
    .wb-ratebar--color .wb-ratebar__warm{color:#fbbf24}
    .wb-ratebar--color .wb-ratebar__good{color:#34d399}
  }`;

  function ensureStyle() {
    if (document.getElementById('wb-ratebar-style')) return;
    const st = document.createElement('style');
    st.id = 'wb-ratebar-style';
    st.textContent = CSS;
    document.head.appendChild(st);
  }

  function build() {
    ensureStyle();
    root = document.createElement('div');
    root.className = 'wb-ratebar wb-ratebar--hidden';
    root.id = 'wb-ratebar';
    root.title = 'WorkBuddy 速率条';
    root.innerHTML = [
      '<span class="wb-ratebar__seg"><i class="wb-ratebar__dot"></i>',
      '<span class="wb-ratebar__num" data-k="rate">—</span>',
      '<span data-k="unit" class="wb-ratebar__unit">tok/s</span></span>',
      '<span class="wb-ratebar__sep" data-k="sep1">·</span>',
      '<span class="wb-ratebar__seg" data-k="cachewrap">缓存 <span class="wb-ratebar__num" data-k="cache">—</span></span>',
      '<span class="wb-ratebar__sep" data-k="sep2">·</span>',
      '<span class="wb-ratebar__seg" data-k="tokwrap"><span data-k="tok">—</span></span>',
      '<span class="wb-ratebar__sep" data-k="sep3">·</span>',
      '<span class="wb-ratebar__seg" data-k="ttftwrap">首字 <span class="wb-ratebar__num" data-k="ttft">—</span></span>'
    ].join('');
    document.body.appendChild(root);

    const q = (k) => root.querySelector('[data-k="' + k + '"]');
    elRate = q('rate'); elCache = q('cache'); elTok = q('tok'); elTtft = q('ttft');

    root.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      // 右键切换位置：auto → composer → bottom-right
      const order = ['auto', 'composer', 'bottom-right'];
      CFG.pos = order[(order.indexOf(CFG.pos) + 1) % order.length];
      try { localStorage.setItem(STORE_KEY, JSON.stringify(CFG)); } catch (e2) {}
      lastLocate = 0;
      flash();
    });
    root.addEventListener('click', () => {
      CFG.showTokens = !CFG.showTokens;
      CFG.showTtft = CFG.showTokens;
      try { localStorage.setItem(STORE_KEY, JSON.stringify(CFG)); } catch (e) {}
      paint(true);
    });
  }

  let flashTimer = 0;
  function flash() {
    if (!root) return;
    root.classList.remove('wb-ratebar--hidden');
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => paint(true), 1200);
  }

  /* --------------------------------------------------------------- 定位 */

  function findComposerRect() {
    const cands = [];
    for (const el of document.querySelectorAll('textarea, [contenteditable="true"], [contenteditable=""]')) {
      if (!isVisible(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 240 || r.height < 18) continue;
      cands.push({ el, r, area: r.width * Math.min(r.height, 400) });
    }
    if (!cands.length) return null;
    // 取"最靠底部且够宽"的那个
    cands.sort((a, b) => (b.r.bottom - a.r.bottom) || (b.r.width - a.r.width));
    let node = cands[0].el;
    let best = null;
    for (let i = 0; i < 12 && node && node !== document.body; i++) {
      const r = node.getBoundingClientRect();
      if (r.width > 240 && r.height > 40 && r.height < 420) best = r;
      const st = getComputedStyle(node);
      const radius = parseFloat(st.borderTopLeftRadius) || 0;
      if (radius >= 8 && r.height < 420) return r; // 圆角卡片 = 输入框外壳
      node = node.parentElement;
    }
    return best;
  }

  function locate() {
    const vw = window.innerWidth, vh = window.innerHeight;

    // 1) 首页：直接挂在 .wb-home-route 里，与那句提示同一行（最原生）
    if (CFG.pos === 'auto' || CFG.pos === 'home') {
      const home = document.querySelector('.wb-home-route');
      if (home && isVisible(home)) {
        const rect = home.getBoundingClientRect();
        anchorRect = rect;
        return { mode: 'home', rect };
      }
    }
    // 2) 输入框：贴在外壳下沿、右对齐（与底部那行小字同一条基线）
    if (CFG.pos !== 'bottom-right') {
      const cr = findComposerRect();
      if (cr && cr.width > 200) {
        anchorRect = cr;
        return { mode: 'composer', rect: cr };
      }
    }
    // 3) 兜底：只有在显式配置 bottom-right 时才贴窗口角
    //    （auto 模式下找不到输入框就静默隐藏，避免在设置页/内嵌网页里乱冒出来）
    if (CFG.pos !== 'bottom-right') return null;
    anchorRect = null;
    return {
      mode: 'bottom',
      rect: { left: 0, right: vw, top: vh - 24, bottom: vh, width: vw, height: 24 }
    };
  }

  function applyPosition(loc) {
    if (!root) return;
    const h = root.offsetHeight || 16;
    if (loc.mode === 'home') {
      root.style.top = 'auto';
      root.style.bottom = Math.max(6, window.innerHeight - loc.rect.bottom + 11) + 'px';
      root.style.right = Math.max(14, window.innerWidth - loc.rect.right + 18) + 'px';
      root.style.left = 'auto';
    } else if (loc.mode === 'composer') {
      // 贴在输入框下沿之外、与右边缘对齐 —— 落在底部那句提示所在的那一行
      const r = loc.rect;
      const bottom = Math.max(4, window.innerHeight - r.bottom - 13);
      root.style.top = 'auto';
      root.style.bottom = bottom + 'px';
      root.style.right = Math.max(14, window.innerWidth - r.right + 4) + 'px';
      root.style.left = 'auto';
    } else {
      root.style.top = 'auto';
      root.style.bottom = '6px';
      root.style.right = '16px';
      root.style.left = 'auto';
    }
  }

  /* ---------------------------------------------------------------- 渲染 */

  function paint(force) {
    if (!root) return;
    if (!CFG.enabled) { root.classList.add('wb-ratebar--hidden'); return; }

    const loc = locate();
    if (!loc) { root.classList.add('wb-ratebar--hidden'); return; }
    applyPosition(loc);

    const streaming = S.phase === 'streaming';
    const shown = streaming ? null : (CFG.idleKeep ? S.last : null);

    if (!streaming && !shown) { root.classList.add('wb-ratebar--hidden'); return; }
    root.classList.remove('wb-ratebar--hidden');
    root.classList.toggle('wb-ratebar--streaming', streaming);
    root.classList.toggle('wb-ratebar--color', !!CFG.colorize);
    root.classList.toggle('wb-ratebar--idle', !streaming);

    // 速率
    let tps = 0, ttft = 0, hitRate = null, prompt = 0, completion = 0;
    if (streaming) {
      // 实时速率 = 最近 1.2s 窗口内的 token / 窗口时长
      // （用"自本轮开始"求平均在开头会飙出几百 tok/s 的假峰值，滑窗更接近真实解码速度）
      const t = now();
      const win = 1200;
      while (S.recent.length && t - S.recent[0].t > win) S.recent.shift();
      let sum = 0;
      for (const x of S.recent) sum += x.tok;
      const span = S.recent.length ? Math.max(0.45, (t - S.recent[0].t) / 1000) : 1;
      let raw = sum / span;
      if (S.completion > 0) {
        // 拿到权威 completion 上限后，避免估算飘高
        const gen = Math.max(0.3, (t - (S.firstTokenAt || S.turnStart)) / 1000);
        raw = Math.min(raw, (S.completion / gen) * 1.6);
      }
      S.liveTps = S.liveTps ? S.liveTps * 0.65 + raw * 0.35 : raw;
      tps = S.liveTps;
      ttft = S.ttft;
      const miss = S.miss || (S.prompt > S.hit ? S.prompt - S.hit : 0);
      hitRate = (S.hit > 0 && S.hit + miss > 0) ? S.hit / (S.hit + miss) : null;
      prompt = S.prompt; completion = S.completion || S.chars * calib;
    } else if (shown) {
      tps = shown.tps; ttft = shown.ttft; hitRate = shown.rate;
      prompt = shown.prompt; completion = shown.completion;
    }

    elRate.textContent = tps >= 100 ? String(Math.round(tps)) : tps.toFixed(1);

    // 缓存命中率
    let staleCache = false;
    if (hitRate === null && streaming && S.last && S.last.rate) {
      hitRate = S.last.rate; staleCache = true;   // 本轮 usage 还没到，先挂着上一轮
    }
    const wrapCache = root.querySelector('[data-k="cachewrap"]');
    const sep1 = root.querySelector('[data-k="sep1"]');
    if (CFG.showCache && hitRate !== null && hitRate > 0) {
      elCache.textContent = Math.round(hitRate * 100) + '%';
      elCache.classList.toggle('wb-ratebar__stale', staleCache);
      elCache.classList.toggle('wb-ratebar__good', !staleCache && hitRate >= 0.85);
      elCache.classList.toggle('wb-ratebar__warm', !staleCache && hitRate < 0.5);
      wrapCache.style.display = '';
      sep1.style.display = '';
    } else {
      wrapCache.style.display = 'none';
      sep1.style.display = 'none';
    }

    // token 数
    const wrapTok = root.querySelector('[data-k="tokwrap"]');
    const sep2 = root.querySelector('[data-k="sep2"]');
    if (CFG.showTokens && (prompt || completion)) {
      elTok.innerHTML = '↑<span class="wb-ratebar__num">' + fmtTokens(prompt) +
        '</span> ↓<span class="wb-ratebar__num">' + fmtTokens(completion) + '</span>';
      wrapTok.style.display = '';
      sep2.style.display = '';
    } else {
      wrapTok.style.display = 'none';
      sep2.style.display = 'none';
    }

    // TTFT
    const wrapTtft = root.querySelector('[data-k="ttftwrap"]');
    const sep3 = root.querySelector('[data-k="sep3"]');
    if (CFG.showTtft && ttft > 0) {
      elTtft.textContent = (ttft / 1000).toFixed(1) + 's';
      wrapTtft.style.display = '';
      sep3.style.display = wrapTok.style.display === 'none' ? 'none' : '';
    } else {
      wrapTtft.style.display = 'none';
      sep3.style.display = 'none';
    }

    // 原生 tooltip（多行）
    const lines = [
      '速率 ' + (streaming ? '（生成中）' : '（上一轮）') + '：' + tps.toFixed(1) + ' tok/s',
      '缓存命中：' + (hitRate === null ? '未知' : Math.round(hitRate * 100) + '%'
        + '（命中 ' + fmtTokens(S.hit) + ' / 未命中 ' + fmtTokens(S.miss || (S.prompt - S.hit)) + '）'),
      '上行 ' + fmtTokens(prompt) + ' tok · 下行 ' + fmtTokens(completion) + ' tok',
      '首字 ' + (ttft ? (ttft / 1000).toFixed(2) + 's' : '—') + ' · 本轮 ' +
        (streaming ? ((now() - S.turnStart) / 1000).toFixed(1) : (shown ? shown.dur.toFixed(1) : '—')) + 's',
      S.model ? '模型 ' + S.model : '',
      '',
      '点击：显示/隐藏 token 明细 · 右键：切换吸附位置'
    ].filter(Boolean);
    root.title = lines.join('\n');
  }

  /* --------------------------------------------------------------- 循环 */

  function loop() {
    const t = now();
    // 生成中 20Hz，空闲 2Hz
    const interval = S.phase === 'streaming' ? 50 : 500;
    if (t - lastPaint >= interval) {
      lastPaint = t;
      try { paint(); } catch (e) { /* ignore */ }
    }
    rafId = requestAnimationFrame(loop);
  }

  function onResize() { lastLocate = 0; try { paint(); } catch (e) {} }

  /* ------------------------------------------------------------ 生命周期 */

  function destroy() {
    cancelAnimationFrame(rafId);
    rafId = 0;
    window.removeEventListener('resize', onResize);
    document.removeEventListener('scroll', onResize, true);
    if (observer) { try { observer.disconnect(); } catch (e) {} observer = null; }
    if (root && root.parentNode) root.parentNode.removeChild(root);
    const st = document.getElementById('wb-ratebar-style');
    if (st) st.remove();
    root = null; host = null;
    hooked = false;
    // 彻底还原被 hook 的原生接口，避免重复注入后层层套娃
    try { window.fetch = origFetch; } catch (e) {}
    try { if (origES) window.EventSource = origES; } catch (e) {}
    try { XMLHttpRequest.prototype.open = origXhrOpen; } catch (e) {}
  }

  function remount() {
    try { destroy(); } catch (e) {}
    boot();
  }

  function boot() {
    try {
      hookFetch();
      build();
      window.addEventListener('resize', onResize);
      document.addEventListener('scroll', onResize, true);
      // 路由/组件重渲染后重新定位
      observer = new MutationObserver(() => { lastLocate = 0; });
      observer.observe(document.body, { childList: true, subtree: true });
      rafId = requestAnimationFrame(loop);
      console.log(TAG, 'v' + VERSION + ' mounted');
    } catch (e) {
      console.warn(TAG, 'mount failed', e);
    }
  }

  // 对外接口（调试用）
  window.__wbRateBar = {
    version: VERSION,
    get state() { return JSON.parse(JSON.stringify({
      phase: S.phase, chars: S.chars, liveTps: S.liveTps, calib,
      prompt: S.prompt, completion: S.completion, hit: S.hit, miss: S.miss,
      hitRate: S.hitRate, ttft: S.ttft, model: S.model,
      last: S.last, sessTurns: S.sessTurns, sessTokens: S.sessTokens,
      mounted: !!root, cfg: CFG
    })); },
    cfg: (patch) => {
      CFG = Object.assign({}, CFG, patch || {});
      try { localStorage.setItem(STORE_KEY, JSON.stringify(CFG)); } catch (e) {}
      paint(true);
      return CFG;
    },
    // 手动喂 SSE 文本（自测/调试用）
    feed: (text) => { handleLines(text); paint(true); return S.chars; },
    remount, destroy
  };

  boot();
})();
