// Sim half of the warrior raid DPS probe (scripts/warrior_dps_probe.ts).
//
// One call to runFight builds a fresh deterministic Sim, strips every world
// entity except the player (so a 120 sec fight costs ~0.5 sec instead of
// ticking the whole world), equips the reference raid kit, spawns an inert
// dummy with Nythraxis armor, and plays a priority POLICY (pure data, see
// scripts/lib/warrior_dps_core.mjs) tick by tick. The sim's own gates decide
// what fires; the harness only presses buttons.
//
// Everything here reads the live content tables, so the same file measures
// whichever tree it runs on. ABLATIONS patch content in-process to undo one
// shipped change at a time; they are applied once per worker process, before
// any Sim is built, and never written back.
import { ITEMS, MOBS } from '../src/sim/data';
import { createMob, recalcPlayerStats } from '../src/sim/entity';
import { Sim } from '../src/sim/sim';
import { armorReduction, type Entity, type EquipSlot, type SimEvent } from '../src/sim/types';
import {
  EXECUTE_PHASE_AT,
  FIGHT_SECONDS,
  isTankSwingTick,
  RAID_ARMOR,
  RAID_WEAPONS,
  ROW_IDS,
  tankSwingRaw,
} from './lib/warrior_dps_core.mjs';
import { anchorProbeInOpenField } from './probe_anchor';

export type Spec = 'arms' | 'fury';

export interface Policy {
  spec: Spec;
  t4: keyof typeof ROW_IDS;
  t5: keyof typeof ROW_IDS;
  t6: keyof typeof ROW_IDS;
  order: string[];
  opMode?: 'always' | 'capStacks';
  rhAt?: number;
  /** Early Grave waits until this much rage is banked (its extra-rage conversion). */
  sdAt?: number;
}

export interface Scenario {
  id: string;
  targetLevel: number;
  buffs: boolean;
  tanking: boolean;
  /** Extra dummies packed beside the main one (the AoE check); damage to any counts. */
  extraTargets?: number;
}

export interface FightResult {
  dps: number;
  bySource: Record<string, number>;
  casts: Record<string, number>;
  endRage: number;
  idleGcd: number;
}

// biome-ignore lint/suspicious/noExplicitAny: the probe drives Sim internals on purpose.
type AnySim = Sim & Record<string, any>;

interface Ctx {
  p: Entity;
  rage: number;
  exec: boolean;
  aura: (kind: string) => { stacks?: number } | undefined;
  charges: (id: string) => number;
}

interface Rule {
  id: string;
  when?: (c: Ctx) => boolean;
}

const stacks = (c: Ctx, k: string) => {
  const a = c.aura(k);
  return a ? (a.stacks ?? 1) : 0;
};

/** Turn a data policy into the per-tick cast attempts, top priority first. */
export function rulesOf(p: Policy): Rule[] {
  const r: Rule[] = [];
  const big = p.t5 === 'reck' ? 'recklessness' : p.t5 === 'avatar' ? 'avatar' : null;
  if (big) r.push({ id: big });
  if (p.t6 === 'sang') r.push({ id: 'sanguine_aura' });
  if (p.t6 === 'storm') r.push({ id: 'bladestorm' });
  r.push({ id: 'berserker_rage', when: (c) => c.rage <= 70 });
  if (p.spec === 'arms') r.push({ id: 'bloodrage', when: (c) => c.rage <= 80 });
  if (p.spec === 'fury') r.push({ id: 'emboldening_roar' });
  for (const tok of p.order) {
    switch (tok) {
      case 'exec':
        r.push({ id: 'execute', when: (c) => c.exec && c.rage >= (p.sdAt ?? 0) });
        break;
      case 'sd':
        r.push({
          id: 'execute',
          when: (c) => !!c.aura('sudden_death') && c.rage >= (p.sdAt ?? 0),
        });
        break;
      case 'overpower':
        r.push({
          id: tok,
          when: (c) =>
            p.opMode === 'capStacks'
              ? stacks(c, 'overpower_charge') < 2 || c.charges('overpower') >= 2
              : true,
        });
        break;
      case 'red_harvest':
        r.push({ id: tok, when: (c) => c.rage >= (p.rhAt ?? 80) });
        break;
      case 'leap':
        r.push({ id: 'heroic_leap' });
        break;
      default:
        r.push({ id: tok });
    }
  }
  return r;
}

function equip(sim: AnySim, slot: EquipSlot, itemId: string): void {
  if (!ITEMS[itemId]) throw new Error(`missing item ${itemId}`);
  sim.addItem(itemId, 1);
  sim.equipItemToSlot(itemId, slot);
  const eq = sim.players.get(sim.playerId)?.equipment;
  if (eq?.[slot] !== itemId) throw new Error(`failed to equip ${itemId} -> ${slot}`);
}

function raidAura(p: Entity, id: string, kind: string, value: number) {
  return {
    id,
    name: id,
    kind,
    remaining: 3600,
    duration: 3600,
    value,
    sourceId: p.id,
    school: 'physical',
  };
}

