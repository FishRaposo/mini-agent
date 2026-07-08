/**
 * A second provider, added to make the verification story honest rather
 * than asserted: with no Anthropic API credits available, this is what let
 * the tool loop and skill-activation gating get exercised against a real,
 * independent tool-calling model instead of only a mocked one. See
 * SUBMISSION.md for the full reasoning and providers/index.js for the
 * Provider/Session contract this implements.
 *
 * Talks to Gemini's OpenAI-compatible endpoint over plain `fetch` — no new
 * dependency. Note: unlike the Anthropic provider, this does not stream at
 * the HTTP level; `onText` fires once with the full response text.
 */

const MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";
const ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions";

/** @param {{ fetchImpl?: typeof fetch }} [opts] - inject a fake fetch for tests */
export function createGeminiProvider({ fetchImpl = fetch } = {}) {
  function apiKey() {
    const key = process.env.GEMINI_API_KEY;
    if (!key) throw new Error("GEMINI_API_KEY is not set.");
    return key;
  }

  return {
    name: "gemini",
    requiredEnvVar: "GEMINI_API_KEY",

    createSession({ system, tools }) {
      const openaiTools = toOpenAITools(tools);
      const messages = [{ role: "system", content: system }];

      return {
        async step(input, { onText } = {}) {
          const newMessages = toUserMessages(input);
          messages.push(...newMessages);

          // On failure, undo the push above — see the identical comment in
          // anthropic.js. Unlike Anthropic, Gemini's endpoint won't reject a
          // corrupted history outright, so without this the corruption would
          // be silent: stale content fed into every later turn.
          let message;
          try {
            const res = await fetchImpl(ENDPOINT, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${apiKey()}`,
              },
              body: JSON.stringify({
                model: MODEL,
                messages,
                tools: openaiTools,
                tool_choice: "auto",
              }),
            });
            if (!res.ok) {
              throw new Error(`Gemini API error ${res.status}: ${await res.text()}`);
            }
            const data = await res.json();
            message = data.choices[0].message;
          } catch (err) {
            messages.splice(-newMessages.length, newMessages.length);
            throw err;
          }
          messages.push(message);

          const text = message.content ?? "";
          if (onText && text) onText(text);

          return {
            text,
            toolCalls: (message.tool_calls ?? []).map((c) => ({
              id: c.id,
              name: c.function.name,
              input: JSON.parse(c.function.arguments || "{}"),
            })),
          };
        },
      };
    },
  };
}

/** Anthropic-shaped tool defs (input_schema) -> OpenAI-shaped (parameters). */
function toOpenAITools(tools) {
  return tools.map((t) => ({
    type: "function",
    function: { name: t.name, description: t.description, parameters: t.input_schema },
  }));
}

function toUserMessages(input) {
  if (typeof input === "string") return [{ role: "user", content: input }];
  // OpenAI's "tool" message has no dedicated error field (unlike Anthropic's
  // tool_result, which carries is_error structurally) — make the signal
  // explicit in content instead of silently dropping it, so a failed tool
  // call is unambiguous to the model regardless of the error string's exact
  // wording.
  return input.map((r) => ({
    role: "tool",
    tool_call_id: r.id,
    content: r.isError ? `[ERROR] ${r.content}` : r.content,
  }));
}
