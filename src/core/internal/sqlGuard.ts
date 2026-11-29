/**
 * Lexer-based SQL statement splitter and Risk Class classifier.
 * Never relies on naive regexes over raw SQL strings: strips comments and tracks
 * quoted literals / identifiers / Postgres dollar-quoted strings before classification.
 */

import type { DialectId, RiskClass } from '../../shared/sqlTypes';

export interface SqlToken {
  readonly kind: 'word' | 'symbol' | 'string' | 'ident' | 'number';
  readonly value: string;
  readonly upper: string;
  readonly start: number;
  readonly end: number;
}

export interface ClassifiedStatement {
  readonly index: number;
  readonly sql: string;
  readonly riskClass: RiskClass;
  readonly leadingKeyword: string;
  readonly reason: string;
  readonly isDdl: boolean;
  readonly isQueryLike: boolean;
  readonly checkImpactTable?: string;
  readonly dropTargetName?: string;
  readonly blockedRule?: string;
}

export interface SqlGuardReport {
  readonly statements: readonly ClassifiedStatement[];
  readonly maxRiskClass: RiskClass;
  readonly hasDdl: boolean;
  readonly blockedStatement: ClassifiedStatement | null;
}

const RISK_PRIORITY: Readonly<Record<RiskClass, number>> = {
  safe: 0,
  write: 1,
  dangerous: 2,
  blocked: 3,
};

function isWordStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code > 127
  );
}

function isWordPart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return isWordStart(ch) || (code >= 48 && code <= 57);
}

function isDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

function readDelimited(
  sql: string,
  start: number,
  closeChar: string,
  escapeWithBackslash: boolean,
): { readonly end: number; readonly content: string } {
  let i = start + 1;
  let content = '';
  while (i < sql.length) {
    const ch = sql[i] ?? '';
    if (escapeWithBackslash && ch === '\\' && i + 1 < sql.length) {
      content += sql[i + 1] ?? '';
      i += 2;
      continue;
    }
    if (ch === closeChar) {
      if (sql[i + 1] === closeChar) {
        content += closeChar;
        i += 2;
        continue;
      }
      return { end: i + 1, content };
    }
    content += ch;
    i++;
  }
  return { end: sql.length, content };
}

function matchDollarQuoteTag(sql: string, start: number): string | null {
  if (sql[start] !== '$') return null;
  let i = start + 1;
  while (i < sql.length) {
    const ch = sql[i] ?? '';
    if (ch === '$') {
      return sql.slice(start, i + 1);
    }
    if (!isWordPart(ch) && i === start + 1) return null;
    if (!isWordPart(ch)) return null;
    i++;
  }
  return null;
}

