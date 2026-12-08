# WorkBuddy RateBar

在 WorkBuddy 客户端**输入框下沿那一行**显示**本次会话的整体平均 tok/s** 与 **prompt 缓存命中率**。
不改安装包、不改签名，视觉上完全借用应用自己的 design token，深浅色自动跟随。

```
内容由 AI 生成，请核实重要信息        均速 39.7 tok/s  缓存 93%
```

真实运行截图（对话页，条贴在输入框卡片下沿、右对齐同一个内容列）：

![真实效果](docs/real-idle.png)

深浅色与长回复预览：

![浅色](docs/preview-light.png)
![深色](docs/preview-dark.png)

> 这个是给 [WorkBuddy](https://www.workbuddy.cn) 桌面端（Electron）做的第三方小工具，
> 和数据采集都走本机回环，不联网、不上传。

## 一、它显示什么

| 段 | 含义 | 来源 |
|---|---|---|
| `均速 39.7 tok/s` | **本次会话的整体平均**：会话内所有轮次的输出 token 总量 ÷ 生成耗时总量。第一轮就是那一轮的速度，第 10 轮就是这 10 轮的算术平均；新会话从零开始计 | 事件桥增量 + `outputTokens` |
| `缓存 93%` | prompt 缓存命中率 = `hit / (hit + miss)`，同样按会话累计 | 服务端 `prompt_cache_hit_tokens` |
| `↑24.8k ↓386` | 本轮上行 / 下行 token（点击显示） | usage |
| `首字 3.1s` | TTFT，从请求发出到首个 token | 时间戳相减 |

交互：**点击**切换 token 明细，**右键**切换吸附位置（自动 / 贴输入框 / 窗口右下角），
悬停有完整 tooltip（模型名、命中与未命中的绝对 token 数）。

## 二、安装

需要 Node.js 18+（WorkBuddy 自带的那份也行）。

```bash
git clone https://github.com/baochaofan0404/workbuddy-ratebar.git
cd workbuddy-ratebar
node setup.mjs
```

然后**把 WorkBuddy 完全退出、再打开**，底部就有速率条了。以后每次启动自动带着，不用再管。

卸载：

```bash
node setup.mjs --uninstall
```

检查状态：

```bash
node tools/status.mjs
```

`setup.mjs` 只做两件事：

1. 写用户环境变量 `WORKBUDDY_REMOTE_DEBUGGING_PORT=9339`（`HKCU\Environment`）；
2. 把 `guard.vbs` 放进 `shell:startup`，登录即起注入守护。

两者都可以用 `--uninstall` 干净移除；它不碰安装目录、不碰注册表的其他键。

## 三、自动启动是怎么做到的

这一步是整个项目里最费劲的地方，值得单独说。

**任务**：速率条靠 Chrome DevTools Protocol 注入，而 CDP 要求应用**启动时**就带
`--remote-debugging-port`。手工加参数谁都能做到，但「每次打开都自动带上」就麻烦了。

**尝试过但放弃的路**：

- **改 `app.asar`**：183MB 的包，有完整性校验，改完升级即废，签名也变了。放弃。
- **替换启动器 exe**：`WorkBuddy.exe` 是个启动器 stub，把它换掉会破坏官方的版本选择/更新逻辑。放弃。
- **改写快捷方式**：把 `.lnk` 指向 `wscript.exe launch.vbs` 是可行的（`tools/lnk.mjs` 就是为此写的，
  含手搓 `LinkTargetIDList` 的实现——没有 IDList 的 lnk，Explorer 只会弹属性面板、不会执行），
  但它只覆盖「双击图标」这一个入口，任务栏、开始菜单搜索、更新后自动重启全都不管用，
  而且应用更新有可能把它重写回去。**已降级为可选兜底（`--shim`）。**

**最后发现的正路**：翻 `app.asar` 的主进程代码时看到这段——

```js
// main/index.js（WorkBuddy 自己的代码）
const n = process.env.WORKBUDDY_REMOTE_DEBUGGING_PORT;
if (n && /^\d+$/.test(n)) {
  const t = ['http://127.0.0.1', 'http://localhost',
             `http://127.0.0.1:${n}`, `http://localhost:${n}`].join(',');
  app.commandLine.appendSwitch('remote-debugging-port', n);
  app.commandLine.appendSwitch('remote-allow-origins', t);
}
```

**应用原生支持用环境变量开调试端口。** 那就不需要动任何入口了：环境变量是进程级继承的，
不管用户从桌面、任务栏、开始菜单还是更新后自启打开 WorkBuddy，都会带上网关端口。
零侵入，且完全走的是官方代码路径。

（`[Environment]::SetEnvironmentVariable` 会广播 `WM_SETTINGCHANGE`，Explorer 收到后会刷新自己的
环境块，所以新开的程序立刻就能拿到——实测确认过，不用重启资源管理器。）

剩下的一半是「守护要在跑」：`guard.vbs` 从 `shell:startup` 里以无窗口方式拉起
`agent.mjs --daemon`，守护自己按 `logs/agent.pid` 去重（登录自启和手动启动同时发生也只会留一个）。
所以下次开机的完整链路是：

```
登录 → shell:startup 的 guard.vbs → node agent.mjs --daemon（等端口）
         ↓
     用户打开 WorkBuddy（任意入口）
         ↓
     WORKBUDDY_REMOTE_DEBUGGING_PORT=9339 → 应用自己开 9339
         ↓
     守护发现端口 → CDP 连进去 → 注入 inject.js → 底部出现速率条
