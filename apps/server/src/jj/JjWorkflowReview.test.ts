import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { TextGenerationError } from "@t3tools/contracts/git";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  SourceControlProviderError,
  SourceControlProviderKind,
} from "@t3tools/contracts/sourceControl";
import type * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { pullRequestServiceTestLayer } from "../../testkit/PullRequestFixtures.ts";
import { layerTest as serverConfigLayerTest } from "../config.ts";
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
  commitId,
  describeJj,
  runGit,
  runJj,
  withJjRepo,
  write,
  type JjRepoFixture,
} from "../vcs/testing/JjTestSupport.ts";
import * as JjWorkflow from "./JjWorkflow.ts";
import { workspaceNameForRef } from "./JjWorkspaces.ts";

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
    headBranchProbe: ({ headSelectors }) => ({ headSelectors, limit: 1 }),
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
  generateCommitMessage: () => Effect.succeed({ subject: "Review change", body: "" }),
  generatePrContent: () => Effect.succeed({ title: "Review change", body: "Review body" }),
  generateBranchName: () => Effect.succeed({ branch: "feature/review-change" }),
  generateThreadTitle: () => Effect.succeed({ title: "Review change" }),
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

/**
 * The workflow over real stores, settings, Git driver and `GitManager` (which opens change
 * requests for jj bookmarks); only the hosting provider and the text writer are fakes.
 */
