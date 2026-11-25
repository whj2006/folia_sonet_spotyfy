import { OnlineProviderError } from '../../../types/onlineMusic';
import type { SongResult } from '../../../types';
import type { OnlineExternalPlaybackProvider, ProviderExternalPlaybackStatus } from '../../../types/onlineMusic';
import { requestSpotifyAndroidPlayer } from './spotifyInPageRuntime';
import { requireSpotifySong, spotifyUri } from './spotifyNormalize';

// Owns a bounded queue on the selected Connect device and follows its playback clock.
interface ConnectDevice {
    id?: string | null;
    name?: string;
    type?: string;
    is_active?: boolean;
    supports_volume?: boolean;
    is_restricted?: boolean;
}

interface ConnectState {
    item?: { uri?: string; duration_ms?: number; linked_from?: { uri?: string; id?: string } } | null;
    device?: ConnectDevice | null;
    progress_ms?: number | null;
    is_playing?: boolean;
}

interface PlayerSample {
    readAt: number;
    state: ConnectState | null;
}

interface StartTrack {
    uri: string;
    uris: string[];
    positionMs: number;
    durationMs: number;
}

interface PendingStart {
    track: StartTrack;
    previousState?: ConnectState | null;
    requestedAt: number;
    retryAt: number;
    until: number;
    resumed: boolean;
    retried: boolean;
}

const READ_INTERVAL_MS = 2000;
const END_READ_INTERVAL_MS = 1000;
const START_WINDOW_MS = 8500;
const START_RETRY_MS = 3500;
const TRANSFER_SETTLE_MS = 650;
const PAUSE_CONFIRM_MS = 2400;
const END_STRETCH_MS = 15_000;
const END_PAUSE_GRACE_MS = 3000;
let sample: PlayerSample | null = null;
let heard: { readAt: number; positionMs: number; durationMs: number } | null = null;
let pausedNearEndAt: number | null = null;
let track: StartTrack | null = null;
let starting: PendingStart | null = null;
let completed: { uri: string; durationMs: number } | null = null;
let handoff: { uri: string; deviceId: string | null | undefined } | null = null;
let nextReadAt = 0;
let sampleEpoch = 0;
let pauseUntil = 0;
let revision = 0;
let queueRevision = 0;
let rateLimit: OnlineProviderError | null = null;
let controlledDevice: ConnectDevice | null = null;
let lastDevice: ConnectDevice | null = null;
let commandQueue: Promise<unknown> = Promise.resolve();
let desiredVolume: number | null = null;

const resetTrack = (): void => {
    revision += 1;
    sample = null;
    heard = null;
    pausedNearEndAt = null;
    track = null;
    starting = null;
    completed = null;
    handoff = null;
    nextReadAt = 0;
    pauseUntil = 0;
    rateLimit = null;
    controlledDevice = null;
};

export const resetSpotifyConnectPlayback = (): void => {
    resetTrack();
    lastDevice = null;
    desiredVolume = null;
};

const itemMatches = (state: ConnectState | null, uri: string): boolean => {
    const item = state?.item;
    const original = item?.linked_from?.id;
    return item?.uri === uri || item?.linked_from?.uri === uri
        || (Boolean(original) && `spotify:track:${original}` === uri);
};

const clearSample = () => {
    sampleEpoch += 1;
    sample = null;
};

const readStatus = async (fresh = false): Promise<PlayerSample> => {
    if (Date.now() < nextReadAt) {
        if (rateLimit) throw rateLimit;
        if (sample && !fresh) return sample;
    }
    const currentRevision = revision;
    const epoch = sampleEpoch;
    let state: ConnectState | null;
    try {
        state = await requestSpotifyAndroidPlayer<ConnectState>('');
    } catch (error) {
        if (error instanceof OnlineProviderError && error.httpStatus === 429 && revision === currentRevision) {
            rateLimit = error;
            nextReadAt = Date.now() + Math.max(READ_INTERVAL_MS, error.retryAfterMs ?? 0);
        }
        throw error;
    }
    const answer = { readAt: Date.now(), state };
    if (revision === currentRevision && epoch === sampleEpoch) {
        const duration = state?.item?.duration_ms ?? track?.durationMs ?? 0;
        const nearEnd = duration > 0 && duration - (state?.progress_ms ?? 0) <= END_STRETCH_MS;
        sample = answer;
        rateLimit = null;
        nextReadAt = answer.readAt + (starting || nearEnd || answer.readAt < pauseUntil ? END_READ_INTERVAL_MS : READ_INTERVAL_MS);
    }
    return answer;
};

