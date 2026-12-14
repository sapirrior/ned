import { Database } from "bun:sqlite";
import { resolveHomeDir } from "../constants/index.ts";

export type HistoryRole = "user" | "assistant" | "tool_call" | "tool_result";
export type HistorySource = "turn" | "tool_context" | "task" | "worker";

export interface HistoryEntryInput {
  readonly role: HistoryRole;
  readonly content: string;
  readonly messageRef?: string | null;
  readonly source?: HistorySource;
}

export interface HistoryMessage {
  readonly id: number;
  readonly role: HistoryRole;
  readonly content: string;
  readonly message_ref: string | null;
  readonly source: HistorySource;
  readonly created_at: string;
}

export interface HistorySearchResult extends HistoryMessage {
  readonly snippet: string;
}

export interface HistoryReadOptions {
  readonly startId?: number;
  readonly endId?: number;
  readonly aroundId?: number;
  readonly limit?: number;
}

export interface HistoryQueryOptions {
  readonly roles?: readonly HistoryRole[];
  readonly beforeId?: number;
  readonly afterId?: number;
  readonly query?: string;
  readonly limit?: number;
}

export interface HistoryQueryResult {
  readonly messages: readonly HistoryMessage[];
  readonly hasMore: boolean;
}

export interface HistoryStoreOptions {
  readonly homeDir?: string;
  readonly dbPath?: string;
}

export function resolveHistoryDbPath(homeDir: string): string {
  const base = homeDir.replace(/\/+$/, "");
  return `${base}/history.db`;
}

