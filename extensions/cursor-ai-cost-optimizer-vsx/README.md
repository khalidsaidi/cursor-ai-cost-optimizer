# AI Cost Optimizer for Cursor

Choose a model tier for your next coding task and see the estimated cost of the turn. **AI Cost Chat** sends the request directly through your signed-in Cursor CLI. CCO can also add routing advice and quality guardrails to Cursor’s built-in chat.

## See the cost of an edit

Open **AI Cost Chat** and ask it to add a Fahrenheit-to-Celsius function. The panel shows the tier and selected model, the file edit, and the estimated cost. Open the edit to review the diff. The Auto comparison prices the same reported tokens at Auto’s rate.

![AI Cost Chat shows the Fast tier, a temperature-conversion edit, its diff, and example cost estimates.](media/screenshots/ai-cost-chat.png)

*The installed extension in VS Code with a sample CLI response and sample usage.*

## Get started

1. Open a trusted project. For a manual install, run **Extensions: Install from VSIX…** in the Command Palette and choose the package for your extension host.
2. Open **AI Cost Chat** from the Activity Bar or run **AI Cost Optimizer: Open cost-routed chat**. Install and sign in to the Cursor CLI on the machine where the extension runs. The panel shows setup controls if the CLI is missing or signed out.
3. Send a request with **Route automatically**, or pick **Fast tier**, **Balanced tier**, or **Deep tier** for that turn. Use **Tier models** to change which model each tier uses.

Ready-made packages are distributed through [GitHub Releases](https://github.com/khalidsaidi/cursor-ai-cost-optimizer/releases) when a version is published. To build a local package, see the [build instructions](CONTRIBUTING.md#build).

| Extension host | VSIX target |
| --- | --- |
| Windows x64 | `win32-x64` |
| Windows ARM64 | `win32-arm64` |
| macOS Intel | `darwin-x64` |
| macOS Apple silicon | `darwin-arm64` |
| Linux x64 | `linux-x64` |
| Linux ARM64 | `linux-arm64` |

For WSL, SSH, or a container, match the host that runs the extension. Install the CLI there if you want to use **AI Cost Chat**. Targeted VSIX files include a hook runtime. The portable Node hook and the universal package require Node.js 18+.

## Use CCO in Cursor’s built-in chat

The default **Everywhere** setup registers CCO in your Cursor user configuration. **AI Cost Optimizer: Turn On / Update Models** also offers **This project only**. Built-in chat needs Cursor 3.13 or newer. The hooks can use a bundled catalogue if the CLI is unavailable and Cursor checks model access on your plan.

- Keep your usual chat model. Routine cost routing is advisory. Explicit tier overrides and risk escalations can briefly hold a tool call while Cursor delegates.
- Use `[cco:fast]`, `[cco:balanced]`, or `[cco:deep]` to select a tier for a request. Use `[cco:off]` to bypass built-in routing for one request.
- Open **AI Cost** in the status bar to see the current tier models, recent routing and estimated project savings. Choose **Pause / Resume Here** to pause built-in routing for the open project.
- If a remote window shows **reload to finish**, reload it so Cursor can see the generated tier agents.

Savings depend on the work and the models. Built-in chat estimates include the chat model’s dispatch and relay overhead. The [measured runs](https://github.com/khalidsaidi/cursor-ai-cost-optimizer#measured-results-maintainers-account-pro-plan-2026-09-02) explain when delegation saved money and when it cost more.

## Review changes and control what goes with a request

- The panel shows the active file and selected lines in the context chip. Toggle it off to omit that context. Use **Add file** or type **@** to tell the model which files to read.
- **Keep** and **Undo** apply to an individual file. When Git checkpoints are available, **Restore workspace** asks before restoring the workspace to before the turn. That can overwrite your later edits. Without a checkpoint, **Undo pending edits** reverses matching file diffs.
- **History** opens earlier panel conversations. **New** starts a new one.
- The built-in chat budget and routing controls are available under **AI Cost Optimizer** in Settings. The panel uses the separate `costOptimizer.chat.*` settings.

## Data and removal

The hooks can fetch Cursor’s public prices and use the CLI to discover models. Setup can also probe models using your account. CCO sends no telemetry of its own.

**AI Cost Chat** sends the prompt and enabled context through the CLI. The editor profile stores recent conversations, including prompts, replies and diffs. It also stores workspace checkpoints if enabled. Delete individual conversations from **History**.

**Everywhere** registers hooks, generated agents and a CLI agent mirror under `~/.cursor/`. Routing state lives in the extension’s storage. **This project only** adds generated assets under the project’s `.cursor/` directory. Use **AI Cost Optimizer: Remove** in each project where you installed project hooks before uninstalling. Uninstall clears user-scope hooks, generated agents and extension storage while retaining retired-plugin backups.

[Release notes](CHANGELOG.md) · [Report an issue](https://github.com/khalidsaidi/cursor-ai-cost-optimizer/issues) · [Third-party notices](THIRD_PARTY_NOTICES.md) · [MIT license](LICENSE)
