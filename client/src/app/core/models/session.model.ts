import { CampaignEntity } from './campaign-entity.model';

export interface SessionLog {
  id?: string;
  campaign_name: string;
  session_number: number;
  title: string;
  session_type?: string;
  summary: string;
  highlights?: string[];
  in_game_date?: string | null;
  real_world_date?: string;
  extracted_entities?: CampaignEntity[];
  audio_file_id?: string | null;
  is_revealed?: boolean;
  created_at?: string;
  updated_at?: string;
}

export interface SessionCreateRequest {
  session_number: number;
  title: string;
  summary?: string;
  highlights?: string[];
  in_game_date?: string | null;
  is_revealed?: boolean;
}

export interface SessionUpdateRequest {
  session_number?: number;
  title?: string;
  summary?: string;
  highlights?: string[];
  in_game_date?: string | null;
  is_revealed?: boolean;
}

export interface SessionPrep {
  strong_start: string;
  secrets_clues: string[];
  encounters: string[];
  key_npcs: string[];
}

export interface JourneyNode {
  location_name: string;
  description: string;
  session_number: number;
}

export interface JourneyGraph {
  nodes: JourneyNode[];
}
