#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off - Zero-dependency standalone PE stack verifier using Node built-ins only.
// @effect-diagnostics globalConsole:off - The CLI writes diagnostic errors to stderr.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeStringDecoder from "node:string_decoder";
import * as NodeURL from "node:url";

import {
  type ParsedPeImage,
  type PeArchitecture,
  type PeFunctionStackMeasurement,
  PeStackDecodeError,
  decodeX64Instruction,
  findCoveringPdataCandidate,
  isVerifiedFramelessLeaf,
  measurePeFunctionStackBytes,
  parsePeImage,
  resolveVerifiedFramelessTailTargets,
} from "./lib/windows-pe-stack.ts";

export const UI_STACK_BUDGET_BYTES = 262_144;
export const WORKER_SINGLE_STACK_BUDGET_BYTES = 262_144;
export const WORKER_PAIR_STACK_BUDGET_BYTES = 524_288;
export const EXPECTED_WINDOWS_STACK_RESERVE_BYTES = 8_388_608n;

const DEFAULT_COMMANDS_DIR = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "..",
  "apps",
  "desktop",
  "src-tauri",
  "src",
);

export class WindowsStackBudgetError extends Error {
  readonly code: string;
  readonly arch: string;
  readonly category: string;
  readonly symbolName: string | undefined;
  readonly measuredBytes: number | bigint | undefined;
  readonly budgetBytes: number | bigint | undefined;

  constructor(options: {
    readonly code: string;
    readonly message: string;
    readonly arch: string;
    readonly category: string;
    readonly symbolName?: string | undefined;
    readonly measuredBytes?: number | bigint | undefined;
    readonly budgetBytes?: number | bigint | undefined;
    readonly cause?: unknown;
  }) {
    super(options.message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "WindowsStackBudgetError";
    this.code = options.code;
    this.arch = options.arch;
    this.category = options.category;
    this.symbolName = options.symbolName;
    this.measuredBytes = options.measuredBytes;
    this.budgetBytes = options.budgetBytes;
  }
}

export interface VerifyWindowsStackBudgetInput {
  readonly binary: string;
  readonly symbolsStore: string | undefined;
  readonly sym: string | undefined;
  readonly arch: PeArchitecture;
  readonly commandsDir: string;
}

export interface DesktopCommandInventory {
  readonly sync: ReadonlySet<string>;
  readonly async: ReadonlySet<string>;
}

export interface SymModuleHeader {
  readonly os: string;
  readonly archToken: string;
  readonly arch: PeArchitecture;
  readonly debugId: string;
  readonly moduleName: string;
}

export interface SymFuncRecord {
  readonly rva: number;
  readonly size: number;
  readonly name: string;
}

export interface SymPublicRecord {
  readonly rva: number;
  readonly name: string;
}

export interface SymInlineRecord {
  readonly originId: number;
  readonly inlineDepth: number;
  readonly name: string | undefined;
  readonly rva: number;
  readonly size: number;
  readonly parentFuncRva: number;
  readonly parentFuncName: string;
}

export interface IndexedSymSymbols {
  readonly module: SymModuleHeader;
  readonly chkstkRvas: ReadonlySet<number>;
  readonly funcs: readonly SymFuncRecord[];
  readonly publics: readonly SymPublicRecord[];
  readonly inlineOrigins: ReadonlyMap<number, string>;
  readonly inlines: readonly SymInlineRecord[];
}

export interface WindowsStackBudgetReport {
  readonly arch: PeArchitecture;
  readonly binaryPath: string;
  readonly matchedSymPath: string;
  readonly debugId: string;
  readonly pdbName: string;
  readonly sizeOfStackReserve: bigint;
  readonly syncCommandsCovered: number;
  readonly asyncCommandsCovered: number;
  readonly uiIpc: {
    readonly dispatcherSymbol: string;
    readonly worstCommand: string;
    readonly totalBytes: number;
    readonly budgetBytes: number;
  };
  readonly uiStartup: {
    readonly totalBytes: number;
    readonly budgetBytes: number;
  };
  readonly uiExit: {
    readonly totalBytes: number;
    readonly budgetBytes: number;
  };
  readonly workerSingle: {
    readonly worstSymbol: string;
    readonly worstBytes: number;
    readonly budgetBytes: number;
  };
  readonly workerPair: {
    readonly pollSymbol: string;
    readonly bodySymbol: string;
    readonly worstBytes: number;
    readonly budgetBytes: number;
  };
}

export function normalizeWindowsArchToken(token: string): PeArchitecture {
  const normalized = token.trim().toLowerCase();
  if (normalized === "x64" || normalized === "x86_64" || normalized === "amd64") {
    return "x64";
  }
  if (normalized === "arm64" || normalized === "aarch64") {
    return "arm64";
  }
  throw new WindowsStackBudgetError({
    code: "INVALID_ARCH",
    arch: token,
    category: "arch",
    message: `Unsupported Windows target architecture token: ${JSON.stringify(token)}`,
  });
}

export function parseVerifyWindowsStackArgs(
  argv: readonly string[],
): VerifyWindowsStackBudgetInput {
  let binary: string | undefined;
  let symbolsStore: string | undefined;
  let sym: string | undefined;
  let archRaw: string | undefined;
  let commandsDir = DEFAULT_COMMANDS_DIR;

  const takeValue = (index: number, flag: string): string => {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new WindowsStackBudgetError({
        code: "INVALID_ARGS",
        arch: archRaw ?? "unknown",
        category: "args",
        message: `Missing value for CLI flag ${flag}`,
      });
    }
    return value;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    switch (arg) {
      case "--binary":
        binary = takeValue(i, arg);
        i += 1;
        break;
      case "--symbols-store":
        symbolsStore = takeValue(i, arg);
        i += 1;
        break;
      case "--sym":
        sym = takeValue(i, arg);
        i += 1;
        break;
      case "--arch":
        archRaw = takeValue(i, arg);
        i += 1;
        break;
      case "--commands-dir":
        commandsDir = takeValue(i, arg);
        i += 1;
        break;
      default:
        throw new WindowsStackBudgetError({
          code: "INVALID_ARGS",
          arch: archRaw ?? "unknown",
          category: "args",
          message: `Unknown CLI argument: ${arg}`,
        });
    }
  }

  if (!binary || !archRaw || (!symbolsStore && !sym)) {
    throw new WindowsStackBudgetError({
      code: "INVALID_ARGS",
      arch: archRaw ?? "unknown",
      category: "args",
      message:
        "Required flags: --binary <path> --arch <x64|arm64> and either --symbols-store <dir> or --sym <path>",
    });
  }

  return {
    binary,
    symbolsStore,
    sym,
    arch: normalizeWindowsArchToken(archRaw),
    commandsDir,
  };
}

