import { ChangeDetectionStrategy, Component, EventEmitter, Input, Output } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { VTTScene, VTTSceneHistory } from '../../../core/models/vtt.model';
import {
  ForgeButtonDirective,
  ForgeInputDirective,
  ForgeModalComponent,
  ForgeSpinnerComponent,
} from '../../../shared/ui';

/** Presentation modal for VTT scene CRUD, DM notes, Universal VTT (.dd2vtt) import, and activation history. */
@Component({
  selector: 'app-vtt-scene-manager-modal',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    CommonModule,
    FormsModule,
    ForgeButtonDirective,
    ForgeInputDirective,
    ForgeModalComponent,
    ForgeSpinnerComponent,
  ],
  templateUrl: './vtt-scene-manager-modal.component.html',
})
export class VttSceneManagerModalComponent {
  @Input() open = false;
  @Input() sceneError: string | null = null;
  @Input() activeTab: 'scenes' | 'history' = 'scenes';
  @Input() scenes: VTTScene[] = [];
  @Input() sceneHistory: VTTSceneHistory[] = [];
  @Input() loadingScenes = false;
  @Input() loadingHistory = false;
  @Input() importingUvtt = false;
  @Input() expandedSceneNotesId: string | null = null;
  @Input() newSceneName = '';
  @Input() newSceneMapUrl = '';
  @Input() newSceneWidth = 30;
  @Input() newSceneHeight = 30;
  @Input() newSceneCellSize = 50;

  @Output() openChange = new EventEmitter<boolean>();
  @Output() tabChange = new EventEmitter<'scenes' | 'history'>();
  @Output() openPrep = new EventEmitter<VTTScene>();
  @Output() activateScene = new EventEmitter<VTTScene>();
  @Output() toggleNotes = new EventEmitter<VTTScene>();
  @Output() cancelNotes = new EventEmitter<void>();
  @Output() saveNotes = new EventEmitter<VTTScene>();
  @Output() duplicateScene = new EventEmitter<VTTScene>();
  @Output() deleteScene = new EventEmitter<VTTScene>();
  @Output() uvttFileSelected = new EventEmitter<Event>();
  @Output() createScene = new EventEmitter<void>();

  @Output() newSceneNameChange = new EventEmitter<string>();
  @Output() newSceneMapUrlChange = new EventEmitter<string>();
  @Output() newSceneWidthChange = new EventEmitter<number>();
  @Output() newSceneHeightChange = new EventEmitter<number>();
  @Output() newSceneCellSizeChange = new EventEmitter<number>();
}
