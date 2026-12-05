import * as Effect from "effect/Effect";
import * as Duration from "effect/Duration";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { DiffContextLines, TrimmedNonEmptyString, TrimmedString } from "./baseSchemas.ts";
import { DEFAULT_GIT_TEXT_GENERATION_MODEL, ProviderOptionSelections } from "./model.ts";
import { CODE_REVIEW_PROMPT_MAX_LENGTH, ModelSelection } from "./orchestration.ts";
import { ReviewDiffToolId } from "./review.ts";
import {
  ProviderDriverKind,
  ProviderInstanceConfig,
  ProviderInstanceId,
} from "./providerInstance.ts";

// ── Client Settings (local-only) ───────────────────────────────

export const TimestampFormat = Schema.Literals(["locale", "12-hour", "24-hour"]);
export type TimestampFormat = typeof TimestampFormat.Type;
export const DEFAULT_TIMESTAMP_FORMAT: TimestampFormat = "locale";

export const UsagePercentageDisplay = Schema.Literals(["used", "remaining"]);
export type UsagePercentageDisplay = typeof UsagePercentageDisplay.Type;
export const DEFAULT_USAGE_PERCENTAGE_DISPLAY: UsagePercentageDisplay = "remaining";

export const StatusBarUsageMode = Schema.Literals(["detailed", "compact"]);
export type StatusBarUsageMode = typeof StatusBarUsageMode.Type;
export const DEFAULT_STATUS_BAR_USAGE_MODE: StatusBarUsageMode = "detailed";

export const StatusBarItem = Schema.Literals(["claude", "codex", "antigravity", "resource-usage"]);
export type StatusBarItem = typeof StatusBarItem.Type;
export const DEFAULT_STATUS_BAR_ITEMS: readonly StatusBarItem[] = [
  "claude",
  "codex",
  "resource-usage",
];

/** Where a clicked web link opens: the integrated browser or the system browser. */
export const BrowserLinkTarget = Schema.Literals(["app", "system"]);
export type BrowserLinkTarget = typeof BrowserLinkTarget.Type;
export const DEFAULT_BROWSER_LINK_TARGET: BrowserLinkTarget = "app";

export const SidebarProjectSortOrder = Schema.Literals(["updated_at", "created_at", "manual"]);
export type SidebarProjectSortOrder = typeof SidebarProjectSortOrder.Type;
export const DEFAULT_SIDEBAR_PROJECT_SORT_ORDER: SidebarProjectSortOrder = "updated_at";

/** The Repositories view's group order; it has no manual ordering. */
export const SidebarRepositorySortOrder = Schema.Literals(["name", "updated_at", "created_at"]);
export type SidebarRepositorySortOrder = typeof SidebarRepositorySortOrder.Type;
export const DEFAULT_SIDEBAR_REPOSITORY_SORT_ORDER: SidebarRepositorySortOrder = "name";

export const SidebarThreadSortOrder = Schema.Literals(["updated_at", "created_at"]);
export type SidebarThreadSortOrder = typeof SidebarThreadSortOrder.Type;
export const DEFAULT_SIDEBAR_THREAD_SORT_ORDER: SidebarThreadSortOrder = "updated_at";

export const SidebarProjectGroupingMode = Schema.Literals([
  "repository",
  "repository_path",
  "separate",
]);
export type SidebarProjectGroupingMode = typeof SidebarProjectGroupingMode.Type;
export const DEFAULT_SIDEBAR_PROJECT_GROUPING_MODE: SidebarProjectGroupingMode = "repository";
export const MIN_SIDEBAR_THREAD_PREVIEW_COUNT = 1;
export const MAX_SIDEBAR_THREAD_PREVIEW_COUNT = 15;
export const SidebarThreadPreviewCount = Schema.Int.check(
  Schema.isBetween({
    minimum: MIN_SIDEBAR_THREAD_PREVIEW_COUNT,
    maximum: MAX_SIDEBAR_THREAD_PREVIEW_COUNT,
  }),
);
export type SidebarThreadPreviewCount = typeof SidebarThreadPreviewCount.Type;
export const DEFAULT_SIDEBAR_THREAD_PREVIEW_COUNT: SidebarThreadPreviewCount = 6;

export const TERMINAL_CUSTOM_FONT_FAMILY_MAX_LENGTH = 128;

export const TerminalCustomFontFamily = TrimmedNonEmptyString.check(
  Schema.isMaxLength(TERMINAL_CUSTOM_FONT_FAMILY_MAX_LENGTH),
  Schema.isPattern(/^[^,\p{Cc}]+$/u),
);

