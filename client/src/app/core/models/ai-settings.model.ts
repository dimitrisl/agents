export type AIProvider = 'gemini' | 'anthropic' | 'openai' | 'groq' | 'ollama' | 'custom';

export interface AIModelOption {
  id: string;
  label: string;
  provider: AIProvider;
  free_tier: boolean;
}

export interface AIProviderOption {
  id: AIProvider;
  label: string;
  requires_api_key: boolean;
  supports_custom_url: boolean;
  supports_custom_model: boolean;
  default_model: string;
  default_base_url: string;
}

export interface AISettings {
  preferred_provider?: AIProvider;
  preferred_model: string;
  temperature: number;
  custom_base_url?: string;
  available_models: AIModelOption[];
  available_providers?: AIProviderOption[];
  has_anthropic_key: boolean;
  /** Last 4 characters of the saved key; the key itself is never sent back. */
  anthropic_key_hint: string | null;
  has_keys?: Partial<Record<AIProvider, boolean>>;
  key_hints?: Partial<Record<AIProvider, string | null>>;
}

export interface AISettingsUpdate {
  preferred_provider?: AIProvider;
  preferred_model: string;
  temperature: number;
  custom_base_url?: string;
  /** Omit to keep the saved key, '' to remove it, a value to replace it. */
  anthropic_api_key?: string;
  api_keys?: Partial<Record<AIProvider, string>>;
}

export interface AIConnectionTestRequest {
  preferred_provider: AIProvider;
  preferred_model: string;
  temperature: number;
  custom_base_url?: string;
  api_key?: string;
}

export interface AIConnectionTestResponse {
  ok: boolean;
  provider: AIProvider;
  model: string;
  latency_ms: number;
  detail: string;
}
