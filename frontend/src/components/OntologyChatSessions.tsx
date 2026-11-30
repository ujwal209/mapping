import { useEffect, useRef, useState } from 'react'
import { Archive, ArchiveRestore, FolderPlus, Plus, Search, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { ontologyApi } from '../lib/api/ontologiesApi'

export interface OntologyChatSession {
  id: string
  title: string
  updatedAt: number
  archived?: boolean
  chatProject?: string
}

const contextBudget = 10_000
export function needsContinuation(messages: string[], next: string) {
  return messages.length > 0 &&
    (messages.length >= 12 || messages.reduce((size, message) => size + message.length, next.length) > contextBudget)
}

export async function summarizeUserRequests(requests: string[]) {
  const history = requests.slice(-12).map((content) => ({ role: 'user', content: content.slice(0, 1500) }))
  try {
    const { summary } = await ontologyApi.summarizeChat({ chat_history: history })
    if (summary.trim()) return summary.slice(0, 1500)
  } catch { /* Keep a compact record when the model is unavailable. */ }
  return [history[0]?.content.slice(0, 450), ...history.slice(1).map(({ content }) => content.slice(0, 240))].filter(Boolean).join('\n').slice(0, 1500)
}

export function makeOntologySession(title = 'New conversation'): OntologyChatSession {
  return { id: crypto.randomUUID(), title, updatedAt: Date.now() }
}

export function useOntologyChatSessions<T extends OntologyChatSession>(
  ontologyId: string, kind: 'graph' | 'knowledge', makeSession: () => T,
) {
  const storageKey = kind === 'graph' ? `ontology_architect_sessions_${ontologyId}` : `ontology_knowledge_sessions_${ontologyId}`
  const [initial] = useState(makeSession)
  const [sessions, setSessions] = useState<T[]>([initial])
  const [activeId, setActiveId] = useState(initial.id)
  const [error, setError] = useState('')
  const current = useRef<T[]>([initial])
  const load = useRef(Promise.resolve())
  const writes = useRef(Promise.resolve())

  useEffect(() => {
    const request = new AbortController()
    const original = current.current
    load.current = (async () => {
      let remote: T[] = []
      try {
        remote = await ontologyApi.getChatSessions<T>(ontologyId, AbortSignal.any([request.signal, AbortSignal.timeout(5000)]), kind)
      } catch {
        try { remote = JSON.parse(localStorage.getItem(storageKey) ?? '[]') as T[] } catch { /* Start with an empty chat. */ }
      }
      if (request.signal.aborted || !Array.isArray(remote) || !remote.length) return
      if (current.current === original) {
        const active = remote.find((item) => !item.archived) ?? initial
        current.current = active === initial ? [initial, ...remote] : remote
        setActiveId(active.id)
      } else {
        current.current = [...current.current, ...remote.filter((item) => !current.current.some(({ id }) => id === item.id))]
      }
      setSessions(current.current)
    })()
    return () => request.abort()
  }, [initial, kind, ontologyId, storageKey])

  function sync(next: T[]) {
    current.current = next
    setSessions(next)
    writes.current = writes.current.then(async () => {
      await load.current
      const latest = current.current
      try { localStorage.setItem(storageKey, JSON.stringify(latest)) } catch { /* Server storage remains available. */ }
      await ontologyApi.saveChatSessions(ontologyId, latest, kind)
      setError('')
    }).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : 'Could not save the chat history.'))
  }

  function openFresh(session = makeSession()) {
    sync([session, ...current.current])
    setActiveId(session.id)
    return session
  }

  async function archive(id: string) {
    await load.current
    const next = current.current.map((item) => item.id === id ? { ...item, archived: !item.archived } : item)
    sync(next)
  }

  async function remove(id: string) {
    await load.current
    const removed = current.current.find((item) => item.id === id)
    if (!removed) return
    const next = current.current.filter((item) => item.id !== id)
    if (!next.length) {
      const fresh = makeSession()
      sync([fresh])
      setActiveId(fresh.id)
    } else {
      sync(next)
      if (id === activeId) setActiveId((next.find((item) => !item.archived) ?? next[0]).id)
    }
    toast('Chat deleted', { action: { label: 'Undo', onClick: () => {
      if (!current.current.some((item) => item.id === id)) sync([removed, ...current.current])
      setActiveId(id)
    } } })
  }

  return {
    sessions, active: sessions.find((item) => item.id === activeId) ?? sessions[0], setActiveId,
    current, sync, openFresh, archive, remove, error,
  }
}