const deviceUnavailable = (): OnlineProviderError => new OnlineProviderError(
    'not-playable', 'Spotify has no reachable playback device', 'spotify', 'connect-no-device', 404,
);
const deviceForbidden = (message: string): OnlineProviderError => new OnlineProviderError(
    'not-playable', message, 'spotify', 'connect-forbidden', 403,
);

const put = async (path: string, body?: object): Promise<void> => {
    const currentRevision = revision;
    try {
        await requestSpotifyAndroidPlayer(path, 'PUT', body);
        if (revision === currentRevision && !rateLimit) nextReadAt = 0;
    } catch (error) {
        if (error instanceof OnlineProviderError && error.httpStatus === 404) throw deviceUnavailable();
        if (error instanceof OnlineProviderError && error.httpStatus === 403) {
            throw deviceForbidden('Spotify Connect requires Premium and a device that accepts remote control');
        }
        throw error;
    }
};

const writePlayer = (path: string, body?: object): Promise<void> => {
    if (!controlledDevice) throw deviceUnavailable();
    const id = controlledDevice.id;
    const target = id ? `${path}${path.includes('?') ? '&' : '?'}device_id=${encodeURIComponent(id)}` : path;
    return put(target, body);
};

const enqueueCommand = <Result>(execute: () => Promise<Result>) => {
    const currentRevision = revision;
    const command = commandQueue.catch(() => undefined).then(async () => {
        if (currentRevision === revision) return await execute();
    });
    commandQueue = command;
    return command;
};

const positionOf = (seconds: number): number => Math.max(0, Math.round(seconds * 1000));
const volumePath = (percent: number): string => `/volume?volume_percent=${percent}`;
const uriOf = (song: SongResult): string => spotifyUri('track', requireSpotifySong(song));

const queueUris = (uri: string, upcoming: SongResult[]): string[] => {
    const uris = [uri];
    for (const next of upcoming) {
        if (next.sourceRef?.kind !== 'online' || next.sourceRef.providerId !== 'spotify') break;
        if (!/^[0-9A-Za-z]{22}$/.test(next.sourceRef.mediaId)) break;
        const nextUri = uriOf(next);
        if (uris.includes(nextUri) || uris.length >= 3) break;
        uris.push(nextUri);
    }
    return uris;
};

const findIdleDevice = async (): Promise<ConnectDevice | null> => {
    const result = await requestSpotifyAndroidPlayer<{ devices?: ConnectDevice[] }>('/devices');
    const devices = result?.devices ?? [];
    const available = devices.filter(device => !device.is_restricted && (device.id || device.is_active));
    const active = available.find(device => device.is_active);
    if (active) return active;
    if (lastDevice?.id) {
        const remembered = lastDevice;
        const exact = available.find(device => device.id === remembered.id);
        if (exact) return exact;
        // Spotify can rotate a device ID. Only reuse a replacement when its name/type is unique.
        const replacements = remembered.name && remembered.type
            ? available.filter(device => device.name === remembered.name && device.type === remembered.type)
            : [];
        if (replacements.length === 1) return replacements[0];
        return devices.length === 0 ? remembered : null;
    }
    return available.length === 1 ? available[0] : null;
};

const selectDevice = async (state: ConnectState | null): Promise<ConnectDevice> => {
    const device = state?.device ?? await findIdleDevice();
    if (!device) throw deviceUnavailable();
    if (device.is_restricted) throw deviceForbidden('The active device does not support Spotify Connect control');
    return device;
};

const transfer = async (deviceId: string): Promise<void> => {
    await put('', { device_ids: [deviceId], play: false });
    await new Promise(resolve => setTimeout(resolve, TRANSFER_SETTLE_MS));
};

const applyStartVolume = async (device: ConnectDevice): Promise<void> => {
    const volume = desiredVolume;
    if (volume === null) return;
    if (device.supports_volume === false) {
        if (volume === 0) throw deviceForbidden('Spotify cannot mute the active device');
        return;
    }
    try {
        await writePlayer(volumePath(volume));
    } catch (error) {
        if (volume === 0) throw error;
        console.warn('[Spotify] Could not set Connect volume before playback', error);
    }
};

const startOnDevice = async (next: StartTrack, device: ConnectDevice, needsTransfer: boolean): Promise<void> => {
    const currentRevision = revision;
    const id = device.id;
    controlledDevice = device;
    // Remember the device before a newer play can overtake this one's command.
    if (id) lastDevice = device;
    const start = async () => {
        if (revision !== currentRevision) return;
        await applyStartVolume(device);
        if (revision !== currentRevision) return;
        await writePlayer('/play', { uris: next.uris, position_ms: next.positionMs });
    };
    if (needsTransfer && id) await transfer(id);
    try {
        await start();
    } catch (error) {
        if (!id || needsTransfer || currentRevision !== revision || !(error instanceof OnlineProviderError) || error.httpStatus !== 404) throw error;
        // The device can stop being active between discovery and Play.
        await transfer(id);
        await start();
    }
};

