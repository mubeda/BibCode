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
  isExecutableCodeRva,
  measurePeFunctionStackBytes,
  parsePeImage,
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
    if (args.length === 0) {
      throw new WindowsStackBudgetError({
        code: "COMMAND_INVENTORY_PARSE_ERROR",
        arch: "all",
        category: "inventory",
        message: `Empty #[cfg(all())] predicate in tauri::generate_handler!`,
      });
    }
    // Evaluate every operand so unknown flags inside all(...) fail closed.
    const results = args.map((arg) => evalShippedWindowsCfgPredicate(arg));
    return results.every(Boolean);
  }

  const anyInner = unwrapCfgCombinator(expr, "any");
  if (anyInner !== undefined) {
    const args = splitTopLevelCfgArgs(anyInner);
    if (args.length === 0) {
      throw new WindowsStackBudgetError({
        code: "COMMAND_INVENTORY_PARSE_ERROR",
        arch: "all",
        category: "inventory",
        message: `Empty #[cfg(any())] predicate in tauri::generate_handler!`,
      });
    }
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
    name.includes("setup_desktop_app") ||
    name.includes("handle_desktop_run_event") ||
    name.includes("prepare_desktop_runtime_for_exit") ||
    name.includes("startup_")
  );
}

export async function indexSymFunctionsStream(
  symPath: string,
  options?: { readonly highWaterMark?: number },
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
      if (name === "__chkstk") {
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
      const originId = Number.parseInt(parts[4]!, 10);
      const inlineName = inlineOrigins.get(originId);
      for (let i = 5; i + 1 < parts.length; i += 2) {
        const rva = Number.parseInt(parts[i]!, 16);
        const size = Number.parseInt(parts[i + 1]!, 16);
        if (!Number.isFinite(rva)) {
          continue;
        }
        inlines.push({
          originId,
          name: inlineName,
          rva,
          size: Number.isFinite(size) ? size : 0,
          parentFuncRva: currentFunc.rva,
          parentFuncName: currentFunc.name,
        });
      }
      return;
    }

    if (line.startsWith("INLINE_ORIGIN ")) {
      const parts = splitWhitespaceLimit(line, 3);
      if (parts.length >= 3) {
        const originId = Number.parseInt(parts[1]!, 10);
        if (Number.isFinite(originId)) {
          inlineOrigins.set(originId, parts[2]!);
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
          if (name === "__chkstk") {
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

function symbolContainsCommandToken(name: string, cmd: string): boolean {
  const segments = extractSymbolSegments(name);
  for (const seg of segments) {
    if (seg === cmd || seg === `__cmd__${cmd}`) {
      return true;
    }
  }
  return false;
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
    if (ufcsSelf && containsAnchorName(ufcsSelf, anchor)) {
      return true;
    }
  }
  return false;
}

export function functionDirectlyCallsAnyRva(
  image: ParsedPeImage,
  funcBeginRva: number,
  funcEndRva: number,
  targetRvas: ReadonlySet<number>,
): boolean {
  if (targetRvas.size === 0 || funcEndRva <= funcBeginRva) {
    return false;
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
    for (let off = 0; off <= code.length - 4; off += 4) {
      const insn = code.readUInt32LE(off);
      if ((insn & 0xfc000000) >>> 0 !== 0x94000000) {
        continue;
      }
      const callRva = funcBeginRva + off;
      const imm26 = (insn << 6) >> 6;
      const targetRva = (callRva + imm26 * 4) >>> 0;
      if (targetRvas.has(targetRva)) {
        return true;
      }
    }
    return false;
  }

  for (let i = 0; i <= code.length - 5; i += 1) {
    if (code[i] !== 0xe8) {
      continue;
    }
    const callRva = funcBeginRva + i;
    const rel32 = code.readInt32LE(i + 1);
    const targetRva = (callRva + 5 + rel32) >>> 0;
    if (targetRvas.has(targetRva)) {
      return true;
    }
  }
  return false;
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
  const sym = await indexSymFunctionsStream(matchedSymPath);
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

  const inventory = extractDesktopCommandInventory(commandsDir);
  const allCommands = new Set<string>([...inventory.sync, ...inventory.async]);

  const measuredByBegin = new Map<number, PeFunctionStackMeasurement>();
  const measureAt = (
    rva: number,
    symbolName: string,
    category: string,
    options?: { readonly allowFramelessLeaf?: boolean },
  ): PeFunctionStackMeasurement => {
    const allowFramelessLeaf = options?.allowFramelessLeaf ?? true;
    try {
      const result = measurePeFunctionStackBytes(image, rva, symbolName, sym.chkstkRvas);
      measuredByBegin.set(result.beginAddress, result);
      return result;
    } catch (error) {
      if (error instanceof PeStackDecodeError) {
        if (
          allowFramelessLeaf &&
          error.code === "MISSING_PDATA_ENTRY" &&
          isExecutableCodeRva(image, rva)
        ) {
          const leaf: PeFunctionStackMeasurement = {
            symbolName,
            functionRva: rva,
            beginAddress: rva,
            endAddress: rva,
            prologueSaveBytes: 0,
            fixedAllocBytes: 0,
            probedBytes: undefined,
            totalBytes: 0,
            hasChkstkProbe: false,
          };
          measuredByBegin.set(leaf.beginAddress, leaf);
          return leaf;
        }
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
        findMatchingCommandNames(n, allCommands).length > 0,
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
  });
  const dispatcherPrefix = `${stripTrailingParens(dispatcherFn.name)}::`;

  // Index UI wrappers, UI resolvers, UI spawns, and worker symbols per command and anchor.
  const uiCmdFrames = new Map<string, PeFunctionStackMeasurement[]>();
  const uiGenericResolverFrames: PeFunctionStackMeasurement[] = [];
  const uiCmdResolverFrames = new Map<string, PeFunctionStackMeasurement[]>();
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
  const workerPollFrames: {
    readonly symbol: string;
    readonly measurement: PeFunctionStackMeasurement;
  }[] = [];
  const workerShutdownFrames: PeFunctionStackMeasurement[] = [];
  const workerDropCellFrames: PeFunctionStackMeasurement[] = [];

  const isDesktopOrServerSymbol = (name: string): boolean =>
    name.includes("bibcode_desktop_lib::") || name.includes("bibcode_server::");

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

  const seenFuncKeys = new Set<string>();
  const sortedFuncs = [...sym.funcs].sort((a, b) => a.rva - b.rva);
  for (const fn of sym.funcs) {
    seenFuncKeys.add(`${fn.rva}:${fn.name}`);
  }
  const isCoveredByFuncRecord = (rva: number): boolean => {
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
        return true;
      }
    }
    for (const m of measuredByBegin.values()) {
      if (rva >= m.beginAddress && rva < m.endAddress) {
        return true;
      }
    }
    return false;
  };

  const coveredPublicAliases = sym.publics.filter(
    (pub) => !seenFuncKeys.has(`${pub.rva}:${pub.name}`) && isCoveredByFuncRecord(pub.rva),
  );
  const publicCmdsByRva = new Map<number, string[]>();
  for (const pub of coveredPublicAliases) {
    const cmds = findMatchingCommandNames(pub.name, allCommands);
    if (cmds.length > 0) {
      let list = publicCmdsByRva.get(pub.rva);
      if (!list) {
        list = [];
        publicCmdsByRva.set(pub.rva, list);
      }
      for (const cmd of cmds) {
        if (!list.includes(cmd)) {
          list.push(cmd);
        }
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

    if (execPath.startsWith("tokio::runtime::task::raw::poll")) {
      if (isDesktopOrServerSymbol(name) || name.includes("Box<") || !name.includes("<")) {
        const m = measureAt(rva, name, "worker-pair", { allowFramelessLeaf: false });
        workerPollFrames.push({ symbol: name, measurement: m });
        workerAllSingleTargets.push({ symbol: name, measurement: m });
      }
      return;
    }
    if (execPath.startsWith("tokio::runtime::task::raw::shutdown")) {
      if (isDesktopOrServerSymbol(name) || name.includes("Box<") || !name.includes("<")) {
        const m = measureAt(rva, name, "worker-single", { allowFramelessLeaf: false });
        workerShutdownFrames.push(m);
        workerAllSingleTargets.push({ symbol: name, measurement: m });
      }
      return;
    }
    if (execPath.includes("drop_in_place") && name.includes("tokio::runtime::task::core::Cell<")) {
      if (isDesktopOrServerSymbol(name) || name.includes("Box<")) {
        const m = measureAt(rva, name, "worker-single", { allowFramelessLeaf: false });
        workerDropCellFrames.push(m);
        workerAllSingleTargets.push({ symbol: name, measurement: m });
      }
      return;
    }

    if (isWorker) {
      if (isDesktopOrServerSymbol(name) || matchedCmds.length > 0) {
        const m = measureAt(rva, name, "worker-single");
        workerAllSingleTargets.push({ symbol: name, measurement: m });
        for (const cmd of matchedCmds) {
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

    // Non-worker UI-side symbols split by call-chain role: resolver vs spawn
    const isResolverRole = execPath.includes("InvokeResolver");
    const isSpawnRole =
      execPath.includes("tauri::async_runtime::spawn") || execPath.includes("box_desktop_command");
    if (
      (isResolverRole || isSpawnRole) &&
      !name.includes("startup_backend_task") &&
      !name.includes("startup_update_checks_task")
    ) {
      const m = measureAt(rva, name, "ui-ipc");
      const cmdMap = isResolverRole ? uiCmdResolverFrames : uiCmdSpawnFrames;
      const genericList = isResolverRole ? uiGenericResolverFrames : uiGenericSpawnFrames;
      if (matchedCmds.length > 0) {
        for (const cmd of matchedCmds) {
          appendToCommandMap(cmdMap, cmd, m);
        }
      } else if (isInline && parentFuncName !== undefined) {
        const parentCmds = [
          ...findMatchingCommandNames(parentFuncName, allCommands),
          ...(parentFuncRva !== undefined ? (publicCmdsByRva.get(parentFuncRva) ?? []) : []),
        ];
        if (parentCmds.length > 0) {
          for (const cmd of parentCmds) {
            appendToCommandMap(cmdMap, cmd, m);
          }
        } else {
          const parentExec = stripGenericArgs(parentFuncName);
          if (
            parentFuncRva === dispatcherFn.rva ||
            parentExec.includes("InvokeResolver") ||
            parentExec.includes("box_desktop_command")
          ) {
            genericList.push(m);
          }
        }
      } else {
        genericList.push(m);
      }
      return;
    }

    const isDispatcherChild = !isInline && name.startsWith(dispatcherPrefix);
    if (isDispatcherChild) {
      const m = measureAt(rva, name, "ui-ipc");
      if (matchedCmds.length > 0) {
        for (const cmd of matchedCmds) {
          appendToCommandMap(uiCmdFrames, cmd, m);
        }
      } else if (!isPublicAlias) {
        const childInlines = inlinesByParentRva.get(rva) ?? [];
        const mapsViaInline = childInlines.some(
          (inl) =>
            inl.name !== undefined && findMatchingCommandNames(inl.name, allCommands).length > 0,
        );
        if (!mapsViaInline) {
          unmappedDispatcherChildFrames.push({ symbol: name, measurement: m });
        }
      }
      return;
    }

    if (matchedCmds.length > 0 && (isDesktopOrServerSymbol(name) || name.includes("__cmd__"))) {
      const m = measureAt(rva, name, "ui-ipc");
      for (const cmd of matchedCmds) {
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
    const worstWrapper = pickWorstMeasurement(
      frames,
      new Set([dispatcherMeasurement.beginAddress]),
    );
    const cmdFrames = [dispatcherMeasurement, ...(worstWrapper ? [worstWrapper] : [])];
    const bytes = sumDistinctMeasurements(cmdFrames);
    if (bytes > worstUiBytes) {
      worstUiBytes = bytes;
      worstUiCommand = cmd;
      worstUiFrames = distinctMeasurements(cmdFrames);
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
    const worstWrapper = pickWorstMeasurement(
      frames,
      new Set([dispatcherMeasurement.beginAddress]),
    );
    const excludeAfterWrapper = new Set<number>([
      dispatcherMeasurement.beginAddress,
      ...(worstWrapper ? [worstWrapper.beginAddress] : []),
    ]);

    const cmdResolvers = uiCmdResolverFrames.get(cmd);
    const resolverCandidates =
      cmdResolvers && cmdResolvers.length > 0 ? cmdResolvers : uiGenericResolverFrames;
    const worstResolver = pickWorstMeasurement(resolverCandidates, excludeAfterWrapper);
    const excludeAfterResolver = new Set<number>([
      ...excludeAfterWrapper,
      ...(worstResolver ? [worstResolver.beginAddress] : []),
    ]);

    const cmdSpawns = uiCmdSpawnFrames.get(cmd);
    const spawnCandidates = cmdSpawns && cmdSpawns.length > 0 ? cmdSpawns : uiGenericSpawnFrames;
    if (spawnCandidates.length === 0) {
      throw new WindowsStackBudgetError({
        code: "MISSING_ASYNC_COMMAND_SPAWN",
        arch: image.arch,
        category: "ui-ipc",
        symbolName: cmd,
        message: `Async desktop command ${cmd} has no UI spawn or submission evidence (${image.arch})`,
      });
    }
    const worstSpawn = pickWorstMeasurement(spawnCandidates, excludeAfterResolver);

    const cmdFrames = [
      dispatcherMeasurement,
      ...(worstWrapper ? [worstWrapper] : []),
      ...(worstResolver ? [worstResolver] : []),
      ...(worstSpawn ? [worstSpawn] : []),
    ];
    const bytes = sumDistinctMeasurements(cmdFrames);
    if (bytes > worstUiBytes) {
      worstUiBytes = bytes;
      worstUiCommand = cmd;
      worstUiFrames = distinctMeasurements(cmdFrames);
    }
  }

  if (unmappedDispatcherChildFrames.length > 0) {
    const allResolvers = [...uiGenericResolverFrames, ...[...uiCmdResolverFrames.values()].flat()];
    const allSpawns = [...uiGenericSpawnFrames, ...[...uiCmdSpawnFrames.values()].flat()];
    for (const unmapped of unmappedDispatcherChildFrames) {
      const baseExcludes = new Set<number>([
        dispatcherMeasurement.beginAddress,
        unmapped.measurement.beginAddress,
      ]);
      const worstResolver = pickWorstMeasurement(allResolvers, baseExcludes);
      const spawnExcludes = new Set<number>([
        ...baseExcludes,
        ...(worstResolver ? [worstResolver.beginAddress] : []),
      ]);
      const worstSpawn = pickWorstMeasurement(allSpawns, spawnExcludes);
      const unmappedFrames = [
        dispatcherMeasurement,
        unmapped.measurement,
        ...(worstResolver ? [worstResolver] : []),
        ...(worstSpawn ? [worstSpawn] : []),
      ];
      const bytes = sumDistinctMeasurements(unmappedFrames);
      if (bytes > worstUiBytes) {
        worstUiBytes = bytes;
        worstUiCommand = unmapped.symbol;
        worstUiFrames = distinctMeasurements(unmappedFrames);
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

  // 2. Startup path: setup_desktop_app (+ outer .setup closure if distinct) + max(startup_backend_task spawn, startup_update_checks_task spawn)
  const setupAppFrames: PeFunctionStackMeasurement[] = [];
  for (const fn of sym.funcs) {
    if (
      !isWorkerPollSymbolName(fn.name) &&
      executingPathContainsAnchor(fn.name, "setup_desktop_app")
    ) {
      setupAppFrames.push(measureAt(fn.rva, fn.name, "ui-startup", { allowFramelessLeaf: false }));
    }
  }
  for (const inl of sym.inlines) {
    if (
      inl.name &&
      !isWorkerPollSymbolName(inl.name) &&
      executingPathContainsAnchor(inl.name, "setup_desktop_app")
    ) {
      setupAppFrames.push(
        measureAt(inl.rva, inl.name, "ui-startup", { allowFramelessLeaf: false }),
      );
    }
  }
  if (setupAppFrames.length === 0) {
    throw new WindowsStackBudgetError({
      code: "MISSING_STARTUP_ANCHOR",
      arch: image.arch,
      category: "ui-startup",
      symbolName: "bibcode_desktop_lib::setup_desktop_app",
      message: `Missing required startup anchor bibcode_desktop_lib::setup_desktop_app (${image.arch})`,
    });
  }
  const setupTargetRvas = new Set<number>();
  for (const frame of setupAppFrames) {
    setupTargetRvas.add(frame.beginAddress);
    setupTargetRvas.add(frame.functionRva);
  }
  for (const fn of sym.funcs) {
    if (
      !isWorkerPollSymbolName(fn.name) &&
      (containsAnchorName(fn.name, "startup_backend_task") ||
        containsAnchorName(fn.name, "startup_update_checks_task"))
    ) {
      setupTargetRvas.add(fn.rva);
      const m = measureAt(fn.rva, fn.name, "ui-startup");
      setupTargetRvas.add(m.beginAddress);
    }
  }
  for (const closure of topRunClosures) {
    if (closure.rva === dispatcherFn.rva) {
      continue;
    }
    const closureInlines = inlinesByParentRva.get(closure.rva) ?? [];
    const matchesByInline = closureInlines.some(
      (i) =>
        i.name &&
        (containsAnchorName(i.name, "setup_desktop_app") ||
          containsAnchorName(i.name, "startup_backend_task") ||
          containsAnchorName(i.name, "startup_update_checks_task")),
    );
    const closureMeasured = measureAt(closure.rva, closure.name, "ui-startup");
    const matchesByCall = functionDirectlyCallsAnyRva(
      image,
      closureMeasured.beginAddress,
      closureMeasured.endAddress,
      setupTargetRvas,
    );
    if (matchesByInline || matchesByCall) {
      setupAppFrames.push(closureMeasured);
    }
  }

  const measureStartupTask = (
    anchorName: string,
  ): { readonly totalBytes: number; readonly frames: PeFunctionStackMeasurement[] } => {
    const uiSpawn: PeFunctionStackMeasurement[] = [];
    const workerBodies: PeFunctionStackMeasurement[] = [];
    for (const fn of sym.funcs) {
      if (!containsAnchorName(fn.name, anchorName)) {
        continue;
      }
      if (isWorkerPollSymbolName(fn.name)) {
        const m = measureAt(fn.rva, fn.name, "worker-single");
        workerBodies.push(m);
        workerAllSingleTargets.push({ symbol: fn.name, measurement: m });
      } else {
        uiSpawn.push(measureAt(fn.rva, fn.name, "ui-startup"));
      }
    }
    for (const inl of sym.inlines) {
      if (!inl.name || !containsAnchorName(inl.name, anchorName)) {
        continue;
      }
      if (isWorkerPollSymbolName(inl.name)) {
        const m = measureAt(inl.rva, inl.name, "worker-single");
        workerBodies.push(m);
        workerAllSingleTargets.push({ symbol: inl.name, measurement: m });
      } else {
        uiSpawn.push(measureAt(inl.rva, inl.name, "ui-startup"));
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
    const frames = distinctMeasurements([...setupAppFrames, ...uiSpawn]);
    return {
      totalBytes: sumDistinctMeasurements(frames),
      frames,
    };
  };

  const startupBackend = measureStartupTask("startup_backend_task");
  const startupUpdate = measureStartupTask("startup_update_checks_task");
  const worstStartup =
    startupBackend.totalBytes >= startupUpdate.totalBytes ? startupBackend : startupUpdate;
  const startupTotalBytes = worstStartup.totalBytes;
  if (startupTotalBytes > UI_STACK_BUDGET_BYTES) {
    const symbolList = worstStartup.frames.map((f) => f.symbolName).join(" + ");
    throw new WindowsStackBudgetError({
      code: "UI_STARTUP_STACK_EXCEEDED",
      arch: image.arch,
      category: "ui-startup",
      symbolName: symbolList || "bibcode_desktop_lib::setup_desktop_app",
      measuredBytes: startupTotalBytes,
      budgetBytes: UI_STACK_BUDGET_BYTES,
      message: `${image.arch} ui-startup stack budget exceeded (${formatContributingSymbols(worstStartup.frames)}): ${startupTotalBytes} > ${UI_STACK_BUDGET_BYTES}`,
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
      if (inl.name && anchorPredicate(inl.name)) {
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
    readonly name: string;
    readonly isInline: boolean;
    readonly measurement: PeFunctionStackMeasurement;
  }[] = [];
  for (const fn of sym.funcs) {
    if (stripGenericArgs(fn.name).includes("tauri::async_runtime::block_on")) {
      allBlockOnRecords.push({
        rva: fn.rva,
        name: fn.name,
        isInline: false,
        measurement: measureAt(fn.rva, fn.name, "ui-exit"),
      });
    }
  }
  for (const inl of sym.inlines) {
    if (inl.name && stripGenericArgs(inl.name).includes("tauri::async_runtime::block_on")) {
      allBlockOnRecords.push({
        rva: inl.rva,
        name: inl.name,
        isInline: true,
        measurement: measureAt(inl.rva, inl.name, "ui-exit"),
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
      exitCallTargetRvas.add(rec.rva);
      exitCallTargetRvas.add(rec.measurement.beginAddress);
    }
  }
  const outerRunFrames: PeFunctionStackMeasurement[] = [];
  for (const closure of topRunClosures) {
    if (closure.rva === dispatcherFn.rva) {
      continue;
    }
    const closureInlines = inlinesByParentRva.get(closure.rva) ?? [];
    const matchesByInline = closureInlines.some(
      (i) =>
        i.name &&
        (executingPathContainsAnchor(i.name, "handle_desktop_run_event") ||
          executingPathContainsAnchor(i.name, "prepare_desktop_runtime_for_exit")),
    );
    const closureMeasured = measureAt(closure.rva, closure.name, "ui-exit");
    const matchesByCall = functionDirectlyCallsAnyRva(
      image,
      closureMeasured.beginAddress,
      closureMeasured.endAddress,
      exitCallTargetRvas,
    );
    if (matchesByInline || matchesByCall) {
      outerRunFrames.push(closureMeasured);
    }
  }

  const exitCallers = [...runEventFrames, ...outerRunFrames];
  const exitCallerBeginAddresses = new Set(exitCallers.map((f) => f.beginAddress));
  const exitBlockOnFrames: PeFunctionStackMeasurement[] = [];
  for (const rec of allBlockOnRecords) {
    const refsPrepare = containsAnchorName(rec.name, "prepare_desktop_runtime_for_exit");
    const inlinedInExitCaller =
      rec.isInline && exitCallerBeginAddresses.has(rec.measurement.beginAddress);
    const directlyCalledByExitCaller =
      !rec.isInline &&
      exitCallers.some((caller) =>
        functionDirectlyCallsAnyRva(
          image,
          caller.beginAddress,
          caller.endAddress,
          new Set([rec.rva, rec.measurement.beginAddress]),
        ),
      );
    if (refsPrepare || inlinedInExitCaller || directlyCalledByExitCaller) {
      exitBlockOnFrames.push(rec.measurement);
    }
  }
  if (exitBlockOnFrames.length === 0) {
    throw new WindowsStackBudgetError({
      code: "MISSING_EXIT_BLOCK_ON",
      arch: image.arch,
      category: "ui-exit",
      symbolName: "tauri::async_runtime::block_on",
      message: `Missing required exit anchor tauri::async_runtime::block_on (${image.arch})`,
    });
  }

  const exitNonBlockOnBegins = new Set<number>([
    ...runEventFrames.map((f) => f.beginAddress),
    ...outerRunFrames.map((f) => f.beginAddress),
    ...prepareExitFrames.map((f) => f.beginAddress),
  ]);
  const worstBlockOnFrame = pickWorstMeasurement(exitBlockOnFrames, exitNonBlockOnBegins);

  const exitFrames = distinctMeasurements([
    ...runEventFrames,
    ...outerRunFrames,
    ...(worstBlockOnFrame ? [worstBlockOnFrame] : []),
    ...prepareExitFrames,
  ]);
  const exitTotalBytes = sumDistinctMeasurements(exitFrames);
  if (exitTotalBytes > UI_STACK_BUDGET_BYTES) {
    const symbolList = exitFrames.map((f) => f.symbolName).join(" + ");
    throw new WindowsStackBudgetError({
      code: "UI_EXIT_STACK_EXCEEDED",
      arch: image.arch,
      category: "ui-exit",
      symbolName: symbolList || "bibcode_desktop_lib::handle_desktop_run_event",
      measuredBytes: exitTotalBytes,
      budgetBytes: UI_STACK_BUDGET_BYTES,
      message: `${image.arch} ui-exit stack budget exceeded (${formatContributingSymbols(exitFrames)}): ${exitTotalBytes} > ${UI_STACK_BUDGET_BYTES}`,
    });
  }

  // 4. Worker runtime vtable anchors + pair & single ceilings
  if (workerPollFrames.length === 0) {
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
    (target) =>
      !target.symbol.startsWith("tokio::runtime::task::raw::") &&
      !target.symbol.includes("drop_in_place<tokio::runtime::task::core::Cell<"),
  );
  let worstPair = {
    pollSymbol: workerPollFrames[0]!.symbol,
    bodySymbol: bodyTargets[0]?.symbol ?? "",
    worstBytes: 0,
  };

  const pairedCommands = new Set<string>();
  let pairedStartupBackend = false;
  let pairedStartupUpdate = false;

  for (const pollEntry of workerPollFrames) {
    const pollCmds = findMatchingCommandNames(pollEntry.symbol, allCommands);
    const pollHasStartupBackend = containsAnchorName(pollEntry.symbol, "startup_backend_task");
    const pollHasStartupUpdate = containsAnchorName(pollEntry.symbol, "startup_update_checks_task");
    const isSpecificPoll = pollCmds.length > 0 || pollHasStartupBackend || pollHasStartupUpdate;
    const isGenericPoll =
      !isSpecificPoll &&
      (!pollEntry.symbol.includes("<") ||
        pollEntry.symbol.includes("Box<") ||
        pollEntry.symbol.includes("dyn "));

    if (!isSpecificPoll && !isGenericPoll) {
      continue;
    }

    for (const bodyEntry of bodyTargets) {
      if (isSpecificPoll) {
        const sharesCmd = pollCmds.some((cmd) => symbolContainsCommandToken(bodyEntry.symbol, cmd));
        const sharesStartupBackend =
          pollHasStartupBackend && containsAnchorName(bodyEntry.symbol, "startup_backend_task");
        const sharesStartupUpdate =
          pollHasStartupUpdate &&
          containsAnchorName(bodyEntry.symbol, "startup_update_checks_task");
        if (!sharesCmd && !sharesStartupBackend && !sharesStartupUpdate) {
          continue;
        }
      }
      for (const cmd of inventory.async) {
        if (symbolContainsCommandToken(bodyEntry.symbol, cmd)) {
          pairedCommands.add(cmd);
        }
      }
      if (containsAnchorName(bodyEntry.symbol, "startup_backend_task")) {
        pairedStartupBackend = true;
      }
      if (containsAnchorName(bodyEntry.symbol, "startup_update_checks_task")) {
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
