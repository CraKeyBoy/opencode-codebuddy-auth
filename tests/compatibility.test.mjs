import { test } from "node:test";
import assert from "node:assert/strict";
import { modelLimits, reasoningPolicy, samplingDefaults } from "../src/model-policy.ts";
import { normalizeSseResponse } from "../src/sse.ts";

test("CLI advertised default budget may narrow maximum, not expand it", () => {
  const model = { maxInputTokens: 1000000, maxOutputTokens: 128000,
    contextWindow: { supportedLengths: [300000, 1000000], defaultLength: 300000 } };
  assert.deepEqual(modelLimits(model), { context: 300000, output: 128000 });
  assert.equal(modelLimits({ ...model, contextWindow: { defaultLength: 2000000 } }).context, 1000000);
  assert.equal(modelLimits({ ...model, contextWindow: { defaultLength: 0 } }).context, 1000000);
  assert.deepEqual(modelLimits({ maxInputTokens: NaN, maxOutputTokens: -1 }), { context: 168000, output: 32000 });
});
test("onlyReasoning overrides contradictory disable declaration", () => {
  assert.deepEqual(reasoningPolicy({ onlyReasoning: true,
    reasoning: { canDisableThinking: true, effort: "none", supportedEfforts: ["low", "high", "high"] }
  }), { supported: true, required: true, effort: "low", variants: ["low", "high"] });
});
test("reasoning defaults and explicit disable capability", () => {
  assert.deepEqual(reasoningPolicy({ supportsReasoning: true,
    reasoning: { canDisableThinking: false, effort: "invalid", defaultEffort: "high", supportedEfforts: ["high"] }
  }), { supported: true, required: true, effort: "high", variants: ["high"] });
  assert.deepEqual(reasoningPolicy({ supportsReasoning: true,
    reasoning: { canDisableThinking: true, defaultEffort: "none", supportedEfforts: ["high"] }
  }), { supported: true, required: false, effort: "none", variants: ["none", "high"] });
  assert.deepEqual(reasoningPolicy({}), { supported: false, required: false, effort: undefined, variants: [] });
});
test("sampling preserves zero and rejects nonfinite/out-of-range values", () => {
  assert.deepEqual(samplingDefaults({ temperature: 0, top_p: 1 }), { temperature: 0, topP: 1 });
  assert.deepEqual(samplingDefaults({ temperature: NaN, top_p: 1.1 }), {});
});
test("SSE preserves real tool calls, normalizes usage, survives split UTF-8", async () => {
  const events = [
    { choices: [{ delta: { reasoning_content: "思考", tool_calls: [] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, type: "", function: { arguments: "{}" } }] } }] },
    { choices: null, usage: { prompt_tokens: 8, completion_tokens: 2 } },
  ];
  const wire = events.map(e => "data: " + JSON.stringify(e) + "\r\n\r\n").join("") + "data: [DONE]\r\n\r\n";
  const bytes = new TextEncoder().encode(wire);
  const stream = new ReadableStream({ start(c) { for (const byte of bytes) c.enqueue(Uint8Array.of(byte)); c.close(); } });
  const response = normalizeSseResponse(new Response(stream, { headers: { "content-type": "text/event-stream", "content-length": String(bytes.length) } }));
  const text = await response.text();
  const parsed = text.split(/\r?\n/).filter(s => s.startsWith("data: {")).map(s => JSON.parse(s.slice(6)));
  assert.deepEqual(parsed[0], { choices: [{ delta: { reasoning_content: "思考" } }] });
  assert.equal(parsed[1].choices[0].delta.tool_calls[0].type, "function");
  assert.equal(parsed[1].choices[0].delta.tool_calls[0].function.arguments, "{}");
  assert.deepEqual(parsed[2], { choices: [], usage: events[2].usage });
  assert.ok(text.endsWith("data: [DONE]\r\n\r\n"));
  assert.equal(response.headers.get("content-length"), null);
});
test("non-SSE responses are passed through", () => {
  const response = new Response("failure", { status: 429, headers: { "retry-after": "5" } });
  assert.equal(normalizeSseResponse(response), response);
});
