import { DestroyRef, Injectable, inject } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { EMPTY, forkJoin } from 'rxjs';
import { switchMap, tap } from 'rxjs/operators';
import type { CampaignEntity } from '../../../core/models/campaign-entity.model';
import type { StoryScene } from '../../../core/models/story-scene.model';
import { AssetService } from '../../../core/services/asset.service';
import { CampaignEntityService } from '../../../core/services/campaign-entity.service';
import { RollToastService } from '../../../core/services/roll-toast.service';
import { StorySceneService } from '../../../core/services/story-scene.service';
import { ForgeConfirmService } from '../../../shared/ui';
import type {
  StoryCardCastEvent,
  StoryCardImageUploadEvent,
  StoryDismissEvent,
  StorySceneReorderEvent,
  StoryUploadResult,
} from '../panels/story-scenes-panel/story-scenes-panel.component';
import { DmMasterMode, formatApiError } from './dm-workspace.utils';

export interface DmStoryScenesHost {
  getCampaignName: () => string;
  getDmMode: () => DmMasterMode;
  handleAuthFailure: (err: unknown) => boolean;
}

@Injectable()
export class DmStoryScenesService {
  private readonly destroyRef = inject(DestroyRef);
  private readonly storySceneService = inject(StorySceneService);
  private readonly campaignEntityService = inject(CampaignEntityService);
  private readonly assetService = inject(AssetService);
  private readonly confirmDialog = inject(ForgeConfirmService);
  private readonly rollToast = inject(RollToastService);

  private host!: DmStoryScenesHost;

  storyScenes: StoryScene[] = [];
  storyEntities: CampaignEntity[] = [];
  selectedStorySceneId: string | null = null;
  showSceneCasterModal = false;
  loadingStoryScenes = false;
  savingStoryScene = false;
  uploadingStoryRequestId: string | null = null;
  castingStoryCardId: string | null = null;
  dismissingStoryPopup = false;
  lastCastCardId: string | null = null;
  uploadedStoryAssetResult: StoryUploadResult | null = null;
  storySaveSuccessSeq = 0;

  private loadedStoryScenesCampaign: string | null = null;
  private loadedStoryEntitiesCampaign: string | null = null;

  bindHost(host: DmStoryScenesHost): void {
    this.host = host;
  }

  reset(): void {
    this.storyScenes = [];
    this.storyEntities = [];
    this.selectedStorySceneId = null;
    this.loadedStoryScenesCampaign = null;
    this.loadedStoryEntitiesCampaign = null;
    this.showSceneCasterModal = false;
    this.loadingStoryScenes = false;
    this.savingStoryScene = false;
    this.uploadingStoryRequestId = null;
    this.castingStoryCardId = null;
    this.dismissingStoryPopup = false;
    this.lastCastCardId = null;
    this.uploadedStoryAssetResult = null;
  }

