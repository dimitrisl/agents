import { ChangeDetectionStrategy, Component, DestroyRef, EventEmitter, Input, OnInit, Output, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { CommonModule } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { environment } from '../../../../../environments/environment';
import { CharacterStateService } from '../../../../core/services/character-state.service';
import { DiceService, RollMode } from '../../../../core/services/dice.service';
import { RollToastService } from '../../../../core/services/roll-toast.service';
import { resolveEffectiveRoll } from '../../services/player-sheet.utils';
import { ForgeBadgeComponent, ForgeButtonDirective, ForgeModalComponent, ForgeSpinnerComponent } from '../../../../shared/ui';

@Component({
  selector: 'app-spell-detail-modal',
  standalone: true,
  imports: [CommonModule, ForgeModalComponent, ForgeButtonDirective, ForgeBadgeComponent, ForgeSpinnerComponent],
  templateUrl: './spell-detail-modal.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SpellDetailModalComponent implements OnInit {
  private readonly destroyRef = inject(DestroyRef);
  @Input({ required: true }) spellName!: string;
  @Input() isPrepared = false;
  @Input() isAlwaysPrepared = false;
  @Input() spellLevel?: number;
  @Input() canCast = false;
  @Input() canCastAsRitual = false;
  @Input() rollMode: RollMode = 'normal';

  @Output() close = new EventEmitter<void>();
  @Output() cast = new EventEmitter<void>();
  @Output() castRitual = new EventEmitter<void>();
  @Output() openUpcast = new EventEmitter<void>();

  isLoading = signal(true);
  error = signal<string | null>(null);
  spellData = signal<any | null>(null);

  damageDiceFound = signal<string[]>([]);
  hasSpellAttack = signal(false);

  constructor(
    private http: HttpClient,
    private charState: CharacterStateService,
    private dice: DiceService,
    private toast: RollToastService
  ) {}

  ngOnInit(): void {
    this.fetchSpellDetails();
  }

  closeModal(): void {
    this.close.emit();
  }

  private fetchSpellDetails(): void {
    this.isLoading.set(true);
    this.error.set(null);
    const edition = this.charState.dndEdition();

    // We use exact search or just grab the first result
    this.http.get<any[]>(`${environment.apiBaseUrl}/rules/spells`, {
      params: { search: this.spellName, edition }
    }).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (results) => {
        if (results && results.length > 0) {
          // Find exact match if possible, otherwise first
          const exact = results.find(s => s.name.toLowerCase() === this.spellName.toLowerCase());
          const data = exact || results[0];
          this.spellData.set(data);
          this.parseRolls(data.description || '');
        } else {
          this.error.set('Spell details not found in the rules database.');
        }
        this.isLoading.set(false);
      },
      error: () => {
        this.error.set('Failed to connect to the rules API.');
        this.isLoading.set(false);
      }
    });
  }

  private parseRolls(description: string): void {
    const text = description.toLowerCase();

    // Find spell attacks
    if (text.includes('spell attack')) {
      this.hasSpellAttack.set(true);
    }

    // Find damage/healing dice like 8d6, 1d4, 2d8
    const regex = /\b(\d+)d(\d+)\b/g;
    const found = new Set<string>();

    let match;
    while ((match = regex.exec(text)) !== null) {
      found.add(match[0]);
    }

    // Convert set to array and set signal
    this.damageDiceFound.set(Array.from(found));
  }

  rollAttack(): void {
    const char = this.charState.activeCharacter();
    if (!char) return;

    const modifierStr = char.spell_attack_bonus || '+0';
    const modifier = parseInt(modifierStr.replace('+', ''), 10) || 0;
    const { resolved, noteSuffix } = resolveEffectiveRoll(char, 'attack', this.rollMode, 'SPELL');

    const result = this.dice.rollD20(modifier, resolved.mode);

    this.toast.showRoll({
      title: `${this.spellName} Attack${this.dice.modeLabel(result.mode)}${noteSuffix}`,
      rollType: 'spell',
      ...result
    });
  }

  rollDice(notation: string): void {
    const char = this.charState.activeCharacter();
    if (!char) return;

    const result = this.dice.rollNotation(notation, 'normal');

    this.toast.showRoll({
      title: `${this.spellName} (${notation})`,
      rollType: 'spell',
      ...result
    });
  }
}
