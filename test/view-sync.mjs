import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setImmediate as settled } from "node:timers/promises";
import { makeRoutes } from "../lib/routes.js";

test("the transport resolves entirely inside the plugin except for the host credential interface", async () => {
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url)));
  assert.deepEqual(Object.keys(pkg.dependencies ?? {}), []);
  assert.ok(pkg.peerDependencies["@deepseek-ai/schemastery"]);
  const text = await readFile(new URL("../lib/openai-transport.js", import.meta.url), "utf8");
  assert.deepEqual([...text.matchAll(/^import .* from "(.*)";$/gm)].map(x => x[1]), ["@deepseek-ai/dsh-credentials"]);
  assert.doesNotMatch(text, /import\(|require\(|new WebSocket/);
  const { loadTransport } = await import("../lib/adapter.js");
  const transport = await loadTransport();
  assert.equal(typeof transport.OpenAiLlmService, "function");
  assert.deepEqual(Object.keys(transport), ["OpenAiLlmService"]);
});

test("the local view endpoint rejects anonymous view checks before reading any gateway data", async () => {
  let reads = 0;
  const unavailable = () => { reads++; throw new Error("unexpected read"); };
  const routes = makeRoutes({
    cfg: () => ({ apiBase: "https://fixture.example" }),
    session: { epoch: 2, keyRevision: 1, read: unavailable, apiKey: unavailable },
    api: {}, gateway: {}, catalog: { load: unavailable, snapshot: unavailable }, panel: {},
  });
  const route = routes.find(r => r.path.endsWith("/view"));
  assert.ok(route);
  for (const id of [undefined, "", "previous"]) {
    const headers = { host: "127.0.0.1:1234", origin: "http://127.0.0.1:1234" };
    if (id !== undefined) headers["x-dsh-account-view"] = id;
    let body;
    const res = { setHeader() {}, end(s) { body = JSON.parse(s); } };
    await route.handler({ method: "GET", headers, socket: { remoteAddress: "127.0.0.1" } }, res);
    assert.equal(res.statusCode, 409);
    assert.equal(body.code, "account_changed");
    assert.equal(body.data, undefined);
  }
  assert.equal(reads, 0);
});

function account(viewId, model = "first") {
  return {
    loggedIn: true, viewId, apiBase: "https://fixture.example", userId: 21, user: { id: 21 },
    modelChoice: { supported: true, current: model, missing: false },
  };
}

async function fixture(t) {
  const source = await readFile(new URL("../lib/client.js", import.meta.url), "utf8");
  const entry = "const inject = [\"slots\"];";
  assert.equal(source.split(entry).length, 2);
  const queue = [], remote = new EventTarget(), window = new EventTarget(), document = new EventTarget();
  document.visibilityState = "visible";
  let hook;
  window.__ModuleLoader__ = { load(value) { hook = value; } };
  const request = (path, init) => new Promise(resolve => queue.push({
    path, init,
    answer(data, code, status = code ? 409 : 200, steps) {
      resolve({ status, json: async () => ({ ok: !code, data, code, steps }) });
    },
  }));
  const take = "return { call, statusStore, watchView, reportForView };\n    ";
  new Function("window", "document", "fetch", source.replace(entry, take + entry))(window, document, request);
  const { statusStore: store, watchView, call, reportForView } = hook.factory(() => ({ Component: class {} }));
  const service = {
    $on(name, fn) {
      remote.addEventListener(name, fn);
      return () => remote.removeEventListener(name, fn);
    },
  };
  store.accept(account("A"));
  const dispose = watchView({ get: name => name === "remote" ? service : undefined });
  t.after(dispose);
  const emit = name => remote.dispatchEvent(new Event(name));
  return { store, emit, window, document, queue, dispose, call, reportForView };
}

test("a login report stays with one verified view, including a same-user sign-in", async t => {
  const { reportForView } = await fixture(t);
  const report = { viewId: "A", steps: [{ detail: "first-account-only" }] };
  assert.equal(reportForView(account("A"), report), report);
  assert.equal(reportForView(account("B"), report), null);
  assert.equal(reportForView(null, report), null);
  assert.equal(reportForView({ ...account("A"), loggedIn: false }, report), null);
  assert.equal(reportForView(account(""), { ...report, viewId: "" }), null);
  assert.equal(reportForView(account("A"), undefined), null);
});

function checkLocal(row, view) {
  assert.ok(row);
  assert.equal(row.path.split("/").at(-1), "view");
  assert.equal(row.init.method, "GET");
  assert.equal(row.init.headers["X-DSH-Account-View"], view);
  assert.equal(row.init.body, undefined);
}

