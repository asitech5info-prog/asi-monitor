import React, { useState, useEffect, useRef } from 'react';
import confetti from 'canvas-confetti';
import { DEFAULT_PAGES } from './data/defaultPages';
import HeaderBar from './components/HeaderBar';
import InputBar from './components/InputBar';
import StatsSummaryBar from './components/StatsSummaryBar';
import MonitorCard from './components/MonitorCard';
import SettingsModal from './components/SettingsModal';
import NotificationsModal from './components/NotificationsModal';
import EditPageModal from './components/EditPageModal';
import AddPageModal from './components/AddPageModal';
import HamburgerDrawer from './components/HamburgerDrawer';
import KeepNotesView from './components/KeepNotesView';
import AnalyticsView from './components/AnalyticsView';
import { fetchLiveFacebookData, extractPageNameFromUrl, parseFollowerText } from './utils/facebookParser';
import { formatExactFollowers } from './utils/formatters';
import { PlusCircle, RotateCcw, CheckCircle2, ArrowUpDown, Check } from 'lucide-react';

const STORAGE_KEY = 'asi_monitor_pages_v4';
const INITIALIZED_KEY = 'asi_monitor_init_done_v4';
const SETTING_REFRESH_INTERVAL_KEY = 'asi_monitor_refresh_interval';
const SETTING_LIVE_SIM_KEY = 'asi_monitor_live_sim';
const SETTING_META_TOKEN_KEY = 'asi_monitor_meta_token';
const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;

// Checks each page and resets 24-hour delta growth if 24 hours have elapsed
function applyGrowth24hReset(pagesList) {
  const now = Date.now();
  return pagesList.map(p => {
    const resetTime = p.growthResetAt 
      ? new Date(p.growthResetAt).getTime() 
      : (p.lastUpdated ? new Date(p.lastUpdated).getTime() : now);
    
    // Check if 24 hours have elapsed
    if (now - resetTime >= TWENTY_FOUR_HOURS_MS) {
      return {
        ...p,
        growth: 0,
        initialFollowers: p.followers,
        growthResetAt: new Date(now).toISOString()
      };
    }
    
    return {
      ...p,
      growthResetAt: p.growthResetAt || (p.lastUpdated || new Date(now).toISOString()),
      initialFollowers: p.initialFollowers ?? p.followers
    };
  });
}

// Apply a live Facebook fetch result to a page entry while maintaining 24h growth delta
function applyLiveUpdateToPage(page, live, now = Date.now()) {
  if (!live) return page;
  const resetTime = page.growthResetAt ? new Date(page.growthResetAt).getTime() : now;
  const is24hOver = now - resetTime >= TWENTY_FOUR_HOURS_MS;

  if (live.followers > 0) {
    const isFirstPlaceholderSync =
      page.source !== 'facebook_live' &&
      page.followers > 0 &&
      Math.abs(live.followers - page.followers) > Math.max(10000, page.followers * 0.5);

    const base = (is24hOver || isFirstPlaceholderSync)
      ? live.followers
      : (page.initialFollowers !== undefined && page.initialFollowers !== null ? page.initialFollowers : live.followers);

    return {
      ...page,
      followers: live.followers,
      initialFollowers: base,
      growth: (is24hOver || isFirstPlaceholderSync) ? 0 : Math.max(0, live.followers - base),
      growthResetAt: (is24hOver || isFirstPlaceholderSync)
        ? new Date(now).toISOString()
        : (page.growthResetAt || new Date(now).toISOString()),
      title: live.title || page.title,
      pfp: live.pfp || page.pfp,
      verified: Boolean(live.verified || page.verified),
      url: live.url || page.url,
      isLive: true,
      source: 'facebook_live',
      lastUpdated: new Date(now).toISOString()
    };
  }

  if (live.accessible) {
    return {
      ...page,
      title: live.title || page.title,
      pfp: live.pfp || page.pfp,
      verified: Boolean(live.verified || page.verified),
      url: live.url || page.url,
      lastUpdated: new Date(now).toISOString()
    };
  }

  return page;
}

