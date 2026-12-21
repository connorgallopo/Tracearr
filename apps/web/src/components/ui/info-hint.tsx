import { Info } from 'lucide-react';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';

interface InfoHintProps {
  /** What the tooltip says */
  text: string;
  /** The button's accessible name */
  label: string;
}

/** An info icon that shows `text` in a tooltip on hover and on keyboard focus. */
export function InfoHint({ text, label }: InfoHintProps) {
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            aria-label={label}
            className="text-muted-foreground focus-visible:ring-ring/(--ring-alpha) inline-flex cursor-help items-center rounded-sm outline-none focus-visible:ring-[3px]"
          >
            <Info className="h-3 w-3" />
          </button>
        </TooltipTrigger>
        <TooltipContent side="top" className="max-w-[250px]">
          <p className="text-xs">{text}</p>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
