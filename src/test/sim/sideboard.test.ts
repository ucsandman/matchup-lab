// Games after sideboarding (src/sim/sideboard.ts, decks/sideboard-plans.json; PLAN.md D5): the shipped
// plan keeps every deck legal, a plan that does not is refused by name, the runner shuffles the list
// for whoever is on the play, the determinizer and the searching agent deal the opponent's hidden
// cards from the planned 60, and hand, spot and match only leave game 1 when --board is given.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import '../../cards/index.js';
import { loadDeckFile, newGame, resolveDeck, rolledStarter, type DeckEntry, type DeckList } from '../../engine/setup.js';
import { applyMoveInPlace } from '../../engine/apply.js';
import { decider, legalMoves } from '../../engine/moves.js';
import { seedRng } from '../../engine/rng.js';
import { view, type PlayerView } from '../../engine/view.js';
import { randomAgent } from '../../agents/random.js';
import { DeterminizeError, prepareDeterminizer } from '../../agents/determinize.js';
import { boardDecks, boardLine, boardPair, loadSideboardPlans } from '../../sim/sideboard.js';
import { runMatch } from '../../sim/runner.js';
import type { MatchJob } from '../../sim/games.js';
import { setLineObserver } from '../../sim/decision-log.js';
import { validateLine } from '../../tools/selfplay-log.js';
import { loadSpot, saveSpot } from '../../tools/spot-schema.js';
import { resolveHand } from '../../tools/goldfish.js';
import { main } from '../../cli/index.js';
import type { DefId, GameState, PlayerId } from '../../engine/types.js';

const TMP = mkdtempSync(join(tmpdir(), 'matchup-lab-sideboard-'));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

const BOARD = boardDecks();
const PLANS = loadSideboardPlans().plans;
// The tests read the cards from the plan file, so editing the plan does not need a test change.
const ids = (es: readonly DeckEntry[]): DefId[] => [...new Set(resolveDeck({ main: [...es] }))];
/** Deck A's sideboard-only cards that come in on the play. */
const NEW_IN_A = PLANS.deckA.play.in.filter((e) => !loadDeckFile('deckA').main.some((m) => m.name === e.name));
const SIDES = [0, 1] as const;
const key = (ids: readonly DefId[]): string => [...ids].sort().join(',');
const listKey = (l: DeckList): string => key(resolveDeck(l));
const owned = (s: GameState, p: PlayerId): string => key(Object.values(s.objects).filter((o) => o.owner === p && o.token === undefined).map((o) => o.defId));
const countOf = (es: readonly DeckEntry[], name: string): number => es.filter((e) => e.name === name).reduce((n, e) => n + e.count, 0);

describe('the shipped plan', () => {
  it('gives four 60-card lists inside each 75, each the main deck with exactly the planned swap', () => {
    const { plans } = loadSideboardPlans();
    let checked = 0;
    for (const [starter, pair] of BOARD.byStarter.entries()) {
      for (const p of SIDES) {
        const file = p === 0 ? 'deckA' : 'deckB';
        const base = loadDeckFile(file);
        const swap = plans[file][starter === p ? 'play' : 'draw'];
        const list = pair[p];
        expect(resolveDeck(list)).toHaveLength(60);
        for (const name of new Set([...base.main, ...(base.side ?? []), ...list.main].map((e) => e.name))) {
          const n = countOf(list.main, name);
          expect(n, name).toBe(countOf(base.main, name) - countOf(swap.out, name) + countOf(swap.in, name));
          expect(n, name).toBeLessThanOrEqual(countOf(base.main, name) + countOf(base.side ?? [], name));
          checked++;
        }
        expect(listKey(list)).not.toBe(listKey(base));
      }
    }
    expect(checked).toBeGreaterThan(80);
  });
});

