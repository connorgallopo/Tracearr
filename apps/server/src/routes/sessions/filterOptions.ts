import { and, inArray, sql } from 'drizzle-orm';
import countries from 'i18n-iso-countries';
import countriesEn from 'i18n-iso-countries/langs/en.json' with { type: 'json' };
import {
  someServerHasProfiles,
  type AutomationFilterOptions,
  type CountryOption,
  type HistoryFilterOptions,
} from '@tracearr/shared';
import { db } from '../../db/client.js';
import { serverProfiles, servers } from '../../db/schema.js';
import { startedAtRange } from '../../db/sessions/conditions.js';
import { whereClause } from '../../db/sessions/groupedPlays.js';
import { profileOptions } from '../../services/profiles.js';
import { buildMultiServerFragment, serverIdCondition } from '../../utils/serverFiltering.js';
import { representativeAccountOrderSql } from '../../utils/representativeAccount.js';
import { compareNames } from '../../utils/collation.js';
import { serverOrderBy } from '../../utils/serverOrder.js';
import { scopeSessionsRaw, type Scope } from '../../lib/scope.js';

countries.registerLocale(countriesEn);

// No screen lists these, and counting each one reads every play in the window.
const UNREAD_LISTS = { products: [], devices: [], cities: [] };

/** The answer for a caller with no accessible server. */
export function emptyFilterOptions(
  includeAllCountries: boolean | undefined
): HistoryFilterOptions | AutomationFilterOptions {
  const empty = { ...UNREAD_LISTS, platforms: [], countries: [], users: [] };
  return includeAllCountries ? { ...empty, servers: [] } : { ...empty, profiles: [] };
}

/**
 * The History filter dropdowns, or with includeAllCountries the rules builder's: every
 * country flagged by whether it has sessions, plus the servers.
 */
