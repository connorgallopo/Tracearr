/**
 * Reads Jellystat 2 backups (.bac): one SQLite file with the plays of every server Jellystat
 * watched. Other columns and tables hold addresses, keys and password hashes and are never read.
 */

import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { jellystatPlaybackActivitySchema } from '@tracearr/shared';
import { createPause } from '../../lib/eventLoopPause.js';
import { isNearPluginPlay } from './jellystatActivity.js';
import { JellystatFileError } from './jellystatFile.js';
import { matchPlays, type MatchablePlay } from './playMatching.js';
import { nonNegativeSeconds } from './runtimeBound.js';
import { accountIdKey } from './userMapping.js';

// Rows looked through at a time for the plays of one server, which can be few and far apart
const PAGE_ROWS = 1000;

/** The id of a plugin row in a version 1 backup */
export const ROWID_PATTERN = /^\d+$/;

/** The id Jellystat 2 gives the row the Playback Reporting plugin of a server has under a rowid */
export function jellystatPluginRowId(serverId: string, rowid: string): string {
  const bytes = createHash('sha1')
    .update(`jellystat:playback-reporting:${serverId}:${rowid}`)
    .digest();
  bytes.writeUInt8((bytes.readUInt8(6) & 0x0f) | 0x50, 6);
  bytes.writeUInt8((bytes.readUInt8(8) & 0x3f) | 0x80, 8);
  return bytes.toString('hex', 0, 16).replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-');
}

/** SQLite keeps no column to its type, so a row of a damaged or odd file can hold anything */
type Row<Column extends string> = Record<Column, unknown>;

type KeyColumn =
  | 'Id'
  | 'ServerId'
  | 'Name'
  | 'SeriesName'
  | 'UserId'
  | 'ItemId'
  | 'SeriesId'
  | 'SeasonId'
  | 'Duration'
  | 'Imported'
  | 'DateCreated';
type ActivityColumn =
  | KeyColumn
  | 'UserName'
  | 'Client'
  | 'Device'
  | 'DeviceId'
  | 'PlayMethod'
  | 'MediaStreams'
  | 'TranscodingInfo'
  | 'Container'
  | 'IpAddress'
  | 'RuntimeTicks';

// A larger number stops the read of every row after it
const safeInteger = (column: string) =>
  `CASE WHEN ${column} BETWEEN ${Number.MIN_SAFE_INTEGER} AND ${Number.MAX_SAFE_INTEGER} THEN ${column} END AS ${column}`;

const KEY_COLUMNS = `Id, ServerId, Name, SeriesName, UserId, ItemId, SeriesId, SeasonId, ${safeInteger('Duration')},
  ${safeInteger('Imported')}, DateCreated`;
const ACTIVITY_COLUMNS = `${KEY_COLUMNS}, UserName, Client, Device, DeviceId,
  PlayMethod, MediaStreams, TranscodingInfo, Container, IpAddress, ${safeInteger('RuntimeTicks')}`;

/**
 * Runs a read of the file in slices. The read yields undefined where it has nothing to give, so
 * a long stretch of rows it leaves out is sliced too. SQLite's own errors name no contents.
 */
