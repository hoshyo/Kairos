import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { appDirectory } from "../../src/config.ts";
import { startSandboxTerminal } from "../../tools/runtime/desktop.mjs";
import { findExecutable, selectTerminal, terminalCommand } from "../../tools/runtime/terminal.mjs";
import { configuration, environment, onCleanup, waitFor } from "./helpers.mjs";

test("desktop selection supports Windows, macOS and Linux and shares one choice between both windows", () => {
  const choose = (platform, names, env = {}) =>
    selectTerminal({
      platform,
      env,
      find: (name) => (names.includes(name) ? `/installed/${name}` : undefined),
    });
  assert.deepEqual(choose("win32", ["powershell.exe", "pwsh.exe"]), {
    kind: "powershell",
    executable: "/installed/pwsh.exe",
  });
  assert.deepEqual(choose("win32", ["powershell.exe"]), {
    kind: "powershell",
    executable: "/installed/powershell.exe",
  });
  assert.deepEqual(choose("darwin", ["osascript"]), {
    kind: "macos-terminal",
    executable: "/installed/osascript",
  });
  for (const kind of [
    "gnome-terminal",
    "konsole",
    "xfce4-terminal",
    "xterm",
    "x-terminal-emulator",
  ]) {
    assert.equal(choose("linux", [kind], { DISPLAY: ":1" }).kind, kind);
  }
  assert.equal(choose("linux", ["konsole"], { WAYLAND_DISPLAY: "wayland-0" }).kind, "konsole");
  assert.equal(choose("linux", ["gnome-terminal"]), null);
  for (const env of [{ CI: "true" }, { SSH_CONNECTION: "remote" }]) {
    assert.equal(choose("win32", ["pwsh.exe"], env), null);
  }
  const selected = choose("win32", ["pwsh.exe"]);
  assert.deepEqual(
    choose("win32", ["powershell.exe"], { KAIROS_TERMINAL: JSON.stringify(selected) }),
    selected,
  );
});

test("native terminal commands preserve argument boundaries without interpreting message data", async (t) => {
  const f = await configuration(t);
  const script = join(f.directory, "arguments with spaces.mjs");
  const result = join(f.directory, "arguments.json");
  await writeFile(
    script,
    `import fs from 'node:fs'; fs.writeFileSync(process.argv[2], JSON.stringify(process.argv.slice(3)));`,
  );
  const values = [
    "with spaces",
    "single'quote",
    'double"quote',
    "$(Write-Output injected)",
    "literal`value",
    "沙盒中文",
  ];
  const job = {
    file: process.execPath,
    args: [script, result, ...values],
    cwd: f.directory,
    title: "Kairos Sandbox",
  };
  for (const kind of [
    "gnome-terminal",
    "konsole",
    "xfce4-terminal",
    "xterm",
    "x-terminal-emulator",
  ]) {
    const command = terminalCommand({ kind, executable: kind }, job);
    const separator = kind === "gnome-terminal" ? "--" : kind === "xfce4-terminal" ? "-x" : "-e";
    assert.deepEqual(command.args.slice(command.args.indexOf(separator) + 1), [
      job.file,
      ...job.args,
    ]);
    assert.notEqual(command.options.shell, true);
  }
  if (process.platform === "win32") {
    const executable = findExecutable("pwsh.exe") ?? findExecutable("powershell.exe");
    const command = terminalCommand({ kind: "powershell", executable }, job);
    const outer = Buffer.from(command.args.at(-1), "base64").toString("utf16le");
    const inner = outer.match(/'-EncodedCommand', '([A-Za-z0-9+/=]+)'/)[1];
    const run = spawnSync(executable, ["-NoProfile", "-EncodedCommand", inner], {
      windowsHide: true,
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.equal(run.status, 0, run.error?.message ?? run.stderr);
  } else {
    const command = terminalCommand({ kind: "macos-terminal", executable: "osascript" }, job);
    const literal = command.args[1]
      .split("\n")
      .find((line) => line.startsWith("set sessionTab to do script "))
      .slice("set sessionTab to do script ".length);
    const run = spawnSync("/bin/sh", ["-c", JSON.parse(literal)], {
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.equal(run.status, 0, run.error?.message ?? run.stderr);
  }
  assert.deepEqual(JSON.parse(await readFile(result, "utf8")), values);
});

test(
  "the shared terminal worker forwards environment and shuts down both sandbox services",
  { timeout: 25_000 },
  async (t) => {
    const f = await configuration(t);
    await f.save();
    environment(t, f.env);
    const errors = [];
    const desktop = await startSandboxTerminal(
      ["--sandbox", "--stdio", f.path, "--koishi", f.gatewayConfigPath],
      appDirectory,
      null,
      (error) => errors.push(error),
    );
    onCleanup(t, () => desktop.stop());
    let ready = false;
    const deadline = Date.now() + 8000;
    while (!ready && Date.now() < deadline) {
      try {
        const response = await fetch(new URL("/sandbox", f.config.satori.baseURL));
        ready = response.status === 200;
        await response.body.cancel();
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    assert.ok(ready, "sandbox should start inside the shared terminal worker");
    const receipt = await fetch(f.config.callback.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${f.env.KAIROS_TEST_CALLBACK_KEY}` },
      body: "terminal integration",
    });
    assert.equal(receipt.status, 202);
    await receipt.body.cancel();
    await desktop.stop();
    await desktop.stop();
    await assert.rejects(() => fetch(f.config.callback.url));
    await assert.rejects(() => fetch(new URL("/sandbox", f.config.satori.baseURL)));
    await waitFor(() => {
      try {
        process.kill(desktop.pid, 0);
        return false;
      } catch (error) {
        return error.code === "ESRCH";
      }
    }, "terminal worker should exit");
    assert.deepEqual(errors, []);
  },
);