test("default settings events merge the confirmed choice, with at most one local check in flight", async t => {
  const { store, emit, queue } = await fixture(t);
  emit("settings/document-updated");
  for (let i = 0; i < 15; i++) emit("llm/adapters-updated");
  await settled();
  assert.equal(queue.length, 1);
  checkLocal(queue[0], "A");
  queue.shift().answer({ viewId: "A", modelChoice: account("A", "second").modelChoice });
  await settled();
  assert.equal(store.state.modelChoice.current, "second");
  assert.equal(store.state.userId, 21);
  assert.equal(queue.length, 1);
  checkLocal(queue[0], "A");
  queue.shift().answer({ viewId: "A", modelChoice: account("A", "third").modelChoice });
  await settled();
  assert.equal(store.state.modelChoice.current, "third");
  assert.equal(queue.length, 0);
});

test("an old status cannot undo a newer local default confirmation", async t => {
  const { store, emit, queue } = await fixture(t);
  const refresh = store.refresh();
  const slow = queue.shift();
  emit("settings/document-updated");
  await settled();
  checkLocal(queue[0], "A");
  queue.shift().answer({ viewId: "A", modelChoice: account("A", "confirmed").modelChoice });
  await settled();
  slow.answer({ ...account("A"), quota: 123 });
  await refresh;
  assert.equal(store.state.modelChoice.current, "confirmed");
  assert.equal(store.state.quota, 123);
});

test("an account event retires an open page, including delayed reads and later automatic refreshes", async t => {
  const { store, emit, queue, window } = await fixture(t);
  const refresh = store.refresh();
  const slow = queue.shift();
  emit("credentials/record-updated");
  await settled();
  checkLocal(queue[0], "A");
  queue.shift().answer(undefined, "account_changed");
  await settled();
  assert.equal(store.state, null);
  assert.ok(store.changeNotice);
  slow.answer(account("A"));
  await refresh;
  window.dispatchEvent(new Event("focus"));
  await store.refresh();
  assert.equal(store.state, null);
  assert.equal(queue.length, 0);
  const explicit = store.refresh(true);
  queue.shift().answer(account("B"));
  await explicit;
  assert.equal(store.state.viewId, "B");
});

test("a late mismatch never hides the replacement login, and disposal detaches all listeners", async t => {
  const { store, emit, queue, window, dispose } = await fixture(t);
  emit("credentials/reference-updated");
  await settled();
  checkLocal(queue[0], "A");
  store.accept(account("B"));
  queue.shift().answer(undefined, "account_changed");
  await settled();
  assert.equal(store.state.viewId, "B");
  dispose();
  emit("llm/adapters-updated");
  window.dispatchEvent(new Event("focus"));
  await settled();
  assert.equal(queue.length, 0);
});

test("a stale GET on a restored tab cannot expose a new login without confirmation", async t => {
  const { store, queue, window } = await fixture(t);
  window.dispatchEvent(new Event("pageshow"));
  await settled();
  checkLocal(queue[0], "A");
  queue.shift().answer(account("B"));
  await settled();
  assert.equal(store.state, null);
  assert.ok(store.changeNotice);
});

test("a delayed directory projection wakes the model switch without a fixed sleep", async () => {
  const source = await readFile(new URL("../lib/client.js", import.meta.url), "utf8");
  let hook;
  const window = { __ModuleLoader__: { load(v) { hook = v; } } };
  const entry = "async function call(path, options) {";
  new Function("window", source.replace(entry, "return waitForProjection;\n    " + entry))(window);
  const wait = hook.factory(() => ({}));
  let current = "wait", listener, removed = 0;
  const store = { subscribe(fn) { listener = fn; return () => { removed++; }; } };
  const done = wait(store, () => current, 1000);
  assert.equal(typeof listener, "function");
  current = "confirmed";
  listener();
  assert.equal(await done, "confirmed");
  assert.equal(removed, 1);
  assert.equal(await wait(store, () => "abort", 1000), "abort");
  assert.equal(await wait(store, () => "wait", 20), "wait");
  assert.equal(removed, 2);
});

test("a hidden tab still removes the stale login on a credential signal", async t => {
  const { document, store, emit, queue } = await fixture(t);
  document.visibilityState = "hidden";
  emit("credentials/record-updated");
  await settled();
  checkLocal(queue[0], "A");
  queue.shift().answer(null, "account_changed");
  await settled();
  assert.equal(store.state, null);
  assert.ok(store.changeNotice);
});

test("an interrupted login response is rechecked before it can replace a newer login", async t => {
  const { call, queue, store, emit } = await fixture(t);
  const login = call("/auth", { method: "POST", body: { expectedViewId: "A" } });
  emit("credentials/record-updated");
  assert.equal(queue.length, 1);
  queue.shift().answer({ state: account("B") });
  await settled();
  checkLocal(queue[0], "B");
  store.accept(account("C"));
  queue.shift().answer(null, "account_changed");
  await assert.rejects(login, { code: "response_superseded" });
  assert.equal(store.state.viewId, "C");
  assert.equal(store.changeNotice, "");
});

