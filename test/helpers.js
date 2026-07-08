/**
 * Shared test helpers: throwaway .skills/ fixtures and a fake Anthropic client.
 *
 * The fake client implements the two SDK surfaces the agent loop touches —
 * `messages.stream(request)` returning an object with `.on("text", cb)` and
 * `.finalMessage()` — so runTurn() can be exercised end-to-end offline. Every
 * request the loop sends is recorded on `client.requests`, which lets tests
 * assert on what actually entered the model's context (system prompt,
 * message history, tool results).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Create a throwaway project root containing a skills tree (default .skills/). */
export function makeProject(skillFiles, baseDir = ".skills", root = null) {
  root ??= fs.mkdtempSync(path.join(os.tmpdir(), "mini-agent-test-"));
  for (const [dirName, content] of Object.entries(skillFiles)) {
    const dir = path.join(root, baseDir, dirName);
    fs.mkdirSync(dir, { recursive: true });
    if (content !== null) {
      fs.writeFileSync(path.join(dir, "SKILL.md"), content);
    }
  }
  return root;
}

/**
 * A fake Anthropic client that replays scripted responses in order. When the
 * script runs out, the last response repeats (useful for loop-cap tests).
 */
export function fakeClient(responses) {
  const requests = [];
  return {
    requests,
    messages: {
      stream(request) {
        requests.push(structuredClone(request));
        const i = Math.min(requests.length - 1, responses.length - 1);
        const response = responses[i];
        return {
          on(event, callback) {
            if (event === "text") {
              for (const block of response.content) {
                if (block.type === "text" && block.text) callback(block.text);
              }
            }
            return this;
          },
          async finalMessage() {
            return response;
          },
        };
      },
    },
  };
}

/** A final assistant response (ends the agent loop). */
export function endTurn(text = "") {
  return { stop_reason: "end_turn", content: [{ type: "text", text }] };
}

/** An assistant response requesting one or more tool calls. */
export function toolUse(...calls) {
  return {
    stop_reason: "tool_use",
    content: calls.map(({ name, input, id }, i) => ({
      type: "tool_use",
      id: id ?? `tu_${i + 1}`,
      name,
      input,
    })),
  };
}
