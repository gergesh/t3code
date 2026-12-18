import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { MediaLibraryFile } from "@t3tools/contracts/mediaLibrary";
import { groupMediaLibraryFiles, type MediaLibraryGroup } from "@t3tools/shared/mediaLibrary";
import { T, useGT } from "gt-react";
import { DownloadIcon, FilmIcon, ImageOffIcon, MusicIcon } from "lucide-react";
import { useRef, useState } from "react";

import { useAssetUrlState } from "../../../assets/assetUrls";
import type { DraftId } from "../../../composerDraftStore";
import { formatBytes } from "../../../lib/formatBytes";
import { observeIntersection } from "../../../lib/observeIntersection";
import { mediaLibraryEnvironment } from "../../../state/mediaLibrary";
import { useEnvironmentQuery } from "../../../state/query";
import { useAtomCommand } from "../../../state/use-atom-command";
import { useRelativeTimeState } from "../../../hooks/useRelativeTimeState";
import { useFileDownload } from "../../files/useFileDownload";
import { Button } from "../../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../../ui/empty";
import { Input } from "../../ui/input";
import { ScrollArea } from "../../ui/scroll-area";
import { MediaReviewDialog } from "./MediaReviewDialog";

const THUMBNAIL_BATCH_DELAY_MS = 60;

/** Posters for the tiles in view, fetched in one request per burst and kept for the view's life. */
function useThumbnailLoader(environmentId: EnvironmentId, cwd: string) {
  const [posters, setPosters] = useState<ReadonlyMap<string, string | null>>(new Map());
  const requested = useRef(new Set<string>());
  const queue = useRef<MediaLibraryFile[]>([]);
  const timer = useRef<number | null>(null);
  const thumbnails = useAtomCommand(mediaLibraryEnvironment.thumbnails, {
    label: "load media thumbnails",
    reportFailure: false,
  });
  const keyOf = (file: MediaLibraryFile) => `${file.path}|${file.fingerprint}`;

  const flush = async () => {
    timer.current = null;
    const batch = queue.current.splice(0, 24);
    if (queue.current.length > 0)
      timer.current = window.setTimeout(flush, THUMBNAIL_BATCH_DELAY_MS);
    if (batch.length === 0) return;
    const result = await thumbnails({
      environmentId,
      input: { cwd, paths: batch.map((file) => file.path) },
    });
    const found = new Map(
      result._tag === "Success"
        ? result.value.thumbnails.map((thumbnail) => [thumbnail.path, thumbnail.dataUrl] as const)
        : [],
    );
    setPosters((current) => {
      const next = new Map(current);
      for (const file of batch) next.set(keyOf(file), found.get(file.path) ?? null);
      return next;
    });
  };

  return {
    poster: (file: MediaLibraryFile) => posters.get(keyOf(file)),
    request: (file: MediaLibraryFile) => {
      const key = keyOf(file);
      if (requested.current.has(key)) return;
      requested.current.add(key);
      queue.current.push(file);
      if (timer.current === null) {
        timer.current = window.setTimeout(flush, THUMBNAIL_BATCH_DELAY_MS);
      }
    },
  };
}

