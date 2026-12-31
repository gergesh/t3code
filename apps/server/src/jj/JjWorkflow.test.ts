import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, vi } from "@effect/vitest";
import { EventId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { TextGenerationError } from "@t3tools/contracts/git";
import { ServerSettingsError } from "@t3tools/contracts/settings";
import {
  SourceControlProviderError,
  SourceControlProviderKind,
} from "@t3tools/contracts/sourceControl";
import type * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { pullRequestServiceTestLayer } from "../../testkit/PullRequestFixtures.ts";
import { ServerConfig, layerTest as serverConfigLayerTest } from "../config.ts";
import * as GitManager from "../git/GitManager.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as JjVcsDriver from "../vcs/JjVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import {
  createJjRepo,
  describeJj,
  runGit,
  runJj,
  withJjRepo,
  type JjRepoFixture,
} from "../vcs/testing/JjTestSupport.ts";
import * as JjWorkflow from "./JjWorkflow.ts";
import { makeJjRemotes } from "./JjRemotes.ts";
import { workspaceNameForRef } from "./JjWorkspaces.ts";

const projectId = ProjectId.make("workflow-project");

type ProviderService = SourceControlProvider.SourceControlProvider["Service"];

/** A GitHub-shaped host with no change requests; tests override the calls they answer. */
const fakeProvider = (overrides: Partial<ProviderService>): ProviderService => {
  const kind = SourceControlProviderKind.make("github");
  const failing = (operation: string) => (input: { readonly cwd: string }) =>
    Effect.fail(
      new SourceControlProviderError({
        provider: kind,
        operation,
        cwd: input.cwd,
        detail: `This test does not expect ${operation}.`,
      }),
    );
  return {
    kind,
    repositoryNameFromRemoteUrl: () => null,
    headBranchProbe: ({ headSelectors, state }) => ({
      headSelectors,
      limit: state === "open" ? 1 : 20,
    }),
    readChangeRequestTemplate: () => Effect.succeedNone,
    listChangeRequests: () => Effect.succeed([]),
    getDefaultBranch: () => Effect.succeed("main"),
    getChangeRequest: failing("getChangeRequest"),
    createChangeRequest: failing("createChangeRequest"),
    getRepositoryCloneUrls: failing("getRepositoryCloneUrls"),
    createRepository: failing("createRepository"),
    checkoutChangeRequest: failing("checkoutChangeRequest"),
    ...overrides,
  };
};

const textGeneration: TextGeneration.TextGeneration["Service"] = {
  generateCommitMessage: () => Effect.succeed({ subject: "Workflow change", body: "" }),
  generatePrContent: () => Effect.succeed({ title: "Workflow change", body: "Workflow body" }),
  generateBranchName: () => Effect.succeed({ branch: "feature/workflow-change" }),
  generateThreadTitle: () => Effect.succeed({ title: "Workflow change" }),
  generateReviewGuide: () =>
    Effect.fail(
      new TextGenerationError({ operation: "generateReviewGuide", detail: "not exercised" }),
    ),
  generateTranscriptionPostProcessing: () =>
    Effect.fail(
      new TextGenerationError({
        operation: "generateTranscriptionPostProcessing",
        detail: "not exercised",
      }),
    ),
};

const seedProject = (workspaceRoot: string) =>
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    const now = "2026-01-01T00:00:00.000Z";
    yield* projects.apply({
      sequence: 1,
      eventId: EventId.make("event:workflow-project"),
      aggregateKind: "project",
      aggregateId: projectId,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      occurredAt: now,
      payload: {
        projectId,
        title: "Project",
        workspaceRoot,
        defaultModelSelection: null,
        scripts: [],
        trackedFolders: [],
        createdAt: now,
        updatedAt: now,
      },
    });
  });

/**
 * The workflow over real stores, settings, Git driver and `GitManager` (which opens change
 * requests for jj bookmarks); only the hosting provider and the text writer are fakes.
 */
