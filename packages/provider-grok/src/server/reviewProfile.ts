import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as AcpSchema from "effect-acp/compat";
import * as AcpErrors from "effect-acp/errors";

const BROKER_NAME = "review-snapshot";
const PROFILE_NAME = "t3-native-review";
const META_TOOLS = ["GrokBuild:search_tool", "GrokBuild:use_tool"];

const PROFILE = `---\n${JSON.stringify({
  name: PROFILE_NAME,
  description: "Read the review snapshot through the configured MCP tools.",
  injectDefaultTools: false,
  discoverSkills: false,
  inheritSkills: false,
  agentsMd: false,
  permissionMode: "dontAsk",
  mcpInheritance: "none",
  toolConfig: { tools: META_TOOLS.map((id) => ({ id })) },
  tools: META_TOOLS,
})}\n---\n`;

// Grok checks a resolved absolute path for file-backed use_tool inputs. Catalog search has no path.
const CONFIG = `[permission]
deny = ["Read(/**)", "Bash", "Edit", "Grep", "WebFetch", "WebSearch"]
allow = ["Read", "MCPTool(${BROKER_NAME}__read_file)", "MCPTool(${BROKER_NAME}__list_files)", "MCPTool(${BROKER_NAME}__search_files)"]

[managed_mcps]
enabled = false
gateway_tools_enabled = false

[features]
managed_config = false

[session]
load_envrc = false
`;

const InspectReport = Schema.Struct({
  grokVersion: Schema.String,
  configSources: Schema.Struct({
    layers: Schema.Array(
      Schema.Struct({ role: Schema.String, note: Schema.optionalKey(Schema.String) }),
    ),
  }),
  permissions: Schema.Struct({ managedSettingsActive: Schema.Boolean }),
  loginPolicy: Schema.Struct({ apiKeyAuthDisabled: Schema.Boolean }),
});

const AuthRecord = Schema.StructWithRest(
  Schema.Struct({ refresh_token: Schema.optionalKey(Schema.NullOr(Schema.String)) }),
  [Schema.Record(Schema.String, Schema.Json)],
);
const AuthStore = Schema.Record(Schema.String, AuthRecord);
const AuthRecordJson = Schema.fromJsonString(AuthRecord);
const AuthStoreJson = Schema.fromJsonString(AuthStore);
const HttpBroker = Schema.Struct({
  type: Schema.Literal("http"),
  name: Schema.Literal(BROKER_NAME),
  url: Schema.String,
  headers: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String })),
});

const decodeInspectReport = Schema.decodeEffect(Schema.fromJsonString(InspectReport));
const decodeAuthRecord = Schema.decodeEffect(AuthRecordJson);
const encodeAuthRecord = Schema.encodeEffect(AuthRecordJson);
const decodeAuthStore = Schema.decodeEffect(AuthStoreJson);
const encodeAuthStore = Schema.encodeEffect(AuthStoreJson);
const isHttpBrokerSchema = Schema.is(HttpBroker);
const isAcpTransportError = Schema.is(AcpErrors.AcpTransportError);

const withoutRefresh = ({ refresh_token: _refresh, ...record }: typeof AuthRecord.Type) => record;

interface GrokReviewInput {
  readonly command: string;
  readonly subscriptionReview?: true;
  readonly environment?: NodeJS.ProcessEnv | undefined;
  readonly mcpServers?: ReadonlyArray<AcpSchema.McpServer>;
  readonly acpMcpServers?: ReadonlyArray<AcpSchema.McpServer>;
  readonly httpMcpServers?: ReadonlyArray<AcpSchema.McpServer>;
}

const reviewLaunchError = (message: string) =>
  new AcpErrors.AcpTransportError({ detail: message, cause: message });

