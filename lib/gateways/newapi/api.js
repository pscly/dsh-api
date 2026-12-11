/**
 * New API HTTP client.
 *
 * Two credentials, deliberately kept apart:
 *
 * - the **session** — New API authenticates its control plane with a `session` cookie plus a
 *   `New-Api-User: <id>` header, not with a bearer token;
 * - the **API key** — an `sk-…` token that authenticates `/v1/*`, the part that looks like
 *   OpenAI.
 *
 * Mixing them is the classic mistake: `/api/user/self` with a bearer token answers 401, and
 * `/v1/models` with a cookie answers 401 too.
 * @module dsh-api/gateways/newapi/api
 */
import { Sub2ApiError, requestJson } from "../../util.js";

/** Normalize `{success:false,message}` into an error with a code the UI can act on. */
function unwrap(payload, what) {
  if (payload === null || typeof payload !== "object") {
    throw new Sub2ApiError(`${what}：站点没有返回内容`, { code: "empty_response" });
  }
  if (payload.success === false) {
    const message = String(payload.message ?? "请求被拒绝");
    throw new Sub2ApiError(message, {
      code: /password|密码/i.test(message)
        ? "wrong_password"
        : /not\s*found|不存在/i.test(message)
          ? "not_found"
          : "rejected",
    });
  }
  return payload.data ?? payload;
}

/** Pull the session cookie out of a `set-cookie` header list. */
function sessionCookie(headers) {
  const raw = typeof headers?.getSetCookie === "function"
    ? headers.getSetCookie()
    : [headers?.get?.("set-cookie") ?? ""];
  for (const entry of raw) {
    if (typeof entry !== "string" || entry === "") continue;
    // `session=…; Path=/; HttpOnly` — the first pair is the one to keep.
    const pair = entry.split(";")[0]?.trim();
    if (pair && pair.startsWith("session=")) return pair;
  }
  return undefined;
}

export class NewApiApi {
  /** @param {{apiBase: () => string, timeoutMs: () => number, fetchImpl?: any, logger?: any}} deps */
  constructor(deps) {
    this.deps = deps;
    this.warnedInsecure = false;
  }

  /** @returns {string} */
  #base() {
    return String(this.deps.apiBase?.() ?? "").replace(/\/+$/, "");
  }

  /**
   * A password must not travel in the clear. Loopback is exempt; see the security page.
   * @throws {Sub2ApiError} `insecure_transport`
   */
  #assertSecurePassword() {
    let parsed;
    try {
      parsed = new URL(this.#base());
    } catch {
      return;
    }
    if (parsed.protocol === "https:") return;
    const host = parsed.hostname.replace(/^\[|\]$/g, "");
    if (host === "127.0.0.1" || host === "localhost" || host === "::1") return;
    throw new Sub2ApiError(
      "这个地址不是 HTTPS，密码不会以明文发送。请把「站点地址」改成 https:// 开头的地址（本机地址除外）。",
      { code: "insecure_transport" },
    );
  }

  /** Control-plane call: session cookie + `New-Api-User`. */
  async #control(path, { method = "GET", session, body } = {}) {
    const headers = { "Content-Type": "application/json" };
    if (session?.cookie) headers.Cookie = session.cookie;
    if (session?.userId !== undefined && session?.userId !== null) {
      headers["New-Api-User"] = String(session.userId);
    }
    const { payload, headers: responseHeaders } = await requestJson(`${this.#base()}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      timeoutMs: this.deps.timeoutMs(),
      fetchImpl: this.deps.fetchImpl,
    });
    return { payload, headers: responseHeaders };
  }

  /**
   * Sign in. New API answers with the account object and a session cookie.
   * @param {string} username
   * @param {string} password
   */
  async login(username, password) {
    this.#assertSecurePassword();
    const { payload, headers } = await this.#control("/api/user/login", {
      method: "POST",
      body: { username, password },
    });
    const data = unwrap(payload, "登录");
    const cookie = sessionCookie(headers);
    if (cookie === undefined) {
      throw new Sub2ApiError(
        "登录成功但站点没有下发会话 cookie，无法继续（可能被反向代理吃掉了 Set-Cookie）",
        { code: "no_session_cookie" },
      );
    }
    return {
      userId: Number(data.id ?? data.user_id),
      username: String(data.username ?? username),
      cookie,
      role: data.role,
      // New API has no refresh token; the cookie is the whole session and it is long-lived.
      accessToken: cookie,
      expiresAt: Date.now() + 30 * 24 * 3600_000,
      user: data,
      email: data.email ?? undefined,
    };
  }

  /** The account's own record: quota, used quota, request count. */
  async profile(session) {
    const { payload } = await this.#control("/api/user/self", { session });
    return unwrap(payload, "读取账号信息");
  }

  /** Tokens belonging to this account. */
  async listKeys(session) {
    const { payload } = await this.#control("/api/token/?p=0&size=100", { session });
    const data = unwrap(payload, "列出令牌");
    const items = Array.isArray(data) ? data : data?.items ?? [];
    return items.map((entry) => ({
      id: Number(entry.id),
      name: String(entry.name ?? ""),
      // New API stores the token without the `sk-` prefix; the usable form always has it.
      key: typeof entry.key === "string" ? (entry.key.startsWith("sk-") ? entry.key : `sk-${entry.key}`) : undefined,
      status: entry.status,
      groupId: entry.group ?? undefined,
    }));
  }

  /**
   * Create a token. `unlimited_quota` is on by default: the account quota is what limits
   * spending, and a token-level cap would silently cut a user off mid-month.
   */
  async createKey(session, { name, groupId } = {}) {
    const body = {
      name,
      remain_quota: 0,
      expired_time: -1,
      unlimited_quota: true,
      model_limits_enabled: false,
      model_limits: "",
    };
    if (groupId !== undefined && groupId !== null && groupId !== "") body.group = String(groupId);
    const { payload } = await this.#control("/api/token/", { method: "POST", session, body });
    const data = unwrap(payload, "创建令牌");

    // Some builds return the created row, others return nothing; read it back by name.
    if (typeof data?.key === "string") {
      return {
        id: Number(data.id),
        name: String(data.name ?? name),
        key: data.key.startsWith("sk-") ? data.key : `sk-${data.key}`,
        groupId: data.group ?? undefined,
      };
    }
    const created = (await this.listKeys(session)).find((entry) => entry.name === name && entry.key !== undefined);
    if (created === undefined) {
      throw new Sub2ApiError("令牌已创建，但站点没有返回明文密钥；请到站点后台复制后手动粘贴", {
        code: "key_not_returned",
      });
    }
    return created;
  }

  /** @param {any} session @param {number} id */
  async deleteKey(session, id) {
    await this.#control(`/api/token/${id}`, { method: "DELETE", session });
  }

  /** `/v1/models`, which is plain OpenAI — the API key is the credential here. */
  async gatewayModels(apiKey, signal, baseUrl) {
    const root = baseUrl ? String(baseUrl).replace(/\/+$/, "") : this.#base();
    const { payload } = await requestJson(`${root}/v1/models`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      timeoutMs: this.deps.timeoutMs(),
      signal,
      fetchImpl: this.deps.fetchImpl,
    });
    return payload;
  }
}
