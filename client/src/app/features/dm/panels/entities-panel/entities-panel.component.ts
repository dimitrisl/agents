import { Component, EventEmitter, Input, OnChanges, OnInit, Output, SimpleChanges } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import {
  ForgeButtonDirective,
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

  // Image Upload
  selectedImage: File | null = null;
  isUploadingImage = false;
  togglingRevealId: string | null = null;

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
  ) {}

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
      this.loadEntities();
    }
  }

  loadEntities(): void {
    this.entityService.getEntities(this.campaignName).subscribe({
      next: (res) => (this.entities = res),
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
  }

  createNew(): void {
    this.selectedEntity = { ...this.newEntity, campaign_name: this.campaignName };
    this.isEditing = true;
    this.selectedImage = null;
  }

  onImageSelected(event: any): void {
    const file: File = event.target.files[0];
    if (file) {
      this.selectedImage = file;
    }
  }

  uploadImage(): void {
    if (!this.selectedImage || !this.selectedEntity) return;
    this.isUploadingImage = true;
    this.assetService.uploadAsset(this.campaignName, this.selectedImage).subscribe({
      next: (res) => {
        this.selectedEntity!.image_url = res.url;
        this.selectedImage = null;
        this.isUploadingImage = false;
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

    if (this.selectedEntity.id) {
      this.entityService.updateEntity(this.campaignName, this.selectedEntity.id, this.selectedEntity).subscribe({
        next: (res) => {
          this.loadEntities();
          this.selectedEntity = res;
          this.rollToast.showMessage('✅ SAVED', 'Entity updated successfully.');
        },
        error: (err) => {
          console.error('Failed to save entity', err);
          this.rollToast.showMessage('⚠️ SAVE FAILED', 'Failed to update entity.');
        }
      });
    } else {
      this.entityService.createEntity(this.campaignName, this.selectedEntity).subscribe({
        next: (res) => {
          this.loadEntities();
          this.selectedEntity = res;
          this.rollToast.showMessage('✅ CREATED', 'Entity created successfully.');
        },
        error: (err) => {
          console.error('Failed to create entity', err);
          this.rollToast.showMessage('⚠️ CREATE FAILED', 'Failed to create entity.');
        }
      });
    }
  }

  deleteEntity(id: string | undefined): void {
    if (!id) return;
    this.entityService.deleteEntity(this.campaignName, id).subscribe({
      next: () => {
        this.selectedEntity = null;
        this.isEditing = false;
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
