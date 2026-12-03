# AI Cost Optimizer

Uses Fast, Balanced and Deep subagents to route work in Cursor chat. Keep your usual chat model, including Auto. The hooks apply the tier policy when Cursor submits prompts and calls tools.

## Installation

```
/add-plugin cursor-ai-cost-optimizer
```

Then, in a project, run `/cco-init` once. It takes a few seconds, writes only inside the project's `.cursor/` folder (see below), and maps tiers from your account's model list (or the bundled catalogue if the Cursor CLI is not installed). Start a new chat afterwards. Projects you did not enable are left completely alone: no files, no messages in the chat, no hooks.

## How it works

| Tier | Typical work | Default model (first available on your account) |
|---|---|---|
| FAST | quick answers, small edits, lookups | Composer 2.5 |
| BALANCED | features, bug fixes | Claude Sonnet 5 thinking |
| DEEP | risky, complex, multi-file, security, data | Claude Opus 5 thinking |

- The routing rule scores complexity, risk, breadth, uncertainty and latency. Simple questions and tiny edits usually stay in the chat. An expensive chat can delegate work to a cheaper model when the estimated savings cover the dispatch and relay.
- Hooks can rewrite CCO delegations, enforce explicit tier overrides and steer higher-risk work. Routine cost advice allows the tool call by default. Strict mode can temporarily deny matching calls, with an escape hatch after the configured number of denials.
- The read-only Fast research subagent can explore the workspace. When CCO detects the project's test command it includes it in the delegation. Optional hook-side verification requires `verification.autoRunTests: true` and a Cursor client that reports Task completion via `postToolUse`. The subagent normally runs the acceptance checks itself.
- A routed task emits a notice with the configured tier model and its estimated cost when priced. `/cco-report` shows net estimated savings across comparable tasks. It uses list prices and typical token counts.
- The optional per-chat budget warns at 80%. Enforcement can switch eligible work to Fast at twice the budget, subject to model availability, risk floors and explicit overrides.

## Components

| Type | Name | Purpose |
|---|---|---|
| Rule | `cco-routing` | routing protocol (always applied) |
| Agents | `fast-tier`, `balanced-tier`, `deep-tier`, `tier-verifier`, `fast-research` | tier subagents, a read-only verifier, and a read-only explorer; `/cco-init` writes copies with real models into `.cursor/agents/` |
| Skills | `cco-init`, `cco-model-config`, `cco-report` | setup (user-invoked), model mapping, decision report |
| Commands | `/cco`, `/cco-init`, `/cco-models`, `/cco-report`, `/cco-doctor`, `/cco-off`, `/cco-on`, `/cco-uninstall`, `/cco-benchmark` | help, model choice, report with estimated savings, health check, off/on per project, real benchmark (asks first; costs usage) |
| Hooks | `workspaceOpen`, `sessionStart`, `beforeSubmitPrompt`, `preToolUse`, `postToolUse`, `subagentStop`, `beforeShellExecution`, `sessionEnd` | discovery refresh, routing enforcement, learning, logging |

## Configuration (`.cursor/cco.json`)

```json
{
  "enabled": true,
  "modelOverrides": { "fast": "", "balanced": "", "deep": "" },
  "modelOverridePolicy": "best_effort",
  "pricing": { "plan": "pro" },
  "thresholds": { "fastMax": 3.4, "balancedMax": 6.4 },
  "guardrails": { "riskNoFast": 7, "riskForceDeep": 9 },
  "enforcement": { "mode": "advise", "requireDelegation": "auto", "minSavingsFactor": 1.3, "relayOnly": true, "maxDenialsPerConversation": 2 },
  "shellGuard": { "enabled": false },
  "budget": { "sessionUsd": 0, "warnAtFraction": 0.8, "enforce": false }
}
```

