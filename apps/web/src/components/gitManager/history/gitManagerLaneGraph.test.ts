import type { GitManagerCommitEntry } from "@bibcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { computeCommitLaneLayout, parseCommitDecoration } from "./gitManagerLaneGraph";

function makeCommit(
  sha: string,
  parents: ReadonlyArray<string>,
  decorations: ReadonlyArray<string> = [],
): GitManagerCommitEntry {
  return {
    sha,
    shortSha: sha.slice(0, 7),
    parents: [...parents],
    decorations: [...decorations],
    subject: `Commit ${sha.slice(0, 7)}`,
    body: "",
    authorName: "Test User",
    authorEmail: "test@example.test",
    authoredAtMs: 1_700_000_000_000,
    committerName: "Test User",
    committerEmail: "test@example.test",
    committedAtMs: 1_700_000_000_000,
    changedFiles: [],
  };
}

describe("computeCommitLaneLayout", () => {
  it("returns an empty layout for zero commits", () => {
    expect(computeCommitLaneLayout([])).toEqual({ rows: [], maxLanes: 0 });
  });

  it("lays out a diverged branch + merge + tag fixture across two deterministic lanes", () => {
    const merge = makeCommit("m".repeat(40), ["c".repeat(40), "f".repeat(40)], ["HEAD -> main"]);
    const mainCommit = makeCommit("c".repeat(40), ["b".repeat(40)], ["tag: v1.0", "origin/main"]);
    const featureCommit = makeCommit("f".repeat(40), ["b".repeat(40)], ["feature"]);
    const base = makeCommit("b".repeat(40), []);

    const layout = computeCommitLaneLayout([merge, mainCommit, featureCommit, base]);
    expect(layout.maxLanes).toBe(2);
    expect(layout.rows).toHaveLength(4);
    expect(layout.rows[0]?.lane).toBe(0);
    expect(layout.rows[0]?.colorIndex).toBe(1);
    expect(layout.rows[1]?.lane).toBe(0);
    expect(layout.rows[1]?.colorIndex).toBe(1);
    expect(layout.rows[2]?.lane).toBe(1);
    expect(layout.rows[2]?.colorIndex).toBe(2);
    expect(layout.rows[3]?.lane).toBe(0);
    expect(layout.rows.every((row) => row.colorIndex >= 1 && row.colorIndex <= 8)).toBe(true);
    // Feature commit merges back into lane 0 on its outgoing edge toward base.
    expect(
      layout.rows[2]?.outgoingSegments.some((seg) => seg.fromCol === 1 && seg.toCol === 0),
    ).toBe(true);
  });

  it("wraps lane color indices safely across 1..8 when more than 8 branches coexist", () => {
    const rootSha = "0".repeat(40);
    const parentShas = Array.from({ length: 10 }, (_, index) =>
      (index + 1).toString(16).padStart(40, "a"),
    );
    const octopus = makeCommit("f".repeat(40), parentShas, ["HEAD -> main"]);
    const branches = parentShas.map((sha, index) =>
      makeCommit(sha, [rootSha], [`branch-${index}`]),
    );
    const rootCommit = makeCommit(rootSha, []);
    const layout = computeCommitLaneLayout([octopus, ...branches, rootCommit]);

    expect(layout.maxLanes).toBe(10);
    for (const row of layout.rows) {
      expect(row.colorIndex).toBeGreaterThanOrEqual(1);
      expect(row.colorIndex).toBeLessThanOrEqual(8);
    }
  });
});

describe("parseCommitDecoration", () => {
  it("classifies current, tag, remote, and local decorations", () => {
    expect(parseCommitDecoration("HEAD -> main")).toEqual({
      raw: "HEAD -> main",
      kind: "current",
    });
    expect(parseCommitDecoration("HEAD")).toEqual({
      raw: "HEAD",
      kind: "current",
    });
    expect(parseCommitDecoration("tag: v1.2.3")).toEqual({
      raw: "tag: v1.2.3",
      kind: "tag",
    });
    expect(parseCommitDecoration("origin/main")).toEqual({
      raw: "origin/main",
      kind: "remote",
    });
    expect(parseCommitDecoration("origin/HEAD -> origin/main")).toEqual({
      raw: "origin/HEAD -> origin/main",
      kind: "remote",
    });
    expect(parseCommitDecoration("feature/local-topic")).toEqual({
      raw: "feature/local-topic",
      kind: "local",
    });
    expect(parseCommitDecoration("main")).toEqual({
      raw: "main",
      kind: "local",
    });
  });
});
