import { apiRequest } from './api';
import type {
  AdvisorResponse,
  AdvisorType,
  AdvisoryBriefResponse,
} from '../types';

const advisorLabels: Record<AdvisorType, string> = {
  revenue: 'Revenue Advisor',
  growth: 'Growth Advisor',
  'front-desk': 'Front Desk Coach',
  competitor: 'Competitor Analyst',
  operations: 'Operations Advisor',
};

const advisorSampleQuestions: Record<AdvisorType, string[]> = {
  revenue: [
    'Which stored revenue records should an operator review first?',
    'How are open leak records distributed by clinic?',
    'Which campaign records are currently active?',
  ],
  growth: [
    'What campaign lifecycle records are currently available?',
    'How many inactive or at-risk patient records are in scope?',
    'What should an operator validate before preparing an audience?',
  ],
  'front-desk': [
    'What front-desk queue records need review?',
    'Which response-time records should a manager review?',
    'How many missed-call records are in the loaded scope?',
  ],
  competitor: [
    'How should we respond to nearby competitors?',
    'What complaint themes are competitors missing?',
    'What should we counter in Clinic Radar?',
  ],
  operations: [
    'How are loaded task records distributed by clinic?',
    'What schedule and task records should an operator review?',
    'Which operational conclusions are unavailable from these counts?',
  ],
};

export async function fetchAdvisoryBrief(clinicId?: string) {
  return apiRequest<AdvisoryBriefResponse>(clinicId ? `/v1/advisory/brief?clinicId=${clinicId}` : '/v1/advisory/brief');
}

export async function askAdvisory(question: string, advisorType: AdvisorType, clinicId?: string, signal?: AbortSignal) {
  return apiRequest<AdvisorResponse>('/v1/advisory/ask', {
    method: 'POST',
    body: JSON.stringify({ question, advisorType, clinicId }),
    signal,
  });
}

export function getAdvisorDisplay(advisorType: AdvisorType) {
  return advisorLabels[advisorType];
}

export function getAdvisorSampleQuestions(advisorType: AdvisorType) {
  return advisorSampleQuestions[advisorType];
}
