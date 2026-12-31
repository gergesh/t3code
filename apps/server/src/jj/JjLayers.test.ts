import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import type { GitRunStackedActionInput } from "@t3tools/contracts/git";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import {
  describeJj,
  JjDriverLayer,
  runGit,
  runJj,
  seedJjRepo,
} from "../vcs/testing/JjTestSupport.ts";
import * as JjVcsDriver from "../vcs/JjVcsDriver.ts";
import { readWorkspaceBookmark } from "../vcs/JjWorkspaceBookmark.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as VcsProjectConfig from "../vcs/VcsProjectConfig.ts";
import { adoptJjWorkspace } from "./JjAdoption.ts";
import * as JjLayers from "./JjLayers.ts";
import { makeJjPullRequestCreate } from "./JjPullRequestCreate.ts";
import { workspaceNameForRef } from "./JjWorkspaces.ts";

const RegistryLayer = JjLayers.withJjDriver(JjLayers.layerVcsDriverRegistry)(
  VcsDriverRegistry.layer.pipe(Layer.provide(VcsProjectConfig.layer)),
);
const CheckpointLayer = JjLayers.withJjDriver(JjLayers.layerCheckpointStore)(
  CheckpointStore.layer,
).pipe(Layer.provide(RegistryLayer));
const IdentityLayer = JjLayers.withJjDriver(JjLayers.layerRepositoryIdentityResolver)(
  RepositoryIdentityResolver.layer,
);
const TestLayer = Layer.mergeAll(RegistryLayer, CheckpointLayer, IdentityLayer).pipe(
  Layer.provideMerge(JjDriverLayer),
);

const addWorkspace = (root: string, name: string, destination: string) =>
  runJj(root, ["workspace", "add", "--no-colocate", "--name", name, destination]);

