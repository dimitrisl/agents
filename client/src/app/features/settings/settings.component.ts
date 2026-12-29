import { ChangeDetectionStrategy, ChangeDetectorRef, Component, OnInit, Optional } from '@angular/core';
import { CommonModule } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { FormsModule } from '@angular/forms';
import {
  AIModelOption,
  AIProvider,
  AIProviderOption,
  AISettings,
  AISettingsUpdate,
} from '../../core/models/ai-settings.model';
import { describeHttpError } from '../../core/interceptors/error.interceptor';
import { AuthService } from '../../core/services/auth.service';
import { CharacterStateService } from '../../core/services/character-state.service';
import { RollToastService } from '../../core/services/roll-toast.service';
import { SettingsService } from '../../core/services/settings.service';
import {
  ForgeBadgeComponent,
  ForgeButtonDirective,
  ForgeCardComponent,
  ForgeIconComponent,
  ForgeInputDirective,
  ForgePageComponent,
  ForgeSelectDirective,
  ForgeSkeletonComponent,
  ForgeSpinnerComponent,
} from '../../shared/ui';

// Shown until GET /settings/ai answers (or if it fails); mirrors backend catalog.
const DEFAULT_PROVIDER_OPTIONS: AIProviderOption[] = [
  {
    id: 'gemini',
    label: 'Google Gemini',
    requires_api_key: false,
    supports_custom_url: false,
    supports_custom_model: false,
    default_model: 'gemini-3.5-flash',
    default_base_url: '',
  },
  {
    id: 'anthropic',
    label: 'Anthropic Claude',
    requires_api_key: true,
    supports_custom_url: false,
    supports_custom_model: false,
    default_model: 'claude-sonnet-5-5',
    default_base_url: '',
  },
  {
    id: 'openai',
    label: 'OpenAI',
    requires_api_key: true,
    supports_custom_url: false,
    supports_custom_model: false,
    default_model: 'gpt-4o-mini',
    default_base_url: '',
  },
  {
    id: 'groq',
    label: 'Groq Cloud',
    requires_api_key: true,
    supports_custom_url: false,
    supports_custom_model: true,
    default_model: 'llama-3.3-70b-versatile',
    default_base_url: 'https://api.groq.com/openai/v1',
  },
  {
    id: 'ollama',
    label: 'Ollama (Local Tabletop)',
    requires_api_key: false,
    supports_custom_url: true,
    supports_custom_model: true,
    default_model: 'llama3.3:latest',
    default_base_url: 'http://localhost:11434',
  },
  {
    id: 'custom',
    label: 'Custom / OpenAI-Compatible',
    requires_api_key: false,
    supports_custom_url: true,
    supports_custom_model: true,
    default_model: 'deepseek-chat',
    default_base_url: '',
  },
];

