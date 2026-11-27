import { spawnSync } from "node:child_process";
import { chmodSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const identity = { name: "UR", email: "58138234+hoshyo@users.noreply.github.com" };
const expected = `${identity.name} <${identity.email}>`;
const hooks = ["pre-commit", "prepare-commit-msg"];

function runGit(args) {
  return spawnSync("git", args, { cwd: root, encoding: "utf8" });
}

function git(args) {
  const result = runGit(args);
  if (result.status !== 0) {
    throw new Error(result.error?.message || result.stderr.trim() || "Git command failed");
  }
  return result.stdout.trim();
}

function isProjectRepository() {
  const result = runGit(["rev-parse", "--show-toplevel"]);
  // 发布压缩包可能放在另一个仓库里，prepare 不能修改那个父仓库的配置。
  return result.status === 0 && realpathSync(result.stdout.trim()) === realpathSync(root);
}

function configureIdentity() {
  // author.* / committer.* 也可能由环境预置，单独设置 user.* 无法覆盖它们。
  for (const role of ["user", "author", "committer"]) {
    for (const [field, value] of Object.entries(identity)) {
      git(["config", "--local", "--replace-all", `${role}.${field}`, value]);
    }
  }
}

function install() {
  const current = runGit(["config", "--get", "core.hooksPath"]);
  if (current.status !== 0 && current.status !== 1) {
    throw new Error(current.stderr.trim() || "Cannot read core.hooksPath");
  }
  const path = current.stdout.trim();
  if (path && resolve(root, path) !== resolve(root, ".githooks")) {
    throw new Error(`已有其他 hooksPath：${path}。请先整合现有 hooks，再安装项目 hooks。`);
  }
  for (const hook of hooks) chmodSync(resolve(root, ".githooks", hook), 0o755);
  configureIdentity();
  git(["config", "--local", "--replace-all", "core.hooksPath", ".githooks"]);
  console.log(`Git hooks 已安装，项目提交身份：${expected}`);
}

function check() {
  // 必须先检查，再改配置：父 Git 进程已缓存本次提交身份，hook 无法回写父进程。
  const identities = ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"].map((variable) => {
    const result = runGit(["var", variable]);
    return { variable, valid: result.status === 0 && result.stdout.startsWith(`${expected} `) };
  });
  configureIdentity();
  if (identities.every(({ valid }) => valid)) return;

  const invalid = identities.filter(({ valid }) => !valid).map(({ variable }) => variable);
  throw new Error(
    `本次提交身份不符合项目约定：${invalid.join(", ")}。\n` +
      `仓库配置已恢复为 ${expected}，本次提交已取消，请重新提交。\n` +
      "若仍失败，请移除 GIT_AUTHOR_* / GIT_COMMITTER_*、--author 或 git -c 的身份覆盖；" +
      "amend 需要更换原作者时，显式使用 --reset-author。",
  );
}

try {
  const command = process.argv[2];
  if (command !== "install" && command !== "check") {
    throw new Error("Usage: node scripts/git-identity.mjs <install|check>");
  }
  if (!isProjectRepository()) {
    if (command === "check") throw new Error("当前目录不是 Kairos 仓库根目录，无法检查提交身份。");
    console.log("未检测到项目 Git 仓库，跳过 hooks 安装。");
  } else if (command === "install") {
    install();
  } else {
    check();
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