  ensureStoryScenesLoaded(forceRefresh = false): void {
    const requestedCampaign = this.host.getCampaignName();
    if (!requestedCampaign) return;

    if (
      forceRefresh ||
      this.host.getDmMode() === 'prep' ||
      this.loadedStoryEntitiesCampaign !== requestedCampaign
    ) {
      this.campaignEntityService
        .getEntities(requestedCampaign)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (entities) => {
            if (this.host.getCampaignName() === requestedCampaign) {
              this.storyEntities = entities;
              this.loadedStoryEntitiesCampaign = requestedCampaign;
            }
          },
          error: () => {
            // Non-blocking: entity portrait picker remains optional
          },
        });
    }

    if (!forceRefresh && this.loadedStoryScenesCampaign === requestedCampaign) {
      return;
    }

    this.loadingStoryScenes = true;
    this.storySceneService
      .listScenes(requestedCampaign)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (scenes) => {
          if (this.host.getCampaignName() !== requestedCampaign) return;
          this.storyScenes = scenes;
          if (!scenes.some((s) => s.scene_id === this.selectedStorySceneId)) {
            this.selectedStorySceneId = scenes[0]?.scene_id ?? null;
          }
          this.loadedStoryScenesCampaign = requestedCampaign;
          this.loadingStoryScenes = false;
        },
        error: (err) => {
          if (this.host.getCampaignName() !== requestedCampaign) return;
          this.loadingStoryScenes = false;
          this.host.handleAuthFailure(err);
          this.rollToast.showMessage('⚠️ LOAD FAILED', 'Failed to load story scenes.');
        },
      });
  }

  createStoryScene(event: { title: string }): void {
    const camp = this.host.getCampaignName();
    if (!camp || !event.title.trim()) return;
    this.savingStoryScene = true;
    this.storySceneService
      .createScene(camp, {
        title: event.title.trim(),
        dm_notes: '',
        cards: [],
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (created) => {
          if (this.host.getCampaignName() !== camp) return;
          this.savingStoryScene = false;
          this.storyScenes = [...this.storyScenes, created];
          this.selectedStorySceneId = created.scene_id ?? null;
          this.loadedStoryScenesCampaign = camp;
          this.rollToast.showMessage('🎭 SCENE CREATED', `Added "${created.title}".`);
        },
        error: (err) => {
          if (this.host.getCampaignName() !== camp) return;
          this.savingStoryScene = false;
          this.host.handleAuthFailure(err);
          this.rollToast.showMessage(
            '⚠️ CREATE FAILED',
            formatApiError(err, 'Could not create story scene.')
          );
        },
      });
  }

  saveStoryScene(scene: StoryScene): void {
    const camp = this.host.getCampaignName();
    if (!camp || !scene.scene_id) return;
    this.savingStoryScene = true;
    this.storySceneService
      .updateScene(camp, scene.scene_id, {
        title: scene.title,
        dm_notes: scene.dm_notes,
        cards: scene.cards,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (updated) => {
          if (this.host.getCampaignName() !== camp) return;
          this.savingStoryScene = false;
          this.storyScenes = this.storyScenes.map((s) =>
            s.scene_id === updated.scene_id ? updated : s
          );
          this.uploadedStoryAssetResult = null;
          this.storySaveSuccessSeq += 1;
          this.rollToast.showMessage('✅ SCENE SAVED', `Saved "${updated.title}".`);
        },
        error: (err) => {
          if (this.host.getCampaignName() !== camp) return;
          this.savingStoryScene = false;
          this.host.handleAuthFailure(err);
          this.rollToast.showMessage(
            '⚠️ SAVE FAILED',
            formatApiError(err, 'Could not save story scene.')
          );
        },
      });
  }

  async deleteStoryScene(scene: StoryScene): Promise<void> {
    const camp = this.host.getCampaignName();
    if (!camp || !scene.scene_id) return;
    const confirmed = await this.confirmDialog.ask({
      title: `Delete "${scene.title}"?`,
      message: 'This Story Scene and any unused uploaded handout images inside it will be permanently deleted.',
      confirmLabel: 'Delete scene',
      tone: 'danger',
    });
    if (!confirmed || this.host.getCampaignName() !== camp) return;

    this.storySceneService
      .deleteScene(camp, scene.scene_id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          if (this.host.getCampaignName() !== camp) return;
          this.storyScenes = this.storyScenes.filter((s) => s.scene_id !== scene.scene_id);
          this.uploadedStoryAssetResult = null;
          if (this.selectedStorySceneId === scene.scene_id) {
            this.selectedStorySceneId = this.storyScenes[0]?.scene_id ?? null;
          }
          this.rollToast.showMessage('🗑️ SCENE DELETED', `Deleted "${scene.title}".`);
        },
        error: (err) => {
          if (this.host.getCampaignName() !== camp) return;
          this.host.handleAuthFailure(err);
          this.rollToast.showMessage(
            '❌ DELETE FAILED',
            formatApiError(err, 'Could not delete scene.')
          );
        },
      });
  }

  reorderStoryScene(event: StorySceneReorderEvent): void {
    const camp = this.host.getCampaignName();
    if (!camp) return;
    const index = this.storyScenes.findIndex((s) => s.scene_id === event.sceneId);
    const targetIdx = index + event.direction;
    if (index < 0 || targetIdx < 0 || targetIdx >= this.storyScenes.length) return;

    const sceneA = this.storyScenes[index];
    const sceneB = this.storyScenes[targetIdx];
    const orderA = sceneA.order;
    const orderB = sceneB.order;

    let updatedList: StoryScene[];
    let changedScenes: StoryScene[];

    if (typeof orderA === 'number' && typeof orderB === 'number' && orderA !== orderB) {
      const nextA: StoryScene = { ...sceneA, order: orderB };
      const nextB: StoryScene = { ...sceneB, order: orderA };
      updatedList = [...this.storyScenes];
      updatedList[index] = nextB;
      updatedList[targetIdx] = nextA;
      changedScenes = [nextA, nextB];
    } else {
      const reordered = [...this.storyScenes];
      const [moved] = reordered.splice(index, 1);
      reordered.splice(targetIdx, 0, moved);
      updatedList = reordered.map((s, idx) => ({ ...s, order: idx }));
      changedScenes = updatedList.filter((s, idx) => reordered[idx].order !== s.order);
    }

    this.storyScenes = updatedList;
    if (!changedScenes.length) return;

    this.savingStoryScene = true;
    forkJoin(
      changedScenes.map((s) =>
        this.storySceneService.updateScene(camp, s.scene_id!, { order: s.order })
      )
    )
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          if (this.host.getCampaignName() === camp) {
            this.savingStoryScene = false;
          }
        },
        error: () => {
          if (this.host.getCampaignName() === camp) {
            this.savingStoryScene = false;
            this.ensureStoryScenesLoaded(true);
          }
        },
      });
  }

  uploadStoryCardImage(event: StoryCardImageUploadEvent): void {
    const camp = this.host.getCampaignName();
    if (!camp) return;
    this.uploadingStoryRequestId = event.requestId;
    this.assetService
      .uploadAsset(camp, event.file, 'scene')
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          if (this.host.getCampaignName() !== camp) return;
          if (this.uploadingStoryRequestId === event.requestId) {
            this.uploadingStoryRequestId = null;
          }
          this.uploadedStoryAssetResult = {
            requestId: event.requestId,
            url: res.url,
          };
          this.rollToast.showMessage('🖼️ IMAGE UPLOADED', 'Image ready — press Save or Save & Show.');
        },
        error: (err) => {
          if (this.host.getCampaignName() !== camp) return;
          if (this.uploadingStoryRequestId === event.requestId) {
            this.uploadingStoryRequestId = null;
          }
          this.host.handleAuthFailure(err);
          this.rollToast.showMessage(
            '⚠️ UPLOAD FAILED',
            formatApiError(err, 'Could not upload handout image.')
          );
        },
      });
  }

  castStoryCard(event: StoryCardCastEvent): void {
    const camp = this.host.getCampaignName();
    const sceneId = event.scene.scene_id;
    const cardId = event.card.card_id;
    if (!camp || !sceneId || !cardId) return;

    this.castingStoryCardId = cardId;
    if (event.dirty) {
      this.savingStoryScene = true;
    }
    const persistFirst$ = event.dirty
      ? this.storySceneService
          .updateScene(camp, sceneId, {
            title: event.scene.title,
            dm_notes: event.scene.dm_notes,
            cards: event.scene.cards,
          })
          .pipe(
            tap((updated) => {
              if (this.host.getCampaignName() !== camp) return;
              this.savingStoryScene = false;
              this.storyScenes = this.storyScenes.map((s) =>
                s.scene_id === updated.scene_id ? updated : s
              );
              this.uploadedStoryAssetResult = null;
              this.storySaveSuccessSeq += 1;
            }),
            switchMap(() => {
              if (this.host.getCampaignName() !== camp) return EMPTY;
              return this.storySceneService.castCard(camp, sceneId, {
                card_id: cardId,
                target_mode: event.targetMode,
                target_char_ids: event.targetCharIds,
              });
            })
          )
      : this.storySceneService.castCard(camp, sceneId, {
          card_id: cardId,
          target_mode: event.targetMode,
          target_char_ids: event.targetCharIds,
        });

    persistFirst$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (res) => {
        if (this.host.getCampaignName() !== camp) return;
        this.savingStoryScene = false;
        this.castingStoryCardId = null;
        this.lastCastCardId = cardId;
        this.rollToast.showMessage('🎬 POP-UP CAST', res?.message || `Showed "${event.card.title}" to players.`);
      },
      error: (err) => {
        if (this.host.getCampaignName() !== camp) return;
        this.savingStoryScene = false;
        this.castingStoryCardId = null;
        this.host.handleAuthFailure(err);
        this.rollToast.showMessage(
          '⚠️ CAST FAILED',
          formatApiError(err, 'Could not push handout pop-up.')
        );
      },
    });
  }

  dismissStoryPopup(event: StoryDismissEvent): void {
    const camp = this.host.getCampaignName();
    if (!camp) return;
    this.dismissingStoryPopup = true;
    this.storySceneService
      .dismissPopup(camp, {
        target_mode: event.targetMode,
        target_char_ids: event.targetCharIds,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          if (this.host.getCampaignName() !== camp) return;
          this.dismissingStoryPopup = false;
          this.lastCastCardId = null;
          this.rollToast.showMessage('🚫 POP-UP CLEARED', 'Dismissed player scene pop-ups.');
        },
        error: (err) => {
          if (this.host.getCampaignName() !== camp) return;
          this.dismissingStoryPopup = false;
          this.host.handleAuthFailure(err);
          this.rollToast.showMessage(
            '⚠️ DISMISS FAILED',
            formatApiError(err, 'Could not dismiss player pop-ups.')
          );
        },
      });
  }
}