function stripRustComments(source: string): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      const nl = source.indexOf("\n", i + 2);
      if (nl < 0) {
        break;
      }
      out += "\n";
      i = nl + 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < source.length && depth > 0) {
        if (source[i] === "/" && source[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (source[i] === "*" && source[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          if (source[i] === "\n") {
            out += "\n";
          }
          i += 1;
        }
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function extractBalancedBrackets(source: string, openIndex: number): string {
  let depth = 0;
  for (let i = openIndex; i < source.length; i += 1) {
    const ch = source[i]!;
    if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      depth -= 1;
      if (depth === 0) {
        return source.slice(openIndex + 1, i);
      }
    }
  }
  throw new WindowsStackBudgetError({
    code: "COMMAND_INVENTORY_PARSE_ERROR",
    arch: "all",
    category: "inventory",
    message: "Unterminated tauri::generate_handler![...] block in lib.rs",
  });
}

function parseModuleCommandAsyncMap(source: string): ReadonlyMap<string, boolean> {
  const cleaned = stripRustComments(source);
  const commands = new Map<string, boolean>();
  const attrPattern = /#\[tauri::command(?:\(([^)]*)\))?\]/g;
  for (const match of cleaned.matchAll(attrPattern)) {
    const attrArgs = match[1] ?? "";
    const afterAttr = cleaned.slice((match.index ?? 0) + match[0].length);
    const declMatch = afterAttr.match(
      /^(?:\s*#\[[^\]]*\])*\s*(?:pub(?:\s*\([^)]*\))?\s+)?(?:unsafe\s+)?(async\s+)?fn\s+([A-Za-z0-9_]+)/,
    );
    if (!declMatch) {
      continue;
    }
    const isAsync = Boolean(declMatch[1]) || /\basync\b/.test(attrArgs);
    const fnName = declMatch[2]!;
    commands.set(fnName, isAsync);
  }
  return commands;
}

function resolveRustModuleFile(commandsDir: string, moduleSegments: readonly string[]): string {
  if (moduleSegments.length === 0) {
    return NodePath.join(commandsDir, "lib.rs");
  }
  const directRs = NodePath.join(
    commandsDir,
    ...moduleSegments.slice(0, -1),
    `${moduleSegments.at(-1)!}.rs`,
  );
  if (NodeFS.existsSync(directRs)) {
    return directRs;
  }
  return NodePath.join(commandsDir, ...moduleSegments, "mod.rs");
}

function splitTopLevelCfgArgs(body: string): string[] {
  const args: string[] = [];
  let depth = 0;
  let inQuotes = false;
  let current = "";
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (ch === '"' && body[i - 1] !== "\\") {
      inQuotes = !inQuotes;
      current += ch;
      continue;
    }
    if (!inQuotes) {
      if (ch === "(") {
        depth += 1;
        current += ch;
        continue;
      }
      if (ch === ")") {
        depth -= 1;
        if (depth < 0) {
          throw new WindowsStackBudgetError({
            code: "COMMAND_INVENTORY_PARSE_ERROR",
            arch: "all",
            category: "inventory",
            message: `Unbalanced parentheses in #[cfg(...)] expression: ${body}`,
          });
        }
        current += ch;
        continue;
      }
      if (ch === "," && depth === 0) {
        if (current.trim().length > 0) {
          args.push(current.trim());
        }
        current = "";
        continue;
      }
    }
    current += ch;
  }
  if (inQuotes || depth !== 0) {
    throw new WindowsStackBudgetError({
      code: "COMMAND_INVENTORY_PARSE_ERROR",
      arch: "all",
      category: "inventory",
      message: `Unterminated #[cfg(...)] expression: ${body}`,
    });
  }
  if (current.trim().length > 0) {
    args.push(current.trim());
  }
  return args;
}

function unwrapCfgCombinator(expr: string, name: "all" | "any" | "not"): string | undefined {
  const prefixMatch = expr.match(new RegExp(`^${name}\\s*\\(`));
  if (!prefixMatch || !expr.endsWith(")")) {
    return undefined;
  }
  const openIndex = expr.indexOf("(");
  let depth = 0;
  let inQuotes = false;
  for (let i = openIndex; i < expr.length; i += 1) {
    const ch = expr[i]!;
    if (ch === '"' && expr[i - 1] !== "\\") {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes) {
      if (ch === "(") {
        depth += 1;
      } else if (ch === ")") {
        depth -= 1;
        if (depth === 0) {
          return i === expr.length - 1 ? expr.slice(openIndex + 1, i) : undefined;
        }
      }
    }
  }
  return undefined;
}

function evalShippedWindowsCfgPredicate(rawExpr: string): boolean {
  const expr = rawExpr.trim();
  if (expr.length === 0) {
    throw new WindowsStackBudgetError({
      code: "COMMAND_INVENTORY_PARSE_ERROR",
      arch: "all",
      category: "inventory",
      message: "Empty #[cfg(...)] predicate in tauri::generate_handler!",
    });
  }

  const allInner = unwrapCfgCombinator(expr, "all");
  if (allInner !== undefined) {
    const args = splitTopLevelCfgArgs(allInner);
    // Empty all() evaluates to true per Rust conditional compilation rules.
    const results = args.map((arg) => evalShippedWindowsCfgPredicate(arg));
    return results.every(Boolean);
  }

  const anyInner = unwrapCfgCombinator(expr, "any");
  if (anyInner !== undefined) {
    const args = splitTopLevelCfgArgs(anyInner);
    // Empty any() evaluates to false per Rust conditional compilation rules.
    const results = args.map((arg) => evalShippedWindowsCfgPredicate(arg));
    return results.some(Boolean);
  }

  const notInner = unwrapCfgCombinator(expr, "not");
  if (notInner !== undefined) {
    const args = splitTopLevelCfgArgs(notInner);
    if (args.length !== 1) {
      throw new WindowsStackBudgetError({
        code: "COMMAND_INVENTORY_PARSE_ERROR",
        arch: "all",
        category: "inventory",
        message: `Invalid #[cfg(not(...))] arity (${args.length}) in tauri::generate_handler!`,
      });
    }
    return !evalShippedWindowsCfgPredicate(args[0]!);
  }

  const normalized = expr.replace(/\s*=\s*/g, " = ");
  switch (normalized) {
    case "windows":
    case 'target_os = "windows"':
      return true;
    case "test":
    case "unix":
    case 'target_os = "linux"':
    case 'target_os = "macos"':
    case 'feature = "desktop-e2e"':
      return false;
    default:
      throw new WindowsStackBudgetError({
        code: "COMMAND_INVENTORY_PARSE_ERROR",
        arch: "all",
        category: "inventory",
        message: `Unrecognized #[cfg(${expr})] predicate in tauri::generate_handler!`,
      });
  }
}

function shouldIncludeHandlerItemForShippedWindows(rawItem: string): {
  readonly include: boolean;
  readonly commandPath: string;
} {
  let cursor = 0;
  const attrs: string[] = [];
  while (cursor < rawItem.length) {
    while (cursor < rawItem.length && /\s/.test(rawItem[cursor]!)) {
      cursor += 1;
    }
    if (!rawItem.startsWith("#[", cursor)) {
      break;
    }
    const body = extractBalancedBrackets(rawItem, cursor + 1);
    attrs.push(body.trim());
    cursor += body.length + 3; // "#[" + body + "]"
  }

  let include = true;
  for (const attr of attrs) {
    if (attr.startsWith("cfg_attr")) {
      throw new WindowsStackBudgetError({
        code: "COMMAND_INVENTORY_PARSE_ERROR",
        arch: "all",
        category: "inventory",
        message: `Unsupported #[${attr}] attribute in tauri::generate_handler!`,
      });
    }
    const cfgMatch = attr.match(/^cfg\s*\(([\s\S]*)\)$/);
    if (cfgMatch) {
      if (!evalShippedWindowsCfgPredicate(cfgMatch[1]!)) {
        include = false;
      }
    } else if (/^cfg\b/.test(attr)) {
      throw new WindowsStackBudgetError({
        code: "COMMAND_INVENTORY_PARSE_ERROR",
        arch: "all",
        category: "inventory",
        message: `Malformed #[${attr}] attribute in tauri::generate_handler!`,
      });
    }
  }

  return {
    include,
    commandPath: rawItem.slice(cursor).trim(),
  };
}

export function extractDesktopCommandInventory(commandsDir: string): DesktopCommandInventory {
  const libRsPath = NodePath.join(commandsDir, "lib.rs");
  if (!NodeFS.existsSync(libRsPath)) {
    throw new WindowsStackBudgetError({
      code: "MISSING_COMMANDS_DIR",
      arch: "all",
      category: "inventory",
      message: `Missing lib.rs in desktop commands directory: ${commandsDir}`,
    });
  }

  const libSource = stripRustComments(NodeFS.readFileSync(libRsPath, "utf8"));
  const macroToken = "tauri::generate_handler![";
  const macroIndex = libSource.indexOf(macroToken);
  if (macroIndex < 0) {
    throw new WindowsStackBudgetError({
      code: "COMMAND_INVENTORY_PARSE_ERROR",
      arch: "all",
      category: "inventory",
      message: `Could not locate tauri::generate_handler![...] in ${libRsPath}`,
    });
  }

  const handlerBody = extractBalancedBrackets(libSource, macroIndex + macroToken.length - 1);
  const items: string[] = [];
  let bracketDepth = 0;
  let current = "";
  for (const ch of handlerBody) {
    if (ch === "[" || ch === "(") {
      bracketDepth += 1;
      current += ch;
    } else if (ch === "]" || ch === ")") {
      bracketDepth -= 1;
      current += ch;
    } else if (ch === "," && bracketDepth === 0) {
      if (current.trim().length > 0) {
        items.push(current.trim());
      }
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim().length > 0) {
    items.push(current.trim());
  }

  const moduleCache = new Map<string, ReadonlyMap<string, boolean>>();
  const loadModuleCommands = (filePath: string): ReadonlyMap<string, boolean> => {
    let cached = moduleCache.get(filePath);
    if (cached) {
      return cached;
    }
    if (!NodeFS.existsSync(filePath)) {
      throw new WindowsStackBudgetError({
        code: "COMMAND_INVENTORY_PARSE_ERROR",
        arch: "all",
        category: "inventory",
        message: `Missing Rust module file referenced by generate_handler!: ${filePath}`,
      });
    }
    cached = parseModuleCommandAsyncMap(NodeFS.readFileSync(filePath, "utf8"));
    moduleCache.set(filePath, cached);
    return cached;
  };

  const sync = new Set<string>();
  const async = new Set<string>();

  for (const rawItem of items) {
    const { include, commandPath } = shouldIncludeHandlerItemForShippedWindows(rawItem);
    if (!include || commandPath.length === 0) {
      continue;
    }
    const parts = commandPath
      .split("::")
      .map((part) => part.trim())
      .filter(Boolean);
    const cmdName = parts.at(-1);
    if (!cmdName) {
      continue;
    }
    const modulePath = resolveRustModuleFile(commandsDir, parts.slice(0, -1));
    const moduleMap = loadModuleCommands(modulePath);
    const isAsync = moduleMap.get(cmdName);
    if (isAsync === undefined) {
      throw new WindowsStackBudgetError({
        code: "COMMAND_DEFINITION_NOT_FOUND",
        arch: "all",
        category: "inventory",
        symbolName: commandPath,
        message: `Command ${commandPath} registered in generate_handler! has no #[tauri::command] definition in ${modulePath}`,
      });
    }
    if (isAsync) {
      async.add(cmdName);
    } else {
      sync.add(cmdName);
    }
  }

  if (sync.size === 0 || async.size === 0) {
    throw new WindowsStackBudgetError({
      code: "EMPTY_COMMAND_INVENTORY",
      arch: "all",
      category: "inventory",
      message: `Desktop command inventory must include both sync and async commands (got sync=${sync.size}, async=${async.size})`,
    });
  }

  return { sync, async };
}

export function resolveMatchingSymPath(
  image: ParsedPeImage,
  symbolsStore: string | undefined,
  explicitSymPath?: string,
): string {
  if (!image.codeView) {
    throw new WindowsStackBudgetError({
      code: "MISSING_CODEVIEW_RSDS",
      arch: image.arch,
      category: "identity",
      message: `PE image (${image.arch}) lacks a CodeView RSDS debug directory entry`,
    });
  }
  if (explicitSymPath !== undefined) {
    if (!NodeFS.existsSync(explicitSymPath)) {
      throw new WindowsStackBudgetError({
        code: "MISSING_MATCHING_SYM",
        arch: image.arch,
        category: "identity",
        message: `Explicit .sym file does not exist: ${explicitSymPath}`,
      });
    }
    return explicitSymPath;
  }
  if (!symbolsStore) {
    throw new WindowsStackBudgetError({
      code: "MISSING_SYMBOLS_STORE",
      arch: image.arch,
      category: "identity",
      message: "Missing --symbols-store directory for CodeView .sym resolution",
    });
  }
  const pdbStem = image.codeView.pdbName.replace(/\.pdb$/i, "");
  const candidate = NodePath.join(
    symbolsStore,
    image.codeView.pdbName,
    image.codeView.debugId,
    `${pdbStem}.sym`,
  );
  if (!NodeFS.existsSync(candidate)) {
    throw new WindowsStackBudgetError({
      code: "MISSING_MATCHING_SYM",
      arch: image.arch,
      category: "identity",
      message: `Missing CodeView-matched .sym file for ${image.arch} PDB ${image.codeView.pdbName} (${image.codeView.debugId}): ${candidate}`,
    });
  }
  return candidate;
}

function splitWhitespaceLimit(line: string, count: number): string[] {
  const tokens: string[] = [];
  let cursor = 0;
  while (cursor < line.length && tokens.length < count) {
    while (cursor < line.length && line[cursor] === " ") {
      cursor += 1;
    }
    if (cursor >= line.length) {
      break;
    }
    if (tokens.length === count - 1) {
      tokens.push(line.slice(cursor));
      break;
    }
    const nextSpace = line.indexOf(" ", cursor);
    if (nextSpace < 0) {
      tokens.push(line.slice(cursor));
      break;
    }
    tokens.push(line.slice(cursor, nextSpace));
    cursor = nextSpace + 1;
  }
  return tokens;
}

function isChkstkSymbolName(name: string): boolean {
  const base = stripTrailingParens(name.trim());
  return base === "__chkstk" || base === "_chkstk";
}

function isRelevantPublicSymbol(name: string): boolean {
  return (
    name.includes("bibcode_desktop_lib::") ||
    name.includes("bibcode_server::") ||
    name.includes("__cmd__") ||
    name.includes("desktop_") ||
    name.includes("tauri::async_runtime::") ||
    name.includes("InvokeResolver") ||
    name.includes("box_desktop_command") ||
    name.startsWith("tokio::runtime::task::raw::") ||
    name.includes("drop_in_place<tokio::runtime::task::core::Cell<") ||
    (name.includes("drop_glue<") && name.includes("tokio::runtime::task::core::Cell<")) ||
    name.includes("setup_desktop_app") ||
    name.includes("handle_desktop_run_event") ||
    name.includes("prepare_desktop_runtime_for_exit") ||
    name.includes("startup_")
  );
}

export async function indexSymFunctionsStream(
  symPath: string,
  options?: {
    readonly highWaterMark?: number;
    readonly isRelevantInlineOrigin?: (name: string) => boolean;
  },
): Promise<IndexedSymSymbols> {
  if (!NodeFS.existsSync(symPath)) {
    throw new WindowsStackBudgetError({
      code: "MISSING_SYM_FILE",
      arch: "unknown",
      category: "identity",
      message: `Symbol file does not exist: ${symPath}`,
    });
  }

  let moduleHeader: SymModuleHeader | undefined;
  const chkstkRvas = new Set<number>();
  const funcs: SymFuncRecord[] = [];
  const publics: SymPublicRecord[] = [];
  const inlineOrigins = new Map<number, string>();
  const droppedOriginIds = new Set<number>();
  const pendingInlines: {
    readonly originId: number;
    readonly inlineDepth: number;
    readonly rva: number;
    readonly size: number;
    readonly parentFuncRva: number;
    readonly parentFuncName: string;
  }[] = [];
  const inlines: SymInlineRecord[] = [];
  let currentFunc: SymFuncRecord | undefined;

  const processLine = (rawLine: string): void => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.length === 0) {
      return;
    }

    if (line.startsWith("FUNC ")) {
      const hasM = line.startsWith("FUNC m ");
      const parts = splitWhitespaceLimit(line, hasM ? 6 : 5);
      const offset = hasM ? 1 : 0;
      if (parts.length < 5 + offset) {
        return;
      }
      const rva = Number.parseInt(parts[1 + offset]!, 16);
      const size = Number.parseInt(parts[2 + offset]!, 16);
      const name = parts[4 + offset]!;
      const rec: SymFuncRecord = { rva, size, name };
      funcs.push(rec);
      currentFunc = rec;
      if (Number.isFinite(rva) && isChkstkSymbolName(name)) {
        chkstkRvas.add(rva);
      }
      return;
    }

    if (line.startsWith("INLINE ")) {
      if (!currentFunc) {
        return;
      }
      const parts = line.split(" ");
      if (parts.length < 7) {
        return;
      }
      const inlineDepth = Number.parseInt(parts[1]!, 10);
      if (!Number.isFinite(inlineDepth) || inlineDepth < 0) {
        return;
      }
      const originId = Number.parseInt(parts[4]!, 10);
      if (!Number.isFinite(originId)) {
        return;
      }
      if (options?.isRelevantInlineOrigin && droppedOriginIds.has(originId)) {
        return;
      }
      const hasOrigin = inlineOrigins.has(originId);
      const inlineName = inlineOrigins.get(originId);
      for (let i = 5; i + 1 < parts.length; i += 2) {
        const rva = Number.parseInt(parts[i]!, 16);
        const size = Number.parseInt(parts[i + 1]!, 16);
        if (!Number.isFinite(rva)) {
          continue;
        }
        const recSize = Number.isFinite(size) ? size : 0;
        if (hasOrigin) {
          inlines.push({
            originId,
            inlineDepth,
            name: inlineName,
            rva,
            size: recSize,
            parentFuncRva: currentFunc.rva,
            parentFuncName: currentFunc.name,
          });
        } else {
          pendingInlines.push({
            originId,
            inlineDepth,
            rva,
            size: recSize,
            parentFuncRva: currentFunc.rva,
            parentFuncName: currentFunc.name,
          });
        }
      }
      return;
    }

    if (line.startsWith("INLINE_ORIGIN ")) {
      const parts = splitWhitespaceLimit(line, 3);
      if (parts.length >= 3) {
        const originId = Number.parseInt(parts[1]!, 10);
        if (Number.isFinite(originId)) {
          const originName = parts[2]!;
          if (!options?.isRelevantInlineOrigin || options.isRelevantInlineOrigin(originName)) {
            inlineOrigins.set(originId, originName);
          } else {
            droppedOriginIds.add(originId);
          }
        }
      }
      return;
    }

    if (line.startsWith("PUBLIC ")) {
      const hasM = line.startsWith("PUBLIC m ");
      const parts = splitWhitespaceLimit(line, hasM ? 5 : 4);
      const offset = hasM ? 1 : 0;
      if (parts.length >= 4 + offset) {
        const rva = Number.parseInt(parts[1 + offset]!, 16);
        const name = parts[3 + offset]!;
        if (Number.isFinite(rva)) {
          if (isChkstkSymbolName(name)) {
            chkstkRvas.add(rva);
          } else if (isRelevantPublicSymbol(name)) {
            publics.push({ rva, name });
          }
        }
      }
      return;
    }

    if (line.startsWith("MODULE ")) {
      const parts = splitWhitespaceLimit(line, 5);
      if (parts.length < 5) {
        throw new WindowsStackBudgetError({
          code: "CORRUPT_SYM_MODULE",
          arch: "unknown",
          category: "identity",
          message: `Malformed Breakpad MODULE line in ${symPath}: ${line}`,
        });
      }
      moduleHeader = {
        os: parts[1]!,
        archToken: parts[2]!,
        arch: normalizeWindowsArchToken(parts[2]!),
        debugId: parts[3]!,
        moduleName: parts[4]!,
      };
    }
  };

  const stream = NodeFS.createReadStream(symPath, {
    highWaterMark: options?.highWaterMark ?? 256 * 1024,
  });
  const decoder = new NodeStringDecoder.StringDecoder("utf8");
  let remainder = "";

  for await (const chunk of stream) {
    const text = remainder + decoder.write(chunk as Buffer);
    let start = 0;
    let newlineIndex = text.indexOf("\n", start);
    while (newlineIndex >= 0) {
      processLine(text.slice(start, newlineIndex));
      start = newlineIndex + 1;
      newlineIndex = text.indexOf("\n", start);
    }
    remainder = text.slice(start);
  }
  remainder += decoder.end();
  if (remainder.length > 0) {
    processLine(remainder);
  }

  for (const pending of pendingInlines) {
    if (options?.isRelevantInlineOrigin && droppedOriginIds.has(pending.originId)) {
      continue;
    }
    const resolvedName = inlineOrigins.get(pending.originId);
    if (resolvedName === undefined) {
      throw new WindowsStackBudgetError({
        code: "CORRUPT_SYM_INLINE_ORIGIN",
        arch: moduleHeader?.arch ?? "unknown",
        category: "identity",
        symbolName: pending.parentFuncName,
        message: `Breakpad INLINE record in ${symPath} inside ${pending.parentFuncName} references undefined INLINE_ORIGIN ${pending.originId}`,
      });
    }
    inlines.push({
      originId: pending.originId,
      inlineDepth: pending.inlineDepth,
      name: resolvedName,
      rva: pending.rva,
      size: pending.size,
      parentFuncRva: pending.parentFuncRva,
      parentFuncName: pending.parentFuncName,
    });
  }

  if (!moduleHeader) {
    throw new WindowsStackBudgetError({
      code: "MISSING_SYM_MODULE",
      arch: "unknown",
      category: "identity",
      message: `Breakpad .sym file ${symPath} is missing its MODULE header line`,
    });
  }

  return {
    module: moduleHeader,
    chkstkRvas,
    funcs,
    publics,
    inlineOrigins,
    inlines,
  };
}

function extractBasename(rawPath: string): string {
  const parts = rawPath.split(/[\\/]/).filter((part) => part.length > 0);
  return parts.at(-1) ?? rawPath;
}

function stripTrailingParens(symbol: string): string {
  return symbol.endsWith("()") ? symbol.slice(0, -2) : symbol;
}

function findTopLevelAsSeparator(inner: string): number {
  let depth = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if ((ch === "-" || ch === "=") && inner[i + 1] === ">") {
      i += 1;
      continue;
    }
    if (ch === "<") {
      depth += 1;
    } else if (ch === ">") {
      if (depth > 0) {
        depth -= 1;
      }
    } else if (depth === 0 && inner.startsWith(" as ", i)) {
      return i;
    }
  }
  return -1;
}

export function stripGenericArgs(symbolName: string): string {
  const trimmed = stripTrailingParens(symbolName.trim());
  let out = "";
  let i = 0;
  while (i < trimmed.length) {
    const ch = trimmed[i]!;
    if ((ch === "-" || ch === "=") && trimmed[i + 1] === ">") {
      out += trimmed.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch !== "<") {
      out += ch;
      i += 1;
      continue;
    }
    let depth = 1;
    let j = i + 1;
    while (j < trimmed.length && depth > 0) {
      const c = trimmed[j]!;
      if ((c === "-" || c === "=") && trimmed[j + 1] === ">") {
        j += 2;
        continue;
      }
      if (c === "<") {
        depth += 1;
      } else if (c === ">") {
        depth -= 1;
      }
      j += 1;
    }
    if (depth !== 0) {
      out += trimmed.slice(i);
      break;
    }
    const inner = trimmed.slice(i + 1, j - 1);
    const isUfcsTarget = (out.length === 0 || out.endsWith("::")) && trimmed.startsWith("::", j);
    if (isUfcsTarget) {
      const asIndex = findTopLevelAsSeparator(inner);
      if (asIndex >= 0) {
        out += stripGenericArgs(inner.slice(asIndex + 4));
      }
    }
    i = j;
  }
  return out.replace(/:{3,}/g, "::").replace(/::$/, "");
}

function isTopLevelRunClosure(name: string): boolean {
  return /^bibcode_desktop_lib::run::(?:closure\$\d+|\{\{closure\}\})(?:\(\))?$/.test(name);
}

function isWorkerPollSymbolName(name: string): boolean {
  const execPath = stripGenericArgs(name);
  if (
    execPath.includes("::async_fn$") ||
    execPath.includes("::async_block$") ||
    execPath.includes("::{async_fn#") ||
    execPath.includes("::{async_block#") ||
    execPath.includes("::GenFuture") ||
    execPath === "core::future::future::Future::poll" ||
    execPath === "core::future::Future::poll" ||
    execPath.endsWith("::core::future::future::Future::poll") ||
    execPath.endsWith("::core::future::Future::poll") ||
    /(?:^|::)Future::poll(?:::|$)/.test(execPath)
  ) {
    return true;
  }
  return false;
}

function extractSymbolSegments(name: string): readonly string[] {
  return name.split(/::|[<>(),{}\s$]+/).filter(Boolean);
}

function findMatchingCommandNames(name: string, allCommands: ReadonlySet<string>): string[] {
  const matches: string[] = [];
  for (const seg of extractSymbolSegments(name)) {
    const candidate = seg.startsWith("__cmd__") ? seg.slice("__cmd__".length) : seg;
    if (allCommands.has(candidate)) {
      matches.push(candidate);
    }
  }
  return matches;
}

function findExecutingCommandNames(symbolName: string, allCommands: ReadonlySet<string>): string[] {
  const matches = new Set<string>(
    findMatchingCommandNames(stripGenericArgs(symbolName), allCommands),
  );
  if (isWorkerPollSymbolName(symbolName)) {
    const ufcsSelf = extractUfcsSelf(symbolName);
    if (ufcsSelf) {
      for (const cmd of findMatchingCommandNames(stripGenericArgs(ufcsSelf), allCommands)) {
        matches.add(cmd);
      }
    }
  }
  return [...matches];
}

function extractFirstGenericArg(symbolName: string): string | undefined {
  const open = symbolName.indexOf("<");
  if (open < 0) {
    return undefined;
  }
  let depth = 1;
  for (let i = open + 1; i < symbolName.length; i += 1) {
    const ch = symbolName[i]!;
    if ((ch === "-" || ch === "=") && symbolName[i + 1] === ">") {
      i += 1;
      continue;
    }
    if (ch === "<") {
      depth += 1;
    } else if (ch === ">") {
      depth -= 1;
      if (depth === 0) {
        return symbolName.slice(open + 1, i).trim();
      }
    } else if (ch === "," && depth === 1) {
      return symbolName.slice(open + 1, i).trim();
    }
  }
  return undefined;
}

function hasQualifiedNamespacePrefix(execPath: string, namespacePath: string): boolean {
  const normalized = execPath.trim().replace(/^::+/, "");
  return normalized === namespacePath || normalized.startsWith(`${namespacePath}::`);
}

export function isExactQualifiedFunctionPath(execPath: string, qualifiedPath: string): boolean {
  const normalized = execPath.trim().replace(/^::+/, "");
  return normalized === qualifiedPath;
}

export function hasPathSegment(execPath: string, segmentPath: string): boolean {
  let index = execPath.indexOf(segmentPath);
  while (index >= 0) {
    const beforeOk = index === 0 || execPath.slice(index - 2, index) === "::";
    const afterIndex = index + segmentPath.length;
    const afterOk =
      afterIndex === execPath.length || execPath.slice(afterIndex, afterIndex + 2) === "::";
    if (beforeOk && afterOk) {
      return true;
    }
    index = execPath.indexOf(segmentPath, index + 1);
  }
  return false;
}

function isDesktopBoxingExecPath(execPath: string): boolean {
  return (
    hasQualifiedNamespacePrefix(execPath, "bibcode_desktop_lib") &&
    hasPathSegment(execPath, "box_desktop_command")
  );
}

function isDropInPlaceCellSymbol(execPath: string, fullName: string): boolean {
  return (
    (isExactQualifiedFunctionPath(execPath, "core::ptr::drop_in_place") ||
      isExactQualifiedFunctionPath(execPath, "std::ptr::drop_in_place") ||
      isExactQualifiedFunctionPath(execPath, "drop_in_place") ||
      isExactQualifiedFunctionPath(execPath, "core::ptr::drop_glue") ||
      isExactQualifiedFunctionPath(execPath, "std::ptr::drop_glue") ||
      isExactQualifiedFunctionPath(execPath, "drop_glue")) &&
    fullName.includes("tokio::runtime::task::core::Cell<")
  );
}

export type PollFutureClassification =
  | { readonly kind: "untyped-generic" }
  | { readonly kind: "erased-dyn-future" }
  | {
      readonly kind: "concrete";
      readonly unwrappedType: string;
      readonly headPath: string;
    };

function stripOuterBalancedParens(value: string): string {
  let current = value.trim();
  while (current.startsWith("(") && current.endsWith(")")) {
    let depth = 0;
    let wrapsAll = true;
    for (let i = 0; i < current.length; i += 1) {
      const ch = current[i]!;
      if (ch === "(") {
        depth += 1;
      } else if (ch === ")") {
        depth -= 1;
        if (depth === 0 && i < current.length - 1) {
          wrapsAll = false;
          break;
        }
      }
    }
    if (!wrapsAll || depth !== 0) {
      break;
    }
    current = current.slice(1, -1).trim();
  }
  return current;
}

export function classifyPollFutureArg(symbolName: string): PollFutureClassification {
  if (!symbolName.includes("<")) {
    return { kind: "untyped-generic" };
  }
  const firstArg = extractFirstGenericArg(symbolName);
  if (firstArg === undefined) {
    return { kind: "concrete", unwrappedType: "", headPath: "" };
  }
  let current = stripOuterBalancedParens(firstArg);
  while (true) {
    current = stripOuterBalancedParens(current);
    const open = current.indexOf("<");
    if (open < 0 || !current.endsWith(">")) {
      break;
    }
    const head = current.slice(0, open).trim();
    if (
      head === "core::pin::Pin" ||
      head === "std::pin::Pin" ||
      head === "Pin" ||
      head === "alloc::boxed::Box" ||
      head === "std::boxed::Box" ||
      head === "Box" ||
      head === "enum2$" ||
      head === "enum$"
    ) {
      const inner = extractFirstGenericArg(current);
      if (inner === undefined) {
        break;
      }
      current = inner.trim();
      continue;
    }
    break;
  }
  current = stripOuterBalancedParens(current);
  if (/^dyn\s+(?:[A-Za-z0-9_]+::)*Future\b/.test(current)) {
    return { kind: "erased-dyn-future" };
  }
  return {
    kind: "concrete",
    unwrappedType: current,
    headPath: stripGenericArgs(current),
  };
}

export function isDesktopTauriResponderFuture(typeStr: string, dispatcherPrefix: string): boolean {
  const stripped = stripGenericArgs(typeStr);
  if (
    (stripped.includes("respond_async_serialized_inner::async_block_env") ||
      stripped.includes("respond_async_serialized_inner::async_block")) &&
    typeStr.includes(dispatcherPrefix)
  ) {
    return true;
  }
  return (
    stripped.startsWith(dispatcherPrefix) &&
    (stripped.includes("::async_block") || stripped.includes("::{async_block"))
  );
}

function isTokioRuntimeTaskSymbol(symbolName: string): boolean {
  const execPath = stripGenericArgs(symbolName);
  return (
    isExactQualifiedFunctionPath(execPath, "tokio::runtime::task::raw::poll") ||
    isExactQualifiedFunctionPath(execPath, "tokio::runtime::task::raw::shutdown") ||
    isDropInPlaceCellSymbol(execPath, symbolName)
  );
}

function distinctMeasurements(
  measurements: readonly PeFunctionStackMeasurement[],
): PeFunctionStackMeasurement[] {
  const byBegin = new Map<number, PeFunctionStackMeasurement>();
  for (const measurement of measurements) {
    const existing = byBegin.get(measurement.beginAddress);
    if (
      !existing ||
      (existing.functionRva !== existing.beginAddress &&
        measurement.functionRva === measurement.beginAddress)
    ) {
      byBegin.set(measurement.beginAddress, measurement);
    }
  }
  return [...byBegin.values()];
}

function sumDistinctMeasurements(measurements: readonly PeFunctionStackMeasurement[]): number {
  let total = 0;
  for (const measurement of distinctMeasurements(measurements)) {
    total += measurement.totalBytes;
  }
  return total;
}

function formatContributingSymbols(measurements: readonly PeFunctionStackMeasurement[]): string {
  return distinctMeasurements(measurements)
    .map((m) => `${m.symbolName} (${m.totalBytes} B)`)
    .join(" + ");
}

function selectTopRoleCandidates(
  candidates: readonly PeFunctionStackMeasurement[],
  baseBegins: ReadonlySet<number>,
): PeFunctionStackMeasurement[] {
  const deduped = distinctMeasurements(candidates);
  const nonBase = deduped
    .filter((m) => !baseBegins.has(m.beginAddress))
    .sort((a, b) => b.totalBytes - a.totalBytes);
  const baseOverlapping = deduped.find((m) => baseBegins.has(m.beginAddress));
  return [...nonBase.slice(0, 3), ...(baseOverlapping ? [baseOverlapping] : [])];
}

export function pickWorstUiIpcFrames(
  baseFrames: readonly PeFunctionStackMeasurement[],
  resolverCandidates: readonly PeFunctionStackMeasurement[],
  boxingCandidates: readonly PeFunctionStackMeasurement[],
  spawnCandidates: readonly PeFunctionStackMeasurement[],
  options?: { readonly requireSpawn?: boolean },
): PeFunctionStackMeasurement[] {
  const requireSpawn = options?.requireSpawn ?? true;
  const baseBegins = new Set(baseFrames.map((f) => f.beginAddress));
  const resolverTop = selectTopRoleCandidates(resolverCandidates, baseBegins);
  const boxingTop = selectTopRoleCandidates(boxingCandidates, baseBegins);
  const spawnTop = selectTopRoleCandidates(spawnCandidates, baseBegins);

  const resolverChoices: readonly (PeFunctionStackMeasurement | undefined)[] = [
    undefined,
    ...resolverTop,
  ];
  const boxingChoices: readonly (PeFunctionStackMeasurement | undefined)[] = [
    undefined,
    ...boxingTop,
  ];
  const spawnChoices: readonly (PeFunctionStackMeasurement | undefined)[] =
    requireSpawn && spawnTop.length > 0 ? spawnTop : [undefined, ...spawnTop];

  let bestFrames = distinctMeasurements(baseFrames);
  let bestBytes = sumDistinctMeasurements(bestFrames);

  for (const r of resolverChoices) {
    for (const b of boxingChoices) {
      for (const s of spawnChoices) {
        if (requireSpawn && s === undefined) {
          continue;
        }
        const combined = distinctMeasurements([
          ...baseFrames,
          ...(r ? [r] : []),
          ...(b ? [b] : []),
          ...(s ? [s] : []),
        ]);
        const bytes = sumDistinctMeasurements(combined);
        if (bytes > bestBytes) {
          bestBytes = bytes;
          bestFrames = combined;
        }
      }
    }
  }
  return bestFrames;
}

function pickWorstMeasurement(
  measurements: readonly PeFunctionStackMeasurement[],
  preferredExcludeBegins?: ReadonlySet<number>,
): PeFunctionStackMeasurement | undefined {
  if (measurements.length === 0) {
    return undefined;
  }
  let candidates = measurements;
  if (preferredExcludeBegins && preferredExcludeBegins.size > 0) {
    const nonExcluded = measurements.filter((m) => !preferredExcludeBegins.has(m.beginAddress));
    if (nonExcluded.length > 0) {
      candidates = nonExcluded;
    }
  }
  let worst = candidates[0]!;
  for (let i = 1; i < candidates.length; i += 1) {
    if (candidates[i]!.totalBytes > worst.totalBytes) {
      worst = candidates[i]!;
    }
  }
  return worst;
}

function containsAnchorName(symbolName: string, anchor: string): boolean {
  return extractSymbolSegments(symbolName).includes(anchor);
}

function extractUfcsSelf(symbolName: string): string | undefined {
  const trimmed = stripTrailingParens(symbolName.trim());
  if (!trimmed.startsWith("<")) {
    return undefined;
  }
  let depth = 1;
  let j = 1;
  while (j < trimmed.length && depth > 0) {
    const ch = trimmed[j]!;
    if ((ch === "-" || ch === "=") && trimmed[j + 1] === ">") {
      j += 2;
      continue;
    }
    if (ch === "<") {
      depth += 1;
    } else if (ch === ">") {
      depth -= 1;
    }
    j += 1;
  }
  if (depth !== 0 || !trimmed.startsWith("::", j)) {
    return undefined;
  }
  const inner = trimmed.slice(1, j - 1);
  const asIndex = findTopLevelAsSeparator(inner);
  if (asIndex < 0) {
    return undefined;
  }
  return inner.slice(0, asIndex);
}

function executingPathContainsAnchor(symbolName: string, anchor: string): boolean {
  const execPath = stripGenericArgs(symbolName);
  if (containsAnchorName(execPath, anchor)) {
    return true;
  }
  if (isWorkerPollSymbolName(symbolName)) {
    const ufcsSelf = extractUfcsSelf(symbolName);
    if (ufcsSelf && containsAnchorName(stripGenericArgs(ufcsSelf), anchor)) {
      return true;
    }
  }
  return false;
}

export interface FunctionCallTargetsSummary {
  readonly hasDirectCall: boolean;
  readonly hasTailCall: boolean;
}

export function inspectFunctionCallsToRvas(
  image: ParsedPeImage,
  funcBeginRva: number,
  funcEndRva: number,
  targetRvas: ReadonlySet<number>,
): FunctionCallTargetsSummary {
  if (targetRvas.size === 0 || funcEndRva <= funcBeginRva) {
    return { hasDirectCall: false, hasTailCall: false };
  }
  const code = image.sliceRva(funcBeginRva, funcEndRva - funcBeginRva);
  if (!code) {
    throw new WindowsStackBudgetError({
      code: "TRUNCATED_CODE_SECTION",
      arch: image.arch,
      category: "pe",
      message: `Unable to read ${image.arch} function bytes [0x${funcBeginRva.toString(16)}, 0x${funcEndRva.toString(16)})`,
    });
  }
  if (image.arch === "arm64") {
    let hasDirectCall = false;
    let hasTailCall = false;
    for (let off = 0; off <= code.length - 4; off += 4) {
      const insn = code.readUInt32LE(off);
      const top6 = (insn & 0xfc000000) >>> 0;
      if (top6 !== 0x94000000 && top6 !== 0x14000000) {
        continue;
      }
      const insnRva = funcBeginRva + off;
      const imm26 = (insn << 6) >> 6;
      const targetRva = (insnRva + imm26 * 4) >>> 0;
      if (!targetRvas.has(targetRva)) {
        continue;
      }
      if (top6 === 0x94000000) {
        hasDirectCall = true;
      } else {
        hasTailCall = true;
      }
    }
    return { hasDirectCall, hasTailCall };
  }

  let hasDirectCall = false;
  let hasTailCall = false;
  let pos = 0;
  while (pos < code.length) {
    const decoded = decodeX64Instruction(code, pos);
    if (!decoded.ok) {
      const badRva = funcBeginRva + decoded.offset;
      throw new PeStackDecodeError(
        "UNSUPPORTED_X64_OPCODE",
        `Unsupported or truncated x64 opcode 0x${(decoded.byte ?? 0).toString(16)} at RVA 0x${badRva.toString(16)}`,
        { rva: badRva },
      );
    }
    if (decoded.kind === "call-rel32") {
      const targetRva = (funcBeginRva + decoded.nextPos + (decoded.rel ?? 0)) >>> 0;
      if (targetRvas.has(targetRva)) {
        hasDirectCall = true;
      }
    } else if (decoded.kind === "jmp-rel32" || decoded.kind === "jmp-rel8") {
      const targetRva = (funcBeginRva + decoded.nextPos + (decoded.rel ?? 0)) >>> 0;
      if (targetRvas.has(targetRva)) {
        hasTailCall = true;
      }
    }
    pos = decoded.nextPos;
  }

  return { hasDirectCall, hasTailCall };
}

export function functionDirectlyCallsAnyRva(
  image: ParsedPeImage,
  funcBeginRva: number,
  funcEndRva: number,
  targetRvas: ReadonlySet<number>,
): boolean {
  return inspectFunctionCallsToRvas(image, funcBeginRva, funcEndRva, targetRvas).hasDirectCall;
}

export async function verifyWindowsStackBudget(
  input:
    | VerifyWindowsStackBudgetInput
    | {
        readonly binary: string;
        readonly symbolsStore?: string;
        readonly sym?: string;
        readonly arch: string;
        readonly commandsDir?: string;
      },
): Promise<WindowsStackBudgetReport> {
  const targetArch = normalizeWindowsArchToken(input.arch);
  const commandsDir = input.commandsDir ?? DEFAULT_COMMANDS_DIR;

  if (!NodeFS.existsSync(input.binary)) {
    throw new WindowsStackBudgetError({
      code: "MISSING_BINARY",
      arch: targetArch,
      category: "pe",
      message: `PE binary does not exist: ${input.binary}`,
    });
  }

  let image: ParsedPeImage;
  try {
    image = parsePeImage(NodeFS.readFileSync(input.binary));
  } catch (error) {
    if (error instanceof PeStackDecodeError) {
      throw new WindowsStackBudgetError({
        code: error.code,
        arch: targetArch,
        category: "unwind",
        symbolName: error.symbolName,
        message: error.message,
        cause: error,
      });
    }
    throw error;
  }

  if (image.arch !== targetArch) {
    throw new WindowsStackBudgetError({
      code: "ARCH_MISMATCH",
      arch: targetArch,
      category: "arch",
      message: `PE binary architecture (${image.arch}) does not match expected --arch (${targetArch})`,
    });
  }

  const matchedSymPath = resolveMatchingSymPath(image, input.symbolsStore, input.sym);
  const inventory = extractDesktopCommandInventory(commandsDir);
  const allCommands = new Set<string>([...inventory.sync, ...inventory.async]);
  const allCommandList = [...allCommands];
  const relevantInlineSubstrings = [
    "bibcode_desktop_lib",
    "bibcode_server",
    "tauri::ipc",
    "tauri::async_runtime",
    "tokio::runtime::task",
    "InvokeResolver",
    "__cmd__",
    "box_desktop_command",
    "setup_desktop_app",
    "handle_desktop_run_event",
    "prepare_desktop_runtime_for_exit",
    "startup_backend_task",
    "startup_update_checks_task",
    "tokio::runtime::task::core::Cell<",
  ] as const;
  const sym = await indexSymFunctionsStream(matchedSymPath, {
    isRelevantInlineOrigin: (name) =>
      relevantInlineSubstrings.some((sub) => name.includes(sub)) ||
      allCommandList.some((cmd) => name.includes(cmd)),
  });
  const codeView = image.codeView!;

  if (sym.module.os !== "windows" || sym.module.arch !== image.arch) {
    throw new WindowsStackBudgetError({
      code: "SYM_ARCH_MISMATCH",
      arch: image.arch,
      category: "identity",
      message: `Matched .sym header (${sym.module.os}/${sym.module.archToken}) disagrees with PE (${image.arch}) in ${matchedSymPath}`,
    });
  }
  if (sym.module.debugId !== codeView.debugId) {
    throw new WindowsStackBudgetError({
      code: "SYM_DEBUG_ID_MISMATCH",
      arch: image.arch,
      category: "identity",
      message: `.sym debugId ${sym.module.debugId} does not match PE CodeView RSDS debugId ${codeView.debugId} in ${matchedSymPath}`,
    });
  }
  if (extractBasename(sym.module.moduleName).toLowerCase() !== codeView.pdbName.toLowerCase()) {
    throw new WindowsStackBudgetError({
      code: "SYM_MODULE_NAME_MISMATCH",
      arch: image.arch,
      category: "identity",
      message: `.sym module name ${sym.module.moduleName} does not match PE CodeView PDB ${codeView.pdbName}`,
    });
  }

  const seenFuncKeys = new Set<string>();
  const sortedFuncs = [...sym.funcs].sort((a, b) => a.rva - b.rva);
  for (const fn of sym.funcs) {
    seenFuncKeys.add(`${fn.rva}:${fn.name}`);
  }
  const findCoveringFunc = (rva: number): SymFuncRecord | undefined => {
    let lo = 0;
    let hi = sortedFuncs.length - 1;
    let candidateIndex = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const fn = sortedFuncs[mid]!;
      if (fn.rva <= rva) {
        candidateIndex = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (candidateIndex >= 0) {
      const fn = sortedFuncs[candidateIndex]!;
      if (rva === fn.rva || rva < fn.rva + fn.size) {
        return fn;
      }
    }
    return undefined;
  };
  const findCoveringFuncRva = (rva: number): number | undefined => findCoveringFunc(rva)?.rva;

  const measuredByBegin = new Map<number, PeFunctionStackMeasurement>();
  const measureAt = (
    rva: number,
    symbolName: string,
    category: string,
    options?: { readonly allowFramelessLeaf?: boolean; readonly funcSizeBytes?: number },
  ): PeFunctionStackMeasurement => {
    const allowFramelessLeaf = options?.allowFramelessLeaf ?? true;

    const followTailTargets = (
      originRva: number,
      targets: readonly number[],
      depth: number,
      activeAncestors: ReadonlySet<number>,
      cycleErrorCode: "UNRESOLVED_TAIL_THUNK" | "MISSING_PDATA_ENTRY",
      kindLabel: string,
    ): PeFunctionStackMeasurement => {
      if (depth >= 4) {
        throw new PeStackDecodeError(
          "UNRESOLVED_TAIL_THUNK",
          `${kindLabel} chain exceeded depth limit (4) at RVA 0x${originRva.toString(16)} in ${symbolName}`,
          { symbolName, rva: originRva },
        );
      }
      let best: PeFunctionStackMeasurement | undefined;
      for (const targetRva of targets) {
        if (activeAncestors.has(targetRva) || targetRva === originRva) {
          throw new PeStackDecodeError(
            cycleErrorCode,
            `Cyclic ${kindLabel} at RVA 0x${targetRva.toString(16)} in ${symbolName}`,
            { symbolName, rva: targetRva },
          );
        }
        const nextCovering = findCoveringFunc(targetRva);
        const nextSize = nextCovering ? nextCovering.rva + nextCovering.size - targetRva : 0;
        const nextAncestors = new Set(activeAncestors);
        nextAncestors.add(originRva);
        nextAncestors.add(targetRva);
        const candidate = measureTailChain(targetRva, nextSize, depth + 1, nextAncestors);
        if (!best || candidate.totalBytes > best.totalBytes) {
          best = candidate;
        }
      }
      const resolved: PeFunctionStackMeasurement = {
        ...best!,
        symbolName,
        functionRva: rva,
      };
      measuredByBegin.set(resolved.beginAddress, resolved);
      return resolved;
    };

    const measureTailChain = (
      curRva: number,
      curSize: number,
      depth: number,
      activeAncestors: ReadonlySet<number>,
    ): PeFunctionStackMeasurement => {
      try {
        const res = measurePeFunctionStackBytes(image, curRva, symbolName, sym.chkstkRvas);
        if (res.totalBytes > 0) {
          measuredByBegin.set(res.beginAddress, res);
          return res;
        }
        const pdataSize = Math.max(0, res.endAddress - res.beginAddress);
        const targets = resolveVerifiedFramelessTailTargets(image, res.beginAddress, pdataSize);
        if (targets && targets.length > 0) {
          return followTailTargets(
            res.beginAddress,
            targets,
            depth,
            activeAncestors,
            "UNRESOLVED_TAIL_THUNK",
            "zero-allocation tail-call",
          );
        }
        if (isVerifiedFramelessLeaf(image, res.beginAddress, pdataSize)) {
          measuredByBegin.set(res.beginAddress, res);
          return res;
        }
        throw new PeStackDecodeError(
          "UNRESOLVED_TAIL_THUNK",
          `Zero-allocation .pdata function at RVA 0x${res.beginAddress.toString(16)} in ${symbolName} is neither a verified frameless tail-call thunk nor a verified frameless leaf`,
          { symbolName, rva: res.beginAddress },
        );
      } catch (error) {
        if (error instanceof PeStackDecodeError && error.code === "MISSING_PDATA_ENTRY") {
          const covering = findCoveringFunc(curRva);
          const leafRva = depth === 0 && covering ? covering.rva : curRva;
          const leafSize =
            depth === 0
              ? covering
                ? covering.size
                : curSize
              : covering
                ? covering.rva + covering.size - curRva
                : curSize;
          const targets = resolveVerifiedFramelessTailTargets(image, leafRva, leafSize);
          if (targets && targets.length > 0) {
            return followTailTargets(
              leafRva,
              targets,
              depth,
              activeAncestors,
              "MISSING_PDATA_ENTRY",
              "frameless tail-call thunk",
            );
          }
          if (allowFramelessLeaf && isVerifiedFramelessLeaf(image, leafRva, leafSize)) {
            const leaf: PeFunctionStackMeasurement = {
              symbolName,
              functionRva: rva,
              beginAddress: leafRva,
              endAddress: leafRva + leafSize,
              prologueSaveBytes: 0,
              fixedAllocBytes: 0,
              probedBytes: undefined,
              totalBytes: 0,
              hasChkstkProbe: false,
            };
            measuredByBegin.set(leaf.beginAddress, leaf);
            return leaf;
          }
        }
        throw error;
      }
    };

    try {
      const initialCovering = findCoveringFunc(rva);
      const initialSize = initialCovering ? initialCovering.size : (options?.funcSizeBytes ?? 0);
      const measured = measureTailChain(rva, initialSize, 0, new Set([rva]));
      if (measured.functionRva !== rva || measured.symbolName !== symbolName) {
        const normalized: PeFunctionStackMeasurement = {
          ...measured,
          symbolName,
          functionRva: rva,
        };
        measuredByBegin.set(normalized.beginAddress, normalized);
        return normalized;
      }
      return measured;
    } catch (error) {
      if (error instanceof PeStackDecodeError) {
        throw new WindowsStackBudgetError({
          code: error.code,
          arch: image.arch,
          category,
          symbolName,
          message: `Failed to decode ${image.arch} unwind metadata for ${symbolName} (${category}): ${error.message}`,
          cause: error,
        });
      }
      throw error;
    }
  };

  const inspectCallsInBudget = (
    funcBeginRva: number,
    funcEndRva: number,
    targetRvas: ReadonlySet<number>,
    category: string,
    symbolName: string,
  ): FunctionCallTargetsSummary => {
    try {
      return inspectFunctionCallsToRvas(image, funcBeginRva, funcEndRva, targetRvas);
    } catch (error) {
      if (error instanceof PeStackDecodeError) {
        throw new WindowsStackBudgetError({
          code: error.code,
          arch: image.arch,
          category,
          symbolName,
          message: `Failed to decode ${image.arch} call instructions for ${symbolName} (${category}): ${error.message}`,
          cause: error,
        });
      }
      throw error;
    }
  };

  const inlinesByParentRva = new Map<number, SymInlineRecord[]>();
  for (const inl of sym.inlines) {
    let list = inlinesByParentRva.get(inl.parentFuncRva);
    if (!list) {
      list = [];
      inlinesByParentRva.set(inl.parentFuncRva, list);
    }
    list.push(inl);
  }

  // 1. Structural IPC dispatcher closure selection inside bibcode_desktop_lib::run
  const topRunClosures = sym.funcs.filter((fn) => isTopLevelRunClosure(fn.name));
  const dispatcherCandidates: SymFuncRecord[] = [];
  for (const candidate of topRunClosures) {
    const baseName = stripTrailingParens(candidate.name);
    const directInlines = inlinesByParentRva.get(candidate.rva) ?? [];
    const childFuncs = sym.funcs.filter((fn) => fn.name.startsWith(`${baseName}::`));
    const collectedNames: string[] = directInlines.map((i) => i.name ?? "").filter(Boolean);
    for (const child of childFuncs) {
      collectedNames.push(child.name);
      for (const childInl of inlinesByParentRva.get(child.rva) ?? []) {
        if (childInl.name) {
          collectedNames.push(childInl.name);
        }
      }
    }

    const refsSetupOrExit = collectedNames.some(
      (n) =>
        containsAnchorName(n, "setup_desktop_app") ||
        containsAnchorName(n, "handle_desktop_run_event") ||
        containsAnchorName(n, "prepare_desktop_runtime_for_exit"),
    );
    const hasTauriIpcEvidence = collectedNames.some(
      (n) =>
        n.includes("tauri::ipc::") ||
        n.includes("__cmd__") ||
        findExecutingCommandNames(n, allCommands).length > 0,
    );
    if (!refsSetupOrExit && hasTauriIpcEvidence) {
      dispatcherCandidates.push(candidate);
    }
  }

  if (dispatcherCandidates.length !== 1) {
    throw new WindowsStackBudgetError({
      code: "AMBIGUOUS_OR_MISSING_DISPATCHER",
      arch: image.arch,
      category: "ui-ipc",
      symbolName: dispatcherCandidates.map((c) => c.name).join(", ") || "bibcode_desktop_lib::run",
      message: `Expected exactly 1 structural IPC dispatcher closure in bibcode_desktop_lib::run (${image.arch}), found ${dispatcherCandidates.length}: [${dispatcherCandidates.map((c) => c.name).join(", ")}]`,
    });
  }

  const dispatcherFn = dispatcherCandidates[0]!;
  const dispatcherMeasurement = measureAt(dispatcherFn.rva, dispatcherFn.name, "ui-ipc", {
    allowFramelessLeaf: false,
    funcSizeBytes: dispatcherFn.size,
  });
  const dispatcherPrefix = `${stripTrailingParens(dispatcherFn.name)}::`;
  const dispatcherClosureToAsyncCmds = new Map<string, Set<string>>();
  const dispatcherClosureHasWorkerPollBody = new Set<string>();
  const escapedDispatcherPrefix = dispatcherPrefix.replace(/[.*+?^${}()|[\]\\]/g, (c) => `\\${c}`);
  const dispatcherClosureRe = new RegExp(`${escapedDispatcherPrefix}closure\\$\\d+`, "g");
  const dispatcherOutOfLineAsyncBlockRe = new RegExp(
    `^${escapedDispatcherPrefix}closure\\$\\d+::(?:async_block\\$|\\{async_block#)`,
  );
  for (const fn of sym.funcs) {
    const strippedFn = stripGenericArgs(fn.name);
    const isResponderFunc =
      strippedFn.includes("respond_async_serialized_inner::async_block") ||
      dispatcherOutOfLineAsyncBlockRe.test(strippedFn) ||
      (strippedFn.includes("::Harness::poll") &&
        fn.name.includes("respond_async_serialized_inner::async_block"));
    if (!isResponderFunc) {
      continue;
    }
    const closureKeys = fn.name.match(dispatcherClosureRe);
    if (!closureKeys || closureKeys.length === 0) {
      continue;
    }
    const matchedAsyncCmds = new Set<string>();
    const matchedPollAsyncCmds = new Set<string>();
    for (const inl of inlinesByParentRva.get(fn.rva) ?? []) {
      if (!inl.name) {
        continue;
      }
      const inlIsWorkerPoll = isWorkerPollSymbolName(inl.name);
      for (const cmd of findExecutingCommandNames(inl.name, inventory.async)) {
        matchedAsyncCmds.add(cmd);
        if (inlIsWorkerPoll) {
          matchedPollAsyncCmds.add(cmd);
        }
      }
    }
    if (matchedAsyncCmds.size === 0) {
      continue;
    }
    for (const closureKey of closureKeys) {
      let set = dispatcherClosureToAsyncCmds.get(closureKey);
      if (!set) {
        set = new Set();
        dispatcherClosureToAsyncCmds.set(closureKey, set);
      }
      for (const cmd of matchedAsyncCmds) {
        set.add(cmd);
      }
      for (const cmd of matchedPollAsyncCmds) {
        dispatcherClosureHasWorkerPollBody.add(`${closureKey}\0${cmd}`);
      }
    }
  }
  const findMappedClosureCommands = (symbolName: string): string[] => {
    const keys = symbolName.match(dispatcherClosureRe);
    if (!keys || keys.length === 0) {
      return [];
    }
    const mappedCmds = new Set<string>();
    for (const key of keys) {
      const cmds = dispatcherClosureToAsyncCmds.get(key);
      if (cmds) {
        for (const cmd of cmds) {
          mappedCmds.add(cmd);
        }
      }
    }
    return [...mappedCmds];
  };
  const hasMappedClosureWorkerPollBody = (symbolName: string, cmd: string): boolean => {
    const keys = symbolName.match(dispatcherClosureRe);
    if (!keys || keys.length === 0) {
      return false;
    }
    return keys.some((key) => dispatcherClosureHasWorkerPollBody.has(`${key}\0${cmd}`));
  };

  // Index UI wrappers, UI resolvers, UI boxing wrappers, UI spawns, and worker symbols per command and anchor.
  const uiCmdFrames = new Map<string, PeFunctionStackMeasurement[]>();
  const uiGenericResolverFrames: PeFunctionStackMeasurement[] = [];
  const uiCmdResolverFrames = new Map<string, PeFunctionStackMeasurement[]>();
  const uiGenericBoxingFrames: PeFunctionStackMeasurement[] = [];
  const uiCmdBoxingFrames = new Map<string, PeFunctionStackMeasurement[]>();
  const uiGenericSpawnFrames: PeFunctionStackMeasurement[] = [];
  const uiCmdSpawnFrames = new Map<string, PeFunctionStackMeasurement[]>();
  const unmappedDispatcherChildFrames: {
    readonly symbol: string;
    readonly measurement: PeFunctionStackMeasurement;
  }[] = [];
  const workerCmdBodies = new Map<
    string,
    { readonly symbol: string; readonly measurement: PeFunctionStackMeasurement }[]
  >();
  const workerAllSingleTargets: {
    readonly symbol: string;
    readonly measurement: PeFunctionStackMeasurement;
  }[] = [];
  const workerSingleTargetKeys = new Set<string>();
  const pushWorkerSingleTarget = (
    symbol: string,
    measurement: PeFunctionStackMeasurement,
  ): void => {
    const key = `${symbol}@${measurement.beginAddress}`;
    if (workerSingleTargetKeys.has(key)) {
      return;
    }
    workerSingleTargetKeys.add(key);
    workerAllSingleTargets.push({ symbol, measurement });
  };
  const workerPollFrames: {
    readonly symbol: string;
    readonly measurement: PeFunctionStackMeasurement;
  }[] = [];
  let sawAnyRawPoll = false;
  const workerShutdownFrames: PeFunctionStackMeasurement[] = [];
  const workerDropCellFrames: PeFunctionStackMeasurement[] = [];

  const isDesktopOrServerExecPath = (execPath: string): boolean =>
    hasQualifiedNamespacePrefix(execPath, "bibcode_desktop_lib") ||
    hasQualifiedNamespacePrefix(execPath, "bibcode_server");

  const appendToCommandMap = (
    map: Map<string, PeFunctionStackMeasurement[]>,
    cmd: string,
    m: PeFunctionStackMeasurement,
  ): void => {
    let list = map.get(cmd);
    if (!list) {
      list = [];
      map.set(cmd, list);
    }
    list.push(m);
  };

  const isCoveredByFuncRecord = (rva: number): boolean => {
    if (findCoveringFuncRva(rva) !== undefined) {
      return true;
    }
    for (const m of measuredByBegin.values()) {
      if (rva >= m.beginAddress && rva < m.endAddress) {
        return true;
      }
    }
    return false;
  };

  const workerPhysicalRvas = new Set<number>();
  for (const fn of sym.funcs) {
    if (isWorkerPollSymbolName(fn.name) || isTokioRuntimeTaskSymbol(fn.name)) {
      workerPhysicalRvas.add(fn.rva);
    }
  }
  const isWorkerParent = (
    parentFuncName?: string,
    parentFuncRva?: number,
    inlineRva?: number,
  ): boolean => {
    const parentIsWorker =
      (parentFuncName !== undefined &&
        (isWorkerPollSymbolName(parentFuncName) || isTokioRuntimeTaskSymbol(parentFuncName))) ||
      (parentFuncRva !== undefined && workerPhysicalRvas.has(parentFuncRva));
    if (!parentIsWorker) {
      return false;
    }
    if (inlineRva !== undefined && parentFuncRva !== undefined) {
      const inlPdata = findCoveringPdataCandidate(image, inlineRva)?.beginAddress;
      const parentPdata = findCoveringPdataCandidate(image, parentFuncRva)?.beginAddress;
      if (inlPdata !== undefined && parentPdata !== undefined && inlPdata !== parentPdata) {
        return false;
      }
    }
    return true;
  };

  const coveredPublicAliases = sym.publics.filter(
    (pub) => !seenFuncKeys.has(`${pub.rva}:${pub.name}`) && isCoveredByFuncRecord(pub.rva),
  );
  const uiPublicCmdsByRva = new Map<number, string[]>();
  const uiCommandsByPhysicalRva = new Map<number, Set<string>>();
  const addUiPhysicalCommand = (physRva: number, cmd: string): void => {
    let set = uiCommandsByPhysicalRva.get(physRva);
    if (!set) {
      set = new Set();
      uiCommandsByPhysicalRva.set(physRva, set);
    }
    set.add(cmd);
  };
  for (const fn of sym.funcs) {
    if (isWorkerPollSymbolName(fn.name) || isTokioRuntimeTaskSymbol(fn.name)) {
      continue;
    }
    for (const cmd of findExecutingCommandNames(fn.name, allCommands)) {
      addUiPhysicalCommand(fn.rva, cmd);
    }
    if (stripGenericArgs(fn.name).startsWith(dispatcherPrefix)) {
      for (const cmd of findMappedClosureCommands(fn.name)) {
        addUiPhysicalCommand(fn.rva, cmd);
      }
    }
  }
  for (const pub of coveredPublicAliases) {
    if (isWorkerPollSymbolName(pub.name) || isTokioRuntimeTaskSymbol(pub.name)) {
      continue;
    }
    const parentRva = findCoveringFuncRva(pub.rva) ?? pub.rva;
    if (workerPhysicalRvas.has(parentRva)) {
      continue;
    }
    const cmds = new Set<string>(findExecutingCommandNames(pub.name, allCommands));
    if (stripGenericArgs(pub.name).startsWith(dispatcherPrefix)) {
      for (const cmd of findMappedClosureCommands(pub.name)) {
        cmds.add(cmd);
      }
    }
    if (cmds.size > 0) {
      let list = uiPublicCmdsByRva.get(pub.rva);
      if (!list) {
        list = [];
        uiPublicCmdsByRva.set(pub.rva, list);
      }
      for (const cmd of cmds) {
        if (!list.includes(cmd)) {
          list.push(cmd);
        }
        addUiPhysicalCommand(parentRva, cmd);
        addUiPhysicalCommand(pub.rva, cmd);
      }
    }
  }
  for (const inl of sym.inlines) {
    if (
      !inl.name ||
      isWorkerPollSymbolName(inl.name) ||
      isTokioRuntimeTaskSymbol(inl.name) ||
      isWorkerParent(inl.parentFuncName, inl.parentFuncRva, inl.rva)
    ) {
      continue;
    }
    const physicalTargetRva = isWorkerParent(inl.parentFuncName, inl.parentFuncRva)
      ? findCoveringPdataCandidate(image, inl.rva)?.beginAddress
      : inl.parentFuncRva;
    if (physicalTargetRva !== undefined) {
      for (const cmd of findExecutingCommandNames(inl.name, allCommands)) {
        addUiPhysicalCommand(physicalTargetRva, cmd);
      }
    }
  }

  const recordUiAndWorkerSymbol = (
    rva: number,
    name: string,
    isInline: boolean,
    parentFuncName?: string,
    parentFuncRva?: number,
    isPublicAlias = false,
  ): void => {
    const execPath = stripGenericArgs(name);
    const isWorker = isWorkerPollSymbolName(name);
    const matchedCmds = findMatchingCommandNames(name, allCommands);
    const execCmds = findExecutingCommandNames(name, allCommands);

    if (isExactQualifiedFunctionPath(execPath, "tokio::runtime::task::raw::poll")) {
      sawAnyRawPoll = true;
      const pollClass = classifyPollFutureArg(name);
      if (
        pollClass.kind === "untyped-generic" ||
        pollClass.kind === "erased-dyn-future" ||
        isDesktopOrServerExecPath(pollClass.headPath) ||
        isDesktopTauriResponderFuture(pollClass.unwrappedType, dispatcherPrefix) ||
        findMappedClosureCommands(pollClass.unwrappedType).length > 0
      ) {
        const m = measureAt(rva, name, "worker-pair", { allowFramelessLeaf: false });
        workerPollFrames.push({ symbol: name, measurement: m });
        pushWorkerSingleTarget(name, m);
      }
      return;
    }
    if (isExactQualifiedFunctionPath(execPath, "tokio::runtime::task::raw::shutdown")) {
      if (
        isDesktopOrServerExecPath(execPath) ||
        name.includes("bibcode_desktop_lib::") ||
        name.includes("bibcode_server::") ||
        name.includes("Box<") ||
        !name.includes("<")
      ) {
        const m = measureAt(rva, name, "worker-single", { allowFramelessLeaf: false });
        workerShutdownFrames.push(m);
        pushWorkerSingleTarget(name, m);
      }
      return;
    }
    if (isDropInPlaceCellSymbol(execPath, name)) {
      if (
        isDesktopOrServerExecPath(execPath) ||
        name.includes("bibcode_desktop_lib::") ||
        name.includes("bibcode_server::") ||
        name.includes("Box<")
      ) {
        const m = measureAt(rva, name, "worker-single", { allowFramelessLeaf: false });
        workerDropCellFrames.push(m);
        pushWorkerSingleTarget(name, m);
      }
      return;
    }

    if (isWorker) {
      const ufcsSelf = extractUfcsSelf(name);
      const mappedWorkerCmds = findMappedClosureCommands(name);
      const verifiedMappedWorkerCmds = mappedWorkerCmds.filter((cmd) =>
        hasMappedClosureWorkerPollBody(name, cmd),
      );
      const isResponderWorker = isDesktopTauriResponderFuture(name, dispatcherPrefix);
      const isOwnedWorker =
        isDesktopOrServerExecPath(execPath) ||
        (ufcsSelf !== undefined && isDesktopOrServerExecPath(stripGenericArgs(ufcsSelf))) ||
        execCmds.length > 0 ||
        mappedWorkerCmds.length > 0 ||
        isResponderWorker;
      if (isOwnedWorker) {
        const workerCmdSet = new Set<string>([...execCmds, ...verifiedMappedWorkerCmds]);
        const isRequiredWorker =
          [...execCmds, ...mappedWorkerCmds].some((cmd) => inventory.async.has(cmd)) ||
          executingPathContainsAnchor(name, "startup_backend_task") ||
          executingPathContainsAnchor(name, "startup_update_checks_task");
        const m = measureAt(rva, name, "worker-single", {
          allowFramelessLeaf: !isRequiredWorker,
        });
        pushWorkerSingleTarget(name, m);
        for (const cmd of workerCmdSet) {
          let list = workerCmdBodies.get(cmd);
          if (!list) {
            list = [];
            workerCmdBodies.set(cmd, list);
          }
          list.push({ symbol: name, measurement: m });
        }
      }
      return;
    }

    // Worker-side inlines (for example spawn inside a worker future) never supply UI evidence.
    if (isInline && isWorkerParent(parentFuncName, parentFuncRva, rva)) {
      return;
    }

    // Non-worker UI-side symbols split by call-chain role: resolver, boxing, spawn
    const isResolverRole = hasPathSegment(execPath, "InvokeResolver");
    const isBoxingRole = isDesktopBoxingExecPath(execPath);
    const isSpawnRole = isExactQualifiedFunctionPath(execPath, "tauri::async_runtime::spawn");
    if (
      (isResolverRole || isBoxingRole || isSpawnRole) &&
      !name.includes("startup_backend_task") &&
      !name.includes("startup_update_checks_task")
    ) {
      const m = measureAt(rva, name, "ui-ipc");
      const cmdMap = isResolverRole
        ? uiCmdResolverFrames
        : isBoxingRole
          ? uiCmdBoxingFrames
          : uiCmdSpawnFrames;
      const genericList = isResolverRole
        ? uiGenericResolverFrames
        : isBoxingRole
          ? uiGenericBoxingFrames
          : uiGenericSpawnFrames;
      const wrapperParentCmds =
        isInline && parentFuncRva !== undefined && parentFuncRva !== dispatcherFn.rva
          ? [...(uiCommandsByPhysicalRva.get(parentFuncRva) ?? [])]
          : [];
      const associatedCmds = new Set<string>([
        ...matchedCmds,
        ...wrapperParentCmds,
        ...findMappedClosureCommands(name),
      ]);
      if (associatedCmds.size > 0) {
        for (const cmd of associatedCmds) {
          appendToCommandMap(cmdMap, cmd, m);
        }
      } else if (isInline && parentFuncName !== undefined) {
        const parentCmds = [
          ...findExecutingCommandNames(parentFuncName, allCommands),
          ...(parentFuncRva !== undefined ? (uiPublicCmdsByRva.get(parentFuncRva) ?? []) : []),
        ];
        if (parentCmds.length > 0) {
          for (const cmd of parentCmds) {
            appendToCommandMap(cmdMap, cmd, m);
          }
        } else {
          const parentExec = stripGenericArgs(parentFuncName);
          if (
            parentFuncRva === dispatcherFn.rva ||
            hasPathSegment(parentExec, "InvokeResolver") ||
            isDesktopBoxingExecPath(parentExec)
          ) {
            genericList.push(m);
          }
        }
      } else {
        genericList.push(m);
      }
      return;
    }

    if (isInline && parentFuncRva === dispatcherFn.rva && execPath.startsWith(dispatcherPrefix)) {
      const mappedInlineCmds = findMappedClosureCommands(name);
      if (mappedInlineCmds.length > 0) {
        const m = measureAt(rva, name, "ui-ipc");
        for (const cmd of mappedInlineCmds) {
          appendToCommandMap(uiCmdFrames, cmd, m);
        }
        return;
      }
    }

    const isDispatcherChild = !isInline && execPath.startsWith(dispatcherPrefix);
    if (isDispatcherChild) {
      const m = measureAt(rva, name, "ui-ipc");
      const childCmds = new Set<string>([...execCmds, ...findMappedClosureCommands(name)]);
      if (childCmds.size > 0) {
        for (const cmd of childCmds) {
          appendToCommandMap(uiCmdFrames, cmd, m);
        }
      } else if (!isPublicAlias) {
        const childInlines = inlinesByParentRva.get(rva) ?? [];
        const mapsViaInline =
          (uiCommandsByPhysicalRva.get(rva)?.size ?? 0) > 0 ||
          childInlines.some(
            (inl) =>
              inl.name !== undefined && findExecutingCommandNames(inl.name, allCommands).length > 0,
          );
        if (!mapsViaInline) {
          unmappedDispatcherChildFrames.push({ symbol: name, measurement: m });
        }
      }
      return;
    }

    if (
      execCmds.length > 0 &&
      (isDesktopOrServerExecPath(execPath) || execPath.includes("__cmd__"))
    ) {
      const m = measureAt(rva, name, "ui-ipc");
      for (const cmd of execCmds) {
        appendToCommandMap(uiCmdFrames, cmd, m);
      }
    }
  };

  for (const fn of sym.funcs) {
    recordUiAndWorkerSymbol(fn.rva, fn.name, false);
  }
  for (const pub of coveredPublicAliases) {
    recordUiAndWorkerSymbol(pub.rva, pub.name, false, undefined, undefined, true);
  }
  for (const inl of sym.inlines) {
    if (inl.name) {
      recordUiAndWorkerSymbol(inl.rva, inl.name, true, inl.parentFuncName, inl.parentFuncRva);
    }
  }

  // Verify coverage for all 32 sync + 40 async commands and compute worst UI IPC stack
  let worstUiCommand = "";
  let worstUiBytes = 0;
  let worstUiFrames: PeFunctionStackMeasurement[] = [];

  for (const cmd of inventory.sync) {
    const frames = uiCmdFrames.get(cmd);
    if (!frames || frames.length === 0) {
      throw new WindowsStackBudgetError({
        code: "MISSING_SYNC_COMMAND_UI",
        arch: image.arch,
        category: "ui-ipc",
        symbolName: cmd,
        message: `Sync desktop command ${cmd} has no covered UI wrapper or inlined frame (${image.arch})`,
      });
    }
    const cmdFrames = distinctMeasurements([dispatcherMeasurement, ...frames]);
    const bytes = sumDistinctMeasurements(cmdFrames);
    if (bytes > worstUiBytes) {
      worstUiBytes = bytes;
      worstUiCommand = cmd;
      worstUiFrames = cmdFrames;
    }
  }

  for (const cmd of inventory.async) {
    const frames = uiCmdFrames.get(cmd);
    if (!frames || frames.length === 0) {
      throw new WindowsStackBudgetError({
        code: "MISSING_ASYNC_COMMAND_UI",
        arch: image.arch,
        category: "ui-ipc",
        symbolName: cmd,
        message: `Async desktop command ${cmd} has no covered UI wrapper or inlined frame (${image.arch})`,
      });
    }
    const resolverCandidates = [
      ...(uiCmdResolverFrames.get(cmd) ?? []),
      ...uiGenericResolverFrames,
    ];
    const boxingCandidates = [...(uiCmdBoxingFrames.get(cmd) ?? []), ...uiGenericBoxingFrames];
    const spawnCandidates = [...(uiCmdSpawnFrames.get(cmd) ?? []), ...uiGenericSpawnFrames];
    if (spawnCandidates.length === 0) {
      throw new WindowsStackBudgetError({
        code: "MISSING_ASYNC_COMMAND_SPAWN",
        arch: image.arch,
        category: "ui-ipc",
        symbolName: cmd,
        message: `Async desktop command ${cmd} has no UI spawn or submission evidence (${image.arch})`,
      });
    }

    const cmdFrames = pickWorstUiIpcFrames(
      [dispatcherMeasurement, ...frames],
      resolverCandidates,
      boxingCandidates,
      spawnCandidates,
      { requireSpawn: true },
    );
    const bytes = sumDistinctMeasurements(cmdFrames);
    if (bytes > worstUiBytes) {
      worstUiBytes = bytes;
      worstUiCommand = cmd;
      worstUiFrames = cmdFrames;
    }
  }

  if (unmappedDispatcherChildFrames.length > 0) {
    const allResolvers = [...uiGenericResolverFrames, ...[...uiCmdResolverFrames.values()].flat()];
    const allBoxing = [...uiGenericBoxingFrames, ...[...uiCmdBoxingFrames.values()].flat()];
    const allSpawns = [...uiGenericSpawnFrames, ...[...uiCmdSpawnFrames.values()].flat()];
    for (const unmapped of unmappedDispatcherChildFrames) {
      const unmappedFrames = pickWorstUiIpcFrames(
        [dispatcherMeasurement, unmapped.measurement],
        allResolvers,
        allBoxing,
        allSpawns,
        { requireSpawn: false },
      );
      const bytes = sumDistinctMeasurements(unmappedFrames);
      if (bytes > worstUiBytes) {
        worstUiBytes = bytes;
        worstUiCommand = unmapped.symbol;
        worstUiFrames = unmappedFrames;
      }
    }
  }

  if (worstUiBytes > UI_STACK_BUDGET_BYTES) {
    const uiDetail =
      worstUiFrames.length > 0 ? ` [${formatContributingSymbols(worstUiFrames)}]` : "";
    throw new WindowsStackBudgetError({
      code: "UI_IPC_STACK_EXCEEDED",
      arch: image.arch,
      category: "ui-ipc",
      symbolName: worstUiCommand || dispatcherFn.name,
      measuredBytes: worstUiBytes,
      budgetBytes: UI_STACK_BUDGET_BYTES,
      message: `${image.arch} ui-ipc stack budget exceeded on ${worstUiCommand || dispatcherFn.name}${uiDetail}: ${worstUiBytes} > ${UI_STACK_BUDGET_BYTES}`,
    });
  }

  for (const cmd of inventory.async) {
    const workerBodies = workerCmdBodies.get(cmd);
    if (!workerBodies || workerBodies.length === 0) {
      throw new WindowsStackBudgetError({
        code: "MISSING_ASYNC_COMMAND_WORKER",
        arch: image.arch,
        category: "worker-coverage",
        symbolName: cmd,
        message: `Async desktop command ${cmd} is missing a worker-side poll body frame (${image.arch})`,
      });
    }
  }

  // 2. Startup path: setup_desktop_app (+ outer .setup closure if distinct) + startup/shared spawn & boxing
  const setupCoreFrames: PeFunctionStackMeasurement[] = [];
  for (const fn of sym.funcs) {
    if (
      !isWorkerPollSymbolName(fn.name) &&
      executingPathContainsAnchor(fn.name, "setup_desktop_app")
    ) {
      setupCoreFrames.push(measureAt(fn.rva, fn.name, "ui-startup", { allowFramelessLeaf: false }));
    }
  }
  for (const inl of sym.inlines) {
    if (
      inl.name &&
      !isWorkerPollSymbolName(inl.name) &&
      !isWorkerParent(inl.parentFuncName, inl.parentFuncRva, inl.rva) &&
      executingPathContainsAnchor(inl.name, "setup_desktop_app")
    ) {
      setupCoreFrames.push(
        measureAt(inl.rva, inl.name, "ui-startup", { allowFramelessLeaf: false }),
      );
    }
  }
  if (setupCoreFrames.length === 0) {
    throw new WindowsStackBudgetError({
      code: "MISSING_STARTUP_ANCHOR",
      arch: image.arch,
      category: "ui-startup",
      symbolName: "bibcode_desktop_lib::setup_desktop_app",
      message: `Missing required startup anchor bibcode_desktop_lib::setup_desktop_app (${image.arch})`,
    });
  }
  const setupTargetRvas = new Set<number>();
  for (const frame of setupCoreFrames) {
    setupTargetRvas.add(frame.beginAddress);
    setupTargetRvas.add(frame.functionRva);
  }
  interface PhysicalStartupHelperEntry {
    readonly anchor: "startup_backend_task" | "startup_update_checks_task";
    readonly measurement: PeFunctionStackMeasurement;
    readonly rvas: Set<number>;
  }
  const physicalStartupHelperFrames: PhysicalStartupHelperEntry[] = [];
  const physicalStartupHelperMap = new Map<string, PhysicalStartupHelperEntry>();
  for (const symRecord of [...sym.funcs, ...coveredPublicAliases]) {
    if (
      !isWorkerPollSymbolName(symRecord.name) &&
      !isTokioRuntimeTaskSymbol(symRecord.name) &&
      (containsAnchorName(symRecord.name, "startup_backend_task") ||
        containsAnchorName(symRecord.name, "startup_update_checks_task"))
    ) {
      setupTargetRvas.add(symRecord.rva);
      const m = measureAt(symRecord.rva, symRecord.name, "ui-startup");
      setupTargetRvas.add(m.beginAddress);
      const execPath = stripGenericArgs(symRecord.name);
      for (const anchor of ["startup_backend_task", "startup_update_checks_task"] as const) {
        if (executingPathContainsAnchor(execPath, anchor)) {
          const key = `${m.beginAddress}:${anchor}`;
          let existing = physicalStartupHelperMap.get(key);
          if (!existing) {
            existing = {
              anchor,
              measurement: m,
              rvas: new Set([m.beginAddress, symRecord.rva]),
            };
            physicalStartupHelperMap.set(key, existing);
            physicalStartupHelperFrames.push(existing);
          } else {
            existing.rvas.add(symRecord.rva);
          }
        }
      }
    }
  }
  const directOuterSetupFrames: PeFunctionStackMeasurement[] = [];
  const tailSetupClosures: PeFunctionStackMeasurement[] = [];
  for (const closure of topRunClosures) {
    if (closure.rva === dispatcherFn.rva) {
      continue;
    }
    const closureInlines = inlinesByParentRva.get(closure.rva) ?? [];
    const matchesByInline = closureInlines.some(
      (i) =>
        i.name &&
        !isWorkerPollSymbolName(i.name) &&
        !isTokioRuntimeTaskSymbol(i.name) &&
        (executingPathContainsAnchor(i.name, "setup_desktop_app") ||
          executingPathContainsAnchor(i.name, "startup_backend_task") ||
          executingPathContainsAnchor(i.name, "startup_update_checks_task")),
    );
    const closureMeasured = measureAt(closure.rva, closure.name, "ui-startup");
    const callSummary = inspectCallsInBudget(
      closureMeasured.beginAddress,
      closureMeasured.endAddress,
      setupTargetRvas,
      "ui-startup",
      closure.name,
    );
    if (matchesByInline || callSummary.hasDirectCall) {
      directOuterSetupFrames.push(closureMeasured);
    } else if (callSummary.hasTailCall) {
      tailSetupClosures.push(closureMeasured);
    }
  }
  const setupAppFrames: PeFunctionStackMeasurement[] = [
    ...setupCoreFrames,
    ...directOuterSetupFrames,
  ];

  // Detect direct and tail calls from startup callers to physical shared box_desktop_command / spawn frames (including covered PUBLIC aliases)
  interface PhysicalStartupCalleeEntry {
    readonly beginAddress: number;
    readonly rvas: Set<number>;
    readonly names: string[];
    readonly measurement: PeFunctionStackMeasurement;
  }
  const physicalBoxingMap = new Map<number, PhysicalStartupCalleeEntry>();
  const physicalSpawnMap = new Map<number, PhysicalStartupCalleeEntry>();
  const recordPhysicalStartupCallee = (
    map: Map<number, PhysicalStartupCalleeEntry>,
    rva: number,
    name: string,
  ): void => {
    const measurement = measureAt(rva, name, "ui-startup");
    let entry = map.get(measurement.beginAddress);
    if (!entry) {
      entry = {
        beginAddress: measurement.beginAddress,
        rvas: new Set([measurement.beginAddress, rva]),
        names: [name],
        measurement,
      };
      map.set(measurement.beginAddress, entry);
    } else {
      entry.rvas.add(rva);
      if (!entry.names.includes(name)) {
        entry.names.push(name);
      }
    }
  };
  for (const symRecord of [...sym.funcs, ...coveredPublicAliases]) {
    if (isWorkerPollSymbolName(symRecord.name) || isTokioRuntimeTaskSymbol(symRecord.name)) {
      continue;
    }
    const execPath = stripGenericArgs(symRecord.name);
    if (isDesktopBoxingExecPath(execPath)) {
      recordPhysicalStartupCallee(physicalBoxingMap, symRecord.rva, symRecord.name);
    } else if (isExactQualifiedFunctionPath(execPath, "tauri::async_runtime::spawn")) {
      recordPhysicalStartupCallee(physicalSpawnMap, symRecord.rva, symRecord.name);
    }
  }

  interface StartupCallerEntry {
    readonly caller: PeFunctionStackMeasurement;
    readonly liveStack: readonly PeFunctionStackMeasurement[];
    readonly anchorHint: string | undefined;
  }
  const startupCallerEntries: StartupCallerEntry[] = [];
  const startupCallerQueue: StartupCallerEntry[] = [];
  const visitedStartupCallerStates = new Set<string>();
  const enqueueStartupCallerEntry = (entry: StartupCallerEntry): void => {
    const liveStackKey = [...entry.liveStack]
      .map((f) => f.beginAddress)
      .sort((a, b) => a - b)
      .join(",");
    const stateKey = `${entry.caller.beginAddress}:${entry.anchorHint ?? ""}:${liveStackKey}`;
    if (visitedStartupCallerStates.has(stateKey)) {
      return;
    }
    visitedStartupCallerStates.add(stateKey);
    startupCallerEntries.push(entry);
    startupCallerQueue.push(entry);
  };
  for (const outer of distinctMeasurements(directOuterSetupFrames)) {
    enqueueStartupCallerEntry({ caller: outer, liveStack: [outer], anchorHint: undefined });
  }
  for (const core of distinctMeasurements(setupCoreFrames)) {
    const callingOuters = distinctMeasurements(directOuterSetupFrames).filter(
      (outer) =>
        outer.beginAddress !== core.beginAddress &&
        inspectCallsInBudget(
          outer.beginAddress,
          outer.endAddress,
          new Set([core.beginAddress, core.functionRva]),
          "ui-startup",
          outer.symbolName,
        ).hasDirectCall,
    );
    if (callingOuters.length > 0) {
      for (const outer of callingOuters) {
        enqueueStartupCallerEntry({
          caller: core,
          liveStack: distinctMeasurements([outer, core]),
          anchorHint: undefined,
        });
      }
    } else if (!directOuterSetupFrames.some((outer) => outer.beginAddress === core.beginAddress)) {
      enqueueStartupCallerEntry({ caller: core, liveStack: [core], anchorHint: undefined });
    }
  }

  interface HelperDirectCallPath {
    readonly anchor: "startup_backend_task" | "startup_update_checks_task";
    readonly frames: readonly PeFunctionStackMeasurement[];
  }
  const tailStartupCalleePaths: PeFunctionStackMeasurement[][] = [];
  const helperDirectCallPaths: HelperDirectCallPath[] = [];
  const calledStartupHelperBegins = new Set<number>();
  const physicalStartupHelperBegins = new Set<number>(
    physicalStartupHelperFrames.map((f) => f.measurement.beginAddress),
  );
  let callerQueueHead = 0;
  while (callerQueueHead < startupCallerQueue.length) {
    const callerEntry = startupCallerQueue[callerQueueHead++]!;
    for (const helperEntry of physicalStartupHelperFrames) {
      const helper = helperEntry.measurement;
      const summary = inspectCallsInBudget(
        callerEntry.caller.beginAddress,
        callerEntry.caller.endAddress,
        helperEntry.rvas,
        "ui-startup",
        callerEntry.caller.symbolName,
      );
      if (summary.hasDirectCall) {
        if (callerEntry.liveStack.some((f) => f.beginAddress === helper.beginAddress)) {
          throw new WindowsStackBudgetError({
            code: "RECURSIVE_STARTUP_HELPER",
            arch: image.arch,
            category: "ui-startup",
            symbolName: helper.symbolName,
            message: `Recursive direct call to active startup helper ${helper.symbolName} from ${callerEntry.caller.symbolName} (${image.arch})`,
          });
        }
        calledStartupHelperBegins.add(helper.beginAddress);
        const liveWithHelper = distinctMeasurements([...callerEntry.liveStack, helper]);
        helperDirectCallPaths.push({ anchor: helperEntry.anchor, frames: liveWithHelper });
        enqueueStartupCallerEntry({
          caller: helper,
          liveStack: liveWithHelper,
          anchorHint: helperEntry.anchor,
        });
      }
      if (summary.hasTailCall) {
        const liveWithoutCaller = callerEntry.liveStack.filter(
          (f) => f.beginAddress !== callerEntry.caller.beginAddress,
        );
        if (liveWithoutCaller.some((f) => f.beginAddress === helper.beginAddress)) {
          throw new WindowsStackBudgetError({
            code: "RECURSIVE_STARTUP_HELPER",
            arch: image.arch,
            category: "ui-startup",
            symbolName: helper.symbolName,
            message: `Recursive tail call to active startup helper ${helper.symbolName} from ${callerEntry.caller.symbolName} (${image.arch})`,
          });
        }
        calledStartupHelperBegins.add(helper.beginAddress);
        const liveWithTailHelper = distinctMeasurements([...liveWithoutCaller, helper]);
        tailStartupCalleePaths.push(liveWithTailHelper);
        enqueueStartupCallerEntry({
          caller: helper,
          liveStack: liveWithTailHelper,
          anchorHint: helperEntry.anchor,
        });
      }
    }
    const liveWithoutCaller = callerEntry.liveStack.filter(
      (f) => f.beginAddress !== callerEntry.caller.beginAddress,
    );
    for (const activeFrame of callerEntry.liveStack) {
      if (physicalStartupHelperBegins.has(activeFrame.beginAddress)) {
        continue;
      }
      const activeSummary = inspectCallsInBudget(
        callerEntry.caller.beginAddress,
        callerEntry.caller.endAddress,
        new Set([activeFrame.beginAddress, activeFrame.functionRva]),
        "ui-startup",
        callerEntry.caller.symbolName,
      );
      if (activeSummary.hasDirectCall) {
        throw new WindowsStackBudgetError({
          code: "RECURSIVE_STARTUP_HELPER",
          arch: image.arch,
          category: "ui-startup",
          symbolName: activeFrame.symbolName,
          message: `Recursive direct call to active startup frame ${activeFrame.symbolName} from ${callerEntry.caller.symbolName} (${image.arch})`,
        });
      }
      if (
        activeSummary.hasTailCall &&
        liveWithoutCaller.some((f) => f.beginAddress === activeFrame.beginAddress)
      ) {
        throw new WindowsStackBudgetError({
          code: "RECURSIVE_STARTUP_HELPER",
          arch: image.arch,
          category: "ui-startup",
          symbolName: activeFrame.symbolName,
          message: `Recursive tail call to active startup frame ${activeFrame.symbolName} from ${callerEntry.caller.symbolName} (${image.arch})`,
        });
      }
    }
  }

  interface StartupDirectCallPath {
    readonly frames: readonly PeFunctionStackMeasurement[];
    readonly names: readonly string[];
    readonly anchorHint: string | undefined;
  }
  const directStartupCallPaths: StartupDirectCallPath[] = [];
  const directlyCalledCalleeBegins = new Set<number>();
  const tailCalledCalleeBegins = new Set<number>();
  const calleeReachPathsByBegin = new Map<number, PeFunctionStackMeasurement[][]>();
  const recordCalleeReachPath = (
    calleeBegin: number,
    frames: readonly PeFunctionStackMeasurement[],
  ): void => {
    let list = calleeReachPathsByBegin.get(calleeBegin);
    if (!list) {
      list = [];
      calleeReachPathsByBegin.set(calleeBegin, list);
    }
    list.push(distinctMeasurements(frames));
  };

  for (const callerEntry of startupCallerEntries) {
    for (const boxEntry of physicalBoxingMap.values()) {
      const boxSummary = inspectCallsInBudget(
        callerEntry.caller.beginAddress,
        callerEntry.caller.endAddress,
        boxEntry.rvas,
        "ui-startup",
        callerEntry.caller.symbolName,
      );
      if (boxSummary.hasDirectCall) {
        directlyCalledCalleeBegins.add(boxEntry.beginAddress);
        const liveWithBox = distinctMeasurements([...callerEntry.liveStack, boxEntry.measurement]);
        recordCalleeReachPath(boxEntry.beginAddress, liveWithBox);
        let boxHadDirectSpawn = false;
        for (const spawnEntry of physicalSpawnMap.values()) {
          const spawnSummary = inspectCallsInBudget(
            boxEntry.measurement.beginAddress,
            boxEntry.measurement.endAddress,
            spawnEntry.rvas,
            "ui-startup",
            boxEntry.measurement.symbolName,
          );
          if (spawnSummary.hasDirectCall) {
            boxHadDirectSpawn = true;
            directlyCalledCalleeBegins.add(spawnEntry.beginAddress);
            const liveWithBoxAndSpawn = distinctMeasurements([
              ...liveWithBox,
              spawnEntry.measurement,
            ]);
            recordCalleeReachPath(spawnEntry.beginAddress, liveWithBoxAndSpawn);
            directStartupCallPaths.push({
              frames: liveWithBoxAndSpawn,
              names: [...boxEntry.names, ...spawnEntry.names],
              anchorHint: callerEntry.anchorHint,
            });
          }
          if (spawnSummary.hasTailCall) {
            tailCalledCalleeBegins.add(spawnEntry.beginAddress);
            // boxEntry pops on tail jump to spawnEntry; frames beneath boxEntry remain live.
            const tailFrames = distinctMeasurements([
              ...callerEntry.liveStack.filter((f) => f.beginAddress !== boxEntry.beginAddress),
              spawnEntry.measurement,
            ]);
            recordCalleeReachPath(spawnEntry.beginAddress, tailFrames);
            tailStartupCalleePaths.push(tailFrames);
          }
        }
        if (!boxHadDirectSpawn) {
          directStartupCallPaths.push({
            frames: liveWithBox,
            names: boxEntry.names,
            anchorHint: callerEntry.anchorHint,
          });
        }
      }
      if (boxSummary.hasTailCall) {
        tailCalledCalleeBegins.add(boxEntry.beginAddress);
        const liveBeneathBox = callerEntry.liveStack.filter(
          (f) => f.beginAddress !== callerEntry.caller.beginAddress,
        );
        const liveWithTailBox = distinctMeasurements([...liveBeneathBox, boxEntry.measurement]);
        recordCalleeReachPath(boxEntry.beginAddress, liveWithTailBox);
        for (const spawnEntry of physicalSpawnMap.values()) {
          const spawnSummary = inspectCallsInBudget(
            boxEntry.measurement.beginAddress,
            boxEntry.measurement.endAddress,
            spawnEntry.rvas,
            "ui-startup",
            boxEntry.measurement.symbolName,
          );
          if (spawnSummary.hasDirectCall) {
            directlyCalledCalleeBegins.add(spawnEntry.beginAddress);
            const tailBoxDirectSpawn = distinctMeasurements([
              ...liveBeneathBox,
              boxEntry.measurement,
              spawnEntry.measurement,
            ]);
            recordCalleeReachPath(spawnEntry.beginAddress, tailBoxDirectSpawn);
            tailStartupCalleePaths.push(tailBoxDirectSpawn);
          }
          if (spawnSummary.hasTailCall) {
            tailCalledCalleeBegins.add(spawnEntry.beginAddress);
            const tailSpawn = distinctMeasurements([...liveBeneathBox, spawnEntry.measurement]);
            recordCalleeReachPath(spawnEntry.beginAddress, tailSpawn);
            tailStartupCalleePaths.push(tailSpawn);
          }
        }
        tailStartupCalleePaths.push(liveWithTailBox);
      }
    }

    for (const spawnEntry of physicalSpawnMap.values()) {
      const spawnSummary = inspectCallsInBudget(
        callerEntry.caller.beginAddress,
        callerEntry.caller.endAddress,
        spawnEntry.rvas,
        "ui-startup",
        callerEntry.caller.symbolName,
      );
      if (spawnSummary.hasDirectCall) {
        directlyCalledCalleeBegins.add(spawnEntry.beginAddress);
        const liveWithSpawn = distinctMeasurements([
          ...callerEntry.liveStack,
          spawnEntry.measurement,
        ]);
        recordCalleeReachPath(spawnEntry.beginAddress, liveWithSpawn);
        directStartupCallPaths.push({
          frames: liveWithSpawn,
          names: spawnEntry.names,
          anchorHint: callerEntry.anchorHint,
        });
      }
      if (spawnSummary.hasTailCall) {
        tailCalledCalleeBegins.add(spawnEntry.beginAddress);
        const liveBeneathSpawn = callerEntry.liveStack.filter(
          (f) => f.beginAddress !== callerEntry.caller.beginAddress,
        );
        const tailSpawn = distinctMeasurements([...liveBeneathSpawn, spawnEntry.measurement]);
        recordCalleeReachPath(spawnEntry.beginAddress, tailSpawn);
        tailStartupCalleePaths.push(tailSpawn);
      }
    }
  }

  const physicalCalleeBegins = new Set<number>([
    ...physicalBoxingMap.keys(),
    ...physicalSpawnMap.keys(),
  ]);
  const tailOnlyCalleeBegins = new Set<number>(
    [...tailCalledCalleeBegins].filter((b) => !directlyCalledCalleeBegins.has(b)),
  );

  const startupCallerBegins = new Set<number>([
    ...setupAppFrames.map((f) => f.beginAddress),
    ...startupCallerEntries.map((entry) => entry.caller.beginAddress),
    ...directlyCalledCalleeBegins,
    ...tailCalledCalleeBegins,
  ]);

  const measureStartupTask = (
    anchorName: string,
  ): { readonly totalBytes: number; readonly frames: PeFunctionStackMeasurement[] } => {
    const otherAnchorName =
      anchorName === "startup_backend_task" ? "startup_update_checks_task" : "startup_backend_task";
    const uiSpawn: PeFunctionStackMeasurement[] = [];
    const uncalledAnchorCallees: PeFunctionStackMeasurement[] = [];
    const inlineCalleeBegins = new Set<number>();
    const workerBodies: PeFunctionStackMeasurement[] = [];
    const classifyRecord = (
      rva: number,
      name: string,
      isInline: boolean,
      parentFuncName?: string,
      parentFuncRva?: number,
    ): void => {
      if (!containsAnchorName(name, anchorName) || isTokioRuntimeTaskSymbol(name)) {
        return;
      }
      if (isWorkerPollSymbolName(name)) {
        if (executingPathContainsAnchor(name, anchorName)) {
          const m = measureAt(rva, name, "worker-single", { allowFramelessLeaf: false });
          workerBodies.push(m);
          pushWorkerSingleTarget(name, m);
        }
        return;
      }
      if (isInline && isWorkerParent(parentFuncName, parentFuncRva, rva)) {
        return;
      }
      const execPath = stripGenericArgs(name);
      const isHelperExec = containsAnchorName(execPath, anchorName);
      const isSetupExec = containsAnchorName(execPath, "setup_desktop_app");
      const isSpawnOrBoxExec =
        isExactQualifiedFunctionPath(execPath, "tauri::async_runtime::spawn") ||
        isDesktopBoxingExecPath(execPath);
      if (!isHelperExec && !isSetupExec && !isSpawnOrBoxExec) {
        return;
      }
      const m = measureAt(rva, name, "ui-startup");
      if (isInline) {
        if (startupCallerBegins.has(m.beginAddress)) {
          uiSpawn.push(m);
          if (physicalCalleeBegins.has(m.beginAddress)) {
            inlineCalleeBegins.add(m.beginAddress);
          }
        }
      } else if (isHelperExec) {
        if (calledStartupHelperBegins.has(m.beginAddress)) {
          uiSpawn.push(m);
        }
      } else if (isSetupExec) {
        if (startupCallerBegins.has(m.beginAddress)) {
          uiSpawn.push(m);
        }
      } else if (
        directlyCalledCalleeBegins.has(m.beginAddress) ||
        tailOnlyCalleeBegins.has(m.beginAddress)
      ) {
        uiSpawn.push(m);
      } else {
        uncalledAnchorCallees.push(m);
      }
    };
    for (const fn of sym.funcs) {
      classifyRecord(fn.rva, fn.name, false);
    }
    for (const pub of coveredPublicAliases) {
      classifyRecord(pub.rva, pub.name, false);
    }
    for (const inl of sym.inlines) {
      if (inl.name) {
        classifyRecord(inl.rva, inl.name, true, inl.parentFuncName, inl.parentFuncRva);
      }
    }
    if (workerBodies.length === 0) {
      throw new WindowsStackBudgetError({
        code: "MISSING_STARTUP_WORKER",
        arch: image.arch,
        category: "worker-coverage",
        symbolName: anchorName,
        message: `Missing required startup worker poll body for ${anchorName} (${image.arch})`,
      });
    }
    if (uiSpawn.length === 0) {
      throw new WindowsStackBudgetError({
        code: "MISSING_STARTUP_SPAWN",
        arch: image.arch,
        category: "ui-startup",
        symbolName: anchorName,
        message: `Missing required startup spawn site for ${anchorName} (${image.arch})`,
      });
    }

    const baseAnchorFrames = distinctMeasurements([
      ...setupAppFrames,
      ...uiSpawn.filter(
        (m) =>
          !physicalCalleeBegins.has(m.beginAddress) &&
          !physicalStartupHelperBegins.has(m.beginAddress),
      ),
    ]);
    const candidatePaths: PeFunctionStackMeasurement[][] = [baseAnchorFrames];

    for (const helperPath of helperDirectCallPaths) {
      if (helperPath.anchor === anchorName) {
        candidatePaths.push(distinctMeasurements(helperPath.frames));
      }
    }

    for (const inlineCalleeBegin of inlineCalleeBegins) {
      for (const reachPath of calleeReachPathsByBegin.get(inlineCalleeBegin) ?? []) {
        candidatePaths.push(reachPath);
      }
    }

    for (const m of [...uiSpawn, ...uncalledAnchorCallees]) {
      if (
        physicalCalleeBegins.has(m.beginAddress) &&
        !directlyCalledCalleeBegins.has(m.beginAddress) &&
        !tailOnlyCalleeBegins.has(m.beginAddress)
      ) {
        candidatePaths.push(distinctMeasurements([...baseAnchorFrames, m]));
        for (const helperPath of helperDirectCallPaths) {
          if (helperPath.anchor === anchorName) {
            candidatePaths.push(distinctMeasurements([...helperPath.frames, m]));
          }
        }
        for (const inlineCalleeBegin of inlineCalleeBegins) {
          for (const reachPath of calleeReachPathsByBegin.get(inlineCalleeBegin) ?? []) {
            candidatePaths.push(distinctMeasurements([...reachPath, m]));
          }
        }
      }
    }

    for (const callPath of directStartupCallPaths) {
      if (callPath.anchorHint !== undefined && callPath.anchorHint !== anchorName) {
        continue;
      }
      const attributedToAnchor =
        callPath.names.some((n) => containsAnchorName(n, anchorName)) ||
        !callPath.names.some((n) => containsAnchorName(n, otherAnchorName));
      if (attributedToAnchor) {
        candidatePaths.push(distinctMeasurements(callPath.frames));
      }
    }

    let bestFrames = candidatePaths[0]!;
    let bestBytes = sumDistinctMeasurements(bestFrames);
    for (let i = 1; i < candidatePaths.length; i += 1) {
      const pathFrames = candidatePaths[i]!;
      const bytes = sumDistinctMeasurements(pathFrames);
      if (bytes > bestBytes) {
        bestBytes = bytes;
        bestFrames = pathFrames;
      }
    }
    return {
      totalBytes: bestBytes,
      frames: bestFrames,
    };
  };

  const startupBackend = measureStartupTask("startup_backend_task");
  const startupUpdate = measureStartupTask("startup_update_checks_task");
  const worstStartup =
    startupBackend.totalBytes >= startupUpdate.totalBytes ? startupBackend : startupUpdate;
  let startupTotalBytes = worstStartup.totalBytes;
  let worstStartupFrames = worstStartup.frames;
  for (const tailClosure of tailSetupClosures) {
    if (tailClosure.totalBytes > startupTotalBytes) {
      startupTotalBytes = tailClosure.totalBytes;
      worstStartupFrames = [tailClosure];
    }
  }
  for (const tailPath of tailStartupCalleePaths) {
    const tailBytes = sumDistinctMeasurements(tailPath);
    if (tailBytes > startupTotalBytes) {
      startupTotalBytes = tailBytes;
      worstStartupFrames = tailPath;
    }
  }
  if (startupTotalBytes > UI_STACK_BUDGET_BYTES) {
    const symbolList = worstStartupFrames.map((f) => f.symbolName).join(" + ");
    throw new WindowsStackBudgetError({
      code: "UI_STARTUP_STACK_EXCEEDED",
      arch: image.arch,
      category: "ui-startup",
      symbolName: symbolList || "bibcode_desktop_lib::setup_desktop_app",
      measuredBytes: startupTotalBytes,
      budgetBytes: UI_STACK_BUDGET_BYTES,
      message: `${image.arch} ui-startup stack budget exceeded (${formatContributingSymbols(worstStartupFrames)}): ${startupTotalBytes} > ${UI_STACK_BUDGET_BYTES}`,
    });
  }

  // 3. Exit path: handle_desktop_run_event (+ outer .run closure if distinct) + tauri::async_runtime::block_on + prepare_desktop_runtime_for_exit
  const collectAnchorFrames = (
    anchorPredicate: (name: string) => boolean,
    category: string,
    allowFramelessLeaf = true,
  ): PeFunctionStackMeasurement[] => {
    const out: PeFunctionStackMeasurement[] = [];
    for (const fn of sym.funcs) {
      if (anchorPredicate(fn.name)) {
        out.push(measureAt(fn.rva, fn.name, category, { allowFramelessLeaf }));
      }
    }
    for (const inl of sym.inlines) {
      if (
        inl.name &&
        !isWorkerParent(inl.parentFuncName, inl.parentFuncRva, inl.rva) &&
        anchorPredicate(inl.name)
      ) {
        out.push(measureAt(inl.rva, inl.name, category, { allowFramelessLeaf }));
      }
    }
    return out;
  };

  const runEventFrames = collectAnchorFrames(
    (name) =>
      !isWorkerPollSymbolName(name) &&
      executingPathContainsAnchor(name, "handle_desktop_run_event"),
    "ui-exit",
    false,
  );
  if (runEventFrames.length === 0) {
    throw new WindowsStackBudgetError({
      code: "MISSING_EXIT_ANCHOR",
      arch: image.arch,
      category: "ui-exit",
      symbolName: "bibcode_desktop_lib::handle_desktop_run_event",
      message: `Missing required exit anchor bibcode_desktop_lib::handle_desktop_run_event (${image.arch})`,
    });
  }
  const prepareExitFrames = collectAnchorFrames(
    (name) => executingPathContainsAnchor(name, "prepare_desktop_runtime_for_exit"),
    "ui-exit",
    false,
  );
  if (prepareExitFrames.length === 0) {
    throw new WindowsStackBudgetError({
      code: "MISSING_EXIT_PREPARE",
      arch: image.arch,
      category: "ui-exit",
      symbolName: "bibcode_desktop_lib::prepare_desktop_runtime_for_exit",
      message: `Missing required exit anchor bibcode_desktop_lib::prepare_desktop_runtime_for_exit (${image.arch})`,
    });
  }

  const allBlockOnRecords: {
    readonly rva: number;
    readonly size: number | undefined;
    readonly inlineDepth: number | undefined;
    readonly name: string;
    readonly isInline: boolean;
    readonly parentFuncRva: number | undefined;
  }[] = [];
  for (const fn of sym.funcs) {
    if (
      !isWorkerPollSymbolName(fn.name) &&
      isExactQualifiedFunctionPath(stripGenericArgs(fn.name), "tauri::async_runtime::block_on")
    ) {
      allBlockOnRecords.push({
        rva: fn.rva,
        size: undefined,
        inlineDepth: undefined,
        name: fn.name,
        isInline: false,
        parentFuncRva: undefined,
      });
    }
  }
  for (const pub of coveredPublicAliases) {
    if (
      !isWorkerPollSymbolName(pub.name) &&
      isExactQualifiedFunctionPath(stripGenericArgs(pub.name), "tauri::async_runtime::block_on")
    ) {
      allBlockOnRecords.push({
        rva: pub.rva,
        size: undefined,
        inlineDepth: undefined,
        name: pub.name,
        isInline: false,
        parentFuncRva: undefined,
      });
    }
  }
  for (const inl of sym.inlines) {
    if (
      inl.name &&
      !isWorkerParent(inl.parentFuncName, inl.parentFuncRva, inl.rva) &&
      isExactQualifiedFunctionPath(stripGenericArgs(inl.name), "tauri::async_runtime::block_on")
    ) {
      allBlockOnRecords.push({
        rva: inl.rva,
        size: inl.size,
        inlineDepth: inl.inlineDepth,
        name: inl.name,
        isInline: true,
        parentFuncRva: inl.parentFuncRva,
      });
    }
  }

  const exitCallTargetRvas = new Set<number>();
  for (const frame of [...runEventFrames, ...prepareExitFrames]) {
    exitCallTargetRvas.add(frame.beginAddress);
    exitCallTargetRvas.add(frame.functionRva);
  }
  for (const rec of allBlockOnRecords) {
    if (containsAnchorName(rec.name, "prepare_desktop_runtime_for_exit")) {
      const coveringPdataBegin = findCoveringPdataCandidate(image, rec.rva)?.beginAddress;
      const matchesInlinePdata = (addr: number): boolean =>
        !rec.isInline ||
        coveringPdataBegin === undefined ||
        findCoveringPdataCandidate(image, addr)?.beginAddress === coveringPdataBegin;
      exitCallTargetRvas.add(rec.rva);
      if (rec.parentFuncRva !== undefined && matchesInlinePdata(rec.parentFuncRva)) {
        exitCallTargetRvas.add(rec.parentFuncRva);
      }
      const coveringRva = findCoveringFuncRva(rec.rva);
      if (coveringRva !== undefined && matchesInlinePdata(coveringRva)) {
        exitCallTargetRvas.add(coveringRva);
      }
      if (coveringPdataBegin !== undefined) {
        exitCallTargetRvas.add(coveringPdataBegin);
      }
    }
  }
  const outerRunFrames: PeFunctionStackMeasurement[] = [];
  const tailOuterRunFrames: PeFunctionStackMeasurement[] = [];
  for (const closure of topRunClosures) {
    if (closure.rva === dispatcherFn.rva) {
      continue;
    }
    const closureInlines = inlinesByParentRva.get(closure.rva) ?? [];
    const matchesByInline = closureInlines.some(
      (i) =>
        i.name &&
        !isTokioRuntimeTaskSymbol(i.name) &&
        (executingPathContainsAnchor(i.name, "handle_desktop_run_event") ||
          executingPathContainsAnchor(i.name, "prepare_desktop_runtime_for_exit")),
    );
    const closureMeasured = measureAt(closure.rva, closure.name, "ui-exit");
    const callSummary = inspectCallsInBudget(
      closureMeasured.beginAddress,
      closureMeasured.endAddress,
      exitCallTargetRvas,
      "ui-exit",
      closure.name,
    );
    if (matchesByInline || callSummary.hasDirectCall) {
      outerRunFrames.push(closureMeasured);
    } else if (callSummary.hasTailCall) {
      tailOuterRunFrames.push(closureMeasured);
    }
  }

  const stillLiveOutersFor = (caller: PeFunctionStackMeasurement): PeFunctionStackMeasurement[] =>
    outerRunFrames.filter((outer) => {
      if (outer.beginAddress === caller.beginAddress) {
        return false;
      }
      return inspectCallsInBudget(
        outer.beginAddress,
        outer.endAddress,
        new Set([caller.beginAddress, caller.functionRva]),
        "ui-exit",
        outer.symbolName,
      ).hasDirectCall;
    });

  const directExitCallers = distinctMeasurements([...runEventFrames, ...outerRunFrames]);
  const allExitCallers = distinctMeasurements([...directExitCallers, ...tailOuterRunFrames]);
  const exitNonBlockOnBegins = new Set<number>([
    ...runEventFrames.map((f) => f.beginAddress),
    ...outerRunFrames.map((f) => f.beginAddress),
    ...prepareExitFrames.map((f) => f.beginAddress),
  ]);
  const prepareExitTargetRvas = new Set<number>();
  for (const frame of prepareExitFrames) {
    prepareExitTargetRvas.add(frame.beginAddress);
    prepareExitTargetRvas.add(frame.functionRva);
  }
  const directExitBlockOnFrames: PeFunctionStackMeasurement[] = [];
  const exitCandidatePaths: PeFunctionStackMeasurement[][] = [];
  let sawAnyExitBlockOn = false;

  for (const rec of allBlockOnRecords) {
    const refsPrepare = containsAnchorName(rec.name, "prepare_desktop_runtime_for_exit");
    const coveringPdataBegin = findCoveringPdataCandidate(image, rec.rva)?.beginAddress;
    const callerCoversRec = (caller: PeFunctionStackMeasurement): boolean =>
      (rec.rva >= caller.beginAddress && rec.rva < caller.endAddress) ||
      ((coveringPdataBegin === undefined || coveringPdataBegin === caller.beginAddress) &&
        rec.parentFuncRva !== undefined &&
        (rec.parentFuncRva === caller.beginAddress || rec.parentFuncRva === caller.functionRva));

    if (rec.isInline) {
      if (allExitCallers.some(callerCoversRec)) {
        if (rec.name.includes("<") && !refsPrepare) {
          continue;
        }
        const recMeasurement = measureAt(rec.rva, rec.name, "ui-exit");
        sawAnyExitBlockOn = true;
        directExitBlockOnFrames.push(recMeasurement);
        continue;
      }
      if (rec.name.includes("<") && !refsPrepare) {
        continue;
      }
    }

    const coveringRva = findCoveringFuncRva(rec.rva);
    const includeInlineAddr = (addr: number): boolean =>
      coveringPdataBegin === undefined ||
      findCoveringPdataCandidate(image, addr)?.beginAddress === coveringPdataBegin;
    const targetSet = rec.isInline
      ? new Set([
          ...(rec.parentFuncRva !== undefined && includeInlineAddr(rec.parentFuncRva)
            ? [rec.parentFuncRva]
            : []),
          ...(coveringRva !== undefined && includeInlineAddr(coveringRva) ? [coveringRva] : []),
          ...(coveringPdataBegin !== undefined ? [coveringPdataBegin] : []),
        ])
      : new Set([
          rec.rva,
          ...(coveringRva !== undefined ? [coveringRva] : []),
          ...(coveringPdataBegin !== undefined ? [coveringPdataBegin] : []),
        ]);

    const runCallerEdges: {
      readonly runCaller: PeFunctionStackMeasurement;
      readonly liveOuters: readonly PeFunctionStackMeasurement[];
      readonly hasDirectCall: boolean;
      readonly hasTailCall: boolean;
    }[] = [];
    const outerCallerEdges: {
      readonly outerCaller: PeFunctionStackMeasurement;
      readonly hasDirectCall: boolean;
      readonly hasTailCall: boolean;
    }[] = [];
    const tailOuterEdges: {
      readonly tailOuter: PeFunctionStackMeasurement;
      readonly hasDirectCall: boolean;
      readonly hasTailCall: boolean;
    }[] = [];

    for (const runCaller of distinctMeasurements(runEventFrames)) {
      const callSummary = inspectCallsInBudget(
        runCaller.beginAddress,
        runCaller.endAddress,
        targetSet,
        "ui-exit",
        runCaller.symbolName,
      );
      if (callSummary.hasDirectCall || callSummary.hasTailCall) {
        runCallerEdges.push({
          runCaller,
          liveOuters: stillLiveOutersFor(runCaller),
          hasDirectCall: callSummary.hasDirectCall,
          hasTailCall: callSummary.hasTailCall,
        });
      }
    }
    for (const outerCaller of distinctMeasurements(outerRunFrames)) {
      const callSummary = inspectCallsInBudget(
        outerCaller.beginAddress,
        outerCaller.endAddress,
        targetSet,
        "ui-exit",
        outerCaller.symbolName,
      );
      if (callSummary.hasDirectCall || callSummary.hasTailCall) {
        outerCallerEdges.push({
          outerCaller,
          hasDirectCall: callSummary.hasDirectCall,
          hasTailCall: callSummary.hasTailCall,
        });
      }
    }
    for (const tailOuter of distinctMeasurements(tailOuterRunFrames)) {
      const callSummary = inspectCallsInBudget(
        tailOuter.beginAddress,
        tailOuter.endAddress,
        targetSet,
        "ui-exit",
        tailOuter.symbolName,
      );
      if (callSummary.hasDirectCall || callSummary.hasTailCall) {
        tailOuterEdges.push({
          tailOuter,
          hasDirectCall: callSummary.hasDirectCall,
          hasTailCall: callSummary.hasTailCall,
        });
      }
    }

    const hasAnyCallerEdge =
      runCallerEdges.length > 0 || outerCallerEdges.length > 0 || tailOuterEdges.length > 0;
    const hasTailCallerEdge =
      runCallerEdges.some((e) => e.hasTailCall) ||
      outerCallerEdges.some((e) => e.hasTailCall) ||
      tailOuterEdges.some((e) => e.hasTailCall);

    if (!hasAnyCallerEdge && (rec.isInline || !refsPrepare)) {
      // Never disassemble uncalled functions containing inline/unrelated block_on (Codex #9).
      continue;
    }

    const recMeasurement = measureAt(rec.rva, rec.name, "ui-exit");

    let parentTailOnlyToPrepare = false;
    if (rec.isInline) {
      const parentCallsPrepare = inspectCallsInBudget(
        recMeasurement.beginAddress,
        recMeasurement.endAddress,
        prepareExitTargetRvas,
        "ui-exit",
        recMeasurement.symbolName,
      );
      const recEnd = rec.rva + Math.max(1, rec.size ?? 1);
      const hasNestedPrepareInline = sym.inlines.some((inl) => {
        if (
          !inl.name ||
          isWorkerParent(inl.parentFuncName, inl.parentFuncRva, inl.rva) ||
          !executingPathContainsAnchor(inl.name, "prepare_desktop_runtime_for_exit")
        ) {
          return false;
        }
        if (rec.inlineDepth === undefined || inl.inlineDepth <= rec.inlineDepth) {
          return false;
        }
        if (inl.rva < recMeasurement.beginAddress || inl.rva >= recMeasurement.endAddress) {
          return false;
        }
        const inlEnd = inl.rva + Math.max(1, inl.size);
        return inl.rva < recEnd && inlEnd > rec.rva;
      });
      if (
        !refsPrepare &&
        !hasNestedPrepareInline &&
        !parentCallsPrepare.hasDirectCall &&
        !parentCallsPrepare.hasTailCall
      ) {
        continue;
      }
      parentTailOnlyToPrepare =
        !hasNestedPrepareInline &&
        parentCallsPrepare.hasTailCall &&
        !parentCallsPrepare.hasDirectCall;
    }

    for (const edge of runCallerEdges) {
      sawAnyExitBlockOn = true;
      if (edge.hasDirectCall) {
        if (parentTailOnlyToPrepare) {
          exitCandidatePaths.push(
            distinctMeasurements([...edge.liveOuters, edge.runCaller, recMeasurement]),
          );
          exitCandidatePaths.push(
            distinctMeasurements([...edge.liveOuters, edge.runCaller, ...prepareExitFrames]),
          );
        } else {
          directExitBlockOnFrames.push(recMeasurement);
          exitCandidatePaths.push(
            distinctMeasurements([
              ...edge.liveOuters,
              edge.runCaller,
              recMeasurement,
              ...prepareExitFrames,
            ]),
          );
        }
      }
      if (edge.hasTailCall) {
        // runCaller pops on tail jump to block_on; any outer .run closure that directly called runCaller stays live!
        exitCandidatePaths.push(distinctMeasurements([...edge.liveOuters, edge.runCaller]));
        if (parentTailOnlyToPrepare) {
          exitCandidatePaths.push(distinctMeasurements([...edge.liveOuters, recMeasurement]));
          exitCandidatePaths.push(distinctMeasurements([...edge.liveOuters, ...prepareExitFrames]));
        } else {
          exitCandidatePaths.push(
            distinctMeasurements([...edge.liveOuters, recMeasurement, ...prepareExitFrames]),
          );
        }
      }
    }
    for (const edge of outerCallerEdges) {
      sawAnyExitBlockOn = true;
      if (edge.hasDirectCall) {
        if (parentTailOnlyToPrepare) {
          exitCandidatePaths.push(distinctMeasurements([edge.outerCaller, recMeasurement]));
          exitCandidatePaths.push(distinctMeasurements([edge.outerCaller, ...prepareExitFrames]));
        } else {
          directExitBlockOnFrames.push(recMeasurement);
        }
      }
      if (edge.hasTailCall) {
        exitCandidatePaths.push(distinctMeasurements([...runEventFrames, ...outerRunFrames]));
        if (parentTailOnlyToPrepare) {
          exitCandidatePaths.push([recMeasurement]);
          exitCandidatePaths.push(distinctMeasurements([...prepareExitFrames]));
        } else {
          exitCandidatePaths.push(distinctMeasurements([recMeasurement, ...prepareExitFrames]));
        }
      }
    }
    for (const edge of tailOuterEdges) {
      sawAnyExitBlockOn = true;
      if (edge.hasDirectCall) {
        if (parentTailOnlyToPrepare) {
          exitCandidatePaths.push(distinctMeasurements([edge.tailOuter, recMeasurement]));
          exitCandidatePaths.push(distinctMeasurements([edge.tailOuter, ...prepareExitFrames]));
        } else {
          exitCandidatePaths.push(
            distinctMeasurements([edge.tailOuter, recMeasurement, ...prepareExitFrames]),
          );
        }
      }
      if (edge.hasTailCall) {
        exitCandidatePaths.push([edge.tailOuter]);
        if (parentTailOnlyToPrepare) {
          exitCandidatePaths.push([recMeasurement]);
          exitCandidatePaths.push(distinctMeasurements([...prepareExitFrames]));
        } else {
          exitCandidatePaths.push(distinctMeasurements([recMeasurement, ...prepareExitFrames]));
        }
      }
    }
    if (!rec.isInline && !hasAnyCallerEdge && refsPrepare && !hasTailCallerEdge) {
      sawAnyExitBlockOn = true;
      directExitBlockOnFrames.push(recMeasurement);
    }
  }
  if (!sawAnyExitBlockOn) {
    throw new WindowsStackBudgetError({
      code: "MISSING_EXIT_BLOCK_ON",
      arch: image.arch,
      category: "ui-exit",
      symbolName: "tauri::async_runtime::block_on",
      message: `Missing required exit anchor tauri::async_runtime::block_on (${image.arch})`,
    });
  }

  if (directExitBlockOnFrames.length > 0) {
    const worstDirectBlockOn = pickWorstMeasurement(directExitBlockOnFrames, exitNonBlockOnBegins);
    exitCandidatePaths.push(
      distinctMeasurements([
        ...runEventFrames,
        ...outerRunFrames,
        ...(worstDirectBlockOn ? [worstDirectBlockOn] : []),
        ...prepareExitFrames,
      ]),
    );
  }
  for (const tailClosure of tailOuterRunFrames) {
    exitCandidatePaths.push([tailClosure]);
  }

  let exitTotalBytes = 0;
  let worstExitFrames: PeFunctionStackMeasurement[] = [];
  for (const pathFrames of exitCandidatePaths) {
    const bytes = sumDistinctMeasurements(pathFrames);
    if (bytes > exitTotalBytes || worstExitFrames.length === 0) {
      exitTotalBytes = bytes;
      worstExitFrames = pathFrames;
    }
  }
  if (exitTotalBytes > UI_STACK_BUDGET_BYTES) {
    const symbolList = worstExitFrames.map((f) => f.symbolName).join(" + ");
    throw new WindowsStackBudgetError({
      code: "UI_EXIT_STACK_EXCEEDED",
      arch: image.arch,
      category: "ui-exit",
      symbolName: symbolList || "bibcode_desktop_lib::handle_desktop_run_event",
      measuredBytes: exitTotalBytes,
      budgetBytes: UI_STACK_BUDGET_BYTES,
      message: `${image.arch} ui-exit stack budget exceeded (${formatContributingSymbols(worstExitFrames)}): ${exitTotalBytes} > ${UI_STACK_BUDGET_BYTES}`,
    });
  }

  // 4. Worker runtime vtable anchors + pair & single ceilings
  if (!sawAnyRawPoll) {
    throw new WindowsStackBudgetError({
      code: "MISSING_TOKIO_RAW_POLL",
      arch: image.arch,
      category: "worker-pair",
      symbolName: "tokio::runtime::task::raw::poll",
      message: `Missing required worker anchor tokio::runtime::task::raw::poll (${image.arch})`,
    });
  }
  if (workerShutdownFrames.length === 0) {
    throw new WindowsStackBudgetError({
      code: "MISSING_TOKIO_RAW_SHUTDOWN",
      arch: image.arch,
      category: "worker-single",
      symbolName: "tokio::runtime::task::raw::shutdown",
      message: `Missing required worker anchor tokio::runtime::task::raw::shutdown (${image.arch})`,
    });
  }
  if (workerDropCellFrames.length === 0) {
    throw new WindowsStackBudgetError({
      code: "MISSING_TOKIO_DROP_CELL",
      arch: image.arch,
      category: "worker-single",
      symbolName: "core::ptr::drop_in_place<tokio::runtime::task::core::Cell<...>>",
      message: `Missing required worker anchor core::ptr::drop_in_place<tokio::runtime::task::core::Cell<...>> (${image.arch})`,
    });
  }

  const bodyTargets = workerAllSingleTargets.filter(
    (target) => !isTokioRuntimeTaskSymbol(target.symbol),
  );
  let worstPair = {
    pollSymbol: workerPollFrames[0]?.symbol ?? "tokio::runtime::task::raw::poll",
    bodySymbol: bodyTargets[0]?.symbol ?? "",
    worstBytes: 0,
  };

  const pairedCommands = new Set<string>();
  let pairedStartupBackend = false;
  let pairedStartupUpdate = false;

  for (const pollEntry of workerPollFrames) {
    const pollClass = classifyPollFutureArg(pollEntry.symbol);
    const isGenericPoll =
      pollClass.kind === "untyped-generic" || pollClass.kind === "erased-dyn-future";
    const pollCmds =
      pollClass.kind === "concrete"
        ? [
            ...new Set([
              ...findExecutingCommandNames(pollClass.unwrappedType, allCommands),
              ...(isDesktopTauriResponderFuture(pollClass.unwrappedType, dispatcherPrefix)
                ? findMappedClosureCommands(pollClass.unwrappedType)
                : []),
            ]),
          ]
        : [];
    const pollHasStartupBackend =
      pollClass.kind === "concrete" &&
      executingPathContainsAnchor(pollClass.unwrappedType, "startup_backend_task");
    const pollHasStartupUpdate =
      pollClass.kind === "concrete" &&
      executingPathContainsAnchor(pollClass.unwrappedType, "startup_update_checks_task");
    const isSpecificPoll = pollCmds.length > 0 || pollHasStartupBackend || pollHasStartupUpdate;

    if (!isSpecificPoll && !isGenericPoll) {
      continue;
    }

    for (const bodyEntry of bodyTargets) {
      const bodyExecCmds = [
        ...new Set([
          ...findExecutingCommandNames(bodyEntry.symbol, allCommands),
          ...findMappedClosureCommands(bodyEntry.symbol),
        ]),
      ];
      const bodyHasStartupBackend = executingPathContainsAnchor(
        bodyEntry.symbol,
        "startup_backend_task",
      );
      const bodyHasStartupUpdate = executingPathContainsAnchor(
        bodyEntry.symbol,
        "startup_update_checks_task",
      );
      if (isSpecificPoll) {
        const sharesCmd = pollCmds.some((cmd) => bodyExecCmds.includes(cmd));
        const sharesStartupBackend = pollHasStartupBackend && bodyHasStartupBackend;
        const sharesStartupUpdate = pollHasStartupUpdate && bodyHasStartupUpdate;
        if (!sharesCmd && !sharesStartupBackend && !sharesStartupUpdate) {
          continue;
        }
      }
      for (const cmd of bodyExecCmds) {
        if (inventory.async.has(cmd)) {
          pairedCommands.add(cmd);
        }
      }
      if (bodyHasStartupBackend) {
        pairedStartupBackend = true;
      }
      if (bodyHasStartupUpdate) {
        pairedStartupUpdate = true;
      }
      const pairBytes =
        pollEntry.measurement.beginAddress === bodyEntry.measurement.beginAddress
          ? pollEntry.measurement.totalBytes
          : pollEntry.measurement.totalBytes + bodyEntry.measurement.totalBytes;
      if (pairBytes > worstPair.worstBytes) {
        worstPair = {
          pollSymbol: pollEntry.symbol,
          bodySymbol: bodyEntry.symbol,
          worstBytes: pairBytes,
        };
      }
    }
  }

  for (const cmd of inventory.async) {
    if (!pairedCommands.has(cmd)) {
      throw new WindowsStackBudgetError({
        code: "MISSING_WORKER_POLL_PAIR",
        arch: image.arch,
        category: "worker-pair",
        symbolName: cmd,
        message: `Async desktop command ${cmd} has no compatible tokio::runtime::task::raw::poll frame (${image.arch})`,
      });
    }
  }
  if (!pairedStartupBackend) {
    throw new WindowsStackBudgetError({
      code: "MISSING_WORKER_POLL_PAIR",
      arch: image.arch,
      category: "worker-pair",
      symbolName: "startup_backend_task",
      message: `Startup worker startup_backend_task has no compatible tokio::runtime::task::raw::poll frame (${image.arch})`,
    });
  }
  if (!pairedStartupUpdate) {
    throw new WindowsStackBudgetError({
      code: "MISSING_WORKER_POLL_PAIR",
      arch: image.arch,
      category: "worker-pair",
      symbolName: "startup_update_checks_task",
      message: `Startup worker startup_update_checks_task has no compatible tokio::runtime::task::raw::poll frame (${image.arch})`,
    });
  }

  if (worstPair.worstBytes > WORKER_PAIR_STACK_BUDGET_BYTES) {
    throw new WindowsStackBudgetError({
      code: "WORKER_PAIR_STACK_EXCEEDED",
      arch: image.arch,
      category: "worker-pair",
      symbolName: `${worstPair.pollSymbol} + ${worstPair.bodySymbol}`,
      measuredBytes: worstPair.worstBytes,
      budgetBytes: WORKER_PAIR_STACK_BUDGET_BYTES,
      message: `${image.arch} worker-pair stack budget exceeded (${worstPair.pollSymbol} + ${worstPair.bodySymbol}): ${worstPair.worstBytes} > ${WORKER_PAIR_STACK_BUDGET_BYTES}`,
    });
  }

  let worstSingleSymbol = "";
  let worstSingleBytes = 0;
  for (const target of workerAllSingleTargets) {
    if (target.measurement.totalBytes > worstSingleBytes) {
      worstSingleBytes = target.measurement.totalBytes;
      worstSingleSymbol = target.symbol;
    }
  }

  if (worstSingleBytes > WORKER_SINGLE_STACK_BUDGET_BYTES) {
    throw new WindowsStackBudgetError({
      code: "WORKER_SINGLE_STACK_EXCEEDED",
      arch: image.arch,
      category: "worker-single",
      symbolName: worstSingleSymbol,
      measuredBytes: worstSingleBytes,
      budgetBytes: WORKER_SINGLE_STACK_BUDGET_BYTES,
      message: `${image.arch} worker-single stack budget exceeded on ${worstSingleSymbol}: ${worstSingleBytes} > ${WORKER_SINGLE_STACK_BUDGET_BYTES}`,
    });
  }

  // 5. Enforce Windows PE SizeOfStackReserve == 8 MiB (tested after frame budgets so reserve never masks frame violations)
  if (image.sizeOfStackReserve !== EXPECTED_WINDOWS_STACK_RESERVE_BYTES) {
    throw new WindowsStackBudgetError({
      code: "INVALID_STACK_RESERVE",
      arch: image.arch,
      category: "reserve",
      symbolName: codeView.pdbName,
      measuredBytes: image.sizeOfStackReserve,
      budgetBytes: EXPECTED_WINDOWS_STACK_RESERVE_BYTES,
      message: `${image.arch} SizeOfStackReserve mismatch: got ${image.sizeOfStackReserve}, expected ${EXPECTED_WINDOWS_STACK_RESERVE_BYTES}`,
    });
  }

  return {
    arch: image.arch,
    binaryPath: input.binary,
    matchedSymPath,
    debugId: codeView.debugId,
    pdbName: codeView.pdbName,
    sizeOfStackReserve: image.sizeOfStackReserve,
    syncCommandsCovered: inventory.sync.size,
    asyncCommandsCovered: inventory.async.size,
    uiIpc: {
      dispatcherSymbol: dispatcherFn.name,
      worstCommand: worstUiCommand,
      totalBytes: worstUiBytes,
      budgetBytes: UI_STACK_BUDGET_BYTES,
    },
    uiStartup: {
      totalBytes: startupTotalBytes,
      budgetBytes: UI_STACK_BUDGET_BYTES,
    },
    uiExit: {
      totalBytes: exitTotalBytes,
      budgetBytes: UI_STACK_BUDGET_BYTES,
    },
    workerSingle: {
      worstSymbol: worstSingleSymbol,
      worstBytes: worstSingleBytes,
      budgetBytes: WORKER_SINGLE_STACK_BUDGET_BYTES,
    },
    workerPair: {
      pollSymbol: worstPair.pollSymbol,
      bodySymbol: worstPair.bodySymbol,
      worstBytes: worstPair.worstBytes,
      budgetBytes: WORKER_PAIR_STACK_BUDGET_BYTES,
    },
  };
}

function formatReportTable(report: WindowsStackBudgetReport): string {
  const lines = [
    `[windows-stack-budget] arch=${report.arch} debugId=${report.debugId} reserve=${report.sizeOfStackReserve} commands=${report.syncCommandsCovered}+${report.asyncCommandsCovered}`,
    `  ui-ipc:        ${report.uiIpc.totalBytes} / ${report.uiIpc.budgetBytes} bytes (worst=${report.uiIpc.worstCommand}, dispatcher=${report.uiIpc.dispatcherSymbol})`,
    `  ui-startup:    ${report.uiStartup.totalBytes} / ${report.uiStartup.budgetBytes} bytes`,
    `  ui-exit:       ${report.uiExit.totalBytes} / ${report.uiExit.budgetBytes} bytes`,
    `  worker-single: ${report.workerSingle.worstBytes} / ${report.workerSingle.budgetBytes} bytes (worst=${report.workerSingle.worstSymbol})`,
    `  worker-pair:   ${report.workerPair.worstBytes} / ${report.workerPair.budgetBytes} bytes (${report.workerPair.pollSymbol} + ${report.workerPair.bodySymbol})`,
  ];
  return `${lines.join("\n")}\n`;
}

function isExecutedAsCli(): boolean {
  const arg1 = process.argv[1];
  if (arg1 === undefined) {
    return false;
  }
  try {
    return NodeURL.pathToFileURL(NodeFS.realpathSync(arg1)).href === import.meta.url;
  } catch {
    return NodeURL.pathToFileURL(NodePath.resolve(arg1)).href === import.meta.url;
  }
}

if (isExecutedAsCli()) {
  try {
    const parsed = parseVerifyWindowsStackArgs(process.argv.slice(2));
    const report = await verifyWindowsStackBudget(parsed);
    process.stdout.write(formatReportTable(report));
  } catch (error) {
    if (error instanceof WindowsStackBudgetError) {
      const fields = [
        `[windows-stack-budget] FAILED code=${error.code}`,
        `arch=${error.arch}`,
        `category=${error.category}`,
        error.symbolName ? `symbols=${error.symbolName}` : undefined,
        error.measuredBytes !== undefined ? `measured=${error.measuredBytes}` : undefined,
        error.budgetBytes !== undefined ? `budget=${error.budgetBytes}` : undefined,
      ]
        .filter(Boolean)
        .join(" ");
      console.error(`${fields}\n${error.message}`);
    } else {
      console.error(error instanceof Error ? error.message : String(error));
    }
    process.exitCode = 1;
  }
}