/** Tokenizes SQL into statements split on top-level semicolons, ignoring comments and quotes. */
export function splitAndTokenizeSql(
  sql: string,
  dialect: DialectId = 'sqlite',
): readonly { readonly sql: string; readonly tokens: readonly SqlToken[] }[] {
  const statements: { sql: string; tokens: SqlToken[] }[] = [];
  let currentTokens: SqlToken[] = [];
  let stmtStart = 0;
  let i = 0;

  while (i < sql.length) {
    const ch = sql[i] ?? '';
    const next = sql[i + 1] ?? '';

    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i++;
      continue;
    }

    // Line comments: -- or # (MySQL)
    if ((ch === '-' && next === '-') || (dialect === 'mysql' && ch === '#')) {
      while (i < sql.length && sql[i] !== '\n') i++;
      continue;
    }

    // Block comment /* ... */
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) {
        i++;
      }
      i = Math.min(sql.length, i + 2);
      continue;
    }

    // String literal '...'
    if (ch === "'") {
      const { end, content } = readDelimited(sql, i, "'", dialect === 'mysql');
      currentTokens.push({ kind: 'string', value: content, upper: content.toUpperCase(), start: i, end });
      i = end;
      continue;
    }

    // Double-quoted identifier "..."
    if (ch === '"') {
      const { end, content } = readDelimited(sql, i, '"', false);
      currentTokens.push({ kind: 'ident', value: content, upper: content.toUpperCase(), start: i, end });
      i = end;
      continue;
    }

    // Backtick identifier `...`
    if (ch === '`') {
      const { end, content } = readDelimited(sql, i, '`', false);
      currentTokens.push({ kind: 'ident', value: content, upper: content.toUpperCase(), start: i, end });
      i = end;
      continue;
    }

    // Bracket identifier [...] (SQLite)
    if (ch === '[' && dialect === 'sqlite') {
      const closeIdx = sql.indexOf(']', i + 1);
      const end = closeIdx === -1 ? sql.length : closeIdx + 1;
      const content = sql.slice(i + 1, closeIdx === -1 ? sql.length : closeIdx);
      currentTokens.push({ kind: 'ident', value: content, upper: content.toUpperCase(), start: i, end });
      i = end;
      continue;
    }

    // Postgres dollar-quoted string $tag$...$tag$
    if (dialect === 'postgres' && ch === '$') {
      const tag = matchDollarQuoteTag(sql, i);
      if (tag) {
        const closeIdx = sql.indexOf(tag, i + tag.length);
        const end = closeIdx === -1 ? sql.length : closeIdx + tag.length;
        const content = sql.slice(i + tag.length, closeIdx === -1 ? sql.length : closeIdx);
        currentTokens.push({ kind: 'string', value: content, upper: content.toUpperCase(), start: i, end });
        i = end;
        continue;
      }
    }

    // Semicolon statement delimiter
    if (ch === ';') {
      const raw = sql.slice(stmtStart, i).trim();
      if (currentTokens.length > 0 && raw.length > 0) {
        statements.push({ sql: raw, tokens: currentTokens });
      }
      currentTokens = [];
      i++;
      stmtStart = i;
      continue;
    }

    // Numbers
    if (isDigit(ch)) {
      const start = i;
      while (i < sql.length && (isWordPart(sql[i] ?? '') || sql[i] === '.')) i++;
      const value = sql.slice(start, i);
      currentTokens.push({ kind: 'number', value, upper: value.toUpperCase(), start, end: i });
      continue;
    }

    // Words / keywords
    if (isWordStart(ch)) {
      const start = i;
      while (i < sql.length && isWordPart(sql[i] ?? '')) i++;
      const value = sql.slice(start, i);
      currentTokens.push({ kind: 'word', value, upper: value.toUpperCase(), start, end: i });
      continue;
    }

    // Single-character symbol
    currentTokens.push({ kind: 'symbol', value: ch, upper: ch, start: i, end: i + 1 });
    i++;
  }

  const trailing = sql.slice(stmtStart).trim();
  if (currentTokens.length > 0 && trailing.length > 0) {
    statements.push({ sql: trailing, tokens: currentTokens });
  }
  return statements;
}

function hasTopLevelKeyword(tokens: readonly SqlToken[], targetUpper: string): boolean {
  let depth = 0;
  for (const tok of tokens) {
    if (tok.kind === 'symbol') {
      if (tok.value === '(') depth++;
      else if (tok.value === ')') depth = Math.max(0, depth - 1);
    } else if (depth === 0 && tok.kind === 'word' && tok.upper === targetUpper) {
      return true;
    }
  }
  return false;
}

function extractTargetAfterKeyword(tokens: readonly SqlToken[], ...keywords: string[]): string | undefined {
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok || tok.kind !== 'word') continue;
    if (!keywords.includes(tok.upper)) continue;

    let j = i + 1;
    // Skip IF [NOT] EXISTS or FROM
    while (j < tokens.length) {
      const t = tokens[j];
      if (!t) break;
      if (t.kind === 'word' && ['IF', 'NOT', 'EXISTS', 'FROM', 'LOW_PRIORITY', 'IGNORE'].includes(t.upper)) {
        j++;
        continue;
      }
      break;
    }

    const firstName = tokens[j];
    if (!firstName || (firstName.kind !== 'word' && firstName.kind !== 'ident')) return undefined;
    // Handle schema.table
    if (tokens[j + 1]?.kind === 'symbol' && tokens[j + 1]?.value === '.') {
      const secondName = tokens[j + 2];
      if (secondName && (secondName.kind === 'word' || secondName.kind === 'ident')) {
        return secondName.value;
      }
    }
    return firstName.value;
  }
  return undefined;
}

