import { ComponentFixture, TestBed } from '@angular/core/testing';
import { VttSceneManagerModalComponent } from './vtt-scene-manager-modal.component';
import { VTTScene } from '../../../core/models/vtt.model';

describe('VttSceneManagerModalComponent', () => {
  let fixture: ComponentFixture<VttSceneManagerModalComponent>;
  let component: VttSceneManagerModalComponent;

  const makeScene = (overrides: Partial<VTTScene> = {}): VTTScene => ({
    scene_id: 'sc-1',
    name: 'Shadow Crypt',
    is_active_scene: false,
    dm_notes: 'Hidden pressure plate at B4',
    grid: { width: 20, height: 20, cell_size: 50 },
    tokens: [],
    fog: { enabled: false, revealed: [] },
    ...overrides,
  });

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [VttSceneManagerModalComponent],
    }).compileComponents();

    fixture = TestBed.createComponent(VttSceneManagerModalComponent);
    component = fixture.componentInstance;
  });

  it('uses ForgeTextareaDirective on DM notes and preserves input immutability on Cancel and Save', () => {
    const scene = makeScene();
    fixture.componentRef.setInput('open', true);
    fixture.componentRef.setInput('scenes', [scene]);
    fixture.componentRef.setInput('expandedSceneNotesId', 'sc-1');
    fixture.detectChanges();

    expect(component.draftName).toBe('Shadow Crypt');
    expect(component.draftNotes).toBe('Hidden pressure plate at B4');

    const cancelSpy = jest.spyOn(component.cancelNotes, 'emit');
    const saveSpy = jest.spyOn(component.saveNotes, 'emit');

    // Mutate local drafts and cancel -> @Input() scene must remain untouched
    component.draftName = 'Unsaved Rename';
    component.draftNotes = 'Unsaved Secret';
    component.onCancelNotes();

    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(scene.name).toBe('Shadow Crypt');
    expect(scene.dm_notes).toBe('Hidden pressure plate at B4');
    expect(component.draftName).toBe('');
    expect(component.draftNotes).toBe('');

    // Re-open notes, edit drafts, and save -> emits new copy without mutating @Input() scene
    fixture.componentRef.setInput('expandedSceneNotesId', null);
    fixture.detectChanges();
    fixture.componentRef.setInput('expandedSceneNotesId', 'sc-1');
    fixture.detectChanges();

    component.draftName = 'Crimson Vault';
    component.draftNotes = 'Trap DC 15';
    component.onSaveNotes(scene);

    expect(saveSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        scene_id: 'sc-1',
        name: 'Crimson Vault',
        dm_notes: 'Trap DC 15',
      })
    );
    expect(scene.name).toBe('Shadow Crypt');
    expect(scene.dm_notes).toBe('Hidden pressure plate at B4');
  });

  it('renders accessible delete button and forgeTextarea attribute when open', () => {
    const scene = makeScene();
    fixture.componentRef.setInput('open', true);
    fixture.componentRef.setInput('scenes', [scene]);
    fixture.componentRef.setInput('expandedSceneNotesId', 'sc-1');
    fixture.detectChanges();

    const doc = fixture.nativeElement.ownerDocument as Document;
    const textarea = doc.querySelector('textarea[forgeTextarea]');
    expect(textarea).toBeTruthy();

    const deleteBtn = doc.querySelector('button[aria-label="Delete scene"]') as HTMLButtonElement | null;
    expect(deleteBtn).toBeTruthy();
    expect(deleteBtn?.getAttribute('type')).toBe('button');
  });

  it('re-hydrates draft fields when reopened with unchanged expandedSceneNotesId', () => {
    const scene = makeScene();
    fixture.componentRef.setInput('open', true);
    fixture.componentRef.setInput('scenes', [scene]);
    fixture.componentRef.setInput('expandedSceneNotesId', 'sc-1');
    fixture.detectChanges();

    expect(component.draftName).toBe('Shadow Crypt');
    expect(component.draftNotes).toBe('Hidden pressure plate at B4');

    // Close modal -> clears local draft
    fixture.componentRef.setInput('open', false);
    fixture.detectChanges();
    expect(component.draftName).toBe('');
    expect(component.draftNotes).toBe('');

    // Updating scenes while closed must keep drafts empty
    fixture.componentRef.setInput('scenes', [makeScene({ name: 'Updated Crypt' })]);
    fixture.detectChanges();
    expect(component.draftName).toBe('');
    expect(component.draftNotes).toBe('');

    // Reopen modal while expandedSceneNotesId is still 'sc-1' -> must re-hydrate drafts
    fixture.componentRef.setInput('open', true);
    fixture.detectChanges();
    expect(component.draftName).toBe('Updated Crypt');
    expect(component.draftNotes).toBe('Hidden pressure plate at B4');
  });
});
