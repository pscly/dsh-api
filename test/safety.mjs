import assert from "node:assert/strict";
import { HarnessError } from "@deepseek-ai/dsh-llm";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { resolveConfig } from "../lib/config.js";
import { NewApiAdapter as Adapter } from "../lib/adapter.js";

test("no hidden paid request on a pre-token disconnect, including retries:0", async () => {
  for (const opts of [{}, { retries: 0 }, { retries: "0" }, { retries: -1 }]) {
    const cfg = resolveConfig(opts, "web");
    assert.equal(cfg.retries, 0);
    let calls = 0;
    const adapter = new Adapter({
      session: () => ({ requireApiKey: async () => "test-only" }),
      transportRetries: () => cfg.retries,
    });
    adapter.service = {
      routes: () => [{ models: [{ id: "abc" }] }],
      async *stream() { calls++; throw new Error("fetch failed"); },
    };
    await assert.rejects(adapter.stream({ model: "abc", messages: [] }).next(), /连接|fetch/i);
    assert.equal(calls, 1);
  }
  assert.equal(resolveConfig({ retries: 3 }).retries, 3);
});

test("even an opt-in retry stops if the caller cancels during backoff", async () => {
  let calls = 0;
  const controller = new AbortController();
  const adapter = new Adapter({
    session: () => ({ requireApiKey: async () => "test-only" }),
    transportRetries: () => 1,
    logger: { warn: () => controller.abort() },
  });
  adapter.service = {
    routes: () => [{ models: [{ id: "abc" }] }],
    async *stream() { calls++; throw new Error("fetch failed"); },
  };
  await assert.rejects(adapter.stream({ model: "abc", messages: [], signal: controller.signal }).next());
  assert.equal(calls, 1);
});

test("even opt-in retries stop on cancellation, ambiguous timeouts and explicit rejection", async () => {
  const specimens = [
    ["abort", Object.assign(new Error("This operation was aborted"), { name: "AbortError" })],
    ["timeout", Object.assign(new Error("Request timed out"), { name: "TimeoutError" })],
    ["transport deadline", { failure: "TIMEOUT" }],
    ["socket deadline", { code: "ETIMEDOUT" }],
    ["wrapped deadline", { failure: "TRANSPORT", message: "fetch failed", cause: { code: "UND_ERR_HEADERS_TIMEOUT" } }],
    ["wrapped abort", { failure: "TRANSPORT", cause: { name: "AbortError" } }],
    ["cancelled", { failure: "TRANSPORT", code: "ABORT_ERR" }],
    ["idle timer", new Error("aborted")],
    ["unauthorized", { status: 401, message: "fetch failed" }],
    ["request timeout", { status: 408, message: "aborted" }],
    ["gateway deadline", { facts: { status: 504 }, message: "Gateway Timeout" }],
    ["edge deadline", { status: 524 }],
  ];
  const counts = await Promise.all(specimens.map(async ([label, failure]) => {
    let calls = 0;
    const adapter = new Adapter({
      session: () => ({ requireApiKey: async () => "fixture" }),
      transportRetries: () => 1,
    });
    adapter.service = {
      routes: () => [{ models: [{ id: "m" }] }],
      async *stream() { calls++; throw failure; },
    };
    await assert.rejects(adapter.stream({ model: "m", messages: [] }).next());
    return [label, calls, adapter.recentStreams().length];
  }));
  assert.deepEqual(counts, specimens.map(([label]) => [label, 1, 1]));
});

test("operator retries still handle a pre-output 502 without logging upstream content", async () => {
  let calls = 0;
  const events = [];
  const adapter = new Adapter({
    session: () => ({ requireApiKey: async () => "fixture" }),
    transportRetries: () => 1,
    logger: { warn: message => events.push(message) },
  });
  adapter.service = {
    routes: () => [{ models: [{ id: "m" }] }],
    async *stream() {
      calls++;
      if (calls === 1) throw { status: 502, code: "private-id", message: "private-upstream-echo" };
      yield { type: "finish" };
    },
  };
  for await (const _ of adapter.stream({ model: "m", messages: [] })) { /* drain */ }
  assert.equal(calls, 2);
  assert.equal(events.length, 1);
  assert.match(events[0], /502/);
  assert.deepEqual(adapter.recentStreams().map(e => [e.outcome, e.retries]), [["retried", 0], ["ok", 1]]);
  assert.doesNotMatch(JSON.stringify([events, adapter.recentStreams()]), /private/);
});

test("diagnostics never retain an error body or arbitrary upstream classification", async () => {
  const events = [];
  const adapter = new Adapter({
    session: () => ({ requireApiKey: async () => "fixture" }),
    logger: { warn: message => events.push(message) },
  });
  adapter.service = {
    routes: () => [{ models: [{ id: "m" }] }],
    async *stream() {
      throw { status: 400, failure: "private-class", code: "private-account", message: "private-prompt" };
    },
  };
  await assert.rejects(adapter.stream({ model: "m", messages: [] }).next());
  const [failure] = adapter.recentStreams();
  assert.equal(failure.status, 400);
  assert.equal(failure.outcome, "failed");
  assert.doesNotMatch(JSON.stringify([events, failure]), /private/);
});

test("a fresh install has no default model override or cross-profile cache", async () => {
  assert.doesNotMatch(await readFile(new URL("../cordis.patch.yml", import.meta.url), "utf8"), /id:\s*agent-default-model/);
  assert.notEqual(resolveConfig({}, "web").modelsCachePath, resolveConfig({}, "cli").modelsCachePath);
  assert.notEqual(resolveConfig({}, "开发").panelPath, resolveConfig({}, "运营").panelPath);
  assert.equal(resolveConfig({ panelPath: "/tmp/test-panel" }, "web").sharedPanelPath, undefined);
});

test("automatic model selection is explicitly opt-in", () => {
  assert.equal(resolveConfig({}).autoDefaultModel, false);
  assert.equal(resolveConfig({ autoDefaultModel: true }).autoDefaultModel, true);
});

import { FakeCredentials } from "./fake-world.mjs";
import { SessionStore } from "../lib/session.js";
const credentials = () => new FakeCredentials();

