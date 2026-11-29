import type {
  ProviderDriverKind,
  ProviderInstanceConfig,
  ServerProvider,
} from "@t3tools/contracts";
import { grokSupportsRestrictedReview } from "@t3tools/provider-grok/server";
import { antigravitySupportsRestrictedReview } from "./acp/AntigravityAcpSupport.ts";

const overrideKeys: Readonly<Partial<Record<string, readonly string[]>>> = {
  claudeAgent: [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_CUSTOM_HEADERS",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CODE_USE_",
  ],
  codex: [
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "CODEX_API_KEY",
    "T3CODE_CODEX_LAUNCH_ARGS",
    "AZURE_OPENAI_API_KEY",
    "AZURE_OPENAI_ENDPOINT",
  ],
  antigravity: [
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "GOOGLE_GENAI_USE_VERTEXAI",
    "GOOGLE_CLOUD_PROJECT",
    "GOOGLE_CLOUD_LOCATION",
  ],
  grok: [
    "XAI_API_KEY",
    "GROK_API_KEY",
    "GROK_BASE_URL",
    "GROK_AUTH",
    "GROK_AUTH_PATH",
    "GROK_CONFIG",
    "GROK_CONFIG_PATH",
    "GROK_MANAGED_",
    "GROK_FORCE_LOGIN_TEAM_UUID",
    "GROK_DISABLE_API_KEY_AUTH",
  ],
};

const claudeSubscriptionTypes = new Set([
  "pro",
  "max",
  "maxplan",
  "max5",
  "max20",
  "team",
  "enterprise",
  "claudepro",
  "claudeprosubscription",
  "claudemaxsubscription",
  "claudemax5xsubscription",
  "claudemax20xsubscription",
  "claudeteamsubscription",
  "claudeenterprisesubscription",
]);

export function isClaudeSubscriptionType(type: string | undefined): boolean {
  return claudeSubscriptionTypes.has(type?.toLowerCase().replace(/[\s_-]+/g, "") ?? "");
}

// Business and enterprise accounts with unverified billing are ineligible.
const codexSubscriptionTypes = new Set([
  "go",
  "plus",
  "prolite",
  "pro",
  "promax",
  "self_serve_business_prolite",
]);

export function isCodexSubscriptionType(type: string | undefined): boolean {
  return type !== undefined && codexSubscriptionTypes.has(type);
}

export function supportsLocalSubscriptionReviews(platform: NodeJS.Platform): boolean {
  return platform === "darwin" || platform === "linux";
}

function isOverride(driver: string, name: string): boolean {
  const upper = name.toUpperCase();
  return (
    overrideKeys[driver]?.some((key) =>
      key.endsWith("_") ? upper.startsWith(key) : upper === key,
    ) ?? false
  );
}

export function hasSubscriptionReviewEnvironmentOverride(
  driver: ProviderDriverKind,
  environment: NodeJS.ProcessEnv,
): boolean {
  return Object.entries(environment).some(
    ([name, value]) => Boolean(value?.trim()) && isOverride(driver, name),
  );
}

export function eligibleSubscriptionReview(
  provider: ServerProvider,
  entry: ProviderInstanceConfig | undefined,
  environment: NodeJS.ProcessEnv,
): boolean {
  if (
    !provider.enabled ||
    !provider.installed ||
    provider.status !== "ready" ||
    provider.auth.status !== "authenticated" ||
    provider.auth.endpoint !== undefined ||
    provider.availability === "unavailable" ||
    (entry !== undefined && entry.driver !== provider.driver) ||
    entry?.environment?.some(({ name }) => isOverride(provider.driver, name)) ||
    hasSubscriptionReviewEnvironmentOverride(provider.driver, environment)
  ) {
    return false;
  }
  const config = entry?.config;
  if (
    config !== undefined &&
    (config === null || typeof config !== "object" || Array.isArray(config))
  ) {
    return false;
  }
  const fields = (config ?? {}) as Record<string, unknown>;
  if (
    fields.setupMode === "managed" ||
    (fields.launchArgs !== undefined && fields.launchArgs !== "")
  ) {
    return false;
  }
  switch (provider.driver) {
    case "claudeAgent":
      return isClaudeSubscriptionType(provider.auth.type);
    case "codex":
      return (
        provider.auth.type === "chatgpt" && isCodexSubscriptionType(provider.auth.codexPlanType)
      );
    case "antigravity":
      return (
        provider.auth.type === "oauth-personal" &&
        antigravitySupportsRestrictedReview(provider.version) &&
        (fields.authMethod === undefined || fields.authMethod === "oauth-personal") &&
        (fields.apiKey === undefined || fields.apiKey === "") &&
        (fields.gcpProject === undefined || fields.gcpProject === "") &&
        (fields.gcpLocation === undefined || fields.gcpLocation === "")
      );
    case "grok":
      return (
        provider.auth.type === "cached_token" &&
        provider.auth.grokPaidModelAccess === true &&
        grokSupportsRestrictedReview(provider.version)
      );
    default:
      return false;
  }
}