async function* readFrom<T extends object>(
  path: string,
  read: (db: DatabaseSync) => Iterable<T | undefined>
): AsyncGenerator<T> {
  let db: DatabaseSync | undefined;
  try {
    // Without immutable, SQLite writes a -shm and a -wal file beside a backup in WAL mode
    const url = pathToFileURL(path);
    url.searchParams.set('immutable', '1');
    db = new DatabaseSync(url, { readOnly: true });
    // A view of that name could be a query that never ends
    const tables = db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('Activity', 'Servers')`
      )
      .all();
    if (tables.length < 2) throw new JellystatFileError('notJellystat', 'Not a Jellystat backup');

    const pause = createPause();
    for (const row of read(db)) {
      if (row) yield row;
      const turn = pause();
      if (turn) await turn;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ERR_SQLITE_ERROR') throw error;
    throw new JellystatFileError('unreadable', 'The Jellystat backup is damaged or incomplete');
  } finally {
    db?.close();
  }
}

const isPluginRow = ({ Imported }: Row<'Imported'>) => Imported === 1;

/** The date as written, null when it says none: Jellystat 2 gives an unreadable plugin date 1970-01-01 */
function dateOf(row: Row<'Imported' | 'DateCreated'>): string | null {
  const { DateCreated } = row;
  if (typeof DateCreated !== 'string') return null;
  if (isPluginRow(row) && DateCreated.startsWith('1970-01-01')) return null;
  return `${DateCreated.replace(' ', 'T')}Z`;
}

function parseJson(text: unknown): unknown {
  if (typeof text !== 'string') return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** The item played. Old plugin rows of Jellystat 1 carry the season id on the end of the episode's. */
function playedItemId({ ItemId, SeriesId, SeasonId }: Row<'ItemId' | 'SeriesId' | 'SeasonId'>) {
  return SeriesId && SeasonId && ItemId === `${SeriesId}${SeasonId}` ? SeriesId : ItemId;
}

/** Jellystat 2 stores what the server sent, an empty text included */
function playMethodOf({ PlayMethod }: Row<'PlayMethod'>): unknown {
  const isKnown = jellystatPlaybackActivitySchema.shape.PlayMethod.safeParse(PlayMethod).success;
  return isKnown ? (PlayMethod ?? 'Unknown') : 'Unknown';
}

/**
 * A row in the shape of a version 1 backup, with the runtime. An episode has its own id in
 * NowPlayingItemId too, as the newer plugin rows of version 1 do: with the show's id there, and
 * no episodes table in the file, it would be keyed on the show.
 */
function toV1Activity(row: Row<ActivityColumn>): Record<string, unknown> {
  const itemId = playedItemId(row);
  return {
    Id: row.Id,
    ServerId: row.ServerId,
    UserId: row.UserId,
    UserName: row.UserName,
    Client: row.Client,
    DeviceName: row.Device,
    DeviceId: row.DeviceId,
    NowPlayingItemId: itemId,
    NowPlayingItemName: row.Name,
    SeriesName: row.SeriesName,
    SeasonId: row.SeasonId,
    EpisodeId: row.SeriesId || row.SeriesName ? itemId : null,
    PlaybackDuration: row.Duration,
    ActivityDateInserted: dateOf(row),
    PlayMethod: playMethodOf(row),
    MediaStreams: parseJson(row.MediaStreams),
    TranscodingInfo: parseJson(row.TranscodingInfo),
    OriginalContainer: row.Container,
    RemoteEndPoint: row.IpAddress,
    RuntimeTicks: row.RuntimeTicks,
    imported: isPluginRow(row),
  };
}

export interface JellystatV2Server {
  id: string;
  name: string;
  /** The plays an import can use */
  plays: number;
  /** Plugin rows of plays Jellystat recorded itself; its plugin sync takes them regardless */
  recordedTwice: number;
  /**
   * Plugin rows the file has under both ids. A version 1 backup restored into Jellystat 2 keeps
   * them under their rowids, and the plugin sync of Jellystat 2 then adds them again.
   */
  storedTwice: number;
}

export interface JellystatV2Scan {
  servers: JellystatV2Server[];
  /** The ids of the plugin rows counted in recordedTwice and storedTwice */
  leftOut: ReadonlySet<string>;
}

interface ScannedPlay extends MatchablePlay {
  id: string;
  server: JellystatV2Server;
}

const textOf = (value: unknown) => (typeof value === 'string' ? value : null);

/**
 * The servers in the file, and the plugin rows that are no plays of their own. Plays outlive a
 * server deleted from Jellystat, which is named by its id.
 */
export async function scanJellystatV2(path: string): Promise<JellystatV2Scan> {
  const servers = new Map<string, JellystatV2Server>();
  const addServer = (id: string, name: string) => {
    const server = { id, name, plays: 0, recordedTwice: 0, storedTwice: 0 };
    servers.set(id, server);
    return server;
  };
  const rows = readFrom(path, function* (db) {
    const named = db.prepare('SELECT Id, Name FROM Servers ORDER BY Name').all();
    for (const { Id, Name } of named) addServer(String(Id), String(Name));
    yield* db.prepare(`SELECT ${KEY_COLUMNS} FROM Activity`).iterate() as Iterable<Row<KeyColumn>>;
  });

  const recordings: ScannedPlay[] = [];
  const pluginRows = new Map<string, ScannedPlay>();
  for await (const row of rows) {
    const at = Date.parse(dateOf(row) ?? '');
    if (Number.isNaN(at) || row.Duration === null) continue;
    const id = String(row.Id);
    const serverId = String(row.ServerId);
    const server = servers.get(serverId) ?? addServer(serverId, serverId);
    server.plays++;
    const durationMs = nonNegativeSeconds(row.Duration) * 1000;
    const play: ScannedPlay = {
      id,
      server,
      person: `${serverId} ${accountIdKey(String(row.UserId))}`,
      itemId: textOf(playedItemId(row)),
      title: textOf(row.Name),
      seriesTitle: textOf(row.SeriesName),
      startedAt: new Date(isPluginRow(row) ? at : at - durationMs),
      durationMs,
    };
    if (isPluginRow(row)) pluginRows.set(id, play);
    else recordings.push(play);
  }

  const leftOut = new Set<string>();
  const leaveOut = ({ id, server }: ScannedPlay, reason: 'recordedTwice' | 'storedTwice') => {
    leftOut.add(id);
    server.plays--;
    server[reason]++;
  };
  const pause = createPause();
  for (const row of pluginRows.values()) {
    const turn = pause();
    if (turn) await turn;
    if (!ROWID_PATTERN.test(row.id)) continue;
    const synced = pluginRows.get(jellystatPluginRowId(row.server.id, row.id));
    if (synced && isNearPluginPlay(synced, row.startedAt)) leaveOut(row, 'storedTwice');
  }
  const single = [...pluginRows.values()].filter(({ id }) => !leftOut.has(id));
  const alsoRecorded = await matchPlays(single, recordings, { sharesRecordings: true });
  for (const row of alsoRecorded.keys()) leaveOut(row, 'recordedTwice');
  return { servers: [...servers.values()], leftOut };
}

/** The plays of one server in the file, as version 1 activity rows */
export function readJellystatV2Activities(
  path: string,
  sourceServerId: string,
  { leftOut }: Pick<JellystatV2Scan, 'leftOut'>
): AsyncGenerator<Record<string, unknown>> {
  return readFrom(path, function* (db) {
    // Page by page through all rows: a search for the server's own could run through the whole file
    const pageEnd = db.prepare(
      `SELECT max(rowid) AS last
       FROM (SELECT rowid FROM Activity WHERE rowid > ? ORDER BY rowid LIMIT ${PAGE_ROWS})`
    );
    pageEnd.setReadBigInts(true);
    const page = db.prepare(
      `SELECT ${ACTIVITY_COLUMNS} FROM Activity WHERE rowid > ? AND rowid <= ? AND ServerId = ?`
    );
    let from = -(2n ** 63n);
    for (;;) {
      const last = pageEnd.get(from)?.last;
      if (typeof last !== 'bigint') return;
      const rows = page.iterate(from, last, sourceServerId) as Iterable<Row<ActivityColumn>>;
      for (const row of rows) yield leftOut.has(String(row.Id)) ? undefined : toV1Activity(row);
      yield undefined;
      from = last;
    }
  });
}
