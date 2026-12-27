// src/types/index.ts

export interface DecryptionKey {
  kid: string;
  k: string;
  k32: string;
}

export interface Session {
  id: number;
  time: string;
  quality: string;
  mpd: string | null;
  fullMpd: string | null;
  keys: DecryptionKey[];
  raw0x: string | null;
  unsupportedDrm?: 'Widevine' | 'PlayReady' | 'FairPlay' | null;
}

export interface MessageData {
  type: 'DMM_UPDATE_SESSIONS';
  sessions: Session[];
}