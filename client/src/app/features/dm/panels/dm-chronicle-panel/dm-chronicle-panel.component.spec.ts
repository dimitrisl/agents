import { ComponentFixture, TestBed } from '@angular/core/testing';
import { SimpleChange } from '@angular/core';
import { DmChroniclePanelComponent } from './dm-chronicle-panel.component';

describe('DmChroniclePanelComponent', () => {
  let fixture: ComponentFixture<DmChroniclePanelComponent>;
  let component: DmChroniclePanelComponent;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [DmChroniclePanelComponent],
    }).compileComponents();

    fixture = TestBed.createComponent(DmChroniclePanelComponent);
    component = fixture.componentInstance;
    component.campaignName = 'Curse of Strahd';
    fixture.detectChanges();
  });

  it('emits createQuest with trimmed title and objectives', () => {
    const spy = jest.spyOn(component.createQuest, 'emit');
    component.openCreateQuest();
    component.questTitle = '  Find the Sunsword  ';
    component.draftObjectiveText = 'Search Amber Temple';
    component.submitQuest();

    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Find the Sunsword',
        status: 'active',
        is_revealed: true,
        objectives: [expect.objectContaining({ text: 'Search Amber Temple', completed: false })],
      })
    );
  });

  it('closes modals only on subsequent saveSuccessSeq increments (not firstChange)', () => {
    component.openCreateQuest();
    expect(component.showQuestModal).toBe(true);

    component.saveSuccessSeq = 2;
    component.ngOnChanges({ saveSuccessSeq: new SimpleChange(undefined, 2, true) });
    expect(component.showQuestModal).toBe(true);

    component.saveSuccessSeq = 3;
    component.ngOnChanges({ saveSuccessSeq: new SimpleChange(2, 3, false) });
    expect(component.showQuestModal).toBe(false);
  });

  it('emits toggleEntityReveal when DM toggles entity visibility', () => {
    const spy = jest.spyOn(component.toggleEntityReveal, 'emit');
    component.activeSection = 'lore';
    component.entities = [
      {
        id: 'ent-1',
        campaign_name: 'Curse of Strahd',
        name: 'Vallaki',
        type: 'location',
        content: 'Walled town',
        tags: [],
        is_revealed: false,
      },
    ];
    fixture.detectChanges();

    const btn: HTMLButtonElement | null = fixture.nativeElement.querySelector('article button');
    btn?.click();
    expect(spy).toHaveBeenCalledWith({ entityId: 'ent-1', isRevealed: true });
  });
});
