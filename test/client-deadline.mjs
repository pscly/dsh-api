// Exercise the actual panel transport under a simulated clock. No network or real timers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

async function transportFixture() {
  const source = await readFile(new URL("../lib/client.js", import.meta.url), "utf8");
  const entry = "async function call(path, options) {";
  assert.equal(source.split(entry).length, 2);
  const timers = new Map();
  const calls = [];
  let seq = 0;
  let hook;
  const window = { __ModuleLoader__: { load(value) { hook = value; } } };
  const load = new Function("window", "setTimeout", "clearTimeout", "fetch",
    source.replace(entry, "return call;\n    " + entry));
  let respond;
  load(window, (f, ms) => {
    timers.set(++seq, { f, ms });
    return seq;
  }, n => timers.delete(n), async (url, init) => {
    calls.push({ url, init });
    return respond(init.signal);
  });
  const call = hook.factory(() => ({}));
  return {
    call,
    configure(fn) { respond = fn; },
    timers,
    calls,
    get timerCount() { return seq; },
  };
}

for (const blocked of ["headers", "body"]) {
  test("panel deadline while waiting for " + blocked + " releases the waiter exactly once", async () => {
    const t = await transportFixture();
    let ready;
    const entered = new Promise(resolve => { ready = resolve; });
    t.configure(signal => {
      const wait = () => new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        ready();
      });
      return blocked === "headers" ? wait() : { status: 200, json: wait };
    });
    const result = t.call("/status", { timeoutMs: 321 });
    await entered;
    assert.equal(t.timers.size, 1, "deadline must be live until JSON is read");
    const [{ f, ms }] = t.timers.values();
    assert.equal(ms, 321);
    f();
    await assert.rejects(result, { code: "client_timeout" });
    assert.equal(t.calls[0].init.signal.aborted, true);
    assert.equal(t.calls.length, 1);
    assert.equal(t.timerCount, 1);
    assert.equal(t.timers.size, 0);
  });
}

test("panel releases its timer on success, malformed bodies, transport errors and stale views", async () => {
  const t = await transportFixture();
  for (const [status, body, code] of [
    [200, { ok: true, data: { viewId: "same", items: [] } }, "ok"],
    [200, { ok: true, data: { viewId: "another" } }, "account_changed"],
    [200, { ok: true, data: {} }, "account_changed"],
    [404, null, "host_missing"],
    [502, null, "not_json"],
    [403, { ok: false, code: "login_required" }, "login_required"],
    [0, null, "network"],
  ]) {
    const before = t.calls.length;
    t.configure(() => {
      if (!status) throw new TypeError("connection lost");
      return { status, json: async () => {
        if (body === null) throw new SyntaxError("unexpected end of JSON");
        return body;
      } };
    });
    const response = t.call("/models", { viewId: "same" });
    if (code === "ok") assert.deepEqual(await response, body.data);
    else if (code === "network") await assert.rejects(response, /网络/);
    else await assert.rejects(response, { code });
    assert.equal(t.timers.size, 0);
    assert.equal(t.timerCount, before + 1);
    assert.equal(t.calls.length, before + 1);
    assert.equal(t.calls.at(-1).init.signal.aborted, false);
  }
});
