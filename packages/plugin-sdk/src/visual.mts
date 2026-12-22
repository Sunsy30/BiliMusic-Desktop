import type {
  Platform,
  VisualCapability,
  VisualDriver,
  VisualEasing,
  VisualGestureEvent,
  VisualGestureKind,
  VisualHostControl,
  VisualHostRefCategory,
  VisualHostReference,
  VisualIntent,
  VisualMaskKind,
  VisualNodeOp,
  VisualParamType,
  VisualPathKind,
  VisualProperty,
  VisualRole,
  VisualStateEvent,
  VisualSurface
} from './sdk.mjs'

export {
  VISUAL,
  VISUAL_BUILTIN_LAYOUTS,
  VISUAL_LAYOUT_DERIVATION_MIN_APP,
  VISUAL_MIN_APP,
  VISUAL_OPTIONS_MIN_APP,
  expandVisualLayoutDocument,
  getVisualBuiltinLayout,
  isVisualDerivedLayoutDocument,
  isVisualHostControl,
  listVisualBuiltinLayouts,
  parseVisualBuiltinLayoutReference,
  parseVisualPresetOptions,
  resolveVisualBuiltinLayout,
  visualBuiltinLayoutReference,
  visualDocumentMinimumApp,
  visualVersionAtLeast
} from './contract.mjs'
export type {
  ResolvedVisualBuiltinLayout,
  VisualBuiltinLayoutRecord,
  VisualBuiltinLayoutRegion,
  VisualCategory,
  VisualDocumentValidationContext,
  VisualOptionBinding,
  VisualOptionCondition,
  VisualOptionDeclaration,
  VisualLayoutExpansionOptions,
  VisualLayoutExpansionReason,
  VisualLayoutExpansionResult,
  VisualLayoutManifestContext
} from './contract.mjs'

/** A scalar or color value that can be used as a visual parameter default. */
export type VisualScalar = number | boolean | string

/** A bounded numeric, color, boolean, enum or string parameter declaration. */
export type VisualParamDeclaration = {
  id: string
  type: VisualParamType
  label?: string
  default?: VisualScalar
  min?: number
  max?: number
  step?: number
  unit?: 'ratio' | 'px' | 'deg' | 'ms' | 'none'
  values?: readonly string[]
  maxLength?: number
}

/** A finite operation node in an effect's bounded value graph. */
export type VisualNodeDeclaration = {
  id: string
  op: VisualNodeOp
  value?: number | string
  name?: string
  seed?: number
  inputs?: readonly string[]
  min?: number
  max?: number
  outMin?: number
  outMax?: number
}

/** A single point in an effect coordinate system. */
export type VisualPoint = readonly [number, number]

type VisualPathBase = {id: string}
export type VisualPathDeclaration =
  | (VisualPathBase & {kind: 'line'; from: VisualPoint; to: VisualPoint})
  | (VisualPathBase & {kind: 'polyline'; points: readonly VisualPoint[]})
  | (VisualPathBase & {kind: 'arc'; center: VisualPoint; radius: number; startAngle: number; endAngle: number; clockwise?: boolean})
  | (VisualPathBase & {kind: 'circle'; center: VisualPoint; radius: number})
  | (VisualPathBase & {kind: 'ellipse'; center: VisualPoint; radiusX: number; radiusY: number})
  | (VisualPathBase & {kind: 'rect'; x: number; y: number; width: number; height: number})
  | (VisualPathBase & {kind: 'cubic'; from: VisualPoint; control1: VisualPoint; control2: VisualPoint; to: VisualPoint})
  | (VisualPathBase & {kind: 'quadratic'; from: VisualPoint; control: VisualPoint; to: VisualPoint})

/** A two-stop or multi-stop color ramp used by gradient masks. */
export type VisualGradientStop = {at: number; color: string}

export type VisualMaskDeclaration =
  | {id: string; kind: 'rect' | 'ellipse'; x: number; y: number; width: number; height: number}
  | {id: string; kind: 'path'; path: string; fillRule?: 'nonzero' | 'evenodd'}
  | {id: string; kind: 'linear-gradient'; from: VisualPoint; to: VisualPoint; stops: readonly VisualGradientStop[]}
  | {id: string; kind: 'radial-gradient'; center: VisualPoint; radius: number; stops: readonly VisualGradientStop[]}

/** An explicit finite state machine allowed inside an effect or widget. */
export type VisualStateMachineDeclaration = {
  initial: string
  states: readonly string[]
  transitions: readonly {from: string; to: string; on: VisualStateEvent}[]
}

/** A continuous or discrete animation track sampled by the host clock. */
export type VisualTrackDeclaration = {
  id?: string
  target: string
  property: VisualProperty
  keys: readonly (readonly [time: number, value: number | string])[]
  easing?: VisualEasing
  mode?: 'continuous' | 'discrete'
  offset?: number
  stagger?: number
  repeat?: number
  direction?: 'forward' | 'reverse' | 'alternate'
}

