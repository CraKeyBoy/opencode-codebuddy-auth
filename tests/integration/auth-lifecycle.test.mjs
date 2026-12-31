import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveTrustedEnvironment } from "../../dist/environment.js";
import { parseTokenGrant, grantState, requestTokenRefresh, createRefreshSingleFlight, RefreshError } from "../../dist/auth-lifecycle.js";

const cn = resolveTrustedEnvironment();
const intl = resolveTrustedEnvironment("https://www.codebuddy.ai");

test("domestic logical domain is not a transport origin; a response domain cannot repin refresh", async () => {
  const seen = [];
  const transport = async (url, init) => {
    seen.push({ url, headers: new Headers(init.headers), redirect: init.redirect });
    return Response.json({ code: 0, data: {
      accessToken: "fixture-access", refreshToken: "fixture-next", expiresIn: 3600,
      refreshExpiresIn: 7200, domain: "www.codebuddy.cn",
    } });
  };
  const grant = await requestTokenRefresh("fixture-old", cn, undefined, transport);
  const next = grantState(grant, cn, undefined, 1000000);
  await requestTokenRefresh(next.refresh, cn, undefined, transport);
  assert.equal(seen.length, 2);
  for (const call of seen) {
    assert.equal(call.url, cn.serverUrl + "/v2/plugin/auth/token/refresh");
    assert.equal(call.headers.get("x-domain"), "www.codebuddy.cn");
    assert.equal(call.redirect, "error");
  }
  assert.equal(next.metadata.codebuddyOrigin, cn.serverUrl);
  assert.equal(next.metadata.codebuddyDomain, cn.domain);
  assert.equal(next.refresh, "fixture-next");
  assert.equal(next.expires, 4600000);
  assert.equal(next.metadata.refreshExpiresAt, 8200000);
  assert.equal("domain" in grant, false);
});

test("reject mismatched origin/domain before any network request", async () => {
  let called = false;
  const fake = async () => { called = true; return Response.json({}); };
  await assert.rejects(requestTokenRefresh("fixture", { ...cn, domain: intl.domain }, undefined, fake), /domain mismatch/);
  await assert.rejects(requestTokenRefresh("fixture", { ...cn, serverUrl: "https://copilot.tencent.com.evil.example" }, undefined, fake), /Untrusted/);
  assert.equal(called, false);
});

test("refresh status classification is sanitized and does not automatically replay", async () => {
  for (const [status, kind] of [[401,"rejected"],[403,"forbidden"],[429,"rate_limit"],[503,"server"],[400,"protocol"]]) {
    let count = 0;
    await assert.rejects(requestTokenRefresh("fixture-secret", cn, undefined, async () => {
      count++;
      return new Response("fixture-private-body", { status });
    }), e => e instanceof RefreshError && e.kind === kind && e.status === status &&
      !e.message.includes("fixture-private") && !e.message.includes("fixture-secret"));
    assert.equal(count, 1);
  }
  await assert.rejects(requestTokenRefresh("fixture", cn, undefined, async () => {
    throw new Error("private detail");
  }), e => e.kind === "transport" && !e.message.includes("private"));
  await assert.rejects(requestTokenRefresh("fixture", cn, undefined, async () => Response.json({ code: 0, data: {} })), e => e.kind === "protocol");
});

test("grant state preserves rotating token and known expiry without inventing a 24-hour lifetime", () => {
  const previous = { refresh: "old", metadata: { refreshExpiresAt: 9000000, other: true } };
  const first = grantState({ accessToken: "a", expiresIn: 3600 }, cn, previous, 1000000);
  assert.equal(first.refresh, "old");
  assert.equal(first.metadata.refreshExpiresAt, 9000000);
  const rotated = grantState({ accessToken: "b", refreshToken: "new", expiresIn: 1800 }, cn, previous, 1000000);
  assert.equal(rotated.refresh, "new");
  assert.equal(rotated.metadata.refreshExpiresAt, undefined);
  assert.equal(rotated.expires, 2800000);
  const unknown = grantState({ accessToken: "c" }, cn, undefined, 1000000);
  assert.equal(unknown.metadata.accessExpiryEstimated, true);
  assert.equal(unknown.expires, 2800000);
  assert.equal(parseTokenGrant({ accessToken: " " }), undefined);
  assert.deepEqual(parseTokenGrant({ accessToken: "a", expiresIn: -1, refreshToken: "", refreshExpiresIn: NaN }), { accessToken: "a" });
});

test("identical in-flight refreshes coalesce without mixing accounts or environments", async () => {
  let calls = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const refresh = createRefreshSingleFlight(async (token) => {
    calls++;
    await gate;
    return { accessToken: token };
  });
  const a = refresh("a", cn);
  const same = refresh("a", cn);
  const b = refresh("b", cn);
  const differentOrigin = refresh("a", intl);
  assert.equal(a, same);
  await Promise.resolve();
  assert.equal(calls, 3);
  release();
  assert.deepEqual(await Promise.all([a, same, b, differentOrigin]), [
    {accessToken:"a"}, {accessToken:"a"}, {accessToken:"b"}, {accessToken:"a"},
  ]);
  await refresh("a", cn);
  assert.equal(calls, 4);
});