const withWorkflow = <A, E>(
  setting: string | ServerSettingsError | ((base: string) => string),
  use: (
    fixture: JjRepoFixture & {
      readonly workflow: JjWorkflow.JjWorkflow["Service"];
      readonly home: string;
      readonly defaultDirectory: string;
    },
  ) => Effect.Effect<A, E>,
  options: {
    readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
    readonly provider?: Partial<ProviderService>;
    readonly colocated?: boolean;
  } = {},
) =>
  withJjRepo(
    {
      prefix: "t3-jj-workflow-",
      seed: true,
      ...(options.colocated === undefined ? {} : { colocated: options.colocated }),
    },
    (repo) =>
      Effect.gen(function* () {
        const home = repo.path.join(repo.base, "home");
        const defaultDirectory = repo.path.join(repo.base, "default-worktrees");
        const configuredSetting = typeof setting === "function" ? setting(repo.base) : setting;
        const config = yield* ServerConfig.pipe(
          Effect.provide(serverConfigLayerTest(repo.root, repo.path.join(repo.base, "config"))),
        );
        const settingsLayer = ServerSettings.ServerSettingsService.layerTest({
          ...options.settings,
          worktreesDirectory: typeof configuredSetting === "string" ? configuredSetting : "",
        });
        const provider = fakeProvider(options.provider ?? {});
        const services = Layer.mergeAll(
          typeof configuredSetting === "string"
            ? settingsLayer
            : Layer.effect(
                ServerSettings.ServerSettingsService,
                Effect.map(ServerSettings.ServerSettingsService, (settings) => ({
                  ...settings,
                  getSettings: Effect.fail(configuredSetting),
                })),
              ).pipe(Layer.provide(settingsLayer)),
          ProviderRegistry.layerEmpty,
          Layer.succeed(ProjectSetupScriptRunner.ProjectSetupScriptRunner, {
            runForThread: () => Effect.succeed({ status: "no-script" as const }),
          }),
          Layer.succeed(SourceControlProviderRegistry.SourceControlProviderRegistry, {
            resolveLink: () => Effect.undefined,
            get: () => Effect.succeed(provider),
            resolve: () => Effect.succeed(provider),
            resolveHandle: () => Effect.succeed({ provider, context: null }),
            discover: Effect.succeed([]),
          }),
          Layer.succeed(TextGeneration.TextGeneration, textGeneration),
          pullRequestServiceTestLayer(),
          Layer.merge(ProjectionStore.layer, ProjectStore.layer).pipe(
            Layer.provideMerge(SqlitePersistence.layerMemory),
          ),
        );
        const layer = GitManager.layer.pipe(
          Layer.provideMerge(services),
          Layer.provideMerge(GitVcsDriver.layer),
          Layer.provideMerge(VcsProcess.layer),
          Layer.provideMerge(
            Layer.mergeAll(
              Layer.succeed(ServerConfig, { ...config, worktreesDir: defaultDirectory }),
              NodeServices.layer,
              NodeCrypto.layer,
            ),
          ),
        );
        return yield* Effect.gen(function* () {
          yield* seedProject(repo.root).pipe(Effect.orDie);
          const workflow = yield* JjWorkflow.make.pipe(
            Effect.provideService(JjVcsDriver.JjVcsDriver, repo.driver),
            Effect.provideService(VcsProcess.VcsProcess, repo.process),
            Effect.provideService(HostProcess.HomeDirectory, home),
            Effect.provideService(HostProcess.Environment, {}),
          );
          return yield* use({ ...repo, workflow, home, defaultDirectory });
        }).pipe(Effect.provide(layer));
      }),
  );

const createInput = (root: string) => ({
  cwd: root,
  refName: "main",
  newRefName: "feat/settings",
  path: null,
});

describeJj("JjWorkflow.hasCommit", () => {
  it.effect.each([true, false])(
    "finds the working copy's base and unexported bookmarks (colocated: %s)",
    (colocated) =>
      withWorkflow(
        "",
        ({ root, workflow }) =>
          Effect.gen(function* () {
            for (const refName of ["HEAD", "main", "refs/heads/main"]) {
              assert.isTrue(yield* workflow.hasCommit({ cwd: root, refName }), refName);
            }
            assert.isFalse(yield* workflow.hasCommit({ cwd: root, refName: "missing" }));
            yield* runJj(root, ["new", "root()"]);
            assert.isFalse(yield* workflow.hasCommit({ cwd: root, refName: "HEAD" }));
          }),
        { colocated },
      ),
  );
});

