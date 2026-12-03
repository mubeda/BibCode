import type {
  EnvironmentId,
  GitManagerOperationRequest,
  GitManagerProjectOverview,
  ProjectId,
} from "@bibcode/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  type BatchGitSyncRowInput,
  type BatchGitSyncRowOutcome,
  createBatchSignInGate,
  createBoundedReadScheduler,
  evaluateBatchSyncRow,
  getEnvironmentBatchSignInGate,
  resetEnvironmentBatchSignInGatesForTest,
  runBatchGitSync,
  runBoundedProjectReads,
} from "./gitManagerBatchRunner";

function overview(overrides: Partial<GitManagerProjectOverview> = {}): GitManagerProjectOverview {
  return {
    isRepo: true,
    branch: "main",
    detached: false,
    remoteName: "origin",
    upstream: "origin/main",
    upstreamRemoteBranch: "main",
    isDirty: false,
    changedCount: 0,
    ahead: 0,
    behind: 0,
    inProgressKind: null,
    hasConflicts: false,
    latestTag: null,
    health: "clean",
    errorMessage: null,
    ...overrides,
  };
}

function row(
  projectId: string,
  overrides: Partial<BatchGitSyncRowInput> = {},
): BatchGitSyncRowInput {
  return {
    projectId: projectId as ProjectId,
    projectName: `Project ${projectId}`,
    cwd: `/opaque/${projectId}`,
    overview: overview(),
    checked: true,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("runBoundedProjectReads", () => {
  it("caps concurrent in-flight reads to at most 4 and preserves input order", async () => {
    const projects = Array.from({ length: 9 }, (_, index) => `p-${index + 1}`);
    let inFlight = 0;
    let peakInFlight = 0;
    const gates = projects.map(() => deferred<string>());
    const settledOrder: number[] = [];

    const readPromise = runBoundedProjectReads(
      projects,
      async (project, _signal) => {
        const idx = projects.indexOf(project);
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        try {
          return await gates[idx]!.promise;
        } finally {
          inFlight -= 1;
        }
      },
      4,
      undefined,
      (_item, index) => {
        settledOrder.push(index);
      },
    );

    await Promise.resolve();
    expect(inFlight).toBe(4);
    expect(peakInFlight).toBe(4);

    // Resolve out of order to ensure results remain aligned with input indices.
    gates[2]!.resolve("res-3");
    gates[0]!.resolve("res-1");
    await Promise.resolve();
    await Promise.resolve();
    expect(peakInFlight).toBe(4);

    for (let index = 0; index < gates.length; index += 1) {
      gates[index]!.resolve(`res-${index + 1}`);
    }

    const results = await readPromise;
    expect(peakInFlight).toBe(4);
    expect(settledOrder).toHaveLength(9);
    expect(results).toEqual(
      projects.map((_, index) => ({ status: "fulfilled", value: `res-${index + 1}` })),
    );
  });

  it("cancels unstarted reads cleanly when aborted", async () => {
    const controller = new AbortController();
    const projects = ["p-1", "p-2", "p-3", "p-4", "p-5", "p-6"];
    const started: string[] = [];
    const gates = projects.map(() => deferred<string>());

    const promise = runBoundedProjectReads(
      projects,
      async (project, signal) => {
        started.push(project);
        const idx = projects.indexOf(project);
        if (signal?.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        return await new Promise<string>((resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
          void gates[idx]!.promise.then(resolve, reject);
        });
      },
      2,
      controller.signal,
    );

    await Promise.resolve();
    expect(started).toEqual(["p-1", "p-2"]);
    controller.abort();

    const results = await promise;
    expect(started).toEqual(["p-1", "p-2"]);
    expect(results).toHaveLength(6);
    expect(results.every((entry) => entry.status === "rejected")).toBe(true);
  });

  it("clamps limit values above 4 to at most 4 concurrent reads", async () => {
    const projects = Array.from({ length: 8 }, (_, index) => `clamp-${index + 1}`);
    let active = 0;
    let peak = 0;
    const gates = projects.map(() => deferred<string>());

    const promise = runBoundedProjectReads(
      projects,
      async (project) => {
        const idx = projects.indexOf(project);
        active += 1;
        peak = Math.max(peak, active);
        try {
          return await gates[idx]!.promise;
        } finally {
          active -= 1;
        }
      },
      6,
    );

    await Promise.resolve();
    expect(active).toBe(4);
    expect(peak).toBe(4);
    for (let index = 0; index < gates.length; index += 1) {
      gates[index]!.resolve(`ok-${index}`);
    }
    await promise;
    expect(peak).toBe(4);
  });

  it("retains concurrency slots in createBoundedReadScheduler until superseded server reads actually settle while discarding stale results immediately", async () => {
    const scheduler = createBoundedReadScheduler(4);
    let inFlight = 0;
    let peakInFlight = 0;
    const initialGates = Array.from({ length: 4 }, () => deferred<string>());
    const refreshGates = Array.from({ length: 4 }, () => deferred<string>());
    const initialController = new AbortController();
    const refreshController = new AbortController();

    const initialPromises = initialGates.map((gate) =>
      scheduler.schedule(async () => {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        try {
          return await gate.promise;
        } finally {
          inFlight -= 1;
        }
      }, initialController.signal),
    );

    await Promise.resolve();
    expect(inFlight).toBe(4);
    expect(peakInFlight).toBe(4);

    // Abort initial 4 reads while server promises are STILL pending, then schedule Refresh!
    initialController.abort();
    const initialSettled = await Promise.allSettled(initialPromises);
    expect(initialSettled.every((entry) => entry.status === "rejected")).toBe(true);
    // Underlying server reads are still in flight -> slots remain occupied!
    expect(inFlight).toBe(4);

    const refreshStarted: number[] = [];
    const refreshPromises = refreshGates.map((gate, idx) =>
      scheduler.schedule(async () => {
        refreshStarted.push(idx);
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        try {
          return await gate.promise;
        } finally {
          inFlight -= 1;
        }
      }, refreshController.signal),
    );

    await Promise.resolve();
    await Promise.resolve();
    // ZERO new server reads may start until the superseded server reads settle!
    expect(refreshStarted).toEqual([]);
    expect(inFlight).toBe(4);
    expect(peakInFlight).toBe(4);

    // Settle initial reads one by one -> refresh reads take freed slots without ever exceeding 4!
    initialGates[0]!.resolve("stale-0");
    await Promise.resolve();
    await Promise.resolve();
    expect(refreshStarted).toEqual([0]);
    expect(peakInFlight).toBe(4);

    initialGates[1]!.resolve("stale-1");
    initialGates[2]!.resolve("stale-2");
    initialGates[3]!.resolve("stale-3");
    await Promise.resolve();
    await Promise.resolve();
    expect(refreshStarted).toEqual([0, 1, 2, 3]);
    expect(peakInFlight).toBe(4);

    for (let idx = 0; idx < refreshGates.length; idx += 1) {
      refreshGates[idx]!.resolve(`fresh-${idx}`);
    }
    expect(await Promise.all(refreshPromises)).toEqual([
      "fresh-0",
      "fresh-1",
      "fresh-2",
      "fresh-3",
    ]);
    expect(inFlight).toBe(0);
    expect(peakInFlight).toBe(4);
  });
});

describe("evaluateBatchSyncRow", () => {
  it("resolves differing remotes, custom upstream remote branches, and lock preconditions without opening a dropdown", () => {
    const customRow = row("custom", {
      overview: overview({
        branch: "main",
        remoteName: "upstream",
        upstream: "aliased/release",
        upstreamRemoteBranch: "release",
        ahead: 2,
        health: "something-to-do",
      }),
    });
    expect(evaluateBatchSyncRow(customRow, "push")).toEqual({
      eligible: true,
      request: {
        _tag: "push",
        cwd: "/opaque/custom",
        projectId: "custom",
        remote: "upstream",
        localBranch: "main",
        remoteBranch: "release",
        expectedBranch: "main",
        expectedUpstream: "aliased/release",
        expectedRemoteBranch: "release",
      },
    });
    expect(evaluateBatchSyncRow(customRow, "pull")).toEqual({
      eligible: true,
      request: {
        _tag: "pull",
        cwd: "/opaque/custom",
        projectId: "custom",
        remote: "upstream",
        expectedBranch: "main",
        expectedUpstream: "aliased/release",
        expectedRemoteBranch: "release",
        requireClean: true,
      },
    });
  });

  it("never invents a remote push or pull destination for a branch tracking a local branch while Fetch still targets origin", () => {
    // Case A: Hardened server clears upstream/upstreamRemoteBranch for `.` local tracking.
    const localTrackedCleared = row("local-cleared", {
      overview: overview({
        branch: "feature",
        remoteName: "origin",
        upstream: null,
        upstreamRemoteBranch: null,
        ahead: 0,
        behind: 0,
        health: "clean",
      }),
    });
    // Case B: Older server or malformed payload reports upstream="main" without matching remote prefix.
    const localTrackedLegacy = row("local-legacy", {
      overview: overview({
        branch: "feature",
        remoteName: "origin",
        upstream: "main",
        upstreamRemoteBranch: null,
        ahead: 1,
        behind: 0,
        health: "something-to-do",
      }),
    });

    for (const candidate of [localTrackedCleared, localTrackedLegacy]) {
      expect(evaluateBatchSyncRow(candidate, "fetch")).toEqual({
        eligible: true,
        request: {
          _tag: "fetch",
          cwd: candidate.cwd,
          projectId: candidate.projectId,
          remote: "origin",
        },
      });
      expect(evaluateBatchSyncRow(candidate, "pull")).toEqual({
        eligible: false,
        skipReason: "No remote upstream configured.",
      });
      expect(evaluateBatchSyncRow(candidate, "push")).toEqual({
        eligible: false,
        skipReason: "No remote upstream configured.",
      });
    }
  });

  it("emits explicit skip reasons for dirty pull, detached HEAD, no upstream (0/0), no remote, and needs-fixing", () => {
    expect(
      evaluateBatchSyncRow(
        row("dirty", {
          overview: overview({ isDirty: true, changedCount: 2, health: "something-to-do" }),
        }),
        "pull",
      ),
    ).toEqual({
      eligible: false,
      skipReason: "Working tree has uncommitted changes. Commit or stash before pulling.",
    });

    expect(
      evaluateBatchSyncRow(
        row("detached", {
          overview: overview({
            detached: true,
            branch: null,
            upstream: null,
            health: "something-to-do",
          }),
        }),
        "push",
      ),
    ).toEqual({
      eligible: false,
      skipReason: "Detached HEAD: check out a branch before pushing.",
    });

    expect(
      evaluateBatchSyncRow(
        row("no-upstream", {
          overview: overview({
            remoteName: "origin",
            upstream: null,
            upstreamRemoteBranch: null,
            ahead: 0,
            behind: 0,
            health: "clean",
          }),
        }),
        "push",
      ),
    ).toEqual({
      eligible: false,
      skipReason: "No remote upstream configured.",
    });

    expect(
      evaluateBatchSyncRow(
        row("no-remote", {
          overview: overview({ remoteName: null, upstream: null, upstreamRemoteBranch: null }),
        }),
        "fetch",
      ),
    ).toEqual({
      eligible: false,
      skipReason: "No remote configured for this repository.",
    });

    expect(
      evaluateBatchSyncRow(
        row("conflicts", {
          overview: overview({ hasConflicts: true, health: "needs-fixing" }),
        }),
        "fetch",
      ),
    ).toEqual({
      eligible: false,
      skipReason: "Resolve merge conflicts first.",
    });

    expect(
      evaluateBatchSyncRow(
        row("rebase", {
          overview: overview({ inProgressKind: "rebase", health: "needs-fixing" }),
        }),
        "pull",
      ),
    ).toEqual({
      eligible: false,
      skipReason: "Finish or abort the in-progress rebase first.",
    });
  });
});

describe("runBatchGitSync", () => {
  it("runs only on ticked rows, caps concurrency at 4, and reports skip reasons without needing dropdowns", async () => {
    const executedRequests: GitManagerOperationRequest[] = [];
    let active = 0;
    let peakActive = 0;
    const gates = new Map<string, ReturnType<typeof deferred<void>>>(
      ["p1", "p2", "p3", "p4", "p5"].map((id) => [id, deferred<void>()]),
    );

    const rows: BatchGitSyncRowInput[] = [
      row("unchecked", { checked: false }),
      row("skip-no-upstream", {
        checked: true,
        overview: overview({ upstream: null, upstreamRemoteBranch: null, ahead: 0, behind: 0 }),
      }),
      row("p1", {
        checked: true,
        overview: overview({
          remoteName: "origin",
          upstream: "origin/main",
          upstreamRemoteBranch: "main",
        }),
      }),
      row("p2", {
        checked: true,
        overview: overview({
          remoteName: "upstream",
          upstream: "upstream/dev",
          upstreamRemoteBranch: "dev",
        }),
      }),
      row("p3", { checked: true }),
      row("p4", { checked: true }),
      row("p5", { checked: true }),
    ];

    const updates: BatchGitSyncRowOutcome[] = [];
    const promise = runBatchGitSync({
      rows,
      action: "push",
      maxConcurrent: 4,
      signInGate: createBatchSignInGate(),
      executeOperation: async (request) => {
        executedRequests.push(request);
        active += 1;
        peakActive = Math.max(peakActive, active);
        await gates.get(request.projectId)!.promise;
        active -= 1;
        return { ok: true, message: `Pushed ${request.projectId}` };
      },
      requestSignIn: vi.fn(),
      onRowUpdate: (outcome) => {
        updates.push(outcome);
      },
    });

    await Promise.resolve();
    expect(active).toBe(4);
    expect(peakActive).toBe(4);
    expect(executedRequests.map((req) => req.projectId)).toEqual(["p1", "p2", "p3", "p4"]);

    gates.get("p1")!.resolve();
    await Promise.resolve();
    await Promise.resolve();
    for (const gate of gates.values()) {
      gate.resolve();
    }

    const outcomes = await promise;
    expect(peakActive).toBe(4);
    expect(executedRequests.some((req) => req.projectId === "unchecked")).toBe(false);
    expect(executedRequests.some((req) => req.projectId === "skip-no-upstream")).toBe(false);
    expect(executedRequests.find((req) => req.projectId === "p2")).toMatchObject({
      _tag: "push",
      remote: "upstream",
      remoteBranch: "dev",
    });
    expect(outcomes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          projectId: "skip-no-upstream",
          status: "skipped",
          message: "No remote upstream configured.",
        }),
        expect.objectContaining({ projectId: "p1", status: "succeeded" }),
        expect.objectContaining({ projectId: "p5", status: "succeeded" }),
      ]),
    );
    expect(outcomes.some((entry) => entry.projectId === "unchecked")).toBe(false);
    expect(updates.length).toBeGreaterThan(0);
  });

  it("serializes simultaneous credential-requiring pushes through the row-bound sign-in mutex", async () => {
    let activeSignIns = 0;
    let peakSignIns = 0;
    const signInOrder: string[] = [];
    const signInGates = new Map<string, ReturnType<typeof deferred<void>>>();
    const resumedProjects: string[] = [];

    const executeOperation = vi.fn(async (request: GitManagerOperationRequest) => {
      if (request._tag === "push" && request.expectedDestination === undefined) {
        return {
          ok: false as const,
          code: "sign-in-required",
          message: "Credentials required.",
          signIn: {
            remote: request.remote,
            host: "git.example.test",
            direction: "push" as const,
            destination: `https://git.example.test/${request.projectId}.git`,
            resume: {
              ...request,
              expectedDestination: `https://git.example.test/${request.projectId}.git`,
            },
          },
        };
      }
      resumedProjects.push(request.projectId);
      return { ok: true as const, message: `Pushed ${request.projectId}` };
    });

    const requestSignIn = vi.fn(async (context: { readonly projectId: ProjectId }) => {
      activeSignIns += 1;
      peakSignIns = Math.max(peakSignIns, activeSignIns);
      if (activeSignIns > 1) {
        activeSignIns -= 1;
        return {
          outcome: "failed" as const,
          message: "Another sign-in is open. Finish or cancel it first.",
        };
      }
      signInOrder.push(context.projectId);
      const gate = deferred<void>();
      signInGates.set(context.projectId, gate);
      try {
        await gate.promise;
        return { outcome: "signed-in" as const };
      } finally {
        activeSignIns -= 1;
      }
    });

    const batchPromise = runBatchGitSync({
      rows: [row("alpha"), row("beta")],
      action: "push",
      maxConcurrent: 4,
      signInGate: createBatchSignInGate(),
      executeOperation,
      requestSignIn,
    });

    // Wait for both initial pushes to fail with sign-in-required and enter the mutex.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(activeSignIns).toBe(1);
    expect(peakSignIns).toBe(1);
    expect(signInOrder).toEqual(["alpha"]);

    // Approve first row's sign-in -> second row should now acquire the slot.
    signInGates.get("alpha")!.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(activeSignIns).toBe(1);
    expect(peakSignIns).toBe(1);
    expect(signInOrder).toEqual(["alpha", "beta"]);

    signInGates.get("beta")!.resolve();
    const outcomes = await batchPromise;
    expect(peakSignIns).toBe(1);
    expect(resumedProjects).toEqual(["alpha", "beta"]);
    expect(outcomes).toEqual([
      {
        projectId: "alpha",
        projectName: "Project alpha",
        status: "succeeded",
        message: "Pushed alpha",
      },
      {
        projectId: "beta",
        projectName: "Project beta",
        status: "succeeded",
        message: "Pushed beta",
      },
    ]);
  });

  it("handles sign-in cancellation, close, and disconnect without starting queued rows", async () => {
    const controller = new AbortController();
    const started: string[] = [];
    const gate = deferred<void>();

    const batchPromise = runBatchGitSync({
      rows: [row("first"), row("second"), row("third")],
      action: "push",
      maxConcurrent: 1,
      signInGate: createBatchSignInGate(),
      signal: controller.signal,
      executeOperation: async (request) => {
        started.push(request.projectId);
        if (request._tag !== "push") {
          return { ok: true, message: "unexpected" };
        }
        return {
          ok: false,
          code: "sign-in-required",
          message: "Credentials required.",
          signIn: {
            remote: request.remote,
            host: "git.example.test",
            direction: "push",
            destination: "https://git.example.test/first.git",
            resume: {
              ...request,
              expectedDestination: "https://git.example.test/first.git",
            },
          },
        };
      },
      requestSignIn: async (_context, signal) =>
        await new Promise((resolve) => {
          signal?.addEventListener(
            "abort",
            () => resolve({ outcome: "cancelled", message: "Sign-in cancelled." }),
            { once: true },
          );
          void gate.promise.then(() =>
            resolve({ outcome: "cancelled", message: "Sign-in cancelled." }),
          );
        }),
    });

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(started).toEqual(["first"]);
    // Simulate Repo Overview close or socket disconnect.
    controller.abort();

    const outcomes = await batchPromise;
    expect(started).toEqual(["first"]);
    expect(outcomes).toEqual([
      {
        projectId: "first",
        projectName: "Project first",
        status: "cancelled",
        message: "Sign-in cancelled.",
      },
      {
        projectId: "second",
        projectName: "Project second",
        status: "cancelled",
        message: "Cancelled before starting.",
      },
      {
        projectId: "third",
        projectName: "Project third",
        status: "cancelled",
        message: "Cancelled before starting.",
      },
    ]);
  });

  it("clamps maxConcurrent above 4 to at most 4 concurrent batch operations", async () => {
    let active = 0;
    let peak = 0;
    const rows = Array.from({ length: 7 }, (_, index) => row(`b-${index + 1}`));
    const gates = new Map(rows.map((item) => [item.projectId, deferred<void>()]));

    const promise = runBatchGitSync({
      rows,
      action: "fetch",
      maxConcurrent: 6,
      signInGate: createBatchSignInGate(),
      executeOperation: async (request) => {
        active += 1;
        peak = Math.max(peak, active);
        await gates.get(request.projectId)!.promise;
        active -= 1;
        return { ok: true, message: "Fetched." };
      },
      requestSignIn: vi.fn(),
    });

    await Promise.resolve();
    expect(active).toBe(4);
    expect(peak).toBe(4);
    for (const gate of gates.values()) {
      gate.resolve();
    }
    await promise;
    expect(peak).toBe(4);
  });

  it("shares an environment-scoped sign-in gate and holds the slot until delayed server cancellation settles", async () => {
    resetEnvironmentBatchSignInGatesForTest();
    const envId = "env-shared" as EnvironmentId;
    const gateA = getEnvironmentBatchSignInGate(envId);
    const gateB = getEnvironmentBatchSignInGate(envId);
    expect(gateA).toBe(gateB);

    const firstCancelSettlement = deferred<void>();
    const secondAcquired = vi.fn();
    let secondDone = false;

    const firstTask = gateA.runSerialized("row-1", async () => {
      // Simulate awaiting the server's cancel RPC settlement before releasing the slot.
      await firstCancelSettlement.promise;
      return "cancelled";
    });

    const secondTask = gateB.runSerialized("row-2", async () => {
      secondAcquired();
      secondDone = true;
      return "acquired";
    });

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(secondAcquired).not.toHaveBeenCalled();
    expect(secondDone).toBe(false);

    firstCancelSettlement.resolve();
    expect(await firstTask).toBe("cancelled");
    expect(await secondTask).toBe("acquired");
    expect(secondAcquired).toHaveBeenCalledTimes(1);
  });
});
