import { createHash } from "node:crypto";
import { Plugin, Provider, Model, Credential, Integration } from "@opencode/plugin";
import type { Context } from "@opencode/plugin/promise/plugin";
import type { IntegrationEditor, IntegrationMethodRegistration } from "@opencode/plugin/promise/integration";
import type { SessionHttpRequest, SessionHttpResponse } from "@opencode/plugin/promise/session";
import { modelLimits, reasoningPolicy, samplingDefaults } from "./model-policy.js";
import { grantState, type TokenGrant } from "./auth-lifecycle.js";
import { resolveTrustedEnvironment, assertCredentialOrigin, connectionKey, canKeepCatalog } from "./environment.js";

export interface RemoteModelLike {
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
  reasoning?: {
    effort?: string;
    summary?: string;
    defaultEffort?: string;
    supportedEfforts?: string[];
    canDisableThinking?: boolean;
  } | null;
  credits?: string | null;
  descriptionZh?: string | null;
  badge?: { label?: string | null; color?: string | null } | null;
  hover?: { textZh?: string | null } | null;
}

export interface CodeBuddyShared {
  PROVIDER_ID: string;
  CONFIG: {
    serverUrl: string;
    chatCompletionsPath: string;
    domain: string;
    [key: string]: unknown;
  };
  resolveModel(inputModel?: string): string;
  buildAuthHeaders(
    accessToken: string,
    modelId?: string,
    environment?: CodeBuddyEnvironment,
    stableConversationId?: string,
  ): Record<string, string>;
  refreshAccessToken(
    refreshToken: string,
    environment?: CodeBuddyEnvironment,
    signal?: AbortSignal,
  ): Promise<TokenGrant | null | undefined>;
  requestAuthState(
    environment?: CodeBuddyEnvironment,
    signal?: AbortSignal,
  ): Promise<{ state: string; url: string }>;
  pollForToken(
    state: string,
    expiresAt: number,
    signal?: AbortSignal,
    environment?: CodeBuddyEnvironment,
  ): Promise<TokenGrant | null | undefined>;
  normalizeSseResponse(response: Response): Response;
  fetchRemoteModels(
    accessToken: string,
    environment?: CodeBuddyEnvironment,
    signal?: AbortSignal,
  ): Promise<RemoteModelLike[]>;
  formatCredits(credits?: string | null): string | undefined;
}

interface CodeBuddyEnvironment {
  serverUrl: string;
  domain: string;
}

type ConnectionInfo = NonNullable<
  Awaited<ReturnType<Context["integration"]["connection"]["active"]>>
>;

type V2Model = Omit<
  ReturnType<typeof Model.Info.default>,
  "name" | "capabilities" | "limit" | "variants"
> & {
  name: string;
  capabilities: { tools: boolean; input: string[]; output: string[] };
  limit: { context: number; input?: number; output: number };
  variants: Model.Variant[];
  settings?: Record<string, unknown>;
  body?: Record<string, unknown>;
  compatibility?: Model.Compatibility;
};

function toV2Model(m: RemoteModelLike, shared: CodeBuddyShared): V2Model {
  const info = Model.Info.default(
    Provider.ID.make(shared.PROVIDER_ID),
    Model.ID.make(m.id),
  ) as V2Model;
  const creditLabel = shared.formatCredits(m.credits);
  info.name = creditLabel ? `${m.name} (${creditLabel})` : m.name;
  info.limit = modelLimits(m);
  info.capabilities = {
    tools: m.supportsToolCall !== false,
    input: m.supportsImages ? ["text", "image"] : ["text"],
    output: ["text"],
  };
  const settings: Record<string, unknown> = samplingDefaults(m);
  const reasoning = reasoningPolicy(m);
  if (reasoning.effort) settings.reasoningEffort = reasoning.effort;
  if (reasoning.supported && m.reasoning?.summary) {
    info.body = { reasoning_summary: m.reasoning.summary };
  }
  info.variants = reasoning.variants.map((effort) => ({
    id: Model.VariantID.make(effort),
    settings: { reasoningEffort: effort },
  }));
  info.compatibility = {
    ...(reasoning.supported ? { reasoningField: "reasoning_content" } : {}),
    ...(reasoning.required ? { requireReasoning: true } : {}),
    supportsPromptCacheKey: true,
  };
  const badgeLabel = m.badge?.label?.trim();
  const hoverTextZh = m.hover?.textZh?.trim();
  const descriptionZh = m.descriptionZh?.trim();
  if (badgeLabel || hoverTextZh || descriptionZh) {
    const tui: Record<string, unknown> = { name: info.name };
    if (descriptionZh) tui.descriptionZh = descriptionZh;
    if (badgeLabel) {
      tui.badge = {
        label: badgeLabel,
        ...(m.badge?.color ? { color: m.badge.color } : {}),
      };
    }
    if (hoverTextZh) tui.hover = { textZh: hoverTextZh };
    settings.tui = tui;
  }
  if (Object.keys(settings).length > 0) info.settings = settings;
  return info;
}

