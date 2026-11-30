import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select'

export interface SelectOption {
  value: string
  label: string
  hint?: string
}

export function CustomSelect({
  value,
  defaultValue,
  onChange,
  options,
  placeholder = 'Select an option',
  disabled = false,
  id,
  name,
  label,
}: {
  value?: string
  defaultValue?: string
  onChange?: (value: string) => void
  options: readonly (string | SelectOption)[]
  placeholder?: string
  disabled?: boolean
  id?: string
  name?: string
  label?: string
}) {
  const items: SelectOption[] = options.map((option) => typeof option === 'string' ? { value: option, label: option } : option)
  return (
    <Select
      value={value === '' ? null : value}
      defaultValue={defaultValue}
      disabled={disabled}
      name={name}
      items={items}
      onValueChange={(next) => { if (next !== null) onChange?.(next) }}
    >
      <SelectTrigger id={id} aria-label={label} className="studio-select-trigger">
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent align="start" alignItemWithTrigger={false} className="studio-select-menu">
        {items.map((item) => (
          <SelectItem key={item.value} value={item.value} label={item.label}>
            <span className="min-w-0 overflow-hidden">
              <span className="block truncate">{item.label}</span>
              {item.hint && <span className="block truncate text-xs text-muted-foreground">{item.hint}</span>}
            </span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
