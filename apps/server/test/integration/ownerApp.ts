import sensible from '@fastify/sensible';
import type { AuthUser } from '@tracearr/shared';
import Fastify, { type FastifyInstance, type FastifyPluginAsync } from 'fastify';
import { permissionGuard } from '../../src/lib/scope.js';

/** An app with these routes that answers as the owner. */
export async function ownerApp(...routes: FastifyPluginAsync[]): Promise<FastifyInstance> {
  const owner: AuthUser = { userId: 'owner', username: 'owner', role: 'owner', serverIds: [] };
  const app = Fastify({ logger: false });
  await app.register(sensible);
  app.decorate('authenticate', async (request: { user: AuthUser }) => {
    request.user = owner;
  });
  app.decorate('requirePermission', permissionGuard(app));
  for (const route of routes) await app.register(route);
  return app;
}
