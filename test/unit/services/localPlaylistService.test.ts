import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
    buildCanonicalLocalSongIdIndex,
    addFoliaSongsToPlaylist,
    createLocalPlaylist,
    getLocalPlaylists,
    removeSongsFromLocalPlaylist,
    setLocalSongFavorite,
} from '@/services/localPlaylistService';
import { getFromCache, getLocalSongs, saveToCache } from '@/services/db';
import type { LocalPlaylist, LocalSong, SongResult } from '@/types';
import { orderFoliaTracks } from '@/services/foliaPlaylistTracks';

// test/unit/services/localPlaylistService.test.ts
// Covers local playlist cache repair for repeated folder imports.

vi.mock('@/services/db', () => ({
    getFromCache: vi.fn(),
    getLocalSongs: vi.fn(),
    saveToCache: vi.fn(),
}));

const createSong = (patch: Partial<LocalSong> & Pick<LocalSong, 'id' | 'filePath' | 'folderName'>): LocalSong => {
    const { id, filePath, folderName, ...songPatch } = patch;
    return {
        id,
        fileName: songPatch.fileName || filePath.split('/').pop() || 'song.mp3',
        filePath,
        title: songPatch.title || (songPatch.fileName || filePath.split('/').pop() || 'song.mp3').replace(/\.[^.]+$/, ''),
        titleOrigin: songPatch.titleOrigin || 'import',
        importedMetadata: songPatch.importedMetadata || {
            title: songPatch.title || (songPatch.fileName || filePath.split('/').pop() || 'song.mp3').replace(/\.[^.]+$/, ''),
            titleSource: 'filename',
            artistNames: [],
        },
        duration: songPatch.duration ?? 0,
        fileSize: songPatch.fileSize ?? 1234,
        fileLastModified: songPatch.fileLastModified ?? 1000,
        mimeType: songPatch.mimeType || 'audio/mpeg',
        addedAt: songPatch.addedAt ?? 100,
        folderName,
        ...songPatch,
    };
};

