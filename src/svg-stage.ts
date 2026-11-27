import type { MaskVisualState, OcclusionMask, Point } from "./types.ts";

export const SVG_NS = "http://www.w3.org/2000/svg";

export function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number> = {},
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, String(v));
  }
  return node;
}

export interface StageTransform {
  zoom: number;
  panX: number;
  panY: number;
}

export interface SvgStageOptions {
  container: HTMLElement;
  signal: AbortSignal;
  interactivePan?: boolean;
  onTransformChange?: (transform: StageTransform) => void;
}

export class SvgStage {
  readonly viewport: HTMLDivElement;
  readonly canvasWrap: HTMLDivElement;
  readonly imgEl: HTMLImageElement;
  readonly svg: SVGSVGElement;
  readonly maskLayer: SVGGElement;
  readonly overlayLayer: SVGGElement;

  private imageWidth = 1000;
  private imageHeight = 750;
  private zoom = 1;
  private panX = 0;
  private panY = 0;
  private panToolActive = false;
  private panning = false;
  private panStartClientX = 0;
  private panStartClientY = 0;
  private panOriginX = 0;
  private panOriginY = 0;
  private readonly onTransformChange?: (t: StageTransform) => void;

  constructor(options: SvgStageOptions) {
    this.onTransformChange = options.onTransformChange;

    this.viewport = document.createElement("div");
    this.viewport.className = "io-stage-viewport";

    this.canvasWrap = document.createElement("div");
    this.canvasWrap.className = "io-stage-canvas";

    this.imgEl = document.createElement("img");
    this.imgEl.className = "io-stage-image";
    this.imgEl.draggable = false;
    this.imgEl.alt = "Képkitakarás kép";

    this.svg = svgEl("svg", {
      class: "io-stage-svg",
      viewBox: `0 0 ${this.imageWidth} ${this.imageHeight}`,
      preserveAspectRatio: "none",
    });

    this.maskLayer = svgEl("g", { class: "io-mask-layer" });
    this.overlayLayer = svgEl("g", { class: "io-overlay-layer" });
    this.svg.append(this.maskLayer, this.overlayLayer);

    this.canvasWrap.append(this.imgEl, this.svg);
    this.viewport.append(this.canvasWrap);
    options.container.append(this.viewport);

    this.bindViewportEvents(options.signal, options.interactivePan ?? true);
  }

  private bindViewportEvents(signal: AbortSignal, allowPan: boolean): void {
    this.viewport.addEventListener(
      "wheel",
      (event) => {
        event.preventDefault();
        const factor = event.deltaY < 0 ? 1.15 : 1 / 1.15;
        const rect = this.viewport.getBoundingClientRect();
        const cx = event.clientX - rect.left - rect.width / 2;
        const cy = event.clientY - rect.top - rect.height / 2;
        this.zoomAround(this.zoom * factor, cx, cy);
      },
      { passive: false, signal },
    );

    if (!allowPan) return;

    this.viewport.addEventListener(
      "pointerdown",
      (event) => {
        const isMiddle = event.button === 1;
        const isLeftPan = event.button === 0 && this.panToolActive;
        if (!isMiddle && !isLeftPan) return;
        event.preventDefault();
        this.panning = true;
        this.panStartClientX = event.clientX;
        this.panStartClientY = event.clientY;
        this.panOriginX = this.panX;
        this.panOriginY = this.panY;
        this.viewport.setPointerCapture(event.pointerId);
        this.viewport.classList.add("is-panning");
      },
      { signal },
    );

    this.viewport.addEventListener(
      "pointermove",
      (event) => {
        if (!this.panning) return;
        this.panX = this.panOriginX + (event.clientX - this.panStartClientX);
        this.panY = this.panOriginY + (event.clientY - this.panStartClientY);
        this.applyTransform();
      },
      { signal },
    );

    const stopPan = (event: PointerEvent) => {
      if (!this.panning) return;
      this.panning = false;
      this.viewport.classList.remove("is-panning");
      if (this.viewport.hasPointerCapture(event.pointerId)) {
        this.viewport.releasePointerCapture(event.pointerId);
      }
    };
    this.viewport.addEventListener("pointerup", stopPan, { signal });
    this.viewport.addEventListener("pointercancel", stopPan, { signal });
  }

  setPanToolActive(active: boolean): void {
    this.panToolActive = active;
    this.viewport.classList.toggle("io-pan-cursor", active);
  }

