import type { AdvisorPromptInput } from './types';

export interface AIProvider {
  name: string;
  generateAnswer(input: AdvisorPromptInput): Promise<string>;
}

function toSentenceCase(value: string) {
  return value.replace(/-/g, ' ').replace(/\b\w/g, character => character.toUpperCase());
}

function formatEvidence(input: AdvisorPromptInput) {
  const lines = input.analysis.evidence.map(item => `- ${item}`).join('\n');
  return [
    `Advisor: ${toSentenceCase(input.advisorType)}`,
    `Summary: ${input.analysis.summary}`,
    `Diagnosis: ${input.analysis.diagnosis}`,
    `Recommended action: ${input.analysis.recommendedAction}`,
    'Expected-impact estimate: unavailable; the contributing records do not share a recorded currency or validated outcome methodology.',
    'Confidence: unavailable; no governed confidence model was executed.',
    'Evidence:',
    lines,
    'Actions:',
    ...input.analysis.actions.map(action => `- ${action.label} (${action.path})`),
  ].join('\n');
}

export class MockAdvisorProvider implements AIProvider {
  name = 'mock';

  async generateAnswer(input: AdvisorPromptInput) {
    const questionLine = input.question ? `Question: ${input.question}\n\n` : '';
    return `${questionLine}${formatEvidence(input)}`;
  }
}
