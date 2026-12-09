/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  Crosshair,
  X,
  RotateCcw,
  CheckCircle2,
  Compass,
  Lock,
  Unlock,
  Smartphone,
} from 'lucide-react';

declare global {
  interface Window {
    AndroidScreenOrientation?: {
      isAvailable?: () => boolean;
      isLocked?: () => boolean;
      lockCurrentOrientation: () => boolean;
      unlockOrientation: () => boolean;
    };
  }
}

interface BubbleLevelModalProps {
  isOpen: boolean;
  onClose: () => void;
}

let activeOrientationLock = false;
let enteredFullscreenForLock = false;
let pendingOrientationLockPromise: Promise<boolean> | null = null;

export function lockBubbleLevelOrientation(): Promise<boolean> {
  if (typeof window === 'undefined') return Promise.resolve(false);
  if (activeOrientationLock && pendingOrientationLockPromise) {
    return pendingOrientationLockPromise;
  }

  activeOrientationLock = true;

  const task = (async () => {
    try {
      // 1. Native Android APK bridge (instant, no fullscreen needed)
      if (
        window.AndroidScreenOrientation &&
        typeof window.AndroidScreenOrientation.lockCurrentOrientation === 'function'
      ) {
        const ok = window.AndroidScreenOrientation.lockCurrentOrientation();
        if (ok) return true;
      }

      // 2. Web / PWA Screen Orientation API
      const orientationApi = window.screen?.orientation as
        | (ScreenOrientation & {
            lock?: (orientation: string) => Promise<void>;
            unlock?: () => void;
          })
        | undefined;

      if (!orientationApi || typeof orientationApi.lock !== 'function') {
        return false;
      }

      const currentType =
        orientationApi.type ||
        (window.innerHeight >= window.innerWidth ? 'portrait-primary' : 'landscape-primary');

      try {
        await orientationApi.lock(currentType);
        return true;
      } catch {
        // In a regular mobile Android browser tab (not installed PWA), lock() may require fullscreen.
        // Only attempt fullscreen fallback on touch Android/mobile devices (never desktop, never iOS).
        const isTouchMobile =
          typeof navigator !== 'undefined' &&
          !/iPhone|iPad|iPod/i.test(navigator.userAgent) &&
          (navigator.maxTouchPoints > 0 ||
            (typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches));

        if (
          isTouchMobile &&
          typeof document !== 'undefined' &&
          !document.fullscreenElement &&
          typeof document.documentElement?.requestFullscreen === 'function'
        ) {
          try {
            await document.documentElement.requestFullscreen();
            enteredFullscreenForLock = true;
            await orientationApi.lock(currentType);
            return true;
          } catch {
            if (enteredFullscreenForLock && document.fullscreenElement) {
              enteredFullscreenForLock = false;
              document.exitFullscreen().catch(() => {});
            }
          }
        }
      }
    } catch {
      // Ignore unsupported environments
    }
    return false;
  })();

  pendingOrientationLockPromise = task;
  return task;
}

export function releaseBubbleLevelOrientation(): void {
  if (typeof window === 'undefined') return;
  activeOrientationLock = false;
  pendingOrientationLockPromise = null;

  try {
    if (
      window.AndroidScreenOrientation &&
      typeof window.AndroidScreenOrientation.unlockOrientation === 'function'
    ) {
      window.AndroidScreenOrientation.unlockOrientation();
    }
  } catch {
    // ignore
  }

  try {
    const orientationApi = window.screen?.orientation as
      | (ScreenOrientation & { unlock?: () => void })
      | undefined;
    if (orientationApi && typeof orientationApi.unlock === 'function') {
      orientationApi.unlock();
    }
  } catch {
    // ignore
  }

  try {
    if (
      enteredFullscreenForLock &&
      typeof document !== 'undefined' &&
      document.fullscreenElement &&
      typeof document.exitFullscreen === 'function'
    ) {
      enteredFullscreenForLock = false;
      document.exitFullscreen().catch(() => {});
    } else {
      enteredFullscreenForLock = false;
    }
  } catch {
    enteredFullscreenForLock = false;
  }
}

