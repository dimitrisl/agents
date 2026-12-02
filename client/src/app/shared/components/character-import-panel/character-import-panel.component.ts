import {
  ChangeDetectionStrategy,
  Component,
  EventEmitter,
  Input,
  OnDestroy,
  Output,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import type { ImportSource, PhotoImportPayload } from '../../../core/services/character-import.service';
import {
  ForgeButtonDirective,
  ForgeIconComponent,
  ForgeInputDirective,
  ForgeSelectDirective,
  ForgeTab,
  ForgeTabsComponent,
} from '../../ui';

export interface PhotoQueueItem {
  id: string;
  file: File;
  previewUrl: string;
}

const MAX_SHEET_PHOTOS = 4;

/**
 * The four ways to bring in an existing hero (5e PDF, Paper Photo/Scan, D&D Beyond, Foundry VTT).
 * Presentational: the host runs the import and passes back busy / error / warnings.
 * Used by the Player Dashboard's import dialog and the Forge's Import tab.
 */
@Component({
  selector: 'app-character-import-panel',
  standalone: true,
  imports: [
    FormsModule,
    ForgeButtonDirective,
    ForgeIconComponent,
    ForgeInputDirective,
    ForgeSelectDirective,
    ForgeTabsComponent,
  ],
  templateUrl: './character-import-panel.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
})
export class CharacterImportPanelComponent implements OnDestroy {
  @Input() busy = false;
  @Input() error: string | null = null;
  @Input() warnings: string[] = [];
  /** Label of the button shown under warnings (e.g. "Open hero" or "Dismiss"). */
  @Input() warningsActionLabel = 'Dismiss';

  @Output() pdfSelected = new EventEmitter<File>();
  @Output() photosSubmitted = new EventEmitter<PhotoImportPayload>();
  @Output() dndBeyondSubmitted = new EventEmitter<string>();
  @Output() foundrySelected = new EventEmitter<File>();
  @Output() warningsAcknowledged = new EventEmitter<void>();

  source: ImportSource = 'pdf';
  dndBeyondUrl = '';
  photoEdition = '';
  photoQueue: PhotoQueueItem[] = [];
  photoLimitNotice: string | null = null;

  readonly maxPhotos = MAX_SHEET_PHOTOS;

  readonly tabs: ForgeTab[] = [
    { id: 'pdf', label: '📄 5e PDF' },
    { id: 'photo', label: '📷 Paper Photo' },
    { id: 'dndbeyond', label: '⚡ D&D Beyond' },
    { id: 'foundry', label: '🎲 Foundry VTT' },
  ];

  ngOnDestroy(): void {
    this.revokeAllPreviews();
  }

  setSource(id: string): void {
    this.source = id as ImportSource;
  }

  onFile(event: Event, kind: 'pdf' | 'foundry'): void {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    // Reset so picking the same file again still fires a change.
    input.value = '';
    if (!file) return;
    if (kind === 'pdf') this.pdfSelected.emit(file);
    else this.foundrySelected.emit(file);
  }

  onPhotosSelected(event: Event): void {
    const input = event.target as HTMLInputElement;
    const picked = input.files ? Array.from(input.files) : [];
    input.value = '';
    if (!picked.length) return;

    this.photoLimitNotice = null;
    const remaining = this.maxPhotos - this.photoQueue.length;
    if (remaining <= 0) {
      this.photoLimitNotice = `Maximum ${this.maxPhotos} pages per import.`;
      return;
    }

    const accepted = picked.slice(0, remaining);
    if (picked.length > remaining) {
      this.photoLimitNotice = `Only the first ${remaining} photo(s) were added (max ${this.maxPhotos} pages).`;
    }

    const nextItems: PhotoQueueItem[] = accepted.map((file, i) => ({
      id: `photo-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 6)}`,
      file,
      previewUrl:
        typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
          ? URL.createObjectURL(file)
          : '',
    }));
    this.photoQueue = [...this.photoQueue, ...nextItems];
  }

  removePhoto(index: number): void {
    const target = this.photoQueue[index];
    if (target?.previewUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(target.previewUrl);
    }
    this.photoQueue = this.photoQueue.filter((_, i) => i !== index);
    this.photoLimitNotice = null;
  }

  movePhoto(index: number, delta: -1 | 1): void {
    const nextIdx = index + delta;
    if (nextIdx < 0 || nextIdx >= this.photoQueue.length) return;
    const copy = [...this.photoQueue];
    const [moved] = copy.splice(index, 1);
    copy.splice(nextIdx, 0, moved);
    this.photoQueue = copy;
  }

  submitPhotos(): void {
    if (!this.photoQueue.length || this.busy) return;
    this.photosSubmitted.emit({
      files: this.photoQueue.map((item) => item.file),
      edition: this.photoEdition || undefined,
    });
  }

  submitDndBeyond(): void {
    const url = this.dndBeyondUrl.trim();
    if (!url || this.busy) return;
    this.dndBeyondSubmitted.emit(url);
  }

  private revokeAllPreviews(): void {
    if (typeof URL === 'undefined' || typeof URL.revokeObjectURL !== 'function') return;
    for (const item of this.photoQueue) {
      if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
    }
  }
}
