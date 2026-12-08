# WorkBuddy RateBar

在 WorkBuddy 客户端**输入框下沿那一行**显示实时 **tok/s** 与 **prompt 缓存命中率**的速率条。
不改安装包、不改签名，视觉上完全借用应用自己的 design token，深浅色自动跟随。

```
                              ● 39.7 tok/s · 缓存 93%
                    内容由 AI 生成，请核实重要信息
```

![浅色](docs/preview-light.png)
![深色](docs/preview-dark.png)

> 这个是给 [WorkBuddy](https://www.workbuddy.cn) 桌面端（Electron）做的第三方小工具，
> 和数据采集都走本机回环，不联网、不上传。

## 一、它显示什么

| 段 | 含义 | 来源 |
|---|---|---|
| `39.7 tok/s` | 实时解码速率，最近 1.2s 滑动窗口；一轮结束后变成该轮精确均值 | SSE 增量 + usage |
| `缓存 93%` | prompt 缓存命中率 = `hit / (hit + miss)` | 服务端 usage 字段 |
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

- **注入通道**：`GET http://127.0.0.1:9339/json/list` 枚举窗口 → WebSocket 连
  `webSocketDebuggerUrl` → `Runtime.evaluate` 把 `inject.js` 送进渲染进程。
- **不用** `Page.addScriptToEvaluateOnNewDocument`：那种注册跟着 target 生命周期活，
  脚本一改就得手工 remove，重启后容易叠加历史版本。这里每 2s 巡检一次，发现窗口里没有实例就补注，
  改 `inject.js` 直接热更。
- **数据旁路**：`inject.js` 包一层 `window.fetch`（`EventSource` / `XMLHttpRequest` 兜底），
  用 `response.clone()` 复制一份 SSE 流自己解析，**原请求原响应一个字节都不动**。
  所有 hook 内部 try/catch，解析失败只会让速率条不动，不会影响聊天。
- **速率算法**：不用「本轮累计 / 总时长」（开头会飙出假峰值），用最近 1.2s 滑动窗口；
  拿到权威 `usage` 后再回填「字符 → token」的标定系数，让估算越来越准。
- **缓存命中率**：只认服务端回报的 `prompt_cache_hit_tokens` 一类字段，
  不回报就隐藏这一段，绝不瞎猜。

## 五、为什么看起来是原生的

扒了它自己的 CSS：底部那句「内容由 AI 生成，请核实重要信息」是
`.wb-home-route::after` + `var(--wb-color-text-disabled)` 画出来的。所以速率条：

- 颜色直接吃 `var(--wb-color-text-tertiary / -secondary / -primary)`，
  主题一换它跟着换，不用自己判断深浅色；
- 12px、`tabular-nums`（数字不跳宽）、行高对齐输入框下沿；
- 默认纯灰、不上色，最像应用自己长出来的东西（想上色见调参）。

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
node agent.mjs --eval "document.title" # 在客户端页面里执行表达式
node agent.mjs --eval "JSON.stringify(__wbRateBar.state)"
```

- 日志：`logs/agent.log`、`logs/install.log`
- **条不出现，先看 `tools/status.mjs` 最后一行**：端口没监听，说明这次启动没带上环境变量
  （多见于刚设完变量、Explorer 还没刷新），重启一次 WorkBuddy 即可。
- **只有 tok/s 没有缓存**：这轮 SSE 没带 usage。用 `--eval` 看 `state.prompt / state.hit`，
  按真实字段名补 `inject.js` 里的 `USAGE_RULES`。
- **条定位不对**（composer 没认出来）：执行
  `node agent.mjs --eval "JSON.stringify([...document.querySelectorAll('textarea,[contenteditable=true]')].map(e=>e.getBoundingClientRect().toJSON()))"`
  看真实矩形，再调 `inject.js` 里 `locate()` 的候选选择器。

## 八、边界与风险

- `--remote-debugging-port` 绑在 `127.0.0.1`，但**本机任何进程都能连上去控制这个客户端**。
  这是 CDP 的固有属性，不是本项目引入的问题。介意的话：`node setup.mjs --uninstall` 彻底关掉。
- 速率是**观测值**：优先用服务端 usage，拿不到时按字符数估算，所以流式过程中是近似，
  一轮结束后会跳成精确值。
- 依赖 WorkBuddy 的私有 DOM 与 SSE 字段名，**应用升级后可能需要跟着改**。
  识别不到就静默不显示，不会报错弹窗。
- 只在 Windows 上验证过（PowerShell 环境变量、`shell:startup`、`.lnk` 都是 Windows 的东西）。

## 九、目录

```
inject.js          渲染进程里跑的脚本（采集 + 渲染速率条）
agent.mjs          CDP 注入守护（--daemon 常驻，等端口，热更脚本）
setup.mjs          安装/卸载（环境变量 + 开机自启；--shim 兜底接管快捷方式）
guard.vbs          登录自启入口（无窗口拉起守护）
launch.vbs         带端口启动客户端（仅 --shim 模式用）
preview.html       纯前端预览（不用装 WorkBuddy 也能看效果）
tools/lnk.mjs      .lnk 读写（零依赖，绕开 COM / cscript）
tools/idl.mjs      LinkTargetIDList 构造
tools/status.mjs   状态自检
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
