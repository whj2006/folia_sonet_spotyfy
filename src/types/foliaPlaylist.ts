import type { JsonValue } from './onlineMusic';

// Upstream collection identity kept with a Folia playlist for manual refresh.
export interface FoliaPlaylistOrigin {
    sourceId: string;
    collectionId: string;
    collectionType: 'playlist' | 'album';
    name: string;
    savedAt: number;
    refreshedAt?: number;
    collectionData?: Record<string, JsonValue>;
    trackKeys?: string[];
    accountScope?: string;
    fromFile?: boolean;
    confirmedAt?: number;
}
