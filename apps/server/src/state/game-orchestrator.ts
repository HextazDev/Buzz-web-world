import {
  HOST_RECONNECT_GRACE_MS,
  MULTIPLAYER_ONLY_ROUNDS,
  PHASE_DURATIONS_MS,
  ROUND_QUESTION_QUOTAS,
  ROUND_TYPES,
  ScoringMath,
  type BuzzerColor,
  type RoomPhase,
  type RoundType,
  type ServerToControllerEvents,
  type ServerToHostEvents,
} from '@buzz/shared';

import type { AppRepositories, QuestionEntity } from '../repositories/interfaces.js';
import type { PresenterAiService } from '../services/presenterAiService.js';
import type { ActiveRoom, LoserPickOption, RoomManager } from './room-machine.js';

type HostEventName = keyof ServerToHostEvents;
type HostPayload<K extends HostEventName> = Parameters<ServerToHostEvents[K]>[0];
type ControllerSyncPayload = Parameters<ServerToControllerEvents['controller:state_sync']>[0];
type RedisLike = { set: (...args: unknown[]) => Promise<unknown> };
type Timer = ReturnType<typeof setTimeout>;

/**
 * Sortie réseau de l'orchestrateur : Socket.io en production, collecteur en test.
 */
export interface GameEmitter {
  toHost<K extends HostEventName>(roomCode: string, event: K, payload: HostPayload<K>): void;
  toController(socketId: string, payload: ControllerSyncPayload): void;
}

export interface GameOrchestratorDeps {
  roomManager: RoomManager;
  repos: AppRepositories;
  emitter: GameEmitter;
  presenter: Pick<PresenterAiService, 'streamUtterance'>;
  redisClient?: RedisLike;
  /** Source d'aléa injectable (choix automatique du perdant, ordre des options). */
  random?: () => number;
}

/** État temps réel volatile d'un salon (chronos), hors de l'état de jeu sérialisable. */
interface RoomRuntime {
  phaseTimer?: Timer;
  watchdogTimer?: Timer;
  bombFuseTimer?: Timer;
  nextQuestionTimer?: Timer;
  /** Fermeture différée du salon après déconnexion de la TV (HOST-01). */
  hostLossTimer?: Timer;
  /** Durée de la fenêtre de réponse de la question courante (null = pas de chrono visible). */
  answerWindowMs: number | null;
  /** Échéance absolue (Date.now) de la fenêtre de réponse en cours. */
  answerDeadlineAt: number | null;
  /** Temps restant mis de côté pendant une décision au Buzzer Rouge. */
  pausedRemainingMs: number | null;
  bombQuestionStartedAt: number | null;
  gameFinished: boolean;
}

const BUZZER_ROUNDS: readonly RoundType[] = ['POINT_STEALER', 'PIE_FIGHT', 'FINAL_FLASHPOINT'];
const REGULAR_ROUNDS: readonly RoundType[] = ROUND_TYPES.slice(0, 8);

/**
 * Chef d'orchestre d'une partie (MASTER_RFC §4) : enchaîne les questions, les manches,
 * le Choix du Perdant, la Finale et la Cérémonie des Titres, et possède tous les chronos serveur.
 * Le RoomManager reste le moteur d'état/scoring ; cette classe décide QUAND l'appeler.
 */
export class GameOrchestrator {
  private readonly rm: RoomManager;
  private readonly repos: AppRepositories;
  private readonly emitter: GameEmitter;
  private readonly presenter: Pick<PresenterAiService, 'streamUtterance'>;
  private readonly redisClient?: RedisLike;
  private readonly random: () => number;
  private readonly runtimes = new Map<string, RoomRuntime>();

  constructor(deps: GameOrchestratorDeps) {
    this.rm = deps.roomManager;
    this.repos = deps.repos;
    this.emitter = deps.emitter;
    this.presenter = deps.presenter;
    this.redisClient = deps.redisClient;
    this.random = deps.random ?? Math.random;
  }

  // ==========================================================================
  // ENTRÉES : TV (/host)
  // ==========================================================================

  /**
   * Bouton « Lancer / Suivant » de la TV. N'agit qu'entre deux questions :
   * impossible de zapper une question encore ouverte.
   */
  hostAdvance(roomCode: string): boolean {
    const room = this.rm.getRoom(roomCode);
    if (!room) return false;

    if (room.phase === 'LOBBY') {
      if (this.connectedSlots(room).length === 0) return false;
      room.currentRoundIndex = 1;
      this.rm.initRoundState(room.roomCode, 'POINT_BUILDER');
      this.launchNextQuestion(room);
      return true;
    }

    if (room.phase === 'AWARDS_CEREMONY' || room.phase === 'PODIUM_END') {
      const rt = this.runtime(room.roomCode);
      this.clearAllTimers(rt);
      rt.gameFinished = false;
      this.rm.resetForRematch(room.roomCode);
      this.broadcastRoomState(room.roomCode);
      return true;
    }

    if (room.phase === 'QUESTION_REVEAL' || room.phase === 'ROUND_LEADERBOARD') {
      if (this.isRoundOver(room)) {
        this.endRound(room);
      } else {
        this.launchNextQuestion(room);
      }
      return true;
    }

    return false;
  }

  /** TIME-01 : la TV a fini d'afficher/annoncer la question -> ouverture du chrono (une seule fois). */
  hostReadyForTimer(roomCode: string): void {
    this.startAnswerTimer(roomCode);
  }

