import { CustomSelect } from '@/components/CustomSelect'
import { useEffect, useState } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'

export function useListPage<T>(items: T[], scope: string) {
  const [selection, setSelection] = useState({ scope, index: 0 })
  const [size, setSize] = useState(25)
  const total = items.length
  const last = Math.max(0, Math.ceil(total / size) - 1)
  const index = selection.scope === scope ? Math.min(selection.index, last) : 0
  useEffect(() => {
    if (selection.scope !== scope || selection.index !== index) {
      setSelection({ scope, index })
    }
  }, [scope, index, selection])
  const start = index * size
  return {
    items: items.slice(start, start + size),
    total, size, index, last, start,
    setIndex: (next: number) => setSelection({ scope, index: next }),
    setSize: (next: number) => { setSize(next); setSelection({ scope, index: 0 }) },
  }
}

export function ListPagination({ page }: { page: ReturnType<typeof useListPage<unknown>> }) {
  if (!page.total) return null
  return (
    <footer className="studio-project-pagination">
      <span>{page.start + 1}–{Math.min(page.start + page.size, page.total)} of {page.total}</span>
      <div className="studio-rows-select"><span>Rows</span><CustomSelect value={String(page.size)} label="Rows per page" options={['10', '25', '50', '100']} onChange={(value) => page.setSize(Number(value))} /></div>
      <button type="button" className="studio-utility" aria-label="Previous page" disabled={!page.index} onClick={() => page.setIndex(page.index - 1)}><ChevronLeft size={16} /></button>
      <button type="button" className="studio-utility" aria-label="Next page" disabled={page.index >= page.last} onClick={() => page.setIndex(page.index + 1)}><ChevronRight size={16} /></button>
    </footer>
  )
}