describe('a bad plan is refused with the problem named', () => {
  const good = loadSideboardPlans();
  const write = (edit: (p: { status: string; plans: Record<string, Record<string, { in: unknown[]; out: unknown[] } | undefined>> }) => void): string => {
    const p = structuredClone(good) as never as Parameters<typeof edit>[0];
    edit(p);
    const file = join(TMP, 'plan.json');
    writeFileSync(file, JSON.stringify(p));
    return file;
  };
  const cases: [string, Parameters<typeof write>[0], RegExp][] = [
    ['not 60 cards', (p) => { p.plans.deckA!.play!.in.pop(); }, /plans\.deckA\.play: \d+ card\(s\) in but \d+ out; the deck must keep its 60 cards/],
    ['too many out', (p) => { p.plans.deckB!.draw!.out = [{ count: 5, name: 'Reckless Rage' }]; }, /deckB\.draw\.out: 5 Reckless Rage, but the main deck has 4/],
    ['not in the sideboard', (p) => { p.plans.deckB!.play!.in = [{ count: 3, name: 'Lightning Bolt' }]; }, /deckB\.play\.in: 3 Lightning Bolt, but the sideboard has 0/],
    ['a card twice', (p) => { p.plans.deckA!.draw!.out = [{ count: 1, name: 'Duress' }, { count: 1, name: 'Duress' }]; }, /deckA\.draw\.out lists Duress twice/],
    ['a count that is not a number', (p) => { p.plans.deckA!.draw!.out = [{ count: '2', name: 'Duress' }]; }, /deckA\.draw\.out\[0\] must be/],
    ['a missing side', (p) => { p.plans.deckA!.draw = undefined; }, /plans\.deckA\.draw is missing/],
    ['an unknown status', (p) => { p.status = 'done'; }, /status must be "draft" or "confirmed"/],
  ];
  it.each(cases)('%s', (_name, edit, re) => { expect(() => boardDecks(write(edit))).toThrow(re); });
  it('a draft plan loads, and its reports say DRAFT; a confirmed one does not', () => {
    for (const status of ['draft', 'confirmed'] as const) {
      const b = boardDecks(write((p) => { p.status = status; }));
      expect(b.status).toBe(status);
      expect(/DRAFT nobody has confirmed/.test(boardLine(b.status))).toBe(status === 'draft');
    }
  });
  it('not JSON, or no file', () => {
    const file = join(TMP, 'broken.json');
    writeFileSync(file, '{');
    expect(() => boardDecks(file)).toThrow(/broken\.json: /);
    expect(() => boardDecks(join(TMP, 'absent.json'))).toThrow(/ENOENT/);
  });
});

describe('the match runner', () => {
  const JOB: MatchJob = { deckA: 'deckA', deckB: 'deckB', agentA: { kind: 'random' }, agentB: { kind: 'random' }, play: 'random', check: true };

  it('rolledStarter is the starter newGame rolls', () => {
    const starters = Array.from({ length: 200 }, (_, seed) => {
      const s = rolledStarter(seed);
      expect(newGame('deckA', 'deckB', seed, 'random').startingPlayer).toBe(s);
      return s;
    });
    expect(new Set(starters).size).toBe(2);
  });

  it.each(['random', 'alternate'] as const)('play %s: every game uses the lists of whoever starts, and the log says sideboarded', async (play) => {
    const seen = new Map<number, PlayerId>();
    const ends: unknown[] = [];
    setLineObserver((state, line) => {
      if (line.type === 'end') { ends.push(line); return; }
      if (seen.has(line.game)) return;
      seen.set(line.game, state.startingPlayer);
      for (const p of SIDES) expect(owned(state, p)).toBe(listKey(boardPair(BOARD, state.startingPlayer)[p]));
    });
    try { await runMatch({ ...JOB, play, board: BOARD.byStarter, log: TMP }, { games: 12, seed: 5, workers: 0 }); } finally { setLineObserver(null); }
    expect(seen.size).toBe(12);
    expect(new Set(seen.values()).size).toBe(2);
    for (const e of ends) { expect(e).toMatchObject({ sideboarded: true }); expect(validateLine(e)).toEqual([]); }
  }, 60_000);

  it('without board: the main decks, and the log line is as before', async () => {
    let games = 0;
    setLineObserver((state, line) => {
      if (line.type !== 'end') return;
      games++;
      expect(line).not.toHaveProperty('sideboarded');
      expect(owned(state, 0)).toBe(listKey(loadDeckFile('deckA')));
      expect(owned(state, 1)).toBe(listKey(loadDeckFile('deckB')));
    });
    try { await runMatch({ ...JOB, log: TMP }, { games: 4, seed: 5, workers: 0 }); } finally { setLineObserver(null); }
    expect(games).toBe(4);
  }, 60_000);

  it('same games in this thread and on 2 workers', async () => {
    const job: MatchJob = { ...JOB, board: BOARD.byStarter };
    const a = await runMatch(job, { games: 12, seed: 9, workers: 0, blockSize: 4 });
    const b = await runMatch(job, { games: 12, seed: 9, workers: 2, blockSize: 4 });
    expect(b.perGame).toEqual(a.perGame);
  }, 60_000);

  it('the searching agent plays both sides from the planned lists', async () => {
    const mcts = { mode: 'uct', samples: 2, iterations: 4 } as const;
    // With the wrong lists the agent cannot deal a sample and silently plays greedy's move (mode
    // 'fallback'), so every decision that is not in the middle of an operation must be searched.
    const brought = new Set([...ids(NEW_IN_A), ...ids(PLANS.deckB.draw.in)]);
    let withSideboardCard = 0;
    setLineObserver((_state, line) => {
      if (line.type !== 'decision' || line.view.pendingChoice !== null) return;
      expect(line.search?.mode, `game ${line.game} decision ${line.d}`).not.toBe('fallback');
      if (Object.values(line.view.objects).some((o) => brought.has(o.defId))) withSideboardCard++;
    });
    try {
      await runMatch({ ...JOB, play: 'alternate', agentA: { kind: 'mcts', mcts }, agentB: { kind: 'mcts', mcts }, board: BOARD.byStarter, log: TMP }, { games: 2, seed: 3, workers: 0 });
    } finally { setLineObserver(null); }
    expect(withSideboardCard).toBeGreaterThan(10);
  }, 120_000);
});