  // ==========================================================================
  // ENTRÉES : MANETTES (/controller)
  // ==========================================================================

  handleColorPress(roomCode: string, slotIndex: number, color: BuzzerColor): void {
    const room = this.rm.getRoom(roomCode);
    if (!room) return;

    switch (room.phase) {
      case 'LOSER_PICK_ROUND':
        if (room.loserPickerSlot === null || room.loserPickerSlot === slotIndex) {
          this.applyLoserPick(room, slotIndex, color);
        }
        return;

      case 'HIGH_STAKES_BET':
        if (this.rm.recordHighStakesBet(room.roomCode, slotIndex, color) !== null) {
          this.broadcastRoomState(room.roomCode);
        }
        return;

      case 'ON_THE_SPOT_VOTE':
        if (this.rm.recordOnTheSpotVote(room.roomCode, slotIndex, color)) {
          this.broadcastRoomState(room.roomCode);
        }
        return;

      case 'POINT_STEAL_TARGET':
        if (room.buzzLockedSlot === slotIndex) {
          this.applyStealTarget(room, slotIndex, color);
        }
        return;

      case 'BUZZ_LOCKED_DECISION':
        if (room.buzzLockedSlot === slotIndex) {
          this.resolveBuzzDecision(room, slotIndex, color);
        }
        return;

      case 'QUESTION_ACTIVE':
        this.handleQuestionAnswer(room, slotIndex, color);
        return;

      default:
        // Hors-question : mimiques d'avatar sur la TV
        this.emitter.toHost(room.roomCode, 'host:avatar_trigger', {
          slotIndex,
          riveState: ((color % 4) + 2) as 2 | 3 | 4 | 5,
        });
    }
  }

  async handleRedPress(roomCode: string, slotIndex: number): Promise<void> {
    const room = this.rm.getRoom(roomCode);
    if (!room) return;

    // Manche 4 : tir de tarte pendant la visée
    if (room.phase === 'PIE_AIMING') {
      if (room.buzzLockedSlot === slotIndex) this.throwPie(room, slotIndex);
      return;
    }

    const isBuzzerWindow =
      (room.phase === 'QUESTION_ACTIVE' || room.phase === 'FINAL_FLASHPOINT') &&
      room.currentRoundType !== undefined &&
      BUZZER_ROUNDS.includes(room.currentRoundType);

    if (isBuzzerWindow) {
      const remainingMs = this.remainingAnswerMs(room);
      const buzz = await this.rm.handleRedBuzz(room.roomCode, slotIndex, this.redisClient);
      if (!buzz.acquired) return;

      const rt = this.runtime(room.roomCode);
      this.clearPhaseTimer(rt);
      rt.pausedRemainingMs = remainingMs;
      this.emitter.toHost(room.roomCode, 'host:avatar_trigger', {
        slotIndex,
        riveState: 3,
        playBuzzerSound: true,
      });
      this.startWindow(room, 'BUZZ_LOCKED_DECISION', PHASE_DURATIONS_MS.BUZZ_DECISION, () => {
        if (room.phase === 'BUZZ_LOCKED_DECISION' && room.buzzLockedSlot === slotIndex) {
          // LOCK-03 : pas de couleur en 3 s = mauvaise réponse
          this.resolveBuzzDecision(room, slotIndex, this.wrongColorFor(room));
        }
      });
      this.broadcastRoomState(room.roomCode);
      return;
    }

    if (room.phase === 'QUESTION_ACTIVE') return;

    // Hors-question : Taunt + son de buzzer sur la TV
    const player = room.players.get(slotIndex);
    if (player) {
      player.tauntCount += 1;
      player.riveState = 6;
    }
    this.emitter.toHost(room.roomCode, 'host:avatar_trigger', {
      slotIndex,
      riveState: 6,
      playBuzzerSound: true,
    });
    this.broadcastRoomState(room.roomCode);
  }

  handlePlayerDisconnected(roomCode: string, slotIndex: number, socketId?: string): void {
    if (!this.rm.markPlayerDisconnected(roomCode, slotIndex, socketId)) return;
    const room = this.rm.getRoom(roomCode);
    if (!room) return;
    this.broadcastRoomState(room.roomCode);
    if (room.phase === 'QUESTION_ACTIVE' && this.isAnswerWindowComplete(room)) {
      this.revealQuestion(room);
    }
  }

  /**
   * HOST-01 : la TV a perdu sa connexion. Le salon (et la partie en cours) survit
   * HOST_RECONNECT_GRACE_MS pour lui laisser le temps de revenir via resumeHost.
   * Un ancien socket hôte déjà remplacé est ignoré (HOST-03).
   */
  handleHostDisconnected(roomCode: string, socketId: string): void {
    const room = this.rm.getRoom(roomCode);
    if (!room || room.hostSocketId !== socketId) return;
    const rt = this.runtime(roomCode);
    if (rt.hostLossTimer) clearTimeout(rt.hostLossTimer);
    rt.hostLossTimer = setTimeout(() => this.disposeRoom(roomCode), HOST_RECONNECT_GRACE_MS);
  }

