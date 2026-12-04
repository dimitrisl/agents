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
  vibe_preset?: VTTVibePreset | null;
}
