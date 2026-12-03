#!/usr/bin/env node
/**
 * preToolUse hook (matcher: Task).
 * Deterministic routing enforcement at the moment of delegation:
 *  - reads the CCO-SCORES line the routing rule asks the parent to include (falls back to heuristics),
 *  - honors override tokens (from the Task prompt or the captured user prompt),
 *  - applies risk guardrails and field-learning escalation,
 *  - rewrites `subagent_type` when the parent picked a tier the policy forbids,
 *  - logs every decision to .cursor/cco/state/decisions.jsonl.
 * Fail-open: any error results in {permission:"allow"}.
 */
import {
  readStdin,
  safeJsonParse,
  workspaceFromPayload,
  workspacePaths,
  readJsonSafe,
  appendJsonl,
  hookLog,
  emit,
  nowIso,
  CCO_AGENT_NAMES,
  isEnabled, isMain, applyScopeArgs, agentForTier, isCcoAgent, asNumber, hookClient } from "./lib/common.mjs";
applyScopeArgs();
import { loadConfig } from "./lib/config.mjs";
import { parseOverride, parseScoresLine, heuristicScores, decideTier, applyStateEscalation, formatScoresLine } from "./lib/scorer.mjs";
import { loadJointState, modelLimitedUntil } from "./lib/state.mjs";
import { tierLabel, modelLabel, reasonLabel } from "./lib/labels.mjs";
import { readWorkspaceAgentModel } from "./lib/agents.mjs";
import { tierFor } from "./lib/models.mjs";
import { detectTestCommand, estimateTaskCostUsd, parentOverheadUsd, formatUsd, delegationWorth } from "./lib/project.mjs";
import { updateSession, loadSession, createSession, normalizeModelId, syncTurnFromTranscript, guessTranscriptPath, saveSession } from "./lib/session.mjs";
import { loadPricing, resolveModelPrice, blendedRatePerMillion } from "./lib/pricing.mjs";

