import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

export function OntologyChatMarkdown({ content }: { content: string }) {
  return (
    <div className="studio-chat-markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        disallowedElements={['img', 'a']}
        unwrapDisallowed
        components={{
          table: ({ children }) => <div className="studio-chat-table"><table>{children}</table></div>,
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  )
}
