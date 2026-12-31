# AGENTS.md

## Project

OpenCode plugin for CodeBuddy, with separate V1 and V2 adapters.

- `src/index.ts`: compatibility entry point.
- `src/v1.ts`: legacy adapter and shared model discovery/transport.
- `src/v2.ts`: V2 Integration, provider and session hooks; never fall back to V1 credentials.
- `src/environment.ts`: service origin, credential binding and catalog failure classification.
- `src/model-policy.ts`: model budget, reasoning and sampling mapping.
- `src/sse.ts`: streaming response normalization.
- `src/tui*.tsx`: version-specific sidebar adapters and shared rendering.

## Verification

Use Node 22 or 24:

```sh
npm ci --ignore-scripts
npm test
npm run build
npm run test:integration
npm pack --dry-run --ignore-scripts
```

Integration tests load the compiled V2 adapter and use synthetic credentials and a controlled host fixture. They are not live model tests. Never commit credentials, private client request traces, or proprietary npm/VSIX bundles. The workflow also checks OpenCode V2.7.0 SDK and OpenTUI 0.9.18 separately from the lockfile baseline.

## Invariants

- Preserve user model selection and host-owned Agent/tool behavior.
- Only send credentials to an explicitly trusted, matching service origin. No silent account fallback.
- Bind a discovered inventory to the connection that supplied it; do not retain it after account changes or authorization errors.
- Treat unverified upstream capabilities as unknown; do not claim protocol parity based on mocks.
- Do not bypass official authorization or extract private client credentials. Provider-level local CLI delegation is blocked until a supported mechanism is verified.
