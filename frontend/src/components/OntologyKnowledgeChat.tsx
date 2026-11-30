import { WorkspaceLoading } from '@/components/WorkspaceLoading'
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Link } from '@tanstack/react-router'
import { BookOpen, ChevronDown, ChevronUp, FileText, Loader2, PanelLeft, Send, X } from 'lucide-react'
import { OntologyChatMarkdown } from './OntologyChatMarkdown'
import { OntologyResponseActions, type ResponseFeedback } from './OntologyResponseActions'
import { OntologyPromptStarters } from './OntologyPromptStarters'
import { makeOntologySession, needsContinuation, OntologyChatSessions, summarizeUserRequests, useOntologyChatSessions, type OntologyChatSession } from './OntologyChatSessions'
import { ontologyApi, type KnowledgeChatReply, type OntologyDocument } from '../lib/api/ontologiesApi'

type Exchange = KnowledgeChatReply & { id: string; question: string; documentIds: string[]; previousQuestion?: string; feedback?: ResponseFeedback }
interface KnowledgeSession extends OntologyChatSession {
  exchanges: Exchange[]
  documentIds: string[]
  summary?: string
  summaryDocumentIds?: string[]
}
const makeKnowledgeSession = (): KnowledgeSession => ({ ...makeOntologySession(), exchanges: [], documentIds: [] })
const sameSelection = (left: string[], right: string[]) => left.length === right.length && left.every((id) => right.includes(id))
const starterQuestions = [
  'Summarize the selected PDFs.',
  'What requirements and exceptions do these documents describe?',
  'List the key definitions with citations.',
]