const TerminalFontPreferenceValue = Schema.Union([
  Schema.Struct({ mode: Schema.Literal("bundled") }),
  Schema.Struct({ mode: Schema.Literal("system") }),
  Schema.Struct({
    mode: Schema.Literal("custom"),
    family: TerminalCustomFontFamily,
  }),
]);

export type TerminalFontPreference = typeof TerminalFontPreferenceValue.Type;

export const BUNDLED_TERMINAL_FONT_PREFERENCE = {
  mode: "bundled",
} as const satisfies TerminalFontPreference;

export const TerminalFontPreference = TerminalFontPreferenceValue.pipe(
  Schema.catchDecoding(() => Effect.succeedSome(BUNDLED_TERMINAL_FONT_PREFERENCE)),
  Schema.withDecodingDefault(Effect.succeed(BUNDLED_TERMINAL_FONT_PREFERENCE)),
);

/**
 * Which theme the embedded terminal surface renders with.
 *
 * Full-screen provider TUIs (Codex most visibly) paint their own dark surfaces
 * with hardcoded 256-colour indices and never query the terminal for its
 * colours, so a light terminal shows their panels as dark blocks. Following
 * the app by default keeps terminal surfaces visually consistent, while the
 * explicit dark preference lets users who run those TUIs render them as
 * designed. `app` tracks the resolved app theme.
 */
export const TerminalThemePreferenceValue = Schema.Literals(["app", "dark", "light"]);
export type TerminalThemePreference = typeof TerminalThemePreferenceValue.Type;

export const DEFAULT_TERMINAL_THEME_PREFERENCE: TerminalThemePreference = "app";

export const TerminalThemePreference = TerminalThemePreferenceValue.pipe(
  Schema.catchDecoding(() => Effect.succeedSome(DEFAULT_TERMINAL_THEME_PREFERENCE)),
  Schema.withDecodingDefault(Effect.succeed(DEFAULT_TERMINAL_THEME_PREFERENCE)),
);

/** The Diff panel's view: the stacked patch (Changes) or one file side by side (Compare). */
export const DiffViewMode = Schema.Literals(["changes", "compare"]);
export type DiffViewMode = typeof DiffViewMode.Type;
export const DEFAULT_DIFF_VIEW_MODE: DiffViewMode = "changes";

/** How Changes lays out each file. */
export const DiffRenderMode = Schema.Literals(["stacked", "split"]);
export type DiffRenderMode = typeof DiffRenderMode.Type;
export const DEFAULT_DIFF_RENDER_MODE: DiffRenderMode = "stacked";

/** Compare's line filter: every line, or the changes with their context lines. */
export const DiffCompareLines = Schema.Literals(["all", "changes"]);
export type DiffCompareLines = typeof DiffCompareLines.Type;
export const DEFAULT_DIFF_COMPARE_LINES: DiffCompareLines = "all";
export const DEFAULT_DIFF_COMPARE_CONTEXT_LINES = 3;

