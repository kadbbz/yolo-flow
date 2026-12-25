import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import mysql, { type Pool, type PoolConnection, type RowDataPacket } from 'mysql2/promise';

export type Queryable = Pool | PoolConnection;
export type Row = RowDataPacket & Record<string, unknown>;

export function poolFromEnv(): Pool {
  const caPath = process.env.MYSQL_TLS_CA;
  return mysql.createPool({
    host: process.env.MYSQL_HOST ?? '127.0.0.1', port: Number(process.env.MYSQL_PORT ?? 3306),
    database: process.env.MYSQL_DATABASE ?? 'yolo_flow', user: process.env.MYSQL_USER ?? 'yolo_flow',
    password: process.env.MYSQL_PASSWORD ?? '', connectionLimit: 12, charset: 'utf8mb4',
    timezone: 'Z', dateStrings: false,
    ssl:caPath ? {ca:readFileSync(caPath,'utf8'),rejectUnauthorized:true,verifyIdentity:process.env.MYSQL_VERIFY_HOST==='true'} : undefined,
  });
}

export async function sql<T extends RowDataPacket = Row>(
  db: Queryable, statement: string, args: unknown[] = [],
): Promise<T[]> {
  const [result] = await db.query<T[]>(statement, args);
  return result;
}

export async function transact<T>(pool: Pool, operation: (db: PoolConnection) => Promise<T>): Promise<T> {
  const db = await pool.getConnection();
  try {
    await db.beginTransaction();
    const result = await operation(db);
    await db.commit();
    return result;
  } catch (e) {
    await db.rollback();
    throw e;
  } finally {
    db.release();
  }
}

export async function migrate(pool: Pool): Promise<void> {
  const schema = await readFile(new URL('./schema.sql', import.meta.url), 'utf8');
  for (const statement of schema.split(';').map((s) => s.trim()).filter(Boolean)) {
    await pool.query(statement);
  }
}

export async function audit(db: Queryable, actor: string, action: string, target: string, detail: unknown = {}) {
  await db.execute(
    'INSERT INTO audit_log (actor,action,target,detail) VALUES (?,?,?,?)',
    [actor, action, target, JSON.stringify(detail)],
  );
}

export class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}