export default function App() {
  // Load initial pages from localStorage or default mockup pages with 24h reset checked
  // If user removed pages, they stay removed!
  const [pages, setPages] = useState(() => {
    try {
      const isInitialized = localStorage.getItem(INITIALIZED_KEY);
      const saved = localStorage.getItem(STORAGE_KEY);
      if (isInitialized && saved !== null) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) {
          const normalized = parsed.map(p => ({
            ...p,
            followers: typeof p.followers === 'number' ? p.followers : parseFollowerText(p.followers)
          }));
          return applyGrowth24hReset(normalized);
        }
      }
      // First run only: save defaults
      localStorage.setItem(INITIALIZED_KEY, 'true');
      const defaultsWithReset = applyGrowth24hReset(DEFAULT_PAGES);
      localStorage.setItem(STORAGE_KEY, JSON.stringify(defaultsWithReset));
      return defaultsWithReset;
    } catch (e) {
      console.error('Error reading localStorage:', e);
      return applyGrowth24hReset(DEFAULT_PAGES);
    }
  });

  // Main navigation view: 'monitor' | 'notes'
  const [currentView, setCurrentView] = useState('monitor');
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [isReorderMode, setIsReorderMode] = useState(false);

  // Settings with persistent localStorage storage
  const [refreshInterval, setRefreshInterval] = useState(() => {
    try {
      const saved = localStorage.getItem(SETTING_REFRESH_INTERVAL_KEY);
      if (saved !== null) {
        const parsed = parseInt(saved, 10);
        if (!isNaN(parsed)) return parsed;
      }
    } catch (e) {
      console.error('Error reading refresh interval:', e);
    }
    return 10000; // default 10 seconds polling heartbeat
  });

  const [isLiveSimActive, setIsLiveSimActive] = useState(() => {
    try {
      const saved = localStorage.getItem(SETTING_LIVE_SIM_KEY);
      if (saved !== null) return saved === 'true';
    } catch (e) {
      console.error('Error reading live sim state:', e);
    }
    return false;
  });

  const [metaToken, setMetaToken] = useState(() => {
    try {
      return localStorage.getItem(SETTING_META_TOKEN_KEY) || '';
    } catch (e) {
      return '';
    }
  });
  
  // UI states
  const [isLoading, setIsLoading] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isNotificationsOpen, setIsNotificationsOpen] = useState(false);
  const [editingPage, setEditingPage] = useState(null);
  const [pendingAddPage, setPendingAddPage] = useState(null);
  
  // Floating Toast Notification state
  const [toast, setToast] = useState(null);
  const toastTimeoutRef = useRef(null);

  const showToast = (message = 'Refreshed', subtext = '') => {
    if (toastTimeoutRef.current) {
      clearTimeout(toastTimeoutRef.current);
    }
    setToast({ id: Date.now(), message, subtext });
    toastTimeoutRef.current = setTimeout(() => {
      setToast(null);
    }, 2400);
  };
  
  const [notifications, setNotifications] = useState([
    {
      id: 'notif-1',
      title: 'ASI Monitor Live',
      message: 'Real-time accurate Facebook follower tracking engine active.',
      time: 'Active'
    }
  ]);
  const [unreadNotifs, setUnreadNotifs] = useState(1);

  const scrollContainerRef = useRef(null);
  const pagesRef = useRef(pages);
  const metaTokenRef = useRef(metaToken);
  const isLiveSimActiveRef = useRef(isLiveSimActive);
  const pollCooldownRef = useRef(new Map());

  // Keep refs synced for async polling engine
  useEffect(() => {
    pagesRef.current = pages;
  }, [pages]);

  useEffect(() => {
    metaTokenRef.current = metaToken;
  }, [metaToken]);

  useEffect(() => {
    isLiveSimActiveRef.current = isLiveSimActive;
  }, [isLiveSimActive]);

  // Save pages to localStorage on change
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(pages));
    } catch (e) {
      console.error('Error saving pages:', e);
    }
  }, [pages]);

  // Persist settings to localStorage on change
  useEffect(() => {
    try {
      localStorage.setItem(SETTING_REFRESH_INTERVAL_KEY, refreshInterval.toString());
    } catch (e) {
      console.error('Error saving refresh interval:', e);
    }
  }, [refreshInterval]);

  useEffect(() => {
    try {
      localStorage.setItem(SETTING_LIVE_SIM_KEY, isLiveSimActive ? 'true' : 'false');
    } catch (e) {
      console.error('Error saving live sim setting:', e);
    }
  }, [isLiveSimActive]);

  useEffect(() => {
    try {
      localStorage.setItem(SETTING_META_TOKEN_KEY, metaToken);
    } catch (e) {
      console.error('Error saving meta token:', e);
    }
  }, [metaToken]);

  // Push new notification
  const addNotification = (title, message) => {
    const newNotif = {
      id: `notif-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
      title,
      message,
      time: 'Just now'
    };
    setNotifications(prev => [newNotif, ...prev.slice(0, 19)]);
    setUnreadNotifs(prev => prev + 1);
  };

  // Drag and drop index tracker
  const dragItemIndexRef = useRef(null);

  // Reorder page handlers
  const handleMoveToTop = (id) => {
    setPages(prev => {
      const idx = prev.findIndex(p => p.id === id);
      if (idx <= 0) return prev;
      const next = [...prev];
      const [item] = next.splice(idx, 1);
      next.unshift(item);
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      } catch (e) {
        console.error('Error saving pages:', e);
      }
      return next;
    });
    showToast('Reordered', 'Placed at top');
  };

  const handleMoveUp = (id) => {
    setPages(prev => {
      const idx = prev.findIndex(p => p.id === id);
      if (idx <= 0) return prev;
      const next = [...prev];
      const temp = next[idx - 1];
      next[idx - 1] = next[idx];
      next[idx] = temp;
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      } catch (e) {
        console.error('Error saving pages:', e);
      }
      return next;
    });
  };

  const handleMoveDown = (id) => {
    setPages(prev => {
      const idx = prev.findIndex(p => p.id === id);
      if (idx === -1 || idx >= prev.length - 1) return prev;
      const next = [...prev];
      const temp = next[idx + 1];
      next[idx + 1] = next[idx];
      next[idx] = temp;
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      } catch (e) {
        console.error('Error saving pages:', e);
      }
      return next;
    });
  };

  const handleMoveToBottom = (id) => {
    setPages(prev => {
      const idx = prev.findIndex(p => p.id === id);
      if (idx === -1 || idx >= prev.length - 1) return prev;
      const next = [...prev];
      const [item] = next.splice(idx, 1);
      next.push(item);
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      } catch (e) {
        console.error('Error saving pages:', e);
      }
      return next;
    });
    showToast('Reordered', 'Placed at bottom');
  };

  const handleDragStart = (e, index) => {
    dragItemIndexRef.current = index;
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = 'move';
    }
  };

  const handleDragOver = (e, index) => {
    e.preventDefault();
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = 'move';
    }
  };

  const handleDrop = (e, targetIndex) => {
    e.preventDefault();
    const sourceIndex = dragItemIndexRef.current;
    if (sourceIndex === null || sourceIndex === undefined || sourceIndex === targetIndex) return;
    setPages(prev => {
      const next = [...prev];
      const [moved] = next.splice(sourceIndex, 1);
      next.splice(targetIndex, 0, moved);
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      } catch (err) {
        console.error('Error saving reordered pages:', err);
      }
      return next;
    });
    dragItemIndexRef.current = null;
    showToast('Reordered', 'Updated page position');
  };

  // Handle URL input from search bar -> automatic live fetch from Facebook!
  const handleInputSubmit = async (inputStr) => {
    if (!inputStr || !inputStr.trim()) return;
    setIsLoading(true);
    let cleanInput = inputStr.trim();
    let customFollowers = null;

    try {
      // Check if user entered followers count alongside URL (e.g. "facebook.com/mypage 2354" or "facebook.com/mypage, 2,354")
      const followersMatch = cleanInput.match(/(?:,\s*|\s+)(?:followers?[:\s=]*)?([\d.,]+)\s*([KMBkmb])?(?:\s*followers?)?$/i);
      if (followersMatch && followersMatch[1]) {
        customFollowers = parseFollowerText(followersMatch[1] + (followersMatch[2] || ''));
        cleanInput = cleanInput.replace(followersMatch[0], '').trim();
      }

      const resolved = await fetchLiveFacebookData(cleanInput, metaToken);
      const finalFollowers = customFollowers !== null && customFollowers > 0 
        ? customFollowers 
        : (resolved?.followers && resolved.followers > 0 ? resolved.followers : 0);

      if (finalFollowers > 0) {
        const nowIso = new Date().toISOString();
        const newPage = {
          id: `page-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
          title: resolved?.title || extractPageNameFromUrl(cleanInput),
          handle: (resolved?.title || extractPageNameFromUrl(cleanInput)).toLowerCase().replace(/\s+/g, ''),
          url: resolved?.url || cleanInput,
          pfp: resolved?.pfp || `https://api.dicebear.com/7.x/identicon/svg?seed=${encodeURIComponent(cleanInput)}`,
          followers: finalFollowers,
          initialFollowers: finalFollowers,
          growth: 0,
          growthResetAt: nowIso,
          verified: resolved?.verified || false,
          isLive: Boolean(resolved?.isLive),
          lastUpdated: nowIso,
          source: resolved?.isLive ? 'facebook_live' : 'manual'
        };

        setPages(prev => [newPage, ...prev]);
        addNotification(`Added: ${newPage.title}`, `Monitoring ${formatExactFollowers(finalFollowers)} live followers.`);

        confetti({
          particleCount: 50,
          spread: 70,
          origin: { y: 0.25 }
        });

        if (scrollContainerRef.current) {
          scrollContainerRef.current.scrollTo({ top: 0, behavior: 'smooth' });
        }
      } else {
        // Fallback: Profile has hidden follower count or could not be scraped automatically
        const fallbackTitle = resolved?.title || extractPageNameFromUrl(cleanInput);
        setPendingAddPage({
          id: `page-${Date.now()}`,
          title: fallbackTitle,
          handle: fallbackTitle.toLowerCase().replace(/\s+/g, ''),
          url: resolved?.url || cleanInput,
          pfp: resolved?.pfp || '',
          followers: customFollowers || 2354,
          growth: 0,
          verified: Boolean(resolved?.verified),
          accessible: Boolean(resolved?.accessible)
        });
      }
    } catch (error) {
      console.warn('Handling page link fallback:', error);
      const fallbackTitle = extractPageNameFromUrl(cleanInput);
      setPendingAddPage({
        id: `page-${Date.now()}`,
        title: fallbackTitle,
        handle: fallbackTitle.toLowerCase().replace(/\s+/g, ''),
        url: cleanInput,
        pfp: '',
        followers: customFollowers || 2354,
        growth: 0,
        verified: false
      });
    } finally {
      setIsLoading(false);
    }
  };

  // Confirm adding page from modal with exact readings
  const handleConfirmAdd = (newPage) => {
    const finalFollowers = Number(newPage.followers) || 2354;
    const nowIso = new Date().toISOString();
    const pageToAdd = {
      ...newPage,
      followers: finalFollowers,
      initialFollowers: finalFollowers,
      growth: 0,
      growthResetAt: nowIso,
      isLive: Boolean(newPage.isLive),
      source: newPage.source || 'manual',
      lastUpdated: nowIso
    };
    setPages(prev => [pageToAdd, ...prev]);
    setPendingAddPage(null);
    addNotification(`Added: ${pageToAdd.title}`, `Monitoring ${formatExactFollowers(pageToAdd.followers)} exact followers.`);
    
    confetti({
      particleCount: 45,
      spread: 60,
      origin: { y: 0.25 }
    });

    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  // Delete page permanently (persists empty list if all deleted)
  const handleDeletePage = (id) => {
    setPages(prev => {
      const target = prev.find(p => p.id === id);
      if (target) {
        addNotification(`Removed: ${target.title}`, `Page removed from monitor.`);
      }
      const updated = prev.filter(p => p.id !== id);
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(updated));
        localStorage.setItem(INITIALIZED_KEY, 'true');
      } catch (e) {
        console.error('Error saving deleted page:', e);
      }
      return updated;
    });
  };

  // Refresh single page live from Facebook
  const handleRefreshSingle = async (page) => {
    if (!page.url) return;
    showToast('Syncing...', page.title);
    const now = Date.now();
    try {
      const live = await fetchLiveFacebookData(page.url, metaToken);
      if (live && (live.followers > 0 || live.accessible)) {
        setPages(prev => prev.map(p => p.id === page.id ? applyLiveUpdateToPage(p, live, now) : p));
        if (live.followers > 0) {
          showToast('Live Synced', `${live.title || page.title}: ${formatExactFollowers(live.followers)}`);
          addNotification('Refreshed', `${live.title || page.title}: ${formatExactFollowers(live.followers)} live followers.`);
        } else {
          showToast('Profile Synced', live.title || page.title);
          addNotification('Refreshed', `${live.title || page.title} profile info updated (public follower count hidden).`);
        }
        return;
      }
    } catch (e) {
      console.warn('Refresh error:', e.message);
    }

    showToast('Check Complete', page.title);
    addNotification('Refreshed', `${page.title} check completed.`);
  };

  // Force refresh all monitored pages live from Facebook
  const handleForceRefreshAll = async () => {
    if (isRefreshing) return;
    setIsRefreshing(true);
    const snapshot = pagesRef.current;
    showToast('Syncing...', `Checking ${snapshot.length} monitored ${snapshot.length === 1 ? 'page' : 'pages'}`);
    const now = Date.now();
    try {
      const resultsMap = new Map();
      for (let i = 0; i < snapshot.length; i += 3) {
        const batch = snapshot.slice(i, i + 3);
        const settled = await Promise.allSettled(
          batch.map(async (page) => {
            if (!page.url) return null;
            const live = await fetchLiveFacebookData(page.url, metaTokenRef.current);
            return { id: page.id, live };
          })
        );
        for (const item of settled) {
          if (item.status === 'fulfilled' && item.value && item.value.live) {
            resultsMap.set(item.value.id, item.value.live);
          }
        }
      }

      let liveCount = 0;
      for (const live of resultsMap.values()) {
        if (live.followers > 0) liveCount++;
      }

      if (resultsMap.size > 0) {
        setPages(prev => prev.map(p => {
          const live = resultsMap.get(p.id);
          return live ? applyLiveUpdateToPage(p, live, now) : p;
        }));
      }

      if (liveCount > 0) {
        showToast('Live Synced', `${liveCount} of ${snapshot.length} pages updated`);
        addNotification('Refreshed', `${liveCount} of ${snapshot.length} pages updated live from Facebook.`);
      } else {
        showToast('Refreshed', 'Sync check completed');
        addNotification('Refreshed', `Checked ${snapshot.length} pages.`);
      }
    } catch (e) {
      console.warn('Sync all error:', e);
    } finally {
      setTimeout(() => setIsRefreshing(false), 600);
    }
  };

  // Real-Time Polling Engine: periodically queries Facebook live stats for all monitored pages
  // and maintains the 24-hour growth reset boundary
  useEffect(() => {
    // Check 24-hour growth reset periodically
    const check24hBoundary = () => {
      setPages(prev => {
        const now = Date.now();
        let changed = false;
        const checked = prev.map(p => {
          const resetTime = p.growthResetAt ? new Date(p.growthResetAt).getTime() : now;
          if (now - resetTime >= TWENTY_FOUR_HOURS_MS) {
            changed = true;
            return {
              ...p,
              growth: 0,
              initialFollowers: p.followers,
              growthResetAt: new Date(now).toISOString()
            };
          }
          return p;
        });
        return changed ? checked : prev;
      });
    };

    const resetIntervalTimer = setInterval(check24hBoundary, 30000);

    if (refreshInterval === 0 && !isLiveSimActive) {
      return () => clearInterval(resetIntervalTimer);
    }

    let cancelled = false;
    let isTickInFlight = false;

    const runPollTick = async () => {
      if (cancelled || isTickInFlight) return;
      const snapshot = pagesRef.current;
      if (!snapshot || snapshot.length === 0) return;

      isTickInFlight = true;

      try {
        const applySinglePageOutcome = (pageId, live, simInc) => {
          if (cancelled) return;
          const now = Date.now();
          const currentPage = pagesRef.current.find(p => p.id === pageId);
          if (!currentPage) return;

          let nextCandidate = currentPage;
          if (live && (live.followers > 0 || live.accessible)) {
            nextCandidate = applyLiveUpdateToPage(currentPage, live, now);
          }

          if (simInc > 0 && (!live || live.followers === 0 || live.followers === currentPage.followers)) {
            const nextFollowers = (Number(nextCandidate.followers) || 0) + simInc;
            nextCandidate = {
              ...nextCandidate,
              followers: nextFollowers,
              growth: (Number(nextCandidate.growth) || 0) + simInc,
              isLive: true,
              lastUpdated: new Date(now).toISOString()
            };
          }

          const followersChanged = nextCandidate.followers !== currentPage.followers;
          const metaChanged =
            nextCandidate.title !== currentPage.title ||
            nextCandidate.pfp !== currentPage.pfp ||
            nextCandidate.verified !== currentPage.verified ||
            nextCandidate.url !== currentPage.url ||
            nextCandidate.isLive !== currentPage.isLive;

          if (!followersChanged && !metaChanged) return;

          setPages(prev => prev.map(p => {
            if (p.id !== pageId) return p;
            let updated = live && (live.followers > 0 || live.accessible) ? applyLiveUpdateToPage(p, live, now) : p;
            if (simInc > 0 && (!live || live.followers === 0 || live.followers === p.followers)) {
              const nextFollowers = (Number(updated.followers) || 0) + simInc;
              updated = {
                ...updated,
                followers: nextFollowers,
                growth: (Number(updated.growth) || 0) + simInc,
                isLive: true,
                lastUpdated: new Date(now).toISOString()
              };
            }
            return updated;
          }));

          if (followersChanged) {
            const delta = nextCandidate.followers - currentPage.followers;
            addNotification(
              nextCandidate.title,
              `${delta > 0 ? '+' : ''}${formatExactFollowers(delta)} followers (${formatExactFollowers(nextCandidate.followers)})`
            );
          }
        };

        if (refreshInterval > 0) {
          const pollCandidates = snapshot.filter(page => {
            if (!page.url) return false;
            const until = pollCooldownRef.current.get(page.id) || 0;
            return Date.now() >= until;
          });

          for (let i = 0; i < pollCandidates.length; i += 3) {
            if (cancelled) return;
            const batch = pollCandidates.slice(i, i + 3);
            await Promise.allSettled(
              batch.map(async (page) => {
                if (cancelled) return;
                const live = await fetchLiveFacebookData(page.url, metaTokenRef.current);
                if (live && live.followers > 0) {
                  pollCooldownRef.current.delete(page.id);
                } else if (live && (live.noPublicCount || !live.accessible)) {
                  // Re-check profiles without public follower counts every 60s instead of every 2s
                  pollCooldownRef.current.set(page.id, Date.now() + 60000);
                }
                const simInc =
                  isLiveSimActiveRef.current &&
                  (!live || live.followers === 0 || live.followers === page.followers) &&
                  Math.random() < 0.65
                    ? Math.floor(Math.random() * 4) + 1
                    : 0;
                applySinglePageOutcome(page.id, live, simInc);
              })
            );
          }

          if (isLiveSimActiveRef.current) {
            for (const page of snapshot) {
              const until = pollCooldownRef.current.get(page.id) || 0;
              if (Date.now() < until && Math.random() < 0.65) {
                applySinglePageOutcome(page.id, null, Math.floor(Math.random() * 4) + 1);
              }
            }
          }
        } else if (isLiveSimActiveRef.current) {
          for (const page of snapshot) {
            if (Math.random() < 0.65) {
              applySinglePageOutcome(page.id, null, Math.floor(Math.random() * 4) + 1);
            }
          }
        }
      } catch (err) {
        console.warn('[Real-Time Poll Error]:', err.message);
      } finally {
        isTickInFlight = false;
      }
    };

    const initialTimer = refreshInterval > 0 ? setTimeout(runPollTick, 600) : null;
    const tickTimer = setInterval(runPollTick, refreshInterval > 0 ? refreshInterval : 5000);

    return () => {
      cancelled = true;
      if (initialTimer) clearTimeout(initialTimer);
      clearInterval(tickTimer);
      clearInterval(resetIntervalTimer);
    };
  }, [refreshInterval, metaToken, isLiveSimActive]);

  // Reset to default mockup pages
  const handleResetDefaults = () => {
    const defaultsWithReset = applyGrowth24hReset(DEFAULT_PAGES);
    setPages(defaultsWithReset);
    try {
      localStorage.setItem(INITIALIZED_KEY, 'true');
      localStorage.setItem(STORAGE_KEY, JSON.stringify(defaultsWithReset));
    } catch (e) {
      console.error('Error saving defaults:', e);
    }
    showToast('Refreshed', 'Restored default sample pages');
    addNotification('Refreshed', 'Restored default sample pages.');
  };

  // Save edited page
  const handleSaveEdit = (updatedPage) => {
    const nextFollowers = Number(updatedPage.followers) || 0;
    const nextGrowth = Number(updatedPage.growth) || 0;
    setPages(prev => prev.map(p => p.id === updatedPage.id ? {
      ...updatedPage,
      followers: nextFollowers,
      growth: nextGrowth,
      initialFollowers: nextFollowers - nextGrowth,
      growthResetAt: updatedPage.growthResetAt || new Date().toISOString()
    } : p));
    addNotification(`Updated: ${updatedPage.title}`, `Accurate followers set to ${formatExactFollowers(updatedPage.followers)}.`);
  };

  return (
    <div className="app-viewport">
      {/* On-Screen Toast Notification */}
      {toast && (
        <div className="toast-notification-banner" role="status" aria-live="polite">
          <div className="toast-icon-wrap">
            <CheckCircle2 size={15} color="#00e676" />
          </div>
          <div className="toast-content">
            <span className="toast-title">{toast.message}</span>
            {toast.subtext && <span className="toast-subtext">{toast.subtext}</span>}
          </div>
        </div>
      )}

      {/* Hamburger Navigation Drawer */}
      <HamburgerDrawer 
        isOpen={isDrawerOpen}
        onClose={() => setIsDrawerOpen(false)}
        currentView={currentView}
        onSelectView={(v) => setCurrentView(v)}
        onOpenNotifications={() => {
          setIsNotificationsOpen(true);
          setUnreadNotifs(0);
        }}
        unreadNotifs={unreadNotifs}
        onOpenSettings={() => setIsSettingsOpen(true)}
        isReorderMode={isReorderMode}
        onToggleReorderMode={() => setIsReorderMode(prev => !prev)}
        onForceRefreshAll={handleForceRefreshAll}
        isRefreshing={isRefreshing}
      />

      {/* Conditionally Render View: NOTES vs Analytics Graph vs Live Monitor */}
      {currentView === 'notes' ? (
        <KeepNotesView 
          onBackToMonitor={() => setCurrentView('monitor')}
          onShowToast={showToast}
        />
      ) : currentView === 'analytics' ? (
        <AnalyticsView 
          pages={pages}
          onBackToMonitor={() => setCurrentView('monitor')}
          onShowToast={showToast}
        />
      ) : (
        <>
          {/* ASI Monitor Header */}
          <HeaderBar 
            onOpenMenu={() => setIsDrawerOpen(true)}
            onOpenNotifications={() => {
              setIsNotificationsOpen(true);
              setUnreadNotifs(0);
            }}
            unreadCount={unreadNotifs}
            isRefreshing={isRefreshing}
            onForceRefreshAll={handleForceRefreshAll}
          />

          {/* Rearrange Mode Banner (Active when rearranging pages) */}
          {isReorderMode && (
            <div className="reorder-banner" role="region" aria-label="Rearrange Mode">
              <div className="reorder-banner-content">
                <ArrowUpDown size={15} color="#00e5ff" />
                <span>Rearrange: Drag cards or use arrows</span>
              </div>
              <button 
                className="reorder-done-btn" 
                onClick={() => setIsReorderMode(false)}
                aria-label="Done Rearranging"
              >
                <Check size={14} />
                <span>Done</span>
              </button>
            </div>
          )}

          {/* Add Page / Profile URL Input Bar */}
          <InputBar onAddPage={handleInputSubmit} isLoading={isLoading} />

          {/* Aggregate Metrics Bar */}
          <StatsSummaryBar pages={pages} />

          {/* Monitored Rows Cards Container */}
          <main className="cards-scroll-container" ref={scrollContainerRef}>
            {pages.length === 0 ? (
              <div className="empty-pages-state">
                <PlusCircle size={44} strokeWidth={1.5} color="#00e5ff" />
                <p style={{ fontWeight: 600, color: '#e2e8f0' }}>No Facebook pages currently monitored</p>
                <p style={{ fontSize: '0.8rem' }}>Enter a Facebook link above or restore the sample pages.</p>
                <button className="preset-btn" onClick={handleResetDefaults}>
                  <RotateCcw size={14} style={{ display: 'inline', marginRight: '6px' }} />
                  Restore Sample Pages
                </button>
              </div>
            ) : (
              pages.map((page, index) => (
                <MonitorCard 
                  key={page.id} 
                  page={page}
                  index={index}
                  totalCount={pages.length}
                  isReorderMode={isReorderMode}
                  onMoveUp={handleMoveUp}
                  onMoveDown={handleMoveDown}
                  onMoveToTop={handleMoveToTop}
                  onMoveToBottom={handleMoveToBottom}
                  onDragStart={handleDragStart}
                  onDragOver={handleDragOver}
                  onDrop={handleDrop}
                  onDelete={handleDeletePage}
                  onRefresh={handleRefreshSingle}
                  onEdit={(p) => setEditingPage(p)}
                  isRefreshing={isRefreshing}
                />
              ))
            )}
          </main>
        </>
      )}

      {/* Configure & Add Page Modal */}
      <AddPageModal 
        isOpen={Boolean(pendingAddPage)}
        onClose={() => setPendingAddPage(null)}
        initialData={pendingAddPage}
        onConfirmAdd={handleConfirmAdd}
      />

      {/* Settings Modal */}
      <SettingsModal 
        isOpen={isSettingsOpen}
        onClose={() => setIsSettingsOpen(false)}
        refreshInterval={refreshInterval}
        setRefreshInterval={setRefreshInterval}
        isLiveSimActive={isLiveSimActive}
        setIsLiveSimActive={setIsLiveSimActive}
        onResetDefaults={handleResetDefaults}
        metaToken={metaToken}
        setMetaToken={setMetaToken}
      />

      {/* Activity / Notifications Drawer */}
      <NotificationsModal 
        isOpen={isNotificationsOpen}
        onClose={() => setIsNotificationsOpen(false)}
        notifications={notifications}
        onClear={() => setNotifications([])}
      />

      {/* Edit Page Modal */}
      <EditPageModal 
        isOpen={Boolean(editingPage)}
        onClose={() => setEditingPage(null)}
        page={editingPage}
        onSave={handleSaveEdit}
      />
    </div>
  );
}
