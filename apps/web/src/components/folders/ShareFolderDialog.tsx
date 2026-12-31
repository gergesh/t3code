import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg, T, useGT, useMessages } from "gt-react";
import { CheckIcon, CopyIcon } from "lucide-react";
import { useState } from "react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { desktopNetworkAccessStateAtom } from "~/state/desktopNetworkAccess";
import { useEnvironmentHttpBaseUrl } from "~/state/environments";
import { folderEnvironment } from "~/state/folders";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import {
  EXPIRY_OPTIONS,
  type ExpiryOptionId,
  expiryMs,
  folderShareUrl,
  shareOrigins,
} from "./folders.logic";

const EXPIRY_LABELS: Record<ExpiryOptionId, string> = {
  never: msg("Until I revoke it"),
  "1h": msg("1 hour"),
  "1d": msg("1 day"),
  "7d": msg("7 days"),
  "30d": msg("30 days"),
};

type CreateState =
  | { readonly status: "idle" }
  | { readonly status: "creating" }
  | { readonly status: "created"; readonly urlPath: string }
  | { readonly status: "failed"; readonly message: string };

/** Creates a link to one host folder. The token exists only in this dialog, so it is shown once. */
export function ShareFolderDialog({
  environmentId,
  folderPath,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly folderPath: string;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const createShare = useAtomCommand(folderEnvironment.createShare, { reportFailure: false });
  const [expiry, setExpiry] = useState<ExpiryOptionId>("never");
  const [state, setState] = useState<CreateState>({ status: "idle" });
  const [originId, setOriginId] = useState<string | null>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: {
      target: "folder link",
      unavailableMessage: msg("Clipboard API is unavailable while copying the folder link."),
      failureMessage: msg("Failed to copy the folder link to the clipboard."),
    },
  });

  const currentBaseUrl = useEnvironmentHttpBaseUrl(environmentId);
  // Only the desktop app knows its Tailscale and LAN addresses; elsewhere the address in use is the one.
  const network = useEnvironmentQuery(
    window.desktopBridge ? desktopNetworkAccessStateAtom : null,
    m,
  );
  const { origins, defaultId } = shareOrigins({
    endpoints: network.data?.advertisedEndpoints ?? [],
    currentBaseUrl,
    defaultEndpointKey: null,
    currentLabel: gt`Address this app is connected through`,
  });
  const origin = origins.find((candidate) => candidate.id === (originId ?? defaultId)) ?? null;
  const url =
    state.status === "created" && origin !== null
      ? folderShareUrl(origin.baseUrl, state.urlPath)
      : null;
  const busy = state.status === "creating";

  const create = async () => {
    setState({ status: "creating" });
    const ms = expiryMs(expiry);
    const result = await createShare({
      environmentId,
      input: { path: folderPath, ...(ms === null ? {} : { expiresInMs: ms }) },
    });
    if (result._tag === "Success") {
      setState({ status: "created", urlPath: result.value.urlPath });
      return;
    }
    if (isAtomCommandInterrupted(result)) {
      setState({ status: "idle" });
      return;
    }
    const error = squashAtomCommandFailure(result);
    setState({
      status: "failed",
      message: error instanceof Error ? error.message : gt`Could not share this folder.`,
    });
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>Share this folder</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Anyone with the link can browse and download this folder and its subfolders, with no
              account. Hidden files stay private, and guests can only read. You can revoke the link
              in Settings, under Sharing & access.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4">
            <p className="break-all rounded-md border bg-muted/40 px-3 py-2 font-mono text-xs">
              {folderPath}
            </p>
            {state.status === "created" ? (
              <div className="space-y-2">
                <p className="text-sm font-medium">
                  <T>Link ready. This is the only time it is shown.</T>
                </p>
                {origins.length > 1 ? (
                  <Select
                    value={origin?.id ?? null}
                    onValueChange={(value) => typeof value === "string" && setOriginId(value)}
                  >
                    <SelectTrigger size="sm" aria-label={gt`Address`}>
                      <SelectValue>{origin?.label}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup alignItemWithTrigger={false}>
                      {origins.map((candidate) => (
                        <SelectItem hideIndicator key={candidate.id} value={candidate.id}>
                          {candidate.label}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                ) : null}
                <div className="flex items-center gap-2">
                  <Input
                    readOnly
                    value={url ?? ""}
                    aria-label={gt`Folder link`}
                    onFocus={(event) => event.currentTarget.select()}
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={url === null}
                    onClick={() => url !== null && copyToClipboard(url, undefined)}
                  >
                    {isCopied ? <CheckIcon /> : <CopyIcon />}
                    {isCopied ? gt`Copied` : gt`Copy`}
                  </Button>
                </div>
                {origin?.loopback ? (
                  <p className="text-xs text-warning-foreground">
                    <T>
                      This address only works on this computer. Pick one your guests can reach, such
                      as your Tailscale or T3 Connect address.
                    </T>
                  </p>
                ) : null}
              </div>
            ) : (
              <div className="flex items-center justify-between gap-3">
                <span className="text-sm">
                  <T>Link works for</T>
                </span>
                <Select
                  value={expiry}
                  onValueChange={(value) =>
                    EXPIRY_OPTIONS.some((option) => option.id === value) &&
                    setExpiry(value as ExpiryOptionId)
                  }
                >
                  <SelectTrigger size="sm" className="w-auto" aria-label={gt`Link duration`}>
                    <SelectValue>{m(EXPIRY_LABELS[expiry])}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="end" alignItemWithTrigger={false}>
                    {EXPIRY_OPTIONS.map((option) => (
                      <SelectItem hideIndicator key={option.id} value={option.id}>
                        {m(EXPIRY_LABELS[option.id])}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            )}
            {state.status === "failed" ? (
              <p className="text-sm text-destructive">{state.message}</p>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            {state.status === "created" ? gt`Done` : gt`Cancel`}
          </Button>
          {state.status === "created" ? null : (
            <Button disabled={busy} onClick={() => void create()}>
              {busy ? gt`Creating…` : gt`Create link`}
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
