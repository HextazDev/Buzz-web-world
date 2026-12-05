/**
 * Constantes strictes de Buzz! Web World (Master RFC v1.1)
 */

export const BUZZER_COLORS = [
  { index: 0 as const, id: 'BLUE', label: 'Bleu', hex: '#0066FF' },
  { index: 1 as const, id: 'ORANGE', label: 'Orange', hex: '#FF6600' },
  { index: 2 as const, id: 'GREEN', label: 'Vert', hex: '#00CC33' },
  { index: 3 as const, id: 'YELLOW', label: 'Jaune', hex: '#FFCC00' },
] as const;

export const AVATAR_PRESETS = [
  'rocker',
  'astronaut',
  'granny',
  'geek',
  'wrestler',
  'detective',
  'pirate',
  'cheerleader',
  'mad_scientist',
  'knight',
  'tourist',
  'dandy',
] as const;

export type AvatarPreset = (typeof AVATAR_PRESETS)[number];

export const BUZZER_SOUNDS = [
  'classic_tv',
  'klaxon',
  'cow',
  'duck',
  'sadistic_laugh',
  'laser',
  'fart_cushion',
  'gong',
  'police_siren',
  'sheep',
  'boing',
  'airhorn',
] as const;

export type BuzzerSound = (typeof BUZZER_SOUNDS)[number];

export const HIGH_STAKES_BETS = [50, 100, 250, 500] as const;

export const GAME_FORMATS = {
  SHORT: { roundsBeforeFinal: 3, estimatedMinutes: 12 },
  NORMAL: { roundsBeforeFinal: 5, estimatedMinutes: 20 },
  LONG: { roundsBeforeFinal: 8, estimatedMinutes: 35 },
  CUSTOM: { minRounds: 2, maxRounds: 12 },
} as const;

export const ROUND_TYPES = [
  'POINT_BUILDER',     // 1. Accumulation
  'FASTEST_FINGER',    // 2. Doigt sur la gâchette
  'POINT_STEALER',     // 3. Stop ou Encore
  'PIE_FIGHT',         // 4. L'Entartage
  'PASS_THE_BOMB',     // 5. La Bombe
  'HIGH_STAKES',       // 6. La Mise
  'BOILING_POINT',     // 7. En Ébullition
  'ON_THE_SPOT',       // 8. Sur la Sellette
  'FINAL_COUNTDOWN',   // 9. Finale : Compte à Rebours
  'FINAL_FLASHPOINT',  // 10. Finale Égalité : Éclair
] as const;

export type RoundType = (typeof ROUND_TYPES)[number];

/**
 * Libellés FR des manches affichés sur la TV (MASTER_RFC §4).
 */
export const ROUND_LABELS_FR: Record<RoundType, string> = {
  POINT_BUILDER: 'Accumulation',
  FASTEST_FINGER: 'Doigt sur la gâchette',
  POINT_STEALER: 'Stop ou Encore',
  PIE_FIGHT: "L'Entartage",
  PASS_THE_BOMB: 'La Bombe',
  HIGH_STAKES: 'La Mise',
  BOILING_POINT: 'En Ébullition',
  ON_THE_SPOT: 'Sur la Sellette',
  FINAL_COUNTDOWN: 'Finale : Compte à Rebours',
  FINAL_FLASHPOINT: 'Finale Égalité : Éclair',
};

/**
 * Volume de questions par manche (MASTER_RFC §4).
 * PASS_THE_BOMB s'arrête à l'explosion et ON_THE_SPOT à 1 tour par joueur :
 * leurs valeurs sont des garde-fous / plafonds.
 */
export const ROUND_QUESTION_QUOTAS: Record<RoundType, number> = {
  POINT_BUILDER: 6,
  FASTEST_FINGER: 6,
  POINT_STEALER: 6,
  PIE_FIGHT: 8,
  PASS_THE_BOMB: 40,
  HIGH_STAKES: 5,
  BOILING_POINT: 10,
  ON_THE_SPOT: 4,
  FINAL_COUNTDOWN: 20,
  FINAL_FLASHPOINT: 1,
};

/**
 * Durées des fenêtres temps réel pilotées par le serveur (MASTER_RFC §4).
 */
export const PHASE_DURATIONS_MS = {
  ANSWER: 10_000,
  LOSER_PICK: 10_000,
  HIGH_STAKES_BET: 6_000,
  HIGH_STAKES_QUESTION: 8_000,
  ON_THE_SPOT_VOTE: 6_000,
  BUZZ_DECISION: 3_000,
  POINT_STEAL_TARGET: 5_000,
  PIE_AIM_WINDOW: 5_000,
  PIE_CURSOR_STEP: 450,
  TIMER_WATCHDOG: 1_500,
  BOMB_NEXT_QUESTION: 1_500,
  MIN_REOPEN_WINDOW: 3_000,
} as const;

/** Manches nécessitant au moins 2 joueurs connectés (cible / vol / vote). */
export const MULTIPLAYER_ONLY_ROUNDS: readonly RoundType[] = [
  'POINT_STEALER',
  'PIE_FIGHT',
  'ON_THE_SPOT',
];

/** Délai pendant lequel un salon survit à la déconnexion de la TV (coupure Wi-Fi, rechargement). */
export const HOST_RECONNECT_GRACE_MS = 60_000;