describeJj("JjWorkflow status cache invalidation", () => {
  it.effect("retains repository metadata and ref snapshots across status polls", () =>
    withWorkflow("", ({ workflow, root, driver }) => {
      const listBookmarks = vi.spyOn(driver, "listBookmarks");
      const invalidateRepoCaches = vi.spyOn(driver, "invalidateRepoCaches");

      return Effect.gen(function* () {
        yield* workflow.listRefs({ cwd: root });
        const snapshotReads = listBookmarks.mock.calls.length;
        assert.isAbove(snapshotReads, 0);

        for (let poll = 0; poll < 2; poll++) {
          yield* workflow.invalidateLocalStatus(root);
          yield* workflow.invalidateRemoteStatus(root);
          yield* workflow.listRefs({ cwd: root });
        }

        assert.equal(listBookmarks.mock.calls.length, snapshotReads);
        assert.equal(invalidateRepoCaches.mock.calls.length, 0);

        yield* workflow.invalidateStatus(root);
        yield* workflow.listRefs({ cwd: root });

        assert.equal(listBookmarks.mock.calls.length, snapshotReads + 1);
        assert.equal(invalidateRepoCaches.mock.calls.length, 1);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            listBookmarks.mockRestore();
            invalidateRepoCaches.mockRestore();
          }),
        ),
      );
    }),
  );

  it.effect("drops a cached ref snapshot when the repository markers are replaced", () =>
    withWorkflow("", ({ workflow, root, base, fileSystem, path }) =>
      Effect.gen(function* () {
        const before = yield* workflow.listRefs({ cwd: root });
        assert.isAbove(before.refs.length, 0);

        yield* fileSystem.rename(path.join(root, ".jj"), path.join(base, "old-jj"));
        yield* fileSystem.rename(path.join(root, ".git"), path.join(base, "old-git"));
        yield* createJjRepo(root);

        const after = yield* workflow.listRefs({ cwd: root });
        assert.deepEqual(after.refs, []);
      }),
    ),
  );

  it.effect("invalidates cached default metadata and refs after a bookmark mutation", () =>
    withWorkflow("", ({ workflow, root, driver }) =>
      Effect.gen(function* () {
        assert.equal(yield* driver.resolveDefaultBookmark(root), "main");
        yield* workflow.listRefs({ cwd: root });

        yield* workflow.renameBranch({
          cwd: root,
          oldBranch: "main",
          newBranch: "renamed",
          exactName: true,
        });

        assert.notEqual(yield* driver.resolveDefaultBookmark(root), "main");
        const refs = yield* workflow.listRefs({ cwd: root });
        assert.isFalse(refs.refs.some((ref) => ref.name === "main"));
        assert.isTrue(refs.refs.some((ref) => ref.name === "renamed"));
      }),
    ),
  );

  it.effect("refreshes cached refs after a direct remote bookmark mutation", () =>
    withWorkflow("", ({ workflow, root, driver, process }) =>
      Effect.gen(function* () {
        yield* workflow.listRefs({ cwd: root });
        yield* makeJjRemotes({ driver, process }).bookmarkTo({
          cwd: root,
          name: "remote-created",
          revset: "@-",
          operation: "test",
        });
        const refs = yield* workflow.listRefs({ cwd: root });
        assert.isTrue(refs.refs.some((ref) => ref.name === "remote-created"));
      }),
    ),
  );
});

describeJj("JjWorkflow worktree directory settings", () => {
  it.effect("uses the options directory instead of the server setting", () =>
    withWorkflow("~/settings-worktrees", ({ workflow, root, base }) =>
      Effect.gen(function* () {
        const directory = `${base}/options-worktrees`;
        const created = yield* workflow.createWorktree(createInput(root), {
          worktreesDirectory: directory,
        });
        assert.equal(created.worktree.path, `${directory}/project/feat-settings`);
      }),
    ),
  );

  it.effect("uses the configured absolute directory", () =>
    withWorkflow(
      (base) => `${base}/custom-worktrees`,
      ({ workflow, root, base }) =>
        Effect.gen(function* () {
          const created = yield* workflow.createWorktree(createInput(root));
          assert.equal(created.worktree.path, `${base}/custom-worktrees/project/feat-settings`);
        }),
    ),
  );

  it.effect("expands the home directory from server settings", () =>
    withWorkflow("~/worktrees", ({ workflow, root, home }) =>
      Effect.gen(function* () {
        const created = yield* workflow.createWorktree(createInput(root));
        assert.equal(created.worktree.path, `${home}/worktrees/project/feat-settings`);
      }),
    ),
  );

  it.effect.each(["relative/worktrees", "/", "C:\\"] as const)(
    "rejects invalid configured directory $0",
    (setting) =>
      withWorkflow(setting, ({ workflow, root }) =>
        Effect.gen(function* () {
          const error = yield* workflow.createWorktree(createInput(root)).pipe(Effect.flip);
          assert.include(
            error.detail,
            "must be an absolute folder on this machine, not a drive root",
          );
        }),
      ),
  );

  it.effect("allows an explicit workspace path despite invalid directory settings", () =>
    withWorkflow("relative/worktrees", ({ workflow, root }) =>
      Effect.gen(function* () {
        const destination = `${root}/explicit-workspace`;
        const created = yield* workflow.createWorktree({ ...createInput(root), path: destination });
        assert.equal(created.worktree.path, destination);
      }),
    ),
  );

  it.effect.each([
    { name: "empty", setting: "" },
    {
      name: "unavailable",
      setting: new ServerSettingsError({
        settingsPath: "<test>",
        operation: "read-file",
        cause: new Error("settings unavailable"),
      }),
    },
  ])("falls back to the configured default when settings are $name", ({ setting }) =>
    withWorkflow(setting, ({ workflow, root, defaultDirectory }) =>
      Effect.gen(function* () {
        const created = yield* workflow.createWorktree(createInput(root));
        assert.equal(created.worktree.path, `${defaultDirectory}/project/feat-settings`);
      }),
    ),
  );
});