function fixture(shared, profile = "web", base = () => "https://one.example.org") {
  const account = { accessToken: "t", expiresAt: Date.now() + 3_600_000, accessExpiresAt: Date.now() + 3_600_000, user: { id: 10 }, userId: 10, email: "a@example.com" };
  let keys = [{ id: 71, name: "dsh", group_id: 2, status: "active", key: "sk-first" }];
  const store = new SessionStore({
    scope: "plugin", id: "session", credentials: () => shared,
    profile: () => profile || undefined, keyName: () => "dsh",
    apiKeyEnv: () => "KEY_" + profile, apiBase: base,
    api: {
      listKeys: async () => keys, revealKey: async () => "sk-first",
      refresh: async () => ({ access_token: "renewed", accessToken: "renewed" }),
    },
    listKeys: async () => keys,
  });
  return { store, account, setKeys: (value) => { keys = value; } };
}

test("adopted key cannot be used again after logout", async () => {
  const { store, account } = fixture(credentials());
  await store.write(account);
  assert.equal(await store.apiKey(), "sk-first");
  await store.clear();
  assert.equal(await store.apiKey(), undefined);
  assert.equal(await store.read(), undefined);
});

test("a late key listing cannot undo logout", async () => {
  const { store, account, setKeys } = fixture(credentials());
  await store.write(account);
  let finish;
  setKeys(new Promise((r) => { finish = r; }));
  const pending = store.apiKey();
  await new Promise((resolve) => setImmediate(resolve));
  await store.clear();
  finish([{ id: 71, name: "dsh", group_id: 2, key: "sk-first" }]);
  assert.equal(await pending, undefined);
  assert.equal(await store.apiKey(), undefined);
});

test("no fallback to another application's personal token", async () => {
  const { store, account, setKeys } = fixture(credentials());
  await store.write(account);
  setKeys([{ id: 72, name: "ci-private", group_id: 1, key: "sk-other" }]);
  assert.equal(await store.apiKey(), undefined);
});

test("site changes isolate both session and inference credential, including after restart", async () => {
  const shared = credentials();
  let url = "https://one.example.org";
  const { store, account } = fixture(shared, "web", () => url);
  await store.write(account);
  await store.setApiKey("sk-first");
  url = "https://two.example.org";
  for (const candidate of [store, fixture(shared, "web", () => url).store]) {
    assert.equal(await candidate.read(), undefined);
    assert.equal(await candidate.apiKey(), undefined);
  }
  url = "https://one.example.org";
  assert.equal(await store.apiKey(), "sk-first");
});

test("legacy login is claimed once, never inherited by a second profile or revived after sign-out", async () => {
  const shared = credentials();
  const legacy = fixture(shared, "");
  await legacy.store.write(legacy.account);
  const first = fixture(shared, "web").store;
  assert.equal((await first.read())?.accessToken, "t");
  assert.equal(await fixture(shared, "cli").store.read(), undefined);
  await first.clear();
  assert.equal(await fixture(shared, "web").store.read(), undefined);
});

test("independent profiles retain separate grant records for non-Latin names", async () => {
  const shared = credentials();
  const original = fixture(shared, "开发");
  await original.store.write(original.account);
  assert.equal(await fixture(shared, "运营").store.read(), undefined);
});

import { ModelCatalog } from "../lib/catalog.js";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("logout invalidates an in-flight catalog load and late writes to disk", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "dsh-catalog-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = join(home, "models.json");
  const answer = Promise.withResolvers();
  const catalog = new ModelCatalog({
    api: { gatewayModels: async () => answer.promise },
    apiBase: () => "https://one.example.org",
    apiKey: async () => "example",
    visibleModels: () => [],
    cachePath: () => path,
  });
  const pending = catalog.refresh("example");
  await new Promise((resolve) => setImmediate(resolve));
  await catalog.reset();
  answer.resolve({ data: [{ id: "account-a" }] });
  await pending.catch(() => undefined);
  assert.deepEqual(catalog.models, []);
  await assert.rejects(stat(path), { code: "ENOENT" });
});

test("logout during token rotation cannot restore the session", async () => {
  const shared = credentials();
  const { store, account } = fixture(shared);
  const fresh = Promise.withResolvers();
  const started = Promise.withResolvers();
  store.deps.api.refresh = async () => { started.resolve(); return fresh.promise; };
  await store.write({ ...account, refreshCookie: "c", refreshToken: "r", expiresAt: 1, accessExpiresAt: 1 });
  const pending = store.usable();
  await started.promise;
  await store.clear();
  fresh.resolve({ accessToken: "new", access_token: "new" });
  await assert.rejects(pending);
  assert.equal(await fixture(shared).store.read(), undefined);
});

test("DSH session titles are local by default, without checking credentials or contacting a model", async () => {
  const calls = [];
  const adapter = new Adapter({
    session: () => ({ requireApiKey: async () => { calls.push("key"); return "test-only"; } }),
    billableSessionTitles: () => resolveConfig({}).billableSessionTitles,
  });
  adapter.service = {
    routes: () => [{ models: [{ id: "example" }] }],
    async *stream() { calls.push("network"); yield { type: "text-delta", text: "upstream" }; },
  };
  const frame = (text) => ({
    model: "example",
    purpose: "session-title",
    messages: [{ role: "user", source: { kind: "dsh-session-title-llm" },
      content: [{ type: "text", text: "Generate the session title from this JSON array of human messages:\n" + JSON.stringify([{ seq: 8, text }]) }] }],
  });
  const chunks = await Array.fromAsync(adapter.stream(frame("整理项目资料\n核对进度")));
  assert.deepEqual(calls, []);
  assert.deepEqual(chunks.map((c) => c.type), ["block-start", "text-delta", "block-end", "finish"]);
  assert.match(chunks[1].text, /^整理项目资料/);
  assert.equal(chunks[2].block.text, chunks[1].text);
  assert.deepEqual(chunks[3].reason, { kind: "stop" });
  for (const request of [frame("password: private-pass"), frame("sk-123456789abcdefghijklmn"), frame("a@example.com"), { messages: [], purpose: "session-title" }]) {
    const local = await Array.fromAsync(adapter.stream(request));
    assert.ok(local[1].text.length > 0);
    assert.doesNotMatch(local[1].text, /private-pass|sk-|example\.com/);
  }
  assert.deepEqual(calls, []);
  // A chat message mentioning a title, compaction and other calls stay real.
  for (const purpose of [undefined, "compaction", "auto-review"]) {
    const answer = await Array.fromAsync(adapter.stream({ ...frame("title"), purpose }));
    assert.equal(answer[0].text, "upstream");
  }
  adapter.deps.billableSessionTitles = () => resolveConfig({ billableSessionTitles: true }).billableSessionTitles;
  const paid = await Array.fromAsync(adapter.stream(frame("explicit")));
  assert.equal(paid[0].text, "upstream");
  assert.equal(calls.filter(c => c === "network").length, 4);
});

