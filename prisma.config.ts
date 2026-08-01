import { defineConfig, env } from 'prisma/config';

if (process.env.CARECOMMAND_DISABLE_DOTENV !== 'true') {
  await import('dotenv/config');
} else if (process.env.RECEPTIONIST_MIGRATION_NETWORK_GUARD_PROVEN !== 'dns,http,https,net,tls') {
  throw new Error('Disabled-dotenv Prisma execution requires the preloaded receptionist migration network guard');
}

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
  },
  datasource: {
    // Migrations/CLI run as the owner role when DATABASE_MIGRATION_URL is set;
    // otherwise fall back to the runtime DATABASE_URL (single-role setups).
    url: process.env.DATABASE_MIGRATION_URL ?? env('DATABASE_URL'),
    ...(process.env.SHADOW_DATABASE_URL ? { shadowDatabaseUrl: process.env.SHADOW_DATABASE_URL } : {}),
  },
});
