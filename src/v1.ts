import type {
  Hooks,
  Plugin,
} from "@opencode-ai/plugin";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { normalizeSseResponse } from "./sse.js";
import { resolveTrustedEnvironment, CatalogError, readCatalogJson } from "./environment.js";
import { authHeaders, parseTokenGrant, grantState, createRefreshSingleFlight, requestTokenRefresh, RefreshError, type TokenGrant } from "./auth-lifecycle.js";

const PROVIDER_ID = "codebuddy";

const CONFIG = {
  serverUrl: "https://copilot.tencent.com",
  chatCompletionsPath: "/v2/chat/completions",
  platform: "VSCode",
  appVersion: "4.9.29177644",
  ideName: "VSCode",
  ideType: "VSCode",
  ideVersion: "1.119.0",
  domain: "www.codebuddy.cn",
  product: "SaaS",
  agentIntent: "craft",
  envId: "production",
  tenantId: process.env.CODEBUDDY_TENANT_ID || "",
  enterpriseId: process.env.CODEBUDDY_ENTERPRISE_ID || "",
  userId: process.env.CODEBUDDY_USER_ID || "",
  defaultModel: process.env.CODEBUDDY_DEFAULT_MODEL || "",
};

export interface CodeBuddyEnvironment {
  serverUrl: string;
  domain: string;
}

interface JwtPayload {
  iss?: string;
  tenant_id?: string;
  tenantId?: string;
  enterprise_id?: string;
  enterpriseId?: string;
  ent_id?: string;
  entId?: string;
  user_id?: string;
  userId?: string;
  uid?: string;
  sub?: string;
  realm_access?: { roles?: string[] };
  resource_access?: { account?: { roles?: string[] } };
}

interface AuthStateResponse {
  code: number;
  data?: {
    state: string;
    authUrl?: string;
  };
}

interface OpenAIRequest {
  model?: string;
  stream?: boolean;
  response_format?: unknown;
  [key: string]: unknown;
}

interface RemoteModelReasoning {
  effort?: string;
  summary?: string;
  supportedEfforts?: string[];
  canDisableThinking?: boolean;
  defaultEffort?: string;
}

interface RemoteModelBadge {
  color?: string | null;
  display?: string | null;
  label?: string | null;
}

interface RemoteModelHover {
  textZh?: string | null;
}

interface RemoteModelPromotion {
  enabled?: boolean;
  modelIds?: string[];
  priority?: number;
  tier?: string;
  badge?: RemoteModelBadge | null;
  hover?: RemoteModelHover | null;
  schedule?: {
    timezone?: string;
    validFrom?: string;
    validUntil?: string;
    daily?: Array<{ start: string; end: string }>;
  };
}

interface RemoteModel {
  id: string;
  name: string;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  contextWindow?: { supportedLengths?: number[]; defaultLength?: number } | null;
  temperature?: number;
  top_p?: number;
  supportsToolCall?: boolean;
  supportsImages?: boolean;
  supportsReasoning?: boolean;
  onlyReasoning?: boolean;
  reasoning?: RemoteModelReasoning;
  credits?: string | null;
  descriptionZh?: string | null;
  badge?: RemoteModelBadge | null;
  hover?: RemoteModelHover | null;
}

interface RemoteConfigResponse {
  code: number;
  data?: {
    agents?: Array<{ name: string; models?: string[] }>;
    models?: RemoteModel[];
    modelPromotions?: RemoteModelPromotion[];
    modelTiers?: RemoteModelPromotion[];
  };
}

const DEFAULT_MODEL: RemoteModel = {
  id: "auto",
  name: "Auto",
  maxInputTokens: 168000,
  maxOutputTokens: 32000,
  supportsToolCall: true,
  supportsImages: true,
  supportsReasoning: true,
  onlyReasoning: true,
  reasoning: { effort: "high", summary: "auto" },
};

export const codebuddyShared = {
  PROVIDER_ID,
  CONFIG,
  resolveModel,
  buildAuthHeaders,
  refreshAccessToken,
  requestAuthState,
  pollForToken,
  normalizeSseResponse,
  fetchRemoteModels,
  formatCredits,
  readV1AuthToken(): string | undefined {
    try {
      const authPath = path.join(
        os.homedir(),
        ".local",
        "share",
        "opencode",
        "auth.json",
      );
      const all = JSON.parse(
        fs.readFileSync(authPath, "utf8"),
      ) as Record<string, { type: string; access?: string }>;
      const auth = all[PROVIDER_ID];
      if (auth?.type === "oauth" && auth.access) return auth.access;
    } catch {}
    return undefined;
  },
};

