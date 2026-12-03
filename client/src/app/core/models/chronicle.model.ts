export type QuestStatus = 'active' | 'completed' | 'failed';
export type ChronicleNoteCategory = 'note' | 'theory' | 'lead' | 'quote';

export interface QuestObjective {
  id: string;
  text: string;
  completed: boolean;
}

export interface CampaignQuest {
  quest_id: string;
  campaign_name: string;
  title: string;
  status: QuestStatus;
  summary: string;
  giver?: string | null;
  location?: string | null;
  objectives: QuestObjective[];
  is_revealed: boolean;
  dm_notes?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
}

export interface QuestCreateRequest {
  title: string;
  status?: QuestStatus;
  summary?: string;
  giver?: string | null;
  location?: string | null;
  objectives?: QuestObjective[];
  is_revealed?: boolean;
  dm_notes?: string | null;
}

export interface QuestUpdateRequest {
  title?: string;
  status?: QuestStatus;
  summary?: string;
  giver?: string | null;
  location?: string | null;
  objectives?: QuestObjective[];
  is_revealed?: boolean;
  dm_notes?: string | null;
}

export interface ChronicleNote {
  note_id: string;
  campaign_name: string;
  title: string;
  content: string;
  category: ChronicleNoteCategory;
  pinned: boolean;
  author_user_id: string;
  author_username: string;
  author_char_id?: string | null;
  author_char_name?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
}

export interface ChronicleNoteCreateRequest {
  title: string;
  content: string;
  category?: ChronicleNoteCategory;
  author_char_id?: string | null;
  pinned?: boolean;
}

export interface ChronicleNoteUpdateRequest {
  title?: string;
  content?: string;
  category?: ChronicleNoteCategory;
  pinned?: boolean;
}

export interface ChronicleUpdateWsPayload {
  campaign_name: string;
  section: 'sessions' | 'entities' | 'quests' | 'notes';
  action: 'created' | 'updated' | 'deleted' | 'revealed';
}
