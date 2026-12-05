import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalPlaylist, SongResult, UnifiedSong } from '@/types';
import type { NavidromeSong } from '@/types/navidrome';
import { addFoliaSongsToPlaylist, getLocalPlaylists, removeSongsFromLocalPlaylist } from '@/services/localPlaylistService';
import { getFromCache, getLocalSongs, saveToCache } from '@/services/db';
import { omni } from '@/services/onlineMusic/omni';
import { getPlaybackSongKey, resolveNavidromePlaybackCarrier } from '@/utils/appPlaybackGuards';
import { refreshFoliaCollection, saveFoliaCollection } from '@/library/app/foliaCollectionTransfer';
import { orderFoliaTracks } from '@/services/foliaPlaylistTracks';
import { isNavidromeTrackOnAccount, navidromeAccountScope } from '@/services/navidromeService';
import { localPlaylistSongIdOf } from '@/library/core/collection/mutations/collectionMutationCapabilities';

// Exercise the real playlist store while replacing provider reads and IndexedDB with fixtures.
vi.mock('@/services/db', () => ({ getFromCache: vi.fn(), getLocalSongs: vi.fn(), saveToCache: vi.fn() }));
const providerAccount = vi.hoisted(() => ({ id: undefined as string | undefined }));
vi.mock('@/services/onlineMusic/omni', () => ({
    omni: {
        getCollectionTracks: vi.fn(),
        getProviderSummaries: () => providerAccount.id ? [{ providerId: 'netease', user: { id: providerAccount.id } }] : [],
    },
}));

const collection = { source: 'online', id: 'list-1', providerId: 'netease', type: 'playlist', name: 'Cloud Mix' } as const;
const online = (id: string, providerId = collection.providerId as string): UnifiedSong => ({
    id, name: id, durationMs: 2000, artists: [], album: { id: '', name: '' },
    sourceRef: { kind: 'online', providerId, mediaId: id },
});
const page = (items: UnifiedSong[], nextOffset: number, hasMore = false) => ({ items, nextOffset, hasMore });
const confirm = () => Promise.resolve(true);