async function resolveActiveCredential(
  ctx: Context,
  shared: CodeBuddyShared,
  environment: CodeBuddyEnvironment,
): Promise<{ token?: string; connection?: ConnectionInfo }> {
  const connection = await ctx.integration.connection.active(shared.PROVIDER_ID);
  if (!connection) return {};
  const credential = await ctx.integration.connection.resolve(connection);
  if (!credential || credential.type !== "oauth" || !credential.access) {
    throw new Error("CodeBuddy requires an active OAuth connection");
  }
  assertCredentialOrigin(credential.metadata, environment);
  return { token: credential.access, connection };
}

// Use the host connection identity, not the rotating token. Auxiliary model
// calls have their own affinity so title/compaction requests cannot replace
// the primary session's prefix. Never put raw host identifiers in the header.
function sessionConversationId(
  event: SessionHttpRequest,
  connection: ConnectionInfo | undefined,
  environment: CodeBuddyEnvironment,
): string | undefined {
  const key = connectionKey(connection);
  if (!key || typeof event.sessionID !== "string" || !event.sessionID) return undefined;
  return createHash("sha256").update(JSON.stringify([
    "codebuddy-session-v1", environment.serverUrl, environment.domain,
    key, event.sessionID, event.kind ?? "primary",
  ])).digest("hex").slice(0, 32);
}

function isProviderNotFound(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { _tag?: unknown; name?: unknown; status?: unknown; cause?: unknown };
  if (record._tag === "ProviderNotFoundError" || record.name === "ProviderNotFoundError" || record.status === 404) {
    return true;
  }
  return record.cause !== undefined && isProviderNotFound(record.cause);
}

function assertMatchingProviderBaseURL(configured: unknown, environment: CodeBuddyEnvironment) {
  if (configured !== undefined && resolveTrustedEnvironment(configured).serverUrl !== environment.serverUrl) {
    throw new Error("CodeBuddy provider baseURL must match plugins[].options.baseURL");
  }
}

