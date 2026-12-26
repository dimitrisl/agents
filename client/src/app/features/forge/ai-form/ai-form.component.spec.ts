import { ComponentFixture, TestBed } from '@angular/core/testing';
import { HttpClientTestingModule } from '@angular/common/http/testing';
import { RouterTestingModule } from '@angular/router/testing';
import { NO_ERRORS_SCHEMA } from '@angular/core';
import { AiFormComponent } from './ai-form.component';

describe('AiFormComponent', () => {
  let component: AiFormComponent;
  let fixture: ComponentFixture<AiFormComponent>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [HttpClientTestingModule, RouterTestingModule, AiFormComponent],
      schemas: [NO_ERRORS_SCHEMA],
    }).compileComponents();

    fixture = TestBed.createComponent(AiFormComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('should create with concept-first layout and collapsed fine-tune details by default', () => {
    expect(component).toBeTruthy();
    expect(fixture.nativeElement.querySelector('#ai-concept')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('#ai-class')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('#ai-level')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('#ai-race')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('#ai-gender')).toBeNull();
    expect(component.detailsExpanded).toBe(false);
  });

  it('offers Male, Female, and Other alongside AI Choice without Non-binary when fine-tune details are expanded', () => {
    const toggle = fixture.nativeElement.querySelector('[data-testid="ai-finetune-toggle"]') as HTMLButtonElement;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    toggle.click();
    fixture.detectChanges();

    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const select = fixture.nativeElement.querySelector('#ai-gender') as HTMLSelectElement;
    const values = Array.from(select.options).map((o) => o.value);
    expect(values).toEqual(['AI Choice', 'Male', 'Female', 'Other']);
    expect(values).not.toContain('Non-binary');
  });

  it('tracks custom override count badge for non-default fine-tune fields', () => {
    expect(component.customOverrideCount).toBe(0);
    expect(fixture.nativeElement.querySelector('[data-testid="ai-override-count"]')).toBeNull();

    fixture.componentRef.setInput('aiName', 'Bramwell');
    fixture.componentRef.setInput('aiBackground', 'Soldier');
    fixture.componentRef.setInput('aiUseRolled', true);
    fixture.detectChanges();

    expect(component.customOverrideCount).toBe(3);
    expect(fixture.nativeElement.querySelector('[data-testid="ai-override-count"]')?.textContent).toContain('3 custom');
  });

  it('switches Race (2014) vs Species (2024) label correctly', () => {
    const getRaceLabel = () =>
      fixture.nativeElement.querySelector('label[for="ai-race"]')?.textContent?.trim();

    expect(getRaceLabel()).toBe('Race');

    fixture.componentRef.setInput('is2024', true);
    fixture.detectChanges();
    expect(getRaceLabel()).toBe('Species');
  });
});