```

## 四、注入与采集

**注入通道**：`GET http://127.0.0.1:9339/json/list` 枚举窗口 → WebSocket 连
`webSocketDebuggerUrl`，然后两条腿走路：

1. `Page.addScriptToEvaluateOnNewDocument` 把 `inject.js` 注册成**前置脚本**。
   这一步是必须的：`WebSocket` 构造函数只在新文档创建那一刻才能被替换，
   等页面加载完再注入，页面早连好的连接就抓不到了。
   注册跟着 CDP 会话活，所以守护进程为每个窗口**保持长连接**，断了才重连。
2. `Runtime.evaluate` 再给当前已存在的文档补一次（前置脚本只对新文档生效）。

`inject.js` 里带一个 `BUILD` 指纹，由守护进程在注入时替换成源码 hash。
源码一改指纹就变，页面里的旧实例自己让位 —— 改完不用手动升版本号、不用重启。

**数据来源**（这一节踩了三个坑，写清楚免得后来人再走一遍）：

桌面端的对话**不走渲染层的 HTTP 栈**。实测：

- `window.fetch` 上抓不到任何对话请求（`performance.getEntriesByType('resource')` 里也只有配置和遥测）；
- 本地确实有 WebSocket（`ws://127.0.0.1:<port>/rpc`），但帧只有 `session_challenge` /
  `session_hello_ack` 握手，没有正文；
- 对话流量的真实通道是 preload 通过 `contextBridge` 暴露的**事件桥**：

```js
window.__wbEventBridge((channel, payload) => { /* ... */ })
// channel: "wb:conversation:requestUpdate" / "requestUpdateBatch" / ...
// payload: { conversationId, chunk: { update: {...} } } 或 { updates: [...] }
```

正文帧：

```js
update = { sessionUpdate: "agent_message_chunk",
           content: { type: "text", text: "增量文本", blocks: [...] } }
```

用量有**两套命名**，都要认：

```js
// A. 上游原始（snake_case），缓存命中率只在这里
update._meta.usage = { prompt_cache_hit_tokens: 33408, prompt_cache_miss_tokens: 208,
                       prompt_tokens: 33616, completion_tokens: 2 }

// B. 会话统计（camelCase），挂在 patches 里
patch.usage = { inputTokens: 33616, outputTokens: 2, contextWindow: 300000,
                cost: { amount: 0.06, currency: "credit" },
                details: { promptCacheHitTokens: 33408, promptCacheMissTokens: 208 } }
```

**两个必须避开的陷阱**：

- 命中字段有好几个同义名，而且不同厂商的字段会**恒为 0**
  （DeepSeek 给 `prompt_cache_hit_tokens`，而 `cache_read_input_tokens` 恒为 0）。
  按顺序取第一个数字会拿到 0 —— 这里取同义字段的**最大值**。
- 事件桥上还有 `promptDispatched`、`infoChange` 这类帧，里面带着**用户输入原文和会话标题**。
  一旦让通用扫描器过一遍，用户的话就被当成模型输出计数了（我一开始速度虚高就是这么来的）。
  所以事件桥上的帧**只认 ACP 结构**，认不出来就丢弃。

**速率算法（会话口径）**：`会话均速 = 会话内累计输出 token / 会话内累计生成耗时`。
生成耗时只算「首字 → 末字」这一段，不含首字前的排队、也不含工具调用的空档，
否则会话越聊、均值会被这些空白时间越拉越低。流式过程中分子分母同时增长，所以数字是连续变化的，
一轮结束落到精确值；换 `conversationId` 就换一本账。

