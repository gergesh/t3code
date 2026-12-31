import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { FOLDER_LIST_FULL_SORT_LIMIT, type FolderListing } from "@t3tools/contracts/folderShare";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as HttpRouter from "effect/http/HttpRouter";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as FolderShareHttp from "./http.ts";
import * as FolderShareService from "./FolderShareService.ts";
import { FOLDER_SHARE_PAGE_HEADERS, FOLDER_SHARE_PAGE_HTML } from "./viewerPage.ts";

const layerInfrastructure = Layer.mergeAll(
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-folder-share-test-" }).pipe(
    Layer.provide(NodeServices.layer),
  ),
  NodeServices.layer,
  NodeCrypto.layer,
);

const layerTest = FolderShareService.layer.pipe(Layer.provideMerge(layerInfrastructure));

/** A share over a fresh folder with a web handler for its routes. */
const harness = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const shares = yield* FolderShareService.FolderShareService;
  // realPath: the temp folder itself can sit behind a link (macOS /var), and shares store real paths.
  const base = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-folder-share-" }),
  );
  const root = path.join(base, "shared");
  const outside = path.join(base, "outside");
  yield* fs.makeDirectory(path.join(root, "sub"), { recursive: true });
  yield* fs.makeDirectory(outside, { recursive: true });
  const layerApp = FolderShareHttp.layer.pipe(
    Layer.provideMerge(Layer.succeed(FolderShareService.FolderShareService, shares)),
    Layer.provideMerge(
      Layer.mergeAll(NodeHttpPlatform.layer, NodeServices.layer, NodeCrypto.layerDigest),
    ),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(layerApp, { disableLogger: true });
  yield* Effect.addFinalizer(() => Effect.promise(dispose));
  const write = (file: string, contents: string | Uint8Array) =>
    typeof contents === "string"
      ? fs.writeFileString(file, contents)
      : fs.writeFile(file, contents);
  const request = (urlPath: string, init?: RequestInit) =>
    Effect.promise(() => handler(new Request(`http://localhost${urlPath}`, init)));
  const share = (expiresInMs?: number) =>
    shares.create({ path: root, ...(expiresInMs === undefined ? {} : { expiresInMs }) });
  return { fs, path, shares, base, root, outside, write, request, share };
});

const tokenOf = (urlPath: string) => urlPath.split("/")[3]!;
const FILE_BYTES = Uint8Array.from({ length: 100 }, (_, index) => index);
const GET_FILE = (urlPath: string, rel: string) => `${urlPath}file?path=${encodeURIComponent(rel)}`;
const GET_LIST = (urlPath: string, query: string) => `${urlPath}api/list?${query}`;

