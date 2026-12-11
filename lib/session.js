/**
 * Durable login session and API key, stored in the host's credential store.
 *
 * Nothing gateway-specific lives here beyond the credential names: whatever the gateway calls
 * its session (a bearer pair, a cookie, a signed blob), it is stored as an opaque `grant`
 * payload and only the gateway module interprets it.
 * @module dsh-api/session
 */
import { TOKEN_REFRESH_LEAD_MS } from "./constants.js";
import { Sub2ApiError } from "./util.js";

/**
 * A credential key must be exactly `<scope>/<id>`, each segment matching `/^[a-z][a-z0-9-]*$/`.
 * A second slash makes the host refuse the whole document at boot, so the profile goes inside
 * the scope half rather than adding a segment.
 * @param {string} [profile]
 */
function recordKey(scope, id, profile) {
  const safe = typeof profile === "string"
    ? profile.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^-+|-+$/g, "")
    : "";
  return `${safe === "" ? scope : `${scope}-${safe}`}/${id}`;
}

export class SessionStore {
  /**
   * @param {object} deps
   * @param {() => any} deps.credentials
   * @param {() => string} deps.apiKeyEnv
   * @param {() => string} [deps.legacyKeyEnv]
   * @param {() => string} [deps.profile]
   * @param {(session: any) => Promise<Array<{key?: string, name?: string, status?: any}>>} [deps.listKeys]
   * @param {() => string} [deps.keyName]
   * @param {any} [deps.logger]
   * @param {string} deps.scope credential scope, e.g. `llm-dshapi`
   * @param {string} deps.id credential id, e.g. `session`
   */
  constructor(deps) {
    this.deps = deps;
    this.cached = undefined;
    this.adopting = undefined;
  }

  /** @returns {Promise<any | undefined>} */
  async read() {
    if (this.cached !== undefined) return this.cached;
    const credentials = this.deps.credentials();
    if (credentials === undefined) return undefined;

    const profile = this.deps.profile?.();
    const key = recordKey(this.deps.scope, this.deps.id, profile);
    const record = await credentials.readRecord(key);
    let payload = record?.kind === "grant" ? record.payload : undefined;

    // A session written before per-profile scoping lives under the shared key. Read it once and
    // copy it forward; leave the original, another profile may still be migrating from it.
    if ((!payload || typeof payload !== "object") && profile !== undefined) {
      const legacy = await credentials.readRecord(recordKey(this.deps.scope, this.deps.id));
      const carried = legacy?.kind === "grant" ? legacy.payload : undefined;
      if (carried !== undefined && typeof carried === "object") {
        payload = carried;
        try {
          await credentials.modifyRecord(key, async () => ({ kind: "grant", payload: carried }));
        } catch {
          // Keep going with what was read.
        }
      }
    }

    if (!payload || typeof payload !== "object") return undefined;
    this.cached = payload;
    return this.cached;
  }

  /** @param {any} session */
  async write(session) {
    const credentials = this.deps.credentials();
    if (credentials === undefined) {
      throw new Sub2ApiError("当前运行环境没有凭据服务，无法保存登录状态", { code: "no_credentials_service" });
    }
    const next = { ...session, expiresAt: Number(session.expiresAt) || Date.now() + TOKEN_REFRESH_LEAD_MS };
    await credentials.modifyRecord(this.#key(), async () => ({ kind: "grant", payload: next }));
    this.cached = next;
  }

  async clear() {
    const credentials = this.deps.credentials();
    this.cached = undefined;
    if (credentials === undefined) return;
    await credentials.deleteRecord(this.#key());
    try {
      await credentials.unset(this.deps.apiKeyEnv());
    } catch {
      // A missing reference is not a failure worth surfacing on logout.
    }
  }

  #key() {
    return recordKey(this.deps.scope, this.deps.id, this.deps.profile?.());
  }

  /**
   * The API key for this profile, adopting one when the profile has none.
   *
   * Order: this profile's reference; the pre-scoping reference **only if the gateway confirms
   * the key belongs to this account**; otherwise one of the account's own tokens, fetched with
   * the session. An existing profile key is never replaced.
   * @returns {Promise<string | undefined>}
   */
  async apiKey() {
    const current = await this.#readRef(this.deps.apiKeyEnv());
    if (current !== undefined) return current;

    if (this.adopting === undefined) {
      this.adopting = this.#adopt().catch(() => undefined);
    }
    const adopted = await this.adopting;
    if (adopted !== undefined) return adopted;
    this.adopting = undefined;
    return undefined;
  }

  /** The key, or an error that says which of the two situations this is. */
  async requireApiKey() {
    const key = await this.apiKey();
    if (key !== undefined) return key;
    const session = await this.read();
    if (session === undefined) {
      throw new Sub2ApiError(
        "还没有登录 newapi。打开 设置 → dsh-api，用站点账号密码登录即可。",
        { code: "not_logged_in" },
      );
    }
    throw new Sub2ApiError(
      "已登录，当前配置缺少 API 密钥。打开 设置 → dsh-api，点「创建令牌」生成一个即可。",
      { code: "no_api_key" },
    );
  }

  /** @param {string} ref */
  async #readRef(ref) {
    const credentials = this.deps.credentials();
    if (credentials === undefined) return undefined;
    const resolved = await credentials.resolve(ref);
    const value = typeof resolved?.value === "string" ? resolved.value : undefined;
    return value === undefined || value === "" ? undefined : value;
  }

  async #adopt() {
    const session = await this.read();
    if (session === undefined) return undefined;

    const items = await this.deps.listKeys?.(session).catch(() => undefined);
    const usable = (Array.isArray(items) ? items : [])
      .filter((entry) => entry && typeof entry.key === "string" && entry.key !== "")
      .filter((entry) => entry.status === undefined || entry.status === 1 || entry.status === "active");

    if (usable.length === 0) return undefined;

    const legacyRef = this.deps.legacyKeyEnv?.();
    const carried = legacyRef === undefined ? undefined : await this.#readRef(legacyRef);
    const preferred = usable.find((entry) => entry.key === carried)
      ?? usable.find((entry) => entry.name === this.deps.keyName?.())
      ?? usable[0];

    await this.setApiKey(preferred.key);
    this.deps.logger?.info?.(`[dshapi] 为当前 profile 采用已有令牌 ${preferred.name ?? ""}`.trim());
    return preferred.key;
  }

  /** @param {string} value */
  async setApiKey(value) {
    const credentials = this.deps.credentials();
    if (credentials === undefined) {
      throw new Sub2ApiError("当前运行环境没有凭据服务，无法保存 API Key", { code: "no_credentials_service" });
    }
    await credentials.set(this.deps.apiKeyEnv(), value);
  }
}
