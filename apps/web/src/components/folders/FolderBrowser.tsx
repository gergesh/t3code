import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  FolderEntry,
  FolderListResult,
  FolderSort,
  FolderSortDirection,
} from "@t3tools/contracts/folderShare";
import { useAtomValue } from "@effect/atom-react";
import { T, plural, part, useGT } from "gt-react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  EyeIcon,
  EyeOffIcon,
  FileIcon,
  FolderIcon,
  HomeIcon,
  RefreshCwIcon,
  Share2Icon,
  CornerLeftUpIcon,
} from "lucide-react";
import { useState } from "react";

import { useFormattingLocale } from "~/i18n/I18nProvider";
import { formatBytes } from "~/lib/formatBytes";
import { cn } from "~/lib/utils";
import { folderEnvironment } from "~/state/folders";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { AttachmentFilePreview } from "../files/AttachmentFilePreview";
import { Button } from "../ui/button";
import { Dialog, DialogPopup } from "../ui/dialog";
import { Spinner } from "../ui/spinner";
import { hostPathSegments, joinHostPath } from "./folders.logic";
import { ShareFolderDialog } from "./ShareFolderDialog";

const HOME_PATH = "~";

interface MorePages {
  readonly key: string;
  readonly entries: ReadonlyArray<FolderEntry>;
  readonly nextCursor: number | null;
}

