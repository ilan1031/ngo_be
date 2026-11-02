// Mini-OTF Parquet engine backed by the optional `@duckdb/node-api` package (node runtime only).
//
// When the package isn't installed the engine reports itself unavailable. Callers must then
// skip archiving (never delete hot rows) and must not fabricate cold rows.
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { randomUUID } from 'crypto';

// Minimal shape of the parts of @duckdb/node-api used here.
interface DuckDBConnection {
  run(sql: string, values?: unknown[]): Promise<unknown>;
  runAndReadAll(sql: string, values?: unknown[]): Promise<{ getRowObjectsJson(): Record<string, unknown>[] }>;
  closeSync?(): void;
}
interface DuckDBModule {
  DuckDBInstance: { create(path?: string): Promise<{ connect(): Promise<DuckDBConnection> }> };
}

async function loadDuckDB(): Promise<DuckDBModule | null> {
  try {
    const name = '@duckdb/node-api';
    // Runtime-only import: the dependency is optional, so it must not be resolved at compile time.
    return (await import(name)) as DuckDBModule;
  } catch {
    return null;
  }
}

export async function isParquetEngineAvailable(): Promise<boolean> {
  return (await loadDuckDB()) !== null;
}

async function withConnection<T>(fn: (conn: DuckDBConnection, dir: string) => Promise<T>): Promise<T> {
  const duckdb = await loadDuckDB();
  if (!duckdb) throw new Error('Parquet engine unavailable: install @duckdb/node-api to enable cold storage.');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ngo-otf-'));
  const instance = await duckdb.DuckDBInstance.create(':memory:');
  const conn = await instance.connect();
  try {
    return await fn(conn, dir);
  } finally {
    conn.closeSync?.();
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/** SQL string literal for a server-generated file path (never user input). */
function pathLiteral(p: string) {
  return `'${p.replace(/\\/g, '/').replace(/'/g, "''")}'`;
}

/** Converts rows to a ZSTD-compressed Parquet buffer. Throws if the engine is unavailable. */
export async function convertJsonToParquetBuffer(rows: unknown[]): Promise<Buffer> {
  return withConnection(async (conn, dir) => {
    const input = path.join(dir, `${randomUUID()}.json`);
    const output = path.join(dir, `${randomUUID()}.parquet`);
    await fs.writeFile(input, JSON.stringify(rows));
    await conn.run(
      `COPY (SELECT * FROM read_json_auto(${pathLiteral(input)})) TO ${pathLiteral(output)} (FORMAT PARQUET, COMPRESSION 'ZSTD')`
    );
    return fs.readFile(output);
  });
}

/**
 * Reads archived Parquet files and filters them with bound parameters (no string-built SQL).
 * Throws if the engine is unavailable.
 */
export async function queryArchivedSubmissions(
  buffers: Buffer[],
  filter: { dateFrom: string; dateTo: string; formId?: string }
): Promise<Record<string, unknown>[]> {
  if (buffers.length === 0) return [];
  return withConnection(async (conn, dir) => {
    const files: string[] = [];
    for (const buf of buffers) {
      const file = path.join(dir, `${randomUUID()}.parquet`);
      await fs.writeFile(file, buf);
      files.push(pathLiteral(file));
    }
    let sql = `SELECT * FROM read_parquet([${files.join(', ')}], union_by_name=true)
               WHERE CAST(submitted_at AS TIMESTAMPTZ) BETWEEN CAST(? AS TIMESTAMPTZ) AND CAST(? AS TIMESTAMPTZ)`;
    const values: unknown[] = [filter.dateFrom, filter.dateTo];
    if (filter.formId) {
      sql += ' AND form_id = ?';
      values.push(filter.formId);
    }
    const reader = await conn.runAndReadAll(sql, values);
    return reader.getRowObjectsJson();
  });
}
