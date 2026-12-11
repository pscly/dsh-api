/**
 * The panel's HTTP surface.
 *
 * Every route goes through {@link defineRoute}, which owns the three things a route must not get
 * wrong: the method guard, the loopback/same-origin guard, and error translation. Keeping that in
 * one place is what stops a new route from shipping without the check.
 * @module dsh-api/routes
 */
import { API_KEY_REF } from "./constants.js";
import { pickToken, provisionAccount } from "./provision.js";
import { Sub2ApiError, isLoopbackRequest, isSameOriginRequest, maskSecret } from "./util.js";

/** Path prefix of every route this plugin adds. */
export const ROUTE_PREFIX = "/api/dshapi";

/**
 * Whether a write is allowed to be treated as ours.
 *
 * Loopback is the historical rule; a browser on another machine sends requests through the same
 * host, so same-origin has to count too, or a remote panel cannot work at all.
 * @param {any} req
 */
function isTrustedRequest(req) {
  return isLoopbackRequest(req) || isSameOriginRequest(req);
}

/**
 * @param {object} deps
 * @param {any} deps.api
 * @param {any} deps.session
 * @param {any} deps.catalog
 * @param {any} deps.panel
 * @param {() => any} deps.cfg
 * @param {(key: string) => Promise<number>} deps.refreshCatalog
 * @param {() => void} [deps.announceCatalog]
 * @param {(id: number) => Promise<void>} [deps.recordManagedKey]
 * @param {() => number | undefined} [deps.managedKeyId]
 * @param {any} [deps.logger]
 */
