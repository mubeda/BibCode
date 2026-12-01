import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  ServerProviderUsageResetError,
  ServerProviderUsageResult,
  ServerProviderUsageSnapshot,
} from "./providerUsage.ts";

const decodeSnapshot = Schema.decodeUnknownSync(Schema.toCodecJson(ServerProviderUsageSnapshot));
const decodeResult = Schema.decodeUnknownSync(Schema.toCodecJson(ServerProviderUsageResult));
const decodeResetError = Schema.decodeUnknownSync(
  Schema.toCodecJson(ServerProviderUsageResetError),
);

describe("providerUsage contracts", () => {
  it("decodes optional per-provider usageAccess alongside status unavailable", () => {
    const result = decodeResult({
      readAt: "2026-12-01T00:00:00.000Z",
      isFetching: false,
      providers: [
        {
          provider: "claude",
          status: "unavailable",
          session: null,
          weekly: null,
          updatedAt: "2026-12-01T00:00:00.000Z",
          error: "Usage access has not been allowed.",
          metadata: {},
          usageAccess: "ask",
        },
        {
          provider: "codex",
          status: "unavailable",
          session: null,
          weekly: null,
          updatedAt: "2026-12-01T00:00:00.000Z",
          error: "Usage access is denied.",
          metadata: {},
          usageAccess: "deny",
        },
      ],
    });
    expect(result.providers[0]?.usageAccess).toBe("ask");
    expect(result.providers[1]?.usageAccess).toBe("deny");

    const legacy = decodeSnapshot({
      provider: "claude",
      status: "unavailable",
      session: null,
      weekly: null,
      updatedAt: "2026-12-01T00:00:00.000Z",
      error: null,
      metadata: {},
    });
    expect(legacy.usageAccess).toBeUndefined();
  });

  it("decodes typed usage_access_denied code on ServerProviderUsageResetError while keeping code optional", () => {
    const denied = decodeResetError({
      _tag: "ServerProviderUsageResetError",
      code: "usage_access_denied",
      message: "Codex usage access is not allowed.",
    });
    expect(denied.code).toBe("usage_access_denied");
    expect(denied.message).toBe("Codex usage access is not allowed.");

    const legacy = decodeResetError({
      _tag: "ServerProviderUsageResetError",
      message: "Codex reset request failed.",
    });
    expect(legacy.code).toBeUndefined();
  });
});