  /** HOST-01 : reprise du salon par la TV, authentifiée par son jeton secret. */
  resumeHost(roomCode: string, hostToken: string, socketId: string): boolean {
    const room = this.rm.getRoom(roomCode);
    if (!room || room.hostToken !== hostToken) return false;
    const rt = this.runtime(room.roomCode);
    if (rt.hostLossTimer) clearTimeout(rt.hostLossTimer);
    rt.hostLossTimer = undefined;
    room.hostSocketId = socketId;
    return true;
  }

  /** Fermeture définitive du salon : coupe tous les chronos. */
  disposeRoom(roomCode: string): void {
    const rt = this.runtimes.get(roomCode);
    if (rt) {
      this.clearAllTimers(rt);
      if (rt.hostLossTimer) clearTimeout(rt.hostLossTimer);
    }
    this.runtimes.delete(roomCode);
    this.rm.destroyRoom(roomCode);
  }

  // ==========================================================================
  // DIFFUSION D'ÉTAT
  // ==========================================================================

  broadcastRoomState(roomCode: string): void {
    const room = this.rm.getRoom(roomCode);
    if (!room) return;
    const type = room.currentRoundType;

    this.emitter.toHost(room.roomCode, 'host:room_state', {
      roomCode: room.roomCode,
      phase: room.phase,
      currentRoundIndex: room.currentRoundIndex,
      totalRounds: room.totalRounds,
      currentRoundType: type,
      loserPickerSlot: room.loserPickerSlot,
      loserPickOptions: room.loserPickOptions,
      onTheSpotTargetSlot: room.onTheSpotTargetSlot,
      bombHolderSlot: room.bombHolderSlot,
      pieTargetCursorSlot: room.pieTargetCursorSlot,
      roomPoolPackCount: room.packTitlesPool.length,
      roomPoolQuestionCount: room.questionPool.length,
      awards: room.awards,
      winnerSlot: room.winnerSlot,
      questionInRound: room.questionsPlayedInRound,
      roundQuestionQuota: type ? this.roundQuota(room, type) : undefined,
      teaserSubTheme:
        room.phase === 'HIGH_STAKES_BET' ? (this.currentQuestion(room)?.subTheme ?? null) : null,
      pointStealTargetOptions: room.pointStealTargetOptions,
      players: Array.from(room.players.values()).map(
        ({ socketId: _s, reconnectToken: _t, tauntCount: _c, ...publicState }) => publicState
      ),
    });

    for (const [slotIndex, player] of room.players.entries()) {
      if (player.socketId && player.isConnected) {
        this.emitter.toController(
          player.socketId,
          this.rm.computeControllerSyncState(room, slotIndex)
        );
      }
    }
  }

  // ==========================================================================
  // ENCHAÎNEMENT DES MANCHES
  // ==========================================================================

  private roundQuota(room: ActiveRoom, type: RoundType): number {
    if (type === 'ON_THE_SPOT') {
      return Math.max(1, Math.min(ROUND_QUESTION_QUOTAS.ON_THE_SPOT, this.connectedSlots(room).length));
    }
    return ROUND_QUESTION_QUOTAS[type];
  }

  private isRoundOver(room: ActiveRoom): boolean {
    if (room.phase === 'ROUND_LEADERBOARD') return true;
    const type = room.currentRoundType ?? 'POINT_BUILDER';
    if (type === 'PIE_FIGHT') {
      const survivors = Array.from(room.players.values()).filter(
        (p) => (p.roundMeta?.lives ?? 2) > 0
      );
      if (survivors.length <= 1) return true;
    }
    return room.questionsPlayedInRound >= this.roundQuota(room, type);
  }

  private endRound(room: ActiveRoom): void {
    this.clearAllTimers(this.runtime(room.roomCode));
    const type = room.currentRoundType;

    if (type === 'FINAL_COUNTDOWN' || type === 'FINAL_FLASHPOINT') {
      // Garde-fou du quota de Finale : le socle le plus haut l'emporte
      room.winnerSlot = this.highestPillarSlot(room);
      this.finishGame(room);
      return;
    }

    if (room.currentRoundIndex >= room.totalRounds) {
      this.beginFinal(room);
      return;
    }

    this.beginLoserPick(room);
  }

  private beginLoserPick(room: ActiveRoom): void {
    const options = this.buildLoserPickOptions(room);
    this.rm.startLoserPickRound(room.roomCode, options);
    this.startWindow(room, 'LOSER_PICK_ROUND', PHASE_DURATIONS_MS.LOSER_PICK, () => {
      if (room.phase !== 'LOSER_PICK_ROUND') return;
      const autoColor = Math.floor(this.random() * room.loserPickOptions.length) as BuzzerColor;
      this.applyLoserPick(room, room.loserPickerSlot ?? 0, autoColor);
    });
    this.broadcastRoomState(room.roomCode);
  }

  private buildLoserPickOptions(room: ActiveRoom): LoserPickOption[] {
    const multiplayer = this.connectedSlots(room).length >= 2;
    let candidates = REGULAR_ROUNDS.filter(
      (t) => (multiplayer || !MULTIPLAYER_ONLY_ROUNDS.includes(t)) && t !== room.currentRoundType
    );
    if (candidates.length < 4) {
      candidates = REGULAR_ROUNDS.filter((t) => multiplayer || !MULTIPLAYER_ONLY_ROUNDS.includes(t));
    }

    const offset = Math.floor(this.random() * candidates.length);
    const packs = room.packTitlesPool.length > 0 ? room.packTitlesPool : ['Pack du Salon'];
    return [0, 1, 2, 3].map((i) => ({
      roundType: candidates[(offset + i) % candidates.length] ?? 'POINT_BUILDER',
      packTitle: packs[(offset + i) % packs.length] ?? 'Pack du Salon',
    }));
  }

