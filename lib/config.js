/**
 * Configuration, read fresh on every use.
 *
 * Every field is looked up on access rather than captured at boot, which is what lets the
 * settings page change the gateway address or the token name and have the next request use it
 * without a restart.
 * @module dsh-api/config
 */
import { homedir } from "node:os";
import { join } from "node:path";
import {
  API_KEY_REF,
  DEFAULT_FEEDBACK_EMAIL,
  DEFAULT_QUOTA_PER_UNIT,
  KEY_NAME,
  MODELS_CACHE_FILE,
  PANEL_FILE,
  SELECTION_FILE,
} from "./constants.js";

/**
 * Read one configuration field, unwrapping a volatile reference when present.
 *
 * Schema fields marked `.volatile()` arrive as a getter object, not as the value; reading it
 * without calling `.get()` yields "[object Object]" and every path in the plugin becomes that
 * string. Measured while wiring the first release: `apiBase` showed up as `[object Object]` in
 * the panel's status payload.
 * @template T
 * @param {any} config @param {string} key @param {T} fallback
 * @returns {T}
 */
function field(config, key, fallback) {
  let value = config?.[key];
  if (value !== null && typeof value === "object" && typeof value.get === "function") {
    value = value.get();
  }
  if (value === undefined || value === null || value === "") return fallback;
  return value;
}

/** @param {unknown} value @returns {number | undefined} */
function toPositiveInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : undefined;
}

/**
 * The running profile, sanitized for use in a file name.
 *
 * `DSH_HOME` is shared by every profile, so an unscoped state file would let one profile's
 * allowlist and "default model applied" flag decide for another.
 * @param {string} [profile]
 * @returns {string}
 */
function profileScope(profile) {
  const raw = profile ?? process.env.DSH_PROFILE ?? "";
  const safe = String(raw).toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^-+|-+$/g, "");
  return safe === "" ? "" : `-${safe}`;
}

/** @param {string} home @param {string} file @param {string} [profile] */
function statePath(home, file, profile) {
  const suffix = profileScope(profile);
  if (suffix === "") return join(home, file);
  const dot = file.lastIndexOf(".");
  return join(home, `${file.slice(0, dot)}${suffix}${file.slice(dot)}`);
}

/** Strip trailing slashes and an accidental `/v1`. */
export function normalizeBaseUrl(value) {
  const trimmed = String(value ?? "").trim().replace(/\/+$/, "");
  return trimmed.replace(/\/v1$/, "");
}

/**
 * @param {any} config
 * @param {string} [profile] the host's `profileContext.name`
 */
export function resolveConfig(config, profile) {
  const dshHome = process.env.DSH_HOME ?? join(homedir(), ".dsh");
  const configuredKeyName = String(field(config, "keyName", "")).trim();

  return {
    apiBase: normalizeBaseUrl(field(config, "apiBase", "https://api.example.com")),
    apiKeyEnv: String(field(config, "apiKeyEnv", API_KEY_REF)),
    keyName: configuredKeyName === "" ? KEY_NAME : configuredKeyName,
    requestTimeoutMs: toPositiveInt(field(config, "requestTimeoutMs", 300000)),
    streamIdleTimeoutMs: toPositiveInt(field(config, "streamIdleTimeoutMs", 300000)),
    retries: Math.min(5, toPositiveInt(field(config, "retries", 2)) ?? 2),
    quotaPerUnit: Number(field(config, "quotaPerUnit", DEFAULT_QUOTA_PER_UNIT)) > 0
      ? Number(field(config, "quotaPerUnit", DEFAULT_QUOTA_PER_UNIT))
      : DEFAULT_QUOTA_PER_UNIT,
    modelsCachePath: String(field(config, "modelsCachePath", statePath(dshHome, MODELS_CACHE_FILE, profile))),
    selectionPath: String(field(config, "selectionPath", statePath(dshHome, SELECTION_FILE, profile))),
    panelPath: String(field(config, "panelPath", statePath(dshHome, PANEL_FILE, profile))),
    // Where the same files lived before per-profile scoping, for upgrades.
    sharedPanelPath: join(dshHome, PANEL_FILE),
    visibleModels: Array.isArray(config?.visibleModels) ? config.visibleModels.map(String) : [],
    contextWindow: toPositiveInt(field(config, "contextWindow", undefined)),
    defaultContextWindow: toPositiveInt(field(config, "defaultContextWindow", 128000)),
    builtinModel: field(config, "builtinModel", true) !== false,
    feedbackEmail: String(field(config, "feedbackEmail", DEFAULT_FEEDBACK_EMAIL)).trim(),
    showSidebarQuota: field(config, "showSidebarQuota", false) === true,
  };
}