export async function queryFilterOptions(params: {
  resolvedIds: string[] | undefined;
  scope: Scope;
  accessibleServerIds: string[];
  startDate?: Date;
  endDate?: Date;
  includeAllCountries?: boolean;
}): Promise<HistoryFilterOptions | AutomationFilterOptions> {
  const { resolvedIds, scope, accessibleServerIds, startDate, endDate, includeAllCountries } =
    params;
  const serverConditions = [
    serverIdCondition(resolvedIds, 's.server_id'),
    scopeSessionsRaw(scope, sql`s.server_user_id`),
    ...startedAtRange(startDate, endDate),
  ].filter((condition) => condition !== undefined);

  const serverList = db
    .select({ id: servers.id, name: servers.name, type: servers.type })
    .from(servers)
    .orderBy(...serverOrderBy())
    .execute();

  // Query all filter options in parallel
  const [platformsResult, countriesResult, usersResult, serversResult, profiles] =
    await Promise.all([
      // Platforms, a missing one under the name the filter finds it by. The rules builder lists none.
      includeAllCountries
        ? { rows: [] }
        : db.execute(sql`
          SELECT COALESCE(platform, 'Unknown') as value, COUNT(DISTINCT COALESCE(reference_id, id))::int as count
          FROM sessions s
          ${whereClause(serverConditions)}
          GROUP BY 1
          ORDER BY count DESC
          LIMIT 50
        `),
      // Countries (codes with session count)
      db.execute(sql`
          SELECT geo_country as value, COUNT(DISTINCT COALESCE(reference_id, id))::int as count
          FROM sessions s
          ${whereClause([...serverConditions, sql`geo_country IS NOT NULL`])}
          GROUP BY geo_country
          ORDER BY count DESC
          LIMIT 250
        `),
      // Users - one row per identity (merged accounts collapse to a representative),
      // filtered to identities with sessions matching current filter context.
      db.execute(sql`
      WITH representative AS (
        SELECT DISTINCT ON (su.user_id) su.id, su.user_id
        FROM server_users su
        INNER JOIN users u ON u.id = su.user_id
        WHERE true ${
          serverConditions.length > 0
            ? sql`AND su.id IN (
                SELECT DISTINCT s.server_user_id
                FROM sessions s
                WHERE ${sql.join(serverConditions, sql` AND `)}
              )`
            : sql``
        }
        ORDER BY su.user_id, ${representativeAccountOrderSql('su')}
      )
      SELECT
        su.id,
        u.username,
        su.thumb_url,
        su.server_id,
        COALESCE(u.name, u.username) as identity_name,
        COALESCE(
          (SELECT ARRAY_AGG(su2.id ORDER BY su2.id)
           FROM server_users su2
           WHERE su2.user_id = su.user_id
           ${buildMultiServerFragment(resolvedIds, 'su2.server_id')}
          ),
          ARRAY[su.id]
        ) AS server_user_ids
      FROM representative rep
      JOIN server_users su ON su.id = rep.id
      LEFT JOIN users u ON u.id = su.user_id
    `),
      // Servers (for rules builder)
      serverList,
      // The cheapest read here, so waiting on it adds no time to the slowest. The rules builder
      // targets no profile, so it reads none.
      serverList.then((rows) =>
        !includeAllCountries &&
        someServerHasProfiles(
          rows.filter((row) => !resolvedIds || resolvedIds.includes(row.id)).map((row) => row.type)
        )
          ? profileOptions(
              db,
              and(
                resolvedIds && inArray(serverProfiles.serverId, resolvedIds),
                scopeSessionsRaw(scope, sql`${serverProfiles.serverUserId}`)
              )
            )
          : []
      ),
    ]);

  // Transform users result
  const usersData = (
    usersResult.rows as unknown as {
      id: string;
      username: string;
      thumb_url: string | null;
      server_id: string;
      identity_name: string | null;
      server_user_ids: string[] | null;
    }[]
  ).map((row) => ({
    id: row.id,
    username: row.username,
    thumbUrl: row.thumb_url,
    serverId: row.server_id,
    identityName: row.identity_name,
    serverUserIds: row.server_user_ids ?? [row.id],
  }));
  usersData.sort(
    (a, b) =>
      compareNames(a.identityName ?? a.username, b.identityName ?? b.username) ||
      a.id.localeCompare(b.id)
  );

  const serversData = serversResult
    .filter((row) => scope === 'all' || accessibleServerIds.includes(row.id))
    .map((row) => ({
      id: row.id,
      name: row.name,
      type: row.type,
    }));

  // Get countries that have sessions
  const countriesWithSessions = new Set(
    (countriesResult.rows as { value: string }[]).map((r) => r.value)
  );

  // When includeAllCountries is true, return all countries with hasSessions indicator
  if (includeAllCountries) {
    // Get all country codes and names from i18n-iso-countries
    const allCountryNames = countries.getNames('en');
    const allCountries: CountryOption[] = Object.entries(allCountryNames)
      .map(([code, name]) => ({
        code,
        name,
        hasSessions: countriesWithSessions.has(code),
      }))
      .sort((a, b) => {
        // Sort: countries with sessions first, then alphabetically by name
        if (a.hasSessions !== b.hasSessions) {
          return a.hasSessions ? -1 : 1;
        }
        return a.name.localeCompare(b.name);
      });

    const rulesResponse: AutomationFilterOptions = {
      ...UNREAD_LISTS,
      platforms: [],
      countries: allCountries,
      users: usersData,
      servers: serversData,
    };

    return rulesResponse;
  }

  // Default response for history page (only countries with sessions)
  const response: HistoryFilterOptions = {
    ...UNREAD_LISTS,
    platforms: platformsResult.rows as unknown as HistoryFilterOptions['platforms'],
    countries: countriesResult.rows as unknown as HistoryFilterOptions['countries'],
    users: usersData,
    profiles,
    servers: serversData,
  };

  return response;
}
