import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  MediaComment,
  MediaCommentRegion,
  MediaLibraryFile,
} from "@t3tools/contracts/mediaLibrary";
import type { DraftId } from "../../../composerDraftStore";
import {
  formatMediaTimeRange,
  type MediaLibraryGroup,
  formatPlayerTimecode,
} from "@t3tools/shared/mediaLibrary";
import { T, useGT } from "gt-react";
import {
  DownloadIcon,
  MessageSquarePlusIcon,
  SquareDashedMousePointerIcon,
  Trash2Icon,
  SendIcon,
} from "lucide-react";
import { useRef, useState } from "react";

import { useAssetUrlState } from "../../../assets/assetUrls";
import { useComposerDraftStore } from "../../../composerDraftStore";
import { mediaLibraryEnvironment } from "../../../state/mediaLibrary";
import { useEnvironmentQuery } from "../../../state/query";
import { useAtomCommand } from "../../../state/use-atom-command";
import { cn, randomUUID } from "../../../lib/utils";
import { useFileDownload } from "../../files/useFileDownload";
import { Button } from "../../ui/button";
import { Dialog, DialogPopup, DialogTitle } from "../../ui/dialog";
import { Textarea } from "../../ui/textarea";
import { buildMediaReviewComment } from "./mediaReviewComment";
import {
  type CompareMode,
  ReviewPlayer,
  type ReviewPlayerHandle,
  type ReviewPlayerSource,
} from "./ReviewPlayer";
import type { LoopRange } from "./reviewPlayer.logic";

function fileResource(cwd: string, file: MediaLibraryFile): AssetResource {
  return { _tag: "draft-workspace-file", cwd, path: file.path };
}

function useVersionSource(
  environmentId: EnvironmentId,
  cwd: string,
  file: MediaLibraryFile | null,
): ReviewPlayerSource & { readonly failed: boolean } {
  // The revision mints a fresh URL when a re-render replaces the file under the same path.
  const state = useAssetUrlState(
    environmentId,
    file === null ? null : fileResource(cwd, file),
    file?.fingerprint ?? null,
  );
  return {
    src: state._tag === "Success" ? state.url : null,
    label: file?.path.split("/").at(-1) ?? "",
    failed: state._tag === "Failure",
  };
}

interface CommentDraft {
  readonly startMs: number;
  readonly endMs: number | null;
  readonly region: MediaCommentRegion | null;
  readonly text: string;
}

function CommentRow(props: {
  readonly comment: MediaComment;
  readonly current: boolean;
  readonly framesPerSecond: number | null;
  readonly onSeek: (comment: MediaComment) => void;
  readonly onDelete: (comment: MediaComment) => void;
  readonly onSend: (comment: MediaComment) => void;
}) {
  const gt = useGT();
  const { comment } = props;
  return (
    <li className="flex flex-col gap-1 rounded-md border border-border/60 bg-card/40 p-2 text-sm">
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          className="rounded bg-warning/20 px-1.5 py-0.5 font-mono text-xs tabular-nums hover:bg-warning/30"
          onClick={() => props.onSeek(comment)}
        >
          {comment.endMs === null
            ? formatPlayerTimecode(comment.startMs / 1000, props.framesPerSecond)
            : `${formatPlayerTimecode(comment.startMs / 1000, props.framesPerSecond)}–${formatPlayerTimecode(comment.endMs / 1000, props.framesPerSecond)}`}
        </button>
        {comment.region ? (
          <SquareDashedMousePointerIcon
            aria-label={gt`Marks a region of the frame`}
            className="size-3.5 text-muted-foreground"
          />
        ) : null}
        {!props.current ? (
          <span className="rounded bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">
            <T>Earlier render</T>
          </span>
        ) : null}
        {comment.sentAt !== null ? (
          <span className="rounded bg-success/15 px-1.5 py-0.5 text-2xs text-success-foreground">
            <T>In thread</T>
          </span>
        ) : null}
        <span className="flex-1" />
        <Button
          size="icon-xs"
          variant="ghost-muted"
          aria-label={gt`Add to thread message`}
          onClick={() => props.onSend(comment)}
        >
          <SendIcon />
        </Button>
        <Button
          size="icon-xs"
          variant="ghost-destructive"
          aria-label={gt`Delete comment`}
          onClick={() => props.onDelete(comment)}
        >
          <Trash2Icon />
        </Button>
      </div>
      <p className="whitespace-pre-wrap break-words">{comment.text}</p>
    </li>
  );
}

