import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import {
  ArrowLeft,
  ArrowRight,
  RefreshCw,
  Plus,
  Search,
  LoaderCircle,
  AlertTriangle,
  AlertCircle,
  CheckCircle2,
  Check,
  X,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
} from "lucide-react";
import { toast } from "sonner";

import { authenticatedFetch, API_V1, authHeaders, resolveProjectId } from "@/lib/api-config";
import {
  pairMappingApi,
  type PairMappingSet,
  type BulkResolution,
  type MappingValidation,
  type PairBlock,
  type ColumnRule,
} from "@/lib/pair-mapping-api";
import {
  ColumnPicker,
  type ColumnOption,
} from "@/components/pair-mapping/ColumnPicker";
import { TransformPicker } from "@/components/pair-mapping/TransformPicker";
import { WorkspaceLoading } from "@/components/WorkspaceLoading";
import { ListPagination, useListPage } from "@/components/ListPagination";
import { CustomSelect } from "@/components/CustomSelect";
import { ontologyApi, type OntologyModel } from "@/lib/api/ontologiesApi";

const API_BASE = API_V1;
const PICKER_PAGE_SIZE = 50;
const PICKER_DEBOUNCE_MS = 250;

// ─────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────
interface MatchedColumn {
  source_col: string;
  target_col: string;
  concept?: string;
}

interface TablePair {
  source_table: string;
  target_table: string;
  confidence_score: number;
  match_status:
    | "MATCHED"
    | "UNMATCHED"
    | "MANUAL_OVERRIDE"
    | "APPROVED"
    | "REJECTED"
    | string;
  matched_concepts: string[];
  matched_columns?: MatchedColumn[];
  matched_columns_count?: number;
  rationale?: string;
  requires_masking?: boolean;
  rules_applied?: string[];
  depends_on?: string[];
}

const tablePairKey = (pair: Pick<TablePair, "source_table" | "target_table">) => JSON.stringify([pair.source_table, pair.target_table]);

function canStoreUuid(datatype: string) {
  const type = datatype.trim().toLowerCase();
  const width = /^(?:varchar|character varying|char|character)\s*\((\d+)\)$/.exec(type);
  return ["uuid", "text", "string", "varchar", "character varying"].includes(type) || Number(width?.[1]) >= 36;
}

interface TableMappingSet {
  table_mapping_set_id: string;
  project_id: string;
  name?: string;
  source_system_id: string;
  target_system_id: string;
  version_tag: string;
  status: string;
  content_hash?: string | null;
  pairs?: TablePair[];
  created_at: number;
}

interface TableMeta {
  name: string;
  row_count: number;
  column_count: number;
}

// ─────────────────────────────────────────────────────────────
// Page Entry
// ─────────────────────────────────────────────────────────────
export const Route = createFileRoute('/(platfrom)/table-matching/$id')({
  validateSearch: (search: Record<string, unknown>): { project_id?: string } => ({
    project_id:
      typeof search.project_id === "string" && search.project_id.trim()
        ? search.project_id.trim()
        : undefined,
  }),
  component: UnifiedMappingStudioPage,
});

export default function UnifiedMappingStudioPage() {
  const { id } = Route.useParams();
  const { project_id } = Route.useSearch();
  return <MappingWorkflowEditor setId={id} project={project_id} mode="tables" />;
}

export type SchemaMappingStep = "columns" | "transforms" | "checks" | "signoff";

export function MappingWorkflowEditor(props: { setId: string; project?: string; mode: "tables" | "schema"; review?: boolean; step?: SchemaMappingStep }) {
  return (
    <Suspense fallback={<WorkspaceLoading label={props.mode === "tables" ? "Loading table matching…" : "Loading schema mapping…"} />}>
      <UnifiedStudioInner key={`${props.project ?? ""}:${props.setId}:${props.mode}:${props.review ?? false}`} {...props} />
    </Suspense>
  );
}

