import { DEFAULT_SERVER_SETTINGS, EnvironmentId, ProjectId } from "@t3tools/contracts";
import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { RegistryContext } from "@effect/atom-react";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import type { ComposerDraft, ComposerDraftSettingsUpdate } from "../../state/use-composer-drafts";
import type { QueuedThreadMessage } from "../../state/thread-outbox";

import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { type HomeProjectScope } from "../home/homeThreadList";
import {
  filterProjectScopes,
  getProjectScopeSelectionTarget,
  isSameRepository,
  newTaskDestination,
  newTaskListEnvironmentId,
  resolveDraftProjectSelection,
  resolveEnvironmentProjectMatch,
  resolveNewTaskScratchOption,
} from "./new-task-project-selection";

const flowState = vi.hoisted(() => {
  // Assigned once the imports are live; the mocks only read it when a test runs.
  const registry = null as unknown as import("effect/reactivity").AtomRegistry.AtomRegistry;
  const draft: ComposerDraft = { text: "Keep chatting", attachments: [] };
  return {
    registry,
    draft,
    status: {
      branchName: "main",
      vcs: { kind: "jj", unsupportedReason: "This workspace is unsupported" },
    },
    model: { instanceId: "codex", model: "gpt-5" },
  };
});

vi.mock("../../state/olderSettledShelf", () => ({ useOlderSettledCount: () => 0 }));
vi.mock("../triage/usePrepareTriage", () => ({ usePrepareTriage: () => async () => null }));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../state/presentation", () => ({
  useEnvironmentPresentation: () => ({ isReady: true, presentation: null }),
}));
vi.mock("../../state/session", () => ({
  environmentSession: { sessionStateAtom: () => null },
}));
vi.mock("../../state/entities", () => ({
  useProjects: () => [makeProject("project")],
  useThreadShells: () => [],
  useEnvironmentServerConfig: () => ({
    providers: [],
    settings: { ...DEFAULT_SERVER_SETTINGS, defaultThreadEnvMode: "worktree" },
  }),
  useServerConfigs: () => new Map(),
}));
vi.mock("../../lib/modelOptions", () => ({
  buildModelOptions: () => [],
  groupByProvider: () => [],
  serverConfigForCwd: (config: unknown) => config,
  resolveDefaultableModelSelection: () => null,
  resolveNewTaskModelSelection: () => flowState.model,
  resolveSelectableModelSelection: () => flowState.model,
}));
vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: {
    get: (atom: unknown) =>
      atom === "status"
        ? AsyncResult.success(flowState.status)
        : flowState.registry.get(atom as never),
    set: (atom: unknown, value: unknown) => flowState.registry.set(atom as never, value as never),
  },
}));
vi.mock("../../state/projects", () => ({
  projectEnvironment: { readFile: vi.fn(), openScratch: vi.fn() },
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (target: unknown) => ({
    data: target === "status" ? flowState.status : null,
    error: null,
    isPending: false,
  }),
}));
vi.mock("../../state/use-composer-drafts", () => ({
  createNewTaskDraft: () => "new-task:test",
  useComposerDraft: () => flowState.draft,
  getComposerDraftSnapshot: () => flowState.draft,
  updateComposerDraftSettings: (_key: string, settings: ComposerDraftSettingsUpdate) => {
    flowState.draft = { ...flowState.draft, ...settings };
  },
  useStickyComposerModelSelection: () => null,
  composerDraftsLoadedAtom: Atom.make(true),
  retargetNewTaskDraft: vi.fn(),
  setComposerDraftText: vi.fn(),
  isNewTaskDraftKey: (key: string) => key.startsWith("new-task:"),
  clearComposerDraft: vi.fn(),
  appendComposerDraftAttachments: vi.fn(),
  removeComposerDraftAttachment: vi.fn(),
  replaceComposerDraftAttachments: vi.fn(),
  setStickyComposerModelSelection: vi.fn(),
  setComposerDraftContext: vi.fn(),
  scheduleUnusedComposerAttachmentCleanup: vi.fn(),
  isComposerDraftEmpty: (draft: ComposerDraft) =>
    draft.text === "" && draft.attachments.length === 0,
}));
vi.mock("../../state/queries", () => ({
  useBranches: () => ({ data: { isRepo: true }, isPending: false }),
  useDebouncedValue: (value: string) => value,
  usePaginatedBranches: () => ({
    refs: [{ name: "main", current: true, isDefault: true, worktreePath: null }],
    data: { nextCursor: null },
    isPending: false,
    isFetchingNextPage: false,
    refresh: vi.fn(),
    loadNext: vi.fn(),
  }),
}));
vi.mock("../../state/vcs", () => ({ vcsEnvironment: { status: () => "status" } }));
vi.mock("../../state/use-worktree-repository-choices", () => ({
  useWorktreeRepositoryChoices: () => ({ choices: [], tracksGitRepositories: false }),
}));
vi.mock("../../state/thread-outbox", () => ({
  flattenQueuedThreadMessages: () => [],
  threadOutboxManager: {},
}));
vi.mock("../../state/use-thread-outbox", () => ({
  useThreadOutboxMessages: () => ({}),
  holdEditingQueuedMessage: vi.fn(),
  releaseEditingQueuedMessage: vi.fn(),
}));
vi.mock("../../state/use-remote-environment-registry", () => ({
  useSavedRemoteConnections: () => ({ savedConnectionsById: {} }),
  useRemoteConnectionStatus: () => ({ connectedEnvironments: [] }),
  setPendingConnectionError: vi.fn(),
}));
vi.mock("../../state/project-grouping", () => ({
  useMobileProjectGroupingSettings: () => ({ sidebarProjectGroupingMode: "repository" }),
}));
vi.mock("./use-legacy-plan-mode-enabled", () => ({
  useLegacyPlanModeState: () => ({ enabled: false, loaded: true }),
}));

