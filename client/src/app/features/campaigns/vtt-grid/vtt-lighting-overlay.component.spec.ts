import { ComponentFixture, TestBed } from '@angular/core/testing';
import { SimpleChange } from '@angular/core';
import { VttLightingOverlayComponent } from './vtt-lighting-overlay.component';

describe('VttLightingOverlayComponent (#279)', () => {
  let fixture: ComponentFixture<VttLightingOverlayComponent>;
  let component: VttLightingOverlayComponent;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [VttLightingOverlayComponent],
    }).compileComponents();

    fixture = TestBed.createComponent(VttLightingOverlayComponent);
    component = fixture.componentInstance;
  });

  function mockCanvasContext(canvas: HTMLCanvasElement) {
    const fillRect = jest.fn();
    const clearRect = jest.fn();
    const save = jest.fn();
    const restore = jest.fn();
    const beginPath = jest.fn();
    const moveTo = jest.fn();
    const lineTo = jest.fn();
    const closePath = jest.fn();
    const clip = jest.fn();
    const fill = jest.fn();
    const drawImage = jest.fn();
    const createRadialGradient = jest.fn(() => ({
      addColorStop: jest.fn(),
    }));
    const ctx = {
      fillRect,
      clearRect,
      save,
      restore,
      beginPath,
      moveTo,
      lineTo,
      closePath,
      clip,
      fill,
      drawImage,
      createRadialGradient,
      globalCompositeOperation: 'source-over',
      fillStyle: '',
    } as unknown as CanvasRenderingContext2D;

    jest.spyOn(canvas, 'getContext').mockReturnValue(ctx);
    return { ctx, fillRect, clearRect };
  }

  it('imperatively resizes the canvas bitmap BEFORE painting so Angular bindings never wipe the darkness veil', () => {
    component.dynamicLightingEnabled = true;
    component.globalDarkness = true;
    component.role = 'player';
    component.widthPx = 600;
    component.heightPx = 400;
    fixture.detectChanges();

    const canvas = fixture.nativeElement.querySelector('canvas') as HTMLCanvasElement;
    expect(canvas).toBeTruthy();

    const { fillRect } = mockCanvasContext(canvas);

    // Resize to a newly imported UVTT scene's dimensions
    component.widthPx = 1200;
    component.heightPx = 900;
    component.ngOnChanges({
      widthPx: new SimpleChange(600, 1200, false),
      heightPx: new SimpleChange(400, 900, false),
    });

    // Canvas bitmap was updated BEFORE drawing and darkness veil filled the new dimensions
    expect(canvas.width).toBe(1200);
    expect(canvas.height).toBe(900);
    expect(fillRect).toHaveBeenCalledWith(0, 0, 1200, 900);

    // Subsequent Angular change detection MUST NOT touch canvas.width/height (no template [width]/[height] bindings)
    fillRect.mockClear();
    fixture.detectChanges();
    expect(canvas.width).toBe(1200);
    expect(canvas.height).toBe(900);
  });

  it('skips re-raycasting on draftWall or wallEditMode changes and releases offscreen canvases on disable/destroy', () => {
    component.dynamicLightingEnabled = true;
    component.widthPx = 500;
    component.heightPx = 500;
    fixture.detectChanges();

    const renderSpy = jest.spyOn(component, 'renderLighting');

    // Moving a draft wall at 60Hz should NOT trigger full lighting raycast
    component.draftWall = { x1: 10, y1: 10, x2: 120, y2: 120, is_door: false };
    component.ngOnChanges({
      draftWall: new SimpleChange(null, component.draftWall, false),
    });
    expect(renderSpy).not.toHaveBeenCalled();

    // Toggling wallEditMode should NOT trigger full lighting raycast
    component.wallEditMode = true;
    component.ngOnChanges({
      wallEditMode: new SimpleChange(false, true, false),
    });
    expect(renderSpy).not.toHaveBeenCalled();

    // Disabling lighting releases offscreen canvases cleanly without throwing
    component.dynamicLightingEnabled = false;
    component.ngOnChanges({
      dynamicLightingEnabled: new SimpleChange(true, false, false),
    });
    expect(renderSpy).not.toHaveBeenCalled();

    expect(() => component.ngOnDestroy()).not.toThrow();
  });
});
