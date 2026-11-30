import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Link, useNavigate } from '@tanstack/react-router'
import { Upload, X } from 'lucide-react'
import { toast } from 'sonner'
import { CustomSelect } from './CustomSelect'
import { ontologyApi } from '../lib/api/ontologiesApi'

const documentTypes = ['Specification', 'Policy', 'Rulebook', 'Glossary', 'Compliance', 'Contract', 'Other']
const metadataFields = [
  { key: 'owner', label: 'Owner', type: 'text', placeholder: 'e.g. Payroll Operations' },
  { key: 'department', label: 'Department', type: 'text', placeholder: 'e.g. Finance' },
  { key: 'version', label: 'Version', type: 'text', placeholder: 'e.g. 2.1' },
  { key: 'effective_date', label: 'Effective date', type: 'date' },
  { key: 'language', label: 'Language', type: 'text', placeholder: 'e.g. English' },
  { key: 'tags', label: 'Tags', type: 'text', placeholder: 'e.g. payroll, compliance' },
] as const

export function OntologyKnowledgeUpload({ ontologyId, name, selector }: { ontologyId: string; name: string; selector: ReactNode }) {
  const navigate = useNavigate()
  const [file, setFile] = useState<File>()
  const [type, setType] = useState('Specification')
  const [busy, setBusy] = useState(false)
  const pending = useRef<AbortController | null>(null)
  const [error, setError] = useState('')
  const [timedOut, setTimedOut] = useState(false)
  useEffect(() => () => pending.current?.abort(), [])

  function pickFile(next?: File) {
    setError('')
    setTimedOut(false)
    if (next && (!next.name.toLowerCase().endsWith('.pdf') || next.size > 20 * 1024 * 1024 || !next.size)) {
      setFile(undefined)
      setError('Choose a non-empty PDF of 20 MB or less.')
      return
    }
    setFile(next)
  }

  async function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!file || pending.current) return
    const request = new AbortController()
    pending.current = request
    setBusy(true)
    setError('')
    setTimedOut(false)
    const form = new FormData(event.currentTarget)
    const title = String(form.get('title') || '').trim() || file.name
    const metadata = Object.fromEntries([...metadataFields.map(({ key }) => key), 'notes'].flatMap((key) => {
      const value = String(form.get(key) || '').trim()
      return value ? [[key, value]] : []
    }))
    const deadline = AbortSignal.timeout(105_000)
    try {
      await ontologyApi.uploadDocument(ontologyId, file, title, {
        documentType: type.toUpperCase(), metadata, signal: AbortSignal.any([request.signal, deadline]),
      })
      if (request.signal.aborted) return
      toast.success('PDF indexed')
      await navigate({ to: '/ontology/knowledge', search: { version_id: ontologyId } })
    } catch (failure) {
      if (request.signal.aborted) return
      setTimedOut(deadline.aborted)
      setError(deadline.aborted ? 'Indexing took longer than expected. Check the library before uploading again.'
        : failure instanceof Error ? failure.message : 'Could not index the PDF.')
    } finally {
      pending.current = null
      if (!request.signal.aborted) setBusy(false)
    }
  }

  return (
    <section className="studio-knowledge" aria-label="Upload PDF">
      <header>
        <div className="studio-knowledge-mark"><Upload size={18} /></div>
        <div><h1>Upload PDF</h1><p>{name}</p></div>
        <div className="studio-knowledge-page-actions">
          <div className="studio-knowledge-selector" inert={busy}>{selector}</div>
          <Link to="/ontology/knowledge" search={{ version_id: ontologyId }} className="studio-utility">View library</Link>
        </div>
      </header>
      <form onSubmit={upload} className="studio-panel studio-form-section studio-ontology-upload studio-ontology-form">
        <fieldset disabled={busy} className="studio-form-grid">
          <legend className="sr-only">PDF and document metadata</legend>
          <div className="studio-ontology-upload-wide"><PdfPicker file={file} onChange={pickFile} disabled={busy} /></div>
          <label>Title <input name="title" maxLength={180} placeholder="e.g. Payroll Processing Policy" /></label>
          <div><span className="block text-sm font-medium">Document type</span>
            <CustomSelect label="Document type" value={type} options={documentTypes} onChange={setType} disabled={busy} />
          </div>
          {metadataFields.map((field) => <label key={field.key}>{field.label}<input name={field.key} type={field.type} maxLength={200} placeholder={'placeholder' in field ? field.placeholder : undefined} /></label>)}
          <label className="studio-ontology-upload-wide">Notes<textarea name="notes" rows={3} maxLength={1000} placeholder="e.g. Replaces the previous payroll policy for monthly runs." /></label>
        </fieldset>
        {error && <p className="studio-knowledge-error" role="alert">{error}{timedOut && <Link className="ml-2 underline" to="/ontology/knowledge" search={{ version_id: ontologyId }}>Check library</Link>}</p>}
        {busy && <p role="status" className="text-sm text-muted-foreground">Indexing PDF and saving searchable excerpts…</p>}
        <button type="submit" className="studio-architect-button justify-self-start" disabled={busy || !file}><Upload size={15} />{busy ? 'Indexing…' : 'Upload and index'}</button>
      </form>
    </section>
  )
}

function PdfPicker({ file, onChange, disabled }: { file?: File; onChange: (file?: File) => void; disabled: boolean }) {
  const input = useRef<HTMLInputElement>(null)
  const [dragging, setDragging] = useState(false)
  return (
    <div className="studio-pdf-picker" data-dragging={dragging}
      onDragOver={(event) => { event.preventDefault(); if (!disabled) setDragging(true) }}
      onDragLeave={() => setDragging(false)}
      onDrop={(event) => { event.preventDefault(); setDragging(false); if (!disabled) onChange(event.dataTransfer.files[0]) }}>
      <input ref={input} type="file" accept=".pdf,application/pdf" tabIndex={-1} hidden disabled={disabled}
        onChange={(event) => { onChange(event.target.files?.[0]); event.target.value = '' }} />
      <button type="button" className="studio-pdf-trigger" disabled={disabled} onClick={() => input.current?.click()}>
        <Upload size={20} /><span><strong>{file?.name || 'Choose a PDF'}</strong><small>{file ? `${(file.size / (1024 * 1024)).toFixed(2)} MB · Choose a different file` : 'Or drop it here · Up to 20 MB'}</small></span>
      </button>
      {file && <button type="button" className="studio-utility" disabled={disabled} aria-label="Clear PDF selection" onClick={() => onChange()}><X size={15} /></button>}
    </div>
  )
}
