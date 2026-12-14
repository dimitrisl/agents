import { Component, DestroyRef, EventEmitter, Input, OnChanges, OnInit, Output, SimpleChanges, inject } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import {
  ForgeButtonDirective,
  ForgeConfirmService,
  ForgeSelectDirective,
  ForgeTextareaDirective,
} from '../../../../shared/ui';
import { CampaignEntity } from '../../../../core/models/campaign-entity.model';
import { CampaignEntityService } from '../../../../core/services/campaign-entity.service';
import { ChronicleService } from '../../../../core/services/chronicle.service';
import { AssetService } from '../../../../core/services/asset.service';
import { RollToastService } from '../../../../core/services/roll-toast.service';
import { PasteGoModalComponent } from '../../modals/paste-go-modal/paste-go-modal.component';

@Component({
  selector: 'app-entities-panel',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    ForgeButtonDirective,
    ForgeSelectDirective,
    ForgeTextareaDirective,
    PasteGoModalComponent,
  ],
  templateUrl: './entities-panel.component.html',
})
export class EntitiesPanelComponent implements OnInit, OnChanges {
  @Input() campaignName!: string;
  @Output() addToInitiative = new EventEmitter<CampaignEntity>();

  canAddToInitiative(entity: CampaignEntity | null | undefined): boolean {
    return !!entity && ['npc', 'villain', 'monster'].includes((entity.type || '').toLowerCase());
  }

  entities: CampaignEntity[] = [];
  selectedEntity: CampaignEntity | null = null;
  isEditing = false;
  isPasteModalOpen = false;

  // Image Upload & Blob Display
  selectedImage: File | null = null;
  isUploadingImage = false;
  togglingRevealId: string | null = null;
  previewImageSrc: string | null = null;
  private previewObjectUrl: string | null = null;
  private previewReqSeq = 0;
  private readonly destroyRef = inject(DestroyRef);
  private readonly confirmDialog = inject(ForgeConfirmService);

  // New entity template
  newEntity: CampaignEntity = {
    campaign_name: '',
    name: 'New Entity',
    type: 'lore',
    content: '',
    tags: []
  };

  constructor(
    private entityService: CampaignEntityService,
    private chronicleService: ChronicleService,
    private assetService: AssetService,
    private rollToast: RollToastService
  ) {
    this.destroyRef.onDestroy(() => this.revokePreviewBlob());
  }

  private revokePreviewBlob(): void {
    if (this.previewObjectUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(this.previewObjectUrl);
    }
    this.previewObjectUrl = null;
  }

