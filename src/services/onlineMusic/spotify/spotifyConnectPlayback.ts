import { OnlineProviderError } from '../../../types/onlineMusic';
import type { OnlineExternalPlaybackProvider, ProviderExternalPlaybackStatus } from '../../../types/onlineMusic';
import { requestSpotifyAndroidPlayer } from './spotifyInPageRuntime';
import { requireSpotifySong, spotifyUri } from './spotifyNormalize';

// Steers the active Spotify Connect device using the public Player endpoints and follows its clock.

interface ConnectDevice {
    id?: string | null;
    is_active?: boolean;
    supports_volume?: boolean;
    is_restricted?: boolean;
}

interface ConnectState {
    item?: { uri?: string; duration_ms?: number };
    device?: ConnectDevice;
    progress_ms?: number;
    is_playing?: boolean;
}

interface PlayerSample {
    readAt: number;
    newState: ConnectState | null;
    previous: Pick<PlayerSample, 'readAt' | 'newState'> | null;
}

const READ_INTERVAL_MS = 2000;
const START_WINDOW_MS = 8000;
let sample: PlayerSample | null = null;
let starting: { uri: string; until: number; positionMs: number } | null = null;
let nextReadAt = 0;
let revision = 0;
let rateLimit: OnlineProviderError | null = null;
let controlledDevice: ConnectDevice | null = null;
let lastDevice: ConnectDevice | null = null;
let commandQueue: Promise<void> = Promise.resolve();
let desiredVolume: number | null = null;

const resetTrack = (): void => {
    revision += 1;
    sample = null;
    starting = null;
    nextReadAt = 0;
    rateLimit = null;
    controlledDevice = null;
};

export const resetSpotifyConnectPlayback = (): void => {
    resetTrack();
    lastDevice = null;
    desiredVolume = null;
};

const readStatus = async (): Promise<PlayerSample> => {
    const now = Date.now();
    if (now < nextReadAt) {
        if (rateLimit) throw rateLimit;
        if (sample) return sample;
    }
    const currentRevision = revision;
    let newState: ConnectState | null;
    try {
        newState = await requestSpotifyAndroidPlayer<ConnectState>('');
    } catch (error) {
        if (!(error instanceof OnlineProviderError) || error.httpStatus !== 429) throw error;
        if (revision === currentRevision) {
            rateLimit = error;
            nextReadAt = Date.now() + Math.max(READ_INTERVAL_MS, error.retryAfterMs ?? 0);
        }
        throw error;
    }
    const previous = sample && { readAt: sample.readAt, newState: sample.newState };
    const answer = { readAt: Date.now(), newState, previous };
    if (revision === currentRevision) {
        sample = answer;
        rateLimit = null;
        nextReadAt = answer.readAt + READ_INTERVAL_MS;
    }
    return answer;
};

const writePlayer = async (path: string, body?: object): Promise<void> => {
    const currentRevision = revision;
    if (!controlledDevice) throw new OnlineProviderError('not-playable', 'Start Spotify on a device and select it as the active player', 'spotify', 'connect-no-device');
    const deviceId = controlledDevice.id;
    const target = deviceId ? `${path}${path.includes('?') ? '&' : '?'}device_id=${encodeURIComponent(deviceId)}` : path;
    try {
        await requestSpotifyAndroidPlayer(target, 'PUT', body);
        if (revision === currentRevision) nextReadAt = 0;
    } catch (error) {
        if (error instanceof OnlineProviderError && error.httpStatus === 404) {
            throw new OnlineProviderError('not-playable', 'Start Spotify on a device and select it as the active player', 'spotify', 'connect-no-device');
        }
        if (error instanceof OnlineProviderError && error.httpStatus === 403) {
            throw new OnlineProviderError('not-playable', 'Spotify Connect requires Premium and a device that accepts remote control', 'spotify', 'connect-forbidden');
        }
        throw error;
    }
};

const enqueueCommand = (execute: () => Promise<void>): Promise<void> => {
    const currentRevision = revision;
    const command = commandQueue.catch(() => undefined).then(async () => {
        if (currentRevision === revision) await execute();
    });
    commandQueue = command;
    return command;
};

const positionOf = (seconds: number): number => Math.max(0, Math.round(seconds * 1000));
const volumePath = (percent: number): string => `/volume?volume_percent=${percent}`;

const findIdleDevice = async (): Promise<ConnectDevice | null> => {
    const result = await requestSpotifyAndroidPlayer<{ devices?: ConnectDevice[] }>('/devices');
    const devices = result?.devices ?? [];
    const available = devices.filter(device => !device.is_restricted && (device.id || device.is_active));
    const active = available.find(device => device.is_active);
    if (active) return active;
    if (lastDevice?.id) {
        return available.find(device => device.id === lastDevice?.id) ?? (devices.length === 0 ? lastDevice : null);
    }
    return available.length === 1 ? available[0] : null;
};

const endedDuration = (uri: string, { newState, previous, readAt }: PlayerSample): number => {
    const earlier = previous?.newState;
    const duration = earlier?.item?.duration_ms ?? 0;
    if (!previous || !earlier?.is_playing || earlier.item?.uri !== uri || duration <= 0) return 0;
    if (newState?.device && newState.device.id !== earlier.device?.id) return 0;
    const remaining = duration - (earlier.progress_ms ?? 0);
    const elapsed = readAt - previous.readAt;
    // Spotify can go idle or reset the final song to position zero as soon as it finishes.
    if (elapsed + 500 < remaining) return 0;
    if (newState?.item?.uri !== uri) {
        if (!newState?.item?.uri) return duration;
        // A different song can also be a manual choice in Spotify, especially after a polling gap.
        const sinceEnd = elapsed - remaining;
        const newPosition = newState.progress_ms;
        const nearEnd = remaining <= 2 * READ_INTERVAL_MS + 500 && sinceEnd >= 0 && sinceEnd <= READ_INTERVAL_MS + 500;
        return nearEnd && typeof newPosition === 'number' && newPosition <= sinceEnd + 750 ? duration : 0;
    }
    const position = newState.progress_ms ?? 0;
    return !newState.is_playing && (position < 1000 || position >= duration - 500) ? duration : 0;
};

