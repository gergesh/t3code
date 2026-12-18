import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as Persistence from "../platform/persistence.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export function createMediaLibraryEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | Persistence.EnvironmentCacheStore | R, E>,
) {
  // A comment list has no push channel, so every write reloads the list of the file it touched.
  const comments = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:media:comments",
    tag: WS_METHODS.mediaCommentsList,
    staleTimeMs: 0,
  });
  const reloadComments = (
    target: {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly projectId: ProjectId; readonly path: string };
    },
    registry: AtomRegistry.AtomRegistry,
  ) =>
    Effect.sync(() => {
      const { projectId, path } = target.input;
      registry.refresh(
        comments({ environmentId: target.environmentId, input: { projectId, path } }),
      );
    });

  return {
    library: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:media:library",
      tag: WS_METHODS.subscribeMediaLibrary,
    }),
    probe: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:media:probe",
      tag: WS_METHODS.mediaLibraryProbe,
      staleTimeMs: 5 * 60_000,
    }),
    thumbnails: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:media:thumbnails",
      tag: WS_METHODS.mediaLibraryThumbnails,
    }),
    comments,
    saveComment: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:media:save-comment",
      tag: WS_METHODS.mediaCommentsSave,
      onSettled: reloadComments,
    }),
    deleteComment: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:media:delete-comment",
      tag: WS_METHODS.mediaCommentsDelete,
      onSettled: reloadComments,
    }),
    markCommentsSent: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:media:mark-comments-sent",
      tag: WS_METHODS.mediaCommentsMarkSent,
      onSettled: reloadComments,
    }),
  };
}
