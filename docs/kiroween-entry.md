# Ghost Signal

**Resurrection · A daily cryptogram carried by sound**

Kiro built the core of the playable game. It wrote the modem that carries the letters, the first browser board where you try substitutions, and the initial daily rules that remember a guess, reveal a hint and recognise a solve.

### The idea

What if the sound of a dial-up modem was the start of a game? In Ghost Signal, the noise coming through the receiver really contains letters. The receiver does the listening. You work out what the letters mean.

Each day brings one short transmission. Watch its waveform settle into a cipher, try a letter and see it change everywhere it occurs. Five different wrong guesses close the signal. A written clue and a single-letter hint can help. Crack the message and the wave comes back together. You can send a friend your time and mistakes without giving away the phrase.

### Try it

1. Open the game as a guest. The opening can be skipped. Sound is optional and the receiver works visually.
2. Choose **Show me how** for the short welcome transmission, or go straight to the grid. Select a blank and type the letter you think it represents.
3. Open the Archive and play transmission 006 to see the original November setting. Each attempt resumes where you left it. For a repeatable demonstration, use the public source build with fresh local browser storage.
4. In the local edition, open 006’s **Leaderboard** and expand the ranked results. Two labelled demo players finished with zero mistakes, so you can see how their active times decide first and second place.

[Play the Kiroween transmission](https://ghostsignal.builtby2.co.uk/transmission/2026-11-08) · [Play today’s game](https://ghostsignal.builtby2.co.uk/)

### How we used Kiro

I gave Kiro one test for the modem. Hand a fresh process a recording and it must recover the message from the sound alone. Kiro wrote the requirements, designed the wire format and implemented the TypeScript encoder, decoder and command-line tools. It also wrote a separate generator for a known recording. That gave us a way to catch a mistake even if the encoder and decoder both made it. You can run the decoder on that recording yourself and see it print `Hi`. [Kiro’s modem design](../.kiro/specs/audio-codec-proof/design.md) · [Run the proof](../README.md#the-modem)

The first playable prototype was Kiro’s browser receiver and substitution board. Kiro then implemented the first seven daily puzzles, the initial daily browser client and 133 tests for the backend rules and catalogue. The included test suites also show the later review changes, so you can trace a rule from that first implementation to the version you can play. [Practice puzzle](../web/src/puzzle.ts) · [Kiro’s backend note](../.kiro/specs/daily-backend/kiro-domain-note.md) · [Daily rules tests](../test/backend-domain.test.ts) · [Daily client tests](../test/frontend-client.test.ts)

When I needed a way to catch a broken transmission before players received it, Kiro wrote an offline puzzle checker. Run `npm run review:puzzles` in the source edition and it encodes and decodes every included puzzle. Kiro also reviewed the opening sequence. I directed the game and its visual design. The separate AI coding assistant credited in this edition as the Integration Assistant reviewed and integrated Kiro’s work and built the later animation, accounts, leaderboards and hosted release. The dated notes use this role label in place of its product name. [Puzzle checker](../scripts/review-puzzles.ts) · [Opening review](../.kiro/specs/spectral-arrival/kiro-review-note.md)

### How it was built

The browser draws its signal from real PCM samples and decodes frequency-shift keying at 1,200 and 2,400 Hz. The puzzle server checks substitutions and owns the attempt, timer and scoring. The public game runs on Vercel with Supabase Postgres and Auth. The local version uses SQLite and works without credentials. A public display name gives a player a repeatable ghost avatar. Optional accounts carry progress between devices.

### Reuse and credits

The small name-seed hash and mixer were adapted from Sidequest under MIT. The ghost artwork and seasonal accessories were made for Ghost Signal. Local fonts are Instrument Serif and Space Grotesk under the SIL Open Font License. Provider sign-in marks belong to their respective providers. [Avatar licence](../web/public/assets/branding/player-avatar-LICENSE.txt) · [Font notices](../web/public/assets/fonts) · [Provider artwork notices](../web/public/assets/branding/providers/README.md)