export function MediaReviewDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly projectId: ProjectId | undefined;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly group: MediaLibraryGroup;
  readonly onClose: () => void;
}) {
  const { environmentId, cwd, projectId, group } = props;
  const gt = useGT();
  const playerRef = useRef<ReviewPlayerHandle | null>(null);
  const [aIndex, setAIndex] = useState(0);
  const [bIndex, setBIndex] = useState<number | null>(null);
  const [compareMode, setCompareMode] = useState<CompareMode>("side-by-side");
  const [draft, setDraft] = useState<CommentDraft | null>(null);
  const [drawing, setDrawing] = useState(false);
  const [loop, setLoop] = useState<LoopRange | null>(null);
  const [playerFailed, setPlayerFailed] = useState(false);

  const fileA = group.versions[aIndex] ?? group.versions[0]!;
  const fileB = bIndex === null ? null : (group.versions[bIndex] ?? null);
  const sourceA = useVersionSource(environmentId, cwd, fileA);
  const sourceB = useVersionSource(environmentId, cwd, fileB);

  const probe = useEnvironmentQuery(
    mediaLibraryEnvironment.probe({ environmentId, input: { cwd, path: fileA.path } }),
  );
  const framesPerSecond = probe.data?.framesPerSecond ?? null;

  const commentsQuery = useEnvironmentQuery(
    projectId === undefined
      ? null
      : mediaLibraryEnvironment.comments({
          environmentId,
          input: { projectId, path: fileA.path },
        }),
  );
  const comments = commentsQuery.data?.comments ?? [];

  const saveComment = useAtomCommand(mediaLibraryEnvironment.saveComment, "save media comment");
  const deleteComment = useAtomCommand(
    mediaLibraryEnvironment.deleteComment,
    "delete media comment",
  );
  const markSent = useAtomCommand(mediaLibraryEnvironment.markCommentsSent, {
    label: "mark media comments sent",
    reportFailure: false,
  });
  const addReviewComment = useComposerDraftStore((store) => store.addReviewComment);
  const downloadFile = useFileDownload(environmentId);

  const startDraft = () => {
    const player = playerRef.current;
    player?.pause();
    const loopRange = player?.loop() ?? null;
    const nowMs = Math.round((player?.currentTime() ?? 0) * 1000);
    setDraft({
      startMs: loopRange ? Math.round(loopRange.startSeconds * 1000) : nowMs,
      endMs: loopRange ? Math.round(loopRange.endSeconds * 1000) : null,
      region: null,
      text: "",
    });
  };

  const saveDraft = async () => {
    if (draft === null || projectId === undefined || draft.text.trim() === "") return;
    const result = await saveComment({
      environmentId,
      input: {
        id: randomUUID(),
        projectId,
        path: fileA.path,
        fingerprint: fileA.fingerprint,
        startMs: draft.startMs,
        endMs: draft.endMs,
        region: draft.region,
        text: draft.text.trim(),
      },
    });
    if (result._tag === "Success") {
      setDraft(null);
      setDrawing(false);
    }
  };

  const sendToThread = (selected: ReadonlyArray<MediaComment>) => {
    if (projectId === undefined || selected.length === 0) return;
    for (const comment of selected) {
      addReviewComment(props.composerDraftTarget, buildMediaReviewComment(comment));
    }
    void markSent({
      environmentId,
      input: { projectId, path: fileA.path, ids: selected.map((comment) => comment.id) },
    });
  };

  const unsent = comments.filter((comment) => comment.sentAt === null);
  const title = group.title;

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : props.onClose())}>
      <DialogPopup
        className="h-[min(92vh,64rem)] w-[min(96vw,96rem)] max-w-none overflow-hidden"
        bottomStickOnMobile={false}
      >
        <div className="flex h-full min-h-0 flex-col">
          <header className="flex items-center gap-2 border-b border-border/60 py-2 ps-4 pe-12">
            <div className="min-w-0 truncate">
              <DialogTitle>{title}</DialogTitle>
            </div>
            <span className="truncate text-xs text-muted-foreground">{fileA.path}</span>
            <span className="flex-1" />
            {downloadFile ? (
              <Button
                size="xs"
                variant="outline"
                onClick={() => downloadFile(cwd, fileA.path)}
                aria-label={gt`Download`}
              >
                <DownloadIcon />
                <T>Download</T>
              </Button>
            ) : null}
          </header>
          <div className="flex min-h-0 flex-1 flex-col md:flex-row">
            <div className="min-h-64 min-w-0 flex-1 bg-black">
              {fileA.kind === "video" ? (
                playerFailed || sourceA.failed ? (
                  <div
                    role="alert"
                    className="flex size-full items-center justify-center p-6 text-center text-sm text-white/80"
                  >
                    <T>This video could not be played.</T>
                  </div>
                ) : (
                  <ReviewPlayer
                    key={fileA.path}
                    handleRef={playerRef}
                    a={sourceA}
                    b={fileB && fileB.kind === "video" ? sourceB : null}
                    compareMode={compareMode}
                    framesPerSecond={framesPerSecond}
                    comments={comments.filter(
                      (comment) => comment.fingerprint === fileA.fingerprint,
                    )}
                    onRegionDrawn={
                      drawing && draft !== null
                        ? (region) => {
                            setDraft({ ...draft, region });
                            setDrawing(false);
                          }
                        : null
                    }
                    draftRegion={draft?.region ?? null}
                    onComment={startDraft}
                    onLoopChange={setLoop}
                    onPlayerError={() => setPlayerFailed(true)}
                  />
                )
              ) : fileA.kind === "image" ? (
                sourceA.src ? (
                  <img src={sourceA.src} alt={fileA.path} className="size-full object-contain" />
                ) : null
              ) : sourceA.src ? (
                <div className="flex size-full items-center justify-center p-6">
                  <audio controls src={sourceA.src} className="w-full max-w-xl" />
                </div>
              ) : null}
            </div>

            <aside className="flex max-h-[45%] w-full shrink-0 flex-col gap-3 overflow-y-auto border-t border-border/60 p-3 md:max-h-none md:w-80 md:border-s md:border-t-0">
              <section aria-label={gt`Versions`} className="flex flex-col gap-1.5">
                <h3 className="text-xs font-medium text-muted-foreground">
                  <T>Versions</T>
                </h3>
                <ul className="flex flex-col gap-1">
                  {group.versions.map((version, index) => (
                    <li key={version.path} className="flex items-center gap-1">
                      <button
                        type="button"
                        aria-pressed={index === aIndex}
                        onClick={() => {
                          setAIndex(index);
                          setPlayerFailed(false);
                          setDraft(null);
                          if (bIndex === index) setBIndex(null);
                        }}
                        className={cn(
                          "min-w-0 flex-1 truncate rounded px-2 py-1 text-start text-xs hover:bg-accent",
                          index === aIndex && "bg-accent font-medium",
                        )}
                      >
                        {version.path.split("/").slice(-2).join("/")}
                      </button>
                      {group.versions.length > 1 && version.kind === "video" && index !== aIndex ? (
                        <Button
                          size="micro"
                          variant={bIndex === index ? "default" : "outline"}
                          aria-pressed={bIndex === index}
                          onClick={() => setBIndex(bIndex === index ? null : index)}
                        >
                          <T>Compare</T>
                        </Button>
                      ) : null}
                    </li>
                  ))}
                </ul>
                {fileB ? (
                  <div
                    className="flex flex-wrap gap-1"
                    role="group"
                    aria-label={gt`Compare layout`}
                  >
                    {(["side-by-side", "wipe"] as const).map((mode) => (
                      <Button
                        key={mode}
                        size="micro"
                        variant={compareMode === mode ? "default" : "outline"}
                        aria-pressed={compareMode === mode}
                        onClick={() => setCompareMode(mode)}
                      >
                        {mode === "wipe" ? gt`Wipe` : gt`Side by side`}
                      </Button>
                    ))}
                  </div>
                ) : null}
              </section>

              {fileA.kind === "video" ? (
                <section aria-label={gt`Comments`} className="flex min-h-0 flex-1 flex-col gap-2">
                  <div className="flex items-center gap-1.5">
                    <h3 className="flex-1 text-xs font-medium text-muted-foreground">
                      <T>Comments</T>
                    </h3>
                    {unsent.length > 1 ? (
                      <Button size="micro" variant="outline" onClick={() => sendToThread(unsent)}>
                        <SendIcon />
                        <T>Add all to thread</T>
                      </Button>
                    ) : null}
                    <Button
                      size="micro"
                      onClick={startDraft}
                      disabled={projectId === undefined || draft !== null}
                    >
                      <MessageSquarePlusIcon />
                      <T>Comment</T>
                    </Button>
                  </div>

                  {draft !== null ? (
                    <div className="flex flex-col gap-1.5 rounded-md border border-warning/60 bg-warning/5 p-2">
                      <div className="flex items-center gap-1.5 text-xs">
                        <span className="font-mono tabular-nums">
                          {formatMediaTimeRange(draft.startMs, draft.endMs)}
                        </span>
                        <span className="flex-1" />
                        {loop === null && draft.endMs === null ? (
                          <Button
                            size="micro"
                            variant="outline"
                            onClick={() =>
                              setDraft({
                                ...draft,
                                endMs: Math.round((playerRef.current?.currentTime() ?? 0) * 1000),
                              })
                            }
                          >
                            <T>Set end here</T>
                          </Button>
                        ) : null}
                        <Button
                          size="micro"
                          variant={drawing ? "default" : "outline"}
                          aria-pressed={drawing}
                          onClick={() => setDrawing(!drawing)}
                        >
                          <SquareDashedMousePointerIcon />
                          {draft.region ? gt`Redraw region` : gt`Mark region`}
                        </Button>
                      </div>
                      <Textarea
                        autoFocus
                        rows={3}
                        value={draft.text}
                        placeholder={gt`What should change here?`}
                        aria-label={gt`Comment`}
                        onChange={(event) => setDraft({ ...draft, text: event.target.value })}
                        onKeyDown={(event) => {
                          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                            event.preventDefault();
                            void saveDraft();
                          }
                          event.stopPropagation();
                        }}
                      />
                      <div className="flex justify-end gap-1.5">
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() => {
                            setDraft(null);
                            setDrawing(false);
                          }}
                        >
                          <T>Cancel</T>
                        </Button>
                        <Button
                          size="xs"
                          disabled={draft.text.trim() === ""}
                          onClick={() => void saveDraft()}
                        >
                          <T>Save comment</T>
                        </Button>
                      </div>
                    </div>
                  ) : null}

                  {comments.length === 0 && draft === null ? (
                    <p className="text-xs text-muted-foreground">
                      <T>
                        Pause on a frame and press C to leave a note. Notes can go back to the
                        agent.
                      </T>
                    </p>
                  ) : (
                    <ul className="flex flex-col gap-1.5">
                      {comments.map((comment) => (
                        <CommentRow
                          key={comment.id}
                          comment={comment}
                          current={comment.fingerprint === fileA.fingerprint}
                          framesPerSecond={framesPerSecond}
                          onSeek={(target) => playerRef.current?.seek(target.startMs / 1000)}
                          onDelete={(target) =>
                            projectId === undefined
                              ? undefined
                              : void deleteComment({
                                  environmentId,
                                  input: { projectId, path: target.path, id: target.id },
                                })
                          }
                          onSend={(target) => sendToThread([target])}
                        />
                      ))}
                    </ul>
                  )}
                  <p className="mt-auto text-2xs text-muted-foreground">
                    <T>
                      Space play · J K L shuttle · , . step frame · I O loop · C comment · F
                      fullscreen
                    </T>
                  </p>
                </section>
              ) : null}
            </aside>
          </div>
        </div>
      </DialogPopup>
    </Dialog>
  );
}
