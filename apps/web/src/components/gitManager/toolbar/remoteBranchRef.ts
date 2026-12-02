import type { GitManagerRefEntry } from "@bibcode/contracts";

export type RemoteBranchSplit =
  | { readonly remote: string; readonly branch: string }
  | "ambiguous"
  | null;

/**
 * Splits a remote-tracking row name (`<remote>/<branch>`) on the configured remote that prefixes
 * it. Two prefixing remotes (`team` and `team/fork`) make it ambiguous; none makes it unknown.
 * The server drops symbolic `<remote>/HEAD` rows, so no such name reaches here.
 */
export function splitRemoteBranchRef(
  name: string,
  remotes: ReadonlyArray<string>,
): RemoteBranchSplit {
  const matches = remotes.filter(
    (remote) => name.startsWith(`${remote}/`) && name.length > remote.length + 1,
  );
  if (matches.length > 1) return "ambiguous";
  const remote = matches[0];
  return remote === undefined ? null : { remote, branch: name.slice(remote.length + 1) };
}

/**
 * An early, visible reason to keep Delete off a remote row. The server decides: it checks the
 * remote's default branch again before it deletes anything, including when it is unknown here.
 */
export function remoteDeleteBlockedReason(
  ref: GitManagerRefEntry,
  split: RemoteBranchSplit,
): string | null {
  if (split === "ambiguous") {
    return "Delete is blocked: two remotes match this name. Delete it from a terminal.";
  }
  if (split === null) return "Delete is blocked: the remote of this branch is unknown.";
  return ref.isDefault ? "Delete is blocked: this is the remote's default branch." : null;
}

/**
 * Resolves the remote for a branch's upstream ref: prefers Git's authoritative
 * `upstreamRemote` when non-empty and configured, falling back to longest-prefix matching on
 * `upstream` for older servers that omit `upstreamRemote`, then the first configured remote.
 */
export function resolveUpstreamRemote(
  branch: GitManagerRefEntry | null,
  remotes: ReadonlyArray<string>,
): string | null {
  const upstreamRemote = branch?.upstreamRemote?.trim() ?? "";
  if (upstreamRemote.length > 0 && remotes.includes(upstreamRemote)) {
    return upstreamRemote;
  }
  const upstream = branch?.upstream ?? null;
  if (upstream !== null) {
    let bestMatch: string | null = null;
    for (const remote of remotes) {
      if (
        upstream.startsWith(`${remote}/`) &&
        (bestMatch === null || remote.length > bestMatch.length)
      ) {
        bestMatch = remote;
      }
    }
    if (bestMatch !== null) return bestMatch;
  }
  return remotes[0] ?? null;
}

/**
 * Extracts the branch path on `remote` from a local branch's tracking `upstream` ref:
 * prefers Git's authoritative `upstreamRemoteBranch` (`%(upstream:remoteref)` with `refs/heads/`
 * stripped) when non-empty, falling back to parsing `upstream` only when `upstreamRemoteBranch` is
 * absent (older server compatibility). Returns `null` when the branch has no upstream.
 */
export function resolveRemoteBranchName(branch: GitManagerRefEntry, remote: string): string | null {
  const upstreamRemoteBranch = branch.upstreamRemoteBranch?.trim() ?? "";
  if (upstreamRemoteBranch.length > 0) {
    return upstreamRemoteBranch.startsWith("refs/heads/")
      ? upstreamRemoteBranch.slice("refs/heads/".length)
      : upstreamRemoteBranch;
  }
  if (branch.upstream === null) return null;
  const prefix = `${remote}/`;
  return branch.upstream.startsWith(prefix)
    ? branch.upstream.slice(prefix.length)
    : branch.upstream;
}
