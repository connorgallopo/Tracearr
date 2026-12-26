import { isStaff, type AuthUser, type Server } from '@tracearr/shared';

const CHOICE_KEY = 'tracearr_server_scope';
// What older versions stored: bare ids and who picked them. A tab still running one keeps writing
// these, so they are not read once a choice is saved.
const OLD_LIST_KEY = 'tracearr_selected_servers';
const OLD_SINGLE_KEY = 'tracearr_selected_server';
const OLD_USER_KEY = 'tracearr_selected_servers_user';

/**
 * Which servers the user wants to see, kept as they picked it. Whether that means every server is
 * worked out against the server list each time, so a list never has to rewrite the pick.
 */
export interface ServerChoice {
  picked: string[];
  /** Empty when the user wants every server. Null on a list from an older version, which did not record it. */
  leftOut: string[] | null;
  /** What the choice last came to, so a page load can ask for data before the server list arrives. */
  lastIds: string[];
  /** Who picked it. Missing on lists saved before older versions kept track. */
  userId?: string;
}

export const EVERY_SERVER: ServerChoice = { picked: [], leftOut: [], lastIds: [] };

function readJson(key: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null');
  } catch {
    return null;
  }
}

const isIdList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((id) => typeof id === 'string');

export function readServerChoice(): ServerChoice {
  const saved = readJson(CHOICE_KEY) as Partial<ServerChoice> | null;
  if (saved && isIdList(saved.picked) && isIdList(saved.leftOut) && isIdList(saved.lastIds)) {
    const { picked, leftOut, lastIds, userId } = saved;
    return { picked, leftOut, lastIds, userId };
  }

  const list = readJson(OLD_LIST_KEY);
  const single = localStorage.getItem(OLD_SINGLE_KEY);
  const picked = isIdList(list) ? list : single ? [single] : [];
  if (picked.length === 0) return EVERY_SERVER;
  const userId = localStorage.getItem(OLD_USER_KEY) ?? undefined;
  return { picked, leftOut: null, lastIds: picked, userId };
}

function clearOldChoice() {
  localStorage.removeItem(OLD_LIST_KEY);
  localStorage.removeItem(OLD_SINGLE_KEY);
  localStorage.removeItem(OLD_USER_KEY);
}

export function saveServerChoice(choice: ServerChoice) {
  localStorage.setItem(CHOICE_KEY, JSON.stringify(choice));
  clearOldChoice();
}

export function clearServerChoice() {
  localStorage.removeItem(CHOICE_KEY);
  clearOldChoice();
}

const addedAt = (server: Server) => new Date(server.createdAt).getTime();

/**
 * What a list from an older version left out on purpose: everything missing from it, but only when
 * a missing server was there before a listed one. Otherwise the missing ones may all be new.
 * Members get no dates, and an undefined date compares as false.
 */
function leftOutOfOldList(picked: string[], servers: Server[]): string[] {
  const listed = servers.filter((s) => picked.includes(s.id));
  const missing = servers.filter((s) => !picked.includes(s.id));
  const onPurpose = missing.some((out) => listed.some((s) => addedAt(out) < addedAt(s)));
  return onPurpose ? missing.map((s) => s.id) : [];
}

/** The servers a choice comes to: every one, unless some that were picked and some left out are both there. */
export function serversOfChoice(choice: ServerChoice, servers: Server[]): string[] {
  const leftOut = choice.leftOut ?? leftOutOfOldList(choice.picked, servers);
  const ids = servers.map((s) => s.id);
  const picked = choice.picked.filter((id) => ids.includes(id));
  return picked.length > 0 && ids.some((id) => leftOut.includes(id)) ? picked : ids;
}

/**
 * The profile and the server list answer separately, so for a moment, or until the next refetch,
 * they can belong to different people. The profile names the servers its user can open, and only
 * staff get dates in the list.
 */
export function isListOf(user: Pick<AuthUser, 'role' | 'serverIds'>, servers: Server[]): boolean {
  return (
    servers.length === user.serverIds.length &&
    servers.every((s) => user.serverIds.includes(s.id) && 'createdAt' in s === isStaff(user.role))
  );
}

/**
 * Brings the recorded parts of a choice up to date, returning the same object when nothing changed.
 * What the user picked or left out is never dropped. A server first seen while the choice is a
 * subset joins the left out ones, which is where it already is on screen.
 */
export function updateServerChoice(
  choice: ServerChoice,
  servers: Server[],
  listIsTheirs: boolean
): ServerChoice {
  if (servers.length === 0 || (choice.leftOut === null && !listIsTheirs)) return choice;

  const lastIds = serversOfChoice(choice, servers);
  const recorded = choice.leftOut ?? leftOutOfOldList(choice.picked, servers);
  const isSubset = lastIds.length < servers.length;
  const unseen = isSubset
    ? servers.map((s) => s.id).filter((id) => !lastIds.includes(id) && !recorded.includes(id))
    : [];

  const unchanged =
    choice.leftOut !== null &&
    unseen.length === 0 &&
    lastIds.length === choice.lastIds.length &&
    lastIds.every((id, i) => id === choice.lastIds[i]);
  return unchanged ? choice : { ...choice, leftOut: [...recorded, ...unseen], lastIds };
}

/**
 * A pick made on screen. It says nothing about servers the user can open that are not in the list,
 * so those stay as they were. A left out server they can no longer open is forgotten, or it would
 * come back hidden after they had selected everything.
 */
export function pickServers(
  choice: ServerChoice,
  serverIds: string[],
  servers: Server[],
  accessibleIds: string[]
): ServerChoice {
  const wantsAll = choice.leftOut?.length === 0;
  const ids = servers.map((s) => s.id);
  const offScreen = (list: string[]) => list.filter((id) => !ids.includes(id));
  return {
    picked: [...serverIds, ...offScreen(wantsAll ? accessibleIds : choice.picked)],
    leftOut: [
      ...ids.filter((id) => !serverIds.includes(id)),
      ...offScreen(choice.leftOut ?? []).filter((id) => accessibleIds.includes(id)),
    ],
    lastIds: serverIds,
  };
}
