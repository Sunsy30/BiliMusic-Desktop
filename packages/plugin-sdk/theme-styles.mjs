import { PluginError } from './contract.mjs';
/** Public, versioned component surfaces a theme may style. */
export const THEME_PARTS = Object.freeze({
    button: Object.freeze(['primary', 'secondary', 'ghost', 'danger', 'plain']),
    card: Object.freeze(['featured', 'group', 'item', 'plain']),
    cover: Object.freeze(['artwork', 'avatar', 'thumbnail']),
    select: Object.freeze([]),
    menu: Object.freeze(['select', 'actions', 'sheet']),
    option: Object.freeze([])
});
export const THEME_STYLE_STATES = Object.freeze(['hover', 'active', 'focus-visible', 'disabled', 'selected', 'pressed', 'expanded']);
/** Colours a declaration may reference. They resolve through the active theme mode. */
export const THEME_STYLE_COLORS = Object.freeze({
    background: '--theme-background',
    surface: '--theme-surface',
    'surface-raised': '--theme-surface-raised',
    text: '--theme-text',
    'text-muted': '--theme-text-muted',
    border: '--theme-border',
    accent: '--theme-accent',
    'on-accent': '--theme-on-accent',
    brand: '--theme-brand',
    'on-brand': '--theme-on-brand',
    shadow: '--theme-shadow',
    danger: '--theme-danger',
    warning: '--theme-warning',
    success: '--theme-success',
    focus: '--theme-focus',
    selection: '--theme-selection'
});
export const THEME_STYLE_LIMITS = Object.freeze({
    rules: 96,
    declarationsPerRule: 24,
    declarations: 512,
    value: 160,
    source: 16 * 1024
});
function invalid() {
    throw new PluginError('invalid_argument', 'Invalid plugin theme styles');
}
const words = (value) => value.trim().split(/\s+/).filter(Boolean);
const colorPattern = /^var\((--theme-(?:background|surface|surface-raised|text|text-muted|border|accent|on-accent|brand|on-brand|shadow|danger|warning|success|focus|selection))\)$/;
function color(value) {
    const trimmed = value.trim();
    if (trimmed === 'transparent' || trimmed === 'currentColor')
        return trimmed;
    return colorPattern.test(trimmed) ? trimmed : undefined;
}
const pxPattern = /^(-?(?:\d+|\d*\.\d+))px$/;
function length(value, min, max) {
    const trimmed = value.trim();
    if (trimmed === '0')
        return '0';
    const match = pxPattern.exec(trimmed);
    if (!match)
        return undefined;
    const number = Number(match[1]);
    if (!Number.isFinite(number) || number < min || number > max)
        return undefined;
    return `${number}px`;
}
const numberPattern = /^-?(?:\d+|\d*\.\d+)$/;
function unitNumber(value, [min, max, unit]) {
    const trimmed = value.trim();
    if (!trimmed.endsWith(unit))
        return undefined;
    const raw = trimmed.slice(0, -unit.length);
    if (!numberPattern.test(raw))
        return undefined;
    const number = Number(raw);
    if (!Number.isFinite(number) || number < min || number > max)
        return undefined;
    return `${number}${unit}`;
}
const lengths = (min, max, [countMin, countMax]) => value => {
    const parts = words(value);
    if (parts.length < countMin || parts.length > countMax)
        return undefined;
    const normalized = parts.map(part => length(part, min, max));
    return normalized.every(Boolean) ? normalized.join(' ') : undefined;
};
const colorList = (countMin, countMax) => value => {
    const parts = words(value);
    if (parts.length < countMin || parts.length > countMax)
        return undefined;
    const normalized = parts.map(color);
    return normalized.every(Boolean) ? normalized.join(' ') : undefined;
};
const borderStyles = new Set(['none', 'solid', 'dashed', 'dotted', 'double']);
function borderStyleList(value) {
    const parts = words(value);
    if (!parts.length || parts.length > 4 || !parts.every(part => borderStyles.has(part)))
        return undefined;
    return parts.join(' ');
}
const borderWidthList = lengths(0, 8, [1, 4]);
const radiusList = lengths(0, 32, [1, 4]);
const radiusSingle = value => length(value, 0, 32);
const paddingList = lengths(0, 48, [1, 4]);
const marginList = lengths(0, 48, [1, 4]);
const gapList = lengths(0, 48, [1, 2]);
const sizeValue = lengths(0, 96, [1, 1]);
function borderShorthand(value) {
    const parts = words(value);
    if (parts.length !== 3)
        return undefined;
    let width, style, paint;
    for (const part of parts) {
        if (width === undefined && length(part, 0, 8))
            width = length(part, 0, 8);
        else if (style === undefined && borderStyles.has(part))
            style = part;
        else if (paint === undefined && color(part))
            paint = color(part);
        else
            return undefined;
    }
    return width && style && paint ? `${width} ${style} ${paint}` : undefined;
}
function shadowLayer(layer) {
    const parts = words(layer);
    const inset = parts[0] === 'inset';
    if (inset)
        parts.shift();
    if (parts.length < 3 || parts.length > 6)
        return undefined;
    const paintIndex = parts.findIndex(part => color(part) !== undefined);
    if (paintIndex < 0)
        return undefined;
    const paint = color(parts[paintIndex]);
    const lengthsOnly = parts.filter((_, index) => index !== paintIndex);
    if (lengthsOnly.length < 2 || lengthsOnly.length > 4)
        return undefined;
    const values = [length(lengthsOnly[0], -32, 32), length(lengthsOnly[1], -32, 32), lengthsOnly[2] !== undefined ? length(lengthsOnly[2], 0, 32) : undefined, lengthsOnly[3] !== undefined ? length(lengthsOnly[3], -16, 32) : undefined];
    for (let index = 0; index < lengthsOnly.length; index++) {
        if (values[index] === undefined)
            return undefined;
    }
    const rendered = values.filter((item) => item !== undefined);
    return `${inset ? 'inset ' : ''}${rendered.join(' ')} ${paint}`;
}
function shadow(value) {
    const trimmed = value.trim();
    if (trimmed === 'none')
        return 'none';
    const layers = trimmed.split(',').map(layer => layer.trim());
    if (layers.length < 1 || layers.length > 2)
        return undefined;
    const normalized = [];
    for (const layer of layers) {
        const parsed = shadowLayer(layer);
        if (!parsed)
            return undefined;
        normalized.push(parsed);
    }
    return normalized.join(', ');
}
function skipSpaces(text, index) {
    let cursor = index;
    while (cursor < text.length && /\s/.test(text.charAt(cursor)))
        cursor++;
    return cursor;
}
function identifierEnd(text, index) {
    let cursor = index;
    while (cursor < text.length && /[a-zA-Z]/.test(text.charAt(cursor)))
        cursor++;
    return cursor;
}
function argumentEnd(text, index) {
    let cursor = index;
    while (cursor < text.length && text.charAt(cursor) !== ')') {
        if (text.charAt(cursor) === '(')
            return undefined;
        cursor++;
    }
    return cursor < text.length ? cursor : undefined;
}
function nextTransformCall(text, index) {
    let cursor = index;
    if (cursor > 0) {
        const skipped = skipSpaces(text, cursor);
        if (skipped === cursor)
            return undefined;
        cursor = skipped;
    }
    const nameStart = cursor;
    cursor = identifierEnd(text, cursor);
    if (cursor === nameStart || text.charAt(cursor) !== '(')
        return undefined;
    const end = argumentEnd(text, cursor + 1);
    if (end === undefined)
        return undefined;
    return { call: { fn: text.slice(nameStart, cursor), raw: text.slice(cursor + 1, end).trim() }, next: end + 1 };
}
function transformCalls(text) {
    const calls = [];
    let index = 0;
    while (index < text.length) {
        const parsed = nextTransformCall(text, index);
        if (!parsed)
            return undefined;
        calls.push(parsed.call);
        if (calls.length > 4)
            return undefined;
        index = parsed.next;
    }
    return calls.length ? calls : undefined;
}
function transformCall({ fn, raw }) {
    const args = [];
    for (const commaPart of raw.split(',')) {
        const segment = commaPart.trim();
        if (!segment)
            return undefined;
        args.push(...segment.split(/\s+/));
    }
    if (fn === 'translateX' || fn === 'translateY') {
        if (args.length !== 1)
            return undefined;
        const value = length(args[0], -24, 24);
        return value === undefined ? undefined : `${fn}(${value})`;
    }
    if (fn === 'translate') {
        if (args.length < 1 || args.length > 2)
            return undefined;
        const values = args.map(arg => length(arg, -24, 24));
        return values.some(item => item === undefined) ? undefined : `translate(${values.join(', ')})`;
    }
    if (fn === 'scale')
        return scaleCall(args);
    if (fn === 'rotate')
        return rotateCall(args);
    return undefined;
}
function scaleCall(args) {
    if (args.length !== 1 || !numberPattern.test(args[0]))
        return undefined;
    const factor = Number(args[0]);
    return Number.isFinite(factor) && factor >= 0.8 && factor <= 1.2 ? `scale(${factor})` : undefined;
}
function rotateCall(args) {
    if (args.length !== 1 || !args[0].endsWith('deg'))
        return undefined;
    const angle = Number(args[0].slice(0, -3));
    return Number.isFinite(angle) && angle >= -10 && angle <= 10 ? `rotate(${angle}deg)` : undefined;
}
function transform(value) {
    const trimmed = value.trim();
    if (trimmed === 'none')
        return 'none';
    const calls = transformCalls(trimmed);
    if (!calls)
        return undefined;
    const parts = [];
    for (const call of calls) {
        const parsed = transformCall(call);
        if (!parsed)
            return undefined;
        parts.push(parsed);
    }
    return parts.join(' ');
}
const transitionProperties = new Set(['transform', 'box-shadow', 'background-color', 'color', 'border-color']);
const transitionTimings = new Set(['ease', 'linear', 'ease-in', 'ease-out', 'ease-in-out']);
function duration(raw) {
    if (!raw.endsWith('ms') && !raw.endsWith('s'))
        return undefined;
    const unit = raw.endsWith('ms') ? 'ms' : 's';
    const text = raw.slice(0, -unit.length);
    if (!numberPattern.test(text))
        return undefined;
    const number = Number(text);
    if (!Number.isFinite(number) || number < 0)
        return undefined;
    const limit = unit === 'ms' ? 300 : 0.3;
    if (number > limit)
        return undefined;
    return `${number}${unit}`;
}
function transitionItem(item) {
    const parts = words(item);
    if (parts.length < 2 || parts.length > 3)
        return undefined;
    const property = parts[0];
    if (!transitionProperties.has(property))
        return undefined;
    const time = duration(parts[1]);
    if (!time)
        return undefined;
    const timing = parts[2];
    if (timing !== undefined && !transitionTimings.has(timing))
        return undefined;
    return `${property} ${time}${timing ? ' ' + timing : ''}`;
}
function transition(value) {
    const items = value.split(',').map(item => item.trim());
    if (!items.length || items.length > 3)
        return undefined;
    const normalized = [];
    for (const item of items) {
        const parsed = transitionItem(item);
        if (!parsed)
            return undefined;
        normalized.push(parsed);
    }
    return normalized.join(', ');
}
function textTransform(value) {
    const trimmed = value.trim();
    return ['none', 'uppercase', 'lowercase', 'capitalize'].includes(trimmed) ? trimmed : undefined;
}
function textDecoration(value) {
    const parts = words(value);
    const allowed = new Set(['none', 'underline', 'overline', 'line-through']);
    if (!parts.length || parts.length > 3 || !parts.every(part => allowed.has(part)))
        return undefined;
    if (parts.includes('none') && parts.length > 1)
        return undefined;
    return parts.join(' ');
}
function letterSpacing(value) {
    const trimmed = value.trim();
    if (trimmed === 'normal')
        return 'normal';
    return unitNumber(trimmed, [-2, 4, 'px']) ?? unitNumber(trimmed, [-0.1, 0.2, 'em']);
}
function lineHeight(value) {
    const trimmed = value.trim();
    if (trimmed === 'normal')
        return 'normal';
    const px = unitNumber(trimmed, [10, 64, 'px']);
    if (px)
        return px;
    if (!numberPattern.test(trimmed))
        return undefined;
    const number = Number(trimmed);
    return Number.isFinite(number) && number >= 0.8 && number <= 3 ? String(number) : undefined;
}
const selectors = {
    hover: ':hover',
    active: ':active',
    'focus-visible': ':focus-visible',
    disabled: ':is(:disabled, [aria-disabled="true"])',
    selected: '[aria-selected="true"]',
    pressed: '[aria-pressed="true"]',
    expanded: '[aria-expanded="true"]'
};
const normalizers = {
    color,
    background: color,
    'background-color': color,
    border: borderShorthand,
    'border-top': borderShorthand,
    'border-right': borderShorthand,
    'border-bottom': borderShorthand,
    'border-left': borderShorthand,
    'border-color': colorList(1, 4),
    'border-style': borderStyleList,
    'border-width': borderWidthList,
    'border-radius': radiusList,
    'border-top-left-radius': radiusSingle,
    'border-top-right-radius': radiusSingle,
    'border-bottom-right-radius': radiusSingle,
    'border-bottom-left-radius': radiusSingle,
    'box-shadow': shadow,
    padding: paddingList,
    'padding-top': paddingList,
    'padding-right': paddingList,
    'padding-bottom': paddingList,
    'padding-left': paddingList,
    margin: marginList,
    'margin-top': marginList,
    'margin-right': marginList,
    'margin-bottom': marginList,
    'margin-left': marginList,
    gap: gapList,
    'row-gap': gapList,
    'column-gap': gapList,
    'min-height': sizeValue,
    'min-width': sizeValue,
    'font-weight': value => {
        const trimmed = value.trim();
        if (trimmed === 'normal' || trimmed === 'bold')
            return trimmed;
        return /^[1-9]00$/.test(trimmed) ? trimmed : undefined;
    },
    'letter-spacing': letterSpacing,
    'text-transform': textTransform,
    'text-decoration': textDecoration,
    'line-height': lineHeight,
    transform,
    transition
};
const allowedProperties = new Set(Object.keys(normalizers));
const ruleKeys = new Set(['part', 'variant', 'states', 'declarations']);
const stateSet = new Set(THEME_STYLE_STATES);
const partVariants = (part) => new Set(THEME_PARTS[part]);
function normalizeStates(value) {
    if (value === undefined)
        return undefined;
    if (!Array.isArray(value) || !value.length || value.length > THEME_STYLE_STATES.length)
        invalid();
    if (!value.every(state => typeof state === 'string' && stateSet.has(state)))
        invalid();
    if (new Set(value).size !== value.length)
        invalid();
    return [...value];
}
function normalizeDeclarations(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input))
        invalid();
    const entries = Object.entries(input);
    if (!entries.length || entries.length > THEME_STYLE_LIMITS.declarationsPerRule)
        invalid();
    const output = {};
    for (const [property, raw] of entries) {
        if (!allowedProperties.has(property) || typeof raw !== 'string' || !raw.trim() || raw.length > THEME_STYLE_LIMITS.value)
            invalid();
        const normalized = normalizers[property]?.(raw);
        if (normalized === undefined)
            invalid();
        output[property] = normalized;
    }
    return output;
}
function normalizeRule(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input))
        invalid();
    const rule = input;
    if (Object.keys(rule).some(key => !ruleKeys.has(key)))
        invalid();
    const part = rule.part;
    if (typeof part !== 'string' || !Object.hasOwn(THEME_PARTS, part))
        invalid();
    const variant = rule.variant;
    if (variant !== undefined && (typeof variant !== 'string' || !partVariants(part).has(variant)))
        invalid();
    const states = normalizeStates(rule.states);
    return {
        part: part,
        ...(variant !== undefined ? { variant: variant } : {}),
        ...(states ? { states } : {}),
        declarations: normalizeDeclarations(rule.declarations)
    };
}
/** Validate, normalise and bound the declarative component styles of a theme. */
export function validateThemeStyles(input) {
    if (!Array.isArray(input) || input.length > THEME_STYLE_LIMITS.rules)
        invalid();
    let declarations = 0;
    const rules = input.map(normalizeRule);
    for (const rule of rules) {
        declarations += Object.keys(rule.declarations).length;
        if (declarations > THEME_STYLE_LIMITS.declarations)
            invalid();
    }
    return rules;
}
function selector(rule) {
    const base = `:root[data-extension-theme] [data-theme-part="${rule.part}"]` + (rule.variant ? `[data-theme-variant="${rule.variant}"]` : '');
    const states = (rule.states ?? []).map(state => selectors[state]).join('');
    return `${base}${states}:not([data-host-trusted]):not([data-host-trusted] *)`;
}
/** Compile validated rules to the scoped stylesheet applied by the host. */
export function renderThemeStyles(rules) {
    const validated = validateThemeStyles(rules);
    if (!validated.length)
        return '';
    const body = validated
        .map(rule => `${selector(rule)}{${Object.entries(rule.declarations)
        .map(([property, value]) => `${property}:${value}`)
        .join(';')}}`)
        .join('');
    const motion = ':root[data-extension-theme] [data-theme-part]:not([data-host-trusted]):not([data-host-trusted] *)';
    return body + `@media (prefers-reduced-motion: reduce){${motion}{transition-duration:0.01ms !important;transition-delay:0ms !important;animation-duration:0.01ms !important;}}`;
}
