import type { OntologyModel } from './api/ontologiesApi'

export async function drainOntologyAutosave({
  pending, persist, paused, onSynced, onError,
}: {
  pending: { current: OntologyModel | null }
  persist: (graph: OntologyModel) => Promise<OntologyModel>
  paused: () => boolean
  onSynced: (snapshot: OntologyModel, saved: OntologyModel) => void
  onError: (snapshot: OntologyModel, error: unknown) => void
}) {
  let latest: OntologyModel | undefined
  while (pending.current) {
    if (paused()) return undefined
    const snapshot = pending.current
    try {
      latest = await persist(snapshot)
    } catch (error) {
      onError(snapshot, error)
      return undefined
    }
    if (pending.current !== snapshot) continue
    pending.current = null
    onSynced(snapshot, latest)
  }
  return latest
}
