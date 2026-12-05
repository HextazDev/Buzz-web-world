<template>
  <div class="w-screen h-screen bg-gradient-to-b from-indigo-950 via-slate-950 to-black text-white flex flex-col justify-between p-5 overflow-hidden">
    <!-- Écran d'accueil : Déverrouillage AudioContext obligatoire sur la TV (AUDIO-01) -->
    <div
      v-if="!host.isShowStarted"
      class="flex-1 flex flex-col items-center justify-center gap-6"
    >
      <div class="px-4 py-1.5 rounded-full bg-amber-500/10 border border-amber-400/30 text-amber-300 text-xs font-bold uppercase tracking-widest">
        Plateau TV 1080p/4K • Rive 2.5D • Cloud-First Socket.io
      </div>
      <h1 class="text-6xl font-black tracking-tight text-amber-400 drop-shadow-lg">
        BUZZ! WEB WORLD
      </h1>
      <p class="text-slate-300 text-lg max-w-xl text-center">
        Transformez votre téléviseur en plateau de jeu télévisé et utilisez vos smartphones en 4G/5G ou Wi-Fi comme buzzers.
      </p>

      <!-- Choix de la durée de partie (MASTER_RFC §4.0) -->
      <div class="flex items-center gap-3">
        <button
          v-for="fmt in formatOptions"
          :key="fmt.key"
          @click="selectedFormat = fmt.key"
          class="px-4 py-2 rounded-xl font-bold text-xs uppercase tracking-wider border-2 transition cursor-pointer"
          :class="
            selectedFormat === fmt.key
              ? 'bg-amber-400 text-black border-amber-300'
              : 'bg-slate-900 text-slate-300 border-slate-700 hover:border-slate-500'
          "
        >
          {{ fmt.label }}
        </button>
      </div>

      <button
        @click="host.initializeTvShow(selectedFormat)"
        class="px-8 py-5 rounded-2xl bg-amber-500 hover:bg-amber-400 text-black font-black text-xl shadow-2xl transition cursor-pointer"
      >
        OUVRIR LE PLATEAU TV (ACTIVER AUDIO & SHOW)
      </button>
    </div>

    <!-- Plateau TV Maître -->
    <template v-else>
      <div
        v-if="host.connectionLost"
        class="fixed top-0 inset-x-0 z-50 py-2 text-center text-sm font-black uppercase tracking-widest bg-red-700 text-white animate-pulse"
      >
        Connexion au serveur perdue — reprise du salon {{ host.roomCode }} en cours…
      </div>
      <!-- Bandeau Supérieur : QR Code Salon, Présentateur Rive 2.5D & Contrôle Hôte -->
      <header class="flex items-center justify-between bg-slate-900/90 border border-slate-800 rounded-2xl p-3 gap-4">
        <RoomQrCode :room-code="host.roomCode" :join-url="host.joinUrl" :size="68" />

        <RivePresenter
          :subtitle-text="host.presenterSubtitle"
          :mood="host.presenterMood"
          :mouth-open="host.mouthOpen"
          :is-speaking="host.isPresenterSpeaking"
        />

        <div class="flex items-center gap-3 shrink-0">
          <div class="text-right hidden xl:block">
            <div class="text-[10px] uppercase tracking-widest text-slate-400">BANQUE DU SALON</div>
            <div class="text-xs font-mono text-emerald-300 font-bold">
              {{ host.roomPoolPackCount }} packs • {{ host.roomPoolQuestionCount }} questions
            </div>
          </div>

          <button
            @click="host.startOrNextQuestion()"
            :disabled="!canAdvance"
            class="px-5 py-3 rounded-xl font-black text-sm uppercase tracking-wider shadow-lg shrink-0 transition"
            :class="
              canAdvance
                ? 'bg-emerald-500 hover:bg-emerald-400 text-black cursor-pointer'
                : 'bg-slate-800 text-slate-500 cursor-not-allowed'
            "
          >
            {{ advanceLabel }}
          </button>
        </div>
      </header>

      <!-- Scène Centrale : Choix du Perdant, Question Active ou Lobby -->
      <main class="flex-1 flex flex-col items-center justify-center my-3 bg-slate-900/50 border-2 border-slate-800/80 rounded-3xl p-6 relative overflow-hidden">
        <div
          v-if="roundHeadline"
          class="text-sm font-black uppercase tracking-widest text-indigo-300 mb-2 text-center"
        >
          {{ roundHeadline }}
        </div>
        <CountdownBar
          class="mb-3"
          :ends-at="host.timerEndsAt"
          :duration-ms="host.timerDurationMs"
        />

        <!-- Phase Spéciale : Cérémonie des Titres (« Buzz! Awards ») & Podium Final -->
        <div
          v-if="host.currentPhase === 'AWARDS_CEREMONY' || host.currentPhase === 'PODIUM_END'"
          class="w-full max-w-5xl flex flex-col items-center gap-4 text-center"
        >
          <div class="px-4 py-1 rounded-full bg-amber-500/20 border border-amber-400/50 text-amber-300 text-xs font-black uppercase tracking-widest">
            🏆 CÉRÉMONIE DES TITRES — BUZZ! AWARDS
          </div>
          <h2 class="text-4xl font-black text-amber-400">
            <span v-if="host.winnerSlot !== null && host.getPlayerAtSlot(host.winnerSlot)">
              👑 VICTOIRE DE {{ host.getPlayerAtSlot(host.winnerSlot)?.displayName }} ({{ host.getPlayerAtSlot(host.winnerSlot)?.score }} PTS) !
            </span>
            <span v-else>FIN DU SHOW !</span>
          </h2>

          <div
            v-if="host.awards.length > 0"
            class="grid grid-cols-1 md:grid-cols-3 gap-3 w-full mt-2"
          >
            <div
              v-for="award in host.awards"
              :key="award.code"
              class="p-4 rounded-2xl bg-slate-950/90 border-2 border-amber-400/40 flex flex-col items-start text-left gap-1 shadow-xl"
            >
              <div class="flex items-center justify-between w-full">
                <span class="text-[10px] font-black uppercase tracking-widest text-amber-300 bg-amber-500/15 px-2 py-0.5 rounded">
                  {{ award.code }}
                </span>
                <span class="text-xs font-mono text-emerald-300 font-bold">
                  {{ award.statLabel }}
                </span>
              </div>
              <div class="text-lg font-black text-white mt-1">{{ award.title }}</div>
              <div class="text-sm font-bold text-indigo-300">
                Décerné à {{ award.displayName }} (Pupitre {{ award.slotIndex + 1 }})
              </div>
              <p class="text-xs text-slate-400 mt-1">{{ award.description }}</p>
            </div>
          </div>
          <p v-else class="text-slate-400 text-sm">
            Une partie propre et sans bavure — aucun seuil d'Award satirique franchi ce soir !
          </p>
        </div>

        <!-- Phase Spéciale : Choix du Perdant (LOSER_PICK_ROUND) -->
        <div
          v-else-if="host.currentPhase === 'LOSER_PICK_ROUND'"
          class="w-full max-w-3xl flex flex-col items-center gap-4 text-center"
        >
          <h2 class="text-3xl font-black text-amber-400">
            👑 LE CHOIX DU PERDANT !
          </h2>
          <p class="text-slate-300 text-sm">
            {{ playerName(host.loserPickerSlot) }}, dernier du classement, choisit la prochaine épreuve sur son Buzzer coloré :
          </p>
          <div class="grid grid-cols-2 gap-3 w-full">
            <div
              v-for="(opt, idx) in host.loserPickOptions"
              :key="idx"
              class="p-4 rounded-2xl font-black text-lg flex items-center gap-3 border-2 border-white/30"
              :style="{ backgroundColor: BUZZER_COLORS[idx]?.hex ?? '#0066FF' }"
            >
              <span class="px-2.5 py-1 rounded-lg bg-black/30 text-xs">{{ idx + 1 }}</span>
              <span class="text-left leading-tight">
                {{ ROUND_LABELS_FR[opt.roundType] }}
                <span class="block text-xs font-bold opacity-80">{{ opt.packTitle }}</span>
              </span>
            </div>
          </div>
        </div>

        <!-- Manche 6 : La Mise — phase de pari (seul le sous-thème est révélé) -->
        <div
          v-else-if="host.currentPhase === 'HIGH_STAKES_BET'"
          class="w-full max-w-3xl flex flex-col items-center gap-4 text-center"
        >
          <h2 class="text-4xl font-black text-amber-400">💰 FAITES VOS JEUX !</h2>
          <p class="text-slate-300">Thème de la prochaine question :</p>
          <div class="px-6 py-3 rounded-2xl bg-indigo-500/20 border-2 border-indigo-400/50 text-2xl font-black">
            {{ host.teaserSubTheme ?? '???' }}
          </div>
          <div class="grid grid-cols-4 gap-3 w-full">
            <div
              v-for="(bet, idx) in HIGH_STAKES_BETS"
              :key="bet"
              class="py-3 rounded-xl font-black text-xl text-black"
              :style="{ backgroundColor: BUZZER_COLORS[idx]?.hex }"
            >
              {{ bet }} pts
            </div>
          </div>
          <p class="text-xs text-slate-400">Juste : vous gagnez la mise. Faux : vous la perdez.</p>
        </div>

        <!-- Manche 8 : Sur la Sellette — vote du salon -->
        <div
          v-else-if="host.currentPhase === 'ON_THE_SPOT_VOTE'"
          class="w-full max-w-3xl flex flex-col items-center gap-4 text-center"
        >
          <h2 class="text-4xl font-black text-amber-400">
            🎯 {{ playerName(host.onTheSpotTargetSlot) }} EST SUR LA SELLETTE !
          </h2>
          <p class="text-slate-300 text-lg">Le salon vote : va-t-il trouver la bonne réponse ?</p>
          <div class="grid grid-cols-2 gap-4 w-full max-w-xl">
            <div class="py-4 rounded-xl font-black text-xl" :style="{ backgroundColor: BUZZER_COLORS[0].hex }">
              BLEU : il réussit
            </div>
            <div class="py-4 rounded-xl font-black text-xl" :style="{ backgroundColor: BUZZER_COLORS[1].hex }">
              ORANGE : il échoue
            </div>
          </div>
        </div>

        <!-- Manche 3 : Stop ou Encore — choix de la victime du vol -->
        <div
          v-else-if="host.currentPhase === 'POINT_STEAL_TARGET'"
          class="w-full max-w-3xl flex flex-col items-center gap-4 text-center"
        >
          <h2 class="text-4xl font-black text-amber-400">🦹 QUI VA SE FAIRE VOLER ?</h2>
          <div class="grid grid-cols-2 gap-3 w-full">
            <div
              v-for="(slot, idx) in host.pointStealTargetOptions"
              :key="slot"
              class="py-4 rounded-xl font-black text-xl"
              :style="{ backgroundColor: BUZZER_COLORS[idx]?.hex }"
            >
              {{ playerName(slot) }} — {{ host.getPlayerAtSlot(slot)?.score ?? 0 }} pts
            </div>
          </div>
        </div>

        <!-- Fin de manche : classement provisoire -->
        <div
          v-else-if="host.currentPhase === 'ROUND_LEADERBOARD'"
          class="w-full max-w-2xl flex flex-col items-center gap-3 text-center"
        >
          <h2 class="text-4xl font-black text-amber-400">📊 FIN DE LA MANCHE !</h2>
          <ol class="w-full space-y-2">
            <li
              v-for="(p, rank) in leaderboard"
              :key="p.slotIndex"
              class="flex items-center justify-between px-5 py-3 rounded-xl bg-slate-950/80 border border-slate-700 text-xl font-black"
            >
              <span>{{ rank + 1 }}. {{ p.displayName }}</span>
              <span class="font-mono text-emerald-300">{{ p.score }} pts</span>
            </li>
          </ol>
        </div>

        <!-- Mode Question Active ou Révélation (4 Formats supportés) -->
        <template v-else-if="host.currentQuestion">
          <div
            v-if="spotlightBanner"
            class="mb-3 px-5 py-2 rounded-full bg-red-600/90 text-white font-black uppercase tracking-wider text-sm shadow-lg"
          >
            {{ spotlightBanner }}
          </div>
          <QuestionStage
            :question="host.currentQuestion"
            :current-round-type="host.currentRoundType"
            :revealed-correct-index="host.revealedCorrectIndex"
          />
        </template>

        <!-- Mode Lobby : Attente des joueurs avec Grand QR Code -->
        <div v-else class="flex flex-col items-center text-center gap-5">
          <RoomQrCode :room-code="host.roomCode" :join-url="host.joinUrl" :size="132" />
          <div class="space-y-2">
            <h2 class="text-3xl md:text-4xl font-black">
              Scannez le QR Code pour rejoindre ({{ host.players.length }} / 8 pupitres)
            </h2>
            <p class="text-slate-400 max-w-2xl">
              Appuyez sur le <span class="text-red-400 font-bold">Gros Bouton Rouge</span> de votre smartphone pour tester votre Buzzer parmi les 12 sons disponibles !
            </p>
          </div>
        </div>
      </main>

      <!-- Rangée des 8 Pupitres Joueurs Rive 2.5D -->
      <footer class="grid grid-cols-8 gap-3">
        <RiveAvatarSlot
          v-for="slot in 8"
          :key="slot - 1"
          :slot-index="slot - 1"
          :player="host.getPlayerAtSlot(slot - 1)"
          :is-flashing="host.flashingSlots[slot - 1]"
          :is-targeted-by-pie="host.pieTargetCursorSlot === slot - 1"
          :is-bomb-holder="host.bombHolderSlot === slot - 1"
          :active-trigger="host.lastAvatarTrigger[slot - 1]"
          :score-delta="host.lastScoreDeltas[slot - 1]"
        />
      </footer>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref } from 'vue';
