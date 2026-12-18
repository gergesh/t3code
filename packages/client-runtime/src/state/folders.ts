import { WS_METHODS } from "@t3tools/contracts/rpc";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

export function createFolderEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    /** The first page of a host folder. A listing mirrors disk, so every read goes to disk. */
    list: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:folders:list",
      tag: WS_METHODS.foldersList,
      staleTimeMs: 0,
    }),
    /** Later pages of the same folder, from a cursor. */
    listMore: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:folders:list-more",
      tag: WS_METHODS.foldersList,
    }),
    /** The folder links this environment serves; the token of a link is never in it. */
    shares: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:folders:shares",
      tag: WS_METHODS.folderSharesList,
      staleTimeMs: 0,
    }),
    createShare: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:folders:create-share",
      tag: WS_METHODS.folderSharesCreate,
    }),
    revokeShare: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:folders:revoke-share",
      tag: WS_METHODS.folderSharesRevoke,
    }),
  };
}
