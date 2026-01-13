import { useEffect, useState, useCallback } from 'react';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import { cn } from '@/lib/utils';

interface QuickPickItem {
    label: string;
    description?: string;
    detail?: string;
    value: unknown;
}

interface PluginQuickPickRequest {
    requestId: string;
    items: QuickPickItem[];
    title?: string;
    placeholder?: string;
    canSelectMany?: boolean;
}

export function PluginQuickPickModal() {
    const [request, setRequest] = useState<PluginQuickPickRequest | null>(null);
    const [hoveredIndex, setHoveredIndex] = useState<number>(-1);

    useEffect(() => {
        const cleanup = window.pluginQuickPick?.onShow((req: PluginQuickPickRequest) => {
            setRequest(req);
            setHoveredIndex(-1);
        });
        return cleanup;
    }, []);

    // Handle keyboard navigation
    useEffect(() => {
        if (!request) return;

        const handleKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'ArrowDown') {
                e.preventDefault();
                setHoveredIndex(prev => (prev + 1) % request.items.length);
            } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setHoveredIndex(prev => (prev - 1 + request.items.length) % request.items.length);
            } else if (e.key === 'Enter' && hoveredIndex >= 0) {
                e.preventDefault();
                handleSelect(request.items[hoveredIndex]);
            }
        };

        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [request, hoveredIndex]);

    const handleSelect = useCallback(
        (item: QuickPickItem) => {
            if (request) {
                console.log('[QuickPick] Selected item:', item.label, 'value:', item.value);
                window.pluginQuickPick?.respond(request.requestId, item.value);
                setRequest(null);
            }
        },
        [request]
    );

    const handleCancel = useCallback(() => {
        if (request) {
            window.pluginQuickPick?.respond(request.requestId, null);
            setRequest(null);
        }
    }, [request]);

    return (
        <Dialog open={!!request} onOpenChange={open => !open && handleCancel()}>
            <DialogContent className="sm:max-w-md p-0 gap-0 overflow-hidden">
                <DialogHeader className="px-4 pt-4 pb-2">
                    <DialogTitle>{request?.title || 'Select an option'}</DialogTitle>
                    {request?.placeholder && <DialogDescription>{request.placeholder}</DialogDescription>}
                </DialogHeader>
                <div className="max-h-[300px] overflow-y-auto">
                    {request?.items.map((item, index) => (
                        <div
                            key={index}
                            className={cn('px-4 py-2 cursor-pointer transition-colors', 'hover:bg-muted', hoveredIndex === index && 'bg-muted')}
                            onClick={() => handleSelect(item)}
                            onMouseEnter={() => setHoveredIndex(index)}
                        >
                            <div className="font-medium">{item.label}</div>
                            {item.description && <div className="text-sm text-muted-foreground">{item.description}</div>}
                            {item.detail && <div className="text-xs text-muted-foreground mt-1">{item.detail}</div>}
                        </div>
                    ))}
                </div>
            </DialogContent>
        </Dialog>
    );
}
