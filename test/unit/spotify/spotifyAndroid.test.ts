import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Runtime from '@/platform/runtime';
import { OnlineProviderError } from '@/types/onlineMusic';
import { getSpotifyAndroidLyrics } from '@/services/onlineMusic/spotify/spotifyAndroidLyrics';
import { resetSpotifyConnectPlayback, spotifyConnectPlayback } from '@/services/onlineMusic/spotify/spotifyConnectPlayback';
import { runSpotifyInPage } from '@/services/onlineMusic/spotify/spotifyInPageRuntime';
import { normalizeSpotifySong } from '@/services/onlineMusic/spotify/spotifyNormalize';

// Exercises the Android provider against the public catalog, player and lyrics response shapes.

const { http, signIn, refresh, loadSession, saveSession, clearSession, nativeAvailable, androidShell } = vi.hoisted(() => ({
    http: vi.fn<(url: string, options?: RequestInit) => Promise<Response>>(),
    signIn: vi.fn(),
    refresh: vi.fn(),
    loadSession: vi.fn(),
    saveSession: vi.fn(),
    clearSession: vi.fn(),
    nativeAvailable: vi.fn(),
    androidShell: vi.fn(),
}));

vi.mock('@/services/nativeHttpFetch', () => ({ createNativeFetch: () => http }));
vi.mock('@/platform/runtime', async importOriginal => ({
    ...await importOriginal<typeof Runtime>(),
    isAndroidAppShell: androidShell,
}));
vi.mock('@/services/onlineMusic/spotify/spotifyNative', () => ({
    isSpotifyNativeAvailable: nativeAvailable,
    requestSpotifyNativeSignIn: signIn,
    refreshSpotifyNativeSession: refresh,
    loadSpotifyNativeSession: loadSession,
    saveSpotifyNativeSession: saveSession,
    clearSpotifyNativeSession: clearSession,
}));

const clientId = 'a'.repeat(32);
const mediaId = 's'.repeat(22);
const uri = `spotify:track:${mediaId}`;
const song = normalizeSpotifySong({
    __typename: 'Track', uri, name: 'A track',
    artists: { items: [{ uri: `spotify:artist:${'t'.repeat(22)}`, profile: { name: 'An artist' } }] },
    duration: { totalMilliseconds: 181000 },
});

const signInWith = async (expiresInMs = 3_600_000) => {
    signIn.mockResolvedValueOnce({ ok: true, session: { accessToken: 'test-access', refreshToken: 'test-refresh', expiresInMs } });
    await runSpotifyInPage('login_start', { clientId });
};

const playerStatus = (progress: number, playing = true, deviceId: string | null = 'phone', mediaUri = uri) => Response.json({
    device: { id: deviceId, supports_volume: true }, item: { uri: mediaUri, duration_ms: 181000 },
    progress_ms: progress, is_playing: playing,
});

const anotherTrack = (letter: string) => {
    const id = letter.repeat(22);
    return {
        song: { ...song, id, sourceRef: { kind: 'online' as const, providerId: 'spotify' as const, mediaId: id } },
        uri: `spotify:track:${id}`,
    };
};

const playerUrl = 'https://api.spotify.com/v1/me/player';
const transferred = { method: 'PUT', body: JSON.stringify({ device_ids: ['phone'], play: false }) };
const waitForTransfer = async (callCount: number) => {
    await vi.waitFor(() => expect(http).toHaveBeenCalledTimes(callCount));
    expect(http).toHaveBeenLastCalledWith(playerUrl, expect.objectContaining(transferred));
    await vi.advanceTimersByTimeAsync(650);
};

