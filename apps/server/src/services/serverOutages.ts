/**
 * When a server was down, recorded by the instance that polls. The open row decides whether an
 * outage was already announced: the health key in Redis expires and is lost with Redis.
 *
 * Each outage owes four things: the row at its start, the "down", the end of the row and the "up".
 * What the database refuses stays owed in memory, through maintenance mode too, and is tried again
 * with every check and every minute.
 */

import { randomUUID } from 'node:crypto';
import { and, eq, gt, inArray, isNull, notInArray, or } from 'drizzle-orm';
import type { OutageStream, ServerDownReason, ServerOutageReason } from '@tracearr/shared';
import { db } from '../db/client.js';
import { monitorRuns, serverOutages } from '../db/schema.js';
import { createLogger } from '../utils/logger.js';
import type { ServerHealthNotice } from './automations/events/producers.js';
import { getCacheService, type CacheService } from './cache.js';
import { isLiveServer, liveServers } from './liveServers.js';

const logger = createLogger('ServerOutages');

const ALIVE_INTERVAL_MS = 60_000;
// A query that hangs must not hold up a shutdown or the next run
const STOP_WAIT_MS = 5_000;
/** So many checks in a row with another reason end a row; fewer are a stray answer. */
const CHECKS_TO_CHANGE_REASON = 3;
/** An announcement that fails this often while the database answers is given up. */
const MAX_ANNOUNCE_TRIES = 5;

export interface OpenOutage {
  id: string;
  serverId: string;
  startedAt: Date;
  reason: ServerOutageReason;
  playing: number;
}

export interface ClosedOutage extends OpenOutage {
  endedAt: Date;
  endSeen: boolean;
}

/** False when no automation could be reached, so that the announcement stays owed. */
export type AnnounceHealth = <T extends 'server.down' | 'server.up'>(
  type: T,
  at: Date,
  notice: ServerHealthNotice<T>
) => Promise<boolean>;

type OutageRow = typeof serverOutages.$inferSelect;
type OutageEnd = Pick<ClosedOutage, 'endedAt' | 'endSeen'>;

interface HeldOutage {
  /** Null for a server Redis had as down with nothing on record: only its "up" is owed */
  row: OutageRow | null;
  /** Whether this run saw a check fail during it */
  sawFail: boolean;
  /** Whether one of those failed for the reason of the row */
  sawReason: boolean;
  end?: OutageEnd;
  /** The checks in a row that found it down for another reason than the row has */
  otherReason?: { since: Date; times: number };
  /** 'change' tells browsers alone that the server is now down for the reason of this row */
  owes: Set<'start' | 'down' | 'change' | 'end' | 'up'>;
  tries: number;
}

interface MonitorRun {
  id: string;
  startedAt: Date;
}

/** Oldest first; only the last one of a server can still be going on. */
const held = new Map<string, HeldOutage[]>();
const checks = new Map<string, { lastGood?: Date; firstFailed?: Date }>();
const announcers = new Map<string, AnnounceHealth>();
const turns = new Map<string, Promise<unknown>>();
let run: MonitorRun | null = null;
let aliveTimer: NodeJS.Timeout | null = null;
let stopping: Promise<void> = Promise.resolve();
let openRowsRead = false;
let openRowsReading: Promise<void> | null = null;
/** When the last run that had read the open rows stopped, and the runs of this process since. */
let ledUntil: Date | null = null;
let ownRuns: string[] = [];

const stillOpen = isNull(serverOutages.endedAt);

function toOpenOutage(row: OutageRow): OpenOutage {
  return {
    id: row.id,
    serverId: row.serverId,
    startedAt: row.startedAt,
    reason: row.reason,
    playing: row.streams.filter((stream) => stream.state === 'playing').length,
  };
}

/** As browsers get it: nothing for a server that cannot be reached. */
function downReason(row: OutageRow): ServerDownReason | undefined {
  return row.reason === 'unauthorized' ? row.reason : undefined;
}

