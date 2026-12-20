import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/link-host.mjs", import.meta.url));
const peerNames = ["cordis", "schemastery", "dsh-credentials", "dsh-llm", "dsh-tools", "dsh-web"];

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "dsh-link-test-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const { name } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url)));
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ name }));
  const target = join(cwd, "node_modules", "@deepseek-ai");
  const source = join(cwd, "host", "@deepseek-ai");
  const run = (dir) => spawnSync(process.execPath, [script], {
    cwd, encoding: "utf8", timeout: 10000, env: { ...process.env, HOME: cwd, DSH_HOME: join(cwd, ".dsh"), DSH_PACKAGES: dir },
  });
  const host = (folder, change = {}) => {
    for (const name of peerNames) {
      const dir = join(folder, name);
      if (change[name] === false) continue;
      mkdirSync(dir, { recursive: true });
      const version = change[name] || ({ cordis: "4.2.1", schemastery: "3.20.1" })[name] || "0.3.0-rc.4";
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@deepseek-ai/" + name, version }));
    }
  };
  return { target, source, run, host };
}

test("host linking is repeatable, including an in-place DSH installation", (t) => {
  const { target, run, host } = fixture(t);
  host(target);
  for (let i = 0; i < 2; i++) {
    const p = run(target);
    assert.equal(p.status, 0, p.stderr);
    for (const name of peerNames) assert.ok(lstatSync(join(target, name)).isDirectory());
  }
});

test("preflight rejects absent and incompatible peers before touching any links", (t) => {
  const { target, source, run, host } = fixture(t);
  host(source, { "dsh-llm": "0.3.0" });
  const first = run(source);
  assert.notEqual(first.status, 0);
  assert.match(first.stderr, /dsh-llm/);
  assert.ok(!existsSync(target) || !readdirSync(target).length);
  const missing = source + "-missing";
  host(missing, { "dsh-credentials": false });
  const second = run(missing);
  assert.notEqual(second.status, 0);
  assert.match(second.stderr, /dsh-credentials/);
  assert.ok(!existsSync(target) || !readdirSync(target).length);
});

test("an unrelated local install is kept intact", (t) => {
  const { target, source, run, host } = fixture(t);
  host(source);
  const installed = join(target, "schemastery");
  mkdirSync(installed, { recursive: true });
  const marker = join(installed, "local.txt");
  writeFileSync(marker, "keep");
  assert.notEqual(run(source).status, 0);
  assert.equal(readFileSync(marker, "utf8"), "keep");
  assert.deepEqual(readdirSync(target), ["schemastery"]);
});

test("peers resolve to the selected host after a switch and missing optional peers are detached", (t) => {
  const { target, source, run, host } = fixture(t);
  host(source);
  assert.equal(run(source).status, 0);
  for (const name of peerNames) assert.equal(realpathSync(join(target, name)), realpathSync(join(source, name)));
  const next = source + "-next";
  host(next, { "dsh-web": false, "dsh-tools": false });
  const p = run(next);
  assert.equal(p.status, 0, p.stderr);
  for (const name of peerNames.slice(0, 4)) assert.equal(realpathSync(join(target, name)), realpathSync(join(next, name)));
  for (const name of peerNames.slice(4)) assert.ok(!existsSync(join(target, name)));
});

test("mixed DSH releases are rejected even when each one fits the allowed range", (t) => {
  const { target, source, run, host } = fixture(t);
  host(source, { "dsh-tools": "0.2.2-rc.5" });
  assert.notEqual(run(source).status, 0);
  assert.ok(!existsSync(target));
});
