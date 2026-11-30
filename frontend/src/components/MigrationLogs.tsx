import { useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, RefreshCw } from 'lucide-react';
import { CustomSelect } from '@/components/CustomSelect';
import { WorkspaceLoading } from '@/components/WorkspaceLoading';
import { migrationsApi, type MigrationLogLevel, type MigrationLogPage } from '@/lib/migrations-api';

const PAGE_SIZE = 25;
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
const levelClasses: Record<MigrationLogLevel, string> = {
  INFO: 'text-primary', WARNING: 'text-amber-700 dark:text-amber-400', ERROR: 'text-destructive',
};

export function MigrationLogs({ runId, live }: { runId: string; live: boolean }) {
  const [level, setLevel] = useState<MigrationLogLevel | ''>('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [data, setData] = useState<MigrationLogPage>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let current = true;
    let pending = false;
    const load = async () => {
      if (pending) return;
      pending = true;
      try {
        const result = await migrationsApi.logs(runId, { level, search, page, size: PAGE_SIZE });
        if (current) { setData(result); setError(''); }
      } catch (err) {
        if (current) setError(err instanceof Error ? err.message : 'Could not load migration logs.');
      } finally {
        pending = false;
      }
    };
    const initial = window.setTimeout(() => void load(), 200);
    const poll = live && page === 1 ? window.setInterval(() => void load(), 4000) : undefined;
    return () => { current = false; window.clearTimeout(initial); if (poll) window.clearInterval(poll); };
  }, [runId, page, level, search, revision, live]);

  return (
    <section className="space-y-4 rounded-lg bg-card p-4 shadow-sm sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div><h2 className="text-lg font-semibold">Event timeline</h2><p className="text-sm text-muted-foreground">{live && page === 1 ? 'Live updates every 4 seconds' : 'Newest events first'}</p></div>
        <button type="button" className="studio-utility" onClick={() => setRevision(value => value + 1)}><RefreshCw size={14} /> Refresh</button>
      </div>
      <div className="grid gap-3 sm:grid-cols-[1fr_12rem]">
        <input aria-label="Search logs" maxLength={150} value={search} onChange={event => { setPage(1); setSearch(event.target.value); }} placeholder="Search messages, tables, or phases" className="h-10 rounded-md bg-background px-3 text-sm shadow-sm outline-none focus-visible:ring-2 focus-visible:ring-primary" />
        <CustomSelect label="Log level" value={level || 'all'} onChange={value => { setPage(1); setLevel(value === 'all' ? '' : value as MigrationLogLevel); }} options={[
          { value: 'all', label: 'All levels' }, { value: 'INFO', label: 'Info' }, { value: 'WARNING', label: 'Warning' }, { value: 'ERROR', label: 'Error' },
        ]} />
      </div>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {!data && !error && <WorkspaceLoading label="Loading migration logs…" />}
      {data && <>
        {!!data.dropped && <p className="text-xs text-muted-foreground">{data.dropped.toLocaleString()} older events have expired from this log.</p>}
        <div className="overflow-x-auto">
          <table className="w-full min-w-[42rem] text-left text-sm">
            <thead className="text-xs text-muted-foreground"><tr>{['Time', 'Level', 'Phase', 'Table', 'Event'].map(label => <th key={label} scope="col" className="p-2 font-medium">{label}</th>)}</tr></thead>
            <tbody className="divide-y divide-border">
              {!data.items.length && <tr><td colSpan={5} className="p-4 text-muted-foreground">No events match these filters.</td></tr>}
              {data.items.map(entry => <tr key={entry.log_id}>
                <td className="whitespace-nowrap p-2 text-xs text-muted-foreground">{dateFormat.format(entry.timestamp * 1000)}</td>
                <td className={`p-2 text-xs font-semibold ${levelClasses[entry.level]}`}>{entry.level}</td>
                <td className="p-2 text-xs">{entry.phase.replaceAll('_', ' ')}</td>
                <td className="max-w-40 break-words p-2 text-xs">{entry.table || '—'}</td>
                <td className="min-w-44 break-words p-2">{entry.message}</td>
              </tr>)}
            </tbody>
          </table>
        </div>
        <footer className="studio-project-pagination">
          <span>{data.total ? `${(page - 1) * PAGE_SIZE + 1}–${Math.min(page * PAGE_SIZE, data.total)} of ${data.total}` : '0 events'}</span>
          <button type="button" className="studio-utility" aria-label="Previous page" disabled={page === 1} onClick={() => setPage(page - 1)}><ChevronLeft size={16} /></button>
          <button type="button" className="studio-utility" aria-label="Next page" disabled={page * PAGE_SIZE >= data.total} onClick={() => setPage(page + 1)}><ChevronRight size={16} /></button>
        </footer>
      </>}
    </section>
  );
}