function UnifiedStudioInner({ setId, project, mode, review, step: requestedStep }: { setId: string; project?: string; mode: "tables" | "schema"; review?: boolean; step?: SchemaMappingStep }) {
  const navigate = useNavigate();
  const projectId = resolveProjectId(project ?? null);
  const schemaPage = mode === "schema";
  const heading = "Schema Mapping";

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Table mapping set & pairs
  const [tms, setTms] = useState<TableMappingSet | null>(null);
  const [tablePairs, setTablePairs] = useState<TablePair[]>([]);
  const [selectedPairIndex, setSelectedPairIndex] = useState<number>(0);
  const [showAddPairModal, setShowAddPairModal] = useState(false);
  const [editingTableIndex, setEditingTableIndex] = useState<number | null>(null);
  const [tableQuery, setTableQuery] = useState("");
  const [tableFilter, setTableFilter] = useState("ALL");
  const [selectedTableKeys, setSelectedTableKeys] = useState<Set<string>>(new Set());
  const [confirmBulkDelete, setConfirmBulkDelete] = useState(false);
  const [analyzingPairs, setAnalyzingPairs] = useState(false);
  const [analysisProgress, setAnalysisProgress] = useState(0);
  const [columnBatchSize, setColumnBatchSize] = useState("12");

  // Pair mapping set (column rules)
  const [pms, setPms] = useState<PairMappingSet | null>(null);
  const [ontologies, setOntologies] = useState<OntologyModel[]>([]);
  const [ontologyId, setOntologyId] = useState("");
  const [ontologyError, setOntologyError] = useState("");
  const [mappingThreshold, setMappingThreshold] = useState("0.72");
  const [runningAiPairId, setRunningAiPairId] = useState<string | null>(null);
  const [runningAiAll, setRunningAiAll] = useState(false);
  const [mappingProgress, setMappingProgress] = useState(0);
  useEffect(() => {
    if (!projectId) return;
    let active = true;
    setOntologies([]);
    setOntologyId("");
    setOntologyError("");
    ontologyApi.list(projectId).then(
      (items) => {
        if (!active) return;
        const projectOntologies = items.filter((item) => item.project_id === projectId);
        setOntologies(projectOntologies);
        if (projectOntologies.length === 1) setOntologyId(projectOntologies[0].ontology_version_id);
      },
      () => { if (active) setOntologyError("Could not load project ontologies."); },
    );
    return () => { active = false; };
  }, [projectId]);

  // Column edits per pair
  const [columnEdits, setColumnEdits] = useState<
    Record<string, Record<string, Partial<ColumnRule>>>
  >({});
  const [columnSearch, setColumnSearch] = useState("");
  const [columnStatusFilter, setColumnStatusFilter] = useState<
    "ALL" | "MATCHED" | "UNMATCHED" | "MANUAL"
  >("ALL");

  // Dataset column schemas
  const [datasetColumns, setDatasetColumns] = useState<
    Record<string, ColumnOption[]>
  >({});

  // Human Review & Sign-Off
  const [reviewerName, setReviewerName] = useState("Lead Data Architect");
  const [reviewComments, setReviewComments] = useState("");
  const [finalizing, setFinalizing] = useState(false);
  const [maskingRequirements, setMaskingRequirements] = useState<Record<string, boolean>>({});
  const [finalized, setFinalized] = useState(false);

  // Active Section View
  const [activeTab, setActiveTab] = useState<
    SchemaMappingStep | "tables"
  >(schemaPage ? (requestedStep ?? (review ? "signoff" : "columns")) : "tables");
  const [selectedSchemaPairs, setSelectedSchemaPairs] = useState<Set<string>>(new Set());
  const [selectedFields, setSelectedFields] = useState<Record<string, string[]>>({});
  const [schemaTableQuery, setSchemaTableQuery] = useState("");
  const [restoredProgress, setRestoredProgress] = useState(false);
  const progressKey = `studio:mapping:${projectId}:${setId}:${mode}`;
  useEffect(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem(progressKey) ?? "null");
      if (saved && schemaPage) {
        if (!review && !requestedStep && ["columns", "transforms", "checks", "signoff"].includes(saved.step)) setActiveTab(saved.step);
        if (Number.isInteger(saved.pairIndex) && saved.pairIndex >= 0) setSelectedPairIndex(saved.pairIndex);
        if (typeof saved.search === "string") setColumnSearch(saved.search);
        if (saved.edits && typeof saved.edits === "object") setColumnEdits(saved.edits);
        if (saved.masking && typeof saved.masking === "object") setMaskingRequirements(saved.masking);
      }
    } catch { /* Storage can be disabled. */ }
    if (schemaPage && requestedStep) setActiveTab(requestedStep);
    setRestoredProgress(true);
  }, [progressKey, schemaPage, review, requestedStep]);

  useEffect(() => {
    if (!restoredProgress || !schemaPage || loading) return;
    try {
      sessionStorage.setItem(progressKey, JSON.stringify({ step: activeTab, pairIndex: selectedPairIndex, search: columnSearch, edits: finalized ? {} : columnEdits, masking: finalized ? {} : maskingRequirements }));
    } catch { /* Storage can be disabled. */ }
  }, [restoredProgress, schemaPage, loading, progressKey, activeTab, selectedPairIndex, columnSearch, columnEdits, maskingRequirements, finalized]);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // ── 1. Load Data ─────────────────────────────────────
  const loadData = useCallback(async () => {
    if (!setId) {
      setLoading(false);
      setError("No mapping set ID found in URL.");
      return;
    }
    setLoading(true);
    setFinalized(false);
    setPms(null);
    setError(null);

    try {
      let loadedTms: TableMappingSet | null = null;
      let loadedPms: PairMappingSet | null = null;

      if (schemaPage || setId.startsWith("pms-")) {
        loadedPms = await pairMappingApi.get(setId);
        if (loadedPms.table_mapping_set_id) {
          const tmsRes = await authenticatedFetch(
            `${API_BASE}/mapping-sets/${encodeURIComponent(
              projectId
            )}/table-pairs/${encodeURIComponent(
              loadedPms.table_mapping_set_id
            )}`,
            { headers: authHeaders() }
          );
          if (tmsRes.ok) {
            loadedTms = await tmsRes.json();
          }
        }
      } else {
        const tmsRes = await authenticatedFetch(
          `${API_BASE}/mapping-sets/${encodeURIComponent(
            projectId
          )}/table-pairs/${encodeURIComponent(setId)}`,
          { headers: authHeaders() }
        );
        if (!tmsRes.ok) {
          const b = await tmsRes.json().catch(() => ({}));
          throw new Error(
            b?.detail || `Failed to load table pairs (${tmsRes.status})`
          );
        }
        loadedTms = await tmsRes.json();

        const existingPmsList = await pairMappingApi.list(projectId, setId);
        if (existingPmsList.length > 0) {
          loadedPms = existingPmsList[0];
        }
      }

      if (schemaPage && loadedPms && !loadedTms) {
        loadedTms = {
          table_mapping_set_id: "",
          project_id: projectId,
          source_system_id: loadedPms.source_system_id ?? "",
          target_system_id: loadedPms.target_system_id ?? "",
          version_tag: loadedPms.version_tag,
          status: loadedPms.status,
          created_at: loadedPms.created_at,
          pairs: loadedPms.pairs.map(pair => ({
            source_table: pair.source_table, target_table: pair.target_table,
            confidence_score: 0, match_status: "APPROVED", matched_concepts: [],
          })),
        };
      }
      if (!mountedRef.current) return;

      if (loadedTms) {
        setTms(loadedTms);
        const pairsCopy = (loadedTms.pairs || []).map((p) => ({
          ...p,
          matched_concepts: p.matched_concepts || [],
          depends_on: p.depends_on || [],
        }));
        setTablePairs(pairsCopy);
        setSelectedTableKeys(new Set((loadedPms?.pairs ?? pairsCopy.filter(pair => pair.match_status === "APPROVED")).map(tablePairKey)));
      }

      if (loadedPms) {
        setPms(loadedPms);
        if (loadedPms.status === "APPROVED") setFinalized(true);
      }


    } catch (err: any) {
      if (mountedRef.current) {
        setError(err?.message || "Failed to load mapping studio data.");
      }
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [setId, projectId, schemaPage]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  // ── Selected Pair & Column Rules ─────────────────────
  const schemaPairs = useMemo(() => {
    const tablesByKey = new Map(tablePairs.map(pair => [tablePairKey(pair), pair]));
    return (pms?.pairs ?? []).map((block): TablePair => tablesByKey.get(tablePairKey(block)) ?? {
      source_table: block.source_table, target_table: block.target_table,
      confidence_score: 0, match_status: block.match_status, matched_concepts: [],
    });
  }, [pms, tablePairs]);
  const selectedPair = schemaPairs[selectedPairIndex] || null;

  const currentPairBlock: PairBlock | null = useMemo(() => {
    if (!pms || !selectedPair) return null;
    return (
      pms.pairs.find(
        (b) =>
          b.source_table.toLowerCase() ===
            selectedPair.source_table.toLowerCase() &&
          b.target_table.toLowerCase() ===
            selectedPair.target_table.toLowerCase()
      ) || null
    );
  }, [pms, selectedPair]);

  const activeSourceDataset = activeTab === "columns" || activeTab === "transforms" ? currentPairBlock?.source_dataset_id : undefined;
  const [sourceSchemaError, setSourceSchemaError] = useState("");
  useEffect(() => {
    setSourceSchemaError("");
    if (!activeSourceDataset) return;
    const request = new AbortController();
    authenticatedFetch(`${API_BASE}/datasets/${encodeURIComponent(activeSourceDataset)}`, {
      headers: authHeaders(), signal: request.signal,
    }).then(async (response) => {
      if (!response.ok) throw new Error("Could not load source columns.");
      const dataset = await response.json();
      if (!request.signal.aborted) setDatasetColumns(history => ({ ...history,
        [activeSourceDataset]: (dataset.fields ?? []).map((field: { name: string; datatype: string }) => ({
          name: field.name, datatype: field.datatype,
        })),
      }));
    }).catch((error: Error) => { if (!request.signal.aborted) setSourceSchemaError(error.message); });
    return () => request.abort();
  }, [activeSourceDataset]);

  const sourceColumnOptions: ColumnOption[] = useMemo(() => {
    if (!selectedPair) return [];
    const direct = datasetColumns[currentPairBlock?.source_dataset_id ?? ""];
    if (direct && direct.length > 0) return direct;

    const names = new Set<string>();
    for (const mc of selectedPair.matched_columns || []) {
      if (mc.source_col) names.add(mc.source_col);
    }
    for (const col of currentPairBlock?.columns || []) {
      if (col.matched_source_column) names.add(col.matched_source_column);
    }
    return Array.from(names).map((n) => ({ name: n, datatype: "string" }));
  }, [selectedPair, datasetColumns, currentPairBlock]);

  const visibleColumnRules = useMemo(() => {
    if (!currentPairBlock) return [];
    const pairId = currentPairBlock.pair_id;
    const pairEdits = columnEdits[pairId] || {};

    let list = currentPairBlock.columns.map((c) => {
      const patch = pairEdits[c.rule_id] || {};
      return { ...c, ...patch };
    });

    if (columnSearch.trim()) {
      const q = columnSearch.toLowerCase().trim();
      list = list.filter(
        (c) =>
          c.target_column.toLowerCase().includes(q) ||
          (c.matched_source_column || "").toLowerCase().includes(q) ||
          (c.transformation_rule || "").toLowerCase().includes(q)
      );
    }

    if (columnStatusFilter === "MATCHED") {
      list = list.filter(
        (c) => c.status === "MATCHED" && !!c.matched_source_column
      );
    } else if (columnStatusFilter === "UNMATCHED") {
      list = list.filter(
        (c) => c.status === "UNMATCHED" || !c.matched_source_column
      );
    } else if (columnStatusFilter === "MANUAL") {
      list = list.filter((c) => c.status === "MANUAL_OVERRIDE");
    }

    return list;
  }, [currentPairBlock, columnEdits, columnSearch, columnStatusFilter]);
  const columnPage = useListPage(visibleColumnRules, `${currentPairBlock?.pair_id ?? ""}:${columnSearch}:${columnStatusFilter}`);

  const stats = useMemo(() => {
    const totalTables = tablePairs.length;
    const selectedTableCount = tablePairs.filter(pair => selectedTableKeys.has(tablePairKey(pair))).length;

    let totalCols = 0;
    let mappedCols = 0;

    for (const b of pms?.pairs || []) {
      for (const c of b.columns) {
        totalCols++;
        const pending = columnEdits[b.pair_id]?.[c.rule_id]?.matched_source_column;
        const rule = columnEdits[b.pair_id]?.[c.rule_id]?.transformation_rule;
        if ((pending === undefined ? c.matched_source_column : pending) || (rule === undefined ? c.transformation_rule : rule)?.startsWith("generate_key_")) mappedCols++;
      }
    }

    return {
      totalTables,
      selectedTableCount,
      suggestedCols: tablePairs.reduce((count, pair) => count + (pair.match_status === "REJECTED" ? 0 : pair.matched_columns_count ?? pair.matched_columns?.length ?? 0), 0),
      totalCols,
      mappedCols,
      colPct: totalCols > 0 ? Math.round((mappedCols / totalCols) * 100) : 0,
    };
  }, [tablePairs, pms, columnEdits, selectedTableKeys]);

  const filteredTablePairs = tablePairs.map((pair, index) => ({ pair, index })).filter(({ pair }) => {
    const text = `${pair.source_table} ${pair.target_table}`.toLowerCase();
    return text.includes(tableQuery.trim().toLowerCase()) &&
      (tableFilter === "ALL" || selectedTableKeys.has(tablePairKey(pair)) === (tableFilter === "SELECTED"));
  });
  const schemaPairChoices = (pms?.pairs ?? []).filter(pair =>
    `${pair.source_table} ${pair.target_table}`.toLowerCase().includes(schemaTableQuery.trim().toLowerCase()));
  const schemaTablePage = useListPage(schemaPairChoices, schemaTableQuery);
  const activeFields = currentPairBlock ? selectedFields[currentPairBlock.pair_id] ?? [] : [];
  const [bulkTransform, setBulkTransform] = useState<string | null>(null);
  const bulkTransformFields = (currentPairBlock?.columns ?? []).map(column => ({
    ...column, ...columnEdits[currentPairBlock?.pair_id ?? ""]?.[column.rule_id],
  })).filter(column => column.matched_source_column && activeFields.includes(column.target_column));

  const applyBulkTransform = () => {
    if (!currentPairBlock || !bulkTransform || finalized || !bulkTransformFields.length) return;
    if (bulkTransform === "concat" && bulkTransformFields.some(column => !column.additional_source_columns?.length)) {
      toast.error("Concatenate needs at least two source columns for every selected field. Configure the sources in each row first.");
      return;
    }
    const pairId = currentPairBlock.pair_id;
    setColumnEdits(previous => {
      const changes = { ...previous[pairId] };
      for (const column of bulkTransformFields) {
        changes[column.rule_id] = { ...changes[column.rule_id], transformation_rule: bulkTransform, status: "MANUAL_OVERRIDE" };
      }
      return { ...previous, [pairId]: changes };
    });
    toast.success(`Function applied to ${bulkTransformFields.length} fields. Save transformations to keep the changes.`);
  };
  const chooseFields = (names: string[], checked: boolean) => {
    if (!currentPairBlock) return;
    const id = currentPairBlock.pair_id;
    setSelectedFields(previous => {
      const next = new Set(previous[id] ?? []);
      for (const name of names) checked ? next.add(name) : next.delete(name);
      return { ...previous, [id]: [...next] };
    });
  };
  const chooseSchemaPairs = (ids: string[], checked: boolean) => {
    setSelectedSchemaPairs(previous => {
      const next = new Set(previous);
      for (const id of ids) checked ? next.add(id) : next.delete(id);
      return next;
    });
  };
  const tablePage = useListPage(filteredTablePairs, `${tableQuery}:${tableFilter}`);
  const selectedPairs = tablePairs.filter(pair => selectedTableKeys.has(tablePairKey(pair)));
  const selectPairs = (pairs: TablePair[], select: boolean) => {
    setSelectedTableKeys(previous => {
      const next = new Set(previous);
      for (const pair of pairs) {
        if (select) next.add(tablePairKey(pair));
        else next.delete(tablePairKey(pair));
      }
      return next;
    });
  };

  // ── Mutators ─────────────────────────────────────────
  const handleAddTablePair = async (
    sourceTable: string,
    targetTable: string
  ): Promise<boolean> => {
    const current = editingTableIndex === null ? undefined : tablePairs[editingTableIndex];
    if (current?.source_table === sourceTable && current.target_table === targetTable) return true;
    const exists = tablePairs.some(
      (p, index) => index !== editingTableIndex &&
        p.source_table.toLowerCase() === sourceTable.toLowerCase() &&
        p.target_table.toLowerCase() === targetTable.toLowerCase()
    );
    if (exists) return false;

    const newPair: TablePair = {
      source_table: sourceTable,
      target_table: targetTable,
      confidence_score: 1.0,
      match_status: "MANUAL_OVERRIDE",
      matched_concepts: [],
      matched_columns: [],
      matched_columns_count: 0,
      rationale: "Manually paired in studio.",
      requires_masking: false,
      rules_applied: ["manual_pairing"],
      depends_on: [],
    };
    if (editingTableIndex === null) {
      if (!(await saveTablePairs())) throw new Error("Save the current table pairs before adding another.");
      const result = await requestTableAction("manual-pair", newPair);
      setTablePairs(result.pairs);
      toast.success("Custom table pair added.");
    } else {
      setTablePairs(prev => prev.map((pair, index) => index === editingTableIndex
        ? { ...newPair, requires_masking: pair.requires_masking } : pair));
      if (current) selectPairs([current], false);
      toast.success("Table pair updated. Review it again before continuing.");
    }
    return true;
  };

  const handleRemoveTablePair = (index: number) => {
    setTablePairs((prev) => {
      const next = prev.filter((_, idx) => idx !== index);
      if (selectedPairIndex >= next.length) {
        setSelectedPairIndex(Math.max(0, next.length - 1));
      }
      return next;
    });
  };


  const handleEditColumn = (ruleId: string, patch: Partial<ColumnRule>) => {
    if (!currentPairBlock) return;
    const pairId = currentPairBlock.pair_id;
    setColumnEdits((prev) => ({
      ...prev,
      [pairId]: {
        ...(prev[pairId] || {}),
        [ruleId]: {
          ...(prev[pairId]?.[ruleId] || {}),
          ...patch,
          status: "MANUAL_OVERRIDE",
        },
      },
    }));
  };

  const saveTablePairs = async (pairs = tablePairs) => {
    if (!tms) return;
    setSaving(true);
    try {
      const res = await authenticatedFetch(
        `${API_BASE}/mapping-sets/${encodeURIComponent(
          projectId
        )}/table-pairs/${encodeURIComponent(tms.table_mapping_set_id)}`,
        {
          method: "PUT",
          headers: authHeaders(),
          body: JSON.stringify({ pairs }),
        }
      );
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(typeof body.detail === "string" ? body.detail : body.error?.message || "Failed to save table pairs");
      }
      toast.success("Table pairs saved.");
      return true;
    } catch (e: any) {
      toast.error(e?.message || "Failed to save table pairs");
    } finally {
      setSaving(false);
    }
  };

  const requestTableAction = async (action: "manual-pair" | "analyze", payload: object): Promise<{ pairs: TablePair[]; batch_summary?: { model_batches: number; structural_batches: number } }> => {
    if (!tms) throw new Error("Table matching set unavailable.");
    const response = await authenticatedFetch(
      `${API_BASE}/mapping-sets/${encodeURIComponent(projectId)}/table-pairs/${encodeURIComponent(tms.table_mapping_set_id)}/${action}`,
      { method: "POST", headers: authHeaders(), body: JSON.stringify(payload) },
    );
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw new Error(typeof body.detail === "string" ? body.detail : "Could not complete this table action.");
    }
    return response.json();
  };

  const analyzeSelected = async () => {
    if (!selectedPairs.length || analyzingPairs) return;
    setAnalyzingPairs(true);
    setAnalysisProgress(0);
    let updated = 0;
    let fallbackBatches = 0;
    try {
      for (let start = 0; start < selectedPairs.length; start += 6) {
        const batch = selectedPairs.slice(start, start + 6).map(({ source_table, target_table }) => ({ source_table, target_table }));
        const result = await requestTableAction("analyze", { pairs: batch });
        const matches = new Map(result.pairs.map(pair => [tablePairKey(pair), pair]));
        setTablePairs(previous => previous.map(pair => {
          const analysis = matches.get(tablePairKey(pair));
          return analysis ? { ...pair, confidence_score: analysis.confidence_score, rationale: analysis.rationale,
            matched_concepts: analysis.matched_concepts, matched_columns: analysis.matched_columns,
            matched_columns_count: analysis.matched_columns_count, rules_applied: analysis.rules_applied } : pair;
        }));
        updated += matches.size;
        fallbackBatches += result.batch_summary?.structural_batches ?? 0;
        setAnalysisProgress(start + batch.length);
      }
      toast.success(`Reviewed ${updated} of ${selectedPairs.length} pairs.${fallbackBatches ? ` ${fallbackBatches} batches used matching rules.` : ""} Review the evidence before saving.`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not analyze selected pairs.");
    } finally {
      setAnalyzingPairs(false);
    }
  };

  const deleteSelected = async () => {
    const remaining = tablePairs.filter(pair => !selectedTableKeys.has(tablePairKey(pair)));
    if (await saveTablePairs(remaining)) {
      setTablePairs(remaining);
      setSelectedTableKeys(new Set());
      setConfirmBulkDelete(false);
    }
  };

  const openSchema = (mappingSetId: string, step?: SchemaMappingStep) => navigate({ to: "/schema-mapping/$id", params: { id: mappingSetId }, search: { project_id: projectId, step } });

  const continueToSchemas = async (step: SchemaMappingStep) => {
    if (!tms) return;
    if (finalized && pms) { void openSchema(pms.set_id, step); return; }
    if (!selectedPairs.length) {
      toast.error("Select at least one table pair to continue.");
      return;
    }
    if (new Set(selectedPairs.map(pair => pair.target_table)).size !== selectedPairs.length) {
      toast.error("Choose one source for each target table before continuing.");
      return;
    }
    if (!(await saveTablePairs())) return;
    setSaving(true);
    try {
      const draft = await pairMappingApi.createFromTableSet(projectId, {
        table_mapping_set_id: tms.table_mapping_set_id,
        selected_pairs: selectedPairs.map(pair => [pair.source_table, pair.target_table]),
        sync_set_id: pms?.set_id,
        name: tms.name || "Column Mapping Set",
        version_tag: tms.version_tag || "1.0.0",
      });
      setPms(draft);
      setSelectedPairIndex(0);
      await openSchema(draft.set_id, step);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not prepare column mapping.");
    } finally {
      setSaving(false);
    }
  };

  const [autosaveError, setAutosaveError] = useState("");
  const saveInFlight = useRef(false);
  const pendingPair = pms?.pairs.find(pair =>
    maskingRequirements[pair.pair_id] !== undefined || Object.keys(columnEdits[pair.pair_id] ?? {}).length > 0);
  const savePairEdits = useCallback(async (pair: PairBlock) => {
    if (!pms || finalized || saveInFlight.current) return;
    const pairId = pair.pair_id;
    const edits = columnEdits[pairId];
    const requiresMasking = maskingRequirements[pairId];
    saveInFlight.current = true;
    setSaving(true);
    setAutosaveError("");
    try {
      const byRule = new Map(pair.columns.map(column => [column.rule_id, column]));
      const updated = await pairMappingApi.reviewPair(pms.set_id, pairId, {
        adjustments: Object.entries(edits ?? {}).flatMap(([ruleId, patch]) => {
          const original = byRule.get(ruleId);
          return original ? [{
            target_column: patch.target_column || original.target_column,
            matched_source_column: patch.matched_source_column,
            additional_source_columns: patch.additional_source_columns,
            transformation_rule: patch.transformation_rule,
            default_value: patch.default_value ?? undefined,
            confidence_score: patch.confidence_score,
          }] : [];
        }),
        requires_masking: requiresMasking,
        actor: reviewerName,
        comments: "Autosaved in Mapping Studio",
      });
      setPms(current => current?.set_id === updated.set_id ? updated : current);
      setMaskingRequirements(current => {
        if (current[pairId] !== requiresMasking) return current;
        const next = { ...current };
        delete next[pairId];
        return next;
      });
      setColumnEdits(current => {
        const remaining = { ...current[pairId] };
        for (const [id, sent] of Object.entries(edits ?? {})) {
          if (remaining[id] === sent) delete remaining[id];
        }
        const next = { ...current };
        if (Object.keys(remaining).length) next[pairId] = remaining;
        else delete next[pairId];
        return next;
      });
    } catch (error) {
      setAutosaveError(error instanceof Error ? error.message : "Could not save the mapping changes.");
    } finally {
      saveInFlight.current = false;
      setSaving(false);
    }
  }, [pms, finalized, columnEdits, maskingRequirements, reviewerName]);

  useEffect(() => {
    if (!pendingPair || !restoredProgress || autosaveError || saving || loading || finalized || finalizing || runningAiAll || runningAiPairId) return;
    const timer = window.setTimeout(() => void savePairEdits(pendingPair), 400);
    return () => window.clearTimeout(timer);
  }, [pendingPair, restoredProgress, autosaveError, saving, loading, finalized, finalizing, runningAiAll, runningAiPairId, savePairEdits]);

  const clearSelectedMasking = async () => {
    if (!pms || !selectedSchemaPairs.size || pendingPair || saving || finalized || saveInFlight.current) return;
    if (!window.confirm(`Turn off masking for ${selectedSchemaPairs.size} selected table pairs? Their values will be visible in future migrations.`)) return;
    saveInFlight.current = true;
    setSaving(true);
    try {
      const updated = await pairMappingApi.clearMasking(pms.set_id, [...selectedSchemaPairs], pms.updated_at);
      setPms(updated);
      toast.success("Masking turned off for the selected table pairs.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not turn off masking.");
    } finally {
      saveInFlight.current = false;
      setSaving(false);
    }
  };

  const runOnCurrentTable = async (useAi: boolean, onlySelected = false) => {
    if (!pms || !currentPairBlock || runningAiAll || runningAiPairId || saving) return;
    if (useAi && ontologies.length > 0 && !pms.ontology_version_id && !ontologyId) {
      toast.error("Select the ontology version to use for column mapping.");
      return;
    }
    const pairId = currentPairBlock.pair_id;
    setRunningAiPairId(pairId);
    try {
      const updated = await pairMappingApi.runAiOnPair(pms.set_id, pairId, {
        use_ai: useAi,
        target_columns: onlySelected ? activeFields : undefined,
        ontology_version_id: pms.ontology_version_id || ontologyId || undefined,
        confidence_threshold: Number(mappingThreshold),
        batch_size: Number(columnBatchSize),
      });
      setPms(updated);
      toast.success(
        `Mapping suggestions updated for ${currentPairBlock.target_table}`
      );
    } catch (e: any) {
      toast.error(e?.message || "Could not generate column mapping suggestions.");
    } finally {
      setRunningAiPairId(null);
    }
  };

  const runOnSelectedTables = async () => {
    const useAi = true;
    if (!pms || runningAiAll || runningAiPairId || saving) return;
    if (useAi && ontologies.length > 0 && !pms.ontology_version_id && !ontologyId) {
      toast.error("Select the ontology version to use for column mapping.");
      return;
    }
    const selected = pms.pairs.filter(pair => selectedSchemaPairs.has(pair.pair_id));
    if (!selected.length) return;
    setRunningAiAll(true);
    setMappingProgress(0);
    try {
      for (const [index, pair] of selected.entries()) {
        const updated = await pairMappingApi.runAiOnPair(pms.set_id, pair.pair_id, {
          use_ai: useAi,
          ontology_version_id: pms.ontology_version_id || ontologyId || undefined,
          confidence_threshold: Number(mappingThreshold),
        batch_size: Number(columnBatchSize),
        });
        setPms(updated);
        setMappingProgress(index + 1);
      }
      toast.success("Mapping suggestions updated for the selected tables.");
    } catch (e: any) {
      toast.error(e?.message || "Batch column mapping failed");
    } finally {
      setRunningAiAll(false);
    }
  };

  const handleFinalizeAndApproveAll = async () => {
    if (!pms || !tms) return;
    if (approvalBlockers.length) return;
    if (pendingPair || saving || saveInFlight.current) return;
    setFinalizing(true);
    try {
      const finalizedSet = await pairMappingApi.finalize(pms.set_id, {
        actor: reviewerName,
        comments:
          reviewComments || "Approved and signed off via Mapping Studio",
      });

      setPms(finalizedSet);
      setFinalized(true);
      toast.success("Mapping set approved and finalized.");
    } catch (e: any) {
      toast.error(e?.message || "Finalization failed");
    } finally {
      setFinalizing(false);
    }
  };

  const applyReviewSuggestion = async (pairId: string, target: string, resolution: { source?: string; uuid?: boolean; integer?: boolean; fallback?: string }) => {
    if (!pms || saving || finalizing) return;
    setSaving(true);
    try {
      const updated = await pairMappingApi.reviewPair(pms.set_id, pairId, {
        adjustments: [{ target_column: target, matched_source_column: resolution.source ?? null,
          transformation_rule: resolution.uuid ? "generate_key_uuid" : resolution.integer ? "generate_key_integer" : resolution.source ? "direct_cast" : null,
          default_value: resolution.fallback ?? (resolution.source ? "" : undefined) }],
        comments: "Applied a suggestion during approval review",
      });
      setPms(updated);
      toast.success(`Saved resolution for ${target}.`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not save the suggestion.");
    } finally {
      setSaving(false);
    }
  };

  const [keyCheck, setKeyCheck] = useState<{ mapping: PairMappingSet; findings?: MappingValidation["findings"]; candidates?: MappingValidation["candidates"]; error?: string }>();
  const [keyCheckRetry, setKeyCheckRetry] = useState(0);
  useEffect(() => {
    if ((activeTab !== "signoff" && activeTab !== "checks") || !pms) return;
    let active = true;
    pairMappingApi.validation(pms.set_id).then(result => {
      if (active) setKeyCheck({ mapping: pms, ...result });
    }).catch(error => {
      if (active) setKeyCheck({ mapping: pms, error: error.message });
    });
    return () => { active = false; };
  }, [activeTab, pms, keyCheckRetry]);
  const validatedKeys = keyCheck?.mapping === pms ? keyCheck : undefined;
  const approvalBlockers = useMemo(() => {
    const findingsByPair = new Map<string, Map<string, ColumnRule>>();
    const candidates = new Map((validatedKeys?.candidates ?? []).map(item => [
      JSON.stringify([item.pair_id, item.target_column]), item.action,
    ]));
    for (const { pair_id, column } of validatedKeys?.findings ?? []) {
      const findings = findingsByPair.get(pair_id) ?? new Map<string, ColumnRule>();
      findings.set(column.target_column, column);
      findingsByPair.set(pair_id, findings);
    }
    return (pms?.pairs ?? []).flatMap(pair => {
      const findings = findingsByPair.get(pair.pair_id);
      const columns = new Map(pair.columns.map(column => [column.target_column, column]));
      for (const [name, column] of findings ?? []) columns.set(name, column);
      return [...columns.values()].flatMap(column => {
        const missing = !column.matched_source_column && !column.generation_keys?.length && !column.default_value;
        const required = !!findings?.has(column.target_column) || ((!column.target_nullable || column.target_primary_key) && missing);
        const category: "key" | "required" | "flagged" = column.target_primary_key ? "key" : required ? "required" : "flagged";
        const bulkAction = candidates.get(JSON.stringify([pair.pair_id, column.target_column])) ?? null;
        return required || column.needs_review ? [{ pair, column, required, category, bulkAction }] : [];
      });
    });
  }, [pms, validatedKeys]);
  const [reviewGroup, setReviewGroup] = useState("all");
  const [reviewSearch, setReviewSearch] = useState("");
  const groups = useMemo(() => {
    const counts = { all: approvalBlockers.length, key: 0, required: 0, flagged: 0 };
    for (const { category } of approvalBlockers) counts[category]++;
    return counts;
  }, [approvalBlockers]);
  const [bulkReview, setBulkReview] = useState<{ action: BulkResolution; version: number; count: number } | null>(null);
  const previewAction = bulkReview?.version === pms?.updated_at ? bulkReview?.action : undefined;
  const reviewResults = useMemo(() => {
    const query = reviewSearch.trim().toLowerCase();
    return approvalBlockers.filter(({ pair, column, category, bulkAction }) =>
      (previewAction ? bulkAction === previewAction : reviewGroup === "all" || category === reviewGroup) &&
      (!query || `${pair.target_table}.${column.target_column}`.toLowerCase().includes(query)),
    );
  }, [approvalBlockers, reviewGroup, reviewSearch, previewAction]);
  const reviewPage = useListPage(reviewResults, `${previewAction ?? reviewGroup}:${reviewSearch}`);

  const reopenMapping = async () => {
    if (!pms || saving) return;
    setSaving(true);
    try {
      const draft = await pairMappingApi.reopen(pms.set_id);
      setPms(draft);
      setFinalized(false);
      toast.success("Schema mapping reopened for corrections.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not reopen this mapping.");
    } finally {
      setSaving(false);
    }
  };

  const bulkCounts = useMemo(() => {
    const counts = { integer_keys: 0, uuid_keys: 0, dismiss_optional: 0 };
    for (const { bulkAction } of approvalBlockers) {
      if (bulkAction) counts[bulkAction]++;
    }
    return counts;
  }, [approvalBlockers]);
  const bulkDisabled = saving || finalizing || !validatedKeys?.findings || !!pendingPair;
  const applyBulkFix = async () => {
    if (!pms || !bulkReview || pms.updated_at !== bulkReview.version || finalized || bulkDisabled) return;
    setSaving(true);
    try {
      const result = await pairMappingApi.resolveBulk(pms.set_id, bulkReview.action, bulkReview.version, bulkReview.count);
      setPms(result.mapping);
      toast.success(`Updated ${result.updated.toLocaleString()} fields in the draft.`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not apply the bulk fix.");
      const fresh = await pairMappingApi.get(pms.set_id).catch(() => null);
      if (fresh) setPms(fresh);
      else setKeyCheckRetry(value => value + 1);
    } finally {
      setBulkReview(null);
      setSaving(false);
    }
  };

  if (loading) {
    return <WorkspaceLoading label={`Loading ${heading.toLowerCase()}…`} />;
  }

  if (schemaPage && !error && tms && !pms) {
    return <section className="rounded-lg bg-card p-6 shadow-sm">
      <h1 className="text-xl font-semibold">Start with Table Mapping</h1>
      <p className="my-3 text-sm text-muted-foreground">Select table pairs to open this schema mapping.</p>
      <Link to="/table-matching/$id" params={{ id: tms.table_mapping_set_id }} search={{ project_id: projectId }} className="studio-utility">Open Table Mapping</Link>
    </section>;
  }

  if (error || !tms) {
    return (
      <div className="min-h-[calc(100vh-4rem)] bg-background p-6 flex items-center justify-center">
        <div className="max-w-md w-full bg-background border border-rose-200 rounded-xl p-6 text-center space-y-3">
          <AlertTriangle className="w-9 h-9 text-rose-500 mx-auto" />
          <h2 className="text-base font-semibold text-foreground">
            Unable to load mapping set
          </h2>
          <p className="text-xs text-muted-foreground leading-relaxed">
            {error || "Mapping set not found."}
          </p>
          <button
            type="button"
            onClick={() => void loadData()}
            className="inline-flex items-center gap-1.5 px-4 py-2 bg-primary hover:bg-[#0059b3] text-white rounded-lg text-xs font-medium transition"
          >
            <RefreshCw className="w-3.5 h-3.5" /> Retry
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="schema-mapping-detail min-h-dvh min-w-0 bg-background text-foreground">
      <div className="w-full min-w-0 space-y-4 px-3 py-4 sm:px-5 lg:px-6">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <button type="button" aria-label={schemaPage ? "Back to schema mappings" : "Back to table mappings"}
              onClick={() => void (schemaPage
                ? navigate({ to: "/schema-mapping", search: { project_id: projectId } })
                : navigate({ to: "/table-matching", search: { project_id: projectId, view: "pairs" } }))}
              className="grid size-9 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-muted">
              <ArrowLeft size={17} />
            </button>
            <div className="min-w-0">
              <h1 className="break-words">{(schemaPage ? pms?.name : tms.name) || heading}</h1>
              <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground" aria-live="polite">
                <span>{stats.selectedTableCount} of {stats.totalTables} table pairs selected</span>
                {stats.totalCols > 0 ? <strong className="font-semibold text-primary">{stats.mappedCols} of {stats.totalCols} columns mapped</strong>
                  : <span>{stats.suggestedCols > 0 ? `${stats.suggestedCols} column matches suggested` : "Column mappings pending"}</span>}
                <span>{finalized ? "Approved" : "Draft"}</span>
              </div>
            </div>
          </div>
        </header>

          <nav aria-label="Schema mapping steps" className="flex max-w-full flex-wrap gap-1 rounded-xl bg-muted/60 p-1.5 shadow-sm">
            {schemaPage ? (tms.table_mapping_set_id &&
              <Link to="/table-matching/$id" params={{ id: tms.table_mapping_set_id }} search={{ project_id: projectId }} className="rounded-lg px-3 py-2 text-sm font-medium text-muted-foreground hover:bg-background hover:text-foreground">Table Mapping</Link>
            ) : (
              <span aria-current="step" className="rounded-lg bg-card px-3 py-2 text-sm font-semibold text-primary shadow-sm">Table Mapping</span>
            )}
            {([["columns", "Column Mapping"], ["transforms", "Transformations"], ["checks", "Validation"], ["signoff", "Review and Approve"]] as const).map(([step, label]) => {
              const current = activeTab === step;
              return (
                <button key={step} type="button" disabled={!schemaPage && (saving || analyzingPairs)} aria-current={current ? "step" : undefined}
                  onClick={() => {
                    if (!schemaPage) { void continueToSchemas(step); return; }
                    if (step === "transforms") setColumnStatusFilter("ALL");
                    setActiveTab(step);
                  }}
                  className={`rounded-lg px-3 py-2 text-sm font-medium disabled:opacity-40 ${current ? "bg-card text-primary shadow-sm" : "text-muted-foreground hover:bg-background hover:text-foreground"}`}>
                  {label}
                </button>
              );
            })}
          </nav>

        {autosaveError && !finalized && <div role="alert" className="mb-3 flex flex-wrap items-center gap-2 rounded-md bg-destructive/10 p-3 text-sm text-destructive">
          {autosaveError}
          <button type="button" className="underline" disabled={saving} onClick={() => setAutosaveError("")}>Retry autosave</button>
        </div>}
        {activeTab === "columns" && (
          <div className="space-y-3">
            <section aria-label="Table pairs" className="space-y-3 rounded-lg bg-card p-4 shadow-sm">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold">Table pairs</h2>
                  <p className="mt-1 text-xs text-muted-foreground">Open a pair to edit its columns. Use the checkboxes for bulk actions.</p>
                </div>
                <span className="rounded-md bg-muted px-2 py-1 text-xs font-medium tabular-nums">{selectedSchemaPairs.size} selected</span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <input aria-label="Search table pairs" value={schemaTableQuery} onChange={event => setSchemaTableQuery(event.target.value)}
                  placeholder="Search source or destination" className="h-9 min-w-44 flex-1 rounded-md bg-muted px-3 text-sm" />
                {!finalized && <>
                  <button type="button" className="studio-utility" disabled={runningAiAll || !schemaTablePage.items.length}
                    onClick={() => chooseSchemaPairs(schemaTablePage.items.map(pair => pair.pair_id), true)}>Select page</button>
                  <button type="button" className="studio-utility" disabled={runningAiAll || !schemaPairChoices.length}
                    onClick={() => chooseSchemaPairs(schemaPairChoices.map(pair => pair.pair_id), true)}>Select all matching</button>
                  <button type="button" className="studio-utility" disabled={runningAiAll || !selectedSchemaPairs.size}
                    onClick={() => setSelectedSchemaPairs(new Set())}>Clear selection</button>
                </>}
              </div>
              {!finalized && <div className="flex flex-wrap items-center gap-2">
                <button type="button" className="studio-utility"
                  disabled={!selectedSchemaPairs.size || !!pendingPair || saving || runningAiAll || !!runningAiPairId}
                  onClick={() => void clearSelectedMasking()}>Turn off masking for selected tables</button>
                <button type="button" className="studio-utility"
                  disabled={!selectedSchemaPairs.size || runningAiAll || !!runningAiPairId || saving}
                  onClick={() => void runOnSelectedTables()}>
                  {runningAiAll ? `Analyzed ${mappingProgress} of ${selectedSchemaPairs.size} tables` : "Use AI on selected tables"}
                </button>
              </div>}
              {finalized && <button type="button" className="studio-utility" disabled={saving} onClick={() => void reopenMapping()}>Reopen to edit masking</button>}
              <div className="grid gap-1 sm:grid-cols-2">
                {schemaTablePage.items.map(pair => {
                  const active = pair.pair_id === currentPairBlock?.pair_id;
                  const index = schemaPairs.findIndex(item => tablePairKey(item) === tablePairKey(pair));
                  const masks = pair.columns.filter(column => column.transformation_rule === "mask").length;
                  return <div key={pair.pair_id} className={`flex items-center gap-2 rounded-md px-2.5 py-1.5 ${active ? "bg-primary/10" : "bg-muted/40"}`}>
                    {!finalized && <input type="checkbox" aria-label={`Bulk select ${pair.target_table}`}
                      checked={selectedSchemaPairs.has(pair.pair_id)} disabled={runningAiAll}
                      onChange={event => chooseSchemaPairs([pair.pair_id], event.target.checked)} />}
                    <button type="button" className="min-w-0 flex-1 rounded-md px-1 py-1 text-left hover:text-primary"
                      aria-pressed={active} disabled={index < 0} onClick={() => setSelectedPairIndex(index)}>
                      <span className="block break-words font-mono text-xs font-medium">{pair.source_table} → {pair.target_table}</span>
                      <span className="text-xs text-muted-foreground">{masks ? `${masks} masked` : pair.requires_masking ? "Masking required" : "Masking off"}</span>
                    </button>
                  </div>;
                })}
                {!schemaTablePage.items.length && <p className="text-sm text-muted-foreground">No table pairs match.</p>}
              </div>
              <ListPagination page={schemaTablePage} />
            </section>
            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                {currentPairBlock && <h2 className="font-mono text-sm font-semibold">{currentPairBlock.source_table} → {currentPairBlock.target_table}</h2>}
                {currentPairBlock && <span className="text-xs font-semibold text-primary">
                  {currentPairBlock.columns.filter(column => {
                    const effective = { ...column, ...columnEdits[currentPairBlock.pair_id]?.[column.rule_id] };
                    return effective.matched_source_column || effective.transformation_rule?.startsWith("generate_key_");
                  }).length} of {currentPairBlock.columns.length} mapped in this pair
                </span>}
                {!finalized && <span role="status" className="text-xs text-muted-foreground">{autosaveError ? "Autosave failed" : pendingPair || saving ? "Saving changes…" : "Changes saved"}</span>}
              </div>
              {currentPairBlock && (() => {
                const pair = currentPairBlock;
                const required = maskingRequirements[pair.pair_id] ?? pair.requires_masking;
                const columns = pair.columns.map(column => ({ ...column, ...columnEdits[pair.pair_id]?.[column.rule_id] }));
                const masks = columns.filter(column => column.transformation_rule === "mask");
                const eligible = columns.filter(column => column.transformation_rule === "mask" ||
                  (column.matched_source_column && !column.target_primary_key && (!column.transformation_rule || column.transformation_rule === "direct_cast")));
                const busy = finalized || saving || runningAiAll || !!runningAiPairId;
                return <details className="rounded-lg bg-muted/50 p-3">
                  <summary className="cursor-pointer text-sm font-semibold">
                    Masking · {required && !masks.length ? "Required, choose columns" : masks.length ? `${masks.length} selected` : "Off"}
                  </summary>
                  <div className="mt-3 space-y-3 text-sm">
                    <p className="text-muted-foreground">Hide selected values in the migrated copy. Source data stays intact.</p>
                    {finalized && <button type="button" className="studio-utility" disabled={saving} onClick={() => void reopenMapping()}>Reopen to edit masking</button>}
                    <label className="flex items-center gap-2 font-medium">
                      <input type="checkbox" checked={required} disabled={busy} onChange={event => {
                        const checked = event.target.checked;
                        setMaskingRequirements(previous => ({ ...previous, [pair.pair_id]: checked }));
                      }} />
                      Require masking for {pair.target_table}
                    </label>
                    {required && masks.length === 0 && <p role="alert" className="text-destructive">Select at least one column or turn off the masking requirement.</p>}
                    {!required && masks.length > 0 && <p className="text-muted-foreground">Selected columns still mask their values when the table requirement is off.</p>}
                    <div className="grid max-h-48 gap-2 overflow-auto sm:grid-cols-2 lg:grid-cols-3">
                      {eligible.map(column => <label key={column.rule_id} className="flex items-center gap-2 rounded-md bg-card p-2 shadow-sm">
                        <input type="checkbox" checked={column.transformation_rule === "mask"} disabled={busy}
                          onChange={event => handleEditColumn(column.rule_id, { transformation_rule: event.target.checked ? "mask" : column.matched_source_column ? "direct_cast" : null })} />
                        <span className="break-all font-mono text-xs">{column.target_column}</span>
                      </label>)}
                      {!eligible.length && <p className="text-muted-foreground">Map a non-key column before selecting it for masking.</p>}
                    </div>
                    <p className="text-xs text-muted-foreground">Primary keys and columns with other transformations are excluded from this picker.</p>
                    {!finalized && <div className="flex flex-wrap gap-2">
                      <button type="button" className="studio-utility" disabled={busy || (!required && !masks.length)} onClick={() => {
                        setMaskingRequirements(previous => ({ ...previous, [pair.pair_id]: false }));
                        for (const column of masks) {
                          handleEditColumn(column.rule_id, { transformation_rule: column.matched_source_column ? "direct_cast" : null });
                        }
                      }}>Turn off all masking</button>

                    </div>}
                  </div>
                </details>;
              })()}
              <details className="px-1 py-1">
                <summary className="cursor-pointer text-xs font-medium text-muted-foreground">Evidence and matching settings</summary>
              {selectedPair?.rationale && (
                <p className="text-xs text-muted-foreground leading-relaxed border-t border-border pt-3 break-words">
                  {selectedPair.rationale}
                </p>
              )}
              <div className="flex flex-wrap items-end gap-3">
                <div className="min-w-48">
                  <div className="mb-1 text-xs font-medium">Ontology grounding</div>
                  <CustomSelect label="Ontology grounding" placeholder="Select an ontology version"
                    value={pms?.ontology_version_id || ontologyId}
                    disabled={!!pms?.ontology_version_id || runningAiAll || !!runningAiPairId || finalized}
                    onChange={setOntologyId}
                    options={ontologies.map((ontology) => ({ value: ontology.ontology_version_id, label: `${ontology.name} · v${ontology.version_tag}` }))} />
                  {ontologyError && <p role="alert" className="text-xs text-destructive">{ontologyError}</p>}
                </div>
                <div className="min-w-32">
                  <div className="mb-1 text-xs font-medium">Columns per batch</div>
                  <CustomSelect label="Columns per batch" value={columnBatchSize} onChange={setColumnBatchSize}
                    disabled={runningAiAll || !!runningAiPairId || finalized} options={["6", "12", "20"]} />
                </div>
                <div className="min-w-32">
                  <div className="mb-1 text-xs font-medium">Review threshold</div>
                  <CustomSelect label="Review threshold" value={mappingThreshold} onChange={setMappingThreshold}
                    disabled={runningAiAll || !!runningAiPairId || finalized}
                    options={[{ value: "0.65", label: "65%" }, { value: "0.72", label: "72%" }, { value: "0.80", label: "80%" }, { value: "0.90", label: "90%" }]} />
                </div>
                {currentPairBlock?.mapping_provenance?.batches && <p className="text-xs text-muted-foreground">
                  {currentPairBlock.mapping_provenance.batches.length} batches · {currentPairBlock.mapping_provenance.embedding_status === "used" ? "Gemini vectors used" : "Scored from available metadata"}
                  {currentPairBlock.mapping_issues && ` · ${currentPairBlock.mapping_issues.required_unmapped.length} required unmapped · ${currentPairBlock.mapping_issues.unmapped_sources.length} unmapped sources · ${currentPairBlock.mapping_issues.needs_review.length} flagged`}
                </p>}
              </div>
              </details>
            </div>

            {/* Column Search & Filter Toolbar */}
            {selectedPair && (
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="relative w-full sm:max-w-sm">
                  <Search className="w-3.5 h-3.5 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    placeholder="Filter columns by name or transform…"
                    value={columnSearch}
                    onChange={(e) => setColumnSearch(e.target.value)}
                    className="w-full h-9 bg-background border border-border rounded-lg pl-8 pr-3 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
                  />
                </div>

                <div className="w-full sm:w-52">
                  <CustomSelect label="Column status" value={columnStatusFilter}
                    onChange={(value) => setColumnStatusFilter(value as typeof columnStatusFilter)}
                    options={[
                      { value: "ALL", label: "All columns" }, { value: "MATCHED", label: "Mapped" },
                      { value: "UNMATCHED", label: "Unmapped" }, { value: "MANUAL", label: "Manually edited" },
                    ]} />
                </div>
              </div>
            )}

            {!finalized && currentPairBlock && <div className="flex flex-wrap items-center gap-2 text-sm">
              <button type="button" className="rounded-md bg-primary px-3 py-2 text-xs font-medium text-primary-foreground disabled:opacity-45"
                disabled={runningAiAll || !!runningAiPairId || saving}
                onClick={() => void runOnCurrentTable(true, activeFields.length > 0)}>
                {runningAiPairId ? "Matching…" : activeFields.length ? `Use AI on ${activeFields.length} fields` : "Use AI"}
              </button>
              <details className="relative">
                <summary className="studio-utility cursor-pointer list-none">Column actions ▾</summary>
                <div className="absolute left-0 z-20 mt-1 grid w-48 gap-1 rounded-md bg-popover p-2 shadow-lg">
                  <button type="button" className="studio-utility" disabled={runningAiAll || !!runningAiPairId}
                    onClick={() => chooseFields(columnPage.items.map(column => column.target_column), true)}>Select page</button>
                  <button type="button" className="studio-utility" disabled={runningAiAll || !!runningAiPairId}
                    onClick={() => chooseFields(visibleColumnRules.map(column => column.target_column), true)}>Select matching fields</button>
                  {!!activeFields.length && <button type="button" className="studio-utility" onClick={() => chooseFields(activeFields, false)}>Clear selection</button>}
                  <button type="button" className="studio-utility" disabled={runningAiAll || !!runningAiPairId}
                    onClick={() => void runOnCurrentTable(false, activeFields.length > 0)}>Match by rules</button>
                </div>
              </details>
            </div>}
            {sourceSchemaError && <p role="alert" className="text-sm text-destructive">{sourceSchemaError}</p>}
            <div className="divide-y divide-border/60">
              {!columnPage.total && <p className="py-8 text-sm text-muted-foreground">No columns match these filters.</p>}
              {columnPage.items.map((col) => (
                <article key={col.rule_id} className="grid min-w-0 gap-2 px-1 py-2.5 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)] sm:gap-x-6">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-baseline gap-x-2">
                      {finalized ? <strong className="break-all text-sm">{col.target_column}</strong> :
                        <MappingCheckbox checked={activeFields.includes(col.target_column)} disabled={runningAiAll || !!runningAiPairId}
                          onChange={checked => chooseFields([col.target_column], checked)}><strong className="break-all">{col.target_column}</strong></MappingCheckbox>}
                      {!col.target_nullable && <span className="text-xs text-destructive">Required</span>}
                    </div>
                    <p className="text-xs text-muted-foreground">{col.target_datatype}{col.target_primary_key ? " · Primary key" : ""} · {col.transformation_rule === "generate_key_integer" ? "Generated integer ID" : col.transformation_rule === "generate_key_uuid" ? "Generated UUID" : col.needs_review ? "Needs review" : col.matched_source_column ? "Mapped" : "Unmapped"}</p>
                  </div>
                  <div className="min-w-0">
                    <ColumnPicker value={col.matched_source_column} options={sourceColumnOptions} readOnly={finalized} placeholder="Choose source column"
                      onChange={(source) => handleEditColumn(col.rule_id, {
                        matched_source_column: source,
                        transformation_rule: source ? (col.transformation_rule?.startsWith("generate_key_") ? "direct_cast" : col.transformation_rule || "direct_cast") : null,
                        needs_review: false,
                      })} />
                  </div>
                  <div className="flex min-w-0 flex-wrap items-start gap-x-4 gap-y-2 sm:col-span-2">
                    <MappingEvidence rule={col} onDismiss={finalized ? undefined : () => handleEditColumn(col.rule_id, {
                      matched_source_column: null, transformation_rule: null, needs_review: false,
                    })} />
                    {!col.target_primary_key && <details className="min-w-0 grow text-sm">
                      <summary className="cursor-pointer py-1 text-xs font-medium text-muted-foreground">{col.default_value ? "Edit fallback value" : "Fallback value"}</summary>
                      <input aria-label={`Fallback value for ${col.target_column}`} className="my-2 w-full max-w-sm rounded-md bg-muted px-3 py-2"
                        value={col.default_value ?? ""} disabled={finalized} placeholder="Optional"
                        onChange={(event) => handleEditColumn(col.rule_id, { default_value: event.target.value })} />
                    </details>}
                  </div>
                </article>
              ))}
            </div>
            <ListPagination page={columnPage} />
            <div className="flex justify-end">
              <button type="button" className="studio-utility" onClick={() => { setColumnStatusFilter("ALL"); setActiveTab("transforms"); }}>
                Continue to Transformations <ArrowRight size={15} />
              </button>
            </div>
          </div>
        )}

        {/* ─────────────────────────────────────────────────────────────
            4. TAB 2: TABLE ALIGNMENT MATRIX
        ───────────────────────────────────────────────────────────── */}
        {activeTab === "transforms" && (
          <section className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-lg font-semibold">Transformation functions</h2>
                <p className="text-sm text-muted-foreground">Choose how each mapped column is transformed during migration.</p>
                <Link to="/transformations/new" className="mt-2 inline-block text-sm font-medium text-primary hover:underline">Create a reusable function</Link>
              </div>
              {!finalized && <span role="status" className="text-xs text-muted-foreground">{autosaveError ? "Autosave failed" : pendingPair || saving ? "Saving changes…" : "Changes saved"}</span>}
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <TablePairCustomDropdown pairs={schemaPairs} selectedIndex={selectedPairIndex} onSelect={setSelectedPairIndex} />
              <input aria-label="Search transformation columns" value={columnSearch} onChange={(event) => setColumnSearch(event.target.value)}
                placeholder="Search target or source columns" className="h-10 rounded-md bg-background px-3 text-sm shadow-sm outline-none focus-visible:ring-2 focus-visible:ring-primary" />
            </div>
            {!columnPage.total && <p className="py-5 text-sm text-muted-foreground">No matching column rules. Open Column Mappings to add source fields.</p>}
            {!finalized && currentPairBlock && <div className="flex flex-wrap items-center gap-2 rounded-md bg-muted/50 p-2 text-sm">
              <span className="text-xs text-muted-foreground">{bulkTransformFields.length} mapped fields selected</span>
              <MappingCheckbox checked={columnPage.items.some(column => column.matched_source_column) && columnPage.items.every(column => !column.matched_source_column || activeFields.includes(column.target_column))}
                mixed={columnPage.items.some(column => column.matched_source_column && activeFields.includes(column.target_column)) && columnPage.items.some(column => column.matched_source_column && !activeFields.includes(column.target_column))}
                disabled={saving || !columnPage.items.some(column => column.matched_source_column)}
                onChange={checked => chooseFields(columnPage.items.filter(column => column.matched_source_column).map(column => column.target_column), checked)}>Select page</MappingCheckbox>
              <button type="button" className="studio-utility" disabled={saving || !visibleColumnRules.some(column => column.matched_source_column)} onClick={() => chooseFields(visibleColumnRules.filter(column => column.matched_source_column).map(column => column.target_column), true)}>Select all matching</button>
              {!!activeFields.length && <button type="button" className="studio-utility" onClick={() => chooseFields(activeFields, false)}>Clear</button>}
              <div className="min-w-40 flex-1"><TransformPicker value={bulkTransform} onChange={setBulkTransform} disabled={!bulkTransformFields.length || saving} /></div>
              <button type="button" className="studio-utility" disabled={!bulkTransform || !bulkTransformFields.length || saving} onClick={applyBulkTransform}>Apply to selected</button>
            </div>}
            <div className="divide-y divide-border">
              {columnPage.items.map((col) => (
                <div key={col.rule_id} className="grid min-w-0 items-start gap-3 py-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.2fr)]">
                  <div className="min-w-0 break-words text-sm"><span className="block text-xs text-muted-foreground">Target</span>
                    {finalized ? col.target_column : <MappingCheckbox
                      checked={!!col.matched_source_column && activeFields.includes(col.target_column)} disabled={!col.matched_source_column || saving}
                      onChange={checked => chooseFields([col.target_column], checked)}>{col.target_column}</MappingCheckbox>}</div>
                  <div className="min-w-0 break-words text-sm"><span className="block text-xs text-muted-foreground">Source</span>{col.matched_source_column ?? "Unmapped"}</div>
                  <div className="min-w-0">
                    <TransformPicker value={col.transformation_rule || (col.matched_source_column ? "direct_cast" : null)}
                      onChange={(value) => handleEditColumn(col.rule_id, { transformation_rule: value })} disabled={!col.matched_source_column} readOnly={finalized} />
                    <AdditionalMappingSources rule={col} options={sourceColumnOptions} readOnly={finalized}
                      onChange={(columns) => handleEditColumn(col.rule_id, { additional_source_columns: columns })} />
                  </div>
                </div>
              ))}
            </div>
            <ListPagination page={columnPage} />
          </section>
        )}

        {activeTab === "tables" && (
          <section className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_12rem]">
              <input value={tableQuery} onChange={event => setTableQuery(event.target.value)} aria-label="Search table pairs"
                placeholder="Search source or target tables" className="h-10 rounded-md bg-background px-3 text-sm shadow-sm" />
              <CustomSelect label="Filter by selection" value={tableFilter} onChange={setTableFilter} options={[
                { value: "ALL", label: "All pairs" }, { value: "SELECTED", label: "Selected" },
                { value: "UNSELECTED", label: "Unselected" },
              ]} />
            </div>
            {!finalized && <section aria-label="Table pair actions" className="space-y-3 rounded-lg bg-muted/60 p-3 sm:p-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <p className="text-xs text-muted-foreground">{selectedPairs.length} selected</p>
                </div>
                <button type="button" className="studio-utility" disabled={analyzingPairs || saving}
                  onClick={() => void saveTablePairs()}>Save table pairs</button>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <details className="relative">
                  <summary className="studio-utility cursor-pointer list-none">Select ▾</summary>
                  <div className="absolute left-0 z-20 mt-1 grid w-44 gap-1 rounded-md bg-popover p-2 shadow-lg">
                    <button type="button" className="studio-utility" disabled={!tablePage.items.length || analyzingPairs}
                      onClick={event => { selectPairs(tablePage.items.map(item => item.pair), true); event.currentTarget.closest("details")?.removeAttribute("open"); }}>Select page</button>
                    <button type="button" className="studio-utility" disabled={!filteredTablePairs.length || analyzingPairs}
                      onClick={event => { selectPairs(filteredTablePairs.map(item => item.pair), true); event.currentTarget.closest("details")?.removeAttribute("open"); }}>Select all matching</button>
                    <button type="button" className="studio-utility" disabled={!selectedPairs.length || analyzingPairs}
                      onClick={event => { setSelectedTableKeys(new Set()); setConfirmBulkDelete(false); event.currentTarget.closest("details")?.removeAttribute("open"); }}>Clear selection</button>
                  </div>
                </details>
                <button type="button" className="rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground disabled:opacity-45"
                  disabled={!selectedPairs.length || analyzingPairs || saving}
                  onClick={() => void analyzeSelected()}>{analyzingPairs ? `Analyzed ${analysisProgress} of ${selectedPairs.length}` : "Use AI"}</button>
                <details className="relative">
                  <summary className="studio-utility cursor-pointer list-none">More ▾</summary>
                  <div className="absolute right-0 z-20 mt-1 grid w-44 gap-1 rounded-md bg-popover p-2 shadow-lg sm:left-0 sm:right-auto">
                    <button type="button" className="studio-utility text-destructive" disabled={!selectedPairs.length || analyzingPairs || saving}
                      onClick={event => { setConfirmBulkDelete(true); event.currentTarget.closest("details")?.removeAttribute("open"); }}>Delete selected</button>
                    <button type="button" className="studio-utility" disabled={analyzingPairs || saving}
                      onClick={() => { setEditingTableIndex(null); setShowAddPairModal(true); }}>Add table pair</button>
                  </div>
                </details>
              </div>
              {confirmBulkDelete && <div className="flex flex-wrap items-center gap-2 rounded-md bg-background p-2 text-sm">
                <span>Delete {selectedPairs.length} table pairs from this set?</span>
                <button type="button" className="studio-utility text-destructive" disabled={!selectedPairs.length || saving} onClick={() => void deleteSelected()}>Confirm deletion</button>
                <button type="button" className="studio-utility" onClick={() => setConfirmBulkDelete(false)}>Cancel</button>
              </div>}
            </section>}
            <div className="divide-y divide-border">
              {!tablePage.total && <p className="py-6 text-sm text-muted-foreground">No matching table pairs.</p>}
              {tablePage.items.map(({ pair, index }) => (
                <article key={JSON.stringify([pair.source_table, pair.target_table])} className="space-y-1.5 py-3">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-baseline gap-x-2 text-sm font-semibold">
                        {finalized ? <span className="break-all">{pair.source_table} → {pair.target_table}</span> :
                          <MappingCheckbox checked={selectedTableKeys.has(tablePairKey(pair))} disabled={analyzingPairs || saving}
                            onChange={checked => selectPairs([pair], checked)}>{pair.source_table} → {pair.target_table}</MappingCheckbox>}
                      </div>
                      <p className="text-xs text-muted-foreground">{pair.match_status === "MANUAL_OVERRIDE" || pair.rules_applied?.includes("manual_pairing") ? "Manual pairing" : `${Math.round(pair.confidence_score * 100)}% confidence`} · {pair.match_status.replaceAll("_", " ").toLowerCase()}</p>
                    </div>
                    {!finalized && <div className="flex flex-wrap gap-2">
                      <details className="relative">
                        <summary aria-label={`Actions for ${pair.target_table}`} className="studio-utility cursor-pointer list-none">More ▾</summary>
                        <div className="absolute right-0 z-20 mt-1 grid w-40 gap-1 rounded-md bg-popover p-2 shadow-lg">
                          <button type="button" className="studio-utility" disabled={analyzingPairs || saving} onClick={() => { setEditingTableIndex(index); setShowAddPairModal(true); }}>Edit pair</button>
                          <button type="button" className="studio-utility text-destructive" disabled={analyzingPairs || saving} onClick={() => handleRemoveTablePair(index)}>Remove</button>
                          <label className="flex items-center gap-2 px-1 py-2 text-xs">
                            <input type="checkbox" checked={!!pair.requires_masking} disabled={analyzingPairs || saving}
                              onChange={event => { const enabled = event.target.checked; setTablePairs(pairs => pairs.map((item, row) => row === index ? { ...item, requires_masking: enabled } : item)); }} />
                            Require masking
                          </label>
                        </div>
                      </details>
                    </div>}
                  </div>
                  {(pair.rationale || pair.matched_concepts.length > 0) && <details className="text-sm">
                    <summary className="cursor-pointer text-xs font-medium text-primary">Match evidence</summary>
                    {pair.rationale && <p className="mt-2 break-words">{pair.rationale}</p>}
                    {!!pair.matched_concepts.length && <p className="mt-1 text-muted-foreground">Ontology concepts · {pair.matched_concepts.join(", ")}</p>}
                    {!!pair.matched_columns_count && <p className="mt-1 text-muted-foreground">{pair.matched_columns_count} compatible columns</p>}
                  </details>}
                  {pair.requires_masking && <span className="text-xs text-muted-foreground">Masking required</span>}
                </article>
              ))}
            </div>
            <ListPagination page={tablePage} />
          </section>
        )}

        {activeTab === "checks" && (
          <section className="studio-panel space-y-4 p-4 sm:p-6" aria-label="Mapping validation">
            <header className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="text-lg font-semibold tracking-tight">Mapping validation</h2>
                <p className="mt-1 text-sm text-muted-foreground">Review missing values and flagged columns before approving the mapping.</p>
              </div>
              <button type="button" className="studio-utility" disabled={saving || !validatedKeys}
                onClick={() => { setBulkReview(null); setKeyCheck(undefined); setKeyCheckRetry(value => value + 1); }}>Run checks again</button>
            </header>
            <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {([["all", "Issues"], ["key", "Primary keys"], ["required", "Required values"], ["flagged", "Flagged"]] as const).map(([key, label]) => (
                <div key={key} className="rounded-lg bg-muted/50 px-3 py-2.5">
                  <dt className="text-xs text-muted-foreground">{label}</dt>
                  <dd className="text-lg font-semibold tabular-nums">{validatedKeys?.findings ? groups[key].toLocaleString() : "—"}</dd>
                </div>
              ))}
            </dl>
            {!validatedKeys && <p role="status" className="text-sm text-muted-foreground">Checking destination keys and available fixes…</p>}
            {validatedKeys?.error && <p role="alert" className="rounded-md bg-destructive/10 p-3 text-sm text-destructive">{validatedKeys.error}</p>}
            <section className="space-y-3 rounded-xl bg-card p-4 shadow-sm ring-1 ring-foreground/5" aria-label="Bulk fixes">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold">Bulk fixes</h3>
                  <p className="mt-1 text-xs text-muted-foreground">Review and apply a fix to all eligible fields in this mapping.</p>
                </div>
                {finalized && <button type="button" className="studio-utility" disabled={saving} onClick={() => void reopenMapping()}>Reopen to apply fixes</button>}
              </div>
              {(() => {
                const fixes = [
                  { action: "integer_keys", label: "Generate integer IDs", detail: "Missing integer primary keys with usable source fields." },
                  { action: "uuid_keys", label: "Generate UUIDs", detail: "Missing UUID primary keys with a discovered source primary key." },
                  { action: "dismiss_optional", label: "Leave optional fields unmapped", detail: "Flagged nullable fields that have no mapping or fallback." },
                ] as const;
                const current = bulkReview && pms && bulkReview.version === pms.updated_at ? bulkReview : null;
                return <>
                  <div className="grid gap-2 md:grid-cols-3">
                    {fixes.map(({ action, label, detail }) => (
                      <button key={action} type="button" aria-pressed={current?.action === action}
                        disabled={finalized || bulkDisabled || !bulkCounts[action]}
                        className={`rounded-lg px-3 py-2.5 text-left shadow-sm disabled:cursor-default ${current?.action === action ? "bg-primary/10 ring-1 ring-primary" : "bg-muted/50 enabled:hover:bg-muted"}`}
                        onClick={() => {
                          if (!pms) return;
                          setReviewGroup(action === "dismiss_optional" ? "flagged" : "key");
                          setReviewSearch("");
                          setBulkReview({ action, version: pms.updated_at, count: bulkCounts[action] });
                        }}>
                        <span className="flex flex-wrap items-center justify-between gap-1">
                          <span className="text-sm font-medium">{label}</span>
                          <span className="rounded bg-card px-1.5 py-0.5 text-xs tabular-nums">{validatedKeys?.findings ? `${bulkCounts[action].toLocaleString()} eligible` : "Checking"}</span>
                        </span>
                        <span className="mt-1 block text-xs text-muted-foreground">{detail}</span>
                      </button>
                    ))}
                  </div>
                  {current && <div role="status" className="flex flex-wrap items-center gap-2 rounded-lg bg-primary/5 p-3">
                    <p className="min-w-0 flex-1 text-sm">
                      Apply <strong>{fixes.find(fix => fix.action === current.action)?.label}</strong> to {current.count.toLocaleString()} fields?
                      {current.action === "integer_keys" && " Review foreign-key mappings before migrating with generated IDs."}
                      {current.action === "dismiss_optional" && " These values may be empty in the destination."}
                    </p>
                    <button type="button" className="rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground disabled:opacity-40"
                      disabled={bulkDisabled} onClick={() => void applyBulkFix()}>Apply bulk fix</button>
                    <button type="button" className="studio-utility" disabled={saving} onClick={() => setBulkReview(null)}>Cancel</button>
                  </div>}
                </>;
              })()}
              {validatedKeys?.findings && !Object.values(bulkCounts).some(Boolean) && approvalBlockers.length > 0 &&
                <p className="text-sm text-muted-foreground">No bulk fix matches the remaining fields. Open a finding below to choose its mapping.</p>}
            </section>
            {validatedKeys?.findings && approvalBlockers.length === 0 && <p className="rounded-lg bg-muted/40 p-3 text-sm">No issues found. This mapping is ready for review.</p>}
            {approvalBlockers.length > 0 && (
              <section className="space-y-3 rounded-xl bg-card p-4 text-sm shadow-sm ring-1 ring-foreground/5" aria-label="Validation findings">
                <h3 className="font-semibold">Validation findings</h3>
                <div className="flex flex-wrap gap-2" aria-label="Issue groups">
                  {([["all", "All"], ["key", "Primary keys"], ["required", "Required values"], ["flagged", "Flagged suggestions"]] as const).map(([group, label]) => (
                    <button key={group} type="button" aria-pressed={reviewGroup === group}
                      className={`studio-utility ${reviewGroup === group ? "text-primary font-semibold" : ""}`}
                      onClick={() => { setBulkReview(null); setReviewGroup(group); }}>{label} · {groups[group].toLocaleString()}</button>
                  ))}
                </div>
                <input className="w-full max-w-sm rounded-md bg-background px-3 py-2" aria-label="Search approval issues"
                  placeholder="Search table or column" value={reviewSearch} onChange={event => setReviewSearch(event.target.value)} />
                {!reviewPage.items.length && <p className="text-muted-foreground">No issues match this view.</p>}
                <ul className="divide-y divide-muted">
                  {reviewPage.items.map(({ pair, column, required }) => (
                    <li key={JSON.stringify([pair.pair_id, column.rule_id])} className="flex flex-wrap items-center gap-2 py-2.5">
                      <button type="button" className="text-left text-primary hover:underline" onClick={() => {
                        const index = schemaPairs.findIndex(item => tablePairKey(item) === tablePairKey(pair));
                        if (index < 0) return;
                        if (!finalized && !pair.columns.some(rule => rule.target_column === column.target_column)) {
                          setPms(previous => previous && { ...previous, pairs: previous.pairs.map(block => block.pair_id === pair.pair_id
                            ? { ...block, columns: [...block.columns, column] } : block) });
                        }
                        setSelectedPairIndex(index);
                        setColumnStatusFilter("ALL");
                        setColumnSearch(column.target_column);
                        setActiveTab("columns");
                      }}>{pair.target_table}.{column.target_column} · {required ? "Required value missing" : "Suggestion needs review"}</button>
                      {!finalized && !column.matched_source_column && canStoreUuid(column.target_datatype) && (column.target_primary_key || column.target_datatype.trim().toLowerCase() === "uuid") && (
                        <button type="button" className="studio-utility" disabled={saving || finalizing || !!columnEdits[pair.pair_id]?.[column.rule_id]}
                          onClick={() => void applyReviewSuggestion(pair.pair_id, column.target_column, { uuid: true })}>Generate UUID from source key</button>
                      )}
                      {!finalized && !column.matched_source_column && (column.target_primary_key || /^id$/i.test(column.target_column)) && !canStoreUuid(column.target_datatype) && (
                        <ReviewSourceKeys datasetId={pair.source_dataset_id} targetType={column.target_datatype}
                          disabled={saving || finalizing || !!columnEdits[pair.pair_id]?.[column.rule_id]}
                          onChoose={source => void applyReviewSuggestion(pair.pair_id, column.target_column, { source })} />
                      )}
                      {!finalized && !column.matched_source_column && integerCapacity(column.target_datatype) >= 32 &&
                        (column.target_primary_key || /^id$/i.test(column.target_column)) && (
                          <details className="basis-full text-xs">
                            <summary className="cursor-pointer font-medium text-primary">Generate integer ID</summary>
                            <p className="my-2 text-muted-foreground">Create stable IDs from source data. Migration uses Append and blocks duplicate generated IDs. Related foreign keys need their own mapping.</p>
                            <button type="button" className="studio-utility" disabled={saving || finalizing || !!columnEdits[pair.pair_id]?.[column.rule_id]}
                              onClick={() => void applyReviewSuggestion(pair.pair_id, column.target_column, { integer: true })}>Use generated integer IDs</button>
                          </details>
                      )}
                      {!finalized && !column.target_primary_key && !column.matched_source_column && !column.default_value &&
                        /^(text|string|varchar\b|character varying\b)/i.test(column.target_datatype) && (
                        <button type="button" className="studio-utility" disabled={saving || finalizing || !!columnEdits[pair.pair_id]?.[column.rule_id]}
                          onClick={() => void applyReviewSuggestion(pair.pair_id, column.target_column, { fallback: "Unknown" })}>Use “Unknown”</button>
                      )}
                      {!finalized && column.target_nullable && !column.target_primary_key && column.needs_review && (
                        <button type="button" className="studio-utility" disabled={saving || finalizing || !!columnEdits[pair.pair_id]?.[column.rule_id]}
                          onClick={() => void applyReviewSuggestion(pair.pair_id, column.target_column, {})}>Leave unmapped</button>
                      )}
                    </li>
                  ))}
                </ul>
                <ListPagination page={reviewPage} />
              </section>
            )}
          </section>
        )}

        {activeTab === "signoff" && (
          <div className="studio-panel mx-auto max-w-3xl space-y-5 p-4 sm:p-6">
            <div>
              <h2 className="text-base font-semibold text-foreground">
                Human Review & Formal Sign-Off
              </h2>
              <p className="text-xs text-muted-foreground mt-1 leading-relaxed">
                Finalizing locks the SHA-256 content hash of your table pairs
                and column transformation rules for deterministic pipeline
                execution.
              </p>
            </div>

            {!validatedKeys && <p role="status" className="text-sm text-muted-foreground">Checking target primary keys…</p>}
            {validatedKeys?.error && <p role="alert" className="text-sm text-destructive">{validatedKeys.error}{" "}<button type="button" className="underline" onClick={() => { setKeyCheck(undefined); setKeyCheckRetry(value => value + 1); }}>Retry check</button></p>}
            {finalized && <div className="flex flex-wrap items-center gap-2">
              <p className="text-sm text-muted-foreground">Reopen this mapping to edit it. Approve it again before starting a new migration.</p>
              <button type="button" className="studio-utility" disabled={saving} onClick={() => void reopenMapping()}>Reopen for corrections</button>
            </div>}
            {approvalBlockers.length > 0 && <button type="button" className="studio-utility" onClick={() => setActiveTab("checks")}>
              Open validation · {approvalBlockers.length} to review
            </button>}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="p-4 rounded-xl border border-border bg-muted space-y-1">
                <div className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
                  Tables in mapping
                </div>
                <div className="text-lg font-semibold font-mono text-foreground">
                  {pms?.pairs.length ?? 0} table pairs
                </div>
              </div>

              <div className="p-4 rounded-xl border border-border bg-muted space-y-1">
                <div className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
                  Column Coverage
                </div>
                <div className="text-lg font-semibold font-mono text-foreground">
                  {stats.mappedCols} / {stats.totalCols} ({stats.colPct}%)
                </div>
              </div>

              <div className="p-4 rounded-xl border border-border bg-muted space-y-1">
                <div className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
                  Gate Status
                </div>
                <div className="text-lg font-semibold text-foreground">
                  {finalized ? "Signed Off" : "Pending"}
                </div>
              </div>
            </div>

            <div className="space-y-4 pt-4 border-t border-border">
              <div>
                <label className="block text-xs font-medium text-foreground mb-1.5">
                  Reviewer Identity
                </label>
                <input
                  type="text"
                  value={reviewerName}
                  onChange={(e) => setReviewerName(e.target.value)}
                  disabled={finalized}
                  className="w-full h-9 bg-background border border-border rounded-lg px-3 text-xs text-foreground focus:outline-none focus:border-primary"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-foreground mb-1.5">
                  Sign-Off Notes (Optional)
                </label>
                <textarea
                  rows={3}
                  value={reviewComments}
                  onChange={(e) => setReviewComments(e.target.value)}
                  disabled={finalized}
                  placeholder="e.g. Verified column transforms and PII masking policies."
                  className="w-full bg-background border border-border rounded-lg p-3 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
                />
              </div>

              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-2">
                <p className="text-[11px] text-muted-foreground">
                  Computes and persists a tamper-evident SHA-256 hash.
                </p>

                <button
                  type="button"
                  onClick={handleFinalizeAndApproveAll}
                  disabled={saving || finalizing || finalized || !validatedKeys?.findings || approvalBlockers.length > 0 || !!pendingPair}
                  className="inline-flex items-center justify-center gap-1.5 h-9 px-4 rounded-lg bg-primary hover:bg-[#0059b3] text-white text-xs font-medium transition disabled:opacity-40"
                >
                  {finalizing ? (
                    <LoaderCircle className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <CheckCircle2 className="w-3.5 h-3.5" />
                  )}
                  <span>
                    {finalized
                      ? "Signed Off & Approved"
                      : "Approve & Finalize Set"}
                  </span>
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* ─────────────────────────────────────────────────────────────
          6. Inlined Manual Pair Add Modal
      ───────────────────────────────────────────────────────────── */}
      {showAddPairModal && tms && (
        <ManualPairAddModal
          sourceSystemId={tms.source_system_id}
          targetSystemId={tms.target_system_id}
          onClose={() => setShowAddPairModal(false)}
          initialPair={editingTableIndex === null ? undefined : tablePairs[editingTableIndex]}
          onAdd={handleAddTablePair}
        />
      )}
    </div>
  );
}

// ═════════════════════════════════════════════════════════════
// Custom Paginated & Searchable Dropdown for Table Pairs
// ═════════════════════════════════════════════════════════════
function integerCapacity(datatype: string) {
  const type = datatype.trim().toLowerCase().replace(/\(\d+\)/, "");
  if (type.includes("unsigned")) return 0;
  return ({ tinyint: 8, smallint: 16, int2: 16, mediumint: 24, int: 32, integer: 32, int4: 32, bigint: 64, int8: 64 } as Record<string, number>)[type] ?? 0;
}

function ReviewSourceKeys({ datasetId, targetType, disabled, onChoose }: {
  datasetId: string; targetType: string; disabled: boolean; onChoose: (source: string) => void;
}) {
  const [keys, setKeys] = useState<{ name: string; datatype: string }[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const capacity = integerCapacity(targetType);
  const findKeys = async () => {
    setBusy(true);
    setError("");
    try {
      const response = await authenticatedFetch(`${API_BASE}/datasets/${encodeURIComponent(datasetId)}`, { headers: authHeaders() });
      if (!response.ok) throw new Error("Could not load source key metadata. Try again.");
      const dataset = await response.json();
      const primaryKeys = (dataset.fields ?? []).filter((field: { is_primary_key?: boolean }) => field.is_primary_key);
      const key = primaryKeys.length === 1 ? primaryKeys[0] : null;
      setKeys(key && integerCapacity(key.datatype) > 0 && integerCapacity(key.datatype) <= capacity ? [key] : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load source keys.");
    } finally {
      setBusy(false);
    }
  };
  return <div className="flex basis-full flex-wrap items-center gap-2 text-xs">
    {capacity > 0 && keys === null && <button type="button" className="studio-utility" disabled={disabled || busy}
      onClick={() => void findKeys()}>{busy ? "Checking source schema…" : "Find compatible source key"}</button>}
    {keys?.map(key => <button key={key.name} type="button" className="studio-utility" disabled={disabled}
      onClick={() => onChoose(key.name)}>Map source key {key.name} ({key.datatype})</button>)}
    {(capacity === 0 || keys?.length === 0) && <p className="text-muted-foreground">{targetType} cannot use UUID generation. {keys ? "No compatible single-column source primary key was found. Open the field to review other source columns." : "Open the field to choose a compatible unique source column."}</p>}
    {error && <p role="alert" className="text-destructive">{error}</p>}
  </div>;
}

function MappingCheckbox({ checked, mixed = false, disabled, onChange, children }: {
  checked: boolean; mixed?: boolean; disabled?: boolean; onChange: (checked: boolean) => void; children: React.ReactNode;
}) {
  const checkbox = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (checkbox.current) checkbox.current.indeterminate = mixed;
  }, [mixed]);
  return <label className="inline-flex min-h-8 items-center gap-2 rounded-md px-1.5 text-sm has-checked:bg-primary/10 has-disabled:opacity-50">
    <input ref={checkbox} type="checkbox" className="size-4 shrink-0 cursor-pointer accent-primary"
      checked={checked} disabled={disabled} onChange={event => onChange(event.target.checked)} />
    <span className="cursor-pointer break-words">{children}</span>
  </label>;
}

function AdditionalMappingSources({ rule, options, readOnly, onChange }: {
  rule: ColumnRule;
  options: { name: string; datatype?: string }[];
  readOnly: boolean;
  onChange: (columns: string[]) => void;
}) {
  if (rule.transformation_rule !== "concat" || !rule.matched_source_column) return null;
  const selected = rule.additional_source_columns ?? [];
  const available = options.filter(option => option.name !== rule.matched_source_column && !selected.includes(option.name));

  return (
    <div className="mt-2 space-y-1">
      {selected.map((name, index) => (
        <ColumnPicker key={name} value={name} options={[{ name }, ...available]} readOnly={readOnly}
          onChange={(next) => onChange(selected.flatMap((column, position) => position === index ? (next ? [next] : []) : [column]))} />
      ))}
      {!readOnly && selected.length < 10 && available.length > 0 && (
        <ColumnPicker value={null} options={available} placeholder="Add source column" onChange={(next) => next && onChange([...selected, next])} />
      )}
    </div>
  );
}

function MappingEvidence({ rule, onDismiss }: { rule: ColumnRule; onDismiss?: () => void }) {
  if (!rule.rationale && !rule.evidence?.length && !rule.needs_review) return null;

  return (
    <details className="min-w-0 grow text-left text-sm text-muted-foreground open:basis-full">
      <summary className="cursor-pointer py-1 text-xs font-medium text-primary">
        {rule.needs_review ? "Review mapping" : "View evidence"}
      </summary>
      <div className="mb-2 mt-2 space-y-3 rounded-md bg-muted p-3 sm:p-4">
        {rule.rationale && <p className="break-words text-foreground">{rule.rationale}</p>}
        <div className="flex flex-wrap gap-x-5 gap-y-1 text-xs">
          {rule.evidence_score != null && <span>Evidence score <strong className="text-foreground">{Math.round(rule.evidence_score * 100)}%</strong></span>}
          {rule.model_confidence != null && <span>Model confidence <strong className="text-foreground">{Math.round(rule.model_confidence * 100)}%</strong></span>}
        </div>
        {!!rule.evidence?.length && (
          <ul className="list-disc space-y-1 pl-4">
            {rule.evidence.map((item, index) => <li key={index} className="break-words">{item}</li>)}
          </ul>
        )}
        {!!rule.candidates?.length && <div>
          <p className="text-xs font-medium text-foreground">Source candidates</p>
          <ul className="mt-1 grid gap-1 sm:grid-cols-2">
            {rule.candidates.map(candidate => <li key={candidate.source_column} className="flex min-w-0 justify-between gap-3 text-xs">
              <span className="break-all">{candidate.source_column}</span><span>{Math.round(candidate.score * 100)}%</span>
            </li>)}
          </ul>
        </div>}
        {rule.needs_review && rule.target_nullable && onDismiss && (
          <button type="button" className="font-medium text-primary hover:underline" onClick={onDismiss}>
            Leave unmapped
          </button>
        )}
      </div>
    </details>
  );
}

function TablePairCustomDropdown({
  pairs,
  selectedIndex,
  onSelect,
}: {
  pairs: TablePair[];
  selectedIndex: number;
  onSelect: (index: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const containerRef = useRef<HTMLDivElement>(null);
  const DROPDOWN_PAGE_SIZE = 10;

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(e.target as Node)
      ) {
        setOpen(false);
      }
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    if (open) {
      document.addEventListener("mousedown", handleClickOutside);
      document.addEventListener("keydown", handleKey);
    }
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      document.removeEventListener("keydown", handleKey);
    };
  }, [open]);

  useEffect(() => {
    setPage(0);
  }, [query]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return pairs
      .map((pair, idx) => ({ pair, idx }))
      .filter(({ pair }) => {
        if (!q) return true;
        return (
          pair.source_table.toLowerCase().includes(q) ||
          pair.target_table.toLowerCase().includes(q)
        );
      });
  }, [pairs, query]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / DROPDOWN_PAGE_SIZE));
  const paginated = useMemo(() => {
    const start = page * DROPDOWN_PAGE_SIZE;
    return filtered.slice(start, start + DROPDOWN_PAGE_SIZE);
  }, [filtered, page]);

  const selected = pairs[selectedIndex] || null;

  return (
    <div ref={containerRef} className="relative w-full">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className={`w-full min-h-[42px] rounded-lg bg-card px-3 py-2 text-left shadow-sm flex items-center justify-between gap-3 transition ${
          open
            ? "ring-2 ring-primary/30"
            : "hover:bg-muted"
        }`}
      >
        {selected ? (
          <div className="flex items-center gap-2 flex-wrap min-w-0 flex-1 font-mono text-xs sm:text-[13px]">
            <span className="font-semibold text-foreground break-all">
              {selected.source_table}
            </span>
            <ArrowRight className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
            <span className="font-semibold text-foreground break-all">
              {selected.target_table}
            </span>
          </div>
        ) : (
          <span className="text-xs text-muted-foreground">Select a table pair…</span>
        )}
        <ChevronDown
          className={`w-4 h-4 text-muted-foreground shrink-0 transition-transform ${
            open ? "rotate-180 text-primary" : ""
          }`}
        />
      </button>

      {open && (
        <div className="absolute left-0 right-0 top-full mt-1.5 z-40 rounded-xl border border-border bg-background shadow-xl overflow-hidden">
          {/* Search Input */}
          <div className="p-2.5 border-b border-border bg-background">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search source or target table…"
                className="w-full h-8 pl-8 pr-7 rounded-lg border border-border bg-muted text-xs text-foreground placeholder:text-muted-foreground focus:bg-background focus:border-primary focus:outline-none"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => setQuery("")}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                >
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>
          </div>

          {/* Options List */}
          <div className="max-h-72 overflow-y-auto divide-y divide-border">
            {paginated.length === 0 ? (
              <div className="px-4 py-6 text-center text-xs text-muted-foreground">
                No matching table pairs found.
              </div>
            ) : (
              paginated.map(({ pair, idx }) => {
                const isSelected = idx === selectedIndex;

                return (
                  <button
                    key={`${pair.source_table}-${pair.target_table}-${idx}`}
                    type="button"
                    onClick={() => {
                      onSelect(idx);
                      setOpen(false);
                    }}
                    className={`w-full px-3.5 py-2.5 text-left flex items-start justify-between gap-3 transition ${
                      isSelected ? "bg-muted" : "hover:bg-muted"
                    }`}
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex items-center gap-1.5 flex-wrap font-mono text-xs">
                        <span
                          className={`break-all ${
                            isSelected
                              ? "font-semibold text-primary"
                              : "font-semibold text-foreground"
                          }`}
                        >
                          {pair.source_table}
                        </span>
                        <ArrowRight className="w-3 h-3 text-muted-foreground shrink-0" />
                        <span className="font-semibold text-foreground break-all">
                          {pair.target_table}
                        </span>
                      </div>

                    </div>

                    {isSelected && (
                      <Check className="w-4 h-4 text-primary shrink-0 mt-0.5" />
                    )}
                  </button>
                );
              })
            )}
          </div>

          {/* Dropdown Pagination Footer */}
          <div className="px-3.5 py-2 border-t border-border bg-muted flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
            <span className="font-mono">
              {filtered.length === 0
                ? "0 items"
                : `${page * DROPDOWN_PAGE_SIZE + 1}–${Math.min(
                    filtered.length,
                    (page + 1) * DROPDOWN_PAGE_SIZE
                  )} of ${filtered.length}`}
            </span>

            {totalPages > 1 && (
              <div className="inline-flex items-center gap-1">
                <button
                  type="button"
                  disabled={page === 0}
                  onClick={() => setPage((p) => Math.max(0, p - 1))}
                  className="p-1 rounded border border-border bg-background text-muted-foreground hover:bg-muted disabled:opacity-40"
                  aria-label="Previous page"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                </button>
                <span className="px-1.5 font-mono text-foreground">
                  {page + 1}/{totalPages}
                </span>
                <button
                  type="button"
                  disabled={page >= totalPages - 1}
                  onClick={() =>
                    setPage((p) => Math.min(totalPages - 1, p + 1))
                  }
                  className="p-1 rounded border border-border bg-background text-muted-foreground hover:bg-muted disabled:opacity-40"
                  aria-label="Next page"
                >
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// ═════════════════════════════════════════════════════════════
// Inlined TablePickerPanel (searchable, infinite-scroll)
// ═════════════════════════════════════════════════════════════
function TablePickerPanel({
  systemId,
  value,
  onChange,
  placeholder,
}: {
  systemId: string;
  value: string;
  onChange: (name: string) => void;
  placeholder?: string;
}) {
  const [searchInput, setSearchInput] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [tables, setTables] = useState<TableMeta[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pageRequest = useRef<AbortController | null>(null);

  useEffect(() => {
    const t = setTimeout(
      () => setSearchQuery(searchInput.trim()),
      PICKER_DEBOUNCE_MS
    );
    return () => clearTimeout(t);
  }, [searchInput]);

  const fetchPage = useCallback(
    async (q: string, pageOffset: number) => {
      if (!systemId) return;
      pageRequest.current?.abort();
      const request = new AbortController();
      pageRequest.current = request;
      setLoading(true);
      setError(null);
      try {
        const params = new URLSearchParams({
          q,
          offset: String(pageOffset),
          limit: String(PICKER_PAGE_SIZE),
        });
        const res = await authenticatedFetch(
          `${API_BASE}/systems/${encodeURIComponent(
            systemId
          )}/tables?${params.toString()}`,
          { headers: authHeaders(), signal: request.signal }
        );
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          throw new Error(
            typeof body?.detail === "string"
              ? body.detail
              : `Failed to load tables (${res.status})`
          );
        }
        const data = await res.json();
        const list: TableMeta[] = (data.tables || []).map((t: any) => ({
          name: t.name,
          row_count: t.row_count ?? 0,
          column_count: t.column_count ?? 0,
        }));
        if (request.signal.aborted) return;
        setTotal(Number(data.total ?? list.length));
        setOffset(pageOffset);
        setTables(list);
      } catch (e) {
        if (request.signal.aborted) return;
        setError(e instanceof Error ? e.message : "Failed to load tables.");
        setTables([]);
      } finally {
        if (!request.signal.aborted) setLoading(false);
      }
    },
    [systemId]
  );

  useEffect(() => {
    setTables([]);
    setOffset(0);
    void fetchPage(searchQuery, 0);
    return () => pageRequest.current?.abort();
  }, [searchQuery, fetchPage]);

  return (
    <div className="h-full flex flex-col rounded-lg border border-border bg-background overflow-hidden">
      <div className="p-2 border-b border-border shrink-0">
        <div className="flex items-center gap-2 h-8 px-2.5 rounded-md bg-background border border-border focus-within:border-primary transition-colors">
          <Search className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
          <input
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder={placeholder ?? "Search tables…"}
            className="flex-1 min-w-0 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
          />
          {searchInput && (
            <button
              type="button"
              onClick={() => setSearchInput("")}
              className="text-muted-foreground hover:text-foreground shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      <div
        className="flex-1 min-h-0 overflow-y-auto divide-y divide-border"
      >
        {tables.length === 0 && loading ? (
          <div className="flex items-center justify-center gap-2 px-3 py-10 text-xs text-muted-foreground">
            <LoaderCircle className="w-4 h-4 animate-spin text-primary" />
            Loading tables…
          </div>
        ) : error ? (
          <div className="px-3 py-6 text-center text-xs text-rose-600">
            {error}
          </div>
        ) : tables.length === 0 ? (
          <div className="px-3 py-8 text-center text-xs text-muted-foreground">
            {searchQuery
              ? `No tables match "${searchQuery}"`
              : "No tables registered for this system"}
          </div>
        ) : (
          <>
            {tables.map((t) => {
              const selected = t.name === value;
              return (
                <button
                  key={t.name}
                  type="button"
                  onClick={() => onChange(t.name)}
                  className={`w-full text-left px-3 py-2.5 flex items-start justify-between gap-2 transition ${
                    selected
                      ? "bg-muted border-l-2 border-l-primary"
                      : "hover:bg-muted"
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div
                      className={`font-mono text-xs break-all ${
                        selected
                          ? "text-foreground font-semibold"
                          : "text-foreground font-medium"
                      }`}
                    >
                      {t.name}
                    </div>
                    <div className="text-[10.5px] text-muted-foreground mt-0.5 tabular-nums">
                      {t.row_count.toLocaleString()} rows · {t.column_count}{" "}
                      cols
                    </div>
                  </div>
                  {selected && (
                    <Check className="w-3.5 h-3.5 shrink-0 mt-0.5 text-primary" />
                  )}
                </button>
              );
            })}
            {loading && (
              <div className="flex items-center justify-center gap-2 px-3 py-3 text-[11px] text-muted-foreground">
                <LoaderCircle className="w-3.5 h-3.5 animate-spin" />
                Loading more…
              </div>
            )}
          </>
        )}
      </div>

      <div className="px-3 py-1.5 border-t border-border bg-background flex items-center justify-between gap-2 text-[10.5px] text-muted-foreground shrink-0">
        <span>
          {tables.length ? `${offset + 1}–${offset + tables.length} of ${total}` : `${total} tables`}
        </span>
        <div className="flex gap-2">
          <button type="button" className="text-primary disabled:opacity-40" disabled={loading || offset === 0}
            onClick={() => void fetchPage(searchQuery, Math.max(0, offset - PICKER_PAGE_SIZE))}>Previous</button>
          <button type="button" className="text-primary disabled:opacity-40" disabled={loading || offset + tables.length >= total}
            onClick={() => void fetchPage(searchQuery, offset + tables.length)}>Next</button>
        </div>
        {value && (
          <button
            type="button"
            onClick={() => onChange("")}
            className="text-muted-foreground hover:text-rose-600 font-medium"
          >
            Clear
          </button>
        )}
      </div>
    </div>
  );
}

// ═════════════════════════════════════════════════════════════
// Inlined ManualPairAddModal
// ═════════════════════════════════════════════════════════════
function ManualPairAddModal({
  sourceSystemId,
  targetSystemId,
  onClose,
  onAdd,
  initialPair,
}: {
  sourceSystemId: string;
  targetSystemId: string;
  onClose: () => void;
  onAdd: (sourceTable: string, targetTable: string) => Promise<boolean>;
  initialPair?: TablePair;
}) {
  const [sourceTable, setSourceTable] = useState(initialPair?.source_table ?? "");
  const [targetTable, setTargetTable] = useState(initialPair?.target_table ?? "");
  const [error, setError] = useState<string | null>(null);
  const valid = !!sourceTable && !!targetTable;

  useEffect(() => {
    if (typeof document === "undefined") return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = prev;
      document.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  const [submitting, setSubmitting] = useState(false);
  const handleAdd = async () => {
    if (!valid || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      if (await onAdd(sourceTable, targetTable)) onClose();
      else setError("This pair already exists in the set.");
    } catch (error) {
      setError(error instanceof Error ? error.message : "Could not save the table pair.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/40 backdrop-blur-xs flex items-end sm:items-center justify-center p-0 sm:p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      role="dialog"
      aria-modal="true"
    >
      <div role="dialog" aria-modal="true" aria-labelledby="table-pair-editor-title" className="bg-background w-full sm:max-w-4xl rounded-t-2xl sm:rounded-xl border border-border shadow-xl flex flex-col h-[92dvh] sm:h-[82dvh] sm:max-h-[760px] overflow-hidden">
        <div className="flex items-start justify-between gap-3 px-5 py-4 border-b border-border bg-background shrink-0">
          <div>
            <h3 id="table-pair-editor-title" className="text-base font-semibold text-foreground">
              {initialPair ? "Edit table pair" : "Add table pair"}
            </h3>
            <p className="text-xs text-muted-foreground mt-0.5">
              Select a source table and target table from the connected systems.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted transition shrink-0"
            aria-label="Close"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-3 sm:p-5 lg:overflow-hidden">
          <div className="grid shrink-0 grid-cols-1 gap-3 lg:min-h-0 lg:flex-1 lg:shrink lg:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] lg:gap-4">
            <div className="min-h-0 flex flex-col">
              <div className="flex items-center justify-between mb-1.5 shrink-0">
                <span className="text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
                  Source table
                </span>
                {sourceTable && (
                  <span className="text-[10px] font-mono text-primary font-medium">
                    Selected
                  </span>
                )}
              </div>
              <div className="h-56 lg:h-auto lg:min-h-0 lg:flex-1">
                <TablePickerPanel
                  systemId={sourceSystemId}
                  value={sourceTable}
                  onChange={setSourceTable}
                  placeholder="Search source tables…"
                />
              </div>
            </div>

            <div className="hidden items-center justify-center lg:flex">
              <ArrowRight className="w-4 h-4 text-muted-foreground" />
            </div>

            <div className="min-h-0 flex flex-col">
              <div className="flex items-center justify-between mb-1.5 shrink-0">
                <span className="text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
                  Target table
                </span>
                {targetTable && (
                  <span className="text-[10px] font-mono text-primary font-medium">
                    Selected
                  </span>
                )}
              </div>
              <div className="h-56 lg:h-auto lg:min-h-0 lg:flex-1">
                <TablePickerPanel
                  systemId={targetSystemId}
                  value={targetTable}
                  onChange={setTargetTable}
                  placeholder="Search target tables…"
                />
              </div>
            </div>
          </div>

          {(valid || error) && (
            <div className="shrink-0 mt-3 space-y-2">
              {valid && (
                <div className="rounded-lg border border-border bg-muted px-3.5 py-2.5 flex items-center gap-2 flex-wrap">
                  <span className="font-mono text-xs font-semibold text-foreground break-all">
                    {sourceTable}
                  </span>
                  <ArrowRight className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
                  <span className="font-mono text-xs font-semibold text-foreground break-all">
                    {targetTable}
                  </span>
                </div>
              )}
              {error && (
                <div className="flex items-center gap-2 p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-700 text-xs">
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span>{error}</span>
                </div>
              )}
            </div>
          )}
        </div>

        <div className="px-5 py-3.5 border-t border-border bg-background flex items-center justify-end gap-2 shrink-0">
          <button
            type="button"
            onClick={onClose}
            className="h-9 px-3.5 rounded-lg border border-border bg-background text-xs font-medium text-muted-foreground hover:bg-muted transition"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={!valid || submitting}
            onClick={() => void handleAdd()}
            className="h-9 px-4 rounded-lg bg-primary hover:bg-[#0059b3] text-white text-xs font-medium disabled:opacity-40 disabled:cursor-not-allowed transition inline-flex items-center gap-1.5"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>{initialPair ? "Save pair" : "Add pair"}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
