/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Database,
  Edit3,
  Flashlight,
  Folder,
  FolderOpen,
  History,
  Play,
  RotateCcw,
  Save,
  Sparkles,
  Square,
  StickyNote,
  Trash2,
  Wrench,
} from 'lucide-react';
import {
  MeasurementRecord,
  computeFlowFromAverage,
  computeStatsFromTimes,
  formatFlowValue,
  formatTimeParts,
  groupSessionsByHierarchy,
  parseContainerAmount,
  parseManualTimeToMs,
} from './types/measurement';
import {
  clearAllSessionsFromDB,
  deleteSessionFromDB,
  getAllSessions,
  importSessionsToDB,
  requestPersistentStorage,
  saveSessionToDB,
} from './db/localDatabase';
import {
  type CloudSyncProfile,
  clearAllUserSessionsFromCloud,
  deleteSessionFromCloud,
  saveSessionToCloud,
  signInWithGoogleCloud,
  signOutFromCloud,
  subscribeToAuthChanges,
  subscribeToUserCloudSessions,
  syncLocalAndCloudSessions,
} from './db/firebaseCloud';
import { PWAInstallButton, AppUpdateBanner } from './components/PWAInstallButton';
import { HistoryView } from './components/HistoryView';
import { AnalyticsView } from './components/AnalyticsView';
import { AndroidCodeView } from './components/AndroidCodeView';
import { UtilityView } from './components/UtilityView';
import { MeasureNoteModal } from './components/MeasureNoteModal';
import { useScreenWakeLock } from './hooks/useScreenWakeLock';

type ActiveTab = 'chrono' | 'history' | 'analytics' | 'android_code' | 'utility';

