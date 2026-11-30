import React, { useEffect, useState } from 'react'
import { createFileRoute, Link, useNavigate } from '@tanstack/react-router'
import {
  ArrowLeft,
  Building2,
  GitBranch,
  Loader2,
  Plus,
  Tag,
  Trash2,
} from 'lucide-react'
import { CustomSelect } from '../../../components/CustomSelect'
import { ApiError } from '../../../lib/authApi'
import {
  activeProjectStorage,
  projectsApi,
  type ProjectItem,
} from '../../../lib/api/projectsApi'
import {
  ontologiesApi,
} from '../../../lib/api/ontologiesApi'

export const Route = createFileRoute('/(platfrom)/ontology/new')({
  component: NewOntologyPage,
})

const DOMAIN_OPTIONS = [
  { value: 'Retail & E-Commerce', label: 'Retail & E-Commerce' },
  { value: 'Healthcare & Life Sciences', label: 'Healthcare & Life Sciences' },
  { value: 'Financial Services & Banking', label: 'Financial Services & Banking' },
  { value: 'Supply Chain & Logistics', label: 'Supply Chain & Logistics' },
  { value: 'CRM & Customer Operations', label: 'CRM & Customer Operations' },
  { value: 'SaaS & Product Telemetry', label: 'SaaS & Product Telemetry' },
  { value: 'Telecommunications', label: 'Telecommunications' },
  { value: 'Custom Domain', label: 'Custom Domain (Type below)' },
]

