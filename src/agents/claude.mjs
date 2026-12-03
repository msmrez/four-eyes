// One structured Claude call: system prompt from prompts/, JSON output validated against a zod schema.
// No server-side fallback on purpose: if a model declines, the caller fails closed (trader holds, risk rejects).
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { readFileSync } from "node:fs";
import { loadEnvFile } from "../lib/env.mjs";

let client;
function anthropic() {
  if (!client) {
    const apiKey = process.env.ANTHROPIC_API_KEY ?? loadEnvFile("anthropic.env").ANTHROPIC_API_KEY;
    if (!apiKey) throw new Error("No Anthropic API key (env or ~/.config/foureyes/anthropic.env)");
    client = new Anthropic({ apiKey });
  }
  return client;
}

export const loadPrompt = (name) => readFileSync(new URL(`../../prompts/${name}.md`, import.meta.url), "utf8");

export async function structuredCall({ model, effort, system, user, schema }) {
  const res = await anthropic().messages.parse({
    model,
    max_tokens: 16000,
    system,
    output_config: { effort, format: zodOutputFormat(schema) },
    messages: [{ role: "user", content: user }],
  });
  if (res.stop_reason === "refusal") {
    return { refused: true, category: res.stop_details?.category ?? null, model: res.model };
  }
  if (!res.parsed_output) throw new Error(`No parsed output from ${model} (stop_reason ${res.stop_reason})`);
  return {
    refused: false,
    output: res.parsed_output,
    model: res.model,
    usage: { input: res.usage.input_tokens, output: res.usage.output_tokens },
  };
}
