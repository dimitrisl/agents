import { ComponentFixture, TestBed } from '@angular/core/testing';
import { CharacterImportPanelComponent } from './character-import-panel.component';

describe('CharacterImportPanelComponent', () => {
  let fixture: ComponentFixture<CharacterImportPanelComponent>;
  let component: CharacterImportPanelComponent;

  beforeEach(() => {
    fixture = TestBed.createComponent(CharacterImportPanelComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('emits the chosen PDF file and resets the input so the same file can be picked again', () => {
    const emitted: File[] = [];
    component.pdfSelected.subscribe((f) => emitted.push(f));
    const file = new File(['%PDF'], 'sheet.pdf');
    const input = { files: [file], value: 'C:\fakepath\sheet.pdf' } as unknown as HTMLInputElement;

    component.onFile({ target: input } as unknown as Event, 'pdf');
    expect(emitted).toEqual([file]);
    expect(input.value).toBe('');
  });

  it('submits a trimmed D&D Beyond link, but not while busy or empty', () => {
    const sent: string[] = [];
    component.dndBeyondSubmitted.subscribe((u) => sent.push(u));

    component.dndBeyondUrl = '   ';
    component.submitDndBeyond();
    component.dndBeyondUrl = ' https://www.dndbeyond.com/characters/1 ';
    component.busy = true;
    component.submitDndBeyond();
    component.busy = false;
    component.submitDndBeyond();

    expect(sent).toEqual(['https://www.dndbeyond.com/characters/1']);
  });

  it('tells the player the import becomes a new hero', () => {
    expect(fixture.nativeElement.textContent).toContain('new hero');
  });

  it('queues up to 4 sheet photos, supports reorder, and emits photosSubmitted', () => {
    const submitted: any[] = [];
    component.photosSubmitted.subscribe((p) => submitted.push(p));

    const f1 = new File(['a'], 'page1.png', { type: 'image/png' });
    const f2 = new File(['b'], 'page2.jpg', { type: 'image/jpeg' });
    const input = { files: [f1, f2], value: 'fake' } as unknown as HTMLInputElement;

    component.onPhotosSelected({ target: input } as unknown as Event);
    expect(component.photoQueue.length).toBe(2);
    expect(input.value).toBe('');

    component.movePhoto(0, 1);
    expect(component.photoQueue.map((q) => q.file.name)).toEqual(['page2.jpg', 'page1.png']);

    component.photoEdition = '2024 Revision (5.5e)';
    component.submitPhotos();
    expect(submitted).toEqual([
      { files: [f2, f1], edition: '2024 Revision (5.5e)' },
    ]);
  });
});
