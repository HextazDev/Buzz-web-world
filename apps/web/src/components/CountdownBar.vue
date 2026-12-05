<template>
  <div v-if="endsAt !== null && durationMs > 0" class="w-full max-w-3xl flex items-center gap-3">
    <div class="flex-1 h-3 rounded-full bg-slate-800 overflow-hidden border border-slate-700">
      <div
        class="h-full rounded-full transition-[background-color] duration-300"
        :class="barColorClass"
        :style="{ width: `${Math.round(ratio * 100)}%` }"
      />
    </div>
    <span
      class="w-14 text-right font-mono font-black text-2xl tabular-nums"
      :class="remainingMs <= 3000 ? 'text-red-400 animate-pulse' : 'text-white'"
    >
      {{ Math.ceil(remainingMs / 1000) }}s
    </span>
  </div>
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue';

const props = defineProps<{
  /** Échéance locale (Date.now) de la fenêtre serveur, null = aucun chrono. */
  endsAt: number | null;
  durationMs: number;
}>();

const now = ref(Date.now());
let rafId: number | null = null;

function tick() {
  now.value = Date.now();
  if (props.endsAt !== null && now.value < props.endsAt) {
    rafId = requestAnimationFrame(tick);
  } else {
    rafId = null;
  }
}

watch(
  () => props.endsAt,
  (endsAt) => {
    if (rafId !== null) cancelAnimationFrame(rafId);
    rafId = null;
    if (endsAt !== null) tick();
  },
  { immediate: true }
);

onUnmounted(() => {
  if (rafId !== null) cancelAnimationFrame(rafId);
});

const remainingMs = computed(() =>
  props.endsAt === null ? 0 : Math.max(0, props.endsAt - now.value)
);
const ratio = computed(() =>
  props.durationMs > 0 ? Math.min(1, remainingMs.value / props.durationMs) : 0
);
const barColorClass = computed(() => {
  if (ratio.value > 0.5) return 'bg-emerald-400';
  if (ratio.value > 0.25) return 'bg-amber-400';
  return 'bg-red-500';
});
</script>
