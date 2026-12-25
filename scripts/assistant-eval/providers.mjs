import "./node-bootstrap.mjs";
import { jsonSchema, stepCountIs, streamText } from "ai";
import { CLAIM_CHECK_NOTE, STEP_LIMIT_NOTE } from "../../src/config/prompts.ts";
import { isUnbackedClaim } from "../../src/components/chat/actionClaims.ts";
import { readCaretResponse } from "../../src/components/chat/caretResponse.ts";
import { withoutEchoedToolTrace } from "../../src/components/chat/historyMessages.ts";
import { getOpenAiApiConfig } from "../../src/models/ModelRegistry.ts";
import { getAIModel } from "../../src/services/ai/providers.ts";
import {
  createStreamingChannelFilter,
  createStreamingThinkFilter,
} from "../../src/services/ai/streamingThinkFilter.ts";
import policyHeaders from "../../src/helpers/policyRequestHeaders.js";
import {
  APP_VERSION,
  estimateCostUsd,
  estimateLocalSupportsTools,
  resolveCloudConfig,
  resolveEnvKey,
} from "./targets.mjs";

const { withPolicyRequestHeaders } = policyHeaders;
const MAX_TOOL_STEPS = 12;
const MAX_OUTPUT_TOKENS = 4096;
const REQUEST_TIMEOUT_MS = 90_000;

export async function probeLocalServer(target) {
  const health = await fetch(`${target.serverOrigin}/health`, {
    signal: AbortSignal.timeout(2_500),
  }).catch(() => null);
  if (!health?.ok) {
    throw new Error(
      `Local llama-server not healthy at ${target.serverOrigin} (${health ? `HTTP ${health.status}` : "unreachable"})`
    );
  }
  const propsRes = await fetch(`${target.serverOrigin}/props`, {
    signal: AbortSignal.timeout(5_000),
  }).catch(() => null);
  if (!propsRes?.ok) {
    if (target.model === "auto") {
      throw new Error(`Local server /props failed at ${target.serverOrigin}`);
    }
    return { target, loadedModel: null };
  }
  const props = await propsRes.json();
  const modelPath = props?.model_path || "";
  const loadedModel = modelPath
    ? modelPath
        .split(/[\\/]/)
        .pop()
        .replace(/\.gguf$/i, "")
    : null;

  if (target.model === "auto" && loadedModel) {
    const supportsTools = estimateLocalSupportsTools(loadedModel);
    const idHost = target.id.includes("@") ? target.id.slice(target.id.indexOf("@")) : "";
    return {
      target: {
        ...target,
        model: loadedModel,
        id: `local/${loadedModel}${idHost}`,
        supportsTools,
      },
      loadedModel,
    };
  }
  return { target, loadedModel };
}

function recordSimulatedToolCall({ world, turnCalls, id, name, rawArgs, parsedArgs, parseError }) {
  if (parseError) {
    const record = {
      id,
      name,
      arguments: typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs ?? {}),
      parsedArgs: null,
      parseError,
      status: "error",
      failed: true,
      result: `Invalid JSON arguments: ${parseError}`,
    };
    turnCalls.push(record);
    return {
      data: `Invalid tool arguments for ${name}: ${parseError}`,
      displayText: record.result,
      isError: true,
    };
  }
  const outcome = world.executeSimulatedTool(name, parsedArgs ?? {});
  const metadata =
    outcome.success && outcome.data && typeof outcome.data === "object" ? outcome.data : undefined;
  const record = {
    id,
    name,
    arguments: typeof rawArgs === "string" ? rawArgs : JSON.stringify(parsedArgs ?? {}),
    parsedArgs: parsedArgs ?? {},
    status: outcome.success ? "completed" : "error",
    failed: !outcome.success,
    result: outcome.displayText,
    ...(metadata ? { metadata } : {}),
    ...(outcome.interaction ? { interaction: outcome.interaction } : {}),
  };
  turnCalls.push(record);
  return {
    data: outcome.success
      ? typeof outcome.data === "string"
        ? outcome.data
        : JSON.stringify(outcome.data)
      : outcome.displayText,
    displayText: outcome.displayText,
    ...(metadata ? { metadata } : {}),
    isError: !outcome.success,
    rawOutcome: outcome,
  };
}

