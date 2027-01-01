import {
  DESTINATION_TEXT_PROFILES,
  DESTINATION_TYPES,
  NOTIFICATION_EVENTS,
  escapeFor,
  getMediaDisplay,
} from '@tracearr/shared';
import { toNotificationPayload } from '../types.js';
import { deliverFetch } from './fetch.js';
import { getPlaybackType, getUserDisplayName } from './sessionText.js';
import { TEST_TEXT } from './text.js';
import type {
  MediaAddedContext,
  MediaUpgradedContext,
  NewDeviceContext,
  NewsletterSendContext,
  TrustChangedContext,
  NotificationPayload,
  PluginUpdateContext,
  ServerContext,
  ServerUpdateContext,
  SessionContext,
  TracearrUpdateContext,
  ViolationContext,
} from '../types.js';
import type { DeliverContext, DestinationType } from './types.js';

const PROFILE = DESTINATION_TEXT_PROFILES.json_webhook;

export interface JsonWebhookConfig {
  url: string;
}

export interface JsonWebhookBody {
  event: string;
  timestamp: string;
  data: Record<string, unknown>;
  /** Present when an automation's send produced this, with whatever text it overrode. */
  automation?: { id: string; name: string; title?: string; message?: string };
}

function buildViolation(payload: NotificationPayload, ctx: ViolationContext): JsonWebhookBody {
  const { violation } = ctx;
  return {
    // A notification automation whose trigger has no event of its own sends the violation
    // shape and names that trigger; only a policy run is a violation.
    event:
      typeof violation.data.trigger === 'string'
        ? NOTIFICATION_EVENTS.AUTOMATION_TRIGGERED
        : NOTIFICATION_EVENTS.VIOLATION_DETECTED,
    timestamp: payload.timestamp,
    data: {
      server: violation.server ?? null,
      session: violation.session
        ? {
            id: violation.session.id,
            mediaTitle: violation.session.mediaTitle,
            mediaType: violation.session.mediaType,
            grandparentTitle: violation.session.grandparentTitle,
            seasonNumber: violation.session.seasonNumber,
            episodeNumber: violation.session.episodeNumber,
            year: violation.session.year,
          }
        : null,
      user: {
        id: violation.serverUserId,
        username: violation.user.username,
        displayName: violation.user.identityName ?? violation.user.username,
      },
      rule: {
        id: violation.ruleId,
        type: violation.rule.type,
        name: violation.rule.name,
      },
      violation: {
        id: violation.id,
        severity: violation.severity,
        details: violation.data,
      },
    },
  };
}

function playbackOf(session: SessionContext['session']) {
  return {
    type: getPlaybackType(session),
    quality: session.quality,
    player: session.product || session.playerName,
  };
}

function buildSessionStarted(payload: NotificationPayload, ctx: SessionContext): JsonWebhookBody {
  const { session } = ctx;
  const { title: mediaTitle, subtitle } = getMediaDisplay(session);

  return {
    event: NOTIFICATION_EVENTS.STREAM_STARTED,
    timestamp: payload.timestamp,
    data: {
      sessionId: session.id,
      server: session.server,
      user: {
        id: session.serverUserId,
        username: session.user.username,
        displayName: getUserDisplayName(session),
      },
      profile: session.nonMainProfile ?? null,
      media: {
        title: mediaTitle,
        subtitle,
        type: session.mediaType,
        year: session.year,
        mediaId: session.mediaId ?? null,
        imdbId: session.imdbId ?? null,
        tmdbId: session.tmdbId ?? null,
        tvdbId: session.tvdbId ?? null,
        ratingKey: session.ratingKey || null,
        parentRatingKey: session.parentRatingKey ?? null,
        grandparentRatingKey: session.grandparentRatingKey ?? null,
      },
      playback: playbackOf(session),
      location: {
        city: session.geoCity,
        country: session.geoCountry,
        isLocal: session.isLocal,
      },
    },
  };
}

function buildSessionStopped(payload: NotificationPayload, ctx: SessionContext): JsonWebhookBody {
  const { session } = ctx;
  const { title: mediaTitle, subtitle } = getMediaDisplay(session);

  return {
    event: NOTIFICATION_EVENTS.STREAM_STOPPED,
    timestamp: payload.timestamp,
    data: {
      sessionId: session.id,
      server: session.server,
      user: {
        id: session.serverUserId,
        username: session.user.username,
        displayName: getUserDisplayName(session),
      },
      profile: session.nonMainProfile ?? null,
      media: {
        title: mediaTitle,
        subtitle,
        type: session.mediaType,
        year: session.year,
        mediaId: session.mediaId ?? null,
        imdbId: session.imdbId ?? null,
        tmdbId: session.tmdbId ?? null,
        tvdbId: session.tvdbId ?? null,
        ratingKey: session.ratingKey || null,
        parentRatingKey: session.parentRatingKey ?? null,
        grandparentRatingKey: session.grandparentRatingKey ?? null,
      },
      playback: playbackOf(session),
      session: {
        durationMs: session.durationMs,
      },
    },
  };
}

