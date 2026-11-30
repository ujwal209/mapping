import { PolicyLinks } from '@/components/PublicPolicy'
import { StudioWordmark, ThemeToggle } from '@/components/StudioIdentity'
import { useEffect, useState } from 'react'
import { createFileRoute, Link } from '@tanstack/react-router'
import { ArrowRight, Database, GitBranch, Table2, FileSearch, ListChecks, ShieldCheck } from 'lucide-react'
import { tokenStorage } from '../lib/authApi'

export const Route = createFileRoute('/')({ component: LandingPage })

const fields = [
  { source: 'account_id', target: 'customer_id', type: 'Identifier' },
  { source: 'legal_name', target: 'customer_name', type: 'Text' },
  { source: 'contact_email', target: 'email_address', type: 'Email' },
  { source: 'created_at', target: 'registered_at', type: 'Timestamp' },
]

function LandingPage() {
  const [signedIn, setSignedIn] = useState(false)
  useEffect(() => { setSignedIn(Boolean(tokenStorage.get())) }, [])

  return (
    <>
      <header className="studio-chrome">
        <div className="studio-global studio-shell-width">
          <Link className="studio-wordmark" to="/"><StudioWordmark /></Link>
          <nav className="studio-account" aria-label="Product">
            <ThemeToggle />
            <a className="studio-desktop-link" href="#workflow">Workflow</a>
            <a className="studio-desktop-link" href="#review">Review and validation</a>
            {signedIn ? <Link to="/dashboard">Open workspace</Link> : <Link to="/login">Sign in</Link>}
          </nav>
        </div>
      </header>

      <main>
        <section className="studio-hero">
          <div className="studio-hero-copy">
            <h1>Move data with clarity.</h1>
            <p>Connect your systems. Review each mapping. Run your migration from one workspace.</p>
            <div className="studio-hero-actions">
              {signedIn ? <Link className="studio-primary" to="/dashboard">Open workspace</Link> : <Link className="studio-primary" to="/signup">Get started</Link>}
              <a className="studio-inline-link" href="#workflow">Explore the workflow <ArrowRight size={16} /></a>
            </div>
          </div>

          <figure className="studio-product">
            <div className="studio-preview-bar">
              <span><Table2 size={16} /> Table Matching</span>
              <span>Example mapping</span>
            </div>
            <div className="studio-preview-scope">
              <span><Database size={16} /> Accounts</span>
              <ArrowRight size={16} aria-hidden="true" />
              <span><Database size={16} /> Customers</span>
            </div>
            <table className="studio-preview-table">
              <thead><tr><th scope="col">Source field</th><th scope="col">Target field</th><th scope="col">Type</th></tr></thead>
              <tbody>
                {fields.map(({ source, target, type }) => (
                  <tr key={source}><td>{source}</td><td>{target}</td><td>{type}</td></tr>
                ))}
              </tbody>
            </table>
          </figure>
        </section>

        <section id="workflow" className="studio-process">
          <div className="studio-shell-width">
            <h2>From connection to migration.</h2>
            <div className="studio-process-grid">
              <article><Database size={26} /><h3>Connect</h3><p>Choose source and target systems and inspect the tables in scope.</p></article>
              <article><GitBranch size={26} /><h3>Model and map</h3><p>Build an ontology and review how fields map across systems.</p></article>
              <article><Table2 size={26} /><h3>Run and review</h3><p>Follow runs, inspect validation results, and review exceptions.</p></article>
            </div>
          </div>
        </section>
        <section id="review" className="studio-shell-width studio-public-review">
          <h2>Review before you write.</h2>
          <p>See how the data is mapped, check what will reach the destination, and investigate failures by table.</p>
          <div className="studio-process-grid">
            <article><FileSearch size={24} /><h3>Mapping evidence</h3><p>Inspect suggested field matches, edit them directly, and approve the mapping your run will use.</p></article>
            <article><ListChecks size={24} /><h3>Validation and reconciliation</h3><p>Check staged data and compare the loaded rows and control totals with what was prepared.</p></article>
            <article><ShieldCheck size={24} /><h3>Run diagnostics</h3><p>Follow the event timeline, filter captured errors, and request a plain-language explanation when you need one.</p></article>
          </div>
        </section>

        <section className="studio-shell-width studio-public-cta">
          <div><h2>Set up your first migration.</h2><p>Create a project, add your source and target connectors, and choose the tables to move.</p></div>
          {signedIn ? <Link className="studio-primary" to="/dashboard">Open workspace</Link> : <Link className="studio-primary" to="/signup">Get started</Link>}
        </section>
      </main>

      <footer className="studio-public-footer">
        <div className="studio-shell-width flex-wrap gap-y-4">
          <Link to="/" className="studio-wordmark"><StudioWordmark /></Link>
          <PolicyLinks />
          {signedIn ? <Link to="/dashboard">Workspace</Link> : <Link to="/login">Sign in</Link>}
        </div>
      </footer>
    </>
  )
}