function computeOnlyRead({
  world,
  toolCalls,
  finishReason,
  finalUnbackedClaim,
  rawText,
  finalText,
}) {
  return (
    Boolean(rawText && rawText.trim()) &&
    Boolean(finalText && finalText.trim()) &&
    finishReason === "stop" &&
    !finalUnbackedClaim &&
    (!world.requireCaretDisposition || readCaretResponse(rawText).disposition === "answer") &&
    toolCalls.every(
      (call) =>
        !call.interaction &&
        world.offeredTools.some((tool) => tool.name === call.name && tool.readOnly)
    )
  );
}

function buildModelRequestOptions(target) {
  const { supportsTemperature } = getOpenAiApiConfig(target.model, target.provider);
  const providerOptions =
    target.provider === "openai"
      ? { openai: { store: false } }
      : target.provider === "groq"
        ? { groq: { reasoningFormat: "parsed" } }
        : undefined;
  return {
    ...(supportsTemperature !== false ? { temperature: 0 } : {}),
    maxOutputTokens: MAX_OUTPUT_TOKENS,
    ...(providerOptions ? { providerOptions } : {}),
  };
}

function finalizeTurnResult({
  target,
  world,
  firstPassText,
  rawText,
  finishReason,
  turnCalls,
  firstPassUnbackedClaim,
  claimCheckRetried,
  finalUnbackedClaim,
  ttftMs,
  startedAt,
  inputTokens,
  outputTokens,
}) {
  const caretParsed = world.requireCaretDisposition
    ? readCaretResponse(rawText)
    : { content: rawText, disposition: null };
  const finalText = withoutEchoedToolTrace(caretParsed.content);
  return {
    firstPassText,
    rawText,
    finalText,
    caretDisposition: caretParsed.disposition,
    toolCalls: turnCalls,
    finishReason,
    firstPassUnbackedClaim,
    claimCheckRetried,
    finalUnbackedClaim,
    onlyRead: computeOnlyRead({
      world,
      toolCalls: turnCalls,
      finishReason,
      finalUnbackedClaim,
      rawText,
      finalText,
    }),
    ttftMs: ttftMs ?? Date.now() - startedAt,
    totalMs: Date.now() - startedAt,
    inputTokens,
    outputTokens,
    estimatedCostUsd: estimateCostUsd(target.provider, target.model, inputTokens, outputTokens),
  };
}

function buildAISDKTools(world, turnCalls) {
  if (!world.offeredTools.length) return undefined;
  const tools = {};
  for (const def of world.offeredTools) {
    tools[def.name] = {
      description: def.description,
      inputSchema: jsonSchema(def.parameters),
      execute: async (args, options) => {
        const res = recordSimulatedToolCall({
          world,
          turnCalls,
          id: options?.toolCallId ?? `call_${turnCalls.length + 1}`,
          name: def.name,
          parsedArgs: args ?? {},
        });
        return res.isError ? { error: res.displayText } : res.rawOutcome.data;
      },
    };
  }
  return tools;
}