function ongoingOutage(serverId: string): HeldOutage | undefined {
  const last = held.get(serverId)?.at(-1);
  return last?.end ? undefined : last;
}

function hold(serverId: string, outage: Omit<HeldOutage, 'tries'>): HeldOutage {
  const added = { ...outage, tries: 0 };
  held.set(serverId, [...(held.get(serverId) ?? []), added]);
  return added;
}

/** Recording never stops a poll or an alert, so what fails is logged and left for later. */
async function attempt(what: string, work: () => Promise<unknown>): Promise<void> {
  try {
    await work();
  } catch (error) {
    logger.warn(`${what} failed`, { error });
  }
}

/**
 * The poller and the live connection both report the same server. Swapping the health key and
 * recording the change as one step gives exactly one of them the announcement, and keeps a server
 * that comes back while it is being marked down from ending up with an open row.
 */
function inTurn<T>(serverId: string, work: () => Promise<T>): Promise<T> {
  const turn = (turns.get(serverId) ?? Promise.resolve()).then(work);
  turns.set(
    serverId,
    turn.catch(() => undefined)
  );
  return turn;
}

/** Once another instance led in between, what this one still owes is out of date. */
async function dropWhatOthersSettled(): Promise<void> {
  if (held.size === 0 || !ledUntil) return;
  const others = await db
    .select({ id: monitorRuns.id })
    .from(monitorRuns)
    .where(and(gt(monitorRuns.lastAliveAt, ledUntil), notInArray(monitorRuns.id, ownRuns)));
  if (others.length > 0) held.clear();
}

async function readOpenRows(): Promise<void> {
  await dropWhatOthersSettled();
  for (const row of await db.select().from(serverOutages).where(stillOpen)) {
    if (held.get(row.serverId)?.some((outage) => outage.row?.id === row.id)) continue;
    const sawFail = checks.get(row.serverId)?.firstFailed !== undefined;
    held.set(row.serverId, [{ row, sawFail, sawReason: false, owes: new Set(), tries: 0 }]);
  }
  openRowsRead = true;
}

/** Until the open rows were read once, nothing here can tell a new outage from an announced one. */
async function knowsOpenRows(): Promise<boolean> {
  if (!openRowsRead) {
    openRowsReading ??= attempt('Reading open outages', readOpenRows).finally(() => {
      openRowsReading = null;
    });
    await openRowsReading;
  }
  return openRowsRead;
}

/** Another instance can make a server historical; what this one holds must not outlive that. */
async function forgetUncheckedServers(): Promise<void> {
  const live = new Set((await liveServers()).map((server) => server.id));
  for (const serverId of new Set([...checks.keys(), ...held.keys()])) {
    if (live.has(serverId)) continue;
    await inTurn(serverId, async () => {
      if (await isLiveServer(serverId)) return;
      held.delete(serverId);
      checks.delete(serverId);
    });
  }
}

async function writeAlive({ id, startedAt }: MonitorRun): Promise<void> {
  const lastAliveAt = new Date();
  await db
    .insert(monitorRuns)
    .values({ id, startedAt, lastAliveAt })
    .onConflictDoUpdate({ target: monitorRuns.id, set: { lastAliveAt } });
}

async function settleAll(): Promise<void> {
  await Promise.all([...held.keys()].map((serverId) => inTurn(serverId, () => settle(serverId))));
}

async function keepAlive(current: MonitorRun): Promise<void> {
  await attempt('Recording that Tracearr is watching', () => writeAlive(current));
  if (!(await knowsOpenRows())) return;
  // Not awaited: a check that hangs holds the turn of its server, and polling must start without it
  void attempt('Reading the live servers', forgetUncheckedServers);
  void attempt('Catching up on outages', settleAll);
}

