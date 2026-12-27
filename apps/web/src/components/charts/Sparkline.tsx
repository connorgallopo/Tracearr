import { cn } from '@/lib/utils';

interface SparklineProps {
  /** The line breaks at a null. */
  values: (number | null)[];
  /** Where each value sits along the width, 0 to 1. Evenly spaced without it. */
  xs?: number[];
  /** Top of the scale, for lines that share one. The largest value without it. */
  max?: number;
  /** Scales from the lowest value to the highest instead of from zero, to show a slow change. */
  fit?: boolean;
  /** Where the line is expected to be `steps` values after the last one, drawn dashed. */
  forecast?: { value: number; steps: number };
  width?: number;
  height?: number;
  className?: string;
}

const PAD = 1.5;
/** The least a fitted scale covers, as a part of the largest value. */
const LEAST_SPREAD = 0.02;

export function Sparkline({
  values,
  xs,
  max,
  fit = false,
  forecast,
  width = 80,
  height = 24,
  className,
}: SparklineProps) {
  const known = [...values, forecast?.value ?? null].filter((value) => value !== null);
  const top = max ?? Math.max(...known, 0);
  if (top === 0) return null;
  const lowest = Math.min(...known);
  // A change of next to nothing stays a nearly flat line
  const spread = fit ? Math.max(top - lowest, top * LEAST_SPREAD) : top;
  const bottom = fit ? (top + lowest - spread) / 2 : 0;

  const lastIndex = values.length - 1;
  const steps = lastIndex + (forecast?.steps ?? 0);
  const point = (value: number, index: number) => {
    const x = (xs?.[index] ?? (steps > 0 ? index / steps : 0)) * width;
    const y = height - PAD - ((value - bottom) / spread) * (height - 2 * PAD);
    return `${+x.toFixed(2)},${+y.toFixed(2)}`;
  };

  const lines: string[][] = [[]];
  values.forEach((value, index) => {
    if (value === null) lines.push([]);
    else lines[lines.length - 1]?.push(point(value, index));
  });

  return (
    <svg
      aria-hidden="true"
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      className={cn('text-primary shrink-0', className)}
    >
      {max !== undefined && (
        <path
          d={`M0 ${height - PAD}H${width}`}
          stroke="oklch(var(--border))"
          vectorEffect="non-scaling-stroke"
        />
      )}
      {lines
        .filter((line) => line.length > 0)
        .map((line) => (
          <polyline
            key={line[0]}
            // The round ends of a line from a point to itself draw a dot
            points={(line.length === 1 ? [...line, ...line] : line).join(' ')}
            fill="none"
            stroke="currentColor"
            strokeWidth={1.5}
            vectorEffect="non-scaling-stroke"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        ))}
      {forecast && (
        <polyline
          points={`${point(values[lastIndex] ?? 0, lastIndex)} ${point(forecast.value, steps)}`}
          fill="none"
          stroke="oklch(var(--chart-2))"
          strokeWidth={1.5}
          vectorEffect="non-scaling-stroke"
          strokeDasharray="4 3"
        />
      )}
    </svg>
  );
}
