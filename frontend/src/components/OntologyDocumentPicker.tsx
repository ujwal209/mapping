import { WorkspaceLoading } from '@/components/WorkspaceLoading'
import { useEffect, useRef, useState } from 'react'
import { FileText, X } from 'lucide-react'
import { ontologyApi, type OntologyDocument } from '../lib/api/ontologiesApi'
import { ListPagination, useListPage } from './ListPagination'

export function OntologyDocumentPicker({ ontologyId, selected, onApply, onClose }: {
  ontologyId: string
  selected: string[]
  onApply: (ids: string[]) => void
  onClose: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [docs, setDocs] = useState<OntologyDocument[] | null>(null)
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [ids, setIds] = useState(selected)
  const page = useListPage((docs ?? []).filter((doc) => `${doc.title} ${doc.file_name ?? ''}`.toLowerCase().includes(query.trim().toLowerCase())), query)

  useEffect(() => {
    dialog.current?.showModal()
    const controller = new AbortController()
    ontologyApi.documents(ontologyId, AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]))
      .then((items) => {
        if (controller.signal.aborted) return
        const indexed = items.filter((doc) => doc.search_ready && doc.chunk_count > 0)
        setDocs(indexed)
        setIds((current) => current.filter((id) => indexed.some((item) => item.document_id === id)))
      })
      .catch((err: unknown) => { if (!controller.signal.aborted) setError(err instanceof Error ? err.message : 'Could not load the library.') })
    return () => controller.abort()
  }, [ontologyId])

  return (
    <dialog ref={dialog} className="studio-document-picker" aria-labelledby="ontology-picker-title"
      onCancel={(event) => { event.preventDefault(); onClose() }}>
      <header className="flex items-center justify-between gap-3">
        <div><h2 id="ontology-picker-title" className="text-lg font-semibold">Knowledge Base library</h2><p className="text-xs text-muted-foreground">Select up to 25 PDFs for Ask AI to reference.</p></div>
        <button type="button" className="studio-utility" aria-label="Close library" onClick={onClose}><X size={16} /></button>
      </header>
      <input autoFocus className="studio-kb-question bg-muted" aria-label="Search library" placeholder="Search by title or filename" value={query} onChange={(event) => setQuery(event.target.value)} />
      <div className="max-h-[45dvh] overflow-auto">
        {error && <p role="alert">{error}</p>}
        {!docs && !error && <WorkspaceLoading label="Loading document library…" embedded />}
        {docs && !page.total && <p>{docs.length ? 'No matching documents.' : 'No indexed PDFs in this ontology.'}</p>}
        {page.items.map((doc) => (
          <label className="studio-kb-document" key={doc.document_id}>
            <input type="checkbox" checked={ids.includes(doc.document_id)} disabled={ids.length >= 25 && !ids.includes(doc.document_id)}
              onChange={(event) => setIds((current) => event.target.checked ? [...current, doc.document_id] : current.filter((id) => id !== doc.document_id))} />
            <FileText size={15} aria-hidden="true" /><span>{doc.title}{doc.file_name && doc.file_name !== doc.title && <small>{doc.file_name}</small>}</span>
          </label>
        ))}
      </div>
      <ListPagination page={page} />
      <footer className="flex items-center justify-between gap-2">
        <button type="button" className="studio-utility" onClick={() => setIds([])} disabled={!ids.length}>Clear selection</button>
        <button type="button" className="studio-architect-button" onClick={() => onApply(ids)} disabled={!docs}>Use selected documents ({ids.length})</button>
      </footer>
    </dialog>
  )
}