export const ClientSettingsSchema = Schema.Struct({
  activityDockAlwaysVisible: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  autoOpenPlanSidebar: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  browserLinkTarget: BrowserLinkTarget.pipe(
    Schema.catchDecoding(() => Effect.succeedSome(DEFAULT_BROWSER_LINK_TARGET)),
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_BROWSER_LINK_TARGET)),
  ),
  confirmThreadArchive: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  confirmThreadDelete: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  dismissedProviderUpdateNotificationKeys: Schema.Array(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  diffIgnoreWhitespace: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  diffCompareContextLines: DiffContextLines.pipe(
    Schema.catchDecoding(() => Effect.succeedSome(DEFAULT_DIFF_COMPARE_CONTEXT_LINES)),
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_DIFF_COMPARE_CONTEXT_LINES)),
  ),
  diffCompareLines: DiffCompareLines.pipe(
    Schema.catchDecoding(() => Effect.succeedSome(DEFAULT_DIFF_COMPARE_LINES)),
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_DIFF_COMPARE_LINES)),
  ),
  diffRenderMode: DiffRenderMode.pipe(
    Schema.catchDecoding(() => Effect.succeedSome(DEFAULT_DIFF_RENDER_MODE)),
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_DIFF_RENDER_MODE)),
  ),
  /** The diff app last chosen in **Open with**; the default after the one Git is set to use. */
  diffToolLastChoice: Schema.NullOr(ReviewDiffToolId).pipe(
    Schema.catchDecoding(() => Effect.succeedSome(null)),
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  diffViewMode: DiffViewMode.pipe(
    Schema.catchDecoding(() => Effect.succeedSome(DEFAULT_DIFF_VIEW_MODE)),
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_DIFF_VIEW_MODE)),
  ),
  // Model favorites. Historically keyed by provider kind, now
  // widened to `ProviderInstanceId` so users can favorite a specific model
  // on a custom provider instance (e.g. "Codex Personal · gpt-5") without
  // the UI collapsing it into the same bucket as the default Codex. The
  // widening is backward-compatible by construction: prior provider-kind
  // strings satisfy the `ProviderInstanceId` slug schema, so previously
  // persisted favorites decode unchanged and continue to point at the
  // default instance for their kind (because `defaultInstanceIdForDriver(kind)`
  // uses the same slug). The field name is kept as `provider` for storage
  // stability; new call sites should treat the value as an instance id.
  favorites: Schema.Array(
    Schema.Struct({
      provider: ProviderInstanceId,
      model: TrimmedNonEmptyString,
    }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  providerModelPreferences: Schema.Record(
    ProviderInstanceId,
    Schema.Struct({
      hiddenModels: Schema.Array(Schema.String).pipe(
        Schema.withDecodingDefault(Effect.succeed([])),
      ),
      modelOrder: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
    }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  pullRequestsEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /** Shows the Pipelines button on projects and repositories. */
  pipelinesEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  sidebarProjectGroupingMode: SidebarProjectGroupingMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_PROJECT_GROUPING_MODE)),
  ),
  sidebarProjectGroupingOverrides: Schema.Record(
    TrimmedNonEmptyString,
    SidebarProjectGroupingMode,
  ).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  sidebarProjectSortOrder: SidebarProjectSortOrder.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_PROJECT_SORT_ORDER)),
  ),
  sidebarRepositorySortOrder: SidebarRepositorySortOrder.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_REPOSITORY_SORT_ORDER)),
  ),
  sidebarThreadSortOrder: SidebarThreadSortOrder.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_THREAD_SORT_ORDER)),
  ),
  sidebarThreadPreviewCount: SidebarThreadPreviewCount.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_THREAD_PREVIEW_COUNT)),
  ),
  statusBarItems: Schema.Array(StatusBarItem).pipe(
    Schema.catchDecoding(() => Effect.succeedSome(DEFAULT_STATUS_BAR_ITEMS)),
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_STATUS_BAR_ITEMS)),
  ),
  statusBarUsageMode: StatusBarUsageMode.pipe(
    Schema.catchDecoding(() => Effect.succeedSome(DEFAULT_STATUS_BAR_USAGE_MODE)),
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_STATUS_BAR_USAGE_MODE)),
  ),
  timestampFormat: TimestampFormat.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_TIMESTAMP_FORMAT)),
  ),
  terminalFontPreference: TerminalFontPreference,
  terminalThemePreference: TerminalThemePreference,
  usagePercentageDisplay: UsagePercentageDisplay.pipe(
    Schema.catchDecoding(() => Effect.succeedSome(DEFAULT_USAGE_PERCENTAGE_DISPLAY)),
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_USAGE_PERCENTAGE_DISPLAY)),
  ),
  verboseChat: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  wordWrap: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
});
export type ClientSettings = typeof ClientSettingsSchema.Type;

export const DEFAULT_CLIENT_SETTINGS: ClientSettings = Schema.decodeSync(ClientSettingsSchema)({});

// ── Server Settings (server-authoritative) ────────────────────

/**
 * The most an outside agent's MCP connection may do on this environment (#139): read only, or
 * start and message threads that run at most in this runtime mode.
 */
export const McpServerAccess = Schema.Literals([
  "read-only",
  "approval-required",
  "auto-accept-edits",
  "full-access",
]);
export type McpServerAccess = typeof McpServerAccess.Type;
export const DEFAULT_MCP_SERVER_ACCESS: McpServerAccess = "approval-required";

/**
 * The tool sets outside agents may use on this environment (#139, C8). Each turns a family of
 * MCP tools on or off, live; terminals start off.
 */
export const McpCapabilities = Schema.Struct({
  workspace: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  sourceControl: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  files: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  diagnostics: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  terminals: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
});
export type McpCapabilities = typeof McpCapabilities.Type;

export const McpCapabilitiesPatch = Schema.Struct({
  workspace: Schema.optionalKey(Schema.Boolean),
  sourceControl: Schema.optionalKey(Schema.Boolean),
  files: Schema.optionalKey(Schema.Boolean),
  diagnostics: Schema.optionalKey(Schema.Boolean),
  terminals: Schema.optionalKey(Schema.Boolean),
});
export type McpCapabilitiesPatch = typeof McpCapabilitiesPatch.Type;

