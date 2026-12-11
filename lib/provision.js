/**
 * Sign in and make the account usable in one round trip.
 *
 * "Usable" means: a session stored, a token that exists, and the catalogue fetched. Each step
 * reports its own outcome so the panel can show what worked instead of one opaque failure.
 * @module dsh-api/provision
 */
import { Sub2ApiError } from "./util.js";

/** @param {string} id @param {string} label @param {boolean} ok @param {string} [detail] @param {string} [tone] */
function step(id, label, ok, detail, tone) {
  return { id, label, ok, detail, ...(tone === undefined ? {} : { tone }) };
}

/** Run one optional read, returning `{ok, value}` instead of throwing. */
async function attempt(run) {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    return { ok: false, error };
  }
}

/** @param {unknown} error */
function describe(error) {
  if (error instanceof Sub2ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * Pick the token to use.
 *
 * `preferredName` wins when the account already has one by that name and it is usable; `keyGroup`
 * optionally names a group the token should live in. A token whose group does not match is
 * replaced rather than reused, because a token in the wrong group either cannot call the models
 * the user expects or is billed at the wrong rate.
 * @param {{keys: any[], name: string, group?: string | number}} input
 */
export function pickToken({ keys, name, group }) {
  const usable = (Array.isArray(keys) ? keys : []).filter(
    (entry) => entry && typeof entry.key === "string" && entry.key !== "",
  );
  const sameName = usable.find((entry) => entry.name === name);
  if (sameName === undefined) return undefined;
  if (group === undefined || group === null || group === "") return sameName;
  return String(sameName.groupId ?? "") === String(group) ? sameName : undefined;
}

/**
 * @param {object} deps
 * @param {any} deps.api gateway client
 * @param {string} deps.username
 * @param {string} deps.password
 * @param {string} deps.keyName
 * @param {string | number} [deps.group]
 * @param {(token: string) => Promise<number>} deps.refreshCatalog
 * @param {(key: string) => Promise<void>} deps.saveApiKey
 * @param {(id: number) => Promise<void>} [deps.recordManagedKey]
 * @param {() => number | undefined} [deps.managedKeyId]
 * @param {any} [deps.logger]
 */
export async function provisionAccount(deps) {
  const { api, username, password, keyName } = deps;
  const steps = [];

  const auth = await api.login(username, password);
  steps.push(step("account", "账号", true, auth.username || username));

  const profile = await attempt(() => api.profile(auth));
  steps.push(
    profile.ok
      ? step("profile", "账号资料", true, undefined)
      : step("profile", "账号资料", false, undefined, "warn"),
  );

  const listed = await attempt(() => api.listKeys(auth));
  const keys = listed.ok ? listed.value : [];
  steps.push(
    listed.ok
      ? step("tokens", "已有令牌", true, `${keys.length} 个`)
      : step("tokens", "已有令牌", false, describe(listed.error), "warn"),
  );

  const existing = pickToken({ keys, name: keyName, group: deps.group });
  let token = existing;

  if (token === undefined) {
    const created = await attempt(() => api.createKey(auth, { name: keyName, groupId: deps.group }));
    if (!created.ok) {
      steps.push(step("key", "API 令牌", false, describe(created.error)));
      throw new Sub2ApiError(`创建令牌失败：${describe(created.error)}`, { code: "key_create_failed" });
    }
    token = created.value;
    await deps.recordManagedKey?.(token.id);
    steps.push(step("key", "API 令牌", true, `已创建 ${keyName}`));
  } else {
    steps.push(step("key", "API 令牌", true, `复用已有令牌 ${keyName}`));
  }

  await deps.saveApiKey(token.key);
  steps.push(step("save", "保存凭据", true));

  const count = await attempt(() => deps.refreshCatalog(token.key));
  steps.push(
    count.ok
      ? step("catalog", "同步模型", true, `${count.value} 个模型`)
      : step("catalog", "同步模型", false, describe(count.error), "warn"),
  );

  return {
    auth,
    token,
    profile: profile.ok ? profile.value : undefined,
    steps,
    // "ready" means the pieces a chat needs are in place; a failed catalogue is a warning,
    // because the built-in fallback model still lets the panel open.
    ready: true,
  };
}