一开始版本用的是「最近 1.2s 滑动窗口」，看着像是"实时速度"，但它跟一次请求的实际吞吐对不上，
用起来会觉得数字乱跳。改成会话累计后就是 DSH / Claude Code 那种"这次对话跑多快"的读数。

**不重复计数**：页面重载后渲染层会把会话历史帧重放一遍。如果直接累加，每刷新一次数字就翻一倍。
所以用「首轮指纹」（`prompt:completion:hit:miss`）识别回放：本次加载的第一轮若命中账本里记的首轮指纹，
就说明是回放，账本重建而非叠加。账本按 `conversationId` 落在 `localStorage`，
重启后能把上次会话的均值直接接上，不会一开应用就是空条。

拿到权威 `outputTokens` 后还会回填「字符 → token」的标定系数，让流式过程中的估算越来越准。

**缓存命中率** = `hit / (hit + miss)`，且**只认服务端回报的数字**。没回报就隐藏这一段，绝不瞎猜。
显示时向下取整（99.5% 显示 99%），避免"四舍五入成 100%"造成误解。


## 五、为什么看起来是原生的

先扒了它自己的 CSS：底部那句「内容由 AI 生成，请核实重要信息」用的是
`var(--wb-color-text-disabled)`，正文用 `--wb-color-text-tertiary`。所以速率条：

- 颜色直接吃 `var(--wb-color-text-tertiary / -secondary / -primary)`，
  主题一换它跟着换。注意它的主题是切 `html` 上的 class（`light cb-light vscode-light`
  → `dark cb-dark vscode-dark`），**不是** `prefers-color-scheme`，
  所以上色分支要跟 class 走（见 `inject.js` 里的 `.dark` 选择器）；
- 12px、`tabular-nums`（数字不跳宽）、与底部提示同一基线；
- 横向右对齐**输入框卡片**的右边缘（留 4px 视觉内缩），落在内容列里而不是贴窗口边；
- 纵向自动判断：首页输入框悬在中间 → 落到底部那一行；对话页输入框贴底 → 贴着它下沿，
  不压输入框里的工具栏；
- 默认纯灰、不上色，最像应用自己长出来的东西（想上色见调参）。

> 曾经试过把它挂进 `.wb-home-route`，结果那个容器几乎占满整窗，
> 量出来的矩形右下角就是窗口右下角，条贴到了屏幕最边上，和输入框完全不对齐 —— 已废弃。


## 六、调参

在 DevTools 控制台（或 `node agent.mjs --eval "..."`）：

```js
__wbRateBar.state                      // 当前采集到的全部数值
__wbRateBar.cfg({ colorize: true })    // 命中率上色（默认纯灰）
__wbRateBar.cfg({ showTokens: true })  // 常显 ↑↓ token
__wbRateBar.cfg({ fontSize: 11 })      // 字号
__wbRateBar.destroy()                  // 立刻摘掉
```

配置存 `localStorage['wb-ratebar:cfg']`，标定系数存 `localStorage['wb-ratebar:calib']`。

## 七、排错

```bash
node tools/status.mjs                  # 环境变量 / 自启 / 守护 / 端口 一把梭
node agent.mjs --port 9339 --once      # 只注一次
node agent.mjs --eval "JSON.stringify(__wbRateBar.state)"          # 全量状态
node agent.mjs --eval "JSON.stringify(__wbRateBar.state.diag)"     # 采集通道自检
node tools/reload.mjs                   # 重载渲染层（改了 inject.js 后热更）
node tools/shot-page.mjs out.png --clip x,y,w,h --scale 2          # 截图（可裁剪放大）
```

`state.diag` 是最有用的一个：

| 字段 | 含义 |
| --- | --- |
| `bridge` / `bridgeEvents` | 事件桥挂上没有 / 收到多少个会话帧 |
| `lastUsage` | **最近一次采纳的用量对象**（只有键名和数值，不含文本） |
| `updates` | 出现过的 `sessionUpdate` 类型及 content 形状 |
| `wsUrls` / `wsMsg` | WebSocket 连接与帧数（注意：对话正文不在这里） |
| `fetchRepatch` | `window.fetch` 被应用重新赋值了几次（守卫生效的证明） |

