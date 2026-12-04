import { chmodSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export class StateError extends Error {
  override name = 'StateError';
}

export interface StagedTransfer {
  submissionId: string;
  amount: string;
  contactKey?: string;
  idKey?: string;
  groupName?: string | null;
}

export interface StoredRejection {
  submissionId: string;
  code: string;
  detail?: string;
}

export interface BatchRecord {
  id: number;
  name: string;
  createdAt: string;
  contentHash: string;
  disbursementId: string | null;
  pushedAt: string | null;
}

export interface TransferRecord extends StagedTransfer {
  batchId: number;
  paymentStatus: string | null;
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS batches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    disbursement_id TEXT,
    pushed_at TEXT
  );
  CREATE TABLE IF NOT EXISTS transfers (
    submission_id TEXT PRIMARY KEY,
    batch_id INTEGER NOT NULL REFERENCES batches(id),
    amount TEXT NOT NULL,
    payment_status TEXT,
    contact_key TEXT,
    id_key TEXT,
    group_name TEXT
  );
  CREATE TABLE IF NOT EXISTS rejections (
    batch_id INTEGER NOT NULL REFERENCES batches(id),
    submission_id TEXT NOT NULL,
    code TEXT NOT NULL,
    detail TEXT
  );
  CREATE TABLE IF NOT EXISTS samples (
    batch_name TEXT NOT NULL,
    sample_name TEXT NOT NULL,
    submission_id TEXT NOT NULL,
    PRIMARY KEY (batch_name, sample_name, submission_id)
  );
`;

type Row = Record<string, unknown>;

// the ledger that keeps a re-run from staging the same person twice. a
// submission that has been staged is locked to its batch, and a batch can only
// be pushed once
export class State {
  private constructor(private readonly db: DatabaseSync) {}

  static open(path: string): State {
    const db = new DatabaseSync(path);
    db.exec('PRAGMA foreign_keys = ON');
    db.exec(SCHEMA);
    // migrate ledgers that pre-date the group_name column
    const cols = db.prepare("PRAGMA table_info(transfers)").all() as { name: string }[];
    if (!cols.some((c) => c.name === 'group_name')) {
      db.exec('ALTER TABLE transfers ADD COLUMN group_name TEXT');
    }
    // it holds pseudonymous contact keys, so only its owner should read it
    if (path !== ':memory:') chmodSync(path, 0o600);
    return new State(db);
  }

  close(): void {
    this.db.close();
  }

  stagedIds(): Set<string> {
    const rows = this.db.prepare('SELECT submission_id FROM transfers').all() as Row[];
    return new Set(rows.map((r) => r['submission_id'] as string));
  }

  // hashed contact and id keys of everyone already staged, with the batch they are in
  stagedKeys(): Map<string, string> {
    const rows = this.db
      .prepare(
        `SELECT t.contact_key, t.id_key, b.name FROM transfers t
         JOIN batches b ON b.id = t.batch_id ORDER BY t.rowid`,
      )
      .all() as Row[];
    const keys = new Map<string, string>();
    for (const r of rows) {
      for (const key of [r['contact_key'], r['id_key']]) {
        if (typeof key === 'string' && !keys.has(key)) keys.set(key, r['name'] as string);
      }
    }
    return keys;
  }

  saveBatch(
    batch: { name: string; createdAt: Date; transfers: StagedTransfer[]; rejections: StoredRejection[] },
    contentHash: string,
  ): number {
    const db = this.db;
    db.exec('BEGIN');
    try {
      const inserted = db
        .prepare('INSERT INTO batches (name, created_at, content_hash) VALUES (?, ?, ?)')
        .run(batch.name, batch.createdAt.toISOString(), contentHash);
      const batchId = Number(inserted.lastInsertRowid);

      const addTransfer = db.prepare(
        'INSERT INTO transfers (submission_id, batch_id, amount, contact_key, id_key, group_name) VALUES (?, ?, ?, ?, ?, ?)',
      );
      for (const t of batch.transfers) {
        addTransfer.run(t.submissionId, batchId, t.amount, t.contactKey ?? null, t.idKey ?? null, t.groupName ?? null);
      }

      const addRejection = db.prepare(
        'INSERT INTO rejections (batch_id, submission_id, code, detail) VALUES (?, ?, ?, ?)',
      );
      for (const r of batch.rejections) {
        addRejection.run(batchId, r.submissionId, r.code, r.detail ?? null);
      }

      db.exec('COMMIT');
      return batchId;
    } catch (err) {
      db.exec('ROLLBACK');
      const message = (err as Error).message;
      if (message.includes('batches.name')) {
        throw new StateError(`a batch named "${batch.name}" already exists`);
      }
      if (message.includes('transfers.submission_id')) {
        throw new StateError('a submission in this batch was already staged in an earlier one');
      }
      throw err;
    }
  }

  getBatch(name: string): BatchRecord | undefined {
    const row = this.db.prepare('SELECT * FROM batches WHERE name = ?').get(name) as Row | undefined;
    return row && toBatch(row);
  }

  listBatches(): BatchRecord[] {
    const rows = this.db.prepare('SELECT * FROM batches ORDER BY id').all() as Row[];
    return rows.map(toBatch);
  }

  // a disbursement now exists in the sdp for this batch. recorded before the
  // upload so a failed upload can be retried without creating a second one
  markCreated(name: string, disbursementId: string): void {
    const result = this.db
      .prepare('UPDATE batches SET disbursement_id = ? WHERE name = ? AND disbursement_id IS NULL')
      .run(disbursementId, name);
    if (Number(result.changes) === 0) {
      throw new StateError(
        this.getBatch(name) ? `batch "${name}" already has a disbursement` : `no batch named "${name}"`,
      );
    }
  }

  // the instruction file reached the sdp. a batch is only pushed once
  markUploaded(name: string, at: Date = new Date()): void {
    const result = this.db
      .prepare(
        'UPDATE batches SET pushed_at = ? WHERE name = ? AND disbursement_id IS NOT NULL AND pushed_at IS NULL',
      )
      .run(at.toISOString(), name);
    if (Number(result.changes) === 0) {
      const batch = this.getBatch(name);
      throw new StateError(
        !batch
          ? `no batch named "${name}"`
          : batch.pushedAt
            ? `batch "${name}" was already pushed`
            : `batch "${name}" has no disbursement yet`,
      );
    }
  }

  // drops a batch that never reached the sdp and frees its people to be staged
  // again. returns how many people were freed
  discardBatch(name: string): number {
    const batch = this.getBatch(name);
    if (!batch) throw new StateError(`no batch named "${name}"`);
    if (batch.disbursementId) {
      throw new StateError(
        `batch "${name}" already has disbursement ${batch.disbursementId} in the SDP, so it cannot be discarded here`,
      );
    }

    this.db.exec('BEGIN');
    try {
      const freed = this.db.prepare('DELETE FROM transfers WHERE batch_id = ?').run(batch.id);
      this.db.prepare('DELETE FROM rejections WHERE batch_id = ?').run(batch.id);
      this.db.prepare('DELETE FROM batches WHERE id = ?').run(batch.id);
      this.db.exec('COMMIT');
      return Number(freed.changes);
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  transfersOf(batchName: string): TransferRecord[] {
    const rows = this.db
      .prepare(
        `SELECT t.* FROM transfers t JOIN batches b ON b.id = t.batch_id
         WHERE b.name = ? ORDER BY t.rowid`,
      )
      .all(batchName) as Row[];
    return rows.map((r) => ({
      submissionId: r['submission_id'] as string,
      batchId: r['batch_id'] as number,
      amount: r['amount'] as string,
      paymentStatus: (r['payment_status'] as string | null) ?? null,
      groupName: (r['group_name'] as string | null) ?? null,
    }));
  }

  rejectionsOf(batchName: string): StoredRejection[] {
    const rows = this.db
      .prepare(
        `SELECT r.* FROM rejections r JOIN batches b ON b.id = r.batch_id
         WHERE b.name = ? ORDER BY r.rowid`,
      )
      .all(batchName) as Row[];
    return rows.map((r) => {
      const out: StoredRejection = {
        submissionId: r['submission_id'] as string,
        code: r['code'] as string,
      };
      if (r['detail'] !== null) out.detail = r['detail'] as string;
      return out;
    });
  }

  recordPaymentStatus(submissionId: string, status: string): void {
    const result = this.db
      .prepare('UPDATE transfers SET payment_status = ? WHERE submission_id = ?')
      .run(status, submissionId);
    if (Number(result.changes) === 0) {
      throw new StateError(`submission ${submissionId} was never staged`);
    }
  }

  // returns paid submission ids keyed by their group_name. ids with no group
  // are omitted
  groupsOf(batchName: string): Record<string, string[]> {
    const rows = this.db
      .prepare(
        `SELECT t.submission_id, t.group_name FROM transfers t
         JOIN batches b ON b.id = t.batch_id
         WHERE b.name = ? AND t.payment_status = 'PAID' AND t.group_name IS NOT NULL`,
      )
      .all(batchName) as Row[];
    const out: Record<string, string[]> = {};
    for (const r of rows) {
      const group = r['group_name'] as string;
      (out[group] ??= []).push(r['submission_id'] as string);
    }
    return out;
  }

  // stores which submission ids appeared in a named sample, so they can be
  // excluded from future runs
  recordSample(batchName: string, sampleName: string, ids: readonly string[]): void {
    const insert = this.db.prepare(
      'INSERT OR IGNORE INTO samples (batch_name, sample_name, submission_id) VALUES (?, ?, ?)',
    );
    this.db.exec('BEGIN');
    try {
      for (const id of ids) insert.run(batchName, sampleName, id);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // returns ids from all samples for this batch, optionally excluding one
  // sample by name. passing the current seed excludes it so a re-run gets the
  // same pool and therefore the same result
  sampledIds(batchName: string, excludeSampleName?: string): string[] {
    const rows = excludeSampleName !== undefined
      ? (this.db
          .prepare('SELECT DISTINCT submission_id FROM samples WHERE batch_name = ? AND sample_name != ?')
          .all(batchName, excludeSampleName) as Row[])
      : (this.db
          .prepare('SELECT DISTINCT submission_id FROM samples WHERE batch_name = ?')
          .all(batchName) as Row[]);
    return rows.map((r) => r['submission_id'] as string);
  }
}

function toBatch(row: Row): BatchRecord {
  return {
    id: row['id'] as number,
    name: row['name'] as string,
    createdAt: row['created_at'] as string,
    contentHash: row['content_hash'] as string,
    disbursementId: (row['disbursement_id'] as string | null) ?? null,
    pushedAt: (row['pushed_at'] as string | null) ?? null,
  };
}
