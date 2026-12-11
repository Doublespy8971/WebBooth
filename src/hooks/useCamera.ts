"use client";

import { useCallback, useEffect, useRef, useState } from "react";

export type CameraStatus = "idle" | "requesting" | "ready" | "error";

export type CameraErrorKind =
  | "permission_denied"
  | "not_found"
  | "in_use"
  | "unsupported"
  | "unknown";

export interface CameraErrorInfo {
  kind: CameraErrorKind;
  title: string;
  description: string;
}

function classifyCameraError(err: unknown): CameraErrorInfo {
  const name =
    err && typeof err === "object" && "name" in err
      ? String((err as { name?: unknown }).name)
      : "";

  if (name === "NotAllowedError" || name === "PermissionDeniedError") {
    return {
      kind: "permission_denied",
      title: "Camera permission denied",
      description:
        "Allow camera access to use the photobooth. On iPhone Safari, tap aA (or the page icon) in the address bar → Website Settings → Camera → Allow, then tap Try again. On desktop, click the camera icon in your address bar.",
    };
  }

  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return {
      kind: "not_found",
      title: "No camera found",
      description:
        "We couldn't detect a camera on this device. Connect a webcam or switch to a device with a front camera.",
    };
  }

  if (name === "NotReadableError" || name === "TrackStartError") {
    return {
      kind: "in_use",
      title: "Camera is busy",
      description:
        "Another app or browser tab is currently using your camera. Close it and tap Try again.",
    };
  }

  return {
    kind: "unknown",
    title: "Could not start camera",
    description:
      "Something prevented your camera from starting. Check your browser permissions and try again.",
  };
}

export interface UseCameraResult {
  videoRef: (node: HTMLVideoElement | null) => void;
  getVideoElement: () => HTMLVideoElement | null;
  stream: MediaStream | null;
  status: CameraStatus;
  error: CameraErrorInfo | null;
  startCamera: () => Promise<void>;
  stopCamera: () => void;
}

/**
 * Manages the user's local camera stream with iPhone Safari compatibility
 * (playsInline + muted + fallback constraints) and explicit permission-denial recovery.
 */
export function useCamera(autoStart = true): UseCameraResult {
  const [status, setStatus] = useState<CameraStatus>("idle");
  const [error, setError] = useState<CameraErrorInfo | null>(null);
  const [stream, setStream] = useState<MediaStream | null>(null);

  const streamRef = useRef<MediaStream | null>(null);
  const videoElRef = useRef<HTMLVideoElement | null>(null);
  const mountedRef = useRef(true);

  const attachStreamToVideo = useCallback(async (video: HTMLVideoElement, stream: MediaStream) => {
    video.srcObject = stream;
    video.muted = true;
    video.playsInline = true;
    video.setAttribute("playsinline", "true");
    video.setAttribute("webkit-playsinline", "true");

    try {
      await video.play();
    } catch {
      // On some mobile browsers play() can reject briefly before metadata arrives
    }

    if (video.videoWidth > 0 && video.videoHeight > 0) {
      if (mountedRef.current) setStatus("ready");
      return;
    }

    await new Promise<void>((resolve) => {
      const onLoaded = () => {
        video.removeEventListener("loadedmetadata", onLoaded);
        video.removeEventListener("canplay", onLoaded);
        resolve();
      };
      video.addEventListener("loadedmetadata", onLoaded, { once: true });
      video.addEventListener("canplay", onLoaded, { once: true });
      window.setTimeout(onLoaded, 1500);
    });

    try {
      await video.play();
    } catch {
      // Ignore secondary play errors
    }

    if (mountedRef.current && streamRef.current === stream) {
      setStatus("ready");
    }
  }, []);

  const stopCamera = useCallback(() => {
    const stream = streamRef.current;
    streamRef.current = null;
    if (stream) {
      for (const track of stream.getTracks()) {
        track.stop();
      }
    }
    if (videoElRef.current) {
      videoElRef.current.srcObject = null;
    }
    if (mountedRef.current) {
      setStream(null);
      setStatus("idle");
    }
  }, []);

  const startCamera = useCallback(async () => {
    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== "function"
    ) {
      setError({
        kind: "unsupported",
        title: "Camera unavailable in this browser",
        description:
          "Camera access requires HTTPS (or localhost) and a modern browser with camera support.",
      });
      setStatus("error");
      return;
    }

    // Stop any previous stream before requesting a fresh one
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        track.stop();
      }
      streamRef.current = null;
    }

    setError(null);
    setStatus("requesting");

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: "user" },
          aspectRatio: { ideal: 3 / 4 },
          width: { ideal: 960 },
          height: { ideal: 1280 },
        },
        audio: false,
      });
    } catch (firstErr) {
      const errName =
        firstErr && typeof firstErr === "object" && "name" in firstErr
          ? String((firstErr as { name?: unknown }).name)
          : "";

      // Fall back to simpler front-camera / generic constraint if ideal portrait constraints are rejected
      if (errName === "OverconstrainedError" || errName === "ConstraintNotSatisfiedError") {
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: "user" },
            audio: false,
          });
        } catch {
          try {
            stream = await navigator.mediaDevices.getUserMedia({
              video: true,
              audio: false,
            });
          } catch (fallbackErr) {
            if (mountedRef.current) {
              setError(classifyCameraError(fallbackErr));
              setStatus("error");
            }
            return;
          }
        }
      } else {
        if (mountedRef.current) {
          setError(classifyCameraError(firstErr));
          setStatus("error");
        }
        return;
      }
    }

    if (!mountedRef.current) {
      for (const track of stream.getTracks()) {
        track.stop();
      }
      return;
    }

    streamRef.current = stream;
    setStream(stream);

    if (videoElRef.current) {
      await attachStreamToVideo(videoElRef.current, stream);
    } else {
      setStatus("ready");
    }
  }, [attachStreamToVideo]);

  // Callback ref re-attaches the live stream seamlessly when <video> remounts (e.g., after Retake)
  const videoRef = useCallback(
    (node: HTMLVideoElement | null) => {
      videoElRef.current = node;
      if (node && streamRef.current) {
        void attachStreamToVideo(node, streamRef.current);
      }
    },
    [attachStreamToVideo],
  );

  const getVideoElement = useCallback(() => videoElRef.current, []);

  useEffect(() => {
    mountedRef.current = true;
    if (autoStart) {
      void startCamera();
    }
    return () => {
      mountedRef.current = false;
      const stream = streamRef.current;
      streamRef.current = null;
      if (stream) {
        for (const track of stream.getTracks()) {
          track.stop();
        }
      }
    };
  }, [autoStart, startCamera]);

  return {
    videoRef,
    getVideoElement,
    stream,
    status,
    error,
    startCamera,
    stopCamera,
  };
}
