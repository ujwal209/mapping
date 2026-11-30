import { Link } from '@tanstack/react-router'
import { StudioWordmark } from './StudioIdentity'

const pages = {
  privacy: {
    title: 'Privacy notice',
    sections: [
      ['Information used by the workspace', 'Migration Studio uses account details to manage sign-in and project access. Projects can contain connector settings, schema metadata, mappings, uploaded documents, and migration records. Diagnostics can include row samples when the run captures them.'],
      ['How the workspace uses that information', 'The application uses project data to connect to configured systems, plan mappings, stage and validate records, run migrations, and display results. AI or embedding features can send relevant prompts, document excerpts, or schema context to configured providers when those features run.'],
      ['Managing your information', 'Contact your workspace administrator about access, deletion, retention, or the providers configured for your deployment. Data already written to an external destination is managed in that destination.'],
    ],
  },
  terms: {
    title: 'Terms of use',
    sections: [
      ['Authorized access', 'Use Migration Studio with systems, credentials, and documents you are authorized to access. Keep account credentials secure and give each connector only the permissions it needs.'],
      ['Migration approvals', 'Review mappings, transformations, validation results, and destinations before authorizing a write. Check AI suggestions against the source and target schemas before applying them.'],
      ['Managing destination data', 'Writes, replacements, and truncation can affect live data. Confirm the selected destination and follow your organization’s approval and recovery procedures.'],
    ],
  },
  'cookie-policy': {
    title: 'Cookie policy',
    sections: [
      ['Browser storage', 'Migration Studio uses browser local storage for your sign-in token, active project, and theme preference. These settings help restore your session and workspace preferences.'],
      ['Managing stored settings', 'Sign out to remove your session from the application. Clear this site’s browser data to remove locally stored preferences and other workspace settings.'],
      ['Deployment settings', 'Hosting, authentication, or services configured by your workspace can have their own storage practices. Ask your workspace administrator about the services used in your deployment.'],
    ],
  },
} as const

export function PolicyLinks() {
  return <nav aria-label="Policies" className="flex flex-wrap gap-x-4 gap-y-2 text-sm">
    <Link to="/privacy">Privacy</Link><Link to="/terms">Terms</Link><Link to="/cookie-policy">Cookie policy</Link>
  </nav>
}

export function PublicPolicy({ page }: { page: keyof typeof pages }) {
  const { title, sections } = pages[page]
  return <>
    <header className="studio-chrome"><div className="studio-global studio-shell-width">
      <Link to="/" className="studio-wordmark"><StudioWordmark /></Link>
      <Link to="/" className="studio-utility">Home</Link>
    </div></header>
    <main className="studio-shell-width py-10 sm:py-16">
      <article className="max-w-3xl space-y-8">
        <h1 className="text-3xl font-semibold sm:text-4xl">{title}</h1>
        {sections.map(([heading, text]) => <section key={heading} className="space-y-2">
          <h2 className="text-lg font-semibold">{heading}</h2>
          <p className="leading-relaxed text-muted-foreground">{text}</p>
        </section>)}
        <PolicyLinks />
      </article>
    </main>
  </>
}
