import { FolderShare, FolderShareId } from "@t3tools/contracts/folderShare";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import { CloudManagedEndpointRuntime } from "../../../cloud/ManagedEndpointRuntime.ts";
import * as FolderShareService from "../../../folderShare/FolderShareService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";

const FolderShareTool = Tool.make("t3_folder_share", {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    FolderShareService.FolderShareService,
    CloudManagedEndpointRuntime,
  ],
  description:
    "Share a host folder as a read-only web file browser for anyone with the link, only when the user asks. `create` takes an absolute `path` and returns `urlPath`, plus a full `url` when T3 Connect runs; otherwise prefix the address this server is reached at. The token is shown only once, so give the user the link. `expiresInHours` ends it on its own; `revoke` takes an `id` from `list`.",
  parameters: Schema.Struct({
    action: Schema.Literals(["create", "list", "revoke"]),
    path: Schema.optionalKey(Schema.String),
    expiresInHours: Schema.optionalKey(Schema.Number.check(Schema.isGreaterThan(0))),
    id: Schema.optionalKey(FolderShareId),
  }),
  success: Schema.Struct({
    shares: Schema.Array(FolderShare),
    created: Schema.optionalKey(
      Schema.Struct({
        id: FolderShareId,
        urlPath: Schema.String,
        url: Schema.NullOr(Schema.String),
      }),
    ),
  }),
}).annotate(Tool.Destructive, true);

export const FolderShareToolkit = Toolkit.make(FolderShareTool);
