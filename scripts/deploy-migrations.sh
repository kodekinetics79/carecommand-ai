#!/usr/bin/env bash
set -euo pipefail

required_ack="APPLY_REVIEWED_CARECOMMAND_MIGRATIONS"
if [[ "${RELEASE_MIGRATION_ACK:-}" != "$required_ack" ]]; then
  echo "Refusing migration: set RELEASE_MIGRATION_ACK=$required_ack after release approval." >&2
  exit 1
fi
if [[ -z "${DATABASE_MIGRATION_URL:-}" ]]; then
  echo "Refusing migration: DATABASE_MIGRATION_URL is required for the isolated release job." >&2
  exit 1
fi
if [[ -z "${DATABASE_MIGRATION_PRINCIPAL:-}" ]]; then
  echo "Refusing migration: DATABASE_MIGRATION_PRINCIPAL is required for the isolated release job." >&2
  exit 1
fi

node --input-type=module <<'NODE'
  const connections = [
    ['migration', process.env.DATABASE_MIGRATION_URL],
    ['tenant', process.env.DATABASE_URL],
    ['platform', process.env.PLATFORM_DATABASE_URL],
    ['provider-probe', process.env.PROVIDER_PROBE_DATABASE_URL],
    ['worker', process.env.WORKER_DATABASE_URL],
    ['webhook', process.env.WEBHOOK_DATABASE_URL],
  ];
  const parsed = [];
  for (const [name, raw] of connections) {
    if (!raw) continue;
    let url;
    try { url = new URL(raw); } catch { throw new Error(`Refusing migration: ${name} database URL is invalid.`); }
    if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw new Error(`Refusing migration: ${name} database URL must use PostgreSQL.`);
    const username = decodeURIComponent(url.username || '');
    const database = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
    if (!username) throw new Error(`Refusing migration: ${name} database principal is missing.`);
    if (!database) throw new Error(`Refusing migration: ${name} database name is missing.`);
    if (url.searchParams.has('options')) {
      throw new Error(`Refusing migration: ${name} database URL must authenticate directly and cannot use options-based role assumption.`);
    }
    parsed.push({
      name,
      username,
      endpoint: [url.protocol, url.hostname.toLowerCase(), url.port || '5432', database, url.searchParams.get('sslmode') ?? ''],
    });
  }
  const migration = parsed.find(connection => connection.name === 'migration');
  if (!migration) throw new Error('Refusing migration: migration database URL is required.');
  const reservedRuntimeRoles = ['app_rls', 'app_platform', 'app_provider_probe', 'app_worker', 'app_webhook'];
  if (reservedRuntimeRoles.includes(migration.username)) {
    throw new Error(`Refusing migration: dedicated runtime principal ${migration.username} cannot own schema migrations.`);
  }
  if (migration.username !== process.env.DATABASE_MIGRATION_PRINCIPAL) {
    throw new Error('Refusing migration: URL principal does not match DATABASE_MIGRATION_PRINCIPAL.');
  }
  const duplicatePrincipals = parsed.filter((connection, index) =>
    parsed.findIndex(candidate => candidate.username === connection.username) !== index);
  if (duplicatePrincipals.length > 0) {
    throw new Error('Refusing migration: all configured owner, runtime, platform, provider-probe, worker, and webhook database principals must be pairwise distinct.');
  }
  for (const connection of parsed.slice(1)) {
    if (connection.endpoint.some((value, index) => value !== migration.endpoint[index])) {
      throw new Error(`Refusing migration: ${connection.name} database URL must use the exact migration protocol, host, port, database, and sslmode.`);
    }
  }
NODE

DATABASE_URL="$DATABASE_MIGRATION_URL" DATABASE_MIGRATION_URL="$DATABASE_MIGRATION_URL" npm run db:deploy
