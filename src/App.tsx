import { useEffect, useState, useCallback } from 'react';
import { HashRouter, Routes, Route, useLocation } from 'react-router-dom';
import { SWRConfig } from 'swr';
import '@/App.css';
import { Main } from '@/pages/Main';
import { Chat } from '@/pages/Chat';
import { SettingsWindow } from '@/pages/SettingsWindow';
import { QuickChat } from '@/pages/QuickChat';
import { Layout } from '@/components/Layout';
import { ChatLayout } from '@/components/ChatLayout';
import { PersistentSidebar } from '@/components/PersistentSidebar';
import { PostHogPageView } from '@/components/PostHogPageView';
import { ThemeProvider } from '@/contexts/ThemeContext';
import { TooltipProvider } from '@/components/ui/tooltip';
import { Toaster } from 'sonner';
import { RevealProvider } from '@/contexts/RevealContext';
import { useReveal } from '@/contexts/useRevealContext';
import { PromptAppsProvider } from '@/contexts/PromptAppsContext';
import { SidebarProvider } from '@/contexts/SidebarContext';
import { ArtifactPanelProvider } from '@/contexts/ArtifactPanelContext';
import { ArtifactWorkspaceProvider } from '@/contexts/ArtifactWorkspaceContext';
import { ChristmasProvider } from '@/contexts/ChristmasContext';
import { PlatformProvider } from '@/contexts/PlatformContext';
import { PromptAppsModals } from '@/components/prompt-apps/PromptAppsModals';
import { PluginInputBoxModal } from '@/components/PluginInputBoxModal';
import { PluginQuickPickModal } from '@/components/PluginQuickPickModal';
import { PluginConfirmModal } from '@/components/PluginConfirmModal';
import { PluginNotificationListener } from '@/components/PluginNotificationListener';
import { swrConfig } from '@/lib/swr-config';
import { cn } from '@/lib/utils';
import { OnboardingOverlay } from '@/components/OnboardingOverlay';
import { PostHogProvider, isPostHogConfigured, getPostHogConfig } from '@/lib/observability';
import { settingsApiService } from '@/services/settingsApiService';

// Component that conditionally renders the persistent sidebar based on route
function MainLayoutWithSidebar() {
    const location = useLocation();
    const showSidebar = !location.pathname.startsWith('/settings') && !location.pathname.startsWith('/quick-chat');

    return (
        <>
            {showSidebar && <PersistentSidebar />}
            <Routes>
                <Route path="/settings" element={<SettingsWindow />} />
                <Route path="/quick-chat" element={<QuickChat />} />
                <Route
                    path="*"
                    element={
                        <Routes>
                            <Route
                                path="/"
                                element={
                                    <Layout>
                                        <Main />
                                    </Layout>
                                }
                            />
                            <Route
                                path="/chat/:threadId"
                                element={
                                    <ChatLayout>
                                        <Chat />
                                    </ChatLayout>
                                }
                            />
                            <Route
                                path="/chat"
                                element={
                                    <ChatLayout>
                                        <Chat />
                                    </ChatLayout>
                                }
                            />
                        </Routes>
                    }
                />
            </Routes>
        </>
    );
}

