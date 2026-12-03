---
name: cco
description: Help and quickstart for AI Cost Optimizer.
---

# AI Cost Optimizer

Run `/cco-init` in the project you want to enable, then start a new Cursor chat. The setup adds project hooks, generated tier agents and routing state under `.cursor/`.

| Tier | What it suits |
| --- | --- |
| Fast | Quick questions and small changes |
| Balanced | Typical features and bug fixes |
| Deep | Complex or risky changes |

Keep your usual chat model. The hooks can advise when a delegation is estimated to cost less, rewrite a CCO delegation, or steer risky work to a stronger tier. The routing notice shows the selected tier model and its estimated cost when pricing is available.

Use `[cco:fast]`, `[cco:balanced]` or `[cco:deep]` to request a tier, `[cco:auto]` to use the default policy, or `[cco:off]` to bypass routing for one request.

- `/cco-models` changes the tier models.
- `/cco-report` shows routing decisions and net estimated savings.
- `/cco-doctor` checks the project setup.
- `/cco-off` and `/cco-on` pause and resume CCO for the project.
- `/cco-uninstall` removes the generated project assets.
- `/cco-benchmark` measures real Cursor usage and asks before running.
