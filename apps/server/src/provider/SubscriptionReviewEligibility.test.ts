import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import { eligibleSubscriptionReview } from "./SubscriptionReviewEligibility.ts";

const provider = (driver: string, type: string): ServerProvider => ({
  instanceId: ProviderInstanceId.make(driver),
  driver: ProviderDriverKind.make(driver),
  enabled: true,
  installed: true,
  version: driver === "grok" ? "1.0.92" : "1.5.20",
  status: "ready",
  auth: {
    status: "authenticated",
    type,
    ...(driver === "codex" && type === "chatgpt" ? { codexPlanType: "plus" } : {}),
  },
  checkedAt: "2026-11-29T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
});

describe("native subscription-review eligibility", () => {
  it.each([
    ["claudeAgent", "Claude Pro"],
    ["claudeAgent", "claude-pro-subscription"],
    ["claudeAgent", "Claude Max"],
    ["claudeAgent", "Claude Max 5x"],
    ["claudeAgent", "Claude Max 20x"],
    ["claudeAgent", "Claude Team"],
    ["claudeAgent", "Claude Enterprise"],
    ["codex", "chatgpt"],
    ["antigravity", "oauth-personal"],
  ])("accepts a known local %s login", (driver, auth) => {
    expect(eligibleSubscriptionReview(provider(driver, auth), undefined, {})).toBe(true);
  });

  it.each([
    ["claudeAgent", "bedrock"],
    ["claudeAgent", "apiKey"],
    ["claudeAgent", "free"],
    ["claudeAgent", "Claude API"],
    ["claudeAgent", "Claude Free"],
    ["codex", "apiKey"],
    ["antigravity", "gemini-api-key"],
    ["antigravity", "agent-platform"],
    ["grok", "cached_token"],
  ])("rejects paid or unverified %s auth", (driver, auth) => {
    expect(eligibleSubscriptionReview(provider(driver, auth), undefined, {})).toBe(false);
  });

  it("requires a first-party Grok login and rejects ambient credential overrides", () => {
    const grok = provider("grok", "cached_token");
    const firstParty = { ...grok, auth: { ...grok.auth, grokPaidModelAccess: true as const } };
    expect(eligibleSubscriptionReview(firstParty, undefined, {})).toBe(true);
    expect(eligibleSubscriptionReview(firstParty, undefined, { XAI_API_KEY: "fixture" })).toBe(
      false,
    );
    expect(eligibleSubscriptionReview(firstParty, undefined, { GROK_AUTH: "fixture" })).toBe(false);
  });

  it("requires runtimes that can enforce read-only review", () => {
    const antigravity = provider("antigravity", "oauth-personal");
    expect(eligibleSubscriptionReview({ ...antigravity, version: "1.5.19" }, undefined, {})).toBe(
      false,
    );
    const grok = provider("grok", "cached_token");
    const auth = { ...grok.auth, grokPaidModelAccess: true as const };
    expect(eligibleSubscriptionReview({ ...grok, auth, version: "1.0.91" }, undefined, {})).toBe(
      false,
    );
  });

  it.each(["free", "unknown", "self_serve_business_usage_based", "enterprise_cbp_usage_based"])(
    "rejects a Codex login on a %s plan",
    (codexPlanType) => {
      const codex = provider("codex", "chatgpt");
      expect(
        eligibleSubscriptionReview(
          { ...codex, auth: { ...codex.auth, codexPlanType } },
          undefined,
          {},
        ),
      ).toBe(false);
    },
  );

  it.each(["gcpProject", "gcpLocation"])("rejects saved Antigravity %s routing", (field) => {
    const providerSnapshot = provider("antigravity", "oauth-personal");
    expect(
      eligibleSubscriptionReview(
        providerSnapshot,
        { driver: providerSnapshot.driver, config: { [field]: "saved-route" } },
        {},
      ),
    ).toBe(false);
  });

  it("rejects managed runtime and provider routing overrides despite an authenticated snapshot", () => {
    const codex = provider("codex", "chatgpt");
    expect(
      eligibleSubscriptionReview(
        { ...codex, auth: { ...codex.auth, endpoint: "https://gateway.example" } },
        undefined,
        {},
      ),
    ).toBe(false);
    expect(
      eligibleSubscriptionReview(
        codex,
        { driver: codex.driver, config: { setupMode: "managed" } },
        {},
      ),
    ).toBe(false);
    expect(
      eligibleSubscriptionReview(
        codex,
        { driver: codex.driver, config: { launchArgs: "--oss" } },
        {},
      ),
    ).toBe(false);
    expect(
      eligibleSubscriptionReview(codex, undefined, { OPENAI_BASE_URL: "https://gateway.example" }),
    ).toBe(false);
  });
});
