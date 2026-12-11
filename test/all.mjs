/**
 * Run every test file in this directory, in one process, and report a combined result.
 */
import { spawn } from "node:child_process";
import { readdir } from "node:fs/promises";

const files = (await readdir(new URL(".", import.meta.url)))
  .filter((name) => name.endsWith(".mjs") && name !== "all.mjs")
  .sort();

let failed = 0;
for (const file of files) {
  const code = await new Promise((resolve) => {
    const child = spawn(process.execPath, [new URL(file, import.meta.url).pathname], { stdio: "inherit" });
    child.on("exit", resolve);
  });
  if (code !== 0) failed += 1;
}
process.exit(failed === 0 ? 0 : 1);
