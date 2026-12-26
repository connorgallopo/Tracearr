import type { FastifyPluginAsync } from 'fastify';
import { dashboardRoutes } from './dashboard.js';
import { playsRoutes } from './plays.js';
import { contentRoutes } from './content.js';
import { locationsRoutes } from './locations.js';
import { engagementRoutes } from './engagement.js';
import { devicesRoutes } from './devices.js';
import { bandwidthRoutes } from './bandwidth.js';
import { platformsRoutes } from './platforms.js';
import { qualityRoutes } from './quality.js';
import { concurrentRoutes } from './concurrent.js';
import { meRoutes } from './me.js';
import { peopleRoutes } from './people.js';
import { downloadsRoutes } from './downloads.js';

export const statsRoutes: FastifyPluginAsync = async (app) => {
  // Register all sub-route plugins
  // Each plugin defines its own paths (no additional prefix needed)
  await app.register(dashboardRoutes);
  await app.register(playsRoutes);
  await app.register(contentRoutes);
  await app.register(locationsRoutes);
  await app.register(engagementRoutes);
  await app.register(devicesRoutes);
  await app.register(bandwidthRoutes);
  await app.register(platformsRoutes);
  await app.register(qualityRoutes);
  await app.register(concurrentRoutes);
  await app.register(meRoutes);
  await app.register(peopleRoutes);
  await app.register(downloadsRoutes);
};