export function OntologyKnowledgeChat({ ontologyId, name, ontologyControl }: { ontologyId: string; name: string; ontologyControl: ReactNode }) {
  const [documents, setDocuments] = useState<OntologyDocument[]>([])
  const history = useOntologyChatSessions(ontologyId, 'knowledge', makeKnowledgeSession)
  const { active, current, sync } = history
  const exchanges = active.exchanges
  const selected = active.documentIds.filter((id) => documents.some((doc) => doc.document_id === id))
  const [copied, setCopied] = useState('')
  function setSelected(ids: string[]) {
    sync(current.current.map((item) => item.id === active.id ? { ...item, documentIds: ids } : item))
  }
  const [question, setQuestion] = useState('')
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [submittedQuestion, setSubmittedQuestion] = useState('')
  const [drawer, setDrawer] = useState<'chats' | 'documents' | null>(null)
  const [historyOpen, setHistoryOpen] = useState(true)
  const [compact, setCompact] = useState(false)
  const [collapsed, setCollapsed] = useState(false)
  const [documentSearch, setDocumentSearch] = useState('')
  const [revision, setRevision] = useState(0)
  const pending = useRef<AbortController | null>(null)
  const feed = useRef<HTMLDivElement>(null)
  const composer = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    const viewport = window.matchMedia('(max-width: 900px)')
    const update = () => setCompact(viewport.matches)
    update()
    viewport.addEventListener('change', update)
    return () => viewport.removeEventListener('change', update)
  }, [])

  const chatsVisible = compact ? drawer === 'chats' : historyOpen
  const visibleDrawer = drawer === 'documents' || (compact && drawer === 'chats')

  useEffect(() => {
    const request = new AbortController()
    setLoading(true)
    setLoadError('')
    ontologyApi.documents(ontologyId, request.signal).then((items) => {
      if (request.signal.aborted) return
      const indexed = items.filter((doc) => doc.search_ready && doc.chunk_count > 0)
      setDocuments(indexed)
    }).catch((err: unknown) => {
      if (!request.signal.aborted) setLoadError(err instanceof Error ? err.message : 'Could not load documents.')
    }).finally(() => { if (!request.signal.aborted) setLoading(false) })
    return () => request.abort()
  }, [ontologyId, revision])

  useEffect(() => () => pending.current?.abort(), [])
  useEffect(() => { if (feed.current) feed.current.scrollTop = feed.current.scrollHeight }, [exchanges, busy, submittedQuestion, collapsed])
  useEffect(() => {
    if (!drawer) return
    function closeOnEscape(event: KeyboardEvent) {
      if (event.key === 'Escape') setDrawer(null)
    }
    window.addEventListener('keydown', closeOnEscape)
    return () => window.removeEventListener('keydown', closeOnEscape)
  }, [drawer])

  async function ask(event?: FormEvent<HTMLFormElement>, regenerate?: Exchange) {
    event?.preventDefault()
    const text = (regenerate?.question ?? question).trim()
    const documentIds = regenerate?.documentIds ?? selected
    if (!text || !documentIds.length || pending.current || loading || active.archived) return
    const request = new AbortController()
    pending.current = request
    setError('')
    setBusy(true)
    if (!regenerate) {
      setSubmittedQuestion(text)
      setQuestion('')
    }
    let sessionId = active.id
    try {
      const scoped = exchanges.filter((item) => sameSelection(item.documentIds, documentIds))
      const context = active.summaryDocumentIds && sameSelection(active.summaryDocumentIds, documentIds) ? active.summary : undefined
      let prior = regenerate?.previousQuestion
      if (!regenerate) {
        const messages = [...(context ? [context] : []), ...scoped.map((item) => item.question)]
        if (needsContinuation(exchanges.map((item) => item.question + item.answer), text)) {
          const summary = messages.length ? await summarizeUserRequests(messages) : undefined
          if (request.signal.aborted) return
          sessionId = history.openFresh({
            ...makeOntologySession(`${active.title.slice(0, 40)} · continued`),
            exchanges: [], documentIds, summary, summaryDocumentIds: documentIds, chatProject: active.chatProject,
          }).id
          prior = summary?.slice(0, 1000)
        } else {
          prior = [context?.slice(0, 600), scoped.at(-1)?.question.slice(0, 390)].filter(Boolean).join('\n') || undefined
        }
      }
      const reply = await ontologyApi.chatWithDocuments(ontologyId, text, documentIds, prior, request.signal)
      const exchange = { ...reply, id: crypto.randomUUID(), question: text, documentIds, previousQuestion: prior }
      sync(current.current.map((item) => item.id === sessionId ? {
        ...item, updatedAt: Date.now(),
        title: item.exchanges.length || item.summary ? item.title : text.slice(0, 50),
        exchanges: regenerate ? item.exchanges.map((old) => old.id === regenerate.id ? exchange : old) : [...item.exchanges, exchange],
      } : item))
    } catch (err) {
      if (!request.signal.aborted) {
        if (!regenerate) setQuestion(text)
        setError(err instanceof Error ? err.message : 'Could not answer your question.')
      }
    } finally {
      pending.current = null
      if (!request.signal.aborted) {
        setBusy(false)
        setSubmittedQuestion('')
      }
    }
  }

  return (
    <section className="studio-knowledge studio-ask-kb studio-chat-workspace" aria-label={`Ask KB · ${name}`}>
      <div className="studio-kb-chat-grid" data-history-open={historyOpen}>
        {visibleDrawer && <button type="button" className="studio-kb-drawer-backdrop" aria-label="Close sidebar" onClick={() => setDrawer(null)} />}
        <div id="ask-kb-chats" className="studio-kb-sessions" data-open={drawer === 'chats'}>
          <button type="button" className="studio-kb-close-drawer studio-utility" aria-label="Close chats"
            onClick={() => { if (compact) setDrawer(null); else setHistoryOpen(false) }}><X size={16} /></button>
        <OntologyChatSessions sessions={history.sessions} activeId={active.id} disabled={busy}
          contentMatches={(id, query) => history.sessions.find((item) => item.id === id)?.exchanges.some((exchange) => (exchange.question + ' ' + exchange.answer).toLowerCase().includes(query)) ?? false}
          onSelect={(id) => { history.setActiveId(id); setQuestion(''); setError(''); setDrawer(null); setCollapsed(false) }}
          onNew={(chatProject) => { history.openFresh({ ...makeKnowledgeSession(), chatProject }); setQuestion(''); setError(''); setDrawer(null); setCollapsed(false) }}
          onArchive={history.archive} onDelete={history.remove} />
        </div>
        <div className="studio-kb-chat" data-collapsed={collapsed}>
          <div className="studio-kb-thread-header">
            <strong>{active.title}</strong>
            <div className="studio-kb-thread-tools">
              <button type="button" className="studio-utility" aria-expanded={chatsVisible} aria-controls="ask-kb-chats"
                onClick={() => { if (compact) setDrawer(drawer === 'chats' ? null : 'chats'); else setHistoryOpen((value) => !value) }}><PanelLeft size={15} /> Chats</button>
              <button type="button" className="studio-utility" aria-expanded={drawer === 'documents'} onClick={() => setDrawer(drawer === 'documents' ? null : 'documents')}><FileText size={15} /> Sources ({selected.length})</button>
              <button type="button" className="studio-utility" aria-expanded={!collapsed} aria-controls="ask-kb-thread"
                title={collapsed ? 'Expand conversation' : 'Collapse conversation'} aria-label={collapsed ? 'Expand conversation' : 'Collapse conversation'}
                onClick={() => setCollapsed((value) => !value)}>{collapsed ? <ChevronDown size={16} /> : <ChevronUp size={16} />}</button>
            </div>
          </div>
          <div id="ask-kb-thread" className="studio-kb-thread-body" hidden={collapsed}>
          <div ref={feed} className="studio-kb-feed studio-chat-feed" role="log" aria-label="Ask KB conversation">
            <div className="studio-chat-thread">
            {active.summary && <details className="studio-kb-source"><summary>Summary from the previous chat</summary><p>{active.summary}</p></details>}
            {!exchanges.length && !submittedQuestion && (
              <div className="studio-chat-entry">
                <span className="studio-chat-entry-icon"><BookOpen size={21} aria-hidden="true" /></span>
                <h2>What would you like to find?</h2>
                <p>{selected.length ? 'Ask a question about the PDFs you selected.' : 'Choose source PDFs to get answers with citations.'}</p>
                <OntologyPromptStarters prompts={starterQuestions} disabled={busy || !!active.archived} onSelect={(prompt) => {
                  setQuestion(prompt)
                  if (selected.length) composer.current?.focus()
                  else setDrawer('documents')
                }} />
              </div>
            )}
            {exchanges.map((item) => (
              <article key={item.id} className="studio-kb-exchange">
                <h2 className="studio-architect-user-turn ml-auto w-fit">{item.question}</h2>
                <div className="studio-kb-answer"><OntologyChatMarkdown content={item.answer} /></div>
                {item.sources.map((source) => (
                  <details key={source.chunk_id} className="studio-kb-source">
                    <summary>[{source.citation}] {source.title} · Excerpt {source.chunk_index + 1}</summary><p>{source.text}</p>
                  </details>
                ))}
                {!!item.next_steps?.length && <div className="studio-chat-next-steps"><span>Next steps</span><div>{item.next_steps.map((step, index) => <button key={index} type="button" className="studio-utility" disabled={busy || !!active.archived} onClick={() => setQuestion(step)}>{step}</button>)}</div></div>}
                <OntologyResponseActions copied={copied === item.id} canRegenerate={!busy && !active.archived} feedback={item.feedback}
                  onCopy={async () => { try { await navigator.clipboard.writeText(item.answer); setCopied(item.id) } catch { setError('Could not copy the answer.') } }}
                  onRegenerate={() => { void ask(undefined, item) }}
                  onFeedback={(feedback) => sync(current.current.map((session) => session.id === active.id ? {
                    ...session, exchanges: session.exchanges.map((exchange) => exchange.id === item.id ? { ...exchange, feedback } : exchange),
                  } : session))} />
              </article>
            ))}
            {submittedQuestion && <p className="studio-architect-user-turn ml-auto w-fit">{submittedQuestion}</p>}
            {busy && <p role="status" className="studio-chat-progress"><Loader2 size={15} className="animate-spin" /> Reading selected sources…</p>}
            </div>
          </div>
          <form className="studio-architect-composer" onSubmit={ask}>
            <div className="studio-chat-composer-inner">
            {history.error && <p role="alert" className="studio-knowledge-error">{history.error}</p>}
            {error && <p role="alert" className="studio-knowledge-error">{error} <button type="button" onClick={() => setRevision((value) => value + 1)}>Refresh documents</button></p>}
            {active.archived && <p className="mb-2 text-xs text-muted-foreground">Restore this chat to send more messages.</p>}
            <div className="studio-chat-prompt studio-chat-prompt-compact">
            <label className="sr-only" htmlFor="kb-question">Ask about the selected PDFs</label>
            <textarea ref={composer} id="kb-question" className="studio-kb-question" value={question} maxLength={4000}
              onChange={(event) => setQuestion(event.target.value)} readOnly={busy || !!active.archived}
              onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); event.currentTarget.form?.requestSubmit() } }}
              placeholder="Ask about the selected PDFs…" rows={1} />
              <button type="submit" className="studio-architect-button studio-chat-send" aria-label="Send question" title="Send question" disabled={busy || loading || !!active.archived || !selected.length || !question.trim()}>{busy ? <Loader2 size={16} className="animate-spin" /> : <Send size={16} />}</button>
            </div>
            </div>
          </form>
          </div>
        </div>
        <aside className="studio-panel studio-kb-chat-docs studio-kb-drawer" data-open={drawer === 'documents'}>
          <button type="button" className="studio-kb-close-drawer studio-utility" aria-label="Close sources" onClick={() => setDrawer(null)}><X size={16} /></button>
          <h2 className="font-semibold">Source documents</h2>
          <div className="mt-2" inert={busy}>{ontologyControl}</div>
          <p className="mt-1 text-xs text-muted-foreground">{selected.length} selected · up to 25 per question</p>
          {loading && <WorkspaceLoading label="Loading documents…" embedded />}
          {loadError && <div className="studio-knowledge-error" role="alert">{loadError} <button type="button" onClick={() => setRevision((value) => value + 1)}>Retry</button></div>}
          {!loading && !loadError && !documents.length && (
            <p className="mt-4 text-sm text-muted-foreground"><Link className="text-primary underline" to="/ontology/upload" search={{ version_id: ontologyId }}>Upload a PDF</Link> to add a source.</p>
          )}
          <fieldset disabled={busy || loading || !!active.archived} className="mt-3">
            <legend className="sr-only">Select source documents</legend>
            {!!documents.length && <input className="studio-kb-source-search" value={documentSearch} onChange={(event) => setDocumentSearch(event.target.value)} aria-label="Filter source documents" placeholder="Filter PDFs" />}
            {documents.filter((doc) => `${doc.title} ${doc.file_name ?? ''}`.toLowerCase().includes(documentSearch.trim().toLowerCase())).map((doc) => (
              <label key={doc.document_id} className="studio-kb-document">
                <input type="checkbox" checked={selected.includes(doc.document_id)}
                  disabled={selected.length >= 25 && !selected.includes(doc.document_id)}
                  onChange={(event) => setSelected(event.target.checked ? [...selected, doc.document_id] : selected.filter((id) => id !== doc.document_id))} />
                <FileText size={15} aria-hidden="true" /><span>{doc.title}<small>{doc.chunk_count} excerpts</small></span>
              </label>
            ))}
          </fieldset>
        </aside>
      </div>
    </section>
  )
}
