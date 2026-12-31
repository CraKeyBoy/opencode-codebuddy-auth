import { test } from "node:test";
import assert from "node:assert/strict";
import { modelLimits, reasoningPolicy, samplingDefaults } from "../src/model-policy.ts";
import { normalizeSseResponse } from "../src/sse.ts";

test("CLI advertised default budget may narrow maximum, not expand it", () => {
  const model = { maxInputTokens: 1000000, maxOutputTokens: 128000,
    contextWindow: { supportedLengths: [300000, 1000000], defaultLength: 300000 } };
  assert.deepEqual(modelLimits(model), { context: 300000, input: 300000, output: 128000 });
  assert.equal(modelLimits({ ...model, contextWindow: { defaultLength: 2000000 } }).context, 1000000);
  assert.equal(modelLimits({ ...model, contextWindow: { defaultLength: 0 } }).context, 1000000);
  assert.deepEqual(modelLimits({ maxInputTokens: NaN, maxOutputTokens: -1 }), { context: 168000, output: 32000 });
});
test("model budget preserves normal limits and caps only impossible output", () => {
  assert.deepEqual(modelLimits({ maxInputTokens: 192000, maxOutputTokens: 64000 }),
    { context: 192000, input: 192000, output: 64000 });
  assert.deepEqual(modelLimits({ maxInputTokens: 1000000, maxOutputTokens: 1048576 }),
    { context: 1000000, input: 1000000, output: 32000 });
  assert.deepEqual(modelLimits({ maxInputTokens: 16000, maxOutputTokens: 24000 }),
    { context: 16000, input: 16000, output: 8000 });
  assert.deepEqual(modelLimits({ maxInputTokens: 16000, maxOutputTokens: 16000 }),
    { context: 16000, input: 16000, output: 8000 });
  assert.deepEqual(modelLimits({ maxInputTokens: 200000, maxOutputTokens: 64000,
    contextWindow: { defaultLength: 100000, supportedLengths: [100000, 200000] } }),
    { context: 100000, input: 100000, output: 64000 });
  assert.deepEqual(modelLimits({ maxInputTokens: 2, maxOutputTokens: 3 }),
    { context: 2, input: 2, output: 1 });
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
    { choices: null, usage: { prompt_tokens: 8, completion_tokens: 2,
      prompt_tokens_details: { cached_tokens: 5 } } },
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
test("SSE error payload is preserved without inventing a protocol mapping", async () => {
  const wire = 'data: {"error":{"message":"fixture","code":"rate_limit"}}\n\n';
  const response = normalizeSseResponse(new Response(wire, { headers: { "content-type": "text/event-stream" } }));
  assert.equal(await response.text(), wire);
});
test("non-SSE responses are passed through", () => {
  const response = new Response("failure", { status: 429, headers: { "retry-after": "5" } });
  assert.equal(normalizeSseResponse(response), response);
});

test("environment restricts credentials to exact trusted HTTPS origins", async () => {
  const { resolveTrustedEnvironment, assertCredentialOrigin, connectionKey } = await import("../src/environment.ts");
  const cn = resolveTrustedEnvironment();
  const intl = resolveTrustedEnvironment("https://www.codebuddy.ai/v2");
  assert.equal(cn.domain, "www.codebuddy.cn");
  assert.equal(intl.domain, "www.codebuddy.ai");
  for (const url of ["http://copilot.tencent.com", "https://copilot.tencent.com.evil.example", "https://www.codebuddy.ai:1234", "https://user@www.codebuddy.ai", "https://www.codebuddy.ai/unexpected", "https://www.codebuddy.ai?x=1"]) {
    assert.throws(() => resolveTrustedEnvironment(url));
  }
  assert.throws(() => assertCredentialOrigin(undefined, cn));
  assert.throws(() => assertCredentialOrigin({ codebuddyOrigin: cn.serverUrl }, intl));
  assert.doesNotThrow(() => assertCredentialOrigin({ codebuddyOrigin: cn.serverUrl }, cn));
  assert.notEqual(connectionKey({ type: "env", name: "a" }), connectionKey({ type: "credential", id: "a" }));
});
test("catalog fallback retains only the same connection on transient errors", async () => {
  const { CatalogError, canKeepCatalog } = await import("../src/environment.ts");
  assert.equal(canKeepCatalog(new CatalogError("503", true), "a", "a"), true);
  assert.equal(canKeepCatalog(new CatalogError("403", false), "a", "a"), false);
  assert.equal(canKeepCatalog(new TypeError("network"), "a", "b"), false);
  assert.equal(canKeepCatalog(new TypeError("network"), undefined, undefined), false);
  assert.equal(canKeepCatalog(new SyntaxError("invalid JSON"), "a", "a"), false);
  assert.equal(canKeepCatalog(new DOMException("timeout", "TimeoutError"), "a", "a"), false);
  assert.equal(canKeepCatalog(new TypeError("invalid metadata"), "a", "a"), false);
});
