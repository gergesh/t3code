import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import { CloudManagedEndpointRuntime } from "../../../cloud/ManagedEndpointRuntime.ts";
import * as FolderShareService from "../../../folderShare/FolderShareService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { FolderShareToolkit } from "./tools.ts";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

// Sharing hands the host's files to anyone with a link: the same bar as changing the environment.
export const layer = McpToolAccess.toLayer(FolderShareToolkit, {
  t3_folder_share: McpToolAccess.writesEnvironment(({ action, path, expiresInHours, id }) =>
    Effect.gen(function* () {
      const folderShares = yield* FolderShareService.FolderShareService;
      if (action === "list") return { shares: yield* folderShares.list };
      if (action === "revoke") {
        if (id === undefined)
          return yield* invalid("`revoke` needs the share's `id`; call `list`.");
        yield* folderShares.revoke(id).pipe(Effect.mapError((error) => invalid(error.message)));
        return { shares: yield* folderShares.list };
      }
      if (path === undefined) return yield* invalid("`create` needs an absolute `path`.");
      const created = yield* folderShares
        .create({
          path,
          ...(expiresInHours === undefined
            ? {}
            : { expiresInMs: Math.ceil(expiresInHours * 3_600_000) }),
        })
        .pipe(Effect.mapError((error) => invalid(error.message)));
      const connect = yield* (yield* CloudManagedEndpointRuntime).inspectConnector;
      return {
        shares: yield* folderShares.list,
        created: {
          id: created.share.id,
          urlPath: created.urlPath,
          url: connect?.hostname ? `https://${connect.hostname}${created.urlPath}` : null,
        },
      };
    }),
  ),
});
