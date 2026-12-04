// What a model call costs, from the token counts the API returns. $ per million tokens: [input, output].
const PRICE = { "claude-sonnet-5-5": [2, 10], "claude-opus-5-5": [4, 20] };

export function usdCost(model, usage) {
  return usage && PRICE[model] ? (usage.input * PRICE[model][0] + usage.output * PRICE[model][1]) / 1e6 : 0;
}
