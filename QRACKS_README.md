<div align="center">
  <img src="./public/logo.svg" alt="QRACKS logo" width="220" />

  <p><strong>Sports prediction pools, made simple.</strong></p>

  <p>
    Create a pool, invite your friends, collect predictions, publish results,
    and keep the standings updated automatically.
  </p>

  <p>
    <a href="https://qracks.net"><strong>Open QRACKS</strong></a>
  </p>
</div>

---

> This is the long-form English overview. The main [README.md](README.md) is the project's front page, and the detailed, up-to-date documentation (in Spanish) starts at **[docs/README.md](docs/README.md)**. Each section below links to where its details now live. Checked against `main` `9982f6d`.

## About QRACKS

QRACKS is a lightweight web platform for running sports prediction pools with friends, coworkers, or private communities.

An organizer creates a pool and shares its private link. Participants join, set a personal PIN, submit their predictions before each deadline, and follow the leaderboard as results are published.

The product started as a Liga MX pool for one group of friends and evolved into a multi-pool platform designed around simplicity, privacy, and trust.

> Running a sports pool should feel as easy as creating a WhatsApp group.

## What you can do

### Participants

- Join a pool from its shared link
- Create and use a personal four-digit PIN
- Submit predictions before the matchday deadline
- Save picks automatically
- Follow the countdown until picks lock
- Review open, live, and completed matchdays
- See standings, scoring history, and previous tournaments
- Change participant on shared devices

### Pool administrators

