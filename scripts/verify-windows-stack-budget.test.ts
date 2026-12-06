// @effect-diagnostics nodeBuiltinImport:off - These tests create temporary PE binaries and Breakpad symbol stores.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  SYNTHETIC_PE_TEXT_RVA,
  SYNTHETIC_PE_XDATA_RVA,
  syntheticPeArm64,
  syntheticPeX64,
} from "./lib/binary-fixtures.ts";
import { parsePeImage, PeStackDecodeError } from "./lib/windows-pe-stack.ts";
import {
  WindowsStackBudgetError,
  classifyPollFutureArg,
  extractDesktopCommandInventory,
  functionDirectlyCallsAnyRva,
  indexSymFunctionsStream,
  inspectFunctionCallsToRvas,
  isDesktopTauriResponderFuture,
  isWorkerDropGlueSymbol,
  normalizeWindowsArchToken,
  parseVerifyWindowsStackArgs,
  resolveMatchingSymPath,
  stripGenericArgs,
  verifyWindowsStackBudget,
} from "./verify-windows-stack-budget.ts";

const REPO_ROOT = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const REAL_COMMANDS_DIR = NodePath.join(REPO_ROOT, "apps", "desktop", "src-tauri", "src");

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

interface SyntheticFnSpec {
  readonly symName: string;
  readonly stackBytes: number;
  readonly inlines?: readonly {
    readonly name: string;
    readonly offsetInFn?: number;
    readonly size?: number;
    readonly inlineDepth?: number;
  }[];
  readonly useChkstk?: boolean;
  readonly chkstkProbeMismatchBytes?: number;
  readonly probeOnlyChkstk?: boolean;
  readonly corruptArm64AllocZ?: boolean;
  readonly corruptX64Unwind?: boolean;
  readonly framelessLeaf?: boolean;
  readonly spModifyingThunk?: boolean;
  readonly rawCodeBytes?: Buffer;
  readonly exactSize?: number;
  readonly customRva?: number;
  readonly callTargetSym?: string;
  readonly tailCallTargetSym?: string;
  readonly isMergedFunc?: boolean;
  readonly publicAliasForSym?: string;
  /** Optional explicit shared RVA slot key so two symbols fold onto one physical .pdata RVA. */
  readonly foldGroup?: string | undefined;
}

interface BuiltStackFixture {
  readonly arch: "x64" | "arm64";
  readonly binaryPath: string;
  readonly symbolsStore: string;
  readonly symPath: string;
  readonly debugId: string;
  readonly guidHex: string;
  readonly age: number;
}

function packX64UnwindAlloc(stackBytes: number, prologLen: number): Buffer {
  const slots: number[] = [];
  if (stackBytes > 0) {
    if (stackBytes <= 128 && stackBytes % 8 === 0) {
      slots.push((prologLen & 0xff) | ((0x02 | (((stackBytes / 8 - 1) & 0x0f) << 4)) << 8));
    } else if (stackBytes % 8 === 0 && stackBytes / 8 <= 0xffff) {
      slots.push((prologLen & 0xff) | (0x01 << 8));
      slots.push(stackBytes / 8);
    } else {
      slots.push((prologLen & 0xff) | (0x11 << 8));
      slots.push(stackBytes & 0xffff);
      slots.push((stackBytes >>> 16) & 0xffff);
    }
  }
  const padded = (slots.length + 1) & ~1;
  const buf = Buffer.alloc(4 + padded * 2);
  buf.writeUInt8(1, 0); // v1, flags=0
  buf.writeUInt8(prologLen & 0xff, 1);
  buf.writeUInt8(slots.length, 2);
  slots.forEach((slot, i) => {
    buf.writeUInt16LE(slot & 0xffff, 4 + i * 2);
  });
  return buf;
}

function pushArm64AllocOpcode(opcodes: number[], alignedBytes: number): void {
  const units16 = alignedBytes / 16;
  if (units16 <= 0) {
    return;
  }
  if (units16 <= 31) {
    opcodes.push(units16);
  } else if (units16 <= 2047) {
    opcodes.push(0xc0 | ((units16 >>> 8) & 0x07), units16 & 0xff);
  } else {
    opcodes.push(0xe0, (units16 >>> 16) & 0xff, (units16 >>> 8) & 0xff, units16 & 0xff);
  }
}

function packArm64XdataAlloc(options: {
  readonly funcLenBytes: number;
  readonly stackBytes: number;
  readonly probedBytes?: number;
  readonly useChkstk: boolean;
  readonly corruptAllocZ: boolean;
  readonly saveLinkReg?: boolean;
}): Buffer {
  const opcodes: number[] = [];
  if (options.corruptAllocZ) {
    opcodes.push(0xdf, 0x01);
  } else if (options.useChkstk) {
    const fixedAligned = Math.ceil(options.stackBytes / 16) * 16;
    const probeUnits16 = Math.ceil((options.probedBytes ?? options.stackBytes) / 16);
    if (fixedAligned > 0) {
      pushArm64AllocOpcode(opcodes, fixedAligned); // sub sp, sp, x15, lsl #4 (1 insn)
    } else {
      opcodes.push(0xe3); // sub sp, sp, x15, lsl #4 (probeOnlyChkstk)
    }
    opcodes.push(0xe3, 0xe3); // movz + bl
    if (probeUnits16 > 0xffff) {
      opcodes.push(0xe3); // movk
    }
  } else if (options.stackBytes > 0) {
    const aligned = Math.ceil(options.stackBytes / 16) * 16;
    const hiBytes = Math.floor(aligned / 4096) * 4096;
    const loBytes = aligned % 4096;
    if (hiBytes > 0) {
      pushArm64AllocOpcode(opcodes, hiBytes);
    }
    if (loBytes > 0) {
      pushArm64AllocOpcode(opcodes, loBytes);
    }
  }
  if (!options.corruptAllocZ && options.saveLinkReg) {
    opcodes.push(0x81); // save_fplr_x 16 (stp x29, x30, [sp, #-16]!) in reverse prolog order
  }
  opcodes.push(0xe4);
  const codeWords = Math.ceil(opcodes.length / 4);
  const buf = Buffer.alloc((1 + codeWords) * 4);
  const word0 = ((options.funcLenBytes / 4) & 0x3ffff) | (1 << 21) | ((codeWords & 0x1f) << 27);
  buf.writeUInt32LE(word0 >>> 0, 0);
  Buffer.from(opcodes).copy(buf, 4);
  return buf;
}

function writeArm64SpAdjust(
  buf: Buffer,
  offset: number,
  isSub: boolean,
  alignedBytes: number,
): number {
  if (alignedBytes <= 0) {
    return 0;
  }
  const base = isSub ? 0xd10003ff : 0x910003ff;
  const hi = Math.floor(alignedBytes / 4096);
  const lo = alignedBytes % 4096;
  let written = 0;
  if (hi > 0) {
    buf.writeUInt32LE((base | (1 << 22) | ((hi & 0xfff) << 10)) >>> 0, offset + written);
    written += 4;
  }
  if (lo > 0) {
    buf.writeUInt32LE((base | ((lo & 0xfff) << 10)) >>> 0, offset + written);
    written += 4;
  }
  return written;
}

function buildCompliantFixture(options: {
  readonly workDir: string;
  readonly arch: "x64" | "arm64";
  readonly guidHex?: string;
  readonly age?: number;
  readonly pdbName?: string;
  readonly pdbPath?: string;
  readonly sizeOfStackReserve?: bigint;
  readonly dispatcherOrdinal?: number;
  readonly secondDispatcher?: boolean;
  readonly omitDispatcher?: boolean;
  readonly omitWorkerCommands?: ReadonlySet<string>;
  readonly omitUiCommands?: ReadonlySet<string>;
  readonly omitAnchors?: ReadonlySet<string>;
  readonly foldPairs?: ReadonlyMap<string, string>;
  readonly publicAliasTargets?: ReadonlyMap<string, string>;
  readonly stackOverrides?: ReadonlyMap<string, number>;
  readonly chkstkFns?: ReadonlySet<string>;
  readonly probeOnlyChkstkFns?: ReadonlySet<string>;
  readonly framelessLeafCommands?: ReadonlySet<string>;
  readonly framelessAnchors?: ReadonlySet<string>;
  readonly zeroPdataSymbols?: ReadonlySet<string>;
  readonly omitInlineBridgeCommands?: ReadonlySet<string>;
  readonly specializedInlineSpawnForMerged?: boolean;
  readonly omitStartupBackendInline?: boolean;
  readonly omitAsyncSpawn?: boolean;
  readonly noInlineSpawnCommands?: ReadonlySet<string>;
  readonly rawPollOverrideSymbol?: string;
  readonly extraSpecs?: readonly SyntheticFnSpec[];
  readonly omitPublicChkstk?: boolean;
  readonly chkstkFuncSym?: string;
  readonly omitDefaultWorkerAnchors?: boolean;
  readonly useDropGlueCell?: boolean;
  readonly dispatcherExtraInlines?: readonly {
    readonly name: string;
    readonly offsetInFn?: number;
    readonly size?: number;
  }[];
  readonly corruptAllocZFn?: string;
  readonly includeStackCfi?: boolean;
}): BuiltStackFixture {
  NodeFS.mkdirSync(options.workDir, { recursive: true });
  const inventory = extractDesktopCommandInventory(REAL_COMMANDS_DIR);
  const guidHex = (options.guidHex ?? "112233445566778899AABBCCDDEEFF00").toUpperCase();
  const age = options.age ?? 0x1a;
  const pdbName = options.pdbName ?? "bibcode_desktop.pdb";
  const pdbPath = options.pdbPath ?? `D:\\build\\target\\release\\${pdbName}`;
  const debugId = `${guidHex}${age.toString(16)}`;
  const dispatcherOrd = options.dispatcherOrdinal ?? 3;

  const specs: SyntheticFnSpec[] = [];
  const stackOf = (name: string, fallback = 4_096): number =>
    options.stackOverrides?.get(name) ?? fallback;

  if (!options.omitAnchors?.has("setup_desktop_app")) {
    const setupInlines: { readonly name: string; readonly offsetInFn?: number }[] = [];
    if (!options.omitStartupBackendInline) {
      setupInlines.push({ name: "bibcode_desktop_lib::startup_backend_task", offsetInFn: 4 });
    }
    setupInlines.push({ name: "bibcode_desktop_lib::startup_update_checks_task", offsetInFn: 8 });
    specs.push({
      symName: "bibcode_desktop_lib::setup_desktop_app",
      stackBytes: stackOf("setup_desktop_app", 8_192),
      framelessLeaf: options.framelessAnchors?.has("setup_desktop_app") ?? false,
      inlines: setupInlines,
    });
  }
  // Outer .setup closure (optional distinct frame when stackOverrides has outer_setup)
  if (options.stackOverrides?.has("outer_setup")) {
    specs.push({
      symName: "bibcode_desktop_lib::run::closure$1",
      stackBytes: options.stackOverrides.get("outer_setup")!,
      inlines: [{ name: "bibcode_desktop_lib::setup_desktop_app", offsetInFn: 4 }],
    });
  }
  if (!options.omitAnchors?.has("startup_backend_task")) {
    specs.push({
      symName: "bibcode_desktop_lib::startup_backend_task::async_fn$0",
      stackBytes: stackOf("startup_backend_task_worker", 16_384),
    });
  }
  if (!options.omitAnchors?.has("startup_update_checks_task")) {
    specs.push({
      symName: "bibcode_desktop_lib::startup_update_checks_task::async_fn$0",
      stackBytes: stackOf("startup_update_checks_task_worker", 12_288),
    });
  }
  if (options.stackOverrides?.has("startup_backend_spawn")) {
    specs.push({
      symName: "tauri::async_runtime::spawn<bibcode_desktop_lib::startup_backend_task>",
      stackBytes: options.stackOverrides.get("startup_backend_spawn")!,
    });
  }
  if (options.stackOverrides?.has("startup_update_spawn")) {
    specs.push({
      symName: "tauri::async_runtime::spawn<bibcode_desktop_lib::startup_update_checks_task>",
      stackBytes: options.stackOverrides.get("startup_update_spawn")!,
    });
  }

  // Exit anchors
  if (!options.omitAnchors?.has("handle_desktop_run_event")) {
    specs.push({
      symName: "bibcode_desktop_lib::handle_desktop_run_event",
      stackBytes: stackOf("handle_desktop_run_event", 4_096),
    });
  }
  if (options.stackOverrides?.has("outer_run")) {
    specs.push({
      symName: "bibcode_desktop_lib::run::closure$2",
      stackBytes: options.stackOverrides.get("outer_run")!,
      inlines: [{ name: "bibcode_desktop_lib::handle_desktop_run_event", offsetInFn: 4 }],
    });
  }
  if (!options.omitAnchors?.has("block_on")) {
    specs.push({
      symName:
        "tauri::async_runtime::block_on<bibcode_desktop_lib::prepare_desktop_runtime_for_exit::async_fn$0>",
      stackBytes: stackOf("block_on", 2_048),
    });
  }
  if (!options.omitAnchors?.has("prepare_desktop_runtime_for_exit")) {
    specs.push({
      symName: "bibcode_desktop_lib::prepare_desktop_runtime_for_exit::async_fn$0",
      stackBytes: stackOf("prepare_desktop_runtime_for_exit", 2_048),
    });
  }

  // Dispatcher closure(s) in bibcode_desktop_lib::run
  const dispatcherInlines: { readonly name: string; readonly offsetInFn?: number }[] = [
    { name: "tauri::ipc::CommandArg::from_command", offsetInFn: 4 },
  ];
  for (const syncCmd of inventory.sync) {
    if (options.omitUiCommands?.has(syncCmd)) {
      continue;
    }
    const publicTargetCmd = options.publicAliasTargets?.get(syncCmd);
    if (publicTargetCmd !== undefined) {
      specs.push({
        symName: `bibcode_desktop_lib::run::closure$${dispatcherOrd}::closure$${syncCmd}`,
        stackBytes: 0,
        publicAliasForSym: `bibcode_desktop_lib::run::closure$${dispatcherOrd}::closure$${publicTargetCmd}`,
      });
      continue;
    }
    const isMergedTarget = [...(options.publicAliasTargets?.values() ?? [])].includes(syncCmd);
    if (
      options.stackOverrides?.has(`ui:${syncCmd}`) ||
      options.foldPairs?.has(syncCmd) ||
      options.framelessLeafCommands?.has(syncCmd) ||
      isMergedTarget
    ) {
      specs.push({
        symName: `bibcode_desktop_lib::run::closure$${dispatcherOrd}::closure$${syncCmd}`,
        stackBytes: stackOf(`ui:${syncCmd}`, 2_048),
        framelessLeaf: options.framelessLeafCommands?.has(syncCmd) ?? false,
        isMergedFunc: isMergedTarget,
        inlines: options.omitInlineBridgeCommands?.has(syncCmd)
          ? []
          : [{ name: `bibcode_desktop_lib::bridge::${syncCmd}`, offsetInFn: 4 }],
        foldGroup: options.foldPairs?.get(syncCmd),
      });
    } else {
      dispatcherInlines.push({ name: `bibcode_desktop_lib::bridge::${syncCmd}`, offsetInFn: 8 });
    }
  }
  for (const asyncCmd of inventory.async) {
    if (!options.omitUiCommands?.has(asyncCmd)) {
      const publicTargetCmd = options.publicAliasTargets?.get(asyncCmd);
      if (publicTargetCmd !== undefined) {
        specs.push({
          symName: `bibcode_desktop_lib::run::closure$${dispatcherOrd}::closure$${asyncCmd}`,
          stackBytes: 0,
          publicAliasForSym: `bibcode_desktop_lib::run::closure$${dispatcherOrd}::closure$${publicTargetCmd}`,
        });
      } else {
        const isMergedTarget = [...(options.publicAliasTargets?.values() ?? [])].includes(asyncCmd);
        const cmdInlines: { readonly name: string; readonly offsetInFn?: number }[] = [];
        if (!options.omitInlineBridgeCommands?.has(asyncCmd)) {
          cmdInlines.push({ name: `bibcode_desktop_lib::bridge::${asyncCmd}`, offsetInFn: 4 });
        }
        if (!options.omitAsyncSpawn && !options.noInlineSpawnCommands?.has(asyncCmd)) {
          cmdInlines.push({
            name:
              isMergedTarget && !options.specializedInlineSpawnForMerged
                ? "tauri::async_runtime::spawn"
                : `tauri::async_runtime::spawn<bibcode_desktop_lib::bridge::${asyncCmd}>`,
            offsetInFn: 8,
          });
        }
        specs.push({
          symName: `bibcode_desktop_lib::run::closure$${dispatcherOrd}::closure$${asyncCmd}`,
          stackBytes: stackOf(`ui:${asyncCmd}`, 2_048),
          inlines: cmdInlines,
          isMergedFunc: isMergedTarget,
          foldGroup: options.foldPairs?.get(asyncCmd),
        });
      }
    }
    if (!options.omitWorkerCommands?.has(asyncCmd)) {
      const workerSym = `bibcode_desktop_lib::bridge::${asyncCmd}::async_fn$0`;
      const isProbeOnly = options.probeOnlyChkstkFns?.has(asyncCmd) ?? false;
      specs.push({
        symName: workerSym,
        stackBytes: stackOf(`worker:${asyncCmd}`, 16_384),
        useChkstk: (options.chkstkFns?.has(asyncCmd) ?? false) || isProbeOnly,
        probeOnlyChkstk: isProbeOnly,
        corruptArm64AllocZ: options.corruptAllocZFn === asyncCmd,
      });
    }
  }

  if (!options.omitDispatcher) {
    specs.push({
      symName: `bibcode_desktop_lib::run::closure$${dispatcherOrd}`,
      stackBytes: stackOf("dispatcher", 8_192),
      framelessLeaf: options.framelessAnchors?.has("dispatcher") ?? false,
      inlines: [...dispatcherInlines, ...(options.dispatcherExtraInlines ?? [])],
    });
  }
  if (options.secondDispatcher) {
    specs.push({
      symName: `bibcode_desktop_lib::run::closure$${dispatcherOrd + 1}`,
      stackBytes: 8_192,
      inlines: [{ name: "tauri::ipc::CommandArg::from_command", offsetInFn: 4 }],
    });
  }

  // Worker vtable + boxed closure + server async anchors
  if (!options.omitDefaultWorkerAnchors) {
    specs.push({
      symName:
        options.rawPollOverrideSymbol ??
        "tokio::runtime::task::raw::poll<core::pin::Pin<alloc::boxed::Box<dyn core::future::future::Future>>, alloc::sync::Arc<bibcode_desktop_lib::Runtime>>",
      stackBytes: stackOf("raw_poll", 16_384),
    });
    specs.push({
      symName: "tokio::runtime::task::raw::shutdown<bibcode_desktop_lib::Task>",
      stackBytes: stackOf("raw_shutdown", 8_192),
    });
    specs.push({
      symName: options.useDropGlueCell
        ? "core::ptr::drop_glue<alloc::boxed::Box<tokio::runtime::task::core::Cell<bibcode_desktop_lib::Task>>>"
        : "core::ptr::drop_in_place<tokio::runtime::task::core::Cell<bibcode_desktop_lib::Task>>",
      stackBytes: stackOf("drop_cell", 8_192),
    });
  }
  if (!options.omitWorkerCommands?.has("desktop_bridge_apply_server_exposure")) {
    specs.push({
      symName: "bibcode_desktop_lib::bridge::desktop_bridge_apply_server_exposure::async_block$0",
      stackBytes: stackOf("worker_async_block", 16_384),
      useChkstk: options.chkstkFns?.has("worker_async_block") ?? false,
    });
  }
  specs.push({
    symName: "bibcode_server::runtime::start_embedded::async_fn$0",
    stackBytes: stackOf("server_async", 16_384),
  });
  if (options.extraSpecs) {
    specs.push(...options.extraSpecs);
  }

  // Assign physical RVAs cleanly (grouping foldGroup onto one RVA, placing frameless leaves after .pdata entries).
  const orderedSpecs = [
    ...specs.filter(
      (s) => !s.framelessLeaf && s.customRva === undefined && s.publicAliasForSym === undefined,
    ),
    ...specs.filter(
      (s) => s.framelessLeaf && s.customRva === undefined && s.publicAliasForSym === undefined,
    ),
    ...specs.filter((s) => s.customRva !== undefined && s.publicAliasForSym === undefined),
  ];
  const chkstkRva = SYNTHETIC_PE_TEXT_RVA;
  let nextTextRva = SYNTHETIC_PE_TEXT_RVA + 0x20;
  const groupToRva = new Map<string, number>();
  const symNameToRva = new Map<string, number>();
  const rvaToSpec = new Map<number, SyntheticFnSpec>();
  const placed: { readonly spec: SyntheticFnSpec; readonly rva: number; readonly size: number }[] =
    [];

  const rvaToSize = new Map<number, number>();
  for (const spec of orderedSpecs) {
    if (spec.customRva !== undefined) {
      symNameToRva.set(spec.symName, spec.customRva);
      placed.push({ spec, rva: spec.customRva, size: 16 });
      continue;
    }
    if (spec.foldGroup && groupToRva.has(spec.foldGroup)) {
      const existingRva = groupToRva.get(spec.foldGroup)!;
      symNameToRva.set(spec.symName, existingRva);
      placed.push({ spec, rva: existingRva, size: rvaToSize.get(existingRva) ?? 32 });
      continue;
    }
    const slotSize = Math.max(
      options.arch === "arm64" && (spec.useChkstk || spec.callTargetSym !== undefined) ? 64 : 32,
      spec.rawCodeBytes ? Math.ceil(spec.rawCodeBytes.length / 16) * 16 : 0,
    );
    const rva = nextTextRva;
    nextTextRva += slotSize;
    if (spec.foldGroup) {
      groupToRva.set(spec.foldGroup, rva);
    }
    symNameToRva.set(spec.symName, rva);
    rvaToSpec.set(rva, spec);
    rvaToSize.set(rva, slotSize);
    placed.push({ spec, rva, size: spec.exactSize ?? slotSize });
  }
  for (const spec of specs) {
    if (spec.publicAliasForSym !== undefined) {
      const targetRva = symNameToRva.get(spec.publicAliasForSym);
      if (targetRva === undefined) {
        throw new Error(`Missing publicAliasForSym target: ${spec.publicAliasForSym}`);
      }
      placed.push({ spec, rva: targetRva, size: 0 });
    }
  }

  const textSize = Math.max(nextTextRva - SYNTHETIC_PE_TEXT_RVA + 32, 0x100);
  const text = Buffer.alloc(textSize, options.arch === "x64" ? 0x90 : 0);
  if (options.arch === "x64") {
    text.writeUInt8(0xc3, 0); // ret for __chkstk
  } else {
    for (let off = 0; off <= text.length - 4; off += 4) {
      text.writeUInt32LE(0xd503201f, off); // nop
    }
    text.writeUInt32LE(0xd65f03c0, 0); // ret for __chkstk
  }

  const alignPage = (val: number): number => Math.ceil(val / 0x1000) * 0x1000;
  const pdataCount = [...rvaToSpec.values()].filter((s) => !s.framelessLeaf).length;
  const pdataByteLen = pdataCount * (options.arch === "x64" ? 12 : 8);
  const pdataBaseRva = Math.max(
    alignPage(SYNTHETIC_PE_TEXT_RVA + Math.max(text.length, 1)),
    0x2000,
  );
  const xdataBaseRva = Math.max(
    alignPage(pdataBaseRva + Math.max(pdataByteLen, 1)),
    SYNTHETIC_PE_XDATA_RVA,
  );

  const pdataList: Buffer[] = [];
  const xdataList: Buffer[] = [];
  let xdataCursor = 0;

  for (const [rva, spec] of rvaToSpec) {
    const textOff = rva - SYNTHETIC_PE_TEXT_RVA;
    if (spec.framelessLeaf) {
      if (spec.rawCodeBytes) {
        spec.rawCodeBytes.copy(text, textOff);
        continue;
      }
      const targetRva = spec.tailCallTargetSym
        ? placed.find((p) => p.spec.symName === spec.tailCallTargetSym)?.rva
        : undefined;
      if (spec.tailCallTargetSym && targetRva === undefined) {
        throw new Error(`Missing target symbol in synthetic fixture: ${spec.tailCallTargetSym}`);
      }
      if (options.arch === "x64") {
        if (targetRva !== undefined) {
          let cursor = textOff;
          if (spec.spModifyingThunk) {
            text.writeUInt8(0x48, cursor);
            text.writeUInt8(0x83, cursor + 1);
            text.writeUInt8(0xec, cursor + 2);
            text.writeUInt8(0x10, cursor + 3);
            cursor += 4;
          }
          const insnRva = rva + (cursor - textOff);
          text.writeUInt8(0xe9, cursor);
          text.writeInt32LE((targetRva - (insnRva + 5)) | 0, cursor + 1);
        } else {
          text.writeUInt8(0x33, textOff); // xor eax, eax
          text.writeUInt8(0xc0, textOff + 1);
          text.writeUInt8(0xc3, textOff + 2); // ret
          text.writeUInt8(0xc3, textOff + 31);
        }
      } else if (targetRva !== undefined) {
        let cursor = textOff;
        if (spec.spModifyingThunk) {
          text.writeUInt32LE(0xd10043ff, cursor); // sub sp, sp, #16
          cursor += 4;
        }
        const insnRva = rva + (cursor - textOff);
        const delta = ((targetRva - insnRva) / 4) | 0;
        text.writeUInt32LE((0x14000000 | (delta & 0x03ffffff)) >>> 0, cursor);
      } else {
        text.writeUInt32LE(0x52800000, textOff); // mov w0, #0
        text.writeUInt32LE(0xd65f03c0, textOff + 4); // ret
        text.writeUInt32LE(0xd65f03c0, textOff + 28);
      }
      continue;
    }
    const xdataRva = xdataBaseRva + xdataCursor;
    const targetSym = spec.callTargetSym ?? spec.tailCallTargetSym;
    const targetRva = targetSym ? placed.find((p) => p.spec.symName === targetSym)?.rva : undefined;
    if (targetSym && targetRva === undefined) {
      throw new Error(`Missing target symbol in synthetic fixture: ${targetSym}`);
    }
    if (options.arch === "x64") {
      let cursor = textOff;
      let prologLen = 0;
      if (spec.useChkstk) {
        const callRva = rva + 5;
        text.writeUInt8(0xb8, cursor);
        text.writeUInt32LE((spec.chkstkProbeMismatchBytes ?? spec.stackBytes) >>> 0, cursor + 1);
        text.writeUInt8(0xe8, cursor + 5);
        text.writeInt32LE((chkstkRva - (callRva + 5)) | 0, cursor + 6);
        text.writeUInt8(0x48, cursor + 10);
        text.writeUInt8(0x29, cursor + 11);
        text.writeUInt8(0xc4, cursor + 12);
        prologLen = 13;
        cursor += 13;
      } else if (spec.stackBytes > 0) {
        if (spec.stackBytes <= 127) {
          text.writeUInt8(0x48, cursor);
          text.writeUInt8(0x83, cursor + 1);
          text.writeUInt8(0xec, cursor + 2);
          text.writeUInt8(spec.stackBytes & 0x7f, cursor + 3);
          prologLen = 4;
          cursor += 4;
        } else {
          text.writeUInt8(0x48, cursor);
          text.writeUInt8(0x81, cursor + 1);
          text.writeUInt8(0xec, cursor + 2);
          text.writeUInt32LE(spec.stackBytes >>> 0, cursor + 3);
          prologLen = 7;
          cursor += 7;
        }
      }
      if (spec.callTargetSym && targetRva !== undefined) {
        const insnRva = rva + (cursor - textOff);
        text.writeUInt8(0xe8, cursor);
        text.writeInt32LE((targetRva - (insnRva + 5)) | 0, cursor + 1);
        cursor += 5;
      }
      if (spec.stackBytes > 0) {
        if (spec.stackBytes <= 127) {
          text.writeUInt8(0x48, cursor);
          text.writeUInt8(0x83, cursor + 1);
          text.writeUInt8(0xc4, cursor + 2);
          text.writeUInt8(spec.stackBytes & 0x7f, cursor + 3);
          cursor += 4;
        } else {
          text.writeUInt8(0x48, cursor);
          text.writeUInt8(0x81, cursor + 1);
          text.writeUInt8(0xc4, cursor + 2);
          text.writeUInt32LE(spec.stackBytes >>> 0, cursor + 3);
          cursor += 7;
        }
      }
      if (spec.rawCodeBytes) {
        spec.rawCodeBytes.copy(text, textOff);
      } else if (spec.tailCallTargetSym && targetRva !== undefined) {
        const insnRva = rva + (cursor - textOff);
        text.writeUInt8(0xe9, cursor);
        text.writeInt32LE((targetRva - (insnRva + 5)) | 0, cursor + 1);
      } else {
        text.writeUInt8(0xc3, cursor); // ret
        text.writeUInt8(0xc3, textOff + 31);
      }
      const xdata = spec.corruptX64Unwind
        ? Buffer.from([0x01, 0x04, 0x01, 0x00, 0x04, 0x0b, 0x00, 0x00])
        : packX64UnwindAlloc(spec.stackBytes, prologLen);
      const pdata = Buffer.alloc(12);
      const x64FuncEnd = rva + (spec.exactSize ?? rvaToSize.get(rva) ?? 32);
      if (!options.zeroPdataSymbols?.has(spec.symName)) {
        pdata.writeUInt32LE(rva >>> 0, 0);
        pdata.writeUInt32LE(x64FuncEnd >>> 0, 4);
        pdata.writeUInt32LE(xdataRva >>> 0, 8);
      }
      pdataList.push(pdata);
      xdataList.push(xdata);
      xdataCursor += xdata.length;
    } else {
      const slotSize = rvaToSize.get(rva) ?? 32;
      const alignedBytes = Math.ceil(spec.stackBytes / 16) * 16;
      const saveLinkReg = Boolean(
        (spec.callTargetSym && targetRva !== undefined) || spec.useChkstk,
      );
      const localBytes =
        saveLinkReg && !spec.probeOnlyChkstk
          ? Math.max(0, Math.max(16, alignedBytes) - 16)
          : alignedBytes;
      let cursor = textOff;
      if (saveLinkReg) {
        text.writeUInt32LE(0xa9bf7bfd, cursor); // stp x29, x30, [sp, #-16]!
        cursor += 4;
      }
      if (spec.useChkstk) {
        const units = localBytes / 16;
        if (units <= 0xffff) {
          text.writeUInt32LE((0xd280000f | (units << 5)) >>> 0, cursor);
          cursor += 4;
        } else {
          text.writeUInt32LE((0xd280000f | ((units & 0xffff) << 5)) >>> 0, cursor);
          cursor += 4;
          text.writeUInt32LE((0xf2a0000f | (((units >>> 16) & 0xffff) << 5)) >>> 0, cursor);
          cursor += 4;
        }
        const blRva = rva + (cursor - textOff);
        const delta = ((chkstkRva - blRva) / 4) | 0;
        text.writeUInt32LE((0x94000000 | (delta & 0x03ffffff)) >>> 0, cursor);
        cursor += 4;
        text.writeUInt32LE(0xcb2f73ff, cursor);
        cursor += 4;
      } else if (localBytes > 0) {
        cursor += writeArm64SpAdjust(text, cursor, true, localBytes);
      }
      if (spec.callTargetSym && targetRva !== undefined) {
        const insnRva = rva + (cursor - textOff);
        const delta = ((targetRva - insnRva) / 4) | 0;
        text.writeUInt32LE((0x94000000 | (delta & 0x03ffffff)) >>> 0, cursor);
        cursor += 4;
      }
      cursor += writeArm64SpAdjust(text, cursor, false, localBytes);
      if (saveLinkReg) {
        text.writeUInt32LE(0xa8c17bfd, cursor); // ldp x29, x30, [sp], #16
        cursor += 4;
      }
      if (spec.rawCodeBytes) {
        spec.rawCodeBytes.copy(text, textOff);
      } else if (spec.tailCallTargetSym && targetRva !== undefined) {
        const insnRva = rva + (cursor - textOff);
        const delta = ((targetRva - insnRva) / 4) | 0;
        text.writeUInt32LE((0x14000000 | (delta & 0x03ffffff)) >>> 0, cursor);
      } else {
        text.writeUInt32LE(0xd65f03c0, cursor); // ret
        text.writeUInt32LE(0xd65f03c0, textOff + slotSize - 4);
      }
      const xdata = packArm64XdataAlloc({
        funcLenBytes: spec.exactSize ?? slotSize,
        stackBytes: spec.probeOnlyChkstk ? 0 : localBytes,
        probedBytes: localBytes,
        useChkstk: spec.useChkstk ?? false,
        corruptAllocZ: spec.corruptArm64AllocZ ?? false,
        saveLinkReg,
      });
      const pdata = Buffer.alloc(8);
      if (!options.zeroPdataSymbols?.has(spec.symName)) {
        pdata.writeUInt32LE(rva >>> 0, 0);
        pdata.writeUInt32LE(xdataRva >>> 0, 4);
      }
      pdataList.push(pdata);
      xdataList.push(xdata);
      xdataCursor += xdata.length;
    }
  }

  const peBuilder = options.arch === "x64" ? syntheticPeX64 : syntheticPeArm64;
  const pe = peBuilder({
    sizeOfStackReserve: options.sizeOfStackReserve ?? 8_388_608n,
    codeView: { pdbPath, guidHex, age },
    text,
    pdata: Buffer.concat(pdataList),
    xdata: Buffer.concat(xdataList),
  });

  const binaryPath = NodePath.join(options.workDir, `bibcode-desktop-${options.arch}.exe`);
  NodeFS.writeFileSync(binaryPath, pe);

  const symbolsStore = NodePath.join(options.workDir, "symbols");
  const pdbStem = pdbName.replace(/\.pdb$/i, "");
  const symDir = NodePath.join(symbolsStore, pdbName, debugId);
  NodeFS.mkdirSync(symDir, { recursive: true });
  const symPath = NodePath.join(symDir, `${pdbStem}.sym`);

  const inlineIds = new Map<string, number>();
  let nextInlineId = 0;
  for (const item of placed) {
    for (const inl of item.spec.inlines ?? []) {
      if (!inlineIds.has(inl.name)) {
        inlineIds.set(inl.name, nextInlineId);
        nextInlineId += 1;
      }
    }
  }

  const lines: string[] = [
    `MODULE windows ${options.arch === "x64" ? "x86_64" : "arm64"} ${debugId} ${pdbName}`,
    `FILE 0 src/lib.rs`,
  ];
  for (const [name, id] of inlineIds) {
    lines.push(`INLINE_ORIGIN ${id} ${name}`);
  }
  if (options.chkstkFuncSym) {
    lines.push(`FUNC ${chkstkRva.toString(16)} 10 0 ${options.chkstkFuncSym}`);
    lines.push(`${chkstkRva.toString(16)} 4 10 0`);
  } else if (!options.omitPublicChkstk) {
    lines.push(`PUBLIC ${chkstkRva.toString(16)} 0 __chkstk`);
  }
  for (const item of placed) {
    if (item.spec.publicAliasForSym !== undefined) {
      lines.push(`PUBLIC ${item.rva.toString(16)} 0 ${item.spec.symName}`);
      continue;
    }
    const funcPrefix = item.spec.isMergedFunc ? "FUNC m" : "FUNC";
    lines.push(
      `${funcPrefix} ${item.rva.toString(16)} ${item.size.toString(16)} 0 ${item.spec.symName}`,
    );
    for (const inl of item.spec.inlines ?? []) {
      const originId = inlineIds.get(inl.name)!;
      const inlRva = item.rva + (inl.offsetInFn ?? 4);
      const inlSize = (inl.size ?? 4).toString(16);
      lines.push(
        `INLINE ${inl.inlineDepth ?? 0} 1 0 ${originId} ${inlRva.toString(16)} ${inlSize}`,
      );
    }
    lines.push(`${item.rva.toString(16)} 4 10 0`);
  }
  if (options.includeStackCfi) {
    for (const item of placed) {
      lines.push(`STACK CFI INIT ${item.rva.toString(16)} 20 .cfa: .sp 112 +`);
    }
  }
  NodeFS.writeFileSync(symPath, `${lines.join("\n")}\n`, "utf8");

  return {
    arch: options.arch,
    binaryPath,
    symbolsStore,
    symPath,
    debugId,
    guidHex,
    age,
  };
}

