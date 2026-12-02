// Minimal ELF64 (little-endian) and 64-bit Mach-O images for tests: only the parts that
// `binaryIdentity` reads, a GNU build-id note or LC_UUID, and a symbol table of a given size.

export function syntheticElf(options: {
  readonly buildId?: string;
  readonly symbols: number;
}): Buffer {
  const note = options.buildId === undefined ? Buffer.alloc(0) : gnuBuildIdNote(options.buildId);
  const symbolTable = Buffer.alloc(options.symbols * 24);
  const sections = [
    { type: 0, offset: 0, size: 0, entrySize: 0 },
    ...(note.length > 0 ? [{ type: 7, offset: 0x40, size: note.length, entrySize: 0 }] : []),
    ...(options.symbols > 0
      ? [{ type: 2, offset: 0x40 + note.length, size: symbolTable.length, entrySize: 24 }]
      : []),
  ];
  const header = Buffer.alloc(0x40);
  header.writeUInt32BE(0x7f454c46, 0);
  header[4] = 2; // ELFCLASS64
  header[5] = 1; // little-endian
  header.writeBigUInt64LE(BigInt(0x40 + note.length + symbolTable.length), 0x28);
  header.writeUInt16LE(0x40, 0x3a);
  header.writeUInt16LE(sections.length, 0x3c);
  const table = Buffer.alloc(sections.length * 0x40);
  sections.forEach((section, index) => {
    table.writeUInt32LE(section.type, index * 0x40 + 4);
    table.writeBigUInt64LE(BigInt(section.offset), index * 0x40 + 0x18);
    table.writeBigUInt64LE(BigInt(section.size), index * 0x40 + 0x20);
    table.writeBigUInt64LE(BigInt(section.entrySize), index * 0x40 + 0x38);
  });
  return Buffer.concat([header, note, symbolTable, table]);
}

function gnuBuildIdNote(buildId: string): Buffer {
  const id = Buffer.from(buildId, "hex");
  const note = Buffer.alloc(16 + ((id.length + 3) & ~3));
  note.writeUInt32LE(4, 0);
  note.writeUInt32LE(id.length, 4);
  note.writeUInt32LE(3, 8); // NT_GNU_BUILD_ID
  note.write("GNU\0", 12, "latin1");
  id.copy(note, 16);
  return note;
}

export function syntheticMachO(options: {
  readonly uuid: string;
  readonly symbols: number;
}): Buffer {
  const image = Buffer.alloc(32 + 24 + 24);
  image.writeUInt32LE(0xfeedfacf, 0);
  image.writeUInt32LE(2, 16);
  image.writeUInt32LE(48, 20);
  image.writeUInt32LE(0x1b, 32); // LC_UUID
  image.writeUInt32LE(24, 36);
  Buffer.from(options.uuid, "hex").copy(image, 40);
  image.writeUInt32LE(0x2, 56); // LC_SYMTAB
  image.writeUInt32LE(24, 60);
  image.writeUInt32LE(options.symbols, 68);
  return image;
}

export const SYNTHETIC_PE_TEXT_RVA = 0x1000;
export const SYNTHETIC_PE_PDATA_RVA = 0x2000;
export const SYNTHETIC_PE_XDATA_RVA = 0x3000;
export const SYNTHETIC_PE_RDATA_RVA = 0x4000;

export interface SyntheticPeCodeView {
  readonly pdbPath: string;
  readonly guidHex: string;
  readonly age: number;
}

export interface SyntheticPeDebugEntry {
  readonly type: number;
  readonly data: Buffer;
  readonly includePointerToRawData?: boolean;
}