describe('Folia collection transfer', () => {
    let rows: LocalPlaylist[];
    beforeEach(() => {
        providerAccount.id = undefined;
        rows = [{ id: 'likes', name: 'Liked Songs', songIds: [], isFavorite: true, createdAt: 1, updatedAt: 1 }];
        vi.mocked(getFromCache).mockImplementation(async () => structuredClone(rows));
        vi.mocked(getLocalSongs).mockResolvedValue([]);
        vi.mocked(saveToCache).mockReset();
        vi.mocked(saveToCache).mockImplementation(async (_key, value) => {
            rows = structuredClone(value) as LocalPlaylist[];
        });
        vi.mocked(omni.getCollectionTracks).mockReset();
    });

    it('saves every page under its original provider and remembers the source', async () => {
        vi.mocked(omni.getCollectionTracks)
            .mockResolvedValueOnce(page([online('1'), online('2')], 50, true))
            .mockResolvedValueOnce(page([online('2'), online('3')], 52));
        const saved = await saveFoliaCollection(collection);
        expect(omni.getCollectionTracks).toHaveBeenLastCalledWith(collection, { offset: 50, limit: 1000 });
        expect(saved.trackOrder).toEqual(['online:netease:1', 'online:netease:2', 'online:netease:3']);
        expect((await getLocalPlaylists())[1].origin).toMatchObject({
            sourceId: 'netease', collectionType: 'playlist', collectionId: 'list-1',
        });
    });

    it('leaves nothing behind if a later page fails or stalls', async () => {
        vi.mocked(omni.getCollectionTracks)
            .mockResolvedValueOnce(page([online('1')], 50, true))
            .mockRejectedValueOnce(new Error('Offline'));
        await expect(saveFoliaCollection(collection)).rejects.toThrow('Offline');
        vi.mocked(omni.getCollectionTracks).mockResolvedValueOnce(page([online('1')], 0, true));
        await expect(saveFoliaCollection(collection)).rejects.toThrow('could not be read completely');
        expect(saveToCache).not.toHaveBeenCalled();
    });

    it('appends only new tracks and keeps manual additions and removed upstream tracks', async () => {
        vi.mocked(omni.getCollectionTracks).mockResolvedValueOnce(page([online('1'), online('2')], 2));
        const saved = await saveFoliaCollection(collection);
        const manual = online('3', 'qq');
        const navidromeConfig = {
            serverUrl: 'https://nas.example.org', username: 'listener', passwordHash: '0123456789abcdef0123456789abcdef',
        };
        const account = navidromeAccountScope(navidromeConfig);
        const navi: NavidromeSong = {
            id: '1', name: 'Private track', artists: [], album: { id: '', name: '' }, durationMs: 3000,
            isNavidrome: true, sourceRef: { kind: 'navidrome', mediaId: '1' },
            navidromeData: {
                id: '1', streamUrl: 'https://nas.example.org/?token=credential', serverScope: account,
                albumId: '', artistId: '', path: '/private', suffix: 'flac',
            },
        };
        await addFoliaSongsToPlaylist(saved.id, [manual, navi]);
        vi.mocked(omni.getCollectionTracks).mockResolvedValue(page([online('2'), online('3')], 2));
        expect(await refreshFoliaCollection(saved.id, confirm)).toBe(1);
        expect(await refreshFoliaCollection(saved.id, confirm)).toBe(0);
        const updated = (await getLocalPlaylists()).find(playlist => playlist.id === saved.id)!;
        const songs: SongResult[] = orderFoliaTracks([], updated.remoteTracks, updated.trackOrder);
        expect(songs.map(getPlaybackSongKey)).toEqual([
            'online:netease:1', 'online:netease:2', 'online:qq:3', 'navidrome:1', 'online:netease:3',
        ]);
        expect(JSON.stringify(updated)).not.toMatch(/credential|\/private/);
        const savedNavi = resolveNavidromePlaybackCarrier(songs[3])!;
        expect(savedNavi.navidromeData.streamUrl).toBe('');
        expect(isNavidromeTrackOnAccount(savedNavi, { ...navidromeConfig, serverUrl: 'https://other.example.org' })).toBe(false);
        expect(isNavidromeTrackOnAccount(savedNavi, navidromeConfig)).toBe(true);
        const conflict: NavidromeSong = {
            ...navi,
            navidromeData: { ...navi.navidromeData, serverScope: 'wrong-server' },
        };
        await expect(addFoliaSongsToPlaylist(saved.id, [conflict])).rejects.toThrow('belongs to another account');
        await removeSongsFromLocalPlaylist(saved.id, [localPlaylistSongIdOf(savedNavi)]);
        const afterRemoval = (await getLocalPlaylists()).find(playlist => playlist.id === saved.id)!;
        expect(afterRemoval.trackOrder).toEqual(['online:netease:1', 'online:netease:2', 'online:qq:3', 'online:netease:3']);
    });

    it('synchronizes the original song order and leaves the existing copy intact on empty replies', async () => {
        vi.mocked(omni.getCollectionTracks).mockResolvedValueOnce(page([online('1'), online('2')], 2));
        const saved = await saveFoliaCollection(collection);
        await addFoliaSongsToPlaylist(saved.id, [online('3', 'qq')]);
        vi.mocked(omni.getCollectionTracks).mockResolvedValueOnce(page([online('2'), online('1')], 2));
        expect(await refreshFoliaCollection(saved.id, confirm)).toBe(0);
        const synced = (await getLocalPlaylists())[1];
        expect(synced.trackOrder).toEqual(['online:netease:2', 'online:netease:1', 'online:qq:3']);
        vi.mocked(omni.getCollectionTracks).mockResolvedValueOnce(page([], 0));
        expect(await refreshFoliaCollection(saved.id, confirm)).toBe('empty');
        expect((await getLocalPlaylists())[1]).toEqual(synced);
    });

    it('does not refresh an account-owned collection using a different account', async () => {
        providerAccount.id = 'first';
        vi.mocked(omni.getCollectionTracks).mockResolvedValueOnce(page([online('1')], 1));
        const saved = await saveFoliaCollection({ ...collection, isLiked: true });
        providerAccount.id = 'other';
        await expect(refreshFoliaCollection(saved.id, confirm)).rejects.toThrow('different account');
        expect(omni.getCollectionTracks).toHaveBeenCalledTimes(1);
    });

    it('reuses the in-flight refresh when the collection view asks again', async () => {
        const playlistPage = page([online('1')], 1);
        vi.mocked(omni.getCollectionTracks).mockResolvedValue(playlistPage);
        const saved = await saveFoliaCollection(collection);
        const first = refreshFoliaCollection(saved.id, confirm);
        const second = refreshFoliaCollection(saved.id, confirm);
        expect(first).toBe(second);
        await expect(second).resolves.toBe(0);
        expect(omni.getCollectionTracks).toHaveBeenCalledTimes(2);
    });

    it('does not contact imported origins until confirmed', async () => {
        rows.push({
            id: 'imported', name: 'Imported', songIds: [], createdAt: 1, updatedAt: 1,
            origin: { sourceId: 'netease', collectionId: 'list-1', collectionType: 'playlist', name: 'Cloud Mix', savedAt: 1, fromFile: true },
        });
        const ask = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
        expect(await refreshFoliaCollection('imported', ask)).toBeNull();
        expect(omni.getCollectionTracks).not.toHaveBeenCalled();
        vi.mocked(omni.getCollectionTracks).mockResolvedValue(page([online('1')], 1));
        expect(await refreshFoliaCollection('imported', ask)).toBe(1);
        expect(await refreshFoliaCollection('imported', ask)).toBe(0);
        expect(ask).toHaveBeenCalledTimes(2);
    });
});