const waitForStart = (next: StartTrack, previousState?: ConnectState | null): void => {
    clearSample();
    pauseUntil = 0;
    track = next;
    completed = null;
    heard = null;
    pausedNearEndAt = null;
    const now = Date.now();
    starting = { track: next, previousState, requestedAt: now, retryAt: now + START_RETRY_MS, until: now + START_WINDOW_MS, resumed: false, retried: false };
};

const recoverStart = async ({ state }: PlayerSample, pending: PendingStart): Promise<void> => {
    if (itemMatches(state, pending.track.uri) && (state?.device?.id ?? null) === (controlledDevice?.id ?? null) && !pending.resumed) {
        pending.resumed = true;
        await enqueueCommand(async () => {
            if (starting !== pending) return;
            // Spotify has selected the right track but left it paused.
            try {
                await writePlayer('/play');
            } catch (error) {
                if (!(error instanceof OnlineProviderError) || error.httpStatus !== 404) throw error;
            }
        });
        return;
    }
    if (Date.now() < pending.retryAt || pending.retried || !controlledDevice?.id) return;
    pending.retried = true;
    const device = controlledDevice;
    await enqueueCommand(async () => {
        if (starting !== pending) return;
        await startOnDevice(pending.track, device, true);
        if (starting === pending) pending.until = Date.now() + START_RETRY_MS;
    });
};

const stopped = (): ProviderExternalPlaybackStatus => ({ mediaId: '', positionMs: 0, durationMs: 0, isPlaying: false, ended: false });

const finishTrack = (uri: string, durationMs: number): ProviderExternalPlaybackStatus => {
    completed = { uri, durationMs };
    heard = null;
    pausedNearEndAt = null;
    const current = track?.uri === uri ? track : null;
    if (current) current.positionMs = 0;
    const successorIndex = handoff && current ? current.uris.indexOf(handoff.uri) : -1;
    return {
        mediaId: uri, durationMs, positionMs: durationMs, isPlaying: false, ended: true,
        ...(successorIndex > 0 && current ? { continuationMediaIds: current.uris.slice(1, successorIndex + 1) } : {}),
    };
};

const loadedSuccessor = (current: StartTrack, state: ConnectState | null) =>
    state?.device && !state.device.is_restricted && controlledDevice && state.device.id === controlledDevice.id
        ? current.uris.slice(1).find(next => itemMatches(state, next))
        : undefined;