  private applyLoserPick(room: ActiveRoom, slotIndex: number, color: BuzzerColor): void {
    const picked = this.rm.handleLoserPickSelection(room.roomCode, slotIndex, color);
    if (!picked) return;
    this.clearPhaseTimer(this.runtime(room.roomCode));
    this.launchNextQuestion(room);
  }

  private beginFinal(room: ActiveRoom): void {
    this.rm.snapshotRanksBeforeFinal(room.roomCode);
    this.rm.initRoundState(room.roomCode, 'FINAL_COUNTDOWN');
    this.launchNextQuestion(room);
  }

  private finishGame(room: ActiveRoom): void {
    const rt = this.runtime(room.roomCode);
    if (rt.gameFinished) return;
    rt.gameFinished = true;
    this.clearAllTimers(rt);
    void this.runAwardsCeremony(room.roomCode);
  }

  private async runAwardsCeremony(roomCode: string): Promise<void> {
    const ceremony = await this.rm.finalizeCeremonyAndRivalries(roomCode, this.repos);
    if (!ceremony) return;
    this.emitter.toHost(roomCode, 'host:awards_ceremony', {
      winnerSlot: ceremony.winnerSlot,
      awards: ceremony.awards,
    });
    void this.presenter.streamUtterance((event, payload) => this.emitPresenter(roomCode, event, payload), {
      kind: 'AWARDS_INTRO',
    });
    this.broadcastRoomState(roomCode);
  }

  // ==========================================================================
  // CYCLE D'UNE QUESTION
  // ==========================================================================

  private launchNextQuestion(room: ActiveRoom): void {
    const rt = this.runtime(room.roomCode);
    this.clearPhaseTimer(rt);
    this.clearTimer(rt, 'watchdogTimer');
    this.clearTimer(rt, 'nextQuestionTimer');

    const type = room.currentRoundType ?? 'POINT_BUILDER';
    const qIdx = room.currentQuestionIndex + 1;
    room.questionsPlayedInRound += 1;

    if (type === 'HIGH_STAKES') {
      this.rm.startHighStakesBetPhase(room.roomCode);
      room.currentQuestionIndex = qIdx;
      this.startWindow(room, 'HIGH_STAKES_BET', PHASE_DURATIONS_MS.HIGH_STAKES_BET, () => {
        this.openQuestion(room, qIdx, PHASE_DURATIONS_MS.HIGH_STAKES_QUESTION);
      });
      this.broadcastRoomState(room.roomCode);
      return;
    }

    if (type === 'ON_THE_SPOT') {
      const targets = this.connectedSlots(room);
      const target = targets[(room.questionsPlayedInRound - 1) % Math.max(1, targets.length)] ?? 0;
      this.rm.startOnTheSpotVotePhase(room.roomCode, target);
      room.currentQuestionIndex = qIdx;
      this.startWindow(room, 'ON_THE_SPOT_VOTE', PHASE_DURATIONS_MS.ON_THE_SPOT_VOTE, () => {
        this.openQuestion(room, qIdx, PHASE_DURATIONS_MS.ANSWER);
      });
      this.broadcastRoomState(room.roomCode);
      return;
    }

    if (type === 'FINAL_COUNTDOWN') {
      const tallest = Math.max(
        0,
        ...Array.from(room.players.values()).map((p) => p.roundMeta?.pillarHeightSec ?? 0)
      );
      this.openQuestion(room, qIdx, Math.ceil(tallest * 1000));
      return;
    }

    if (type === 'PASS_THE_BOMB') {
      // La mèche est secrète : aucun chrono affiché, c'est elle qui fait office de minuteur
      this.openQuestion(room, qIdx, null);
      return;
    }

    this.openQuestion(room, qIdx, PHASE_DURATIONS_MS.ANSWER);
  }

  private openQuestion(room: ActiveRoom, qIdx: number, answerWindowMs: number | null): void {
    const q = this.questionAt(room, qIdx);
    if (!q) return;
    const type = room.currentRoundType ?? 'POINT_BUILDER';
    const rt = this.runtime(room.roomCode);
    this.clearPhaseTimer(rt);

    this.rm.prepareQuestion(room.roomCode, type, qIdx);
    rt.answerWindowMs = answerWindowMs;
    rt.answerDeadlineAt = null;
    rt.pausedRemainingMs = null;

    const ranked = Array.from(room.players.values()).sort((a, b) => b.score - a.score);
    void this.presenter.streamUtterance(
      (event, payload) => this.emitPresenter(room.roomCode, event, payload),
      {
        kind: 'QUESTION_INTRO',
        subTheme: q.subTheme,
        roundType: type,
        leaderName: ranked[0]?.displayName,
        lastPlaceName: ranked[ranked.length - 1]?.displayName,
        fallbackText: q.presenterIntro,
        ttsCacheKey: q.ttsCacheKey ?? `q-intro-${q.id}`,
      }
    );

    // Anti-Triche strict : correctIndex n'est JAMAIS envoyé dans host:question_show
    this.emitter.toHost(room.roomCode, 'host:question_show', {
      questionId: q.id,
      roundNumber: Math.max(1, room.currentRoundIndex),
      questionIndexInRound: room.questionsPlayedInRound,
      subTheme: q.subTheme,
      format: q.format,
      prompt: q.prompt,
      choices: q.choices,
      mediaUrl: q.mediaKey ? this.repos.media.getPublicUrl(q.mediaKey) : undefined,
      timerDurationMs: answerWindowMs ?? 0,
    });
    this.broadcastRoomState(room.roomCode);

    if (type === 'PASS_THE_BOMB') {
      this.rm.markReadyForTimer(room.roomCode, room.phase);
      this.armBombFuse(room);
      return;
    }

    // TIME-01 : on attend host:ready_for_timer, avec démarrage automatique en secours
    rt.watchdogTimer = setTimeout(() => {
      this.startAnswerTimer(room.roomCode);
    }, PHASE_DURATIONS_MS.TIMER_WATCHDOG);
  }