describeJj("JjLayers", () => {
  it.layer(TestLayer)((it) => {
    it.effect("detects jj at the nearest .jj marker and Git elsewhere", () =>
      Effect.gen(function* () {
        const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { base, root } = yield* seedJjRepo({ prefix: "t3-jj-layers-", seed: true });
        const gitRoot = path.join(base, "plain-git");
        yield* fileSystem.makeDirectory(gitRoot);
        yield* runGit(gitRoot, ["init", "--initial-branch=main"]);

        assert.equal((yield* registry.detect({ cwd: root }))?.kind, "jj");
        assert.equal((yield* registry.resolve({ cwd: root })).kind, "jj");
        assert.equal((yield* registry.detect({ cwd: gitRoot }))?.kind, "git");
        assert.equal((yield* registry.detect({ cwd: root, requestedKind: "git" }))?.kind, "git");
      }),
    );

    it.effect("keeps a repository pinned to Git on Git", () =>
      Effect.gen(function* () {
        const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root } = yield* seedJjRepo({ prefix: "t3-jj-layers-pin-", seed: true });
        yield* fileSystem.makeDirectory(path.join(root, ".t3code"));
        yield* fileSystem.writeFileString(
          path.join(root, ".t3code", "vcs.json"),
          '{"vcs":{"kind":"git"}}',
        );

        assert.equal((yield* registry.detect({ cwd: root }))?.kind, "git");
      }),
    );

    it.effect("takes checkpoints in a non-colocated thread workspace", () =>
      Effect.gen(function* () {
        const checkpoints = yield* CheckpointStore.CheckpointStore;
        const path = yield* Path.Path;
        const { base, root } = yield* seedJjRepo({ prefix: "t3-jj-layers-ckpt-", seed: true });
        const workspace = path.join(base, "thread");
        yield* addWorkspace(root, "thread", workspace);

        assert.isTrue(yield* checkpoints.isGitRepository(workspace));
      }),
    );

    it.effect("opens a pull request from a temporary checkout of the pushed bookmark", () =>
      Effect.gen(function* () {
        const driver = yield* JjVcsDriver.JjVcsDriver;
        const process = yield* VcsProcess.VcsProcess;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { base, root } = yield* seedJjRepo({ prefix: "t3-jj-layers-pr-", withRemote: true });
        const workspace = path.join(base, "thread");
        yield* addWorkspace(root, "thread", workspace);
        yield* fileSystem.writeFileString(path.join(workspace, "feature.txt"), "feature\n");
        yield* runJj(workspace, ["commit", "-m", "Add feature"]);
        yield* runJj(workspace, ["bookmark", "create", "feature", "-r", "@-"]);
        yield* runJj(workspace, ["git", "push", "--bookmark", "feature", "--remote", "origin"]);

        const seen: Array<{
          readonly branch: string;
          readonly status: string;
          readonly log: string;
        }> = [];
        const open = makeJjPullRequestCreate({
          driver,
          process,
          fileSystem,
          path,
          gitManager: {
            // A bookmark of this repository's own is never an imported fork PR.
            branchPullRequest: () => Effect.die("only imported fork PRs are looked up first"),
            runStackedAction: (input: GitRunStackedActionInput) =>
              Effect.gen(function* () {
                const read = (args: ReadonlyArray<string>) =>
                  runGit(input.cwd, args).pipe(
                    Effect.map((stdout) => stdout.trim()),
                    Effect.orDie,
                  );
                seen.push({
                  branch: yield* read(["symbolic-ref", "--short", "HEAD"]),
                  status: yield* read(["status", "--porcelain"]),
                  log: yield* read(["log", "-1", "--format=%s"]),
                });
                return {
                  action: input.action,
                  branch: { status: "skipped_not_requested" as const },
                  commit: { status: "skipped_not_requested" as const },
                  push: { status: "skipped_not_requested" as const },
                  pr: {
                    status: "created" as const,
                    number: 7,
                    url: "https://example.test/pull/7",
                    baseBranch: "main",
                    headBranch: "feature",
                    title: "Add feature",
                  },
                  toast: { title: "Created PR #7", cta: { kind: "none" as const } },
                };
              }),
          },
        });

        const pr = yield* open({ cwd: workspace, refName: "feature", actionId: "action-1" });

        assert.equal(pr.status, "created");
        assert.deepStrictEqual(seen, [{ branch: "feature", status: "", log: "Add feature" }]);
        const worktrees = yield* runGit(root, ["worktree", "list", "--porcelain"]);
        assert.equal(worktrees.match(/^worktree /gm)?.length, 1);
      }),
    );

    it.effect("names a project by its remote when Git's store is inside .jj", () =>
      Effect.gen(function* () {
        const identities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
        const { base, root } = yield* seedJjRepo({
          prefix: "t3-jj-layers-identity-",
          seed: true,
          colocated: false,
        });
        yield* runJj(root, [
          "git",
          "remote",
          "add",
          "origin",
          "https://github.com/acme/widget.git",
        ]);
        const path = yield* Path.Path;
        const workspace = path.join(base, "thread");
        yield* addWorkspace(root, "thread", workspace);

        for (const cwd of [root, workspace]) {
          const identity = yield* identities.resolve(cwd);
          assert.equal(identity?.canonicalKey, "github.com/acme/widget");
          assert.equal(identity?.rootPath, cwd);
        }
      }),
    );

    it.effect("adopts a jj workspace a layout command made as the thread's own", () =>
      Effect.gen(function* () {
        const process = yield* VcsProcess.VcsProcess;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { base, root } = yield* seedJjRepo({ prefix: "t3-jj-layers-adopt-", seed: true });
        const workspace = path.join(base, "laid-out");
        yield* addWorkspace(root, "custom-name", workspace);

        const adopted = yield* adoptJjWorkspace(
          { fileSystem, path, process },
          { repositoryPath: root, worktreePath: workspace },
          "t3code/thread-branch",
        );

        assert.isTrue(adopted);
        const name = workspaceNameForRef("t3code/thread-branch");
        assert.include(yield* runJj(root, ["workspace", "list"]), name);
        assert.equal(
          yield* readWorkspaceBookmark(process, {
            gitDir: path.join(root, ".git"),
            cwd: root,
            workspaceName: name,
          }),
          "t3code/thread-branch",
        );
        assert.isFalse(
          yield* adoptJjWorkspace(
            { fileSystem, path, process },
            { repositoryPath: root, worktreePath: base },
            "other",
          ),
        );
      }),
    );
  });
});