export interface SyntheticPeOptions {
  readonly sizeOfStackReserve?: bigint;
  readonly codeView?: SyntheticPeCodeView;
  readonly debugEntries?: readonly SyntheticPeDebugEntry[];
  readonly text?: Buffer;
  readonly pdata?: Buffer;
  readonly xdata?: Buffer;
  readonly rdata?: Buffer;
  readonly exceptionDirectory?: { readonly virtualAddress: number; readonly size: number };
  readonly debugDirectory?: { readonly virtualAddress: number; readonly size: number };
  readonly machine?: number;
  readonly optionalMagic?: number;
  readonly numberOfRvaAndSizes?: number;
}

const IMAGE_FILE_MACHINE_AMD64 = 0x8664;
const IMAGE_FILE_MACHINE_ARM64 = 0xaa64;
const IMAGE_NT_OPTIONAL_HDR64_MAGIC = 0x020b;
const IMAGE_DEBUG_TYPE_CODEVIEW = 2;
const SECTION_ALIGNMENT = 0x1000;
const FILE_ALIGNMENT = 0x200;

function alignUp(value: number, alignment: number): number {
  return Math.ceil(value / alignment) * alignment;
}

export function encodeCodeViewRsds(codeView: SyntheticPeCodeView): Buffer {
  const cleanGuid = codeView.guidHex.replace(/-/g, "");
  if (!/^[0-9a-fA-F]{32}$/.test(cleanGuid)) {
    throw new Error(`Invalid GUID hex for CodeView RSDS: ${codeView.guidHex}`);
  }
  const pdbBytes = Buffer.from(`${codeView.pdbPath}\0`, "utf8");
  const out = Buffer.alloc(24 + pdbBytes.length);
  out.write("RSDS", 0, "ascii");
  out.writeUInt32LE(Number.parseInt(cleanGuid.slice(0, 8), 16) >>> 0, 4);
  out.writeUInt16LE(Number.parseInt(cleanGuid.slice(8, 12), 16), 8);
  out.writeUInt16LE(Number.parseInt(cleanGuid.slice(12, 16), 16), 10);
  Buffer.from(cleanGuid.slice(16, 32), "hex").copy(out, 12);
  out.writeUInt32LE(codeView.age >>> 0, 20);
  pdbBytes.copy(out, 24);
  return out;
}