/** Mid-game views of random games after sideboarding. */
function boardViews(starter: PlayerId, viewer: PlayerId, games: number): PlayerView[] {
  const [a, b] = boardPair(BOARD, starter);
  const out: PlayerView[] = [];
  for (let seed = 1; seed <= games; seed++) {
    const s = newGame(a, b, seed, starter);
    const agents = [randomAgent(seed), randomAgent(seed + 1000)];
    while (!s.result) {
      const p = decider(s);
      if (p === null) break;
      if (p === viewer && s.turn >= 8 && s.pendingChoice === null && s.pending === null) { out.push(view(s, viewer)); break; }
      const move = agents[p]!.choose({ player: p, moves: legalMoves(s, p), view: () => view(s, p) } as never);
      applyMoveInPlace(s, move);
    }
  }
  return out;
}

describe('the determinizer', () => {
  it('deals the opponent the planned 60: cards brought in turn up hidden, cards taken out never do', () => {
    for (const starter of SIDES) for (const viewer of SIDES) {
      const opp: PlayerId = viewer === 0 ? 1 : 0;
      const pair = boardPair(BOARD, starter);
      const swap = PLANS[opp === 0 ? 'deckA' : 'deckB'][starter === opp ? 'play' : 'draw'];
      const hiddenHand = new Set<DefId>();
      let samples = 0;
      for (const v of boardViews(starter, viewer, 8)) {
        const det = prepareDeterminizer(v, pair);
        const rng = seedRng(7);
        for (let i = 0; i < 40; i++) {
          const s = det.sample(rng);
          expect(owned(s, opp)).toBe(listKey(pair[opp]));
          for (const id of s.zones.hand[opp]) if (v.objects[id] === undefined) hiddenHand.add(s.objects[id]!.defId);
          samples++;
        }
      }
      expect(samples).toBeGreaterThan(100);
      for (const d of ids(swap.in)) expect(hiddenHand.has(d), d).toBe(true);
      const gone = ids(swap.out).filter((d) => !resolveDeck(pair[opp]).includes(d));
      for (const d of gone) expect(hiddenHand.has(d), d).toBe(false);
    }
  }, 60_000);

  it('control: the main decks cannot explain a view that shows a sideboard card', () => {
    const pair = boardPair(BOARD, 0);
    const v = boardViews(0, 0, 8).find((x) => Object.values(x.objects).some((o) => o.owner === 0 && ids(NEW_IN_A).includes(o.defId)));
    expect(v).toBeDefined();
    expect(() => prepareDeterminizer(v!, pair)).not.toThrow();
    expect(() => prepareDeterminizer(v!, ['deckA', 'deckB'])).toThrow(DeterminizeError);
  });
});

