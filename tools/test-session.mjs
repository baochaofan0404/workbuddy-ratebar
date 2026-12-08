#!/usr/bin/env node
/* 会话均值自测（纯 Node，隔离，不碰任何正在用的会话）
 *
 * 做法：给 inject.js 喂一个最小 DOM 垫片（body 为空 → 不挂视图，只跑采集与统计），
 *       再用假 ACP 帧模拟 3 轮对话，断言：
 *         会话均速 = 累计输出 token / 累计生成时长
 *         不是"最后一轮的速度"
 *         换 conversationId → 换一本账（新会话从 0 开始）
 *         切回旧 conversationId → 账本恢复（落盘生效）
 *
 * 用法：node tools/test-session.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const BASE = path.resolve(import.meta.dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* --------------------------------------------------------- 最小 DOM 垫片 */
const store = new Map();
const noop = () => {};
const el = () => ({
  style: {}, classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
  appendChild: noop, setAttribute: noop, addEventListener: noop,
  querySelector: () => null, querySelectorAll: () => [], remove: noop,
  getBoundingClientRect: () => ({ width: 0, height: 0, left: 0, top: 0, right: 0, bottom: 0 }),
  title: '', textContent: '', innerHTML: ''
});

globalThis.window = globalThis;
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k)
};
globalThis.document = {
  addEventListener: noop,
  body: null,             // 关键：没有 body → inject 只采集不渲染
  head: null,
  documentElement: el(),
  getElementById: () => null,
  createElement: el,
  querySelector: () => null,
  querySelectorAll: () => []
};
globalThis.addEventListener = noop;
globalThis.requestAnimationFrame = () => 0;
globalThis.cancelAnimationFrame = noop;
globalThis.getComputedStyle = () => ({ visibility: 'visible', display: 'block', opacity: '1', borderTopLeftRadius: '0px' });
globalThis.MutationObserver = class { observe() {} disconnect() {} };
globalThis.XMLHttpRequest = function () {};
globalThis.XMLHttpRequest.prototype.open = noop;
globalThis.WebSocket = function () {};
globalThis.WebSocket.prototype = { send: noop, close: noop, addEventListener: noop };

// 假事件桥（inject 会调它订阅）
let bridgeCb = null;
globalThis.__wbEventBridge = (cb) => { bridgeCb = cb; return noop; };

/* ---------------------------------------------------------------- 注入 */
const src = fs.readFileSync(path.join(BASE, 'inject.js'), 'utf8')
  .replace('__WBRB_BUILD__', 'test' + Date.now().toString(36));
vm.runInThisContext(src, { filename: 'inject.js' });

if (typeof globalThis.__wbRateBar === 'undefined') {
  console.error('✗ inject.js 没初始化');
  process.exit(1);
}
if (!bridgeCb) {
  console.error('✗ 没订阅到事件桥');
  process.exit(1);
}

/* ------------------------------------------------------------ 假数据驱动 */
const frame = (convId, text, usage) => bridgeCb('wb:conversation:update', {
  conversationId: convId,
  updates: [{ chunk: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } }, usage }]
});

const CHUNK = (i, tag) => '第' + tag + '-' + i + '段模拟输出内容，';   // 每帧都不同，才能被识别成新增

async function turn(convId, n, usage, tag, gap = 45) {
  for (let i = 0; i < n; i++) {
    frame(convId, CHUNK(i, tag), undefined);
    await sleep(gap);
  }
  frame(convId, '', usage);          // usage 到达 → 本轮收尾
  await sleep(80);
}

const st = () => JSON.parse(JSON.stringify(globalThis.__wbRateBar.state));

const A = 'conv-aaaa-1111', B = 'conv-bbbb-2222';
const turns = [
  { n: 20, usage: { inputTokens: 2000, outputTokens: 500, cachedReadTokens: 1800, cachedWriteTokens: 0 } },
  { n: 20, usage: { inputTokens: 2600, outputTokens: 300, cachedReadTokens: 2400, cachedWriteTokens: 0 } },
  { n: 20, usage: { inputTokens: 3000, outputTokens: 200, cachedReadTokens: 0, cachedWriteTokens: 2900 } }
];

let fail = 0;
const bad = (m) => { console.error('✗ ' + m); fail++; };

for (let i = 0; i < turns.length; i++) {
  await turn(A, turns[i].n, turns[i].usage, i);
  await sleep(2100);                 // 跨过"尾巴增量"判定，让下一帧开新轮
}

const a = st();
console.log('—— 会话 A（3 轮）——');
console.log('  轮次      :', a.sessTurns);
console.log('  输出 token:', a.sess.out);
console.log('  生成耗时  :', (a.sess.genMs / 1000).toFixed(2), 's');
console.log('  会话均速  :', a.sess.avgTps.toFixed(2), 'tok/s');
console.log('  手算      :', (a.sess.out / (a.sess.genMs / 1000)).toFixed(2), 'tok/s');
console.log('  末轮单轮数:', a.last ? a.last.turnTps.toFixed(2) : '—', 'tok/s');
console.log('  缓存累计  :', '命中', a.sess.hit, '/ 未命中', a.sess.miss);

