import type { LocalPlaylist, LocalSong, SongResult } from '../types';
import type { JsonValue } from '../types/onlineMusic';
import type { FoliaPlaylistOrigin } from '../types/foliaPlaylist';
import type { NavidromeSong } from '../types/navidrome';
import { createSafeObjectUrl } from '../utils/blobGuards';
import { sanitizeDownloadFileName } from '../utils/downloadFileName';
import { createLocalPlaylist } from './localPlaylistService';
import { getPlaybackSongKey } from '../utils/appPlaybackGuards';
import { navidromePlaylistSnapshot, onlinePlaylistSnapshot } from './foliaPlaylistTracks';
import { saveFileWithSystemPicker } from '../platform/nativeFileSave';

// src/services/localPlaylistFileService.ts
// Parses, matches, imports, and exports portable M3U playlists for the indexed local library.

export interface ParsedM3uPlaylist {
    name?: string;
    paths: string[];
}

export interface LocalPlaylistImportResult {
    playlist: LocalPlaylist | null;
    matchedSongIds: string[];
    onlineCount?: number;
    unmatchedPaths: string[];
    ambiguousPaths: string[];
}

const M3U_COMMENT_PREFIX = '#';
const M3U_PLAYLIST_NAME_PREFIX = '#PLAYLIST:';
const MAX_FOLIA_PLAYLIST_BYTES = 32 * 1024 * 1024;
const MAX_FOLIA_PLAYLIST_TRACKS = 20_000;

const sanitizeM3uText = (value: string): string => value.replace(/[\r\n]+/g, ' ').trim();

const stripWrappingQuotes = (value: string): string => {
    const trimmed = value.trim();
    if (trimmed.length >= 2 && (
        (trimmed.startsWith('"') && trimmed.endsWith('"'))
        || (trimmed.startsWith("'") && trimmed.endsWith("'"))
    )) {
        return trimmed.slice(1, -1).trim();
    }
    return trimmed;
};

const decodePath = (value: string): string => {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
};

