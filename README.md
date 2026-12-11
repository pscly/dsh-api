# dsh-api

把 **New API** 网关接进 DeepSeek Harness（DSH）：用站点账号密码登录，插件自动建令牌、同步模型，
额度和自检放在同一个面板。

**这个仓库同时是一个骨架**：网关那一层是可替换的。想接别家中转站（one-api、LiteLLM、自建网关），
只需要新写一个 `lib/gateways/<name>/`，上层的会话、目录、路由、适配器都不用动。

---

## 为什么分成两层

```
host services ──► lib/index.js ──► routes / adapter / catalog / session
                                        │
                                        └── gateways/newapi/   ← 换掉这一层就是另一个插件
```

在 `gateways/` 之上，没有任何代码知道「New API」是什么，只知道它返回的对象长什么样。
接口定义在 [`lib/gateways/interface.md`](lib/gateways/interface.md)。

---

## 装

```sh
dsh plugin --profile <name> add dsh-api
```

然后在同一个 profile 的 `cordis.patch.yml` 里填站点地址：

```yaml
- id: llm-dshapi
  config:
    apiBase: "https://your-newapi.example.com"
```

## 用

设置 → **New API** → 用站点账号密码登录。之后：

- 令牌自动创建（名字默认 `dsh`），已存在就复用
- 模型目录自动同步，选择器里立刻可选
- 「诊断」页有登录、令牌、额度、目录四项检查

---

## 网关层要实现的接口

| 方法 | 作用 |
|---|---|
| `login(username, password)` | 登录，返回会话（令牌/cookie 由网关自己决定） |
| `profile(session)` | 账号信息，至少要能读出额度 |
| `listKeys(session)` | 已有的令牌，用于复用 |
| `createKey(session, {name, groupId})` | 新建令牌，返回明文 |
| `deleteKey(session, id)` | 删除令牌（可选） |
| `gatewayModels(apiKey)` | 这个令牌能用的模型 |

约定三条，都在 `interface.md` 里写清了：

1. 只抛 `Sub2ApiError`，`code` 决定面板显示哪句话
2. 不要在网关层做重试，上层已经统一处理
3. 密码只在 `login` 出现一次，不落盘

### New API 的特别注意

它有两套凭据，**不能混用**：

| 用途 | 凭据 | 方式 |
|---|---|---|
| 控制面（`/api/*`） | 登录会话 | `Cookie: session=…` + `New-Api-User: <id>` |
| 推理面（`/v1/*`） | API Key(`sk-…`) | `Authorization: Bearer …` |

用 Bearer 调 `/api/user/self` 会 401，用 cookie 调 `/v1/models` 也会 401。这份实现里两条路
是分开的，别顺手「统一」掉。

---

## 安全

- **密码不落盘**：只在登录那一次请求里使用
- **密码不走明文**：非本机的 `http://` 地址直接拒绝（`insecure_transport`）
- **令牌存在 DSH 凭据库**（`$DSH_HOME/.credentials.yaml`，`0600`），按 profile 隔离
- 展示一律掩码；面板文件里没有密钥

---

## 开发

```sh
npm install --ignore-scripts --legacy-peer-deps
node scripts/link-host.mjs     # 把宿主包链进来
npm test                        # 离线测试：假网关、假宿主，不联网
```

测试覆盖的是**框架本身**：网关层可替换、旧令牌经确认后采用而不覆盖、容量不虚报、路由拒绝跨站写入。

## 目录

```
lib/
  index.js        插件入口，接线
  routes.js       面板 HTTP 接口（含方法/同源/错误处理）
  adapter.js      LLM 适配器
  catalog.js      模型目录与容量解析
  session.js      会话与 API Key 存储
  panel-store.js  面板状态（白名单、容量覆盖）
  config.js       配置读取（每次访问都重读）
  schema.js       设置页字段
  gateways/
    interface.md  网关接口约定
    newapi/       New API 实现
```

## 许可

GPL-3.0-only。
