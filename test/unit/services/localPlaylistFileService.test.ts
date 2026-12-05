import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalPlaylist, LocalSong } from '@/types';
import type { NavidromeSong } from '@/types/navidrome';
import { createLocalPlaylist } from '@/services/localPlaylistService';
import { saveFileWithSystemPicker } from '@/platform/nativeFileSave';
import {
    downloadLocalPlaylist,
    importLocalPlaylistFile,
    matchM3uPathsToLocalSongs,
    normalizeM3uPath,
    parseM3uPlaylist,
    serializeLocalPlaylistToM3u8,
    serializeMixedFoliaPlaylist,
} from '@/services/localPlaylistFileService';

// test/unit/services/localPlaylistFileService.test.ts
// Covers portable M3U parsing, path matching, import reporting, and relative-path export.

vi.mock('@/platform/nativeFileSave', () => ({ saveFileWithSystemPicker: vi.fn() }));

vi.mock('@/services/localPlaylistService', () => ({
    createLocalPlaylist: vi.fn(),
}));

const createSong = (id: string, filePath: string, patch: Partial<LocalSong> = {}): LocalSong => ({
    id,
    fileName: filePath.split('/').pop() || 'song.mp3',
    filePath,
    duration: 215000,
    fileSize: 100,
    mimeType: 'audio/mpeg',
    addedAt: 1,
    title: patch.title || id,
    titleOrigin: 'import',
    importedMetadata: {
        title: patch.title || id,
        titleSource: 'filename',
        artistNames: ['Artist'],
    },
    folderName: filePath.split('/').slice(0, -1).join('/'),
    ...patch,
});

describe('localPlaylistFileService', () => {
    beforeEach(() => {
        vi.mocked(createLocalPlaylist).mockReset();
    });

    it('parses playlist metadata while keeping only media paths', () => {
        expect(parseM3uPlaylist('\uFEFF#EXTM3U\r\n#PLAYLIST:精选\r\n#EXTINF:1,A - B\r\nAlbum\\Song.mp3\r\n')).toEqual({
            name: '精选',
            paths: ['Album\\Song.mp3'],
        });
    });

    it('normalizes Windows and file URL paths', () => {
        expect(normalizeM3uPath('D:\\Music\\Album\\Song.mp3')).toBe('Music/Album/Song.mp3');
        expect(normalizeM3uPath('file:///D:/Music/Album/Song%201.mp3')).toBe('Music/Album/Song 1.mp3');
        expect(normalizeM3uPath('https://example.com/song.mp3')).toBeNull();
    });

    it('matches root-relative and absolute suffix paths without guessing ambiguous tracks', () => {
        const songs = [
            createSong('one', 'Library/Album/Song.mp3'),
            createSong('two', 'Other/Album/Song.mp3'),
            createSong('three', 'Library/Album/Unique.mp3'),
        ];
        const result = matchM3uPathsToLocalSongs([
            'Library/Album/Song.mp3',
            'D:\\Music\\Library\\Album\\Unique.mp3',
            'Album/Song.mp3',
            'Missing.mp3',
        ], songs);

        expect(result.matchedSongIds).toEqual(['one', 'three']);
        expect(result.ambiguousPaths).toEqual(['Album/Song.mp3']);
        expect(result.unmatchedPaths).toEqual(['Missing.mp3']);
    });

    it('matches a filename-only entry only when it has one candidate', () => {
        const result = matchM3uPathsToLocalSongs([
            'Unique.mp3',
            'Song.mp3',
        ], [
            createSong('one', 'Library/Album/Song.mp3'),
            createSong('two', 'Other/Album/Song.mp3'),
            createSong('three', 'Library/Album/Unique.mp3'),
        ]);

        expect(result.matchedSongIds).toEqual(['three']);
        expect(result.ambiguousPaths).toEqual(['Song.mp3']);
    });

    it('imports matched tracks in playlist order and reports skipped paths', async () => {
        const songs = [
            createSong('one', 'Library/A.mp3'),
            createSong('two', 'Library/B.mp3'),
        ];
        const created: LocalPlaylist = {
            id: 'playlist',
            name: 'Road Trip',
            songIds: ['two', 'one'],
            createdAt: 1,
            updatedAt: 1,
        };
        vi.mocked(createLocalPlaylist).mockResolvedValue(created);

        const result = await importLocalPlaylistFile(
            new File(['#EXTM3U\n#PLAYLIST:Road Trip\nB.mp3\nMissing.mp3\nA.mp3\n'], 'fallback.m3u8'),
            songs,
        );

        expect(createLocalPlaylist).toHaveBeenCalledWith('Road Trip', [songs[1], songs[0]]);
        expect(result.playlist).toBe(created);
        expect(result.unmatchedPaths).toEqual(['Missing.mp3']);
    });

    it('exports paths relative to a shared imported root', () => {
        const songs = [
            createSong('one', 'Library/Album/01.mp3', { title: 'First' }),
            createSong('two', 'Library/Album/02.mp3', { title: 'Second' }),
        ];
        const playlist: LocalPlaylist = {
            id: 'playlist',
            name: '精选',
            songIds: ['two', 'one'],
            createdAt: 1,
            updatedAt: 1,
        };

        const output = serializeLocalPlaylistToM3u8(playlist, songs);

        expect(output).toContain('#PLAYLIST:精选\r\n');
        expect(output).toContain('#EXTINF:215,Artist - Second\r\nAlbum/02.mp3\r\n');
        expect(output.indexOf('Album/02.mp3')).toBeLessThan(output.indexOf('Album/01.mp3'));
        expect(output).not.toContain('Library/Album');
    });

    it('keeps imported root names when a playlist spans multiple roots', () => {
        const songs = [
            createSong('one', 'LibraryA/Album/01.mp3'),
            createSong('two', 'LibraryB/Album/02.mp3'),
        ];
        const playlist: LocalPlaylist = {
            id: 'playlist',
            name: 'Mixed roots',
            songIds: ['one', 'two'],
            createdAt: 1,
            updatedAt: 1,
        };

        const output = serializeLocalPlaylistToM3u8(playlist, songs);

        expect(output).toContain('LibraryA/Album/01.mp3');
        expect(output).toContain('LibraryB/Album/02.mp3');
    });
});