const DEFAULT_MODEL_OPTIONS: AIModelOption[] = [
  { id: 'gemini-3.5-flash', label: 'Gemini 3.5 Flash (Free)', provider: 'gemini', free_tier: true },
  { id: 'gemini-3.6-flash', label: 'Gemini 3.6 Flash (Fast)', provider: 'gemini', free_tier: false },
  { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash (Latest Fast)', provider: 'gemini', free_tier: false },
  { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen (Balanced)', provider: 'gemini', free_tier: false },
  { id: 'gemini-4-helium', label: 'Gemini 4 Helium (Deep Reasoning)', provider: 'gemini', free_tier: false },
  { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon (Advanced)', provider: 'gemini', free_tier: false },
  { id: 'gemini-4-neon', label: 'Gemini 4 Neon (Flagship)', provider: 'gemini', free_tier: false },
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5 (Best Quality)', provider: 'anthropic', free_tier: false },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5 (Balanced)', provider: 'anthropic', free_tier: false },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5 (Cheapest)', provider: 'anthropic', free_tier: false },
  { id: 'gpt-4o', label: 'GPT-4o (Flagship)', provider: 'openai', free_tier: false },
  { id: 'gpt-4o-mini', label: 'GPT-4o Mini (Fast & Balanced)', provider: 'openai', free_tier: false },
  { id: 'o3-mini', label: 'o3-mini (Reasoning)', provider: 'openai', free_tier: false },
  { id: 'llama-3.3-70b-versatile', label: 'Llama 3.3 70B Versatile (Groq)', provider: 'groq', free_tier: false },
];

@Component({
  selector: 'app-settings',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    ForgeBadgeComponent,
    ForgeButtonDirective,
    ForgeCardComponent,
    ForgeIconComponent,
    ForgeInputDirective,
    ForgePageComponent,
    ForgeSelectDirective,
    ForgeSkeletonComponent,
    ForgeSpinnerComponent,
  ],
  templateUrl: './settings.component.html',
  styleUrl: './settings.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SettingsComponent implements OnInit {
  aiTemperature = 0.7;
  preferredProvider: AIProvider = 'gemini';
  preferredModel = 'gemini-3.5-flash';
  customBaseUrl = '';
  providerOptions: AIProviderOption[] = DEFAULT_PROVIDER_OPTIONS;
  modelOptions: AIModelOption[] = DEFAULT_MODEL_OPTIONS;
  saving = false;
  testingConnection = false;
  connectionStatusMessage = '';
  connectionStatusError = '';
  /**
   * Until GET /settings/ai answers the form holds defaults; showing (or saving!)
   * them would flash the wrong model and could overwrite the user's choice.
   */
  loadingSettings = true;

  /** Typed into the key field; never pre-filled, the server only returns a hint. */
  anthropicKeyInput = '';
  hasAnthropicKey = false;
  anthropicKeyHint: string | null = null;
  private removeAnthropicKey = false;

  apiKeyInputs: Partial<Record<AIProvider, string>> = {};
  hasKeys: Partial<Record<AIProvider, boolean>> = {};
  keyHints: Partial<Record<AIProvider, string | null>> = {};
  private removedKeys: Partial<Record<AIProvider, boolean>> = {};
  private customBaseUrls: Partial<Record<AIProvider, string>> = {};

  /** Account security (self-service password change) form state. */
  currentPassword = '';
  newPassword = '';
  confirmPassword = '';
  changingPassword = false;
  passwordError = '';
  passwordSuccess = '';

  constructor(
    public charState: CharacterStateService,
    private rollToast: RollToastService,
    private settingsService: SettingsService,
    private cdr: ChangeDetectorRef,
    @Optional() private authService?: AuthService
  ) {}

  ngOnInit() {
    if (this.mustChangePassword) {
      this.loadingSettings = false;
      return;
    }
    this.loadAISettings();
  }

  private loadAISettings() {
    this.loadingSettings = true;
    this.settingsService.getAISettings().subscribe({
      next: (settings) => {
        this.applySettings(settings);
        this.loadingSettings = false;
        this.cdr.markForCheck();
      },
      error: (err) => {
        // The interceptor already announced it; fall back to the editable defaults.
        console.error('Failed to load AI settings', err);
        this.loadingSettings = false;
        this.cdr.markForCheck();
      },
    });
  }

  private applySettings(settings: AISettings) {
    this.preferredModel = settings.preferred_model;
    this.aiTemperature = settings.temperature;
    if (settings.available_models?.length) {
      this.modelOptions = settings.available_models;
    }
    if (settings.available_providers?.length) {
      this.providerOptions = settings.available_providers;
    }
    this.preferredProvider =
      settings.preferred_provider || this.inferProvider(settings.preferred_model);
    this.customBaseUrl =
      settings.custom_base_url || this.activeProviderMeta?.default_base_url || '';
    this.customBaseUrls = {
      [this.preferredProvider]: this.customBaseUrl,
    };

    this.hasAnthropicKey = settings.has_anthropic_key;
    this.anthropicKeyHint = settings.anthropic_key_hint;
    this.anthropicKeyInput = '';
    this.removeAnthropicKey = false;

    this.hasKeys = {
      ...(settings.has_keys || {}),
      anthropic: settings.has_keys?.anthropic ?? settings.has_anthropic_key,
    };
    this.keyHints = {
      ...(settings.key_hints || {}),
      anthropic: settings.key_hints?.anthropic ?? settings.anthropic_key_hint,
    };
    this.apiKeyInputs = {};
    this.removedKeys = {};
  }

  private inferProvider(modelId: string): AIProvider {
    return this.modelOptions.find((m) => m.id === modelId)?.provider || 'gemini';
  }

  get activeProviderMeta(): AIProviderOption {
    return (
      this.providerOptions.find((p) => p.id === this.preferredProvider) ||
      DEFAULT_PROVIDER_OPTIONS[0]
    );
  }

  get modelsForSelectedProvider(): AIModelOption[] {
    return this.modelOptions.filter((m) => m.provider === this.preferredProvider);
  }

  get isClaudeModel(): boolean {
    return (
      this.preferredProvider === 'anthropic' ||
      this.modelOptions.some((m) => m.id === this.preferredModel && m.provider === 'anthropic')
    );
  }

  get isOllamaProvider(): boolean {
    return this.preferredProvider === 'ollama';
  }

  get isCustomUrlProvider(): boolean {
    return this.preferredProvider === 'ollama' || this.preferredProvider === 'custom';
  }

  get supportsCustomModelInput(): boolean {
    return (
      this.preferredProvider === 'ollama' ||
      this.preferredProvider === 'custom' ||
      this.preferredProvider === 'groq'
    );
  }

  get selectedKeyInput(): string {
    if (this.preferredProvider === 'anthropic') {
      return this.anthropicKeyInput;
    }
    return this.apiKeyInputs[this.preferredProvider] || '';
  }

  set selectedKeyInput(value: string) {
    if (this.preferredProvider === 'anthropic') {
      this.anthropicKeyInput = value;
      return;
    }
    this.apiKeyInputs[this.preferredProvider] = value;
  }

  get hasSelectedProviderKey(): boolean {
    if (this.preferredProvider === 'anthropic') {
      return this.hasAnthropicKey;
    }
    return Boolean(this.hasKeys[this.preferredProvider]);
  }

  get selectedProviderKeyHint(): string | null {
    if (this.preferredProvider === 'anthropic') {
      return this.anthropicKeyHint;
    }
    return this.keyHints[this.preferredProvider] ?? null;
  }

  get selectedKeyPlaceholder(): string {
    if (this.hasSelectedProviderKey && this.selectedProviderKeyHint) {
      return `Saved key ••••${this.selectedProviderKeyHint} — type to replace`;
    }
    if (this.preferredProvider === 'anthropic') return 'sk-ant-...';
    if (this.preferredProvider === 'openai') return 'sk-...';
    if (this.preferredProvider === 'groq') return 'gsk_...';
    if (this.preferredProvider === 'gemini') return 'Optional personal Google AI Studio key...';
    return 'Optional API key (leave empty for local endpoints)';
  }

  onProviderChange(provider: AIProvider) {
    const prevProvider = this.preferredProvider;
    this.customBaseUrls[prevProvider] = this.customBaseUrl;
    this.preferredProvider = provider;
    this.connectionStatusMessage = '';
    this.connectionStatusError = '';

    const meta = this.activeProviderMeta;
    const providerModels = this.modelsForSelectedProvider;
    const matchesCurrent =
      providerModels.some((m) => m.id === this.preferredModel) ||
      (meta.supports_custom_model && this.inferProvider(this.preferredModel) === provider);
    if (!matchesCurrent) {
      this.preferredModel = meta.default_model || providerModels[0]?.id || this.preferredModel;
    }

    const savedUrlForTarget = this.customBaseUrls[provider];
    if (provider === 'ollama') {
      this.customBaseUrl =
        savedUrlForTarget && savedUrlForTarget.trim()
          ? savedUrlForTarget
          : meta.default_base_url || 'http://localhost:11434';
    } else if (provider === 'groq') {
      this.customBaseUrl = meta.default_base_url || 'https://api.groq.com/openai/v1';
    } else if (provider === 'custom') {
      this.customBaseUrl = savedUrlForTarget || '';
    } else {
      this.customBaseUrl = '';
    }
  }

  /** Marks the saved key for removal on the next save. */
  clearAnthropicKey() {
    this.removeAnthropicKey = true;
    this.hasAnthropicKey = false;
    this.anthropicKeyHint = null;
    this.anthropicKeyInput = '';
  }

  clearSelectedProviderKey() {
    if (this.preferredProvider === 'anthropic') {
      this.clearAnthropicKey();
      return;
    }
    this.removedKeys[this.preferredProvider] = true;
    this.hasKeys[this.preferredProvider] = false;
    this.keyHints[this.preferredProvider] = null;
    this.apiKeyInputs[this.preferredProvider] = '';
  }

  // --- Configuration summary (presentation only, derived from the form state) ---

  get editionShort(): string {
    return this.charState.dndEdition().includes('2024') ? '2024' : '2014';
  }

  get temperatureLabel(): string {
    if (this.aiTemperature <= 0.3) return 'Precise';
    if (this.aiTemperature <= 0.7) return 'Balanced';
    return 'Creative';
  }

  get preferredModelLabel(): string {
    if (this.loadingSettings) return '…';
    const option = this.modelOptions.find((m) => m.id === this.preferredModel);
    // Summary line shows the short name: "Gemini 3.5 Flash (Free)" -> "Gemini 3.5 Flash"
    return option ? option.label.replace(/\s*\(.*\)$/, '') : this.preferredModel;
  }

  get isFreeTierModel(): boolean {
    return this.modelOptions.some((m) => m.id === this.preferredModel && m.free_tier);
  }

  get mustChangePassword(): boolean {
    return Boolean(this.authService?.currentUser()?.must_change_password);
  }

  get isDemoAccount(): boolean {
    return Boolean(this.authService?.currentUser()?.is_demo);
  }

  get hasPassword(): boolean {
    return this.authService?.currentUser()?.has_password !== false;
  }

  get currentUsername(): string {
    return this.authService?.currentUser()?.username || 'Adventurer';
  }

  changePassword() {
    if (this.changingPassword || this.isDemoAccount || !this.authService) return;
    this.passwordError = '';
    this.passwordSuccess = '';

    if (this.hasPassword && !this.currentPassword) {
      this.passwordError = 'Please enter your current password.';
      return;
    }
    if (this.newPassword.length < 8 || this.newPassword.length > 128) {
      this.passwordError = 'New password must be between 8 and 128 characters.';
      return;
    }
    if (this.hasPassword && this.newPassword === this.currentPassword) {
      this.passwordError = 'New password must be different from your current password.';
      return;
    }
    if (this.newPassword !== this.confirmPassword) {
      this.passwordError = 'New password and confirmation do not match.';
      return;
    }

    const payload = this.hasPassword
      ? { current_password: this.currentPassword, new_password: this.newPassword }
      : { new_password: this.newPassword };

    const wasForcedReset = this.mustChangePassword;
    this.changingPassword = true;
    this.authService.changePassword(payload).subscribe({
      next: () => {
        this.changingPassword = false;
        this.currentPassword = '';
        this.newPassword = '';
        this.confirmPassword = '';
        this.passwordSuccess = 'Password updated. All older sessions have been signed out.';
        this.rollToast.showMessage(
          '🔐 PASSWORD UPDATED',
          'Your account password was changed and session rotated.'
        );
        if (wasForcedReset) {
          this.loadAISettings();
        }
        this.cdr.markForCheck();
      },
      error: (err) => {
        this.changingPassword = false;
        const detail =
          typeof err?.error?.detail === 'string'
            ? err.error.detail
            : err instanceof HttpErrorResponse
              ? describeHttpError(err)?.body
              : undefined;
        this.passwordError = detail || 'Could not update password.';
        this.cdr.markForCheck();
      },
    });
  }

  onEditionChange(newEdition: string) {
    if (newEdition !== this.charState.dndEdition()) {
      this.charState.toggleEdition();
    }
  }

  testConnection() {
    if (this.testingConnection || this.loadingSettings || this.mustChangePassword) return;
    this.testingConnection = true;
    this.connectionStatusMessage = '';
    this.connectionStatusError = '';

    const activeKey = this.selectedKeyInput.trim();
    this.settingsService
      .testAIConnection({
        preferred_provider: this.preferredProvider,
        preferred_model: this.preferredModel.trim(),
        temperature: this.aiTemperature,
        ...(this.isCustomUrlProvider && this.customBaseUrl.trim()
          ? { custom_base_url: this.customBaseUrl.trim() }
          : {}),
        ...(activeKey ? { api_key: activeKey } : {}),
      })
      .subscribe({
        next: (res) => {
          this.testingConnection = false;
          this.connectionStatusMessage = res.detail || `Connected (${res.latency_ms}ms).`;
          this.cdr.markForCheck();
        },
        error: (err) => {
          this.testingConnection = false;
          const detail =
            typeof err?.error?.detail === 'string'
              ? err.error.detail
              : 'Connection probe failed. Check your URL, model name, or API key.';
          this.connectionStatusError = detail;
          this.cdr.markForCheck();
        },
      });
  }

  saveSettings() {
    const update: AISettingsUpdate = {
      preferred_provider: this.preferredProvider,
      preferred_model: this.preferredModel.trim(),
      temperature: this.aiTemperature,
    };
    if (this.isCustomUrlProvider) {
      update.custom_base_url = this.customBaseUrl.trim();
    }

    const typedAnthropic = this.anthropicKeyInput.trim();
    if (typedAnthropic) {
      update.anthropic_api_key = typedAnthropic;
    } else if (this.removeAnthropicKey) {
      update.anthropic_api_key = '';
    }

    const apiKeysPatch: Partial<Record<AIProvider, string>> = {};
    for (const [provKey, rawVal] of Object.entries(this.apiKeyInputs)) {
      const cleaned = (rawVal || '').trim();
      if (cleaned) {
        apiKeysPatch[provKey as AIProvider] = cleaned;
      }
    }
    for (const [provKey, wasRemoved] of Object.entries(this.removedKeys)) {
      if (wasRemoved && !(provKey in apiKeysPatch)) {
        apiKeysPatch[provKey as AIProvider] = '';
      }
    }
    if (Object.keys(apiKeysPatch).length > 0) {
      update.api_keys = apiKeysPatch;
    }

    this.saving = true;
    this.settingsService
      .updateAISettings(update)
      .subscribe({
        next: (settings) => {
          this.saving = false;
          this.connectionStatusMessage = '';
          this.connectionStatusError = '';
          this.applySettings(settings);
          this.rollToast.showMessage('⚙️ PREFERENCES SAVED', 'Forge settings updated successfully.');
          this.cdr.markForCheck();
        },
        error: (err) => {
          this.saving = false;
          const detail = err?.error?.detail || 'Could not save AI settings.';
          this.rollToast.showMessage('⚠️ SAVE FAILED', detail);
          this.cdr.markForCheck();
        },
      });
  }
}
