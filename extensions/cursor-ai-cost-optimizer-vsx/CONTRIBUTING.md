# Contributing / building

The extension installs the repository’s Cursor hooks and hosts the AI Cost Chat panel. `resources/plugin/` is generated from `plugins/cursor-ai-cost-optimizer`.

## Layout

- `src/install.ts` — vscode-free install/doctor/uninstall logic (unit-tested with `node:test`).
- `src/extension.ts` — commands, status bar, doctor on activation, confirmation dialog, log channel.
- `src/scorer.ts` — TypeScript port of the plugin's `scripts/lib/scorer.mjs` (parity-tested).
- `resources/plugin/` — straight copy of the plugin (`rules`, `agents`, `skills`, `commands`, `scripts`,
  `config`, `hooks/hooks.json`); `CCO_PLUGIN_ROOT` for the plugin scripts run by the extension.
- `resources/entry/` — bundle-only copies of the scripts whose `main()` guards are keyed on
  `CCO_HOOK_MAIN`, plus the generated `cco-hook-bundle.mjs` the binaries are compiled from.
- `bin/` and `dist-bin/<target>/` contain the Bun-compiled hook binary for the host and each requested target.

## Build

Use Node.js 22 or newer and Bun.

```bash
npm ci
npm run package               # VSIX for the current host
npm run package:all           # six target VSIXs, cross-compiled locally
npm run verify:vsix           # install, execute the packaged hook and uninstall on this host
```

Packaging builds the extension host and chat webview and stages only their runtime assets in a temporary directory. `npm run package:universal` builds a Node.js-only package for local use.

## Release

1. Set the same version in the extension, plugin and marketplace manifests.
2. Dispatch **Release** to qualify a candidate without publication. **CI** and **Release** use the same six native runners and record the tested VSIX digests.
3. Push the matching `v<version>` tag. The tag run publishes the six qualified VSIXs, their receipts and `SHA256SUMS` to GitHub and verifies the uploaded digests. Set the repository variable `PUBLISH_OPENVSX=true` and secret `OVSX_TOKEN` to also publish them to Open VSX.

The `qualified-release` artifact contains the exact files used by both publishing jobs. Download it to a directory and use the same checks locally:

```bash
npm run publish:openvsx -- --artifacts /path/to/qualified-release --dry-run
npm run publish:openvsx -- --artifacts /path/to/qualified-release --check-registry
```

The public check verifies the version, platform and SHA-256 of each Open VSX download. It can be repeated while a package is awaiting registry review.

## Tests

```bash
npm run test:unit         # node:test: install/doctor/uninstall, scorer parity, compiled-binary behaviour (uses test/fixtures/fake-cursor-agent.sh)
npm run test:integration  # headless extension-host tests via @vscode/test-electron + xvfb-run
npm test                  # both
```

The integration suite uses a disposable copy of `test-fixtures/workspace`, a fresh editor profile and a fake Cursor CLI.

## Real-IDE proofs (Windows + WSL)

- `npm run test:cursor` — the extension test suite inside the real Cursor desktop (isolated user-data dir
  seeded from your profile; `scripts/test-cursor.sh`).
- `npm run uat:video` — records that run (frames + MP4 + runbook) under `.ai/uat-video/<run-id>/`.
- `npm run proof:ide-auth` — installs into the fixture, opens Cursor on it, sends a real chat prompt via
  SendKeys and asserts on disk (`.cursor/cco/state/hooks.jsonl`, `decisions.jsonl`, created files); evidence under
  `.ai/ide-proof/<run-id>/` including Cursor's own hooks log and the chat transcript.
- `scripts/factcheck-user-level.sh` — single-run IDE fact-check for user-level `~/.cursor/rules` /
  `~/.cursor/agents` loading (evidence under `.ai/ide-factcheck/<run-id>/`).
- `npm run proof:no-stone` — chains the plugin's real E2E, natural-prompt routing asserted via
  `decisions.jsonl`, the functional proof and the IDE proof into one report.