import { BUZZER_COLORS, HIGH_STAKES_BETS, ROUND_LABELS_FR, type RoomPhase } from '@buzz/shared';
import CountdownBar from '../components/CountdownBar.vue';
import QuestionStage from '../components/QuestionStage.vue';
import RiveAvatarSlot from '../components/RiveAvatarSlot.vue';
import RivePresenter from '../components/RivePresenter.vue';
import RoomQrCode from '../components/RoomQrCode.vue';
import { useHostStore } from '../stores/useHostStore.js';

const host = useHostStore();
const selectedFormat = ref<'SHORT' | 'NORMAL' | 'LONG'>('NORMAL');

const formatOptions: Array<{ key: 'SHORT' | 'NORMAL' | 'LONG'; label: string }> = [
  { key: 'SHORT', label: '⚡ Partie Courte (3 manches)' },
  { key: 'NORMAL', label: '🎬 Partie Normale (5 manches)' },
  { key: 'LONG', label: '🏆 Partie Longue (8 manches)' },
];

const ADVANCEABLE_PHASES: RoomPhase[] = [
  'LOBBY',
  'QUESTION_REVEAL',
  'ROUND_LEADERBOARD',
  'AWARDS_CEREMONY',
  'PODIUM_END',
];

const canAdvance = computed(
  () => ADVANCEABLE_PHASES.includes(host.currentPhase) && host.players.length > 0
);

