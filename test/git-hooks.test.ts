import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

const expected = "UR <58138234+hoshyo@users.noreply.github.com>";

function repository(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "kairos git hooks "));
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")),
  );
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = join(directory, "global.gitconfig");
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  for (const path of [".githooks", "scripts"]) {
    cpSync(new URL(`../${path}`, import.meta.url), join(directory, path), { recursive: true });
  }
  function run(command: string, args: string[], overrides: NodeJS.ProcessEnv = {}) {
    const result = spawnSync(command, args, {
      cwd: directory,
      env: { ...env, ...overrides },
      encoding: "utf8",
    });
    assert.ifError(result.error);
    return { status: result.status, output: result.stdout + result.stderr };
  }
  function git(...args: string[]): string {
    const result = run("git", args);
    assert.equal(result.status, 0, result.output);
    return result.output.trim();
  }
  function install() {
    const result = run(process.execPath, ["scripts/git-identity.mjs", "install"]);
    assert.equal(result.status, 0, result.output);
  }
  git("init", "-q");
  git("config", "--global", "user.name", "Environment User");
  git("config", "--global", "user.email", "environment@example.invalid");
  return { directory, run, git, install };
}

function assertCommitIdentity(git: (...args: string[]) => string) {
  assert.equal(git("log", "-1", "--format=%an <%ae>%n%cn <%ce>"), `${expected}\n${expected}`);
}

test("installed hooks keep actual commits correct when the global identity changes", (t) => {
  const repo = repository(t);
  repo.git("config", "--global", "author.email", "author@example.invalid");
  repo.git("config", "--global", "committer.email", "committer@example.invalid");
  repo.install();
  repo.install();
  repo.git("config", "--global", "user.email", "resumed-environment@example.invalid");
  repo.git("commit", "--allow-empty", "-m", "Correct identity");
  assertCommitIdentity(repo.git);
  assert.equal(repo.git("config", "--get", "core.hooksPath"), ".githooks");
  assert.equal(
    repo.git("config", "--global", "--get", "user.email"),
    "resumed-environment@example.invalid",
  );
});

test("a drifted local identity is repaired without creating a wrongly attributed commit", (t) => {
  const repo = repository(t);
  repo.install();
  repo.git("commit", "--allow-empty", "-m", "Base");
  const before = repo.git("rev-parse", "HEAD");
  for (const role of ["user", "author", "committer"]) {
    repo.git("config", "--local", `${role}.email`, "drift@example.invalid");
  }
  writeFileSync(join(repo.directory, "change.txt"), "Keep this staged change.\n");
  repo.git("add", "change.txt");
  const rejected = repo.run("git", ["commit", "-m", "Should be rejected"]);
  assert.equal(rejected.status, 1, rejected.output);
  assert.match(rejected.output, /本次提交已取消/);
  assert.equal(repo.git("rev-parse", "HEAD"), before);
  assert.equal(repo.git("diff", "--cached", "--name-only"), "change.txt");

  repo.git("commit", "-m", "Retry after repair");
  assertCommitIdentity(repo.git);
});

test("explicit author and committer overrides are rejected, including with --no-verify", (t) => {
  const repo = repository(t);
  repo.install();
  repo.git("commit", "--allow-empty", "-m", "Base");
  const before = repo.git("rev-parse", "HEAD");
  const attempts: Array<{ args?: string[]; env?: NodeJS.ProcessEnv }> = [
    { env: { GIT_AUTHOR_EMAIL: "override@example.invalid" } },
    { env: { GIT_COMMITTER_NAME: "Environment Committer" } },
    { args: ["--no-verify"], env: { GIT_COMMITTER_EMAIL: "override@example.invalid" } },
    { args: ["--author=Different Author <author@example.invalid>"] },
  ];
  for (const attempt of attempts) {
    const result = repo.run(
      "git",
      ["commit", "--allow-empty", "-m", "Wrong identity", ...(attempt.args ?? [])],
      attempt.env,
    );
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /本次提交已取消/);
    assert.equal(repo.git("rev-parse", "HEAD"), before);
  }
  const configOverride = repo.run("git", [
    "-c",
    "committer.email=override@example.invalid",
    "commit",
    "--allow-empty",
    "-m",
    "Wrong identity",
  ]);
  assert.equal(configOverride.status, 1, configOverride.output);
  assert.equal(repo.git("rev-parse", "HEAD"), before);
});

test("install refuses to overwrite an existing hooks directory", (t) => {
  const repo = repository(t);
  repo.git("config", "--local", "core.hooksPath", "custom-hooks");
  const result = repo.run(process.execPath, ["scripts/git-identity.mjs", "install"]);
  assert.equal(result.status, 1, result.output);
  assert.equal(repo.git("config", "--get", "core.hooksPath"), "custom-hooks");
  assert.equal(repo.git("config", "--get", "user.email"), "environment@example.invalid");
});

test("amend preserves existing history until the author is explicitly reset", (t) => {
  const repo = repository(t);
  writeFileSync(join(repo.directory, "original.txt"), "Original content.\n");
  repo.git("add", "original.txt");
  repo.git("commit", "-m", "Original author");
  const before = repo.git("rev-parse", "HEAD");
  repo.install();
  const result = repo.run("git", ["commit", "--amend", "--no-edit"]);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /本次提交已取消/);
  assert.equal(repo.git("rev-parse", "HEAD"), before);
  repo.git("commit", "--amend", "--no-edit", "--reset-author");
  assertCommitIdentity(repo.git);
});

test("installation and commits also work in a linked worktree", (t) => {
  const repo = repository(t);
  repo.install();
  repo.git("add", ".githooks", "scripts");
  repo.git("commit", "-m", "Project hooks");
  const worktree = join(repo.directory, "linked worktree");
  repo.git("worktree", "add", "--detach", worktree);
  const result = repo.run(process.execPath, [
    join(worktree, "scripts/git-identity.mjs"),
    "install",
  ]);
  assert.equal(result.status, 0, result.output);
  repo.git("-C", worktree, "commit", "--allow-empty", "-m", "Worktree commit");
  assertCommitIdentity((...args) => repo.git("-C", worktree, ...args));
});

test("an exported package inside another repository does not change its parent's configuration", (t) => {
  const repo = repository(t);
  const nested = join(repo.directory, "exported-package");
  cpSync(join(repo.directory, "scripts"), join(nested, "scripts"), { recursive: true });
  cpSync(join(repo.directory, ".githooks"), join(nested, ".githooks"), { recursive: true });
  const result = repo.run(process.execPath, [join(nested, "scripts/git-identity.mjs"), "install"]);
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /跳过 hooks 安装/);
  assert.equal(repo.git("config", "--get", "user.email"), "environment@example.invalid");
  assert.equal(repo.run("git", ["config", "--local", "--get", "core.hooksPath"]).status, 1);
});
