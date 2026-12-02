export type PeArchitecture = "x64" | "arm64";

export interface PeCodeViewIdentity {
  readonly pdbName: string;
  readonly guidHex: string;
  readonly age: number;
  readonly debugId: string;
}

export interface PeSectionHeader {
  readonly name: string;
  readonly virtualSize: number;
  readonly virtualAddress: number;
  readonly sizeOfRawData: number;
  readonly pointerToRawData: number;
  readonly characteristics: number;
}

export interface PePdataEntry {
  readonly beginAddress: number;
  readonly endAddress: number | undefined;
  readonly unwindInfo: number;
}

export interface ParsedPeImage {
  readonly bytes: Buffer;
  readonly arch: PeArchitecture;
  readonly machine: number;
  readonly sizeOfStackReserve: bigint;
  readonly codeView: PeCodeViewIdentity | undefined;
  readonly sections: readonly PeSectionHeader[];
  readonly pdataEntries: readonly PePdataEntry[];
  readonly rvaToFileOffset: (rva: number) => number | undefined;
  readonly sliceRva: (rva: number, byteLength: number) => Buffer | undefined;
}

export interface PeFunctionStackMeasurement {
  readonly symbolName: string;
  readonly functionRva: number;
  readonly beginAddress: number;
  readonly endAddress: number;
  readonly prologueSaveBytes: number;
  readonly fixedAllocBytes: number;
  readonly probedBytes: number | undefined;
  readonly totalBytes: number;
  readonly hasChkstkProbe: boolean;
}

export class PeStackDecodeError extends Error {
  readonly code: string;
  readonly symbolName: string | undefined;
  readonly rva: number | undefined;

  constructor(
    code: string,
    message: string,
    details?: { readonly symbolName?: string; readonly rva?: number },
  ) {
    super(message);
    this.name = "PeStackDecodeError";
    this.code = code;
    this.symbolName = details?.symbolName;
    this.rva = details?.rva;
  }
}

const IMAGE_DOS_SIGNATURE = 0x5a4d;
const IMAGE_NT_SIGNATURE = 0x00004550;
const IMAGE_FILE_MACHINE_AMD64 = 0x8664;
const IMAGE_FILE_MACHINE_ARM64 = 0xaa64;
const IMAGE_NT_OPTIONAL_HDR64_MAGIC = 0x020b;
const IMAGE_DIRECTORY_ENTRY_EXCEPTION = 3;
const IMAGE_DIRECTORY_ENTRY_DEBUG = 6;
const IMAGE_DEBUG_TYPE_CODEVIEW = 2;
const IMAGE_SCN_MEM_EXECUTE = 0x20000000;

export function isExecutableCodeRva(image: ParsedPeImage, rva: number): boolean {
  for (const section of image.sections) {
    if ((section.characteristics & IMAGE_SCN_MEM_EXECUTE) === 0) {
      continue;
    }
    const mappedSpan =
      section.virtualSize > 0
        ? Math.min(section.virtualSize, section.sizeOfRawData)
        : section.sizeOfRawData;
    if (mappedSpan === 0) {
      continue;
    }
    if (rva >= section.virtualAddress && rva < section.virtualAddress + mappedSpan) {
      return image.rvaToFileOffset(rva) !== undefined;
    }
  }
  return false;
}

const MAX_X64_UNWIND_CHAIN_DEPTH = 32;
const X64_UNW_FLAG_HANDLER_MASK = 0x03;
const X64_UNW_FLAG_CHAININFO = 0x04;
const X64_UNW_FLAG_ALLOWED_MASK = 0x07;

function extractPdbBasename(rawPath: string): string {
  const parts = rawPath.split(/[\\/]/).filter((part) => part.length > 0);
  const last = parts.at(-1);
  if (!last) {
    throw new PeStackDecodeError(
      "CORRUPT_CODEVIEW_RSDS",
      `CodeView RSDS record has an empty PDB path: ${JSON.stringify(rawPath)}`,
    );
  }
  return last;
}

function formatGuidUppercase(rsds: Buffer): string {
  const data1 = rsds.readUInt32LE(4).toString(16).padStart(8, "0");
  const data2 = rsds.readUInt16LE(8).toString(16).padStart(4, "0");
  const data3 = rsds.readUInt16LE(10).toString(16).padStart(4, "0");
  const data4 = rsds.subarray(12, 20).toString("hex");
  return `${data1}${data2}${data3}${data4}`.toUpperCase();
}

function parseCodeView(
  bytes: Buffer,
  debugDirRva: number,
  debugDirSize: number,
  rvaToFileOffset: (rva: number) => number | undefined,
  sliceRva: (rva: number, byteLength: number) => Buffer | undefined,
): PeCodeViewIdentity | undefined {
  if (debugDirSize === 0 || debugDirRva === 0) {
    return undefined;
  }
  if (debugDirSize % 28 !== 0) {
    throw new PeStackDecodeError(
      "CORRUPT_DEBUG_DIRECTORY",
      `PE Debug Directory size (${debugDirSize}) is not a multiple of 28 bytes`,
    );
  }
  const dirSlice = sliceRva(debugDirRva, debugDirSize);
  if (!dirSlice) {
    throw new PeStackDecodeError(
      "TRUNCATED_DEBUG_DIRECTORY",
      `PE Debug Directory at RVA 0x${debugDirRva.toString(16)} (${debugDirSize} bytes) exceeds image bounds`,
    );
  }

  for (let offset = 0; offset < debugDirSize; offset += 28) {
    const entryType = dirSlice.readUInt32LE(offset + 12);
    if (entryType !== IMAGE_DEBUG_TYPE_CODEVIEW) {
      continue;
    }
    const sizeOfData = dirSlice.readUInt32LE(offset + 16);
    const addressOfRawData = dirSlice.readUInt32LE(offset + 20);
    const pointerToRawData = dirSlice.readUInt32LE(offset + 24);
    const fileOffset =
      pointerToRawData > 0
        ? pointerToRawData
        : addressOfRawData > 0
          ? rvaToFileOffset(addressOfRawData)
          : undefined;
    if (fileOffset === undefined || sizeOfData < 25 || fileOffset + sizeOfData > bytes.length) {
      throw new PeStackDecodeError(
        "CORRUPT_CODEVIEW_RSDS",
        `PE CodeView debug entry has invalid bounds (offset=${fileOffset}, size=${sizeOfData})`,
      );
    }
    const rsds = bytes.subarray(fileOffset, fileOffset + sizeOfData);
    if (rsds.subarray(0, 4).toString("ascii") !== "RSDS") {
      throw new PeStackDecodeError(
        "UNSUPPORTED_CODEVIEW_SIGNATURE",
        `Expected RSDS CodeView signature, got ${JSON.stringify(rsds.subarray(0, 4).toString("ascii"))}`,
      );
    }
    const guidHex = formatGuidUppercase(rsds);
    const age = rsds.readUInt32LE(20);
    const nulOffset = rsds.indexOf(0, 24);
    if (nulOffset < 0) {
      throw new PeStackDecodeError(
        "CORRUPT_CODEVIEW_RSDS",
        "CodeView RSDS PDB path is not NUL-terminated",
      );
    }
    const pdbPath = rsds.subarray(24, nulOffset).toString("utf8");
    const pdbName = extractPdbBasename(pdbPath);
    return {
      pdbName,
      guidHex,
      age,
      debugId: `${guidHex}${age.toString(16)}`,
    };
  }
  return undefined;
}

