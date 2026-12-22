/**
 * The end of a sync run: what it collected goes out within the run's budget. New shows,
 * seasons and episodes go at once only to rules with no wait, and into a held batch for each
 * rule with one. Everything else goes to every listening rule, as it arrived.
 */

import { armMediaAnnounce, holdDelayMs, sendHeldBatch } from '../../jobs/mediaAnnounceQueue.js';
import { mediaAddedRules, type MediaAddedRule } from '../automations/events/producers.js';
import {
  dispatchMediaChanges,
  showKeyOf,
  type CollectedChange,
  type MediaAnnounceBudget,
  type MediaAnnounceRun,
} from './mediaAnnounce.js';
import { addToHold, type HoldKey } from './mediaHold.js';
import type { EvaluationServer } from '../automations/events/types.js';

const SHOW_MEDIA_TYPES = new Set(['show', 'season', 'episode']);

/** An added show, season or episode: the rows a rule with a wait holds back. */
function isShowAdd({ change }: CollectedChange): boolean {
  return change.kind === 'added' && SHOW_MEDIA_TYPES.has(change.row.mediaType);
}

/**
 * The changes of the units the run still has room for, in collected order. A show is one
 * unit however many of its rows arrived; every other change is a unit of its own.
 */
function spendBudget(
  budget: MediaAnnounceBudget,
  collected: readonly CollectedChange[]
): CollectedChange[] {
  const units = collected.map((entry, index) => ({
    entry,
    unit: isShowAdd(entry) ? showKeyOf(entry.change.row) : index,
  }));
  const distinct = [...new Set(units.map(({ unit }) => unit))];
  const kept = new Set(distinct.slice(0, budget.remaining));
  budget.remaining -= kept.size;
  budget.suppressed += distinct.length - kept.size;
  return units.flatMap(({ entry, unit }) => (kept.has(unit) ? [entry] : []));
}

/**
 * Stored rows never go out on their own: the batch would send them again. So rows with no
 * timer leave with their whole batch, and only rows that were never stored go straight out.
 */
async function holdForRule(
  server: EvaluationServer,
  key: HoldKey,
  entries: readonly CollectedChange[],
  waitMs: number,
  now: number
): Promise<void> {
  const rows = entries.map(({ change, libraryId, libraryName }) => ({
    libraryItemId: change.row.id,
    libraryId,
    libraryName,
  }));
  let openedAt: number;
  try {
    ({ openedAt } = await addToHold(key, rows, now));
  } catch (error) {
    console.error(`[MediaAnnounce] Could not hold show ${key.showKey}, sending now:`, error);
    await dispatchMediaChanges({
      server,
      collected: entries,
      only: [key.automationId],
      seasonsRequired: false,
    });
    return;
  }

  try {
    await armMediaAnnounce(key, holdDelayMs(waitMs, openedAt, Date.now()));
  } catch (error) {
    console.error(
      `[MediaAnnounce] Could not arm show ${key.showKey}, sending its batch now:`,
      error
    );
    await sendHeldBatch(key).catch((sendError: unknown) => {
      console.error(
        `[MediaAnnounce] Could not send show ${key.showKey}, its batch waits for the next arm:`,
        sendError
      );
    });
  }
}

/** Never throws: the sync has committed by now, and a fault here costs the merge, not the message. */
export async function flushMediaAnnounceRun(run: MediaAnnounceRun): Promise<void> {
  if (run.collected.length === 0) return;
  const kept = spendBudget(run.budget, run.collected);
  run.collected = [];
  const { server } = run;
  const showAdds = kept.filter(isShowAdd);
  const others = kept.filter((entry) => !isShowAdd(entry));

  await dispatchMediaChanges({ server, collected: others, seasonsRequired: false });
  if (showAdds.length === 0) return;

  let rules: MediaAddedRule[];
  try {
    rules = await mediaAddedRules(server.id);
  } catch (error) {
    console.error('[MediaAnnounce] Could not read the rules, sending to every rule now:', error);
    await dispatchMediaChanges({ server, collected: showAdds, seasonsRequired: false });
    return;
  }

  const atOnce = rules.filter((rule) => rule.waitMs === 0).map((rule) => rule.automationId);
  if (atOnce.length > 0) {
    await dispatchMediaChanges({
      server,
      collected: showAdds,
      only: atOnce,
      seasonsRequired: false,
    });
  }

  const now = Date.now();
  for (const [showKey, entries] of Map.groupBy(showAdds, (entry) => showKeyOf(entry.change.row))) {
    for (const { automationId, waitMs } of rules) {
      if (waitMs === 0) continue;
      const key = { serverId: server.id, showKey, automationId };
      await holdForRule(server, key, entries, waitMs, now);
    }
  }
}
