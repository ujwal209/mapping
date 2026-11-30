import { createFileRoute, Link } from '@tanstack/react-router'
import { useState } from 'react'
import { ArrowLeft, ArrowRight, Check, Code2, Play, Sparkles } from 'lucide-react'
import { CustomSelect } from '@/components/CustomSelect'
import { TransformationExpressionEditor } from '@/components/TransformationExpressionEditor'
import { toast } from 'sonner'
import { invalidateMappingCatalog } from '@/components/pair-mapping/TransformPicker'
import { transformationsApi } from '@/lib/transformations-api'

export const Route = createFileRoute('/(platfrom)/transformations/new')({ component: NewTransformationPage })

const templates = [
  { value: 'clean', label: 'Clean text', hint: 'Trim spaces and uppercase', expression: 'upper(trim(value))', sample: '  Acme supply  ', format: 'text' },
  { value: 'missing', label: 'Fill missing values', hint: 'Replace null with a fallback', expression: 'if_null(value, "Unknown")', sample: 'null', format: 'json' },
  { value: 'replace', label: 'Replace characters', hint: 'Remove dashes from a code', expression: 'replace(value, "-", "")', sample: 'AB-100-42', format: 'text' },
  { value: 'round', label: 'Round a number', hint: 'Keep two decimal places', expression: 'round(value, 2)', sample: '42.567', format: 'json' },
]

