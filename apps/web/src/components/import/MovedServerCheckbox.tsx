import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';

/** Asked when a history names another server than the one it is imported into. */
export function MovedServerCheckbox({
  checked,
  onChange,
  disabled,
  help,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled: boolean;
  help: string;
}) {
  const { t } = useTranslation('settings');
  const id = useId();

  return (
    <div className="flex items-start space-x-3">
      <Checkbox
        id={id}
        checked={checked}
        onCheckedChange={(next) => onChange(next === true)}
        disabled={disabled}
        aria-describedby={`${id}-help`}
      />
      <div className="space-y-1">
        <Label
          htmlFor={id}
          className="cursor-pointer text-sm font-normal max-md:relative max-md:after:absolute max-md:after:inset-x-0 max-md:after:-inset-y-3.5"
        >
          {t('import.movedServer.label')}
        </Label>
        <p id={`${id}-help`} className="text-muted-foreground text-xs">
          {help}
        </p>
      </div>
    </div>
  );
}
