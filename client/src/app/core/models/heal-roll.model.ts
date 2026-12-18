/** One die term inside a rolled healing pool (e.g., `2d4`, `1d8`). */
export interface HealDicePart {
  sides: number;
  count: number;
}

/** Emitted by `HitPointsControlComponent` when the player rolls dice to heal. */
export interface HealRollRequest {
  dice: HealDicePart[];
  modifier: number;
  expression: string;
  label?: string;
}

/** Edition-aware preset shown inside the Quick Pad Roll Heal tab. */
export interface HealRollPreset {
  id: string;
  label: string;
  dice: HealDicePart[];
  modifier: number;
  notation: string;
}
