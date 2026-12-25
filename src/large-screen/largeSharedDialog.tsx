import {DialogScrollRegion} from '../shared/DialogScrollRegion'
import type {SharedDialogProps} from '../shared/SharedDialog'
import {LargeDialog} from './LargeDialog'

export function renderLargeSharedDialog({title, description, onClose, children, className = '', layerClassName, canClose, scrollLayout, presentation, dismissible, scroll, footer, initialFocus, onRequestClose, onExit, exitLabel, restoreFocus, fallbackFocus, trusted}: SharedDialogProps) {
  const close =
    canClose && !onRequestClose
      ? () => {
          if (canClose()) onClose()
        }
      : onClose
  return (
    <LargeDialog
      title={title}
      description={description}
      onClose={close}
      onRequestClose={onRequestClose}
      onExit={onExit}
      exitLabel={exitLabel}
      className={className}
      layerClassName={layerClassName}
      presentation={presentation}
      dismissible={dismissible}
      scroll={scroll}
      footer={scrollLayout ? undefined : footer}
      initialFocus={initialFocus}
      restoreFocus={restoreFocus}
      fallbackFocus={fallbackFocus}
      trusted={trusted}
    >
      {scrollLayout ? (
        <>
          <DialogScrollRegion label={scrollLayout.label}>{children}</DialogScrollRegion>
          <footer className={scrollLayout.footerClassName ? `dialog-scroll-footer ${scrollLayout.footerClassName}` : 'dialog-scroll-footer'}>{scrollLayout.footer}</footer>
        </>
      ) : (
        children
      )}
    </LargeDialog>
  )
}