import { requireHostAccess } from "../lib/host-access.js";

test("all registered routes require DSH admission even on a loopback listener", async () => {
  const replies = [];
  const raw = { path: "/status", kind: "exact", handler: () => { replies.push("authenticated"); } };
  for (const [connection, expected] of [
    [undefined, 503], [{}, 503], [{ admit: () => { throw new Error("offline"); } }, 503],
    [{ admit: () => ({ rejection: 401 }) }, 401], [{ admit: () => ({ rejection: 403 }) }, 403],
    [{ requestRejection: () => 401 }, 401],
  ]) {
    const guarded = requireHostAccess(raw, () => connection);
    assert.equal(guarded.auth, "required");
    const res = { setHeader() {}, end() {} };
    await guarded.handler({ socket: { remoteAddress: "127.0.0.1" } }, res);
    assert.equal(res.statusCode, expected);
  }
  assert.deepEqual(replies, []);
  await requireHostAccess(raw, () => ({ admit: () => ({ peer: {} }) })).handler({}, {});
  assert.deepEqual(replies, ["authenticated"]);
  await requireHostAccess(raw, () => undefined).handler({}, {}, { signal: new AbortController().signal });
  assert.deepEqual(replies, ["authenticated", "authenticated"]);
});

test("reads during a slow sign-out cannot recover the outgoing session or key", async () => {
  const saved = credentials();
  const { store, account } = fixture(saved);
  await store.write(account);
  await store.setApiKey("sk-private");
  let release;
  const blocked = new Promise((r) => { release = r; });
  const remove = saved.deleteRecord.bind(saved);
  saved.deleteRecord = async (ref) => { await blocked; return remove(ref); };
  const closing = store.clear();
  try {
    assert.equal(await store.read(), undefined);
    assert.equal(await store.apiKey(), undefined);
  } finally {
    release();
    await closing;
  }
  assert.equal(await store.read(), undefined);
  assert.equal(await store.apiKey(), undefined);
});

import { provisionAccount } from "../lib/provision.js";
import { NewApiApi } from "../lib/gateways/newapi/api.js";

test("temporary reveal failure does not create another token", async () => {
  let creates = 0;
  await assert.rejects(provisionAccount({
    existingSession: { userId: 1 }, keyName: "dsh",
    gateway: {
      profile: async () => ({}),
      listKeys: async () => [{ id: 1, name: "dsh" }],
      revealKey: async () => { throw new Error("rate limited"); },
      createKey: async () => { creates++; return { id: 2, key: "sk-created" }; },
    },
    saveSession: async () => {}, saveApiKey: async () => {}, refreshCatalog: async () => 0,
  }), { code: "key_unreadable" });
  assert.equal(creates, 0);
});

test("token lookup checks later pages and refuses missing or repeated pages", async () => {
  const gateway = new NewApiApi({ apiBase: () => "https://example.org", timeoutMs: () => 500 });
  let calls = 0;
  gateway.control = async (path) => {
    calls++;
    const page = Number(new URL(path, "https://example.org").searchParams.get("p"));
    return { payload: { success: true, data: { total: 2, page, items: [{ id: page, name: page === 2 ? "dsh" : "custom" }] } } };
  };
  const keys = await gateway.listKeys({});
  assert.equal(calls, 2);
  assert.deepEqual(keys.map((x) => x.name), ["custom", "dsh"]);
  for (const data of [{}, { total: 3, items: [{ id: 1 }] }]) {
    gateway.control = async () => ({ payload: { success: true, data } });
    await assert.rejects(gateway.listKeys({}), { code: "keys_unreadable" });
  }
});

import { buildFactTable, factsFromPricing, formatQuota, moneyFromStatus, pricePerMTokens, quoteContext } from "../lib/pricing.js";
import { GatewayError } from "../lib/util.js";

test("the token group changes only the quote, not the balance or historical debit", () => {
  const facts = { ratio: 0.5, completionRatio: 3, cacheRatio: 0.02 };
  const money = { displayType: "CNY", symbol: "¥", quotaPerUnit: 500000, rate: 1 };
  const quote = quoteContext(money, { default: 1, special: 1.5 }, "special", "default");
  assert.equal(quote.priceBasis, "token");
  assert.deepEqual(pricePerMTokens(facts, quote), { input: 1.5, output: 4.5, cached: 0.03 });
  assert.equal(formatQuota(500000, quote).text, "¥1.00");
  assert.equal(formatQuota(null, quote).text, "—");
  assert.equal(quoteContext(money, {}, "", "special").priceBasis, "base");
  assert.equal(factsFromPricing({ model_name: "test", model_ratio: null }).ratio, undefined);
  assert.equal(factsFromPricing({ model_name: "test", model_ratio: 1, cache_ratio: null }).cacheRatio, undefined);
  assert.equal(pricePerMTokens(facts, { ...quote, displayType: "TOKENS" }).input, 750000);
});

test("the binding remembers the actual token group across a restart", async () => {
  const shared = credentials();
  const { store, account } = fixture(shared);
  await store.write(account);
  await store.setApiKey("sk-first", "special");
  assert.equal((await fixture(shared).store.read()).tokenGroup, "special");
});

test("a mutating request cannot be replayed after its final read receives a 401", async () => {
  const { store, account } = fixture(credentials());
  await store.write({ ...account, refreshCookie: "test" });
  let written = 0;
  await assert.rejects(store.control(async () => {
    written++;
    throw new GatewayError("the follow-up read expired", { status: 401 });
  }, undefined, { replay: false }));
  assert.equal(written, 1);
});

