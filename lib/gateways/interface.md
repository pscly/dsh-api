# 网关接口

这个插件把「DSH 那一侧」和「网关那一侧」分开了。想接一个新的中转站，你只需要写一个模块，
实现下面这些方法，然后在 `lib/index.js` 里换一行。面板、路由、适配器、命令、工具都不用动。

## 一个网关要实现什么

```js
export class SomeGatewayApi {
  /**
   * 登录。返回的 auth 会原样交给 sessionFromAuth 存起来。
   * 抛 Sub2ApiError 时，code 用 wrong_password / invalid_email / network 这类，
   * 面板才知道该说什么。
   * @returns {Promise<{accessToken: string, refreshToken?: string, expiresAt: number, user: any, email?: string}>}
   */
  async login(account, secret) { … }

  /** 当前账号信息：至少要有余额/额度字段，面板与诊断都读它。 */
  async profile(auth) { … }

  /** 列出这个账号已有的 API 令牌（用于复用，而不是每次新建）。 */
  async listKeys(auth) { … }        // → [{ id, name, key, groupId?, status }]

  /** 新建一个令牌，返回明文（很多站的明文只出现这一次）。 */
  async createKey(auth, { name, groupId }) { … }

  /** 删除一个令牌，可选。 */
  async deleteKey(auth, id) { … }

  /** 列出这个令牌能用的模型（OpenAI 兼容 /v1/models 的形状即可）。 */
  async gatewayModels(apiKey, signal, baseUrl) { … }
}
```

## 约定

- **只抛 `Sub2ApiError`**（见 `lib/util.js`）。它的 `code` 决定面板显示哪句话，`status` 决定重试与分类。
- **不要在这里做重试**：`#call` / `#gateway` 里已经统一处理了超时、传输失败和一次重试。
- **密码只在这里出现一次**。登录成功后，插件不会再碰它，也不会落盘。
- **群组/分组是可选的**。如果站点没有分组概念，`listKeys` 里 `groupId` 返回 `undefined`，
  建令牌时也不传，插件会跳过选组逻辑。

## New API 这一份实现

见 `lib/gateways/newapi/`：

| 文件 | 作用 |
|---|---|
| `api.js` | HTTP 客户端：登录、自身信息、令牌 CRUD、`/v1/models` |
| `auth.js` | 把登录响应归一化成会话；把站点的错误码翻成人话 |
| `provision.js` | 复用或新建令牌，保证「登录后立刻能用」 |

New API 的会话是 **cookie + `New-Api-User` 头**，不是 Bearer 令牌；它的 API Key 才是 `sk-…`。
这两件事在 `api.js` 里分开处理，别混用。
