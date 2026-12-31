export interface CodeBuddyEnvironment {
  serverUrl: string;
  domain: string;
}

// Fail closed rather than sending stored credentials to a project-controlled host.
export function resolveTrustedEnvironment(value: unknown = "https://copilot.tencent.com"): CodeBuddyEnvironment {
  if (typeof value !== "string") throw new Error("Invalid CodeBuddy baseURL");
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
      !["/", "/v2", "/v2/"].includes(url.pathname)) {
    throw new Error("CodeBuddy requires a trusted HTTPS baseURL");
  }
  if (url.origin === "https://copilot.tencent.com") return { serverUrl: url.origin, domain: "www.codebuddy.cn" };
  if (url.origin === "https://www.codebuddy.ai") return { serverUrl: url.origin, domain: "www.codebuddy.ai" };
  throw new Error("Untrusted CodeBuddy service origin");
}

export function assertCredentialOrigin(metadata: Record<string, unknown> | undefined, environment: CodeBuddyEnvironment) {
  if (metadata?.codebuddyOrigin !== environment.serverUrl) {
    throw new Error("CodeBuddy credential origin is missing or different; sign in for the selected environment");
  }
}

export function connectionKey(connection?: { type: "credential"; id: string } | { type: "env"; name: string }) {
  if (!connection) return undefined;
  return connection.type === "credential" ? "credential:" + connection.id : "env:" + connection.name;
}

export class CatalogError extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable: boolean) {
    super(message);
    this.name = "CatalogError";
    this.retryable = retryable;
  }
}

// Separate transport/body consumption from JSON syntax errors. A truncated
// HTTP body can fail while reading even after fetch has returned headers.
export async function readCatalogJson(response: Response, signal?: AbortSignal): Promise<unknown> {
  let body: string;
  try {
    signal?.throwIfAborted();
    body = await response.text();
    signal?.throwIfAborted();
  } catch (error) {
    if (signal?.aborted && signal.reason?.name !== "TimeoutError") throw error;
    throw new CatalogError("Model discovery body transport failed", true);
  }
  try {
    return JSON.parse(body);
  } catch {
    throw new CatalogError("Invalid model discovery JSON", false);
  }
}

export function canKeepCatalog(error: unknown, previousKey: string | undefined, activeKey: string | undefined): boolean {
  return !!activeKey && activeKey === previousKey &&
    (error instanceof CatalogError && error.retryable);
}
