import {
  ChangeDetectionStrategy,
  Component,
  EventEmitter,
  Input,
  OnChanges,
  Output,
  SimpleChanges,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser';
import { ForgeButtonDirective, ForgeModalComponent } from '../../../../shared/ui';

@Component({
  selector: 'app-pdf-preview-modal',
  standalone: true,
  imports: [CommonModule, ForgeButtonDirective, ForgeModalComponent],
  templateUrl: './pdf-preview-modal.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PdfPreviewModalComponent implements OnChanges {
  @Input() open = false;
  @Input() pdfPreviewUrl: string | null = null;

  @Output() closed = new EventEmitter<void>();

  trustedPdfPreviewUrl: SafeResourceUrl | null = null;

  constructor(private sanitizer: DomSanitizer) {}

  ngOnChanges(changes: SimpleChanges): void {
    if ('pdfPreviewUrl' in changes) {
      const raw = (this.pdfPreviewUrl || '').trim();
      const safe =
        raw.startsWith('blob:') ||
        raw.startsWith('/') ||
        raw.startsWith('http://') ||
        raw.startsWith('https://');
      this.trustedPdfPreviewUrl =
        safe ? this.sanitizer.bypassSecurityTrustResourceUrl(raw) : null;
    }
  }
}