describe('hand, spot and match with --board', () => {
  async function run(argv: string[]): Promise<{ code: number; out: string; err: string }> {
    const out: string[] = [];
    const err: string[] = [];
    const spies = [
      vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { out.push(a.join(' ')); }),
      vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { err.push(a.join(' ')); }),
      vi.spyOn(process.stderr, 'write').mockImplementation(() => true),
    ];
    try { return { code: await main(argv), out: out.join('\n'), err: err.join('\n') }; } finally { for (const s of spies) s.mockRestore(); }
  }
  const SAYS = BOARD.status === 'draft' ? /decks: both after sideboarding.*DRAFT/ : /decks: both after sideboarding/;
  const seven = (list: DeckList, first: string[]): string[] => {
    const rest = list.main.flatMap((e) => Array.from({ length: e.count - first.filter((n) => n === e.name).length }, () => e.name));
    return [...first, ...rest].slice(0, 7);
  };
  /** A legal seven on the play after sideboarding that game 1 cannot draw. */
  const G2_HAND = seven(boardPair(BOARD, 0)[0], [NEW_IN_A[0]!.name]);
  /** A seven with one more copy of a card than deck A keeps on the draw. */
  const OUT = PLANS.deckA.draw.out[0]!;
  const kept = countOf(boardPair(BOARD, 1)[0].main, OUT.name);
  const CUT_HAND = [...Array.from({ length: kept + 1 }, () => OUT.name), ...seven({ main: loadDeckFile('deckA').main.filter((e) => e.name !== OUT.name) }, [])].slice(0, 7);
  const tiny = ['--max-games', '4', '--batch', '4', '--goldfish-games', '2', '--workers', '0'];

  it('hand: checks the seven against the list after sideboarding, for both decks', async () => {
    const ok = await run(['hand', '--hand', G2_HAND.join(';'), '--play', '--board', ...tiny]);
    expect(ok.code, ok.err).toBe(0);
    expect(ok.out).toMatch(SAYS);
    const g1 = await run(['hand', '--hand', G2_HAND.join(';'), '--play', ...tiny]);
    expect(g1.code).toBe(2);
    expect(g1.err).toMatch(/not a legal draw from decks\/deckA\.json \(the 60-card main deck\)/);
    const g2 = await run(['hand', '--hand', CUT_HAND.join(';'), '--draw', '--board', ...tiny]);
    expect(g2.code).toBe(2);
    expect(g2.err).toMatch(/not a legal draw from deck A after sideboarding on the draw/);
    for (const [onThePlay, starter] of [[true, 0], [false, 1]] as const) {
      const r = resolveHand({ hand: seven(boardPair(BOARD, starter)[0], []), mulligans: 0, onThePlay, board: true });
      expect([listKey(r.deck), listKey(r.oppDeck as DeckList)]).toEqual(boardPair(BOARD, starter).map(listKey));
    }
  }, 120_000);

  it('spot: takes the lists of whoever was on the play, and refuses a file with its own decks', async () => {
    for (const starter of SIDES) {
      const v = boardViews(starter, 0, 1)[0]!;
      expect(loadSpot(saveSpot(v), { board: BOARD.byStarter }).decks.map((d) => listKey(d as DeckList))).toEqual(boardPair(BOARD, starter).map(listKey));
    }
    const v = boardViews(0, 0, 8).find((x) => Object.values(x.objects).some((o) => o.owner === 0 && ids(NEW_IN_A).includes(o.defId)))!;
    const file = join(TMP, 'spot.json');
    writeFileSync(file, JSON.stringify(saveSpot(v)));
    const ok = await run(['spot', '--file', file, '--board', '--workers', '0']);
    expect(ok.code, ok.err).toBe(0);
    expect(ok.out).toMatch(SAYS);
    writeFileSync(file, JSON.stringify(saveSpot(v, { decks: boardPair(BOARD, 0) })));
    const both = await run(['spot', '--file', file, '--board', '--workers', '0']);
    expect(both.code).toBe(2);
    expect(both.err).toMatch(/names its own decks/);
  }, 120_000);

  it('match: says the decks are sideboarded only with --board, in text and JSON', async () => {
    const argv = ['match', '--a', 'random', '--b', 'random', '--games', '2', '--workers', '0'];
    expect((await run([...argv, '--board'])).out).toMatch(SAYS);
    expect((await run(argv)).out).not.toMatch(/sideboard/);
    const j = JSON.parse((await run([...argv, '--board', '--json'])).out) as { board?: string; args: { board?: boolean } };
    expect(j).toMatchObject({ board: BOARD.status, args: { board: true } });
    const g1 = JSON.parse((await run([...argv, '--json'])).out) as object;
    expect(g1).not.toHaveProperty('board');
  }, 60_000);
});
