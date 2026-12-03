import { describe, expect, it } from "vite-plus/test";

import {
  SYNTHETIC_PE_TEXT_RVA,
  SYNTHETIC_PE_XDATA_RVA,
  encodeCodeViewRsds,
  syntheticPeArm64,
  syntheticPeX64,
} from "./binary-fixtures.ts";
import {
  PeStackDecodeError,
  decodeX64Instruction,
  findCoveringPdataBeginAddress,
  findCoveringPdataCandidate,
  isVerifiedFramelessLeaf,
  measurePeFunctionStackBytes,
  parsePeImage,
  resolveVerifiedFramelessTailTargets,
  resolveVerifiedFramelessTailThunkTarget,
} from "./windows-pe-stack.ts";

function packX64PdataEntry(begin: number, end: number, unwindInfo: number): Buffer {
  const buf = Buffer.alloc(12);
  buf.writeUInt32LE(begin >>> 0, 0);
  buf.writeUInt32LE(end >>> 0, 4);
  buf.writeUInt32LE(unwindInfo >>> 0, 8);
  return buf;
}

function packX64UnwindInfo(options: {
  readonly version?: number;
  readonly flags?: number;
  readonly sizeOfProlog: number;
  readonly frameRegister?: number;
  readonly frameOffset?: number;
  readonly codes: readonly number[];
  readonly trailer?: Buffer;
}): Buffer {
  const version = options.version ?? 1;
  const flags = options.flags ?? 0;
  const countOfCodes = options.codes.length;
  const paddedSlots = (countOfCodes + 1) & ~1;
  const trailer = options.trailer ?? Buffer.alloc(0);
  const buf = Buffer.alloc(4 + paddedSlots * 2 + trailer.length);
  buf.writeUInt8((version & 0x07) | ((flags & 0x1f) << 3), 0);
  buf.writeUInt8(options.sizeOfProlog & 0xff, 1);
  buf.writeUInt8(countOfCodes & 0xff, 2);
  buf.writeUInt8(((options.frameOffset ?? 0) << 4) | ((options.frameRegister ?? 0) & 0x0f), 3);
  options.codes.forEach((slot, index) => {
    buf.writeUInt16LE(slot & 0xffff, 4 + index * 2);
  });
  trailer.copy(buf, 4 + paddedSlots * 2);
  return buf;
}

function unwindSlot(codeOffset: number, opCode: number, opInfo: number): number {
  return (codeOffset & 0xff) | (((opCode & 0x0f) | ((opInfo & 0x0f) << 4)) << 8);
}

function x64CallRel32(callRva: number, targetRva: number): Buffer {
  const buf = Buffer.alloc(5);
  buf.writeUInt8(0xe8, 0);
  buf.writeInt32LE((targetRva - (callRva + 5)) | 0, 1);
  return buf;
}

function x64MovEaxImm32(value: number): Buffer {
  const buf = Buffer.alloc(5);
  buf.writeUInt8(0xb8, 0);
  buf.writeUInt32LE(value >>> 0, 1);
  return buf;
}

function x64MovRaxImm32(value: number): Buffer {
  const buf = Buffer.alloc(7);
  buf.writeUInt8(0x48, 0);
  buf.writeUInt8(0xc7, 1);
  buf.writeUInt8(0xc0, 2);
  buf.writeInt32LE(value | 0, 3);
  return buf;
}

function x64MovAbsRaxImm64(value: bigint): Buffer {
  const buf = Buffer.alloc(10);
  buf.writeUInt8(0x48, 0);
  buf.writeUInt8(0xb8, 1);
  buf.writeBigUInt64LE(value, 2);
  return buf;
}

function packArm64PdataPacked(options: {
  readonly beginAddress: number;
  readonly flag: 1 | 2;
  readonly functionLengthBytes: number;
  readonly regF?: number;
  readonly regI?: number;
  readonly homed?: boolean;
  readonly cr?: number;
  readonly frameSizeBytes: number;
}): Buffer {
  const word =
    (options.flag & 0x3) |
    (((options.functionLengthBytes / 4) & 0x7ff) << 2) |
    (((options.regF ?? 0) & 0x7) << 13) |
    (((options.regI ?? 0) & 0xf) << 16) |
    ((options.homed ? 1 : 0) << 20) |
    (((options.cr ?? 0) & 0x3) << 21) |
    (((options.frameSizeBytes / 16) & 0x1ff) << 23);
  const buf = Buffer.alloc(8);
  buf.writeUInt32LE(options.beginAddress >>> 0, 0);
  buf.writeUInt32LE(word >>> 0, 4);
  return buf;
}

function packArm64PdataXdata(beginAddress: number, xdataRva: number): Buffer {
  const buf = Buffer.alloc(8);
  buf.writeUInt32LE(beginAddress >>> 0, 0);
  buf.writeUInt32LE(xdataRva >>> 0, 4);
  return buf;
}

function packArm64Xdata(options: {
  readonly functionLengthBytes: number;
  readonly version?: number;
  readonly x?: boolean;
  readonly e?: boolean;
  readonly epilogCount?: number;
  readonly extendedHeader?: boolean;
  readonly epilogScopes?: readonly number[];
  readonly opcodes: readonly number[];
}): Buffer {
  const version = options.version ?? 0;
  const xBit = options.x ? 1 : 0;
  const eBit = (options.e ?? true) ? 1 : 0;
  const epilogScopes = options.epilogScopes ?? [];
  const epilogCount = options.epilogCount ?? epilogScopes.length;
  const codeWords = Math.ceil(options.opcodes.length / 4);
  const useExtended = options.extendedHeader ?? (codeWords > 31 || epilogCount > 31);
  const headerWords = useExtended ? 2 : 1;
  const totalBytes = (headerWords + epilogScopes.length + codeWords) * 4;
  const buf = Buffer.alloc(totalBytes);
  const word0 =
    ((options.functionLengthBytes / 4) & 0x3ffff) |
    ((version & 0x3) << 18) |
    (xBit << 20) |
    (eBit << 21) |
    ((useExtended ? 0 : epilogCount & 0x1f) << 22) |
    ((useExtended ? 0 : codeWords & 0x1f) << 27);
  buf.writeUInt32LE(word0 >>> 0, 0);
  let cursor = 4;
  if (useExtended) {
    const ext = (epilogCount & 0xffff) | ((codeWords & 0xff) << 16);
    buf.writeUInt32LE(ext >>> 0, cursor);
    cursor += 4;
  }
  for (const scope of epilogScopes) {
    buf.writeUInt32LE(scope >>> 0, cursor);
    cursor += 4;
  }
  Buffer.from(options.opcodes).copy(buf, cursor);
  return buf;
}

function arm64Insn(word: number): Buffer {
  const buf = Buffer.alloc(4);
  buf.writeUInt32LE(word >>> 0, 0);
  return buf;
}

function arm64MovzX15(imm16: number, hw = 0, is32Bit = false): Buffer {
  const sf = is32Bit ? 0 : 0x80000000;
  return arm64Insn((sf | 0x5280000f | ((hw & 3) << 21) | ((imm16 & 0xffff) << 5)) >>> 0);
}

function arm64MovkX15(imm16: number, hw = 0, is32Bit = false): Buffer {
  const sf = is32Bit ? 0 : 0x80000000;
  return arm64Insn((sf | 0x7280000f | ((hw & 3) << 21) | ((imm16 & 0xffff) << 5)) >>> 0);
}

function arm64Bl(insnRva: number, targetRva: number): Buffer {
  const deltaInsns = ((targetRva - insnRva) / 4) | 0;
  return arm64Insn((0x94000000 | (deltaInsns & 0x03ffffff)) >>> 0);
}

const ARM64_SUB_SP_X15_LSL4 = arm64Insn(0xcb2f73ff);
const ARM64_NOP = arm64Insn(0xd503201f);
const ARM64_RET = arm64Insn(0xd65f03c0);

describe("PE header and CodeView RSDS parsing", () => {
  it("extracts SizeOfStackReserve and normalized CodeView RSDS identity across debug entries", () => {
    const guidHex = "123456789abcdef01122334455667788";
    const pe = syntheticPeX64({
      sizeOfStackReserve: 8_388_608n,
      debugEntries: [
        {
          type: 16, // IMAGE_DEBUG_TYPE_REPRO
          data: Buffer.from("repro-hash"),
        },
        {
          type: 2, // IMAGE_DEBUG_TYPE_CODEVIEW with RVA fallback (PointerToRawData = 0)
          data: encodeCodeViewRsds({
            pdbPath: "D:\\build\\target\\release\\bibcode_desktop.pdb",
            guidHex,
            age: 0x1a,
          }),
          includePointerToRawData: false,
        },
      ],
      text: Buffer.from([0xc3]),
    });

    const parsed = parsePeImage(pe);
    expect(parsed.arch).toBe("x64");
    expect(parsed.machine).toBe(0x8664);
    expect(parsed.sizeOfStackReserve).toBe(8_388_608n);
    expect(parsed.codeView).toEqual({
      pdbName: "bibcode_desktop.pdb",
      guidHex: "123456789ABCDEF01122334455667788",
      age: 0x1a,
      debugId: "123456789ABCDEF011223344556677881a",
    });
  });

  it("extracts POSIX basename pdbName and custom reserve on ARM64", () => {
    const pe = syntheticPeArm64({
      sizeOfStackReserve: 1_048_576n,
      codeView: {
        pdbPath: "/ci/artifacts/bibcode_desktop.pdb",
        guidHex: "AABBCCDDEEFF00112233445566778899",
        age: 1,
      },
      text: ARM64_RET,
    });

    const parsed = parsePeImage(pe);
    expect(parsed.arch).toBe("arm64");
    expect(parsed.machine).toBe(0xaa64);
    expect(parsed.sizeOfStackReserve).toBe(1_048_576n);
    expect(parsed.codeView).toEqual({
      pdbName: "bibcode_desktop.pdb",
      guidHex: "AABBCCDDEEFF00112233445566778899",
      age: 1,
      debugId: "AABBCCDDEEFF001122334455667788991",
    });
  });

  it("returns undefined codeView when no RSDS directory is present and rejects corrupt PE headers", () => {
    const noDebug = parsePeImage(syntheticPeX64({ text: Buffer.from([0xc3]) }));
    expect(noDebug.codeView).toBeUndefined();

    expect(() => parsePeImage(Buffer.from("not-a-pe"))).toThrow(PeStackDecodeError);
    expect(() => parsePeImage(syntheticPeX64({ optionalMagic: 0x10b }))).toThrow(
      PeStackDecodeError,
    );
    expect(() => parsePeImage(syntheticPeX64({ machine: 0x014c }))).toThrow(PeStackDecodeError);
    expect(() =>
      parsePeImage(
        syntheticPeX64({
          text: Buffer.from([0xc3]),
          pdata: Buffer.alloc(10),
        }),
      ),
    ).toThrow(PeStackDecodeError);
  });
});