/** One 120 sec fight. Deterministic for a given (policy, scenario, seed, tree). */
export function runFight(policy: Policy, scenario: Scenario, seed: number): FightResult {
  const sim = new Sim({ seed, playerClass: 'warrior', autoEquip: false }) as AnySim;
  sim.setPlayerLevel(20);
  anchorProbeInOpenField(sim);
  for (const id of [...sim.entities.keys()]) if (id !== sim.playerId) sim.removeEntity(id);
  const rows = { 14: ROW_IDS[policy.t4], 17: ROW_IDS[policy.t5], 20: ROW_IDS[policy.t6] };
  if (!sim.applyTalents({ spec: policy.spec, rows })) throw new Error('applyTalents failed');
  for (const [slot, id] of Object.entries(RAID_ARMOR)) equip(sim, slot as EquipSlot, id);
  for (const [slot, id] of Object.entries(RAID_WEAPONS[policy.spec])) {
    equip(sim, slot as EquipSlot, id);
  }
  sim.tick(); // stance reconcile
  const p: Entity = sim.player;
  const lvl = scenario.targetLevel;
  const dummy = (dx: number, dz: number) => {
    const d = createMob(sim.nextId++, MOBS.training_dummy, lvl, {
      x: p.pos.x + dx,
      y: p.pos.y,
      z: p.pos.z + dz,
    });
    d.hostile = true;
    d.stats.armor = Math.round(MOBS.nythraxis_scourge_of_thornpeak.armorPerLevel * (lvl - 1));
    // biome-ignore lint/suspicious/noExplicitAny: freeze the dummy's AI.
    (d as any).aiState = 'idle';
    d.moveSpeed = 0;
    d.maxHp = 100_000_000;
    d.hp = d.maxHp;
    d.weapon.min = 0;
    d.weapon.max = 0;
    d.weapon.speed = 100;
    sim.addEntity(d);
    return d;
  };
  const target = dummy(0, 2);
  // Extra dummies fan out in a tight arc in front of the player (inside every
  // frontal cone and every 8 yd circle the warrior kit uses).
  const extras = Array.from({ length: scenario.extraTargets ?? 0 }, (_, i) =>
    dummy((i % 2 === 0 ? 1 : -1) * (0.8 + 0.4 * Math.floor(i / 2)), 2.2),
  );
  const dummyIds = new Set([target.id, ...extras.map((d) => d.id)]);
  sim.targetEntity(target.id);
  p.facing = Math.atan2(target.pos.x - p.pos.x, target.pos.z - p.pos.z);
  sim.castAbility('battle_shout');
  sim.tick();
  if (scenario.buffs) {
    sim.ctx.applyAura(p, raidAura(p, 'banner_stats', 'buff_stats_pct', 5));
    sim.ctx.applyAura(p, raidAura(p, 'mark_of_the_wild', 'buff_stats_pct', 5));
    sim.ctx.applyAura(p, raidAura(p, 'dawn_devotion', 'buff_ap', 40));
    sim.ctx.applyAura(p, {
      ...raidAura(p, 'retribution_aura', 'thorns', 22),
      permanent: true,
    });
    const meta = sim.players.get(p.id);
    recalcPlayerStats(p, meta.cls, meta.equipment, meta.talentMods, meta.equipmentInstance);
  }
  p.gcdRemaining = 0;
  p.resource = 0;
  sim.drainEvents();
  sim.startAutoAttack();

  const rules = rulesOf(policy);
  const bySource: Record<string, number> = {};
  const casts: Record<string, number> = {};
  let total = 0;
  let idleTicks = 0;
  const ticks = FIGHT_SECONDS * 20;
  const execAt = Math.floor(ticks * EXECUTE_PHASE_AT);
  // biome-ignore lint/suspicious/noExplicitAny: read the cast-relevant state.
  const pp = p as any;
  const cdState = () => {
    const c = pp.cooldowns;
    return c instanceof Map ? [...c.entries()] : c;
  };
  // A cast "fired" when any cast-relevant state moved; cheaper than diffing events.
  const fingerprint = () =>
    JSON.stringify([
      p.resource,
      p.gcdRemaining,
      cdState(),
      p.auras.map((a) => [a.id, a.stacks, a.remaining]),
      pp.abilityCharges ?? null,
      pp.castingAbility ?? null,
    ]);
  const ctx: Ctx = {
    p,
    rage: 0,
    exec: false,
    aura: (k) => p.auras.find((a) => a.kind === k || a.id === k),
    charges: (id) => pp.abilityCharges?.[id]?.charges ?? -1,
  };
  for (let i = 0; i < ticks; i++) {
    const gcdReady = p.gcdRemaining <= 0.001 && !pp.castingAbility;
    let firedGcd = false;
    if (i === execAt) {
      target.hp = Math.floor(target.maxHp * 0.15);
      for (const d of extras) d.hp = Math.floor(d.maxHp * 0.15);
    }
    ctx.exec = target.hp < target.maxHp * 0.2;
    for (const rule of rules) {
      ctx.rage = p.resource;
      if (rule.when && !rule.when(ctx)) continue;
      const res = sim.resolvedAbility(rule.id);
      if (!res || p.resource < res.cost) continue;
      const before = fingerprint();
      sim.castAbility(rule.id);
      if (fingerprint() !== before) {
        casts[rule.id] = (casts[rule.id] ?? 0) + 1;
        if (p.gcdRemaining > 0.001) firedGcd = true;
      }
    }
    if (gcdReady && !firedGcd) idleTicks++;
    if (scenario.tanking && isTankSwingTick(i)) {
      const dmg = Math.round(tankSwingRaw(i) * (1 - armorReduction(p.stats.armor, lvl)));
      sim.dealDamage(target, p, dmg, false, 'physical', null, 'hit');
      p.hp = p.maxHp;
    }
    const events: SimEvent[] = sim.tick();
    for (const e of events) {
      if (e.type !== 'damage' || !dummyIds.has(e.targetId) || e.amount <= 0) continue;
      const src = sim.entities.get(e.sourceId);
      if (e.sourceId !== p.id && src?.ownerId !== p.id) continue;
      total += e.amount;
      const k = e.ability ?? 'Auto Attack';
      bySource[k] = (bySource[k] ?? 0) + e.amount;
    }
  }
  return {
    dps: total / FIGHT_SECONDS,
    bySource,
    casts,
    endRage: p.resource,
    idleGcd: idleTicks / 20,
  };
}