const DISCOVERY_TIMEOUT_MS = 5000;

function defaultEnvironment(): CodeBuddyEnvironment {
  return resolveTrustedEnvironment(CONFIG.serverUrl);
}

function formatCredits(credits?: string | null): string | undefined {
  if (!credits) return undefined;
  if (credits === "x0.00" || credits === "x0" || credits === "0.00") return "Free";
  return credits;
}

function remoteBadgeLabel(badge?: RemoteModelBadge | null): string | undefined {
  return badge?.label?.trim() || undefined;
}

function remoteHoverText(hover?: RemoteModelHover | null): string | undefined {
  return hover?.textZh?.trim() || undefined;
}

function modelTierBadgeColor(tier?: string): string | undefined {
  if (tier === "standard" || tier === "trial") return "#00B159";
  if (tier === "advanced" || tier === "flagship") return "#C0701F";
  return undefined;
}

function remoteModelToConfig(m: RemoteModel): Record<string, unknown> {
  const creditLabel = formatCredits(m.credits);
  const entry: Record<string, unknown> = {
    name: creditLabel ? `${m.name} (${creditLabel})` : m.name,
  };
  if (m.maxInputTokens || m.maxOutputTokens) {
    entry.limit = { context: m.maxInputTokens ?? 0, output: m.maxOutputTokens ?? 0 };
  }
  if (m.supportsToolCall) entry.tool_call = true;
  if (m.supportsImages) {
    entry.attachment = true;
    entry.modalities = { input: ["text", "image"], output: ["text"] };
  }
  const supportsReasoning =
    m.supportsReasoning ||
    m.onlyReasoning ||
    (m.reasoning?.supportedEfforts?.length ?? 0) > 0;
  if (supportsReasoning) {
    entry.reasoning = true;
    if (m.supportsToolCall) {
      entry.interleaved = { field: "reasoning_content" as const };
    }

    const options: Record<string, unknown> = {};
    const reasoningEffort = m.reasoning?.effort ?? m.reasoning?.defaultEffort;
    if (reasoningEffort) options.reasoningEffort = reasoningEffort;
    if (m.reasoning?.summary) options.reasoning_summary = m.reasoning.summary;
    if (Object.keys(options).length > 0) entry.options = options;
  }
  return entry;
}

function timeToMinutes(value: string): number | undefined {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value);
  if (!match) return undefined;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return undefined;
  return hour * 60 + minute;
}

function isPromotionActive(promotion: RemoteModelPromotion, now = new Date()): boolean {
  if (promotion.enabled === false) return false;
  const from = promotion.schedule?.validFrom
    ? Date.parse(promotion.schedule.validFrom)
    : undefined;
  const until = promotion.schedule?.validUntil
    ? Date.parse(promotion.schedule.validUntil)
    : undefined;
  if (from !== undefined && !Number.isNaN(from) && now.getTime() < from) return false;
  if (until !== undefined && !Number.isNaN(until) && now.getTime() >= until) return false;

  const daily = promotion.schedule?.daily;
  if (!daily?.length) return true;
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: promotion.schedule?.timezone || "UTC",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(now);
    const hour = Number(parts.find((part) => part.type === "hour")?.value);
    const minute = Number(parts.find((part) => part.type === "minute")?.value);
    if (!Number.isFinite(hour) || !Number.isFinite(minute)) return false;
    const current = hour * 60 + minute;
    return daily.some((range) => {
      const start = timeToMinutes(range.start);
      const end = timeToMinutes(range.end);
      if (start === undefined || end === undefined) return false;
      if (start === end) return true;
      return start < end
        ? current >= start && current < end
        : current >= start || current < end;
    });
  } catch {
    return false;
  }
}

