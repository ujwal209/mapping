import { WorkspaceLoading } from '@/components/WorkspaceLoading'
import { PolicyLinks } from '@/components/PublicPolicy'
import { StudioWordmark, ThemeToggle } from '@/components/StudioIdentity'
import { useEffect, useState } from 'react'
import { createFileRoute, Link, Outlet, redirect, useNavigate } from '@tanstack/react-router'
import { ArrowLeft, Database, GitBranch, ShieldCheck } from 'lucide-react'
import { tokenStorage } from '../../lib/authApi'

export const Route = createFileRoute('/(auth)')({
  beforeLoad: () => {
    if (typeof window !== 'undefined' && tokenStorage.get()) {
      throw redirect({ to: '/dashboard' })
    }
  },
  component: AccountLayout,
})

function AccountLayout() {
  const navigate = useNavigate()
  const [ready, setReady] = useState(false)

  useEffect(() => {
    if (tokenStorage.get()) navigate({ to: '/dashboard' })
    else setReady(true)
  }, [navigate])

  return (
    <div className="studio-account-page">
      <header className="studio-chrome">
        <div className="studio-global studio-shell-width">
          <Link className="studio-wordmark" to="/"><StudioWordmark /></Link>
          <div className="studio-account"><ThemeToggle /><Link className="studio-home-link" to="/"><ArrowLeft size={14} /> Home</Link></div>
        </div>
      </header>
      <main className="studio-auth-split studio-shell-width">
        <section className="studio-auth-content" aria-label="Account access">
          {ready ? <Outlet /> : <WorkspaceLoading label="Checking your session…" layout="form" />}
        </section>
        <aside className="studio-auth-intro" aria-labelledby="auth-intro">
          <h2 id="auth-intro">Plan and review every migration.</h2>
          <p>Connect your systems, build a reusable mapping, and follow each run from validation through sign-off.</p>
          <ul>
            <li><Database size={19} /> Inspect source and destination schemas.</li>
            <li><GitBranch size={19} /> Review mappings and transformations.</li>
            <li><ShieldCheck size={19} /> Verify results and investigate exceptions.</li>
          </ul>
        </aside>
      </main>
      <footer className="studio-shell-width pb-6 text-muted-foreground"><PolicyLinks /></footer>
    </div>
  )
}
