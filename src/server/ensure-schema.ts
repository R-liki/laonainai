// 全新数据库时按 drizzle/ 下的迁移自动建表; 已有表则什么都不做。
import path from "node:path";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { db } from "@/db";

let ready: Promise<void> | null = null;

export function ensureSchema(): Promise<void> {
  return (ready ??= (async () => {
    const res = await db.execute(sql`select to_regclass('public.engine_state') as t`);
    if (!res.rows[0]?.t) await migrate(db, { migrationsFolder: path.join(process.cwd(), "drizzle") });
  })().catch((err) => {
    ready = null;
    throw err;
  }));
}
