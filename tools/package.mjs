// Makes a self-contained SODA for this operating system: program, web UI and its own Node.js.
// The target computer needs nothing installed. Usage: pnpm package  → release/soda-<version>-<os>-<cpu>.zip|tar.gz
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const win = process.platform === "win32";
const { version } = JSON.parse(readFileSync("package.json", "utf8"));
const name = `soda-${version}-${win ? "windows" : process.platform === "darwin" ? "macos" : process.platform}-${process.arch}`;
const out = join("release", name);
if (!existsSync("dist/public/index.html")) throw new Error("dist/ is incomplete: run `pnpm package`, which builds first");

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "app"), { recursive: true });
mkdirSync(join(out, "runtime"));

for (const f of ["cli.mjs", "package.json", "soda.env.example"]) copyFileSync(join("dist", f), join(out, "app", f));
cpSync("dist/public", join(out, "app", "public"), { recursive: true });
execFileSync("npm", ["install", "--omit=dev", "--no-audit", "--no-fund", "--no-package-lock"], { cwd: join(out, "app"), stdio: "inherit", shell: win });

const node = join(out, "runtime", win ? "node.exe" : "node");
copyFileSync(process.execPath, node);
if (!win) chmodSync(node, 0o755);

const crlf = (s) => s.replace(/\n/g, "\r\n");
if (win) {
  writeFileSync(join(out, "soda.cmd"), crlf(`@echo off
setlocal
if not defined SODA_HOME set "SODA_HOME=%LOCALAPPDATA%\\SODA"
"%~dp0runtime\\node.exe" --no-warnings=ExperimentalWarning "%~dp0app\\cli.mjs" %*
exit /b %ERRORLEVEL%
`));
  writeFileSync(join(out, "Start SODA.cmd"), crlf(`@echo off
title SODA
call "%~dp0soda.cmd" start --open
if errorlevel 1 pause
`));
} else {
  writeFileSync(join(out, "soda"), `#!/bin/sh
here=$(CDPATH= cd -- "$(dirname -- "$(readlink -f -- "$0")")" && pwd)
: "\${SODA_HOME:=\${XDG_DATA_HOME:-$HOME/.local/share}/soda}"
export SODA_HOME
exec "$here/runtime/node" --no-warnings=ExperimentalWarning "$here/app/cli.mjs" "$@"
`, { mode: 0o755 });
}
cpSync("docs", join(out, "docs"), { recursive: true, filter: (f) => !/[\\/]dev([\\/]|$)/.test(f) });
if (process.platform === "linux") cpSync("deploy/server/soda.service", join(out, "soda.service"));

// The copied Node must run on its own (some Homebrew/distro builds need shared libraries).
const got = execFileSync(node, [join(out, "app", "cli.mjs"), "--version"], { encoding: "utf8" }).trim();
if (got !== version) throw new Error(`Packaged program reports ${got}, expected ${version}. Use the official Node.js build from nodejs.org.`);

const archive = `${name}.${win ? "zip" : "tar.gz"}`;
rmSync(join("release", archive), { force: true });
// Windows 10+ includes bsdtar, which writes zip files. Full path: Git's tar can't.
const tar = win ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
execFileSync(tar, win ? ["-a", "-c", "-f", archive, name] : ["-czf", archive, name], { cwd: "release", stdio: "inherit" });
console.log(`\nrelease/${archive}`);