describe("verify-windows-stack-budget CLI & inventory helpers", () => {
  it("parses CLI arguments and normalizes x64/arm64 arch tokens", () => {
    expect(normalizeWindowsArchToken("x86_64")).toBe("x64");
    expect(normalizeWindowsArchToken("X64")).toBe("x64");
    expect(normalizeWindowsArchToken("aarch64")).toBe("arm64");
    expect(normalizeWindowsArchToken("ARM64")).toBe("arm64");
    expect(() => normalizeWindowsArchToken("x86")).toThrow(WindowsStackBudgetError);

    const parsed = parseVerifyWindowsStackArgs([
      "--binary",
      "out/bibcode-desktop.exe",
      "--symbols-store",
      "out/symbols",
      "--arch",
      "x86_64",
      "--commands-dir",
      REAL_COMMANDS_DIR,
    ]);
    expect(parsed).toEqual({
      binary: "out/bibcode-desktop.exe",
      symbolsStore: "out/symbols",
      sym: undefined,
      arch: "x64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(() => parseVerifyWindowsStackArgs(["--binary", "a.exe"])).toThrow(
      WindowsStackBudgetError,
    );
  });

  it("extracts exact 32 sync and 43 async production commands from apps/desktop/src-tauri/src", () => {
    const inventory = extractDesktopCommandInventory(REAL_COMMANDS_DIR);
    expect(inventory.sync.size).toBe(32);
    expect(inventory.async.size).toBe(43);
    expect(inventory.async.has("desktop_bridge_write_clipboard_text")).toBe(true);
    expect(inventory.async.has("desktop_bridge_read_clipboard_text")).toBe(true);
    expect(inventory.sync.has("desktop_bridge_get_bridge_metadata")).toBe(true);
    expect(inventory.async.has("desktop_bridge_apply_server_exposure")).toBe(true);
    expect(inventory.async.has("desktop_preview_create_tab")).toBe(true);
    expect(inventory.sync.has("desktop_preview_tunnel_mode")).toBe(true);
    expect(inventory.sync.has("desktop_e2e_prepare_for_exit")).toBe(false);
    expect(inventory.async.has("desktop_e2e_prepare_for_exit")).toBe(false);
  });

  it("evaluates #[cfg(...)] predicates on generate_handler! entries explicitly for shipped Windows", () => {
    const writeSyntheticCommands = (handlerEntries: string): string => {
      const dir = makeTempDir("cfg-inventory-");
      NodeFS.writeFileSync(
        NodePath.join(dir, "lib.rs"),
        `pub fn run() { let _ = builder.invoke_handler(tauri::generate_handler![\n${handlerEntries}\n]); }\n`,
        "utf8",
      );
      NodeFS.writeFileSync(
        NodePath.join(dir, "bridge.rs"),
        [
          "#[tauri::command] fn cmd_sync() {}",
          "#[tauri::command] async fn cmd_async() {}",
          "#[tauri::command] fn cmd_windows_only() {}",
          "#[tauri::command] async fn cmd_target_os_windows() {}",
          "#[tauri::command] fn cmd_not_unix() {}",
          "#[tauri::command] fn cmd_e2e_excluded() {}",
          "#[tauri::command] fn cmd_linux_excluded() {}",
          "#[tauri::command] fn cmd_cfg_all() {}",
          "#[tauri::command] fn cmd_cfg_any() {}",
          "#[tauri::command] fn cmd_cfg_not_any() {}",
          "#[tauri::command] fn cmd_cfg_not_all() {}",
          "#[tauri::command] fn cmd_unknown_cfg() {}",
        ].join("\n"),
        "utf8",
      );
      return dir;
    };

    const validDir = writeSyntheticCommands(
      [
        "bridge::cmd_sync,",
        "bridge::cmd_async,",
        "#[cfg(windows)] bridge::cmd_windows_only,",
        '#[cfg(target_os = "windows")] bridge::cmd_target_os_windows,',
        "#[cfg(not(unix))] bridge::cmd_not_unix,",
        '#[cfg(all(feature = "desktop-e2e", not(test)))] bridge::cmd_e2e_excluded,',
        '#[cfg(target_os = "linux")] bridge::cmd_linux_excluded,',
        "#[cfg(all())] bridge::cmd_cfg_all,",
        "#[cfg(any())] bridge::cmd_cfg_any,",
        "#[cfg(not(any()))] bridge::cmd_cfg_not_any,",
        "#[cfg(not(all()))] bridge::cmd_cfg_not_all,",
      ].join("\n"),
    );
    const inv = extractDesktopCommandInventory(validDir);
    expect(inv.sync.has("cmd_sync")).toBe(true);
    expect(inv.sync.has("cmd_windows_only")).toBe(true);
    expect(inv.sync.has("cmd_not_unix")).toBe(true);
    expect(inv.async.has("cmd_async")).toBe(true);
    expect(inv.async.has("cmd_target_os_windows")).toBe(true);
    expect(inv.sync.has("cmd_e2e_excluded")).toBe(false);
    expect(inv.sync.has("cmd_linux_excluded")).toBe(false);
    expect(inv.sync.has("cmd_cfg_all")).toBe(true);
    expect(inv.sync.has("cmd_cfg_any")).toBe(false);
    expect(inv.sync.has("cmd_cfg_not_any")).toBe(true);
    expect(inv.sync.has("cmd_cfg_not_all")).toBe(false);

    const unknownDir = writeSyntheticCommands(
      [
        "bridge::cmd_sync,",
        "bridge::cmd_async,",
        '#[cfg(feature = "unknown-flag")] bridge::cmd_unknown_cfg,',
      ].join("\n"),
    );
    expect(() => extractDesktopCommandInventory(unknownDir)).toThrow(WindowsStackBudgetError);
    try {
      extractDesktopCommandInventory(unknownDir);
    } catch (error) {
      expect(error).toBeInstanceOf(WindowsStackBudgetError);
      expect((error as WindowsStackBudgetError).code).toBe("COMMAND_INVENTORY_PARSE_ERROR");
    }
  });

  it("streams .sym records across small chunks with PUBLIC, FUNC, INLINE_ORIGIN, and INLINE split mid-line", async () => {
    const dir = makeTempDir("sym-stream-");
    const symPath = NodePath.join(dir, "split.sym");
    const content = [
      "MODULE windows x86_64 112233445566778899AABBCCDDEEFF001a bibcode_desktop.pdb",
      "FILE 0 src/lib.rs",
      "INLINE_ORIGIN 0 bibcode_desktop_lib::bridge::desktop_bridge_get_bridge_metadata",
      "INLINE_ORIGIN 1 bibcode_desktop_lib::setup_desktop_app",
      "PUBLIC 1000 0 __chkstk",
      "FUNC 1020 20 0 bibcode_desktop_lib::run::closure$3",
      "INLINE 0 42 0 0 1024 8 1030 4",
      "1020 4 1 0",
      "STACK WIN 4 1020 20 0 0 0 0 0 0 0 0",
      "FUNC m 1050 10 0 bibcode_desktop_lib::setup_desktop_app",
      "INLINE 1 10 0 1 1054 4",
      "PUBLIC 1050 0 bibcode_desktop_lib::bridge::desktop_preview_go_forward",
      "",
    ].join("\r\n");
    NodeFS.writeFileSync(symPath, content, "utf8");

    const indexed = await indexSymFunctionsStream(symPath, { highWaterMark: 17 });
    expect(indexed.module.arch).toBe("x64");
    expect(indexed.module.debugId).toBe("112233445566778899AABBCCDDEEFF001a");
    expect(indexed.chkstkRvas.has(0x1000)).toBe(true);
    expect(
      indexed.publics.some(
        (p) =>
          p.rva === 0x1050 && p.name === "bibcode_desktop_lib::bridge::desktop_preview_go_forward",
      ),
    ).toBe(true);
    expect(indexed.inlineOrigins.get(0)).toBe(
      "bibcode_desktop_lib::bridge::desktop_bridge_get_bridge_metadata",
    );
    expect(indexed.funcs.some((f) => f.name === "bibcode_desktop_lib::setup_desktop_app")).toBe(
      true,
    );
    expect(indexed.inlines.filter((inl) => inl.parentFuncRva === 0x1020).length).toBe(2);
    expect(indexed.inlines.find((inl) => inl.parentFuncRva === 0x1020)?.inlineDepth).toBe(0);
    expect(indexed.inlines.find((inl) => inl.parentFuncRva === 0x1050)?.inlineDepth).toBe(1);
  });
});

describe("CodeView .sym resolution, budgets, and fail-closed checks", () => {
  it("resolves exact side-by-side CodeView .sym including lowercase hex age 1a and passes compliant x64 and arm64 builds", async () => {
    const dir = makeTempDir("compliant-");
    const sideDir = NodePath.join(dir, "x64-run");
    NodeFS.mkdirSync(sideDir);
    // Sibling build in same store (age 1) alongside target build (age 0x1a = "1a").
    buildCompliantFixture({
      workDir: sideDir,
      arch: "x64",
      guidHex: "AAAABBBBCCCCDDDDEEEEFFFF00001111",
      age: 1,
    });
    const x64Target = buildCompliantFixture({
      workDir: sideDir,
      arch: "x64",
      guidHex: "AAAABBBBCCCCDDDDEEEEFFFF00001111",
      age: 0x1a,
      stackOverrides: new Map([
        ["dispatcher", 32_768],
        ["worker:desktop_bridge_apply_server_exposure", 200_000],
      ]),
      chkstkFns: new Set(["desktop_bridge_apply_server_exposure"]),
    });

    const x64Report = await verifyWindowsStackBudget({
      binary: x64Target.binaryPath,
      symbolsStore: x64Target.symbolsStore,
      arch: "x64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(x64Report.arch).toBe("x64");
    expect(x64Report.sizeOfStackReserve).toBe(8_388_608n);
    expect(x64Report.matchedSymPath).toBe(x64Target.symPath);
    expect(x64Report.uiIpc.totalBytes).toBeLessThanOrEqual(262_144);
    expect(x64Report.workerSingle.worstBytes).toBe(200_000);
    expect(x64Report.workerPair.worstBytes).toBe(216_384);

    expect(
      resolveMatchingSymPath(
        parsePeImage(NodeFS.readFileSync(x64Target.binaryPath)),
        x64Target.symbolsStore,
      ),
    ).toBe(x64Target.symPath);
    expect(() =>
      resolveMatchingSymPath(
        parsePeImage(NodeFS.readFileSync(x64Target.binaryPath)),
        NodePath.join(dir, "empty-store"),
      ),
    ).toThrow(WindowsStackBudgetError);

    const armDir = NodePath.join(dir, "arm64-run");
    NodeFS.mkdirSync(armDir);
    const armTarget = buildCompliantFixture({
      workDir: armDir,
      arch: "arm64",
      stackOverrides: new Map([
        ["dispatcher", 24_576],
        ["worker:desktop_bridge_apply_server_exposure", 196_608],
      ]),
      chkstkFns: new Set(["desktop_bridge_apply_server_exposure"]),
    });
    const armReport = await verifyWindowsStackBudget({
      binary: armTarget.binaryPath,
      symbolsStore: armTarget.symbolsStore,
      arch: "arm64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(armReport.arch).toBe("arm64");
    expect(armReport.workerSingle.worstBytes).toBe(196_608);
  });

  it("rejects swapped .sym, --arch mismatch, or missing RSDS / matching .sym", async () => {
    const dir = makeTempDir("identity-fail-");
    const other = buildCompliantFixture({
      workDir: NodePath.join(dir, "other"),
      arch: "x64",
      guidHex: "00000000000000000000000000000001",
      age: 1,
    });
    NodeFS.mkdirSync(NodePath.join(dir, "target"), { recursive: true });
    const target = buildCompliantFixture({
      workDir: NodePath.join(dir, "target"),
      arch: "x64",
      guidHex: "00000000000000000000000000000002",
      age: 2,
    });
    // Wait: let's also ensure `other` dir exists cleanly above; re-test swapped --sym and arch mismatch.
    await expect(
      verifyWindowsStackBudget({
        binary: target.binaryPath,
        sym: other.symPath,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toThrow(WindowsStackBudgetError);

    await expect(
      verifyWindowsStackBudget({
        binary: target.binaryPath,
        symbolsStore: target.symbolsStore,
        arch: "arm64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toThrow(WindowsStackBudgetError);

    const noRsdsPath = NodePath.join(dir, "no-rsds.exe");
    NodeFS.writeFileSync(noRsdsPath, syntheticPeX64({ text: Buffer.from([0xc3]) }));
    await expect(
      verifyWindowsStackBudget({
        binary: noRsdsPath,
        symbolsStore: target.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toThrow(WindowsStackBudgetError);
  });

  it("handles folded/ICF aliases once and fails closed when even one async command worker is missing", async () => {
    const dir = makeTempDir("commands-cov-");
    const foldedDir = NodePath.join(dir, "folded");
    NodeFS.mkdirSync(foldedDir);
    const folded = buildCompliantFixture({
      workDir: foldedDir,
      arch: "x64",
      foldPairs: new Map([
        ["desktop_preview_go_back", "pair-1"],
        ["desktop_preview_go_forward", "pair-1"],
      ]),
      stackOverrides: new Map([
        ["dispatcher", 20_000],
        ["ui:desktop_preview_go_back", 40_000],
        ["ui:desktop_preview_go_forward", 40_000],
      ]),
    });
    const foldedReport = await verifyWindowsStackBudget({
      binary: folded.binaryPath,
      symbolsStore: folded.symbolsStore,
      arch: "x64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(foldedReport.uiIpc.totalBytes).toBe(60_000);

    const missingWorkerDir = NodePath.join(dir, "missing-worker");
    NodeFS.mkdirSync(missingWorkerDir);
    const missingWorker = buildCompliantFixture({
      workDir: missingWorkerDir,
      arch: "x64",
      omitWorkerCommands: new Set(["desktop_bridge_apply_server_exposure"]),
    });
    await expect(
      verifyWindowsStackBudget({
        binary: missingWorker.binaryPath,
        symbolsStore: missingWorker.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toThrow(/desktop_bridge_apply_server_exposure/);

    const missingSync = buildCompliantFixture({
      workDir: NodePath.join(dir, "missing-sync"),
      arch: "x64",
      omitUiCommands: new Set(["desktop_bridge_get_bridge_metadata"]),
    });
    await expect(
      verifyWindowsStackBudget({
        binary: missingSync.binaryPath,
        symbolsStore: missingSync.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toThrow(/desktop_bridge_get_bridge_metadata/);
  });

  it("selects dispatcher structurally across shifted closure ordinals and fails on 0 or >1 dispatchers", async () => {
    const dir = makeTempDir("dispatcher-");
    const shifted = buildCompliantFixture({
      workDir: NodePath.join(dir, "shifted"),
      arch: "x64",
      dispatcherOrdinal: 9,
      stackOverrides: new Map([
        ["outer_setup", 4_096],
        ["outer_run", 4_096],
      ]),
    });
    const report = await verifyWindowsStackBudget({
      binary: shifted.binaryPath,
      symbolsStore: shifted.symbolsStore,
      arch: "x64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(report.uiIpc.dispatcherSymbol).toBe("bibcode_desktop_lib::run::closure$9");

    const none = buildCompliantFixture({
      workDir: NodePath.join(dir, "none"),
      arch: "x64",
      omitDispatcher: true,
    });
    await expect(
      verifyWindowsStackBudget({
        binary: none.binaryPath,
        symbolsStore: none.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toThrow(WindowsStackBudgetError);

    const two = buildCompliantFixture({
      workDir: NodePath.join(dir, "two"),
      arch: "x64",
      secondDispatcher: true,
    });
    await expect(
      verifyWindowsStackBudget({
        binary: two.binaryPath,
        symbolsStore: two.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toThrow(WindowsStackBudgetError);
  });

  it("enforces R1/R4/R5/R9 frame ceilings, 3-frame exit sum, 8 MiB reserve, worker single/pair ceilings, and rejects undecodable ARM64 without STACK CFI fallback", async () => {
    const dir = makeTempDir("budgets-");

    // R5 anti-masking: SizeOfStackReserve = 8 MiB still rejects 300_000 UI IPC frame!
    const r5 = buildCompliantFixture({
      workDir: NodePath.join(dir, "r5"),
      arch: "x64",
      sizeOfStackReserve: 8_388_608n,
      stackOverrides: new Map([["dispatcher", 300_000]]),
    });
    await expect(
      verifyWindowsStackBudget({
        binary: r5.binaryPath,
        symbolsStore: r5.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toThrow(/300000|300,000|262144/);

    // Wrong SizeOfStackReserve (default 1 MiB) fails
    const badReserve = buildCompliantFixture({
      workDir: NodePath.join(dir, "reserve-1m"),
      arch: "x64",
      sizeOfStackReserve: 1_048_576n,
    });
    await expect(
      verifyWindowsStackBudget({
        binary: badReserve.binaryPath,
        symbolsStore: badReserve.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toThrow(/reserve|8388608/);

    // Startup > 262_144 fails
    const badStartup = buildCompliantFixture({
      workDir: NodePath.join(dir, "startup"),
      arch: "x64",
      stackOverrides: new Map([
        ["outer_setup", 100_000],
        ["setup_desktop_app", 100_000],
        ["startup_backend_spawn", 70_000],
      ]),
    });
    await expect(
      verifyWindowsStackBudget({
        binary: badStartup.binaryPath,
        symbolsStore: badStartup.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toThrow(/startup/i);

    // 3-frame exit sum: 100_000 + 100_000 + 70_000 = 270_000 fails
    const badExit = buildCompliantFixture({
      workDir: NodePath.join(dir, "exit-3frame"),
      arch: "x64",
      stackOverrides: new Map([
        ["handle_desktop_run_event", 100_000],
        ["block_on", 100_000],
        ["prepare_desktop_runtime_for_exit", 70_000],
      ]),
    });
    await expect(
      verifyWindowsStackBudget({
        binary: badExit.binaryPath,
        symbolsStore: badExit.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toThrow(/exit/i);

    // Worker single frame (async_block$0) > 262_144 fails
    const badWorkerSingle = buildCompliantFixture({
      workDir: NodePath.join(dir, "worker-single"),
      arch: "x64",
      stackOverrides: new Map([["worker_async_block", 270_000]]),
      chkstkFns: new Set(["worker_async_block"]),
    });
    await expect(
      verifyWindowsStackBudget({
        binary: badWorkerSingle.binaryPath,
        symbolsStore: badWorkerSingle.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toThrow(/worker/i);

    // Worker explicit raw::poll + poll body pair > 524_288 fails
    const badWorkerPair = buildCompliantFixture({
      workDir: NodePath.join(dir, "worker-pair"),
      arch: "x64",
      stackOverrides: new Map([
        ["raw_poll", 262_000],
        ["worker:desktop_bridge_apply_server_exposure", 263_000],
      ]),
      chkstkFns: new Set(["desktop_bridge_apply_server_exposure"]),
    });
    await expect(
      verifyWindowsStackBudget({
        binary: badWorkerPair.binaryPath,
        symbolsStore: badWorkerPair.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toThrow(/524/);

    // ARM64 alloc_z fails closed even when STACK CFI is present in .sym
    const armAllocZ = buildCompliantFixture({
      workDir: NodePath.join(dir, "arm64-alloc-z"),
      arch: "arm64",
      corruptAllocZFn: "desktop_bridge_apply_server_exposure",
      includeStackCfi: true,
    });
    await expect(
      verifyWindowsStackBudget({
        binary: armAllocZ.binaryPath,
        symbolsStore: armAllocZ.symbolsStore,
        arch: "arm64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toThrow(WindowsStackBudgetError);

    // Removing PUBLIC __chkstk from .sym must NOT disable probe detection on an over-budget ARM64 probe-only frame
    const armNoChkstkSym = buildCompliantFixture({
      workDir: NodePath.join(dir, "arm64-no-chkstk-sym"),
      arch: "arm64",
      stackOverrides: new Map([["worker:desktop_bridge_apply_server_exposure", 300_000]]),
      probeOnlyChkstkFns: new Set(["desktop_bridge_apply_server_exposure"]),
      omitPublicChkstk: true,
    });
    await expect(
      verifyWindowsStackBudget({
        binary: armNoChkstkSym.binaryPath,
        symbolsStore: armNoChkstkSym.symbolsStore,
        arch: "arm64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toThrow(/300000|262144/);
  });

  it("treats frameless leaf symbols inside executable .text without .pdata as 0 bytes while rejecting missing .pdata outside .text or on required anchors", async () => {
    const dir = makeTempDir("frameless-leaf-");

    const withLeaf = buildCompliantFixture({
      workDir: NodePath.join(dir, "with-leaf"),
      arch: "x64",
      framelessLeafCommands: new Set(["desktop_bridge_get_linux_software_rendering"]),
      extraSpecs: [
        {
          symName: "tauri::ipc::InvokeResolver::return_err",
          stackBytes: 0,
          framelessLeaf: true,
        },
      ],
    });
    const leafReport = await verifyWindowsStackBudget({
      binary: withLeaf.binaryPath,
      symbolsStore: withLeaf.symbolsStore,
      arch: "x64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(leafReport.syncCommandsCovered).toBe(32);

    const anchorMissingPdata = buildCompliantFixture({
      workDir: NodePath.join(dir, "anchor-no-pdata"),
      arch: "x64",
      framelessAnchors: new Set(["setup_desktop_app"]),
    });
    await expect(
      verifyWindowsStackBudget({
        binary: anchorMissingPdata.binaryPath,
        symbolsStore: anchorMissingPdata.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toThrow(/MISSING_PDATA_ENTRY|outside nearest .pdata|No .pdata entry/);

    const nonExecLeaf = buildCompliantFixture({
      workDir: NodePath.join(dir, "non-exec-rva"),
      arch: "x64",
      extraSpecs: [
        {
          symName: "tauri::ipc::InvokeResolver::return_err",
          stackBytes: 0,
          customRva: 0x90000,
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: nonExecLeaf.binaryPath,
        symbolsStore: nonExecLeaf.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toThrow(/MISSING_PDATA_ENTRY|outside nearest .pdata|No .pdata entry/);
  });

  it("never classifies async_fn$ inside generic args of spawn/InvokeResolver/box_desktop_command as a worker poll body", async () => {
    const dir = makeTempDir("generic-spawn-worker-");

    // 150,000 dispatcher + missing worker + 130,000 tauri::async_runtime::spawn<...async_fn$0> must fail UI IPC budget
    const overUi = buildCompliantFixture({
      workDir: NodePath.join(dir, "over-ui"),
      arch: "x64",
      omitWorkerCommands: new Set(["desktop_bridge_apply_server_exposure"]),
      stackOverrides: new Map([["dispatcher", 150_000]]),
      extraSpecs: [
        {
          symName:
            "tauri::async_runtime::spawn<bibcode_desktop_lib::bridge::desktop_bridge_apply_server_exposure::async_fn$0>",
          stackBytes: 130_000,
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: overUi.binaryPath,
        symbolsStore: overUi.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toThrow(/UI_IPC_STACK_EXCEEDED|282048|262144/);

    // Even when UI stays within budget, spawn<...async_fn$0> must NOT satisfy worker coverage
    const missingWorker = buildCompliantFixture({
      workDir: NodePath.join(dir, "missing-worker"),
      arch: "x64",
      omitWorkerCommands: new Set(["desktop_bridge_apply_server_exposure"]),
      stackOverrides: new Map([["dispatcher", 20_000]]),
      extraSpecs: [
        {
          symName:
            "tauri::async_runtime::spawn<bibcode_desktop_lib::bridge::desktop_bridge_apply_server_exposure::async_fn$0>",
          stackBytes: 130_000,
        },
        {
          symName:
            "tauri::ipc::InvokeResolver::respond_async_serialized<bibcode_desktop_lib::bridge::desktop_preview_create_tab::async_fn$0>",
          stackBytes: 8_192,
        },
        {
          symName:
            "bibcode_desktop_lib::box_desktop_command<bibcode_desktop_lib::bridge::desktop_preview_navigate::async_fn$0>",
          stackBytes: 4_096,
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: missingWorker.binaryPath,
        symbolsStore: missingWorker.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toThrow(/desktop_bridge_apply_server_exposure/);

    expect(
      stripGenericArgs(
        "tauri::async_runtime::spawn<bibcode_desktop_lib::bridge::foo::async_fn$0<fn() -> ()>>",
      ),
    ).toBe("tauri::async_runtime::spawn");
    expect(
      stripGenericArgs(
        "<bibcode_desktop_lib::bridge::foo::closure$0 as core::future::future::Future>::poll",
      ),
    ).toBe("core::future::future::Future::poll");
  });

  it("measures unmapped numbered dispatcher child closures (run::closure$3::closure$17) into ui-ipc and fails closed when over budget", async () => {
    const dir = makeTempDir("unmapped-child-");

    const hugeUnmappedChild = buildCompliantFixture({
      workDir: NodePath.join(dir, "huge-child"),
      arch: "x64",
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::run::closure$3::closure$17",
          stackBytes: 300_000,
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: hugeUnmappedChild.binaryPath,
        symbolsStore: hugeUnmappedChild.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toThrow(/UI_IPC_STACK_EXCEEDED|closure\$17|300000|262144/);
  });

  it("separates UI resolver and spawn roles without over-summing unrelated generics, dropping shared spawn, or passing missing spawn evidence", async () => {
    const dir = makeTempDir("ui-submission-roles-");

    // (a) Two 150,000-byte unrelated generic spawn frames (and two 150,000-byte unrelated generic resolvers in a sibling case):
    // at most one spawn frame runs on any single path, so 32,000 + 2,048 + 150,000 = 184,048 <= 262,144 MUST PASS
    const unrelatedGenerics = buildCompliantFixture({
      workDir: NodePath.join(dir, "unrelated-generics"),
      arch: "x64",
      noInlineSpawnCommands: new Set(["desktop_bridge_apply_server_exposure"]),
      stackOverrides: new Map([["dispatcher", 32_000]]),
      extraSpecs: [
        {
          symName:
            "tauri::async_runtime::spawn<alloc::boxed::Box<dyn core::future::future::Future>>",
          stackBytes: 150_000,
        },
        {
          symName: "tauri::async_runtime::spawn<alloc::string::String>",
          stackBytes: 150_000,
        },
      ],
    });
    const unrelatedReport = await verifyWindowsStackBudget({
      binary: unrelatedGenerics.binaryPath,
      symbolsStore: unrelatedGenerics.symbolsStore,
      arch: "x64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(unrelatedReport.uiIpc.totalBytes).toBe(184_048);

    const unrelatedResolvers = buildCompliantFixture({
      workDir: NodePath.join(dir, "unrelated-resolvers"),
      arch: "x64",
      stackOverrides: new Map([["dispatcher", 32_000]]),
      extraSpecs: [
        {
          symName: "tauri::ipc::InvokeResolver::respond_async_serialized<alloc::string::String>",
          stackBytes: 150_000,
        },
        {
          symName: "tauri::ipc::InvokeResolver::respond_async_serialized<i64>",
          stackBytes: 150_000,
        },
      ],
    });
    const unrelatedResolverReport = await verifyWindowsStackBudget({
      binary: unrelatedResolvers.binaryPath,
      symbolsStore: unrelatedResolvers.symbolsStore,
      arch: "x64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(unrelatedResolverReport.uiIpc.totalBytes).toBe(184_048);

    // (b) 130,000 dispatcher + 2,048 wrapper + 45,000 cmd-specific InvokeResolver + 100,000 shared spawn = 277,048 > 262,144 MUST FAIL
    const sharedSpawnWithSpecificResolver = buildCompliantFixture({
      workDir: NodePath.join(dir, "shared-spawn-specific-resolver"),
      arch: "x64",
      noInlineSpawnCommands: new Set(["desktop_bridge_apply_server_exposure"]),
      stackOverrides: new Map([["dispatcher", 130_000]]),
      extraSpecs: [
        {
          symName:
            "tauri::ipc::InvokeResolver::respond_async_serialized<bibcode_desktop_lib::bridge::desktop_bridge_apply_server_exposure::async_fn$0>",
          stackBytes: 45_000,
        },
        {
          symName:
            "tauri::async_runtime::spawn<alloc::boxed::Box<dyn core::future::future::Future>>",
          stackBytes: 100_000,
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: sharedSpawnWithSpecificResolver.binaryPath,
        symbolsStore: sharedSpawnWithSpecificResolver.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toThrow(/UI_IPC_STACK_EXCEEDED|277048|262144/);

    // (c) Zero spawn/submission evidence for an async command MUST FAIL closed
    const missingAsyncSpawn = buildCompliantFixture({
      workDir: NodePath.join(dir, "missing-async-spawn"),
      arch: "x64",
      omitAsyncSpawn: true,
    });
    await expect(
      verifyWindowsStackBudget({
        binary: missingAsyncSpawn.binaryPath,
        symbolsStore: missingAsyncSpawn.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toThrow(/MISSING_ASYNC_COMMAND_SPAWN|spawn/i);
  });

  it("accounts out-of-line outer .setup and .run closures via direct call (e8/bl) while ignoring tail calls (jmp/b)", async () => {
    const dir = makeTempDir("outer-callbacks-");

    // x64: 140,000 run::closure$1 calling 130,000 setup_desktop_app via e8 (no inline) -> 270,000 > 262,144 MUST FAIL
    const x64OutOfLineSetup = buildCompliantFixture({
      workDir: NodePath.join(dir, "x64-ool-setup"),
      arch: "x64",
      stackOverrides: new Map([["setup_desktop_app", 130_000]]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::run::closure$1",
          stackBytes: 140_000,
          callTargetSym: "bibcode_desktop_lib::setup_desktop_app",
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: x64OutOfLineSetup.binaryPath,
        symbolsStore: x64OutOfLineSetup.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toThrow(/UI_STARTUP_STACK_EXCEEDED|270000|262144/);

    // ARM64: 140,000 run::closure$1 calling 130,000 setup_desktop_app via bl (no inline) -> 270,000 > 262,144 MUST FAIL
    const arm64OutOfLineSetup = buildCompliantFixture({
      workDir: NodePath.join(dir, "arm64-ool-setup"),
      arch: "arm64",
      stackOverrides: new Map([["setup_desktop_app", 130_000]]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::run::closure$1",
          stackBytes: 140_000,
          callTargetSym: "bibcode_desktop_lib::setup_desktop_app",
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: arm64OutOfLineSetup.binaryPath,
        symbolsStore: arm64OutOfLineSetup.symbolsStore,
        arch: "arm64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toThrow(/UI_STARTUP_STACK_EXCEEDED|270000|262144/);

    // x64 tail call (jmp rel32) takes max(caller, callee) without adding caller to callee
    const x64TailSetup = buildCompliantFixture({
      workDir: NodePath.join(dir, "x64-tail-setup"),
      arch: "x64",
      stackOverrides: new Map([["setup_desktop_app", 130_000]]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::run::closure$1",
          stackBytes: 140_000,
          tailCallTargetSym: "bibcode_desktop_lib::setup_desktop_app",
        },
      ],
    });
    const x64TailReport = await verifyWindowsStackBudget({
      binary: x64TailSetup.binaryPath,
      symbolsStore: x64TailSetup.symbolsStore,
      arch: "x64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(x64TailReport.uiStartup.totalBytes).toBe(140_000);

    // ARM64 tail call (b imm26) takes max(caller, callee) without adding caller to callee
    const arm64TailSetup = buildCompliantFixture({
      workDir: NodePath.join(dir, "arm64-tail-setup"),
      arch: "arm64",
      stackOverrides: new Map([["setup_desktop_app", 130_000]]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::run::closure$1",
          stackBytes: 140_000,
          tailCallTargetSym: "bibcode_desktop_lib::setup_desktop_app",
        },
      ],
    });
    const arm64TailReport = await verifyWindowsStackBudget({
      binary: arm64TailSetup.binaryPath,
      symbolsStore: arm64TailSetup.symbolsStore,
      arch: "arm64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(arm64TailReport.uiStartup.totalBytes).toBe(140_000);

    // x64 out-of-line outer .run closure calling handle_desktop_run_event via e8 -> MUST FAIL exit budget
    const x64OutOfLineRun = buildCompliantFixture({
      workDir: NodePath.join(dir, "x64-ool-run"),
      arch: "x64",
      stackOverrides: new Map([["handle_desktop_run_event", 130_000]]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::run::closure$2",
          stackBytes: 140_000,
          callTargetSym: "bibcode_desktop_lib::handle_desktop_run_event",
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: x64OutOfLineRun.binaryPath,
        symbolsStore: x64OutOfLineRun.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toThrow(/UI_EXIT_STACK_EXCEEDED|274096|262144/);
  });

  it("requires prepare_desktop_runtime_for_exit in executing path and excludes unrelated block_on specializations from exit", async () => {
    const dir = makeTempDir("exit-block-on-");

    // (a) Omitting prepare_desktop_runtime_for_exit body MUST fail closed even when block_on<...prepare_desktop_runtime_for_exit...> exists
    const missingPrepareBody = buildCompliantFixture({
      workDir: NodePath.join(dir, "missing-prepare-body"),
      arch: "x64",
      omitAnchors: new Set(["prepare_desktop_runtime_for_exit"]),
    });
    await expect(
      verifyWindowsStackBudget({
        binary: missingPrepareBody.binaryPath,
        symbolsStore: missingPrepareBody.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toThrow(/MISSING_EXIT_PREPARE|prepare_desktop_runtime_for_exit/);

    // (b) Unrelated 258,000-byte block_on<crash_monitor::stop> must NOT be summed into compliant exit path
    const unrelatedBlockOn = buildCompliantFixture({
      workDir: NodePath.join(dir, "unrelated-block-on"),
      arch: "x64",
      extraSpecs: [
        {
          symName:
            "tauri::async_runtime::block_on<bibcode_desktop_lib::crash_monitor::stop::async_fn$0>",
          stackBytes: 258_000,
        },
      ],
    });
    const report = await verifyWindowsStackBudget({
      binary: unrelatedBlockOn.binaryPath,
      symbolsStore: unrelatedBlockOn.symbolsStore,
      arch: "x64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(report.uiExit.totalBytes).toBe(8_192);
  });

  it("fails closed with MISSING_WORKER_POLL_PAIR when required async commands or startup tasks have no compatible raw::poll", async () => {
    const dir = makeTempDir("worker-poll-pair-");

    // Only raw::poll<desktop_preview_create_tab> present (no generic Box<dyn Future> / erased raw::poll)
    // -> desktop_bridge_apply_server_exposure (and other async commands / startup tasks) have zero compatible pairs -> MUST FAIL
    const partialPoll = buildCompliantFixture({
      workDir: NodePath.join(dir, "partial-poll"),
      arch: "x64",
      rawPollOverrideSymbol:
        "tokio::runtime::task::raw::poll<bibcode_desktop_lib::bridge::desktop_preview_create_tab::async_fn$0, alloc::sync::Arc<bibcode_desktop_lib::Runtime>>",
    });
    await expect(
      verifyWindowsStackBudget({
        binary: partialPoll.binaryPath,
        symbolsStore: partialPoll.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toThrow(/MISSING_WORKER_POLL_PAIR|desktop_bridge_|startup_/);

    // Even when all 43 async commands have specific raw::poll entries, missing startup_backend_task raw::poll must still fail
    const inventory = extractDesktopCommandInventory(REAL_COMMANDS_DIR);
    const allCmdPollsNoStartup = buildCompliantFixture({
      workDir: NodePath.join(dir, "all-cmd-polls-no-startup"),
      arch: "x64",
      rawPollOverrideSymbol:
        "tokio::runtime::task::raw::poll<bibcode_desktop_lib::bridge::desktop_preview_create_tab::async_fn$0, alloc::sync::Arc<bibcode_desktop_lib::Runtime>>",
      extraSpecs: [...inventory.async]
        .filter((cmd) => cmd !== "desktop_preview_create_tab")
        .map((cmd) => ({
          symName: `tokio::runtime::task::raw::poll<bibcode_desktop_lib::bridge::${cmd}::async_fn$0, alloc::sync::Arc<bibcode_desktop_lib::Runtime>>`,
          stackBytes: 16_384,
        })),
    });
    await expect(
      verifyWindowsStackBudget({
        binary: allCmdPollsNoStartup.binaryPath,
        symbolsStore: allCmdPollsNoStartup.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toThrow(/startup_backend_task/);
  });

  it("covers single-record Breakpad FUNC m ICF folding via PUBLIC alias at the shared .pdata RVA", async () => {
    const dir = makeTempDir("icf-public-alias-");
    const fixture = buildCompliantFixture({
      workDir: dir,
      arch: "x64",
      publicAliasTargets: new Map([["desktop_preview_go_forward", "desktop_preview_go_back"]]),
      stackOverrides: new Map([
        ["dispatcher", 20_000],
        ["ui:desktop_preview_go_back", 40_000],
      ]),
    });

    const symText = NodeFS.readFileSync(fixture.symPath, "utf8");
    expect(symText).toMatch(/FUNC m [0-9a-f]+ 20 0 .*desktop_preview_go_back/);
    expect(symText).toMatch(/PUBLIC [0-9a-f]+ 0 .*desktop_preview_go_forward/);
    expect(symText).not.toMatch(/FUNC .*desktop_preview_go_forward/);

    const report = await verifyWindowsStackBudget({
      binary: fixture.binaryPath,
      symbolsStore: fixture.symbolsStore,
      arch: "x64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(report.asyncCommandsCovered).toBe(43);
    expect(report.uiIpc.totalBytes).toBe(60_000);
  });

  it("prints offending symbols, arch, measured bytes, and budget to CLI stderr on startup and exit budget failures", () => {
    const dir = makeTempDir("cli-lifecycle-err-");
    const cliPath = NodePath.join(REPO_ROOT, "scripts", "verify-windows-stack-budget.ts");

    const badStartup = buildCompliantFixture({
      workDir: NodePath.join(dir, "startup"),
      arch: "x64",
      stackOverrides: new Map([
        ["outer_setup", 100_000],
        ["setup_desktop_app", 100_000],
        ["startup_backend_spawn", 70_000],
      ]),
    });
    const startupCli = NodeChildProcess.spawnSync(
      process.execPath,
      [
        cliPath,
        "--binary",
        badStartup.binaryPath,
        "--symbols-store",
        badStartup.symbolsStore,
        "--arch",
        "x64",
        "--commands-dir",
        REAL_COMMANDS_DIR,
      ],
      { encoding: "utf8" },
    );
    expect(startupCli.status).toBe(1);
    expect(startupCli.stderr).toMatch(/x64/);
    expect(startupCli.stderr).toMatch(/UI_STARTUP_STACK_EXCEEDED/);
    expect(startupCli.stderr).toMatch(/setup_desktop_app/);
    expect(startupCli.stderr).toMatch(/startup_backend_task/);
    expect(startupCli.stderr).toMatch(/run::closure\$1/);
    expect(startupCli.stderr).toMatch(/270000/);
    expect(startupCli.stderr).toMatch(/262144/);

    const badExit = buildCompliantFixture({
      workDir: NodePath.join(dir, "exit"),
      arch: "x64",
      stackOverrides: new Map([
        ["handle_desktop_run_event", 100_000],
        ["block_on", 100_000],
        ["prepare_desktop_runtime_for_exit", 70_000],
      ]),
    });
    const exitCli = NodeChildProcess.spawnSync(
      process.execPath,
      [
        cliPath,
        "--binary",
        badExit.binaryPath,
        "--symbols-store",
        badExit.symbolsStore,
        "--arch",
        "x64",
        "--commands-dir",
        REAL_COMMANDS_DIR,
      ],
      { encoding: "utf8" },
    );
    expect(exitCli.status).toBe(1);
    expect(exitCli.stderr).toMatch(/x64/);
    expect(exitCli.stderr).toMatch(/UI_EXIT_STACK_EXCEEDED/);
    expect(exitCli.stderr).toMatch(/handle_desktop_run_event/);
    expect(exitCli.stderr).toMatch(/block_on/);
    expect(exitCli.stderr).toMatch(/prepare_desktop_runtime_for_exit/);
    expect(exitCli.stderr).toMatch(/270000/);
    expect(exitCli.stderr).toMatch(/262144/);
  });

  it("rejects required async worker and startup worker bodies with zeroed .pdata entries as MISSING_PDATA_ENTRY", async () => {
    const dir = makeTempDir("required-worker-missing-pdata-");

    const zeroCmdWorker = buildCompliantFixture({
      workDir: NodePath.join(dir, "zero-cmd-worker"),
      arch: "x64",
      stackOverrides: new Map([["worker:desktop_bridge_apply_server_exposure", 300_000]]),
      chkstkFns: new Set(["desktop_bridge_apply_server_exposure"]),
      zeroPdataSymbols: new Set([
        "bibcode_desktop_lib::bridge::desktop_bridge_apply_server_exposure::async_fn$0",
      ]),
    });
    await expect(
      verifyWindowsStackBudget({
        binary: zeroCmdWorker.binaryPath,
        symbolsStore: zeroCmdWorker.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "MISSING_PDATA_ENTRY" });

    const zeroStartupWorker = buildCompliantFixture({
      workDir: NodePath.join(dir, "zero-startup-worker"),
      arch: "x64",
      stackOverrides: new Map([["startup_backend_task_worker", 300_000]]),
      zeroPdataSymbols: new Set(["bibcode_desktop_lib::startup_backend_task::async_fn$0"]),
    });
    await expect(
      verifyWindowsStackBudget({
        binary: zeroStartupWorker.binaryPath,
        symbolsStore: zeroStartupWorker.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "MISSING_PDATA_ENTRY" });
  });

  it("sums UI IPC wrapper and out-of-line command body on both sync and async commands", async () => {
    const dir = makeTempDir("ui-ipc-sum-wrapper-body-");

    // Claude #1 repro (sync): 8,192 + 100,000 + 200,000 = 308,192
    const claudeSync = buildCompliantFixture({
      workDir: NodePath.join(dir, "claude-sync"),
      arch: "x64",
      omitInlineBridgeCommands: new Set(["desktop_bridge_get_bridge_metadata"]),
      stackOverrides: new Map([
        ["dispatcher", 8_192],
        ["ui:desktop_bridge_get_bridge_metadata", 100_000],
      ]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::bridge::desktop_bridge_get_bridge_metadata",
          stackBytes: 200_000,
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: claudeSync.binaryPath,
        symbolsStore: claudeSync.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "UI_IPC_STACK_EXCEEDED", measuredBytes: 308_192 });

    // Codex #4 repro (sync): 8,192 + 150,000 + 120,000 = 278,192
    const codexSync = buildCompliantFixture({
      workDir: NodePath.join(dir, "codex-sync"),
      arch: "x64",
      omitInlineBridgeCommands: new Set(["desktop_bridge_get_bridge_metadata"]),
      stackOverrides: new Map([
        ["dispatcher", 8_192],
        ["ui:desktop_bridge_get_bridge_metadata", 150_000],
      ]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::bridge::desktop_bridge_get_bridge_metadata",
          stackBytes: 120_000,
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: codexSync.binaryPath,
        symbolsStore: codexSync.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "UI_IPC_STACK_EXCEEDED", measuredBytes: 278_192 });

    // Codex #4 repro (async): 8,192 + 150,000 + 120,000 = 278,192
    const codexAsync = buildCompliantFixture({
      workDir: NodePath.join(dir, "codex-async"),
      arch: "x64",
      omitInlineBridgeCommands: new Set(["desktop_bridge_apply_server_exposure"]),
      stackOverrides: new Map([
        ["dispatcher", 8_192],
        ["ui:desktop_bridge_apply_server_exposure", 150_000],
      ]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::bridge::desktop_bridge_apply_server_exposure",
          stackBytes: 120_000,
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: codexAsync.binaryPath,
        symbolsStore: codexAsync.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "UI_IPC_STACK_EXCEEDED", measuredBytes: 278_192 });
  });

  it("enforces peak frame budget on tail-calling outer .setup and .run closures on x64 and ARM64", async () => {
    const dir = makeTempDir("tail-outer-lifecycle-");

    for (const arch of ["x64", "arm64"] as const) {
      // 300,000 B tail-calling outer .setup closure + 130,000 B setup_desktop_app -> FAIL at 300,000
      const overTailSetup = buildCompliantFixture({
        workDir: NodePath.join(dir, `${arch}-tail-setup-over`),
        arch,
        stackOverrides: new Map([["setup_desktop_app", 130_000]]),
        extraSpecs: [
          {
            symName: "bibcode_desktop_lib::run::closure$1",
            stackBytes: 300_000,
            tailCallTargetSym: "bibcode_desktop_lib::setup_desktop_app",
          },
        ],
      });
      await expect(
        verifyWindowsStackBudget({
          binary: overTailSetup.binaryPath,
          symbolsStore: overTailSetup.symbolsStore,
          arch,
          commandsDir: REAL_COMMANDS_DIR,
        }),
      ).rejects.toMatchObject({ code: "UI_STARTUP_STACK_EXCEEDED", measuredBytes: 300_000 });

      // 300,000 B tail-calling outer .run closure + 130,000 B handle_desktop_run_event -> FAIL at 300,000
      const overTailRun = buildCompliantFixture({
        workDir: NodePath.join(dir, `${arch}-tail-run-over`),
        arch,
        stackOverrides: new Map([["handle_desktop_run_event", 130_000]]),
        extraSpecs: [
          {
            symName: "bibcode_desktop_lib::run::closure$2",
            stackBytes: 300_000,
            tailCallTargetSym: "bibcode_desktop_lib::handle_desktop_run_event",
          },
        ],
      });
      await expect(
        verifyWindowsStackBudget({
          binary: overTailRun.binaryPath,
          symbolsStore: overTailRun.symbolsStore,
          arch,
          commandsDir: REAL_COMMANDS_DIR,
        }),
      ).rejects.toMatchObject({ code: "UI_EXIT_STACK_EXCEEDED", measuredBytes: 300_000 });

      // 140,000 B tail-calling outer .run closure + 120,000 B callee path -> PASS at max(140_000, 124_096) = 140_000
      const okTailRun = buildCompliantFixture({
        workDir: NodePath.join(dir, `${arch}-tail-run-ok`),
        arch,
        stackOverrides: new Map([["handle_desktop_run_event", 120_000]]),
        extraSpecs: [
          {
            symName: "bibcode_desktop_lib::run::closure$2",
            stackBytes: 140_000,
            tailCallTargetSym: "bibcode_desktop_lib::handle_desktop_run_event",
          },
        ],
      });
      const okRunReport = await verifyWindowsStackBudget({
        binary: okTailRun.binaryPath,
        symbolsStore: okTailRun.symbolsStore,
        arch,
        commandsDir: REAL_COMMANDS_DIR,
      });
      expect(okRunReport.uiExit.totalBytes).toBe(140_000);
    }
  });

  it("never lets a smaller command-specific inline spawn mask a larger shared generic spawn", async () => {
    const dir = makeTempDir("shared-spawn-unmasked-");

    // 130,000 dispatcher + 65,536 numbered wrapper (with inline spawn) + 90,000 shared spawn = 285,536
    const fixture = buildCompliantFixture({
      workDir: dir,
      arch: "x64",
      omitUiCommands: new Set(["desktop_bridge_apply_server_exposure"]),
      stackOverrides: new Map([["dispatcher", 130_000]]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::run::closure$3::closure$99",
          stackBytes: 65_536,
          inlines: [
            { name: "bibcode_desktop_lib::bridge::desktop_bridge_apply_server_exposure" },
            {
              name: "tauri::async_runtime::spawn<bibcode_desktop_lib::bridge::desktop_bridge_apply_server_exposure>",
              offsetInFn: 8,
            },
          ],
        },
        {
          symName:
            "tauri::async_runtime::spawn<alloc::boxed::Box<dyn core::future::future::Future>>",
          stackBytes: 90_000,
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: fixture.binaryPath,
        symbolsStore: fixture.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "UI_IPC_STACK_EXCEEDED", measuredBytes: 285_536 });
  });

  it("rejects concrete Pin<Box<Ready<()>>> raw::poll as non-generic with MISSING_WORKER_POLL_PAIR", async () => {
    const dir = makeTempDir("concrete-box-ready-poll-");
    const fixture = buildCompliantFixture({
      workDir: dir,
      arch: "x64",
      rawPollOverrideSymbol:
        "tokio::runtime::task::raw::poll<core::pin::Pin<alloc::boxed::Box<core::future::Ready<()>>>, alloc::sync::Arc<bibcode_desktop_lib::Runtime>>",
    });
    await expect(
      verifyWindowsStackBudget({
        binary: fixture.binaryPath,
        symbolsStore: fixture.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "MISSING_WORKER_POLL_PAIR" });
  });

  it("ignores command names inside unrelated worker generic args for both worker coverage and poll pairing", async () => {
    const dir = makeTempDir("worker-exec-path-only-");

    // (a) Missing real worker, only present inside other_task<...cmd...>::async_fn$0 -> MISSING_ASYNC_COMMAND_WORKER
    const missingRealWorker = buildCompliantFixture({
      workDir: NodePath.join(dir, "missing-real"),
      arch: "x64",
      omitWorkerCommands: new Set(["desktop_bridge_apply_server_exposure"]),
      extraSpecs: [
        {
          symName:
            "bibcode_server::other_task<bibcode_desktop_lib::bridge::desktop_bridge_apply_server_exposure::async_fn$0>::async_fn$0",
          stackBytes: 16_384,
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: missingRealWorker.binaryPath,
        symbolsStore: missingRealWorker.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({
      code: "MISSING_ASYNC_COMMAND_WORKER",
      symbolName: "desktop_bridge_apply_server_exposure",
    });

    // (b) Even with a specific poll for other_task<cmd>, omitting cmd's own raw::poll still fails MISSING_WORKER_POLL_PAIR
    const inventory = extractDesktopCommandInventory(REAL_COMMANDS_DIR);
    const missingPairViaGenericBody = buildCompliantFixture({
      workDir: NodePath.join(dir, "missing-pair"),
      arch: "x64",
      rawPollOverrideSymbol:
        "tokio::runtime::task::raw::poll<bibcode_desktop_lib::startup_backend_task::async_fn$0, alloc::sync::Arc<bibcode_desktop_lib::Runtime>>",
      extraSpecs: [
        {
          symName:
            "tokio::runtime::task::raw::poll<bibcode_desktop_lib::startup_update_checks_task::async_fn$0, alloc::sync::Arc<bibcode_desktop_lib::Runtime>>",
          stackBytes: 16_384,
        },
        ...[...inventory.async]
          .filter((cmd) => cmd !== "desktop_bridge_apply_server_exposure")
          .map((cmd) => ({
            symName: `tokio::runtime::task::raw::poll<bibcode_desktop_lib::bridge::${cmd}::async_fn$0, alloc::sync::Arc<bibcode_desktop_lib::Runtime>>`,
            stackBytes: 16_384,
          })),
        {
          symName:
            "tokio::runtime::task::raw::poll<bibcode_server::other_task<bibcode_desktop_lib::bridge::desktop_bridge_apply_server_exposure::async_fn$0>::async_fn$0, alloc::sync::Arc<bibcode_desktop_lib::Runtime>>",
          stackBytes: 16_384,
        },
        {
          symName:
            "bibcode_server::other_task<bibcode_desktop_lib::bridge::desktop_bridge_apply_server_exposure::async_fn$0>::async_fn$0",
          stackBytes: 16_384,
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: missingPairViaGenericBody.binaryPath,
        symbolsStore: missingPairViaGenericBody.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({
      code: "MISSING_WORKER_POLL_PAIR",
      symbolName: "desktop_bridge_apply_server_exposure",
    });
  });

  it("requires tauri::async_runtime::spawn separately from box_desktop_command while still adding distinct boxing frames", async () => {
    const dir = makeTempDir("boxing-vs-spawn-");

    // box_desktop_command alone without any tauri::async_runtime::spawn -> FAIL MISSING_ASYNC_COMMAND_SPAWN
    const boxingOnly = buildCompliantFixture({
      workDir: NodePath.join(dir, "boxing-only"),
      arch: "x64",
      omitAsyncSpawn: true,
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::box_desktop_command<(), core::future::Ready<()>>",
          stackBytes: 8_192,
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: boxingOnly.binaryPath,
        symbolsStore: boxingOnly.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "MISSING_ASYNC_COMMAND_SPAWN" });

    // Distinct box_desktop_command (60,000) + tauri::async_runtime::spawn (90,000) + dispatcher (120,000) + wrapper (2,048) = 272,048
    const boxingPlusSpawn = buildCompliantFixture({
      workDir: NodePath.join(dir, "boxing-plus-spawn"),
      arch: "x64",
      noInlineSpawnCommands: new Set(["desktop_bridge_apply_server_exposure"]),
      stackOverrides: new Map([["dispatcher", 120_000]]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::box_desktop_command<alloc::string::String>",
          stackBytes: 60_000,
        },
        {
          symName:
            "tauri::async_runtime::spawn<alloc::boxed::Box<dyn core::future::future::Future>>",
          stackBytes: 90_000,
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: boxingPlusSpawn.binaryPath,
        symbolsStore: boxingPlusSpawn.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "UI_IPC_STACK_EXCEEDED", measuredBytes: 272_048 });
  });

  it("rejects forwarding Pin<Box<prepare_desktop_runtime_for_exit>> Future::poll while accepting concrete UFCS Future::poll", async () => {
    const dir = makeTempDir("ufcs-exit-prepare-");

    const forwardingPoll = buildCompliantFixture({
      workDir: NodePath.join(dir, "forwarding"),
      arch: "x64",
      omitAnchors: new Set(["prepare_desktop_runtime_for_exit"]),
      extraSpecs: [
        {
          symName:
            "<core::pin::Pin<alloc::boxed::Box<bibcode_desktop_lib::prepare_desktop_runtime_for_exit::async_fn$0>> as core::future::future::Future>::poll",
          stackBytes: 4_096,
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: forwardingPoll.binaryPath,
        symbolsStore: forwardingPoll.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "MISSING_EXIT_PREPARE" });

    const concretePoll = buildCompliantFixture({
      workDir: NodePath.join(dir, "concrete"),
      arch: "x64",
      omitAnchors: new Set(["prepare_desktop_runtime_for_exit"]),
      extraSpecs: [
        {
          symName:
            "<bibcode_desktop_lib::prepare_desktop_runtime_for_exit::async_fn$0 as core::future::future::Future>::poll",
          stackBytes: 4_096,
        },
      ],
    });
    const report = await verifyWindowsStackBudget({
      binary: concretePoll.binaryPath,
      symbolsStore: concretePoll.symbolsStore,
      arch: "x64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(report.uiExit.totalBytes).toBe(10_240);
  });

  it("excludes Tokio raw::poll<...startup_backend_task...> from uiSpawn and uiStartup totalBytes", async () => {
    const dir = makeTempDir("startup-raw-poll-");

    // (a) Omitting startup_backend_task inline + adding raw::poll<startup_backend_task> -> FAIL MISSING_STARTUP_SPAWN
    const missingSpawn = buildCompliantFixture({
      workDir: NodePath.join(dir, "missing-spawn"),
      arch: "x64",
      omitStartupBackendInline: true,
      extraSpecs: [
        {
          symName:
            "tokio::runtime::task::raw::poll<bibcode_desktop_lib::startup_backend_task::async_fn$0, alloc::sync::Arc<bibcode_desktop_lib::Runtime>>",
          stackBytes: 16_384,
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: missingSpawn.binaryPath,
        symbolsStore: missingSpawn.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "MISSING_STARTUP_SPAWN" });

    // (b) 150,000 setup_desktop_app + 130,000 raw::poll<startup_backend_task> -> PASS at 150,000 (not 280,000!)
    const doesNotOvercount = buildCompliantFixture({
      workDir: NodePath.join(dir, "no-overcount"),
      arch: "x64",
      stackOverrides: new Map([["setup_desktop_app", 150_000]]),
      extraSpecs: [
        {
          symName:
            "tokio::runtime::task::raw::poll<bibcode_desktop_lib::startup_backend_task::async_fn$0, alloc::sync::Arc<bibcode_desktop_lib::Runtime>>",
          stackBytes: 130_000,
        },
      ],
    });
    const report = await verifyWindowsStackBudget({
      binary: doesNotOvercount.binaryPath,
      symbolsStore: doesNotOvercount.symbolsStore,
      arch: "x64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(report.uiStartup.totalBytes).toBe(150_000);
  });

  it("propagates inlined spawn evidence across folded PUBLIC aliases and numbered sibling-inline wrappers", async () => {
    const dir = makeTempDir("folded-alias-and-numbered-spawn-");

    // (a) Folded PUBLIC alias sharing wrapper with specialized inline spawn -> PASS
    const foldedPublicAlias = buildCompliantFixture({
      workDir: NodePath.join(dir, "folded-public-alias"),
      arch: "x64",
      publicAliasTargets: new Map([
        ["desktop_bridge_restore_project_data", "desktop_bridge_get_project_data_statuses"],
      ]),
      specializedInlineSpawnForMerged: true,
    });
    const foldedReport = await verifyWindowsStackBudget({
      binary: foldedPublicAlias.binaryPath,
      symbolsStore: foldedPublicAlias.symbolsStore,
      arch: "x64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(foldedReport.asyncCommandsCovered).toBe(43);

    // (b) Numbered wrapper with sibling command inline + unqualified spawn inline -> PASS
    const numberedSiblingSpawn = buildCompliantFixture({
      workDir: NodePath.join(dir, "numbered-sibling"),
      arch: "x64",
      omitUiCommands: new Set(["desktop_bridge_apply_server_exposure"]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::run::closure$3::closure$42",
          stackBytes: 4_096,
          inlines: [
            { name: "bibcode_desktop_lib::bridge::desktop_bridge_apply_server_exposure" },
            { name: "tauri::async_runtime::spawn", offsetInFn: 8 },
          ],
        },
      ],
    });
    const numberedReport = await verifyWindowsStackBudget({
      binary: numberedSiblingSpawn.binaryPath,
      symbolsStore: numberedSiblingSpawn.symbolsStore,
      arch: "x64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(numberedReport.asyncCommandsCovered).toBe(43);
  });

  it("steps x64 instructions safely so 0xe8 immediate bytes in movabs rax, imm64 are not misread as call rel32", () => {
    // 48 b8 e8 f9 0f 00 00 00 00 00 c3 at RVA 0x1000 -> if naively scanned at +2, e8 f9 0f 00 00 targets 0x2000
    const falsePositiveCode = Buffer.from([
      0x48, 0xb8, 0xe8, 0xf9, 0x0f, 0x00, 0x00, 0x00, 0x00, 0x00, 0xc3,
    ]);
    // Same movabs followed at 0x104a by real call rel32 targeting 0x2000 (next ip = 0x104f -> rel32 = 0x0fb1)
    const realCallCode = Buffer.from([
      0x48, 0xb8, 0xe8, 0xf9, 0x0f, 0x00, 0x00, 0x00, 0x00, 0x00, 0xe8, 0xb1, 0x0f, 0x00, 0x00,
      0xc3,
    ]);
    const falsePositiveTailCode = Buffer.from([
      0x48, 0xb8, 0xe9, 0x79, 0x0f, 0x00, 0x00, 0x00, 0x00, 0x00, 0xc3,
    ]);
    const text = Buffer.alloc(0x100, 0xc3);
    falsePositiveCode.copy(text, 0);
    realCallCode.copy(text, 0x40);
    falsePositiveTailCode.copy(text, 0x80);

    const image = parsePeImage(syntheticPeX64({ text }));
    expect(functionDirectlyCallsAnyRva(image, 0x1000, 0x100b, new Set([0x2000]))).toBe(false);
    expect(functionDirectlyCallsAnyRva(image, 0x1040, 0x1050, new Set([0x2000]))).toBe(true);
    expect(inspectFunctionCallsToRvas(image, 0x1080, 0x108b, new Set([0x2000]))).toEqual({
      hasDirectCall: false,
      hasTailCall: false,
    });
  });

  it("decodes 0x0f multi-byte NOP / SSE2 / Jcc / MOVZX / VEX before call rel32 and throws PeStackDecodeError on invalid x64 opcodes", async () => {
    // (a) 0f 1f 00 (nop dword [rax]); e8 <to 0x2000>; c3 at RVA 0x1000 -> next IP after e8 is 0x1008 -> rel32 = 0x0ff8
    const multiNopCall = Buffer.from([0x0f, 0x1f, 0x00, 0xe8, 0xf8, 0x0f, 0x00, 0x00, 0xc3]);
    // (b) 0f 57 c0 (xorps xmm0, xmm0); e8 <to 0x2000>; c3 at RVA 0x1020 -> next IP = 0x1028 -> rel32 = 0x0fd8
    const xorpsCall = Buffer.from([0x0f, 0x57, 0xc0, 0xe8, 0xd8, 0x0f, 0x00, 0x00, 0xc3]);
    // (c) 0f 84 00 00 00 00 (je +0); 0f b6 c0 (movzx eax, al); c5 f8 77 (vzeroupper); e8 <to 0x2000>; c3 at RVA 0x1040 -> next IP = 0x1051 -> rel32 = 0x0faf
    const jccMovzxVexCall = Buffer.from([
      0x0f, 0x84, 0x00, 0x00, 0x00, 0x00, 0x0f, 0xb6, 0xc0, 0xc5, 0xf8, 0x77, 0xe8, 0xaf, 0x0f,
      0x00, 0x00, 0xc3,
    ]);
    // (d) 0x06 invalid opcode in 64-bit mode before e8 at RVA 0x1080 -> MUST throw PeStackDecodeError
    const invalidOpCode = Buffer.from([0x06, 0xe8, 0x7a, 0x0f, 0x00, 0x00, 0xc3]);

    const text = Buffer.alloc(0x100, 0x90);
    multiNopCall.copy(text, 0);
    xorpsCall.copy(text, 0x20);
    jccMovzxVexCall.copy(text, 0x40);
    invalidOpCode.copy(text, 0x80);

    const image = parsePeImage(syntheticPeX64({ text }));
    expect(inspectFunctionCallsToRvas(image, 0x1000, 0x1009, new Set([0x2000]))).toEqual({
      hasDirectCall: true,
      hasTailCall: false,
    });
    expect(inspectFunctionCallsToRvas(image, 0x1020, 0x1029, new Set([0x2000]))).toEqual({
      hasDirectCall: true,
      hasTailCall: false,
    });
    expect(inspectFunctionCallsToRvas(image, 0x1040, 0x1052, new Set([0x2000]))).toEqual({
      hasDirectCall: true,
      hasTailCall: false,
    });
    expect(() => inspectFunctionCallsToRvas(image, 0x1080, 0x1087, new Set([0x2000]))).toThrow(
      PeStackDecodeError,
    );

    // 140 KB outer setup closure with xorps xmm0, xmm0 (0f 57 c0) before calling 130 KB setup_desktop_app fails UI_STARTUP_STACK_EXCEEDED at 270,000
    const xorpsDir = makeTempDir("xorps-startup-");
    const xorpsSetup = buildCompliantFixture({
      workDir: xorpsDir,
      arch: "x64",
      stackOverrides: new Map([["setup_desktop_app", 130_000]]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::run::closure$1",
          stackBytes: 140_000,
          callTargetSym: "bibcode_desktop_lib::setup_desktop_app",
        },
      ],
    });
    // Patch run::closure$1 bytes to prefix `0f 57 c0` (xorps xmm0, xmm0) after its 7-byte prologue before e8 call
    const rawPe = NodeFS.readFileSync(xorpsSetup.binaryPath);
    const parsedXorps = parsePeImage(rawPe);
    const symXorps = await indexSymFunctionsStream(xorpsSetup.symPath);
    const closureFn = symXorps.funcs.find((f) => f.name === "bibcode_desktop_lib::run::closure$1")!;
    const setupFn = symXorps.funcs.find(
      (f) => f.name === "bibcode_desktop_lib::setup_desktop_app",
    )!;
    const closureFileOff = parsedXorps.rvaToFileOffset(closureFn.rva)!;
    // Write: 48 81 ec <140000> (7B) | 0f 57 c0 (3B) | e8 <setup> (5B) | 48 81 c4 <140000> (7B) | c3 (1B)
    rawPe.writeUInt8(0x48, closureFileOff);
    rawPe.writeUInt8(0x81, closureFileOff + 1);
    rawPe.writeUInt8(0xec, closureFileOff + 2);
    rawPe.writeUInt32LE(140_000, closureFileOff + 3);
    rawPe.writeUInt8(0x0f, closureFileOff + 7);
    rawPe.writeUInt8(0x57, closureFileOff + 8);
    rawPe.writeUInt8(0xc0, closureFileOff + 9);
    rawPe.writeUInt8(0xe8, closureFileOff + 10);
    rawPe.writeInt32LE((setupFn.rva - (closureFn.rva + 15)) | 0, closureFileOff + 11);
    rawPe.writeUInt8(0x48, closureFileOff + 15);
    rawPe.writeUInt8(0x81, closureFileOff + 16);
    rawPe.writeUInt8(0xc4, closureFileOff + 17);
    rawPe.writeUInt32LE(140_000, closureFileOff + 18);
    rawPe.writeUInt8(0xc3, closureFileOff + 22);
    NodeFS.writeFileSync(xorpsSetup.binaryPath, rawPe);

    await expect(
      verifyWindowsStackBudget({
        binary: xorpsSetup.binaryPath,
        symbolsStore: xorpsSetup.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "UI_STARTUP_STACK_EXCEEDED", measuredBytes: 270_000 });
  });

  it("rejects non-frameless missing-.pdata functions (300 KB worker with __chkstk) while accepting true frameless leaves", async () => {
    const dir = makeTempDir("verified-frameless-leaf-");

    // Codex #4 repro: 300,000 B non-required worker with __chkstk and zeroed .pdata MUST fail with MISSING_PDATA_ENTRY
    const nonLeafNoPdata = buildCompliantFixture({
      workDir: NodePath.join(dir, "non-leaf-no-pdata"),
      arch: "x64",
      extraSpecs: [
        {
          symName: "bibcode_server::runtime::other_task::async_fn$0",
          stackBytes: 300_000,
          useChkstk: true,
        },
      ],
      zeroPdataSymbols: new Set(["bibcode_server::runtime::other_task::async_fn$0"]),
    });
    await expect(
      verifyWindowsStackBudget({
        binary: nonLeafNoPdata.binaryPath,
        symbolsStore: nonLeafNoPdata.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "MISSING_PDATA_ENTRY" });

    // True frameless leaf on ARM64 without .pdata passes cleanly
    const armLeaf = buildCompliantFixture({
      workDir: NodePath.join(dir, "arm64-frameless-leaf"),
      arch: "arm64",
      framelessLeafCommands: new Set(["desktop_bridge_get_linux_software_rendering"]),
    });
    const armLeafReport = await verifyWindowsStackBudget({
      binary: armLeaf.binaryPath,
      symbolsStore: armLeaf.symbolsStore,
      arch: "arm64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(armLeafReport.syncCommandsCovered).toBe(32);
  });

  it("accounts directly-called out-of-line shared spawn frames in uiStartup", async () => {
    const dir = makeTempDir("startup-shared-spawn-");

    // Codex #5 repro: 150 KB setup_desktop_app (startup tasks inlined) directly calling 130 KB shared spawn -> FAIL at 280,000
    const fixture = buildCompliantFixture({
      workDir: dir,
      arch: "x64",
      stackOverrides: new Map([["setup_desktop_app", 150_000]]),
      extraSpecs: [
        {
          symName:
            "tauri::async_runtime::spawn<core::pin::Pin<alloc::boxed::Box<dyn core::future::future::Future>>>",
          stackBytes: 130_000,
        },
      ],
      // setup_desktop_app calls the shared spawn via callTargetSym override below
      omitAnchors: new Set(["setup_desktop_app"]),
    });
    // Actually keep setup_desktop_app inlines AND callTargetSym via extraSpecs:
    const fixtureWithCall = buildCompliantFixture({
      workDir: NodePath.join(dir, "with-call"),
      arch: "x64",
      omitAnchors: new Set(["setup_desktop_app"]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::setup_desktop_app",
          stackBytes: 150_000,
          inlines: [
            { name: "bibcode_desktop_lib::startup_backend_task", offsetInFn: 4 },
            { name: "bibcode_desktop_lib::startup_update_checks_task", offsetInFn: 8 },
          ],
          callTargetSym:
            "tauri::async_runtime::spawn<core::pin::Pin<alloc::boxed::Box<dyn core::future::future::Future>>>",
        },
        {
          symName:
            "tauri::async_runtime::spawn<core::pin::Pin<alloc::boxed::Box<dyn core::future::future::Future>>>",
          stackBytes: 130_000,
        },
      ],
    });
    void fixture;

    await expect(
      verifyWindowsStackBudget({
        binary: fixtureWithCall.binaryPath,
        symbolsStore: fixtureWithCall.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "UI_STARTUP_STACK_EXCEEDED", measuredBytes: 280_000 });
  });

  it("globally maximizes UI IPC (resolver, boxing, spawn) across overlapping role candidates", async () => {
    const dir = makeTempDir("global-ui-ipc-max-");

    // Codex #6 repro: 8,192 dispatcher + 2,048 wrapper + 125,000 resolver A + 130,000 resolver B containing inline spawn
    // Greedy sequential selection picks B (130,000) for resolver and collapses spawn -> 140,240; global max picks A + B = 265,240 > 262,144!
    const fixture = buildCompliantFixture({
      workDir: dir,
      arch: "x64",
      noInlineSpawnCommands: new Set(["desktop_bridge_apply_server_exposure"]),
      stackOverrides: new Map([["dispatcher", 8_192]]),
      extraSpecs: [
        {
          symName: "tauri::ipc::InvokeResolver::respond_async_serialized<example::CmdA>",
          stackBytes: 125_000,
        },
        {
          symName: "tauri::ipc::InvokeResolver::respond_async_serialized<example::CmdB>",
          stackBytes: 130_000,
          inlines: [
            {
              name: "tauri::async_runtime::spawn<core::pin::Pin<alloc::boxed::Box<dyn core::future::future::Future>>>",
              offsetInFn: 4,
            },
          ],
        },
      ],
    });

    await expect(
      verifyWindowsStackBudget({
        binary: fixture.binaryPath,
        symbolsStore: fixture.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "UI_IPC_STACK_EXCEEDED", measuredBytes: 265_240 });
  });

  it("ignores worker-side inline tauri::async_runtime::spawn when checking UI async command spawn coverage", async () => {
    const dir = makeTempDir("worker-inline-spawn-");

    // Codex #7 repro: noInlineSpawnCommands for desktop_bridge_apply_server_exposure + worker async_block$1 with unqualified inline spawn -> FAIL MISSING_ASYNC_COMMAND_SPAWN
    const fixture = buildCompliantFixture({
      workDir: dir,
      arch: "x64",
      noInlineSpawnCommands: new Set(["desktop_bridge_apply_server_exposure"]),
      extraSpecs: [
        {
          symName:
            "bibcode_desktop_lib::bridge::desktop_bridge_apply_server_exposure::async_block$1",
          stackBytes: 16_384,
          inlines: [{ name: "tauri::async_runtime::spawn", offsetInFn: 4 }],
        },
      ],
    });

    await expect(
      verifyWindowsStackBudget({
        binary: fixture.binaryPath,
        symbolsStore: fixture.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({
      code: "MISSING_ASYNC_COMMAND_SPAWN",
      symbolName: "desktop_bridge_apply_server_exposure",
    });
  });

  it("classifies raw::poll<F, S> structurally by unwrapping Pin/Box on F without falling through to nested Output generics", async () => {
    const dir = makeTempDir("poll-future-classification-");

    // Codex #8 repro 1: Ready<Pin<Box<dyn Future<Output = ()>>>> is a concrete Ready future, NOT erased dyn Future -> MISSING_WORKER_POLL_PAIR
    const readyWrappedDyn = buildCompliantFixture({
      workDir: NodePath.join(dir, "ready-wrapped-dyn"),
      arch: "x64",
      rawPollOverrideSymbol:
        "tokio::runtime::task::raw::poll<core::future::ready::Ready<core::pin::Pin<alloc::boxed::Box<dyn core::future::future::Future<Output = ()>>>>, alloc::sync::Arc<bibcode_desktop_lib::Runtime>>",
    });
    await expect(
      verifyWindowsStackBudget({
        binary: readyWrappedDyn.binaryPath,
        symbolsStore: readyWrappedDyn.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "MISSING_WORKER_POLL_PAIR" });

    // Codex #8 repro 2: Per-command specific polls where one command wraps its concrete future in Pin<Box<cmd::async_fn$0>> -> PASS
    const inventory = extractDesktopCommandInventory(REAL_COMMANDS_DIR);
    const pinBoxConcrete = buildCompliantFixture({
      workDir: NodePath.join(dir, "pin-box-concrete"),
      arch: "x64",
      rawPollOverrideSymbol:
        "tokio::runtime::task::raw::poll<core::pin::Pin<alloc::boxed::Box<bibcode_desktop_lib::bridge::desktop_preview_create_tab::async_fn$0>>, alloc::sync::Arc<bibcode_desktop_lib::Runtime>>",
      extraSpecs: [
        {
          symName:
            "tokio::runtime::task::raw::poll<bibcode_desktop_lib::startup_backend_task::async_fn$0, alloc::sync::Arc<bibcode_desktop_lib::Runtime>>",
          stackBytes: 16_384,
        },
        {
          symName:
            "tokio::runtime::task::raw::poll<bibcode_desktop_lib::startup_update_checks_task::async_fn$0, alloc::sync::Arc<bibcode_desktop_lib::Runtime>>",
          stackBytes: 16_384,
        },
        ...[...inventory.async]
          .filter((cmd) => cmd !== "desktop_preview_create_tab")
          .map((cmd) => ({
            symName: `tokio::runtime::task::raw::poll<bibcode_desktop_lib::bridge::${cmd}::async_fn$0, alloc::sync::Arc<bibcode_desktop_lib::Runtime>>`,
            stackBytes: 16_384,
          })),
      ],
    });
    const report = await verifyWindowsStackBudget({
      binary: pinBoxConcrete.binaryPath,
      symbolsStore: pinBoxConcrete.symbolsStore,
      arch: "x64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(report.asyncCommandsCovered).toBe(43);
  });

  it("enforces strict executing-path UI command wrapper ownership instead of generic type arguments", async () => {
    const dir = makeTempDir("strict-ui-ownership-");

    // Codex #9 half 1: omit UI record for desktop_bridge_get_bridge_metadata and add example::inspect<...cmd...> -> MUST FAIL MISSING_SYNC_COMMAND_UI
    const missingUiViaGeneric = buildCompliantFixture({
      workDir: NodePath.join(dir, "missing-ui"),
      arch: "x64",
      omitUiCommands: new Set(["desktop_bridge_get_bridge_metadata"]),
      extraSpecs: [
        {
          symName:
            "example::inspect<bibcode_desktop_lib::bridge::desktop_bridge_get_bridge_metadata>",
          stackBytes: 4_096,
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: missingUiViaGeneric.binaryPath,
        symbolsStore: missingUiViaGeneric.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({
      code: "MISSING_SYNC_COMMAND_UI",
      symbolName: "desktop_bridge_get_bridge_metadata",
    });

    // Codex #9 half 2: real 140 KB wrapper + unrelated 120 KB example::inspect<...cmd...> -> PASS without adding 120 KB
    const doesNotAddGeneric = buildCompliantFixture({
      workDir: NodePath.join(dir, "no-inflate"),
      arch: "x64",
      stackOverrides: new Map([
        ["dispatcher", 8_192],
        ["ui:desktop_bridge_get_bridge_metadata", 140_000],
      ]),
      extraSpecs: [
        {
          symName:
            "example::inspect<bibcode_desktop_lib::bridge::desktop_bridge_get_bridge_metadata>",
          stackBytes: 120_000,
        },
      ],
    });
    const report = await verifyWindowsStackBudget({
      binary: doesNotAddGeneric.binaryPath,
      symbolsStore: doesNotAddGeneric.symbolsStore,
      arch: "x64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(report.uiIpc.totalBytes).toBe(148_192);
  });

  it("requires exact :: path boundaries so spawn_blocking never satisfies tauri::async_runtime::spawn", async () => {
    const dir = makeTempDir("exact-spawn-path-");

    // Codex #10 repro: omitAsyncSpawn + spawn_blocking<example::Job> -> MUST FAIL MISSING_ASYNC_COMMAND_SPAWN
    const fixture = buildCompliantFixture({
      workDir: dir,
      arch: "x64",
      omitAsyncSpawn: true,
      extraSpecs: [
        {
          symName: "tauri::async_runtime::spawn_blocking<example::Job>",
          stackBytes: 16_384,
        },
      ],
    });

    await expect(
      verifyWindowsStackBudget({
        binary: fixture.binaryPath,
        symbolsStore: fixture.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "MISSING_ASYNC_COMMAND_SPAWN" });
  });

  it("distinguishes direct vs tail-call exit block_on frames (max for tail jump, sum for direct call)", async () => {
    const dir = makeTempDir("exit-block-on-tail-vs-direct-");

    // Codex #11 repro (tail): 140 KB handle_desktop_run_event tail-jumping to 125 KB unqualified block_on calling 2,048 B prepare_desktop_runtime_for_exit -> PASS at 140,000
    const tailExit = buildCompliantFixture({
      workDir: NodePath.join(dir, "tail-exit"),
      arch: "x64",
      omitAnchors: new Set(["handle_desktop_run_event", "block_on"]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::handle_desktop_run_event",
          stackBytes: 140_000,
          tailCallTargetSym: "tauri::async_runtime::block_on",
        },
        {
          symName: "tauri::async_runtime::block_on",
          stackBytes: 125_000,
          callTargetSym: "bibcode_desktop_lib::prepare_desktop_runtime_for_exit::async_fn$0",
        },
      ],
    });
    const tailReport = await verifyWindowsStackBudget({
      binary: tailExit.binaryPath,
      symbolsStore: tailExit.symbolsStore,
      arch: "x64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(tailReport.uiExit.totalBytes).toBe(140_000);

    // Direct call of the same sizes -> FAIL at 140,000 + 125,000 + 2,048 = 267,048
    const directExit = buildCompliantFixture({
      workDir: NodePath.join(dir, "direct-exit"),
      arch: "x64",
      omitAnchors: new Set(["handle_desktop_run_event", "block_on"]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::handle_desktop_run_event",
          stackBytes: 140_000,
          callTargetSym: "tauri::async_runtime::block_on",
        },
        {
          symName: "tauri::async_runtime::block_on",
          stackBytes: 125_000,
          callTargetSym: "bibcode_desktop_lib::prepare_desktop_runtime_for_exit::async_fn$0",
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: directExit.binaryPath,
        symbolsStore: directExit.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "UI_EXIT_STACK_EXCEEDED", measuredBytes: 267_048 });
  });

  it("emits reachable executable prologues and epilogues before tail jumps in x64 and ARM64 synthetic PE fixtures", async () => {
    const dir = makeTempDir("reachable-fixture-prolog-epilog-");

    // Codex #13 repro: tail-calling outer closure must NOT start with 0xc3 (x64) or 0x00000000 (ARM64)
    const x64Fixture = buildCompliantFixture({
      workDir: NodePath.join(dir, "x64"),
      arch: "x64",
      stackOverrides: new Map([["setup_desktop_app", 130_000]]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::run::closure$1",
          stackBytes: 140_000,
          tailCallTargetSym: "bibcode_desktop_lib::setup_desktop_app",
        },
      ],
    });
    const x64Pe = parsePeImage(NodeFS.readFileSync(x64Fixture.binaryPath));
    const x64Sym = await indexSymFunctionsStream(x64Fixture.symPath);
    const x64Closure = x64Sym.funcs.find((f) => f.name === "bibcode_desktop_lib::run::closure$1")!;
    const x64Bytes = x64Pe.sliceRva(x64Closure.rva, x64Closure.size)!;
    expect(x64Bytes[0]).not.toBe(0xc3);
    // sub rsp, 140_000 (48 81 ec ...) + add rsp, 140_000 (48 81 c4 ...) + jmp rel32 (e9 ...)
    expect(x64Bytes.subarray(0, 3)).toEqual(Buffer.from([0x48, 0x81, 0xec]));
    expect(x64Bytes.readUInt32LE(3)).toBe(140_000);
    expect(x64Bytes.subarray(7, 10)).toEqual(Buffer.from([0x48, 0x81, 0xc4]));
    expect(x64Bytes.readUInt32LE(10)).toBe(140_000);
    expect(x64Bytes[14]).toBe(0xe9);

    const arm64Fixture = buildCompliantFixture({
      workDir: NodePath.join(dir, "arm64"),
      arch: "arm64",
      stackOverrides: new Map([["setup_desktop_app", 130_000]]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::run::closure$1",
          stackBytes: 140_000,
          tailCallTargetSym: "bibcode_desktop_lib::setup_desktop_app",
        },
      ],
    });
    const armPe = parsePeImage(NodeFS.readFileSync(arm64Fixture.binaryPath));
    const armSym = await indexSymFunctionsStream(arm64Fixture.symPath);
    const armClosure = armSym.funcs.find((f) => f.name === "bibcode_desktop_lib::run::closure$1")!;
    const armBytes = armPe.sliceRva(armClosure.rva, armClosure.size)!;
    expect(armBytes.readUInt32LE(0)).not.toBe(0x00000000);
    // Prologue: sub sp, sp, #... followed by epilogue add sp, sp, #... followed by b imm26
    expect((armBytes.readUInt32LE(0) & 0xff0003ff) >>> 0).toBe(0xd10003ff);
    // Locate the tail `b` instruction and verify the preceding instructions restore sp via `add sp, sp, #...`
    let bOffset = -1;
    for (let off = 0; off <= armBytes.length - 4; off += 4) {
      if ((armBytes.readUInt32LE(off) & 0xfc000000) >>> 0 === 0x14000000) {
        bOffset = off;
        break;
      }
    }
    expect(bOffset).toBeGreaterThanOrEqual(8);
    expect((armBytes.readUInt32LE(bOffset - 4) & 0xff0003ff) >>> 0).toBe(0x910003ff);
  });

  it("retains still-live outer .run callback frames when handle_desktop_run_event tail-jumps to block_on (Claude #1, Codex #4)", async () => {
    const dir = makeTempDir("tail-retain-outer-run-");

    // 4a (Claude #1): 140K outer run::closure$2 directly calls 8,192 handle_desktop_run_event which tail-jumps to 125K block_on calling 2,048 prepare_desktop_runtime_for_exit -> 267,048
    const exitClaude1 = buildCompliantFixture({
      workDir: NodePath.join(dir, "exit-claude-1"),
      arch: "x64",
      omitAnchors: new Set(["handle_desktop_run_event", "block_on"]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::run::closure$2",
          stackBytes: 140_000,
          callTargetSym: "bibcode_desktop_lib::handle_desktop_run_event",
        },
        {
          symName: "bibcode_desktop_lib::handle_desktop_run_event",
          stackBytes: 8_192,
          tailCallTargetSym: "tauri::async_runtime::block_on",
        },
        {
          symName: "tauri::async_runtime::block_on",
          stackBytes: 125_000,
          callTargetSym: "bibcode_desktop_lib::prepare_desktop_runtime_for_exit::async_fn$0",
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: exitClaude1.binaryPath,
        symbolsStore: exitClaude1.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "UI_EXIT_STACK_EXCEEDED", measuredBytes: 267_048 });

    // 4b (Codex #4): 150K outer run::closure$2 directly calls 2,048 handle_desktop_run_event which tail-jumps to 125K block_on calling 2,048 prepare_desktop_runtime_for_exit -> 277,048
    const exitCodex4 = buildCompliantFixture({
      workDir: NodePath.join(dir, "exit-codex-4"),
      arch: "x64",
      omitAnchors: new Set(["handle_desktop_run_event", "block_on"]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::run::closure$2",
          stackBytes: 150_000,
          callTargetSym: "bibcode_desktop_lib::handle_desktop_run_event",
        },
        {
          symName: "bibcode_desktop_lib::handle_desktop_run_event",
          stackBytes: 2_048,
          tailCallTargetSym: "tauri::async_runtime::block_on",
        },
        {
          symName: "tauri::async_runtime::block_on",
          stackBytes: 125_000,
          callTargetSym: "bibcode_desktop_lib::prepare_desktop_runtime_for_exit::async_fn$0",
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: exitCodex4.binaryPath,
        symbolsStore: exitCodex4.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "UI_EXIT_STACK_EXCEEDED", measuredBytes: 277_048 });
  });

  it("retains still-live outer .setup callback frames across setup_desktop_app / box_desktop_command tail jumps to shared spawn (Claude #2, Codex #5)", async () => {
    const dir = makeTempDir("tail-retain-outer-setup-");

    // 5a (Codex #5): 150K outer run::closure$1 directly calls 2,048 setup_desktop_app which tail-jumps to 130K shared spawn -> 280,000
    const setupCodex5 = buildCompliantFixture({
      workDir: NodePath.join(dir, "setup-codex-5"),
      arch: "x64",
      omitAnchors: new Set(["setup_desktop_app"]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::run::closure$1",
          stackBytes: 150_000,
          callTargetSym: "bibcode_desktop_lib::setup_desktop_app",
        },
        {
          symName: "bibcode_desktop_lib::setup_desktop_app",
          stackBytes: 2_048,
          inlines: [
            { name: "bibcode_desktop_lib::startup_backend_task", offsetInFn: 4 },
            { name: "bibcode_desktop_lib::startup_update_checks_task", offsetInFn: 8 },
          ],
          tailCallTargetSym:
            "tauri::async_runtime::spawn<core::pin::Pin<alloc::boxed::Box<dyn core::future::future::Future>>>",
        },
        {
          symName:
            "tauri::async_runtime::spawn<core::pin::Pin<alloc::boxed::Box<dyn core::future::future::Future>>>",
          stackBytes: 130_000,
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: setupCodex5.binaryPath,
        symbolsStore: setupCodex5.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "UI_STARTUP_STACK_EXCEEDED", measuredBytes: 280_000 });

    // 5b (Claude #2): 140K outer run::closure$1 -> direct 2,048 setup_desktop_app -> direct 4,096 box_desktop_command -> tail 130K spawn -> 272,048
    const setupClaude2 = buildCompliantFixture({
      workDir: NodePath.join(dir, "setup-claude-2"),
      arch: "x64",
      omitAnchors: new Set(["setup_desktop_app"]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::run::closure$1",
          stackBytes: 140_000,
          callTargetSym: "bibcode_desktop_lib::setup_desktop_app",
        },
        {
          symName: "bibcode_desktop_lib::setup_desktop_app",
          stackBytes: 2_048,
          inlines: [
            { name: "bibcode_desktop_lib::startup_backend_task", offsetInFn: 4 },
            { name: "bibcode_desktop_lib::startup_update_checks_task", offsetInFn: 8 },
          ],
          callTargetSym: "bibcode_desktop_lib::box_desktop_command<alloc::string::String>",
        },
        {
          symName: "bibcode_desktop_lib::box_desktop_command<alloc::string::String>",
          stackBytes: 4_096,
          tailCallTargetSym:
            "tauri::async_runtime::spawn<core::pin::Pin<alloc::boxed::Box<dyn core::future::future::Future>>>",
        },
        {
          symName:
            "tauri::async_runtime::spawn<core::pin::Pin<alloc::boxed::Box<dyn core::future::future::Future>>>",
          stackBytes: 130_000,
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: setupClaude2.binaryPath,
        symbolsStore: setupClaude2.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "UI_STARTUP_STACK_EXCEEDED", measuredBytes: 272_048 });
  });

  it("discovers covered PUBLIC aliases when scanning physical startup spawn/box callees (Codex #6)", async () => {
    const dir = makeTempDir("startup-public-alias-");
    const publicAliasSpawn = buildCompliantFixture({
      workDir: dir,
      arch: "x64",
      omitAnchors: new Set(["setup_desktop_app"]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::setup_desktop_app",
          stackBytes: 150_000,
          inlines: [
            { name: "bibcode_desktop_lib::startup_backend_task", offsetInFn: 4 },
            { name: "bibcode_desktop_lib::startup_update_checks_task", offsetInFn: 8 },
          ],
          callTargetSym: "tauri::async_runtime::spawn",
        },
        {
          symName: "example::folded",
          stackBytes: 130_000,
          isMergedFunc: true,
        },
        {
          symName: "tauri::async_runtime::spawn",
          stackBytes: 0,
          publicAliasForSym: "example::folded",
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: publicAliasSpawn.binaryPath,
        symbolsStore: publicAliasSpawn.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "UI_STARTUP_STACK_EXCEEDED", measuredBytes: 280_000 });
  });

  it("requires per-anchor startup spawn evidence and takes max across sequential startup spawns (Codex #9, #11; Claude #4)", async () => {
    const dir = makeTempDir("per-anchor-sequential-startup-");

    // 9 (Codex #9 / Claude #4): Both worker bodies exist, setup has ONLY startup_update_checks_task inline + direct call to spawn<startup_update_checks_task> -> MUST FAIL MISSING_STARTUP_SPAWN for startup_backend_task
    const missingBackendSpawn = buildCompliantFixture({
      workDir: NodePath.join(dir, "missing-backend-spawn"),
      arch: "x64",
      omitAnchors: new Set(["setup_desktop_app"]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::setup_desktop_app",
          stackBytes: 8_192,
          inlines: [{ name: "bibcode_desktop_lib::startup_update_checks_task", offsetInFn: 8 }],
          callTargetSym:
            "tauri::async_runtime::spawn<bibcode_desktop_lib::startup_update_checks_task>",
        },
        {
          symName: "tauri::async_runtime::spawn<bibcode_desktop_lib::startup_update_checks_task>",
          stackBytes: 16_384,
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: missingBackendSpawn.binaryPath,
        symbolsStore: missingBackendSpawn.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({
      code: "MISSING_STARTUP_SPAWN",
      symbolName: "startup_backend_task",
    });

    // 11 (Codex #11): 110K setup_desktop_app sequentially calls 80K backend spawn and 80K update-check spawn -> PASSES at 190,000 (not 270,000!)
    const sequentialStartupSpawns = buildCompliantFixture({
      workDir: NodePath.join(dir, "sequential-startup-spawns"),
      arch: "x64",
      omitAnchors: new Set(["setup_desktop_app"]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::setup_desktop_app",
          stackBytes: 110_000,
          inlines: [
            { name: "bibcode_desktop_lib::startup_backend_task", offsetInFn: 4 },
            { name: "bibcode_desktop_lib::startup_update_checks_task", offsetInFn: 8 },
          ],
          callTargetSym: "tauri::async_runtime::spawn<bibcode_desktop_lib::startup_backend_task>",
        },
        {
          symName: "tauri::async_runtime::spawn<bibcode_desktop_lib::startup_backend_task>",
          stackBytes: 80_000,
        },
        {
          symName: "tauri::async_runtime::spawn<bibcode_desktop_lib::startup_update_checks_task>",
          stackBytes: 80_000,
        },
      ],
    });
    const seqPe = NodeFS.readFileSync(sequentialStartupSpawns.binaryPath);
    const parsedSeq = parsePeImage(seqPe);
    const seqSym = await indexSymFunctionsStream(sequentialStartupSpawns.symPath);
    const seqSetup = seqSym.funcs.find((f) => f.name === "bibcode_desktop_lib::setup_desktop_app")!;
    const seqBackendSpawn = seqSym.funcs.find(
      (f) => f.name === "tauri::async_runtime::spawn<bibcode_desktop_lib::startup_backend_task>",
    )!;
    const seqUpdateSpawn = seqSym.funcs.find(
      (f) =>
        f.name === "tauri::async_runtime::spawn<bibcode_desktop_lib::startup_update_checks_task>",
    )!;
    const seqOff = parsedSeq.rvaToFileOffset(seqSetup.rva)!;
    seqPe.writeUInt8(0x48, seqOff);
    seqPe.writeUInt8(0x81, seqOff + 1);
    seqPe.writeUInt8(0xec, seqOff + 2);
    seqPe.writeUInt32LE(110_000, seqOff + 3);
    seqPe.writeUInt8(0xe8, seqOff + 7);
    seqPe.writeInt32LE((seqBackendSpawn.rva - (seqSetup.rva + 12)) | 0, seqOff + 8);
    seqPe.writeUInt8(0xe8, seqOff + 12);
    seqPe.writeInt32LE((seqUpdateSpawn.rva - (seqSetup.rva + 17)) | 0, seqOff + 13);
    seqPe.writeUInt8(0x48, seqOff + 17);
    seqPe.writeUInt8(0x81, seqOff + 18);
    seqPe.writeUInt8(0xc4, seqOff + 19);
    seqPe.writeUInt32LE(110_000, seqOff + 20);
    seqPe.writeUInt8(0xc3, seqOff + 24);
    NodeFS.writeFileSync(sequentialStartupSpawns.binaryPath, seqPe);

    const seqReport = await verifyWindowsStackBudget({
      binary: sequentialStartupSpawns.binaryPath,
      symbolsStore: sequentialStartupSpawns.symbolsStore,
      arch: "x64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(seqReport.uiStartup.totalBytes).toBe(190_000);
  });

  it("rejects x64 SIMD-to-GPR RSP spoof in full verifier (Codex #7)", async () => {
    const dir = makeTempDir("simd-rsp-spoof-");
    const codex7Body = Buffer.from([
      0x66, 0x48, 0x0f, 0x6e, 0xcc, 0x48, 0x8d, 0x84, 0x24, 0x20, 0x6c, 0xfb, 0xff, 0x66, 0x48,
      0x0f, 0x6e, 0xc0, 0x66, 0x48, 0x0f, 0x7e, 0xc4, 0x66, 0x48, 0x0f, 0x7e, 0xcc, 0xc3,
    ]);
    const simdSpoof = buildCompliantFixture({
      workDir: dir,
      arch: "x64",
      extraSpecs: [
        {
          symName: "bibcode_server::runtime::other_task::async_fn$0",
          stackBytes: 300_000,
        },
      ],
      zeroPdataSymbols: new Set(["bibcode_server::runtime::other_task::async_fn$0"]),
    });
    const spoofPe = NodeFS.readFileSync(simdSpoof.binaryPath);
    const parsedSpoof = parsePeImage(spoofPe);
    const spoofSym = await indexSymFunctionsStream(simdSpoof.symPath);
    const spoofFn = spoofSym.funcs.find(
      (f) => f.name === "bibcode_server::runtime::other_task::async_fn$0",
    )!;
    const spoofFileOff = parsedSpoof.rvaToFileOffset(spoofFn.rva)!;
    codex7Body.copy(spoofPe, spoofFileOff);
    spoofPe.fill(0xc3, spoofFileOff + codex7Body.length, spoofFileOff + 32);
    NodeFS.writeFileSync(simdSpoof.binaryPath, spoofPe);

    await expect(
      verifyWindowsStackBudget({
        binary: simdSpoof.binaryPath,
        symbolsStore: simdSpoof.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "MISSING_PDATA_ENTRY" });
  });

  it("decodes prefix-aware 66 0f 78 EXTRQ before direct call rel32 (Codex #8)", () => {
    const extrqCallCode = Buffer.from([
      0x66, 0x0f, 0x78, 0xc0, 0x3d, 0x00, 0xe8, 0xf5, 0x0f, 0x00, 0x00, 0xc3,
    ]);
    const textExtrq = Buffer.alloc(0x40, 0xc3);
    extrqCallCode.copy(textExtrq, 0);
    const extrqPe = parsePeImage(syntheticPeX64({ text: textExtrq }));
    expect(
      inspectFunctionCallsToRvas(extrqPe, 0x1000, 0x1000 + extrqCallCode.length, new Set([0x2000])),
    ).toEqual({
      hasDirectCall: true,
      hasTailCall: false,
    });
  });

  it("anchors qualified free-function path matching to start of executing path (Codex #10)", async () => {
    const dir = makeTempDir("anchored-qualified-path-");
    const prefixedSpawn = buildCompliantFixture({
      workDir: dir,
      arch: "x64",
      omitAsyncSpawn: true,
      extraSpecs: [
        {
          symName: "example::tauri::async_runtime::spawn<example::Job>",
          stackBytes: 16_384,
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: prefixedSpawn.binaryPath,
        symbolsStore: prefixedSpawn.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "MISSING_ASYNC_COMMAND_SPAWN" });
  });

  it("preserves and restores x30 in ARM64 non-leaf synthetic fixtures (Codex #14)", async () => {
    const dir = makeTempDir("arm64-call-x30-");
    const arm64CallFixture = buildCompliantFixture({
      workDir: dir,
      arch: "arm64",
      stackOverrides: new Map([["setup_desktop_app", 64]]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::run::closure$1",
          stackBytes: 128,
          callTargetSym: "bibcode_desktop_lib::setup_desktop_app",
        },
      ],
    });
    const armCallPe = parsePeImage(NodeFS.readFileSync(arm64CallFixture.binaryPath));
    const armCallSym = await indexSymFunctionsStream(arm64CallFixture.symPath);
    const armCallClosure = armCallSym.funcs.find(
      (f) => f.name === "bibcode_desktop_lib::run::closure$1",
    )!;
    const armCallBytes = armCallPe.sliceRva(armCallClosure.rva, armCallClosure.size)!;
    const armWords: number[] = [];
    for (let off = 0; off <= armCallBytes.length - 4; off += 4) {
      armWords.push(armCallBytes.readUInt32LE(off));
    }
    const blIdx = armWords.findIndex((w) => (w & 0xfc000000) >>> 0 === 0x94000000);
    const retIdx = armWords.findIndex(
      (w, idx) => idx > blIdx && (w & 0xfffffc1f) >>> 0 === 0xd65f0000,
    );
    expect(blIdx).toBeGreaterThan(0);
    expect(retIdx).toBeGreaterThan(blIdx);
    expect(armWords.slice(0, blIdx)).toContain(0xa9bf7bfd);
    expect(armWords.slice(blIdx + 1, retIdx)).toContain(0xa8c17bfd);
  });

  it("retains outer .setup callback frames across setup_desktop_app tail jump into startup_backend_task calling spawn (Claude #3, Codex #1)", async () => {
    const dir = makeTempDir("tail-setup-to-helper-spawn-");
    for (const outerBytes of [140_000, 150_000] as const) {
      const fixture = buildCompliantFixture({
        workDir: NodePath.join(dir, `outer-${outerBytes}`),
        arch: "x64",
        omitAnchors: new Set(["setup_desktop_app"]),
        extraSpecs: [
          {
            symName: "bibcode_desktop_lib::run::closure$1",
            stackBytes: outerBytes,
            callTargetSym: "bibcode_desktop_lib::setup_desktop_app",
          },
          {
            symName: "bibcode_desktop_lib::setup_desktop_app",
            stackBytes: 2_048,
            inlines: [{ name: "bibcode_desktop_lib::startup_update_checks_task", offsetInFn: 4 }],
            tailCallTargetSym: "bibcode_desktop_lib::startup_backend_task",
          },
          {
            symName: "bibcode_desktop_lib::startup_backend_task",
            stackBytes: 4_096,
            callTargetSym:
              "tauri::async_runtime::spawn<core::pin::Pin<alloc::boxed::Box<dyn core::future::future::Future>>>",
          },
          {
            symName:
              "tauri::async_runtime::spawn<core::pin::Pin<alloc::boxed::Box<dyn core::future::future::Future>>>",
            stackBytes: 130_000,
          },
        ],
      });
      await expect(
        verifyWindowsStackBudget({
          binary: fixture.binaryPath,
          symbolsStore: fixture.symbolsStore,
          arch: "x64",
          commandsDir: REAL_COMMANDS_DIR,
        }),
      ).rejects.toMatchObject({
        code: "UI_STARTUP_STACK_EXCEEDED",
        measuredBytes: outerBytes + 4_096 + 130_000,
      });
    }
  });

  it("inspects direct block_on calls on tailOuterRunFrames independently of tail jumps to handle_desktop_run_event (Codex #2)", async () => {
    const dir = makeTempDir("tail-outer-direct-block-on-");
    const fixture = buildCompliantFixture({
      workDir: dir,
      arch: "x64",
      omitAnchors: new Set(["handle_desktop_run_event", "block_on"]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::run::closure$2",
          stackBytes: 150_000,
          callTargetSym: "tauri::async_runtime::block_on",
        },
        {
          symName: "bibcode_desktop_lib::handle_desktop_run_event",
          stackBytes: 4_096,
          tailCallTargetSym: "tauri::async_runtime::block_on",
        },
        {
          symName: "tauri::async_runtime::block_on",
          stackBytes: 130_000,
          callTargetSym: "bibcode_desktop_lib::prepare_desktop_runtime_for_exit::async_fn$0",
        },
      ],
    });
    const pe = NodeFS.readFileSync(fixture.binaryPath);
    const parsed = parsePeImage(pe);
    const sym = await indexSymFunctionsStream(fixture.symPath);
    const outerFn = sym.funcs.find((f) => f.name === "bibcode_desktop_lib::run::closure$2")!;
    const runEvtFn = sym.funcs.find(
      (f) => f.name === "bibcode_desktop_lib::handle_desktop_run_event",
    )!;
    const blockOnFn = sym.funcs.find((f) => f.name === "tauri::async_runtime::block_on")!;
    const outerOff = parsed.rvaToFileOffset(outerFn.rva)!;
    // sub rsp, 150000 (7 B) + call block_on (5 B) + add rsp, 150000 (7 B) + jmp handle_desktop_run_event (5 B)
    pe.writeUInt8(0x48, outerOff);
    pe.writeUInt8(0x81, outerOff + 1);
    pe.writeUInt8(0xec, outerOff + 2);
    pe.writeUInt32LE(150_000, outerOff + 3);
    pe.writeUInt8(0xe8, outerOff + 7);
    pe.writeInt32LE((blockOnFn.rva - (outerFn.rva + 12)) | 0, outerOff + 8);
    pe.writeUInt8(0x48, outerOff + 12);
    pe.writeUInt8(0x81, outerOff + 13);
    pe.writeUInt8(0xc4, outerOff + 14);
    pe.writeUInt32LE(150_000, outerOff + 15);
    pe.writeUInt8(0xe9, outerOff + 19);
    pe.writeInt32LE((runEvtFn.rva - (outerFn.rva + 24)) | 0, outerOff + 20);
    NodeFS.writeFileSync(fixture.binaryPath, pe);

    await expect(
      verifyWindowsStackBudget({
        binary: fixture.binaryPath,
        symbolsStore: fixture.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "UI_EXIT_STACK_EXCEEDED", measuredBytes: 282_048 });
  });

  it("rejects uncalled physical startup helpers without verified inline or call reachability (Codex #6)", async () => {
    const dir = makeTempDir("startup-helper-uncalled-");

    // Codex #6 repro: omitStartupBackendInline + uncalled physical startup_backend_task -> MISSING_STARTUP_SPAWN
    const uncalledHelper = buildCompliantFixture({
      workDir: dir,
      arch: "x64",
      omitStartupBackendInline: true,
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::startup_backend_task",
          stackBytes: 16_384,
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: uncalledHelper.binaryPath,
        symbolsStore: uncalledHelper.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({
      code: "MISSING_STARTUP_SPAWN",
      symbolName: "startup_backend_task",
    });
  });

  it("takes max across sequential startup helper and spawn calls instead of summing them (Codex #9)", async () => {
    const dir = makeTempDir("startup-helper-sequential-");

    // Codex #9 repro: 100K setup_desktop_app calls 85K startup_backend_task (returns), then calls 90K spawn -> PASS at 190,000
    const seqHelperAndSpawn = buildCompliantFixture({
      workDir: dir,
      arch: "x64",
      omitAnchors: new Set(["setup_desktop_app"]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::setup_desktop_app",
          stackBytes: 100_000,
          inlines: [
            { name: "bibcode_desktop_lib::startup_backend_task", offsetInFn: 4 },
            { name: "bibcode_desktop_lib::startup_update_checks_task", offsetInFn: 8 },
          ],
          callTargetSym: "bibcode_desktop_lib::startup_backend_task",
        },
        {
          symName: "bibcode_desktop_lib::startup_backend_task",
          stackBytes: 85_000,
        },
        {
          symName: "tauri::async_runtime::spawn",
          stackBytes: 90_000,
        },
      ],
    });
    const seqPe = NodeFS.readFileSync(seqHelperAndSpawn.binaryPath);
    const parsedSeq = parsePeImage(seqPe);
    const seqSym = await indexSymFunctionsStream(seqHelperAndSpawn.symPath);
    const seqSetup = seqSym.funcs.find((f) => f.name === "bibcode_desktop_lib::setup_desktop_app")!;
    const seqHelper = seqSym.funcs.find(
      (f) => f.name === "bibcode_desktop_lib::startup_backend_task",
    )!;
    const seqSpawn = seqSym.funcs.find((f) => f.name === "tauri::async_runtime::spawn")!;
    const seqOff = parsedSeq.rvaToFileOffset(seqSetup.rva)!;
    seqPe.writeUInt8(0x48, seqOff);
    seqPe.writeUInt8(0x81, seqOff + 1);
    seqPe.writeUInt8(0xec, seqOff + 2);
    seqPe.writeUInt32LE(100_000, seqOff + 3);
    seqPe.writeUInt8(0xe8, seqOff + 7);
    seqPe.writeInt32LE((seqHelper.rva - (seqSetup.rva + 12)) | 0, seqOff + 8);
    seqPe.writeUInt8(0xe8, seqOff + 12);
    seqPe.writeInt32LE((seqSpawn.rva - (seqSetup.rva + 17)) | 0, seqOff + 13);
    seqPe.writeUInt8(0x48, seqOff + 17);
    seqPe.writeUInt8(0x81, seqOff + 18);
    seqPe.writeUInt8(0xc4, seqOff + 19);
    seqPe.writeUInt32LE(100_000, seqOff + 20);
    seqPe.writeUInt8(0xc3, seqOff + 24);
    NodeFS.writeFileSync(seqHelperAndSpawn.binaryPath, seqPe);

    const report = await verifyWindowsStackBudget({
      binary: seqHelperAndSpawn.binaryPath,
      symbolsStore: seqHelperAndSpawn.symbolsStore,
      arch: "x64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(report.uiStartup.totalBytes).toBe(190_000);
  });

  it("requires exact equality for free-function roles so spawn::helper never satisfies tauri::async_runtime::spawn (Codex #7)", async () => {
    const dir = makeTempDir("exact-free-fn-role-");
    const fixture = buildCompliantFixture({
      workDir: dir,
      arch: "x64",
      omitAsyncSpawn: true,
      extraSpecs: [
        {
          symName: "tauri::async_runtime::spawn::helper",
          stackBytes: 16_384,
        },
      ],
    });

    await expect(
      verifyWindowsStackBudget({
        binary: fixture.binaryPath,
        symbolsStore: fixture.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "MISSING_ASYNC_COMMAND_SPAWN" });
  });

  it("accepts inline block_on<prepare_desktop_runtime_for_exit> inside a called physical exit helper without standalone block_on FUNC (Codex #10)", async () => {
    const dir = makeTempDir("inline-block-on-exit-helper-");
    const fixture = buildCompliantFixture({
      workDir: dir,
      arch: "x64",
      omitAnchors: new Set(["handle_desktop_run_event", "block_on"]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::handle_desktop_run_event",
          stackBytes: 8_192,
          callTargetSym: "bibcode_desktop_lib::exit_helper",
        },
        {
          symName: "bibcode_desktop_lib::exit_helper",
          stackBytes: 16_384,
          inlines: [
            {
              name: "tauri::async_runtime::block_on<bibcode_desktop_lib::prepare_desktop_runtime_for_exit::async_fn$0>",
              offsetInFn: 4,
            },
          ],
          callTargetSym: "bibcode_desktop_lib::prepare_desktop_runtime_for_exit::async_fn$0",
        },
      ],
    });

    const report = await verifyWindowsStackBudget({
      binary: fixture.binaryPath,
      symbolsStore: fixture.symbolsStore,
      arch: "x64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(report.uiExit.totalBytes).toBe(26_624);
  });

  it("preserves and restores x30 in ARM64 useChkstk probe-only fixtures without callTargetSym (Codex #13)", async () => {
    const dir = makeTempDir("arm64-chkstk-x30-");
    const fixture = buildCompliantFixture({
      workDir: dir,
      arch: "arm64",
      stackOverrides: new Map([["worker:desktop_bridge_apply_server_exposure", 65_536]]),
      chkstkFns: new Set(["desktop_bridge_apply_server_exposure"]),
    });
    const pe = parsePeImage(NodeFS.readFileSync(fixture.binaryPath));
    const sym = await indexSymFunctionsStream(fixture.symPath);
    const workerFn = sym.funcs.find(
      (f) =>
        f.name === "bibcode_desktop_lib::bridge::desktop_bridge_apply_server_exposure::async_fn$0",
    )!;
    const bytes = pe.sliceRva(workerFn.rva, workerFn.size)!;
    const words: number[] = [];
    for (let off = 0; off <= bytes.length - 4; off += 4) {
      words.push(bytes.readUInt32LE(off));
    }
    const blIdx = words.findIndex((w) => (w & 0xfc000000) >>> 0 === 0x94000000);
    const retIdx = words.findIndex(
      (w, idx) => idx > blIdx && (w & 0xfffffc1f) >>> 0 === 0xd65f0000,
    );
    expect(blIdx).toBeGreaterThan(0);
    expect(retIdx).toBeGreaterThan(blIdx);
    expect(words.slice(0, blIdx)).toContain(0xa9bf7bfd);
    expect(words.slice(blIdx + 1, retIdx)).toContain(0xa8c17bfd);
  });

  it("discovers physical startup helpers via covered PUBLIC aliases (Codex #1)", async () => {
    const dir = makeTempDir("public-startup-helper-");
    const fixture = buildCompliantFixture({
      workDir: dir,
      arch: "x64",
      omitAnchors: new Set(["setup_desktop_app"]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::setup_desktop_app",
          stackBytes: 100_000,
          inlines: [
            { name: "bibcode_desktop_lib::startup_backend_task", offsetInFn: 4 },
            { name: "bibcode_desktop_lib::startup_update_checks_task", offsetInFn: 8 },
          ],
          callTargetSym: "bibcode_desktop_lib::startup_backend_task",
        },
        {
          symName: "bibcode_desktop_lib::folded_helper_m",
          stackBytes: 170_000,
          isMergedFunc: true,
        },
        {
          symName: "bibcode_desktop_lib::startup_backend_task",
          stackBytes: 0,
          publicAliasForSym: "bibcode_desktop_lib::folded_helper_m",
        },
      ],
    });

    await expect(
      verifyWindowsStackBudget({
        binary: fixture.binaryPath,
        symbolsStore: fixture.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({
      code: "UI_STARTUP_STACK_EXCEEDED",
      measuredBytes: 270_000,
    });
  });

  it("propagates startupCallerEntries transitively across chained physical startup helpers (Claude #3)", async () => {
    const dir = makeTempDir("transitive-startup-helpers-");
    const fixture = buildCompliantFixture({
      workDir: dir,
      arch: "x64",
      omitAnchors: new Set(["setup_desktop_app"]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::setup_desktop_app",
          stackBytes: 60_000,
          inlines: [{ name: "bibcode_desktop_lib::startup_update_checks_task", offsetInFn: 4 }],
          callTargetSym: "bibcode_desktop_lib::startup_backend_task",
        },
        {
          symName: "bibcode_desktop_lib::startup_backend_task",
          stackBytes: 4_096,
          callTargetSym: "bibcode_desktop_lib::startup_backend_task::closure$0",
        },
        {
          symName: "bibcode_desktop_lib::startup_backend_task::closure$0",
          stackBytes: 100_000,
          callTargetSym: "tauri::async_runtime::spawn",
        },
        {
          symName: "tauri::async_runtime::spawn",
          stackBytes: 100_000,
        },
      ],
    });

    await expect(
      verifyWindowsStackBudget({
        binary: fixture.binaryPath,
        symbolsStore: fixture.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({
      code: "UI_STARTUP_STACK_EXCEEDED",
      measuredBytes: 264_096,
    });
  });

  it("preserves helper stack on uncalled anchor-named spawn specializations reached via indirect call (Codex #2)", async () => {
    const dir = makeTempDir("indirect-call-from-helper-");
    const fixture = buildCompliantFixture({
      workDir: dir,
      arch: "x64",
      omitAnchors: new Set(["setup_desktop_app"]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::setup_desktop_app",
          stackBytes: 100_000,
          inlines: [
            { name: "bibcode_desktop_lib::startup_backend_task", offsetInFn: 4 },
            { name: "bibcode_desktop_lib::startup_update_checks_task", offsetInFn: 8 },
          ],
          callTargetSym: "bibcode_desktop_lib::startup_backend_task",
        },
        {
          symName: "bibcode_desktop_lib::startup_backend_task",
          stackBytes: 85_000,
        },
        {
          symName: "tauri::async_runtime::spawn<bibcode_desktop_lib::startup_backend_task>",
          stackBytes: 90_000,
        },
      ],
    });

    const pe = NodeFS.readFileSync(fixture.binaryPath);
    const parsed = parsePeImage(pe);
    const sym = await indexSymFunctionsStream(fixture.symPath);
    const helperFn = sym.funcs.find((f) => f.name === "bibcode_desktop_lib::startup_backend_task")!;
    const spawnFn = sym.funcs.find(
      (f) => f.name === "tauri::async_runtime::spawn<bibcode_desktop_lib::startup_backend_task>",
    )!;
    const helperOff = parsed.rvaToFileOffset(helperFn.rva)!;
    // sub rsp, 85000 (7 B) + lea rax, [rip+disp32] (7 B) + call rax (2 B) + add rsp, 85000 (7 B) + ret (1 B)
    pe.writeUInt8(0x48, helperOff);
    pe.writeUInt8(0x81, helperOff + 1);
    pe.writeUInt8(0xec, helperOff + 2);
    pe.writeUInt32LE(85_000, helperOff + 3);
    pe.writeUInt8(0x48, helperOff + 7);
    pe.writeUInt8(0x8d, helperOff + 8);
    pe.writeUInt8(0x05, helperOff + 9);
    pe.writeInt32LE((spawnFn.rva - (helperFn.rva + 14)) | 0, helperOff + 10);
    pe.writeUInt8(0xff, helperOff + 14);
    pe.writeUInt8(0xd0, helperOff + 15);
    pe.writeUInt8(0x48, helperOff + 16);
    pe.writeUInt8(0x81, helperOff + 17);
    pe.writeUInt8(0xc4, helperOff + 18);
    pe.writeUInt32LE(85_000, helperOff + 19);
    pe.writeUInt8(0xc3, helperOff + 23);
    NodeFS.writeFileSync(fixture.binaryPath, pe);

    await expect(
      verifyWindowsStackBudget({
        binary: fixture.binaryPath,
        symbolsStore: fixture.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({
      code: "UI_STARTUP_STACK_EXCEEDED",
      measuredBytes: 275_000,
    });
  });

  it("credits inline startup evidence inside proven called startup box_desktop_command callees (Codex #9)", async () => {
    const dir = makeTempDir("inline-startup-in-box-");
    const fixture = buildCompliantFixture({
      workDir: dir,
      arch: "x64",
      omitAnchors: new Set(["setup_desktop_app"]),
      omitStartupBackendInline: true,
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::setup_desktop_app",
          stackBytes: 8_192,
          inlines: [{ name: "bibcode_desktop_lib::startup_update_checks_task", offsetInFn: 4 }],
          callTargetSym: "bibcode_desktop_lib::box_desktop_command",
        },
        {
          symName: "bibcode_desktop_lib::box_desktop_command",
          stackBytes: 4_096,
          inlines: [{ name: "bibcode_desktop_lib::startup_backend_task", offsetInFn: 4 }],
          callTargetSym: "tauri::async_runtime::spawn",
        },
        {
          symName: "tauri::async_runtime::spawn",
          stackBytes: 4_096,
        },
      ],
    });

    const report = await verifyWindowsStackBudget({
      binary: fixture.binaryPath,
      symbolsStore: fixture.symbolsStore,
      arch: "x64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(report.uiStartup.totalBytes).toBe(16_384);
  });

  it("handles exit inline block_on helpers safely: requires prepare ref, handles helper tail-jump, and skips uncalled AVX-512 functions (Codex #7, Codex #8, Codex #10)", async () => {
    const dir = makeTempDir("exit-inline-block-on-r6-");

    // Codex #7: helper calls prepare_desktop_runtime_for_exit and contains unrelated inline block_on<Ready<()>> -> MISSING_EXIT_BLOCK_ON
    const codex7Fixture = buildCompliantFixture({
      workDir: NodePath.join(dir, "codex-7"),
      arch: "x64",
      omitAnchors: new Set(["handle_desktop_run_event", "block_on"]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::handle_desktop_run_event",
          stackBytes: 8_192,
          callTargetSym: "bibcode_desktop_lib::exit_helper",
        },
        {
          symName: "bibcode_desktop_lib::exit_helper",
          stackBytes: 16_384,
          inlines: [
            {
              name: "tauri::async_runtime::block_on<core::future::ready::Ready<()>>",
              offsetInFn: 4,
            },
          ],
          callTargetSym: "bibcode_desktop_lib::prepare_desktop_runtime_for_exit::async_fn$0",
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: codex7Fixture.binaryPath,
        symbolsStore: codex7Fixture.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "MISSING_EXIT_BLOCK_ON" });

    // Codex #8: 8,192 run_event calls 145K helper containing inline block_on<prepare_desktop_runtime_for_exit> that tail-jumps to 140K prepare -> PASS at 153,192
    const codex8Fixture = buildCompliantFixture({
      workDir: NodePath.join(dir, "codex-8"),
      arch: "x64",
      omitAnchors: new Set([
        "handle_desktop_run_event",
        "block_on",
        "prepare_desktop_runtime_for_exit",
      ]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::handle_desktop_run_event",
          stackBytes: 8_192,
          callTargetSym: "bibcode_desktop_lib::exit_helper",
        },
        {
          symName: "bibcode_desktop_lib::exit_helper",
          stackBytes: 145_000,
          inlines: [
            {
              name: "tauri::async_runtime::block_on<bibcode_desktop_lib::prepare_desktop_runtime_for_exit::async_fn$0>",
              offsetInFn: 4,
            },
          ],
          tailCallTargetSym: "bibcode_desktop_lib::prepare_desktop_runtime_for_exit::async_fn$0",
        },
        {
          symName: "bibcode_desktop_lib::prepare_desktop_runtime_for_exit::async_fn$0",
          stackBytes: 140_000,
        },
      ],
    });
    const codex8Report = await verifyWindowsStackBudget({
      binary: codex8Fixture.binaryPath,
      symbolsStore: codex8Fixture.symbolsStore,
      arch: "x64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(codex8Report.uiExit.totalBytes).toBe(153_192);

    // Codex #10: uncalled function containing inline block_on<Other> and AVX-512 (62 f1 7d 48 ef c0) -> PASS without UNSUPPORTED_X64_OPCODE
    const codex10Fixture = buildCompliantFixture({
      workDir: NodePath.join(dir, "codex-10"),
      arch: "x64",
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::uncalled_avx512_fn",
          stackBytes: 64,
          inlines: [
            {
              name: "tauri::async_runtime::block_on<bibcode_desktop_lib::Other>",
              offsetInFn: 4,
            },
          ],
        },
      ],
    });
    const pe10 = NodeFS.readFileSync(codex10Fixture.binaryPath);
    const parsed10 = parsePeImage(pe10);
    const sym10 = await indexSymFunctionsStream(codex10Fixture.symPath);
    const avxFn = sym10.funcs.find((f) => f.name === "bibcode_desktop_lib::uncalled_avx512_fn")!;
    const avxOff = parsed10.rvaToFileOffset(avxFn.rva)!;
    // Keep 4-byte sub rsp, 64 prolog intact, place AVX-512 vpxord zmm0, zmm0, zmm0 (62 f1 7d 48 ef c0) + add rsp, 64 + ret in body
    Buffer.from([0x62, 0xf1, 0x7d, 0x48, 0xef, 0xc0, 0x48, 0x83, 0xc4, 0x40, 0xc3]).copy(
      pe10,
      avxOff + 4,
    );
    NodeFS.writeFileSync(codex10Fixture.binaryPath, pe10);

    const codex10Report = await verifyWindowsStackBudget({
      binary: codex10Fixture.binaryPath,
      symbolsStore: codex10Fixture.symbolsStore,
      arch: "x64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(codex10Report.uiExit.totalBytes).toBe(8_192);
  });

  it("accounts bare inline tauri::async_runtime::block_on inside a called exit helper calling prepare_desktop_runtime_for_exit (Codex #5)", async () => {
    const dir = makeTempDir("bare-inline-block-on-exit-");
    const fixture = buildCompliantFixture({
      workDir: dir,
      arch: "x64",
      omitAnchors: new Set(["handle_desktop_run_event", "prepare_desktop_runtime_for_exit"]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::handle_desktop_run_event",
          stackBytes: 8_192,
          callTargetSym: "bibcode_desktop_lib::exit_helper",
        },
        {
          symName: "bibcode_desktop_lib::exit_helper",
          stackBytes: 145_000,
          inlines: [{ name: "tauri::async_runtime::block_on", offsetInFn: 4 }],
          callTargetSym: "bibcode_desktop_lib::prepare_desktop_runtime_for_exit::async_fn$0",
        },
        {
          symName: "bibcode_desktop_lib::prepare_desktop_runtime_for_exit::async_fn$0",
          stackBytes: 140_000,
        },
      ],
    });

    await expect(
      verifyWindowsStackBudget({
        binary: fixture.binaryPath,
        symbolsStore: fixture.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({
      code: "UI_EXIT_STACK_EXCEEDED",
      measuredBytes: 293_192,
    });

    // Called helper with bare inline block_on that does NOT call prepare_desktop_runtime_for_exit is rejected when no compliant block_on exists.
    const unanchoredFixture = buildCompliantFixture({
      workDir: makeTempDir("bare-inline-block-on-no-prepare-"),
      arch: "x64",
      omitAnchors: new Set(["handle_desktop_run_event", "block_on"]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::handle_desktop_run_event",
          stackBytes: 8_192,
          callTargetSym: "bibcode_desktop_lib::exit_helper",
        },
        {
          symName: "bibcode_desktop_lib::exit_helper",
          stackBytes: 16_384,
          inlines: [{ name: "tauri::async_runtime::block_on", offsetInFn: 4 }],
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: unanchoredFixture.binaryPath,
        symbolsStore: unanchoredFixture.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "MISSING_EXIT_BLOCK_ON" });
  });

  it("rejects direct recursive re-entry of an active startup helper in startupCallerEntries (Codex #6)", async () => {
    const dir = makeTempDir("recursive-startup-helper-");
    const fixture = buildCompliantFixture({
      workDir: dir,
      arch: "x64",
      omitAnchors: new Set(["setup_desktop_app"]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::setup_desktop_app",
          stackBytes: 80_000,
          inlines: [
            { name: "bibcode_desktop_lib::startup_backend_task", offsetInFn: 4 },
            { name: "bibcode_desktop_lib::startup_update_checks_task", offsetInFn: 8 },
          ],
          callTargetSym: "bibcode_desktop_lib::startup_backend_task",
        },
        {
          symName: "bibcode_desktop_lib::startup_backend_task",
          stackBytes: 100_000,
          callTargetSym: "bibcode_desktop_lib::startup_backend_task",
        },
      ],
    });

    await expect(
      verifyWindowsStackBudget({
        binary: fixture.binaryPath,
        symbolsStore: fixture.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({
      code: "RECURSIVE_STARTUP_HELPER",
      category: "ui-startup",
    });

    // Tail self-recursion pops its own frame and must still pass cleanly.
    const tailSelfFixture = buildCompliantFixture({
      workDir: makeTempDir("tail-recursive-startup-helper-"),
      arch: "x64",
      omitAnchors: new Set(["setup_desktop_app"]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::setup_desktop_app",
          stackBytes: 80_000,
          inlines: [
            { name: "bibcode_desktop_lib::startup_backend_task", offsetInFn: 4 },
            { name: "bibcode_desktop_lib::startup_update_checks_task", offsetInFn: 8 },
          ],
          callTargetSym: "bibcode_desktop_lib::startup_backend_task",
        },
        {
          symName: "bibcode_desktop_lib::startup_backend_task",
          stackBytes: 100_000,
          tailCallTargetSym: "bibcode_desktop_lib::startup_backend_task",
        },
      ],
    });
    const tailReport = await verifyWindowsStackBudget({
      binary: tailSelfFixture.binaryPath,
      symbolsStore: tailSelfFixture.symbolsStore,
      arch: "x64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(tailReport.uiStartup.totalBytes).toBe(180_000);
  });

  it("defers measureAt on allBlockOnRecords so uncalled functions with AVX-512 inside SizeOfProlog are never decoded (Codex #9)", async () => {
    const dir = makeTempDir("defer-block-on-measure-");
    const fixture = buildCompliantFixture({
      workDir: dir,
      arch: "x64",
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::uncalled_avx512_prolog_fn",
          stackBytes: 64,
          inlines: [
            {
              name: "tauri::async_runtime::block_on<bibcode_desktop_lib::Other>",
              offsetInFn: 4,
            },
          ],
        },
      ],
    });
    const pe = NodeFS.readFileSync(fixture.binaryPath);
    const parsed = parsePeImage(pe);
    const sym = await indexSymFunctionsStream(fixture.symPath);
    const avxFn = sym.funcs.find(
      (f) => f.name === "bibcode_desktop_lib::uncalled_avx512_prolog_fn",
    )!;
    const pdataEntry = parsed.pdataEntries.find((e) => e.beginAddress === avxFn.rva)!;
    const unwindOff = parsed.rvaToFileOffset(pdataEntry.unwindInfo)!;
    pe.writeUInt8(10, unwindOff + 1); // SizeOfProlog = 10 covering AVX-512 instruction
    const avxOff = parsed.rvaToFileOffset(avxFn.rva)!;
    Buffer.from([
      0x48,
      0x83,
      0xec,
      0x40, // sub rsp, 64
      0x62,
      0xf1,
      0x7d,
      0x48,
      0xef,
      0xc0, // vpxord zmm0, zmm0, zmm0 (inside SizeOfProlog)
      0x48,
      0x83,
      0xc4,
      0x40, // add rsp, 64
      0xc3, // ret
    ]).copy(pe, avxOff);
    NodeFS.writeFileSync(fixture.binaryPath, pe);

    const report = await verifyWindowsStackBudget({
      binary: fixture.binaryPath,
      symbolsStore: fixture.symbolsStore,
      arch: "x64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(report.uiExit.totalBytes).toBe(8_192);
  });

  it("rejects mutual tail recursion across startup helpers while allowing ordinary self-tail-recursion (R8 Codex #1)", async () => {
    const dir = makeTempDir("mutual-tail-recursive-startup-");
    const mutualFixture = buildCompliantFixture({
      workDir: NodePath.join(dir, "mutual"),
      arch: "x64",
      omitAnchors: new Set(["setup_desktop_app"]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::setup_desktop_app",
          stackBytes: 80_000,
          inlines: [
            { name: "bibcode_desktop_lib::startup_backend_task", offsetInFn: 4 },
            { name: "bibcode_desktop_lib::startup_update_checks_task", offsetInFn: 8 },
          ],
          callTargetSym: "bibcode_desktop_lib::startup_backend_task",
        },
        {
          symName: "bibcode_desktop_lib::startup_backend_task",
          stackBytes: 100_000,
          callTargetSym: "bibcode_desktop_lib::startup_update_checks_task",
        },
        {
          symName: "bibcode_desktop_lib::startup_update_checks_task",
          stackBytes: 40_000,
          tailCallTargetSym: "bibcode_desktop_lib::startup_backend_task",
        },
      ],
    });

    await expect(
      verifyWindowsStackBudget({
        binary: mutualFixture.binaryPath,
        symbolsStore: mutualFixture.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({
      code: "RECURSIVE_STARTUP_HELPER",
      category: "ui-startup",
    });

    const selfTailFixture = buildCompliantFixture({
      workDir: NodePath.join(dir, "self-tail"),
      arch: "x64",
      omitAnchors: new Set(["setup_desktop_app"]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::setup_desktop_app",
          stackBytes: 80_000,
          inlines: [
            { name: "bibcode_desktop_lib::startup_backend_task", offsetInFn: 4 },
            { name: "bibcode_desktop_lib::startup_update_checks_task", offsetInFn: 8 },
          ],
          callTargetSym: "bibcode_desktop_lib::startup_backend_task",
        },
        {
          symName: "bibcode_desktop_lib::startup_backend_task",
          stackBytes: 100_000,
          tailCallTargetSym: "bibcode_desktop_lib::startup_backend_task",
        },
      ],
    });
    const selfTailReport = await verifyWindowsStackBudget({
      binary: selfTailFixture.binaryPath,
      symbolsStore: selfTailFixture.symbolsStore,
      arch: "x64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(selfTailReport.uiStartup.totalBytes).toBe(180_000);
  });

  it("matches physical .pdata exit helper targets when a preceding Breakpad FUNC spans two PE unwind ranges and rejects false parentFuncRva coverage (R8 Codex #4)", async () => {
    const dir = makeTempDir("pdata-spanning-func-exit-");
    const fixture = buildCompliantFixture({
      workDir: NodePath.join(dir, "spanning-called"),
      arch: "x64",
      omitAnchors: new Set(["handle_desktop_run_event", "prepare_desktop_runtime_for_exit"]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::handle_desktop_run_event",
          stackBytes: 8_192,
          callTargetSym: "bibcode_desktop_lib::exit_helper",
        },
        {
          symName: "bibcode_desktop_lib::preceding_exit_adjacent_fn",
          stackBytes: 64,
        },
        {
          symName: "bibcode_desktop_lib::exit_helper",
          stackBytes: 145_000,
          inlines: [
            {
              name: "tauri::async_runtime::block_on<bibcode_desktop_lib::prepare_desktop_runtime_for_exit::async_fn$0>",
              offsetInFn: 4,
            },
          ],
          callTargetSym: "bibcode_desktop_lib::prepare_desktop_runtime_for_exit::async_fn$0",
        },
        {
          symName: "bibcode_desktop_lib::prepare_desktop_runtime_for_exit::async_fn$0",
          stackBytes: 140_000,
        },
      ],
    });

    const sym = await indexSymFunctionsStream(fixture.symPath);
    const precedingFn = sym.funcs.find(
      (f) => f.name === "bibcode_desktop_lib::preceding_exit_adjacent_fn",
    )!;
    const helperFn = sym.funcs.find((f) => f.name === "bibcode_desktop_lib::exit_helper")!;
    expect(precedingFn.rva + precedingFn.size).toBe(helperFn.rva);

    const rawSym = NodeFS.readFileSync(fixture.symPath, "utf8");
    const rewrittenSym = rawSym
      .split("\n")
      .filter(
        (line) =>
          line !==
          `FUNC ${helperFn.rva.toString(16)} ${helperFn.size.toString(16)} 0 bibcode_desktop_lib::exit_helper`,
      )
      .map((line) =>
        line ===
        `FUNC ${precedingFn.rva.toString(16)} ${precedingFn.size.toString(16)} 0 bibcode_desktop_lib::preceding_exit_adjacent_fn`
          ? `FUNC ${precedingFn.rva.toString(16)} ${(precedingFn.size + helperFn.size).toString(16)} 0 bibcode_desktop_lib::preceding_exit_adjacent_fn`
          : line,
      )
      .join("\n");
    NodeFS.writeFileSync(fixture.symPath, rewrittenSym, "utf8");

    await expect(
      verifyWindowsStackBudget({
        binary: fixture.binaryPath,
        symbolsStore: fixture.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({
      code: "UI_EXIT_STACK_EXCEEDED",
      measuredBytes: 293_192,
    });

    // When .pdata assigns rec.rva to a distinct uncalled physical entry, rec.parentFuncRva alone must not pull it into callerCoversRec.
    const uncalledAdjacentFixture = buildCompliantFixture({
      workDir: NodePath.join(dir, "spanning-uncalled"),
      arch: "x64",
      omitAnchors: new Set(["handle_desktop_run_event"]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::handle_desktop_run_event",
          stackBytes: 8_192,
        },
        {
          symName: "bibcode_desktop_lib::uncalled_exit_adjacent_helper",
          stackBytes: 260_000,
          inlines: [
            {
              name: "tauri::async_runtime::block_on<bibcode_desktop_lib::prepare_desktop_runtime_for_exit::async_fn$0>",
              offsetInFn: 4,
            },
          ],
        },
      ],
    });
    const symUncalled = await indexSymFunctionsStream(uncalledAdjacentFixture.symPath);
    const runEventFn = symUncalled.funcs.find(
      (f) => f.name === "bibcode_desktop_lib::handle_desktop_run_event",
    )!;
    const uncalledHelperFn = symUncalled.funcs.find(
      (f) => f.name === "bibcode_desktop_lib::uncalled_exit_adjacent_helper",
    )!;
    expect(runEventFn.rva + runEventFn.size).toBe(uncalledHelperFn.rva);

    const rewrittenUncalledSym = NodeFS.readFileSync(uncalledAdjacentFixture.symPath, "utf8")
      .split("\n")
      .filter(
        (line) =>
          line !==
          `FUNC ${uncalledHelperFn.rva.toString(16)} ${uncalledHelperFn.size.toString(16)} 0 bibcode_desktop_lib::uncalled_exit_adjacent_helper`,
      )
      .map((line) =>
        line ===
        `FUNC ${runEventFn.rva.toString(16)} ${runEventFn.size.toString(16)} 0 bibcode_desktop_lib::handle_desktop_run_event`
          ? `FUNC ${runEventFn.rva.toString(16)} ${(runEventFn.size + uncalledHelperFn.size).toString(16)} 0 bibcode_desktop_lib::handle_desktop_run_event`
          : line,
      )
      .join("\n");
    NodeFS.writeFileSync(uncalledAdjacentFixture.symPath, rewrittenUncalledSym, "utf8");

    const uncalledReport = await verifyWindowsStackBudget({
      binary: uncalledAdjacentFixture.binaryPath,
      symbolsStore: uncalledAdjacentFixture.symbolsStore,
      arch: "x64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(uncalledReport.uiExit.totalBytes).toBe(12_288);
  });

  it("accounts called exit helper with bare block_on INLINE and overlapping nested prepare_desktop_runtime_for_exit INLINE once while rejecting non-overlapping inlines (R8 Codex #5)", async () => {
    const dir = makeTempDir("nested-prepare-inline-exit-");
    const fixture = buildCompliantFixture({
      workDir: NodePath.join(dir, "overlapping"),
      arch: "x64",
      omitAnchors: new Set([
        "handle_desktop_run_event",
        "block_on",
        "prepare_desktop_runtime_for_exit",
      ]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::handle_desktop_run_event",
          stackBytes: 8_192,
          callTargetSym: "bibcode_desktop_lib::exit_helper",
        },
        {
          symName: "bibcode_desktop_lib::exit_helper",
          stackBytes: 16_384,
          inlines: [
            { name: "tauri::async_runtime::block_on", offsetInFn: 4, size: 8, inlineDepth: 0 },
            {
              name: "bibcode_desktop_lib::prepare_desktop_runtime_for_exit::async_fn$0",
              offsetInFn: 4,
              size: 8,
              inlineDepth: 1,
            },
          ],
        },
      ],
    });

    const report = await verifyWindowsStackBudget({
      binary: fixture.binaryPath,
      symbolsStore: fixture.symbolsStore,
      arch: "x64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(report.uiExit.totalBytes).toBe(24_576);

    const nonOverlappingFixture = buildCompliantFixture({
      workDir: NodePath.join(dir, "non-overlapping"),
      arch: "x64",
      omitAnchors: new Set([
        "handle_desktop_run_event",
        "block_on",
        "prepare_desktop_runtime_for_exit",
      ]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::handle_desktop_run_event",
          stackBytes: 8_192,
          callTargetSym: "bibcode_desktop_lib::exit_helper",
        },
        {
          symName: "bibcode_desktop_lib::exit_helper",
          stackBytes: 16_384,
          inlines: [
            { name: "tauri::async_runtime::block_on", offsetInFn: 4, size: 4 },
            {
              name: "bibcode_desktop_lib::prepare_desktop_runtime_for_exit::async_fn$0",
              offsetInFn: 12,
              size: 4,
            },
          ],
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: nonOverlappingFixture.binaryPath,
        symbolsStore: nonOverlappingFixture.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "MISSING_EXIT_BLOCK_ON" });
  });

  it("rejects startup helper tail or direct call back into an active setup frame with RECURSIVE_STARTUP_HELPER (R9 Codex #1)", async () => {
    const dir = makeTempDir("recursive-setup-callback-");
    for (const edgeKind of ["tail", "direct"] as const) {
      const fixture = buildCompliantFixture({
        workDir: NodePath.join(dir, edgeKind),
        arch: "x64",
        omitAnchors: new Set(["setup_desktop_app"]),
        extraSpecs: [
          {
            symName: "bibcode_desktop_lib::setup_desktop_app",
            stackBytes: 80_000,
            inlines: [
              { name: "bibcode_desktop_lib::startup_backend_task", offsetInFn: 4 },
              { name: "bibcode_desktop_lib::startup_update_checks_task", offsetInFn: 8 },
            ],
            callTargetSym: "bibcode_desktop_lib::startup_backend_task",
          },
          {
            symName: "bibcode_desktop_lib::startup_backend_task",
            stackBytes: 100_000,
            ...(edgeKind === "tail"
              ? { tailCallTargetSym: "bibcode_desktop_lib::setup_desktop_app" }
              : { callTargetSym: "bibcode_desktop_lib::setup_desktop_app" }),
          },
        ],
      });

      await expect(
        verifyWindowsStackBudget({
          binary: fixture.binaryPath,
          symbolsStore: fixture.symbolsStore,
          arch: "x64",
          commandsDir: REAL_COMMANDS_DIR,
        }),
      ).rejects.toMatchObject({
        code: "RECURSIVE_STARTUP_HELPER",
        category: "ui-startup",
      });
    }
  });

  it("fails closed on corrupt ARM64 .pdata candidate unwind metadata when targeted by an exit caller (R9 Codex #3)", async () => {
    const dir = makeTempDir("arm64-corrupt-pdata-exit-");
    const fixture = buildCompliantFixture({
      workDir: dir,
      arch: "arm64",
      omitAnchors: new Set(["handle_desktop_run_event", "prepare_desktop_runtime_for_exit"]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::handle_desktop_run_event",
          stackBytes: 8_192,
          callTargetSym: "bibcode_desktop_lib::exit_helper",
        },
        {
          symName: "bibcode_desktop_lib::preceding_exit_adjacent_fn",
          stackBytes: 64,
        },
        {
          symName: "bibcode_desktop_lib::exit_helper",
          stackBytes: 145_000,
          inlines: [
            {
              name: "tauri::async_runtime::block_on<bibcode_desktop_lib::prepare_desktop_runtime_for_exit::async_fn$0>",
              offsetInFn: 4,
            },
          ],
          callTargetSym: "bibcode_desktop_lib::prepare_desktop_runtime_for_exit::async_fn$0",
        },
        {
          symName: "bibcode_desktop_lib::prepare_desktop_runtime_for_exit::async_fn$0",
          stackBytes: 140_000,
        },
      ],
    });

    const sym = await indexSymFunctionsStream(fixture.symPath);
    const precedingFn = sym.funcs.find(
      (f) => f.name === "bibcode_desktop_lib::preceding_exit_adjacent_fn",
    )!;
    const helperFn = sym.funcs.find((f) => f.name === "bibcode_desktop_lib::exit_helper")!;
    expect(precedingFn.rva + precedingFn.size).toBe(helperFn.rva);

    const rewrittenSym = NodeFS.readFileSync(fixture.symPath, "utf8")
      .split("\n")
      .filter(
        (line) =>
          line !==
          `FUNC ${helperFn.rva.toString(16)} ${helperFn.size.toString(16)} 0 bibcode_desktop_lib::exit_helper`,
      )
      .map((line) =>
        line ===
        `FUNC ${precedingFn.rva.toString(16)} ${precedingFn.size.toString(16)} 0 bibcode_desktop_lib::preceding_exit_adjacent_fn`
          ? `FUNC ${precedingFn.rva.toString(16)} ${(precedingFn.size + helperFn.size).toString(16)} 0 bibcode_desktop_lib::preceding_exit_adjacent_fn`
          : line,
      )
      .join("\n");
    NodeFS.writeFileSync(fixture.symPath, rewrittenSym, "utf8");

    const pe = NodeFS.readFileSync(fixture.binaryPath);
    const parsed = parsePeImage(pe);
    const pdataSection = parsed.sections.find((s) => s.name === ".pdata")!;
    let patched = false;
    for (let off = 0; off + 8 <= pdataSection.sizeOfRawData; off += 8) {
      const fileOff = pdataSection.pointerToRawData + off;
      if (pe.readUInt32LE(fileOff) === helperFn.rva) {
        pe.writeUInt32LE(3, fileOff + 4);
        patched = true;
        break;
      }
    }
    expect(patched).toBe(true);
    NodeFS.writeFileSync(fixture.binaryPath, pe);

    let caught: unknown;
    try {
      await verifyWindowsStackBudget({
        binary: fixture.binaryPath,
        symbolsStore: fixture.symbolsStore,
        arch: "arm64",
        commandsDir: REAL_COMMANDS_DIR,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(WindowsStackBudgetError);
    expect((caught as WindowsStackBudgetError).code).toBe("INVALID_ARM64_PDATA_FLAG");
    expect((caught as WindowsStackBudgetError).cause).toBeInstanceOf(PeStackDecodeError);
  });

  it("scopes isWorkerParent exclusion to the physical .pdata entry for spanning Breakpad worker FUNCs (R9 Codex #4)", async () => {
    const dir = makeTempDir("worker-parent-pdata-scope-");
    const fixture = buildCompliantFixture({
      workDir: dir,
      arch: "x64",
      omitAnchors: new Set(["handle_desktop_run_event", "prepare_desktop_runtime_for_exit"]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::handle_desktop_run_event",
          stackBytes: 8_192,
          callTargetSym: "bibcode_desktop_lib::exit_helper",
        },
        {
          symName: "bibcode_desktop_lib::unrelated::async_fn$0",
          stackBytes: 64,
        },
        {
          symName: "bibcode_desktop_lib::exit_helper",
          stackBytes: 145_000,
          inlines: [
            {
              name: "tauri::async_runtime::block_on<bibcode_desktop_lib::prepare_desktop_runtime_for_exit::async_fn$0>",
              offsetInFn: 4,
            },
          ],
          callTargetSym: "bibcode_desktop_lib::prepare_desktop_runtime_for_exit::async_fn$0",
        },
        {
          symName: "bibcode_desktop_lib::prepare_desktop_runtime_for_exit::async_fn$0",
          stackBytes: 140_000,
        },
      ],
    });

    const sym = await indexSymFunctionsStream(fixture.symPath);
    const precedingFn = sym.funcs.find(
      (f) => f.name === "bibcode_desktop_lib::unrelated::async_fn$0",
    )!;
    const helperFn = sym.funcs.find((f) => f.name === "bibcode_desktop_lib::exit_helper")!;
    expect(precedingFn.rva + precedingFn.size).toBe(helperFn.rva);

    const rewrittenSym = NodeFS.readFileSync(fixture.symPath, "utf8")
      .split("\n")
      .filter(
        (line) =>
          line !==
          `FUNC ${helperFn.rva.toString(16)} ${helperFn.size.toString(16)} 0 bibcode_desktop_lib::exit_helper`,
      )
      .map((line) =>
        line ===
        `FUNC ${precedingFn.rva.toString(16)} ${precedingFn.size.toString(16)} 0 bibcode_desktop_lib::unrelated::async_fn$0`
          ? `FUNC ${precedingFn.rva.toString(16)} ${(precedingFn.size + helperFn.size).toString(16)} 0 bibcode_desktop_lib::unrelated::async_fn$0`
          : line,
      )
      .join("\n");
    NodeFS.writeFileSync(fixture.symPath, rewrittenSym, "utf8");

    await expect(
      verifyWindowsStackBudget({
        binary: fixture.binaryPath,
        symbolsStore: fixture.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({
      code: "UI_EXIT_STACK_EXCEEDED",
      measuredBytes: 293_192,
    });
  });

  it("excludes spanning Breakpad parentFuncRva and coveringRva from inline targetSet and exitCallTargetRvas when .pdata resolves elsewhere (R9 Codex #5)", async () => {
    const dir = makeTempDir("exclude-mismatched-parent-rva-");
    const fixture = buildCompliantFixture({
      workDir: dir,
      arch: "x64",
      omitAnchors: new Set(["handle_desktop_run_event", "block_on"]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::handle_desktop_run_event",
          stackBytes: 8_192,
          callTargetSym: "bibcode_desktop_lib::preceding_exit_adjacent_fn",
        },
        {
          symName: "bibcode_desktop_lib::preceding_exit_adjacent_fn",
          stackBytes: 64,
        },
        {
          symName: "bibcode_desktop_lib::exit_helper",
          stackBytes: 16_384,
          inlines: [
            {
              name: "tauri::async_runtime::block_on<bibcode_desktop_lib::prepare_desktop_runtime_for_exit::async_fn$0>",
              offsetInFn: 4,
            },
          ],
          callTargetSym: "bibcode_desktop_lib::prepare_desktop_runtime_for_exit::async_fn$0",
        },
      ],
    });

    const sym = await indexSymFunctionsStream(fixture.symPath);
    const precedingFn = sym.funcs.find(
      (f) => f.name === "bibcode_desktop_lib::preceding_exit_adjacent_fn",
    )!;
    const helperFn = sym.funcs.find((f) => f.name === "bibcode_desktop_lib::exit_helper")!;
    expect(precedingFn.rva + precedingFn.size).toBe(helperFn.rva);

    const rewrittenSym = NodeFS.readFileSync(fixture.symPath, "utf8")
      .split("\n")
      .filter(
        (line) =>
          line !==
          `FUNC ${helperFn.rva.toString(16)} ${helperFn.size.toString(16)} 0 bibcode_desktop_lib::exit_helper`,
      )
      .map((line) =>
        line ===
        `FUNC ${precedingFn.rva.toString(16)} ${precedingFn.size.toString(16)} 0 bibcode_desktop_lib::preceding_exit_adjacent_fn`
          ? `FUNC ${precedingFn.rva.toString(16)} ${(precedingFn.size + helperFn.size).toString(16)} 0 bibcode_desktop_lib::preceding_exit_adjacent_fn`
          : line,
      )
      .join("\n");
    NodeFS.writeFileSync(fixture.symPath, rewrittenSym, "utf8");

    await expect(
      verifyWindowsStackBudget({
        binary: fixture.binaryPath,
        symbolsStore: fixture.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "MISSING_EXIT_BLOCK_ON" });
  });

  it("rejects reversed or equal Breakpad inlineDepth between bare block_on and prepare_desktop_runtime_for_exit (R9 Codex #6)", async () => {
    const dir = makeTempDir("reversed-inline-depth-");
    const reversedFixture = buildCompliantFixture({
      workDir: NodePath.join(dir, "reversed"),
      arch: "x64",
      omitAnchors: new Set([
        "handle_desktop_run_event",
        "block_on",
        "prepare_desktop_runtime_for_exit",
      ]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::handle_desktop_run_event",
          stackBytes: 8_192,
          callTargetSym: "bibcode_desktop_lib::exit_helper",
        },
        {
          symName: "bibcode_desktop_lib::exit_helper",
          stackBytes: 16_384,
          inlines: [
            {
              name: "bibcode_desktop_lib::prepare_desktop_runtime_for_exit::async_fn$0",
              offsetInFn: 7,
              size: 12,
              inlineDepth: 0,
            },
            { name: "tauri::async_runtime::block_on", offsetInFn: 8, size: 4, inlineDepth: 1 },
          ],
        },
      ],
    });

    await expect(
      verifyWindowsStackBudget({
        binary: reversedFixture.binaryPath,
        symbolsStore: reversedFixture.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "MISSING_EXIT_BLOCK_ON" });

    const equalDepthFixture = buildCompliantFixture({
      workDir: NodePath.join(dir, "equal-depth"),
      arch: "x64",
      omitAnchors: new Set([
        "handle_desktop_run_event",
        "block_on",
        "prepare_desktop_runtime_for_exit",
      ]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::handle_desktop_run_event",
          stackBytes: 8_192,
          callTargetSym: "bibcode_desktop_lib::exit_helper",
        },
        {
          symName: "bibcode_desktop_lib::exit_helper",
          stackBytes: 16_384,
          inlines: [
            { name: "tauri::async_runtime::block_on", offsetInFn: 4, size: 8, inlineDepth: 0 },
            {
              name: "bibcode_desktop_lib::prepare_desktop_runtime_for_exit::async_fn$0",
              offsetInFn: 4,
              size: 8,
              inlineDepth: 0,
            },
          ],
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: equalDepthFixture.binaryPath,
        symbolsStore: equalDepthFixture.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "MISSING_EXIT_BLOCK_ON" });
  });

  it("indexes FUNC and PUBLIC __chkstk() and _chkstk() with trailing parens and fails closed on probe/unwind mismatch", async () => {
    const dir = makeTempDir("chkstk-parens-");
    const symPath = NodePath.join(dir, "chkstk-parens.sym");
    NodeFS.writeFileSync(
      symPath,
      [
        "MODULE windows x86_64 112233445566778899AABBCCDDEEFF001a bibcode_desktop.pdb",
        "FUNC 1000 4e 0 __chkstk()",
        "PUBLIC 1060 0 __chkstk()",
        "FUNC 1080 10 0 _chkstk()",
        "PUBLIC 10a0 0 _chkstk",
      ].join("\n") + "\n",
      "utf8",
    );
    const indexed = await indexSymFunctionsStream(symPath);
    expect([...indexed.chkstkRvas].sort((a, b) => a - b)).toEqual([0x1000, 0x1060, 0x1080, 0x10a0]);

    const passFixture = buildCompliantFixture({
      workDir: NodePath.join(dir, "pass"),
      arch: "x64",
      chkstkFuncSym: "__chkstk()",
      stackOverrides: new Map([["worker:desktop_bridge_apply_server_exposure", 200_000]]),
      chkstkFns: new Set(["desktop_bridge_apply_server_exposure"]),
    });
    const passReport = await verifyWindowsStackBudget({
      binary: passFixture.binaryPath,
      symbolsStore: passFixture.symbolsStore,
      arch: "x64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(passReport.workerSingle.worstBytes).toBe(200_000);

    // Unwind/probe mismatch when symbol is FUNC ... __chkstk()
    const mismatchFixture = buildCompliantFixture({
      workDir: NodePath.join(dir, "mismatch"),
      arch: "x64",
      chkstkFuncSym: "__chkstk()",
      omitWorkerCommands: new Set(["desktop_bridge_apply_server_exposure"]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::bridge::desktop_bridge_apply_server_exposure::async_fn$0",
          stackBytes: 16_384,
          useChkstk: true,
          chkstkProbeMismatchBytes: 24_576,
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: mismatchFixture.binaryPath,
        symbolsStore: mismatchFixture.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "CHKSTK_ALLOC_MISMATCH" });
  });

  it("fails closed on call __chkstk() inside SizeOfProlog without sub rsp, rax when __chkstk() is emitted as FUNC", async () => {
    const dir = makeTempDir("chkstk-parens-nosub-");
    const fixture = buildCompliantFixture({
      workDir: dir,
      arch: "x64",
      chkstkFuncSym: "__chkstk()",
      stackOverrides: new Map([["worker:desktop_bridge_apply_server_exposure", 16_384]]),
      chkstkFns: new Set(["desktop_bridge_apply_server_exposure"]),
    });
    const sym = await indexSymFunctionsStream(fixture.symPath);
    const workerFn = sym.funcs.find(
      (f) =>
        f.name === "bibcode_desktop_lib::bridge::desktop_bridge_apply_server_exposure::async_fn$0",
    )!;
    // Overwrite `sub rsp, rax` (48 29 c4) at offset 10 with `nop; nop; nop` (90 90 90) so call __chkstk() lacks sub rsp, rax.
    const pe = NodeFS.readFileSync(fixture.binaryPath);
    const parsed = parsePeImage(pe);
    const workerOff = parsed.rvaToFileOffset(workerFn.rva)!;
    pe[workerOff + 10] = 0x90;
    pe[workerOff + 11] = 0x90;
    pe[workerOff + 12] = 0x90;
    NodeFS.writeFileSync(fixture.binaryPath, pe);

    await expect(
      verifyWindowsStackBudget({
        binary: fixture.binaryPath,
        symbolsStore: fixture.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "INVALID_CHKSTK_PROLOGUE" });
  });

  it("resolves verified x64 and ARM64 frameless tail-call thunks for raw::poll/raw::shutdown and fails closed on over-budget, corrupt unwind, cycles, and SP-modifying thunks", async () => {
    const dir = makeTempDir("tail-thunks-");

    // 1. x64 compliant 2-hop chained thunk raw::poll -> hop -> Harness::poll (200_000 B) and 1-hop raw::shutdown -> Harness::shutdown (8_192 B)
    const x64PollTarget =
      "tokio::runtime::task::harness::Harness::poll<enum2$<bibcode_desktop_lib::Task>,alloc::sync::Arc<bibcode_desktop_lib::Runtime>>";
    const x64PollHop = "bibcode_desktop_lib::thunk_hop_poll";
    const x64ShutdownTarget =
      "tokio::runtime::task::harness::Harness::shutdown<enum2$<bibcode_desktop_lib::Task>,alloc::sync::Arc<bibcode_desktop_lib::Runtime>>";
    const x64Ok = buildCompliantFixture({
      workDir: NodePath.join(dir, "x64-ok"),
      arch: "x64",
      omitDefaultWorkerAnchors: true,
      extraSpecs: [
        {
          symName:
            "tokio::runtime::task::raw::poll<core::pin::Pin<alloc::boxed::Box<dyn core::future::future::Future>>, alloc::sync::Arc<bibcode_desktop_lib::Runtime>>",
          stackBytes: 0,
          framelessLeaf: true,
          exactSize: 5,
          tailCallTargetSym: x64PollHop,
        },
        {
          symName: x64PollHop,
          stackBytes: 0,
          framelessLeaf: true,
          exactSize: 5,
          tailCallTargetSym: x64PollTarget,
        },
        {
          symName: x64PollTarget,
          stackBytes: 200_000,
          useChkstk: true,
        },
        {
          symName: "tokio::runtime::task::raw::shutdown<bibcode_desktop_lib::Task>",
          stackBytes: 0,
          framelessLeaf: true,
          exactSize: 5,
          tailCallTargetSym: x64ShutdownTarget,
        },
        {
          symName: x64ShutdownTarget,
          stackBytes: 8_192,
        },
        {
          symName:
            "core::ptr::drop_glue<alloc::boxed::Box<tokio::runtime::task::core::Cell<bibcode_desktop_lib::Task>>>",
          stackBytes: 4_096,
        },
      ],
    });
    const x64Report = await verifyWindowsStackBudget({
      binary: x64Ok.binaryPath,
      symbolsStore: x64Ok.symbolsStore,
      arch: "x64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(x64Report.workerSingle.worstBytes).toBe(200_000);
    expect(x64Report.workerPair.worstBytes).toBe(216_384);

    // 2. ARM64 compliant 4-byte b rel26 thunk raw::poll -> Harness::poll (180_000 B) and raw::shutdown -> Harness::shutdown
    const armOk = buildCompliantFixture({
      workDir: NodePath.join(dir, "arm64-ok"),
      arch: "arm64",
      omitDefaultWorkerAnchors: true,
      extraSpecs: [
        {
          symName:
            "tokio::runtime::task::raw::poll<core::pin::Pin<alloc::boxed::Box<dyn core::future::future::Future>>, alloc::sync::Arc<bibcode_desktop_lib::Runtime>>",
          stackBytes: 0,
          framelessLeaf: true,
          exactSize: 4,
          tailCallTargetSym: x64PollTarget,
        },
        {
          symName: x64PollTarget,
          stackBytes: 180_000,
          useChkstk: true,
        },
        {
          symName: "tokio::runtime::task::raw::shutdown<bibcode_desktop_lib::Task>",
          stackBytes: 0,
          framelessLeaf: true,
          exactSize: 4,
          tailCallTargetSym: x64ShutdownTarget,
        },
        {
          symName: x64ShutdownTarget,
          stackBytes: 8_192,
        },
        {
          symName:
            "core::ptr::drop_glue<alloc::boxed::Box<tokio::runtime::task::core::Cell<bibcode_desktop_lib::Task>>>",
          stackBytes: 4_096,
        },
      ],
    });
    const armReport = await verifyWindowsStackBudget({
      binary: armOk.binaryPath,
      symbolsStore: armOk.symbolsStore,
      arch: "arm64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(armReport.workerSingle.worstBytes).toBe(180_000);
    expect(armReport.workerPair.worstBytes).toBe(196_384);

    // 3. Thunk target exceeds worker-pair budget -> fails closed
    const x64OverBudget = buildCompliantFixture({
      workDir: NodePath.join(dir, "x64-over"),
      arch: "x64",
      omitDefaultWorkerAnchors: true,
      stackOverrides: new Map([["worker:desktop_bridge_apply_server_exposure", 262_000]]),
      chkstkFns: new Set(["desktop_bridge_apply_server_exposure"]),
      extraSpecs: [
        {
          symName:
            "tokio::runtime::task::raw::poll<core::pin::Pin<alloc::boxed::Box<dyn core::future::future::Future>>, alloc::sync::Arc<bibcode_desktop_lib::Runtime>>",
          stackBytes: 0,
          framelessLeaf: true,
          exactSize: 5,
          tailCallTargetSym: x64PollTarget,
        },
        {
          symName: x64PollTarget,
          stackBytes: 263_000,
          useChkstk: true,
        },
        {
          symName: "tokio::runtime::task::raw::shutdown<bibcode_desktop_lib::Task>",
          stackBytes: 8_192,
        },
        {
          symName:
            "core::ptr::drop_in_place<tokio::runtime::task::core::Cell<bibcode_desktop_lib::Task>>",
          stackBytes: 4_096,
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: x64OverBudget.binaryPath,
        symbolsStore: x64OverBudget.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "WORKER_PAIR_STACK_EXCEEDED" });

    // 4. Thunk target has corrupt unwind metadata -> fails closed
    const x64CorruptTarget = buildCompliantFixture({
      workDir: NodePath.join(dir, "x64-corrupt"),
      arch: "x64",
      omitDefaultWorkerAnchors: true,
      extraSpecs: [
        {
          symName:
            "tokio::runtime::task::raw::poll<core::pin::Pin<alloc::boxed::Box<dyn core::future::future::Future>>, alloc::sync::Arc<bibcode_desktop_lib::Runtime>>",
          stackBytes: 0,
          framelessLeaf: true,
          exactSize: 5,
          tailCallTargetSym: x64PollTarget,
        },
        {
          symName: x64PollTarget,
          stackBytes: 16_384,
          corruptX64Unwind: true,
        },
        {
          symName: "tokio::runtime::task::raw::shutdown<bibcode_desktop_lib::Task>",
          stackBytes: 8_192,
        },
        {
          symName:
            "core::ptr::drop_in_place<tokio::runtime::task::core::Cell<bibcode_desktop_lib::Task>>",
          stackBytes: 4_096,
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: x64CorruptTarget.binaryPath,
        symbolsStore: x64CorruptTarget.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_X64_UNWIND_OPCODE" });

    // 5. Cyclic thunks fail closed (both on allowFramelessLeaf=false and allowFramelessLeaf=true)
    const rawPollSym =
      "tokio::runtime::task::raw::poll<core::pin::Pin<alloc::boxed::Box<dyn core::future::future::Future>>, alloc::sync::Arc<bibcode_desktop_lib::Runtime>>";
    const x64Cycle = buildCompliantFixture({
      workDir: NodePath.join(dir, "x64-cycle"),
      arch: "x64",
      omitDefaultWorkerAnchors: true,
      extraSpecs: [
        {
          symName: rawPollSym,
          stackBytes: 0,
          framelessLeaf: true,
          exactSize: 5,
          tailCallTargetSym: x64PollHop,
        },
        {
          symName: x64PollHop,
          stackBytes: 0,
          framelessLeaf: true,
          exactSize: 5,
          tailCallTargetSym: rawPollSym,
        },
        {
          symName: "tokio::runtime::task::raw::shutdown<bibcode_desktop_lib::Task>",
          stackBytes: 8_192,
        },
        {
          symName:
            "core::ptr::drop_in_place<tokio::runtime::task::core::Cell<bibcode_desktop_lib::Task>>",
          stackBytes: 4_096,
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: x64Cycle.binaryPath,
        symbolsStore: x64Cycle.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "MISSING_PDATA_ENTRY" });

    const x64LeafCycle = buildCompliantFixture({
      workDir: NodePath.join(dir, "x64-leaf-cycle"),
      arch: "x64",
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::run::closure$3::closure$99",
          stackBytes: 0,
          framelessLeaf: true,
          exactSize: 5,
          tailCallTargetSym: "bibcode_desktop_lib::thunk_cycle_hop",
        },
        {
          symName: "bibcode_desktop_lib::thunk_cycle_hop",
          stackBytes: 0,
          framelessLeaf: true,
          exactSize: 5,
          tailCallTargetSym: "bibcode_desktop_lib::run::closure$3::closure$99",
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: x64LeafCycle.binaryPath,
        symbolsStore: x64LeafCycle.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "MISSING_PDATA_ENTRY" });

    // 6. SP-modifying thunk fails closed
    const x64SpThunk = buildCompliantFixture({
      workDir: NodePath.join(dir, "x64-sp-thunk"),
      arch: "x64",
      omitDefaultWorkerAnchors: true,
      extraSpecs: [
        {
          symName: rawPollSym,
          stackBytes: 0,
          framelessLeaf: true,
          spModifyingThunk: true,
          exactSize: 9,
          tailCallTargetSym: x64PollTarget,
        },
        {
          symName: x64PollTarget,
          stackBytes: 8_192,
        },
        {
          symName: "tokio::runtime::task::raw::shutdown<bibcode_desktop_lib::Task>",
          stackBytes: 8_192,
        },
        {
          symName:
            "core::ptr::drop_in_place<tokio::runtime::task::core::Cell<bibcode_desktop_lib::Task>>",
          stackBytes: 4_096,
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: x64SpThunk.binaryPath,
        symbolsStore: x64SpThunk.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "MISSING_PDATA_ENTRY" });
  });

  it("recognizes Windows MSVC core::ptr::drop_glue Cell anchors and unwraps enum2$/enum$ wrappers in classifyPollFutureArg", async () => {
    const enum2Poll =
      "tokio::runtime::task::raw::poll<enum2$<bibcode_desktop_lib::startup_backend_task::async_fn_env$0<tauri_runtime_wry::Wry<enum2$<tauri::EventLoopMessage> > > >,alloc::sync::Arc<tokio::runtime::scheduler::current_thread::Handle,alloc::alloc::Global> >()";
    expect(classifyPollFutureArg(enum2Poll)).toEqual({
      kind: "concrete",
      unwrappedType:
        "bibcode_desktop_lib::startup_backend_task::async_fn_env$0<tauri_runtime_wry::Wry<enum2$<tauri::EventLoopMessage> > >",
      headPath: "bibcode_desktop_lib::startup_backend_task::async_fn_env$0",
    });

    const pinBoxEnumPoll =
      "tokio::runtime::task::raw::poll<core::pin::Pin<alloc::boxed::Box<enum$<bibcode_desktop_lib::startup_update_checks_task::async_fn_env$0<tauri_runtime_wry::Wry<enum$<tauri::EventLoopMessage> > > >,alloc::alloc::Global> >,alloc::sync::Arc<tokio::runtime::scheduler::multi_thread::handle::Handle,alloc::alloc::Global> >()";
    expect(classifyPollFutureArg(pinBoxEnumPoll)).toEqual({
      kind: "concrete",
      unwrappedType:
        "bibcode_desktop_lib::startup_update_checks_task::async_fn_env$0<tauri_runtime_wry::Wry<enum$<tauri::EventLoopMessage> > >",
      headPath: "bibcode_desktop_lib::startup_update_checks_task::async_fn_env$0",
    });

    const dir = makeTempDir("msvc-drop-glue-enum2-");
    const fixture = buildCompliantFixture({
      workDir: dir,
      arch: "x64",
      useDropGlueCell: true,
      rawPollOverrideSymbol: enum2Poll,
      extraSpecs: [
        {
          symName:
            "tokio::runtime::task::raw::poll<enum2$<bibcode_desktop_lib::startup_update_checks_task::async_fn_env$0<tauri_runtime_wry::Wry<enum2$<tauri::EventLoopMessage> > > >,alloc::sync::Arc<tokio::runtime::scheduler::current_thread::Handle,alloc::alloc::Global> >()",
          stackBytes: 8_192,
        },
        {
          symName:
            "tokio::runtime::task::raw::poll<core::pin::Pin<alloc::boxed::Box<dyn core::future::future::Future>>, alloc::sync::Arc<bibcode_desktop_lib::Runtime>>",
          stackBytes: 8_192,
        },
      ],
    });
    const report = await verifyWindowsStackBudget({
      binary: fixture.binaryPath,
      symbolsStore: fixture.symbolsStore,
      arch: "x64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(report.asyncCommandsCovered).toBe(43);
  });

  it("maps Tauri 2.x dispatcher closure$N inlines and out-of-line closures via respond_async_serialized_inner::async_block$0 and enforces UI spawn and worker-pair budgets", async () => {
    const dir = makeTempDir("tauri2-closure-map-");
    const buildTauri2Case = (options: {
      readonly subDir: string;
      readonly spawn53Bytes?: number;
      readonly harnessPoll53Bytes?: number;
      readonly body53Bytes?: number;
    }) => {
      const closure53Type =
        "enum2$<bibcode_desktop_lib::run::closure$3::closure$53::async_block_env$0>";
      const closure54Type =
        "enum2$<bibcode_desktop_lib::run::closure$3::closure$54::async_block_env$0>";
      const respond53Env = `enum2$<tauri::ipc::impl$20::respond_async_serialized_inner::async_block_env$0<tauri_runtime_wry::Wry<enum2$<tauri::EventLoopMessage> >,${closure53Type}> >`;
      const respond54Env = `enum2$<tauri::ipc::impl$20::respond_async_serialized_inner::async_block_env$0<tauri_runtime_wry::Wry<enum2$<tauri::EventLoopMessage> >,${closure54Type}> >`;
      const harnessPoll53 = `tokio::runtime::task::harness::Harness::poll<${respond53Env},alloc::sync::Arc<tokio::runtime::scheduler::current_thread::Handle,alloc::alloc::Global> >()`;
      const harnessPoll54 = `tokio::runtime::task::harness::Harness::poll<${respond54Env},alloc::sync::Arc<tokio::runtime::scheduler::current_thread::Handle,alloc::alloc::Global> >()`;

      return buildCompliantFixture({
        workDir: NodePath.join(dir, options.subDir),
        arch: "x64",
        omitUiCommands: new Set([
          "desktop_bridge_ensure_ssh_environment",
          "desktop_bridge_apply_server_exposure",
        ]),
        omitWorkerCommands: new Set([
          "desktop_bridge_ensure_ssh_environment",
          "desktop_bridge_apply_server_exposure",
        ]),
        dispatcherExtraInlines: [
          { name: "bibcode_desktop_lib::run::closure$3::closure$53()", offsetInFn: 12 },
        ],
        extraSpecs: [
          // Out-of-line UI dispatcher child closure$54 (no command name in symbol or inline!)
          {
            symName: "bibcode_desktop_lib::run::closure$3::closure$54()",
            stackBytes: 4_096,
          },
          // UI InvokeResolver & spawn for closure$53 and closure$54
          {
            symName: `tauri::ipc::InvokeResolver::respond_async_serialized<tauri_runtime_wry::Wry<enum2$<tauri::EventLoopMessage> >,${closure53Type}>()`,
            stackBytes: 4_096,
          },
          {
            symName: `tauri::async_runtime::spawn<${respond53Env}>()`,
            stackBytes: options.spawn53Bytes ?? 8_192,
            useChkstk: (options.spawn53Bytes ?? 8_192) > 65_536,
          },
          {
            symName: `tauri::async_runtime::spawn<${respond54Env}>()`,
            stackBytes: 8_192,
          },
          // Worker 5-byte thunks -> Harness::poll + respond_async_serialized_inner::async_block$0 + boxed command async_block$0
          {
            symName: `tokio::runtime::task::raw::poll<${respond53Env},alloc::sync::Arc<tokio::runtime::scheduler::current_thread::Handle,alloc::alloc::Global> >()`,
            stackBytes: 0,
            framelessLeaf: true,
            exactSize: 5,
            tailCallTargetSym: harnessPoll53,
          },
          {
            symName: harnessPoll53,
            stackBytes: options.harnessPoll53Bytes ?? 16_384,
            useChkstk: (options.harnessPoll53Bytes ?? 16_384) > 65_536,
          },
          {
            symName: `tauri::ipc::impl$20::respond_async_serialized_inner::async_block$0<tauri_runtime_wry::Wry<enum2$<tauri::EventLoopMessage> >,${closure53Type}>()`,
            stackBytes: 12_288,
            inlines: [
              {
                name: "bibcode_desktop_lib::run::closure$3::closure$53::async_block$0()",
                offsetInFn: 4,
              },
              {
                name: "bibcode_desktop_lib::bridge::desktop_bridge_ensure_ssh_environment::async_fn$0()",
                offsetInFn: 8,
              },
            ],
          },
          {
            symName:
              "bibcode_desktop_lib::bridge::desktop_bridge_ensure_ssh_environment::async_fn$0::async_block$0()",
            stackBytes: options.body53Bytes ?? 24_576,
            useChkstk: (options.body53Bytes ?? 24_576) > 65_536,
          },
          {
            symName: `tokio::runtime::task::raw::poll<${respond54Env},alloc::sync::Arc<tokio::runtime::scheduler::current_thread::Handle,alloc::alloc::Global> >()`,
            stackBytes: 0,
            framelessLeaf: true,
            exactSize: 5,
            tailCallTargetSym: harnessPoll54,
          },
          {
            symName: harnessPoll54,
            stackBytes: 16_384,
          },
          {
            symName: `tauri::ipc::impl$20::respond_async_serialized_inner::async_block$0<tauri_runtime_wry::Wry<enum2$<tauri::EventLoopMessage> >,${closure54Type}>()`,
            stackBytes: 12_288,
            inlines: [
              {
                name: "bibcode_desktop_lib::run::closure$3::closure$54::async_block$0()",
                offsetInFn: 4,
              },
              {
                name: "bibcode_desktop_lib::bridge::desktop_bridge_apply_server_exposure::async_fn$0()",
                offsetInFn: 8,
              },
            ],
          },
          {
            symName:
              "bibcode_desktop_lib::bridge::desktop_bridge_apply_server_exposure::async_fn$0::async_block$0()",
            stackBytes: 24_576,
          },
        ],
      });
    };

    const okFixture = buildTauri2Case({ subDir: "ok" });
    const okReport = await verifyWindowsStackBudget({
      binary: okFixture.binaryPath,
      symbolsStore: okFixture.symbolsStore,
      arch: "x64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(okReport.asyncCommandsCovered).toBe(43);
    expect(okReport.workerPair.worstBytes).toBe(40_960);

    const overUiSpawn = buildTauri2Case({ subDir: "over-ui-spawn", spawn53Bytes: 256_000 });
    await expect(
      verifyWindowsStackBudget({
        binary: overUiSpawn.binaryPath,
        symbolsStore: overUiSpawn.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "UI_IPC_STACK_EXCEEDED" });

    const overWorkerPair = buildTauri2Case({
      subDir: "over-worker-pair",
      harnessPoll53Bytes: 262_000,
      body53Bytes: 262_400,
    });
    await expect(
      verifyWindowsStackBudget({
        binary: overWorkerPair.binaryPath,
        symbolsStore: overWorkerPair.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "WORKER_PAIR_STACK_EXCEEDED" });
  });

  it("filters irrelevant INLINE_ORIGIN records during streaming when isRelevantInlineOrigin is supplied and deduplicates workerAllSingleTargets", async () => {
    const dir = makeTempDir("inline-origin-filter-");
    const symPath = NodePath.join(dir, "filter.sym");
    NodeFS.writeFileSync(
      symPath,
      [
        "MODULE windows x86_64 112233445566778899AABBCCDDEEFF001a bibcode_desktop.pdb",
        "INLINE_ORIGIN 0 core::slice::cmp::impl$5::equal_same_length()",
        "INLINE_ORIGIN 1 alloc::vec::Vec::push()",
        "INLINE_ORIGIN 2 bibcode_desktop_lib::run::closure$2::closure$53()",
        "INLINE_ORIGIN 3 tauri::ipc::InvokeResolver::respond_async_serialized()",
        "INLINE_ORIGIN 4 custom_desktop_cmd()",
        "FUNC 1000 40 0 bibcode_desktop_lib::run::closure$2()",
        "INLINE 0 10 0 0 1004 4",
        "INLINE 0 11 0 1 1008 4",
        "INLINE 0 12 0 2 100c 4",
        "INLINE 0 13 0 3 1010 4",
        "INLINE 0 14 0 4 1014 4",
      ].join("\n") + "\n",
      "utf8",
    );

    const unfiltered = await indexSymFunctionsStream(symPath);
    expect(unfiltered.inlineOrigins.size).toBe(5);
    expect(unfiltered.inlines.length).toBe(5);

    const customCmds = new Set(["custom_desktop_cmd"]);
    const filtered = await indexSymFunctionsStream(symPath, {
      isRelevantInlineOrigin: (name) =>
        name.includes("bibcode_desktop_lib") ||
        name.includes("tauri::ipc") ||
        [...customCmds].some((cmd) => name.includes(cmd)),
    });
    expect([...filtered.inlineOrigins.values()]).toEqual([
      "bibcode_desktop_lib::run::closure$2::closure$53()",
      "tauri::ipc::InvokeResolver::respond_async_serialized()",
      "custom_desktop_cmd()",
    ]);
    expect(filtered.inlines.map((i) => i.name)).toEqual([
      "bibcode_desktop_lib::run::closure$2::closure$53()",
      "tauri::ipc::InvokeResolver::respond_async_serialized()",
      "custom_desktop_cmd()",
    ]);

    // Duplicate INLINE records inside one worker .pdata entry deduplicate without distorting verifyWindowsStackBudget
    const dupWorkerFixture = buildCompliantFixture({
      workDir: NodePath.join(dir, "dup-worker-inlines"),
      arch: "x64",
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::worker_with_duplicate_inlines::async_fn$0",
          stackBytes: 8_192,
          inlines: [
            {
              name: "bibcode_desktop_lib::bridge::desktop_bridge_apply_server_exposure::async_fn$0",
              offsetInFn: 4,
              size: 4,
            },
            {
              name: "bibcode_desktop_lib::bridge::desktop_bridge_apply_server_exposure::async_fn$0",
              offsetInFn: 8,
              size: 4,
            },
            {
              name: "bibcode_desktop_lib::bridge::desktop_bridge_apply_server_exposure::async_fn$0",
              offsetInFn: 12,
              size: 4,
            },
          ],
        },
      ],
    });
    const dupReport = await verifyWindowsStackBudget({
      binary: dupWorkerFixture.binaryPath,
      symbolsStore: dupWorkerFixture.symbolsStore,
      arch: "x64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(dupReport.asyncCommandsCovered).toBe(43);
  });

  it("follows 0-byte .pdata tail dispatchers, multi-branch targets, tightens frameless leaf fallback, and rejects ARM64 SVE thunks (R1 Codex #1, Claude #2, Codex #4, Codex #7)", async () => {
    const dir = makeTempDir("r1-tail-and-leaf-");
    const rawPollSym =
      "tokio::runtime::task::raw::poll<core::pin::Pin<alloc::boxed::Box<dyn core::future::future::Future>>, alloc::sync::Arc<bibcode_desktop_lib::Runtime>>";
    const pollTargetSmall = "bibcode_desktop_lib::tail_target_small";
    const pollTargetBig = "bibcode_desktop_lib::tail_target_big";

    // 1. x64 0-byte .pdata conditional tail dispatcher: test rcx, rcx; je targetA; jmp targetB
    const buildZeroPdataMultiBranchX64 = (subDir: string, bigBytes: number, bigOnJcc: boolean) => {
      const fixture = buildCompliantFixture({
        workDir: NodePath.join(dir, subDir),
        arch: "x64",
        omitDefaultWorkerAnchors: true,
        extraSpecs: [
          { symName: rawPollSym, stackBytes: 0, exactSize: 14 },
          { symName: pollTargetSmall, stackBytes: 1_024 },
          { symName: pollTargetBig, stackBytes: bigBytes, useChkstk: bigBytes > 65_536 },
          {
            symName: "tokio::runtime::task::raw::shutdown<bibcode_desktop_lib::Task>",
            stackBytes: 8_192,
          },
          {
            symName:
              "core::ptr::drop_in_place<tokio::runtime::task::core::Cell<bibcode_desktop_lib::Task>>",
            stackBytes: 4_096,
          },
        ],
      });
      const pe = NodeFS.readFileSync(fixture.binaryPath);
      const parsed = parsePeImage(pe);
      const symText = NodeFS.readFileSync(fixture.symPath, "utf8");
      const findRva = (name: string): number => {
        for (const line of symText.split("\n")) {
          if (line.startsWith("FUNC ") && line.endsWith(` ${name}`)) {
            return Number.parseInt(line.split(" ")[1]!, 16);
          }
        }
        throw new Error(`Missing FUNC ${name}`);
      };
      const pollRva = findRva(rawPollSym);
      const smallRva = findRva(pollTargetSmall);
      const bigRva = findRva(pollTargetBig);
      const jccTarget = bigOnJcc ? bigRva : smallRva;
      const jmpTarget = bigOnJcc ? smallRva : bigRva;
      const pollOff = parsed.rvaToFileOffset(pollRva)!;
      // 48 85 c9 (test rcx, rcx) + 0f 84 rel32 (je jccTarget) + e9 rel32 (jmp jmpTarget) = 14 bytes
      pe[pollOff] = 0x48;
      pe[pollOff + 1] = 0x85;
      pe[pollOff + 2] = 0xc9;
      pe[pollOff + 3] = 0x0f;
      pe[pollOff + 4] = 0x84;
      pe.writeInt32LE((jccTarget - (pollRva + 9)) | 0, pollOff + 5);
      pe[pollOff + 9] = 0xe9;
      pe.writeInt32LE((jmpTarget - (pollRva + 14)) | 0, pollOff + 10);
      NodeFS.writeFileSync(fixture.binaryPath, pe);
      return fixture;
    };

    const okZeroPdataJmpMax = buildZeroPdataMultiBranchX64("x64-zero-pdata-ok", 200_000, false);
    const okZeroPdataReport = await verifyWindowsStackBudget({
      binary: okZeroPdataJmpMax.binaryPath,
      symbolsStore: okZeroPdataJmpMax.symbolsStore,
      arch: "x64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(okZeroPdataReport.workerSingle.worstBytes).toBe(200_000);
    expect(okZeroPdataReport.workerPair.worstBytes).toBe(216_384);

    const overZeroPdataJccMax = buildZeroPdataMultiBranchX64(
      "x64-zero-pdata-jcc-over",
      263_000,
      true,
    );
    await expect(
      verifyWindowsStackBudget({
        binary: overZeroPdataJccMax.binaryPath,
        symbolsStore: overZeroPdataJccMax.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "WORKER_SINGLE_STACK_EXCEEDED" });

    // 2. ARM64 0-byte .pdata conditional tail dispatcher: cbz x0, small; b big (8 bytes)
    const armOver = buildCompliantFixture({
      workDir: NodePath.join(dir, "arm64-zero-pdata-over"),
      arch: "arm64",
      omitDefaultWorkerAnchors: true,
      stackOverrides: new Map([["worker:desktop_bridge_apply_server_exposure", 262_000]]),
      chkstkFns: new Set(["desktop_bridge_apply_server_exposure"]),
      extraSpecs: [
        { symName: rawPollSym, stackBytes: 0, exactSize: 8 },
        { symName: pollTargetSmall, stackBytes: 1_024 },
        { symName: pollTargetBig, stackBytes: 263_000, useChkstk: true },
        {
          symName: "tokio::runtime::task::raw::shutdown<bibcode_desktop_lib::Task>",
          stackBytes: 8_192,
        },
        {
          symName:
            "core::ptr::drop_in_place<tokio::runtime::task::core::Cell<bibcode_desktop_lib::Task>>",
          stackBytes: 4_096,
        },
      ],
    });
    {
      const pe = NodeFS.readFileSync(armOver.binaryPath);
      const parsed = parsePeImage(pe);
      const symText = NodeFS.readFileSync(armOver.symPath, "utf8");
      const findRva = (name: string): number => {
        for (const line of symText.split("\n")) {
          if (line.startsWith("FUNC ") && line.endsWith(` ${name}`)) {
            return Number.parseInt(line.split(" ")[1]!, 16);
          }
        }
        throw new Error(`Missing FUNC ${name}`);
      };
      const pollRva = findRva(rawPollSym);
      const smallRva = findRva(pollTargetSmall);
      const bigRva = findRva(pollTargetBig);
      const pollOff = parsed.rvaToFileOffset(pollRva)!;
      pe.writeUInt32LE((0xb4000000 | ((((smallRva - pollRva) / 4) & 0x7ffff) << 5)) >>> 0, pollOff);
      pe.writeUInt32LE(
        (0x14000000 | (((bigRva - (pollRva + 4)) / 4) & 0x03ffffff)) >>> 0,
        pollOff + 4,
      );
      NodeFS.writeFileSync(armOver.binaryPath, pe);
    }
    await expect(
      verifyWindowsStackBudget({
        binary: armOver.binaryPath,
        symbolsStore: armOver.symbolsStore,
        arch: "arm64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "WORKER_PAIR_STACK_EXCEEDED" });

    // 3. 0-byte .pdata depth >= 4 chain fails closed with UNRESOLVED_TAIL_THUNK, and cycle fails closed
    const depth5Fixture = buildCompliantFixture({
      workDir: NodePath.join(dir, "depth-5-zero-pdata"),
      arch: "x64",
      omitDefaultWorkerAnchors: true,
      extraSpecs: [
        { symName: rawPollSym, stackBytes: 0, tailCallTargetSym: "bibcode_desktop_lib::hop1" },
        {
          symName: "bibcode_desktop_lib::hop1",
          stackBytes: 0,
          tailCallTargetSym: "bibcode_desktop_lib::hop2",
        },
        {
          symName: "bibcode_desktop_lib::hop2",
          stackBytes: 0,
          tailCallTargetSym: "bibcode_desktop_lib::hop3",
        },
        {
          symName: "bibcode_desktop_lib::hop3",
          stackBytes: 0,
          tailCallTargetSym: "bibcode_desktop_lib::hop4",
        },
        { symName: "bibcode_desktop_lib::hop4", stackBytes: 0, tailCallTargetSym: pollTargetSmall },
        { symName: pollTargetSmall, stackBytes: 8_192 },
        {
          symName: "tokio::runtime::task::raw::shutdown<bibcode_desktop_lib::Task>",
          stackBytes: 8_192,
        },
        {
          symName:
            "core::ptr::drop_in_place<tokio::runtime::task::core::Cell<bibcode_desktop_lib::Task>>",
          stackBytes: 4_096,
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: depth5Fixture.binaryPath,
        symbolsStore: depth5Fixture.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "UNRESOLVED_TAIL_THUNK" });

    const zeroPdataCycle = buildCompliantFixture({
      workDir: NodePath.join(dir, "zero-pdata-cycle"),
      arch: "x64",
      omitDefaultWorkerAnchors: true,
      extraSpecs: [
        { symName: rawPollSym, stackBytes: 0, tailCallTargetSym: "bibcode_desktop_lib::hop_cycle" },
        { symName: "bibcode_desktop_lib::hop_cycle", stackBytes: 0, tailCallTargetSym: rawPollSym },
        {
          symName: "tokio::runtime::task::raw::shutdown<bibcode_desktop_lib::Task>",
          stackBytes: 8_192,
        },
        {
          symName:
            "core::ptr::drop_in_place<tokio::runtime::task::core::Cell<bibcode_desktop_lib::Task>>",
          stackBytes: 4_096,
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: zeroPdataCycle.binaryPath,
        symbolsStore: zeroPdataCycle.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "UNRESOLVED_TAIL_THUNK" });

    // 4. ARM64 SVE addvl sp, sp, #-1 (0x043f57ff) inside frameless raw::poll thunk fails closed (Codex #7)
    const armSveThunk = buildCompliantFixture({
      workDir: NodePath.join(dir, "arm64-sve-thunk"),
      arch: "arm64",
      omitDefaultWorkerAnchors: true,
      extraSpecs: [
        {
          symName: rawPollSym,
          stackBytes: 0,
          framelessLeaf: true,
          exactSize: 8,
          rawCodeBytes: Buffer.from([0xff, 0x57, 0x3f, 0x04, 0x02, 0x00, 0x00, 0x14]),
        },
        {
          symName: "tokio::runtime::task::raw::shutdown<bibcode_desktop_lib::Task>",
          stackBytes: 8_192,
        },
        {
          symName:
            "core::ptr::drop_in_place<tokio::runtime::task::core::Cell<bibcode_desktop_lib::Task>>",
          stackBytes: 4_096,
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: armSveThunk.binaryPath,
        symbolsStore: armSveThunk.symbolsStore,
        arch: "arm64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "MISSING_PDATA_ENTRY" });

    // 5. Sync command without .pdata ending in external jmp -> follows target (UI_IPC_STACK_EXCEEDED), and jmp rax fails closed (Claude #2)
    const syncExternalJmp = buildCompliantFixture({
      workDir: NodePath.join(dir, "sync-external-jmp"),
      arch: "x64",
      omitUiCommands: new Set(["desktop_bridge_get_linux_software_rendering"]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::bridge::desktop_bridge_get_linux_software_rendering",
          stackBytes: 0,
          framelessLeaf: true,
          exactSize: 5,
          tailCallTargetSym: "bibcode_desktop_lib::huge_sync_target",
        },
        {
          symName: "bibcode_desktop_lib::huge_sync_target",
          stackBytes: 280_000,
          useChkstk: true,
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: syncExternalJmp.binaryPath,
        symbolsStore: syncExternalJmp.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "UI_IPC_STACK_EXCEEDED" });

    const syncIndirectJmp = buildCompliantFixture({
      workDir: NodePath.join(dir, "sync-indirect-jmp"),
      arch: "x64",
      omitUiCommands: new Set(["desktop_bridge_get_linux_software_rendering"]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::bridge::desktop_bridge_get_linux_software_rendering",
          stackBytes: 0,
          framelessLeaf: true,
          exactSize: 2,
          rawCodeBytes: Buffer.from([0xff, 0xe0]),
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: syncIndirectJmp.binaryPath,
        symbolsStore: syncIndirectJmp.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "MISSING_PDATA_ENTRY" });
  });

  it("always measures Tauri desktop responder raw::poll and async_block frames even without command mapping, and maps out-of-line closure$N::async_block FUNCs (R1 Claude #1, Codex #2)", async () => {
    const dispatcherPrefix = "bibcode_desktop_lib::run::closure$3::";
    expect(
      isDesktopTauriResponderFuture(
        "tauri::ipc::impl$20::respond_async_serialized_inner::async_block_env$0<tauri_runtime_wry::Wry<enum2$<tauri::EventLoopMessage> >,enum2$<bibcode_desktop_lib::run::closure$3::closure$53::async_block_env$0> >",
        dispatcherPrefix,
      ),
    ).toBe(true);
    expect(
      isDesktopTauriResponderFuture(
        "bibcode_desktop_lib::run::closure$3::closure$53::async_block$0()",
        dispatcherPrefix,
      ),
    ).toBe(true);
    expect(
      isDesktopTauriResponderFuture(
        "core::future::ready::Ready<enum2$<bibcode_desktop_lib::run::closure$3::closure$53::async_block_env$0> >",
        dispatcherPrefix,
      ),
    ).toBe(false);
    expect(
      isDesktopTauriResponderFuture(
        "tauri::ipc::impl$20::respond_async_serialized_inner::async_block_env$0<tauri_runtime_wry::Wry<enum2$<tauri::EventLoopMessage> >,enum2$<tauri_plugin_dialog::init::closure$1::async_block_env$0> >",
        dispatcherPrefix,
      ),
    ).toBe(false);

    const dir = makeTempDir("r1-tauri-responder-admission-");
    const unmappedResponderType =
      "enum2$<tauri::ipc::impl$20::respond_async_serialized_inner::async_block_env$0<tauri_runtime_wry::Wry<enum2$<tauri::EventLoopMessage> >,enum2$<bibcode_desktop_lib::run::closure$3::closure$99::async_block_env$0> > >";

    // 1. Oversized raw::poll for unmapped Tauri desktop responder MUST fail WORKER_SINGLE_STACK_EXCEEDED
    const overUnmappedPoll = buildCompliantFixture({
      workDir: NodePath.join(dir, "unmapped-poll"),
      arch: "x64",
      extraSpecs: [
        {
          symName: `tokio::runtime::task::raw::poll<${unmappedResponderType},alloc::sync::Arc<tokio::runtime::scheduler::current_thread::Handle,alloc::alloc::Global> >()`,
          stackBytes: 300_000,
          useChkstk: true,
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: overUnmappedPoll.binaryPath,
        symbolsStore: overUnmappedPoll.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "WORKER_SINGLE_STACK_EXCEEDED" });

    // 2. Oversized respond_async_serialized_inner::async_block$0 FUNC with NO command inline MUST fail WORKER_SINGLE_STACK_EXCEEDED
    const overUnmappedBody = buildCompliantFixture({
      workDir: NodePath.join(dir, "unmapped-body"),
      arch: "x64",
      extraSpecs: [
        {
          symName:
            "tauri::ipc::impl$20::respond_async_serialized_inner::async_block$0<tauri_runtime_wry::Wry<enum2$<tauri::EventLoopMessage> >,enum2$<bibcode_desktop_lib::run::closure$3::closure$99::async_block_env$0> >()",
          stackBytes: 300_000,
          useChkstk: true,
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: overUnmappedBody.binaryPath,
        symbolsStore: overUnmappedBody.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "WORKER_SINGLE_STACK_EXCEEDED" });

    // 3. Out-of-line closure$53::async_block$0 FUNC maps closure$53 to desktop_bridge_ensure_ssh_environment even when respond_async_serialized_inner::async_block$0 lacks direct command inline
    const closure53Env =
      "enum2$<bibcode_desktop_lib::run::closure$3::closure$53::async_block_env$0>";
    const respond53Env = `enum2$<tauri::ipc::impl$20::respond_async_serialized_inner::async_block_env$0<tauri_runtime_wry::Wry<enum2$<tauri::EventLoopMessage> >, ${closure53Env}> >`;
    const outOfLineClosureAsyncBlock = buildCompliantFixture({
      workDir: NodePath.join(dir, "out-of-line-closure-async-block"),
      arch: "x64",
      omitUiCommands: new Set(["desktop_bridge_ensure_ssh_environment"]),
      omitWorkerCommands: new Set(["desktop_bridge_ensure_ssh_environment"]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::run::closure$3::closure$53()",
          stackBytes: 4_096,
        },
        {
          symName: `tauri::async_runtime::spawn<${respond53Env}>()`,
          stackBytes: 8_192,
        },
        {
          symName: "bibcode_desktop_lib::run::closure$3::closure$53::async_block$0()",
          stackBytes: 20_480,
          inlines: [
            {
              name: "bibcode_desktop_lib::bridge::desktop_bridge_ensure_ssh_environment::async_fn$0()",
              offsetInFn: 4,
            },
          ],
        },
        {
          symName: `tauri::ipc::impl$20::respond_async_serialized_inner::async_block$0<tauri_runtime_wry::Wry<enum2$<tauri::EventLoopMessage> >, ${closure53Env}>()`,
          stackBytes: 8_192,
        },
      ],
    });
    const outOfLineReport = await verifyWindowsStackBudget({
      binary: outOfLineClosureAsyncBlock.binaryPath,
      symbolsStore: outOfLineClosureAsyncBlock.symbolsStore,
      arch: "x64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(outOfLineReport.asyncCommandsCovered).toBe(43);
  });

  it("resolves forward-referenced INLINE_ORIGIN lines placed at the end of a .sym file during streaming (R1 Codex #3)", async () => {
    const dir = makeTempDir("r1-forward-inline-origin-");
    const forwardSym = NodePath.join(dir, "forward.sym");
    NodeFS.writeFileSync(
      forwardSym,
      [
        "MODULE windows x86_64 112233445566778899AABBCCDDEEFF001a bibcode_desktop.pdb",
        "FUNC 1000 40 0 tokio::runtime::task::harness::Harness::poll<Forward>()",
        "INLINE 0 10 0 99 1004 4",
        "INLINE 0 11 0 100 1008 4",
        "INLINE_ORIGIN 99 core::slice::cmp::irrelevant()",
        "INLINE_ORIGIN 100 bibcode_server::extra_worker::async_fn$0()",
      ].join("\n") + "\n",
      "utf8",
    );
    const indexed = await indexSymFunctionsStream(forwardSym, {
      isRelevantInlineOrigin: (n) => n.includes("bibcode_server"),
    });
    expect(indexed.inlines.map((i) => i.name)).toEqual([
      "bibcode_server::extra_worker::async_fn$0()",
    ]);

    // Full verifyWindowsStackBudget regression: 300,000-byte worker inline whose INLINE_ORIGIN is at EOF -> WORKER_SINGLE_STACK_EXCEEDED
    const fixture = buildCompliantFixture({
      workDir: NodePath.join(dir, "e2e-forward"),
      arch: "x64",
      extraSpecs: [
        {
          symName: "tokio::runtime::task::harness::Harness::poll<bibcode_server::ForwardTask>()",
          stackBytes: 300_000,
          useChkstk: true,
          inlines: [{ name: "bibcode_server::extra_worker::async_fn$0", offsetInFn: 16 }],
        },
      ],
    });
    const origLines = NodeFS.readFileSync(fixture.symPath, "utf8").split("\n").filter(Boolean);
    const movedOrigins: string[] = [];
    const keptLines = origLines.filter((line) => {
      if (
        line.startsWith("INLINE_ORIGIN ") &&
        line.includes("bibcode_server::extra_worker::async_fn$0")
      ) {
        movedOrigins.push(line);
        return false;
      }
      return true;
    });
    expect(movedOrigins.length).toBe(1);
    NodeFS.writeFileSync(
      fixture.symPath,
      [...keptLines, ...movedOrigins].join("\n") + "\n",
      "utf8",
    );

    await expect(
      verifyWindowsStackBudget({
        binary: fixture.binaryPath,
        symbolsStore: fixture.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "WORKER_SINGLE_STACK_EXCEEDED" });
  });

  it("separates future-constructor attribution from executing worker-body coverage (R1 Codex #5)", async () => {
    const dir = makeTempDir("r1-constructor-vs-worker-body-");
    const closure53Type =
      "enum2$<bibcode_desktop_lib::run::closure$3::closure$53::async_block_env$0>";
    const respond53Env = `enum2$<tauri::ipc::impl$20::respond_async_serialized_inner::async_block_env$0<tauri_runtime_wry::Wry<enum2$<tauri::EventLoopMessage> >,${closure53Type}> >`;

    const fixture = buildCompliantFixture({
      workDir: dir,
      arch: "x64",
      omitUiCommands: new Set(["desktop_bridge_ensure_ssh_environment"]),
      omitWorkerCommands: new Set(["desktop_bridge_ensure_ssh_environment"]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::run::closure$3::closure$53()",
          stackBytes: 4_096,
        },
        {
          symName: `tauri::async_runtime::spawn<${respond53Env}>()`,
          stackBytes: 8_192,
        },
        {
          symName: `tauri::ipc::impl$20::respond_async_serialized_inner::async_block$0<tauri_runtime_wry::Wry<enum2$<tauri::EventLoopMessage> >,${closure53Type}>()`,
          stackBytes: 12_288,
          inlines: [
            {
              name: "bibcode_desktop_lib::run::closure$3::closure$53::async_block$0()",
              offsetInFn: 4,
            },
            // Bare constructor inline ONLY (not ::async_fn$0 or ::async_block$0!)
            {
              name: "bibcode_desktop_lib::bridge::desktop_bridge_ensure_ssh_environment()",
              offsetInFn: 8,
            },
          ],
        },
      ],
    });

    await expect(
      verifyWindowsStackBudget({
        binary: fixture.binaryPath,
        symbolsStore: fixture.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({
      code: "MISSING_ASYNC_COMMAND_WORKER",
      symbolName: "desktop_bridge_ensure_ssh_environment",
    });
  });

  it("restricts raw::poll closure-command matching to executing Tauri responder futures instead of unrelated outer wrappers like Ready<closure$53> (R1 Codex #6)", async () => {
    const dir = makeTempDir("r1-poll-responder-position-");
    const inventory = extractDesktopCommandInventory(REAL_COMMANDS_DIR);
    const closure53Type =
      "enum2$<bibcode_desktop_lib::run::closure$3::closure$53::async_block_env$0>";
    const respond53Env = `enum2$<tauri::ipc::impl$20::respond_async_serialized_inner::async_block_env$0<tauri_runtime_wry::Wry<enum2$<tauri::EventLoopMessage> >,${closure53Type}> >`;

    const otherCommandPolls = [...inventory.async]
      .filter((cmd) => cmd !== "desktop_bridge_ensure_ssh_environment")
      .map((cmd) => ({
        symName: `tokio::runtime::task::raw::poll<bibcode_desktop_lib::bridge::${cmd}::async_fn$0, alloc::sync::Arc<bibcode_desktop_lib::Runtime>>`,
        stackBytes: 8_192,
      }));

    const fixture = buildCompliantFixture({
      workDir: dir,
      arch: "x64",
      omitUiCommands: new Set(["desktop_bridge_ensure_ssh_environment"]),
      omitWorkerCommands: new Set(["desktop_bridge_ensure_ssh_environment"]),
      rawPollOverrideSymbol:
        "tokio::runtime::task::raw::poll<bibcode_desktop_lib::startup_backend_task::async_fn$0, alloc::sync::Arc<bibcode_desktop_lib::Runtime>>",
      extraSpecs: [
        {
          symName:
            "tokio::runtime::task::raw::poll<bibcode_desktop_lib::startup_update_checks_task::async_fn$0, alloc::sync::Arc<bibcode_desktop_lib::Runtime>>",
          stackBytes: 8_192,
        },
        ...otherCommandPolls,
        // Unrelated Ready<closure$53::async_block_env$0> poll MUST NOT satisfy desktop_bridge_ensure_ssh_environment!
        {
          symName: `tokio::runtime::task::raw::poll<core::future::ready::Ready<${closure53Type}>, alloc::sync::Arc<tokio::runtime::scheduler::current_thread::Handle,alloc::alloc::Global> >()`,
          stackBytes: 8_192,
        },
        {
          symName: "bibcode_desktop_lib::run::closure$3::closure$53()",
          stackBytes: 4_096,
        },
        {
          symName: `tauri::async_runtime::spawn<${respond53Env}>()`,
          stackBytes: 8_192,
        },
        {
          symName: `tauri::ipc::impl$20::respond_async_serialized_inner::async_block$0<tauri_runtime_wry::Wry<enum2$<tauri::EventLoopMessage> >,${closure53Type}>()`,
          stackBytes: 12_288,
          inlines: [
            {
              name: "bibcode_desktop_lib::bridge::desktop_bridge_ensure_ssh_environment::async_fn$0()",
              offsetInFn: 4,
            },
          ],
        },
      ],
    });

    await expect(
      verifyWindowsStackBudget({
        binary: fixture.binaryPath,
        symbolsStore: fixture.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({
      code: "MISSING_WORKER_POLL_PAIR",
      symbolName: "desktop_bridge_ensure_ssh_environment",
    });
  });

  it("applies closure mapping to covered dispatcher PUBLIC aliases on COMDAT-folded wrappers with unqualified spawn (R1 Codex #8)", async () => {
    const dir = makeTempDir("r1-public-alias-closure-map-");
    const closure53Type =
      "enum2$<bibcode_desktop_lib::run::closure$3::closure$53::async_block_env$0>";
    const closure54Type =
      "enum2$<bibcode_desktop_lib::run::closure$3::closure$54::async_block_env$0>";
    const respond53Env = `enum2$<tauri::ipc::impl$20::respond_async_serialized_inner::async_block_env$0<tauri_runtime_wry::Wry<enum2$<tauri::EventLoopMessage> >,${closure53Type}> >`;
    const respond54Env = `enum2$<tauri::ipc::impl$20::respond_async_serialized_inner::async_block_env$0<tauri_runtime_wry::Wry<enum2$<tauri::EventLoopMessage> >,${closure54Type}> >`;

    const buildPublicAliasCase = (subDir: string, sharedWrapperBytes: number) =>
      buildCompliantFixture({
        workDir: NodePath.join(dir, subDir),
        arch: "x64",
        omitUiCommands: new Set([
          "desktop_bridge_ensure_ssh_environment",
          "desktop_bridge_apply_server_exposure",
        ]),
        omitWorkerCommands: new Set([
          "desktop_bridge_ensure_ssh_environment",
          "desktop_bridge_apply_server_exposure",
        ]),
        extraSpecs: [
          // Shared COMDAT-folded FUNC m wrapper (closure$54) with unqualified tauri::async_runtime::spawn inline
          {
            symName: "bibcode_desktop_lib::run::closure$3::closure$54()",
            stackBytes: sharedWrapperBytes,
            useChkstk: sharedWrapperBytes > 65_536,
            isMergedFunc: true,
            inlines: [{ name: "tauri::async_runtime::spawn", offsetInFn: 4 }],
          },
          // Covered PUBLIC alias for closure$53 at the exact same RVA
          {
            symName: "bibcode_desktop_lib::run::closure$3::closure$53()",
            stackBytes: 0,
            publicAliasForSym: "bibcode_desktop_lib::run::closure$3::closure$54()",
          },
          {
            symName: `tauri::ipc::impl$20::respond_async_serialized_inner::async_block$0<tauri_runtime_wry::Wry<enum2$<tauri::EventLoopMessage> >,${closure54Type}>()`,
            stackBytes: 12_288,
            inlines: [
              {
                name: "bibcode_desktop_lib::bridge::desktop_bridge_apply_server_exposure::async_fn$0()",
                offsetInFn: 4,
              },
            ],
          },
          {
            symName: `tauri::ipc::impl$20::respond_async_serialized_inner::async_block$0<tauri_runtime_wry::Wry<enum2$<tauri::EventLoopMessage> >,${closure53Type}>()`,
            stackBytes: 12_288,
            inlines: [
              {
                name: "bibcode_desktop_lib::bridge::desktop_bridge_ensure_ssh_environment::async_fn$0()",
                offsetInFn: 4,
              },
            ],
          },
          {
            symName: `tokio::runtime::task::raw::poll<${respond54Env},alloc::sync::Arc<tokio::runtime::scheduler::current_thread::Handle,alloc::alloc::Global> >()`,
            stackBytes: 8_192,
          },
          {
            symName: `tokio::runtime::task::raw::poll<${respond53Env},alloc::sync::Arc<tokio::runtime::scheduler::current_thread::Handle,alloc::alloc::Global> >()`,
            stackBytes: 8_192,
          },
        ],
      });

    const okFixture = buildPublicAliasCase("ok", 8_192);
    const okReport = await verifyWindowsStackBudget({
      binary: okFixture.binaryPath,
      symbolsStore: okFixture.symbolsStore,
      arch: "x64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(okReport.asyncCommandsCovered).toBe(43);

    const overFixture = buildPublicAliasCase("over", 256_000);
    await expect(
      verifyWindowsStackBudget({
        binary: overFixture.binaryPath,
        symbolsStore: overFixture.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({ code: "UI_IPC_STACK_EXCEEDED" });
  });

  it("fails closed on unverifiable or indirect tail transfers inside 0-byte .pdata functions while keeping verified 0-byte leaves and direct tail thunks passing (R2 Claude #1, Codex #2)", async () => {
    const dir = makeTempDir("r2-zero-pdata-fail-closed-");
    const rawPollSym =
      "tokio::runtime::task::raw::poll<core::pin::Pin<alloc::boxed::Box<dyn core::future::future::Future>>, alloc::sync::Arc<bibcode_desktop_lib::Runtime>>";

    // 1. 0-byte .pdata raw::poll with indirect tail jump (mov rax, [rcx]; jmp rax = 48 8b 01 ff e0) -> UNRESOLVED_TAIL_THUNK
    const indirectRawPollFixture = buildCompliantFixture({
      workDir: NodePath.join(dir, "indirect-raw-poll"),
      arch: "x64",
      omitDefaultWorkerAnchors: true,
      extraSpecs: [
        {
          symName: rawPollSym,
          stackBytes: 0,
          exactSize: 5,
          rawCodeBytes: Buffer.from([0x48, 0x8b, 0x01, 0xff, 0xe0]),
        },
        {
          symName: "tokio::runtime::task::raw::shutdown<bibcode_desktop_lib::Task>",
          stackBytes: 8_192,
        },
        {
          symName:
            "core::ptr::drop_in_place<tokio::runtime::task::core::Cell<bibcode_desktop_lib::Task>>",
          stackBytes: 4_096,
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: indirectRawPollFixture.binaryPath,
        symbolsStore: indirectRawPollFixture.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({
      code: "UNRESOLVED_TAIL_THUNK",
      symbolName: rawPollSym,
    });

    // 2. 0-byte .pdata sync command with indirect tail jump (48 8b 01 ff e0) -> UNRESOLVED_TAIL_THUNK
    const indirectSyncFixture = buildCompliantFixture({
      workDir: NodePath.join(dir, "indirect-sync"),
      arch: "x64",
      omitUiCommands: new Set(["desktop_bridge_get_linux_software_rendering"]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::bridge::desktop_bridge_get_linux_software_rendering",
          stackBytes: 0,
          exactSize: 5,
          rawCodeBytes: Buffer.from([0x48, 0x8b, 0x01, 0xff, 0xe0]),
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: indirectSyncFixture.binaryPath,
        symbolsStore: indirectSyncFixture.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({
      code: "UNRESOLVED_TAIL_THUNK",
      symbolName: "bibcode_desktop_lib::bridge::desktop_bridge_get_linux_software_rendering",
    });

    // 3. Genuine 0-byte .pdata pure-ret leaf sync command + direct-jmp 0-byte .pdata tail thunk pass cleanly
    const targetSym = "bibcode_desktop_lib::direct_tail_target";
    const genuineZeroPdataFixture = buildCompliantFixture({
      workDir: NodePath.join(dir, "genuine-zero-pdata"),
      arch: "x64",
      omitDefaultWorkerAnchors: true,
      omitUiCommands: new Set(["desktop_bridge_get_linux_software_rendering"]),
      extraSpecs: [
        {
          symName: "bibcode_desktop_lib::bridge::desktop_bridge_get_linux_software_rendering",
          stackBytes: 0,
          exactSize: 3,
          rawCodeBytes: Buffer.from([0x33, 0xc0, 0xc3]), // xor eax, eax; ret
        },
        {
          symName: rawPollSym,
          stackBytes: 0,
          exactSize: 5,
          tailCallTargetSym: targetSym,
        },
        {
          symName: targetSym,
          stackBytes: 200_000,
          useChkstk: true,
        },
        {
          symName: "tokio::runtime::task::raw::shutdown<bibcode_desktop_lib::Task>",
          stackBytes: 8_192,
        },
        {
          symName:
            "core::ptr::drop_in_place<tokio::runtime::task::core::Cell<bibcode_desktop_lib::Task>>",
          stackBytes: 4_096,
        },
      ],
    });
    const genuineReport = await verifyWindowsStackBudget({
      binary: genuineZeroPdataFixture.binaryPath,
      symbolsStore: genuineZeroPdataFixture.symbolsStore,
      arch: "x64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(genuineReport.syncCommandsCovered).toBe(32);
    expect(genuineReport.workerSingle.worstBytes).toBe(200_000);
  });

  it("measures wrapped closure raw::poll frames like Ready<closure$53> for the 256 KiB single-frame ceiling while keeping pairing responder-only (R2 Claude #2)", async () => {
    const dir = makeTempDir("r2-wrapped-poll-single-ceiling-");
    const inventory = extractDesktopCommandInventory(REAL_COMMANDS_DIR);
    const closure53Type =
      "enum2$<bibcode_desktop_lib::run::closure$3::closure$53::async_block_env$0>";
    const respond53Env = `enum2$<tauri::ipc::impl$20::respond_async_serialized_inner::async_block_env$0<tauri_runtime_wry::Wry<enum2$<tauri::EventLoopMessage> >,${closure53Type}> >`;

    const otherCommandPolls = [...inventory.async]
      .filter((cmd) => cmd !== "desktop_bridge_ensure_ssh_environment")
      .map((cmd) => ({
        symName: `tokio::runtime::task::raw::poll<bibcode_desktop_lib::bridge::${cmd}::async_fn$0, alloc::sync::Arc<bibcode_desktop_lib::Runtime>>`,
        stackBytes: 8_192,
      }));

    const fixture = buildCompliantFixture({
      workDir: dir,
      arch: "x64",
      omitUiCommands: new Set(["desktop_bridge_ensure_ssh_environment"]),
      omitWorkerCommands: new Set(["desktop_bridge_ensure_ssh_environment"]),
      rawPollOverrideSymbol:
        "tokio::runtime::task::raw::poll<bibcode_desktop_lib::startup_backend_task::async_fn$0, alloc::sync::Arc<bibcode_desktop_lib::Runtime>>",
      extraSpecs: [
        {
          symName:
            "tokio::runtime::task::raw::poll<bibcode_desktop_lib::startup_update_checks_task::async_fn$0, alloc::sync::Arc<bibcode_desktop_lib::Runtime>>",
          stackBytes: 8_192,
        },
        ...otherCommandPolls,
        // Valid responder poll satisfies pairing for desktop_bridge_ensure_ssh_environment
        {
          symName: `tokio::runtime::task::raw::poll<${respond53Env}, alloc::sync::Arc<tokio::runtime::scheduler::current_thread::Handle,alloc::alloc::Global> >()`,
          stackBytes: 8_192,
        },
        // Oversized wrapper Ready<closure$53> raw::poll MUST still be measured for single-frame ceiling (300,000 > 262,144)
        {
          symName: `tokio::runtime::task::raw::poll<core::future::ready::Ready<${closure53Type}>, alloc::sync::Arc<tokio::runtime::scheduler::current_thread::Handle,alloc::alloc::Global> >()`,
          stackBytes: 300_000,
          useChkstk: true,
        },
        {
          symName: "bibcode_desktop_lib::run::closure$3::closure$53()",
          stackBytes: 4_096,
        },
        {
          symName: `tauri::async_runtime::spawn<${respond53Env}>()`,
          stackBytes: 8_192,
        },
        {
          symName: `tauri::ipc::impl$20::respond_async_serialized_inner::async_block$0<tauri_runtime_wry::Wry<enum2$<tauri::EventLoopMessage> >,${closure53Type}>()`,
          stackBytes: 12_288,
          inlines: [
            {
              name: "bibcode_desktop_lib::bridge::desktop_bridge_ensure_ssh_environment::async_fn$0()",
              offsetInFn: 4,
            },
          ],
        },
      ],
    });

    await expect(
      verifyWindowsStackBudget({
        binary: fixture.binaryPath,
        symbolsStore: fixture.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({
      code: "WORKER_SINGLE_STACK_EXCEEDED",
      measuredBytes: 300_000,
    });
  });

  it("rejects INLINE records referencing undefined INLINE_ORIGIN IDs at EOF while discarding filtered origins (R2 Codex #5)", async () => {
    const dir = makeTempDir("r2-undefined-inline-origin-");
    const undefinedSym = NodePath.join(dir, "undefined-origin.sym");
    NodeFS.writeFileSync(
      undefinedSym,
      [
        "MODULE windows x86_64 112233445566778899AABBCCDDEEFF001a bibcode_desktop.pdb",
        "FUNC 1000 40 0 bibcode_desktop_lib::caller()",
        "INLINE 0 10 0 999 1004 4",
      ].join("\n") + "\n",
      "utf8",
    );
    await expect(
      indexSymFunctionsStream(undefinedSym, {
        isRelevantInlineOrigin: (n) => n.includes("bibcode_desktop_lib"),
      }),
    ).rejects.toMatchObject({
      code: "CORRUPT_SYM_INLINE_ORIGIN",
      symbolName: "bibcode_desktop_lib::caller()",
    });
    await expect(indexSymFunctionsStream(undefinedSym)).rejects.toMatchObject({
      code: "CORRUPT_SYM_INLINE_ORIGIN",
      symbolName: "bibcode_desktop_lib::caller()",
    });

    // Full verifyWindowsStackBudget regression: remove ONLY the INLINE_ORIGIN line for the 300,000-byte forward-origin worker fixture -> CORRUPT_SYM_INLINE_ORIGIN
    const fixture = buildCompliantFixture({
      workDir: NodePath.join(dir, "e2e-missing-origin"),
      arch: "x64",
      extraSpecs: [
        {
          symName: "tokio::runtime::task::harness::Harness::poll<bibcode_server::ForwardTask>()",
          stackBytes: 300_000,
          useChkstk: true,
          inlines: [{ name: "bibcode_server::extra_worker::async_fn$0", offsetInFn: 16 }],
        },
      ],
    });
    const origLines = NodeFS.readFileSync(fixture.symPath, "utf8").split("\n").filter(Boolean);
    let removedCount = 0;
    const strippedLines = origLines.filter((line) => {
      if (
        line.startsWith("INLINE_ORIGIN ") &&
        line.includes("bibcode_server::extra_worker::async_fn$0")
      ) {
        removedCount += 1;
        return false;
      }
      return true;
    });
    expect(removedCount).toBe(1);
    NodeFS.writeFileSync(fixture.symPath, `${strippedLines.join("\n")}\n`, "utf8");

    await expect(
      verifyWindowsStackBudget({
        binary: fixture.binaryPath,
        symbolsStore: fixture.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({
      code: "CORRUPT_SYM_INLINE_ORIGIN",
    });
  });

  it("resolves 8-byte frameless x64 tail thunks with trailing INT3 padding (e9 <rel32> cc cc cc) in full verifyWindowsStackBudget (R2 Codex #9)", async () => {
    const dir = makeTempDir("r2-padded-tail-thunk-");
    const closure53Type =
      "enum2$<bibcode_desktop_lib::run::closure$3::closure$53::async_block_env$0>";
    const respond53Env = `enum2$<tauri::ipc::impl$20::respond_async_serialized_inner::async_block_env$0<tauri_runtime_wry::Wry<enum2$<tauri::EventLoopMessage> >,${closure53Type}> >`;
    const harnessPoll53 = `tokio::runtime::task::harness::Harness::poll<${respond53Env},alloc::sync::Arc<tokio::runtime::scheduler::current_thread::Handle,alloc::alloc::Global> >()`;
    const rawPoll53 = `tokio::runtime::task::raw::poll<${respond53Env},alloc::sync::Arc<tokio::runtime::scheduler::current_thread::Handle,alloc::alloc::Global> >()`;

    const buildPaddedThunkFixture = (subDir: string, withZeroPdata: boolean) => {
      const fixture = buildCompliantFixture({
        workDir: NodePath.join(dir, subDir),
        arch: "x64",
        omitUiCommands: new Set(["desktop_bridge_ensure_ssh_environment"]),
        omitWorkerCommands: new Set(["desktop_bridge_ensure_ssh_environment"]),
        extraSpecs: [
          {
            symName: "bibcode_desktop_lib::run::closure$3::closure$53()",
            stackBytes: 4_096,
          },
          {
            symName: `tauri::async_runtime::spawn<${respond53Env}>()`,
            stackBytes: 8_192,
          },
          {
            symName: rawPoll53,
            stackBytes: 0,
            framelessLeaf: !withZeroPdata,
            exactSize: 8,
            tailCallTargetSym: harnessPoll53,
          },
          {
            symName: harnessPoll53,
            stackBytes: 200_000,
            useChkstk: true,
          },
          {
            symName: `tauri::ipc::impl$20::respond_async_serialized_inner::async_block$0<tauri_runtime_wry::Wry<enum2$<tauri::EventLoopMessage> >,${closure53Type}>()`,
            stackBytes: 12_288,
            inlines: [
              {
                name: "bibcode_desktop_lib::bridge::desktop_bridge_ensure_ssh_environment::async_fn$0()",
                offsetInFn: 4,
              },
            ],
          },
        ],
      });
      const pe = NodeFS.readFileSync(fixture.binaryPath);
      const parsed = parsePeImage(pe);
      const symText = NodeFS.readFileSync(fixture.symPath, "utf8");
      const findRva = (name: string): number => {
        for (const line of symText.split("\n")) {
          if (line.startsWith("FUNC ") && line.endsWith(` ${name}`)) {
            return Number.parseInt(line.split(" ")[1]!, 16);
          }
        }
        throw new Error(`Missing FUNC ${name}`);
      };
      const pollRva = findRva(rawPoll53);
      const harnessRva = findRva(harnessPoll53);
      const pollOff = parsed.rvaToFileOffset(pollRva)!;
      // Exact 8-byte MSVC padded tail thunk: e9 <rel32> cc cc cc
      pe[pollOff] = 0xe9;
      pe.writeInt32LE((harnessRva - (pollRva + 5)) | 0, pollOff + 1);
      pe[pollOff + 5] = 0xcc;
      pe[pollOff + 6] = 0xcc;
      pe[pollOff + 7] = 0xcc;
      NodeFS.writeFileSync(fixture.binaryPath, pe);
      return fixture;
    };

    const framelessPadded = buildPaddedThunkFixture("frameless-padded", false);
    const framelessReport = await verifyWindowsStackBudget({
      binary: framelessPadded.binaryPath,
      symbolsStore: framelessPadded.symbolsStore,
      arch: "x64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(framelessReport.workerSingle.worstBytes).toBe(200_000);
    expect(framelessReport.workerPair.worstBytes).toBe(212_288);

    const zeroPdataPadded = buildPaddedThunkFixture("zero-pdata-padded", true);
    const zeroPdataReport = await verifyWindowsStackBudget({
      binary: zeroPdataPadded.binaryPath,
      symbolsStore: zeroPdataPadded.symbolsStore,
      arch: "x64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(zeroPdataReport.workerSingle.worstBytes).toBe(200_000);
    expect(zeroPdataReport.workerPair.worstBytes).toBe(212_288);
  });

  it("includes standalone owned drop_glue and tokio harness Guard drop frames in worker-single budget checks", async () => {
    const dir = makeTempDir("standalone-drop-glue-");

    const buildDropGlueCase = (subDir: string, symName: string, stackBytes: number) =>
      buildCompliantFixture({
        workDir: NodePath.join(dir, subDir),
        arch: "x64",
        useDropGlueCell: true,
        extraSpecs: [
          {
            symName,
            stackBytes,
            useChkstk: stackBytes > 8_192,
          },
        ],
      });

    const overCommandDrop = buildDropGlueCase(
      "command-drop-over",
      "core::ptr::drop_glue<enum2$<bibcode_desktop_lib::bridge::desktop_bridge_set_wsl_only::async_fn$0::async_block_env$0> >",
      270_000,
    );
    await expect(
      verifyWindowsStackBudget({
        binary: overCommandDrop.binaryPath,
        symbolsStore: overCommandDrop.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({
      code: "WORKER_SINGLE_STACK_EXCEEDED",
      category: "worker-single",
    });

    const overStartupDrop = buildDropGlueCase(
      "startup-drop-over",
      "core::ptr::drop_glue<enum2$<bibcode_desktop_lib::startup_backend_task::async_fn$0::async_block_env$0> >",
      270_000,
    );
    await expect(
      verifyWindowsStackBudget({
        binary: overStartupDrop.binaryPath,
        symbolsStore: overStartupDrop.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({
      code: "WORKER_SINGLE_STACK_EXCEEDED",
      category: "worker-single",
    });

    const overHarnessGuardDrop = buildDropGlueCase(
      "harness-guard-drop-over",
      "core::ptr::drop_glue<tokio::runtime::task::harness::poll_future::closure$0::Guard<hyper::proto::h2::server::Server<alloc::boxed::Box<dyn core::future::future::Future> > > >",
      270_000,
    );
    await expect(
      verifyWindowsStackBudget({
        binary: overHarnessGuardDrop.binaryPath,
        symbolsStore: overHarnessGuardDrop.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({
      code: "WORKER_SINGLE_STACK_EXCEEDED",
      category: "worker-single",
    });

    const underFutureDrop = buildDropGlueCase(
      "startup-drop-under",
      "core::ptr::drop_glue<enum2$<bibcode_desktop_lib::startup_backend_task::async_fn$0::async_block_env$0> >",
      200_000,
    );
    const underReport = await verifyWindowsStackBudget({
      binary: underFutureDrop.binaryPath,
      symbolsStore: underFutureDrop.symbolsStore,
      arch: "x64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(underReport.workerSingle.worstBytes).toBe(200_000);

    const nonFutureDrop = buildDropGlueCase(
      "plain-type-drop",
      "core::ptr::drop_glue<bibcode_desktop_lib::PlainConfig>",
      270_000,
    );
    const plainReport = await verifyWindowsStackBudget({
      binary: nonFutureDrop.binaryPath,
      symbolsStore: nonFutureDrop.symbolsStore,
      arch: "x64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(plainReport.workerSingle.worstBytes).toBeLessThan(262_144);

    // Direct isWorkerDropGlueSymbol unit assertions
    expect(
      isWorkerDropGlueSymbol(
        "core::ptr::drop_glue",
        "core::ptr::drop_glue<enum2$<bibcode_desktop_lib::bridge::desktop_bridge_set_wsl_only::async_fn$0::async_block_env$0> >",
      ),
    ).toBe(true);
    expect(
      isWorkerDropGlueSymbol(
        "core::ptr::drop_in_place",
        "core::ptr::drop_in_place<tokio::runtime::task::harness::poll_future::closure$0::Guard<hyper::proto::h2::Server> >",
      ),
    ).toBe(true);
    expect(
      isWorkerDropGlueSymbol(
        "core::ptr::drop_glue",
        "core::ptr::drop_glue<bibcode_desktop_lib::PlainConfig>",
      ),
    ).toBe(false);

    // Frameless x64 drop_glue with indirect vtable jmp (`je +1; ret; jmp qword ptr [rax+0x20]`) passes as 0 B.
    const indirectDispatchOk = buildCompliantFixture({
      workDir: NodePath.join(dir, "frameless-indirect-ok"),
      arch: "x64",
      useDropGlueCell: true,
      extraSpecs: [
        {
          symName:
            "core::ptr::drop_glue<enum2$<bibcode_desktop_lib::startup_update_checks_task::async_fn_env$0> >()",
          stackBytes: 0,
          framelessLeaf: true,
          rawCodeBytes: Buffer.from([0x74, 0x01, 0xc3, 0x48, 0xff, 0x60, 0x20]),
        },
      ],
    });
    const indirectReport = await verifyWindowsStackBudget({
      binary: indirectDispatchOk.binaryPath,
      symbolsStore: indirectDispatchOk.symbolsStore,
      arch: "x64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(indirectReport.workerSingle.worstBytes).toBeLessThan(262_144);

    // Frameless x64 drop_glue with direct jcc-rel32 -> over-budget 270KB callee fails closed.
    const calleeSym = "bibcode_server::cold_drop_target";
    const dispatchOver = buildCompliantFixture({
      workDir: NodePath.join(dir, "frameless-dispatch-over"),
      arch: "x64",
      useDropGlueCell: true,
      extraSpecs: [
        {
          symName:
            "core::ptr::drop_glue<enum2$<bibcode_desktop_lib::updates::run_isolated_background_check::async_fn_env$0> >()",
          stackBytes: 0,
          framelessLeaf: true,
          rawCodeBytes: Buffer.alloc(16, 0x90),
        },
        {
          symName: calleeSym,
          stackBytes: 270_000,
          useChkstk: true,
        },
      ],
    });
    const overPe = NodeFS.readFileSync(dispatchOver.binaryPath);
    const overParsed = parsePeImage(overPe);
    const overSymText = NodeFS.readFileSync(dispatchOver.symPath, "utf8");
    const findOverRva = (needle: string): number => {
      for (const line of overSymText.split("\n")) {
        if (line.startsWith("FUNC ") && line.includes(needle)) {
          return Number.parseInt(line.split(" ")[1]!, 16);
        }
      }
      throw new Error(`Missing FUNC ${needle}`);
    };
    const dispRva = findOverRva("run_isolated_background_check");
    const calleeRva = findOverRva(calleeSym);
    const dispOff = overParsed.rvaToFileOffset(dispRva)!;
    // 0f 84 <rel32 to calleeRva> (6B) + c3 (1B) + 48 ff 60 20 (4B) + 5x 90
    overPe[dispOff] = 0x0f;
    overPe[dispOff + 1] = 0x84;
    overPe.writeInt32LE((calleeRva - (dispRva + 6)) | 0, dispOff + 2);
    overPe[dispOff + 6] = 0xc3;
    overPe[dispOff + 7] = 0x48;
    overPe[dispOff + 8] = 0xff;
    overPe[dispOff + 9] = 0x60;
    overPe[dispOff + 10] = 0x20;
    NodeFS.writeFileSync(dispatchOver.binaryPath, overPe);
    await expect(
      verifyWindowsStackBudget({
        binary: dispatchOver.binaryPath,
        symbolsStore: dispatchOver.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({
      code: "WORKER_SINGLE_STACK_EXCEEDED",
      category: "worker-single",
    });

    // Frameless .pdata-less drop_glue that modifies RSP (`sub rsp, 0x20; add rsp, 0x20; ret`) still fails MISSING_PDATA_ENTRY.
    const unsafeFrameless = buildCompliantFixture({
      workDir: NodePath.join(dir, "frameless-unsafe-rsp"),
      arch: "x64",
      useDropGlueCell: true,
      extraSpecs: [
        {
          symName:
            "core::ptr::drop_glue<enum2$<bibcode_desktop_lib::bridge::desktop_bridge_restart_app::async_fn$0::async_block_env$0> >()",
          stackBytes: 0,
          framelessLeaf: true,
          rawCodeBytes: Buffer.from([0x48, 0x83, 0xec, 0x20, 0x48, 0x83, 0xc4, 0x20, 0xc3]),
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: unsafeFrameless.binaryPath,
        symbolsStore: unsafeFrameless.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({
      code: "MISSING_PDATA_ENTRY",
      category: "worker-single",
    });
  });

  it("ignores #[cfg(test)] items, comments, and string literals when extracting desktop commands and rejects conflicting active declarations", () => {
    const baseInventory = extractDesktopCommandInventory(REAL_COMMANDS_DIR);
    expect(baseInventory.sync.size).toBe(32);
    expect(baseInventory.async.size).toBe(43);

    const copyCommandsTree = (targetDir: string): void => {
      NodeFS.mkdirSync(NodePath.join(targetDir, "preview"), { recursive: true });
      NodeFS.copyFileSync(
        NodePath.join(REAL_COMMANDS_DIR, "lib.rs"),
        NodePath.join(targetDir, "lib.rs"),
      );
      NodeFS.copyFileSync(
        NodePath.join(REAL_COMMANDS_DIR, "bridge.rs"),
        NodePath.join(targetDir, "bridge.rs"),
      );
      NodeFS.copyFileSync(
        NodePath.join(REAL_COMMANDS_DIR, "preview", "commands.rs"),
        NodePath.join(targetDir, "preview", "commands.rs"),
      );
    };

    const dirCfgTest = makeTempDir("cmd-inv-cfg-test-");
    copyCommandsTree(dirCfgTest);
    NodeFS.appendFileSync(
      NodePath.join(dirCfgTest, "preview", "commands.rs"),
      [
        "",
        "#[cfg(test)]",
        "#[allow(dead_code)]",
        "mod command_fixtures {",
        "    #[tauri::command]",
        "    fn desktop_preview_create_tab() {}",
        "}",
        "#[cfg(all(unix, test))]",
        "fn test_only_helper() {",
        "    #[tauri::command]",
        "    fn desktop_preview_create_tab() {}",
        "}",
        "#[cfg(test)] mod external_command_tests;",
        "",
      ].join("\n"),
      "utf8",
    );
    const invAfterCfgTest = extractDesktopCommandInventory(dirCfgTest);
    expect(invAfterCfgTest.sync).toEqual(baseInventory.sync);
    expect(invAfterCfgTest.async).toEqual(baseInventory.async);

    const dirLiterals = makeTempDir("cmd-inv-literals-");
    copyCommandsTree(dirLiterals);
    const origLib = NodeFS.readFileSync(NodePath.join(dirLiterals, "lib.rs"), "utf8");
    NodeFS.writeFileSync(
      NodePath.join(dirLiterals, "lib.rs"),
      `const DOC_FAKE: &str = r#"tauri::generate_handler![fake_never_called]"#;\n${origLib}`,
      "utf8",
    );
    NodeFS.appendFileSync(
      NodePath.join(dirLiterals, "preview", "commands.rs"),
      [
        "",
        'const CMD_STR: &str = "#[tauri::command] fn desktop_preview_create_tab() {}";',
        'const CMD_RAW: &str = r#"#[tauri::command] fn desktop_preview_create_tab() {}"#;',
        "// #[tauri::command] fn desktop_preview_create_tab() {}",
        "/* outer comment /* inner comment */ #[tauri::command] fn desktop_preview_create_tab() {} */",
        "",
      ].join("\n"),
      "utf8",
    );
    const invAfterLiterals = extractDesktopCommandInventory(dirLiterals);
    expect(invAfterLiterals.sync).toEqual(baseInventory.sync);
    expect(invAfterLiterals.async).toEqual(baseInventory.async);

    const dirConflict = makeTempDir("cmd-inv-conflict-");
    NodeFS.writeFileSync(
      NodePath.join(dirConflict, "lib.rs"),
      [
        "mod bridge;",
        "pub fn run() {",
        "    let _ = tauri::generate_handler![bridge::desktop_conflict_cmd];",
        "}",
      ].join("\n"),
      "utf8",
    );
    NodeFS.writeFileSync(
      NodePath.join(dirConflict, "bridge.rs"),
      [
        "#[tauri::command]",
        "pub fn desktop_conflict_cmd() {}",
        "",
        "#[tauri::command]",
        "pub async fn desktop_conflict_cmd() {}",
      ].join("\n"),
      "utf8",
    );
    expect(() => extractDesktopCommandInventory(dirConflict)).toThrowError(WindowsStackBudgetError);

    const dirInlineModScope = makeTempDir("cmd-inv-mod-scope-");
    NodeFS.writeFileSync(
      NodePath.join(dirInlineModScope, "lib.rs"),
      [
        "mod bridge;",
        "pub fn run() {",
        "    let _ = tauri::generate_handler![bridge::desktop_scoped_cmd];",
        "}",
      ].join("\n"),
      "utf8",
    );
    NodeFS.writeFileSync(
      NodePath.join(dirInlineModScope, "bridge.rs"),
      [
        "pub mod nested {",
        "    #[tauri::command]",
        "    pub async fn desktop_scoped_cmd() {}",
        "}",
      ].join("\n"),
      "utf8",
    );
    expect(() => extractDesktopCommandInventory(dirInlineModScope)).toThrowError(
      WindowsStackBudgetError,
    );
  });

  it("[R1 | claude #2, codex #3] rejects third-party Cell<hyper::...> from satisfying the mandatory Cell drop anchor", async () => {
    const dir = makeTempDir("r1-cell-ownership-");
    const hyperOnlyCell = buildCompliantFixture({
      workDir: NodePath.join(dir, "hyper-only-cell"),
      arch: "x64",
      omitDefaultWorkerAnchors: true,
      extraSpecs: [
        {
          symName:
            "tokio::runtime::task::raw::poll<core::pin::Pin<alloc::boxed::Box<dyn core::future::future::Future>>, alloc::sync::Arc<bibcode_desktop_lib::Runtime>>",
          stackBytes: 16_384,
        },
        {
          symName: "tokio::runtime::task::raw::shutdown<bibcode_desktop_lib::Task>",
          stackBytes: 8_192,
        },
        {
          symName: "core::ptr::drop_in_place<tokio::runtime::task::core::Cell<hyper::ExampleTask>>",
          stackBytes: 8_192,
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: hyperOnlyCell.binaryPath,
        symbolsStore: hyperOnlyCell.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({
      code: "MISSING_TOKIO_DROP_CELL",
      category: "worker-single",
    });
  });

  it("[R1 | codex #2] enforces worker-single ceiling on drop_in_place/drop_glue of concrete worker futures seen in raw::poll", async () => {
    const dir = makeTempDir("r1-poll-discovered-drop-");
    const mcpOver = buildCompliantFixture({
      workDir: NodePath.join(dir, "mcp-open-over"),
      arch: "x64",
      useDropGlueCell: true,
      extraSpecs: [
        // Listed before raw::poll to prove .sym FUNC order does not hide the drop frame.
        {
          symName:
            "core::ptr::drop_in_place<alloc::boxed::Box<bibcode_server::provider::codex::mcp_status::McpOpenCompletion>>",
          stackBytes: 270_000,
          useChkstk: true,
        },
        {
          symName:
            "tokio::runtime::task::raw::poll<core::pin::Pin<alloc::boxed::Box<bibcode_server::provider::codex::mcp_status::McpOpenCompletion>>, alloc::sync::Arc<bibcode_desktop_lib::Runtime>>",
          stackBytes: 8_192,
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: mcpOver.binaryPath,
        symbolsStore: mcpOver.symbolsStore,
        arch: "x64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({
      code: "WORKER_SINGLE_STACK_EXCEEDED",
      category: "worker-single",
    });

    const mcpUnder = buildCompliantFixture({
      workDir: NodePath.join(dir, "mcp-open-under"),
      arch: "x64",
      useDropGlueCell: true,
      extraSpecs: [
        {
          symName:
            "core::ptr::drop_in_place<alloc::boxed::Box<bibcode_server::provider::codex::mcp_status::McpOpenCompletion>>",
          stackBytes: 16_384,
        },
        {
          symName:
            "tokio::runtime::task::raw::poll<core::pin::Pin<alloc::boxed::Box<bibcode_server::provider::codex::mcp_status::McpOpenCompletion>>, alloc::sync::Arc<bibcode_desktop_lib::Runtime>>",
          stackBytes: 8_192,
        },
      ],
    });
    const underReport = await verifyWindowsStackBudget({
      binary: mcpUnder.binaryPath,
      symbolsStore: mcpUnder.symbolsStore,
      arch: "x64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(underReport.workerSingle.worstBytes).toBeLessThanOrEqual(262_144);
  });

  it("[R1 | codex #6] handles frameless ARM64 drop_glue indirect dispatch symmetrically while failing closed on SP writes or bl", async () => {
    const dir = makeTempDir("r1-arm64-drop-dispatch-");
    const packArm64Insns = (insns: readonly number[]): Buffer => {
      const buf = Buffer.alloc(insns.length * 4);
      insns.forEach((insn, idx) => {
        buf.writeUInt32LE(insn >>> 0, idx * 4);
      });
      return buf;
    };

    // Positive: cbz x0, +8; ret; ldr x8, [x0]; ldr x8, [x8, #0x18]; br x8
    const armIndirectOk = buildCompliantFixture({
      workDir: NodePath.join(dir, "arm64-indirect-ok"),
      arch: "arm64",
      useDropGlueCell: true,
      extraSpecs: [
        {
          symName:
            "core::ptr::drop_glue<enum2$<bibcode_desktop_lib::startup_update_checks_task::async_fn_env$0> >()",
          stackBytes: 0,
          framelessLeaf: true,
          rawCodeBytes: packArm64Insns([
            0xb4000040, // cbz x0, +8
            0xd65f03c0, // ret
            0xf9400008, // ldr x8, [x0]
            0xf9400d08, // ldr x8, [x8, #0x18]
            0xd61f0100, // br x8
          ]),
        },
      ],
    });
    const okReport = await verifyWindowsStackBudget({
      binary: armIndirectOk.binaryPath,
      symbolsStore: armIndirectOk.symbolsStore,
      arch: "arm64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(okReport.workerSingle.worstBytes).toBeLessThan(262_144);

    // Positive over-budget branch follow: b.eq <270KB callee>; br x8 -> WORKER_SINGLE_STACK_EXCEEDED
    const calleeSym = "bibcode_server::arm64_cold_drop_target";
    const armDispatchOver = buildCompliantFixture({
      workDir: NodePath.join(dir, "arm64-dispatch-over"),
      arch: "arm64",
      useDropGlueCell: true,
      extraSpecs: [
        {
          symName:
            "core::ptr::drop_glue<enum2$<bibcode_desktop_lib::updates::run_isolated_background_check::async_fn_env$0> >()",
          stackBytes: 0,
          framelessLeaf: true,
          rawCodeBytes: packArm64Insns([0xd503201f, 0xd61f0100]),
        },
        {
          symName: calleeSym,
          stackBytes: 270_000,
          useChkstk: true,
        },
      ],
    });
    const armOverPe = NodeFS.readFileSync(armDispatchOver.binaryPath);
    const armOverParsed = parsePeImage(armOverPe);
    const armOverSymText = NodeFS.readFileSync(armDispatchOver.symPath, "utf8");
    const findArmRva = (needle: string): number => {
      for (const line of armOverSymText.split("\n")) {
        if (line.startsWith("FUNC ") && line.includes(needle)) {
          return Number.parseInt(line.split(" ")[1]!, 16);
        }
      }
      throw new Error(`Missing FUNC ${needle}`);
    };
    const armDispRva = findArmRva("run_isolated_background_check");
    const armCalleeRva = findArmRva(calleeSym);
    const armDispOff = armOverParsed.rvaToFileOffset(armDispRva)!;
    const deltaInsns = ((armCalleeRva - armDispRva) / 4) | 0;
    armOverPe.writeUInt32LE((0x54000000 | ((deltaInsns & 0x7ffff) << 5)) >>> 0, armDispOff); // b.eq callee
    armOverPe.writeUInt32LE(0xd61f0100, armDispOff + 4); // br x8
    NodeFS.writeFileSync(armDispatchOver.binaryPath, armOverPe);
    await expect(
      verifyWindowsStackBudget({
        binary: armDispatchOver.binaryPath,
        symbolsStore: armDispatchOver.symbolsStore,
        arch: "arm64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({
      code: "WORKER_SINGLE_STACK_EXCEEDED",
      category: "worker-single",
    });

    // Negative: frameless ARM64 drop_glue modifying SP fails closed with MISSING_PDATA_ENTRY
    const armSpModify = buildCompliantFixture({
      workDir: NodePath.join(dir, "arm64-sp-modify"),
      arch: "arm64",
      useDropGlueCell: true,
      extraSpecs: [
        {
          symName:
            "core::ptr::drop_glue<enum2$<bibcode_desktop_lib::bridge::desktop_bridge_restart_app::async_fn$0::async_block_env$0> >()",
          stackBytes: 0,
          framelessLeaf: true,
          rawCodeBytes: packArm64Insns([
            0xd10083ff, // sub sp, sp, #0x20
            0x910083ff, // add sp, sp, #0x20
            0xd65f03c0, // ret
          ]),
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: armSpModify.binaryPath,
        symbolsStore: armSpModify.symbolsStore,
        arch: "arm64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({
      code: "MISSING_PDATA_ENTRY",
      category: "worker-single",
    });

    // Negative: frameless ARM64 drop_glue containing BL fails closed with MISSING_PDATA_ENTRY
    const armBlReject = buildCompliantFixture({
      workDir: NodePath.join(dir, "arm64-bl-reject"),
      arch: "arm64",
      useDropGlueCell: true,
      extraSpecs: [
        {
          symName:
            "core::ptr::drop_glue<enum2$<bibcode_desktop_lib::bridge::desktop_bridge_restart_app::async_fn$0::async_block_env$0> >()",
          stackBytes: 0,
          framelessLeaf: true,
          rawCodeBytes: packArm64Insns([
            0x94000001, // bl +4
            0xd65f03c0, // ret
          ]),
        },
      ],
    });
    await expect(
      verifyWindowsStackBudget({
        binary: armBlReject.binaryPath,
        symbolsStore: armBlReject.symbolsStore,
        arch: "arm64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({
      code: "MISSING_PDATA_ENTRY",
      category: "worker-single",
    });
  });

  it("[R1 | claude #1] skips #[cfg(test)] const unsafe fn and const extern C fn without swallowing subsequent #[tauri::command]", () => {
    const dirConstUnsafe = makeTempDir("r1-const-unsafe-");
    NodeFS.writeFileSync(
      NodePath.join(dirConstUnsafe, "lib.rs"),
      [
        "mod bridge;",
        "pub fn run() {",
        "    let _ = tauri::generate_handler![bridge::desktop_sync_ok, bridge::desktop_after_const_unsafe];",
        "}",
      ].join("\n"),
      "utf8",
    );
    NodeFS.writeFileSync(
      NodePath.join(dirConstUnsafe, "bridge.rs"),
      [
        "#[cfg(test)]",
        "pub const unsafe fn helper() -> usize { 1 }",
        "",
        "#[cfg(test)]",
        'const extern "C" fn ffi_helper() -> usize { 2 }',
        "",
        "#[tauri::command]",
        "pub async fn desktop_after_const_unsafe() {}",
        "",
        "#[tauri::command]",
        "pub fn desktop_sync_ok() {}",
      ].join("\n"),
      "utf8",
    );
    const invConstUnsafe = extractDesktopCommandInventory(dirConstUnsafe);
    expect(invConstUnsafe.async.has("desktop_after_const_unsafe")).toBe(true);
    expect(invConstUnsafe.sync.has("desktop_sync_ok")).toBe(true);
  });

  it("[R1 | codex #5] resolves active inline mod instead of inactive external <name>.rs module file", () => {
    const dirInlineVsExternal = makeTempDir("r1-inline-vs-ext-");
    NodeFS.writeFileSync(
      NodePath.join(dirInlineVsExternal, "lib.rs"),
      [
        "#[cfg(windows)]",
        "mod bridge {",
        "    #[tauri::command]",
        "    pub async fn desktop_bridge_get_app_branding() {}",
        "}",
        "#[cfg(not(windows))]",
        "mod bridge;",
        "#[tauri::command]",
        "pub fn desktop_root_sync() {}",
        "pub fn run() {",
        "    let _ = tauri::generate_handler![desktop_root_sync, bridge::desktop_bridge_get_app_branding];",
        "}",
      ].join("\n"),
      "utf8",
    );
    NodeFS.writeFileSync(
      NodePath.join(dirInlineVsExternal, "bridge.rs"),
      ["#[tauri::command]", "pub fn desktop_bridge_get_app_branding() {}"].join("\n"),
      "utf8",
    );
    const invInlineMod = extractDesktopCommandInventory(dirInlineVsExternal);
    expect(invInlineMod.async.has("desktop_bridge_get_app_branding")).toBe(true);
    expect(invInlineMod.sync.has("desktop_bridge_get_app_branding")).toBe(false);
  });

  it("[R1 | codex #8] scopes inner #![cfg(test)] inside mod fixture_only { ... } to that module block only", () => {
    const baseInventory = extractDesktopCommandInventory(REAL_COMMANDS_DIR);
    const dirInnerCfgMod = makeTempDir("r1-inner-cfg-mod-");
    NodeFS.mkdirSync(NodePath.join(dirInnerCfgMod, "preview"), { recursive: true });
    NodeFS.copyFileSync(
      NodePath.join(REAL_COMMANDS_DIR, "bridge.rs"),
      NodePath.join(dirInnerCfgMod, "bridge.rs"),
    );
    NodeFS.copyFileSync(
      NodePath.join(REAL_COMMANDS_DIR, "preview", "commands.rs"),
      NodePath.join(dirInnerCfgMod, "preview", "commands.rs"),
    );
    const origLib = NodeFS.readFileSync(NodePath.join(REAL_COMMANDS_DIR, "lib.rs"), "utf8");
    NodeFS.writeFileSync(
      NodePath.join(dirInnerCfgMod, "lib.rs"),
      [
        "mod fixture_only {",
        "    #![cfg(test)]",
        "    fn fake_runner() { let _ = tauri::generate_handler![fake_ignored_cmd]; }",
        "}",
        origLib,
      ].join("\n"),
      "utf8",
    );
    const invInnerCfg = extractDesktopCommandInventory(dirInnerCfgMod);
    expect(invInnerCfg.sync).toEqual(baseInventory.sync);
    expect(invInnerCfg.async).toEqual(baseInventory.async);
  });

  it("[R1 | codex #9] excludes items with active #[cfg_attr(windows, cfg(test))] and nested cfg_attr", () => {
    const baseInventory = extractDesktopCommandInventory(REAL_COMMANDS_DIR);
    const dirCfgAttrCfg = makeTempDir("r1-cfg-attr-cfg-");
    NodeFS.mkdirSync(NodePath.join(dirCfgAttrCfg, "preview"), { recursive: true });
    NodeFS.copyFileSync(
      NodePath.join(REAL_COMMANDS_DIR, "lib.rs"),
      NodePath.join(dirCfgAttrCfg, "lib.rs"),
    );
    NodeFS.copyFileSync(
      NodePath.join(REAL_COMMANDS_DIR, "preview", "commands.rs"),
      NodePath.join(dirCfgAttrCfg, "preview", "commands.rs"),
    );
    const origBridge = NodeFS.readFileSync(NodePath.join(REAL_COMMANDS_DIR, "bridge.rs"), "utf8");
    NodeFS.writeFileSync(
      NodePath.join(dirCfgAttrCfg, "bridge.rs"),
      [
        origBridge,
        "",
        "#[cfg_attr(windows, cfg(test))]",
        "#[tauri::command]",
        "fn desktop_bridge_restore_project_data() {}",
        "",
        "#[cfg_attr(windows, cfg_attr(not(unix), cfg(test)))]",
        "#[tauri::command]",
        "fn desktop_bridge_apply_server_exposure() {}",
        "",
      ].join("\n"),
      "utf8",
    );
    const invCfgAttrCfg = extractDesktopCommandInventory(dirCfgAttrCfg);
    expect(invCfgAttrCfg.sync).toEqual(baseInventory.sync);
    expect(invCfgAttrCfg.async).toEqual(baseInventory.async);
  });

  it("[R2 | claude #1, codex #1] rejects Box<hyper::...> and Pin<Box<hyper::...>> Cell anchors while accepting erased dyn Future only with BiBCode worker/command evidence", async () => {
    const dir = makeTempDir("r2-cell-first-arg-");

    for (const [label, cellSym] of [
      [
        "boxed-hyper",
        "core::ptr::drop_in_place<tokio::runtime::task::core::Cell<alloc::boxed::Box<hyper::ExampleTask>, alloc::sync::Arc<tokio::runtime::scheduler::multi_thread::handle::Handle> > >",
      ],
      [
        "pin-boxed-hyper",
        "core::ptr::drop_in_place<tokio::runtime::task::core::Cell<core::pin::Pin<alloc::boxed::Box<hyper::ExampleTask>>, alloc::sync::Arc<tokio::runtime::scheduler::multi_thread::handle::Handle> > >",
      ],
      [
        "second-arg-bibcode",
        "core::ptr::drop_in_place<tokio::runtime::task::core::Cell<hyper::ExampleTask, alloc::sync::Arc<bibcode_desktop_lib::Runtime> > >",
      ],
    ] as const) {
      const fixture = buildCompliantFixture({
        workDir: NodePath.join(dir, label),
        arch: "x64",
        omitDefaultWorkerAnchors: true,
        extraSpecs: [
          {
            symName:
              "tokio::runtime::task::raw::poll<core::pin::Pin<alloc::boxed::Box<dyn core::future::future::Future>>, alloc::sync::Arc<bibcode_desktop_lib::Runtime>>",
            stackBytes: 16_384,
          },
          {
            symName: "tokio::runtime::task::raw::shutdown<bibcode_desktop_lib::Task>",
            stackBytes: 8_192,
          },
          {
            symName: cellSym,
            stackBytes: 8_192,
          },
        ],
      });
      await expect(
        verifyWindowsStackBudget({
          binary: fixture.binaryPath,
          symbolsStore: fixture.symbolsStore,
          arch: "x64",
          commandsDir: REAL_COMMANDS_DIR,
        }),
      ).rejects.toMatchObject({
        code: "MISSING_TOKIO_DROP_CELL",
        category: "worker-single",
      });
    }

    const erasedDynFixture = buildCompliantFixture({
      workDir: NodePath.join(dir, "erased-dyn-cell"),
      arch: "x64",
      omitDefaultWorkerAnchors: true,
      extraSpecs: [
        {
          symName:
            "tokio::runtime::task::raw::poll<core::pin::Pin<alloc::boxed::Box<dyn core::future::future::Future>>, alloc::sync::Arc<tokio::runtime::scheduler::current_thread::Handle>>",
          stackBytes: 16_384,
        },
        {
          symName: "tokio::runtime::task::raw::shutdown<bibcode_desktop_lib::Task>",
          stackBytes: 8_192,
        },
        {
          symName:
            "core::ptr::drop_glue<tokio::runtime::task::core::Cell<core::pin::Pin<alloc::boxed::Box<dyn core::future::future::Future>>, alloc::sync::Arc<tokio::runtime::scheduler::current_thread::Handle> > >",
          stackBytes: 8_192,
        },
      ],
    });
    const erasedReport = await verifyWindowsStackBudget({
      binary: erasedDynFixture.binaryPath,
      symbolsStore: erasedDynFixture.symbolsStore,
      arch: "x64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(erasedReport.asyncCommandsCovered).toBe(43);
  });

  it("[R2 | codex #2] resolves active #[path]/#[cfg_attr(..., path = ...)] external mods and fails closed on unknown or missing mod paths", () => {
    const dir = makeTempDir("r2-mod-path-attr-");
    NodeFS.writeFileSync(
      NodePath.join(dir, "lib.rs"),
      [
        '#[cfg_attr(windows, path = "windows_bridge.rs")]',
        "mod bridge;",
        "#[tauri::command]",
        "pub fn desktop_root_sync() {}",
        "pub fn run() {",
        "    let _ = tauri::generate_handler![desktop_root_sync, bridge::cmd];",
        "}",
      ].join("\n"),
      "utf8",
    );
    NodeFS.writeFileSync(
      NodePath.join(dir, "windows_bridge.rs"),
      ["#[tauri::command]", "pub async fn cmd() {}"].join("\n"),
      "utf8",
    );
    NodeFS.writeFileSync(
      NodePath.join(dir, "bridge.rs"),
      ["#[tauri::command]", "pub fn cmd() {}"].join("\n"),
      "utf8",
    );
    const inv = extractDesktopCommandInventory(dir);
    expect(inv.async.has("cmd")).toBe(true);
    expect(inv.sync.has("cmd")).toBe(false);
    expect(inv.sync.has("desktop_root_sync")).toBe(true);

    const dirUnknown = makeTempDir("r2-mod-path-unknown-");
    NodeFS.writeFileSync(
      NodePath.join(dirUnknown, "lib.rs"),
      [
        '#[cfg_attr(custom_target_flag, path = "windows_bridge.rs")]',
        "mod bridge;",
        "#[tauri::command]",
        "pub fn desktop_root_sync() {}",
        "pub fn run() {",
        "    let _ = tauri::generate_handler![desktop_root_sync, bridge::cmd];",
        "}",
      ].join("\n"),
      "utf8",
    );
    NodeFS.writeFileSync(
      NodePath.join(dirUnknown, "windows_bridge.rs"),
      ["#[tauri::command]", "pub async fn cmd() {}"].join("\n"),
      "utf8",
    );
    NodeFS.writeFileSync(
      NodePath.join(dirUnknown, "bridge.rs"),
      ["#[tauri::command]", "pub fn cmd() {}"].join("\n"),
      "utf8",
    );
    expect(() => extractDesktopCommandInventory(dirUnknown)).toThrowError(
      expect.objectContaining({ code: "COMMAND_INVENTORY_PARSE_ERROR" }),
    );

    const dirMissing = makeTempDir("r2-mod-path-missing-");
    NodeFS.writeFileSync(
      NodePath.join(dirMissing, "lib.rs"),
      [
        '#[cfg_attr(windows, path = "missing_windows_bridge.rs")]',
        "mod bridge;",
        "#[tauri::command]",
        "pub fn desktop_root_sync() {}",
        "pub fn run() {",
        "    let _ = tauri::generate_handler![desktop_root_sync, bridge::cmd];",
        "}",
      ].join("\n"),
      "utf8",
    );
    NodeFS.writeFileSync(
      NodePath.join(dirMissing, "bridge.rs"),
      ["#[tauri::command]", "pub fn cmd() {}"].join("\n"),
      "utf8",
    );
    expect(() => extractDesktopCommandInventory(dirMissing)).toThrowError(
      expect.objectContaining({ code: "COMMAND_INVENTORY_PARSE_ERROR" }),
    );

    const dirInlinePath = makeTempDir("r2-mod-path-inline-");
    NodeFS.writeFileSync(
      NodePath.join(dirInlinePath, "lib.rs"),
      [
        '#[path = "windows_bridge.rs"]',
        "mod bridge {",
        "    #[tauri::command]",
        "    pub async fn cmd() {}",
        "}",
        "#[tauri::command]",
        "pub fn desktop_root_sync() {}",
        "pub fn run() {",
        "    let _ = tauri::generate_handler![desktop_root_sync, bridge::cmd];",
        "}",
      ].join("\n"),
      "utf8",
    );
    expect(() => extractDesktopCommandInventory(dirInlinePath)).toThrowError(
      expect.objectContaining({ code: "COMMAND_INVENTORY_PARSE_ERROR" }),
    );
  });

  it("verifies frameless ARM64 Stage<BlockingTask<...>> drop_glue containing dmb ishld and follows its direct Arc::drop_slow tail target", async () => {
    const dir = makeTempDir("arm64-arc-drop-dmb-");
    const packArm64 = (words: readonly number[]): Buffer => {
      const buf = Buffer.alloc(words.length * 4);
      for (let i = 0; i < words.length; i += 1) {
        buf.writeUInt32LE(words[i]! >>> 0, i * 4);
      }
      return buf;
    };
    const dropGlueName =
      "core::ptr::drop_glue<enum2$<tokio::runtime::task::core::Stage<tokio::runtime::blocking::task::BlockingTask<bibcode_server::production::connect_mcp::impl$5::read_secret::async_fn$0::closure_env$0> > > >()";

    const buildArcDropFixture = (subDir: string, dropSlowStackBytes: number, badWord?: number) => {
      const fixture = buildCompliantFixture({
        workDir: NodePath.join(dir, subDir),
        arch: "arm64",
        useDropGlueCell: true,
        extraSpecs: [
          {
            symName: dropGlueName,
            stackBytes: 0,
            framelessLeaf: true,
            // Placeholder 36 bytes (9 ARM64 instructions), patched below with real relative branch to Arc::drop_slow
            rawCodeBytes: packArm64([
              0xd503201f, 0xd503201f, 0xd503201f, 0xd503201f, 0xd503201f, 0xd503201f, 0xd503201f,
              0xd503201f, 0xd503201f,
            ]),
          },
          {
            symName: "alloc::sync::Arc<std::path::PathBuf>::drop_slow()",
            stackBytes: dropSlowStackBytes,
          },
        ],
      });
      const symText = NodeFS.readFileSync(fixture.symPath, "utf8");
      const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const glueMatch = new RegExp(
        `^FUNC ([0-9a-f]+) [0-9a-f]+ 0 ${escapeRegExp(dropGlueName)}$`,
        "m",
      ).exec(symText);
      const slowMatch =
        /^FUNC ([0-9a-f]+) [0-9a-f]+ 0 alloc::sync::Arc<std::path::PathBuf>::drop_slow\(\)$/m.exec(
          symText,
        );
      expect(glueMatch).not.toBeNull();
      expect(slowMatch).not.toBeNull();
      const glueRva = Number.parseInt(glueMatch![1]!, 16);
      const slowRva = Number.parseInt(slowMatch![1]!, 16);
      const peBytes = Buffer.from(NodeFS.readFileSync(fixture.binaryPath));
      const fileOff = parsePeImage(peBytes).rvaToFileOffset(glueRva)!;
      const deltaToSlow = (slowRva - (glueRva + 24)) / 4;
      const insns = [
        0xc85f7c08, // ldxr x8, [x0]
        0xf1000508, // subs x8, x8, #1
        0xc809fc08, // stlxr w9, x8, [x0]
        0x35ffffa9, // cbnz w9, -12
        0x54000081, // b.ne +16 (ret)
        badWord ?? 0xd50339bf, // dmb ishld (or injected invalid word)
        (0x14000000 | (deltaToSlow & 0x03ffffff)) >>> 0, // b Arc::drop_slow
        0xd61f0020, // br x1 (JoinError dyn Drop vtable tail call)
        0xd65f03c0, // ret
      ];
      packArm64(insns).copy(peBytes, fileOff);
      NodeFS.writeFileSync(fixture.binaryPath, peBytes);
      return fixture;
    };

    // 1. Passes when Arc::drop_slow fits within the worker-single budget
    const okFixture = buildArcDropFixture("ok", 4_096);
    const report = await verifyWindowsStackBudget({
      binary: okFixture.binaryPath,
      symbolsStore: okFixture.symbolsStore,
      arch: "arm64",
      commandsDir: REAL_COMMANDS_DIR,
    });
    expect(report.arch).toBe("arm64");

    // 2. Fails with WORKER_SINGLE_STACK_EXCEEDED when Arc::drop_slow breaches 262,144 B (proving tail target is measured!)
    const overFixture = buildArcDropFixture("over", 300_000);
    await expect(
      verifyWindowsStackBudget({
        binary: overFixture.binaryPath,
        symbolsStore: overFixture.symbolsStore,
        arch: "arm64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({
      code: "WORKER_SINGLE_STACK_EXCEEDED",
      category: "worker-single",
    });

    // 3. Still fails closed with MISSING_PDATA_ENTRY when a non-barrier system op (tcommit) replaces dmb ishld
    const badSysFixture = buildArcDropFixture("bad-sys", 4_096, 0xd503307f);
    await expect(
      verifyWindowsStackBudget({
        binary: badSysFixture.binaryPath,
        symbolsStore: badSysFixture.symbolsStore,
        arch: "arm64",
        commandsDir: REAL_COMMANDS_DIR,
      }),
    ).rejects.toMatchObject({
      code: "MISSING_PDATA_ENTRY",
      category: "worker-single",
    });
  });
});
