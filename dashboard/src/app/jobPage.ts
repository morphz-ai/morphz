interface RevisionedRow {
  id: string
  revision: number
}

/** Merge an explicitly requested page or committed receipt. A late read must
 * never replace a newer native revision or erase already accepted pages. */
export function mergeJobPage<T extends RevisionedRow>(before: readonly T[], page: readonly T[], prepend = false): T[] {
  const rows = new Map(before.map(row => [row.id, row]))
  for (const row of page) {
    if (!row.id || !Number.isSafeInteger(row.revision) || row.revision < 1) {
      throw new Error('Job metadata has an invalid identity or revision')
    }
    const current = rows.get(row.id)
    if (!current || row.revision >= current.revision) rows.set(row.id, row)
  }
  const order = prepend ? [...page, ...before] : [...before, ...page]
  return [...new Set(order.map(row => row.id))].map(id => rows.get(id)!)
}