- `enforcement.mode`: `advise` (default: routine cost advice is attached to tool calls) or `strict` (the advice becomes a refusal, with an escape hatch after `maxDenialsPerConversation`).
- `enforcement.requireDelegation`: `auto` (router mode when the chat model costs ≥ `minSavingsFactor`× the FAST tier; otherwise only high-risk work is redirected), `always`, or `never`. `relayOnly: false` lets the chat model keep using tools after a delegation.
- `discovery.tierPreferences` (see `config/defaults.json`): ordered regex lists per tier; the first available, runnable match wins, price breaks ties.
- `pricing.plan`: `teams`/`enterprise` adds the $0.25/M Cursor Token Rate for third-party models to estimates.
- `shellGuard.enabled`: opt-in blocker for a short list of destructive shell commands (its `beforeShellExecution` hook is only registered when this is on; re-run setup after changing it).
- Overrides per request: `[cco:fast]`, `[cco:balanced]`, `[cco:deep]`, `[cco:auto]`, `[cco:off]`.

## User scope (nothing in any repo)

`cco-init --scope user --state-root <dir>` registers CCO in Cursor's user-level config instead of a project: CCO entries in `~/.cursor/hooks.json`, generated tier agents in `~/.cursor/agents/`, an agents-only CLI mirror in `~/.cursor/plugins/local/cco-agents` and a private state root. Chat hooks send the routing instructions. The extension’s Everywhere setup uses this scope.

## What CCO writes on your machine

Only inside the project where you ran `/cco-init`:

| Path | What |
|---|---|
| `.cursor/hooks.json`, `.cursor/cco-hook.mjs` | CCO's hook entries (merged with yours; the IDE reads project hooks) and the small shim they run; commit both together, the shim is a no-op for teammates without the plugin |
| `.cursor/agents/cco-*.md` | five subagent files with the mapped `model:` (generated marker; your own files are never overwritten) |
| `.cursor/cco.json` | settings; created only when you change one (`/cco-models`, `/cco-off`) |
| `.cursor/cco/` | model mapping, price cache, decision and hook logs (scores only, never prompt text); ignores itself in git |

Nothing is written outside the project. Remove everything with `/cco-uninstall`, or turn it off with `/cco-off`. If you remove the plugin from Cursor without uninstalling per project, the leftover shim removes its own hook entries and itself the first time it runs, so nothing lingers.

## Network access and data

CCO sends no telemetry. Setup and background refresh can contact Cursor for pricing and model discovery:

| Call | When | What is sent |
|---|---|---|
| `GET https://cursor.com/docs/models-and-pricing.md` | setup, then at most daily | nothing (public page fetch) |
| `cursor-agent models` | setup, daily refresh of the model list | nothing (lists models) |
| probe requests ("Reply with exactly this text"), one per candidate model | only with `/cco-init --probe` or `/cco-models` | the probe prompt; billed like any request |

The local decision and hook logs hold routing scores, tool and model names, and estimates. A short-lived hook replay cache can contain the output of enabled verification or shell-guard hooks. Older installations may still have earlier logs and replay entries in `.cursor/cco/state/`. Subagent sessions started by CCO are ordinary Cursor requests under your account and appear in Cursor's own usage dashboard.

Requirements: Node.js 18+ on PATH (hooks run `node`). The Cursor CLI (`cursor-agent`) is optional: with it, tiers are mapped from your account's real model list; without it, from the bundled catalogue. In the interactive CLI, add `node` (and your test runner) to the command allowlist or run with `--force`, otherwise each subagent command asks for approval. The Open VSX extension in this repository ships a self-contained hook binary per platform for machines without Node.

## Pricing data

Per-model rates are parsed from `https://cursor.com/docs/models-and-pricing.md` (input, cache write, cache read, output; fast variants priced 2×). A snapshot ships in `config/pricing.json` and is refreshed daily.

## Verification

```bash
node --test test/                                            # unit tests, no network
node scripts/cco-e2e-real.mjs --workspace .                  # real Cursor calls in temporary workspaces
node scripts/cco-benchmark.mjs --workspace . --repeats 1     # real usage-priced benchmark
```

Measured results and platform findings are in the repository README.

## License

MIT