  private startAnswerTimer(roomCode: string): void {
    const room = this.rm.getRoom(roomCode);
    if (!room) return;
    if (room.phase !== 'QUESTION_ACTIVE' && room.phase !== 'FINAL_FLASHPOINT') return;
    // TIME-01 : idempotent, un second signal de la TV ne rallonge pas la fenêtre
    if (room.questionOpenedAtMs !== null) return;

    const rt = this.runtime(roomCode);
    if (rt.answerWindowMs === null) return;
    this.clearTimer(rt, 'watchdogTimer');
    this.rm.markReadyForTimer(roomCode, room.phase);
    this.armAnswerDeadline(room, rt.answerWindowMs);
    this.emitter.toHost(roomCode, 'host:timer_started', {
      phase: room.phase,
      durationMs: rt.answerWindowMs,
      questionId: this.currentQuestion(room)?.id,
    });
  }

  private armAnswerDeadline(room: ActiveRoom, durationMs: number): void {
    const rt = this.runtime(room.roomCode);
    this.clearPhaseTimer(rt);
    rt.answerDeadlineAt = Date.now() + durationMs;
    rt.phaseTimer = setTimeout(() => this.onAnswerWindowElapsed(room), durationMs);
  }

  private onAnswerWindowElapsed(room: ActiveRoom): void {
    if (room.phase === 'FINAL_FLASHPOINT') {
      // Mort subite : personne n'a buzzé, nouvelle question éclair
      this.launchNextQuestion(room);
      return;
    }
    if (room.phase === 'QUESTION_ACTIVE') {
      this.revealQuestion(room);
    }
  }

  private remainingAnswerMs(room: ActiveRoom): number {
    const rt = this.runtime(room.roomCode);
    if (rt.answerDeadlineAt === null) return rt.answerWindowMs ?? PHASE_DURATIONS_MS.ANSWER;
    return Math.max(0, rt.answerDeadlineAt - Date.now());
  }

  private handleQuestionAnswer(room: ActiveRoom, slotIndex: number, color: BuzzerColor): void {
    const type = room.currentRoundType ?? 'POINT_BUILDER';
    if (type === 'PASS_THE_BOMB') {
      this.handleBombAnswer(room, slotIndex, color);
      return;
    }
    // Manches au Buzzer Rouge : il faut d'abord prendre la main
    if (BUZZER_ROUNDS.includes(type)) return;
    if (type === 'ON_THE_SPOT' && room.onTheSpotTargetSlot !== slotIndex) return;
    if (type === 'FINAL_COUNTDOWN' && (room.players.get(slotIndex)?.roundMeta?.pillarHeightSec ?? 0) <= 0) {
      return;
    }
    if (room.answers.has(slotIndex)) return; // Premier appui verrouillé

    const reactionSec = Math.max(0, (Date.now() - (room.questionOpenedAtMs ?? Date.now())) / 1000);
    room.answers.set(slotIndex, { color, reactionSec });
    const player = room.players.get(slotIndex);
    if (player) player.riveState = 2;

    this.emitter.toHost(room.roomCode, 'host:avatar_trigger', { slotIndex, riveState: 2 });

    if (this.isAnswerWindowComplete(room)) {
      this.revealQuestion(room);
    } else {
      this.broadcastRoomState(room.roomCode);
    }
  }

  private isAnswerWindowComplete(room: ActiveRoom): boolean {
    const type = room.currentRoundType;
    if (type === 'ON_THE_SPOT') {
      return room.onTheSpotTargetSlot !== null && room.answers.has(room.onTheSpotTargetSlot);
    }
    const expected = this.connectedSlots(room).filter(
      (slot) =>
        type !== 'FINAL_COUNTDOWN' || (room.players.get(slot)?.roundMeta?.pillarHeightSec ?? 0) > 0
    );
    return expected.length > 0 && expected.every((slot) => room.answers.has(slot));
  }

