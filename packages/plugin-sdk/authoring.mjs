import { VISUAL, expandVisualLayoutDocument, isVisualDerivedLayoutDocument } from './contract.mjs';
const easingNameSet = new Set(VISUAL.easings);
const builtinBeziers = Object.freeze({
    ease: [0.25, 0.1, 0.25, 1],
    'ease-in': [0.42, 0, 1, 1],
    'ease-out': [0, 0, 0.58, 1],
    'ease-in-out': [0.42, 0, 0.58, 1],
    'cubic-out': [0.22, 1, 0.36, 1],
    'cubic-in-out': [0.65, 0, 0.35, 1]
});
const propertyCatalog = VISUAL.properties;
function finite(value, name) {
    if (typeof value !== 'number' || !Number.isFinite(value))
        throw new RangeError(`${name} must be a finite number`);
    return value;
}
function clamp01(value) {
    if (!Number.isFinite(value) || value < 0)
        return 0;
    return value > 1 ? 1 : value;
}
function round(value, digits = 6) {
    if (!Number.isFinite(value))
        return 0;
    const factor = 10 ** digits;
    const result = Math.round(value * factor) / factor;
    return Object.is(result, -0) ? 0 : result;
}
function cubicBezierCoordinate(t, p1, p2) {
    const inverse = 1 - t;
    return 3 * inverse * inverse * t * p1 + 3 * inverse * t * t * p2 + t * t * t;
}
function cubicBezierProgress(x, p1, p2) {
    if (x <= 0)
        return 0;
    if (x >= 1)
        return 1;
    let low = 0;
    let high = 1;
    for (let index = 0; index < 24; index++) {
        const middle = (low + high) / 2;
        if (cubicBezierCoordinate(middle, p1, p2) < x)
            low = middle;
        else
            high = middle;
    }
    return (low + high) / 2;
}
/** Evaluate a CSS-style cubic-bezier easing at normalized progress. */
export function cubicBezier(...input) {
    const [x1, y1, x2, y2, progress] = input;
    const a = finite(x1, 'x1');
    const b = finite(y1, 'y1');
    const c = finite(x2, 'x2');
    const d = finite(y2, 'y2');
    if (a < 0 || a > 1 || c < 0 || c > 1)
        throw new RangeError('cubic-bezier x coordinates must be between 0 and 1');
    return cubicBezierCoordinate(cubicBezierProgress(clamp01(finite(progress, 'progress')), a, c), b, d);
}
function solveSpring(...args) {
    const [input, t, initial, velocity] = args;
    const stiffness = finite(input.stiffness ?? 170, 'stiffness');
    const damping = finite(input.damping ?? 26, 'damping');
    const mass = finite(input.mass ?? 1, 'mass');
    if (stiffness <= 0 || damping < 0 || mass <= 0)
        throw new RangeError('Spring parameters must be positive');
    const displacement = initial - 1;
    const wn = Math.sqrt(stiffness / mass);
    const zeta = damping / (2 * Math.sqrt(stiffness * mass));
    if (zeta < 1 - 1e-9) {
        const wd = wn * Math.sqrt(1 - zeta * zeta);
        const b = (velocity + zeta * wn * displacement) / wd;
        return 1 + Math.exp(-zeta * wn * t) * (displacement * Math.cos(wd * t) + b * Math.sin(wd * t));
    }
    if (zeta <= 1 + 1e-9)
        return 1 + Math.exp(-wn * t) * (displacement + (velocity + wn * displacement) * t);
    const root = wn * Math.sqrt(zeta * zeta - 1);
    const r1 = -zeta * wn + root;
    const r2 = -zeta * wn - root;
    const c2 = (velocity - r1 * displacement) / (r2 - r1);
    const c1 = displacement - c2;
    return 1 + c1 * Math.exp(r1 * t) + c2 * Math.exp(r2 * t);
}
function sampleKeys(keys, progress) {
    if (progress <= keys[0][0])
        return keys[0][1];
    const last = keys[keys.length - 1];
    if (progress >= last[0])
        return last[1];
    for (let index = 0; index < keys.length - 1; index++) {
        const from = keys[index];
        const to = keys[index + 1];
        if (progress <= to[0]) {
            const span = to[0] - from[0];
            if (span <= 0)
                return to[1];
            const unit = (progress - from[0]) / span;
            return from[1] + (to[1] - from[1]) * unit;
        }
    }
    return last[1];
}
/** Evaluate piecewise-linear keys at normalized progress. */
export function evaluateCurveKeys(keys, progress) {
    if (!Array.isArray(keys) || keys.length === 0)
        throw new RangeError('Curve keys must not be empty');
    return sampleKeys(keys, clamp01(finite(progress, 'progress')));
}
function maxKeyframeError(original, sampled) {
    let max = 0;
    for (let index = 0; index <= 512; index++) {
        const time = index / 512;
        max = Math.max(max, Math.abs(sampleKeys(original, time) - sampleKeys(sampled, time)));
    }
    return round(max);
}
function fixedKeys(sampler, count) {
    return Array.from({ length: count }, (_, index) => {
        const time = count === 1 ? 0 : index / (count - 1);
        return [round(time), round(sampler(time))];
    });
}
function chooseKeyCount(sampler, maxKeyframes, tolerance) {
    if (maxKeyframes < 2)
        throw new RangeError('maxKeyframes must be at least 2');
    const dense = Array.from({ length: 257 }, (_, index) => {
        const time = index / 256;
        return [time, sampler(time)];
    });
    let result = { keys: fixedKeys(sampler, 2), maxError: 0 };
    result.maxError = maxKeyframeError(dense, result.keys);
    if (result.maxError <= tolerance)
        return result;
    let low = 2;
    let high = maxKeyframes;
    while (low <= high) {
        const middle = Math.floor((low + high) / 2);
        const candidate = fixedKeys(sampler, middle);
        const error = maxKeyframeError(dense, candidate);
        if (error <= tolerance) {
            result = { keys: candidate, maxError: error };
            high = middle - 1;
        }
        else
            low = middle + 1;
    }
    if (result.maxError > tolerance) {
        const candidate = fixedKeys(sampler, maxKeyframes);
        result = { keys: candidate, maxError: maxKeyframeError(dense, candidate) };
    }
    return result;
}
function propertyBounds(property) {
    if (!property)
        return {};
    const spec = propertyCatalog[property];
    if (!spec)
        throw new RangeError(`Unknown visual property: ${property}`);
    if (spec.kind !== 'number')
        throw new RangeError(`Curve conversion requires a numeric property, got ${property}`);
    return { min: spec.min, max: spec.max };
}
function applyBounds(keys, bounds) {
    let clamped = 0;
    const clamp = (value) => {
        let next = value;
        if (bounds.min !== undefined && next < bounds.min) {
            next = bounds.min;
            clamped++;
        }
        if (bounds.max !== undefined && next > bounds.max) {
            next = bounds.max;
            clamped++;
        }
        return round(next);
    };
    return { keys: keys.map(([time, value]) => [time, clamp(value)]), clamped };
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function curveKind(input) {
    if (typeof input === 'string')
        return 'easing';
    if (isRecord(input) && typeof input.type === 'string')
        return input.type;
    return 'unknown';
}
function normalizeKeys(keys, maxKeyframes) {
    if (!Array.isArray(keys) || keys.length < 1)
        throw new RangeError('Curve keys must contain at least one [time, value] pair');
    const parsed = keys.map((pair, index) => {
        if (!Array.isArray(pair) || pair.length !== 2)
            throw new RangeError(`Curve key ${index} must be [time, value]`);
        const time = finite(pair[0], `keys[${index}].time`);
        const value = finite(pair[1], `keys[${index}].value`);
        if (time < 0 || time > 1)
            throw new RangeError(`Curve key time must be in [0, 1]: ${time}`);
        return [time, value];
    });
    for (let index = 1; index < parsed.length; index++)
        if (parsed[index][0] < parsed[index - 1][0])
            throw new RangeError('Curve key times must not decrease');
    if (parsed.length <= maxKeyframes)
        return { keys: parsed, lossy: false, maxError: 0 };
    const reduced = Array.from({ length: maxKeyframes }, (_, index) => {
        const time = maxKeyframes === 1 ? 0 : index / (maxKeyframes - 1);
        return [round(time), round(sampleKeys(parsed, time))];
    });
    return { keys: reduced, lossy: true, maxError: maxKeyframeError(parsed, reduced) };
}
function easingBranch(input, options) {
    const item = isRecord(input) ? input : undefined;
    const name = typeof input === 'string' ? input : item?.name;
    if (typeof name !== 'string' || !easingNameSet.has(name))
        throw new RangeError(`Unknown visual easing: ${String(name)}`);
    const from = item?.from === undefined ? (options.from ?? 0) : finite(item.from, 'from');
    const to = item?.to === undefined ? (options.to ?? 1) : finite(item.to, 'to');
    return {
        keys: [
            [0, from],
            [1, to]
        ],
        easing: name,
        lossy: false,
        maxError: 0,
        samples: 2,
        warnings: [],
        from,
        to
    };
}
function cubicBranch(context) {
    const { input, options, maxKeyframes, tolerance } = context;
    const x1 = finite(input.x1, 'x1');
    const y1 = finite(input.y1, 'y1');
    const x2 = finite(input.x2, 'x2');
    const y2 = finite(input.y2, 'y2');
    if (x1 < 0 || x1 > 1 || x2 < 0 || x2 > 1)
        throw new RangeError('cubic-bezier x coordinates must be between 0 and 1');
    const from = finite(input.from ?? options.from ?? 0, 'from');
    const to = finite(input.to ?? options.to ?? 1, 'to');
    const matched = Object.entries(builtinBeziers).find(([, value]) => value.every((coordinate, index) => Math.abs(coordinate - [x1, y1, x2, y2][index]) < 1e-6));
    if (matched)
        return {
            keys: [
                [0, from],
                [1, to]
            ],
            easing: matched[0],
            lossy: false,
            maxError: 0,
            samples: 2,
            warnings: [],
            from,
            to
        };
    const selected = chooseKeyCount(progress => from + (to - from) * cubicBezierCoordinate(cubicBezierProgress(progress, x1, x2), y1, y2), maxKeyframes, tolerance);
    const warnings = selected.maxError > tolerance ? [`cubic-bezier 在 ${maxKeyframes} 个关键帧内的误差 ${selected.maxError} 超过容差 ${tolerance}`] : [];
    return { keys: selected.keys, easing: 'linear', lossy: true, maxError: selected.maxError, samples: selected.keys.length, warnings, from, to };
}
function springBranch(context) {
    const { input, maxKeyframes, tolerance } = context;
    const spring = input;
    const from = finite(spring.from ?? 0, 'from');
    const to = finite(spring.to ?? 1, 'to');
    const initial = finite(spring.initial ?? 0, 'initial');
    const velocity = finite(spring.velocity ?? 1, 'velocity');
    const durationMs = finite(spring.durationMs ?? 1000, 'durationMs');
    if (durationMs <= 0)
        throw new RangeError('durationMs must be positive');
    const sampler = (progress) => from + (to - from) * solveSpring(spring, (progress * durationMs) / 1000, initial, velocity / durationMs);
    const selected = chooseKeyCount(sampler, maxKeyframes, tolerance);
    const warnings = ['弹簧已按固定采样展开为线性关键帧'];
    if (selected.maxError > tolerance)
        warnings.push(`弹簧在 ${maxKeyframes} 个关键帧内的误差 ${selected.maxError} 超过容差 ${tolerance}`);
    return { keys: selected.keys, easing: 'linear', lossy: true, maxError: selected.maxError, samples: selected.keys.length, warnings, from, to };
}
function pointsBranch(input, options, maxKeyframes) {
    const raw = input.keys ?? input.points;
    const normalized = normalizeKeys(raw, maxKeyframes);
    const warnings = normalized.lossy ? [`曲线超过 ${maxKeyframes} 个关键帧，已降采样（误差 ${normalized.maxError}）`] : [];
    return { keys: normalized.keys, easing: 'linear', lossy: normalized.lossy, maxError: normalized.maxError, samples: normalized.keys.length, warnings, from: options.from ?? 0, to: options.to ?? 1 };
}
function curveDraft(...args) {
    const [input, options, maxKeyframes, tolerance] = args;
    if (typeof input === 'string' || (isRecord(input) && input.type === 'easing'))
        return easingBranch(input, options);
    if (!isRecord(input))
        throw new RangeError(`Unsupported curve input: ${JSON.stringify(input)}`);
    const context = { input, options, maxKeyframes, tolerance };
    if (input.type === 'cubic-bezier')
        return cubicBranch(context);
    if (input.type === 'spring')
        return springBranch(context);
    if (input.type === 'points' || input.type === 'keys')
        return pointsBranch(input, options, maxKeyframes);
    throw new RangeError(`Unsupported curve input: ${JSON.stringify(input)}`);
}
/** Convert an authoring curve into a bounded, host-compatible track. */
export function convertCurve(input, options = {}) {
    const bounds = propertyBounds(options.property);
    const property = options.property ?? 'opacity';
    if (!Object.prototype.hasOwnProperty.call(VISUAL.properties, property) && options.property)
        throw new RangeError(`Unknown visual property: ${property}`);
    const maxKeyframes = Math.min(VISUAL.limits.keyframes, Math.max(2, Math.floor(options.maxKeyframes ?? 64)));
    const tolerance = finite(options.tolerance ?? 0.005, 'tolerance');
    if (tolerance < 0)
        throw new RangeError('tolerance must not be negative');
    const draft = curveDraft(input, options, maxKeyframes, tolerance);
    const bounded = applyBounds(draft.keys, bounds);
    const warnings = [...draft.warnings];
    if (bounded.clamped > 0)
        warnings.push(`有 ${bounded.clamped} 个值被裁剪到属性 ${property} 的允许范围`);
    return {
        track: { target: options.target ?? 'self.content', property, keys: bounded.keys, easing: draft.easing, mode: 'continuous' },
        report: { kind: curveKind(input), lossy: draft.lossy, maxError: draft.maxError, samples: draft.samples, warnings, source: input }
    };
}
const BUDGET_HINT_RATIO = 0.8;
function measurement(used, limit) {
    let ratio = 0;
    if (limit <= 0)
        ratio = used > 0 ? Infinity : 0;
    else
        ratio = used / limit;
    return { used, limit, ratio, remaining: Math.max(0, limit - used) };
}
function addMetric(...args) {
    const [metrics, name, used, limit] = args;
    metrics[name] = measurement(used, limit);
}
function asArray(value) {
    return Array.isArray(value) ? value : [];
}
function asRecord(value) {
    return isRecord(value) ? value : undefined;
}
function countKeys(value) {
    const item = asRecord(value);
    return item ? Object.keys(item).length : 0;
}
function sumLength(list, field) {
    let total = 0;
    for (const item of list)
        total += asArray(asRecord(item)?.[field]).length;
    return total;
}
function maxLength(list, field) {
    let max = 0;
    for (const item of list)
        max = Math.max(max, asArray(asRecord(item)?.[field]).length);
    return max;
}
function nodeDepth(nodes) {
    const inputs = new Map();
    for (const value of asArray(nodes)) {
        const node = asRecord(value);
        if (!node || typeof node.id !== 'string')
            continue;
        inputs.set(node.id, asArray(node.inputs).filter((item) => typeof item === 'string'));
    }
    const depths = new Map();
    const visiting = new Set();
    const visit = (id) => {
        const cached = depths.get(id);
        if (cached !== undefined)
            return cached;
        if (visiting.has(id))
            return 0;
        visiting.add(id);
        let deepest = 1;
        for (const input of inputs.get(id) ?? [])
            deepest = Math.max(deepest, visit(input) + 1);
        visiting.delete(id);
        depths.set(id, deepest);
        return deepest;
    };
    let max = 0;
    for (const id of inputs.keys())
        max = Math.max(max, visit(id));
    return max;
}
function treeSize(root) {
    const node = asRecord(root);
    if (!node)
        return { nodes: 0, depth: 0 };
    let nodes = 1;
    let depth = 1;
    for (const child of asArray(node.children)) {
        const size = treeSize(child);
        nodes += size.nodes;
        depth = Math.max(depth, size.depth + 1);
    }
    return { nodes, depth };
}
function inferCategory(document) {
    if (typeof document.accessibleName === 'string' || (document.root !== undefined && document.surface === undefined))
        return 'widgets';
    if (Array.isArray(document.tracks) || document.match !== undefined)
        return 'effects';
    if (typeof document.surface === 'string')
        return 'layouts';
    return 'presets';
}
function pushHint(...args) {
    const [hints, code, path, label, value] = args;
    if (value.ratio < BUDGET_HINT_RATIO && value.used <= value.limit)
        return;
    const over = value.used > value.limit;
    const severity = over ? 'error' : 'warning';
    const prefix = over ? '超出' : '接近';
    hints.push({
        severity,
        code,
        path,
        label,
        ...value,
        message: `${prefix}预算：${label} ${value.used}/${value.limit}（${Math.round(value.ratio * 100)}%）`
    });
}
function addEffectMetrics(document, metrics) {
    const tracks = asArray(document.tracks);
    const paths = asArray(document.paths);
    const masks = asArray(document.masks);
    const states = asRecord(document.states);
    const gestures = asArray(document.gestures);
    const limits = VISUAL.limits;
    addMetric(metrics, 'tracks', tracks.length, limits.tracks);
    addMetric(metrics, 'keyframes', sumLength(tracks, 'keys'), limits.keyframes);
    addMetric(metrics, 'nodes', asArray(document.nodes).length, limits.nodes);
    addMetric(metrics, 'depth', nodeDepth(document.nodes), limits.depth);
    addMetric(metrics, 'paths', paths.length, limits.paths);
    addMetric(metrics, 'pathPoints', maxLength(paths, 'points'), limits.pathPoints);
    addMetric(metrics, 'masks', masks.length, limits.masks);
    addMetric(metrics, 'gradientStops', maxLength(masks, 'stops'), limits.gradientStops);
    addMetric(metrics, 'states', asArray(states?.states).length, limits.states);
    addMetric(metrics, 'transitions', asArray(states?.transitions).length, limits.transitions);
    addMetric(metrics, 'gestures', gestures.length, limits.gestures);
    addMetric(metrics, 'bindings', sumLength(gestures, 'bindings'), limits.bindings);
}
function addWidgetMetrics(document, metrics) {
    const size = treeSize(document.root);
    const gestures = asArray(document.gestures);
    addMetric(metrics, 'layoutNodes', size.nodes, VISUAL.limits.layoutNodes);
    addMetric(metrics, 'depth', size.depth, VISUAL.limits.depth);
    addMetric(metrics, 'gestures', gestures.length, VISUAL.limits.gestures);
    addMetric(metrics, 'bindings', sumLength(gestures, 'bindings'), VISUAL.limits.bindings);
}
function addLayoutMetrics(document, metrics) {
    const breakpoints = asArray(document.breakpoints);
    const roots = [document.root, ...breakpoints.map(point => asRecord(point)?.root)];
    let nodes = 0;
    let depth = 0;
    for (const root of roots) {
        const size = treeSize(root);
        nodes += size.nodes;
        depth = Math.max(depth, size.depth);
    }
    addMetric(metrics, 'layoutNodes', nodes, VISUAL.limits.layoutNodes);
    addMetric(metrics, 'depth', depth, VISUAL.limits.depth);
    addMetric(metrics, 'breakpoints', breakpoints.length, VISUAL.limits.breakpoints);
}
function addPresetMetrics(document, metrics) {
    const variants = asArray(document.variants);
    let entries = Math.max(countKeys(document.bindings), countKeys(document.params));
    for (const variant of variants) {
        const item = asRecord(variant);
        if (!item)
            continue;
        entries = Math.max(entries, countKeys(item.bindings), countKeys(item.params));
    }
    addMetric(metrics, 'presetEntries', entries, VISUAL.limits.presetEntries);
    addMetric(metrics, 'variants', variants.length, VISUAL.limits.variants);
}
/** Estimate visual document budgets without duplicating the host validator. */
export function analyzeVisualBudget(document, category) {
    if (!isRecord(document))
        throw new TypeError('Visual document must be an object');
    const key = category ?? inferCategory(document);
    const metrics = {};
    addMetric(metrics, 'documentBytes', new TextEncoder().encode(JSON.stringify(document)).length, VISUAL.limits.documentBytes);
    addMetric(metrics, 'params', asArray(document.params).length, VISUAL.limits.params);
    if (key === 'effects')
        addEffectMetrics(document, metrics);
    else if (key === 'widgets')
        addWidgetMetrics(document, metrics);
    else if (key === 'layouts') {
        if (isVisualDerivedLayoutDocument(document)) {
            const expanded = expandVisualLayoutDocument(document);
            if (expanded.ok)
                addLayoutMetrics(expanded.document, metrics);
            else
                addMetric(metrics, 'layoutNodes', 0, VISUAL.limits.layoutNodes);
        }
        else
            addLayoutMetrics(document, metrics);
    }
    else
        addPresetMetrics(document, metrics);
    const hints = [];
    for (const [name, value] of Object.entries(metrics))
        pushHint(hints, `visual.${name}`, `document.${name}`, `视觉文档 ${name}`, value);
    return { category: key, metrics, hints };
}
function usesPrefix(inspection, prefix) {
    return [...(inspection.drivers ?? []), ...(inspection.inputs ?? [])].some(name => name.startsWith(prefix));
}
/** Resolve preview degradation choices without synthesizing unavailable data. */
export function previewScenario(scenario, inspection = {}) {
    const fixedClock = scenario.fixedClock !== false;
    const cover = scenario.cover !== false;
    const bands = scenario.bands === true;
    const gpu = scenario.gpu !== false;
    const reducedMotion = scenario.reducedMotion === true;
    const longText = scenario.longText === true;
    const inputs = {};
    const reasons = [];
    if (fixedClock)
        reasons.push('fixed-clock');
    if (!cover) {
        reasons.push('no-cover');
        if (usesPrefix(inspection, 'artwork.'))
            inputs['artwork.snapshot'] = 0;
    }
    if (!bands && usesPrefix(inspection, 'audio.'))
        reasons.push('no-audio-bands');
    if (!gpu)
        reasons.push('no-gpu');
    if (reducedMotion)
        reasons.push('reduced-motion');
    if (longText)
        reasons.push('long-text');
    const mode = fixedClock || !gpu ? 'base' : 'auto';
    return { inputs, fallbackReasons: reasons, mode, hideCover: !cover, fixedClock, reducedMotion, longText };
}
