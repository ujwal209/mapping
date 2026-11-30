import { useState } from 'react'
import { toast } from 'sonner'

export function MappingRegistryActions({ name, onRename, onDelete }: {
  name: string
  onRename: (name: string) => Promise<void>
  onDelete: () => Promise<void>
}) {
  const [action, setAction] = useState<'rename' | 'delete'>()
  const [draft, setDraft] = useState(name)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function submit() {
    if (!action || busy) return
    setBusy(true)
    setError('')
    try {
      if (action === 'rename') await onRename(draft.trim())
      else await onDelete()
      toast.success(action === 'rename' ? 'Mapping renamed.' : 'Mapping deleted.')
      setAction(undefined)
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Could not update the mapping.')
    } finally {
      setBusy(false)
    }
  }

  return <div className="flex min-w-0 flex-wrap justify-end gap-2 text-left" onClick={event => event.stopPropagation()}>
    {!action ? <>
      <button type="button" className="studio-utility" aria-label={`Rename ${name}`}
        onClick={() => { setDraft(name); setAction('rename') }}>Rename</button>
      <button type="button" className="studio-utility text-destructive" aria-label={`Delete ${name}`}
        onClick={() => setAction('delete')}>Delete</button>
    </> : <form className="w-full min-w-0 space-y-2 rounded-md bg-muted/60 p-2"
      onSubmit={event => { event.preventDefault(); void submit() }}>
      {action === 'rename' ? <input autoFocus required maxLength={160} aria-label="Mapping name"
        className="w-full rounded bg-background px-2 py-1" value={draft} disabled={busy}
        onChange={event => setDraft(event.target.value)} /> :
        <p className="break-words">Delete “{name}”?</p>}
      {error && <p className="break-words text-destructive" role="alert">{error}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" className="studio-utility" disabled={busy}
          onClick={() => { setAction(undefined); setError('') }}>Cancel</button>
        <button type="submit" className={`studio-utility ${action === 'delete' ? 'text-destructive' : 'text-primary'}`}
          disabled={busy || (action === 'rename' && (!draft.trim() || draft.trim() === name))}>
          {busy ? 'Working…' : action === 'delete' ? 'Confirm delete' : 'Save name'}
        </button>
      </div>
    </form>}
  </div>
}
