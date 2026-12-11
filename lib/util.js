/**
 * Small shared helpers: an HTTP JSON client with timeout/cancellation, error types,
 * secret masking and loopback detection. No DSH imports here, so the module is testable
 * on its own.
 * @module dsh-sub2api/util
 */
import { rename, rm, writeFile } from "node:fs/promises";

/**
 * Recognise the few upstream sentences that mean something specific to this plugin.
 *
 * A zero-balance account makes `/v1/models` answer `403 Insufficient account balance`,
 * which is different wording from the `INSUFFICIENT_BALANCE` code handled elsewhere — so
 * the raw English reached the panel's 模型目录 card. Measured on a freshly registered
 * account before this ran.
 * @param {string} text
 * @returns {string}
 */
function explainRaw(text) {
  const said = text.trim();
  if (/insufficient balance|insufficient account balance|insufficient_balance|余额不足/i.test(said)) {
    return "余额不足，站点不给调用模型。打开 设置 → dsh-sub2api 点「去充值」，到账后会自动恢复。";
  }
  if (/invalid api key|invalid_api_key|api key is required|unauthorized/i.test(said)) {
    return "这个密钥在站点上已失效，或没有权限。打开 设置 → dsh-sub2api 点「重建密钥」换一个新的。";
  }
  return said.slice(0, 500);
}

/**
 * Explain a business error that arrived with HTTP 200.
 *
 * Plenty of gateways wrap failures in a 200 envelope, and passing `body.message` through
 * showed `Insufficient balance` in English inside a Chinese panel — measured against a
 * stand-in gateway that answers 200 with `{"code":"INSUFFICIENT_BALANCE"}`.
 * @param {any} body
 * @returns {string}
 */
function envelopeMessage(body) {
  const code = String(body?.code ?? "");
  if (/INSUFFICIENT_BALANCE/i.test(code)) {
    return "账户余额不足，无法调用模型。打开 设置 → dsh-sub2api 点「去充值」，到账后会自动恢复。";
  }
  if (/INVALID_API_KEY|API_KEY_REQUIRED/i.test(code)) {
    return "这个密钥在站点上已失效（可能被删除或替换）。打开 设置 → dsh-sub2api，点「重建密钥」换一个新的即可。";
  }
  if (/GROUP_DELETED/i.test(code)) {
    return "密钥所属的分组已被站点删除，这个密钥无法再调用模型。在 设置 → dsh-sub2api 里点「重建」换一个新密钥。";
  }
  return String(body?.message || `站点拒绝了这次请求（${code || "无错误码"}）`);
}