function containsExtensionLoaderCall(tokens: readonly SqlToken[]): boolean {
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok?.kind === 'word' && tok.upper === 'LOAD_EXTENSION') {
      return true;
    }
  }
  return false;
}

function classifyWithCte(
  index: number,
  stmtSql: string,
  tokens: readonly SqlToken[],
): ClassifiedStatement {
  // Walk past CTE definitions at depth 0 to find the main statement verb
  let depth = 0;
  let seenMutationVerb: string | null = null;
  let mainVerb = 'SELECT';

  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok) continue;
    if (tok.kind === 'symbol') {
      if (tok.value === '(') depth++;
      else if (tok.value === ')') depth = Math.max(0, depth - 1);
      continue;
    }
    if (tok.kind === 'word' && ['INSERT', 'UPDATE', 'DELETE', 'REPLACE', 'MERGE'].includes(tok.upper)) {
      seenMutationVerb = tok.upper;
      if (depth === 0) mainVerb = tok.upper;
    } else if (depth === 0 && tok.kind === 'word' && ['SELECT', 'VALUES'].includes(tok.upper)) {
      // Top-level SELECT after CTE list ends
      const prev = tokens[i - 1];
      if (prev?.kind === 'symbol' && prev.value === ')') {
        mainVerb = tok.upper;
        break;
      }
    }
  }

  if (seenMutationVerb || mainVerb !== 'SELECT') {
    return {
      index,
      sql: stmtSql,
      riskClass: 'write',
      leadingKeyword: 'WITH',
      reason: `CTE contains ${seenMutationVerb ?? mainVerb} mutation`,
      isDdl: false,
      isQueryLike: false,
    };
  }

  return {
    index,
    sql: stmtSql,
    riskClass: 'safe',
    leadingKeyword: 'WITH',
    reason: 'Read-only CTE query',
    isDdl: false,
    isQueryLike: true,
  };
}

function classifyPragma(index: number, stmtSql: string, tokens: readonly SqlToken[]): ClassifiedStatement {
  // Check for PRAGMA [schema.]name [= value | (value)]
  let nameIdx = 1;
  if (tokens[2]?.kind === 'symbol' && tokens[2]?.value === '.') {
    nameIdx = 3;
  }
  const pragmaName = tokens[nameIdx]?.upper ?? '';
  const nextTok = tokens[nameIdx + 1];

  if (pragmaName === 'WRITABLE_SCHEMA') {
    return {
      index,
      sql: stmtSql,
      riskClass: 'blocked',
      leadingKeyword: 'PRAGMA',
      reason: 'PRAGMA writable_schema is blocked for database integrity',
      isDdl: false,
      isQueryLike: false,
      blockedRule: 'PRAGMA_WRITABLE_SCHEMA',
    };
  }

  // PRAGMA wal_checkpoint / shrink_memory / optimize / etc. or PRAGMA x = y are state-changing writes
  const hasAssignment = nextTok?.kind === 'symbol' && nextTok.value === '=';
  const hasArgCall = nextTok?.kind === 'symbol' && nextTok.value === '(';
  const writePragmas = new Set(['WAL_CHECKPOINT', 'VACUUM', 'REINDEX', 'OPTIMIZE', 'SHRINK_MEMORY', 'INCREMENTAL_VACUUM']);
  const readOnlyCallPragmas = new Set([
    'TABLE_INFO',
    'TABLE_XINFO',
    'INDEX_LIST',
    'INDEX_INFO',
    'INDEX_XINFO',
    'FOREIGN_KEY_LIST',
    'COLLATION_LIST',
    'DATABASE_LIST',
    'FUNCTION_LIST',
    'MODULE_LIST',
    'PRAGMA_LIST',
    'INTEGRITY_CHECK',
    'QUICK_CHECK',
    'FOREIGN_KEY_CHECK',
  ]);

  if (hasAssignment || writePragmas.has(pragmaName) || (hasArgCall && !readOnlyCallPragmas.has(pragmaName))) {
    return {
      index,
      sql: stmtSql,
      riskClass: 'write',
      leadingKeyword: 'PRAGMA',
      reason: `Mutating PRAGMA ${pragmaName}`,
      isDdl: false,
      isQueryLike: false,
    };
  }

  return {
    index,
    sql: stmtSql,
    riskClass: 'safe',
    leadingKeyword: 'PRAGMA',
    reason: 'Read-only PRAGMA inspection',
    isDdl: false,
    isQueryLike: true,
  };
}