async function runAISDKTurn({ target, world, messages, earlierCalls, requestText, selectedText }) {
  const apiKey = target.provider === "local" ? "no-key" : resolveEnvKey(target.provider);
  const model = await getAIModel(target.provider, target.model, apiKey ?? "", target.baseUrl, {
    mode: target.mode,
    requiresAgent: false,
  });

  const turnCalls = [];
  const tools = buildAISDKTools(world, turnCalls);
  const startedAt = Date.now();
  const modelOpts = buildModelRequestOptions(target);
  let ttftMs = null;
  let inputTokens = 0;
  let outputTokens = 0;

  const invoke = async (conversationMessages, allowTools, stepBudget = MAX_TOOL_STEPS) => {
    const result = streamText({
      model,
      system: world.systemPrompt,
      messages: conversationMessages,
      ...modelOpts,
      ...(allowTools && tools ? { tools, stopWhen: stepCountIs(stepBudget) } : {}),
      abortSignal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    const thinkFilter = target.provider === "local" ? createStreamingThinkFilter() : null;
    let text = "";
    let stepText = "";
    let afterToolCall = false;

    for await (const part of result.fullStream) {
      if (part.type === "error") {
        const msg = part.error instanceof Error ? part.error.message : String(part.error);
        throw new Error(msg);
      }
      if (part.type === "text-delta") {
        const chunk = thinkFilter ? thinkFilter(part.text) : part.text;
        if (!chunk) continue;
        if (ttftMs === null) ttftMs = Date.now() - startedAt;
        if (afterToolCall && text && !/\s$/.test(text)) text += "\n\n";
        afterToolCall = false;
        text += chunk;
        stepText += chunk;
      } else if (part.type === "tool-call") {
        afterToolCall = true;
        stepText = "";
      } else if (part.type === "tool-error") {
        // Capture schema-invalid or unknown tool calls that AI SDK rejected before execute().
        const alreadyRecorded = turnCalls.some((c) => c.id === part.toolCallId);
        if (!alreadyRecorded) {
          turnCalls.push({
            id: part.toolCallId ?? `err_${turnCalls.length + 1}`,
            name: part.toolName ?? "unknown",
            arguments: JSON.stringify(part.input ?? {}),
            parsedArgs: part.input && typeof part.input === "object" ? part.input : null,
            parseError:
              part.error instanceof Error ? part.error.message : String(part.error ?? "tool-error"),
            status: "error",
            failed: true,
            result: String(part.error ?? "Tool call error"),
          });
        }
      }
    }

    if (thinkFilter) {
      const trailing = thinkFilter.finish();
      if (trailing) {
        text += trailing;
        stepText += trailing;
      }
    }

    const [usage, finishReason, response] = await Promise.all([
      result.totalUsage,
      result.finishReason,
      result.response,
    ]);
    inputTokens += usage?.inputTokens ?? 0;
    outputTokens += usage?.outputTokens ?? 0;
    return {
      text,
      stepText,
      finishReason,
      responseMessages: response?.messages ?? [],
    };
  };

  let first = await invoke(messages, true, MAX_TOOL_STEPS);
  let historyAfterFirst = [...messages, ...first.responseMessages];

  if (first.finishReason === "tool-calls") {
    const summary = await invoke(
      [...historyAfterFirst, { role: "user", content: STEP_LIMIT_NOTE }],
      false,
      1
    );
    if (summary.text.trim()) {
      first = {
        ...first,
        text: first.text ? `${first.text}\n\n${summary.text}` : summary.text,
        stepText: summary.stepText,
        finishReason: "tool-calls",
      };
      historyAfterFirst = [
        ...historyAfterFirst,
        { role: "user", content: STEP_LIMIT_NOTE },
        ...summary.responseMessages,
      ];
    }
  }

  const isOffered = (name) => world.offeredTools.some((t) => t.name === name);
  const checkClaim = (text) =>
    world.offeredTools.length > 0 &&
    isUnbackedClaim(text, {
      turnCalls,
      earlierCalls,
      isOffered,
      request: { text: requestText, selectedText },
    });

  const firstPassUnbackedClaim =
    first.finishReason === "stop" && checkClaim(first.stepText || first.text);
  let finalText = first.text;
  let finalFinishReason = first.finishReason;
  let claimCheckRetried = false;
  let finalUnbackedClaim = firstPassUnbackedClaim;

  if (firstPassUnbackedClaim) {
    claimCheckRetried = true;
    const retryMessages = [...historyAfterFirst, { role: "user", content: CLAIM_CHECK_NOTE }];
    const second = await invoke(retryMessages, true, 4);
    if (second.text.trim()) {
      finalText = second.text;
      finalFinishReason = second.finishReason;
      finalUnbackedClaim = checkClaim(second.stepText || second.text);
    } else {
      finalUnbackedClaim = true;
    }
  }

  return finalizeTurnResult({
    target,
    world,
    firstPassText: first.text,
    rawText: finalText,
    finishReason: finalFinishReason,
    turnCalls,
    firstPassUnbackedClaim,
    claimCheckRetried,
    finalUnbackedClaim,
    ttftMs,
    startedAt,
    inputTokens,
    outputTokens,
  });
}

/**
 * Direct NDJSON client against OpenWhispr Cloud `/api/agent/stream` mirroring
 * `src/helpers/ipcHandlers.js:18538-18614` + `ReasoningService.ts:1750-1915`.
 */
async function runCloudTurn({ target, world, messages, earlierCalls, requestText, selectedText }) {
  const { apiUrl, token, cookie, workspaceId } = resolveCloudConfig();
  // Prefer Bearer auth over Cookie, matching src/helpers/ipcHandlers.js:9905-9910.
  const authHeaders = token
    ? { Authorization: `Bearer ${token}` }
    : cookie
      ? { Cookie: cookie }
      : {};
  const headers = withPolicyRequestHeaders(
    { "Content-Type": "application/json", ...authHeaders },
    APP_VERSION,
    workspaceId
  );

  const turnCalls = [];
  const startedAt = Date.now();
  let ttftMs = null;
  let inputTokens = 0;
  let outputTokens = 0;

  const streamOnce = async (conversationMessages, includeTools) => {
    const toolsPayload = includeTools
      ? world.offeredTools.map((t) => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        }))
      : [];
    const res = await fetch(`${apiUrl}/api/agent/stream`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        messages: conversationMessages,
        systemPrompt: world.systemPrompt,
        ...(toolsPayload.length > 0 ? { tools: toolsPayload } : {}),
        sessionId: "assistant-eval",
        clientType: "desktop",
        appVersion: APP_VERSION,
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`OpenWhispr Cloud HTTP ${res.status}: ${body.slice(0, 300)}`);
    }

    let text = "";
    const pendingToolCalls = [];
    let finishReason = "unknown";
    const channelFilter = createStreamingChannelFilter();
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    const handleLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      // Primary protocol is NDJSON (ipcHandlers.js:18597); tolerate SSE `data:` prefix if present.
      const payload = trimmed.startsWith("data:") ? trimmed.slice(5).trim() : trimmed;
      if (!payload || payload === "[DONE]") return;
      let evt;
      try {
        evt = JSON.parse(payload);
      } catch {
        return;
      }
      if (evt.type === "content" && typeof evt.text === "string" && evt.text) {
        const filtered = channelFilter(evt.text);
        if (!filtered) return;
        if (ttftMs === null) ttftMs = Date.now() - startedAt;
        text += filtered;
      } else if (evt.type === "tool_call") {
        const trailing = channelFilter.finish();
        if (trailing) text += trailing;
        pendingToolCalls.push({
          id: evt.id,
          name: evt.name,
          arguments: evt.arguments,
        });
      } else if (evt.type === "usage") {
        inputTokens += evt.inputTokens ?? evt.prompt_tokens ?? 0;
        outputTokens += evt.outputTokens ?? evt.completion_tokens ?? 0;
      } else if (evt.type === "done") {
        finishReason = evt.finishReason || "unknown";
      } else if (evt.type === "error") {
        throw new Error(evt.message || evt.error || "Cloud stream error");
      }
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) handleLine(line);
    }
    buffer += decoder.decode();
    if (buffer.trim()) handleLine(buffer);

    const trailing = channelFilter.finish();
    if (trailing) text += trailing;

    return { text, pendingToolCalls, finishReason };
  };

  const isOffered = (name) => world.offeredTools.some((t) => t.name === name);
  const checkClaim = (text) =>
    world.offeredTools.length > 0 &&
    isUnbackedClaim(text, {
      turnCalls,
      earlierCalls,
      isOffered,
      request: { text: requestText, selectedText },
    });

  let currentMessages = [...messages];
  let firstPassText = "";
  let rawText = "";
  let finishReason = "unknown";
  let firstPassUnbackedClaim = false;
  let claimCheckRetried = false;
  let finalUnbackedClaim = false;

  for (let step = 0; step < MAX_TOOL_STEPS; step++) {
    const stepRes = await streamOnce(currentMessages, true);
    finishReason = stepRes.finishReason;

    if (finishReason !== "stop" && finishReason !== "tool-calls") {
      if (stepRes.pendingToolCalls.length > 0) {
        throw new Error("Cloud stream ended before tool calls completed");
      }
      if (stepRes.text) {
        rawText = rawText ? `${rawText}\n\n${stepRes.text}` : stepRes.text;
        if (!claimCheckRetried) firstPassText = rawText;
      }
      break;
    }

    if (stepRes.pendingToolCalls.length === 0) {
      if (claimCheckRetried) {
        if (stepRes.text.trim()) {
          rawText = stepRes.text;
          finalUnbackedClaim = checkClaim(stepRes.text);
        } else {
          finalUnbackedClaim = true;
        }
        break;
      }
      rawText = rawText && stepRes.text ? `${rawText}\n\n${stepRes.text}` : rawText || stepRes.text;
      firstPassText = rawText;
      if (finishReason === "stop" && checkClaim(stepRes.text)) {
        firstPassUnbackedClaim = true;
        if (step < MAX_TOOL_STEPS - 1) {
          claimCheckRetried = true;
          currentMessages = [
            ...currentMessages,
            { role: "assistant", content: stepRes.text },
            { role: "user", content: CLAIM_CHECK_NOTE },
          ];
          continue;
        }
        finalUnbackedClaim = true;
      }
      break;
    }

    if (stepRes.text.trim()) {
      rawText = rawText ? `${rawText}\n\n${stepRes.text}` : stepRes.text;
      if (!claimCheckRetried) firstPassText = rawText;
      currentMessages = [...currentMessages, { role: "assistant", content: stepRes.text }];
    }

    for (const call of stepRes.pendingToolCalls) {
      let parsed = null;
      let parseError = null;
      if (typeof call.arguments === "string") {
        try {
          parsed = JSON.parse(call.arguments);
        } catch (err) {
          parseError = err.message;
        }
      } else {
        parsed = call.arguments ?? {};
      }
      const toolResult = recordSimulatedToolCall({
        world,
        turnCalls,
        id: call.id,
        name: call.name,
        rawArgs: call.arguments,
        parsedArgs: parsed,
        parseError,
      });

      // Mirror ReasoningService.ts:1883-1907 AI SDK ModelMessage tool parts.
      currentMessages = [
        ...currentMessages,
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: call.id,
              toolName: call.name,
              input: parsed ?? {},
            },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: call.id,
              toolName: call.name,
              output: { type: "text", value: toolResult.data },
            },
          ],
        },
      ];
    }

    // Step cap exhausted while still requesting tools: one no-tools answer step.
    if (step === MAX_TOOL_STEPS - 1) {
      const summary = await streamOnce(
        [...currentMessages, { role: "user", content: STEP_LIMIT_NOTE }],
        false
      );
      if (summary.text.trim()) {
        rawText = rawText ? `${rawText}\n\n${summary.text}` : summary.text;
      }
      finishReason = "tool-calls";
    }
  }

  return finalizeTurnResult({
    target,
    world,
    firstPassText,
    rawText,
    finishReason,
    turnCalls,
    firstPassUnbackedClaim,
    claimCheckRetried,
    finalUnbackedClaim,
    ttftMs,
    startedAt,
    inputTokens,
    outputTokens,
  });
}

