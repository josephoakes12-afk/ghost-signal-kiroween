# Ghost Signal

A daily cryptogram carried by sound. A modem sends a coded message as two audio tones. The browser turns the recording into letters and you work out the substitution. Play with a keyboard or touchscreen. Sound is optional.

[Play the live game](https://ghostsignal.builtby2.co.uk/) · [Try an archived Halloween transmission](https://ghostsignal.builtby2.co.uk/transmission/2026-11-08) · [Kiroween entry and credits](docs/kiroween-entry.md)

Kiro built the modem, the first playable browser puzzle and the initial daily puzzle rules and client. To trace one letter through the game, start with [the modem design](.kiro/specs/audio-codec-proof/design.md), then follow it to [the substitution board](web/src/puzzle.ts) and [the tests for guesses, hints and solves](test/backend-domain.test.ts).

## Run the judge edition

Install Node.js 24 and npm. From this directory run

```sh
npm ci
npm test
npm run dev
```

Open **http://127.0.0.1:4173/**. The local receiver starts on **8 November 2026**, so Today is playable whenever you review the project. This edition includes ten released transmissions from 3–12 November. The receiver, game and SQLite progress store run locally without credentials. The live site offers account sync and rankings against other players.

Choose **Show me how** for a short interactive lesson. On the board, tap a blank and type a letter. Matching symbols update together. Each distinct wrong guess costs one of five lives. Hints include a written clue and a single letter. On a solve the receiver reconstructs the wave, shows the phrase and offers a spoiler-free challenge.

To see the leaderboard from the film, open **Leaderboard** on transmission 006 and expand the ranked results. You can also [open the local leaderboard directly](http://127.0.0.1:4173/transmission/2026-11-08#leaderboard) once the preview is running. Both demo players have zero mistakes. Demo River Echo places first at 00:19 and Demo Ash Lantern second at 00:42. The game ranks their example finishes using the same rules as a live board. You can still play 006 yourself as a fresh guest.

To revisit the other sample dates, stop the server and run a date explicitly after building:

```sh
node scripts/judge-preview.mjs 2026-11-12
```

The local clock advances normally within the demonstration, and progress is kept in the ignored local data directory. Use the separate `/practice.html` page for a repeatable practice session. On Windows, `npm.cmd` can be used in PowerShell.

## The modem

The encoder writes a 48 kHz mono PCM WAV. At 100 bits per second, a 1,200 Hz tone represents zero and a 2,400 Hz tone represents one. The receiver validates the frame and checksum before displaying the letters. To decode the independent test recording, run

```sh
node dist/scripts/codec-cli.js decode src/audio/fixtures/hello-world.wav
```

It prints `Hi`. Kiro wrote the encoder and decoder shared by the browser and command-line tool. It also wrote the independent generator for this recording, so you can check the decoder without running the encoder first. [Kiro’s design](.kiro/specs/audio-codec-proof/design.md) · [Fixture generator](scripts/make-fixture.ts) · [Wire format](src/audio/FORMAT.md)

## Credits

In this edition, **Integration Assistant** means the separate AI coding assistant that reviewed and integrated Kiro’s work. The dated development notes, source comments and two test suite names use that role in place of the product name. The dates, tasks and contributors’ respective roles are preserved.

Ghost Signal is a Kiroween Resurrection entry by Joseph Oakes. Kiro’s backend note records the first seven puzzles and the original 133 tests. Use `npm run review:puzzles` to run Kiro’s offline checker across all ten included recordings and see whether each message survives a round trip through the modem. [Backend implementation note](.kiro/specs/daily-backend/kiro-domain-note.md) · [Puzzle checker](scripts/review-puzzles.ts) · [How we used Kiro](docs/kiroween-entry.md#how-we-used-kiro)

Original code is published under MIT. Included fonts, provider marks and the name-seed adaptation carry their accompanying notices. [Licence](LICENSE) · [Third-party credits](docs/kiroween-entry.md#reuse-and-credits)