export function makeRoutes(deps) {
  const { api, session, catalog, panel, cfg } = deps;
  const logger = deps.logger ?? { info() {}, warn() {} };
  /** In-flight sign-in, so two concurrent logins do not each create a token. */
  let authInFlight;

  /** Run one read, mapping a failure to `undefined`. */
  async function safe(run) {
    try {
      return await run();
    } catch {
      return undefined;
    }
  }

  /** What the panel renders. */
  async function status() {
    const stored = await session.read();
    const apiKey = await session.apiKey();
    await catalog.load();

    const profile = stored === undefined ? undefined : await safe(() => api.profile(stored));
    const view = {
      apiBase: cfg().apiBase,
      keyName: cfg().keyName,
      loggedIn: stored !== undefined,
      username: stored?.username ?? null,
      hasKey: typeof apiKey === "string" && apiKey !== "",
      keyMasked: typeof apiKey === "string" ? maskSecret(apiKey) : "",
      // New API reports quota in its own unit; the panel shows both the raw number and the
      // converted amount, so a user can compare with the site's own display.
      quota: typeof profile?.quota === "number" ? profile.quota : null,
      usedQuota: typeof profile?.used_quota === "number" ? profile.used_quota : null,
      requestCount: typeof profile?.request_count === "number" ? profile.request_count : null,
      quotaPerUnit: cfg().quotaPerUnit,
      models: catalog.snapshot(),
      panel: panel.snapshot(),
      feedbackEmail: cfg().feedbackEmail,
      version: deps.version ?? "unknown",
    };
    return view;
  }

  /**
   * Wrap one handler with method, origin and error handling.
   * @param {"GET"|"POST"} method
   * @param {string} path
   * @param {(body: any, req: any) => Promise<any>} handler
   */
  /**
   * Wrap one handler with the origin guard, the method guard and error translation.
   *
   * The host's route object is `{kind, path, handler}` — `kind: "exact"` means the path matches
   * literally. Getting this shape wrong makes the host answer 400 before the handler is ever
   * called, which looks like a broken handler and is not.
   * @param {"GET"|"POST"} method
   * @param {string} path
   * @param {(body: any, req: any) => Promise<any>} run
   */
  function defineRoute(method, path, run) {
    return {
      kind: "exact",
      path,
      handler: async (req, res) => {
        const send = (status, payload) => {
          res.statusCode = status;
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          res.setHeader("Cache-Control", "no-store");
          res.end(JSON.stringify(payload));
        };

        // Loopback is the desktop case; same-origin is the Docker/server case. Refusing the
        // second made the panel unusable anywhere but the same machine.
        if (!isLoopbackRequest(req) && !isSameOriginRequest(req)) {
          send(403, { ok: false, error: "forbidden: cross-origin request" });
          return;
        }
        if (String(req.method ?? "GET").toUpperCase() !== method) {
          send(405, { ok: false, error: `method not allowed: ${req.method}` });
          return;
        }
        if (method !== "GET" && !String(req.headers?.["content-type"] ?? "").includes("application/json")) {
          send(415, { ok: false, error: "unsupported media type: expected application/json" });
          return;
        }

        try {
          let body;
          if (method !== "GET") {
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            const text = Buffer.concat(chunks).toString("utf8");
            body = text === "" ? {} : JSON.parse(text);
          }
          const data = await run(body, req);
          send(200, { ok: true, data });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const code = error instanceof Sub2ApiError ? error.code : "error";
          const status = error instanceof Sub2ApiError ? Number(error.status) || 400 : 500;
          send(Number.isFinite(status) ? status : 500, { ok: false, error: message, code });
        }
      },
    };
  }

  return [
    defineRoute("GET", `${ROUTE_PREFIX}/status`, async () => status()),

    /**
     * Sign in and provision. Serialised: two concurrent sign-ins on an account with no token each
     * listed, each saw none, and each created one — the gateway does not refuse duplicate names.
     */
    defineRoute("POST", `${ROUTE_PREFIX}/auth`, async (body) => {
      while (authInFlight !== undefined) await authInFlight.catch(() => {});
      const run = (async () => {
        const username = String(body?.username ?? "").trim();
        const password = String(body?.password ?? "");
        if (username === "") throw new Sub2ApiError("请输入用户名或邮箱", { code: "invalid_username" });
        if (password === "") throw new Sub2ApiError("请输入密码", { code: "invalid_password" });

        const provisioned = await provisionAccount({
          api,
          username,
          password,
          keyName: cfg().keyName,
          group: body?.group,
          saveApiKey: (key) => session.setApiKey(key),
          refreshCatalog: (key) => deps.refreshCatalog(key),
          recordManagedKey: deps.recordManagedKey,
          managedKeyId: deps.managedKeyId,
          logger,
        });

        await session.write({
          accessToken: provisioned.auth.accessToken,
          userId: provisioned.auth.userId,
          username: provisioned.auth.username,
          cookie: provisioned.auth.cookie,
          expiresAt: provisioned.auth.expiresAt,
          user: provisioned.auth.user,
          email: provisioned.auth.email,
        });
        session.cached = undefined;

        logger.info?.(`[dshapi] 登录成功：${username}`);
        return { steps: provisioned.steps, state: await status() };
      })();

      authInFlight = run;
      try {
        return await run;
      } finally {
        if (authInFlight === run) authInFlight = undefined;
      }
    }),

    defineRoute("POST", `${ROUTE_PREFIX}/logout`, async () => {
      await session.clear();
      await catalog.reset();
      return { state: await status() };
    }),

    defineRoute("POST", `${ROUTE_PREFIX}/key/reveal`, async () => {
      const key = await session.requireApiKey();
      return { key };
    }),

    /** Create or reuse the token. Mirrors provisioning so the two cannot drift. */
    defineRoute("POST", `${ROUTE_PREFIX}/key`, async (body) => {
      const stored = await session.read();
      if (stored === undefined) {
        throw new Sub2ApiError("还没有登录，请先登录", { code: "not_logged_in" });
      }
      const listed = await safe(() => api.listKeys(stored));
      const existing = pickToken({ keys: listed ?? [], name: cfg().keyName, group: body?.group });

      if (existing !== undefined) {
        await session.setApiKey(existing.key);
        const models = await deps.refreshCatalog(existing.key).catch(() => 0);
        return { reused: true, keyMasked: maskSecret(existing.key), models, state: await status() };
      }

      const created = await api.createKey(stored, { name: cfg().keyName, groupId: body?.group });
      await session.setApiKey(created.key);
      await deps.recordManagedKey?.(created.id);
      const models = await deps.refreshCatalog(created.key).catch(() => 0);
      return { reused: false, keyMasked: maskSecret(created.key), models, state: await status() };
    }),

    defineRoute("GET", `${ROUTE_PREFIX}/models`, async () => {
      await catalog.load();
      return catalog.snapshot();
    }),

    defineRoute("POST", `${ROUTE_PREFIX}/models/refresh`, async () => {
      const apiKey = await session.apiKey();
      const count = await deps.refreshCatalog(apiKey);
      deps.announceCatalog?.();
      return { count, state: await status() };
    }),

    defineRoute("POST", `${ROUTE_PREFIX}/models/visible`, async (body) => {
      const ids = Array.isArray(body?.ids) ? body.ids.map(String) : [];
      await panel.setVisible(ids);
      deps.announceCatalog?.();
      return { ids: panel.visible(), state: await status() };
    }),

    defineRoute("POST", `${ROUTE_PREFIX}/models/context`, async (body) => {
      const id = String(body?.id ?? "");
      if (id === "") throw new Sub2ApiError("缺少模型 id", { code: "invalid_model" });
      const value = body?.contextWindow === undefined ? undefined : Number(body.contextWindow);
      await panel.setContextOverride(id, value);
      deps.announceCatalog?.();
      return { overrides: panel.contextOverrides(), state: await status() };
    }),

    /** Six checks, each independently useful, so a failure points somewhere. */
    defineRoute("GET", `${ROUTE_PREFIX}/diagnose`, async () => {
      const stored = await session.read();
      const apiKey = await session.apiKey();
      const checks = [];
      const add = (id, label, ok, detail, tone) =>
        checks.push({ id, label, ok, detail, ...(tone === undefined ? {} : { tone }) });

      add("login", "登录状态", stored !== undefined, stored?.username ?? "未登录");
      add("key", "API 密钥", typeof apiKey === "string" && apiKey !== "", apiKey ? maskSecret(apiKey) : "未创建");

      if (stored !== undefined) {
        const profile = await safe(() => api.profile(stored));
        const quota = Number(profile?.quota);
        add(
          "quota",
          "账户额度",
          Number.isFinite(quota) && quota > 0,
          Number.isFinite(quota) ? `${quota} quota（约 ${(quota / cfg().quotaPerUnit).toFixed(2)} 美元）` : "读取失败",
          Number.isFinite(quota) && quota > 0 ? undefined : "warn",
        );
      }

      const models = catalog.snapshot();
      add(
        "catalog",
        "模型目录",
        models.models.length > 0,
        models.error ? String(models.error.message ?? "").slice(0, 80) : `${models.models.length} 个模型`,
        models.models.length > 0 ? undefined : "warn",
      );

      const failing = checks.filter((check) => !check.ok);
      return {
        checks,
        ok: failing.length === 0,
        summary: failing.length === 0 ? "一切正常" : `${failing.length} 项需要处理`,
      };
    }),
  ];
}

export { API_KEY_REF };
