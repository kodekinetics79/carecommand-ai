export type ReviewDbKind = 'worker' | 'webhook';

export type ReviewRolePosture = {
  currentPrincipal: string;
  sessionPrincipal: string;
  canLogin: boolean;
  superuser: boolean;
  bypassRls: boolean;
  createDb: boolean;
  createRole: boolean;
  replication: boolean;
  inheritsPrivileges: boolean;
  expectedMember: boolean;
  appRlsMember: boolean;
  crossMember: boolean;
  ownsPublicSchema: boolean;
  ownsPublicRelation: boolean;
  ownsCurrentDatabase: boolean;
  ownsPublicRoutine: boolean;
  outboundMemberships: number;
  expectedOutboundMemberships: number;
  expectedMembershipInherit: boolean;
  expectedMembershipSet: boolean;
  inboundMembers: number;
};

export function assertReviewRolePosture(posture: ReviewRolePosture | undefined, kind: ReviewDbKind): void {
  if (!posture || posture.currentPrincipal !== posture.sessionPrincipal || !posture.canLogin
    || posture.superuser || posture.bypassRls || posture.createDb || posture.createRole || posture.replication || !posture.inheritsPrivileges
    || !posture.expectedMember || posture.appRlsMember || posture.crossMember
    || posture.outboundMemberships !== 1 || posture.expectedOutboundMemberships !== 1
    || !posture.expectedMembershipInherit || posture.expectedMembershipSet || posture.inboundMembers !== 0
    || posture.ownsPublicSchema || posture.ownsPublicRelation || posture.ownsCurrentDatabase || posture.ownsPublicRoutine) {
    throw new Error(`ReviewDeliveryDb: ${kind} database principal violates least-privilege posture`);
  }
}
