import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { FolderShare } from "@t3tools/contracts/folderShare";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { FolderIcon } from "lucide-react";
import { useState } from "react";

import { useDeadlinePassed } from "~/hooks/useDeadline";
import { useClientSettings } from "~/hooks/useSettings";
import { folderEnvironment } from "~/state/folders";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatDateTimeTimestamp } from "~/timestampFormat";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { ITEM_ROW_CLASSNAME, ITEM_ROW_INNER_CLASSNAME } from "../settings/itemRows";
import { SettingsSection } from "../settings/settingsLayout";

/** The folder links this environment serves, each revocable. Tokens are never listed. */
export function FolderSharesSettings({
  environmentId,
  canWrite,
}: {
  readonly environmentId: EnvironmentId;
  readonly canWrite: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const shares = useEnvironmentQuery(
    canWrite ? folderEnvironment.shares({ environmentId, input: {} }) : null,
    m,
  );
  const revoke = useAtomCommand(folderEnvironment.revokeShare, { reportFailure: false });
  const [busyId, setBusyId] = useState<string | null>(null);

  const revokeShare = async (share: FolderShare) => {
    setBusyId(share.id);
    const result = await revoke({ environmentId, input: { id: share.id } });
    setBusyId(null);
    if (result._tag === "Success") {
      shares.refresh();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Could not revoke the link`,
        description:
          error instanceof Error
            ? (thrownErrorMessage(error, m) ?? error.message)
            : m(msg("An error occurred.")),
      }),
    );
  };

  const list = shares.data?.shares ?? [];
  return (
    <SettingsSection
      id="folder-shares"
      title={gt`Shared folders`}
      icon={<FolderIcon aria-hidden className="size-4" />}
      description={gt`Folders anyone with a link can browse and download, read-only. Hidden files are never served.`}
    >
      {list.map((share) => (
        <FolderShareRow
          key={share.id}
          share={share}
          canWrite={canWrite}
          busy={busyId === share.id}
          onRevoke={() => void revokeShare(share)}
        />
      ))}
      {list.length === 0 ? (
        <div className={ITEM_ROW_CLASSNAME}>
          <p className="text-xs text-muted-foreground/60">
            {shares.error !== null ? (
              shares.error
            ) : (
              <T>No folders are shared. Open a folder in Browse folders and choose Share folder.</T>
            )}
          </p>
        </div>
      ) : null}
    </SettingsSection>
  );
}

function FolderShareRow({
  share,
  canWrite,
  busy,
  onRevoke,
}: {
  readonly share: FolderShare;
  readonly canWrite: boolean;
  readonly busy: boolean;
  readonly onRevoke: () => void;
}) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const expired = useDeadlinePassed(share.expiresAt);
  const at = (ms: number) => formatDateTimeTimestamp(new Date(ms).toISOString(), timestampFormat);
  return (
    <div className={ITEM_ROW_CLASSNAME}>
      <div className={ITEM_ROW_INNER_CLASSNAME}>
        <div className="min-w-0 flex-1 space-y-1">
          <p className="truncate text-sm font-medium text-foreground">{share.name}</p>
          <p className="font-mono text-xs break-all text-muted-foreground">{share.path}</p>
          <p className="text-xs text-muted-foreground">
            <T>
              Shared <Var>{at(share.createdAt)}</Var>
            </T>
            <span aria-hidden> · </span>
            {share.expiresAt === null ? (
              <T>Never expires</T>
            ) : expired ? (
              <T>
                Expired <Var>{at(share.expiresAt)}</Var>
              </T>
            ) : (
              <T>
                Expires <Var>{at(share.expiresAt)}</Var>
              </T>
            )}
          </p>
        </div>
        <div className="flex w-full shrink-0 items-center gap-2 sm:w-auto sm:justify-end">
          <Button
            size="xs"
            variant="destructive-outline"
            disabled={!canWrite || busy}
            onClick={onRevoke}
          >
            {busy ? gt`Revoking…` : gt`Revoke`}
          </Button>
        </div>
      </div>
    </div>
  );
}
