// Provider-neutral model metadata validation. No credentials or network access.
export interface ModelPolicyInput {
  maxInputTokens?: number;
  maxOutputTokens?: number;
  contextWindow?: { supportedLengths?: number[]; defaultLength?: number } | null;
  supportsReasoning?: boolean;
  onlyReasoning?: boolean;
  reasoning?: {
    effort?: string;
    defaultEffort?: string;
    supportedEfforts?: string[];
    canDisableThinking?: boolean;
  } | null;
  temperature?: number;
  top_p?: number;
}

const positiveInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

export function modelLimits(m: ModelPolicyInput) {
  const maximum = positiveInt(m.maxInputTokens) ? m.maxInputTokens : 168000;
  const output = positiveInt(m.maxOutputTokens) ? m.maxOutputTokens : 32000;
  const requested = m.contextWindow?.defaultLength;
  const supported = m.contextWindow?.supportedLengths;
  // Keep the existing OpenCode context convention until the upstream input/total
  // contract is verified. An advertised default may narrow, but never expand it.
  const validDefault = positiveInt(requested) && requested <= maximum &&
    requested > output && (!Array.isArray(supported) || supported.includes(requested));
  return { context: validDefault ? requested : maximum, output };
}

export function reasoningPolicy(m: ModelPolicyInput) {
  const raw = m.reasoning;
  const efforts = Array.from(new Set(
    (Array.isArray(raw?.supportedEfforts) ? raw.supportedEfforts : [])
      .filter((value): value is string => typeof value === "string")
      .map(value => value.trim()).filter(value => value && value !== "none"),
  ));
  const supported = !!(m.supportsReasoning || m.onlyReasoning || efforts.length);
  const required = supported && (m.onlyReasoning === true || raw?.canDisableThinking === false);
  // Only advertise a disabling variant if the service explicitly declares it.
  const canDisable = supported && !required && raw?.canDisableThinking === true;
  const candidates = [raw?.effort, raw?.defaultEffort].filter(
    (value): value is string => typeof value === "string" && !!value.trim(),
  ).map(value => value.trim());
  const effort = supported ? candidates.find(value =>
    (value === "none" ? canDisable : !efforts.length || efforts.includes(value)),
  ) ?? efforts[0] : undefined;
  return {
    supported, required, effort,
    variants: supported ? [...(canDisable ? ["none"] : []), ...efforts] : [],
  };
}

export function samplingDefaults(m: ModelPolicyInput): Record<string, number> {
  const result: Record<string, number> = {};
  if (typeof m.temperature === "number" && Number.isFinite(m.temperature) &&
      m.temperature >= 0 && m.temperature <= 2) result.temperature = m.temperature;
  if (typeof m.top_p === "number" && Number.isFinite(m.top_p) &&
      m.top_p >= 0 && m.top_p <= 1) result.topP = m.top_p;
  return result;
}