const statusForTrack = (uri: string, { state, readAt }: PlayerSample, songDurationMs: number): ProviderExternalPlaybackStatus => {
    const sameTrack = itemMatches(state, uri);
    const active = state?.device;
    const durationMs = sameTrack ? (state?.item?.duration_ms ?? songDurationMs) : (heard?.durationMs ?? songDurationMs);
    const positionMs = state?.progress_ms ?? 0;
    const isPlaying = state?.is_playing === true;
    const nextUri = track?.uri === uri ? loadedSuccessor(track, state) : undefined;
    if (completed?.uri === uri) {
        handoff = handoff && nextUri && active ? { uri: nextUri, deviceId: active.id } : null;
        if (state?.item && !sameTrack && !handoff) controlledDevice = null;
        return finishTrack(uri, completed.durationMs);
    }
    if (active?.is_restricted || (active && active.id !== controlledDevice?.id && !sameTrack)) {
        controlledDevice = null;
        heard = null;
        return stopped();
    }
    if (sameTrack && active) {
        // Follow the same track when the listener transfers it in Spotify.
        controlledDevice = active;
        if (active.id) lastDevice = active;
    }

    // Spotify can move to the queue we already gave it before the next poll, including crossfade.
    if (!sameTrack && nextUri && active) {
        handoff = { uri: nextUri, deviceId: active.id };
        return finishTrack(uri, durationMs);
    }
    const remaining = heard ? heard.durationMs - heard.positionMs : 0;
    const elapsed = heard ? readAt - heard.readAt : 0;
    const nearEnd = heard && heard.durationMs > 0 && remaining <= END_STRETCH_MS;
    const resetAtEnd = sameTrack && !isPlaying && positionMs < 1000;
    if (heard && durationMs > 0 && (!state?.item || resetAtEnd) && elapsed + 500 >= remaining) {
        return finishTrack(uri, durationMs);
    }
    if (nearEnd && (!state?.item || resetAtEnd)) {
        // Some players clear the item up to the crossfade length early. Keep the clock running to
        // its last confirmed end instead of losing the ending signal on the first empty response.
        const projected = heard ? heard.positionMs + Math.max(0, Date.now() - heard.readAt) : 0;
        if (projected >= durationMs) return finishTrack(uri, durationMs);
        return { mediaId: uri, durationMs, positionMs: projected, isPlaying: true, ended: false };
    }
    if (state?.item?.uri && !sameTrack) {
        const sinceEnd = elapsed - remaining;
        if (nearEnd && remaining <= 2 * READ_INTERVAL_MS + 500 && sinceEnd >= 0 && sinceEnd <= READ_INTERVAL_MS + 500
            && typeof state.progress_ms === 'number' && state.progress_ms <= sinceEnd + 750) {
            return finishTrack(uri, durationMs);
        }
        // The listener selected something else in their own app. Leave it alone.
        controlledDevice = null;
        heard = null;
        handoff = null;
        return stopped();
    }
    if (!sameTrack) {
        heard = null;
        return stopped();
    }

    if (isPlaying) {
        heard = { readAt, positionMs, durationMs };
        pausedNearEndAt = null;
    } else if (heard && durationMs > 0 && positionMs >= durationMs - 500) {
        return finishTrack(uri, durationMs);
    } else {
        // A short paused sample can precede Spotify's empty response at an early finish.
        pausedNearEndAt ??= readAt;
        if (!nearEnd || readAt - pausedNearEndAt >= END_PAUSE_GRACE_MS) heard = null;
    }
    if (track?.uri === uri) track.positionMs = positionMs;
    const shown = positionMs + (isPlaying ? Math.max(0, Date.now() - readAt) : 0);
    return { mediaId: uri, durationMs, positionMs: durationMs > 0 ? Math.min(shown, durationMs) : shown, isPlaying, ended: false };
};