export function createV2Definition(shared: CodeBuddyShared) {
  const providerID = Provider.ID.make(shared.PROVIDER_ID);

  return Plugin.define({
    id: "codebuddy-auth",
    async setup(ctx) {
      const environment = resolveTrustedEnvironment((ctx.options as Record<string, unknown>)?.baseURL);
      const lifecycle = new AbortController();
      const registrations: Array<{ dispose(): Promise<void> }> = [];
      let eventTask: Promise<void> | undefined;
      let modelRefresh: Promise<void> | undefined;
      const providerChecks = new Set<Promise<void>>();
      const cleanup = async () => {
        lifecycle.abort();
        await eventTask;
        // The host provider.get/reload API has no cancellation parameter.
        // Drain already-started operations before disposing registrations.
        await Promise.allSettled([...providerChecks, ...(modelRefresh ? [modelRefresh] : [])]);
        for (const registration of registrations.splice(0).reverse()) {
          try { await registration.dispose(); }
          catch { console.warn("[codebuddy] Plugin registration cleanup failed"); }
        }
      };

      const source: {
        models: V2Model[];
        connection?: ConnectionInfo;
      } = { models: [] };

      // OpenCode v2.7.0 runs the config provider transform after external plugin transforms,
      // so editor.get() in provider.transform cannot see providers.codebuddy.settings.baseURL.
      const assertProviderEnvironment = async () => {
        if (typeof ctx.provider.get !== "function") return;
        let current: Awaited<ReturnType<Context["provider"]["get"]>>;
        try {
          current = await ctx.provider.get({ providerID: shared.PROVIDER_ID });
        } catch (error) {
          if (isProviderNotFound(error)) return;
          throw error;
        }
        assertMatchingProviderBaseURL(current?.data?.settings?.baseURL, environment);
      };

      try {
        // 1. OAuth integration (IOA browser login + refresh)
        registrations.push(await ctx.integration.transform((editor: IntegrationEditor) => {
          const registration: IntegrationMethodRegistration = {
            integrationID: shared.PROVIDER_ID,
            method: {
              id: "ioa",
              type: "oauth",
              label: "IOA 登录 (浏览器)",
            },
            async authorize() {
              await assertProviderEnvironment();
              const expiresAt = Date.now() + 10 * 60 * 1000;
              const signal = AbortSignal.any([lifecycle.signal, AbortSignal.timeout(10 * 60 * 1000)]);
              const authState = await shared.requestAuthState(environment, signal);
              return {
                url: authState.url,
                instructions: "请在浏览器中完成 IOA 登录",
                expiresAt,
                mode: "auto" as const,
                callback: (async () => {
                  const tokenData = await shared.pollForToken(
                    authState.state,
                    expiresAt,
                    signal,
                    environment,
                  );
                  if (!tokenData) throw new Error("IOA 登录超时或失败");
                  return {
                    type: "oauth" as const,
                    methodID: Integration.MethodID.make("ioa"),
                    ...grantState(tokenData, environment),
                  } satisfies Credential.OAuth;
                })(),
              };
            },
            async refresh(credential: Credential.OAuth) {
              assertCredentialOrigin(credential.metadata, environment);
              if (!credential.refresh) throw new Error("CodeBuddy credential cannot be refreshed; sign in again");
              const refreshExpiresAt = credential.metadata?.refreshExpiresAt;
              if (typeof refreshExpiresAt === "number" && Number.isSafeInteger(refreshExpiresAt) &&
                  refreshExpiresAt > 0 && refreshExpiresAt <= Date.now()) {
                throw new Error("CodeBuddy refresh token expired; sign in again");
              }
              const refreshed = await shared.refreshAccessToken(
                credential.refresh,
                environment,
                // Do not cancel a rotating grant on plugin teardown. V2.7 owns
                // the durable refresh lock and persists late responses.
                AbortSignal.timeout(120_000),
              );
              if (!refreshed?.accessToken) {
                throw new Error("Token 刷新失败，请重新登录");
              }
              return {
                type: "oauth" as const,
                methodID: credential.methodID as Credential.OAuth["methodID"],
                ...grantState(refreshed, environment, credential),
              } satisfies Credential.OAuth;
            },
          };
          editor.method.update(registration);
        }));

        // 2. Provider + dynamic models via /v3/config
        let refreshPending = false;
        const loadModels = (): Promise<void> => {
          if (lifecycle.signal.aborted) return Promise.resolve();
          if (modelRefresh) {
            refreshPending = true;
            return modelRefresh;
          }
          modelRefresh = (async () => {
            do {
              refreshPending = false;
              let active: Awaited<ReturnType<typeof resolveActiveCredential>> = {};
              let remote: RemoteModelLike[] = [];
              try {
                await assertProviderEnvironment();
                active = await resolveActiveCredential(ctx, shared, environment);
                if (active.token) remote = await shared.fetchRemoteModels(
                  active.token, environment,
                  AbortSignal.any([lifecycle.signal, AbortSignal.timeout(5_000)]),
                );
              } catch (error) {
                if (lifecycle.signal.aborted) return;
                if (canKeepCatalog(error, connectionKey(source.connection), connectionKey(active.connection))) {
                  console.warn("[codebuddy] Model discovery temporarily unavailable; retaining current inventory");
                  continue;
                }
                active = {};
                remote = [];
                const detail = error instanceof Error && error.message.includes("baseURL")
                  ? error.message
                  : "check authentication and configuration";
                console.warn(`[codebuddy] Model discovery unavailable; ${detail}`);
              }
              if (lifecycle.signal.aborted) return;
              const current = await ctx.integration.connection.active(shared.PROVIDER_ID);
              if (lifecycle.signal.aborted) return;
              if (active.connection && connectionKey(active.connection) !== connectionKey(current)) {
                refreshPending = true;
                continue;
              }
              // Prepare the complete snapshot before changing its account association.
              // A malformed remote model must not bind the previous inventory to a new account.
              let models: V2Model[];
              try {
                models = remote.map(m => toV2Model(m, shared));
              } catch {
                models = [];
                active = {};
                console.warn("[codebuddy] Invalid model metadata; clearing inventory");
              }
              source.models = models;
              source.connection = active.connection;
              await ctx.provider.reload();
            } while (refreshPending && !lifecycle.signal.aborted);
          })().finally(() => { modelRefresh = undefined; });
          return modelRefresh;
        };

        registrations.push(await ctx.provider.transform((editor) => {
          const existing = editor.get(shared.PROVIDER_ID);
          assertMatchingProviderBaseURL(existing?.provider.settings?.baseURL, environment);
          // Replace the source definition atomically, including its credential connection.
          // OpenCode applies explicit model overlays later in its model registry.
          editor.add({
            info: {
              ...(existing?.provider ?? Provider.Info.empty(providerID)),
              name: existing?.provider.name || "CodeBuddy",
              activation: existing?.provider.activation ?? "auto",
              integrationID: Integration.ID.make(shared.PROVIDER_ID),
              package: existing?.provider.package || "@opencode/ai/providers/openai-compatible",
              settings: { ...existing?.provider.settings, baseURL: `${environment.serverUrl}/v2` },
            },
            models: source.models,
            ...(source.connection ? { sourceConnection: source.connection } : {}),
          });
        }));

        eventTask = (async () => {
          for await (const event of ctx.event.subscribe({ signal: lifecycle.signal })) {
            if (event.location && event.location.directory !== ctx.location.directory) continue;
            // LocationPublicRef in older SDKs does not always expose a workspace ID.
            if (event.location && "workspaceID" in event.location && "workspaceID" in ctx.location &&
                event.location.workspaceID !== ctx.location.workspaceID) continue;
            if (event.type === "provider.updated") {
              const task = (async () => {
                if (lifecycle.signal.aborted) return;
                try {
                  await assertProviderEnvironment();
                } catch {
                  if (lifecycle.signal.aborted) return;
                  console.warn("[codebuddy] Provider environment check failed");
                  if (source.models.length > 0 || source.connection) {
                    source.models = [];
                    source.connection = undefined;
                    await ctx.provider.reload();
                  }
                }
              })().catch(() => {
                if (!lifecycle.signal.aborted) console.warn("[codebuddy] Provider registry refresh failed");
              });
              providerChecks.add(task);
              void task.then(() => providerChecks.delete(task));
              continue;
            }
            if (!["integration.updated", "credential.updated", "credential.switched"].includes(event.type)) continue;
            void loadModels().catch(() => {
              if (!lifecycle.signal.aborted) console.warn("[codebuddy] Model registry refresh failed");
            });
          }
        })().catch(() => {
          if (!lifecycle.signal.aborted) console.warn("[codebuddy] Integration event subscription failed");
        });

        await loadModels();

        // 3. Session hooks: auth headers + endpoint rewrite + SSE normalization
        const scope = { providerID: shared.PROVIDER_ID };

        registrations.push(await ctx.session.hook(
          "http.request",
          async (event: SessionHttpRequest) => {
            const url = new URL(event.request.url);
            if (!url.pathname.includes("/chat/completions")) return;
            const body = await event.request.clone().text();
            if (!body) throw new Error("CodeBuddy request body is empty");
            let parsed: Record<string, unknown>;
            try {
              parsed = JSON.parse(body) as Record<string, unknown>;
            } catch {
              throw new Error("CodeBuddy request body is not valid JSON");
            }
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
              throw new Error("CodeBuddy request body must be a JSON object");
            }
            const model = typeof parsed.model === "string" ? parsed.model : undefined;
            if (!model) throw new Error("无法确定 CodeBuddy 模型，请在请求中指定 model");
            await assertProviderEnvironment();
            const active = await resolveActiveCredential(ctx, shared, environment);
            if (connectionKey(source.connection) !== connectionKey(active.connection)) {
              throw new Error("CodeBuddy connection changed; retry after model discovery");
            }
            event.request.signal.throwIfAborted();
            if (!active.token) throw new Error("缺少 CodeBuddy access token，请重新登录");
            parsed.model = model;
            parsed.stream = parsed.stream ?? true;
            const headers = new Headers(event.request.headers);
            // Re-serializing the JSON body or rewriting the URL invalidates framing headers.
            headers.delete("content-length");
            headers.delete("content-encoding");
            headers.delete("transfer-encoding");
            headers.delete("host");
            for (const [key, value] of Object.entries(
              shared.buildAuthHeaders(
                active.token, model, environment,
                sessionConversationId(event, active.connection, environment),
              ),
            )) {
              headers.set(key, value);
            }
            const target = `${environment.serverUrl}${shared.CONFIG.chatCompletionsPath}`;
            event.request = new Request(target, {
              method: event.request.method,
              headers,
              body: JSON.stringify(parsed),
              signal: event.request.signal,
              cache: event.request.cache,
              credentials: event.request.credentials,
              integrity: event.request.integrity,
              keepalive: event.request.keepalive,
              mode: event.request.mode,
              redirect: "error",
              referrer: event.request.referrer,
              referrerPolicy: event.request.referrerPolicy,
            });
          },
          scope,
        ));

        registrations.push(await ctx.session.hook(
          "http.response",
          async (event: SessionHttpResponse) => {
            if (!event.response.ok || !event.request.url.includes("/chat/completions")) return;
            event.response = shared.normalizeSseResponse(event.response);
          },
          scope,
        ));

        return cleanup;
      } catch (error) {
        await cleanup();
        throw error;
      }
    },
  });
}
