import { WorkspaceLoading } from '@/components/WorkspaceLoading'
import { CustomSelect } from '@/components/CustomSelect'
import { useEffect, useMemo, useState } from 'react';
import { createFileRoute, Link, useNavigate } from '@tanstack/react-router';
import {
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ArrowDown,
  Rocket,
  FileEdit,
  Layers,
  AlertTriangle,
  LoaderCircle,
} from 'lucide-react';
import { toast } from 'sonner';
import { authenticatedFetch, resolveProjectId, API_V1, authHeaders } from '../../../lib/api-config';
import { migrationsApi, type CreateRunPayload, type MigrationPreflight } from '../../../lib/migrations-api';
import { pairMappingApi, type PairMappingSet } from '../../../lib/pair-mapping-api';

export const Route = createFileRoute('/(platfrom)/migrations/new')({
  validateSearch: (search: Record<string, unknown>): { project_id?: string } => ({
    project_id:
      typeof search.project_id === 'string' && search.project_id.trim()
        ? search.project_id.trim()
        : undefined,
  }),
  component: NewMigrationPage,
});

interface SystemInfo {
  system_id: string;
  name: string;
  connector_type: string;
  project_id?: string;
}

const ORDER_PAGE_SIZE = 25;

function MigrationLoadOrder({ order, recommended, violations, onChange, reset }: {
  order: string[];
  recommended: MigrationPreflight['load_order'];
  violations: Map<string, string[]>;
  onChange: (order: string[]) => void;
  reset: () => void;
}) {
  const [page, setPage] = useState(0);
  const pageCount = Math.ceil(order.length / ORDER_PAGE_SIZE);
  const currentPage = Math.min(page, pageCount - 1);
  const start = currentPage * ORDER_PAGE_SIZE;
  const parentsByTable = new Map(recommended.map(item => [item.table, item.parents]));
  const move = (index: number, newIndex: number) => {
    if (!Number.isInteger(newIndex) || newIndex < 0 || newIndex >= order.length || newIndex === index) return;
    const next = [...order];
    const [table] = next.splice(index, 1);
    next.splice(newIndex, 0, table);
    onChange(next);
    setPage(Math.floor(newIndex / ORDER_PAGE_SIZE));
  };

  return <section className="studio-panel space-y-3 p-4" aria-label="Table load order">
    <div className="flex flex-wrap items-start justify-between gap-2">
      <div>
        <h2 className="font-semibold">Table load order</h2>
        <p className="mt-1 text-sm text-muted-foreground">The recommended order loads independent tables first, then tables that depend on them.</p>
      </div>
      <button type="button" className="studio-utility" onClick={() => { reset(); setPage(0); }}>Use recommended order</button>
    </div>
    {violations.size > 0 && <p role="alert" className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">
      {violations.size} {violations.size === 1 ? 'table would' : 'tables would'} load before required parents. Move the parents earlier before starting the migration.
    </p>}
    <ol start={start + 1} className="divide-y divide-muted">
      {order.slice(start, start + ORDER_PAGE_SIZE).map((table, offset) => {
        const index = start + offset;
        const late = violations.get(table);
        const parents = parentsByTable.get(table) ?? [];
        return <li key={table} className="flex items-center gap-3 py-2">
          <input key={index} type="number" min={1} max={order.length} defaultValue={index + 1}
            aria-label={`Load position for ${table}`}
            className="w-16 shrink-0 rounded-md bg-muted px-2 py-1 text-sm tabular-nums"
            onBlur={event => { const value = event.target.valueAsNumber; event.target.value = String(index + 1); move(index, value - 1); }}
            onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur(); } }}
          />
          <div className="min-w-0 flex-1">
            <p className="break-words text-sm font-medium">{table}</p>
            {late ? <p className="break-words text-xs text-destructive">Load after {late.join(', ')} to prevent foreign-key errors.</p>
              : <p className="break-words text-xs text-muted-foreground">{parents.length ? `Depends on ${parents.join(', ')}` : 'No dependencies in this run'}</p>}
          </div>
          <button type="button" aria-label={`Move ${table} earlier`} disabled={index === 0} onClick={() => move(index, index - 1)} className="p-1.5 hover:text-primary disabled:opacity-30"><ArrowUp size={15} /></button>
          <button type="button" aria-label={`Move ${table} later`} disabled={index + 1 === order.length} onClick={() => move(index, index + 1)} className="p-1.5 hover:text-primary disabled:opacity-30"><ArrowDown size={15} /></button>
        </li>;
      })}
    </ol>
    {pageCount > 1 && <div className="flex items-center justify-end gap-3 text-xs">
      <button type="button" aria-label="Previous order page" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)} className="p-1 disabled:opacity-30"><ArrowLeft size={15} /></button>
      <span>{currentPage + 1} / {pageCount}</span>
      <button type="button" aria-label="Next order page" disabled={currentPage + 1 === pageCount} onClick={() => setPage(currentPage + 1)} className="p-1 disabled:opacity-30"><ArrowRight size={15} /></button>
    </div>}
  </section>;
}

