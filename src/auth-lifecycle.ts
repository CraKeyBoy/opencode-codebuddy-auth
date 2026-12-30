import { resolveTrustedEnvironment, type CodeBuddyEnvironment } from "./environment.js";

export interface TokenGrant {
  accessToken: string;
  refreshToken?: string;
  expiresIn?: number;
  expiresAt?: number;
  refreshExpiresIn?: number;
  refreshExpiresAt?: number;
}

export type RefreshFailure = "rejected" | "forbidden" | "rate_limit" | "server" | "transport" | "protocol" | "cancelled";

export class RefreshError extends Error {
  readonly kind: RefreshFailure;
  readonly status?: number;
  constructor(kind: RefreshFailure, status?: number) {
    super(`CodeBuddy token refresh failed: ${kind}${status === undefined ? "" : ` (HTTP ${status})`}`);
    this.name = "RefreshError";
    this.kind = kind;
    this.status = status;
  }
}

const positive = (x: unknown): x is number =>
  typeof x === "number" && Number.isFinite(x) && x > 0;
const nonempty = (x: unknown): x is string =>
  typeof x === "string" && x.trim().length > 0;

export function parseTokenGrant(value: unknown): TokenGrant | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const record = value as Record<string, unknown>;
  if (!nonempty(record.accessToken)) return;
  const grant: TokenGrant = { accessToken: record.accessToken };
  if (nonempty(record.refreshToken)) grant.refreshToken = record.refreshToken;
  for (const key of ["expiresIn", "expiresAt", "refreshExpiresIn", "refreshExpiresAt"] as const) {
    if (positive(record[key])) grant[key] = record[key];
  }
  // A returned domain is descriptive server metadata, never a transport target.
  return grant;
}

const UNKNOWN_LIFETIME_SCHEDULE_MS = 30 * 60 * 1000;

function deadline(absolute: number | undefined, seconds: number | undefined, now: number) {
  const candidates = [
    absolute,
    positive(seconds) ? now + seconds * 1000 : undefined,
  ].filter((value): value is number =>
    typeof value === "number" && Number.isSafeInteger(Math.floor(value)) && value > 0);
  return candidates.length ? Math.floor(Math.min(...candidates)) : undefined;
}

// A missing lifetime is not proof that the token is valid for a day. Use a
// conservative refresh scheduling hint compatible with both V2.0.16 and V2.7.0.
export function grantState(
  grant: TokenGrant,
  environment: CodeBuddyEnvironment,
  previous?: { refresh: string; metadata?: Record<string, unknown> },
  now = Date.now(),
) {
  const refresh = grant.refreshToken ?? previous?.refresh ?? "";
  const accessDeadline = deadline(grant.expiresAt, grant.expiresIn, now);
  const metadata: Record<string, unknown> = {
    ...previous?.metadata,
    codebuddyOrigin: environment.serverUrl,
    codebuddyDomain: environment.domain,
    accessExpiryEstimated: accessDeadline === undefined,
  };
  delete metadata.refreshExpiresAt;
  const refreshDeadline = deadline(grant.refreshExpiresAt, grant.refreshExpiresIn, now);
  if (refreshDeadline !== undefined) metadata.refreshExpiresAt = refreshDeadline;
  else if (refresh && refresh === previous?.refresh && positive(previous.metadata?.refreshExpiresAt)) {
    metadata.refreshExpiresAt = previous.metadata.refreshExpiresAt;
  }
  return {
    access: grant.accessToken,
    refresh,
    expires: accessDeadline ?? now + UNKNOWN_LIFETIME_SCHEDULE_MS,
    metadata,
  };
}

export function authHeaders(environment: CodeBuddyEnvironment): Record<string, string> {
  const trusted = resolveTrustedEnvironment(environment.serverUrl);
  if (trusted.serverUrl !== environment.serverUrl || trusted.domain !== environment.domain) {
    throw new Error("CodeBuddy environment/domain mismatch");
  }
  return { "X-Domain": trusted.domain };
}

function statusKind(status: number): RefreshFailure {
  if (status === 401) return "rejected";
  if (status === 403) return "forbidden";
  if (status === 429) return "rate_limit";
  if (status >= 500) return "server";
  return "protocol";
}

// Preserve the adapter's existing refresh transport contract. In particular,
// do not derive a URL from the session's returned domain or follow redirects.
// A lost refresh response may have already rotated the grant; never retry here.
export async function requestTokenRefresh(
  refreshToken: string,
  environment: CodeBuddyEnvironment,
  signal?: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<TokenGrant> {
  if (!nonempty(refreshToken)) throw new RefreshError("rejected");
  const headers = authHeaders(environment);
  let response: Response;
  try {
    signal?.throwIfAborted();
    response = await fetcher(
      `${environment.serverUrl}/v2/plugin/auth/token/refresh`,
      {
        method: "POST",
        headers: {
          ...headers,
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: `Bearer ${refreshToken}`,
        },
        signal,
        redirect: "error",
      },
    );
  } catch {
    throw new RefreshError(signal?.aborted && signal.reason?.name !== "TimeoutError" ? "cancelled" : "transport");
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new RefreshError(statusKind(response.status), response.status);
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new RefreshError(signal?.aborted ? "transport" : "protocol");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new RefreshError("protocol");
  const record = body as Record<string, unknown>;
  const grant = record.code === 0 ? parseTokenGrant(record.data) : undefined;
  if (!grant) throw new RefreshError("protocol");
  return grant;
}

// Old host versions can invoke the callback concurrently. Coalesce only
// identical in-flight grants; the modern V2 host additionally owns persistence
// and its cross-process lock. Do not retain refresh tokens after completion.
export function createRefreshSingleFlight(
  run: (token: string, environment: CodeBuddyEnvironment, signal?: AbortSignal) => Promise<TokenGrant>,
) {
  const pending = new Map<string, Promise<TokenGrant>>();
  return (token: string, environment: CodeBuddyEnvironment, signal?: AbortSignal): Promise<TokenGrant> => {
    const key = JSON.stringify([environment.serverUrl, environment.domain, token]);
    const existing = pending.get(key);
    if (existing) return existing;
    const operation = Promise.resolve().then(() => run(token, environment, signal)).finally(() => {
      pending.delete(key);
    });
    pending.set(key, operation);
    return operation;
  };
}