function NewOntologyPage() {
  const navigate = useNavigate()

  // Form State
  const [name, setName] = useState('')
  const [domainSelection, setDomainSelection] = useState(DOMAIN_OPTIONS[0].value)
  const [customDomain, setCustomDomain] = useState('')
  const [versionTag, setVersionTag] = useState('v1.0.0')
  const [description, setDescription] = useState('')

  // Projects State
  const [projects, setProjects] = useState<ProjectItem[]>([])
  const [projectId, setProjectId] = useState<string>('')
  const [loadingProjects, setLoadingProjects] = useState(true)

  // Custom Metadata Tags
  const [metadataTags, setMetadataTags] = useState<{ key: string; value: string }[]>([
  ])

  // Submission State
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Load Projects on mount
  useEffect(() => {
    let active = true
    const loadProjects = async () => {
      try {
        const list = (await projectsApi.list()).filter((project) => project.project_id !== 'proj-default' && project.lifecycle_state === 'ACTIVE')
        if (!active) return
        setProjects(list)
        const currentActive = activeProjectStorage.get()
        if (currentActive && list.some((p) => p.project_id === currentActive)) {
          setProjectId(currentActive)
        }
      } catch {
        if (active) setError('Could not load projects. Try opening this page again.')
      } finally {
        if (active) setLoadingProjects(false)
      }
    }
    loadProjects()
    return () => {
      active = false
    }
  }, [])

  const effectiveDomain =
    domainSelection === 'Custom Domain'
      ? customDomain.trim() || 'Custom'
      : domainSelection

  const addTag = () => {
    setMetadataTags((prev) => [...prev, { key: '', value: '' }])
  }

  const removeTag = (idx: number) => {
    setMetadataTags((prev) => prev.filter((_, i) => i !== idx))
  }

  const updateTag = (idx: number, field: 'key' | 'value', val: string) => {
    setMetadataTags((prev) => {
      const next = [...prev]
      next[idx] = { ...next[idx], [field]: val }
      return next
    })
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (submitting) return

    const trimmedName = name.trim()
    if (!trimmedName) {
      setError('Please provide an ontology name.')
      return
    }

    if (!projectId) {
      setError('Create or select a project before creating an ontology.')
      return
    }

    setSubmitting(true)
    setError(null)

    // Append metadata notes to description if tags provided
    const validTags = metadataTags.filter((t) => t.key.trim() && t.value.trim())
    let fullDescription = description.trim()
    if (validTags.length > 0) {
      const tagsBlock = validTags.map((t) => `${t.key.trim()}: ${t.value.trim()}`).join('; ')
      fullDescription = fullDescription
        ? `${fullDescription}\n\n[Metadata: ${tagsBlock}]`
        : `[Metadata: ${tagsBlock}]`
    }

    try {
      const created = await ontologiesApi.create({
        project_id: projectId,
        name: trimmedName,
        domain: effectiveDomain,
        version_tag: versionTag.trim() || 'v1.0.0',
        description: fullDescription || undefined,
        entities: [],
        relationships: [],
      })

      // Navigate immediately into the studio with the newly created ontology
      navigate({
        to: '/ontology',
        search: { version_id: created.ontology_version_id },
      })
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.message
          : 'Failed to create ontology. Please check metadata and try again.'
      )
      setSubmitting(false)
    }
  }

  return (
    <div className="studio-ontology-form mx-auto max-w-4xl py-2 space-y-6">
      {/* Top Breadcrumb & Title */}
      <div>
        <Link
          to="/ontology"
          className="inline-flex items-center gap-1.5 text-[13px] font-medium text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          Ontology Studio
        </Link>
        <div className="mt-2 flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h1 className="text-[22px] sm:text-[26px] font-semibold tracking-[-0.025em] text-foreground">
              Create New Ontology
            </h1>
            <p className="text-[13.5px] text-muted-foreground">
              Define domain metadata, standard entity schemas, and semantic relationships for your project.
            </p>
          </div>
        </div>
      </div>

      {error && (
        <div className="rounded-xl border border-rose-200 bg-rose-50/90 p-4 text-[13px] text-rose-800 shadow-2xs">
          <p className="font-medium">{error}</p>
        </div>
      )}

      <form onSubmit={handleSubmit} className="space-y-6">
        {/* Section 1: Core Metadata */}
        <div className="studio-panel p-5 sm:p-6 space-y-5">
          <div className="flex items-center gap-2 border-b border-muted pb-3">
            <Building2 className="h-4 w-4 text-primary" />
            <h2 className="text-[15px] font-semibold text-foreground">
              Ontology Metadata
            </h2>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            {/* Ontology Name */}
            <div className="sm:col-span-2 space-y-1.5">
              <label className="block text-[12.5px] font-medium text-foreground">
                Ontology Name <span className="text-rose-500">*</span>
              </label>
              <input
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Omnichannel Commerce & Customer 360"
                className="h-10 w-full rounded-lg border border-border bg-background px-3 text-[13.5px] text-foreground outline-none transition focus:border-primary focus:ring-1 focus:ring-primary/20"
              />
            </div>

            {/* Target Project */}
            <div className="space-y-1.5">
              <label className="block text-[12.5px] font-medium text-foreground">
                Target Project
              </label>
              {loadingProjects ? (
                <div className="flex h-10 items-center gap-2 rounded-lg border border-border bg-muted px-3 text-[13px] text-muted-foreground">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  Loading projects...
                </div>
              ) : projects.length === 0 ? (
                <Link to="/projects/new" className="text-sm font-medium text-primary">Create a project</Link>
              ) : (
                <CustomSelect
                  value={projectId}
                  onChange={(val) => setProjectId(val)}
                  options={projects.map((project) => ({ value: project.project_id, label: project.name }))}
                />
              )}
            </div>

            {/* Version Tag */}
            <div className="space-y-1.5">
              <label className="block text-[12.5px] font-medium text-foreground">
                Version Tag
              </label>
              <div className="relative">
                <GitBranch className="pointer-events-none absolute left-3 top-3 h-4 w-4 text-muted-foreground" />
                <input
                  type="text"
                  value={versionTag}
                  onChange={(e) => setVersionTag(e.target.value)}
                  placeholder="v1.0.0"
                  className="h-10 w-full rounded-lg border border-border bg-background pl-9 pr-3 font-mono text-[13px] text-foreground outline-none transition focus:border-primary focus:ring-1 focus:ring-primary/20"
                />
              </div>
            </div>

            {/* Domain Selection */}
            <div className="sm:col-span-2 space-y-1.5">
              <label className="block text-[12.5px] font-medium text-foreground">
                Industry Domain
              </label>
              <CustomSelect
                value={domainSelection}
                onChange={(val) => setDomainSelection(val)}
                options={DOMAIN_OPTIONS}
              />
              {domainSelection === 'Custom Domain' && (
                <input
                  type="text"
                  value={customDomain}
                  onChange={(e) => setCustomDomain(e.target.value)}
                  placeholder="Enter custom business domain (e.g. Renewable Energy Grid)"
                  className="mt-2 h-10 w-full rounded-lg border border-border bg-background px-3 text-[13.5px] text-foreground outline-none transition focus:border-primary"
                />
              )}
            </div>

            {/* Description */}
            <div className="sm:col-span-2 space-y-1.5">
              <label className="block text-[12.5px] font-medium text-foreground">
                Description & Semantic Scope
              </label>
              <textarea
                rows={3}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="Describe the business concepts, canonical entities, validation boundaries, and transformation goals..."
                className="w-full rounded-lg border border-border bg-background p-3 text-[13.5px] text-foreground outline-none transition focus:border-primary focus:ring-1 focus:ring-primary/20"
              />
            </div>
          </div>
        </div>

        {/* Section 3: Custom Governance Tags */}
        <div className="studio-panel p-5 sm:p-6 space-y-4">
          <div className="flex items-center justify-between border-b border-muted pb-3">
            <div className="flex items-center gap-2">
              <Tag className="h-4 w-4 text-primary" />
              <h2 className="text-[15px] font-semibold text-foreground">
                Governance Tags (Optional)
              </h2>
            </div>
            <button
              type="button"
              onClick={addTag}
              className="inline-flex items-center gap-1 text-[12px] font-medium text-primary hover:underline"
            >
              <Plus className="h-3 w-3" />
              Add Tag
            </button>
          </div>

          {metadataTags.length === 0 ? (
            <p className="text-[12.5px] text-muted-foreground">
              No custom tags attached. Click "Add Tag" to attach compliance or department keys.
            </p>
          ) : (
            <div className="space-y-2.5">
              {metadataTags.map((tag, idx) => (
                <div key={idx} className="flex items-center gap-2">
                  <input
                    type="text"
                    value={tag.key}
                    onChange={(e) => updateTag(idx, 'key', e.target.value)}
                    placeholder="Key (e.g. compliance)"
                    className="h-9 flex-1 rounded-lg border border-border bg-background px-3 font-mono text-[12px] text-foreground outline-none focus:border-primary"
                  />
                  <input
                    type="text"
                    value={tag.value}
                    onChange={(e) => updateTag(idx, 'value', e.target.value)}
                    placeholder="Value (e.g. SOC2_Type_II)"
                    className="h-9 flex-1 rounded-lg border border-border bg-background px-3 font-mono text-[12px] text-foreground outline-none focus:border-primary"
                  />
                  <button
                    type="button"
                    onClick={() => removeTag(idx)}
                    title="Remove tag"
                    className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-muted-foreground hover:bg-rose-50 hover:text-rose-600"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Action Buttons */}
        <div className="flex items-center justify-end gap-3 pt-2">
          <Link
            to="/ontology"
            className="inline-flex h-10 items-center justify-center rounded-lg border border-border bg-background px-4 text-[13px] font-medium text-muted-foreground shadow-2xs hover:bg-muted"
          >
            Cancel
          </Link>
          <button
            type="submit"
            disabled={submitting}
            className="inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-primary px-5 text-[13px] font-semibold text-white shadow-2xs transition-all hover:bg-[#0059b3] disabled:cursor-not-allowed disabled:opacity-60"
          >
            {submitting ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                Creating Ontology...
              </>
            ) : (
              <>
                <Plus className="h-4 w-4" />
                Create & Open Studio
              </>
            )}
          </button>
        </div>
      </form>
    </div>
  )
}
