import { Check, Copy, RotateCcw, ThumbsDown, ThumbsUp } from 'lucide-react'

export type ResponseFeedback = 'like' | 'dislike'

export function OntologyResponseActions({ copied, canRegenerate, feedback, onCopy, onRegenerate, onFeedback }: {
  copied: boolean
  canRegenerate: boolean
  feedback?: ResponseFeedback
  onCopy: () => void
  onRegenerate: () => void
  onFeedback: (value: ResponseFeedback | undefined) => void
}) {
  return (
    <div className="studio-chat-response-actions" role="group" aria-label="Response actions">
      <button type="button" aria-label={copied ? 'Copied' : 'Copy response'} title={copied ? 'Copied' : 'Copy response'} onClick={onCopy}>{copied ? <Check size={15} /> : <Copy size={15} />}</button>
      <button type="button" aria-label="Regenerate response" title="Regenerate response" disabled={!canRegenerate} onClick={onRegenerate}><RotateCcw size={15} /></button>
      <button type="button" aria-label="Like response" title="Like response" aria-pressed={feedback === 'like'} onClick={() => onFeedback(feedback === 'like' ? undefined : 'like')}><ThumbsUp size={15} /></button>
      <button type="button" aria-label="Dislike response" title="Dislike response" aria-pressed={feedback === 'dislike'} onClick={() => onFeedback(feedback === 'dislike' ? undefined : 'dislike')}><ThumbsDown size={15} /></button>
    </div>
  )
}