const statusForTrack = (uri: string, reading: PlayerSample): ProviderExternalPlaybackStatus => {
    const { newState: state, readAt } = reading;
    const now = Date.now();
    if (starting?.uri === uri && (state?.item?.uri !== uri || state.is_playing !== true)) {
        if (now >= starting.until) {
            throw new OnlineProviderError('not-playable', 'Spotify did not confirm the requested track', 'spotify', 'connect-start-unconfirmed');
        }
        return { mediaId: uri, positionMs: starting.positionMs, durationMs: 0, isPlaying: false, ended: false, starting: true };
    }
    if (starting?.uri === uri) starting = null;

    const active = state?.device;
    if (active && active.id !== controlledDevice?.id) {
        if (state.item?.uri !== uri || active.is_restricted) {
            controlledDevice = null;
            return { mediaId: '', positionMs: 0, durationMs: 0, isPlaying: false, ended: false };
        }
        // Follow the same track when the listener transfers it in Spotify.
        controlledDevice = active;
    }
    if (active?.id && !active.is_restricted && state?.item?.uri === uri) lastDevice = active;

    const ended = endedDuration(uri, reading);
    if (ended > 0) {
        return { mediaId: uri, positionMs: ended, durationMs: ended, isPlaying: false, ended: true };
    }

    const durationMs = state?.item?.duration_ms ?? 0;
    const isPlaying = state?.is_playing === true;
    const positionMs = (state?.progress_ms ?? 0) + (isPlaying ? Math.max(0, now - readAt) : 0);
    if (state?.item?.uri && state.item.uri !== uri) {
        // The official app may play music selected outside Folia. Leave that playback alone.
        controlledDevice = null;
        return { mediaId: '', positionMs: 0, durationMs: 0, isPlaying: false, ended: false };
    }
    return { mediaId: state?.item?.uri ?? '', positionMs: durationMs > 0 ? Math.min(positionMs, durationMs) : positionMs, durationMs, isPlaying, ended: false };
};

export const spotifyConnectPlayback: OnlineExternalPlaybackProvider = {
    async play(song, startSec) {
        const uri = spotifyUri('track', requireSpotifySong(song));
        const positionMs = positionOf(startSec);
        resetTrack();
        const currentRevision = revision;
        await enqueueCommand(async () => {
            const current = (await readStatus()).newState?.device;
            if (revision !== currentRevision) return;
            const active = current ?? await findIdleDevice();
            if (revision !== currentRevision) return;
            if (active?.is_restricted) throw new OnlineProviderError('not-playable', 'The active device does not support Spotify Connect control', 'spotify', 'connect-forbidden');
            controlledDevice = active ?? null;
            // Keep the selected device even when another Next overtakes the in-flight start.
            if (active?.id) lastDevice = active;
            const requestedVolume = desiredVolume;
            if (active && requestedVolume === 0 && active.supports_volume === false) {
                throw new OnlineProviderError('not-playable', 'Spotify cannot mute the active device', 'spotify', 'connect-forbidden');
            }
            if (active && requestedVolume !== null && active.supports_volume !== false) {
                try {
                    await writePlayer(volumePath(requestedVolume));
                } catch (error) {
                    if (requestedVolume === 0) throw error;
                    console.warn('[Spotify] Could not set Connect volume before playback', error);
                }
            }
            if (revision !== currentRevision) return;
            await writePlayer('/play', { uris: [uri], position_ms: positionMs });
            if (revision !== currentRevision) return;
            starting = { uri, positionMs, until: Date.now() + START_WINDOW_MS };
        });
    },
    pause: () => enqueueCommand(async () => {
        if (!controlledDevice) return;
        const currentRevision = revision;
        await writePlayer('/pause');
        if (revision !== currentRevision) return;
        starting = null;
        sample = null;
    }),
    resume: () => enqueueCommand(() => writePlayer('/play')),
    seek: seconds => enqueueCommand(async () => {
        const currentRevision = revision;
        const positionMs = positionOf(seconds);
        const state = starting ? null : sample?.newState;
        await writePlayer(`/seek?position_ms=${positionMs}`);
        if (revision !== currentRevision) return;
        // A seek to the last instant may finish before Spotify returns another playing sample.
        sample = state?.is_playing ? { readAt: Date.now(), newState: { ...state, progress_ms: positionMs }, previous: null } : null;
    }),
    setVolume(volume) {
        const percent = Math.round(Math.min(1, Math.max(0, volume)) * 100);
        desiredVolume = percent;
        return enqueueCommand(async () => {
            if (controlledDevice && controlledDevice.supports_volume !== false) await writePlayer(volumePath(percent));
        });
    },
    setRepeatOne: enabled => enqueueCommand(async () => {
        if (controlledDevice) await writePlayer(`/repeat?state=${enabled ? 'track' : 'off'}`);
    }),
    async getStatus(song) {
        const uri = spotifyUri('track', requireSpotifySong(song));
        const currentRevision = revision;
        const reading = await readStatus();
        if (currentRevision !== revision) throw new OnlineProviderError('unavailable', 'Spotify playback changed', 'spotify');
        return statusForTrack(uri, reading);
    },
    isStatusForSong: (song, status) => status.mediaId === spotifyUri('track', requireSpotifySong(song)),
};
