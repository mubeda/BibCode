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
});
