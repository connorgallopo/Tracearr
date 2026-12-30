/**
 * What an uploaded file is, by its content, and the plays of a Jellystat 1 backup one at a time.
 *
 * A backup can be 500 MB. The import parses it whole; a look at the file before the import runs
 * while the server monitors, so it streams the file and holds one play in memory.
 */

import { createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import type { JellystatFileProblem } from '@tracearr/shared';

export class JellystatFileError extends Error {
  constructor(
    readonly problem: JellystatFileProblem,
    message: string
  ) {
    super(message);
    this.name = 'JellystatFileError';
  }
}

const ACTIVITY_TABLE = 'jf_playback_activity';
const HEAD_BYTES = 4096;
const READ_CHUNK_BYTES = 256 * 1024;
// A play is a few KB. Past this the brackets do not match up, and the rest of the file would pile up.
// The rows of other tables can be longer.
const MAX_RECORD_BYTES = 16 * 1024 * 1024;
const EMPTY: Buffer = Buffer.alloc(0);

async function readHead(path: string): Promise<string> {
  const file = await open(path, 'r');
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(HEAD_BYTES), 0, HEAD_BYTES, 0);
    return buffer.toString('latin1', 0, bytesRead);
  } finally {
    await file.close();
  }
}

const notJellystat = () => new JellystatFileError('notJellystat', 'Not a Jellystat backup');
const incomplete = () =>
  new JellystatFileError('unreadable', 'The Jellystat backup is damaged or incomplete');

export async function isSqliteFile(path: string): Promise<boolean> {
  return (await readHead(path)).startsWith('SQLite format 3\0');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Reads the records of a JSONL backup in order: each line's table, with its row unless the line
 * is the table's header. Jellystat's own restore refuses a row whose table is not the last
 * header, so this does too.
 */
export function createJsonlRecordReader(): (
  line: string
) => { table: string; row?: Record<string, unknown> } | null {
  let currentTable: string | null = null;
  let lineNumber = 0;
  return (text) => {
    lineNumber++;
    const line = text.trim();
    if (!line) return null;

    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      throw new Error(`Invalid Jellystat backup: line ${lineNumber} is not valid JSON`);
    }
    if (isPlainObject(record) && typeof record.table === 'string') {
      if (record.type === 'table') {
        currentTable = record.table;
        return { table: currentTable };
      }
      if (record.type === 'row' && isPlainObject(record.data)) {
        if (record.table === currentTable) return { table: currentTable, row: record.data };
        throw new Error(
          `Invalid Jellystat backup: line ${lineNumber} holds a ${record.table} row before that table's header`
        );
      }
    }
    throw new Error(`Invalid Jellystat backup: line ${lineNumber} is not a table or row record`);
  };
}

/**
 * The lines of a file, without the line breaks. One longer than MAX_RECORD_BYTES is passed over
 * without being kept when `mayPassOver` says so, and the file is refused otherwise.
 */
async function* readLines(path: string, mayPassOver: () => boolean): AsyncGenerator<string> {
  let carry = EMPTY;
  let passingOver = false;
  for await (const chunk of createReadStream(path, { highWaterMark: READ_CHUNK_BYTES })) {
    const text = carry.length > 0 ? Buffer.concat([carry, chunk as Buffer]) : (chunk as Buffer);
    let start = 0;
    let end = text.indexOf(0x0a, carry.length);
    if (passingOver) {
      if (end === -1) continue;
      passingOver = false;
      start = end + 1;
      end = text.indexOf(0x0a, start);
    }
    while (end !== -1) {
      yield text.toString('utf8', start, end);
      start = end + 1;
      end = text.indexOf(0x0a, start);
    }
    carry = text.subarray(start);
    if (carry.length > MAX_RECORD_BYTES) {
      if (!mayPassOver()) throw incomplete();
      passingOver = true;
      carry = EMPTY;
    }
  }
  if (carry.length > 0) yield carry.toString('utf8');
}