const withWorkflow = <A, E>(
  repo: JjRepoFixture,
  options: {
    readonly provider?: Partial<ProviderService>;
    readonly textGeneration?: Partial<TextGeneration.TextGeneration["Service"]>;
    readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  },
  use: (workflow: JjWorkflow.JjWorkflow["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const provider = fakeProvider(options.provider ?? {});
    const services = Layer.mergeAll(
      ServerSettings.ServerSettingsService.layerTest(options.settings),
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
      Layer.succeed(TextGeneration.TextGeneration, {
        ...textGeneration,
        ...options.textGeneration,
      }),
      pullRequestServiceTestLayer(),
      Layer.merge(ProjectionStore.layer, ProjectStore.layer).pipe(
        Layer.provideMerge(SqlitePersistence.layerMemory),
      ),
    );
    const layer = GitManager.layer.pipe(
      Layer.provideMerge(services),
      Layer.provideMerge(GitVcsDriver.layer),
      Layer.provideMerge(VcsProcess.layer),
      Layer.provideMerge(serverConfigLayerTest(repo.root, repo.path.join(repo.base, "config"))),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    return yield* JjWorkflow.make.pipe(
      Effect.provideService(JjVcsDriver.JjVcsDriver, repo.driver),
      Effect.provideService(VcsProcess.VcsProcess, repo.process),
      Effect.provideService(HostProcess.Environment, {}),
      Effect.flatMap(use),
      Effect.provide(layer),
    );
  });

describeJj("JjWorkflow fresh workspace commit", () => {
  it.effect("generates the first commit description in a freshly created workspace", () =>
    withJjRepo({ prefix: "t3-jj-fresh-workspace-commit-", withRemote: true }, (repo) =>
      Effect.gen(function* () {
        const cwd = repo.path.join(repo.base, "fresh-workspace");
        const subject = "Describe the workspace change";
        const body = "Explain the first workspace commit.";
        let generationCalls = 0;
        return yield* withWorkflow(
          repo,
          {
            textGeneration: {
              generateCommitMessage: (input) =>
                Effect.gen(function* () {
                  generationCalls++;
                  assert.equal(input.cwd, cwd);
                  const change = yield* repo.driver.currentChange(cwd).pipe(Effect.orDie);
                  assert.equal(change.description, "");
                  return { subject, body };
                }),
            },
          },
          (workflow) =>
            Effect.gen(function* () {
              const created = yield* workflow.createWorktree(
                {
                  cwd: repo.root,
                  refName: "main",
                  newRefName: "feat/generated-description",
                  path: cwd,
                },
                {
                  worktreesDirectory: repo.path.join(repo.base, "worktrees"),
                  submodules: "none",
                },
              );
              assert.equal(created.worktree.path, cwd);
              assert.equal((yield* repo.driver.currentChange(cwd)).description, "");
              yield* repo.fileSystem.writeFileString(
                repo.path.join(cwd, "workspace-change.txt"),
                "First workspace change\n",
              );

              const result = yield* workflow.runStackedAction({
                actionId: "fresh-workspace-commit",
                cwd,
                action: "commit",
                featureBranch: false,
              });

              assert.equal(result.commit.status, "created");
              assert.equal(generationCalls, 1);
              assert.equal(
                (yield* repo.driver.changeAt(cwd, "@-"))?.description.trim(),
                `${subject}\n\n${body}`,
              );
            }),
        );
      }),
    ),
  );
});

describeJj("JjWorkflow review context", () => {
  it.effect(
    "creates from a secondary workspace using its configured base and project settings",
    () =>
      withJjRepo({ prefix: "t3-jj-pr-range-", withRemote: true }, (repo) =>
        Effect.gen(function* () {
          yield* write(repo, "shared.txt", "original\n");
          yield* runJj(repo.root, ["commit", "-m", "common"]);
          const common = yield* commitId(repo.root, "@-");
          yield* write(repo, "feature.txt", "feature\n");
          yield* runJj(repo.root, ["commit", "-m", "feature-only"]);
          yield* runJj(repo.root, ["bookmark", "create", "topic", "-r", "@-"]);
          yield* runJj(repo.root, ["git", "push", "--remote", "origin", "--bookmark", "topic"]);
          const topic = yield* commitId(repo.root, "@-");
          yield* runJj(repo.root, ["new", common]);
          yield* write(repo, "shared.txt", "base-only\n");
          yield* runJj(repo.root, ["commit", "-m", "base-only"]);
          yield* runJj(repo.root, ["bookmark", "create", "release", "-r", "@-"]);
          yield* runJj(repo.root, ["git", "push", "--remote", "origin", "--bookmark", "release"]);
          yield* runGit(repo.root, ["config", "branch.topic.gh-merge-base", "refs/heads/release"]);
          const cwd = repo.path.join(repo.base, "topic-workspace");
          yield* runJj(repo.root, [
            "workspace",
            "add",
            "--name",
            workspaceNameForRef("topic"),
            "-r",
            topic,
            cwd,
          ]);
          let generated = false;
          let bodyFile: string | undefined;
          const providerCalls: Array<string> = [];
          const projectId = ProjectId.make("review-project");
          const template = "## What changed?";
          const modelSelection = {
            instanceId: ProviderInstanceId.make("codex"),
            model: "project-review-writer",
          };
          return yield* withWorkflow(
            repo,
            {
              settings: {
                projectSettingsOverrides: {
                  [projectId]: {
                    textGenerationModelSelection: modelSelection,
                    sourceControlWritingStyle: {
                      mode: "custom",
                      customInstructions: "Lead with the project impact.",
                      followChangeRequestTemplates: true,
                    },
                  },
                },
              },
              provider: {
                listChangeRequests: () =>
                  Effect.sync(() => {
                    providerCalls.push("list");
                    return [];
                  }),
                readChangeRequestTemplate: () =>
                  Effect.sync(() => {
                    providerCalls.push("template");
                    return template;
                  }).pipe(Effect.flatMap(Effect.succeedSome)),
                createChangeRequest: (input) =>
                  Effect.gen(function* () {
                    providerCalls.push("create");
                    bodyFile = input.bodyFile;
                    assert.equal(input.baseRefName, "release");
                    assert.equal(input.headSelector, "topic");
                    assert.equal(input.title, "Feature review");
                    const body = yield* repo.fileSystem
                      .readFileString(input.bodyFile)
                      .pipe(Effect.orDie);
                    assert.equal(body, "Feature body");
                  }),
              },
              textGeneration: {
                generatePrContent: (input) =>
                  Effect.sync(() => {
                    generated = true;
                    assert.equal(input.baseBranch, "release");
                    assert.equal(input.changeRequestTemplate, template);
                    assert.deepStrictEqual(input.modelSelection, modelSelection);
                    assert.include(input.policy?.changeRequestInstructions ?? "", "project impact");
                    assert.include(input.commitSummary, "feature-only");
                    assert.notInclude(input.commitSummary, "base-only");
                    assert.include(input.diffSummary, "feature.txt");
                    assert.notInclude(input.diffSummary, "shared.txt");
                    assert.include(input.diffPatch, "+feature");
                    assert.notInclude(input.diffPatch, "base-only");
                    return { title: "Feature review", body: "Feature body" };
                  }),
              },
            },
            (workflow) =>
              Effect.gen(function* () {
                const result = yield* workflow.runStackedAction({
                  actionId: "range-context",
                  cwd,
                  action: "create_pr",
                  featureBranch: false,
                  projectId,
                });
                assert.equal(result.pr.status, "created");
                assert.equal(result.pr.baseBranch, "release");
                assert.isTrue(generated);
                assert.deepStrictEqual(providerCalls, ["list", "template", "create", "list"]);
                assert.isDefined(bodyFile);
                assert.isFalse(yield* repo.fileSystem.exists(bodyFile ?? ""));
              }),
          );
        }),
      ),
  );
  it.effect(
    "keeps the selected upstream PR base through workspace creation and bookmark rename",
    () =>
      withJjRepo({ prefix: "t3-jj-pr-renamed-base-", withRemote: true }, (repo) =>
        Effect.gen(function* () {
          const upstream = repo.path.join(repo.base, "upstream.git");
          yield* runGit(repo.root, ["init", "--bare", "--quiet", upstream]);
          yield* runGit(repo.root, ["remote", "add", "upstream", upstream]);
          yield* write(repo, "upstream-only.txt", "upstream base\n");
          yield* runJj(repo.root, ["commit", "-m", "upstream-only"]);
          yield* runJj(repo.root, ["bookmark", "create", "release", "-r", "@-"]);
          yield* runJj(repo.root, ["git", "push", "--remote", "upstream", "--bookmark", "release"]);
          yield* runGit(repo.root, [
            "update-ref",
            "refs/remotes/origin/release",
            yield* commitId(repo.root, "main"),
          ]);
          yield* runJj(repo.root, [
            "bookmark",
            "set",
            "release",
            "-r",
            "main",
            "--allow-backwards",
          ]);
          let generated = false;
          return yield* withWorkflow(
            repo,
            {
              provider: {
                createChangeRequest: (input) =>
                  Effect.sync(() => {
                    assert.equal(input.baseRefName, "release");
                    assert.equal(input.headSelector, "topic");
                  }),
              },
              textGeneration: {
                generatePrContent: (input) =>
                  Effect.sync(() => {
                    generated = true;
                    assert.equal(input.baseBranch, "release");
                    assert.include(input.commitSummary, "feature-only");
                    assert.notInclude(input.commitSummary, "upstream-only");
                    assert.include(input.diffPatch, "+feature");
                    assert.notInclude(input.diffPatch, "upstream base");
                    assert.notInclude(input.diffSummary, "upstream-only.txt");
                    return { title: "Feature", body: "Feature body" };
                  }),
              },
            },
            (workflow) =>
              Effect.gen(function* () {
                const created = yield* workflow.createWorktree({
                  cwd: repo.root,
                  refName: yield* commitId(repo.root, "release@upstream"),
                  newRefName: "t3code/temporary",
                  baseRefName: "refs/remotes/upstream/release",
                  path: repo.path.join(repo.base, "topic-workspace"),
                });
                const cwd = created.worktree.path;
                yield* workflow.renameBranch({
                  cwd,
                  oldBranch: "t3code/temporary",
                  newBranch: "topic",
                });
                yield* repo.fileSystem.writeFileString(
                  repo.path.join(cwd, "feature.txt"),
                  "feature\n",
                );
                yield* runJj(cwd, ["commit", "-m", "feature-only"]);
                yield* runJj(cwd, ["bookmark", "set", "topic", "-r", "@-"]);
                yield* runJj(cwd, ["git", "push", "--remote", "origin", "--bookmark", "topic"]);
                const result = yield* workflow.runStackedAction({
                  actionId: "renamed-base",
                  cwd,
                  action: "create_pr",
                  featureBranch: false,
                });
                assert.equal(result.pr.status, "created");
                assert.equal(result.pr.baseBranch, "release");
                assert.isTrue(generated);
              }),
          );
        }),
      ),
  );
});
