import { describe, expect, it } from 'vitest';
import { guardSqlScript, splitAndTokenizeSql } from '../../src/core/internal/sqlGuard';

describe('SqlGuard classifier seam', () => {
  it('classifies SELECT, EXPLAIN, and read-only PRAGMA as safe', () => {
    const report = guardSqlScript(`
      -- leading comment with DELETE FROM users;
      /* block comment DROP TABLE orders; */
      SELECT 'DELETE FROM users; ATTACH DATABASE' AS literal, "DROP TABLE" FROM users;
      EXPLAIN QUERY PLAN SELECT * FROM orders;
      PRAGMA table_info('users');
      PRAGMA foreign_keys;
    `);

    expect(report.maxRiskClass).toBe('safe');
    expect(report.blockedStatement).toBeNull();
    expect(report.statements).toHaveLength(4);
    expect(report.statements.map((s) => s.leadingKeyword)).toEqual([
      'SELECT',
      'EXPLAIN',
      'PRAGMA',
      'PRAGMA',
    ]);
  });

  it('distinguishes read-only CTEs from mutating CTEs', () => {
    const safeCte = guardSqlScript(`
      WITH recent AS (SELECT id FROM orders)
      SELECT * FROM recent;
    `);
    expect(safeCte.maxRiskClass).toBe('safe');
    expect(safeCte.statements[0]?.isQueryLike).toBe(true);

    const mutatingCte = guardSqlScript(`
      WITH gone AS (SELECT id FROM orders)
      DELETE FROM orders WHERE id IN (SELECT id FROM gone);
    `);
    expect(mutatingCte.maxRiskClass).toBe('write');
    expect(mutatingCte.statements[0]?.isQueryLike).toBe(false);
  });

  it('classifies WHERE-less UPDATE/DELETE and DROP/ALTER as dangerous with targets', () => {
    const noWhereDelete = guardSqlScript('DELETE FROM users;');
    expect(noWhereDelete.maxRiskClass).toBe('dangerous');
    expect(noWhereDelete.statements[0]?.checkImpactTable).toBe('users');

    const noWhereUpdate = guardSqlScript('UPDATE "orders" SET total = 0;');
    expect(noWhereUpdate.maxRiskClass).toBe('dangerous');
    expect(noWhereUpdate.statements[0]?.checkImpactTable).toBe('orders');

    const filteredUpdate = guardSqlScript('UPDATE "orders" SET total = 0 WHERE id = 1;');
    expect(filteredUpdate.maxRiskClass).toBe('write');

    const drop = guardSqlScript('DROP TABLE IF EXISTS main.orders;');
    expect(drop.maxRiskClass).toBe('dangerous');
    expect(drop.hasDdl).toBe(true);
    expect(drop.statements[0]?.dropTargetName).toBe('orders');

    const alter = guardSqlScript('ALTER TABLE users ADD COLUMN age INTEGER;');
    expect(alter.maxRiskClass).toBe('dangerous');
    expect(alter.hasDdl).toBe(true);
  });

  it('blocks ATTACH, DETACH, PRAGMA writable_schema, load_extension, and manual TX verbs anywhere in a script', () => {
    const cases = [
      "ATTACH DATABASE 'other.db' AS other;",
      'DETACH DATABASE other;',
      'PRAGMA writable_schema = ON;',
      "SELECT load_extension('evil.so');",
      'BEGIN IMMEDIATE; DELETE FROM users WHERE id = 1; COMMIT;',
      'SELECT 1; PRAGMA writable_schema = 1;',
    ];

    for (const sql of cases) {
      const report = guardSqlScript(sql);
      expect(report.maxRiskClass).toBe('blocked');
      expect(report.blockedStatement).not.toBeNull();
    }
  });

  it('classifies mutating PRAGMAs as write while allowing read-only PRAGMA inspection', () => {
    expect(guardSqlScript('PRAGMA foreign_keys = OFF;').maxRiskClass).toBe('write');
    expect(guardSqlScript('PRAGMA wal_checkpoint(TRUNCATE);').maxRiskClass).toBe('write');
    expect(guardSqlScript('PRAGMA integrity_check(users);').maxRiskClass).toBe('safe');
  });

  it('handles Postgres dollar-quoted strings without splitting on inner semicolons', () => {
    const stmts = splitAndTokenizeSql(
      `SELECT $body$hello; DELETE FROM users;$body$ AS txt; SELECT 2;`,
      'postgres',
    );
    expect(stmts).toHaveLength(2);
    expect(guardSqlScript(`SELECT $tag$DROP TABLE x;$tag$;`, 'postgres').maxRiskClass).toBe('safe');
  });

  it('classifies maintenance verbs, CREATE, TRUNCATE, RETURNING DML, and MySQL syntax cleanly', () => {
    expect(guardSqlScript('CREATE TABLE t (id INT);').maxRiskClass).toBe('write');
    expect(guardSqlScript('VACUUM; REINDEX; ANALYZE;').maxRiskClass).toBe('write');
    expect(guardSqlScript('TRUNCATE TABLE orders;').maxRiskClass).toBe('dangerous');

    const returning = guardSqlScript("UPDATE users SET name = 'a' WHERE id = 1 RETURNING id;");
    expect(returning.maxRiskClass).toBe('write');
    expect(returning.statements[0]?.isQueryLike).toBe(true);

    const mysql = guardSqlScript(
      "# comment with DROP TABLE\nSELECT `col`, '\\'escaped\\'' FROM `users`;",
      'mysql',
    );
    expect(mysql.maxRiskClass).toBe('safe');
    expect(guardSqlScript(';;;').statements).toHaveLength(0);
    expect(guardSqlScript('FOOBAR x;').maxRiskClass).toBe('blocked');
  });
});
