// Copyright 2025 Google LLC
// SPDX-License-Identifier: Apache-2.0
// Ported from: google-gemini/gemini-cli@2fe7c2d3f065dc40ad573d50b2091116f8a4aa18 packages/core/src/services/loopDetectionService.test.ts
//
// Modified by the Mermaide contributors: the same cases against Mermaide's LoopDetector.
// Stream events become `addToolCall` and `addContent` calls, the telemetry logger mocks become
// the `onDetected` and `onModelCheck` callbacks, and the BaseLlmClient mock becomes a runner
// function that replies with JSON text. Cases about Gemini-only event types are left out; the
// case about a history that starts with a function call checks Mermaide's transcript trimming.
import type { HistoryMessage } from "@mermaide/protocol";
import { beforeEach, describe, expect, it } from "vitest";
import { LoopDetector, parseLoopVerdict, type LoopCheckPass, type LoopCheckReply, type LoopDetectionConfig, type LoopFound, type ModelCheckEvent } from "../src/index.ts";

const TOOL_CALL_LOOP_THRESHOLD = 5;
const CONTENT_LOOP_THRESHOLD = 10;
const CONTENT_CHUNK_SIZE = 50;

describe("LoopDetector", () => {
  let detected: LoopFound[];
  let service: LoopDetector;
  const make = (config: Partial<LoopDetectionConfig> = {}) => new LoopDetector({ config, onDetected: (result) => detected.push(result) });

  beforeEach(() => {
    detected = [];
    service = make();
  });

  const toolCall = (name: string, args: Record<string, unknown>) => ({ name, args });

  const createRepetitiveContent = (id: number, length: number): string => {
    const baseString = `This is a unique sentence, id=${id}. `;
    let content = "";
    while (content.length < length) content += baseString;
    return content.slice(0, length);
  };

  describe("Tool Call Loop Detection", () => {
    it("should not detect a loop for fewer than TOOL_CALL_LOOP_THRESHOLD identical calls", () => {
      const event = toolCall("testTool", { param: "value" });
      for (let i = 0; i < TOOL_CALL_LOOP_THRESHOLD - 1; i++) expect(service.addToolCall(event).count).toBe(0);
      expect(detected).toHaveLength(0);
    });

    it("should detect a loop on the TOOL_CALL_LOOP_THRESHOLD-th identical call", () => {
      const event = toolCall("testTool", { param: "value" });
      for (let i = 0; i < TOOL_CALL_LOOP_THRESHOLD - 1; i++) service.addToolCall(event);
      expect(service.addToolCall(event)).toMatchObject({ count: 1, type: "tool_cycle", tool: "testTool" });
      expect(detected).toHaveLength(1);
    });

    it("should detect a loop on subsequent identical calls", () => {
      const event = toolCall("testTool", { param: "value" });
      for (let i = 0; i < TOOL_CALL_LOOP_THRESHOLD; i++) service.addToolCall(event);
      expect(service.addToolCall(event).count).toBe(1);
      expect(detected).toHaveLength(1);
    });

    it("treats arguments with their keys in another order as the same call", () => {
      for (let i = 0; i < TOOL_CALL_LOOP_THRESHOLD - 1; i++) service.addToolCall(toolCall("read", { path: "a.ts", start: 0 }));
      expect(service.addToolCall(toolCall("read", { start: 0, path: "a.ts" })).count).toBe(1);
    });

    it("should not detect a loop for different tool calls", () => {
      const event1 = toolCall("testTool", { param: "value1" });
      const event2 = toolCall("testTool", { param: "value2" });
      const event3 = toolCall("anotherTool", { param: "value1" });
      for (let i = 0; i < TOOL_CALL_LOOP_THRESHOLD - 2; i++) {
        expect(service.addToolCall(event1).count).toBe(0);
        expect(service.addToolCall(event2).count).toBe(0);
        expect(service.addToolCall(event3).count).toBe(0);
      }
    });

    it("should not detect a loop when disabled", () => {
      service.disable();
      const event = toolCall("testTool", { param: "value" });
      for (let i = 0; i < TOOL_CALL_LOOP_THRESHOLD; i++) expect(service.addToolCall(event).count).toBe(0);
      expect(detected).toHaveLength(0);
    });

    it("should stop reporting a loop if disabled after detection", () => {
      const event = toolCall("testTool", { param: "value" });
      for (let i = 0; i < TOOL_CALL_LOOP_THRESHOLD; i++) service.addToolCall(event);
      expect(service.addToolCall(event).count).toBe(1);
      service.disable();
      expect(service.addToolCall(event).count).toBe(0);
    });

    it("should skip loop detection if the tier is off in config", () => {
      service = make({ toolCallRepeats: 0 });
      const event = toolCall("testTool", { param: "value" });
      for (let i = 0; i < TOOL_CALL_LOOP_THRESHOLD + 2; i++) expect(service.addToolCall(event).count).toBe(0);
      expect(detected).toHaveLength(0);
    });

    it("uses a configured threshold", () => {
      service = make({ toolCallRepeats: 3 });
      const event = toolCall("testTool", { param: "value" });
      expect([service.addToolCall(event).count, service.addToolCall(event).count, service.addToolCall(event).count]).toEqual([0, 0, 1]);
    });

    it("should detect an alternating tool call loop (cycle of length 2)", () => {
      const eventA = toolCall("read_file", { file_path: "loop_a.txt" });
      const eventB = toolCall("read_file", { file_path: "loop_b.txt" });
      let loopCount = 0;
      for (let i = 0; i < 15; i++) {
        const result = service.addToolCall(i % 2 === 0 ? eventA : eventB);
        if (result.count > 0) loopCount = result.count;
      }
      expect(loopCount).toBeGreaterThan(0);
    });

    it("should detect a cyclic tool call loop of length 3", () => {
      const sequence = ["loop_a.txt", "loop_b.txt", "loop_c.txt"].map((file_path) => toolCall("read_file", { file_path }));
      let loopCount = 0;
      for (let i = 0; i < 20; i++) {
        const result = service.addToolCall(sequence[i % 3] ?? toolCall("x", {}));
        if (result.count > 0) loopCount = result.count;
      }
      expect(loopCount).toBeGreaterThan(0);
    });

    it("should detect a cyclic tool call loop of length 5", () => {
      const sequence = [1, 2, 3, 4, 5].map((id) => toolCall("t", { id }));
      let loopCount = 0;
      for (let i = 0; i < 30; i++) {
        const result = service.addToolCall(sequence[i % 5] ?? toolCall("x", {}));
        if (result.count > 0) loopCount = result.count;
      }
      expect(loopCount).toBeGreaterThan(0);
    });

    it("should not detect loops for non-looping alternating sequences that vary", () => {
      const eventA = toolCall("read_file", { file_path: "loop_a.txt" });
      const eventB = toolCall("read_file", { file_path: "loop_b.txt" });
      const eventC = toolCall("read_file", { file_path: "loop_c.txt" });
      for (let i = 0; i < 4; i++) expect(service.addToolCall(i % 2 === 0 ? eventA : eventB).count).toBe(0);
      expect(service.addToolCall(eventC).count).toBe(0);
      for (let i = 0; i < 4; i++) expect(service.addToolCall(i % 2 === 0 ? eventA : eventB).count).toBe(0);
    });

    it("streamed text doesn't reset the tool call history", () => {
      const event = toolCall("testTool", { param: "value" });
      for (let i = 0; i < TOOL_CALL_LOOP_THRESHOLD - 1; i++) expect(service.addToolCall(event).count).toBe(0);
      expect(service.addContent("Checking again.").count).toBe(0);
      expect(service.addToolCall(event).count).toBe(1);
      expect(detected).toHaveLength(1);
    });
  });

  describe("Content Loop Detection", () => {
    const generateRandomString = (length: number) => {
      const characters = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
      let result = "";
      for (let i = 0; i < length; i++) result += characters.charAt(Math.floor(Math.random() * characters.length));
      return result;
    };

    it("should not detect a loop for random content", () => {
      for (let i = 0; i < 1000; i++) expect(service.addContent(generateRandomString(10)).count).toBe(0);
      expect(detected).toHaveLength(0);
    });

    it("should detect a loop when a chunk of content repeats consecutively", () => {
      const repeatedContent = createRepetitiveContent(1, CONTENT_CHUNK_SIZE);
      let count = 0;
      for (let i = 0; i < CONTENT_LOOP_THRESHOLD; i++) count = service.addContent(repeatedContent).count;
      expect(count).toBe(1);
      expect(detected).toMatchObject([{ type: "repeated_text" }]);
    });

    it("should not detect a loop for a list with a long shared prefix", () => {
      const longPrefix = "projects/my-google-cloud-project-12345/locations/us-central1/services/";
      let listContent = "";
      for (let i = 0; i < 15; i++) listContent += `- ${longPrefix}${i}\n`;
      expect(service.addContent(listContent).count).toBe(0);
      expect(detected).toHaveLength(0);
    });

    it("should not detect a loop if repetitions are very far apart", () => {
      const repeatedContent = createRepetitiveContent(1, CONTENT_CHUNK_SIZE);
      const fillerContent = generateRandomString(500);
      let count = 0;
      for (let i = 0; i < CONTENT_LOOP_THRESHOLD; i++) {
        count = service.addContent(repeatedContent).count;
        count = service.addContent(fillerContent).count;
      }
      expect(count).toBe(0);
      expect(detected).toHaveLength(0);
    });

    const detectsWithin = (pattern: string, rounds: number) => {
      let count = 0;
      for (let i = 0; i < rounds && count === 0; i++) count = service.addContent(pattern).count;
      return count;
    };

    it("should detect a loop with longer repeating patterns (e.g. ~150 chars)", () => {
      const longPattern = createRepetitiveContent(1, 150);
      expect(longPattern.length).toBe(150);
      expect(detectsWithin(longPattern, CONTENT_LOOP_THRESHOLD + 2)).toBe(1);
      expect(detected).toHaveLength(1);
    });

    it("should detect the specific user-provided loop example", () => {
      const userPattern = `I will not output any text.
  I will just end the turn.
  I am done.
  I will not do anything else.
  I will wait for the user's next command.
`;
      expect(detectsWithin(userPattern, CONTENT_LOOP_THRESHOLD + 5)).toBe(1);
      expect(detected).toHaveLength(1);
    });

    it("should detect the second specific user-provided loop example", () => {
      expect(detectsWithin("I have added all the requested logs and verified the test file. I will now mark the task as complete.\n  ", CONTENT_LOOP_THRESHOLD + 5)).toBe(1);
      expect(detected).toHaveLength(1);
    });

    it("should detect a loop of alternating short phrases", () => {
      // More rounds, because the pattern is short relative to the chunk size.
      expect(detectsWithin("Thinking... Done. ", CONTENT_LOOP_THRESHOLD * 3)).toBe(1);
      expect(detected).toHaveLength(1);
    });

    it("should detect a loop of repeated complex thought processes", () => {
      expect(detectsWithin("I need to check the file. The file does not exist. I will create the file. ", CONTENT_LOOP_THRESHOLD + 5)).toBe(1);
      expect(detected).toHaveLength(1);
    });

    it("uses a configured threshold, and 0 turns the tier off", () => {
      const repeatedContent = createRepetitiveContent(1, CONTENT_CHUNK_SIZE);
      service = make({ contentRepeats: 4 });
      expect(detectsWithin(repeatedContent, 4)).toBe(1);
      service = make({ contentRepeats: 0 });
      expect(detectsWithin(repeatedContent, CONTENT_LOOP_THRESHOLD * 2)).toBe(0);
    });
  });

  describe("Content Loop Detection with Code Blocks", () => {
    const repeatedContent = createRepetitiveContent(1, CONTENT_CHUNK_SIZE);

    it("should not detect a loop when repetitive content is inside a code block", () => {
      service.addContent("```\n");
      for (let i = 0; i < CONTENT_LOOP_THRESHOLD; i++) expect(service.addContent(repeatedContent).count).toBe(0);
      expect(service.addContent("\n```").count).toBe(0);
      expect(detected).toHaveLength(0);
    });

    it("should not detect loops when content transitions into a code block", () => {
      for (let i = 0; i < CONTENT_LOOP_THRESHOLD - 2; i++) service.addContent(repeatedContent);
      expect(service.addContent("```javascript\n").count).toBe(0);
      for (let i = 0; i < CONTENT_LOOP_THRESHOLD; i++) expect(service.addContent(repeatedContent).count).toBe(0);
      expect(detected).toHaveLength(0);
    });

    it("should skip loop detection when already inside a code block", () => {
      service.addContent("Here is some code:\n```\n");
      for (let i = 0; i < CONTENT_LOOP_THRESHOLD + 5; i++) expect(service.addContent(repeatedContent).count).toBe(0);
      expect(detected).toHaveLength(0);
    });

    it("should correctly track inCodeBlock state with multiple fence transitions", () => {
      service.addContent("Normal text ");
      expect(service.addContent("```\n").count).toBe(0);
      for (let i = 0; i < 5; i++) expect(service.addContent(repeatedContent).count).toBe(0);
      expect(service.addContent("```\n").count).toBe(0);
      expect(service.addContent("```python\n").count).toBe(0);
      expect(detected).toHaveLength(0);
    });

    it("should detect a loop when repetitive content is outside a code block", () => {
      service.addContent("```");
      service.addContent("\nsome code\n");
      service.addContent("```");
      let count = 0;
      for (let i = 0; i < CONTENT_LOOP_THRESHOLD; i++) count = service.addContent(repeatedContent).count;
      expect(count).toBe(1);
      expect(detected).toHaveLength(1);
    });

    it("should handle content with multiple code blocks and no loops", () => {
      service.addContent("```\ncode1\n```");
      service.addContent("\nsome text\n");
      expect(service.addContent("```\ncode2\n```").count).toBe(0);
      expect(detected).toHaveLength(0);
    });

    it("should handle content with mixed code blocks and looping text", () => {
      service.addContent("```");
      service.addContent("\ncode1\n");
      service.addContent("```");
      let count = 0;
      for (let i = 0; i < CONTENT_LOOP_THRESHOLD; i++) count = service.addContent(repeatedContent).count;
      expect(count).toBe(1);
      expect(detected).toHaveLength(1);
    });

    it("should not detect a loop for a long code block with some repeating tokens", () => {
      service.addContent("```\n");
      for (let i = 0; i < 20; i++) expect(service.addContent("for (let i = 0; i < 10; i++) { console.log(i); }").count).toBe(0);
      expect(service.addContent("\n```").count).toBe(0);
      expect(detected).toHaveLength(0);
    });

    it("should reset tracking when a code fence is found", () => {
      for (let i = 0; i < CONTENT_LOOP_THRESHOLD - 1; i++) service.addContent(repeatedContent);
      service.addContent("```");
      for (let i = 0; i < CONTENT_LOOP_THRESHOLD; i++) expect(service.addContent(repeatedContent).count).toBe(0);
      expect(detected).toHaveLength(0);
    });

    for (const [name, marker] of [
      ["a table", "| Column 1 | Column 2 |"],
      ["a list item", "* List item"],
      ["a heading", "## Heading"],
      ["a blockquote", "> Quote text"],
    ] as const) {
      it(`should reset tracking when ${name} is detected`, () => {
        for (let i = 0; i < CONTENT_LOOP_THRESHOLD - 1; i++) service.addContent(repeatedContent);
        service.addContent(marker);
        for (let i = 0; i < CONTENT_LOOP_THRESHOLD - 1; i++) expect(service.addContent(repeatedContent).count).toBe(0);
        expect(detected).toHaveLength(0);
      });
    }

    const resetsFor = (formats: readonly string[], offset: number) => {
      formats.forEach((format, index) => {
        service.reset();
        for (let i = 0; i < CONTENT_LOOP_THRESHOLD - 1; i++) service.addContent(repeatedContent);
        service.addContent(`\n${format}`);
        const fresh = createRepetitiveContent(index + offset, CONTENT_CHUNK_SIZE);
        for (let i = 0; i < CONTENT_LOOP_THRESHOLD - 1; i++) expect(service.addContent(fresh).count).toBe(0);
      });
      expect(detected).toHaveLength(0);
    };

    it("should reset tracking for various list item formats", () => resetsFor(["* Bullet item", "- Dash item", "+ Plus item", "1. Numbered item", "42. Another numbered item"], 100));
    it("should reset tracking for various table formats", () => resetsFor(["| Column 1 | Column 2 |", "|---|---|", "|++|++|", "+---+---+"], 200));
    it("should reset tracking for various heading levels", () => resetsFor(["# H1 Heading", "## H2 Heading", "### H3 Heading", "#### H4 Heading", "##### H5 Heading", "###### H6 Heading"], 300));
  });

  describe("Edge Cases", () => {
    it("should handle empty content", () => {
      expect(service.addContent("").count).toBe(0);
    });
  });

  describe("Divider Content Detection", () => {
    it("should not detect a loop for repeating divider-like content", () => {
      for (let i = 0; i < CONTENT_LOOP_THRESHOLD + 5; i++) expect(service.addContent("-".repeat(CONTENT_CHUNK_SIZE)).count).toBe(0);
      expect(detected).toHaveLength(0);
    });

    it("should not detect a loop for repeating complex box-drawing dividers", () => {
      for (let i = 0; i < CONTENT_LOOP_THRESHOLD + 5; i++) expect(service.addContent("╭─".repeat(CONTENT_CHUNK_SIZE / 2)).count).toBe(0);
      expect(detected).toHaveLength(0);
    });
  });

  describe("Strike Management", () => {
    it("should increment strike count for repeated detections", () => {
      const event = toolCall("testTool", { param: "value" });
      for (let i = 0; i < TOOL_CALL_LOOP_THRESHOLD; i++) service.addToolCall(event);
      expect(service.addToolCall(event).count).toBe(1);
      // Recovery: the caller clears the detection after warning the model.
      service.clearDetection();
      expect(service.addToolCall(event).count).toBe(2);
    });

    it("should allow recovery turn to proceed after clearDetection", () => {
      const event = toolCall("testTool", { param: "value" });
      for (let i = 0; i < TOOL_CALL_LOOP_THRESHOLD; i++) service.addToolCall(event);
      expect(service.addToolCall(event).count).toBe(1);
      service.clearDetection();
      expect(service.addContent("Recovery text").count).toBe(0);
    });
  });

  describe("Reset Functionality", () => {
    it("tool call should reset content count", () => {
      for (let i = 0; i < 9; i++) service.addContent("Some content.");
      service.addToolCall(toolCall("testTool", { param: "value" }));
      expect(service.addContent("Fresh content.").count).toBe(0);
    });
  });
});

