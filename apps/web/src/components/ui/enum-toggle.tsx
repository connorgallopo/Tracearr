import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';

interface EnumToggleProps<T extends string> {
  value: T;
  onChange: (value: T) => void;
  options: readonly T[];
  labelOf: (option: T) => string;
  ariaLabel: string;
  className?: string;
}

/** Picks one of a fixed set of options; clicking the option already picked keeps it picked. */
export function EnumToggle<T extends string>({
  value,
  onChange,
  options,
  labelOf,
  ariaLabel,
  className,
}: EnumToggleProps<T>) {
  return (
    <ToggleGroup
      type="single"
      value={value}
      onValueChange={(next) => {
        const picked = options.find((option) => option === next);
        if (picked) onChange(picked);
      }}
      variant="outline"
      aria-label={ariaLabel}
      className={className}
    >
      {options.map((option) => (
        <ToggleGroupItem key={option} value={option}>
          {labelOf(option)}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}
