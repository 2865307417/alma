import { useEffect, useState, useCallback } from 'react';
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { cn } from '@/lib/utils';

interface PluginConfirmDialogRequest {
    requestId: string;
    message: string;
    title?: string;
    confirmLabel?: string;
    cancelLabel?: string;
    type?: 'info' | 'warning' | 'danger';
}

export function PluginConfirmModal() {
    const [request, setRequest] = useState<PluginConfirmDialogRequest | null>(null);

    useEffect(() => {
        const cleanup = window.pluginConfirmDialog?.onShow((req: PluginConfirmDialogRequest) => {
            setRequest(req);
        });
        return cleanup;
    }, []);

    const handleConfirm = useCallback(() => {
        if (request) {
            window.pluginConfirmDialog?.respond(request.requestId, true);
            setRequest(null);
        }
    }, [request]);

    const handleCancel = useCallback(() => {
        if (request) {
            window.pluginConfirmDialog?.respond(request.requestId, false);
            setRequest(null);
        }
    }, [request]);

    const getConfirmButtonClass = () => {
        switch (request?.type) {
            case 'danger':
                return 'bg-destructive text-destructive-foreground hover:bg-destructive/90';
            case 'warning':
                return 'bg-yellow-500 text-white hover:bg-yellow-600';
            default:
                return '';
        }
    };

    return (
        <AlertDialog open={!!request} onOpenChange={open => !open && handleCancel()}>
            <AlertDialogContent>
                <AlertDialogHeader>
                    <AlertDialogTitle>{request?.title || 'Confirm'}</AlertDialogTitle>
                    <AlertDialogDescription>{request?.message}</AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                    <AlertDialogCancel onClick={handleCancel}>{request?.cancelLabel || 'Cancel'}</AlertDialogCancel>
                    <AlertDialogAction onClick={handleConfirm} className={cn(getConfirmButtonClass())}>
                        {request?.confirmLabel || 'Confirm'}
                    </AlertDialogAction>
                </AlertDialogFooter>
            </AlertDialogContent>
        </AlertDialog>
    );
}
