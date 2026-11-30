import { useEffect } from 'react'
import { AlertTriangle, Loader2, X } from 'lucide-react'

interface ConfirmDeleteModalProps {
  open: boolean
  title: string
  description: string
  confirmLabel?: string
  loading?: boolean
  confirmation?: { expected: string; value: string; onChange: (value: string) => void }
  error?: string
  loadingLabel?: string
  onConfirm: () => void
  onClose: () => void
}

export function ConfirmDeleteModal({
  open,
  title,
  description,
  confirmLabel = 'Delete Connector',
  loading = false,
  confirmation,
  error,
  loadingLabel = "Deleting…",
  onConfirm,
  onClose,
}: ConfirmDeleteModalProps) {
  useEffect(() => {
    if (!open) return
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !loading) onClose()
    }
    window.addEventListener('keydown', handleKey)
    return () => window.removeEventListener('keydown', handleKey)
  }, [open, loading, onClose])

  if (!open) return null

  return (
    <div
      onClick={() => !loading && onClose()}
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/40 p-4 backdrop-blur-[1.5px] animate-in fade-in duration-150"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="confirm-modal-title"
        className="w-full max-w-md rounded-xl border border-border bg-background shadow-2xl overflow-hidden"
      >
        <div className="flex items-start justify-between gap-3 px-5 pt-5 pb-4">
          <div className="flex items-start gap-3">
            <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-rose-200 bg-rose-50 text-rose-600">
              <AlertTriangle className="h-4 w-4" />
            </div>
            <div>
              <h3
                id="confirm-modal-title"
                className="text-[15px] font-semibold text-foreground"
              >
                {title}
              </h3>
              <p className="mt-1 text-[13px] leading-relaxed text-muted-foreground">
                {description}
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={loading}
            onClick={onClose}
            className="inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {confirmation && <label className="block space-y-2 px-5 pb-4 text-sm">
          <span>Type the exact table name to confirm.</span>
          <input value={confirmation.value} onChange={event => confirmation.onChange(event.target.value)}
            disabled={loading} className="w-full rounded-md bg-muted px-3 py-2 font-mono outline-none focus-visible:ring-2 focus-visible:ring-primary"
            autoComplete="off" spellCheck={false} />
        </label>}
        {error && <p role="alert" className="px-5 pb-4 text-sm text-destructive">{error}</p>}
        <div className="flex items-center justify-end gap-2 border-t border-border bg-muted px-5 py-3">
          <button
            type="button"
            disabled={loading}
            onClick={onClose}
            className="inline-flex h-8 cursor-pointer items-center rounded-lg border border-border bg-background px-3.5 text-[12.5px] font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={loading || (!!confirmation && confirmation.value !== confirmation.expected)}
            onClick={onConfirm}
            className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg bg-rose-600 px-3.5 text-[12.5px] font-medium text-white shadow-2xs transition-colors hover:bg-rose-700 disabled:opacity-60"
          >
            {loading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {loading ? loadingLabel : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}