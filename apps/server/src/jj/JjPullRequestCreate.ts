import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import type {
  GitManagerServiceError,
  GitRunStackedActionInput,
  GitRunStackedActionResult,
} from "@t3tools/contracts/git";

import type * as GitManager from "../git/GitManager.ts";
import * as JjProcess from "../vcs/JjProcess.ts";
import type { JjVcsDriverShape } from "../vcs/JjVcsDriver.ts";
import type * as VcsProcess from "../vcs/VcsProcess.ts";
import { jjFailure, mapJjFailure } from "./JjFailure.ts";

/** Files the change-request writer reads from disk; everything else stays unchecked-out. */
const SPARSE_PATTERNS = "/AGENTS.md\n/CLAUDE.md\n";

export interface JjPullRequestCreateDeps {
  readonly driver: JjVcsDriverShape;
  readonly process: VcsProcess.VcsProcess["Service"];
  readonly gitManager: Pick<
    GitManager.GitManager["Service"],
    "runStackedAction" | "branchPullRequest"
  >;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}

/**
 * Opens the change request for an already pushed bookmark with `GitManager`'s own create-PR
 * step, unchanged. That step reads the branch from `HEAD`, which jj never moves, so it runs in a
 * throwaway sparse Git worktree of the colocated store that has the bookmark checked out.
 */
export const makeJjPullRequestCreate = (deps: JjPullRequestCreateDeps) =>
  Effect.fn("JjPullRequestCreate.open")(function* (input: {
    readonly cwd: string;
    readonly refName: string | null;
    readonly actionId: string;
    readonly threadId?: GitRunStackedActionInput["threadId"];
    readonly projectId?: GitRunStackedActionInput["projectId"];
  }): Effect.fn.Return<GitRunStackedActionResult["pr"], GitManagerServiceError> {
    const operation = "JjPullRequestCreate.open";
    const { driver, process, fileSystem, path } = deps;
    if (input.refName === null) {
      return yield* jjFailure(
        operation,
        input.cwd,
        "This change is not on a bookmark yet. Push it before creating a change request.",
      );
    }
    const refName = input.refName;
    const paths = yield* driver
      .ensureUsable(operation, input.cwd)
      .pipe(mapJjFailure(operation, input.cwd, "This Jujutsu repository cannot be used."));
    const git = (args: ReadonlyArray<string>, cwd = paths.mainWorkspaceRoot) =>
      JjProcess.colocatedGitCommand(process, operation, { gitDir: paths.gitDir, cwd }, args, {
        timeoutMs: 60_000,
      }).pipe(mapJjFailure(operation, input.cwd, `Could not prepare ${refName} for Git.`));

    const configValue = (key: string) =>
      JjProcess.colocatedGitCommand(
        process,
        operation,
        { gitDir: paths.gitDir, cwd: paths.mainWorkspaceRoot },
        ["config", "--get", key],
        { allowNonZeroExit: true, timeoutMs: 10_000 },
      ).pipe(
        Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() || null : null)),
        Effect.orElseSucceed(() => null),
      );
    /** The remote-tracking ref of a checked-out fork PR's source, or null for any other bookmark. */
    const importedUpstreamRef = Effect.fn("JjPullRequestCreate.importedUpstreamRef")(function* (
      name: string,
    ) {
      if ((yield* configValue(`branch.${name}.t3code-imported-pr-head`)) !== "true") return null;
      const remote = yield* configValue(`branch.${name}.remote`);
      const merge = yield* configValue(`branch.${name}.merge`);
      return remote === null || merge === null
        ? null
        : `refs/remotes/${remote}/${merge.replace(/^refs\/heads\//u, "")}`;
    });
    const refExists = (ref: string) =>
      JjProcess.colocatedGitCommand(
        process,
        operation,
        { gitDir: paths.gitDir, cwd: paths.mainWorkspaceRoot },
        ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
        { allowNonZeroExit: true, timeoutMs: 10_000 },
      ).pipe(
        Effect.map((result) => result.exitCode === 0),
        Effect.orElseSucceed(() => false),
      );

    // A bookmark pushed from a non-colocated workspace reaches Git refs only on export.
    yield* JjProcess.jjCommand(process, operation, paths.mainWorkspaceRoot, ["git", "export"], {
      ignoreWorkingCopy: true,
      timeoutMs: 60_000,
    }).pipe(mapJjFailure(operation, input.cwd, "Could not export bookmarks to Git."));

    return yield* Effect.scoped(
      Effect.gen(function* () {
        const root = yield* fileSystem
          .makeTempDirectoryScoped({ prefix: "t3-jj-pr-" })
          .pipe(mapJjFailure(operation, input.cwd, "Could not create a temporary folder."));
        const checkout = path.join(root, "checkout");
        yield* Effect.acquireRelease(
          git(["worktree", "add", "--no-checkout", checkout, refName]),
          () =>
            git(["worktree", "remove", "--force", checkout]).pipe(
              Effect.andThen(git(["worktree", "prune"])),
              Effect.ignore,
            ),
        );
        // The checkout's own Git directory, not the shared one `git` above targets.
        const worktreeGitDir = yield* fileSystem.readFileString(path.join(checkout, ".git")).pipe(
          Effect.map((pointer) =>
            path.resolve(checkout, pointer.replace(/^gitdir:\s*/u, "").trim()),
          ),
          mapJjFailure(operation, input.cwd, "Could not prepare the temporary checkout."),
        );
        yield* fileSystem
          .makeDirectory(path.join(worktreeGitDir, "info"), { recursive: true })
          .pipe(
            Effect.andThen(
              fileSystem.writeFileString(
                path.join(worktreeGitDir, "info", "sparse-checkout"),
                SPARSE_PATTERNS,
              ),
            ),
            mapJjFailure(operation, input.cwd, "Could not prepare the temporary checkout."),
          );
        // Config passed per command, so the user's repository config is left as it was.
        yield* JjProcess.colocatedGitCommand(
          process,
          operation,
          { gitDir: worktreeGitDir, workTree: checkout, cwd: checkout },
          [
            "-c",
            "core.sparseCheckout=true",
            "-c",
            "core.sparseCheckoutCone=false",
            "read-tree",
            "-mu",
            "HEAD",
          ],
          { timeoutMs: 60_000 },
        ).pipe(mapJjFailure(operation, input.cwd, "Could not prepare the temporary checkout."));

        // A checked-out fork PR whose source branch is gone must not be pushed to recreate it:
        // only an existing request can be opened. GitManager would push a missing upstream.
        const upstreamRef = yield* importedUpstreamRef(refName);
        if (upstreamRef !== null && !(yield* refExists(upstreamRef))) {
          const existing = yield* deps.gitManager.branchPullRequest(
            { cwd: checkout, branch: refName },
            { refresh: true },
          );
          if (existing === null || existing.state !== "open") {
            return yield* jjFailure(
              operation,
              input.cwd,
              `The source branch of ${refName} no longer exists, so no pull request can be opened from it.`,
            );
          }
          return {
            status: "opened_existing" as const,
            url: existing.url,
            number: existing.number,
            baseBranch: existing.baseRef,
            headBranch: existing.headRef,
            title: existing.title,
          };
        }
        const result = yield* deps.gitManager.runStackedAction({
          actionId: input.actionId,
          cwd: checkout,
          action: "create_pr",
          ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
          ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
        });
        return result.pr;
      }),
    );
  });
