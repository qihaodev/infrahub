import * as Select from '@radix-ui/react-select';
import { Check, ChevronDown, ChevronUp } from 'lucide-react';
import { useId } from 'react';

type ScopeSelectProps = {
  label: string;
  hideLabel?: boolean;
  allLabel?: string;
  options: readonly string[];
  value: string;
  placeholder?: string;
  disabled?: boolean;
  onValueChange: (value: string) => void;
};

// Keep an empty selection distinct from '*' so an invalidated plan never defaults to all hosts.
export function ScopeSelect({
  label,
  hideLabel,
  allLabel,
  options,
  value,
  placeholder,
  disabled,
  onValueChange,
}: ScopeSelectProps) {
  const id = useId();
  return (
    <Select.Root value={value} onValueChange={onValueChange} disabled={disabled}>
      <label htmlFor={id} className={hideLabel ? 'sr-only' : 'mb-2 block'}>
        {label}
      </label>
      <Select.Trigger
        id={id}
        className="field w-full justify-between gap-3 text-left text-foreground transition-colors hover:border-secondary/60 disabled:cursor-not-allowed disabled:opacity-50 data-[placeholder]:text-secondary data-[state=open]:border-accent"
      >
        <span className="truncate">
          <Select.Value placeholder={placeholder} />
        </span>
        <Select.Icon asChild>
          <ChevronDown className="size-4 shrink-0 text-secondary" />
        </Select.Icon>
      </Select.Trigger>
      <Select.Portal>
        <Select.Content
          position="popper"
          align="start"
          sideOffset={6}
          collisionPadding={12}
          aria-label={label}
          className="z-30 flex max-h-[min(20rem,var(--radix-select-content-available-height))] w-[var(--radix-select-trigger-width)] min-w-40 flex-col overflow-hidden rounded-lg border bg-card text-[13px] shadow-md"
        >
          <Select.ScrollUpButton className="grid h-6 shrink-0 place-items-center text-secondary">
            <ChevronUp className="size-4" />
          </Select.ScrollUpButton>
          <Select.Viewport className="p-1">
            {(allLabel ? ['*', ...options] : options).map((option) => (
              <Select.Item
                key={option}
                value={option}
                className="relative flex min-h-9 cursor-pointer items-center rounded-md py-2 pr-8 pl-2.5 outline-none select-none data-[highlighted]:bg-muted data-[state=checked]:font-medium data-[state=checked]:text-accent"
              >
                <Select.ItemText>{option === '*' ? allLabel : option}</Select.ItemText>
                <Select.ItemIndicator className="absolute right-2.5">
                  <Check className="size-4" />
                </Select.ItemIndicator>
              </Select.Item>
            ))}
          </Select.Viewport>
          <Select.ScrollDownButton className="grid h-6 shrink-0 place-items-center text-secondary">
            <ChevronDown className="size-4" />
          </Select.ScrollDownButton>
        </Select.Content>
      </Select.Portal>
    </Select.Root>
  );
}
