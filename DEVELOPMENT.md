# 开发说明

仓库名为 `dsh-api`，npm 包名为 `dsh-apis`，provider 为 `newapi`。接入站点需要 New API 管理协议。

## 一分钟上手

```sh
npm ci --ignore-scripts --legacy-peer-deps   # 必须是第一步
node scripts/link-host.mjs        # 再链宿主包（peer 依赖，测试要用）
npm test                          # 含 test/safety.mjs 的离线回归
```

> 顺序不能反：`npm install` 会把 `node_modules` 里手工建的软链当垃圾清掉，先 link 后 install
> 等于没 link。CI 也是这个顺序。

> 面板测试需要 `react` / `react-dom`（devDependency）。`NODE_ENV=production` 的 shell 里 npm 会跳过
> devDependencies，那个测试会打印「跳过」并退出 0；CI 用 `DSHAPI_REQUIRE_CLIENT=1` 把它变成硬失败。

装进本机某个 profile 里调试：

```sh
dsh plugin --profile <你的 profile> add $PWD
```

再在那个 profile 的 `cordis.patch.yml` 里填地址：

```yaml
- id: llm-dshapi
  config:
    apiBase: "https://your-newapi.example.com"
```

> `id` 是**包内条目 id**（`llm-dshapi`），不是包名 `dsh-apis`，也不是 provider 名 `newapi`。
> 写错**不会报错**——补丁被静默忽略，插件继续用默认值。改完务必验一下：
>
> ```sh
> curl -s -b cookies.txt http://127.0.0.1:PORT/api/dshapi/status | jq .data.apiBase
> ```

## 目录职责

| 路径 | 管什么 | 改网关时 |
|---|---|---|
| `lib/index.js` | 接线：宿主服务 → 各层；定时器与生命周期 | 换 `FooGateway` 那一行 |
| `lib/routes.js` | 面板 HTTP 接口、守卫、并发、错误翻译 | 不动 |
| `lib/adapter.js` | LLM 适配器、错误翻译、流式重试 | 不动 |
| `lib/catalog.js` | 模型目录、容量解析、可见性、思考等级 | 不动 |
| `lib/pricing.js` | 从 `/api/pricing` 推价格与能力 | 换成新网关的字段 |
| `lib/session.js` | 会话与令牌存储、续期、profile 隔离 | 不动 |
| `lib/panel-store.js` | 可见列表、置顶、窗口覆盖 | 不动 |
| `lib/client.js` | 浏览器面板（宿主槽位 + React） | 不动 |
| `lib/gateways/<名>/` | 登录、令牌、模型、充值 | **只动这里** |

## 费用边界

使用独立的 `HOME` 和 `DSH_HOME`。CI 通过 `DSH_PACKAGES` 链接独立的 DSH。`test/safety.mjs` 验证同步、重试、本地标题、账户切换、分组价格与主机身份。安装测试使用模拟服务并统计请求数。只看目录不得产生推理请求。

`npm run verify:live` 默认登录 `DSHAPI_SITE`（未指定时为 `https://ai.svpai.net`），检查专用账号的已有 `dsh` 令牌和目录，不会创建令牌。需要用户提供 `DSHAPI_USER` 和 `DSHAPI_PASSWORD`。不要将密码写入命令历史或项目文件。可用 `DSHAPI_MODEL` 精确核对某个型号是否在目录中。旧的计费开关不再生效，命令不发送推理请求，也不会保存模型缓存。

## 充值后第一次读取目录

站点可能在余额为零时拒绝 `GET /v1/models`。余额转正后，目录和 `GET /api/pricing` 共用最多四秒的自动等待时间。面板和单测都走 `ModelCatalog.refreshForPanel`。先合并站点标注的出图能力、报价和分组，再通知宿主，避免第一次响应把仅出图模型当成聊天模型。并发加入其他请求时可单独结束等待。报价失败或响应中没有可识别的模型时保留余额、目录和最近一次有效报价，自动重试间隔至少一分钟，手动刷新目录可立即重试。退出时必须丢弃延迟返回的旧数据。

复测时覆盖零余额登录、站外到账、兑换到账、报价失败、手动恢复和读取中退出。`test/edges.mjs` 中还要保留真实插件入口测试。不得为了确认能力发送模型请求。

## 测试怎么写

三个文件，各管一件事：

- `test/smoke.mjs` —— 正常路径，端到端：登录 → 建令牌 → 同步目录 → 读价格 → 面板各路由。
- `test/edges.mjs` —— 边角：掩码令牌、令牌过期续期、`200 {success:false}`、跨站 POST、坏 JSON、
  并发建令牌、货币换算、脱敏。**每修一个线上问题，就在这里加一组**，组名统一以「修复过的坑」开头。
- `test/client-load.mjs` —— 用假 loader 加载 `lib/client.js`，用 `react-dom/server` 渲染每个标签页，
  并喂半截数据确认不炸。

