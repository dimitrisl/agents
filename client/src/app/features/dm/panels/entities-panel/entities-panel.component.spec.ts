import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { EntitiesPanelComponent } from './entities-panel.component';
import { CampaignEntityService } from '../../../../core/services/campaign-entity.service';
import { ChronicleService } from '../../../../core/services/chronicle.service';
import { AssetService } from '../../../../core/services/asset.service';
import { RollToastService } from '../../../../core/services/roll-toast.service';
import { ForgeConfirmService } from '../../../../shared/ui';

describe('EntitiesPanelComponent', () => {
  let fixture: ComponentFixture<EntitiesPanelComponent>;
  let component: EntitiesPanelComponent;

  const sampleEntities = [
    {
      id: 'e1',
      campaign_name: 'Faerun Arc',
      name: 'Waterdeep',
      type: 'location',
      content: '## City of Splendors\nMajor harbor city.',
      tags: ['city'],
      is_revealed: false,
    },
    {
      id: 'e2',
      campaign_name: 'Faerun Arc',
      name: 'Lord Neverember',
      type: 'npc',
      content: 'Former Open Lord.',
      tags: ['noble'],
      is_revealed: true,
    },
  ];

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [EntitiesPanelComponent],
      providers: [
        {
          provide: CampaignEntityService,
          useValue: {
            getEntities: jest.fn().mockReturnValue(of(sampleEntities)),
            createEntity: jest.fn().mockImplementation((_c, e) => of({ ...e, id: 'e3' })),
            updateEntity: jest.fn().mockImplementation((_c, _id, e) => of(e)),
            deleteEntity: jest.fn().mockReturnValue(of({ success: true })),
          },
        },
        {
          provide: ChronicleService,
          useValue: {
            toggleEntityReveal: jest.fn().mockImplementation((_c, _id, rev) =>
              of({ ...sampleEntities[0], is_revealed: rev })
            ),
          },
        },
        {
          provide: AssetService,
          useValue: {
            resolveDisplayImage: jest.fn().mockReturnValue(of({ src: '', isObjectUrl: false })),
            uploadAsset: jest.fn().mockReturnValue(of({ url: '/api/v1/assets/1' })),
          },
        },
        { provide: RollToastService, useValue: { showMessage: jest.fn() } },
        { provide: ForgeConfirmService, useValue: { ask: jest.fn().mockResolvedValue(true) } },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(EntitiesPanelComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('campaignName', 'Faerun Arc');
    fixture.detectChanges();
  });

  it('filters entities by search query and type chips', () => {
    expect(component.filteredEntities.length).toBe(2);

    component.typeFilter = 'location';
    expect(component.filteredEntities.map((e) => e.name)).toEqual(['Waterdeep']);

    component.typeFilter = 'all';
    component.searchQuery = 'neverember';
    expect(component.filteredEntities.map((e) => e.name)).toEqual(['Lord Neverember']);
  });

  it('uses a styled hidden file input trigger and supports Markdown preview toggle', () => {
    component.selectEntity(sampleEntities[0]);
    fixture.detectChanges();

    const fileInput = fixture.nativeElement.querySelector('#entity-asset-image') as HTMLInputElement;
    expect(fileInput.classList.contains('hidden')).toBe(true);
    expect(fixture.nativeElement.querySelector('[data-testid="entity-choose-image-btn"]')).not.toBeNull();

    component.contentMode = 'preview';
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('forge-markdown')).not.toBeNull();
  });
});