export type VisualGestureMappingDeclaration = {
  input: 'value' | 'delta' | 'progress' | 'angle' | 'distance' | 'velocity' | 'step'
  inMin: number
  inMax: number
  outMin: number
  outMax: number
  clamp?: boolean
  deadzone?: number
  step?: number
}

export type VisualGestureBindingDeclaration = {
  event: VisualGestureEvent
  action: string
  mapping?: VisualGestureMappingDeclaration
  value?: VisualScalar
}

export type VisualGestureDeclaration = {
  id: string
  kind: VisualGestureKind
  axis?: 'x' | 'y' | 'angle' | 'radial'
  deadzone?: number
  thresholdPx?: number
  continuous?: boolean
  bindings: readonly VisualGestureBindingDeclaration[]
}

type VisualDocumentCommon = {
  schema: 1
  capabilities?: readonly VisualCapability[]
  platforms?: readonly Platform[]
}

/** A data-only effect document targeting a host visual role. */
export type VisualEffectDocument = VisualDocumentCommon & {
  match: {role: VisualRole; intent?: VisualIntent; surface?: VisualSurface; region?: string}
  driver: VisualDriver
  fallback?: 'host' | 'none'
  params?: readonly VisualParamDeclaration[]
  nodes?: readonly VisualNodeDeclaration[]
  paths?: readonly VisualPathDeclaration[]
  masks?: readonly VisualMaskDeclaration[]
  states?: VisualStateMachineDeclaration
  tracks: readonly VisualTrackDeclaration[]
  gestures?: readonly VisualGestureDeclaration[]
}

/** A layout node declaration. The default requiredAction remains string for existing authors; use VisualStrictLayoutNodeDeclaration for host-control narrowing. */
export type VisualLayoutNodeDeclaration<RequiredAction extends string = string> = {
  type: 'row' | 'column' | 'stack' | 'grid' | 'absolute' | 'region' | 'component' | 'widget' | 'space' | 'canvas'
  id?: string
  grow?: number
  width?: number
  height?: number
  minWidth?: number
  maxWidth?: number
  minHeight?: number
  maxHeight?: number
  safeArea?: boolean
  clip?: boolean
  gap?: 'none' | 'small' | 'medium' | 'large' | number
  padding?: 'none' | 'small' | 'medium' | 'large' | number
  align?: 'start' | 'center' | 'end' | 'stretch'
  justify?: 'start' | 'center' | 'end' | 'between'
  wrap?: boolean
  columns?: number
  minColumnWidth?: number
  anchor?: 'top-left' | 'top' | 'top-right' | 'left' | 'center' | 'right' | 'bottom-left' | 'bottom' | 'bottom-right'
  accept?: VisualRole | readonly VisualRole[]
  optional?: boolean
  /** Host expansion marker for a region hidden by a derived `hide` adjustment. */
  hidden?: boolean
  requiredAction?: RequiredAction
  ref?: string
  params?: Readonly<Record<string, VisualScalar>>
  children?: readonly VisualLayoutNodeDeclaration<RequiredAction>[]
}

/** Strict opt-in layout node declaration that limits requiredAction to published host controls. */
export type VisualStrictLayoutNodeDeclaration = VisualLayoutNodeDeclaration<VisualHostControl>

export type VisualLayoutBreakpointDeclaration = {
  minWidth: number
  maxWidth?: number
  root: VisualLayoutNodeDeclaration
}

/** Authoring input for a versioned host built-in layout base. */
export type VisualBuiltinLayoutReference = {
  kind?: 'builtin'
  surface: VisualSurface
  version: number
  reference?: string
}

/** Alias for the authoring input of a versioned host built-in layout base. */
export type VisualBuiltinLayoutBaseInput = VisualBuiltinLayoutReference

/** A derived layout adjustment. Move keeps the legacy optional before/after shape for existing authors. */
export type VisualLayoutDerivedAdjustment = {op: 'replace'; region: string; node: VisualLayoutNodeDeclaration} | {op: 'hide'; region: string} | {op: 'remove'; region: string} | {op: 'move'; region: string; before?: string; after?: string}

/** Strict opt-in derived layout adjustment that requires exactly one move anchor and published host controls. */
export type VisualStrictLayoutDerivedAdjustment = {op: 'replace'; region: string; node: VisualStrictLayoutNodeDeclaration} | {op: 'hide'; region: string} | {op: 'remove'; region: string} | {op: 'move'; region: string; before: string; after?: never} | {op: 'move'; region: string; after: string; before?: never}

/** A layout tree assembled by the host for one surface or device breakpoint. */
export type VisualLayoutDocument = VisualDocumentCommon & {
  surface: VisualSurface
  root: VisualLayoutNodeDeclaration
  presentation?: import('./contract.mjs').LayoutPresentation
  breakpoints?: readonly VisualLayoutBreakpointDeclaration[]
}

