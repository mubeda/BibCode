import type { GitManagerCommitEntry } from "@bibcode/contracts";

export type LaneColorIndex = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

export interface LaneSegment {
  readonly fromCol: number;
  readonly toCol: number;
  readonly colorIndex: LaneColorIndex;
}

export interface CommitLaneRow {
  readonly lane: number;
  readonly colorIndex: LaneColorIndex;
  readonly incomingSegments: ReadonlyArray<LaneSegment>;
  readonly outgoingSegments: ReadonlyArray<LaneSegment>;
}

export interface CommitLaneLayout {
  readonly rows: ReadonlyArray<CommitLaneRow>;
  readonly maxLanes: number;
}

export type CommitDecorationKind = "current" | "tag" | "remote" | "local";

export interface ParsedCommitDecoration {
  readonly raw: string;
  readonly kind: CommitDecorationKind;
}

interface ActiveLane {
  readonly sha: string;
  readonly colorIndex: LaneColorIndex;
}

export function parseCommitDecoration(
  raw: string,
  remoteNames?: ReadonlyArray<string>,
): ParsedCommitDecoration {
  if (raw === "HEAD" || raw.startsWith("HEAD -> ")) {
    return { raw, kind: "current" };
  }
  if (raw.startsWith("tag: ")) {
    return { raw, kind: "tag" };
  }
  if (
    raw.startsWith("refs/remotes/") ||
    raw.includes(" -> ") ||
    (remoteNames !== undefined
      ? remoteNames.some((remote) => raw.startsWith(`${remote}/`))
      : raw.startsWith("origin/") || raw.startsWith("upstream/"))
  ) {
    return { raw, kind: "remote" };
  }
  return { raw, kind: "local" };
}

function findFreeLane(lanes: Array<ActiveLane | null>): number {
  const freeIndex = lanes.indexOf(null);
  if (freeIndex >= 0) return freeIndex;
  lanes.push(null);
  return lanes.length - 1;
}

function findLaneForSha(lanes: ReadonlyArray<ActiveLane | null>, sha: string): number {
  return lanes.findIndex((lane) => lane?.sha === sha);
}

export function computeCommitLaneLayout(
  commits: ReadonlyArray<GitManagerCommitEntry>,
): CommitLaneLayout {
  if (commits.length === 0) {
    return { rows: [], maxLanes: 0 };
  }

  const activeLanes: Array<ActiveLane | null> = [];
  let nextColorCursor = 0;
  const allocateColor = (): LaneColorIndex => {
    const color = ((nextColorCursor % 8) + 1) as LaneColorIndex;
    nextColorCursor += 1;
    return color;
  };

  let maxLanes = 1;
  const rows: CommitLaneRow[] = [];

  for (const commit of commits) {
    const matchingCols: number[] = [];
    for (let col = 0; col < activeLanes.length; col += 1) {
      if (activeLanes[col]?.sha === commit.sha) {
        matchingCols.push(col);
      }
    }

    const incomingSegments: LaneSegment[] = [];
    let primaryCol: number;
    let colorIndex: LaneColorIndex;

    if (matchingCols.length > 0) {
      primaryCol = matchingCols[0]!;
      colorIndex = activeLanes[primaryCol]!.colorIndex;
      for (let col = 0; col < activeLanes.length; col += 1) {
        const lane = activeLanes[col];
        if (lane === null || lane === undefined) continue;
        incomingSegments.push({
          fromCol: col,
          toCol: lane.sha === commit.sha ? primaryCol : col,
          colorIndex: lane.colorIndex,
        });
      }
      for (let index = 1; index < matchingCols.length; index += 1) {
        activeLanes[matchingCols[index]!] = null;
      }
    } else {
      for (let col = 0; col < activeLanes.length; col += 1) {
        const lane = activeLanes[col];
        if (lane === null || lane === undefined) continue;
        incomingSegments.push({
          fromCol: col,
          toCol: col,
          colorIndex: lane.colorIndex,
        });
      }
      primaryCol = findFreeLane(activeLanes);
      colorIndex = allocateColor();
      activeLanes[primaryCol] = { sha: commit.sha, colorIndex };
    }

    const outgoingSegments: LaneSegment[] = [];
    for (let col = 0; col < activeLanes.length; col += 1) {
      if (col === primaryCol) continue;
      const lane = activeLanes[col];
      if (lane === null || lane === undefined) continue;
      outgoingSegments.push({
        fromCol: col,
        toCol: col,
        colorIndex: lane.colorIndex,
      });
    }

    if (commit.parents.length === 0) {
      activeLanes[primaryCol] = null;
    } else {
      const seenParents = new Set<string>();
      const firstParent = commit.parents[0]!;
      seenParents.add(firstParent);
      const existingFirstParentCol = findLaneForSha(activeLanes, firstParent);
      if (existingFirstParentCol >= 0 && existingFirstParentCol !== primaryCol) {
        outgoingSegments.push({
          fromCol: primaryCol,
          toCol: existingFirstParentCol,
          colorIndex,
        });
        activeLanes[primaryCol] = null;
      } else {
        activeLanes[primaryCol] = { sha: firstParent, colorIndex };
        outgoingSegments.push({
          fromCol: primaryCol,
          toCol: primaryCol,
          colorIndex,
        });
      }

      for (let parentIndex = 1; parentIndex < commit.parents.length; parentIndex += 1) {
        const parentSha = commit.parents[parentIndex]!;
        if (seenParents.has(parentSha)) continue;
        seenParents.add(parentSha);
        const existingCol = findLaneForSha(activeLanes, parentSha);
        if (existingCol >= 0) {
          outgoingSegments.push({
            fromCol: primaryCol,
            toCol: existingCol,
            colorIndex: activeLanes[existingCol]!.colorIndex,
          });
        } else {
          const branchCol = findFreeLane(activeLanes);
          const branchColor = allocateColor();
          activeLanes[branchCol] = { sha: parentSha, colorIndex: branchColor };
          outgoingSegments.push({
            fromCol: primaryCol,
            toCol: branchCol,
            colorIndex: branchColor,
          });
        }
      }
    }

    while (activeLanes.length > 0 && activeLanes.at(-1) === null) {
      activeLanes.pop();
    }

    maxLanes = Math.max(maxLanes, primaryCol + 1, activeLanes.length);
    for (const seg of incomingSegments) {
      maxLanes = Math.max(maxLanes, seg.fromCol + 1, seg.toCol + 1);
    }
    for (const seg of outgoingSegments) {
      maxLanes = Math.max(maxLanes, seg.fromCol + 1, seg.toCol + 1);
    }

    rows.push({
      lane: primaryCol,
      colorIndex,
      incomingSegments,
      outgoingSegments,
    });
  }

  return { rows, maxLanes };
}