vi.mock("../../state/orchestration", () => ({ orchestrationEnvironment: {} }));
vi.mock("../../state/threads", () => ({ olderSettledThreads: {}, threadFamilies: {} }));
vi.mock("../../state/pull-requests", () => ({ composerPullRequests: {} }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../../state/use-model-option-memory", () => ({
  rememberModelOptions: vi.fn(),
  withRememberedModelOptions: (value: unknown) => value,
}));
vi.mock("../../state/peerLinks", () => ({ useLinkedEnvironments: () => new Map() }));
vi.mock("../../state/project-has-threads", () => ({ useProjectHasThreads: () => false }));
vi.mock("../../state/workspace", () => ({
  useConnectionsReady: () => true,
  useWorkspaceEnvironments: () => [],
}));
vi.mock("../../state/shell", () => ({ useEnvironmentShellReadiness: () => ({}) }));
vi.mock("../../lib/clock", () => ({ useNowMinuteMs: () => 0 }));

import { NewTaskFlowProvider, useNewTaskFlow } from "./new-task-flow-provider";
import { updateNewTaskFlowState } from "./new-task-flow-state";

flowState.registry = AtomRegistry.make();

describe("unsupported new-task workspace recovery", () => {
  it.each(["saved", "default"])(
    "can leave an unsupported %s worktree choice and build a local chat task",
    async (source) => {
      Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
      flowState.draft = {
        text: "Keep chatting",
        attachments: [],
        ...(source === "saved"
          ? { workspaceSelection: { mode: "worktree", branch: "main", worktreePath: null } }
          : {}),
      };
      // Picking the project binds the flow to its draft (see setProject).
      updateNewTaskFlowState("test-flow", { draftKey: "new-task:test" });
      const container = document.createElement("div");
      const root = createRoot(container);
      const metadata = {
        threadId: "thread",
        commandId: "command",
        messageId: "message",
        createdAt: "2026-07-01T00:00:00.000Z",
      };
      function CaptureFlow() {
        const flow = useNewTaskFlow();
        const [message, setMessage] = useState<QueuedThreadMessage | null>(null);
        return createElement(
          "div",
          null,
          createElement("output", { "data-mode": true }, flow.workspaceMode),
          createElement("output", { "data-supported": true }, String(flow.vcsActionsSupported)),
          createElement(
            "button",
            { "data-local": true, onClick: () => flow.setWorkspaceMode("local") },
            "Use local",
          ),
          createElement(
            "button",
            { "data-worktree": true, onClick: () => flow.setWorkspaceMode("worktree") },
            "Use worktree",
          ),
          createElement(
            "button",
            {
              "data-create": true,
              onClick: () => setMessage(flow.buildPendingTaskMessage(metadata)),
            },
            "Create task",
          ),
          createElement("output", { "data-message": true }, message?.text ?? "blocked"),
          createElement("output", { "data-created-mode": true }, message?.creation?.workspaceMode),
        );
      }
      try {
        await act(async () =>
          root.render(
            createElement(
              RegistryContext.Provider,
              { value: flowState.registry },
              createElement(
                NewTaskFlowProvider,
                { active: true, flowKey: "test-flow" },
                createElement(CaptureFlow),
              ),
            ),
          ),
        );
        expect(container.querySelector("[data-mode]")?.textContent).toBe("worktree");
        expect(container.querySelector("[data-supported]")?.textContent).toBe("false");
        await act(async () => container.querySelector<HTMLButtonElement>("[data-create]")!.click());
        expect(container.querySelector("[data-message]")?.textContent).toBe("blocked");
        await act(async () => {
          container.querySelector<HTMLButtonElement>("[data-local]")!.click();
          root.render(
            createElement(
              RegistryContext.Provider,
              { value: flowState.registry },
              createElement(
                NewTaskFlowProvider,
                { active: true, flowKey: "test-flow" },
                createElement(CaptureFlow),
              ),
            ),
          );
        });
        expect(container.querySelector("[data-mode]")?.textContent).toBe("local");
        await act(async () => container.querySelector<HTMLButtonElement>("[data-create]")!.click());
        expect(container.querySelector("[data-message]")?.textContent).toBe("Keep chatting");
        expect(container.querySelector("[data-created-mode]")?.textContent).toBe("local");
        await act(async () => {
          container.querySelector<HTMLButtonElement>("[data-worktree]")!.click();
          root.render(
            createElement(
              RegistryContext.Provider,
              { value: flowState.registry },
              createElement(
                NewTaskFlowProvider,
                { active: true, flowKey: "test-flow" },
                createElement(CaptureFlow),
              ),
            ),
          );
        });
        expect(container.querySelector("[data-mode]")?.textContent).toBe("local");
      } finally {
        await act(async () => root.unmount());
      }
    },
  );
});

