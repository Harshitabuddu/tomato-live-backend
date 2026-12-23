import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function createDatabase(dbPath) {
  if (dbPath !== ':memory:') {
    const resolved = path.resolve(dbPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    dbPath = resolved;
  }

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA temp_store = MEMORY;');

  const schemaSql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  db.exec(schemaSql);

  let txDepth = 0;

  function withTransaction(fn, mode = 'IMMEDIATE') {
    if (txDepth > 0) {
      const savepoint = `sp_${txDepth}`;
      db.exec(`SAVEPOINT ${savepoint};`);
      txDepth += 1;
      try {
        const result = fn(db);
        txDepth -= 1;
        db.exec(`RELEASE SAVEPOINT ${savepoint};`);
        return result;
      } catch (err) {
        txDepth -= 1;
        db.exec(`ROLLBACK TO SAVEPOINT ${savepoint};`);
        db.exec(`RELEASE SAVEPOINT ${savepoint};`);
        throw err;
      }
    }

    db.exec(`BEGIN ${mode};`);
    txDepth += 1;
    try {
      const result = fn(db);
      txDepth -= 1;
      db.exec('COMMIT;');
      return result;
    } catch (err) {
      txDepth -= 1;
      db.exec('ROLLBACK;');
      throw err;
    }
  }

  return {
    db,
    path: dbPath,
    withTransaction,
    close() {
      db.close();
    }
  };
}