function AppContent() {
    const [isLoading, setIsLoading] = useState(true);
    const [isMainVisible, setIsMainVisible] = useState(false);
    const [isOnboardingVisible, setIsOnboardingVisible] = useState(false);
    const { startReveal, hideAllImmediately } = useReveal();

    useEffect(() => {
        // Load onboarding state from database
        const loadOnboardingState = async () => {
            try {
                const settings = await settingsApiService.loadSettings();
                const dismissed = settings.onboarding?.dismissed ?? false;
                setIsMainVisible(dismissed);
                setIsOnboardingVisible(!dismissed);
                if (dismissed) {
                    // If onboarding was already completed, start fast reveal animation
                    startReveal(true);
                } else {
                    hideAllImmediately();
                }
            } catch (error) {
                console.error('Failed to load onboarding state:', error);
                // On error, show main content to avoid blocking user
                setIsMainVisible(true);
                setIsOnboardingVisible(false);
                startReveal(true);
            } finally {
                setIsLoading(false);
            }
        };

        loadOnboardingState();
    }, [hideAllImmediately, startReveal]);

    const handleRevealMain = () => {
        setIsMainVisible(true);
    };

    const handleOnboardingComplete = useCallback(async () => {
        try {
            const settings = await settingsApiService.loadSettings();
            settings.onboarding = { dismissed: true };
            await settingsApiService.saveSettings(settings);
        } catch (error) {
            console.error('Failed to save onboarding state:', error);
        }

        setIsOnboardingVisible(false);
        setIsMainVisible(true);
        // Start reveal animation after onboarding has completely faded out
        startReveal();
    }, [startReveal]);

    useEffect(() => {
        if (typeof window === 'undefined') {
            return;
        }

        let spacePressCount = 0;
        let resetTimer: number | undefined;

        const resetSequence = () => {
            spacePressCount = 0;
            if (resetTimer) {
                window.clearTimeout(resetTimer);
                resetTimer = undefined;
            }
        };

        const handleKeyDown = (event: KeyboardEvent) => {
            if (isOnboardingVisible || event.repeat) {
                resetSequence();
                return;
            }

            const target = event.target as HTMLElement | null;
            if (target) {
                const tagName = target.tagName?.toLowerCase();
                if (tagName === 'input' || tagName === 'textarea' || target.isContentEditable) {
                    resetSequence();
                    return;
                }
            }

            const isSpace = event.code === 'Space' || event.key === ' ';
            if (isSpace) {
                spacePressCount += 1;

                if (spacePressCount >= 7) {
                    resetSequence();
                    hideAllImmediately();
                    setIsOnboardingVisible(true);
                    setIsMainVisible(false);
                    return;
                }

                if (resetTimer) {
                    window.clearTimeout(resetTimer);
                }
                resetTimer = window.setTimeout(() => {
                    resetSequence();
                }, 1500);
            } else if (!event.metaKey && !event.ctrlKey && !event.altKey) {
                resetSequence();
            }
        };

        window.addEventListener('keydown', handleKeyDown);

        return () => {
            window.removeEventListener('keydown', handleKeyDown);
            if (resetTimer) {
                window.clearTimeout(resetTimer);
            }
        };
    }, [isOnboardingVisible, hideAllImmediately]);

    if (isLoading) {
        return <div className="h-screen bg-background" />;
    }

    return (
        <div className="relative h-screen">
            <HashRouter>
                <PostHogPageView />
                <div className={cn('h-full transition-opacity duration-700 ease-in-out', isMainVisible ? 'opacity-100' : 'pointer-events-none opacity-0')}>
                    <MainLayoutWithSidebar />
                </div>

                {/* Global modals - must be inside HashRouter for navigation to work */}
                <PromptAppsModals />
            </HashRouter>

            {isOnboardingVisible && <OnboardingOverlay onBeginReveal={handleRevealMain} onComplete={handleOnboardingComplete} />}
        </div>
    );
}

function AppWithProviders() {
    // Initial revealed state is false; AppContent will update it after loading settings from DB
    return (
        <PlatformProvider>
            <SWRConfig value={swrConfig}>
                <ThemeProvider>
                    <TooltipProvider delayDuration={300}>
                        <RevealProvider initialRevealed={false}>
                            <PromptAppsProvider>
                                <SidebarProvider>
                                    <ArtifactPanelProvider>
                                        <ArtifactWorkspaceProvider>
                                            <ChristmasProvider>
                                                <AppContent />
                                                <Toaster position="top-center" theme="system" />
                                                <PluginInputBoxModal />
                                                <PluginQuickPickModal />
                                                <PluginConfirmModal />
                                                <PluginNotificationListener />
                                            </ChristmasProvider>
                                        </ArtifactWorkspaceProvider>
                                    </ArtifactPanelProvider>
                                </SidebarProvider>
                            </PromptAppsProvider>
                        </RevealProvider>
                    </TooltipProvider>
                </ThemeProvider>
            </SWRConfig>
        </PlatformProvider>
    );
}

export function App() {
    // Wrap with PostHogProvider only if configured
    if (isPostHogConfigured()) {
        const { apiKey, options } = getPostHogConfig();
        return (
            <PostHogProvider apiKey={apiKey} options={options}>
                <AppWithProviders />
            </PostHogProvider>
        );
    }

    return <AppWithProviders />;
}
