export interface AdvisorChatMessage {
  role: 'user' | 'assistant';
  content: string;
  partyAllies?: string[];
  partyIncluded?: boolean;
  editionUsed?: string;
}

export interface AdvisorChatResponse {
  reply_markdown: string;
  character_used?: string | null;
  edition_used: string;
  party_included: boolean;
  party_allies: string[];
}