const advanceLabel = computed(() => {
  if (host.currentPhase === 'LOBBY') return 'Lancer la Partie ▶';
  if (host.currentPhase === 'AWARDS_CEREMONY' || host.currentPhase === 'PODIUM_END') {
    return 'Revanche ▶';
  }
  if (!canAdvance.value) return 'En jeu…';
  const roundDone =
    host.currentPhase === 'ROUND_LEADERBOARD' ||
    (host.roundQuestionQuota > 0 && host.questionInRound >= host.roundQuestionQuota);
  return roundDone ? 'Manche Suivante ▶' : 'Question Suivante ▶';
});

const roundHeadline = computed(() => {
  const type = host.currentRoundType;
  if (!type || host.currentRoundIndex === 0) return '';
  if (host.currentPhase === 'LOSER_PICK_ROUND') {
    return `Choix du Perdant • Manche ${host.currentRoundIndex + 1} / ${host.totalRounds}`;
  }
  if (host.currentPhase === 'AWARDS_CEREMONY' || host.currentPhase === 'PODIUM_END') return '';
  if (type === 'FINAL_COUNTDOWN' || type === 'FINAL_FLASHPOINT') {
    return `🏁 ${ROUND_LABELS_FR[type]}`;
  }
  const progress =
    host.roundQuestionQuota > 0 && type !== 'PASS_THE_BOMB'
      ? ` • Question ${host.questionInRound} / ${host.roundQuestionQuota}`
      : '';
  return `Manche ${host.currentRoundIndex} / ${host.totalRounds} • ${ROUND_LABELS_FR[type]}${progress}`;
});