export async function startOutageRecorder(): Promise<void> {
  await stopping;
  if (run) return;
  openRowsRead = false;
  // Checks can finish after a stop, and this run has seen none yet
  checks.clear();
  for (const outage of [...held.values()].flat()) {
    outage.sawFail = false;
    outage.sawReason = false;
    outage.otherReason = undefined;
  }
  const current = { id: randomUUID(), startedAt: new Date() };
  run = current;
  ownRuns.push(current.id);
  aliveTimer = setInterval(() => void keepAlive(current), ALIVE_INTERVAL_MS);
  await keepAlive(current);
}

/** Checks still running finish first, and what is owed gets one more try. */
export function stopOutageRecorder(): Promise<void> {
  if (!run) return stopping;
  const ending = run;
  run = null;
  if (openRowsRead) {
    ledUntil = new Date();
    ownRuns = [ending.id];
  }
  if (aliveTimer) clearInterval(aliveTimer);
  aliveTimer = null;
  const finished = Promise.all([
    attempt('Recording the end of the run', () => writeAlive(ending)),
    settleAll().then(() => Promise.all(turns.values())),
  ]);
  const waited = new Promise((resolve) => setTimeout(resolve, STOP_WAIT_MS).unref());
  stopping = Promise.race([finished, waited]).then(() => {
    for (const [serverId, outages] of held) {
      if (outages.every((outage) => outage.owes.size === 0)) held.delete(serverId);
    }
  });
  return stopping;
}

export function noteCheck(serverId: string, worked: boolean, at: Date): void {
  if (worked) {
    checks.set(serverId, { lastGood: at });
    return;
  }
  const seen = checks.get(serverId);
  checks.set(serverId, { lastGood: seen?.lastGood, firstFailed: seen?.firstFailed ?? at });
  const ongoing = ongoingOutage(serverId);
  if (ongoing) ongoing.sawFail = true;
}

/** The last check that worked in this run, else the first failed one. */
function outageStart(serverId: string, at: Date): Date {
  const seen = checks.get(serverId);
  return seen?.lastGood ?? seen?.firstFailed ?? at;
}

async function openStreams(serverId: string): Promise<OutageStream[]> {
  try {
    const active = (await getCacheService()?.getAllActiveSessions()) ?? [];
    return active
      .filter((session) => session.serverId === serverId)
      .map(({ id, serverUserId, state }) => ({ sessionId: id, serverUserId, state }));
  } catch (error) {
    logger.warn('Reading the open streams failed', { serverId, error });
    return [];
  }
}

async function writeStart(outage: HeldOutage, row: OutageRow): Promise<void> {
  const [opened] = await db.insert(serverOutages).values(row).onConflictDoNothing().returning();
  if (!opened) {
    const [open] = await db
      .select()
      .from(serverOutages)
      .where(and(eq(serverOutages.serverId, row.serverId), stillOpen));
    if (!open) throw new Error('The open outage ended while it was read');
    // Another instance recorded it, and announced it. The same id is an insert whose answer was lost.
    if (open.id !== row.id) {
      outage.row = open;
      outage.sawReason &&= open.reason === row.reason;
      outage.owes.delete('down');
    }
  }
  outage.owes.delete('start');
}

async function writeEnd(outage: HeldOutage, id: string, end: OutageEnd): Promise<void> {
  const ended = await db
    .update(serverOutages)
    .set(end)
    // The same end again is an update whose answer was lost
    .where(and(eq(serverOutages.id, id), or(stillOpen, eq(serverOutages.endedAt, end.endedAt))))
    .returning();
  // Ended by another instance, or gone with its server
  if (ended.length === 0) outage.owes.delete('up');
  outage.owes.delete('end');
}

/** In order, since a server has at most one open row. */
async function writeOwed(outages: HeldOutage[]): Promise<void> {
  for (const outage of outages) {
    if (outage.row && outage.owes.has('start')) await writeStart(outage, outage.row);
    if (outage.row && outage.end && outage.owes.has('end')) {
      await writeEnd(outage, outage.row.id, outage.end);
    }
  }
}

