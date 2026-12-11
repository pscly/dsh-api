/**
 * Fixed names for this plugin.
 *
 * A gateway-specific plugin differs from another one in exactly one place: the module under
 * `lib/gateways/`. Everything here is about the DSH side — the provider id the host sees, the
 * credential references, the file names — and stays the same whatever gateway sits behind it.
 * @module dsh-api/constants
 */

/** Provider id registered with the host. Changing this renames the model picker entry. */
export const PROVIDER = "newapi";

/** Human-facing plugin name, used in settings and messages. */
export const PLUGIN_NAME = "dsh-api";

/** Settings namespace: the host keys the panel's configuration by this. */
export const SETTINGS_NS = "dsh-api";

/** Credential reference holding the gateway API key (an `sk-…` token). */
export const API_KEY_REF = "DSHAPI_KEY";

/** Credential record scope/id holding the login session. */
export const SESSION_SCOPE = "llm-dshapi";
export const SESSION_ID = "session";

/** Default name given to the API token this plugin creates. */
export const KEY_NAME = "dsh";

/** Refresh the access token this long before it expires. */
export const TOKEN_REFRESH_LEAD_MS = 5 * 60_000;

/** Local state file names. */
export const PANEL_FILE = "dshapi-panel.json";
export const SELECTION_FILE = "dshapi-selection.json";
export const MODELS_CACHE_FILE = "dshapi-models.json";

/** Fallback model while the catalogue is empty, so the picker is never blank. */
export const BUILTIN_MODEL = {
  id: "deepseek-chat",
  name: "deepseek-chat",
  contextWindow: 65536,
  maxTokens: 8192,
};

/** The `$1 = N quota` factor New API uses by default (`QuotaPerUnit`). */
export const DEFAULT_QUOTA_PER_UNIT = 500000;

/** Where the panel's 反馈 button sends. */
export const DEFAULT_FEEDBACK_EMAIL = "pscly@outlook.com";
