import { describe, expect, it } from "@effect/vitest";

import {
  createTerminalInputScheduler,
  createTerminalInputSchedulerRegistry,
  decodeBinaryTerminalInputBase64,
  DEFAULT_MAX_INPUT_FRAME_LENGTH,
  encodeBinaryTerminalInputBase64,
  terminalInputKey,
} from "./terminalInput.ts";

interface Deferred {
  readonly promise: Promise<{ ok: boolean; error?: unknown }>;
  resolveOk(): void;
  rejectWith(error: unknown): void;
  resolveFail(error: unknown): void;
}

function deferred(): Deferred {
  let resolve!: (value: { ok: boolean; error?: unknown }) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<{ ok: boolean; error?: unknown }>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {
    promise,
    resolveOk: () => resolve({ ok: true }),
    resolveFail: (error) => resolve({ ok: false, error }),
    rejectWith: (error) => reject(error),
  };
}

const flush = () => Promise.resolve();

describe("createTerminalInputScheduler", () => {
  it("never puts a terminal's own replies in a frame with a user's input (#348)", async () => {
    const sent: Array<[string, string | null | undefined]> = [];
    const scheduler = createTerminalInputScheduler({
      maxInFlight: 16,
      send: async (data, origin) => {
        sent.push([data, origin]);
        return { ok: true };
      },
    });
    scheduler.enqueue("ab", "claim");
    scheduler.enqueue("\u001b[0n", null);
    scheduler.enqueue("\u001b[?1;2c", null);
    scheduler.enqueue("c", "claim");
    const fill = scheduler.reserve("claim");
    scheduler.enqueue("\u001b[0n", null);
    scheduler.enqueue("unmarked");
    expect(scheduler.pendingLength()).toBe(14);
    await flush();
    fill("/tmp/paste.png");
    await flush();
    expect(sent).toEqual([
      ["ab", "claim"],
      ["\u001b[0n\u001b[?1;2c", null],
      ["c", "claim"],
      ["/tmp/paste.png", "claim"],
      ["\u001b[0n", null],
      ["unmarked", undefined],
    ]);
  });

  it("holds input behind a reservation and releases it in order once filled", async () => {
    const sent: string[] = [];
    const scheduler = createTerminalInputScheduler({
      send: async (data) => {
        sent.push(data);
        return { ok: true };
      },
    });
    scheduler.enqueue("before ");
    const fill = scheduler.reserve();
    scheduler.enqueue(" after\r");
    await flush();
    await flush();
    expect(sent.join("")).toBe("before ");

    fill("/tmp/paste.png");
    await flush();
    await flush();
    expect(sent.join("")).toBe("before /tmp/paste.png after\r");
  });

  it("releases held input when a reservation is filled with nothing", async () => {
    const sent: string[] = [];
    const scheduler = createTerminalInputScheduler({
      send: async (data) => {
        sent.push(data);
        return { ok: true };
      },
    });
    const fill = scheduler.reserve();
    scheduler.enqueue("typed");
    fill(null);
    fill("too late");
    await flush();
    expect(sent.join("")).toBe("typed");
  });

  it("drops held input on reset and ignores a reservation from before it", async () => {
    const sent: string[] = [];
    const scheduler = createTerminalInputScheduler({
      send: async (data) => {
        sent.push(data);
        return { ok: true };
      },
    });
    const fill = scheduler.reserve();
    scheduler.enqueue("old process\r");
    scheduler.reset();
    fill("/tmp/stale.png");
    scheduler.enqueue("new");
    await flush();
    expect(sent.join("")).toBe("new");
  });

  it("counts a filled reservation still waiting behind another toward the pending limit", () => {
    const errors: unknown[] = [];
    const scheduler = createTerminalInputScheduler({
      maxPendingBytes: 8,
      send: async () => ({ ok: true }),
      onWriteError: (error) => errors.push(error),
    });
    scheduler.reserve();
    scheduler.reserve()("12345678");
    expect(errors).toEqual([]);
    scheduler.enqueue("9");
    expect(errors).toHaveLength(1);
  });

  it("refuses a reservation fill that would exceed the pending limit", () => {
    const errors: unknown[] = [];
    const scheduler = createTerminalInputScheduler({
      maxPendingBytes: 4,
      send: async () => ({ ok: true }),
      onWriteError: (error) => errors.push(error),
    });
    const fill = scheduler.reserve();
    scheduler.enqueue("abc");
    fill("de");
    expect(errors).toHaveLength(1);
  });

  it("counts input held behind a reservation toward the pending limit", () => {
    const errors: unknown[] = [];
    const scheduler = createTerminalInputScheduler({
      maxPendingBytes: 4,
      send: async () => ({ ok: true }),
      onWriteError: (error) => errors.push(error),
    });
    scheduler.reserve();
    scheduler.enqueue("abc");
    expect(errors).toEqual([]);
    scheduler.enqueue("de");
    expect(errors).toHaveLength(1);
  });

  it("starts later ordered input while the first reply remains pending", async () => {
    const sent: string[] = [];
    const gate = deferred();
    const scheduler = createTerminalInputScheduler({
      maxInFlight: 16,
      send: (data) => {
        sent.push(data);
        return gate.promise;
      },
    });
    scheduler.enqueue("a");
    await flush();
    scheduler.enqueue("b");
    await flush();
    expect(sent).toEqual(["a", "b"]);
    gate.resolveOk();
    await flush();
  });

  it("bounds UTF-8 frames and preserves surrogate pairs joined in the same turn", async () => {
    const sent: string[] = [];
    const scheduler = createTerminalInputScheduler({
      maxInFlight: 16,
      maxFrameBytes: 4,
      send: async (data) => {
        sent.push(data);
        return { ok: true };
      },
    });
    scheduler.enqueue("a\ud83d");
    scheduler.enqueue("\ude00éb");
    await flush();
    await flush();
    expect(sent.join("")).toBe("a😀éb");
    expect(sent.every((frame) => new TextEncoder().encode(frame).length <= 4)).toBe(true);
  });

  it("stops ordered overflow and write failures until reset", async () => {
    const errors: unknown[] = [];
    const sent: string[] = [];
    const scheduler = createTerminalInputScheduler({
      maxInFlight: 16,
      maxPendingBytes: 4,
      stopOnError: true,
      onWriteError: (error) => errors.push(error),
      send: async (data) => {
        sent.push(data);
        return { ok: false, error: "lost reply" };
      },
    });
    scheduler.enqueue("12345");
    scheduler.enqueue("a");
    await flush();
    expect(errors).toHaveLength(1);
    expect(sent).toEqual([]);
    scheduler.reset();
    scheduler.enqueue("a");
    await flush();
    await flush();
    scheduler.enqueue("b");
    await flush();
    expect(sent).toEqual(["a"]);
    expect(errors).toHaveLength(2);
  });

  it("ignores stale lost replies after ordered reset without blocking new input", async () => {
    const first = deferred();
    const errors: unknown[] = [];
    const sent: string[] = [];
    const scheduler = createTerminalInputScheduler({
      maxInFlight: 16,
      stopOnError: true,
      onWriteError: (error) => errors.push(error),
      send: (data) => {
        sent.push(data);
        return data === "old" ? first.promise : Promise.resolve({ ok: true });
      },
    });
    scheduler.enqueue("old");
    await flush();
    scheduler.reset();
    scheduler.enqueue("new");
    await flush();
    expect(sent).toEqual(["old", "new"]);
    first.rejectWith(new Error("late"));
    await flush();
    await flush();
    expect(errors).toEqual([]);
    expect(scheduler.isDraining()).toBe(false);
  });

  it("coalesces same-turn input into a single write via a microtask", async () => {
    const sent: string[] = [];
    const scheduler = createTerminalInputScheduler({
      send: async (data) => {
        sent.push(data);
        return { ok: true };
      },
    });
    scheduler.enqueue("a");
    scheduler.enqueue("b");
    scheduler.enqueue("c");
    expect(sent).toEqual([]);
    await flush();
    await flush();
    expect(sent).toEqual(["abc"]);
  });

  it("keeps at most one write in flight and concatenates input queued during it (C3)", async () => {
    const sent: string[] = [];
    const gate = deferred();
    let call = 0;
    const scheduler = createTerminalInputScheduler({
      send: async (data) => {
        sent.push(data);
        call += 1;
        if (call === 1) return gate.promise;
        return { ok: true };
      },
    });
    scheduler.enqueue("1");
    await flush();
    await flush();
    expect(sent).toEqual(["1"]);
    scheduler.enqueue("2");
    scheduler.enqueue("3");
    await flush();
    expect(sent).toEqual(["1"]);
    gate.resolveOk();
    await flush();
    await flush();
    expect(sent).toEqual(["1", "23"]);
  });

  it("splits payloads longer than maxFrameLength at surrogate-safe boundaries", async () => {
    const sent: string[] = [];
    const scheduler = createTerminalInputScheduler({
      maxFrameLength: 4,
      send: async (data) => {
        sent.push(data);
        return { ok: true };
      },
    });
    scheduler.enqueue("😀😀😀");
    await flush();
    await flush();
    await flush();
    expect(sent.join("")).toBe("😀😀😀");
    for (const frame of sent) {
      expect(frame.length).toBeLessThanOrEqual(4);
      const last = frame.charCodeAt(frame.length - 1);
      expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
    }
  });

  it("makes progress when a one-unit frame starts with a surrogate pair", async () => {
    const sent: string[] = [];
    const scheduler = createTerminalInputScheduler({
      maxFrameLength: 1,
      send: async (data) => {
        sent.push(data);
        return { ok: true };
      },
    });
    scheduler.enqueue("😀x");
    await flush();
    await flush();
    await flush();
    expect(sent).toEqual(["😀", "x"]);
  });

  it("moves a split surrogate pair into the next multi-unit frame", async () => {
    const sent: string[] = [];
    const scheduler = createTerminalInputScheduler({
      maxFrameLength: 3,
      send: async (data) => {
        sent.push(data);
        return { ok: true };
      },
    });
    scheduler.enqueue("ab😀c");
    await flush();
    await flush();
    await flush();
    expect(sent).toEqual(["ab", "😀c"]);
  });

  it("falls back to the default for non-finite frame lengths", async () => {
    for (const maxFrameLength of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const sent: string[] = [];
      const scheduler = createTerminalInputScheduler({
        maxFrameLength,
        send: async (data) => {
          sent.push(data);
          return { ok: true };
        },
      });
      scheduler.enqueue("x".repeat(DEFAULT_MAX_INPUT_FRAME_LENGTH + 1));
      await flush();
      await flush();
      await flush();
      expect(sent.map((frame) => frame.length)).toEqual([DEFAULT_MAX_INPUT_FRAME_LENGTH, 1]);
    }
  });

  it("discards the failed payload and all dependent pending input, never replaying (C3, invariant 5)", async () => {
    const sent: string[] = [];
    const errors: unknown[] = [];
    const gate = deferred();
    let call = 0;
    const scheduler = createTerminalInputScheduler({
      onWriteError: (error) => errors.push(error),
      send: async (data) => {
        sent.push(data);
        call += 1;
        if (call === 1) return gate.promise;
        return { ok: true };
      },
    });
    scheduler.enqueue("rm -rf ");
    await flush();
    await flush();
    scheduler.enqueue("important");
    gate.resolveFail(new Error("write failed"));
    await flush();
    await flush();
    expect(sent).toEqual(["rm -rf "]);
    expect(errors).toHaveLength(1);
    expect(scheduler.pendingLength()).toBe(0);
  });

  it("treats a thrown send as a failure that clears dependent input", async () => {
    const errors: unknown[] = [];
    const scheduler = createTerminalInputScheduler({
      onWriteError: (error) => errors.push(error),
      send: async () => {
        throw new Error("boom");
      },
    });
    scheduler.enqueue("x");
    scheduler.enqueue("y");
    await flush();
    await flush();
    expect(errors).toHaveLength(1);
    expect(scheduler.pendingLength()).toBe(0);
  });

  it("ignores a stale successful write after reset and drains the new generation", async () => {
    const sent: string[] = [];
    const errors: unknown[] = [];
    const gate = deferred();
    let call = 0;
    const scheduler = createTerminalInputScheduler({
      onWriteError: (error) => errors.push(error),
      send: async (data) => {
        sent.push(data);
        call += 1;
        if (call === 1) return gate.promise;
        return { ok: true };
      },
    });
    scheduler.enqueue("old");
    await flush();
    await flush();
    scheduler.reset();
    scheduler.enqueue("new");
    await flush();
    expect(sent).toEqual(["old"]);
    gate.resolveOk();
    await flush();
    await flush();
    await flush();
    expect(sent).toEqual(["old", "new"]);
    expect(errors).toEqual([]);
    expect(scheduler.pendingLength()).toBe(0);
  });

  it("ignores a stale failed write after reset without clearing the new generation", async () => {
    const sent: string[] = [];
    const errors: unknown[] = [];
    const gate = deferred();
    let call = 0;
    const scheduler = createTerminalInputScheduler({
      onWriteError: (error) => errors.push(error),
      send: async (data) => {
        sent.push(data);
        call += 1;
        if (call === 1) return gate.promise;
        return { ok: true };
      },
    });
    scheduler.enqueue("old");
    await flush();
    await flush();
    scheduler.reset();
    scheduler.enqueue("new");
    await flush();
    expect(sent).toEqual(["old"]);
    gate.resolveFail(new Error("stale failure"));
    await flush();
    await flush();
    await flush();
    expect(sent).toEqual(["old", "new"]);
    expect(errors).toEqual([]);
    expect(scheduler.pendingLength()).toBe(0);
  });

  it("ignores a stale rejected write after reset without clearing the new generation", async () => {
    const sent: string[] = [];
    const errors: unknown[] = [];
    const gate = deferred();
    let call = 0;
    const scheduler = createTerminalInputScheduler({
      onWriteError: (error) => errors.push(error),
      send: async (data) => {
        sent.push(data);
        call += 1;
        if (call === 1) return gate.promise;
        return { ok: true };
      },
    });
    scheduler.enqueue("old");
    await flush();
    await flush();
    scheduler.reset();
    scheduler.enqueue("new");
    gate.rejectWith(new Error("stale rejection"));
    await flush();
    await flush();
    await flush();
    expect(sent).toEqual(["old", "new"]);
    expect(errors).toEqual([]);
    expect(scheduler.pendingLength()).toBe(0);
  });

  it("contains a throwing write-error observer and remains usable", async () => {
    const sent: string[] = [];
    let call = 0;
    const scheduler = createTerminalInputScheduler({
      onWriteError: () => {
        throw new Error("observer failed");
      },
      send: async (data) => {
        sent.push(data);
        call += 1;
        return call === 1 ? { ok: false, error: new Error("write failed") } : { ok: true };
      },
    });
    scheduler.enqueue("failed");
    await flush();
    await flush();
    scheduler.enqueue("after");
    await flush();
    await flush();
    expect(sent).toEqual(["failed", "after"]);
    expect(scheduler.pendingLength()).toBe(0);
    expect(scheduler.isDraining()).toBe(false);
  });

  it("drains independent input enqueued by the write-error observer", async () => {
    const sent: string[] = [];
    let call = 0;
    let scheduler!: ReturnType<typeof createTerminalInputScheduler>;
    scheduler = createTerminalInputScheduler({
      onWriteError: () => scheduler.enqueue("recovery"),
      send: async (data) => {
        sent.push(data);
        call += 1;
        return call === 1 ? { ok: false, error: new Error("write failed") } : { ok: true };
      },
    });
    scheduler.enqueue("failed");
    await flush();
    await flush();
    await flush();
    expect(sent).toEqual(["failed", "recovery"]);
    expect(scheduler.pendingLength()).toBe(0);
  });

  it("reset() drops pending input", () => {
    const scheduler = createTerminalInputScheduler({
      send: async () => ({ ok: true }),
    });
    scheduler.enqueue("abc");
    expect(scheduler.pendingLength()).toBe(3);
    scheduler.reset();
    expect(scheduler.pendingLength()).toBe(0);
  });

  it("ignores empty input without scheduling a write", async () => {
    const sent: string[] = [];
    const scheduler = createTerminalInputScheduler({
      send: async (data) => {
        sent.push(data);
        return { ok: true };
      },
    });
    scheduler.enqueue("");
    await flush();
    expect(sent).toEqual([]);
    expect(scheduler.pendingLength()).toBe(0);
    expect(scheduler.isDraining()).toBe(false);
  });

  it("exposes a default frame length", () => {
    expect(DEFAULT_MAX_INPUT_FRAME_LENGTH).toBe(16 * 1024);
  });
});