test("diagnostics stay in one profile and drop in-flight completions on sign-out", async () => {
  const account = { epoch: 0, requireApiKey: async () => "fixture" };
  const adapter = new Adapter({ session: () => account });
  const other = new Adapter({ session: () => account });
  adapter.service = {
    routes: () => [{ models: [{ id: "abc" }] }],
    async *stream() { yield { type: "text-delta", text: "private" }; },
  };
  const send = () => adapter.stream({ model: "abc", messages: [] });
  for (let i = 0; i < 10; i++) for await (const _ of send()) { /* drain */ }
  assert.equal(adapter.recentStreams().length, 8);
  assert.equal(adapter.recentStreams().some((entry) => JSON.stringify(entry).includes("private")), false);
  assert.deepEqual(other.recentStreams(), []);
  const pending = send();
  await pending.next();
  account.epoch++;
  await pending.next();
  assert.deepEqual(adapter.recentStreams(), []);
  for await (const _ of send()) { /* drain */ }
  assert.equal(adapter.recentStreams().length, 1);
});

test("stopping a partial response records just one local attempt without retrying", async () => {
  const account = { epoch: 0, requireApiKey: async () => "fixture" };
  const adapter = new Adapter({ session: () => account, transportRetries: () => 3 });
  let calls = 0;
  let closed = 0;
  adapter.service = {
    routes: () => [{ models: [{ id: "abc" }] }],
    async *stream({ options }) {
      calls++;
      try {
        yield { type: "text-delta", text: "private response" };
        if (options.signal.aborted) return;
        yield { type: "finish", reason: { kind: "stop" } };
      } finally { closed++; }
    },
  };
  const start = (ctrl) => adapter.stream({ model: "abc", messages: [{ role: "user" }], signal: ctrl.signal });
  const outcomes = () => adapter.recentStreams().map((x) => x.outcome);
  const ctrl = new AbortController();
  const partial = start(ctrl);
  await partial.next();
  assert.deepEqual(outcomes(), []);
  ctrl.abort();
  await partial.return();
  await partial.return();
  assert.deepEqual(outcomes(), ["aborted"]);
  const noSignal = start(new AbortController());
  await noSignal.next();
  await noSignal.return();
  assert.deepEqual(outcomes(), ["aborted", "interrupted"]);
  const finish = start(new AbortController());
  await finish.next();
  assert.equal((await finish.next()).value.type, "finish");
  await finish.return();
  const soft = new AbortController();
  const cancelled = start(soft);
  await cancelled.next();
  soft.abort();
  assert.equal((await cancelled.next()).done, true);
  assert.deepEqual(outcomes(), ["aborted", "interrupted", "ok", "aborted"]);
  for (const entry of adapter.recentStreams()) {
    assert.equal(entry.retries, 0);
    assert.equal(entry.purpose, "chat");
    assert.ok(!JSON.stringify(entry).includes("private"));
  }
  const otherAccount = start(new AbortController());
  await otherAccount.next();
  account.epoch++;
  await otherAccount.return();
  assert.deepEqual(outcomes(), []);
  assert.equal(calls, 5);
  assert.equal(closed, 5);
});

test("usage hints only retain the declared request type and last role, never copy content", async () => {
  const account = { epoch: 1, requireApiKey: async () => "fixture" };
  let base = "https://before.invalid";
  let paidTitles = false;
  const adapter = new Adapter({
    session: () => account,
    apiBase: () => base,
    billableSessionTitles: () => paidTitles,
  });
  let calls = 0;
  adapter.service = {
    routes: () => [{ models: [{ id: "abc" }] }],
    async *stream() { calls++; yield { type: "text-delta", text: "private reply" }; },
  };
  const send = async (purpose, role = "user") => {
    const messages = [{ role, content: [{ type: "text", text: "private question" }] }];
    for await (const _ of adapter.stream({ model: "abc", messages, purpose, sessionId: "private-id" })) { /* drain */ }
  };
  await send("session-title");
  assert.equal(calls, 0);
  assert.deepEqual(adapter.recentStreams(), []);
  paidTitles = true;
  const begin = Date.now();
  for (const [purpose, role] of [
    [undefined, "user"], [undefined, "tool"], ["compaction", "tool"], ["session-title", "user"],
    ["auto-review", "user"], ["timeline-report", "user"], ["private-unrecognized", "user"],
    [undefined, "assistant"],
  ]) await send(purpose, role);
  const entries = adapter.recentStreams();
  assert.equal(calls, 8);
  assert.deepEqual(entries.map(x => x.purpose), [
    "chat", "tool-followup", "compaction", "session-title", "auto-review", "timeline-report", "other", "other",
  ]);
  assert.ok(entries.every(x => Number.isSafeInteger(x.startedAt) && x.startedAt >= begin && x.startedAt <= x.at));
  assert.ok(!JSON.stringify(entries).includes("private"));
  base = "https://after.invalid";
  assert.deepEqual(adapter.recentStreams(), []);
  await send(undefined);
  assert.equal(adapter.recentStreams().length, 1);
  account.epoch++;
  assert.deepEqual(adapter.recentStreams(), []);
});

test("a site change during credential resolution prevents transport", async () => {
  let base = "https://before.invalid";
  const adapter = new Adapter({
    apiBase: () => base,
    session: () => ({ requireApiKey: async () => { base = "https://after.invalid"; return "old"; } }),
  });
  adapter.service = { routes: () => assert.fail("no transport after a site change") };
  await assert.rejects(adapter.stream({ model: "abc", messages: [] }).next(), { code: "account_changed" });
});

test("diagnostic errors do not reflect signed URLs, cookies, passwords or keys", async () => {
  const { redactSecrets } = await import("../lib/util.js");
  const { plainText } = await import("../lib/adapter.js");
  const samples = [
    'https://example.org/checkout/PC1?expires=2&token=private-value',
    'new_api_refresh=private-value; HttpOnly', 'Bearer private-value',
    'sk-private-value', 'password=private-value', 'https://id:private-value@site.test',
    JSON.stringify({ access_token: "private-value", password: 'quote" private-value' }),
    JSON.stringify({ accessToken: "private-value", refreshToken: "private-value", newPassword: "private-value",
      apiKey: "private-value", redeemCode: "private-value", expectedViewId: "private-value" }),
    'X-API-Key: private-value', 'X-DSH-Account-View: private-value', 'Cookie: session=private-value; other=private-value',
    'https://example.org/checkout/PC1?sign=private-value&sig=private-value&apiKey=private-value',
    'refreshToken=private-value&newPassword=private-value&redeemCode=private-value',
    'Authorization: Basic private-value', 'Set-Cookie: session=private-value; Path=/; HttpOnly',
    'accessToken: private-value', '{"refreshToken":"private-value',
    'password="several words private-value"', 'api_key=private-value',

  ];
  for (const sample of samples) {
    assert.doesNotMatch(redactSecrets(sample), /private-value/);
    assert.doesNotMatch(plainText(sample), /private-value/);
  }
});