test("old browser forms without a view cannot operate on a replacement account", async () => {
  let reads = 0;
  const unavailable = () => { reads++; throw new Error("unexpected side effect"); };
  const routes = makeRoutes({
    cfg: () => ({ apiBase: "https://fixture.example" }),
    session: { epoch: 2, keyRevision: 1, read: unavailable, clear: unavailable },
    api: {}, gateway: {}, catalog: { reset: unavailable }, panel: {},
  });
  const route = routes.find(r => r.path.endsWith("/logout"));
  for (const secure of [true, false]) {
    const headers = {
      "content-type": "application/json", host: "127.0.0.1:1234",
      origin: "http://127.0.0.1:1234", referer: "http://127.0.0.1:1234/",
      ...(secure ? { "sec-fetch-site": "same-origin" } : {}),
    };
    let body;
    const res = { setHeader() {}, end(s) { body = JSON.parse(s); } };
    const req = {
      method: "POST", headers, socket: { remoteAddress: "127.0.0.1" },
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(JSON.stringify(secure ? {} : { expectedBase: "https://fixture.example", expectedUserId: 21 }));
      },
    };
    await route.handler(req, res);
    assert.equal(res.statusCode, 409);
    assert.equal(body.code, "account_changed");
    assert.equal(reads, 0);
  }
});

test("an abandoned guest form is retired after another page signs in", async t => {
  const { store, emit, queue } = await fixture(t);
  store.accept({ viewId: "guest", loggedIn: false });
  emit("credentials/record-updated");
  await settled();
  checkLocal(queue[0], "guest");
  queue.shift().answer(null, "account_changed");
  await settled();
  assert.equal(store.state, null);
  assert.ok(store.changeNotice);
});

test("holding a key change response cannot keep the old account visible after a switch", async t => {
  const { store, emit, call, queue } = await fixture(t);
  const pending = call("/key", { method: "POST", body: { expectedViewId: "A" }, timeoutMs: 2000 });
  pending.catch(() => {});
  const held = queue.shift();
  emit("credentials/reference-updated");
  emit("llm/models-updated");
  try {
    assert.equal(queue.length, 0);
    await new Promise(resolve => setTimeout(resolve, 960));
    checkLocal(queue[0], "A");
    assert.equal(queue.length, 1);
    queue.shift().answer(null, "account_changed");
    await settled();
    assert.equal(store.state, null);
    assert.ok(store.changeNotice);
  } finally {
    held.answer({ state: account("B") });
  }
  await assert.rejects(pending, { code: "response_superseded" });
  assert.equal(queue.length, 0);
});

const rejectedSteps = [
  { id: "account", ok: true, detail: "first-account-only" },
  { id: "tokens", ok: false, detail: "never-display-this" },
];

test("a partial sign-in hides stale data and gives a fixed token hint without retrying", async t => {
  const { call, queue, store } = await fixture(t);
  const pending = call("/auth", { method: "POST", body: { expectedViewId: "A" } });
  queue.shift().answer(null, "keys_unreadable", 400, rejectedSteps);
  await assert.rejects(pending, e => e.code === "keys_unreadable" && !e.steps);
  await settled();
  assert.equal(store.state, null);
  assert.match(store.changeNotice, /令牌列表/);
  assert.match(store.changeNotice, /刷新面板/);
  assert.doesNotMatch(store.changeNotice, /first-account-only|never-display-this/);
  assert.ok(queue.every(x => x.init.method === "GET"));
  const refresh = store.refresh(true);
  assert.equal(queue.length, 1);
  assert.match(queue[0].path, /\/status$/);
  queue.shift().answer(account("B"));
  await refresh;
  assert.equal(store.state.viewId, "B");
  assert.equal(store.changeNotice, "");
});

test("an older failed sign-in cannot put its token warning on a later account", async t => {
  const { call, queue, store } = await fixture(t);
  const pending = call("/auth", { method: "POST", body: { expectedViewId: "A" } });
  store.accept(account("B"));
  queue.shift().answer(null, "keys_unreadable", 400, rejectedSteps);
  await assert.rejects(pending, { code: "response_superseded" });
  assert.equal(store.changeNotice, "");
  assert.equal(store.state.viewId, "B");
});

test("a password failure is not presented as partial token setup", async t => {
  const { call, queue, store } = await fixture(t);
  const pending = call("/auth", { method: "POST", body: { expectedViewId: "A" } });
  queue.shift().answer(null, "bad_password", 400, [{ id: "account", ok: false }]);
  await assert.rejects(pending, { code: "bad_password" });
  assert.equal(store.changeNotice, "");
  assert.equal(store.state.viewId, "A");
});
