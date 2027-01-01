// 全新数据库时按 drizzle/ 下的迁移自动建表; 由迁移管理的已有库则补齐未应用的迁移(drizzle 自己记录已应用项);
// 不是由迁移创建的旧库(没有 __drizzle_migrations 表)不动, 避免重复建表报错。
import path from "node:path";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { db } from "@/db";

let ready: Promise<void> | null = null;

export function ensureSchema(): Promise<void> {
  return (ready ??= (async () => {
    // drizzle 的迁移记录表在 drizzle schema 里
    const res = await db.execute(sql`select to_regclass('public.engine_state') as e, to_regclass('drizzle.__drizzle_migrations') as m`);
    const { e, m } = res.rows[0] as { e: string | null; m: string | null };
    if (!e || m) await migrate(db, { migrationsFolder: path.join(process.cwd(), "drizzle") });
  })().catch((err) => {
    ready = null;
    throw err;
  }));
}
