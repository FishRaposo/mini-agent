/**
 * The Provider contract mini-agent's tool loop is written against.
 *
 * A provider is a factory function returning:
 *   {
 *     name: string,
 *     requiredEnvVar?: string,       // checked by index.js before use; omit
 *                                    // if a provider needs no credentials
 *     createSession({ system, tools }) -> Session
 *   }
 *
 * `tools` are always mini-agent's canonical (Anthropic-shaped) tool defs —
 * { name, description, input_schema } — as produced by buildTools(). A
 * provider translates them to its own wire format internally; the rest of
 * the codebase never needs to know that shape exists.
 *
 * A Session is:
 *   {
 *     step(input, { onText }?) -> Promise<{ text: string, toolCalls: ToolCall[] }>
 *   }
 *
 * `input` is either:
 *   - a string: the user's prompt (first call of a turn), or
 *   - an array of tool results: [{ id, name, content, isError }] (every
 *     subsequent call, feeding executed tool output back to the model)
 *
 * `onText`, if given, is called with each chunk of assistant text as it's
 * produced (streamed or, for providers without token streaming, once in
 * full). A Session owns its own conversation history internally — callers
 * never see or thread a raw message array, which is what lets runTurn()
 * stay provider-agnostic and lets a REPL preserve history by simply reusing
 * the same session across turns.
 *
 * `toolCalls` is `[]` when the turn ended with a final answer, or one entry
 * per requested tool call: { id, name, input }.
 */

import { createAnthropicProvider } from "./anthropic.js";
import { createGeminiProvider } from "./gemini.js";

const REGISTRY = {
  anthropic: createAnthropicProvider,
  gemini: createGeminiProvider,
};

export const PROVIDER_NAMES = Object.keys(REGISTRY);

/** Anthropic is the default — the assignment requires a Sonnet-powered CLI,
 * so zero-flag behavior must stay exactly what it always was. */
export function createProvider(name = "anthropic") {
  const factory = REGISTRY[name];
  if (!factory) {
    throw new Error(`Unknown provider "${name}". Available: ${PROVIDER_NAMES.join(", ")}`);
  }
  return factory();
}
