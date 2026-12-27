import { TestBed } from '@angular/core/testing';
import { InitiativePanelComponent } from './initiative-panel.component';
import { InitiativeCombatant } from '../../../../core/models/initiative.model';
import { BestiaryMonster } from '../../../../core/models/bestiary.model';

describe('InitiativePanelComponent', () => {
  let component: InitiativePanelComponent;
  let mockCombatant: InitiativeCombatant;

  const mockMonster: BestiaryMonster = {
    id: 'srd_goblin_2014',
    name: 'Goblin',
    edition: '2014',
    origin: 'official',
    is_public: true,
    size: 'Small',
    type: 'humanoid',
    alignment: 'neutral evil',
    cr: '1/4',
    cr_numeric: 0.25,
    ac: 15,
    hp: 7,
    max_hp: 7,
    speed: '30 ft.',
    stats: { str: 8, dex: 14, con: 10, int: 10, wis: 8, cha: 8 },
    traits: [],
    actions: [],
  };

  beforeEach(() => {
    component = new InitiativePanelComponent();
    mockCombatant = {
      id: 'c1',
      name: 'Orc Warrior',
      initiative: 12,
      hp: 20,
      max_hp: 30,
      ac: 13,
      dex: 10,
      is_player: false,
      conditions: [],
    };
  });

  describe('onHpInput delta & absolute calculations', () => {
    it('sets absolute HP value directly when a positive number is typed', () => {
      let emitted: { combatant: InitiativeCombatant; hp: number } | undefined;
      component.hpChange.subscribe(e => emitted = e);

      const input = { value: '15' } as HTMLInputElement;
      component.onHpInput(mockCombatant, input);

      expect(input.value).toBe('15');
      expect(emitted?.hp).toBe(15);
    });

    it('subtracts damage when delta with minus sign is typed (e.g. -7)', () => {
      let emitted: { combatant: InitiativeCombatant; hp: number } | undefined;
      component.hpChange.subscribe(e => emitted = e);

      const input = { value: '-7' } as HTMLInputElement;
      component.onHpInput(mockCombatant, input);

      expect(input.value).toBe('13'); // 20 - 7 = 13
      expect(emitted?.hp).toBe(13);
    });

    it('adds healing when delta with plus sign is typed (e.g. +6)', () => {
      let emitted: { combatant: InitiativeCombatant; hp: number } | undefined;
      component.hpChange.subscribe(e => emitted = e);

      const input = { value: '+6' } as HTMLInputElement;
      component.onHpInput(mockCombatant, input);

      expect(input.value).toBe('26'); // 20 + 6 = 26
      expect(emitted?.hp).toBe(26);
    });

    it('clamps HP to max_hp on overheal', () => {
      let emitted: { combatant: InitiativeCombatant; hp: number } | undefined;
      component.hpChange.subscribe(e => emitted = e);

      const input = { value: '+50' } as HTMLInputElement;
      component.onHpInput(mockCombatant, input);

      expect(input.value).toBe('30'); // capped at max_hp (30)
      expect(emitted?.hp).toBe(30);
    });

    it('clamps HP to 0 when overkill damage is taken', () => {
      let emitted: { combatant: InitiativeCombatant; hp: number } | undefined;
      component.hpChange.subscribe(e => emitted = e);

      const input = { value: '-50' } as HTMLInputElement;
      component.onHpInput(mockCombatant, input);

      expect(input.value).toBe('0');
      expect(emitted?.hp).toBe(0);
    });

    it('restores current HP if invalid text is typed', () => {
      let emitted: { combatant: InitiativeCombatant; hp: number } | undefined;
      component.hpChange.subscribe(e => emitted = e);

      const input = { value: 'not-a-number' } as HTMLInputElement;
      component.onHpInput(mockCombatant, input);

      expect(input.value).toBe('20');
      expect(emitted?.hp).toBe(20);
    });
  });

  describe('Quick-Add Monster search and filtering', () => {
    it('initializes with Official and Mine ON and Community OFF', () => {
      expect(component.includeOfficial).toBe(true);
      expect(component.includeMine).toBe(true);
      expect(component.includeCommunity).toBe(false);
      expect(component.isDropdownOpen).toBe(false);
    });

    it('toggles source chips properly', () => {
      component.toggleSource('official');
      expect(component.includeOfficial).toBe(false);

      component.toggleSource('mine');
      expect(component.includeMine).toBe(false);

      component.toggleSource('community');
      expect(component.includeCommunity).toBe(true);
    });

    it('emits addMonster on selectMonster and closes dropdown', () => {
      let emittedMonster: BestiaryMonster | undefined;
      component.addMonster.subscribe((m) => (emittedMonster = m));

      component.isDropdownOpen = true;
      component.quickAddQuery = 'Goblin';
      component.quickAddResults = [mockMonster];

      component.selectMonster(mockMonster);

      expect(emittedMonster).toEqual(mockMonster);
      expect(component.isDropdownOpen).toBe(false);
      expect(component.quickAddQuery).toBe('');
      expect(component.quickAddResults).toEqual([]);
    });

    it('closes dropdown on onEscape', () => {
      component.isDropdownOpen = true;
      component.onEscape();
      expect(component.isDropdownOpen).toBe(false);
    });

    it('groups Roll Initiative actions in a menu, disables Request Initiative when party is empty, and emits on click', async () => {
      await TestBed.configureTestingModule({
        imports: [InitiativePanelComponent],
      }).compileComponents();

      const fixture = TestBed.createComponent(InitiativePanelComponent);
      fixture.detectChanges();

      expect(fixture.nativeElement.querySelector('#initiative-roll-menu')).toBeNull();

      const menuBtn = fixture.nativeElement.querySelector(
        '[data-testid="initiative-roll-menu-btn"]'
      ) as HTMLButtonElement;
      menuBtn.click();
      fixture.detectChanges();

      const findBtn = (label: string): HTMLButtonElement =>
        Array.from(
          fixture.nativeElement.querySelectorAll('#initiative-roll-menu button') as NodeListOf<HTMLButtonElement>
        ).find((b) => (b.textContent || '').includes(label)) as HTMLButtonElement;

      expect(findBtn('Request Initiative').disabled).toBe(true);

      const spy = jest.spyOn(fixture.componentInstance.requestInitiative, 'emit');
      fixture.componentRef.setInput('partyMembers', [
        {
          char_id: 'c1',
          name: 'Elena',
          char_class: 'Fighter',
          level: 3,
          hp_current: 28,
          hp_max: 28,
          ac: 18,
          conditions: [],
        },
      ]);
      fixture.detectChanges();

      expect(findBtn('Request Initiative').disabled).toBe(false);
      findBtn('Request Initiative').click();
      fixture.detectChanges();
      expect(spy).toHaveBeenCalledTimes(1);
      expect(fixture.nativeElement.querySelector('#initiative-roll-menu')).toBeNull();
    });
  });

  describe('DM combat ergonomics (#319)', () => {
    const dummyCombatant = {
      id: 'c1',
      name: 'Orc',
      initiative: 12,
      hp: 45,
      max_hp: 45,
      ac: 13,
      dex: 12,
      is_player: false,
      conditions: [],
    };

    it('quickSpawnMonster emits addMonster repeatedly without closing dropdown and defaults condition duration to 0 (∞)', () => {
      let count = 0;
      component.addMonster.subscribe(() => {
        count += 1;
      });
      component.isDropdownOpen = true;
      component.quickAddQuery = 'Goblin';
      component.quickAddResults = [mockMonster];

      component.quickSpawnMonster(mockMonster, new Event('click'));
      component.quickSpawnMonster(mockMonster, new Event('click'));

      expect(count).toBe(2);
      expect(component.isDropdownOpen).toBe(true);
      expect(component.quickAddQuery).toBe('Goblin');
      expect(component.quickSpawnCounts[mockMonster.id || mockMonster.name]).toBe(2);
      expect(component.getConditionRounds(dummyCombatant)).toBe(0);
    });

    it('evaluates inline HP math such as 45-12 and 20+5 on onHpInput', () => {
      let emittedHp: number | undefined;
      component.hpChange.subscribe((e) => (emittedHp = e.hp));

      const subInput = { value: '45-12' } as HTMLInputElement;
      component.onHpInput(dummyCombatant, subInput);
      expect(subInput.value).toBe('33');
      expect(emittedHp).toBe(33);

      const addInput = { value: '20 + 5' } as HTMLInputElement;
      component.onHpInput(dummyCombatant, addInput);
      expect(addInput.value).toBe('25');
      expect(emittedHp).toBe(25);
    });

    it('ignores empty manual submit and auto-collapses Add Combatant when round reaches 1', () => {
      let added = 0;
      component.addCombatant.subscribe(() => {
        added += 1;
      });
      component.newCombatantName = '   ';
      component.onManualCombatantSubmit();
      expect(added).toBe(0);

      component.newCombatantName = 'Bugbear';
      component.onManualCombatantSubmit();
      expect(added).toBe(1);

      expect(component.isAddCombatantOpen).toBe(true);
      component.round = 1;
      component.ngOnChanges({
        round: { previousValue: 0, currentValue: 1, firstChange: false, isFirstChange: () => false },
      });
      expect(component.isAddCombatantOpen).toBe(false);
    });

    it('renders 3rd-Party and Mine badges inside the Quick-Add listbox for community and custom monsters', async () => {
      await TestBed.configureTestingModule({
        imports: [InitiativePanelComponent],
      }).compileComponents();

      const fixture = TestBed.createComponent(InitiativePanelComponent);
      fixture.componentRef.setInput('quickAddResults', [
        { ...mockMonster, id: 'comm-1', name: 'Kobold Inventor', origin: 'community' },
        { ...mockMonster, id: 'custom-1', name: 'My Dragon', origin: 'custom' },
      ]);
      fixture.componentInstance.quickAddQuery = 'kobold';
      fixture.componentInstance.isDropdownOpen = true;
      fixture.detectChanges();

      const listbox = fixture.nativeElement.querySelector('[role="listbox"]') as HTMLElement | null;
      expect(listbox).not.toBeNull();
      const text = listbox!.textContent || '';
      expect(text).toContain('🌐 3rd-Party');
      expect(text).toContain('🔒 Mine');
    });
  });
});
