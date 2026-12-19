import React, { useCallback } from 'react';
import { notifications } from '@mantine/notifications';
import {
  ToastContext,
  type ToastType,
  type ToastAction,
  type ToastOptions
} from './toastContextDef';

export {
  type ToastType,
  type ToastAction,
  type ToastOptions,
  type ToastItem,
  type ToastContextValue
} from './toastContextDef';

function mapTypeToColor(type: ToastType): string {
  switch (type) {
    case 'success':
      return 'statusGreen';
    case 'error':
      return 'statusRed';
    case 'warning':
      return 'statusAmber';
    case 'info':
    default:
      return 'refinedBlue';
  }
}

export const ToastProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const dismissToast = useCallback((id: string) => {
    notifications.hide(id);
  }, []);

  const showToast = useCallback(
    ({
      id = Math.random().toString(36).substring(2, 9),
      title,
      message,
      type = 'info',
      durationMs = 5000
    }: ToastOptions) => {
      notifications.show({
        id,
        title: title || undefined,
        message,
        color: mapTypeToColor(type),
        autoClose: durationMs > 0 ? durationMs : false
      });
      return id;
    },
    []
  );

  const showSuccess = useCallback(
    (message: string, action?: ToastAction) =>
      showToast({ message, type: 'success', action }),
    [showToast]
  );

  const showError = useCallback(
    (message: string) => showToast({ message, type: 'error', durationMs: 7000 }),
    [showToast]
  );

  const showWarning = useCallback(
    (message: string, action?: ToastAction) =>
      showToast({ message, type: 'warning', action }),
    [showToast]
  );

  const showInfo = useCallback(
    (message: string, action?: ToastAction) => showToast({ message, type: 'info', action }),
    [showToast]
  );

  return (
    <ToastContext.Provider
      value={{
        showToast,
        showSuccess,
        showError,
        showWarning,
        showInfo,
        dismissToast
      }}
    >
      {children}
    </ToastContext.Provider>
  );
};
