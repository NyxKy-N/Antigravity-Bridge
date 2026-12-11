import { spawn } from "node:child_process";
import fs from "node:fs";
import { validateOptionalPath } from "../agy/binary-locator.js";

export interface SqliteQueryResult {
  dbPath: string;
  sql: string;
  engine: string;
  rowCount: number;
  truncated: boolean;
  columns: string[];
  rows: Array<Record<string, unknown>>;
}

function runPythonSqlite(
  dbPath: string,
  sql: string,
  maxRows: number,
  readOnly: boolean
): Promise<SqliteQueryResult> {
  const pyCode = `
import json, sqlite3, sys
db_path, sql, max_rows, read_only = sys.argv[1], sys.argv[2], int(sys.argv[3]), sys.argv[4] == "1"
uri = f"file:{db_path}?mode=ro" if read_only else db_path
conn = sqlite3.connect(uri, uri=read_only)
try:
    cur = conn.cursor()
    cur.execute(sql)
    cols = [d[0] for d in cur.description] if cur.description else []
    fetched = cur.fetchmany(max_rows + 1) if cols else []
    truncated = len(fetched) > max_rows
    rows = [dict(zip(cols, r)) for r in fetched[:max_rows]]
    if not read_only and not cols:
        conn.commit()
    print(json.dumps({
        "columns": cols,
        "rows": rows,
        "rowCount": len(rows),
        "truncated": truncated
    }, default=str))
finally:
    conn.close()
`;
  return new Promise((resolve, reject) => {
    const child = spawn(
      "python",
      ["-c", pyCode, dbPath, sql, String(maxRows), readOnly ? "1" : "0"],
      {
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
      }
    );
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        reject(new Error("SQLite query timed out after 15s"));
      }
    }, 15_000);

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (d: string) => {
      stdout += d;
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (d: string) => {
      stderr += d;
    });
    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
    child.on("close", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        if (code !== 0) {
          reject(new Error(stderr.trim() || `python sqlite3 failed (exit ${code})`));
          return;
        }
        try {
          const parsed = JSON.parse(stdout.trim()) as {
            columns: string[];
            rows: Array<Record<string, unknown>>;
            rowCount: number;
            truncated: boolean;
          };
          resolve({
            dbPath,
            sql,
            engine: "python-sqlite3",
            ...parsed
          });
        } catch (err) {
          reject(new Error(`Failed to parse SQLite result: ${err instanceof Error ? err.message : String(err)}`));
        }
      }
    });
  });
}

export async function querySqliteDatabase(
  options: {
    dbPath: string;
    sql?: string;
    mode?: "query" | "list_tables" | "describe_table";
    tableName?: string;
    maxRows?: number;
    readOnly?: boolean;
  },
  allowedRoots: string[]
): Promise<SqliteQueryResult> {
  const resolved = validateOptionalPath(options.dbPath, allowedRoots);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    throw new Error(`SQLite database file not found: ${resolved}`);
  }

  const mode = options.mode ?? "query";
  const maxRows = Math.max(1, Math.min(500, Math.floor(options.maxRows ?? 100)));
  const readOnly = options.readOnly !== false;

  let sql: string;
  if (mode === "list_tables") {
    sql = "SELECT name, type, sql FROM sqlite_master WHERE type IN ('table', 'view') ORDER BY type, name";
  } else if (mode === "describe_table") {
    const table = options.tableName?.trim();
    if (!table || !/^[A-Za-z0-9_]+$/.test(table)) {
      throw new Error("Valid alphanumeric table_name is required for mode='describe_table'.");
    }
    sql = `PRAGMA table_info(${table})`;
  } else {
    sql = options.sql?.trim() || "";
    if (!sql) {
      throw new Error("sql is required for mode='query'.");
    }
  }

  // Try Node.js built-in node:sqlite first (Node 22.5+)
  try {
    const modName = "node:sqlite";
    const sqliteMod = (await import(modName)) as {
      DatabaseSync: new (
        location: string,
        opts?: { readOnly?: boolean }
      ) => {
        prepare: (q: string) => {
          all: () => Array<Record<string, unknown>>;
          run: () => { changes?: number };
        };
        close: () => void;
      };
    };
    const db = new sqliteMod.DatabaseSync(resolved, { readOnly });
    try {
      const stmt = db.prepare(sql);
      const upper = sql.trimStart().toUpperCase();
      const returnsRows =
        upper.startsWith("SELECT") ||
        upper.startsWith("PRAGMA") ||
        upper.startsWith("WITH") ||
        upper.startsWith("EXPLAIN");
      if (returnsRows) {
        const allRows = stmt.all();
        const truncated = allRows.length > maxRows;
        const rows = allRows.slice(0, maxRows);
        const columns = rows.length > 0 ? Object.keys(rows[0]) : [];
        return {
          dbPath: resolved,
          sql,
          engine: "node:sqlite",
          rowCount: rows.length,
          truncated,
          columns,
          rows
        };
      }
      const runRes = stmt.run();
      return {
        dbPath: resolved,
        sql,
        engine: "node:sqlite",
        rowCount: Number(runRes?.changes ?? 0),
        truncated: false,
        columns: ["changes"],
        rows: [{ changes: Number(runRes?.changes ?? 0) }]
      };
    } finally {
      db.close();
    }
  } catch (nodeErr) {
    // Fallback to python sqlite3 if node:sqlite is unavailable
    try {
      return await runPythonSqlite(resolved, sql, maxRows, readOnly);
    } catch {
      throw nodeErr;
    }
  }
}
