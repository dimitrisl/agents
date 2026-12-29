import { VTTLightSource, VTTWall } from './vtt.model';

export type MapTheme =
  | 'dungeon'
  | 'tavern'
  | 'forest'
  | 'cavern'
  | 'desert'
  | 'snow'
  | 'arcane'
  | 'ocean';

export type MapTerrainId =
  | 'void'
  | 'stone'
  | 'cobble'
  | 'wood'
  | 'dirt'
  | 'grass'
  | 'forest'
  | 'sand'
  | 'snow'
  | 'water'
  | 'deep_water'
  | 'lava'
  | 'carpet'
  | 'marble'
  | 'cavern';

export type MapPropType =
  | 'table'
  | 'chair'
  | 'chest'
  | 'barrel'
  | 'crate'
  | 'pillar'
  | 'tree'
  | 'rock'
  | 'campfire'
  | 'stairs'
  | 'bed'
  | 'altar'
  | 'bookshelf'
  | 'fountain';

export interface MapProp {
  id: string;
  type: MapPropType | string;
  x: number;
  y: number;
  rotation?: number;
  scale?: number;
}

export interface UserMap {
  map_id: string;
  owner_id: string;
  name: string;
  width: number;
  height: number;
  cell_size: number;
  theme: MapTheme;
  base_image_url: string;
  tiles: Record<string, MapTerrainId | string>;
  walls: VTTWall[];
  lights: VTTLightSource[];
  props: MapProp[];
  notes: string;
  created_at?: string;
  updated_at?: string;
}

export interface MapAiGenerateResponse {
  name: string;
  theme: MapTheme;
  width: number;
  height: number;
  cell_size: number;
  tiles: Record<string, string>;
  walls: VTTWall[];
  lights: VTTLightSource[];
  props: MapProp[];
  source: 'ai' | 'procedural';
  description: string;
}

export interface MapTerrainMeta {
  id: MapTerrainId;
  label: string;
  swatch: string;
}

export interface MapPropMeta {
  type: MapPropType;
  label: string;
  icon: string;
}

export const MAP_THEMES: Array<{ id: MapTheme; label: string; icon: string }> = [
  { id: 'dungeon', label: 'Dungeon', icon: '🏰' },
  { id: 'tavern', label: 'Tavern', icon: '🍺' },
  { id: 'forest', label: 'Forest', icon: '🌲' },
  { id: 'cavern', label: 'Cavern', icon: '🪨' },
  { id: 'desert', label: 'Desert', icon: '🏜️' },
  { id: 'snow', label: 'Snow', icon: '❄️' },
  { id: 'arcane', label: 'Arcane', icon: '🔮' },
  { id: 'ocean', label: 'Ocean', icon: '🌊' },
];

export const MAP_TERRAINS: MapTerrainMeta[] = [
  { id: 'stone', label: 'Stone', swatch: '#4a4e59' },
  { id: 'cobble', label: 'Cobble', swatch: '#59554e' },
  { id: 'wood', label: 'Wood', swatch: '#7a5234' },
  { id: 'dirt', label: 'Dirt', swatch: '#6e563c' },
  { id: 'grass', label: 'Grass', swatch: '#3f6a3c' },
  { id: 'forest', label: 'Moss', swatch: '#2e5030' },
  { id: 'sand', label: 'Sand', swatch: '#bfa26a' },
  { id: 'snow', label: 'Snow', swatch: '#c9d7e4' },
  { id: 'water', label: 'Water', swatch: '#2d6891' },
  { id: 'deep_water', label: 'Deep Sea', swatch: '#173c5c' },
  { id: 'lava', label: 'Lava', swatch: '#c94318' },
  { id: 'carpet', label: 'Carpet', swatch: '#7b222c' },
  { id: 'marble', label: 'Marble', swatch: '#9ca3af' },
  { id: 'cavern', label: 'Cavern', swatch: '#3d3632' },
];

export const MAP_PROPS: MapPropMeta[] = [
  { type: 'table', label: 'Table', icon: '🪑' },
  { type: 'chair', label: 'Chair', icon: '💺' },
  { type: 'chest', label: 'Chest', icon: '🧰' },
  { type: 'barrel', label: 'Barrel', icon: '🛢️' },
  { type: 'crate', label: 'Crate', icon: '📦' },
  { type: 'pillar', label: 'Pillar', icon: '🏛️' },
  { type: 'tree', label: 'Tree', icon: '🌳' },
  { type: 'rock', label: 'Boulder', icon: '🪨' },
  { type: 'campfire', label: 'Fire', icon: '🔥' },
  { type: 'stairs', label: 'Stairs', icon: '🪜' },
  { type: 'bed', label: 'Bed', icon: '🛏️' },
  { type: 'altar', label: 'Altar', icon: '⛩️' },
  { type: 'bookshelf', label: 'Shelf', icon: '📚' },
  { type: 'fountain', label: 'Fountain', icon: '⛲' },
];
