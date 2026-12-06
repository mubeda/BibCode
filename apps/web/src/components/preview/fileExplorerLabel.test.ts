import { describe, expect, it } from "vite-plus/test";

import { fileManagerLabel, revealInFileExplorerLabel } from "./fileExplorerLabel";

describe("fileManagerLabel", () => {
  it.each([
    ["MacIntel", "Finder"],
    ["Win32", "File Explorer"],
    ["Linux x86_64", "File Manager"],
  ])("maps %s to %s", (platform, expected) => {
    expect(fileManagerLabel(platform)).toBe(expected);
  });
});

describe("revealInFileExplorerLabel", () => {
  it.each([
    ["MacIntel", "Reveal in Finder"],
    ["Win32", "Reveal in File Explorer"],
    ["Linux x86_64", "Reveal in Files"],
  ])("maps %s to %s", (platform, expected) => {
    expect(revealInFileExplorerLabel(platform)).toBe(expected);
  });
});
