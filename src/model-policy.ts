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

const FALLBACK_CONTEXT = 168000;
const FALLBACK_OUTPUT = 32000;

export function modelLimits(m: ModelPolicyInput): { context: number; input?: number; output: number } {
  const declaredInput = positiveInt(m.maxInputTokens) && m.maxInputTokens >= 2
    ? m.maxInputTokens : undefined;
  // CodeBuddy advertises an input bound, not a verified independent total
  // context window. Keep the existing conservative host context convention.
  // Never infer total capacity by adding input and output maxima.
  const maximum = declaredInput ?? FALLBACK_CONTEXT;
  const advertisedOutput = positiveInt(m.maxOutputTokens) ? m.maxOutputTokens : FALLBACK_OUTPUT;
  // An output at or above our context ceiling leaves no prompt budget.
  // This is a local safety cap, not a claim about upstream model capability.
  // Preserve all normal output limits and leave at least half the window for
  // input in the anomalous case.
  const output = advertisedOutput < maximum
    ? advertisedOutput
    : Math.min(FALLBACK_OUTPUT, Math.floor(maximum / 2));
  const requested = m.contextWindow?.defaultLength;
  const supported = m.contextWindow?.supportedLengths;
  const validDefault = positiveInt(requested) && requested <= maximum &&
    requested > output && (!Array.isArray(supported) || supported.includes(requested));
  const context = validDefault ? requested : maximum;
  return {
    context,
    ...(declaredInput !== undefined ? { input: context } : {}),
    output,
  };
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