async function announceOwed(
  outages: HeldOutage[],
  serverId: string,
  announce: AnnounceHealth
): Promise<void> {
  const reached = async (outage: HeldOutage, tell: () => Promise<boolean>): Promise<boolean> => {
    if (await tell()) {
      outage.tries = 0;
      return true;
    }
    // With the database gone nothing can be told; that is no fault of this announcement
    if (await isLiveServer(serverId).catch(() => false)) outage.tries += 1;
    if (outage.tries < MAX_ANNOUNCE_TRIES) return false;
    logger.error('Gave up announcing a server going down or coming back', { serverId });
    outage.tries = 0;
    return true;
  };

  for (const outage of outages) {
    const { row, end, owes } = outage;
    if (row && owes.has('down')) {
      const notice = {
        reason: downReason(row),
        outage: toOpenOutage(row),
        runAutomations: true,
      };
      // The same time on every try: runs are kept once per edge, and the time is the edge
      if (!(await reached(outage, () => announce('server.down', row.markedDownAt, notice)))) return;
      owes.delete('down');
    }
    if (row && owes.has('change')) {
      const notice = {
        reason: downReason(row),
        outage: toOpenOutage(row),
        runAutomations: false,
      };
      const tell = () => announce('server.down', row.markedDownAt, notice);
      if (!end && !(await reached(outage, tell))) return;
      outage.tries = 0;
      owes.delete('change');
    }
    if (end && owes.has('up')) {
      const notice = { outage: row && { ...toOpenOutage(row), ...end }, runAutomations: true };
      if (!(await reached(outage, () => announce('server.up', end.endedAt, notice)))) return;
      owes.delete('up');
    }
  }
}

/** Writes and announces what a server's outages still owe, and lets go of those that are over. */
async function settle(serverId: string): Promise<void> {
  const outages = held.get(serverId) ?? [];
  if (outages.every((outage) => outage.owes.size === 0)) return;

  // An announcement goes out even when its row cannot be written
  await attempt('Recording an outage', () => writeOwed(outages));
  const announce = announcers.get(serverId);
  if (announce) await announceOwed(outages, serverId, announce);

  const left = outages.filter((outage) => !outage.end || outage.owes.size > 0);
  if (left.length > 0) held.set(serverId, left);
  else held.delete(serverId);
}

/** For a server that stops being checked: when it came back, if it did, is not known. */
export async function endOutageUnseen(serverId: string, at: Date): Promise<void> {
  await inTurn(serverId, async () => {
    const outages = held.get(serverId) ?? [];
    held.delete(serverId);
    checks.delete(serverId);
    await attempt('Ending the outage of a historical server', async () => {
      // Without a run another instance may lead, and what is owed here may be long settled
      if (run && openRowsRead) await writeOwed(outages);
      await db
        .update(serverOutages)
        .set({ endedAt: at, endSeen: false })
        .where(and(eq(serverOutages.serverId, serverId), stillOpen))
        .returning();
    });
  });
}

export async function readOpenOutages(serverIds: string[]): Promise<Map<string, OpenOutage>> {
  if (serverIds.length === 0) return new Map();
  const rows = await db
    .select()
    .from(serverOutages)
    .where(and(inArray(serverOutages.serverId, serverIds), stillOpen));
  return new Map(rows.map((row) => [row.serverId, toOpenOutage(row)]));
}

/**
 * Records and announces that a server is down. Without a reason, from a caller that only knows the
 * connection is gone, an open row keeps the one it has. False when it already was, `stillDown` no longer
 * holds, or this instance is not the one checking.
 */
