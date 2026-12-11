import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type { DBBatchResult, DBStatement, ScopedDB } from '@qqbot/sdk'

/**
 * 基于 Node 22+ 原生 node:sqlite (DatabaseSync(':memory:')) 的真实 SQLite 适配器，
 * 配合 createMockContext(plugin, { db, rewriteSql: true }) 验证表名隔离、DDL 压行、参数绑定与事务批处理。
 */
export function createSqliteDB(): { db: ScopedDB; raw: DatabaseSync } {
  const sqlite = new DatabaseSync(':memory:')

  const bind = (params: unknown[]): SQLInputValue[] =>
    params.map((p) => (p === undefined ? null : (p as SQLInputValue)))

  const db: ScopedDB = {
    table: (name) => `p_dice_${name}`,

    async exec(sql) {
      sqlite.exec(sql)
    },

    async run(sql, ...params) {
      const stmt = sqlite.prepare(sql)
      const res = stmt.run(...bind(params))
      return { changes: Number(res.changes) }
    },

    async all<T>(sql: string, ...params: unknown[]) {
      const stmt = sqlite.prepare(sql)
      return stmt.all(...bind(params)) as T[]
    },

    async first<T>(sql: string, ...params: unknown[]) {
      const stmt = sqlite.prepare(sql)
      const row = stmt.get(...bind(params))
      return (row ?? null) as T | null
    },

    async batch<T>(statements: readonly DBStatement[]): Promise<Array<DBBatchResult<T>>> {
      const results: Array<DBBatchResult<T>> = []
      sqlite.exec('BEGIN')
      try {
        for (const item of statements) {
          const stmt = sqlite.prepare(item.sql)
          const params = bind(item.params ?? [])
          const trimmed = item.sql.trim().toUpperCase()
          if (trimmed.startsWith('SELECT') || trimmed.startsWith('WITH') || /\bRETURNING\b/.test(trimmed)) {
            const rows = stmt.all(...params) as T[]
            results.push({ changes: 0, results: rows })
          } else {
            const res = stmt.run(...params)
            results.push({ changes: Number(res.changes), results: [] })
          }
        }
        sqlite.exec('COMMIT')
        return results
      } catch (err) {
        sqlite.exec('ROLLBACK')
        throw err
      }
    },
  }

  return { db, raw: sqlite }
}
