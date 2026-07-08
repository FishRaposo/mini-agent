/**
 * The default provider — required by the assignment ("powered by Claude's
 * Sonnet model"). See providers/index.js for the Provider/Session contract.
 */

import Anthropic from "@anthropic-ai/sdk";

const MODEL = process.env.ANTHROPIC_MODEL || "claude-sonnet-5";
const MAX_TOKENS = 8192;

/** @param {{ client?: object }} [opts] - inject a fake SDK client for tests */
export function createAnthropicProvider({ client } = {}) {
  function getClient() {
    if (client) return client;
    if (!process.env.ANTHROPIC_API_KEY) {
      throw new Error("ANTHROPIC_API_KEY is not set.");
    }
    client = new Anthropic();
    return client;
  }

  return {
    name: "anthropic",

    createSession({ system, tools }) {
      const messages = [];

      return {
        async step(input, { onText } = {}) {
          messages.push(toUserMessage(input));

          const stream = getClient().messages.stream({
            model: MODEL,
            max_tokens: MAX_TOKENS,
            system,
            tools,
            messages,
          });
          if (onText) stream.on("text", onText);
          const response = await stream.finalMessage();
          messages.push({ role: "assistant", content: response.content });

          return {
            text: response.content
              .filter((b) => b.type === "text")
              .map((b) => b.text)
              .join(""),
            toolCalls: response.content
              .filter((b) => b.type === "tool_use")
              .map((b) => ({ id: b.id, name: b.name, input: b.input })),
          };
        },
      };
    },
  };
}

function toUserMessage(input) {
  if (typeof input === "string") return { role: "user", content: input };
  return {
    role: "user",
    content: input.map((r) => ({
      type: "tool_result",
      tool_use_id: r.id,
      content: r.content,
      is_error: r.isError,
    })),
  };
}
