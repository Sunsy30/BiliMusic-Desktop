import {DialogScrollRegion} from '../shared/DialogScrollRegion'
import type {SharedDialogProps} from '../shared/SharedDialog'
import {LargeDialog} from './LargeDialog'

export function renderLargeSharedDialog({title, description, onClose, children, className = '', canClose, scrollLayout, presentation, dismissible, scroll, footer, initialFocus, onRequestClose, restoreFocus, fallbackFocus}: SharedDialogProps) {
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
      className={className}
      presentation={presentation}
      dismissible={dismissible}
      scroll={scroll}
      footer={scrollLayout ? undefined : footer}
      initialFocus={initialFocus}
      restoreFocus={restoreFocus}
      fallbackFocus={fallbackFocus}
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
