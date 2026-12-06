import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type EnvironmentId as EnvironmentIdType,
  type ProjectId as ProjectIdType,
  type ScopedProjectRef,
  type ScopedThreadRef,
} from "@bibcode/contracts";

export function scopeProjectRef(
  environmentId: EnvironmentIdType,
  projectId: ProjectIdType,
): ScopedProjectRef {
  return { environmentId, projectId };
}

export function scopeThreadRef(
  environmentId: EnvironmentIdType,
  threadId: ThreadId,
): ScopedThreadRef {
  return { environmentId, threadId };
}

export function scopedRefKey(ref: ScopedProjectRef | ScopedThreadRef): string {
  const localId = "projectId" in ref ? ref.projectId : ref.threadId;
  return `${ref.environmentId}:${localId}`;
}

export function scopedProjectKey(ref: ScopedProjectRef): string {
  return scopedRefKey(ref);
}

export function scopedThreadKey(ref: ScopedThreadRef): string {
  return scopedRefKey(ref);
}

/**
 * Known multi-segment environment ID prefixes (checked longest-first).
 * Each prefix is followed by a single colon-free identifier segment (e.g. a UUID,
 * WSL distro name, SSH target alias, or manual label) before the separator `:`
 * that introduces the local project/thread ID (which itself may contain colons,
 * such as `import:<instance>:<session>` or `copy:<instance>:<fork>`).
 */
const COLON_PREFIXED_ENVIRONMENT_ID_PREFIXES = [
  "local:wsl:",
  "desktop-local:",
  "remote:",
  "wsl:",
  "ssh:",
  "ws:",
] as const;

function parseScopedKey(key: string): { environmentId: EnvironmentIdType; localId: string } | null {
  for (const prefix of COLON_PREFIXED_ENVIRONMENT_ID_PREFIXES) {
    if (!key.startsWith(prefix)) {
      continue;
    }
    const nextSeparator = key.indexOf(":", prefix.length);
    if (nextSeparator === prefix.length || nextSeparator === key.length - 1) {
      return null;
    }
    if (nextSeparator > prefix.length) {
      return {
        environmentId: EnvironmentId.make(key.slice(0, nextSeparator)),
        localId: key.slice(nextSeparator + 1),
      };
    }
    // Single-colon fallback when an environment is literally named e.g. `"remote"` (no second `:`).
    break;
  }

  const separatorIndex = key.indexOf(":");
  if (separatorIndex <= 0 || separatorIndex >= key.length - 1) {
    return null;
  }
  return {
    environmentId: EnvironmentId.make(key.slice(0, separatorIndex)),
    localId: key.slice(separatorIndex + 1),
  };
}

export function parseScopedProjectKey(key: string): ScopedProjectRef | null {
  const parsed = parseScopedKey(key);
  if (!parsed) {
    return null;
  }
  return {
    environmentId: parsed.environmentId,
    projectId: ProjectId.make(parsed.localId),
  };
}

export function parseScopedThreadKey(key: string): ScopedThreadRef | null {
  const parsed = parseScopedKey(key);
  if (!parsed) {
    return null;
  }
  return {
    environmentId: parsed.environmentId,
    threadId: ThreadId.make(parsed.localId),
  };
}
