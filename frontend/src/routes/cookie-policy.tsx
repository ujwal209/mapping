import { createFileRoute } from '@tanstack/react-router'
import { PublicPolicy } from '@/components/PublicPolicy'

export const Route = createFileRoute('/cookie-policy')({
  component: () => <PublicPolicy page="cookie-policy" />,
})
