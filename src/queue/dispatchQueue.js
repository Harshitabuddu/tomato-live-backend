import { EventEmitter } from 'node:events';

/**
 * Persistent SQLite-backed async job queue with immediate in-process wake-up.
 * Supports delayed jobs (offer timeouts, retries), atomic claiming, and dead-lettering.
 *
 * Production multi-pod equivalent: BullMQ / Redis Streams / SQS.
 */
export class DispatchQueue extends EventEmitter {
  constructor(database) {
    super();
    this.database = database;
    this._prepareStatements();
    this._recoverStuckJobs();
  }

  _prepareStatements() {
    const db = this.database.db;

    // Normal insertion for jobs such as offer timeouts.
    this.stmtInsert = db.prepare(`
      INSERT INTO dispatch_jobs (
        job_type, order_id, offer_id, payload_json,
        status, attempts, max_attempts, run_at, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, 'PENDING', 0, ?, ?, ?, ?)
    `);

    // Prevent multiple pending dispatch jobs for the same order.
    this.stmtInsertDispatchIfAbsent = db.prepare(`
      INSERT INTO dispatch_jobs (
        job_type, order_id, offer_id, payload_json,
        status, attempts, max_attempts, run_at, created_at, updated_at
      )
      SELECT ?, ?, ?, ?, 'PENDING', 0, ?, ?, ?, ?
      WHERE NOT EXISTS (
        SELECT 1
        FROM dispatch_jobs
        WHERE order_id = ?
          AND job_type IN ('DISPATCH_ORDER', 'REDISPATCH_ORDER')
          AND status = 'PENDING'
      )
    `);

    this.stmtFindDue = db.prepare(`
      SELECT id FROM dispatch_jobs
      WHERE status = 'PENDING' AND run_at <= ?
      ORDER BY run_at ASC, id ASC
      LIMIT ?
    `);

    this.stmtClaim = db.prepare(`
      UPDATE dispatch_jobs
      SET status = 'PROCESSING', attempts = attempts + 1, locked_at = ?, updated_at = ?
      WHERE id = ? AND status = 'PENDING'
    `);

    this.stmtGetById = db.prepare(`
      SELECT * FROM dispatch_jobs WHERE id = ?
    `);

    this.stmtDone = db.prepare(`
      UPDATE dispatch_jobs SET status = 'DONE', updated_at = ? WHERE id = ?
    `);

    this.stmtRetry = db.prepare(`
      UPDATE dispatch_jobs
      SET status = 'PENDING', run_at = ?, locked_at = NULL, last_error = ?, updated_at = ?
      WHERE id = ?
    `);

    this.stmtDead = db.prepare(`
      UPDATE dispatch_jobs
      SET status = 'DEAD', locked_at = NULL, last_error = ?, updated_at = ?
      WHERE id = ?
    `);

    this.stmtCancelForOrder = db.prepare(`
      UPDATE dispatch_jobs
      SET status = 'DONE', updated_at = ?
      WHERE order_id = ? AND status = 'PENDING'
    `);

    this.stmtCountByStatus = db.prepare(`
      SELECT status, COUNT(*) as count FROM dispatch_jobs GROUP BY status
    `);
  }

  _recoverStuckJobs() {
    const now = Date.now();

    this.database.db
      .prepare(`
        UPDATE dispatch_jobs
        SET status = 'PENDING', locked_at = NULL, updated_at = ?
        WHERE status = 'PROCESSING'
      `)
      .run(now);
  }

  enqueue({
    jobType,
    orderId,
    offerId = null,
    payload = {},
    runAt = Date.now(),
    maxAttempts = 5
  }) {
    const now = Date.now();

    const values = [
      jobType,
      orderId,
      offerId,
      JSON.stringify(payload),
      maxAttempts,
      runAt,
      now,
      now
    ];

    let res;

    if (jobType === 'DISPATCH_ORDER' || jobType === 'REDISPATCH_ORDER') {
      res = this.stmtInsertDispatchIfAbsent.run(...values, orderId);

      // A pending dispatch job already exists for this order.
      if (res.changes === 0) {
        return null;
      }
    } else {
      res = this.stmtInsert.run(...values);
    }

    const jobId = Number(res.lastInsertRowid);

    if (runAt <= now + 5) {
      this.emit('job', jobId);
    }

    return jobId;
  }

  claimDueBatch(limit = 16, now = Date.now()) {
    return this.database.withTransaction(() => {
      const dueRows = this.stmtFindDue.all(now, limit);
      const claimed = [];

      for (const row of dueRows) {
        const res = this.stmtClaim.run(now, now, row.id);

        if (res.changes === 1) {
          const full = this.stmtGetById.get(row.id);

          claimed.push({
            ...full,
            payload: JSON.parse(full.payload_json || '{}')
          });
        }
      }

      return claimed;
    });
  }

  markDone(jobId) {
    this.stmtDone.run(Date.now(), jobId);
  }

  markFailed(job, errorMessage) {
    const now = Date.now();

    if (job.attempts >= job.max_attempts) {
      this.stmtDead.run(String(errorMessage).slice(0, 500), now, job.id);
      return 'DEAD';
    }

    const backoffMs = Math.min(30000, 500 * 2 ** (job.attempts - 1));

    this.stmtRetry.run(
      now + backoffMs,
      String(errorMessage).slice(0, 500),
      now,
      job.id
    );

    return 'PENDING';
  }

  cancelPendingForOrder(orderId) {
    this.stmtCancelForOrder.run(Date.now(), orderId);
  }

  getStats() {
    const rows = this.stmtCountByStatus.all();
    const stats = { PENDING: 0, PROCESSING: 0, DONE: 0, DEAD: 0 };

    for (const row of rows) {
      stats[row.status] = Number(row.count);
    }

    return stats;
  }
}