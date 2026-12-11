# 接入一个新的网关

假设要接 `foo` 网关，四步：

## 1. 写 `lib/gateways/foo/api.js`

照 `newapi/api.js` 抄一份骨架，把这几个方法填上：

```js
export class FooApi {
  constructor(deps) { this.deps = deps; }   // deps: { apiBase, timeoutMs, fetchImpl? }
  async login(username, password) { … }      // → { userId, username, accessToken, expiresAt, user }
  async profile(session) { … }               // → { quota | balance, … }
  async listKeys(session) { … }              // → [{ id, name, key, groupId?, status }]
  async createKey(session, { name, groupId }) { … }
  async deleteKey(session, id) { … }
  async gatewayModels(apiKey, signal, baseUrl) { … }  // → OpenAI 的 /v1/models 形状
}
```

要点：

- 用 `requestJson`（`lib/util.js`）发请求，超时、取消、HTML 错误页都处理过了
- 只抛 `Sub2ApiError`，并给一个能指导 UI 的 `code`
- `listKeys` 返回的 `key` 必须是**可用的明文**；拿不到就别返回这一项，上层会去新建

## 2. 在 `lib/index.js` 换一行

```js
import { FooApi } from "./gateways/foo/api.js";
// …
const api = new FooApi({ apiBase: () => cfg().apiBase, timeoutMs: () => cfg().requestTimeoutMs, logger });
```

## 3. 调整 `provision.js` 里跟站点相关的判断

`: `pickToken` 假设「有名字 + 有明文」就可用。如果目标站点的令牌有额外的可用条件（比如必须绑分组、
必须未过期），改这一个函数即可，别把条件散到别处。

## 4. 加一个测试

在 `test/edges.mjs` 加一节，用假 `fetchImpl` 验证：登录后的凭据怎么带、错误怎么翻译、
`listKeys` 的空明文会不会被跳过。**不要联网**。

---

## 不该动的地方

- `routes.js` 的守卫（方法、同源、JSON）——所有网关共用
- `session.js` 的存储与迁移规则——与网关无关
- `catalog.js` 的容量解析顺序——未知就用兜底，不要改成猜

这几处是踩过坑才写成现在这样的，换网关不等于要重写它们。
