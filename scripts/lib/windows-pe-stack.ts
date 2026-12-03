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

export function isExecutableCodeRva(image: ParsedPeImage, rva: number, byteLength = 1): boolean {
  if (byteLength <= 0) {
    return false;
  }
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
    if (rva >= section.virtualAddress && rva + byteLength <= section.virtualAddress + mappedSpan) {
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

function findCandidatePdataEntryIndex(entries: readonly PePdataEntry[], rva: number): number {
  let lo = 0;
  let hi = entries.length - 1;
  let candidateIndex = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const entry = entries[mid]!;
    if (entry.beginAddress <= rva) {
      candidateIndex = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return candidateIndex;
}

export interface CoveringPdataCandidate {
  readonly beginAddress: number;
  readonly malformed: boolean;
}

export function findCoveringPdataCandidate(
  image: ParsedPeImage,
  rva: number,
): CoveringPdataCandidate | undefined {
  const entries = image.pdataEntries;
  const candidateIndex = findCandidatePdataEntryIndex(entries, rva);
  if (candidateIndex < 0) {
    return undefined;
  }
  const entry = entries[candidateIndex]!;
  let endAddress: number;
  if (image.arch === "x64") {
    endAddress = entry.endAddress ?? entry.beginAddress;
  } else if (entry.endAddress !== undefined) {
    endAddress = entry.endAddress;
  } else {
    const flag = entry.unwindInfo & 0x3;
    const xdataHeader = flag === 0 ? image.sliceRva(entry.unwindInfo, 4) : undefined;
    if (flag !== 0 || !xdataHeader) {
      if (
        rva >= entry.beginAddress &&
        (candidateIndex + 1 >= entries.length || rva < entries[candidateIndex + 1]!.beginAddress)
      ) {
        return { beginAddress: entry.beginAddress, malformed: true };
      }
      return undefined;
    }
    const funcLenBytes = (xdataHeader.readUInt32LE(0) & 0x3ffff) * 4;
    endAddress = entry.beginAddress + funcLenBytes;
  }
  if (rva < entry.beginAddress || rva >= endAddress) {
    return undefined;
  }
  return { beginAddress: entry.beginAddress, malformed: false };
}

export function findCoveringPdataBeginAddress(
  image: ParsedPeImage,
  rva: number,
): number | undefined {
  const candidate = findCoveringPdataCandidate(image, rva);
  return candidate && !candidate.malformed ? candidate.beginAddress : undefined;
}

function findPdataEntryForRva(
  image: ParsedPeImage,
  functionRva: number,
  symbolName: string,
): { readonly entry: PePdataEntry; readonly endAddress: number } {
  const entries = image.pdataEntries;
  const candidateIndex = findCandidatePdataEntryIndex(entries, functionRva);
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

export type X64DecodedInstruction =
  | {
      readonly ok: true;
      readonly nextPos: number;
      readonly kind:
        | "call-rel32"
        | "call-indirect"
        | "jmp-rel32"
        | "jmp-rel8"
        | "jcc-rel32"
        | "jcc-rel8"
        | "jmp-indirect"
        | "ret"
        | "sub-rsp-rax"
        | "mov-rax-imm"
        | "nop"
        | "other";
      readonly rel: number | undefined;
      readonly immediate: number | undefined;
      readonly immediateError: string | undefined;
      readonly modifiesRsp: boolean;
    }
  | {
      readonly ok: false;
      readonly offset: number;
      readonly byte: number | undefined;
    };

function decodeX64ModRmLength(code: Buffer, modrmPos: number): number | undefined {
  if (modrmPos >= code.length) {
    return undefined;
  }
  const modrm = code[modrmPos]!;
  const mod = (modrm >>> 6) & 3;
  const rm = modrm & 7;
  if (mod === 3) {
    return 1;
  }
  let len = 1;
  let hasSibDisp32 = false;
  if (rm === 4) {
    if (modrmPos + 1 >= code.length) {
      return undefined;
    }
    const sib = code[modrmPos + 1]!;
    len += 1;
    if (mod === 0 && (sib & 7) === 5) {
      hasSibDisp32 = true;
    }
  }
  if (mod === 0) {
    if (rm === 5 || hasSibDisp32) {
      len += 4;
    }
  } else if (mod === 1) {
    len += 1;
  } else {
    len += 4;
  }
  return modrmPos + len <= code.length ? len : undefined;
}

export function decodeX64Instruction(code: Buffer, pos: number): X64DecodedInstruction {
  if (pos < 0 || pos >= code.length) {
    return { ok: false, offset: pos, byte: undefined };
  }

  let cursor = pos;
  let has66 = false;
  let has67 = false;
  let hasF2 = false;
  let hasF3 = false;
  let rex: number | undefined;
  while (cursor < code.length) {
    const b = code[cursor]!;
    if (b === 0x66) {
      has66 = true;
      cursor += 1;
      continue;
    }
    if (b === 0x67) {
      has67 = true;
      cursor += 1;
      continue;
    }
    if (b === 0xf2) {
      hasF2 = true;
      cursor += 1;
      continue;
    }
    if (b === 0xf3) {
      hasF3 = true;
      cursor += 1;
      continue;
    }
    if (
      b === 0xf0 ||
      b === 0x26 ||
      b === 0x2e ||
      b === 0x36 ||
      b === 0x3e ||
      b === 0x64 ||
      b === 0x65
    ) {
      cursor += 1;
      continue;
    }
    if (b >= 0x40 && b <= 0x4f) {
      rex = b;
      cursor += 1;
      break;
    }
    break;
  }
  if (cursor >= code.length) {
    return { ok: false, offset: pos, byte: code[pos] };
  }

  const op = code[cursor]!;
  const rexW = rex !== undefined && (rex & 0x08) !== 0;
  const rexR = rex !== undefined && (rex & 0x04) !== 0;
  const rexB = rex !== undefined && (rex & 0x01) !== 0;
  const immZ = has66 && !rexW ? 2 : 4;

  const fail = (byte: number | undefined = op): X64DecodedInstruction => ({
    ok: false,
    offset: pos,
    byte,
  });

  const okResult = (
    nextPos: number,
    options?: {
      readonly kind?: Extract<X64DecodedInstruction, { readonly ok: true }>["kind"] | undefined;
      readonly rel?: number | undefined;
      readonly immediate?: number | undefined;
      readonly immediateError?: string | undefined;
      readonly modifiesRsp?: boolean | undefined;
    },
  ): X64DecodedInstruction => {
    if (nextPos > code.length) {
      return fail(code[pos]);
    }
    return {
      ok: true,
      nextPos,
      kind: options?.kind ?? "other",
      rel: options?.rel,
      immediate: options?.immediate,
      immediateError: options?.immediateError,
      modifiesRsp: options?.modifiesRsp ?? true,
    };
  };

  const readModRm = (
    modrmPos: number,
  ):
    | {
        readonly len: number;
        readonly mod: number;
        readonly reg: number;
        readonly rm: number;
        readonly modrm: number;
      }
    | undefined => {
    const len = decodeX64ModRmLength(code, modrmPos);
    if (len === undefined) {
      return undefined;
    }
    const modrm = code[modrmPos]!;
    return {
      len,
      mod: (modrm >>> 6) & 3,
      reg: (modrm >>> 3) & 7,
      rm: modrm & 7,
      modrm,
    };
  };

  const vexMap1ModifiesRsp = (
    vexOp: number,
    vexPp: number,
    writesRegRsp: boolean,
    writesRmRsp: boolean,
  ): boolean => {
    if (vexOp === 0x2c || vexOp === 0x2d || vexOp === 0x50 || vexOp === 0xc5 || vexOp === 0xd7) {
      return writesRegRsp;
    }
    if (vexOp === 0x7e) {
      return vexPp === 2 ? false : writesRmRsp;
    }
    if (
      (vexOp >= 0x10 && vexOp <= 0x17) ||
      (vexOp >= 0x28 && vexOp <= 0x2b) ||
      vexOp === 0x2e ||
      vexOp === 0x2f ||
      (vexOp >= 0x51 && vexOp <= 0x76) ||
      vexOp === 0x7c ||
      vexOp === 0x7d ||
      vexOp === 0x7f ||
      vexOp === 0xc2 ||
      vexOp === 0xc4 ||
      vexOp === 0xc6 ||
      (vexOp >= 0xd0 && vexOp <= 0xf7) ||
      (vexOp >= 0xf8 && vexOp <= 0xfe)
    ) {
      return false;
    }
    return true;
  };

  // VEX 2-byte prefix (0xc5) and 3-byte prefix (0xc4); invalid when preceded by REX in 64-bit mode.
  if (op === 0xc5) {
    if (rex !== undefined || cursor + 3 > code.length) {
      return fail(op);
    }
    const vexByte1 = code[cursor + 1]!;
    const vexOp = code[cursor + 2]!;
    if (vexOp === 0x77) {
      return okResult(cursor + 3, { modifiesRsp: false });
    }
    const modrm = readModRm(cursor + 3);
    if (!modrm) {
      return fail(vexOp);
    }
    const hasImm8 =
      vexOp === 0xc2 ||
      vexOp === 0xc4 ||
      vexOp === 0xc5 ||
      vexOp === 0xc6 ||
      (vexOp >= 0x70 && vexOp <= 0x73);
    const vexR = (vexByte1 & 0x80) === 0;
    const writesRegRsp = modrm.reg === 4 && !vexR;
    const writesRmRsp = modrm.mod === 3 && modrm.rm === 4;
    return okResult(cursor + 3 + modrm.len + (hasImm8 ? 1 : 0), {
      modifiesRsp: vexMap1ModifiesRsp(vexOp, vexByte1 & 0x03, writesRegRsp, writesRmRsp),
    });
  }

  if (op === 0xc4) {
    if (rex !== undefined || cursor + 4 > code.length) {
      return fail(op);
    }
    const vexByte1 = code[cursor + 1]!;
    const vexByte2 = code[cursor + 2]!;
    const map = vexByte1 & 0x1f;
    if (map !== 1 && map !== 2 && map !== 3) {
      return fail(vexByte1);
    }
    const vexOp = code[cursor + 3]!;
    if (map === 1 && vexOp === 0x77) {
      return okResult(cursor + 4, { modifiesRsp: false });
    }
    const modrm = readModRm(cursor + 4);
    if (!modrm) {
      return fail(vexOp);
    }
    const hasImm8 =
      map === 3 ||
      (map === 1 &&
        (vexOp === 0xc2 ||
          vexOp === 0xc4 ||
          vexOp === 0xc5 ||
          vexOp === 0xc6 ||
          (vexOp >= 0x70 && vexOp <= 0x73)));
    const vexR = (vexByte1 & 0x80) === 0;
    const vexB = (vexByte1 & 0x20) === 0;
    const writesRegRsp = modrm.reg === 4 && !vexR;
    const writesRmRsp = modrm.mod === 3 && modrm.rm === 4 && !vexB;
    let modifiesRsp = true;
    if (map === 1) {
      modifiesRsp = vexMap1ModifiesRsp(vexOp, vexByte2 & 0x03, writesRegRsp, writesRmRsp);
    } else if (map === 2) {
      if (
        (vexOp >= 0x00 && vexOp <= 0x41) ||
        vexOp === 0x58 ||
        vexOp === 0x59 ||
        vexOp === 0x5a ||
        vexOp === 0x78 ||
        vexOp === 0x79 ||
        (vexOp >= 0xdc && vexOp <= 0xdf)
      ) {
        modifiesRsp = false;
      }
    } else if (
      (vexOp >= 0x04 && vexOp <= 0x0f) ||
      (vexOp >= 0x18 && vexOp <= 0x22) ||
      (vexOp >= 0x40 && vexOp <= 0x44) ||
      (vexOp >= 0x4a && vexOp <= 0x4c) ||
      (vexOp >= 0x60 && vexOp <= 0x63) ||
      vexOp === 0xdf
    ) {
      modifiesRsp = false;
    }
    return okResult(cursor + 4 + modrm.len + (hasImm8 ? 1 : 0), { modifiesRsp });
  }

  // Two-byte and three-byte 0x0f escape map MUST dispatch before op <= 0x3f.
  if (op === 0x0f) {
    if (cursor + 2 > code.length) {
      return fail(op);
    }
    const op2 = code[cursor + 1]!;
    if (
      op2 === 0x05 ||
      op2 === 0x06 ||
      op2 === 0x07 ||
      op2 === 0x08 ||
      op2 === 0x09 ||
      op2 === 0x0b ||
      (op2 >= 0x30 && op2 <= 0x35) ||
      op2 === 0x77 ||
      op2 === 0xa0 ||
      op2 === 0xa1 ||
      op2 === 0xa2 ||
      op2 === 0xa8 ||
      op2 === 0xa9 ||
      op2 === 0xaa ||
      (op2 >= 0xc8 && op2 <= 0xcf)
    ) {
      const modifiesRsp =
        op2 === 0x0b || op2 === 0x77 || op2 === 0xa2
          ? false
          : op2 >= 0xc8 && op2 <= 0xcf
            ? (op2 & 7) === 4 && !rexB
            : true;
      return okResult(cursor + 2, { modifiesRsp });
    }
    if (op2 >= 0x80 && op2 <= 0x8f) {
      if (cursor + 6 > code.length) {
        return fail(op2);
      }
      return okResult(cursor + 6, {
        kind: "jcc-rel32",
        rel: code.readInt32LE(cursor + 2),
        modifiesRsp: false,
      });
    }
    if (op2 === 0x38 || op2 === 0x3a) {
      if (cursor + 3 >= code.length) {
        return fail(op2);
      }
      const op3 = code[cursor + 2]!;
      const modrm = readModRm(cursor + 3);
      if (!modrm) {
        return fail(op3);
      }
      const writesRmRsp = modrm.mod === 3 && modrm.rm === 4 && !rexB;
      let modifiesRsp = true;
      if (op2 === 0x38) {
        if ((op3 >= 0x00 && op3 <= 0x41) || (op3 >= 0xdc && op3 <= 0xdf)) {
          modifiesRsp = false;
        }
      } else if (op3 >= 0x14 && op3 <= 0x17) {
        modifiesRsp = writesRmRsp;
      } else if (
        (op3 >= 0x08 && op3 <= 0x0f) ||
        (op3 >= 0x20 && op3 <= 0x22) ||
        (op3 >= 0x40 && op3 <= 0x44) ||
        (op3 >= 0x60 && op3 <= 0x63) ||
        op3 === 0xdf
      ) {
        modifiesRsp = false;
      }
      return okResult(cursor + 3 + modrm.len + (op2 === 0x3a ? 1 : 0), { modifiesRsp });
    }
    if (op2 === 0x78 || op2 === 0x79) {
      if ((has66 && hasF2) || hasF3) {
        return fail(op2);
      }
      const modrm = readModRm(cursor + 2);
      if (!modrm) {
        return fail(op2);
      }
      if (has66 || hasF2) {
        if (modrm.mod !== 3) {
          return fail(op2);
        }
        return okResult(cursor + 2 + modrm.len + (op2 === 0x78 ? 2 : 0), {
          modifiesRsp: false,
        });
      }
      const writesRmRsp = modrm.mod === 3 && modrm.rm === 4 && !rexB;
      return okResult(cursor + 2 + modrm.len, {
        modifiesRsp: op2 === 0x78 ? writesRmRsp : true,
      });
    }
    if (
      (op2 >= 0x70 && op2 <= 0x73) ||
      op2 === 0xa4 ||
      op2 === 0xac ||
      op2 === 0xba ||
      op2 === 0xc2 ||
      (op2 >= 0xc4 && op2 <= 0xc6)
    ) {
      const modrm = readModRm(cursor + 2);
      if (!modrm) {
        return fail(op2);
      }
      if (op2 >= 0x71 && op2 <= 0x73 && modrm.mod !== 3) {
        return fail(op2);
      }
      if (op2 === 0xba && modrm.reg < 4) {
        return fail(op2);
      }
      const writesRegRsp = modrm.reg === 4 && !rexR;
      const writesRmRsp = modrm.mod === 3 && modrm.rm === 4 && !rexB;
      let modifiesRsp = true;
      if ((op2 >= 0x70 && op2 <= 0x73) || op2 === 0xc2 || op2 === 0xc4 || op2 === 0xc6) {
        modifiesRsp = false;
      } else if (op2 === 0xa4 || op2 === 0xac) {
        modifiesRsp = writesRmRsp;
      } else if (op2 === 0xba) {
        modifiesRsp = modrm.reg > 4 ? writesRmRsp : false;
      } else if (op2 === 0xc5) {
        modifiesRsp = writesRegRsp;
      }
      return okResult(cursor + 2 + modrm.len + 1, { modifiesRsp });
    }
    if (
      (op2 >= 0x00 && op2 <= 0x03) ||
      op2 === 0x0d ||
      (op2 >= 0x10 && op2 <= 0x1f) ||
      (op2 >= 0x20 && op2 <= 0x23) ||
      (op2 >= 0x28 && op2 <= 0x2f) ||
      (op2 >= 0x40 && op2 <= 0x6f) ||
      (op2 >= 0x74 && op2 <= 0x76) ||
      (op2 >= 0x7c && op2 <= 0x7f) ||
      (op2 >= 0x90 && op2 <= 0x9f) ||
      op2 === 0xa3 ||
      op2 === 0xa5 ||
      op2 === 0xab ||
      op2 === 0xad ||
      op2 === 0xae ||
      op2 === 0xaf ||
      (op2 >= 0xb0 && op2 <= 0xb9) ||
      (op2 >= 0xbb && op2 <= 0xbf) ||
      op2 === 0xc0 ||
      op2 === 0xc1 ||
      op2 === 0xc3 ||
      op2 === 0xc7 ||
      (op2 >= 0xd0 && op2 <= 0xfe)
    ) {
      if ((op2 === 0x7c || op2 === 0x7d) && ((!has66 && !hasF2) || (has66 && hasF2) || hasF3)) {
        return fail(op2);
      }
      if (op2 === 0xb8 && !hasF3) {
        return fail(op2);
      }
      if (op2 === 0xf0 && !hasF2) {
        return fail(op2);
      }
      const modrm = readModRm(cursor + 2);
      if (!modrm) {
        return fail(op2);
      }
      const writesRegRsp = modrm.reg === 4 && !rexR;
      const writesRmRsp = modrm.mod === 3 && modrm.rm === 4 && !rexB;
      let modifiesRsp = true;
      if (
        op2 === 0x0d ||
        (op2 >= 0x10 && op2 <= 0x1d) ||
        op2 === 0x1f ||
        (op2 >= 0x28 && op2 <= 0x2b) ||
        op2 === 0x2e ||
        op2 === 0x2f ||
        (op2 >= 0x51 && op2 <= 0x6f) ||
        (op2 >= 0x74 && op2 <= 0x76) ||
        op2 === 0x7c ||
        op2 === 0x7d ||
        op2 === 0x7f ||
        op2 === 0xa3 ||
        op2 === 0xc3 ||
        (op2 >= 0xd0 && op2 <= 0xd6) ||
        (op2 >= 0xd8 && op2 <= 0xfe)
      ) {
        modifiesRsp = false;
      } else if (op2 === 0x1e) {
        if (!hasF3 || modrm.modrm === 0xfa || modrm.modrm === 0xfb) {
          modifiesRsp = false;
        } else if (modrm.mod === 3 && modrm.reg === 1) {
          modifiesRsp = writesRmRsp;
        }
      } else if (op2 === 0x7e) {
        modifiesRsp = hasF3 ? false : writesRmRsp;
      } else if (
        op2 === 0x2c ||
        op2 === 0x2d ||
        (op2 >= 0x40 && op2 <= 0x4f) ||
        op2 === 0x50 ||
        op2 === 0xaf ||
        op2 === 0xb4 ||
        op2 === 0xb5 ||
        (op2 >= 0xb6 && op2 <= 0xb8) ||
        (op2 >= 0xbc && op2 <= 0xbf) ||
        op2 === 0xd7
      ) {
        modifiesRsp = writesRegRsp;
      } else if (
        (op2 >= 0x90 && op2 <= 0x9f) ||
        op2 === 0xa5 ||
        op2 === 0xab ||
        op2 === 0xad ||
        op2 === 0xb0 ||
        op2 === 0xb1 ||
        op2 === 0xb3 ||
        op2 === 0xbb
      ) {
        modifiesRsp = writesRmRsp;
      } else if (op2 === 0xc0 || op2 === 0xc1) {
        modifiesRsp = writesRegRsp || writesRmRsp;
      } else if (op2 === 0xc7) {
        modifiesRsp = modrm.mod === 3 ? writesRmRsp : modrm.reg !== 1;
      } else if (op2 === 0xae) {
        if (hasF3 && (modrm.reg === 0 || modrm.reg === 1)) {
          modifiesRsp = writesRmRsp;
        } else if (
          (modrm.mod !== 3 && modrm.reg >= 2 && modrm.reg <= 7) ||
          (modrm.mod === 3 && modrm.reg >= 5)
        ) {
          modifiesRsp = false;
        }
      }
      return okResult(cursor + 2 + modrm.len, {
        kind: op2 === 0x1f ? "nop" : "other",
        modifiesRsp,
      });
    }
    return fail(op2);
  }

  if (op <= 0x3f) {
    const low3 = op & 0x07;
    if (low3 <= 3) {
      const modrm = readModRm(cursor + 1);
      if (!modrm) {
        return fail(op);
      }
      if (
        rex === 0x48 &&
        ((op === 0x29 && modrm.modrm === 0xc4) || (op === 0x2b && modrm.modrm === 0xe0))
      ) {
        return okResult(cursor + 1 + modrm.len, { kind: "sub-rsp-rax", modifiesRsp: true });
      }
      const writesRegRsp = modrm.reg === 4 && !rexR;
      const writesRmRsp = modrm.mod === 3 && modrm.rm === 4 && !rexB;
      const modifiesRsp = op < 0x38 && (low3 <= 1 ? writesRmRsp : writesRegRsp);
      return okResult(cursor + 1 + modrm.len, { modifiesRsp });
    }
    if (low3 === 4) {
      return okResult(cursor + 2, { modifiesRsp: false });
    }
    if (low3 === 5) {
      return okResult(cursor + 1 + immZ, { modifiesRsp: false });
    }
    return fail(op);
  }

  if (op >= 0x50 && op <= 0x5f) {
    return okResult(cursor + 1, { modifiesRsp: true });
  }
  if (op === 0x63) {
    const modrm = readModRm(cursor + 1);
    return modrm
      ? okResult(cursor + 1 + modrm.len, { modifiesRsp: modrm.reg === 4 && !rexR })
      : fail(op);
  }
  if (op === 0x68) {
    return okResult(cursor + 1 + immZ, { modifiesRsp: true });
  }
  if (op === 0x69) {
    const modrm = readModRm(cursor + 1);
    return modrm
      ? okResult(cursor + 1 + modrm.len + immZ, { modifiesRsp: modrm.reg === 4 && !rexR })
      : fail(op);
  }
  if (op === 0x6a) {
    return okResult(cursor + 2, { modifiesRsp: true });
  }
  if (op === 0x6b) {
    const modrm = readModRm(cursor + 1);
    return modrm
      ? okResult(cursor + 1 + modrm.len + 1, { modifiesRsp: modrm.reg === 4 && !rexR })
      : fail(op);
  }
  if (
    (op >= 0x6c && op <= 0x6f) ||
    (op >= 0x90 && op <= 0x99) ||
    (op >= 0x9b && op <= 0x9f) ||
    (op >= 0xa4 && op <= 0xa7) ||
    (op >= 0xaa && op <= 0xaf) ||
    op === 0xc3 ||
    op === 0xc9 ||
    op === 0xcb ||
    op === 0xcc ||
    op === 0xcf ||
    op === 0xd7 ||
    (op >= 0xec && op <= 0xef) ||
    op === 0xf1 ||
    op === 0xf4 ||
    op === 0xf5 ||
    (op >= 0xf8 && op <= 0xfd)
  ) {
    const kind =
      op === 0x90 && !rexB ? "nop" : op === 0xc3 || op === 0xcb || op === 0xcf ? "ret" : "other";
    const modifiesRsp =
      op === 0x9c ||
      op === 0x9d ||
      op === 0xc9 ||
      op === 0xcb ||
      op === 0xcc ||
      op === 0xcf ||
      op === 0xf1 ||
      op === 0xf4 ||
      op === 0xfa ||
      op === 0xfb ||
      (op === 0x94 && !rexB);
    return okResult(cursor + 1, { kind, modifiesRsp });
  }
  if ((op >= 0x70 && op <= 0x7f) || op === 0xa8 || op === 0xcd || (op >= 0xe0 && op <= 0xe7)) {
    if (cursor + 2 > code.length) {
      return fail(op);
    }
    if ((op >= 0x70 && op <= 0x7f) || (op >= 0xe0 && op <= 0xe3)) {
      return okResult(cursor + 2, {
        kind: "jcc-rel8",
        rel: code.readInt8(cursor + 1),
        modifiesRsp: false,
      });
    }
    const modifiesRsp = op === 0xcd && code[cursor + 1] !== 0x29;
    return okResult(cursor + 2, { modifiesRsp });
  }
  if (op === 0x80 || op === 0x83 || op === 0xc0 || op === 0xc1 || op === 0xc6) {
    const modrm = readModRm(cursor + 1);
    if (!modrm) {
      return fail(op);
    }
    if ((op === 0xc0 || op === 0xc1) && modrm.reg === 6) {
      return fail(op);
    }
    const writesRmRsp = modrm.mod === 3 && modrm.rm === 4 && !rexB;
    const isCmp = (op === 0x80 || op === 0x83) && modrm.reg === 7;
    const modifiesRsp = op === 0xc6 && modrm.reg !== 0 ? true : !isCmp && writesRmRsp;
    return okResult(cursor + 1 + modrm.len + 1, { modifiesRsp });
  }
  if (op === 0x81 || op === 0xc7) {
    const modrm = readModRm(cursor + 1);
    if (!modrm) {
      return fail(op);
    }
    const writesRmRsp = modrm.mod === 3 && modrm.rm === 4 && !rexB;
    const isCmp = op === 0x81 && modrm.reg === 7;
    const isMovRaxImm32 =
      op === 0xc7 &&
      rexW &&
      !rexB &&
      !has66 &&
      modrm.mod === 3 &&
      modrm.reg === 0 &&
      modrm.rm === 0 &&
      cursor + 1 + modrm.len + 4 <= code.length;
    if (isMovRaxImm32) {
      const imm = code.readInt32LE(cursor + 1 + modrm.len);
      return okResult(cursor + 1 + modrm.len + immZ, {
        kind: "mov-rax-imm",
        immediate: imm >= 0 ? imm : undefined,
        immediateError: imm < 0 ? `Negative x64 __chkstk probe immediate ${imm}` : undefined,
        modifiesRsp: false,
      });
    }
    return okResult(cursor + 1 + modrm.len + immZ, { modifiesRsp: !isCmp && writesRmRsp });
  }
  if (
    (op >= 0x84 && op <= 0x8f) ||
    (op >= 0xd0 && op <= 0xd3) ||
    (op >= 0xd8 && op <= 0xdf) ||
    op === 0xfe ||
    op === 0xff
  ) {
    const modrm = readModRm(cursor + 1);
    if (!modrm) {
      return fail(op);
    }
    if (op === 0x8f && modrm.reg !== 0) {
      return fail(op);
    }
    if (op === 0xfe && modrm.reg > 1) {
      return fail(op);
    }
    if (op === 0xff && modrm.reg === 7) {
      return fail(op);
    }
    const writesRegRsp = modrm.reg === 4 && !rexR;
    const writesRmRsp = modrm.mod === 3 && modrm.rm === 4 && !rexB;
    let kind: Extract<X64DecodedInstruction, { readonly ok: true }>["kind"] = "other";
    let modifiesRsp = true;
    if (op === 0x84 || op === 0x85 || (op >= 0xd8 && op <= 0xdf)) {
      modifiesRsp = false;
    } else if (op === 0x86 || op === 0x87) {
      modifiesRsp = writesRegRsp || writesRmRsp;
    } else if (
      op === 0x88 ||
      op === 0x89 ||
      op === 0x8c ||
      (op >= 0xd0 && op <= 0xd3) ||
      op === 0xfe
    ) {
      modifiesRsp = writesRmRsp;
    } else if (op === 0x8a || op === 0x8b || op === 0x8d) {
      modifiesRsp = writesRegRsp;
    } else if (op === 0xff) {
      if (modrm.reg === 2 || modrm.reg === 3) {
        kind = "call-indirect";
        modifiesRsp = true;
      } else if (modrm.reg === 4 || modrm.reg === 5) {
        kind = "jmp-indirect";
        modifiesRsp = modrm.reg === 5;
      } else if (modrm.reg === 6) {
        modifiesRsp = true;
      } else {
        modifiesRsp = writesRmRsp;
      }
    }
    return okResult(cursor + 1 + modrm.len, { kind, modifiesRsp });
  }
  if (op >= 0xa0 && op <= 0xa3) {
    return okResult(cursor + 1 + (has67 ? 4 : 8), { modifiesRsp: false });
  }
  if (op === 0xa9) {
    return okResult(cursor + 1 + immZ, { modifiesRsp: false });
  }
  if (op >= 0xb0 && op <= 0xb7) {
    return okResult(cursor + 2, {
      modifiesRsp: (op & 7) === 4 && !rexB && rex !== undefined,
    });
  }
  if (op >= 0xb8 && op <= 0xbf) {
    const movImm = rexW ? 8 : has66 ? 2 : 4;
    if (cursor + 1 + movImm > code.length) {
      return fail(op);
    }
    if (op === 0xb8 && !rexB && !has66) {
      if (rexW) {
        const big = code.readBigUInt64LE(cursor + 1);
        return okResult(cursor + 1 + movImm, {
          kind: "mov-rax-imm",
          immediate: big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : undefined,
          immediateError:
            big > BigInt(Number.MAX_SAFE_INTEGER)
              ? "x64 __chkstk probe exceeds safe integer"
              : undefined,
          modifiesRsp: false,
        });
      }
      return okResult(cursor + 1 + movImm, {
        kind: "mov-rax-imm",
        immediate: code.readUInt32LE(cursor + 1),
        modifiesRsp: false,
      });
    }
    return okResult(cursor + 1 + movImm, {
      modifiesRsp: (op & 7) === 4 && !rexB,
    });
  }
  if (op === 0xc2 || op === 0xca) {
    return okResult(cursor + 3, { kind: "ret", modifiesRsp: true });
  }
  if (op === 0xc8) {
    return okResult(cursor + 4, { modifiesRsp: true });
  }
  if (op === 0xe8 || op === 0xe9) {
    if (cursor + 5 > code.length) {
      return fail(op);
    }
    const rel32 = code.readInt32LE(cursor + 1);
    return okResult(cursor + 5, {
      kind: op === 0xe8 ? "call-rel32" : "jmp-rel32",
      rel: rel32,
      modifiesRsp: op === 0xe8,
    });
  }
  if (op === 0xeb) {
    if (cursor + 2 > code.length) {
      return fail(op);
    }
    return okResult(cursor + 2, {
      kind: "jmp-rel8",
      rel: code.readInt8(cursor + 1),
      modifiesRsp: false,
    });
  }
  if (op === 0xf6 || op === 0xf7) {
    const modrm = readModRm(cursor + 1);
    if (!modrm) {
      return fail(op);
    }
    const imm = modrm.reg === 0 || modrm.reg === 1 ? (op === 0xf6 ? 1 : immZ) : 0;
    const writesRmRsp = modrm.mod === 3 && modrm.rm === 4 && !rexB;
    return okResult(cursor + 1 + modrm.len + imm, {
      modifiesRsp: (modrm.reg === 2 || modrm.reg === 3) && writesRmRsp,
    });
  }

  return fail(op);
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
  if (prologLen === 0) {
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
  let pos = 0;
  let prevNonNop: Extract<X64DecodedInstruction, { readonly ok: true }> | undefined;
  while (pos < prolog.length) {
    const decoded = decodeX64Instruction(prolog, pos);
    if (!decoded.ok) {
      const badRva = beginAddress + decoded.offset;
      throw new PeStackDecodeError(
        "UNSUPPORTED_X64_PROLOG_OPCODE",
        `Unsupported or truncated x64 opcode 0x${(decoded.byte ?? 0).toString(16)} at RVA 0x${badRva.toString(16)} inside prolog of ${symbolName}`,
        { symbolName, rva: badRva },
      );
    }

    if (decoded.kind === "call-rel32") {
      const callRva = beginAddress + pos;
      const targetRva = (beginAddress + decoded.nextPos + (decoded.rel ?? 0)) >>> 0;
      const isKnownChkstk = chkstkRvas.has(targetRva);
      const nextDecoded =
        decoded.nextPos < prolog.length ? decodeX64Instruction(prolog, decoded.nextPos) : undefined;
      if (nextDecoded && !nextDecoded.ok) {
        const badRva = beginAddress + nextDecoded.offset;
        throw new PeStackDecodeError(
          "UNSUPPORTED_X64_PROLOG_OPCODE",
          `Unsupported or truncated x64 opcode 0x${(nextDecoded.byte ?? 0).toString(16)} at RVA 0x${badRva.toString(16)} inside prolog of ${symbolName}`,
          { symbolName, rva: badRva },
        );
      }
      const hasSubRspRax = nextDecoded?.ok === true && nextDecoded.kind === "sub-rsp-rax";
      if (isKnownChkstk && !hasSubRspRax) {
        throw new PeStackDecodeError(
          "INVALID_CHKSTK_PROLOGUE",
          `x64 call __chkstk at RVA 0x${callRva.toString(16)} in ${symbolName} is not followed by sub rsp, rax within SizeOfProlog`,
          { symbolName, rva: callRva },
        );
      }
      if (!isKnownChkstk) {
        if (!hasSubRspRax) {
          prevNonNop = decoded;
          pos = decoded.nextPos;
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
      if (prevNonNop?.kind === "mov-rax-imm") {
        if (prevNonNop.immediateError) {
          throw new PeStackDecodeError(
            "UNSUPPORTED_CHKSTK_PROBE",
            `${prevNonNop.immediateError} in ${symbolName}`,
            { symbolName, rva: callRva },
          );
        }
        if (prevNonNop.immediate !== undefined) {
          probedBytes = (probedBytes ?? 0) + prevNonNop.immediate;
          prevNonNop = nextDecoded;
          pos = nextDecoded!.nextPos;
          continue;
        }
      }
      throw new PeStackDecodeError(
        "UNRESOLVED_CHKSTK_PROBE",
        `Cannot statically resolve RAX probe size before call __chkstk at RVA 0x${callRva.toString(16)} in ${symbolName}`,
        { symbolName, rva: callRva },
      );
    }

    if (decoded.kind === "sub-rsp-rax") {
      const subRva = beginAddress + pos;
      throw new PeStackDecodeError(
        "UNRESOLVED_CHKSTK_PROBE",
        `x64 sub rsp, rax at RVA 0x${subRva.toString(16)} in ${symbolName} is not preceded by a direct call __chkstk`,
        { symbolName, rva: subRva },
      );
    }

    if (decoded.kind !== "nop") {
      prevNonNop = decoded;
    }
    pos = decoded.nextPos;
  }
  return probedBytes;
}

interface Arm64EpilogSummary {
  readonly preIndexedSaveBytes: number;
  readonly fixedAllocBytes: number;
  readonly hasFpRestore: boolean;
}

interface Arm64UnwindResult {
  readonly endAddress: number;
  readonly preIndexedSaveBytes: number;
  readonly fixedAllocBytes: number;
  readonly prologByteLength: number | undefined;
  readonly isPacked: boolean;
  readonly hasFpSetup: boolean;
  readonly fpOffsetBytes: number;
  readonly epilogs: readonly Arm64EpilogSummary[];
}

function decodeArm64OpcodeStream(
  codes: Buffer,
  startIndex: number,
  symbolName: string,
  rva: number,
): {
  readonly preIndexedSaveBytes: number;
  readonly fixedAllocBytes: number;
  readonly prologInsns: number;
  readonly hasFpSetup: boolean;
  readonly fpOffsetBytes: number;
} {
  let preIndexedSaveBytes = 0;
  let fixedAllocBytes = 0;
  let prologInsns = 0;
  let hasFpSetup = false;
  let fpOffsetBytes = 0;
  let cursor = startIndex;

  while (cursor < codes.length) {
    const b0 = codes[cursor]!;
    if (b0 <= 0x1f) {
      fixedAllocBytes += (b0 & 0x1f) * 16;
      prologInsns += 1;
      cursor += 1;
      continue;
    }
    if (b0 <= 0x3f) {
      preIndexedSaveBytes += (b0 & 0x1f) * 8;
      prologInsns += 1;
      cursor += 1;
      continue;
    }
    if (b0 <= 0x7f) {
      prologInsns += 1;
      cursor += 1;
      continue;
    }
    if (b0 <= 0xbf) {
      preIndexedSaveBytes += ((b0 & 0x3f) + 1) * 8;
      prologInsns += 1;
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
        fixedAllocBytes +=
          ((codes[cursor + 1]! << 16) | (codes[cursor + 2]! << 8) | codes[cursor + 3]!) * 16;
        prologInsns += 1;
        cursor += 4;
        break;
      case 0xe1: // set_fp
        if (!hasFpSetup) {
          hasFpSetup = true;
          fpOffsetBytes = 0;
        }
        prologInsns += 1;
        cursor += 1;
        break;
      case 0xe3: // nop
      case 0xe6: // save_next
      case 0xfc: // pac_sign_lr
        prologInsns += 1;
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
        if (!hasFpSetup) {
          hasFpSetup = true;
          fpOffsetBytes = codes[cursor + 1]! * 8;
        }
        prologInsns += 1;
        cursor += 2;
        break;
      case 0xe4: // end
        return { preIndexedSaveBytes, fixedAllocBytes, prologInsns, hasFpSetup, fpOffsetBytes };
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
        if ((b1 & 0x20) !== 0) {
          preIndexedSaveBytes += ((b2 & 0x3f) + 1) * 16;
        }
        prologInsns += 1;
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

function computePackedArm64PrologBytes(unwindInfo: number): number {
  const regF = (unwindInfo >>> 13) & 0x7;
  const regI = (unwindInfo >>> 16) & 0xf;
  const h = (unwindInfo >>> 20) & 0x1;
  const cr = (unwindInfo >>> 21) & 0x3;
  const frameSizeBytes = ((unwindInfo >>> 23) & 0x1ff) * 16;

  // CR=2/3 saves (fp, lr) in Step 6, NOT in #savsz; CR=1 saves lr in #savsz.
  // When RegI=0, RegF=0, and CR>=2, no non-volatile save performs a predecrement so H=1 homing stores live in the body.
  const hasPrologHomeArea = h === 1 && !(regI === 0 && regF === 0 && cr >= 2);
  const intSaveCount = regI + (cr === 1 ? 1 : 0);
  const fpSaveCount = regF > 0 ? regF + 1 : 0;
  const intSz = intSaveCount * 8;
  const fpSz = fpSaveCount * 8;
  const hSavSz = hasPrologHomeArea ? 64 : 0;
  const savSz = (intSz + fpSz + hSavSz + 15) & ~15;
  const locSz = Math.max(0, frameSizeBytes - savSz);

  const pacInsns = cr === 2 ? 1 : 0;
  // CoreCLR unwinder.cpp:821-830: RegI === 1 && CR === 1 emits `sub sp, sp, #savSz` + `stp x19, lr, [sp]` (2 insns).
  const intInsns = regI === 1 && cr === 1 ? 2 : Math.ceil(intSaveCount / 2);
  const fpInsns = Math.ceil(fpSaveCount / 2);
  const hInsns = hasPrologHomeArea ? 4 : 0;

  let step6Insns = 0;
  if (cr === 2 || cr === 3) {
    if (locSz <= 512) {
      step6Insns = 2;
    } else if (locSz <= 4080 || (locSz & 0xfff) === 0) {
      step6Insns = 3;
    } else {
      step6Insns = 4;
    }
  } else if (locSz > 0) {
    step6Insns = locSz <= 4080 || (locSz & 0xfff) === 0 ? 1 : 2;
  }

  return (pacInsns + intInsns + fpInsns + hInsns + step6Insns) * 4;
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
    if (flag === 2) {
      return {
        endAddress: entry.beginAddress + funcLenBytes,
        preIndexedSaveBytes: 0,
        fixedAllocBytes: frameSizeBytes,
        prologByteLength: 0,
        isPacked: true,
        hasFpSetup: false,
        fpOffsetBytes: 0,
        epilogs: [],
      };
    }
    const canonicalPrologBytes = computePackedArm64PrologBytes(entry.unwindInfo);
    return {
      endAddress: entry.beginAddress + funcLenBytes,
      preIndexedSaveBytes: 0,
      fixedAllocBytes: frameSizeBytes,
      prologByteLength: canonicalPrologBytes <= funcLenBytes ? canonicalPrologBytes : undefined,
      isPacked: true,
      hasFpSetup: false,
      fpOffsetBytes: 0,
      epilogs: [],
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
      isPacked: false,
      hasFpSetup: false,
      fpOffsetBytes: 0,
      epilogs: [],
    };
  }

  const prolog = decodeArm64OpcodeStream(codes, 0, symbolName, entry.beginAddress);
  const epilogs: Arm64EpilogSummary[] = [];
  if (eBit) {
    if (epilogCount === 0) {
      epilogs.push({
        preIndexedSaveBytes: prolog.preIndexedSaveBytes,
        fixedAllocBytes: prolog.fixedAllocBytes,
        hasFpRestore: prolog.hasFpSetup,
      });
    } else {
      if (epilogCount >= codeByteLen) {
        throw new PeStackDecodeError(
          "TRUNCATED_ARM64_XDATA",
          `ARM64 packed epilog index ${epilogCount} exceeds unwind bytecode length ${codeByteLen} in ${symbolName}`,
          { symbolName, rva: entry.beginAddress },
        );
      }
      const ep = decodeArm64OpcodeStream(codes, epilogCount, symbolName, entry.beginAddress);
      epilogs.push({
        preIndexedSaveBytes: ep.preIndexedSaveBytes,
        fixedAllocBytes: ep.fixedAllocBytes,
        hasFpRestore: ep.hasFpSetup,
      });
    }
  } else {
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
      const ep = decodeArm64OpcodeStream(codes, startIndex, symbolName, entry.beginAddress);
      epilogs.push({
        preIndexedSaveBytes: ep.preIndexedSaveBytes,
        fixedAllocBytes: ep.fixedAllocBytes,
        hasFpRestore: ep.hasFpSetup,
      });
    }
  }

  return {
    endAddress: entry.beginAddress + funcLenBytes,
    preIndexedSaveBytes: prolog.preIndexedSaveBytes,
    fixedAllocBytes: prolog.fixedAllocBytes,
    prologByteLength: Math.min(funcLenBytes, prolog.prologInsns * 4),
    isPacked: false,
    hasFpSetup: prolog.hasFpSetup,
    fpOffsetBytes: prolog.fpOffsetBytes,
    epilogs,
  };
}

function arm64InsnCanSkipForX15BackwardWalk(insn: number): boolean {
  if (insn === 0xd503201f) {
    return true;
  }
  // Unconditional / conditional direct branches without link (b, b.cond, cbz/cbnz, tbz/tbnz)
  if (
    (insn & 0xfc000000) >>> 0 === 0x14000000 ||
    (insn & 0xff000010) >>> 0 === 0x54000000 ||
    (insn & 0x7e000000) >>> 0 === 0x34000000 ||
    (insn & 0x7e000000) >>> 0 === 0x36000000
  ) {
    return true;
  }
  // Data-processing (immediate) writing Rd != x15
  if ((insn & 0x1c000000) >>> 0 === 0x10000000 && (insn & 0x1f) !== 15) {
    return true;
  }
  // Data-processing (register) writing Rd != x15
  if ((insn & 0x0e000000) >>> 0 === 0x0a000000 && (insn & 0x1f) !== 15) {
    return true;
  }
  // GPR store pair (stp/stnp) with L=0, V=0, opc!=3 and writeback base Rn != 15 (Rt/Rt2 are read-only sources)
  if (
    (insn & 0x3e400000) >>> 0 === 0x28000000 &&
    (insn & 0x40000000) === 0 &&
    ((insn & 0x00800000) === 0 || ((insn >>> 5) & 0x1f) !== 15)
  ) {
    return true;
  }
  // GPR store single (str/stur) with opc=00, V=0 and writeback base Rn != 15 (Rt is a read-only source)
  if (
    (insn & 0x3fc00000) >>> 0 === 0x39000000 ||
    (insn & 0x3fe00c00) >>> 0 === 0x38000000 ||
    ((insn & 0x3fe00400) >>> 0 === 0x38000400 && ((insn >>> 5) & 0x1f) !== 15)
  ) {
    return true;
  }
  // Non-writeback unsigned-offset ldr/ldrb/ldrh writing Rt != 15
  if ((insn & 0x3fc00000) >>> 0 === 0x39400000 && (insn & 0x1f) !== 15) {
    return true;
  }
  // Non-writeback GPR load pair (ldp/ldnp) writing Rt != 15 && Rt2 != 15
  if (
    (insn & 0x3ec00000) >>> 0 === 0x28400000 &&
    (insn & 0x1f) !== 15 &&
    ((insn >>> 10) & 0x1f) !== 15
  ) {
    return true;
  }
  // SIMD/FP load/store pair (V=1) without writeback onto Rn=15
  if (
    (insn & 0x3e000000) >>> 0 === 0x2c000000 &&
    (insn & 0xc0000000) >>> 0 !== 0xc0000000 &&
    ((insn & 0x00800000) === 0 || ((insn >>> 5) & 0x1f) !== 15)
  ) {
    return true;
  }
  // SIMD/FP load/store single (V=1) without writeback onto Rn=15
  if (
    (insn & 0x3f000000) >>> 0 === 0x3d000000 ||
    (insn & 0x3f200c00) >>> 0 === 0x3c000000 ||
    ((insn & 0x3f200400) >>> 0 === 0x3c000400 && ((insn >>> 5) & 0x1f) !== 15)
  ) {
    return true;
  }
  return false;
}

function decodeArm64LogicalImmediate(
  sf: 0 | 1,
  n: number,
  immr: number,
  imms: number,
): bigint | undefined {
  if (sf === 0 && n !== 0) {
    return undefined;
  }
  const combined = ((n & 1) << 6) | (~imms & 0x3f);
  let len = -1;
  for (let bit = 6; bit >= 1; bit -= 1) {
    if ((combined & (1 << bit)) !== 0) {
      len = bit;
      break;
    }
  }
  if (len < 1) {
    return undefined;
  }
  const levels = (1 << len) - 1;
  const s = imms & levels;
  if (s === levels) {
    return undefined;
  }
  const r = immr & levels;
  const esize = 1 << len;
  const esizeBig = BigInt(esize);
  const elemMask = (1n << esizeBig) - 1n;
  const welem = (1n << BigInt(s + 1)) - 1n;
  const rBig = BigInt(r);
  const rotated =
    r === 0 ? welem : ((welem >> rBig) | ((welem << (esizeBig - rBig)) & elemMask)) & elemMask;
  const regSize = sf === 1 ? 64 : 32;
  let result = 0n;
  for (let shift = 0; shift < regSize; shift += esize) {
    result |= rotated << BigInt(shift);
  }
  return result;
}

function decodeArm64AndSpAlignBytes(
  insn: number,
): { readonly rn: number; readonly alignBytes: number } | undefined {
  const u = insn >>> 0;
  // AND SP, Xn, #AndMask (64-bit logical immediate, opc=00, Rd=31=SP)
  if ((u & 0xff80001f) >>> 0 !== 0x9200001f) {
    return undefined;
  }
  const rn = (u >>> 5) & 0x1f;
  if (rn === 31) {
    return undefined;
  }
  const n = (u >>> 22) & 1;
  const immr = (u >>> 16) & 0x3f;
  const imms = (u >>> 10) & 0x3f;
  const mask = decodeArm64LogicalImmediate(1, n, immr, imms);
  if (mask === undefined) {
    return undefined;
  }
  const lowMask = ~mask & 0xffffffffffffffffn;
  if (lowMask < 15n || lowMask > 65535n || ((lowMask + 1n) & lowMask) !== 0n) {
    return undefined;
  }
  return { rn, alignBytes: Number(lowMask + 1n) };
}

function tryApplyArm64GprConstInsn(u: number, regConst: Map<number, bigint>): number | undefined {
  const rd = u & 0x1f;
  if (rd === 31) {
    return undefined;
  }
  const is32Bit = (u & 0x80000000) === 0;
  const hw = (u >>> 21) & 0x3;
  const imm16 = (u >>> 5) & 0xffff;
  if ((u & 0x7f800000) >>> 0 === 0x52800000) {
    // MOVZ wD/xD, #imm16{, lsl #shift}
    if (is32Bit && hw >= 2) {
      regConst.delete(rd);
      return rd;
    }
    regConst.set(rd, BigInt(imm16) << BigInt(hw * 16));
    return rd;
  }
  if ((u & 0x7f800000) >>> 0 === 0x72800000) {
    // MOVK wD/xD, #imm16{, lsl #shift}
    if (is32Bit && hw >= 2) {
      regConst.delete(rd);
      return rd;
    }
    const prev = regConst.get(rd);
    if (prev !== undefined) {
      const shift = BigInt(hw * 16);
      const cleared = prev & ~(0xffffn << shift);
      const updated = cleared | (BigInt(imm16) << shift);
      regConst.set(rd, is32Bit ? updated & 0xffffffffn : updated);
    }
    return rd;
  }
  if ((u & 0x7f8003e0) >>> 0 === 0x320003e0) {
    // ORR wD/xD, wzr/xzr, #logical_imm
    const sf = ((u >>> 31) & 1) as 0 | 1;
    const n = (u >>> 22) & 1;
    const immr = (u >>> 16) & 0x3f;
    const imms = (u >>> 10) & 0x3f;
    const val = decodeArm64LogicalImmediate(sf, n, immr, imms);
    if (val !== undefined) {
      regConst.set(rd, val);
    } else {
      regConst.delete(rd);
    }
    return rd;
  }
  return undefined;
}

function arm64InsnCannotWriteGpr(u: number, reg: number): boolean {
  if (u === 0xd503201f) {
    return true;
  }
  if ((u & 0x1c000000) >>> 0 === 0x10000000 && (u & 0x1f) !== reg) {
    return true;
  }
  if ((u & 0x0e000000) >>> 0 === 0x0a000000 && (u & 0x1f) !== reg) {
    return true;
  }
  if (
    (u & 0x3e400000) >>> 0 === 0x28000000 &&
    (u & 0x40000000) === 0 &&
    ((u & 0x00800000) === 0 || ((u >>> 5) & 0x1f) !== reg)
  ) {
    return true;
  }
  if (
    (u & 0x3fc00000) >>> 0 === 0x39000000 ||
    (u & 0x3fe00c00) >>> 0 === 0x38000000 ||
    ((u & 0x3fe00400) >>> 0 === 0x38000400 && ((u >>> 5) & 0x1f) !== reg)
  ) {
    return true;
  }
  if ((u & 0x3fc00000) >>> 0 === 0x39400000 && (u & 0x1f) !== reg) {
    return true;
  }
  if ((u & 0x3ec00000) >>> 0 === 0x28400000 && (u & 0x1f) !== reg && ((u >>> 10) & 0x1f) !== reg) {
    return true;
  }
  if (
    (u & 0x3e000000) >>> 0 === 0x2c000000 &&
    (u & 0xc0000000) >>> 0 !== 0xc0000000 &&
    ((u & 0x00800000) === 0 || ((u >>> 5) & 0x1f) !== reg)
  ) {
    return true;
  }
  if (
    (u & 0x3f000000) >>> 0 === 0x3d000000 ||
    (u & 0x3f200c00) >>> 0 === 0x3c000000 ||
    ((u & 0x3f200400) >>> 0 === 0x3c000400 && ((u >>> 5) & 0x1f) !== reg)
  ) {
    return true;
  }
  return false;
}

function arm64HasPcRelAddressIntoRange(
  funcBytes: Buffer,
  beginAddress: number,
  rangeStartOff: number,
  rangeEndOff: number,
): boolean {
  const rangeStartRva = (beginAddress + rangeStartOff) >>> 0;
  const rangeEndRva = (beginAddress + rangeEndOff) >>> 0;
  const adrpPageByReg = new Map<number, number>();
  for (let off = 0; off + 4 <= funcBytes.length; off += 4) {
    const u = funcBytes.readUInt32LE(off);
    // ADR Xd, label
    if ((u & 0x9f000000) >>> 0 === 0x10000000) {
      const immhi = (u >>> 5) & 0x7ffff;
      const immlo = (u >>> 29) & 0x3;
      const imm21 = (immhi << 2) | immlo;
      const deltaBytes = (imm21 << 11) >> 11;
      const targetOff = off + deltaBytes;
      if (targetOff >= rangeStartOff && targetOff < rangeEndOff) {
        return true;
      }
      adrpPageByReg.delete(u & 0x1f);
      continue;
    }
    // ADRP Xd, page
    if ((u & 0x9f000000) >>> 0 === 0x90000000) {
      const rd = u & 0x1f;
      if (rd !== 31) {
        const immhi = (u >>> 5) & 0x7ffff;
        const immlo = (u >>> 29) & 0x3;
        const imm21 = (immhi << 2) | immlo;
        const pageDelta = ((imm21 << 11) >> 11) * 4096;
        const pcPage = ((beginAddress + off) >>> 0) & ~0xfff;
        adrpPageByReg.set(rd, (pcPage + pageDelta) >>> 0);
      }
      continue;
    }
    // ADD Xd, Xn, #imm12{, lsl #12} completing an earlier ADRP in the same straight-line block
    if ((u & 0xff800000) >>> 0 === 0x91000000) {
      const rd = u & 0x1f;
      const rn = (u >>> 5) & 0x1f;
      const page = adrpPageByReg.get(rn);
      if (page !== undefined) {
        const imm = ((u >>> 10) & 0xfff) << ((u >>> 22) & 1 ? 12 : 0);
        const targetRva = (page + imm) >>> 0;
        if (targetRva >= rangeStartRva && targetRva < rangeEndRva) {
          return true;
        }
      }
      adrpPageByReg.delete(rd);
      continue;
    }
    const cf = decodeArm64ControlFlow(u, off);
    if (!cf.fallsThrough || cf.targetOffset !== undefined || cf.isIndirectBranch) {
      adrpPageByReg.clear();
      continue;
    }
    if ((u & 0xfc000000) >>> 0 === 0x94000000) {
      adrpPageByReg.clear();
      continue;
    }
    for (const reg of adrpPageByReg.keys()) {
      if (!arm64InsnCannotWriteGpr(u, reg)) {
        adrpPageByReg.delete(reg);
      }
    }
  }
  return false;
}

function isArm64StackX29Restore(insn: number): boolean {
  const u = insn >>> 0;
  // 64-bit LDP (post-index, pre-index, signed-offset, or LDNP) from [sp, ...] loading x29
  if (
    (u & 0xfe400000) >>> 0 === 0xa8400000 &&
    ((u >>> 5) & 0x1f) === 31 &&
    ((u & 0x1f) === 29 || ((u >>> 10) & 0x1f) === 29)
  ) {
    return true;
  }
  // 64-bit LDR (unsigned offset, unscaled, post-index, or pre-index) from [sp, ...] loading x29
  if ((u & 0xffc003ff) >>> 0 === 0xf94003fd) {
    return true;
  }
  if ((u & 0xffe003ff) >>> 0 === 0xf84003fd && (u & 0x00000c00) !== 0x00000800) {
    return true;
  }
  return false;
}

function arm64InsnWritesX29(insn: number): boolean {
  const u = insn >>> 0;
  // Pure mov sp, x29 reads x29 and writes sp (Rd=31).
  if (u === 0x910003bf) {
    return false;
  }
  // Data-processing (immediate) writing Rd === 29
  if ((u & 0x1c000000) >>> 0 === 0x10000000 && (u & 0x1f) === 29) {
    return true;
  }
  // Data-processing (register) writing Rd === 29
  if ((u & 0x0e000000) >>> 0 === 0x0a000000 && (u & 0x1f) === 29) {
    return true;
  }
  // Load/store pair: GPR loads write Rt/Rt2; pre/post-index writeback writes Rn.
  if ((u & 0x3a000000) >>> 0 === 0x28000000) {
    if ((u & 0x00800000) !== 0 && ((u >>> 5) & 0x1f) === 29) {
      return true;
    }
    if ((u & 0x04400000) === 0x00400000 && ((u & 0x1f) === 29 || ((u >>> 10) & 0x1f) === 29)) {
      return true;
    }
  }
  // Single-register load/store, atomics, PAC load: writeback writes Rn; GPR loads/atomics write Rt.
  if ((u & 0x3a000000) >>> 0 === 0x38000000) {
    const isUnsignedOffset = (u & 0x01000000) !== 0;
    const isBit21 = (u & 0x00200000) !== 0;
    const isPreOrPostWriteback = !isUnsignedOffset && !isBit21 && (u & 0x00000400) !== 0;
    const isPacWriteback =
      !isUnsignedOffset && isBit21 && (u & 0x00000400) !== 0 && (u & 0x00c00000) === 0;
    if ((isPreOrPostWriteback || isPacWriteback) && ((u >>> 5) & 0x1f) === 29) {
      return true;
    }
    const isGpr = (u & 0x04000000) === 0;
    const isPrfm = (u & 0xffc00000) >>> 0 === 0xf9800000;
    const isLoadOrAtomic =
      (u & 0x00c00000) !== 0 || (!isUnsignedOffset && isBit21 && (u & 0x00000c00) !== 0x00000800);
    if (isGpr && !isPrfm && isLoadOrAtomic && (u & 0x1f) === 29) {
      return true;
    }
  }
  // Literal load (LDR/LDRSW Rt, label)
  if (
    (u & 0x3f000000) >>> 0 === 0x18000000 &&
    (u & 0xc0000000) >>> 0 !== 0xc0000000 &&
    (u & 0x1f) === 29
  ) {
    return true;
  }
  // Load/store exclusive / ordered
  if ((u & 0x3f000000) >>> 0 === 0x08000000) {
    const isLoad = (u & 0x00400000) !== 0;
    const isPair = (u & 0x00200000) !== 0;
    if (isLoad && ((u & 0x1f) === 29 || (isPair && ((u >>> 10) & 0x1f) === 29))) {
      return true;
    }
    if (!isLoad && ((u >>> 16) & 0x1f) === 29) {
      return true;
    }
  }
  // MRS Xt, sysreg
  if ((u & 0xfff00000) >>> 0 === 0xd5300000 && (u & 0x1f) === 29) {
    return true;
  }
  // FP/SIMD-to-GPR moves and conversions
  if ((u & 0x5f200000) >>> 0 === 0x1e200000 && (u & 0x1f) === 29) {
    const rmode = (u >>> 19) & 0x3;
    const opcode = (u >>> 16) & 0x7;
    if (opcode <= 5 || (opcode === 6 && rmode === 0) || (opcode === 7 && rmode === 1)) {
      return true;
    }
  }
  if ((u & 0xbf80fc00) >>> 0 === 0x0e003c00 && (u & 0x1f) === 29) {
    return true;
  }
  // Advanced SIMD load/store multiple structures (post-indexed) with Rn=29 (x29)
  if ((u & 0xbf800000) >>> 0 === 0x0c800000 && ((u >>> 5) & 0x1f) === 29) {
    return true;
  }
  // Advanced SIMD load/store single structure (post-indexed) with Rn=29 (x29)
  if ((u & 0xbf800000) >>> 0 === 0x0d800000 && ((u >>> 5) & 0x1f) === 29) {
    return true;
  }
  return false;
}

type X15Lanes = readonly [
  number | undefined,
  number | undefined,
  number | undefined,
  number | undefined,
];

function resolveArm64X15MaxProbeAtBl(
  funcBytes: Buffer,
  blOffset: number,
  predsByOffset: ReadonlyMap<number, readonly number[]>,
  symbolName: string,
  blRva: number,
): number {
  const initialPreds = predsByOffset.get(blOffset) ?? [];
  if (blOffset === 0 || initialPreds.length === 0) {
    throw new PeStackDecodeError(
      "UNRESOLVED_CHKSTK_PROBE",
      `Cannot resolve x15 immediate via MOVZ/MOVK before bl __chkstk at RVA 0x${blRva.toString(16)} in ${symbolName}`,
      { symbolName, rva: blRva },
    );
  }

  const stack: { readonly off: number; readonly lanes: X15Lanes }[] = initialPreds.map((off) => ({
    off,
    lanes: [undefined, undefined, undefined, undefined],
  }));
  const visited = new Set<string>();
  const maxStates = Math.max(256, Math.floor(funcBytes.length / 4) * 16);
  let maxBytes: number | undefined;

  while (stack.length > 0) {
    const state = stack.pop()!;
    const key = `${state.off}:${state.lanes[0] ?? "_"},${state.lanes[1] ?? "_"},${state.lanes[2] ?? "_"},${state.lanes[3] ?? "_"}`;
    if (visited.has(key)) {
      continue;
    }
    visited.add(key);
    if (visited.size > maxStates) {
      throw new PeStackDecodeError(
        "UNRESOLVED_CHKSTK_PROBE",
        `Exceeded ARM64 CFG search budget resolving x15 before bl __chkstk at RVA 0x${blRva.toString(16)} in ${symbolName}`,
        { symbolName, rva: blRva },
      );
    }

    const insn = funcBytes.readUInt32LE(state.off);
    const hw = (insn >>> 21) & 0x3;
    const is32Bit = (insn & 0x80000000) === 0;
    const imm16 = (insn >>> 5) & 0xffff;

    if ((insn & 0x7f80001f) === 0x5280000f) {
      if (is32Bit && hw >= 2) {
        throw new PeStackDecodeError(
          "UNSUPPORTED_CHKSTK_PROBE",
          `Invalid 32-bit MOVZ w15 shift in ${symbolName}`,
          { symbolName, rva: blRva },
        );
      }
      let units = 0n;
      for (let lane = 0; lane < 4; lane += 1) {
        const laneVal =
          state.lanes[lane] !== undefined ? state.lanes[lane]! : lane === hw ? imm16 : 0;
        units |= BigInt(laneVal) << BigInt(lane * 16);
      }
      const bytes = units * 16n;
      if (bytes > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new PeStackDecodeError(
          "UNSUPPORTED_CHKSTK_PROBE",
          `ARM64 __chkstk probe exceeds safe integer in ${symbolName}`,
          { symbolName, rva: blRva },
        );
      }
      const bytesNum = Number(bytes);
      maxBytes = maxBytes === undefined ? bytesNum : Math.max(maxBytes, bytesNum);
      continue;
    }

    if ((insn & 0x7f8003ff) >>> 0 === 0x320003ef) {
      // ORR w15/x15, wzr/xzr, #logical_imm (emitted by LLVM MOVi64imm when NeedsWinCFI=false)
      const sf = ((insn >>> 31) & 1) as 0 | 1;
      const n = (insn >>> 22) & 1;
      const immr = (insn >>> 16) & 0x3f;
      const imms = (insn >>> 10) & 0x3f;
      const baseUnits = decodeArm64LogicalImmediate(sf, n, immr, imms);
      if (baseUnits === undefined) {
        throw new PeStackDecodeError(
          "UNSUPPORTED_CHKSTK_PROBE",
          `Invalid ARM64 logical immediate ORR x15 in ${symbolName}`,
          { symbolName, rva: blRva },
        );
      }
      let units = 0n;
      for (let lane = 0; lane < 4; lane += 1) {
        const baseLane = Number((baseUnits >> BigInt(lane * 16)) & 0xffffn);
        const laneVal = state.lanes[lane] !== undefined ? state.lanes[lane]! : baseLane;
        units |= BigInt(laneVal) << BigInt(lane * 16);
      }
      const bytes = units * 16n;
      if (bytes > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new PeStackDecodeError(
          "UNSUPPORTED_CHKSTK_PROBE",
          `ARM64 __chkstk probe exceeds safe integer in ${symbolName}`,
          { symbolName, rva: blRva },
        );
      }
      const bytesNum = Number(bytes);
      maxBytes = maxBytes === undefined ? bytesNum : Math.max(maxBytes, bytesNum);
      continue;
    }

    if ((insn & 0x7f80001f) === 0x7280000f) {
      if (is32Bit && hw >= 2) {
        throw new PeStackDecodeError(
          "UNSUPPORTED_CHKSTK_PROBE",
          `Invalid 32-bit MOVK w15 shift in ${symbolName}`,
          { symbolName, rva: blRva },
        );
      }
      const nextLanes: [
        number | undefined,
        number | undefined,
        number | undefined,
        number | undefined,
      ] = [state.lanes[0], state.lanes[1], state.lanes[2], state.lanes[3]];
      if (nextLanes[hw] === undefined) {
        nextLanes[hw] = imm16;
      }
      if (is32Bit) {
        nextLanes[2] ??= 0;
        nextLanes[3] ??= 0;
      }
      const prevs = predsByOffset.get(state.off) ?? [];
      if (state.off === 0 || prevs.length === 0) {
        throw new PeStackDecodeError(
          "UNRESOLVED_CHKSTK_PROBE",
          `Cannot resolve x15 immediate via MOVZ/MOVK before bl __chkstk at RVA 0x${blRva.toString(16)} in ${symbolName}`,
          { symbolName, rva: blRva },
        );
      }
      for (const prev of prevs) {
        stack.push({ off: prev, lanes: nextLanes });
      }
      continue;
    }

    if (arm64InsnCanSkipForX15BackwardWalk(insn)) {
      const prevs = predsByOffset.get(state.off) ?? [];
      if (state.off === 0 || prevs.length === 0) {
        throw new PeStackDecodeError(
          "UNRESOLVED_CHKSTK_PROBE",
          `Cannot resolve x15 immediate via MOVZ/MOVK before bl __chkstk at RVA 0x${blRva.toString(16)} in ${symbolName}`,
          { symbolName, rva: blRva },
        );
      }
      for (const prev of prevs) {
        stack.push({ off: prev, lanes: state.lanes });
      }
      continue;
    }

    throw new PeStackDecodeError(
      "UNRESOLVED_CHKSTK_PROBE",
      `Cannot resolve x15 immediate via MOVZ/MOVK before bl __chkstk at RVA 0x${blRva.toString(16)} in ${symbolName}`,
      { symbolName, rva: blRva },
    );
  }

  if (maxBytes === undefined) {
    throw new PeStackDecodeError(
      "UNRESOLVED_CHKSTK_PROBE",
      `Cannot resolve x15 immediate via MOVZ/MOVK before bl __chkstk at RVA 0x${blRva.toString(16)} in ${symbolName}`,
      { symbolName, rva: blRva },
    );
  }
  return maxBytes;
}

interface Arm64ControlFlowEdgeInfo {
  readonly targetOffset: number | undefined;
  readonly fallsThrough: boolean;
  readonly isIndirectBranch: boolean;
}

function decodeArm64ControlFlow(insn: number, off: number): Arm64ControlFlowEdgeInfo {
  if ((insn & 0xfc000000) >>> 0 === 0x14000000) {
    // b imm26
    const deltaInsns = (insn << 6) >> 6;
    return { targetOffset: off + deltaInsns * 4, fallsThrough: false, isIndirectBranch: false };
  }
  if ((insn & 0xff000010) >>> 0 === 0x54000000) {
    // b.cond imm19
    const deltaInsns = (insn << 8) >> 13;
    return { targetOffset: off + deltaInsns * 4, fallsThrough: true, isIndirectBranch: false };
  }
  if ((insn & 0x7e000000) >>> 0 === 0x34000000) {
    // cbz / cbnz imm19
    const deltaInsns = (insn << 8) >> 13;
    return { targetOffset: off + deltaInsns * 4, fallsThrough: true, isIndirectBranch: false };
  }
  if ((insn & 0x7e000000) >>> 0 === 0x36000000) {
    // tbz / tbnz imm14
    const deltaInsns = (insn << 13) >> 18;
    return { targetOffset: off + deltaInsns * 4, fallsThrough: true, isIndirectBranch: false };
  }
  if ((insn & 0xfffffc1f) >>> 0 === 0xd65f0000 || insn === 0xd65f0bff || insn === 0xd65f0fff) {
    // ret / retaa / retab
    return { targetOffset: undefined, fallsThrough: false, isIndirectBranch: false };
  }
  if ((insn & 0xfffffc1f) >>> 0 === 0xd61f0000 || (insn & 0xfefff800) >>> 0 === 0xd61f0800) {
    // br / braa / brab / braaz / brabz
    return { targetOffset: undefined, fallsThrough: false, isIndirectBranch: true };
  }
  return { targetOffset: undefined, fallsThrough: true, isIndirectBranch: false };
}

function scanArm64ChkstkProbe(
  image: ParsedPeImage,
  beginAddress: number,
  decoded: Arm64UnwindResult,
  chkstkRvas: ReadonlySet<number>,
  symbolName: string,
): {
  readonly inPrologProbedBytes: number | undefined;
  readonly fpPrologFixedAllocBytes: number | undefined;
  readonly fpPrologProbedBytes: number | undefined;
  readonly postPrologProbedBytes: number | undefined;
  readonly postPrologBodyAllocBytes: number | undefined;
} {
  const { endAddress, prologByteLength, isPacked, fpOffsetBytes } = decoded;
  const funcLenBytes = Math.max(0, endAddress - beginAddress);
  if (funcLenBytes < 4) {
    return {
      inPrologProbedBytes: undefined,
      fpPrologFixedAllocBytes: undefined,
      fpPrologProbedBytes: undefined,
      postPrologProbedBytes: undefined,
      postPrologBodyAllocBytes: undefined,
    };
  }
  const funcBytes = image.sliceRva(beginAddress, funcLenBytes);
  if (!funcBytes) {
    throw new PeStackDecodeError(
      "TRUNCATED_CODE_SECTION",
      `ARM64 function body [0x${beginAddress.toString(16)}, +${funcLenBytes}) is unreadable in ${symbolName}`,
      { symbolName, rva: beginAddress },
    );
  }

  let effectivePrologLen = prologByteLength ?? 0;

  // Build ARM64 direct CFG and predecessor graphs BEFORE resolving probes so x15 can trace across branches.
  const succsByOffset = new Map<number, number[]>();
  const predsByOffsetAll = new Map<number, number[]>();
  const allIndirectBranchOffsets: number[] = [];
  for (let off = 0; off <= funcBytes.length - 4; off += 4) {
    const insn = funcBytes.readUInt32LE(off);
    const cf = decodeArm64ControlFlow(insn, off);
    if (cf.isIndirectBranch) {
      allIndirectBranchOffsets.push(off);
    }
    const succs: number[] = [];
    if (cf.fallsThrough && off + 4 < funcBytes.length) {
      succs.push(off + 4);
    }
    if (
      cf.targetOffset !== undefined &&
      cf.targetOffset >= 0 &&
      cf.targetOffset < funcBytes.length
    ) {
      succs.push(cf.targetOffset);
    }
    succsByOffset.set(off, succs);
    for (const succ of succs) {
      let preds = predsByOffsetAll.get(succ);
      if (!preds) {
        preds = [];
        predsByOffsetAll.set(succ, preds);
      }
      preds.push(off);
    }
  }

  const reachableFromEntry = new Set<number>([0]);
  const reachQueue = [0];
  let reachHead = 0;
  while (reachHead < reachQueue.length) {
    const curr = reachQueue[reachHead++]!;
    for (const succ of succsByOffset.get(curr) ?? []) {
      if (!reachableFromEntry.has(succ)) {
        reachableFromEntry.add(succ);
        reachQueue.push(succ);
      }
    }
  }
  const predsByOffsetReachable = new Map<number, number[]>();
  for (const off of reachableFromEntry) {
    for (const succ of succsByOffset.get(off) ?? []) {
      let preds = predsByOffsetReachable.get(succ);
      if (!preds) {
        preds = [];
        predsByOffsetReachable.set(succ, preds);
      }
      preds.push(off);
    }
  }

  let inPrologProbedBytes: number | undefined;
  const postPrologProbes = new Map<number, number>();

  for (let off = 0; off <= funcBytes.length - 4; off += 4) {
    const insn = funcBytes.readUInt32LE(off);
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
    const subPreds =
      (reachableFromEntry.has(off) ? predsByOffsetReachable : predsByOffsetAll).get(off) ?? [];
    if (subPreds.length === 0 || subPreds.some((p) => p !== blOffset)) {
      throw new PeStackDecodeError(
        "UNRESOLVED_CHKSTK_PROBE",
        `ARM64 sub sp, sp, x15, lsl #4 at RVA 0x${(beginAddress + off).toString(16)} in ${symbolName} has predecessor(s) bypassing preceding bl __chkstk`,
        { symbolName, rva: beginAddress + off },
      );
    }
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
    const predsForBl = reachableFromEntry.has(blOffset) ? predsByOffsetReachable : predsByOffsetAll;
    const probe = resolveArm64X15MaxProbeAtBl(funcBytes, blOffset, predsForBl, symbolName, blRva);
    if (prologByteLength === undefined) {
      throw new PeStackDecodeError(
        "INVALID_CHKSTK_PROLOGUE",
        `ARM64 packed .pdata function ${symbolName} has an unverified prologue boundary and cannot host a __chkstk probe at RVA 0x${(beginAddress + off).toString(16)}`,
        { symbolName, rva: beginAddress + off },
      );
    }
    if (off < prologByteLength) {
      if (isPacked) {
        throw new PeStackDecodeError(
          "INVALID_CHKSTK_PROLOGUE",
          `ARM64 packed .pdata canonical prologue cannot contain bl __chkstk in ${symbolName} at RVA 0x${(beginAddress + off).toString(16)}`,
          { symbolName, rva: beginAddress + off },
        );
      }
      inPrologProbedBytes = (inPrologProbedBytes ?? 0) + probe;
    } else {
      postPrologProbes.set(off, probe);
    }
  }

  // On aarch64-pc-windows-msvc, LLVM emits SEH_PrologEnd immediately after set_fp/add_fp
  // and places the one-time entry-block local frame allocation (sub sp, bl __chkstk, and/or
  // stack realignment) straight after .seh_endprologue while describing its matching restore
  // in the .xdata epilogue(s). Recognize that straight-line entry-block local frame prefix
  // when verified against .xdata epilogue metadata and free of incoming branch/ADR edges.
  let fpPrologFixedAllocBytes: number | undefined;
  let fpPrologProbedBytes: number | undefined;
  if (
    !isPacked &&
    decoded.hasFpSetup &&
    prologByteLength !== undefined &&
    prologByteLength > 0 &&
    prologByteLength < funcBytes.length &&
    decoded.epilogs.length > 0
  ) {
    const resolvedPrologAlloc =
      decoded.fixedAllocBytes === 0 && inPrologProbedBytes !== undefined
        ? inPrologProbedBytes
        : decoded.fixedAllocBytes;
    const prologTotalBytes = decoded.preIndexedSaveBytes + resolvedPrologAlloc;
    const allEpilogsUseFpRestore = decoded.epilogs.every((ep) => ep.hasFpRestore);
    let expectedFixedFpLocalBytes: number | undefined;
    let epilogsConsistent = true;
    if (!allEpilogsUseFpRestore) {
      for (const ep of decoded.epilogs) {
        if (ep.hasFpRestore) {
          continue;
        }
        const epDelta = ep.preIndexedSaveBytes + ep.fixedAllocBytes - prologTotalBytes;
        if (epDelta <= 0) {
          epilogsConsistent = false;
          break;
        }
        if (expectedFixedFpLocalBytes === undefined) {
          expectedFixedFpLocalBytes = epDelta;
        } else if (expectedFixedFpLocalBytes !== epDelta) {
          epilogsConsistent = false;
          break;
        }
      }
    }

    if (epilogsConsistent && (allEpilogsUseFpRestore || expectedFixedFpLocalBytes !== undefined)) {
      let curFixedAlloc = 0;
      let curProbedAlloc = 0;
      let sawRealign = false;
      const curProbeOffsets: number[] = [];
      let spRelReg: { readonly reg: number; readonly deltaBytes: number } | undefined;
      const regConst = new Map<number, bigint>();
      let bestCandidate:
        | {
            readonly endOff: number;
            readonly fixedAlloc: number;
            readonly probedAlloc: number;
            readonly probeOffsets: readonly number[];
            readonly sawRealign: boolean;
          }
        | undefined;

      const recordCandidate = (endOff: number): boolean => {
        const total = curFixedAlloc + curProbedAlloc;
        if (total <= 0) {
          return false;
        }
        if (sawRealign) {
          if (!allEpilogsUseFpRestore) {
            return false;
          }
          bestCandidate = {
            endOff,
            fixedAlloc: curFixedAlloc,
            probedAlloc: curProbedAlloc,
            probeOffsets: [...curProbeOffsets],
            sawRealign: true,
          };
          return false;
        }
        if (allEpilogsUseFpRestore) {
          bestCandidate = {
            endOff,
            fixedAlloc: curFixedAlloc,
            probedAlloc: curProbedAlloc,
            probeOffsets: [...curProbeOffsets],
            sawRealign: false,
          };
          return false;
        }
        if (expectedFixedFpLocalBytes !== undefined && total === expectedFixedFpLocalBytes) {
          bestCandidate = {
            endOff,
            fixedAlloc: curFixedAlloc,
            probedAlloc: curProbedAlloc,
            probeOffsets: [...curProbeOffsets],
            sawRealign: false,
          };
          return true;
        }
        return false;
      };

      for (let off = prologByteLength; off + 4 <= funcBytes.length; off += 4) {
        const predsAll = predsByOffsetAll.get(off) ?? [];
        if (predsAll.some((p) => p !== off - 4)) {
          break;
        }
        const insn = funcBytes.readUInt32LE(off);
        const cf = decodeArm64ControlFlow(insn, off);
        if (!cf.fallsThrough || cf.targetOffset !== undefined || cf.isIndirectBranch) {
          break;
        }
        if ((insn & 0xfffffc1f) >>> 0 === 0xd63f0000 || (insn & 0xfefff800) >>> 0 === 0xd63f0800) {
          break;
        }
        if ((insn & 0xfc000000) >>> 0 === 0x94000000) {
          const subOff = off + 4;
          const probe = postPrologProbes.get(subOff);
          const subPredsAll = predsByOffsetAll.get(subOff) ?? [];
          if (probe === undefined || subPredsAll.some((p) => p !== off)) {
            break;
          }
          curProbedAlloc += probe;
          curProbeOffsets.push(subOff);
          spRelReg = undefined;
          regConst.clear();
          off = subOff;
          if (recordCandidate(subOff + 4)) {
            break;
          }
          continue;
        }
        if (arm64InsnWritesX29(insn)) {
          break;
        }
        if (isArm64SubSpImm(insn)) {
          const sh = (insn >>> 22) & 1;
          const imm12 = (insn >>> 10) & 0xfff;
          curFixedAlloc += imm12 << (sh ? 12 : 0);
          spRelReg = undefined;
          if (recordCandidate(off + 4)) {
            break;
          }
          continue;
        }
        const andSpAlign = decodeArm64AndSpAlignBytes(insn);
        if (andSpAlign !== undefined) {
          if (spRelReg === undefined || spRelReg.reg !== andSpAlign.rn) {
            break;
          }
          const delta = spRelReg.deltaBytes;
          const alignSlack =
            delta % 16 === 0 ? andSpAlign.alignBytes - 16 : andSpAlign.alignBytes - 1;
          curFixedAlloc += Math.max(0, -delta + alignSlack);
          sawRealign = true;
          spRelReg = undefined;
          if (recordCandidate(off + 4)) {
            break;
          }
          continue;
        }
        if (arm64InsnModifiesSp(insn)) {
          break;
        }

        const u = insn >>> 0;
        if ((u & 0xff8003e0) >>> 0 === 0xd10003e0 && (u & 0x1f) !== 31) {
          const rd = u & 0x1f;
          const imm = ((u >>> 10) & 0xfff) << ((u >>> 22) & 1 ? 12 : 0);
          spRelReg = { reg: rd, deltaBytes: -imm };
          regConst.delete(rd);
          continue;
        }
        if ((u & 0xff8003e0) >>> 0 === 0x910003e0 && (u & 0x1f) !== 31) {
          const rd = u & 0x1f;
          const imm = ((u >>> 10) & 0xfff) << ((u >>> 22) & 1 ? 12 : 0);
          spRelReg = { reg: rd, deltaBytes: imm };
          regConst.delete(rd);
          continue;
        }
        if (
          spRelReg !== undefined &&
          ((u & 0xff800000) >>> 0 === 0xd1000000 || (u & 0xff800000) >>> 0 === 0x91000000) &&
          (u & 0x1f) === spRelReg.reg &&
          ((u >>> 5) & 0x1f) === spRelReg.reg
        ) {
          const imm = ((u >>> 10) & 0xfff) << ((u >>> 22) & 1 ? 12 : 0);
          const isSub = (u & 0x40000000) !== 0;
          spRelReg = {
            reg: spRelReg.reg,
            deltaBytes: spRelReg.deltaBytes + (isSub ? -imm : imm),
          };
          continue;
        }
        if ((u & 0xffe0ffe0) >>> 0 === 0x8b2063e0 && (u & 0x1f) !== 31) {
          const rd = u & 0x1f;
          const rm = (u >>> 16) & 0x1f;
          const pad = regConst.get(rm);
          if (pad !== undefined && pad <= BigInt(Number.MAX_SAFE_INTEGER)) {
            spRelReg = { reg: rd, deltaBytes: Number(pad) };
          } else if (spRelReg?.reg === rd) {
            spRelReg = undefined;
          }
          regConst.delete(rd);
          continue;
        }
        const constReg = tryApplyArm64GprConstInsn(u, regConst);
        if (constReg !== undefined) {
          if (spRelReg?.reg === constReg) {
            spRelReg = undefined;
          }
          continue;
        }
        if (spRelReg !== undefined && !arm64InsnCannotWriteGpr(u, spRelReg.reg)) {
          spRelReg = undefined;
        }
        regConst.clear();
      }

      if (
        bestCandidate !== undefined &&
        !arm64HasPcRelAddressIntoRange(funcBytes, beginAddress, 0, bestCandidate.endOff)
      ) {
        let codeMatchesEpilogRestore = false;
        if (allEpilogsUseFpRestore) {
          const needsPromotion =
            bestCandidate.sawRealign ||
            allIndirectBranchOffsets.some((off) => off >= bestCandidate!.endOff);
          if (needsPromotion) {
            const fpRestoreOffsets: number[] = [];
            for (let off = bestCandidate.endOff; off + 4 <= funcBytes.length; off += 4) {
              if (isArm64FpRelativeSpRestore(funcBytes.readUInt32LE(off), fpOffsetBytes)) {
                fpRestoreOffsets.push(off);
              }
            }
            if (fpRestoreOffsets.length > 0) {
              // Ensure FP restores act as epilogue teardowns rather than mid-body resets
              // followed by subsequent stack allocations.
              let allocAfterFpRestore = false;
              const visitedAfterRestore = new Set<number>(fpRestoreOffsets);
              const restoreQueue = [...fpRestoreOffsets];
              for (let i = 0; i < restoreQueue.length; i += 1) {
                const curr = restoreQueue[i]!;
                for (const succ of succsByOffset.get(curr) ?? []) {
                  if (visitedAfterRestore.has(succ)) {
                    continue;
                  }
                  visitedAfterRestore.add(succ);
                  const succInsn = funcBytes.readUInt32LE(succ);
                  if (postPrologProbes.has(succ) || isArm64SubSpImm(succInsn)) {
                    allocAfterFpRestore = true;
                    break;
                  }
                  restoreQueue.push(succ);
                }
                if (allocAfterFpRestore) {
                  break;
                }
              }
              codeMatchesEpilogRestore = !allocAfterFpRestore;
            }
          }
        } else {
          for (let off = bestCandidate.endOff; off + 4 <= funcBytes.length; off += 4) {
            if (isArm64AddSpImm(funcBytes.readUInt32LE(off))) {
              codeMatchesEpilogRestore = true;
              break;
            }
          }
        }

        if (codeMatchesEpilogRestore) {
          effectivePrologLen = bestCandidate.endOff;
          if (bestCandidate.fixedAlloc > 0) {
            fpPrologFixedAllocBytes = bestCandidate.fixedAlloc;
          }
          if (bestCandidate.probedAlloc > 0) {
            fpPrologProbedBytes = bestCandidate.probedAlloc;
          }
          for (const probeOff of bestCandidate.probeOffsets) {
            postPrologProbes.delete(probeOff);
          }
        }
      }
    }
  }

  const indirectBranchOffsets = new Set<number>();
  for (const off of allIndirectBranchOffsets) {
    if (off >= effectivePrologLen) {
      indirectBranchOffsets.add(off);
    }
  }

  const reachableFromProlog = new Set<number>();
  if (effectivePrologLen < funcBytes.length) {
    reachableFromProlog.add(effectivePrologLen);
    const pQueue = [effectivePrologLen];
    for (let i = 0; i < pQueue.length; i += 1) {
      const curr = pQueue[i]!;
      for (const succ of succsByOffset.get(curr) ?? []) {
        if (!reachableFromProlog.has(succ)) {
          reachableFromProlog.add(succ);
          pQueue.push(succ);
        }
      }
    }
  }

  let reachableBodySubSpImmCount = 0;
  let hasReachableUnmodeledBodySpWrite = false;
  let hasReachableFpRelativeSpRestore = false;
  let hasReachableX29Write = false;
  const reachableIndirectBranchOffsets: number[] = [];
  const x29ClobberedIn = new Set<number>();
  const clobberQueue: number[] = [];
  let sumAllPostPrologImmAllocs = 0;
  for (const off of reachableFromProlog) {
    const insn = funcBytes.readUInt32LE(off);
    if (isArm64SubSpImm(insn)) {
      reachableBodySubSpImmCount += 1;
      const sh = (insn >>> 22) & 1;
      const imm12 = (insn >>> 10) & 0xfff;
      sumAllPostPrologImmAllocs += imm12 << (sh ? 12 : 0);
    } else if (isArm64FpRelativeSpRestore(insn, fpOffsetBytes)) {
      hasReachableFpRelativeSpRestore = true;
    } else if (isArm64UnmodeledSpWrite(insn, fpOffsetBytes)) {
      hasReachableUnmodeledBodySpWrite = true;
    }
    if (indirectBranchOffsets.has(off)) {
      reachableIndirectBranchOffsets.push(off);
    }
    if (arm64InsnWritesX29(insn)) {
      hasReachableX29Write = true;
      for (const succ of succsByOffset.get(off) ?? []) {
        if (!x29ClobberedIn.has(succ)) {
          x29ClobberedIn.add(succ);
          clobberQueue.push(succ);
        }
      }
    }
  }
  reachableIndirectBranchOffsets.sort((a, b) => a - b);

  for (let i = 0; i < clobberQueue.length; i += 1) {
    const curr = clobberQueue[i]!;
    for (const succ of succsByOffset.get(curr) ?? []) {
      if (!x29ClobberedIn.has(succ)) {
        x29ClobberedIn.add(succ);
        clobberQueue.push(succ);
      }
    }
  }

  if (reachableIndirectBranchOffsets.length > 0) {
    const indirectBranchRva = beginAddress + reachableIndirectBranchOffsets[0]!;
    let anyPostPrologFpRestore = false;
    const unreachableX29WriteOffsets: number[] = [];
    for (let off = effectivePrologLen; off + 4 <= funcBytes.length; off += 4) {
      const insn = funcBytes.readUInt32LE(off);
      if (isArm64FpRelativeSpRestore(insn, fpOffsetBytes)) {
        anyPostPrologFpRestore = true;
      }
      if (
        !reachableFromProlog.has(off) &&
        (postPrologProbes.has(off) ||
          isArm64SubSpImm(insn) ||
          isArm64UnmodeledSpWrite(insn, fpOffsetBytes))
      ) {
        throw new PeStackDecodeError(
          "UNRESOLVED_CHKSTK_PROBE",
          `ARM64 function ${symbolName} contains unresolved jump-table stack allocation or SP write at RVA 0x${(beginAddress + off).toString(16)} after indirect branch at RVA 0x${indirectBranchRva.toString(16)}`,
          { symbolName, rva: beginAddress + off },
        );
      }
      if (!reachableFromProlog.has(off) && arm64InsnWritesX29(insn)) {
        unreachableX29WriteOffsets.push(off);
      }
    }
    if (anyPostPrologFpRestore) {
      if (reachableIndirectBranchOffsets.some((brOff) => x29ClobberedIn.has(brOff))) {
        throw new PeStackDecodeError(
          "UNRESOLVED_CHKSTK_PROBE",
          `ARM64 function ${symbolName} contains reachable x29 write flowing to indirect branch at RVA 0x${indirectBranchRva.toString(16)} with FP-relative SP restore`,
          { symbolName, rva: indirectBranchRva },
        );
      }
      for (const x29Off of unreachableX29WriteOffsets) {
        const insn = funcBytes.readUInt32LE(x29Off);
        if (!isArm64StackX29Restore(insn)) {
          throw new PeStackDecodeError(
            "UNRESOLVED_CHKSTK_PROBE",
            `ARM64 function ${symbolName} contains unreachable non-epilogue x29 write at RVA 0x${(beginAddress + x29Off).toString(16)} alongside indirect branch at RVA 0x${indirectBranchRva.toString(16)} and FP-relative SP restore`,
            { symbolName, rva: beginAddress + x29Off },
          );
        }
        const x29Visited = new Set<number>([x29Off]);
        const x29Queue: number[] = [];
        for (const succ of succsByOffset.get(x29Off) ?? []) {
          if (!x29Visited.has(succ)) {
            x29Visited.add(succ);
            x29Queue.push(succ);
          }
        }
        for (let i = 0; i < x29Queue.length; i += 1) {
          const curr = x29Queue[i]!;
          const currInsn = funcBytes.readUInt32LE(curr);
          if (
            isArm64FpRelativeSpRestore(currInsn, fpOffsetBytes) ||
            indirectBranchOffsets.has(curr)
          ) {
            throw new PeStackDecodeError(
              "UNRESOLVED_CHKSTK_PROBE",
              `ARM64 function ${symbolName} contains unreachable x29 write at RVA 0x${(beginAddress + x29Off).toString(16)} reaching FP-relative SP restore or indirect branch at RVA 0x${(beginAddress + curr).toString(16)}`,
              { symbolName, rva: beginAddress + x29Off },
            );
          }
          for (const succ of succsByOffset.get(curr) ?? []) {
            if (!x29Visited.has(succ)) {
              x29Visited.add(succ);
              x29Queue.push(succ);
            }
          }
        }
      }
    }
  }

  if (
    postPrologProbes.size === 0 &&
    reachableBodySubSpImmCount === 0 &&
    !hasReachableUnmodeledBodySpWrite &&
    !(hasReachableFpRelativeSpRestore && hasReachableX29Write)
  ) {
    return {
      inPrologProbedBytes,
      fpPrologFixedAllocBytes,
      fpPrologProbedBytes,
      postPrologProbedBytes: undefined,
      postPrologBodyAllocBytes: undefined,
    };
  }

  if (postPrologProbes.size > 0 && reachableIndirectBranchOffsets.length > 0) {
    const indirectBranchRva = beginAddress + reachableIndirectBranchOffsets[0]!;
    throw new PeStackDecodeError(
      "UNRESOLVED_CHKSTK_PROBE",
      `ARM64 function ${symbolName} contains unresolved indirect branch at RVA 0x${indirectBranchRva.toString(16)} alongside post-prologue __chkstk probes`,
      { symbolName, rva: indirectBranchRva },
    );
  }

  let sumAllProbes = 0;
  for (const probe of postPrologProbes.values()) {
    sumAllProbes += probe;
  }

  const maxAcyclicLive = sumAllProbes + sumAllPostPrologImmAllocs;

  // Worklist fixpoint across ALL CFG edges (forward and backward), restore-aware for FP-relative SP restores, add/sub sp, and post-index restores.
  const liveIn = new Map<number, number>();
  const queue: number[] = [];
  const inQueue = new Set<number>();
  if (effectivePrologLen < funcBytes.length) {
    liveIn.set(effectivePrologLen, 0);
    queue.push(effectivePrologLen);
    inQueue.add(effectivePrologLen);
  }

  let peak = 0;
  let relaxCount = 0;
  const maxRelax = Math.max(
    256,
    Math.floor(funcBytes.length / 4) * (postPrologProbes.size + reachableBodySubSpImmCount + 4) * 8,
  );
  let qHead = 0;
  while (qHead < queue.length) {
    const off = queue[qHead++]!;
    inQueue.delete(off);
    const live = liveIn.get(off)!;
    const insn = funcBytes.readUInt32LE(off);
    const probe = postPrologProbes.get(off);
    let liveAfter: number;
    if (probe !== undefined) {
      liveAfter = live + probe;
      if (liveAfter > peak) {
        peak = liveAfter;
      }
    } else if (isArm64FpRelativeSpRestore(insn, fpOffsetBytes)) {
      // Fail closed when mov/sub/add sp, x29 is reached with x29 potentially clobbered post-prologue.
      if (x29ClobberedIn.has(off)) {
        throw new PeStackDecodeError(
          "UNRESOLVED_CHKSTK_PROBE",
          `ARM64 FP-relative SP restore at RVA 0x${(beginAddress + off).toString(16)} in ${symbolName} uses a possibly clobbered x29`,
          { symbolName, rva: beginAddress + off },
        );
      }
      liveAfter = 0;
    } else if (isArm64AddSpImm(insn)) {
      // add sp, sp, #imm12{, lsl #12} deallocates dynamic stack space.
      const sh = (insn >>> 22) & 1;
      const imm12 = (insn >>> 10) & 0xfff;
      const restoreBytes = imm12 << (sh ? 12 : 0);
      liveAfter = Math.max(0, live - restoreBytes);
    } else if (isArm64SubSpImm(insn)) {
      // sub sp, sp, #imm12{, lsl #12} allocates additional post-prologue stack space.
      const sh = (insn >>> 22) & 1;
      const imm12 = (insn >>> 10) & 0xfff;
      const allocBytes = imm12 << (sh ? 12 : 0);
      liveAfter = live + allocBytes;
      if (liveAfter > peak) {
        peak = liveAfter;
      }
    } else {
      const postIndexRestoreBytes = decodeArm64PostIndexSpRestoreBytes(insn);
      if (postIndexRestoreBytes !== undefined) {
        liveAfter = Math.max(0, live - postIndexRestoreBytes);
      } else if (isArm64UnmodeledSpWrite(insn, fpOffsetBytes)) {
        throw new PeStackDecodeError(
          "UNRESOLVED_CHKSTK_PROBE",
          `ARM64 post-prologue unmodeled SP write at RVA 0x${(beginAddress + off).toString(16)} in ${symbolName}`,
          { symbolName, rva: beginAddress + off },
        );
      } else {
        liveAfter = live;
      }
    }

    if (liveAfter > maxAcyclicLive) {
      throw new PeStackDecodeError(
        "UNBOUNDED_LOOP_CHKSTK_PROBE",
        `ARM64 post-prologue __chkstk probe at RVA 0x${(beginAddress + off).toString(16)} in ${symbolName} grows unboundedly across a loop`,
        { symbolName, rva: beginAddress + off },
      );
    }

    for (const succ of succsByOffset.get(off) ?? []) {
      const prev = liveIn.get(succ);
      if (prev === undefined || liveAfter > prev) {
        relaxCount += 1;
        if (relaxCount > maxRelax) {
          throw new PeStackDecodeError(
            "UNBOUNDED_LOOP_CHKSTK_PROBE",
            `ARM64 post-prologue __chkstk probe flow at RVA 0x${(beginAddress + off).toString(16)} in ${symbolName} failed to converge (growing cycle)`,
            { symbolName, rva: beginAddress + off },
          );
        }
        liveIn.set(succ, liveAfter);
        if (!inQueue.has(succ)) {
          queue.push(succ);
          inQueue.add(succ);
        }
      }
    }
  }

  for (const brOff of reachableIndirectBranchOffsets) {
    const liveAtBranch = liveIn.get(brOff) ?? 0;
    if (liveAtBranch > 0) {
      const brRva = beginAddress + brOff;
      throw new PeStackDecodeError(
        "UNRESOLVED_CHKSTK_PROBE",
        `ARM64 function ${symbolName} contains unresolved indirect branch at RVA 0x${brRva.toString(16)} with ${liveAtBranch} bytes of live post-prologue stack allocation`,
        { symbolName, rva: brRva },
      );
    }
  }

  let anyProbeUnreachable = false;
  for (const probeOff of postPrologProbes.keys()) {
    if (!liveIn.has(probeOff)) {
      anyProbeUnreachable = true;
      break;
    }
  }
  if (anyProbeUnreachable) {
    peak = Math.max(peak, sumAllProbes);
  }

  return {
    inPrologProbedBytes,
    fpPrologFixedAllocBytes,
    fpPrologProbedBytes,
    postPrologProbedBytes: postPrologProbes.size > 0 ? peak : undefined,
    postPrologBodyAllocBytes: postPrologProbes.size === 0 && peak > 0 ? peak : undefined,
  };
}

function isArm64SubSpImm(insn: number): boolean {
  return (insn & 0xff8003ff) >>> 0 === 0xd10003ff;
}

function isArm64AddSpImm(insn: number): boolean {
  return (insn & 0xff8003ff) >>> 0 === 0x910003ff;
}

function isArm64FpRelativeSpRestore(insn: number, maxSubImm = 0): boolean {
  const u = insn >>> 0;
  if ((u & 0xff8003ff) >>> 0 === 0x910003bf) {
    return true;
  }
  if ((u & 0xff8003ff) >>> 0 === 0xd10003bf) {
    const sh = (u >>> 22) & 1;
    const imm12 = (u >>> 10) & 0xfff;
    return imm12 << (sh ? 12 : 0) <= maxSubImm;
  }
  return false;
}

function decodeArm64PostIndexSpRestoreBytes(insn: number): number | undefined {
  const u = insn >>> 0;
  // Post-indexed LDP/LDPSW (GPR or SIMD/FP) with Rn=31 (SP), non-negative imm7, and opc != 3
  if (
    (u & 0x3bc003e0) >>> 0 === 0x28c003e0 &&
    (u & 0xc0000000) >>> 0 !== 0xc0000000 &&
    (u & 0x00200000) === 0
  ) {
    const imm7 = (u >>> 15) & 0x7f;
    const opc = (u >>> 30) & 3;
    const isSimd = (u & 0x04000000) !== 0;
    const scale = isSimd ? 4 << opc : opc === 2 ? 8 : 4;
    return imm7 * scale;
  }
  // Post-indexed single-register LDR (GPR or SIMD/FP) with Rn=31 (SP) and non-negative imm9
  if ((u & 0x3b600fe0) >>> 0 === 0x384007e0 && (u & 0x00100000) === 0) {
    return (u >>> 12) & 0x1ff;
  }
  return undefined;
}

function isArm64PostIndexSpRestore(insn: number): boolean {
  return decodeArm64PostIndexSpRestoreBytes(insn) !== undefined;
}

function isArm64UnmodeledSpWrite(insn: number, maxFpSubImm = 0): boolean {
  const u = insn >>> 0;
  return (
    arm64InsnModifiesSp(u) &&
    !isArm64FpRelativeSpRestore(u, maxFpSubImm) &&
    !isArm64SubSpImm(u) &&
    !isArm64AddSpImm(u) &&
    !isArm64PostIndexSpRestore(u)
  );
}

export function arm64InsnModifiesSp(insn: number): boolean {
  // ADD / SUB (immediate) with S=0 and Rd=31 (SP)
  if ((insn & 0x3f800000) >>> 0 === 0x11000000 && (insn & 0x1f) === 31) {
    return true;
  }
  // ADD / SUB (extended register) with S=0 and Rd=31 (SP)
  if ((insn & 0x3fe00000) >>> 0 === 0x0b200000 && (insn & 0x1f) === 31) {
    return true;
  }
  // AND / ORR / EOR (immediate) with opc!=3 (not ANDS) and Rd=31 (SP)
  if (
    (insn & 0x1f800000) >>> 0 === 0x12000000 &&
    (insn & 0x60000000) >>> 0 !== 0x60000000 &&
    (insn & 0x1f) === 31
  ) {
    return true;
  }
  // ADDG / SUBG (tagged immediate) with Rd=31 (SP)
  if ((insn & 0xbfc00000) >>> 0 === 0x91800000 && (insn & 0x1f) === 31) {
    return true;
  }
  // LDP / STP pre-index or post-index writeback on Rn=31 (SP)
  if ((insn & 0x3a800000) >>> 0 === 0x28800000 && ((insn >>> 5) & 0x1f) === 31) {
    return true;
  }
  // LDR / STR pre-index or post-index writeback on Rn=31 (SP)
  if ((insn & 0x3b200400) >>> 0 === 0x38000400 && ((insn >>> 5) & 0x1f) === 31) {
    return true;
  }
  // LDRAA / LDRAB pre-index writeback (W=1) on Rn=31 (SP)
  if ((insn & 0xff200c00) >>> 0 === 0xf8200c00 && ((insn >>> 5) & 0x1f) === 31) {
    return true;
  }
  // Advanced SIMD load/store multiple structures (post-indexed) with Rn=31 (SP)
  if ((insn & 0xbf800000) >>> 0 === 0x0c800000 && ((insn >>> 5) & 0x1f) === 31) {
    return true;
  }
  // Advanced SIMD load/store single structure (post-indexed) with Rn=31 (SP)
  if ((insn & 0xbf800000) >>> 0 === 0x0d800000 && ((insn >>> 5) & 0x1f) === 31) {
    return true;
  }
  return false;
}

function isArm64DirectBranchInsn(insn: number): boolean {
  const u = insn >>> 0;
  return (
    (u & 0xfc000000) >>> 0 === 0x14000000 ||
    (u & 0xff000010) >>> 0 === 0x54000000 ||
    (u & 0x7e000000) >>> 0 === 0x34000000 ||
    (u & 0x7e000000) >>> 0 === 0x36000000
  );
}

function isArm64RetInsn(insn: number): boolean {
  const u = insn >>> 0;
  return (u & 0xfffffc1f) >>> 0 === 0xd65f0000 || u === 0xd65f0bff || u === 0xd65f0fff;
}

function isArm64HintOrNopInsn(insn: number): boolean {
  return (insn & 0xfffff01f) >>> 0 === 0xd503201f;
}

/**
 * ARMv8-A memory/execution barrier and exclusive-monitor clear instructions
 * (`CLREX`, `DSB`, `DMB`, `ISB`, `SB`). None modify `SP` or transfer control;
 * LLVM emits `dmb ishld` / `dmb ish` (and `clrex`) inside frameless `Arc::drop`
 * and atomic leaf functions on Windows ARM64.
 */
function isArm64BarrierInsn(insn: number): boolean {
  const u = insn >>> 0;
  const masked = (u & 0xfffff0ff) >>> 0;
  return (
    masked === 0xd503305f || // CLREX {#imm}
    masked === 0xd503309f || // DSB <option>
    masked === 0xd50330bf || // DMB <option> (e.g. dmb ishld = 0xd50339bf, dmb ish = 0xd5033bbf)
    masked === 0xd50330df || // ISB {<option>}
    u === 0xd50330ff // SB
  );
}

/**
 * Non-debug ARMv8-A abort trap encodings emitted by LLVM and MSVC on Windows ARM64:
 * - `brk #0x1` (`0xd4200020`): LLVM `llvm.trap` / Rust `core::intrinsics::abort` (e.g. `Arc::clone` overflow)
 * - `brk #0xf003` (`0xd43e0060`): Windows ARM64 `__fastfail` (exact counterpart of x64 `int 0x29`)
 * Excludes debugger breakpoints (`brk #0`, `brk #0xf000`), `SVC`/`HVC`/`SMC`/`HLT`, and `UDF #0`.
 */
function isArm64BrkTrapInsn(insn: number): boolean {
  const u = insn >>> 0;
  return u === 0xd4200020 || u === 0xd43e0060;
}

/**
 * Non-branching ARM64 `op0 = 0xa / 0xb` system/barrier/trap instructions that are
 * safe inside frameless leaves, tail thunks, and drop-glue dispatchers.
 */
export function isArm64FramelessNonBranchSystemInsn(insn: number): boolean {
  return isArm64HintOrNopInsn(insn) || isArm64BarrierInsn(insn) || isArm64BrkTrapInsn(insn);
}

function isAllowedArm64FramelessInsn(insn: number): boolean {
  const u = insn >>> 0;
  // Reject SVE instructions (op0 == 0b0010, including addvl sp, sp, #-1 = 0x043f57ff)
  if ((u & 0x1e000000) >>> 0 === 0x04000000) {
    return false;
  }
  if (arm64InsnModifiesSp(u)) {
    return false;
  }
  const op0 = (u >>> 25) & 0xf;
  if ((op0 & 0xe) === 0x8 || (op0 & 0x7) === 0x5 || (op0 & 0x7) === 0x7 || (op0 & 0x5) === 0x4) {
    return true;
  }
  if ((op0 & 0xe) === 0xa) {
    return (
      isArm64DirectBranchInsn(u) || isArm64RetInsn(u) || isArm64FramelessNonBranchSystemInsn(u)
    );
  }
  return false;
}

export function isVerifiedFramelessLeaf(
  image: ParsedPeImage,
  rva: number,
  funcSizeBytes: number,
): boolean {
  if (funcSizeBytes <= 0 || !isExecutableCodeRva(image, rva, funcSizeBytes)) {
    return false;
  }
  const code = image.sliceRva(rva, funcSizeBytes);
  if (!code) {
    return false;
  }

  if (image.arch === "x64") {
    let pos = 0;
    let sawRet = false;
    while (pos < code.length) {
      const decoded = decodeX64Instruction(code, pos);
      if (!decoded.ok) {
        return false;
      }
      if (
        decoded.kind === "call-rel32" ||
        decoded.kind === "call-indirect" ||
        decoded.kind === "jmp-indirect" ||
        decoded.modifiesRsp
      ) {
        return false;
      }
      if (decoded.kind === "ret") {
        sawRet = true;
      } else if (
        decoded.kind === "jmp-rel32" ||
        decoded.kind === "jmp-rel8" ||
        decoded.kind === "jcc-rel32" ||
        decoded.kind === "jcc-rel8"
      ) {
        const targetSigned = rva + decoded.nextPos + (decoded.rel ?? 0);
        if (targetSigned < 0) {
          return false;
        }
        const targetRva = targetSigned >>> 0;
        if (targetRva < rva || targetRva >= rva + funcSizeBytes) {
          return false;
        }
      }
      pos = decoded.nextPos;
    }
    return sawRet;
  }

  if (funcSizeBytes % 4 !== 0) {
    return false;
  }
  let sawRet = false;
  for (let off = 0; off <= code.length - 4; off += 4) {
    const insn = code.readUInt32LE(off);
    if (!isAllowedArm64FramelessInsn(insn)) {
      return false;
    }
    if (isArm64RetInsn(insn)) {
      sawRet = true;
    } else if (isArm64DirectBranchInsn(insn)) {
      const cf = decodeArm64ControlFlow(insn, off);
      if (cf.targetOffset === undefined || cf.targetOffset < 0 || cf.targetOffset >= code.length) {
        return false;
      }
    }
  }
  return sawRet;
}

function isX64TrailingAlignPadding(code: Buffer, startPos: number): boolean {
  let pos = startPos;
  while (pos < code.length) {
    if (code[pos] === 0xcc) {
      pos += 1;
      continue;
    }
    const decodedPad = decodeX64Instruction(code, pos);
    if (!decodedPad.ok || decodedPad.kind !== "nop") {
      return false;
    }
    pos = decodedPad.nextPos;
  }
  return true;
}

export function resolveVerifiedFramelessTailTargets(
  image: ParsedPeImage,
  rva: number,
  funcSizeBytes: number,
): readonly number[] | undefined {
  if (funcSizeBytes <= 0 || !isExecutableCodeRva(image, rva, funcSizeBytes)) {
    return undefined;
  }
  const code = image.sliceRva(rva, funcSizeBytes);
  if (!code) {
    return undefined;
  }

  if (image.arch === "x64") {
    const targets: number[] = [];
    const seen = new Set<number>();
    const internalTargets = new Set<number>();
    let pos = 0;
    while (pos < code.length) {
      const decoded = decodeX64Instruction(code, pos);
      if (
        !decoded.ok ||
        decoded.kind === "call-rel32" ||
        decoded.kind === "call-indirect" ||
        decoded.kind === "jmp-indirect" ||
        decoded.modifiesRsp
      ) {
        return undefined;
      }
      if (
        decoded.kind === "jmp-rel32" ||
        decoded.kind === "jmp-rel8" ||
        decoded.kind === "jcc-rel32" ||
        decoded.kind === "jcc-rel8"
      ) {
        const targetSigned = rva + decoded.nextPos + (decoded.rel ?? 0);
        if (targetSigned < 0) {
          return undefined;
        }
        const targetRva = targetSigned >>> 0;
        if (targetRva < rva || targetRva >= rva + funcSizeBytes) {
          if (!seen.has(targetRva)) {
            seen.add(targetRva);
            targets.push(targetRva);
          }
          if (decoded.kind === "jmp-rel32" || decoded.kind === "jmp-rel8") {
            let hasInternalBranchIntoTail = false;
            for (const internalOffset of internalTargets) {
              if (internalOffset >= decoded.nextPos) {
                hasInternalBranchIntoTail = true;
                break;
              }
            }
            if (!hasInternalBranchIntoTail && isX64TrailingAlignPadding(code, decoded.nextPos)) {
              break;
            }
          }
        } else {
          internalTargets.add(targetRva - rva);
        }
      }
      pos = decoded.nextPos;
    }
    return targets.length > 0 ? targets : undefined;
  }

  if (funcSizeBytes % 4 !== 0) {
    return undefined;
  }
  const targets: number[] = [];
  const seen = new Set<number>();
  for (let off = 0; off <= code.length - 4; off += 4) {
    const insn = code.readUInt32LE(off);
    if (!isAllowedArm64FramelessInsn(insn)) {
      return undefined;
    }
    if (isArm64DirectBranchInsn(insn)) {
      const cf = decodeArm64ControlFlow(insn, off);
      if (
        cf.targetOffset !== undefined &&
        (cf.targetOffset < 0 || cf.targetOffset >= code.length)
      ) {
        const targetSigned = rva + cf.targetOffset;
        if (targetSigned < 0) {
          return undefined;
        }
        const targetRva = targetSigned >>> 0;
        if (!seen.has(targetRva)) {
          seen.add(targetRva);
          targets.push(targetRva);
        }
      }
    }
  }
  return targets.length > 0 ? targets : undefined;
}

export function resolveVerifiedFramelessTailThunkTarget(
  image: ParsedPeImage,
  rva: number,
  funcSizeBytes: number,
): number | undefined {
  if (funcSizeBytes <= 0 || !isExecutableCodeRva(image, rva, funcSizeBytes)) {
    return undefined;
  }
  const code = image.sliceRva(rva, funcSizeBytes);
  if (!code) {
    return undefined;
  }

  if (image.arch === "x64") {
    let pos = 0;
    let jmpEndPos: number | undefined;
    while (pos < code.length) {
      if (jmpEndPos !== undefined) {
        if (!isX64TrailingAlignPadding(code, pos)) {
          return undefined;
        }
        break;
      }
      const decoded = decodeX64Instruction(code, pos);
      if (
        !decoded.ok ||
        decoded.kind === "jcc-rel32" ||
        decoded.kind === "jcc-rel8" ||
        decoded.kind === "ret"
      ) {
        return undefined;
      }
      if (decoded.kind === "jmp-rel32" || decoded.kind === "jmp-rel8") {
        jmpEndPos = decoded.nextPos;
      }
      pos = decoded.nextPos;
    }
    if (jmpEndPos === undefined) {
      return undefined;
    }
    const targets = resolveVerifiedFramelessTailTargets(image, rva, jmpEndPos);
    if (!targets || targets.length !== 1) {
      return undefined;
    }
    const target = targets[0]!;
    return target < rva || target >= rva + funcSizeBytes ? target : undefined;
  }

  const targets = resolveVerifiedFramelessTailTargets(image, rva, funcSizeBytes);
  if (!targets || targets.length !== 1) {
    return undefined;
  }
  for (let off = 0; off <= code.length - 4; off += 4) {
    const insn = code.readUInt32LE(off);
    if (isArm64RetInsn(insn) || isArm64BrkTrapInsn(insn)) {
      return undefined;
    }
    if (isArm64DirectBranchInsn(insn)) {
      if ((insn & 0xfc000000) >>> 0 !== 0x14000000 || off !== code.length - 4) {
        return undefined;
      }
    }
  }
  return targets[0];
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
  const {
    inPrologProbedBytes,
    fpPrologFixedAllocBytes,
    fpPrologProbedBytes,
    postPrologProbedBytes,
    postPrologBodyAllocBytes,
  } = scanArm64ChkstkProbe(image, entry.beginAddress, decoded, chkstkRvas, symbolName);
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
    inPrologProbedBytes !== undefined ||
    fpPrologProbedBytes !== undefined ||
    postPrologProbedBytes !== undefined
      ? (inPrologProbedBytes ?? 0) + (fpPrologProbedBytes ?? 0) + (postPrologProbedBytes ?? 0)
      : undefined;
  return {
    symbolName,
    functionRva,
    beginAddress: entry.beginAddress,
    endAddress: decoded.endAddress,
    prologueSaveBytes: decoded.preIndexedSaveBytes,
    fixedAllocBytes: decoded.fixedAllocBytes + (fpPrologFixedAllocBytes ?? 0),
    probedBytes,
    totalBytes:
      decoded.preIndexedSaveBytes +
      resolvedAllocBytes +
      (fpPrologFixedAllocBytes ?? 0) +
      (fpPrologProbedBytes ?? 0) +
      (postPrologProbedBytes ?? 0) +
      (postPrologBodyAllocBytes ?? 0),
    hasChkstkProbe: probedBytes !== undefined,
  };
}
