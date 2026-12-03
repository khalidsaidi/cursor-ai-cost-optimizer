#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { TARGETS, hostTarget } from "./compile-binaries.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const { values } = parseArgs({ options: {
  target: { type: "string" },
  all: { type: "boolean" },
  "skip-compile": { type: "boolean" },
  "no-binaries": { type: "boolean" }
} });
const targets = values["no-binaries"] ? ["universal"] : values.all ? Object.keys(TARGETS) : [values.target ?? hostTarget()];
for (const target of targets) {
  if (!values["no-binaries"] && !Object.hasOwn(TARGETS, target)) throw new Error(`Unknown VSIX target: ${target}`);
}

function run(command, args, cwd = root, shell = false) {
  const result = spawnSync(command, args, { cwd, stdio: "inherit", shell, windowsHide: true });
  if (result.status !== 0) throw new Error(`Failed to run ${command} (exit ${result.status ?? result.error?.message})`);
}

const pkg = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
const repository = pkg.repository.url.replace(/\.git$/, "");
const docsRef = process.env.GITHUB_REF_TYPE === "tag" ? process.env.GITHUB_REF_NAME : "HEAD";
const docsDirectory = `${encodeURIComponent(docsRef)}/${pkg.repository.directory}`;
if (!values["skip-compile"]) {
  run(process.execPath, ["scripts/sync-assets.mjs", "--skip-icon"]);
  run("npm", ["run", "lint"], root, process.platform === "win32");
  run("npm", ["run", "compile"], root, process.platform === "win32");
  run("npm", ["run", "build:webview"], root, process.platform === "win32");
}

// Stage only the extension's runtime assets. Parallel packaging and failed builds leave the source manifest intact.
const stage = await fs.mkdtemp(path.join(os.tmpdir(), "cco-vsix-"));
const vsce = path.join(root, "node_modules", "@vscode", "vsce", "vsce");
try {
  for (const entry of ["README.md", "CHANGELOG.md", "LICENSE", "THIRD_PARTY_NOTICES.md", "l10n", "media", "resources/plugin", "resources/icon.png", "dist/extension.js", "scripts/uninstall.js"]) {
    await fs.mkdir(path.dirname(path.join(stage, entry)), { recursive: true });
    await fs.cp(path.join(root, entry), path.join(stage, entry), { recursive: true });
  }
  pkg.scripts = { "vscode:uninstall": pkg.scripts["vscode:uninstall"] };
  delete pkg.dependencies;
  delete pkg.devDependencies;
  await fs.writeFile(path.join(stage, "package.json"), JSON.stringify(pkg, null, 2) + "\n");

  for (const target of targets) {
    const out = path.join(root, `${pkg.name}-${pkg.version}-${target}.vsix`);
    const args = [
      vsce, "package", "--no-dependencies", "--out", out,
      "--baseContentUrl", `${repository}/blob/${docsDirectory}`,
      "--baseImagesUrl", `${repository}/raw/${docsDirectory}`
    ];
    if (target !== "universal") {
      if (!values["skip-compile"]) run(process.execPath, ["scripts/compile-binaries.mjs", "--target", target]);
      const binary = target.startsWith("win32") ? "cco-hook.exe" : "cco-hook";
      await fs.mkdir(path.join(stage, "bin"), { recursive: true });
      const stagedBinary = path.join(stage, "bin", binary);
      await fs.copyFile(path.join(root, "dist-bin", target, binary), stagedBinary);
      if (!target.startsWith("win32")) await fs.chmod(stagedBinary, 0o755);
      args.push("--target", target);
      run(process.execPath, args, stage);
      await fs.unlink(stagedBinary);
    } else {
      run(process.execPath, args, stage);
    }
    console.log(`Packaged ${path.basename(out)}`);
  }
} finally {
  await fs.rm(stage, { recursive: true, force: true, maxRetries: 5 });
}