export const ProviderUsageAccess = Schema.Literals(["ask", "allow", "deny"]);
export type ProviderUsageAccess = typeof ProviderUsageAccess.Type;
export const DEFAULT_PROVIDER_USAGE_ACCESS: ProviderUsageAccess = "ask";

const LossyProviderUsageAccess = ProviderUsageAccess.pipe(
  Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROVIDER_USAGE_ACCESS)),
  Schema.catchDecoding(() => Effect.succeedSome(DEFAULT_PROVIDER_USAGE_ACCESS)),
);

export const ProviderUsageAccessSettings = Schema.Struct({
  claude: LossyProviderUsageAccess,
  codex: LossyProviderUsageAccess,
  antigravity: LossyProviderUsageAccess,
});
export type ProviderUsageAccessSettings = typeof ProviderUsageAccessSettings.Type;

export const ProviderUsageAccessPatch = Schema.Struct({
  claude: Schema.optionalKey(ProviderUsageAccess),
  codex: Schema.optionalKey(ProviderUsageAccess),
  antigravity: Schema.optionalKey(ProviderUsageAccess),
});
export type ProviderUsageAccessPatch = typeof ProviderUsageAccessPatch.Type;

export const ThreadEnvMode = Schema.Literals(["local", "worktree"]);
export type ThreadEnvMode = typeof ThreadEnvMode.Type;

const makeBinaryPathSetting = (fallback: string) =>
  TrimmedString.pipe(
    Schema.decodeTo(
      Schema.String,
      SchemaTransformation.transformEffect({
        decode: (value) => Effect.succeed(value || fallback),
        encode: (value) => Effect.succeed(value),
      }),
    ),
    Schema.withDecodingDefault(Effect.succeed(fallback)),
  );

export type ProviderSettingsFormControl = "text" | "password" | "textarea" | "switch";

export interface ProviderSettingsFormAnnotation {
  readonly control?: ProviderSettingsFormControl | undefined;
  readonly placeholder?: string | undefined;
  readonly hidden?: boolean | undefined;
  readonly clearWhenEmpty?: "omit" | "persist" | undefined;
}

export interface ProviderSettingsFormSchemaAnnotation {
  readonly order?: readonly string[] | undefined;
}

declare module "effect/Schema" {
  namespace Annotations {
    interface Annotations {
      readonly providerSettingsForm?: ProviderSettingsFormAnnotation | undefined;
      readonly providerSettingsFormSchema?: ProviderSettingsFormSchemaAnnotation | undefined;
    }
  }
}

export type ProviderSettingsOrder<Fields extends Schema.Struct.Fields> = readonly Extract<
  keyof Fields,
  string
>[];

export function makeProviderSettingsSchema<const Fields extends Schema.Struct.Fields>(
  fields: Fields,
  options?: {
    readonly order?: ProviderSettingsOrder<Fields> | undefined;
  },
): Schema.Struct<Fields> {
  return Schema.Struct(fields).pipe(
    Schema.annotate({
      providerSettingsFormSchema:
        options?.order === undefined ? undefined : { order: options.order },
    }),
  );
}

export const CodexSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("codex").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Path to the Codex binary used by this instance.",
        providerSettingsForm: { placeholder: "codex", clearWhenEmpty: "omit" },
      }),
    ),
    homePath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "CODEX_HOME path",
        description: "Custom Codex home and config directory.",
        providerSettingsForm: {
          placeholder: "~/.codex",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    shadowHomePath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Shadow home path",
        description:
          "Account-specific Codex home. Keeps auth.json separate while sharing state from CODEX_HOME.",
        providerSettingsForm: {
          placeholder: "~/.codex-bibcode/personal",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    customModels: Schema.Array(Schema.String).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath", "homePath", "shadowHomePath"],
  },
);
export type CodexSettings = typeof CodexSettings.Type;

export const ClaudeSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("claude").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Path to the Claude binary used by this instance.",
        providerSettingsForm: { placeholder: "claude", clearWhenEmpty: "omit" },
      }),
    ),
    homePath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Claude HOME path",
        description:
          "Custom HOME used when running this Claude instance. Keeps .claude.json and .claude separate.",
        providerSettingsForm: { placeholder: "~", clearWhenEmpty: "omit" },
      }),
    ),
    customModels: Schema.Array(Schema.String).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    launchArgs: Schema.String.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Launch arguments",
        description: "Additional CLI arguments passed on session start.",
        providerSettingsForm: {
          placeholder: "e.g. --chrome",
          clearWhenEmpty: "omit",
        },
      }),
    ),
  },
  {
    order: ["binaryPath", "homePath", "launchArgs"],
  },
);
export type ClaudeSettings = typeof ClaudeSettings.Type;