export type VisualStrictLayoutBreakpointDeclaration = {
  minWidth: number
  maxWidth?: number
  root: VisualStrictLayoutNodeDeclaration
}

/** Strict opt-in layout document using strict node declarations. */
export type VisualStrictLayoutDocument = VisualDocumentCommon & {
  surface: VisualSurface
  root: VisualStrictLayoutNodeDeclaration
  presentation?: import('./contract.mjs').LayoutPresentation
  breakpoints?: readonly VisualStrictLayoutBreakpointDeclaration[]
}

/** A single-level derived layout based on a published host built-in layout. */
export type VisualLayoutDerivedDocument = VisualDocumentCommon & {
  schema: 1
  surface: VisualSurface
  base: VisualBuiltinLayoutReference | string
  adjustments: readonly VisualLayoutDerivedAdjustment[]
}

/** Strict opt-in derived layout using strict node and adjustment declarations. */
export type VisualStrictLayoutDerivedDocument = VisualDocumentCommon & {
  schema: 1
  surface: VisualSurface
  base: VisualBuiltinLayoutReference | string
  adjustments: readonly VisualStrictLayoutDerivedAdjustment[]
}

export type VisualLayoutDocumentInput = VisualLayoutDocument | VisualLayoutDerivedDocument

export type VisualStrictLayoutDocumentInput = VisualStrictLayoutDocument | VisualStrictLayoutDerivedDocument

/** A standard UI widget document with layout root and optional gestures. */
export type VisualWidgetDocument = VisualDocumentCommon & {
  accessibleName: string
  surface?: VisualSurface
  surfaces?: readonly VisualSurface[]
  regions?: readonly string[]
  focusable?: boolean
  minSize?: {width: number; height: number}
  idealSize?: {width: number; height: number}
  params?: readonly VisualParamDeclaration[]
  root: VisualLayoutNodeDeclaration
  gestures?: readonly VisualGestureDeclaration[]
}

export type VisualPresetVariantDeclaration = {
  platforms: readonly Platform[]
  layout?: string
  bindings?: Readonly<Record<string, string>>
  params?: Readonly<Record<string, VisualScalar>>
}

/** A composition preset referencing only public contributions and scalars. */
export type VisualPresetDocument = VisualDocumentCommon & {
  layout?: string
  bindings?: Readonly<Record<string, string>>
  params?: Readonly<Record<string, VisualScalar>>
  variants?: readonly VisualPresetVariantDeclaration[]
  options?: readonly import('./contract.mjs').VisualOptionDeclaration[]
}

export type VisualDocumentByCategory = {
  effects: VisualEffectDocument
  layouts: VisualLayoutDocumentInput
  widgets: VisualWidgetDocument
  presets: VisualPresetDocument
}

/** A mask declaration or a referenced mask name. */
export type VisualMaskReference = string

/** Authoring helpers return their input unchanged; the host contract validates the serialized document. */
export function defineEffect(document: VisualEffectDocument): VisualEffectDocument {
  return document
}

/** Authoring helper for a layout document. */
export function defineLayout<T extends VisualLayoutDocumentInput>(document: T): T {
  return document
}

/** Authoring helper for a standard UI widget document. */
export function defineWidget(document: VisualWidgetDocument): VisualWidgetDocument {
  return document
}

/** Authoring helper for a preset document. */
export function definePreset(document: VisualPresetDocument): VisualPresetDocument {
  return document
}

/** Authoring helper for a visual track. */
export function defineTrack(track: VisualTrackDeclaration): VisualTrackDeclaration {
  return track
}

/** Authoring helper for a visual parameter. */
export function defineParam(param: VisualParamDeclaration): VisualParamDeclaration {
  return param
}

/** Authoring helper for a bounded visual operation node. */
export function defineNode(node: VisualNodeDeclaration): VisualNodeDeclaration {
  return node
}

/** Authoring helper for a visual path geometry. */
export function definePath(path: VisualPathDeclaration): VisualPathDeclaration {
  return path
}

/** Authoring helper for a visual mask. */
export function defineMask(mask: VisualMaskDeclaration): VisualMaskDeclaration {
  return mask
}

/** Authoring helper for a visual gesture binding. */
export function defineGesture(gesture: VisualGestureDeclaration): VisualGestureDeclaration {
  return gesture
}

/** Authoring helper for a visual state machine. */
export function defineStates(states: VisualStateMachineDeclaration): VisualStateMachineDeclaration {
  return states
}

export type {VisualCapability, VisualDriver, VisualEasing, VisualGestureEvent, VisualGestureKind, VisualHostControl, VisualHostRefCategory, VisualHostReference, VisualIntent, VisualMaskKind, VisualNodeOp, VisualParamType, VisualPathKind, VisualProperty, VisualRole, VisualStateEvent, VisualSurface}