  private refreshEntityPreview(rawUrl: string | undefined | null): void {
    const seq = ++this.previewReqSeq;
    const clean = (rawUrl || '').trim();
    if (!clean) {
      this.revokePreviewBlob();
      this.previewImageSrc = null;
      return;
    }
    this.assetService
      .resolveDisplayImage(clean)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (resolved) => {
          if (seq !== this.previewReqSeq) {
            if (resolved.isObjectUrl && resolved.src && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
              URL.revokeObjectURL(resolved.src);
            }
            return;
          }
          this.revokePreviewBlob();
          this.previewObjectUrl = resolved.isObjectUrl ? resolved.src : null;
          this.previewImageSrc = resolved.src || null;
        },
        error: () => {
          if (seq !== this.previewReqSeq) return;
          this.revokePreviewBlob();
          this.previewImageSrc = null;
        },
      });
  }

  ngOnInit(): void {
    if (this.campaignName) {
      this.loadEntities();
    }
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['campaignName'] && !changes['campaignName'].firstChange && this.campaignName) {
      this.selectedEntity = null;
      this.isEditing = false;
      this.selectedImage = null;
      this.togglingRevealId = null;
      this.refreshEntityPreview(null);
      this.loadEntities();
    }
  }

  loadEntities(): void {
    const targetCamp = this.campaignName;
    if (!targetCamp) return;
    this.entityService
      .getEntities(targetCamp)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          if (this.campaignName !== targetCamp) return;
          this.entities = res;
        },
        error: (err) => {
          console.error('Failed to load entities', err);
          this.rollToast.showMessage('⚠️ LOAD FAILED', 'Failed to load entities.');
        }
      });
  }

  getLocations(): CampaignEntity[] {
    return this.entities.filter(e => e.type === 'location');
  }

  selectEntity(entity: CampaignEntity): void {
    this.selectedEntity = { ...entity };
    this.isEditing = true;
    this.selectedImage = null;
    this.refreshEntityPreview(entity.image_url);
  }

  createNew(): void {
    this.selectedEntity = { ...this.newEntity, campaign_name: this.campaignName };
    this.isEditing = true;
    this.selectedImage = null;
    this.refreshEntityPreview(null);
  }

  onImageSelected(event: Event): void {
    const input = event.target as HTMLInputElement | null;
    const file = input?.files?.[0] ?? null;
    if (file) {
      this.selectedImage = file;
    }
  }

  uploadImage(): void {
    if (!this.selectedImage || !this.selectedEntity) return;
    const targetEntity = this.selectedEntity;
    const targetCamp = this.campaignName;
    this.isUploadingImage = true;
    this.assetService
      .uploadAsset(targetCamp, this.selectedImage)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.isUploadingImage = false;
          if (this.campaignName !== targetCamp) return;
          targetEntity.image_url = res.url;
          this.selectedImage = null;
          if (this.selectedEntity === targetEntity) {
            this.refreshEntityPreview(res.url);
          }
          this.rollToast.showMessage('✅ UPLOAD SUCCESS', 'Asset uploaded successfully.');
        },
        error: (err) => {
          console.error('Failed to upload image', err);
          this.isUploadingImage = false;
          this.rollToast.showMessage('⚠️ UPLOAD FAILED', 'Failed to upload the image.');
        }
      });
  }

  saveEntity(): void {
    if (!this.selectedEntity) return;
    const targetCamp = this.campaignName;

    if (this.selectedEntity.id) {
      this.entityService
        .updateEntity(targetCamp, this.selectedEntity.id, this.selectedEntity)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (res) => {
            if (this.campaignName !== targetCamp) return;
            this.loadEntities();
            this.selectedEntity = res;
            this.refreshEntityPreview(res.image_url);
            this.rollToast.showMessage('✅ SAVED', 'Entity updated successfully.');
          },
          error: (err) => {
            console.error('Failed to save entity', err);
            this.rollToast.showMessage('⚠️ SAVE FAILED', 'Failed to update entity.');
          }
        });
    } else {
      this.entityService
        .createEntity(targetCamp, this.selectedEntity)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (res) => {
            if (this.campaignName !== targetCamp) return;
            this.loadEntities();
            this.selectedEntity = res;
            this.refreshEntityPreview(res.image_url);
            this.rollToast.showMessage('✅ CREATED', 'Entity created successfully.');
          },
          error: (err) => {
            console.error('Failed to create entity', err);
            this.rollToast.showMessage('⚠️ CREATE FAILED', 'Failed to create entity.');
          }
        });
    }
  }

  async deleteEntity(id: string | undefined): Promise<void> {
    if (!id) return;
    const confirmed = await this.confirmDialog.ask({
      title: 'Delete entity?',
      message: 'This World Lore entry will be permanently removed.',
      confirmLabel: 'Delete',
      tone: 'danger',
    });
    if (!confirmed) return;

    const targetCamp = this.campaignName;
    this.entityService
      .deleteEntity(targetCamp, id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          if (this.campaignName !== targetCamp) return;
          this.selectedEntity = null;
          this.isEditing = false;
          this.refreshEntityPreview(null);
          this.loadEntities();
          this.rollToast.showMessage('✅ DELETED', 'Entity deleted.');
        },
        error: (err) => {
          console.error('Failed to delete entity', err);
          this.rollToast.showMessage('⚠️ DELETE FAILED', 'Failed to delete entity.');
        }
      });
  }

  openPasteModal(): void {
    this.isPasteModalOpen = true;
  }

  onEntityExtracted(entity: CampaignEntity): void {
    this.isPasteModalOpen = false;
    this.selectedEntity = entity;
    this.isEditing = true;
    this.refreshEntityPreview(entity?.image_url);
  }

  toggleEntityReveal(entity: CampaignEntity, event?: Event): void {
    event?.stopPropagation();
    const camp = this.campaignName;
    if (!camp || !entity.id || this.togglingRevealId) return;
    const nextRevealed = !entity.is_revealed;
    this.togglingRevealId = entity.id;
    this.chronicleService.toggleEntityReveal(camp, entity.id, nextRevealed).subscribe({
      next: (updated) => {
        if (this.campaignName !== camp) return;
        this.togglingRevealId = null;
        this.entities = this.entities.map((e) => (e.id === updated.id ? updated : e));
        if (this.selectedEntity && this.selectedEntity.id === updated.id) {
          this.selectedEntity = { ...this.selectedEntity, is_revealed: updated.is_revealed };
        }
        this.rollToast.showMessage(
          nextRevealed ? '👁️ REVEALED' : '🔒 HIDDEN',
          nextRevealed
            ? `${updated.name} is now visible in the Party Chronicle.`
            : `${updated.name} is hidden from players.`
        );
      },
      error: (err) => {
        if (this.campaignName !== camp) return;
        console.error('Failed to toggle entity reveal', err);
        this.togglingRevealId = null;
        this.rollToast.showMessage('⚠️ UPDATE FAILED', 'Could not update entity visibility.');
      },
    });
  }
}
