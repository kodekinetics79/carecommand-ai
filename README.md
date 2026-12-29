# React + TypeScript + Vite

This template provides a minimal setup to get React working in Vite with HMR and some ESLint rules.

Currently, two official plugins are available:

- [@vitejs/plugin-react](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react) uses [Oxc](https://oxc.rs)
- [@vitejs/plugin-react-swc](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react-swc) uses [SWC](https://swc.rs/)

## React Compiler

The React Compiler is not enabled on this template because of its impact on dev & build performances. To add it, see [this documentation](https://react.dev/learn/react-compiler/installation).

## Expanding the ESLint configuration

If you are developing a production application, we recommend updating the configuration to enable type-aware lint rules:

```js
export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      // Other configs...

      // Remove tseslint.configs.recommended and replace with this
      tseslint.configs.recommendedTypeChecked,
      // Alternatively, use this for stricter rules
      tseslint.configs.strictTypeChecked,
      // Optionally, add this for stylistic rules
      tseslint.configs.stylisticTypeChecked,

      // Other configs...
    ],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.node.json', './tsconfig.app.json'],
        tsconfigRootDir: import.meta.dirname,
      },
      // other options...
    },
  },
])
```

You can also install [eslint-plugin-react-x](https://github.com/Rel1cx/eslint-react/tree/main/packages/plugins/eslint-plugin-react-x) and [eslint-plugin-react-dom](https://github.com/Rel1cx/eslint-react/tree/main/packages/plugins/eslint-plugin-react-dom) for React-specific lint rules:

```js
// eslint.config.js
import reactX from 'eslint-plugin-react-x'
import reactDom from 'eslint-plugin-react-dom'

export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      // Other configs...
      // Enable lint rules for React
      reactX.configs['recommended-typescript'],
      // Enable lint rules for React DOM
      reactDom.configs.recommended,
    ],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.node.json', './tsconfig.app.json'],
        tsconfigRootDir: import.meta.dirname,
      },
      // other options...
    },
  },
])
```

## Product positioning

CareCommand AI — Business Growth & Operations OS for Private Clinics.

- Purpose: a business/management platform for private clinics that helps owners and managers manage branches, improve front-desk efficiency, recover missed calls, convert leads into appointments, reactivate inactive customers, reduce no-shows, fill empty appointment slots, run intelligent marketing campaigns, track revenue leakage, improve reviews and referrals, monitor staff productivity and provider utilization, manage supplies, and control communication permissions and privacy settings.
- Guardrail: This platform is NOT an EHR, EMR, diagnostic system, treatment recommendation tool, prescription platform, lab interpretation service, or replacement for clinical judgment. It focuses on operational workflows and customer engagement only.

See the application UI for module names such as `Command Center`, `ClinicRadar AI`, `CareFlow Autopilot`, `GrowthPulse CRM`, `AI Front Desk`, `Smart Scheduling`, `Customer360`, `Campaigner`, `RevenuePulse`, `Opportunity Center`, `Provider Productivity`, `Staff Workflow`, `Reviews & Referrals`, `Inventory Intelligence`, `Documents & Partner Reports`, `Virtual Visit Booking`, `Privacy & Communication Controls`, `Integrations Hub`, `Security/Admin`, and `Settings`. `ClinicRadar AI` now surfaces Competitor Radar live data, `Reviews & Referrals` now includes Reputation Defense workflows, `Provider Productivity` is now backed by live provider profiles in PostgreSQL, and `Staff Workflow` now uses live staff profiles plus task completion mutations.

## Competitive product review

The expected clinic-management capabilities are covered: scheduling, CRM, communications, campaigns, revenue, staff, provider utilisation, inventory, reviews, telehealth, privacy controls, and integrations.

The main differentiator is `CareFlow Autopilot`: a closed-loop operating layer that moves beyond passive dashboards by detecting revenue leakage, verifying consent and operational guardrails, selecting the next-best action, executing safe workflows, escalating higher-impact decisions for approval, and preserving an explainable audit trail.

This creates a stronger product story than a collection of disconnected modules:

- `Outcome-driven`: recovered revenue and staff time saved are visible per playbook.
- `Human-governed`: higher-impact actions are routed to an approval inbox.
- `Consent-safe`: communication suppression and non-clinical boundaries are explicit.
- `Explainable`: each agent exposes its detect, verify, decide, and act trace.
- `Cross-module`: slot-fill, missed-call recovery, winback, and reputation workflows connect the full operating system.

## Backend quickstart

The production-oriented backend foundation lives in `server/`, with the PostgreSQL schema and migrations in `prisma/`.

```bash
cp .env.example .env
docker compose up -d postgres redis
npm run db:generate
npm run db:deploy
NODE_ENV=test SYNTHETIC_PROFILE=FUNCTIONAL SYNTHETIC_DATABASE_URL="$DATABASE_MIGRATION_URL" CONFIRM_SYNTHETIC_DATABASE=<disposable_database_name> npm run db:seed
npm run dev:all
```

- Frontend: `http://localhost:12000`
- API: `http://localhost:3001`
- OpenAPI document (development only): `http://localhost:3001/docs/json`
- Readiness probe: `http://localhost:3001/health/ready`
- Local development login:
  - Email: `admin@carecommand.ai`
  - Password: `ChangeMe123!`
- Optional local provider test login:
  - Email: `sarah.mitchell@carecommand.local`
  - Password: `Provider123!`
- Local development token: `POST http://localhost:3001/v1/auth/dev-token` when `VITE_AUTH_MODE=dev-token` and `NODE_ENV=development` are both true.

### Server test suite prerequisites

`npm test` runs the `server/**` suites against real services — they are integration
tests, not mocks — so three things must be true or specific suites fail for
environmental reasons rather than product ones:

1. **Redis must be reachable at `REDIS_URL`** (`docker compose up -d redis`).
   `autopilotRecovery`, `eligibilityReconciliationQueue`, `worker`,
   `queueNamespace` and one `observabilityPillars` case drain real BullMQ
   queues; `server/test/helpers/requireQueueRedis.ts` fails them fast and names
   the missing service instead of letting BullMQ retry into a test timeout.
2. **`DATABASE_URL` must authenticate as a working `app_rls` login.** Migrations
   deliberately do not bake an `app_rls` password into source, so a local
   checkout may not have one. Authenticate as the database owner and switch role
   instead — the same mechanism `server/scripts/withDisposableRlsDatabase.ts`
   uses — by appending `&options=-c role=app_rls` to the owner URL. Never
   `ALTER ROLE` to repair this: PostgreSQL roles are cluster-wide and it breaks
   every other database on the same server.
3. **`PLATFORM_DATABASE_URL` must authenticate as `app_platform`.** `pilotImport`
   builds the full app, and `platformRoutes` calls `assertPlatformDatabaseRole()`
   at registration; an invalid credential fails the whole suite at collection
   time with a `28P01` error rather than a test assertion.

Before using real customer data, configure a managed PostgreSQL service, managed Redis, a production identity provider, secret management, monitoring, encrypted backups, restore drills, and API integration tests. Production login/session wiring now uses short-lived JWT access tokens plus HttpOnly cookie-backed rotating refresh sessions; the seeded admin credential exists only for local development. See `docs/backend-architecture.md`.
The production baseline now includes live PostgreSQL-backed modules for dashboard summaries, scheduling, CRM, revenue intelligence, competitor radar, reputation defense, provider productivity, staff workflow, integrations, admin/security controls, staff tasks, partner report review mutations, conversations, AI front-desk reply mutations, and governed Autopilot actions.

## AI Advisory Room

CareCommand AI now includes a premium advisory layer that turns the product into a built-in operating team for owners.

- Provider strategy: `AI_PROVIDER=mock|ollama|openai|claude`
- Ollama adapter defaults to `OLLAMA_BASE_URL=http://localhost:11434` and `OLLAMA_MODEL=llama3.1`
- OpenAI and Claude adapters are adapter-ready and fall back to the mock provider when not configured
- Default runtime mode is `mock`, so the app works without any local LLM running
- The advisory layer is business-only: revenue, growth, front desk, competition, and operations guidance only
- Clinical diagnosis, treatment, prescriptions, and medical advice remain out of scope
- The room uses live app data and maps recommendations back to real modules and workflows

## Revenue Protection Command Center

CareCommand AI also includes a revenue-protection workflow for insurance readiness, patient responsibility capture, prior authorisation tracking, and payment follow-up.

- Provider strategy: `INSURANCE_PROVIDER=mock|stedi|availity|pverify|optum` and `PAYMENT_PROVIDER=mock|stripe|square|authorize_net|clover|paypal`
- Stedi and Stripe are server-side only; missing/invalid live credentials return an explicit setup/unavailable state and never silently fabricate a successful provider result
- `STEDI_TEST_MODE=true` keeps Stedi in sandbox mode when credentials exist; `STRIPE_SECRET_KEY` controls Stripe test/live behavior
- Refresh/status labels in the UI intentionally show `Mock Mode`, `Sandbox Active`, or `Live Active`
- The Stripe webhook verifies signatures, reconciles payment state atomically and idempotently, and never treats an unverified callback as a completed payment
- No card numbers, CVV, or raw payment payloads are stored; provider references and payment URLs only
- Insurance responses are normalized into internal eligibility and responsibility models before they reach the UI
- Separate-origin SPAs receive a rotating CSRF value for module-memory use and can bootstrap it from `/v1/auth/csrf`; refresh remains an HttpOnly cookie and the CSRF value is never stored locally

## Enterprise Admin, Security, and Integrations

The platform now exposes working enterprise control surfaces for access control, security posture, audit history, and integration readiness.

- Admin console endpoints: `/v1/admin/users`, `/v1/admin/users/:id/status`, `/v1/admin/users/:id/role`, `/v1/admin/users/:id/branches`, `/v1/admin/roles`, and `/v1/admin/audit-logs`
- Security endpoints: `/v1/security/posture`, `/v1/security/sessions`, `/v1/security/sessions/:userId/revoke`, and `/v1/security/login-history`
- Integration endpoints: `/v1/integrations/status` and `/v1/integrations/:provider/test`
- The admin console lists users, roles, clinic access, active sessions, login history, and audit logs using tenant-scoped PostgreSQL data
- Branch access updates persist per-user clinic access rows and keep primary clinic access visible in the UI
- Security posture reports auth mode, cookie posture, CSRF state, rate limiting, secret configuration, and enterprise warning signals without exposing secret values
- Integration status uses honest labels: `Mock Mode`, `Sandbox Ready`, `Sandbox Active`, `Live Not Configured`, and `Live Active`
- Mock and placeholder providers are safe fallbacks; they do not claim to be connected unless configuration is actually present
- Non-admin users do not see the Security/Admin nav item and the backend returns `403` for protected admin endpoints

### Provider configuration

- Auth: `JWT_SECRET`, `JWT_REFRESH_SECRET`, `VITE_AUTH_MODE=login-required` for production, `VITE_AUTH_MODE=dev-token` only for local development
- AI: `AI_PROVIDER=mock|ollama|openai|claude`, `OLLAMA_BASE_URL`, `OLLAMA_MODEL`, `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_MODEL`, `CLAUDE_API_KEY`, `CLAUDE_BASE_URL`, `CLAUDE_MODEL`
- Insurance: `INSURANCE_PROVIDER=mock|stedi|availity|pverify|optum`, `STEDI_API_KEY`, `STEDI_BASE_URL`, `STEDI_TEST_MODE`
- Payments: `PAYMENT_PROVIDER=mock|stripe|square|authorize_net|clover|paypal`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_SUCCESS_URL`, `STRIPE_CANCEL_URL`, `SQUARE_ACCESS_TOKEN`, `AUTHORIZE_NET_API_LOGIN_ID`, `AUTHORIZE_NET_TRANSACTION_KEY`
- Communications and marketing: `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER`, `SMTP_HOST`, `SMTP_USER`, `SMTP_PASS`, `WHATSAPP_ACCESS_TOKEN`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `META_APP_ID`, `META_APP_SECRET`
- Integration tests are configuration-aware: mock providers stay mock, sandbox providers stay sandbox, and live providers only report live when they are actually configured

## Frontend API bridge

The UI now authenticates against the local API and hydrates operational records from PostgreSQL for the executive dashboard, Customer360, customer profiles, scheduling, CRM leads, campaigns, reviews, competitor radar, reputation defense, provider productivity, staff workflow, inventory, partner reports and review actions, integrations, staff tasks, revenue snapshots, AI front-desk conversations and replies, and Autopilot approvals.

- Application screens use persisted API data and truthful empty/setup states; deterministic synthetic data is available only through the guarded test seeder.
- The topbar reports `API Live` when the readiness endpoint responds successfully.
- Required secrets: `JWT_SECRET` and `JWT_REFRESH_SECRET`.
- Refresh cookies are `HttpOnly`, `SameSite=Lax`, scoped to `/v1/auth`, and `Secure` in production; serve the app over HTTPS in production.
- Access tokens stay in memory only; refresh is restored via the cookie on page reload.
- Access tokens expire in 15 minutes; already-issued access tokens remain valid until they naturally expire.
- Auth endpoints are rate-limited; refresh/logout require a matching `X-CSRF-Token` plus CSRF cookie, with the response/bootstrap value held only in module memory for separate-origin SPAs.
- Passwords are stored as salted hashes; never commit plaintext credentials.
- Cross-site HTTPS requires `COOKIE_SAMESITE=none`, exact CORS origins and the implemented response/bootstrap CSRF flow.
- Future work: replace local email/password login with OIDC or SSO for production.

### Auth production checklist

- HTTPS is required in production.
- `JWT_SECRET` and `JWT_REFRESH_SECRET` must be set.
- Refresh cookies are `HttpOnly` and never exposed to JavaScript.
- `VITE_AUTH_MODE=dev-token` must stay disabled in production.
- Refresh and logout require a CSRF header/cookie match.
- OIDC/SSO remains the recommended long-term production identity path.

## Attended live voice UAT

The one-call Retell + installed-Google-Chrome acceptance harness is documented in [`docs/testing/LIVE_VOICE_UAT.md`](docs/testing/LIVE_VOICE_UAT.md). It is disabled by default and requires an expiring, process-scoped one-recipient authorization plus private Retell credentials.
