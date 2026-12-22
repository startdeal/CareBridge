import { PRIORITIES, PRIORITY_HELP, PRIORITY_LABEL, type Priority } from '@sscc/shared';
import { cx, PriorityIcon } from '../ui.tsx';

export function PrioritySwitch({ value, onChange, disabled, id }: { value: Priority; onChange: (p: Priority) => void; disabled?: boolean; id?: string }) {
  return (
    <div id={id} role="radiogroup" aria-label="Priority" className="grid grid-cols-2 gap-px overflow-hidden rounded-md border border-(--control) bg-line min-[420px]:grid-cols-4 xl:[aside_&]:grid-cols-2">
      {PRIORITIES.map((p) => (
        <button key={p} type="button" role="radio" aria-checked={p === value} disabled={disabled} title={PRIORITY_HELP[p]} onClick={() => p !== value && onChange(p)}
          className={cx('flex h-[35px] items-center justify-center gap-2 text-sm focus-visible:z-1 focus-visible:outline-offset-[-2px] pointer-coarse:h-11', p !== value ? 'bg-surface text-muted hover:bg-hover hover:text-ink' : p === 'URGENT' ? 'bg-[color-mix(in_srgb,var(--urgent)_12%,var(--surface))] font-medium text-urgent-text' : 'bg-accent-soft font-medium text-accent')}>
          <PriorityIcon p={p} color={p === value ? 'currentColor' : 'var(--faint)'} />{PRIORITY_LABEL[p]}
        </button>
      ))}
    </div>
  );
}
