// Browser-safe bundle of the same host compiler, sampler and executor used by
// the application. The preview server never carries a second implementation.
export {compileVisualDocument, compileVisualEffect, compileVisualGestures, compileVisualWidget, rgbaToCss, validateVisualAction, visualActionSpec} from '../../src/features/visual/compiler.ts'
export {VisualFrameScheduler, compiledPathCss, evaluateCompiledNodes, getSharedVisualScheduler, maskCss, sampleCompiledEffect, sampleCompiledPath, sampleCompiledTrack} from '../../src/features/visual/sampler.ts'
export {
  VisualRuntimeError,
  VisualWriterRegistry,
  composeVisualCssGroup,
  createVisualWriterRegistry,
  cssEasingForVisualEasing,
  easingValue,
  formatVisualColor,
  getSharedVisualWriterRegistry,
  isVisualEasing,
  mixVisualColor,
  parseVisualColor,
  prefersReducedMotion,
  reducedMotionKeepsProperty,
  visualPropertyForWaapi,
  visualPropertyGroup,
  visualPropertySpec
} from '../../src/features/visual/motion.ts'
export {createVisualEffectExecutor} from '../../src/features/visual/executor.ts'
