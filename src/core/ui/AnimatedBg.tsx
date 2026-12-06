"use client";

import { useEffect, useRef } from "react";

/**
 * Particle motes over the CSS aurora/grid/grain layers, drawn ONCE per size or
 * theme change. They used to drift on a requestAnimationFrame loop that
 * redrew a full-window 2x canvas every frame — ~20% renderer + ~25% GPU CPU
 * for an idle window, forever. A still field costs nothing between redraws.
 */
function ParticleField() {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    // Particle colors follow the active theme's accents (read from CSS vars),
    // so motes match whichever theme is applied.
    const hexToRgb = (hex: string): string | null => {
      const m = hex.trim().match(/^#?([0-9a-f]{6})$/i);
      if (!m) return null;
      const n = parseInt(m[1], 16);
      return `${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}`;
    };
    const readColors = () => {
      const cs = getComputedStyle(document.documentElement);
      const next = ["--color-plasma", "--color-ion", "--color-solar"]
        .map((v) => hexToRgb(cs.getPropertyValue(v)))
        .filter((c): c is string => !!c);
      return next.length ? next : ["0, 229, 199", "125, 211, 252", "255, 180, 84"];
    };

    const draw = () => {
      const colors = readColors();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      // clientWidth excludes the scrollbar; innerWidth includes it, which made
      // the canvas ~24px wider than the layout viewport → horizontal page scroll
      // on mobile (and a stray gap on desktop).
      const doc = document.documentElement;
      const width = doc.clientWidth || window.innerWidth;
      const height = doc.clientHeight || window.innerHeight;
      canvas.width = width * dpr;
      canvas.height = height * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);
      const count = Math.min(90, Math.floor((width * height) / 22000));
      for (let i = 0; i < count; i++) {
        const twinkle = 0.35 + 0.65 * Math.random();
        ctx.beginPath();
        ctx.arc(Math.random() * width, Math.random() * height, 0.6 + Math.random() * 1.6, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(${colors[Math.floor(Math.random() * colors.length)]}, ${0.28 * twinkle})`;
        ctx.fill();
      }
    };

    // A drag-resize fires many events; redraw once it settles.
    let timer = 0;
    const onResize = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(draw, 150);
    };

    draw();
    window.addEventListener("resize", onResize);
    // Re-read accent colors when the theme changes (data-theme on <html>).
    const themeObserver = new MutationObserver(draw);
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("resize", onResize);
      themeObserver.disconnect();
    };
  }, []);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden
      className="bg-particles pointer-events-none fixed inset-0 -z-1"
    />
  );
}

export function AnimatedBg() {
  return (
    <>
      <div aria-hidden className="bg-aurora" />
      <div aria-hidden className="bg-grid" />
      <div aria-hidden className="bg-grain" />
      <ParticleField />
      <div aria-hidden className="bg-vignette" />
    </>
  );
}