export function OntologyChatSessions({
  sessions, activeId, disabled, onSelect, onNew, onArchive, onDelete, contentMatches,
}: {
  sessions: OntologyChatSession[]
  activeId?: string
  disabled?: boolean
  onSelect: (id: string) => void
  onNew: (chatProject?: string) => void
  onArchive: (id: string) => void
  onDelete: (id: string) => void
  contentMatches?: (id: string, search: string) => boolean
}) {
  const [search, setSearch] = useState('')
  const [archived, setArchived] = useState(false)
  const [project, setProject] = useState('')
  const [newProject, setNewProject] = useState('')
  const [creating, setCreating] = useState(false)
  const projects = [...new Set(sessions.flatMap((item) => item.chatProject ? [item.chatProject] : []))].sort()
  const query = search.trim().toLowerCase()
  const shown = sessions.filter((item) => !!item.archived === archived && (!project || item.chatProject === project)
    && (item.title.toLowerCase().includes(query) || contentMatches?.(item.id, query)))
  return (
    <aside className="studio-chat-session-list" aria-label="Chat sessions">
      <div className="studio-chat-session-heading">
        <h2>Chats</h2>
        <button type="button" className="studio-architect-button studio-new-chat-button" onClick={() => { onNew(project || undefined); setArchived(false); setSearch('') }} disabled={disabled}><Plus size={14} /> New chat</button>
      </div>
      <div className="flex flex-wrap gap-1">
        <button type="button" className="studio-utility" aria-pressed={!project} onClick={() => setProject('')}>All projects</button>
        {projects.map((name) => <button key={name} type="button" className="studio-utility max-w-full break-all" aria-pressed={project === name} onClick={() => setProject(name)}>{name}</button>)}
      </div>
      <label className="studio-chat-session-search"><Search size={14} aria-hidden="true" /> <input aria-label="Search chats" placeholder="Search chats" value={search} onChange={(event) => setSearch(event.target.value)} /></label>
      <div className="studio-builder-views" aria-label="Chat filters">
        <button type="button" className="studio-builder-view" aria-pressed={!archived} onClick={() => setArchived(false)}>Active</button>
        <button type="button" className="studio-builder-view" aria-pressed={archived} onClick={() => setArchived(true)}>Archived</button>
      </div>
      <ul>
        {shown.map((item) => (
          <li key={item.id} data-active={item.id === activeId}>
            <button type="button" className="studio-chat-session-name" aria-current={item.id === activeId ? 'true' : undefined} onClick={() => onSelect(item.id)} disabled={disabled} title={item.title}>{item.title}</button>
            <button type="button" className="studio-chat-session-action" aria-label={item.archived ? 'Restore chat' : 'Archive chat'} title={item.archived ? 'Restore chat' : 'Archive chat'} disabled={disabled} onClick={() => onArchive(item.id)}>{item.archived ? <ArchiveRestore size={14} /> : <Archive size={14} />}</button>
            <button type="button" className="studio-chat-session-action" aria-label="Delete chat" title="Delete chat" disabled={disabled} onClick={() => onDelete(item.id)}><Trash2 size={14} /></button>
          </li>
        ))}
        {!shown.length && <li className="studio-chat-session-empty">No chats found.</li>}
      </ul>
      {creating ? <form className="flex flex-wrap gap-1" onSubmit={(event) => {
        event.preventDefault()
        const name = newProject.trim()
        if (!name || disabled) return
        const existing = projects.find((item) => item.toLowerCase() === name.toLowerCase())
        if (!existing) onNew(name)
        setProject(existing ?? name)
        setArchived(false)
        setSearch('')
        setCreating(false)
        setNewProject('')
      }}>
        <input autoFocus className="studio-chat-session-search w-full" aria-label="Chat project name" placeholder="Chat project name" maxLength={60} value={newProject} onChange={(event) => setNewProject(event.target.value)} />
        <button type="submit" className="studio-utility" disabled={disabled || !newProject.trim()}>Create</button>
        <button type="button" className="studio-utility" onClick={() => setCreating(false)}>Cancel</button>
      </form> : <button type="button" className="studio-utility self-start" disabled={disabled} onClick={() => setCreating(true)}><FolderPlus size={14} /> New chat project</button>}
    </aside>
  )
}