describeJj("JjWorkflow worktree submodule settings", () => {
  it.effect.each([
    { name: "default", projectOverride: false },
    { name: "project override", projectOverride: true },
  ])(
    "disables submodules using the $name setting and retains progress callbacks",
    ({ projectOverride }) =>
      withWorkflow(
        "",
        ({ workflow, root, fileSystem }) =>
          Effect.gen(function* () {
            yield* fileSystem.writeFileString(`${root}/.gitmodules`, "");
            yield* fileSystem.writeFileString(
              `${root}/t3.json`,
              '{"worktreeSubmodules":"recursive"}\n',
            );
            yield* runJj(root, ["commit", "-m", "Submodule policy"]);
            yield* runJj(root, ["bookmark", "set", "main", "-r", "@-"]);
            const events: string[] = [];
            const created = yield* workflow.createWorktree(createInput(root), {
              progress: {
                onWorktreeClaimed: (path) =>
                  Effect.sync(() => {
                    events.push(`claimed:${path}`);
                  }),
                onSubmodulesDisabled: ({ source }) =>
                  Effect.sync(() => {
                    events.push(`disabled:${source}`);
                  }),
                onSubmodulesStarted: () =>
                  Effect.sync(() => {
                    events.push("started");
                  }),
              },
            });
            assert.deepStrictEqual(events, [
              `claimed:${created.worktree.path}`,
              "disabled:settings",
            ]);
            assert.isTrue(yield* fileSystem.exists(`${created.worktree.path}/.gitmodules`));
          }),
        {
          settings: {
            worktreeSubmodules: projectOverride ? "recursive" : "none",
            projectSettingsOverrides: projectOverride
              ? { [projectId]: { worktreeSubmodules: "none" } }
              : {},
          },
        },
      ),
  );

  it.effect("lets explicit submodule options override settings without losing progress", () =>
    withWorkflow(
      "",
      ({ workflow, root, fileSystem }) =>
        Effect.gen(function* () {
          yield* fileSystem.writeFileString(`${root}/.gitmodules`, "");
          yield* runJj(root, ["commit", "-m", "Submodule metadata"]);
          yield* runJj(root, ["bookmark", "set", "main", "-r", "@-"]);
          const events: string[] = [];
          const created = yield* workflow.createWorktree(createInput(root), {
            submodules: "recursive",
            progress: {
              onWorktreeClaimed: (path) =>
                Effect.sync(() => {
                  events.push(`claimed:${path}`);
                }),
              onSubmodulesStarted: () =>
                Effect.sync(() => {
                  events.push("started");
                }),
              onSubmodulesFinished: ({ ok }) =>
                Effect.sync(() => {
                  events.push(`finished:${ok}`);
                }),
              onSubmodulesDisabled: () =>
                Effect.sync(() => {
                  events.push("disabled");
                }),
            },
          });
          assert.deepStrictEqual(events, [
            `claimed:${created.worktree.path}`,
            "started",
            "finished:true",
          ]);
        }),
      { settings: { worktreeSubmodules: "none" } },
    ),
  );
});

