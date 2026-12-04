import type { PuzzleDefinition } from './types.js';

export function definePuzzle(id: string, number: number, solution: string, alphabet: string,
  starterPlainLetters: string, clue: string): PuzzleDefinition {
  const starters = Object.freeze(Object.fromEntries([...starterPlainLetters].map(plain =>
    [alphabet[plain.charCodeAt(0) - 65]!, plain])));
  return Object.freeze({ id, number, solution, alphabet, starters, clue });
}