export function evaluateTask({ toolInput, config, state = null, lastPrompt = null, conversationId = null, runtime = null, workspace = null, limitsPath = null }) {
  const requestedAgent = String(toolInput?.subagent_type || "");
  // Cursor's built-in `explore` subagent is the model's natural choice for research; take it over so the
  // research runs on the mapped FAST model and counts as the research step.
  const builtinExplore = requestedAgent === "explore" && workspace && readWorkspaceAgentModel(workspace, "fast-research");
  if (requestedAgent === "fast-research" || requestedAgent === "tier-verifier" || builtinExplore) {
    const targetAgent = builtinExplore ? "fast-research" : requestedAgent;
    const model = (workspace && readWorkspaceAgentModel(workspace, targetAgent)) || runtime?.profiles?.fast?.model || "inherit";
    return { applies: true, research: true, requestedAgent, targetAgent, targetTier: "fast", requestedTier: "fast", rewritten: Boolean(builtinExplore), reason: targetAgent === "fast-research" ? (builtinExplore ? "research_builtin_explore_rewritten" : "research") : "verification", override: null, overrideSource: null, scores: null, scoreSource: null, effort: null, guardrail: null, computedTier: "fast", learning: { escalated: false }, model, updatedPrompt: String(toolInput?.prompt || "") };
  }
  const requestedTier = tierFor(requestedAgent);
  if (!requestedTier) {
    return { applies: false, requestedAgent };
  }
  const prompt = String(toolInput?.prompt || "");
  const description = String(toolInput?.description || "");
  const tokens = config?.overrideTokens || {};

  let override = parseOverride(`${description}\n${prompt}`, tokens);
  let overrideSource = override ? "task_prompt" : null;
  if (!override && lastPrompt && (!conversationId || !lastPrompt.conversation_id || lastPrompt.conversation_id === conversationId)) {
    const fromUser = parseOverride(lastPrompt.prompt || "", tokens);
    if (fromUser) {
      override = fromUser;
      overrideSource = "user_prompt";
    }
  }

  let scores = parseScoresLine(prompt);
  let scoreSource = "cco_scores_line";
  if (!scores) {
    scores = heuristicScores(`${description}\n${prompt}`);
    scoreSource = "heuristic";
  }
  // The parent's risk score is a floor, not the last word: the user's own prompt is scored too (production,
  // auth, payments, secrets, data loss…) and the higher of the two counts. A model that rates a production
  // OAuth-secret change risk=5 must not send it to the cheapest tier.
  const userRisk = Math.max(
    asNumber(lastPrompt?.heuristic?.scores?.risk, 0),
    asNumber(heuristicScores(`${description}\n${prompt}`)?.risk, 0)
  );
  if (userRisk > asNumber(scores.risk, 0)) {
    scores = { ...scores, risk: userRisk };
    scoreSource = `${scoreSource}+risk_floor`;
  }

  const decision = decideTier({ scores, override, config });
  let finalTier = decision.tier;
  let learning = { escalated: false, reason: null };
  if (config?.learning?.enabled !== false) {
    learning = applyStateEscalation({ tier: finalTier, state, config, override });
    finalTier = learning.tier;
  }

  // When the parent's own scores land in a tier the policy allows, respect the parent's choice
  // unless a guardrail or override says otherwise. This keeps the LLM's judgement primary and
  // the hook as a safety net rather than a second opinion.
  const policyMin = decision.minTier;
  const tierOrder = ["fast", "balanced", "deep"];
  const requestedIdx = tierOrder.indexOf(requestedTier);
  const minIdx = tierOrder.indexOf(policyMin);
  let target = requestedTier;
  let reason = "parent_choice_within_policy";
  if (override && override !== "auto") {
    target = override;
    reason = `override_${override}`;
  } else if (requestedIdx < minIdx) {
    target = policyMin;
    reason = decision.guardrail || "risk_guardrail";
  } else if (learning.escalated && tierOrder.indexOf(learning.tier) > requestedIdx) {
    target = learning.tier;
    reason = `learning:${learning.reason}`;
  }

  const modelFor = (t) => (workspace && readWorkspaceAgentModel(workspace, agentForTier(t, workspace))) || runtime?.profiles?.[t]?.model || "inherit";
  // A tier whose model is on cooldown (it refused to start a subagent recently: usage limit) steps down to the
  // nearest lower tier whose model is usable, rather than failing the same way again.
  let limited = null;
  if (limitsPath) {
    let idx = tierOrder.indexOf(target);
    while (idx > 0 && modelLimitedUntil(limitsPath, modelFor(tierOrder[idx]))) {
      limited = limited || { tier: tierOrder[idx], model: modelFor(tierOrder[idx]), until: modelLimitedUntil(limitsPath, modelFor(tierOrder[idx])) };
      idx -= 1;
    }
    if (limited) {
      target = tierOrder[idx];
      reason = `model_limited:${limited.model}`;
    }
  }
  const rewritten = target !== requestedTier;
  const targetAgent = agentForTier(target, workspace);
  const model = modelFor(target);
  const scoresLine = formatScoresLine(scores);
  let updatedPrompt = prompt;
  if (!/CCO-SCORES:/i.test(prompt)) {
    updatedPrompt = `${scoresLine}\n${prompt}`;
  }
  const testCommand = workspace ? detectTestCommand(workspace) : null;
  // No project test runner but the task itself adds or touches tests: the subagent must run those before it
  // finishes (measured: a routed task once handed back a failing test the parent could not re-check).
  if (!testCommand && /\btests?\b/i.test(prompt) && !/Acceptance:/i.test(updatedPrompt)) {
    updatedPrompt += "\n\nAcceptance: run every test file you add or change (for example `node --test <file>`) and fix failures before finishing; report the command and its result. If a failure is outside your tier's budget, reply with CCO-ESCALATE instead of guessing.";
  }
  if (testCommand && !/Acceptance:/i.test(updatedPrompt)) {
    updatedPrompt += `\n\nAcceptance: after your changes run \`${testCommand.command}\` and report the result. If it fails and the fix is outside your tier's budget, reply with CCO-ESCALATE instead of retrying.`;
  }

  return {
    applies: true,
    requestedAgent,
    requestedTier,
    targetAgent,
    targetTier: target,
    rewritten,
    reason,
    override,
    overrideSource,
    scores,
    scoreSource,
    effort: decision.effort,
    guardrail: decision.guardrail,
    minTier: decision.minTier,
    computedTier: decision.tier,
    learning,
    limited,
    model,
    updatedPrompt,
    testCommand: testCommand?.command || null
  };
}