it('round trips a QQ track with separate public and playback IDs and strips portable credentials', async () => {
    const local = createSong('local-track', 'Music/Album/local.mp3');
    const remote = {
        id: 123, name: 'QQ track', artists: [], durationMs: 200000,
        album: { id: 4, name: 'Online', coverUrl: 'https://covers.example.org/a.jpg?token=fixture' },
        sourceRef: { kind: 'online' as const, providerId: 'qq', mediaId: 'QQMID', providerData: { songId: 123, freeSign: 'fixture' } },
    };
    const playlist = {
        id: 'list', name: 'My songs', songIds: [local.id], createdAt: 1, updatedAt: 2,
        remoteTracks: [remote], trackOrder: ['online:qq:QQMID', 'local:local-track'],
    };
    const serialized = serializeMixedFoliaPlaylist(playlist, [local]);
    expect(serialized).not.toContain('fixture');
    const imported = await importLocalPlaylistFile(new File([serialized], 'mixed.folia-playlist.json'), [local]);
    expect(imported.matchedSongIds).toEqual([local.id]);
    expect(imported.onlineCount).toBe(1);
    expect(createLocalPlaylist).toHaveBeenLastCalledWith('My songs', [], [
        expect.objectContaining({ id: 123, sourceRef: { kind: 'online', providerId: 'qq', mediaId: 'QQMID', providerData: { songId: 123 } } }),
        expect.objectContaining({ sourceRef: { kind: 'local', mediaId: local.id } }),
    ], undefined);
});

it('round trips a Navidrome entry and its collection origin without credentials or imported trust', async () => {
    const accountScope = 'a'.repeat(64);
    const navi: NavidromeSong = {
        id: 'song-a', name: 'Private music', artists: [], durationMs: 200000,
        album: { id: 'album', name: 'Album', coverUrl: 'https://music.example.org/?token=cover-secret' },
        isNavidrome: true,
        sourceRef: { kind: 'navidrome', mediaId: 'song-a' },
        navidromeData: {
            id: 'song-a', coverArtId: 'al-art', serverScope: accountScope, streamUrl: 'https://music.example.org/?token=stream-secret',
            artistId: 'artist', albumId: 'album', path: '/private/music', suffix: 'flac',
        },
    };
    const playlist: LocalPlaylist = {
        id: 'list', name: 'Mixed', songIds: [], createdAt: 1, updatedAt: 2, remoteTracks: [navi],
        origin: {
            sourceId: 'navidrome', collectionId: 'saved', collectionType: 'playlist', name: 'Saved',
            savedAt: 2, confirmedAt: 3, accountScope, collectionData: { token: 'origin-secret' },
            trackKeys: ['navidrome:song-a'],
        },
    };
    const serialized = serializeMixedFoliaPlaylist(playlist, []);
    expect(serialized).not.toMatch(/secret|confirmedAt|\/private\/music|music\.example\.org/);
    const file = new File([serialized], 'mixed.folia-playlist.json');
    const result = await importLocalPlaylistFile(file, []);
    expect(result.onlineCount).toBe(1);
    expect(createLocalPlaylist).toHaveBeenLastCalledWith('Mixed', [], [
        expect.objectContaining({
            sourceRef: { kind: 'navidrome', mediaId: 'song-a' },
            navidromeData: expect.objectContaining({ id: 'song-a', streamUrl: '', coverArtId: 'al-art', serverScope: accountScope }),
        }),
    ], {
        sourceId: 'navidrome', collectionId: 'saved', collectionType: 'playlist', name: 'Saved',
        savedAt: 2, fromFile: true, accountScope, trackKeys: ['navidrome:song-a'],
    });
});

it('uses the Android file picker and preserves cancellation', async () => {
    const playlist = { id: 'list', name: 'Folia', songIds: [], createdAt: 1, updatedAt: 2 };
    vi.mocked(saveFileWithSystemPicker).mockResolvedValueOnce('cancelled');
    expect(await downloadLocalPlaylist(playlist, [])).toBe('cancelled');
    expect(saveFileWithSystemPicker).toHaveBeenLastCalledWith({
        fileName: 'Folia.m3u8', mimeType: 'application/vnd.apple.mpegurl', content: expect.stringContaining('#EXTM3U'),
    });
});

it('matches a saved playlist across devices where MediaStore assigned different IDs', async () => {
    const original = createSong('old', 'Android/MediaStore/123', { fileName: 'audio.mp3', fileSize: 98760, duration: 123000 });
    const newDevice = { ...original, id: 'new', filePath: 'Android/MediaStore/456' };
    const reusedId = { ...original, id: 'other', fileName: 'unrelated.mp3' };
    const playlist = { id: 'list', name: 'Folia', songIds: [original.id], createdAt: 1, updatedAt: 2 };
    const file = new File([serializeMixedFoliaPlaylist(playlist, [original])], 'local.folia-playlist.json');
    const result = await importLocalPlaylistFile(file, [newDevice, reusedId]);
    expect(result.matchedSongIds).toEqual(['new']);
});
