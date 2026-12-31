import {
  FOLDER_LIST_MAX_LIMIT,
  FOLDER_SHARE_ROUTE_PREFIX,
  FolderSort,
  FolderSortDirection,
} from "@t3tools/contracts/folderShare";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Mime from "effect/http/Mime";

import { openMediaFile } from "../assets/MediaFile.ts";
import { assetFileResponse } from "../http.ts";
import { requestUrl } from "../requestUrl.ts";
import { FolderShareService } from "./FolderShareService.ts";
import { FOLDER_SHARE_PAGE_HEADERS, FOLDER_SHARE_PAGE_HTML } from "./viewerPage.ts";

// The token is a credential in the path; spans and request logs record it as REDACTED.
const ROUTE_OPTIONS = { redactedParams: ["*"] };

// Whatever the cause, a guest sees the same answer, so a link cannot be probed for why it failed.
const notFound = HttpServerResponse.text("This link is no longer available.", {
  status: 404,
  headers: { "cache-control": "no-store", "referrer-policy": "no-referrer" },
});

const decodeSort = Schema.decodeUnknownOption(FolderSort);
const decodeDirection = Schema.decodeUnknownOption(FolderSortDirection);

const INLINE_MEDIA = /^(?:audio|video)\//;
const INLINE_IMAGES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/bmp",
]);
const TEXT_EXTENSIONS = new Set([
  "txt",
  "md",
  "log",
  "json",
  "csv",
  "tsv",
  "yml",
  "yaml",
  "toml",
  "ini",
  "xml",
  "srt",
  "vtt",
  "js",
  "ts",
  "tsx",
  "jsx",
  "py",
  "rb",
  "go",
  "rs",
  "c",
  "h",
  "cpp",
  "java",
  "sh",
  "css",
  "sql",
  "html",
]);

/**
 * Only types that cannot run script when opened on their own show inline; the rest download. A
 * shared page, SVG or script must never execute on the origin that also serves the app, and
 * text is relabelled so a browser shows it instead of running it.
 */
const delivery = (name: string, forceDownload: boolean) => {
  const extension = /\.([^./]+)$/.exec(name)?.[1]?.toLowerCase() ?? "";
  const type = Option.getOrElse(Mime.getType(name), () => "application/octet-stream");
  const inline =
    INLINE_MEDIA.test(type) || INLINE_IMAGES.has(type) || type === "application/pdf"
      ? type
      : TEXT_EXTENSIONS.has(extension)
        ? "text/plain"
        : null;
  return inline === null || forceDownload
    ? { download: true as const, mimeType: "application/octet-stream" }
    : { download: false as const, mimeType: inline };
};

const FILE_HEADERS = {
  "cache-control": "private, no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

const route = HttpRouter.add(
  "GET",
  `${FOLDER_SHARE_ROUTE_PREFIX}/*`,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = requestUrl(request);
    if (Option.isNone(url)) return HttpServerResponse.text("Bad Request", { status: 400 });
    const [token = "", ...rest] = url.value.pathname
      .slice(FOLDER_SHARE_ROUTE_PREFIX.length + 1)
      .split("/");
    const shares = yield* FolderShareService;
    const params = url.value.searchParams;

    if (rest.length === 0) {
      return Option.isSome(yield* shares.open(token))
        ? HttpServerResponse.redirect(`${url.value.pathname}/`, { status: 308 })
        : notFound;
    }

    if (rest.length === 1 && rest[0] === "") {
      return Option.isSome(yield* shares.open(token))
        ? HttpServerResponse.text(FOLDER_SHARE_PAGE_HTML, { headers: FOLDER_SHARE_PAGE_HEADERS })
        : notFound;
    }

    if (rest.length === 2 && rest[0] === "api" && rest[1] === "list") {
      const shared = yield* shares.resolve(token, params.get("path") ?? "");
      if (Option.isNone(shared)) return notFound;
      const cursor = Number(params.get("cursor") ?? 0);
      const limit = Number(params.get("limit") ?? 200);
      if (
        !Number.isInteger(cursor) ||
        cursor < 0 ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > FOLDER_LIST_MAX_LIMIT
      ) {
        return HttpServerResponse.text("Bad Request", { status: 400 });
      }
      const listing = yield* shares.listShared(shared.value, {
        sort: Option.getOrUndefined(decodeSort(params.get("sort") ?? "name")),
        direction: Option.getOrUndefined(decodeDirection(params.get("dir") ?? "asc")),
        cursor,
        limit,
      });
      return Option.isNone(listing)
        ? notFound
        : HttpServerResponse.jsonUnsafe(
            { name: shared.value.share.name, listing: listing.value },
            { headers: FILE_HEADERS },
          );
    }

    if (rest.length === 1 && rest[0] === "file") {
      const shared = yield* shares.resolve(token, params.get("path") ?? "");
      if (Option.isNone(shared) || shared.value.kind !== "file") return notFound;
      const { real } = shared.value;
      const name = real.slice(Math.max(real.lastIndexOf("/"), real.lastIndexOf("\\")) + 1);
      // The path was resolved above; opening it again refuses a link swapped in since, and the
      // response reads from the handle it checked, so nothing can replace the file mid-stream.
      const file = yield* openMediaFile(real);
      if (file === null) return notFound;
      const response = yield* assetFileResponse(
        {
          path: real,
          file,
          fileName: name,
          ...delivery(name, params.get("download") === "1"),
        },
        request.method === "GET" ? request.headers.range : undefined,
        request.headers["if-range"],
        request.method === "HEAD" ? "HEAD" : "GET",
      );
      return HttpServerResponse.setHeaders(response, {
        ...FILE_HEADERS,
        // A page cannot run as a document here, and PDF viewers need to.
        ...(response.headers["content-type"] === "application/pdf"
          ? {}
          : { "content-security-policy": "default-src 'none'; sandbox" }),
      });
    }

    return notFound;
  }).pipe(
    // A failure while opening is the same answer as a link that does not work.
    Effect.orElseSucceed(() => notFound),
  ),
  ROUTE_OPTIONS,
);

export const layer = Layer.mergeAll(route);
