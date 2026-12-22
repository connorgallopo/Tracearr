import type { ViolationSessionInfo } from '@tracearr/shared';
import { sessions } from '../schema.js';
import { isLocalSession } from './rules.js';

/** The columns a violation shows for a stream. */
export const violationSessionColumns = {
  id: sessions.id,
  mediaTitle: sessions.mediaTitle,
  mediaType: sessions.mediaType,
  grandparentTitle: sessions.grandparentTitle,
  mediaId: sessions.mediaId,
  showMediaId: sessions.showMediaId,
  seasonNumber: sessions.seasonNumber,
  episodeNumber: sessions.episodeNumber,
  year: sessions.year,
  ipAddress: sessions.ipAddress,
  geoCity: sessions.geoCity,
  geoRegion: sessions.geoRegion,
  geoCountry: sessions.geoCountry,
  isLocal: sessions.isLocal,
  geoContinent: sessions.geoContinent,
  geoPostal: sessions.geoPostal,
  geoLat: sessions.geoLat,
  geoLon: sessions.geoLon,
  playerName: sessions.playerName,
  device: sessions.device,
  deviceId: sessions.deviceId,
  platform: sessions.platform,
  product: sessions.product,
  quality: sessions.quality,
  startedAt: sessions.startedAt,
};

type ViolationSessionSource = Omit<ViolationSessionInfo, 'isLocal' | 'deviceId'> & {
  isLocal?: boolean | null;
  deviceId?: string | null;
};

/** Field by field, so a wider row or a live session carries nothing else along. */
export function violationSessionOf(s: ViolationSessionSource): ViolationSessionInfo {
  return {
    id: s.id,
    mediaTitle: s.mediaTitle,
    mediaType: s.mediaType,
    grandparentTitle: s.grandparentTitle,
    mediaId: s.mediaId,
    showMediaId: s.showMediaId,
    seasonNumber: s.seasonNumber,
    episodeNumber: s.episodeNumber,
    year: s.year,
    ipAddress: s.ipAddress,
    geoCity: s.geoCity,
    geoRegion: s.geoRegion,
    geoCountry: s.geoCountry,
    isLocal: isLocalSession(s),
    geoContinent: s.geoContinent,
    geoPostal: s.geoPostal,
    geoLat: s.geoLat,
    geoLon: s.geoLon,
    playerName: s.playerName,
    device: s.device,
    deviceId: s.deviceId ?? null,
    platform: s.platform,
    product: s.product,
    quality: s.quality,
    startedAt: s.startedAt,
  };
}
