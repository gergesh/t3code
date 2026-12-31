import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";

import * as JjProcess from "../vcs/JjProcess.ts";
import { resolveJjRepoPaths } from "../vcs/JjRepo.ts";
import { writeWorkspaceBookmark } from "../vcs/JjWorkspaceBookmark.ts";
import type * as VcsProcess from "../vcs/VcsProcess.ts";
import { workspaceNameForRef } from "./JjWorkspaces.ts";

/**
 * Takes a jj workspace that a project's `worktreeLayout.create` command made in place of a Git
 * worktree as the thread's own: it gets T3's workspace name and records the thread's branch as
 * its bookmark, exactly as a workspace T3 creates itself. False, changing nothing, for anything
 * that is not a workspace of the project's repository.
 */
export const adoptJjWorkspace = Effect.fn("JjAdoption.adoptJjWorkspace")(
  function* (
    deps: {
      readonly fileSystem: FileSystem.FileSystem;
      readonly path: Path.Path;
      readonly process: VcsProcess.VcsProcess["Service"];
    },
    checkout: { readonly repositoryPath: string; readonly worktreePath: string },
    branch: string,
  ) {
    const { fileSystem, path, process } = deps;
    if (
      !(yield* fileSystem
        .exists(path.join(checkout.worktreePath, ".jj"))
        .pipe(Effect.orElseSucceed(() => false)))
    ) {
      return false;
    }
    const workspace = yield* resolveJjRepoPaths(fileSystem, path, checkout.worktreePath).pipe(
      Effect.orElseSucceed(() => null),
    );
    const project = yield* resolveJjRepoPaths(fileSystem, path, checkout.repositoryPath).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (
      workspace === null ||
      project === null ||
      !workspace.isSecondaryWorkspace ||
      project.gitDir === null ||
      workspace.mainWorkspaceRoot !== project.mainWorkspaceRoot
    ) {
      return false;
    }
    const operation = "JjAdoption.adoptJjWorkspace";
    const workspaceName = workspaceNameForRef(branch);
    const rename = JjProcess.jjCommand(
      process,
      operation,
      workspace.workspaceRoot,
      ["workspace", "rename", workspaceName],
      { timeoutMs: 20_000 },
    );
    // A re-run after the folder went missing finds the old registration still holding the name.
    yield* rename.pipe(
      Effect.catch(() =>
        JjProcess.jjCommand(
          process,
          operation,
          project.mainWorkspaceRoot,
          ["workspace", "forget", workspaceName],
          { ignoreWorkingCopy: true, timeoutMs: 20_000 },
        ).pipe(Effect.andThen(rename)),
      ),
    );
    yield* writeWorkspaceBookmark(process, {
      gitDir: project.gitDir,
      cwd: project.mainWorkspaceRoot,
      workspaceName,
      bookmark: branch,
    });
    return true;
  },
  Effect.orElseSucceed(() => false),
);
