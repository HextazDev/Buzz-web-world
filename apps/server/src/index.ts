import Fastify from 'fastify';
import cors from '@fastify/cors';
import { Redis } from 'ioredis';
import { Server as SocketIOServer } from 'socket.io';
import {
  ControllerJoinPayloadSchema,
  ControllerPressColorPayloadSchema,
  ControllerPressRedPayloadSchema,
  HostCreateRoomPayloadSchema,
  HostReadyForTimerPayloadSchema,
  HostResumeRoomPayloadSchema,
  type ControllerToServerEvents,
  type HostToServerEvents,
  type ServerToControllerEvents,
  type ServerToHostEvents,
} from '@buzz/shared';
import { resolve } from 'node:path';
import { createInMemoryRepositories } from './repositories/in-memory.js';
import type { AppRepositories } from './repositories/interfaces.js';
import { createPostgresRepositories } from './repositories/postgres.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerPackRoutes } from './routes/packs.js';
import {
  buildCloudHealthPayload,
  registerOptionalStaticSpaServing,
  resolvePublicJoinUrl,
  SOCKET_IO_CLOUD_HEARTBEAT,
} from './services/cloudDeploymentConfig.js';
import { presenterAiService } from './services/presenterAiService.js';
import { GameOrchestrator } from './state/game-orchestrator.js';
import { RoomManager } from './state/room-machine.js';

const PORT = Number(process.env.PORT ?? 3456);
const WEB_ORIGIN = process.env.WEB_ORIGIN ?? 'http://localhost:5173';
const PUBLIC_WEB_URL = process.env.PUBLIC_WEB_URL;
const ALLOWED_ORIGINS = WEB_ORIGIN.split(',').map((origin) => origin.trim());

