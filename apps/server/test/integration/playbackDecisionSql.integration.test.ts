/**
 * The SQL twin of playbackDecision() answers as the shared rule does, whatever was stored.
 *
 * Run with: pnpm --filter @tracearr/server test:integration playbackDecisionSql
 */

import { expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { playbackDecision } from '@tracearr/shared';
import { db } from '../../src/db/client.js';
import { playbackDecisionSql } from '../../src/utils/playbackDecisionSql.js';

const DECISIONS = [null, 'directplay', 'copy', 'transcode'];
const CASES = [null, false, true].flatMap((isTranscode) =>
  DECISIONS.flatMap((videoDecision) =>
    DECISIONS.map((audioDecision) => ({ isTranscode, videoDecision, audioDecision }))
  )
);

it('gives every stored combination the same decision in SQL and in the shared rule', async () => {
  const values = CASES.map(
    ({ isTranscode, videoDecision, audioDecision }, place) =>
      sql`(${place}::int, ${isTranscode}::boolean, ${videoDecision}::text, ${audioDecision}::text)`
  );
  const { rows } = await db.execute<{ decision: string }>(sql`
    SELECT ${playbackDecisionSql('s')} AS decision
    FROM (VALUES ${sql.join(values, sql`, `)}) AS s(place, is_transcode, video_decision, audio_decision)
    ORDER BY place
  `);

  expect(CASES.map((stored, place) => ({ ...stored, decision: rows[place]?.decision }))).toEqual(
    CASES.map((stored) => ({ ...stored, decision: playbackDecision(stored) }))
  );
});

it('calls an imported remux a direct stream', async () => {
  const { rows } = await db.execute(sql`
    SELECT ${playbackDecisionSql('s')} AS decision
    FROM (VALUES (true, 'copy', 'copy')) AS s(is_transcode, video_decision, audio_decision)
  `);

  expect(rows).toEqual([{ decision: 'copy' }]);
});
