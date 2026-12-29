import { IconButton, Tooltip } from '@forgeax/view-components';
import { X } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';

import { useTranslation } from '../i18n';

export function HeaderPersistentStatusTooltip({
  title,
  description,
  action,
  statusAriaLabel,
  resetKey,
  defaultOpen = true,
  children,
}: {
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  statusAriaLabel: string;
  /** When this value changes, the banner opens again. */
  resetKey?: string;
  /** Set false when another surface (e.g. Scene overlay) owns the expanded error presentation. */
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(defaultOpen);

  useEffect(() => {
    setOpen(defaultOpen);
  }, [resetKey, defaultOpen]);

  useEffect(() => {
    const root = globalThis.document?.documentElement;
    if (!root || !open) return undefined;
    // Keep top-right error notices stacked below an open persistent header banner.
    root.style.setProperty('--fx-error-notice-top', '184px');
    return () => {
      root.style.removeProperty('--fx-error-notice-top');
    };
  }, [open]);

  if (!open) {
    return (
      <div className="fx-view-header__connection-status">
        <Tooltip
          placement="bottom"
          portaled
          title={title}
          description={description}
        >
          <span
            className="fx-view-header__status-slot"
            role="status"
            aria-live="polite"
            aria-label={statusAriaLabel}
            tabIndex={0}
          >
            {children}
          </span>
        </Tooltip>
      </div>
    );
  }

  return (
    <div className="fx-view-header__connection-status">
      <Tooltip
        open
        placement="bottom"
        portaled
        content={(
          <div className="fx-tooltip__content">
            <div className="fx-tooltip__header">
              <div className="fx-tooltip__title">{title}</div>
              <IconButton
                className="fx-tooltip__close"
                variant="quiet"
                size="compact"
                label={t('view.close')}
                icon={<X className="fx-icon" aria-hidden />}
                onClick={() => setOpen(false)}
              />
            </div>
            {description != null && description !== '' ? (
              <div className="fx-tooltip__description">{description}</div>
            ) : null}
            {action ? <div className="fx-tooltip__actions">{action}</div> : null}
          </div>
        )}
      >
        <span
          className="fx-view-header__status-slot"
          role="status"
          aria-live="polite"
          aria-label={statusAriaLabel}
          tabIndex={0}
        >
          {children}
        </span>
      </Tooltip>
    </div>
  );
}
