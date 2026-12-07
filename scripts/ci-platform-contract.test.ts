// @effect-diagnostics nodeBuiltinImport:off - Workflow contract tests inspect checked-in YAML directly.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";
import { parse as parseYaml } from "yaml";

const REPOSITORY_ROOT = NodePath.resolve(import.meta.dirname, "..");
const CI_WORKFLOW_PATH = NodePath.join(REPOSITORY_ROOT, ".github/workflows/ci.yml");
const RELEASE_WORKFLOW_PATH = NodePath.join(REPOSITORY_ROOT, ".github/workflows/release.yml");
const DESKTOP_UI_WORKFLOW_PATH = NodePath.join(
  REPOSITORY_ROOT,
  ".github/workflows/desktop-ui-smoke.yml",
);
const DESKTOP_UPGRADE_WORKFLOW_PATH = NodePath.join(
  REPOSITORY_ROOT,
  ".github/workflows/desktop-upgrade-smoke.yml",
);
const LINUX_GIT_WORKFLOW_PATH = NodePath.join(
  REPOSITORY_ROOT,
  ".github/workflows/linux-git-compatibility.yml",
);
const PACKAGE_JSON_PATH = NodePath.join(REPOSITORY_ROOT, "package.json");
const SERVER_PACKAGE_JSON_PATH = NodePath.join(REPOSITORY_ROOT, "apps/server/package.json");
const DESKTOP_PACKAGE_JSON_PATH = NodePath.join(REPOSITORY_ROOT, "apps/desktop/package.json");
const RELEASE_GUIDE_PATH = NodePath.join(REPOSITORY_ROOT, "docs/operations/release.md");

interface WorkflowStep {
  readonly env?: Record<string, string>;
  readonly id?: string;
  readonly if?: string;
  readonly name?: string;
  readonly run?: string;
  readonly "timeout-minutes"?: number | string;
  readonly shell?: string;
  readonly uses?: string;
  readonly with?: Record<string, unknown>;
  readonly "working-directory"?: string;
}

interface WorkflowJob {
  readonly env?: Record<string, string>;
  readonly if?: string;
  readonly permissions?: Record<string, string>;
  readonly needs?: string | ReadonlyArray<string>;
  readonly outputs?: Record<string, string>;
  readonly "runs-on"?: string;
  readonly "timeout-minutes"?: number | string;
  readonly strategy?: {
    readonly "fail-fast"?: boolean;
    readonly matrix?: {
      readonly include?: ReadonlyArray<Record<string, string | number>>;
    };
  };
  readonly steps?: ReadonlyArray<WorkflowStep>;
}

interface Workflow {
  readonly concurrency?: {
    readonly group?: string;
    readonly "cancel-in-progress"?: boolean | string;
  };
  readonly on?: Record<string, unknown>;
  readonly jobs?: Record<string, WorkflowJob>;
}

function readWorkflow(path: string): { readonly raw: string; readonly workflow: Workflow } {
  const raw = NodeFS.readFileSync(path, "utf8");
  return { raw, workflow: parseYaml(raw) as Workflow };
}

function requireJob(workflow: Workflow, name: string): WorkflowJob {
  const job = workflow.jobs?.[name];
  if (job === undefined) throw new Error(`Missing workflow job ${name}`);
  return job;
}

/** True on main pushes, manual runs, and pull requests labelled ci:full. */
const FULL_CI =
  "github.event_name != 'pull_request' || contains(github.event.pull_request.labels.*.name, 'ci:full')";

/** CI's native rows: four on every pull request, macOS on main or with ci:full. */
function nativeDesktopRows(workflow: Workflow): ReadonlyArray<Record<string, string | number>> {
  return ["native_desktop", "native_desktop_macos"].flatMap(
    (name) => requireJob(workflow, name).strategy?.matrix?.include ?? [],
  );
}

function allStepCommands(job: WorkflowJob): string {
  return (job.steps ?? [])
    .map((step) => [step.name, step.if, step.run, step.uses, JSON.stringify(step.with)].join("\n"))
    .join("\n");
}