export const spotifyConnectPlayback: OnlineExternalPlaybackProvider = {
    publishesSystemMediaSession: true,
    async play(song, startSec, upcoming = []) {
        const uri = uriOf(song);
        const next = { uri, uris: queueUris(uri, upcoming), positionMs: positionOf(startSec), durationMs: song.durationMs };
        const wantedHandoff = handoff?.uri === uri && next.positionMs === 0 ? handoff : null;
        const installedIndex = wantedHandoff ? (track?.uris.indexOf(uri) ?? -1) : -1;
        const installedTail = installedIndex > 0 ? track?.uris.slice(installedIndex) : undefined;
        resetTrack();
        const currentRevision = revision;
        await enqueueCommand(async () => {
            const { state } = await readStatus();
            if (revision !== currentRevision) return;
            const device = await selectDevice(state);
            if (revision !== currentRevision) return;
            if (wantedHandoff && installedTail && device.id === wantedHandoff.deviceId && itemMatches(state, uri)) {
                controlledDevice = device;
                track = { ...next, uris: installedTail };
                return;
            }
            await startOnDevice(next, device, !state?.device || device.is_active === false);
            if (revision === currentRevision) waitForStart(next, state);
        });
    },
    adopt(song) {
        const uri = uriOf(song);
        if (track?.uri !== uri) {
            track = { uri, uris: [uri], positionMs: sample?.state?.progress_ms ?? 0, durationMs: song.durationMs };
        }
    },
    isPrepared(song) {
        return handoff?.uri === uriOf(song);
    },
    async prepareNext(song, upcoming) {
        const uri = uriOf(song);
        const planned = queueUris(uri, upcoming);
        const currentQueueRevision = ++queueRevision;
        const currentRevision = revision;
        const keptPrefix = (actual: string[]) => (planned.length === 1 || actual.length > 1)
            && actual.length <= planned.length && actual.every((item, index) => item === planned[index]);
        if (track?.uri !== uri) return;
        return await enqueueCommand(async () => {
            const selected = track;
            if (!selected || selected.uri !== uri || currentQueueRevision !== queueRevision || keptPrefix(selected.uris)) return;
            const { state, readAt } = await readStatus(true);
            if (selected !== track || currentQueueRevision !== queueRevision || revision !== currentRevision) return;
            if (!controlledDevice || state?.device?.id !== controlledDevice.id || !itemMatches(state, uri)) return;
            if (!state?.is_playing) return 'deferred' as const;
            const duration = state.item?.duration_ms ?? selected.durationMs;
            const position = (state.progress_ms ?? 0) + Math.max(0, Date.now() - readAt);
            // At the boundary, let Folia reconcile the transition against its latest queue.
            if (duration - position <= END_READ_INTERVAL_MS) return;
            await writePlayer('/play', { uris: planned, position_ms: position });
            if (selected === track) selected.uris = planned;
        });
    },
    pause: () => enqueueCommand(async () => {
        if (!controlledDevice) return;
        const currentRevision = revision;
        starting = null;
        heard = null;
        pausedNearEndAt = null;
        handoff = null;
        if (completed && sample?.state?.is_playing !== true) return;
        await writePlayer('/pause');
        if (revision === currentRevision) {
            pauseUntil = Date.now() + PAUSE_CONFIRM_MS;
            clearSample();
        }
    }),
    resume: () => enqueueCommand(async () => {
        const current = track;
        const currentRevision = revision;
        if (!current) {
            await writePlayer('/play');
            return;
        }
        const { state } = await readStatus(true);
        if (revision !== currentRevision) return;
        const device = await selectDevice(state);
        if (revision !== currentRevision) return;
        let needsTransfer = !state?.device || device.is_active === false;
        if (!completed && !needsTransfer && state?.device && itemMatches(state, current.uri)) {
            controlledDevice = device;
            // A read immediately after pause can still show the pre-pause state.
            try {
                await writePlayer('/play');
                if (revision === currentRevision) waitForStart(current);
                return;
            } catch (error) {
                if (!(error instanceof OnlineProviderError) || error.httpStatus !== 404 || revision !== currentRevision) throw error;
                needsTransfer = true;
            }
        }
        await startOnDevice(current, device, needsTransfer);
        if (revision === currentRevision) waitForStart(current);
    }),
    seek: seconds => enqueueCommand(async () => {
        const currentRevision = revision;
        const positionMs = positionOf(seconds);
        const previous = heard;
        if (completed && handoff) throw new OnlineProviderError('unavailable', 'Spotify playback changed', 'spotify');
        await writePlayer(`/seek?position_ms=${positionMs}`);
        if (revision !== currentRevision) return;
        completed = null;
        if (track) track.positionMs = positionMs;
        heard = previous ? { ...previous, positionMs, readAt: Date.now() } : null;
        clearSample();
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
        const uri = uriOf(song);
        const currentRevision = revision;
        const epoch = sampleEpoch;
        const reading = await readStatus();
        if (currentRevision !== revision) throw new OnlineProviderError('unavailable', 'Spotify playback changed', 'spotify');
        if (epoch !== sampleEpoch) return stopped();
        if (pauseUntil > 0 && track?.uri === uri) {
            if (Date.now() < pauseUntil && reading.state?.is_playing && itemMatches(reading.state, uri)) {
                // The device can acknowledge pause before the read endpoint reports it.
                return { mediaId: uri, positionMs: track.positionMs, durationMs: track.durationMs, isPlaying: false, ended: false };
            }
            pauseUntil = 0;
        }
        const pending = starting;
        if (pending?.track.uri === uri) {
            if (itemMatches(reading.state, uri) && reading.state?.is_playing === true) {
                starting = null;
            } else {
                const expected = loadedSuccessor(pending.track, reading.state);
                const active = reading.state?.device;
                const mayHaveEnded = pending.track.durationMs > 0
                    && pending.track.durationMs - pending.track.positionMs <= reading.readAt - pending.requestedAt + 500;
                const newSuccessor = expected && pending.previousState !== undefined && !itemMatches(pending.previousState, expected);
                if ((mayHaveEnded || newSuccessor) && expected && active && reading.state?.is_playing && (reading.state.progress_ms ?? Infinity) <= END_STRETCH_MS) {
                    starting = null;
                    handoff = { uri: expected, deviceId: active.id };
                    return finishTrack(uri, pending.track.durationMs);
                }
                if (Date.now() >= pending.until) {
                    starting = null;
                    throw new OnlineProviderError('not-playable', 'Spotify did not confirm the requested track', 'spotify', 'connect-start-unconfirmed');
                }
                await recoverStart(reading, pending);
                if (currentRevision !== revision) throw new OnlineProviderError('unavailable', 'Spotify playback changed', 'spotify');
                if (starting === pending) {
                    return { mediaId: uri, positionMs: pending.track.positionMs, durationMs: 0, isPlaying: false, ended: false, starting: true };
                }
                return stopped();
            }
        }
        return statusForTrack(uri, reading, song.durationMs);
    },
    isStatusForSong: (song, status) => status.mediaId === uriOf(song),
};
