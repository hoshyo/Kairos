import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkDependencies, parseArguments } from "../../scripts/dependencies.mjs";
import { appDirectory } from "../../src/config.ts";

test("installation is optional: help and missing-dependency errors run without npm or installed packages", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "kairos-install-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, "scripts"));
  for (const name of ["start.mjs", "dependencies.mjs"]) {
    await copyFile(join(appDirectory, "scripts", name), join(directory, "scripts", name));
  }
  const manifest = JSON.stringify({
    type: "module",
    dependencies: { "kairos-test-manual-dependency": "1.0.0" },
  });
  await writeFile(join(directory, "package.json"), manifest);
  for (const args of [["--help"], []]) {
    const child = spawn(process.execPath, ["scripts/start.mjs", ...args], {
      cwd: directory,
      env: { ...process.env, PATH: "", Path: "" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    const [code] = await once(child, "close");
    assert.equal(code, args.length ? 0 : 1, output);
    assert.match(output, /npm install/);
    if (!args.length) assert.match(output, /缺少运行依赖：kairos-test-manual-dependency/);
    assert.deepEqual((await readdir(directory)).sort(), ["package.json", "scripts"]);
    assert.equal(await readFile(join(directory, "package.json"), "utf8"), manifest);
  }
  // 手工放入满足 Node 解析规则的依赖即可通过；不检查安装命令留下的标记。
  const dependency = join(directory, "node_modules", "kairos-test-manual-dependency");
  await mkdir(dependency, { recursive: true });
  await writeFile(join(dependency, "index.js"), "module.exports = {};\n");
  assert.doesNotThrow(() => checkDependencies(directory));
});

test("the shared CLI rejects contradictory modes and missing config arguments", () => {
  assert.throws(() => parseArguments(["--sandbox", "--external"], appDirectory), /不能同时/);
  assert.throws(() => parseArguments(["--koishi"], appDirectory), /需要配置文件路径/);
  assert.throws(() => parseArguments(["--typo"], appDirectory), /未知启动参数/);
  assert.throws(() => parseArguments(["--external-callback"], appDirectory), /只能与 --sandbox/);
  assert.equal(
    parseArguments(["--sandbox", "--stdio", "--external-callback"], appDirectory).stdio,
    true,
  );
  assert.throws(
    () => parseArguments(["--sandbox", "--external-callback", "--callback-stdio"], appDirectory),
    /不能同时/,
  );
});