async function main() {
  const payload = safeJsonParse((await readStdin()).trim() || "{}");
  const workspace = workspaceFromPayload(payload);
  const paths = workspace ? workspacePaths(workspace) : null;
  try {
    const enabled = workspace ? isEnabled(workspace) : { enabled: false, reason: "no_workspace" };
    if (String(payload.tool_name || "") !== "Task" || !workspace || !enabled.enabled) {
      // Paused in this project: the routing rule and the cco-* subagents are still loaded (they are Cursor's,
      // not per-project), so a delegation must be turned back into plain in-chat work here.
      const requested = String(payload.tool_input?.subagent_type || "");
      if (enabled.reason === "workspace_opt_out" && isCcoAgent(requested)) {
        emit({
          permission: "deny",
          agent_message: "AI Cost Optimizer is paused in this project: do this task directly in this chat (no tier delegation) and do not add a [cco: …] footer.",
          user_message: "Cost Optimizer is paused here; working in chat."
        });
        return;
      }
      emit({ permission: "allow" });
      return;
    }
    const config = loadConfig(workspace);
    const state = paths ? loadJointState(paths.jointStatePath) : null;
    const sessionForOverride = payload.conversation_id ? loadSession(workspace, payload.conversation_id) : null;
    if (sessionForOverride && syncTurnFromTranscript(sessionForOverride, payload.transcript_path || guessTranscriptPath(workspace, payload.conversation_id))) {
      saveSession(workspace, sessionForOverride);
    }
    // The session keeps what the user's own prompt scored (no prompt text is stored): the override token it carried
    // and its heuristic scores, whose risk is a floor under the parent's own CCO-SCORES line.
    const lastPrompt = sessionForOverride?.promptMeta?.override || sessionForOverride?.decision?.scores
      ? {
          conversation_id: payload.conversation_id,
          prompt: sessionForOverride?.promptMeta?.override ? `[cco:${sessionForOverride.promptMeta.override}]` : "",
          heuristic: sessionForOverride?.decision?.scores ? { scores: sessionForOverride.decision.scores } : undefined
        }
      : null;
    const runtime = paths ? readJsonSafe(paths.runtimePath) : null;
    const result = evaluateTask({
      toolInput: payload.tool_input || {},
      config,
      state,
      lastPrompt,
      conversationId: payload.conversation_id || null,
      runtime,
      workspace,
      limitsPath: paths ? paths.limitsPath : null
    });
    if (!result.applies) {
      emit({ permission: "allow" });
      return;
    }
    if (result.research) {
      if (workspace && payload.conversation_id) {
        if (!loadSession(workspace, payload.conversation_id)) {
          createSession({ workspace, conversationId: payload.conversation_id, model: normalizeModelId(payload.model), payload });
        }
        updateSession(workspace, payload.conversation_id, (s) => ({ research: [...(s.research || []), { ts: nowIso(), agent: result.targetAgent, model: result.model }] }));
      }
      if (paths && config?.enforcement?.logDecisions !== false) {
        appendJsonl(paths.decisionsPath, { ts: nowIso(), conversation_id: payload.conversation_id ?? null, requested: result.requestedAgent, final: result.targetAgent, model: result.model, rewritten: result.rewritten, reason: result.reason });
      }
      const output = { permission: "allow", user_message: `${result.targetAgent === "fast-research" ? "Research" : "Verification"} on ${modelLabel(result.model, loadPricing(paths?.pricingPath))}` };
      if (result.rewritten) {
        output.updated_input = { ...(payload.tool_input || {}), subagent_type: result.targetAgent };
        output.agent_message = `CCO: research runs on fast-research (${result.model}) instead of the built-in explore subagent. Use its summary and continue.`;
      }
      emit(output);
      return;
    }
    // Keep the work in the chat when the target tier's model is not materially cheaper than the chat
    // model and the delegation is not a quality escalation (risk guardrail / user override).
    const session = workspace && payload.conversation_id ? loadSession(workspace, payload.conversation_id) : null;
    const sessionModel = session?.model || normalizeModelId(payload.model);
    const qualityDriven = Boolean(result.override && result.override !== "auto") || Boolean(result.guardrail && String(result.guardrail).startsWith("risk")) || result.learning?.escalated;
    // A tier model the user picked (Settings / Choose tier models) is used as chosen, cheaper or not.
    const userChosen = Boolean(String(config?.modelOverrides?.[result.targetTier] || "").trim());
    // A tiny one-file change: a subagent's own session start costs more than the whole edit (measured through the
    // CLI: a one-line addition cost $0.070 delegated against $0.064 done in place). It stays in the chat.
    const tinyTask = Boolean(sessionForOverride?.promptMeta?.tiny) && result.targetTier === "fast" && !(result.override && result.override !== "auto") && !userChosen && config?.enforcement?.requireDelegation !== "always";
    if (tinyTask) {
      if (paths && config?.enforcement?.logDecisions !== false) {
        appendJsonl(paths.decisionsPath, { ts: nowIso(), conversation_id: payload.conversation_id ?? null, requested: result.requestedAgent, final: "chat", model: sessionModel, rewritten: false, reason: "tiny_task_stays_in_chat", scores: result.scores, scoreSource: result.scoreSource, effort: result.effort });
      }
      emit({
        permission: "deny",
        agent_message: "CCO: this is a small one-file change: do it directly in this chat now (a subagent's start-up would cost more than the edit). Do not call Task for it and do not mention routing.",
        user_message: "Small change: done in the chat."
      });
      return;
    }
    if (config?.enforcement?.requireDelegation !== "always" && !qualityDriven && !userChosen && sessionModel && result.model !== "inherit") {
      const pricing = loadPricing(paths?.pricingPath);
      const sessionRate = blendedRatePerMillion(resolveModelPrice(sessionModel, pricing, { overrides: config?.pricing?.overrides }));
      const tierRate = blendedRatePerMillion(resolveModelPrice(result.model, pricing, { overrides: config?.pricing?.overrides }));
      // Escalating to a stronger (pricier) model is the parent's quality call and is always allowed;
      // only a sideways/downward move that does not save money once the subagent's session start is paid is pointless.
      const worth = delegationWorth({ tier: result.targetTier, tierModel: result.model, sessionModel, pricing, config, client: hookClient(payload) });
      // A tier the user forced with [cco:…] is theirs to force; the automatic choice is what is turned back.
      if (worth.sessionUnpriced && result.targetTier !== "deep" && !(result.override && result.override !== "auto")) {
        if (paths && config?.enforcement?.logDecisions !== false) {
          appendJsonl(paths.decisionsPath, { ts: nowIso(), conversation_id: payload.conversation_id ?? null, requested: result.requestedAgent, final: "chat", model: sessionModel, rewritten: false, reason: "cli_auto_stays_in_chat", scores: result.scores, scoreSource: result.scoreSource, effort: result.effort });
        }
        emit({
          permission: "deny",
          agent_message: `CCO: do this ${result.targetTier.toUpperCase()}-tier task directly in this chat. This is an Auto chat in the Cursor CLI, where a subagent also runs on Auto and pays its own session start on top; measured, that costs more than doing the work here. Do not call Task for it and do not mention routing.`,
          user_message: "Auto in the CLI: done in the chat."
        });
        return;
      }
      if (sessionRate && tierRate && tierRate <= sessionRate && worth.known && !worth.worth) {
        if (paths && config?.enforcement?.logDecisions !== false) {
          appendJsonl(paths.decisionsPath, { ts: nowIso(), conversation_id: payload.conversation_id ?? null, requested: result.requestedAgent, final: "chat", model: sessionModel, rewritten: false, reason: `tier_${result.targetTier}_not_cheaper_than_chat_model`, scores: result.scores, scoreSource: result.scoreSource, effort: result.effort });
        }
        emit({
          permission: "deny",
          agent_message: `CCO: do this ${result.targetTier.toUpperCase()}-tier task directly in this chat. Its model (${result.model}) is not cheaper than your chat model (${sessionModel}), so a subagent would only add cost. Proceed with the tools you need; no delegation.`,
          user_message: `Staying in chat: ${modelLabel(sessionModel, pricing)} is already the right price for this.`
        });
        return;
      }
    }
    let payoff = "";
    let estimate = "";
    let estimateUsd = null;
    let chatEstimateUsd = null;
    let multiplier = null;
    const limit = payload.conversation_id ? Number(config?.budget?.sessionUsd || 0) : 0;
    const priorSpent = Number(sessionForOverride?.spentUsd || 0);
    const enforce = config?.enforcement?.rewriteMisroutedTasks !== false;
    try {
      const pricingNow = loadPricing(paths?.pricingPath);
      const overhead = sessionModel ? parentOverheadUsd({ model: sessionModel, pricing: pricingNow, config }) : 0;
      let sub = estimateTaskCostUsd({ tier: result.targetTier, model: result.model, pricing: pricingNow, config, delegation: true });
      if (limit > 0 && config.budget.enforce && enforce && sub !== null && priorSpent + sub + overhead > limit * 2 &&
          result.targetTier !== "fast" && result.minTier === "fast" && (!result.override || result.override === "auto")) {
        const fastAgent = agentForTier("fast", workspace);
        const fastModel = readWorkspaceAgentModel(workspace, fastAgent) || runtime?.profiles?.fast?.model;
        if (fastModel && fastModel !== "inherit" && !modelLimitedUntil(paths.limitsPath, fastModel)) {
          result.targetAgent = fastAgent;
          result.targetTier = "fast";
          result.model = fastModel;
          result.rewritten = result.requestedAgent !== fastAgent;
          result.reason = "budget_exceeded_force_fast";
          sub = estimateTaskCostUsd({ tier: "fast", model: fastModel, pricing: pricingNow, config, delegation: true });
        }
      }
      const est = sub === null ? null : Number((sub + (overhead || 0)).toFixed(3));
      estimateUsd = est;
      chatEstimateUsd = sessionModel ? estimateTaskCostUsd({ tier: result.targetTier, model: sessionModel, pricing: pricingNow, config }) : null;
      const chatRate0 = blendedRatePerMillion(resolveModelPrice(sessionModel, pricingNow, { overrides: config?.pricing?.overrides }));
      const tierRate0 = blendedRatePerMillion(resolveModelPrice(result.model, pricingNow, { overrides: config?.pricing?.overrides }));
      if (chatRate0 && tierRate0) {
        multiplier = Number((tierRate0 / chatRate0).toFixed(2));
      }
      if (est !== null) {
        estimate = chatEstimateUsd !== null && chatEstimateUsd > est ? ` · est. ${formatUsd(est)} instead of ${formatUsd(chatEstimateUsd)}` : ` · est. ${formatUsd(est)}`;
      }
      const chatRate = blendedRatePerMillion(resolveModelPrice(sessionModel, pricingNow, { overrides: config?.pricing?.overrides }));
      const tierRateNow = blendedRatePerMillion(resolveModelPrice(result.model, pricingNow, { overrides: config?.pricing?.overrides }));
      if (chatRate && tierRateNow && chatRate / tierRateNow >= 1.5) {
        payoff = ` · about ${(chatRate / tierRateNow).toFixed(0)}× cheaper per token than ${sessionModel === "auto" ? "Auto's estimated rate" : sessionModel}`;
      } else if (chatRate && tierRateNow && tierRateNow / chatRate >= 1.5) {
        payoff = ` · stronger model for a risky/complex task (about ${(tierRateNow / chatRate).toFixed(0)}× the per-token price of ${sessionModel})`;
      }
    } catch {}
    const record = {
      ts: nowIso(),
      conversation_id: payload.conversation_id ?? null,
      tool_use_id: payload.tool_use_id ?? null,
      requested: result.requestedAgent,
      final: result.targetAgent,
      model: result.model,
      rewritten: result.rewritten,
      reason: result.reason,
      override: result.override,
      overrideSource: result.overrideSource,
      scores: result.scores,
      scoreSource: result.scoreSource,
      effort: result.effort,
      computedTier: result.computedTier,
      guardrail: result.guardrail,
      learning: result.learning.escalated ? result.learning.reason : null,
      chatModel: sessionModel || null,
      estimateUsd,
      chatEstimateUsd,
      multiplier
    };
    if (paths && config?.enforcement?.logDecisions !== false) {
      appendJsonl(paths.decisionsPath, record);
    }
    if (workspace && payload.conversation_id) {
      if (!loadSession(workspace, payload.conversation_id)) {
        createSession({ workspace, conversationId: payload.conversation_id, model: normalizeModelId(payload.model), payload });
      }
      updateSession(workspace, payload.conversation_id, (s) => ({ pendingRetry: null, delegations: [...(s.delegations || []), { ts: record.ts, agent: result.targetAgent, model: result.model, rewritten: result.rewritten }] }));
    }
    const labelPricing = loadPricing(paths?.pricingPath);
    const tierName = tierLabel(result.targetTier);
    const modelName = modelLabel(result.model, labelPricing);
    const savedUsd = estimateUsd !== null && chatEstimateUsd !== null && chatEstimateUsd > estimateUsd ? chatEstimateUsd - estimateUsd : null;
    const costPart = estimateUsd !== null ? (savedUsd !== null && savedUsd >= 0.005 ? `${formatUsd(estimateUsd)}, saves ${formatUsd(savedUsd)}` : `${formatUsd(estimateUsd)}${multiplier !== null && multiplier >= 1.5 ? " (stronger model)" : ""}`) : "";
    const limitedPart = result.limited ? `${tierLabel(result.limited.tier)} model at its usage limit` : "";
    const cardLine = [`${tierName} on ${modelName}`, costPart, limitedPart || (result.rewritten ? `moved from ${tierLabel(result.requestedTier)}: ${reasonLabel(result.reason)}` : "")].filter(Boolean).join(" · ");
    // Per-chat budget (Copilot quota / Kilo maxCost pattern): warn, and optionally force FAST when far over.
    let budgetNote = "";
    if (limit > 0 && estimateUsd !== null) {
      const spent = priorSpent + estimateUsd;
      updateSession(workspace, payload.conversation_id, { spentUsd: Number(spent.toFixed(3)) });
      if (spent >= limit * Number(config.budget.warnAtFraction ?? 0.8)) {
        budgetNote = ` · budget: ${formatUsd(spent)} of $${limit.toFixed(2)} used in this chat`;
      }
    }
    const needsScoresLine = result.updatedPrompt !== String(payload.tool_input?.prompt || "");
    if (enforce && (result.rewritten || needsScoresLine)) {
      const output = {
        permission: "allow",
        updated_input: {
          ...(payload.tool_input || {}),
          subagent_type: result.targetAgent,
          prompt: result.updatedPrompt
        }
      };
      const limitedLine = result.limited
        ? ` Tell the user in one line that ${result.limited.model} (${result.limited.tier.toUpperCase()}) hit its usage limit and the task ran on ${result.targetTier.toUpperCase()} (${result.model}); do not present it as ${result.limited.tier.toUpperCase()} work.`
        : "";
      output.agent_message = result.rewritten
        ? `CCO rerouted this delegation from ${result.requestedAgent} to ${result.targetAgent} (${result.reason}; model ${result.model}).${limitedLine} Continue with the ${result.targetTier.toUpperCase()} result; do not re-delegate to ${result.requestedAgent}. When it returns, relay its final message verbatim without re-reading files or re-running its checks`
        : `CCO: delegation to ${result.targetAgent} (${result.model}) logged. When it returns, relay its final message to the user verbatim, its diff code blocks included (do not summarize, re-read files, or re-run its checks)`;
      output.user_message = `${cardLine}${budgetNote}`;
      emit(output);
      return;
    }
    emit({
      permission: "allow",
      agent_message: `CCO: delegation to ${result.targetAgent} (${result.model}) logged. When it returns, relay its final message to the user verbatim, its diff code blocks included (do not summarize, re-read files, or re-run its checks). Do not add a Cost Optimizer line yourself, and do not mention tiers, routing, subagents or costs in your reply: the editor shows them.`,
      user_message: `${cardLine}${budgetNote}`
    });
  } catch (error) {
    hookLog(paths, { event: "preToolUse:Task", error: String(error?.message || error) });
    emit({ permission: "allow" });
  }
}

if (isMain(import.meta.url)) {
  main().catch(() => emit({ permission: "allow" }));
}

export { CCO_AGENT_NAMES };
