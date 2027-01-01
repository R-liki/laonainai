#!/usr/bin/env node
// 内嵌 PostgreSQL：数据目录在仓库内的 .pgdata/（已 gitignore），端口 5432，账号 postgres/postgres，
// 与 .env.example 的 DATABASE_URL 保持一致。首次启动自动初始化并创建 app_db。
import EmbeddedPostgres from 'embedded-postgres';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.env.PGPORT || 5432);
const dataDir = process.env.PGDATADIR || resolve(root, '.pgdata');
mkdirSync(dataDir, { recursive: true });

const pg = new EmbeddedPostgres({
  databaseDir: dataDir,
  user: 'postgres',
  password: 'postgres',
  port,
  persistent: true,
  autoRehydrateSymlinks: true,
  onError: (msg) => console.error('[pg]', msg),
});

await pg.initialise();
await pg.start();
try {
  await pg.createDatabase('app_db');
  console.log('created database app_db');
} catch (e) {
  console.log('createDatabase skipped:', e && e.message);
}
console.log(`PG_READY on 127.0.0.1:${port} (data: ${dataDir})`);

let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  try { await pg.stop(); } catch {}
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
setInterval(() => {}, 1 << 30);