async function fetchRemoteModels(
  accessToken: string,
  environment = defaultEnvironment(),
  signal?: AbortSignal,
): Promise<RemoteModel[]> {
  const headers: Record<string, string> = {
    Accept: "application/json, text/plain, */*",
    "Content-Type": "application/json",
    "X-Requested-With": "XMLHttpRequest",
    Authorization: `Bearer ${accessToken}`,
    "X-Agent-Intent": CONFIG.agentIntent,
    "X-IDE-Type": CONFIG.ideType,
    "X-IDE-Name": CONFIG.ideName,
    "X-IDE-Version": CONFIG.ideVersion,
    "X-Product-Version": CONFIG.appVersion,
    "X-Env-ID": CONFIG.envId,
    "X-Domain": environment.domain,
    "X-Product": CONFIG.product,
    "User-Agent": `${CONFIG.ideName}/${CONFIG.ideVersion} CodeBuddy/${CONFIG.appVersion}`,
  };
  let resp: Response;
  try {
    resp = await fetch(`${environment.serverUrl}/v3/config`, { headers, signal, redirect: "error" });
  } catch (error) {
    if (signal?.aborted && signal.reason?.name !== "TimeoutError") throw error;
    throw new CatalogError("Model discovery transport failed", true);
  }
  if (!resp.ok) {
    await resp.body?.cancel().catch(() => {});
    throw new CatalogError(`Model discovery failed: HTTP ${resp.status}`, resp.status === 429 || resp.status >= 500);
  }
  const body = (await readCatalogJson(resp, signal)) as RemoteConfigResponse;
  if (!body || body.code !== 0 || !body.data || !Array.isArray(body.data.models) || !Array.isArray(body.data.agents)) {
    throw new CatalogError("Invalid model discovery response", false);
  }
  const allModels = body.data.models.filter(m => m && typeof m.id === "string" && typeof m.name === "string");
  const modelMap = new Map(allModels.map((m) => [m.id, m]));
  const promotionBadges = new Map<string, RemoteModelBadge>();
  const promotionHovers = new Map<string, RemoteModelHover>();
  const modelHighlights = [
    ...(body.data.modelPromotions || []),
    ...(body.data.modelTiers || []).map((tier) => {
      const color = tier.badge?.color || modelTierBadgeColor(tier.tier);
      return tier.badge && color
        ? { ...tier, badge: { ...tier.badge, color } }
        : tier;
    }),
  ];
  for (const promotion of modelHighlights.sort(
    (a, b) => (b.priority ?? 0) - (a.priority ?? 0),
  )) {
    const active = isPromotionActive(promotion);
    for (const modelId of promotion.modelIds || []) {
      if (
        (active || promotion.badge?.display === "always") &&
        remoteBadgeLabel(promotion.badge) &&
        promotion.badge &&
        !promotionBadges.has(modelId)
      ) {
        promotionBadges.set(modelId, promotion.badge);
      }
      if (
        active &&
        remoteHoverText(promotion.hover) &&
        promotion.hover &&
        !promotionHovers.has(modelId)
      ) {
        promotionHovers.set(modelId, promotion.hover);
      }
    }
  }
  const craftAgent = (body.data.agents || []).find((a) => a.name === CONFIG.agentIntent);
  const craftIds = craftAgent?.models || [];
  if (!Array.isArray(craftIds) || craftIds.length === 0) return [];
  return craftIds
    .map((id) => {
      const model = modelMap.get(id);
      if (!model) return model;
      const badge = promotionBadges.get(id);
      const hover = promotionHovers.get(id);
      const resolvedBadge = remoteBadgeLabel(model.badge)
        ? model.badge
        : badge
          ? { ...model.badge, ...badge }
          : model.badge;
      const resolvedHover = remoteHoverText(model.hover)
        ? model.hover
        : hover
          ? { ...model.hover, ...hover }
          : model.hover;
      return {
        ...model,
        ...(resolvedBadge ? { badge: resolvedBadge } : {}),
        ...(resolvedHover ? { hover: resolvedHover } : {}),
      };
    })
    .filter((m): m is RemoteModel => !!m?.supportsToolCall);
}

function decodeJwtPayload(token: string): JwtPayload | null {
  try {
    const parts = token.split(".");
    if (parts.length < 2) return null;
    const payload = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const pad = "=".repeat((4 - (payload.length % 4)) % 4);
    return JSON.parse(Buffer.from(payload + pad, "base64").toString("utf8"));
  } catch {
    return null;
  }
}

function resolveTenantId(accessToken: string): string {
  if (CONFIG.tenantId) return CONFIG.tenantId;
  const p = decodeJwtPayload(accessToken);
  if (!p) return "";
  const iss = p.iss || "";
  const m = iss.match(/realms\/sso-([^/]+)$/);
  return p.tenant_id || p.tenantId || (m?.[1] || "");
}

function resolveEnterpriseId(accessToken: string): string {
  if (CONFIG.enterpriseId) return CONFIG.enterpriseId;
  const p = decodeJwtPayload(accessToken);
  if (!p) return "";
  const roles = p.realm_access?.roles || p.resource_access?.account?.roles;
  if (roles) {
    for (const r of roles) {
      const m = r.match(/group-admin:([A-Za-z0-9-]+)/);
      if (m?.[1]) return m[1];
    }
  }
  return p.enterprise_id || p.enterpriseId || p.ent_id || p.entId || "";
}

