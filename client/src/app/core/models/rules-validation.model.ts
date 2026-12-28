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