  /**
   * Clôture d'une question à réponse directe (tout le monde a répondu ou chrono écoulé).
   */
  private revealQuestion(room: ActiveRoom): void {
    const rt = this.runtime(room.roomCode);
    this.clearPhaseTimer(rt);
    this.clearTimer(rt, 'watchdogTimer');

    const q = this.currentQuestion(room);
    if (!q) return;
    const before = this.snapshotScores(room);
    const type = room.currentRoundType ?? 'POINT_BUILDER';

    if (type === 'FINAL_COUNTDOWN') {
      this.revealFinalCountdown(room, q, before);
      return;
    }

    if (type === 'ON_THE_SPOT' && room.onTheSpotTargetSlot !== null) {
      const targetAns = room.answers.get(room.onTheSpotTargetSlot);
      const isCorrect = targetAns?.color === q.correctIndex;
      if (targetAns) {
        this.rm.recordAnswerTelemetry(room.roomCode, room.onTheSpotTargetSlot, isCorrect, targetAns.reactionSec, 0);
      }
      this.rm.resolveOnTheSpotTurn(room.roomCode, isCorrect);
    } else if (BUZZER_ROUNDS.includes(type)) {
      // Personne n'a pris la main à temps : aucun point
      room.phase = 'QUESTION_REVEAL';
    } else {
      room.phase = 'QUESTION_REVEAL';
      for (const [slotIndex, player] of room.players.entries()) {
        const ans = room.answers.get(slotIndex);
        const isCorrect = ans?.color === q.correctIndex;
        let stakesLoss = 0;

        if (type === 'FASTEST_FINGER') {
          player.score += ScoringMath.fastestFinger(isCorrect, ans?.reactionSec ?? 10);
        } else if (type === 'HIGH_STAKES') {
          const bet = (player.roundMeta?.stakeBet ?? 50) as 50 | 100 | 250 | 500;
          const delta = ScoringMath.highStakes(isCorrect, bet, player.score);
          player.score += delta;
          if (delta < 0) stakesLoss = Math.abs(delta);
        } else if (type === 'BOILING_POINT') {
          this.rm.applyBoilingPointAnswer(room.roomCode, slotIndex, isCorrect);
        } else {
          player.score += ScoringMath.pointBuilder(isCorrect);
        }

        if (ans) {
          this.rm.recordAnswerTelemetry(room.roomCode, slotIndex, isCorrect, ans.reactionSec, stakesLoss);
        }
        player.riveState = isCorrect ? 4 : 5;
      }
    }

    this.emitReveal(room, q, before);
    this.broadcastRoomState(room.roomCode);
  }

  private revealFinalCountdown(room: ActiveRoom, q: QuestionEntity, before: Map<number, number>): void {
    const resultsBySlot: Record<number, { isCorrect: boolean; reactionSec: number }> = {};
    for (const [slotIndex, ans] of room.answers.entries()) {
      const isCorrect = ans.color === q.correctIndex;
      resultsBySlot[slotIndex] = { isCorrect, reactionSec: ans.reactionSec };
      this.rm.recordAnswerTelemetry(room.roomCode, slotIndex, isCorrect, ans.reactionSec, 0);
    }

    const res = this.rm.resolveFinalCountdownQuestion(room.roomCode, resultsBySlot);
    this.emitReveal(room, q, before);

    if (res?.winnerSlot !== null && res?.winnerSlot !== undefined) {
      this.finishGame(room);
      return;
    }
    if (res?.triggeredFlashpoint) {
      // FIN-01 : égalité parfaite des derniers finalistes -> question éclair immédiate
      this.launchNextQuestion(room);
      return;
    }
    if (res && res.aliveSlots.length === 0) {
      // Finale solo ou déconnexions : le meilleur score l'emporte
      room.winnerSlot = null;
      this.finishGame(room);
      return;
    }

    room.phase = 'QUESTION_REVEAL';
    this.broadcastRoomState(room.roomCode);
  }

  // ==========================================================================
  // MANCHES AU BUZZER ROUGE (Stop ou Encore, Entartage, Éclair)
  // ==========================================================================

  private resolveBuzzDecision(room: ActiveRoom, slotIndex: number, color: BuzzerColor): void {
    const q = this.currentQuestion(room);
    if (!q) return;
    const rt = this.runtime(room.roomCode);
    this.clearPhaseTimer(rt);
    const before = this.snapshotScores(room);
    const type = room.currentRoundType;

    if (type === 'POINT_STEALER') {
      const res = this.rm.handlePointStealerDecision(room.roomCode, slotIndex, color, q.correctIndex);
      this.rm.recordAnswerTelemetry(room.roomCode, slotIndex, color === q.correctIndex, 0, 0);

      if (res.outcome === 'REOPENED') {
        const remaining = Math.max(
          PHASE_DURATIONS_MS.MIN_REOPEN_WINDOW,
          rt.pausedRemainingMs ?? PHASE_DURATIONS_MS.ANSWER
        );
        rt.pausedRemainingMs = null;
        this.armAnswerDeadline(room, remaining);
        this.emitter.toHost(room.roomCode, 'host:timer_started', {
          phase: 'QUESTION_ACTIVE',
          durationMs: remaining,
          questionId: q.id,
        });
        this.broadcastRoomState(room.roomCode);
        return;
      }

      if (res.outcome === 'SELECT_TARGET') {
        this.startWindow(room, 'POINT_STEAL_TARGET', PHASE_DURATIONS_MS.POINT_STEAL_TARGET, () => {
          if (room.phase === 'POINT_STEAL_TARGET') this.applyStealTarget(room, slotIndex, 0);
        });
        this.broadcastRoomState(room.roomCode);
        return;
      }

      this.emitReveal(room, q, before);
      this.broadcastRoomState(room.roomCode);
      return;
    }

    if (type === 'PIE_FIGHT') {
      const aim = this.rm.handlePieFightAnswer(room.roomCode, slotIndex, color, q.correctIndex);
      this.rm.recordAnswerTelemetry(room.roomCode, slotIndex, color === q.correctIndex, 0, 0);
      if (aim.enteredAiming) {
        this.startPieAiming(room, slotIndex);
      } else {
        this.emitReveal(room, q, before);
      }
      this.broadcastRoomState(room.roomCode);
      return;
    }

    if (type === 'FINAL_FLASHPOINT') {
      this.rm.resolveFlashpointDecision(room.roomCode, slotIndex, color === q.correctIndex);
      this.emitReveal(room, q, before);
      this.finishGame(room);
    }
  }

