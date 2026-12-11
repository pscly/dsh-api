/**
 * Model catalogue: fetch, cache, and resolve a context window per model.
 *
 * New API's `/v1/models` returns ids and little else — no context length, no output cap — so the
 * picker would otherwise show a bare list. The resolution chain is the same shape as in the
 * sub2api plugin, because the underlying problem is the same:
 *
 *   forced config → panel override → upstream field → known table → default
 *
 * Only the last two are gateway-specific, and they are injectable, so a different gateway can
 * bring its own table without touching this file.
 * @module dsh-api/catalog
 */
import { mkdir, readFile, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { MODELS_CACHE_FILE } from "./constants.js";
import { Sub2ApiError, writeFileAtomic } from "./util.js";

/** @typedef {{id: string, name: string, contextWindow: number, source: string, vision?: boolean}} ModelRecord */

/**
 * Read whatever shape the gateway answers with.
 * @param {any} payload
 * @returns {ModelRecord[]}
 */
export function normalizeModels(payload) {
  const list = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.data)
      ? payload.data
      : Array.isArray(payload?.models)
        ? payload.models
        : [];

  const seen = new Set();
  const out = [];
  for (const entry of list) {
    const id = typeof entry === "string" ? entry : entry?.id;
    if (typeof id !== "string" || id === "" || seen.has(id)) continue;
    seen.add(id);
    const record = { id };
    if (typeof entry === "object" && entry !== null) {
      if (typeof entry.context_length === "number" && entry.context_length > 0) {
        record.contextWindow = entry.context_length;
      }
      if (typeof entry.max_tokens === "number" && entry.max_tokens > 0) {
        record.maxTokens = entry.max_tokens;
      }
      if (entry.supports_vision === true) record.vision = true;
    }
    out.push(record);
  }
  return out;
}

/** @param {unknown} value @returns {value is ModelRecord} */
function isModelRecord(value) {
  return typeof value === "object" && value !== null && typeof value.id === "string";
}

export class ModelCatalog {
  /**
   * @param {object} deps
   * @param {any} deps.api gateway client (`gatewayModels`)
   * @param {() => string} deps.cachePath
   * @param {() => string} deps.apiBase
   * @param {() => any} deps.apiKey
   * @param {() => string[]} [deps.visibleModels] allowlist from configuration
   * @param {() => any} deps.panel panel store, for the user's own selection and overrides
   * @param {() => number | undefined} [deps.contextWindow] forced window from configuration
   * @param {() => number | undefined} [deps.defaultContextWindow]
   * @param {(id: string) => {contextWindow: number, maxTokens?: number} | undefined} [deps.knownFacts]
   * @param {any} [deps.logger]
   */
  constructor(deps) {
    this.deps = deps;
    this.models = [];
    this.fetchedAt = 0;
    this.loaded = false;
    this.loading = undefined;
    this.inflight = undefined;
    this.lastError = undefined;
    /** Models the last health sweep could not route, with the reason. */
    this.unavailable = new Map();
    this.logger = deps.logger ?? { info() {}, warn() {} };
  }

  /** Whether the snapshot is old enough to re-fetch. */
  get stale() {
    return Date.now() - this.fetchedAt > 10 * 60_000;
  }

  /**
   * Load once. Two callers must share one promise: the host calls this from more than one
   * effect on boot, and a second concurrent run would interleave writes to the same cache.
   */
  async load() {
    if (this.loaded) return this.models;
    if (this.loading !== undefined) return this.loading;

    this.loading = (async () => {
      try {
        const text = await readFile(this.deps.cachePath(), "utf8");
        const parsed = JSON.parse(text);
        const current = this.deps.apiBase?.() ?? "";
        const cachedFor = typeof parsed?.base === "string" ? parsed.base : "";
        // A cache from a different gateway describes a different catalogue; using it would offer
        // models the current one may not serve.
        if (cachedFor !== "" && current !== "" && cachedFor !== current) {
          this.logger.info?.(`[dshapi] 缓存来自 ${cachedFor}，与当前 ${current} 不符，忽略`);
          return;
        }
        if (Array.isArray(parsed?.models)) {
          this.models = parsed.models.filter(isModelRecord);
          this.fetchedAt = Number(parsed.fetchedAt) || 0;
        }
      } catch {
        // No cache yet is the normal first run.
      } finally {
        this.loaded = true;
        this.loading = undefined;
      }
    })();

    return this.loading;
  }

