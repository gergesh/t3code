import type { GitCommandError } from "@t3tools/contracts/git";
import {
  SourceControlRepositoryError,
  type SourceControlPublishRepositoryInput,
  type SourceControlPublishRepositoryResult,
} from "@t3tools/contracts/sourceControl";
import type { VcsError } from "@t3tools/contracts/vcs";
import * as Effect from "effect/Effect";

import type * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import type { JjPublishResult } from "./JjRemotes.ts";

/**
 * Publishes a jj repository to a new hosted repository: the host step is upstream's, the push is
 * the workspace bookmark's, because Git's own HEAD is detached in a colocated jj repository.
 */
export const publishJjRepository = Effect.fn("JjPublishRepository.publish")(function* (
  input: SourceControlPublishRepositoryInput,
  deps: {
    readonly providers: SourceControlProviderRegistry.SourceControlProviderRegistry["Service"];
    readonly ensureUsable: (cwd: string) => Effect.Effect<unknown, VcsError>;
    readonly publish: (input: {
      readonly cwd: string;
      readonly remoteName: string;
      readonly remoteUrl: string;
    }) => Effect.Effect<JjPublishResult, GitCommandError>;
  },
): Effect.fn.Return<SourceControlPublishRepositoryResult, SourceControlRepositoryError> {
  const fail = (detail: string, cause?: unknown) =>
    new SourceControlRepositoryError({
      operation: "publishRepository",
      provider: input.provider,
      detail,
      ...(cause !== undefined ? { cause } : {}),
    });
  if (input.provider === "unknown") {
    return yield* fail("Choose a source control provider before continuing.");
  }
  yield* deps
    .ensureUsable(input.cwd)
    .pipe(
      Effect.mapError((cause) => fail("detail" in cause ? cause.detail : cause.message, cause)),
    );
  const provider = yield* deps.providers
    .get(input.provider)
    .pipe(Effect.mapError((cause) => fail(cause.message, cause)));
  const urls = yield* provider
    .createRepository({
      cwd: input.cwd,
      repository: input.repository.trim(),
      visibility: input.visibility,
      ...(input.expectedHost ? { expectedHost: input.expectedHost } : {}),
    })
    .pipe(Effect.mapError((cause) => fail(cause.message, cause)));
  const remoteUrl = input.protocol === "https" ? urls.url : urls.sshUrl;
  const published = yield* deps
    .publish({ cwd: input.cwd, remoteName: input.remoteName?.trim() || "origin", remoteUrl })
    .pipe(Effect.mapError((cause) => fail(cause.detail, cause)));
  return {
    repository: {
      provider: input.provider,
      nameWithOwner: urls.nameWithOwner,
      url: urls.url,
      sshUrl: urls.sshUrl,
    },
    remoteName: published.remoteName,
    remoteUrl,
    branch: published.refName,
    status: published.status,
  };
});