function makeProject(
  id: string,
  environmentId = "environment",
  options: {
    readonly title?: string;
    readonly workspaceRoot?: string;
    readonly repositoryKey?: string;
  } = {},
): EnvironmentProject {
  return {
    environmentId: EnvironmentId.make(environmentId),
    id: ProjectId.make(id),
    title: options.title ?? id,
    workspaceRoot: options.workspaceRoot ?? `/work/${id}`,
    repositoryIdentity: options.repositoryKey
      ? {
          canonicalKey: options.repositoryKey,
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: `https://${options.repositoryKey}.git`,
          },
        }
      : null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:00:00.000Z",
  };
}

function makeScope(projects: ReadonlyArray<EnvironmentProject>): HomeProjectScope {
  return {
    key: "github.com/t3tools/t3code",
    title: "T3 Code",
    representative: projects[0]!,
    projects,
    projectRefs: projects.map((project) => ({
      environmentId: project.environmentId,
      projectId: project.id,
    })),
    pinned: false,
    archived: false,
  };
}

describe("getProjectScopeSelectionTarget", () => {
  it("prefers a connected copy of a project that spans environments", () => {
    const mac = makeProject("t3code", "mac");
    const server = makeProject("t3code", "server");
    const target = (connected: ReadonlyArray<string>, preferred: string | null = null) =>
      getProjectScopeSelectionTarget(
        makeScope([mac, server]),
        preferred === null ? null : EnvironmentId.make(preferred),
        new Set(connected.map((id) => EnvironmentId.make(id))),
      );
    expect(target(["server"])).toBe(server);
    expect(target(["server"], "mac")).toBe(server);
    expect(target(["mac", "server"], "server")).toBe(server);
    expect(target(["mac", "server"])).toBe(mac);
    // With nothing connected, the usual order still applies.
    expect(target([], "server")).toBe(server);
    expect(target([])).toBe(mac);
  });
});

describe("filterProjectScopes", () => {
  it("finds a project typed without its accents", () => {
    const composed = makeScope([makeProject("cv", "environment", { title: "Résumé" })]);
    const decomposed = makeScope([
      makeProject("cv", "environment", { title: "Re\u0301sume\u0301" }),
    ]);
    expect(filterProjectScopes([composed], "resume")).toEqual([composed]);
    expect(filterProjectScopes([decomposed], "résumé")).toEqual([decomposed]);
  });
});

describe("newTaskListEnvironmentId", () => {
  it("reads a disabled or removed host's filter as all environments, like the thread list", () => {
    const disabled = EnvironmentId.make("disabled");
    const enabled = EnvironmentId.make("enabled");
    const environments = [
      { environmentId: disabled, isEnabled: false },
      { environmentId: enabled, isEnabled: true },
    ];

    expect(newTaskListEnvironmentId(disabled, environments)).toBeNull();
    expect(newTaskListEnvironmentId(EnvironmentId.make("removed"), environments)).toBeNull();
    expect(newTaskListEnvironmentId(enabled, environments)).toBe(enabled);
  });
});

