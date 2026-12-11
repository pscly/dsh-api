/**
 * Offline tests: a fake New API, a fake host, no network and no credentials.
 *
 * The point is to prove the *framework* holds: a gateway implementation can be swapped, the
 * session store adopts keys without overwriting, the catalogue resolves a window without
 * over-claiming, and the routes refuse cross-site writes.
 * @module dsh-newapi/test/edges
 */
import assert from "node:assert/strict";

const results = [];
const pass = (label, detail = "") => {
  results.push({ ok: true, label });
  console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ""}`);
};
const fail = (label, error) => {
  results.push({ ok: false, label, detail: String(error?.message ?? error) });
  console.log(`  ✗ ${label} — ${String(error?.message ?? error)}`);
};

console.log("\n[1] New API 客户端：会话 cookie 与 API Key 分开");
try {
  const { NewApiApi } = await import("../lib/gateways/newapi/api.js");
  const seen = [];
  const api = new NewApiApi({
    apiBase: () => "https://gw.example.com",
    timeoutMs: () => 5000,
    fetchImpl: async (url, init) => {
      seen.push({ url, headers: init.headers, body: init.body });
      if (url.endsWith("/api/user/login")) {
        return new Response(JSON.stringify({ success: true, data: { id: 7, username: "alice" } }), {
          status: 200,
          headers: { "content-type": "application/json", "set-cookie": "session=abc123; Path=/; HttpOnly" },
        });
      }
      return new Response(JSON.stringify({ success: true, data: { quota: 1000 } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });

  const auth = await api.login("alice", "pw");
  assert.equal(auth.cookie, "session=abc123", "要从 set-cookie 取出会话");
  assert.equal(auth.userId, 7);

  await api.profile(auth);
  const control = seen.at(-1);
  assert.equal(control.headers.Cookie, "session=abc123", "控制面要用 cookie");
  assert.equal(control.headers["New-Api-User"], "7", "控制面要带 New-Api-User");
  assert.equal(control.headers.Authorization, undefined, "控制面不能用 Bearer");

  pass("登录与鉴权方式", "cookie + New-Api-User，不混用 Bearer");
} catch (error) {
  fail("登录与鉴权方式", error);
}

console.log("\n[2] 明文 HTTP 不发密码");
try {
  const { NewApiApi } = await import("../lib/gateways/newapi/api.js");
  const api = new NewApiApi({ apiBase: () => "http://gw.example.com", timeoutMs: () => 5000 });
  const error = await api.login("a", "b").then(() => null).catch((e) => e);
  assert.equal(error?.code, "insecure_transport", `code=${error?.code}`);

  const loop = new NewApiApi({
    apiBase: () => "http://127.0.0.1:9", timeoutMs: () => 2000,
    fetchImpl: async () => new Response("{}", { status: 500 }),
  });
  const loopError = await loop.login("a", "b").then(() => null).catch((e) => e);
  assert.notEqual(loopError?.code, "insecure_transport", "本机地址要放行");
  pass("密码传输", "公网 http 拒绝，本机放行");
} catch (error) {
  fail("密码传输", error);
}

console.log("\n[3] 令牌复用与分组");
try {
  const { pickToken } = await import("../lib/provision.js");
  const keys = [
    { id: 1, name: "dsh", key: "sk-a", groupId: "default" },
    { id: 2, name: "other", key: "sk-b", groupId: "vip" },
  ];
  assert.equal(pickToken({ keys, name: "dsh" })?.id, 1, "按名字复用");
  assert.equal(pickToken({ keys, name: "dsh", group: "vip" }), undefined, "分组不符要重建");
  assert.equal(pickToken({ keys, name: "missing" }), undefined);
  // A token without plaintext is useless: the site never shows it again.
  assert.equal(pickToken({ keys: [{ id: 3, name: "dsh", key: undefined }], name: "dsh" }), undefined);
  pass("令牌选择", "按名复用、分组不符重建、无明文跳过");
} catch (error) {
  fail("令牌选择", error);
}

console.log("\n[4] 目录解析：不虚报容量");
try {
  const { normalizeModels, ModelCatalog } = await import("../lib/catalog.js");
  const records = normalizeModels({ data: [{ id: "glm-5.3" }, { id: "glm-5.3" }, { id: "x", context_length: 32000 }] });
  assert.equal(records.length, 2, "要去重");

  const catalog = new ModelCatalog({
    api: {}, cachePath: () => "/tmp/x.json", apiBase: () => "https://gw",
    apiKey: async () => "sk", visibleModels: () => [],
    panel: { visible: () => [], contextOverride: () => undefined },
    contextWindow: () => undefined,
    defaultContextWindow: () => 128000,
    knownFacts: () => undefined,
  });
  catalog.models = [{ id: "glm-5.3" }, { id: "declared", contextWindow: 32000 }];
  const visible = catalog.visible();
  const byId = Object.fromEntries(visible.map((m) => [m.id, m]));
  assert.equal(byId["glm-5.3"].contextWindow, 128000, "没有来源时用兜底，不猜");
  assert.equal(byId["glm-5.3"].contextSource, "default");
  assert.equal(byId.declared.contextSource, "upstream", "上游声明优先");
  pass("容量解析", "上游优先，未知走兜底");
} catch (error) {
  fail("容量解析", error);
}

console.log("\n[5] 会话迁移：旧 Key 经网关确认后采用");
try {
  const { SessionStore } = await import("../lib/session.js");
  const records = new Map([
    ["llm-newapi/session", { kind: "grant", payload: { accessToken: "c", userId: 1, username: "a", expiresAt: Date.now() + 3600_000 } }],
  ]);
  const refs = new Map([["NEWAPI_API_KEY", "sk-legacy"]]);
  const provider = {
    readRecord: async (k) => records.get(k),
    modifyRecord: async (k, update) => { records.set(k, await update(records.get(k))); return records.get(k); },
    deleteRecord: async (k) => { records.delete(k); },
    resolve: async (r) => (refs.has(r) ? { value: refs.get(r) } : undefined),
    set: async (r, v) => { refs.set(r, v); }, unset: async (r) => { refs.delete(r); },
  };
  const keys = [{ id: 1, name: "dsh", key: "sk-legacy", status: 1 }, { id: 2, name: "x", key: "sk-other", status: 1 }];
  const store = new SessionStore({
    credentials: () => provider, apiKeyEnv: () => "NEWAPI_API_KEY_WEB",
    legacyKeyEnv: () => "NEWAPI_API_KEY", keyName: () => "dsh",
    listKeys: async () => keys, profile: () => "web",
    scope: "llm-newapi", id: "session", logger: { info() {} },
  });

  assert.equal((await store.read())?.username, "a", "旧会话要能读出");
  assert.equal(await store.apiKey(), "sk-legacy", "旧 Key 经确认后采用");
  assert.equal(refs.get("NEWAPI_API_KEY_WEB"), "sk-legacy", "写入 profile 引用");
  assert.ok(refs.has("NEWAPI_API_KEY"), "旧引用保留");
  assert.ok(records.has("llm-newapi/session") || records.has("llm-newapi-web/session"), "记录保留");

  refs.set("NEWAPI_API_KEY_WEB", "sk-mine");
  const store2 = new SessionStore({
    credentials: () => provider, apiKeyEnv: () => "NEWAPI_API_KEY_WEB",
    legacyKeyEnv: () => "NEWAPI_API_KEY", keyName: () => "dsh",
    listKeys: async () => keys, profile: () => "web", scope: "llm-newapi", id: "session",
  });
  assert.equal(await store2.apiKey(), "sk-mine", "已有 profile Key 不被覆盖");
  pass("会话迁移", "旧 Key 确认后采用，profile Key 不被覆盖");
} catch (error) {
  fail("会话迁移", error);
}

console.log("\n[6] 路由：跨站写入必须被拒");
try {
  const { makeRoutes } = await import("../lib/routes.js");
  const routes = makeRoutes({
    api: {}, session: { read: async () => undefined, apiKey: async () => undefined },
    catalog: { load: async () => {}, snapshot: () => ({ models: [] }) },
    panel: { snapshot: () => ({}) },
    cfg: () => ({ apiBase: "https://gw", keyName: "dsh", quotaPerUnit: 500000, feedbackEmail: "a@b.c" }),
    refreshCatalog: async () => 0,
  });
  // A write route: the guard only applies where a write can happen.
  const status = routes.find((r) => r.path.endsWith("/models/refresh"));
  const call = async (headers) => {
    const res = {
      statusCode: 200, headers: {},
      setHeader(k, v) { this.headers[k] = v; }, end(body) { this.body = body; },
    };
    // The host hands the handler `(req, res)`; the body is the request stream.
    const req = Object.assign([], {
      headers,
      method: "POST",
      socket: { remoteAddress: "203.0.113.9" },
    });
    await status.handler(req, res);
    return { status: res.statusCode, body: res.body };
  };
  const cross = await call({ origin: "https://evil.example", host: "gw.example", "content-type": "application/json" });
  assert.equal(cross.status, 403, "跨站要 403");
  const form = await call({ origin: "http://gw.example", host: "gw.example", "content-type": "text/plain" });
  assert.equal(form.status, 415, "非 JSON 写入要 415");
  // Same-origin JSON gets through the guards (it may still fail later for other reasons).
  const ok = await call({ origin: "http://gw.example", host: "gw.example", "content-type": "application/json" });
  assert.notEqual(ok.status, 403);
  assert.notEqual(ok.status, 415);
  pass("路由守卫", "跨站 403，非 JSON 415");
} catch (error) {
  fail("路由守卫", error);
}

const failed = results.filter((entry) => !entry.ok);
console.log(failed.length === 0 ? `\n全部 ${results.length} 项通过` : `\n${failed.length} 项失败`);
process.exit(failed.length === 0 ? 0 : 1);
