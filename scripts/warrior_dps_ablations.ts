// In-process ablation patches for the warrior raid DPS probe. Each patch
// reverts ONE change of the Battlecraft parity pass on the live CONTENT
// tables (never on sim module state, which stays constant: src/sim/CLAUDE.md),
// so the probe can measure what each change is worth on its own. Applied once
// per worker process before any Sim is built; never saved. The Sudden Death
// chance is a sim constant, so its share is measured in the exploration
// sweeps instead (docs/balance/battlecraft-dps/notes.md).
import { ARMS_EARLY_GRAVE_EFFECTS } from '../src/sim/content/classes';
import { TALENTS } from '../src/sim/content/talents';

// biome-ignore lint/suspicious/noExplicitAny: probe-only content surgery.
type Loose = any;

export const ABLATIONS: Record<string, { label: string; apply: () => void }> = {
  mastery_10: {
    label: 'Master Armorer back at 10%',
    apply: () => {
      const arms = (TALENTS as Loose).warrior.specs.find((s: Loose) => s.id === 'arms');
      arms.mastery.effect.global.masteryTwoHandDmgPct = 0.1;
    },
  },
  execute_flat: {
    label: 'Early Grave back to flat 60-75 (no weapon, no extra rage)',
    apply: () => {
      ARMS_EARLY_GRAVE_EFFECTS.splice(0, ARMS_EARLY_GRAVE_EFFECTS.length, {
        type: 'directDamage',
        min: 60,
        max: 75,
      });
    },
  },
  per_rage_10: {
    label: 'Early Grave converts 10 damage per extra rage (not 15)',
    apply: () => {
      (ARMS_EARLY_GRAVE_EFFECTS[0] as Loose).extraRage.perRage = 10;
    },
  },
  execute_no_extra_rage: {
    label: 'Early Grave weapon strike without the extra-rage conversion',
    apply: () => {
      ARMS_EARLY_GRAVE_EFFECTS.splice(0, ARMS_EARLY_GRAVE_EFFECTS.length, {
        type: 'weaponStrike',
        bonus: 40,
      });
    },
  },
  extra_rage_anywhere: {
    label: 'Early Grave converts extra rage at any target health (Sudden Death included)',
    apply: () => {
      (ARMS_EARLY_GRAVE_EFFECTS[0] as Loose).extraRage.executeWindowOnly = false;
    },
  },
};

export function applyAblations(ids: string[]): void {
  for (const id of ids) {
    const a = ABLATIONS[id];
    if (!a) throw new Error(`unknown ablation ${id}`);
    a.apply();
  }
}