const spotlightBanner = computed(() => {
  const phase = host.currentPhase;
  if (phase === 'PIE_AIMING') return '🥧 Visée en cours… appuyez sur ROUGE pour entarter !';
  if (phase !== 'QUESTION_ACTIVE' && phase !== 'BUZZ_LOCKED_DECISION') return '';
  switch (host.currentRoundType) {
    case 'ON_THE_SPOT':
      return `🎯 ${playerName(host.onTheSpotTargetSlot)} répond seul !`;
    case 'PASS_THE_BOMB':
      return `💣 ${playerName(host.bombHolderSlot)} a la bombe — répondez vite !`;
    case 'POINT_STEALER':
    case 'PIE_FIGHT':
    case 'FINAL_FLASHPOINT':
      return phase === 'BUZZ_LOCKED_DECISION'
        ? '🔒 Main prise ! 3 secondes pour choisir la couleur'
        : '🔴 Buzzez au bouton ROUGE pour prendre la main !';
    default:
      return '';
  }
});

const leaderboard = computed(() => [...host.players].sort((a, b) => b.score - a.score));

function playerName(slot: number | null): string {
  if (slot === null) return '???';
  return host.getPlayerAtSlot(slot)?.displayName ?? `Pupitre ${slot + 1}`;
}

onUnmounted(() => {
  host.cleanup();
});
</script>
