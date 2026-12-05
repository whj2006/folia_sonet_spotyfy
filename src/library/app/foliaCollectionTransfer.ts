import type { SongResult } from '../../types';
import type { FoliaPlaylistOrigin } from '../../types/foliaPlaylist';
import { getPlaybackSongKey, getPlaybackSourceRef } from '../../utils/appPlaybackGuards';
import { sha256HexSync } from '../../utils/sha256';
import { syncFoliaTracksWithOrigin } from '../../services/foliaPlaylistTracks';
import { createLocalPlaylist, getLocalPlaylists, updateLocalPlaylist } from '../../services/localPlaylistService';
import { getNavidromeConfig, navidromeAccountScope } from '../../services/navidromeService';
import { omni } from '../../services/onlineMusic/omni';
import { withoutCredentials } from '../../services/onlineMusic/rawResponse';
import type { LibraryCollectionDescriptor } from '../core/collection/collection.contract';
import { resolveNavidromeGridViewTracks, resolveNavidromeServerScope } from '../core/collection/resource/navidromeCollectionTracks.service';
import { ONLINE_COLLECTION_BACKGROUND_PAGE_SIZE } from '../core/collection/resource/onlineCollectionSync.service';

// Transfer whole collections through the library's existing source adapters before writing a Folia list.
type OriginCollection = Extract<LibraryCollectionDescriptor, { source: 'online' | 'navidrome' }>
    & { type: FoliaPlaylistOrigin['collectionType'] };

export const canTransferCollection = (collection: LibraryCollectionDescriptor): collection is OriginCollection => (
    (collection.source === 'online' || collection.source === 'navidrome')
    && (collection.type === 'playlist' || collection.type === 'album')
    && String(collection.id).length > 0
);

const MAX_TRACKS = 20_000;

const accountScopeOf = (collection: OriginCollection): string | undefined => {
    if (collection.source === 'navidrome') {
        const config = getNavidromeConfig();
        return config ? navidromeAccountScope(config) : undefined;
    }
    const account = omni.getProviderSummaries().find(provider => provider.providerId === collection.providerId)?.user?.id;
    return account === undefined ? undefined : sha256HexSync(JSON.stringify([collection.providerId, String(account)]));
};

const readOriginTracks = async (collection: OriginCollection): Promise<SongResult[]> => {
    if (collection.source === 'navidrome') {
        const scope = resolveNavidromeServerScope();
        const result = await resolveNavidromeGridViewTracks(collection);
        if (result.failed || scope !== resolveNavidromeServerScope()) throw new Error('The original collection is unavailable');
        if (result.tracks.length > MAX_TRACKS) throw new Error('The collection exceeds the Folia track limit');
        return result.tracks;
    }

    const songs: SongResult[] = [];
    const account = accountScopeOf(collection);
    for (let offset = 0; offset < MAX_TRACKS;) {
        const page = await omni.getCollectionTracks(collection, { offset, limit: ONLINE_COLLECTION_BACKGROUND_PAGE_SIZE });
        if (account !== accountScopeOf(collection)) throw new Error('The original collection account changed during transfer');
        if (page.items.some(song => {
            const source = getPlaybackSourceRef(song);
            return source.kind !== 'online' || source.providerId !== collection.providerId;
        })) throw new Error('The original collection returned tracks from another provider');
        songs.push(...page.items);
        if (songs.length > MAX_TRACKS) break;
        if (!page.hasMore) return songs;
        if (!Number.isSafeInteger(page.nextOffset) || page.nextOffset <= offset) {
            throw new Error('The original collection could not be read completely');
        }
        offset = page.nextOffset;
    }
    throw new Error('The collection exceeds the Folia track limit');
};

