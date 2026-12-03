/**
 * Operation names the server's guards emit in `GitManagerBlockedReason.operation`
 * (`apps/server/src/git/manager/guards.rs`). They differ from the request tags
 * (`branch-delete`, `branch-checkout`), which name what the client sends.
 */
export const GUARD_DELETE_BRANCH = "delete-branch";
export const GUARD_RENAME_BRANCH = "rename-branch";
export const GUARD_CHECKOUT = "checkout";
export const GUARD_MERGE = "merge";
export const GUARD_REBASE = "rebase";
export const GUARD_BRANCH_CREATE = "branch-create";
export const GUARD_PUSH = "push";
export const GUARD_SET_UPSTREAM = "set-upstream";
export const GUARD_PUBLISH_BRANCH = "publish-branch";