test("a mismatched gateway cannot consume a legacy session before its owner upgrades", async () => {
  const shared = credentials();
  const legacy = fixture(shared, "");
  await legacy.store.write(legacy.account);
  // Earlier releases persisted a grant without the new site marker.
  const record = [...shared.records.values()].find(row => row.kind === "grant");
  delete record.payload.siteBase;
  const wrong = fixture(shared, "foreign");
  wrong.store.deps.acceptLegacySite = async () => false;
  assert.equal(await wrong.store.read(), undefined);
  assert.equal(await wrong.store.apiKey(), undefined);
  const right = fixture(shared, "original");
  right.store.deps.acceptLegacySite = async () => true;
  assert.equal((await right.store.read()).email, legacy.account.email);
});

test("malformed site pricing cannot masquerade as free calls or a trusted rate", () => {
  const money = { displayType: "CNY", symbol: "¥", quotaPerUnit: 500000, rate: 1 };
  for (const malformed of [null, false, true, [], [2], " ", "0xF", "1e999", "100,000", {}]) {
    const row = { model_name: "test", model_ratio: malformed, cache_ratio: malformed };
    assert.equal(factsFromPricing(row).ratio, undefined);
    assert.equal(factsFromPricing({ ...row, model_ratio: 1 }).cacheRatio, undefined);
    assert.equal(factsFromPricing({ ...row, quota_type: 1, model_price: malformed }).perCall, undefined);
    assert.equal(buildFactTable({ group_ratio: { pro: malformed } }).groupRatio.pro, undefined);
    assert.equal(quoteContext(money, { pro: malformed }, "pro").priceBasis, "base");
    assert.equal(moneyFromStatus({ price: malformed }).priceRatio, undefined);
    assert.equal(pricePerMTokens({ ratio: malformed }, money), undefined);
    assert.equal(formatQuota(malformed, money).text, "—");
    assert.equal(formatQuota(malformed, money).amount, null);
  }
  assert.equal(factsFromPricing({ model_name: "zero", model_ratio: "0" }).ratio, 0);
  assert.equal(factsFromPricing({ model_name: "test", model_ratio: "0.5", cache_ratio: "0" }).cacheRatio, 0);
  assert.equal(formatQuota("1e2", money).text, "¥0.0002");
  assert.equal(formatQuota(0.2, { ...money, displayType: "TOKENS" }).text, "0.20 额度");
});

test("micro-debits remain visible on either side of a whole unit", () => {
  const money = { displayType: "CNY", symbol: "¥", quotaPerUnit: 500000, rate: 1 };
  assert.equal(formatQuota(499923, money).text, "¥0.999846");
  assert.equal(formatQuota(77, money).text, "¥0.000154");
  assert.equal(formatQuota(500000077, money).text, "¥1000.000154");
  assert.equal(formatQuota(-1, money).text, "-¥0.000002");
  assert.match(formatQuota(1, { ...money, quotaPerUnit: 1e14 }).text, /1(?:\.0+)?e-14/);
  assert.equal(formatQuota(0, money).text, "¥0.00");
});

import { PanelStore } from "../lib/panel-store.js";