async function* readJsonlActivities(path: string): AsyncGenerator<unknown> {
  const readRecord = createJsonlRecordReader();
  let isJellystat = false;
  let table: string | null = null;
  // A row belongs to the table of the last header, so what a long line holds is known unread
  const isOtherTable = () => isJellystat && table !== ACTIVITY_TABLE;
  for await (const line of readLines(path, isOtherTable)) {
    let record: ReturnType<typeof readRecord>;
    try {
      record = readRecord(line);
    } catch {
      throw isJellystat ? incomplete() : notJellystat();
    }
    if (!record) continue;
    table = record.table;
    isJellystat ||= table.startsWith('jf_');
    if (record.row && record.table === ACTIVITY_TABLE) yield record.row;
  }
  if (!isJellystat) throw notJellystat();
}

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const COLON = 0x3a;
const OPEN_BRACKET = 0x5b;
const CLOSE_BRACKET = 0x5d;
const OPEN_BRACE = 0x7b;
const CLOSE_BRACE = 0x7d;
const isWhitespace = (byte: number | undefined) =>
  byte === 0x20 || byte === 0x0a || byte === 0x0d || byte === 0x09;

// Depths inside [ { "jf_table": [ { a row } ] } ]
const SECTION_DEPTH = 2;
const ROW_DEPTH = 4;

/**
 * The rows of jf_playback_activity in a backup that is one JSON array. The file is walked by
 * its brackets and strings; only table names and the wanted rows are parsed.
 */
async function* readArrayActivities(path: string): AsyncGenerator<unknown> {
  let depth = 0;
  let inString = false;
  let escaped = false;
  let lastString = '';
  let table = '';
  let isJellystat = false;
  let tableRead = false;
  let isClosed = false;
  // The string or row being cut out, from its first byte
  let carry = EMPTY;

  for await (const chunk of createReadStream(path, { highWaterMark: READ_CHUNK_BYTES })) {
    const text = carry.length > 0 ? Buffer.concat([carry, chunk as Buffer]) : (chunk as Buffer);
    let start = carry.length > 0 ? 0 : -1;
    for (let i = carry.length; i < text.length; i++) {
      const byte = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (byte === BACKSLASH) escaped = true;
        else if (byte === QUOTE) {
          inString = false;
          if (depth === SECTION_DEPTH) {
            lastString = parseSlice(text, start, i) as string;
            start = -1;
          }
        }
        continue;
      }
      if (isClosed && !isWhitespace(byte)) throw incomplete();
      switch (byte) {
        case QUOTE:
          inString = true;
          if (depth === SECTION_DEPTH) start = i;
          break;
        case COLON:
          if (depth === SECTION_DEPTH) {
            table = lastString;
            isJellystat ||= table.startsWith('jf_');
          }
          break;
        case OPEN_BRACKET:
        case OPEN_BRACE:
          depth++;
          if (depth === ROW_DEPTH && table === ACTIVITY_TABLE && !tableRead) start = i;
          break;
        case CLOSE_BRACKET:
        case CLOSE_BRACE:
          if (depth === ROW_DEPTH && start !== -1) {
            yield parseSlice(text, start, i);
            start = -1;
          }
          depth--;
          isClosed = depth === 0;
          // The import reads the first section that has the table
          if (depth === SECTION_DEPTH && table === ACTIVITY_TABLE) tableRead = true;
          break;
      }
    }
    carry = start === -1 ? EMPTY : text.subarray(start);
    if (carry.length > MAX_RECORD_BYTES) throw incomplete();
  }
  if (!isClosed) throw incomplete();
  if (!isJellystat) throw notJellystat();
}

function parseSlice(text: Buffer, start: number, end: number): unknown {
  try {
    return JSON.parse(text.toString('utf8', start, end + 1));
  } catch {
    throw incomplete();
  }
}

/** The plays of a Jellystat 1 backup as they stand in the file, neither checked nor converted */
export async function* readJellystatV1Activities(path: string): AsyncGenerator<unknown> {
  const head = (await readHead(path)).trimStart();
  if (/^\{\s*"exportInfo"\s*:/.test(head)) {
    throw new JellystatFileError('streamystats', 'This is a Streamystats export');
  }
  if (head.startsWith('[')) yield* readArrayActivities(path);
  else if (head.startsWith('{')) yield* readJsonlActivities(path);
  else throw notJellystat();
}
