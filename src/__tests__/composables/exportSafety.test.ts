/**
 * 导出安全：CSV 公式转义与带逗号标签往返、导入编码识别、私密空间导出前确认
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ files: [] as string[], confirm: vi.fn() }))
vi.mock('../../lib/toast.js', () => ({ toast: vi.fn(), toastWithAction: vi.fn(), showConfirm: h.confirm }))
vi.mock('../../lib/download.js', () => ({ downloadFile: (_n: string, content: string) => { h.files.push(content) }, dateStamp: () => '2026-01-01' }))

import { exportCSV, exportData, exportHTML } from '../../composables/domain/useDataIO.js'
import { parseCSV, decodeImportBytes, escapeCsvFormula, importedTagName } from '../../lib/importParse.js'
import { useDataStore } from '../../stores/data.js'
import { useUIStore } from '../../stores/ui.js'

beforeEach(() => { h.files.length = 0; h.confirm.mockReset() })

const add = (over: object) => useDataStore().addBookmark({
  id: 'a', title: 'a', url: 'https://a.example/', username: '', password: '', notes: '', icon: '',
  categoryId: 'uncategorized', parentId: null, order: 0, useCount: 0, attributes: {}, isExpanded: false,
  createdAt: 1, updatedAt: 1, ...over,
} as never)

describe('CSV', () => {
  it('公式开头的内容加单引号，导回后原样', () => {
    const ds = useDataStore()
    ds.addAttribute({ id: 't1', name: '读书,笔记', type: 'boolean' } as never)
    ds.addAttribute({ id: 't2', name: 'A;B|C\\D', type: 'boolean' } as never)
    add({ title: '=HYPERLINK("https://x.example")', notes: '- 第一条', attributes: { t1: true, t2: true } })
    exportCSV()
    const csv = h.files[0]
    expect(csv).toContain(`"'=HYPERLINK(""https://x.example"")"`)
    expect(csv).toContain(`"'- 第一条"`)

    const [row] = parseCSV(csv)
    expect(row.title).toBe('=HYPERLINK("https://x.example")')
    expect(row.notes).toBe('- 第一条')
    expect(Object.keys(row.attributes).map(importedTagName)).toEqual(['读书,笔记', 'A;B|C\\D'])
  })

  it('本来就以单引号加符号开头的内容也能原样往返', () => {
    for (const value of ["'=1", "'普通引号", '@x', '+1']) {
      const [row] = parseCSV(`title,url\n"${escapeCsvFormula(value)}",https://a.example`)
      expect(row.title).toBe(value)
    }
  })
})

describe('导入文件编码', () => {
  const bytes = (...n: number[]) => new Uint8Array(n).buffer
  it('UTF-8、GBK、UTF-16、西欧编码', () => {
    expect(decodeImportBytes(new TextEncoder().encode('中文').buffer as ArrayBuffer)).toBe('中文')
    expect(decodeImportBytes(bytes(0xEF, 0xBB, 0xBF, 0x61))).toBe('a')
    expect(decodeImportBytes(bytes(0xD6, 0xD0, 0xCE, 0xC4))).toBe('中文')
    expect(decodeImportBytes(bytes(0xFF, 0xFE, 0x2D, 0x4E))).toBe('中')
    expect(decodeImportBytes(bytes(0x63, 0x61, 0x66, 0xE9, 0x2C))).toBe('café,')
  })
})

describe('私密空间导出', () => {
  it('不同意就不生成文件', async () => {
    add({})
    useUIStore().curSpace = 'vault'
    h.confirm.mockResolvedValue(false)
    expect(await exportData()).toBe(false)
    expect(await exportHTML()).toBe(false)
    expect(h.files).toEqual([])
  })

  it('同意后生成；确认期间离开私密空间则不生成', async () => {
    add({})
    const ui = useUIStore()
    ui.curSpace = 'vault'
    h.confirm.mockResolvedValue(true)
    expect(await exportCSV()).toBe(true)
    h.confirm.mockImplementation(async () => { ui.curSpace = 'main'; return true })
    expect(await exportCSV()).toBe(false)
    expect(h.files).toHaveLength(1)
  })

  it('主空间不询问', () => {
    add({})
    expect(exportData()).toBe(true)
    expect(h.confirm).not.toHaveBeenCalled()
  })
})
