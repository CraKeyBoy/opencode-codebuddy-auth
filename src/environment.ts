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

export function canKeepCatalog(error: unknown, previousKey: string | undefined, activeKey: string | undefined): boolean {
  return !!activeKey && activeKey === previousKey &&
    (error instanceof CatalogError ? error.retryable :
      error instanceof TypeError || (error instanceof DOMException && error.name === "TimeoutError"));
}