export default function App() {
  // Navigation
  const [activeTab, setActiveTab] = useState<ActiveTab>('chrono');

  // Stopwatch state (Always single independent trial from 00:00.00)
  const [isRunning, setIsRunning] = useState<boolean>(false);
  const [elapsedMs, setElapsedMs] = useState<number>(0);
  const [pendingTimeMs, setPendingTimeMs] = useState<number | null>(null);
  const [activeSlot, setActiveSlot] = useState<1 | 2 | 3>(1);
  const [autoSaveOnThirdStop, setAutoSaveOnThirdStop] = useState<boolean>(true);

  // 3 Measurement Fields (in ms)
  const [time1, setTime1] = useState<number | null>(null);
  const [time2, setTime2] = useState<number | null>(null);
  const [time3, setTime3] = useState<number | null>(null);

  // Retained measurements for the "Media dei tempi registrati" panel after saving, cleared on next "Avvia"
  const [retainedStatsTimes, setRetainedStatsTimes] = useState<{
    time1: number | null;
    time2: number | null;
    time3: number | null;
    containerAmount: number | null;
  } | null>(null);

  // Top Session Inputs (Placed above the stopwatch: Categoria with Diga Sud, Nome Misura, Litri Contenitore empty by default)
  const [sessionCategory, setSessionCategory] = useState<string>('Diga Sud');
  const [sessionLabel, setSessionLabel] = useState<string>('');
  const [containerInput, setContainerInput] = useState<string>('');
  const [containerError, setContainerError] = useState<boolean>(false);
  const [sessionNotes, setSessionNotes] = useState<string>('');
  const [lastSavedId, setLastSavedId] = useState<string | null>(null);
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  // Manual field editing state
  const [editingSlot, setEditingSlot] = useState<1 | 2 | 3 | null>(null);
  const [manualInputValue, setManualInputValue] = useState<string>('');

  // Local Database History State
  const [sessions, setSessions] = useState<MeasurementRecord[]>([]);
  const [isLoadingDB, setIsLoadingDB] = useState<boolean>(true);
  const [recentOpenFolders, setRecentOpenFolders] = useState<Record<string, boolean>>({});

  const recentYearFolders = useMemo(() => {
    return groupSessionsByHierarchy(sessions);
  }, [sessions]);

  // Cloud Sync State
  const [cloudUser, setCloudUser] = useState<CloudSyncProfile | null>(null);
  const [isCloudSyncing, setIsCloudSyncing] = useState<boolean>(false);

  // Measure note modal state for notes connected to database
  const [isMeasureNoteModalOpen, setIsMeasureNoteModalOpen] = useState<boolean>(false);

  // Refs
  const rafRef = useRef<number | null>(null);
  const startPerfRef = useRef<number>(0);
  const containerInputRef = useRef<HTMLInputElement | null>(null);

  // Mantiene il display sempre attivo e non attenuato finché l'app è in primo piano,
  // rilasciando il blocco quando l'app passa in background
  useScreenWakeLock();

  // Ensure dark class is always set on root html element & automatically enter fullscreen in Web App mode
  useEffect(() => {
    document.documentElement.classList.add('dark');

    const enterFullscreenAutomatically = () => {
      try {
        if (
          typeof window !== 'undefined' &&
          window.self === window.top &&
          !document.fullscreenElement &&
          document.documentElement.requestFullscreen
        ) {
          document.documentElement.requestFullscreen().catch(() => {});
        }
      } catch {
        // Ignore if blocked by browser policy
      }
    };

    window.addEventListener('pointerdown', enterFullscreenAutomatically, { once: true });
    return () => {
      window.removeEventListener('pointerdown', enterFullscreenAutomatically);
    };
  }, []);

  const showToast = useCallback((msg: string) => {
    setToastMessage(msg);
    setTimeout(() => {
      setToastMessage((prev) => (prev === msg ? null : prev));
    }, 3500);
  }, []);

  // Flash LED State & Refs for Stopwatch illumination
  const [isFlashOn, setIsFlashOn] = useState<boolean>(false);
  const flashTrackRef = useRef<MediaStreamTrack | null>(null);
  const flashStreamRef = useRef<MediaStream | null>(null);

  // Clean up hardware flashlight on unmount
  useEffect(() => {
    return () => {
      if (typeof window !== 'undefined' && window.AndroidTorch) {
        try {
          if (window.AndroidTorch.isTorchOn()) {
            window.AndroidTorch.setTorch(false);
          }
        } catch {}
      }
      if (flashTrackRef.current) {
        try {
          flashTrackRef.current.stop();
        } catch {}
        flashTrackRef.current = null;
      }
      if (flashStreamRef.current) {
        try {
          flashStreamRef.current.getTracks().forEach((t) => t.stop());
        } catch {}
        flashStreamRef.current = null;
      }
    };
  }, []);

  const handleToggleFlashlight = useCallback(async () => {
    if (typeof window !== 'undefined' && 'vibrate' in navigator) {
      try {
        navigator.vibrate(15);
      } catch {}
    }

    // 1. Android APK Native Bridge (CameraManager)
    if (typeof window !== 'undefined' && window.AndroidTorch && window.AndroidTorch.isAvailable()) {
      try {
        const nextState = !isFlashOn;
        const success = window.AndroidTorch.setTorch(nextState);
        if (success) {
          setIsFlashOn(nextState);
          showToast(nextState ? 'Flash LED Acceso' : 'Flash LED Spento');
          return;
        }
      } catch (err) {
        console.warn('Native AndroidTorch failed, attempting WebRTC fallback:', err);
      }
    }

    // Ensure native torch is turned off if was active
    if (typeof window !== 'undefined' && window.AndroidTorch) {
      try {
        if (window.AndroidTorch.isTorchOn()) {
          window.AndroidTorch.setTorch(false);
        }
      } catch {}
    }

    // 2. Web / Browser WebRTC Torch (Chrome PWA)
    if (isFlashOn) {
      try {
        if (flashTrackRef.current) {
          await (flashTrackRef.current as unknown as { applyConstraints: (c: unknown) => Promise<void> }).applyConstraints({
            advanced: [{ torch: false }],
          });
          flashTrackRef.current.stop();
          flashTrackRef.current = null;
        }
        if (flashStreamRef.current) {
          flashStreamRef.current.getTracks().forEach((t) => t.stop());
          flashStreamRef.current = null;
        }
      } catch {}
      setIsFlashOn(false);
      showToast('Flash LED Spento');
    } else {
      try {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
          showToast('Flash fotocamera non supportato da questo browser');
          return;
        }
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' } },
        });
        const track = stream.getVideoTracks()[0];
        const capabilities = (track.getCapabilities && (track.getCapabilities() as Record<string, unknown>)) || {};
        if ('torch' in capabilities) {
          await (track as unknown as { applyConstraints: (c: unknown) => Promise<void> }).applyConstraints({
            advanced: [{ torch: true }],
          });
          flashStreamRef.current = stream;
          flashTrackRef.current = track;
          setIsFlashOn(true);
          showToast('Flash LED Acceso');
        } else {
          track.stop();
          showToast('Flash hardware non disponibile su questo dispositivo');
        }
      } catch (err) {
        showToast('Impossibile accedere al Flash LED (permesso fotocamera)');
      }
    }
  }, [isFlashOn, showToast]);

  // Load initial sessions from local IndexedDB & activate Persistent Storage protection
  useEffect(() => {
    let mounted = true;

    // Automatically activate Persistent Storage (Blocco Anti-Cancellazione) in the background
    requestPersistentStorage().catch(() => {});

    getAllSessions()
      .then((records) => {
        if (mounted) {
          setSessions(records);
          setIsLoadingDB(false);
        }
      })
      .catch(() => {
        if (mounted) setIsLoadingDB(false);
      });
    return () => {
      mounted = false;
    };
  }, []);

  // Subscribe to Firebase Auth & real-time Cloud Firestore sessions
  useEffect(() => {
    let unsubscribeCloudSnapshot: (() => void) | null = null;

    const unsubscribeAuth = subscribeToAuthChanges(async (user) => {
      setCloudUser(user);

      if (unsubscribeCloudSnapshot) {
        unsubscribeCloudSnapshot();
        unsubscribeCloudSnapshot = null;
      }

      if (user) {
        setIsCloudSyncing(true);
        try {
          const localRecords = await getAllSessions();
          const merged = await syncLocalAndCloudSessions(localRecords);
          const updatedLocal = await importSessionsToDB(merged);
          setSessions(updatedLocal);
        } catch {
          // Handled by firebaseCloud error handler
        } finally {
          setIsCloudSyncing(false);
        }

        unsubscribeCloudSnapshot = subscribeToUserCloudSessions(
          user.uid,
          async (cloudRecords) => {
            const updatedLocal = await importSessionsToDB(cloudRecords);
            setSessions(updatedLocal);
          }
        );
      }
    });

    return () => {
      unsubscribeAuth();
      if (unsubscribeCloudSnapshot) {
        unsubscribeCloudSnapshot();
      }
    };
  }, []);

  const handleCloudLogin = useCallback(async () => {
    try {
      setIsCloudSyncing(true);
      const user = await signInWithGoogleCloud();
      setCloudUser(user);
      const localRecords = await getAllSessions();
      const merged = await syncLocalAndCloudSessions(localRecords);
      const updatedLocal = await importSessionsToDB(merged);
      setSessions(updatedLocal);
      showToast(`Sincronizzazione Cloud completata (${updatedLocal.length} sessioni)`);
    } catch {
      showToast('Errore di connessione durante la sincronizzazione Cloud');
    } finally {
      setIsCloudSyncing(false);
    }
  }, [showToast]);

  const handleCloudLogout = useCallback(async () => {
    try {
      await signOutFromCloud();
      showToast('Disconnesso dal Cloud — i dati restano salvati nel telefono');
    } catch {
      showToast('Errore durante la disconnessione dal Cloud');
    }
  }, [showToast]);

  // Cleanup animation frame on unmount
  useEffect(() => {
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
      }
    };
  }, []);

  // Parsed container quantity & derived statistics (works for 1, 2, or 3 recorded times)
  const parsedContainerAmount = parseContainerAmount(containerInput);
  const currentStats = computeStatsFromTimes(time1, time2, time3, parsedContainerAmount);
  const panelContainerAmount =
    currentStats.count > 0
      ? parsedContainerAmount
      : retainedStatsTimes
      ? retainedStatsTimes.containerAmount ?? parsedContainerAmount
      : parsedContainerAmount;
  const panelStats =
    currentStats.count > 0
      ? currentStats
      : retainedStatsTimes
      ? computeStatsFromTimes(
          retainedStatsTimes.time1,
          retainedStatsTimes.time2,
          retainedStatsTimes.time3,
          panelContainerAmount
        )
      : currentStats;

  const resetMeasurementCounts = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    setIsRunning(false);
    setElapsedMs(0);
    setPendingTimeMs(null);
    setTime1(null);
    setTime2(null);
    setTime3(null);
    setActiveSlot(1);
    setLastSavedId(null);
    setEditingSlot(null);
    setManualInputValue('');
  }, []);

  // Save a session record into IndexedDB and reset all measurement counts
  const persistRecordToLocalDB = useCallback(
    async (
      t1: number | null,
      t2: number | null,
      t3: number | null,
      existingId?: string | null,
      isAutoSaved?: boolean,
      overrideNotes?: string
    ) => {
      const containerVal = parseContainerAmount(containerInput);
      const stats = computeStatsFromTimes(t1, t2, t3, containerVal);
      if (stats.count === 0 || stats.currentAverage === null) return;

      const defaultNumber = sessions.length + 1;
      const finalLabel =
        sessionLabel.trim() || `Misurazione #${defaultNumber}`;

      const finalNotes =
        overrideNotes !== undefined ? overrideNotes.trim() : sessionNotes.trim();

      const record: MeasurementRecord = {
        id: existingId || `session_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        label: finalLabel,
        category: sessionCategory,
        notes: finalNotes,
        containerAmount: containerVal,
        flowRatePerSec: stats.currentFlowPerSec,
        flowRatePerMin: stats.currentFlowPerMin,
        flowRatePerHour: stats.currentFlowPerHour,
        flowRatePer24Hours: stats.currentFlowPer24Hours,
        time1: t1,
        time2: t2,
        time3: t3,
        averageAfterStop1: stats.averageAfterStop1,
        averageAfterStop2: stats.averageAfterStop2,
        averageAfterStop3: stats.averageAfterStop3,
        finalAverage: stats.currentAverage,
        minTime: stats.minTime ?? stats.currentAverage,
        maxTime: stats.maxTime ?? stats.currentAverage,
        spread: stats.spread ?? 0,
        count: stats.count,
        mode: 'independent',
        createdAt: Date.now(),
      };

      // Keep the recorded values visible in the "Media dei tempi registrati" window until the next "Avvia",
      // and reset only the stopwatch state
      setRetainedStatsTimes({
        time1: t1,
        time2: t2,
        time3: t3,
        containerAmount: containerVal,
      });
      resetMeasurementCounts();
      setLastSavedId(record.id);

      const updatedList = await saveSessionToDB(record);
      setSessions(updatedList);

      if (cloudUser) {
        saveSessionToCloud(record).catch(() => {});
      }

      const flowSuffix =
        stats.currentFlowPerSec !== null
          ? ` · ${formatFlowValue(stats.currentFlowPerSec)} l/s`
          : '';

      if (isAutoSaved) {
        showToast(
          `3° dato acquisito — Media ${formatTimeParts(record.finalAverage).fullMs}${flowSuffix} salvata nel DB`
        );
      } else {
        showToast(
          `Sessione "${record.label}" salvata nel DB (Media: ${formatTimeParts(record.finalAverage).fullMs}${flowSuffix})`
        );
      }
    },
    [
      containerInput,
      resetMeasurementCounts,
      sessionCategory,
      sessionLabel,
      sessionNotes,
      sessions.length,
      showToast,
      cloudUser,
    ]
  );

  // Start the stopwatch (Requires Contenitore to be filled in before starting, and blocked if a stopped measurement is awaiting validation/reset)
  const handleStart = useCallback(() => {
    if (isRunning || pendingTimeMs !== null) return;

    const validContainer = parseContainerAmount(containerInput);
    if (validContainer === null) {
      setContainerError(true);
      containerInputRef.current?.focus();
      showToast('Compila obbligatoriamente il campo Litri contenitore prima di avviare il cronometro');
      return;
    }

    setContainerError(false);

    if (typeof navigator !== 'undefined' && navigator.vibrate) {
      navigator.vibrate(30);
    }

    // Clear retained values in "Media dei tempi registrati" when starting the next measurement session
    setRetainedStatsTimes(null);

    // Starting a new measurement session: if a previous session was saved in DB or retained stats are present,
    // clear lastSavedId and sessionNotes so the new session gets its own fresh record ID and notes in the database!
    if (
      lastSavedId !== null ||
      retainedStatsTimes !== null ||
      (time1 !== null && time2 !== null && time3 !== null && activeSlot === 1)
    ) {
      setTime1(null);
      setTime2(null);
      setTime3(null);
      setLastSavedId(null);
      setSessionNotes('');
      setActiveSlot(1);
      if (sessionLabel.trim().startsWith('Misurazione #')) {
        setSessionLabel('');
      }
    }

    setElapsedMs(0);
    setPendingTimeMs(null);
    startPerfRef.current = performance.now();
    setIsRunning(true);

    const tick = () => {
      const now = performance.now();
      const current = Math.round(now - startPerfRef.current);
      setElapsedMs(current);
      rafRef.current = requestAnimationFrame(tick);
    };

    rafRef.current = requestAnimationFrame(tick);
  }, [
    activeSlot,
    containerInput,
    isRunning,
    lastSavedId,
    pendingTimeMs,
    retainedStatsTimes,
    sessionLabel,
    showToast,
    time1,
    time2,
    time3,
  ]);

  // Stop the stopwatch -> hold measured time in pendingTimeMs waiting for user validation (or single-measurement reset)
  const handleStop = useCallback(() => {
    if (!isRunning) return;

    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }

    if (typeof navigator !== 'undefined' && navigator.vibrate) {
      navigator.vibrate([40, 30, 40]);
    }

    const finalMeasuredMs = Math.max(
      1,
      Math.round(performance.now() - startPerfRef.current)
    );

    setElapsedMs(finalMeasuredMs);
    setPendingTimeMs(finalMeasuredMs);
    setIsRunning(false);
  }, [isRunning]);

  // Validate and record the stopped time into the active field (1, 2, or 3), compute average & flow, and auto-save to DB on 3rd datum
  const handleValidateAndRecord = useCallback(() => {
    if (isRunning || pendingTimeMs === null) return;

    if (typeof navigator !== 'undefined' && navigator.vibrate) {
      navigator.vibrate(35);
    }

    const finalMeasuredMs = pendingTimeMs;
    const nextT1 = activeSlot === 1 ? finalMeasuredMs : time1;
    const nextT2 = activeSlot === 2 ? finalMeasuredMs : time2;
    const nextT3 = activeSlot === 3 ? finalMeasuredMs : time3;

    // If 3rd datum is validated (or all 3 fields are filled) and auto-save is active, save immediately to local DB
    const allThreeFilled = nextT1 !== null && nextT2 !== null && nextT3 !== null;
    if ((activeSlot === 3 || allThreeFilled) && autoSaveOnThirdStop) {
      persistRecordToLocalDB(nextT1, nextT2, nextT3, lastSavedId, true);
    } else {
      const containerVal = parseContainerAmount(containerInput);
      const statsAfterStop = computeStatsFromTimes(nextT1, nextT2, nextT3, containerVal);
      const runningAvg = statsAfterStop.currentAverage ?? finalMeasuredMs;
      const runningFlow = statsAfterStop.currentFlowPerSec;

      // Determine next empty slot (1 -> 2 -> 3 -> 1)
      let nextSlot: 1 | 2 | 3 = 1;
      if (activeSlot === 1) {
        nextSlot = nextT2 === null ? 2 : nextT3 === null ? 3 : 2;
      } else if (activeSlot === 2) {
        nextSlot = nextT3 === null ? 3 : nextT1 === null ? 1 : 3;
      } else {
        nextSlot = 1;
      }

      setTime1(nextT1);
      setTime2(nextT2);
      setTime3(nextT3);
      setPendingTimeMs(null);
      setElapsedMs(0);
      setActiveSlot(nextSlot);

      const flowToast =
        runningFlow !== null
          ? ` · ${formatFlowValue(runningFlow)} l/s`
          : '';
      showToast(
        `${activeSlot}° Dato registrato (${formatTimeParts(finalMeasuredMs).full}) · Media: ${formatTimeParts(runningAvg).full}${flowToast}`
      );
    }
  }, [
    activeSlot,
    autoSaveOnThirdStop,
    containerInput,
    isRunning,
    lastSavedId,
    pendingTimeMs,
    persistRecordToLocalDB,
    showToast,
    time1,
    time2,
    time3,
  ]);

  // Reset current measurement (if running or waiting validation) OR reset all 3 measurement fields (only after saving to DB)
  const handleReset = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }

    // If running or holding an unvalidated time, reset ONLY this single measurement so user can repeat it
    if (isRunning || pendingTimeMs !== null) {
      setIsRunning(false);
      setElapsedMs(0);
      setPendingTimeMs(null);
      showToast(`${activeSlot}° Dato azzerato — premi Avvia per ripetere la misura`);
      return;
    }

    // Block "Azzera Tutto" until the measurements are saved in the database
    if (lastSavedId === null && (time1 !== null || time2 !== null || time3 !== null)) {
      return;
    }

    resetMeasurementCounts();
    setLastSavedId(null);
    setSessionNotes('');
    setRetainedStatsTimes(null);
    showToast('Cronometro azzerato per una nuova misurazione');
  }, [activeSlot, isRunning, lastSavedId, pendingTimeMs, resetMeasurementCounts, showToast, time1, time2, time3]);

  // Keyboard shortcuts (Space = Start/Stop, Enter = Validate, R = Reset) when not typing in an input
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (activeTab !== 'chrono') return;
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

      if (e.code === 'Space') {
        e.preventDefault();
        if (isRunning) handleStop();
        else handleStart();
      } else if (e.key === 'Enter' && pendingTimeMs !== null && !isRunning) {
        e.preventDefault();
        handleValidateAndRecord();
      } else if (e.key === 'r' || e.key === 'R') {
        e.preventDefault();
        handleReset();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeTab, handleReset, handleStart, handleStop, handleValidateAndRecord, isRunning, pendingTimeMs]);

  // Clear a single measurement slot
  const handleClearSingleSlot = (slot: 1 | 2 | 3) => {
    if (slot === 1) setTime1(null);
    if (slot === 2) setTime2(null);
    if (slot === 3) setTime3(null);
    setActiveSlot(slot);
  };

  // Save manual input edit for a slot
  const handleSaveManualSlot = (slot: 1 | 2 | 3) => {
    const parsedMs = parseManualTimeToMs(manualInputValue);
    if (parsedMs === null) {
      setEditingSlot(null);
      return;
    }
    const nextT1 = slot === 1 ? parsedMs : time1;
    const nextT2 = slot === 2 ? parsedMs : time2;
    const nextT3 = slot === 3 ? parsedMs : time3;

    setTime1(nextT1);
    setTime2(nextT2);
    setTime3(nextT3);
    setEditingSlot(null);
  };

  // Handler to save/update the note connected to this measurement in the database (Storico)
  const handleSaveLiveMeasureNote = async (newNote: string) => {
    const trimmed = newNote.trim();
    setSessionNotes(trimmed);

    // 1. If this session was already saved into the database, update it directly:
    if (lastSavedId) {
      const existing = sessions.find((s) => s.id === lastSavedId);
      if (existing) {
        const updatedRecord: MeasurementRecord = {
          ...existing,
          notes: trimmed,
        };
        const updatedList = await saveSessionToDB(updatedRecord);
        setSessions(updatedList);
        if (cloudUser) {
          saveSessionToCloud(updatedRecord).catch(() => {});
        }
        showToast('Nota salvata e collegata alla misura nel Database Storico!');
        return;
      }
    }

    // 2. If the session has not yet been saved in the DB:
    // Store in sessionNotes so that when the measurement is saved (at the 3° stop auto-save
    // or when clicking "Salva nel DB Locale"), the note is saved directly into the database!
    showToast('Nota collegata: verrà salvata nel Database assieme alla misura!');
  };

  // Load a saved session from history back into the 3 fields
  const handleLoadSessionIntoChrono = (record: MeasurementRecord) => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    setIsRunning(false);
    setPendingTimeMs(null);
    setRetainedStatsTimes(null);
    setTime1(record.time1);
    setTime2(record.time2);
    setTime3(record.time3);
    setElapsedMs(record.finalAverage);
    setSessionLabel(record.label);
    setSessionCategory(record.category);
    if (record.containerAmount !== null && record.containerAmount !== undefined) {
      setContainerInput(String(record.containerAmount));
      setContainerError(false);
    } else {
      setContainerInput('');
    }
    setSessionNotes(record.notes || '');
    setLastSavedId(record.id);
    setActiveSlot(1);
    setActiveTab('chrono');
    showToast(`Sessione "${record.label}" caricata nei 3 campi di misura`);
  };

  // Load sample sessions into local DB
  const handleLoadDemoData = async () => {
    const now = Date.now();
    const demoRecords: MeasurementRecord[] = [
      {
        id: 'demo_flusso_1',
        label: 'Misurazione Portata Principale',
        category: 'Varie',
        notes: 'Recipiente tarato da 10 litri',
        containerAmount: 10,
        flowRatePerSec: 10 / 5.0,
        time1: 5040,
        time2: 4980,
        time3: 4980,
        averageAfterStop1: 5040,
        averageAfterStop2: 5010,
        averageAfterStop3: 5000,
        finalAverage: 5000,
        minTime: 4980,
        maxTime: 5040,
        spread: 60,
        count: 3,
        mode: 'independent',
        createdAt: now - 3600_000 * 18,
      },
      {
        id: 'demo_diga_sud_2',
        label: 'Scarico Controllo Mattina',
        category: 'Diga Sud',
        notes: 'Recipiente da 20 litri',
        containerAmount: 20,
        flowRatePerSec: 20 / 8.0,
        time1: 8050,
        time2: 7950,
        time3: 8000,
        averageAfterStop1: 8050,
        averageAfterStop2: 8000,
        averageAfterStop3: 8000,
        finalAverage: 8000,
        minTime: 7950,
        maxTime: 8050,
        spread: 100,
        count: 3,
        mode: 'independent',
        createdAt: now - 3600_000 * 10,
      },
      {
        id: 'demo_diga_nord_3',
        label: 'Rilevazione Condotta Est',
        category: 'Diga Nord',
        notes: 'Contenitore 50 litri',
        containerAmount: 50,
        flowRatePerSec: 50 / 12.5,
        time1: 12550,
        time2: 12450,
        time3: 12500,
        averageAfterStop1: 12550,
        averageAfterStop2: 12500,
        averageAfterStop3: 12500,
        finalAverage: 12500,
        minTime: 12450,
        maxTime: 12550,
        spread: 100,
        count: 3,
        mode: 'independent',
        createdAt: now - 3600_000 * 4,
      },
      {
        id: 'demo_diga_sud_4',
        label: 'Verifica Pomeridiana',
        category: 'Diga Sud',
        notes: 'Contenitore 25 litri',
        containerAmount: 25,
        flowRatePerSec: 25 / 10.0,
        time1: 10100,
        time2: 9900,
        time3: 10000,
        averageAfterStop1: 10100,
        averageAfterStop2: 10000,
        averageAfterStop3: 10000,
        finalAverage: 10000,
        minTime: 9900,
        maxTime: 10100,
        spread: 200,
        count: 3,
        mode: 'independent',
        createdAt: now - 3600_000 * 1,
      },
    ];

    const updated = await importSessionsToDB(demoRecords);
    setSessions(updated);
    if (cloudUser) {
      for (const r of demoRecords) {
        saveSessionToCloud(r).catch(() => {});
      }
    }
    showToast('4 sessioni di esempio caricate nel database');
  };

  const formattedLive = formatTimeParts(elapsedMs);
  const formattedAvg = formatTimeParts(panelStats.currentAverage);
  const avgInSeconds =
    panelStats.currentAverage !== null
      ? (panelStats.currentAverage / 1000).toFixed(3)
      : null;

  const slotsData: Array<{
    slot: 1 | 2 | 3;
    title: string;
    subtitle: string;
    valueMs: number | null;
  }> = [
    {
      slot: 1,
      title: '01. Primo Dato',
      subtitle: 'Riempito al 1° Stop',
      valueMs: time1,
    },
    {
      slot: 2,
      title: '02. Secondo Dato',
      subtitle: 'Riempito al 2° Stop',
      valueMs: time2,
    },
    {
      slot: 3,
      title: '03. Terzo Dato',
      subtitle: 'Riempito al 3° Stop',
      valueMs: time3,
    },
  ];

  return (
    <div className="min-h-screen flex flex-col bg-slate-950 text-slate-100 pb-20 md:pb-10">
      {/* Top Bar: Centered App Title in Orange + Desktop Nav */}
      <header className="sticky top-0 z-30 bg-slate-900/95 backdrop-blur-md border-b border-slate-800 px-4 sm:px-8 py-3 flex flex-col items-center justify-center gap-2">
        <a
          href="#top"
          onClick={(e) => {
            e.preventDefault();
            setActiveTab('chrono');
          }}
          className="text-xl font-bold tracking-tight text-orange-500 font-display text-center whitespace-nowrap flex items-baseline justify-center gap-2"
        >
          <span>Cronometro 3 misure</span>
          <span className="text-xs font-mono-tabular font-semibold text-orange-400/90">
            v.{typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '1.0.8'}
          </span>
        </a>

        <AppUpdateBanner />

        {/* Clean text navigation links on desktop */}
        <nav className="hidden md:flex items-center justify-center gap-7 text-sm font-medium text-slate-300">
          <button
            onClick={() => setActiveTab('chrono')}
            className={`py-1 transition-colors whitespace-nowrap cursor-pointer ${
              activeTab === 'chrono'
                ? 'text-orange-500 font-semibold underline underline-offset-8 decoration-2'
                : 'hover:text-white'
            }`}
          >
            Cronometro 3 Misure
          </button>
          <button
            onClick={() => setActiveTab('history')}
            className={`py-1 transition-colors whitespace-nowrap cursor-pointer ${
              activeTab === 'history'
                ? 'text-orange-500 font-semibold underline underline-offset-8 decoration-2'
                : 'hover:text-white'
            }`}
          >
            Storico Database ({sessions.length})
          </button>
          <button
            onClick={() => setActiveTab('analytics')}
            className={`py-1 transition-colors whitespace-nowrap cursor-pointer ${
              activeTab === 'analytics'
                ? 'text-orange-500 font-semibold underline underline-offset-8 decoration-2'
                : 'hover:text-white'
            }`}
          >
            Analisi Medie
          </button>
          <button
            onClick={() => setActiveTab('utility')}
            className={`py-1 transition-colors whitespace-nowrap cursor-pointer ${
              activeTab === 'utility'
                ? 'text-orange-500 font-semibold underline underline-offset-8 decoration-2'
                : 'hover:text-white'
            }`}
          >
            Utility
          </button>
          <button
            onClick={() => setActiveTab('android_code')}
            className={`py-1 transition-colors whitespace-nowrap cursor-pointer ${
              activeTab === 'android_code'
                ? 'text-orange-500 font-semibold underline underline-offset-8 decoration-2'
                : 'hover:text-white'
            }`}
          >
            Codice Android
          </button>
        </nav>
      </header>

      {/* Non-intrusive Toast Notification */}
      {toastMessage && (
        <div className="fixed top-16 right-4 z-50 max-w-sm bg-slate-800 text-white px-4 py-3 rounded-xl shadow-xl text-xs font-semibold flex items-center gap-2.5 border border-slate-700">
          <CheckCircle2 className="w-4 h-4 text-orange-400 shrink-0" />
          <span>{toastMessage}</span>
        </div>
      )}

      {/* Main Content Container (Full screen width) */}
      <main className="flex-1 w-full px-3 sm:px-6 pt-4">
        {activeTab === 'chrono' && (
          <div className="space-y-6">
            {/* TOP SECTION BEFORE THE STOPWATCH: Categoria (with Flusso), Etichetta Sessione, and mandatory Contenitore */}
            <section
              aria-label="Impostazioni Misurazione"
              className="bg-slate-900 border border-slate-800 rounded-2xl p-5"
            >
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 items-start">
                {/* 1. Categoria (Diga Sud, Diga Nord, Mezzofondo, Varie) */}
                <div>
                  <label
                    htmlFor="select-categoria"
                    className="block text-center text-sm font-bold text-white mb-1.5"
                  >
                    Categoria
                  </label>
                  <select
                    id="select-categoria"
                    value={sessionCategory}
                    onChange={(e) => setSessionCategory(e.target.value)}
                    className="w-full min-h-[44px] px-3.5 py-2 text-center [text-align-last:center] text-sm font-bold bg-slate-950 border border-slate-700 rounded-xl text-white focus:outline-none focus:border-orange-500 cursor-pointer"
                  >
                    <option value="Diga Sud">Diga Sud</option>
                    <option value="Diga Nord">Diga Nord</option>
                    <option value="Mezzofondo">Mezzofondo</option>
                    <option value="Varie">Varie</option>
                  </select>
                </div>

                {/* 2. Nome misura */}
                <div>
                  <label
                    htmlFor="input-etichetta-sessione"
                    className="block text-center text-sm font-bold text-white mb-1.5"
                  >
                    Nome misura
                  </label>
                  <input
                    id="input-etichetta-sessione"
                    type="text"
                    value={sessionLabel}
                    onChange={(e) => setSessionLabel(e.target.value)}
                    placeholder={`es. Misurazione #${sessions.length + 1}`}
                    className="w-full min-h-[44px] px-3.5 py-2 text-center text-sm font-semibold bg-slate-950 border border-slate-700 rounded-xl text-white placeholder:text-slate-500 focus:outline-none focus:border-orange-500"
                  />
                </div>

                {/* 3. Litri contenitore (Obbligatorio prima dell'avvio del cronometro, vuoto di default) */}
                <div>
                  <label
                    htmlFor="input-contenitore"
                    className="block text-center text-sm font-bold text-white mb-1.5"
                  >
                    Litri contenitore <span className="text-orange-400">*</span>
                  </label>
                  <input
                    ref={containerInputRef}
                    id="input-contenitore"
                    type="text"
                    inputMode="decimal"
                    value={containerInput}
                    onChange={(e) => {
                      setContainerInput(e.target.value);
                      if (parseContainerAmount(e.target.value) !== null) {
                        setContainerError(false);
                      }
                    }}
                    placeholder="Inserisci litri (obbligatorio)"
                    className={`w-full min-h-[44px] px-3.5 py-2 text-center text-sm font-mono-tabular font-semibold bg-slate-950 border rounded-xl text-white placeholder:text-slate-500 focus:outline-none transition-colors ${
                      containerError
                        ? 'border-rose-500 ring-2 ring-rose-500/25'
                        : 'border-slate-700 focus:border-orange-500'
                    }`}
                  />
                  {containerError && (
                    <p className="mt-1.5 text-xs font-medium text-rose-400 flex items-center justify-center gap-1.5">
                      <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                      <span>Inserisci i Litri contenitore prima di avviare</span>
                    </p>
                  )}
                </div>
              </div>
            </section>

            {/* Primary Instrument Grid: Left = Stopwatch & Controls | Right = Live Average + Contenitore/Media + 3 Fields + Save Button at the end */}
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
              {/* Left Column (5 cols on desktop): High-Precision Stopwatch & Tactile Android Controls */}
              <div className="lg:col-span-5 bg-slate-900 border border-slate-800 rounded-2xl p-6 flex flex-col justify-between">
                {/* Instrument Top Status Line with compact Flashlight button */}
                <div className="pb-5 border-b border-slate-800 flex flex-col space-y-5">
                  <div className="flex items-center justify-between text-xs text-slate-400">
                    <div className="flex items-center gap-2">
                      <span
                        className={`w-2 h-2 rounded-full ${
                          isRunning
                            ? 'bg-orange-500 animate-ping'
                            : currentStats.count === 3
                            ? 'bg-emerald-500'
                            : 'bg-slate-500'
                        }`}
                      />
                      <span className="font-semibold text-slate-200">
                        {isRunning
                          ? `Acquisizione ${activeSlot}° Dato in corso`
                          : pendingTimeMs !== null
                          ? `${activeSlot}° Dato fermato — Convalida o Azzera`
                          : `Pronto per ${activeSlot}° Dato (su 3)`}
                      </span>
                    </div>
                    <span className="shrink-0">{currentStats.count}/3 registrati</span>
                  </div>

                  {/* Piccolo pulsante Flash LED centrato nella sezione */}
                  <div className="pt-2 flex items-center justify-center gap-2">
                    <button
                      type="button"
                      onClick={handleToggleFlashlight}
                      className={`inline-flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-bold transition-all cursor-pointer shadow-md ${
                        isFlashOn
                          ? 'bg-amber-500 text-slate-950 border border-amber-400 shadow-amber-500/30 ring-2 ring-amber-400/40'
                          : 'bg-slate-800 hover:bg-slate-700 active:bg-slate-600 text-amber-300 hover:text-white border border-slate-700 hover:border-amber-500/50'
                      }`}
                      title={
                        isFlashOn
                          ? 'Spegni la torcia Flash LED dello smartphone'
                          : 'Accendi la torcia Flash LED dello smartphone per illuminare lo stramazzo o il punto di misura'
                      }
                    >
                      <Flashlight
                        className={`w-4 h-4 shrink-0 ${
                          isFlashOn ? 'text-slate-950 animate-pulse' : 'text-amber-400'
                        }`}
                      />
                      <span>{isFlashOn ? 'Flash Acceso' : 'Accendi Flash'}</span>
                      <span
                        className={`w-2 h-2 rounded-full transition-colors ${
                          isFlashOn
                            ? 'bg-slate-950 ring-2 ring-white/70 animate-ping'
                            : 'bg-slate-500'
                        }`}
                      />
                    </button>

                    {isFlashOn && (
                      <span className="text-[11px] font-mono-tabular text-amber-400/90 font-medium animate-pulse">
                        Torcia attiva
                      </span>
                    )}
                  </div>
                </div>

                {/* Main Digital Readout */}
                <div className="py-8 text-center select-none">
                  <p className="text-xs font-medium text-slate-400">
                    Tempo Cronometro (Min : Sec . Centesimi)
                  </p>
                  <div className="mt-2 flex items-baseline justify-center font-mono-tabular tracking-tight">
                    <span className="text-5xl sm:text-6xl font-bold text-white">
                      {formattedLive.minutes}:{formattedLive.seconds}
                    </span>
                    <span className="text-3xl sm:text-4xl font-bold text-orange-400 ml-1">
                      .{formattedLive.centiseconds}
                    </span>
                    <span className="text-sm font-medium text-slate-500 ml-1.5">
                      {formattedLive.milliseconds.slice(2)}ms
                    </span>
                  </div>

                  {/* Step Indicator Buttons for Slot 1, 2, 3 */}
                  <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5 text-xs text-slate-400">
                    {[1, 2, 3].map((slotNum) => {
                      const val = slotNum === 1 ? time1 : slotNum === 2 ? time2 : time3;
                      const isTarget = activeSlot === slotNum;
                      return (
                        <button
                          key={slotNum}
                          disabled={isRunning || pendingTimeMs !== null}
                          onClick={() =>
                            !isRunning &&
                            pendingTimeMs === null &&
                            setActiveSlot(slotNum as 1 | 2 | 3)
                          }
                          className={`min-h-[34px] px-3 py-1 rounded-lg transition-colors cursor-pointer disabled:cursor-not-allowed font-mono-tabular font-medium ${
                            isTarget
                              ? 'bg-white text-slate-900 font-semibold'
                              : val !== null
                              ? 'bg-emerald-950/60 text-emerald-300 border border-emerald-800/50'
                              : 'bg-slate-800 text-slate-400'
                          }`}
                        >
                          {slotNum}° Dato{val !== null ? `: ${formatTimeParts(val).full}` : ''}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Primary Tactile Controls (Start / Stop / Reset + Convalida e Registra) */}
                <div className="space-y-3 pt-2">
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    {!isRunning ? (
                      <button
                        onClick={handleStart}
                        disabled={pendingTimeMs !== null}
                        className="sm:col-span-2 min-h-[54px] px-6 py-3.5 rounded-xl bg-orange-600 hover:bg-orange-500 disabled:bg-slate-800 disabled:text-slate-500 disabled:cursor-not-allowed active:scale-[0.99] disabled:active:scale-100 text-white font-semibold text-base transition-all flex items-center justify-center gap-2.5 shadow-sm cursor-pointer whitespace-nowrap"
                      >
                        <Play className="w-5 h-5 fill-current shrink-0" />
                        <span>
                          {time1 !== null &&
                          time2 !== null &&
                          time3 !== null &&
                          activeSlot === 1 &&
                          pendingTimeMs === null
                            ? 'Avvia Nuova Terna (1° Dato)'
                            : `Avvia (${activeSlot}° Dato)`}
                        </span>
                      </button>
                    ) : (
                      <button
                        onClick={handleStop}
                        className="sm:col-span-2 min-h-[54px] px-6 py-3.5 rounded-xl bg-white hover:bg-slate-100 active:scale-[0.99] text-slate-950 font-semibold text-base transition-all flex items-center justify-center gap-2.5 shadow-sm cursor-pointer whitespace-nowrap"
                      >
                        <Square className="w-5 h-5 fill-current text-orange-600 shrink-0" />
                        <span>Stop ({activeSlot}° Dato)</span>
                      </button>
                    )}

                    <button
                      onClick={handleReset}
                      disabled={!isRunning && pendingTimeMs === null}
                      className="min-h-[54px] px-4 py-3.5 rounded-xl border border-slate-700 hover:bg-slate-800 disabled:bg-slate-800/60 disabled:text-slate-500 disabled:border-slate-800 disabled:cursor-not-allowed text-slate-200 font-semibold text-sm transition-colors flex items-center justify-center gap-2 cursor-pointer whitespace-nowrap"
                      title={
                        isRunning || pendingTimeMs !== null
                          ? `Azzera ${activeSlot}° dato`
                          : undefined
                      }
                    >
                      <RotateCcw className="w-4 h-4 shrink-0" />
                      {(isRunning || pendingTimeMs !== null) && (
                        <span>Azzera {activeSlot}°</span>
                      )}
                    </button>
                  </div>

                  {/* Dedicated Validation & Recording Button */}
                  <button
                    onClick={handleValidateAndRecord}
                    disabled={isRunning || pendingTimeMs === null}
                    className="w-full min-h-[54px] px-6 py-3.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:bg-slate-800 disabled:text-slate-500 active:scale-[0.99] text-white font-semibold text-base transition-all flex items-center justify-center gap-2.5 shadow-sm cursor-pointer whitespace-nowrap"
                  >
                    <CheckCircle2 className="w-5 h-5 shrink-0" />
                    <span>Convalida e Registra {activeSlot}° dato</span>
                  </button>
                </div>

                {/* Auto-Save Toggle */}
                <div className="mt-6 pt-4 border-t border-slate-800 text-xs">
                  <label className="flex items-center justify-between gap-2 cursor-pointer select-none">
                    <span className="text-slate-400">
                      Salva automaticamente nel DB locale al 3° Stop
                    </span>
                    <input
                      type="checkbox"
                      checked={autoSaveOnThirdStop}
                      onChange={(e) => setAutoSaveOnThirdStop(e.target.checked)}
                      className="w-4 h-4 accent-orange-600 rounded cursor-pointer"
                    />
                  </label>
                </div>
              </div>

              {/* Right Column (7 cols on desktop): Live Average + Contenitore/Media + 3 Fields + Save Button */}
              <div className="lg:col-span-7 space-y-5">
                {/* Prominent Live Average & Contenitore ÷ Media Panel */}
                <div className="bg-slate-900 text-white rounded-2xl p-6 border border-slate-800">
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                    {/* Left Half: Media dei Tempi Registrati (1, 2 o 3) */}
                    <div>
                      <div className="flex items-center gap-2 text-xs text-slate-300">
                        <span>Media dei tempi registrati</span>
                        <span aria-hidden="true">·</span>
                        <span className="text-orange-400 font-semibold">
                          {panelStats.count === 0
                            ? 'In attesa del 1° Stop'
                            : `Su ${panelStats.count}/3 ${
                                panelStats.count === 1 ? 'misura' : 'misure'
                              }`}
                        </span>
                      </div>
                      <div className="mt-2 flex items-baseline gap-2 font-mono-tabular">
                        <span className="text-3xl sm:text-4xl font-bold tracking-tight text-white">
                          {panelStats.currentAverage !== null
                            ? `${formattedAvg.minutes}:${formattedAvg.seconds}.${formattedAvg.centiseconds}`
                            : '--:--.--'}
                        </span>
                        {avgInSeconds !== null && (
                          <span className="text-sm text-slate-400">
                            ({avgInSeconds} s)
                          </span>
                        )}
                      </div>
                      <div className="mt-2 flex items-center gap-3 text-xs text-slate-400 font-mono-tabular">
                        <span>Min: {formatTimeParts(panelStats.minTime).full}</span>
                        <span aria-hidden="true">·</span>
                        <span>Max: {formatTimeParts(panelStats.maxTime).full}</span>
                        <span aria-hidden="true">·</span>
                        <span>
                          Scarto:{' '}
                          {panelStats.spread !== null
                            ? `±${formatTimeParts(panelStats.spread).full}`
                            : '--'}
                        </span>
                      </div>
                    </div>

                    {/* Right Half: Divisione Contenitore ÷ Media dei Tempi */}
                    <div className="md:pl-6 md:border-l border-slate-800 flex flex-col justify-between">
                      <div className="flex items-center justify-between gap-2 text-xs text-slate-300">
                        <span className="font-semibold text-emerald-400">
                          Contenitore ÷ Media Tempi
                        </span>
                        <span className="font-mono-tabular text-slate-400">
                          {panelContainerAmount !== null
                            ? `Contenitore: ${panelContainerAmount}`
                            : 'Contenitore non inserito'}
                        </span>
                      </div>

                      <div className="mt-2 flex flex-wrap items-baseline gap-2 font-mono-tabular">
                        <span className="text-3xl sm:text-4xl font-bold tracking-tight text-emerald-400">
                          {panelStats.currentFlowPerSec !== null
                            ? formatFlowValue(panelStats.currentFlowPerSec)
                            : '--'}
                        </span>
                        <span className="text-sm font-semibold text-emerald-300">
                          l/s
                        </span>
                      </div>

                      <div className="mt-2 text-xs text-slate-400 font-mono-tabular">
                        {panelContainerAmount !== null && avgInSeconds !== null ? (
                          <span>
                            Calcolo: {panelContainerAmount} ÷ {avgInSeconds} s ={' '}
                            <strong className="text-white">
                              {formatFlowValue(panelStats.currentFlowPerSec)} l/s
                            </strong>
                          </span>
                        ) : (
                          <span>
                            Divide il quantitativo Contenitore per la media di 1, 2 o 3 tempi
                          </span>
                        )}
                      </div>

                      {/* Calcoli per 60 Secondi, 60 Minuti e 24 Ore */}
                      <div className="mt-3 pt-3 border-t border-slate-800 space-y-1.5 text-xs font-mono-tabular">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-slate-400 font-sans">60 Secondi:</span>
                          <span className="font-semibold text-emerald-300">
                            {panelStats.currentFlowPerMin !== null
                              ? `${panelStats.currentFlowPerMin.toFixed(2)} l`
                              : '--'}
                          </span>
                        </div>
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-slate-400 font-sans">60 Minuti:</span>
                          <span className="font-semibold text-emerald-300">
                            {panelStats.currentFlowPerHour !== null
                              ? `${panelStats.currentFlowPerHour.toFixed(2)} l`
                              : '--'}
                          </span>
                        </div>
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-slate-400 font-sans">24 Ore:</span>
                          <span className="font-semibold text-emerald-300">
                            {panelStats.currentFlowPer24Hours !== null
                              ? `${panelStats.currentFlowPer24Hours.toFixed(2)} l`
                              : '--'}
                          </span>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>

                {/* PULSANTE SALVA NEL DB LOCALE */}
                <div className="pt-1">
                  <button
                    onClick={() => {
                      const effT1 =
                        pendingTimeMs !== null && activeSlot === 1
                          ? pendingTimeMs
                          : time1;
                      const effT2 =
                        pendingTimeMs !== null && activeSlot === 2
                          ? pendingTimeMs
                          : time2;
                      const effT3 =
                        pendingTimeMs !== null && activeSlot === 3
                          ? pendingTimeMs
                          : time3;
                      persistRecordToLocalDB(
                        effT1,
                        effT2,
                        effT3,
                        lastSavedId,
                        false
                      );
                    }}
                    disabled={currentStats.count === 0 && pendingTimeMs === null}
                    className="w-full min-h-[52px] px-6 py-3.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:bg-slate-800 disabled:text-slate-500 text-white text-sm font-semibold transition-colors flex items-center justify-center gap-2.5 shadow-sm cursor-pointer whitespace-nowrap"
                  >
                    <Save className="w-5 h-5 shrink-0" />
                    <span>
                      {lastSavedId
                        ? 'Aggiorna Risultati nel DB Locale'
                        : 'Salva nel DB Locale'}
                    </span>
                  </button>
                </div>

                {/* PULSANTE AGGIUNGI / MODIFICA NOTA MISURA (COLLEGATA NEL DATABASE STORICO) */}
                <div className="pt-2">
                  <button
                    type="button"
                    onClick={() => setIsMeasureNoteModalOpen(true)}
                    className="w-full min-h-[50px] px-6 py-3 rounded-xl bg-slate-800/90 hover:bg-slate-700 active:bg-slate-600 text-amber-400 hover:text-amber-300 border border-amber-500/40 hover:border-amber-400 text-sm font-semibold transition-all flex items-center justify-center gap-2.5 shadow-sm cursor-pointer whitespace-nowrap group"
                    title="Aggiungi o modifica una nota collegata a questa misura salvata nel database dello storico"
                  >
                    <StickyNote className="w-5 h-5 text-amber-400 group-hover:scale-110 transition-transform shrink-0" />
                    <span>Aggiungi Nota alla Misura</span>
                  </button>

                  {sessionNotes.trim() && (
                    <div className="mt-2 px-3.5 py-2 rounded-xl bg-amber-500/10 border border-amber-500/20 text-xs text-amber-200/90 flex items-start justify-between gap-2">
                      <div className="flex items-start gap-1.5 flex-1 min-w-0">
                        <span className="font-bold text-amber-400 shrink-0">Nota Misura:</span>
                        <span className="truncate italic">{sessionNotes}</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => setIsMeasureNoteModalOpen(true)}
                        className="text-[11px] font-semibold text-amber-300 hover:text-white underline cursor-pointer shrink-0 ml-1"
                      >
                        Modifica
                      </button>
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}

        {activeTab === 'history' && (
          <HistoryView
            sessions={sessions}
            onDeleteSession={async (id) => {
              const updated = await deleteSessionFromDB(id);
              setSessions(updated);
              if (cloudUser) {
                deleteSessionFromCloud(id).catch(() => {});
              }
              showToast('Sessione rimossa dal database');
            }}
            onClearAll={async () => {
              const prevSessions = [...sessions];
              const updated = await clearAllSessionsFromDB();
              setSessions(updated);
              if (cloudUser) {
                clearAllUserSessionsFromCloud(prevSessions).catch(() => {});
              }
              showToast('Database svuotato');
            }}
            onLoadSession={handleLoadSessionIntoChrono}
            onUpdateSession={async (updatedRecord) => {
              const updated = await saveSessionToDB(updatedRecord);
              setSessions(updated);
              if (cloudUser) {
                saveSessionToCloud(updatedRecord).catch(() => {});
              }
              showToast('Sessione aggiornata nel database');
            }}
            onImportSessions={async (imported) => {
              const updated = await importSessionsToDB(imported);
              setSessions(updated);
              if (cloudUser) {
                for (const r of imported) {
                  saveSessionToCloud(r).catch(() => {});
                }
              }
            }}
            onLoadDemoData={handleLoadDemoData}
            cloudUser={cloudUser}
            isCloudSyncing={isCloudSyncing}
            onCloudLogin={handleCloudLogin}
            onCloudLogout={handleCloudLogout}
          />
        )}

        {activeTab === 'analytics' && (
          <AnalyticsView
            sessions={sessions}
            onLoadSessionIntoChrono={handleLoadSessionIntoChrono}
            onNavigateToChrono={() => setActiveTab('chrono')}
          />
        )}

        {activeTab === 'android_code' && <AndroidCodeView />}
        {activeTab === 'utility' && <UtilityView />}
      </main>

      {/* Modal for editing note connected to measurement in database */}
      <MeasureNoteModal
        isOpen={isMeasureNoteModalOpen}
        onClose={() => setIsMeasureNoteModalOpen(false)}
        record={lastSavedId ? sessions.find((s) => s.id === lastSavedId) || null : null}
        liveContext={{
          category: sessionCategory,
          label: sessionLabel.trim() || `Misurazione #${sessions.length + 1}`,
          currentAverage: panelStats.currentAverage,
          flowPerSec: panelStats.currentFlowPerSec,
          count: panelStats.count,
          containerAmount: panelContainerAmount,
          isSavedInDB: lastSavedId !== null,
        }}
        initialNote={
          lastSavedId
            ? (sessions.find((s) => s.id === lastSavedId)?.notes || sessionNotes)
            : sessionNotes
        }
        onSaveNote={handleSaveLiveMeasureNote}
      />

      {/* Mobile Fixed Bottom Navigation Bar (Ergonomic Thumb Zone, <15% viewport height) */}
      <nav
        aria-label="Navigazione principale mobile"
        className="md:hidden fixed bottom-0 left-0 right-0 z-40 h-16 bg-slate-900/95 backdrop-blur-md border-t border-slate-800 grid grid-cols-5 items-center px-1"
      >
        <button
          onClick={() => setActiveTab('chrono')}
          className={`min-h-[48px] flex flex-col items-center justify-center rounded-xl transition-colors cursor-pointer ${
            activeTab === 'chrono'
              ? 'text-orange-400 font-semibold'
              : 'text-slate-400'
          }`}
        >
          <Clock className="w-5 h-5" />
          <span className="text-[10px] sm:text-[11px] mt-0.5 whitespace-nowrap">Cronometro</span>
        </button>

        <button
          onClick={() => setActiveTab('history')}
          className={`min-h-[48px] flex flex-col items-center justify-center rounded-xl transition-colors cursor-pointer ${
            activeTab === 'history'
              ? 'text-orange-400 font-semibold'
              : 'text-slate-400'
          }`}
        >
          <History className="w-5 h-5" />
          <span className="text-[10px] sm:text-[11px] mt-0.5 whitespace-nowrap">
            Storico ({sessions.length})
          </span>
        </button>

        <button
          onClick={() => setActiveTab('analytics')}
          className={`min-h-[48px] flex flex-col items-center justify-center rounded-xl transition-colors cursor-pointer ${
            activeTab === 'analytics'
              ? 'text-orange-400 font-semibold'
              : 'text-slate-400'
          }`}
        >
          <Database className="w-5 h-5" />
          <span className="text-[10px] sm:text-[11px] mt-0.5 whitespace-nowrap">Analisi</span>
        </button>

        <button
          onClick={() => setActiveTab('utility')}
          className={`min-h-[48px] flex flex-col items-center justify-center rounded-xl transition-colors cursor-pointer ${
            activeTab === 'utility'
              ? 'text-orange-400 font-semibold'
              : 'text-slate-400'
          }`}
        >
          <Wrench className="w-5 h-5" />
          <span className="text-[10px] sm:text-[11px] mt-0.5 whitespace-nowrap">Utility</span>
        </button>

        <button
          onClick={() => setActiveTab('android_code')}
          className={`min-h-[48px] flex flex-col items-center justify-center rounded-xl transition-colors cursor-pointer ${
            activeTab === 'android_code'
              ? 'text-orange-400 font-semibold'
              : 'text-slate-400'
          }`}
        >
          <Play className="w-5 h-5" />
          <span className="text-[10px] sm:text-[11px] mt-0.5 whitespace-nowrap">Kotlin APK</span>
        </button>
      </nav>
    </div>
  );
}
