import { ChangeDetectionStrategy, Component, EventEmitter, Input, Output } from '@angular/core';
import { CommonModule } from '@angular/common';
import {
  ForgeButtonDirective,
  ForgeModalComponent,
  ForgeSpinnerComponent,
} from '../../../../shared/ui';
import { RulesValidationResult } from '../../../../core/models/rules-validation.model';

@Component({
  selector: 'app-validation-modal',
  standalone: true,
  imports: [CommonModule, ForgeButtonDirective, ForgeModalComponent, ForgeSpinnerComponent],
  templateUrl: './validation-modal.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ValidationModalComponent {
  @Input() open = false;
  @Input() characterName?: string;
  @Input() isValidating = false;
  @Input() validationResult: RulesValidationResult | null = null;
  @Input() isAutoFixing = false;

  @Output() openChange = new EventEmitter<boolean>();
  @Output() applyAutoFix = new EventEmitter<void>();
}