export const CursorSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("cursor-agent").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Path to the Cursor agent binary.",
        providerSettingsForm: { placeholder: "cursor-agent", clearWhenEmpty: "omit" },
      }),
    ),
    apiEndpoint: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "API endpoint",
        description: "Override the Cursor API endpoint for this instance.",
        providerSettingsForm: {
          placeholder: "https://...",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    customModels: Schema.Array(Schema.String).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath", "apiEndpoint"],
  },
);
export type CursorSettings = typeof CursorSettings.Type;

export const GrokSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("grok").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Path to the Grok CLI binary.",
        providerSettingsForm: { placeholder: "grok", clearWhenEmpty: "omit" },
      }),
    ),
    customModels: Schema.Array(Schema.String).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath"],
  },
);
export type GrokSettings = typeof GrokSettings.Type;

export const AntigravitySettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("agy").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Path to the Antigravity CLI binary.",
        providerSettingsForm: { placeholder: "agy", clearWhenEmpty: "omit" },
      }),
    ),
    customModels: Schema.Array(Schema.String).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath"],
  },
);
export type AntigravitySettings = typeof AntigravitySettings.Type;

export const OpenCodeSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("opencode").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Path to the OpenCode binary.",
        providerSettingsForm: {
          placeholder: "opencode",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    serverUrl: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Server URL",
        description: "Leave blank to let BiBCode spawn the server when needed.",
        providerSettingsForm: {
          placeholder: "http://127.0.0.1:4096",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    serverPassword: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Server password",
        description: "Stored in plain text on disk.",
        providerSettingsForm: {
          control: "password",
          placeholder: "Optional",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    exclusiveServer: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({
        title: "Only BiBCode uses this server",
        description:
          "Turn on only if nothing else starts sessions or sends prompts on this server: no OpenCode TUI or web page, no other app, no schedule, and no plugin that starts work on its own. BiBCode then restores files in a checkout while another chat uses this server, and refuses if it sees the server working.",
        providerSettingsForm: { control: "switch", clearWhenEmpty: "omit" },
      }),
    ),
    customModels: Schema.Array(Schema.String).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath", "serverUrl", "serverPassword", "exclusiveServer"],
  },
);
export type OpenCodeSettings = typeof OpenCodeSettings.Type;

export const TerminalSettings = Schema.Struct({
  webglEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
});
export type TerminalSettings = typeof TerminalSettings.Type;

/** Agents of one project may message each other (spec R5). Off by default. */
export const AgentMessagingSettings = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
});
export type AgentMessagingSettings = typeof AgentMessagingSettings.Type;

export const DefaultAgentSelection = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("chat"),
    instanceId: ProviderInstanceId,
  }),
  Schema.Struct({
    kind: Schema.Literal("terminal"),
    instanceId: ProviderInstanceId,
  }),
]);
export type DefaultAgentSelection = typeof DefaultAgentSelection.Type;

export const DEFAULT_DEFAULT_AGENT_SELECTION = {
  kind: "chat",
  instanceId: ProviderInstanceId.make("codex"),
} as const satisfies DefaultAgentSelection;

export const ProviderSessionDefault = Schema.Struct({
  model: TrimmedNonEmptyString,
  options: Schema.optionalKey(ProviderOptionSelections),
});
export type ProviderSessionDefault = typeof ProviderSessionDefault.Type;

export const ProviderSessionDefaultsMap = Schema.Record(ProviderDriverKind, ProviderSessionDefault);
export type ProviderSessionDefaultsMap = typeof ProviderSessionDefaultsMap.Type;

export const DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL = Duration.minutes(3);

// Defined beside the project prompt in orchestration.ts, which this module already imports.
export { CODE_REVIEW_PROMPT_MAX_LENGTH };

/** Built-in review prompt (#293); `{scope}` and `{base}` are replaced when a review starts. */
export const DEFAULT_CODE_REVIEW_PROMPT = `Review the code changes in this repository. The scope is {scope}. Run git yourself to read the changes. For example, run git status, git diff, git diff --staged, and git diff {base}...HEAD for branch commits. Read untracked files directly. If {base} does not exist, use the local branch with the same name. Open the surrounding code when the diff alone is not enough.

Look for these problems.
- Bugs and logic errors, including edge cases, error handling and concurrency.
- Risk, such as breaking changes, data loss, migrations and performance.
- Tests that are missing or too weak for the changed behavior.
- Security, such as injection, secrets, auth and permission checks, and unsafe input handling.

Do not edit any files. Report findings grouped by severity, from Critical to High, Medium and Low. For each finding, give file:line, the problem and a suggested fix. Leave out a severity that has no findings. End with a one-line overall verdict.`;

