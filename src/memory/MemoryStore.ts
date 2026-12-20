import { Database } from "bun:sqlite";
import { resolveHomeDir } from "../constants/index.ts";

export type MemoryRole = "user" | "assistant" | "tool_call" | "tool_result";
export type MemorySource = "turn" | "tool_context";

export interface MemoryEntryInput {
  readonly role: MemoryRole;
  readonly content: string;
  readonly messageRef?: string | null;
  readonly source?: MemorySource;
}

export interface MemoryMessage {
  readonly id: number;
  readonly role: MemoryRole;
  readonly content: string;
  readonly message_ref: string | null;
  readonly source: MemorySource;
  readonly created_at: string;
}

export interface MemorySearchResult extends MemoryMessage {
  readonly snippet: string;
}

export interface MemoryReadOptions {
  readonly startId?: number;
  readonly endId?: number;
  readonly aroundId?: number;
  readonly limit?: number;
}

export interface MemoryQueryOptions {
  readonly roles?: readonly MemoryRole[];
  readonly beforeId?: number;
  readonly afterId?: number;
  readonly query?: string;
  readonly limit?: number;
}

export interface MemoryQueryResult {
  readonly messages: readonly MemoryMessage[];
  readonly hasMore: boolean;
}

export interface MemoryStoreOptions {
  readonly homeDir?: string;
  readonly dbPath?: string;
}

export function resolveMemoryDbPath(homeDir: string): string {
  const base = homeDir.replace(/\/+$/, "");
  return `${base}/memory.db`;
}

function sanitizeFtsQuery(raw: string): string {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/["*^():]/g, "").trim())
    .filter((t) => t.length > 0);
  return tokens.map((t) => `"${t}"`).join(" ");
}

/**
 * SQLite + FTS5 persistent store for conversation memory (`memory.db`).
 */
export class MemoryStore {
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
        source TEXT NOT NULL DEFAULT 'turn' CHECK(source IN ('turn', 'tool_context')),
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
      CREATE TABLE IF NOT EXISTS memory_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
  }

  getAuthResetMinId(): number {
    const row = this.db
      .query<{ value: string }, []>(
        "SELECT value FROM memory_meta WHERE key = 'auth_reset_min_id';",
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
          INSERT INTO memory_meta (key, value)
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
    role: MemoryRole,
    content: string,
    messageRef: string | null = null,
    source: MemorySource = "turn",
  ): MemoryMessage {
    const createdAt = new Date().toISOString();
    const stmt = this.db.query<
      { id: number },
      [MemoryRole, string, string | null, MemorySource, string]
    >(
      "INSERT INTO messages (role, content, message_ref, source, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id;",
    );
    const row = stmt.get(role, content, messageRef, source, createdAt);
    if (!row) {
      throw new Error("Failed to insert message into memory.db");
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
    entries: readonly MemoryEntryInput[],
  ): readonly MemoryMessage[] {
    if (entries.length === 0) return [];
    const tx = this.db.transaction(() => {
      const saved: MemoryMessage[] = [];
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
  ): { readonly user: MemoryMessage; readonly assistant: MemoryMessage } {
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

  search(query: string, limit = 10): readonly MemorySearchResult[] {
    const safeLimit = Math.max(1, Math.min(50, Math.trunc(limit)));
    const ftsQuery = sanitizeFtsQuery(query);

    if (ftsQuery) {
      const stmt = this.db.query<MemorySearchResult, [string, number]>(`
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

    const likeStmt = this.db.query<MemoryMessage, [string, number]>(`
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

  readRange(options: MemoryReadOptions = {}): readonly MemoryMessage[] {
    const safeLimit = Math.max(
      1,
      Math.min(100, Math.trunc(options.limit ?? 20)),
    );

    if (options.aroundId !== undefined) {
      const half = Math.floor(safeLimit / 2);
      const start = Math.max(1, Math.trunc(options.aroundId) - half);
      const end = Math.trunc(options.aroundId) + half;
      return this.db
        .query<MemoryMessage, [number, number, number]>(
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
        .query<MemoryMessage, [number, number, number]>(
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
      .query<MemoryMessage, [number]>(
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
   * Cursor-paginated and FTS5-searchable memory read for API clients.
   * Always returns messages in ascending chronological (`id ASC`) order.
   */
  queryMemory(options: MemoryQueryOptions = {}): MemoryQueryResult {
    const safeLimit = Math.max(
      1,
      Math.min(100, Math.trunc(options.limit ?? 50)),
    );
    const roles: readonly MemoryRole[] =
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
            .query<MemoryMessage, [...MemoryRole[], string, number]>(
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
            .query<MemoryMessage, [...MemoryRole[], string, number]>(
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
        .query<MemoryMessage, [...MemoryRole[], number, number]>(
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
        .query<MemoryMessage, [...MemoryRole[], number, number]>(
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
      .query<MemoryMessage, [...MemoryRole[], number]>(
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

export async function createMemoryStore(
  options: MemoryStoreOptions = {},
): Promise<MemoryStore> {
  const dbPath =
    options.dbPath ?? resolveMemoryDbPath(options.homeDir ?? resolveHomeDir());

  if (!(await Bun.file(dbPath).exists())) {
    await Bun.write(dbPath, "");
  }

  return new MemoryStore(dbPath);
}
