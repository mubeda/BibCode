import { Schema } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import { describe, expect, it } from "vite-plus/test";

import {
  collectProseMirrorMatches,
  createFileFindProseMirrorPlugin,
  FILE_FIND_PROSEMIRROR_PLUGIN_KEY,
} from "./fileFindProseMirror";

const testSchema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: { group: "block", content: "inline*" },
    details: {
      group: "block",
      content: "detailsSummary detailsContent",
      attrs: { open: { default: false } },
    },
    detailsSummary: { content: "inline*" },
    detailsContent: { content: "block+" },
    hardBreak: { group: "inline", inline: true, selectable: false },
    text: { group: "inline" },
  },
  marks: {
    bold: {},
    code: {},
  },
});

describe("fileFindProseMirror", () => {
  it("matches phrases spanning inline marks (build **failed**) as 1 match with exact [from, to] decoration", () => {
    const bold = testSchema.marks.bold!.create();
    const doc = testSchema.node("doc", null, [
      testSchema.node("paragraph", null, [
        testSchema.text("The "),
        testSchema.text("build "),
        testSchema.text("failed", [bold]),
        testSchema.text(" cleanly."),
      ]),
    ]);

    const matches = collectProseMirrorMatches(doc, "build failed");
    expect(matches).toHaveLength(1);
    expect(matches[0]).toEqual({
      index: 0,
      from: 5,
      to: 17,
    });
    expect(doc.textBetween(matches[0]!.from, matches[0]!.to)).toBe("build failed");

    const plugin = createFileFindProseMirrorPlugin();
    let state = EditorState.create({ doc, plugins: [plugin] });
    state = state.apply(
      state.tr.setMeta(FILE_FIND_PROSEMIRROR_PLUGIN_KEY, {
        query: "build failed",
        activeIndex: 0,
      }),
    );

    const pluginState = FILE_FIND_PROSEMIRROR_PLUGIN_KEY.getState(state);
    expect(pluginState?.matches).toHaveLength(1);
    const decorations = pluginState?.decorations.find() ?? [];
    expect(decorations).toHaveLength(1);
    expect(decorations[0]?.from).toBe(5);
    expect(decorations[0]?.to).toBe(17);
  });

  it("recomputes matches on document edits and wraps activeIndex safely", () => {
    const doc = testSchema.node("doc", null, [
      testSchema.node("paragraph", null, [testSchema.text("foo bar foo")]),
    ]);
    const plugin = createFileFindProseMirrorPlugin();
    let state = EditorState.create({ doc, plugins: [plugin] });

    state = state.apply(
      state.tr.setMeta(FILE_FIND_PROSEMIRROR_PLUGIN_KEY, {
        query: "foo",
        activeIndex: -1,
      }),
    );
    expect(FILE_FIND_PROSEMIRROR_PLUGIN_KEY.getState(state)?.activeIndex).toBe(1);

    // Edit document to add a third "foo".
    state = state.apply(state.tr.insertText(" foo", 12));
    expect(FILE_FIND_PROSEMIRROR_PLUGIN_KEY.getState(state)?.matches).toHaveLength(3);

    // Clear query clears all decorations.
    state = state.apply(
      state.tr.setMeta(FILE_FIND_PROSEMIRROR_PLUGIN_KEY, {
        query: "",
        activeIndex: 0,
      }),
    );
    expect(FILE_FIND_PROSEMIRROR_PLUGIN_KEY.getState(state)?.decorations.find()).toHaveLength(0);
  });

  it("preserves exact [from, to] positions after Turkish dotted İ", () => {
    const doc = testSchema.node("doc", null, [
      testSchema.node("paragraph", null, [testSchema.text("İ foo")]),
    ]);
    const matches = collectProseMirrorMatches(doc, "foo");
    expect(matches).toHaveLength(1);
    expect(doc.textBetween(matches[0]!.from, matches[0]!.to)).toBe("foo");
  });

  it("skips closed detailsContent while searching detailsSummary, and preserves the active match when toggling details (#476)", () => {
    const detailsPos = 10; // paragraph "needle 1" is size 10 (1 + 8 + 1)
    const doc = testSchema.node("doc", null, [
      testSchema.node("paragraph", null, [testSchema.text("needle 1")]),
      testSchema.node("details", { open: false }, [
        testSchema.node("detailsSummary", null, [testSchema.text("Summary needle")]),
        testSchema.node("detailsContent", null, [
          testSchema.node("paragraph", null, [testSchema.text("Hidden needle body")]),
        ]),
      ]),
      testSchema.node("paragraph", null, [testSchema.text("needle 3")]),
    ]);

    // Closed details: matches paragraph 1, summary, and paragraph 3 — NOT hidden detailsContent.
    const closedMatches = collectProseMirrorMatches(doc, "needle");
    expect(closedMatches).toHaveLength(3);
    expect(closedMatches.map((m) => doc.textBetween(m.from, m.to))).toEqual([
      "needle",
      "needle",
      "needle",
    ]);

    const plugin = createFileFindProseMirrorPlugin();
    let state = EditorState.create({ doc, plugins: [plugin] });
    // Focus match index 2 ("needle 3", after the closed details block).
    state = state.apply(
      state.tr.setMeta(FILE_FIND_PROSEMIRROR_PLUGIN_KEY, {
        query: "needle",
        activeIndex: 2,
      }),
    );
    const beforeOpen = FILE_FIND_PROSEMIRROR_PLUGIN_KEY.getState(state)!;
    expect(beforeOpen.matches).toHaveLength(3);
    expect(beforeOpen.activeIndex).toBe(2);
    const activeBeforePos = beforeOpen.matches[2]!.from;

    // Open details: now 4 visible matches, and activeIndex shifts from 2 -> 3 to stay on "needle 3".
    state = state.apply(state.tr.setNodeMarkup(detailsPos, undefined, { open: true }));
    const afterOpen = FILE_FIND_PROSEMIRROR_PLUGIN_KEY.getState(state)!;
    expect(afterOpen.matches).toHaveLength(4);
    expect(afterOpen.activeIndex).toBe(3);
    expect(afterOpen.matches[afterOpen.activeIndex]!.from).toBe(activeBeforePos);

    // Move active match onto the body match inside details (index 2), then close details.
    state = state.apply(
      state.tr.setMeta(FILE_FIND_PROSEMIRROR_PLUGIN_KEY, {
        query: "needle",
        activeIndex: 2,
      }),
    );
    state = state.apply(state.tr.setNodeMarkup(detailsPos, undefined, { open: false }));
    const afterClose = FILE_FIND_PROSEMIRROR_PLUGIN_KEY.getState(state)!;
    expect(afterClose.matches).toHaveLength(3);
    expect(afterClose.activeIndex).toBe(2);
    expect(afterClose.matches[afterClose.activeIndex]!.from).toBe(activeBeforePos);
  });
});
