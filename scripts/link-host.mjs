/**
 * Link the host packages the plugin imports at runtime.
 *
 * They are peer dependencies on purpose: a plugin must share the host's single copy of
 * `LlmAdapter`, or `instanceof` checks in the registry fail. npm cannot install a package that is
 * also declared as a peer (it assumes the consumer provides it), so local development and CI link
 * them from an installed DSH instead.
 *
 * Resolution order — every candidate is probed for `dsh-llm`, because a DSH installed next to this
 * package hoists its own dependencies to the top level while a global install nests them under
 * `dsh/node_modules`:
 *
 *   1. `$DSH_PACKAGES` (an explicit `@deepseek-ai` directory)
 *   2. `./node_modules/@deepseek-ai` — `npm install --no-save @deepseek-ai/dsh` in this repo
 *   3. `<npm root -g>/@deepseek-ai/dsh/node_modules/@deepseek-ai` — a global install
 *   4. `<npm root -g>/@deepseek-ai` — a global install that hoisted
 *   5. `$DSH_HOME/node_modules/@deepseek-ai`
 */
import { createRequire } from "node:module";
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const WANTED = ["dsh-llm", "dsh-tools", "dsh-credentials", "dsh-web", "cordis", "schemastery"];

function globalRoot() {
  try {
    return execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim();
  } catch {
    return undefined;
  }
}

/** @returns {string[]} every directory worth probing, most specific first */
function candidates() {
  const out = [];
  if (process.env.DSH_PACKAGES) out.push(process.env.DSH_PACKAGES);

  out.push(join(process.cwd(), "node_modules", "@deepseek-ai"));

  const root = globalRoot();
  if (root !== undefined) {
    out.push(join(root, "@deepseek-ai", "dsh", "node_modules", "@deepseek-ai"));
    out.push(join(root, "@deepseek-ai"));
  }

  if (process.env.DSH_HOME) out.push(join(process.env.DSH_HOME, "node_modules", "@deepseek-ai"));
  return out;
}

/** The directory this script writes into; a candidate that is or resolves to it is skipped. */
const targetDir = join(process.cwd(), "node_modules", "@deepseek-ai");

/**
 * Whether a candidate really holds the host packages.
 *
 * Two things are rejected: the target directory itself (linking it to itself replaced every working
 * symlink with a self-referential one, which broke `require.resolve` for all six packages), and a
 * `dsh-llm` that is itself a symlink (that is the broken state this script creates, not a host).
 * @param {string} dir
 */
function usable(dir) {
  try {
    if (!existsSync(dir) || !readdirSync(dir).includes("dsh-llm")) return false;
    const entry = lstatSync(join(dir, "dsh-llm"));
    if (entry.isSymbolicLink()) return false;
    return realpathSync(dir) !== realpathSync(targetDir);
  } catch {
    return false;
  }
}

const source = candidates().find(usable);

if (!source) {
  console.error(
    "找不到 DSH 的包目录。以下任一做法都可以：\n"
    + "  npm install --no-save --ignore-scripts @deepseek-ai/dsh@0.2.2-rc.5\n"
    + "  npm i -g @deepseek-ai/dsh\n"
    + "  DSH_PACKAGES=/path/to/@deepseek-ai node scripts/link-host.mjs",
  );
  process.exit(1);
}

const target = join(process.cwd(), "node_modules", "@deepseek-ai");
mkdirSync(target, { recursive: true });

let linked = 0;
for (const name of WANTED) {
  const from = join(source, name);
  if (!existsSync(from)) continue;
  const to = join(target, name);
  rmSync(to, { force: true, recursive: true });
  symlinkSync(from, to, "dir");
  linked += 1;
}

// `@deepseek-ai/schemastery` is the schema library's package name; keep the alias the plugin imports.
const require = createRequire(join(process.cwd(), "package.json"));
try {
  require.resolve("@deepseek-ai/schemastery");
} catch {
  const alias = join(source, "schemastery");
  if (existsSync(alias)) symlinkSync(alias, join(target, "schemastery"), "dir");
}

console.log(`已链接 ${linked} 个宿主包 ← ${source}`);