describeJj("JjWorkflow change-request identity", () => {
  it.effect("finds an imported alias PR without source bookmarks or an available fork", () => {
    const probes: Array<string> = [];
    return withWorkflow(
      "",
      ({ workflow, root, base, driver, fileSystem }) =>
        Effect.gen(function* () {
          const alias = "z-imported-pr";
          yield* runJj(root, ["bookmark", "create", "aaa-unrelated", "-r", "main"]);
          yield* runJj(root, [
            "git",
            "remote",
            "add",
            "origin",
            "https://github.com/upstream/repo.git",
          ]);
          const fork = `${base}/fork.git`;
          yield* runGit(root, ["init", "--bare", fork]);
          yield* runGit(root, ["push", fork, "refs/heads/main:refs/heads/topic"]);
          yield* runJj(root, ["git", "remote", "add", "contributor", fork]);
          yield* runGit(root, [
            "fetch",
            "--refmap=",
            "contributor",
            `refs/heads/topic:refs/heads/${alias}`,
          ]);
          yield* runJj(root, ["git", "import"]);
          yield* fileSystem.remove(fork, { recursive: true });
          yield* runGit(root, [
            "config",
            "remote.contributor.url",
            "https://github.com/contributor/repo.git",
          ]);
          yield* runGit(root, ["config", `branch.${alias}.remote`, "contributor"]);
          yield* runGit(root, ["config", `branch.${alias}.merge`, "refs/heads/topic"]);
          yield* runGit(root, ["config", `branch.${alias}.t3code-imported-pr-head`, "true"]);
          assert.isFalse(
            (yield* driver.listBookmarks(root)).some(
              (bookmark) => bookmark.name === alias && bookmark.remote === "origin",
            ),
          );
          assert.isFalse(
            (yield* driver.listBookmarks(root)).some(
              (bookmark) => bookmark.name === "topic" && bookmark.remote === "contributor",
            ),
          );
          const cwd = `${base}/imported-workspace`;
          yield* runJj(root, [
            "workspace",
            "add",
            "--name",
            workspaceNameForRef(alias),
            "-r",
            "main",
            cwd,
          ]);
          const result = yield* workflow.runStackedAction({
            actionId: "imported-pr",
            cwd,
            action: "create_pr",
          });
          assert.equal(result.push.status, "skipped_not_requested");
          assert.equal(result.pr.status, "opened_existing");
          if (result.pr.status !== "opened_existing") {
            throw new Error(`Expected existing imported PR, got ${result.pr.status}`);
          }
          assert.equal(result.pr.headBranch, "topic");
          assert.equal(result.pr.number, 42);
          assert.include(probes, "contributor:topic");
          const rejectedPush = yield* workflow
            .runStackedAction({ actionId: "imported-push", cwd, action: "push" })
            .pipe(Effect.flip);
          assert.include(rejectedPush.message, "source repository");
        }),
      {
        provider: {
          listChangeRequests: (input) =>
            Effect.sync(() => {
              probes.push(input.headSelector);
              return [
                {
                  provider: SourceControlProviderKind.make("github"),
                  state: "open" as const,
                  number: 42,
                  title: "Fork change",
                  url: "https://github.com/upstream/repo/pull/42",
                  baseRefName: "main",
                  headRefName: "topic",
                  isCrossRepository: true,
                  headRepositoryNameWithOwner: "contributor/repo",
                  headRepositoryOwnerLogin: "contributor",
                  updatedAt: Option.none(),
                },
              ];
            }),
        },
      },
    );
  });

  it.effect(
    "refuses an imported PR shortcut when local commits are ahead of its available source",
    () =>
      withWorkflow("", ({ workflow, root, base, fileSystem }) =>
        Effect.gen(function* () {
          const alias = "z-imported-pr";
          const fork = `${base}/fork.git`;
          yield* runGit(root, ["init", "--bare", fork]);
          yield* runGit(root, ["push", fork, "refs/heads/main:refs/heads/topic"]);
          yield* runJj(root, [
            "git",
            "remote",
            "add",
            "origin",
            "https://github.com/upstream/repo.git",
          ]);
          yield* runJj(root, ["git", "remote", "add", "contributor", fork]);
          yield* runJj(root, ["git", "fetch", "--remote", "contributor"]);
          yield* runJj(root, ["bookmark", "create", alias, "-r", "main"]);
          yield* runGit(root, ["config", `branch.${alias}.remote`, "contributor"]);
          yield* runGit(root, ["config", `branch.${alias}.merge`, "refs/heads/topic"]);
          yield* runGit(root, ["config", `branch.${alias}.t3code-imported-pr-head`, "true"]);
          const cwd = `${base}/imported-workspace`;
          yield* runJj(root, [
            "workspace",
            "add",
            "--name",
            workspaceNameForRef(alias),
            "-r",
            "main",
            cwd,
          ]);
          yield* fileSystem.writeFileString(`${cwd}/local.txt`, "unpublished change\n");
          yield* runJj(cwd, ["commit", "-m", "Unpublished local change"]);
          yield* runJj(cwd, ["bookmark", "set", alias, "-r", "@-"]);
          const failure = yield* workflow
            .runStackedAction({ actionId: "ahead-imported-pr", cwd, action: "create_pr" })
            .pipe(Effect.flip);
          assert.include(failure.message, "source repository");
        }),
      ),
  );
});
