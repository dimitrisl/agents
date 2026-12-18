import { ComponentFixture, TestBed } from '@angular/core/testing';
import { SimpleChange } from '@angular/core';
import { PartyChroniclePanelComponent } from './party-chronicle-panel.component';

describe('PartyChroniclePanelComponent', () => {
  let fixture: ComponentFixture<PartyChroniclePanelComponent>;
  let component: PartyChroniclePanelComponent;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [PartyChroniclePanelComponent],
    }).compileComponents();

    fixture = TestBed.createComponent(PartyChroniclePanelComponent);
    component = fixture.componentInstance;
    component.campaignName = 'Curse of Strahd';
    component.heroId = 'char-a';
    component.heroName = 'Kaelen';
    component.currentUserId = 'user-1';
    fixture.detectChanges();
  });

  it('allows edit/delete only on notes authored by currentUserId', () => {
    const ownNote = {
      note_id: 'n1',
      campaign_name: 'Curse of Strahd',
      title: 'My Clue',
      content: 'Look east',
      category: 'lead' as const,
      pinned: false,
      author_user_id: 'user-1',
      author_username: 'Alice',
    };
    const otherNote = {
      ...ownNote,
      note_id: 'n2',
      author_user_id: 'user-2',
      author_username: 'Bob',
    };

    expect(component.canManageNote(ownNote)).toBe(true);
    expect(component.canManageNote(otherNote)).toBe(false);
  });

  it('emits createNote attributed to active heroId and closes modal on saveSuccessSeq', () => {
    const spy = jest.spyOn(component.createNote, 'emit');
    component.openCreateNote();
    component.noteTitle = '  Tavern Rumor ';
    component.noteContent = '  Wine shipment is late. ';
    component.noteCategory = 'lead';
    component.submitNote();

    expect(spy).toHaveBeenCalledWith({
      title: 'Tavern Rumor',
      content: 'Wine shipment is late.',
      category: 'lead',
      author_char_id: 'char-a',
    });

    component.saveSuccessSeq = 1;
    component.ngOnChanges({ saveSuccessSeq: new SimpleChange(0, 1, false) });
    expect(component.showNoteModal).toBe(false);
  });
});