function classifyStatement(
  index: number,
  stmtSql: string,
  tokens: readonly SqlToken[],
  dialect: DialectId,
): ClassifiedStatement {
  const first = tokens[0];
  if (!first || first.kind !== 'word') {
    return {
      index,
      sql: stmtSql,
      riskClass: 'blocked',
      leadingKeyword: first?.value ?? '',
      reason: 'Unrecognized statement syntax',
      isDdl: false,
      isQueryLike: false,
      blockedRule: 'UNRECOGNIZED_SYNTAX',
    };
  }

  const kw = first.upper;

  if (containsExtensionLoaderCall(tokens)) {
    return {
      index,
      sql: stmtSql,
      riskClass: 'blocked',
      leadingKeyword: kw,
      reason: 'Extension loading is blocked',
      isDdl: false,
      isQueryLike: false,
      blockedRule: 'LOAD_EXTENSION',
    };
  }

  if (kw === 'ATTACH' || kw === 'DETACH') {
    return {
      index,
      sql: stmtSql,
      riskClass: 'blocked',
      leadingKeyword: kw,
      reason: `${kw} DATABASE is not supported`,
      isDdl: false,
      isQueryLike: false,
      blockedRule: `${kw}_BLOCKED`,
    };
  }

  if (kw === 'SELECT' || kw === 'VALUES' || kw === 'SHOW' || kw === 'DESCRIBE' || kw === 'DESC') {
    return {
      index,
      sql: stmtSql,
      riskClass: 'safe',
      leadingKeyword: kw,
      reason: 'Read-only query',
      isDdl: false,
      isQueryLike: true,
    };
  }

  if (kw === 'EXPLAIN') {
    // Analyze inner statement if EXPLAIN QUERY PLAN / EXPLAIN <stmt>
    const innerOffset = tokens[1]?.upper === 'QUERY' && tokens[2]?.upper === 'PLAN' ? 3 : 1;
    const innerTokens = tokens.slice(innerOffset);
    if (innerTokens.length > 0) {
      const inner = classifyStatement(index, stmtSql, innerTokens, dialect);
      if (inner.riskClass === 'blocked') return inner;
    }
    return {
      index,
      sql: stmtSql,
      riskClass: 'safe',
      leadingKeyword: 'EXPLAIN',
      reason: 'Query plan inspection',
      isDdl: false,
      isQueryLike: true,
    };
  }

  if (kw === 'WITH') {
    return classifyWithCte(index, stmtSql, tokens);
  }

  if (kw === 'PRAGMA' && dialect === 'sqlite') {
    return classifyPragma(index, stmtSql, tokens);
  }

  if (kw === 'INSERT' || kw === 'REPLACE') {
    return {
      index,
      sql: stmtSql,
      riskClass: 'write',
      leadingKeyword: kw,
      reason: 'Row insertion',
      isDdl: false,
      isQueryLike: hasTopLevelKeyword(tokens, 'RETURNING'),
    };
  }

  if (kw === 'UPDATE' || kw === 'DELETE') {
    const hasWhere = hasTopLevelKeyword(tokens, 'WHERE');
    const target = kw === 'UPDATE'
      ? extractTargetAfterKeyword(tokens, 'UPDATE')
      : extractTargetAfterKeyword(tokens, 'DELETE');
    if (!hasWhere) {
      return {
        index,
        sql: stmtSql,
        riskClass: 'dangerous',
        leadingKeyword: kw,
        reason: `${kw} without WHERE clause affects all rows`,
        isDdl: false,
        isQueryLike: hasTopLevelKeyword(tokens, 'RETURNING'),
        checkImpactTable: target,
      };
    }
    return {
      index,
      sql: stmtSql,
      riskClass: 'write',
      leadingKeyword: kw,
      reason: `Filtered ${kw}`,
      isDdl: false,
      isQueryLike: hasTopLevelKeyword(tokens, 'RETURNING'),
      checkImpactTable: target,
    };
  }

  if (kw === 'DROP') {
    const objType = tokens[1]?.kind === 'word' ? tokens[1].upper : 'OBJECT';
    const targetName = extractTargetAfterKeyword(tokens, 'TABLE', 'INDEX', 'VIEW', 'TRIGGER');
    return {
      index,
      sql: stmtSql,
      riskClass: 'dangerous',
      leadingKeyword: 'DROP',
      reason: `DROP ${objType} permanently deletes schema object`,
      isDdl: true,
      isQueryLike: false,
      dropTargetName: targetName,
    };
  }

  if (kw === 'ALTER' || kw === 'TRUNCATE') {
    return {
      index,
      sql: stmtSql,
      riskClass: 'dangerous',
      leadingKeyword: kw,
      reason: `${kw} modifies schema or wipes table`,
      isDdl: true,
      isQueryLike: false,
    };
  }

  if (kw === 'CREATE') {
    return {
      index,
      sql: stmtSql,
      riskClass: 'write',
      leadingKeyword: 'CREATE',
      reason: 'Creates schema object',
      isDdl: true,
      isQueryLike: false,
    };
  }

  if (kw === 'VACUUM' || kw === 'REINDEX' || kw === 'ANALYZE') {
    return {
      index,
      sql: stmtSql,
      riskClass: 'write',
      leadingKeyword: kw,
      reason: `Database maintenance (${kw})`,
      isDdl: false,
      isQueryLike: false,
    };
  }

  if (kw === 'BEGIN' || kw === 'COMMIT' || kw === 'END' || kw === 'ROLLBACK' || kw === 'SAVEPOINT' || kw === 'RELEASE') {
    return {
      index,
      sql: stmtSql,
      riskClass: 'blocked',
      leadingKeyword: kw,
      reason: 'Explicit transaction control inside SQL runner is managed automatically by the session',
      isDdl: false,
      isQueryLike: false,
      blockedRule: 'MANUAL_TX_CONTROL',
    };
  }

  return {
    index,
    sql: stmtSql,
    riskClass: 'blocked',
    leadingKeyword: kw,
    reason: `Unsupported or disallowed SQL verb: ${kw}`,
    isDdl: false,
    isQueryLike: false,
    blockedRule: 'UNSUPPORTED_VERB',
  };
}

/** Classifies a full SQL script into statement-level and worst-case Risk Class. */
export function guardSqlScript(sql: string, dialect: DialectId = 'sqlite'): SqlGuardReport {
  const parsed = splitAndTokenizeSql(sql, dialect);
  const statements = parsed.map((entry, idx) => classifyStatement(idx, entry.sql, entry.tokens, dialect));

  let maxRiskClass: RiskClass = 'safe';
  let hasDdl = false;
  let blockedStatement: ClassifiedStatement | null = null;

  for (const stmt of statements) {
    if (RISK_PRIORITY[stmt.riskClass] > RISK_PRIORITY[maxRiskClass]) {
      maxRiskClass = stmt.riskClass;
    }
    if (stmt.isDdl) hasDdl = true;
    if (stmt.riskClass === 'blocked' && !blockedStatement) {
      blockedStatement = stmt;
    }
  }

  return {
    statements,
    maxRiskClass,
    hasDdl,
    blockedStatement,
  };
}
