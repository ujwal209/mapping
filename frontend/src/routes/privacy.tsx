import { createFileRoute } from '@tanstack/react-router'
import { PublicPolicy } from '@/components/PublicPolicy'

export const Route = createFileRoute('/privacy')({
  component: () => <PublicPolicy page="privacy" />,
})
