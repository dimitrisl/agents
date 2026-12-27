import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, Subject } from 'rxjs';
import { PrepPanelComponent } from './prep-panel.component';
import { SessionService } from '../../../../core/services/session.service';
import { CampaignPlotService } from '../../../../core/services/campaign-plot.service';
import { RollToastService } from '../../../../core/services/roll-toast.service';
import { ForgeConfirmService } from '../../../../shared/ui';

describe('PrepPanelComponent', () => {
  let fixture: ComponentFixture<PrepPanelComponent>;
  let component: PrepPanelComponent;
  let plotService: {
    getSkeleton: jest.Mock;
    updateSkeleton: jest.Mock;
    generateOutlines: jest.Mock;
  };
  let sessionService: {
    getSessions: jest.Mock;
    uploadAudioSession: jest.Mock;
    processTextSession: jest.Mock;
    generateSessionPrep: jest.Mock;
    generateJourneyGraph: jest.Mock;
    createSession: jest.Mock;
    updateSession: jest.Mock;
    deleteSession: jest.Mock;
  };

  beforeEach(async () => {
    plotService = {
      getSkeleton: jest.fn().mockReturnValue(
        of({
          campaign_name: 'Faerun Arc',
          concept: 'Four relics',
          tone: 'Faerun',
          key_milestones: ['Relic in Feywild', 'Relic in Waterdeep'],
          plot_twists: ['The relics do not work, they are a lure'],
          max_sessions: 5,
          generated_outlines: [],
        })
      ),
      updateSkeleton: jest.fn().mockImplementation((_camp, skel) => of(skel)),
      generateOutlines: jest.fn().mockImplementation(() =>
        of({
          campaign_name: 'Faerun Arc',
          concept: 'Four relics',
          tone: 'Faerun',
          key_milestones: ['Relic in Feywild'],
          plot_twists: ['The relics do not work, they are a lure'],
          max_sessions: 5,
          generated_outlines: [],
        })
      ),
    };
    sessionService = {
      getSessions: jest.fn().mockReturnValue(of([])),
      uploadAudioSession: jest.fn().mockReturnValue(of({})),
      processTextSession: jest.fn().mockReturnValue(of({})),
      generateSessionPrep: jest.fn().mockReturnValue(of({})),
      generateJourneyGraph: jest.fn().mockReturnValue(of({ nodes: [] })),
      createSession: jest.fn().mockReturnValue(of({})),
      updateSession: jest.fn().mockReturnValue(of({})),
      deleteSession: jest.fn().mockReturnValue(of({})),
    };

    await TestBed.configureTestingModule({
      imports: [PrepPanelComponent],
      providers: [
        { provide: CampaignPlotService, useValue: plotService },
        { provide: SessionService, useValue: sessionService },
        { provide: RollToastService, useValue: { showMessage: jest.fn() } },
        { provide: ForgeConfirmService, useValue: { ask: jest.fn().mockResolvedValue(true) } },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(PrepPanelComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('campaignName', 'Faerun Arc');
    fixture.detectChanges();
  });

  it('preserves commas inside sentences and splits Key Milestones / Plot Twists cleanly by newline', () => {
    expect(component.milestonesText).toBe('Relic in Feywild\nRelic in Waterdeep');
    expect(component.plotTwistsText).toBe('The relics do not work, they are a lure');

    // Simulating typing commas and Greek multi-line text must never duplicate spaces or split on commas
    component.milestonesText = '1 πετράδι στο faywild.\n1 πετράδι στην κόλαση.\n\n1 πετράδι στο waterdeep';
    component.plotTwistsText = 'Τα πετράδια δε λειτουργούν, ήταν απλά ένας τρόπος να βρεθούν οι adventurers.';
    fixture.detectChanges();

    expect(component.plotTwistsText).toBe(
      'Τα πετράδια δε λειτουργούν, ήταν απλά ένας τρόπος να βρεθούν οι adventurers.'
    );

    component.saveSkeleton();
    expect(plotService.updateSkeleton).toHaveBeenCalledWith(
      'Faerun Arc',
      expect.objectContaining({
        key_milestones: [
          '1 πετράδι στο faywild.',
          '1 πετράδι στην κόλαση.',
          '1 πετράδι στο waterdeep',
        ],
        plot_twists: [
          'Τα πετράδια δε λειτουργούν, ήταν απλά ένας τρόπος να βρεθούν οι adventurers.',
        ],
        max_sessions: 5,
      })
    );
  });

  it('constrains Max Sessions input width so it does not stretch across the flex row', () => {
    const input = fixture.nativeElement.querySelector('#skeleton-max-sessions') as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(input.className).toContain('max-w-20');
    expect(input.className).toContain('min-w-20');
  });

  it('guards in-flight generateOutlines against mid-flight campaign switches so Campaign B is never mutated or overwritten', () => {
    const update$ = new Subject<any>();
    const outlines$ = new Subject<any>();
    plotService.updateSkeleton.mockReturnValueOnce(update$.asObservable());
    plotService.generateOutlines.mockReturnValueOnce(outlines$.asObservable());

    component.generateOutlines();
    expect(plotService.updateSkeleton).toHaveBeenCalledWith('Faerun Arc', expect.anything());

    // Switch to Campaign B before Campaign A's save completes
    plotService.getSkeleton.mockReturnValueOnce(
      of({
        campaign_name: 'Dark Sun',
        concept: 'Athas desert',
        tone: 'Grim',
        key_milestones: ['Survive Tyr'],
        plot_twists: ['Water is poisoned'],
        max_sessions: 8,
        generated_outlines: [],
      })
    );
    fixture.componentRef.setInput('campaignName', 'Dark Sun');
    fixture.detectChanges();
    expect(component.milestonesText).toBe('Survive Tyr');

    // Late resolution from Campaign A still targets Campaign A (not Dark Sun) and does not overwrite Dark Sun drafts
    update$.next({ campaign_name: 'Faerun Arc' });
    update$.complete();
    expect(plotService.generateOutlines).toHaveBeenCalledWith('Faerun Arc');

    outlines$.next({
      campaign_name: 'Faerun Arc',
      concept: 'Stale A',
      tone: 'Stale',
      key_milestones: ['Stale milestone'],
      plot_twists: ['Stale twist'],
      max_sessions: 5,
      generated_outlines: [],
    });
    outlines$.complete();

    expect(component.skeleton?.campaign_name).toBe('Dark Sun');
    expect(component.milestonesText).toBe('Survive Tyr');
    expect(component.plotTwistsText).toBe('Water is poisoned');
  });

  it('avoids duplicating Session N prefix when an AI-generated title already begins with Session N', () => {
    expect(
      component.formatSessionHeading({
        id: 's1',
        campaign_name: 'Faerun Arc',
        session_number: 1,
        title: 'Session 1: Arrival in Waterdeep',
        summary: '',
        extracted_entities: [],
      })
    ).toBe('Session 1: Arrival in Waterdeep');

    expect(
      component.formatSessionHeading({
        id: 's1b',
        campaign_name: 'Faerun Arc',
        session_number: 2,
        title: 'Session #2: Mitsos Crimson Crypt',
        summary: '',
        extracted_entities: [],
      })
    ).toBe('Session #2: Mitsos Crimson Crypt');

    expect(
      component.formatSessionHeading({
        id: 's2',
        campaign_name: 'Faerun Arc',
        session_number: 2,
        title: 'The Great Goose Ambush',
        summary: '',
        extracted_entities: [],
      })
    ).toBe('Session 2: The Great Goose Ambush');
  });
});
