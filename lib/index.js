/**
 * Plugin entry: wire the pieces the host provides to the ones this plugin owns.
 *
 * The layering is deliberate and is the point of this repository:
 *
 *   host services ──► index (this file) ──► routes / adapter / catalog / session
 *                                             │
 *                                             └── gateways/<name>/  ← swap this to change gateway
 *
 * Nothing above the `gateways/` layer knows what a "New API" is beyond the shape of the objects
 * its methods return.
 * @module dsh-api
 */
import {
  API_KEY_REF,
  BUILTIN_MODEL,
  MODELS_CACHE_FILE,
  PLUGIN_NAME,
  PROVIDER,
  SESSION_ID,
  SESSION_SCOPE,
  SETTINGS_NS,
} from "./constants.js";
import { ModelCatalog } from "./catalog.js";
import { NewApiAdapter } from "./adapter.js";
import { PanelStore } from "./panel-store.js";
import { SessionStore } from "./session.js";
import { makeRoutes, ROUTE_PREFIX } from "./routes.js";
import { NewApiApi } from "./gateways/newapi/api.js";
import { resolveConfig } from "./config.js";
import { Config } from "./schema.js";

/** Read an optional host service without assuming it exists. */
function optional(ctx, name) {
  try {
    return ctx.get?.(name);
  } catch {
    return undefined;
  }
}

/** Read the plugin version from its own manifest, once. */
const VERSION = (() => {
  try {
    // eslint-disable-next-line no-undef
    return globalThis.__NEWAPI_VERSION__ ?? "0.1.0";
  } catch {
    return "0.1.0";
  }
})();

/**
 * Register everything the host offers, tolerating a host that offers less.
 * @param {any} ctx
 * @param {any} rawConfig
 */
export function apply(ctx, rawConfig = {}) {
  const logger = ctx.logger ?? { info() {}, warn() {} };

  /** The profile this instance runs as, when the host says. */
  const profileName = () => {
    const context = optional(ctx, "profileContext");
    const name = context?.name;
    return typeof name === "string" && name !== "" ? name : undefined;
  };

  /** Configuration is read fresh so a settings change applies to the next request. */
  const cfg = () => resolveConfig(rawConfig, profileName());

  const api = new NewApiApi({
    apiBase: () => cfg().apiBase,
    timeoutMs: () => cfg().requestTimeoutMs,
    logger,
  });

  const session = new SessionStore({
    credentials: () => optional(ctx, "credentials"),
    apiKeyEnv: () => {
      const configured = cfg().apiKeyEnv;
      const profile = profileName();
      if (profile === undefined || configured !== API_KEY_REF) return configured;
      const safe = profile.toUpperCase().replace(/[^A-Z0-9]/g, "_").replace(/^[^A-Z_]+/, "");
      return safe === "" ? configured : `${API_KEY_REF}_${safe}`;
    },
    legacyKeyEnv: () => (cfg().apiKeyEnv === API_KEY_REF ? undefined : API_KEY_REF),
    keyName: () => cfg().keyName,
    listKeys: (stored) => api.listKeys(stored),
    profile: profileName,
    logger,
    scope: SESSION_SCOPE,
    id: SESSION_ID,
  });

  const panel = new PanelStore({
    path: () => cfg().panelPath,
    sharedPath: () => {
      const shared = cfg().sharedPanelPath;
      return shared === cfg().panelPath ? undefined : shared;
    },
    logger,
  });

  const catalog = new ModelCatalog({
    api,
    cachePath: () => cfg().modelsCachePath || `${cfg().panelPath.replace(/[^/]+$/, "")}${MODELS_CACHE_FILE}`,
    apiBase: () => cfg().apiBase,
    apiKey: () => session.apiKey(),
    visibleModels: () => cfg().visibleModels,
    panel,
    contextWindow: () => cfg().contextWindow,
    defaultContextWindow: () => cfg().defaultContextWindow,
    // No measured table for New API: its `/v1/models` says nothing, and guessing a window is the
    // dangerous direction. The default applies, and a user can override per model in the panel.
    knownFacts: () => undefined,
    logger,
  });

  let announceCatalog;
  if (typeof ctx.inject === "function") {
    ctx.inject(["llm"], (llmCtx) => {
      const adapter = new NewApiAdapter({
        ctx: llmCtx,
        catalog,
        apiBase: () => cfg().apiBase,
        apiKeyEnv: () => cfg().apiKeyEnv,
        session: () => session,
        timeoutMs: () => cfg().requestTimeoutMs,
        idleTimeoutMs: () => cfg().streamIdleTimeoutMs,
        transportRetries: () => cfg().retries,
        logger,
      });
      try {
        llmCtx.llm.registerAdapter(PROVIDER, adapter);
        logger.info?.(`[dshapi] provider ${PROVIDER} 已注册`);
      } catch (error) {
        logger.warn?.(`[dshapi] provider 注册失败：${error?.message ?? error}`);
      }
    });
  }

  // `webServer` is provided by another plugin, so it may not exist yet; `ctx.inject` waits for
  // it, and the effect gives the routes a lifetime that ends with the plugin.
  if (typeof ctx.inject === "function") {
    ctx.inject(["webServer"], (webCtx) => webCtx.effect(() => {
      const webServer = webCtx.webServer;
      if (webServer === undefined || typeof webServer.register !== "function") {
        logger.warn?.("[dshapi] 宿主的 webServer 不可用，面板路由未注册（设置页会显示 404）");
        return () => {};
      }
      const routes = makeRoutes({
        api,
        session,
        catalog,
        panel,
        cfg,
        logger,
        version: VERSION,
        refreshCatalog: async (key) => catalog.refresh(key),
        announceCatalog: () => announceCatalog?.(),
      });
      const disposers = routes.map((route) => webServer.register(route));
      logger.info?.(`[dshapi] 面板路由已注册：${routes.length} 条（${ROUTE_PREFIX}）`);
      return () => disposers.forEach((dispose) => dispose?.());
    }));
  }

  if (typeof ctx.inject === "function") {
    ctx.inject(["systemPrompt"], (promptCtx) => {
      try {
        promptCtx.systemPrompt.section({
          id: "newapi",
          title: "New API 网关",
          content: () =>
            `当前模型来自 New API 网关 ${cfg().apiBase}。查询额度用面板的「诊断」页，或让用户打开 设置 → ${SETTINGS_NS}。`,
        });
      } catch {
        // A host without prompts is still a working host.
      }
    });
  }

  // Keep the catalogue warm. One sweep at a time; a slow gateway must not stack them.
  ctx.effect(() => {
    let stopped = false;
    const tick = async () => {
      if (stopped) return;
      const key = await session.apiKey().catch(() => undefined);
      if (key === undefined) return;
      if (!catalog.stale && catalog.models.length > 0) return;
      try {
        await catalog.refresh(key);
      } catch {
        // Recorded on the catalogue and shown by the panel.
      }
    };
    const first = setTimeout(tick, 20_000);
    const timer = setInterval(tick, 5 * 60_000);
    return () => {
      stopped = true;
      clearTimeout(first);
      clearInterval(timer);
    };
  }, "newapi: auto-sync");

  return { api, session, catalog, panel, routes: ROUTE_PREFIX };
}

/**
 * These four exports are how Cordis recognises the module as a plugin: without `name` and
 * `apply` it is an ordinary ESM module, which is why it loaded silently and registered nothing.
 */
export const name = PLUGIN_NAME;
export const inject = [];
export { Config, PROVIDER, BUILTIN_MODEL };