describe('Spotify on Android', () => {
    beforeEach(() => {
        http.mockReset();
        signIn.mockReset();
        refresh.mockReset();
        loadSession.mockReset().mockResolvedValue(null);
        saveSession.mockReset().mockResolvedValue(undefined);
        clearSession.mockReset().mockResolvedValue(undefined);
        nativeAvailable.mockReset().mockReturnValue(true);
        androidShell.mockReset().mockReturnValue(false);
        resetSpotifyConnectPlayback();
        vi.useFakeTimers();
        vi.setSystemTime(0);
    });

    afterEach(async () => {
        await runSpotifyInPage('logout');
        vi.useRealTimers();
    });

    it('uses the supplied app and public search limit', async () => {
        await expect(runSpotifyInPage('login_start', { clientId: 'bad' })).rejects.toMatchObject({ code: 'invalid-response' });
        await signInWith();
        expect(signIn).toHaveBeenCalledExactlyOnceWith(clientId, undefined);
        expect(saveSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ clientId, refreshToken: 'test-refresh' }));
        http.mockResolvedValueOnce(Response.json({ tracks: { items: [] } }));
        await runSpotifyInPage('query', { name: 'searchTracks', variables: { limit: 50, offset: 10, searchTerm: 'A track' } });
        expect(http).toHaveBeenCalledWith('https://api.spotify.com/v1/search?q=A%20track&type=track&limit=10&offset=10', expect.any(Object));
    });

    it('discards a sign-in result if the account form was closed while authorizing', async () => {
        const request = new AbortController();
        signIn.mockImplementationOnce(async () => {
            request.abort();
            return { ok: true, session: { accessToken: 'late', refreshToken: 'late-test', expiresInMs: 3600000 } };
        });
        await expect(runSpotifyInPage('login_start', { clientId, signal: request.signal })).rejects.toMatchObject({ code: 'auth-required' });
        expect(await runSpotifyInPage('login_status')).toBeNull();
        expect(saveSession).not.toHaveBeenCalled();
    });

    it('preserves the order and unknown values of saved-track lookups over the 40-URI limit', async () => {
        await signInWith();
        const uris = Array.from({ length: 42 }, (_, index) => `spotify:track:${String(index).padStart(22, 'a')}`);
        http.mockResolvedValueOnce(Response.json(Array.from({ length: 40 }, () => true)))
            .mockResolvedValueOnce(Response.json([false]));
        const answer = await runSpotifyInPage('query', { name: 'areEntitiesInLibrary', variables: { uris } });
        expect(answer).toMatchObject({ lookup: [...uris.slice(0, 40).map(() => ({ data: { saved: true } })), { data: { saved: false } }, { data: { saved: undefined } }] });
        expect(http).toHaveBeenCalledTimes(2);
    });

    it('refreshes once for concurrent calls and keeps the app ID paired with the token', async () => {
        await signInWith(1000);
        refresh.mockResolvedValueOnce({ ok: true, session: { accessToken: 'renewed', refreshToken: 'renewed-test', expiresInMs: 3600000 } });
        http.mockImplementation(async () => Response.json({ items: [] }));
        await Promise.all([runSpotifyInPage('library'), runSpotifyInPage('library')]);
        expect(refresh).toHaveBeenCalledExactlyOnceWith(clientId, 'test-refresh');
        expect(saveSession).toHaveBeenLastCalledWith(expect.objectContaining({ clientId, refreshToken: 'renewed-test' }));
        expect(http).toHaveBeenCalledTimes(2);
    });

    it('restores and renews a saved login after reopening the app without asking for OAuth', async () => {
        vi.resetModules();
        const reopened = (await import('@/services/onlineMusic/spotify/spotifyInPageRuntime')).runSpotifyInPage;
        loadSession.mockResolvedValueOnce({ clientId, refreshToken: 'saved-refresh' });
        refresh.mockResolvedValueOnce({ ok: true, session: { accessToken: 'renewed', refreshToken: 'rotated', expiresInMs: 3600000 } });
        http.mockResolvedValueOnce(Response.json({ id: 'listener', display_name: 'Listener' }));
        try {
            await expect(reopened('login_status')).resolves.toMatchObject({ id: 'listener', nickname: 'Listener' });
            expect(refresh).toHaveBeenCalledExactlyOnceWith(clientId, 'saved-refresh');
            expect(saveSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ clientId, refreshToken: 'rotated' }));
            expect(signIn).not.toHaveBeenCalled();
        } finally {
            await reopened('logout');
        }
        expect(clearSession).toHaveBeenCalledTimes(1);
        await expect(reopened('login_status')).resolves.toBeNull();
    });

    it('waits for the Android bridge on startup before trying to restore the account', async () => {
        vi.resetModules();
        androidShell.mockReturnValue(true);
        nativeAvailable.mockReturnValue(false);
        const transport = await import('@/services/onlineMusic/spotify/spotifyTransport');
        const { spotifyProvider } = await import('@/services/onlineMusic/spotify/spotifyProvider');
        loadSession.mockResolvedValueOnce({ clientId, refreshToken: 'saved-refresh' });
        refresh.mockResolvedValueOnce({ ok: true, session: { accessToken: 'renewed', refreshToken: 'saved-refresh', expiresInMs: 3600000 } });
        http.mockResolvedValueOnce(Response.json({ id: 'listener', display_name: 'Listener' }));
        expect(transport.getSpotifyTransportAvailability()).toMatchObject({ configured: true });
        expect(spotifyProvider.auth?.getLoginForm?.()).toMatchObject({ fields: [{ key: 'clientId' }] });
        const status = transport.requestSpotify('login_status');
        expect(loadSession).not.toHaveBeenCalled();
        nativeAvailable.mockReturnValue(true);
        await vi.advanceTimersByTimeAsync(200);
        try {
            await expect(status).resolves.toMatchObject({ id: 'listener' });
            expect(loadSession).toHaveBeenCalledTimes(1);
            expect(signIn).not.toHaveBeenCalled();
        } finally {
            await transport.requestSpotify('logout');
        }
    });

    it('cannot restore authorization from a refresh that finishes after logout', async () => {
        await signInWith(1000);
        let answer!: (value: unknown) => void;
        refresh.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
        const request = expect(runSpotifyInPage('library')).rejects.toMatchObject({ code: 'auth-required' });
        await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
        await runSpotifyInPage('logout');
        answer({ ok: true, session: { accessToken: 'late', refreshToken: 'late-refresh', expiresInMs: 3600000 } });
        await request;
        expect(saveSession).toHaveBeenCalledTimes(1);
        expect(clearSession).toHaveBeenCalledTimes(1);
        expect(http).not.toHaveBeenCalled();
    });

    it('keeps a rotated token if its first write fails, then saves it on the next request', async () => {
        await signInWith(1000);
        saveSession.mockRejectedValueOnce(new Error('Keystore temporarily unavailable'));
        refresh.mockResolvedValueOnce({ ok: true, session: { accessToken: 'renewed', refreshToken: 'rotated', expiresInMs: 3600000 } });
        http.mockImplementation(async () => Response.json({ items: [] }));
        await runSpotifyInPage('library');
        await runSpotifyInPage('library');
        expect(refresh).toHaveBeenCalledExactlyOnceWith(clientId, 'test-refresh');
        expect(saveSession).toHaveBeenCalledTimes(3);
        expect(saveSession).toHaveBeenLastCalledWith(expect.objectContaining({ clientId, refreshToken: 'rotated' }));
        expect(http).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({
            headers: expect.objectContaining({ Authorization: 'Bearer renewed' }),
        }));
    });

    it('starts the full track on the active device and follows its clock', async () => {
        await signInWith();
        http.mockResolvedValueOnce(playerStatus(3000))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(playerStatus(15000));
        await spotifyConnectPlayback.play(song, 15);
        expect(http).toHaveBeenNthCalledWith(2, 'https://api.spotify.com/v1/me/player/play?device_id=phone', expect.objectContaining({
            method: 'PUT', body: JSON.stringify({ uris: [uri], position_ms: 15000 }),
        }));
        expect(await spotifyConnectPlayback.getStatus(song)).toMatchObject({ mediaId: uri, isPlaying: true, positionMs: 15000 });
        vi.setSystemTime(700);
        expect(await spotifyConnectPlayback.getStatus(song)).toMatchObject({ positionMs: 15700 });
        expect(http).toHaveBeenCalledTimes(3);
    });

    it('reports a missing playback device without writing a playback command', async () => {
        await signInWith();
        http.mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(Response.json({ devices: [] }));
        const error: unknown = await spotifyConnectPlayback.play(song, 0).catch((cause: unknown) => cause);
        expect(error).toBeInstanceOf(OnlineProviderError);
        expect(error).toMatchObject({ cause: 'connect-no-device' });
        expect(http.mock.calls.map(([url]) => url)).toEqual([
            'https://api.spotify.com/v1/me/player', 'https://api.spotify.com/v1/me/player/devices',
        ]);
    });

    it('reports natural completion and can play the next queued track on the device that went idle', async () => {
        await signInWith();
        const otherId = 'p'.repeat(22);
        const next = { ...song, id: otherId, sourceRef: { kind: 'online' as const, providerId: 'spotify' as const, mediaId: otherId } };
        http.mockResolvedValueOnce(playerStatus(2000))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(playerStatus(177000))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(Response.json({ devices: [{ id: 'speaker' }, { id: 'phone' }] }))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(new Response(null, { status: 204 }));
        await spotifyConnectPlayback.play(song, 0);
        expect(await spotifyConnectPlayback.getStatus(song)).toMatchObject({ isPlaying: true });
        vi.setSystemTime(4100);
        expect(await spotifyConnectPlayback.getStatus(song)).toMatchObject({ mediaId: uri, isPlaying: false, ended: true, positionMs: 181000 });
        const advance = spotifyConnectPlayback.play(next, 0);
        await waitForTransfer(7);
        await advance;
        expect(http).toHaveBeenLastCalledWith('https://api.spotify.com/v1/me/player/play?device_id=phone', expect.objectContaining({
            method: 'PUT', body: JSON.stringify({ uris: [`spotify:track:${otherId}`], position_ms: 0 }),
        }));
    });

    it('remembers the selected device when another Next overtakes an in-flight start', async () => {
        await signInWith();
        const otherId = 'p'.repeat(22);
        const next = { ...song, id: otherId, sourceRef: { kind: 'online' as const, providerId: 'spotify' as const, mediaId: otherId } };
        let answer!: (response: Response) => void;
        http.mockResolvedValueOnce(playerStatus(2000))
            .mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(Response.json({ devices: [{ id: 'speaker' }, { id: 'phone' }] }))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(new Response(null, { status: 204 }));
        const firstStart = spotifyConnectPlayback.play(song, 0);
        await vi.waitFor(() => expect(http).toHaveBeenCalledTimes(2));
        const nextStart = spotifyConnectPlayback.play(next, 0);
        answer(new Response(null, { status: 204 }));
        await waitForTransfer(5);
        await Promise.all([firstStart, nextStart]);
        expect(http).toHaveBeenLastCalledWith('https://api.spotify.com/v1/me/player/play?device_id=phone', expect.objectContaining({
            method: 'PUT', body: JSON.stringify({ uris: [`spotify:track:${otherId}`], position_ms: 0 }),
        }));
    });

    it('follows a next-track press in Spotify without restarting the new song in Folia', async () => {
        await signInWith();
        const next = anotherTrack('p');
        const third = anotherTrack('q');
        const playBody = JSON.stringify({ uris: [uri, next.uri, third.uri], position_ms: 0 });
        http.mockResolvedValueOnce(playerStatus(2000))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(playerStatus(18_000))
            .mockResolvedValueOnce(playerStatus(19_000, false))
            .mockImplementation(async () => playerStatus(2100, true, 'phone', next.uri));
        await spotifyConnectPlayback.play(song, 0, [next.song, third.song]);
        expect(http).toHaveBeenNthCalledWith(2, `${playerUrl}/play?device_id=phone`, expect.objectContaining({ body: playBody }));
        await spotifyConnectPlayback.getStatus(song);
        vi.setSystemTime(2500);
        expect(await spotifyConnectPlayback.getStatus(song)).toMatchObject({ mediaId: uri, isPlaying: false, ended: false });
        vi.setSystemTime(5000);
        expect(await spotifyConnectPlayback.getStatus(song)).toMatchObject({ mediaId: uri, ended: true, continuationMediaIds: [next.uri] });
        vi.setSystemTime(8000);
        expect(await spotifyConnectPlayback.getStatus(song)).toMatchObject({ mediaId: uri, ended: true });
        expect(spotifyConnectPlayback.isPrepared?.(next.song)).toBe(true);
        await spotifyConnectPlayback.play(next.song, 0, [third.song]);
        expect(await spotifyConnectPlayback.getStatus(next.song)).toMatchObject({ mediaId: next.uri, isPlaying: true, positionMs: 2100 });
        expect(http.mock.calls.filter(([, options]) => options?.method === 'PUT')).toHaveLength(1);
    });

    it.each(['new', 'already active'])('checks a %s successor during initial playback confirmation', async successor => {
        await signInWith();
        const next = anotherTrack('p');
        http.mockResolvedValueOnce(playerStatus(500, true, 'phone', successor === 'new' ? uri : next.uri))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(playerStatus(1800, true, 'phone', next.uri));
        await spotifyConnectPlayback.play(song, 0, [next.song]);

        const status = await spotifyConnectPlayback.getStatus(song);
        expect(status).toMatchObject(successor === 'new'
            ? { mediaId: uri, ended: true, continuationMediaIds: [next.uri] }
            : { mediaId: uri, ended: false, starting: true });
        expect(http.mock.calls.filter(([, options]) => options?.method === 'PUT')).toHaveLength(1);
    });

    it('keeps the ending clock if Spotify pauses early, then drops the active item for several polls', async () => {
        await signInWith();
        http.mockResolvedValueOnce(playerStatus(1000))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(playerStatus(169000))
            .mockResolvedValueOnce(playerStatus(169500, false))
            .mockImplementation(async () => new Response(null, { status: 204 }));
        await spotifyConnectPlayback.play(song, 0);
        await spotifyConnectPlayback.getStatus(song);
        vi.setSystemTime(1000);
        expect(await spotifyConnectPlayback.getStatus(song)).toMatchObject({ ended: false });
        vi.setSystemTime(2000);
        expect(await spotifyConnectPlayback.getStatus(song)).toMatchObject({ mediaId: uri, ended: false, positionMs: 171000 });
        vi.setSystemTime(12_100);
        expect(await spotifyConnectPlayback.getStatus(song)).toMatchObject({ mediaId: uri, ended: true, positionMs: 181000 });
    });

    it('keeps the prepared successor paused when the phone paused it at the transition', async () => {
        await signInWith();
        const next = anotherTrack('p');
        http.mockResolvedValueOnce(playerStatus(1000))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(playerStatus(180_000))
            .mockImplementation(async () => playerStatus(500, false, 'phone', next.uri));
        await spotifyConnectPlayback.play(song, 0, [next.song]);
        await spotifyConnectPlayback.getStatus(song);
        vi.setSystemTime(1500);
        expect(await spotifyConnectPlayback.getStatus(song)).toMatchObject({ ended: true, continuationMediaIds: [next.uri] });
        await spotifyConnectPlayback.play(next.song, 0);
        expect(await spotifyConnectPlayback.getStatus(next.song)).toMatchObject({ mediaId: next.uri, isPlaying: false, positionMs: 500 });
        expect(http.mock.calls.filter(([, options]) => options?.method === 'PUT')).toHaveLength(1);
    });

    it('follows the third song when polling resumes after Spotify has already finished the second', async () => {
        await signInWith();
        const next = anotherTrack('p');
        const third = anotherTrack('q');
        http.mockResolvedValueOnce(playerStatus(1000))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(playerStatus(30_000))
            .mockImplementation(async () => playerStatus(12_000, true, 'phone', third.uri));
        await spotifyConnectPlayback.play(song, 0, [next.song, third.song]);
        await spotifyConnectPlayback.getStatus(song);
        vi.setSystemTime(344_000);
        expect(await spotifyConnectPlayback.getStatus(song)).toMatchObject({
            ended: true, continuationMediaIds: [next.uri, third.uri],
        });
        await spotifyConnectPlayback.play(third.song, 0);
        expect(await spotifyConnectPlayback.getStatus(third.song)).toMatchObject({ isPlaying: true, positionMs: 12_000 });
        expect(http.mock.calls.filter(([, options]) => options?.method === 'PUT')).toHaveLength(1);
    });

    it('recognizes an idle end when Android suspended polling well before the end', async () => {
        await signInWith();
        http.mockResolvedValueOnce(playerStatus(1000))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(playerStatus(150_000))
            .mockResolvedValueOnce(new Response(null, { status: 204 }));
        await spotifyConnectPlayback.play(song, 0);
        await spotifyConnectPlayback.getStatus(song);
        vi.setSystemTime(35_000);
        expect(await spotifyConnectPlayback.getStatus(song)).toMatchObject({ ended: true, positionMs: 181_000 });
    });

    it('repairs a start acknowledged with 204 that leaves the phone idle', async () => {
        await signInWith();
        const next = anotherTrack('p');
        http.mockResolvedValueOnce(playerStatus(1000))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(playerStatus(1000));
        await spotifyConnectPlayback.play(song, 0, [next.song]);
        expect(await spotifyConnectPlayback.getStatus(song)).toMatchObject({ starting: true });
        vi.setSystemTime(3700);
        const retry = spotifyConnectPlayback.getStatus(song);
        await waitForTransfer(5);
        await retry;
        expect(http).toHaveBeenNthCalledWith(6, `${playerUrl}/play?device_id=phone`, expect.objectContaining({
            body: JSON.stringify({ uris: [uri, next.uri], position_ms: 0 }),
        }));
        expect(await spotifyConnectPlayback.getStatus(song)).toMatchObject({ mediaId: uri, isPlaying: true });
    });

    it('does not count an already playing successor as completion before the requested song could end', async () => {
        await signInWith();
        const next = anotherTrack('p');
        http.mockResolvedValueOnce(playerStatus(1000, true, 'phone', next.uri))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(playerStatus(1500, true, 'phone', next.uri));
        await spotifyConnectPlayback.play(song, 172, [next.song]);
        expect(await spotifyConnectPlayback.getStatus(song)).toMatchObject({ mediaId: uri, starting: true, ended: false });
        expect(spotifyConnectPlayback.isPrepared?.(next.song)).toBe(false);
    });

    it('reclaims a device that stops accepting commands after the status read', async () => {
        await signInWith();
        http.mockResolvedValueOnce(playerStatus(3000))
            .mockResolvedValueOnce(new Response(null, { status: 404 }))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(new Response(null, { status: 204 }));
        const start = spotifyConnectPlayback.play(song, 0);
        await waitForTransfer(3);
        await start;
        expect(http).toHaveBeenLastCalledWith(`${playerUrl}/play?device_id=phone`, expect.objectContaining({
            body: JSON.stringify({ uris: [uri], position_ms: 0 }),
        }));
    });

    it('resumes a matching track that Spotify loaded but kept paused', async () => {
        await signInWith();
        http.mockResolvedValueOnce(playerStatus(3000))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(playerStatus(0, false))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(playerStatus(600));
        await spotifyConnectPlayback.play(song, 0);
        expect(await spotifyConnectPlayback.getStatus(song)).toMatchObject({ starting: true });
        expect(http).toHaveBeenNthCalledWith(4, `${playerUrl}/play?device_id=phone`, expect.objectContaining({ method: 'PUT', body: undefined }));
        expect(await spotifyConnectPlayback.getStatus(song)).toMatchObject({ isPlaying: true, positionMs: 600 });
    });

    it('restarts from Folia after the last track ended and Spotify has no active item', async () => {
        await signInWith();
        http.mockResolvedValueOnce(playerStatus(1000))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(playerStatus(180000))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(Response.json({ devices: [{ id: 'phone', is_active: false }] }))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(new Response(null, { status: 204 }));
        await spotifyConnectPlayback.play(song, 0);
        await spotifyConnectPlayback.getStatus(song);
        vi.setSystemTime(1200);
        expect(await spotifyConnectPlayback.getStatus(song)).toMatchObject({ ended: true });
        const resume = spotifyConnectPlayback.resume();
        await waitForTransfer(7);
        await resume;
        expect(http).toHaveBeenLastCalledWith(`${playerUrl}/play?device_id=phone`, expect.objectContaining({
            body: JSON.stringify({ uris: [uri], position_ms: 0 }),
        }));
    });

    it('sends resume even if Spotify has not yet reflected the preceding pause in its status', async () => {
        await signInWith();
        http.mockResolvedValueOnce(playerStatus(3000))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(playerStatus(3100))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(playerStatus(3100))
            .mockResolvedValueOnce(playerStatus(3100))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(playerStatus(3200));
        await spotifyConnectPlayback.play(song, 0);
        await spotifyConnectPlayback.getStatus(song);
        await spotifyConnectPlayback.pause();
        expect(await spotifyConnectPlayback.getStatus(song)).toMatchObject({ mediaId: uri, isPlaying: false });
        await spotifyConnectPlayback.resume();
        expect(http).toHaveBeenLastCalledWith(`${playerUrl}/play?device_id=phone`, expect.objectContaining({ method: 'PUT', body: undefined }));
        expect(await spotifyConnectPlayback.getStatus(song)).toMatchObject({ isPlaying: true, positionMs: 3200 });
    });

    it('does not cache a status request that finishes after the device has paused', async () => {
        await signInWith();
        let answer!: (value: Response) => void;
        http.mockResolvedValueOnce(playerStatus(3000))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(playerStatus(3100))
            .mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(playerStatus(5300, false));
        await spotifyConnectPlayback.play(song, 0);
        await spotifyConnectPlayback.getStatus(song);
        vi.setSystemTime(2100);
        const earlier = spotifyConnectPlayback.getStatus(song);
        await vi.waitFor(() => expect(http).toHaveBeenCalledTimes(4));
        await spotifyConnectPlayback.pause();
        answer(playerStatus(5200));
        expect(await earlier).toMatchObject({ isPlaying: false });
        expect(await spotifyConnectPlayback.getStatus(song)).toMatchObject({ mediaId: uri, isPlaying: false, positionMs: 5300 });
        expect(http).toHaveBeenCalledTimes(6);
    });

    it('can scrub an ended track left paused by Spotify and resume at the new position', async () => {
        await signInWith();
        http.mockResolvedValueOnce(playerStatus(1000))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(playerStatus(180000))
            .mockResolvedValueOnce(playerStatus(181000, false))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(playerStatus(30000, false))
            .mockResolvedValueOnce(playerStatus(30000, false))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(playerStatus(30100));
        await spotifyConnectPlayback.play(song, 0);
        await spotifyConnectPlayback.getStatus(song);
        vi.setSystemTime(1200);
        expect(await spotifyConnectPlayback.getStatus(song)).toMatchObject({ ended: true });
        await spotifyConnectPlayback.seek(30);
        expect(await spotifyConnectPlayback.getStatus(song)).toMatchObject({ ended: false, positionMs: 30000, isPlaying: false });
        await spotifyConnectPlayback.resume();
        expect(http).toHaveBeenLastCalledWith(`${playerUrl}/play?device_id=phone`, expect.objectContaining({ method: 'PUT', body: undefined }));
        expect(await spotifyConnectPlayback.getStatus(song)).toMatchObject({ ended: false, positionMs: 30100, isPlaying: true });
    });

    it('updates the device queue after a reorder without jumping back to the beginning', async () => {
        await signInWith();
        const oldNext = anotherTrack('p');
        const newNext = anotherTrack('q');
        http.mockResolvedValueOnce(playerStatus(1000))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(playerStatus(30_000))
            .mockResolvedValueOnce(playerStatus(30_200, false))
            .mockResolvedValueOnce(playerStatus(30_400))
            .mockResolvedValueOnce(new Response(null, { status: 204 }));
        await spotifyConnectPlayback.play(song, 0, [oldNext.song]);
        await spotifyConnectPlayback.getStatus(song);
        vi.setSystemTime(200);
        await expect(spotifyConnectPlayback.prepareNext?.(song, [newNext.song])).resolves.toBe('deferred');
        vi.setSystemTime(400);
        await spotifyConnectPlayback.prepareNext?.(song, [newNext.song]);
        expect(http).toHaveBeenLastCalledWith(`${playerUrl}/play?device_id=phone`, expect.objectContaining({
            body: JSON.stringify({ uris: [uri, newNext.uri], position_ms: 30_400 }),
        }));
    });

    it('reconciles an undo while the previous device queue update is in flight', async () => {
        await signInWith();
        const oldNext = anotherTrack('p');
        const changed = anotherTrack('q');
        let finishWrite!: (response: Response) => void;
        http.mockResolvedValueOnce(playerStatus(1500))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(playerStatus(30_000))
            .mockResolvedValueOnce(playerStatus(30_300))
            .mockImplementationOnce(() => new Promise(resolve => { finishWrite = resolve; }))
            .mockResolvedValueOnce(playerStatus(30_600))
            .mockResolvedValueOnce(new Response(null, { status: 204 }));
        await spotifyConnectPlayback.play(song, 0, [oldNext.song]);
        await spotifyConnectPlayback.getStatus(song);
        const editing = spotifyConnectPlayback.prepareNext?.(song, [changed.song]);
        await vi.waitFor(() => expect(http).toHaveBeenCalledTimes(5));
        const undo = spotifyConnectPlayback.prepareNext?.(song, [oldNext.song]);
        finishWrite(new Response(null, { status: 204 }));
        await Promise.all([editing, undo]);
        expect(http).toHaveBeenLastCalledWith(`${playerUrl}/play?device_id=phone`, expect.objectContaining({
            body: JSON.stringify({ uris: [uri, oldNext.uri], position_ms: 30600 }),
        }));
    });

    it('does not advance when a device pauses before the expected end', async () => {
        await signInWith();
        http.mockResolvedValueOnce(playerStatus(1000))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(playerStatus(177000))
            .mockResolvedValueOnce(playerStatus(177500, false));
        await spotifyConnectPlayback.play(song, 0);
        await spotifyConnectPlayback.getStatus(song);
        vi.setSystemTime(4500);
        expect(await spotifyConnectPlayback.getStatus(song)).toMatchObject({ isPlaying: false, ended: false, positionMs: 177500 });
    });

    it('recognizes completion after seeking to the end even if the next state is idle', async () => {
        await signInWith();
        http.mockResolvedValueOnce(playerStatus(1000))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(playerStatus(2000))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(new Response(null, { status: 204 }));
        await spotifyConnectPlayback.play(song, 0);
        await spotifyConnectPlayback.getStatus(song);
        await spotifyConnectPlayback.seek(180.9);
        vi.setSystemTime(200);
        expect(await spotifyConnectPlayback.getStatus(song)).toMatchObject({ mediaId: uri, ended: true, positionMs: 181000 });
    });

    it('does not take over a different song after a long gap near the expected end', async () => {
        await signInWith();
        http.mockResolvedValueOnce(playerStatus(1000))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(playerStatus(30000))
            .mockResolvedValueOnce(playerStatus(1000, true, 'phone', `spotify:track:${'p'.repeat(22)}`));
        await spotifyConnectPlayback.play(song, 0);
        await spotifyConnectPlayback.getStatus(song);
        vi.setSystemTime(150700);
        expect(await spotifyConnectPlayback.getStatus(song)).toMatchObject({ mediaId: '', ended: false });
    });

    it.each([
        { nextPosition: 3200, ended: false },
        { nextPosition: 100, ended: true },
    ])('classifies a different song at $nextPosition ms against the expected end of the prior one', async ({ nextPosition, ended }) => {
        await signInWith();
        http.mockResolvedValueOnce(playerStatus(1000))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(playerStatus(177000))
            .mockResolvedValueOnce(playerStatus(nextPosition, true, 'phone', `spotify:track:${'p'.repeat(22)}`));
        await spotifyConnectPlayback.play(song, 0);
        await spotifyConnectPlayback.getStatus(song);
        vi.setSystemTime(4200);
        expect(await spotifyConnectPlayback.getStatus(song)).toMatchObject({ mediaId: ended ? uri : '', ended });
    });

    it('applies a requested mute before starting the external track', async () => {
        await signInWith();
        http.mockResolvedValueOnce(playerStatus(3000))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(new Response(null, { status: 204 }));
        const volume = spotifyConnectPlayback.setVolume?.(0);
        await spotifyConnectPlayback.play(song, 0);
        await volume;
        expect(http.mock.calls.map(([url]) => url)).toEqual([
            'https://api.spotify.com/v1/me/player',
            'https://api.spotify.com/v1/me/player/volume?volume_percent=0&device_id=phone',
            'https://api.spotify.com/v1/me/player/play?device_id=phone',
        ]);
    });

    it('does not pause another track selected in the official app', async () => {
        await signInWith();
        http.mockResolvedValueOnce(playerStatus(1000))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(playerStatus(2000))
            .mockResolvedValueOnce(playerStatus(1000, true, 'phone', `spotify:track:${'p'.repeat(22)}`));
        await spotifyConnectPlayback.play(song, 0);
        await spotifyConnectPlayback.getStatus(song);
        vi.setSystemTime(2500);
        expect(await spotifyConnectPlayback.getStatus(song)).toMatchObject({ mediaId: '', isPlaying: false });
        await spotifyConnectPlayback.pause();
        expect(http).toHaveBeenCalledTimes(4);
    });

    it('queues pause behind a start waiting for the device, including devices without an ID', async () => {
        await signInWith();
        let answer!: (response: Response) => void;
        http.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(new Response(null, { status: 204 }));
        const play = spotifyConnectPlayback.play(song, 0);
        await vi.waitFor(() => expect(http).toHaveBeenCalledTimes(1));
        const pause = spotifyConnectPlayback.pause();
        answer(playerStatus(3000, true, null));
        await Promise.all([play, pause]);
        expect(http.mock.calls.map(([url]) => url)).toEqual([
            'https://api.spotify.com/v1/me/player', 'https://api.spotify.com/v1/me/player/play', 'https://api.spotify.com/v1/me/player/pause',
        ]);
    });

    it('retargets commands when the same track moves to a different device', async () => {
        await signInWith();
        http.mockResolvedValueOnce(playerStatus(3000))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(playerStatus(6000, true, 'speaker'))
            .mockResolvedValueOnce(new Response(null, { status: 204 }));
        await spotifyConnectPlayback.play(song, 0);
        await spotifyConnectPlayback.getStatus(song);
        await spotifyConnectPlayback.seek(20);
        expect(http).toHaveBeenLastCalledWith('https://api.spotify.com/v1/me/player/seek?position_ms=20000&device_id=speaker', expect.any(Object));
    });

    it('ignores an older status response after starting another track on a new device', async () => {
        await signInWith();
        let answer!: (response: Response) => void;
        http.mockResolvedValueOnce(playerStatus(1000))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(playerStatus(2000))
            .mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }))
            .mockResolvedValueOnce(playerStatus(5000, true, 'speaker'))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(new Response(null, { status: 204 }));
        await spotifyConnectPlayback.play(song, 0);
        await spotifyConnectPlayback.getStatus(song);
        vi.setSystemTime(3000);
        const stale = expect(spotifyConnectPlayback.getStatus(song)).rejects.toMatchObject({ code: 'unavailable' });
        await vi.waitFor(() => expect(http).toHaveBeenCalledTimes(4));
        const otherId = 'p'.repeat(22);
        await spotifyConnectPlayback.play({ ...song, id: otherId, sourceRef: { kind: 'online', providerId: 'spotify', mediaId: otherId } }, 0);
        answer(playerStatus(4000));
        await stale;
        await spotifyConnectPlayback.seek(20);
        expect(http).toHaveBeenLastCalledWith('https://api.spotify.com/v1/me/player/seek?position_ms=20000&device_id=speaker', expect.any(Object));
    });

    it('does not advance the last playback sample when Spotify has asked it to wait', async () => {
        await signInWith();
        http.mockResolvedValueOnce(playerStatus(2000))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(playerStatus(4000))
            .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '30' } }));
        await spotifyConnectPlayback.play(song, 0);
        await spotifyConnectPlayback.getStatus(song);
        vi.setSystemTime(3000);
        await expect(spotifyConnectPlayback.getStatus(song)).rejects.toMatchObject({ httpStatus: 429 });
        vi.setSystemTime(8000);
        await expect(spotifyConnectPlayback.getStatus(song)).rejects.toMatchObject({ httpStatus: 429 });
        expect(http).toHaveBeenCalledTimes(4);
    });

    it('reports when the active player never confirms a start', async () => {
        await signInWith();
        const other = () => playerStatus(2000, true, 'phone', `spotify:track:${'p'.repeat(22)}`);
        http.mockResolvedValueOnce(other())
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(other())
            .mockResolvedValueOnce(other());
        await spotifyConnectPlayback.play(song, 0);
        expect(await spotifyConnectPlayback.getStatus(song)).toMatchObject({ starting: true });
        vi.setSystemTime(9000);
        await expect(spotifyConnectPlayback.getStatus(song)).rejects.toMatchObject({ cause: 'connect-start-unconfirmed' });
    });

    it('fetches timecoded lyrics without including account credentials', async () => {
        http.mockResolvedValueOnce(Response.json({ syncedLyrics: '[00:01.00]First line\n[00:02.00]Second line', duration: 181 }));
        const result = await getSpotifyAndroidLyrics(song);
        expect(result.lyrics?.lines).toHaveLength(2);
        expect(http).toHaveBeenCalledExactlyOnceWith('https://lrclib.net/api/get?track_name=A+track&artist_name=An+artist&duration=181', {
            headers: { Accept: 'application/json' },
        });
    });
});
