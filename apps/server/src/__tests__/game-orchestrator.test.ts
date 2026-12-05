import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HOST_RECONNECT_GRACE_MS,
  PHASE_DURATIONS_MS,
  ROUND_QUESTION_QUOTAS,
  type BuzzerColor,
  type RoundType,
} from '@buzz/shared';
import { createInMemoryRepositories } from '../repositories/in-memory.js';
import { GameOrchestrator, type GameEmitter } from '../state/game-orchestrator.js';
import { RoomManager, type ActiveRoom } from '../state/room-machine.js';

interface EmittedHostEvent {
  event: string;
  payload: unknown;
}

const silentPresenter = {
  streamUtterance: async () => ({ utteranceId: 'utt-test', text: '', chunkCount: 0 }),
};

async function setup(options?: {
  format?: 'SHORT' | 'NORMAL' | 'LONG';
  playerNames?: string[];
}) {
  const roomManager = new RoomManager();
  const repos = createInMemoryRepositories();
  const hostEvents: EmittedHostEvent[] = [];
  const emitter: GameEmitter = {
    toHost: (_roomCode, event, payload) => {
      hostEvents.push({ event, payload });
    },
    toController: () => {},
  };
  const orchestrator = new GameOrchestrator({
    roomManager,
    repos,
    emitter,
    presenter: silentPresenter,
    random: () => 0,
  });

  const room = roomManager.createRoom('host-sock', options?.format ?? 'SHORT');
  const pool = await repos.packs.buildRoomQuestionPool([]);
  roomManager.syncRoomQuestionPool(room.roomCode, pool.packs, pool.questions);
  for (const [idx, name] of (options?.playerNames ?? ['Alice', 'Bob']).entries()) {
    roomManager.joinOrReconnectPlayer(room.roomCode, `sock-${idx}`, { guestName: name });
  }

  return { roomManager, orchestrator, room, hostEvents };
}

function currentCorrect(room: ActiveRoom): BuzzerColor {
  const q = room.questionPool[room.currentQuestionIndex % room.questionPool.length]!;
  return q.correctIndex;
}

function wrongColor(room: ActiveRoom): BuzzerColor {
  return ((currentCorrect(room) + 1) % 4) as BuzzerColor;
}

function countEvents(events: EmittedHostEvent[], name: string): number {
  return events.filter((e) => e.event === name).length;
}

/**
 * Bot de partie : joue l'action attendue pour la phase courante.
 * Slot 0 répond toujours juste, les autres se trompent.
 */
async function playOneStep(orchestrator: GameOrchestrator, room: ActiveRoom) {
  const code = room.roomCode;
  const slots = Array.from(room.players.keys());

  switch (room.phase) {
    case 'LOBBY':
    case 'QUESTION_REVEAL':
    case 'ROUND_LEADERBOARD':
      orchestrator.hostAdvance(code);
      break;
    case 'LOSER_PICK_ROUND':
      orchestrator.handleColorPress(code, room.loserPickerSlot ?? 0, 0);
      break;
    case 'HIGH_STAKES_BET':
      for (const slot of slots) orchestrator.handleColorPress(code, slot, 3);
      await vi.advanceTimersByTimeAsync(PHASE_DURATIONS_MS.HIGH_STAKES_BET);
      break;
    case 'ON_THE_SPOT_VOTE':
      for (const slot of slots) orchestrator.handleColorPress(code, slot, 0);
      await vi.advanceTimersByTimeAsync(PHASE_DURATIONS_MS.ON_THE_SPOT_VOTE);
      break;
    case 'BUZZ_LOCKED_DECISION':
      orchestrator.handleColorPress(code, room.buzzLockedSlot ?? 0, currentCorrect(room));
      break;
    case 'POINT_STEAL_TARGET':
      orchestrator.handleColorPress(code, room.buzzLockedSlot ?? 0, 0);
      break;
    case 'PIE_AIMING':
      await orchestrator.handleRedPress(code, room.buzzLockedSlot ?? 0);
      break;
    case 'FINAL_FLASHPOINT':
      await orchestrator.handleRedPress(code, 0);
      break;
    case 'QUESTION_ACTIVE':
    case 'FINAL_COUNTDOWN': {
      const type = room.currentRoundType;
      if (type === 'POINT_STEALER' || type === 'PIE_FIGHT' || type === 'FINAL_FLASHPOINT') {
        await orchestrator.handleRedPress(code, 0);
      } else if (type === 'PASS_THE_BOMB') {
        orchestrator.handleColorPress(code, room.bombHolderSlot ?? 0, wrongColor(room));
      } else if (type === 'ON_THE_SPOT') {
        orchestrator.handleColorPress(code, room.onTheSpotTargetSlot ?? 0, currentCorrect(room));
      } else {
        for (const slot of slots) {
          orchestrator.handleColorPress(
            code,
            slot,
            slot === 0 ? currentCorrect(room) : wrongColor(room)
          );
        }
      }
      break;
    }
    default:
      break;
  }
  await vi.advanceTimersByTimeAsync(50);
}

