import { ProjectId } from "@t3tools/contracts";
import { JJ_VCS_TERMINOLOGY } from "@t3tools/shared/vcs";
import { describe, expect, it } from "vite-plus/test";

import { resolveSubagentMetadata, subagentDetailPreview } from "./subagentDisplay.js";

describe("subagentDetailPreview", () => {
  it("prefers progress for live work and results for settled work", () => {
    const details = { progress: "Reading files", result: "Found two\n  problems" };
    expect(subagentDetailPreview({ ...details, status: "running" })).toBe("Reading files");
    expect(subagentDetailPreview({ ...details, status: "completed" })).toBe("Found two problems");
    expect(
      subagentDetailPreview({ status: "failed", progress: "Last progress", result: " " }),
    ).toBe("Last progress");
    expect(subagentDetailPreview({ status: "pending" })).toBeNull();
  });

  it("cuts long previews without splitting a grapheme", () => {
    const preview = (prefix: string, grapheme: string) =>
      subagentDetailPreview({
        status: "running",
        progress: `${prefix}${grapheme}${"x".repeat(9)}`,
      });
    expect(preview("a".repeat(278), "🇺🇸")).toBe(`${"a".repeat(278)}…`);
    expect(preview("a".repeat(276), "👩‍💻")).toBe(`${"a".repeat(276)}…`);
    expect(preview("a".repeat(279), "e\u0301")).toBe(`${"a".repeat(279)}…`);
  });
});
describe("resolveSubagentMetadata", () => {
  const parentThread = { projectId: ProjectId.make("parent"), worktreePath: null };
  const parentProject = { workspaceRoot: "/repo" };

  it("uses jj terminology without changing the workspace metadata kinds", () => {
    const input = {
      model: null,
      parentThread,
      parentProject,
      terminology: JJ_VCS_TERMINOLOGY,
    };
    expect(
      resolveSubagentMetadata({
        ...input,
        childThread: { branch: "fix/agents", worktreePath: "/workspaces/agents" },
      }).workspace,
    ).toEqual([{ kind: "ref", label: "Bookmark", value: "fix/agents" }]);
    expect(
      resolveSubagentMetadata({
        ...input,
        childThread: { branch: null, worktreePath: "/workspaces/agents" },
      }).workspace,
    ).toEqual([{ kind: "workspace", label: "Workspace", value: "agents" }]);
  });
});