describe("x64 PE stack decoding", () => {
  it("decodes push, small alloc, large alloc, machframe, and zero-delta opcodes", () => {
    const xdata = packX64UnwindInfo({
      sizeOfProlog: 24,
      codes: [
        // alloc_large opInfo=1 (3 slots): 0x00020004 = 131_076 bytes
        unwindSlot(20, 1, 1),
        0x0004,
        0x0002,
        // alloc_large opInfo=0 (2 slots): 16 * 8 = 128 bytes
        unwindSlot(16, 1, 0),
        16,
        // alloc_small (opInfo=3 -> 4 * 8 = 32 bytes)
        unwindSlot(12, 2, 3),
        // save_xmm128 (2 slots, 0 delta)
        unwindSlot(10, 8, 6),
        4,
        // save_xmm128_far (3 slots, 0 delta)
        unwindSlot(9, 9, 7),
        0x10,
        0x00,
        // save_nonvol (2 slots, 0 delta)
        unwindSlot(8, 4, 3),
        2,
        // save_nonvol_far (3 slots, 0 delta)
        unwindSlot(7, 5, 6),
        0x20,
        0x00,
        // set_fpreg (1 slot, 0 delta)
        unwindSlot(6, 3, 0),
        // push_nonvol (8 bytes)
        unwindSlot(4, 0, 5),
        // push_machframe opInfo=1 (48 bytes) + opInfo=0 (40 bytes)
        unwindSlot(2, 10, 1),
        unwindSlot(1, 10, 0),
      ],
    });
    const pdata = packX64PdataEntry(
      SYNTHETIC_PE_TEXT_RVA,
      SYNTHETIC_PE_TEXT_RVA + 32,
      SYNTHETIC_PE_XDATA_RVA,
    );
    const image = parsePeImage(
      syntheticPeX64({
        text: Buffer.alloc(32, 0xc3),
        pdata,
        xdata,
      }),
    );

    const measurement = measurePeFunctionStackBytes(
      image,
      SYNTHETIC_PE_TEXT_RVA,
      "complex_x64_fn",
      new Set(),
    );
    expect(measurement.prologueSaveBytes).toBe(8 + 48 + 40);
    expect(measurement.fixedAllocBytes).toBe(131_076 + 128 + 32);
    expect(measurement.probedBytes).toBeUndefined();
    expect(measurement.totalBytes).toBe(8 + 48 + 40 + 131_076 + 128 + 32);
    expect(measurement.hasChkstkProbe).toBe(false);
  });

  it("handles v2 UWOP_EPILOG and UWOP_SPARE_CODE with zero delta and rejects them on v1", () => {
    const v2Xdata = packX64UnwindInfo({
      version: 2,
      sizeOfProlog: 8,
      codes: [
        unwindSlot(8, 6, 0), // UWOP_EPILOG (1 slot in v2)
        unwindSlot(6, 7, 0), // UWOP_SPARE_CODE (3 slots in v2)
        0,
        0,
        unwindSlot(4, 2, 1), // alloc_small = 16 bytes
      ],
    });
    const v1WithEpilog = packX64UnwindInfo({
      version: 1,
      sizeOfProlog: 8,
      codes: [unwindSlot(8, 6, 0)],
    });
    const v1WithSpare = packX64UnwindInfo({
      version: 1,
      sizeOfProlog: 8,
      codes: [unwindSlot(8, 7, 0), 0, 0],
    });

    const pdata = Buffer.concat([
      packX64PdataEntry(SYNTHETIC_PE_TEXT_RVA, SYNTHETIC_PE_TEXT_RVA + 16, SYNTHETIC_PE_XDATA_RVA),
      packX64PdataEntry(
        SYNTHETIC_PE_TEXT_RVA + 16,
        SYNTHETIC_PE_TEXT_RVA + 32,
        SYNTHETIC_PE_XDATA_RVA + v2Xdata.length,
      ),
      packX64PdataEntry(
        SYNTHETIC_PE_TEXT_RVA + 32,
        SYNTHETIC_PE_TEXT_RVA + 48,
        SYNTHETIC_PE_XDATA_RVA + v2Xdata.length + v1WithEpilog.length,
      ),
    ]);
    const image = parsePeImage(
      syntheticPeX64({
        text: Buffer.alloc(48, 0xc3),
        pdata,
        xdata: Buffer.concat([v2Xdata, v1WithEpilog, v1WithSpare]),
      }),
    );

    const v2Measured = measurePeFunctionStackBytes(
      image,
      SYNTHETIC_PE_TEXT_RVA,
      "v2_fn",
      new Set(),
    );
    expect(v2Measured.totalBytes).toBe(16);
    expect(() =>
      measurePeFunctionStackBytes(image, SYNTHETIC_PE_TEXT_RVA + 16, "v1_epilog", new Set()),
    ).toThrow(PeStackDecodeError);
    expect(() =>
      measurePeFunctionStackBytes(image, SYNTHETIC_PE_TEXT_RVA + 32, "v1_spare", new Set()),
    ).toThrow(PeStackDecodeError);
  });

  it("walks UNW_FLAG_CHAININFO and RUNTIME_FUNCTION_INDIRECT and rejects cycles, bad versions, and unknown opcodes", () => {
    const parentInfo = packX64UnwindInfo({
      sizeOfProlog: 4,
      codes: [unwindSlot(2, 0, 3), unwindSlot(4, 2, 1)], // push 8 + alloc 16 = 24
    });
    const parentOffset = 0;
    const indirectEntryOffset = parentInfo.length;
    const indirectRuntimeFn = packX64PdataEntry(
      SYNTHETIC_PE_TEXT_RVA,
      SYNTHETIC_PE_TEXT_RVA + 16,
      SYNTHETIC_PE_XDATA_RVA + parentOffset,
    );
    const childInfo = packX64UnwindInfo({
      flags: 0x04,
      sizeOfProlog: 4,
      codes: [unwindSlot(4, 0, 5)], // push 8
      trailer: packX64PdataEntry(
        SYNTHETIC_PE_TEXT_RVA,
        SYNTHETIC_PE_TEXT_RVA + 16,
        SYNTHETIC_PE_XDATA_RVA + parentOffset,
      ),
    });
    const childOffset = indirectEntryOffset + indirectRuntimeFn.length;

    const cycleOffsetA = childOffset + childInfo.length;
    const cycleInfoSize = 4 + 2 + 12; // 1 slot (padded to 2) -> 2 bytes codes? Wait: trailer is 12 bytes
    const cycleOffsetB =
      cycleOffsetA +
      packX64UnwindInfo({
        flags: 0x04,
        sizeOfProlog: 0,
        codes: [],
        trailer: Buffer.alloc(12),
      }).length;
    const cycleA = packX64UnwindInfo({
      flags: 0x04,
      sizeOfProlog: 0,
      codes: [],
      trailer: packX64PdataEntry(
        SYNTHETIC_PE_TEXT_RVA + 16,
        SYNTHETIC_PE_TEXT_RVA + 32,
        SYNTHETIC_PE_XDATA_RVA + cycleOffsetB,
      ),
    });
    const cycleB = packX64UnwindInfo({
      flags: 0x04,
      sizeOfProlog: 0,
      codes: [],
      trailer: packX64PdataEntry(
        SYNTHETIC_PE_TEXT_RVA + 16,
        SYNTHETIC_PE_TEXT_RVA + 32,
        SYNTHETIC_PE_XDATA_RVA + cycleOffsetA,
      ),
    });
    expect(cycleOffsetB).toBe(cycleOffsetA + cycleA.length);
    void cycleInfoSize;

    const badVersionOffset = cycleOffsetB + cycleB.length;
    const badVersion = packX64UnwindInfo({ version: 3, sizeOfProlog: 0, codes: [] });
    const badOpcodeOffset = badVersionOffset + badVersion.length;
    const badOpcode = packX64UnwindInfo({
      sizeOfProlog: 4,
      codes: [unwindSlot(2, 11, 0)],
    });

    const pdata = Buffer.concat([
      packX64PdataEntry(
        SYNTHETIC_PE_TEXT_RVA,
        SYNTHETIC_PE_TEXT_RVA + 16,
        SYNTHETIC_PE_XDATA_RVA + childOffset,
      ),
      packX64PdataEntry(
        SYNTHETIC_PE_TEXT_RVA + 16,
        SYNTHETIC_PE_TEXT_RVA + 32,
        SYNTHETIC_PE_XDATA_RVA + cycleOffsetA,
      ),
      packX64PdataEntry(
        SYNTHETIC_PE_TEXT_RVA + 32,
        SYNTHETIC_PE_TEXT_RVA + 48,
        SYNTHETIC_PE_XDATA_RVA + badVersionOffset,
      ),
      packX64PdataEntry(
        SYNTHETIC_PE_TEXT_RVA + 48,
        SYNTHETIC_PE_TEXT_RVA + 64,
        SYNTHETIC_PE_XDATA_RVA + badOpcodeOffset,
      ),
      packX64PdataEntry(
        SYNTHETIC_PE_TEXT_RVA + 64,
        SYNTHETIC_PE_TEXT_RVA + 80,
        (SYNTHETIC_PE_XDATA_RVA + indirectEntryOffset) | 1,
      ),
    ]);

    const image = parsePeImage(
      syntheticPeX64({
        text: Buffer.alloc(80, 0xc3),
        pdata,
        xdata: Buffer.concat([
          parentInfo,
          indirectRuntimeFn,
          childInfo,
          cycleA,
          cycleB,
          badVersion,
          badOpcode,
        ]),
      }),
    );

    const chained = measurePeFunctionStackBytes(
      image,
      SYNTHETIC_PE_TEXT_RVA,
      "chained_fn",
      new Set(),
    );
    expect(chained.prologueSaveBytes).toBe(16);
    expect(chained.fixedAllocBytes).toBe(16);
    expect(chained.totalBytes).toBe(32);

    const indirect = measurePeFunctionStackBytes(
      image,
      SYNTHETIC_PE_TEXT_RVA + 64,
      "indirect_fn",
      new Set(),
    );
    expect(indirect.totalBytes).toBe(24);

    expect(() =>
      measurePeFunctionStackBytes(image, SYNTHETIC_PE_TEXT_RVA + 16, "cycle_fn", new Set()),
    ).toThrow(PeStackDecodeError);
    expect(() =>
      measurePeFunctionStackBytes(image, SYNTHETIC_PE_TEXT_RVA + 32, "bad_ver_fn", new Set()),
    ).toThrow(PeStackDecodeError);
    expect(() =>
      measurePeFunctionStackBytes(image, SYNTHETIC_PE_TEXT_RVA + 48, "bad_op_fn", new Set()),
    ).toThrow(PeStackDecodeError);
    expect(() =>
      measurePeFunctionStackBytes(image, SYNTHETIC_PE_TEXT_RVA + 0x500, "missing_fn", new Set()),
    ).toThrow(PeStackDecodeError);
  });

  it("accounts x64 __chkstk exact-once for LLVM (48 29 C4) and MSVC (48 2B E0) and rejects push+alloc vs probe boundary mismatches", () => {
    const chkstkRva = SYNTHETIC_PE_TEXT_RVA;
    const chkstkStub = Buffer.from([0xc3]); // 1 byte

    // fn1: 16 push + 262_128 alloc, mov eax 262_128 + call __chkstk + sub rsp, rax (48 29 C4) -> PASS = 262_144
    const fn1Rva = chkstkRva + 16;
    const fn1Prolog = Buffer.concat([
      Buffer.from([0x55, 0x53]), // push rbp; push rbx (2 bytes -> 16 bytes pushed)
      x64MovEaxImm32(262_128),
      x64CallRel32(fn1Rva + 2 + 5, chkstkRva),
      Buffer.from([0x48, 0x29, 0xc4]), // sub rsp, rax (LLVM)
    ]);

    // fn2 (MSVC): 8 push + 8192 alloc, mov rax imm32 (48 C7 C0) + call __chkstk + sub rsp, rax (48 2B E0) -> PASS = 8200
    const fn2Rva = fn1Rva + 32;
    const fn2Prolog = Buffer.concat([
      Buffer.from([0x53]),
      x64MovRaxImm32(8_192),
      x64CallRel32(fn2Rva + 1 + 7, chkstkRva),
      Buffer.from([0x48, 0x2b, 0xe0]), // sub rsp, rax (MSVC)
    ]);

    // fn3: movabs rax, imm64 (48 B8) -> 4096 alloc + probe 4096 -> PASS = 4096
    const fn3Rva = fn2Rva + 32;
    const fn3Prolog = Buffer.concat([
      x64MovAbsRaxImm64(4_096n),
      x64CallRel32(fn3Rva + 10, chkstkRva),
      Buffer.from([0x48, 0x29, 0xc4]),
    ]);

    // fnBadBoundary: 16 push + 262_128 alloc = 262_144 total, BUT probe says 262_144 (pushes+alloc mistake) -> FAIL
    const fnBadBoundaryRva = fn3Rva + 32;
    const fnBadBoundaryProlog = Buffer.concat([
      Buffer.from([0x55, 0x53]),
      x64MovEaxImm32(262_144),
      x64CallRel32(fnBadBoundaryRva + 2 + 5, chkstkRva),
      Buffer.from([0x48, 0x29, 0xc4]),
    ]);

    // fnNoSub: call __chkstk without following sub rsp, rax -> FAIL
    const fnNoSubRva = fnBadBoundaryRva + 32;
    const fnNoSubProlog = Buffer.concat([
      x64MovEaxImm32(8_192),
      x64CallRel32(fnNoSubRva + 5, chkstkRva),
      Buffer.from([0x90, 0x90, 0xc3]),
    ]);

    // fnUnresolvedRax: call __chkstk without mov eax/rax, imm -> FAIL
    const fnUnresolvedRaxRva = fnNoSubRva + 32;
    const fnUnresolvedRaxProlog = Buffer.concat([
      Buffer.from([0x48, 0x89, 0xc8]), // mov rax, rcx
      x64CallRel32(fnUnresolvedRaxRva + 3, chkstkRva),
      Buffer.from([0x48, 0x29, 0xc4]),
    ]);

    // fnProbeOutsideProlog: alloc 16 in SizeOfProlog=4, followed by spurious call __chkstk past SizeOfProlog -> ignored = 16
    const fnOutsideRva = fnUnresolvedRaxRva + 32;
    const fnOutsideCode = Buffer.concat([
      Buffer.from([0x48, 0x83, 0xec, 0x10]), // sub rsp, 16 (4 bytes = SizeOfProlog)
      x64MovEaxImm32(9_999),
      x64CallRel32(fnOutsideRva + 4 + 5, chkstkRva),
      Buffer.from([0x48, 0x29, 0xc4]),
    ]);

    const text = Buffer.alloc(fnOutsideRva - chkstkRva + 32, 0xc3);
    chkstkStub.copy(text, 0);
    fn1Prolog.copy(text, fn1Rva - chkstkRva);
    fn2Prolog.copy(text, fn2Rva - chkstkRva);
    fn3Prolog.copy(text, fn3Rva - chkstkRva);
    fnBadBoundaryProlog.copy(text, fnBadBoundaryRva - chkstkRva);
    fnNoSubProlog.copy(text, fnNoSubRva - chkstkRva);
    fnUnresolvedRaxProlog.copy(text, fnUnresolvedRaxRva - chkstkRva);
    fnOutsideCode.copy(text, fnOutsideRva - chkstkRva);

    const ui1 = packX64UnwindInfo({
      sizeOfProlog: fn1Prolog.length,
      codes: [
        unwindSlot(fn1Prolog.length, 1, 0),
        262_128 / 8,
        unwindSlot(2, 0, 3),
        unwindSlot(1, 0, 5),
      ],
    });
    const ui2 = packX64UnwindInfo({
      sizeOfProlog: fn2Prolog.length,
      codes: [unwindSlot(fn2Prolog.length, 1, 0), 8_192 / 8, unwindSlot(1, 0, 3)],
    });
    const ui3 = packX64UnwindInfo({
      sizeOfProlog: fn3Prolog.length,
      codes: [unwindSlot(fn3Prolog.length, 1, 0), 4_096 / 8],
    });
    const uiNoSub = packX64UnwindInfo({
      sizeOfProlog: fnNoSubProlog.length,
      codes: [unwindSlot(fnNoSubProlog.length, 1, 0), 8_192 / 8],
    });
    const uiUnresolved = packX64UnwindInfo({
      sizeOfProlog: fnUnresolvedRaxProlog.length,
      codes: [unwindSlot(fnUnresolvedRaxProlog.length, 1, 0), 8_192 / 8],
    });
    const uiOutside = packX64UnwindInfo({
      sizeOfProlog: 4,
      codes: [unwindSlot(4, 2, 1)], // alloc_small 16 bytes
    });

    const xdataBlocks = [ui1, ui2, ui3, uiNoSub, uiUnresolved, uiOutside];
    const xdataOffsets: number[] = [];
    let cursor = 0;
    for (const block of xdataBlocks) {
      xdataOffsets.push(SYNTHETIC_PE_XDATA_RVA + cursor);
      cursor += block.length;
    }

    const pdata = Buffer.concat([
      packX64PdataEntry(fn1Rva, fn1Rva + 32, xdataOffsets[0]!),
      packX64PdataEntry(fn2Rva, fn2Rva + 32, xdataOffsets[1]!),
      packX64PdataEntry(fn3Rva, fn3Rva + 32, xdataOffsets[2]!),
      packX64PdataEntry(fnBadBoundaryRva, fnBadBoundaryRva + 32, xdataOffsets[0]!),
      packX64PdataEntry(fnNoSubRva, fnNoSubRva + 32, xdataOffsets[3]!),
      packX64PdataEntry(fnUnresolvedRaxRva, fnUnresolvedRaxRva + 32, xdataOffsets[4]!),
      packX64PdataEntry(fnOutsideRva, fnOutsideRva + 32, xdataOffsets[5]!),
    ]);

    const image = parsePeImage(
      syntheticPeX64({
        text,
        pdata,
        xdata: Buffer.concat(xdataBlocks),
      }),
    );
    const chkstkSet = new Set([chkstkRva]);

    const m1 = measurePeFunctionStackBytes(image, fn1Rva, "fn_llvm_probe", chkstkSet);
    expect(m1.prologueSaveBytes).toBe(16);
    expect(m1.fixedAllocBytes).toBe(262_128);
    expect(m1.probedBytes).toBe(262_128);
    expect(m1.totalBytes).toBe(262_144);
    expect(m1.hasChkstkProbe).toBe(true);

    const m2 = measurePeFunctionStackBytes(image, fn2Rva, "fn_msvc_probe", chkstkSet);
    expect(m2.totalBytes).toBe(8_200);
    expect(m2.probedBytes).toBe(8_192);

    const m3 = measurePeFunctionStackBytes(image, fn3Rva, "fn_movabs_probe", chkstkSet);
    expect(m3.totalBytes).toBe(4_096);

    const mOutside = measurePeFunctionStackBytes(
      image,
      fnOutsideRva,
      "fn_outside_prolog",
      chkstkSet,
    );
    expect(mOutside.totalBytes).toBe(16);
    expect(mOutside.hasChkstkProbe).toBe(false);

    expect(() =>
      measurePeFunctionStackBytes(image, fnBadBoundaryRva, "fn_bad_boundary", chkstkSet),
    ).toThrow(PeStackDecodeError);
    expect(() => measurePeFunctionStackBytes(image, fnNoSubRva, "fn_no_sub", chkstkSet)).toThrow(
      PeStackDecodeError,
    );
    expect(() =>
      measurePeFunctionStackBytes(image, fnUnresolvedRaxRva, "fn_unresolved_rax", chkstkSet),
    ).toThrow(PeStackDecodeError);

    // Empty chkstkRvas must still detect x64 call rel32; sub rsp, rax probes and fail closed on unresolved RAX
    const m1NoSym = measurePeFunctionStackBytes(image, fn1Rva, "fn_llvm_probe_no_sym", new Set());
    expect(m1NoSym.probedBytes).toBe(262_128);
    expect(m1NoSym.totalBytes).toBe(262_144);
    expect(m1NoSym.hasChkstkProbe).toBe(true);

    const m2NoSym = measurePeFunctionStackBytes(image, fn2Rva, "fn_msvc_probe_no_sym", new Set());
    expect(m2NoSym.probedBytes).toBe(8_192);
    expect(m2NoSym.totalBytes).toBe(8_200);
    expect(m2NoSym.hasChkstkProbe).toBe(true);

    expect(() =>
      measurePeFunctionStackBytes(image, fnUnresolvedRaxRva, "fn_unresolved_no_sym", new Set()),
    ).toThrow(PeStackDecodeError);
  });

  it("fails closed when indirect or unmatched sub rsp, rax appears inside x64 SizeOfProlog", () => {
    const fnIndirectR11Rva = SYNTHETIC_PE_TEXT_RVA;
    // mov eax, 300000; call r11 (41 ff d3); sub rsp, rax (48 29 c4); ret
    const fnIndirectR11Prolog = Buffer.concat([
      x64MovEaxImm32(300_000),
      Buffer.from([0x41, 0xff, 0xd3]),
      Buffer.from([0x48, 0x29, 0xc4]),
    ]);

    const fnIndirectRaxMsvcRva = SYNTHETIC_PE_TEXT_RVA + 0x20;
    // mov eax, 300000; call rax (ff d0); sub rsp, rax (48 2b e0)
    const fnIndirectRaxMsvcProlog = Buffer.concat([
      x64MovEaxImm32(300_000),
      Buffer.from([0xff, 0xd0]),
      Buffer.from([0x48, 0x2b, 0xe0]),
    ]);

    const fnBareSubRva = SYNTHETIC_PE_TEXT_RVA + 0x40;
    // sub rsp, rax (48 29 c4) in a 3-byte prolog
    const fnBareSubProlog = Buffer.from([0x48, 0x29, 0xc4]);

    const text = Buffer.alloc(0x60, 0xc3);
    fnIndirectR11Prolog.copy(text, fnIndirectR11Rva - SYNTHETIC_PE_TEXT_RVA);
    fnIndirectRaxMsvcProlog.copy(text, fnIndirectRaxMsvcRva - SYNTHETIC_PE_TEXT_RVA);
    fnBareSubProlog.copy(text, fnBareSubRva - SYNTHETIC_PE_TEXT_RVA);

    const ui1 = packX64UnwindInfo({
      sizeOfProlog: fnIndirectR11Prolog.length,
      codes: [unwindSlot(fnIndirectR11Prolog.length, 1, 0), 8_192 / 8],
    });
    const ui2 = packX64UnwindInfo({
      sizeOfProlog: fnIndirectRaxMsvcProlog.length,
      codes: [unwindSlot(fnIndirectRaxMsvcProlog.length, 1, 0), 8_192 / 8],
    });
    const ui3 = packX64UnwindInfo({
      sizeOfProlog: fnBareSubProlog.length,
      codes: [unwindSlot(fnBareSubProlog.length, 1, 0), 8_192 / 8],
    });

    const pdata = Buffer.concat([
      packX64PdataEntry(fnIndirectR11Rva, fnIndirectR11Rva + 32, SYNTHETIC_PE_XDATA_RVA),
      packX64PdataEntry(
        fnIndirectRaxMsvcRva,
        fnIndirectRaxMsvcRva + 32,
        SYNTHETIC_PE_XDATA_RVA + ui1.length,
      ),
      packX64PdataEntry(
        fnBareSubRva,
        fnBareSubRva + 32,
        SYNTHETIC_PE_XDATA_RVA + ui1.length + ui2.length,
      ),
    ]);

    const image = parsePeImage(
      syntheticPeX64({
        text,
        pdata,
        xdata: Buffer.concat([ui1, ui2, ui3]),
      }),
    );

    for (const [rva, name] of [
      [fnIndirectR11Rva, "fn_indirect_r11_chkstk"],
      [fnIndirectRaxMsvcRva, "fn_indirect_rax_msvc_chkstk"],
      [fnBareSubRva, "fn_bare_sub_rsp_rax"],
    ] as const) {
      expect(() => measurePeFunctionStackBytes(image, rva, name, new Set())).toThrow(
        PeStackDecodeError,
      );
      try {
        measurePeFunctionStackBytes(image, rva, name, new Set());
      } catch (error) {
        expect(error).toBeInstanceOf(PeStackDecodeError);
        expect((error as PeStackDecodeError).code).toBe("UNRESOLVED_CHKSTK_PROBE");
      }
    }
  });

  it("decodes x64 prologues at instruction boundaries so immediate bytes 48 29 c4 are not misread as sub rsp, rax, and rejects invalid opcodes", () => {
    const fnMovEdxRva = SYNTHETIC_PE_TEXT_RVA;
    // ba 48 29 c4 00 48 83 ec 28 -> mov edx, 0x00c42948 (5B); sub rsp, 40 (4B); ret (1B)
    const fnMovEdxCode = Buffer.from([0xba, 0x48, 0x29, 0xc4, 0x00, 0x48, 0x83, 0xec, 0x28, 0xc3]);

    const fnBadOpRva = SYNTHETIC_PE_TEXT_RVA + 0x20;
    // 0x06 (PUSH ES) is invalid in 64-bit mode
    const fnBadOpCode = Buffer.from([0x06, 0x48, 0x83, 0xec, 0x28, 0xc3]);

    const text = Buffer.alloc(0x40, 0x90);
    fnMovEdxCode.copy(text, 0);
    fnBadOpCode.copy(text, 0x20);

    const uiMovEdx = packX64UnwindInfo({
      sizeOfProlog: 9,
      codes: [unwindSlot(9, 2, 4)], // alloc_small (4+1)*8 = 40 bytes
    });
    const uiBadOp = packX64UnwindInfo({
      sizeOfProlog: 5,
      codes: [unwindSlot(5, 2, 4)],
    });

    const pdata = Buffer.concat([
      packX64PdataEntry(fnMovEdxRva, fnMovEdxRva + 16, SYNTHETIC_PE_XDATA_RVA),
      packX64PdataEntry(fnBadOpRva, fnBadOpRva + 16, SYNTHETIC_PE_XDATA_RVA + uiMovEdx.length),
    ]);

    const image = parsePeImage(
      syntheticPeX64({
        text,
        pdata,
        xdata: Buffer.concat([uiMovEdx, uiBadOp]),
      }),
    );

    const measured = measurePeFunctionStackBytes(image, fnMovEdxRva, "mov_edx_prolog", new Set());
    expect(measured.fixedAllocBytes).toBe(40);
    expect(measured.totalBytes).toBe(40);
    expect(measured.hasChkstkProbe).toBe(false);

    expect(() =>
      measurePeFunctionStackBytes(image, fnBadOpRva, "invalid_prolog_opcode", new Set()),
    ).toThrow(PeStackDecodeError);
    try {
      measurePeFunctionStackBytes(image, fnBadOpRva, "invalid_prolog_opcode", new Set());
    } catch (error) {
      expect(error).toBeInstanceOf(PeStackDecodeError);
      expect((error as PeStackDecodeError).code).toBe("UNSUPPORTED_X64_PROLOG_OPCODE");
    }
  });

  it("decodes x64 0x0f SSE2, VEX2/VEX3, moffs, enter, x87, and string ops and verifies frameless leaves fail-closed", () => {
    const ops = Buffer.from([
      0x66,
      0x0f,
      0xd6,
      0xc0, // movq xmm0, xmm0 (4B)
      0xc5,
      0xf8,
      0x77, // vzeroupper (3B, no ModRM)
      0xc5,
      0xf9,
      0xc2,
      0xc1,
      0x00, // vcmpeqpd xmm0, xmm0, xmm1 (5B)
      0xc4,
      0xe3,
      0x7d,
      0x04,
      0xc1,
      0x00, // vpermilps ymm0, ymm1, 0 (6B, map3 imm8)
      0xc4,
      0xe2,
      0x7d,
      0x18,
      0x00, // vbroadcastss ymm0, [rax] (5B, map2)
      0x48,
      0xa1,
      1,
      2,
      3,
      4,
      5,
      6,
      7,
      8, // movabs rax, moffs64 (10B)
      0x67,
      0xa1,
      1,
      2,
      3,
      4, // mov eax, moffs32 (6B)
      0xc8,
      0x10,
      0x00,
      0x00, // enter 16, 0 (4B)
      0xdd,
      0xd8, // fstp st(0) (2B)
      0xa4, // movsb (1B)
      0xc3, // ret (1B)
    ]);
    let pos = 0;
    const lengths: number[] = [];
    while (pos < ops.length) {
      const dec = decodeX64Instruction(ops, pos);
      expect(dec.ok).toBe(true);
      if (!dec.ok) break;
      lengths.push(dec.nextPos - pos);
      pos = dec.nextPos;
    }
    expect(lengths).toEqual([4, 3, 5, 6, 5, 10, 6, 4, 2, 1, 1]);
    expect(decodeX64Instruction(Buffer.from([0x82]), 0).ok).toBe(false);
    expect(decodeX64Instruction(Buffer.from([0x0f, 0x04]), 0).ok).toBe(false);

    // Frameless leaf checks on x64 and ARM64
    const x64Text = Buffer.alloc(0x80, 0x90);
    Buffer.from([0x33, 0xc0, 0xc3]).copy(x64Text, 0); // xor eax, eax; ret
    Buffer.from([0x48, 0x83, 0xec, 0x08, 0xc3]).copy(x64Text, 0x20); // sub rsp, 8; ret
    Buffer.from([0xe8, 0x00, 0x00, 0x00, 0x00, 0xc3]).copy(x64Text, 0x40); // call; ret
    Buffer.alloc(16, 0x00).copy(x64Text, 0x60); // zero buffer (no ret)
    const x64Img = parsePeImage(syntheticPeX64({ text: x64Text }));
    expect(isVerifiedFramelessLeaf(x64Img, SYNTHETIC_PE_TEXT_RVA, 16)).toBe(true);
    expect(isVerifiedFramelessLeaf(x64Img, SYNTHETIC_PE_TEXT_RVA + 0x20, 16)).toBe(false);
    expect(isVerifiedFramelessLeaf(x64Img, SYNTHETIC_PE_TEXT_RVA + 0x40, 16)).toBe(false);
    expect(isVerifiedFramelessLeaf(x64Img, SYNTHETIC_PE_TEXT_RVA + 0x60, 16)).toBe(false);

    const armText = Buffer.alloc(0x80, 0);
    for (let i = 0; i < armText.length; i += 4) {
      ARM64_NOP.copy(armText, i);
    }
    Buffer.concat([arm64Insn(0x52800000), ARM64_RET]).copy(armText, 0); // mov w0, #0; ret
    Buffer.concat([arm64Insn(0xa9bf7bfd), ARM64_RET]).copy(armText, 0x20); // stp x29, x30, [sp, #-16]!; ret
    Buffer.concat([arm64Bl(SYNTHETIC_PE_TEXT_RVA + 0x40, SYNTHETIC_PE_TEXT_RVA), ARM64_RET]).copy(
      armText,
      0x40,
    );
    Buffer.alloc(16, 0).copy(armText, 0x60); // zero buffer (udf)
    const armImg = parsePeImage(syntheticPeArm64({ text: armText }));
    expect(isVerifiedFramelessLeaf(armImg, SYNTHETIC_PE_TEXT_RVA, 16)).toBe(true);
    expect(isVerifiedFramelessLeaf(armImg, SYNTHETIC_PE_TEXT_RVA + 0x20, 16)).toBe(false);
    expect(isVerifiedFramelessLeaf(armImg, SYNTHETIC_PE_TEXT_RVA + 0x40, 16)).toBe(false);
    expect(isVerifiedFramelessLeaf(armImg, SYNTHETIC_PE_TEXT_RVA + 0x60, 16)).toBe(false);
  });

  it("treats ud2 (0x0f 0x0b) and __fastfail int 0x29 (0xcd 0x29) as non-RSP-modifying in frameless leaves while rejecting int 0x80", () => {
    const ud2 = decodeX64Instruction(Buffer.from([0x0f, 0x0b]), 0);
    expect(ud2).toMatchObject({ ok: true, nextPos: 2, modifiesRsp: false });

    const fastfail = decodeX64Instruction(Buffer.from([0xcd, 0x29]), 0);
    expect(fastfail).toMatchObject({ ok: true, nextPos: 2, modifiesRsp: false });

    const int80 = decodeX64Instruction(Buffer.from([0xcd, 0x80]), 0);
    expect(int80).toMatchObject({ ok: true, nextPos: 2, modifiesRsp: true });

    expect(decodeX64Instruction(Buffer.from([0xcd]), 0).ok).toBe(false);

    const text = Buffer.alloc(0x80, 0x90);
    // Arc::clone-style frameless leaf with overflow check jumping/falling to ud2 (0x0f 0x0b)
    const arcCloneUd2 = Buffer.from([
      0x48,
      0x8b,
      0x02, // mov rax, [rdx]
      0xf0,
      0x48,
      0xff,
      0x00, // lock inc qword ptr [rax]
      0x7e,
      0x01, // jle +1
      0xc3, // ret
      0x0f,
      0x0b, // ud2
    ]);
    arcCloneUd2.copy(text, 0);

    // Frameless leaf with __fastfail int 0x29 trap
    const fastfailLeaf = Buffer.from([
      0x48,
      0x8b,
      0x02, // mov rax, [rdx]
      0x7e,
      0x01, // jle +1
      0xc3, // ret
      0xcd,
      0x29, // int 0x29
    ]);
    fastfailLeaf.copy(text, 0x20);

    // Frameless leaf with generic software interrupt int 0x80 must still fail closed
    const int80Leaf = Buffer.from([
      0x33,
      0xc0, // xor eax, eax
      0xcd,
      0x80, // int 0x80
      0xc3, // ret
    ]);
    int80Leaf.copy(text, 0x40);

    const img = parsePeImage(syntheticPeX64({ text }));
    expect(isVerifiedFramelessLeaf(img, SYNTHETIC_PE_TEXT_RVA, arcCloneUd2.length)).toBe(true);
    expect(isVerifiedFramelessLeaf(img, SYNTHETIC_PE_TEXT_RVA + 0x20, fastfailLeaf.length)).toBe(
      true,
    );
    expect(isVerifiedFramelessLeaf(img, SYNTHETIC_PE_TEXT_RVA + 0x40, int80Leaf.length)).toBe(
      false,
    );
  });

  it("resolves straight-line x64 and ARM64 tail-call thunks and rejects SP-modifying, branching, multi-jump, internal, or trapping thunks", () => {
    const x64TargetRva = SYNTHETIC_PE_TEXT_RVA + 0x400;
    const x64Text = Buffer.alloc(0x420, 0x90);
    const writeJmpRel32 = (buf: Buffer, atOff: number, fromRva: number, toRva: number): void => {
      buf.writeUInt8(0xe9, atOff);
      buf.writeInt32LE((toRva - (fromRva + 5)) | 0, atOff + 1);
    };

    // +0x00: 5-byte jmp rel32
    writeJmpRel32(x64Text, 0x00, SYNTHETIC_PE_TEXT_RVA, x64TargetRva);
    // +0x20: straight-line non-SP setup + jmp rel32 (13 bytes)
    Buffer.from([0x4c, 0x8d, 0x0d, 0x10, 0x00, 0x00, 0x00, 0x45, 0x31, 0xc0]).copy(x64Text, 0x20);
    writeJmpRel32(x64Text, 0x2a, SYNTHETIC_PE_TEXT_RVA + 0x2a, x64TargetRva);
    // +0x40: short jmp rel8 external
    const rel8Target = SYNTHETIC_PE_TEXT_RVA + 0x60;
    x64Text.writeUInt8(0xeb, 0x40);
    x64Text.writeInt8(rel8Target - (SYNTHETIC_PE_TEXT_RVA + 0x42), 0x41);
    // +0x60: jmp rel32 + trailing int3 + nop padding
    writeJmpRel32(x64Text, 0x60, SYNTHETIC_PE_TEXT_RVA + 0x60, x64TargetRva);
    Buffer.from([0xcc, 0xcc, 0x90]).copy(x64Text, 0x65);
    // +0x80: conditional branch 0x74 + jmp rel32 -> reject
    x64Text.writeUInt8(0x74, 0x80);
    x64Text.writeUInt8(0x02, 0x81);
    writeJmpRel32(x64Text, 0x82, SYNTHETIC_PE_TEXT_RVA + 0x82, x64TargetRva);
    // +0xa0: near conditional branch 0x0f 0x84 + jmp rel32 -> reject
    Buffer.from([0x0f, 0x84, 0x02, 0x00, 0x00, 0x00]).copy(x64Text, 0xa0);
    writeJmpRel32(x64Text, 0xa6, SYNTHETIC_PE_TEXT_RVA + 0xa6, x64TargetRva);
    // +0xc0: sub rsp, 8 + jmp rel32 -> reject
    Buffer.from([0x48, 0x83, 0xec, 0x08]).copy(x64Text, 0xc0);
    writeJmpRel32(x64Text, 0xc4, SYNTHETIC_PE_TEXT_RVA + 0xc4, x64TargetRva);
    // +0xe0: call rel32 + jmp rel32 -> reject
    x64CallRel32(SYNTHETIC_PE_TEXT_RVA + 0xe0, x64TargetRva).copy(x64Text, 0xe0);
    writeJmpRel32(x64Text, 0xe5, SYNTHETIC_PE_TEXT_RVA + 0xe5, x64TargetRva);
    // +0x100: indirect jmp rax -> reject
    Buffer.from([0xff, 0xe0]).copy(x64Text, 0x100);
    // +0x120: xor eax, eax; ret -> reject (0 targets)
    Buffer.from([0x33, 0xc0, 0xc3]).copy(x64Text, 0x120);
    // +0x140: internal jmp rel8 + ret -> reject
    Buffer.from([0xeb, 0x00, 0xc3]).copy(x64Text, 0x140);
    // +0x160: two jumps -> reject
    writeJmpRel32(x64Text, 0x160, SYNTHETIC_PE_TEXT_RVA + 0x160, x64TargetRva);
    writeJmpRel32(x64Text, 0x165, SYNTHETIC_PE_TEXT_RVA + 0x165, x64TargetRva);
    // +0x180: jmp rel32 + trailing non-nop/int3 instruction -> reject
    writeJmpRel32(x64Text, 0x180, SYNTHETIC_PE_TEXT_RVA + 0x180, x64TargetRva);
    Buffer.from([0x33, 0xc0]).copy(x64Text, 0x185);
    // +0x1a0: int3 before jmp rel32 -> reject
    x64Text.writeUInt8(0xcc, 0x1a0);
    writeJmpRel32(x64Text, 0x1a1, SYNTHETIC_PE_TEXT_RVA + 0x1a1, x64TargetRva);
    // +0x400: target ret
    x64Text.writeUInt8(0xc3, 0x400);

    const x64Img = parsePeImage(syntheticPeX64({ text: x64Text }));
    expect(resolveVerifiedFramelessTailThunkTarget(x64Img, SYNTHETIC_PE_TEXT_RVA, 5)).toBe(
      x64TargetRva,
    );
    expect(resolveVerifiedFramelessTailThunkTarget(x64Img, SYNTHETIC_PE_TEXT_RVA + 0x20, 15)).toBe(
      x64TargetRva,
    );
    expect(resolveVerifiedFramelessTailThunkTarget(x64Img, SYNTHETIC_PE_TEXT_RVA + 0x40, 2)).toBe(
      rel8Target,
    );
    expect(resolveVerifiedFramelessTailThunkTarget(x64Img, SYNTHETIC_PE_TEXT_RVA + 0x60, 8)).toBe(
      x64TargetRva,
    );
    expect(
      resolveVerifiedFramelessTailThunkTarget(x64Img, SYNTHETIC_PE_TEXT_RVA + 0x80, 7),
    ).toBeUndefined();
    expect(
      resolveVerifiedFramelessTailThunkTarget(x64Img, SYNTHETIC_PE_TEXT_RVA + 0xa0, 11),
    ).toBeUndefined();
    expect(
      resolveVerifiedFramelessTailThunkTarget(x64Img, SYNTHETIC_PE_TEXT_RVA + 0xc0, 9),
    ).toBeUndefined();
    expect(
      resolveVerifiedFramelessTailThunkTarget(x64Img, SYNTHETIC_PE_TEXT_RVA + 0xe0, 10),
    ).toBeUndefined();
    expect(
      resolveVerifiedFramelessTailThunkTarget(x64Img, SYNTHETIC_PE_TEXT_RVA + 0x100, 2),
    ).toBeUndefined();
    expect(
      resolveVerifiedFramelessTailThunkTarget(x64Img, SYNTHETIC_PE_TEXT_RVA + 0x120, 3),
    ).toBeUndefined();
    expect(
      resolveVerifiedFramelessTailThunkTarget(x64Img, SYNTHETIC_PE_TEXT_RVA + 0x140, 3),
    ).toBeUndefined();
    expect(
      resolveVerifiedFramelessTailThunkTarget(x64Img, SYNTHETIC_PE_TEXT_RVA + 0x160, 10),
    ).toBeUndefined();
    expect(
      resolveVerifiedFramelessTailThunkTarget(x64Img, SYNTHETIC_PE_TEXT_RVA + 0x180, 7),
    ).toBeUndefined();
    expect(
      resolveVerifiedFramelessTailThunkTarget(x64Img, SYNTHETIC_PE_TEXT_RVA + 0x1a0, 6),
    ).toBeUndefined();
    expect(
      resolveVerifiedFramelessTailThunkTarget(x64Img, SYNTHETIC_PE_TEXT_RVA, 0),
    ).toBeUndefined();
    expect(resolveVerifiedFramelessTailThunkTarget(x64Img, 0x90000, 5)).toBeUndefined();

    // ARM64 tail-call thunks
    const armTargetRva = SYNTHETIC_PE_TEXT_RVA + 0x400;
    const armB = (insnRva: number, toRva: number): Buffer =>
      arm64Insn((0x14000000 | (((toRva - insnRva) / 4) & 0x03ffffff)) >>> 0);
    const armText = Buffer.alloc(0x420, 0);
    for (let i = 0; i < armText.length; i += 4) {
      ARM64_NOP.copy(armText, i);
    }
    // +0x00: 4-byte b rel26
    armB(SYNTHETIC_PE_TEXT_RVA, armTargetRva).copy(armText, 0x00);
    // +0x20: mov w0, #0; b rel26 (8 bytes)
    arm64Insn(0x52800000).copy(armText, 0x20);
    armB(SYNTHETIC_PE_TEXT_RVA + 0x24, armTargetRva).copy(armText, 0x24);
    // +0x40: udf #0; b rel26 -> reject
    arm64Insn(0x00000000).copy(armText, 0x40);
    armB(SYNTHETIC_PE_TEXT_RVA + 0x44, armTargetRva).copy(armText, 0x44);
    // +0x60: brk #0; b rel26 -> reject
    arm64Insn(0xd4200000).copy(armText, 0x60);
    armB(SYNTHETIC_PE_TEXT_RVA + 0x64, armTargetRva).copy(armText, 0x64);
    // +0x80: hlt #0; b rel26 -> reject
    arm64Insn(0xd4400000).copy(armText, 0x80);
    armB(SYNTHETIC_PE_TEXT_RVA + 0x84, armTargetRva).copy(armText, 0x84);
    // +0xa0: bl + b -> reject
    arm64Bl(SYNTHETIC_PE_TEXT_RVA + 0xa0, armTargetRva).copy(armText, 0xa0);
    armB(SYNTHETIC_PE_TEXT_RVA + 0xa4, armTargetRva).copy(armText, 0xa4);
    // +0xc0: blr x0; b -> reject
    arm64Insn(0xd63f0000).copy(armText, 0xc0);
    armB(SYNTHETIC_PE_TEXT_RVA + 0xc4, armTargetRva).copy(armText, 0xc4);
    // +0xe0: br x16 -> reject
    arm64Insn(0xd61f0200).copy(armText, 0xe0);
    // +0x100: b.eq; b -> reject
    arm64Insn(0x54000040).copy(armText, 0x100);
    armB(SYNTHETIC_PE_TEXT_RVA + 0x104, armTargetRva).copy(armText, 0x104);
    // +0x120: cbz x0; b -> reject
    arm64Insn(0xb4000040).copy(armText, 0x120);
    armB(SYNTHETIC_PE_TEXT_RVA + 0x124, armTargetRva).copy(armText, 0x124);
    // +0x140: tbz x0, #0; b -> reject
    arm64Insn(0x36000040).copy(armText, 0x140);
    armB(SYNTHETIC_PE_TEXT_RVA + 0x144, armTargetRva).copy(armText, 0x144);
    // +0x160: sub sp, sp, #16; b -> reject
    arm64Insn(0xd10043ff).copy(armText, 0x160);
    armB(SYNTHETIC_PE_TEXT_RVA + 0x164, armTargetRva).copy(armText, 0x164);
    // +0x180: b target; nop (not final instruction) -> reject
    armB(SYNTHETIC_PE_TEXT_RVA + 0x180, armTargetRva).copy(armText, 0x180);
    ARM64_NOP.copy(armText, 0x184);
    // +0x1a0: nop; b internal (+0x1a0) -> reject
    ARM64_NOP.copy(armText, 0x1a0);
    armB(SYNTHETIC_PE_TEXT_RVA + 0x1a4, SYNTHETIC_PE_TEXT_RVA + 0x1a0).copy(armText, 0x1a4);
    // +0x1c0: ret -> reject
    ARM64_RET.copy(armText, 0x1c0);
    ARM64_RET.copy(armText, 0x400);

    const armImg = parsePeImage(syntheticPeArm64({ text: armText }));
    expect(resolveVerifiedFramelessTailThunkTarget(armImg, SYNTHETIC_PE_TEXT_RVA, 4)).toBe(
      armTargetRva,
    );
    expect(resolveVerifiedFramelessTailThunkTarget(armImg, SYNTHETIC_PE_TEXT_RVA + 0x20, 8)).toBe(
      armTargetRva,
    );
    expect(
      resolveVerifiedFramelessTailThunkTarget(armImg, SYNTHETIC_PE_TEXT_RVA, 5),
    ).toBeUndefined();
    for (const badOff of [
      0x40, 0x60, 0x80, 0xa0, 0xc0, 0xe0, 0x100, 0x120, 0x140, 0x160, 0x180, 0x1a0,
    ]) {
      expect(
        resolveVerifiedFramelessTailThunkTarget(armImg, SYNTHETIC_PE_TEXT_RVA + badOff, 8),
      ).toBeUndefined();
    }
    expect(
      resolveVerifiedFramelessTailThunkTarget(armImg, SYNTHETIC_PE_TEXT_RVA + 0x1c0, 4),
    ).toBeUndefined();
    expect(resolveVerifiedFramelessTailThunkTarget(armImg, 0x90000, 4)).toBeUndefined();
  });

  it("allows trailing INT3/NOP alignment padding after an unconditional terminal external jump while still rejecting reachable or non-padding bytes (R2 Codex #9)", () => {
    const targetA = SYNTHETIC_PE_TEXT_RVA + 0x400;
    const targetB = SYNTHETIC_PE_TEXT_RVA + 0x420;
    const writeJmpRel32 = (buf: Buffer, atOff: number, fromRva: number, toRva: number): void => {
      buf.writeUInt8(0xe9, atOff);
      buf.writeInt32LE((toRva - (fromRva + 5)) | 0, atOff + 1);
    };

    const x64Text = Buffer.alloc(0x460, 0x90);
    // +0x00: 8-byte frameless tail thunk with trailing INT3 alignment padding (e9 rel32 cc cc cc)
    writeJmpRel32(x64Text, 0x00, SYNTHETIC_PE_TEXT_RVA + 0x00, targetA);
    x64Text.writeUInt8(0xcc, 0x05);
    x64Text.writeUInt8(0xcc, 0x06);
    x64Text.writeUInt8(0xcc, 0x07);

    // +0x20: short external jmp + mixed NOP/INT3 alignment padding (eb rel8 90 cc 90 cc)
    const rel8Target = SYNTHETIC_PE_TEXT_RVA + 0x60;
    x64Text.writeUInt8(0xeb, 0x20);
    x64Text.writeInt8(rel8Target - (SYNTHETIC_PE_TEXT_RVA + 0x22), 0x21);
    x64Text.writeUInt8(0x90, 0x22);
    x64Text.writeUInt8(0xcc, 0x23);
    x64Text.writeUInt8(0x90, 0x24);
    x64Text.writeUInt8(0xcc, 0x25);

    // +0x40: external jmp followed by INT3 then indirect jmp rax (NOT padding -> MUST reject)
    writeJmpRel32(x64Text, 0x40, SYNTHETIC_PE_TEXT_RVA + 0x40, targetA);
    x64Text.writeUInt8(0xcc, 0x45);
    x64Text.writeUInt8(0xff, 0x46);
    x64Text.writeUInt8(0xe0, 0x47);

    // +0x60: internal jcc jumping over unconditional external jmp to trailing indirect jmp rax -> MUST reject
    x64Text.writeUInt8(0x74, 0x60); // je +5 (offset 0x07 inside function)
    x64Text.writeInt8(5, 0x61);
    writeJmpRel32(x64Text, 0x62, SYNTHETIC_PE_TEXT_RVA + 0x62, targetA);
    x64Text.writeUInt8(0xff, 0x67); // jmp rax at offset 7
    x64Text.writeUInt8(0xe0, 0x68);

    // +0x80: internal jcc jumping over unconditional external jmp to second external jmp -> follows BOTH targets
    x64Text.writeUInt8(0x74, 0x80); // je +5 (offset 0x07 inside function)
    x64Text.writeInt8(5, 0x81);
    writeJmpRel32(x64Text, 0x82, SYNTHETIC_PE_TEXT_RVA + 0x82, targetA);
    writeJmpRel32(x64Text, 0x87, SYNTHETIC_PE_TEXT_RVA + 0x87, targetB);
    x64Text.writeUInt8(0xcc, 0x8c);
    x64Text.writeUInt8(0xcc, 0x8d);

    // +0xa0: internal jcc jumping into INT3 padding after external jmp -> MUST reject
    x64Text.writeUInt8(0x74, 0xa0); // je +5 (offset 0x07 inside function)
    x64Text.writeInt8(5, 0xa1);
    writeJmpRel32(x64Text, 0xa2, SYNTHETIC_PE_TEXT_RVA + 0xa2, targetA);
    x64Text.writeUInt8(0xcc, 0xa7);
    x64Text.writeUInt8(0xcc, 0xa8);

    x64Text.writeUInt8(0xc3, 0x400);
    x64Text.writeUInt8(0xc3, 0x420);

    const img = parsePeImage(syntheticPeX64({ text: x64Text }));
    expect(resolveVerifiedFramelessTailTargets(img, SYNTHETIC_PE_TEXT_RVA + 0x00, 8)).toEqual([
      targetA,
    ]);
    expect(resolveVerifiedFramelessTailTargets(img, SYNTHETIC_PE_TEXT_RVA + 0x20, 6)).toEqual([
      rel8Target,
    ]);
    expect(
      resolveVerifiedFramelessTailTargets(img, SYNTHETIC_PE_TEXT_RVA + 0x40, 8),
    ).toBeUndefined();
    expect(
      resolveVerifiedFramelessTailTargets(img, SYNTHETIC_PE_TEXT_RVA + 0x60, 9),
    ).toBeUndefined();
    expect(resolveVerifiedFramelessTailTargets(img, SYNTHETIC_PE_TEXT_RVA + 0x80, 14)).toEqual([
      targetA,
      targetB,
    ]);
    expect(
      resolveVerifiedFramelessTailTargets(img, SYNTHETIC_PE_TEXT_RVA + 0xa0, 9),
    ).toBeUndefined();
  });
});

