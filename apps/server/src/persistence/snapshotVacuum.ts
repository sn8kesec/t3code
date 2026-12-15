// @effect-diagnostics nodeBuiltinImport:off -- bin.ts runs this before any CLI module loads.
import * as NodeSqlite from "node:sqlite";

// VACUUM compacts the private copy in place, in incremental mode so the server can return freed
// pages. No journal is written; a failure leaves only a copy nobody publishes. Node 26 opens in
// defensive mode by default, which would ignore journal_mode = OFF.
const VACUUM =
  "PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = OFF; PRAGMA auto_vacuum = INCREMENTAL; VACUUM";

/** A single executable cannot run `-e`, so it runs this as `__snapshot-vacuum <file>`. */
export function runSnapshotVacuum(file: string): void {
  const source = new NodeSqlite.DatabaseSync(file, { defensive: false });
  try {
    source.exec(VACUUM);
  } finally {
    source.close();
  }
}

/** The same for Node and Electron (ELECTRON_RUN_AS_NODE): `-e <source> <file>`. */
export const snapshotVacuumSource = `
const { DatabaseSync } = require("node:sqlite");
const source = new DatabaseSync(process.argv[1], { defensive: false });
try {
  source.exec(${JSON.stringify(VACUUM)});
} finally {
  source.close();
}
`;
