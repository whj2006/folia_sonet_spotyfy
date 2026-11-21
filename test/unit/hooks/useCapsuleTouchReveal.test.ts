// @vitest-environment jsdom
import { act, createElement, StrictMode, useEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { useCapsuleTouchReveal } from '../../../src/components/floating-player/useCapsuleTouchReveal';

// First entry into the Android lyrics page reveals once, including under StrictMode effect replay.
const Probe = () => {
    const area = useRef<HTMLDivElement | null>(null);
    const entered = useRef(false);
    const { isTouchRevealed, revealOnTouch } = useCapsuleTouchReveal(area);
    useEffect(() => {
        if (entered.current) return;
        entered.current = true;
        revealOnTouch();
    }, [revealOnTouch]);
    return createElement('div', { ref: area }, isTouchRevealed ? 'expanded' : 'collapsed');
};

it('automatically collapses a one-off entry reveal after StrictMode replays the effects', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    try {
        await act(async () => root.render(createElement(StrictMode, null, createElement(Probe))));
        expect(container.textContent).toBe('expanded');
        await act(async () => vi.advanceTimersByTime(4000));
        expect(container.textContent).toBe('collapsed');
    } finally {
        await act(async () => root.unmount());
        container.remove();
        vi.unstubAllGlobals();
        vi.useRealTimers();
    }
});
