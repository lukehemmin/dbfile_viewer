/**
 * Shared SQLite schema and table detail builder used uniformly across all 3 SQLite Drivers.
 */

import type {
  CatalogNode,
  ColumnInfo,
  ForeignKeyInfo,
  IndexInfo,
  RelationRef,
  TableDetail,
} from '../../shared/sqlTypes';
import { resolveTableEditability } from './rowIdentity';

export interface RawSqliteMasterRow {
  readonly type: string;
  readonly name: string;
  readonly sql: string | null;
}

export interface RawSqliteColumnRow {
  readonly name: string;
  readonly type: string;
  readonly notnull: number | bigint;
  readonly dflt_value: string | null;
  readonly pk: number | bigint;
  readonly hidden?: number | bigint;
}

export interface RawSqliteForeignKeyRow {
  readonly id: number | bigint;
  readonly table: string;
  readonly from: string;
  readonly to: string;
  readonly on_delete: string;
}

export interface RawSqliteIndexListRow {
  readonly name: string;
  readonly unique: number | bigint;
}

export interface RawSqliteIndexInfoRow {
  readonly seqno: number | bigint;
  readonly name: string | null;
}

export function quoteSqliteIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

export function classifySqliteRelationKind(
  masterType: string,
  createSql: string | null,
): 'table' | 'view' | 'virtual-table' {
  if (masterType.toLowerCase() === 'view') return 'view';
  if (createSql && /^\s*CREATE\s+VIRTUAL\s+TABLE\b/i.test(createSql)) {
    return 'virtual-table';
  }
  return 'table';
}

export function isWithoutRowIdSql(createSql: string | null): boolean {
  if (!createSql) return false;
  return /\bWITHOUT\s+ROWID\b/i.test(createSql);
}

export interface SqliteRawExecutor {
  all<T extends Record<string, unknown>>(sql: string, params?: readonly unknown[]): T[];
  canSelectRowid(schema: string, table: string, alias?: string): boolean;
}

function asInt(val: unknown): number {
  if (typeof val === 'bigint') return Number(val);
  if (typeof val === 'number') return val;
  return 0;
}

function asStr(val: unknown, fallback = ''): string {
  return typeof val === 'string' ? val : fallback;
}

const SHADOW_TABLE_SUFFIX_RE = /_(data|idx|content|docsize|config|node|parent|rowid)$/i;
const BOUNDED_ROW_PROBE_LIMIT = 10_000;
const MAX_SAFE_ROWID_ESTIMATE = 1_000_000_000;

/**
 * Estimates SQLite relation row count safely without falling into FTS5 shadow
 * bit-packed rowids or sparse snowflake INTEGER PRIMARY KEY distortion.
 */
export function estimateSqliteTableRows(
  exec: SqliteRawExecutor,
  schema: string,
  name: string,
  opts?: {
    readonly statMap?: ReadonlyMap<string, number>;
    readonly withoutRowId?: boolean;
  },
): number | null {
  const quotedSchema = quoteSqliteIdent(schema);
  const quotedTable = quoteSqliteIdent(name);

  try {
    const probe = exec.all<Record<string, unknown>>(
      `SELECT COUNT(*) AS cnt FROM (SELECT 1 FROM ${quotedSchema}.${quotedTable} LIMIT ${BOUNDED_ROW_PROBE_LIMIT + 1})`,
    );
    const cnt = asInt(probe[0]?.cnt);
    if (Number.isFinite(cnt) && cnt <= BOUNDED_ROW_PROBE_LIMIT) {
      return cnt;
    }
  } catch {
    // Broken view / missing shadow module — fall through gracefully
  }

  const statFromMap = opts?.statMap?.get(name);
  if (typeof statFromMap === 'number' && Number.isFinite(statFromMap)) {
    return statFromMap;
  }

  try {
    const stat = exec.all<Record<string, unknown>>(
      `SELECT stat FROM ${quotedSchema}.sqlite_stat1 WHERE tbl = ? LIMIT 1`,
      [name],
    );
    if (stat[0] && typeof stat[0].stat === 'string') {
      const parsed = Number(stat[0].stat.split(/\s+/)[0]);
      if (Number.isFinite(parsed)) return parsed;
    }
  } catch {
    // sqlite_stat1 absent
  }

  if (opts?.withoutRowId || SHADOW_TABLE_SUFFIX_RE.test(name)) {
    return null;
  }

  try {
    const maxRow = exec.all<Record<string, unknown>>(
      `SELECT COALESCE(MAX("rowid"), 0) AS est FROM ${quotedSchema}.${quotedTable}`,
    );
    const val = maxRow[0]?.est;
    const est = typeof val === 'bigint' ? Number(val) : typeof val === 'number' ? val : Number.NaN;
    if (!Number.isFinite(est) || est < 0 || est > MAX_SAFE_ROWID_ESTIMATE) {
      return null;
    }
    return est;
  } catch {
    return null;
  }
}

