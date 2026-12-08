import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import StripStoredToolOutputImageBytes from "./133_StripStoredToolOutputImageBytes.ts";

const layer = it.layer(NodeSqliteClient.layer({ filename: ":memory:" }));
const updatedAt = "2026-10-06T00:00:00.000Z";
const PNG_BASE64 = Buffer.alloc(3_000, 7).toString("base64");

function toolPayload(id: string) {
  return {
    id,
    threadId: "thread-1",
    runId: null,
    nodeId: "node-1",
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    startedAt: updatedAt,
    completedAt: updatedAt,
    updatedAt,
    type: "dynamic_tool",
    toolName: "Read",
    input: { file_path: "/tmp/shot.png" },
    output: { type: "image", file: { base64: PNG_BASE64, type: "image/png" } },
  };
}

layer("133_StripStoredToolOutputImageBytes", (it) => {
  it.effect("strips every stored image across pages inserted out of id order", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 170 });
      // More than one 200-row page, with ids descending so rowid order is the reverse of id order.
      const count = 450;
      for (let index = count; index > 0; index -= 1) {
        const id = `item-${String(index).padStart(4, "0")}`;
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${id}, 'thread-1', ${index}, 'dynamic_tool', 'completed', ${updatedAt},
            ${JSON.stringify(toolPayload(id))}
          )
        `;
      }

      yield* runMigrations({ toMigrationInclusive: 171 });

      const [remaining] = yield* sql<{ readonly total: number; readonly withBytes: number }>`
        SELECT COUNT(*) AS total, SUM(instr(payload_json, ${PNG_BASE64}) > 0) AS withBytes
        FROM orchestration_v2_projection_turn_items
      `;
      assert.deepStrictEqual(remaining, { total: count, withBytes: 0 });
    }),
  );
});

// Fork (1.67.91) checks: migration 171 must keep everything a client can still show.
const PDF_BASE64 = Buffer.alloc(3_000, 9).toString("base64");

function itemRow(id: string, payload: Record<string, unknown>) {
  return { ...toolPayload(id), ...payload, id };
}

it.effect(
  "keeps served screenshots, non-image blobs and non-tool events, and reruns as a no-op",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 170 });
      const rows: Record<string, Record<string, unknown>> = {
        // An MCP screenshot the tool-output-image asset serves: no viewedImagePath, one image block.
        screenshot: itemRow("screenshot", {
          toolName: "mcp__t3-code__device_screenshot",
          input: {},
          output: {
            content: [
              { type: "text", text: '{"device":"emulator-5554"}' },
              { type: "image", data: PNG_BASE64, mimeType: "image/png" },
            ],
            structuredContent: { device: "emulator-5554", screenshot: { mimeType: "image/png" } },
          },
        }),
        // A PDF resource blob in a row that mentions an image: not an image body.
        pdf: itemRow("pdf", {
          toolName: "mcp__docs__fetch",
          title: "image report",
          input: {},
          output: {
            content: [
              {
                type: "resource",
                resource: { uri: "file:///r.pdf", mimeType: "application/pdf", blob: PDF_BASE64 },
              },
            ],
          },
        }),
        // A Read that previews its file: its bytes go.
        viewed: itemRow("viewed", { viewedImagePath: "/repo/shot.png" }),
      };
      for (const [id, payload] of Object.entries(rows)) {
        yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json
        ) VALUES (
          ${id}, 'thread-1', 1, 'dynamic_tool', 'completed', ${updatedAt}, ${JSON.stringify(payload)}
        )
      `;
      }
      // A thread event that is not a dynamic_tool item keeps its body even when it looks like an image.
      const message = {
        id: "message-1",
        type: "agent_message",
        text: "image",
        image: { type: "image", data: PNG_BASE64, mimeType: "image/png" },
      };
      for (const [eventId, payload] of [
        ["event-screenshot", rows.screenshot],
        ["event-message", message],
      ] as const) {
        yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json,
          application_event_version
        ) VALUES (
          ${eventId}, 'thread', 'thread-1', ${eventId === "event-message" ? 1 : 0},
          'turn-item.updated', ${updatedAt}, NULL, NULL, NULL, 'provider',
          ${JSON.stringify(payload)}, '{}', 2
        )
      `;
      }

      yield* runMigrations({ toMigrationInclusive: 171 });

      const payloads = sql<{ readonly id: string; readonly payload_json: string }>`
      SELECT turn_item_id AS id, payload_json FROM orchestration_v2_projection_turn_items
      UNION ALL
      SELECT event_id AS id, payload_json FROM orchestration_events
      ORDER BY id
    `;
      const after = Object.fromEntries(
        (yield* payloads).map((row) => [row.id, JSON.parse(row.payload_json)]),
      );
      assert.deepStrictEqual(after.screenshot, rows.screenshot);
      assert.deepStrictEqual(after["event-screenshot"], rows.screenshot);
      assert.deepStrictEqual(after.pdf, rows.pdf);
      assert.deepStrictEqual(after["event-message"], message);
      assert.deepStrictEqual(after.viewed.output, {
        type: "image",
        file: { type: "image/png", sizeBytes: 3_000 },
      });

      // A second pass (a resumed or repeated run) changes nothing.
      const before = yield* payloads;
      yield* StripStoredToolOutputImageBytes;
      assert.deepStrictEqual(yield* payloads, before);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
