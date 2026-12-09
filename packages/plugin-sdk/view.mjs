import { PluginError } from './contract.mjs';
import { decodeSdkValue, encodeSdkValue, sdkError } from './sdk.mjs';
const eventName = (name) => typeof name === 'string' && /^[a-z][a-zA-Z0-9._-]{0,127}$/.test(name);
export function createViewClient(transport) {
    if (typeof transport?.request !== 'function' || typeof transport?.subscribe !== 'function')
        throw new TypeError('Invalid plugin view transport');
    const listeners = new Map();
    let release;
    async function request(method, args, options) {
        if (options?.signal?.aborted)
            throw new PluginError('cancelled', 'Plugin view request was cancelled');
        try {
            return decodeSdkValue(await transport.request(method, encodeSdkValue(args), options));
        }
        catch (error) {
            throw sdkError(error);
        }
    }
    function on(event, handler) {
        if (!eventName(event) || typeof handler !== 'function')
            throw new PluginError('invalid_argument', 'Invalid plugin view event');
        if (!release) {
            release =
                transport.subscribe(message => {
                    const handlers = listeners.get(message?.event);
                    if (!handlers?.size)
                        return;
                    const payload = decodeSdkValue(message.payload);
                    for (const listener of handlers)
                        Promise.resolve()
                            .then(() => listener(payload))
                            .catch(() => { });
                }) ?? (() => { });
        }
        if (!listeners.has(event))
            listeners.set(event, new Set());
        const listenersForEvent = listeners.get(event);
        const subscription = (value) => handler(value);
        listenersForEvent.add(subscription);
        return () => {
            listenersForEvent.delete(subscription);
            if (listenersForEvent.size === 0 && listeners.get(event) === listenersForEvent)
                listeners.delete(event);
            if (!listeners.size && release) {
                release();
                release = undefined;
            }
        };
    }
    const client = {
        getContext: (options) => request('context', [], options),
        request: (action, payload = null, options) => {
            if (!eventName(action))
                return Promise.reject(new PluginError('invalid_argument', 'Invalid plugin view action'));
            return request('request', [action, payload], options);
        },
        resolveArtwork: ((ref, options) => {
            if (typeof ref !== 'string' || !ref || ref.length > 512)
                return Promise.reject(new PluginError('invalid_argument', 'Invalid plugin artwork reference'));
            if (options?.metadata === true)
                return request('artworkInfo', [ref, options.size ?? 'thumbnail'], options);
            return request('artwork', [ref], options);
        }),
        releaseArtwork(url) {
            if (typeof url !== 'string' || !url.startsWith('/__bilimusic-artwork/'))
                return Promise.reject(new PluginError('invalid_argument', 'Invalid plugin artwork URL'));
            return request('artworkRelease', [url]).then(() => undefined);
        },
        on
    };
    return Object.freeze(client);
}
let client;
function current() {
    if (!client) {
        const root = typeof globalThis === 'undefined' ? window : globalThis;
        const bridge = root.__bilimusicPluginView;
        if (!bridge)
            throw new PluginError('unsupported', 'Plugin views require a BiliMusic host');
        client = createViewClient(bridge);
    }
    return client;
}
export const view = Object.freeze({
    getContext: (options) => current().getContext(options),
    request: (action, payload, options) => current().request(action, payload, options),
    resolveArtwork: ((ref, options) => current().resolveArtwork(ref, options)),
    releaseArtwork: (url) => current().releaseArtwork(url),
    on: (event, handler) => current().on(event, handler)
});
function loadArtworkImage(image, url, signal) {
    return new Promise(resolve => {
        const finish = (ready) => {
            signal.removeEventListener('abort', abort);
            image.onload = null;
            image.onerror = null;
            resolve(ready);
        };
        const abort = () => {
            finish(false);
            image.removeAttribute('src');
        };
        if (signal.aborted) {
            resolve(false);
            return;
        }
        signal.addEventListener('abort', abort, { once: true });
        image.onerror = () => finish(false);
        if (typeof image.decode !== 'function')
            image.onload = () => finish(true);
        image.src = url;
        // Some engines leave a pending decode promise after the image source is removed.
        if (typeof image.decode === 'function')
            void image
                .decode()
                .then(() => finish(true))
                .catch(() => finish(false));
    });
}
const artworkPages = new WeakMap();
const artworkPageBytes = 8 * 1024 * 1024;
const retainedArtworkBytes = artworkPageBytes - 3.125 * 1024 * 1024;
function artworkPage(client) {
    if (!artworkPages.has(client)) {
        artworkPages.set(client, { retained: new Set(), bytes: 0, inFlight: 0, reserved: 0, waiting: new Set() });
    }
    return artworkPages.get(client);
}
export function createArtworkObserver({ root = null, rootMargin = '80px', client = view } = {}) {
    const page = artworkPage(client);
    const targets = new Map();
    const queue = new Set();
    function cancel(entry) {
        queue.delete(entry);
        entry.job?.abort();
        entry.job = undefined;
    }
    function evict(entry) {
        page.retained.delete(entry);
        page.bytes -= entry.cost ?? 0;
        entry.image?.remove();
        entry.image = undefined;
        if (entry.url)
            release(entry.url);
        entry.url = undefined;
    }
    function clear(entry) {
        cancel(entry);
        if (entry.image)
            evict(entry);
    }
    function remember(entry, cost) {
        entry.cost = cost;
        page.retained.add(entry);
        page.bytes += cost;
        while (page.bytes > retainedArtworkBytes || page.retained.size > 96) {
            const oldest = ([...page.retained].find(item => !item.visible) ?? page.retained.values().next().value);
            evict(oldest);
        }
    }
    function release(url) {
        void client.releaseArtwork(url).catch(() => { });
    }
    async function render(entry, controller) {
        const { signal } = controller;
        const active = () => !signal.aborted && entry.target.isConnected;
        let heldUrl;
        try {
            const refs = await entry.references(signal);
            for (const ref of Array.isArray(refs) ? refs : [refs]) {
                if (!ref || !active())
                    continue;
                let result;
                try {
                    result = await client.resolveArtwork(ref, { metadata: true, size: entry.size, signal });
                }
                catch {
                    continue;
                }
                if (!result)
                    continue;
                heldUrl = result.url;
                if (!active())
                    return;
                const image = entry.target.ownerDocument.createElement('img');
                image.alt = '';
                image.decoding = 'async';
                const ready = await loadArtworkImage(image, result.url, signal);
                if (ready && active()) {
                    entry.target.append(image);
                    entry.image = image;
                    entry.url = heldUrl;
                    heldUrl = undefined;
                    // Older hosts omit the native memory charge. Keep their decoded surfaces bounded too.
                    const cost = result.cost ?? (result.width || 320) * (result.height || 320) * 4 + 64 * 1024;
                    remember(entry, cost);
                    return;
                }
                release(heldUrl);
                heldUrl = undefined;
            }
        }
        catch {
            // Keep the original placeholder when there is no usable artwork.
        }
        finally {
            if (heldUrl)
                release(heldUrl);
        }
    }
    function drain() {
        for (const entry of queue) {
            // Match the native worst-case reservation for a local image of this size.
            const side = entry.size === 'preview' ? 640 : 512;
            const reserved = 2 * 768 * 1024 + side * side * 4;
            if (page.inFlight >= 3 || page.bytes + page.reserved + reserved > artworkPageBytes)
                break;
            queue.delete(entry);
            const controller = new AbortController();
            entry.job = controller;
            page.inFlight++;
            page.reserved += reserved;
            void render(entry, controller).finally(() => {
                page.inFlight--;
                page.reserved -= reserved;
                if (entry.job === controller)
                    entry.job = undefined;
                for (const resume of [...page.waiting])
                    resume();
            });
        }
        if (queue.size)
            page.waiting.add(drain);
        else
            page.waiting.delete(drain);
    }
    const observer = new IntersectionObserver(entries => {
        for (const { target, isIntersecting } of entries) {
            const entry = targets.get(target);
            if (!entry)
                continue;
            entry.visible = isIntersecting;
            if (!isIntersecting)
                cancel(entry);
            else if (entry.image) {
                page.retained.delete(entry);
                page.retained.add(entry);
            }
            else if (!entry.job)
                queue.add(entry);
        }
        drain();
    }, { root, rootMargin });
    function unobserve(target) {
        const entry = targets.get(target);
        if (!entry)
            return;
        observer.unobserve(target);
        targets.delete(target);
        clear(entry);
        drain();
    }
    return {
        observe(target, references, { size = 'thumbnail' } = {}) {
            unobserve(target);
            targets.set(target, { target, references, size });
            observer.observe(target);
        },
        unobserve,
        disconnect() {
            observer.disconnect();
            for (const entry of targets.values())
                clear(entry);
            targets.clear();
            page.waiting.delete(drain);
        }
    };
}