test("only a positive safe integer can confer key ownership, even after restart", async (t) => {
  const { writeFile } = await import("node:fs/promises");
  const home = await mkdtemp(join(tmpdir(), "dsh-key-ownership-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = () => join(home, "panel.json");
  const open = async () => {
    const store = new PanelStore({ path });
    await store.load();
    return store;
  };
  for (const invalid of [null, false, true, 0, -4, 1.5, "7", "", 2 ** 53, undefined]) {
    await writeFile(path(), JSON.stringify({ managedKeyId: invalid, visible: ["keep-me"] }));
    const store = await open();
    assert.equal(store.managedKeyId(), undefined);
    await store.setManagedKeyId(7);
    assert.equal((await open()).managedKeyId(), 7);
    // A new credential without a usable id cannot inherit the previous one's ownership.
    await store.setManagedKeyId(invalid);
    assert.equal(store.managedKeyId(), undefined);
    const fresh = await open();
    assert.equal(fresh.managedKeyId(), undefined);
    assert.deepEqual(fresh.visible(), ["keep-me"]);
  }
});

test("copy never reveals the API credential, including a denied clipboard", async () => {
  const { runInNewContext } = await import("node:vm");
  const client = await readFile(new URL("../lib/client.js", import.meta.url), "utf8");
  const example = "sk-synthetic-do-not-show";
  for (const denied of [false, true]) {
    let definition;
    let writes = 0;
    const controls = new Map();
    const effects = [];
    const timers = [];
    const updates = [];
    const react = {
      Component: class {},
      createElement(type, props, ...children) {
        if (props?.["aria-label"]) controls.set(props["aria-label"], props);
        return { type, props, children };
      },
      useState: (initial) => [typeof initial === "function" ? initial() : initial, (value) => updates.push(value)],
      useEffect: (fn) => effects.push(fn),
      useCallback: (fn) => fn,
      useMemo: (fn) => fn(),
      useRef: (current) => ({ current }),
    };
    const window = { __ModuleLoader__: { load: (module) => { definition = module; } } };
    runInNewContext(client, {
      window, console, URL, AbortController,
      navigator: { clipboard: { writeText: async (value) => {
        assert.equal(value, example);
        writes++;
        if (denied) throw new Error("clipboard denied");
      } } },
      setTimeout: (fn, ms) => timers.push({ fn, ms }),
      clearTimeout() {},
    });
    const ui = definition.factory(() => react);
    const tree = ui.AccountTab({
      state: { userId: 1, user: { id: 1 }, hasKey: true, keyMasked: "sk-sy…how", apiBase: "https://example.org" },
      pending: false, steps: [], onReveal: async () => example,
    });
    for (const effect of effects) effect();
    assert(!JSON.stringify(tree).includes(example));
    const copy = controls.get("复制 API 令牌");
    assert(copy && !copy.disabled);
    await copy.onClick();
    assert.equal(writes, 1);
    assert(!JSON.stringify(updates).includes(example), "no state update contains the secret after copy");
    const eye = controls.get("显示 API 令牌");
    assert(eye && !eye.disabled);
    await eye.onClick();
    assert(JSON.stringify(updates).includes(example), "only explicit disclosure shows the key");
    const timer = timers.find((item) => item.ms === 8000);
    assert(timer, "explicit disclosure must expire after eight seconds");
    const mark = updates.length;
    timer.fn();
    assert(updates.length > mark && !JSON.stringify(updates.slice(mark)).includes(example));
  }
});

test("numeric profile strings stay usable and malformed quota stays unknown", async () => {
  const api = new NewApiApi({ apiBase: () => "https://example.org", timeoutMs: () => 500 });
  const load = async (quota) => {
    api.control = async () => ({ payload: { success: true, data: {
      quota, used_quota: "0", request_count: "8", group: "default",
    } } });
    return api.profile({});
  };
  for (const value of [null, undefined, false, true, [], [2], {}, " ", "", "0xF", "1e309"]) {
    assert.equal((await load(value)).quota, undefined);
  }
  assert.deepEqual(await load(" 500000 "), { quota: 500000, used_quota: 0, request_count: 8, group: "default" });
  assert.equal((await load("0")).quota, 0);
  assert.equal((await load(-50)).quota, -50);
});

test("a redemption with no numeric amount does not turn into zero or guessed credit", async () => {
  const api = new NewApiApi({ apiBase: () => "https://example.org", timeoutMs: () => 500 });
  const read = async (data) => {
    api.control = async () => ({ payload: { success: true, data } });
    return (await api.redeem({}, "EXAMPLE")).added;
  };
  for (const value of [null, false, [], [10], {}, " ", "", "0x20", "1e9999"]) {
    assert.equal(await read(value), undefined);
  }
  assert.equal(await read(0), 0);
  assert.equal(await read(" 1000 "), 1000);
});

test("a missing or malformed ledger never becomes an empty statement", async () => {
  const api = new NewApiApi({ apiBase: () => "https://example.org", timeoutMs: () => 500 });
  const set = (data) => { api.control = async () => ({ payload: { success: true, data } }); };
  for (const bad of [{}, null, { items: [null] }, { items: [{}] }, { items: [], total: 4 }, { items: "unavailable" }]) {
    set(bad);
    await assert.rejects(api.logs({}), { code: "usage_unavailable" });
  }
  set({ items: [], total: 0 });
  assert.deepEqual((await api.logs({})).items, []);
  set({ items: [{ created_at: 1800000000, quota: false, prompt_tokens: [], type: 2, model_name: "demo" }] });
  const log = await api.logs({});
  assert.equal(log.total, 1);
  assert.equal(log.items[0].quota, undefined);
  assert.equal(log.items[0].prompt_tokens, undefined);
  set([]);
  assert.deepEqual(await api.quotaDates({}), []);
  const valid = { created_at: 1800000000, quota: 23 };
  for (const bad of [null, {}, [valid, null], [valid, {}], [valid, { quota: 1, created_at: "bad" }],
    ...[false, null, "", " ", [], {}, "bad", "Infinity"].map((quota) => [valid, { ...valid, quota }])]) {
    set(bad);
    await assert.rejects(api.quotaDates({}), { code: "usage_unavailable" });
  }
  set([valid, { timestamp: "1800000000000", used_quota: "-4" }, { ...valid, quota: 0 }]);
  assert.deepEqual(await api.quotaDates({}), [valid, { ...valid, quota: -4 }, { ...valid, quota: 0 }]);
});

test("no renewal when the site changes while reading the account", async () => {
  let site = "https://one.example.org";
  const { store, account } = fixture(credentials(), "web", () => site);
  await store.write({ ...account, accessExpiresAt: 1, refreshCookie: "test-grant" });
  let rotations = 0;
  store.deps.api.refresh = async () => { rotations++; return { accessToken: "old-rotation", refreshCookie: "old-next" }; };
  const read = store.read.bind(store);
  store.read = async () => {
    const stored = await read();
    site = "https://other.example.org";
    return stored;
  };
  const result = await Promise.allSettled([store.usable()]);
  assert.equal(rotations, 0);
  assert.equal(result[0].status, "rejected");
  site = "https://one.example.org";
  assert.equal((await read()).accessToken, account.accessToken);
});

test("explicit login wins over an older rotation for the same account", async () => {
  for (const denied of [false, true]) {
    const { store, account } = fixture(credentials());
    const reply = Promise.withResolvers();
    const started = Promise.withResolvers();
    store.deps.api.refresh = () => { started.resolve(); return reply.promise; };
    await store.write({ ...account, accessExpiresAt: 1, refreshCookie: "test-grant" });
    const pending = Promise.allSettled([store.usable()]);
    await started.promise;
    await store.write({ ...account, accessToken: "signed-in-again" }, { login: true });
    if (denied) reply.reject(new GatewayError("expired", { status: 401, code: "re_auth_required" }));
    else reply.resolve({ accessToken: "old-rotation", refreshCookie: "old-next" });
    const [old] = await pending;
    assert.equal((await store.read())?.accessToken, "signed-in-again");
    assert.equal(old.status, "rejected");
  }
});

test("a late 401 cannot retry a refresh already known to be invalid", async () => {
  const { store, account } = fixture(credentials());
  await store.write({ ...account, refreshCookie: "test-only" });
  const delayed = Promise.withResolvers();
  const started = Promise.withResolvers();
  let count = 0;
  const expired = new GatewayError("expired", { status: 401, code: "re_auth_required" });
  store.deps.api.refresh = async () => { count++; throw expired; };
  const slow = assert.rejects(store.control(() => { started.resolve(); return delayed.promise; }));
  await started.promise;
  await assert.rejects(store.control(async () => { throw expired; }));
  delayed.reject(expired);
  await slow;
  assert.equal((await store.read()).accessToken, "");
  assert.equal(count, 1);
});

test("sidebar waits for initial DSH sessions even when the public snapshot has no state field", async () => {
  const { runInNewContext } = await import("node:vm");
  const client = await readFile(new URL("../lib/client.js", import.meta.url), "utf8");
  for (const [snapshot, disabled] of [
    [{ phase: "pending" }, true], // DSH 0.3 exposes phase but not the private manager's state.
    [{ phase: "pending", state: "loading" }, true],
    [{ phase: "ready" }, false],
    [{ phase: "pending", state: "error" }, false],
    [{}, false],
    [null, false],
  ]) {
    let definition;
    const react = {
      Component: class {},
      createElement: (type, props, ...children) => ({ type, props, children }),
      useState: init => [typeof init === "function" ? init() : init, () => {}],
      useEffect() {},
    };
    const window = { __ModuleLoader__: { load: module => { definition = module; } } };
    runInNewContext(client, { window, console, URL, AbortController });
    const ui = definition.factory(() => react);
    const list = { getSnapshot: () => snapshot, subscribe: () => () => {} };
    ui.apply({ get: name => name === "sessions" ? { list } : null, slots: { inject() {}, register() {} }, effect() {} });
    ui.statusStore.state = { loggedIn: false, showSidebarQuota: true };
    const button = ui.SidebarCardInner();
    assert.equal(button.type, "button");
    assert.equal(!!button.props.disabled, disabled, JSON.stringify(snapshot));
    if (disabled) assert.equal(button.props["aria-busy"], "true");
    else assert.equal(typeof button.props.onClick, "function");
  }
});

test("a late automatic key adoption preserves an explicit choice and its group", async () => {
  const { store, account, setKeys } = fixture(credentials());
  await store.write(account);
  let finish;
  setKeys(new Promise(resolve => { finish = resolve; }));
  const listing = store.apiKey();
  await new Promise(resolve => setImmediate(resolve));
  await store.setApiKey("sk-explicit", "chosen");
  const revision = store.keyRevision;
  finish([{ id: 71, name: "dsh", status: "active", groupId: "older", key: "sk-first" }]);
  assert.equal(await listing, "sk-explicit");
  assert.equal(await store.apiKey(), "sk-explicit");
  assert.equal((await store.read()).tokenGroup, "chosen");
  assert.equal(store.adoption(), undefined);
  assert.equal(store.keyRevision, revision);
  await store.setApiKey("sk-explicit", "chosen");
  assert.equal(store.keyRevision, revision);
});

test("a key replacement during preparation prevents a request under the stale key", async () => {
  const account = { epoch: 3, keyRevision: 0, requireApiKey: async () => { account.keyRevision++; return "fixture"; } };
  const adapter = new Adapter({ session: () => account });
  let sent = 0;
  adapter.service = {
    routes: () => [{ models: [{ id: "old" }] }],
    async *stream() { sent++; yield { type: "finish", reason: { kind: "stop" } }; },
  };
  await assert.rejects(adapter.stream({ model: "old", messages: [] }).next(), { code: "account_changed" });
  assert.equal(sent, 0);
});

test("a login, key or site change stops late chunks without a second attempt", async () => {
  for (const changed of ["epoch", "keyRevision", "site"]) {
    const account = { epoch: 1, keyRevision: 1, requireApiKey: async () => "fixture" };
    let base = "https://one.example", sent = 0, closed = 0;
    const adapter = new Adapter({ session: () => account, apiBase: () => base, transportRetries: () => 1 });
    adapter.service = {
      routes: () => [{ models: [{ id: "old" }] }],
      async *stream() {
        sent++;
        try {
          yield { type: "text-delta", text: "first" };
          yield { type: "text-delta", text: "private-late" };
          yield { type: "finish", reason: { kind: "stop" } };
        } finally { closed++; }
      },
    };
    const stream = adapter.stream({ model: "old", messages: [] });
    assert.equal((await stream.next()).value.text, "first");
    if (changed === "site") base = "https://two.example";
    else account[changed]++;
    await assert.rejects(stream.next(), (error) => {
      assert.ok(error instanceof HarnessError, "DSH must retain the reason for stopping the old turn");
      assert.equal(error.code, "account_changed");
      assert.match(error.message, /核对用量/);
      return true;
    });
    assert.deepEqual([sent, closed], [1, 1]);
    assert.deepEqual(adapter.recentStreams(), []);
  }
});

test("the bundled verification command only checks the existing key's catalogue, including legacy options", async () => {
  const { spawnSync } = await import("node:child_process");
  const runner = [
    'import assert from "node:assert/strict";',
    'import { FakeGateway } from "./test/fake-world.mjs";',
    'const fake = new FakeGateway();',
    'if (process.env.WITH_KEY === "1") fake.tokens.push({ id: 81, name: "dsh", key: "only-local-private-key", status: 1 });',
    'globalThis.fetch = (url, init) => {',
    '  assert.equal(new URL(url).origin, "https://verify.example");',
    '  return fake.fetch(url, init);',
    '};',
    'process.on("exit", () => {',
    '  const reads = fake.calls.filter(x => x.path.startsWith("/v1/")).map(x => [x.method, x.path]);',
    '  assert.deepEqual(reads, process.env.WITH_KEY === "1" ? [["GET", "/v1/models"]] : []);',
    '  assert(!fake.calls.some(x => x.method === "POST" && x.path === "/api/token/"));',
    '});',
    'await import("./scripts/verify-live.mjs");',
  ].join("\n");
  for (const [hasKey, model, exit] of [["1", "cheap-chat", 0], ["1", "missing", 1], ["0", "cheap-chat", 1]]) {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", runner], {
      cwd: new URL("../", import.meta.url), encoding: "utf8", timeout: 8000,
      env: { DSHAPI_SITE: "https://verify.example", DSHAPI_USER: "user", DSHAPI_PASSWORD: "secret",
        DSHAPI_MODEL: model, DSHAPI_ALLOW_BILLABLE: "1", WITH_KEY: hasKey },
    });
    assert.equal(result.status, exit, result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /only-local-private-key|secret|AssertionError|Error \[/);
    assert.match(result.stdout, /不调用模型/);
  }
});

test("a DSH turn cannot send its tool result through a later account, key or site", async () => {
  for (const changed of ["epoch", "keyRevision", "site"]) {
    let base = "https://one.example", sent = 0, reads = 0;
    const account = { epoch: 1, keyRevision: 1, requireApiKey: async () => { reads++; return "fixture"; } };
    const adapter = new Adapter({ session: () => account, apiBase: () => base, transportRetries: () => 1 });
    adapter.service = {
      routes: () => [{ models: [{ id: "sample" }] }],
      async *stream() { sent++; yield { type: "finish", reason: { kind: "stop" } }; },
    };
    const run = async (signal) => {
      const stream = adapter.stream({ sessionId: "synthetic", model: "sample", messages: [], signal });
      for await (const event of stream) assert.equal(event.type, "finish");
    };
    const first = new AbortController().signal;
    await run(first);
    await run(first);
    if (changed === "site") base = "https://two.example";
    else account[changed]++;
    await assert.rejects(run(first), (error) => {
      assert.ok(error instanceof HarnessError, "DSH must retain the reason for stopping the old turn");
      assert.equal(error.code, "account_changed");
      assert.match(error.message, /续答/);
      return true;
    });
    assert.deepEqual([reads, sent], [2, 2]);
    await run(new AbortController().signal);
    await assert.rejects(run(first), { code: "account_changed" });
    assert.deepEqual([reads, sent], [3, 3]);
  }
});

test("structured errors mask nested and JSON header values before reaching the panel", async () => {
  const { readEnvelope, redactSecrets } = await import("../lib/util.js");
  const marker = "OnlyForThisTest42";
  const headers = { "X-API-Key": marker, "X-DSH-Account-View": marker };
  for (const text of [
    JSON.stringify({ headers }),
    JSON.stringify({ headers: { "x-api-key": [marker], Cookie: ["sid=" + marker] } }),
    JSON.stringify({ cause: JSON.stringify({ access_token: marker }) }),
    JSON.stringify({ error: JSON.stringify({ reason: JSON.stringify({ password: marker }) }) }),
    "{'apiKey': '" + marker + "'}",
    "?api-key=" + marker + "&another=1",
  ]) {
    assert.ok(!redactSecrets(text).includes(marker));
    const reply = new Response(JSON.stringify({ code: "denied", message: text }), { status: 400 });
    await assert.rejects(readEnvelope(reply), (e) =>
      e.code === "denied" && e.status === 400 && !e.message.includes(marker));
  }
});

test("structured errors use machine codes and never copy a credential-bearing sentence as a code", async () => {
  const { readEnvelope } = await import("../lib/util.js");
  const marker = "OnlyForThisTest42";
  for (const status of [200, 401]) {
    const failure = (code) => readEnvelope(new Response(
      JSON.stringify({ success: false, code, message: "Request refused" }), { status }));
    for (const invalid of ["Bearer " + marker, "sk-" + marker, "/fake?sign=" + marker,
      JSON.stringify({ headers: { cookie: marker } }), "a".repeat(300)]) {
      await assert.rejects(failure(invalid), (e) =>
        e.code === "upstream" && !e.message.includes(marker) && e.status === status);
    }
    for (const expected of ["insufficient_quota", "AUTH.FAILED", "E-invalid-401", "code_007"]) {
      await assert.rejects(failure(expected), (e) => e.code === expected && e.status === status);
    }
  }
});

test("inconsistent key pages cannot authorize creating or choosing a key", async () => {
  let response;
  const gateway = new NewApiApi({ apiBase: () => "https://example.org", timeoutMs: () => 500 });
  gateway.control = async () => ({ payload: { success: true, data: response } });
  const one = { id: 1, name: "custom" };
  for (const data of [
    { total: 2, items: [one, { id: "1", name: "dsh" }] },
    { total: 1, items: [one, { id: 2 }] },
    { total: 1, items: [{ id: true }] },
    { total: 1, items: [{ id: [2] }] },
    { total: "1", items: [{ id: "2e1" }] },
    { total: 1, page: 2, items: [one] },
    ...[-1, false, "", "  ", null, "1.4", [], 0.1].map((total) => ({ total, items: [] })),
  ]) {
    response = data;
    await assert.rejects(gateway.listKeys({}), { code: "keys_unreadable" });
  }
  response = { page: "1", total: "1", items: [{ id: "12", name: "dsh" }] };
  assert.equal(Number((await gateway.listKeys({}))[0].id), 12);
  response = { items: [one] };
  assert.equal((await gateway.listKeys({})).length, 1);
  response = { total: 0 };
  assert.equal((await gateway.listKeys({})).length, 0);
});

test("key creation selects only eligible new keys from the requested group", async () => {
  const gateway = new NewApiApi({ apiBase: () => "https://example.org", timeoutMs: () => 500 });
  let rows = [];
  let after = [];
  const revealed = [];
  gateway.listKeys = async () => rows;
  gateway.control = async () => { rows = after; return { payload: { success: true } }; };
  gateway.revealKey = async (_, id) => { revealed.push(id); return "sk-fixture"; };
  const exact = { id: 2, name: "dsh", status: 1, groupId: "requested" };
  const other = { ...exact, id: 3, groupId: "other" };
  const create = (groupId = "requested") => gateway.createKey({}, { name: "dsh", groupId });
  for (const rejected of [[other], [{ ...exact, status: 2 }], [{ ...exact, status: 4 }]]) {
    rows = [];
    after = rejected;
    await assert.rejects(create(), { code: "key_not_listed" });
  }
  rows = [];
  after = [other, exact];
  await assert.rejects(create(""), { code: "key_not_listed" });
  assert.deepEqual(revealed, []);
  rows = [];
  assert.equal((await create()).id, 2);
  assert.deepEqual(revealed, [2]);
  rows = [];
  after = [exact, { ...exact, id: 4 }];
  assert.equal((await create()).managed, false);
});

test("a key that appeared between login and creation is reused without claiming ownership", async () => {
  const gateway = new NewApiApi({ apiBase: () => "https://example.org", timeoutMs: () => 500 });
  let reads = 0, creates = 0, managed = 0, cleared = 0;
  const saved = [];
  gateway.profile = async () => ({});
  gateway.listKeys = async () => ++reads === 1 ? [] : [{ id: 7, name: "dsh", status: 1, groupId: "team" }];
  gateway.control = async () => { creates++; return { payload: { success: true } }; };
  gateway.revealKey = async (_, id) => { assert.equal(id, 7); return "sk-fixture"; };
  const result = await provisionAccount({
    existingSession: { username: "fixture" }, gateway, keyName: "dsh", group: "team",
    saveSession: async () => {}, saveApiKey: async (_, group) => { saved.push(group); },
    recordManagedKey: async () => { managed++; }, clearManagedKeyId: async () => { cleared++; },
    refreshCatalog: async () => 1,
  });
  assert.ok(result.ready);
  assert.ok(result.steps.some((step) => step.id === "key-reuse" && step.ok));
  assert.deepEqual(saved, ["team"]);
  assert.deepEqual({ reads, creates, managed, cleared }, { reads: 2, creates: 0, managed: 0, cleared: 1 });
});
