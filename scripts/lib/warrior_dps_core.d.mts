// Hand-written types for warrior_dps_core.mjs (scripts/CLAUDE.md: a module a
// type-checked Vitest imports carries a .d.mts next to it).

export type RowKey =
  | 'am'
  | 'cmast'
  | 'rhythm'
  | 'reck'
  | 'avatar'
  | 'bloodbath'
  | 'cm'
  | 'storm'
  | 'sang';

export interface Policy {
  spec: 'arms' | 'fury';
  t4: RowKey;
  t5: RowKey;
  t6: RowKey;
  order: string[];
  opMode?: 'always' | 'capStacks';
  rhAt?: number;
  sdAt?: number;
}

export interface Scenario {
  readonly id: string;
  readonly label: string;
  readonly targetLevel: number;
  readonly buffs: boolean;
  readonly tanking: boolean;
}

export interface FightRecord {
  dps: number;
  bySource: Record<string, number>;
  casts: Record<string, number>;
  endRage: number;
  idleGcd: number;
}

export interface MeanSe {
  n: number;
  mean: number;
  sd: number;
  se: number;
}

export interface RunSummary extends MeanSe {
  bySource: Record<string, number>;
  casts: Record<string, number>;
  endRage: number;
  idleGcd: number;
}

export interface Cell extends RunSummary {
  policy: Policy;
  [key: string]: unknown;
}

export const RAID_ARMOR: Readonly<Record<string, string>>;
export const RAID_WEAPONS: Readonly<Record<'arms' | 'fury', Readonly<Record<string, string>>>>;
export const ROW_IDS: Readonly<Record<RowKey, string>>;
export const ROW_NAMES: Readonly<Record<RowKey, string>>;
export const TOKEN_NAMES: Readonly<Record<string, string>>;
export const NYTHRAXIS_SWING: Readonly<{
  min: number;
  max: number;
  intervalTicks: number;
  offsetTicks: number;
}>;
export const SCENARIOS: readonly Scenario[];
export const FIGHT_SECONDS: number;
export const EXECUTE_PHASE_AT: number;

export function tankSwingRaw(tick: number): number;
export function isTankSwingTick(tick: number): boolean;
export function policyKey(policy: Policy): string;
export function armsPolicies(): Policy[];
export function furyPolicies(): Policy[];
export function meanSe(values: number[]): MeanSe;
export function averageRecords(records: Record<string, number>[]): Record<string, number>;
export function summarizeRuns(runs: FightRecord[]): RunSummary;
export function topK<T extends { mean: number; policy: Policy }>(rows: T[], k: number): T[];
export function maxWindowSum(hits: { tick: number; amount: number }[], windowTicks: number): number;
export function quantile(values: number[], q: number): number;
export function parityRatio(
  arms: { mean: number; se: number },
  fury: { mean: number; se: number },
): { ratio: number; se: number };
export function describePolicy(policy: Policy): { rows: string; prio: string };
export function parityBar(ratio: number): string;

export interface CampaignInput {
  meta: { generatedBy: string; totalFights: number; totalCells: number };
  kits: { id: string; label: string; finals: Record<string, { arms: Cell; fury: Cell }> }[];
  stages: {
    kit: string;
    scenario: string;
    spec: string;
    stage: number;
    policies: number;
    seeds: number;
    runs: number;
  }[];
  ablation: { label: string; finals: Record<string, Cell> }[];
  leaderboards: Record<string, Record<string, { arms: Cell[]; fury: Cell[] }>>;
  extra?: string;
}
export function renderReport(campaign: CampaignInput): string;

export interface PvpRow {
  kit: string;
  spec: 'arms' | 'fury';
  target: string;
  mode: 'kill' | 'full';
  seed: number;
  ttk: number | null;
  dps: number;
  burst3: number;
  burst6: number;
  maxHit: number;
  maxGrave: number;
  graves: number;
  [key: string]: unknown;
}
export interface PvpSummary {
  kit: string;
  spec: string;
  target: string;
  mode: string;
  seeds: number;
  ttk: MeanSe | null;
  dps: MeanSe;
  burst3P95: number;
  maxGrave: number;
  graveP95: number;
}
export function summarizePvp(rows: PvpRow[]): PvpSummary[];
export function renderPvpSection(rows: PvpRow[], kits?: string[]): string;
export function renderAoeSection(
  rows: (RunSummary & { kit: string; policy: Policy })[],
): string;