  private applyStealTarget(room: ActiveRoom, slotIndex: number, color: BuzzerColor): void {
    const q = this.currentQuestion(room);
    if (!q) return;
    const before = this.snapshotScores(room);
    if (!this.rm.handlePointStealTargetSelection(room.roomCode, slotIndex, color)) return;
    this.clearPhaseTimer(this.runtime(room.roomCode));
    this.emitReveal(room, q, before);
    this.broadcastRoomState(room.roomCode);
  }

  private startPieAiming(room: ActiveRoom, shooterSlot: number): void {
    if (room.pieAimIntervalTimer) clearInterval(room.pieAimIntervalTimer);
    room.pieAimIntervalTimer = setInterval(() => {
      const nextTarget = this.rm.advancePieTargetCursor(room.roomCode);
      if (nextTarget !== null) {
        this.emitter.toHost(room.roomCode, 'host:target_cursor_move', {
          attackerSlot: shooterSlot,
          currentTargetSlot: nextTarget,
        });
      }
    }, PHASE_DURATIONS_MS.PIE_CURSOR_STEP);

    this.startWindow(room, 'PIE_AIMING', PHASE_DURATIONS_MS.PIE_AIM_WINDOW, () => {
      if (room.phase === 'PIE_AIMING') this.throwPie(room, shooterSlot);
    });
  }

  private throwPie(room: ActiveRoom, shooterSlot: number): void {
    const q = this.currentQuestion(room);
    if (!q) return;
    const before = this.snapshotScores(room);
    const hit = this.rm.handlePieThrow(room.roomCode, shooterSlot);
    if (!hit) return;
    this.clearPhaseTimer(this.runtime(room.roomCode));
    this.emitter.toHost(room.roomCode, 'host:avatar_trigger', {
      slotIndex: hit.targetSlot,
      trigger: 'Hit_Pie',
      riveState: 5,
    });
    this.emitReveal(room, q, before);
    this.broadcastRoomState(room.roomCode);
  }

  // ==========================================================================
  // MANCHE 5 : LA BOMBE (mèche secrète en temps réel)
  // ==========================================================================

  private armBombFuse(room: ActiveRoom): void {
    const rt = this.runtime(room.roomCode);
    this.clearTimer(rt, 'bombFuseTimer');
    rt.bombQuestionStartedAt = Date.now();
    const fuseMs = Math.max(0, room.bombFuseRemainingMs ?? 0);
    rt.bombFuseTimer = setTimeout(() => this.explodeBomb(room), fuseMs);
  }

  /** Consomme sur la mèche le temps écoulé depuis l'ouverture de la question. */
  private burnFuse(room: ActiveRoom): void {
    const rt = this.runtime(room.roomCode);
    this.clearTimer(rt, 'bombFuseTimer');
    if (rt.bombQuestionStartedAt !== null && room.bombFuseRemainingMs !== null) {
      room.bombFuseRemainingMs = Math.max(
        0,
        room.bombFuseRemainingMs - (Date.now() - rt.bombQuestionStartedAt)
      );
    }
    rt.bombQuestionStartedAt = null;
  }

  private handleBombAnswer(room: ActiveRoom, slotIndex: number, color: BuzzerColor): void {
    if (room.bombHolderSlot !== slotIndex) return;
    const q = this.currentQuestion(room);
    if (!q) return;

    this.burnFuse(room);
    const before = this.snapshotScores(room);
    const isCorrect = color === q.correctIndex;
    this.rm.recordAnswerTelemetry(room.roomCode, slotIndex, isCorrect, 0, 0);
    const step = this.rm.handleBombHolderAnswer(room.roomCode, slotIndex, isCorrect);
    if (!step) return;

    if (step.exploded) {
      this.emitter.toHost(room.roomCode, 'host:avatar_trigger', {
        slotIndex,
        trigger: 'Bomb_Explode',
        riveState: 5,
      });
      this.emitReveal(room, q, before);
      this.broadcastRoomState(room.roomCode);
      return;
    }

    room.phase = 'QUESTION_REVEAL';
    this.emitReveal(room, q, before);
    this.broadcastRoomState(room.roomCode);

    // Flux continu : la question suivante part seule
    const rt = this.runtime(room.roomCode);
    this.clearTimer(rt, 'nextQuestionTimer');
    rt.nextQuestionTimer = setTimeout(() => {
      if (room.phase === 'QUESTION_REVEAL' && room.currentRoundType === 'PASS_THE_BOMB') {
        if (this.isRoundOver(room)) {
          this.endRound(room);
        } else {
          this.launchNextQuestion(room);
        }
      }
    }, PHASE_DURATIONS_MS.BOMB_NEXT_QUESTION);
  }

