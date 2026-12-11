/**
 * The LLM adapter the host talks to.
 *
 * All it really does is tell the host which models exist and where to send requests; the wire
 * format is OpenAI-compatible, so the transport from `@dsh-ai-providers/openai-compatible` does
 * the streaming. What is left here is the seam: model records, the key, and turning a failure
 * into a sentence a user can act on.
 * @module dsh-api/adapter
 */
import { BUILTIN_MODEL, PROVIDER } from "./constants.js";
import { Sub2ApiError } from "./util.js";

/** Load the host transport lazily: a missing install must degrade, not crash the profile. */
export async function loadTransport() {
  try {
    const module = await import("@dsh-ai-providers/openai-compatible");
    return module;
  } catch {
    return undefined;
  }
}

export class NewApiAdapter {
  /**
   * @param {object} deps
   * @param {any} deps.ctx host context
   * @param {any} deps.catalog
   * @param {() => string} deps.apiBase
   * @param {() => string} deps.apiKeyEnv
   * @param {() => any} deps.session
   * @param {() => number} deps.timeoutMs
   * @param {() => number} deps.idleTimeoutMs
   * @param {() => number} deps.transportRetries
   * @param {any} [deps.logger]
   */
  constructor(deps) {
    this.deps = deps;
    this.transport = undefined;
  }

  /** The models this provider offers, in the shape the host expects. */
  async listModels() {
    const visible = this.deps.catalog.visible();
    return visible.map((model) => ({
      provider: PROVIDER,
      id: model.id,
      name: model.name,
      ...(model.contextWindow === undefined ? {} : { context: { contextWindow: model.contextWindow } }),
      ...(model.maxTokens === undefined ? {} : { defaultMaxTokens: model.maxTokens }),
      ...(model.vision === true ? { inputModalities: ["text", "image"] } : {}),
    }));
  }

  /** @param {string} provider */
  async #service() {
    if (this.transport === undefined) {
      this.transport = await loadTransport();
      if (this.transport === undefined) {
        throw new Sub2ApiError(
          "缺少 @dsh-ai-providers/openai-compatible，无法转发请求。请确认它随 DSH 一起安装。",
          { code: "transport_missing" },
        );
      }
    }
    return this.transport;
  }

  /**
   * Stream a completion.
   *
   * Retries only before the first chunk: nothing was shown and nothing was billed yet, so a
   * second attempt is invisible. Once a chunk has been yielded a retry would duplicate text, so
   * the failure is surfaced instead.
   * @param {any} options
   */
  async *stream(options) {
    const key = await this.deps.session().requireApiKey();
    const service = await this.#service();

    const call = {
      baseUrl: `${this.deps.apiBase()}/v1`,
      apiKey: key,
      model: options.model,
      messages: options.messages,
      ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
      ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
      signal: options.signal,
      idleTimeoutMs: this.deps.idleTimeoutMs(),
    };

    const attempts = Math.max(0, Math.min(5, this.deps.transportRetries() ?? 2));
    let attempt = 0;

    for (;;) {
      let emitted = false;
      try {
        for await (const chunk of service.stream(call)) {
          emitted = true;
          yield chunk;
        }
        return;
      } catch (error) {
        const retryable = !emitted && attempt < attempts && options.signal?.aborted !== true;
        if (!retryable) throw describeFailure(error, emitted);
        attempt += 1;
        this.deps.logger?.warn?.(`[dshapi] 第 ${attempt} 次重试：${String(error?.message ?? error).slice(0, 100)}`);
        await new Promise((resolve) => setTimeout(resolve, 400 * attempt * attempt));
      }
    }
  }
}

/**
 * Turn a transport failure into something worth reading.
 *
 * The raw bodies are OpenAI-shaped JSON or a proxy's HTML page; neither belongs in a chat.
 * @param {unknown} error
 * @param {boolean} emitted whether any text was already shown
 */
export function describeFailure(error, emitted) {
  const raw = String(error?.message ?? error);
  const status = Number(error?.status ?? 0);
  const partly = emitted ? "（回复已经显示了一部分）" : "";

  if (/401|invalid api key|unauthorized/i.test(raw)) {
    return new Sub2ApiError(
      `这个 API 密钥在站点上无效或已被删除。打开 设置 → dsh-api，点「重建令牌」换一个。${partly}`,
      { code: "invalid_api_key", status, cause: error },
    );
  }
  if (/insufficient|quota|余额|额度/i.test(raw)) {
    return new Sub2ApiError(
      `账户额度不足，站点拒绝了这次请求。到站点充值后额度会自动恢复。${partly}`,
      { code: "quota_exhausted", status, cause: error },
    );
  }
  if (/model.*not.*(found|exist|available)|模型不存在/i.test(raw)) {
    return new Sub2ApiError(
      `站点上找不到这个模型：${extractModel(raw) ?? "（未知）"}。换一个模型，或到面板点「同步目录」。${partly}`,
      { code: "model_not_found", status, cause: error },
    );
  }
  if (status >= 500 || /502|503|504|unavailable/i.test(raw)) {
    const detail = raw.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
    return new Sub2ApiError(
      `站点返回 ${status || 5}02，后端当时不可用。稍后重试或换一个模型。${detail ? `原始信息：${detail}` : ""}${partly}`,
      { code: "upstream", status, cause: error },
    );
  }
  return new Sub2ApiError(`${raw}${partly}`, { code: "upstream", status, cause: error });
}

/** @param {string} raw */
function extractModel(raw) {
  const quoted = raw.match(/"model":\s*"([^"]+)"/) ?? raw.match(/model[：:]\s*([\w./-]+)/i);
  return quoted?.[1];
}

export { BUILTIN_MODEL };