async function bootstrap() {
  const app = Fastify({ logger: true });
  await app.register(cors, { origin: ALLOWED_ORIGINS });

  const roomManager = new RoomManager();

  // Cloud-First : Persistance PostgreSQL 16 optionnelle (fallback InMemory automatique avec seed de 24 questions si DATABASE_URL est absent)
  let repos: AppRepositories;
  if (process.env.DATABASE_URL) {
    try {
      repos = await createPostgresRepositories(process.env.DATABASE_URL);
      app.log.info('[DB] Connected to PostgreSQL 16');
    } catch (err) {
      app.log.warn({ err }, '[DB] Failed to connect to PostgreSQL, falling back to InMemoryRepositories');
      repos = createInMemoryRepositories();
    }
  } else {
    repos = createInMemoryRepositories();
  }

  // Cloud-First : Connexion Redis optionnelle (fallback mémoire automatique si REDIS_URL est absent)
  let redisClient: { set: (...args: unknown[]) => Promise<unknown> } | undefined;
  if (process.env.REDIS_URL) {
    const ioRedis = new Redis(process.env.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1 });
    ioRedis.on('error', (err) => {
      app.log.warn({ err }, '[REDIS] Fallback to in-memory locks');
    });
    try {
      await ioRedis.connect();
      redisClient = ioRedis as unknown as { set: (...args: unknown[]) => Promise<unknown> };
    } catch {
      redisClient = undefined;
    }
  }

  registerAuthRoutes(app, repos);
  registerPackRoutes(app, repos);

  app.get('/health', async () =>
    buildCloudHealthPayload(roomManager, repos, Boolean(redisClient))
  );

  if (process.env.SERVE_STATIC_WEB === 'true' || process.env.NODE_ENV === 'production') {
    const webDistDir = resolve(process.cwd(), '../web/dist');
    registerOptionalStaticSpaServing(app, webDistDir);
  }

  await app.ready();

  const io = new SocketIOServer<
    ControllerToServerEvents & HostToServerEvents,
    ServerToControllerEvents & ServerToHostEvents
  >(app.server, {
    cors: { origin: ALLOWED_ORIGINS },
    pingInterval: SOCKET_IO_CLOUD_HEARTBEAT.pingInterval,
    pingTimeout: SOCKET_IO_CLOUD_HEARTBEAT.pingTimeout,
  });

  const orchestrator = new GameOrchestrator({
    roomManager,
    repos,
    redisClient,
    presenter: presenterAiService,
    emitter: {
      toHost: (roomCode, event, payload) => {
        // Le contrat typé garantit la paire (event, payload) ; Socket.io ne sait pas corréler les génériques
        (io.to(`room:${roomCode}:host`).emit as (e: string, p: unknown) => void)(event, payload);
      },
      toController: (socketId, payload) => {
        io.to(socketId).emit('controller:state_sync', payload);
      },
    },
  });

  async function refreshRoomPool(roomCode: string) {
    const room = roomManager.getRoom(roomCode);
    if (!room) return;
    const playerUserIds = roomManager.getRoomPlayerUserIds(roomCode);
    const pool = await repos.packs.buildRoomQuestionPool(playerUserIds);
    roomManager.syncRoomQuestionPool(roomCode, pool.packs, pool.questions);
  }

  function publicJoinUrl(roomCode: string): string {
    return resolvePublicJoinUrl(roomCode, PUBLIC_WEB_URL, ALLOWED_ORIGINS[0] ?? WEB_ORIGIN);
  }

  function hostRoomCodeOf(socketId: string, data: { hostRoomCode?: string }): string | undefined {
    const roomCode = data.hostRoomCode;
    if (!roomCode) return undefined;
    const room = roomManager.getRoom(roomCode);
    return room && room.hostSocketId === socketId ? roomCode : undefined;
  }

  io.on('connection', (socket) => {
    socket.on('host:create_room', async (rawPayload, ack) => {
      const parsed = HostCreateRoomPayloadSchema.safeParse(rawPayload);
      if (!parsed.success || typeof ack !== 'function') {
        app.log.warn({ err: parsed.error }, '[SEC-01] Rejected invalid host:create_room payload');
        return;
      }

      const room = roomManager.createRoom(
        socket.id,
        parsed.data.format,
        parsed.data.customRoundsCount
      );
      await refreshRoomPool(room.roomCode);
      socket.data.hostRoomCode = room.roomCode;
      socket.join(`room:${room.roomCode}:host`);
      ack({
        roomCode: room.roomCode,
        joinUrl: publicJoinUrl(room.roomCode),
        hostToken: room.hostToken,
      });
      orchestrator.broadcastRoomState(room.roomCode);
    });

    socket.on('host:resume_room', (rawPayload, ack) => {
      const parsed = HostResumeRoomPayloadSchema.safeParse(rawPayload);
      if (!parsed.success || typeof ack !== 'function') {
        app.log.warn({ err: parsed.error }, '[SEC-01] Rejected invalid host:resume_room payload');
        return;
      }
      const { roomCode, hostToken } = parsed.data;
      if (!orchestrator.resumeHost(roomCode, hostToken, socket.id)) {
        app.log.info({ roomCode }, '[HOST-01] Resume refused (unknown room or bad token)');
        ack({ ok: false });
        return;
      }
      app.log.info({ roomCode }, '[HOST-01] Host resumed its room');
      socket.data.hostRoomCode = roomCode;
      socket.join(`room:${roomCode}:host`);
      ack({ ok: true, joinUrl: publicJoinUrl(roomCode) });
      orchestrator.broadcastRoomState(roomCode);
    });

    socket.on('host:start_game', () => {
      const roomCode = hostRoomCodeOf(socket.id, socket.data);
      if (roomCode) orchestrator.hostAdvance(roomCode);
    });

    socket.on('host:ready_for_timer', (rawPayload) => {
      const parsed = HostReadyForTimerPayloadSchema.safeParse(rawPayload);
      if (!parsed.success) {
        app.log.warn(
          { err: parsed.error },
          '[SEC-01] Rejected invalid host:ready_for_timer payload'
        );
        return;
      }
      const roomCode = hostRoomCodeOf(socket.id, socket.data);
      if (roomCode) orchestrator.hostReadyForTimer(roomCode);
    });

    socket.on('controller:join', async (rawPayload) => {
      const parsed = ControllerJoinPayloadSchema.safeParse(rawPayload);
      if (!parsed.success) {
        app.log.warn({ err: parsed.error }, '[SEC-01] Rejected invalid controller:join payload');
        return;
      }

      const joined = roomManager.joinOrReconnectPlayer(
        parsed.data.roomCode,
        socket.id,
        parsed.data
      );
      if (!joined) return;
      const room = roomManager.getRoom(parsed.data.roomCode);
      if (!room) return;

      // POOL-01 : Recalcul dynamique de la Banque du Salon dès qu'un joueur rejoint
      await refreshRoomPool(room.roomCode);

      socket.data.roomCode = room.roomCode;
      socket.data.slotIndex = joined.slotIndex;
      socket.join(`room:${room.roomCode}:controllers`);

      if (joined.replacedSocketId) {
        // CONN-03 : la manette remplacée est prévenue puis détachée du salon
        const stale = io.sockets.sockets.get(joined.replacedSocketId);
        if (stale) {
          stale.emit('controller:session_replaced');
          stale.data.roomCode = undefined;
          stale.data.slotIndex = undefined;
          stale.leave(`room:${room.roomCode}:controllers`);
        }
      }

      const { replacedSocketId: _replaced, ...joinedPayload } = joined;
      socket.emit('controller:joined', joinedPayload);
      orchestrator.broadcastRoomState(room.roomCode);
    });

    socket.on('controller:press_red', async (rawPayload) => {
      const parsed = ControllerPressRedPayloadSchema.safeParse(rawPayload);
      if (!parsed.success) {
        app.log.warn(
          { err: parsed.error },
          '[SEC-01] Rejected invalid controller:press_red payload'
        );
        return;
      }
      const { roomCode, slotIndex } = socket.data as { roomCode?: string; slotIndex?: number };
      if (!roomCode || slotIndex === undefined) return;
      await orchestrator.handleRedPress(roomCode, slotIndex);
    });

    socket.on('controller:press_color', (rawPayload) => {
      const parsed = ControllerPressColorPayloadSchema.safeParse(rawPayload);
      if (!parsed.success) {
        app.log.warn(
          { err: parsed.error },
          '[SEC-01] Rejected invalid controller:press_color payload'
        );
        return;
      }
      const { roomCode, slotIndex } = socket.data as { roomCode?: string; slotIndex?: number };
      if (!roomCode || slotIndex === undefined) return;
      orchestrator.handleColorPress(roomCode, slotIndex, parsed.data.color);
    });

    socket.on('disconnect', () => {
      const { roomCode, slotIndex } = socket.data as { roomCode?: string; slotIndex?: number };
      if (roomCode && slotIndex !== undefined) {
        orchestrator.handlePlayerDisconnected(roomCode, slotIndex, socket.id);
      }

      const hostRoomCode = socket.data.hostRoomCode as string | undefined;
      if (hostRoomCode && roomManager.getRoom(hostRoomCode)?.hostSocketId === socket.id) {
        app.log.info({ roomCode: hostRoomCode }, '[HOST-01] Host disconnected, grace period started');
        orchestrator.handleHostDisconnected(hostRoomCode, socket.id);
      }
    });
  });

  await app.listen({ port: PORT, host: '0.0.0.0' });
  console.log(`🚀 Serveur Buzz! Web World actif sur http://localhost:${PORT}`);
}

bootstrap().catch((err) => {
  console.error(err);
  process.exit(1);
});