- Create and edit matchdays
- Select teams based on the configured competition
- Set deadlines for every round
- Track who has submitted picks without revealing their predictions
- Prepare WhatsApp reminders for pending participants
- Capture results manually or retrieve suggestions from TheSportsDB
- Publish results and update the leaderboard
- Add, rename, remove, and manage participants
- Reset participant PINs
- Configure the pool, league, season, and entry fee (the server protects name, entry fee and points behind the administrator password; older pools created without one are the exception, see [access rules](docs/flujos/acceso.md#6-límites-y-reglas-que-protege-el-servidor))
- Configure liguilla scoring rules (Liga MX only)
- Close a tournament while preserving its final standings and champion, or start a new one
- Upgrade the pool to the paid Plus plan for larger groups and more matchdays

Details: [matchdays and tournaments](docs/flujos/jornadas.md), [predictions and scoring](docs/flujos/pronosticos.md), [plans](docs/flujos/planes.md).

### Platform operations

- Review all pools from a private platform dashboard
- Inspect pool status and activity
- Manage pool information
- Review plans, entitlements (Free, Plus, special grants) and Stripe payments
- Configure global operating settings, including plan prices and limits

Details: [payments](docs/flujos/pagos.md) and [operations](docs/OPERATIONS.md).

## How it works

1. An organizer creates a pool.
2. QRACKS generates a permanent pool link.
3. The organizer shares the link with participants.
4. Participants join, create a PIN, and submit their picks.
5. Predictions lock automatically at the configured deadline.
6. The organizer publishes the match results.
7. QRACKS calculates points and updates the standings.

## Product principles

QRACKS is built around five principles:

- **Simplicity over complexity** — common tasks should be easy to understand and complete.
- **Trust above everything** — deadlines, privacy, scoring, and results must behave predictably.
- **Mobile-first** — every core flow should work comfortably on a phone.
- **Fast enough to disappear** — the product should stay out of the competition itself.
- **Useful before impressive** — practical improvements take priority over unnecessary features.

## Privacy and competition integrity

QRACKS includes safeguards designed for private social pools:

- Participant PINs and administrator passwords are stored as hashes
- Open predictions are hidden from other participants
- Administrators can see who submitted without seeing their picks
- Deadlines are validated by the server
- Draft results of current matchdays are not sent to participants
- Incomplete results cannot be published
- Resetting a participant PIN invalidates previous sessions
- Repeated failed PIN and password attempts are limited
- QRACKS charges only for software (the optional Plus plan); it does not hold or distribute prize money, and cards are never stored by QRACKS

Who sees what, and which rules the server enforces: [access](docs/flujos/acceso.md) and [predictions](docs/flujos/pronosticos.md#2-quién-ve-qué).

QRACKS is intended for friendly prediction pools. It should not be used as a high-security financial or gambling platform.

## Supported competitions

Automatic result suggestions and league-specific team selection currently support:

- Liga MX
- Premier League
- La Liga
- Bundesliga
- Serie A
- Ligue 1
- UEFA Champions League

Organizers can still enter teams and results manually when needed. The liguilla (playoff) phase with its own scoring rules is available only for Liga MX.

## Tech stack

| Layer | Technology |
|---|---|
| Frontend | HTML, CSS, Vanilla JavaScript |
| Backend | Node.js, Express |
| Database | PostgreSQL |
| External data | TheSportsDB |
| Payments | Stripe Checkout (Plus plan) |
| Deployment | Render |

The frontend is currently delivered as a single-page application from `public/index.html`, with views determined by the URL. The backend (`server.js` plus domain modules) exposes the application API, enforces permissions, deadlines and plan limits, and persists data in PostgreSQL. Full description: [architecture](docs/ARQUITECTURA.md).

## Main routes

| Route | Purpose |
|---|---|
| `/` | Public landing page |
| `/crear` | Create a new pool |
| `/q/:slug` | Open a specific pool |
| `/a/:slug` | Open a pool straight into the administrator entry |
| `/demo` | Interactive demo with sample data |
| `/panel-plataforma` | Private platform dashboard |

The API endpoints are listed in [architecture](docs/ARQUITECTURA.md#2-servidor-serverjs).

## Project structure

```text
.
├── public/            # index.html (the whole UI), logos, images, robots.txt, sitemap.xml
├── server.js          # Express server and API
├── *.js               # domain modules: plans, liguilla, scoring, concurrency, sports data…
├── test/              # node:test suites (unit and real-server with PostgreSQL)
├── docs/              # documentation (Spanish), starting at docs/README.md
├── scripts/           # helper scripts, including the secret check
├── package.json
├── package-lock.json
├── render.yaml
└── README.md
```

What each module does: [architecture §4](docs/ARQUITECTURA.md#4-módulos).

## Run locally

### Requirements

- Node.js 18 or later
- A PostgreSQL database

### Setup

1. Clone the repository.

```bash
git clone https://github.com/alex-orozco1/Quinielas.git
cd Quinielas
```

2. Install dependencies.

```bash
npm install
```

3. Set the required environment variables.

```bash
export DATABASE_URL="postgresql://localhost:5432/qracks"
export PLATFORM_PASSWORD="local-dev-only"
```

4. Start the application.

```bash
npm start
```

5. Open `http://localhost:3000`.

Use a local database whose credentials come from your PostgreSQL setup (for example `PGUSER`/`PGPASSWORD` or `~/.pgpass`), never written into the URL or the repository. Keep `localhost` in the URL: it is how the server recognises local mode and turns off SSL and `Secure` cookies.

The server intentionally refuses to start when either required environment variable is missing.

Tests, time zones and local database setup: [development guide](docs/DESARROLLO.md).

## Deployment

The repository includes a `render.yaml` file for deployment on Render.

Required environment variables:

| Variable | Description |
|---|---|
| `DATABASE_URL` | PostgreSQL connection string |
| `PLATFORM_PASSWORD` | Initial password for the private platform dashboard |

Optional environment variables:

| Variable | Description |
|---|---|
| `PORT` | Application port; defaults to `3000` |
| `PG_POOL_MAX` | Maximum PostgreSQL connection pool size; defaults to `10` |
| `THESPORTSDB_API_KEY` | Needed to import fixtures and fetch automatic results; manual entry works without it |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `PUBLIC_BASE_URL` | Payments for the Plus plan: set all three or none (none turns payments off; a partial set fails closed) |

For hosted databases that require TLS, the server enables SSL automatically when the connection is not local.

Secret values live only in the hosting environment, never in the repository. Full variable list, health checks, logs, rollback, database security and payment setup: [operations](docs/OPERATIONS.md).

## Current product focus

The current roadmap prioritizes:

- Reliability and competition integrity
- A faster, safer administrator experience
- Mobile usability and accessibility
- A clearer landing page and stronger activation
- Sustainable growth toward the first 100 active pools

Broader monetization and multi-sport expansion will be evaluated separately.

## Status

QRACKS is an actively developed independent product. The public application is available at [qracks.net](https://qracks.net).

What is already in `main`, what is still open and what has not been verified in production: [status](docs/ESTADO.md).
