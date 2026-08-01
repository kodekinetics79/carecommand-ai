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
    // HONEST framing: these two numbers are templated rule-based arithmetic over
    // real backend counts — NOT AI-model confidence or a model-predicted dollar
    // figure. Labelled as such so the model (and any downstream reader) never
    // presents them as model reasoning.
    `Rule-based expected-impact estimate: $${Math.round(input.analysis.expectedImpact).toLocaleString('en-US')}`,
    `Heuristic confidence (rule-based, not model-derived): ${input.analysis.confidence}%`,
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
