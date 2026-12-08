import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { appDirectory } from "../../src/config.ts";

const templates = {
  ".env": ".env.example",
  "kairos.config.json": "kairos.config.example.json",
  "koishi.config.json": "koishi.config.example.json",
};

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "kairos-setup-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, "scripts"));
  await mkdir(join(directory, "templates"));
  await copyFile(join(appDirectory, "scripts/setup.mjs"), join(directory, "scripts/setup.mjs"));
  for (const template of Object.values(templates)) {
    await copyFile(
      join(appDirectory, "templates", template),
      join(directory, "templates", template),
    );
  }
  return {
    directory,
    run() {
      const result = spawnSync(process.execPath, [join(directory, "scripts/setup.mjs")], {
        // 从其他目录运行也应创建在项目内；关闭标准输入，确保不依赖交互或 npm。
        cwd: tmpdir(),
        env: { ...process.env, PATH: "", Path: "", KAIROS_MODEL_API_KEY: "" },
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
        timeout: 10_000,
      });
      assert.equal(result.status, 0, result.error?.message ?? result.stderr);
      assert.match(result.stdout, /请在 \.env 中填写 KAIROS_MODEL_API_KEY/);
      assert.doesNotMatch(result.stdout, /SATORI_TOKEN/);
      return result.stdout;
    },
  };
}

test("setup creates local configs without credentials or dependencies and only prompts for the model key", async (t) => {
  const f = await fixture(t);
  f.run();
  for (const [filename, template] of Object.entries(templates)) {
    assert.equal(
      await readFile(join(f.directory, filename), "utf8"),
      await readFile(join(f.directory, "templates", template), "utf8"),
    );
  }
  const env = await readFile(join(f.directory, ".env"), "utf8");
  assert.match(env, /^KAIROS_MODEL_API_KEY=$/m);
  assert.match(env, /^SATORI_TOKEN=kairos-local-token$/m);
  assert.deepEqual(
    (await readdir(f.directory)).sort(),
    ["scripts", "templates", ...Object.keys(templates)].sort(),
  );
});

test("setup fills missing configs and preserves every existing file and secret on repeat runs", async (t) => {
  const f = await fixture(t);
  const custom = {
    ".env": "KAIROS_MODEL_API_KEY=private-test-key\nSATORI_TOKEN=custom-test-token\n",
    "kairos.config.json": JSON.stringify({ database: "data/custom.sqlite" }),
  };
  for (const [filename, content] of Object.entries(custom)) {
    await writeFile(join(f.directory, filename), content);
  }
  f.run();
  assert.equal(
    await readFile(join(f.directory, "koishi.config.json"), "utf8"),
    await readFile(join(f.directory, "templates", templates["koishi.config.json"]), "utf8"),
  );
  custom["koishi.config.json"] = JSON.stringify({ plugins: { "group:custom": {} } });
  await writeFile(join(f.directory, "koishi.config.json"), custom["koishi.config.json"]);
  const output = f.run();
  assert.doesNotMatch(output, /private-test-key|custom-test-token/);
  for (const [filename, content] of Object.entries(custom)) {
    assert.equal(await readFile(join(f.directory, filename), "utf8"), content);
  }
});