function buildServer(payload: NotificationPayload, ctx: ServerContext): JsonWebhookBody {
  const event =
    ctx.type === 'server_down' ? NOTIFICATION_EVENTS.SERVER_DOWN : NOTIFICATION_EVENTS.SERVER_UP;

  return {
    event,
    timestamp: payload.timestamp,
    data: {
      serverId: ctx.serverId,
      serverName: ctx.serverName,
      serverType: ctx.serverType,
      ...(ctx.type === 'server_up' && {
        downSince: ctx.downSince ?? null,
        downDurationMs: ctx.downDurationMs ?? null,
      }),
    },
  };
}

function buildPluginUpdate(
  payload: NotificationPayload,
  ctx: PluginUpdateContext
): JsonWebhookBody {
  return {
    event: NOTIFICATION_EVENTS.PLUGIN_UPDATE_AVAILABLE,
    timestamp: payload.timestamp,
    data: {
      serverId: ctx.serverId,
      serverName: ctx.serverName,
      serverType: ctx.serverType,
      installedVersion: ctx.installedVersion,
      latestVersion: ctx.latestVersion,
      downloadUrl: ctx.downloadUrl,
    },
  };
}

function buildServerUpdate(
  payload: NotificationPayload,
  ctx: ServerUpdateContext
): JsonWebhookBody {
  return {
    event: NOTIFICATION_EVENTS.SERVER_UPDATE_AVAILABLE,
    timestamp: payload.timestamp,
    data: {
      serverId: ctx.serverId,
      serverName: ctx.serverName,
      serverType: ctx.serverType,
      installedVersion: ctx.installedVersion,
      latestVersion: ctx.latestVersion,
      releaseUrl: ctx.releaseUrl,
    },
  };
}

function buildTracearrUpdate(
  payload: NotificationPayload,
  ctx: TracearrUpdateContext
): JsonWebhookBody {
  return {
    event: NOTIFICATION_EVENTS.TRACEARR_UPDATE_AVAILABLE,
    timestamp: payload.timestamp,
    data: { current: ctx.current, latest: ctx.latest, releaseUrl: ctx.releaseUrl },
  };
}

/** The contexts that are already flat: the discriminator names the event, the rest is the body. */
function buildFlat(
  payload: NotificationPayload,
  ctx:
    | MediaAddedContext
    | MediaUpgradedContext
    | NewDeviceContext
    | TrustChangedContext
    | NewsletterSendContext
): JsonWebhookBody {
  const { type, ...data } = ctx;
  return { event: type, timestamp: payload.timestamp, data };
}

function build(payload: NotificationPayload): JsonWebhookBody {
  const body = bodyOf(payload);
  if (!payload.automation) return body;
  const { priority: _priority, ...automation } = payload.automation;
  return { ...body, automation };
}

function bodyOf(payload: NotificationPayload): JsonWebhookBody {
  switch (payload.context.type) {
    case 'violation_detected':
      return buildViolation(payload, payload.context);
    case 'stream_started':
      return buildSessionStarted(payload, payload.context);
    case 'stream_stopped':
      return buildSessionStopped(payload, payload.context);
    case 'server_down':
      return buildServer(payload, payload.context);
    case 'server_up':
      return buildServer(payload, payload.context);
    case 'plugin_update_available':
      return buildPluginUpdate(payload, payload.context);
    case 'server_update_available':
      return buildServerUpdate(payload, payload.context);
    case 'tracearr_update_available':
      return buildTracearrUpdate(payload, payload.context);
    case 'media_added':
    case 'media_upgraded':
    case 'new_device':
    case 'trust_score_changed':
    case 'newsletter_send':
      return buildFlat(payload, payload.context);
  }
}

async function post(url: string, body: JsonWebhookBody, ctx: DeliverContext): Promise<void> {
  await deliverFetch(
    url,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    ctx
  );
}

export const jsonWebhookType: DestinationType<JsonWebhookConfig, JsonWebhookBody> = {
  kind: 'json_webhook',
  events: DESTINATION_TYPES.json_webhook.events,
  render: (event, _config, ctx) =>
    build(toNotificationPayload(event, ctx.source, escapeFor(PROFILE))),
  deliver: (body, config, ctx) => post(config.url, body, ctx),
  test: (config, ctx) =>
    post(
      config.url,
      {
        event: 'test',
        timestamp: new Date().toISOString(),
        data: {},
        // Real sends carry text only where an automation's send puts it, so the test does too
        automation: { id: 'test', name: 'Test', ...TEST_TEXT },
      },
      ctx
    ),
};
