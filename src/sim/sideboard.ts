// Games after sideboarding (PLAN.md section 5 and D5; decks/sideboard-plans.json): the plan file says
// which cards each deck takes out and brings in on the play and on the draw, and boardDecks turns it
// into the two 60-card lists of a game. --board on the hand, spot and match commands uses them for
// the shuffle and for the determinizer, so hidden cards are dealt from the planned 60, not the main
// deck. Without --board nothing here runs and every tool plays the two main decks.
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadDeckFile, type DeckEntry, type DeckList } from '../engine/setup.js';
import type { PlayerId } from '../engine/types.js';

export const SIDEBOARD_PLANS_FILE = join(resolve(dirname(fileURLToPath(import.meta.url)), '..', '..'), 'decks', 'sideboard-plans.json');
const PLANS_NAME = 'decks/sideboard-plans.json';
const DECKS = ['deckA', 'deckB'] as const;
const ROLES = ['play', 'draw'] as const;

export type PlanStatus = 'draft' | 'confirmed';
export type PlanDeck = (typeof DECKS)[number];
export type PlanRole = (typeof ROLES)[number];
export interface Swap { in: DeckEntry[]; out: DeckEntry[] }
export interface SideboardPlans { status: PlanStatus; plans: Record<PlanDeck, Record<PlanRole, Swap>> }

/** The 60-card lists [deck A, deck B] by who is on the play: index 0 when deck A is, 1 when deck B is. */
export interface BoardDecks { status: PlanStatus; byStarter: [[DeckList, DeckList], [DeckList, DeckList]] }

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

function entries(x: unknown, where: string): DeckEntry[] {
  if (!Array.isArray(x)) throw new Error(`${where} must be a list of {"count", "name"}`);
  const seen = new Set<string>();
  return x.map((e: unknown, i): DeckEntry => {
    if (!isObj(e) || typeof e.name !== 'string' || !Number.isInteger(e.count) || (e.count as number) < 1) {
      throw new Error(`${where}[${i}] must be {"count": a whole number of 1 or more, "name": a card name}`);
    }
    if (seen.has(e.name)) throw new Error(`${where} lists ${e.name} twice`);
    seen.add(e.name);
    return { count: e.count as number, name: e.name };
  });
}

/** Reads a plan file and checks its shape (the card counts are checked by boardDeck). */
export function loadSideboardPlans(file = SIDEBOARD_PLANS_FILE): SideboardPlans {
  const label = file === SIDEBOARD_PLANS_FILE ? PLANS_NAME : file;
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(file, 'utf8')) as unknown; } catch (e) { throw new Error(`${label}: ${(e as Error).message}`); }
  if (!isObj(raw)) throw new Error(`${label}: expected an object with status and plans`);
  const { status, plans } = raw;
  if (status !== 'draft' && status !== 'confirmed') throw new Error(`${label}: status must be "draft" or "confirmed"`);
  const swap = (d: PlanDeck, r: PlanRole): Swap => {
    const byRole = isObj(plans) ? plans[d] : undefined;
    const s = isObj(byRole) ? byRole[r] : undefined;
    const where = `${label}: plans.${d}.${r}`;
    if (!isObj(s)) throw new Error(`${where} is missing`);
    return { in: entries(s.in, `${where}.in`), out: entries(s.out, `${where}.out`) };
  };
  const both = (d: PlanDeck): Record<PlanRole, Swap> => ({ play: swap(d, 'play'), draw: swap(d, 'draw') });
  return { status, plans: { deckA: both('deckA'), deckB: both('deckB') } };
}

const size = (xs: readonly DeckEntry[]): number => xs.reduce((n, e) => n + e.count, 0);

/**
 * The deck's list after a swap. Throws when the swap takes out more copies than the main deck has,
 * brings in more than the sideboard has, or does not trade card for card. Main-deck order is kept
 * and cards new to the main deck follow in plan order.
 */
export function boardDeck(list: DeckList, swap: Swap, where: string): DeckList {
  const main = new Map(list.main.map((e): [string, number] => [e.name, e.count]));
  const side = new Map((list.side ?? []).map((e): [string, number] => [e.name, e.count]));
  for (const e of swap.out) {
    const have = main.get(e.name) ?? 0;
    if (e.count > have) throw new Error(`${where}.out: ${e.count} ${e.name}, but the main deck has ${have}`);
    main.set(e.name, have - e.count);
  }
  for (const e of swap.in) {
    const have = side.get(e.name) ?? 0;
    if (e.count > have) throw new Error(`${where}.in: ${e.count} ${e.name}, but the sideboard has ${have}`);
    main.set(e.name, (main.get(e.name) ?? 0) + e.count);
  }
  const [nIn, nOut] = [size(swap.in), size(swap.out)];
  if (nIn !== nOut) throw new Error(`${where}: ${nIn} card(s) in but ${nOut} out; the deck must keep its ${size(list.main)} cards`);
  return {
    archetype: `${list.archetype ?? 'deck'} after sideboarding`,
    main: [...main].filter(([, count]) => count > 0).map(([name, count]) => ({ count, name })),
  };
}

/** Both decks' lists after sideboarding for either player on the play, from the plan file. */
export function boardDecks(file = SIDEBOARD_PLANS_FILE): BoardDecks {
  const { status, plans } = loadSideboardPlans(file);
  const label = file === SIDEBOARD_PLANS_FILE ? PLANS_NAME : file;
  const deck = (d: PlanDeck, r: PlanRole): DeckList => boardDeck(loadDeckFile(d), plans[d][r], `${label}: plans.${d}.${r}`);
  return { status, byStarter: [[deck('deckA', 'play'), deck('deckB', 'draw')], [deck('deckA', 'draw'), deck('deckB', 'play')]] };
}

/** The pair of lists for a game that this player starts. */
export const boardPair = (b: BoardDecks, starter: PlayerId): [DeckList, DeckList] => b.byStarter[starter];

/** What every report with --board says about its decks. */
export function boardLine(status: PlanStatus): string {
  return status === 'draft'
    ? `both after sideboarding, from ${PLANS_NAME}, which is a DRAFT nobody has confirmed: do not read these numbers as sideboarding advice`
    : `both after sideboarding, from ${PLANS_NAME}`;
}