export function parsePeImage(bytes: Buffer): ParsedPeImage {
  if (bytes.length < 0x40 || bytes.readUInt16LE(0) !== IMAGE_DOS_SIGNATURE) {
    throw new PeStackDecodeError("INVALID_PE_HEADER", "Missing DOS MZ header in PE image");
  }
  const eLfanew = bytes.readUInt32LE(0x3c);
  if (eLfanew + 24 > bytes.length || bytes.readUInt32LE(eLfanew) !== IMAGE_NT_SIGNATURE) {
    throw new PeStackDecodeError("INVALID_PE_HEADER", "Missing PE00 NT signature");
  }

  const coffOffset = eLfanew + 4;
  const machine = bytes.readUInt16LE(coffOffset);
  let arch: PeArchitecture;
  if (machine === IMAGE_FILE_MACHINE_AMD64) {
    arch = "x64";
  } else if (machine === IMAGE_FILE_MACHINE_ARM64) {
    arch = "arm64";
  } else {
    throw new PeStackDecodeError(
      "UNSUPPORTED_PE_MACHINE",
      `Unsupported PE COFF machine 0x${machine.toString(16)} (expected x64 0x8664 or arm64 0xaa64)`,
    );
  }

  const numberOfSections = bytes.readUInt16LE(coffOffset + 2);
  const sizeOfOptionalHeader = bytes.readUInt16LE(coffOffset + 16);
  const optOffset = coffOffset + 20;
  if (sizeOfOptionalHeader < 112 || optOffset + sizeOfOptionalHeader > bytes.length) {
    throw new PeStackDecodeError(
      "TRUNCATED_OPTIONAL_HEADER",
      `PE optional header (${sizeOfOptionalHeader} bytes) is truncated or below minimum PE32+ size`,
    );
  }
  const optionalMagic = bytes.readUInt16LE(optOffset);
  if (optionalMagic !== IMAGE_NT_OPTIONAL_HDR64_MAGIC) {
    throw new PeStackDecodeError(
      "UNSUPPORTED_OPTIONAL_MAGIC",
      `Unsupported PE optional header magic 0x${optionalMagic.toString(16)} (expected PE32+ 0x20b)`,
    );
  }

  const sizeOfStackReserve = bytes.readBigUInt64LE(optOffset + 72);
  const numberOfRvaAndSizes = bytes.readUInt32LE(optOffset + 108);
  if (112 + numberOfRvaAndSizes * 8 > sizeOfOptionalHeader) {
    throw new PeStackDecodeError(
      "TRUNCATED_DATA_DIRECTORIES",
      `PE NumberOfRvaAndSizes (${numberOfRvaAndSizes}) exceeds SizeOfOptionalHeader (${sizeOfOptionalHeader})`,
    );
  }

  const readDataDirectory = (
    index: number,
  ): { readonly virtualAddress: number; readonly size: number } => {
    if (index >= numberOfRvaAndSizes) {
      return { virtualAddress: 0, size: 0 };
    }
    const dirOffset = optOffset + 112 + index * 8;
    return {
      virtualAddress: bytes.readUInt32LE(dirOffset),
      size: bytes.readUInt32LE(dirOffset + 4),
    };
  };

  const sectionTableOffset = optOffset + sizeOfOptionalHeader;
  if (sectionTableOffset + numberOfSections * 40 > bytes.length) {
    throw new PeStackDecodeError(
      "TRUNCATED_SECTION_TABLE",
      `PE section table (${numberOfSections} sections) exceeds image bounds`,
    );
  }

  const sections: PeSectionHeader[] = [];
  for (let i = 0; i < numberOfSections; i += 1) {
    const sh = sectionTableOffset + i * 40;
    const rawName = bytes.subarray(sh, sh + 8);
    const nulIndex = rawName.indexOf(0);
    const name = rawName.subarray(0, nulIndex >= 0 ? nulIndex : 8).toString("utf8");
    sections.push({
      name,
      virtualSize: bytes.readUInt32LE(sh + 8),
      virtualAddress: bytes.readUInt32LE(sh + 12),
      sizeOfRawData: bytes.readUInt32LE(sh + 16),
      pointerToRawData: bytes.readUInt32LE(sh + 20),
      characteristics: bytes.readUInt32LE(sh + 36),
    });
  }

  const findSectionSlice = (rva: number, byteLength: number): Buffer | undefined => {
    for (const section of sections) {
      const mappedSpan = Math.max(section.virtualSize, section.sizeOfRawData);
      if (mappedSpan === 0) {
        continue;
      }
      if (rva < section.virtualAddress || rva >= section.virtualAddress + mappedSpan) {
        continue;
      }
      const delta = rva - section.virtualAddress;
      if (delta + byteLength > section.sizeOfRawData) {
        return undefined;
      }
      const fileOffset = section.pointerToRawData + delta;
      if (fileOffset + byteLength > bytes.length) {
        return undefined;
      }
      return bytes.subarray(fileOffset, fileOffset + byteLength);
    }
    return undefined;
  };

  const rvaToFileOffset = (rva: number): number | undefined => {
    for (const section of sections) {
      const mappedSpan = Math.max(section.virtualSize, section.sizeOfRawData);
      if (mappedSpan === 0) {
        continue;
      }
      if (rva < section.virtualAddress || rva >= section.virtualAddress + mappedSpan) {
        continue;
      }
      const delta = rva - section.virtualAddress;
      if (delta >= section.sizeOfRawData) {
        return undefined;
      }
      const fileOffset = section.pointerToRawData + delta;
      return fileOffset < bytes.length ? fileOffset : undefined;
    }
    return undefined;
  };

  const debugDir = readDataDirectory(IMAGE_DIRECTORY_ENTRY_DEBUG);
  const codeView = parseCodeView(
    bytes,
    debugDir.virtualAddress,
    debugDir.size,
    rvaToFileOffset,
    findSectionSlice,
  );

  const exceptionDir = readDataDirectory(IMAGE_DIRECTORY_ENTRY_EXCEPTION);
  const pdataEntries: PePdataEntry[] = [];
  if (exceptionDir.size > 0 && exceptionDir.virtualAddress !== 0) {
    const entrySize = arch === "x64" ? 12 : 8;
    if (exceptionDir.size % entrySize !== 0) {
      throw new PeStackDecodeError(
        "CORRUPT_PDATA_TABLE",
        `PE .pdata table size (${exceptionDir.size}) is not a multiple of ${entrySize} bytes`,
      );
    }
    const pdataSlice = findSectionSlice(exceptionDir.virtualAddress, exceptionDir.size);
    if (!pdataSlice) {
      throw new PeStackDecodeError(
        "TRUNCATED_PDATA_TABLE",
        `PE .pdata table at RVA 0x${exceptionDir.virtualAddress.toString(16)} exceeds section bounds`,
      );
    }
    for (let off = 0; off < exceptionDir.size; off += entrySize) {
      const beginAddress = pdataSlice.readUInt32LE(off);
      const word1 = pdataSlice.readUInt32LE(off + 4);
      if (beginAddress === 0 && word1 === 0) {
        continue;
      }
      if (arch === "x64") {
        const unwindInfo = pdataSlice.readUInt32LE(off + 8);
        pdataEntries.push({ beginAddress, endAddress: word1, unwindInfo });
      } else {
        const flag = word1 & 0x3;
        const endAddress =
          flag === 1 || flag === 2 ? beginAddress + ((word1 >>> 2) & 0x7ff) * 4 : undefined;
        pdataEntries.push({ beginAddress, endAddress, unwindInfo: word1 });
      }
    }
    pdataEntries.sort((a, b) => a.beginAddress - b.beginAddress);
  }

  return {
    bytes,
    arch,
    machine,
    sizeOfStackReserve,
    codeView,
    sections,
    pdataEntries,
    rvaToFileOffset,
    sliceRva: findSectionSlice,
  };
}