/** Reads catalog tree for SQLite (main + any future schema) using unified introspection. */
export function buildSqliteCatalog(exec: SqliteRawExecutor): readonly CatalogNode[] {
  const masterRows = exec.all<Record<string, unknown>>(
    `SELECT type, name, sql FROM sqlite_master
     WHERE type IN ('table', 'view')
       AND name NOT LIKE 'sqlite_%'
     ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, name COLLATE NOCASE`,
  );

  let statMap = new Map<string, number>();
  try {
    const hasStat1 = exec.all<Record<string, unknown>>(
      `SELECT 1 FROM sqlite_master WHERE type='table' AND name='sqlite_stat1'`,
    );
    if (hasStat1.length > 0) {
      const stats = exec.all<Record<string, unknown>>(`SELECT tbl, stat FROM sqlite_stat1`);
      for (const s of stats) {
        const tbl = asStr(s.tbl);
        const statText = asStr(s.stat);
        const firstNum = Number(statText.split(/\s+/)[0]);
        if (tbl && Number.isFinite(firstNum) && !statMap.has(tbl)) {
          statMap.set(tbl, firstNum);
        }
      }
    }
  } catch {
    statMap = new Map();
  }

  const children: CatalogNode[] = masterRows.map((row) => {
    const name = asStr(row.name);
    const masterType = asStr(row.type);
    const createSql = typeof row.sql === 'string' ? row.sql : null;
    const kind = classifySqliteRelationKind(masterType, createSql);
    const withoutRowId = isWithoutRowIdSql(createSql);

    // Quick editability summary without forcing heavy full-index introspection for every table on open
    const ref: RelationRef = { schema: 'main', name };
    let editable = kind === 'table';
    let readOnlyReason: 'view' | 'virtual-table' | undefined;
    if (kind === 'view') {
      editable = false;
      readOnlyReason = 'view';
    } else if (kind === 'virtual-table') {
      editable = false;
      readOnlyReason = 'virtual-table';
    }

    const estimatedRows =
      kind === 'table'
        ? estimateSqliteTableRows(exec, 'main', name, { statMap, withoutRowId })
        : null;

    return {
      kind,
      ref,
      editable,
      withoutRowId,
      readOnlyReason,
      estimatedRows,
    };
  });

  return [
    {
      kind: 'schema',
      name: 'main',
      children,
    },
  ];
}