- 日志：`logs/agent.log`、`logs/install.log`
- **条不出现，先看 `tools/status.mjs` 最后一行**：端口没监听，说明这次启动没带上环境变量
  （多见于刚设完变量、Explorer 还没刷新），重启一次 WorkBuddy 即可。
- **只有 tok/s 没有缓存**：`state.diag.lastUsage` 里有没有 `prompt_cache_hit_tokens`？
  有却没显示，说明字段名没被 `findUsage` 认出来，照着实际键名往 `USAGE_RULES` 里补一条。
  没有，就是这轮服务端确实没回报，属于正常。
- **会话均速看着偏低**：`node agent.mjs --eval "JSON.stringify(window.__wbRateBar.state.sess)"`，
  看 `genMs`（累计生成耗时）与 `out`（累计输出 token）。`out/genMs` 就是显示值，
  怀疑被"思考停顿"算进耗时，就看 `turnTps` 与 `avgTps` 差多少。
- **速率明显偏高**：看 `state.chars`。如果一轮正文只有几百字而 chars 上千，说明有非正文内容混进来了，
  检查 `state.diag.updates` 里是不是混进了 `promptDispatched` 之类的帧。
- **条定位不对**（composer 没认出来）：执行
  `node agent.mjs --eval "JSON.stringify([...document.querySelectorAll('[contenteditable=true],[role=textbox],textarea')].map(e=>e.getBoundingClientRect().toJSON()))"`
  看真实矩形，再调 `inject.js` 里 `findComposerRect()` 的候选选择器。

## 八、边界与风险

- `--remote-debugging-port` 绑在 `127.0.0.1`，但**本机任何进程都能连上去控制这个客户端**。
  这是 CDP 的固有属性，不是本项目引入的问题。介意的话：`node setup.mjs --uninstall` 彻底关掉。
- 速率是**观测值**：优先用服务端 `outputTokens`，拿不到时按字符数估算。所以流式过程中会话均速是近似的，
  一轮结束（usage 到达）后落到精确值。
- 缓存命中率**完全依赖服务端回报**（`prompt_cache_hit_tokens` 或 `details.promptCacheHitTokens`）。
  新会话的第一次请求通常命中为 0，这是正常的；不回报就隐藏这一段。
- 依赖 WorkBuddy 的私有事件桥（`__wbEventBridge`）与帧字段名，
  **应用升级后可能需要跟着改**。识别不到就静默不显示，不会报错弹窗。
- 只在 Windows 上验证过（PowerShell 环境变量、`shell:startup` 都是 Windows 的东西）。

## 九、目录

```
inject.js          渲染进程里跑的脚本（采集 + 渲染速率条）
tools/test-session.mjs  会话均速口径自测（隔离，不碰正在用的会话）
agent.mjs          CDP 注入守护（前置脚本 + 长连接，热更脚本）
setup.mjs          安装/卸载（环境变量 + 开机自启；--shim 兜底接管快捷方式）
guard.vbs          登录自启入口（无窗口拉起守护）
launch.vbs         带端口启动客户端（仅 --shim 模式用）
preview.html       纯前端预览（不用装 WorkBuddy 也能看效果）
tools/status.mjs   状态自检（环境变量 / 自启 / 守护 / 端口）
tools/reload.mjs   重载渲染层（改完 inject.js 热更用）
tools/shot-page.mjs  给当前窗口截图，支持 --clip 裁剪放大
tools/fake-acp.mjs 极简 ACP 假服务端（按真实帧格式推流，自测整条链路）
tools/lnk.mjs      .lnk 读写（零依赖，绕开 COM / cscript）
tools/idl.mjs      LinkTargetIDList 构造
tools/lnk-selftest.mjs  lnk 自检（能验证「双击真的会执行」）
tools/asar-*.js    asar 免解包检索（当初定位注入点用的）
tools/shot.mjs     真时间无头截图 + 读页面状态
```

## 十、参考

- 注入范式同源：`wh000wh000/pen-dev-i18n`（CDP 运行时注入做汉化）、WorkDaddy
  （`--remote-debugging-port` + 常驻注入器）、`xiayuhao529-cmyk/electron-cdp-remote`（零依赖 CDP）。
- 指标口径参考 Claude Code 生态：`ncdeng/ccline-statusline`（`106 tok/s · ttft 3.7s`）、
  `jgabor/cc-tps`（`cache:99%`）、`yu1745/claude-code-statusline`。
  它们都没有 WorkBuddy 适配，能复用的是展示口径与阈值直觉；注入与采集部分是本项目自己写的。

## License

MIT