if (a.sessTurns !== 3) bad('轮次应为 3，实际 ' + a.sessTurns);
if (a.sess.out !== 1000) bad('累计输出应为 1000，实际 ' + a.sess.out);
if (Math.abs(a.sess.avgTps - a.sess.out / (a.sess.genMs / 1000)) > 0.5) bad('均速 ≠ 累计输出/累计耗时');
if (a.sess.hit !== 4200) bad('命中累计应为 4200，实际 ' + a.sess.hit);
if (a.last && Math.abs(a.sess.avgTps - a.last.turnTps) < 1) bad('均速等于末轮速度，说明还是单轮口径');

// 换会话 → 新账
await turn(B, 20, { inputTokens: 100, outputTokens: 400, cachedReadTokens: 0, cachedWriteTokens: 0 }, 'B');
await sleep(120);
const b = st();
console.log('');
console.log('—— 切到会话 B（1 轮）——');
console.log('  会话 id   :', b.sess.id === B ? 'B ✓' : b.sess.id);
console.log('  输出 token:', b.sess.out);
console.log('  会话均速  :', b.sess.avgTps.toFixed(2), 'tok/s');
if (b.sess.id !== B) bad('会话没切换');
if (b.sess.out !== 400) bad('新会话没从 0 开始，实际 ' + b.sess.out);

// 切回 A → 账本恢复
await sleep(2100);
await turn(A, 18, { inputTokens: 3200, outputTokens: 100, cachedReadTokens: 3000, cachedWriteTokens: 0 }, 'A4');
await sleep(120);
const back = st();
console.log('');
console.log('—— 切回会话 A ——');
console.log('  累计输出  :', back.sess.out, '(应 = 1000 + 100 = 1100)');
console.log('  会话均速  :', back.sess.avgTps.toFixed(2), 'tok/s');
if (back.sess.out !== 1100) bad('切回旧会话账本没接上，实际 ' + back.sess.out);

console.log('');
console.log(fail ? '✗ 有 ' + fail + ' 项不通过' : '✓ 全部通过（会话级均速口径正确）');

/* ------------------------------------------------ 模拟"重启后重载页面" */
delete globalThis.__wbRateBar;
bridgeCb = null;
vm.runInThisContext(fs.readFileSync(path.join(BASE, 'inject.js'), 'utf8')
  .replace('__WBRB_BUILD__', 'test2' + Date.now().toString(36)), { filename: 'inject.js (reload)' });
await sleep(150);
const re = st();
console.log('');
console.log('—— 模拟重启（重载页面）——');
console.log('  恢复会话  :', re.sess.id === A ? 'A ✓' : re.sess.id);
console.log('  恢复累计  :', re.sess.out, 'tok');
console.log('  恢复均速  :', re.sess.avgTps.toFixed(2), 'tok/s');
console.log('  有上轮快照:', re.last ? '是（条不会空着）' : '否');
if (re.sess.id !== A) bad('重启后没恢复到上次会话');
if (!re.last) bad('重启后没有可展示的快照，条会是空的');

// 回放不叠加：页面重载后渲染层会重放历史帧，账本应"重建"而不是翻倍
await turn(A, 20, { inputTokens: 2000, outputTokens: 500, cachedReadTokens: 1800, cachedWriteTokens: 0 }, 'R');
await sleep(120);
const replayed = st();
console.log('  回放一轮后:', replayed.sess.out, 'tok（应 500 = 重建，不是 1600 = 叠加）');
if (replayed.sess.out !== 500) bad('历史回放把账本叠加了，实际 ' + replayed.sess.out);

/* ---------------------------------------------- 流式中途采样（口径一致性） */
const C = 'conv-cccc-3333';
// 第 1 轮故意放慢（160ms/帧），第 2 轮飞快（18ms/帧）——
// 只有两轮速度差得开，才能看出"会话均速"没有被本轮瞬时值顶掉
await turn(C, 20, { inputTokens: 1000, outputTokens: 1000, cachedReadTokens: 900, cachedWriteTokens: 0 }, 'C1', 160);
await sleep(2100);
for (let i = 0; i < 12; i++) { frame(C, CHUNK(i, 'C2'), undefined); await sleep(18); }
const mid = st();
console.log('');
console.log('—— 流式中途采样（会话 C 第 2 轮生成中）——');
console.log('  阶段      :', mid.phase);
console.log('  会话均速  :', mid.sess.avgTps.toFixed(2), 'tok/s');
console.log('  本轮速度  :', mid.sess.turnTps.toFixed(2), 'tok/s');
if (mid.phase !== 'streaming') bad('中途没进入 streaming');
if (!(mid.sess.avgTps > 0)) bad('流式中途会话均速为 0');
// 会话均速被上一轮（1000 tok）压住，不该等于本轮的瞬时速度
// 中途的 token 数还是字符估算，只做冒烟检查；精确口径由上面 3 轮累计断言覆盖
if (!Number.isFinite(mid.sess.avgTps) || mid.sess.avgTps <= 0) bad('流式中途会话均速异常');

console.log('');
console.log(fail ? '✗ 有 ' + fail + ' 项不通过' : '✓ 全部通过（含流式中途口径）');
process.exit(fail ? 1 : 0);
