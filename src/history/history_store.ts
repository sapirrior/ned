import { Database } from "bun:sqlite";
import { default_home_dir } from "../constants/index.ts";

export type history_role = "user" | "assistant" | "tool_call" | "tool_result";

export interface history_entry_input {
  readonly role: history_role;
  readonly content: string;
  readonly discord_message_id?: string | null;
}

export interface history_message {
  readonly id: number;
  readonly role: history_role;
  readonly content: string;
  readonly discord_message_id: string | null;
  readonly created_at: string;
}

export interface history_search_result extends history_message {
  readonly snippet: string;
}

export interface history_read_options {
  readonly start_id?: number;
  readonly end_id?: number;
  readonly around_id?: number;
  readonly limit?: number;
}

export interface history_store_options {
  readonly home_dir?: string;
  readonly db_path?: string;
}

export function resolve_history_db_path(home_dir: string): string {
  const base = home_dir.replace(/\/+$/, "");
  return `${base}/history.db`;
}

function sanitize_fts_query(raw: string): string {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/["*^():]/g, "").trim())
    .filter((t) => t.length > 0);
  return tokens.map((t) => `"${t}"`).join(" ");
}

export class history_store {
  private readonly db: Database;

  constructor(db_path: string) {
    this.db = new Database(db_path, { create: true });
    this.db.run("PRAGMA journal_mode = WAL;");
    this.db.run("PRAGMA synchronous = NORMAL;");
    this.init_schema();
  }

  private init_schema(): void {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        role TEXT NOT NULL CHECK(role IN ('user', 'assistant', 'tool_call', 'tool_result')),
        content TEXT NOT NULL,
        discord_message_id TEXT,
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
  }

  append_message(
    role: history_role,
    content: string,
    discord_message_id: string | null = null,
  ): history_message {
    const created_at = new Date().toISOString();
    const stmt = this.db.prepare<
      { id: number },
      [history_role, string, string | null, string]
    >(
      "INSERT INTO messages (role, content, discord_message_id, created_at) VALUES (?, ?, ?, ?) RETURNING id;",
    );
    const row = stmt.get(role, content, discord_message_id, created_at);
    if (!row) {
      throw new Error("Failed to insert message into history.db");
    }
    return {
      id: row.id,
      role,
      content,
      discord_message_id,
      created_at,
    };
  }

  append_entries(
    entries: readonly history_entry_input[],
  ): readonly history_message[] {
    if (entries.length === 0) return [];
    const tx = this.db.transaction(() => {
      const saved: history_message[] = [];
      for (const entry of entries) {
        saved.push(
          this.append_message(
            entry.role,
            entry.content,
            entry.discord_message_id ?? null,
          ),
        );
      }
      return saved;
    });
    return tx();
  }

  append_exchange(
    user_content: string,
    assistant_content: string,
  ): { readonly user: history_message; readonly assistant: history_message } {
    const [user, assistant] = this.append_entries([
      { role: "user", content: user_content },
      { role: "assistant", content: assistant_content },
    ]);
    return { user: user!, assistant: assistant! };
  }

  count(): number {
    const row = this.db
      .prepare<{ total: number }, []>("SELECT COUNT(*) AS total FROM messages;")
      .get();
    return row?.total ?? 0;
  }

  search(query: string, limit = 10): readonly history_search_result[] {
    const safe_limit = Math.max(1, Math.min(50, Math.trunc(limit)));
    const fts_query = sanitize_fts_query(query);

    if (fts_query) {
      const stmt = this.db.prepare<history_search_result, [string, number]>(`
        SELECT
          m.id,
          m.role,
          m.content,
          m.discord_message_id,
          m.created_at,
          snippet(messages_fts, 0, '[', ']', '...', 16) AS snippet
        FROM messages_fts
        JOIN messages m ON m.id = messages_fts.rowid
        WHERE messages_fts MATCH ?
        ORDER BY m.id DESC
        LIMIT ?;
      `);
      return stmt.all(fts_query, safe_limit);
    }

    const trimmed = query.trim();
    if (!trimmed) return [];

    const like_stmt = this.db.prepare<history_message, [string, number]>(`
      SELECT id, role, content, discord_message_id, created_at
      FROM messages
      WHERE content LIKE ?
      ORDER BY id DESC
      LIMIT ?;
    `);
    return like_stmt.all(`%${trimmed}%`, safe_limit).map((row) => ({
      ...row,
      snippet: row.content.slice(0, 160),
    }));
  }

  read_range(options: history_read_options = {}): readonly history_message[] {
    const safe_limit = Math.max(
      1,
      Math.min(100, Math.trunc(options.limit ?? 20)),
    );

    if (options.around_id !== undefined) {
      const half = Math.floor(safe_limit / 2);
      const start = Math.max(1, Math.trunc(options.around_id) - half);
      const end = Math.trunc(options.around_id) + half;
      return this.db
        .prepare<history_message, [number, number, number]>(
          `
          SELECT id, role, content, discord_message_id, created_at
          FROM messages
          WHERE id BETWEEN ? AND ?
          ORDER BY id ASC
          LIMIT ?;
        `,
        )
        .all(start, end, safe_limit);
    }

    if (options.start_id !== undefined || options.end_id !== undefined) {
      const start = Math.max(1, Math.trunc(options.start_id ?? 1));
      const end = Math.trunc(options.end_id ?? Number.MAX_SAFE_INTEGER);
      return this.db
        .prepare<history_message, [number, number, number]>(
          `
          SELECT id, role, content, discord_message_id, created_at
          FROM messages
          WHERE id BETWEEN ? AND ?
          ORDER BY id ASC
          LIMIT ?;
        `,
        )
        .all(start, end, safe_limit);
    }

    const rows = this.db
      .prepare<history_message, [number]>(
        `
        SELECT id, role, content, discord_message_id, created_at
        FROM messages
        ORDER BY id DESC
        LIMIT ?;
      `,
      )
      .all(safe_limit);
    return rows.reverse();
  }

  close(): void {
    this.db.close();
  }
}

export async function create_history_store(
  options: history_store_options = {},
): Promise<history_store> {
  const db_path =
    options.db_path ??
    resolve_history_db_path(options.home_dir ?? default_home_dir);

  if (!(await Bun.file(db_path).exists())) {
    await Bun.write(db_path, "");
  }

  return new history_store(db_path);
}