  /**
   * Fetch from the gateway. Failures keep the previous snapshot and record why.
   * @param {string} [apiKey]
   * @param {AbortSignal} [signal]
   * @returns {Promise<number>}
   */
  async refresh(apiKey, signal) {
    if (this.inflight !== undefined) return this.inflight;

    this.inflight = (async () => {
      try {
        const key = apiKey ?? (await this.deps.apiKey());
        if (!key) {
          throw new Sub2ApiError("还没有可用的 API Key，无法同步模型", { code: "no_api_key" });
        }
        const payload = await this.deps.api.gatewayModels(key, signal);
        const records = normalizeModels(payload);
        if (records.length === 0) {
          throw new Sub2ApiError("上游没有返回任何模型。确认站点已配置渠道；一直为空就看站点是否正常", {
            code: "empty_catalog",
          });
        }
        this.models = records;
        this.fetchedAt = Date.now();
        this.lastError = undefined;
        await this.#persist();
        return records.length;
      } catch (error) {
        this.lastError = {
          code: error instanceof Sub2ApiError ? error.code : undefined,
          message: error instanceof Error ? error.message : String(error),
          at: Date.now(),
        };
        throw error;
      } finally {
        this.inflight = undefined;
      }
    })();

    return this.inflight;
  }

  async #persist() {
    const path = this.deps.cachePath();
    try {
      await mkdir(dirname(path), { recursive: true });
      await writeFileAtomic(path, JSON.stringify({
        fetchedAt: this.fetchedAt,
        base: this.deps.apiBase?.() ?? "",
        models: this.models,
      }), { mode: 0o600 });
    } catch {
      // A cache that cannot be written is not worth failing the request over.
    }
  }

  /**
   * Resolve one model's context window.
   *
   * Over-claiming is the dangerous direction: the host compacts too late and the upstream answers
   * 400 mid-conversation. Every step here prefers a smaller, better-founded number.
   * @param {any} model
   */
  resolveContext(model) {
    const forced = this.deps.contextWindow?.();
    if (forced !== undefined) return { contextWindow: forced, contextSource: "config" };

    const override = this.deps.panel?.contextOverride?.(model.id);
    if (override !== undefined) return { contextWindow: override, contextSource: "panel" };

    if (typeof model.contextWindow === "number" && model.contextWindow > 0) {
      return { contextWindow: model.contextWindow, contextSource: "upstream" };
    }

    const known = this.deps.knownFacts?.(model.id);
    if (known !== undefined) return { contextWindow: known.contextWindow, contextSource: "known" };

    return {
      contextWindow: this.deps.defaultContextWindow?.() ?? 128000,
      contextSource: "default",
    };
  }

  /** The allowlist in force: panel selection wins, then configuration. */
  allowlist() {
    const selected = this.deps.panel?.visible?.() ?? [];
    if (Array.isArray(selected) && selected.length > 0) return selected;
    return Array.isArray(this.deps.visibleModels?.()) ? this.deps.visibleModels() : [];
  }

  /** Models the picker should offer, with a resolved window and provenance. */
  visible() {
    const allow = new Set(this.allowlist());
    const blocked = this.unavailable;
    return this.models
      .filter((model) => blocked.get(model.id)?.ok !== false)
      .filter((model) => allow.size === 0 || allow.has(model.id))
      .map((model) => {
        const resolved = this.resolveContext(model);
        return {
          id: model.id,
          name: model.name ?? model.id,
          contextWindow: resolved.contextWindow,
          contextSource: resolved.contextSource,
          ...(model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens }),
          ...(model.vision === true ? { vision: true } : {}),
        };
      });
  }

  /** A snapshot for the panel: everything, plus what is hidden and why. */
  snapshot() {
    return {
      fetchedAt: this.fetchedAt,
      stale: this.stale,
      error: this.lastError,
      models: this.visible(),
      all: this.models.map((model) => ({
        id: model.id,
        name: model.name ?? model.id,
        contextWindow: model.contextWindow ?? null,
      })),
      unavailable: [...this.unavailable.entries()]
        .filter(([, entry]) => entry.ok === false)
        .map(([id, entry]) => ({ id, reason: entry.reason })),
    };
  }

  /** Forget the cached catalogue; used on logout. */
  async reset() {
    this.models = [];
    this.fetchedAt = 0;
    this.lastError = undefined;
    this.unavailable.clear();
    try {
      await rm(this.deps.cachePath(), { force: true });
    } catch {
      // Nothing to remove.
    }
  }

  /** @param {Map<string, any>} verdicts */
  setUnavailable(verdicts) {
    this.unavailable = verdicts instanceof Map ? verdicts : new Map();
  }
}

export { MODELS_CACHE_FILE };
