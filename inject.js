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

  const VERSION = '1.2.0';
  // 构建指纹：由 agent.mjs 注入时替换成源码 hash。
  // 这样只要源码有任何改动，页面里的旧实例就会被自动替换，不用手动升版本号。
  const BUILD = '__WBRB_BUILD__';
  const TAG = '[wb-ratebar]';
  const STORE_KEY = 'wb-ratebar:cfg';
  const CAL_KEY = 'wb-ratebar:calib';
  const SESS_KEY = 'wb-ratebar:sess';   // 每个会话的累计账（换会话/重启后能接上）
  const LASTCONV_KEY = 'wb-ratebar:lastconv'; // 最后活跃的会话 id（重启后据此恢复展示）

  // 同版本同构建已注入 → 只重新挂载，不重复 hook
  if (window.__wbRateBar && window.__wbRateBar.version === VERSION && window.__wbRateBar.build === BUILD) {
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
    // 会话累计（跨轮；换会话即归零/换成本会话自己的账）
    // 速率口径按"会话"算：本轮生成 token / 本次会话所有轮次的生成耗时之和。
    // 这样第一条消息就是那一轮的速率，聊到第 10 轮就是这 10 轮的算术平均。
    sessId: '',
    sessTurns: 0, sessHitTurns: 0, sessTokens: 0,
    sessOut: 0,      // 会话内累计输出 token
    sessGenMs: 0,    // 会话内累计生成时长（首字→末字，不含排队/思考停顿）
    sessIn: 0,       // 会话内累计输入 token
    sessHit: 0, sessMiss: 0,
    sessSnap: null,  // 本会话的上一轮快照（按会话各存一份，切走再切回来还能显示）
    sessF0: '', sessFn: ''   // 会话首轮/末轮的用量指纹（用来识别历史回放）
  };

  // 字符→token 的标定系数：每轮拿到权威 usage 后回填，减少估算误差
  let calib = (() => {
    const v = Number(localStorage.getItem(CAL_KEY));
    return Number.isFinite(v) && v > 0.05 && v < 3 ? v : 0.62; // 0.62 tok/字 ≈ 中文 1.7 字/token
  })();

  /* ------------------------------------------------------------ 会话账本 */
  // 速率是"会话级"指标：同一个会话里所有轮次的输出 token 总量 / 生成耗时总量。
  // 换会话（conversationId 变了）就换一本账，新会话从 0 开始。
  // 顺便按 conversationId 落盘，切回旧会话时能立刻显示它自己的均值。

  let sessMap = (() => {
    try {
      const o = JSON.parse(localStorage.getItem(SESS_KEY) || '{}');
      return o && typeof o === 'object' ? o : {};
    } catch (e) { return {}; }
  })();

  function saveSessMap() {
    try { localStorage.setItem(SESS_KEY, JSON.stringify(sessMap)); } catch (e) { /* ignore */ }
  }

  function flushSession() {
    if (!S.sessId) return;
    const snap = S.sessSnap;
    sessMap[S.sessId] = {
      out: S.sessOut, gen: S.sessGenMs, turns: S.sessTurns,
      in: S.sessIn, hit: S.sessHit, miss: S.sessMiss, at: Date.now(),
      f0: S.sessF0, fn: S.sessFn,
      snap: snap ? {
        turnTps: snap.turnTps, sessTps: snap.sessTps, tps: snap.tps,
        tokens: snap.tokens, ttft: snap.ttft, dur: snap.dur,
        prompt: snap.prompt, completion: snap.completion,
        hit: snap.hit, miss: snap.miss, rate: snap.rate, at: snap.at
      } : null
    };
    try { localStorage.setItem(LASTCONV_KEY, S.sessId); } catch (e) { /* ignore */ }
    const keys = Object.keys(sessMap);
    if (keys.length > 40) {
      keys.sort((a, b) => ((sessMap[b] && sessMap[b].at) || 0) - ((sessMap[a] && sessMap[a].at) || 0));
      for (const k of keys.slice(40)) delete sessMap[k];
    }
    saveSessMap();
  }

  // 重启/重载后的恢复：把最后活跃会话的账和上一轮快照接回来，
  // 免得刚开应用那会儿条是空的（这也是之前"重启后啥都没显示"的一半原因）。
  function restoreLastSession() {
    let id = '';
    try { id = localStorage.getItem(LASTCONV_KEY) || ''; } catch (e) { /* ignore */ }
    const r = id ? sessMap[id] : null;
    if (!r || !(Number(r.turns) > 0)) return;
    if (Date.now() - (Number(r.at) || 0) > 12 * 3600 * 1000) return;   // 超过 12h 就不拿旧数字充数
    S.sessId = id;
    S.sessOut = Number(r.out) || 0;
    S.sessGenMs = Number(r.gen) || 0;
    S.sessTurns = Number(r.turns) || 0;
    S.sessIn = Number(r.in) || 0;
    S.sessHit = Number(r.hit) || 0;
    S.sessMiss = Number(r.miss) || 0;
    S.sessF0 = r.f0 || ''; S.sessFn = r.fn || '';
    const sessTps = S.sessGenMs > 120 ? S.sessOut / (S.sessGenMs / 1000) : 0;
    // 没有最后一轮快照时，用会话账本合成一条，至少让条上有数可显示
    S.sessSnap = r.snap ? Object.assign({}, r.snap, { sessTps, restored: true }) : {
      tps: sessTps, turnTps: sessTps, sessTps,
      tokens: 0, ttft: 0, dur: 0, prompt: 0, completion: 0,
      hit: S.sessHit, miss: S.sessMiss,
      rate: (S.sessHit > 0 && S.sessHit + S.sessMiss > 0) ? S.sessHit / (S.sessHit + S.sessMiss) : null,
      at: Number(r.at) || Date.now(), restored: true
    };
    S.last = Object.assign({}, S.sessSnap);
  }

  // 切到某个会话：先存旧账，再读新账；属于别的会话的"上一轮"快照要清掉
  function bindSession(id) {
    if (!id || typeof id !== 'string' || S.sessId === id) return;
    flushSession();
    S.sessId = id;
    const r = sessMap[id] || {};
    S.sessOut = Number(r.out) || 0;
    S.sessGenMs = Number(r.gen) || 0;
    S.sessTurns = Number(r.turns) || 0;
    S.sessIn = Number(r.in) || 0;
    S.sessHit = Number(r.hit) || 0;
    S.sessMiss = Number(r.miss) || 0;
    S.sessF0 = r.f0 || ''; S.sessFn = r.fn || '';
    S.sessSnap = r.snap ? Object.assign({}, r.snap) : null;
    S.last = S.sessSnap ? Object.assign({}, S.sessSnap) : null;
    lastPaint = 0;
    if (!D.convIds.includes(id) && D.convIds.length < 5) D.convIds.push(id.slice(0, 8));
  }

  // 会话均值：已完成的轮次 + 正在生成这一轮的实时增量
  function curTurnTokens() {
    if (S.completion > 0) return S.completion;
    return S.chars * calib;
  }

  function sessionAvgTps() {
    let out = S.sessOut, genMs = S.sessGenMs;
    if (S.phase === 'streaming') {
      out += curTurnTokens();
      genMs += Math.max(0, (S.lastDeltaAt || now()) - (S.firstTokenAt || S.turnStart));
    }
    if (genMs < 120) return S.sessOut > 0 ? 0 : 0;
    return out / (genMs / 1000);
  }

  // 本轮内已生成 token / 本轮已生成时长（工具提示里展示，不做滑窗）
  function turnTps() {
    if (S.phase !== 'streaming') return S.last ? S.last.turnTps || S.last.tps : 0;
    const gen = Math.max(0.35, ((S.lastDeltaAt || now()) - (S.firstTokenAt || S.turnStart)) / 1000);
    return curTurnTokens() / gen;
  }

  // 会话级缓存命中率：命中 token 总量 / 命中+未命中总量
  function sessionCacheRate() {
    const hit = S.sessHit, miss = S.sessMiss;
    if (!(hit > 0) || hit + miss <= 0) return null;
    return hit / (hit + miss);
  }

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

  // ACP（WorkBuddy 桌面端实际用的协议）里的用量字段是 camelCase：
  //   { totalTokens, inputTokens, outputTokens, thoughtTokens, cachedReadTokens, cachedWriteTokens }
  // 注意 cachedReadTokens 的词干是 "cached"，老规则 cache[_-]?read 匹配不到，这里补上。
  const USAGE_RULES = [
    [/(^|_)prompt_tokens$|^promptTokens$/i, 'prompt'],
    [/(^|_)input_tokens$|^inputTokens$/i, 'prompt'],
    [/(^|_)completion_tokens$|^completionTokens$/i, 'completion'],
    [/(^|_)output_tokens$|^outputTokens$/i, 'completion'],
    [/cach(?:ed|e)[_-]?(?:read|hit)|promptCacheHitTokens|cached_tokens|cachedTokens/i, 'hit'],
    [/cach(?:ed|e)[_-]?miss|promptCacheMissTokens/i, 'miss'],
    [/cach(?:ed|e)[_-]?(?:write|creation)|promptCacheWrite/i, 'write']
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

  /* ------------------------------------------------------------- ACP 解析 */
  // WorkBuddy 桌面端的对话不走 HTTP SSE，走的是本地 WebSocket RPC（ACP / JSON-RPC 2.0）：
  //   通知 { method:"session/update", params:{ sessionId, update:{ sessionUpdate:"agent_message_chunk",
  //          content:{ type:"text", text:"..." } } } }
  //   终态 { id, result:{ stopReason, usage:{ inputTokens, outputTokens, cachedReadTokens, ... } } }
  // 工具调用的 content 绝不能算进正文，否则字数虚高、tok/s 会飙。
  const ACP_TEXT_UPDATES = new Set(['agent_message_chunk', 'agent_thought_chunk']);

  function blockText(c) {
    if (!c) return '';
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) {
      let s = '';
      for (const it of c) s += blockText(it);
      return s;
    }
    if (typeof c === 'object') {
      if (typeof c.text === 'string') return c.text;
      if (typeof c.content === 'string') return c.content;
    }
    return '';
  }

  // 真实链路里帧可能被包在 {type,data}/{payload} 里，所以递归找而不是死认某条路径
  function pickUpdate(obj, depth) {
    depth = depth || 0;
    if (!obj || typeof obj !== 'object' || depth > 6) return null;
    if (typeof obj.sessionUpdate === 'string') return obj;
    for (const k of Object.keys(obj)) {
      const v = obj[k];
      if (v && typeof v === 'object') {
        const r = pickUpdate(v, depth + 1);
        if (r) return r;
      }
    }
    return null;
  }

  function findUsage(obj, depth) {
    if (!obj || typeof obj !== 'object' || depth > 6) return null;
    const cand = obj.usage;
    if (cand && typeof cand === 'object' && !Array.isArray(cand)) {
      // 判定"这是不是一个用量对象"。WorkBuddy 实际给了三套命名：
      //   1) ACP:        inputTokens / outputTokens / cachedReadTokens
      //   2) 统计事件:    totalTokens / contextWindow / byCategory
      //   3) 上游原始:    prompt_cache_hit_tokens / prompt_cache_miss_tokens  ← 缓存率真正的来源
      const keys = ['inputTokens', 'outputTokens', 'prompt_tokens', 'completion_tokens',
        'input_tokens', 'output_tokens', 'cachedReadTokens', 'totalTokens',
        'prompt_cache_hit_tokens', 'prompt_cache_miss_tokens', 'cache_read_input_tokens'];
      for (const k of keys) if (typeof cand[k] === 'number') return cand;
      if (cand.details && typeof cand.details === 'object') {
        for (const k of ['promptCacheHitTokens', 'promptCacheMissTokens']) {
          if (typeof cand.details[k] === 'number') return cand;
        }
      }
    }
    for (const k of Object.keys(obj)) {
      if (k === 'usage') continue;
      const v = obj[k];
      if (v && typeof v === 'object') {
        const r = findUsage(v, depth + 1);
        if (r) return r;
      }
    }
    return null;
  }

  // 缓存命中率的分母。ACP 的 inputTokens 是"输入总量"（含命中），
  // 而 Anthropic 系的 input_tokens 是"未命中部分"，两种语义都兼容。
  function missOf(s) {
    if (s.miss > 0) return s.miss;
    if (s.prompt >= s.hit) return s.prompt - s.hit;
    return s.prompt;
  }

  // 返回 true = 这一帧已被 ACP 规则消化，不再走通用扫描
  function consumeAcp(obj) {
    let claimed = false;

    const up = pickUpdate(obj, 0);
    if (up) {
      claimed = true;
      D.acpFrames++;
      if (ACP_TEXT_UPDATES.has(up.sessionUpdate)) {
        const t = blockText(up.content);
        if (t) ingestText(t);
      } else if (up.sessionUpdate === 'tool_call' || up.sessionUpdate === 'tool_call_update') {
        // 工具调用只表示"还在干活"，刷新活动时间，不动字符数
        if (S.phase === 'streaming') S.lastDeltaAt = Math.max(S.lastDeltaAt, now());
      }
    }

    const usage = findUsage(obj, 0);
    if (usage) {
      claimed = true;
      D.acpFrames++;
      const g = (...names) => {
        for (const n of names) if (typeof usage[n] === 'number') return usage[n];
        return undefined;
      };
      // 上游原始用量挂在 details 下（camelCase），顶层是 snake_case，两套都认
      const det = (usage.details && typeof usage.details === 'object') ? usage.details : {};
      const dg = (...names) => {
        for (const n of names) if (typeof det[n] === 'number') return det[n];
        return undefined;
      };
      const prompt = g('inputTokens', 'prompt_tokens', 'input_tokens');
      const completion = g('outputTokens', 'completion_tokens', 'output_tokens');
      // 命中/未命中都有好几个同义字段，且不同厂商的字段可能恒为 0
      // （DeepSeek 会给 prompt_cache_hit_tokens，而 cache_read_input_tokens 恒 0）。
      // 所以不能"按顺序取第一个数字"，要取同义字段里的最大值。
      const maxOf = (names) => {
        const vals = [];
        for (const n of names) {
          if (typeof usage[n] === 'number') vals.push(usage[n]);
          if (typeof det[n] === 'number') vals.push(det[n]);
        }
        return vals.length ? Math.max.apply(null, vals) : undefined;
      };
      const hit = maxOf(['prompt_cache_hit_tokens', 'cachedReadTokens', 'cache_read_input_tokens', 'promptCacheHitTokens']);
      const miss = maxOf(['prompt_cache_miss_tokens', 'cache_miss_input_tokens', 'promptCacheMissTokens']);
      const write = maxOf(['cachedWriteTokens', 'cache_creation_input_tokens', 'prompt_cache_write_tokens', 'promptCacheWriteTokens']);
      if (prompt !== undefined) S.prompt = prompt;
      if (completion !== undefined) S.completion = completion;
      if (hit !== undefined) S.hit = hit;
      if (miss !== undefined) S.miss = miss;
      if (write !== undefined) S.write = write;

      // 诊断：把这次采纳的 usage 数字字段全记下来（只有键名和数值，不含文本）
      try {
        const nums = (o) => Object.keys(o).filter((k) => typeof o[k] === 'number').map((k) => k + '=' + o[k]).join(',');
        D.lastUsage = nums(usage) + (Object.keys(det).length ? ' | details:' + nums(det) : '');
      } catch (e) { /* ignore */ }

      if (S.phase === 'streaming') {
        S.lastDeltaAt = Math.max(S.lastDeltaAt, now());
        finalizeTurn();
      } else if (!S.last) {
        const miss = missOf(S);
        if (S.hit > 0 && S.hit + miss > 0) S.hitRate = S.hit / (S.hit + miss);
      }
    }
    return claimed;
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
    const fp = (S.prompt || 0) + ':' + (S.completion || 0) + ':' + hit + ':' + miss;

    // 页面重载后渲染层会把整个会话的历史帧重放一遍。重放的第一个"收尾轮"必然
    // 与本会话历史上第一轮的指纹一致 —— 以此判定"这是回放"，把账本重建而不是叠加。
    // 每次页面加载只允许重置一次，避免真的连发两条相同消息时误伤。
    if (D.firstFinalize) {
      D.firstFinalize = false;
      const rec = sessMap[S.sessId];
      if (rec && (Number(rec.turns) > 0) && rec.f0 && rec.f0 === fp) {
        S.sessOut = 0; S.sessGenMs = 0; S.sessTurns = 0;
        S.sessIn = 0; S.sessHit = 0; S.sessMiss = 0;
      }
    }

    S.hitRate = rate;
    S.sessTurns++;
    S.sessF0 = S.sessF0 || fp;
    S.sessFn = fp;
    if (rate !== null && rate > 0.5) S.sessHitTurns++;
    S.sessTokens += (S.prompt || 0) + (S.completion || 0);
    // 会话累计：输出 token 与"真正在生成"的耗时（首字→末字）。
    // 不含首字前排队、也不含工具调用的空档，否则会话越聊均值会被拉得越低。
    S.sessOut += tokens;
    S.sessGenMs += genDur * 1000;
    S.sessIn += S.prompt || 0;
    S.sessHit += hit;
    S.sessMiss += miss;

    S.last = {
      tps: tokens / genDur,
      turnTps: tokens / genDur,
      sessTps: S.sessGenMs > 120 ? S.sessOut / (S.sessGenMs / 1000) : tokens / genDur,
      sessTurns: S.sessTurns,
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
    S.sessSnap = Object.assign({}, S.last);
    flushSession();      // 必须在 S.last 就位之后，落盘的快照才有内容
  }

  /* ------------------------------------------------------------ fetch hook */

  const decoder = new TextDecoder('utf-8');
  let hooked = false;
  const origFetch = window.fetch;
  const origES = window.EventSource;
  const origWS = window.WebSocket;
  const origXhrOpen = XMLHttpRequest.prototype.open;

  // 自检计数器（诊断时能一眼看出到底挂没挂上）
  const D = { fetchPatched: false, fetchRepatch: 0, ws: 0, wsMsg: 0, wsUrls: [], acpFrames: 0, bridge: false, bridgeEvents: 0, lastUsage: '', shapes: [], updates: [], convIds: [], firstFinalize: true };

  // 只记"帧的结构"（键名/方法名/是否有 update 或 usage），不记内容，避免把对话文本留在诊断里
  function noteShape(obj) {
    try {
      const up = pickUpdate(obj, 0);
      if (up) {
        if (D.updates.length < 12) {
          const c = up.content;
          let cs;
          if (c === undefined || c === null) cs = 'none';
          else if (Array.isArray(c)) cs = 'array[' + c.length + ']' + (c[0] && typeof c[0] === 'object' ? '{' + Object.keys(c[0]).join('/') + '}' : '');
          else if (typeof c === 'object') cs = '{' + Object.keys(c).join('/') + '}';
          else cs = typeof c;
          const sig = up.sessionUpdate + ' content=' + cs;
          if (D.updates.indexOf(sig) < 0) D.updates.push(sig);
        }
        return;
      }
      if (D.shapes.length >= 8) return;
      const keys = Object.keys(obj).slice(0, 8).join(',');
      const sig = (obj.method || obj.type || '-') + ' [' + keys + ']' +
        ' update=' + (pickUpdate(obj, 0) ? 'y' : 'n') +
        ' usage=' + (findUsage(obj, 0) ? 'y' : 'n');
      if (D.shapes.indexOf(sig) < 0) D.shapes.push(sig);
    } catch (e) { /* ignore */ }
  }

  function looksStreaming(ct) {
    return /event-stream|x-ndjson|ndjson|stream|octet-stream/i.test(ct || '');
  }

  function isApiUrl(url) {
    if (!url) return false;
    const s = String(url);
    if (/\.(js|css|png|jpg|svg|woff2?|ico|map)(\?|$)/i.test(s)) return false;
    return /\/acp|\/chat|\/conversation|\/thread|completion|generate|message|stream|\/v\d\//i.test(s);
  }

  function attachWs(ws, url) {
    D.ws++;
    if (url && D.wsUrls.length < 8 && D.wsUrls.indexOf(url) < 0) D.wsUrls.push(url);
    try {
      ws.addEventListener('message', (ev) => {
        D.wsMsg++;
        try { handleWsData(ev.data); } catch (e) { /* ignore */ }
      });
    } catch (e) { /* ignore */ }
  }

  // WS 帧可能是单个 JSON（ACP），也可能是 SSE 式多行
  function handleWsData(data) {
    let s = data;
    if (typeof s !== 'string') {
      if (s instanceof ArrayBuffer) s = decoder.decode(new Uint8Array(s));
      else if (s && s.data !== undefined) s = String(s.data);
      else return;
    }
    if (!s) return;
    const c = s.charCodeAt(0);
    if (c === 123 || c === 91) {        // '{' / '['
      try { consume(JSON.parse(s)); return; } catch (e) { /* 落到按行解析 */ }
    }
    handleLines(s);
  }

  // 把任意构造器包一层，保证之后新建的连接都能被监听到
  function wrapWsCtor(Base) {
    const W = function (url, protocols) {
      const ws = protocols === undefined ? new Base(url) : new Base(url, protocols);
      try { attachWs(ws, String(url)); } catch (e) { /* ignore */ }
      return ws;
    };
    try { W.prototype = Base.prototype; } catch (e) { /* ignore */ }
    ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED'].forEach((k) => { try { W[k] = Base[k]; } catch (e) {} });
    try { W.__wbrbWrapped = true; } catch (e) {}
    return W;
  }

  // 真正的数据源：preload 暴露的事件桥。
  //   __wbEventBridge(cb) → cb(channel, payload)
  // 对话流量的 channel 前缀是 wb:conversation:，payload 形如
  //   { conversationId, updates:[{ chunk:{ update:{ sessionUpdate, content } }, patches:[...] }] }
  // 之前只盯 WebSocket / fetch 完全抓不到 —— 桌面端的对话根本不走渲染层的 HTTP 栈。
  function hookEventBridge() {
    const eb = window.__wbEventBridge;
    if (typeof eb !== 'function' || D.bridge) return;
    try {
      const unsub = eb(function (channel, payload) {
        try {
          if (typeof channel !== 'string' || channel.indexOf('wb:conversation:') !== 0) return;
          if (!payload || typeof payload !== 'object') return;
          D.bridgeEvents++;
          // 会话边界：conversationId 变了就是另一本账（新会话、或切到别的历史会话）
          if (typeof payload.conversationId === 'string') bindSession(payload.conversationId);
          consume(payload, true);
        } catch (e) { /* ignore */ }
      });
      if (typeof unsub === 'function') window.__wbrbUnsub = unsub;
      D.bridge = true;
    } catch (e) { /* ignore */ }
  }

  function hookFetch() {
    if (hooked) return;
    hooked = true;

    // 1) fetch —— 包一层，并且守住：页面里的监控 SDK 会在我们之后重新赋值 fetch
    const wrapFetch = (orig) => function (input, init) {
      const p = orig.apply(this, arguments);
      try {
        const url = typeof input === 'string' ? input : (input && input.url) || '';
        if (!isApiUrl(url)) return p;
        p.then((res) => {
          try {
            const ct = res.headers && res.headers.get('content-type');
            if (!res.ok || !res.body || !looksStreaming(ct)) return;
            // 记下请求时刻，用来算 TTFT（首字延迟）
            if (S.phase !== 'streaming' || now() - S.lastDeltaAt > 1500) S.reqStart = now();
            pump(res.clone().body.getReader());
          } catch (e) { /* ignore */ }
        }).catch(() => {});
      } catch (e) { /* ignore */ }
      return p;
    };

    let curFetch = wrapFetch(origFetch || window.fetch);
    try {
      Object.defineProperty(window, 'fetch', {
        configurable: true,
        enumerable: true,
        get() { return curFetch; },
        set(v) {
          curFetch = wrapFetch(typeof v === 'function' ? v : origFetch);
          D.fetchRepatch++;
        }
      });
      D.fetchPatched = true;
    } catch (e) {
      try { window.fetch = curFetch; D.fetchPatched = true; } catch (e2) { /* ignore */ }
    }

    // 2) WebSocket —— WorkBuddy 的对话流就在这条本地 ACP 通道上，这才是真正的数据源
    if (origWS) {
      let curWS = wrapWsCtor(origWS);
      try {
        Object.defineProperty(window, 'WebSocket', {
          configurable: true,
          get() { return curWS; },
          set(v) {
            curWS = (typeof v === 'function' && !v.__wbrbWrapped) ? wrapWsCtor(v) : v;
          }
        });
      } catch (e) {
        try { window.WebSocket = curWS; } catch (e2) { /* ignore */ }
      }
    }

    // 3) EventSource（兜底）
    if (origES) {
      const Wrapped = function (url, conf) {
        const es = new origES(url, conf);
        try {
          if (isApiUrl(url)) es.addEventListener('message', (ev) => {
            try { consume(JSON.parse(ev.data)); } catch (e) { /* ignore */ }
          });
        } catch (e) { /* ignore */ }
        return es;
      };
      Wrapped.prototype = origES.prototype;
      ['CONNECTING', 'OPEN', 'CLOSED'].forEach((k) => { try { Wrapped[k] = origES[k]; } catch (e) {} });
      try { window.EventSource = Wrapped; } catch (e) { /* ignore */ }
    }

    // 4) XHR（兜底，万一某处用 XMLHttpRequest 拉流）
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
          } catch (e) { /* ignore */ }
        });
      } catch (e) { /* ignore */ }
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

  function consume(obj, strict) {
    if (obj && typeof obj === 'object') noteShape(obj);
    // ACP 帧走定向解析：更准，且不会被工具调用输出污染字符数
    if (consumeAcp(obj)) return;
    // 事件桥上的帧只认 ACP 结构。否则 promptDispatched / infoChange 里的
    // 用户输入和会话标题会被当成模型正文，字符数直接算飞。
    if (strict) return;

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
          const hit = S.hit, miss = missOf(S);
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
  /* WorkBuddy 的主题是靠 html 上的 class 切的（light/cb-light/vscode-light），
     不是 prefers-color-scheme，所以这里优先跟着 class 走，媒体查询只作兜底 */
  .dark .wb-ratebar--color .wb-ratebar__warm,
  .cb-dark .wb-ratebar--color .wb-ratebar__warm{color:#fbbf24}
  .dark .wb-ratebar--color .wb-ratebar__good,
  .cb-dark .wb-ratebar--color .wb-ratebar__good{color:#34d399}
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
      '<span data-k="label" class="wb-ratebar__unit">均速</span>',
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
    const sel = 'textarea, [contenteditable="true"], [contenteditable=""], [role="textbox"]';
    for (const el of document.querySelectorAll(sel)) {
      if (!isVisible(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 240 || r.height < 18) continue;
      cands.push({ el, r });
    }
    if (!cands.length) return null;
    // 取"最靠底部且够宽"的那个（对话页在底部，首页在中间）
    cands.sort((a, b) => (b.r.bottom - a.r.bottom) || (b.r.width - a.r.width));
    const t = cands[0];
    const r = t.r;

    // 找输入框外壳（圆角卡片），但必须限制宽度 —— 否则会退化成整块主内容区，
    // 导致条贴到窗口最右边而不是输入框右边缘。
    const maxW = Math.min(window.innerWidth * 0.94, r.width + 180);
    let shell = null;
    let node = t.el.parentElement;
    for (let i = 0; i < 8 && node && node !== document.body; i++) {
      const rr = node.getBoundingClientRect();
      if (rr.width >= r.width && rr.width <= maxW && rr.height > 40 && rr.height < 420) {
        const rad = parseFloat(getComputedStyle(node).borderTopLeftRadius) || 0;
        if (rad >= 8) shell = rr;
      }
      node = node.parentElement;
    }
    if (shell) return shell;

    // 兜底：按卡片内边距外扩输入框自身矩形
    const pad = 12;
    return {
      left: r.left - pad, right: r.right + pad,
      top: r.top - pad, bottom: r.bottom + pad,
      width: r.width + pad * 2, height: r.height + pad * 2
    };
  }

  function locate() {
    const vw = window.innerWidth, vh = window.innerHeight;

    // 只用输入框做基准。
    // 曾经试过挂 .wb-home-route，但那个容器几乎占满整窗，量出来的矩形的右下角
    // 就是窗口右下角，结果条贴到屏幕边、和输入框完全不对齐 —— 已废弃。
    if (CFG.pos !== 'bottom-right') {
      const cr = findComposerRect();
      if (cr && cr.width > 200) {
        anchorRect = cr;
        return { mode: 'composer', rect: cr };
      }
    }
    // 兜底：只有在显式配置 bottom-right 时才贴窗口角
    // （auto 模式下找不到输入框就静默隐藏，避免在设置页/内嵌网页里乱冒出来）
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
      // 横向始终右对齐输入框（落在内容列内，不贴窗口边）
      const r = loc.rect;
      const right = Math.max(14, window.innerWidth - r.right + 4);
      const below = window.innerHeight - r.bottom;   // 输入框下沿到窗口底还剩多少
      // 首页：输入框悬在中间，条落到底部那一行（与"内容由 AI 生成"同基线）；
      // 对话页：输入框贴底，条贴着它下沿，避免压到输入框里的工具栏。
      const bottom = below > 120 ? 6 : Math.max(4, below - 13);
      root.style.top = 'auto';
      root.style.bottom = bottom + 'px';
      root.style.right = right + 'px';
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

    // 速率：会话级平均（DSH 同口径），不是滑窗瞬时值
    let tps = 0, ttft = 0, hitRate = null, prompt = 0, completion = 0;
    if (streaming) {
      tps = sessionAvgTps();
      ttft = S.ttft;
      hitRate = sessionCacheRate();
      prompt = S.prompt; completion = S.completion || S.chars * calib;
    } else if (shown) {
      tps = shown.sessTps || shown.tps;
      ttft = shown.ttft;
      hitRate = sessionCacheRate();
      prompt = shown.prompt; completion = shown.completion;
    }
    if (!(tps > 0) && shown) tps = shown.sessTps || shown.tps;

    elRate.textContent = tps >= 100 ? String(Math.round(tps)) : tps.toFixed(1);

    // 缓存命中率：同样是会话累计（命中 / (命中+未命中)）
    let staleCache = false;
    const wrapCache = root.querySelector('[data-k="cachewrap"]');
    const sep1 = root.querySelector('[data-k="sep1"]');
    if (CFG.showCache && hitRate !== null && hitRate > 0) {
      elCache.textContent = Math.floor(hitRate * 100 + 1e-6) + '%';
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
    const sessTurns = S.sessTurns + (streaming ? 1 : 0);
    const sessAvg = tps;
    const tt = turnTps();
    const lines = [
      '会话均速：' + sessAvg.toFixed(1) + ' tok/s（本次会话 ' + sessTurns + ' 轮累计）',
      '本轮：' + (tt ? tt.toFixed(1) + ' tok/s' : '—') +
        (S.last && !streaming ? ' · 上一轮 ' + (S.last.turnTps || S.last.tps).toFixed(1) + ' tok/s' : ''),
      '缓存命中：' + (hitRate === null ? '未知' : Math.floor(hitRate * 100 + 1e-6) + '%'
        + '（命中 ' + fmtTokens(S.sessHit) + ' / 未命中 ' + fmtTokens(S.sessMiss) + '，会话累计）'),
      '会话累计：输出 ' + fmtTokens(S.sessOut) + ' tok · 生成 ' + (S.sessGenMs / 1000).toFixed(1) + 's',
      '本轮：上行 ' + fmtTokens(prompt) + ' tok · 下行 ' + fmtTokens(completion) + ' tok',
      '首字 ' + (ttft ? (ttft / 1000).toFixed(2) + 's' : '—') + ' · 本轮耗时 ' +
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
    // preload 的事件桥万一还没挂上，这里自动补（document_start 注入时可能早于它）
    if (!D.bridge && typeof window.__wbEventBridge === 'function') {
      try { hookEventBridge(); } catch (e) { /* ignore */ }
    }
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
    D.bridge = false;
    try { if (typeof window.__wbrbUnsub === 'function') window.__wbrbUnsub(); } catch (e) {}
    window.__wbrbUnsub = null;
    // 彻底还原被 hook 的原生接口，避免重复注入后层层套娃
    // （注意必须用 defineProperty 覆盖数据属性，否则会被 setter 守卫再包一层）
    const restore = (name, val) => {
      try {
        Object.defineProperty(window, name, { configurable: true, writable: true, enumerable: true, value: val });
      } catch (e) { /* ignore */ }
    };
    restore('fetch', origFetch);
    restore('WebSocket', origWS);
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
      hookEventBridge();
      D.firstFinalize = true;   // 本次页面加载的第一次收尾，用来识别历史回放
      restoreLastSession();
      if (!document.body) {
        // 从 document_start 注入时 body 还不存在，等 DOM 就绪再挂视图（采集先跑起来）
        document.addEventListener('DOMContentLoaded', () => { try { boot(); } catch (e) { /* ignore */ } }, { once: true });
        return;
      }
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
    build: BUILD,
    get state() { return JSON.parse(JSON.stringify({
      phase: S.phase, chars: S.chars, liveTps: S.liveTps, calib,
      prompt: S.prompt, completion: S.completion, hit: S.hit, miss: S.miss,
      hitRate: S.hitRate, ttft: S.ttft, model: S.model,
      last: S.last, sessTurns: S.sessTurns, sessTokens: S.sessTokens,
      sess: {
        id: S.sessId, out: S.sessOut, genMs: S.sessGenMs, inTok: S.sessIn,
        hit: S.sessHit, miss: S.sessMiss, avgTps: sessionAvgTps(), turnTps: turnTps()
      },
      mounted: !!root, cfg: CFG,
      diag: {
        fetchPatched: D.fetchPatched, fetchRepatch: D.fetchRepatch,
        ws: D.ws, wsMsg: D.wsMsg, wsUrls: D.wsUrls.slice(),
        bridge: D.bridge, bridgeEvents: D.bridgeEvents, lastUsage: D.lastUsage,
        acpFrames: D.acpFrames, shapes: D.shapes.slice(), updates: D.updates.slice()
      }
    })); },
    cfg: (patch) => {
      CFG = Object.assign({}, CFG, patch || {});
      try { localStorage.setItem(STORE_KEY, JSON.stringify(CFG)); } catch (e) {}
      paint(true);
      return CFG;
    },
    // 手动喂数据（自测/调试用）：字符串按 SSE/NDJSON 解析，对象直接走 ACP 解析
    feed: (x) => {
      if (x && typeof x === 'object') consume(x);
      else handleLines(String(x));
      paint(true);
      return S.chars;
    },
    remount, destroy
  };

  boot();
})();
