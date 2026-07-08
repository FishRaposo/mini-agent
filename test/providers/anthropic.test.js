/**
 * Tests for the Anthropic provider adapter: does it correctly translate
 * between mini-agent's normalized Session contract and the Anthropic SDK's
 * actual request/response shapes? A fake SDK client is injected via
 * createAnthropicProvider({ client }) — no network, no API key.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createAnthropicProvider } from "../../src/providers/anthropic.js";

/** Mimics the two Anthropic SDK surfaces this adapter touches. */
function fakeSdkClient(responses) {
  const requests = [];
  return {
    requests,
    messages: {
      stream(request) {
        requests.push(structuredClone(request));
        const response = responses[Math.min(requests.length - 1, responses.length - 1)];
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

test("translates a text-only response into {text, toolCalls: []}", async () => {
  const client = fakeSdkClient([
    { stop_reason: "end_turn", content: [{ type: "text", text: "hello" }] },
  ]);
  const provider = createAnthropicProvider({ client });
  const session = provider.createSession({ system: "sys", tools: [] });

  const streamed = [];
  const result = await session.step("hi", { onText: (t) => streamed.push(t) });

  assert.equal(result.text, "hello");
  assert.deepEqual(result.toolCalls, []);
  assert.deepEqual(streamed, ["hello"], "onText must fire for streamed chunks");
});

test("translates tool_use content blocks into normalized toolCalls", async () => {
  const client = fakeSdkClient([
    {
      stop_reason: "tool_use",
      content: [{ type: "tool_use", id: "tu_1", name: "use_skill", input: { name: "x" } }],
    },
  ]);
  const provider = createAnthropicProvider({ client });
  const session = provider.createSession({ system: "sys", tools: [] });

  const result = await session.step("hi");
  assert.deepEqual(result.toolCalls, [{ id: "tu_1", name: "use_skill", input: { name: "x" } }]);
});

test("sends system and tools unchanged on every request", async () => {
  const client = fakeSdkClient([
    { stop_reason: "end_turn", content: [{ type: "text", text: "a" }] },
    { stop_reason: "end_turn", content: [{ type: "text", text: "b" }] },
  ]);
  const provider = createAnthropicProvider({ client });
  const tools = [{ name: "t", description: "d", input_schema: {} }];
  const session = provider.createSession({ system: "sys-prompt", tools });

  await session.step("first");
  await session.step("second");

  assert.equal(client.requests.length, 2);
  for (const req of client.requests) {
    assert.equal(req.system, "sys-prompt");
    assert.deepEqual(req.tools, tools);
  }
});

test("feeds tool results back as tool_result content blocks", async () => {
  const client = fakeSdkClient([{ stop_reason: "end_turn", content: [{ type: "text", text: "done" }] }]);
  const provider = createAnthropicProvider({ client });
  const session = provider.createSession({ system: "sys", tools: [] });

  await session.step([{ id: "tu_1", name: "use_skill", content: "body text", isError: false }]);

  const sentMessage = client.requests[0].messages.at(-1);
  assert.equal(sentMessage.role, "user");
  assert.deepEqual(sentMessage.content, [
    { type: "tool_result", tool_use_id: "tu_1", content: "body text", is_error: false },
  ]);
});

test("throws a clear error when ANTHROPIC_API_KEY is unset and no client was injected", async () => {
  const original = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  try {
    const provider = createAnthropicProvider();
    const session = provider.createSession({ system: "sys", tools: [] });
    await assert.rejects(session.step("hi"), /ANTHROPIC_API_KEY/);
  } finally {
    if (original !== undefined) process.env.ANTHROPIC_API_KEY = original;
  }
});
