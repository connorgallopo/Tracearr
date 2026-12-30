import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { saveJellystatUpload, startJellystatUpload } from '../services/import/jellystatUpload.js';

export interface BacActivity {
  Id: string;
  ServerId?: string;
  Name?: string;
  SeriesName?: string | null;
  UserId?: string;
  UserName?: string;
  Client?: string | null;
  Device?: string | null;
  DeviceId?: string | null;
  ItemId?: string;
  SeriesId?: string | null;
  SeasonId?: string | null;
  Duration?: number;
  DirectPlay?: number;
  PlayMethod?: string | null;
  MediaStreams?: string;
  TranscodingInfo?: string | null;
  Imported?: number;
  DateCreated?: string;
  Container?: string | null;
  IpAddress?: string;
  RuntimeTicks?: number;
}

export const BAC_SERVER_ID = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1';

const ACTIVITY_DEFAULTS: Required<Omit<BacActivity, 'Id'>> = {
  ServerId: BAC_SERVER_ID,
  Name: 'Invented Film',
  SeriesName: null,
  UserId: 'user-1',
  UserName: 'Ann',
  Client: 'Jellyfin Web',
  Device: 'Firefox',
  DeviceId: 'device-1',
  ItemId: 'film-1',
  SeriesId: null,
  SeasonId: null,
  Duration: 5400,
  DirectPlay: 1,
  PlayMethod: 'DirectPlay',
  MediaStreams: '[]',
  TranscodingInfo: null,
  Imported: 0,
  DateCreated: '2025-02-01 03:30:00',
  Container: 'mkv',
  IpAddress: '192.168.1.20',
  RuntimeTicks: 0,
};

const ACTIVITY_COLUMNS = ['Id', ...Object.keys(ACTIVITY_DEFAULTS)] as (keyof BacActivity)[];

/** Writes a Jellystat 2 backup with the tables and column types Jellystat 2.0.3 creates */
export function writeBac(
  path: string,
  activities: Iterable<BacActivity>,
  servers: { id: string; name: string }[] = [{ id: BAC_SERVER_ID, name: 'Home' }]
): string {
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE "Activity" (
      "Id" TEXT NOT NULL CONSTRAINT "PK_Activity" PRIMARY KEY, "ServerId" TEXT NOT NULL,
      "Name" TEXT NOT NULL, "SeriesName" TEXT NULL, "UserId" TEXT NOT NULL,
      "UserName" TEXT NOT NULL, "Client" TEXT NULL, "Device" TEXT NULL, "DeviceId" TEXT NULL,
      "ItemId" TEXT NOT NULL, "SeriesId" TEXT NULL, "SeasonId" TEXT NULL,
      "Duration" INTEGER NOT NULL, "DirectPlay" INTEGER NOT NULL, "PlayMethod" TEXT NULL,
      "MediaStreams" TEXT NOT NULL, "TranscodingInfo" TEXT NULL, "Imported" INTEGER NOT NULL,
      "DateCreated" TEXT NOT NULL, "Container" TEXT NULL, "IpAddress" TEXT NOT NULL,
      "RuntimeTicks" INTEGER NOT NULL
    );
    CREATE TABLE "Servers" (
      "Id" TEXT NOT NULL CONSTRAINT "PK_Servers" PRIMARY KEY, "URL" TEXT NOT NULL,
      "ExternalURL" TEXT NOT NULL, "APIKey" TEXT NOT NULL, "Name" TEXT NOT NULL,
      "Type" INTEGER NOT NULL, "AllowRemoteAuth" INTEGER NOT NULL, "TaskSettings" TEXT NOT NULL
    );
    BEGIN;
  `);
  const addServer = db.prepare(
    `INSERT INTO Servers VALUES (?, 'http://invented:8096', '', 'invented-api-key', ?, 0, 0, '[]')`
  );
  for (const { id, name } of servers) addServer.run(id, name);
  const addActivity = db.prepare(
    `INSERT INTO Activity VALUES (${ACTIVITY_COLUMNS.map(() => '?').join(', ')})`
  );
  for (const activity of activities) {
    const row = { ...ACTIVITY_DEFAULTS, ...activity };
    addActivity.run(...ACTIVITY_COLUMNS.map((column) => row[column] ?? null));
  }
  db.exec('COMMIT');
  db.close();
  return path;
}

/** Uploads a backup and starts it: the path importJellystatBackup takes */
export async function startedBackup(content: string | Buffer): Promise<string> {
  return startJellystatUpload(await saveJellystatUpload(Readable.from([content])));
}