  setImage(url: string, width: number, height: number): void {
    this.imageWidth = Math.max(1, width);
    this.imageHeight = Math.max(1, height);
    this.imgEl.src = url;
    this.svg.setAttribute("viewBox", `0 0 ${this.imageWidth} ${this.imageHeight}`);
    this.canvasWrap.style.aspectRatio = `${this.imageWidth} / ${this.imageHeight}`;
    this.fitToView();
  }

  clearImage(): void {
    this.imgEl.removeAttribute("src");
    this.maskLayer.replaceChildren();
    this.overlayLayer.replaceChildren();
  }

  getDimensions(): { width: number; height: number } {
    return { width: this.imageWidth, height: this.imageHeight };
  }

  getTransform(): StageTransform {
    return { zoom: this.zoom, panX: this.panX, panY: this.panY };
  }

  zoomAround(nextZoom: number, pivotX = 0, pivotY = 0): void {
    const clamped = Math.min(6, Math.max(0.5, nextZoom));
    const ratio = clamped / this.zoom;
    this.panX = pivotX - (pivotX - this.panX) * ratio;
    this.panY = pivotY - (pivotY - this.panY) * ratio;
    this.zoom = clamped;
    this.applyTransform();
  }

  zoomBy(factor: number): void {
    this.zoomAround(this.zoom * factor, 0, 0);
  }

  fitToView(): void {
    this.zoom = 1;
    this.panX = 0;
    this.panY = 0;
    this.applyTransform();
  }

  private applyTransform(): void {
    this.canvasWrap.style.transform = `translate(${this.panX}px, ${this.panY}px) scale(${this.zoom})`;
    this.onTransformChange?.(this.getTransform());
  }

  clientToNormalized(clientX: number, clientY: number, clamp = true): Point {
    const rect = this.svg.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0 };
    let x = (clientX - rect.left) / rect.width;
    let y = (clientY - rect.top) / rect.height;
    if (clamp) {
      x = Math.min(1, Math.max(0, x));
      y = Math.min(1, Math.max(0, y));
    }
    return { x, y };
  }

  renderMasks(
    masks: readonly OcclusionMask[],
    getStyle: (mask: OcclusionMask) => {
      visualState?: MaskVisualState;
      selected?: boolean;
      groupBadge?: string;
    },
  ): void {
    this.maskLayer.replaceChildren();
    const w = this.imageWidth;
    const h = this.imageHeight;

    for (const mask of masks) {
      const style = getStyle(mask);
      if (style.visualState === "hidden") continue;

      const g = svgEl("g", {
        class: [
          "io-mask-group",
          style.visualState ? `io-mask-${style.visualState}` : "io-mask-editor",
          style.selected ? "is-selected" : "",
        ]
          .filter(Boolean)
          .join(" "),
        "data-mask-id": mask.id,
      });

      let labelX = 0;
      let labelY = 0;

      if (mask.kind === "rect") {
        const rx = mask.x * w;
        const ry = mask.y * h;
        const rw = mask.w * w;
        const rh = mask.h * h;
        const rect = svgEl("rect", {
          x: rx,
          y: ry,
          width: rw,
          height: rh,
          rx: Math.min(4, Math.min(rw, rh) * 0.12),
          class: "io-mask-shape",
        });
        g.append(rect);
        labelX = rx + rw / 2;
        labelY = ry + rh / 2;
      } else {
        const ptsAttr = mask.points.map((p) => `${(p.x * w).toFixed(2)},${(p.y * h).toFixed(2)}`).join(" ");
        const poly = svgEl("polygon", {
          points: ptsAttr,
          class: "io-mask-shape",
        });
        g.append(poly);
        let sx = 0;
        let sy = 0;
        for (const p of mask.points) {
          sx += p.x * w;
          sy += p.y * h;
        }
        labelX = sx / Math.max(1, mask.points.length);
        labelY = sy / Math.max(1, mask.points.length);
      }

      if (style.groupBadge) {
        const fontSize = Math.max(12, Math.min(w, h) * 0.024);
        const text = svgEl("text", {
          x: labelX,
          y: labelY,
          class: "io-mask-badge-text",
          "font-size": fontSize,
          "text-anchor": "middle",
          "dominant-baseline": "central",
        });
        text.textContent = style.groupBadge;
        g.append(text);
      }

      this.maskLayer.append(g);
    }
  }
}
