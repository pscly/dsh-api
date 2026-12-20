/**
 * Development only. Link peers from one DSH so that LlmAdapter and the
 * credentials service have the same identity as in the plugin loader.
 * An explicit source must never silently fall back to another installation.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, symlinkSync, unlinkSync,
} from "node:fs";
import { join, resolve } from "node:path";
import semver from "semver";

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url)));
const target = resolve("node_modules", "@deepseek-ai");
const read = (dir) => JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
function findSource() {
  if (process.env.DSH_PACKAGES) return resolve(process.env.DSH_PACKAGES);
  const candidates = [target];
  try {
    const root = execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim();
    candidates.push(join(root, "@deepseek-ai/dsh/node_modules/@deepseek-ai"), join(root, "@deepseek-ai"));
  } catch { /* No global npm root. */ }
  if (process.env.DSH_HOME) candidates.push(resolve(process.env.DSH_HOME, "node_modules/@deepseek-ai"));
  return candidates.find(dir => {
    const llm = join(dir, "dsh-llm");
    return existsSync(llm) && (dir !== target || !lstatSync(llm).isSymbolicLink());
  });
}

function link() {
  if (read(process.cwd()).name !== manifest.name) throw new Error("请在对应插件的源码根目录运行。");
  const source = findSource();
  if (!source) throw new Error("找不到 DSH。请用 DSH_PACKAGES 指向宿主的 @deepseek-ai 目录。");
  for (const dir of [resolve("node_modules"), target]) {
    if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error("请使用独立的开发目录，避免修改外部依赖目录。");
    }
  }
  const plan = [];
  const versions = new Set();
  for (const [full, range] of Object.entries(manifest.peerDependencies)) {
    const name = full.slice("@deepseek-ai/".length);
    if (full !== "@deepseek-ai/" + name || !/^[a-z0-9-]+$/.test(name)) throw new Error("未知宿主模块");
    const from = join(source, name);
    const to = join(target, name);
    const old = lstatSync(to, { throwIfNoEntry: false });
    if (!existsSync(from) && !manifest.peerDependenciesMeta?.[full]?.optional) {
      throw new Error("宿主缺少 " + full + "，需要 " + range);
    }
    let next;
    if (existsSync(from)) {
      const pkg = read(from);
      if (pkg.name !== full || !semver.satisfies(pkg.version, range)) {
        throw new Error(full + " " + pkg.version + " 不兼容，需要 " + range);
      }
      if (name.startsWith("dsh-")) versions.add(pkg.version);
      next = realpathSync(from);
      if (old && existsSync(to) && realpathSync(to) === next) continue;
    }
    if (old && !old.isSymbolicLink()) {
      throw new Error("保留已有目录 " + full + "。请在干净的开发副本中链接宿主。");
    }
    if (old || next) plan.push({ to, next, removeLink: Boolean(old) });
  }
  if (versions.size > 1) throw new Error("DSH 组件版本不一致，请使用同一套宿主。");
  // Never delete a directory. Detach only the peer links in this development tree.
  mkdirSync(target, { recursive: true });
  for (const { to, next, removeLink } of plan) {
    if (removeLink) unlinkSync(to);
    if (next) symlinkSync(next, to, "dir");
  }
  console.log("已校验宿主模块，DSH " + [...versions].join(", ") + "，调整链接 " + plan.length + " 项");
}

try {
  link();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