describe('localPlaylistService', () => {
    beforeEach(() => {
        vi.mocked(getFromCache).mockReset();
        vi.mocked(getLocalSongs).mockReset();
        vi.mocked(saveToCache).mockReset();
    });

    it('never overwrites saved playlists after a failed playlist or library read', async () => {
        const readError = new Error('Temporary database read failure');
        vi.mocked(getFromCache).mockRejectedValueOnce(readError);
        await expect(getLocalPlaylists()).rejects.toThrow(readError);
        expect(saveToCache).not.toHaveBeenCalled();

        vi.mocked(getFromCache).mockResolvedValueOnce([{ id: 'list', name: 'Mix', songIds: ['local'] }]);
        vi.mocked(getLocalSongs).mockRejectedValueOnce(readError);
        await expect(getLocalPlaylists()).rejects.toThrow(readError);
        expect(saveToCache).not.toHaveBeenCalled();
        expect(getLocalSongs).toHaveBeenLastCalledWith({ required: true });
    });

    it('keeps same child folder and file names from different roots distinct', async () => {
        const alphaSong = createSong({
            id: 'alpha',
            filePath: 'RootA/Disc 1/Track 01.mp3',
            folderName: 'RootA/Disc 1',
        });
        const betaSong = createSong({
            id: 'beta',
            filePath: 'RootB/Disc 1/Track 01.mp3',
            folderName: 'RootB/Disc 1',
        });
        const playlists: LocalPlaylist[] = [{
            id: 'playlist',
            name: 'Both roots',
            songIds: ['alpha', 'beta'],
            createdAt: 1,
            updatedAt: 1,
        }];

        vi.mocked(getFromCache).mockResolvedValue(playlists);
        vi.mocked(getLocalSongs).mockResolvedValue([alphaSong, betaSong]);

        const result = await getLocalPlaylists();

        expect(result.find(playlist => playlist.id === 'playlist')?.songIds).toEqual(['alpha', 'beta']);
        expect(saveToCache).toHaveBeenCalledWith('local_playlists', expect.arrayContaining([
            expect.objectContaining({ isFavorite: true }),
            expect.objectContaining({ id: 'playlist', songIds: ['alpha', 'beta'] }),
        ]), { required: true });
    });

    it('repairs repeated imports from the same root family to the canonical song id', async () => {
        const originalSong = createSong({
            id: 'original',
            filePath: 'Library/Disc 1/Track 01.mp3',
            folderName: 'Library/Disc 1',
            addedAt: 100,
        });
        const duplicatedSong = createSong({
            id: 'duplicate',
            filePath: 'Library (2)/Disc 1/Track 01.mp3',
            folderName: 'Library (2)/Disc 1',
            addedAt: 200,
        });
        const playlists: LocalPlaylist[] = [{
            id: 'playlist',
            name: 'Repeated imports',
            songIds: ['duplicate', 'original', 'duplicate'],
            createdAt: 1,
            updatedAt: 1,
        }];

        vi.mocked(getFromCache).mockResolvedValue(playlists);
        vi.mocked(getLocalSongs).mockResolvedValue([originalSong, duplicatedSong]);

        const result = await getLocalPlaylists();

        expect(result.find(playlist => playlist.id === 'playlist')?.songIds).toEqual(['original']);
        expect(saveToCache).toHaveBeenCalledWith('local_playlists', expect.arrayContaining([
            expect.objectContaining({ id: 'playlist', songIds: ['original'] }),
        ]), { required: true });
    });

    it('favorites and unfavorites a repeated import through the canonical song id', async () => {
        const originalSong = createSong({
            id: 'original',
            filePath: 'Library/Disc 1/Track 01.mp3',
            folderName: 'Library/Disc 1',
            addedAt: 100,
        });
        const duplicatedSong = createSong({
            id: 'duplicate',
            filePath: 'Library (2)/Disc 1/Track 01.mp3',
            folderName: 'Library (2)/Disc 1',
            addedAt: 200,
        });
        const cacheState = new Map<string, unknown>([['local_playlists', [{
            id: 'favorite',
            name: 'Liked Songs',
            songIds: [],
            createdAt: 1,
            updatedAt: 1,
            isFavorite: true,
        }]]]);
        vi.mocked(getFromCache).mockImplementation(async key => (cacheState.get(key) ?? null) as never);
        vi.mocked(saveToCache).mockImplementation(async (key, data) => { cacheState.set(key, data); });
        vi.mocked(getLocalSongs).mockResolvedValue([originalSong, duplicatedSong]);

        // 播放中的是第二次导入的副本，但歌单里只会留下 canonical 那一份的 id。
        await setLocalSongFavorite(duplicatedSong, true);
        const afterFavorite = await getLocalPlaylists();
        expect(afterFavorite.find(playlist => playlist.isFavorite)?.songIds).toEqual(['original']);

        await setLocalSongFavorite(duplicatedSong, false);
        const afterUnfavorite = await getLocalPlaylists();
        expect(afterUnfavorite.find(playlist => playlist.isFavorite)?.songIds).toEqual([]);
    });

    it('indexes only the repeated imports that resolve to another song id', () => {
        const originalSong = createSong({
            id: 'original',
            filePath: 'Library/Disc 1/Track 01.mp3',
            folderName: 'Library/Disc 1',
            addedAt: 100,
        });
        const duplicatedSong = createSong({
            id: 'duplicate',
            filePath: 'Library (2)/Disc 1/Track 01.mp3',
            folderName: 'Library (2)/Disc 1',
            addedAt: 200,
        });
        const soleSong = createSong({
            id: 'sole',
            filePath: 'Other/Track 09.mp3',
            folderName: 'Other',
        });

        const index = buildCanonicalLocalSongIdIndex([originalSong, duplicatedSong, soleSong]);

        expect(index.get('duplicate')).toBe('original');
        expect(index.has('original')).toBe(false);
        expect(index.has('sole')).toBe(false);
    });
});

describe('mixed Folia playlists', () => {
    it('saves different providers with the same id, preserves order and removes only the chosen source', async () => {
        let stored: unknown = [];
        vi.mocked(getFromCache).mockImplementation(async () => stored as never);
        vi.mocked(getLocalSongs).mockResolvedValue([]);
        vi.mocked(saveToCache).mockImplementation(async (_key, value) => { stored = structuredClone(value); });
        const song: SongResult = {
            id: '42', name: 'NetEase', artists: [], album: { id: 1, name: '' }, durationMs: 120000,
            sourceRef: { kind: 'online', providerId: 'netease', mediaId: '42', providerData: { alias: 'demo', token: 'fixture' } },
        };
        const other: SongResult = {
            ...song, name: 'Spotify', sourceRef: { kind: 'online', providerId: 'spotify', mediaId: '42' },
        };
        const third: SongResult = { ...other, id: '43', name: 'Other', sourceRef: { ...other.sourceRef!, mediaId: '43' } };
        const playlist = await createLocalPlaylist('Road trip', [], [song]);
        await Promise.all([
            addFoliaSongsToPlaylist(playlist.id, [other]),
            addFoliaSongsToPlaylist(playlist.id, [third]),
        ]);

        const saved = (await getLocalPlaylists()).find(value => value.id === playlist.id);
        expect(orderFoliaTracks([], saved?.remoteTracks, saved?.trackOrder).map(value => value.name))
            .toEqual(['NetEase', 'Spotify', 'Other']);
        expect(saved?.remoteTracks?.[0].sourceRef).toMatchObject({ providerData: { alias: 'demo' } });
        expect(JSON.stringify(saved)).not.toContain('fixture');

        await removeSongsFromLocalPlaylist(playlist.id, ['online:netease:42']);
        const updated = (await getLocalPlaylists()).find(value => value.id === playlist.id);
        expect(updated?.remoteTracks?.map(value => value.name)).toEqual(['Spotify', 'Other']);
    });
});
