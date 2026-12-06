import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type ExecutionEnvironmentDescriptor,
} from "@bibcode/contracts";
import { makeTestExecutionEnvironmentCapabilities } from "@bibcode/shared/testSupport";
import { describe, expect, it } from "vite-plus/test";

import { attachEnvironmentDescriptor, createKnownEnvironment } from "./knownEnvironment.ts";
import {
  parseScopedProjectKey,
  parseScopedThreadKey,
  scopedProjectKey,
  scopedRefKey,
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "./scoped.ts";

describe("known environment bootstrap helpers", () => {
  it("creates known environments from explicit server base urls", () => {
    expect(
      createKnownEnvironment({
        label: "Remote environment",
        target: {
          httpBaseUrl: "https://remote.example.com",
          wsBaseUrl: "wss://remote.example.com",
        },
      }),
    ).toEqual({
      id: "ws:Remote environment",
      label: "Remote environment",
      source: "manual",
      target: {
        httpBaseUrl: "https://remote.example.com",
        wsBaseUrl: "wss://remote.example.com",
      },
    });
  });

  it("retains the descriptor storage identity on an attached environment", () => {
    const environment = createKnownEnvironment({
      label: "Unresolved environment",
      target: {
        httpBaseUrl: "https://remote.example.com",
        wsBaseUrl: "wss://remote.example.com",
      },
    });
    const descriptor = {
      environmentId: EnvironmentId.make("remote"),
      label: "Remote environment",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.3.8",
      storageInstanceId: "0d93cbea-f237-4f37-8829-d816667be35f",
      bootId: null,
      remoteUpdateSupport: null,
      remoteProtocolVersion: 1,
      minCompatibleRemoteProtocol: 1,
      capabilities: makeTestExecutionEnvironmentCapabilities({
        repositoryIdentity: true,
        activityProtocolVersion: 2,
      }),
    } satisfies ExecutionEnvironmentDescriptor;

    expect(attachEnvironmentDescriptor(environment, descriptor).storageInstanceId).toBe(
      "0d93cbea-f237-4f37-8829-d816667be35f",
    );
    expect(attachEnvironmentDescriptor(environment, descriptor).descriptor).toEqual(descriptor);
  });

  it("retains the complete descriptor on an attached environment", () => {
    const environment = createKnownEnvironment({
      label: "Unresolved environment",
      target: {
        httpBaseUrl: "https://remote.example.com",
        wsBaseUrl: "wss://remote.example.com",
      },
    });
    const descriptor = {
      environmentId: EnvironmentId.make("remote"),
      label: "Remote environment",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.3.8",
      storageInstanceId: null,
      bootId: null,
      remoteUpdateSupport: null,
      remoteProtocolVersion: 1,
      minCompatibleRemoteProtocol: 1,
      capabilities: makeTestExecutionEnvironmentCapabilities({ repositoryIdentity: true }),
    } satisfies ExecutionEnvironmentDescriptor;

    expect(attachEnvironmentDescriptor(environment, descriptor).descriptor).toEqual(descriptor);
  });
});

describe("scoped refs", () => {
  const environmentId = EnvironmentId.make("environment-test");
  const projectRef = scopeProjectRef(environmentId, ProjectId.make("project-1"));
  const threadRef = scopeThreadRef(environmentId, ThreadId.make("thread-1"));

  it("builds stable scoped project and thread keys", () => {
    expect(scopedRefKey(projectRef)).toBe("environment-test:project-1");
    expect(scopedRefKey(threadRef)).toBe("environment-test:thread-1");
    expect(scopedProjectKey(projectRef)).toBe("environment-test:project-1");
    expect(scopedThreadKey(threadRef)).toBe("environment-test:thread-1");
  });

  it("returns typed scoped refs", () => {
    expect(projectRef).toEqual({
      environmentId,
      projectId: ProjectId.make("project-1"),
    });
    expect(threadRef).toEqual({
      environmentId,
      threadId: ThreadId.make("thread-1"),
    });
  });

  it("parses scoped project and thread keys back into refs", () => {
    expect(parseScopedProjectKey("environment-test:project-1")).toEqual(projectRef);
    expect(parseScopedThreadKey("environment-test:thread-1")).toEqual(threadRef);
    expect(parseScopedProjectKey("bad-key")).toBeNull();
    expect(parseScopedThreadKey("bad-key")).toBeNull();
  });

  it("round-trips colon-prefixed environment ids and colon-bearing local ids (#469)", () => {
    const environmentIds = [
      "primary",
      "local",
      "remote:3f2f6a52-1111-4222-8333-444455556666",
      "wsl:Ubuntu",
      "local:wsl:Ubuntu-24.04",
      "desktop-local:main",
      "ssh:build-host",
      "ws:Remote environment",
    ];
    const threadIds = ["thread-1", "import:claudeAgent:session-1", "copy:codex:fork-2"];
    for (const rawEnv of environmentIds) {
      const envId = EnvironmentId.make(rawEnv);
      const proj = scopeProjectRef(envId, ProjectId.make("project-1"));
      expect(parseScopedProjectKey(scopedProjectKey(proj))).toEqual(proj);
      for (const rawThread of threadIds) {
        const ref = scopeThreadRef(envId, ThreadId.make(rawThread));
        expect(parseScopedThreadKey(scopedThreadKey(ref))).toEqual(ref);
      }
    }
    expect(parseScopedThreadKey("remote::thread-1")).toBeNull();
    expect(parseScopedThreadKey("remote:3f2f6a52:")).toBeNull();
    expect(parseScopedProjectKey("wsl::project-1")).toBeNull();
  });
});