function readArm64EndAddress(
  image: ParsedPeImage,
  entry: PePdataEntry,
  symbolName: string,
): number {
  if (entry.endAddress !== undefined) {
    return entry.endAddress;
  }
  const flag = entry.unwindInfo & 0x3;
  if (flag !== 0) {
    throw new PeStackDecodeError(
      "INVALID_ARM64_PDATA_FLAG",
      `Invalid ARM64 .pdata flag ${flag} for ${symbolName}`,
      { symbolName, rva: entry.beginAddress },
    );
  }
  const xdataHeader = image.sliceRva(entry.unwindInfo, 4);
  if (!xdataHeader) {
    throw new PeStackDecodeError(
      "TRUNCATED_ARM64_XDATA",
      `Missing or truncated ARM64 .xdata header at RVA 0x${entry.unwindInfo.toString(16)} for ${symbolName}`,
      { symbolName, rva: entry.beginAddress },
    );
  }
  const funcLenBytes = (xdataHeader.readUInt32LE(0) & 0x3ffff) * 4;
  return entry.beginAddress + funcLenBytes;
}

function findPdataEntryForRva(
  image: ParsedPeImage,
  functionRva: number,
  symbolName: string,
): { readonly entry: PePdataEntry; readonly endAddress: number } {
  const entries = image.pdataEntries;
  let lo = 0;
  let hi = entries.length - 1;
  let candidateIndex = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const entry = entries[mid]!;
    if (entry.beginAddress <= functionRva) {
      candidateIndex = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (candidateIndex < 0) {
    throw new PeStackDecodeError(
      "MISSING_PDATA_ENTRY",
      `No .pdata entry covers ${symbolName} at RVA 0x${functionRva.toString(16)}`,
      { symbolName, rva: functionRva },
    );
  }
  const entry = entries[candidateIndex]!;
  const endAddress =
    image.arch === "x64"
      ? (entry.endAddress ?? entry.beginAddress)
      : readArm64EndAddress(image, entry, symbolName);
  if (functionRva < entry.beginAddress || functionRva >= endAddress) {
    throw new PeStackDecodeError(
      "MISSING_PDATA_ENTRY",
      `Function ${symbolName} RVA 0x${functionRva.toString(16)} lies outside nearest .pdata range [0x${entry.beginAddress.toString(16)}, 0x${endAddress.toString(16)})`,
      { symbolName, rva: functionRva },
    );
  }
  return { entry, endAddress };
}

function resolveX64UnwindInfoRva(
  image: ParsedPeImage,
  rawUnwindInfo: number,
  symbolName: string,
): number {
  const visitedIndirect = new Set<number>();
  let current = rawUnwindInfo;
  while ((current & 1) !== 0) {
    const targetPdataRva = current & ~1;
    if (visitedIndirect.has(targetPdataRva)) {
      throw new PeStackDecodeError(
        "CYCLIC_UNWIND_INFO",
        `Cyclic RUNTIME_FUNCTION_INDIRECT chain in ${symbolName}`,
        { symbolName, rva: targetPdataRva },
      );
    }
    visitedIndirect.add(targetPdataRva);
    const redirected = image.sliceRva(targetPdataRva, 12);
    if (!redirected) {
      throw new PeStackDecodeError(
        "TRUNCATED_UNWIND_INFO",
        `Truncated indirect RUNTIME_FUNCTION at RVA 0x${targetPdataRva.toString(16)} for ${symbolName}`,
        { symbolName, rva: targetPdataRva },
      );
    }
    current = redirected.readUInt32LE(8);
  }
  return current;
}

function decodeX64UnwindChain(
  image: ParsedPeImage,
  initialUnwindInfoRva: number,
  symbolName: string,
): {
  readonly pushBytes: number;
  readonly allocBytes: number;
  readonly primarySizeOfProlog: number;
} {
  let pushBytes = 0;
  let allocBytes = 0;
  let primarySizeOfProlog = 0;
  let currentRva = initialUnwindInfoRva;
  const visitedUnwindRvas = new Set<number>();

  for (let depth = 0; depth <= MAX_X64_UNWIND_CHAIN_DEPTH; depth += 1) {
    if (depth === MAX_X64_UNWIND_CHAIN_DEPTH) {
      throw new PeStackDecodeError(
        "UNWIND_CHAIN_LIMIT",
        `Exceeded x64 UNW_FLAG_CHAININFO depth limit (${MAX_X64_UNWIND_CHAIN_DEPTH}) in ${symbolName}`,
        { symbolName, rva: currentRva },
      );
    }
    currentRva = resolveX64UnwindInfoRva(image, currentRva, symbolName);
    if (visitedUnwindRvas.has(currentRva)) {
      throw new PeStackDecodeError(
        "CYCLIC_UNWIND_INFO",
        `Cyclic x64 UNW_FLAG_CHAININFO at RVA 0x${currentRva.toString(16)} in ${symbolName}`,
        { symbolName, rva: currentRva },
      );
    }
    visitedUnwindRvas.add(currentRva);

    const header = image.sliceRva(currentRva, 4);
    if (!header) {
      throw new PeStackDecodeError(
        "TRUNCATED_UNWIND_INFO",
        `Truncated x64 UNWIND_INFO header at RVA 0x${currentRva.toString(16)} for ${symbolName}`,
        { symbolName, rva: currentRva },
      );
    }

    const versionAndFlags = header.readUInt8(0);
    const version = versionAndFlags & 0x07;
    const flags = (versionAndFlags >>> 3) & 0x1f;
    if (version !== 1 && version !== 2) {
      throw new PeStackDecodeError(
        "UNSUPPORTED_X64_UNWIND_VERSION",
        `Unsupported x64 UNWIND_INFO version ${version} in ${symbolName}`,
        { symbolName, rva: currentRva },
      );
    }
    if (
      (flags & ~X64_UNW_FLAG_ALLOWED_MASK) !== 0 ||
      ((flags & X64_UNW_FLAG_CHAININFO) !== 0 && (flags & X64_UNW_FLAG_HANDLER_MASK) !== 0)
    ) {
      throw new PeStackDecodeError(
        "UNSUPPORTED_X64_UNWIND_FLAGS",
        `Unsupported x64 UNWIND_INFO flags 0x${flags.toString(16)} in ${symbolName}`,
        { symbolName, rva: currentRva },
      );
    }

    const sizeOfProlog = header.readUInt8(1);
    if (depth === 0) {
      primarySizeOfProlog = sizeOfProlog;
    }
    const countOfCodes = header.readUInt8(2);
    const paddedSlots = (countOfCodes + 1) & ~1;
    const trailerSize =
      (flags & X64_UNW_FLAG_CHAININFO) !== 0
        ? 12
        : (flags & X64_UNW_FLAG_HANDLER_MASK) !== 0
          ? 4
          : 0;
    const totalUnwindSize = 4 + paddedSlots * 2 + trailerSize;
    const info = image.sliceRva(currentRva, totalUnwindSize);
    if (!info) {
      throw new PeStackDecodeError(
        "TRUNCATED_UNWIND_INFO",
        `Truncated x64 UNWIND_INFO payload (${totalUnwindSize} bytes) at RVA 0x${currentRva.toString(16)} in ${symbolName}`,
        { symbolName, rva: currentRva },
      );
    }

    let slot = 0;
    while (slot < countOfCodes) {
      const slotOffset = 4 + slot * 2;
      const opByte = info.readUInt8(slotOffset + 1);
      const opCode = opByte & 0x0f;
      const opInfo = (opByte >>> 4) & 0x0f;

      switch (opCode) {
        case 0: // UWOP_PUSH_NONVOL
          pushBytes += 8;
          slot += 1;
          break;
        case 1: // UWOP_ALLOC_LARGE
          if (opInfo === 0) {
            if (slot + 2 > countOfCodes) {
              throw new PeStackDecodeError(
                "TRUNCATED_UNWIND_INFO",
                `Truncated UWOP_ALLOC_LARGE (opInfo=0) in ${symbolName}`,
                { symbolName, rva: currentRva },
              );
            }
            allocBytes += info.readUInt16LE(slotOffset + 2) * 8;
            slot += 2;
          } else if (opInfo === 1) {
            if (slot + 3 > countOfCodes) {
              throw new PeStackDecodeError(
                "TRUNCATED_UNWIND_INFO",
                `Truncated UWOP_ALLOC_LARGE (opInfo=1) in ${symbolName}`,
                { symbolName, rva: currentRva },
              );
            }
            allocBytes += info.readUInt32LE(slotOffset + 2);
            slot += 3;
          } else {
            throw new PeStackDecodeError(
              "UNSUPPORTED_X64_UNWIND_OPCODE",
              `Unsupported UWOP_ALLOC_LARGE opInfo=${opInfo} in ${symbolName}`,
              { symbolName, rva: currentRva },
            );
          }
          break;
        case 2: // UWOP_ALLOC_SMALL
          allocBytes += (opInfo + 1) * 8;
          slot += 1;
          break;
        case 3: // UWOP_SET_FPREG
          slot += 1;
          break;
        case 4: // UWOP_SAVE_NONVOL
        case 8: // UWOP_SAVE_XMM128
          if (slot + 2 > countOfCodes) {
            throw new PeStackDecodeError(
              "TRUNCATED_UNWIND_INFO",
              `Truncated 2-slot x64 unwind opcode ${opCode} in ${symbolName}`,
              { symbolName, rva: currentRva },
            );
          }
          slot += 2;
          break;
        case 5: // UWOP_SAVE_NONVOL_FAR
        case 9: // UWOP_SAVE_XMM128_FAR
          if (slot + 3 > countOfCodes) {
            throw new PeStackDecodeError(
              "TRUNCATED_UNWIND_INFO",
              `Truncated 3-slot x64 unwind opcode ${opCode} in ${symbolName}`,
              { symbolName, rva: currentRva },
            );
          }
          slot += 3;
          break;
        case 6: // UWOP_EPILOG (v2 only, 1 slot)
          if (version < 2) {
            throw new PeStackDecodeError(
              "UNSUPPORTED_X64_UNWIND_OPCODE",
              `x64 opcode UWOP_EPILOG (6) requires UNWIND_INFO version 2 in ${symbolName}`,
              { symbolName, rva: currentRva },
            );
          }
          slot += 1;
          break;
        case 7: // UWOP_SPARE_CODE (v2 only, 3 slots)
          if (version < 2) {
            throw new PeStackDecodeError(
              "UNSUPPORTED_X64_UNWIND_OPCODE",
              `x64 opcode UWOP_SPARE_CODE (7) requires UNWIND_INFO version 2 in ${symbolName}`,
              { symbolName, rva: currentRva },
            );
          }
          if (slot + 3 > countOfCodes) {
            throw new PeStackDecodeError(
              "TRUNCATED_UNWIND_INFO",
              `Truncated UWOP_SPARE_CODE (7) in ${symbolName}`,
              { symbolName, rva: currentRva },
            );
          }
          slot += 3;
          break;
        case 10: // UWOP_PUSH_MACHFRAME
          if (opInfo === 0) {
            pushBytes += 40;
          } else if (opInfo === 1) {
            pushBytes += 48;
          } else {
            throw new PeStackDecodeError(
              "UNSUPPORTED_X64_UNWIND_OPCODE",
              `Unsupported UWOP_PUSH_MACHFRAME opInfo=${opInfo} in ${symbolName}`,
              { symbolName, rva: currentRva },
            );
          }
          slot += 1;
          break;
        default:
          throw new PeStackDecodeError(
            "UNSUPPORTED_X64_UNWIND_OPCODE",
            `Unknown x64 UNWIND_CODE opcode ${opCode} in ${symbolName}`,
            { symbolName, rva: currentRva },
          );
      }
    }

    if ((flags & X64_UNW_FLAG_CHAININFO) === 0) {
      return { pushBytes, allocBytes, primarySizeOfProlog };
    }
    const chainedEntryOffset = 4 + paddedSlots * 2;
    currentRva = info.readUInt32LE(chainedEntryOffset + 8);
  }

  throw new PeStackDecodeError(
    "UNWIND_CHAIN_LIMIT",
    `Unreachable chain termination in ${symbolName}`,
  );
}

function readX64RaxImmediateBeforeCall(
  prolog: Buffer,
  callIndex: number,
  symbolName: string,
  callRva: number,
): number {
  if (callIndex >= 10 && prolog[callIndex - 10] === 0x48 && prolog[callIndex - 9] === 0xb8) {
    const imm = prolog.readBigUInt64LE(callIndex - 8);
    if (imm > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new PeStackDecodeError(
        "UNSUPPORTED_CHKSTK_PROBE",
        `x64 __chkstk probe exceeds safe integer in ${symbolName}`,
        { symbolName, rva: callRva },
      );
    }
    return Number(imm);
  }
  if (
    callIndex >= 7 &&
    prolog[callIndex - 7] === 0x48 &&
    prolog[callIndex - 6] === 0xc7 &&
    prolog[callIndex - 5] === 0xc0
  ) {
    const imm = prolog.readInt32LE(callIndex - 4);
    if (imm < 0) {
      throw new PeStackDecodeError(
        "UNSUPPORTED_CHKSTK_PROBE",
        `Negative x64 __chkstk probe immediate ${imm} in ${symbolName}`,
        { symbolName, rva: callRva },
      );
    }
    return imm;
  }
  if (callIndex >= 5 && prolog[callIndex - 5] === 0xb8) {
    return prolog.readUInt32LE(callIndex - 4);
  }
  throw new PeStackDecodeError(
    "UNRESOLVED_CHKSTK_PROBE",
    `Cannot statically resolve RAX probe size before call __chkstk at RVA 0x${callRva.toString(16)} in ${symbolName}`,
    { symbolName, rva: callRva },
  );
}

function isX64SubRspRax(prolog: Buffer, offset: number): boolean {
  if (offset + 3 > prolog.length || prolog[offset] !== 0x48) {
    return false;
  }
  const mod = prolog[offset + 1];
  const modrm = prolog[offset + 2];
  return (mod === 0x29 && modrm === 0xc4) || (mod === 0x2b && modrm === 0xe0);
}

function scanX64ChkstkProbe(
  image: ParsedPeImage,
  beginAddress: number,
  endAddress: number,
  sizeOfProlog: number,
  chkstkRvas: ReadonlySet<number>,
  symbolName: string,
): number | undefined {
  if (sizeOfProlog === 0) {
    return undefined;
  }
  const prologLen = Math.min(sizeOfProlog, Math.max(0, endAddress - beginAddress));
  if (prologLen < 3) {
    return undefined;
  }
  const prolog = image.sliceRva(beginAddress, prologLen);
  if (!prolog) {
    throw new PeStackDecodeError(
      "TRUNCATED_CODE_SECTION",
      `Function prolog [0x${beginAddress.toString(16)}, +${prologLen}) is unreadable in ${symbolName}`,
      { symbolName, rva: beginAddress },
    );
  }

  let probedBytes: number | undefined;
  for (let i = 0; i <= prolog.length - 3; i += 1) {
    if (i <= prolog.length - 5 && prolog[i] === 0xe8) {
      const callRva = beginAddress + i;
      const rel32 = prolog.readInt32LE(i + 1);
      const targetRva = (callRva + 5 + rel32) >>> 0;
      const isKnownChkstk = chkstkRvas.has(targetRva);
      const hasSubRspRax = isX64SubRspRax(prolog, i + 5);
      if (isKnownChkstk && !hasSubRspRax) {
        throw new PeStackDecodeError(
          "INVALID_CHKSTK_PROLOGUE",
          `x64 call __chkstk at RVA 0x${callRva.toString(16)} in ${symbolName} is not followed by sub rsp, rax within SizeOfProlog`,
          { symbolName, rva: callRva },
        );
      }
      if (!isKnownChkstk) {
        if (!hasSubRspRax) {
          continue;
        }
        if (chkstkRvas.size > 0) {
          throw new PeStackDecodeError(
            "UNRESOLVED_CHKSTK_PROBE",
            `x64 call at RVA 0x${callRva.toString(16)} before sub rsp, rax targets 0x${targetRva.toString(16)} outside __chkstk in ${symbolName}`,
            { symbolName, rva: callRva },
          );
        }
      }
      const currentProbe = readX64RaxImmediateBeforeCall(prolog, i, symbolName, callRva);
      probedBytes = (probedBytes ?? 0) + currentProbe;
      i += 7;
      continue;
    }
    if (isX64SubRspRax(prolog, i)) {
      const subRva = beginAddress + i;
      throw new PeStackDecodeError(
        "UNRESOLVED_CHKSTK_PROBE",
        `x64 sub rsp, rax at RVA 0x${subRva.toString(16)} in ${symbolName} is not preceded by a direct call __chkstk`,
        { symbolName, rva: subRva },
      );
    }
  }
  return probedBytes;
}

interface Arm64UnwindResult {
  readonly endAddress: number;
  readonly preIndexedSaveBytes: number;
  readonly fixedAllocBytes: number;
  readonly prologByteLength: number;
}

function decodeArm64OpcodeStream(
  codes: Buffer,
  startIndex: number,
  symbolName: string,
  rva: number,
  accumulateProlog: boolean,
): {
  readonly preIndexedSaveBytes: number;
  readonly fixedAllocBytes: number;
  readonly prologInsns: number;
} {
  let preIndexedSaveBytes = 0;
  let fixedAllocBytes = 0;
  let prologInsns = 0;
  let cursor = startIndex;

  while (cursor < codes.length) {
    const b0 = codes[cursor]!;
    if (b0 <= 0x1f) {
      if (accumulateProlog) {
        fixedAllocBytes += (b0 & 0x1f) * 16;
        prologInsns += 1;
      }
      cursor += 1;
      continue;
    }
    if (b0 <= 0x3f) {
      if (accumulateProlog) {
        preIndexedSaveBytes += (b0 & 0x1f) * 8;
        prologInsns += 1;
      }
      cursor += 1;
      continue;
    }
    if (b0 <= 0x7f) {
      if (accumulateProlog) {
        prologInsns += 1;
      }
      cursor += 1;
      continue;
    }
    if (b0 <= 0xbf) {
      if (accumulateProlog) {
        preIndexedSaveBytes += ((b0 & 0x3f) + 1) * 8;
        prologInsns += 1;
      }
      cursor += 1;
      continue;
    }
    if (b0 <= 0xdf) {
      if (b0 === 0xdf) {
        throw new PeStackDecodeError(
          "UNSUPPORTED_ARM64_ALLOC_Z",
          `Runtime-dependent ARM64 SVE alloc_z opcode (0xdf) in ${symbolName}`,
          { symbolName, rva },
        );
      }
      if (cursor + 2 > codes.length) {
        throw new PeStackDecodeError(
          "TRUNCATED_ARM64_XDATA",
          `Truncated 2-byte ARM64 unwind opcode 0x${b0.toString(16)} in ${symbolName}`,
          { symbolName, rva },
        );
      }
      const b1 = codes[cursor + 1]!;
      if (accumulateProlog) {
        if (b0 <= 0xc7) {
          fixedAllocBytes += (((b0 & 0x07) << 8) | b1) * 16;
        } else if (b0 >= 0xcc && b0 <= 0xcf) {
          preIndexedSaveBytes += ((b1 & 0x3f) + 1) * 8;
        } else if (b0 >= 0xd4 && b0 <= 0xd5) {
          preIndexedSaveBytes += ((b1 & 0x1f) + 1) * 8;
        } else if (b0 >= 0xda && b0 <= 0xdb) {
          preIndexedSaveBytes += ((b1 & 0x3f) + 1) * 8;
        } else if (b0 === 0xde) {
          preIndexedSaveBytes += ((b1 & 0x1f) + 1) * 8;
        }
        prologInsns += 1;
      }
      cursor += 2;
      continue;
    }

    switch (b0) {
      case 0xe0: // alloc_l (4 bytes)
        if (cursor + 4 > codes.length) {
          throw new PeStackDecodeError(
            "TRUNCATED_ARM64_XDATA",
            `Truncated ARM64 alloc_l opcode in ${symbolName}`,
            { symbolName, rva },
          );
        }
        if (accumulateProlog) {
          fixedAllocBytes +=
            ((codes[cursor + 1]! << 16) | (codes[cursor + 2]! << 8) | codes[cursor + 3]!) * 16;
          prologInsns += 1;
        }
        cursor += 4;
        break;
      case 0xe1: // set_fp
      case 0xe3: // nop
      case 0xe6: // save_next
      case 0xfc: // pac_sign_lr
        if (accumulateProlog) {
          prologInsns += 1;
        }
        cursor += 1;
        break;
      case 0xe2: // add_fp
        if (cursor + 2 > codes.length) {
          throw new PeStackDecodeError(
            "TRUNCATED_ARM64_XDATA",
            `Truncated ARM64 add_fp opcode in ${symbolName}`,
            { symbolName, rva },
          );
        }
        if (accumulateProlog) {
          prologInsns += 1;
        }
        cursor += 2;
        break;
      case 0xe4: // end
        return { preIndexedSaveBytes, fixedAllocBytes, prologInsns };
      case 0xe5: // end_c
        cursor += 1;
        break;
      case 0xe7: {
        if (cursor + 3 > codes.length) {
          throw new PeStackDecodeError(
            "TRUNCATED_ARM64_XDATA",
            `Truncated ARM64 save_any_reg (0xe7) opcode in ${symbolName}`,
            { symbolName, rva },
          );
        }
        const b1 = codes[cursor + 1]!;
        const b2 = codes[cursor + 2]!;
        const regClass = (b2 >>> 6) & 0x3;
        if ((b1 & 0x80) !== 0 || regClass === 3) {
          throw new PeStackDecodeError(
            "UNSUPPORTED_ARM64_SVE_SAVE",
            `Unsupported ARM64 SVE register save (0xe7) in ${symbolName}`,
            { symbolName, rva },
          );
        }
        if (accumulateProlog && (b1 & 0x20) !== 0) {
          preIndexedSaveBytes += ((b2 & 0x3f) + 1) * 16;
        }
        if (accumulateProlog) {
          prologInsns += 1;
        }
        cursor += 3;
        break;
      }
      default:
        throw new PeStackDecodeError(
          "UNSUPPORTED_ARM64_UNWIND_OPCODE",
          `Unknown ARM64 .xdata unwind opcode 0x${b0.toString(16)} in ${symbolName}`,
          { symbolName, rva },
        );
    }
  }

  throw new PeStackDecodeError(
    "TRUNCATED_ARM64_XDATA",
    `ARM64 unwind bytecode starting at index ${startIndex} missing end (0xe4) terminator in ${symbolName}`,
    { symbolName, rva },
  );
}

function decodeArm64UnwindInfo(
  image: ParsedPeImage,
  entry: PePdataEntry,
  symbolName: string,
): Arm64UnwindResult {
  const flag = entry.unwindInfo & 0x3;
  if (flag === 1 || flag === 2) {
    const funcLenBytes = ((entry.unwindInfo >>> 2) & 0x7ff) * 4;
    const regI = (entry.unwindInfo >>> 16) & 0xf;
    if (regI > 10) {
      throw new PeStackDecodeError(
        "INVALID_ARM64_PACKED_REGI",
        `Invalid ARM64 packed .pdata RegI=${regI} in ${symbolName}`,
        { symbolName, rva: entry.beginAddress },
      );
    }
    const frameSizeBytes = ((entry.unwindInfo >>> 23) & 0x1ff) * 16;
    return {
      endAddress: entry.beginAddress + funcLenBytes,
      preIndexedSaveBytes: 0,
      fixedAllocBytes: frameSizeBytes,
      prologByteLength: funcLenBytes,
    };
  }
  if (flag !== 0) {
    throw new PeStackDecodeError(
      "INVALID_ARM64_PDATA_FLAG",
      `Unsupported ARM64 .pdata flag ${flag} in ${symbolName}`,
      { symbolName, rva: entry.beginAddress },
    );
  }

  const xdataRva = entry.unwindInfo;
  const headerSlice = image.sliceRva(xdataRva, 4);
  if (!headerSlice) {
    throw new PeStackDecodeError(
      "TRUNCATED_ARM64_XDATA",
      `Missing or truncated ARM64 .xdata header at RVA 0x${xdataRva.toString(16)} in ${symbolName}`,
      { symbolName, rva: entry.beginAddress },
    );
  }
  const word0 = headerSlice.readUInt32LE(0);
  const funcLenBytes = (word0 & 0x3ffff) * 4;
  const version = (word0 >>> 18) & 0x3;
  if (version !== 0) {
    throw new PeStackDecodeError(
      "UNSUPPORTED_ARM64_XDATA_VERSION",
      `Unsupported ARM64 .xdata version ${version} in ${symbolName}`,
      { symbolName, rva: entry.beginAddress },
    );
  }
  const eBit = ((word0 >>> 21) & 1) !== 0;
  let epilogCount = (word0 >>> 22) & 0x1f;
  let codeWords = (word0 >>> 27) & 0x1f;
  let bodyOffset = 4;

  if (epilogCount === 0 && codeWords === 0) {
    const extHeader = image.sliceRva(xdataRva, 8);
    if (!extHeader) {
      throw new PeStackDecodeError(
        "TRUNCATED_ARM64_XDATA",
        `Truncated ARM64 extended .xdata header in ${symbolName}`,
        { symbolName, rva: entry.beginAddress },
      );
    }
    const word1 = extHeader.readUInt32LE(4);
    if (word1 >>> 24 !== 0) {
      throw new PeStackDecodeError(
        "CORRUPT_ARM64_XDATA_HEADER",
        `Reserved bits non-zero in ARM64 extended .xdata header for ${symbolName}`,
        { symbolName, rva: entry.beginAddress },
      );
    }
    epilogCount = word1 & 0xffff;
    codeWords = (word1 >>> 16) & 0xff;
    bodyOffset = 8;
  }

  const epilogScopeBytes = eBit ? 0 : epilogCount * 4;
  const codeByteLen = codeWords * 4;
  const fullSlice = image.sliceRva(xdataRva, bodyOffset + epilogScopeBytes + codeByteLen);
  if (!fullSlice) {
    throw new PeStackDecodeError(
      "TRUNCATED_ARM64_XDATA",
      `Truncated ARM64 .xdata payload (${bodyOffset + epilogScopeBytes + codeByteLen} bytes) in ${symbolName}`,
      { symbolName, rva: entry.beginAddress },
    );
  }

  const codes = fullSlice.subarray(
    bodyOffset + epilogScopeBytes,
    bodyOffset + epilogScopeBytes + codeByteLen,
  );
  if (codeByteLen === 0) {
    return {
      endAddress: entry.beginAddress + funcLenBytes,
      preIndexedSaveBytes: 0,
      fixedAllocBytes: 0,
      prologByteLength: 0,
    };
  }

  const prolog = decodeArm64OpcodeStream(codes, 0, symbolName, entry.beginAddress, true);
  if (eBit && epilogCount > 0) {
    if (epilogCount >= codeByteLen) {
      throw new PeStackDecodeError(
        "TRUNCATED_ARM64_XDATA",
        `ARM64 packed epilog index ${epilogCount} exceeds unwind bytecode length ${codeByteLen} in ${symbolName}`,
        { symbolName, rva: entry.beginAddress },
      );
    }
    decodeArm64OpcodeStream(codes, epilogCount, symbolName, entry.beginAddress, false);
  } else if (!eBit) {
    for (let i = 0; i < epilogCount; i += 1) {
      const scope = fullSlice.readUInt32LE(bodyOffset + i * 4);
      const startIndex = (scope >>> 22) & 0x3ff;
      if (startIndex >= codeByteLen) {
        throw new PeStackDecodeError(
          "TRUNCATED_ARM64_XDATA",
          `ARM64 epilog scope start index ${startIndex} exceeds unwind bytecode length ${codeByteLen} in ${symbolName}`,
          { symbolName, rva: entry.beginAddress },
        );
      }
      decodeArm64OpcodeStream(codes, startIndex, symbolName, entry.beginAddress, false);
    }
  }

  return {
    endAddress: entry.beginAddress + funcLenBytes,
    preIndexedSaveBytes: prolog.preIndexedSaveBytes,
    fixedAllocBytes: prolog.fixedAllocBytes,
    prologByteLength: Math.min(funcLenBytes, prolog.prologInsns * 4),
  };
}

function readArm64X15ImmediateBeforeBl(
  prolog: Buffer,
  blOffset: number,
  symbolName: string,
  blRva: number,
): number {
  const movkParts: { readonly hw: number; readonly imm16: bigint }[] = [];
  let cursor = blOffset - 4;
  while (cursor >= 0) {
    const insn = prolog.readUInt32LE(cursor);
    if (insn === 0xd503201f) {
      cursor -= 4;
      continue;
    }
    const hw = (insn >>> 21) & 0x3;
    const is32Bit = (insn & 0x80000000) === 0;
    const imm16 = BigInt((insn >>> 5) & 0xffff);
    if ((insn & 0x7f80001f) === 0x7280000f) {
      if (is32Bit && hw >= 2) {
        throw new PeStackDecodeError(
          "UNSUPPORTED_CHKSTK_PROBE",
          `Invalid 32-bit MOVK w15 shift in ${symbolName}`,
          { symbolName, rva: blRva },
        );
      }
      movkParts.push({ hw, imm16 });
      cursor -= 4;
      continue;
    }
    if ((insn & 0x7f80001f) === 0x5280000f) {
      if (is32Bit && hw >= 2) {
        throw new PeStackDecodeError(
          "UNSUPPORTED_CHKSTK_PROBE",
          `Invalid 32-bit MOVZ w15 shift in ${symbolName}`,
          { symbolName, rva: blRva },
        );
      }
      let units = imm16 << BigInt(hw * 16);
      for (let i = movkParts.length - 1; i >= 0; i -= 1) {
        const part = movkParts[i]!;
        const shift = BigInt(part.hw * 16);
        units = (units & ~(0xffffn << shift)) | (part.imm16 << shift);
      }
      const bytes = units * 16n;
      if (bytes > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new PeStackDecodeError(
          "UNSUPPORTED_CHKSTK_PROBE",
          `ARM64 __chkstk probe exceeds safe integer in ${symbolName}`,
          { symbolName, rva: blRva },
        );
      }
      return Number(bytes);
    }
    break;
  }

  throw new PeStackDecodeError(
    "UNRESOLVED_CHKSTK_PROBE",
    `Cannot resolve x15 immediate via MOVZ/MOVK before bl __chkstk at RVA 0x${blRva.toString(16)} in ${symbolName}`,
    { symbolName, rva: blRva },
  );
}

interface Arm64BackwardBranch {
  readonly branchOffset: number;
  readonly targetOffset: number;
}

function collectArm64BackwardBranches(funcBytes: Buffer): readonly Arm64BackwardBranch[] {
  const branches: Arm64BackwardBranch[] = [];
  for (let off = 0; off <= funcBytes.length - 4; off += 4) {
    const insn = funcBytes.readUInt32LE(off);
    let deltaInsns: number | undefined;
    if ((insn & 0xfc000000) >>> 0 === 0x14000000) {
      // b imm26
      deltaInsns = (insn << 6) >> 6;
    } else if ((insn & 0xff000010) >>> 0 === 0x54000000) {
      // b.cond imm19
      deltaInsns = (insn << 8) >> 13;
    } else if ((insn & 0x7e000000) >>> 0 === 0x34000000) {
      // cbz / cbnz imm19
      deltaInsns = (insn << 8) >> 13;
    } else if ((insn & 0x7e000000) >>> 0 === 0x36000000) {
      // tbz / tbnz imm14
      deltaInsns = (insn << 13) >> 18;
    }
    if (deltaInsns !== undefined) {
      const targetOffset = off + deltaInsns * 4;
      if (targetOffset >= 0 && targetOffset <= off) {
        branches.push({ branchOffset: off, targetOffset });
      }
    }
  }
  return branches;
}

function scanArm64ChkstkProbe(
  image: ParsedPeImage,
  beginAddress: number,
  endAddress: number,
  prologByteLength: number,
  chkstkRvas: ReadonlySet<number>,
  symbolName: string,
): {
  readonly inPrologProbedBytes: number | undefined;
  readonly postPrologProbedBytes: number | undefined;
} {
  const funcLenBytes = Math.max(0, endAddress - beginAddress);
  if (funcLenBytes < 4) {
    return { inPrologProbedBytes: undefined, postPrologProbedBytes: undefined };
  }
  const funcBytes = image.sliceRva(beginAddress, funcLenBytes);
  if (!funcBytes) {
    throw new PeStackDecodeError(
      "TRUNCATED_CODE_SECTION",
      `ARM64 function body [0x${beginAddress.toString(16)}, +${funcLenBytes}) is unreadable in ${symbolName}`,
      { symbolName, rva: beginAddress },
    );
  }

  const backwardBranches = collectArm64BackwardBranches(funcBytes);
  let inPrologProbedBytes: number | undefined;
  let currentPostPrologBytes = 0;
  let peakPostPrologBytes: number | undefined;
  for (let off = 0; off <= funcBytes.length - 4; off += 4) {
    const insn = funcBytes.readUInt32LE(off);
    if (off >= prologByteLength) {
      if (insn === 0x910003bf) {
        // mov sp, x29 resets dynamic stack allocation to the fixed frame pointer.
        currentPostPrologBytes = 0;
        continue;
      }
      if ((insn & 0xff8003ff) >>> 0 === 0x910003ff) {
        // add sp, sp, #imm12{, lsl #12} deallocates dynamic stack space.
        const sh = (insn >>> 22) & 1;
        const imm12 = (insn >>> 10) & 0xfff;
        const restoreBytes = imm12 << (sh ? 12 : 0);
        currentPostPrologBytes = Math.max(0, currentPostPrologBytes - restoreBytes);
        continue;
      }
    }
    if ((insn & 0xfc000000) >>> 0 === 0x94000000) {
      const blRva = beginAddress + off;
      const imm26 = (insn << 6) >> 6;
      const targetRva = (blRva + imm26 * 4) >>> 0;
      if (chkstkRvas.has(targetRva)) {
        if (off + 8 > funcBytes.length || funcBytes.readUInt32LE(off + 4) !== 0xcb2f73ff) {
          throw new PeStackDecodeError(
            "INVALID_CHKSTK_PROLOGUE",
            `ARM64 bl __chkstk at RVA 0x${blRva.toString(16)} in ${symbolName} is not followed by sub sp, sp, x15, lsl #4`,
            { symbolName, rva: blRva },
          );
        }
      }
      continue;
    }
    if (insn !== 0xcb2f73ff) {
      continue;
    }
    if (off < 4) {
      throw new PeStackDecodeError(
        "UNRESOLVED_CHKSTK_PROBE",
        `ARM64 sub sp, sp, x15, lsl #4 at RVA 0x${(beginAddress + off).toString(16)} in ${symbolName} has no preceding bl instruction`,
        { symbolName, rva: beginAddress + off },
      );
    }
    const prev = funcBytes.readUInt32LE(off - 4);
    if ((prev & 0xfc000000) >>> 0 !== 0x94000000) {
      throw new PeStackDecodeError(
        "UNRESOLVED_CHKSTK_PROBE",
        `ARM64 sub sp, sp, x15, lsl #4 at RVA 0x${(beginAddress + off).toString(16)} in ${symbolName} is not preceded by a bl instruction`,
        { symbolName, rva: beginAddress + off },
      );
    }
    const blOffset = off - 4;
    const blRva = beginAddress + blOffset;
    const imm26 = (prev << 6) >> 6;
    const targetRva = (blRva + imm26 * 4) >>> 0;
    if (chkstkRvas.size > 0 && !chkstkRvas.has(targetRva)) {
      throw new PeStackDecodeError(
        "UNRESOLVED_CHKSTK_PROBE",
        `ARM64 bl at RVA 0x${blRva.toString(16)} before sub sp, sp, x15, lsl #4 targets 0x${targetRva.toString(16)} outside __chkstk in ${symbolName}`,
        { symbolName, rva: blRva },
      );
    }
    const probe = readArm64X15ImmediateBeforeBl(funcBytes, blOffset, symbolName, blRva);
    if (off < prologByteLength) {
      inPrologProbedBytes = (inPrologProbedBytes ?? 0) + probe;
    } else {
      if (backwardBranches.some((b) => b.targetOffset <= off && b.branchOffset >= off)) {
        throw new PeStackDecodeError(
          "UNBOUNDED_LOOP_CHKSTK_PROBE",
          `ARM64 post-prologue __chkstk probe at RVA 0x${(beginAddress + off).toString(16)} in ${symbolName} lies inside a backward-branch loop`,
          { symbolName, rva: beginAddress + off },
        );
      }
      currentPostPrologBytes += probe;
      if (peakPostPrologBytes === undefined || currentPostPrologBytes > peakPostPrologBytes) {
        peakPostPrologBytes = currentPostPrologBytes;
      }
    }
  }
  return { inPrologProbedBytes, postPrologProbedBytes: peakPostPrologBytes };
}

export function measurePeFunctionStackBytes(
  image: ParsedPeImage,
  functionRva: number,
  symbolName: string,
  chkstkRvas: ReadonlySet<number>,
): PeFunctionStackMeasurement {
  const { entry, endAddress } = findPdataEntryForRva(image, functionRva, symbolName);

  if (image.arch === "x64") {
    const { pushBytes, allocBytes, primarySizeOfProlog } = decodeX64UnwindChain(
      image,
      entry.unwindInfo,
      symbolName,
    );
    const probedBytes = scanX64ChkstkProbe(
      image,
      entry.beginAddress,
      endAddress,
      primarySizeOfProlog,
      chkstkRvas,
      symbolName,
    );
    if (probedBytes !== undefined && probedBytes !== allocBytes) {
      throw new PeStackDecodeError(
        "CHKSTK_ALLOC_MISMATCH",
        `x64 __chkstk probe (${probedBytes} bytes) disagrees with unwind allocBytes (${allocBytes} bytes, pushBytes=${pushBytes}) in ${symbolName}`,
        { symbolName, rva: functionRva },
      );
    }
    return {
      symbolName,
      functionRva,
      beginAddress: entry.beginAddress,
      endAddress,
      prologueSaveBytes: pushBytes,
      fixedAllocBytes: allocBytes,
      probedBytes,
      totalBytes: pushBytes + allocBytes,
      hasChkstkProbe: probedBytes !== undefined,
    };
  }

  const decoded = decodeArm64UnwindInfo(image, entry, symbolName);
  const { inPrologProbedBytes, postPrologProbedBytes } = scanArm64ChkstkProbe(
    image,
    entry.beginAddress,
    decoded.endAddress,
    decoded.prologByteLength,
    chkstkRvas,
    symbolName,
  );
  let resolvedAllocBytes = decoded.fixedAllocBytes;
  if (inPrologProbedBytes !== undefined) {
    if (decoded.fixedAllocBytes === 0) {
      resolvedAllocBytes = inPrologProbedBytes;
    } else if (decoded.fixedAllocBytes !== inPrologProbedBytes) {
      throw new PeStackDecodeError(
        "CHKSTK_ALLOC_MISMATCH",
        `ARM64 __chkstk probe (${inPrologProbedBytes} bytes) disagrees with fixed unwind alloc (${decoded.fixedAllocBytes} bytes, preIndexedSaveBytes=${decoded.preIndexedSaveBytes}) in ${symbolName}`,
        { symbolName, rva: functionRva },
      );
    }
  }
  const probedBytes =
    inPrologProbedBytes !== undefined || postPrologProbedBytes !== undefined
      ? (inPrologProbedBytes ?? 0) + (postPrologProbedBytes ?? 0)
      : undefined;
  return {
    symbolName,
    functionRva,
    beginAddress: entry.beginAddress,
    endAddress: decoded.endAddress,
    prologueSaveBytes: decoded.preIndexedSaveBytes,
    fixedAllocBytes: decoded.fixedAllocBytes,
    probedBytes,
    totalBytes: decoded.preIndexedSaveBytes + resolvedAllocBytes + (postPrologProbedBytes ?? 0),
    hasChkstkProbe: probedBytes !== undefined,
  };
}
