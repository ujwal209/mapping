import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Check, ChevronDown, Search, X } from 'lucide-react'

export interface ColumnOption {
  name: string
  datatype?: string
}

interface Props {
  value: string | null
  onChange: (name: string | null) => void
  options: ColumnOption[]
  placeholder?: string
  disabled?: boolean
  /** When true, the picker is read-only (renders the value as plain text). */
  readOnly?: boolean
  /** Optional title shown in the popover header. */
  title?: string
}

export function ColumnPicker({
  value,
  onChange,
  options,
  placeholder = 'Select source column…',
  disabled = false,
  readOnly = false,
}: Props) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [activeIdx, setActiveIdx] = useState(0)
  const rootRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  // Filter options by search query
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return options
    return options.filter(
      (o) =>
        o.name.toLowerCase().includes(q) ||
        (o.datatype || '').toLowerCase().includes(q)
    )
  }, [options, query])
  const pageSize = 25
  const start = Math.floor(Math.max(0, activeIdx) / pageSize) * pageSize
  const visibleOptions = filtered.slice(start, start + pageSize)

  // Close on outside click
  useEffect(() => {
    if (!open) return
    const onDoc = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [open])

  // Focus search on open + reset active index
  useEffect(() => {
    if (open) {
      setQuery('')
      setActiveIdx(0)
      setTimeout(() => inputRef.current?.focus(), 20)
    }
  }, [open])

  // Clamp active index when filter changes
  useEffect(() => {
    if (activeIdx >= filtered.length) setActiveIdx(0)
  }, [filtered.length, activeIdx])

  // Scroll active into view
  useEffect(() => {
    if (!open) return
    const el = listRef.current?.querySelector(
      `[data-opt-idx="${activeIdx}"]`
    ) as HTMLElement | null
    el?.scrollIntoView({ block: 'nearest' })
  }, [activeIdx, open])

  if (readOnly) {
    return (
      <span className="font-mono text-[11.5px] text-foreground">
        {value ? (
          value
        ) : (
          <span className="text-muted-foreground italic">—</span>
        )}
      </span>
    )
  }

  const selected = options.find((o) => o.name === value)

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActiveIdx((i) => Math.max(0, Math.min(filtered.length - 1, i + 1)))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActiveIdx((i) => Math.max(0, i - 1))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const opt = filtered[activeIdx]
      if (opt) {
        onChange(opt.name)
        setOpen(false)
      }
    } else if (e.key === 'Escape') {
      setOpen(false)
    }
  }

  return (
    <div ref={rootRef} className="relative w-full">
      {/* Trigger */}
      <button
        type="button"
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
        className={`w-full h-8 px-2 rounded-lg border text-left flex items-center justify-between gap-1 transition ${
          disabled
            ? 'opacity-50 cursor-not-allowed bg-muted border-border'
            : 'bg-background border-border hover:border-border focus:outline-none focus:border-primary'
        }`}
      >
        <span className="min-w-0 flex-1 truncate">
          {selected ? (
            <span className="flex items-center gap-1.5">
              <span className="font-mono text-[11px] font-medium text-foreground truncate">
                {selected.name}
              </span>
              {selected.datatype && (
                <span className="text-[9px] font-mono text-muted-foreground shrink-0">
                  {selected.datatype}
                </span>
              )}
            </span>
          ) : (
            <span className="text-[11px] text-muted-foreground italic">
              {placeholder}
            </span>
          )}
        </span>
        <span className="flex items-center gap-0.5 shrink-0">
          {selected && !disabled && (
            <span
              role="button"
              tabIndex={0}
              onClick={(e) => {
                e.stopPropagation()
                onChange(null)
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  e.stopPropagation()
                  onChange(null)
                }
              }}
              className="p-0.5 rounded hover:bg-muted text-muted-foreground hover:text-foreground"
              title="Clear"
            >
              <X className="w-2.5 h-2.5" />
            </span>
          )}
          <ChevronDown className="w-3 h-3 text-muted-foreground" />
        </span>
      </button>

      {/* Popover */}
      {open && (
        <div className="absolute z-40 left-0 right-0 mt-1 bg-background border border-border rounded-xl shadow-xl overflow-hidden flex flex-col min-w-[260px] max-w-[340px]">
          {/* Search */}
          <div className="flex items-center gap-1.5 px-2.5 py-1.5 border-b border-border shrink-0">
            <Search className="w-3 h-3 text-muted-foreground shrink-0" />
            <input
              ref={inputRef}
              value={query}
              onChange={(e) => { setActiveIdx(0); setQuery(e.target.value) }}
              onKeyDown={handleKeyDown}
              placeholder="Search columns…"
              className="flex-1 text-[11px] bg-transparent outline-none text-foreground placeholder:text-muted-foreground"
            />
            {query && (
              <button
                onClick={() => setQuery('')}
                className="text-muted-foreground hover:text-foreground text-[10px]"
                type="button"
              >
                Clear
              </button>
            )}
          </div>

          {/* Options */}
          <div
            ref={listRef}
            className="overflow-y-auto max-h-56 divide-y divide-border"
            role="listbox"
          >
            {/* Clear option */}
            <button
              type="button"
              onClick={() => {
                onChange(null)
                setOpen(false)
              }}
              className={`w-full text-left px-2.5 py-1.5 flex items-center gap-2 text-[11px] italic ${
                !value
                  ? 'bg-muted text-muted-foreground'
                  : 'text-muted-foreground hover:bg-muted'
              }`}
            >
              <span className="flex-1">— Unmatched —</span>
              {!value && (
                <Check className="w-3 h-3 text-foreground shrink-0" />
              )}
            </button>

            {filtered.length === 0 ? (
              <div className="px-3 py-4 text-center text-[11px] text-muted-foreground">
                No columns match &ldquo;{query}&rdquo;
              </div>
            ) : (
              visibleOptions.map((opt, position) => {
                const i = start + position
                const isSel = opt.name === value
                const isActive = i === activeIdx
                return (
                  <button
                    key={opt.name}
                    type="button"
                    data-opt-idx={i}
                    onMouseEnter={() => setActiveIdx(i)}
                    onClick={() => {
                      onChange(opt.name)
                      setOpen(false)
                    }}
                    className={`w-full text-left px-2.5 py-1.5 flex items-center gap-2 text-[11px] transition ${
                      isActive ? 'bg-muted' : 'hover:bg-muted'
                    }`}
                  >
                    <span className="flex-1 min-w-0 flex items-center gap-1.5">
                      <span
                        className={`font-mono truncate ${
                          isSel
                            ? 'font-semibold text-foreground'
                            : 'text-foreground'
                        }`}
                      >
                        {opt.name}
                      </span>
                      {opt.datatype && (
                        <span className="text-[9px] font-mono text-muted-foreground shrink-0">
                          {opt.datatype}
                        </span>
                      )}
                    </span>
                    {isSel && (
                      <Check className="w-3 h-3 text-primary shrink-0" />
                    )}
                  </button>
                )
              })
            )}
          </div>
          {filtered.length > pageSize && <div className="flex flex-wrap items-center justify-between gap-2 px-2 py-2 text-xs">
            <span className="text-muted-foreground">{start + 1}–{Math.min(start + pageSize, filtered.length)} of {filtered.length}</span>
            <div className="flex gap-2">
              <button type="button" className="text-primary disabled:opacity-40" disabled={!start} onClick={() => setActiveIdx(start - pageSize)}>Previous</button>
              <button type="button" className="text-primary disabled:opacity-40" disabled={start + pageSize >= filtered.length} onClick={() => setActiveIdx(start + pageSize)}>Next</button>
            </div>
          </div>}
        </div>
      )}
    </div>
  )
}
