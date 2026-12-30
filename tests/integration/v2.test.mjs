import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { createV2Definition } from "../../dist/v2.js";
import { CatalogError } from "../../dist/environment.js";

const origin = "https://copilot.tencent.com";
const connection = id => ({ type: "credential", id, method: "oauth", label: id });
const credential = id => ({
  type: "oauth", methodID: "ioa", access: "fixture-" + id,
  refresh: "fixture-refresh", expires: Date.now() + 60000, metadata: { codebuddyOrigin: origin }
});

function fixture(initial) {
  let active = initial;
  let pending;
  let record;
  let transform;
  let oauth;
  let calls = 0;
  let disposed = 0;
  const queue = [];
  const hooks = {};
  const state = {
    credential: initial && credential(initial.id),
    fetch: async token => [{ id: token, name: token, supportsToolCall: true }],
    providerInfo: undefined,
    providerError: undefined,
    authStarts: 0,
    reloads: 0,
  };
  const editor = { get: () => record, add: next => { record = { provider: next.info, models: next.models, sourceConnection: next.sourceConnection }; } };
  const registration = () => ({ dispose: async () => { disposed++; } });
  const ctx = {
    options: {}, location: { directory: "/fixture" },
    integration: {
      connection: { active: async () => active, resolve: async () => state.credential },
      transform: async fn => { fn({ method: { update: r => { oauth = r; } } }); return registration(); }
    },
    provider: {
      get: async () => {
        if (state.providerError) throw state.providerError;
        if (state.providerInfo !== undefined) return { location: ctx.location, data: state.providerInfo };
        return record ? { location: ctx.location, data: record.provider } : Promise.reject({ _tag: "ProviderNotFoundError" });
      },
      transform: async fn => { transform = fn; fn(editor); return registration(); },
      reload: async () => { state.reloads++; transform(editor); }
    },
    event: {
      async *subscribe({ signal }) {
        const wake = () => pending?.();
        signal.addEventListener("abort", wake);
        try {
          while (!signal.aborted) {
            if (queue.length) yield queue.shift();
            else await new Promise(resolve => { pending = resolve; });
          }
        } finally { signal.removeEventListener("abort", wake); }
      }
    },
    session: { hook: async (name, fn) => {
      if (state.failHook === name) throw new Error("fixture registration failure");
      hooks[name] = fn; return registration();
    } }
  };
  const shared = {
    PROVIDER_ID: "codebuddy",
    CONFIG: { serverUrl: origin, domain: "www.codebuddy.cn", chatCompletionsPath: "/v2/chat/completions" },
    formatCredits: () => undefined,
    fetchRemoteModels: async (...args) => { calls++; return state.fetch(...args); },
    buildAuthHeaders: token => ({ "x-fixture-credential": token }),
    normalizeSseResponse: response => response,
    requestAuthState: async () => { state.authStarts++; return { state: "fixture-state", url: "https://example.invalid/login" }; },
    pollForToken: async () => ({ accessToken: "fixture-new", refreshToken: "fixture-refresh", expiresIn: 3600, refreshExpiresIn: 7200 }),
    refreshAccessToken: (...args) => state.refresh(...args),
    readV1AuthToken: () => { throw new Error("must not use V1 credential"); },
    resolveModel: () => { throw new Error("must not override selected model"); }
  };
  const emit = (type = "credential.switched") => { queue.push({ type, location: ctx.location }); pending?.(); };
  return {
    state, hooks, setup: () => createV2Definition(shared).setup(ctx),
    record: () => record, oauth: () => oauth, calls: () => calls, disposed: () => disposed, emit,
    switchTo(id) { active = id ? connection(id) : undefined; state.credential = id ? credential(id) : undefined; }
  };
}
const request = () => ({
  request: new Request(origin + "/v2/chat/completions", { method: "POST", body: JSON.stringify({ model: "selected", stream: true }) })
});
async function until(predicate) {
  for (let i = 0; i < 100; i++) { if (predicate()) return; await delay(10); }
  assert.fail("fixture condition did not become true");
}

test("V2 without a connection neither discovers models nor uses legacy auth", async () => {
  const h = fixture(undefined);
  const cleanup = await h.setup();
  try {
    assert.equal(h.calls(), 0);
    assert.deepEqual(h.record().models, []);
    await assert.rejects(h.hooks["http.request"](request()), /access token/);
  } finally { await cleanup(); }
});

test("V2 rejects old account until its replacement catalog has been loaded", async () => {
  const h = fixture(connection("a"));
  const cleanup = await h.setup();
  try {
    assert.equal(h.record().sourceConnection.id, "a");
    const first = request();
    await h.hooks["http.request"](first);
    assert.equal(first.request.headers.get("x-fixture-credential"), "fixture-a");
    assert.equal((await first.request.json()).model, "selected");
    assert.equal(first.request.redirect, "error");
    h.switchTo("b");
    await assert.rejects(h.hooks["http.request"](request()), /connection changed/);
    h.emit();
    await until(() => h.record().sourceConnection?.id === "b");
    assert.equal(h.record().models[0].id, "fixture-b");
    h.switchTo(undefined);
    h.emit();
    await until(() => !h.record().sourceConnection && h.record().models.length === 0);
  } finally { await cleanup(); }
});

test("unbound credential and wrong origin do not reach model discovery", async () => {
  const h = fixture(connection("a"));
  h.state.credential.metadata = undefined;
  const cleanup = await h.setup();
  try {
    assert.equal(h.calls(), 0);
    assert.deepEqual(h.record().models, []);
    await assert.rejects(h.hooks["http.request"](request()), /credential origin/);
    await assert.rejects(h.oauth().refresh({ ...credential("a"), metadata: { codebuddyOrigin: "https://www.codebuddy.ai" } }), /credential origin/);
  } finally { await cleanup(); }
});