const isHttpBroker = (server: AcpSchema.McpServer) => {
  if (!isHttpBrokerSchema(server)) return false;
  const url = URL.parse(server.url);
  const header = server.headers?.[0];
  return (
    url !== null &&
    url.protocol === "http:" &&
    url.hostname === "127.0.0.1" &&
    url.port !== "" &&
    url.pathname === "/mcp" &&
    url.username === "" &&
    url.password === "" &&
    url.search === "" &&
    url.hash === "" &&
    server.headers.length === 1 &&
    header?.name.toLowerCase() === "authorization" &&
    /^Bearer [a-f0-9]{64}$/.test(header.value)
  );
};

export function grokSupportsRestrictedReview(version: string | null | undefined): boolean {
  const match = /^1\.(\d+)\.(\d+)$/.exec(version ?? "");
  return match !== null && (Number(match[1]) > 0 || Number(match[2]) >= 92);
}

// Grok Build's free tier excludes 4.7 Fast. https://docs.x.ai/developers/grok-4-7#fast-variant
const PAID_MODEL_ENTRY = /^[\t ]*[*-][\t ]+grok-4\.7-build-fast(?:[\t \r]|$)/im;

export function grokModelsConfirmPaidAccess(text: string): boolean {
  return (
    /^[\t ]*you are logged in with grok\.com\.?[\t \r]*$/im.test(text) &&
    PAID_MODEL_ENTRY.test(text)
  );
}

