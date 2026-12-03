#!/usr/bin/env node
/**
 * Prove the packaged VSIX installs on THIS platform: download the VS Code build for the host
 * (via @vscode/test-electron, same as the integration tests), install the .vsix with the real CLI
 * (`code --install-extension`), list it back with its version, then uninstall it.
 *
 *   node scripts/verify-vsix.mjs [--target <vscode-target>]   (default: host target)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { downloadAndUnzipVSCode, resolveCliArgsFromVSCodeExecutablePath } from "@vscode/test-electron";
import { readVSIXPackage } from "@vscode/vsce/out/zip.js";
import { hostTarget } from "./compile-binaries.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const t = argv.indexOf("--target");
const target = t !== -1 ? argv[t + 1] : hostTarget();
if (target !== "universal" && target !== hostTarget()) throw new Error(`Cannot verify ${target} on ${hostTarget()}`);
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const vsix = path.join(root, `${pkg.name}-${pkg.version}-${target}.vsix`);
if (!fs.existsSync(vsix)) {
  console.error(`missing ${vsix} (run: node scripts/package-extension.mjs --target ${target})`);
  process.exit(1);
}
const id = `${pkg.publisher}.${pkg.name}`;
fs.rmSync(`${vsix}.verified.json`, { force: true });
const { xmlManifest } = await readVSIXPackage(vsix);
const identity = xmlManifest.PackageManifest.Metadata[0].Identity[0].$;
if (identity.Id !== pkg.name || identity.Publisher !== pkg.publisher || identity.Version !== pkg.version ||
    (identity.TargetPlatform || "universal") !== target) {
  throw new Error(`VSIX identity does not match ${id}@${pkg.version} (${target})`);
}
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "cco-vsix-proof-"));
try {
  const extDir = path.join(temp, "extensions");
  const userDir = path.join(temp, "profile");
  const exe = await downloadAndUnzipVSCode(process.env.CCO_VSCODE_VERSION || undefined);
  const [cli, ...cliArgs] = resolveCliArgsFromVSCodeExecutablePath(exe);
  const ownDirs = cliArgs.filter((a) => !/^--(extensions-dir|user-data-dir)=/.test(a));
  const common = [...ownDirs, "--extensions-dir", extDir, "--user-data-dir", userDir];
  function code(args) {
    const onWindows = process.platform === "win32";
    const quoted = (arg) => onWindows && /\s/.test(arg) ? `"${arg}"` : arg;
    const res = spawnSync(quoted(cli), [...common, ...args].map(quoted), {
      cwd: root, encoding: "utf8", shell: onWindows, timeout: 120_000,
      env: { ...process.env, DONT_PROMPT_WSL_INSTALL: "1" }
    });
    return { status: res.status, out: `${res.stdout || ""}${res.stderr || ""}${res.error?.message || ""}` };
  }
  const install = code(["--install-extension", vsix, "--force"]);
  console.log(install.out.trim());
  if (install.status !== 0) throw new Error(`install failed (${install.status})`);
  const list = code(["--list-extensions", "--show-versions"]);
  console.log(list.out.trim());
  if (!list.out.toLowerCase().includes(`${id.toLowerCase()}@${pkg.version}`)) throw new Error(`${id}@${pkg.version} not listed after install`);
  const installedEntry = fs.readdirSync(extDir, { withFileTypes: true }).find((entry) =>
    entry.isDirectory() && (entry.name === `${id}-${pkg.version}` || entry.name === `${id}-${pkg.version}-${target}`));
  if (!installedEntry) throw new Error(`Cannot locate installed ${id}@${pkg.version}`);
  const installedRoot = path.join(extDir, installedEntry.name);
  const installed = JSON.parse(fs.readFileSync(path.join(installedRoot, "package.json"), "utf8"));
  if (installed.version !== pkg.version || installed.name !== pkg.name || installed.publisher !== pkg.publisher) {
    throw new Error(`Installed manifest does not match ${pkg.version} (${target})`);
  }
  for (const file of [installed.main, "media/chat/index.js", "media/chat/index.css", "resources/plugin/config/defaults.json", installed.scripts?.["vscode:uninstall"]?.replace(/^node /, "")]) {
    if (!file || !fs.statSync(path.join(installedRoot, file)).size) throw new Error(`Missing or empty packaged runtime file: ${file}`);
  }
  if (target !== "universal") {
    const bin = path.join(installedRoot, "bin", target.startsWith("win32") ? "cco-hook.exe" : "cco-hook");
    const ws = path.join(temp, "workspace");
    const cursor = path.join(ws, ".cursor");
    fs.mkdirSync(path.join(cursor, "agents"), { recursive: true });
    fs.writeFileSync(path.join(cursor, "agents", "fast-tier.md"), "---\nname: fast-tier\nmodel: composer-2.5\n---\n");
    fs.writeFileSync(path.join(cursor, "cco.json"), JSON.stringify({ shellGuard: { enabled: true } }));
    const hook = spawnSync(bin, ["beforeShellExecution"], {
      cwd: ws, encoding: "utf8", timeout: 15_000,
      input: JSON.stringify({ hook_event_name: "beforeShellExecution", command: "rm -rf /", workspace_roots: [ws] }),
      env: { ...process.env, CCO_PLUGIN_ROOT: path.join(installedRoot, "resources", "plugin"), CCO_SCOPE: "project" }
    });
    if (hook.status !== 0 || JSON.parse(hook.stdout).permission !== "deny") throw new Error(`Installed hook smoke failed: ${hook.error?.message || hook.stdout || hook.stderr}`);
  }
  const un = code(["--uninstall-extension", id]);
  console.log(un.out.trim());
  if (un.status !== 0) throw new Error(`uninstall failed (${un.status})`);
  if (code(["--list-extensions"]).out.toLowerCase().includes(id.toLowerCase())) throw new Error(`${id} still listed after uninstall`);
  if (target !== "universal") {
    const hash = createHash("sha256");
    for await (const chunk of fs.createReadStream(vsix)) hash.update(chunk);
    fs.writeFileSync(`${vsix}.verified.json`, JSON.stringify({
      extension: id, version: pkg.version, target, sha256: hash.digest("hex"),
      source_commit: process.env.GITHUB_SHA || null
    }, null, 2) + "\n");
  }
  console.log(`OK: ${path.basename(vsix)} installs, lists and uninstalls on ${hostTarget()}`);
} finally {
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
}