function resolveUserId(accessToken: string): string {
  if (CONFIG.userId) return CONFIG.userId;
  const p = decodeJwtPayload(accessToken);
  return p?.user_id || p?.userId || p?.uid || p?.sub || "";
}

function resolveModel(inputModel?: string): string {
  if (CONFIG.defaultModel) return CONFIG.defaultModel;
  return inputModel || "";
}

function generateTraceId(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function buildAuthHeaders(
  accessToken: string,
  modelId?: string,
  environment = defaultEnvironment(),
  stableConversationId?: string,
): Record<string, string> {
  if (stableConversationId !== undefined && !/^[0-9a-f]{32}$/.test(stableConversationId)) {
    throw new Error("Invalid CodeBuddy conversation ID");
  }
  const tenantId = resolveTenantId(accessToken);
  const enterpriseId = resolveEnterpriseId(accessToken);
  const userId = resolveUserId(accessToken);
  const conversationId = stableConversationId ?? generateTraceId();
  const messageId = generateTraceId();
  // Preserve the legacy V1 header relationship when no session ID is supplied.
  // In V2 each physical request gets fresh request/message/trace identifiers.
  const requestId = stableConversationId ? generateTraceId() : messageId;
  const conversationRequestId = stableConversationId ? generateTraceId() : messageId;
  const traceId = generateTraceId();
  const spanId = generateTraceId().slice(0, 16);
  const parentSpanId = generateTraceId().slice(0, 16);

  const headers: Record<string, string> = {
    Accept: "application/json, text/plain, */*",
    "Content-Type": "application/json",
    "X-Requested-With": "XMLHttpRequest",
    Authorization: `Bearer ${accessToken}`,
    "X-Request-ID": requestId,
    "X-Conversation-ID": conversationId,
    "X-Conversation-Request-ID": conversationRequestId,
    "X-Conversation-Message-ID": messageId,
    "X-Agent-Intent": CONFIG.agentIntent,
    "X-IDE-Type": CONFIG.ideType,
    "X-IDE-Name": CONFIG.ideName,
    "X-IDE-Version": CONFIG.ideVersion,
    "X-Product-Version": CONFIG.appVersion,
    "X-Request-Trace-Id": traceId,
    "X-Env-ID": CONFIG.envId,
    "X-Domain": environment.domain,
    "X-Product": CONFIG.product,
    "User-Agent": `${CONFIG.ideName}/${CONFIG.ideVersion} CodeBuddy/${CONFIG.appVersion}`,
    b3: `${traceId}-${spanId}-1-${parentSpanId}`,
    "X-B3-TraceId": traceId,
    "X-B3-ParentSpanId": parentSpanId,
    "X-B3-SpanId": spanId,
    "X-B3-Sampled": "1",
  };

  if (tenantId) headers["X-Tenant-Id"] = tenantId;
  if (enterpriseId) headers["X-Enterprise-Id"] = enterpriseId;
  if (userId) headers["X-User-Id"] = userId;
  if (modelId) headers["X-Model-ID"] = modelId;

  return headers;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

async function requestAuthState(
  environment = defaultEnvironment(),
  signal?: AbortSignal,
): Promise<{ state: string; url: string }> {
  const params = new URLSearchParams({ platform: CONFIG.platform, ioa: "1" });
  const response = await fetch(
    `${environment.serverUrl}/v2/plugin/auth/state?${params.toString()}`,
    {
      method: "POST",
      headers: {
        ...authHeaders(environment),
        Accept: "application/json",
        "Content-Type": "application/json",
        "X-No-Authorization": "true",
        "X-No-User-Id": "true",
        "X-No-Enterprise-Id": "true",
        "X-No-Department-Info": "true",
      },
      signal,
      redirect: "error",
    },
  );
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Auth state request failed: HTTP ${response.status}`);
  }
  const data = (await response.json()) as AuthStateResponse;
  if (data.code !== 0 || !data.data?.state) {
    throw new Error("Invalid auth state response");
  }
  const loginUrl =
    data.data.authUrl ||
    `${environment.serverUrl}/login?platform=${CONFIG.platform}&state=${data.data.state}&ioa=1`;
  return { state: data.data.state, url: loginUrl };
}

async function pollForToken(
  state: string,
  expiresAt: number,
  signal?: AbortSignal,
  environment = defaultEnvironment(),
): Promise<TokenGrant | null> {
  while (Date.now() < expiresAt) {
    if (signal?.aborted) return null;
    await sleep(3000, signal);
    if (signal?.aborted) return null;
    try {
      const response = await fetch(
        `${environment.serverUrl}/v2/plugin/auth/token?${new URLSearchParams({ state })}`,
        {
          method: "GET",
          headers: {
            ...authHeaders(environment),
            Accept: "application/json",
            "X-No-Authorization": "true",
            "X-No-User-Id": "true",
            "X-No-Enterprise-Id": "true",
            "X-No-Department-Info": "true",
          },
          signal,
          redirect: "error",
        },
      );
      if (response.ok) {
        const data = await response.json() as { code?: unknown; data?: unknown };
        const grant = data.code === 0 ? parseTokenGrant(data.data) : undefined;
        if (grant) return grant;
      } else {
        await response.body?.cancel().catch(() => {});
      }
    } catch {
      if (signal?.aborted) return null;
    }
  }
  return null;
}

// Lazily initialized: codebuddyShared is declared above this point.
let refreshSingleFlight: ReturnType<typeof createRefreshSingleFlight> | undefined;
function refreshAccessToken(
  refreshToken: string,
  environment = defaultEnvironment(),
  signal?: AbortSignal,
): Promise<TokenGrant> {
  refreshSingleFlight ??= createRefreshSingleFlight(requestTokenRefresh);
  return refreshSingleFlight(refreshToken, environment, signal);
}

export const CodeBuddyAuthPlugin: Plugin = async (input) => {
  let environment = defaultEnvironment();
  return {
    async config(config) {
      if (!config.provider) config.provider = {};
      if (!config.provider[PROVIDER_ID]) {
        config.provider[PROVIDER_ID] = {
          npm: "@ai-sdk/openai-compatible",
          name: "CodeBuddy",
          options: {
            baseURL: `${environment.serverUrl}/v2`,
            setCacheKey: true,
          },
          models: {},
        };
      }
      const provider = config.provider[PROVIDER_ID] as
        | Record<string, unknown>
        | undefined;
      if (!provider) return;
      const opts = (provider.options || {}) as Record<string, unknown>;
      provider.options = opts;
      const configuredBase = typeof opts.baseURL === "string" ? opts.baseURL : undefined;
      environment = resolveTrustedEnvironment(configuredBase);
      if (!provider.models) {
        provider.models = {};
      }
      const models = provider.models as Record<string, unknown>;

      let discovered: RemoteModel[] = [];
      try {
        const home = os.homedir();
        const authPath = path.join(home, ".local", "share", "opencode", "auth.json");
        const raw = fs.readFileSync(authPath, "utf8");
        const all = JSON.parse(raw) as Record<string, { type: string; access?: string }>;
        const auth = all[PROVIDER_ID];
        if (auth?.type === "oauth" && auth.access) {
          discovered = await fetchRemoteModels(
            auth.access, environment, AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
          );
        }
      } catch {
        // auth not available yet, use fallback
      }

      if (discovered.length === 0) {
        discovered = [DEFAULT_MODEL];
      }

      const tuiModels = Object.fromEntries(
        discovered.map((m) => {
          const descriptionZh = m.descriptionZh?.trim();
          const label = remoteBadgeLabel(m.badge);
          const hoverTextZh = remoteHoverText(m.hover);
          return [
            m.id,
            {
              name: m.name,
              ...(descriptionZh ? { descriptionZh } : {}),
              ...(label
                ? {
                    badge: {
                      label,
                      ...(m.badge?.color ? { color: m.badge.color } : {}),
                    },
                  }
                : {}),
              ...(hoverTextZh ? { hover: { textZh: hoverTextZh } } : {}),
            },
          ];
        }),
      );
      const tui =
        opts.tui && typeof opts.tui === "object" && !Array.isArray(opts.tui)
          ? (opts.tui as Record<string, unknown>)
          : {};
      opts.tui = { ...tui, models: tuiModels };

      for (const m of discovered) {
        if (models[m.id]) continue;
        models[m.id] = remoteModelToConfig(m);
      }
    },
    auth: {
      provider: PROVIDER_ID,
      async loader(getAuth, _provider) {
        const boundEnvironment = environment;
        return {
          apiKey: "cli-proxy",
          baseURL: boundEnvironment.serverUrl,
          async fetch(
            url: RequestInfo | URL,
            init?: RequestInit,
          ): Promise<Response> {
            const urlStr = url.toString();
            if (!urlStr.includes("/chat/completions")) {
              return fetch(url, init);
            }

            const currentAuth = await getAuth();
            if (currentAuth.type !== "oauth" || !currentAuth.access) {
              throw new Error("缺少 access token，请重新登录");
            }

            const accessToken = currentAuth.access;
            const body = init?.body;
            if (!body) {
              return new Response(
                JSON.stringify({ error: "Missing request body" }),
                {
                  status: 400,
                  headers: { "Content-Type": "application/json" },
                },
              );
            }

            const openaiRequest = JSON.parse(
              typeof body === "string"
                ? body
                : await new Response(body).text(),
            ) as OpenAIRequest;

            const resolvedModel = resolveModel(openaiRequest.model);
            if (!resolvedModel) {
              throw new Error(
                "未设置模型，请设置 CODEBUDDY_DEFAULT_MODEL 或在 OpenCode 选择模型",
              );
            }

            const requestBody: OpenAIRequest = {
              ...openaiRequest,
              model: resolvedModel,
              stream: openaiRequest.stream ?? true,
            };
            if (openaiRequest.response_format) {
              requestBody.response_format = openaiRequest.response_format;
            }

            const doRequest = async (token: string) => {
              return fetch(
                `${boundEnvironment.serverUrl}${CONFIG.chatCompletionsPath}`,
                {
                  method: "POST",
                  headers: buildAuthHeaders(token, resolvedModel, boundEnvironment),
                  body: JSON.stringify(requestBody),
                  signal: init?.signal,
                  redirect: "error",
                },
              );
            };

            let response = await doRequest(accessToken);

            if (response.status === 401 && currentAuth.refresh && !init?.signal?.aborted) {
              // Do not rotate an old grant after an account change. V1 lacks
              // the modern host's cross-process credential persistence lock.
              const latest = await getAuth();
              if (latest.type === "oauth" && latest.access === currentAuth.access &&
                  latest.refresh === currentAuth.refresh) {
                try {
                  const refreshed = await refreshAccessToken(
                    currentAuth.refresh, boundEnvironment, AbortSignal.timeout(120_000),
                  );
                  const beforeStore = await getAuth();
                  if (beforeStore.type === "oauth" && beforeStore.access === currentAuth.access &&
                      beforeStore.refresh === currentAuth.refresh) {
                    const next = grantState(refreshed, boundEnvironment, currentAuth);
                    // Finish persistence even if the original model caller cancelled.
                    await input.client.auth.set({
                      path: { id: PROVIDER_ID },
                      body: { type: "oauth", access: next.access, refresh: next.refresh, expires: next.expires },
                    });
                    await response.body?.cancel().catch(() => {});
                    init?.signal?.throwIfAborted();
                    response = await doRequest(next.access);
                  }
                } catch (error) {
                  if (init?.signal?.aborted) throw init.signal.reason;
                  if (!(error instanceof RefreshError)) throw error;
                  console.warn(`[codebuddy] Refresh failed: ${error.kind}`);
                  // Do not retry a potentially rotated refresh grant, or discard the
                  // upstream authentication error when renewal is not confirmed.
                }
              }
            }

            if (!response.ok) {
              // Preserve the upstream error and Retry-After for the host; never log its body.
              return response;
            }

            return normalizeSseResponse(response);
          },
        };
      },
      methods: [
        {
          label: "IOA 登录 (浏览器)",
          type: "oauth",
          async authorize() {
            const boundEnvironment = environment;
            const authState = await requestAuthState(boundEnvironment, AbortSignal.timeout(15_000));
            const expiresAt = Date.now() + 10 * 60 * 1000;
            return {
              url: authState.url,
              instructions: "请在浏览器中完成 IOA 登录",
              method: "auto" as const,
              async callback() {
                const tokenData = await pollForToken(
                  authState.state,
                  expiresAt,
                  AbortSignal.timeout(10 * 60 * 1000),
                  boundEnvironment,
                );
                if (!tokenData) return { type: "failed" as const };
                const next = grantState(tokenData, boundEnvironment);
                return { type: "success" as const, access: next.access, refresh: next.refresh, expires: next.expires };
              },
            };
          },
        },
      ],
    },
    async "chat.params"(input, output) {
      if (input.model.providerID !== PROVIDER_ID) return;
      output.options.baseURL = environment.serverUrl;
    },
  } satisfies Hooks;
};