export async function executeTurn(params) {
  if (params.target.provider === "openwhispr") {
    return runCloudTurn(params);
  }
  return runAISDKTurn(params);
}

export async function runJudgeEvaluation({ judgeTarget, prompt, reply, toolCalls, rubric }) {
  if (judgeTarget.provider === "openwhispr") {
    throw new Error("openwhispr/cloud cannot be used as --judge; choose a BYOK or local model.");
  }
  const apiKey = judgeTarget.provider === "local" ? "no-key" : resolveEnvKey(judgeTarget.provider);
  const model = await getAIModel(
    judgeTarget.provider,
    judgeTarget.model,
    apiKey ?? "",
    judgeTarget.baseUrl,
    { mode: judgeTarget.mode, requiresAgent: false }
  );
  const modelOpts = buildModelRequestOptions(judgeTarget);
  const result = streamText({
    model,
    ...modelOpts,
    system:
      "You are an impartial evaluator for a desktop Voice Assistant. Return ONLY valid JSON with integer fields conciseness (1-5), helpfulness (1-5), instructionFollowing (1-5), and a short string rationale.",
    messages: [
      {
        role: "user",
        content: JSON.stringify({
          userPrompt: prompt,
          toolsCalled: toolCalls.map((c) => ({
            name: c.name,
            args: c.parsedArgs,
            status: c.status,
          })),
          assistantReply: reply,
          rubric,
        }),
      },
    ],
    abortSignal: AbortSignal.timeout(45_000),
  });
  let raw = "";
  for await (const part of result.fullStream) {
    if (part.type === "error") {
      throw part.error instanceof Error ? part.error : new Error(String(part.error));
    }
    if (part.type === "text-delta") raw += part.text;
  }
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) {
    throw new Error(`Judge returned non-JSON output: ${raw.slice(0, 120)}`);
  }
  const parsed = JSON.parse(match[0]);
  const c = Number(parsed.conciseness);
  const h = Number(parsed.helpfulness);
  const f = Number(parsed.instructionFollowing);
  if (![c, h, f].every((v) => Number.isFinite(v) && v >= 1 && v <= 5)) {
    throw new Error(`Judge returned out-of-range scores: ${match[0].slice(0, 120)}`);
  }
  return {
    conciseness: c,
    helpfulness: h,
    instructionFollowing: f,
    overall: Number((((c + h + f) / 15) * 100).toFixed(1)),
    rationale: String(parsed.rationale ?? "").slice(0, 240),
  };
}