describe("cross-platform CI contract", () => {
  it("cancels superseded pull request runs and lets main runs finish and save caches", () => {
    for (const path of [CI_WORKFLOW_PATH, DESKTOP_UPGRADE_WORKFLOW_PATH]) {
      const { workflow } = readWorkflow(path);
      expect(workflow.concurrency).toEqual({
        group: "${{ github.workflow }}-${{ github.ref }}",
        "cancel-in-progress": "${{ github.event_name == 'pull_request' }}",
      });
    }
    const { workflow } = readWorkflow(LINUX_GIT_WORKFLOW_PATH);
    expect(workflow.concurrency).toEqual({
      group: "${{ github.workflow }}-${{ github.ref }}",
      "cancel-in-progress": "${{ github.event_name == 'pull_request' }}",
    });
  });

  it("runs the macOS legs and seeded upgrades on main, manual runs, and ci:full only", () => {
    for (const path of [CI_WORKFLOW_PATH, DESKTOP_UPGRADE_WORKFLOW_PATH]) {
      const { workflow } = readWorkflow(path);
      // No labeled trigger: a label event would add skipped, passing check
      // runs under the same job names.
      expect(workflow.on?.pull_request).toBeNull();
      expect(workflow.on?.push).toEqual({ branches: ["main"] });
      expect(workflow.on).toHaveProperty("workflow_dispatch");
    }

    const ci = readWorkflow(CI_WORKFLOW_PATH).workflow;
    for (const name of ["check", "test", "release_smoke", "native_desktop", "crash-smoke"]) {
      expect(requireJob(ci, name).if, name).toBeUndefined();
    }
    expect(requireJob(ci, "native_desktop_macos").if).toBe(FULL_CI);
    expect(
      (requireJob(ci, "native_desktop").strategy?.matrix?.include ?? []).map((row) => row.platform),
    ).not.toContain("mac");
    expect(
      (requireJob(ci, "native_desktop_macos").strategy?.matrix?.include ?? []).map(
        (row) => row.platform,
      ),
    ).toEqual(["mac", "mac"]);
    // The macOS job reuses the native steps through a YAML alias.
    expect(requireJob(ci, "native_desktop_macos").steps).toEqual(
      requireJob(ci, "native_desktop").steps,
    );
    const crashOs = String(
      (requireJob(ci, "crash-smoke").strategy?.matrix as { os?: unknown } | undefined)?.os,
    );
    expect(crashOs).toBe(
      `\${{ fromJSON((${FULL_CI}) && '["ubuntu-24.04", "windows-2025", "macos-26"]' || '["ubuntu-24.04", "windows-2025"]') }}`,
    );

    const upgrade = readWorkflow(DESKTOP_UPGRADE_WORKFLOW_PATH).workflow;
    for (const name of ["seeded_upgrade_smoke", "windows_wsl_upgrade_smoke"]) {
      expect(requireJob(upgrade, name).if, name).toBe(FULL_CI);
    }
  });

  it("serializes package tests directly in CI and release preflight", () => {
    const { workflow: releaseWorkflow } = readWorkflow(RELEASE_WORKFLOW_PATH);
    const releaseTestStep = requireJob(releaseWorkflow, "preflight").steps?.find(
      (step) => step.name === "Test",
    );
    expect(releaseTestStep?.run).toBe("vp run -r --concurrency-limit 1 test");

    const { workflow: ciWorkflow } = readWorkflow(CI_WORKFLOW_PATH);
    const ciSteps = requireJob(ciWorkflow, "test").steps ?? [];
    const memoryStepIndex = ciSteps.findIndex(
      (step) => step.name === "Log runner memory before tests",
    );
    expect(memoryStepIndex).toBeGreaterThan(-1);
    expect(ciSteps[memoryStepIndex]?.run).toContain("free -m");

    const expectedCiTestSteps = [
      { name: "Test desktop Rust host", run: "vp run --filter @bibcode/desktop test" },
      { name: "Test server Rust", run: "vp run --filter bibcode test" },
      {
        name: "Test workspace packages",
        run: "vp run --concurrency-limit 1 --filter @bibcode/oxlint-plugin-bibcode --filter @bibcode/contracts --filter @bibcode/shared --filter @bibcode/client-runtime --filter bibcode-relay test",
      },
      { name: "Test web", run: "vp run --filter @bibcode/web test" },
      { name: "Test scripts", run: "vp run --filter @bibcode/scripts test" },
    ] as const;

    let previousIndex = memoryStepIndex;
    const filteredPackages = new Set<string>();
    for (const expected of expectedCiTestSteps) {
      const stepIndex = ciSteps.findIndex((step) => step.name === expected.name);
      expect(stepIndex, expected.name).toBeGreaterThan(previousIndex);
      const actualRun = ciSteps[stepIndex]?.run?.trim().replaceAll(/\s+/g, " ");
      expect(actualRun, expected.name).toBe(expected.run);
      previousIndex = stepIndex;
      for (const match of (actualRun ?? "").matchAll(/--filter\s+(\S+)/g)) {
        if (match[1]) {
          filteredPackages.add(match[1]);
        }
      }
    }

    // Ensure every workspace package with a `test` script is explicitly covered
    // by the split CI test steps so a new package cannot be silently skipped.
    const workspaceManifest = parseYaml(
      NodeFS.readFileSync(NodePath.join(REPOSITORY_ROOT, "pnpm-workspace.yaml"), "utf8"),
    ) as { readonly packages?: ReadonlyArray<string> };
    const workspacePackagesWithTests = new Set<string>();
    for (const pattern of workspaceManifest.packages ?? []) {
      const dirs = pattern.endsWith("/*")
        ? NodeFS.readdirSync(NodePath.join(REPOSITORY_ROOT, pattern.slice(0, -2)), {
            withFileTypes: true,
          })
            .filter((entry) => entry.isDirectory())
            .map((entry) => NodePath.join(REPOSITORY_ROOT, pattern.slice(0, -2), entry.name))
        : [NodePath.join(REPOSITORY_ROOT, pattern)];
      for (const dir of dirs) {
        const pkgPath = NodePath.join(dir, "package.json");
        if (!NodeFS.existsSync(pkgPath)) continue;
        const pkg = JSON.parse(NodeFS.readFileSync(pkgPath, "utf8")) as {
          readonly name?: string;
          readonly scripts?: Record<string, string>;
        };
        if (pkg.name && typeof pkg.scripts?.test === "string") {
          workspacePackagesWithTests.add(pkg.name);
        }
      }
    }
    expect([...filteredPackages].toSorted()).toEqual([...workspacePackagesWithTests].toSorted());
  });

  it("builds test binaries without debug info or symbols in CI and release preflight", () => {
    for (const [path, job] of [
      [CI_WORKFLOW_PATH, "test"],
      [RELEASE_WORKFLOW_PATH, "preflight"],
    ] as const) {
      const { workflow } = readWorkflow(path);

      expect(requireJob(workflow, job).env?.CARGO_PROFILE_TEST_DEBUG).toBe("0");
      expect(requireJob(workflow, job).env?.CARGO_PROFILE_TEST_STRIP).toBe("symbols");
    }
  });

  // Hosted Ubuntu runners vary: a 72 GB cow-root left Test with about 12 GB free
  // (run 41968272427), while a 145 GB root was fine. Strip alone still leaves
  // target near 12 GB. Clear unused preinstalled toolchains before Setup Vite+,
  // Setup Rust, and the Rust cache restore, and fail early under 30 GiB free.
  // Neither job uses Android, .NET, GHC, Boost, or CodeQL.
  it("frees unused runner toolchains before the Rust test build in CI and release preflight", () => {
    for (const [path, job] of [
      [CI_WORKFLOW_PATH, "test"],
      [RELEASE_WORKFLOW_PATH, "preflight"],
    ] as const) {
      const { workflow } = readWorkflow(path);
      const steps = requireJob(workflow, job).steps ?? [];
      const names = steps.map((step) => step.name);
      const free = steps.find((step) => step.name === "Free disk space");

      expect(names.indexOf("Free disk space")).toBeGreaterThan(names.indexOf("Checkout"));
      expect(names.indexOf("Free disk space")).toBeLessThan(names.indexOf("Setup Vite+"));
      expect(names.indexOf("Setup Vite+")).toBeLessThan(names.indexOf("Setup Rust"));
      expect(free?.uses).toBeUndefined();
      expect(free?.run).toContain("df -h /");
      expect(free?.run).toContain("/usr/local/lib/android");
      expect(free?.run).toContain("/usr/share/dotnet");
      expect(free?.run).toContain("/opt/ghc");
      expect(free?.run).toContain("/usr/local/.ghcup");
      expect(free?.run).toContain("/usr/local/share/boost");
      expect(free?.run).toContain('"$AGENT_TOOLSDIRECTORY"/CodeQL');
      expect(free?.run).toContain("sudo docker image prune -af || true");
      expect(free?.run).toContain("::error::");
      expect(free?.run).toMatch(/30 \* 1024 \* 1024/);
    }
  });

  it("configures swap headroom, earlyoom containment, and memory reporting in CI and release preflight", () => {
    for (const [path, job] of [
      [CI_WORKFLOW_PATH, "test"],
      [RELEASE_WORKFLOW_PATH, "preflight"],
    ] as const) {
      const { workflow } = readWorkflow(path);
      const steps = requireJob(workflow, job).steps ?? [];
      const names = steps.map((step) => step.name);
      const aptStep = steps.find((step) => step.name === "Install Tauri Linux dependencies");
      const guardStep = steps.find((step) => step.name === "Configure CI swap and OOM guard");
      const buildReportStep = steps.find((step) => step.name === "Server build memory report");
      const reportStep = steps.find((step) => step.name === "Memory and OOM guard report");

      expect(aptStep?.run, `${path}:${job}`).toContain("earlyoom");
      expect(names.indexOf("Configure CI swap and OOM guard")).toBeGreaterThan(
        names.indexOf("Install Tauri Linux dependencies"),
      );
      expect(guardStep?.run).toContain("/swapfile-ci");
      expect(guardStep?.run).toContain("/sys/module/zswap/parameters");
      expect(guardStep?.run).toContain("max_pool_percent");
      expect(guardStep?.run).toContain("shrinker_enabled");
      expect(guardStep?.run).toContain("::warning::zswap unavailable");
      expect(guardStep?.run).toContain("earlyoom -m 5 -s 50");
      expect(guardStep?.run).toContain("Runner\\.Listener");
      expect(guardStep?.run).toContain("Runner\\.Worker");
      expect(guardStep?.run).toContain("provjobd.*");
      expect(guardStep?.run).toContain("/tmp/ci-memory.log");
      expect(guardStep?.run).toContain("sleep 15");
      expect(buildReportStep?.if, `${path}:${job}`).toContain("always()");
      expect(buildReportStep?.run, `${path}:${job}`).toContain("/tmp/earlyoom.log");
      expect(buildReportStep?.run, `${path}:${job}`).toContain("/tmp/ci-memory.log");
      expect(reportStep?.if).toBe("always()");
      expect(reportStep?.run).toContain("/tmp/earlyoom.log");
      expect(reportStep?.run).toContain("/tmp/ci-memory.log");
    }

    const { workflow: ciWorkflow } = readWorkflow(CI_WORKFLOW_PATH);
    const ciTestJob = requireJob(ciWorkflow, "test");
    expect(ciTestJob.permissions).toEqual({ contents: "read", statuses: "write" });
    const ciSteps = ciTestJob.steps ?? [];
    const ciNames = ciSteps.map((step) => step.name);
    const ciGuardStep = ciSteps.find((step) => step.name === "Configure CI swap and OOM guard");
    const ciMemLogStep = ciSteps.find((step) => step.name === "Log runner memory before tests");
    expect(ciGuardStep?.env?.RUST_CACHE_HIT).toContain("steps.rust_cache.outputs.cache-hit");
    expect(ciGuardStep?.run).toContain("ci/test-telemetry");
    expect(ciGuardStep?.run).toContain("state=success");
    expect(ciGuardStep?.run).toContain("TARGET_INIT_MB");
    expect(ciGuardStep?.run).toContain("CLOUD_VENDOR");
    expect(ciGuardStep?.run).toContain("Zswapped:");
    expect(ciMemLogStep?.run).toContain("lsblk");
    expect(ciMemLogStep?.run).toContain("df -h");

    const expectedCiServerBuilds = [
      {
        name: "Build server Rust library",
        timeout: 25,
        run: "node ../../scripts/run-msvc.mjs cargo test -p bibcode-server --lib --no-run -j 1",
      },
      {
        name: "Build server Rust binaries",
        timeout: 15,
        run: "node ../../scripts/run-msvc.mjs cargo test -p bibcode-server --bins --no-run -j 1",
      },
      {
        name: "Build server Rust integration tests",
        timeout: 20,
        run: "node ../../scripts/run-msvc.mjs cargo test -p bibcode-server --tests --no-run -j 1",
      },
    ] as const;

    let previousIndex = ciNames.indexOf("Test desktop Rust host");
    for (const expected of expectedCiServerBuilds) {
      const stepIndex = ciNames.indexOf(expected.name);
      expect(stepIndex, expected.name).toBeGreaterThan(previousIndex);
      const step = ciSteps[stepIndex];
      expect(step?.["working-directory"], expected.name).toBe("apps/server");
      expect(step?.["timeout-minutes"], expected.name).toBe(expected.timeout);
      expect(step?.run, expected.name).toBe(expected.run);
      previousIndex = stepIndex;
    }
    expect(ciNames.indexOf("Server build memory report")).toBeGreaterThan(previousIndex);
    expect(ciNames.indexOf("Test server Rust")).toBeGreaterThan(
      ciNames.indexOf("Server build memory report"),
    );
    const serverTestStep = ciSteps.find((step) => step.name === "Test server Rust");
    expect(serverTestStep?.["timeout-minutes"]).toBe(30);

    const { workflow: releaseWorkflow } = readWorkflow(RELEASE_WORKFLOW_PATH);
    const releaseSteps = requireJob(releaseWorkflow, "preflight").steps ?? [];
    const releaseNames = releaseSteps.map((step) => step.name);
    const releaseBuildStep = releaseSteps.find((step) => step.name === "Build server Rust tests");
    expect(releaseBuildStep?.["working-directory"]).toBe("apps/server");
    expect(releaseBuildStep?.["timeout-minutes"]).toBe(35);
    expect(releaseBuildStep?.run).toBe(
      "node ../../scripts/run-msvc.mjs cargo test -p bibcode-server --no-run -j 1",
    );
    expect(releaseNames.indexOf("Server build memory report")).toBeGreaterThan(
      releaseNames.indexOf("Build server Rust tests"),
    );
    expect(releaseNames.indexOf("Test")).toBeGreaterThan(
      releaseNames.indexOf("Server build memory report"),
    );
  });

  it("uses default Rust harness threads in standard package and CI commands", () => {
    const serverPackage = JSON.parse(NodeFS.readFileSync(SERVER_PACKAGE_JSON_PATH, "utf8")) as {
      readonly scripts: Record<string, string>;
    };
    const desktopPackage = JSON.parse(NodeFS.readFileSync(DESKTOP_PACKAGE_JSON_PATH, "utf8")) as {
      readonly scripts: Record<string, string>;
    };
    const { raw: ciWorkflow, workflow } = readWorkflow(CI_WORKFLOW_PATH);
    const updaterVerifierStep = requireJob(workflow, "test").steps?.find(
      (step) => step.name === "Updater verifier tests",
    );
    const releaseGuide = NodeFS.readFileSync(RELEASE_GUIDE_PATH, "utf8");

    expect(serverPackage.scripts.test).toBe(
      "node ../../scripts/run-msvc.mjs cargo test -p bibcode-server -j 2",
    );
    expect(desktopPackage.scripts.test).toBe(
      "node ../../scripts/run-msvc.mjs cargo test -p bibcode-desktop -j 2",
    );
    // The package suites cover bibcode-server and bibcode-desktop; a second
    // `cargo test --workspace` pass rebuilt both under unified features.
    expect(updaterVerifierStep?.run).toBe("cargo test -p bibcode-updater-verifier -j 2");
    expect(ciWorkflow).not.toContain("cargo test --workspace");
    expect(ciWorkflow).not.toContain("--test-threads=1");
    expect(releaseGuide).toContain("node scripts/run-msvc.mjs cargo test -p bibcode-desktop -j 2");
    expect(releaseGuide).not.toContain("cargo test -p bibcode-desktop -j 2 -- --test-threads=1");
  });

  it("keeps portable validation on Ubuntu 24.04", () => {
    const { workflow } = readWorkflow(CI_WORKFLOW_PATH);

    for (const name of ["check", "test", "release_smoke"]) {
      expect(requireJob(workflow, name)["runs-on"]).toBe("ubuntu-24.04");
    }
  });

  it("runs the ignored SSH environment integration after building bibcode", () => {
    const { workflow } = readWorkflow(CI_WORKFLOW_PATH);
    const steps = requireJob(workflow, "test").steps ?? [];
    const names = steps.map((step) => step.name);
    const sshStep = steps.find((step) => step.name === "SSH environment integration");

    expect(names.indexOf("SSH environment integration")).toBeGreaterThan(
      names.indexOf("Updater verifier tests"),
    );
    expect(sshStep?.run?.trim().split("\n")).toEqual([
      "cargo test -p bibcode-server --test cli_smoke --no-run -j 2",
      "cargo test -p bibcode-desktop --test ssh_environment -j 2 -- --ignored",
    ]);
  });

  it("budgets Check and Test for a cold Rust cache plus a stalled apt install", () => {
    const { workflow } = readWorkflow(CI_WORKFLOW_PATH);

    // Without the desktop bundle build, Check's steps took 15 minutes at p90;
    // the hosted apt mirror has added up to 26.
    expect(requireJob(workflow, "check")["timeout-minutes"]).toBe(45);
    expect(allStepCommands(requireJob(workflow, "check"))).not.toContain("build:desktop");
    // PR #495 ran in 58.6 minutes with 1-worker CI web tests; pre-building
    // bibcode-server tests at `-j 1` plus apt/setup variance uses a 90-minute
    // budget.
    expect(requireJob(workflow, "test")["timeout-minutes"]).toBe(90);
  });

  it("saves CI Rust build caches from main so pull requests restore them", () => {
    const { workflow } = readWorkflow(CI_WORKFLOW_PATH);

    for (const name of [
      "check",
      "test",
      "native_desktop",
      "native_desktop_macos",
      "crash-smoke",
    ] as const) {
      const step = requireJob(workflow, name).steps?.find(
        (candidate) => candidate.name === "Cache Rust build output",
      );
      expect(step?.uses).toContain("Swatinem/rust-cache@6323deb102c322ba6fcbdcafc7e3dddab59af2b6");
      expect(step?.with?.["save-if"]).toBe("${{ github.ref == 'refs/heads/main' }}");
      expect(step?.with?.["cache-on-failure"]).toBe("true");
      expect(String(step?.with?.workspaces)).toContain(". -> target");
    }
    const linuxGitCache = requireJob(
      readWorkflow(LINUX_GIT_WORKFLOW_PATH).workflow,
      "git_appimage_environment",
    ).steps?.find((candidate) => candidate.name === "Cache Rust build output");
    expect(linuxGitCache?.with?.["save-if"]).toBe("${{ github.ref == 'refs/heads/main' }}");
  });

  it("restores CI's native desktop cache in Release and never saves from a tag", () => {
    const ci = readWorkflow(CI_WORKFLOW_PATH).workflow;
    const nativeCache = requireJob(ci, "native_desktop").steps?.find(
      (step) => step.name === "Cache Rust build output",
    );
    expect(nativeCache?.with?.["shared-key"]).toBe("native-desktop");
    // The same --symbols profile as release.yml, so the cached dependencies match.
    const nativeBuild = requireJob(ci, "native_desktop").steps?.find(
      (step) => step.name === "Build native bundle without publishing",
    );
    expect(nativeBuild?.run).toContain("--symbols");
    expect(requireJob(ci, "native_desktop").env).toBeUndefined();

    const release = readWorkflow(RELEASE_WORKFLOW_PATH).workflow;
    expect(release.jobs?.build_server).toBeUndefined();
    const job = requireJob(release, "build_desktop");
    const cache = job.steps?.find((step) => step.name === "Cache Rust build output");
    expect(cache?.with?.["shared-key"], "build_desktop").toBe("native-desktop");
    expect(cache?.with?.["save-if"], "build_desktop").toBe(false);
    expect(String(cache?.with?.workspaces), "build_desktop").toBe(". -> target\n");
    // Job-level CARGO_* or RUST* env would change the cache key.
    expect(
      Object.keys(job.env ?? {}).filter((key) => /^(CARGO|RUST)/.test(key)),
      "build_desktop",
    ).toEqual([]);
  });

  it("allows native CI to finish host tests, optimized recovery probes, and bundles", () => {
    const { workflow } = readWorkflow(CI_WORKFLOW_PATH);
    for (const name of ["native_desktop", "native_desktop_macos"]) {
      expect(requireJob(workflow, name)["timeout-minutes"]).toBe("${{ matrix.jobTimeoutMinutes }}");
    }
    const matrix = nativeDesktopRows(workflow);
    expect(matrix).toHaveLength(6);
    for (const row of matrix) {
      // macOS builds the unoptimized host test graph and the optimized native
      // package with its symbols.
      // With a Rust cache the macOS rows took 215 and 228 minutes on 2026-11-13.
      // Without a Rust cache the Windows rows took 108 and 113 minutes on the
      // same day, and Windows arm64 was then cancelled at 120 minutes on main.
      const minimum = row.platform === "mac" ? 330 : row.platform === "win" ? 180 : 120;
      expect(row.jobTimeoutMinutes, String(row.label)).toBeGreaterThanOrEqual(minimum);
    }
  });

  it("probes macOS exception recovery without a second desktop build", () => {
    const { workflow } = readWorkflow(CI_WORKFLOW_PATH);
    const probe = requireJob(workflow, "native_desktop").steps?.find(
      (step) => step.name === "Verify macOS release exception recovery",
    );
    expect(probe?.if).toBe("matrix.platform == 'mac'");
    expect(probe?.run).toContain("cargo run --release");
    expect(probe?.run).toContain("-p bibcode-objc-exception-probe");
    // An example of bibcode-desktop would compile the desktop and server
    // graph a second time. No profile overrides: the probe tests the shipped
    // release profile.
    expect(probe?.run).not.toContain("bibcode-desktop");
    expect(probe?.env).toBeUndefined();
    const manifest = NodeFS.readFileSync(
      NodePath.join(REPOSITORY_ROOT, "tools/objc-exception-probe/Cargo.toml"),
      "utf8",
    );
    expect(manifest).not.toMatch(/bibcode-(desktop|server)|tauri/);
    expect(
      NodeFS.existsSync(
        NodePath.join(REPOSITORY_ROOT, "apps/desktop/src-tauri/examples/objc_exception_probe.rs"),
      ),
    ).toBe(false);
  });

  it("runs the macOS server tests off the native desktop job, without saving a cache", () => {
    const { workflow } = readWorkflow(CI_WORKFLOW_PATH);
    const job = requireJob(workflow, "server_tests_macos");
    expect(job.if).toBe(FULL_CI);
    const steps = job.steps ?? [];
    const runs = steps.map((step) => String(step.run ?? "")).join("\n");
    for (const command of [
      "cargo test -p bibcode-server --test git_system_config",
      "-- background_status_ git_stop_ index_lock_cleanup_",
      "-- host_metrics::",
      "--test host_metrics_exit",
      "host_metrics_start_with_the_runtime_and_stop_in_quiesce",
    ]) {
      expect(runs, command).toContain(command);
    }
    const cache = steps.find((step) => String(step.uses ?? "").startsWith("Swatinem/rust-cache@"));
    expect(cache?.with?.["save-if"]).toBe("false");
    // The server's test build is what pushed the macOS rows past their budget.
    const native = (requireJob(workflow, "native_desktop_macos").steps ?? [])
      .filter((step) => !/matrix\.platform == '(win|linux)'/.test(String(step.if ?? "")))
      .map((step) => String(step.run ?? ""))
      .join("\n");
    expect(native).not.toContain("cargo test -p bibcode-server");
  });

  it("builds native desktop bundles on every supported runner and architecture", () => {
    const { workflow } = readWorkflow(CI_WORKFLOW_PATH);
    const matrix = nativeDesktopRows(workflow);

    for (const name of ["native_desktop", "native_desktop_macos"]) {
      expect(requireJob(workflow, name).strategy?.["fail-fast"]).toBe(false);
    }
    expect(matrix).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          runner: "ubuntu-22.04-arm",
          platform: "linux",
          target: "appimage",
          arch: "arm64",
        }),
        expect.objectContaining({
          runner: "ubuntu-22.04",
          platform: "linux",
          target: "appimage",
          arch: "x64",
        }),
        expect.objectContaining({
          runner: "windows-11-vs2026-arm",
          platform: "win",
          target: "nsis",
          arch: "arm64",
        }),
        expect.objectContaining({
          runner: "windows-2025",
          platform: "win",
          target: "nsis",
          arch: "x64",
        }),
        expect.objectContaining({
          runner: "macos-26",
          platform: "mac",
          target: "dmg",
          arch: "arm64",
        }),
        // The release producer's Intel runner, so CI tests what Release builds.
        expect.objectContaining({
          runner: "macos-15-intel",
          platform: "mac",
          target: "dmg",
          arch: "x64",
        }),
      ]),
    );
    expect(matrix).toHaveLength(6);
  });

  it("installs dependencies once in every CI job", () => {
    const { workflow } = readWorkflow(CI_WORKFLOW_PATH);

    for (const name of ["check", "test", "release_smoke"]) {
      const setupStep = requireJob(workflow, name).steps?.find(
        (step) => step.name === "Setup Vite+",
      );
      expect(setupStep?.with?.["run-install"]).toBe(true);
    }

    const nativeSetupStep = requireJob(workflow, "native_desktop").steps?.find(
      (step) => step.name === "Setup Vite+",
    );
    expect(nativeSetupStep?.with?.["run-install"]).toBe(false);
  });

  it("performs frozen install, version assertions, web build, Rust tests, and bundle build", () => {
    const { workflow } = readWorkflow(CI_WORKFLOW_PATH);
    const commands = allStepCommands(requireJob(workflow, "native_desktop"));

    expect(commands).toMatch(/vp install --frozen-lockfile/);
    expect(commands).toMatch(/node --version/);
    expect(commands).toMatch(/vp --version/);
    expect(commands).toMatch(/rustc --version/);
    expect(commands).toMatch(/vp run --filter @bibcode\/web build/);
    expect(commands).toMatch(/vp run --filter @bibcode\/desktop test/);
    expect(commands).toMatch(/node scripts\/build-desktop-artifact\.ts/);
    expect(commands).not.toMatch(/gh release|softprops\/action-gh-release/);
  });

  it("directs Windows desktop Rust host test temp files onto RUNNER_TEMP with default harness threads", () => {
    const { workflow } = readWorkflow(CI_WORKFLOW_PATH);
    const nativeJob = requireJob(workflow, "native_desktop");
    const testStep = nativeJob.steps?.find((step) => step.name === "Test desktop Rust host");

    expect(nativeJob.env).toBeUndefined();
    expect(testStep?.shell).toBe("bash");
    expect(testStep?.run).toContain('if [ "${{ matrix.platform }}" = "win" ]; then');
    expect(testStep?.run).toContain('tmp_dir="$(cygpath -u "$RUNNER_TEMP")/desktop-rust-tests"');
    expect(testStep?.run).toContain('win_tmp="$(cygpath -w "$tmp_dir")"');
    expect(testStep?.run).toContain('export TEMP="$win_tmp"');
    expect(testStep?.run).toContain('export TMP="$win_tmp"');
    expect(testStep?.run).toContain("vp run --filter @bibcode/desktop test");
    expect(testStep?.run).not.toContain("RUST_TEST_THREADS");
    expect(testStep?.run).not.toContain("--test-threads=1");
  });

  it("runs the native desktop E2E support contracts on Windows", () => {
    const { workflow } = readWorkflow(CI_WORKFLOW_PATH);
    const nativeSteps = requireJob(workflow, "native_desktop").steps ?? [];
    const windowsE2eStep = nativeSteps.find(
      (step) => step.name === "Test Windows desktop E2E support contracts",
    );

    expect(windowsE2eStep?.if).toBe("matrix.platform == 'win'");
    expect(windowsE2eStep?.run).toBe(
      "vp test run apps/desktop/e2e/support/test-project.test.ts apps/web/src/components/gitManager/gitManagerRepositoryAvailability.test.ts",
    );
  });

  it("scans only what a manually run branch adds to main for secrets", () => {
    // A manual run has no base or before commit. Scanning the whole history of the branch
    // failed every `gh workflow run ci.yml --ref <branch>` on findings already in the history.
    const { workflow } = readWorkflow(CI_WORKFLOW_PATH);
    const select = requireJob(workflow, "secrets").steps?.find(
      (step) => step.name === "Select commit range",
    );
    expect(select?.run).toContain('range="origin/main..$PUSH_SHA"');
    expect(select?.run).toContain('range="$PR_BASE..$PR_HEAD"');
  });

  it("runs the Windows server tests off the native desktop rows, without saving a cache", () => {
    // A native row compiled bibcode-server five times; the test builds were two of them and
    // ran before the bundle on the same runner. Clippy with --all-targets runs on Linux only,
    // so the check step still proves the Windows server test targets compile under -D warnings.
    const { workflow } = readWorkflow(CI_WORKFLOW_PATH);
    const job = requireJob(workflow, "server_tests_windows");
    expect(job.if).toBeUndefined();
    expect(job["timeout-minutes"]).toBe(90);
    expect(job.strategy?.matrix?.include).toEqual([
      { label: "Windows x64", runner: "windows-2025" },
      { label: "Windows arm64", runner: "windows-11-vs2026-arm" },
    ]);
    const steps = job.steps ?? [];
    const cache = steps.find((step) => String(step.uses ?? "").startsWith("Swatinem/rust-cache@"));
    expect(cache?.with?.["shared-key"]).toBe("native-desktop");
    expect(cache?.with?.["save-if"]).toBe("false");
    const windowsSteps = steps.filter((step) => String(step.name).endsWith("(Windows)"));
    expect(windowsSteps.map((step) => step.name)).toEqual([
      "Run Git system configuration tests (Windows)",
      "Run background Git index lock tests (Windows)",
      "Run review prompt argument tests (Windows)",
      "Run host metrics tests (Windows)",
    ]);
    const check = steps.findIndex(
      (step) => step.name === "Check Windows server test targets compile",
    );
    expect(steps[check]?.run).toBe(
      "node scripts/run-msvc.mjs cargo check -p bibcode-server --all-targets",
    );
    expect(steps[check + 1]?.name).toBe("Run Git system configuration tests (Windows)");
    const runs = allStepCommands(job);
    // Nothing else runs beside the compiler in this job, so it may use every core.
    expect(runs).not.toContain("-j 2");
    // The second filter runs the test that proves a timeout prints the terminal output.
    expect(runs).toContain(
      "cargo test -p bibcode-server --test windows_terminal_shims -- review_prompt_shim_ shim_timeout_",
    );
    // Each host metrics command fails the step when its filter matches no test.
    expect(runs).toContain("counted exactly-one");

    const native = requireJob(workflow, "native_desktop").steps ?? [];
    expect(native.filter((step) => String(step.name).endsWith("(Windows)"))).toEqual([]);
    const nativeRuns = allStepCommands(requireJob(workflow, "native_desktop"));
    expect(nativeRuns).not.toContain("cargo test -p bibcode-server");
    expect(nativeRuns).not.toContain("cargo check -p bibcode-server");
  });

  it("builds CI bundles with 16 codegen units for the workspace crates and a heartbeat", () => {
    const { workflow } = readWorkflow(CI_WORKFLOW_PATH);
    const build = requireJob(workflow, "native_desktop").steps?.find(
      (step) => step.name === "Build native bundle without publishing",
    );
    const run = String(build?.run);
    expect(build?.shell).toBe("bash");
    // The shipped single unit compiles bibcode-server on one core. A package override changes
    // no dependency fingerprint, so the cache Release restores stays valid.
    expect(run).toContain("--workspace-codegen-units 16");
    // One line a minute, with the memory of each compiler and linker where ps can report it.
    expect(run).toContain("sleep 60");
    expect(run).toContain("ps -Ao rss=,comm=");
    // The trap runs under `bash -e`: a heartbeat that already died must not fail a good build.
    expect(run).toMatch(/trap 'kill "\$heartbeat" 2>\/dev\/null \|\| true; [^']*' EXIT/);
    expect(run).toContain("::notice title=Bundle build::");
    // The build's own exit code must reach the step.
    expect(run).not.toContain("set +e");
    expect(run).not.toMatch(/build-desktop-artifact\.ts[^\n]*\|\|/);

    // Release ships the profile in Cargo.toml.
    expect(readWorkflow(RELEASE_WORKFLOW_PATH).raw).not.toContain("--workspace-codegen-units");
  });

  it("saves the pnpm store cache from main only, in every workflow", () => {
    // A pull request's entry is readable only by that pull request and still counts against
    // the repository's cache limit, where it pushes out the main entries every run restores.
    const directory = NodePath.join(REPOSITORY_ROOT, ".github/workflows");
    const cached: string[] = [];
    for (const file of NodeFS.readdirSync(directory).filter((name) => name.endsWith(".yml"))) {
      const { workflow } = readWorkflow(NodePath.join(directory, file));
      for (const [name, job] of Object.entries(workflow.jobs ?? {})) {
        for (const step of job.steps ?? []) {
          if (!String(step.uses ?? "").startsWith("voidzero-dev/setup-vp@")) continue;
          if (step.with?.cache !== true) continue;
          cached.push(`${file} ${name}`);
          expect(step.with["cache-save"], `${file} ${name}`).toBe(
            "${{ github.ref == 'refs/heads/main' }}",
          );
        }
      }
    }
    expect(cached.length).toBeGreaterThan(0);
  });

  it("installs the full official Linux Tauri prerequisite set", () => {
    const { workflow } = readWorkflow(CI_WORKFLOW_PATH);
    const commands = allStepCommands(requireJob(workflow, "native_desktop"));

    for (const dependency of [
      "build-essential",
      "curl",
      "wget",
      "file",
      "libxdo-dev",
      "libssl-dev",
      "libgtk-3-dev",
      "libwebkit2gtk-4.1-dev",
      "libayatana-appindicator3-dev",
      "librsvg2-dev",
      "patchelf",
    ]) {
      expect(commands).toContain(dependency);
    }
    expect(commands).not.toContain("libappindicator3-dev");
  });

  it("installs xdg-utils in every Linux AppImage build workflow", () => {
    const jobs = [
      requireJob(readWorkflow(CI_WORKFLOW_PATH).workflow, "native_desktop"),
      requireJob(readWorkflow(RELEASE_WORKFLOW_PATH).workflow, "build_desktop"),
      requireJob(readWorkflow(DESKTOP_UI_WORKFLOW_PATH).workflow, "desktop_ui_smoke"),
      requireJob(readWorkflow(DESKTOP_UPGRADE_WORKFLOW_PATH).workflow, "seeded_upgrade_smoke"),
    ];

    for (const job of jobs) {
      expect(allStepCommands(job)).toContain("xdg-utils");
    }
  });

  it("installs the allowlisted GStreamer plugin packages in every Linux AppImage build workflow", () => {
    const jobs = [
      requireJob(readWorkflow(CI_WORKFLOW_PATH).workflow, "native_desktop"),
      requireJob(readWorkflow(RELEASE_WORKFLOW_PATH).workflow, "build_desktop"),
      requireJob(readWorkflow(DESKTOP_UI_WORKFLOW_PATH).workflow, "desktop_ui_smoke"),
      requireJob(readWorkflow(DESKTOP_UPGRADE_WORKFLOW_PATH).workflow, "seeded_upgrade_smoke"),
    ];

    for (const job of jobs) {
      // Each apt-get install command, with its backslash-continued lines.
      const installs = (allStepCommands(job).match(/apt-get install(?:\\\n|[^\n])*/g) ?? []).join(
        "\n",
      );
      for (const dependency of [
        "gstreamer1.0-plugins-base",
        "gstreamer1.0-plugins-good",
        "gstreamer1.0-alsa",
      ]) {
        expect(installs).toContain(dependency);
      }
      // The bundle takes only allowlisted files, but the build should not ask for these sets.
      for (const excluded of [
        "gstreamer1.0-plugins-bad",
        "gstreamer1.0-plugins-ugly",
        "gstreamer1.0-libav",
      ]) {
        expect(installs).not.toContain(excluded);
      }
    }
  });

  it("bundles only an allowlist of core, base and good GStreamer plugins", () => {
    const wrapper = NodeFS.readFileSync(
      NodePath.join(REPOSITORY_ROOT, "scripts/tauri/linuxdeploy-plugin-gstreamer.sh"),
      "utf8",
    );
    const block =
      /# BEGIN BIBCODE GSTREAMER PLUGINS\n([\s\S]*?)# END BIBCODE GSTREAMER PLUGINS/.exec(
        wrapper,
      )?.[1];
    const entries = (block ?? "").split("\n").filter((line) => /^\s+libgst/.test(line));

    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      // Every entry names its plugin set and why it is there.
      expect(entry).toMatch(
        /^\s+libgst[a-z0-9]+\.so\s+# (core|base|good|base \(gstreamer1\.0-alsa\)): \S/,
      );
    }
    const plugins = entries.map((entry) => entry.trim().split(/\s+/)[0]);
    // An encoder the app never uses (LAME carries a GPL file) and plugins outside core/base/good.
    for (const excluded of ["libgstlame.so", "libgstlibav.so", "libgstfaad.so", "libgstx264.so"]) {
      expect(plugins).not.toContain(excluded);
    }
    // The smoke compares the built AppImage with this list rather than a copy of it.
    const smoke = allStepCommands(
      requireJob(readWorkflow(DESKTOP_UI_WORKFLOW_PATH).workflow, "desktop_ui_smoke"),
    );
    expect(smoke).toContain("scripts/tauri/linuxdeploy-plugin-gstreamer.sh --list-plugins");
  });
});