describe("LoopDetector model checks", () => {
  type Call = { readonly pass: LoopCheckPass; readonly system: string; readonly messages: readonly HistoryMessage[] };
  let calls: Call[];
  let replies: LoopCheckReply[];
  let fallback: LoopCheckReply;
  let detected: LoopFound[];
  let checks: ModelCheckEvent[];
  let history: HistoryMessage[];
  let service: LoopDetector;
  const signal = new AbortController().signal;
  const json = (confidence: number, analysis = "analysis"): LoopCheckReply => ({ kind: "replied", text: JSON.stringify({ unproductive_state_confidence: confidence, unproductive_state_analysis: analysis }) });
  const make = (userPrompt?: string) =>
    new LoopDetector({
      runner: async ({ pass, system, messages }) => {
        calls.push({ pass, system, messages });
        return replies.shift() ?? fallback;
      },
      history: () => history,
      ...(userPrompt === undefined ? {} : { userPrompt }),
      onDetected: (result) => detected.push(result),
      onModelCheck: (event) => checks.push(event),
    });

  beforeEach(() => {
    calls = [];
    replies = [];
    fallback = json(0.1);
    detected = [];
    checks = [];
    history = [];
    service = make();
  });

  const advanceTurns = async (count: number) => {
    for (let i = 0; i < count; i++) await service.turnStarted(signal);
  };

  it("should not trigger LLM check before LLM_CHECK_AFTER_TURNS (30)", async () => {
    await advanceTurns(29);
    expect(calls).toHaveLength(0);
  });

  it("should trigger LLM check on the 30th turn", async () => {
    await advanceTurns(30);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ pass: "check", system: expect.stringContaining("diagnostic agent"), messages: [{ role: "user" }] });
  });

  it("should detect a cognitive loop when confidence is high", async () => {
    fallback = json(0.85, "Repetitive actions");
    await advanceTurns(30);
    expect(calls).toHaveLength(1);
    // The interval becomes 5 + (15 - 5) * (1 - 0.85) = 6.5, rounded to 7.
    await advanceTurns(6);
    fallback = json(0.95, "Repetitive actions");
    const finalResult = await service.turnStarted(signal);
    expect(finalResult).toMatchObject({ count: 1, type: "model_check", detail: "Repetitive actions", confirmedBy: "confirm" });
    expect(detected).toHaveLength(1);
  });

  it("should not detect a loop when confidence is low", async () => {
    fallback = json(0.5, "Looks okay");
    await advanceTurns(30);
    expect((await service.turnStarted(signal)).count).toBe(0);
    expect(detected).toHaveLength(0);
  });

  it("should adjust the check interval based on confidence", async () => {
    // Confidence 0 gives the longest interval: 5 + (15 - 5) * 1 = 15.
    fallback = json(0);
    await advanceTurns(30);
    expect(calls).toHaveLength(1);
    await advanceTurns(14);
    expect(calls).toHaveLength(1);
    await service.turnStarted(signal);
    expect(calls).toHaveLength(2);
  });

  it("should handle errors from the model gracefully", async () => {
    fallback = { kind: "failed", message: "API error" };
    await advanceTurns(30);
    expect((await service.turnStarted(signal)).count).toBe(0);
    service = new LoopDetector({
      runner: async () => {
        throw new Error("boom");
      },
    });
    await advanceTurns(31);
    expect(detected).toHaveLength(0);
  });

  it("treats a reply without a confidence as no answer", async () => {
    fallback = { kind: "replied", text: "I think it's looping." };
    await advanceTurns(31);
    expect(detected).toHaveLength(0);
    expect(parseLoopVerdict('<think>hmm</think>```json\n{"unproductive_state_confidence": 0.93, "unproductive_state_analysis": "same read"}\n```')).toEqual({ confidence: 0.93, analysis: "same read" });
  });

  it("should not trigger LLM check when disabled", async () => {
    service.disable();
    await advanceTurns(31);
    expect(calls).toHaveLength(0);
  });

  it("trims dangling tool calls and leading tool results from the history it sends", async () => {
    history = [
      { role: "user", content: [{ type: "tool-result", callId: "c0", output: "orphan", isError: false }] },
      { role: "assistant", content: [{ type: "text", text: "Some follow up text" }] },
      { role: "assistant", content: [{ type: "tool-call", callId: "c1", name: "someTool", args: { b: 1, a: 2 } }] },
    ];
    await advanceTurns(30);
    const text = calls[0]?.messages[0]?.content[0];
    expect(text).toMatchObject({ type: "text" });
    const sent = text?.type === "text" ? text.text : "";
    expect(sent.startsWith("Recent conversation history:\n[assistant] Some follow up text\n\nPlease analyze")).toBe(true);
    expect(sent).not.toContain("orphan");
    expect(sent).not.toContain("someTool");
  });

  it("should detect a loop when confidence is exactly equal to the threshold (0.9)", async () => {
    replies = [json(0.9, "Flash says loop"), json(0.9, "Main says loop")];
    await advanceTurns(30);
    expect(calls.map((call) => call.pass)).toEqual(["check", "confirm"]);
    expect(detected).toMatchObject([{ type: "model_check", detail: "Main says loop", confirmedBy: "confirm" }]);
    expect(checks).toEqual([{ checkConfidence: 0.9, confirmConfidence: 0.9 }]);
  });

  it("should not detect a loop when the check is confident (0.9) but the confirm pass is not (0.89)", async () => {
    replies = [json(0.9, "Flash says loop"), json(0.89, "Main says no loop")];
    await advanceTurns(30);
    expect(calls.map((call) => call.pass)).toEqual(["check", "confirm"]);
    expect(detected).toHaveLength(0);
    // The interval follows the confirm pass: 5 + 10 * 0.11 = 6.1, rounded to 6.
    await advanceTurns(5);
    await service.turnStarted(signal);
    expect(calls).toHaveLength(3);
  });

  it("should only use the check pass if the confirm pass is unavailable", async () => {
    replies = [json(0.9, "Flash says loop"), { kind: "unavailable" }];
    await advanceTurns(30);
    expect(calls.map((call) => call.pass)).toEqual(["check", "confirm"]);
    expect(detected).toMatchObject([{ type: "model_check", detail: "Flash says loop", confirmedBy: "check" }]);
  });

  it("should include user prompt in LLM check contents when provided", async () => {
    service = make("Add license headers to all files");
    await advanceTurns(30);
    const part = calls[0]?.messages[0]?.content[0];
    expect(part?.type === "text" ? part.text : "").toMatch(/^<original_user_request>\nAdd license headers to all files\n<\/original_user_request>\n\nRecent conversation history:/);
  });

  it("should not include user prompt in contents when not provided", async () => {
    history = [{ role: "assistant", content: [{ type: "text", text: "Some response" }] }];
    await advanceTurns(30);
    const part = calls[0]?.messages[0]?.content[0];
    expect(part?.type === "text" ? part.text : "").toMatch(/^Recent conversation history:\n\[assistant\] Some response/);
  });
});