const CodeReviewPrompt = Schema.String.check(Schema.isMaxLength(CODE_REVIEW_PROMPT_MAX_LENGTH));

export const ServerSettings = Schema.Struct({
  enableAssistantStreaming: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  enableProviderUpdateChecks: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  enableChatAgentActivity: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  enableTerminalAgentActivity: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  enableProfiler: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  enableDevicePreviews: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  enableMcpServer: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /** Outbound webhooks (#139, slice X8); off until a person turns them on. */
  enableWebhooks: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  mcpServerAccess: McpServerAccess.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_MCP_SERVER_ACCESS)),
  ),
  mcpCapabilities: McpCapabilities.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  automaticGitFetchInterval: Schema.DurationFromMillis.pipe(
    Schema.withDecodingDefault(
      Effect.succeed(Duration.toMillis(DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL)),
    ),
  ),
  defaultThreadEnvMode: ThreadEnvMode.pipe(
    Schema.withDecodingDefault(Effect.succeed("local" as const satisfies ThreadEnvMode)),
  ),
  newWorktreesStartFromOrigin: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  worktreeBaseDirectory: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  addProjectBaseDirectory: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  textGenerationModelSelection: ModelSelection.pipe(
    Schema.withDecodingDefault(
      Effect.succeed({
        instanceId: ProviderInstanceId.make("codex"),
        model: DEFAULT_GIT_TEXT_GENERATION_MODEL,
      }),
    ),
  ),
  defaultAgent: DefaultAgentSelection.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_DEFAULT_AGENT_SELECTION)),
  ),
  codeReviewAgent: DefaultAgentSelection.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_DEFAULT_AGENT_SELECTION)),
  ),
  /** `null` uses the provider's session default. */
  codeReviewModelSelection: Schema.NullOr(ModelSelection).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /** `""` uses `DEFAULT_CODE_REVIEW_PROMPT`. */
  codeReviewPrompt: CodeReviewPrompt.pipe(Schema.withDecodingDefault(Effect.succeed(""))),

  // Legacy single-instance-per-driver settings. Continues to be the source
  // of truth until `providerInstances` (below) lands per-driver migration
  // shims and the server starts hydrating instances from it. Driver-specific
  // schemas live here for the duration of the migration; once each driver
  // owns its config in its own package, this struct shrinks to nothing and
  // is removed entirely.
  providers: Schema.Struct({
    codex: CodexSettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
    claudeAgent: ClaudeSettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
    cursor: CursorSettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
    grok: GrokSettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
    opencode: OpenCodeSettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
    antigravity: AntigravitySettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  }).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  // New driver-agnostic instance map. Keyed by `ProviderInstanceId`; values
  // are `ProviderInstanceConfig` envelopes. The driver-specific config blob
  // is `Schema.Unknown` at this layer so envelopes with unknown drivers
  // (forks, downgrades, in-flight PR branches) round-trip without loss.
  // See providerInstance.ts for the forward/backward compatibility invariant.
  providerInstances: Schema.Record(ProviderInstanceId, ProviderInstanceConfig).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  providerSessionDefaults: ProviderSessionDefaultsMap.pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  terminal: TerminalSettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  agentMessaging: AgentMessagingSettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  usageAccess: ProviderUsageAccessSettings.pipe(
    Schema.catchDecoding(() =>
      Effect.succeedSome({
        claude: DEFAULT_PROVIDER_USAGE_ACCESS,
        codex: DEFAULT_PROVIDER_USAGE_ACCESS,
        antigravity: DEFAULT_PROVIDER_USAGE_ACCESS,
      }),
    ),
    Schema.withDecodingDefaultType(
      Effect.succeed({
        claude: DEFAULT_PROVIDER_USAGE_ACCESS,
        codex: DEFAULT_PROVIDER_USAGE_ACCESS,
        antigravity: DEFAULT_PROVIDER_USAGE_ACCESS,
      }),
    ),
  ),
});
export type ServerSettings = typeof ServerSettings.Type;

export const DEFAULT_SERVER_SETTINGS: ServerSettings = Schema.decodeSync(ServerSettings)({});

export const ServerSettingsOperation = Schema.Literals([
  "normalize",
  "check-exists",
  "read-file",
  "read-secret",
  "remove-secret",
  "remove-stale-secret",
  "write-secret",
  "write-file",
  "prepare-directory",
]);
export type ServerSettingsOperation = typeof ServerSettingsOperation.Type;