describe("folder shares", () => {
  it.layer(layerTest, { excludeTestServices: true })("containment", (it) => {
    it.effect("serves files and lists folders inside the shared root", () =>
      Effect.gen(function* () {
        const { write, request, share, root, path } = yield* harness;
        yield* write(path.join(root, "a.txt"), "hello");
        yield* write(path.join(root, "sub", "b.txt"), "nested");
        const { urlPath } = yield* share();
        const file = yield* request(GET_FILE(urlPath, "a.txt"));
        assert.strictEqual(file.status, 200);
        assert.strictEqual(yield* Effect.promise(() => file.text()), "hello");
        const nested = yield* request(GET_FILE(urlPath, "sub/b.txt"));
        assert.strictEqual(yield* Effect.promise(() => nested.text()), "nested");
        const listing = yield* request(GET_LIST(urlPath, "path="));
        const body = (yield* Effect.promise(() => listing.json())) as {
          name: string;
          listing: FolderListing;
        };
        assert.strictEqual(body.name, "shared");
        assert.deepStrictEqual(
          body.listing.entries.map((entry) => `${entry.kind}:${entry.name}`),
          ["directory:sub", "file:a.txt"],
        );
      }),
    );

    it.effect("refuses every spelling of a path that leaves the root", () =>
      Effect.gen(function* () {
        const { write, request, share, outside, path } = yield* harness;
        yield* write(path.join(outside, "secret.txt"), "secret");
        const { urlPath } = yield* share();
        const attempts = [
          "../outside/secret.txt",
          "sub/../../outside/secret.txt",
          "..%2Foutside%2Fsecret.txt",
          "%2e%2e/outside/secret.txt",
          "%252e%252e/outside/secret.txt",
          "..\\outside\\secret.txt",
          "sub\\..\\..\\outside\\secret.txt",
          `${outside}/secret.txt`,
          "/etc/passwd",
          "a.txt%00/../../outside/secret.txt",
          "....//outside/secret.txt",
        ];
        for (const attempt of attempts) {
          const file = yield* request(`${urlPath}file?path=${attempt}`);
          assert.strictEqual(file.status, 404, `file ${attempt}`);
          const encoded = yield* request(GET_FILE(urlPath, attempt));
          assert.strictEqual(encoded.status, 404, `encoded file ${attempt}`);
          const listing = yield* request(GET_LIST(urlPath, `path=${attempt}`));
          assert.strictEqual(listing.status, 404, `list ${attempt}`);
        }
        // The raw URL path is normalised by the client before it is sent, which is also covered.
        const dotted = yield* request(`${urlPath}../../file?path=outside/secret.txt`);
        assert.strictEqual(dotted.status, 404);
      }),
    );

    it.effect("refuses symlinks that point outside the root, and leaves them out of listings", () =>
      symlinksSupported
        ? Effect.gen(function* () {
            const { fs, write, request, share, root, outside, base, path } = yield* harness;
            yield* write(path.join(outside, "secret.txt"), "secret");
            // A sibling whose name starts with the root's name: a prefix test would accept it.
            const sibling = path.join(base, "shared-private");
            yield* fs.makeDirectory(sibling);
            yield* write(path.join(sibling, "key.txt"), "private");
            yield* write(path.join(root, "inside.txt"), "fine");
            yield* fs.symlink(path.join(outside, "secret.txt"), path.join(root, "file-link"));
            yield* fs.symlink(outside, path.join(root, "dir-link"));
            yield* fs.symlink(sibling, path.join(root, "sibling-link"));
            yield* fs.symlink(path.join(root, "inside.txt"), path.join(root, "ok-link"));
            yield* fs.symlink(path.join(root, "nope"), path.join(root, "dangling"));
            const { urlPath } = yield* share();
            for (const attempt of [
              "file-link",
              "dir-link/secret.txt",
              "sibling-link/key.txt",
              "sub/../file-link",
            ]) {
              const response = yield* request(GET_FILE(urlPath, attempt));
              assert.strictEqual(response.status, 404, attempt);
            }
            assert.strictEqual((yield* request(GET_LIST(urlPath, "path=dir-link"))).status, 404);
            assert.strictEqual(
              (yield* request(GET_LIST(urlPath, "path=sibling-link"))).status,
              404,
            );
            const inside = yield* request(GET_FILE(urlPath, "ok-link"));
            assert.strictEqual(inside.status, 200);
            assert.strictEqual(yield* Effect.promise(() => inside.text()), "fine");
            const listing = (yield* request(GET_LIST(urlPath, "path=")).pipe(
              Effect.flatMap((response) => Effect.promise(() => response.json())),
            )) as { listing: FolderListing };
            assert.deepStrictEqual(
              listing.listing.entries.map((entry) => entry.name),
              ["sub", "inside.txt", "ok-link"],
            );
            // The count names only what a guest can see, so it does not hint at what was left out.
            assert.strictEqual(listing.listing.total, 3);
          })
        : Effect.void,
    );

    it.effect("hides dotfiles, including behind a link that has an innocent name", () =>
      Effect.gen(function* () {
        const { fs, write, request, share, root, path } = yield* harness;
        yield* fs.makeDirectory(path.join(root, ".git"));
        yield* write(path.join(root, ".git", "config"), "token");
        yield* write(path.join(root, ".env"), "SECRET=1");
        yield* write(path.join(root, "visible.txt"), "ok");
        if (symlinksSupported) {
          yield* fs.symlink(path.join(root, ".env"), path.join(root, "innocent"));
        }
        const { urlPath } = yield* share();
        for (const attempt of [".env", ".git/config", ".git", "sub/../.env", "innocent"]) {
          if (attempt === "innocent" && !symlinksSupported) continue;
          assert.strictEqual((yield* request(GET_FILE(urlPath, attempt))).status, 404, attempt);
        }
        const listing = (yield* request(GET_LIST(urlPath, "path=")).pipe(
          Effect.flatMap((response) => Effect.promise(() => response.json())),
        )) as { listing: FolderListing };
        assert.deepStrictEqual(
          listing.listing.entries.map((entry) => entry.name).filter((name) => name !== "sub"),
          ["visible.txt"],
        );
      }),
    );

    it.effect("stops serving a folder that was replaced by a link to somewhere else", () =>
      symlinksSupported
        ? Effect.gen(function* () {
            const { fs, write, request, share, root, outside, path } = yield* harness;
            yield* write(path.join(root, "a.txt"), "inside");
            yield* write(path.join(outside, "a.txt"), "swapped");
            const { urlPath } = yield* share();
            assert.strictEqual((yield* request(GET_FILE(urlPath, "a.txt"))).status, 200);
            yield* fs.remove(root, { recursive: true });
            yield* fs.symlink(outside, root);
            assert.strictEqual((yield* request(GET_FILE(urlPath, "a.txt"))).status, 404);
            assert.strictEqual((yield* request(GET_LIST(urlPath, "path="))).status, 404);
          })
        : Effect.void,
    );
  });

  it.layer(layerTest, { excludeTestServices: true })("tokens", (it) => {
    it.effect("a token opens only its own share and nothing else on the server", () =>
      Effect.gen(function* () {
        const { fs, write, request, shares, root, outside, path } = yield* harness;
        yield* write(path.join(root, "a.txt"), "one");
        yield* write(path.join(outside, "b.txt"), "two");
        const first = yield* shares.create({ path: root });
        const second = yield* shares.create({ path: outside });
        assert.notStrictEqual(first.urlPath, second.urlPath);
        assert.strictEqual((yield* request(GET_FILE(first.urlPath, "b.txt"))).status, 404);
        assert.strictEqual((yield* request(GET_FILE(second.urlPath, "a.txt"))).status, 404);
        assert.strictEqual((yield* request(GET_FILE(second.urlPath, "b.txt"))).status, 200);
        // Guessing, truncating or extending a token finds nothing, and says nothing about why.
        const token = tokenOf(first.urlPath);
        for (const wrong of [
          "",
          "x",
          token.slice(1),
          `${token}x`,
          token.toUpperCase(),
          "a".repeat(500),
        ]) {
          const response = yield* request(`/api/share/${wrong}/api/list?path=`);
          assert.strictEqual(response.status, 404, wrong);
          assert.strictEqual(
            yield* Effect.promise(() => response.text()),
            "This link is no longer available.",
          );
        }
        // Only the share routes exist here: the token is not a credential anywhere else.
        for (const other of [
          "/api/assets/" + token + "/a.txt",
          "/api/guest/session",
          "/ws",
          "/api/share",
        ]) {
          const response = yield* request(other, { headers: { authorization: `Bearer ${token}` } });
          assert.notStrictEqual(response.status, 200, other);
        }
        // Other methods do not reach the handler.
        const post = yield* request(GET_FILE(first.urlPath, "a.txt"), { method: "POST" });
        assert.notStrictEqual(post.status, 200);
        void fs;
      }),
    );

    it.effect("a revoked link stops working at once and stays revoked after a restart", () =>
      Effect.gen(function* () {
        const { write, request, shares, root, path } = yield* harness;
        yield* write(path.join(root, "a.txt"), "hello");
        const kept = yield* shares.create({ path: root });
        const revoked = yield* shares.create({ path: root });
        assert.strictEqual((yield* request(GET_FILE(revoked.urlPath, "a.txt"))).status, 200);
        yield* shares.revoke(revoked.share.id);
        for (const url of [
          revoked.urlPath,
          GET_FILE(revoked.urlPath, "a.txt"),
          GET_LIST(revoked.urlPath, "path="),
        ]) {
          assert.strictEqual((yield* request(url)).status, 404, url);
        }
        assert.strictEqual((yield* request(GET_FILE(kept.urlPath, "a.txt"))).status, 200);
        const listed = (yield* shares.list).map((share) => share.id);
        assert.isTrue(listed.includes(kept.share.id));
        assert.isFalse(listed.includes(revoked.share.id));
        const restarted = yield* Effect.provide(
          FolderShareService.FolderShareService,
          FolderShareService.layer,
        );
        assert.isTrue(Option.isNone(yield* restarted.open(tokenOf(revoked.urlPath))));
        assert.isTrue(Option.isSome(yield* restarted.open(tokenOf(kept.urlPath))));
        const missing = yield* shares.revoke(revoked.share.id).pipe(Effect.flip);
        assert.strictEqual(missing.reason, "unknown_share");
      }),
    );

    it.effect("never stores or lists a token", () =>
      Effect.gen(function* () {
        const { fs, shares, root, path } = yield* harness;
        const config = yield* ServerConfig.ServerConfig;
        const created = yield* shares.create({ path: root });
        const token = tokenOf(created.urlPath);
        const stored = yield* fs.readFileString(path.join(config.stateDir, "folder-shares.json"));
        assert.isFalse(stored.includes(token));
        assert.isFalse(JSON.stringify(yield* shares.list).includes(token));
        assert.isFalse(JSON.stringify(created.share).includes(token));
      }),
    );

    it.effect("refuses to share a missing path, a file, or the filesystem root", () =>
      Effect.gen(function* () {
        const { shares, root, path, write } = yield* harness;
        yield* write(path.join(root, "a.txt"), "x");
        assert.strictEqual(
          (yield* shares.create({ path: path.join(root, "missing") }).pipe(Effect.flip)).reason,
          "not_found",
        );
        assert.strictEqual(
          (yield* shares.create({ path: path.join(root, "a.txt") }).pipe(Effect.flip)).reason,
          "not_a_directory",
        );
        assert.strictEqual(
          (yield* shares.create({ path: path.parse(root).root }).pipe(Effect.flip)).reason,
          "not_a_directory",
        );
      }),
    );
  });

  it.layer(layerTest)("expiry", (it) => {
    it.effect("an expired link stops working, and a link without expiry does not", () =>
      Effect.gen(function* () {
        const { write, shares, root, path, share } = yield* harness;
        yield* write(path.join(root, "a.txt"), "hello");
        const short = yield* share(60_000);
        const forever = yield* share();
        const resolves = (urlPath: string) =>
          shares
            .resolve(tokenOf(urlPath), "a.txt")
            .pipe(Effect.map((resolved) => Option.isSome(resolved)));
        assert.isTrue(yield* resolves(short.urlPath));
        yield* TestClock.adjust("59 seconds");
        assert.isTrue(yield* resolves(short.urlPath));
        yield* TestClock.adjust("2 seconds");
        assert.isFalse(yield* resolves(short.urlPath));
        assert.isTrue(Option.isNone(yield* shares.open(tokenOf(short.urlPath))));
        assert.isTrue(yield* resolves(forever.urlPath));
      }),
    );
  });

  it.layer(layerTest, { excludeTestServices: true })("serving", (it) => {
    it.effect("answers range requests so video can stream and seek", () =>
      Effect.gen(function* () {
        const { write, request, share, root, path } = yield* harness;
        yield* write(path.join(root, "clip.mp4"), FILE_BYTES);
        const { urlPath } = yield* share();
        const url = GET_FILE(urlPath, "clip.mp4");

        const full = yield* request(url);
        assert.strictEqual(full.status, 200);
        assert.strictEqual(full.headers.get("accept-ranges"), "bytes");
        assert.strictEqual(full.headers.get("content-type"), "video/mp4");
        assert.strictEqual(full.headers.get("content-length"), "100");

        const middle = yield* request(url, { headers: { range: "bytes=10-19" } });
        assert.strictEqual(middle.status, 206);
        assert.strictEqual(middle.headers.get("content-range"), "bytes 10-19/100");
        assert.deepStrictEqual(
          [...new Uint8Array(yield* Effect.promise(() => middle.arrayBuffer()))],
          [10, 11, 12, 13, 14, 15, 16, 17, 18, 19],
        );

        const open = yield* request(url, { headers: { range: "bytes=95-" } });
        assert.strictEqual(open.headers.get("content-range"), "bytes 95-99/100");
        const tail = yield* request(url, { headers: { range: "bytes=-3" } });
        assert.strictEqual(tail.headers.get("content-range"), "bytes 97-99/100");
        const beyond = yield* request(url, { headers: { range: "bytes=500-600" } });
        assert.strictEqual(beyond.status, 416);

        const head = yield* request(url, { method: "HEAD" });
        assert.strictEqual(head.status, 200);
        assert.strictEqual(head.headers.get("content-length"), "100");
      }),
    );

    it.effect("never lets a shared file run as a page on the server's origin", () =>
      Effect.gen(function* () {
        const { write, request, share, root, path } = yield* harness;
        const page = "<script>alert(1)</script>";
        yield* write(path.join(root, "page.html"), page);
        yield* write(path.join(root, "image.svg"), `<svg onload="alert(1)"/>`);
        yield* write(path.join(root, "app.js"), "alert(1)");
        yield* write(path.join(root, "notes.txt"), "plain");
        yield* write(path.join(root, "data.bin"), "x");
        const { urlPath } = yield* share();

        for (const name of ["image.svg", "data.bin"]) {
          const response = yield* request(GET_FILE(urlPath, name));
          assert.strictEqual(
            response.headers.get("content-type"),
            "application/octet-stream",
            name,
          );
          assert.include(response.headers.get("content-disposition") ?? "", "attachment", name);
          assert.strictEqual(response.headers.get("x-content-type-options"), "nosniff");
        }
        // Source files show as text: relabelled, never parsed as a page.
        const html = yield* request(GET_FILE(urlPath, "page.html"));
        assert.include(html.headers.get("content-type") ?? "", "text/plain");
        assert.strictEqual(
          html.headers.get("content-security-policy"),
          "default-src 'none'; sandbox",
        );
        const script = yield* request(GET_FILE(urlPath, "app.js"));
        assert.include(script.headers.get("content-type") ?? "", "text/plain");
        const text = yield* request(GET_FILE(urlPath, "notes.txt"));
        assert.include(text.headers.get("content-type") ?? "", "text/plain");
        assert.strictEqual(
          text.headers.get("content-security-policy"),
          "default-src 'none'; sandbox",
        );
        assert.strictEqual(text.headers.get("cache-control"), "private, no-store");
        assert.strictEqual(text.headers.get("referrer-policy"), "no-referrer");
        const forced = yield* request(`${GET_FILE(urlPath, "notes.txt")}&download=1`);
        assert.include(forced.headers.get("content-disposition") ?? "", "attachment");
      }),
    );

    it.effect("serves a viewer page whose security policy matches the script it ships", () =>
      Effect.gen(function* () {
        const { request, share } = yield* harness;
        const { urlPath } = yield* share();
        const page = yield* request(urlPath);
        assert.strictEqual(page.status, 200);
        assert.strictEqual(yield* Effect.promise(() => page.text()), FOLDER_SHARE_PAGE_HTML);
        const policy = page.headers.get("content-security-policy") ?? "";
        assert.include(policy, "default-src 'none'");
        assert.notInclude(policy, "unsafe-inline");
        assert.notInclude(policy, "unsafe-eval");
        assert.strictEqual(page.headers.get("referrer-policy"), "no-referrer");
        assert.strictEqual(page.headers.get("x-frame-options"), "DENY");
        assert.strictEqual(policy, FOLDER_SHARE_PAGE_HEADERS["content-security-policy"]);
        // Without the trailing slash the page's relative URLs would resolve beside the token.
        const bare = yield* request(urlPath.slice(0, -1));
        assert.strictEqual(bare.status, 308);
        assert.strictEqual(
          new URL(bare.headers.get("location")!, "http://localhost").pathname,
          urlPath,
        );
      }),
    );

    it.effect("pages a folder, sorts it, and caps the page size", () =>
      Effect.gen(function* () {
        const { write, request, share, root, path } = yield* harness;
        for (let index = 0; index < 25; index++) {
          yield* write(
            path.join(root, `file-${String(index).padStart(2, "0")}.txt`),
            "x".repeat(index + 1),
          );
        }
        const { urlPath } = yield* share();
        const read = Effect.fn(function* (query: string) {
          const response = yield* request(GET_LIST(urlPath, query));
          const body = (yield* Effect.promise(() => response.json())) as { listing: FolderListing };
          return body.listing;
        });
        const first = yield* read("path=&limit=10");
        assert.strictEqual(first.entries.length, 10);
        assert.strictEqual(first.total, 26);
        assert.strictEqual(first.nextCursor, 10);
        const second = yield* read("path=&limit=10&cursor=10");
        assert.strictEqual(second.nextCursor, 20);
        const third = yield* read("path=&limit=10&cursor=20");
        assert.strictEqual(third.entries.length, 6);
        assert.strictEqual(third.nextCursor, null);
        const bySize = yield* read("path=&sort=size&dir=desc&limit=3");
        assert.deepStrictEqual(
          bySize.entries.map((entry) => entry.name),
          ["file-24.txt", "file-23.txt", "file-22.txt"],
        );
        for (const bad of ["limit=0", "limit=100000", "cursor=-1", "cursor=x", "limit=1.5"]) {
          assert.strictEqual((yield* request(GET_LIST(urlPath, `path=&${bad}`))).status, 400, bad);
        }
      }),
    );

    it.effect("lists a huge folder by name without statting every entry", () =>
      Effect.gen(function* () {
        const { fs, request, share, root, path } = yield* harness;
        const count = FOLDER_LIST_FULL_SORT_LIMIT + 50;
        yield* Effect.forEach(
          Array.from({ length: count }, (_, index) => `f${String(index).padStart(5, "0")}`),
          (name) => fs.writeFileString(path.join(root, "sub", name), ""),
          { concurrency: 64 },
        );
        const { urlPath } = yield* share();
        const response = yield* request(GET_LIST(urlPath, "path=sub&sort=size&limit=5"));
        const { listing } = (yield* Effect.promise(() => response.json())) as {
          listing: FolderListing;
        };
        assert.strictEqual(listing.sort, "name");
        assert.strictEqual(listing.total, count);
        assert.strictEqual(listing.nextCursor, 5);
        assert.deepStrictEqual(
          listing.entries.map((entry) => entry.name),
          ["f00000", "f00001", "f00002", "f00003", "f00004"],
        );
      }),
    );
  });

  it.layer(layerTest, { excludeTestServices: true })("owner browsing", (it) => {
    it.effect(
      "lists any folder with sizes and dates, and shows hidden entries only when asked",
      () =>
        Effect.gen(function* () {
          const { shares, write, root, path } = yield* harness;
          yield* write(path.join(root, "a.txt"), "12345");
          yield* write(path.join(root, ".hidden"), "x");
          const plain = yield* shares.browse({ path: root });
          assert.strictEqual(plain.path, root);
          assert.strictEqual(plain.parentPath, path.dirname(root));
          const a = plain.listing.entries.find((entry) => entry.name === "a.txt");
          assert.strictEqual(a?.size, 5);
          assert.isAbove(a?.modifiedAt ?? 0, 0);
          assert.isFalse(plain.listing.entries.some((entry) => entry.name === ".hidden"));
          const withHidden = yield* shares.browse({ path: root, showHidden: true });
          assert.isTrue(withHidden.listing.entries.some((entry) => entry.name === ".hidden"));
          assert.strictEqual(
            (yield* shares.browse({ path: path.join(root, "a.txt") }).pipe(Effect.flip)).reason,
            "not_a_directory",
          );
          assert.strictEqual(
            (yield* shares.browse({ path: path.join(root, "nope") }).pipe(Effect.flip)).reason,
            "not_found",
          );
        }),
    );
  });
});
