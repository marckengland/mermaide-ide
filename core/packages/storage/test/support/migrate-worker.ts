// Run by storage.test.ts in several processes at once: migrate the database at argv[2] with a
// migration slow enough that the processes overlap.
import { initializeEmptyDatabase, migrate, openDatabase, type Migration } from "../../src/index.ts";

const path = process.argv[2];
if (!path) throw new Error("usage: migrate-worker.ts <database>");
const migrations: Migration[] = [
  { version: 1, name: "one", sql: "CREATE TABLE one (x TEXT) STRICT;" },
  {
    version: 2,
    name: "slow",
    sql: `CREATE TABLE slow (n INTEGER) STRICT;
      WITH RECURSIVE counter(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM counter WHERE n < 200000)
      INSERT INTO slow SELECT n FROM counter;`,
  },
  { version: 3, name: "three", sql: "CREATE TABLE three (x TEXT) STRICT;" },
];
const db = openDatabase(path);
if (process.argv[3] === "install") initializeEmptyDatabase(db, migrations);
else migrate(db, migrations);
db.close();
