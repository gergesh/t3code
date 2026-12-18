import * as Context from "effect/Context";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import {
  MediaComment,
  MediaCommentRegion,
  type MediaCommentsDeleteInput,
  type MediaCommentsListInput,
  type MediaCommentsMarkSentInput,
  type MediaCommentsSaveInput,
} from "@t3tools/contracts/mediaLibrary";

import {
  PersistenceDecodeError,
  PersistenceSqlError,
  type MediaCommentRepositoryError,
} from "./Errors.ts";

const MAX_COMMENTS_PER_FILE = 500;

const MediaCommentRow = Schema.Struct({
  id: MediaComment.fields.id,
  projectId: MediaComment.fields.projectId,
  path: MediaComment.fields.path,
  fingerprint: Schema.String,
  startMs: Schema.Number,
  endMs: Schema.NullOr(Schema.Number),
  regionJson: Schema.NullOr(Schema.String),
  text: Schema.String,
  createdAt: Schema.String,
  sentAt: Schema.NullOr(Schema.String),
});

const decodeRegion = Schema.decodeUnknownSync(Schema.fromJsonString(MediaCommentRegion));

export class MediaCommentRepository extends Context.Service<
  MediaCommentRepository,
  {
    readonly list: (
      input: MediaCommentsListInput,
    ) => Effect.Effect<ReadonlyArray<MediaComment>, MediaCommentRepositoryError>;
    /** Creates the comment, or replaces its time, region and text and keeps its first timestamp. */
    readonly save: (
      input: MediaCommentsSaveInput & { readonly createdAt: string },
    ) => Effect.Effect<void, MediaCommentRepositoryError>;
    readonly delete: (
      input: MediaCommentsDeleteInput,
    ) => Effect.Effect<void, MediaCommentRepositoryError>;
    readonly markSent: (
      input: MediaCommentsMarkSentInput & { readonly sentAt: string },
    ) => Effect.Effect<void, MediaCommentRepositoryError>;
  }
>()("t3/persistence/MediaComments/MediaCommentRepository") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const listRows = SqlSchema.findAll({
    Request: Schema.Struct({ projectId: Schema.String, path: Schema.String }),
    Result: MediaCommentRow,
    execute: ({ projectId, path }) =>
      sql`
        SELECT
          id AS "id",
          project_id AS "projectId",
          path AS "path",
          fingerprint AS "fingerprint",
          start_ms AS "startMs",
          end_ms AS "endMs",
          region_json AS "regionJson",
          text AS "text",
          created_at AS "createdAt",
          sent_at AS "sentAt"
        FROM media_comments
        WHERE project_id = ${projectId} AND path = ${path}
        ORDER BY start_ms, created_at
        LIMIT ${MAX_COMMENTS_PER_FILE}
      `,
  });

  const sqlError = (operation: string) => (cause: unknown) =>
    new PersistenceSqlError({ operation, cause });

  return MediaCommentRepository.of({
    list: Effect.fn("MediaCommentRepository.list")(function* (input) {
      const rows = yield* listRows(input).pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError((cause) =>
          Schema.isSchemaError(cause)
            ? PersistenceDecodeError.fromSchemaError("MediaComment", cause)
            : new PersistenceSqlError({ operation: "listMediaComments", cause }),
        ),
      );
      return rows.map((row): MediaComment => ({
        id: row.id,
        projectId: row.projectId,
        path: row.path,
        fingerprint: row.fingerprint,
        startMs: row.startMs,
        endMs: row.endMs,
        region: row.regionJson === null ? null : decodeRegion(row.regionJson),
        text: row.text,
        createdAt: row.createdAt as MediaComment["createdAt"],
        sentAt: row.sentAt as MediaComment["sentAt"],
      }));
    }),

    save: Effect.fn("MediaCommentRepository.save")(function (input) {
      const regionJson = input.region === null ? null : JSON.stringify(input.region);
      return sql`
        INSERT INTO media_comments (
          project_id, id, path, fingerprint, start_ms, end_ms, region_json, text, created_at
        )
        VALUES (
          ${input.projectId}, ${input.id}, ${input.path}, ${input.fingerprint}, ${input.startMs},
          ${input.endMs}, ${regionJson}, ${input.text}, ${input.createdAt}
        )
        ON CONFLICT (project_id, id) DO UPDATE SET
          start_ms = excluded.start_ms,
          end_ms = excluded.end_ms,
          region_json = excluded.region_json,
          text = excluded.text,
          sent_at = NULL
      `.pipe(Effect.asVoid, Effect.mapError(sqlError("saveMediaComment")));
    }),

    delete: Effect.fn("MediaCommentRepository.delete")(function (input) {
      return sql`
        DELETE FROM media_comments
        WHERE project_id = ${input.projectId} AND path = ${input.path} AND id = ${input.id}
      `.pipe(Effect.asVoid, Effect.mapError(sqlError("deleteMediaComment")));
    }),

    markSent: Effect.fn("MediaCommentRepository.markSent")(function (input) {
      return sql
        .withTransaction(
          Effect.forEach(
            input.ids,
            (id) =>
              sql`
                UPDATE media_comments SET sent_at = ${input.sentAt}
                WHERE project_id = ${input.projectId} AND path = ${input.path} AND id = ${id}
              `,
            { discard: true },
          ),
        )
        .pipe(Effect.mapError(sqlError("markMediaCommentsSent")));
    }),
  });
});

export const layer = Layer.effect(MediaCommentRepository, make);
