# 开发说明

这个仓库是 `dsh-api`：把 New API 中转站接进 DSH。它是从一个可替换骨架起步的，
所以「换网关」比「改网关」更省事。

## 一分钟上手

```sh
npm install --ignore-scripts --legacy-peer-deps
node scripts/link-host.mjs     # 把宿主包链进来，测试要用
npm test                        # 6 项离线测试，不联网
```

装进本机 DSH 调试：

```sh
dsh plugin --profile <你的profile> add $PWD
```

然后在那个 profile 的 `cordis.patch.yml` 里填地址：

```yaml
- id: llm-dshapi
  config:
    apiBase: "https://your-newapi.example.com"
```

> `id` 是**包内条目 id**（`llm-dshapi`），不是包名 `dsh-api`，也不是 provider 名 `newapi`。
> 写错**不会报错**——补丁被静默忽略，插件继续用默认值。改完务必验一下：
>
> ```sh
> curl -s -b cookies.txt http://127.0.0.1:PORT/api/dshapi/status | jq .data.apiBase
> ```

## 目录职责

| 路径 | 管什么 | 改网关时 |
|---|---|---|
| `lib/index.js` | 接线：宿主服务 → 各层 | 换 `Api` 类那一行 |
| `lib/routes.js` | 面板 HTTP 接口、守卫 | 不动 |
| `lib/adapter.js` | LLM 适配器、错误翻译 | 不动 |
| `lib/catalog.js` | 模型目录、容量解析 | 不动 |
| `lib/session.js` | 会话与令牌存储、profile 隔离、迁移 | 不动 |
| `lib/panel-store.js` | 白名单、容量覆盖 | 不动 |
| `lib/gateways/<名>/` | 登录、令牌、`/v1/models` | **只动这里** |

## 改网关的四个步骤

见 [`docs/gateway-plugging.md`](docs/gateway-plugging.md)。接口定义在
[`lib/gateways/interface.md`](lib/gateways/interface.md)。

## 已知的坑（都踩过）

1. **`dsh.bundle` 不能写 `true`** —— 必须是 `{patch: "./cordis.patch.yml"}`，否则安装直接失败。
2. **路由对象形状是 `{kind: "exact", path, handler(req,res)}`** —— 写成 `handle` 或漏了 `kind`，
   宿主会回 **400 且响应体为空**，看起来像处理函数坏了，其实根本没进去。
3. **`.volatile()` 的配置字段是引用对象** —— 不调 `.get()` 取出来的就是字符串 `"[object Object]"`。
4. **`exports` 要暴露 `"./package.json"`** —— 否则宿主读不到 `dsh` 元数据，插件静默不加载。

## 下一步能做什么

面板 UI 目前是最小可用版（登录 + 看状态）。要补齐可以：

- 把 `dsh-sub2api` 的界面搬过来，把 `/api/sub2api/*` 换成 `/api/dshapi/*`
- 接上 `panel-store.js`（已在此仓库）做模型可见性与容量覆盖
- 加健康探测：照搬 `dsh-sub2api/lib/sub2api/health.js`，它只依赖 `gatewayModels`

三处都不涉及网关差异，搬过来就能用。
