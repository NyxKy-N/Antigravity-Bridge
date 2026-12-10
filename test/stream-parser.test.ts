import { describe, expect, it } from "vitest";
import { parseStreamLine } from "../src/agy/stream-parser.js";
import {
  parseAgyConversationsOutput,
  parseAgyModelsOutput
} from "../src/agy/agy-runner.js";

describe("parseStreamLine", () => {
  it("parses agy init event", () => {
    const line = JSON.stringify({
      event: "init",
      conversation_id: "373d7215-f93a-4f31-bc8e-293d6e6b1fb7",
      init: {
        model: "gemini-4-hydrogen-low",
        cwd: "D:\\mcp-gemini",
        tools: ["run_command", "write_to_file"],
        permission_mode: "request-review"
      }
    });

    const parsed = parseStreamLine(line);
    expect(parsed.type).toBe("init");
    if (parsed.type === "init") {
      expect(parsed.conversationId).toBe("373d7215-f93a-4f31-bc8e-293d6e6b1fb7");
      expect(parsed.model).toBe("gemini-4-hydrogen-low");
      expect(parsed.cwd).toBe("D:\\mcp-gemini");
      expect(parsed.tools).toEqual(["run_command", "write_to_file"]);
    }
  });

  it("parses step_update event with text_delta and usage", () => {
    const line = JSON.stringify({
      event: "step_update",
      step_update: {
        conversation_id: "373d7215-f93a-4f31-bc8e-293d6e6b1fb7",
        step_index: 1,
        state: "DONE",
        step_type: "agent_response",
        text_delta: "PONG\n",
        duration_seconds: 2.26,
        usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 }
      }
    });

    const parsed = parseStreamLine(line);
    expect(parsed.type).toBe("step_update");
    if (parsed.type === "step_update") {
      expect(parsed.stepIndex).toBe(1);
      expect(parsed.state).toBe("DONE");
      expect(parsed.textDelta).toBe("PONG\n");
      expect(parsed.usage?.total_tokens).toBe(110);
    }
  });

  it("parses success and error result events", () => {
    const okLine = JSON.stringify({
      event: "result",
      result: {
        conversation_id: "abc-123",
        status: "SUCCESS",
        response: "Done!",
        duration_seconds: 1.5,
        num_turns: 1,
        finished_reason: "stop"
      }
    });
    const ok = parseStreamLine(okLine);
    expect(ok.type).toBe("result");
    if (ok.type === "result") {
      expect(ok.status).toBe("SUCCESS");
      expect(ok.response).toBe("Done!");
      expect(ok.error).toBeUndefined();
    }

    const errLine = JSON.stringify({
      event: "result",
      result: {
        conversation_id: "",
        status: "ERROR",
        response: "",
        error: "invalid model selection"
      }
    });
    const err = parseStreamLine(errLine);
    expect(err.type).toBe("result");
    if (err.type === "result") {
      expect(err.status).toBe("ERROR");
      expect(err.error).toBe("invalid model selection");
    }
  });

  it("falls back to raw event for non-JSON lines without throwing", () => {
    const parsed = parseStreamLine("Fetching available models...");
    expect(parsed).toEqual({
      type: "raw",
      line: "Fetching available models..."
    });
  });
});

describe("CLI output parsers", () => {
  it("parses agy models output", () => {
    const out = [
      "Fetching available models...",
      "gemini-4-neon-high\tGemini 4 Neon (High)",
      "gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)"
    ].join("\n");

    expect(parseAgyModelsOutput(out)).toEqual([
      { id: "gemini-4-neon-high", displayName: "Gemini 4 Neon (High)" },
      { id: "gemini-4-hydrogen-low", displayName: "Gemini 4 Hydrogen (Low)" }
    ]);
  });

  it("parses agy conversations list output", () => {
    const out = [
      "Saved conversations: 1 (total 544.0 KB)",
      "",
      "ID                                    SIZE      MODIFIED          STATUS  TITLE",
      "373d7215-f93a-4f31-bc8e-293d6e6b1fb7  544.0 KB  2026-12-02 18:07  idle    /plan Reply with only the single word PONG"
    ].join("\n");

    expect(parseAgyConversationsOutput(out)).toEqual([
      {
        id: "373d7215-f93a-4f31-bc8e-293d6e6b1fb7",
        size: "544.0 KB",
        modified: "2026-12-02 18:07",
        status: "idle",
        title: "/plan Reply with only the single word PONG"
      }
    ]);
  });
});
