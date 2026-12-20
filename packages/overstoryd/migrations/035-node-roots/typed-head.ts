import { sqliteSnapshots } from "@ovst/beetle/sqlite";
import {
  applyRowChanges, checkLogicalTables, compileLogicalSchema, EMPTY_COLLECTION_STATE,
  plainTables, readSnapshotRows, rowChangesTo, stateTables, treeTables, useSnapshotDatabase,
} from "@ovst/collection-schema";
import {
  decodeProtocolLog, encodeCanonicalCBOR, LtHash,
  type CollectionReference, type Hash, type ProtocolLog,
} from "@ovst/protocol";

/** Rebuild independently of the host's warm log cache. A rehearsal must prove
 * that the supplied objects suffice, including the SQLite file at a snapshot. */
export function typedHead(schemaBytes: Uint8Array, reference: CollectionReference | undefined,
  read: (hash: string) => Uint8Array): Uint8Array | undefined {
  const schema = compileLogicalSchema(schemaBytes);
  if (reference && schema.fingerprint !== reference.modelFingerprint) throw new Error("Schema fingerprint mismatch");
  const pending: { hash: Hash; entry: ProtocolLog }[] = [];
  for (let hash: Hash | null = reference?.log ?? null; hash;) {
    const entry = decodeProtocolLog(read(hash));
    pending.push({ hash, entry });
    if ("snapshot" in entry) break;
    hash = entry.previous;
  }
  let state = EMPTY_COLLECTION_STATE;
  for (const { hash, entry } of pending.reverse()) {
    if ("snapshot" in entry) useSnapshotDatabase(sqliteSnapshots);
    const changes = "snapshot" in entry
      ? rowChangesTo(schema, EMPTY_COLLECTION_STATE, treeTables(schema, readSnapshotRows(schema, read(entry.snapshot))))
      : entry.changes;
    if ("changes" in entry && entry.previous && !changes.length) throw new Error("Empty incremental log entry");
    const applied = applyRowChanges(schema, state, changes, hash);
    if (entry.rows !== applied.rows || entry.rowsHash !== applied.rowsHash) throw new Error("Invalid row count or hash at " + hash);
    state = applied.state;
  }
  const diagnostics = checkLogicalTables(schema, plainTables(schema, state));
  if (diagnostics.length) throw new Error("Invalid typed children: " + JSON.stringify(diagnostics));
  if (!state.rows) return undefined;

  // The new history begins here. Keep only surviving rows in canonical order.
  const digest = new LtHash();
  const changes = rowChangesTo(schema, EMPTY_COLLECTION_STATE, stateTables(state)).map(({ model, key, row }) => {
    if (!row) throw new Error("Unexpected deletion in initial log");
    digest.add(encodeCanonicalCBOR([model, row]));
    return { table: model, key, child: row };
  });
  const childrenHash = digest.hash();
  if (changes.length !== state.rows || childrenHash !== state.lthash.hash()) throw new Error("Child state changed during conversion");
  return encodeCanonicalCBOR({ previous: null, children: changes.length, childrenHash, changes });
}
