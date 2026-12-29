import { CharacterSchema } from './character.model';

export interface RulesValidationResult {
  is_valid: boolean;
  issues: string[];
  suggestions: string[];
  corrections?: Partial<CharacterSchema> & Record<string, unknown>;
}

export interface RulesValidationResponse {
  validation_result: RulesValidationResult;
}

export function normalizeRulesValidationResult(
  raw?: Partial<RulesValidationResult> | null
): RulesValidationResult {
  const issues = Array.isArray(raw?.issues) ? raw.issues : [];
  const suggestions = Array.isArray(raw?.suggestions) ? raw.suggestions : [];
  return {
    is_valid: Boolean(raw?.is_valid) && issues.length === 0,
    issues,
    suggestions,
    corrections: raw?.corrections,
  };
}