export class ServerSettingsError extends Schema.TaggedError<ServerSettingsError>()(
  "ServerSettingsError",
  {
    settingsPath: Schema.String,
    operation: ServerSettingsOperation,
    providerInstanceId: Schema.optional(Schema.String),
    environmentVariable: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const provider =
      this.providerInstanceId === undefined ? "" : ` for provider ${this.providerInstanceId}`;
    const variable =
      this.environmentVariable === undefined
        ? ""
        : ` and environment variable ${this.environmentVariable}`;
    return `Server settings ${this.operation} failed${provider}${variable} at ${this.settingsPath}.`;
  }
}

export const WorktreeWorkspaceFailure = Schema.Literals([
  "relative_path",
  "missing",
  "not_directory",
  "unavailable",
]);
export type WorktreeWorkspaceFailure = typeof WorktreeWorkspaceFailure.Type;

export class WorktreeWorkspaceError extends Schema.TaggedError<WorktreeWorkspaceError>()(
  "WorktreeWorkspaceError",
  {
    path: Schema.String,
    failure: WorktreeWorkspaceFailure,
    message: TrimmedNonEmptyString,
  },
) {}

// ── Unified type ─────────────────────────────────────────────────────

export type UnifiedSettings = ServerSettings & ClientSettings;
export const DEFAULT_UNIFIED_SETTINGS: UnifiedSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  ...DEFAULT_CLIENT_SETTINGS,
};

// ── Server Settings Patch (replace with a Schema.deepPartial if available) ──────────────────────────────────────────

const ModelSelectionPatch = Schema.Struct({
  instanceId: Schema.optionalKey(ProviderInstanceId),
  model: Schema.optionalKey(TrimmedNonEmptyString),
  options: Schema.optionalKey(ProviderOptionSelections),
});

const CodexSettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  binaryPath: Schema.optionalKey(TrimmedString),
  homePath: Schema.optionalKey(TrimmedString),
  shadowHomePath: Schema.optionalKey(TrimmedString),
  customModels: Schema.optionalKey(Schema.Array(Schema.String)),
});

const ClaudeSettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  binaryPath: Schema.optionalKey(TrimmedString),
  homePath: Schema.optionalKey(TrimmedString),
  customModels: Schema.optionalKey(Schema.Array(Schema.String)),
  launchArgs: Schema.optionalKey(TrimmedString),
});

const CursorSettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  binaryPath: Schema.optionalKey(TrimmedString),
  apiEndpoint: Schema.optionalKey(TrimmedString),
  customModels: Schema.optionalKey(Schema.Array(Schema.String)),
});

const GrokSettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  binaryPath: Schema.optionalKey(TrimmedString),
  customModels: Schema.optionalKey(Schema.Array(Schema.String)),
});

const AntigravitySettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  binaryPath: Schema.optionalKey(TrimmedString),
  customModels: Schema.optionalKey(Schema.Array(Schema.String)),
});

const OpenCodeSettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  binaryPath: Schema.optionalKey(TrimmedString),
  serverUrl: Schema.optionalKey(TrimmedString),
  serverPassword: Schema.optionalKey(TrimmedString),
  customModels: Schema.optionalKey(Schema.Array(Schema.String)),
});