  private explodeBomb(room: ActiveRoom): void {
    const q = this.currentQuestion(room);
    const before = this.snapshotScores(room);
    const res = this.rm.explodeBomb(room.roomCode);
    if (!res) return;
    this.runtime(room.roomCode).bombQuestionStartedAt = null;
    this.emitter.toHost(room.roomCode, 'host:avatar_trigger', {
      slotIndex: res.holderSlot,
      trigger: 'Bomb_Explode',
      riveState: 5,
    });
    if (q) this.emitReveal(room, q, before);
    this.broadcastRoomState(room.roomCode);
  }

  // ==========================================================================
  // OUTILS
  // ==========================================================================

  /** Ouvre une fenêtre temps réel nommée (chrono serveur + compte à rebours sur la TV). */
  private startWindow(room: ActiveRoom, phase: RoomPhase, durationMs: number, onElapsed: () => void): void {
    const rt = this.runtime(room.roomCode);
    this.clearPhaseTimer(rt);
    rt.phaseTimer = setTimeout(onElapsed, durationMs);
    this.emitter.toHost(room.roomCode, 'host:timer_started', { phase, durationMs });
  }

  private emitReveal(room: ActiveRoom, q: QuestionEntity, before: Map<number, number>): void {
    const scoreDeltas: Record<number, number> = {};
    const updatedScores: Record<number, number> = {};
    for (const [slotIndex, player] of room.players.entries()) {
      scoreDeltas[slotIndex] = player.score - (before.get(slotIndex) ?? player.score);
      updatedScores[slotIndex] = player.score;
    }

    this.emitter.toHost(room.roomCode, 'host:question_reveal', {
      questionId: q.id,
      correctIndex: q.correctIndex,
      scoreDeltas,
      updatedScores,
    });

    const winners = Array.from(room.players.values()).filter(
      (p) => (scoreDeltas[p.slotIndex] ?? 0) > 0
    );
    const lastPlace = Array.from(room.players.values()).sort((a, b) => a.score - b.score)[0];
    void this.presenter.streamUtterance(
      (event, payload) => this.emitPresenter(room.roomCode, event, payload),
      {
        kind: 'QUESTION_REVEAL',
        winnersNames: winners.map((w) => w.displayName),
        lastPlaceName: lastPlace?.displayName,
      }
    );
  }

  private emitPresenter(
    roomCode: string,
    event: 'host:presenter_speak_start' | 'host:presenter_audio_chunk' | 'host:presenter_speak_end',
    payload: unknown
  ): void {
    if (event === 'host:presenter_speak_start') {
      this.emitter.toHost(roomCode, event, payload as HostPayload<'host:presenter_speak_start'>);
    } else if (event === 'host:presenter_audio_chunk') {
      this.emitter.toHost(roomCode, event, payload as HostPayload<'host:presenter_audio_chunk'>);
    } else {
      this.emitter.toHost(roomCode, event, payload as HostPayload<'host:presenter_speak_end'>);
    }
  }

  private snapshotScores(room: ActiveRoom): Map<number, number> {
    return new Map(Array.from(room.players.entries()).map(([slot, p]) => [slot, p.score]));
  }

  private questionAt(room: ActiveRoom, qIdx: number): QuestionEntity | undefined {
    if (room.questionPool.length === 0) return undefined;
    return room.questionPool[qIdx % room.questionPool.length];
  }

  private currentQuestion(room: ActiveRoom): QuestionEntity | undefined {
    return this.questionAt(room, Math.max(0, room.currentQuestionIndex));
  }

  private wrongColorFor(room: ActiveRoom): BuzzerColor {
    const correct = this.currentQuestion(room)?.correctIndex ?? 0;
    return ((correct + 1) % 4) as BuzzerColor;
  }

  private connectedSlots(room: ActiveRoom): number[] {
    return Array.from(room.players.entries())
      .filter(([, p]) => p.isConnected)
      .map(([slot]) => slot)
      .sort((a, b) => a - b);
  }

  private highestPillarSlot(room: ActiveRoom): number | null {
    let best: { slot: number; height: number } | null = null;
    for (const [slot, p] of room.players.entries()) {
      const h = p.roundMeta?.pillarHeightSec ?? 0;
      if (!best || h > best.height) best = { slot, height: h };
    }
    return best && best.height > 0 ? best.slot : null;
  }

  private runtime(roomCode: string): RoomRuntime {
    let rt = this.runtimes.get(roomCode);
    if (!rt) {
      rt = {
        answerWindowMs: null,
        answerDeadlineAt: null,
        pausedRemainingMs: null,
        bombQuestionStartedAt: null,
        gameFinished: false,
      };
      this.runtimes.set(roomCode, rt);
    }
    return rt;
  }

  private clearTimer(
    rt: RoomRuntime,
    key: 'phaseTimer' | 'watchdogTimer' | 'bombFuseTimer' | 'nextQuestionTimer'
  ): void {
    const timer = rt[key];
    if (timer) clearTimeout(timer);
    rt[key] = undefined;
  }

  private clearPhaseTimer(rt: RoomRuntime): void {
    this.clearTimer(rt, 'phaseTimer');
    rt.answerDeadlineAt = null;
  }

  private clearAllTimers(rt: RoomRuntime): void {
    this.clearPhaseTimer(rt);
    this.clearTimer(rt, 'watchdogTimer');
    this.clearTimer(rt, 'bombFuseTimer');
    this.clearTimer(rt, 'nextQuestionTimer');
  }
}
