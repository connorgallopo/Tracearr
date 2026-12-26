# Contributing to Tracearr

Thanks for considering a contribution. This document is how we work and what we expect. It is stricter than it used to be: two people maintain Tracearr in their spare time, and most of that time had started going to submissions that were generated, undiscussed, or both. The rules below are the fix. None of them are aimed at you.

Throughout, "maintainer" means an account with write access to this repository.

## Talk to Us First

Pull requests are closed for now. GitHub only lets maintainers open them on this repository. Everything else is open:

- **Bugs**: file a bug report with the issue template.
- **Feature requests and questions**: open a thread in [Discussions](https://github.com/connorgallopo/Tracearr/discussions).
- **Changes you want to build yourself**: open a Discussion written as an RFC (next section).

Discord is a good place to ask questions, but agreement is recorded on GitHub.

## Getting to Yes

If you want to build something, propose it before you write the code. Open a [Discussion](https://github.com/connorgallopo/Tracearr/discussions) that covers:

- the problem, and who has it
- the architecture: which routes, jobs, tables, settings or pages change, and how they fit what is already there
- the plan: the steps, what happens to existing installs on upgrade, and how you'd test it

Write it yourself; the rules on AI further down apply here too. If we agree, a maintainer labels it `planned` and works out with you how the code gets in. Without that label, assume the answer is not yet.

Expect replies in days, not hours. If a week passes with nothing, one ping on the thread is welcome.

## Project Structure

Tracearr is a monorepo using pnpm workspaces and Turborepo:

```
apps/
  e2e/          # Playwright end-to-end suite
  server/       # Fastify + Drizzle ORM + BullMQ + Socket.io
  web/          # React 19 + Vite + Tailwind + shadcn/ui
packages/
  emails/       # React Email templates the server renders
  shared/       # Types, Zod schemas, constants
  test-utils/   # Test factories and mocks
  translations/ # i18n
```

## Development Setup

```bash
# Start databases and Mailpit (TimescaleDB + Redis + an SMTP inbox at http://localhost:8025)
pnpm docker:up

# Install dependencies
pnpm install

# Start web and server
pnpm dev
```

## Pull Requests

For maintainers, and for anyone whose RFC was agreed. Every PR:

- Links the issue or discussion labelled `planned`.
- Stays inside the scope agreed there. A PR that grows past it is sent back to be split.
- Passes CI. Locally that is `pnpm lint && pnpm typecheck && pnpm test`; CI also runs the integration tier, the web tests, and the e2e suite.
- Fills in the PR template as-is. Replacing it with your tool's default output counts as not filling it in.
- Includes screenshots for UI changes.
- Comes with tests. New behavior needs tests; a bug fix needs a regression test unless the PR says why one isn't practical.
- Leaves translations alone. Non-English locale files are managed in Crowdin by volunteer translators. Edit only `packages/translations/src/locales/en/` and Crowdin does the rest (see `packages/translations/README.md`). PRs that hand-edit other locales are sent back.

### Commit Messages

Write commit messages in plain language. Describe what changed.

Good:

- `Add session termination endpoint`
- `Fix trust score calculation for users with no sessions`

Bad:

- `feat(sessions): implement termination functionality`
- `fix: resolve issue with calculation`

We don't use conventional commit prefixes.

## On AI-Assisted Code

We're fine with AI tools. Copilot, Claude, Cursor, whatever helps you work. The following are rules, not preferences.

**You wrote it.** AI can help with parts you name, and you must be able to explain and change every line. If during review you can't answer questions about your own diff, the PR is closed. A PR whose implementation the tool wrote and whose author's part was to review and test the output ("Claude wrote the code and tests, I checked it line by line and tested it live") is closed, disclosed or not, however good it looks. So is one from someone who says they don't know the language the project is written in. Owning the diagnosis or the manual testing doesn't change that.

**Disclose significant AI usage in the PR template.** Not every autocomplete, but if AI wrote a substantial part, tick the box and say which parts. "Used AI" is not enough; "wrote the Emby adapter myself, used Claude for the Zod schema and to chase down a socket race" is. The box tells us where to look harder. It is not permission for anything in the previous paragraph.

**Reply in your own words.** Review questions answered by pasting AI output end the review. If English isn't your first language and you translated your reply, say so; that's fine.

**Don't commit your local tooling.** `.claude/`, `CLAUDE.md`, `.cursor/`, `AGENTS.md`, editor settings. Run `git status` before you push.

We're not banning AI. A 5,000-line PR with no tests and an author who can't explain it is the thing we're preventing.

## Autonomous Agents and Generated Submissions

We don't accept contributions from autonomous agents. Pull requests and issues we believe were created autonomously are closed, and automated comments may be marked as spam. Bypassing or replacing the issue and PR templates counts.

The human-shaped version gets the same treatment: someone pointed an AI at something they wanted, opened whatever came out, and can't explain the diff. That gets closed too. Bug reports as well: fill in the template with what happened and attach logs. A report that swaps the template for an AI-written diagnosis and a suggested fix is closed, because generated analysis is not evidence.

**Escalation** is the same for all of the above. The first time, the submission is closed with a link to this document. The second time, the account is blocked from the repository. Separately, maintainers may close any issue, discussion, or PR at their discretion, without explanation.

## Testing

```bash
pnpm test:unit        # Unit tests (fast, run these often)
pnpm test             # Every mocked tier: unit, services, routes, auth, security
pnpm test:integration # Real TimescaleDB and Redis (pnpm docker:up first)
pnpm test:e2e         # Playwright; starts server and web itself, needs docker/docker-compose.test.yml up
```

New behavior needs tests. A bug fix needs a regression test unless the PR says why one isn't practical.

## Code Style

- React Query for server state
- PascalCase for components (`UserProfile.tsx`), camelCase for utils (`sessionService.ts`)

Linting is oxlint (type-aware, one pass over every workspace) and formatting is Prettier. Run `pnpm lint` and `pnpm format` before committing.

## Questions

Open a GitHub Discussion or ask on [Discord](https://discord.gg/a7n3sFd2Yw).
