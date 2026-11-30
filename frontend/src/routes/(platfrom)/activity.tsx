import { createFileRoute, redirect } from '@tanstack/react-router'

export const Route = createFileRoute('/(platfrom)/activity')({
  beforeLoad: () => { throw redirect({ to: '/logs', replace: true }) },
})
