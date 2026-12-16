import fc from "fast-check";
import { PROPERTY_SEED } from "./terminal-text-arb.js";

export function modelClock() {
  let time = Date.UTC(2025, 0, 1);
  return {
    now: () => time,
    advance(ms: number) {
      time += ms;
    },
  };
}

export function longCommands<Model extends object, Real>(command: fc.Arbitrary<fc.Command<Model, Real>>) {
  const sequences = fc.commands<Model, Real>([command], {
    maxCommands: 100,
    size: "max",
    replayPath: process.env.FC_REPLAY_PATH,
  });
  type Sequence = Iterable<fc.Command<Model, Real>>;
  // Filtering the arbitrary itself would also reject shorter shrinks.
  class LongSequences extends fc.Arbitrary<Sequence> {
    generate(random: fc.Random) {
      let sample = sequences.generate(random, undefined);
      while (Array.from(sample.value_).length < 50) sample = sequences.generate(random, undefined);
      return sample;
    }
    canShrinkWithoutContext(value: unknown): value is Sequence {
      return sequences.canShrinkWithoutContext(value);
    }
    shrink(value: Sequence, context: unknown) {
      return sequences.shrink(value, context);
    }
  }
  return new LongSequences();
}

export function modelRunOptions(overrides?: { seed?: number; path?: string; numRuns?: number }) {
  return {
    seed: overrides?.seed ?? Number(process.env.FC_SEED ?? PROPERTY_SEED),
    path: overrides?.path ?? process.env.FC_PATH ?? "",
    numRuns: overrides?.numRuns ?? (process.env.FC_PATH ? 1 : 50),
  };
}
