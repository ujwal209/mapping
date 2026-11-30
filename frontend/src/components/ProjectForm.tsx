import { CustomSelect } from '@/components/CustomSelect'
import type { FormEvent } from 'react'
import type { CreateProjectPayload, ProjectItem, ProjectUpdatePayload } from '../lib/api/projectsApi'

export const projectGroups = [
  { title: 'Project profile', fields: [
    ['name', 'Project name'], ['description', 'Description'], ['domain', 'Business domain'], ['owners', 'Owners'],
  ] },
  { title: 'Migration plan', fields: [
    ['source_ecosystem', 'Source ecosystem'], ['target_ecosystem', 'Target ecosystem'],
    ['methodology', 'Migration methodology'], ['estimated_volume', 'Estimated volume'],
    ['target_cutover_date', 'Target cutover'], ['planned_waves', 'Planned waves'],
    ['rehearsal_strategy', 'Rehearsal strategy'],
  ] },
  { title: 'Governance', fields: [
    ['compliance_framework', 'Compliance framework'], ['data_classification', 'Data classification'],
  ] },
] as const

const projectExamples = {
  name: 'e.g. North America ERP migration',
  description: 'e.g. Move customer and order records from SAP to the new reporting database.',
  domain: 'e.g. Order management',
  owners: 'e.g. Priya Shah, migration-team@example.com',
  source_ecosystem: 'e.g. SAP ECC',
  target_ecosystem: 'e.g. PostgreSQL',
  methodology: 'e.g. Phased migration by business unit',
  estimated_volume: 'e.g. 12 million rows across 18 tables',
  planned_waves: 'e.g. 3',
  rehearsal_strategy: 'e.g. Rehearse on masked data before the production cutover',
  compliance_framework: 'e.g. SOC 2',
  data_classification: 'e.g. Internal, with restricted customer fields',
}

export function ProjectForm({ project, busy, onSave, onCancel }: {
  project?: ProjectItem
  busy: boolean
  onSave: (payload: CreateProjectPayload & ProjectUpdatePayload) => void
  onCancel: () => void
}) {
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const values = new FormData(event.currentTarget)
    const get = (key: string) => String(values.get(key) ?? '').trim()
    const fields = Object.fromEntries(projectGroups.flatMap(({ fields }) =>
      fields.filter(([key]) => !['name', 'owners', 'planned_waves'].includes(key))
        .map(([key]) => [key, get(key) || null])
    ))
    const status = get('lifecycle_state')
    onSave({
      ...fields,
      name: get('name'),
      owners: [...new Set(get('owners').split(',').map((value) => value.trim()).filter(Boolean))],
      planned_waves: get('planned_waves') ? Number(get('planned_waves')) : null,
      ...(status === 'ACTIVE' || status === 'SUSPENDED' ? { lifecycle_state: status } : {}),
    })
  }

  return (
    <form onSubmit={submit} className="studio-project-form">
      <fieldset disabled={busy}>
        {projectGroups.map(({ title, fields }) => (
          <section key={title} className="studio-panel studio-form-section">
            <h2>{title}</h2>
            <div className="studio-form-grid">
              {fields.map(([key, label]) => (
                <label key={key} className={key === 'description' ? 'studio-form-wide' : undefined}>
                  {label}
                  {key === 'description' ? (
                    <textarea name={key} rows={3} placeholder={projectExamples.description} defaultValue={project?.description ?? ''} />
                  ) : (
                    <input name={key} required={key === 'name'}
                      type={key === 'planned_waves' ? 'number' : key === 'target_cutover_date' ? 'date' : 'text'}
                      min={key === 'planned_waves' ? 0 : undefined}
                      placeholder={key === 'target_cutover_date' ? undefined : projectExamples[key]}
                      defaultValue={key === 'owners' ? project?.owners?.join(', ') ?? '' : project?.[key] ?? ''} />
                  )}
                  {key === 'target_cutover_date' && <small className="text-muted-foreground">Choose the planned production switch date.</small>}
                </label>
              ))}
              {title === 'Governance' && project && (
                <div className="studio-form-select"><label htmlFor="project-status">Status</label><CustomSelect name="lifecycle_state" id="project-status" label="Status" disabled={busy}
                  defaultValue={project.lifecycle_state ?? 'ACTIVE'}
                  options={[{ value: 'ACTIVE', label: 'Active' }, { value: 'SUSPENDED', label: 'Suspended' }]} /></div>
              )}
            </div>
          </section>
        ))}
      </fieldset>
      <div className="flex gap-3">
        <button className="studio-primary" disabled={busy}>{busy ? 'Saving…' : project ? 'Save changes' : 'Create project'}</button>
        <button className="studio-utility" type="button" disabled={busy} onClick={onCancel}>Cancel</button>
      </div>
    </form>
  )
}