export const prepareGrokReviewSpawn = Effect.fn("GrokReview.prepareSpawn")(
  function* (input: GrokReviewInput) {
    const broker = input.mcpServers?.[0];
    const httpBroker = input.httpMcpServers?.[0];
    if (
      input.mcpServers?.length !== 1 ||
      broker === undefined ||
      !isHttpBroker(broker) ||
      (input.acpMcpServers?.length ?? 0) !== 0 ||
      (input.httpMcpServers !== undefined &&
        (input.httpMcpServers.length !== 1 || httpBroker !== broker))
    ) {
      return yield* reviewLaunchError(
        "Grok reviews require exactly one authenticated snapshot broker.",
      );
    }

    const platform = yield* HostProcess.Platform;
    if (platform !== "darwin" && platform !== "linux") {
      return yield* reviewLaunchError("Grok reviews require a macOS or Linux host.");
    }
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const environment = input.environment ?? (yield* HostProcess.Environment);
    if (
      environment.GROK_CONFIG?.trim() ||
      environment.GROK_CONFIG_PATH?.trim() ||
      environment.GROK_MANAGED_CONFIG_URL?.trim() ||
      environment.GROK_MANAGED_CONFIG_FAIL_CLOSED?.trim() ||
      environment.GROK_DISABLE_API_KEY_AUTH?.trim() ||
      environment.GROK_FORCE_LOGIN_TEAM_UUID?.trim()
    ) {
      return yield* reviewLaunchError(
        "The Grok review profile cannot run with managed config overrides.",
      );
    }
    const userHome = environment.HOME || (yield* HostProcess.HomeDirectory);
    const userGrokHome = environment.GROK_HOME || path.join(userHome, ".grok");
    const root = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-grok-review-" }),
    );
    const cwd = path.join(root, "workspace");
    yield* fs.makeDirectory(cwd, { mode: 0o700 });

    const baseEnv = {
      PATH: environment.PATH,
      LANG: environment.LANG,
      GROK_DISABLE_AUTOUPDATER: "1",
    };
    const command = input.command.includes("/") ? path.resolve(input.command) : input.command;
    const inspectOutput = yield* spawner
      .string(
        ChildProcess.make(command, ["inspect", "--json"], {
          cwd,
          env: { ...baseEnv, HOME: userHome, GROK_HOME: userGrokHome },
          extendEnv: false,
          stdin: "ignore",
          stderr: "ignore",
        }),
      )
      .pipe(Effect.timeout("10 seconds"));
    const inspect = yield* decodeInspectReport(inspectOutput);
    // The review relies on the CLI honoring the profile and the separate file input permission check.
    if (!grokSupportsRestrictedReview(inspect.grokVersion)) {
      return yield* reviewLaunchError(
        "Native Grok reviews require Grok Build 1.0.92 or newer (1.x).",
      );
    }
    if (
      inspect.permissions.managedSettingsActive ||
      inspect.loginPolicy.apiKeyAuthDisabled ||
      inspect.configSources.layers.some((layer) => layer.role !== "user" && layer.note !== "empty")
    ) {
      return yield* reviewLaunchError(
        "The Grok review profile cannot run with active managed settings.",
      );
    }

    const home = path.join(root, "home");
    const grokHome = path.join(home, ".grok");
    const profilePath = path.join(root, "profile.md");
    const authPath = path.join(grokHome, "auth.json");
    yield* fs.makeDirectory(grokHome, { recursive: true, mode: 0o700 });
    yield* fs.writeFileString(profilePath, PROFILE, { mode: 0o400 });
    yield* fs.writeFileString(path.join(grokHome, "config.toml"), CONFIG, { mode: 0o400 });

    const apiKey = environment.XAI_API_KEY?.trim();
    const inlineAuth = environment.GROK_AUTH?.trim();
    if (
      input.subscriptionReview &&
      (apiKey ||
        inlineAuth ||
        environment.GROK_AUTH_PATH?.trim() ||
        environment.GROK_API_KEY?.trim() ||
        environment.GROK_BASE_URL?.trim())
    ) {
      return yield* reviewLaunchError(
        "A Grok subscription review cannot use credential overrides.",
      );
    }
    let auth: string | undefined;
    // A second cache must never spend the live login's single-use refresh token.
    if (!apiKey && inlineAuth) {
      const record = yield* decodeAuthRecord(inlineAuth);
      auth = yield* encodeAuthRecord(withoutRefresh(record));
    }
    if (!apiKey && !inlineAuth) {
      const contents = yield* fs.readFileString(
        environment.GROK_AUTH_PATH || path.join(userGrokHome, "auth.json"),
      );
      const store = yield* decodeAuthStore(contents);
      const accessTokens = Object.fromEntries(
        Object.entries(store).map(([scope, record]) => [scope, withoutRefresh(record)]),
      );
      const privateCredentials = yield* encodeAuthStore(accessTokens);
      yield* fs.writeFileString(authPath, privateCredentials, { mode: 0o600 });
    }
    const env = {
      ...baseEnv,
      HOME: home,
      GROK_HOME: grokHome,
      GROK_AUTH_PATH: authPath,
      GROK_AUTH: auth,
      XAI_API_KEY: apiKey,
      GROK_AGENT: PROFILE_NAME,
      GROK_MANAGED_CONFIG: "0",
      GROK_MANAGED_MCPS_ENABLED: "0",
      GROK_MANAGED_MCP_GATEWAY_TOOLS_ENABLED: "0",
      GROK_OAUTH2_REFERRER: "t3code",
    };
    if (input.subscriptionReview) {
      const login = yield* spawnAndCollect(
        command,
        ChildProcess.make(command, ["models"], { cwd, env, extendEnv: false, stdin: "ignore" }),
      ).pipe(Effect.timeout("10 seconds"));
      if (login.code !== 0 || !grokModelsConfirmPaidAccess(login.stdout + "\n" + login.stderr)) {
        return yield* reviewLaunchError(
          "The private Grok profile could not confirm paid model access through grok.com.",
        );
      }
    }
    return {
      command,
      args: [
        "--sandbox",
        "strict",
        "--disable-web-search",
        "agent",
        "--no-leader",
        "--agent-profile",
        profilePath,
        "stdio",
      ],
      cwd,
      extendEnv: false,
      env,
    } satisfies AcpSessionRuntime.AcpSpawnInput;
  },
  Effect.mapError((cause) =>
    isAcpTransportError(cause)
      ? cause
      : reviewLaunchError(
          "Failed to prepare the private Grok review profile or verify managed policy.",
        ),
  ),
);