describe("createTerminalInputSchedulerRegistry", () => {
  it("returns one scheduler per key and a fresh instance after release", () => {
    const registry = createTerminalInputSchedulerRegistry();
    let factoryCalls = 0;
    const make = () => {
      factoryCalls += 1;
      return createTerminalInputScheduler({ send: async () => ({ ok: true }) });
    };

    const a1 = registry.acquire("a", make);
    const a2 = registry.acquire("a", make);

    expect(a1).toBe(a2);
    expect(factoryCalls).toBe(1);
    expect(registry.size()).toBe(1);

    registry.release("a");
    expect(registry.size()).toBe(0);

    const a3 = registry.acquire("a", make);
    expect(a3).not.toBe(a1);
    expect(factoryCalls).toBe(2);
  });

  it("drops input released before its scheduled drain starts", async () => {
    const sent: string[] = [];
    const registry = createTerminalInputSchedulerRegistry();
    const scheduler = registry.acquire("a", () =>
      createTerminalInputScheduler({
        send: async (data) => {
          sent.push(data);
          return { ok: true };
        },
      }),
    );

    scheduler.enqueue("never-send");
    registry.release("a");
    await flush();
    await flush();

    expect(sent).toEqual([]);
    expect(scheduler.pendingLength()).toBe(0);
    expect(registry.size()).toBe(0);
  });

  it("invalidates dependent input when released during an in-flight write", async () => {
    const sent: string[] = [];
    const errors: unknown[] = [];
    const gate = deferred();
    const registry = createTerminalInputSchedulerRegistry();
    const scheduler = registry.acquire("a", () =>
      createTerminalInputScheduler({
        onWriteError: (error) => errors.push(error),
        send: async (data) => {
          sent.push(data);
          return gate.promise;
        },
      }),
    );

    scheduler.enqueue("in-flight");
    await flush();
    await flush();
    scheduler.enqueue("dependent");
    registry.release("a");

    expect(registry.size()).toBe(0);
    const reacquired = registry.acquire("a", () =>
      createTerminalInputScheduler({ send: async () => ({ ok: true }) }),
    );
    expect(reacquired).not.toBe(scheduler);

    gate.resolveFail(new Error("closed while writing"));
    await flush();
    await flush();
    await flush();

    expect(sent).toEqual(["in-flight"]);
    expect(errors).toEqual([]);
    expect(scheduler.pendingLength()).toBe(0);
    expect(scheduler.isDraining()).toBe(false);
  });

  it("keeps independent terminals isolated", async () => {
    const registry = createTerminalInputSchedulerRegistry();
    const sentA: string[] = [];
    const sentB: string[] = [];
    let resolveA!: () => void;
    const a = registry.acquire("a", () =>
      createTerminalInputScheduler({
        send: async (data) => {
          sentA.push(data);
          await new Promise<void>((resolve) => {
            resolveA = resolve;
          });
          return { ok: true };
        },
      }),
    );
    const b = registry.acquire("b", () =>
      createTerminalInputScheduler({
        send: async (data) => {
          sentB.push(data);
          return { ok: true };
        },
      }),
    );

    a.enqueue("a-input");
    b.enqueue("b-input");
    await flush();
    await flush();

    expect(sentA).toEqual(["a-input"]);
    expect(sentB).toEqual(["b-input"]);
    resolveA();
    await flush();
  });

  it("builds stable collision-safe tuple keys", () => {
    expect(terminalInputKey("env", "thread", "term")).toBe(
      terminalInputKey("env", "thread", "term"),
    );
    expect(terminalInputKey("env", "thread", "term")).not.toBe(
      terminalInputKey("env", "thread", "other"),
    );
    expect(terminalInputKey("env", "thread|term", "x")).not.toBe(
      terminalInputKey("env|thread", "term", "x"),
    );
    expect(terminalInputKey("env", "thread", "term")).toBe(
      JSON.stringify(["env", "thread", "term"]),
    );
  });

  it("never splits bracketed-paste delimiters across 16 KiB frame boundaries and keeps complete envelopes intact", async () => {
    const start = "\u001b[200~";
    const end = "\u001b[201~";
    const sent: string[] = [];
    const scheduler = createTerminalInputScheduler({
      maxFrameBytes: 16 * 1024,
      send: async (data) => {
        sent.push(data);
        return { ok: true };
      },
    });
    const prefix = "a".repeat(16 * 1024 - 3);
    const body = "line1\rline2\r".repeat(2_000);
    const payload = `${prefix}${start}${body}${end}\r`;
    scheduler.enqueue(payload);
    await flush();
    await flush();
    await flush();
    expect(sent.join("")).toBe(payload);
    // Prefix stays outside the paste, the complete envelope stays intact for downstream staging,
    // and Enter after the closer stays a separate frame after the paste.
    expect(sent).toEqual([prefix, `${start}${body}${end}`, "\r"]);
  });

  it("handles two adjacent bracketed pastes in one enqueue in strict stream order", async () => {
    const start = "\u001b[200~";
    const end = "\u001b[201~";
    const sent: string[] = [];
    const scheduler = createTerminalInputScheduler({
      maxFrameBytes: 16 * 1024,
      send: async (data) => {
        sent.push(data);
        return { ok: true };
      },
    });
    const p1 = `${start}${"1".repeat(18_000)}${end}`;
    const p2 = `${start}${"2".repeat(18_000)}${end}`;
    scheduler.enqueue(`pre${p1}${p2}\r`);
    await flush();
    await flush();
    await flush();
    await flush();
    expect(sent).toEqual(["pre", p1, p2, "\r"]);
  });

  it("never coalesces binary base64 input with utf8 input from the same origin and preserves strict order (#461)", async () => {
    const sent: Array<[string, string | null | undefined, string | undefined]> = [];
    const scheduler = createTerminalInputScheduler({
      maxInFlight: 16,
      send: async (data, origin, encoding) => {
        sent.push([data, origin, encoding]);
        return { ok: true };
      },
    });
    const rawByte0x84 = encodeBinaryTerminalInputBase64("\u0084");
    const rawByte0x85 = encodeBinaryTerminalInputBase64("\u0085");
    scheduler.enqueue("a", "claim", "utf8");
    scheduler.enqueue(rawByte0x84, "claim", "base64");
    scheduler.enqueue(rawByte0x85, "claim", "base64");
    scheduler.enqueue("b", "claim", "utf8");
    await flush();
    expect(sent).toEqual([
      ["a", "claim", "utf8"],
      [rawByte0x84, "claim", "base64"],
      [rawByte0x85, "claim", "base64"],
      ["b", "claim", "utf8"],
    ]);
  });

  it("rejects malformed standard base64 in decodeBinaryTerminalInputBase64 instead of echoing literal text (#461)", () => {
    expect(decodeBinaryTerminalInputBase64("G1tNYCEj")).toBe("\u001b[M`!#");
    expect(decodeBinaryTerminalInputBase64("hA==")).toBe("\u0084");
    expect(decodeBinaryTerminalInputBase64("bad!")).toBeNull();
    expect(decodeBinaryTerminalInputBase64("A")).toBeNull();
    expect(decodeBinaryTerminalInputBase64("YQ")).toBeNull();
    expect(decodeBinaryTerminalInputBase64("YWI")).toBeNull();
    expect(decodeBinaryTerminalInputBase64("A=AA")).toBeNull();
    // Non-zero pad bits (0x84 is "hA==", "hB==" has non-zero trailing pad bits).
    expect(decodeBinaryTerminalInputBase64("hB==")).toBeNull();
  });
});