/** One failed remote or local operation, carrying enough context for a UI message. */
export class Sub2ApiError extends Error {
  /**
   * @param {string} message human-readable, already redacted
   * @param {object} [options]
   * @param {number} [options.status] HTTP status when the failure came from a response
   * @param {string} [options.code] provider error code or a local discriminant
   * @param {unknown} [options.cause] original error
   */
  constructor(message, options = {}) {
    super(message);
    this.name = "Sub2ApiError";
    this.status = options.status;
    this.code = options.code;
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

/**
 * Read a Response body as JSON, translating the two sub2api envelopes
 * (`{code, message, data}` for the control plane, plain objects for the gateway).
 * @param {Response} response
 * @returns {Promise<any>} the unwrapped payload
 * @throws {Sub2ApiError} for a non-2xx status or an unusable body
 */
export async function readEnvelope(response) {
  const text = await response.text().catch(() => "");
  let body;
  try {
    body = text === "" ? undefined : JSON.parse(text);
  } catch {
    body = undefined;
  }

  if (!response.ok) {
    throw new Sub2ApiError(readableMessage(body, response.status), {
      status: response.status,
      code: typeof body?.code === "string" ? body.code : `http_${response.status}`,
    });
  }

  if (body !== undefined && typeof body === "object" && "code" in body) {
    if (body.code !== 0 && body.code !== "0") {
      throw new Sub2ApiError(envelopeMessage(body), {
        status: response.status,
        code: typeof body.code === "string" ? body.code : `code_${body.code}`,
      });
    }
    return body.data;
  }

  return body;
}

/**
 * Perform one JSON request with a timeout and an optional caller signal.
 * @param {string} url absolute URL
 * @param {object} [options]
 * @param {string} [options.method] HTTP method, GET when omitted
 * @param {Record<string,string>} [options.headers] extra headers
 * @param {unknown} [options.body] JSON-serializable request body
 * @param {number} [options.timeoutMs] overall deadline
 * @param {AbortSignal} [options.signal] caller cancellation
 * @param {typeof fetch} [options.fetchImpl] replacement transport for tests
 * @returns {Promise<{status:number, headers:Headers, payload:any}>}
 */
export async function requestJson(url, options = {}) {
  const {
    method = "GET",
    headers = {},
    body,
    timeoutMs = 30000,
    signal,
    fetchImpl = fetch,
  } = options;

  const timeoutSignal = AbortSignal.timeout(Math.max(1, timeoutMs));
  const merged = signal === undefined ? timeoutSignal : AbortSignal.any([signal, timeoutSignal]);

  const init = {
    method,
    headers: { Accept: "application/json", ...headers },
    signal: merged,
  };
  if (body !== undefined) {
    init.headers = { "Content-Type": "application/json", ...init.headers };
    init.body = JSON.stringify(body);
  }

  let response;
  try {
    response = await fetchImpl(url, init);
  } catch (cause) {
    const aborted = merged.aborted;
    // The undici error a dropped socket produces is `fetch failed`, in English, with no
    // hint about what happened; the timeout said only "超时或已取消", which does not say
    // what to do either. A user reaching either of these needs a next step.
    const raw = String(cause?.message ?? cause);
    const message = aborted
      ? "等这个站点响应超时了。如果是网络慢或网关繁忙，可以在插件配置里调大 requestTimeoutMs；如果一直超时，先确认站点地址能打开"
      : /fetch failed|socket|ECONNRESET|other side closed/i.test(raw)
        ? "和这个站点的连接中断了。可能是站点正在重启、网络不稳，或者中间的代理把这个请求切断了；稍后重试，持续失败就看站点是否在线"
        : `网络请求失败：${raw}`;
    throw new Sub2ApiError(
      message,
      { code: aborted ? "timeout" : "network", cause },
    );
  }

  const payload = await readEnvelope(response);
  return { status: response.status, headers: response.headers, payload };
}

/**
 * Pull a human-readable sentence out of whatever error body came back.
 *
 * Three shapes reach this: sub2api's `{code, message}`, OpenAI's
 * `{error:{message, type}}` (which the gateway uses for key and permission
 * faults), and a bare string. Taking `body.error` verbatim and casting it to a
 * string is how an error surfaces as "[object Object]" in the panel.
 * @param {any} body parsed response body
 * @param {number} status HTTP status, used as the last resort
 * @returns {string}
 */
export function readableMessage(body, status) {
  if (typeof body === "string" && body.trim() !== "") return explainRaw(body.trim().slice(0, 500));

  if (body !== null && typeof body === "object") {
    for (const candidate of [body.message, body.error, body.detail, body.code]) {
      if (typeof candidate === "string" && candidate.trim() !== "" && candidate !== "0") {
        return explainRaw(candidate);
      }
    }
    if (body.error !== null && typeof body.error === "object") {
      for (const inner of [body.error.message, body.error.type, body.error.code]) {
        if (typeof inner === "string" && inner.trim() !== "") return explainRaw(inner);
      }
    }
  }

  return `HTTP ${status}`;
}

/**
 * Mask a secret for display: keep a short head and tail so users can tell keys apart.
 * @param {string | undefined} value
 * @returns {string}
 */
export function maskSecret(value) {
  if (typeof value !== "string" || value === "") return "";
  if (value.length <= 12) return "…";
  return `${value.slice(0, 6)}…${value.slice(-4)}`;
}

/**
 * Whether a write may be served: loopback, or a page DSH itself served.
 *
 * The original gate was loopback-only, which is correct for a desktop install and
 * wrong for every other one: DSH in Docker, on a home server, or behind a tunnel
 * answers the browser from another machine, and the panel then reports
 * "forbidden: loopback-only" and nothing works. Measured on 0.2.3-alpha.3 through a
 * published container port — the panel rendered and every call was refused.
 *
 * DSH already gates the whole app behind its own token, so the question here is
 * narrower: is this request from a page we served, or from some other site? A
 * same-origin `Origin`/`Referer` answers that, and a cross-site page can neither
 * forge it nor send `application/json` without a preflight we never allow.
 * @param {import("node:http").IncomingMessage} req
 * @returns {boolean}
 */
export function isSameOriginRequest(req) {
  const host = String(req?.headers?.host ?? "").toLowerCase();
  if (host === "") return false;
  const source = req?.headers?.origin ?? req?.headers?.referer;
  if (typeof source !== "string" || source === "" || source === "null") return false;
  try {
    return new URL(source).host.toLowerCase() === host;
  } catch {
    return false;
  }
}

/** Whether a request originates from the loopback interface. */
export function isLoopbackRequest(req) {
  const address = req?.socket?.remoteAddress ?? req?.connection?.remoteAddress ?? "";
  return (
    address === "127.0.0.1" ||
    address === "::1" ||
    address === "::ffff:127.0.0.1" ||
    address.startsWith("127.")
  );
}

/** Serialize a JSON response with no cache. */
export function writeJson(res, status, body) {
  const text = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(text);
}

/**
 * Read a bounded JSON request body.
 * @returns {Promise<any | undefined>} parsed body, or undefined for an unusable one
 */
export async function readJsonBody(req, limit = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) return undefined;
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return undefined;
  }
}

/** Normalize a base URL: strip trailing slashes and an accidental /v1 suffix. */
export function normalizeBaseUrl(value) {
  const trimmed = String(value ?? "").trim().replace(/\/+$/, "");
  return trimmed.replace(/\/v1$/, "");
}

/** Distinguishes concurrent writes from the same process. */
let atomicSeq = 0;

/**
 * Write a file so a reader never sees half of it.
 *
 * Both state files used a plain `writeFile`, so a crash or a full disk mid-write left
 * truncated JSON behind. The read path copes by falling back to defaults, which is the
 * right recovery and the wrong outcome: the user's allowlist, their per-model overrides
 * and the id of the key this plugin created all silently disappear. Writing beside the
 * target and renaming is atomic on one filesystem, so the file is either the old one or
 * the new one.
 *
 * @param {string} path
 * @param {string} data
 * @param {{mode?: number}} [options]
 * @returns {Promise<void>}
 */
export async function writeFileAtomic(path, data, options = {}) {
  // Unique per call, not per process: two panel actions can be in flight at once, and a
  // shared temporary name made the second rename fail with ENOENT after the first had
  // already consumed the file. Measured with two concurrent writes to one target.
  const temporary = `${path}.${process.pid}.${++atomicSeq}.tmp`;
  await writeFile(temporary, data, options);
  try {
    await rename(temporary, path);
  } catch (error) {
    // Leave nothing behind if the rename is refused (a different filesystem, a
    // permission problem); the caller sees the failure either way.
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}