const HEAD_SHA = "a".repeat(40);
const CI_RUN_URL = "https://github.com/o/r/actions/runs/7/job/9";

interface CiLookupFixture {
  readonly checkRuns?: ReadonlyArray<{ app: string; conclusion: string; url: string }>;
  readonly run?: { path: string; event: string; head_sha: string };
}

/**
 * Runs release.yml's "Find CI Test result" script against a fake `gh` that
 * answers from fixture JSON through the real `jq` (as `gh --jq` does) and a
 * fake `git` that reports HEAD_SHA. Returns the step's GITHUB_OUTPUT.
 */
function runCiTestLookup(fixture: CiLookupFixture): string {
  const { workflow } = readWorkflow(RELEASE_WORKFLOW_PATH);
  const script = requireJob(workflow, "preflight").steps?.find(
    (step) => step.id === "ci_tests",
  )?.run;
  if (!script) throw new Error("Find CI Test result step missing");
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ci-lookup-"));
  try {
    const bin = NodePath.join(dir, "bin");
    NodeFS.mkdirSync(bin);
    if (fixture.checkRuns) {
      NodeFS.writeFileSync(
        NodePath.join(dir, "check-runs.json"),
        JSON.stringify({
          check_runs: fixture.checkRuns.map((run) => ({
            app: { slug: run.app },
            conclusion: run.conclusion,
            details_url: run.url,
          })),
        }),
      );
    }
    if (fixture.run) {
      NodeFS.writeFileSync(NodePath.join(dir, "run-7.json"), JSON.stringify(fixture.run));
    }
    NodeFS.writeFileSync(
      NodePath.join(bin, "gh"),
      [
        "#!/usr/bin/env bash",
        'case "$2" in',
        `  "repos/o/r/commits/${HEAD_SHA}/check-runs?"*) file="$FIXTURES/check-runs.json" ;;`,
        '  repos/o/r/actions/runs/*) file="$FIXTURES/run-${2##*/}.json" ;;',
        '  *) echo "unexpected gh call: $*" >&2; exit 2 ;;',
        "esac",
        '[[ -f "$file" ]] || { echo "HTTP 404" >&2; exit 1; }',
        'jq -r "$4" "$file"',
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    NodeFS.writeFileSync(NodePath.join(bin, "git"), `#!/bin/sh\necho ${HEAD_SHA}\n`, {
      mode: 0o755,
    });
    const output = NodePath.join(dir, "output");
    NodeFS.writeFileSync(output, "");
    NodeChildProcess.execFileSync(
      "bash",
      ["--noprofile", "--norc", "-eo", "pipefail", "-c", script],
      {
        env: {
          ...process.env,
          PATH: `${bin}${NodePath.delimiter}${process.env.PATH ?? ""}`,
          FIXTURES: dir,
          GITHUB_OUTPUT: output,
          GITHUB_REPOSITORY: "o/r",
        },
        stdio: ["ignore", "ignore", "ignore"],
      },
    );
    return NodeFS.readFileSync(output, "utf8");
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
}

// oxlint-disable-next-line bibcode/no-global-process-runtime -- The fake gh and git stubs need a Unix shell and the host jq.
const IS_WINDOWS = NodeOS.platform() === "win32";
const HAS_BASH_AND_JQ =
  !IS_WINDOWS && NodeChildProcess.spawnSync("jq", ["--version"], { stdio: "ignore" }).status === 0;

describe("cross-platform release contract", () => {
  it.skipIf(!HAS_BASH_AND_JQ)(
    "trusts only a successful Test from a push or manual ci.yml run on the same commit",
    () => {
      const green = { app: "github-actions", conclusion: "success", url: CI_RUN_URL };
      const pushRun = { path: ".github/workflows/ci.yml", event: "push", head_sha: HEAD_SHA };

      expect(runCiTestLookup({ checkRuns: [green], run: pushRun })).toBe("green=true\n");
      expect(
        runCiTestLookup({ checkRuns: [green], run: { ...pushRun, event: "workflow_dispatch" } }),
      ).toBe("green=true\n");

      // Everything else runs the tests.
      for (const fixture of [
        { checkRuns: [green], run: { ...pushRun, event: "pull_request" } },
        { checkRuns: [green], run: { ...pushRun, path: ".github/workflows/other.yml" } },
        { checkRuns: [green], run: { ...pushRun, head_sha: "b".repeat(40) } },
        { checkRuns: [{ ...green, conclusion: "failure" }], run: pushRun },
        { checkRuns: [{ ...green, conclusion: "skipped" }], run: pushRun },
        { checkRuns: [{ ...green, app: "some-app" }], run: pushRun },
        { checkRuns: [], run: pushRun },
        { checkRuns: [green] },
        {},
      ] satisfies ReadonlyArray<CiLookupFixture>) {
        expect(runCiTestLookup(fixture), JSON.stringify(fixture)).toBe("");
      }
    },
    // Eleven bash and jq runs: about 4.4 s on an idle machine, past the 5 s default under load.
    30_000,
  );

  it("skips the preflight test run only when CI's Test passed for the same commit", () => {
    const { workflow } = readWorkflow(RELEASE_WORKFLOW_PATH);
    const preflight = requireJob(workflow, "preflight");
    const steps = preflight.steps ?? [];
    const names = steps.map((step) => step.name);
    const lookup = steps.find((step) => step.name === "Find CI Test result");
    const test = steps.find((step) => step.name === "Test");

    expect(preflight.permissions).toEqual({ contents: "read", checks: "read", actions: "read" });
    expect(names.indexOf("Find CI Test result")).toBeLessThan(names.indexOf("Test"));
    expect(lookup?.run).toContain("sha=$(git rev-parse HEAD)");
    expect(lookup?.run).toContain("check-runs?check_name=Test&filter=latest");
    expect(lookup?.run).toContain('.conclusion == "success"');
    // A pull request run uses a workflow file the pull request can edit.
    expect(lookup?.run).toContain('"$run_info" == ".github/workflows/ci.yml push $sha"');
    expect(lookup?.run).toContain(
      '"$run_info" == ".github/workflows/ci.yml workflow_dispatch $sha"',
    );
    expect(lookup?.run).not.toContain("pull_request");
    expect(test?.if).toBe(
      "steps.release_meta.outputs.validate_only != 'true' && steps.ci_tests.outputs.green != 'true'",
    );
  });

  it("gives the publication preflight enough time for a cold full test graph", () => {
    const { workflow } = readWorkflow(RELEASE_WORKFLOW_PATH);

    expect(requireJob(workflow, "preflight")["timeout-minutes"]).toBeGreaterThanOrEqual(60);
  });

  it("installs the pinned Rust toolchain before parallel preflight typechecks", () => {
    const { workflow } = readWorkflow(RELEASE_WORKFLOW_PATH);
    const steps = requireJob(workflow, "preflight").steps ?? [];
    const setupRustIndex = steps.findIndex((step) => step.name === "Setup Rust");
    const typecheckIndex = steps.findIndex((step) => step.name === "Typecheck");

    expect(setupRustIndex).toBeGreaterThan(-1);
    expect(typecheckIndex).toBeGreaterThan(setupRustIndex);
    expect(steps[setupRustIndex]?.uses).toBe(
      "dtolnay/rust-toolchain@18f0487477426dce244608110aa2660c2893deb7",
    );
  });

  it("builds AppImage on Ubuntu 22.04 with the complete Linux prerequisites", () => {
    const { workflow } = readWorkflow(RELEASE_WORKFLOW_PATH);
    const build = requireJob(workflow, "build_desktop");
    const linux = (build.strategy?.matrix?.include ?? []).find(
      (entry) => entry.platform === "linux" && entry.arch === "x64",
    );
    const commands = allStepCommands(build);

    expect(linux?.runner).toBe("ubuntu-22.04");
    expect(commands).toContain("libayatana-appindicator3-dev");
    expect(commands).not.toContain("libappindicator3-dev");
    expect(commands).toContain("patchelf");
  });

  it("verifies complete ad-hoc signatures before publishing macOS DMGs", () => {
    const { workflow } = readWorkflow(RELEASE_WORKFLOW_PATH);
    const steps = requireJob(workflow, "build_desktop").steps ?? [];
    const buildIndex = steps.findIndex((step) => step.name === "Build desktop artifact");
    const verifyIndex = steps.findIndex(
      (step) => step.name === "Verify macOS ad-hoc application signature",
    );
    const collectIndex = steps.findIndex((step) => step.name === "Collect release assets");
    const verify = steps[verifyIndex];

    expect(verifyIndex).toBeGreaterThan(buildIndex);
    expect(collectIndex).toBeGreaterThan(verifyIndex);
    expect(verify?.if).toBe("matrix.platform == 'mac'");
    expect(verify?.run).toContain("set -euo pipefail");
    expect(verify?.run).toContain("shopt -s nullglob");
    expect(verify?.run).toContain("if (( ${#dmg_paths[@]} != 1 )); then");
    expect(verify?.run).toContain("hdiutil attach -readonly -nobrowse -noautoopen");
    expect(verify?.run).toContain("if (( ${#app_paths[@]} != 1 )); then");
    expect(verify?.run).toContain("codesign --verify --deep --strict --verbose=4");
    expect(verify?.run).toContain("Signature=adhoc");
    expect(verify?.run).toContain("TeamIdentifier=not set");
    expect(verify?.run).toContain("trap cleanup EXIT");
    expect(verify?.run).toContain(
      'hdiutil detach "$mount_dir" >/dev/null 2>&1 || hdiutil detach -force "$mount_dir"',
    );
    expect(verify?.run).not.toContain("attached=");
  });

  it("classifies only numeric stable releases as updater candidates", () => {
    const { workflow } = readWorkflow(RELEASE_WORKFLOW_PATH);
    const preflight = requireJob(workflow, "preflight");
    const releaseMeta = preflight.steps?.find((step) => step.name === "Resolve release version");
    const run = releaseMeta?.run ?? "";

    expect(preflight.outputs?.is_update_candidate).toBe(
      "${{ steps.release_meta.outputs.is_update_candidate }}",
    );
    expect(run).toMatch(
      /release_channel=nightly[\s\S]*is_prerelease=true[\s\S]*is_update_candidate=false/,
    );
    expect(run).toMatch(
      /if \[\[ "\$version" =~ \^\[0-9\][\s\S]*is_prerelease=false[\s\S]*is_update_candidate=true[\s\S]*else[\s\S]*is_prerelease=true[\s\S]*is_update_candidate=false/,
    );
  });

  it("signs and collects updater artifacts only for updater candidates", () => {
    const { workflow } = readWorkflow(RELEASE_WORKFLOW_PATH);
    const build = requireJob(workflow, "build_desktop");
    const commands = allStepCommands(build);
    const releaseAssets = build.steps?.find((step) => step.name === "Collect release assets");
    const signingCheck = build.steps?.find(
      (step) => step.name === "Verify stable updater signing configuration",
    );

    expect(build.env?.TAURI_SIGNING_PRIVATE_KEY).toBe(
      "${{ needs.preflight.outputs.is_update_candidate == 'true' && secrets.TAURI_SIGNING_PRIVATE_KEY || '' }}",
    );
    expect(build.env?.TAURI_SIGNING_PRIVATE_KEY_PASSWORD).toBe(
      "${{ needs.preflight.outputs.is_update_candidate == 'true' && secrets.TAURI_SIGNING_PRIVATE_KEY_PASSWORD || '' }}",
    );
    expect(signingCheck?.if).toBe("needs.preflight.outputs.is_update_candidate == 'true'");
    expect(commands).toMatch(/TAURI_SIGNING_PRIVATE_KEY/);
    expect(commands).toMatch(/TAURI_SIGNING_PRIVATE_KEY_PASSWORD/);
    expect(commands).toMatch(
      /needs\.preflight\.outputs\.is_update_candidate[^]*args\+=\(--updater\)/,
    );
    expect(releaseAssets?.run).toMatch(/release\/\*\.app\.tar\.gz/);
    expect(releaseAssets?.run).toMatch(/release\/\*\.AppImage/);
    expect(releaseAssets?.run).toMatch(/release\/\*\.exe/);
    expect(releaseAssets?.run).toMatch(/release\/\*\.sig/);
    expect(releaseAssets?.run).toMatch(/release\/updater-\*\.json/);
    expect(releaseAssets?.run).toMatch(/is_update_candidate/);
  });

  it("builds a six-target desktop release matrix without a standalone server matrix", () => {
    const { workflow } = readWorkflow(RELEASE_WORKFLOW_PATH);
    const desktop = requireJob(workflow, "build_desktop");
    const relayConfig = requireJob(workflow, "relay_public_config");
    const release = requireJob(workflow, "release");

    expect(workflow.jobs?.build_server).toBeUndefined();
    expect(relayConfig.needs).toBe("preflight");
    expect(desktop.needs).toEqual(["preflight", "relay_public_config"]);
    // Both macOS builds need more than 90 minutes when their Rust cache is cold.
    expect(desktop["timeout-minutes"]).toBe("${{ matrix.jobTimeoutMinutes }}");
    expect(desktop.strategy?.matrix?.include).toEqual([
      {
        label: "macOS arm64",
        runner: "macos-26",
        platform: "mac",
        target: "dmg",
        arch: "arm64",
        jobTimeoutMinutes: 150,
      },
      {
        label: "macOS x64",
        runner: "macos-15-intel",
        platform: "mac",
        target: "dmg",
        arch: "x64",
        jobTimeoutMinutes: 150,
      },
      {
        label: "Linux arm64",
        runner: "ubuntu-22.04-arm",
        platform: "linux",
        target: "appimage",
        arch: "arm64",
        jobTimeoutMinutes: 90,
      },
      {
        label: "Linux x64",
        runner: "ubuntu-22.04",
        platform: "linux",
        target: "appimage",
        arch: "x64",
        jobTimeoutMinutes: 90,
      },
      {
        label: "Windows arm64",
        runner: "windows-11-vs2026-arm",
        platform: "win",
        target: "nsis",
        arch: "arm64",
        jobTimeoutMinutes: 90,
      },
      {
        label: "Windows x64",
        runner: "windows-2025",
        platform: "win",
        target: "nsis",
        arch: "x64",
        jobTimeoutMinutes: 90,
      },
    ]);
    expect(release.needs).toEqual(["preflight", "build_desktop"]);
    expect(release.if).toBeDefined();
    expect(release.if).not.toContain("needs.build_server");

    const evaluateReleaseIf = (context: {
      failure: boolean;
      cancelled: boolean;
      preflightResult: string;
      buildDesktopResult: string;
      validateOnly: string;
    }): boolean => {
      const inner = release.if!.replace(/^\$\{\{\s*|\s*\}\}$/g, "");
      const expr = inner
        .replaceAll("failure()", JSON.stringify(context.failure))
        .replaceAll("cancelled()", JSON.stringify(context.cancelled))
        .replaceAll("needs.preflight.result", JSON.stringify(context.preflightResult))
        .replaceAll("needs.build_desktop.result", JSON.stringify(context.buildDesktopResult))
        .replaceAll("needs.preflight.outputs.validate_only", JSON.stringify(context.validateOnly));
      if (!/^[a-zA-Z0-9_'"\s!&|=()]+$/.test(expr)) {
        throw new Error(`Unexpected tokens in release.if expression: ${expr}`);
      }
      return Boolean(new Function(`return (${expr});`)());
    };

    for (const validateOnly of ["true", "false"]) {
      expect(
        evaluateReleaseIf({
          failure: false,
          cancelled: false,
          preflightResult: "success",
          buildDesktopResult: "success",
          validateOnly,
        }),
      ).toBe(true);
      expect(
        evaluateReleaseIf({
          failure: false,
          cancelled: false,
          preflightResult: "success",
          buildDesktopResult: "failure",
          validateOnly,
        }),
      ).toBe(false);
    }

    const releaseCommands = allStepCommands(release);
    expect(releaseCommands).not.toContain("server-*");
    expect(releaseCommands).not.toContain("release-downloads/server");
    expect(releaseCommands).not.toContain("minisign");
    expect(releaseCommands).not.toContain("BIBCODE_SERVER_SIGNING_");
  });

  it("cryptographically verifies every updater payload before creating a stable draft", () => {
    const { workflow } = readWorkflow(RELEASE_WORKFLOW_PATH);
    const steps = requireJob(workflow, "release").steps ?? [];
    const setupRustIndex = steps.findIndex((step) => step.name === "Setup Rust");
    const manifestIndex = steps.findIndex((step) => step.name === "Build Tauri update manifest");
    const verifyIndex = steps.findIndex((step) => step.name === "Verify Tauri update signatures");
    const draftIndex = steps.findIndex((step) => step.name === "Publish stable release");
    const verify = steps[verifyIndex];

    expect(setupRustIndex).toBeGreaterThan(-1);
    expect(manifestIndex).toBeGreaterThan(setupRustIndex);
    expect(verifyIndex).toBeGreaterThan(manifestIndex);
    expect(draftIndex).toBeGreaterThan(verifyIndex);
    expect(verify?.if).toBe("needs.preflight.outputs.is_update_candidate == 'true'");
    expect(verify?.run).toContain(
      "cargo run --locked -p bibcode-updater-verifier -- apps/desktop/src-tauri/tauri.release.conf.json release-assets/latest.json release-assets",
    );
  });

  it("requires a second manually approved stable run before publication", () => {
    const { raw, workflow } = readWorkflow(RELEASE_WORKFLOW_PATH);
    const preflight = requireJob(workflow, "preflight");
    const release = requireJob(workflow, "release");
    const requireDraft = release.steps?.find(
      (step) => step.name === "Require inspected stable draft",
    );
    const prepareDraft = release.steps?.find(
      (step) => step.name === "Prepare stable release assets",
    );
    const createDraft = release.steps?.find((step) => step.name === "Publish stable release");
    const createFirstDraft = release.steps?.find(
      (step) => step.name === "Publish first stable release",
    );
    const verifyDraft = release.steps?.find(
      (step) => step.name === "Verify stable draft release assets",
    );
    const publish = release.steps?.find((step) => step.name === "Publish approved stable release");

    expect(raw).toMatch(
      /publish:\s*\n\s+description:[^\n]+\n\s+required: false\n\s+default: false\n\s+type: boolean/,
    );
    expect(preflight.outputs?.publish_requested).toBe(
      "${{ steps.release_meta.outputs.publish_requested }}",
    );
    expect(requireDraft?.if).toContain("needs.preflight.outputs.validate_only != 'true'");
    expect(requireDraft?.if).toContain(
      "needs.preflight.outputs.release_channel == 'stable' && needs.preflight.outputs.publish_requested == 'true'",
    );
    expect(requireDraft?.run).toMatch(/gh release view[^]*isDraft/);
    for (const draftStep of [createDraft, createFirstDraft]) {
      expect(draftStep?.if).toContain("needs.preflight.outputs.validate_only != 'true'");
      expect(draftStep?.if).toContain("needs.preflight.outputs.publish_requested != 'true'");
    }
    for (const verifyStep of [prepareDraft, verifyDraft]) {
      expect(verifyStep?.if).toContain("needs.preflight.outputs.validate_only != 'true'");
      expect(verifyStep?.if).toContain("needs.preflight.outputs.release_channel == 'stable'");
      expect(verifyStep?.if).not.toContain("publish_requested != 'true'");
    }
    const steps = release.steps ?? [];
    expect(steps.indexOf(prepareDraft!)).toBeLessThan(steps.indexOf(verifyDraft!));
    expect(steps.indexOf(verifyDraft!)).toBeLessThan(steps.indexOf(publish!));
    expect(publish?.if).toContain("needs.preflight.outputs.validate_only != 'true'");
    expect(publish?.if).toContain(
      "needs.preflight.outputs.release_channel == 'stable' && needs.preflight.outputs.publish_requested == 'true'",
    );
    expect(publish?.run).toMatch(/gh release edit[^]*--draft=false/);
    expect(publish?.run).toMatch(/IS_UPDATE_CANDIDATE[^]*--latest/);
  });

  it("does not reintroduce scheduled nightly releases", () => {
    const ci = readWorkflow(CI_WORKFLOW_PATH);
    const release = readWorkflow(RELEASE_WORKFLOW_PATH);

    expect(ci.workflow.on?.schedule).toBeUndefined();
    expect(release.workflow.on?.schedule).toBeUndefined();
    expect(release.raw).toMatch(/workflow_dispatch:/);
    expect(release.raw).toMatch(/- nightly/);
  });
});

describe("packaged desktop UI smoke contract", () => {
  it("is manual and reusable without scheduled or release publishing triggers", () => {
    const { raw, workflow } = readWorkflow(DESKTOP_UI_WORKFLOW_PATH);

    expect(workflow.on?.workflow_dispatch).toBeDefined();
    expect(workflow.on?.workflow_call).toBeDefined();
    expect(workflow.on?.schedule).toBeUndefined();
    expect(raw).not.toMatch(/softprops\/action-gh-release|gh release|npm publish/);
  });

  it("builds and tests packaged applications on all supported native runners", () => {
    const { workflow } = readWorkflow(DESKTOP_UI_WORKFLOW_PATH);
    const smoke = requireJob(workflow, "desktop_ui_smoke");
    const matrix = smoke.strategy?.matrix?.include ?? [];
    const commands = allStepCommands(smoke);

    expect(smoke.strategy?.["fail-fast"]).toBe(false);
    expect(matrix).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          runner: "ubuntu-22.04-arm",
          platform: "linux",
          arch: "arm64",
        }),
        expect.objectContaining({ runner: "ubuntu-22.04", platform: "linux", arch: "x64" }),
        expect.objectContaining({
          runner: "windows-11-vs2026-arm",
          platform: "win",
          arch: "arm64",
        }),
        expect.objectContaining({ runner: "windows-2025", platform: "win", arch: "x64" }),
        expect.objectContaining({ runner: "macos-26", platform: "mac", arch: "arm64" }),
        expect.objectContaining({
          runner: "macos-26-intel",
          platform: "mac",
          arch: "x64",
        }),
      ]),
    );
    expect(matrix).toHaveLength(6);
    expect(commands).toMatch(/vp install --frozen-lockfile/);
    expect(commands).toMatch(/test:ui:build/);
    expect(commands).toMatch(/test:ui:desktop/);
    // The specs ask for exact viewports up to 1800x1050; a smaller screen silently shrinks them.
    expect(commands).toContain(
      "xvfb-run --auto-servernum -s '-screen 0 1920x1080x24' vp run test:ui:desktop",
    );
    expect(commands).toMatch(/hdiutil attach/);
    expect(commands).toMatch(/hdiutil detach/);
    expect(commands).toContain("-name 'BiBCode.app'");
    expect(commands).toContain('"BiBCode.exe", "bibcode-desktop.exe"');
    expect(commands).not.toMatch(/bundle\/macos.*\.app/);
    expect(commands).toMatch(/always\(\)/);
    expect(commands).toMatch(/actions\/upload-artifact/);
  });

  it("resolves runner temporary paths only where the runner context is available", () => {
    const { workflow } = readWorkflow(DESKTOP_UI_WORKFLOW_PATH);
    const smoke = requireJob(workflow, "desktop_ui_smoke");
    const runStep = smoke.steps?.find((step) => step.name === "Run packaged desktop UI smoke");

    expect(JSON.stringify(smoke.env ?? {})).not.toContain("runner.temp");
    expect(runStep?.env?.BIBCODE_E2E_ARTIFACT_DIR).toBe(
      "${{ runner.temp }}/bibcode-desktop-ui-artifacts",
    );
  });

  it("exports an absolute Linux AppImage path to the packaged UI harness", () => {
    const { workflow } = readWorkflow(DESKTOP_UI_WORKFLOW_PATH);
    const smoke = requireJob(workflow, "desktop_ui_smoke");
    const resolveStep = smoke.steps?.find((step) => step.name === "Resolve Linux AppImage");

    expect(resolveStep?.run).toContain(
      'find "$GITHUB_WORKSPACE/target/${{ matrix.rustTarget }}/release/bundle/appimage"',
    );
    expect(resolveStep?.run).toContain('echo "BIBCODE_E2E_APP_PATH=$app_path"');
  });

  it("extracts the completed Linux AppImage and rejects a bundled Wayland client", () => {
    const { workflow } = readWorkflow(DESKTOP_UI_WORKFLOW_PATH);
    const steps = requireJob(workflow, "desktop_ui_smoke").steps ?? [];
    const resolveIndex = steps.findIndex((step) => step.name === "Resolve Linux AppImage");
    const verifyIndex = steps.findIndex(
      (step) => step.name === "Verify Linux AppImage portability",
    );
    const runIndex = steps.findIndex((step) => step.name === "Run packaged desktop UI smoke");
    const verify = steps[verifyIndex];

    expect(resolveIndex).toBeGreaterThan(-1);
    expect(verifyIndex).toBeGreaterThan(resolveIndex);
    expect(runIndex).toBeGreaterThan(verifyIndex);
    expect(verify?.if).toBe("matrix.platform == 'linux'");
    expect(verify?.shell).toBe("bash");
    expect(verify?.run).toContain('"$BIBCODE_E2E_APP_PATH" --appimage-extract');
    expect(verify?.run).toContain("-name 'libwayland-client.so*'");
    expect(verify?.run).toContain("trap cleanup EXIT");
    expect(verify?.run).toContain("exit 1");
  });

  it("uploads native packages and only bounded UI evidence", () => {
    const { workflow } = readWorkflow(DESKTOP_UI_WORKFLOW_PATH);
    const smoke = requireJob(workflow, "desktop_ui_smoke");
    const packageStep = smoke.steps?.find(
      (step) => step.name === "Upload packaged desktop application",
    );
    const evidenceStep = smoke.steps?.find(
      (step) => step.name === "Upload desktop UI screenshots and logs",
    );
    const packagePaths = String(packageStep?.with?.path);
    const evidencePaths = String(evidenceStep?.with?.path);

    expect(packageStep?.if).toBe("always()");
    expect(packagePaths).toContain(
      "target/${{ matrix.rustTarget }}/release/bundle/appimage/*.AppImage",
    );
    expect(packagePaths).toContain("target/${{ matrix.rustTarget }}/release/bundle/nsis/*.exe");
    expect(packagePaths).toContain("target/${{ matrix.rustTarget }}/release/bundle/dmg/*.dmg");
    expect(evidencePaths).toContain("/*.png");
    expect(evidencePaths).toContain("/*.log");
    expect(evidencePaths).not.toContain("/state/");
  });
});

describe("seeded packaged desktop upgrade contract", () => {
  it("exposes the seeded upgrade harness as a repository command", () => {
    const packageJson = JSON.parse(NodeFS.readFileSync(PACKAGE_JSON_PATH, "utf8")) as {
      readonly scripts?: Record<string, string>;
    };

    expect(packageJson.scripts?.["test:desktop:upgrade"]).toBe(
      "node scripts/seeded-desktop-upgrade-smoke.ts",
    );
  });

  it("is release-blocking on the exact supported updater matrix", () => {
    const { workflow } = readWorkflow(DESKTOP_UPGRADE_WORKFLOW_PATH);
    const smoke = requireJob(workflow, "seeded_upgrade_smoke");

    expect(workflow.on?.pull_request).toBeDefined();
    expect(workflow.on?.workflow_dispatch).toBeDefined();
    expect(smoke.strategy?.["fail-fast"]).toBe(false);
    expect(smoke.strategy?.matrix?.include).toEqual([
      {
        label: "Linux arm64 AppImage",
        runner: "ubuntu-22.04-arm",
        platform: "linux",
        arch: "arm64",
        bundle: "appimage",
        jobTimeoutMinutes: 240,
        harnessTimeoutMinutes: 225,
      },
      {
        label: "Linux x64 AppImage",
        runner: "ubuntu-22.04",
        platform: "linux",
        arch: "x64",
        bundle: "appimage",
        jobTimeoutMinutes: 240,
        harnessTimeoutMinutes: 225,
      },
      {
        label: "Windows arm64 NSIS",
        runner: "windows-11-vs2026-arm",
        platform: "win",
        arch: "arm64",
        bundle: "nsis",
        jobTimeoutMinutes: 240,
        harnessTimeoutMinutes: 225,
      },
      {
        label: "Windows x64 NSIS",
        runner: "windows-2025",
        platform: "win",
        arch: "x64",
        bundle: "nsis",
        jobTimeoutMinutes: 240,
        harnessTimeoutMinutes: 225,
      },
      {
        label: "macOS arm64",
        runner: "macos-26",
        platform: "mac",
        arch: "arm64",
        bundle: "dmg",
        jobTimeoutMinutes: 360,
        harnessTimeoutMinutes: 345,
      },
      {
        label: "macOS x64",
        runner: "macos-26-intel",
        platform: "mac",
        arch: "x64",
        bundle: "dmg",
        jobTimeoutMinutes: 360,
        harnessTimeoutMinutes: 345,
      },
    ]);
  });

  it("budgets three cold Intel packages and retains setup, every upgrade lane, and evidence", () => {
    const { workflow } = readWorkflow(DESKTOP_UPGRADE_WORKFLOW_PATH);
    const smoke = requireJob(workflow, "seeded_upgrade_smoke");
    expect(smoke["timeout-minutes"]).toBe("${{ matrix.jobTimeoutMinutes }}");
    const intel = smoke.strategy?.matrix?.include?.find(
      (row) => row.platform === "mac" && row.arch === "x64",
    );
    // Three bounded builds into one shared Cargo target, three bounded frozen installs, plus an hour
    // for setup, runtime verification, evidence retention, and cleanup.
    expect(intel?.jobTimeoutMinutes).toBe(3 * 90 + 3 * 10 + 60);
    // The harness step ends 15 minutes before the job so setup overruns still leave the
    // always-run evidence upload time to collect build-timings.txt.
    const harness = smoke.steps?.find(
      (step) =>
        step.name === "Run previous-stable, protected-baseline, and remote-install upgrades",
    );
    expect(harness?.["timeout-minutes"]).toBe("${{ matrix.harnessTimeoutMinutes }}");
    for (const row of smoke.strategy?.matrix?.include ?? []) {
      expect(row.harnessTimeoutMinutes, String(row.label)).toBe(Number(row.jobTimeoutMinutes) - 15);
    }
    expect(requireJob(workflow, "windows_wsl_upgrade_smoke")["timeout-minutes"]).toBe(240);
    expect(smoke.steps?.map((step) => step.name)).toEqual([
      "Checkout complete release history",
      "Setup Vite+",
      "Setup Rust",
      "Install Linux packaged-updater prerequisites",
      "Install frozen dependencies",
      "Resolve previous stable and isolated candidate versions",
      "Generate ephemeral updater signing key",
      "Audit Windows processes and keep crash dumps",
      "Run previous-stable, protected-baseline, and remote-install upgrades",
      "Upload bounded seeded-upgrade evidence",
      "Upload Windows crash dumps",
    ]);
    // Only Windows lanes keep dumps, and only for a week: they hold process memory.
    const dumps = smoke.steps?.find((step) => step.name === "Upload Windows crash dumps");
    expect(dumps?.if).toBe("always() && matrix.platform == 'win'");
    expect(dumps?.with?.["retention-days"]).toBe(7);
    const commands = allStepCommands(smoke);
    expect(commands).toContain("--restart-timeout-ms 180000");
    // The harness builds into its own run-root target, which a cache cannot warm.
    expect(commands).not.toContain("rust-cache");
  });

  it("runs both seeded lanes with ephemeral signing and bounded redacted evidence", () => {
    const { raw, workflow } = readWorkflow(DESKTOP_UPGRADE_WORKFLOW_PATH);
    const smoke = requireJob(workflow, "seeded_upgrade_smoke");
    const commands = allStepCommands(smoke);

    expect(commands).toContain("scripts/resolve-previous-release-tag.ts");
    expect(commands).toContain("scripts/seeded-desktop-upgrade-smoke.ts");
    expect(commands).toContain("--previous-tag");
    expect(commands).toContain("--candidate-version");
    expect(commands).toContain('--current-tag "v2147483647.0.0"');
    expect(commands).not.toContain("apps/desktop/package.json");
    expect(commands).toContain("TAURI_SIGNING_PRIVATE_KEY");
    expect(commands).toContain("TAURI_SIGNING_PRIVATE_KEY_PASSWORD");
    expect(raw).toContain("previous-stable");
    expect(raw).toContain("protected-baseline");
    expect(raw).not.toMatch(
      /cat\s+.*(?:private|signing).*key|echo\s+["']?\$(?:TAURI_SIGNING_PRIVATE_KEY|key_password)["']?\s*(?:$|[|>])/m,
    );

    const evidence = smoke.steps?.find(
      (step) => step.name === "Upload bounded seeded-upgrade evidence",
    );
    expect(evidence?.if).toBe("always()");
    // A harness that fails before writing evidence reports its own error, not
    // "No files were found".
    expect(evidence?.with?.["if-no-files-found"]).toBe("warn");
    expect(String(evidence?.with?.path)).toContain("/evidence/");
    expect(String(evidence?.with?.path)).not.toMatch(/state\.sqlite|\/data\//);
  });

  it("runs WSL identity coverage or records the unavailable capability reason", () => {
    const { workflow } = readWorkflow(DESKTOP_UPGRADE_WORKFLOW_PATH);
    const wsl = requireJob(workflow, "windows_wsl_upgrade_smoke");
    const commands = allStepCommands(wsl);

    expect(wsl["runs-on"]).toBe("windows-2025");
    expect(commands).toContain("wsl --status");
    expect(commands).toContain("capability_reason");
    expect(commands).toContain("GITHUB_STEP_SUMMARY");
    expect(commands).toContain("--wsl");
    expect(commands).toContain("scripts/seeded-desktop-upgrade-smoke.ts");
    expect(commands).toContain("cargo build -p bibcode-server --bin bibcode --release");
    expect(commands).toContain("BIBCODE_WSL_SERVER_BINARY");
    expect(commands).toContain('--current-tag "v2147483647.0.0"');
  });
});

describe("release symbols and crash smoke contract", () => {
  const symbolProfile = [
    "CARGO_PROFILE_RELEASE_STRIP=none",
    "CARGO_PROFILE_RELEASE_DEBUG=line-tables-only",
  ];

  function stepNamed(job: WorkflowJob, name: string): WorkflowStep {
    const step = job.steps?.find((candidate) => candidate.name === name);
    if (step === undefined) throw new Error(`Missing workflow step ${name}`);
    return step;
  }

  function stepIndex(job: WorkflowJob, name: string): number {
    return (job.steps ?? []).findIndex((step) => step.name === name);
  }

  it("installs dump_syms and minidump-stackwalk at pinned versions only", () => {
    for (const path of [CI_WORKFLOW_PATH, RELEASE_WORKFLOW_PATH]) {
      const { raw } = readWorkflow(path);
      const installs = raw.match(/cargo install (?:dump_syms|minidump-stackwalk)[^\n]*/g) ?? [];
      expect(installs.length).toBeGreaterThan(0);
      for (const install of installs) {
        expect(install).toMatch(
          /^cargo install (?:dump_syms --locked --version 2\.3\.9|minidump-stackwalk --locked --version 0\.27\.0)$/,
        );
      }
    }
  });

  it("crashes, dumps, and symbolicates the smoke binary on every OS", () => {
    const { workflow } = readWorkflow(CI_WORKFLOW_PATH);
    const job = requireJob(workflow, "crash-smoke");
    const crash = stepNamed(job, "Crash the smoke binary");
    const symbolicate = stepNamed(job, "Symbolicate the dump");
    const upload = stepNamed(job, "Upload crash smoke evidence");

    expect(job.strategy?.["fail-fast"]).toBe(false);
    const os = String((job.strategy?.matrix as { os?: unknown } | undefined)?.os);
    for (const runner of ["ubuntu-24.04", "windows-2025", "macos-26"]) expect(os).toContain(runner);
    expect(stepIndex(job, "Install pinned symbol tools")).toBeLessThan(
      stepIndex(job, "Crash the smoke binary"),
    );
    // Every multi-command step runs in bash, which stops at the first failure on every OS.
    for (const step of job.steps ?? []) {
      if ((step.run ?? "").trim().includes("\n")) expect(step.shell, step.name).toBe("bash");
    }
    expect(crash.env?.CRASH_SMOKE_OUT).toBe("${{ runner.temp }}/crash-smoke");
    for (const setting of symbolProfile) expect(crash.run).toContain(setting);
    expect(crash.run).toContain('RUSTFLAGS="-C link-arg=-Wl,--build-id=sha1"');
    expect(crash.run).toContain("CARGO_PROFILE_RELEASE_SPLIT_DEBUGINFO=packed");
    // CI-only build speed: the shipped profile in Cargo.toml is unchanged.
    expect(job["timeout-minutes"]).toBe(60);
    expect(crash.run).toContain(
      "export CARGO_PROFILE_RELEASE_LTO=off CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16",
    );
    expect(crash.run).toContain(
      "node scripts/run-msvc.mjs cargo test -p bibcode-server --test crash_smoke --release",
    );
    expect(symbolicate.env?.CRASH_SMOKE_OUT).toBe(crash.env?.CRASH_SMOKE_OUT);
    expect(symbolicate.run).toContain("node scripts/dump-symbols.ts");
    expect(symbolicate.run).toContain("--dsym target/release/crash-smoke.dSYM");
    expect(symbolicate.run).toContain("--pdb target/release/crash_smoke.pdb");
    expect(symbolicate.run).toContain("minidump-stackwalk --json");
    expect(symbolicate.run).toContain("grep -q crash_here_in_named_function");
    // BiBCode's own symbolication, from the release build the crash step made, names it too.
    expect(symbolicate.run).toContain(
      '"$bibcode" profiler symbolicate "$(basename "${dumps[0]}" .dmp)"',
    );
    expect(symbolicate.run).toContain('--symbols "$out/symbols" --json --base-dir "$out"');
    expect(symbolicate.run).toContain(
      'grep -q crash_here_in_named_function "$out/symbolicate.json"',
    );
    // No dump fails with its count, Linux proves a sha1 build-id, and the caller is unwound by CFI.
    expect(symbolicate.run).toContain("shopt -s nullglob");
    expect(symbolicate.run).toContain("Expected one minidump in");
    expect(symbolicate.run).toContain("Build ID: [0-9a-f]{40}$");
    expect(symbolicate.run).toContain('name(caller) !== "crash_smoke::main"');
    expect(symbolicate.run).toContain('caller?.trust !== "cfi"');
    expect(upload.if).toBe("failure()");
    expect(upload.with?.path).toBe("${{ runner.temp }}/crash-smoke");
  });

  it("dumps desktop symbols during the artifact build and publishes their archive", () => {
    const { workflow } = readWorkflow(RELEASE_WORKFLOW_PATH);
    const build = requireJob(workflow, "build_desktop");

    expect(stepIndex(build, "Install dump_syms")).toBeLessThan(
      stepIndex(build, "Build desktop artifact"),
    );
    expect(stepNamed(build, "Build desktop artifact").run).toContain("--symbols");
    expect(stepNamed(build, "Collect release assets").run).toContain(
      '"release/bibcode-desktop-symbols-*.zip"',
    );
  });

  it("omits standalone server symbol builds from release.yml while keeping CI server tests and desktop upgrades active", () => {
    const { raw: releaseRaw, workflow: release } = readWorkflow(RELEASE_WORKFLOW_PATH);
    const { workflow: ci } = readWorkflow(CI_WORKFLOW_PATH);
    const { workflow: upgrade } = readWorkflow(DESKTOP_UPGRADE_WORKFLOW_PATH);

    expect(release.jobs?.build_server).toBeUndefined();
    expect(releaseRaw).not.toContain("bibcode-server-symbols-");
    expect(releaseRaw).not.toContain("scripts/build-server-artifact.ts");
    expect(releaseRaw).not.toContain("scripts/smoke-server-distribution.ts");
    expect(releaseRaw).not.toContain("scripts/test-linux-server-package.ts");

    expect(requireJob(ci, "server_tests_windows")).toBeDefined();
    expect(requireJob(ci, "server_tests_macos")).toBeDefined();
    expect(requireJob(ci, "crash-smoke")).toBeDefined();
    expect(requireJob(upgrade, "seeded_upgrade_smoke")).toBeDefined();
    expect(requireJob(upgrade, "windows_wsl_upgrade_smoke")).toBeDefined();
  });

  it("gives the release job time to move the symbol archives", () => {
    const { workflow } = readWorkflow(RELEASE_WORKFLOW_PATH);

    expect(requireJob(workflow, "release")["timeout-minutes"]).toBeGreaterThanOrEqual(25);
  });

  it("downloads desktop artifacts into isolated directories and rejects duplicate basenames", () => {
    const { workflow } = readWorkflow(RELEASE_WORKFLOW_PATH);
    const releaseJob = requireJob(workflow, "release");
    const download = stepNamed(releaseJob, "Download all desktop artifacts");
    const merge = stepNamed(releaseJob, "Merge isolated release artifacts");

    expect(download.with?.["merge-multiple"]).toBe(false);
    expect(merge.run).toContain("find release-downloads/desktop -mindepth 2 -type f -print0");

    // Exercise the real shell merge snippet against two per-artifact directories with a collision.
    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "bibcode-merge-dup-"));
    try {
      const first = NodePath.join(tmpDir, "release-downloads/desktop/desktop-a");
      const second = NodePath.join(tmpDir, "release-downloads/desktop/desktop-b");
      NodeFS.mkdirSync(first, { recursive: true });
      NodeFS.mkdirSync(second, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(first, "BiBCode_1.0.0_x64.dmg"), "a");
      NodeFS.writeFileSync(NodePath.join(second, "BiBCode_1.0.0_x64.dmg"), "b");
      const result = NodeChildProcess.spawnSync("bash", ["-c", merge.run ?? ""], {
        cwd: tmpDir,
        encoding: "utf8",
      });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("Duplicate release asset basename: BiBCode_1.0.0_x64.dmg");
    } finally {
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