describe("resolveEnvironmentProjectMatch", () => {
  it("follows the same repository onto the target machine", () => {
    const selected = makeProject("t3code", "mac", { repositoryKey: "github.com/t3tools/t3code" });
    const target = [
      makeProject("other", "server", { repositoryKey: "github.com/t3tools/other" }),
      makeProject("t3code-clone", "server", { repositoryKey: "github.com/t3tools/t3code" }),
    ];
    expect(resolveEnvironmentProjectMatch(target, selected)).toBe(target[1]);
    expect(isSameRepository(target[1]!, selected)).toBe(true);
  });
});

describe("resolveDraftProjectSelection", () => {
  const projects = [makeProject("t3code"), makeProject("t3code-2")];
  const draft = { incomingShareId: undefined, pickerClosed: false };

  it("selects the only logical project for shared content", () => {
    expect(
      resolveDraftProjectSelection(null, projects, [makeScope(projects)], {
        ...draft,
        incomingShareId: "share",
      }),
    ).toEqual({ kind: "select", project: projects[0] });
  });

  it("dismisses the draft when the first picker closes without a choice", () => {
    expect(
      resolveDraftProjectSelection(null, projects, [makeScope(projects)], {
        ...draft,
        pickerClosed: true,
      }),
    ).toEqual({ kind: "dismiss" });
  });

  it("keeps the draft when the picker closes after a choice", () => {
    expect(
      resolveDraftProjectSelection("environment:t3code-2", projects, [makeScope(projects)], {
        ...draft,
        pickerClosed: true,
      }),
    ).toEqual({ kind: "preserve" });
  });
});

describe("newTaskDestination", () => {
  const picker = { draft: { requestId: "request" } };

  function destination(options: {
    readonly useLastProject: boolean | undefined;
    readonly projects: ReadonlyArray<EnvironmentProject>;
    readonly current?: EnvironmentProject;
    readonly filtered?: EnvironmentProject;
    readonly last?: { readonly environmentId: string; readonly projectId: string };
  }) {
    return newTaskDestination({
      projects: options.projects,
      requestId: "request",
      useLastProject: options.useLastProject,
      currentProject: options.current && {
        environmentId: options.current.environmentId,
        projectId: options.current.id,
      },
      filteredProject: options.filtered && {
        environmentId: options.filtered.environmentId,
        projectId: options.filtered.id,
      },
      lastProject: options.last,
    });
  }

  it("starts in the current thread's project ahead of the filtered and remembered ones", () => {
    const projects = [makeProject("remembered"), makeProject("current", "other-environment")];
    expect(
      destination({
        useLastProject: true,
        projects,
        current: projects[1],
        filtered: projects[0],
        last: { environmentId: "environment", projectId: "remembered" },
      }),
    ).toEqual({
      draft: { requestId: "request", environmentId: "other-environment", projectId: "current" },
    });
  });

  it("starts in the remembered project of its own environment when there is no current one", () => {
    const projects = [makeProject("chosen"), makeProject("chosen", "other-environment")];
    expect(
      destination({
        useLastProject: true,
        projects,
        last: { environmentId: "other-environment", projectId: "chosen" },
      }),
    ).toEqual({
      draft: { requestId: "request", environmentId: "other-environment", projectId: "chosen" },
    });
  });

  it("always opens the picker when the preference is off", () => {
    const only = makeProject("only");
    expect(
      destination({
        useLastProject: false,
        projects: [only],
        current: only,
        filtered: only,
        last: { environmentId: "environment", projectId: "only" },
      }),
    ).toEqual(picker);
  });
});

describe("resolveNewTaskScratchOption", () => {
  const environmentId = EnvironmentId.make("environment");
  const otherId = EnvironmentId.make("other");

  it("keeps the selected environment when every offering environment is connected", () => {
    expect(
      resolveNewTaskScratchOption({
        environments: [
          { environmentId: otherId, connectionState: "connected" },
          { environmentId, connectionState: "connected" },
        ],
        serverConfigs: new Map([
          [environmentId, { scratchWorkspaceRoot: "/scratch" }],
          [otherId, { scratchWorkspaceRoot: "/other-scratch" }],
        ]),
        selectedEnvironmentId: environmentId,
      }),
    ).toEqual({ environmentId, ready: true });
  });
});
