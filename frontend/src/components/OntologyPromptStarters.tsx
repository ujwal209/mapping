import { ArrowUpRight } from 'lucide-react'

export function OntologyPromptStarters({ prompts, onSelect, disabled }: {
  prompts: readonly string[]
  onSelect: (prompt: string) => void
  disabled?: boolean
}) {
  return (
    <div className="studio-chat-starters" aria-label="Starter prompts">
      {prompts.map((prompt) => (
        <button key={prompt} type="button" onClick={() => onSelect(prompt)} disabled={disabled}>
          <span>{prompt}</span><ArrowUpRight size={15} aria-hidden="true" />
        </button>
      ))}
    </div>
  )
}
