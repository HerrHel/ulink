/** @vitest-environment jsdom */
import { describe, it, expect, beforeEach } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'
import BatchBottom from '../../components/shell/BatchBottom.vue'
import { useUIStore } from '../../stores/ui.js'

describe('批量操作底栏', () => {
  beforeEach(() => { setActivePinia(createPinia()) })

  it('一项都没选时移动和删除不可点，选中后可用', async () => {
    const ui = useUIStore()
    ui.batchMode = true
    const w = mount(BatchBottom)
    const btns = () => w.findAll('button').map(b => b.element.disabled)
    expect(btns()).toEqual([true, true])
    ui.batchSelected = ['b1'] as typeof ui.batchSelected
    await nextTick()
    expect(btns()).toEqual([false, false])
    await w.find('.batch-btn-delete').trigger('click')
    expect(w.emitted('batch-delete')).toHaveLength(1)
  })
})