async function playUntil(
  orchestrator: GameOrchestrator,
  room: ActiveRoom,
  done: () => boolean,
  maxSteps = 400
): Promise<number> {
  for (let step = 0; step < maxSteps; step++) {
    if (done()) return step;
    const before = `${room.phase}|${room.currentQuestionIndex}|${room.currentRoundIndex}`;
    await playOneStep(orchestrator, room);
    const after = `${room.phase}|${room.currentQuestionIndex}|${room.currentRoundIndex}`;
    if (before === after) {
      // Rien n'a bougé : laisser filer le temps (chronos serveur)
      await vi.advanceTimersByTimeAsync(1_000);
    }
  }
  throw new Error(`playUntil: condition not reached (phase=${room.phase}, round=${room.currentRoundType})`);
}

/** Force le prochain Choix du Perdant à proposer `roundType` sur la couleur Bleue. */
function forceLoserPickOption(room: ActiveRoom, roundType: RoundType) {
  room.loserPickOptions = [
    { roundType, packTitle: 'Pack Test' },
    ...room.loserPickOptions.slice(1),
  ];
}

describe('GameOrchestrator — Enchaînement des manches, Choix du Perdant, Finale & Awards (ORCH-*)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('ORCH-01: plays the 6 Point Builder questions then hands the Loser Pick to the lowest score', async () => {
    const { orchestrator, room } = await setup();

    orchestrator.hostAdvance(room.roomCode);
    expect(room.currentRoundIndex).toBe(1);
    expect(room.currentRoundType).toBe('POINT_BUILDER');

    for (let q = 1; q <= ROUND_QUESTION_QUOTAS.POINT_BUILDER; q++) {
      expect(room.phase).toBe('QUESTION_ACTIVE');
      expect(room.questionsPlayedInRound).toBe(q);
      orchestrator.handleColorPress(room.roomCode, 0, currentCorrect(room));
      orchestrator.handleColorPress(room.roomCode, 1, wrongColor(room));
      expect(room.phase).toBe('QUESTION_REVEAL');
      orchestrator.hostAdvance(room.roomCode);
    }

    expect(room.phase).toBe('LOSER_PICK_ROUND');
    expect(room.loserPickerSlot).toBe(1);
    expect(room.players.get(0)!.score).toBe(6 * 250);
  });

  it('ORCH-02: ignores the host "next" button while a question is still open (no skipping)', async () => {
    const { orchestrator, room } = await setup();
    orchestrator.hostAdvance(room.roomCode);
    const openedIdx = room.currentQuestionIndex;

    expect(orchestrator.hostAdvance(room.roomCode)).toBe(false);
    expect(room.currentQuestionIndex).toBe(openedIdx);
    expect(room.phase).toBe('QUESTION_ACTIVE');
  });

  it('ORCH-03 (TIME-01): a second host:ready_for_timer does not extend the answer window', async () => {
    const { orchestrator, room, hostEvents } = await setup();
    orchestrator.hostAdvance(room.roomCode);

    orchestrator.hostReadyForTimer(room.roomCode);
    await vi.advanceTimersByTimeAsync(5_000);
    orchestrator.hostReadyForTimer(room.roomCode);
    await vi.advanceTimersByTimeAsync(PHASE_DURATIONS_MS.ANSWER - 5_000 + 10);

    expect(room.phase).toBe('QUESTION_REVEAL');
    expect(
      hostEvents.filter(
        (e) => e.event === 'host:timer_started' && (e.payload as { phase: string }).phase === 'QUESTION_ACTIVE'
      )
    ).toHaveLength(1);
  });

  it('ORCH-04: starts the answer timer through the watchdog when the TV never signals ready', async () => {
    const { orchestrator, room } = await setup();
    orchestrator.hostAdvance(room.roomCode);

    await vi.advanceTimersByTimeAsync(PHASE_DURATIONS_MS.TIMER_WATCHDOG + PHASE_DURATIONS_MS.ANSWER + 10);
    expect(room.phase).toBe('QUESTION_REVEAL');
  });

  it('ORCH-05: auto-picks a round when the loser does not choose within 10 s', async () => {
    const { orchestrator, room } = await setup();
    await playUntil(orchestrator, room, () => room.phase === 'LOSER_PICK_ROUND');

    await vi.advanceTimersByTimeAsync(PHASE_DURATIONS_MS.LOSER_PICK + 10);
    expect(room.currentRoundIndex).toBe(2);
    expect(room.phase).not.toBe('LOSER_PICK_ROUND');
  });

  it('ORCH-06: a SHORT game goes through 3 rounds, the Final Countdown and ends on the Awards ceremony', async () => {
    const { orchestrator, room, hostEvents } = await setup({ format: 'SHORT' });
    const roundsSeen: string[] = [];

    await playUntil(
      orchestrator,
      room,
      () => {
        const label = `${room.currentRoundIndex}:${room.currentRoundType}`;
        if (room.currentRoundType && roundsSeen.at(-1) !== label) roundsSeen.push(label);
        return room.phase === 'AWARDS_CEREMONY';
      },
      800
    );
    await vi.advanceTimersByTimeAsync(50);

    expect(roundsSeen.filter((r) => !r.includes('FINAL'))).toHaveLength(3);
    expect(roundsSeen.some((r) => r.endsWith('FINAL_COUNTDOWN'))).toBe(true);
    expect(countEvents(hostEvents, 'host:awards_ceremony')).toBe(1);
    expect(room.winnerSlot).toBe(0);
  });

  it.each<RoundType>([
    'FASTEST_FINGER',
    'POINT_STEALER',
    'PIE_FIGHT',
    'PASS_THE_BOMB',
    'HIGH_STAKES',
    'BOILING_POINT',
    'ON_THE_SPOT',
  ])('ORCH-07: round %s can be played to completion and returns to the Loser Pick', async (roundType) => {
    const { orchestrator, room } = await setup({ format: 'SHORT' });
    await playUntil(orchestrator, room, () => room.phase === 'LOSER_PICK_ROUND');

    forceLoserPickOption(room, roundType);
    orchestrator.handleColorPress(room.roomCode, room.loserPickerSlot ?? 0, 0);
    expect(room.currentRoundType).toBe(roundType);
    expect(room.currentRoundIndex).toBe(2);

    await playUntil(orchestrator, room, () => room.phase === 'LOSER_PICK_ROUND');
    expect(room.currentRoundIndex).toBe(2);
  });

  it('ORCH-08 (BOMB-02): the secret fuse burns in real time and explodes on the silent holder', async () => {
    const { orchestrator, room, hostEvents } = await setup();
    await playUntil(orchestrator, room, () => room.phase === 'LOSER_PICK_ROUND');
    forceLoserPickOption(room, 'PASS_THE_BOMB');
    orchestrator.handleColorPress(room.roomCode, room.loserPickerSlot ?? 0, 0);

    const holder = room.bombHolderSlot!;
    const scoreBefore = room.players.get(holder)!.score;
    await vi.advanceTimersByTimeAsync(42_000 + PHASE_DURATIONS_MS.TIMER_WATCHDOG + 10);

    expect(room.phase).toBe('ROUND_LEADERBOARD');
    expect(room.players.get(holder)!.score).toBe(Math.max(0, scoreBefore - 400));
    expect(
      hostEvents.some(
        (e) =>
          e.event === 'host:avatar_trigger' &&
          (e.payload as { trigger?: string }).trigger === 'Bomb_Explode'
      )
    ).toBe(true);
  });

  it('ORCH-09 (LOCK-03): a buzzer who does not choose a colour within 3 s is penalised and the question reopens', async () => {
    const { orchestrator, room } = await setup();
    await playUntil(orchestrator, room, () => room.phase === 'LOSER_PICK_ROUND');
    forceLoserPickOption(room, 'POINT_STEALER');
    orchestrator.handleColorPress(room.roomCode, room.loserPickerSlot ?? 0, 0);

    const bob = room.players.get(1)!;
    bob.score = 400;
    await orchestrator.handleRedPress(room.roomCode, 1);
    expect(room.phase).toBe('BUZZ_LOCKED_DECISION');

    await vi.advanceTimersByTimeAsync(PHASE_DURATIONS_MS.BUZZ_DECISION + 10);
    expect(bob.score).toBe(250);
    expect(room.phase).toBe('QUESTION_ACTIVE');
    expect(room.questionDisabledSlots.has(1)).toBe(true);
  });

  it('ORCH-10: High Stakes shows only the sub-theme during the 6 s bet phase, then applies the bet', async () => {
    const { orchestrator, room, hostEvents } = await setup();
    await playUntil(orchestrator, room, () => room.phase === 'LOSER_PICK_ROUND');
    forceLoserPickOption(room, 'HIGH_STAKES');
    const showsBefore = countEvents(hostEvents, 'host:question_show');
    orchestrator.handleColorPress(room.roomCode, room.loserPickerSlot ?? 0, 0);

    expect(room.phase).toBe('HIGH_STAKES_BET');
    expect(countEvents(hostEvents, 'host:question_show')).toBe(showsBefore);

    const alice = room.players.get(0)!;
    const aliceBefore = alice.score;
    orchestrator.handleColorPress(room.roomCode, 0, 2); // Vert = 250
    await vi.advanceTimersByTimeAsync(PHASE_DURATIONS_MS.HIGH_STAKES_BET + 10);

    expect(room.phase).toBe('QUESTION_ACTIVE');
    expect(countEvents(hostEvents, 'host:question_show')).toBe(showsBefore + 1);
    orchestrator.handleColorPress(room.roomCode, 0, currentCorrect(room));
    orchestrator.handleColorPress(room.roomCode, 1, wrongColor(room));
    expect(alice.score).toBe(aliceBefore + 250);
  });

  it('ORCH-11: On the Spot only accepts the answer of the targeted player', async () => {
    const { orchestrator, room } = await setup();
    await playUntil(orchestrator, room, () => room.phase === 'LOSER_PICK_ROUND');
    forceLoserPickOption(room, 'ON_THE_SPOT');
    orchestrator.handleColorPress(room.roomCode, room.loserPickerSlot ?? 0, 0);

    expect(room.phase).toBe('ON_THE_SPOT_VOTE');
    const target = room.onTheSpotTargetSlot!;
    const voter = target === 0 ? 1 : 0;
    await vi.advanceTimersByTimeAsync(PHASE_DURATIONS_MS.ON_THE_SPOT_VOTE + 10);
    expect(room.phase).toBe('QUESTION_ACTIVE');

    orchestrator.handleColorPress(room.roomCode, voter, currentCorrect(room));
    expect(room.answers.has(voter)).toBe(false);
    orchestrator.handleColorPress(room.roomCode, target, currentCorrect(room));
    expect(room.phase).toBe('QUESTION_REVEAL');
  });

  it('ORCH-12: a solo player is never offered multiplayer-only rounds in the Loser Pick', async () => {
    const { orchestrator, room } = await setup({ playerNames: ['Solo'] });
    await playUntil(orchestrator, room, () => room.phase === 'LOSER_PICK_ROUND');

    const offered = room.loserPickOptions.map((o) => o.roundType);
    expect(offered).toHaveLength(4);
    expect(offered).not.toContain('POINT_STEALER');
    expect(offered).not.toContain('PIE_FIGHT');
    expect(offered).not.toContain('ON_THE_SPOT');
  });

  it('ORCH-13: refuses to start the game without any connected player', async () => {
    const { orchestrator, room } = await setup({ playerNames: [] });
    expect(orchestrator.hostAdvance(room.roomCode)).toBe(false);
    expect(room.phase).toBe('LOBBY');
  });

  it('SEC-02: host:room_state never exposes reconnect tokens or socket ids to the TV', async () => {
    const { orchestrator, room, hostEvents } = await setup();
    orchestrator.broadcastRoomState(room.roomCode);

    const state = hostEvents.filter((e) => e.event === 'host:room_state').at(-1)!.payload as {
      players: Array<Record<string, unknown>>;
    };
    expect(state.players).toHaveLength(2);
    for (const player of state.players) {
      expect(player).not.toHaveProperty('reconnectToken');
      expect(player).not.toHaveProperty('socketId');
      expect(player).toHaveProperty('displayName');
    }
  });

  it('HOST-01: a TV network blip does not kill the game — the host resumes the same room with its token', async () => {
    const { orchestrator, roomManager, room } = await setup();
    orchestrator.hostAdvance(room.roomCode);
    const questionIdx = room.currentQuestionIndex;

    orchestrator.handleHostDisconnected(room.roomCode, 'host-sock');
    await vi.advanceTimersByTimeAsync(HOST_RECONNECT_GRACE_MS - 1_000);
    expect(roomManager.getRoom(room.roomCode)).toBeDefined();

    expect(orchestrator.resumeHost(room.roomCode, 'wrong-token', 'host-sock-2')).toBe(false);
    expect(orchestrator.resumeHost(room.roomCode, room.hostToken, 'host-sock-2')).toBe(true);
    expect(room.hostSocketId).toBe('host-sock-2');

    await vi.advanceTimersByTimeAsync(HOST_RECONNECT_GRACE_MS);
    expect(roomManager.getRoom(room.roomCode)).toBeDefined();
    expect(room.currentQuestionIndex).toBe(questionIdx);
  });

  it('HOST-02: the room is closed once the TV stays away longer than the grace period', async () => {
    const { orchestrator, roomManager, room } = await setup();
    orchestrator.handleHostDisconnected(room.roomCode, 'host-sock');
    await vi.advanceTimersByTimeAsync(HOST_RECONNECT_GRACE_MS + 10);
    expect(roomManager.getRoom(room.roomCode)).toBeUndefined();
  });

  it('HOST-03: a stale host socket disconnecting after a resume does not schedule the room closure', async () => {
    const { orchestrator, roomManager, room } = await setup();
    expect(orchestrator.resumeHost(room.roomCode, room.hostToken, 'host-sock-2')).toBe(true);
    orchestrator.handleHostDisconnected(room.roomCode, 'host-sock');
    await vi.advanceTimersByTimeAsync(HOST_RECONNECT_GRACE_MS + 10);
    expect(roomManager.getRoom(room.roomCode)).toBeDefined();
  });

  it('ORCH-14: after the Awards, "next" starts a rematch in the same room with the same players', async () => {
    const { orchestrator, room } = await setup({ format: 'SHORT' });
    await playUntil(orchestrator, room, () => room.phase === 'AWARDS_CEREMONY', 800);
    await vi.advanceTimersByTimeAsync(50);

    expect(orchestrator.hostAdvance(room.roomCode)).toBe(true);
    expect(room.phase).toBe('LOBBY');
    expect(room.players.size).toBe(2);
    expect(Array.from(room.players.values()).every((p) => p.score === 0)).toBe(true);
    expect(room.currentRoundIndex).toBe(0);
    expect(room.awards).toEqual([]);
    expect(room.winnerSlot).toBeNull();

    // La revanche se joue à nouveau jusqu'aux Awards
    await playUntil(orchestrator, room, () => room.phase === 'AWARDS_CEREMONY', 800);
  });
});
