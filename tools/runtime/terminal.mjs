import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { join } from "node:path";

export function findExecutable(name, env = process.env, platform = process.platform) {
  const path = Object.entries(env).find(([key]) => key.toLowerCase() === "path")?.[1] ?? "";
  for (const directory of path.split(platform === "win32" ? ";" : ":")) {
    if (!directory) continue;
    const file = join(directory.replace(/^"|"$/g, ""), name);
    try {
      accessSync(file, platform === "win32" ? constants.F_OK : constants.X_OK);
      if (statSync(file).isFile()) return file;
    } catch {
      /* 继续查找下一个 PATH 目录。 */
    }
  }
}

export function selectTerminal({
  platform = process.platform,
  env = process.env,
  find = (name) => findExecutable(name, env, platform),
} = {}) {
  if (env.KAIROS_TERMINAL) return JSON.parse(env.KAIROS_TERMINAL);
  if (env.CI || env.SSH_CONNECTION || env.SSH_TTY) return null;
  if (platform === "win32") {
    const executable = find("pwsh.exe") ?? find("powershell.exe");
    return executable ? { kind: "powershell", executable } : null;
  }
  if (platform === "darwin") {
    const executable = find("osascript");
    return executable ? { kind: "macos-terminal", executable } : null;
  }
  if (platform !== "linux" || (!env.DISPLAY && !env.WAYLAND_DISPLAY)) return null;
  for (const kind of [
    "gnome-terminal",
    "konsole",
    "xfce4-terminal",
    "xterm",
    "x-terminal-emulator",
  ]) {
    const executable = find(kind);
    if (executable) return { kind, executable };
  }
  return null;
}

const psLiteral = (value) => `'${value.replaceAll("'", "''")}'`;
const shellLiteral = (value) => `'${value.replaceAll("'", "'\\''")}'`;
const appleLiteral = (value) =>
  `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\r", "\\r").replaceAll("\n", "\\n")}"`;
const encoded = (value) => Buffer.from(value, "utf16le").toString("base64");

// 终端程序仅负责承载窗口，服务入口、参数及生命周期始终由 Node.js 管理。
export function terminalCommand(terminal, { file, args, cwd, title }) {
  if (!terminal)
    return {
      file,
      args,
      options: { cwd, stdio: ["ignore", "inherit", "inherit"], windowsHide: true },
    };
  const options = { cwd, stdio: ["ignore", "ignore", "pipe"], windowsHide: true };
  if (terminal.kind === "powershell") {
    const command = [
      `$Host.UI.RawUI.WindowTitle = ${psLiteral(title)}`,
      `& ${[file, ...args].map(psLiteral).join(" ")}`,
      "exit $LASTEXITCODE",
    ].join("\n");
    const start = `Start-Process -FilePath ${psLiteral(terminal.executable)} -WorkingDirectory ${psLiteral(cwd)} -WindowStyle Normal -ArgumentList '-NoLogo', '-NoProfile', '-EncodedCommand', '${encoded(command)}'`;
    return {
      file: terminal.executable,
      args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded(start)],
      options,
    };
  }
  if (terminal.kind === "macos-terminal") {
    const command = `cd ${shellLiteral(cwd)} && exec ${[file, ...args].map(shellLiteral).join(" ")}`;
    const script = [
      'tell application "Terminal"',
      "activate",
      `set sessionTab to do script ${appleLiteral(command)}`,
      `set custom title of sessionTab to ${appleLiteral(title)}`,
      "end tell",
    ].join("\n");
    return { file: terminal.executable, args: ["-e", script], options };
  }
  const commands = {
    "gnome-terminal": [
      "--wait",
      "--window",
      `--title=${title}`,
      `--working-directory=${cwd}`,
      "--",
      file,
      ...args,
    ],
    konsole: ["--separate", "--workdir", cwd, "-e", file, ...args],
    "xfce4-terminal": [
      "--disable-server",
      "--window",
      `--title=${title}`,
      `--working-directory=${cwd}`,
      "-x",
      file,
      ...args,
    ],
    xterm: ["-T", title, "-e", file, ...args],
    "x-terminal-emulator": ["-e", file, ...args],
  };
  if (!commands[terminal.kind]) throw new Error(`不支持的终端类型：${terminal.kind}`);
  return { file: terminal.executable, args: commands[terminal.kind], options };
}

export function launchInTerminal(terminal, job) {
  const command = terminalCommand(terminal, job);
  return spawn(command.file, command.args, command.options);
}

export function setTerminalTitle(title) {
  process.title = title;
  if (process.stdout.isTTY) process.stdout.write(`\u001b]0;${title}\u0007`);
}
