import type { Prisma, PrismaClient } from '../../generated/prisma/client';
import { COMPLIANCE_FRAMEWORKS, expectedControlKeys } from '../../lib/complianceCatalog';

// ===========================================================================
// Compliance Readiness Center baseline seeding — reusable by the seed script
// and tenant onboarding. Idempotent per tenant; statuses are TRUTHFUL (no
// fabricated passing controls, no certification claims).
// ===========================================================================

const COMPLIANCE_RETENTION = [
  { dataClass: 'patient', retentionDays: 2555, legalBasis: 'HIPAA-aligned minimum retention (configurable per jurisdiction).' },
  { dataClass: 'appointment', retentionDays: 2555, legalBasis: 'Clinical record retention.' },
  { dataClass: 'payment', retentionDays: 2555, legalBasis: 'Financial records retention.' },
  { dataClass: 'audit', retentionDays: 2555, legalBasis: 'Audit-trail retention for accountability.' },
  { dataClass: 'evidence', retentionDays: 3650, legalBasis: 'Compliance evidence retention.' },
  { dataClass: 'security', retentionDays: 1095, legalBasis: 'Security telemetry retention.' },
  { dataClass: 'receptionist_recording', retentionDays: 30, legalBasis: 'Configurable call-recording schedule; legal/privacy approval required.' },
  { dataClass: 'receptionist_transcript', retentionDays: 90, legalBasis: 'Configurable call-transcript schedule; legal/privacy approval required.' },
] as const;

export async function seedComplianceBaseline(db: PrismaClient | Prisma.TransactionClient, tenantId: string) {
  for (const framework of COMPLIANCE_FRAMEWORKS) {
    const fw = await db.complianceFramework.upsert({
      where: { tenantId_key: { tenantId, key: framework.key } },
      update: { name: framework.name, description: framework.description, weight: framework.weight },
      create: { tenantId, key: framework.key, name: framework.name, description: framework.description, weight: framework.weight },
    });

    for (const control of framework.controls) {
      await db.complianceControl.upsert({
        where: { tenantId_frameworkId_controlKey: { tenantId, frameworkId: fw.id, controlKey: control.key } },
        update: { title: control.title, categoryKey: control.category, description: control.description },
        // Seeded as NOT_IMPLEMENTED on purpose. A control becomes satisfied when
        // it is observed by a posture signal or substantiated by evidence, never
        // because a seed file asserted it. The previous seed shipped six controls
        // as IMPLEMENTED with nothing behind them.
        create: {
          tenantId, frameworkId: fw.id, categoryKey: control.category, controlKey: control.key,
          title: control.title, description: control.description, status: 'NOT_IMPLEMENTED',
        },
      });
    }

    // Reconcile away controls this framework no longer defines — the twelve
    // generic categories that used to be cloned into all three frameworks.
    // Conservative by design: a control is only removed when nothing references
    // it, so no customer evidence, task, or exception is ever destroyed here.
    const expected = expectedControlKeys(framework.key);
    const stale = await db.complianceControl.findMany({
      where: { tenantId, frameworkId: fw.id, controlKey: { notIn: [...expected] } },
      select: { id: true, _count: { select: { controlEvidence: true, tasks: true, exceptions: true } } },
    });
    const removable = stale
      .filter(row => row._count.controlEvidence === 0 && row._count.tasks === 0 && row._count.exceptions === 0)
      .map(row => row.id);
    if (removable.length) {
      await db.complianceControl.deleteMany({ where: { tenantId, id: { in: removable } } });
    }
  }

  await db.tenantSecurityPolicy.upsert({
    where: { tenantId },
    update: {},
    create: {
      tenantId, requireMfa: false, passwordExpiryDays: null, sessionTimeoutMinutes: 15,
      failedLoginLockout: false, allowedIpRanges: [], dataRetentionDays: 2555,
      backupFrequency: 'daily', evidenceReviewFrequency: 'quarterly',
    },
  });

  for (const retention of COMPLIANCE_RETENTION) {
    await db.dataRetentionPolicy.upsert({
      where: { tenantId_dataClass: { tenantId, dataClass: retention.dataClass } },
      update: { retentionDays: retention.retentionDays, legalBasis: retention.legalBasis },
      create: { tenantId, dataClass: retention.dataClass, retentionDays: retention.retentionDays, legalBasis: retention.legalBasis },
    });
  }
}