function sanitizeFtsQuery(raw: string): string {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/["*^():]/g, "").trim())
    .filter((t) => t.length > 0);
  return tokens.map((t) => `"${t}"`).join(" ");
}

export class HistoryStore {
  private readonly db: Database;

  constructor(dbPath: string) {
    this.db = new Database(dbPath, { create: true });
    this.db.run("PRAGMA journal_mode = WAL;");
    this.db.run("PRAGMA synchronous = NORMAL;");
    this.initSchema();
  }

  private initSchema(): void {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        role TEXT NOT NULL CHECK(role IN ('user', 'assistant', 'tool_call', 'tool_result')),
        content TEXT NOT NULL,
        message_ref TEXT,
        source TEXT NOT NULL DEFAULT 'turn' CHECK(source IN ('turn', 'tool_context', 'task', 'worker')),
        created_at TEXT NOT NULL
      );
    `);

    this.db.run(`
      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        content,
        content='messages',
        content_rowid='id'
      );
    `);

    this.db.run(`
      CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
        INSERT INTO messages_fts(rowid, content) VALUES (new.id, new.content);
      END;
    `);

    this.db.run(`
      CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.id, old.content);
      END;
    `);

    this.db.run(`
      CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.id, old.content);
        INSERT INTO messages_fts(rowid, content) VALUES (new.id, new.content);
      END;
    `);

    this.db.run(`
      CREATE TABLE IF NOT EXISTS history_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
  }

  getAuthResetMinId(): number {
    const row = this.db
      .query<{ value: string }, []>(
        "SELECT value FROM history_meta WHERE key = 'auth_reset_min_id';",
      )
      .get();
    if (!row) return 0;
    const parsed = Number.parseInt(row.value, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }

  markAuthResetBoundary(): number {
    const tx = this.db.transaction(() => {
      const row = this.db
        .query<{ max_id: number }, []>(
          "SELECT COALESCE(MAX(id), 0) AS max_id FROM messages;",
        )
        .get();
      const maxId = row?.max_id ?? 0;
      this.db
        .query<unknown, [string]>(
          `
          INSERT INTO history_meta (key, value)
          VALUES ('auth_reset_min_id', ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value;
        `,
        )
        .run(String(maxId));
      return maxId;
    });
    return tx();
  }

  appendMessage(
    role: HistoryRole,
    content: string,
    messageRef: string | null = null,
    source: HistorySource = "turn",
  ): HistoryMessage {
    const createdAt = new Date().toISOString();
    const stmt = this.db.query<
      { id: number },
      [HistoryRole, string, string | null, HistorySource, string]
    >(
      "INSERT INTO messages (role, content, message_ref, source, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id;",
    );
    const row = stmt.get(role, content, messageRef, source, createdAt);
    if (!row) {
      throw new Error("Failed to insert message into history.db");
    }
    return {
      id: row.id,
      role,
      content,
      message_ref: messageRef,
      source,
      created_at: createdAt,
    };
  }

  appendEntries(
    entries: readonly HistoryEntryInput[],
  ): readonly HistoryMessage[] {
    if (entries.length === 0) return [];
    const tx = this.db.transaction(() => {
      const saved: HistoryMessage[] = [];
      for (const entry of entries) {
        saved.push(
          this.appendMessage(
            entry.role,
            entry.content,
            entry.messageRef ?? null,
            entry.source ?? "turn",
          ),
        );
      }
      return saved;
    });
    return tx();
  }

  appendExchange(
    userContent: string,
    assistantContent: string,
  ): { readonly user: HistoryMessage; readonly assistant: HistoryMessage } {
    const [user, assistant] = this.appendEntries([
      { role: "user", content: userContent },
      { role: "assistant", content: assistantContent },
    ]);
    return { user: user!, assistant: assistant! };
  }

  count(): number {
    const row = this.db
      .query<{ total: number }, []>("SELECT COUNT(*) AS total FROM messages;")
      .get();
    return row?.total ?? 0;
  }

  search(query: string, limit = 10): readonly HistorySearchResult[] {
    const safeLimit = Math.max(1, Math.min(50, Math.trunc(limit)));
    const ftsQuery = sanitizeFtsQuery(query);

    if (ftsQuery) {
      const stmt = this.db.query<HistorySearchResult, [string, number]>(`
        SELECT
          m.id,
          m.role,
          m.content,
          m.message_ref,
          m.source,
          m.created_at,
          snippet(messages_fts, 0, '[', ']', '...', 16) AS snippet
        FROM messages_fts
        JOIN messages m ON m.id = messages_fts.rowid
        WHERE messages_fts MATCH ?
        ORDER BY m.id DESC
        LIMIT ?;
      `);
      return stmt.all(ftsQuery, safeLimit);
    }

    const trimmed = query.trim();
    if (!trimmed) return [];

    const likeStmt = this.db.query<HistoryMessage, [string, number]>(`
      SELECT id, role, content, message_ref, source, created_at
      FROM messages
      WHERE content LIKE ?
      ORDER BY id DESC
      LIMIT ?;
    `);
    return likeStmt.all(`%${trimmed}%`, safeLimit).map((row) => ({
      ...row,
      snippet: row.content.slice(0, 160),
    }));
  }

  readRange(options: HistoryReadOptions = {}): readonly HistoryMessage[] {
    const safeLimit = Math.max(
      1,
      Math.min(100, Math.trunc(options.limit ?? 20)),
    );

    if (options.aroundId !== undefined) {
      const half = Math.floor(safeLimit / 2);
      const start = Math.max(1, Math.trunc(options.aroundId) - half);
      const end = Math.trunc(options.aroundId) + half;
      return this.db
        .query<HistoryMessage, [number, number, number]>(
          `
          SELECT id, role, content, message_ref, source, created_at
          FROM messages
          WHERE id BETWEEN ? AND ?
          ORDER BY id ASC
          LIMIT ?;
        `,
        )
        .all(start, end, safeLimit);
    }

    if (options.startId !== undefined || options.endId !== undefined) {
      const start = Math.max(1, Math.trunc(options.startId ?? 1));
      const end = Math.trunc(options.endId ?? Number.MAX_SAFE_INTEGER);
      return this.db
        .query<HistoryMessage, [number, number, number]>(
          `
          SELECT id, role, content, message_ref, source, created_at
          FROM messages
          WHERE id BETWEEN ? AND ?
          ORDER BY id ASC
          LIMIT ?;
        `,
        )
        .all(start, end, safeLimit);
    }

    const rows = this.db
      .query<HistoryMessage, [number]>(
        `
        SELECT id, role, content, message_ref, source, created_at
        FROM messages
        ORDER BY id DESC
        LIMIT ?;
      `,
      )
      .all(safeLimit);
    return rows.reverse();
  }

  /**
   * Cursor-paginated and FTS5-searchable history read for API clients.
   * Always returns messages in ascending chronological (`id ASC`) order.
   */
  queryHistory(options: HistoryQueryOptions = {}): HistoryQueryResult {
    const safeLimit = Math.max(
      1,
      Math.min(100, Math.trunc(options.limit ?? 50)),
    );
    const roles: readonly HistoryRole[] =
      options.roles && options.roles.length > 0
        ? options.roles
        : ["user", "assistant"];
    const rolePlaceholders = roles.map(() => "?").join(", ");
    const fetchLimit = safeLimit + 1;

    const trimmedQuery = options.query?.trim();
    if (trimmedQuery) {
      const ftsQuery = sanitizeFtsQuery(trimmedQuery);
      const rows = ftsQuery
        ? this.db
            .query<HistoryMessage, [...HistoryRole[], string, number]>(
              `
              SELECT m.id, m.role, m.content, m.message_ref, m.source, m.created_at
              FROM messages_fts
              JOIN messages m ON m.id = messages_fts.rowid
              WHERE m.role IN (${rolePlaceholders}) AND messages_fts MATCH ?
              ORDER BY m.id DESC
              LIMIT ?;
            `,
            )
            .all(...roles, ftsQuery, fetchLimit)
        : this.db
            .query<HistoryMessage, [...HistoryRole[], string, number]>(
              `
              SELECT id, role, content, message_ref, source, created_at
              FROM messages
              WHERE role IN (${rolePlaceholders}) AND content LIKE ?
              ORDER BY id DESC
              LIMIT ?;
            `,
            )
            .all(...roles, `%${trimmedQuery}%`, fetchLimit);
      const hasMore = rows.length > safeLimit;
      const sliced = hasMore ? rows.slice(0, safeLimit) : rows;
      return { messages: sliced.reverse(), hasMore };
    }

    if (options.afterId !== undefined) {
      const afterId = Math.max(0, Math.trunc(options.afterId));
      const rows = this.db
        .query<HistoryMessage, [...HistoryRole[], number, number]>(
          `
          SELECT id, role, content, message_ref, source, created_at
          FROM messages
          WHERE role IN (${rolePlaceholders}) AND id > ?
          ORDER BY id ASC
          LIMIT ?;
        `,
        )
        .all(...roles, afterId, fetchLimit);
      const hasMore = rows.length > safeLimit;
      const sliced = hasMore ? rows.slice(0, safeLimit) : rows;
      return { messages: sliced, hasMore };
    }

    if (options.beforeId !== undefined) {
      const beforeId = Math.max(1, Math.trunc(options.beforeId));
      const rows = this.db
        .query<HistoryMessage, [...HistoryRole[], number, number]>(
          `
          SELECT id, role, content, message_ref, source, created_at
          FROM messages
          WHERE role IN (${rolePlaceholders}) AND id < ?
          ORDER BY id DESC
          LIMIT ?;
        `,
        )
        .all(...roles, beforeId, fetchLimit);
      const hasMore = rows.length > safeLimit;
      const sliced = hasMore ? rows.slice(0, safeLimit) : rows;
      return { messages: sliced.reverse(), hasMore };
    }

    const rows = this.db
      .query<HistoryMessage, [...HistoryRole[], number]>(
        `
        SELECT id, role, content, message_ref, source, created_at
        FROM messages
        WHERE role IN (${rolePlaceholders})
        ORDER BY id DESC
        LIMIT ?;
      `,
      )
      .all(...roles, fetchLimit);
    const hasMore = rows.length > safeLimit;
    const sliced = hasMore ? rows.slice(0, safeLimit) : rows;
    return { messages: sliced.reverse(), hasMore };
  }

  close(): void {
    this.db.close();
  }
}

export async function createHistoryStore(
  options: HistoryStoreOptions = {},
): Promise<HistoryStore> {
  const dbPath =
    options.dbPath ?? resolveHistoryDbPath(options.homeDir ?? resolveHomeDir());

  if (!(await Bun.file(dbPath).exists())) {
    await Bun.write(dbPath, "");
  }

  return new HistoryStore(dbPath);
}
