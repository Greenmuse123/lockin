<p align="center">
  <img src="docs/assets/hero.svg" width="100%" alt="lockin: seven gates on a rail, grill, spec, slice, build, prove, ship, retro. A human approves grill and prove.">
</p>

<p align="center">
  <a href="https://github.com/Greenmuse123/lockin/actions/workflows/ci.yml"><img src="https://github.com/Greenmuse123/lockin/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <img src="https://img.shields.io/badge/dependencies-0-2E7D4F" alt="zero dependencies">
  <img src="https://img.shields.io/badge/node-%E2%89%A520-1D2A33" alt="Node 20 or newer">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-6B7A86" alt="MIT license"></a>
</p>

# lockin

Your coding agent says it's done. lockin decides whether it is.

lockin is a software factory you install into any repo. It walks an agent through seven stages, and between every stage stands a **gate**: a plain script that reads the work and the run's hash-chained ledger, and refuses to advance until the contract is met. Open questions block the plan. Code without a failing test first is refused. The builder can't grade its own work: a *different* model has to sign off, and so do you. And every mistake you correct becomes a check, so it can't ship twice.

Works with Claude Code, Codex, Gemini CLI, or anything that reads `AGENTS.md`. Zero dependencies. Node 20+. MIT.

<p align="center">
  <img src="docs/assets/demo.svg" width="100%" alt="A recorded lockin run: the grill gate fails on an open question; a slice goes RED, then GREEN; the prove gate refuses a builder grading its own work; a different model returns SHIP; the human approves; the gate passes.">
</p>

<sub>Every line above is real output from [`examples/hello-run`](examples/hello-run/TRANSCRIPT.md), a complete run through all seven gates, recorded by `scripts/record-example.mjs`; a test keeps its commands in step with the CLI.</sub>

## Try it in two minutes

```bash
cd your-repo
npx github:Greenmuse123/lockin init          # adds AGENTS.md and factory/ (never overwrites your files)
node factory/lockin.mjs doctor               # checks node, config, models on PATH, hooks
node factory/lockin.mjs hooks install        # git pre-commit + Claude Code guard hooks
```

Then tell your agent what you want. With the skills installed, "lock in and add password reset" is enough. The agent drives the run; you step in twice, in your own terminal:

```bash
node factory/lockin.mjs approve              # after the grill, and after the other model says SHIP
```

Want to look around first? `node factory/lockin.mjs status` shows where a run is and what's next, and `node factory/lockin.mjs context` prints only the files the current stage is allowed to read.

## The seven gates

| | Stage | The agent produces | The gate refuses to pass until |
|---|---|---|---|
| 01 | **grill** | `grill.md` | every question about the design is answered, and **you** approve the decisions |
| 02 | **spec** | `spec.md` | goals, non-goals and checkbox acceptance criteria exist |
| 03 | **slice** | `slices.json` | the work is cut into thin slices with real verify commands, then **locks** those commands |
| 04 | **build** | your code | every slice was seen failing (**RED**) before it passed (**GREEN**) |
| 05 | **prove** | `proof.md`, `verdict.json` | the proof matches the current tree, a **different model** returned SHIP on it, and **you** approve |
| 06 | **ship** | `ship.md` | the named commit holds exactly the proven tree, and every check passes |
| 07 | **retro** | `retro.md` | every correction is either a new **check** that passes its self-test, or a stated reason |

Small, well-understood change? `new --quick` runs only 03 to 06 and keeps the proof, the verifier and your approval. The [reference](docs/REFERENCE.md) has every rule each gate applies.

## What makes it different

**The gate is code, not a prompt.** Agents follow instructions until they don't. lockin's stage position is derived from a hash-chained ledger, and each gate is a deterministic check. The agent never gets to decide it's finished.

**Test-first is recorded, not requested.** `verify` logs each slice's RED and GREEN runs. A slice with no recorded failure before its first pass can't get through 04.

**Two models, one verdict.** The builder hands a proof to a verifier on a different model (Claude builds, Codex checks, by default). The verdict only counts if the dispatched verifier actually printed it for that exact proof.

**The factory gets stricter every run.** `learn` turns a correction into a check with a failing and a passing example. From then on the pre-commit hook, the ship gate and CI all run it.

**Hidden scenarios, if you want them.** Keep acceptance checks outside the repo, out of the builder's view (best-effort, and the reference says where it stops). `prove` reports only how many passed.

**It says what it can't do.** Some guarantees are enforced, some are tamper-evident, some are best-effort. The [enforcement table](docs/REFERENCE.md#what-is-enforced-and-what-isnt) says which is which.

## Where the ideas come from

lockin stitches together three bodies of work on making agents reliable:

| Doctrine | What lockin takes from it |
|---|---|
| **Interpretable Context Methodology**, Jake Van Clief & David McDermott ([paper](https://arxiv.org/abs/2603.16021), [code](https://github.com/RinDig/Interpretable-Context-Methodology)) | The skeleton: numbered stages, one contract per stage, layered context, state kept in files, humans at the boundaries. |
| **Matt Pocock's skills** ([mattpocock/skills](https://github.com/mattpocock/skills)) | The front half: grill the human before code, a shared glossary, tracer-bullet vertical slices, red-green-refactor. |
| **pstack**, Lauren Tan / poteto ([cursor/plugins/pstack](https://github.com/cursor/plugins/tree/main/pstack)) | The back half: prove it on the real artifact, an independent verifier, lessons encoded as checks instead of more instructions. |

lockin is not affiliated with or endorsed by any of them. [DOCTRINE.md](DOCTRINE.md) maps each principle to the code that enforces it; [CREDITS.md](CREDITS.md) has the details.

## Install options

| How | Command | You get |
|---|---|---|
| Into a repo (any harness) | `npx github:Greenmuse123/lockin init` | `AGENTS.md`, `factory/` with the vendored CLI, a `CLAUDE.md` import |
| Claude Code plugin | `/plugin marketplace add Greenmuse123/lockin` then `/plugin install lockin@lockin` | the 5 skills, the guard hook and the session brief, in every project |
| Skills only (Codex, Cursor, Gemini, others) | `npx skills add Greenmuse123/lockin` | the 5 skills in `skills/*/SKILL.md` |
| Offline | `git clone https://github.com/Greenmuse123/lockin && node lockin/bin/lockin.mjs init --dir your-repo` | same as the first |

Add `--gemini` to `init` for a `GEMINI.md` import, and `--ci` for a workflow that runs every check on each push and pull request. Upgrade later with `npx github:Greenmuse123/lockin init --upgrade`.

## Commands

`init · new · status · context · gate · approve · rewind · verify · prove · check · learn · dispatch · doctor · hooks`

Run `node factory/lockin.mjs --help`. Every command exits non-zero on failure and prints the fix.

## Learn more

- [Reference](docs/REFERENCE.md): every gate rule, the quick lane, rewinds, hidden scenarios, multi-model setup, and the full enforcement table
- [Recorded example](examples/hello-run/TRANSCRIPT.md): one run, all seven gates, real output
- [Doctrine](DOCTRINE.md): each principle and where it is enforced
- [Security](SECURITY.md): verify commands and checks run with your privileges, like `npm test`; read this before using lockin on a repo you don't trust
- [Contributing](CONTRIBUTING.md): new behavior needs a test; new rules should be checks, not prose
- [Changelog](CHANGELOG.md)

## License

MIT. See [LICENSE](LICENSE).