// Converts file URLs, Windows paths, and relative paths into one slash-separated comparison form.
export const normalizeM3uPath = (rawPath: string): string | null => {
    let path = stripWrappingQuotes(rawPath).replace(/^\uFEFF/, '');
    if (!path) return null;

    if (/^file:\/\//i.test(path)) {
        try {
            path = new URL(path).pathname;
        } catch {
            path = path.replace(/^file:\/\/+?/i, '');
        }
    } else if (/^[a-z][a-z\d+.-]*:\/\//i.test(path)) {
        return null;
    }

    path = decodePath(path).replace(/\\/g, '/').replace(/^\/[a-z]:\//i, '').replace(/^[a-z]:\//i, '');
    const segments: string[] = [];
    path.split('/').forEach(segment => {
        const trimmed = segment.trim();
        if (!trimmed || trimmed === '.') return;
        if (trimmed === '..') {
            segments.pop();
            return;
        }
        segments.push(trimmed);
    });

    return segments.length > 0 ? segments.join('/') : null;
};

export const parseM3uPlaylist = (text: string): ParsedM3uPlaylist => {
    let name: string | undefined;
    const paths: string[] = [];

    text.replace(/^\uFEFF/, '').split(/\r?\n/).forEach(rawLine => {
        const line = rawLine.trim();
        if (!line) return;
        if (line.toUpperCase().startsWith(M3U_PLAYLIST_NAME_PREFIX)) {
            const candidate = line.slice(M3U_PLAYLIST_NAME_PREFIX.length).trim();
            if (candidate) name = candidate;
            return;
        }
        if (!line.startsWith(M3U_COMMENT_PREFIX)) {
            paths.push(line);
        }
    });

    return { name, paths };
};

const getPathWithoutImportedRoot = (path: string): string => {
    const separatorIndex = path.indexOf('/');
    return separatorIndex >= 0 ? path.slice(separatorIndex + 1) : path;
};

const addCandidate = (map: Map<string, LocalSong[]>, path: string, song: LocalSong): void => {
    const key = path.toLocaleLowerCase();
    const current = map.get(key) || [];
    if (!current.some(candidate => candidate.id === song.id)) {
        map.set(key, [...current, song]);
    }
};

export const matchM3uPathsToLocalSongs = (
    paths: string[],
    localSongs: LocalSong[],
): Omit<LocalPlaylistImportResult, 'playlist'> => {
    const exactCandidates = new Map<string, LocalSong[]>();
    const normalizedSongs = localSongs.flatMap(song => {
        const fullPath = normalizeM3uPath(song.filePath);
        if (!fullPath) return [];
        const relativePath = getPathWithoutImportedRoot(fullPath);
        addCandidate(exactCandidates, fullPath, song);
        addCandidate(exactCandidates, relativePath, song);
        addCandidate(exactCandidates, fullPath.split('/').pop() || fullPath, song);
        return [{ song, fullPath, relativePath }];
    });
    const matchedSongIds: string[] = [];
    const matchedSongIdSet = new Set<string>();
    const unmatchedPaths: string[] = [];
    const ambiguousPaths: string[] = [];

    paths.forEach(rawPath => {
        const path = normalizeM3uPath(rawPath);
        if (!path) {
            unmatchedPaths.push(rawPath);
            return;
        }

        let candidates = exactCandidates.get(path.toLocaleLowerCase()) || [];
        if (candidates.length === 0 && path.includes('/')) {
            const foldedPath = path.toLocaleLowerCase();
            candidates = normalizedSongs
                .filter(({ fullPath, relativePath }) => {
                    const foldedFullPath = fullPath.toLocaleLowerCase();
                    const foldedRelativePath = relativePath.toLocaleLowerCase();
                    return foldedFullPath.endsWith(`/${foldedPath}`)
                        || foldedPath.endsWith(`/${foldedFullPath}`)
                        || foldedPath.endsWith(`/${foldedRelativePath}`);
                })
                .map(({ song }) => song);
        }

        const uniqueCandidates = Array.from(new Map(candidates.map(song => [song.id, song])).values());
        if (uniqueCandidates.length === 0) {
            unmatchedPaths.push(rawPath);
            return;
        }
        if (uniqueCandidates.length > 1) {
            ambiguousPaths.push(rawPath);
            return;
        }

        const songId = uniqueCandidates[0].id;
        if (!matchedSongIdSet.has(songId)) {
            matchedSongIdSet.add(songId);
            matchedSongIds.push(songId);
        }
    });

    return { matchedSongIds, unmatchedPaths, ambiguousPaths };
};

const getPlaylistNameFromFile = (fileName: string): string => (
    fileName.replace(/\.m3u8?$/i, '').trim() || 'Imported Playlist'
);

export const importLocalPlaylistFile = async (
    file: File,
    localSongs: LocalSong[],
): Promise<LocalPlaylistImportResult> => {
    if (/\.json$/i.test(file.name)) {
        if (file.size > MAX_FOLIA_PLAYLIST_BYTES) throw new Error('Folia playlist exceeds the supported size');
        return importMixedFoliaPlaylist(await file.text(), localSongs);
    }
    const parsed = parseM3uPlaylist(await file.text());
    const matched = matchM3uPathsToLocalSongs(parsed.paths, localSongs);
    const songsById = new Map(localSongs.map(song => [song.id, song]));
    const matchedSongs = matched.matchedSongIds
        .map(songId => songsById.get(songId))
        .filter((song): song is LocalSong => Boolean(song));
    const playlist = matchedSongs.length > 0
        ? await createLocalPlaylist(parsed.name?.trim() || getPlaylistNameFromFile(file.name), matchedSongs)
        : null;

    return { playlist, ...matched };
};

const recordOf = (value: unknown): Record<string, unknown> | null => (
    value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
);

// Following Major's file contract, keep signed URLs and provider credentials out of portable files.
const privateField = /cookie|token|secret|passw|session|credential|api.?key|auth|bearer|signature|(?:sign|sig)$/i;
const cleanPortableData = (value: unknown, depth = 0): JsonValue | undefined => {
    if (depth > 6) return undefined;
    if (value === null || typeof value === 'boolean') return value;
    if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
    if (typeof value === 'string') return /[:/?#]/.test(value) ? undefined : value.slice(0, 2048);
    if (Array.isArray(value)) return value.slice(0, 256).flatMap(item => {
        const cleaned = cleanPortableData(item, depth + 1);
        return cleaned === undefined ? [] : [cleaned];
    });
    const record = recordOf(value);
    if (!record) return undefined;
    return Object.fromEntries(Object.entries(record).slice(0, 128).flatMap(([key, item]) => {
        if (privateField.test(key) || ['__proto__', 'prototype', 'constructor'].includes(key)) return [];
        const cleaned = cleanPortableData(item, depth + 1);
        return cleaned === undefined ? [] : [[key, cleaned]];
    }));
};

const portableCover = (value: unknown): string | undefined => {
    if (typeof value !== 'string' || value.length > 2048) return undefined;
    try {
        const url = new URL(value);
        const privateHost = /^(localhost|.*\.(local|lan|internal|home\.arpa)|\d+(?:\.\d+){3}|\[.*\])$/i;
        return url.protocol === 'https:' && !url.username && !url.password && !url.port && !privateHost.test(url.hostname)
            ? `${url.origin}${url.pathname}` : undefined;
    } catch { return undefined; }
};

const catalogLabel = (value: unknown): { id: string | number; name: string } | null => {
    const item = recordOf(value);
    if (!item || typeof item.name !== 'string' || (typeof item.id !== 'string' && typeof item.id !== 'number')) return null;
    return { id: typeof item.id === 'string' ? item.id.slice(0, 512) : item.id, name: item.name.slice(0, 512) };
};

const portableId = (value: unknown): string | undefined => {
    const id = typeof value === 'string' ? value : Number.isSafeInteger(value) ? String(value) : '';
    return /^[a-z\d][a-z\d._:+~-]{0,511}$/i.test(id) ? id : undefined;
};

const portableAccountScope = (value: unknown): string | undefined => (
    typeof value === 'string' && /^[a-f\d]{64}$/.test(value) ? value : undefined
);

const portableOrigin = (value: unknown): FoliaPlaylistOrigin | undefined => {
    const origin = recordOf(value);
    if (!origin || typeof origin.sourceId !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(origin.sourceId)) return undefined;
    const collectionId = portableId(origin.collectionId);
    const collectionType = origin.collectionType ?? 'playlist';
    if (!collectionId || (collectionType !== 'playlist' && collectionType !== 'album')) return undefined;
    const accountScope = portableAccountScope(origin.accountScope);
    return {
        sourceId: origin.sourceId, collectionId, collectionType,
        name: typeof origin.name === 'string' ? origin.name.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, 240) : '',
        savedAt: typeof origin.savedAt === 'number' && Number.isFinite(origin.savedAt) ? origin.savedAt : 0,
        ...(accountScope ? { accountScope } : {}),
    };
};

const portableNavidromeTrack = (song: unknown, data: unknown): NavidromeSong | null => {
    const item = recordOf(song);
    const navi = recordOf(data);
    const id = portableId(navi?.id);
    if (!item || typeof item.name !== 'string' || !navi || !id) return null;
    const album = catalogLabel(item.album) ?? { id: '', name: '' };
    const artists = Array.isArray(item.artists) ? item.artists.slice(0, 50).flatMap(artist => catalogLabel(artist) ?? []) : [];
    return {
        id, name: item.name.slice(0, 512), artists, album, isNavidrome: true,
        durationMs: typeof item.durationMs === 'number' && Number.isFinite(item.durationMs) ? Math.max(0, item.durationMs) : 0,
        sourceRef: { kind: 'navidrome', mediaId: id },
        navidromeData: {
            id, streamUrl: '', path: '',
            coverArtId: portableId(navi.coverArtId),
            serverScope: portableAccountScope(navi.serverScope),
            albumId: portableId(navi.albumId) ?? '',
            artistId: portableId(navi.artistId) ?? '',
            suffix: typeof navi.suffix === 'string' && /^[a-z\d]{1,12}$/i.test(navi.suffix) ? navi.suffix : '',
            bitRate: typeof navi.bitRate === 'number' && Number.isFinite(navi.bitRate) ? navi.bitRate : undefined,
        },
    };
};

const portableOnlineTrack = (value: unknown): SongResult | null => {
    const item = recordOf(value);
    const ref = recordOf(item?.sourceRef);
    if (!item || !ref || ref.kind !== 'online' || typeof ref.providerId !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(ref.providerId)
        || typeof ref.mediaId !== 'string' || !ref.mediaId || ref.mediaId.length > 512 || /[\s/?#\\]/.test(ref.mediaId)
        || (typeof item.id !== 'string' && typeof item.id !== 'number') || typeof item.name !== 'string') return null;
    const album = catalogLabel(item.album) ?? { id: '', name: '' };
    const artists = Array.isArray(item.artists) ? item.artists.slice(0, 50).flatMap(artist => catalogLabel(artist) ?? []) : [];
    const data = recordOf(cleanPortableData(ref.providerData)) as Record<string, JsonValue> | null;
    // Some sources expose a public numeric ID separately from the playback ID.
    if (String(item.id) !== ref.mediaId && !Object.values(data ?? {}).some(field => field === item.id || field === String(item.id))) return null;
    return {
        id: item.id, name: item.name.slice(0, 512), artists,
        album: { ...album, coverUrl: portableCover(recordOf(item.album)?.coverUrl) },
        durationMs: typeof item.durationMs === 'number' && Number.isFinite(item.durationMs) ? Math.max(0, item.durationMs) : 0,
        sourceRef: {
            kind: 'online', providerId: ref.providerId, mediaId: ref.mediaId,
            ...(typeof ref.variant === 'string' && /^[a-z0-9._-]{1,64}$/i.test(ref.variant) ? { variant: ref.variant } : {}),
            ...(data ? { providerData: data } : {}),
        },
    };
};

const portableLocalPath = (value: string): string | null => {
    const path = normalizeM3uPath(value);
    // MediaStore and imported-audio ids are assigned by this installation, not by the file.
    return path && !/^Android\/(MediaStore|Imported)\//i.test(path) ? path : null;
};

const createPortableLocalMatcher = (songs: LocalSong[]) => {
    const full = new Map<string, LocalSong[]>();
    const relative = new Map<string, LocalSong[]>();
    const names = new Map<string, LocalSong[]>();
    for (const song of songs) {
        const path = portableLocalPath(song.filePath);
        if (path) {
            addCandidate(full, path, song);
            const suffix = getPathWithoutImportedRoot(path);
            if (suffix.includes('/')) addCandidate(relative, suffix, song);
        }
        addCandidate(names, song.fileName, song);
    }

    return (hint: Record<string, unknown>): LocalSong | 'ambiguous' | undefined => {
        const path = typeof hint.path === 'string' ? portableLocalPath(hint.path) : null;
        const name = typeof hint.fileName === 'string' ? hint.fileName : path?.split('/').pop();
        const size = typeof hint.fileSize === 'number' && hint.fileSize > 0 ? hint.fileSize : undefined;
        const duration = typeof hint.durationMs === 'number' && hint.durationMs > 0 ? hint.durationMs : undefined;
        const evidence = (song: LocalSong): boolean => (
            (size !== undefined && size === song.fileSize)
            || (duration !== undefined && Math.abs(duration - song.duration) <= 1500)
        );
        const suffix = path ? getPathWithoutImportedRoot(path) : undefined;
        const pathMatches = [
            path && path.includes('/') ? full.get(path.toLocaleLowerCase()) : undefined,
            suffix?.includes('/') ? relative.get(suffix.toLocaleLowerCase()) : undefined,
        ];
        for (const matches of pathMatches) {
            if (matches?.length === 1 && (size === undefined || duration === undefined || evidence(matches[0]))) return matches[0];
        }
        const fileMatches = name ? names.get(name.toLocaleLowerCase())?.filter(evidence) ?? [] : [];
        if (fileMatches.length === 1) return fileMatches[0];
        if (fileMatches.length > 1 || pathMatches.some(matches => matches && matches.length > 1)) return 'ambiguous';
        return undefined;
    };
};

export const importMixedFoliaPlaylist = async (text: string, localSongs: LocalSong[]): Promise<LocalPlaylistImportResult> => {
    const file = recordOf(JSON.parse(text.replace(/^\uFEFF/, '')));
    const list = recordOf(file?.playlist);
    if (file?.format !== 'folia-playlist' || file.version !== 1 || typeof list?.name !== 'string' || !Array.isArray(list.entries)) {
        throw new Error('Invalid Folia playlist');
    }
    if (list.entries.length > MAX_FOLIA_PLAYLIST_TRACKS) throw new Error('Folia playlist exceeds the supported track count');
    const unmatchedPaths: string[] = [];
    const ambiguousPaths: string[] = [];
    const matchedSongIds = new Set<string>();
    const tracks = new Map<string, SongResult>();
    const originTrackKeys = new Set<string>();
    const matchLocal = createPortableLocalMatcher(localSongs);
    for (const value of list.entries) {
        const entry = recordOf(value);
        const local = recordOf(entry?.local);
        if (entry?.source === 'local' && local) {
            const label = (typeof local.fileName === 'string' ? local.fileName
                : typeof local.path === 'string' ? local.path : 'Local track').slice(0, 512);
            const known = matchLocal(local);
            if (known === 'ambiguous') ambiguousPaths.push(label);
            else if (!known) unmatchedPaths.push(label);
            else {
                const { id } = known;
                matchedSongIds.add(id);
                tracks.set(`local:${id}`, { id, name: known.title, artists: [], album: { id: '', name: '' }, durationMs: known.duration, sourceRef: { kind: 'local', mediaId: id } });
            }
            continue;
        }
        const track = entry?.source === 'online' ? portableOnlineTrack(entry.song)
            : entry?.source === 'navidrome' ? portableNavidromeTrack(entry.song, entry.navidrome) : null;
        if (track) {
            const key = getPlaybackSongKey(track);
            tracks.set(key, track);
            if (entry?.fromOrigin === true) originTrackKeys.add(key);
        }
        else unmatchedPaths.push('Unsupported playlist entry');
    }
    const origin = portableOrigin(list.origin);
    const playlist = tracks.size || origin
        ? await createLocalPlaylist(
            list.name.trim().slice(0, 240) || 'Imported Playlist', [], [...tracks.values()],
            origin ? { ...origin, fromFile: true, trackKeys: [...originTrackKeys] } : undefined,
        )
        : null;
    return { playlist, matchedSongIds: [...matchedSongIds], onlineCount: tracks.size - matchedSongIds.size, unmatchedPaths, ambiguousPaths };
};

const getExportPath = (song: LocalSong, sharedRoot: string | null): string => {
    const path = normalizeM3uPath(song.filePath) || song.filePath.replace(/\\/g, '/');
    return sharedRoot && path.startsWith(`${sharedRoot}/`)
        ? path.slice(sharedRoot.length + 1)
        : path;
};

export const serializeLocalPlaylistToM3u8 = (
    playlist: LocalPlaylist,
    localSongs: LocalSong[],
): string => {
    const songsById = new Map(localSongs.map(song => [song.id, song]));
    const songs = playlist.songIds
        .map(songId => songsById.get(songId))
        .filter((song): song is LocalSong => Boolean(song));
    const roots = new Set(songs.map(song => normalizeM3uPath(song.filePath)?.split('/')[0]).filter(Boolean));
    const sharedRoot = roots.size === 1 ? Array.from(roots)[0] || null : null;
    const lines = ['#EXTM3U', `#PLAYLIST:${sanitizeM3uText(playlist.name)}`];

    songs.forEach(song => {
        const onlineArtists = song.onlineMetadata?.artists.map(artist => artist.name).filter(Boolean) || [];
        const artists = onlineArtists.length > 0 ? onlineArtists : song.importedMetadata.artistNames;
        const displayName = sanitizeM3uText([artists.join(', '), song.title].filter(Boolean).join(' - '));
        lines.push(`#EXTINF:${Math.max(0, Math.round(song.duration / 1000))},${displayName}`);
        lines.push(getExportPath(song, sharedRoot));
    });

    return `${lines.join('\r\n')}\r\n`;
};

/** Use Major's JSON format for mixed lists, because M3U8 cannot represent their online references. */
export const serializeMixedFoliaPlaylist = (playlist: LocalPlaylist, localSongs: LocalSong[]): string => {
    const entries = new Map<string, object>();
    const localIds = new Set(playlist.songIds);
    for (const song of localSongs) {
        if (!localIds.has(song.id)) continue;
        entries.set(`local:${song.id}`, {
            source: 'local', addedAt: song.addedAt,
            song: { name: song.title, artists: song.importedMetadata.artistNames.map(name => ({ id: 0, name })), album: { id: 0, name: song.importedMetadata.albumName }, durationMs: song.duration },
            local: { path: portableLocalPath(song.filePath) ?? undefined, fileName: song.fileName, fileSize: song.fileSize, durationMs: song.duration },
        });
    }
    for (const song of playlist.remoteTracks ?? []) {
        const navi = navidromePlaylistSnapshot(song);
        if (navi) {
            const portable = portableNavidromeTrack(navi, navi.navidromeData);
            if (!portable) throw new Error('A Navidrome track cannot be represented in a portable Folia playlist');
            const { id, coverArtId, serverScope, albumId, artistId, suffix, bitRate } = portable.navidromeData;
            entries.set(getPlaybackSongKey(song), {
                source: 'navidrome', addedAt: playlist.updatedAt,
                song: { name: portable.name, artists: portable.artists, album: portable.album, durationMs: portable.durationMs },
                navidrome: { id, coverArtId, serverScope, albumId, artistId, suffix, bitRate },
            });
            continue;
        }
        const portable = portableOnlineTrack(onlinePlaylistSnapshot(song));
        if (!portable) throw new Error('An online track cannot be represented in a portable Folia playlist');
        entries.set(getPlaybackSongKey(song), { source: 'online', addedAt: playlist.updatedAt, song: portable });
    }
    const order = new Set([...(playlist.trackOrder ?? []), ...entries.keys()]);
    const origin = portableOrigin(playlist.origin);
    const originTrackKeys = new Set(origin ? playlist.origin?.trackKeys : []);
    if (entries.size > MAX_FOLIA_PLAYLIST_TRACKS) throw new Error('Folia playlist exceeds the supported track count');
    const text = JSON.stringify({
        format: 'folia-playlist', version: 1, exportedAt: Date.now(),
        playlist: {
            name: playlist.name, createdAt: playlist.createdAt, origin,
            entries: [...order].flatMap(key => {
                const entry = entries.get(key);
                return entry ? [{ ...entry, ...(originTrackKeys.has(key) ? { fromOrigin: true } : {}) }] : [];
            }),
        },
    });
    if (new Blob([text]).size > MAX_FOLIA_PLAYLIST_BYTES) throw new Error('Folia playlist exceeds the supported size');
    return text;
};

export const downloadLocalPlaylist = async (playlist: LocalPlaylist, localSongs: LocalSong[]): Promise<'saved' | 'cancelled'> => {
    const mixed = Boolean(playlist.remoteTracks?.length || playlist.origin);
    const content = mixed ? serializeMixedFoliaPlaylist(playlist, localSongs) : serializeLocalPlaylistToM3u8(playlist, localSongs);
    const mimeType = mixed ? 'application/json' : 'application/vnd.apple.mpegurl';
    const fileName = `${sanitizeDownloadFileName(playlist.name, 'playlist')}.${mixed ? 'folia-playlist.json' : 'm3u8'}`;
    const nativeSave = await saveFileWithSystemPicker({ fileName, mimeType, content });
    if (nativeSave !== 'unavailable') return nativeSave;
    const blob = new Blob([content], { type: `${mimeType};charset=utf-8` });
    const url = createSafeObjectUrl(blob);
    if (!url) throw new Error('Failed to create playlist download');

    const link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
    return 'saved';
};
