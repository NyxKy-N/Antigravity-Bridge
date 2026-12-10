import type { ParsedAgyEvent, TokenUsage } from "../types.js";

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const out = value.filter((item): item is string => typeof item === "string");
  return out;
}

function parseUsage(value: unknown): TokenUsage | undefined {
  const rec = asRecord(value);
  if (!rec) {
    return undefined;
  }
  return {
    input_tokens: asNumber(rec.input_tokens),
    output_tokens: asNumber(rec.output_tokens),
    thinking_tokens: asNumber(rec.thinking_tokens),
    cache_read_tokens: asNumber(rec.cache_read_tokens),
    total_tokens: asNumber(rec.total_tokens)
  };
}

/**
 * Parses a single NDJSON output line from `agy --output-format stream-json`.
 * Never throws on malformed or plain-text lines.
 */
export function parseStreamLine(line: string): ParsedAgyEvent {
  const trimmed = line.trim();
  if (!trimmed) {
    return { type: "raw", line: "" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { type: "raw", line: trimmed };
  }

  const root = asRecord(parsed);
  if (!root) {
    return { type: "raw", line: trimmed };
  }

  const eventName = asString(root.event);

  if (eventName === "init") {
    const initObj = asRecord(root.init) ?? {};
    return {
      type: "init",
      conversationId: asString(root.conversation_id) ?? "",
      model: asString(initObj.model),
      cwd: asString(initObj.cwd),
      tools: asStringArray(initObj.tools),
      permissionMode: asString(initObj.permission_mode),
      raw: root
    };
  }

  if (eventName === "step_update") {
    const stepObj = asRecord(root.step_update) ?? {};
    return {
      type: "step_update",
      conversationId: asString(stepObj.conversation_id) ?? asString(root.conversation_id),
      stepIndex: asNumber(stepObj.step_index),
      state: asString(stepObj.state),
      stepType: asString(stepObj.step_type),
      textDelta: asString(stepObj.text_delta),
      durationSeconds: asNumber(stepObj.duration_seconds),
      usage: parseUsage(stepObj.usage),
      raw: root
    };
  }

  if (eventName === "result") {
    const resObj = asRecord(root.result) ?? {};
    return {
      type: "result",
      conversationId: asString(resObj.conversation_id) ?? asString(root.conversation_id),
      status: asString(resObj.status) ?? "UNKNOWN",
      response: asString(resObj.response) ?? "",
      error: asString(resObj.error),
      durationSeconds: asNumber(resObj.duration_seconds),
      numTurns: asNumber(resObj.num_turns),
      usage: parseUsage(resObj.usage),
      finishedReason: asString(resObj.finished_reason),
      raw: root
    };
  }

  return { type: "raw", line: trimmed };
}
