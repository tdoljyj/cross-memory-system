// Local query responses for the release CLI test. Never open a connection.
import { appendFileSync, readFileSync } from 'node:fs';

let readIndex = 0;

class Client {
  constructor({ connectionString }) {
    this.fixture = JSON.parse(readFileSync(connectionString, 'utf8'));
    // PostgreSQL transaction state: a failed statement aborts the transaction
    // until ROLLBACK or ROLLBACK TO SAVEPOINT; COMMIT of an aborted one silently
    // rolls back in PostgreSQL; here it throws on purpose so a gate that drops
    // the savepoint fails the test.
    this.transaction = null;
    this.savepoints = [];
  }
  async connect() {}
  async end() {}
  async query(sql) {
    if (sql === 'begin read only') { this.transaction = 'open'; this.savepoints = []; return {}; }
    if (sql === 'commit' && this.transaction === 'aborted') throw Object.assign(new Error('commit_of_aborted_transaction'), { code: '25P02' });
    if (sql === 'commit' || sql === 'rollback') { this.transaction = null; this.savepoints = []; return {}; }
    const savepoint = /^(savepoint|release savepoint|rollback to savepoint) (\w+)$/.exec(sql);
    if (savepoint) {
      const [, command, name] = savepoint;
      if (!this.transaction) throw Object.assign(new Error('no transaction'), { code: '25P01' });
      if (command === 'savepoint') {
        if (this.transaction === 'aborted') throw Object.assign(new Error('aborted'), { code: '25P02' });
        this.savepoints.push(name);
      } else if (!this.savepoints.includes(name)) {
        throw Object.assign(new Error('no savepoint'), { code: '3B001' });
      } else if (command === 'release savepoint') {
        if (this.transaction === 'aborted') throw Object.assign(new Error('aborted'), { code: '25P02' });
        this.savepoints.splice(this.savepoints.indexOf(name));
      } else {
        this.savepoints.splice(this.savepoints.indexOf(name) + 1);
        this.transaction = 'open';
      }
      return {};
    }
    if (this.transaction === 'aborted') throw Object.assign(new Error('aborted'), { code: '25P02' });
    if (sql.includes('supabase_migrations.schema_migrations')) return { rows: this.fixture.history };
    if (sql.includes('pg_get_functiondef')) return { rows: [{ definition: this.fixture.frontier }] };
    if (sql.includes('projection_watchdog_snapshot()')) {
      appendFileSync(this.fixture.reads, Date.now() + '\n');
      const snapshots = this.fixture.snapshots;
      return { rows: [{ snapshot: snapshots[Math.min(readIndex++, snapshots.length - 1)] }] };
    }
    if (sql.includes('projection_watchdog_status_v1()')) {
      // The gate reads the status only inside its read-only transaction.
      if (this.transaction !== 'open') throw new Error('status_read_outside_read_only_transaction');
      if (this.fixture.statusError) {
        this.transaction = 'aborted';
        throw Object.assign(new Error('synthetic status failure'), { code: this.fixture.statusError });
      }
      return { rows: [{ status: this.fixture.status }] };
    }
    throw new Error('unrecognized_fixture_query');
  }
}

export default { Client };