export const ServerSettingsPatch = Schema.Struct({
  // Server settings
  enableAssistantStreaming: Schema.optionalKey(Schema.Boolean),
  enableProviderUpdateChecks: Schema.optionalKey(Schema.Boolean),
  enableChatAgentActivity: Schema.optionalKey(Schema.Boolean),
  enableTerminalAgentActivity: Schema.optionalKey(Schema.Boolean),
  enableProfiler: Schema.optionalKey(Schema.Boolean),
  enableDevicePreviews: Schema.optionalKey(Schema.Boolean),
  enableMcpServer: Schema.optionalKey(Schema.Boolean),
  enableWebhooks: Schema.optionalKey(Schema.Boolean),
  mcpServerAccess: Schema.optionalKey(McpServerAccess),
  mcpCapabilities: Schema.optionalKey(McpCapabilitiesPatch),
  automaticGitFetchInterval: Schema.optionalKey(Schema.DurationFromMillis),
  defaultThreadEnvMode: Schema.optionalKey(ThreadEnvMode),
  newWorktreesStartFromOrigin: Schema.optionalKey(Schema.Boolean),
  worktreeBaseDirectory: Schema.optionalKey(TrimmedString),
  addProjectBaseDirectory: Schema.optionalKey(TrimmedString),
  textGenerationModelSelection: Schema.optionalKey(ModelSelectionPatch),
  defaultAgent: Schema.optionalKey(DefaultAgentSelection),
  codeReviewAgent: Schema.optionalKey(DefaultAgentSelection),
  codeReviewModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  codeReviewPrompt: Schema.optionalKey(CodeReviewPrompt),
  terminal: Schema.optionalKey(
    Schema.Struct({
      webglEnabled: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  agentMessaging: Schema.optionalKey(
    Schema.Struct({
      enabled: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  providers: Schema.optionalKey(
    Schema.Struct({
      codex: Schema.optionalKey(CodexSettingsPatch),
      claudeAgent: Schema.optionalKey(ClaudeSettingsPatch),
      cursor: Schema.optionalKey(CursorSettingsPatch),
      grok: Schema.optionalKey(GrokSettingsPatch),
      opencode: Schema.optionalKey(OpenCodeSettingsPatch),
      antigravity: Schema.optionalKey(AntigravitySettingsPatch),
    }),
  ),
  // Whole-map replacement for the new instance config. Patching individual
  // entries is intentionally out of scope: the map is small, and partial
  // patches risk leaving driver-specific config in a half-merged state.
  // The web UI sends a fully-formed map every time it edits this field.
  providerInstances: Schema.optionalKey(Schema.Record(ProviderInstanceId, ProviderInstanceConfig)),
  providerSessionDefaults: Schema.optionalKey(ProviderSessionDefaultsMap),
  usageAccess: Schema.optionalKey(ProviderUsageAccessPatch),
});
export type ServerSettingsPatch = typeof ServerSettingsPatch.Type;

export const ClientSettingsPatch = Schema.Struct({
  activityDockAlwaysVisible: Schema.optionalKey(Schema.Boolean),
  autoOpenPlanSidebar: Schema.optionalKey(Schema.Boolean),
  browserLinkTarget: Schema.optionalKey(BrowserLinkTarget),
  confirmThreadArchive: Schema.optionalKey(Schema.Boolean),
  confirmThreadDelete: Schema.optionalKey(Schema.Boolean),
  diffIgnoreWhitespace: Schema.optionalKey(Schema.Boolean),
  diffCompareContextLines: Schema.optionalKey(DiffContextLines),
  diffCompareLines: Schema.optionalKey(DiffCompareLines),
  diffRenderMode: Schema.optionalKey(DiffRenderMode),
  diffToolLastChoice: Schema.optionalKey(Schema.NullOr(ReviewDiffToolId)),
  diffViewMode: Schema.optionalKey(DiffViewMode),
  favorites: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        provider: ProviderInstanceId,
        model: TrimmedNonEmptyString,
      }),
    ),
  ),
  providerModelPreferences: Schema.optionalKey(
    Schema.Record(
      ProviderInstanceId,
      Schema.Struct({
        hiddenModels: Schema.Array(Schema.String).pipe(
          Schema.withDecodingDefault(Effect.succeed([])),
        ),
        modelOrder: Schema.Array(Schema.String).pipe(
          Schema.withDecodingDefault(Effect.succeed([])),
        ),
      }),
    ),
  ),
  pullRequestsEnabled: Schema.optionalKey(Schema.Boolean),
  pipelinesEnabled: Schema.optionalKey(Schema.Boolean),
  sidebarProjectGroupingMode: Schema.optionalKey(SidebarProjectGroupingMode),
  sidebarProjectGroupingOverrides: Schema.optionalKey(
    Schema.Record(TrimmedNonEmptyString, SidebarProjectGroupingMode),
  ),
  sidebarProjectSortOrder: Schema.optionalKey(SidebarProjectSortOrder),
  sidebarRepositorySortOrder: Schema.optionalKey(SidebarRepositorySortOrder),
  sidebarThreadSortOrder: Schema.optionalKey(SidebarThreadSortOrder),
  sidebarThreadPreviewCount: Schema.optionalKey(SidebarThreadPreviewCount),
  statusBarItems: Schema.optionalKey(Schema.Array(StatusBarItem)),
  statusBarUsageMode: Schema.optionalKey(StatusBarUsageMode),
  timestampFormat: Schema.optionalKey(TimestampFormat),
  terminalFontPreference: Schema.optionalKey(TerminalFontPreference),
  terminalThemePreference: Schema.optionalKey(TerminalThemePreference),
  usagePercentageDisplay: Schema.optionalKey(UsagePercentageDisplay),
  verboseChat: Schema.optionalKey(Schema.Boolean),
  wordWrap: Schema.optionalKey(Schema.Boolean),
});
export type ClientSettingsPatch = typeof ClientSettingsPatch.Type;