function GroupTile(props: {
  readonly group: MediaLibraryGroup;
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly poster: string | null | undefined;
  readonly onVisible: (file: MediaLibraryFile) => void;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const { group } = props;
  const latest = group.versions[0]!;
  const [failedImage, setFailedImage] = useState(false);
  const downloadFile = useFileDownload(props.environmentId);
  // An image is its own poster; a video asks the server for a frame and falls back to the icon.
  const imageUrl = useAssetUrlState(
    props.environmentId,
    group.kind === "image"
      ? { _tag: "draft-workspace-file", cwd: props.cwd, path: latest.path }
      : null,
    latest.fingerprint,
  );
  const imageSrc = imageUrl._tag === "Success" ? imageUrl.url : null;
  const modified = useRelativeTimeState(new Date(latest.modifiedAtMs).toISOString());
  const age = modified.status === "relative" ? modified.label : "";
  const FallbackIcon =
    group.kind === "audio" ? MusicIcon : group.kind === "image" ? ImageOffIcon : FilmIcon;
  const src = group.kind === "image" ? imageSrc : (props.poster ?? null);

  return (
    <div className="relative flex min-w-0 flex-col gap-1 text-start">
      <button
        type="button"
        aria-label={gt`Open ${{ name: group.title }}`}
        onClick={props.onOpen}
        ref={(node) => {
          if (node === null || group.kind !== "video") return;
          return observeIntersection(node, (entry) => {
            if (entry.isIntersecting) props.onVisible(latest);
          });
        }}
        className="relative flex aspect-video items-center justify-center overflow-hidden rounded-md border border-border/50 bg-muted/40 text-muted-foreground hover:border-border focus-visible:outline-2 focus-visible:outline-ring"
      >
        {src !== null && !failedImage ? (
          <img
            src={src}
            alt=""
            loading="lazy"
            decoding="async"
            draggable={false}
            className="size-full object-cover"
            onError={() => setFailedImage(true)}
          />
        ) : (
          <FallbackIcon aria-hidden className="size-6" />
        )}
        {group.versions.length > 1 ? (
          <span className="absolute end-1 bottom-1 rounded bg-black/70 px-1.5 py-0.5 text-2xs text-white tabular-nums">
            {gt`${{ count: group.versions.length }} versions`}
          </span>
        ) : null}
      </button>
      {downloadFile ? (
        <Button
          size="icon-xs"
          variant="overlay"
          aria-label={gt`Download ${{ name: group.title }}`}
          className="absolute end-1 top-1"
          onClick={() => downloadFile(props.cwd, latest.path)}
        >
          <DownloadIcon />
        </Button>
      ) : null}
      <div className="min-w-0 px-0.5">
        <p className="truncate text-xs font-medium">{group.title}</p>
        <p className="truncate text-2xs text-muted-foreground">
          {`${age} · ${formatBytes(latest.sizeBytes)}`}
        </p>
      </div>
    </div>
  );
}

export function MediaLibraryView(props: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string | undefined;
  readonly projectId: ProjectId | undefined;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
}) {
  const { environmentId, cwd } = props;
  const gt = useGT();
  const [query, setQuery] = useState("");
  const [openKey, setOpenKey] = useState<string | null>(null);
  const library = useEnvironmentQuery(
    cwd === undefined ? null : mediaLibraryEnvironment.library({ environmentId, input: { cwd } }),
  );
  const loader = useThumbnailLoader(environmentId, cwd ?? "");

  if (cwd === undefined) {
    return (
      <Empty size="compact">
        <EmptyHeader>
          <EmptyTitle>
            <T>No project folder</T>
          </EmptyTitle>
        </EmptyHeader>
      </Empty>
    );
  }

  const snapshot = library.data;
  const needle = query.trim().toLowerCase();
  const groups = groupMediaLibraryFiles(
    (snapshot?.files ?? []).filter(
      (file) => needle === "" || file.path.toLowerCase().includes(needle),
    ),
  );
  const opened = groups.find((group) => group.key === openKey) ?? null;

  if (snapshot === null) {
    return (
      <p className="p-3 text-xs text-muted-foreground" role="status">
        {library.error ?? <T>Looking for renders…</T>}
      </p>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="px-3 pt-3 pb-1">
        <Input
          type="search"
          size="sm"
          value={query}
          placeholder={gt`Filter renders`}
          aria-label={gt`Filter renders`}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>
      {groups.length === 0 ? (
        <Empty size="compact">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <FilmIcon />
            </EmptyMedia>
            <EmptyTitle>
              <T>No renders found</T>
            </EmptyTitle>
            <EmptyDescription>
              {gt`Videos, images and audio written to ${{ folders: snapshot.folders.join(", ") }} show up here as they appear. Folders can be changed with mediaFolders in t3.json.`}
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <ScrollArea className="min-h-0 flex-1">
          <div className="grid grid-cols-[repeat(auto-fill,minmax(9rem,1fr))] gap-3 p-3">
            {groups.map((group) => (
              <GroupTile
                key={group.key}
                group={group}
                environmentId={environmentId}
                cwd={cwd}
                poster={loader.poster(group.versions[0]!)}
                onVisible={loader.request}
                onOpen={() => setOpenKey(group.key)}
              />
            ))}
          </div>
          {snapshot.truncated ? (
            <p className="px-3 pb-3 text-xs text-muted-foreground">
              <T>Showing the newest renders only.</T>
            </p>
          ) : null}
        </ScrollArea>
      )}
      {opened !== null ? (
        <MediaReviewDialog
          environmentId={environmentId}
          cwd={cwd}
          projectId={props.projectId}
          composerDraftTarget={props.composerDraftTarget}
          group={opened}
          onClose={() => setOpenKey(null)}
        />
      ) : null}
    </div>
  );
}