function NewTransformationPage() {
  const navigate = Route.useNavigate()
  const [label, setLabel] = useState('')
  const [expression, setExpression] = useState('')
  const [sample, setSample] = useState('')
  const [template, setTemplate] = useState('blank')
  const [jsonSample, setJsonSample] = useState(false)
  const [preview, setPreview] = useState<{ expression: string; sample: string; json: boolean; result: string; value: unknown }>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState<'test' | 'create' | 'generate' | null>(null)
  const [instruction, setInstruction] = useState('')
  const [generationError, setGenerationError] = useState('')
  const [generated, setGenerated] = useState(false)
  const verified = preview?.expression === expression && preview.sample === sample && preview.json === jsonSample ? preview : undefined

  async function test() {
    setBusy('test')
    setError('')
    setPreview(undefined)
    try {
      const value: unknown = jsonSample ? JSON.parse(sample) : sample
      const response = await transformationsApi.testDsl({ dsl_expression: expression.trim(), source_values: [value] })
      if (!response.valid) throw new Error(response.error || 'The expression failed.')
      setPreview({ expression, sample, json: jsonSample, value, result: JSON.stringify(response.result) ?? 'null' })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not validate this expression.')
    } finally {
      setBusy(null)
    }
  }

  async function generate() {
    if (busy || !instruction.trim()) return
    setBusy('generate')
    setGenerationError('')
    try {
      const value: unknown = jsonSample ? JSON.parse(sample) : sample
      const draft = await transformationsApi.generate({ instruction: instruction.trim(), sample: value })
      setExpression(draft.expression)
      setTemplate('blank')
      setPreview(undefined)
      setError('')
      setGenerated(true)
    } catch (err) {
      setGenerationError(err instanceof Error ? err.message : 'Could not generate a transformation.')
    } finally {
      setBusy(null)
    }
  }

  async function create(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!verified || busy) return
    const name = label.trim()
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 56)
    if (!slug) { toast.error('Use a name with at least one letter or number.'); return }
    setBusy('create')
    setError('')
    try {
      await transformationsApi.create({ key: `custom_${slug}`, label: name, dsl_expression: expression.trim(),
        arity_min: 1, arity_max: 1, sample_values: [verified.value] })
      invalidateMappingCatalog()
      toast.success('Transformation created.')
      await navigate({ to: '/transformations' })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create this transformation.')
    } finally {
      setBusy(null)
    }
  }

  function selectTemplate(key: string) {
    const selected = templates.find(item => item.value === key)
    setTemplate(key)
    setGenerated(false)
    setExpression(selected?.expression ?? '')
    setSample(selected?.sample ?? '')
    setJsonSample(selected?.format === 'json')
    setPreview(undefined)
    setError('')
  }

  const fieldClass = 'w-full rounded-md bg-muted/60 px-3 py-2.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-primary'
  return (
    <section className="mx-auto max-w-5xl space-y-5 px-1 py-4 sm:px-4">
      <header className="space-y-2">
        <Link to="/transformations" className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-primary">
          <ArrowLeft size={15} /> Transformations
        </Link>
        <h1>New Transformation</h1>
      </header>
      <form onSubmit={create} className="space-y-4">
        <fieldset disabled={!!busy} className="grid min-w-0 gap-4 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
          <section className="studio-panel min-w-0 space-y-4 p-4 sm:p-5">
            <label className="block space-y-1.5 text-sm font-medium">
              <span>Name</span>
              <input required maxLength={100} value={label} onChange={event => setLabel(event.target.value)}
                className={fieldClass} placeholder="e.g. Clean customer codes" />
            </label>
            <CustomSelect label="Function template" value={template} disabled={!!busy} onChange={selectTemplate}
              options={[{ value: 'blank', label: 'Start from scratch' }, ...templates]} />
            <details className="rounded-md bg-muted/60 p-3">
              <summary className="cursor-pointer text-sm font-medium"><Sparkles size={15} className="mr-1 inline" /> Generate with AI</summary>
              <label className="mt-3 block space-y-1 text-sm">
                <span>Describe the transformation</span>
                <textarea maxLength={1000} rows={3} value={instruction} onChange={event => { setInstruction(event.target.value); setGenerationError('') }}
                  className={fieldClass} placeholder="Remove dashes from customer codes and convert letters to uppercase" />
              </label>
              <p className="my-2 text-xs text-muted-foreground">The draft is checked against the sample in Preview.</p>
              {generationError && <p role="alert" className="mb-2 break-words text-sm text-destructive">{generationError}</p>}
              <button type="button" className="studio-utility" disabled={!!busy || !instruction.trim()} onClick={() => void generate()}>
                {busy === 'generate' ? 'Generating…' : expression ? 'Replace expression with AI draft' : 'Generate draft'}
              </button>
            </details>
            <div className="overflow-hidden rounded-md bg-muted/60">
              <label htmlFor="transformation-expression" className="flex items-center gap-2 px-3 py-2.5 text-sm font-medium">
                <Code2 size={15} /> Expression
              </label>
              <TransformationExpressionEditor value={expression} onChange={value => { setExpression(value); setError(''); setPreview(undefined); setGenerated(false) }} />
            </div>
            <p className="text-xs text-muted-foreground"><code>value</code> represents the current source column value.</p>
            {generated && !verified && <p role="status" className="text-xs text-primary">AI draft validated. Run a preview and check the output before saving.</p>}
          </section>

          <section className="studio-panel min-w-0 space-y-4 p-4 sm:p-5">
            <h2 className="text-base font-semibold">Preview</h2>
            <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_8rem]">
              <label className="block min-w-0 space-y-1.5 text-sm font-medium">
                <span>Sample input</span>
                <input value={sample} onChange={event => { setSample(event.target.value); setError(''); setPreview(undefined); setGenerated(false) }}
                  className={fieldClass} placeholder="Enter a sample value" />
              </label>
              <CustomSelect label="Input type" value={jsonSample ? 'json' : 'text'} disabled={!!busy}
                options={[{ value: 'text', label: 'Text' }, { value: 'json', label: 'JSON' }]}
                onChange={value => { setJsonSample(value === 'json'); setError(''); setPreview(undefined); setGenerated(false) }} />
            </div>
            <div className="min-h-24 space-y-2 rounded-md bg-muted/60 p-3" aria-live="polite">
              <div className="flex items-center justify-between gap-2 text-xs font-medium">
                <span>Output</span>
                {verified && <span className="inline-flex items-center gap-1 text-primary"><Check size={14} /> Validated</span>}
              </div>
              {error ? <p role="alert" className="break-words text-sm text-destructive">{error}</p>
                : verified ? <output className="block whitespace-pre-wrap break-all text-sm">{verified.result}</output>
                : <p className="text-sm text-muted-foreground">Run a preview to check the result.</p>}
            </div>
            <button type="button" className="studio-utility" disabled={!!busy || !expression.trim()} onClick={() => void test()}>
              <Play size={14} /> {busy === 'test' ? 'Validating…' : 'Run preview'}
            </button>
          </section>
        </fieldset>
        <footer className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm text-muted-foreground">{verified ? 'Ready to save.' : 'A successful preview is required to save.'}</p>
          <button type="submit" disabled={!!busy || !label.trim() || !verified}
            className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2.5 text-sm font-semibold text-primary-foreground disabled:opacity-50">
            {busy === 'create' ? 'Creating…' : 'Create transformation'} <ArrowRight size={15} />
          </button>
        </footer>
      </form>
    </section>
  )
}
