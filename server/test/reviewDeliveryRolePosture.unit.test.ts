import { describe, expect, it } from 'vitest';
import { assertReviewRolePosture, type ReviewRolePosture } from '../lib/reviewDeliveryRolePosture';

const safe: ReviewRolePosture = {
  currentPrincipal: 'review_worker_login', sessionPrincipal: 'review_worker_login', canLogin: true,
  superuser: false, bypassRls: false, createDb: false, createRole: false, replication: false,
  inheritsPrivileges: true, expectedMember: true, appRlsMember: false, crossMember: false,
  ownsPublicSchema: false, ownsPublicRelation: false, ownsCurrentDatabase: false, ownsPublicRoutine: false,
  outboundMemberships: 1, expectedOutboundMemberships: 1,
  expectedMembershipInherit: true, expectedMembershipSet: false, inboundMembers: 0,
};

describe('review delivery role posture', () => {
  it('accepts only the exact direct LOGIN topology', () => {
    expect(() => assertReviewRolePosture(safe, 'worker')).not.toThrow();
  });

  it.each([
    ['database ownership', { ownsCurrentDatabase: true }],
    ['routine ownership', { ownsPublicRoutine: true }],
    ['schema ownership', { ownsPublicSchema: true }],
    ['relation ownership', { ownsPublicRelation: true }],
    ['arbitrary outbound membership', { outboundMemberships: 2 }],
    ['inbound member', { inboundMembers: 1 }],
    ['role creation', { createRole: true }],
    ['database creation', { createDb: true }],
    ['replication', { replication: true }],
    ['RLS bypass', { bypassRls: true }],
    ['owner/session role switch', { currentPrincipal: 'app_worker' }],
    ['non-inheriting membership', { expectedMembershipInherit: false }],
    ['SET ROLE capability', { expectedMembershipSet: true }],
  ])('rejects %s', (_label, unsafe) => {
    expect(() => assertReviewRolePosture({ ...safe, ...unsafe }, 'worker')).toThrow('least-privilege posture');
  });
});
