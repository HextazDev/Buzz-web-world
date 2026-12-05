import { defineStore } from 'pinia';
import { reactive, ref } from 'vue';
import { io, type Socket } from 'socket.io-client';
import type {
  AwardedBuzzTitle,
  BuzzerColor,
  HostToServerEvents,
  PlayerSlotState,
  PresenterMood,
  QuestionFormat,
  RoomPhase,
  RoundType,
  ServerToHostEvents,
} from '@buzz/shared';
import { pcmStreamPlayer } from '../services/pcmStreamPlayer.js';
import { soundManager } from '../services/soundManager.js';

export interface ActiveHostQuestion {
  questionId: string;
  roundNumber: number;
  questionIndexInRound: number;
  subTheme: string;
  format: QuestionFormat;
  prompt: string;
  choices: [string, string, string, string];
  mediaUrl?: string;
  timerDurationMs: number;
}

const HOST_SESSION_KEY = 'buzz:hostSession';

interface HostSession {
  roomCode: string;
  hostToken: string;
}

/** sessionStorage : survit au rechargement de l'onglet TV, pas à sa fermeture. */
function loadHostSession(): HostSession | null {
  if (typeof sessionStorage === 'undefined') return null;
  const raw = sessionStorage.getItem(HOST_SESSION_KEY);
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    sessionStorage.removeItem(HOST_SESSION_KEY);
    return null;
  }
  if (
    typeof parsed === 'object' &&
    parsed !== null &&
    typeof (parsed as HostSession).roomCode === 'string' &&
    typeof (parsed as HostSession).hostToken === 'string'
  ) {
    return parsed as HostSession;
  }
  return null;
}

function saveHostSession(session: HostSession): void {
  if (typeof sessionStorage === 'undefined') return;
  sessionStorage.setItem(HOST_SESSION_KEY, JSON.stringify(session));
}

function clearHostSession(): void {
  if (typeof sessionStorage === 'undefined') return;
  sessionStorage.removeItem(HOST_SESSION_KEY);
}