test("only transient discovery failures retain the same connection inventory", async () => {
  const h = fixture(connection("a"));
  const cleanup = await h.setup();
  try {
    h.state.fetch = async () => { throw new CatalogError("503", true); };
    h.emit();
    await until(() => h.calls() >= 2);
    await delay(20);
    assert.equal(h.record().sourceConnection.id, "a");
    assert.equal(h.record().models[0].id, "fixture-a");
    h.state.fetch = async () => { throw new CatalogError("403", false); };
    h.emit();
    await until(() => h.record().models.length === 0);
  } finally { await cleanup(); }
});

test("plugin cleanup aborts an active catalog fetch", async () => {
  const h = fixture(connection("a"));
  const cleanup = await h.setup();
  let aborted = false;
  h.state.fetch = async (_token, _environment, signal) => new Promise((_, reject) => {
    signal.addEventListener("abort", () => { aborted = true; reject(signal.reason); }, { once: true });
  });
  h.emit();
  await until(() => h.calls() >= 2);
  await cleanup();
  assert.equal(aborted, true);
});

test("partial setup failure disposes all completed registrations", async () => {
  const h = fixture(connection("a"));
  h.state.failHook = "http.response";
  await assert.rejects(h.setup(), /fixture registration failure/);
  assert.equal(h.disposed(), 3);
});

test("V2 refresh callback keeps environment and rotated grant metadata, including expiry", async () => {
  const h = fixture(connection("a"));
  h.state.refresh = async (token, environment, signal) => {
    assert.equal(token, "fixture-refresh");
    assert.equal(environment.serverUrl, origin);
    assert.equal(environment.domain, "www.codebuddy.cn");
    assert.equal(signal.aborted, false);
    return { accessToken: "renewed", refreshToken: "rotated", expiresIn: 3600, refreshExpiresIn: 7200, domain: "www.codebuddy.cn" };
  };
  const cleanup = await h.setup();
  try {
    const auth = await h.oauth().authorize({});
    const first = await auth.callback;
    assert.equal(first.metadata.codebuddyOrigin, origin);
    assert.equal(first.metadata.codebuddyDomain, "www.codebuddy.cn");
    const renewed = await h.oauth().refresh(first);
    assert.equal(renewed.access, "renewed");
    assert.equal(renewed.refresh, "rotated");
    assert.equal(renewed.metadata.codebuddyOrigin, origin);
    assert.ok(renewed.expires > Date.now() + 3500000);
    assert.ok(renewed.metadata.refreshExpiresAt > Date.now() + 7100000);
  } finally { await cleanup(); }
});

test("V2 teardown does not abort an already submitted token rotation", async () => {
  const h = fixture(connection("a"));
  const cleanup = await h.setup();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let capturedSignal;
  h.state.refresh = async (_token, _environment, signal) => {
    capturedSignal = signal;
    await gate;
    assert.equal(signal.aborted, false);
    return { accessToken: "new", refreshToken: "rotated", expiresIn: 3600 };
  };
  const operation = h.oauth().refresh(credential("a"));
  await cleanup();
  assert.equal(capturedSignal.aborted, false);
  release();
  assert.equal((await operation).refresh, "rotated");
});

test("V2 detects mismatched provider baseURL via provider.get even when transform sees undefined", async () => {
  const h = fixture(connection("a"));
  h.state.providerInfo = {
    id: "codebuddy",
    settings: { baseURL: "https://www.codebuddy.ai/v2" },
  };
  const cleanup = await h.setup();
  try {
    assert.equal(h.calls(), 0);
    assert.deepEqual(h.record().models, []);
    await assert.rejects(h.oauth().authorize({}), /baseURL must match/);
    assert.equal(h.state.authStarts, 0);
    await assert.rejects(h.hooks["http.request"](request()), /baseURL must match/);
  } finally { await cleanup(); }
});

test("V2 provider.updated clears inventory once when provider baseURL drifts", async () => {
  const h = fixture(connection("a"));
  const cleanup = await h.setup();
  try {
    assert.equal(h.record().models.length, 1);
    const reloadsBefore = h.state.reloads;
    h.state.providerInfo = {
      id: "codebuddy",
      settings: { baseURL: "https://www.codebuddy.ai/v2" },
    };
    h.emit("provider.updated");
    await until(() => h.record().models.length === 0 && !h.record().sourceConnection);
    const reloadsAfterFirst = h.state.reloads;
    assert.equal(reloadsAfterFirst, reloadsBefore + 1);
    h.emit("provider.updated");
    await delay(20);
    assert.equal(h.state.reloads, reloadsAfterFirst);
  } finally { await cleanup(); }
});

test("V2 http.request strips stale framing headers when rewriting JSON body", async () => {
  const h = fixture(connection("a"));
  const cleanup = await h.setup();
  try {
    const rawBody = JSON.stringify({ model: "selected" });
    const event = {
      request: new Request(origin + "/v2/chat/completions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(rawBody.length),
          "host": "stale.invalid",
          "transfer-encoding": "chunked",
        },
        body: rawBody,
      }),
    };
    await h.hooks["http.request"](event);
    assert.equal(event.request.headers.get("content-length"), null);
    assert.equal(event.request.headers.get("content-encoding"), null);
    assert.equal(event.request.headers.get("transfer-encoding"), null);
    assert.equal(event.request.headers.get("host"), null);
    assert.deepEqual(await event.request.json(), { model: "selected", stream: true });
  } finally { await cleanup(); }
});
