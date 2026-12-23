import { it, expect } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useDataStore } from '../../stores/data.js'
import { _mergeBookmarks } from '../../composables/domain/useDataIO.js'
import type { Bookmark } from '../../types.js'

for (const size of [0, 10000]) {
  for (const n of [100, 1000, 10000]) {
    it('merge ' + n + ' into ' + size, () => {
      setActivePinia(createPinia())
      const ds = useDataStore()
      const rows = Array.from({ length: size + n }, (_, i) => ({
        id: 'b' + i, title: 'Sample ' + i, url: 'https://sample.test/' + i,
        username: '', password: '', notes: '', icon: '', categoryId: 'uncategorized',
        parentId: null, order: i, useCount: 0, attributes: {}, isExpanded: false,
        createdAt: 1, updatedAt: 1,
      } satisfies Bookmark))
      ds.bookmarks = rows.slice(0, size)
      ds._syncMaps()
      const start = performance.now()
      const stats = _mergeBookmarks(ds, rows.slice(size))
      console.log({ size, n, ms: Math.round(performance.now() - start) })
      expect(stats.imported).toBe(n)
      expect(ds.bookmarks).toHaveLength(size + n)
      expect(ds._newIds.size).toBe(n)
    })
  }
}