export function markServerDown(
  cache: Pick<CacheService, 'setServerHealth'>,
  serverId: string,
  reason: ServerOutageReason | undefined,
  at: Date,
  stillDown: () => boolean,
  announce: AnnounceHealth
): Promise<boolean> {
  // Now, since a check that works can be noted before the turn comes
  const startedAt = outageStart(serverId, at);
  return inTurn(serverId, async () => {
    if (!run || !(await knowsOpenRows()) || !stillDown()) return false;
    announcers.set(serverId, announce);
    const wasHealthy = await cache.setServerHealth(
      serverId,
      false,
      reason === 'unauthorized' ? reason : undefined
    );

    const ongoing = ongoingOutage(serverId);
    if (ongoing?.row) {
      const changed =
        reason !== undefined && (await followReason(ongoing, ongoing.row, reason, at));
      // The key was lost, and with it what the banner goes by
      if (!changed && wasHealthy !== false) {
        await announce('server.down', at, {
          reason: downReason(ongoing.row),
          outage: toOpenOutage(ongoing.row),
          runAutomations: false,
        });
      }
    } else if (await stillChecked(serverId)) {
      const row = await newRow(serverId, reason ?? 'unreachable', startedAt, at);
      const { owes } = hold(serverId, {
        row,
        sawFail: true,
        sawReason: true,
        owes: new Set(['start', 'down']),
      });
      // Already down before this run without a row, as when the update found it down
      if (wasHealthy === false) owes.delete('down');
    }
    await settle(serverId);
    return !ongoing && wasHealthy !== false;
  });
}

async function newRow(
  serverId: string,
  reason: ServerOutageReason,
  startedAt: Date,
  markedDownAt: Date
): Promise<OutageRow> {
  const streams = await openStreams(serverId);
  return {
    id: randomUUID(),
    serverId,
    startedAt,
    markedDownAt,
    endedAt: null,
    endSeen: true,
    reason,
    streams,
  };
}

/** Ends the row and holds the next once the server is down for another reason. True if it did. */
async function followReason(
  ongoing: HeldOutage,
  { serverId, reason: rowReason }: OutageRow,
  reason: ServerOutageReason,
  at: Date
): Promise<boolean> {
  if (reason === rowReason) {
    ongoing.sawReason = true;
    ongoing.otherReason = undefined;
    return false;
  }
  const { since, times } = ongoing.otherReason ?? { since: at, times: 0 };
  ongoing.otherReason = { since, times: times + 1 };
  if (times + 1 < CHECKS_TO_CHANGE_REASON || !(await stillChecked(serverId))) return false;

  const row = await newRow(serverId, reason, since, at);
  ongoing.end = { endedAt: since, endSeen: ongoing.sawReason };
  ongoing.owes.add('end');
  hold(serverId, {
    row,
    sawFail: true,
    sawReason: true,
    owes: new Set(['start', 'change']),
  });
  return true;
}

/** A check can outlast the switch to historical. With the database gone the server counts as live. */
async function stillChecked(serverId: string): Promise<boolean> {
  return isLiveServer(serverId).catch(() => true);
}

/** Records and announces that a server is back. False when it was not down. */
export function markServerUp(
  cache: Pick<CacheService, 'setServerHealth'>,
  serverId: string,
  at: Date,
  announce: AnnounceHealth
): Promise<boolean> {
  return inTurn(serverId, async () => {
    if (!run || !(await knowsOpenRows())) return false;
    announcers.set(serverId, announce);
    const wasHealthy = await cache.setServerHealth(serverId, true);

    const ongoing = ongoingOutage(serverId);
    if (ongoing) {
      ongoing.end = { endedAt: at, endSeen: ongoing.sawFail };
      ongoing.owes.add('end').add('up');
    } else if (wasHealthy === false) {
      const end = { endedAt: at, endSeen: false };
      hold(serverId, { row: null, sawFail: false, sawReason: false, end, owes: new Set(['up']) });
    }
    await settle(serverId);
    return ongoing !== undefined || wasHealthy === false;
  });
}