export const saveFoliaCollection = async (collection: OriginCollection) => {
    const scope = accountScopeOf(collection);
    const songs = await readOriginTracks(collection);
    if (!songs.length && collection.trackCount && collection.trackCount > 0) {
        throw new Error('The original collection returned no tracks');
    }
    const safeData = withoutCredentials(collection.providerData, ['authorization', 'apiKey']);
    return createLocalPlaylist(collection.name, [], songs, {
        sourceId: collection.source === 'online' ? collection.providerId : collection.source,
        collectionId: String(collection.id),
        collectionType: collection.type,
        name: collection.name,
        savedAt: Date.now(),
        trackKeys: [...new Set(songs.map(getPlaybackSongKey))],
        ...(scope && (collection.source === 'navidrome' || collection.isOwned || collection.isLiked) ? { accountScope: scope } : {}),
        ...(safeData && typeof safeData === 'object' && !Array.isArray(safeData) ? { collectionData: safeData } : {}),
    });
};

const collectionFromOrigin = (origin: FoliaPlaylistOrigin): OriginCollection => {
    const common = { id: origin.collectionId, type: origin.collectionType, name: origin.name };
    return origin.sourceId === 'navidrome'
        ? { ...common, source: 'navidrome' }
        : { ...common, source: 'online', providerId: origin.sourceId, providerData: origin.collectionData };
};

type RefreshResult = number | 'empty' | null;

const refreshOnce = async (
    playlistId: string,
    confirmOrigin: (origin: FoliaPlaylistOrigin) => Promise<boolean>,
): Promise<RefreshResult> => {
    const before = (await getLocalPlaylists()).find(playlist => playlist.id === playlistId);
    const origin = before?.origin;
    if (!origin) return null;
    const needsConfirmation = origin.fromFile && !origin.confirmedAt;
    if (needsConfirmation && !(await confirmOrigin(origin))) return null;
    const collection = collectionFromOrigin(origin);
    const scope = accountScopeOf(collection);
    if (origin.accountScope && origin.accountScope !== scope) throw new Error('The original collection belongs to a different account');
    const songs = await readOriginTracks(collection);
    if (!songs.length && !needsConfirmation) return 'empty';

    let added = 0;
    const updated = await updateLocalPlaylist(playlistId, playlist => {
        const current = playlist.origin;
        if (!current || current.savedAt !== origin.savedAt || current.sourceId !== origin.sourceId
            || current.collectionId !== origin.collectionId || current.collectionType !== origin.collectionType) {
            throw new Error('The stored playlist origin changed during refresh');
        }
        if (scope !== accountScopeOf(collection) || (current.accountScope && current.accountScope !== scope)) {
            throw new Error('The original collection account changed during refresh');
        }
        const result = songs.length ? syncFoliaTracksWithOrigin(playlist, songs) : null;
        const next = result?.playlist ?? playlist;
        added = result?.added ?? 0;
        if ((next.remoteTracks?.length ?? 0) + next.songIds.length > MAX_TRACKS) {
            throw new Error('The Folia playlist exceeds its track limit');
        }
        const now = Date.now();
        return {
            ...next,
            origin: {
                ...current,
                trackKeys: result?.trackKeys ?? current.trackKeys,
                ...(result ? { refreshedAt: now } : {}),
                ...(scope && (current.fromFile || current.sourceId === 'navidrome') ? { accountScope: scope } : {}),
                ...(current.fromFile ? { confirmedAt: current.confirmedAt ?? now } : {}),
            },
        };
    });
    return updated ? (songs.length ? added : 'empty') : null;
};

// Keep one refresh per playlist even when the collection view closes and reopens mid-request.
const pendingRefreshes = new Map<string, Promise<RefreshResult>>();
export const refreshFoliaCollection = (
    playlistId: string,
    confirmOrigin: (origin: FoliaPlaylistOrigin) => Promise<boolean>,
): Promise<RefreshResult> => {
    const pending = pendingRefreshes.get(playlistId);
    if (pending) return pending;
    const refresh = refreshOnce(playlistId, confirmOrigin).finally(() => pendingRefreshes.delete(playlistId));
    pendingRefreshes.set(playlistId, refresh);
    return refresh;
};