describe("ARM64 PE stack decoding", () => {
  it("decodes packed .pdata entries (Flag 1 and Flag 2) without double-counting saves and rejects invalid Flag/RegI", () => {
    const fn1 = SYNTHETIC_PE_TEXT_RVA;
    const fn2 = SYNTHETIC_PE_TEXT_RVA + 16;
    const fnBadFlag = SYNTHETIC_PE_TEXT_RVA + 32;
    const fnBadRegI = SYNTHETIC_PE_TEXT_RVA + 48;

    const pdata = Buffer.concat([
      packArm64PdataPacked({
        beginAddress: fn1,
        flag: 1,
        functionLengthBytes: 16,
        regI: 4,
        regF: 2,
        homed: true,
        cr: 3,
        frameSizeBytes: 256,
      }),
      packArm64PdataPacked({
        beginAddress: fn2,
        flag: 2,
        functionLengthBytes: 16,
        cr: 1,
        frameSizeBytes: 48,
      }),
      (() => {
        const buf = Buffer.alloc(8);
        buf.writeUInt32LE(fnBadFlag, 0);
        buf.writeUInt32LE(0x00000013, 4); // Flag = 3
        return buf;
      })(),
      packArm64PdataPacked({
        beginAddress: fnBadRegI,
        flag: 1,
        functionLengthBytes: 16,
        regI: 11,
        frameSizeBytes: 256,
      }),
    ]);

    const image = parsePeImage(
      syntheticPeArm64({
        text: Buffer.alloc(64, 0),
        pdata,
      }),
    );

    const m1 = measurePeFunctionStackBytes(image, fn1, "packed_flag1", new Set());
    expect(m1.totalBytes).toBe(256);
    expect(m1.fixedAllocBytes).toBe(256);
    expect(m1.hasChkstkProbe).toBe(false);

    const m2 = measurePeFunctionStackBytes(image, fn2, "packed_flag2", new Set());
    expect(m2.totalBytes).toBe(48);

    expect(() => measurePeFunctionStackBytes(image, fnBadFlag, "bad_flag", new Set())).toThrow(
      PeStackDecodeError,
    );
    expect(() => measurePeFunctionStackBytes(image, fnBadRegI, "bad_regi", new Set())).toThrow(
      PeStackDecodeError,
    );
  });

  it("decodes ARM64 .xdata opcodes including extended headers, pre-indexed saves, save_any_reg, end_c, and rejects alloc_z / SVE / unknown opcodes", () => {
    // fnRich: extended header + epilog scope + alloc_s + alloc_m + alloc_l + pre-indexed & zero-delta saves
    const xRich = packArm64Xdata({
      functionLengthBytes: 80,
      e: false,
      extendedHeader: true,
      epilogScopes: [0x01000008], // startIndex=1 (wait: byte index into opcodes after prolog), startOffset=8
      opcodes: [
        // Prolog (start at 0):
        0x03, // alloc_s: 3 * 16 = 48
        0xc0,
        0x20, // alloc_m: 32 * 16 = 512
        0xe0,
        0x00,
        0x01,
        0x00, // alloc_l: 256 * 16 = 4096
        0x22, // save_r19r20_x: 2 * 8 = 16
        0x83, // save_fplr_x: (3 + 1) * 8 = 32
        0xcc,
        0x03, // save_regp_x: (3 + 1) * 8 = 32
        0xd4,
        0x01, // save_reg_x: (1 + 1) * 8 = 16
        0xda,
        0x03, // save_fregp_x: (3 + 1) * 8 = 32
        0xde,
        0x01, // save_freg_x: (1 + 1) * 8 = 16
        // save_any_reg pre-indexed D-reg pair (p=1 (0x20), b2 type=1 (0x40), offset=1 -> (1+1)*16 = 32):
        0xe7,
        0x60,
        0x41,
        // save_any_reg non-pre-indexed X-reg single (p=0, b2 type=0 -> 0 delta):
        0xe7,
        0x02,
        0x02,
        // zero-delta opcodes: save_fplr, save_regp, save_reg, save_lrpair, save_fregp, save_freg, set_fp, add_fp, save_next, pac_sign_lr, nop, end_c, end
        0x41,
        0xc8,
        0x02,
        0xd0,
        0x04,
        0xd6,
        0x02,
        0xd8,
        0x02,
        0xdc,
        0x02,
        0xe1,
        0xe2,
        0x04,
        0xe6,
        0xfc,
        0xe3,
        0xe5,
        0xe4,
        // Epilog starts at index 39:
        0x03,
        0xe4,
      ],
    });
    // Adjust epilog scope startIndex to exact offset 43 (count the prolog bytes above):
    // Let's write a helper or compute dynamically cleanly via indexOf(0xe4)!
    const epilogStartIndex = xRich.indexOf(0xe4, 12) - 12 + 1; // offset within opcodes array
    xRich.writeUInt32LE(((epilogStartIndex & 0x3ff) << 22) | 8, 8);

    const xAllocZ = packArm64Xdata({
      functionLengthBytes: 16,
      opcodes: [0xdf, 0x01, 0xe4], // alloc_z (SVE)
    });
    const xAllocZEpilog = packArm64Xdata({
      functionLengthBytes: 16,
      e: false,
      epilogScopes: [(2 << 22) | 2],
      opcodes: [0x01, 0xe4, 0xdf, 0x01, 0xe4],
    });
    const xSveSaveAny = packArm64Xdata({
      functionLengthBytes: 16,
      opcodes: [0xe7, 0x0e, 0xc1, 0xe4], // str z22, [sp, #1, mul vl] (SVE)
    });
    const xBadOpcode = packArm64Xdata({
      functionLengthBytes: 16,
      opcodes: [0xe8, 0xe4],
    });
    const xBadVersion = packArm64Xdata({
      functionLengthBytes: 16,
      version: 1,
      opcodes: [0xe4],
    });

    const xBlocks = [xRich, xAllocZ, xAllocZEpilog, xSveSaveAny, xBadOpcode, xBadVersion];
    const xOffsets: number[] = [];
    let cursor = 0;
    for (const block of xBlocks) {
      xOffsets.push(SYNTHETIC_PE_XDATA_RVA + cursor);
      cursor += block.length;
    }

    const pdata = Buffer.concat([
      packArm64PdataXdata(SYNTHETIC_PE_TEXT_RVA, xOffsets[0]!),
      packArm64PdataXdata(SYNTHETIC_PE_TEXT_RVA + 0x100, xOffsets[1]!),
      packArm64PdataXdata(SYNTHETIC_PE_TEXT_RVA + 0x140, xOffsets[2]!),
      packArm64PdataXdata(SYNTHETIC_PE_TEXT_RVA + 0x180, xOffsets[3]!),
      packArm64PdataXdata(SYNTHETIC_PE_TEXT_RVA + 0x1c0, xOffsets[4]!),
      packArm64PdataXdata(SYNTHETIC_PE_TEXT_RVA + 0x200, xOffsets[5]!),
    ]);

    const image = parsePeImage(
      syntheticPeArm64({
        text: Buffer.alloc(0x240, 0),
        pdata,
        xdata: Buffer.concat(xBlocks),
      }),
    );

    const rich = measurePeFunctionStackBytes(image, SYNTHETIC_PE_TEXT_RVA, "arm64_rich", new Set());
    expect(rich.fixedAllocBytes).toBe(48 + 512 + 4096);
    expect(rich.prologueSaveBytes).toBe(16 + 32 + 32 + 16 + 32 + 16 + 32);
    expect(rich.totalBytes).toBe(48 + 512 + 4096 + 16 + 32 + 32 + 16 + 32 + 16 + 32);

    expect(() =>
      measurePeFunctionStackBytes(image, SYNTHETIC_PE_TEXT_RVA + 0x100, "arm64_alloc_z", new Set()),
    ).toThrow(PeStackDecodeError);
    expect(() =>
      measurePeFunctionStackBytes(
        image,
        SYNTHETIC_PE_TEXT_RVA + 0x140,
        "arm64_alloc_z_epilog",
        new Set(),
      ),
    ).toThrow(PeStackDecodeError);
    expect(() =>
      measurePeFunctionStackBytes(
        image,
        SYNTHETIC_PE_TEXT_RVA + 0x180,
        "arm64_sve_save",
        new Set(),
      ),
    ).toThrow(PeStackDecodeError);
    expect(() =>
      measurePeFunctionStackBytes(image, SYNTHETIC_PE_TEXT_RVA + 0x1c0, "arm64_bad_op", new Set()),
    ).toThrow(PeStackDecodeError);
    expect(() =>
      measurePeFunctionStackBytes(image, SYNTHETIC_PE_TEXT_RVA + 0x200, "arm64_bad_ver", new Set()),
    ).toThrow(PeStackDecodeError);
  });

  it("accounts ARM64 __chkstk probes cleanly across fixed+probed, probe-only, multi-instruction movz+movk, and fails closed on mismatch or missing sub/movz", () => {
    const chkstkRva = SYNTHETIC_PE_TEXT_RVA;
    const text = Buffer.alloc(0x200, 0);
    ARM64_RET.copy(text, 0);

    // fnFixedPlusProbed (0x40): preIndexed 32 + alloc_l 262_144 + movz x15 #0x4000; bl __chkstk; sub sp, sp, x15, lsl #4 -> 262_176
    const fn1Rva = chkstkRva + 0x40;
    const fn1Insns = Buffer.concat([
      ARM64_NOP, // represents save_reg_x 32
      arm64MovzX15(0x4000),
      arm64Bl(fn1Rva + 8, chkstkRva),
      ARM64_SUB_SP_X15_LSL4,
      ARM64_RET,
    ]);
    fn1Insns.copy(text, fn1Rva - chkstkRva);

    // fnProbeOnlyMovk (0x80): preIndexed 16 + fixedAlloc 0 + movz x15 #0; movk x15 #2 lsl 16 (2_097_152 bytes); bl __chkstk; sub sp
    const fn2Rva = chkstkRva + 0x80;
    const fn2Insns = Buffer.concat([
      ARM64_NOP, // save_r19r20_x 16
      arm64MovzX15(0x0000, 0),
      arm64MovkX15(0x0002, 1),
      arm64Bl(fn2Rva + 12, chkstkRva),
      ARM64_SUB_SP_X15_LSL4,
      ARM64_RET,
    ]);
    fn2Insns.copy(text, fn2Rva - chkstkRva);

    // fnMismatch (0xc0): alloc_s 160 vs probe 16_384 -> FAIL
    const fnMismatchRva = chkstkRva + 0xc0;
    const fnMismatchInsns = Buffer.concat([
      arm64MovzX15(1024), // 16_384 bytes
      arm64Bl(fnMismatchRva + 4, chkstkRva),
      ARM64_SUB_SP_X15_LSL4,
      ARM64_RET,
    ]);
    fnMismatchInsns.copy(text, fnMismatchRva - chkstkRva);

    // fnMissingSub (0x100): bl __chkstk followed by RET instead of sub sp -> FAIL
    const fnMissingSubRva = chkstkRva + 0x100;
    const fnMissingSubInsns = Buffer.concat([
      arm64MovzX15(1024),
      arm64Bl(fnMissingSubRva + 4, chkstkRva),
      ARM64_RET,
    ]);
    fnMissingSubInsns.copy(text, fnMissingSubRva - chkstkRva);

    // fnMissingMovz (0x140): movk x15 without movz -> FAIL
    const fnMissingMovzRva = chkstkRva + 0x140;
    const fnMissingMovzInsns = Buffer.concat([
      arm64MovkX15(0x0001, 1),
      arm64Bl(fnMissingMovzRva + 4, chkstkRva),
      ARM64_SUB_SP_X15_LSL4,
      ARM64_RET,
    ]);
    fnMissingMovzInsns.copy(text, fnMissingMovzRva - chkstkRva);

    // fnOutsideProlog (0x180): 1-insn prolog (alloc_s 32), followed by bl __chkstk AFTER prolog inside function bounds -> 32 + 15_984 = 16_016
    const fnOutsideRva = chkstkRva + 0x180;
    const fnOutsideInsns = Buffer.concat([
      ARM64_NOP, // 1 prolog instruction
      arm64MovzX15(999),
      arm64Bl(fnOutsideRva + 8, chkstkRva),
      ARM64_SUB_SP_X15_LSL4,
      ARM64_RET,
    ]);
    fnOutsideInsns.copy(text, fnOutsideRva - chkstkRva);

    const x1 = packArm64Xdata({
      functionLengthBytes: fn1Insns.length,
      opcodes: [0xe0, 0x00, 0x40, 0x00, 0xe3, 0xe3, 0xe3, 0xd4, 0x03, 0xe4], // alloc_l 262_144 + 3 nops + save_reg_x 32 (total 5 insns? 4 prolog insns = alloc_l + nop + nop + save_reg_x)
    });
    const x2 = packArm64Xdata({
      functionLengthBytes: fn2Insns.length,
      opcodes: [0xe3, 0xe3, 0xe3, 0xe3, 0x22, 0xe4], // 4 nops + save_r19r20_x 16 = 5 prolog insns
    });
    const xMismatch = packArm64Xdata({
      functionLengthBytes: fnMismatchInsns.length,
      opcodes: [0x0a, 0xe3, 0xe3, 0xe4], // alloc_s 160 + 2 nops = 3 prolog insns
    });
    const xMissingSub = packArm64Xdata({
      functionLengthBytes: fnMissingSubInsns.length,
      opcodes: [0xe3, 0xe3, 0xe3, 0xe4],
    });
    const xMissingMovz = packArm64Xdata({
      functionLengthBytes: fnMissingMovzInsns.length,
      opcodes: [0xe3, 0xe3, 0xe3, 0xe4],
    });
    const xOutside = packArm64Xdata({
      functionLengthBytes: fnOutsideInsns.length,
      opcodes: [0x02, 0xe4], // alloc_s 32 = 1 prolog insn
    });

    const xBlocks = [x1, x2, xMismatch, xMissingSub, xMissingMovz, xOutside];
    const xOffsets: number[] = [];
    let cursor = 0;
    for (const b of xBlocks) {
      xOffsets.push(SYNTHETIC_PE_XDATA_RVA + cursor);
      cursor += b.length;
    }

    const pdata = Buffer.concat([
      packArm64PdataXdata(fn1Rva, xOffsets[0]!),
      packArm64PdataXdata(fn2Rva, xOffsets[1]!),
      packArm64PdataXdata(fnMismatchRva, xOffsets[2]!),
      packArm64PdataXdata(fnMissingSubRva, xOffsets[3]!),
      packArm64PdataXdata(fnMissingMovzRva, xOffsets[4]!),
      packArm64PdataXdata(fnOutsideRva, xOffsets[5]!),
    ]);

    const image = parsePeImage(
      syntheticPeArm64({
        text,
        pdata,
        xdata: Buffer.concat(xBlocks),
      }),
    );
    const chkstkSet = new Set([chkstkRva]);

    const m1 = measurePeFunctionStackBytes(image, fn1Rva, "arm64_fixed_and_probed", chkstkSet);
    expect(m1.prologueSaveBytes).toBe(32);
    expect(m1.fixedAllocBytes).toBe(262_144);
    expect(m1.probedBytes).toBe(262_144);
    expect(m1.totalBytes).toBe(262_176);
    expect(m1.hasChkstkProbe).toBe(true);

    const m2 = measurePeFunctionStackBytes(image, fn2Rva, "arm64_movz_movk_probe", chkstkSet);
    expect(m2.prologueSaveBytes).toBe(16);
    expect(m2.fixedAllocBytes).toBe(0);
    expect(m2.probedBytes).toBe(2_097_152);
    expect(m2.totalBytes).toBe(2_097_168);
    expect(m2.hasChkstkProbe).toBe(true);

    const mOutside = measurePeFunctionStackBytes(
      image,
      fnOutsideRva,
      "arm64_outside_prolog",
      chkstkSet,
    );
    expect(mOutside.fixedAllocBytes).toBe(32);
    expect(mOutside.probedBytes).toBe(15_984);
    expect(mOutside.totalBytes).toBe(16_016);
    expect(mOutside.hasChkstkProbe).toBe(true);

    expect(() =>
      measurePeFunctionStackBytes(image, fnMismatchRva, "arm64_mismatch", chkstkSet),
    ).toThrow(PeStackDecodeError);
    expect(() =>
      measurePeFunctionStackBytes(image, fnMissingSubRva, "arm64_missing_sub", chkstkSet),
    ).toThrow(PeStackDecodeError);
    expect(() =>
      measurePeFunctionStackBytes(image, fnMissingMovzRva, "arm64_missing_movz", chkstkSet),
    ).toThrow(PeStackDecodeError);
  });

  it("accounts ARM64 post-prologue __chkstk probes (300,048 B after save_fplr_x 32), adds to fixed alloc, fails closed on unresolvable x15, and stops at endAddress", () => {
    const chkstkRva = SYNTHETIC_PE_TEXT_RVA;
    const text = Buffer.alloc(0x200, 0);
    ARM64_RET.copy(text, 0);

    // fnPostProlog (0x20): save_fplr_x 32 + set_fp (prolog=8 bytes), then movz x15 #0x4941 (300_048 B); bl __chkstk; sub sp, sp, x15, lsl #4
    const fnPostPrologRva = chkstkRva + 0x20;
    const fnPostPrologInsns = Buffer.concat([
      arm64Insn(0xa9be7bfd), // stp x29, x30, [sp, #-32]!
      arm64Insn(0x910003fd), // mov x29, sp (.seh_endprologue at +8)
      arm64MovzX15(0x4941), // 18_753 * 16 = 300_048 bytes
      arm64Bl(fnPostPrologRva + 12, chkstkRva),
      ARM64_SUB_SP_X15_LSL4,
      ARM64_RET,
    ]);
    fnPostPrologInsns.copy(text, fnPostPrologRva - chkstkRva);

    // fnFixedPlusPostProlog (0x60): save_fplr_x 32 + alloc_s 64 + set_fp (prolog=12 bytes), then post-prolog 300_048 probe -> 300_144
    const fnFixedPostRva = chkstkRva + 0x60;
    const fnFixedPostInsns = Buffer.concat([
      arm64Insn(0xa9be7bfd),
      arm64Insn(0xd10103ff), // sub sp, sp, #64
      arm64Insn(0x910003fd),
      arm64MovzX15(0x4941),
      arm64Bl(fnFixedPostRva + 16, chkstkRva),
      ARM64_SUB_SP_X15_LSL4,
      ARM64_RET,
    ]);
    fnFixedPostInsns.copy(text, fnFixedPostRva - chkstkRva);

    // fnPostUnresolved (0xa0): save_fplr_x 32, then mov x15, x0 + bl __chkstk; sub sp, sp, x15, lsl #4 -> FAIL closed
    const fnPostUnresolvedRva = chkstkRva + 0xa0;
    const fnPostUnresolvedInsns = Buffer.concat([
      arm64Insn(0xa9be7bfd),
      arm64Insn(0xaa0003ef), // mov x15, x0
      arm64Bl(fnPostUnresolvedRva + 8, chkstkRva),
      ARM64_SUB_SP_X15_LSL4,
      ARM64_RET,
    ]);
    fnPostUnresolvedInsns.copy(text, fnPostUnresolvedRva - chkstkRva);

    // fnBounded (0xe0) immediately followed by neighbor function (0xf0) with a probe -> fnBounded must NOT cross endAddress!
    const fnBoundedRva = chkstkRva + 0xe0;
    const fnBoundedInsns = Buffer.concat([
      arm64Insn(0xa9be7bfd), // save_fplr_x 32
      arm64Insn(0xd10083ff), // sub sp, sp, #32
      ARM64_RET,
      ARM64_NOP,
    ]); // 16 bytes -> endAddress = 0xf0
    fnBoundedInsns.copy(text, fnBoundedRva - chkstkRva);

    const fnNeighborRva = chkstkRva + 0xf0;
    const fnNeighborInsns = Buffer.concat([
      arm64MovzX15(0x4941),
      arm64Bl(fnNeighborRva + 4, chkstkRva),
      ARM64_SUB_SP_X15_LSL4,
      ARM64_RET,
    ]);
    fnNeighborInsns.copy(text, fnNeighborRva - chkstkRva);

    const xPostProlog = packArm64Xdata({
      functionLengthBytes: fnPostPrologInsns.length,
      opcodes: [0x83, 0xe1, 0xe4], // save_fplr_x 32, set_fp, end
    });
    const xFixedPost = packArm64Xdata({
      functionLengthBytes: fnFixedPostInsns.length,
      opcodes: [0x83, 0x04, 0xe1, 0xe4], // save_fplr_x 32, alloc_s 64, set_fp, end
    });
    const xPostUnresolved = packArm64Xdata({
      functionLengthBytes: fnPostUnresolvedInsns.length,
      opcodes: [0x83, 0xe4], // save_fplr_x 32, end
    });
    const xBounded = packArm64Xdata({
      functionLengthBytes: fnBoundedInsns.length,
      opcodes: [0x83, 0x02, 0xe4], // save_fplr_x 32, alloc_s 32, end
    });
    const xNeighbor = packArm64Xdata({
      functionLengthBytes: fnNeighborInsns.length,
      opcodes: [0xe3, 0xe3, 0xe3, 0xe4],
    });

    const xBlocks = [xPostProlog, xFixedPost, xPostUnresolved, xBounded, xNeighbor];
    const xOffsets: number[] = [];
    let cursor = 0;
    for (const block of xBlocks) {
      xOffsets.push(SYNTHETIC_PE_XDATA_RVA + cursor);
      cursor += block.length;
    }

    const pdata = Buffer.concat([
      packArm64PdataXdata(fnPostPrologRva, xOffsets[0]!),
      packArm64PdataXdata(fnFixedPostRva, xOffsets[1]!),
      packArm64PdataXdata(fnPostUnresolvedRva, xOffsets[2]!),
      packArm64PdataXdata(fnBoundedRva, xOffsets[3]!),
      packArm64PdataXdata(fnNeighborRva, xOffsets[4]!),
    ]);

    const image = parsePeImage(
      syntheticPeArm64({
        text,
        pdata,
        xdata: Buffer.concat(xBlocks),
      }),
    );
    const chkstkSet = new Set([chkstkRva]);

    const mPost = measurePeFunctionStackBytes(
      image,
      fnPostPrologRva,
      "arm64_post_prologue_probe",
      chkstkSet,
    );
    expect(mPost.prologueSaveBytes).toBe(32);
    expect(mPost.fixedAllocBytes).toBe(0);
    expect(mPost.probedBytes).toBe(300_048);
    expect(mPost.totalBytes).toBe(300_080);
    expect(mPost.hasChkstkProbe).toBe(true);

    const mFixedPost = measurePeFunctionStackBytes(
      image,
      fnFixedPostRva,
      "arm64_fixed_plus_post_prologue_probe",
      chkstkSet,
    );
    expect(mFixedPost.prologueSaveBytes).toBe(32);
    expect(mFixedPost.fixedAllocBytes).toBe(64);
    expect(mFixedPost.probedBytes).toBe(300_048);
    expect(mFixedPost.totalBytes).toBe(300_144);
    expect(mFixedPost.hasChkstkProbe).toBe(true);

    expect(() =>
      measurePeFunctionStackBytes(
        image,
        fnPostUnresolvedRva,
        "arm64_post_prologue_unresolved",
        chkstkSet,
      ),
    ).toThrow(PeStackDecodeError);

    const mBounded = measurePeFunctionStackBytes(
      image,
      fnBoundedRva,
      "arm64_bounded_before_neighbor",
      chkstkSet,
    );
    expect(mBounded.totalBytes).toBe(64);
    expect(mBounded.hasChkstkProbe).toBe(false);

    // Empty chkstkRvas must still detect ARM64 bl ...; sub sp, sp, x15, lsl #4 and fail closed on unresolvable x15
    const mPostNoSym = measurePeFunctionStackBytes(
      image,
      fnPostPrologRva,
      "arm64_post_prologue_no_sym",
      new Set(),
    );
    expect(mPostNoSym.probedBytes).toBe(300_048);
    expect(mPostNoSym.totalBytes).toBe(300_080);
    expect(mPostNoSym.hasChkstkProbe).toBe(true);

    expect(() =>
      measurePeFunctionStackBytes(
        image,
        fnPostUnresolvedRva,
        "arm64_post_prologue_unresolved_no_sym",
        new Set(),
      ),
    ).toThrow(PeStackDecodeError);

    // When chkstkRvas is non-empty, bl to an unrecognized helper followed by sub sp, sp, x15, lsl #4 fails closed
    const wrongHelperSet = new Set([chkstkRva + 4]);
    expect(() =>
      measurePeFunctionStackBytes(image, fnPostPrologRva, "arm64_wrong_helper", wrongHelperSet),
    ).toThrow(PeStackDecodeError);
  });

  it("rejects ARM64 sub sp, sp, x15, lsl #4 not preceded by a bl instruction", () => {
    const fnRva = SYNTHETIC_PE_TEXT_RVA;
    const text = Buffer.concat([ARM64_NOP, ARM64_SUB_SP_X15_LSL4, ARM64_RET]);
    const xdata = packArm64Xdata({
      functionLengthBytes: text.length,
      opcodes: [0xe3, 0xe4],
    });
    const pdata = packArm64PdataXdata(fnRva, SYNTHETIC_PE_XDATA_RVA);
    const image = parsePeImage(syntheticPeArm64({ text, pdata, xdata }));
    expect(() =>
      measurePeFunctionStackBytes(image, fnRva, "arm64_stray_sub_sp", new Set()),
    ).toThrow(PeStackDecodeError);
  });

  it("tracks peak live ARM64 post-prologue probes across mov sp, x29 / add sp, sp, #imm and fails closed on backward-branch loop probes", () => {
    const chkstkRva = SYNTHETIC_PE_TEXT_RVA;
    const text = Buffer.alloc(0x300, 0);
    ARM64_RET.copy(text, 0);

    // 150,000 bytes = 9,375 * 16 (0x249f * 16)
    const ARM64_MOV_SP_X29 = arm64Insn(0x910003bf);
    const ARM64_ADD_SP_4096 = arm64Insn(0x914007ff); // add sp, sp, #1, lsl #12 (4096 bytes)

    // (a) Backward-branch loop over 150,000 B post-prologue probe (b.ne back to movz) -> MUST FAIL UNBOUNDED_LOOP_CHKSTK_PROBE
    const fnLoopRva = chkstkRva + 0x40;
    const fnLoopInsns = Buffer.concat([
      arm64Insn(0xa9be7bfd), // stp x29, x30, [sp, #-32]! (save_fplr_x 32)
      arm64Insn(0x910003fd), // mov x29, sp (prologByteLength = 8)
      arm64MovzX15(9375), // offset 8
      arm64Bl(fnLoopRva + 12, chkstkRva), // offset 12
      ARM64_SUB_SP_X15_LSL4, // offset 16
      arm64Insn(0x54ffffa1), // offset 20: b.ne -12 (-> offset 8)
      ARM64_RET,
    ]);
    fnLoopInsns.copy(text, fnLoopRva - chkstkRva);

    // (b1) Two sequential 150,000 B probes separated by mov sp, x29 -> peak 150,032 (not 300,032)
    const fnMovSpRestoredRva = chkstkRva + 0x80;
    const fnMovSpRestoredInsns = Buffer.concat([
      arm64Insn(0xa9be7bfd),
      arm64Insn(0x910003fd),
      arm64MovzX15(9375),
      arm64Bl(fnMovSpRestoredRva + 12, chkstkRva),
      ARM64_SUB_SP_X15_LSL4,
      ARM64_MOV_SP_X29,
      arm64MovzX15(9375),
      arm64Bl(fnMovSpRestoredRva + 28, chkstkRva),
      ARM64_SUB_SP_X15_LSL4,
      ARM64_RET,
    ]);
    fnMovSpRestoredInsns.copy(text, fnMovSpRestoredRva - chkstkRva);

    // (b2) Probe 4,096 B, restore via add sp, sp, #4096, then probe 150,000 B -> peak 150,032
    const fnAddSpRestoredRva = chkstkRva + 0xc0;
    const fnAddSpRestoredInsns = Buffer.concat([
      arm64Insn(0xa9be7bfd),
      arm64Insn(0x910003fd),
      arm64MovzX15(256), // 4,096 B
      arm64Bl(fnAddSpRestoredRva + 12, chkstkRva),
      ARM64_SUB_SP_X15_LSL4,
      ARM64_ADD_SP_4096,
      arm64MovzX15(9375), // 150,000 B
      arm64Bl(fnAddSpRestoredRva + 28, chkstkRva),
      ARM64_SUB_SP_X15_LSL4,
      ARM64_RET,
    ]);
    fnAddSpRestoredInsns.copy(text, fnAddSpRestoredRva - chkstkRva);

    // (b3) Two un-restored straight-line 150,000 B probes -> 300,032
    const fnUnrestoredRva = chkstkRva + 0x100;
    const fnUnrestoredInsns = Buffer.concat([
      arm64Insn(0xa9be7bfd),
      arm64Insn(0x910003fd),
      arm64MovzX15(9375),
      arm64Bl(fnUnrestoredRva + 12, chkstkRva),
      ARM64_SUB_SP_X15_LSL4,
      arm64MovzX15(9375),
      arm64Bl(fnUnrestoredRva + 24, chkstkRva),
      ARM64_SUB_SP_X15_LSL4,
      ARM64_RET,
    ]);
    fnUnrestoredInsns.copy(text, fnUnrestoredRva - chkstkRva);

    // (a2) Backward unconditional b loop over probe
    const fnBUncondLoopRva = chkstkRva + 0x140;
    const fnBUncondLoopInsns = Buffer.concat([
      arm64Insn(0xa9be7bfd),
      arm64Insn(0x910003fd),
      arm64MovzX15(9375),
      arm64Bl(fnBUncondLoopRva + 12, chkstkRva),
      ARM64_SUB_SP_X15_LSL4,
      arm64Insn(0x17fffffd), // b -12 (-> offset 8)
      ARM64_RET,
    ]);
    fnBUncondLoopInsns.copy(text, fnBUncondLoopRva - chkstkRva);

    // (a3) Backward cbnz loop over probe
    const fnCbnzLoopRva = chkstkRva + 0x180;
    const fnCbnzLoopInsns = Buffer.concat([
      arm64Insn(0xa9be7bfd),
      arm64Insn(0x910003fd),
      arm64MovzX15(9375),
      arm64Bl(fnCbnzLoopRva + 12, chkstkRva),
      ARM64_SUB_SP_X15_LSL4,
      arm64Insn(0xb5ffffa0), // cbnz x0, -12
      ARM64_RET,
    ]);
    fnCbnzLoopInsns.copy(text, fnCbnzLoopRva - chkstkRva);

    // (a4) Backward tbz loop over probe
    const fnTbzLoopRva = chkstkRva + 0x1c0;
    const fnTbzLoopInsns = Buffer.concat([
      arm64Insn(0xa9be7bfd),
      arm64Insn(0x910003fd),
      arm64MovzX15(9375),
      arm64Bl(fnTbzLoopRva + 12, chkstkRva),
      ARM64_SUB_SP_X15_LSL4,
      arm64Insn(0x3607ffa0), // tbz w0, #0, -12
      ARM64_RET,
    ]);
    fnTbzLoopInsns.copy(text, fnTbzLoopRva - chkstkRva);

    const makeXdata = (len: number): Buffer =>
      packArm64Xdata({ functionLengthBytes: len, opcodes: [0x83, 0xe1, 0xe4] });

    const xBlocks = [
      makeXdata(fnLoopInsns.length),
      makeXdata(fnMovSpRestoredInsns.length),
      makeXdata(fnAddSpRestoredInsns.length),
      makeXdata(fnUnrestoredInsns.length),
      makeXdata(fnBUncondLoopInsns.length),
      makeXdata(fnCbnzLoopInsns.length),
      makeXdata(fnTbzLoopInsns.length),
    ];
    const xOffsets: number[] = [];
    let cursor = 0;
    for (const block of xBlocks) {
      xOffsets.push(SYNTHETIC_PE_XDATA_RVA + cursor);
      cursor += block.length;
    }

    const pdata = Buffer.concat([
      packArm64PdataXdata(fnLoopRva, xOffsets[0]!),
      packArm64PdataXdata(fnMovSpRestoredRva, xOffsets[1]!),
      packArm64PdataXdata(fnAddSpRestoredRva, xOffsets[2]!),
      packArm64PdataXdata(fnUnrestoredRva, xOffsets[3]!),
      packArm64PdataXdata(fnBUncondLoopRva, xOffsets[4]!),
      packArm64PdataXdata(fnCbnzLoopRva, xOffsets[5]!),
      packArm64PdataXdata(fnTbzLoopRva, xOffsets[6]!),
    ]);

    const image = parsePeImage(
      syntheticPeArm64({
        text,
        pdata,
        xdata: Buffer.concat(xBlocks),
      }),
    );
    const chkstkSet = new Set([chkstkRva]);

    for (const [rva, name] of [
      [fnLoopRva, "arm64_loop_bcond_probe"],
      [fnBUncondLoopRva, "arm64_loop_b_probe"],
      [fnCbnzLoopRva, "arm64_loop_cbnz_probe"],
      [fnTbzLoopRva, "arm64_loop_tbz_probe"],
    ] as const) {
      expect(() => measurePeFunctionStackBytes(image, rva, name, chkstkSet)).toThrow(
        PeStackDecodeError,
      );
      try {
        measurePeFunctionStackBytes(image, rva, name, chkstkSet);
      } catch (error) {
        expect(error).toBeInstanceOf(PeStackDecodeError);
        expect((error as PeStackDecodeError).code).toBe("UNBOUNDED_LOOP_CHKSTK_PROBE");
      }
    }

    const movSpRestored = measurePeFunctionStackBytes(
      image,
      fnMovSpRestoredRva,
      "arm64_mov_sp_x29_restored",
      chkstkSet,
    );
    expect(movSpRestored.probedBytes).toBe(150_000);
    expect(movSpRestored.totalBytes).toBe(150_032);

    const addSpRestored = measurePeFunctionStackBytes(
      image,
      fnAddSpRestoredRva,
      "arm64_add_sp_restored",
      chkstkSet,
    );
    expect(addSpRestored.probedBytes).toBe(150_000);
    expect(addSpRestored.totalBytes).toBe(150_032);

    const unrestored = measurePeFunctionStackBytes(
      image,
      fnUnrestoredRva,
      "arm64_unrestored_sequential",
      chkstkSet,
    );
    expect(unrestored.probedBytes).toBe(300_000);
    expect(unrestored.totalBytes).toBe(300_032);
  });

  it("computes CFG-path-accurate ARM64 post-prologue peak across branched epilogues and skip-restore paths", () => {
    const chkstkRva = SYNTHETIC_PE_TEXT_RVA;
    const text = Buffer.alloc(0x200, 0);
    ARM64_RET.copy(text, 0);

    const ARM64_MOV_SP_X29 = arm64Insn(0x910003bf);
    const ARM64_LDP_FP_LR_POST32 = arm64Insn(0xa8c27bfd); // ldp x29, x30, [sp], #32
    const arm64CbzX0 = (offsetInsns: number): Buffer =>
      arm64Insn((0xb4000000 | ((offsetInsns & 0x7ffff) << 5)) >>> 0);

    // (a) Early-return epilogue between two 150,000 B probes (Claude #2 repro):
    // stp x29,x30,[sp,#-32]!; mov x29,sp; probe 150000; cbz x0, Lcont (+16); mov sp,x29; ldp x29,x30,[sp],#32; ret; Lcont: probe 150000; ret
    const fnEarlyReturnRva = chkstkRva + 0x20;
    const fnEarlyReturnInsns = Buffer.concat([
      arm64Insn(0xa9be7bfd), // +0: stp x29, x30, [sp, #-32]!
      arm64Insn(0x910003fd), // +4: mov x29, sp (prolog = 8 B)
      arm64MovzX15(9375), // +8
      arm64Bl(fnEarlyReturnRva + 12, chkstkRva), // +12
      ARM64_SUB_SP_X15_LSL4, // +16 (probe 150,000)
      arm64CbzX0(4), // +20: cbz x0, +16 (-> +36 Lcont)
      ARM64_MOV_SP_X29, // +24: resets early-return path only
      ARM64_LDP_FP_LR_POST32, // +28
      ARM64_RET, // +32
      arm64MovzX15(9375), // +36 (Lcont)
      arm64Bl(fnEarlyReturnRva + 40, chkstkRva), // +40
      ARM64_SUB_SP_X15_LSL4, // +44 (probe 150,000 while first probe is still live!)
      ARM64_RET, // +48
    ]);
    fnEarlyReturnInsns.copy(text, fnEarlyReturnRva - chkstkRva);

    // (b) Conditional branch skipping mov sp, x29 restore before second 150,000 B probe (Codex #2 repro):
    // stp; mov; probe 150000; cbz x0, probe2 (+8); mov sp, x29; probe2: probe 150000; ret
    const fnSkipRestoreRva = chkstkRva + 0x80;
    const fnSkipRestoreInsns = Buffer.concat([
      arm64Insn(0xa9be7bfd), // +0
      arm64Insn(0x910003fd), // +4 (prolog = 8 B)
      arm64MovzX15(9375), // +8
      arm64Bl(fnSkipRestoreRva + 12, chkstkRva), // +12
      ARM64_SUB_SP_X15_LSL4, // +16 (probe 150,000)
      arm64CbzX0(2), // +20: cbz x0, +8 (-> +28 probe2)
      ARM64_MOV_SP_X29, // +24: bypassed when x0 == 0
      arm64MovzX15(9375), // +28 (probe2)
      arm64Bl(fnSkipRestoreRva + 32, chkstkRva), // +32
      ARM64_SUB_SP_X15_LSL4, // +36 (probe 150,000 -> live 300,000!)
      ARM64_RET, // +40
    ]);
    fnSkipRestoreInsns.copy(text, fnSkipRestoreRva - chkstkRva);

    // (c) Indirect branch (br x8) with post-prologue probes MUST fail closed with UNRESOLVED_CHKSTK_PROBE (Codex #2)
    const fnBrFallbackRva = chkstkRva + 0xe0;
    const fnBrFallbackInsns = Buffer.concat([
      arm64Insn(0xa9be7bfd), // +0
      arm64Insn(0x910003fd), // +4 (prolog = 8 B)
      arm64MovzX15(9375), // +8
      arm64Bl(fnBrFallbackRva + 12, chkstkRva), // +12
      ARM64_SUB_SP_X15_LSL4, // +16
      ARM64_MOV_SP_X29, // +20
      arm64Insn(0xd61f0100), // +24: br x8
      arm64MovzX15(9375), // +28
      arm64Bl(fnBrFallbackRva + 32, chkstkRva), // +32
      ARM64_SUB_SP_X15_LSL4, // +36
      ARM64_RET, // +40
    ]);
    fnBrFallbackInsns.copy(text, fnBrFallbackRva - chkstkRva);

    const makeXdata = (len: number): Buffer =>
      packArm64Xdata({ functionLengthBytes: len, opcodes: [0x83, 0xe1, 0xe4] });

    const xBlocks = [
      makeXdata(fnEarlyReturnInsns.length),
      makeXdata(fnSkipRestoreInsns.length),
      makeXdata(fnBrFallbackInsns.length),
    ];
    const xOffsets: number[] = [];
    let cursor = 0;
    for (const block of xBlocks) {
      xOffsets.push(SYNTHETIC_PE_XDATA_RVA + cursor);
      cursor += block.length;
    }

    const pdata = Buffer.concat([
      packArm64PdataXdata(fnEarlyReturnRva, xOffsets[0]!),
      packArm64PdataXdata(fnSkipRestoreRva, xOffsets[1]!),
      packArm64PdataXdata(fnBrFallbackRva, xOffsets[2]!),
    ]);

    const image = parsePeImage(
      syntheticPeArm64({
        text,
        pdata,
        xdata: Buffer.concat(xBlocks),
      }),
    );
    const chkstkSet = new Set([chkstkRva]);

    const earlyReturn = measurePeFunctionStackBytes(
      image,
      fnEarlyReturnRva,
      "arm64_early_return_epilogue",
      chkstkSet,
    );
    expect(earlyReturn.probedBytes).toBe(300_000);
    expect(earlyReturn.totalBytes).toBe(300_032);

    const skipRestore = measurePeFunctionStackBytes(
      image,
      fnSkipRestoreRva,
      "arm64_skip_restore_branch",
      chkstkSet,
    );
    expect(skipRestore.probedBytes).toBe(300_000);
    expect(skipRestore.totalBytes).toBe(300_032);

    try {
      measurePeFunctionStackBytes(image, fnBrFallbackRva, "arm64_indirect_br_rejected", chkstkSet);
      expect.unreachable("expected UNRESOLVED_CHKSTK_PROBE");
    } catch (error) {
      expect(error).toBeInstanceOf(PeStackDecodeError);
      expect((error as PeStackDecodeError).code).toBe("UNRESOLVED_CHKSTK_PROBE");
    }
  });

  it("derives canonical ARM64 packed .pdata prologue boundaries (Flag 1 & Flag 2) for post-prologue probe loops and additions", () => {
    const chkstkRva = SYNTHETIC_PE_TEXT_RVA;
    const text = Buffer.alloc(0x160, 0);
    ARM64_RET.copy(text, 0);

    // (a) Codex #3 repro: Flag=1, frameSizeBytes=4096 (sub sp, sp, #4096 = 4B prolog),
    // followed by 4,096-byte probe + backward branch b.ne to movz without restoring SP -> UNBOUNDED_LOOP_CHKSTK_PROBE
    const fnPackedLoopRva = chkstkRva + 0x20;
    const fnPackedLoopInsns = Buffer.concat([
      arm64Insn(0xd14007ff), // +0: sub sp, sp, #1, lsl #12 (4096 B canonical prolog)
      arm64MovzX15(256), // +4: 256 * 16 = 4096 B
      arm64Bl(fnPackedLoopRva + 8, chkstkRva), // +8
      ARM64_SUB_SP_X15_LSL4, // +12
      arm64Insn(0x54ffffa1), // +16: b.ne -12 (-> +4)
      ARM64_RET, // +20
    ]);
    fnPackedLoopInsns.copy(text, fnPackedLoopRva - chkstkRva);

    // (b) Flag=2 packed fragment (prologByteLength = 0) with non-looping 4,096-byte probe adds to fixed frame (48 + 4096 = 4144)
    const fnPackedFragAddRva = chkstkRva + 0x60;
    const fnPackedFragAddInsns = Buffer.concat([
      arm64MovzX15(256), // +0: 4096 B
      arm64Bl(fnPackedFragAddRva + 4, chkstkRva), // +4
      ARM64_SUB_SP_X15_LSL4, // +8
      ARM64_RET, // +12
    ]);
    fnPackedFragAddInsns.copy(text, fnPackedFragAddRva - chkstkRva);

    // (c) Flag=2 packed fragment with backward-branch loop over probe -> UNBOUNDED_LOOP_CHKSTK_PROBE
    const fnPackedFragLoopRva = chkstkRva + 0xa0;
    const fnPackedFragLoopInsns = Buffer.concat([
      arm64MovzX15(256), // +0
      arm64Bl(fnPackedFragLoopRva + 4, chkstkRva), // +4
      ARM64_SUB_SP_X15_LSL4, // +8
      arm64Insn(0x54ffffa1), // +12: b.ne -12 (-> +0)
      ARM64_RET, // +16
    ]);
    fnPackedFragLoopInsns.copy(text, fnPackedFragLoopRva - chkstkRva);

    const pdata = Buffer.concat([
      packArm64PdataPacked({
        beginAddress: fnPackedLoopRva,
        flag: 1,
        functionLengthBytes: fnPackedLoopInsns.length,
        frameSizeBytes: 4096,
      }),
      packArm64PdataPacked({
        beginAddress: fnPackedFragAddRva,
        flag: 2,
        functionLengthBytes: fnPackedFragAddInsns.length,
        cr: 1,
        frameSizeBytes: 48,
      }),
      packArm64PdataPacked({
        beginAddress: fnPackedFragLoopRva,
        flag: 2,
        functionLengthBytes: fnPackedFragLoopInsns.length,
        cr: 1,
        frameSizeBytes: 48,
      }),
    ]);

    const image = parsePeImage(syntheticPeArm64({ text, pdata }));
    const chkstkSet = new Set([chkstkRva]);

    expect(() =>
      measurePeFunctionStackBytes(image, fnPackedLoopRva, "packed_flag1_loop", chkstkSet),
    ).toThrow(PeStackDecodeError);
    try {
      measurePeFunctionStackBytes(image, fnPackedLoopRva, "packed_flag1_loop", chkstkSet);
    } catch (error) {
      expect(error).toBeInstanceOf(PeStackDecodeError);
      expect((error as PeStackDecodeError).code).toBe("UNBOUNDED_LOOP_CHKSTK_PROBE");
    }

    const fragAdd = measurePeFunctionStackBytes(
      image,
      fnPackedFragAddRva,
      "packed_flag2_post_probe",
      chkstkSet,
    );
    expect(fragAdd.fixedAllocBytes).toBe(48);
    expect(fragAdd.probedBytes).toBe(4096);
    expect(fragAdd.totalBytes).toBe(4144);

    try {
      measurePeFunctionStackBytes(image, fnPackedFragLoopRva, "packed_flag2_loop", chkstkSet);
      expect.unreachable("expected UNBOUNDED_LOOP_CHKSTK_PROBE");
    } catch (error) {
      expect(error).toBeInstanceOf(PeStackDecodeError);
      expect((error as PeStackDecodeError).code).toBe("UNBOUNDED_LOOP_CHKSTK_PROBE");
    }
  });

  it("computes worklist fixpoint ARM64 post-prologue peak across backward edges, probe-free loops, and bounded mov sp, x29 loops (Claude #3; Codex #1, #13)", () => {
    const chkstkRva = SYNTHETIC_PE_TEXT_RVA;
    const text = Buffer.alloc(0x200, 0);
    ARM64_RET.copy(text, 0);

    const ARM64_MOV_SP_X29 = arm64Insn(0x910003bf);
    const arm64Cbz = (reg: number, offsetInsns: number): Buffer =>
      arm64Insn((0xb4000000 | ((offsetInsns & 0x7ffff) << 5) | (reg & 0x1f)) >>> 0);
    const arm64B = (offsetInsns: number): Buffer =>
      arm64Insn((0x14000000 | (offsetInsns & 0x03ffffff)) >>> 0);

    // 1a (Claude #3): probe P1 (150K) -> probe-free loop (W <-> Y) -> backward branch from Y to P2 (150K, also reachable from entry with 0) -> peak 300,000 (total 300,032)
    const fnClaude3Rva = chkstkRva + 0x20;
    const fnClaude3Insns = Buffer.concat([
      arm64Insn(0xa9be7bfd), // +0: stp x29, x30, [sp, #-32]!
      arm64Insn(0x910003fd), // +4: mov x29, sp (prolog = 8 B)
      arm64Cbz(0, 5), // +8: cbz x0, +20 (-> +28 P2, so P2 is reachable at 0 too)
      arm64MovzX15(9375), // +12
      arm64Bl(fnClaude3Rva + 16, chkstkRva), // +16
      ARM64_SUB_SP_X15_LSL4, // +20 (P1 = 150,000)
      arm64B(5), // +24: b +20 (-> +44 W)
      arm64MovzX15(9375), // +28 (P2)
      arm64Bl(fnClaude3Rva + 32, chkstkRva), // +32
      ARM64_SUB_SP_X15_LSL4, // +36 (P2 = 150,000)
      ARM64_RET, // +40
      ARM64_NOP, // +44 (W)
      arm64Cbz(1, -5), // +48 (Y): cbz x1, -20 (-> +28 P2)
      arm64B(-2), // +52: b -8 (-> +44 W, probe-free loop)
    ]);
    fnClaude3Insns.copy(text, fnClaude3Rva - chkstkRva);

    // 1b (Codex #1): Block A probes 150K and branches backward to Block B (which probes 150K & exits, no cycle) -> peak 300,000
    const fnCodex1Rva = chkstkRva + 0x80;
    const fnCodex1Insns = Buffer.concat([
      arm64Insn(0xa9be7bfd), // +0
      arm64Insn(0x910003fd), // +4 (prolog = 8 B)
      arm64Cbz(0, 5), // +8: cbz x0, +20 (-> +28 Block A)
      arm64MovzX15(9375), // +12 (Block B)
      arm64Bl(fnCodex1Rva + 16, chkstkRva), // +16
      ARM64_SUB_SP_X15_LSL4, // +20 (150,000)
      ARM64_RET, // +24
      arm64MovzX15(9375), // +28 (Block A)
      arm64Bl(fnCodex1Rva + 32, chkstkRva), // +32
      ARM64_SUB_SP_X15_LSL4, // +36 (150,000)
      arm64B(-7), // +40: b -28 (-> +12 Block B)
    ]);
    fnCodex1Insns.copy(text, fnCodex1Rva - chkstkRva);

    // 1c (Codex #13): Bounded loop restoring SP via mov sp, x29 before b.ne back to probe -> PASS at 150,000 (total 150,032)
    const fnCodex13Rva = chkstkRva + 0xe0;
    const fnCodex13Insns = Buffer.concat([
      arm64Insn(0xa9be7bfd), // +0
      arm64Insn(0x910003fd), // +4 (prolog = 8 B)
      arm64MovzX15(9375), // +8 (loop)
      arm64Bl(fnCodex13Rva + 12, chkstkRva), // +12
      ARM64_SUB_SP_X15_LSL4, // +16 (150,000)
      ARM64_MOV_SP_X29, // +20 (restore to 0 before loop backedge!)
      arm64Insn(0x54ffff81), // +24: b.ne -16 (-> +8)
      ARM64_RET, // +28
    ]);
    fnCodex13Insns.copy(text, fnCodex13Rva - chkstkRva);

    const makeXdata = (len: number): Buffer =>
      packArm64Xdata({ functionLengthBytes: len, opcodes: [0x83, 0xe1, 0xe4] });
    const xBlocks = [
      makeXdata(fnClaude3Insns.length),
      makeXdata(fnCodex1Insns.length),
      makeXdata(fnCodex13Insns.length),
    ];
    const xOffsets: number[] = [];
    let cursor = 0;
    for (const block of xBlocks) {
      xOffsets.push(SYNTHETIC_PE_XDATA_RVA + cursor);
      cursor += block.length;
    }
    const pdata = Buffer.concat([
      packArm64PdataXdata(fnClaude3Rva, xOffsets[0]!),
      packArm64PdataXdata(fnCodex1Rva, xOffsets[1]!),
      packArm64PdataXdata(fnCodex13Rva, xOffsets[2]!),
    ]);
    const image = parsePeImage(syntheticPeArm64({ text, pdata, xdata: Buffer.concat(xBlocks) }));
    const chkstkSet = new Set([chkstkRva]);

    const claude3 = measurePeFunctionStackBytes(
      image,
      fnClaude3Rva,
      "claude_3_loop_backedge",
      chkstkSet,
    );
    expect(claude3.probedBytes).toBe(300_000);
    expect(claude3.totalBytes).toBe(300_032);

    const codex1 = measurePeFunctionStackBytes(
      image,
      fnCodex1Rva,
      "codex_1_backward_branch",
      chkstkSet,
    );
    expect(codex1.probedBytes).toBe(300_000);
    expect(codex1.totalBytes).toBe(300_032);

    const codex13 = measurePeFunctionStackBytes(
      image,
      fnCodex13Rva,
      "codex_13_bounded_loop",
      chkstkSet,
    );
    expect(codex13.probedBytes).toBe(150_000);
    expect(codex13.totalBytes).toBe(150_032);
  });

  it("fails closed with UNRESOLVED_CHKSTK_PROBE on ARM64 br* indirect loop over probe (Codex #2)", () => {
    const chkstkRva = SYNTHETIC_PE_TEXT_RVA;
    const text = Buffer.alloc(0x80, 0);
    ARM64_RET.copy(text, 0);
    const arm64Cbz = (reg: number, offsetInsns: number): Buffer =>
      arm64Insn((0xb4000000 | ((offsetInsns & 0x7ffff) << 5) | (reg & 0x1f)) >>> 0);
    const arm64AdrX8 = (deltaBytes: number): Buffer =>
      arm64Insn(
        (0x10000000 | ((deltaBytes & 0x3) << 29) | (((deltaBytes >> 2) & 0x7ffff) << 5) | 8) >>> 0,
      );

    // L: probe 150,000; cbz x0, exit; adr x8, L; br x8; exit: ret
    const fnIndirectLoopRva = chkstkRva + 0x20;
    const fnIndirectLoopInsns = Buffer.concat([
      arm64Insn(0xa9be7bfd), // +0
      arm64Insn(0x910003fd), // +4 (prolog = 8 B)
      arm64MovzX15(9375), // +8 (L)
      arm64Bl(fnIndirectLoopRva + 12, chkstkRva), // +12
      ARM64_SUB_SP_X15_LSL4, // +16
      arm64Cbz(0, 3), // +20: cbz x0, +12 (-> +32 exit)
      arm64AdrX8(-16), // +24: adr x8, -16 (-> +8 L)
      arm64Insn(0xd61f0100), // +28: br x8
      ARM64_RET, // +32 (exit)
    ]);
    fnIndirectLoopInsns.copy(text, fnIndirectLoopRva - chkstkRva);

    const xdata = packArm64Xdata({
      functionLengthBytes: fnIndirectLoopInsns.length,
      opcodes: [0x83, 0xe1, 0xe4],
    });
    const pdata = packArm64PdataXdata(fnIndirectLoopRva, SYNTHETIC_PE_XDATA_RVA);
    const image = parsePeImage(syntheticPeArm64({ text, pdata, xdata }));
    try {
      measurePeFunctionStackBytes(
        image,
        fnIndirectLoopRva,
        "codex_2_indirect_loop",
        new Set([chkstkRva]),
      );
      expect.unreachable("expected UNRESOLVED_CHKSTK_PROBE");
    } catch (error) {
      expect(error).toBeInstanceOf(PeStackDecodeError);
      expect((error as PeStackDecodeError).code).toBe("UNRESOLVED_CHKSTK_PROBE");
    }
  });

  it("resolves ARM64 x15 probe size across reaching CFG paths and fails closed on missing/unsupported paths (Codex #3)", () => {
    const chkstkRva = SYNTHETIC_PE_TEXT_RVA;
    const text = Buffer.alloc(0x140, 0);
    ARM64_RET.copy(text, 0);
    const arm64Cbz = (reg: number, offsetInsns: number): Buffer =>
      arm64Insn((0xb4000000 | ((offsetInsns & 0x7ffff) << 5) | (reg & 0x1f)) >>> 0);

    // 3 (Codex #3): movz x15, #18750; cbz x0, bl_chkstk; movz x15, #1; bl_chkstk: bl __chkstk; sub sp; ret -> 300,000
    const fnCfgX15Rva = chkstkRva + 0x20;
    const fnCfgX15Insns = Buffer.concat([
      arm64Insn(0xa9be7bfd), // +0
      arm64Insn(0x910003fd), // +4 (prolog = 8 B)
      arm64MovzX15(18750), // +8 (300,000 B path)
      arm64Cbz(0, 2), // +12: cbz x0, +8 (-> +20 bl_chkstk)
      arm64MovzX15(1), // +16 (16 B path)
      arm64Bl(fnCfgX15Rva + 20, chkstkRva), // +20 (bl_chkstk)
      ARM64_SUB_SP_X15_LSL4, // +24
      ARM64_RET, // +28
    ]);
    fnCfgX15Insns.copy(text, fnCfgX15Rva - chkstkRva);

    // 3b: Missing x15 definition on one reaching branch -> UNRESOLVED_CHKSTK_PROBE
    const fnCfgX15MissingPathRva = chkstkRva + 0x60;
    const fnCfgX15MissingPathInsns = Buffer.concat([
      arm64Insn(0xa9be7bfd), // +0
      arm64Insn(0x910003fd), // +4
      arm64Cbz(0, 2), // +8: cbz x0, +8 (-> +16 bl_chkstk without defining x15!)
      arm64MovzX15(1), // +12
      arm64Bl(fnCfgX15MissingPathRva + 16, chkstkRva), // +16
      ARM64_SUB_SP_X15_LSL4, // +20
      ARM64_RET, // +24
    ]);
    fnCfgX15MissingPathInsns.copy(text, fnCfgX15MissingPathRva - chkstkRva);

    // 3c: movn x15 before bl -> UNRESOLVED_CHKSTK_PROBE
    const fnCfgX15MovnRva = chkstkRva + 0xa0;
    const fnCfgX15MovnInsns = Buffer.concat([
      arm64Insn(0xa9be7bfd), // +0
      arm64Insn(0x910003fd), // +4
      arm64Insn(0x9280000f), // +8: movn x15, #0
      arm64Bl(fnCfgX15MovnRva + 12, chkstkRva), // +12
      ARM64_SUB_SP_X15_LSL4, // +16
      ARM64_RET, // +20
    ]);
    fnCfgX15MovnInsns.copy(text, fnCfgX15MovnRva - chkstkRva);

    const makeXdata = (len: number): Buffer =>
      packArm64Xdata({ functionLengthBytes: len, opcodes: [0x83, 0xe1, 0xe4] });
    const xBlocks = [
      makeXdata(fnCfgX15Insns.length),
      makeXdata(fnCfgX15MissingPathInsns.length),
      makeXdata(fnCfgX15MovnInsns.length),
    ];
    const xOffsets: number[] = [];
    let cursor = 0;
    for (const block of xBlocks) {
      xOffsets.push(SYNTHETIC_PE_XDATA_RVA + cursor);
      cursor += block.length;
    }
    const pdata = Buffer.concat([
      packArm64PdataXdata(fnCfgX15Rva, xOffsets[0]!),
      packArm64PdataXdata(fnCfgX15MissingPathRva, xOffsets[1]!),
      packArm64PdataXdata(fnCfgX15MovnRva, xOffsets[2]!),
    ]);
    const image = parsePeImage(syntheticPeArm64({ text, pdata, xdata: Buffer.concat(xBlocks) }));
    const chkstkSet = new Set([chkstkRva]);

    const cfgX15 = measurePeFunctionStackBytes(image, fnCfgX15Rva, "codex_3_cfg_x15", chkstkSet);
    expect(cfgX15.probedBytes).toBe(300_000);
    expect(cfgX15.totalBytes).toBe(300_032);

    expect(() =>
      measurePeFunctionStackBytes(image, fnCfgX15MissingPathRva, "cfg_x15_missing_path", chkstkSet),
    ).toThrow(PeStackDecodeError);
    expect(() =>
      measurePeFunctionStackBytes(image, fnCfgX15MovnRva, "cfg_x15_movn", chkstkSet),
    ).toThrow(PeStackDecodeError);
  });

  it("computes exact ARM64 packed unwind prolog length for CR=3, RegI=2, RegF=0, H=0, frameSize=64 (Codex #12)", () => {
    const chkstkRva = SYNTHETIC_PE_TEXT_RVA;
    const text = Buffer.alloc(0x80, 0);
    ARM64_RET.copy(text, 0);
    const arm64Cbz = (reg: number, offsetInsns: number): Buffer =>
      arm64Insn((0xb4000000 | ((offsetInsns & 0x7ffff) << 5) | (reg & 0x1f)) >>> 0);
    const arm64B = (offsetInsns: number): Buffer =>
      arm64Insn((0x14000000 | (offsetInsns & 0x03ffffff)) >>> 0);

    const fnPackedCr3Rva = chkstkRva + 0x20;
    const fnPackedCr3Insns = Buffer.concat([
      arm64Insn(0xa9bf53f3), // +0: stp x19, x20, [sp, #-16]!
      arm64Insn(0xa9bd7bfd), // +4: stp x29, x30, [sp, #-48]!
      arm64Insn(0x910003fd), // +8: mov x29, sp (exact 12B prolog!)
      arm64Cbz(0, 5), // +12: cbz x0, +20 (-> +32 second probe)
      arm64MovzX15(9375), // +16: first 150K probe
      arm64Bl(fnPackedCr3Rva + 20, chkstkRva), // +20
      ARM64_SUB_SP_X15_LSL4, // +24
      arm64B(4), // +28: b +16 (-> +44 epilogue)
      arm64MovzX15(9375), // +32: second 150K probe (mutually exclusive!)
      arm64Bl(fnPackedCr3Rva + 36, chkstkRva), // +36
      ARM64_SUB_SP_X15_LSL4, // +40
      ARM64_RET, // +44 (epilogue)
    ]);
    fnPackedCr3Insns.copy(text, fnPackedCr3Rva - chkstkRva);

    const pdata = packArm64PdataPacked({
      beginAddress: fnPackedCr3Rva,
      flag: 1,
      functionLengthBytes: fnPackedCr3Insns.length,
      regI: 2,
      regF: 0,
      homed: false,
      cr: 3,
      frameSizeBytes: 64,
    });
    const image = parsePeImage(syntheticPeArm64({ text, pdata }));
    const packedCr3 = measurePeFunctionStackBytes(
      image,
      fnPackedCr3Rva,
      "codex_12_packed_cr3",
      new Set([chkstkRva]),
    );
    expect(packedCr3.probedBytes).toBe(150_000);
    expect(packedCr3.totalBytes).toBe(150_064);
  });

  it("rejects x64 SIMD-to-GPR and GPR RSP writes in isVerifiedFramelessLeaf (Codex #7)", () => {
    const codex7Body = Buffer.from([
      0x66, 0x48, 0x0f, 0x6e, 0xcc, 0x48, 0x8d, 0x84, 0x24, 0x20, 0x6c, 0xfb, 0xff, 0x66, 0x48,
      0x0f, 0x6e, 0xc0, 0x66, 0x48, 0x0f, 0x7e, 0xc4, 0x66, 0x48, 0x0f, 0x7e, 0xcc, 0xc3,
    ]);
    const movRspImm = Buffer.from([
      0x48, 0xbc, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xc3,
    ]);
    const bswapRsp = Buffer.from([0x48, 0x0f, 0xcc, 0xc3]);
    const pextrwRsp = Buffer.from([0x66, 0x0f, 0xc5, 0xe0, 0x00, 0xc3]);
    const pmovmskbRsp = Buffer.from([0x66, 0x0f, 0xd7, 0xe0, 0xc3]);

    const text = Buffer.alloc(0x100, 0x90);
    codex7Body.copy(text, 0);
    movRspImm.copy(text, 0x40);
    bswapRsp.copy(text, 0x60);
    pextrwRsp.copy(text, 0x80);
    pmovmskbRsp.copy(text, 0xa0);

    const img = parsePeImage(syntheticPeX64({ text }));
    expect(isVerifiedFramelessLeaf(img, SYNTHETIC_PE_TEXT_RVA, codex7Body.length)).toBe(false);
    expect(isVerifiedFramelessLeaf(img, SYNTHETIC_PE_TEXT_RVA + 0x40, movRspImm.length)).toBe(
      false,
    );
    expect(isVerifiedFramelessLeaf(img, SYNTHETIC_PE_TEXT_RVA + 0x60, bswapRsp.length)).toBe(false);
    expect(isVerifiedFramelessLeaf(img, SYNTHETIC_PE_TEXT_RVA + 0x80, pextrwRsp.length)).toBe(
      false,
    );
    expect(isVerifiedFramelessLeaf(img, SYNTHETIC_PE_TEXT_RVA + 0xa0, pmovmskbRsp.length)).toBe(
      false,
    );
  });

  it("decodes prefix-aware 0x0f 0x78 EXTRQ/INSERTQ with 2 imm8 bytes vs VMREAD without imm8 (Codex #8)", () => {
    const extrqCode = Buffer.from([0x66, 0x0f, 0x78, 0xc0, 0x3d, 0x00, 0xc3]);
    const insertqCode = Buffer.from([0xf2, 0x0f, 0x78, 0xc0, 0x3d, 0x00, 0xc3]);
    expect(decodeX64Instruction(extrqCode, 0)).toMatchObject({ ok: true, nextPos: 6 });
    expect(decodeX64Instruction(insertqCode, 0)).toMatchObject({ ok: true, nextPos: 6 });
    expect(decodeX64Instruction(Buffer.from([0x0f, 0x78, 0xc0, 0xc3]), 0)).toMatchObject({
      ok: true,
      nextPos: 3,
    });
  });

  it("rejects mov sp, x29 stack reset when x29 is modified after the prologue (Claude #1)", () => {
    const chkstkRva = SYNTHETIC_PE_TEXT_RVA;
    const text = Buffer.alloc(0x100, 0);
    ARM64_RET.copy(text, 0);

    const ARM64_MOV_SP_X29 = arm64Insn(0x910003bf);
    const ARM64_MOV_X29_SP = arm64Insn(0x910003fd);
    const ARM64_LDP_FP_LR_POST32 = arm64Insn(0xa8c27bfd);
    const arm64Bne = (offsetInsns: number): Buffer =>
      arm64Insn((0x54000001 | ((offsetInsns & 0x7ffff) << 5)) >>> 0);

    // (a) Post-prologue mov x29, sp between probe and mov sp, x29 -> UNRESOLVED_CHKSTK_PROBE
    const fnClobberX29Rva = chkstkRva + 0x20;
    const fnClobberX29Insns = Buffer.concat([
      arm64Insn(0xa9be7bfd), // +0: stp x29, x30, [sp, #-32]!
      ARM64_MOV_X29_SP, // +4: mov x29, sp (prolog = 8 B)
      arm64MovzX15(9375), // +8
      arm64Bl(fnClobberX29Rva + 12, chkstkRva), // +12
      ARM64_SUB_SP_X15_LSL4, // +16 (150,000)
      ARM64_MOV_X29_SP, // +20: post-prologue write to x29
      ARM64_MOV_SP_X29, // +24: MUST fail closed when x29 was clobbered
      arm64Bne(-5), // +28: b.ne -20 (-> +8)
      ARM64_RET, // +32
    ]);
    fnClobberX29Insns.copy(text, fnClobberX29Rva - chkstkRva);

    // (b) Bounded loop with mov sp, x29 followed by epilogue ldp x29, x30 AFTER loop still passes
    const fnValidEpilogLdpRva = chkstkRva + 0x80;
    const fnValidEpilogLdpInsns = Buffer.concat([
      arm64Insn(0xa9be7bfd), // +0
      ARM64_MOV_X29_SP, // +4 (prolog = 8 B)
      arm64MovzX15(9375), // +8
      arm64Bl(fnValidEpilogLdpRva + 12, chkstkRva), // +12
      ARM64_SUB_SP_X15_LSL4, // +16
      ARM64_MOV_SP_X29, // +20
      arm64Bne(-4), // +24: b.ne -16 (-> +8)
      ARM64_LDP_FP_LR_POST32, // +28: epilogue restores x29 after loop, never reaches +20
      ARM64_RET, // +32
    ]);
    fnValidEpilogLdpInsns.copy(text, fnValidEpilogLdpRva - chkstkRva);

    const makeXdata = (len: number): Buffer =>
      packArm64Xdata({ functionLengthBytes: len, opcodes: [0x83, 0xe1, 0xe4] });
    const x0 = makeXdata(fnClobberX29Insns.length);
    const x1 = makeXdata(fnValidEpilogLdpInsns.length);
    const pdata = Buffer.concat([
      packArm64PdataXdata(fnClobberX29Rva, SYNTHETIC_PE_XDATA_RVA),
      packArm64PdataXdata(fnValidEpilogLdpRva, SYNTHETIC_PE_XDATA_RVA + x0.length),
    ]);
    const image = parsePeImage(syntheticPeArm64({ text, pdata, xdata: Buffer.concat([x0, x1]) }));
    const chkstkSet = new Set([chkstkRva]);

    let clobberError: unknown;
    try {
      measurePeFunctionStackBytes(image, fnClobberX29Rva, "claude_1_clobbered_x29", chkstkSet);
    } catch (error) {
      clobberError = error;
    }
    expect(clobberError).toBeInstanceOf(PeStackDecodeError);
    expect((clobberError as PeStackDecodeError).code).toBe("UNRESOLVED_CHKSTK_PROBE");

    const validLoop = measurePeFunctionStackBytes(
      image,
      fnValidEpilogLdpRva,
      "valid_loop_with_epilogue_ldp",
      chkstkSet,
    );
    expect(validLoop.probedBytes).toBe(150_000);
    expect(validLoop.totalBytes).toBe(150_032);
  });

  it("tracks post-prologue sub sp, sp, #imm in ARM64 worklist and rejects unbounded probe+sub+add loops (Codex #3)", () => {
    const chkstkRva = SYNTHETIC_PE_TEXT_RVA;
    const text = Buffer.alloc(0x100, 0);
    ARM64_RET.copy(text, 0);

    const ARM64_SUB_SP_16 = arm64Insn(0xd10043ff);
    const ARM64_ADD_SP_16 = arm64Insn(0x910043ff);
    const ARM64_ADD_SP_32 = arm64Insn(0x910083ff);
    const arm64Bne = (offsetInsns: number): Buffer =>
      arm64Insn((0x54000001 | ((offsetInsns & 0x7ffff) << 5)) >>> 0);

    // (a) Loop repeating probe 16; sub sp, sp, #16; add sp, sp, #16 has +16 net growth -> UNBOUNDED_LOOP_CHKSTK_PROBE
    const fnLoopSubAddRva = chkstkRva + 0x20;
    const fnLoopSubAddInsns = Buffer.concat([
      arm64Insn(0xa9be7bfd), // +0: stp x29, x30, [sp, #-32]!
      arm64Insn(0x910003fd), // +4: mov x29, sp (prolog = 8 B)
      arm64MovzX15(1), // +8: 16 B probe
      arm64Bl(fnLoopSubAddRva + 12, chkstkRva), // +12
      ARM64_SUB_SP_X15_LSL4, // +16
      ARM64_SUB_SP_16, // +20
      ARM64_ADD_SP_16, // +24
      arm64Bne(-5), // +28: b.ne -20 (-> +8)
      ARM64_RET, // +32
    ]);
    fnLoopSubAddInsns.copy(text, fnLoopSubAddRva - chkstkRva);

    // (b) Acyclic probe 16 + sub sp, sp, #16 + epilogue add sp, sp, #32 still passes at peak 32 (+32 = 64)
    const fnAcyclicSubAddRva = chkstkRva + 0x80;
    const fnAcyclicSubAddInsns = Buffer.concat([
      arm64Insn(0xa9be7bfd), // +0
      arm64Insn(0x910003fd), // +4
      arm64MovzX15(1), // +8
      arm64Bl(fnAcyclicSubAddRva + 12, chkstkRva), // +12
      ARM64_SUB_SP_X15_LSL4, // +16 (live=16)
      ARM64_SUB_SP_16, // +20 (live=32)
      ARM64_ADD_SP_32, // +24 (live=0)
      ARM64_RET, // +28
    ]);
    fnAcyclicSubAddInsns.copy(text, fnAcyclicSubAddRva - chkstkRva);

    const makeXdata = (len: number): Buffer =>
      packArm64Xdata({ functionLengthBytes: len, opcodes: [0x83, 0xe1, 0xe4] });
    const x0 = makeXdata(fnLoopSubAddInsns.length);
    const x1 = makeXdata(fnAcyclicSubAddInsns.length);
    const pdata = Buffer.concat([
      packArm64PdataXdata(fnLoopSubAddRva, SYNTHETIC_PE_XDATA_RVA),
      packArm64PdataXdata(fnAcyclicSubAddRva, SYNTHETIC_PE_XDATA_RVA + x0.length),
    ]);
    const image = parsePeImage(syntheticPeArm64({ text, pdata, xdata: Buffer.concat([x0, x1]) }));
    const chkstkSet = new Set([chkstkRva]);

    let loopSubAddError: unknown;
    try {
      measurePeFunctionStackBytes(image, fnLoopSubAddRva, "codex_3_loop_sub_add", chkstkSet);
    } catch (error) {
      loopSubAddError = error;
    }
    expect(loopSubAddError).toBeInstanceOf(PeStackDecodeError);
    expect((loopSubAddError as PeStackDecodeError).code).toBe("UNBOUNDED_LOOP_CHKSTK_PROBE");

    const acyclic = measurePeFunctionStackBytes(
      image,
      fnAcyclicSubAddRva,
      "acyclic_probe_sub_add",
      chkstkSet,
    );
    expect(acyclic.probedBytes).toBe(32);
    expect(acyclic.totalBytes).toBe(64);
  });

  it("rejects branches jumping directly onto ARM64 sub sp, sp, x15, lsl #4 bypassing bl __chkstk (Codex #4)", () => {
    const chkstkRva = SYNTHETIC_PE_TEXT_RVA;
    const text = Buffer.alloc(0x80, 0);
    ARM64_RET.copy(text, 0);
    const arm64Cbz = (reg: number, offsetInsns: number): Buffer =>
      arm64Insn((0xb4000000 | ((offsetInsns & 0x7ffff) << 5) | (reg & 0x1f)) >>> 0);

    // mov x15, x0; cbz x0, sub_off; movz x15, #1; bl __chkstk; sub_off: sub sp, sp, x15, lsl #4; ret
    const fnBypassBlRva = chkstkRva + 0x20;
    const fnBypassBlInsns = Buffer.concat([
      arm64Insn(0xa9be7bfd), // +0
      arm64Insn(0x910003fd), // +4 (prolog = 8 B)
      arm64Insn(0xaa0003ef), // +8: mov x15, x0
      arm64Cbz(0, 3), // +12: cbz x0, +12 (-> +24 sub_off)
      arm64MovzX15(1), // +16
      arm64Bl(fnBypassBlRva + 20, chkstkRva), // +20
      ARM64_SUB_SP_X15_LSL4, // +24 (sub_off)
      ARM64_RET, // +28
    ]);
    fnBypassBlInsns.copy(text, fnBypassBlRva - chkstkRva);

    const xdata = packArm64Xdata({
      functionLengthBytes: fnBypassBlInsns.length,
      opcodes: [0x83, 0xe1, 0xe4],
    });
    const pdata = packArm64PdataXdata(fnBypassBlRva, SYNTHETIC_PE_XDATA_RVA);
    const image = parsePeImage(syntheticPeArm64({ text, pdata, xdata }));
    let bypassError: unknown;
    try {
      measurePeFunctionStackBytes(image, fnBypassBlRva, "codex_4_bypass_bl", new Set([chkstkRva]));
    } catch (error) {
      bypassError = error;
    }
    expect(bypassError).toBeInstanceOf(PeStackDecodeError);
    expect((bypassError as PeStackDecodeError).code).toBe("UNRESOLVED_CHKSTK_PROBE");
  });

  it("treats ARM64 function entry (offset 0) as having an external unknown-x15 predecessor even with internal backedges (Codex #5)", () => {
    const chkstkRva = SYNTHETIC_PE_TEXT_RVA;
    const text = Buffer.alloc(0x80, 0);
    ARM64_RET.copy(text, 0);
    const arm64Cbz = (reg: number, offsetInsns: number): Buffer =>
      arm64Insn((0xb4000000 | ((offsetInsns & 0x7ffff) << 5) | (reg & 0x1f)) >>> 0);
    const arm64B = (offsetInsns: number): Buffer =>
      arm64Insn((0x14000000 | (offsetInsns & 0x03ffffff)) >>> 0);

    // +0: cbz x0, +12 (-> +12 bl); +4: movz x15, #1; +8: b -8 (-> +0); +12: bl __chkstk; +16: sub sp, sp, x15, lsl #4; +20: ret
    const fnEntryLoopRva = chkstkRva + 0x20;
    const fnEntryLoopInsns = Buffer.concat([
      arm64Cbz(0, 3), // +0: cbz x0, +12 (-> +12)
      arm64MovzX15(1), // +4
      arm64B(-2), // +8: b -8 (-> +0)
      arm64Bl(fnEntryLoopRva + 12, chkstkRva), // +12
      ARM64_SUB_SP_X15_LSL4, // +16
      ARM64_RET, // +20
    ]);
    fnEntryLoopInsns.copy(text, fnEntryLoopRva - chkstkRva);

    const xdata = packArm64Xdata({
      functionLengthBytes: fnEntryLoopInsns.length,
      opcodes: [0xe4],
    });
    const pdata = packArm64PdataXdata(fnEntryLoopRva, SYNTHETIC_PE_XDATA_RVA);
    const image = parsePeImage(syntheticPeArm64({ text, pdata, xdata }));
    let entryLoopError: unknown;
    try {
      measurePeFunctionStackBytes(
        image,
        fnEntryLoopRva,
        "codex_5_entry_backedge",
        new Set([chkstkRva]),
      );
    } catch (error) {
      entryLoopError = error;
    }
    expect(entryLoopError).toBeInstanceOf(PeStackDecodeError);
    expect((entryLoopError as PeStackDecodeError).code).toBe("UNRESOLVED_CHKSTK_PROBE");
  });

  it("fails closed on ARM64 LDRSW x15 before bl __chkstk instead of misclassifying it as a store (Claude #2)", () => {
    const chkstkRva = SYNTHETIC_PE_TEXT_RVA;
    const text = Buffer.alloc(0x80, 0);
    ARM64_RET.copy(text, 0);

    const fnLdrswRva = chkstkRva + 0x20;
    const fnLdrswInsns = Buffer.concat([
      arm64Insn(0xa9be7bfd), // +0
      arm64Insn(0x910003fd), // +4 (prolog = 8 B)
      arm64MovzX15(1), // +8
      arm64Insn(0xb980040f), // +12: ldrsw x15, [x0, #4]
      arm64Bl(fnLdrswRva + 16, chkstkRva), // +16
      ARM64_SUB_SP_X15_LSL4, // +20
      ARM64_RET, // +24
    ]);
    fnLdrswInsns.copy(text, fnLdrswRva - chkstkRva);

    const xdata = packArm64Xdata({
      functionLengthBytes: fnLdrswInsns.length,
      opcodes: [0x83, 0xe1, 0xe4],
    });
    const pdata = packArm64PdataXdata(fnLdrswRva, SYNTHETIC_PE_XDATA_RVA);
    const image = parsePeImage(syntheticPeArm64({ text, pdata, xdata }));
    let ldrswError: unknown;
    try {
      measurePeFunctionStackBytes(image, fnLdrswRva, "claude_2_ldrsw_x15", new Set([chkstkRva]));
    } catch (error) {
      ldrswError = error;
    }
    expect(ldrswError).toBeInstanceOf(PeStackDecodeError);
    expect((ldrswError as PeStackDecodeError).code).toBe("UNRESOLVED_CHKSTK_PROBE");
  });

  it("detects x64 F3 0F 1E /1 RDSSPQ/RDSSPD RSP writes while preserving ENDBR64 (Codex #11)", () => {
    const rdsspqRsp = Buffer.from([0xf3, 0x48, 0x0f, 0x1e, 0xcc, 0xc3]);
    const endbr64Leaf = Buffer.from([0xf3, 0x0f, 0x1e, 0xfa, 0xc3]);

    expect(decodeX64Instruction(rdsspqRsp, 0)).toMatchObject({
      ok: true,
      nextPos: 5,
      modifiesRsp: true,
    });
    expect(decodeX64Instruction(endbr64Leaf, 0)).toMatchObject({
      ok: true,
      nextPos: 4,
      modifiesRsp: false,
    });

    const text = Buffer.alloc(0x80, 0x90);
    rdsspqRsp.copy(text, 0);
    endbr64Leaf.copy(text, 0x40);
    const img = parsePeImage(syntheticPeX64({ text }));
    expect(isVerifiedFramelessLeaf(img, SYNTHETIC_PE_TEXT_RVA, rdsspqRsp.length)).toBe(false);
    expect(isVerifiedFramelessLeaf(img, SYNTHETIC_PE_TEXT_RVA + 0x40, endbr64Leaf.length)).toBe(
      true,
    );
  });

  it("places packed ARM64 H=1 homing stores in body when RegI=0, RegF=0, CR>=2 (Codex #12)", () => {
    const chkstkRva = SYNTHETIC_PE_TEXT_RVA;
    const text = Buffer.alloc(0x80, 0);
    ARM64_RET.copy(text, 0);

    // H=1, RegI=0, RegF=0, CR=3, frameSize=128 -> 2-insn (8 B) prologue, probe decrement at +16
    const fnHomedRva = chkstkRva + 0x20;
    const fnHomedInsns = Buffer.concat([
      arm64Insn(0xa9b87bfd), // +0: stp x29, x30, [sp, #-128]!
      arm64Insn(0x910003fd), // +4: mov x29, sp (8 B prolog)
      arm64MovzX15(9375), // +8
      arm64Bl(fnHomedRva + 12, chkstkRva), // +12
      ARM64_SUB_SP_X15_LSL4, // +16 (post-prologue!)
      ARM64_RET, // +20
    ]);
    fnHomedInsns.copy(text, fnHomedRva - chkstkRva);

    const pdata = packArm64PdataPacked({
      beginAddress: fnHomedRva,
      flag: 1,
      functionLengthBytes: fnHomedInsns.length,
      regI: 0,
      regF: 0,
      homed: true,
      cr: 3,
      frameSizeBytes: 128,
    });
    const image = parsePeImage(syntheticPeArm64({ text, pdata }));
    const measured = measurePeFunctionStackBytes(
      image,
      fnHomedRva,
      "codex_12_packed_h1_cr3",
      new Set([chkstkRva]),
    );
    expect(measured.fixedAllocBytes).toBe(128);
    expect(measured.probedBytes).toBe(150_000);
    expect(measured.totalBytes).toBe(150_128);
  });

  it("treats ARM64 unsigned-offset loads to x29 (ldr x29, [sp, #0] and ldr x29, [x0]) as clobbering x29 before mov sp, x29 (Claude #1, Codex #4)", () => {
    const chkstkRva = SYNTHETIC_PE_TEXT_RVA;
    const text = Buffer.alloc(0x140, 0);
    ARM64_RET.copy(text, 0);

    const ARM64_MOV_SP_X29 = arm64Insn(0x910003bf);
    const arm64Bne = (offsetInsns: number): Buffer =>
      arm64Insn((0x54000001 | ((offsetInsns & 0x7ffff) << 5)) >>> 0);

    const makeFn = (baseRva: number, ldrX29Word: number): Buffer =>
      Buffer.concat([
        arm64Insn(0xa9be7bfd), // +0: stp x29, x30, [sp, #-32]!
        arm64Insn(0x910003fd), // +4: mov x29, sp (prolog = 8 B)
        arm64MovzX15(1), // +8: 16 B probe
        arm64Bl(baseRva + 12, chkstkRva), // +12
        ARM64_SUB_SP_X15_LSL4, // +16
        arm64Insn(ldrX29Word), // +20: unsigned-offset load clobbering x29
        ARM64_MOV_SP_X29, // +24
        arm64Bne(-5), // +28 -> +8
        ARM64_RET, // +32
      ]);

    const fnSpLoadRva = chkstkRva + 0x20;
    const fnSpLoadInsns = makeFn(fnSpLoadRva, 0xf94003fd); // ldr x29, [sp, #0]
    fnSpLoadInsns.copy(text, fnSpLoadRva - chkstkRva);

    const fnX0LoadRva = chkstkRva + 0x80;
    const fnX0LoadInsns = makeFn(fnX0LoadRva, 0xf940001d); // ldr x29, [x0]
    fnX0LoadInsns.copy(text, fnX0LoadRva - chkstkRva);

    const makeXdata = (len: number): Buffer =>
      packArm64Xdata({ functionLengthBytes: len, opcodes: [0x83, 0xe1, 0xe4] });
    const x0 = makeXdata(fnSpLoadInsns.length);
    const x1 = makeXdata(fnX0LoadInsns.length);
    const pdata = Buffer.concat([
      packArm64PdataXdata(fnSpLoadRva, SYNTHETIC_PE_XDATA_RVA),
      packArm64PdataXdata(fnX0LoadRva, SYNTHETIC_PE_XDATA_RVA + x0.length),
    ]);
    const image = parsePeImage(syntheticPeArm64({ text, pdata, xdata: Buffer.concat([x0, x1]) }));
    const chkstkSet = new Set([chkstkRva]);

    expect(() =>
      measurePeFunctionStackBytes(image, fnSpLoadRva, "ldr_x29_sp0", chkstkSet),
    ).toThrowError(PeStackDecodeError);
    expect(() =>
      measurePeFunctionStackBytes(image, fnX0LoadRva, "ldr_x29_x0", chkstkSet),
    ).toThrowError(PeStackDecodeError);
  });

  it("fails closed when mov sp, x29 is reached with x29 clobbered even after add sp or on acyclic paths (Claude #2, Codex #3)", () => {
    const chkstkRva = SYNTHETIC_PE_TEXT_RVA;
    const text = Buffer.alloc(0x160, 0);
    ARM64_RET.copy(text, 0);

    const ARM64_MOV_SP_X29 = arm64Insn(0x910003bf);
    const ARM64_MOV_X29_SP = arm64Insn(0x910003fd);
    const ARM64_ADD_SP_16 = arm64Insn(0x910043ff);
    const ARM64_ADD_SP_147456 = arm64Insn(0x914093ff); // add sp, sp, #36, lsl #12
    const arm64Bne = (offsetInsns: number): Buffer =>
      arm64Insn((0x54000001 | ((offsetInsns & 0x7ffff) << 5)) >>> 0);

    // Claude #2: probe 16; mov x29, sp; add sp, sp, #16; mov sp, x29; b.ne probe
    const fnClaude2Rva = chkstkRva + 0x20;
    const fnClaude2Insns = Buffer.concat([
      arm64Insn(0xa9be7bfd), // +0
      ARM64_MOV_X29_SP, // +4 (prolog = 8 B)
      arm64MovzX15(1), // +8
      arm64Bl(fnClaude2Rva + 12, chkstkRva), // +12
      ARM64_SUB_SP_X15_LSL4, // +16
      ARM64_MOV_X29_SP, // +20: clobbers x29
      ARM64_ADD_SP_16, // +24: restores SP to 0
      ARM64_MOV_SP_X29, // +28: clobbered restore MUST fail closed
      arm64Bne(-5), // +32 -> +8
      ARM64_RET, // +36
    ]);
    fnClaude2Insns.copy(text, fnClaude2Rva - chkstkRva);

    // Codex #3: probe 147456; mov x29, sp; add sp, sp, #36, lsl #12; mov sp, x29; probe 147456
    const fnCodex3Rva = chkstkRva + 0x80;
    const fnCodex3Insns = Buffer.concat([
      arm64Insn(0xa9be7bfd), // +0
      ARM64_MOV_X29_SP, // +4 (prolog = 8 B)
      arm64MovzX15(9216), // +8 (147,456 B)
      arm64Bl(fnCodex3Rva + 12, chkstkRva), // +12
      ARM64_SUB_SP_X15_LSL4, // +16
      ARM64_MOV_X29_SP, // +20: clobbers x29
      ARM64_ADD_SP_147456, // +24: restores SP to 0
      ARM64_MOV_SP_X29, // +28: clobbered restore MUST fail closed
      arm64MovzX15(9216), // +32 (147,456 B)
      arm64Bl(fnCodex3Rva + 36, chkstkRva), // +36
      ARM64_SUB_SP_X15_LSL4, // +40
      ARM64_RET, // +44
    ]);
    fnCodex3Insns.copy(text, fnCodex3Rva - chkstkRva);

    const makeXdata = (len: number): Buffer =>
      packArm64Xdata({ functionLengthBytes: len, opcodes: [0x83, 0xe1, 0xe4] });
    const x0 = makeXdata(fnClaude2Insns.length);
    const x1 = makeXdata(fnCodex3Insns.length);
    const pdata = Buffer.concat([
      packArm64PdataXdata(fnClaude2Rva, SYNTHETIC_PE_XDATA_RVA),
      packArm64PdataXdata(fnCodex3Rva, SYNTHETIC_PE_XDATA_RVA + x0.length),
    ]);
    const image = parsePeImage(syntheticPeArm64({ text, pdata, xdata: Buffer.concat([x0, x1]) }));
    const chkstkSet = new Set([chkstkRva]);

    expect(() =>
      measurePeFunctionStackBytes(image, fnClaude2Rva, "claude_2_clobbered_mov_sp_x29", chkstkSet),
    ).toThrowError(PeStackDecodeError);
    expect(() =>
      measurePeFunctionStackBytes(image, fnCodex3Rva, "codex_3_acyclic_clobbered_x29", chkstkSet),
    ).toThrowError(PeStackDecodeError);
  });

  it("accounts body sub sp, sp, #imm without body probes and rejects unmodeled post-prologue SP writes (Codex #5, Codex #6, Claude #4)", () => {
    const chkstkRva = SYNTHETIC_PE_TEXT_RVA;
    const text = Buffer.alloc(0x180, 0);
    ARM64_RET.copy(text, 0);

    const ARM64_SUB_SP_16 = arm64Insn(0xd10043ff);
    const ARM64_ADD_SP_16 = arm64Insn(0x910043ff);
    const ARM64_STP_X0_X1_PRE = arm64Insn(0xa9bf07e0); // stp x0, x1, [sp, #-16]!
    const ARM64_LDP_FP_LR_POST32 = arm64Insn(0xa8c27bfd); // ldp x29, x30, [sp], #32
    const ARM64_LDR_X30_POST16 = arm64Insn(0xf84107fe); // ldr x30, [sp], #16
    const arm64Bne = (offsetInsns: number): Buffer =>
      arm64Insn((0x54000001 | ((offsetInsns & 0x7ffff) << 5)) >>> 0);

    // Codex #5: 32 B save + 262,112 B prologue probe/unwind + body sub sp, sp, #16; add sp, sp, #16; ret -> 262,160 B
    const fnCodex5Rva = chkstkRva + 0x20;
    const fnCodex5Insns = Buffer.concat([
      arm64Insn(0xa9be7bfd), // +0: stp x29, x30, [sp, #-32]!
      arm64MovzX15(16382), // +4: 262,112 B
      arm64Bl(fnCodex5Rva + 8, chkstkRva), // +8
      ARM64_SUB_SP_X15_LSL4, // +12 (prolog = 16 B)
      ARM64_SUB_SP_16, // +16: post-prologue sub sp, sp, #16
      ARM64_ADD_SP_16, // +20
      ARM64_LDP_FP_LR_POST32, // +24: positive post-index epilogue restore
      ARM64_RET, // +28
    ]);
    fnCodex5Insns.copy(text, fnCodex5Rva - chkstkRva);

    // Codex #6 / Claude #4: loop of probe 16; stp x0, x1, [sp, #-16]!; add sp, sp, #16; b.ne probe -> PeStackDecodeError
    const fnCodex6Rva = chkstkRva + 0x80;
    const fnCodex6Insns = Buffer.concat([
      arm64Insn(0xa9be7bfd), // +0: stp x29, x30, [sp, #-32]!
      arm64Insn(0x910003fd), // +4: mov x29, sp (prolog = 8 B)
      arm64MovzX15(1), // +8
      arm64Bl(fnCodex6Rva + 12, chkstkRva), // +12
      ARM64_SUB_SP_X15_LSL4, // +16
      ARM64_STP_X0_X1_PRE, // +20: unmodeled pre-index SP write
      ARM64_ADD_SP_16, // +24
      arm64Bne(-5), // +28 -> +8
      ARM64_RET, // +32
    ]);
    fnCodex6Insns.copy(text, fnCodex6Rva - chkstkRva);

    // Keep normal epilogue cleanly testing ldr x30, [sp], #16 with 16-byte save_fplr_x prolog
    const fnNormalEpilogueRva = chkstkRva + 0xe0;
    const fnNormalEpilogueInsns = Buffer.concat([
      arm64Insn(0xa9bf7bfd), // +0: stp x29, x30, [sp, #-16]!
      ARM64_LDR_X30_POST16, // +4: positive single-reg post-index epilogue restore
      ARM64_RET, // +8
    ]);
    fnNormalEpilogueInsns.copy(text, fnNormalEpilogueRva - chkstkRva);

    const x0 = packArm64Xdata({
      functionLengthBytes: fnCodex5Insns.length,
      opcodes: [0xe0, 0x00, 0x3f, 0xfe, 0xe3, 0xe3, 0x83, 0xe4],
    });
    const x1 = packArm64Xdata({
      functionLengthBytes: fnCodex6Insns.length,
      opcodes: [0x83, 0xe1, 0xe4],
    });
    const x2Clean = packArm64Xdata({
      functionLengthBytes: fnNormalEpilogueInsns.length,
      opcodes: [0x81, 0xe4],
    });

    const pdata = Buffer.concat([
      packArm64PdataXdata(fnCodex5Rva, SYNTHETIC_PE_XDATA_RVA),
      packArm64PdataXdata(fnCodex6Rva, SYNTHETIC_PE_XDATA_RVA + x0.length),
      packArm64PdataXdata(fnNormalEpilogueRva, SYNTHETIC_PE_XDATA_RVA + x0.length + x1.length),
    ]);
    const image = parsePeImage(
      syntheticPeArm64({ text, pdata, xdata: Buffer.concat([x0, x1, x2Clean]) }),
    );
    const chkstkSet = new Set([chkstkRva]);

    const m5 = measurePeFunctionStackBytes(image, fnCodex5Rva, "codex_5_body_sub_sp", chkstkSet);
    expect(m5.totalBytes).toBe(262_160);

    expect(() =>
      measurePeFunctionStackBytes(image, fnCodex6Rva, "codex_6_unmodeled_stp_loop", chkstkSet),
    ).toThrowError(PeStackDecodeError);

    const mNormal = measurePeFunctionStackBytes(
      image,
      fnNormalEpilogueRva,
      "normal_post_index_ldr_epilogue",
      chkstkSet,
    );
    expect(mNormal.totalBytes).toBe(16);
  });

  it("computes packed ARM64 prolog bytes accurately when RegI === 1 && CR === 1 (Codex #11)", () => {
    const chkstkRva = SYNTHETIC_PE_TEXT_RVA;
    const text = Buffer.alloc(0x80, 0);
    ARM64_RET.copy(text, 0);

    // 64-byte packed frame RegI=1, CR=1: sub sp, #16; stp x19, x30, [sp]; sub sp, #48; probe 262,080; ret -> 262,144
    const fnPackedRva = chkstkRva + 0x20;
    const fnPackedInsns = Buffer.concat([
      arm64Insn(0xd10043ff), // +0: sub sp, sp, #16
      arm64Insn(0xa9007bf3), // +4: stp x19, x30, [sp]
      arm64Insn(0xd100c3ff), // +8: sub sp, sp, #48 (3-insn, 12-byte prolog!)
      arm64MovzX15(16380), // +12: 262,080 B
      arm64Bl(fnPackedRva + 16, chkstkRva), // +16
      ARM64_SUB_SP_X15_LSL4, // +20
      ARM64_RET, // +24
    ]);
    fnPackedInsns.copy(text, fnPackedRva - chkstkRva);

    const pdata = packArm64PdataPacked({
      beginAddress: fnPackedRva,
      flag: 1,
      functionLengthBytes: fnPackedInsns.length,
      regI: 1,
      regF: 0,
      homed: false,
      cr: 1,
      frameSizeBytes: 64,
    });
    const image = parsePeImage(syntheticPeArm64({ text, pdata }));
    const measured = measurePeFunctionStackBytes(
      image,
      fnPackedRva,
      "codex_11_packed_regi1_cr1",
      new Set([chkstkRva]),
    );
    expect(measured.probedBytes).toBe(262_080);
    expect(measured.totalBytes).toBe(262_144);
  });

  it("allows non-writeback stores of x15 (str x15, [sp, #16]) during x15 backward walk (Codex #12)", () => {
    const chkstkRva = SYNTHETIC_PE_TEXT_RVA;
    const text = Buffer.alloc(0x80, 0);
    ARM64_RET.copy(text, 0);

    const fnStoreX15Rva = chkstkRva + 0x20;
    const fnStoreX15Insns = Buffer.concat([
      arm64Insn(0xa9be7bfd), // +0: stp x29, x30, [sp, #-32]!
      arm64Insn(0x910003fd), // +4: mov x29, sp (prolog = 8 B)
      arm64MovzX15(1), // +8: 16 B
      arm64Insn(0xf9000bef), // +12: str x15, [sp, #16]
      arm64Bl(fnStoreX15Rva + 16, chkstkRva), // +16
      ARM64_SUB_SP_X15_LSL4, // +20
      ARM64_RET, // +24
    ]);
    fnStoreX15Insns.copy(text, fnStoreX15Rva - chkstkRva);

    const xdata = packArm64Xdata({
      functionLengthBytes: fnStoreX15Insns.length,
      opcodes: [0x83, 0xe1, 0xe4],
    });
    const pdata = packArm64PdataXdata(fnStoreX15Rva, SYNTHETIC_PE_XDATA_RVA);
    const image = parsePeImage(syntheticPeArm64({ text, pdata, xdata }));
    const measured = measurePeFunctionStackBytes(
      image,
      fnStoreX15Rva,
      "codex_12_str_x15",
      new Set([chkstkRva]),
    );
    expect(measured.probedBytes).toBe(16);
    expect(measured.totalBytes).toBe(48);
  });

  it("ignores unreachable dead-code branches targeting sub sp, sp, x15, lsl #4 after ret (Codex #13)", () => {
    const chkstkRva = SYNTHETIC_PE_TEXT_RVA;
    const text = Buffer.alloc(0x80, 0);
    ARM64_RET.copy(text, 0);

    const fnDeadBranchRva = chkstkRva + 0x20;
    const fnDeadBranchInsns = Buffer.concat([
      arm64Insn(0xa9be7bfd), // +0: stp x29, x30, [sp, #-32]!
      arm64Insn(0x910003fd), // +4: mov x29, sp (prolog = 8 B)
      arm64MovzX15(1), // +8: 16 B
      arm64Bl(fnDeadBranchRva + 12, chkstkRva), // +12
      ARM64_SUB_SP_X15_LSL4, // +16 (sub_off)
      arm64Insn(0x910043ff), // +20: add sp, sp, #16
      arm64Insn(0xa8c27bfd), // +24: ldp x29, x30, [sp], #32
      ARM64_RET, // +28
      arm64Insn((0x14000000 | (-4 & 0x03ffffff)) >>> 0), // +32: dead unreachable b +16 (sub_off)
    ]);
    fnDeadBranchInsns.copy(text, fnDeadBranchRva - chkstkRva);

    const xdata = packArm64Xdata({
      functionLengthBytes: fnDeadBranchInsns.length,
      opcodes: [0x83, 0xe1, 0xe4],
    });
    const pdata = packArm64PdataXdata(fnDeadBranchRva, SYNTHETIC_PE_XDATA_RVA);
    const image = parsePeImage(syntheticPeArm64({ text, pdata, xdata }));
    const measured = measurePeFunctionStackBytes(
      image,
      fnDeadBranchRva,
      "codex_13_dead_branch_to_sub_sp",
      new Set([chkstkRva]),
    );
    expect(measured.probedBytes).toBe(16);
    expect(measured.totalBytes).toBe(48);
  });

  it("allows probe-free ARM64 jump-table br x9 after balanced sub sp, #16; add sp, #16 (Claude #1a)", () => {
    const chkstkRva = SYNTHETIC_PE_TEXT_RVA;
    const text = Buffer.alloc(0xc0, 0);
    ARM64_RET.copy(text, 0);

    const fnRva = chkstkRva + 0x20;
    const fnInsns = Buffer.concat([
      arm64Insn(0xa9bf7bfd), // +0: stp x29, x30, [sp, #-16]!
      arm64Insn(0x910003fd), // +4: mov x29, sp (prolog = 8 B, save = 16 B)
      arm64Insn(0xd10043ff), // +8: sub sp, sp, #16
      arm64Insn(0x910043ff), // +12: add sp, sp, #16
      arm64Insn(0xd61f0120), // +16: br x9
      arm64Insn(0xa8c17bfd), // +20: ldp x29, x30, [sp], #16
      ARM64_RET, // +24
    ]);
    fnInsns.copy(text, fnRva - chkstkRva);

    // Unbalanced sub sp, #16 reaching br x9 must still fail closed.
    const fnLiveBrRva = chkstkRva + 0x60;
    const fnLiveBrInsns = Buffer.concat([
      arm64Insn(0xa9bf7bfd), // +0
      arm64Insn(0x910003fd), // +4 (prolog = 8 B)
      arm64Insn(0xd10043ff), // +8: sub sp, sp, #16
      arm64Insn(0xd61f0120), // +12: br x9 with live 16 B allocation
      ARM64_RET, // +16
    ]);
    fnLiveBrInsns.copy(text, fnLiveBrRva - chkstkRva);

    const x0 = packArm64Xdata({
      functionLengthBytes: fnInsns.length,
      opcodes: [0xe1, 0x81, 0xe4],
    });
    const x1 = packArm64Xdata({
      functionLengthBytes: fnLiveBrInsns.length,
      opcodes: [0xe1, 0x81, 0xe4],
    });
    const pdata = Buffer.concat([
      packArm64PdataXdata(fnRva, SYNTHETIC_PE_XDATA_RVA),
      packArm64PdataXdata(fnLiveBrRva, SYNTHETIC_PE_XDATA_RVA + x0.length),
    ]);
    const image = parsePeImage(syntheticPeArm64({ text, pdata, xdata: Buffer.concat([x0, x1]) }));
    const chkstkSet = new Set([chkstkRva]);
    const measured = measurePeFunctionStackBytes(image, fnRva, "claude_1a_jump_table", chkstkSet);
    expect(measured.totalBytes).toBe(32);

    let errLiveBr: unknown;
    try {
      measurePeFunctionStackBytes(image, fnLiveBrRva, "claude_1a_live_br", chkstkSet);
    } catch (error) {
      errLiveBr = error;
    }
    expect(errLiveBr).toBeInstanceOf(PeStackDecodeError);
    expect((errLiveBr as PeStackDecodeError).code).toBe("UNRESOLVED_CHKSTK_PROBE");
  });

  it("models ARM64 FP-relative sub/add sp, x29, #imm epilogues identically to mov sp, x29 (Claude #1b)", () => {
    const chkstkRva = SYNTHETIC_PE_TEXT_RVA;
    const text = Buffer.alloc(0x100, 0);
    ARM64_RET.copy(text, 0);

    const fnSubRva = chkstkRva + 0x20;
    const fnSubInsns = Buffer.concat([
      arm64Insn(0xa9bf7bfd), // +0: stp x29, x30, [sp, #-16]!
      arm64Insn(0x910003fd), // +4: mov x29, sp (prolog = 8 B, save = 16 B)
      arm64Insn(0xd10003bf), // +8: sub sp, x29, #0
      arm64Insn(0xa8c17bfd), // +12: ldp x29, x30, [sp], #16
      ARM64_RET, // +16
    ]);
    fnSubInsns.copy(text, fnSubRva - chkstkRva);

    const fnAddRva = chkstkRva + 0x60;
    const fnAddInsns = Buffer.concat([
      arm64Insn(0xa9bf7bfd), // +0
      arm64Insn(0x910003fd), // +4
      arm64Insn(0xd10043ff), // +8: sub sp, sp, #16
      arm64Insn(0x910043bf), // +12: add sp, x29, #16
      arm64Insn(0xa8c17bfd), // +16
      ARM64_RET, // +20
    ]);
    fnAddInsns.copy(text, fnAddRva - chkstkRva);

    const fnClobberedSubRva = chkstkRva + 0xa0;
    const fnClobberedSubInsns = Buffer.concat([
      arm64Insn(0xa9bf7bfd), // +0
      arm64Insn(0x910003fd), // +4
      arm64Insn(0xd10043fd), // +8: sub x29, sp, #16 (clobbers x29)
      arm64Insn(0xd10003bf), // +12: sub sp, x29, #0 (must fail closed)
      ARM64_RET, // +16
    ]);
    fnClobberedSubInsns.copy(text, fnClobberedSubRva - chkstkRva);

    const x0 = packArm64Xdata({
      functionLengthBytes: fnSubInsns.length,
      opcodes: [0xe1, 0x81, 0xe4],
    });
    const x1 = packArm64Xdata({
      functionLengthBytes: fnAddInsns.length,
      opcodes: [0xe1, 0x81, 0xe4],
    });
    const x2 = packArm64Xdata({
      functionLengthBytes: fnClobberedSubInsns.length,
      opcodes: [0xe1, 0x81, 0xe4],
    });
    const pdata = Buffer.concat([
      packArm64PdataXdata(fnSubRva, SYNTHETIC_PE_XDATA_RVA),
      packArm64PdataXdata(fnAddRva, SYNTHETIC_PE_XDATA_RVA + x0.length),
      packArm64PdataXdata(fnClobberedSubRva, SYNTHETIC_PE_XDATA_RVA + x0.length + x1.length),
    ]);
    const image = parsePeImage(
      syntheticPeArm64({ text, pdata, xdata: Buffer.concat([x0, x1, x2]) }),
    );
    const chkstkSet = new Set([chkstkRva]);
    const mSub = measurePeFunctionStackBytes(image, fnSubRva, "claude_1b_sub_sp_x29", chkstkSet);
    expect(mSub.totalBytes).toBe(16);

    const mAdd = measurePeFunctionStackBytes(image, fnAddRva, "claude_1b_add_sp_x29", chkstkSet);
    expect(mAdd.totalBytes).toBe(32);

    let errClobber: unknown;
    try {
      measurePeFunctionStackBytes(image, fnClobberedSubRva, "claude_1b_clobbered", chkstkSet);
    } catch (error) {
      errClobber = error;
    }
    expect(errClobber).toBeInstanceOf(PeStackDecodeError);
    expect((errClobber as PeStackDecodeError).code).toBe("UNRESOLVED_CHKSTK_PROBE");
  });

  it("rejects reachable mov sp, x29 when x29 is clobbered in a probe-free body (Codex #3)", () => {
    const chkstkRva = SYNTHETIC_PE_TEXT_RVA;
    const text = Buffer.alloc(0x80, 0);
    ARM64_RET.copy(text, 0);

    const fnRva = chkstkRva + 0x20;
    const fnInsns = Buffer.concat([
      arm64Insn(0xa9be7bfd), // +0: stp x29, x30, [sp, #-32]!
      arm64MovzX15(16382), // +4 (262,112 B)
      arm64Bl(fnRva + 8, chkstkRva), // +8
      ARM64_SUB_SP_X15_LSL4, // +12 (prolog = 16 B, total = 262,144 B)
      arm64Insn(0xd10043fd), // +16: sub x29, sp, #16
      arm64Insn(0x910003bf), // +20: mov sp, x29
      arm64Insn(0x910043ff), // +24: add sp, sp, #16
      arm64Insn(0xa8c27bfd), // +28: ldp x29, x30, [sp], #32
      ARM64_RET, // +32
    ]);
    fnInsns.copy(text, fnRva - chkstkRva);

    const xdata = packArm64Xdata({
      functionLengthBytes: fnInsns.length,
      opcodes: [0xe0, 0x00, 0x3f, 0xfe, 0xe3, 0xe3, 0x83, 0xe4],
    });
    const pdata = packArm64PdataXdata(fnRva, SYNTHETIC_PE_XDATA_RVA);
    const image = parsePeImage(syntheticPeArm64({ text, pdata, xdata }));
    let err: unknown;
    try {
      measurePeFunctionStackBytes(
        image,
        fnRva,
        "codex_3_no_probe_clobbered_x29",
        new Set([chkstkRva]),
      );
    } catch (error) {
      err = error;
    }
    expect(err).toBeInstanceOf(PeStackDecodeError);
    expect((err as PeStackDecodeError).code).toBe("UNRESOLVED_CHKSTK_PROBE");
  });

  it("ignores unreachable dead br x0 after ret in bounded ARM64 functions (Codex #10)", () => {
    const chkstkRva = SYNTHETIC_PE_TEXT_RVA;
    const text = Buffer.alloc(0x80, 0);
    ARM64_RET.copy(text, 0);

    const fnRva = chkstkRva + 0x20;
    const fnInsns = Buffer.concat([
      arm64Insn(0xa9be7bfd), // +0: stp x29, x30, [sp, #-32]!
      arm64Insn(0x910003fd), // +4: mov x29, sp (prolog = 8 B, save = 32 B)
      arm64Insn(0xd10043ff), // +8: sub sp, sp, #16
      arm64Insn(0x910043ff), // +12: add sp, sp, #16
      arm64Insn(0xa8c27bfd), // +16: ldp x29, x30, [sp], #32
      ARM64_RET, // +20
      arm64Insn(0xd61f0000), // +24: dead unreachable br x0 after ret
    ]);
    fnInsns.copy(text, fnRva - chkstkRva);

    const xdata = packArm64Xdata({
      functionLengthBytes: fnInsns.length,
      opcodes: [0xe1, 0x83, 0xe4],
    });
    const pdata = packArm64PdataXdata(fnRva, SYNTHETIC_PE_XDATA_RVA);
    const image = parsePeImage(syntheticPeArm64({ text, pdata, xdata }));
    const measured = measurePeFunctionStackBytes(
      image,
      fnRva,
      "codex_10_dead_br",
      new Set([chkstkRva]),
    );
    expect(measured.totalBytes).toBe(48);
  });

  it("subtracts decoded displacement on positive post-indexed ldr/ldp [sp], #imm restores in loops (Codex #7)", () => {
    const chkstkRva = SYNTHETIC_PE_TEXT_RVA;
    const text = Buffer.alloc(0xc0, 0);
    ARM64_RET.copy(text, 0);

    const fnLdrRva = chkstkRva + 0x20;
    const fnLdrInsns = Buffer.concat([
      arm64Insn(0xa9be7bfd), // +0: stp x29, x30, [sp, #-32]!
      arm64Insn(0x910003fd), // +4: mov x29, sp (prolog = 8 B, save = 32 B)
      arm64Insn(0xd10043ff), // +8: sub sp, sp, #16
      arm64Insn(0xf90003e0), // +12: str x0, [sp]
      arm64Insn(0xf84107e0), // +16: ldr x0, [sp], #16
      arm64Insn((0x54000001 | ((-3 & 0x7ffff) << 5)) >>> 0), // +20: b.ne +8
      arm64Insn(0xa8c27bfd), // +24: ldp x29, x30, [sp], #32
      ARM64_RET, // +28
    ]);
    fnLdrInsns.copy(text, fnLdrRva - chkstkRva);

    const fnLdpRva = chkstkRva + 0x60;
    const fnLdpInsns = Buffer.concat([
      arm64Insn(0xa9be7bfd), // +0: stp x29, x30, [sp, #-32]!
      arm64Insn(0x910003fd), // +4: mov x29, sp (prolog = 8 B, save = 32 B)
      arm64Insn(0xd10043ff), // +8: sub sp, sp, #16
      arm64Insn(0xa90007e0), // +12: stp x0, x1, [sp]
      arm64Insn(0xa8c107e0), // +16: ldp x0, x1, [sp], #16
      arm64Insn((0x54000001 | ((-3 & 0x7ffff) << 5)) >>> 0), // +20: b.ne +8
      arm64Insn(0xa8c27bfd), // +24: ldp x29, x30, [sp], #32
      ARM64_RET, // +28
    ]);
    fnLdpInsns.copy(text, fnLdpRva - chkstkRva);

    const x0 = packArm64Xdata({
      functionLengthBytes: fnLdrInsns.length,
      opcodes: [0xe1, 0x83, 0xe4],
    });
    const x1 = packArm64Xdata({
      functionLengthBytes: fnLdpInsns.length,
      opcodes: [0xe1, 0x83, 0xe4],
    });
    const pdata = Buffer.concat([
      packArm64PdataXdata(fnLdrRva, SYNTHETIC_PE_XDATA_RVA),
      packArm64PdataXdata(fnLdpRva, SYNTHETIC_PE_XDATA_RVA + x0.length),
    ]);
    const image = parsePeImage(syntheticPeArm64({ text, pdata, xdata: Buffer.concat([x0, x1]) }));
    const chkstkSet = new Set([chkstkRva]);
    const mLdr = measurePeFunctionStackBytes(
      image,
      fnLdrRva,
      "codex_7_post_index_ldr_loop",
      chkstkSet,
    );
    expect(mLdr.totalBytes).toBe(48);

    const mLdp = measurePeFunctionStackBytes(
      image,
      fnLdpRva,
      "codex_7_post_index_ldp_loop",
      chkstkSet,
    );
    expect(mLdp.totalBytes).toBe(48);
  });

  it("separates post-prologue body sub sp allocations from hasChkstkProbe and probedBytes (Codex #11)", () => {
    const chkstkRva = SYNTHETIC_PE_TEXT_RVA;
    const text = Buffer.alloc(0x80, 0);
    ARM64_RET.copy(text, 0);

    const fnRva = chkstkRva + 0x20;
    const fnInsns = Buffer.concat([
      arm64Insn(0xa9be7bfd), // +0: stp x29, x30, [sp, #-32]!
      arm64Insn(0x910003fd), // +4: mov x29, sp (prolog = 8 B, save = 32 B)
      arm64Insn(0xd10043ff), // +8: sub sp, sp, #16
      arm64Insn(0x910043ff), // +12: add sp, sp, #16
      arm64Insn(0xa8c27bfd), // +16: ldp x29, x30, [sp], #32
      ARM64_RET, // +20
    ]);
    fnInsns.copy(text, fnRva - chkstkRva);

    const xdata = packArm64Xdata({
      functionLengthBytes: fnInsns.length,
      opcodes: [0xe1, 0x83, 0xe4],
    });
    const pdata = packArm64PdataXdata(fnRva, SYNTHETIC_PE_XDATA_RVA);
    const image = parsePeImage(syntheticPeArm64({ text, pdata, xdata }));
    const measured = measurePeFunctionStackBytes(
      image,
      fnRva,
      "codex_11_probe_free_body_alloc",
      new Set([chkstkRva]),
    );
    expect(measured.totalBytes).toBe(48);
    expect(measured.hasChkstkProbe).toBe(false);
    expect(measured.probedBytes).toBeUndefined();
  });

  it("fails closed when ARM64 reachable jump-table br xN hides post-prologue allocations or x29/FP restores while allowing pure jump tables and dead br after ret (R8 Claude #1, Codex #2)", () => {
    const chkstkRva = SYNTHETIC_PE_TEXT_RVA;
    const text = Buffer.alloc(0x280, 0);
    ARM64_RET.copy(text, 0);

    // Claude #1: stp x29,x30,[sp,#-16]!; mov x29,sp; br x9; sub sp,sp,#4096; add sp,sp,#4096; ldp x29,x30,[sp],#16; ret
    const fnClaude1Rva = chkstkRva + 0x20;
    const fnClaude1Insns = Buffer.concat([
      arm64Insn(0xa9bf7bfd), // +0: stp x29, x30, [sp, #-16]!
      arm64Insn(0x910003fd), // +4: mov x29, sp (prolog = 8 B)
      arm64Insn(0xd61f0120), // +8: br x9
      arm64Insn(0xd14007ff), // +12: sub sp, sp, #4096 (unreachable from direct CFG)
      arm64Insn(0x914007ff), // +16: add sp, sp, #4096
      arm64Insn(0xa8c17bfd), // +20: ldp x29, x30, [sp], #16
      ARM64_RET, // +24
    ]);
    fnClaude1Insns.copy(text, fnClaude1Rva - chkstkRva);

    // Codex #2: 16B frame, sub sp,#16; add sp,#16; adr x9,case_body; br x9; case_body: sub sp,#48; str x0,[sp]; add sp,#48; ldp; ret
    const fnCodex2Rva = chkstkRva + 0x60;
    const fnCodex2Insns = Buffer.concat([
      arm64Insn(0xa9bf7bfd), // +0: stp x29, x30, [sp, #-16]!
      arm64Insn(0x910003fd), // +4: mov x29, sp (prolog = 8 B)
      arm64Insn(0xd10043ff), // +8: sub sp, sp, #16
      arm64Insn(0x910043ff), // +12: add sp, sp, #16
      arm64Insn(0x10000049), // +16: adr x9, +8 (+24)
      arm64Insn(0xd61f0120), // +20: br x9
      arm64Insn(0xd100c3ff), // +24 (case_body): sub sp, sp, #48
      arm64Insn(0xf90003e0), // +28: str x0, [sp]
      arm64Insn(0x9100c3ff), // +32: add sp, sp, #48
      arm64Insn(0xa8c17bfd), // +36: ldp x29, x30, [sp], #16
      ARM64_RET, // +40
    ]);
    fnCodex2Insns.copy(text, fnCodex2Rva - chkstkRva);

    // Reachable br x9 alongside post-prologue x29 write + FP-relative SP restore must fail closed.
    const fnX29FpRva = chkstkRva + 0xb0;
    const fnX29FpInsns = Buffer.concat([
      arm64Insn(0xa9bf7bfd), // +0: stp x29, x30, [sp, #-16]!
      arm64Insn(0x910003fd), // +4: mov x29, sp (prolog = 8 B)
      arm64Insn(0xd61f0120), // +8: br x9
      arm64Insn(0xd10043fd), // +12: sub x29, sp, #16 (writes x29)
      ARM64_RET, // +16
      arm64Insn(0x910003bf), // +20: mov sp, x29 (FP-relative SP restore)
      arm64Insn(0xa8c17bfd), // +24: ldp x29, x30, [sp], #16
      ARM64_RET, // +28
    ]);
    fnX29FpInsns.copy(text, fnX29FpRva - chkstkRva);

    // Reachable br x9 alongside unreachable unmodeled SP write (str x0, [sp, #-16]!) must fail closed.
    const fnUnmodeledBrRva = chkstkRva + 0xf0;
    const fnUnmodeledBrInsns = Buffer.concat([
      arm64Insn(0xa9bf7bfd), // +0: stp x29, x30, [sp, #-16]!
      arm64Insn(0x910003fd), // +4: mov x29, sp (prolog = 8 B)
      arm64Insn(0xd61f0120), // +8: br x9
      arm64Insn(0xf81f0fe0), // +12: str x0, [sp, #-16]!
      arm64Insn(0xa8c17bfd), // +16: ldp x29, x30, [sp], #16
      ARM64_RET, // +20
    ]);
    fnUnmodeledBrInsns.copy(text, fnUnmodeledBrRva - chkstkRva);

    // Pure jump-table function with zero body SP writes in case blocks passes.
    const fnPureJtRva = chkstkRva + 0x130;
    const fnPureJtInsns = Buffer.concat([
      arm64Insn(0xa9bf7bfd), // +0: stp x29, x30, [sp, #-16]!
      arm64Insn(0x910003fd), // +4: mov x29, sp (prolog = 8 B, save = 16 B)
      arm64Insn(0x10000049), // +8: adr x9, +8 (+16)
      arm64Insn(0xd61f0120), // +12: br x9
      arm64Insn(0x11000400), // +16: add w0, w0, #1
      arm64Insn(0xa8c17bfd), // +20: ldp x29, x30, [sp], #16
      ARM64_RET, // +24
    ]);
    fnPureJtInsns.copy(text, fnPureJtRva - chkstkRva);

    // Dead br x9 after ret stays ignored and passes.
    const fnDeadBrSubRva = chkstkRva + 0x170;
    const fnDeadBrSubInsns = Buffer.concat([
      arm64Insn(0xa9bf7bfd), // +0: stp x29, x30, [sp, #-16]!
      arm64Insn(0x910003fd), // +4: mov x29, sp (prolog = 8 B, save = 16 B)
      arm64Insn(0xa8c17bfd), // +8: ldp x29, x30, [sp], #16
      ARM64_RET, // +12
      arm64Insn(0xd61f0120), // +16: dead br x9 after ret
      arm64Insn(0xd14007ff), // +20: dead sub sp, sp, #4096 after dead br
      ARM64_RET, // +24
    ]);
    fnDeadBrSubInsns.copy(text, fnDeadBrSubRva - chkstkRva);

    const xdatas = [
      packArm64Xdata({ functionLengthBytes: fnClaude1Insns.length, opcodes: [0xe1, 0x81, 0xe4] }),
      packArm64Xdata({ functionLengthBytes: fnCodex2Insns.length, opcodes: [0xe1, 0x81, 0xe4] }),
      packArm64Xdata({ functionLengthBytes: fnX29FpInsns.length, opcodes: [0xe1, 0x81, 0xe4] }),
      packArm64Xdata({
        functionLengthBytes: fnUnmodeledBrInsns.length,
        opcodes: [0xe1, 0x81, 0xe4],
      }),
      packArm64Xdata({ functionLengthBytes: fnPureJtInsns.length, opcodes: [0xe1, 0x81, 0xe4] }),
      packArm64Xdata({ functionLengthBytes: fnDeadBrSubInsns.length, opcodes: [0xe1, 0x81, 0xe4] }),
    ];
    let xOff = 0;
    const rvas = [
      fnClaude1Rva,
      fnCodex2Rva,
      fnX29FpRva,
      fnUnmodeledBrRva,
      fnPureJtRva,
      fnDeadBrSubRva,
    ];
    const pdataEntries = rvas.map((rva, idx) => {
      const entry = packArm64PdataXdata(rva, SYNTHETIC_PE_XDATA_RVA + xOff);
      xOff += xdatas[idx]!.length;
      return entry;
    });
    const image = parsePeImage(
      syntheticPeArm64({
        text,
        pdata: Buffer.concat(pdataEntries),
        xdata: Buffer.concat(xdatas),
      }),
    );
    const chkstkSet = new Set([chkstkRva]);

    for (const [rva, name] of [
      [fnClaude1Rva, "r8_claude_1_br_hidden_sub_sp"],
      [fnCodex2Rva, "r8_codex_2_br_case_body_alloc"],
      [fnX29FpRva, "r8_br_x29_clobber_and_fp_restore"],
      [fnUnmodeledBrRva, "r8_br_unreachable_unmodeled_sp"],
    ] as const) {
      let caught: unknown;
      try {
        measurePeFunctionStackBytes(image, rva, name, chkstkSet);
      } catch (error) {
        caught = error;
      }
      expect(caught, name).toBeInstanceOf(PeStackDecodeError);
      expect((caught as PeStackDecodeError).code, name).toBe("UNRESOLVED_CHKSTK_PROBE");
    }

    const pureMeasured = measurePeFunctionStackBytes(
      image,
      fnPureJtRva,
      "r8_pure_jump_table",
      chkstkSet,
    );
    expect(pureMeasured.totalBytes).toBe(16);

    const deadMeasured = measurePeFunctionStackBytes(
      image,
      fnDeadBrSubRva,
      "r8_dead_br_after_ret",
      chkstkSet,
    );
    expect(deadMeasured.totalBytes).toBe(16);
  });

  it("rejects non-zero ARM64 sub sp, x29, #imm while allowing mov sp, x29, add sp, x29, #imm, and sub sp, x29, #0 (R8 Claude #2, Codex #3)", () => {
    const chkstkRva = SYNTHETIC_PE_TEXT_RVA;
    const text = Buffer.alloc(0x180, 0);
    ARM64_RET.copy(text, 0);

    const fnSub4080Rva = chkstkRva + 0x20;
    const fnSub4080Insns = Buffer.concat([
      arm64Insn(0xa9bf7bfd), // +0: stp x29, x30, [sp, #-16]!
      arm64Insn(0x910003fd), // +4: mov x29, sp (prolog = 8 B)
      arm64Insn(0xd13fc3bf), // +8: sub sp, x29, #4080
      arm64Insn(0xa8c17bfd), // +12: ldp x29, x30, [sp], #16
      ARM64_RET, // +16
    ]);
    fnSub4080Insns.copy(text, fnSub4080Rva - chkstkRva);

    const fnSub16Rva = chkstkRva + 0x50;
    const fnSub16Insns = Buffer.concat([
      arm64Insn(0xa9bf7bfd), // +0: stp x29, x30, [sp, #-16]!
      arm64Insn(0x910003fd), // +4: mov x29, sp (prolog = 8 B)
      arm64Insn(0xd10043bf), // +8: sub sp, x29, #16
      arm64Insn(0xa8c17bfd), // +12: ldp x29, x30, [sp], #16
      ARM64_RET, // +16
    ]);
    fnSub16Insns.copy(text, fnSub16Rva - chkstkRva);

    const fnMovSpRva = chkstkRva + 0x80;
    const fnMovSpInsns = Buffer.concat([
      arm64Insn(0xa9bf7bfd), // +0
      arm64Insn(0x910003fd), // +4
      arm64Insn(0xd10043ff), // +8: sub sp, sp, #16
      arm64Insn(0x910003bf), // +12: mov sp, x29
      arm64Insn(0xa8c17bfd), // +16
      ARM64_RET, // +20
    ]);
    fnMovSpInsns.copy(text, fnMovSpRva - chkstkRva);

    const fnAdd16Rva = chkstkRva + 0xb0;
    const fnAdd16Insns = Buffer.concat([
      arm64Insn(0xa9bf7bfd), // +0
      arm64Insn(0x910003fd), // +4
      arm64Insn(0xd10043ff), // +8: sub sp, sp, #16
      arm64Insn(0x910043bf), // +12: add sp, x29, #16
      arm64Insn(0xa8c17bfd), // +16
      ARM64_RET, // +20
    ]);
    fnAdd16Insns.copy(text, fnAdd16Rva - chkstkRva);

    const fnSubZeroRva = chkstkRva + 0xe0;
    const fnSubZeroInsns = Buffer.concat([
      arm64Insn(0xa9bf7bfd), // +0
      arm64Insn(0x910003fd), // +4
      arm64Insn(0xd10043ff), // +8: sub sp, sp, #16
      arm64Insn(0xd10003bf), // +12: sub sp, x29, #0
      arm64Insn(0xa8c17bfd), // +16
      ARM64_RET, // +20
    ]);
    fnSubZeroInsns.copy(text, fnSubZeroRva - chkstkRva);

    const fnSubZeroLsl12Rva = chkstkRva + 0x110;
    const fnSubZeroLsl12Insns = Buffer.concat([
      arm64Insn(0xa9bf7bfd), // +0
      arm64Insn(0x910003fd), // +4
      arm64Insn(0xd10043ff), // +8: sub sp, sp, #16
      arm64Insn(0xd14003bf), // +12: sub sp, x29, #0, lsl #12
      arm64Insn(0xa8c17bfd), // +16
      ARM64_RET, // +20
    ]);
    fnSubZeroLsl12Insns.copy(text, fnSubZeroLsl12Rva - chkstkRva);

    const xdatas = [
      packArm64Xdata({ functionLengthBytes: fnSub4080Insns.length, opcodes: [0xe1, 0x81, 0xe4] }),
      packArm64Xdata({ functionLengthBytes: fnSub16Insns.length, opcodes: [0xe1, 0x81, 0xe4] }),
      packArm64Xdata({ functionLengthBytes: fnMovSpInsns.length, opcodes: [0xe1, 0x81, 0xe4] }),
      packArm64Xdata({ functionLengthBytes: fnAdd16Insns.length, opcodes: [0xe1, 0x81, 0xe4] }),
      packArm64Xdata({ functionLengthBytes: fnSubZeroInsns.length, opcodes: [0xe1, 0x81, 0xe4] }),
      packArm64Xdata({
        functionLengthBytes: fnSubZeroLsl12Insns.length,
        opcodes: [0xe1, 0x81, 0xe4],
      }),
    ];
    let xOff = 0;
    const rvas = [
      fnSub4080Rva,
      fnSub16Rva,
      fnMovSpRva,
      fnAdd16Rva,
      fnSubZeroRva,
      fnSubZeroLsl12Rva,
    ];
    const pdataEntries = rvas.map((rva, idx) => {
      const entry = packArm64PdataXdata(rva, SYNTHETIC_PE_XDATA_RVA + xOff);
      xOff += xdatas[idx]!.length;
      return entry;
    });
    const image = parsePeImage(
      syntheticPeArm64({
        text,
        pdata: Buffer.concat(pdataEntries),
        xdata: Buffer.concat(xdatas),
      }),
    );
    const chkstkSet = new Set([chkstkRva]);

    for (const [rva, name] of [
      [fnSub4080Rva, "r8_sub_sp_x29_4080"],
      [fnSub16Rva, "r8_sub_sp_x29_16"],
    ] as const) {
      let caught: unknown;
      try {
        measurePeFunctionStackBytes(image, rva, name, chkstkSet);
      } catch (error) {
        caught = error;
      }
      expect(caught, name).toBeInstanceOf(PeStackDecodeError);
      expect((caught as PeStackDecodeError).code, name).toBe("UNRESOLVED_CHKSTK_PROBE");
    }

    expect(
      measurePeFunctionStackBytes(image, fnMovSpRva, "r8_mov_sp_x29", chkstkSet).totalBytes,
    ).toBe(32);
    expect(
      measurePeFunctionStackBytes(image, fnAdd16Rva, "r8_add_sp_x29_16", chkstkSet).totalBytes,
    ).toBe(32);
    expect(
      measurePeFunctionStackBytes(image, fnSubZeroRva, "r8_sub_sp_x29_0", chkstkSet).totalBytes,
    ).toBe(32);
    expect(
      measurePeFunctionStackBytes(image, fnSubZeroLsl12Rva, "r8_sub_sp_x29_0_lsl12", chkstkSet)
        .totalBytes,
    ).toBe(32);
  });

  it("finds covering .pdata beginAddress without throwing for x64 and ARM64 packed/extended entries (R8 Codex #4)", () => {
    const x64Image = parsePeImage(
      syntheticPeX64({
        text: Buffer.alloc(0x80, 0xc3),
        pdata: Buffer.concat([
          packX64PdataEntry(SYNTHETIC_PE_TEXT_RVA + 0x10, SYNTHETIC_PE_TEXT_RVA + 0x30, 0),
          packX64PdataEntry(SYNTHETIC_PE_TEXT_RVA + 0x30, SYNTHETIC_PE_TEXT_RVA + 0x50, 0),
        ]),
      }),
    );
    expect(findCoveringPdataBeginAddress(x64Image, SYNTHETIC_PE_TEXT_RVA + 0x08)).toBeUndefined();
    expect(findCoveringPdataBeginAddress(x64Image, SYNTHETIC_PE_TEXT_RVA + 0x10)).toBe(
      SYNTHETIC_PE_TEXT_RVA + 0x10,
    );
    expect(findCoveringPdataBeginAddress(x64Image, SYNTHETIC_PE_TEXT_RVA + 0x34)).toBe(
      SYNTHETIC_PE_TEXT_RVA + 0x30,
    );
    expect(findCoveringPdataBeginAddress(x64Image, SYNTHETIC_PE_TEXT_RVA + 0x50)).toBeUndefined();

    const extXdata = packArm64Xdata({
      functionLengthBytes: 0x20,
      extendedHeader: true,
      opcodes: [0xe4],
    });
    const badFlagBuf = Buffer.alloc(8);
    badFlagBuf.writeUInt32LE((SYNTHETIC_PE_TEXT_RVA + 0x50) >>> 0, 0);
    badFlagBuf.writeUInt32LE(3, 4); // invalid flag=3

    const arm64Image = parsePeImage(
      syntheticPeArm64({
        text: Buffer.alloc(0x80, 0),
        pdata: Buffer.concat([
          packArm64PdataPacked({
            beginAddress: SYNTHETIC_PE_TEXT_RVA + 0x10,
            flag: 1,
            functionLengthBytes: 0x10,
            frameSizeBytes: 16,
          }),
          packArm64PdataXdata(SYNTHETIC_PE_TEXT_RVA + 0x20, SYNTHETIC_PE_XDATA_RVA),
          badFlagBuf,
          packArm64PdataXdata(SYNTHETIC_PE_TEXT_RVA + 0x70, SYNTHETIC_PE_XDATA_RVA + 0x200), // truncated xdata
        ]),
        xdata: extXdata,
      }),
    );
    expect(findCoveringPdataBeginAddress(arm64Image, SYNTHETIC_PE_TEXT_RVA + 0x14)).toBe(
      SYNTHETIC_PE_TEXT_RVA + 0x10,
    );
    expect(findCoveringPdataBeginAddress(arm64Image, SYNTHETIC_PE_TEXT_RVA + 0x28)).toBe(
      SYNTHETIC_PE_TEXT_RVA + 0x20,
    );
    expect(findCoveringPdataBeginAddress(arm64Image, SYNTHETIC_PE_TEXT_RVA + 0x40)).toBeUndefined();
    expect(findCoveringPdataBeginAddress(arm64Image, SYNTHETIC_PE_TEXT_RVA + 0x50)).toBeUndefined();
    expect(findCoveringPdataBeginAddress(arm64Image, SYNTHETIC_PE_TEXT_RVA + 0x70)).toBeUndefined();

    expect(findCoveringPdataCandidate(x64Image, SYNTHETIC_PE_TEXT_RVA + 0x10)).toEqual({
      beginAddress: SYNTHETIC_PE_TEXT_RVA + 0x10,
      malformed: false,
    });
    expect(findCoveringPdataCandidate(arm64Image, SYNTHETIC_PE_TEXT_RVA + 0x14)).toEqual({
      beginAddress: SYNTHETIC_PE_TEXT_RVA + 0x10,
      malformed: false,
    });
    expect(findCoveringPdataCandidate(arm64Image, SYNTHETIC_PE_TEXT_RVA + 0x40)).toBeUndefined();
    expect(findCoveringPdataCandidate(arm64Image, SYNTHETIC_PE_TEXT_RVA + 0x50)).toEqual({
      beginAddress: SYNTHETIC_PE_TEXT_RVA + 0x50,
      malformed: true,
    });
    expect(findCoveringPdataCandidate(arm64Image, SYNTHETIC_PE_TEXT_RVA + 0x58)).toEqual({
      beginAddress: SYNTHETIC_PE_TEXT_RVA + 0x50,
      malformed: true,
    });
    expect(findCoveringPdataCandidate(arm64Image, SYNTHETIC_PE_TEXT_RVA + 0x70)).toEqual({
      beginAddress: SYNTHETIC_PE_TEXT_RVA + 0x70,
      malformed: true,
    });
  });

  it("allows normal mov sp, x29; ldp x29, x30, [sp], #16; ret epilogues alongside reachable br x9 while rejecting clobbers reaching br or FP restore (R9 Claude #1, Codex #7)", () => {
    const chkstkRva = SYNTHETIC_PE_TEXT_RVA;
    const text = Buffer.alloc(0x180, 0);
    ARM64_RET.copy(text, 0);

    // Claude #1 positive: stp x29,x30,[sp,#-16]!; mov x29,sp; cbz x0,+8; br x9; mov sp,x29; ldp x29,x30,[sp],#16; ret
    const fnClaude1PosRva = chkstkRva + 0x20;
    const fnClaude1PosInsns = Buffer.concat([
      arm64Insn(0xa9bf7bfd), // +0: stp x29, x30, [sp, #-16]!
      arm64Insn(0x910003fd), // +4: mov x29, sp (prolog = 8 B)
      arm64Insn(0xb4000040), // +8: cbz x0, +8 (+16)
      arm64Insn(0xd61f0120), // +12: br x9
      arm64Insn(0x910003bf), // +16: mov sp, x29
      arm64Insn(0xa8c17bfd), // +20: ldp x29, x30, [sp], #16
      ARM64_RET, // +24
    ]);
    fnClaude1PosInsns.copy(text, fnClaude1PosRva - chkstkRva);

    // Codex #7 positive: pure jump-table case containing mov sp, x29; ldp x29, x30, [sp], #16; ret
    const fnCodex7PosRva = chkstkRva + 0x60;
    const fnCodex7PosInsns = Buffer.concat([
      arm64Insn(0xa9bf7bfd), // +0: stp x29, x30, [sp, #-16]!
      arm64Insn(0x910003fd), // +4: mov x29, sp (prolog = 8 B)
      arm64Insn(0x10000049), // +8: adr x9, +8 (+16)
      arm64Insn(0xd61f0120), // +12: br x9
      arm64Insn(0x910003bf), // +16: mov sp, x29 (unreachable case)
      arm64Insn(0xa8c17bfd), // +20: ldp x29, x30, [sp], #16
      ARM64_RET, // +24
    ]);
    fnCodex7PosInsns.copy(text, fnCodex7PosRva - chkstkRva);

    // Negative: reachable x29 clobber before br x9 alongside FP restore in case block
    const fnReachClobberBrRva = chkstkRva + 0xa0;
    const fnReachClobberBrInsns = Buffer.concat([
      arm64Insn(0xa9bf7bfd), // +0: stp x29, x30, [sp, #-16]!
      arm64Insn(0x910003fd), // +4: mov x29, sp (prolog = 8 B)
      arm64Insn(0xd10043bd), // +8: sub x29, x29, #16
      arm64Insn(0xd61f0120), // +12: br x9
      arm64Insn(0x910003bf), // +16: mov sp, x29
      arm64Insn(0xa8c17bfd), // +20: ldp x29, x30, [sp], #16
      ARM64_RET, // +24
    ]);
    fnReachClobberBrInsns.copy(text, fnReachClobberBrRva - chkstkRva);

    // Negative: unreachable x29 write flowing into mov sp, x29 inside jump-table case
    const fnUnreachClobberFpRva = chkstkRva + 0xe0;
    const fnUnreachClobberFpInsns = Buffer.concat([
      arm64Insn(0xa9bf7bfd), // +0: stp x29, x30, [sp, #-16]!
      arm64Insn(0x910003fd), // +4: mov x29, sp (prolog = 8 B)
      arm64Insn(0x10000049), // +8: adr x9, +8 (+16)
      arm64Insn(0xd61f0120), // +12: br x9
      arm64Insn(0xa8c17bfd), // +16: ldp x29, x30, [sp], #16 (writes x29 BEFORE mov sp, x29)
      arm64Insn(0x910003bf), // +20: mov sp, x29
      ARM64_RET, // +24
    ]);
    fnUnreachClobberFpInsns.copy(text, fnUnreachClobberFpRva - chkstkRva);

    const xdatas = [
      packArm64Xdata({
        functionLengthBytes: fnClaude1PosInsns.length,
        opcodes: [0xe1, 0x81, 0xe4],
      }),
      packArm64Xdata({ functionLengthBytes: fnCodex7PosInsns.length, opcodes: [0xe1, 0x81, 0xe4] }),
      packArm64Xdata({
        functionLengthBytes: fnReachClobberBrInsns.length,
        opcodes: [0xe1, 0x81, 0xe4],
      }),
      packArm64Xdata({
        functionLengthBytes: fnUnreachClobberFpInsns.length,
        opcodes: [0xe1, 0x81, 0xe4],
      }),
    ];
    let xOff = 0;
    const rvas = [fnClaude1PosRva, fnCodex7PosRva, fnReachClobberBrRva, fnUnreachClobberFpRva];
    const pdataEntries = rvas.map((rva, idx) => {
      const entry = packArm64PdataXdata(rva, SYNTHETIC_PE_XDATA_RVA + xOff);
      xOff += xdatas[idx]!.length;
      return entry;
    });
    const image = parsePeImage(
      syntheticPeArm64({
        text,
        pdata: Buffer.concat(pdataEntries),
        xdata: Buffer.concat(xdatas),
      }),
    );
    const chkstkSet = new Set([chkstkRva]);

    expect(
      measurePeFunctionStackBytes(image, fnClaude1PosRva, "r9_claude_1_epilogue_br", chkstkSet)
        .totalBytes,
    ).toBe(16);
    expect(
      measurePeFunctionStackBytes(image, fnCodex7PosRva, "r9_codex_7_jt_epilogue", chkstkSet)
        .totalBytes,
    ).toBe(16);

    for (const [rva, name] of [
      [fnReachClobberBrRva, "r9_reach_clobber_before_br"],
      [fnUnreachClobberFpRva, "r9_unreach_clobber_before_fp_restore"],
    ] as const) {
      let caught: unknown;
      try {
        measurePeFunctionStackBytes(image, rva, name, chkstkSet);
      } catch (error) {
        caught = error;
      }
      expect(caught, name).toBeInstanceOf(PeStackDecodeError);
      expect((caught as PeStackDecodeError).code, name).toBe("UNRESOLVED_CHKSTK_PROBE");
    }
  });

  it("rejects ARM64 post-indexed SIMD structure loads/stores (LD1..LD4, LD1R..LD4R) with Rn=31 (SP) writeback directly and inside br x9 cases (R9 Codex #2)", () => {
    const chkstkRva = SYNTHETIC_PE_TEXT_RVA;
    const text = Buffer.alloc(0x180, 0);
    ARM64_RET.copy(text, 0);

    // Codex #2 repro inside br x9 jump-table case: mov x10, #-4096; adr x9, #8; br x9; ld1 {v0.16b}, [sp], x10; add sp, sp, #4096; ldp; ret
    const fnBrLd1Rva = chkstkRva + 0x20;
    const fnBrLd1Insns = Buffer.concat([
      arm64Insn(0xa9bf7bfd), // +0: stp x29, x30, [sp, #-16]!
      arm64Insn(0x910003fd), // +4: mov x29, sp (prolog = 8 B)
      arm64Insn(0x9281ffea), // +8: mov x10, #-4096
      arm64Insn(0x10000049), // +12: adr x9, +8 (+20)
      arm64Insn(0xd61f0120), // +16: br x9
      arm64Insn(0x4cca73e0), // +20: ld1 {v0.16b}, [sp], x10
      arm64Insn(0x914007ff), // +24: add sp, sp, #4096
      arm64Insn(0xa8c17bfd), // +28: ldp x29, x30, [sp], #16
      ARM64_RET, // +32
    ]);
    fnBrLd1Insns.copy(text, fnBrLd1Rva - chkstkRva);

    // Direct reachable ld1 {v0.16b}, [sp], x10
    const fnDirectLd1Rva = chkstkRva + 0x60;
    const fnDirectLd1Insns = Buffer.concat([
      arm64Insn(0xa9bf7bfd), // +0: stp x29, x30, [sp, #-16]!
      arm64Insn(0x910003fd), // +4: mov x29, sp (prolog = 8 B)
      arm64Insn(0x9281ffea), // +8: mov x10, #-4096
      arm64Insn(0x4cca73e0), // +12: ld1 {v0.16b}, [sp], x10
      arm64Insn(0x914007ff), // +16: add sp, sp, #4096
      arm64Insn(0xa8c17bfd), // +20: ldp x29, x30, [sp], #16
      ARM64_RET, // +24
    ]);
    fnDirectLd1Insns.copy(text, fnDirectLd1Rva - chkstkRva);

    // Direct reachable single-structure replicated ld1r {v0.16b}, [sp], x10
    const fnDirectLd1rRva = chkstkRva + 0xa0;
    const fnDirectLd1rInsns = Buffer.concat([
      arm64Insn(0xa9bf7bfd), // +0: stp x29, x30, [sp, #-16]!
      arm64Insn(0x910003fd), // +4: mov x29, sp (prolog = 8 B)
      arm64Insn(0x4dcac3e0), // +8: ld1r {v0.16b}, [sp], x10
      arm64Insn(0xa8c17bfd), // +12: ldp x29, x30, [sp], #16
      ARM64_RET, // +16
    ]);
    fnDirectLd1rInsns.copy(text, fnDirectLd1rRva - chkstkRva);

    // Non-SP base ld1 {v0.16b}, [x0], x10 must pass cleanly
    const fnNonSpLd1Rva = chkstkRva + 0xe0;
    const fnNonSpLd1Insns = Buffer.concat([
      arm64Insn(0xa9bf7bfd), // +0: stp x29, x30, [sp, #-16]!
      arm64Insn(0x910003fd), // +4: mov x29, sp (prolog = 8 B)
      arm64Insn(0x4cca7000), // +8: ld1 {v0.16b}, [x0], x10
      arm64Insn(0xa8c17bfd), // +12: ldp x29, x30, [sp], #16
      ARM64_RET, // +16
    ]);
    fnNonSpLd1Insns.copy(text, fnNonSpLd1Rva - chkstkRva);

    const xdatas = [
      packArm64Xdata({ functionLengthBytes: fnBrLd1Insns.length, opcodes: [0xe1, 0x81, 0xe4] }),
      packArm64Xdata({ functionLengthBytes: fnDirectLd1Insns.length, opcodes: [0xe1, 0x81, 0xe4] }),
      packArm64Xdata({
        functionLengthBytes: fnDirectLd1rInsns.length,
        opcodes: [0xe1, 0x81, 0xe4],
      }),
      packArm64Xdata({ functionLengthBytes: fnNonSpLd1Insns.length, opcodes: [0xe1, 0x81, 0xe4] }),
    ];
    let xOff = 0;
    const rvas = [fnBrLd1Rva, fnDirectLd1Rva, fnDirectLd1rRva, fnNonSpLd1Rva];
    const pdataEntries = rvas.map((rva, idx) => {
      const entry = packArm64PdataXdata(rva, SYNTHETIC_PE_XDATA_RVA + xOff);
      xOff += xdatas[idx]!.length;
      return entry;
    });
    const image = parsePeImage(
      syntheticPeArm64({
        text,
        pdata: Buffer.concat(pdataEntries),
        xdata: Buffer.concat(xdatas),
      }),
    );
    const chkstkSet = new Set([chkstkRva]);

    for (const [rva, name] of [
      [fnBrLd1Rva, "r9_codex_2_br_ld1_sp"],
      [fnDirectLd1Rva, "r9_codex_2_direct_ld1_sp"],
      [fnDirectLd1rRva, "r9_codex_2_direct_ld1r_sp"],
    ] as const) {
      let caught: unknown;
      try {
        measurePeFunctionStackBytes(image, rva, name, chkstkSet);
      } catch (error) {
        caught = error;
      }
      expect(caught, name).toBeInstanceOf(PeStackDecodeError);
      expect((caught as PeStackDecodeError).code, name).toBe("UNRESOLVED_CHKSTK_PROBE");
    }

    expect(
      measurePeFunctionStackBytes(image, fnNonSpLd1Rva, "r9_ld1_x0_base", chkstkSet).totalBytes,
    ).toBe(16);
  });

  it("allows indirect tail-call epilogue ldp x29, x30, [sp], #16; br x30 when no post-prologue FP-relative SP restore exists (Codex #8)", () => {
    const chkstkRva = SYNTHETIC_PE_TEXT_RVA;
    const text = Buffer.alloc(0x120, 0);
    ARM64_RET.copy(text, 0);

    // Positive: jump-table indirect tail-call epilogue without any mov sp, x29
    const fnTailEpilogueRva = chkstkRva + 0x20;
    const fnTailEpilogueInsns = Buffer.concat([
      arm64Insn(0xa9bf7bfd), // +0: stp x29, x30, [sp, #-16]!
      arm64Insn(0x910003fd), // +4: mov x29, sp (prolog = 8 B)
      arm64Insn(0x10000049), // +8: adr x9, #8 (+16)
      arm64Insn(0xd61f0120), // +12: br x9
      arm64Insn(0xa8c17bfd), // +16: ldp x29, x30, [sp], #16
      arm64Insn(0xd61f03c0), // +20: br x30
    ]);
    fnTailEpilogueInsns.copy(text, fnTailEpilogueRva - chkstkRva);

    // Negative: unreachable ldp x29, x30, [sp], #16; br x30 when mov sp, x29 exists in body
    const fnTailWithFpRestoreRva = chkstkRva + 0x60;
    const fnTailWithFpRestoreInsns = Buffer.concat([
      arm64Insn(0xa9bf7bfd), // +0: stp x29, x30, [sp, #-16]!
      arm64Insn(0x910003fd), // +4: mov x29, sp (prolog = 8 B)
      arm64Insn(0xb4000080), // +8: cbz x0, #16 (+24)
      arm64Insn(0xd61f0120), // +12: br x9
      arm64Insn(0xa8c17bfd), // +16: ldp x29, x30, [sp], #16 (unreachable case)
      arm64Insn(0xd61f03c0), // +20: br x30 (unreachable indirect branch)
      arm64Insn(0x910003bf), // +24: mov sp, x29 (anyPostPrologFpRestore === true)
      arm64Insn(0xa8c17bfd), // +28: ldp x29, x30, [sp], #16
      ARM64_RET, // +32
    ]);
    fnTailWithFpRestoreInsns.copy(text, fnTailWithFpRestoreRva - chkstkRva);

    const xdatas = [
      packArm64Xdata({
        functionLengthBytes: fnTailEpilogueInsns.length,
        opcodes: [0xe1, 0x81, 0xe4],
      }),
      packArm64Xdata({
        functionLengthBytes: fnTailWithFpRestoreInsns.length,
        opcodes: [0xe1, 0x81, 0xe4],
      }),
    ];
    let xOff = 0;
    const rvas = [fnTailEpilogueRva, fnTailWithFpRestoreRva];
    const pdataEntries = rvas.map((rva, idx) => {
      const entry = packArm64PdataXdata(rva, SYNTHETIC_PE_XDATA_RVA + xOff);
      xOff += xdatas[idx]!.length;
      return entry;
    });
    const image = parsePeImage(
      syntheticPeArm64({
        text,
        pdata: Buffer.concat(pdataEntries),
        xdata: Buffer.concat(xdatas),
      }),
    );
    const chkstkSet = new Set([chkstkRva]);

    expect(
      measurePeFunctionStackBytes(image, fnTailEpilogueRva, "codex_8_tail_br_x30", chkstkSet)
        .totalBytes,
    ).toBe(16);

    let caught: unknown;
    try {
      measurePeFunctionStackBytes(
        image,
        fnTailWithFpRestoreRva,
        "codex_8_tail_br_x30_with_fp_restore",
        chkstkSet,
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PeStackDecodeError);
    expect((caught as PeStackDecodeError).code).toBe("UNRESOLVED_CHKSTK_PROBE");
  });

  it("detects post-indexed SIMD structure loads/stores with Rn=29 (x29) writeback before mov sp, x29 (Claude #1, Codex #2)", () => {
    const chkstkRva = SYNTHETIC_PE_TEXT_RVA;
    const text = Buffer.alloc(0x180, 0);
    ARM64_RET.copy(text, 0);

    // Reachable ld1 {v0.16b}, [x29], x10 followed by mov sp, x29
    const fnReachLd1X29Rva = chkstkRva + 0x20;
    const fnReachLd1X29Insns = Buffer.concat([
      arm64Insn(0xa9bf7bfd), // +0: stp x29, x30, [sp, #-16]!
      arm64Insn(0x910003fd), // +4: mov x29, sp (prolog = 8 B)
      arm64Insn(0x4cca73a0), // +8: ld1 {v0.16b}, [x29], x10
      arm64Insn(0x910003bf), // +12: mov sp, x29
      arm64Insn(0xa8c17bfd), // +16: ldp x29, x30, [sp], #16
      ARM64_RET, // +20
    ]);
    fnReachLd1X29Insns.copy(text, fnReachLd1X29Rva - chkstkRva);

    // Jump-table case containing ld1 {v0.16b}, [x29], x10 followed by mov sp, x29
    const fnJtLd1X29Rva = chkstkRva + 0x60;
    const fnJtLd1X29Insns = Buffer.concat([
      arm64Insn(0xa9bf7bfd), // +0: stp x29, x30, [sp, #-16]!
      arm64Insn(0x910003fd), // +4: mov x29, sp (prolog = 8 B)
      arm64Insn(0x10000049), // +8: adr x9, #8 (+16)
      arm64Insn(0xd61f0120), // +12: br x9
      arm64Insn(0x4cca73a0), // +16: ld1 {v0.16b}, [x29], x10
      arm64Insn(0x910003bf), // +20: mov sp, x29
      arm64Insn(0xa8c17bfd), // +24: ldp x29, x30, [sp], #16
      ARM64_RET, // +28
    ]);
    fnJtLd1X29Insns.copy(text, fnJtLd1X29Rva - chkstkRva);

    // Reachable single-structure ld1r {v0.16b}, [x29], x10 followed by mov sp, x29
    const fnReachLd1rX29Rva = chkstkRva + 0xa0;
    const fnReachLd1rX29Insns = Buffer.concat([
      arm64Insn(0xa9bf7bfd), // +0: stp x29, x30, [sp, #-16]!
      arm64Insn(0x910003fd), // +4: mov x29, sp (prolog = 8 B)
      arm64Insn(0x4dcac3a0), // +8: ld1r {v0.16b}, [x29], x10
      arm64Insn(0x910003bf), // +12: mov sp, x29
      arm64Insn(0xa8c17bfd), // +16: ldp x29, x30, [sp], #16
      ARM64_RET, // +20
    ]);
    fnReachLd1rX29Insns.copy(text, fnReachLd1rX29Rva - chkstkRva);

    // Positive control: ld1 {v0.16b}, [x0], x10 (Rn=0) followed by mov sp, x29
    const fnPosLd1X0Rva = chkstkRva + 0xe0;
    const fnPosLd1X0Insns = Buffer.concat([
      arm64Insn(0xa9bf7bfd), // +0: stp x29, x30, [sp, #-16]!
      arm64Insn(0x910003fd), // +4: mov x29, sp (prolog = 8 B)
      arm64Insn(0x4cca7000), // +8: ld1 {v0.16b}, [x0], x10
      arm64Insn(0x910003bf), // +12: mov sp, x29
      arm64Insn(0xa8c17bfd), // +16: ldp x29, x30, [sp], #16
      ARM64_RET, // +20
    ]);
    fnPosLd1X0Insns.copy(text, fnPosLd1X0Rva - chkstkRva);

    const xdatas = [
      packArm64Xdata({
        functionLengthBytes: fnReachLd1X29Insns.length,
        opcodes: [0xe1, 0x81, 0xe4],
      }),
      packArm64Xdata({ functionLengthBytes: fnJtLd1X29Insns.length, opcodes: [0xe1, 0x81, 0xe4] }),
      packArm64Xdata({
        functionLengthBytes: fnReachLd1rX29Insns.length,
        opcodes: [0xe1, 0x81, 0xe4],
      }),
      packArm64Xdata({ functionLengthBytes: fnPosLd1X0Insns.length, opcodes: [0xe1, 0x81, 0xe4] }),
    ];
    let xOff = 0;
    const rvas = [fnReachLd1X29Rva, fnJtLd1X29Rva, fnReachLd1rX29Rva, fnPosLd1X0Rva];
    const pdataEntries = rvas.map((rva, idx) => {
      const entry = packArm64PdataXdata(rva, SYNTHETIC_PE_XDATA_RVA + xOff);
      xOff += xdatas[idx]!.length;
      return entry;
    });
    const image = parsePeImage(
      syntheticPeArm64({
        text,
        pdata: Buffer.concat(pdataEntries),
        xdata: Buffer.concat(xdatas),
      }),
    );
    const chkstkSet = new Set([chkstkRva]);

    for (const [rva, name] of [
      [fnReachLd1X29Rva, "reach_ld1_x29_before_fp_restore"],
      [fnJtLd1X29Rva, "jt_ld1_x29_before_fp_restore"],
      [fnReachLd1rX29Rva, "reach_ld1r_x29_before_fp_restore"],
    ] as const) {
      let caught: unknown;
      try {
        measurePeFunctionStackBytes(image, rva, name, chkstkSet);
      } catch (error) {
        caught = error;
      }
      expect(caught, name).toBeInstanceOf(PeStackDecodeError);
      expect((caught as PeStackDecodeError).code, name).toBe("UNRESOLVED_CHKSTK_PROBE");
    }

    expect(
      measurePeFunctionStackBytes(image, fnPosLd1X0Rva, "pos_ld1_x0_before_fp_restore", chkstkSet)
        .totalBytes,
    ).toBe(16);
  });

  it("resolves generalized x64/ARM64 frameless tail targets across conditional branches, rejects SVE/unallocated/indirect/SP ops, and tightens isVerifiedFramelessLeaf to pure ret leaves (R1 Codex #1, Claude #2, Codex #4, Codex #7)", () => {
    const x64TargetA = SYNTHETIC_PE_TEXT_RVA + 0x400;
    const x64TargetB = SYNTHETIC_PE_TEXT_RVA + 0x420;
    const writeJmpRel32 = (buf: Buffer, atOff: number, fromRva: number, toRva: number): void => {
      buf.writeUInt8(0xe9, atOff);
      buf.writeInt32LE((toRva - (fromRva + 5)) | 0, atOff + 1);
    };
    const writeJccRel32 = (
      buf: Buffer,
      atOff: number,
      fromRva: number,
      op2: number,
      toRva: number,
    ): void => {
      buf.writeUInt8(0x0f, atOff);
      buf.writeUInt8(op2, atOff + 1);
      buf.writeInt32LE((toRva - (fromRva + 6)) | 0, atOff + 2);
    };

    const x64Text = Buffer.alloc(0x460, 0x90);
    // +0x00: test rcx, rcx; je x64TargetA (near 0f 84); jmp x64TargetB (multi-branch dispatcher, 14 bytes)
    Buffer.from([0x48, 0x85, 0xc9]).copy(x64Text, 0x00);
    writeJccRel32(x64Text, 0x03, SYNTHETIC_PE_TEXT_RVA + 0x03, 0x84, x64TargetA);
    writeJmpRel32(x64Text, 0x09, SYNTHETIC_PE_TEXT_RVA + 0x09, x64TargetB);

    // +0x20: short external jcc + ret fast-path (test rcx, rcx; je +0x3de -> +0x400; xor eax, eax; ret)
    // Use jcc rel8 jumping to +0x60 (outside [0x20, 0x20+8)!) + xor eax, eax; ret (8 bytes)
    const x64Rel8External = SYNTHETIC_PE_TEXT_RVA + 0x60;
    Buffer.from([
      0x48,
      0x85,
      0xc9,
      0x74,
      x64Rel8External - (SYNTHETIC_PE_TEXT_RVA + 0x25),
      0x33,
      0xc0,
      0xc3,
    ]).copy(x64Text, 0x20);

    // +0x40: duplicate targets + jrcxz/loop external branches -> deduplicated
    const x64LoopTarget = SYNTHETIC_PE_TEXT_RVA + 0x80;
    Buffer.from([
      0xe3,
      x64LoopTarget - (SYNTHETIC_PE_TEXT_RVA + 0x42), // jrcxz -> +0x80
      0xe2,
      x64LoopTarget - (SYNTHETIC_PE_TEXT_RVA + 0x44), // loop -> +0x80
    ]).copy(x64Text, 0x40);
    writeJmpRel32(x64Text, 0x44, SYNTHETIC_PE_TEXT_RVA + 0x44, x64TargetA);
    writeJmpRel32(x64Text, 0x49, SYNTHETIC_PE_TEXT_RVA + 0x49, x64TargetA);

    // +0x60: pure external jmp rel32 (must NOT satisfy isVerifiedFramelessLeaf!)
    writeJmpRel32(x64Text, 0x60, SYNTHETIC_PE_TEXT_RVA + 0x60, x64TargetA);

    // +0x80: pure external jmp rel8 (must NOT satisfy isVerifiedFramelessLeaf!)
    x64Text.writeUInt8(0xeb, 0x80);
    x64Text.writeInt8(x64Rel8External - (SYNTHETIC_PE_TEXT_RVA + 0x82), 0x81);

    // +0xa0: indirect jmp rax (must NOT satisfy isVerifiedFramelessLeaf or resolveVerifiedFramelessTailTargets!)
    Buffer.from([0xff, 0xe0]).copy(x64Text, 0xa0);

    // +0xc0: internal jcc + ret (valid pure leaf, NO tail targets)
    Buffer.from([0x48, 0x85, 0xc9, 0x74, 0x02, 0x33, 0xc0, 0xc3]).copy(x64Text, 0xc0);

    // +0xe0: sub rsp, 8 + external jcc + ret -> rejected by both
    Buffer.from([0x48, 0x83, 0xec, 0x08, 0x0f, 0x84, 0x00, 0x00, 0x00, 0x00, 0xc3]).copy(
      x64Text,
      0xe0,
    );
    writeJccRel32(x64Text, 0xe4, SYNTHETIC_PE_TEXT_RVA + 0xe4, 0x84, x64TargetA);

    x64Text.writeUInt8(0xc3, 0x400);
    x64Text.writeUInt8(0xc3, 0x420);

    const x64Img = parsePeImage(syntheticPeX64({ text: x64Text }));
    expect(resolveVerifiedFramelessTailTargets(x64Img, SYNTHETIC_PE_TEXT_RVA + 0x00, 14)).toEqual([
      x64TargetA,
      x64TargetB,
    ]);
    expect(
      resolveVerifiedFramelessTailThunkTarget(x64Img, SYNTHETIC_PE_TEXT_RVA + 0x00, 14),
    ).toBeUndefined();

    expect(resolveVerifiedFramelessTailTargets(x64Img, SYNTHETIC_PE_TEXT_RVA + 0x20, 8)).toEqual([
      x64Rel8External,
    ]);
    expect(
      resolveVerifiedFramelessTailThunkTarget(x64Img, SYNTHETIC_PE_TEXT_RVA + 0x20, 8),
    ).toBeUndefined();
    expect(isVerifiedFramelessLeaf(x64Img, SYNTHETIC_PE_TEXT_RVA + 0x20, 8)).toBe(false);

    expect(resolveVerifiedFramelessTailTargets(x64Img, SYNTHETIC_PE_TEXT_RVA + 0x40, 14)).toEqual([
      x64LoopTarget,
      x64TargetA,
    ]);

    expect(resolveVerifiedFramelessTailTargets(x64Img, SYNTHETIC_PE_TEXT_RVA + 0x60, 5)).toEqual([
      x64TargetA,
    ]);
    expect(isVerifiedFramelessLeaf(x64Img, SYNTHETIC_PE_TEXT_RVA + 0x60, 5)).toBe(false);
    expect(isVerifiedFramelessLeaf(x64Img, SYNTHETIC_PE_TEXT_RVA + 0x80, 2)).toBe(false);
    expect(isVerifiedFramelessLeaf(x64Img, SYNTHETIC_PE_TEXT_RVA + 0xa0, 2)).toBe(false);
    expect(
      resolveVerifiedFramelessTailTargets(x64Img, SYNTHETIC_PE_TEXT_RVA + 0xa0, 2),
    ).toBeUndefined();

    expect(
      resolveVerifiedFramelessTailTargets(x64Img, SYNTHETIC_PE_TEXT_RVA + 0xc0, 8),
    ).toBeUndefined();
    expect(isVerifiedFramelessLeaf(x64Img, SYNTHETIC_PE_TEXT_RVA + 0xc0, 8)).toBe(true);

    expect(
      resolveVerifiedFramelessTailTargets(x64Img, SYNTHETIC_PE_TEXT_RVA + 0xe0, 11),
    ).toBeUndefined();

    // ARM64: multi-target conditional branches, safe classes, SVE rejection, system/unallocated rejection, and pure ret leaf tightening
    const armTargetA = SYNTHETIC_PE_TEXT_RVA + 0x400;
    const armTargetB = SYNTHETIC_PE_TEXT_RVA + 0x420;
    const armTargetC = SYNTHETIC_PE_TEXT_RVA + 0x440;
    const armB = (insnRva: number, toRva: number): Buffer =>
      arm64Insn((0x14000000 | (((toRva - insnRva) / 4) & 0x03ffffff)) >>> 0);
    const armBCond = (insnRva: number, toRva: number, cond = 0): Buffer =>
      arm64Insn((0x54000000 | ((((toRva - insnRva) / 4) & 0x7ffff) << 5) | (cond & 0xf)) >>> 0);
    const armCbz = (insnRva: number, toRva: number, reg = 0): Buffer =>
      arm64Insn((0xb4000000 | ((((toRva - insnRva) / 4) & 0x7ffff) << 5) | (reg & 0x1f)) >>> 0);
    const armTbz = (insnRva: number, toRva: number, reg = 0): Buffer =>
      arm64Insn((0x36000000 | ((((toRva - insnRva) / 4) & 0x3fff) << 5) | (reg & 0x1f)) >>> 0);

    const armText = Buffer.alloc(0x460, 0);
    for (let i = 0; i < armText.length; i += 4) {
      ARM64_NOP.copy(armText, i);
    }

    // +0x00: bti c; ldr x0, [x1]; add x0, x0, x2; fadd d0, d0, d1; b.eq A; cbz x0, B; tbz x1, #0, C; b A (32 bytes)
    Buffer.concat([
      arm64Insn(0xd503245f), // bti c
      arm64Insn(0xf9400020), // ldr x0, [x1]
      arm64Insn(0x8b020000), // add x0, x0, x2
      arm64Insn(0x1e612800), // fadd d0, d0, d1
      armBCond(SYNTHETIC_PE_TEXT_RVA + 0x10, armTargetA),
      armCbz(SYNTHETIC_PE_TEXT_RVA + 0x14, armTargetB),
      armTbz(SYNTHETIC_PE_TEXT_RVA + 0x18, armTargetC, 1),
      armB(SYNTHETIC_PE_TEXT_RVA + 0x1c, armTargetA),
    ]).copy(armText, 0x00);

    // +0x40: cbz x0, armTargetA; ret (8 bytes)
    Buffer.concat([armCbz(SYNTHETIC_PE_TEXT_RVA + 0x40, armTargetA), ARM64_RET]).copy(
      armText,
      0x40,
    );

    // +0x60: SVE addvl sp, sp, #-1 (0x043f57ff); b armTargetA (8 bytes) -> MUST REJECT
    Buffer.concat([arm64Insn(0x043f57ff), armB(SYNTHETIC_PE_TEXT_RVA + 0x64, armTargetA)]).copy(
      armText,
      0x60,
    );

    // +0x80: SVE addvl sp, sp, #-1 (0x043f57ff); ret (8 bytes) -> leaf MUST REJECT
    Buffer.concat([arm64Insn(0x043f57ff), ARM64_RET]).copy(armText, 0x80);

    // +0xa0: svc #0 (0xd4000001); b armTargetA (8 bytes) -> MUST REJECT
    Buffer.concat([arm64Insn(0xd4000001), armB(SYNTHETIC_PE_TEXT_RVA + 0xa4, armTargetA)]).copy(
      armText,
      0xa0,
    );

    // +0xc0: mrs x0, tpidr_el0 (0xd53bd040); b armTargetA (8 bytes) -> MUST REJECT
    Buffer.concat([arm64Insn(0xd53bd040), armB(SYNTHETIC_PE_TEXT_RVA + 0xc4, armTargetA)]).copy(
      armText,
      0xc0,
    );

    // +0xe0: unallocated op0=1 (0x02000000); b armTargetA (8 bytes) -> MUST REJECT
    Buffer.concat([arm64Insn(0x02000000), armB(SYNTHETIC_PE_TEXT_RVA + 0xe4, armTargetA)]).copy(
      armText,
      0xe0,
    );

    // +0x100: pure external b armTargetA (4 bytes) -> leaf MUST REJECT
    armB(SYNTHETIC_PE_TEXT_RVA + 0x100, armTargetA).copy(armText, 0x100);

    // +0x120: indirect br x16 (4 bytes) -> leaf MUST REJECT
    arm64Insn(0xd61f0200).copy(armText, 0x120);

    // +0x140: internal b.eq +8 -> ret; nop; ret (12 bytes) -> valid pure leaf!
    Buffer.concat([
      armBCond(SYNTHETIC_PE_TEXT_RVA + 0x140, SYNTHETIC_PE_TEXT_RVA + 0x148),
      ARM64_NOP,
      ARM64_RET,
    ]).copy(armText, 0x140);

    ARM64_RET.copy(armText, 0x400);
    ARM64_RET.copy(armText, 0x420);
    ARM64_RET.copy(armText, 0x440);

    const armImg = parsePeImage(syntheticPeArm64({ text: armText }));
    expect(resolveVerifiedFramelessTailTargets(armImg, SYNTHETIC_PE_TEXT_RVA + 0x00, 32)).toEqual([
      armTargetA,
      armTargetB,
      armTargetC,
    ]);
    expect(
      resolveVerifiedFramelessTailThunkTarget(armImg, SYNTHETIC_PE_TEXT_RVA + 0x00, 32),
    ).toBeUndefined();

    expect(resolveVerifiedFramelessTailTargets(armImg, SYNTHETIC_PE_TEXT_RVA + 0x40, 8)).toEqual([
      armTargetA,
    ]);
    expect(isVerifiedFramelessLeaf(armImg, SYNTHETIC_PE_TEXT_RVA + 0x40, 8)).toBe(false);

    for (const badOff of [0x60, 0xa0, 0xc0, 0xe0]) {
      expect(
        resolveVerifiedFramelessTailTargets(armImg, SYNTHETIC_PE_TEXT_RVA + badOff, 8),
      ).toBeUndefined();
      expect(
        resolveVerifiedFramelessTailThunkTarget(armImg, SYNTHETIC_PE_TEXT_RVA + badOff, 8),
      ).toBeUndefined();
    }
    expect(isVerifiedFramelessLeaf(armImg, SYNTHETIC_PE_TEXT_RVA + 0x80, 8)).toBe(false);
    expect(isVerifiedFramelessLeaf(armImg, SYNTHETIC_PE_TEXT_RVA + 0x100, 4)).toBe(false);
    expect(isVerifiedFramelessLeaf(armImg, SYNTHETIC_PE_TEXT_RVA + 0x120, 4)).toBe(false);
    expect(isVerifiedFramelessLeaf(armImg, SYNTHETIC_PE_TEXT_RVA + 0x140, 12)).toBe(true);
    expect(
      resolveVerifiedFramelessTailTargets(armImg, SYNTHETIC_PE_TEXT_RVA + 0x140, 12),
    ).toBeUndefined();
  });

  it("measures LLVM Windows ARM64 FP-prologue local frames after SEH_PrologEnd alongside jump-table br xN (fixed sub sp, bl __chkstk, ORR MOVi64imm, and stack realignment)", () => {
    const chkstkRva = SYNTHETIC_PE_TEXT_RVA;
    const text = Buffer.alloc(0x400, 0);
    ARM64_RET.copy(text, 0);

    // 1) Exact LLVM SEH + jump-table pattern (bibcode_desktop_lib::run::closure$2):
    //    Prologue ends at `add x29, sp, #24` (.seh_add_fp 24; .seh_endprologue),
    //    followed by `sub sp, sp, #3584` and jump-table `br x10`, restored in packed epilogue `alloc_m 3584`.
    const fnSeh3584Rva = chkstkRva + 0x20;
    const fnSeh3584Insns = Buffer.concat([
      arm64Insn(0xa9bc53f3), // +0:  stp x19, x20, [sp, #-64]!
      arm64Insn(0xf9000bfc), // +4:  str x28, [sp, #16]
      arm64Insn(0xa901fbfd), // +8:  stp x29, x30, [sp, #24]
      arm64Insn(0x910063fd), // +12: add x29, sp, #24 (prolog = 16 B, save = 64 B)
      arm64Insn(0xd13803ff), // +16: sub sp, sp, #3584
      arm64Insn(0x910003f3), // +20: mov x19, sp
      arm64Insn(0x1000004a), // +24: adr x10, +8 (-> +32)
      arm64Insn(0xd61f0140), // +28: br x10
      arm64Insn(0x11000400), // +32: add w0, w0, #1 (jump-table arm)
      arm64Insn(0x913803ff), // +36: add sp, sp, #3584 (epilogue)
      arm64Insn(0xa941fbfd), // +40: ldp x29, x30, [sp, #24]
      arm64Insn(0xf9400bfc), // +44: ldr x28, [sp, #16]
      arm64Insn(0xa8c453f3), // +48: ldp x19, x20, [sp], #64
      ARM64_RET, // +52
    ]);
    fnSeh3584Insns.copy(text, fnSeh3584Rva - chkstkRva);

    // 2) Unpacked EpilogueScopes (e=false) + FP-prologue `bl __chkstk` (20,000 B) + callee-save `alloc_s 64`
    //    Proves additive measurement (zero false CHKSTK_ALLOC_MISMATCH) alongside jump-table `br x10`.
    const fnChkstkJtRva = chkstkRva + 0x80;
    const fnChkstkJtInsns = Buffer.concat([
      arm64Insn(0xd10103ff), // +0:  sub sp, sp, #64 (alloc_s 64 -> fixedAllocBytes = 64)
      arm64Insn(0xa9037bfd), // +4:  stp x29, x30, [sp, #48]
      arm64Insn(0x9100c3fd), // +8:  add x29, sp, #48 (prolog = 12 B)
      arm64MovzX15(1250), // +12: 1250 * 16 = 20,000 B
      arm64Bl(fnChkstkJtRva + 16, chkstkRva), // +16
      ARM64_SUB_SP_X15_LSL4, // +20
      arm64Insn(0x1000004a), // +24: adr x10, +8 (-> +32)
      arm64Insn(0xd61f0140), // +28: br x10
      arm64Insn(0x914013ff), // +32: add sp, sp, #4, lsl #12 (16,384)
      arm64Insn(0x913883ff), // +36: add sp, sp, #3616
      arm64Insn(0xa9437bfd), // +40: ldp x29, x30, [sp, #48]
      arm64Insn(0x910103ff), // +44: add sp, sp, #64
      ARM64_RET, // +48
    ]);
    fnChkstkJtInsns.copy(text, fnChkstkJtRva - chkstkRva);

    // 3) LLVM MOVi64imm emitting `ORR x15, xzr, #0x1ff00` (0xb27823ef -> 2,093,056 B) before `bl __chkstk`.
    const fnOrr64Rva = chkstkRva + 0xe0;
    const fnOrr64Insns = Buffer.concat([
      arm64Insn(0xf81e0ff3), // +0:  str x19, [sp, #-32]!
      arm64Insn(0xa9017bfd), // +4:  stp x29, x30, [sp, #16]
      arm64Insn(0x910043fd), // +8:  add x29, sp, #16 (prolog = 12 B, save = 32 B)
      arm64Insn(0xb27823ef), // +12: orr x15, xzr, #0x1ff00 (130,816 * 16 = 2,093,056 B)
      arm64Bl(fnOrr64Rva + 16, chkstkRva), // +16
      ARM64_SUB_SP_X15_LSL4, // +20
      arm64Insn(0x9147ffff), // +24: add sp, sp, #0x1ff, lsl #12
      arm64Insn(0xa9417bfd), // +28: ldp x29, x30, [sp, #16]
      arm64Insn(0xf84207f3), // +32: ldr x19, [sp], #32
      ARM64_RET, // +36
    ]);
    fnOrr64Insns.copy(text, fnOrr64Rva - chkstkRva);

    // 4) 32-bit `ORR w15, wzr, #0x100` (0x321803ef -> 4,096 B) + `MOVK w15, #1, lsl #16` (0x10100 * 16 = 1,052,672 B).
    const fnOrr32MovkRva = chkstkRva + 0x130;
    const fnOrr32MovkInsns = Buffer.concat([
      arm64Insn(0xa9bf7bfd), // +0:  stp x29, x30, [sp, #-16]!
      arm64Insn(0x910003fd), // +4:  mov x29, sp (prolog = 8 B, save = 16 B)
      arm64Insn(0x321803ef), // +8:  orr w15, wzr, #0x100
      arm64MovkX15(1, 1, true), // +12: movk w15, #1, lsl #16 -> 0x10100
      arm64Bl(fnOrr32MovkRva + 16, chkstkRva), // +16
      ARM64_SUB_SP_X15_LSL4, // +20
      arm64Insn(0x910003bf), // +24: mov sp, x29
      arm64Insn(0xa8c17bfd), // +28: ldp x29, x30, [sp], #16
      ARM64_RET, // +32
    ]);
    fnOrr32MovkInsns.copy(text, fnOrr32MovkRva - chkstkRva);

    // 5) Small realigned FP-frame (`sub x9, sp, #288; and sp, x9, #-64`) + jump-table `br x10`
    //    + `sub sp, x29, #16` epilogue matching `add_fp 16` (E=1, EpilogueOffset=0).
    //    Worst-case stack: 32 (save) + 288 + (64 - 16) = 368 B.
    const fnRealignSmallRva = chkstkRva + 0x180;
    const fnRealignSmallInsns = Buffer.concat([
      arm64Insn(0xf81e0ff3), // +0:  str x19, [sp, #-32]!
      arm64Insn(0xa9017bfd), // +4:  stp x29, x30, [sp, #16]
      arm64Insn(0x910043fd), // +8:  add x29, sp, #16 (prolog = 12 B, save = 32 B)
      arm64Insn(0xd10483e9), // +12: sub x9, sp, #288
      arm64Insn(0x927ae53f), // +16: and sp, x9, #~63
      arm64Insn(0x1000004a), // +20: adr x10, +8 (-> +28)
      arm64Insn(0xd61f0140), // +24: br x10
      arm64Insn(0xd10043bf), // +28: sub sp, x29, #16 (valid FP restore matching add_fp 16)
      arm64Insn(0xa9417bfd), // +32: ldp x29, x30, [sp, #16]
      arm64Insn(0xf84207f3), // +36: ldr x19, [sp], #32
      ARM64_RET, // +40
    ]);
    fnRealignSmallInsns.copy(text, fnRealignSmallRva - chkstkRva);

    // 6) Large realigned FP-frame (`bl __chkstk` 16,464 B + `add x15, sp, #48; and sp, x15, #-64`) + `br x10`
    //    + `sub sp, x29, #16` epilogue. No double-count of alignment padding: 32 + 16,464 = 16,496 B.
    const fnRealignLargeRva = chkstkRva + 0x1e0;
    const fnRealignLargeInsns = Buffer.concat([
      arm64Insn(0xf81e0ff3), // +0:  str x19, [sp, #-32]!
      arm64Insn(0xa9017bfd), // +4:  stp x29, x30, [sp, #16]
      arm64Insn(0x910043fd), // +8:  add x29, sp, #16 (prolog = 12 B, save = 32 B)
      arm64MovzX15(1029), // +12: 1029 * 16 = 16,464 B (16,384 + 32 + 48)
      arm64Bl(fnRealignLargeRva + 16, chkstkRva), // +16
      ARM64_SUB_SP_X15_LSL4, // +20
      arm64Insn(0x9100c3ef), // +24: add x15, sp, #48
      arm64Insn(0x927ae5ff), // +28: and sp, x15, #~63
      arm64Insn(0x1000004a), // +32: adr x10, +8 (-> +40)
      arm64Insn(0xd61f0140), // +36: br x10
      arm64Insn(0xd10043bf), // +40: sub sp, x29, #16
      arm64Insn(0xa9417bfd), // +44: ldp x29, x30, [sp, #16]
      arm64Insn(0xf84207f3), // +48: ldr x19, [sp], #32
      ARM64_RET, // +52
    ]);
    fnRealignLargeInsns.copy(text, fnRealignLargeRva - chkstkRva);

    // 7) Extra-large realigned FP-frame (Align = 8192, RealignmentPadding = 8176 >= 4096):
    //    `movz x16, #8176; add x15, sp, x16, uxtx #0; and sp, x15, #~8191` after `bl __chkstk` (24,560 B).
    const fnRealign8kRva = chkstkRva + 0x240;
    const fnRealign8kInsns = Buffer.concat([
      arm64Insn(0xf81e0ff3), // +0:  str x19, [sp, #-32]!
      arm64Insn(0xa9017bfd), // +4:  stp x29, x30, [sp, #16]
      arm64Insn(0x910043fd), // +8:  add x29, sp, #16 (prolog = 12 B, save = 32 B)
      arm64MovzX15(1535), // +12: 1535 * 16 = 24,560 B (16,384 + 8,176)
      arm64Bl(fnRealign8kRva + 16, chkstkRva), // +16
      ARM64_SUB_SP_X15_LSL4, // +20
      arm64Insn((0xd2800010 | (8176 << 5)) >>> 0), // +24: movz x16, #8176
      arm64Insn(0x8b3063ef), // +28: add x15, sp, x16, uxtx #0
      arm64Insn(0x9273c9ff), // +32: and sp, x15, #~8191
      arm64Insn(0xd10043bf), // +36: sub sp, x29, #16
      arm64Insn(0xa9417bfd), // +40: ldp x29, x30, [sp, #16]
      arm64Insn(0xf84207f3), // +44: ldr x19, [sp], #32
      ARM64_RET, // +48
    ]);
    fnRealign8kInsns.copy(text, fnRealign8kRva - chkstkRva);

    const xdatas = [
      // 1) Packed epilogue at byte index 7: alloc_m 3584 (0xc0, 0xe0), save_fplr 24 (0x43), save_reg x28 16 (0xd2, 0x42), save_regp_x 64 (0x28), end
      packArm64Xdata({
        functionLengthBytes: fnSeh3584Insns.length,
        e: true,
        epilogCount: 7,
        opcodes: [
          0xe2, 0x03, 0x43, 0xd2, 0x42, 0x28, 0xe4, 0xc0, 0xe0, 0x43, 0xd2, 0x42, 0x28, 0xe4,
        ],
      }),
      // 2) Unpacked epilogue scope starting at byte index 5: alloc_l 16384, alloc_m 3616, save_fplr 48, alloc_s 64, end
      packArm64Xdata({
        functionLengthBytes: fnChkstkJtInsns.length,
        e: false,
        epilogScopes: [(5 << 22) | 8],
        opcodes: [
          0xe2, 0x06, 0x46, 0x04, 0xe4, 0xe0, 0x00, 0x04, 0x00, 0xc0, 0xe2, 0x46, 0x04, 0xe4,
        ],
      }),
      // 3) Packed epilogue at byte index 6: alloc_l 2,093,056 (0x01ff00), save_fplr 16, save_reg_x 32, end
      packArm64Xdata({
        functionLengthBytes: fnOrr64Insns.length,
        e: true,
        epilogCount: 6,
        opcodes: [
          0xe2, 0x02, 0x42, 0xd4, 0x03, 0xe4, 0xe0, 0x01, 0xff, 0x00, 0x42, 0xd4, 0x03, 0xe4,
        ],
      }),
      // 4) E=1, EpilogueOffset=0 (set_fp)
      packArm64Xdata({
        functionLengthBytes: fnOrr32MovkInsns.length,
        e: true,
        epilogCount: 0,
        opcodes: [0xe1, 0x81, 0xe4],
      }),
      // 5) E=1, EpilogueOffset=0 (add_fp 16)
      packArm64Xdata({
        functionLengthBytes: fnRealignSmallInsns.length,
        e: true,
        epilogCount: 0,
        opcodes: [0xe2, 0x02, 0x42, 0xd4, 0x03, 0xe4],
      }),
      // 6) E=1, EpilogueOffset=0 (add_fp 16)
      packArm64Xdata({
        functionLengthBytes: fnRealignLargeInsns.length,
        e: true,
        epilogCount: 0,
        opcodes: [0xe2, 0x02, 0x42, 0xd4, 0x03, 0xe4],
      }),
      // 7) E=1, EpilogueOffset=0 (add_fp 16)
      packArm64Xdata({
        functionLengthBytes: fnRealign8kInsns.length,
        e: true,
        epilogCount: 0,
        opcodes: [0xe2, 0x02, 0x42, 0xd4, 0x03, 0xe4],
      }),
    ];
    let xOff = 0;
    const rvas = [
      fnSeh3584Rva,
      fnChkstkJtRva,
      fnOrr64Rva,
      fnOrr32MovkRva,
      fnRealignSmallRva,
      fnRealignLargeRva,
      fnRealign8kRva,
    ];
    const pdata = Buffer.concat(
      rvas.map((rva, idx) => {
        const entry = packArm64PdataXdata(rva, SYNTHETIC_PE_XDATA_RVA + xOff);
        xOff += xdatas[idx]!.length;
        return entry;
      }),
    );
    const image = parsePeImage(syntheticPeArm64({ text, pdata, xdata: Buffer.concat(xdatas) }));
    const chkstkSet = new Set([chkstkRva]);

    const mSeh3584 = measurePeFunctionStackBytes(
      image,
      fnSeh3584Rva,
      "llvm_seh_jt_3584",
      chkstkSet,
    );
    expect(mSeh3584.prologueSaveBytes).toBe(64);
    expect(mSeh3584.fixedAllocBytes).toBe(3584);
    expect(mSeh3584.probedBytes).toBeUndefined();
    expect(mSeh3584.totalBytes).toBe(3648);

    const mChkstkJt = measurePeFunctionStackBytes(
      image,
      fnChkstkJtRva,
      "llvm_fp_chkstk_jt_20000",
      chkstkSet,
    );
    expect(mChkstkJt.fixedAllocBytes).toBe(64);
    expect(mChkstkJt.probedBytes).toBe(20_000);
    expect(mChkstkJt.hasChkstkProbe).toBe(true);
    expect(mChkstkJt.totalBytes).toBe(20_064);

    const mOrr64 = measurePeFunctionStackBytes(image, fnOrr64Rva, "llvm_orr64_chkstk", chkstkSet);
    expect(mOrr64.probedBytes).toBe(2_093_056);
    expect(mOrr64.totalBytes).toBe(2_093_088);

    const mOrr32Movk = measurePeFunctionStackBytes(
      image,
      fnOrr32MovkRva,
      "llvm_orr32_movk_chkstk",
      chkstkSet,
    );
    expect(mOrr32Movk.probedBytes).toBe(1_052_672);
    expect(mOrr32Movk.totalBytes).toBe(1_052_688);

    const mRealignSmall = measurePeFunctionStackBytes(
      image,
      fnRealignSmallRva,
      "llvm_realign_small_jt",
      chkstkSet,
    );
    expect(mRealignSmall.prologueSaveBytes).toBe(32);
    expect(mRealignSmall.fixedAllocBytes).toBe(336);
    expect(mRealignSmall.totalBytes).toBe(368);

    const mRealignLarge = measurePeFunctionStackBytes(
      image,
      fnRealignLargeRva,
      "llvm_realign_large_jt",
      chkstkSet,
    );
    expect(mRealignLarge.prologueSaveBytes).toBe(32);
    expect(mRealignLarge.probedBytes).toBe(16_464);
    expect(mRealignLarge.totalBytes).toBe(16_496);

    const mRealign8k = measurePeFunctionStackBytes(
      image,
      fnRealign8kRva,
      "llvm_realign_8k",
      chkstkSet,
    );
    expect(mRealign8k.prologueSaveBytes).toBe(32);
    expect(mRealign8k.probedBytes).toBe(24_560);
    expect(mRealign8k.totalBytes).toBe(24_592);
  });

  it("fails closed on adversarial ARM64 FP-prologue loops, ADR/ADRP prologue targets, mismatched epilogues, jump-table body allocs, unbacked AND SP, and excess sub sp, x29", () => {
    const chkstkRva = SYNTHETIC_PE_TEXT_RVA;
    const text = Buffer.alloc(0x400, 0);
    ARM64_RET.copy(text, 0);

    // 1) Direct branch from jump-table arm targeting entry-block `sub sp, sp, #3584`
    const fnBackedgeRva = chkstkRva + 0x20;
    const fnBackedgeInsns = Buffer.concat([
      arm64Insn(0xa9bf7bfd), // +0:  stp x29, x30, [sp, #-16]!
      arm64Insn(0x910003fd), // +4:  mov x29, sp (prolog = 8 B)
      arm64Insn(0xd13803ff), // +8:  sub sp, sp, #3584
      arm64Insn(0xd61f0140), // +12: br x10
      arm64Insn((0x14000000 | (-2 & 0x03ffffff)) >>> 0), // +16: b -8 (-> +8!)
      arm64Insn(0x913803ff), // +20: add sp, sp, #3584
      arm64Insn(0xa8c17bfd), // +24: ldp x29, x30, [sp], #16
      ARM64_RET, // +28
    ]);
    fnBackedgeInsns.copy(text, fnBackedgeRva - chkstkRva);

    // 2) ADR targeting FP-prologue `bl __chkstk` even with matching `mov sp, x29` epilogue
    const fnAdrLoopRva = chkstkRva + 0x60;
    const fnAdrLoopInsns = Buffer.concat([
      arm64Insn(0xa9bf7bfd), // +0
      arm64Insn(0x910003fd), // +4 (prolog = 8 B)
      arm64MovzX15(256), // +8:  4,096 B
      arm64Bl(fnAdrLoopRva + 12, chkstkRva), // +12
      ARM64_SUB_SP_X15_LSL4, // +16
      arm64Insn(0xb4000060), // +20: cbz x0, +12 (-> +32)
      arm64Insn((0x10000008 | (((-16 >> 2) & 0x7ffff) << 5) | ((-16 & 3) << 29)) >>> 0), // +24: adr x8, -16 (-> +8)
      arm64Insn(0xd61f0100), // +28: br x8
      arm64Insn(0x910003bf), // +32: mov sp, x29
      arm64Insn(0xa8c17bfd), // +36: ldp x29, x30, [sp], #16
      ARM64_RET, // +40
    ]);
    fnAdrLoopInsns.copy(text, fnAdrLoopRva - chkstkRva);

    // 3) ADRP + ADD targeting FP-prologue `sub sp, sp, #3584`
    const fnAdrpLoopRva = chkstkRva + 0xc0;
    const adrpTargetOffInPage = (fnAdrpLoopRva + 8) & 0xfff;
    const fnAdrpLoopInsns = Buffer.concat([
      arm64Insn(0xa9bf7bfd), // +0
      arm64Insn(0x910003fd), // +4 (prolog = 8 B)
      arm64Insn(0xd13803ff), // +8:  sub sp, sp, #3584
      arm64Insn(0x90000008), // +12: adrp x8, +0 (same 4KiB page as +8)
      ARM64_NOP, // +16
      arm64Insn((0x91000108 | (adrpTargetOffInPage << 10)) >>> 0), // +20: add x8, x8, #(rva+8 & 0xfff)
      arm64Insn(0xd61f0100), // +24: br x8
      arm64Insn(0x913803ff), // +28: add sp, sp, #3584
      arm64Insn(0xa8c17bfd), // +32: ldp x29, x30, [sp], #16
      ARM64_RET, // +36
    ]);
    fnAdrpLoopInsns.copy(text, fnAdrpLoopRva - chkstkRva);

    // 4) Entry-block `sub sp, sp, #3584` + hidden `sub sp, sp, #64` in jump-table arm
    const fnJtArmSubRva = chkstkRva + 0x110;
    const fnJtArmSubInsns = Buffer.concat([
      arm64Insn(0xa9bf7bfd), // +0
      arm64Insn(0x910003fd), // +4 (prolog = 8 B)
      arm64Insn(0xd13803ff), // +8:  sub sp, sp, #3584
      arm64Insn(0xd61f0140), // +12: br x10
      arm64Insn(0xd10103ff), // +16: sub sp, sp, #64 (unreachable body alloc!)
      arm64Insn(0x910103ff), // +20: add sp, sp, #64
      arm64Insn(0x913803ff), // +24: add sp, sp, #3584
      arm64Insn(0xa8c17bfd), // +28: ldp x29, x30, [sp], #16
      ARM64_RET, // +32
    ]);
    fnJtArmSubInsns.copy(text, fnJtArmSubRva - chkstkRva);

    // 5) Mismatched `.xdata` epilogue (`alloc_m 1024` vs `sub sp, sp, #3584`) before `br x10`
    const fnMismatchEpilogRva = chkstkRva + 0x160;
    const fnMismatchEpilogInsns = Buffer.concat([
      arm64Insn(0xa9bf7bfd), // +0
      arm64Insn(0x910003fd), // +4 (prolog = 8 B)
      arm64Insn(0xd13803ff), // +8:  sub sp, sp, #3584
      arm64Insn(0xd61f0140), // +12: br x10
      arm64Insn(0x913803ff), // +16: add sp, sp, #3584
      arm64Insn(0xa8c17bfd), // +20: ldp x29, x30, [sp], #16
      ARM64_RET, // +24
    ]);
    fnMismatchEpilogInsns.copy(text, fnMismatchEpilogRva - chkstkRva);

    // 6) `and sp, x9, #-64` where x9 is NOT derived from sp
    const fnBadAndSpRva = chkstkRva + 0x1a0;
    const fnBadAndSpInsns = Buffer.concat([
      arm64Insn(0xf81e0ff3), // +0:  str x19, [sp, #-32]!
      arm64Insn(0xa9017bfd), // +4:  stp x29, x30, [sp, #16]
      arm64Insn(0x910043fd), // +8:  add x29, sp, #16
      arm64Insn(0xaa0003e9), // +12: mov x9, x0 (untrusted!)
      arm64Insn(0x927ae53f), // +16: and sp, x9, #~63
      arm64Insn(0xd10043bf), // +20: sub sp, x29, #16
      arm64Insn(0xa9417bfd), // +24: ldp x29, x30, [sp, #16]
      arm64Insn(0xf84207f3), // +28: ldr x19, [sp], #32
      ARM64_RET, // +32
    ]);
    fnBadAndSpInsns.copy(text, fnBadAndSpRva - chkstkRva);

    // 7) `sub sp, x29, #32` exceeding `add_fp 16` MUST still fail closed
    const fnExcessSubFpRva = chkstkRva + 0x1f0;
    const fnExcessSubFpInsns = Buffer.concat([
      arm64Insn(0xf81e0ff3), // +0:  str x19, [sp, #-32]!
      arm64Insn(0xa9017bfd), // +4:  stp x29, x30, [sp, #16]
      arm64Insn(0x910043fd), // +8:  add x29, sp, #16
      arm64Insn(0xd10083bf), // +12: sub sp, x29, #32 (> fpOffsetBytes=16!)
      arm64Insn(0xa9417bfd), // +16
      arm64Insn(0xf84207f3), // +20
      ARM64_RET, // +24
    ]);
    fnExcessSubFpInsns.copy(text, fnExcessSubFpRva - chkstkRva);

    // 8) Entry-block `sub sp, sp, #3584` + `x29` clobber before `br x10` with FP-relative restore
    const fnX29ClobberJtRva = chkstkRva + 0x230;
    const fnX29ClobberJtInsns = Buffer.concat([
      arm64Insn(0xa9bf7bfd), // +0
      arm64Insn(0x910003fd), // +4
      arm64Insn(0xd13803ff), // +8:  sub sp, sp, #3584
      arm64Insn(0xd10043fd), // +12: sub x29, sp, #16 (clobbers x29!)
      arm64Insn(0xd61f0140), // +16: br x10
      arm64Insn(0x910003bf), // +20: mov sp, x29
      arm64Insn(0xa8c17bfd), // +24
      ARM64_RET, // +28
    ]);
    fnX29ClobberJtInsns.copy(text, fnX29ClobberJtRva - chkstkRva);

    const xdatas = [
      packArm64Xdata({
        functionLengthBytes: fnBackedgeInsns.length,
        e: true,
        epilogCount: 3,
        opcodes: [0xe1, 0x81, 0xe4, 0xc0, 0xe0, 0x81, 0xe4],
      }),
      packArm64Xdata({
        functionLengthBytes: fnAdrLoopInsns.length,
        e: true,
        epilogCount: 0,
        opcodes: [0xe1, 0x81, 0xe4],
      }),
      packArm64Xdata({
        functionLengthBytes: fnAdrpLoopInsns.length,
        e: true,
        epilogCount: 3,
        opcodes: [0xe1, 0x81, 0xe4, 0xc0, 0xe0, 0x81, 0xe4],
      }),
      packArm64Xdata({
        functionLengthBytes: fnJtArmSubInsns.length,
        e: true,
        epilogCount: 3,
        opcodes: [0xe1, 0x81, 0xe4, 0xc0, 0xe0, 0x81, 0xe4],
      }),
      packArm64Xdata({
        functionLengthBytes: fnMismatchEpilogInsns.length,
        e: true,
        epilogCount: 3,
        opcodes: [0xe1, 0x81, 0xe4, 0xc0, 0x40, 0x81, 0xe4], // alloc_m 1024 != 3584
      }),
      packArm64Xdata({
        functionLengthBytes: fnBadAndSpInsns.length,
        e: true,
        epilogCount: 0,
        opcodes: [0xe2, 0x02, 0x42, 0xd4, 0x03, 0xe4],
      }),
      packArm64Xdata({
        functionLengthBytes: fnExcessSubFpInsns.length,
        e: true,
        epilogCount: 0,
        opcodes: [0xe2, 0x02, 0x42, 0xd4, 0x03, 0xe4],
      }),
      packArm64Xdata({
        functionLengthBytes: fnX29ClobberJtInsns.length,
        e: true,
        epilogCount: 0,
        opcodes: [0xe1, 0x81, 0xe4],
      }),
    ];
    let xOff = 0;
    const rvas = [
      fnBackedgeRva,
      fnAdrLoopRva,
      fnAdrpLoopRva,
      fnJtArmSubRva,
      fnMismatchEpilogRva,
      fnBadAndSpRva,
      fnExcessSubFpRva,
      fnX29ClobberJtRva,
    ];
    const pdata = Buffer.concat(
      rvas.map((rva, idx) => {
        const entry = packArm64PdataXdata(rva, SYNTHETIC_PE_XDATA_RVA + xOff);
        xOff += xdatas[idx]!.length;
        return entry;
      }),
    );
    const image = parsePeImage(syntheticPeArm64({ text, pdata, xdata: Buffer.concat(xdatas) }));
    const chkstkSet = new Set([chkstkRva]);

    for (const [rva, name] of [
      [fnBackedgeRva, "fp_prolog_direct_backedge"],
      [fnAdrLoopRva, "fp_prolog_adr_loop"],
      [fnAdrpLoopRva, "fp_prolog_adrp_loop"],
      [fnJtArmSubRva, "fp_prolog_jt_arm_sub_sp"],
      [fnMismatchEpilogRva, "fp_prolog_mismatched_epilog"],
      [fnBadAndSpRva, "fp_prolog_unbacked_and_sp"],
      [fnExcessSubFpRva, "fp_prolog_excess_sub_sp_x29"],
      [fnX29ClobberJtRva, "fp_prolog_x29_clobber_jt"],
    ] as const) {
      let caught: unknown;
      try {
        measurePeFunctionStackBytes(image, rva, name, chkstkSet);
      } catch (error) {
        caught = error;
      }
      expect(caught, name).toBeInstanceOf(PeStackDecodeError);
      expect((caught as PeStackDecodeError).code, name).toBe("UNRESOLVED_CHKSTK_PROBE");
    }
  });

  it("allows ARM64 barriers (dmb/dsb/isb/clrex/sb) and brk traps in verified frameless leaves and tail thunks while rejecting privileged/unallocated system encodings", () => {
    const targetDropSlow = SYNTHETIC_PE_TEXT_RVA + 0x400;
    const armB = (insnRva: number, toRva: number): Buffer =>
      arm64Insn((0x14000000 | (((toRva - insnRva) / 4) & 0x03ffffff)) >>> 0);
    const armBCond = (insnRva: number, toRva: number, cond = 1): Buffer =>
      arm64Insn((0x54000000 | ((((toRva - insnRva) / 4) & 0x7ffff) << 5) | (cond & 0xf)) >>> 0);
    const armCbnz = (insnRva: number, toRva: number, reg = 9): Buffer =>
      arm64Insn((0x35000000 | ((((toRva - insnRva) / 4) & 0x7ffff) << 5) | (reg & 0x1f)) >>> 0);
    const armTbnz = (insnRva: number, toRva: number, bit = 63, reg = 8): Buffer =>
      arm64Insn(
        (0x37000000 |
          (((bit >>> 5) & 1) << 31) |
          ((bit & 0x1f) << 19) |
          ((((toRva - insnRva) / 4) & 0x3fff) << 5) |
          (reg & 0x1f)) >>>
          0,
      );

    const text = Buffer.alloc(0x440, 0);
    for (let i = 0; i < text.length; i += 4) {
      ARM64_NOP.copy(text, i);
    }

    // +0x00: exact clang --target=aarch64-pc-windows-msvc -O2 Arc::drop tail-call sequence with dmb ishld
    const arcDropRva = SYNTHETIC_PE_TEXT_RVA + 0x00;
    const arcDrop = Buffer.concat([
      arm64Insn(0xc85f7c08), // ldxr x8, [x0]
      arm64Insn(0xf1000508), // subs x8, x8, #1
      arm64Insn(0xc809fc08), // stlxr w9, x8, [x0]
      armCbnz(arcDropRva + 0x0c, arcDropRva + 0x00, 9), // cbnz w9, loop
      armBCond(arcDropRva + 0x10, arcDropRva + 0x1c, 1), // b.ne ret
      arm64Insn(0xd50339bf), // dmb ishld
      armB(arcDropRva + 0x18, targetDropSlow), // b drop_slow
      ARM64_RET, // ret
    ]);
    arcDrop.copy(text, 0x00);

    // +0x40: exact clang --target=aarch64-pc-windows-msvc -O2 Arc::clone frameless leaf with brk #0x1
    const arcCloneRva = SYNTHETIC_PE_TEXT_RVA + 0x40;
    const arcClone = Buffer.concat([
      arm64Insn(0xc85f7c08), // ldxr x8, [x0]
      arm64Insn(0x91000509), // add x9, x8, #1
      arm64Insn(0xc80a7c09), // stxr w10, x9, [x0]
      armCbnz(arcCloneRva + 0x0c, arcCloneRva + 0x00, 10), // cbnz w10, loop
      armTbnz(arcCloneRva + 0x10, arcCloneRva + 0x18, 63, 8), // tbnz x8, #63, trap
      ARM64_RET, // ret
      arm64Insn(0xd4200020), // brk #0x1
    ]);
    arcClone.copy(text, 0x40);

    // +0x80: frameless leaf exercising clrex, dsb ish, dmb ish, isb, sb, and __fastfail brk #0xf003
    const barriersRva = SYNTHETIC_PE_TEXT_RVA + 0x80;
    const barriersLeaf = Buffer.concat([
      arm64Insn(0xd5033f5f), // clrex
      arm64Insn(0xd5033b9f), // dsb ish
      arm64Insn(0xd5033bbf), // dmb ish
      arm64Insn(0xd5033fdf), // isb
      arm64Insn(0xd50330ff), // sb
      armBCond(barriersRva + 0x14, barriersRva + 0x1c, 0), // b.eq fastfail
      ARM64_RET, // ret
      arm64Insn(0xd43e0060), // brk #0xf003 (__fastfail)
    ]);
    barriersLeaf.copy(text, 0x80);

    // +0xc0: allowed brk-only stub (no ret) MUST still be rejected as a frameless leaf
    const brkOnlyRva = SYNTHETIC_PE_TEXT_RVA + 0xc0;
    Buffer.concat([arm64Insn(0xd4200020), arm64Insn(0xd43e0060)]).copy(text, 0xc0);

    // +0xd0: straight-line trapping thunk (brk #0x1; b target) MUST be rejected by single-thunk resolver
    const trappingThunkRva = SYNTHETIC_PE_TEXT_RVA + 0xd0;
    Buffer.concat([arm64Insn(0xd4200020), armB(trappingThunkRva + 4, targetDropSlow)]).copy(
      text,
      0xd0,
    );

    // Negative system / exception instructions that MUST stay rejected
    const badCases: ReadonlyArray<readonly [number, number, string]> = [
      [0x100, 0xd503307f, "tcommit"],
      [0x110, 0xd503301f, "unallocated-barrier-op2-0"],
      [0x120, 0xd50331ff, "non-zero-crm-sb"],
      [0x130, 0xd4200000, "brk-0"],
      [0x140, 0xd43e0000, "brk-f000-debugbreak"],
      [0x150, 0xd4400000, "hlt"],
      [0x160, 0xd4000001, "svc"],
      [0x170, 0xd4000002, "hvc"],
      [0x180, 0xd4000003, "smc"],
      [0x190, 0x00000000, "udf-zero"],
    ];
    for (const [off, word] of badCases) {
      Buffer.concat([arm64Insn(word), armB(SYNTHETIC_PE_TEXT_RVA + off + 4, targetDropSlow)]).copy(
        text,
        off,
      );
      Buffer.concat([arm64Insn(word), ARM64_RET]).copy(text, off + 0x100);
    }

    ARM64_RET.copy(text, 0x400);
    const img = parsePeImage(syntheticPeArm64({ text }));

    expect(resolveVerifiedFramelessTailTargets(img, arcDropRva, arcDrop.length)).toEqual([
      targetDropSlow,
    ]);
    expect(isVerifiedFramelessLeaf(img, arcDropRva, arcDrop.length)).toBe(false);
    expect(isVerifiedFramelessLeaf(img, arcCloneRva, arcClone.length)).toBe(true);
    expect(isVerifiedFramelessLeaf(img, barriersRva, barriersLeaf.length)).toBe(true);
    expect(isVerifiedFramelessLeaf(img, brkOnlyRva, 8)).toBe(false);
    expect(resolveVerifiedFramelessTailThunkTarget(img, trappingThunkRva, 8)).toBeUndefined();

    for (const [off, , label] of badCases) {
      expect(
        resolveVerifiedFramelessTailTargets(img, SYNTHETIC_PE_TEXT_RVA + off, 8),
        `${label} tail`,
      ).toBeUndefined();
      expect(
        isVerifiedFramelessLeaf(img, SYNTHETIC_PE_TEXT_RVA + off + 0x100, 8),
        `${label} leaf`,
      ).toBe(false);
    }
  });
});