function syntheticPeImage(defaultMachine: number, options: SyntheticPeOptions = {}): Buffer {
  const debugEntries: SyntheticPeDebugEntry[] = [
    ...(options.debugEntries ?? []),
    ...(options.codeView
      ? [
          {
            type: IMAGE_DEBUG_TYPE_CODEVIEW,
            data: encodeCodeViewRsds(options.codeView),
          },
        ]
      : []),
  ];

  interface SectionSpec {
    readonly name: string;
    readonly virtualAddress: number;
    readonly data: Buffer;
    readonly characteristics: number;
  }

  const sections: SectionSpec[] = [];
  let nextRva = SYNTHETIC_PE_TEXT_RVA;

  if (options.text !== undefined) {
    sections.push({
      name: ".text",
      virtualAddress: nextRva,
      data: options.text,
      characteristics: 0x60000020,
    });
    nextRva = alignUp(nextRva + Math.max(options.text.length, 1), SECTION_ALIGNMENT);
  }

  nextRva = Math.max(nextRva, SYNTHETIC_PE_PDATA_RVA);
  const pdataRva = nextRva;
  if (options.pdata !== undefined) {
    sections.push({
      name: ".pdata",
      virtualAddress: pdataRva,
      data: options.pdata,
      characteristics: 0x40000040,
    });
    nextRva = alignUp(pdataRva + Math.max(options.pdata.length, 1), SECTION_ALIGNMENT);
  }

  nextRva = Math.max(nextRva, SYNTHETIC_PE_XDATA_RVA);
  if (options.xdata !== undefined) {
    sections.push({
      name: ".xdata",
      virtualAddress: nextRva,
      data: options.xdata,
      characteristics: 0x40000040,
    });
    nextRva = alignUp(nextRva + Math.max(options.xdata.length, 1), SECTION_ALIGNMENT);
  }

  nextRva = Math.max(nextRva, SYNTHETIC_PE_RDATA_RVA);
  const rdataRva = nextRva;
  const rdataPrefix = options.rdata ?? Buffer.alloc(0);
  let debugDirOffsetInRdata = rdataPrefix.length;
  let debugDirSize = 0;
  let debugPayloadsOffsetInRdata = debugDirOffsetInRdata;
  if (debugEntries.length > 0) {
    debugDirOffsetInRdata = alignUp(rdataPrefix.length, 4);
    debugDirSize = debugEntries.length * 28;
    debugPayloadsOffsetInRdata = alignUp(debugDirOffsetInRdata + debugDirSize, 4);
  }

  let rdataPayloadTotal = debugPayloadsOffsetInRdata;
  const debugPayloadOffsets: number[] = [];
  for (const entry of debugEntries) {
    const alignedOffset = alignUp(rdataPayloadTotal, 4);
    debugPayloadOffsets.push(alignedOffset);
    rdataPayloadTotal = alignedOffset + entry.data.length;
  }

  const rdataBytes =
    rdataPayloadTotal > 0 || options.rdata !== undefined
      ? Buffer.alloc(rdataPayloadTotal)
      : undefined;
  if (rdataBytes) {
    rdataPrefix.copy(rdataBytes, 0);
    sections.push({
      name: ".rdata",
      virtualAddress: rdataRva,
      data: rdataBytes,
      characteristics: 0x40000040,
    });
    nextRva = alignUp(rdataRva + Math.max(rdataBytes.length, 1), SECTION_ALIGNMENT);
  }

  const eLfanew = 0x80;
  const sizeOfOptionalHeader = 240;
  const sectionHeadersStart = eLfanew + 4 + 20 + sizeOfOptionalHeader;
  const headersEnd = sectionHeadersStart + sections.length * 40;
  const sizeOfHeaders = alignUp(headersEnd, FILE_ALIGNMENT);

  interface PlacedSection extends SectionSpec {
    readonly pointerToRawData: number;
    readonly sizeOfRawData: number;
  }

  const placed: PlacedSection[] = [];
  let fileCursor = sizeOfHeaders;
  for (const section of sections) {
    const sizeOfRawData =
      section.data.length > 0 ? alignUp(section.data.length, FILE_ALIGNMENT) : 0;
    const pointerToRawData = sizeOfRawData > 0 ? fileCursor : 0;
    placed.push({
      ...section,
      pointerToRawData,
      sizeOfRawData,
    });
    fileCursor += sizeOfRawData;
  }

  if (rdataBytes && debugEntries.length > 0) {
    const placedRdata = placed.find((section) => section.name === ".rdata");
    const rdataFileBase = placedRdata?.pointerToRawData ?? 0;
    debugEntries.forEach((entry, index) => {
      const payloadInRdata = debugPayloadOffsets[index] ?? 0;
      entry.data.copy(rdataBytes, payloadInRdata);
      const dirOffset = debugDirOffsetInRdata + index * 28;
      rdataBytes.writeUInt32LE(entry.type >>> 0, dirOffset + 12);
      rdataBytes.writeUInt32LE(entry.data.length >>> 0, dirOffset + 16);
      rdataBytes.writeUInt32LE((rdataRva + payloadInRdata) >>> 0, dirOffset + 20);
      const writeFilePtr = entry.includePointerToRawData ?? true;
      rdataBytes.writeUInt32LE(
        writeFilePtr ? (rdataFileBase + payloadInRdata) >>> 0 : 0,
        dirOffset + 24,
      );
    });
  }

  const image = Buffer.alloc(Math.max(fileCursor, sizeOfHeaders));

  // DOS header
  image.writeUInt16LE(0x5a4d, 0);
  image.writeUInt32LE(eLfanew, 0x3c);

  // NT signature + COFF header
  image.writeUInt32LE(0x00004550, eLfanew);
  const coff = eLfanew + 4;
  image.writeUInt16LE(options.machine ?? defaultMachine, coff);
  image.writeUInt16LE(placed.length, coff + 2);
  image.writeUInt16LE(sizeOfOptionalHeader, coff + 16);
  image.writeUInt16LE(0x0022, coff + 18);

  // PE32+ Optional Header
  const opt = coff + 20;
  image.writeUInt16LE(options.optionalMagic ?? IMAGE_NT_OPTIONAL_HDR64_MAGIC, opt);
  image.writeUInt8(14, opt + 2);
  image.writeUInt32LE(options.text?.length ?? 0, opt + 4);
  image.writeUInt32LE(SYNTHETIC_PE_TEXT_RVA, opt + 16);
  image.writeUInt32LE(SYNTHETIC_PE_TEXT_RVA, opt + 20);
  image.writeBigUInt64LE(0x140000000n, opt + 24);
  image.writeUInt32LE(SECTION_ALIGNMENT, opt + 32);
  image.writeUInt32LE(FILE_ALIGNMENT, opt + 36);
  const lastSection = placed.at(-1);
  const sizeOfImage = lastSection
    ? alignUp(lastSection.virtualAddress + Math.max(lastSection.data.length, 1), SECTION_ALIGNMENT)
    : SECTION_ALIGNMENT;
  image.writeUInt32LE(sizeOfImage, opt + 56);
  image.writeUInt32LE(sizeOfHeaders, opt + 60);
  image.writeUInt16LE(3, opt + 68);
  image.writeBigUInt64LE(options.sizeOfStackReserve ?? 8_388_608n, opt + 72);
  image.writeBigUInt64LE(0x1000n, opt + 80);
  image.writeBigUInt64LE(0x100000n, opt + 88);
  image.writeBigUInt64LE(0x1000n, opt + 96);
  image.writeUInt32LE(options.numberOfRvaAndSizes ?? 16, opt + 108);

  const exceptionDir = options.exceptionDirectory ?? {
    virtualAddress: options.pdata && options.pdata.length > 0 ? pdataRva : 0,
    size: options.pdata?.length ?? 0,
  };
  image.writeUInt32LE(exceptionDir.virtualAddress >>> 0, opt + 112 + 3 * 8);
  image.writeUInt32LE(exceptionDir.size >>> 0, opt + 112 + 3 * 8 + 4);

  const debugDir = options.debugDirectory ?? {
    virtualAddress: debugDirSize > 0 ? rdataRva + debugDirOffsetInRdata : 0,
    size: debugDirSize,
  };
  image.writeUInt32LE(debugDir.virtualAddress >>> 0, opt + 112 + 6 * 8);
  image.writeUInt32LE(debugDir.size >>> 0, opt + 112 + 6 * 8 + 4);

  // Section headers + raw bytes
  placed.forEach((section, index) => {
    const sh = sectionHeadersStart + index * 40;
    const nameBuf = Buffer.alloc(8);
    nameBuf.write(section.name.slice(0, 8), 0, "utf8");
    nameBuf.copy(image, sh);
    image.writeUInt32LE(section.data.length >>> 0, sh + 8);
    image.writeUInt32LE(section.virtualAddress >>> 0, sh + 12);
    image.writeUInt32LE(section.sizeOfRawData >>> 0, sh + 16);
    image.writeUInt32LE(section.pointerToRawData >>> 0, sh + 20);
    image.writeUInt32LE(section.characteristics >>> 0, sh + 36);
    if (section.data.length > 0 && section.pointerToRawData > 0) {
      section.data.copy(image, section.pointerToRawData);
    }
  });

  return image;
}

export function syntheticPeX64(options: SyntheticPeOptions = {}): Buffer {
  return syntheticPeImage(IMAGE_FILE_MACHINE_AMD64, options);
}

export function syntheticPeArm64(options: SyntheticPeOptions = {}): Buffer {
  return syntheticPeImage(IMAGE_FILE_MACHINE_ARM64, options);
}
