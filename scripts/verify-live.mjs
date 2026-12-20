/**
 * Check an existing named key against the site's model directory.
 * DSHAPI_MODEL optionally checks membership. No inference, key creation or disk cache.
 * @module dsh-api/scripts/verify-live
 */
import { NewApiGateway } from "../lib/gateways/newapi/index.js";
import { normalizeModels } from "../lib/catalog.js";
import { pickToken } from "../lib/provision.js";
import { normalizeBaseUrl } from "../lib/util.js";

const site = normalizeBaseUrl(process.env.DSHAPI_SITE ?? "https://ai.svpai.net");
const username = process.env.DSHAPI_USER ?? "";
const password = process.env.DSHAPI_PASSWORD ?? "";
const model = (process.env.DSHAPI_MODEL ?? "").trim();

console.log("仅登录并核对已有 dsh 令牌的模型目录，不调用模型。");
if (!username || !password) {
  console.error("需要 DSHAPI_USER 和 DSHAPI_PASSWORD。请使用专用测试账号。");
  process.exit(2);
}
const address = URL.canParse(site) ? new URL(site) : undefined;
if (!address || !["https:", "http:"].includes(address.protocol)
    || address.username || address.password || address.search || address.hash) {
  console.error("请核对 DSHAPI_SITE，站点地址不能带登录信息、查询参数或片段。");
  process.exit(2);
}

const gateway = new NewApiGateway({ apiBase: () => site, timeoutMs: () => 60000 });
let step = "登录";
try {
  const auth = await gateway.login(username, password);
  step = "查询已有 dsh 令牌";
  const existing = pickToken({ keys: await gateway.listKeys(auth), name: "dsh" });
  if (!existing) {
    console.error("没有可用的 dsh 令牌。请先在面板连接账号，本命令不会新建令牌。");
    process.exitCode = 1;
  } else {
    step = "读取已有 dsh 令牌";
    const key = await gateway.revealKey(auth, existing.id);
    step = "读取模型目录";
    const models = normalizeModels(await gateway.gatewayModels(key));
    console.log("目录返回 " + models.length + " 个型号。目录可见不代表实际可调用。");
    if (!models.length) process.exitCode = 1;
    if (model) {
      const listed = models.some(entry => entry.id === model);
      console.log(listed ? "目录中有指定型号。" : "目录中未找到指定型号。");
      if (!listed) process.exitCode = 1;
    }
  }
} catch (error) {
  // A gateway can echo request data. Keep identifiers and response text off the terminal.
  const status = Number(error?.status);
  const hint = Number.isInteger(status) && status >= 400 && status < 600 ? "（HTTP " + status + "）" : "";
  console.error(step + "失败" + hint + "。请在插件面板核对登录状态和站点配置。");
  process.exitCode = 1;
}
