import { ThreadId, type WorktreeSetupSnapshot } from "@t3tools/contracts";
import { getVcsTerminology } from "@t3tools/shared/vcs";
import { describe, expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { WorktreeSetupCard } from "./WorktreeSetupCard";

function snapshot(overrides: Partial<WorktreeSetupSnapshot>): WorktreeSetupSnapshot {
  return {
    threadId: ThreadId.make("thread-1"),
    phase: "running",
    startedAt: "2026-10-26T12:00:00.000Z",
    endedAt: null,
    branch: "t3/feature",
    baseRef: "main",
    worktreePath: "/repo/.t3/worktrees/feature",
    setupScript: null,
    stages: [],
    error: null,
    sequence: 1,
    ...overrides,
  };
}

const card = (value: WorktreeSetupSnapshot, kind: "git" | "jj") => (
  <WorktreeSetupCard
    snapshot={value}
    terminology={getVcsTerminology(kind)}
    embedded
    onCancel={null}
    onWorkLocally={null}
    onOpenTerminal={null}
  />
);

describe("WorktreeSetupCard terminology", () => {
  const finished = (phase: WorktreeSetupSnapshot["phase"]) =>
    snapshot({ phase, endedAt: "2026-10-26T12:00:01.000Z", stages: [] });

  it.each([
    ["git", "Worktree"],
    ["jj", "Workspace"],
  ] as const)("uses %s labels for completed and interrupted setup", async (kind, title) => {
    for (const phase of ["done", "failed", "cancelled"] as const) {
      await using screen = await render(card(finished(phase), kind));
      const { container } = screen;
      expect(container.querySelector(`[aria-label="${title} setup"]`)).not.toBeNull();
      expect(container.textContent).toContain(
        phase === "done" ? `${title} ready` : `${title} setup ${phase}`,
      );
    }
  });

  it("keeps setup script failure visible in Jujutsu summaries", async () => {
    const failedSetup = finished("done");
    await using screen = await render(
      card(
        {
          ...failedSetup,
          stages: [
            {
              id: "setup-script",
              status: "failed",
              startedAt: failedSetup.startedAt,
              endedAt: failedSetup.endedAt,
              percent: null,
              detail: null,
              tail: [],
            },
          ],
        },
        "jj",
      ),
    );
    expect(screen.container.textContent).toContain("Workspace ready, setup script failed");
  });
});
