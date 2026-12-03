#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { TARGETS } from "./compile-binaries.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const repo = path.resolve(root, "../..");
const { values } = parseArgs({ options: {
  artifacts: { type: "string", default: "." },
  targets: { type: "string" },
  tag: { type: "string" },
  "version-only": { type: "boolean" },
  "dry-run": { type: "boolean" },
  "check-registry": { type: "boolean" }
} });
const { name, publisher, version } = await readJson(path.join(root, "package.json"));
const artifacts = path.resolve(values.artifacts);
const registry = (process.env.OVSX_REGISTRY_URL || "https://open-vsx.org").replace(/\/$/, "");
const targets = values.targets ? [...new Set(values.targets.split(",").map((target) => target.trim()))] : Object.keys(TARGETS);
const source = process.env.GITHUB_SHA;

function readJson(file) {
  return fs.readFile(file, "utf8").then(JSON.parse);
}

async function sha256(stream) {
  const hash = createHash("sha256");
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest("hex");
}

if (values.tag) {
  const plugin = await readJson(path.join(repo, "plugins", name, ".cursor-plugin", "plugin.json"));
  const marketplace = await readJson(path.join(repo, ".cursor-plugin", "marketplace.json"));
  if (values.tag !== `v${version}` || plugin.version !== version || marketplace.metadata.version !== version) {
    throw new Error(`Version mismatch: tag=${values.tag}, extension=${version}, plugin=${plugin.version}, marketplace=${marketplace.metadata.version}`);
  }
}
if (values["version-only"]) {
  if (!values.tag) throw new Error("--version-only requires --tag");
  console.log(`All manifests match ${values.tag}`);
  process.exit(0);
}
if (values["dry-run"] && values["check-registry"]) throw new Error("Choose either --dry-run or --check-registry");
for (const target of targets) {
  if (!Object.hasOwn(TARGETS, target)) throw new Error(`Unknown VSIX target: ${target}`);
}

// Preflight the complete selection before uploading anything. Archives are the bytes verified on native CI.
const packages = [];
for (const target of targets) {
  const filename = `${name}-${version}-${target}.vsix`;
  const archive = path.join(artifacts, filename);
  const receipt = await readJson(`${archive}.verified.json`);
  const digest = await sha256(createReadStream(archive));
  if (receipt.extension !== `${publisher}.${name}` || receipt.target !== target || receipt.version !== version ||
      receipt.sha256 !== digest || !/^[a-f0-9]{40}$/.test(receipt.source_commit || "") ||
      (source && receipt.source_commit !== source)) {
    throw new Error(`Native verification receipt does not match ${filename}`);
  }
  packages.push({ target, archive, filename, digest, source: receipt.source_commit });
}
if (new Set(packages.map((pkg) => pkg.source)).size !== 1) throw new Error("Packages come from different source commits");
if (!values["check-registry"] && packages.length === Object.keys(TARGETS).length) {
  await fs.writeFile(path.join(artifacts, "SHA256SUMS"), packages.map((pkg) => `${pkg.digest}  ${pkg.filename}\n`).join(""));
}
console.log(`Verified ${version} package receipts: ${targets.join(", ")}`);
if (values["dry-run"]) process.exit(0);

async function checkPublicDownload(pkg) {
  const url = `${registry}/api/${publisher}/${name}/${pkg.target}/${version}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (response.status === 404) {
    await response.body?.cancel();
    return false;
  }
  if (!response.ok) throw new Error(`Open VSX metadata for ${pkg.target} returned HTTP ${response.status}`);
  const entry = await response.json();
  if (entry.namespace !== publisher || entry.name !== name || entry.version !== version || entry.targetPlatform !== pkg.target || !entry.files?.download) {
    throw new Error(`Open VSX returned mismatched metadata for ${pkg.target}`);
  }
  const download = await fetch(entry.files.download, { signal: AbortSignal.timeout(120_000) });
  if (!download.ok || !download.body) throw new Error(`Open VSX download for ${pkg.target} returned HTTP ${download.status}`);
  if (await sha256(download.body) !== pkg.digest) throw new Error(`Open VSX download digest does not match ${pkg.filename}`);
  return true;
}

if (!values["check-registry"]) {
  const token = process.env.OVSX_TOKEN || process.env.OVSX_PAT;
  if (!token) throw new Error("Set OVSX_TOKEN or OVSX_PAT to an Open VSX publishing token.");
  for (const pkg of packages) {
    if (await checkPublicDownload(pkg)) {
      console.log(`Already published and verified: ${pkg.filename}`);
      continue;
    }
    // Keep the token in the environment and the archive path out of the Windows shell command.
    const result = spawnSync(process.platform === "win32" ? "npx.cmd" : "npx",
      ["--yes", "ovsx@1.4.0", "publish", pkg.filename, "--target", pkg.target], {
        cwd: artifacts, env: { ...process.env, OVSX_PAT: token }, stdio: "inherit",
        shell: process.platform === "win32", windowsHide: true
      });
    if (result.status !== 0) {
      console.error(`Open VSX upload did not succeed for ${pkg.target}.`);
      process.exitCode = 1;
    }
  }
}

const downloads = await Promise.allSettled(packages.map(async (pkg) => {
  if (!await checkPublicDownload(pkg)) throw new Error(`${pkg.filename} is not public yet`);
  console.log(`Verified public download: ${pkg.filename}`);
}));
for (const result of downloads) {
  if (result.status === "rejected") {
    console.error(result.reason.message);
    process.exitCode = 1;
  }
}
if (process.exitCode) console.error("Recheck public availability with --check-registry and the same qualified artifacts.");