function NewMigrationPage() {
  const search = Route.useSearch();
  const navigate = useNavigate();
  const projectId = resolveProjectId(search.project_id ?? null);

  const [loadingSets, setLoadingSets] = useState(true);
  const [mappingSets, setMappingSets] = useState<PairMappingSet[]>([]);
  const [selectedSetId, setSelectedSetId] = useState<string>('');
  const [systemsMap, setSystemsMap] = useState<Record<string, SystemInfo>>({});
  const [name, setName] = useState('');
  const [versionTag, setVersionTag] = useState('1.0.0');
  const [description, setDescription] = useState('');
  const [reviewMode, setReviewMode] = useState<'STANDARD' | 'STRICT' | 'REHEARSAL'>('STANDARD');
  const [batchSize, setBatchSize] = useState(1000);
  const [selectedTables, setSelectedTables] = useState<Record<string, boolean>>({});
  const [tableLoadModes, setTableLoadModes] = useState<Record<string, 'UPSERT' | 'APPEND' | 'REPLACE'>>({});
  const [uniqueKeys, setUniqueKeys] = useState<Record<string, string[]>>({});
  const [upsertKeys, setUpsertKeys] = useState<Record<string, string[]>>({});
  const [maskingColumns, setMaskingColumns] = useState<Record<string, string[]>>({});
  const [openMaskingPair, setOpenMaskingPair] = useState('');
  const [tableSearch, setTableSearch] = useState('');
  const [selectedOnly, setSelectedOnly] = useState(false);
  const [tablePage, setTablePage] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Load Mapping Sets & Systems strictly scoped to current user & project
  useEffect(() => {
    async function loadData() {
      setLoadingSets(true);
      setError(null);
      try {
        const sysQuery = projectId ? `?project_id=${encodeURIComponent(projectId)}` : '';
        const sysRes = await authenticatedFetch(`${API_V1}/systems${sysQuery}`, {
          headers: authHeaders(),
        });
        const sysData = sysRes.ok ? await sysRes.json() : [];
        const sMap: Record<string, SystemInfo> = {};
        for (const s of Array.isArray(sysData) ? sysData : []) {
          if (s.is_deleted || s.deleted_at || s.status === 'DELETED') continue;
          if (projectId && s.project_id && s.project_id !== projectId) continue;
          sMap[s.system_id] = {
            system_id: s.system_id,
            name: s.name,
            connector_type: s.connector_type,
            project_id: s.project_id,
          };
        }
        setSystemsMap(sMap);

        // Fetch pair mapping sets and strictly exclude deleted or cross-project/cross-user sets
        const rawSets = await pairMappingApi.list(projectId);
        const validSets = (rawSets || []).filter((s: any) => {
          const status = String(s.status || '').toUpperCase();
          if (status === 'DELETED' || status === 'ARCHIVED') return false;
          if (s.is_deleted === true || Boolean(s.deleted_at)) return false;
          // Enforce strict project scoping when project_id is present
          if (projectId && s.project_id && s.project_id !== projectId) return false;
          // Exclude sets referencing systems that no longer exist for this user/project
          if (Object.keys(sMap).length > 0) {
            if (s.source_system_id && !sMap[s.source_system_id]) return false;
            if (s.target_system_id && !sMap[s.target_system_id]) return false;
          }
          return true;
        });

        setMappingSets(validSets);

        const approved = validSets.filter(set => set.status === 'APPROVED');
        const first = approved.length === 1 ? approved[0] : undefined;
        if (first) {
          setSelectedSetId(first.set_id);
          setName(first.name ? `${first.name} Migration` : 'Data Pipeline Migration');
          setVersionTag(first.version_tag || '1.0.0');

          const initialSel: Record<string, boolean> = {};
          const initialModes: Record<string, 'UPSERT' | 'APPEND' | 'REPLACE'> = {};
          for (const p of first.pairs || []) {
            initialSel[p.pair_id] = true;
            initialModes[p.pair_id] = p.columns.some(column => column.transformation_rule === 'generate_key_integer') ? 'APPEND' : 'UPSERT';
          }
          setSelectedTables(initialSel);
          setTableLoadModes(initialModes);
        } else {
          setSelectedSetId('');
        }
      } catch (e: any) {
        setError(e?.message || 'Failed to load mapping sets');
      } finally {
        setLoadingSets(false);
      }
    }
    void loadData();
  }, [projectId]);

  const approvedSets = useMemo(
    () => mappingSets.filter((s) => s.status === 'APPROVED'),
    [mappingSets]
  );
  const selectedSet = useMemo(
    () => mappingSets.find((s) => s.set_id === selectedSetId) || null,
    [mappingSets, selectedSetId]
  );

  const [preflight, setPreflight] = useState<{ payload: CreateRunPayload; report?: MigrationPreflight; error?: string }>();
  const preflightPayload = useMemo<CreateRunPayload | null>(() => {
    if (!selectedSet) return null;
    const pairs = selectedSet.pairs.filter(pair => selectedTables[pair.pair_id]);
    if (!pairs.length) return null;
    return { project_id: projectId, pair_mapping_set_id: selectedSet.set_id, review_mode: reviewMode,
      included_pair_ids: pairs.map(pair => pair.pair_id),
      table_load_overrides: pairs.map(pair => ({ source_table: pair.source_table, target_table: pair.target_table,
        load_mode: tableLoadModes[pair.pair_id] || 'UPSERT', additional_unique_columns: uniqueKeys[pair.pair_id],
        masking_columns: maskingColumns[pair.pair_id], upsert_key_columns: upsertKeys[pair.pair_id] })) };
  }, [projectId, selectedSet, selectedTables, tableLoadModes, reviewMode, uniqueKeys, maskingColumns, upsertKeys]);
  const [preflightRetry, setPreflightRetry] = useState(0);
  useEffect(() => {
    if (!preflightPayload) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      migrationsApi.preflight(preflightPayload, controller.signal).then(report => {
        if (!controller.signal.aborted) setPreflight({ payload: preflightPayload, report });
      }).catch(error => {
        if (!controller.signal.aborted) setPreflight({ payload: preflightPayload, error: error.message });
      });
    }, 550);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [preflightPayload, preflightRetry]);
  const currentPreflight = preflight?.payload === preflightPayload ? preflight : undefined;
  const orderScope = JSON.stringify([projectId, selectedSetId, preflightPayload?.included_pair_ids]);
  const [customOrder, setCustomOrder] = useState<{ scope: string; order: string[] }>();
  const recommendedOrder = currentPreflight?.report?.load_order ?? [];
  const override = customOrder?.scope === orderScope ? customOrder.order : undefined;
  const loadOrder = override ?? recommendedOrder.map(item => item.table);
  const positions = new Map(loadOrder.map((table, index) => [table, index]));
  const violations = new Map<string, string[]>();
  for (const item of recommendedOrder) {
    const late = item.parents.filter(parent => positions.get(parent)! > positions.get(item.table)!);
    if (late.length) violations.set(item.table, late);
  }
  const batchValid = Number.isInteger(batchSize) && batchSize >= 100 && batchSize <= 50_000;
  const canCreate = currentPreflight?.report?.ready && violations.size === 0 && batchValid;
  const matchingPairs = (selectedSet?.pairs ?? []).filter(pair => {
    const text = tableSearch.trim().toLowerCase();
    return (!selectedOnly || selectedTables[pair.pair_id]) &&
      (pair.source_table.toLowerCase().includes(text) || pair.target_table.toLowerCase().includes(text));
  });
  const tablePageCount = Math.max(1, Math.ceil(matchingPairs.length / ORDER_PAGE_SIZE));
  const visibleTablePage = Math.min(tablePage, tablePageCount - 1);
  const updateMatchingSelection = (checked: boolean) => setSelectedTables(current => ({
    ...current, ...Object.fromEntries(matchingPairs.map(pair => [pair.pair_id, checked])),
  }));

  const handleSelectSet = (setId: string) => {
    setSelectedSetId(setId);
    setTableSearch('');
    setSelectedOnly(false);
    setTablePage(0);
    setUniqueKeys({});
    setUpsertKeys({});
    setMaskingColumns({});
    setOpenMaskingPair('');
    const chosen = mappingSets.find((s) => s.set_id === setId);
    if (chosen) {
      setName(chosen.name ? `${chosen.name} Migration` : 'Data Pipeline Migration');
      setVersionTag(chosen.version_tag || '1.0.0');

      const initialSel: Record<string, boolean> = {};
      const initialModes: Record<string, 'UPSERT' | 'APPEND' | 'REPLACE'> = {};
      for (const p of chosen.pairs || []) {
        initialSel[p.pair_id] = true;
        initialModes[p.pair_id] = p.columns.some(column => column.transformation_rule === 'generate_key_integer') ? 'APPEND' : 'UPSERT';
      }
      setSelectedTables(initialSel);
      setTableLoadModes(initialModes);
    }
  };

  const handleToggleTable = (table: string) => {
    setSelectedTables((prev) => ({
      ...prev,
      [table]: !prev[table],
    }));
  };

  const handleSetTableMode = (
    table: string,
    mode: 'UPSERT' | 'APPEND' | 'REPLACE'
  ) => {
    setTableLoadModes((prev) => ({
      ...prev,
      [table]: mode,
    }));
  };

  const handleSubmit = async (asDraft: boolean) => {
    if (!selectedSet) {
      toast.error('Select an approved column mapping.');
      return;
    }
    if (!asDraft && selectedSet.status !== 'APPROVED') {
      toast.error(
        'The selected schema is in DRAFT status. Please click "Approve Schema Now" above, or save as Draft Migration.'
      );
      return;
    }
    if (!name.trim()) {
      toast.error('Please provide a migration name.');
      return;
    }

    if (!preflightPayload || !canCreate) return;

    setSubmitting(true);
    setError(null);
    const payload = { ...preflightPayload, table_order: override, batch_size: batchSize, name: name.trim(), description: description.trim(),
      version_tag: versionTag.trim() || '1.0.0' };

    try {
      if (asDraft) {
        const draft = await migrationsApi.createDraft(payload);
        toast.success('Migration draft created successfully');
        navigate({
          to: '/migrations/$id',
          params: { id: draft.run_id },
          search: { project_id: projectId },
        });
      } else {
        const run = await migrationsApi.create(payload, batchSize);
        toast.success('Migration run launched successfully');
        navigate({
          to: '/migrations/$id',
          params: { id: run.run_id },
          search: { project_id: projectId },
        });
      }
    } catch (e: any) {
      setError(e?.message || 'Failed to submit migration');
      toast.error(e?.message || 'Submission failed');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-[calc(100vh-4rem)] bg-background text-foreground pb-20">
      <div className="mx-auto max-w-4xl px-4 sm:px-6 lg:px-8 py-8 space-y-6">
        {/* Header */}
        <div className="flex items-center gap-3 border-b border-border pb-5">
          <button
            type="button"
            onClick={() =>
              navigate({
                to: '/migrations',
                search: { project_id: projectId },
              })
            }
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-border bg-background text-muted-foreground hover:bg-muted transition shadow-xs"
          >
            <ArrowLeft className="w-4 h-4" />
          </button>
          <div>
            <h1 className="text-xl font-bold tracking-tight text-foreground">
              New Migration
            </h1>
            <p className="text-xs text-muted-foreground mt-0.5">
              Choose an approved column mapping, configure the tables to migrate, and launch or save a draft.
            </p>
          </div>
        </div>

        {loadingSets ? (
          <WorkspaceLoading label="Loading approved mappings…" layout="form" />
        ) : approvedSets.length === 0 ? (
          <div className="studio-panel p-10 text-center space-y-3">
            <Layers className="w-8 h-8 text-muted-foreground mx-auto" />
            <h3 className="text-sm font-semibold text-foreground">
              No approved column mappings available
            </h3>
            <p className="text-xs text-muted-foreground max-w-sm mx-auto">
              Approve a schema mapping for this project before creating a migration.
            </p>
            <div className="pt-2">
              <button
                type="button"
                onClick={() =>
                  navigate({
                    to: '/schema-mapping',
                    search: { project_id: projectId },
                  })
                }
                className="inline-flex items-center gap-1.5 h-8 px-3.5 rounded-lg bg-slate-900 text-white text-xs font-medium hover:bg-slate-800 transition shadow-xs"
              >
                Go to Column Mapping
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-5">
            <section className="studio-panel space-y-4 p-5">
              <div>
                <h2 className="text-base font-semibold">1. Choose a column mapping</h2>
                <p className="text-sm text-muted-foreground">Select an approved mapping to load its source, target, and table pairs.</p>
              </div>
              <CustomSelect label="Approved column mapping" placeholder="Select an approved column mapping" value={selectedSetId} onChange={handleSelectSet}
                options={approvedSets.map(set => ({ value: set.set_id, label: set.name || set.set_id,
                  hint: `${systemsMap[set.source_system_id ?? '']?.name || 'Source'} → ${systemsMap[set.target_system_id ?? '']?.name || 'Target'} · ${set.pairs.length} table pairs` }))} />
            </section>

            {/* Step 2: Migration Identity */}
            <div className="studio-panel p-5 space-y-3.5">
              <div className="flex items-center gap-2 border-b border-border pb-2.5">
                <span className="flex h-5 w-5 rounded bg-muted text-foreground items-center justify-center text-[11px] font-bold font-mono">
                  2
                </span>
                <h2 className="text-sm font-semibold text-foreground">
                  Migration Parameters
                </h2>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3.5">
                <div className="sm:col-span-2 space-y-1">
                  <label className="block text-xs font-medium text-foreground">
                    Migration Name *
                  </label>
                  <input
                    type="text"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="e.g. Core Database Migration"
                    className="w-full h-8 rounded-lg border border-border bg-background px-3 text-xs text-foreground placeholder:text-muted-foreground focus:border-border focus:outline-none"
                  />
                </div>

                <div className="space-y-1">
                  <label className="block text-xs font-medium text-foreground">
                    Version Tag
                  </label>
                  <input
                    type="text"
                    value={versionTag}
                    onChange={(e) => setVersionTag(e.target.value)}
                    placeholder="1.0.0"
                    className="w-full h-8 rounded-lg border border-border bg-background px-3 text-xs text-foreground font-mono focus:border-border focus:outline-none"
                  />
                </div>

                <div className="sm:col-span-3 space-y-1">
                  <label className="block text-xs font-medium text-foreground">
                    Description (Optional)
                  </label>
                  <textarea
                    rows={2}
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    placeholder="Optional notes regarding this migration batch."
                    className="w-full rounded-lg border border-border bg-background p-2.5 text-xs text-foreground placeholder:text-muted-foreground focus:border-border focus:outline-none"
                  />
                </div>
              </div>
            </div>

            {/* Step 3: Table Selection & Load Mode Matrix */}
            {selectedSet && selectedSet.pairs && (
              <div className="studio-panel p-5 space-y-3.5">
                <div className="flex items-center justify-between border-b border-border pb-2.5">
                  <div className="flex items-center gap-2">
                    <span className="flex h-5 w-5 rounded bg-muted text-foreground items-center justify-center text-[11px] font-bold font-mono">
                      3
                    </span>
                    <h2 className="text-sm font-semibold text-foreground">
                      Table scope and load modes
                    </h2>
                  </div>
                  <span className="text-xs text-muted-foreground font-mono">
                    {Object.values(selectedTables).filter(Boolean).length} of{' '}
                    {selectedSet.pairs.length} selected
                  </span>
                </div>

                <p className="text-xs text-muted-foreground">Choose which tables to migrate. Append inserts new rows. Upsert merges rows using the destination match key. Replace requires destination recovery support.</p>
                <div className="flex flex-wrap items-center gap-2">
                  <input aria-label="Filter migration tables" placeholder="Search source or destination"
                    value={tableSearch} onChange={event => { setTableSearch(event.target.value); setTablePage(0); }}
                    className="h-8 min-w-44 flex-1 rounded-md bg-muted px-3 text-xs" />
                  <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <input type="checkbox" checked={selectedOnly} onChange={event => { setSelectedOnly(event.target.checked); setTablePage(0); }} />
                    Selected only
                  </label>
                  <button type="button" className="studio-utility" disabled={!matchingPairs.length || selectedOnly} onClick={() => updateMatchingSelection(true)}>Select matching</button>
                  <button type="button" className="studio-utility" disabled={!matchingPairs.length} onClick={() => updateMatchingSelection(false)}>Clear matching</button>
                </div>
                <div className="divide-y divide-border rounded-lg shadow-sm">
                  {!matchingPairs.length && <p className="p-3 text-xs text-muted-foreground">No tables match these filters.</p>}
                  {matchingPairs.slice(visibleTablePage * ORDER_PAGE_SIZE, (visibleTablePage + 1) * ORDER_PAGE_SIZE).map((p) => {
                    const included = !!selectedTables[p.pair_id];
                    const mode = tableLoadModes[p.pair_id] || 'UPSERT';
                    const hasGeneratedId = p.columns.some(column => column.transformation_rule === 'generate_key_integer');
                    const destinationType = systemsMap[selectedSet.target_system_id ?? '']?.connector_type?.toLowerCase();
                    const maskable = p.columns.filter(column => !column.target_primary_key &&
                      column.transformation_rule !== 'generate_key_integer' &&
                      (column.matched_source_column || column.generation_keys?.length || column.default_value));

                    const approvedMasks = p.columns.filter(column => column.transformation_rule === 'mask').map(column => column.target_column);
                    const selectedMasks = maskingColumns[p.pair_id] ?? [];
                    const maskCount = new Set([...approvedMasks, ...selectedMasks]).size;
                    const missingMasks = p.requires_masking && !maskCount;
                    const maskingOpen = openMaskingPair === p.pair_id;

                    return (
                      <div
                        key={p.pair_id}
                        className={`p-3 flex flex-wrap items-start sm:items-center justify-between gap-3 transition ${
                          included ? 'bg-background' : 'bg-muted opacity-60'
                        }`}
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <input
                            type="checkbox"
                            aria-label={`Include ${p.target_table} in this migration`}
                            checked={included}
                            onChange={() => handleToggleTable(p.pair_id)}
                            className="h-4 w-4 rounded border-border text-foreground focus:ring-slate-900"
                          />
                          <div className="space-y-0.5 min-w-0">
                            <div className="flex items-center gap-2 font-mono text-xs">
                              <span className="font-semibold text-foreground break-all">
                                {p.source_table}
                              </span>
                              <ArrowRight className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
                              <span className="font-semibold text-foreground break-all">
                                {p.target_table}
                              </span>
                            </div>
                            <div className="text-[11px] text-muted-foreground">
                              {p.columns?.length || 0} column rules
                            </div>
                          </div>
                        </div>

                        {included && (
                          <div className="flex items-center gap-1 self-end sm:self-center">
                            {(['UPSERT', 'APPEND', 'REPLACE'] as const).map(
                              (m) => {
                                const active = mode === m;
                                const unavailable = m === 'REPLACE' ? destinationType !== 'memory' || hasGeneratedId
                                  : m === 'UPSERT' && hasGeneratedId && destinationType !== 'supabase';
                                return (
                                  <button
                                    key={m}
                                    type="button"
                                    aria-pressed={active}
                                    disabled={unavailable}
                                    title={unavailable ? m === 'REPLACE' ? 'Replace requires a destination recovery checkpoint and mapped keys' : 'Generated IDs require a supported alternate Upsert key' : undefined}
                                    onClick={() =>
                                      handleSetTableMode(p.pair_id, m)
                                    }
                                    className={`px-2 py-0.5 rounded text-[11px] font-mono font-medium transition disabled:cursor-not-allowed disabled:opacity-40 ${
                                      active
                                        ? 'bg-slate-900 text-white'
                                        : 'bg-muted text-muted-foreground hover:bg-slate-200'
                                    }`}
                                  >
                                    {m}
                                  </button>
                                );
                              }
                            )}
                          </div>
                        )}
                        {included && mode === 'UPSERT' && hasGeneratedId && <label className="w-full space-y-1 rounded-md bg-muted/60 p-3 text-xs">
                          <span className="block font-semibold">Upsert match key</span>
                          <input className="w-full rounded-md bg-card px-2 py-1.5" placeholder="mandt, matnr"
                            aria-label={`Upsert match key for ${p.target_table}`}
                            defaultValue={upsertKeys[p.pair_id]?.join(', ') ?? ''}
                            onBlur={event => {
                              const columns = [...new Set(event.target.value.split(',').map(value => value.trim()).filter(Boolean))];
                              if (columns.join(',') !== (upsertKeys[p.pair_id] ?? []).join(',')) {
                                setUpsertKeys(current => ({ ...current, [p.pair_id]: columns }));
                              }
                            }} />
                          <span className="block text-muted-foreground">Enter mapped columns from one destination unique constraint. Supabase keeps the ID of matched rows and assigns IDs to new rows.</span>
                        </label>}
                        {included && mode === 'APPEND' && <details className="w-full shrink-0 text-xs sm:w-44">
                          <summary className="cursor-pointer font-medium text-muted-foreground">Additional unique key</summary>
                          <label className="mt-2 block space-y-1">
                            <span>Destination columns in one unique constraint</span>
                            <input className="w-full rounded-md bg-muted px-2 py-1.5" placeholder="mandt, matnr"
                              aria-label={`Additional unique key for ${p.target_table}`}
                              defaultValue={uniqueKeys[p.pair_id]?.join(', ') ?? ''}
                              onBlur={event => {
                                const columns = [...new Set(event.target.value.split(',').map(value => value.trim()).filter(Boolean))];
                                if (columns.join(',') !== (uniqueKeys[p.pair_id] ?? []).join(',')) {
                                  setUniqueKeys(current => ({ ...current, [p.pair_id]: columns }));
                                }
                              }} />
                          </label>
                        </details>}
                        {included && <button type="button" aria-expanded={maskingOpen}
                          aria-controls={`masking-${p.pair_id}`}
                          onClick={() => setOpenMaskingPair(maskingOpen ? '' : p.pair_id)}
                          className={`rounded-md px-2.5 py-1.5 text-xs font-medium ${missingMasks ? 'bg-destructive/10 text-destructive' : 'bg-muted text-foreground hover:bg-muted/70'}`}>
                          {missingMasks ? 'Masking required · choose columns' : maskCount ? `Masking · ${maskCount} selected` : 'Masking · off'}
                        </button>}
                        {included && maskingOpen && (
                          <section id={`masking-${p.pair_id}`} aria-label={`Masking for ${p.target_table}`}
                            className="basis-full space-y-3 rounded-lg bg-muted/50 p-4 text-xs">
                            <div className="flex flex-wrap items-start justify-between gap-2">
                              <div className="space-y-1">
                                <h3 className="text-sm font-semibold">Masking for {p.target_table}</h3>
                                <p className="text-muted-foreground">Selected values are hidden in the destination copy. The source values stay intact.</p>
                              </div>
                              <button type="button" disabled={!selectedMasks.length}
                                onClick={() => setMaskingColumns(current => ({ ...current, [p.pair_id]: [] }))}
                                className="rounded-md px-2 py-1 text-primary underline disabled:opacity-40">Reset to mapping</button>
                            </div>
                            {missingMasks && <p role="alert" className="rounded-md bg-destructive/10 px-3 py-2 text-destructive">
                              Select the sensitive columns that need masking before starting this migration.
                            </p>}
                            {!p.requires_masking && !maskCount && <p className="text-muted-foreground">Masking is optional for this table. Select any sensitive columns you want to hide.</p>}
                            {maskCount > 0 && <p className="rounded-md bg-amber-500/10 px-3 py-2 text-foreground">
                              Masking changes the values written to the destination. Review the masked output before approving the load.
                            </p>}
                            <fieldset className="grid max-h-48 gap-2 overflow-auto sm:grid-cols-2 lg:grid-cols-3">
                              <legend className="mb-2 font-medium">Destination columns</legend>
                              {maskable.length === 0 && <p className="text-muted-foreground">No mapped non-key columns can be selected. Review the column mapping.</p>}
                              {[...new Map([...maskable, ...p.columns.filter(column => approvedMasks.includes(column.target_column))].map(column => [column.target_column, column])).values()].map(column => {
                                const name = column.target_column;
                                const approved = approvedMasks.includes(name);
                                const active = approved || selectedMasks.includes(name);
                                return <label key={name} className="flex items-start gap-2 rounded-md bg-card p-2.5 shadow-sm">
                                  <input className="mt-0.5" type="checkbox" checked={active} disabled={approved} onChange={event => {
                                    const checked = event.target.checked;
                                    setMaskingColumns(current => ({ ...current, [p.pair_id]: checked
                                      ? [...(current[p.pair_id] ?? []), name]
                                      : (current[p.pair_id] ?? []).filter(field => field !== name) }));
                                  }} />
                                  <span className="min-w-0 break-words">
                                    <span className="block font-medium">{name}</span>
                                    {approved && <span className="text-muted-foreground">From approved mapping</span>}
                                  </span>
                                </label>;
                              })}
                            </fieldset>
                            <p className="text-muted-foreground">Key columns stay available for matching and relationships. To change a mask inherited from the approved mapping, edit and reapprove that mapping.</p>
                            <Link to="/schema-mapping/$id" params={{ id: selectedSet.set_id }}
                              search={{ project_id: projectId, review: true }} className="font-medium text-primary underline">Review approved masking rules</Link>
                          </section>
                        )}

                      </div>
                    );
                  })}
                </div>
                {tablePageCount > 1 && <div className="flex items-center justify-end gap-3 text-xs">
                  <button type="button" aria-label="Previous table page" disabled={!visibleTablePage} onClick={() => setTablePage(visibleTablePage - 1)} className="p-1 disabled:opacity-30"><ArrowLeft size={15} /></button>
                  <span>{visibleTablePage + 1} / {tablePageCount}</span>
                  <button type="button" aria-label="Next table page" disabled={visibleTablePage + 1 === tablePageCount} onClick={() => setTablePage(visibleTablePage + 1)} className="p-1 disabled:opacity-30"><ArrowRight size={15} /></button>
                </div>}
              </div>
            )}

            {/* Step 4: Batching & Review Mode */}
            <div className="studio-panel p-5 space-y-3.5">
              <div className="flex items-center gap-2 border-b border-border pb-2.5">
                <span className="flex h-5 w-5 rounded bg-muted text-foreground items-center justify-center text-[11px] font-bold font-mono">
                  4
                </span>
                <h2 className="text-sm font-semibold text-foreground">
                  Execution Safety & Batching
                </h2>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                <div className="space-y-1">
                  <label className="block text-xs font-medium text-foreground">
                    Review Gate Policy
                  </label>
                  <CustomSelect value={reviewMode} label="Review gate policy"
                    onChange={(value) => setReviewMode(value === 'STRICT' || value === 'REHEARSAL' ? value : 'STANDARD')}
                    options={[{ value: 'STANDARD', label: 'Standard', hint: 'Pause for schema anomalies or replace mode' },
                              { value: 'STRICT', label: 'Strict', hint: 'Always pause at the pre-load review gate' },
                              { value: 'REHEARSAL', label: 'Rehearsal', hint: 'Stage and validate without writing to the target' }]} />
                </div>

                <div className="space-y-1">
                  <label htmlFor="migration-batch-size" className="block text-xs font-medium text-foreground">
                    Batch size (rows)
                  </label>
                  <input id="migration-batch-size" type="number" min={100} max={50_000} value={batchSize || ''}
                    onChange={event => setBatchSize(Number(event.target.value))}
                    className="h-8 w-full rounded-md bg-muted px-3 text-xs" />
                  <p className={`text-xs ${batchValid ? 'text-muted-foreground' : 'text-destructive'}`}>Enter 100 to 50,000 rows per batch.</p>
                </div>
              </div>
            </div>

            {/* Error banner */}
            {preflightPayload && <section className="studio-panel space-y-2 p-4" aria-label="Migration preflight">
              <h2 className="font-semibold">Preflight checks</h2>
              {!currentPreflight && <p role="status" className="text-sm text-muted-foreground">Checking selected tables…</p>}
              {currentPreflight?.error && <div role="alert" className="text-sm text-destructive">{currentPreflight.error}{' '}
                <button type="button" className="underline" onClick={() => { setPreflight(undefined); setPreflightRetry(value => value + 1); }}>Retry</button>
              </div>}
              {currentPreflight?.report && <p className="text-sm text-muted-foreground">
                {currentPreflight.report.ready ? 'Connection and configuration checks passed. Destination coverage is shown below.' : 'Resolve the blocking issues below before creating this migration.'}
              </p>}
              {currentPreflight?.report?.destination_check && (() => {
                const check = currentPreflight.report.destination_check;
                if (!check.append_tables) return <p className="text-xs text-muted-foreground">No tables use Append in this run.</p>;
                return <p className="text-xs text-muted-foreground">
                  Destination duplicate-key check covered {check.checked_tables} of {check.append_tables} Append tables, using up to {check.sample_limit} source rows per checked table. Unchecked rows and constraints may still conflict.
                </p>;
              })()}
              <ul className="max-h-80 space-y-2 overflow-y-auto">
                {currentPreflight?.report?.findings.map((issue, index) => <li key={`${issue.code}:${issue.table}:${index}`} className="rounded-md bg-muted p-3 text-sm">
                  <strong className={issue.severity === 'error' ? 'text-destructive' : 'text-foreground'}>{issue.severity === 'error' ? 'Blocking' : 'Warning'} · {issue.message}</strong>
                  {!!issue.fields.length && <p className="mt-1 break-words">Fields · {issue.fields.join(', ')}</p>}
                  {issue.hint && <p className="mt-1 text-muted-foreground">{issue.hint}</p>}
                  {issue.code === 'DESTINATION_APPEND_CONFLICT' && <button type="button" className="mt-2 text-xs font-semibold text-primary underline" onClick={() => {
                    const pair = selectedSet?.pairs.find(pair => pair.target_table === issue.table && selectedTables[pair.pair_id]);
                    if (pair) handleToggleTable(pair.pair_id);
                  }}>Exclude {issue.table} from this run</button>}
                  {['MASKING_COLUMNS_REQUIRED', 'INVALID_MASKING_FIELDS'].includes(issue.code) && <button type="button" className="mt-2 text-xs font-semibold text-primary underline" onClick={() => {
                    setTableSearch(issue.table ?? '');
                    setTablePage(0);
                    setSelectedOnly(true);
                    const pair = selectedSet?.pairs.find(pair => pair.target_table === issue.table && selectedTables[pair.pair_id]);
                    if (pair) {
                      setOpenMaskingPair(pair.pair_id);
                      window.requestAnimationFrame(() => document.getElementById(`masking-${pair.pair_id}`)?.scrollIntoView({ block: 'nearest' }));
                    }
                  }}>Find {issue.table} masking settings</button>}
                </li>)}
              </ul>
              {currentPreflight?.report?.findings.length && selectedSet ? <Link to="/schema-mapping/$id" params={{ id: selectedSet.set_id }} search={{ project_id: projectId, review: true }} className="studio-utility">Review and fix column mapping</Link> : null}
            </section>}
            {recommendedOrder.length > 0 ? <MigrationLoadOrder
              key={orderScope}
              order={loadOrder}
              recommended={recommendedOrder}
              violations={violations}
              onChange={order => setCustomOrder({ scope: orderScope, order })}
              reset={() => setCustomOrder(undefined)}
            /> : preflightPayload && <section className="studio-panel space-y-2 p-4" aria-label="Table load order">
              <h2 className="font-semibold">Table load order</h2>
              <p className="text-sm text-muted-foreground">{!currentPreflight
                ? 'Checking destination dependencies…'
                : 'The order could not be verified. Resolve the preflight findings to see which tables must load first.'}</p>
            </section>}
            {error && (
              <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-rose-800 text-xs flex items-center gap-2">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-rose-600" />
                <span>{error}</span>
              </div>
            )}

            {/* Actions Bar */}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-2">
              <button
                type="button"
                onClick={() =>
                  navigate({
                    to: '/migrations',
                    search: { project_id: projectId },
                  })
                }
                className="h-8 px-3.5 rounded-lg border border-border bg-background text-xs font-medium text-muted-foreground hover:bg-muted transition"
              >
                Cancel
              </button>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={submitting || !canCreate}
                  onClick={() => handleSubmit(true)}
                  className="inline-flex items-center gap-1.5 h-8 px-3.5 rounded-lg border border-border bg-background hover:bg-muted text-foreground text-xs font-medium transition shadow-xs disabled:opacity-40"
                >
                  {submitting ? (
                    <LoaderCircle className="w-3 h-3 animate-spin" />
                  ) : (
                    <FileEdit className="w-3 h-3 text-muted-foreground" />
                  )}
                  <span>Save Draft</span>
                </button>

                <button
                  type="button"
                  disabled={submitting || !canCreate}
                  onClick={() => handleSubmit(false)}
                  className="inline-flex items-center gap-1.5 h-8 px-4 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-medium transition shadow-xs disabled:opacity-40"
                >
                  {submitting ? (
                    <LoaderCircle className="w-3 h-3 animate-spin" />
                  ) : (
                    <Rocket className="w-3 h-3" />
                  )}
                  <span>Launch Migration</span>
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