/** Reads complete table detail (columns, indexes, FKs, triggers, editability, undo eligibility). */
export function buildSqliteTableDetail(
  exec: SqliteRawExecutor,
  ref: RelationRef,
): TableDetail {
  const schema = ref.schema ?? 'main';
  const quotedSchema = quoteSqliteIdent(schema);
  const quotedTable = quoteSqliteIdent(ref.name);

  const masterRows = exec.all<Record<string, unknown>>(
    `SELECT type, name, sql FROM ${quotedSchema}.sqlite_master
     WHERE type IN ('table', 'view') AND name = ?`,
    [ref.name],
  );

  const master = masterRows[0];
  if (!master) {
    throw new Error(`TABLE_NOT_FOUND:${ref.name}`);
  }

  const masterType = asStr(master.type);
  const createSql = typeof master.sql === 'string' ? master.sql : null;
  const kind = classifySqliteRelationKind(masterType, createSql);
  const withoutRowId = isWithoutRowIdSql(createSql);

  const rawCols = exec.all<Record<string, unknown>>(
    `PRAGMA ${quotedSchema}.table_xinfo(${quotedTable})`,
  );
  const columns: ColumnInfo[] = rawCols
    .filter((c) => asInt(c.hidden) === 0)
    .map((c) => {
      const pkOrder = asInt(c.pk);
      return {
        name: asStr(c.name),
        declaredType: asStr(c.type),
        nullable: asInt(c.notnull) === 0 && pkOrder === 0,
        primaryKeyOrder: pkOrder > 0 ? pkOrder : null,
        defaultExpr: typeof c.dflt_value === 'string' ? c.dflt_value : null,
      };
    });

  const rawIndexes =
    kind === 'table'
      ? exec.all<Record<string, unknown>>(`PRAGMA ${quotedSchema}.index_list(${quotedTable})`)
      : [];
  const indexes: IndexInfo[] = rawIndexes.map((idx) => {
    const idxName = asStr(idx.name);
    const idxCols = exec.all<Record<string, unknown>>(
      `PRAGMA ${quotedSchema}.index_info(${quoteSqliteIdent(idxName)})`,
    );
    const ordered = [...idxCols]
      .sort((a, b) => asInt(a.seqno) - asInt(b.seqno))
      .map((c) => (typeof c.name === 'string' ? c.name : ''))
      .filter((name) => name.length > 0);
    return {
      name: idxName,
      unique: asInt(idx.unique) === 1,
      columns: ordered,
    };
  });

  const rawFks =
    kind === 'table'
      ? exec.all<Record<string, unknown>>(`PRAGMA ${quotedSchema}.foreign_key_list(${quotedTable})`)
      : [];
  const foreignKeys: ForeignKeyInfo[] = rawFks.map((fk) => ({
    column: asStr(fk.from),
    refTable: asStr(fk.table),
    refColumn: asStr(fk.to),
    onDelete: asStr(fk.on_delete, 'NO ACTION').toUpperCase(),
  }));

  // Detect triggers attached directly to this table
  const triggerRows = exec.all<Record<string, unknown>>(
    `SELECT name FROM ${quotedSchema}.sqlite_master WHERE type = 'trigger' AND tbl_name = ?`,
    [ref.name],
  );
  const triggers = triggerRows.map((r) => asStr(r.name));

  // Detect any child tables referencing this table with ON DELETE CASCADE
  let hasCascadeDependents = false;
  if (kind === 'table') {
    const otherTables = exec.all<Record<string, unknown>>(
      `SELECT name FROM ${quotedSchema}.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`,
    );
    for (const tbl of otherTables) {
      const childName = asStr(tbl.name);
      const childFks = exec.all<Record<string, unknown>>(
        `PRAGMA ${quotedSchema}.foreign_key_list(${quoteSqliteIdent(childName)})`,
      );
      if (
        childFks.some(
          (fk) =>
            asStr(fk.table).toLowerCase() === ref.name.toLowerCase() &&
            asStr(fk.on_delete, '').toUpperCase() === 'CASCADE',
        )
      ) {
        hasCascadeDependents = true;
        break;
      }
    }
  }

  const rowidShadowed = columns.some((c) => c.name.toLowerCase() === 'rowid' && c.primaryKeyOrder === null);
  const hasRowid = kind === 'table' && !withoutRowId && !rowidShadowed && exec.canSelectRowid(schema, ref.name);
  const editability = resolveTableEditability({
    kind,
    hasRowid,
    withoutRowId,
    columns,
    indexes,
  });

  // Read-only row-address discovery for virtual tables ('rowid') and rowid-shadowed tables ('_rowid_'/'oid').
  // Strictly read-only metadata: never alters TableEditability.
  const declaredColNamesLower = new Set(rawCols.map((c) => asStr(c.name).toLowerCase()));
  let rowAddressColumn: string | undefined;
  if (!editability.editable && kind !== 'view' && !withoutRowId) {
    for (const alias of ['rowid', '_rowid_', 'oid'] as const) {
      if (declaredColNamesLower.has(alias)) continue;
      if (exec.canSelectRowid(schema, ref.name, alias)) {
        rowAddressColumn = alias;
        break;
      }
    }
  }

  const undoEligibility =
    triggers.length > 0
      ? ({ undoable: false, reason: 'table-has-triggers' } as const)
      : hasCascadeDependents
        ? ({ undoable: false, reason: 'table-has-cascade-fk' } as const)
        : ({ undoable: true } as const);

  let estimatedRows: number | null = null;
  if (kind === 'table' && hasRowid) {
    try {
      const maxRow = exec.all<Record<string, unknown>>(
        `SELECT COALESCE(MAX("rowid"), 0) AS est FROM ${quotedSchema}.${quotedTable}`,
      );
      const num = asInt(maxRow[0]?.est);
      estimatedRows = Number.isFinite(num) ? num : null;
    } catch {
      estimatedRows = null;
    }
  }

  return {
    ref: { schema, name: ref.name },
    kind,
    columns,
    foreignKeys,
    indexes,
    triggers,
    editability,
    undoEligibility,
    estimatedRows,
    rowAddressColumn,
  };
}
