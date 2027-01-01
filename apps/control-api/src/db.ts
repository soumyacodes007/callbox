import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";

export type Row = Record<string, unknown>;

export type Db = {
  query<T extends Row = Row>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
};

export function createPgDb(connectionString: string): Db {
  const pool = new pg.Pool({ connectionString, max: 10 });
  return {
    async query<T extends Row>(sql: string, params: unknown[] = []) {
      const result = await pool.query(sql, params);
      return { rows: result.rows as T[] };
    },
    async exec(sql: string) {
      await pool.query(sql);
    },
    close: () => pool.end(),
  };
}

const isRunning = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

function lockDataDir(dataDir: string): () => void {
  const file = `${dataDir.replace(/[\\/]+$/, "")}.lock`;
  try {
    const owner = Number(readFileSync(file, "utf8"));
    if (owner > 0 && owner !== process.pid && isRunning(owner)) {
      throw new Error(`The database in ${dataDir} is in use by process ${owner}. Stop AgentPhone first, or delete ${file} if it is not running.`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  writeFileSync(file, String(process.pid));
  return () => rmSync(file, { force: true });
}

export function createPgliteDb(dataDir: string): Db {
  mkdirSync(dataDir, { recursive: true });
  const unlock = lockDataDir(dataDir);
  const pg = new PGlite(dataDir);
  return {
    async query<T extends Row>(sql: string, params: unknown[] = []) {
      const result = await pg.query(sql, params);
      return { rows: result.rows as T[] };
    },
    async exec(sql: string) {
      await pg.exec(sql);
    },
    async close() {
      await pg.close();
      unlock();
    },
  };
}

export function openDb(options: { databaseUrl?: string; pgliteDataDir?: string }): Db {
  if (options.databaseUrl) return createPgDb(options.databaseUrl);
  return createPgliteDb(options.pgliteDataDir ?? "./data/pglite");
}

export async function migrate(db: Db): Promise<void> {
  await db.exec(readFileSync(new URL("./schema.sql", import.meta.url), "utf8"));
}
