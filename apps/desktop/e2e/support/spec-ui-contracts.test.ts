// @effect-diagnostics nodeBuiltinImport:off - Contract test reads E2E spec and web source files directly.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

const repoRoot = NodePath.resolve(import.meta.dirname, "../../../..");
const specsDir = NodePath.join(repoRoot, "apps/desktop/e2e/specs");
const webSrcDir = NodePath.join(repoRoot, "apps/web/src");

function readSpec(fileName: string): string {
  return NodeFS.readFileSync(NodePath.join(specsDir, fileName), "utf8");
}

function readWebSource(relativePath: string): string {
  return NodeFS.readFileSync(NodePath.join(webSrcDir, relativePath), "utf8");
}

describe("packaged desktop E2E spec UI contracts (#492)", () => {
  it("platform-capabilities asserts plain Authenticated on the Codex card instead of the removed account email toggle", () => {
    const spec = readSpec("platform-capabilities.e2e.ts");
    const cardSource = readWebSource("components/settings/ProviderInstanceCard.tsx");
    expect(cardSource).toContain("bg-card");
    expect(spec).not.toContain("Toggle account email visibility");
    expect(spec).not.toContain("fixture@example.test");
    expect(spec).toContain("contains(@class, 'bg-card') and .//*[normalize-space()='Codex']");
    expect(spec).toContain("normalize-space()='Authenticated'");
  });

  it("composer-native-triggers checks the Docs skill chip instead of literal '/docs ' text", () => {
    const spec = readSpec("composer-native-triggers.e2e.ts");
    const editorSource = readWebSource("components/ComposerPromptEditor.tsx");
    expect(editorSource).toContain('data-composer-skill-chip="true"');
    expect(spec).not.toContain('waitForComposerValue("/docs ")');
    expect(spec).toContain('visibleComposerChipTexts("data-composer-skill-chip")');
    expect(spec).toContain('"Docs"');
  });

  it("chat-activity-panel matches RIGHT_PANEL_STORAGE_VERSION from rightPanelStore.ts", () => {
    const storeSource = readWebSource("rightPanelStore.ts");
    const match = /const RIGHT_PANEL_STORAGE_VERSION = (\d+);/.exec(storeSource);
    expect(match).not.toBeNull();
    const expectedVersion = Number(match![1]);

    const spec = readSpec("chat-activity-panel.e2e.ts");
    expect(spec).toContain(`version: ${expectedVersion}, isOpen: false, kinds: ["diff"]`);
  });

  it("pierre-diffs selects the Git Manager Commit tab instead of the renamed Changes tab", () => {
    const panelSource = readWebSource("components/gitManager/GitManagerPanel.tsx");
    expect(panelSource).toContain("<span>Commit</span>");

    const spec = readSpec("pierre-diffs.e2e.ts");
    expect(spec).not.toContain('normalize-space()="Changes"');
    expect(spec).toContain('normalize-space()="Commit"');
  });

  it("source-control-review selects modal dialogs via [data-slot='dialog-popup'] instead of bare [role='dialog']", () => {
    const dialogSource = readWebSource("components/ui/dialog.tsx");
    expect(dialogSource).toContain('data-slot="dialog-popup"');

    const spec = readSpec("source-control-review.e2e.ts");
    expect(spec).not.toContain("browser.$('[role=\"dialog\"]')");
    expect(spec).toContain('[data-slot="dialog-popup"]');
  });
});