export const useHostStore = defineStore('host', () => {
  const isShowStarted = ref(false);
  const roomCode = ref('----');
  const joinUrl = ref('');
  const currentPhase = ref<RoomPhase>('LOBBY');
  const currentRoundIndex = ref(0);
  const totalRounds = ref(5);
  const currentRoundType = ref<RoundType | undefined>(undefined);
  const loserPickerSlot = ref<number | null>(null);
  const loserPickOptions = ref<Array<{ roundType: RoundType; packTitle: string }>>([]);
  const onTheSpotTargetSlot = ref<number | null>(null);
  const bombHolderSlot = ref<number | null>(null);
  const pieTargetCursorSlot = ref<number | null>(null);
  const roomPoolPackCount = ref(2);
  const roomPoolQuestionCount = ref(24);
  const awards = ref<AwardedBuzzTitle[]>([]);
  const winnerSlot = ref<number | null>(null);
  const questionInRound = ref(0);
  const roundQuestionQuota = ref(0);
  const teaserSubTheme = ref<string | null>(null);
  const pointStealTargetOptions = ref<number[]>([]);

  /** Compte à rebours de la fenêtre serveur en cours (réponse, choix du perdant, mise, vote...). */
  const timerPhase = ref<RoomPhase | null>(null);
  const timerDurationMs = ref(0);
  const timerEndsAt = ref<number | null>(null);
  /** HOST-01 : la TV a perdu le serveur ; Socket.io se reconnecte puis reprend le salon. */
  const connectionLost = ref(false);

  const players = ref<PlayerSlotState[]>([]);
  const presenterSubtitle = ref('Bienvenue sur le plateau de Buzz! Web World !');
  const presenterMood = ref<PresenterMood>(0);
  const isPresenterSpeaking = ref(false);
  const mouthOpen = ref(0);

  const currentQuestion = ref<ActiveHostQuestion | null>(null);
  const revealedCorrectIndex = ref<BuzzerColor | null>(null);
  const lastScoreDeltas = ref<Record<number, number>>({});

  const flashingSlots = reactive<Record<number, boolean>>({});
  const lastAvatarTrigger = reactive<
    Record<number, 'Hit_Pie' | 'Bomb_Hold' | 'Bomb_Explode' | 'Slime_Drop' | undefined>
  >({});

  let socket: Socket<ServerToHostEvents, HostToServerEvents> | null = null;
  let lipSyncRafId: number | null = null;

  function getPlayerAtSlot(slotIndex: number): PlayerSlotState | undefined {
    return players.value.find((p) => p.slotIndex === slotIndex);
  }

  function applyRoomState(state: Parameters<ServerToHostEvents['host:room_state']>[0]) {
    roomCode.value = state.roomCode;
    currentPhase.value = state.phase;
    currentRoundIndex.value = state.currentRoundIndex;
    totalRounds.value = state.totalRounds;
    currentRoundType.value = state.currentRoundType;
    loserPickerSlot.value = state.loserPickerSlot ?? null;
    loserPickOptions.value = state.loserPickOptions ?? [];
    onTheSpotTargetSlot.value = state.onTheSpotTargetSlot ?? null;
    bombHolderSlot.value = state.bombHolderSlot ?? null;
    pieTargetCursorSlot.value = state.pieTargetCursorSlot ?? null;
    if (state.roomPoolPackCount !== undefined) roomPoolPackCount.value = state.roomPoolPackCount;
    if (state.roomPoolQuestionCount !== undefined) {
      roomPoolQuestionCount.value = state.roomPoolQuestionCount;
    }
    if (state.awards !== undefined) awards.value = state.awards;
    if (state.winnerSlot !== undefined) winnerSlot.value = state.winnerSlot;
    questionInRound.value = state.questionInRound ?? 0;
    roundQuestionQuota.value = state.roundQuestionQuota ?? 0;
    teaserSubTheme.value = state.teaserSubTheme ?? null;
    pointStealTargetOptions.value = state.pointStealTargetOptions ?? [];
    if (state.phase === 'LOBBY' && currentQuestion.value !== null) {
      // Revanche (ORCH-14) : retour au lobby, on efface la dernière question
      currentQuestion.value = null;
      revealedCorrectIndex.value = null;
      lastScoreDeltas.value = {};
    }
    if (timerPhase.value !== null && timerPhase.value !== state.phase) {
      // La fenêtre chronométrée est close dès que la phase change
      stopTimer();
    }
    players.value = state.players;
  }

  function applyTimerStarted(p: Parameters<ServerToHostEvents['host:timer_started']>[0]) {
    timerPhase.value = p.phase;
    timerDurationMs.value = p.durationMs;
    timerEndsAt.value = Date.now() + p.durationMs;
  }

  function stopTimer() {
    timerPhase.value = null;
    timerEndsAt.value = null;
  }

  function applyQuestionShow(q: Parameters<ServerToHostEvents['host:question_show']>[0]) {
    stopTimer();
    revealedCorrectIndex.value = null;
    lastScoreDeltas.value = {};
    currentQuestion.value = { ...q };

    // TIME-01 : Signal host:ready_for_timer dès que l'introduction / affichage est prêt
    setTimeout(() => {
      socket?.emit('host:ready_for_timer', {
        phase: currentPhase.value,
        questionId: q.questionId,
      });
    }, 350);
  }

  function applyQuestionReveal(rev: Parameters<ServerToHostEvents['host:question_reveal']>[0]) {
    stopTimer();
    revealedCorrectIndex.value = rev.correctIndex;
    lastScoreDeltas.value = rev.scoreDeltas;
    soundManager.playStudioEffect('Reveal');
  }

  function startLipSyncLoop() {
    const analyser = soundManager.getAnalyserNode();
    if (!analyser || typeof requestAnimationFrame === 'undefined') return;
    const dataArray = new Uint8Array(analyser.frequencyBinCount);

    const updateMouth = () => {
      const activeAnalyser = soundManager.getAnalyserNode();
      if (activeAnalyser) {
        activeAnalyser.getByteTimeDomainData(dataArray);
        let sumSquares = 0;
        for (let i = 0; i < dataArray.length; i++) {
          const normalized = (dataArray[i]! - 128) / 128;
          sumSquares += normalized * normalized;
        }
        const rms = Math.sqrt(sumSquares / dataArray.length);
        mouthOpen.value = Math.min(1.0, rms * 4.5);
      }
      lipSyncRafId = requestAnimationFrame(updateMouth);
    };

    lipSyncRafId = requestAnimationFrame(updateMouth);
  }

  async function initializeTvShow(format: 'SHORT' | 'NORMAL' | 'LONG' | 'CUSTOM' = 'NORMAL') {
    await soundManager.unlockAudio();
    startLipSyncLoop();
    isShowStarted.value = true;

    const serverUrl = import.meta.env.VITE_SERVER_URL || 'http://localhost:3456';
    socket?.disconnect();
    socket = io(serverUrl);

    const createRoom = () => {
      resetGameView();
      socket?.emit('host:create_room', { format }, (res) => {
        roomCode.value = res.roomCode;
        joinUrl.value = res.joinUrl;
        saveHostSession({ roomCode: res.roomCode, hostToken: res.hostToken });
      });
    };

    socket.on('disconnect', () => {
      connectionLost.value = true;
    });

    // HOST-01 : à chaque (re)connexion, on reprend notre salon avant d'en créer un nouveau
    socket.on('connect', () => {
      connectionLost.value = false;
      const session = loadHostSession();
      if (!session) {
        createRoom();
        return;
      }
      socket?.emit('host:resume_room', session, (res) => {
        if (res.ok) {
          roomCode.value = session.roomCode;
          if (res.joinUrl) joinUrl.value = res.joinUrl;
        } else {
          clearHostSession();
          createRoom();
        }
      });
    });

    socket.on('host:room_state', (state) => {
      applyRoomState(state);
    });

    socket.on('host:timer_started', (p) => {
      applyTimerStarted(p);
    });

    socket.on('host:question_show', (q) => {
      applyQuestionShow(q);
    });

    socket.on('host:question_reveal', (rev) => {
      applyQuestionReveal(rev);
    });

    socket.on('host:avatar_trigger', ({ slotIndex, trigger, playBuzzerSound }) => {
      flashingSlots[slotIndex] = true;
      if (trigger) {
        lastAvatarTrigger[slotIndex] = trigger;
        soundManager.playStudioEffect(trigger);
      }
      setTimeout(() => {
        flashingSlots[slotIndex] = false;
        lastAvatarTrigger[slotIndex] = undefined;
      }, 650);

      if (playBuzzerSound) {
        const player = getPlayerAtSlot(slotIndex);
        soundManager.playBuzzerSound(player?.buzzerSound ?? 'classic_tv', slotIndex);
      }
    });

    socket.on('host:target_cursor_move', ({ currentTargetSlot }) => {
      pieTargetCursorSlot.value = currentTargetSlot;
    });

    socket.on('host:awards_ceremony', (payload) => {
      currentPhase.value = 'AWARDS_CEREMONY';
      winnerSlot.value = payload.winnerSlot;
      awards.value = payload.awards;
      soundManager.playStudioEffect('Reveal');
    });

    socket.on('host:presenter_speak_start', ({ utteranceId, mood, subtitleText }) => {
      presenterMood.value = mood;
      presenterSubtitle.value = subtitleText;
      isPresenterSpeaking.value = true;
      pcmStreamPlayer.startUtterance(utteranceId);
    });

    socket.on('host:presenter_audio_chunk', ({ utteranceId, pcm24kBase64 }) => {
      pcmStreamPlayer.enqueueChunk(utteranceId, pcm24kBase64);
    });

    socket.on('host:presenter_speak_end', ({ utteranceId }) => {
      pcmStreamPlayer.finishUtterance(utteranceId, () => {
        isPresenterSpeaking.value = false;
        if (currentQuestion.value) {
          socket?.emit('host:ready_for_timer', {
            phase: currentPhase.value,
            questionId: currentQuestion.value.questionId,
          });
        }
      });
    });
  }

  /** Remet la scène à zéro quand un nouveau salon remplace l'ancien. */
  function resetGameView() {
    stopTimer();
    currentQuestion.value = null;
    revealedCorrectIndex.value = null;
    lastScoreDeltas.value = {};
    awards.value = [];
    winnerSlot.value = null;
    players.value = [];
    currentPhase.value = 'LOBBY';
    currentRoundIndex.value = 0;
  }

  function startOrNextQuestion() {
    socket?.emit('host:start_game');
  }

  function cleanup() {
    if (lipSyncRafId && typeof cancelAnimationFrame !== 'undefined') {
      cancelAnimationFrame(lipSyncRafId);
      lipSyncRafId = null;
    }
    pcmStreamPlayer.reset();
    soundManager.close();
    socket?.disconnect();
    socket = null;
  }

  return {
    isShowStarted,
    roomCode,
    joinUrl,
    currentPhase,
    currentRoundIndex,
    totalRounds,
    currentRoundType,
    loserPickerSlot,
    loserPickOptions,
    onTheSpotTargetSlot,
    bombHolderSlot,
    pieTargetCursorSlot,
    roomPoolPackCount,
    roomPoolQuestionCount,
    awards,
    winnerSlot,
    questionInRound,
    roundQuestionQuota,
    teaserSubTheme,
    pointStealTargetOptions,
    timerPhase,
    timerDurationMs,
    timerEndsAt,
    connectionLost,
    players,
    presenterSubtitle,
    presenterMood,
    isPresenterSpeaking,
    mouthOpen,
    currentQuestion,
    revealedCorrectIndex,
    lastScoreDeltas,
    flashingSlots,
    lastAvatarTrigger,
    getPlayerAtSlot,
    applyRoomState,
    applyQuestionShow,
    applyQuestionReveal,
    applyTimerStarted,
    stopTimer,
    initializeTvShow,
    startOrNextQuestion,
    cleanup,
  };
});
