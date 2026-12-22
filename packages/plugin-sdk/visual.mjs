export { VISUAL, VISUAL_BUILTIN_LAYOUTS, VISUAL_LAYOUT_DERIVATION_MIN_APP, VISUAL_MIN_APP, VISUAL_OPTIONS_MIN_APP, expandVisualLayoutDocument, getVisualBuiltinLayout, isVisualDerivedLayoutDocument, isVisualHostControl, listVisualBuiltinLayouts, parseVisualBuiltinLayoutReference, parseVisualPresetOptions, resolveVisualBuiltinLayout, visualBuiltinLayoutReference, visualDocumentMinimumApp, visualVersionAtLeast } from './contract.mjs';
/** Authoring helpers return their input unchanged; the host contract validates the serialized document. */
export function defineEffect(document) {
    return document;
}
/** Authoring helper for a layout document. */
export function defineLayout(document) {
    return document;
}
/** Authoring helper for a standard UI widget document. */
export function defineWidget(document) {
    return document;
}
/** Authoring helper for a preset document. */
export function definePreset(document) {
    return document;
}
/** Authoring helper for a visual track. */
export function defineTrack(track) {
    return track;
}
/** Authoring helper for a visual parameter. */
export function defineParam(param) {
    return param;
}
/** Authoring helper for a bounded visual operation node. */
export function defineNode(node) {
    return node;
}
/** Authoring helper for a visual path geometry. */
export function definePath(path) {
    return path;
}
/** Authoring helper for a visual mask. */
export function defineMask(mask) {
    return mask;
}
/** Authoring helper for a visual gesture binding. */
export function defineGesture(gesture) {
    return gesture;
}
/** Authoring helper for a visual state machine. */
export function defineStates(states) {
    return states;
}
