type LoadingLayout = 'list' | 'form' | 'inspector' | 'summary'

export function WorkspaceLoading({
  label = 'Opening workspace…',
  layout = 'list',
  embedded = false,
}: {
  label?: string
  layout?: LoadingLayout
  embedded?: boolean
}) {
  return (
    <section role="status" className={`studio-loading ${embedded ? 'is-embedded' : ''}`}>
      <div className="studio-loading-label">
        <span aria-hidden="true" className="studio-loading-indicator" />
        {label}
      </div>
      <div aria-hidden="true" className={`studio-loading-body is-${layout}`}>
        {layout === 'inspector' && <div className="studio-loading-panel">
          {[0, 1, 2, 3, 4].map(row => <div key={row} className="studio-loading-line h-3 w-4/5" />)}
        </div>}
        {layout === 'summary' ? [0, 1, 2].map(card => <div key={card} className="studio-loading-panel">
          <div className="studio-loading-line h-3 w-24" />
          <div className="studio-loading-line h-8 w-14" />
        </div>) : <div className="studio-loading-panel">
          <div className="studio-loading-line h-5 w-40 max-w-full" />
          {layout === 'form' ? <div className="grid gap-4 sm:grid-cols-2">
            {[0, 1, 2, 3].map(field => <div key={field} className="space-y-2">
              <div className="studio-loading-line h-3 w-24 max-w-full" />
              <div className="studio-loading-line h-9 w-full" />
            </div>)}
          </div> : [0, 1, 2, 3, 4].map(row => <div key={row} className="grid grid-cols-3 gap-4 py-1">
            <div className="studio-loading-line h-3 w-4/5" />
            <div className="studio-loading-line h-3 w-3/5" />
            <div className="studio-loading-line h-3 w-2/5 justify-self-end" />
          </div>)}
        </div>}
      </div>
    </section>
  )
}
