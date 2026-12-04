export type VTTAoeShape = 'sphere' | 'cone' | 'cube' | 'line';

export type VTTVibePreset = 'dungeon' | 'tavern' | 'boss_lair' | 'wilderness' | 'athas_desert';

export interface VTTVibeMeta {
  id: VTTVibePreset;
  label: string;
  icon: string;
  tagline: string;
}

export const VTT_VIBE_PRESETS: ReadonlyArray<VTTVibeMeta> = [
  { id: 'dungeon', label: 'Dungeon', icon: '🕯️', tagline: 'Torchlit stone & echoing corridors' },
  { id: 'tavern', label: 'Tavern', icon: '🍺', tagline: 'Warm hearth & low murmur' },
  { id: 'boss_lair', label: 'Boss Lair', icon: '🔥', tagline: 'High tension — roll for survival' },
  { id: 'wilderness', label: 'Wilderness', icon: '🌲', tagline: 'Open trails & shifting skies' },
  { id: 'athas_desert', label: 'Athas Desert', icon: '☀️', tagline: 'Scorching sands under a crimson sun' },
];

export interface VTTLightPreset {
  id: string;
  label: string;
  bright_ft: number;
  dim_ft: number;
}

export const VTT_LIGHT_PRESETS: ReadonlyArray<VTTLightPreset> = [
  { id: 'none', label: 'No Light (0/0)', bright_ft: 0, dim_ft: 0 },
  { id: 'candle', label: 'Candle (5/10ft)', bright_ft: 5, dim_ft: 10 },
  { id: 'torch', label: 'Torch / Light Spell (20/40ft)', bright_ft: 20, dim_ft: 40 },
  { id: 'lantern', label: 'Hooded Lantern (30/60ft)', bright_ft: 30, dim_ft: 60 },
  { id: 'daylight', label: 'Daylight (60/120ft)', bright_ft: 60, dim_ft: 120 },
];

export interface VTTWall {
  id: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  blocks_light: boolean;
  is_door: boolean;
  is_open: boolean;
}

export interface VTTLightSource {
  id: string;
  x: number;
  y: number;
  bright_ft: number;
  dim_ft: number;
  color: string;
}

export interface VTTToken {
  id: string;
  name: string;
  image_url?: string;
  x: number;
  y: number;
  size: number;
  is_enemy: boolean;
  hp?: number;
  max_hp?: number;
  is_hidden: boolean;
  vision_ft?: number;
  darkvision_ft?: number;
  light_bright_ft?: number;
  light_dim_ft?: number;
}

export interface VTTGrid {
  width: number;
  height: number;
  background_image_url?: string;
  cell_size: number;
}

export interface VTTFog {
  enabled: boolean;
  revealed: number[];
}

export interface VTTAoeTemplate {
  id: string;
  shape: VTTAoeShape;
  size_ft: number;
  origin_x: number;
  origin_y: number;
  angle_deg: number;
  color: string;
  label?: string | null;
  owner_id?: string | null;
}

export interface VTTAnnotationPoint {
  x: number;
  y: number;
}

export interface VTTAnnotation {
  id: string;
  points: VTTAnnotationPoint[];
  color: string;
  stroke_width: number;
  author_id?: string | null;
  author_name?: string | null;
}

export interface VTTPingEvent {
  id: string;
  x: number;
  y: number;
  color: string;
  sender: string;
}

export interface VTTScene {
  scene_id: string;
  campaign_name: string;
  name: string;
  dm_notes: string;
  grid: VTTGrid;
  tokens: VTTToken[];
  fog: VTTFog;
  aoe_templates?: VTTAoeTemplate[];
  annotations?: VTTAnnotation[];
  walls?: VTTWall[];
  lights?: VTTLightSource[];
  dynamic_lighting_enabled?: boolean;
  global_darkness?: boolean;
  order: number;
  is_active_scene: boolean;
  created_at?: string;
  updated_at?: string;
  last_activated_at?: string;
}

export interface VTTSceneHistory {
  campaign_name: string;
  scene_id: string;
  scene_name: string;
  activated_at: string;
  activated_by_user_id: string;
}

export interface VTTState {
  is_active: boolean;
  active_scene_id?: string;
  scene_name?: string;
  grid: VTTGrid;
  tokens: VTTToken[];
  fog?: VTTFog;
  aoe_templates?: VTTAoeTemplate[];
  annotations?: VTTAnnotation[];
  walls?: VTTWall[];
  lights?: VTTLightSource[];
  dynamic_lighting_enabled?: boolean;
  global_darkness?: boolean;
  vibe_preset?: VTTVibePreset | null;
}