const LEVEL_TOLERANCE_DEG = 0.8;
const CLOSE_TOLERANCE_DEG = 2.5;
const MAX_DISPLAY_RANGE_DEG = 30;
const SMOOTHING_ALPHA = 0.25;

function normalizeAngle(deg: number): number {
  let a = ((deg + 180) % 360 + 360) % 360 - 180;
  if (a === -180) a = 180;
  return a;
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

export function BubbleLevelModal({ isOpen, onClose }: BubbleLevelModalProps) {
  const [pitch, setPitch] = useState<number>(0); // Asse Y: inclinazione fronte-retro (beta)
  const [roll, setRoll] = useState<number>(0);   // Asse X: inclinazione destra-sinistra (gamma)
  const [calibratedPitch, setCalibratedPitch] = useState<number>(0);
  const [calibratedRoll, setCalibratedRoll] = useState<number>(0);
  const [sensorActive, setSensorActive] = useState<boolean>(false);
  const [needsIosPermission, setNeedsIosPermission] = useState<boolean>(false);
  const [permissionDenied, setPermissionDenied] = useState<boolean>(false);
  const [isFrozen, setIsFrozen] = useState<boolean>(false);
  const [rotationLocked, setRotationLocked] = useState<boolean>(false);

  const lastHapticRef = useRef<number>(0);
  const smoothedPitchRef = useRef<number | null>(null);
  const smoothedRollRef = useRef<number | null>(null);
  const hasOrientationDataRef = useRef<boolean>(false);
  const isFrozenRef = useRef<boolean>(false);

  useEffect(() => {
    isFrozenRef.current = isFrozen;
  }, [isFrozen]);

  const applySample = useCallback((nextPitch: number, nextRoll: number) => {
    if (isFrozenRef.current) return;

    if (smoothedPitchRef.current === null || smoothedRollRef.current === null) {
      smoothedPitchRef.current = nextPitch;
      smoothedRollRef.current = nextRoll;
    } else {
      const diffP = normalizeAngle(nextPitch - smoothedPitchRef.current);
      const diffR = normalizeAngle(nextRoll - smoothedRollRef.current);
      smoothedPitchRef.current = normalizeAngle(
        smoothedPitchRef.current + SMOOTHING_ALPHA * diffP
      );
      smoothedRollRef.current = normalizeAngle(
        smoothedRollRef.current + SMOOTHING_ALPHA * diffR
      );
    }

    setSensorActive(true);
    setPitch(smoothedPitchRef.current);
    setRoll(smoothedRollRef.current);
  }, []);

  const bindListeners = useCallback(() => {
    const handleOrientation = (e: DeviceOrientationEvent) => {
      if (e.beta !== null && e.gamma !== null && !Number.isNaN(e.beta) && !Number.isNaN(e.gamma)) {
        hasOrientationDataRef.current = true;
        applySample(e.beta, e.gamma);
      }
    };

    const handleMotion = (e: DeviceMotionEvent) => {
      // Fallback 2-axis tilt from 3-axis accelerometer when DeviceOrientation does not fire
      if (hasOrientationDataRef.current) return;
      const acc = e.accelerationIncludingGravity;
      if (!acc || acc.x === null || acc.y === null || acc.z === null) return;
      const mag = Math.hypot(acc.x, acc.y, acc.z);
      if (mag < 1) return;

      const calcPitch = Math.atan2(acc.y, Math.hypot(acc.x, acc.z)) * (180 / Math.PI);
      const calcRoll = Math.atan2(-acc.x, Math.hypot(acc.y, acc.z)) * (180 / Math.PI);
      applySample(calcPitch, calcRoll);
    };

    window.addEventListener('deviceorientation', handleOrientation);
    window.addEventListener('devicemotion', handleMotion);

    return () => {
      window.removeEventListener('deviceorientation', handleOrientation);
      window.removeEventListener('devicemotion', handleMotion);
    };
  }, [applySample]);

  useEffect(() => {
    if (!isOpen) {
      setRotationLocked(false);
      releaseBubbleLevelOrientation();
      return;
    }

    let active = true;
    lockBubbleLevelOrientation().then((locked) => {
      if (active) {
        setRotationLocked(locked);
      }
    });

    return () => {
      active = false;
      setRotationLocked(false);
      releaseBubbleLevelOrientation();
    };
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) {
      setIsFrozen(false);
      smoothedPitchRef.current = null;
      smoothedRollRef.current = null;
      hasOrientationDataRef.current = false;
      return;
    }

    let cleanupListeners: (() => void) | undefined;
    let mounted = true;

    if (typeof window !== 'undefined' && 'DeviceOrientationEvent' in window) {
      const requestPerm = (
        DeviceOrientationEvent as unknown as { requestPermission?: () => Promise<string> }
      ).requestPermission;

      if (typeof requestPerm === 'function') {
        setNeedsIosPermission(true);
        // Attempt silent check if already granted in this session
        requestPerm()
          .then((response: string) => {
            if (!mounted) return;
            if (response === 'granted') {
              setNeedsIosPermission(false);
              setPermissionDenied(false);
              cleanupListeners = bindListeners();
            }
          })
          .catch(() => {
            // Requires direct user tap on iOS Safari
          });
      } else {
        setNeedsIosPermission(false);
        cleanupListeners = bindListeners();
      }
    }

    return () => {
      mounted = false;
      if (cleanupListeners) {
        cleanupListeners();
      }
    };
  }, [isOpen, bindListeners]);

  const handleRequestIosPermission = async () => {
    try {
      const requestOrientation = (
        DeviceOrientationEvent as unknown as { requestPermission?: () => Promise<string> }
      ).requestPermission;
      if (typeof requestOrientation === 'function') {
        const res = await requestOrientation();
        if (res === 'granted') {
          setNeedsIosPermission(false);
          setPermissionDenied(false);
          bindListeners();
        } else {
          setPermissionDenied(true);
        }
      }
    } catch {
      setPermissionDenied(true);
    }
  };

  // Angles relative to zero calibration
  const effectiveRoll = normalizeAngle(roll - calibratedRoll);   // Asse X
  const effectivePitch = normalizeAngle(pitch - calibratedPitch); // Asse Y

  const isXLevel = Math.abs(effectiveRoll) <= LEVEL_TOLERANCE_DEG;
  const isXClose = Math.abs(effectiveRoll) <= CLOSE_TOLERANCE_DEG;
  const isYLevel = Math.abs(effectivePitch) <= LEVEL_TOLERANCE_DEG;
  const isYClose = Math.abs(effectivePitch) <= CLOSE_TOLERANCE_DEG;

  const isBothLevel = isXLevel && isYLevel;
  const isBothClose = isXClose && isYClose;

  // Slope percentages
  const formatSlope = (deg: number) => {
    if (Math.abs(deg) >= 89.5) return '∞';
    const pct = Math.tan((deg * Math.PI) / 180) * 100;
    return `${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%`;
  };

  const formatDeg = (deg: number) => {
    const rounded = Math.abs(deg) < 0.05 ? 0 : deg;
    return `${rounded > 0 ? '+' : ''}${rounded.toFixed(1)}°`;
  };

  const totalTiltDeg = Math.hypot(effectiveRoll, effectivePitch);

  // Bubble physical deflection: bubbles float toward the HIGH side
  // Linear vials travel range: ±62px
  const maxLinearTravel = 62;
  const linearBubbleX = clamp(
    (-effectiveRoll / MAX_DISPLAY_RANGE_DEG) * maxLinearTravel,
    -maxLinearTravel,
    maxLinearTravel
  );
  const linearBubbleY = clamp(
    (-effectivePitch / MAX_DISPLAY_RANGE_DEG) * maxLinearTravel,
    -maxLinearTravel,
    maxLinearTravel
  );

  // 2D Circular bullseye radial clamp: stays strictly inside the circular vial
  const maxBullseyeRadius = 60;
  let bullseyeX = (-effectiveRoll / MAX_DISPLAY_RANGE_DEG) * maxBullseyeRadius;
  let bullseyeY = (-effectivePitch / MAX_DISPLAY_RANGE_DEG) * maxBullseyeRadius;
  const bullseyeDist = Math.hypot(bullseyeX, bullseyeY);
  if (bullseyeDist > maxBullseyeRadius) {
    const scale = maxBullseyeRadius / bullseyeDist;
    bullseyeX *= scale;
    bullseyeY *= scale;
  }

  // Haptic confirmation when both axes achieve 0° level
  useEffect(() => {
    if (isBothLevel && !isFrozen && sensorActive && typeof window !== 'undefined' && 'vibrate' in navigator) {
      const now = Date.now();
      if (now - lastHapticRef.current > 1400) {
        lastHapticRef.current = now;
        try {
          navigator.vibrate([20, 35, 20]);
        } catch {
          // ignore
        }
      }
    }
  }, [isBothLevel, isFrozen, sensorActive]);

  const handleCalibrate = () => {
    setCalibratedPitch(pitch);
    setCalibratedRoll(roll);
    if (typeof window !== 'undefined' && 'vibrate' in navigator) {
      try {
        navigator.vibrate(20);
      } catch {
        // ignore
      }
    }
  };

  const handleResetCalibration = () => {
    setCalibratedPitch(0);
    setCalibratedRoll(0);
  };

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/80 backdrop-blur-sm animate-in fade-in duration-200"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md bg-slate-950 border border-slate-800 rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[94vh]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-3 bg-slate-900 border-b border-slate-800">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-cyan-500/15 border border-cyan-500/30 flex items-center justify-center text-cyan-400">
              <Crosshair className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-white leading-tight">Livella Digitale a 2 Assi</h3>
              <p className="text-[11px] text-slate-400">
                {rotationLocked
                  ? 'Assi X / Y · Rotazione schermo bloccata'
                  : 'Assi X / Y · Pendenze, stramazzi e planarità'}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="min-h-[40px] min-w-[40px] flex items-center justify-center text-slate-400 hover:text-white rounded-lg hover:bg-slate-800 transition-colors cursor-pointer"
            title="Chiudi livella"
            aria-label="Chiudi livella"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Level Body */}
        <div className="p-4 sm:p-5 overflow-y-auto flex flex-col items-center space-y-4">
          {/* Status Line */}
          <div className="w-full flex items-center justify-between text-xs px-1">
            <div className="flex items-center gap-1.5 font-semibold">
              {isBothLevel ? (
                <>
                  <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                  <span className="text-emerald-400">Perfettamente a livello (0.0°)</span>
                </>
              ) : isBothClose ? (
                <span className="text-amber-400">▲ Quasi a livello (entro ±2.5°)</span>
              ) : (
                <span className="text-slate-300">● Misurazione 2 assi attiva</span>
              )}
            </div>
            <span className="font-mono tabular-nums text-slate-400">
              Totale: <strong className="text-slate-200">{totalTiltDeg.toFixed(1)}°</strong>
            </span>
          </div>

          {/* 2-Axis Cross Instrument Assembly: Horizontal X Tube + 2D Bullseye + Vertical Y Tube */}
          <div className="flex flex-col items-center gap-3 w-full py-1">
            {/* TOP BAR: Asse X (Orizzontale) + Etichetta Asse Y */}
            <div className="flex items-end gap-3">
              <div className="flex flex-col items-center gap-1">
                <div className="flex items-center justify-between w-44 sm:w-48 px-0.5 text-[11px]">
                  <span className="font-semibold text-slate-300">Asse X (Orizz.)</span>
                  <span
                    className={`font-mono tabular-nums font-bold ${
                      isXLevel ? 'text-emerald-400' : isXClose ? 'text-amber-400' : 'text-cyan-400'
                    }`}
                  >
                    {formatDeg(effectiveRoll)}
                  </span>
                </div>

                {/* Linear Horizontal Spirit Tube (X-Axis) */}
                <div
                  className={`relative w-44 sm:w-48 h-10 rounded-full bg-slate-900 border-2 shadow-inner flex items-center justify-center overflow-hidden transition-colors ${
                    isXLevel
                      ? 'border-emerald-500/60'
                      : isXClose
                      ? 'border-amber-500/40'
                      : 'border-slate-700'
                  }`}
                >
                  {/* Subtle glass highlight */}
                  <div className="absolute inset-x-3 top-1 h-1.5 rounded-full bg-white/5 pointer-events-none" />

                  {/* Tick marks */}
                  <div className="absolute inset-y-0 left-1/2 -translate-x-1/2 w-10 border-x border-slate-500/60 pointer-events-none" />
                  <div className="absolute h-2 w-[1px] bg-slate-600 left-6 top-0 pointer-events-none" />
                  <div className="absolute h-2 w-[1px] bg-slate-600 right-6 top-0 pointer-events-none" />

                  {/* X-Axis Fluid Bubble */}
                  <div
                    className={`w-8 h-7 rounded-full shadow-md transition-transform duration-75 flex items-center justify-center ${
                      isXLevel
                        ? 'bg-emerald-400 shadow-emerald-500/40'
                        : isXClose
                        ? 'bg-amber-400 shadow-amber-500/30'
                        : 'bg-cyan-400 shadow-cyan-500/30'
                    }`}
                    style={{
                      transform: `translateX(${linearBubbleX}px)`,
                    }}
                  >
                    <div className="w-3 h-1.5 rounded-full bg-white/60 -translate-y-1.5" />
                  </div>
                </div>
              </div>

              {/* Label & live angle directly above Vertical Y-axis tube */}
              <div className="w-10 sm:w-11 shrink-0 flex flex-col items-center justify-end pb-1 text-center leading-tight">
                <span className="text-[10px] font-semibold text-slate-300">Asse Y</span>
                <span
                  className={`text-[11px] font-mono tabular-nums font-bold mt-0.5 ${
                    isYLevel ? 'text-emerald-400' : isYClose ? 'text-amber-400' : 'text-orange-400'
                  }`}
                >
                  {formatDeg(effectivePitch)}
                </span>
              </div>
            </div>

            {/* MIDDLE ROW: 2D Circular Bullseye + Right Vertical Y-Axis Tube */}
            <div className="flex items-center gap-3">
              {/* Central 2D Circular Spirit Vial (Combined X + Y) */}
              <div
                className={`relative w-44 h-44 sm:w-48 sm:h-48 rounded-full bg-slate-900 border-4 shadow-inner flex items-center justify-center overflow-hidden transition-colors ${
                  isBothLevel
                    ? 'border-emerald-500/70'
                    : isBothClose
                    ? 'border-amber-500/50'
                    : 'border-slate-700'
                }`}
              >
                {/* Concentric target rings */}
                <div className="absolute w-36 h-36 rounded-full border border-slate-800 pointer-events-none" />
                <div className="absolute w-24 h-24 rounded-full border border-slate-700/70 pointer-events-none" />
                <div
                  className={`absolute w-12 h-12 rounded-full border-2 transition-colors pointer-events-none ${
                    isBothLevel
                      ? 'border-emerald-400 bg-emerald-500/15'
                      : isBothClose
                      ? 'border-amber-400/60 bg-amber-500/5'
                      : 'border-cyan-500/40 bg-cyan-500/5'
                  }`}
                />

                {/* Crosshairs */}
                <div className="absolute w-full h-[1px] bg-slate-700/70 pointer-events-none" />
                <div className="absolute h-full w-[1px] bg-slate-700/70 pointer-events-none" />

                {/* Axis markers */}
                <span className="absolute right-2 top-1/2 -translate-y-[14px] text-[10px] font-mono text-slate-500 pointer-events-none">
                  X
                </span>
                <span className="absolute top-1.5 left-1/2 translate-x-1.5 text-[10px] font-mono text-slate-500 pointer-events-none">
                  Y
                </span>

                {/* 2D Fluid Bubble */}
                <div
                  className={`w-9 h-9 rounded-full shadow-lg transition-transform duration-75 flex items-center justify-center ${
                    isBothLevel
                      ? 'bg-emerald-400 shadow-emerald-500/50'
                      : isBothClose
                      ? 'bg-amber-400 shadow-amber-500/40'
                      : 'bg-cyan-400 shadow-cyan-500/40'
                  }`}
                  style={{
                    transform: `translate(${bullseyeX}px, ${bullseyeY}px)`,
                  }}
                >
                  <div className="w-2.5 h-2.5 rounded-full bg-white/65 -translate-x-1 -translate-y-1" />
                </div>
              </div>

              {/* Right Column: Vertical Linear Spirit Tube (Y-Axis) */}
              <div className="flex flex-col items-center gap-1">
                <div
                  className={`relative w-10 sm:w-11 h-44 sm:h-48 rounded-full bg-slate-900 border-2 shadow-inner flex items-center justify-center overflow-hidden transition-colors ${
                    isYLevel
                      ? 'border-emerald-500/60'
                      : isYClose
                      ? 'border-amber-500/40'
                      : 'border-slate-700'
                  }`}
                >
                  {/* Subtle glass highlight */}
                  <div className="absolute inset-y-3 left-1 w-1.5 rounded-full bg-white/5 pointer-events-none" />

                  {/* Tick marks */}
                  <div className="absolute inset-x-0 top-1/2 -translate-y-1/2 h-10 border-y border-slate-500/60 pointer-events-none" />
                  <div className="absolute w-2 h-[1px] bg-slate-600 top-6 left-0 pointer-events-none" />
                  <div className="absolute w-2 h-[1px] bg-slate-600 bottom-6 left-0 pointer-events-none" />

                  {/* Y-Axis Fluid Bubble */}
                  <div
                    className={`w-7 h-8 rounded-full shadow-md transition-transform duration-75 flex items-center justify-center ${
                      isYLevel
                        ? 'bg-emerald-400 shadow-emerald-500/40'
                        : isYClose
                        ? 'bg-amber-400 shadow-amber-500/30'
                        : 'bg-orange-400 shadow-orange-500/30'
                    }`}
                    style={{
                      transform: `translateY(${linearBubbleY}px)`,
                    }}
                  >
                    <div className="w-1.5 h-3 rounded-full bg-white/60 -translate-x-1.5" />
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/* Numeric Precision Readouts for Both Axes */}
          <div className="w-full grid grid-cols-2 gap-2.5">
            {/* Asse X (Roll / Orizzontale) */}
            <div
              className={`p-3 bg-slate-900 border rounded-xl transition-colors ${
                isXLevel ? 'border-emerald-500/50' : 'border-slate-800'
              }`}
            >
              <div className="flex items-center justify-between text-[11px] text-slate-400 font-semibold">
                <span>Asse X · Laterale</span>
                {isXLevel && <span className="text-emerald-400 font-mono">0° OK</span>}
              </div>
              <div className="text-2xl font-mono tabular-nums font-bold text-white mt-1">
                {formatDeg(effectiveRoll)}
              </div>
              <div className="text-xs font-mono tabular-nums text-slate-400 mt-0.5">
                Pendenza: <span className="text-slate-200">{formatSlope(effectiveRoll)}</span>
              </div>
            </div>

            {/* Asse Y (Pitch / Longitudinale) */}
            <div
              className={`p-3 bg-slate-900 border rounded-xl transition-colors ${
                isYLevel ? 'border-emerald-500/50' : 'border-slate-800'
              }`}
            >
              <div className="flex items-center justify-between text-[11px] text-slate-400 font-semibold">
                <span>Asse Y · Frontale</span>
                {isYLevel && <span className="text-emerald-400 font-mono">0° OK</span>}
              </div>
              <div className="text-2xl font-mono tabular-nums font-bold text-white mt-1">
                {formatDeg(effectivePitch)}
              </div>
              <div className="text-xs font-mono tabular-nums text-slate-400 mt-0.5">
                Pendenza: <span className="text-slate-200">{formatSlope(effectivePitch)}</span>
              </div>
            </div>
          </div>

          {/* iOS Sensor Permission Prompt if required */}
          {needsIosPermission && !sensorActive && (
            <button
              type="button"
              onClick={handleRequestIosPermission}
              className="w-full min-h-[44px] py-2.5 px-4 bg-cyan-500 hover:bg-cyan-400 text-slate-950 rounded-xl text-xs font-bold flex items-center justify-center gap-2 transition-colors cursor-pointer"
            >
              <Smartphone className="w-4 h-4" />
              <span>Attiva Sensori di Movimento (2 Assi)</span>
            </button>
          )}

          {/* Sensor Info Notice */}
          {!sensorActive && !needsIosPermission && (
            <div className="w-full p-2.5 bg-slate-900 border border-slate-800 text-slate-400 rounded-xl text-[11px] flex items-center gap-2">
              <Compass className="w-4 h-4 text-cyan-400 shrink-0" />
              <span>
                {permissionDenied
                  ? 'Permesso sensori negato nelle impostazioni del browser.'
                  : 'Appoggia o inclina lo smartphone per leggere entrambi gli assi X e Y.'}
              </span>
            </div>
          )}

          {/* Field Actions: Hold, Calibrate Zero, Reset */}
          <div className="w-full flex items-center gap-2 pt-2 border-t border-slate-800">
            <button
              type="button"
              onClick={() => setIsFrozen((prev) => !prev)}
              className={`min-h-[44px] py-2 px-3 border rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
                isFrozen
                  ? 'bg-amber-500/20 border-amber-500/50 text-amber-300'
                  : 'bg-slate-900 hover:bg-slate-800 border-slate-700 text-slate-200'
              }`}
              title="Blocca o riprendi la lettura corrente"
            >
              {isFrozen ? <Unlock className="w-3.5 h-3.5" /> : <Lock className="w-3.5 h-3.5" />}
              <span>{isFrozen ? 'Riprendi' : 'Blocca'}</span>
            </button>

            <button
              type="button"
              onClick={handleCalibrate}
              className="flex-1 min-h-[44px] py-2 px-3 bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-200 hover:text-white rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
              title="Imposta la superficie corrente come zero di riferimento su entrambi gli assi"
            >
              <RotateCcw className="w-3.5 h-3.5 text-cyan-400" />
              <span>Calibra Zero (X/Y)</span>
            </button>

            {(calibratedPitch !== 0 || calibratedRoll !== 0) && (
              <button
                type="button"
                onClick={handleResetCalibration}
                className="min-h-[44px] py-2 px-3 bg-slate-900 hover:bg-slate-800 border border-slate-800 text-slate-400 hover:text-white rounded-xl text-xs font-semibold transition-colors cursor-pointer"
                title="Ripristina zero assoluto"
              >
                Reset
              </button>
            )}
          </div>
        </div>

        {/* Footer */}
        <div className="px-4 py-3 bg-slate-900 border-t border-slate-800 flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="min-h-[40px] px-4 py-2 bg-slate-800 hover:bg-slate-700 text-white rounded-xl text-xs font-semibold transition-colors cursor-pointer"
          >
            Chiudi
          </button>
        </div>
      </div>
    </div>
  );
}