export function FolderBrowser({
  environmentId,
  path,
  onNavigate,
}: {
  readonly environmentId: EnvironmentId;
  readonly path: string | undefined;
  readonly onNavigate: (path: string) => void;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const [sort, setSort] = useState<FolderSort>("name");
  const [direction, setDirection] = useState<FolderSortDirection>("asc");
  const [showHidden, setShowHidden] = useState(false);
  const [more, setMore] = useState<MorePages | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [previewName, setPreviewName] = useState<string | null>(null);
  const [sharing, setSharing] = useState(false);
  const listMore = useAtomCommand(folderEnvironment.listMore, { reportFailure: false });
  const canShare = useAtomValue(folderEnvironment.createShare.permissionAtom(environmentId));

  const requestedPath = path ?? HOME_PATH;
  const query = useEnvironmentQuery(
    folderEnvironment.list({
      environmentId,
      input: { path: requestedPath, showHidden, sort, direction },
    }),
  );
  const result: FolderListResult | null = query.data;
  const key = `${requestedPath}\u0000${showHidden}\u0000${sort}\u0000${direction}`;
  const extra = more?.key === key ? more : null;
  const entries = result === null ? [] : [...result.listing.entries, ...(extra?.entries ?? [])];
  const nextCursor = extra !== null ? extra.nextCursor : (result?.listing.nextCursor ?? null);

  const dateFormatter = new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
  });

  const sortBy = (next: FolderSort) => {
    if (next === sort) {
      setDirection(direction === "asc" ? "desc" : "asc");
    } else {
      setSort(next);
      setDirection(next === "name" ? "asc" : "desc");
    }
  };

  const loadMore = async () => {
    if (result === null || nextCursor === null) return;
    setLoadingMore(true);
    const response = await listMore({
      environmentId,
      input: { path: result.path, showHidden, sort, direction, cursor: nextCursor },
    });
    setLoadingMore(false);
    if (response._tag === "Success") {
      setMore({
        key,
        entries: [...(extra?.entries ?? []), ...response.value.listing.entries],
        nextCursor: response.value.listing.nextCursor,
      });
    } else if (!isAtomCommandInterrupted(response)) {
      squashAtomCommandFailure(response);
    }
  };

  const open = (entry: FolderEntry) => {
    if (result === null) return;
    if (entry.kind === "directory") onNavigate(joinHostPath(result.path, entry.name));
    else setPreviewName(entry.name);
  };

  const previewed = entries.find((entry) => entry.name === previewName) ?? null;
  const columnHeader = (label: string, column: FolderSort, className?: string) => (
    <button
      type="button"
      className={cn(
        "flex items-center gap-1 text-left text-xs font-medium text-muted-foreground hover:text-foreground",
        className,
      )}
      onClick={() => sortBy(column)}
    >
      {label}
      {sort === column ? (
        direction === "asc" ? (
          <ArrowUpIcon className="size-3" aria-hidden />
        ) : (
          <ArrowDownIcon className="size-3" aria-hidden />
        )
      ) : null}
    </button>
  );

  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-1 flex-col">
      <header className="flex flex-col gap-2 border-b px-4 py-3">
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            size="icon-xs"
            variant="outline"
            aria-label={gt`Home folder`}
            onClick={() => onNavigate(HOME_PATH)}
          >
            <HomeIcon />
          </Button>
          <Button
            size="icon-xs"
            variant="outline"
            aria-label={gt`Parent folder`}
            disabled={result?.parentPath == null}
            onClick={() => result?.parentPath != null && onNavigate(result.parentPath)}
          >
            <CornerLeftUpIcon />
          </Button>
          <nav
            aria-label={gt`Folder path`}
            className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1 text-sm"
          >
            {hostPathSegments(result?.path ?? "").map((crumb, index, all) => (
              <span key={crumb.path} className="flex items-center gap-1">
                <button
                  type="button"
                  className={cn(
                    "max-w-48 truncate rounded px-1 hover:bg-accent",
                    index === all.length - 1
                      ? "font-medium text-foreground"
                      : "text-muted-foreground",
                  )}
                  onClick={() => onNavigate(crumb.path)}
                >
                  {crumb.name}
                </button>
                {index < all.length - 1 && crumb.name !== "/" ? (
                  <span aria-hidden className="text-muted-foreground/50">
                    /
                  </span>
                ) : null}
              </span>
            ))}
          </nav>
          <Button
            size="xs"
            variant="outline"
            aria-pressed={showHidden}
            onClick={() => setShowHidden(!showHidden)}
          >
            {showHidden ? <EyeIcon /> : <EyeOffIcon />}
            <T>Hidden files</T>
          </Button>
          <Button size="icon-xs" variant="outline" aria-label={gt`Refresh`} onClick={query.refresh}>
            <RefreshCwIcon className={cn(query.isPending && "animate-spin")} />
          </Button>
          <Button
            size="xs"
            disabled={!canShare || result === null}
            onClick={() => setSharing(true)}
          >
            <Share2Icon />
            <T>Share folder</T>
          </Button>
        </div>
      </header>

      <div className="grid grid-cols-[1fr_auto] items-center gap-3 border-b px-4 py-1.5 sm:grid-cols-[1fr_6rem_11rem]">
        {columnHeader(gt`Name`, "name")}
        {columnHeader(gt`Size`, "size", "hidden justify-end sm:flex")}
        {columnHeader(gt`Modified`, "modified", "justify-end sm:justify-start")}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {query.error !== null && result === null ? (
          <p className="px-4 py-6 text-sm text-destructive">{query.error}</p>
        ) : null}
        {result === null && query.error === null ? (
          <div className="flex justify-center py-10 text-muted-foreground">
            <Spinner />
          </div>
        ) : null}
        {result !== null && entries.length === 0 ? (
          <p className="px-4 py-10 text-center text-sm text-muted-foreground">
            <T>This folder is empty.</T>
          </p>
        ) : null}
        <ul>
          {entries.map((entry) => (
            <li key={entry.name}>
              <button
                type="button"
                className="grid w-full grid-cols-[1fr_auto] items-center gap-3 px-4 py-2 text-left hover:bg-accent/60 focus-visible:bg-accent/60 focus-visible:outline-none sm:grid-cols-[1fr_6rem_11rem]"
                onClick={() => open(entry)}
              >
                <span className="flex min-w-0 items-center gap-2 text-sm">
                  {entry.kind === "directory" ? (
                    <FolderIcon className="size-4 shrink-0 text-primary" aria-hidden />
                  ) : (
                    <FileIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                  )}
                  <span className="truncate">{entry.name}</span>
                </span>
                <span className="hidden text-right text-xs tabular-nums text-muted-foreground sm:block">
                  {entry.kind === "file" ? formatBytes(entry.size) : ""}
                </span>
                <span className="text-right text-xs tabular-nums text-muted-foreground sm:text-left">
                  {entry.modifiedAt > 0 ? dateFormatter.format(entry.modifiedAt) : ""}
                </span>
              </button>
            </li>
          ))}
        </ul>
        {nextCursor !== null ? (
          <div className="flex justify-center py-4">
            <Button
              size="sm"
              variant="outline"
              disabled={loadingMore}
              onClick={() => void loadMore()}
            >
              {loadingMore ? <Spinner /> : null}
              <T>Load more</T>
            </Button>
          </div>
        ) : null}
      </div>

      {result !== null ? (
        <footer className="border-t px-4 py-1.5 text-xs text-muted-foreground">
          {result.listing.sort !== sort ? (
            <T>This folder is too large to sort by size or date, so it is listed by name.</T>
          ) : (
            gt`${plural(
              { count: result.listing.total },
              {
                one: part`${{ count: result.listing.total }} item`,
                other: part`${{ count: result.listing.total }} items`,
              },
            )}`
          )}
        </footer>
      ) : null}

      {previewed !== null && result !== null ? (
        <Dialog open onOpenChange={(next) => !next && setPreviewName(null)}>
          <DialogPopup className="h-[85dvh] max-w-5xl" bottomStickOnMobile={false}>
            <div className="flex min-h-0 flex-1 flex-col">
              <AttachmentFilePreview
                name={previewed.name}
                mimeType="application/octet-stream"
                sizeBytes={previewed.size}
                asset={{
                  environmentId,
                  resource: {
                    _tag: "draft-workspace-file",
                    cwd: result.path,
                    path: previewed.name,
                  },
                }}
                onClose={() => setPreviewName(null)}
              />
            </div>
          </DialogPopup>
        </Dialog>
      ) : null}

      {sharing && result !== null ? (
        <ShareFolderDialog
          environmentId={environmentId}
          folderPath={result.path}
          onClose={() => setSharing(false)}
        />
      ) : null}
    </div>
  );
}