`test/fake-world.mjs` 是假站点 + 假宿主。它被迫复现真实服务的**别扭之处**（掩码 key、创建令牌
不回 id、业务失败用 200、刷新要 Origin），因为这一层的价值就在于"真实服务不按方便的形状回答"。

跑单个：

```sh
node test/smoke.mjs
node test/edges.mjs 2>&1 | tail -40
```

## 对着假站点跑（lab）

`npm test` 在进程内假掉网关，测不到 HTTP 层；`npm run verify:live` 打真站点，但没法让它出错。
`scripts/lab/` 是中间那层：一个真的 HTTP 服务器，故障按需注入。

```sh
node scripts/lab/fake-newapi.mjs --port 8899          # 假 New API
npm run lab                                           # 面板 + 路由的场景矩阵（51 项）
node scripts/lab/adapter-check.mjs                    # 流式故障：断流 / 首字前失败 / 模型没渠道 / 令牌失效
node scripts/lab/cache-prefix.mjs                     # 缓存友好前缀：system/tools 哈希一致、消息纯追加
```

`DSHAPI_LAB` 指假站点，`DSHAPI_PANEL` / `DSHAPI_TOKEN` 指被测的 DSH 实例。故障清单在
`scripts/lab/fake-newapi.mjs` 顶部的注释里（`down` / `html` / `slow` / `broken-stream` /
`login-429` / `twofa` / `no-refresh-cookie` / `masked-key` / `key-401` / `zero-balance` /
`no-models` / `redeem-bad` / `reset-unavailable` / `tokens-display` / `usd-display` …），
运行时用 `curl -X POST '<fake>/__fault?name=…'` 现切。

`adapter-check.mjs` 要能解析 `@deepseek-ai/dsh-llm`，所以得在某个 profile 的 `node_modules`
里跑，或者把宿主包链进来：

```sh
ln -s "$(npm root -g)/@deepseek-ai/dsh/node_modules/@deepseek-ai" node_modules/@deepseek-ai
```

这两支**不随包发布**（`files` 里没有 `scripts/lab`）：它们是开发工具，跑起来要真端口。

## 静态检查

```sh
npm run check:all
```

| 脚本 | 查什么 |
|---|---|
| `check-unused.mjs` | 导入了但没用到的名字（"功能只接了一半"的典型症状） |
| `check-dead-exports.mjs` | 导出但没人用的函数（测试专用导出在脚本里有名单与理由） |
| `check-links.mjs` | 文档里的相对链接是否指向真实文件 |
| `check-pack.mjs` | `files` 是否覆盖必需文件、`dsh.bundle` 形状、必填字段 |

## 截图

参考截图不是手拍的，是渲染出来的：

```sh
node scripts/screenshots/render.mjs                 # → /tmp/dshapi-shot/*.html
python3 -m http.server 8099 --directory /tmp/dshapi-shot &
node scripts/screenshots/capture.mjs --base http://127.0.0.1:8099
```

`render.mjs` 用 `window.__ModuleLoader__` 那套契约把 `lib/client.js` 载进 Node，`Section` 接受一个
`fixtures` 参数（只在渲染时用）来喂合成的 `/status`、`/usage` 数据；`capture.mjs` 用
`playwright-core` 截图，支持 `--cdp` 连到已有浏览器。数据全在 `scripts/screenshots/fixtures.mjs`，
**没有任何真实账号**。

## 已知的坑（都踩过）

1. **`dsh.bundle` 不能写 `true`** —— 必须是 `{patch: "./cordis.patch.yml"}`。
2. **路由对象形状是 `{kind: "exact", path, handler(req,res)}`** —— 漏了 `kind` 宿主回 400 空响应。
3. **`.volatile()` 字段要 `.get()`** —— 否则是 `"[object Object]"`。
4. **`exports` 要暴露 `"./package.json"`** —— 否则插件静默不加载。
5. **凭据库只收纯 JSON** —— `undefined` 会被拒；登录响应里天然有 `sid: undefined`。
6. **同一个凭据引用不能在两个地方各算一遍** —— 存储和读取各写一份规则，profile 一多就会对不上，
   症状是"明明登录了，聊天却 401"。
7. **`Origin` 存在时不能因为"来自本机"就放过** —— 任意网页都能向 127.0.0.1 发 `text/plain` POST。

## 依赖与发布检查

请先在干净的源码副本执行 `npm ci`，再用 `DSH_PACKAGES` 指向同一套 DSH 的 `@deepseek-ai` 目录。`node scripts/link-host.mjs` 会核对模块名称与版本。遇到缺失的必需模块、混装版本或已有的实体目录时会停止。检查脚本的 semver 只用于开发。不要在日常 profile 中运行开发脚本。

DSH 通过宿主加载器提供共享模块。直接在独立 profile 里运行 `pnpm peers check` 可能报告缺少这些模块。请在包含真实宿主的环境核对版本和插件加载结果，避免在 profile 里单独补装第二份运行时。对话协议组件另有[可复现构建步骤](docs/TRANSPORT.md)，提交前运行 `npm run check:transport`。
