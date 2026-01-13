import { useEffect } from 'react';
import { toast } from 'sonner';

interface PluginNotificationRequest {
    message: string;
    type: 'info' | 'success' | 'warning' | 'error';
    duration?: number;
}

export function PluginNotificationListener() {
    useEffect(() => {
        const cleanup = window.pluginNotification?.onShow((request: PluginNotificationRequest) => {
            console.log('[Notification] Received:', request);
            const options = {
                duration: request.duration === 0 ? Infinity : request.duration || 5000,
            };

            switch (request.type) {
                case 'success':
                    toast.success(request.message, options);
                    break;
                case 'warning':
                    toast.warning(request.message, options);
                    break;
                case 'error':
                    toast.error(request.message, options);
                    break;
                case 'info':
                default:
                    toast.info(request.message, options);
                    break;
            }
        });
        return cleanup;
    }, []);

    return null;
}
