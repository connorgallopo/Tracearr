import {
  formatMediaTech,
  joinListParam,
  type DeviceChange,
  type DeviceFormatPlays,
  type FormatDevice,
  type PlaybackDevice,
} from '@tracearr/shared';

/** Under this many plays a device and format say too little to be graded. */
const MIN_CELL_PLAYS = 5;

/** One device type, and one video format by the name its column has. */
export interface PickedCell {
  device: string;
  codec: string;
}

/** A cell with the stored codecs its name stands for, which the server and History go by. */
export interface DeviceCell extends PickedCell {
  rawCodecs: string[];
}

export type CellPlays = Pick<DeviceFormatPlays, 'plays' | 'videoTranscoded' | 'audioOnly'>;

export interface MatrixCell extends CellPlays {
  directPct: number;
  rawCodecs: string[];
}

export interface DeviceMatrixData {
  codecs: string[];
  devices: { device: string; codecs: Record<string, MatrixCell> }[];
}

const byPlays = (totals: Map<string, number>) =>
  [...totals].sort(([, a], [, b]) => b - a).map(([name]) => name);

/** The share of plays whose video was not transcoded; 100 and 0 only when that holds for all. */
function directShare(plays: number, videoTranscoded: number): number {
  if (videoTranscoded === 0) return 100;
  if (videoTranscoded === plays) return 0;
  return Math.min(99, Math.max(1, Math.round((100 * (plays - videoTranscoded)) / plays)));
}

const sumOf = (rows: DeviceFormatPlays[], field: keyof CellPlays) =>
  rows.reduce((sum, row) => sum + row[field], 0);

/**
 * Rows and columns by the plays of the cells they show, the most first. Stored codecs of one name,
 * such as VC1 and WMV3, are one column.
 */
export function deviceMatrixOf(rows: DeviceFormatPlays[]): DeviceMatrixData {
  const cellsOf = new Map<string, DeviceMatrixData['devices'][number]['codecs']>();
  const devicePlays = new Map<string, number>();
  const codecPlays = new Map<string, number>();
  const byCell = new Map<string, { platform: string; codec: string; same: DeviceFormatPlays[] }>();
  for (const row of rows) {
    const { platform } = row;
    const codec = formatMediaTech(row.codec);
    const key = JSON.stringify([platform, codec]);
    const entry = byCell.get(key) ?? { platform, codec, same: [] };
    entry.same.push(row);
    byCell.set(key, entry);
  }
  for (const { platform, codec, same } of byCell.values()) {
    const plays = sumOf(same, 'plays');
    if (plays < MIN_CELL_PLAYS) continue;
    const videoTranscoded = sumOf(same, 'videoTranscoded');
    const cells = cellsOf.get(platform) ?? {};
    cells[codec] = {
      plays,
      videoTranscoded,
      audioOnly: sumOf(same, 'audioOnly'),
      directPct: directShare(plays, videoTranscoded),
      rawCodecs: same.map((row) => row.codec).sort(),
    };
    cellsOf.set(platform, cells);
    devicePlays.set(platform, (devicePlays.get(platform) ?? 0) + plays);
    codecPlays.set(codec, (codecPlays.get(codec) ?? 0) + plays);
  }
  return {
    codecs: byPlays(codecPlays),
    devices: byPlays(devicePlays).map((device) => ({ device, codecs: cellsOf.get(device) ?? {} })),
  };
}

/** The kind that covers at least half of the transcoded plays, never 'unknown'. */
export function mainChange(changes: DeviceChange[], transcoded: number): DeviceChange | null {
  const [largest] = changes
    .filter(({ kind }) => kind !== 'unknown')
    .sort((a, b) => b.plays - a.plays);
  return largest && largest.plays * 2 >= transcoded ? largest : null;
}

/** The changes of several devices added up, the most plays first. */
export function changesOf(devices: FormatDevice[]): DeviceChange[] {
  const totals = new Map<string, DeviceChange>();
  for (const change of devices.flatMap((device) => device.changes)) {
    const key =
      change.kind === 'resolution' ? `${change.kind} ${change.from} ${change.to}` : change.kind;
    totals.set(key, { ...change, plays: change.plays + (totals.get(key)?.plays ?? 0) });
  }
  return [...totals.values()].sort((a, b) => b.plays - a.plays);
}

/** A list row's identity: two people can share one device. */
export function deviceRowId({ person, deviceKey }: PlaybackDevice): string {
  return `${person.userId} ${deviceKey}`;
}

/**
 * History with the transcoded plays this page counts for the device, in a cell or in all. A
 * rolling range (7 days, 30 days, 1 year) counts back from the moment History opens, so plays at
 * either end can differ. History goes by the stored decision, so it can also list imported
 * transcodes that do not say whether it was the video, which this page counts for no device.
 */
export function devicePlaysHref(
  { person, deviceKey }: PlaybackDevice,
  cell: DeviceCell | null
): string {
  const params = new URLSearchParams({
    userIds: person.serverUserIds.join(','),
    devices: joinListParam([deviceKey]),
    ...(cell && {
      platforms: joinListParam([cell.device]),
      formats: joinListParam(cell.rawCodecs),
    }),
    transcodeDecisions: 'transcode',
    minLength: '2m',
  });
  return `/history?${params.toString()}`;
}

/**
 * What tells a device apart from the same person's others, by deviceRowId: its app, else its name,
 * else the last day it transcoded. Outside a cell a row shows the app, so only devices with the
 * same one need telling apart.
 */
export function deviceHints(
  devices: PlaybackDevice[],
  inCell: boolean
): Map<string, { name: string } | { lastTranscodedAt: string }> {
  const hints = new Map<string, { name: string } | { lastTranscodedAt: string }>();
  for (const device of devices) {
    const { person, product, lastTranscodedAt } = device;
    const others = devices.filter(
      (other) =>
        other !== device &&
        other.person.userId === person.userId &&
        (inCell || other.product === product)
    );
    if (others.length === 0) continue;
    const ownValue = (field: 'product' | 'deviceName') =>
      others.every((other) => other[field] !== device[field]) ? device[field] : null;
    const name = ownValue('product') ?? ownValue('deviceName');
    hints.set(deviceRowId(device), name ? { name } : { lastTranscodedAt });
  }
  return hints;
}
